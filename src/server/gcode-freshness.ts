/**
 * Whether a cached gcode file still holds what the printer has under that name (ELEG-207).
 *
 * The cache is keyed by printer and file name (ELEG-105). A slicer re-exporting under the
 * same name — its default — puts new content on the printer under an old key, and the cache
 * used to go on serving the old bytes to the preview, the download proxy and the precacher.
 *
 * The printer's 1044 listing reports a `create_time` (and a `size`) per file, which change
 * when the file is replaced. So each cached file records the listing entry it was downloaded
 * against (a small sidecar under `gcodeCacheMetaDir()`), and a cached file is **stale** when
 * the latest listing of its location (storage + directory, ELEG-206) reports something
 * different for that name. Stale means: not
 * a cache hit, so the next download replaces it and the precacher queues it again.
 *
 * Deliberately separate from key construction (`gcodeCacheKey`): the key says *which* file,
 * this says *which version*. Rules, all in `judgeCached`:
 * - The listing does not know the name (not listed yet, another directory, offline): serve
 *   the cache, as before. Unknown is never stale.
 * - No sidecar (a file cached before this existed): adopt the current listing entry, fresh.
 * - An upload (`uploadedOver`): the bytes are newer than whatever the listing said at upload
 *   time, so that old entry still counts as fresh, and the first listing that differs is
 *   adopted rather than judged — it is the upload itself arriving.
 * - Otherwise: stale exactly when a field both sides report differs. `!==`, not "newer".
 *
 * `size` is compared listing-to-listing only, never against the bytes on disk: nothing here
 * has measured that the listing's size equals the downloaded byte count, and if it did not,
 * every file would read as stale for ever.
 */

import { mkdir, readFile, unlink, writeFile } from 'fs/promises';
import { join } from 'path';
import type { FileEntry } from '../types.js';
import { gcodeCacheMetaDir } from './data-paths.js';
import {
  LOCAL_STORAGE,
  gcodeLocation,
  joinListedPath,
  locationRef,
  parseLocationRef,
  type GcodeLocation,
} from './gcode-location.js';

/** What a listing says about one file's content. */
export interface SourceStamp {
  create_time?: number;
  size?: number;
}

/** The sidecar beside one cached file. */
export interface CachedSource {
  /** The listing entry the cached bytes were downloaded against. */
  stamp?: SourceStamp;
  /** Written by an upload: the listing entry at upload time (null: none), which the bytes replace. */
  uploadedOver?: SourceStamp | null;
}

/** The comparable fields of a listing entry, or undefined when it has none. */
export function stampOf(entry: FileEntry | undefined): SourceStamp | undefined {
  if (!entry) return undefined;
  const stamp: SourceStamp = {};
  if (typeof entry.create_time === 'number') stamp.create_time = entry.create_time;
  if (typeof entry.size === 'number') stamp.size = entry.size;
  return stamp.create_time === undefined && stamp.size === undefined ? undefined : stamp;
}

/** Whether two stamps describe different content: a field both report, with different values. */
export function stampsDiffer(a: SourceStamp, b: SourceStamp): boolean {
  if (a.create_time !== undefined && b.create_time !== undefined && a.create_time !== b.create_time)
    return true;
  if (a.size !== undefined && b.size !== undefined && a.size !== b.size) return true;
  return false;
}

/** A stable string for a stamp, for remembering which version was attempted. */
export function stampToken(stamp: SourceStamp | undefined): string {
  return stamp ? `${stamp.create_time ?? ''}:${stamp.size ?? ''}` : '';
}

/**
 * The verdict on one cached file. `adopt` is a stamp to record as the cached file's source
 * from now on (a legacy entry or an upload meeting its first listing).
 */
export function judgeCached(
  recorded: CachedSource | null,
  current: SourceStamp | undefined,
): { fresh: boolean; adopt?: SourceStamp } {
  if (!current) return { fresh: true };
  if (!recorded) return { fresh: true, adopt: current };
  if (recorded.stamp) return { fresh: !stampsDiffer(recorded.stamp, current) };
  if (recorded.uploadedOver && !stampsDiffer(recorded.uploadedOver, current)) {
    return { fresh: true };
  }
  return { fresh: true, adopt: current };
}

// ── The latest listing of each location, per printer ──────────────
// Fed only from listings attributed to a known storage and directory
// (`GcodePrecacher.onFileList`) — never from `store.files`, which holds whichever listing
// arrived last with no record of where it came from. Keyed by location (ELEG-206), so a
// same-named file on the USB drive or in a subfolder never makes a local cached copy look
// stale, or the reverse. Merged rather than replaced, so a paged listing does not forget the
// files on the other pages. A listed file without a stamp is recorded as listed (undefined).
const listings = new Map<string, Map<string, SourceStamp | undefined>>();

/**
 * Record a listing of `dir` on `storage` of the printer `printerKey` (`config.printerIp`).
 * The defaults are the local root, the only listing recorded before ELEG-206.
 */
export function recordListing(
  printerKey: string,
  files: readonly FileEntry[],
  storage: string = LOCAL_STORAGE,
  dir = '/',
): void {
  let byRef = listings.get(printerKey);
  if (!byRef) {
    byRef = new Map();
    listings.set(printerKey, byRef);
  }
  for (const f of files) {
    if (!f || typeof f.filename !== 'string' || f.type === 'folder') continue;
    const ref = locationRef(gcodeLocation(joinListedPath(dir, f.filename), storage));
    byRef.set(ref, stampOf(f));
  }
}

/** What the latest listing of `printerKey` reports for `path` on `storage`, if it lists it. */
export function listedStamp(
  printerKey: string,
  path: string,
  storage: string = LOCAL_STORAGE,
): SourceStamp | undefined {
  return listings.get(printerKey)?.get(locationRef(gcodeLocation(path, storage)));
}

/** Whether the latest listing of `storage` on `printerKey` lists `path` at all. */
export function isListed(printerKey: string, path: string, storage: string): boolean {
  return listings.get(printerKey)?.has(locationRef(gcodeLocation(path, storage))) ?? false;
}

/** Every recorded listing entry of `printerKey`, in any location, whose file name is `name`. */
export function listedNamed(printerKey: string, name: string): GcodeLocation[] {
  const found: GcodeLocation[] = [];
  for (const ref of listings.get(printerKey)?.keys() ?? []) {
    const loc = parseLocationRef(ref);
    if (loc.path.split('/').pop() === name) found.push(loc);
  }
  return found;
}

/** Forget every listing. For tests only. */
export function resetListingsForTest(): void {
  listings.clear();
}

// ── Sidecars ────────────────────────────────────────────────────────

function sidecarPath(cacheFile: string): string {
  return join(gcodeCacheMetaDir(), `${cacheFile.replace(/\.gcode$/, '')}.json`);
}

/** The sidecar of the cached file named `cacheFile` (a `gcodeCacheKey`), or null. */
async function readCachedSource(cacheFile: string): Promise<CachedSource | null> {
  try {
    const parsed = JSON.parse(await readFile(sidecarPath(cacheFile), 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as CachedSource) : null;
  } catch {
    return null;
  }
}

/** Record what the cached file `cacheFile` was written from. Never throws. */
export async function writeCachedSource(cacheFile: string, source: CachedSource): Promise<void> {
  try {
    await mkdir(gcodeCacheMetaDir(), { recursive: true });
    await writeFile(sidecarPath(cacheFile), JSON.stringify(source));
  } catch {
    /* a missing sidecar only means the next listing is adopted */
  }
}

/** Drop the sidecar of an evicted cache file. Never throws. */
export async function removeCachedSource(cacheFile: string): Promise<void> {
  await unlink(sidecarPath(cacheFile)).catch(() => {});
}

/**
 * Record the source of bytes just downloaded into `cacheFile`. `stamp` is the listing entry
 * captured *before* the download started: if the file changed mid-download the record is
 * the older entry, so the next check reads stale and downloads again — never the reverse.
 */
export async function recordDownloaded(
  cacheFile: string,
  stamp: SourceStamp | undefined,
): Promise<void> {
  if (stamp) await writeCachedSource(cacheFile, { stamp });
  else await removeCachedSource(cacheFile); // unknown: adopt the next listing
}

/**
 * Whether the cached file `cacheFile` for `fileName` on `printerKey` is current. Writes
 * the sidecar when the verdict adopts a stamp.
 */
export async function isCachedFresh(
  printerKey: string,
  fileName: string,
  cacheFile: string,
  storage: string = LOCAL_STORAGE,
): Promise<boolean> {
  const current = listedStamp(printerKey, fileName, storage);
  if (!current) return true;
  const verdict = judgeCached(await readCachedSource(cacheFile), current);
  if (verdict.adopt) await writeCachedSource(cacheFile, { stamp: verdict.adopt });
  return verdict.fresh;
}
