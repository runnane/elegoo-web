/**
 * ELEG-141: the `/mcp` control tools are gated behind SERVICE_API_KEY; the read tools, the
 * resources, initialize and tools/list stay open.
 *
 * Driven through the real `handleMcpRequest` on an ephemeral port, over HTTP, exactly as a
 * StreamableHTTP client talks to it. No printer, no MQTT, nothing from index.ts: the bridge
 * is a fake whose three command methods are spies, so "the spy was not called" is the
 * observation that a refused call never reached the printer.
 *
 * Every refused call is one that SUCCEEDS with the right key (valid arguments, connected
 * bridge) — only the credential differs — and the "with the key" half asserts the spy WAS
 * called, so the "not called" half is not vacuous. The spy assertion comes before the
 * shape assertion: a gate that ran after the command would still return the refusal.
 *
 * Lives under `src/server/` for the same reason as mcp-doc-parity.test.ts: it imports
 * server code, which the browser tsconfig must not see.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleMcpRequest, type McpDeps } from '../mcp-server.js';
import type { MqttBridge } from '../mqtt-bridge.js';
import type { StateStore } from '../state-store.js';
import { UNAUTHORIZED_MESSAGE } from '../write-auth.js';

const KEY = 'k'.repeat(16) + '0123456789abcdef0123'; // 36 chars, generated, not a real key
const WRONG = 'x'.repeat(36);

// ── fakes ──────────────────────────────────────────────────────────────────

const bridge = {
  isConnected: true,
  sendCommand: vi.fn(),
  requestCommand: vi.fn(async (_method: number, _params: Record<string, unknown>) => ({
    ok: true as const,
    data: {},
    result: {},
  })),
  enableVideoStreamSDCP: vi.fn(async () => ({ success: true })),
  enableVideoStreamMQTT: vi.fn(),
};
const bridgeSpies = [
  bridge.sendCommand,
  bridge.enableVideoStreamSDCP,
  bridge.enableVideoStreamMQTT,
];
/** `start_print` waits for its reply, so its write goes through `requestCommand`, as reads do. */
const START_PRINT = 1020;
const startsSent = () =>
  bridge.requestCommand.mock.calls.filter(([method]) => method === START_PRINT);
const callsToPrinter = () =>
  bridgeSpies.reduce((n, s) => n + s.mock.calls.length, 0) + startsSent().length;

const printQueue = {
  snapshot: vi.fn(() => ({ items: [], active: null, hold: null, lastFinished: null })),
  add: vi.fn((filename: string) => ({
    ok: true as const,
    item: { id: 'q1', filename, source: 'local', addedAt: 0 },
  })),
  remove: vi.fn(() => true),
  move: vi.fn(() => true),
  clear: vi.fn(),
  resume: vi.fn(),
  startNext: vi.fn(() => ({
    ok: true as const,
    item: { id: 'q1', filename: 'test.gcode', source: 'local', addedAt: 0 },
  })),
};
const queueWriteSpies = [
  printQueue.add,
  printQueue.remove,
  printQueue.move,
  printQueue.clear,
  printQueue.resume,
  printQueue.startNext,
];
const queueWrites = () => queueWriteSpies.reduce((n, s) => n + s.mock.calls.length, 0);

const reportCollector = {
  listReports: vi.fn(async () => []),
  getReport: vi.fn(async (id: string) => ({ id, filename: 'demo.gcode' })),
  getActiveSummary: vi.fn(() => null),
};

const deps: McpDeps = {
  config: { cameraEnabled: true } as McpDeps['config'],
  printQueue: printQueue as unknown as McpDeps['printQueue'],
  reportCollector: reportCollector as unknown as McpDeps['reportCollector'],
  getSnapshotFn: vi.fn(async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])),
};

const store = {
  // `unknown`, not `null`: the print-guard cases below set a job status per test.
  status: null as unknown,
  attributes: {},
  canvas: null,
  files: [],
  layerTimes: [],
  fileTotalLayers: 0,
  zones: { current: 'unknown', history: [] },
  getEventLog: () => [],
  getFilamentUsageArray: () => [],
};

const config = { serviceApiKey: KEY };

// ── the server ─────────────────────────────────────────────────────────────

let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    void handleMcpRequest(
      req,
      res,
      store as unknown as StateStore,
      bridge as unknown as MqttBridge,
      config.serviceApiKey,
      deps,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  vi.clearAllMocks();
  config.serviceApiKey = KEY;
  store.status = null; // no job: the auth cases rely on the print guard failing open
});

// ── a minimal StreamableHTTP client ────────────────────────────────────────

interface Reply {
  status: number;
  body: string;
  // biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC message, shape asserted per test
  msg: any;
  sessionId: string | null;
}

const bearer = (k: string) => ({ Authorization: `Bearer ${k}` });

let nextId = 1;

async function post(
  message: object,
  headers: Record<string, string> = {},
  sessionId?: string,
): Promise<Reply> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      ...headers,
    },
    body: JSON.stringify(message),
  });
  const body = await res.text();
  let msg: unknown;
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const data = body.split('\n').find((l) => l.startsWith('data: '));
    msg = data ? JSON.parse(data.slice(6)) : undefined;
  } else if (body) {
    msg = JSON.parse(body);
  }
  return { status: res.status, body, msg, sessionId: res.headers.get('mcp-session-id') };
}

/** initialize + notifications/initialized; returns the session id. */
async function openSession(headers: Record<string, string> = {}): Promise<string> {
  const init = await post(
    {
      jsonrpc: '2.0',
      id: nextId++,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'write-auth-test', version: '0' },
      },
    },
    headers,
  );
  expect(init.status).toBe(200);
  expect(init.sessionId).toBeTruthy();
  const sid = init.sessionId as string;
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, headers, sid);
  return sid;
}

const call = (sid: string, name: string, args: object, headers: Record<string, string> = {}) =>
  post(
    { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } },
    headers,
    sid,
  );

/** The exact tool result a gated tool returns without the key. */
const refusal = (tool: string) => ({
  content: [{ type: 'text', text: `"${tool}" needs SERVICE_API_KEY. ${UNAUTHORIZED_MESSAGE}` }],
  isError: true,
});

// ── the classification ─────────────────────────────────────────────────────

/**
 * Every control tool, with arguments that pass its schema — input validation runs BEFORE
 * the gate, so `{}` on a tool with required parameters would be refused by Zod and leave
 * the spy uncalled even with the gate deleted.
 */
const GATED: Record<string, object> = {
  set_temperature: { nozzle: 0 },
  fan: { name: 'part', speed: 0 },
  speed_mode: { mode: 'balanced' },
  led: { on: false },
  home: {},
  move: { axis: 'x', distance: 0 },
  start_print: { filename: 'test.gcode' },
  pause_print: {},
  resume_print: {},
  stop_print: {},
  emergency_stop: {},
  auto_level: {},
  pid_calibrate: {},
  vibration_calibrate: {},
  self_check: {},
  delete_file: { path: '/test.gcode' },
  load_filament: {},
  unload_filament: {},
  load_tray: { canvas_id: 0, tray_id: 0 },
  unload_tray: { canvas_id: 0, tray_id: 0 },
  set_tray_filament: {
    canvas_id: 0,
    tray_id: 0,
    brand: 'Generic',
    filament_type: 'PLA',
    filament_name: 'PLA Basic',
    filament_color: '#FFFFFF',
    filament_min_temp: 190,
    filament_max_temp: 220,
  },
  set_auto_refill: { enabled: false },
  enable_video_stream: {},
  send_command: { method: 1007 },
};

/** Local queue write tools: gated behind SERVICE_API_KEY, mutate PrintQueue rather than MQTT. */
const GATED_QUEUE: Record<string, object> = {
  queue_add: { filename: 'test.gcode' },
  queue_remove: { id: 'q1' },
  queue_move: { id: 'q1', index: 0 },
  queue_clear: {},
  queue_resume: {},
  queue_start_next: { bed_cleared: true },
};

const OPEN: Record<string, object> = {
  status: {},
  printer_overview: {},
  temperatures: {},
  print_progress: {},
  files: {},
  get_file_detail: { filename: 'test.gcode' },
  storage_info: {},
  print_history: {},
  events: {},
  system_info: {},
  zones: {},
  layers: {},
  filament_usage: {},
  canvas_info: {},
  camera_snapshot: {},
  queue_status: {},
  reports_list: {},
  report_get: { id: 'r1' },
};

describe('the classification table', () => {
  it('covers every registered tool exactly once — a new tool must be classified here', async () => {
    const sid = await openSession(); // no key: tools/list must work without one
    const list = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/list' }, {}, sid);
    const registered: string[] = list.msg.result.tools.map((t: { name: string }) => t.name).sort();
    const classified = [
      ...Object.keys(GATED),
      ...Object.keys(GATED_QUEUE),
      ...Object.keys(OPEN),
    ].sort();
    expect(registered).toEqual(classified);
    expect(Object.keys(GATED)).toHaveLength(24);
    expect(Object.keys(GATED_QUEUE)).toHaveLength(6);
    expect(Object.keys(OPEN)).toHaveLength(18);
  });
});

describe.each(Object.entries(GATED_QUEUE))('gated queue: %s', (tool, args) => {
  it('without a key: a tool error naming the key, and the queue is untouched', async () => {
    const sid = await openSession();
    const r = await call(sid, tool, args);
    expect(queueWrites()).toBe(0);
    expect(r.status).toBe(200);
    expect(r.msg.result).toEqual(refusal(tool));
  });

  it('with the key: mutates the queue exactly once', async () => {
    const sid = await openSession(bearer(KEY));
    const r = await call(sid, tool, args, bearer(KEY));
    expect(queueWrites()).toBe(1);
    expect(r.msg.result.isError).toBeFalsy();
  });

  it('with a wrong key: HTTP 401, and the queue is untouched', async () => {
    const sid = await openSession();
    const r = await call(sid, tool, args, bearer(WRONG));
    expect(queueWrites()).toBe(0);
    expect(r.status).toBe(401);
  });

  it('with SERVICE_API_KEY unset: open (fail-open on upgrade)', async () => {
    config.serviceApiKey = '';
    const sid = await openSession();
    const r = await call(sid, tool, args);
    expect(queueWrites()).toBe(1);
    expect(r.msg.result.isError).toBeFalsy();
  });
});

describe.each(Object.entries(GATED))('gated: %s', (tool, args) => {
  it('without a key: a tool error naming the key, and nothing reaches the printer', async () => {
    const sid = await openSession();
    const r = await call(sid, tool, args);
    expect(callsToPrinter()).toBe(0);
    expect(r.status).toBe(200);
    expect(r.msg.error).toBeUndefined();
    expect(r.msg.result).toEqual(refusal(tool));
  });

  it('with the key: reaches the printer exactly once', async () => {
    const sid = await openSession(bearer(KEY));
    const r = await call(sid, tool, args, bearer(KEY));
    expect(callsToPrinter()).toBe(1);
    expect(r.msg.result.isError).toBeFalsy();
  });

  it('with a wrong key: HTTP 401, and nothing reaches the printer', async () => {
    const sid = await openSession();
    const r = await call(sid, tool, args, bearer(WRONG));
    expect(callsToPrinter()).toBe(0);
    expect(r.status).toBe(401);
  });

  it('with SERVICE_API_KEY unset: open, as before (fail-open on upgrade)', async () => {
    config.serviceApiKey = '';
    const sid = await openSession();
    const r = await call(sid, tool, args);
    expect(callsToPrinter()).toBe(1);
    expect(r.msg.result.isError).toBeFalsy();
  });
});

describe.each(Object.entries(OPEN))('open: %s', (tool, args) => {
  it('works without a key and is never the auth refusal', async () => {
    const sid = await openSession();
    const r = await call(sid, tool, args);
    expect(r.status).toBe(200);
    expect(r.msg.result).not.toEqual(refusal(tool));
    expect(JSON.stringify(r.msg.result)).not.toContain('SERVICE_API_KEY');
    expect(callsToPrinter()).toBe(0);
  });

  it('is refused with HTTP 401 when a wrong key is presented', async () => {
    const sid = await openSession();
    const r = await call(sid, tool, args, bearer(WRONG));
    expect(r.status).toBe(401);
  });
});

describe('the issue proof list', () => {
  it.each([
    ['emergency_stop', {}, 1007],
    ['send_command', { method: 1007 }, 1007],
  ])('%s: no key → tool error; key → sendCommand(%s) once', async (tool, args, method) => {
    const sid = await openSession();
    const refused = await call(sid, tool, args);
    expect(bridge.sendCommand).not.toHaveBeenCalled();
    expect(refused.msg.result).toEqual(refusal(tool));

    const allowed = await call(sid, tool, args, bearer(KEY));
    expect(bridge.sendCommand).toHaveBeenCalledTimes(1);
    expect(bridge.sendCommand).toHaveBeenCalledWith(method, {});
    expect(allowed.msg.result.isError).toBeFalsy();
  });

  it('an authorised initialize does not authorise later requests on the same session', async () => {
    const sid = await openSession(bearer(KEY));
    const withKey = await call(sid, 'emergency_stop', {}, bearer(KEY));
    expect(bridge.sendCommand).toHaveBeenCalledTimes(1);
    expect(withKey.msg.result.isError).toBeFalsy();

    const withoutKey = await call(sid, 'emergency_stop', {});
    expect(bridge.sendCommand).toHaveBeenCalledTimes(1);
    expect(withoutKey.msg.result).toEqual(refusal('emergency_stop'));
  });

  it('status works with no key at all', async () => {
    const sid = await openSession();
    const r = await call(sid, 'status', {});
    expect(r.status).toBe(200);
    expect(r.msg.result.isError).toBeFalsy();
    expect(r.msg.result.content[0].text).toBe('Printer not connected');
  });
});

describe('transport level', () => {
  it('initialize with a wrong key is 401, and the body carries neither key', async () => {
    const r = await post(
      {
        jsonrpc: '2.0',
        id: nextId++,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'write-auth-test', version: '0' },
        },
      },
      bearer(WRONG),
    );
    expect(r.status).toBe(401);
    expect(r.sessionId).toBeNull();
    expect(r.body).not.toContain(WRONG);
    expect(r.body).not.toContain(KEY);
  });

  it('initialize, tools/list and resources/read work without a key', async () => {
    const sid = await openSession();
    const tools = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/list' }, {}, sid);
    expect(tools.msg.result.tools.length).toBe(48);
    const res = await post(
      {
        jsonrpc: '2.0',
        id: nextId++,
        method: 'resources/read',
        params: { uri: 'printer://status' },
      },
      {},
      sid,
    );
    expect(res.msg.result.contents[0].uri).toBe('printer://status');
  });

  it('a wrong key on an existing session GET or DELETE is 401', async () => {
    const sid = await openSession();
    for (const method of ['GET', 'DELETE']) {
      const r = await fetch(url, {
        method,
        headers: { 'mcp-session-id': sid, Accept: 'text/event-stream', ...bearer(WRONG) },
      });
      expect(r.status).toBe(401);
      await r.body?.cancel();
    }
  });
});

// ── the print guard (ELEG-176) ─────────────────────────────────────────────

const job = (code: number) => ({ machine_status: { status: code } });

/** Tools the guard refuses while printing, with arguments it refuses. */
const REFUSED_MID_PRINT: Array<[string, object, string]> = [
  ['home', {}, 'homing'],
  ['move', { axis: 'z', distance: 0.1 }, 'moving the toolhead'],
  ['set_temperature', { nozzle: 0 }, 'turning a heater off'],
  ['set_temperature', { bed: 0 }, 'turning a heater off'],
  ['set_temperature', { nozzle: 150 }, 'below 170'],
  ['set_temperature', { nozzle: 210, bed: 0 }, 'turning a heater off'], // mixed: all or nothing
  ['load_filament', {}, 'loading filament'],
  ['unload_filament', {}, 'unloading filament'],
  ['load_tray', { canvas_id: 0, tray_id: 1 }, 'loading a tray'],
  ['unload_tray', { canvas_id: 0, tray_id: 1 }, 'unloading a tray'],
  ['auto_level', {}, 'auto-levelling'],
  ['vibration_calibrate', {}, 'vibration calibration'],
  ['pid_calibrate', {}, 'PID calibration'],
  ['self_check', {}, 'self-check'],
  ['send_command', { method: 1027, params: '{"axes":"x","distance":1}' }, 'moving the toolhead'],
  ['send_command', { method: 1028, params: '{"heater_bed":0}' }, 'turning a heater off'],
];

describe('the print guard', () => {
  it.each(REFUSED_MID_PRINT)(
    'while printing, %s %j is a tool error and never reaches the printer',
    async (tool, args, what) => {
      store.status = job(2);
      const sid = await openSession(bearer(KEY));
      const r = await call(sid, tool, args, bearer(KEY));
      expect(callsToPrinter()).toBe(0);
      expect(r.msg.result.isError).toBe(true);
      const text: string = r.msg.result.content[0].text;
      expect(text).toContain(`"${tool}" refused: Printer is busy printing`);
      expect(text).toContain(what);
    },
  );

  it.each(REFUSED_MID_PRINT)('idle control: %s %j reaches the printer once', async (tool, args) => {
    store.status = job(1);
    const sid = await openSession(bearer(KEY));
    const r = await call(sid, tool, args, bearer(KEY));
    expect(callsToPrinter()).toBe(1);
    expect(r.msg.result.isError).toBeFalsy();
  });

  it.each([
    ['set_temperature', { nozzle: 215, bed: 60 }, 1028, { extruder: 215, heater_bed: 60 }],
    ['pause_print', {}, 1021, {}],
    ['stop_print', {}, 1022, {}],
    ['emergency_stop', {}, 1007, {}],
    ['fan', { name: 'part', speed: 50 }, 1030, { fan: 128 }],
    ['send_command', { method: 1021 }, 1021, {}],
  ])('mid-print allow: %s %j is sent', async (tool, args, method, params) => {
    store.status = job(2);
    const sid = await openSession(bearer(KEY));
    const r = await call(sid, tool, args, bearer(KEY));
    expect(r.msg.result.isError).toBeFalsy();
    expect(bridge.sendCommand.mock.calls).toEqual([[method, params]]);
  });
});

describe('MCP write payload fixes & schema bounds', () => {
  it('delete_file sends file_path as a string array (method 1047)', async () => {
    const sid = await openSession(bearer(KEY));
    const r = await call(sid, 'delete_file', { path: '/old.gcode', source: 'local' }, bearer(KEY));
    expect(r.msg.result.isError).toBeFalsy();
    expect(bridge.sendCommand).toHaveBeenCalledWith(1047, {
      storage_media: 'local',
      file_path: ['/old.gcode'],
    });
  });

  it('start_print nests sanitised slot_map config under config and refuses when a job is already active', async () => {
    const sid = await openSession(bearer(KEY));
    const ok = await call(
      sid,
      'start_print',
      {
        filename: 'multi.gcode',
        config: {
          slot_map: [{ t: 0, canvas_id: 0, tray_id: 2 }],
          print_layout: 'A',
          delay_video: true,
        },
      },
      bearer(KEY),
    );
    expect(ok.msg.result.isError).toBeFalsy();
    expect(startsSent()[0][1]).toEqual({
      filename: 'multi.gcode',
      storage_media: 'local',
      config: {
        slot_map: [{ t: 0, canvas_id: 0, tray_id: 2 }],
        print_layout: 'A',
        delay_video: true,
      },
    });

    bridge.requestCommand.mockClear();
    const plain = await call(sid, 'start_print', { filename: 'plain.gcode' }, bearer(KEY));
    expect(plain.msg.result.isError).toBeFalsy();
    expect(startsSent()[0][1]).toEqual({ filename: 'plain.gcode', storage_media: 'local' });

    bridge.requestCommand.mockClear();
    store.status = job(2);
    const refused = await call(sid, 'start_print', { filename: 'other.gcode' }, bearer(KEY));
    expect(refused.msg.result.isError).toBe(true);
    expect(startsSent()).toHaveLength(0);
    store.status = job(1);
  });

  it('start_print refuses a slot that is empty or holds the wrong material, and sends nothing', async () => {
    const tray = (tray_id: number, status: number, filament_type: string) => ({
      tray_id,
      status,
      filament_type,
      filament_name: filament_type,
      filament_color: '#FFFFFF',
    });
    bridge.requestCommand.mockImplementation(async (method: number) => ({
      ok: true as const,
      data: {},
      result:
        method === 2005
          ? {
              canvas_info: {
                canvas_list: [
                  {
                    canvas_id: 0,
                    connected: 1,
                    tray_list: [tray(0, 1, 'PLA'), tray(1, 0, 'PLA'), tray(2, 2, 'ABS')],
                  },
                ],
              },
            }
          : {},
    }));
    try {
      const sid = await openSession(bearer(KEY));
      const start = (args: Record<string, unknown>) =>
        call(sid, 'start_print', { filename: 'hood.gcode', ...args }, bearer(KEY));
      for (const args of [{}, { slot: 2 }, { slot: 1, expect_material: 'ABS' }]) {
        expect((await start(args)).msg.result.isError).toBe(true);
      }
      expect(startsSent()).toHaveLength(0);

      const ok = await start({ slot: 3, expect_material: 'ABS' });
      expect(ok.msg.result.content[0].text).toContain('slot 3 (ABS #FFFFFF)');
      expect(startsSent()[0][1]).toMatchObject({
        config: { slot_map: [{ t: 0, canvas_id: 0, tray_id: 2 }] },
      });
    } finally {
      bridge.requestCommand.mockImplementation(async () => ({
        ok: true as const,
        data: {},
        result: {},
      }));
    }
  });

  describe('start_print when things change underneath it', () => {
    type Reply = Awaited<ReturnType<typeof bridge.requestCommand>>;
    const reply = (method: number, by: Record<number, () => unknown>) =>
      (by[method]?.() ?? { ok: true, data: {}, result: {} }) as Reply;
    const start = async (sid: string) =>
      (await call(sid, 'start_print', { filename: 'hood.gcode' }, bearer(KEY))).msg.result;

    afterEach(() => {
      bridge.requestCommand.mockImplementation(async (m) => reply(m, {}));
      store.status = null;
      (store as { canvas: unknown }).canvas = null;
    });

    it('sends nothing if a job began while the slots were being read', async () => {
      const sid = await openSession(bearer(KEY));
      bridge.requestCommand.mockImplementation(async (m) => {
        if (m === 2005) store.status = job(2);
        return reply(m, {});
      });
      expect((await start(sid)).isError).toBe(true);
      expect(startsSent()).toHaveLength(0);
    });

    it('sends one start when two arrive together', async () => {
      const [a, b] = [await openSession(bearer(KEY)), await openSession(bearer(KEY))];
      bridge.requestCommand.mockImplementation(async (m) => {
        await new Promise((r) => setTimeout(r, 30));
        return reply(m, {});
      });
      const results = await Promise.all([start(a), start(b)]);
      expect(results.filter((r) => r.isError)).toHaveLength(1);
      expect(startsSent()).toHaveLength(1);
    });

    it('does not fall back to remembered slots when the reply has none', async () => {
      const sid = await openSession(bearer(KEY));
      (store as { canvas: unknown }).canvas = { canvas_list: [] };
      expect((await start(sid)).content[0].text).toContain('could not read the CANVAS slots');
      expect(startsSent()).toHaveLength(0);
    });

    // What a CC2 without a CANVAS can report (GitHub #135).
    it.each([
      ['a disconnected CANVAS', 0, 1],
      ['every slot empty', 1, 0],
    ])(
      'starts as before with %s, and says no slot was usable',
      async (_name, connected, status) => {
        const sid = await openSession(bearer(KEY));
        const tray_list = [{ tray_id: 0, status, filament_type: 'PLA', filament_name: 'PLA' }];
        const canvas_info = { canvas_list: [{ canvas_id: 0, connected, tray_list }] };
        (store as { canvas: unknown }).canvas = canvas_info;
        bridge.requestCommand.mockImplementation(async (m) =>
          reply(m, {
            2005: () => ({ ok: true, data: {}, result: { canvas_info } }),
            // Nothing to compare the file with, so failing to read it must not matter.
            1046: () => ({ ok: false, error: 'Timed out' }),
          }),
        );
        const args = { filename: 'hood.gcode' };
        for (const named of [{ slot: 1 }, { expect_material: 'PLA' }]) {
          const r = await call(sid, 'start_print', { ...args, ...named }, bearer(KEY));
          expect(r.msg.result.isError).toBe(true);
        }
        expect(startsSent()).toHaveLength(0);

        const plain = await start(sid);
        expect(plain.isError).toBeFalsy();
        expect(plain.content[0].text).toContain('no CANVAS slot was usable');
        expect(startsSent().map(([, params]) => params)).toEqual([
          { filename: 'hood.gcode', storage_media: 'local' },
        ]);
      },
    );

    it('refuses when the slots cannot be read at all, unless told to skip the check', async () => {
      const sid = await openSession(bearer(KEY));
      bridge.requestCommand.mockImplementation(async (m) =>
        reply(m, { 2005: () => ({ ok: false, error: 'Busy', errorCode: 1009 }) }),
      );
      const unread = await start(sid);
      expect(unread.isError).toBe(true);
      expect(unread.content[0].text).toContain('skip_slot_check');
      expect(startsSent()).toHaveLength(0);
      const args = { filename: 'hood.gcode', skip_slot_check: true };
      const config = { slot_map: [{ t: 0, canvas_id: 0, tray_id: 1 }] };
      for (const named of [{ slot: 2 }, { config }]) {
        const r = await call(sid, 'start_print', { ...args, ...named }, bearer(KEY));
        expect(r.msg.result.isError).toBe(true);
      }
      expect(startsSent()).toHaveLength(0);
      const skipped = await call(sid, 'start_print', args, bearer(KEY));
      expect(skipped.msg.result.isError).toBeFalsy();
      expect(skipped.msg.result.content[0].text).toContain('no CANVAS slot could be read');
      expect(startsSent()).toHaveLength(1);
    });

    it('goes by the material in the file, and refuses when that cannot be read', async () => {
      const sid = await openSession(bearer(KEY));
      const tray = (tray_id: number, name: string) => ({
        tray_id,
        status: 1,
        filament_type: name,
        filament_name: name,
      });
      const slots = {
        canvas_list: [{ canvas_id: 0, connected: 1, tray_list: [tray(0, 'PLA'), tray(1, 'ABS')] }],
      };
      const printer = (detail: () => unknown) =>
        bridge.requestCommand.mockImplementation(async (m) =>
          reply(m, {
            2005: () => ({ ok: true, data: {}, result: { canvas_info: slots } }),
            1046: detail,
          }),
        );
      const args = { filename: 'hood.gcode', slot: 1 };
      const inSlot1 = async (more: object = {}) =>
        (await call(sid, 'start_print', { ...args, ...more }, bearer(KEY))).msg.result;

      printer(() => ({ ok: false, error: 'Timed out' }));
      expect((await inSlot1()).content[0].text).toContain('could not read which materials');
      printer(() => ({ ok: true, data: {}, result: { color_map: [{ t: 0, name: 'ABS' }] } }));
      expect((await inSlot1()).content[0].text).toContain('PLA, not ABS');
      expect(startsSent()).toHaveLength(0);

      expect((await start(sid)).content[0].text).toContain('slot 2 (ABS');
      expect(startsSent()[0][1]).toMatchObject({
        config: { slot_map: [{ t: 0, canvas_id: 0, tray_id: 1 }] },
      });
      printer(() => ({ ok: false, error: 'Timed out' }));
      expect((await inSlot1({ skip_slot_check: true })).isError).toBeFalsy();
    });

    it('calls a start unconfirmed when the connection drops, refused only on an error code', async () => {
      const sid = await openSession(bearer(KEY));
      bridge.requestCommand.mockImplementation(async (m) =>
        reply(m, { 1020: () => ({ ok: false, error: 'Connection closed' }) }),
      );
      expect((await start(sid)).content[0].text).toContain('may be printing');
      bridge.requestCommand.mockImplementation(async (m) =>
        reply(m, { 1020: () => ({ ok: false, error: 'Busy', errorCode: 1009 }) }),
      );
      expect((await start(sid)).content[0].text).toContain('refused to start');
    });
  });

  it('set_tray_filament normalises hex color and rejects min > max temp', async () => {
    const sid = await openSession(bearer(KEY));
    const bad = await call(
      sid,
      'set_tray_filament',
      {
        canvas_id: 0,
        tray_id: 1,
        brand: 'Generic',
        filament_type: 'PA6-CF',
        filament_name: 'PA6-CF',
        filament_color: 'ff00aa',
        filament_min_temp: 300,
        filament_max_temp: 250,
      },
      bearer(KEY),
    );
    expect(bad.msg.result.isError).toBe(true);
    expect(bridge.sendCommand).not.toHaveBeenCalled();

    const good = await call(
      sid,
      'set_tray_filament',
      {
        canvas_id: 0,
        tray_id: 1,
        brand: 'Generic',
        filament_type: 'PA6-CF',
        filament_name: 'PA6-CF',
        filament_color: 'ff00aa',
        filament_min_temp: 270,
        filament_max_temp: 300,
      },
      bearer(KEY),
    );
    expect(good.msg.result.isError).toBeFalsy();
    expect(bridge.sendCommand).toHaveBeenCalledWith(2003, {
      canvas_id: 0,
      tray_id: 1,
      brand: 'Generic',
      filament_type: 'PA6-CF',
      filament_name: 'PA6-CF',
      filament_code: '',
      filament_color: '#FF00AA',
      filament_min_temp: 270,
      filament_max_temp: 300,
    });
  });

  it('enforces Zod bounds on fan, set_temperature, move, and rejects non-object send_command params', async () => {
    const sid = await openSession(bearer(KEY));
    const badFan = await call(sid, 'fan', { name: 'part', speed: 150 }, bearer(KEY));
    expect(badFan.msg.result?.isError || badFan.msg.error).toBeTruthy();

    const badTemp = await call(sid, 'set_temperature', { nozzle: 400 }, bearer(KEY));
    expect(badTemp.msg.result?.isError || badTemp.msg.error).toBeTruthy();

    const badMove = await call(sid, 'move', { axis: 'x', distance: 500 }, bearer(KEY));
    expect(badMove.msg.result?.isError || badMove.msg.error).toBeTruthy();

    const badJson = await call(sid, 'send_command', { method: 1001, params: 'null' }, bearer(KEY));
    expect(badJson.msg.result.isError).toBe(true);
    expect(bridge.sendCommand).not.toHaveBeenCalled();
  });

  it('send_command awaits requestCommand when wait_ms > 0', async () => {
    bridge.requestCommand.mockResolvedValueOnce({
      ok: true,
      data: {},
      result: { total: 4096, free: 2048 },
    });
    const sid = await openSession(bearer(KEY));
    const r = await call(sid, 'send_command', { method: 1048, wait_ms: 2000 }, bearer(KEY));
    expect(r.msg.result.isError).toBeFalsy();
    expect(bridge.requestCommand).toHaveBeenCalledWith(1048, {}, 2000);
    expect(JSON.parse(r.msg.result.content[0].text)).toEqual({ total: 4096, free: 2048 });
  });
});
