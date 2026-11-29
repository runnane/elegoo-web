/**
 * Background gcode precache (ELEG-201).
 *
 * The printer does not serve `/download` while a print is running: measured 2026-11-28 on
 * firmware 02.01.01.07, it accepts the connection, sends nothing and closes it at ~75 s
 * (ELEG-136, ELEG-200). A precache fired when a print starts therefore cannot succeed, and
 * the preview of a file sent straight from the slicer could never load mid-print.
 *
 * So the cache is filled while the printer is idle instead, before a print can start:
 * whenever a listing of the printer's local root (method 1044) arrives, the newest
 * `.gcode` files that are not cached yet are queued and downloaded strictly one at a time,
 * and only while `machine_status` is idle. A print starting stops the queue before the next
 * download; it resumes when the printer is idle again.
 *
 * Everything here is a read: a 1044 listing and a `/download`. Nothing commands the printer.
 * The decision logic is pure and exported so a unit test can reach it; `GcodePrecacher`
 * owns the queue and takes its I/O (status, cache lookup, download, list request) injected.
 */

import type { FileEntry, PrinterStatus } from '../types.js';
import { stampOf, stampToken } from './gcode-freshness.js';
import { downloadBusyReason } from './rest-api.js';

/** machine_status 1. Not "not printing": 11 is a file transfer, 9 a firmware update. */
const MACHINE_IDLE = 1;

/** The listing this module asks for: the local root, whose bare names are the cache keys. */
export const PRECACHE_LIST_PARAMS = {
  storage_media: 'local',
  dir: '/',
  offset: 0,
  limit: 200,
} as const;

/** How many unanswered 1044 request ids to remember before dropping the oldest. */
const MAX_PENDING_LISTS = 32;

/** Idle exactly — a null status (before the first report) is not idle. */
export function isIdleForPrecache(status: PrinterStatus | null | undefined): boolean {
  return status?.machine_status?.status === MACHINE_IDLE;
}

/**
 * Whether a 1044 request's params list the printer's local root. Only that listing is
 * attributable: its bare file names are exactly what the preview requests and what
 * `/download` (local) serves, so they are the cache keys. A u-disk or subfolder listing
 * would download the wrong path, or cache it under a key that collides with a local file.
 */
export function listsLocalRoot(params: unknown): boolean {
  if (!params || typeof params !== 'object') return false;
  const p = params as Record<string, unknown>;
  if (p.storage_media !== 'local') return false;
  return p.dir === undefined || p.dir === '' || p.dir === '/';
}

/**
 * The newest `max` gcode files of a local-root listing, newest first, by name. A missing
 * `create_time` sorts as oldest. The cap applies to the listing *before* dropping cached
 * files, on purpose: the cache evicts by mtime, so downloading an older file beyond the
 * cap would evict a newer one that is likelier to be printed.
 */
export function newestGcode(files: readonly FileEntry[], max: number): string[] {
  const seen = new Set<string>();
  const gcode: FileEntry[] = [];
  for (const f of files) {
    if (!f || typeof f.filename !== 'string') continue;
    if (f.type === 'folder') continue;
    if (!f.filename.toLowerCase().endsWith('.gcode')) continue;
    if (f.filename.includes('/')) continue;
    if (seen.has(f.filename)) continue;
    seen.add(f.filename);
    gcode.push(f);
  }
  return gcode
    .map((f, i) => ({ name: f.filename, t: f.create_time ?? 0, i }))
    .sort((a, b) => b.t - a.t || a.i - b.i)
    .slice(0, Math.max(0, max))
    .map((e) => e.name);
}

/**
 * Which files to download, in order: the newest `max` gcode files that are neither
 * cached nor already attempted since the last reset.
 */
export function planPrecache(
  files: readonly FileEntry[],
  cached: ReadonlySet<string>,
  attempted: ReadonlySet<string>,
  max: number,
): string[] {
  return newestGcode(files, max).filter((n) => !cached.has(n) && !attempted.has(n));
}

interface QueueItem {
  name: string;
  /** The print-start fallback: needs only "not busy", where the idle queue needs idle. */
  fallback: boolean;
}

export interface GcodePrecacherDeps {
  /** The printer's current status (`store.status`). */
  status: () => PrinterStatus | null | undefined;
  /**
   * Whether a file is already cached for the active printer, **and current**: a cached copy
   * the latest listing reports a different version of is not cached (ELEG-207).
   */
  isCached: (fileName: string) => Promise<boolean>;
  /**
   * A local-root listing arrived, before any `isCached` call it triggers — so the cache can
   * judge freshness against it (ELEG-207, `gcode-freshness.ts` `recordListing`).
   */
  onListing?: (files: readonly FileEntry[]) => void;
  /** Download one file into the cache. Never called while another is in flight. */
  download: (fileName: string) => Promise<{ ok: boolean }>;
  /** Ask the printer for a listing of its local root (a 1044 read). */
  requestList: () => void;
  /**
   * Give these cached files strictly increasing mtimes, in the order given (oldest
   * first). The cache evicts by mtime, which is download time, and a batch is downloaded
   * newest first — so without this the newest file of a batch would be evicted first.
   */
  restamp?: (oldestFirst: string[]) => Promise<void>;
  /** At most this many files are considered — the cache's own cap. */
  max: number;
  log?: { info: (msg: string) => void };
}

export class GcodePrecacher {
  private queue: QueueItem[] = [];
  /**
   * Names attempted since the last reset, each with the listing version it was attempted
   * at. A listing reporting a different version forgets the attempt (ELEG-207): a re-sliced
   * file under the same name is new work, not a retry.
   */
  private readonly attempted = new Map<string, string>();
  /** The version token of each name in the latest listing. */
  private readonly listedVersions = new Map<string, string>();
  private readonly pendingLists: number[] = [];
  /** Ids of our own listings, kept after the reply for `owns` (ELEG-204). */
  private readonly ownedLists: number[] = [];
  /** The newest `max` gcode names of the latest listing, newest first. */
  private latestTop: string[] = [];
  private running = false;
  private generation = 0;
  private lastMachineStatus: number | undefined;

  constructor(private readonly deps: GcodePrecacherDeps) {}

  /** Files waiting to be downloaded, in order (for tests and logging). */
  get pending(): string[] {
    return this.queue.map((q) => q.name);
  }

  /** The bridge (re)connected: the next idle status counts as entering idle again. */
  onConnected(): void {
    this.lastMachineStatus = undefined;
  }

  /**
   * A status arrived. Entering idle asks for a fresh listing — that is when a file sent
   * from the slicer, or the end of a print, has just happened — and an idle printer with
   * a queue resumes downloading.
   */
  onStatus(): void {
    const status = this.deps.status();
    const ms = status?.machine_status?.status;
    const enteredIdle = ms === MACHINE_IDLE && this.lastMachineStatus !== MACHINE_IDLE;
    if (ms !== undefined) this.lastMachineStatus = ms;
    if (enteredIdle) this.deps.requestList();
    // Checked here so a status stream mid-print does not wake (and log from) the pump.
    if (this.queue.length > 0 && this.mayStart(this.queue[0])) void this.pump();
  }

  /** A command went out on the bridge: remember the ids of local-root listings. */
  onSent(msg: unknown): void {
    if (!msg || typeof msg !== 'object') return;
    const m = msg as { id?: unknown; method?: unknown; params?: unknown };
    if (Number(m.method) !== 1044 || typeof m.id !== 'number') return;
    if (!listsLocalRoot(m.params)) return;
    this.pendingLists.push(m.id);
    if (this.pendingLists.length > MAX_PENDING_LISTS) this.pendingLists.shift();
    this.ownedLists.push(m.id);
    if (this.ownedLists.length > MAX_PENDING_LISTS) this.ownedLists.shift();
  }

  /**
   * Whether this id is a local-root listing the service itself asked for (ELEG-204). Unlike
   * `pendingLists` it survives the reply, so a listener that runs after `onResponse` — the
   * `/ws` transport — still sees it. Browsers must not receive that reply: the Files view
   * would be replaced by the local root while the user is browsing a USB drive or subfolder.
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
   * attributed to a local-root request is ignored rather than guessed at.
   */
  onResponse(method: number, data: unknown): Promise<void> {
    if (Number(method) !== 1044 || !data || typeof data !== 'object') return Promise.resolve();
    const d = data as { id?: unknown; result?: { file_list?: unknown } };
    const at = typeof d.id === 'number' ? this.pendingLists.indexOf(d.id) : -1;
    if (at === -1) return Promise.resolve();
    this.pendingLists.splice(at, 1);
    const list = d.result?.file_list;
    if (!Array.isArray(list)) return Promise.resolve();
    return this.onFileList(list as FileEntry[]);
  }

  /** A local-root listing: replan the queue from it and start if idle. */
  async onFileList(files: readonly FileEntry[]): Promise<void> {
    const gen = this.generation;
    this.deps.onListing?.(files);
    for (const f of files) {
      if (!f || typeof f.filename !== 'string') continue;
      const token = stampToken(stampOf(f));
      this.listedVersions.set(f.filename, token);
      const was = this.attempted.get(f.filename);
      if (was !== undefined && was !== token) this.attempted.delete(f.filename);
    }
    const candidates = newestGcode(files, this.deps.max);
    const cached = new Set<string>();
    for (const name of candidates) {
      if (await this.deps.isCached(name)) cached.add(name);
    }
    if (gen !== this.generation) return; // the printer was switched meanwhile
    this.latestTop = candidates;
    const plan = planPrecache(files, cached, new Set(this.attempted.keys()), this.deps.max);
    // A fallback request survives a replan; idle items are replaced by the new plan.
    const fallbacks = this.queue.filter((q) => q.fallback && !plan.includes(q.name));
    this.queue = [...fallbacks, ...plan.map((name) => ({ name, fallback: false }))];
    if (plan.length > 0) {
      this.deps.log?.info(`Precache: queued ${plan.length} new gcode file(s): ${plan.join(', ')}`);
    }
    void this.pump();
  }

  /**
   * The print-start fallback. Skipped when the printer is already printing — it cannot
   * succeed and would hold a connection for ~75 s — which, since `print_started` fires
   * on the transition into printing, is every case except a paused one.
   */
  requestOnPrintStart(fileName: string): boolean {
    if (downloadBusyReason(this.deps.status())) {
      this.deps.log?.info(
        `Precache: ${fileName} not fetched at print start — the printer is printing`,
      );
      return false;
    }
    this.queue = [
      { name: fileName, fallback: true },
      ...this.queue.filter((q) => q.name !== fileName),
    ];
    void this.pump();
    return true;
  }

  /** The active printer changed: nothing queued or attempted carries over. */
  reset(): void {
    this.generation++;
    this.queue = [];
    this.attempted.clear();
    this.listedVersions.clear();
    this.pendingLists.length = 0;
    this.ownedLists.length = 0;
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
        // A listing that arrived mid-download re-queued the name then in flight; if that
        // download has since failed for good, do not retry it at once.
        // Only an attempt at the version now listed counts: a listing that reported a new
        // version mid-download of the old one re-queued it, and that is new work (ELEG-207).
        const triedAt = this.attempted.get(item.name);
        if (
          !item.fallback &&
          triedAt !== undefined &&
          triedAt === this.listedVersions.get(item.name)
        )
          continue;
        if (await this.deps.isCached(item.name)) continue;
        const gen = this.generation;
        const version = this.listedVersions.get(item.name) ?? '';
        const result = await this.deps.download(item.name).catch(() => ({ ok: false }));
        if (result.ok) downloaded = true;
        // A failure because a print started mid-download is not the file's fault: leave it
        // unattempted so the next listing replans it. Any other outcome is final until reset.
        if (gen === this.generation && (result.ok || this.mayStart(item))) {
          this.attempted.set(item.name, version);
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
