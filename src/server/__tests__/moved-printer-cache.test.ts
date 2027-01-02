/**
 * After a DHCP move `config.printerIp` is the new address, while the cache, the listings and
 * the remembered print starts stay filed under the configured one (`printerKey`). Every read
 * and write in `rest-api.ts` has to use the latter, or the move orphans the cache (ELEG-258).
 *
 * The moved printer is a fake HTTP server on an ephemeral loopback port.
 */
import { createHash } from 'crypto';
import { createServer, get, type Server } from 'http';
import type { AddressInfo } from 'net';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServiceConfig } from '../config.js';
import { gcodeCacheDir, initDataPaths, resetDataPathsForTest } from '../data-paths.js';
import { recordListing, resetListingsForTest } from '../gcode-freshness.js';
import { notePrintStartCommand } from '../gcode-location.js';
import {
  cacheGcodeBuffer,
  gcodeCacheKey,
  handleFileDownload,
  isGcodeCached,
  precacheGcodeAsync,
  resolveGcodeLocation,
  restampGcodeCache,
} from '../rest-api.js';
import type { FileEntry } from '../../types.js';

/** What the printer was configured as, and what it is filed under. */
const CONFIGURED = '192.0.2.10';
/** Where it answers now. */
const config = {
  printerIp: '127.0.0.1',
  printerCacheKey: CONFIGURED,
  printerPassword: 'x',
} as ServiceConfig;

const entry = (filename: string, create_time: number): FileEntry => ({
  filename,
  type: 'file',
  size: 9,
  create_time,
});

const cachePath = (name: string, storage?: string) =>
  join(gcodeCacheDir(), gcodeCacheKey(CONFIGURED, name, storage));

/** A cached file as it was left before the move, put there without `rest-api.ts`. */
async function seed(name: string, storage?: string): Promise<void> {
  await mkdir(gcodeCacheDir(), { recursive: true });
  await writeFile(cachePath(name, storage), 'G28 ; old');
}

/** The listing stamp a cached file is recorded as coming from. */
async function recordedSource(name: string): Promise<unknown> {
  const file = gcodeCacheKey(CONFIGURED, name).replace(/\.gcode$/, '.json');
  return JSON.parse(await readFile(join(dataDir, 'gcode-cache-meta', file), 'utf8'));
}

let dataDir: string;
const servers: Server[] = [];

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'eleg258-cache-'));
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

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

const fakePrinter = (body: string) =>
  listen(
    createServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': String(Buffer.byteLength(body)) });
      res.end(body);
    }),
  );

describe('the gcode cache of a printer that has moved', () => {
  it('finds a file cached before the move', async () => {
    await seed('a.gcode');
    await expect(isGcodeCached('a.gcode', config)).resolves.toBe(true);
  });

  it('judges it against the listings of that printer', async () => {
    await seed('a.gcode');
    recordListing(CONFIGURED, [entry('a.gcode', 100)]);
    await expect(isGcodeCached('a.gcode', config)).resolves.toBe(true);
    recordListing(CONFIGURED, [entry('a.gcode', 200)]);
    await expect(isGcodeCached('a.gcode', config)).resolves.toBe(false);
  });

  it('files an upload under the configured address, with the listing it replaces', async () => {
    recordListing(CONFIGURED, [entry('up.gcode', 100)]);
    await cacheGcodeBuffer('up.gcode', Buffer.from('G28 ; new'), config);
    await expect(readFile(cachePath('up.gcode'), 'utf8')).resolves.toBe('G28 ; new');
    await expect(recordedSource('up.gcode')).resolves.toEqual({
      uploadedOver: { create_time: 100, size: 9 },
    });
  });

  it('restamps the files cached before the move', async () => {
    await seed('a.gcode');
    await seed('b.gcode');
    await restampGcodeCache(['b.gcode', 'a.gcode'], config);
    const b = (await stat(cachePath('b.gcode'))).mtimeMs;
    const a = (await stat(cachePath('a.gcode'))).mtimeMs;
    expect(a - b).toBeCloseTo(1000, -1);
  });

  it('precaches from the new address into the old key', async () => {
    const port = await fakePrinter('G28 ; new');
    recordListing(CONFIGURED, [entry('pre.gcode', 100)]);
    const result = await precacheGcodeAsync('pre.gcode', config, 'local', 'user', port);
    // `cached: false`: nothing was on disk yet, so it was downloaded.
    expect(result).toEqual({ ok: true, cached: false, size: 9 });
    await expect(readFile(cachePath('pre.gcode'), 'utf8')).resolves.toBe('G28 ; new');
    await expect(recordedSource('pre.gcode')).resolves.toEqual({
      stamp: { create_time: 100, size: 9 },
    });
  });

  it('downloads from the new address into the old key', async () => {
    const upstream = await fakePrinter('G28 ; new');
    const proxy = await listen(
      createServer((_req, res) => {
        void handleFileDownload(res, 'dl.gcode', 'dl.gcode', 'local', true, config, {
          port: upstream,
        });
      }),
    );
    recordListing(CONFIGURED, [entry('dl.gcode', 100)]);
    const body = await new Promise<string>((resolve, reject) => {
      get(`http://127.0.0.1:${proxy}/`, (res) => {
        let text = '';
        res.on('data', (chunk: Buffer) => {
          text += chunk.toString();
        });
        res.on('end', () => resolve(text));
      }).on('error', reject);
    });
    expect(body).toBe('G28 ; new');
    // The cache file is renamed into place after the response ends.
    await expect
      .poll(() => recordedSource('dl.gcode').catch(() => null))
      .toEqual({
        stamp: { create_time: 100, size: 9 },
      });
    await expect(readFile(cachePath('dl.gcode'), 'utf8')).resolves.toBe('G28 ; new');
  });
});

describe('where the active print is, after a move', () => {
  // Names are unique per test: remembered print starts live for the whole process.
  const unique = (label: string) =>
    `${createHash('sha256').update(label).digest('hex').slice(0, 8)}.gcode`;

  it('remembers the storage a print was started from', async () => {
    const name = unique('started');
    notePrintStartCommand(CONFIGURED, {
      method: 1020,
      params: { filename: name, storage_media: 'u-disk' },
    });
    await expect(resolveGcodeLocation(name, config)).resolves.toEqual({
      storage: 'u-disk',
      path: name,
    });
  });

  it('asks the listings for the exact path', async () => {
    // A path with a folder, so the bare-name lookup below cannot answer for this one.
    const name = unique('listed');
    recordListing(CONFIGURED, [entry(name, 1)], 'u-disk', 'models');
    await expect(resolveGcodeLocation(`models/${name}`, config)).resolves.toEqual({
      storage: 'u-disk',
      path: `models/${name}`,
    });
  });

  it('asks the listings for a bare name in a subfolder', async () => {
    const name = unique('named');
    recordListing(CONFIGURED, [entry(name, 1)], 'local', 'models');
    await expect(resolveGcodeLocation(name, config)).resolves.toEqual({
      storage: 'local',
      path: `models/${name}`,
    });
  });

  it('looks for the cached copy on the USB drive, and prefers a local one', async () => {
    const name = unique('cached');
    await seed(name, 'u-disk');
    await expect(resolveGcodeLocation(name, config)).resolves.toEqual({
      storage: 'u-disk',
      path: name,
    });
    await seed(name);
    await expect(resolveGcodeLocation(name, config)).resolves.toEqual({
      storage: 'local',
      path: name,
    });
  });
});
