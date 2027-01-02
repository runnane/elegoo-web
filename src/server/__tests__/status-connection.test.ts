/** `GET /api/status` says whether the values in it are current. No printer, no MQTT. */
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { ServiceConfig } from '../config.js';
import type { MqttBridge } from '../mqtt-bridge.js';
import { createRestRouter } from '../rest-api.js';
import type { StateStore } from '../state-store.js';

const bridge = { isConnected: true, lastMessageAt: null as number | null, on: vi.fn() };
const store = { status: { extruder: { temperature: 25 } }, files: [], on: vi.fn(), off: vi.fn() };
const config = { printerIp: '192.0.2.10', corsPolicy: { kind: 'any' }, serviceApiKey: '' };

let server: Server;
let base: string;
beforeAll(async () => {
  server = createServer(
    createRestRouter(
      store as unknown as StateStore,
      config as unknown as ServiceConfig,
      null,
      null,
      bridge as unknown as MqttBridge,
    ),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

it('keeps the last values when the printer goes away, and says how old they are', async () => {
  const read = async () => (await (await fetch(`${base}/api/status`)).json()) as object;
  bridge.lastMessageAt = Date.now();
  expect(await read()).toMatchObject({ connection: { live: true } });

  Object.assign(bridge, { isConnected: false, lastMessageAt: Date.now() - 60_000 });
  const away = (await read()) as { connection: { ageSec: number } };
  expect(away).toMatchObject({ connection: { live: false }, status: store.status });
  expect(away.connection.ageSec).toBeGreaterThanOrEqual(60);
});
