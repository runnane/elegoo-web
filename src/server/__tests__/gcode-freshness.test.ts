/**
 * ELEG-207: a slicer re-exporting under the same name puts new content on the printer under
 * an old cache key. The cache must notice — via the 1044 listing's `create_time`/`size` —
 * and stop serving the old bytes, and the idle precacher must fetch the new version.
 *
 * Driven against a local fake printer on an ephemeral port — nothing touches a real printer.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, get, type Server } from 'http';
import type { AddressInfo } from 'net';
import { mkdtemp, readdir, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { gcodeCacheDir, initDataPaths, resetDataPathsForTest } from '../data-paths.js';
import {
  cacheGcodeBuffer,
  gcodeCacheKey,
  handleFileDownload,
  isGcodeCached,
  precacheGcodeAsync,
} from '../rest-api.js';
import {
  judgeCached,
  recordListing,
  resetListingsForTest,
  stampOf,
  stampsDiffer,
} from '../gcode-freshness.js';
import { GcodePrecacher } from '../gcode-precache.js';
import type { ServiceConfig } from '../config.js';
import type { FileEntry, PrinterStatus } from '../../types.js';

const config = { printerIp: '127.0.0.1', printerPassword: 'x' } as ServiceConfig;
const IDLE = { machine_status: { status: 1, sub_status: 0 } } as unknown as PrinterStatus;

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

const settle = () => new Promise((r) => setTimeout(r, 60));

describe('judgeCached', () => {
  it('serves the cache when the listing does not know the file', () => {
    expect(judgeCached({ stamp: { create_time: 1 } }, undefined)).toEqual({ fresh: true });
    expect(judgeCached(null, undefined)).toEqual({ fresh: true });
  });

  it('is stale exactly when a field both sides report differs', () => {
    expect(judgeCached({ stamp: { create_time: 100 } }, { create_time: 200 }).fresh).toBe(false);
    // Older counts too: the comparison is "different", not "newer".
    expect(judgeCached({ stamp: { create_time: 200 } }, { create_time: 100 }).fresh).toBe(false);
    expect(
      judgeCached({ stamp: { create_time: 1, size: 5 } }, { create_time: 1, size: 6 }).fresh,
    ).toBe(false);
    expect(judgeCached({ stamp: { create_time: 100 } }, { create_time: 100 }).fresh).toBe(true);
    // A field only one side reports decides nothing.
    expect(judgeCached({ stamp: { size: 5 } }, { create_time: 100, size: 5 }).fresh).toBe(true);
  });

  it('adopts the listing for a cached file with no record (cached before ELEG-207)', () => {
    expect(judgeCached(null, { create_time: 7 })).toEqual({
      fresh: true,
      adopt: { create_time: 7 },
    });
  });

  it('keeps an upload fresh across the stale listing, then adopts the first that differs', () => {
    const upload = { uploadedOver: { create_time: 100 } };
    expect(judgeCached(upload, { create_time: 100 })).toEqual({ fresh: true });
    expect(judgeCached(upload, { create_time: 300 })).toEqual({
      fresh: true,
      adopt: { create_time: 300 },
    });
    expect(judgeCached({ uploadedOver: null }, { create_time: 5 })).toEqual({
      fresh: true,
      adopt: { create_time: 5 },
    });
  });

  it('reads create_time and size off a listing entry', () => {
    expect(stampOf(entry('a.gcode', 12, 34))).toEqual({ create_time: 12, size: 34 });
    expect(stampOf(undefined)).toBeUndefined();
    expect(stampsDiffer({ create_time: 1 }, { create_time: 2 })).toBe(true);
    expect(stampsDiffer({ create_time: 1 }, { size: 2 })).toBe(false);
  });
});

describe('the cache against a re-sliced file (ELEG-207)', () => {
  let dataDir: string;
  const servers: Server[] = [];

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'eleg207-'));
    initDataPaths(dataDir);
  });

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections();
      s.close();
    }
    resetListingsForTest();
    resetDataPathsForTest();
    await rm(dataDir, { recursive: true, force: true });
  });

  function listen(server: Server): Promise<number> {
    servers.push(server);
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    });
  }

  /**
   * A fake printer serving whatever `content` held when the request arrived, counting
   * requests. `hold`, when set, delays the answer to the next request until it resolves.
   */
  async function fakePrinter() {
    const state: { content: string; requests: number; hold: Promise<void> | null } = {
      content: 'G1 X1 ; v1\n',
      requests: 0,
      hold: null,
    };
    const port = await listen(
      createServer((_req, res) => {
        state.requests++;
        const body = state.content;
        const send = () => {
          res.writeHead(200, { 'Content-Length': String(Buffer.byteLength(body)) });
          res.end(body);
        };
        const hold = state.hold;
        state.hold = null;
        if (hold) void hold.then(send);
        else send();
      }),
    );
    return { state, port };
  }

  const cachedBytes = (name: string) =>
    readFile(join(gcodeCacheDir(), gcodeCacheKey(config.printerIp, name)), 'utf8');

  function browserGet(port: number): Promise<{ status?: number; body: string }> {
    return new Promise((resolve, reject) => {
      get({ host: '127.0.0.1', port, path: '/' }, (r) => {
        let body = '';
        r.on('data', (c: Buffer) => {
          body += c.toString();
        });
        r.on('close', () => resolve({ status: r.statusCode, body }));
      }).on('error', reject);
    });
  }

  it('is not a cache hit once the listing reports a different create_time', async () => {
    const printer = await fakePrinter();
    recordListing(config.printerIp, [entry('part.gcode', 100)]);
    const first = await precacheGcodeAsync('part.gcode', config, 'local', 'user', printer.port);
    expect(first).toMatchObject({ ok: true, cached: false });

    // Control: the same create_time is still a hit, and the printer is not asked again.
    expect(await isGcodeCached('part.gcode', config)).toBe(true);
    const again = await precacheGcodeAsync('part.gcode', config, 'local', 'user', printer.port);
    expect(again).toMatchObject({ ok: true, cached: true });
    expect(printer.state.requests).toBe(1);

    // The slicer re-exports under the same name.
    printer.state.content = 'G1 X2 ; v2, re-sliced\n';
    recordListing(config.printerIp, [entry('part.gcode', 200)]);
    expect(await isGcodeCached('part.gcode', config)).toBe(false);
    const refetch = await precacheGcodeAsync('part.gcode', config, 'local', 'user', printer.port);
    expect(refetch).toMatchObject({ ok: true, cached: false });
    expect(printer.state.requests).toBe(2);
    expect(await cachedBytes('part.gcode')).toBe('G1 X2 ; v2, re-sliced\n');
    // ...and the new version is a hit from now on.
    expect(await isGcodeCached('part.gcode', config)).toBe(true);
  });

  it('makes the download proxy fetch the new version instead of serving the old bytes', async () => {
    const printer = await fakePrinter();
    recordListing(config.printerIp, [entry('part.gcode', 100)]);
    await precacheGcodeAsync('part.gcode', config, 'local', 'user', printer.port);
    const proxy = await listen(
      createServer((_req, res) => {
        void handleFileDownload(res, 'part.gcode', 'part.gcode', 'local', true, config, {
          port: printer.port,
          timeoutMs: 5000,
        });
      }),
    );

    // Control: unchanged, the proxy serves the cache.
    expect(await browserGet(proxy)).toEqual({ status: 200, body: 'G1 X1 ; v1\n' });
    expect(printer.state.requests).toBe(1);

    printer.state.content = 'G1 X2 ; v2\n';
    recordListing(config.printerIp, [entry('part.gcode', 200)]);
    expect(await browserGet(proxy)).toEqual({ status: 200, body: 'G1 X2 ; v2\n' });
    expect(printer.state.requests).toBe(2);
    await until(async () => (await cachedBytes('part.gcode')) === 'G1 X2 ; v2\n', 'the re-cache');
  });

  it('serves the cache when no listing knows the file', async () => {
    await cacheGcodeBuffer('offline.gcode', Buffer.from('G1 X3\n'), config);
    expect(await isGcodeCached('offline.gcode', config)).toBe(true);
  });

  it('keeps an upload a hit until a listing after it reports another version', async () => {
    recordListing(config.printerIp, [entry('up.gcode', 100)]);
    await cacheGcodeBuffer('up.gcode', Buffer.from('uploaded\n'), config);
    // The listing has not caught up with the upload yet: still a hit.
    expect(await isGcodeCached('up.gcode', config)).toBe(true);
    // The upload itself arrives in the listing: adopted, still a hit.
    recordListing(config.printerIp, [entry('up.gcode', 300)]);
    expect(await isGcodeCached('up.gcode', config)).toBe(true);
    // A later re-slice straight from the slicer: stale.
    recordListing(config.printerIp, [entry('up.gcode', 400)]);
    expect(await isGcodeCached('up.gcode', config)).toBe(false);
  });

  it('keeps its records out of the cache directory, so eviction counts only gcode', async () => {
    recordListing(config.printerIp, [entry('a.gcode', 1)]);
    await cacheGcodeBuffer('a.gcode', Buffer.from('a\n'), config);
    expect(await readdir(gcodeCacheDir())).toEqual([gcodeCacheKey(config.printerIp, 'a.gcode')]);
  });

  describe('the idle precacher', () => {
    function precacherAgainst(port: number) {
      return new GcodePrecacher({
        status: () => IDLE,
        isCached: (name) => isGcodeCached(name, config),
        onListing: (files) => recordListing(config.printerIp, files),
        download: (name) => precacheGcodeAsync(name, config, 'local', 'background', port),
        requestList: () => {},
        max: 10,
      });
    }

    it('re-queues a cached name whose listing reports a newer create_time', async () => {
      const printer = await fakePrinter();
      const precacher = precacherAgainst(printer.port);
      await precacher.onFileList([entry('part.gcode', 100)]);
      await until(async () => isGcodeCached('part.gcode', config), 'the first precache');
      expect(printer.state.requests).toBe(1);

      printer.state.content = 'G1 X2 ; v2\n';
      await precacher.onFileList([entry('part.gcode', 200)]);
      await until(() => printer.state.requests === 2, 'the re-sliced file to be fetched');
      await until(
        async () => (await cachedBytes('part.gcode')) === 'G1 X2 ; v2\n',
        'the new version in the cache',
      );
    });

    it('fetches the new version when it is listed while the old one is downloading', async () => {
      const printer = await fakePrinter();
      let release!: () => void;
      printer.state.hold = new Promise<void>((r) => {
        release = r;
      });
      const precacher = precacherAgainst(printer.port);
      await precacher.onFileList([entry('part.gcode', 100)]);
      await until(() => printer.state.requests === 1, 'the first download to start');

      // The re-slice lands mid-download: that request still answers with the v1 bytes...
      printer.state.content = 'G1 X2 ; v2\n';
      await precacher.onFileList([entry('part.gcode', 200)]);
      release();
      // ...and the v2 listing must still get its own download once the v1 one finishes.
      await until(() => printer.state.requests === 2, 'the new version to be fetched');
      await until(
        async () => (await cachedBytes('part.gcode').catch(() => '')) === 'G1 X2 ; v2\n',
        'the new version in the cache',
      );
    });

    it('does not re-fetch a cached name whose create_time is unchanged', async () => {
      const printer = await fakePrinter();
      const first = precacherAgainst(printer.port);
      await first.onFileList([entry('part.gcode', 100)]);
      // Arranged on the bytes landing, not on isGcodeCached, so an over-eager staleness
      // check fails the assertions below rather than this setup.
      await until(
        async () => (await cachedBytes('part.gcode').catch(() => '')) === 'G1 X1 ; v1\n',
        'the first precache',
      );

      // A fresh precacher (nothing attempted), so only the cache's own verdict can skip it.
      const second = precacherAgainst(printer.port);
      await second.onFileList([entry('part.gcode', 100)]);
      await settle();
      expect(await isGcodeCached('part.gcode', config)).toBe(true);
      expect(printer.state.requests).toBe(1);
    });
  });
});
