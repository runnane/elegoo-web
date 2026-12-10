/** CC2 printer protocol types */

export interface PrinterAttributes {
  hostname: string;
  machine_model: string;
  sn: string;
  ip: string;
  protocol_version: string;
  hardware_version: string;
  software_version: {
    ota_version: string;
    mcu_version: string;
    soc_version: string;
  };
}

export interface MachineStatus {
  status: number;
  sub_status: number;
  sub_status_reason_code?: number;
  exception_status: number[];
  progress: number;
}

export interface PrintStatus {
  filename: string;
  uuid: string;
  current_layer: number;
  total_layer?: number;
  print_duration: number;
  total_duration: number;
  remaining_time_sec: number;
  progress?: number;
  state?: string;
  enable?: boolean;
  bed_mesh_detect?: boolean;
  filament_detect?: boolean;
}

export interface Extruder {
  temperature: number;
  target: number;
  filament_detect_enable: number;
  filament_detected: number;
}

export interface HeaterBed {
  temperature: number;
  target: number;
}

export interface ChamberSensor {
  temperature: number;
  measured_max_temperature: number;
  measured_min_temperature: number;
}

export interface FanInfo {
  speed: number;
  rpm?: number;
}

export interface Fans {
  fan: FanInfo;
  aux_fan: FanInfo;
  box_fan: FanInfo;
  heater_fan: FanInfo;
  controller_fan: FanInfo;
}

export interface GcodeMove {
  x: number;
  y: number;
  z: number;
  e?: number;
  extruder?: number;
  speed: number;
  speed_mode: number;
}

export interface Led {
  status: number;
}

export interface ExternalDevice {
  camera: boolean;
  u_disk: boolean;
  type: string;
}

/**
 * The camera's health, derived from evidence rather than from a frame cache (ELEG-178).
 * Computed by `deriveCameraHealth` in `src/server/camera-health.ts`, in this precedence:
 *
 * - `disabled` — `CAMERA_ENABLED` is false; nothing is attempted.
 * - `streaming` — a real frame arrived within the last `STREAMING_WINDOW_MS`.
 * - `unreachable` — the most recent attempt (stream or snapshot) failed after the last
 *   frame; `reason` says how (`HTTP 503`, a timeout, a refused connection).
 * - `connecting` — an attempt is open and no frame has arrived yet. Deliberately **not**
 *   streaming: a connection that never delivers must not read as a working camera.
 * - `idle` — the connected printer reports `external_device.camera: true` and nothing is
 *   pulling frames. Not an error: the upstream is opened only on demand.
 * - `absent` — the connected printer reports no camera.
 * - `unknown` — no frame, no failure, and no printer report (MQTT not connected, so the
 *   store's `external_device` is a stale replay and is not trusted).
 */
export type CameraState =
  | 'disabled'
  | 'streaming'
  | 'unreachable'
  | 'connecting'
  | 'idle'
  | 'absent'
  | 'unknown';

/** The states the service-status panel counts as healthy. */
export const CAMERA_OK_STATES: readonly CameraState[] = ['streaming', 'idle'];

export interface CameraHealth {
  state: CameraState;
  /** One sentence a human can read: why the camera is in this state. */
  reason: string;
  /** Epoch ms of the last real frame, from the stream or a snapshot. */
  lastFrameAt: number | null;
  /** Epoch ms and text of the last failed attempt. */
  lastFailureAt: number | null;
  lastFailure: string | null;
  /** `external_device.camera` from a connected printer; null when not connected. */
  printerReportsCamera: boolean | null;
}

export interface CanvasTray {
  tray_id: number;
  brand: string;
  filament_type: string;
  filament_name: string;
  filament_color: string;
  min_nozzle_temp: number;
  max_nozzle_temp: number;
  status: number; // 0=empty, 1=loaded, 2=active
}

export interface CanvasUnit {
  canvas_id: number;
  connected: number;
  tray_list: CanvasTray[];
}

export interface CanvasInfo {
  active_canvas_id: number;
  active_tray_id: number;
  auto_refill: boolean;
  canvas_list: CanvasUnit[];
}

export interface PrinterStatus {
  machine_status: MachineStatus;
  print_status: PrintStatus;
  extruder: Extruder;
  heater_bed: HeaterBed;
  ztemperature_sensor: ChamberSensor;
  fans: Fans;
  gcode_move: GcodeMove;
  led: Led;
  tool_head: { homed_axes: string };
  external_device: ExternalDevice;
}

export interface FileEntry {
  filename: string;
  type: string;
  size: number;
  create_time?: number;
  print_time?: number;
  layer?: number;
  total_filament_used?: number;
}

// Machine status codes (We enum from official app)
export const STATUS_NAMES: Record<number, string> = {
  0: 'Initializing',
  1: 'Idle',
  2: 'Printing',
  3: 'Loading Filament',
  4: 'Unloading Filament',
  5: 'Auto Leveling',
  6: 'PID Calibrating',
  7: 'Resonance Testing',
  8: 'Self Checking',
  9: 'Updating',
  10: 'Homing',
  11: 'File Transferring',
  12: 'Creating Timelapse',
  13: 'Extruder Operating',
  14: 'Emergency Stop',
  15: 'Power Loss Recovery',
};

// Sub-status codes (xe enum from official app)
export const SUB_STATUS_NAMES: Record<number, string> = {
  0: '',
  // Environment
  1041: 'Environment Too Cold',
  // Nozzle / Bed temperature
  1045: 'Preheating Nozzle',
  1096: 'Cooling Nozzle',
  1405: 'Preheating Bed',
  1906: 'Cooling Bed',
  // Chamber
  1070: 'Cooling Chamber',
  1071: 'Chamber Cooling Complete',
  1072: 'Chamber Cooling Failed',
  // PID calibration
  1053: 'PID Preheating',
  1054: 'PID Detecting',
  1055: 'PID Calibration Complete',
  1056: 'PID Calibration Failed',
  // Extruder (mono/direct drive)
  1061: 'Extruder Loading',
  1062: 'Extruder Unloading',
  1063: 'Extruder Load Complete',
  1064: 'Extruder Unload Complete',
  1066: 'Filament Change',
  1133: 'Heating Nozzle',
  1134: 'Insert Filament',
  1135: 'Biting Filament',
  1136: 'Bite Filament Done',
  1143: 'Cutting Filament',
  1144: 'Ejecting Filament',
  1145: 'Eject Filament Complete',
  // Canvas (AMS) — Load
  1150: 'Canvas: Load Start',
  1151: 'Canvas: Heating Nozzle',
  1152: 'Canvas: Insert Filament',
  1153: 'Canvas: Cutting Filament',
  1154: 'Canvas: Retracting Filament',
  1155: 'Canvas: Feeding Filament',
  1156: 'Canvas: Flushing Filament',
  1157: 'Canvas: Load Complete',
  1158: 'Canvas: Load Failed',
  // Canvas (AMS) — Unload
  1160: 'Canvas: Unload Start',
  1161: 'Canvas: Heating Nozzle',
  1162: 'Canvas: Checking Filament',
  1163: 'Canvas: Cutting Filament',
  1164: 'Canvas: Retracting Filament',
  1165: 'Canvas: Unload Complete',
  1166: 'Canvas: Unload Failed',
  // Printing lifecycle
  2075: 'Printing',
  2077: 'Print Complete',
  // Resume / Pause / Stop
  2401: 'Resuming',
  2402: 'Resume Complete',
  2405: 'Power Loss Resume',
  2406: 'Power Loss Resume Complete',
  2501: 'Pausing',
  2502: 'Paused',
  2503: 'Stopping',
  2504: 'Stopped',
  2505: 'Filament Interruption',
  // OTA / Firmware
  2601: 'OTA Info Updating',
  2603: 'Initialize Complete',
  2701: 'OTA Downloading',
  2702: 'OTA Extracting',
  2703: 'OTA Updating',
  2704: 'OTA Complete',
  2705: 'OTA Failed',
  // Homing
  2801: 'Homing',
  2802: 'Homing Done',
  // Leveling
  2901: 'Auto Leveling',
  2902: 'Leveling Done',
  // File transfer
  3000: 'File Sending',
  3001: 'File Send Complete',
  3010: 'File Copying',
  3011: 'File Copy Complete',
  // Timelapse
  3020: 'Timelapse Processing',
  3021: 'Timelapse Complete',
  3022: 'Timelapse Failed',
  // Resonance / Vibration
  5932: 'Accelerometer Normal',
  5933: 'Accelerometer Error',
  5934: 'Resonance Optimizing',
  5935: 'Resonance Test Complete',
  5936: 'Resonance Test Failed',
};

export const SPEED_MODE_NAMES: Record<number, string> = {
  0: 'Silent',
  1: 'Balanced',
  2: 'Sport',
  3: 'Ludicrous',
};

/**
 * Returns true if the sub_status indicates a filament change operation
 * (Canvas/AMS load/unload, extruder swap, nozzle preheat for swap, etc.)
 * Used to suppress false filament-runout alerts and AI stall detection.
 */
export function isFilamentChangeSubStatus(subStatus: number): boolean {
  // Extruder load/unload (1061-1066)
  if (subStatus >= 1061 && subStatus <= 1066) return true;
  // Canvas (AMS) load (1150-1158) and unload (1160-1166)
  if (subStatus >= 1150 && subStatus <= 1166) return true;
  // Nozzle preheat during filament swap (1045, 1133-1145)
  if (subStatus === 1045) return true;
  if (subStatus >= 1133 && subStatus <= 1145) return true;
  // Filament interruption (2505)
  if (subStatus === 2505) return true;
  return false;
}

/**
 * Returns true if the sub_status is an OTA firmware-update code — the printer
 * reporting progress on a flash that was triggered elsewhere (vendor app, or a
 * future ELEG-99). Read-only: this app never sends the trigger (method 1039).
 *
 * Codes verified against the local protocol reference (`data/CC2_PROTOCOL_REFERENCE.md`
 * §3, not in a clone — ELEG-66, gitignored): 2601 OTAInfoUpdating, 2701 OTADownloading,
 * 2702 OTAExtracting, 2703 OTAUpdating (flashing), 2704 OTAComplete, 2705 OTAFailed.
 * 2602–2700 is not a gap worth spanning — 2603 (InitializeComplete) sits in it and is
 * unrelated to OTA, so the range is written as two discrete pieces rather than one span.
 */
export function isOtaSubStatus(subStatus: number): boolean {
  if (subStatus === 2601) return true;
  if (subStatus >= 2701 && subStatus <= 2705) return true;
  return false;
}

/**
 * Returns true for the OTA sub-statuses where firmware is actively being written to
 * the printer — the window a "do not power off" warning covers. Excludes the two
 * terminal codes, 2704 (complete) and 2705 (failed), where the flash has already
 * stopped one way or the other.
 */
export function isOtaInProgressSubStatus(subStatus: number): boolean {
  if (subStatus === 2601) return true;
  if (subStatus >= 2701 && subStatus <= 2703) return true;
  return false;
}

// ─── Running version ─────────────────────────────────────────────────

/**
 * The fields of the deploy stamp this formatter needs. Structural on purpose: the real
 * `BuildInfo` lives in `src/server/build-info.ts`, which `tsconfig.json` excludes from
 * the browser half, so the UI cannot import it. `BuildInfo` satisfies this by shape.
 */
export interface VersionStampish {
  /** `git describe --tags --always --dirty` at install time. */
  describe?: string | null;
  /** `version` from the deployed `package.json`. */
  version?: string | null;
}

/** `1.2.3`, `1.2.3-rc.1` — a leading `v` having already been stripped. */
const SEMVER_PREFIX = /^\d+\.\d+\.\d+/;

/** The `--long`-style shape: `<tag>-<distance>-g<sha>`. */
const DESCRIBE_LONG = /^(.+)-(\d+)-g[0-9a-f]+$/;

function versionFromTag(tag: string): string | null {
  const version = tag.replace(/^v/, '');
  return SEMVER_PREFIX.test(version) ? version : null;
}

/**
 * `x.y.z+aa`, matching how RCP renders its running version (ELEG-48).
 *
 * **The `+aa` is the commit distance since the tag, not a short sha.** ELEG-48 described
 * it as "semver plus a short build/commit suffix", which is what it looks like — but
 * RCP's `formatVersion` parses `git describe` and emits the *number of commits* since
 * the last tag, and drops the suffix entirely when that number is 0. Read RCP before
 * changing this; a near-miss defeats the point of the request, which was that the two
 * look the same.
 *
 * **Adapted rather than copied, because the two repos run different `describe` flags.**
 * RCP uses `--long`, which always yields `<tag>-<n>-g<sha>` — deliberately, so there is
 * one shape to parse. `contrib/install.sh` here runs `--tags --always --dirty`, which
 * yields four:
 *
 * | `describe` | Result | Why |
 * | --- | --- | --- |
 * | `v0.2.1-58-g5b00442` | `0.2.1+58` | the common case |
 * | `v0.3.0` | `0.3.0` | exactly on a tag; RCP drops the `+0` too |
 * | `v0.2.1-58-g5b00442-dirty` | `0.2.1+58.dirty` | installed from a modified checkout — worth saying, and still valid semver |
 * | `5b00442` | falls back | `--always` with no reachable tag: a bare sha is not a version |
 *
 * Anything unrecognised falls back to `package.json`'s version, and then to `null`.
 * **Absent beats wrong**: a version string that is silently incorrect is worse than none,
 * and this one exists to answer "which build am I looking at?".
 */
export function formatBuildVersion(stamp: VersionStampish | null | undefined): string | null {
  const fallback = stamp?.version?.trim() || null;
  const raw = stamp?.describe?.trim();
  if (!raw) return fallback;

  const dirty = raw.endsWith('-dirty');
  const clean = dirty ? raw.slice(0, -'-dirty'.length) : raw;

  const long = DESCRIBE_LONG.exec(clean);
  const base = long ? versionFromTag(long[1]) : versionFromTag(clean);
  if (base === null) return fallback;

  const distance = long ? Number(long[2]) : 0;
  const parts = [distance > 0 ? String(distance) : null, dirty ? 'dirty' : null].filter(Boolean);
  return parts.length > 0 ? `${base}+${parts.join('.')}` : base;
}

/** What to show when there is no usable stamp. An unstamped deploy is normal (ELEG-10). */
export const UNKNOWN_VERSION_LABEL = 'unknown';

/**
 * Never returns null, so a caller can render it directly.
 *
 * `unknown` rather than `dev`: an all-null stamp means `pnpm dev` from a checkout **or**
 * a deploy that predates ELEG-10 **or** one where the installer failed to write the file.
 * Those are not the same thing and this cannot tell them apart, so it does not pretend
 * to — the whole point of ELEG-48 is that a version you cannot trust is worse than none.
 */
export function buildVersionLabel(stamp: VersionStampish | null | undefined): string {
  return formatBuildVersion(stamp) ?? UNKNOWN_VERSION_LABEL;
}

// ─── MQTT connection phase ───────────────────────────────────────────

/**
 * How far the bridge has got towards being registered with the printer.
 *
 * This exists because `broker_only` covered two completely different situations and the
 * UI rendered both as `registering…` (ELEG-59). During the 2026-08-08 incident that
 * distinction cost a journal read plus a packet-level probe:
 *
 * - **`awaiting_sn`** — the broker accepted us but the printer has never spoken, so no
 *   SN was ever learned and **registration was never attempted**. `registerAttempts`
 *   stays 0 forever. This is a *printer-side* problem: the machine's Linux side is up
 *   (the broker answered) but its control application is not running. Nothing in the
 *   journal marks it, because the symptom is the *absence* of a line.
 * - **`registering`** — an SN is known and registration is genuinely in flight or being
 *   retried. `registerAttempts` climbs.
 * - **`rejected`** — the printer answered `register_response` with `code: 3`, i.e. it
 *   already has its maximum of two clients. Retrying every 30s will not help until one
 *   of them goes away.
 *
 * Reading `registering…` when the truth is `awaiting_sn` points the diagnosis at the
 * service, which is the opposite of where the fault is — in the incident the service was
 * behaving perfectly and the printer's firmware had hung.
 */
export type MqttPhase = 'disconnected' | 'awaiting_sn' | 'registering' | 'rejected' | 'connected';

export interface MqttPhaseInput {
  /** TCP+MQTT session with the broker is up. */
  brokerConnected: boolean;
  /** `register_response` came back `ok` — the only state in which commands work. */
  registered: boolean;
  /** An SN is known, from discovery, config or the cache. Registration needs one. */
  snKnown: boolean;
  /** The printer refused registration (`code: 3`, too many clients). */
  rejected: boolean;
}

/**
 * Pure classifier, in the shape of `powerLossState` above.
 *
 * Order matters: `registered` wins over everything (a stale `rejected` flag from an
 * earlier attempt must not mask a connection that has since succeeded), and `rejected`
 * outranks `registering` because a refusal is a more specific fact than "still trying".
 */
export function mqttPhase(input: MqttPhaseInput): MqttPhase {
  if (!input.brokerConnected) return 'disconnected';
  if (input.registered) return 'connected';
  if (input.rejected) return 'rejected';
  return input.snKnown ? 'registering' : 'awaiting_sn';
}

/**
 * Whether to shout about the current phase, and what to call it.
 *
 * `null` means "no banner" — the two healthy-ish phases plus a registration that has only
 * just started. The threshold applies **only** to `registering`, because that is the one
 * phase where waiting a few seconds is normal. `awaiting_sn` and `rejected` warn
 * immediately: neither improves by itself, and the old rule (`broker_only` **and**
 * `attempts >= 3`) could never fire for `awaiting_sn` at all, since registration is never
 * attempted there and the counter stays 0 forever. That was the bug (ELEG-59).
 */
export function mqttBannerHeadline(
  phase: MqttPhase,
  registerAttempts: number,
  attemptThreshold = 3,
): string | null {
  switch (phase) {
    case 'awaiting_sn':
      return 'Printer not responding';
    case 'rejected':
      return 'Registration refused';
    case 'registering':
      return registerAttempts >= attemptThreshold ? 'Printer not answering' : null;
    default:
      return null;
  }
}

/** One sentence a human can act on. The UI shows this; the incident *was* this text. */
export function mqttPhaseMessage(phase: MqttPhase): string {
  switch (phase) {
    case 'connected':
      return 'Registered with the printer.';
    case 'disconnected':
      return 'No MQTT connection to the printer.';
    case 'awaiting_sn':
      return 'The broker is reachable but the printer is not responding. Its control application may have stopped — it may need a power cycle.';
    case 'rejected':
      return 'The printer refused registration: it already has the maximum of two clients. Close another client (the vendor app, or a second copy of this service) and it will retry.';
    case 'registering':
      return 'Registering with the printer.';
  }
}

// ─── Power loss recovery ─────────────────────────────────────────────

/** Machine status the CC2 reports after a power loss with a print in progress. */
export const STATUS_POWER_LOSS_RECOVERY = 15;

/** Sub-statuses the printer moves through once a recovery has been started. */
const SUB_POWER_LOSS_RESUMING = 2405;
const SUB_POWER_LOSS_RESUMED = 2406;

/**
 * Where a power-loss recovery has got to.
 *
 * The distinction that matters is `awaiting_decision` versus the rest. Status 15 alone
 * means the printer is sitting on a half-finished job with nobody having told it what
 * to do; once 2405 arrives the decision has been made and prompting again would invite
 * a second resume on a print already resuming.
 */
export type PowerLossState = 'none' | 'awaiting_decision' | 'resuming' | 'resumed';

export function powerLossState(
  status: number | undefined | null,
  subStatus: number | undefined | null,
): PowerLossState {
  if (status !== STATUS_POWER_LOSS_RECOVERY) return 'none';
  if (subStatus === SUB_POWER_LOSS_RESUMING) return 'resuming';
  if (subStatus === SUB_POWER_LOSS_RESUMED) return 'resumed';
  return 'awaiting_decision';
}

// ─── Job active (ELEG-163 UI lock, ELEG-176 server guard) ─────────────

/**
 * `machine_status.status` values during which a job owns the machine. Shared by the SPA's
 * print lock and the server's print guard, so the two cannot disagree on what "printing"
 * means. Paused is a sub-status of 2, not a status of its own (3 is Loading Filament).
 */
const JOB_STATUSES = new Set([
  2, // Printing (paused is a sub-status of this)
  STATUS_POWER_LOSS_RECOVERY, // 15 — an interrupted job awaiting resume/cancel
]);

/** True while the printer has a job that a motion or heater command could ruin. */
export function isJobActive(status: PrinterStatus | null | undefined): boolean {
  const s = status?.machine_status?.status;
  return s != null && JOB_STATUSES.has(s);
}

/** Sub-statuses under status 2 that mean the job is paused: 2502 Paused, 2505 Filament Interruption. */
const PAUSED_SUB_STATUSES = new Set([2502, 2505]);

/**
 * True when a job is paused: status 2 (Printing) with a paused sub-status. Status 3 is Loading
 * Filament, never a pause, and a paused sub-status outside status 2 is not a paused job.
 */
export function isPaused(
  status: number | null | undefined,
  subStatus: number | null | undefined,
): boolean {
  return status === 2 && subStatus != null && PAUSED_SUB_STATUSES.has(subStatus);
}

// ─── Command result codes (`error_code` on a method response) ────────
//
// Distinct from EXCEPTION_NAMES below: an *exception* is a hardware fault the printer
// reports about itself, while these come back on the response to a command we sent and
// say what happened to that command. Names and numbers are from the official app's `hh`
// enum, transcribed in `data/CC2_PROTOCOL_REFERENCE.md` §4.
export const ERROR_CODE_NAMES: Record<number, string> = {
  0: 'Success',
  109: 'Filament runout',
  1000: 'Auth token invalid',
  1001: 'Unknown method',
  1002: 'Cannot open folder',
  1003: 'Invalid parameter',
  1004: 'File write failed',
  1005: 'Token update failed',
  1006: 'Failed to send update to MCU',
  1007: 'Cannot delete file',
  1008: 'Empty response',
  1009: 'Printer busy',
  1010: 'Not currently printing',
  1011: 'File copy failed',
  1012: 'Task not found',
  1013: 'Database operation failed',
  1014: 'Invalid gcode file',
  1015: 'No thumbnail available',
  1016: 'Thumbnail parse failed',
  1017: 'USB drive not detected',
  1018: 'USB drive removed',
  1019: 'Timelapse generation failed',
  1020: 'Timelapse video does not exist',
  1021: 'File not found',
  1026: 'No bed mesh data — run auto-levelling first',
  9999: 'Unknown error',
};

/**
 * What happened to a command, as far as the UI needs to care.
 *
 * The split that matters is `busy` vs the rest. The printer returns 1009 whenever it
 * cannot accept a command *right now* — mid-filament-change, during calibration, with
 * another command in flight — and that is not a failure: the same command will work in
 * a moment. Showing it as an error trains people to ignore real errors, and showing
 * nothing at all (which is what happened before ELEG-40) lets them conclude the command
 * worked.
 */
export type CommandOutcome = 'ok' | 'busy' | 'rejected' | 'error';

/** Transient — the identical command is expected to succeed once the printer is free. */
export const BUSY_ERROR_CODES = new Set([1009]);

/**
 * The command was understood and refused, and repeating it unchanged will be refused
 * again until something else changes. Worth telling the user *what* to change, which is
 * why these are not lumped in with `error`.
 */
export const REJECTED_ERROR_CODES = new Set([
  1001, 1003, 1010, 1012, 1014, 1015, 1017, 1018, 1020, 1021, 1026,
]);

/**
 * Classify a response's `error_code`.
 *
 * A missing code counts as `ok`: several methods answer with no `error_code` at all on
 * success, so treating absent as failure would toast an error on every one of them.
 */
export function classifyCommandOutcome(code: number | undefined | null): CommandOutcome {
  if (code === undefined || code === null || code === 0) return 'ok';
  if (BUSY_ERROR_CODES.has(code)) return 'busy';
  if (REJECTED_ERROR_CODES.has(code)) return 'rejected';
  return 'error';
}

/** Human-readable reason for a non-zero `error_code`, falling back to the number. */
export function describeCommandError(code: number | undefined | null): string {
  if (code === undefined || code === null) return 'unknown error';
  return ERROR_CODE_NAMES[code] ?? `error ${code}`;
}

/**
 * Commands whose failure is worth a toast, and what to call them in one.
 *
 * Only *writes* are listed. A poll that comes back busy is noise — it will be re-polled
 * seconds later — whereas a button press that silently did nothing is the whole
 * complaint behind ELEG-40. Methods handled individually elsewhere (1047 delete, 1051
 * timelapse export, 2003 filament save) are deliberately absent so they keep their more
 * specific wording.
 */
export const COMMAND_METHOD_NAMES: Record<number, string> = {
  1007: 'Emergency stop',
  1020: 'Start print',
  1021: 'Pause print',
  1022: 'Stop print',
  1023: 'Resume print',
  1024: 'Load filament',
  1025: 'Unload filament',
  1026: 'Home',
  1027: 'Move',
  1028: 'Set temperature',
  1029: 'Light switch',
  1030: 'Fan control',
  1031: 'Speed mode',
  1032: 'Auto-level',
  1033: 'Vibration optimization',
  1034: 'PID calibration',
  1035: 'Self-check',
  // 1038 (HistoryDelete) is handled individually in main.ts so it can refresh the list
  // and use delete-specific wording, so it is deliberately absent here.
};

// Exception codes from the CC2 protocol
export const EXCEPTION_NAMES: Record<number, string> = {
  101: 'Bed Heat Failed',
  102: 'Bed Temp Sensor Disconnected',
  103: 'Nozzle Heat Failed',
  104: 'Nozzle Temp Sensor Disconnected',
  105: 'Nozzle Temp Sensor Shorted',
  106: 'Bed Temp Sensor Shorted',
  107: 'Toolhead Overheating Protection',
  108: 'Bed Overheating Protection',
  109: 'Filament Runout',
  205: 'Chamber Temp Sensor Disconnected',
  206: 'Chamber Temp Sensor Shorted',
  304: 'Z Homing Failed',
  401: 'Accelerometer Chip Error',
  605: 'Pressure Sensor Data Error',
  701: 'Mainboard Fan Error',
  702: 'Heatbreak Fan Error',
  703: 'Model Fan Error',
  704: 'Leveling Failed',
  705: 'Auxiliary Fan Error',
  706: 'Case Fan Error',
  707: 'Toolhead Cover Fan Detached',
  801: 'Mainboard-Extruder Communication Error',
  802: 'Leveling Sensor Controller Communication Error',
  803: 'Critical System Error',
  901: 'Chamber Temp Too High',
  902: 'Chamber Temp Overheating Protection',
  903: 'Mainboard Driver Unit Overheating Protection',
  904: 'USB Storage Space Not Enough',
  905: 'USB Read Exception',
  906: 'Version Update Failed',
  1101: 'Exhaust Vent Open Failed',
  1102: 'Exhaust Vent Close Failed',
  1103: 'Exhaust Grille Servo Close Failed',
  1104: 'Y Motor Driver Error',
  1105: 'Z Motor Driver Error',
  1106: 'Extruder Motor Driver Error',
  1210: 'Canvas Communication Error',
  1211: 'Canvas Filament Runout',
  1220: 'Canvas: Abnormal Filament In Extruder',
  1231: 'Canvas: Cutter Knife Not Pressed',
  1232: 'Canvas: Cutter Knife Not Released',
  1241: 'Canvas: Feed Sensor Not Triggered',
  1242: 'Canvas: Feed Self-Check Timeout',
  1243: 'Canvas: Feed Blocked (Extruder)',
  1244: 'Toolhead Extrusion Failed',
  1251: 'Canvas: Retract Failed (Filament Broken)',
  1252: 'Canvas: Retract Self-Check Timeout',
  1260: 'Canvas: Filament Runout Exception',
  1261: 'Toolhead Front Cover Detached',
  1262: 'Canvas: Cutter Exception',
  1263: 'Canvas: Filament Tangling',
  1264: 'External Filament Blockage',
  1265: 'Toolhead Filament Detection Failed — Possible Jam',
  1266: 'Abnormal Toolhead Filament Sensor Trigger',
  1267: 'Abnormal Toolhead Filament Sensor Trigger',
  1300: 'Print File Unavailable',
  1301: 'Spaghetti Detected',
  1302: 'Print Defect Detected',
  2002: 'Cloud Access Failed',
  2003: 'Cloud Initialization Data Retrieval Failed',
};

// Critical exceptions that typically halt the printer
export const CRITICAL_EXCEPTIONS = new Set([
  101, 102, 103, 104, 105, 106, 107, 108, 801, 803, 902, 903, 1103, 1104, 1105, 1106, 1210,
]);

// ─── Toolhead Zone Detection ───────────────────────────────────────
// CC2 bed: 256×256mm printable area, origin front-left (0,0).
// Physical head travel extends beyond 0-256 for purge/cutter operations.

export type ZoneName = 'print_area' | 'purge_area' | 'cutter_area' | 'outside';

export interface ZoneBoundary {
  name: ZoneName;
  label: string;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

export interface ZoneState {
  current: ZoneName;
  previous: ZoneName;
  enteredAt: number; // timestamp when entered current zone
  history: Array<{ zone: ZoneName; entered: number; exited: number }>;
}

/** CC2 zone boundaries — checked in order, first match wins */
export const ZONE_DEFINITIONS: ZoneBoundary[] = [
  // Cutter area: front-right corner, centered ~X=254 Y=3.5
  { name: 'cutter_area', label: 'Cutter', xMin: 245, xMax: 265, yMin: -5, yMax: 15 },
  // Purge/poop area: back-left, centered ~X=52.5 Y=264
  { name: 'purge_area', label: 'Purge', xMin: 40, xMax: 65, yMin: 257, yMax: 275 },
  // Normal printable area
  { name: 'print_area', label: 'Print Area', xMin: 0, xMax: 256, yMin: 0, yMax: 256 },
];

export const ZONE_MAX_HISTORY = 50;

export function detectZone(x: number, y: number): ZoneName {
  for (const z of ZONE_DEFINITIONS) {
    if (x >= z.xMin && x <= z.xMax && y >= z.yMin && y <= z.yMax) {
      return z.name;
    }
  }
  return 'outside';
}

// ── Layer-time series ────────────────────────────────────────────────

/** One completed layer: how long it took, and when it finished. */
export interface LayerTimeEntry {
  layer: number;
  duration: number;
  timestamp: number;
}

/**
 * Keep only the trailing strictly-increasing run of a layer-time series.
 *
 * The series is supposed to be monotonic in `layer` within a print, and since ELEG-16 the
 * store no longer produces one that is not. But a series can still arrive non-monotonic
 * from *outside* that guarantee — `data/state.json` written before that fix, or any
 * future path that gets it wrong — and a cross-print entry then skews `/api/metrics`, the
 * MCP `layers` tool and the print-report stats, none of which look at anything but the
 * raw array (ELEG-18).
 *
 * Anything at or before the last decrease belongs to a previous print, so it goes. Its
 * duration spans the gap *between* two prints, which is why leaving it in is worse than
 * dropping it: on the live repro one 155s phantom sat among 14s layers.
 *
 * Lives in `types.ts` because both halves need the identical rule — the server sanitising
 * at the restore boundary, the chart choosing what to plot — and two copies would be free
 * to disagree. Pure, and covered by `src/__tests__/layer-chart.test.ts`.
 */
export function trailingLayerRun<T extends LayerTimeEntry>(entries: readonly T[]): T[] {
  let start = 0;
  for (let i = 1; i < entries.length; i++) {
    if (entries[i].layer <= entries[i - 1].layer) start = i;
  }
  return entries.slice(start);
}

/**
 * The environment variable that opts in to changing printer connection presets over
 * REST (ELEG-95). Shared by the server's 403 message and the settings page's hint, so
 * the name a person is told to go and set cannot drift from the one the server reads.
 */
export const CONNECTION_PRESETS_API_ENV = 'CONNECTION_PRESETS_API';
