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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { GcodePrecacher, precacheListParams } from '../gcode-precache.js';
import type { MqttBridge } from '../mqtt-bridge.js';
import type { StateStore } from '../state-store.js';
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
    (method, data) => Number(method) === 1044 && precacher.owns(data?.id),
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
    store.emit('response', 1044, { id: 4101, result: { file_list: [] } });
    store.emit('response', 1044, { id: 4102, result: { file_list: [] } });
    await fence();
    expect(broadcastFor(4101)).toEqual([]);
    expect(broadcastFor(4102)).toEqual([]);
    // The precacher listener ran first and consumed its pending ids; `owns` must outlive that.
    expect(precacher.owns(4101)).toBe(true);
    expect(precacher.owns(4102)).toBe(true);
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
