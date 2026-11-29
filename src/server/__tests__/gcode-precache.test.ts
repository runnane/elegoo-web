import { mkdir, mkdtemp, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { gcodeCacheDir, initDataPaths, resetDataPathsForTest } from '../data-paths.js';
import { gcodeCacheKey, restampGcodeCache } from '../rest-api.js';
import type { ServiceConfig } from '../config.js';
import {
  GcodePrecacher,
  isIdleForPrecache,
  MAX_PRECACHE_SUBDIRS,
  newestAcross,
  planPrecache,
  precacheListingTarget,
  precacheListParams,
  type Listing,
} from '../gcode-precache.js';
import type { FileEntry, PrinterStatus } from '../../types.js';

const localRoot = (files: FileEntry[]): Listing => ({ storage: 'local', dir: '/', files });
const newestGcode = (files: FileEntry[], max: number) => newestAcross([localRoot(files)], max);

/**
 * ELEG-201: the printer does not serve `/download` mid-print (ELEG-136), so gcode is
 * precached while it is idle. These pin the decisions — which files, in which order, how
 * many, only when idle, one download at a time — and the runner's serialisation. No test
 * here talks to a printer: the download is a stub.
 */

const file = (filename: string, create_time?: number, type = 'file'): FileEntry => ({
  filename,
  type,
  size: 1,
  create_time,
});

const status = (machine: number, sub = 0): PrinterStatus =>
  ({ machine_status: { status: machine, sub_status: sub } }) as unknown as PrinterStatus;

const IDLE = status(1);
const PRINTING = status(2, 2051);
const withDrive = (s: PrinterStatus): PrinterStatus =>
  ({ ...s, external_device: { u_disk: true } }) as unknown as PrinterStatus;

/** Let queued microtasks (awaited stubs) run. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

interface Harness {
  precacher: GcodePrecacher;
  started: string[];
  maxInFlight: () => number;
  finish: (ok?: boolean) => Promise<void>;
  setStatus: (s: PrinterStatus | null) => void;
  cached: Set<string>;
  listRequests: () => number;
  /** Every listing asked for, in order, with the id `requestList` returned for it. */
  lists: Array<{ id: number; storage: string; dir: string }>;
  restamps: string[][];
}

function harness(initial: PrinterStatus | null = IDLE, max = 10): Harness {
  let current: PrinterStatus | null = initial;
  const cached = new Set<string>();
  const started: string[] = [];
  const waiting: Array<{ name: string; resolve: (r: { ok: boolean }) => void }> = [];
  let inFlight = 0;
  let peak = 0;
  const lists: Array<{ id: number; storage: string; dir: string }> = [];
  const restamps: string[][] = [];
  const precacher = new GcodePrecacher({
    restamp: async (names) => {
      restamps.push(names);
    },
    status: () => current,
    isCached: async (n) => cached.has(n),
    download: (n) => {
      started.push(n);
      inFlight++;
      peak = Math.max(peak, inFlight);
      return new Promise((resolve) => waiting.push({ name: n, resolve }));
    },
    requestList: (storage, dir) => {
      const id = 5000 + lists.length;
      lists.push({ id, storage, dir });
      return id;
    },
    max,
  });
  return {
    precacher,
    started,
    cached,
    maxInFlight: () => peak,
    setStatus: (s) => {
      current = s;
    },
    listRequests: () => lists.length,
    lists,
    restamps,
    finish: async (ok = true) => {
      const w = waiting.shift();
      if (!w) throw new Error('no download in flight');
      inFlight--;
      if (ok) cached.add(w.name);
      w.resolve({ ok });
      await flush();
    },
  };
}

describe('isIdleForPrecache', () => {
  it('is true only for machine_status 1', () => {
    expect(isIdleForPrecache(IDLE)).toBe(true);
    expect(isIdleForPrecache(PRINTING)).toBe(false);
    expect(isIdleForPrecache(status(11))).toBe(false); // file transferring
    expect(isIdleForPrecache(status(9))).toBe(false); // updating
    expect(isIdleForPrecache(null)).toBe(false);
  });
});

describe('newestGcode / planPrecache', () => {
  it('orders newest first, drops folders, non-gcode and duplicates, and sorts a missing time last', () => {
    const files = [
      file('old.gcode', 100),
      file('notes.txt', 999),
      file('dir.gcode', 998, 'folder'),
      file('new.GCODE', 300),
      file('mid.gcode', 200),
      file('untimed.gcode'),
      file('mid.gcode', 200),
    ];
    expect(newestGcode(files, 10)).toEqual([
      'new.GCODE',
      'mid.gcode',
      'old.gcode',
      'untimed.gcode',
    ]);
  });

  it('caps the listing before dropping cached files, so nothing older than the cap is fetched', () => {
    const files = [file('a.gcode', 4), file('b.gcode', 3), file('c.gcode', 2), file('d.gcode', 1)];
    // a and b are cached; with a cap of 2 the plan is empty rather than reaching for c and d,
    // which would evict a newer file from the mtime-ordered cache.
    const l = [localRoot(files)];
    expect(planPrecache(l, new Set(['a.gcode', 'b.gcode']), new Set(), 2)).toEqual([]);
    expect(planPrecache(l, new Set(['a.gcode']), new Set(), 2)).toEqual(['b.gcode']);
  });

  it('skips files already attempted', () => {
    const l = [localRoot([file('a.gcode', 2), file('b.gcode', 1)])];
    expect(planPrecache(l, new Set(), new Set(['a.gcode']), 10)).toEqual(['b.gcode']);
  });
});

describe('newestAcross (ELEG-206)', () => {
  it('orders newest first across every location, capped once over the union', () => {
    const listings: Listing[] = [
      localRoot([file('a.gcode', 1), file('models', 9, 'folder')]),
      { storage: 'u-disk', dir: '/', files: [file('a.gcode', 5), file('u.gcode', 3)] },
      { storage: 'local', dir: '/models', files: [file('m.gcode', 4)] },
    ];
    // A same-named file on the USB drive is its own entry, never folded into the local one.
    expect(newestAcross(listings, 10)).toEqual([
      'u-disk:a.gcode',
      'models/m.gcode',
      'u-disk:u.gcode',
      'a.gcode',
    ]);
    expect(newestAcross(listings, 2)).toEqual(['u-disk:a.gcode', 'models/m.gcode']);
  });

  it('builds a subfolder path exactly as the Files view does for the download', () => {
    // files.ts: currentDir.replace(/^\//, '') + '/' + filename, with currentDir '/models'.
    const currentDir = '/models';
    const browserPath = `${currentDir.replace(/^\//, '')}/m.gcode`;
    const [ref] = newestAcross(
      [{ storage: 'local', dir: currentDir, files: [file('m.gcode', 1)] }],
      1,
    );
    expect(ref).toBe(browserPath);
  });
});

describe('precacheListingTarget', () => {
  it('accepts the local storage and the USB drive, at the root or one folder down', () => {
    expect(precacheListingTarget(precacheListParams('local', '/'))).toEqual({
      storage: 'local',
      dir: '/',
    });
    expect(precacheListingTarget({ storage_media: 'local' })).toEqual({
      storage: 'local',
      dir: '/',
    });
    expect(precacheListingTarget({ storage_media: 'local', dir: '' })).toEqual({
      storage: 'local',
      dir: '/',
    });
    expect(precacheListingTarget({ storage_media: 'local', dir: '/models' })).toEqual({
      storage: 'local',
      dir: '/models',
    });
    expect(precacheListingTarget(precacheListParams('u-disk', '/'))).toEqual({
      storage: 'u-disk',
      dir: '/',
    });
    // The bridge's connect-time spelling: what the printer answers to it is unmeasured, so
    // its reply is not taken as the USB drive's.
    expect(precacheListingTarget({ storage_media: 'udisk', dir: '' })).toBeNull();
    expect(precacheListingTarget({ storage_media: 'local', dir: '/a/b' })).toBeNull();
    expect(precacheListingTarget({ storage_media: 'sd-card', dir: '/' })).toBeNull();
    expect(precacheListingTarget({ dir: '/' })).toBeNull();
    expect(precacheListingTarget(undefined)).toBeNull();
  });
});

describe('GcodePrecacher', () => {
  it('downloads new files newest first, strictly one at a time, while idle', async () => {
    const h = harness();
    await h.precacher.onFileList([file('a.gcode', 1), file('b.gcode', 3), file('c.gcode', 2)]);
    await flush();
    expect(h.started).toEqual(['b.gcode']);
    await h.finish();
    expect(h.started).toEqual(['b.gcode', 'c.gcode']);
    await h.finish();
    await h.finish();
    expect(h.started).toEqual(['b.gcode', 'c.gcode', 'a.gcode']);
    expect(h.maxInFlight()).toBe(1);
  });

  it('re-stamps the cache oldest first after a batch, so eviction follows the printer order', async () => {
    const h = harness();
    await h.precacher.onFileList([file('a.gcode', 1), file('b.gcode', 3), file('c.gcode', 2)]);
    await flush();
    await h.finish();
    await h.finish();
    expect(h.restamps).toEqual([]); // not mid-batch
    await h.finish();
    // Downloaded b, c, a — the newest first, so b has the oldest download mtime. The
    // re-stamp gives a the oldest mtime and b the newest.
    expect(h.restamps).toEqual([['a.gcode', 'c.gcode', 'b.gcode']]);
  });

  it('does not start a second download when a new listing arrives mid-download', async () => {
    const h = harness();
    await h.precacher.onFileList([file('a.gcode', 1)]);
    await flush();
    await h.precacher.onFileList([file('a.gcode', 1), file('b.gcode', 2)]);
    await flush();
    expect(h.started).toEqual(['a.gcode']);
    expect(h.maxInFlight()).toBe(1);
    await h.finish();
    expect(h.started).toEqual(['a.gcode', 'b.gcode']);
  });

  it('does not retry at once a file that failed while idle after a listing re-queued it', async () => {
    const h = harness();
    await h.precacher.onFileList([file('a.gcode', 2)]);
    await flush();
    // The listing arrives while a.gcode is in flight, so it is queued again behind it.
    await h.precacher.onFileList([file('a.gcode', 2), file('b.gcode', 1)]);
    await flush();
    await h.finish(false); // a.gcode fails while the printer is idle
    expect(h.started).toEqual(['a.gcode', 'b.gcode']);
  });

  it('does not download an already cached file', async () => {
    const h = harness();
    h.cached.add('a.gcode');
    await h.precacher.onFileList([file('a.gcode', 2), file('b.gcode', 1)]);
    await flush();
    expect(h.started).toEqual(['b.gcode']);
  });

  it('downloads nothing while printing, and resumes when the printer is idle', async () => {
    const h = harness(PRINTING);
    await h.precacher.onFileList([file('a.gcode', 1)]);
    await flush();
    expect(h.started).toEqual([]);
    expect(h.precacher.pending).toEqual(['a.gcode']);
    h.setStatus(IDLE);
    h.precacher.onStatus();
    await flush();
    expect(h.started).toEqual(['a.gcode']);
  });

  it('stops before the next download when a print starts', async () => {
    const h = harness();
    await h.precacher.onFileList([file('a.gcode', 2), file('b.gcode', 1)]);
    await flush();
    h.setStatus(PRINTING);
    await h.finish();
    expect(h.started).toEqual(['a.gcode']);
    expect(h.precacher.pending).toEqual(['b.gcode']);
  });

  it('replans a file whose download failed because a print started, but not one that failed while idle', async () => {
    const h = harness();
    await h.precacher.onFileList([file('a.gcode', 2), file('b.gcode', 1)]);
    await flush();
    h.setStatus(PRINTING);
    await h.finish(false); // a failed mid-print
    h.setStatus(IDLE);
    await h.precacher.onFileList([file('a.gcode', 2), file('b.gcode', 1)]);
    await flush();
    expect(h.started).toEqual(['a.gcode', 'a.gcode']);
    await h.finish(false); // a failed again, this time while idle
    expect(h.started).toEqual(['a.gcode', 'a.gcode', 'b.gcode']);
    await h.finish();
    await h.precacher.onFileList([file('a.gcode', 2), file('b.gcode', 1)]);
    await flush();
    expect(h.started).toEqual(['a.gcode', 'a.gcode', 'b.gcode']);
  });

  it('asks for a local-root listing on entering idle, and not on every idle status', () => {
    const h = harness(PRINTING);
    h.precacher.onStatus();
    expect(h.listRequests()).toBe(0);
    h.setStatus(IDLE);
    h.precacher.onStatus();
    h.precacher.onStatus();
    expect(h.listRequests()).toBe(1);
    h.precacher.onConnected();
    h.precacher.onStatus();
    expect(h.listRequests()).toBe(2);
  });

  it('acts only on a 1044 reply whose id was an attributable request', async () => {
    const h = harness();
    const list = { result: { error_code: 0, file_list: [file('a.gcode', 1)] } };
    h.precacher.onSent({ id: 7, method: 1044, params: { storage_media: 'sd-card', dir: '/' } });
    await h.precacher.onResponse(1044, { id: 7, method: 1044, ...list });
    await h.precacher.onResponse(1044, { id: 99, method: 1044, ...list });
    await flush();
    expect(h.started).toEqual([]);
    h.precacher.onSent({ id: 8, method: 1044, params: precacheListParams('local', '/') });
    await h.precacher.onResponse(1044, { id: 8, method: 1044, ...list });
    await flush();
    expect(h.started).toEqual(['a.gcode']);
  });

  it('owns only the listings it sent itself, never a browser one with the same params', () => {
    const h = harness(PRINTING);
    h.setStatus(IDLE);
    h.precacher.onStatus();
    const [own] = h.lists;
    // The bridge relays every command, the precache's own included, to onSent.
    h.precacher.onSent({ id: own.id, method: 1044, params: precacheListParams('local', '/') });
    expect(h.precacher.owns(own.id)).toBe(true);
    // The browser's Files view, Local tab: the very same params, a different id.
    h.precacher.onSent({ id: 4242, method: 1044, params: precacheListParams('local', '/') });
    expect(h.precacher.owns(4242)).toBe(false);
  });

  it('lists the USB drive root on entering idle only with a drive in, and owns that listing', () => {
    const noDrive = harness(PRINTING);
    noDrive.setStatus(IDLE);
    noDrive.precacher.onStatus();
    expect(noDrive.lists.map((l) => `${l.storage}${l.dir}`)).toEqual(['local/']);

    const h = harness(PRINTING);
    h.setStatus(withDrive(IDLE));
    h.precacher.onStatus();
    expect(h.lists.map((l) => `${l.storage}${l.dir}`)).toEqual(['local/', 'u-disk/']);
    const usb = h.lists[1];
    expect(h.precacher.owns(usb.id)).toBe(true);
  });

  it('queues a file from a USB-drive listing under its own ref, newest first with local files', async () => {
    const h = harness(PRINTING);
    h.setStatus(withDrive(IDLE));
    h.precacher.onStatus();
    const [local, usb] = h.lists;
    h.cached.add('part.gcode'); // the local file of the same name is cached
    await h.precacher.onResponse(1044, {
      id: local.id,
      result: { file_list: [file('part.gcode', 2), file('old.gcode', 1)] },
    });
    await h.precacher.onResponse(1044, {
      id: usb.id,
      result: { file_list: [file('part.gcode', 3)] },
    });
    await flush();
    // The cached local copy does not make the USB one count as cached.
    expect(h.started).toEqual(['old.gcode']);
    expect(h.precacher.pending[0]).toBe('u-disk:part.gcode');
    await h.finish();
    expect(h.started).toEqual(['old.gcode', 'u-disk:part.gcode']);
  });

  it('lists subfolders found in its root listings one at a time, one level deep, capped', async () => {
    const h = harness(PRINTING);
    h.setStatus(IDLE);
    h.precacher.onStatus();
    const [root] = h.lists;
    const folders = Array.from({ length: MAX_PRECACHE_SUBDIRS + 3 }, (_, i) =>
      file(`f${i}`, i, 'folder'),
    );
    await h.precacher.onResponse(1044, { id: root.id, result: { file_list: folders } });
    // One subfolder listing at a time.
    expect(h.lists.map((l) => l.dir)).toEqual(['/', '/f0']);
    const sub = h.lists[1];
    expect(h.precacher.owns(sub.id)).toBe(true);
    // A folder inside a subfolder is not followed.
    await h.precacher.onResponse(1044, {
      id: sub.id,
      result: { file_list: [file('deep', 1, 'folder'), file('s.gcode', 50)] },
    });
    expect(h.lists.map((l) => l.dir)).toEqual(['/', '/f0', '/f1']);
    await flush();
    expect(h.started).toEqual(['f0/s.gcode']);
    // Drain the rest: the pass stops at the cap.
    for (let i = 2; i < 20; i++) {
      const last = h.lists[h.lists.length - 1];
      await h.precacher.onResponse(1044, { id: last.id, result: { file_list: [] } });
    }
    expect(h.lists.length).toBe(1 + MAX_PRECACHE_SUBDIRS);
    expect(h.lists.some((l) => l.dir.includes('deep'))).toBe(false);
  });

  it('does not follow folders in a browser listing', async () => {
    const h = harness();
    h.precacher.onSent({ id: 31, method: 1044, params: precacheListParams('local', '/') });
    await h.precacher.onResponse(1044, {
      id: 31,
      result: { file_list: [file('models', 1, 'folder')] },
    });
    expect(h.lists).toEqual([]);
  });

  it('skips the print-start fallback when the printer is already printing', async () => {
    const h = harness(PRINTING);
    expect(h.precacher.requestOnPrintStart('a.gcode')).toBe(false);
    await flush();
    expect(h.started).toEqual([]);
    expect(h.precacher.pending).toEqual([]);
  });

  it('runs the print-start fallback when the printer is not busy', async () => {
    const h = harness(IDLE);
    expect(h.precacher.requestOnPrintStart('a.gcode')).toBe(true);
    await flush();
    expect(h.started).toEqual(['a.gcode']);
  });

  it('forgets the queue on a printer switch', async () => {
    const h = harness(PRINTING);
    await h.precacher.onFileList([file('a.gcode', 1)]);
    expect(h.precacher.pending).toEqual(['a.gcode']);
    h.precacher.reset();
    expect(h.precacher.pending).toEqual([]);
  });
});

describe('restampGcodeCache', () => {
  it('gives the named cache files strictly increasing mtimes in the order given', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'eleg-201-'));
    try {
      initDataPaths(dir);
      // TEST-NET-1 (RFC 5737), not a real printer.
      const config = { printerIp: '192.0.2.10' } as ServiceConfig;
      await mkdir(gcodeCacheDir(), { recursive: true });
      const path = (n: string) => join(gcodeCacheDir(), gcodeCacheKey(config.printerIp, n));
      // Written newest first, as a batch downloads them.
      for (const n of ['new.gcode', 'mid.gcode', 'old.gcode']) await writeFile(path(n), n);
      await restampGcodeCache(['old.gcode', 'mid.gcode', 'missing.gcode', 'new.gcode'], config);
      const [oldM, midM, newM] = await Promise.all(
        ['old.gcode', 'mid.gcode', 'new.gcode'].map(async (n) => (await stat(path(n))).mtimeMs),
      );
      expect(oldM).toBeLessThan(midM);
      expect(midM).toBeLessThan(newM);
    } finally {
      resetDataPathsForTest();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
