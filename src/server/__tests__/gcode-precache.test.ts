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
  listsLocalRoot,
  newestGcode,
  planPrecache,
  PRECACHE_LIST_PARAMS,
} from '../gcode-precache.js';
import type { FileEntry, PrinterStatus } from '../../types.js';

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
  restamps: string[][];
}

function harness(initial: PrinterStatus | null = IDLE, max = 10): Harness {
  let current: PrinterStatus | null = initial;
  const cached = new Set<string>();
  const started: string[] = [];
  const waiting: Array<{ name: string; resolve: (r: { ok: boolean }) => void }> = [];
  let inFlight = 0;
  let peak = 0;
  let lists = 0;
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
    requestList: () => {
      lists++;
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
    listRequests: () => lists,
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

describe('listsLocalRoot', () => {
  it('accepts only a local listing of the root', () => {
    expect(listsLocalRoot(PRECACHE_LIST_PARAMS)).toBe(true);
    expect(listsLocalRoot({ storage_media: 'local' })).toBe(true);
    expect(listsLocalRoot({ storage_media: 'local', dir: '' })).toBe(true);
    expect(listsLocalRoot({ storage_media: 'local', dir: '/models' })).toBe(false);
    expect(listsLocalRoot({ storage_media: 'udisk', dir: '' })).toBe(false);
    expect(listsLocalRoot({ storage_media: 'u-disk', dir: '/' })).toBe(false);
    expect(listsLocalRoot(undefined)).toBe(false);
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
    expect(planPrecache(files, new Set(['a.gcode', 'b.gcode']), new Set(), 2)).toEqual([]);
    expect(planPrecache(files, new Set(['a.gcode']), new Set(), 2)).toEqual(['b.gcode']);
  });

  it('skips files already attempted', () => {
    const files = [file('a.gcode', 2), file('b.gcode', 1)];
    expect(planPrecache(files, new Set(), new Set(['a.gcode']), 10)).toEqual(['b.gcode']);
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

  it('acts only on a 1044 reply whose id was a local-root request', async () => {
    const h = harness();
    const list = { result: { error_code: 0, file_list: [file('a.gcode', 1)] } };
    h.precacher.onSent({ id: 7, method: 1044, params: { storage_media: 'udisk', dir: '' } });
    await h.precacher.onResponse(1044, { id: 7, method: 1044, ...list });
    await h.precacher.onResponse(1044, { id: 99, method: 1044, ...list });
    await flush();
    expect(h.started).toEqual([]);
    h.precacher.onSent({ id: 8, method: 1044, params: { ...PRECACHE_LIST_PARAMS } });
    await h.precacher.onResponse(1044, { id: 8, method: 1044, ...list });
    await flush();
    expect(h.started).toEqual(['a.gcode']);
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
