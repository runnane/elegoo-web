/**
 * ELEG-204: the precacher's own 1044 listing must not reach `/ws` browsers.
 *
 * A real `WebSocketTransport` and a real `GcodePrecacher`, wired the way `index.ts` wires
 * them — the precacher's `store.on('response')` listener runs *before* the transport's, so
 * the reply has already been consumed by `onResponse` when the transport asks `owns`.
 * No printer, no MQTT.
 */

import { EventEmitter } from 'events';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type mqtt from 'mqtt';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { GcodePrecacher, precacheListParams } from '../gcode-precache.js';
import { createMcpServer, handleMcpRequest } from '../mcp-server.js';
import { MqttBridge, type MqttConnectFn } from '../mqtt-bridge.js';
import { StateStore } from '../state-store.js';
import { WebSocketTransport } from '../ws-transport.js';

const bridge = Object.assign(new EventEmitter(), {
  isConnected: true,
  brokerConnected: true,
  phase: 'registered',
  registerAttempts: 1,
  serialNumber: 'TESTSN',
  ip: '192.0.2.10',
  sendCommand: () => {},
});

const store = Object.assign(new EventEmitter(), {
  attributes: {},
  status: {} as unknown,
  canvas: {},
  files: [],
  thumbnail: null,
  thumbnailFailed: false,
  fileTotalLayers: 0,
  timelapseList: [],
  timelapseUrl: null,
  zones: null,
  layerTimes: [],
  getFilamentUsageArray: () => [],
  getChartHistory: () => [],
  getAIChartHistory: () => [],
  getEventLog: () => [],
});

// The bridge numbers every request it sends; the precache keeps the ids of its own (ELEG-206).
let nextId = 4101;
let printerStatus: unknown = null;
const precacher = new GcodePrecacher({
  status: () => printerStatus as never,
  isCached: async () => true,
  download: async () => ({ ok: true }),
  requestList: () => nextId++,
  max: 5,
});

let server: Server;
let transport: WebSocketTransport;
let ws: WebSocket;
const received: Array<Record<string, unknown>> = [];
const waiters: Array<() => void> = [];

beforeAll(async () => {
  server = createServer();
  // Registered first, as in index.ts.
  store.on('response', (method: number, data: unknown) => {
    void precacher.onResponse(method, data);
  });
  transport = new WebSocketTransport(
    server,
    store as unknown as StateStore,
    bridge as unknown as MqttBridge,
    { serviceApiKey: '', cameraEnabled: false },
  );
  transport.setInternalResponseFilter(
    (method, data, ownClient) => ownClient && Number(method) === 1044 && precacher.owns(data?.id),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  ws.on('message', (raw) => {
    received.push(JSON.parse(raw.toString()) as Record<string, unknown>);
    for (const w of waiters.splice(0)) w();
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  await until(() => received.some((m) => m.type === 'init'));
});

afterAll(async () => {
  ws.terminate();
  transport.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function until(pred: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no message from the server')), 3000);
    const check = () => {
      if (pred()) {
        clearTimeout(timer);
        resolve();
      } else waiters.push(check);
    };
    check();
  });
}

/** Frames reach a client in order, so a sentinel response proves earlier ones were decided. */
async function fence(): Promise<void> {
  const tag = 100000 + received.length;
  store.emit('response', tag, { id: tag });
  await until(() => received.some((m) => m.type === 'response' && m.method === tag));
}

const responses1044 = () => received.filter((m) => m.type === 'response' && m.method === 1044);

const broadcastFor = (id: number) =>
  responses1044().filter((m) => (m.data as { id: number }).id === id);

describe('1044 replies on /ws (ELEG-204, ELEG-206)', () => {
  it('replies to the precacher own listings — local root and USB drive — are not broadcast', async () => {
    // Entering idle with a drive in: the precache lists the local root (4101) and the USB root (4102).
    printerStatus = { machine_status: { status: 1 }, external_device: { u_disk: true } };
    precacher.onStatus();
    // Relayed to onSent like every command, as index.ts wires it.
    precacher.onSent({ id: 4101, method: 1044, params: precacheListParams('local', '/') });
    precacher.onSent({ id: 4102, method: 1044, params: precacheListParams('u-disk', '/') });
    store.emit('response', 1044, { id: 4101, result: { file_list: [] } }, true);
    store.emit('response', 1044, { id: 4102, result: { file_list: [] } }, true);
    await fence();
    expect(broadcastFor(4101)).toEqual([]);
    expect(broadcastFor(4102)).toEqual([]);
    // The precacher listener ran first and consumed its pending ids; `owns` must outlive that.
    expect(precacher.owns(4101)).toBe(true);
    expect(precacher.owns(4102)).toBe(true);
  });

  it('a 1044 reply on a foreign client topic with an id the precacher owns is still broadcast (ELEG-249)', async () => {
    // Leave idle, then re-enter it: the precache lists the local root and owns that id.
    printerStatus = { machine_status: { status: 2 }, external_device: { u_disk: false } };
    precacher.onStatus();
    nextId = 4301;
    printerStatus = { machine_status: { status: 1 }, external_device: { u_disk: false } };
    precacher.onStatus();
    precacher.onSent({ id: 4301, method: 1044, params: precacheListParams('local', '/') });
    // Another client's reply (ownClient false) whose id collides with the precacher's own.
    store.emit('response', 1044, { id: 4301, result: { file_list: [] } }, false);
    await fence();
    expect(precacher.owns(4301)).toBe(true);
    expect(broadcastFor(4301)).toHaveLength(1);
  });

  it('a browser-originated 1044 reply is still broadcast', async () => {
    store.emit('response', 1044, { id: 4202, result: { file_list: [] } });
    await fence();
    expect(broadcastFor(4202)).toHaveLength(1);
  });

  it('a browser listing with the precacher own params is still broadcast', async () => {
    // The Files view's Local and USB tabs send exactly what the precache sends; the bridge
    // relays them to onSent too. Matching params is not ownership — only the id is.
    precacher.onSent({ id: 4203, method: 1044, params: precacheListParams('local', '/') });
    precacher.onSent({ id: 4204, method: 1044, params: precacheListParams('u-disk', '/') });
    store.emit('response', 1044, { id: 4203, result: { file_list: [] } });
    store.emit('response', 1044, { id: 4204, result: { file_list: [] } });
    await fence();
    expect(broadcastFor(4203)).toHaveLength(1);
    expect(broadcastFor(4204)).toHaveLength(1);
  });
});

describe('MCP-originated replies on /ws', () => {
  let mcpHttp: Server;
  let mcpWsTransport: WebSocketTransport;
  let mcpWs: WebSocket;
  let mcpBridge: MqttBridge;
  let realStore: StateStore;
  let fakeMqtt: EventEmitter & {
    subscribe: ReturnType<typeof vi.fn>;
    unsubscribe: ReturnType<typeof vi.fn>;
    publish: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
  };
  let responseTopic: string;
  let mcpUrl: string;
  const published: Array<{ topic: string; payload: Record<string, unknown> }> = [];
  const wsFrames: Array<Record<string, unknown>> = [];
  const wsWaiters: Array<() => void> = [];

  const waitWs = (pred: () => boolean): Promise<void> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no /ws message')), 3000);
      const check = () => {
        if (pred()) {
          clearTimeout(timer);
          resolve();
        } else wsWaiters.push(check);
      };
      check();
    });

  beforeAll(async () => {
    fakeMqtt = Object.assign(new EventEmitter(), {
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
      publish: vi.fn((topic: string, msg: string) => {
        published.push({ topic, payload: JSON.parse(msg) as Record<string, unknown> });
      }),
      end: vi.fn(),
    });
    const connectFn: MqttConnectFn = () => fakeMqtt as unknown as mqtt.MqttClient;
    mcpBridge = new MqttBridge('192.0.2.10', 'pw', 'MCPSN', undefined, connectFn);
    realStore = new StateStore(mcpBridge, 25);

    mcpBridge.connect();
    fakeMqtt.emit('connect');
    const reg = published.find((p) => p.topic === 'elegoo/MCPSN/api_register')!;
    responseTopic = `elegoo/MCPSN/${reg.payload.client_id as string}/api_response`;
    fakeMqtt.emit(
      'message',
      `elegoo/MCPSN/${reg.payload.request_id as string}/register_response`,
      Buffer.from(JSON.stringify({ error: 'ok' })),
    );

    mcpHttp = createServer((req, res) => {
      void handleMcpRequest(req, res, realStore, mcpBridge, '');
    });
    mcpWsTransport = new WebSocketTransport(mcpHttp, realStore, mcpBridge, {
      serviceApiKey: '',
      cameraEnabled: false,
    });
    mcpWsTransport.setInternalResponseFilter(
      (_method, data, ownClient) => ownClient && mcpBridge.isInternalRequest(data?.id),
    );
    await new Promise<void>((resolve) => mcpHttp.listen(0, '127.0.0.1', resolve));
    const port = (mcpHttp.address() as AddressInfo).port;
    mcpUrl = `http://127.0.0.1:${port}/mcp`;
    mcpWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    mcpWs.on('message', (raw) => {
      wsFrames.push(JSON.parse(raw.toString()) as Record<string, unknown>);
      for (const w of wsWaiters.splice(0)) w();
    });
    await new Promise<void>((resolve, reject) => {
      mcpWs.once('open', () => resolve());
      mcpWs.once('error', reject);
    });
    await waitWs(() => wsFrames.some((m) => m.type === 'init'));
  });

  afterAll(async () => {
    mcpWs.terminate();
    mcpWsTransport.close();
    mcpBridge.disconnect();
    mcpHttp.closeAllConnections();
    await new Promise<void>((resolve) => mcpHttp.close(() => resolve()));
  });

  const wsResponsesFor = (id: number) =>
    wsFrames.filter((m) => m.type === 'response' && (m.data as { id?: number })?.id === id);

  it('keeps replies to MCP requestCommand and sendCommand away from /ws browsers while browser replies still arrive', async () => {
    // 1. MCP read query via requestCommand (storage_info -> method 1048)
    const mcpServer = createMcpServer(realStore, mcpBridge);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'ws-filter-test', version: '0.0.0' });
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    const storageCall = mcpClient.callTool({ name: 'storage_info', arguments: {} });
    // Wait a tick for MCP handler to invoke bridge.requestCommand
    await new Promise((r) => setImmediate(r));
    const mcpReq = published[published.length - 1];
    expect(mcpReq.payload.method).toBe(1048);
    const mcpReqId = mcpReq.payload.id as number;

    fakeMqtt.emit(
      'message',
      responseTopic,
      Buffer.from(
        JSON.stringify({
          id: mcpReqId,
          method: 1048,
          result: { error_code: 0, total: 8000, free: 4000 },
        }),
      ),
    );
    const storageRes = await storageCall;
    expect(storageRes.isError).toBeFalsy();
    await Promise.all([mcpClient.close(), mcpServer.close()]);

    // 2. MCP write command via sendCommand (delete_file -> method 1047, through handleMcpRequest)
    const initRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'ws-filter-http', version: '0' },
        },
      }),
    });
    const sid = initRes.headers.get('mcp-session-id')!;
    await initRes.text();
    const delRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'mcp-session-id': sid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'delete_file', arguments: { path: '/old.gcode' } },
      }),
    });
    await delRes.text();
    const mcpWrite = published[published.length - 1];
    expect(mcpWrite.payload.method).toBe(1047);
    const mcpWriteId = mcpWrite.payload.id as number;

    fakeMqtt.emit(
      'message',
      responseTopic,
      Buffer.from(JSON.stringify({ id: mcpWriteId, method: 1047, result: { error_code: 0 } })),
    );

    // 3. Browser-originated 1048 (acts as both positive test and ordering fence)
    const browserId = mcpBridge.sendCommand(1048, { storage_media: 'local' })!;
    fakeMqtt.emit(
      'message',
      responseTopic,
      Buffer.from(
        JSON.stringify({
          id: browserId,
          method: 1048,
          result: { error_code: 0, total: 8000, free: 4000 },
        }),
      ),
    );
    await waitWs(() => wsResponsesFor(browserId).length === 1);

    expect(wsResponsesFor(mcpReqId)).toEqual([]);
    expect(wsResponsesFor(mcpWriteId)).toEqual([]);
    expect(wsResponsesFor(browserId)).toHaveLength(1);
  });

  it('still broadcasts a reply on a foreign client topic whose id collides with an MCP request (ELEG-249)', async () => {
    const mcpServer = createMcpServer(realStore, mcpBridge);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'ws-filter-foreign', version: '0.0.0' });
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    const storageCall = mcpClient.callTool({ name: 'storage_info', arguments: {} });
    await new Promise((r) => setImmediate(r));
    const mcpReq = published[published.length - 1];
    expect(mcpReq.payload.method).toBe(1048);
    const id = mcpReq.payload.id as number;
    expect(mcpBridge.isInternalRequest(id)).toBe(true);

    // Another client's reply (vendor app, Home Assistant) whose id collides with ours.
    fakeMqtt.emit(
      'message',
      'elegoo/MCPSN/someotherclient/api_response',
      Buffer.from(JSON.stringify({ id, method: 1048, result: { error_code: 0 } })),
    );
    await waitWs(() => wsResponsesFor(id).length === 1);

    // Our own reply resolves the MCP call and stays off /ws; a browser frame fences it.
    fakeMqtt.emit(
      'message',
      responseTopic,
      Buffer.from(
        JSON.stringify({ id, method: 1048, result: { error_code: 0, total: 8000, free: 4000 } }),
      ),
    );
    expect((await storageCall).isError).toBeFalsy();
    await Promise.all([mcpClient.close(), mcpServer.close()]);
    const fenceId = mcpBridge.sendCommand(1048, { storage_media: 'local' })!;
    fakeMqtt.emit(
      'message',
      responseTopic,
      Buffer.from(JSON.stringify({ id: fenceId, method: 1048, result: { error_code: 0 } })),
    );
    await waitWs(() => wsResponsesFor(fenceId).length === 1);

    expect(wsResponsesFor(id)).toHaveLength(1);
  });
});
