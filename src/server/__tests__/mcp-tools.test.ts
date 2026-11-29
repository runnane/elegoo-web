import { EventEmitter } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type mqtt from 'mqtt';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpServer, type McpDeps } from '../mcp-server.js';
import { MqttBridge, type MqttConnectFn } from '../mqtt-bridge.js';
import type { StateStore } from '../state-store.js';

function makeFakeMqtt() {
  const published: Array<{ topic: string; payload: Record<string, unknown> }> = [];
  const fakeClient = Object.assign(new EventEmitter(), {
    subscribe: vi.fn(),
    publish: vi.fn((topic: string, msg: string) => {
      published.push({ topic, payload: JSON.parse(msg) as Record<string, unknown> });
    }),
    end: vi.fn(),
  });
  const connectFn: MqttConnectFn = () => fakeClient as unknown as mqtt.MqttClient;
  const bridge = new MqttBridge('192.0.2.10', 'pass', 'SN123456', undefined, connectFn);
  bridge.connect();
  fakeClient.emit('connect');
  // Simulate successful registration so bridge.isConnected becomes true.
  const regTopic = (fakeClient.subscribe.mock.calls.find(
    (c: unknown[]) => typeof c[0] === 'string' && c[0].includes('register_response'),
  )?.[0] ?? 'elegoo/SN123456/req/register_response') as string;
  fakeClient.emit('message', regTopic, Buffer.from(JSON.stringify({ code: 0 })));
  return { bridge, fakeClient, published };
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

describe('MqttBridge.requestCommand', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('correlates api_response by id and returns result payload', async () => {
    const { bridge, fakeClient, published } = makeFakeMqtt();
    const promise = bridge.requestCommand(1048, {}, 2000);
    const sent = published[published.length - 1];
    expect(sent.payload.method).toBe(1048);

    fakeClient.emit(
      'message',
      'elegoo/SN123456/client/api_response',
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
    const { bridge, fakeClient, published } = makeFakeMqtt();
    const promise = bridge.requestCommand(2003, { canvas_id: 0, tray_id: 0 }, 2000);
    const sent = published[published.length - 1];

    fakeClient.emit(
      'message',
      'elegoo/SN123456/client/api_response',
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
});
