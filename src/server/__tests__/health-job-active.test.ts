/**
 * ELEG-215: `GET /api/health` reports `jobActive` — `true` while a print job owns the
 * machine, `false` when idle, and `null` while the printer's status is unknown (a fresh
 * boot before the first status, or a disconnect), so a caller never reads "don't know" as
 * "idle".
 *
 * Through the real router (`createRestRouter`) on an ephemeral port, with fakes for the
 * store and bridge — no printer, no MQTT.
 */
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ServiceConfig } from '../config.js';
import type { MqttBridge } from '../mqtt-bridge.js';
import { createRestRouter } from '../rest-api.js';
import type { StateStore } from '../state-store.js';

const bridge = {
  isConnected: true,
  brokerConnected: true,
  phase: 'registered',
  registerAttempts: 1,
  serialNumber: 'TESTSN',
  ip: '192.0.2.10',
  on: vi.fn(),
};

const store = {
  attributes: {},
  status: null as unknown,
  canvas: {},
  files: [],
  layerTimes: [],
  fileTotalLayers: 0,
  getFilamentUsageArray: () => [],
  on: vi.fn(),
  off: vi.fn(),
};

const config = {
  printerIp: '192.0.2.10',
  printerPassword: 'x',
  cameraEnabled: false,
  cameraUrl: 'http://192.0.2.10:8080',
  corsPolicy: { kind: 'any' },
  serviceApiKey: '',
  telegramEnabled: false,
  telegramChatId: '',
  progressInterval: 25,
  aiEnabled: false,
  aiLocalEnabled: false,
  dataDir: './data',
} as unknown as ServiceConfig;

let server: Server;
let base: string;

beforeAll(async () => {
  const router = createRestRouter(
    store as unknown as StateStore,
    config,
    null,
    null,
    bridge as unknown as MqttBridge,
  );
  server = createServer(router);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function jobActive(status: unknown): Promise<unknown> {
  store.status = status;
  const res = await fetch(`${base}/api/health`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as Record<string, unknown>;
  expect(body).toHaveProperty('jobActive');
  return body.jobActive;
}

const withStatus = (status: number) => ({ machine_status: { status, sub_status: 0 } });

describe('/api/health jobActive (ELEG-215)', () => {
  it('is null while the printer status is unknown', async () => {
    expect(await jobActive(null)).toBeNull();
  });

  it('is null when the status has no machine_status.status yet', async () => {
    expect(await jobActive({})).toBeNull();
  });

  it('is false when idle (status 1)', async () => {
    expect(await jobActive(withStatus(1))).toBe(false);
  });

  it('is true while printing (status 2)', async () => {
    expect(await jobActive(withStatus(2))).toBe(true);
  });

  it('is true during power-loss recovery (status 15)', async () => {
    expect(await jobActive(withStatus(15))).toBe(true);
  });
});
