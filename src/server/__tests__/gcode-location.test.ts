/**
 * ELEG-206: the gcode cache and the idle precache cover the USB drive and subfolders, not
 * only the printer's local root. Pins the key (local root unchanged, every other location
 * apart), the USB download path, a cache hit for a USB file through the proxy, freshness kept
 * apart per location, and how the active print's storage is resolved for the preview.
 *
 * Driven against local fake printers on ephemeral ports — nothing touches a real printer.
 */
import { EventEmitter } from 'events';
import { existsSync } from 'fs';
import { mkdtemp, rm } from 'fs/promises';
import { createServer, get, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServiceConfig } from '../config.js';
import { gcodeCacheDir, initDataPaths, resetDataPathsForTest } from '../data-paths.js';
import { recordListing, resetListingsForTest } from '../gcode-freshness.js';
import {
  gcodeLocation,
  joinListedPath,
  locationRef,
  notePrintStartCommand,
  notePrintStarted,
  parseLocationRef,
  resetStartedPrintsForTest,
} from '../gcode-location.js';
import { GcodePrecacher } from '../gcode-precache.js';
import type { MqttBridge } from '../mqtt-bridge.js';
import {
  cacheGcodeBuffer,
  createRestRouter,
  gcodeCacheKey,
  handleFileDownload,
  isGcodeCached,
  precacheGcodeAsync,
  resolveGcodeLocation,
} from '../rest-api.js';
import type { StateStore } from '../state-store.js';
import type { FileEntry, PrinterStatus } from '../../types.js';

const config = { printerIp: '127.0.0.1', printerPassword: 'x' } as ServiceConfig;
const entry = (filename: string, create_time?: number, size = 9): FileEntry => ({
  filename,
  type: 'file',
  size,
  create_time,
});

async function until(cond: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('gcodeCacheKey (ELEG-206)', () => {
  it('keeps the local-root key byte-identical to the key before ELEG-206', () => {
    // sha256("192.0.2.10\0part.gcode"), first 16 hex — the formula at 56de816, computed apart.
    expect(gcodeCacheKey('192.0.2.10', 'part.gcode')).toBe('3a3b1a9f1a11357f.gcode');
    expect(gcodeCacheKey('192.0.2.10', 'part.gcode', 'local')).toBe('3a3b1a9f1a11357f.gcode');
  });

  it('gives a USB file a different key from a same-named local file', () => {
    const local = gcodeCacheKey('192.0.2.10', 'part.gcode', 'local');
    const usb = gcodeCacheKey('192.0.2.10', 'part.gcode', 'u-disk');
    expect(usb).not.toBe(local);
    // The bridge's spelling is the same storage, and a leading slash the same path.
    expect(gcodeCacheKey('192.0.2.10', 'part.gcode', 'udisk')).toBe(usb);
    expect(gcodeCacheKey('192.0.2.10', '/part.gcode', 'u-disk')).toBe(usb);
  });

  it('keeps a subfolder file apart from the root file of the same name', () => {
    expect(gcodeCacheKey('192.0.2.10', 'models/part.gcode')).not.toBe(
      gcodeCacheKey('192.0.2.10', 'part.gcode'),
    );
    expect(gcodeCacheKey('192.0.2.10', 'models/part.gcode', 'u-disk')).not.toBe(
      gcodeCacheKey('192.0.2.10', 'models/part.gcode'),
    );
  });
});

describe('location refs', () => {
  it('round-trip, with the local root as the bare name it always was', () => {
    expect(locationRef(gcodeLocation('a.gcode'))).toBe('a.gcode');
    expect(locationRef(gcodeLocation(joinListedPath('/models', 'a.gcode')))).toBe('models/a.gcode');
    expect(locationRef(gcodeLocation('/a.gcode', 'u-disk'))).toBe('u-disk:a.gcode');
    expect(parseLocationRef('u-disk:models/a.gcode')).toEqual({
      storage: 'u-disk',
      path: 'models/a.gcode',
    });
    expect(parseLocationRef('models/a.gcode')).toEqual({
      storage: 'local',
      path: 'models/a.gcode',
    });
  });
});

describe('the cache across locations (ELEG-206)', () => {
  let dataDir: string;
  const servers: Server[] = [];

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'eleg206-'));
    initDataPaths(dataDir);
  });

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections();
      s.close();
    }
    resetListingsForTest();
    resetStartedPrintsForTest();
    resetDataPathsForTest();
    await rm(dataDir, { recursive: true, force: true });
  });

  function listen(server: Server): Promise<number> {
    servers.push(server);
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    });
  }

  /** A fake printer recording each request path, answering with `body`. */
  async function fakePrinter(body = 'G1 X1 ; usb\n') {
    const paths: string[] = [];
    const port = await listen(
      createServer((req, res) => {
        paths.push(req.url ?? '');
        res.writeHead(200, { 'Content-Length': String(Buffer.byteLength(body)) });
        res.end(body);
      }),
    );
    return { paths, port };
  }

  const cacheFile = (path: string, storage?: string) =>
    join(gcodeCacheDir(), gcodeCacheKey(config.printerIp, path, storage));

  function browserGet(port: number, path = '/'): Promise<{ status?: number; body: string }> {
    return new Promise((resolve, reject) => {
      get({ host: '127.0.0.1', port, path }, (r) => {
        let body = '';
        r.on('data', (c: Buffer) => {
          body += c.toString();
        });
        r.on('close', () => resolve({ status: r.statusCode, body }));
      }).on('error', reject);
    });
  }

  it('precaches a USB file from /download/udisk into its own key', async () => {
    const printer = await fakePrinter();
    const r = await precacheGcodeAsync('part.gcode', config, 'u-disk', 'background', printer.port);
    expect(r).toMatchObject({ ok: true, cached: false });
    expect(printer.paths).toHaveLength(1);
    expect(printer.paths[0].startsWith('/download/udisk?')).toBe(true);
    expect(existsSync(cacheFile('part.gcode', 'u-disk'))).toBe(true);
    expect(existsSync(cacheFile('part.gcode'))).toBe(false);
    expect(await isGcodeCached('part.gcode', config, 'u-disk')).toBe(true);
    expect(await isGcodeCached('part.gcode', config)).toBe(false);
  });

  it('the idle precacher queues a file from its USB-drive listing and downloads it into the USB key', async () => {
    const printer = await fakePrinter();
    const status = {
      machine_status: { status: 1, sub_status: 0 },
      external_device: { u_disk: true },
    } as unknown as PrinterStatus;
    const lists: Array<{ id: number; storage: string; dir: string }> = [];
    // Wired the way index.ts wires it, but against the fake printer's port.
    const precacher = new GcodePrecacher({
      status: () => status,
      isCached: (ref) => {
        const loc = parseLocationRef(ref);
        return isGcodeCached(loc.path, config, loc.storage);
      },
      onListing: (files, storage, dir) => recordListing(config.printerIp, files, storage, dir),
      download: (ref) => {
        const loc = parseLocationRef(ref);
        return precacheGcodeAsync(loc.path, config, loc.storage, 'background', printer.port);
      },
      requestList: (storage, dir) => {
        lists.push({ id: 900 + lists.length, storage, dir });
        return 900 + lists.length - 1;
      },
      max: 10,
    });
    precacher.onStatus();
    const usb = lists.find((l) => l.storage === 'u-disk');
    expect(usb).toBeDefined();
    expect(precacher.owns(usb?.id)).toBe(true);
    await precacher.onResponse(1044, {
      id: usb?.id,
      result: { file_list: [entry('usb part.gcode', 100)] },
    });
    await until(() => isGcodeCached('usb part.gcode', config, 'u-disk'), 'the USB precache');
    expect(printer.paths).toHaveLength(1);
    expect(printer.paths[0]).toMatch(/^\/download\/udisk\?.*file_name=usb%20part\.gcode$/);
    expect(existsSync(cacheFile('usb part.gcode'))).toBe(false);
  });

  it('serves a cached USB file through the download proxy without asking the printer', async () => {
    const printer = await fakePrinter('from the printer\n');
    await cacheGcodeBuffer('part.gcode', Buffer.from('G1 X1 ; usb cached\n'), config, 'u-disk');
    const proxy = await listen(
      createServer((_req, res) => {
        void handleFileDownload(res, 'part.gcode', 'part.gcode', 'u-disk', true, config, {
          port: printer.port,
          timeoutMs: 5000,
          // As mid-print: a miss would be refused, so a 200 can only be the cache.
          busyReason: 'printing',
        });
      }),
    );
    expect(await browserGet(proxy)).toEqual({ status: 200, body: 'G1 X1 ; usb cached\n' });
    expect(printer.paths).toEqual([]);
  });

  it('does not let a same-named local and USB file invalidate each other', async () => {
    await cacheGcodeBuffer('part.gcode', Buffer.from('local\n'), config, 'local');
    await cacheGcodeBuffer('part.gcode', Buffer.from('usb\n'), config, 'u-disk');
    recordListing(config.printerIp, [entry('part.gcode', 100)], 'local', '/');
    recordListing(config.printerIp, [entry('part.gcode', 500)], 'u-disk', '/');
    // Both adopt their own location's listing.
    expect(await isGcodeCached('part.gcode', config, 'local')).toBe(true);
    expect(await isGcodeCached('part.gcode', config, 'u-disk')).toBe(true);

    // The USB file is re-sliced: only the USB copy goes stale.
    recordListing(config.printerIp, [entry('part.gcode', 600)], 'u-disk', '/');
    expect(await isGcodeCached('part.gcode', config, 'u-disk')).toBe(false);
    expect(await isGcodeCached('part.gcode', config, 'local')).toBe(true);

    // And the reverse.
    recordListing(config.printerIp, [entry('part.gcode', 200)], 'local', '/');
    expect(await isGcodeCached('part.gcode', config, 'local')).toBe(false);
  });

  it('keeps a subfolder listing from marking the root file of the same name stale', async () => {
    await cacheGcodeBuffer('part.gcode', Buffer.from('root\n'), config);
    recordListing(config.printerIp, [entry('part.gcode', 100)], 'local', '/');
    expect(await isGcodeCached('part.gcode', config)).toBe(true);
    recordListing(config.printerIp, [entry('part.gcode', 900)], 'local', '/models');
    expect(await isGcodeCached('part.gcode', config)).toBe(true);
  });
});

describe('resolveGcodeLocation — the active print, for the preview (ELEG-206)', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'eleg206r-'));
    initDataPaths(dataDir);
  });

  afterEach(async () => {
    resetListingsForTest();
    resetStartedPrintsForTest();
    resetDataPathsForTest();
    await rm(dataDir, { recursive: true, force: true });
  });

  const resolve = (name: string) => resolveGcodeLocation(name, config);
  const at = (storage: string, path: string) => ({ storage, path });

  it('is the local storage when nothing says otherwise', async () => {
    expect(await resolve('part.gcode')).toEqual(at('local', 'part.gcode'));
  });

  it('is the storage whose listing holds the file, local first', async () => {
    recordListing(config.printerIp, [entry('usb.gcode', 1)], 'u-disk', '/');
    expect(await resolve('usb.gcode')).toEqual(at('u-disk', 'usb.gcode'));
    recordListing(config.printerIp, [entry('usb.gcode', 1)], 'local', '/');
    expect(await resolve('usb.gcode')).toEqual(at('local', 'usb.gcode'));
  });

  it('finds a subfolder file for a bare status name, when exactly one listing entry has it', async () => {
    recordListing(config.printerIp, [entry('deep.gcode', 1)], 'local', '/models');
    expect(await resolve('deep.gcode')).toEqual(at('local', 'models/deep.gcode'));
    // The status may name it with the folder too.
    expect(await resolve('models/deep.gcode')).toEqual(at('local', 'models/deep.gcode'));
    // Two candidates: ambiguous, so no guess — the path as asked.
    recordListing(config.printerIp, [entry('deep.gcode', 1)], 'u-disk', '/parts');
    expect(await resolve('deep.gcode')).toEqual(at('local', 'deep.gcode'));
  });

  it('follows the print start this service sent, over a same-named local file', async () => {
    recordListing(config.printerIp, [entry('part.gcode', 1)], 'local', '/');
    // The protocol reference: a u-disk start names the file with a leading slash.
    notePrintStartCommand(config.printerIp, {
      id: 3,
      method: 1020,
      params: { filename: '/part.gcode', storage_media: 'u-disk' },
    });
    expect(await resolve('part.gcode')).toEqual(at('u-disk', 'part.gcode'));
    expect(await resolve('/part.gcode')).toEqual(at('u-disk', 'part.gcode'));
    expect(await resolve('other.gcode')).toEqual(at('local', 'other.gcode'));
  });

  it('matches a started subfolder file by its file name, and forgets it when another print starts', async () => {
    notePrintStartCommand(config.printerIp, {
      id: 4,
      method: 1020,
      params: { filename: 'models/a.gcode', storage_media: 'local' },
    });
    expect(await resolve('a.gcode')).toEqual(at('local', 'models/a.gcode'));
    notePrintStarted(config.printerIp, 'a.gcode'); // the same print: kept
    expect(await resolve('a.gcode')).toEqual(at('local', 'models/a.gcode'));
    notePrintStarted(config.printerIp, 'b.gcode'); // started at the printer's screen
    expect(await resolve('a.gcode')).toEqual(at('local', 'a.gcode'));
  });

  it('falls back to a USB cached copy when there is no local one', async () => {
    await cacheGcodeBuffer('cached.gcode', Buffer.from('usb\n'), config, 'u-disk');
    expect(await resolve('cached.gcode')).toEqual(at('u-disk', 'cached.gcode'));
    await cacheGcodeBuffer('cached.gcode', Buffer.from('local\n'), config, 'local');
    expect(await resolve('cached.gcode')).toEqual(at('local', 'cached.gcode'));
  });

  it('GET /api/files/download?source=auto serves the USB copy of the active print', async () => {
    // TEST-NET-1 (RFC 5737): a cache miss here could reach nothing.
    const routed = {
      ...config,
      printerIp: '192.0.2.10',
      cameraEnabled: false,
      cameraUrl: 'http://192.0.2.10:8080',
      corsPolicy: { kind: 'any' },
      serviceApiKey: '',
      dataDir,
    } as unknown as ServiceConfig;
    await cacheGcodeBuffer('print.gcode', Buffer.from('G1 ; usb print\n'), routed, 'u-disk');
    recordListing(routed.printerIp, [entry('print.gcode', 1)], 'u-disk', '/');
    class StubStore extends EventEmitter {
      attributes = {};
      // Printing: a cache miss would be refused with 409, so a 200 is the cache.
      status = { machine_status: { status: 2, sub_status: 0 } };
      canvas = {};
      files = [];
      thumbnail = null;
    }
    const server = createServer(
      createRestRouter(new StubStore() as unknown as StateStore, routed, null, null, {
        isConnected: true,
        on: () => {},
      } as unknown as MqttBridge),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const hit = await fetch(`${base}/api/files/download?file=print.gcode&source=auto`);
      expect(hit.status).toBe(200);
      expect(await hit.text()).toBe('G1 ; usb print\n');
      // Control: asked for the local storage, the same name is not cached there.
      const miss = await fetch(`${base}/api/files/download?file=print.gcode&source=local`);
      expect(miss.status).toBe(409);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
