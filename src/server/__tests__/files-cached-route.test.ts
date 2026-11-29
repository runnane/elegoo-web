/**
 * ELEG-220: `GET /api/files/cached?file=<name>&file=<name>` reports which names have a cached
 * gcode copy. It hashed the bare file name, which has matched nothing since ELEG-105 keyed the
 * cache by printer too, so the Files view's cached marker never showed. It now asks
 * `isGcodeCached`, the helper that owns both the key and the ELEG-207 freshness rule.
 *
 * Through the real router on an ephemeral port over a temp data dir. No printer, no MQTT.
 */
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ServiceConfig } from '../config.js';
import { initDataPaths, resetDataPathsForTest } from '../data-paths.js';
import type { MqttBridge } from '../mqtt-bridge.js';
import { cacheGcodeBuffer, createRestRouter } from '../rest-api.js';
import type { StateStore } from '../state-store.js';

class StubStore extends EventEmitter {
  attributes = {};
  status = {};
  canvas = {};
  files = [];
  thumbnail = null;
}

let dir: string;
let server: Server;
let base: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'eleg220-'));
  initDataPaths(dir);
  const config = {
    printerIp: '192.0.2.10',
    printerPassword: 'x',
    cameraEnabled: false,
    cameraUrl: 'http://192.0.2.10:8080',
    corsPolicy: { kind: 'any' },
    serviceApiKey: '',
    dataDir: dir,
  } as unknown as ServiceConfig;
  await cacheGcodeBuffer('cached part.gcode', Buffer.from('G1 X1\n'), config);
  await cacheGcodeBuffer('usb part.gcode', Buffer.from('G1 X2\n'), config, 'u-disk');
  server = createServer(
    createRestRouter(new StubStore() as unknown as StateStore, config, null, null, {
      isConnected: true,
      on: () => {},
    } as unknown as MqttBridge),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetDataPathsForTest();
  rmSync(dir, { recursive: true, force: true });
});

async function cachedAmong(...names: string[]): Promise<string[]> {
  return cachedOn('', ...names);
}

async function cachedOn(source: string, ...names: string[]): Promise<string[]> {
  const q = names.map((n) => `file=${encodeURIComponent(n)}`).join('&');
  const res = await fetch(`${base}/api/files/cached?${q}${source ? `&source=${source}` : ''}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { cached: string[] }).cached;
}

describe('GET /api/files/cached (ELEG-220)', () => {
  it('reports a file that is in the cache', async () => {
    expect(await cachedAmong('cached part.gcode')).toEqual(['cached part.gcode']);
  });

  it('does not report a name that is not cached, and keeps the one that is', async () => {
    expect(await cachedAmong('never cached.gcode')).toEqual([]);
    expect(await cachedAmong('never cached.gcode', 'cached part.gcode')).toEqual([
      'cached part.gcode',
    ]);
  });

  it('answers for the storage the client names, local when it names none (ELEG-206)', async () => {
    expect(await cachedOn('u-disk', 'usb part.gcode', 'cached part.gcode')).toEqual([
      'usb part.gcode',
    ]);
    expect(await cachedAmong('usb part.gcode', 'cached part.gcode')).toEqual(['cached part.gcode']);
  });
});
