/**
 * Where a gcode file lives on the printer: which storage, and which path on it (ELEG-206).
 *
 * The cache used to know only the printer's local root, where a bare file name is the whole
 * address. A file on the USB drive or in a subfolder needs the storage and the directory too —
 * to download it from the right `/download` path, and to cache it under a key that cannot
 * collide with a same-named file somewhere else.
 *
 * The path form is the one the browser already sends to `/api/files/download` (`files.ts`):
 * the directory without its leading slash, then `/name` — `name.gcode` at the root,
 * `models/name.gcode` in a subfolder. A leading slash is dropped, so `/name.gcode` (the form a
 * USB print is started with, per the local protocol reference) addresses the same file.
 *
 * The storage spellings are the protocol's: `local`, `u-disk`, `sd-card` — what the browser,
 * `/mcp` and the download proxy's path map use. `udisk` / `sdcard` (the spelling of the
 * bridge's connect-time listing) are read as the same storage.
 */

export const LOCAL_STORAGE = 'local';
export const USB_STORAGE = 'u-disk';

/** One file on the printer. `path` is in the normal form above. */
export interface GcodeLocation {
  storage: string;
  path: string;
}

/** The protocol spelling of a storage; anything unset is the local storage. */
export function normalizeStorage(storage: unknown): string {
  if (typeof storage !== 'string' || storage === '') return LOCAL_STORAGE;
  if (storage === 'udisk') return USB_STORAGE;
  if (storage === 'sdcard') return 'sd-card';
  return storage;
}

/** A path in the normal form: no leading slash. */
export function normalizePath(path: string): string {
  return path.replace(/^\/+/, '');
}

/** The path of `name` listed in `dir` — the same string `files.ts` builds for the download. */
export function joinListedPath(dir: string | undefined, name: string): string {
  const d = normalizePath(dir ?? '').replace(/\/+$/, '');
  return d ? `${d}/${name}` : name;
}

export function gcodeLocation(path: string, storage?: unknown): GcodeLocation {
  return { storage: normalizeStorage(storage), path: normalizePath(path) };
}

/** The printer's download path for a storage. Unknown storages fall back to local, as before. */
export function downloadPathFor(storage: unknown): string {
  switch (normalizeStorage(storage)) {
    case USB_STORAGE:
      return '/download/udisk';
    case 'sd-card':
      return '/download/sdcard';
    default:
      return '/download';
  }
}

/** Resolves where a requested file lives (rest-api's `resolveGcodeLocation`, config bound). */
export type LocationResolver = (fileName: string) => Promise<GcodeLocation>;

/**
 * The 1020 (start print) params for `fileName` (ELEG-227). The compat layers list the printer's
 * local root, so the storage is chosen per file and defaults to `local`: only a file the
 * resolver puts on another storage is started there, with the leading `/` the local protocol
 * reference says a non-local filename needs. A resolver that throws is read as local.
 */
export async function startPrintParams(
  fileName: string,
  resolve?: LocationResolver,
): Promise<{ filename: string; storage_media: string }> {
  let loc: GcodeLocation | undefined;
  try {
    loc = resolve ? await resolve(fileName) : undefined;
  } catch {
    loc = undefined;
  }
  const storage = normalizeStorage(loc?.storage);
  if (!loc || storage === LOCAL_STORAGE)
    return { filename: fileName, storage_media: LOCAL_STORAGE };
  return { filename: `/${normalizePath(loc.path)}`, storage_media: storage };
}

// ── Refs: one string per location, for sets, maps and logs ──────────
// A local file's ref is its path, so the local root's refs are the bare names they always
// were. Any other storage is prefixed. A local file literally named `u-disk:…` would read
// as a USB ref; the printer's own UI cannot produce such a name, so that is accepted.

const PREFIXED = [USB_STORAGE, 'sd-card'];

export function locationRef(loc: GcodeLocation): string {
  const l = gcodeLocation(loc.path, loc.storage);
  return l.storage === LOCAL_STORAGE ? l.path : `${l.storage}:${l.path}`;
}

export function parseLocationRef(ref: string): GcodeLocation {
  for (const storage of PREFIXED) {
    if (ref.startsWith(`${storage}:`)) return gcodeLocation(ref.slice(storage.length + 1), storage);
  }
  return gcodeLocation(ref, LOCAL_STORAGE);
}

// ── Prints the service itself started (method 1020) ─────────────────
// The printer's status reports the active file's name and nothing about its storage (the
// `print_status` this service has seen carries `filename` and `uuid` only). When the print was
// started through this service, the 1020 it sent says which storage — the strongest evidence
// there is, so it is remembered per printer.

const startedPrints = new Map<string, GcodeLocation>();

/** A command went out: remember the location of a 1020 (start print). */
export function notePrintStartCommand(printerKey: string, msg: unknown): void {
  if (!msg || typeof msg !== 'object') return;
  const m = msg as { method?: unknown; params?: unknown };
  if (Number(m.method) !== 1020 || !m.params || typeof m.params !== 'object') return;
  const p = m.params as { filename?: unknown; storage_media?: unknown };
  if (typeof p.filename !== 'string' || p.filename === '') return;
  startedPrints.set(printerKey, gcodeLocation(p.filename, p.storage_media));
}

/** Whether the status name `name` can be the file at `loc`: the same path, or its file name. */
export function namesLocation(name: string, loc: GcodeLocation): boolean {
  const n = normalizePath(name);
  if (n === loc.path) return true;
  return !n.includes('/') && loc.path.split('/').pop() === n;
}

/**
 * The location of the file this service last started on `printerKey`, when the status name
 * `name` can be it — the same path, or (for a status that reports a bare name) the same file
 * name. Unmeasured which of the two the printer reports for a subfolder print, so both match.
 */
export function startedLocation(printerKey: string, name: string): GcodeLocation | undefined {
  const started = startedPrints.get(printerKey);
  return started && namesLocation(name, started) ? started : undefined;
}

/**
 * A print started (the status's `print_started`). A remembered 1020 for another file is
 * dropped: this print was started somewhere else — the printer's own screen — and an old
 * record must not decide where a later same-named file lives.
 */
export function notePrintStarted(printerKey: string, name: string): void {
  const started = startedPrints.get(printerKey);
  if (started && !namesLocation(name, started)) startedPrints.delete(printerKey);
}

/** Forget every remembered print start. For tests only. */
export function resetStartedPrintsForTest(): void {
  startedPrints.clear();
}
