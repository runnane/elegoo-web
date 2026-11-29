/**
 * ELEG-223: `GET /api/files/location?file=<name>` tells the browser where a file is, so the
 * print status card can ask 1045/1046 on the right storage. It answers what ELEG-206's
 * `resolveGcodeLocation` does: the 1020 the service sent first.
 *
 * Through the real router on an ephemeral port. No printer, no MQTT.
 */
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ServiceConfig } from '../config.js';
import { initDataPaths, resetDataPathsForTest } from '../data-paths.js';
import { notePrintStartCommand, resetStartedPrintsForTest } from '../gcode-location.js';
import type { MqttBridge } from '../mqtt-bridge.js';
import { createRestRouter } from '../rest-api.js';
import type { StateStore } from '../state-store.js';

class StubStore extends EventEmitter {
  attributes = {};
  status = {};
  canvas = {};
  files = [];
  thumbnail = null;
}

const PRINTER = '192.0.2.23';
let dir: string;
let server: Server;
let base: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'eleg223-'));
  initDataPaths(dir);
  const config = {
    printerIp: PRINTER,
    printerPassword: 'x',
    cameraEnabled: false,
    cameraUrl: `http://${PRINTER}:8080`,
    corsPolicy: { kind: 'any' },
    serviceApiKey: '',
    dataDir: dir,
  } as unknown as ServiceConfig;
  server = createServer(
    createRestRouter(new StubStore() as unknown as StateStore, config, null, null, {
      isConnected: true,
      on: () => {},
    } as unknown as MqttBridge),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => resetStartedPrintsForTest());

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetStartedPrintsForTest();
  resetDataPathsForTest();
  rmSync(dir, { recursive: true, force: true });
});

async function locate(file: string) {
  const res = await fetch(`${base}/api/files/location?file=${encodeURIComponent(file)}`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('GET /api/files/location (ELEG-223)', () => {
  it('reports the USB drive for a print the service started from it', async () => {
    notePrintStartCommand(PRINTER, {
      method: 1020,
      params: { filename: '/usb job.gcode', storage_media: 'u-disk' },
    });
    expect(await locate('usb job.gcode')).toEqual({
      status: 200,
      body: { storage: 'u-disk', path: 'usb job.gcode' },
    });
  });

  it('control: a file nothing knows about is local at its own path', async () => {
    expect(await locate('unknown.gcode')).toEqual({
      status: 200,
      body: { storage: 'local', path: 'unknown.gcode' },
    });
  });

  it('refuses a request with no file', async () => {
    const res = await fetch(`${base}/api/files/location`);
    expect(res.status).toBe(400);
  });
});
