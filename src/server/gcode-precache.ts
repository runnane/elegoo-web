/**
 * Background gcode precache (ELEG-201, ELEG-206).
 *
 * The printer does not serve `/download` while a print is running: measured 2026-11-28 on
 * firmware 02.01.01.07, it accepts the connection, sends nothing and closes it at ~75 s
 * (ELEG-136, ELEG-200). A precache fired when a print starts therefore cannot succeed, and
 * the preview of a file sent straight from the slicer could never load mid-print.
 *
 * So the cache is filled while the printer is idle instead, before a print can start:
 * entering idle asks for listings (method 1044) of the local root, of the USB drive's root
 * when one is inserted, and — one at a time — of up to `MAX_PRECACHE_SUBDIRS` subfolders
 * found in those two roots (one level deep). The newest `.gcode` files across all of them
 * that are not cached yet are queued and downloaded strictly one at a time, and only while
 * `machine_status` is idle. A print starting stops the queue before the next download; it
 * resumes when the printer is idle again.
 *
 * Files are named by location ref (`gcode-location.ts`): the bare name for the local root,
 * `models/a.gcode` for a local subfolder, `u-disk:a.gcode` on the USB drive.
 *
 * Everything here is a read: a 1044 listing and a `/download`. Nothing commands the printer.
 * The decision logic is pure and exported so a unit test can reach it; `GcodePrecacher`
 * owns the queue and takes its I/O (status, cache lookup, download, list request) injected.
 */

import type { FileEntry, PrinterStatus } from '../types.js';
import { stampOf, stampToken } from './gcode-freshness.js';
import {
  LOCAL_STORAGE,
  USB_STORAGE,
  gcodeLocation,
  joinListedPath,
  locationRef,
  normalizePath,
  normalizeStorage,
} from './gcode-location.js';
import { downloadBusyReason } from './rest-api.js';

/** machine_status 1. Not "not printing": 11 is a file transfer, 9 a firmware update. */
const MACHINE_IDLE = 1;

/** How many subfolders one pass lists, across both storages. */
export const MAX_PRECACHE_SUBDIRS = 8;

/** The storages the precache lists — the two the browser's Files view offers. */
const PRECACHE_STORAGES: readonly string[] = [LOCAL_STORAGE, USB_STORAGE];

/**
 * The params of a precache listing: the same shape the browser's Files view sends
 * (`files.ts`) — `u-disk`, a `dir` of `/` for a root and `/<folder>` for a subfolder.
 */
export function precacheListParams(storage: string, dir: string) {
  return { storage_media: storage, dir, offset: 0, limit: 200 };
}

/** How many unanswered 1044 request ids to remember before dropping the oldest. */
const MAX_PENDING_LISTS = 32;

/** Idle exactly — a null status (before the first report) is not idle. */
export function isIdleForPrecache(status: PrinterStatus | null | undefined): boolean {
  return status?.machine_status?.status === MACHINE_IDLE;
}

/** Which listing a 1044 is, in normal form. */
export interface ListingTarget {
  storage: string;
  /** `/` for a root, `/<folder>` for a subfolder. */
  dir: string;
}

/**
 * The location a 1044 request's params list, when it is one the precache can act on: the
 * local storage or the USB drive, at the root or one folder below it. Anything else — another
 * storage, a deeper folder — is not attributable and is ignored. Its file names are joined
 * with `dir` into the same path the browser downloads (`joinListedPath`), which is the key.
 *
 * The storage must be spelled exactly `local` or `u-disk`, the protocol reference's and the
 * browser's spelling. `udisk` is not accepted: measured 2026-11-29 (ELEG-222), the printer
 * does not list the USB drive for it (an ok reply with no file_list), so a reply to that
 * spelling is never trusted as the USB drive's. (The bridge no longer sends one at connect.)
 */
export function precacheListingTarget(params: unknown): ListingTarget | null {
  if (!params || typeof params !== 'object') return null;
  const p = params as Record<string, unknown>;
  if (typeof p.storage_media !== 'string') return null;
  const storage = p.storage_media;
  if (!PRECACHE_STORAGES.includes(storage)) return null;
  if (p.dir !== undefined && typeof p.dir !== 'string') return null;
  const path = normalizePath(p.dir ?? '').replace(/\/+$/, '');
  if (path.includes('/')) return null;
  return { storage, dir: path ? `/${path}` : '/' };
}

/** One listing: what `dir` on `storage` held. */
export interface Listing extends ListingTarget {
  files: readonly FileEntry[];
}

/**
 * The newest `max` gcode files across `listings`, newest first, as location refs. A missing
 * `create_time` sorts as oldest; a tie keeps listing order. The cap applies to all listings
 * together *before* dropping cached files, on purpose: the cache evicts by mtime, so
 * downloading an older file beyond the cap would evict a newer one that is likelier to be
 * printed — and three locations capped separately would evict each other.
 */
export function newestAcross(listings: readonly Listing[], max: number): string[] {
  const seen = new Set<string>();
  const gcode: Array<{ ref: string; t: number; i: number }> = [];
  for (const listing of listings) {
    for (const f of listing.files) {
      if (!f || typeof f.filename !== 'string') continue;
      if (f.type === 'folder') continue;
      if (!f.filename.toLowerCase().endsWith('.gcode')) continue;
      if (f.filename.includes('/')) continue;
      const ref = locationRef(
        gcodeLocation(joinListedPath(listing.dir, f.filename), listing.storage),
      );
      if (seen.has(ref)) continue;
      seen.add(ref);
      gcode.push({ ref, t: f.create_time ?? 0, i: gcode.length });
    }
  }
  return gcode
    .sort((a, b) => b.t - a.t || a.i - b.i)
    .slice(0, Math.max(0, max))
    .map((e) => e.ref);
}

/**
 * Which files to download, in order: the newest `max` gcode files across `listings` that
 * are neither cached nor already attempted since the last reset.
 */
export function planPrecache(
  listings: readonly Listing[],
  cached: ReadonlySet<string>,
  attempted: ReadonlySet<string>,
  max: number,
): string[] {
  return newestAcross(listings, max).filter((r) => !cached.has(r) && !attempted.has(r));
}

interface QueueItem {
  ref: string;
  /** The print-start fallback: needs only "not busy", where the idle queue needs idle. */
  fallback: boolean;
}

interface PendingList extends ListingTarget {
  id: number;
}

export interface GcodePrecacherDeps {
  /** The printer's current status (`store.status`). */
  status: () => PrinterStatus | null | undefined;
  /**
   * Whether a file (a location ref) is already cached for the active printer, **and
   * current**: a cached copy the latest listing reports a different version of is not
   * cached (ELEG-207).
   */
  isCached: (ref: string) => Promise<boolean>;
  /**
   * A listing arrived, before any `isCached` call it triggers — so the cache can judge
   * freshness against it (ELEG-207, `gcode-freshness.ts` `recordListing`).
   */
  onListing?: (files: readonly FileEntry[], storage: string, dir: string) => void;
  /** Download one file (a location ref) into the cache. Never called while another is in flight. */
  download: (ref: string) => Promise<{ ok: boolean }>;
  /**
   * Ask the printer for a listing (a 1044 read) and return the request id the bridge sent
   * it under (`MqttBridge.sendCommand`), or nothing when it was not sent. That id is how a
   * reply is known to be the precache's own (`owns`, ELEG-204).
   */
  requestList: (storage: string, dir: string) => number | null | undefined;
  /**
   * Give these cached files (location refs) strictly increasing mtimes, in the order given
   * (oldest first). The cache evicts by mtime, which is download time, and a batch is
   * downloaded newest first — so without this the newest file of a batch would be evicted first.
   */
  restamp?: (oldestFirst: string[]) => Promise<void>;
  /** At most this many files are considered, across every location — the cache's own cap. */
  max: number;
  log?: { info: (msg: string) => void };
}

const listingKey = (t: ListingTarget): string => `${t.storage}\0${t.dir}`;

export class GcodePrecacher {
  private queue: QueueItem[] = [];
  /**
   * Refs attempted since the last reset, each with the listing version it was attempted
   * at. A listing reporting a different version forgets the attempt (ELEG-207): a re-sliced
   * file under the same name is new work, not a retry.
   */
  private readonly attempted = new Map<string, string>();
  /** The version token of each ref in the latest listings. */
  private readonly listedVersions = new Map<string, string>();
  /** The latest listing of each location this pass, in arrival order. */
  private readonly listings = new Map<string, Listing>();
  /** 1044 requests awaiting a reply that the precache will act on, from any sender. */
  private readonly pendingLists: PendingList[] = [];
  /** Ids of listings the precache itself sent, kept after the reply for `owns` (ELEG-204). */
  private readonly ownedLists: number[] = [];
  /** Subfolders still to list this pass, one at a time. */
  private subdirQueue: ListingTarget[] = [];
  private subdirsAsked = 0;
  private subdirInFlight: number | null = null;
  /** The newest `max` gcode refs of the latest listings, newest first. */
  private latestTop: string[] = [];
  private running = false;
  private generation = 0;
  private lastMachineStatus: number | undefined;

  constructor(private readonly deps: GcodePrecacherDeps) {}

  /** Files waiting to be downloaded, in order (for tests and logging). */
  get pending(): string[] {
    return this.queue.map((q) => q.ref);
  }

  /** The bridge (re)connected: the next idle status counts as entering idle again. */
  onConnected(): void {
    this.lastMachineStatus = undefined;
  }

  /**
   * A status arrived. Entering idle starts a pass of fresh listings — that is when a file
   * sent from the slicer, or the end of a print, has just happened — and an idle printer
   * with a queue resumes downloading.
   */
  onStatus(): void {
    const status = this.deps.status();
    const ms = status?.machine_status?.status;
    const enteredIdle = ms === MACHINE_IDLE && this.lastMachineStatus !== MACHINE_IDLE;
    if (ms !== undefined) this.lastMachineStatus = ms;
    if (enteredIdle) this.startPass();
    // Checked here so a status stream mid-print does not wake (and log from) the pump.
    if (this.queue.length > 0 && this.mayStart(this.queue[0])) void this.pump();
  }

  /**
   * A new pass: forget the previous listings (a USB drive may have been removed, a folder
   * deleted) and list the roots. Subfolders follow as the root listings arrive.
   */
  private startPass(): void {
    this.listings.clear();
    this.subdirQueue = [];
    this.subdirsAsked = 0;
    this.subdirInFlight = null;
    this.requestListing({ storage: LOCAL_STORAGE, dir: '/' });
    // Only with a drive in: a listing of an absent drive is a wasted round trip.
    if (this.deps.status()?.external_device?.u_disk) {
      this.requestListing({ storage: USB_STORAGE, dir: '/' });
    }
  }

  private requestListing(target: ListingTarget): number | null {
    const id = this.deps.requestList(target.storage, target.dir);
    if (typeof id !== 'number') return null;
    this.ownedLists.push(id);
    if (this.ownedLists.length > MAX_PENDING_LISTS) this.ownedLists.shift();
    this.track({ id, ...target });
    return id;
  }

  private track(p: PendingList): void {
    if (this.pendingLists.some((q) => q.id === p.id)) return;
    this.pendingLists.push(p);
    if (this.pendingLists.length > MAX_PENDING_LISTS) this.pendingLists.shift();
  }

  /**
   * A command went out on the bridge, from anyone. A browser's listing of a location the
   * precache understands is acted on too (it feeds the plan and the freshness check), but it
   * is **not** owned: its reply is the browser's, and must reach it.
   */
  onSent(msg: unknown): void {
    if (!msg || typeof msg !== 'object') return;
    const m = msg as { id?: unknown; method?: unknown; params?: unknown };
    if (Number(m.method) !== 1044 || typeof m.id !== 'number') return;
    const target = precacheListingTarget(m.params);
    if (target) this.track({ id: m.id, ...target });
  }

  /**
   * Whether this id is a listing the service itself asked for (ELEG-204) — one whose id
   * `requestList` returned, never one matched by its params alone: a browser listing with the
   * very same params is the browser's. Unlike `pendingLists` it survives the reply, so a
   * listener that runs after `onResponse` — the `/ws` transport — still sees it. Browsers must
   * not receive that reply: the Files view would be replaced by whatever the precache listed.
   */
  owns(id: unknown): boolean {
    return typeof id === 'number' && this.ownedLists.includes(id);
  }

  /**
   * A response arrived. Replies carry an `id` (a measured 1062 reply is
   * `{ id, method, result }`), and the official app's own request layer resolves each
   * pending request by matching that id — so the printer echoes the request's id. Only our
   * own client's responses reach the bridge (it subscribes to its `api_response` topic),
   * so a 1044 reply is attributed to its request by id. A listing that cannot be
   * attributed is ignored rather than guessed at.
   */
  onResponse(method: number, data: unknown): Promise<void> {
    if (Number(method) !== 1044 || !data || typeof data !== 'object') return Promise.resolve();
    const d = data as { id?: unknown; result?: { file_list?: unknown } };
    const at = typeof d.id === 'number' ? this.pendingLists.findIndex((p) => p.id === d.id) : -1;
    if (at === -1) return Promise.resolve();
    const [req] = this.pendingLists.splice(at, 1);
    const own = this.owns(req.id);
    const list = d.result?.file_list;
    if (req.id === this.subdirInFlight) this.subdirInFlight = null;
    if (!Array.isArray(list)) {
      if (own) this.askNextSubdir();
      return Promise.resolve();
    }
    const files = list as FileEntry[];
    // Only the precache's own root listings lead it further down, so a browser browsing
    // does not spend the pass's subfolder budget.
    if (own && req.dir === '/') this.queueSubdirs(req.storage, files);
    if (own) this.askNextSubdir();
    return this.onFileList(files, req.storage, req.dir);
  }

  private queueSubdirs(storage: string, files: readonly FileEntry[]): void {
    for (const f of files) {
      if (!f || f.type !== 'folder' || typeof f.filename !== 'string') continue;
      const name = normalizePath(f.filename).replace(/\/+$/, '');
      if (!name || name.includes('/')) continue;
      if (this.subdirsAsked + this.subdirQueue.length >= MAX_PRECACHE_SUBDIRS) return;
      this.subdirQueue.push({ storage, dir: `/${name}` });
    }
  }

  /** List the next queued subfolder, unless one is already being listed. */
  private askNextSubdir(): void {
    while (this.subdirInFlight === null && this.subdirQueue.length > 0) {
      const next = this.subdirQueue.shift() as ListingTarget;
      this.subdirsAsked++;
      this.subdirInFlight = this.requestListing(next);
    }
  }

  /**
   * A listing of `dir` on `storage` (default: the local root): replan the queue from every
   * listing of this pass and start if idle.
   */
  async onFileList(
    files: readonly FileEntry[],
    storage: string = LOCAL_STORAGE,
    dir = '/',
  ): Promise<void> {
    const gen = this.generation;
    const target = precacheListingTarget({ storage_media: storage, dir }) ?? {
      storage: normalizeStorage(storage),
      dir,
    };
    this.deps.onListing?.(files, target.storage, target.dir);
    for (const f of files) {
      if (!f || typeof f.filename !== 'string' || f.type === 'folder') continue;
      const ref = locationRef(
        gcodeLocation(joinListedPath(target.dir, f.filename), target.storage),
      );
      const token = stampToken(stampOf(f));
      this.listedVersions.set(ref, token);
      const was = this.attempted.get(ref);
      if (was !== undefined && was !== token) this.attempted.delete(ref);
    }
    this.listings.set(listingKey(target), { ...target, files });
    const listings = [...this.listings.values()];
    const candidates = newestAcross(listings, this.deps.max);
    const cached = new Set<string>();
    for (const ref of candidates) {
      if (await this.deps.isCached(ref)) cached.add(ref);
    }
    if (gen !== this.generation) return; // the printer was switched meanwhile
    this.latestTop = candidates;
    const plan = planPrecache(listings, cached, new Set(this.attempted.keys()), this.deps.max);
    // A fallback request survives a replan; idle items are replaced by the new plan.
    const fallbacks = this.queue.filter((q) => q.fallback && !plan.includes(q.ref));
    this.queue = [...fallbacks, ...plan.map((ref) => ({ ref, fallback: false }))];
    if (plan.length > 0) {
      this.deps.log?.info(`Precache: queued ${plan.length} new gcode file(s): ${plan.join(', ')}`);
    }
    void this.pump();
  }

  /**
   * The print-start fallback, for a location ref. Skipped when the printer is already
   * printing — it cannot succeed and would hold a connection for ~75 s — which, since
   * `print_started` fires on the transition into printing, is every case except a paused one.
   */
  requestOnPrintStart(ref: string): boolean {
    if (downloadBusyReason(this.deps.status())) {
      this.deps.log?.info(`Precache: ${ref} not fetched at print start — the printer is printing`);
      return false;
    }
    this.queue = [{ ref, fallback: true }, ...this.queue.filter((q) => q.ref !== ref)];
    void this.pump();
    return true;
  }

  /** The active printer changed: nothing queued, listed or attempted carries over. */
  reset(): void {
    this.generation++;
    this.queue = [];
    this.attempted.clear();
    this.listedVersions.clear();
    this.listings.clear();
    this.pendingLists.length = 0;
    this.ownedLists.length = 0;
    this.subdirQueue = [];
    this.subdirsAsked = 0;
    this.subdirInFlight = null;
    this.latestTop = [];
    this.lastMachineStatus = undefined;
  }

  private mayStart(item: QueueItem): boolean {
    const status = this.deps.status();
    return item.fallback ? !downloadBusyReason(status) : isIdleForPrecache(status);
  }

  /** Download the queue one file at a time, stopping as soon as the printer is not idle. */
  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    let downloaded = false;
    try {
      while (this.queue.length > 0) {
        const item = this.queue[0];
        if (!this.mayStart(item)) {
          this.deps.log?.info(
            `Precache: deferring ${this.queue.length} file(s) until the printer is idle`,
          );
          break;
        }
        this.queue.shift();
        // A listing that arrived mid-download re-queued the ref then in flight; if that
        // download has since failed for good, do not retry it at once.
        // Only an attempt at the version now listed counts: a listing that reported a new
        // version mid-download of the old one re-queued it, and that is new work (ELEG-207).
        const triedAt = this.attempted.get(item.ref);
        if (
          !item.fallback &&
          triedAt !== undefined &&
          triedAt === this.listedVersions.get(item.ref)
        )
          continue;
        if (await this.deps.isCached(item.ref)) continue;
        const gen = this.generation;
        const version = this.listedVersions.get(item.ref) ?? '';
        const result = await this.deps.download(item.ref).catch(() => ({ ok: false }));
        if (result.ok) downloaded = true;
        // A failure because a print started mid-download is not the file's fault: leave it
        // unattempted so the next listing replans it. Any other outcome is final until reset.
        if (gen === this.generation && (result.ok || this.mayStart(item))) {
          this.attempted.set(item.ref, version);
        }
      }
      if (downloaded && this.deps.restamp && this.latestTop.length > 0) {
        await this.deps.restamp([...this.latestTop].reverse()).catch(() => {});
      }
    } finally {
      this.running = false;
    }
  }
}
