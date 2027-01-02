import { EventEmitter } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type mqtt from 'mqtt';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpServer, type McpDeps } from '../mcp-server.js';
import { MqttBridge, type MqttConnectFn } from '../mqtt-bridge.js';
import { REDACTED } from '../secret-payload.js';
import type { StateStore } from '../state-store.js';

function makeFakeMqtt() {
  const published: Array<{ topic: string; payload: Record<string, unknown> }> = [];
  const fakeClient = Object.assign(new EventEmitter(), {
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    publish: vi.fn((topic: string, msg: string) => {
      published.push({ topic, payload: JSON.parse(msg) as Record<string, unknown> });
    }),
    end: vi.fn(),
  });
  const connectFn: MqttConnectFn = () => fakeClient as unknown as mqtt.MqttClient;
  const bridge = new MqttBridge('192.0.2.10', 'pass', 'SN123456', undefined, connectFn);
  bridge.connect();
  fakeClient.emit('connect');
  // Read the bridge's real client_id and request_id from the registration it published.
  const regMsg = published.find((p) => p.topic === 'elegoo/SN123456/api_register');
  expect(regMsg, 'bridge published api_register').toBeDefined();
  const clientId = regMsg!.payload.client_id as string;
  const requestId = regMsg!.payload.request_id as string;
  const responseTopic = `elegoo/SN123456/${clientId}/api_response`;
  fakeClient.emit(
    'message',
    `elegoo/SN123456/${requestId}/register_response`,
    Buffer.from(JSON.stringify({ error: 'ok' })),
  );
  expect(bridge.isConnected).toBe(true);
  return { bridge, fakeClient, published, clientId, responseTopic };
}

async function connectInMemory(
  store: Record<string, unknown>,
  bridge: Record<string, unknown>,
  deps?: McpDeps,
) {
  const server = createMcpServer(
    store as unknown as StateStore,
    bridge as unknown as MqttBridge,
    deps,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'mcp-tools-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  // Grant write scope on InMemoryTransport? InMemoryTransport has no authInfo, so test
  // read tools directly and test write tools via bridge/schema or direct handleMcpRequest.
  return { client, close: () => Promise.all([client.close(), server.close()]) };
}

describe('cached reads while the printer is away', () => {
  const store = {
    status: { extruder: { temperature: 25, target: 0 }, heater_bed: {} },
    canvas: { canvas_list: [] },
  };

  it('adds the warning after the payload, and only when disconnected', async () => {
    for (const [isConnected, items] of [
      [true, 1],
      [false, 2],
    ] as const) {
      const { client, close } = await connectInMemory(store, { isConnected, lastMessageAt: null });
      const res = await client.callTool({ name: 'temperatures', arguments: {} });
      const content = res.content as { text: string }[];
      expect(JSON.parse(content[0].text).nozzle.current).toBe(25);
      expect(content).toHaveLength(items);
      if (!isConnected) expect(content[1].text).toContain('STALE DATA');
      const slots = await client.callTool({ name: 'canvas_info', arguments: {} });
      expect(slots.content).toHaveLength(items);
      await close();
    }
  });

  // Pinned by name on purpose: a list derived from the server would drift with it.
  const WARNED_TOOLS = [
    'canvas_info',
    'filament_usage',
    'files',
    'layers',
    'print_progress',
    'printer_overview',
    'reports_list',
    'status',
    'system_info',
    'temperatures',
    'zones',
  ];

  it('puts the warning on exactly these tools', async () => {
    const full = {
      ...store,
      attributes: null,
      files: [],
      zones: { current: 'unknown' },
      layerTimes: [],
      getEventLog: () => [],
      getFilamentUsageArray: () => [],
    };
    const deps = {
      config: { cameraEnabled: true },
      getSnapshotFn: async () => Buffer.from('jpeg'),
      printQueue: { snapshot: () => ({ items: [] }) },
      reportCollector: {
        getActiveSummary: () => null,
        listReports: async () => [],
        getReport: async () => ({ id: 'r1' }),
      },
    } as unknown as McpDeps;
    const { client, close } = await connectInMemory(
      full,
      { isConnected: false, lastMessageAt: null },
      deps,
    );
    const args: Record<string, Record<string, unknown>> = { report_get: { id: 'r1' } };
    const warned: string[] = [];
    const answeredWithout: string[] = [];
    for (const { name } of (await client.listTools()).tools) {
      const res = await client.callTool({ name, arguments: args[name] ?? {} });
      const content = res.content as { text?: string }[];
      if (content.some((c) => c.text?.startsWith('WARNING: STALE DATA'))) warned.push(name);
      else if (!res.isError) answeredWithout.push(name);
    }

    expect(warned.sort()).toEqual(WARNED_TOOLS);
    // These answered, so the missing warning is a choice and not a refused call.
    expect(answeredWithout.sort()).toEqual([
      'camera_snapshot',
      'events',
      'queue_status',
      'report_get',
    ]);
    await close();
  });

  it('reports connected in printer://metrics from the connection, not from cached data', async () => {
    const seen = {
      ...store,
      layerTimes: [],
      zones: { current: 'unknown' },
      getFilamentUsageArray: () => [],
    };
    for (const [isConnected, attributes] of [
      [false, { sn: 'cached' }],
      [true, null],
    ] as const) {
      const { client, close } = await connectInMemory(
        { ...seen, attributes },
        { isConnected, lastMessageAt: null },
      );
      const res = await client.readResource({ uri: 'printer://metrics' });
      const [first] = res.contents as { text: string }[];
      expect(JSON.parse(first.text).connected).toBe(isConnected);
      await close();
    }
  });
});

describe('MqttBridge.requestCommand', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('correlates api_response by id on our own client topic and returns result payload', async () => {
    const { bridge, fakeClient, published, responseTopic } = makeFakeMqtt();
    const promise = bridge.requestCommand(1048, {}, 2000);
    const sent = published[published.length - 1];
    expect(sent.payload.method).toBe(1048);

    fakeClient.emit(
      'message',
      responseTopic,
      Buffer.from(
        JSON.stringify({
          id: sent.payload.id,
          method: 1048,
          result: { error_code: 0, total: 8_000_000, free: 4_000_000 },
        }),
      ),
    );

    const reply = await promise;
    expect(reply).toMatchObject({ ok: true, result: { total: 8_000_000, free: 4_000_000 } });
    bridge.disconnect();
  });

  it('surfaces non-zero error_code with human-readable ERROR_CODE_NAMES', async () => {
    const { bridge, fakeClient, published, responseTopic } = makeFakeMqtt();
    const promise = bridge.requestCommand(2003, { canvas_id: 0, tray_id: 0 }, 2000);
    const sent = published[published.length - 1];

    fakeClient.emit(
      'message',
      responseTopic,
      Buffer.from(
        JSON.stringify({
          id: sent.payload.id,
          method: 2003,
          result: { error_code: 1009 },
        }),
      ),
    );

    const reply = await promise;
    expect(reply.ok).toBe(false);
    if (!reply.ok) {
      expect(reply.errorCode).toBe(1009);
      expect(reply.error).toContain('Printer busy');
    }
    bridge.disconnect();
  });

  it("ignores a reply on another client's topic even with a colliding id", async () => {
    vi.useFakeTimers();
    const { bridge, fakeClient, published, clientId, responseTopic } = makeFakeMqtt();
    const foreignClientId = clientId === 'ffffffffff' ? '0000000000' : 'ffffffffff';
    const promise = bridge.requestCommand(1048, {}, 500);
    const sent = published[published.length - 1];
    let settled = false;
    void promise.then(() => {
      settled = true;
    });

    // Foreign client replies with the exact same numeric id.
    fakeClient.emit(
      'message',
      `elegoo/SN123456/${foreignClientId}/api_response`,
      Buffer.from(
        JSON.stringify({
          id: sent.payload.id,
          method: 1048,
          result: { error_code: 0, total: 1, free: 1 },
        }),
      ),
    );
    await Promise.resolve();
    expect(settled).toBe(false);

    // Our own client topic later replies with the real payload.
    fakeClient.emit(
      'message',
      responseTopic,
      Buffer.from(
        JSON.stringify({
          id: sent.payload.id,
          method: 1048,
          result: { error_code: 0, total: 9_000, free: 3_000 },
        }),
      ),
    );
    const reply = await promise;
    expect(reply).toMatchObject({ ok: true, result: { total: 9_000, free: 3_000 } });
    bridge.disconnect();
  });

  it('does not resolve a reply that omits id (no method-only fallback)', async () => {
    vi.useFakeTimers();
    const { bridge, fakeClient, responseTopic } = makeFakeMqtt();
    const promise = bridge.requestCommand(1048, {}, 500);

    fakeClient.emit(
      'message',
      responseTopic,
      Buffer.from(
        JSON.stringify({
          method: 1048,
          result: { error_code: 0, total: 8_000, free: 4_000 },
        }),
      ),
    );

    await vi.advanceTimersByTimeAsync(600);
    const reply = await promise;
    expect(reply.ok).toBe(false);
    if (!reply.ok) expect(reply.timedOut).toBe(true);
    bridge.disconnect();
  });

  it('unrefs the request timeout timer so pending requests cannot hold the process open', () => {
    const { bridge } = makeFakeMqtt();
    const unref = vi.fn();
    const origSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
    ) => {
      const handle = origSetTimeout(fn, ms);
      handle.unref = () => {
        unref();
        return handle;
      };
      return handle;
    }) as typeof setTimeout);
    try {
      void bridge.requestCommand(1048, {}, 2000);
      expect(unref).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      bridge.disconnect();
    }
  });

  it('fails fast when refused by commandGuard without publishing', async () => {
    const { bridge, published } = makeFakeMqtt();
    bridge.setCommandGuard((m) => (m === 2001 ? 'Printer is busy printing' : null));
    const before = published.length;
    const reply = await bridge.requestCommand(2001, { canvas_id: 0, tray_id: 0 }, 2000);
    expect(published.length).toBe(before);
    expect(reply).toEqual({ ok: false, error: 'Printer is busy printing', refused: true });
    bridge.disconnect();
  });

  it('times out cleanly when the printer never replies', async () => {
    vi.useFakeTimers();
    const { bridge } = makeFakeMqtt();
    const promise = bridge.requestCommand(1046, { filename: 'missing.gcode' }, 500);
    await vi.advanceTimersByTimeAsync(600);
    const reply = await promise;
    expect(reply.ok).toBe(false);
    if (!reply.ok) expect(reply.timedOut).toBe(true);
    bridge.disconnect();
  });
});

describe('send_command with wait_ms', () => {
  /** Call the tool with the write scope, and answer what it publishes with `result`. */
  async function callAndReply(method: number, result: Record<string, unknown>) {
    const { bridge, fakeClient, published, responseTopic } = makeFakeMqtt();
    const server = createMcpServer({ status: null } as unknown as StateStore, bridge);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const send = clientTransport.send.bind(clientTransport);
    clientTransport.send = (msg, opts) =>
      send(msg, { ...opts, authInfo: { token: '', clientId: 'test', scopes: ['printer:write'] } });
    const client = new Client({ name: 'mcp-tools-test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const call = client.callTool({ name: 'send_command', arguments: { method, wait_ms: 2000 } });
    await vi.waitFor(() => expect(published.at(-1)?.payload.method).toBe(method));
    const { id } = published.at(-1)!.payload;
    fakeClient.emit('message', responseTopic, Buffer.from(JSON.stringify({ id, method, result })));
    const res = await call;
    await Promise.all([client.close(), server.close()]);
    bridge.disconnect();
    return { res, text: (res.content as { text: string }[])[0].text };
  }

  // The reply shape of 1050 is not documented, so the fake token sits at two depths.
  it.each([1049, 1050, 1053])('never returns the token in a reply to %i', async (method) => {
    const token = `tok-${Math.random().toString(36).slice(2)}`;
    const { res, text } = await callAndReply(method, { error_code: 0, token, a: { b: [token] } });
    expect(res.isError).toBeFalsy();
    expect(text).not.toContain(token);
    expect(JSON.parse(text)).toEqual({ error_code: 0, token: REDACTED, a: { b: [REDACTED] } });
  });

  it('returns any other reply unchanged', async () => {
    const { text } = await callAndReply(1048, { error_code: 0, total: 8_000, free: 4_000 });
    expect(JSON.parse(text)).toEqual({ error_code: 0, total: 8_000, free: 4_000 });
  });

  it('redacts both halves of the reply requestCommand hands its caller', async () => {
    const { bridge, fakeClient, published, responseTopic } = makeFakeMqtt();
    const promise = bridge.requestCommand(1050, {}, 2000);
    const { id } = published.at(-1)!.payload;
    const reply = { id, method: 1050, result: { error_code: 0, token: 'generated' } };
    fakeClient.emit('message', responseTopic, Buffer.from(JSON.stringify(reply)));
    expect(await promise).toEqual({
      ok: true,
      data: { id, method: 1050, result: { error_code: 0, token: REDACTED } },
      result: { error_code: 0, token: REDACTED },
    });
    bridge.disconnect();
  });
});

describe('MCP read tools, validation fixes, overview, and camera_snapshot', () => {
  const baseStore = () => ({
    status: {
      machine_status: { status: 2, sub_status: 2502, progress: 42, exception_status: [109] },
      print_status: {
        filename: 'part.gcode',
        current_layer: 12,
        total_layer: 100,
        print_duration: 600,
        remaining_time_sec: 1800,
      },
      extruder: { temperature: 220, target: 220 },
      heater_bed: { temperature: 60, target: 60 },
      ztemperature_sensor: { temperature: 32 },
      gcode_move: { x: 10, y: 20, z: 5.2, e: 123, speed: 150, speed_mode: 1 },
      fans: {
        fan: { speed: 128 },
        aux_fan: { speed: 0 },
        box_fan: { speed: 255 },
      },
      external_device: { camera: true, u_disk: false, type: '' },
    },
    attributes: {
      sn: 'SN123',
      ip: '192.0.2.10',
      machine_model: 'Centauri Carbon 2',
      software_version: { ota_version: '02.01.01.13' },
    },
    canvas: {
      active_canvas_id: 0,
      active_tray_id: 1,
      auto_refill: true,
      canvas_list: [
        {
          canvas_id: 0,
          connected: 1,
          tray_list: [
            {
              tray_id: 1,
              brand: 'Elegoo',
              filament_type: 'PA6-CF',
              filament_name: 'PA6-CF Black',
              filament_color: '#000000',
              min_nozzle_temp: 270,
              max_nozzle_temp: 300,
              status: 2,
            },
          ],
        },
      ],
    },
    files: [],
    layerTimes: [
      { layer: 1, duration: 30 },
      { layer: 2, duration: 40 },
    ],
    fileTotalLayers: 100,
    zones: { current: 'build_plate', history: [] },
    getEventLog: () => [{ time: 1, type: 'print_paused', message: 'Paused' }],
    getFilamentUsageArray: () => [],
  });

  it('printer_overview returns comprehensive operational snapshot including pause flag and exceptions', async () => {
    const store = baseStore();
    const bridge = {
      isConnected: true,
      phase: 'connected',
      serialNumber: 'SN123',
      ip: '192.0.2.10',
    };
    const { client, close } = await connectInMemory(store, bridge, {
      config: { cameraEnabled: true } as McpDeps['config'],
      printQueue: {
        snapshot: () => ({
          items: [{ id: 'q1', filename: 'next.gcode' }],
          active: null,
          hold: null,
          lastFinished: null,
        }),
      } as unknown as McpDeps['printQueue'],
    });

    const res = await client.callTool({ name: 'printer_overview', arguments: {} });
    const text = (res.content as Array<{ type: string; text: string }>)[0].text;
    const data = JSON.parse(text);
    expect(data.connected).toBe(true);
    expect(data.state.is_job_active).toBe(true);
    expect(data.state.is_paused).toBe(true);
    expect(data.state.sub_status).toBe('Paused');
    expect(data.state.exceptions).toEqual([{ code: 109, name: 'Filament Runout' }]);
    expect(data.toolhead.position).toEqual({ x: 10, y: 20, z: 5.2, e: 123 });
    expect(data.print.layer_avg_sec).toBe(35);
    expect(data.canvas.auto_refill).toBe(true);
    expect(data.queue.items).toHaveLength(1);
    await close();
  });

  it('print_progress exposes is_paused and sub_status when paused', async () => {
    const store = baseStore();
    const { client, close } = await connectInMemory(store, { isConnected: true });
    const res = await client.callTool({ name: 'print_progress', arguments: {} });
    const data = JSON.parse((res.content as Array<{ type: string; text: string }>)[0].text);
    expect(data.is_paused).toBe(true);
    expect(data.is_job_active).toBe(true);
    expect(data.sub_status).toBe(2502);
    expect(data.sub_status_name).toBe('Paused');
    await close();
  });

  it('camera_snapshot returns native MCP image/jpeg content', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const { client, close } = await connectInMemory(
      baseStore(),
      { isConnected: true },
      {
        config: { cameraEnabled: true } as McpDeps['config'],
        getSnapshotFn: async () => jpeg,
      },
    );

    const res = await client.callTool({ name: 'camera_snapshot', arguments: {} });
    expect(res.isError).toBeFalsy();
    const content = res.content as Array<{
      type: string;
      data?: string;
      mimeType?: string;
      text?: string;
    }>;
    expect(content[0]).toEqual({
      type: 'image',
      data: jpeg.toString('base64'),
      mimeType: 'image/jpeg',
    });
    expect(content[1].text).toContain('6 bytes');
    await close();
  });

  it('events and layers reject 0 or negative bounds instead of dumping the full ring buffer', async () => {
    const { client, close } = await connectInMemory(baseStore(), { isConnected: true });
    const ev = await client.callTool({ name: 'events', arguments: { count: 0 } });
    expect(ev.isError).toBe(true);
    const ly = await client.callTool({ name: 'layers', arguments: { last: -5 } });
    expect(ly.isError).toBe(true);
    await close();
  });

  it('get_file_detail and storage_info await requestCommand and return JSON payload', async () => {
    const requestCommand = vi.fn(async (method: number) =>
      method === 1046
        ? { ok: true as const, data: {}, result: { total_layer: 200, color_map: ['#000000'] } }
        : { ok: true as const, data: {}, result: { total: 1000, free: 400 } },
    );
    const { client, close } = await connectInMemory(baseStore(), {
      isConnected: true,
      requestCommand,
    });

    const detail = await client.callTool({
      name: 'get_file_detail',
      arguments: { filename: 'part.gcode' },
    });
    expect(JSON.parse((detail.content as Array<{ text: string }>)[0].text)).toEqual({
      total_layer: 200,
      color_map: ['#000000'],
    });
    expect(requestCommand).toHaveBeenCalledWith(
      1046,
      { storage_media: 'local', filename: 'part.gcode' },
      5000,
    );

    const storage = await client.callTool({ name: 'storage_info', arguments: {} });
    expect(JSON.parse((storage.content as Array<{ text: string }>)[0].text)).toEqual({
      total: 1000,
      free: 400,
    });
    await close();
  });

  it('print_history sends empty params to 1036 and slices history_task_list server-side', async () => {
    const tasks = [
      { task_id: '1', task_name: 'a.gcode' },
      { task_id: '2', task_name: 'b.gcode' },
      { task_id: '3', task_name: 'c.gcode' },
      { task_id: '4', task_name: 'd.gcode' },
    ];
    const requestCommand = vi.fn(async () => ({
      ok: true as const,
      data: {},
      result: { error_code: 0, history_task_list: tasks },
    }));
    const { client, close } = await connectInMemory(baseStore(), {
      isConnected: true,
      requestCommand,
    });

    const res = await client.callTool({
      name: 'print_history',
      arguments: { offset: 1, limit: 2 },
    });
    expect(requestCommand).toHaveBeenCalledWith(1036, {}, 5000);
    const parsed = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    expect(parsed).toEqual({
      error_code: 0,
      total: 4,
      offset: 1,
      limit: 2,
      history_task_list: [
        { task_id: '2', task_name: 'b.gcode' },
        { task_id: '3', task_name: 'c.gcode' },
      ],
    });
    await close();
  });
});
