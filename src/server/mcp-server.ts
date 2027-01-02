/**
 * MCP (Model Context Protocol) server for the Elegoo CC2 printer.
 *
 * Lightweight design: every tool is a flat function with optional params and slim defaults.
 * All printer capabilities are exposed — read state, inspect camera/reports/queue, control
 * printer, manage files and CANVAS trays.
 *
 * Write auth (ELEG-141): every tool that mutates printer or queue state is registered
 * through `writeTool()` and needs SERVICE_API_KEY when one is configured. The read tools,
 * the resources, initialize and tools/list stay open. The key is checked on EVERY HTTP
 * request in `handleMcpRequest`, never once per session — see `WRITE_SCOPE`.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { IncomingMessage, ServerResponse } from 'http';
import type { StateStore } from './state-store.js';
import type { MqttBridge } from './mqtt-bridge.js';
import type { ServiceConfig } from './config.js';
import type { AIMonitor } from './ai-monitor.js';
import type { PrintReportCollector } from './print-report-collector.js';
import { type PrintQueue, sanitiseStartConfig } from './print-queue.js';
import {
  fileMaterials,
  preflightStart,
  type SlotMapEntry,
  usableSlots,
} from './start-preflight.js';
import { getBuildInfo } from './build-info.js';
import { printerCameraReport } from './camera-health.js';
import { getCameraHealth, getSnapshot } from './rest-api.js';
import {
  STATUS_NAMES,
  SUB_STATUS_NAMES,
  SPEED_MODE_NAMES,
  EXCEPTION_NAMES,
  STATUS_POWER_LOSS_RECOVERY,
  isJobActive,
  isPaused,
  mqttPhaseMessage,
  type CanvasInfo,
} from '../types.js';
import { getLogger } from './logger.js';
import { authorize, extractKey, guardHttp, UNAUTHORIZED_MESSAGE } from './write-auth.js';
import { printBusyRefusal } from './print-guard.js';
import { staleNotice } from './connection-info.js';
import { randomUUID } from 'crypto';
import { z } from 'zod';

const log = getLogger('MCP');

const fanPct = (v: number) => Math.round((v / 255) * 100);
const txt = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const err = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
const json = (obj: unknown) => txt(JSON.stringify(obj, null, 2));
const needConn = (bridge: MqttBridge) => (bridge.isConnected ? null : err('Printer not connected'));

/** Bridges with a `start_print` in progress. Module-wide: each MCP session has its own server. */
const startsInFlight = new WeakSet<MqttBridge>();

/** Optional service dependencies for composite overview, camera, queue, and report tools. */
export interface McpDeps {
  config?: ServiceConfig | null;
  aiMonitor?: AIMonitor | null;
  reportCollector?: PrintReportCollector | null;
  printQueue?: PrintQueue | null;
  /** Injectable snapshot fetcher for tests; defaults to rest-api `getSnapshot`. */
  getSnapshotFn?: (config: ServiceConfig) => Promise<Buffer | null>;
}

/**
 * The scope `handleMcpRequest` grants a request that may write: the right key, or no key
 * configured at all. The SDK hands the request's `req.auth` to the tool handler as
 * `extra.authInfo`, **per request** — so a session opened with the key grants nothing to a
 * later request on the same session id that does not carry it.
 */
const WRITE_SCOPE = 'printer:write';

/** The tool error a gated tool returns without the key. Names the key; never contains it. */
const mcpWriteRefusal = (tool: string) =>
  err(`"${tool}" needs SERVICE_API_KEY. ${UNAUTHORIZED_MESSAGE}`);

/** True when the request this tool call arrived on was granted the write scope. */
function canWrite(extra: unknown): boolean {
  const auth = (extra as { authInfo?: AuthInfo } | undefined)?.authInfo;
  return !!auth?.scopes.includes(WRITE_SCOPE);
}

const slotMapEntrySchema = z.object({
  t: z.number().int().min(0).max(15).describe('G-code tool index (0-based)'),
  canvas_id: z.number().int().min(0).max(3).describe('Canvas unit id (0-based)'),
  tray_id: z.number().int().min(0).max(3).describe('Tray slot id (0-based)'),
});

const startConfigSchema = z
  .object({
    slot_map: z
      .array(slotMapEntrySchema)
      .optional()
      .describe('Map gcode tool indices to Canvas trays'),
    print_layout: z.enum(['A', 'B']).optional().describe('Build plate side (A or B)'),
    delay_video: z.boolean().optional().describe('Record timelapse video'),
    printer_check: z.boolean().optional().describe('Run pre-print check'),
    bedlevel_force: z.boolean().optional().describe('Force auto bed leveling before print'),
  })
  .optional()
  .describe('Optional start-print configuration (slot mapping, plate side, timelapse, leveling)');

function buildStatusText(store: StateStore): string {
  const s = store.status;
  if (!s) return 'Printer not connected';
  const ms = s.machine_status;
  const ps = s.print_status;
  const statusName = STATUS_NAMES[ms?.status ?? 0] || 'Unknown';
  const subName = SUB_STATUS_NAMES[ms?.sub_status ?? 0] || '';
  const speedName = SPEED_MODE_NAMES[s.gcode_move?.speed_mode ?? 1] || '';
  const lines: string[] = [];
  lines.push(`Status: ${statusName}${subName ? ` — ${subName}` : ''}`);
  lines.push(`Nozzle: ${s.extruder?.temperature ?? '?'}°C → ${s.extruder?.target ?? 0}°C`);
  lines.push(`Bed: ${s.heater_bed?.temperature ?? '?'}°C → ${s.heater_bed?.target ?? 0}°C`);
  if (s.ztemperature_sensor?.temperature != null)
    lines.push(`Chamber: ${s.ztemperature_sensor.temperature}°C`);
  if (ms?.status === 2 && ps) {
    const rem = ps.remaining_time_sec ?? 0;
    lines.push(`File: ${ps.filename || '?'}`);
    lines.push(
      `Progress: ${ms.progress ?? 0}% | Layer: ${ps.current_layer ?? '?'}/${ps.total_layer ?? store.fileTotalLayers ?? '?'}`,
    );
    lines.push(
      `Remaining: ${Math.floor(rem / 3600)}h${Math.floor((rem % 3600) / 60)}m | Speed: ${speedName}`,
    );
  }
  if (s.fans) {
    lines.push(
      `Fans — Part: ${fanPct(s.fans.fan?.speed ?? 0)}% Aux: ${fanPct(s.fans.aux_fan?.speed ?? 0)}% Case: ${fanPct(s.fans.box_fan?.speed ?? 0)}%`,
    );
  }
  const exc = ms?.exception_status ?? [];
  if (exc.length)
    lines.push(`Errors: ${exc.map((c: number) => EXCEPTION_NAMES[c] || `Code ${c}`).join(', ')}`);
  lines.push(`Zone: ${store.zones.current}`);
  return lines.join('\n');
}

function buildOverview(store: StateStore, bridge: MqttBridge, deps?: McpDeps) {
  const s = store.status;
  const ms = s?.machine_status;
  const ps = s?.print_status;
  const gm = s?.gcode_move;
  const layers = store.layerTimes;
  const phase = bridge.phase ?? (bridge.isConnected ? 'connected' : 'disconnected');
  const exc = ms?.exception_status ?? [];
  const layerAvgSec = layers.length
    ? Math.round((layers.reduce((acc, l) => acc + l.duration, 0) / layers.length) * 10) / 10
    : null;

  return {
    connected: bridge.isConnected,
    mqtt_phase: phase,
    mqtt_message: mqttPhaseMessage(phase),
    build: getBuildInfo(),
    printer: store.attributes
      ? {
          sn: store.attributes.sn || bridge.serialNumber || null,
          ip: store.attributes.ip || bridge.ip || null,
          model: store.attributes.machine_model || null,
          firmware: store.attributes.software_version?.ota_version || null,
        }
      : { sn: bridge.serialNumber || null, ip: bridge.ip || null, model: null, firmware: null },
    state: s
      ? {
          status_code: ms?.status ?? null,
          status: STATUS_NAMES[ms?.status ?? -1] ?? 'Unknown',
          sub_status_code: ms?.sub_status ?? null,
          sub_status: ms?.sub_status != null ? (SUB_STATUS_NAMES[ms.sub_status] ?? null) : null,
          is_job_active: isJobActive(s),
          is_paused: isPaused(ms?.status, ms?.sub_status),
          exceptions: exc.map((code: number) => ({
            code,
            name: EXCEPTION_NAMES[code] || `Code ${code}`,
          })),
        }
      : null,
    temperatures: s
      ? {
          nozzle: { current: s.extruder?.temperature ?? null, target: s.extruder?.target ?? null },
          bed: { current: s.heater_bed?.temperature ?? null, target: s.heater_bed?.target ?? null },
          chamber: s.ztemperature_sensor?.temperature ?? null,
        }
      : null,
    toolhead: s
      ? {
          position: gm ? { x: gm.x, y: gm.y, z: gm.z, e: gm.e ?? gm.extruder ?? null } : null,
          speed_mode: gm ? (SPEED_MODE_NAMES[gm.speed_mode] ?? String(gm.speed_mode)) : null,
          zone: store.zones.current,
        }
      : { position: null, speed_mode: null, zone: store.zones.current },
    fans: s?.fans
      ? {
          part_pct: fanPct(s.fans.fan?.speed ?? 0),
          aux_pct: fanPct(s.fans.aux_fan?.speed ?? 0),
          case_pct: fanPct(s.fans.box_fan?.speed ?? 0),
        }
      : null,
    print:
      ms?.status === 2 && ps
        ? {
            filename: ps.filename,
            progress: ms.progress,
            current_layer: ps.current_layer,
            total_layer: ps.total_layer ?? store.fileTotalLayers,
            elapsed_sec: ps.print_duration,
            remaining_sec: ps.remaining_time_sec,
            layer_count: layers.length,
            layer_avg_sec: layerAvgSec,
            active_report: deps?.reportCollector?.getActiveSummary() ?? null,
          }
        : null,
    canvas: store.canvas
      ? {
          auto_refill: store.canvas.auto_refill,
          active_canvas_id: store.canvas.active_canvas_id,
          active_tray_id: store.canvas.active_tray_id,
          units: store.canvas.canvas_list.map((u) => ({
            canvas_id: u.canvas_id,
            connected: u.connected,
            trays: u.tray_list.map((t) => ({
              tray_id: t.tray_id,
              status: t.status,
              brand: t.brand,
              type: t.filament_type,
              name: t.filament_name,
              color: t.filament_color,
              min_temp: t.min_nozzle_temp,
              max_temp: t.max_nozzle_temp,
            })),
          })),
        }
      : null,
    filament_usage: store.getFilamentUsageArray(),
    camera: deps?.config
      ? getCameraHealth({
          enabled: deps.config.cameraEnabled,
          printerReportsCamera: printerCameraReport(bridge.isConnected, s),
        })
      : null,
    ai_monitor: deps?.aiMonitor
      ? { status: deps.aiMonitor.statusValue, health: deps.aiMonitor.getHealth() }
      : null,
    queue: deps?.printQueue ? deps.printQueue.snapshot() : null,
    recent_events: store.getEventLog().slice(-10),
  };
}

/** Issue a read-only MQTT query, using `requestCommand` when available on the bridge. */
async function queryPrinter(
  bridge: MqttBridge,
  method: number,
  params: Record<string, unknown>,
  timeoutMs = 5000,
) {
  const c = needConn(bridge);
  if (c) return c;
  if (typeof bridge.requestCommand === 'function') {
    const reply = await bridge.requestCommand(method, params, timeoutMs);
    return reply.ok ? json(reply.result) : err(`Method ${method} failed: ${reply.error}`);
  }
  const id = bridge.sendCommand(method, params);
  if (typeof id === 'number') bridge.markInternalRequest?.(id);
  return txt(`Query method=${method} sent (bridge has no request-reply support)`);
}

export function createMcpServer(store: StateStore, bridge: MqttBridge, deps?: McpDeps): McpServer {
  const mcp = new McpServer(
    { name: 'elegoo-cc2', version: '2.1.0' },
    { capabilities: { resources: {}, tools: {} } },
  );

  /**
   * `registerTool` for anything that changes the machine or local queue. The gate runs
   * before the handler — before `needConn`, before any `bridge` or `printQueue` call —
   * so a refused call has no effect at all. The SDK passes `extra` as the LAST argument:
   * `(args, extra)` for a tool with an `inputSchema`, `(extra)` for one without, which is
   * why it is read from the end.
   */
  const writeTool: McpServer['registerTool'] = (name, config, cb) => {
    const gated = (async (...a: unknown[]) => {
      if (!canWrite(a[a.length - 1])) return mcpWriteRefusal(name);
      return (cb as (...b: unknown[]) => unknown)(...a);
    }) as typeof cb;
    return mcp.registerTool(name, config, gated);
  };

  /**
   * `registerTool` for a tool that answers from the store. The store keeps its last values
   * when the printer goes away, so while it is away the answer carries a warning. It comes
   * after the payload, so a client that parses the first item as JSON still can.
   */
  const readTool: McpServer['registerTool'] = (name, config, cb) => {
    const flagged = (async (...a: unknown[]) => {
      const result = (await (cb as (...b: unknown[]) => unknown)(...a)) as {
        content: { type: 'text'; text: string }[];
        isError?: boolean;
      };
      const notice = staleNotice(bridge);
      if (!notice || result.isError) return result;
      return { ...result, content: [...result.content, { type: 'text' as const, text: notice }] };
    }) as unknown as typeof cb;
    return mcp.registerTool(name, config, flagged);
  };

  /**
   * Send an MCP-originated command and mark its request id internal so `WebSocketTransport`
   * keeps the printer's reply away from `/ws` browsers.
   */
  const sendCommand = (method: number, params: Record<string, unknown>): number | null => {
    const id = bridge.sendCommand(method, params);
    if (typeof id === 'number') bridge.markInternalRequest?.(id);
    return id;
  };

  /**
   * The print guard (ELEG-176), as a tool error: `null` when the command may be sent. Every
   * tool that can move the head, drop a heater or change filament asks this before it
   * sends, so it never answers success for a command the guard would have dropped.
   */
  const refuseWhilePrinting = (tool: string, method: number, params: unknown) => {
    const refusal = printBusyRefusal(method, params, store.status);
    return refusal ? err(`"${tool}" refused: ${refusal}`) : null;
  };

  // ── Resources ──────────────────────────────────────────────

  mcp.registerResource(
    'printer-status',
    'printer://status',
    {
      description: 'Current printer status (temps, fans, progress, errors, zones)',
    },
    async () => ({
      contents: [{ uri: 'printer://status', mimeType: 'text/plain', text: buildStatusText(store) }],
    }),
  );

  mcp.registerResource(
    'printer-files',
    'printer://files',
    {
      description: 'Files on printer storage',
    },
    async () => ({
      contents: [
        {
          uri: 'printer://files',
          mimeType: 'application/json',
          text: JSON.stringify(
            store.files.map((f) => ({ name: f.filename, size: f.size, type: f.type })),
            null,
            2,
          ),
        },
      ],
    }),
  );

  mcp.registerResource(
    'printer-metrics',
    'printer://metrics',
    {
      description: 'Structured metrics (temps, fans, position, layers, filament)',
    },
    async () => {
      const s = store.status;
      const ms = s?.machine_status;
      const ps = s?.print_status;
      const layers = store.layerTimes;
      return {
        contents: [
          {
            uri: 'printer://metrics',
            mimeType: 'application/json',
            text: JSON.stringify(
              {
                connected: bridge.isConnected,
                status: STATUS_NAMES[ms?.status ?? -1] ?? 'Unknown',
                temperatures: {
                  nozzle: s?.extruder?.temperature ?? null,
                  nozzle_target: s?.extruder?.target ?? null,
                  bed: s?.heater_bed?.temperature ?? null,
                  bed_target: s?.heater_bed?.target ?? null,
                  chamber: s?.ztemperature_sensor?.temperature ?? null,
                },
                print:
                  ms?.status === 2 && ps
                    ? {
                        filename: ps.filename,
                        progress: ms.progress,
                        current_layer: ps.current_layer,
                        total_layer: ps.total_layer ?? store.fileTotalLayers,
                        remaining_sec: ps.remaining_time_sec,
                      }
                    : null,
                filament_usage: store.getFilamentUsageArray(),
                layers: {
                  count: layers.length,
                  avg_sec: layers.length
                    ? Math.round(
                        (layers.reduce((acc, l) => acc + l.duration, 0) / layers.length) * 10,
                      ) / 10
                    : null,
                },
                zone: store.zones.current,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  mcp.registerResource(
    'printer-events',
    'printer://events',
    {
      description: 'Recent event log (print starts, errors, layer changes)',
    },
    async () => ({
      contents: [
        {
          uri: 'printer://events',
          mimeType: 'application/json',
          text: JSON.stringify(store.getEventLog().slice(-50), null, 2),
        },
      ],
    }),
  );

  mcp.registerResource(
    'printer-system',
    'printer://system',
    {
      // Everything here comes from method 1001 (GET_ATTRIBUTES). It used to also carry
      // `systemInfo` from 1062, which was permanently null — 1062 answers
      // `{"error_code": 1100}` on this firmware, so the key was never once populated
      // (ELEG-55). "disk" went with it; disk usage comes from 1048, not this.
      description: 'System info (firmware, model, SN, IP)',
    },
    async () => ({
      contents: [
        {
          uri: 'printer://system',
          mimeType: 'application/json',
          text: JSON.stringify({ attributes: store.attributes }, null, 2),
        },
      ],
    }),
  );

  mcp.registerResource(
    'printer-zones',
    'printer://zones',
    {
      description: 'Toolhead zone detection state and history',
    },
    async () => ({
      contents: [
        {
          uri: 'printer://zones',
          mimeType: 'application/json',
          text: JSON.stringify(store.zones, null, 2),
        },
      ],
    }),
  );

  // ── Read-only tools (18) ───────────────────────────────────

  readTool('status', { description: 'Get printer status summary' }, async () =>
    txt(buildStatusText(store)),
  );

  readTool(
    'printer_overview',
    {
      description:
        'Get a single comprehensive operational snapshot (state, pause/job flags, temps, toolhead, active print, CANVAS trays, exceptions, camera/AI health, queue, recent events)',
    },
    async () => json(buildOverview(store, bridge, deps)),
  );

  readTool('temperatures', { description: 'Get nozzle, bed, chamber temperatures' }, async () => {
    const s = store.status;
    if (!s) return err('Printer not connected');
    return json({
      nozzle: { current: s.extruder?.temperature, target: s.extruder?.target },
      bed: { current: s.heater_bed?.temperature, target: s.heater_bed?.target },
      chamber: s.ztemperature_sensor?.temperature ?? null,
    });
  });

  readTool('print_progress', { description: 'Get active print progress' }, async () => {
    const s = store.status;
    if (!s) return err('Not connected');
    const ms = s.machine_status;
    if (ms?.status === STATUS_POWER_LOSS_RECOVERY) {
      return json({
        status: STATUS_NAMES[ms.status] ?? 'Power Loss Recovery',
        sub_status: ms.sub_status ?? null,
        sub_status_name: ms.sub_status != null ? (SUB_STATUS_NAMES[ms.sub_status] ?? null) : null,
        is_job_active: true,
        is_paused: false,
        filename: s.print_status?.filename ?? null,
      });
    }
    if (ms?.status !== 2)
      return txt(`Not printing. Status: ${STATUS_NAMES[ms?.status ?? 0] ?? 'Unknown'}`);
    const ps = s.print_status;
    return json({
      status: STATUS_NAMES[ms.status] ?? 'Printing',
      sub_status: ms.sub_status ?? null,
      sub_status_name: ms.sub_status != null ? (SUB_STATUS_NAMES[ms.sub_status] ?? null) : null,
      is_job_active: isJobActive(s),
      is_paused: isPaused(ms.status, ms.sub_status),
      filename: ps?.filename,
      progress: ms.progress,
      current_layer: ps?.current_layer,
      total_layer: ps?.total_layer ?? store.fileTotalLayers,
      elapsed_sec: ps?.print_duration,
      remaining_sec: ps?.remaining_time_sec,
      speed_mode: SPEED_MODE_NAMES[s.gcode_move?.speed_mode ?? 1],
    });
  });

  readTool('files', { description: 'List gcode files on printer' }, async () => {
    if (!store.files.length) return txt('No files loaded yet');
    return txt(
      store.files.map((f) => `${f.filename} (${(f.size / 1024).toFixed(0)}KB)`).join('\n'),
    );
  });

  mcp.registerTool(
    'get_file_detail',
    {
      description:
        'Query printer for gcode file metadata (layers, estimated time, filament usage, color_map for slot_map)',
      inputSchema: {
        filename: z.string().min(1).describe('Filename on printer storage'),
        source: z.enum(['local', 'u-disk']).optional().describe('Storage (default local)'),
      },
    },
    async (args) =>
      queryPrinter(bridge, 1046, {
        storage_media: args.source ?? 'local',
        filename: args.filename,
      }),
  );

  mcp.registerTool(
    'storage_info',
    { description: 'Query printer storage capacity (total, used, free bytes)' },
    async () => queryPrinter(bridge, 1048, {}),
  );

  mcp.registerTool(
    'print_history',
    {
      description:
        'Query historical print records stored on the printer (method 1036; offset/limit applied server-side)',
      inputSchema: {
        offset: z.number().int().min(0).optional().describe('Start offset (default 0)'),
        limit: z.number().int().min(1).max(100).optional().describe('Max records (default 20)'),
      },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      // Method 1036 takes no parameters on the wire; paginate history_task_list server-side.
      if (typeof bridge.requestCommand === 'function') {
        const reply = await bridge.requestCommand(1036, {}, 5000);
        if (!reply.ok) return err(`Method 1036 failed: ${reply.error}`);
        const offset = args.offset ?? 0;
        const limit = args.limit ?? 20;
        const listKey = Array.isArray(reply.result.history_task_list)
          ? 'history_task_list'
          : Array.isArray(reply.result.task_list)
            ? 'task_list'
            : null;
        if (listKey) {
          const full = reply.result[listKey] as unknown[];
          return json({
            ...reply.result,
            total: typeof reply.result.total === 'number' ? reply.result.total : full.length,
            offset,
            limit,
            [listKey]: full.slice(offset, offset + limit),
          });
        }
        return json(reply.result);
      }
      sendCommand(1036, {});
      return txt('Query method=1036 sent (bridge has no request-reply support)');
    },
  );

  mcp.registerTool(
    'events',
    {
      description: 'Get recent event log entries',
      inputSchema: {
        count: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe('Number of recent events (1-1000, default 20)'),
      },
    },
    async (args) => json(store.getEventLog().slice(-(args.count ?? 20))),
  );

  readTool('system_info', { description: 'Get firmware, hardware, network info' }, async () => {
    return json({ attributes: store.attributes });
  });

  readTool('zones', { description: 'Get toolhead zone state' }, async () => json(store.zones));

  readTool(
    'layers',
    {
      description: 'Get layer time history',
      inputSchema: {
        last: z
          .number()
          .int()
          .min(1)
          .max(10000)
          .optional()
          .describe('Number of recent layers (1-10000, default all)'),
      },
    },
    async (args) => {
      const l = store.layerTimes;
      return json(args.last != null ? l.slice(-args.last) : l);
    },
  );

  readTool('filament_usage', { description: 'Get per-spool filament usage' }, async () =>
    json(store.getFilamentUsageArray()),
  );

  readTool('canvas_info', { description: 'Get Canvas/AMS spool status' }, async () => {
    return store.canvas ? json(store.canvas) : txt('No Canvas data');
  });

  mcp.registerTool(
    'camera_snapshot',
    {
      description:
        'Capture a live JPEG camera snapshot (returned as image content) and camera health',
    },
    async () => {
      const cfg = deps?.config;
      if (!cfg) return err('Camera snapshot unavailable (service config not attached)');
      if (!cfg.cameraEnabled) return err('Camera is disabled (CAMERA_ENABLED=false)');
      const fetchSnap = deps?.getSnapshotFn ?? getSnapshot;
      const frame = await fetchSnap(cfg);
      const health = getCameraHealth({
        enabled: cfg.cameraEnabled,
        printerReportsCamera: printerCameraReport(bridge.isConnected, store.status),
      });
      if (!frame) {
        return err(`Could not capture snapshot (camera ${health.state}: ${health.reason})`);
      }
      return {
        content: [
          { type: 'image' as const, data: frame.toString('base64'), mimeType: 'image/jpeg' },
          {
            type: 'text' as const,
            text: `Captured JPEG snapshot (${frame.byteLength} bytes; camera: ${health.state})`,
          },
        ],
      };
    },
  );

  mcp.registerTool(
    'queue_status',
    { description: 'Get current print queue items, active job, and hold state' },
    async () => {
      if (!deps?.printQueue) return err('Print queue not available');
      return json(deps.printQueue.snapshot());
    },
  );

  readTool(
    'reports_list',
    {
      description: 'List saved print reports (newest first) plus the active print summary',
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Max reports to return (1-100, default 20)'),
      },
    },
    async (args) => {
      if (!deps?.reportCollector) return err('Print reports not available');
      const reports = await deps.reportCollector.listReports();
      return json({
        activePrint: deps.reportCollector.getActiveSummary(),
        total: reports.length,
        reports: reports.slice(0, args.limit ?? 20),
      });
    },
  );

  mcp.registerTool(
    'report_get',
    {
      description: 'Get a single saved print report by ID',
      inputSchema: {
        id: z.string().min(1).describe('Report ID from reports_list'),
      },
    },
    async (args) => {
      if (!deps?.reportCollector) return err('Print reports not available');
      const report = await deps.reportCollector.getReport(args.id);
      if (!report) return err(`Report not found: ${args.id}`);
      return json(report);
    },
  );

  // ── Control tools — every one through writeTool() (ELEG-141) ─

  writeTool(
    'set_temperature',
    {
      description: 'Set nozzle and/or bed temperature',
      inputSchema: {
        nozzle: z.number().min(0).max(300).optional().describe('Nozzle °C (0-300)'),
        bed: z.number().min(0).max(120).optional().describe('Bed °C (0-120)'),
      },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      const p: Record<string, unknown> = {};
      if (args.nozzle != null) p.extruder = args.nozzle;
      if (args.bed != null) p.heater_bed = args.bed;
      if (!Object.keys(p).length) return err('Specify nozzle and/or bed');
      // One frame carries both targets, so a mixed request is all or nothing.
      const busy = refuseWhilePrinting('set_temperature', 1028, p);
      if (busy) return busy;
      sendCommand(1028, p);
      return txt(`Temperature set: ${JSON.stringify(p)}`);
    },
  );

  writeTool(
    'fan',
    {
      description: 'Set fan speed',
      inputSchema: {
        name: z.enum(['part', 'aux', 'case']).describe('Fan: part, aux, or case'),
        speed: z.number().min(0).max(100).describe('Speed 0-100%'),
      },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      const key = { part: 'fan', aux: 'aux_fan', case: 'box_fan' }[args.name];
      sendCommand(1030, {
        [key]: Math.round((args.speed / 100) * 255),
      });
      return txt(`${args.name} fan → ${args.speed}%`);
    },
  );

  writeTool(
    'speed_mode',
    {
      description: 'Set print speed mode',
      inputSchema: {
        mode: z.enum(['silent', 'balanced', 'sport', 'ludicrous']).describe('Speed mode'),
      },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      const v = { silent: 0, balanced: 1, sport: 2, ludicrous: 3 }[args.mode];
      sendCommand(1031, { mode: v });
      return txt(`Speed → ${args.mode}`);
    },
  );

  writeTool(
    'led',
    {
      description: 'Toggle LED light',
      inputSchema: { on: z.boolean().describe('true=on, false=off') },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      sendCommand(1029, { power: args.on ? 1 : 0 });
      return txt(`LED ${args.on ? 'on' : 'off'}`);
    },
  );

  writeTool(
    'home',
    {
      description: 'Home printer axes',
      inputSchema: {
        axes: z.enum(['xy', 'z', 'xyz']).optional().describe('Axes to home (default xyz)'),
      },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      const p = { homed_axes: args.axes ?? 'xyz' };
      const busy = refuseWhilePrinting('home', 1026, p);
      if (busy) return busy;
      sendCommand(1026, p);
      return txt(`Homing ${args.axes ?? 'xyz'}`);
    },
  );

  writeTool(
    'move',
    {
      description: 'Jog a single axis',
      inputSchema: {
        axis: z.enum(['x', 'y', 'z']).describe('Axis'),
        distance: z
          .number()
          .finite()
          .min(-300)
          .max(300)
          .describe('Distance in mm (-300 to 300; negative for reverse)'),
      },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      const p = { axes: args.axis, distance: args.distance };
      const busy = refuseWhilePrinting('move', 1027, p);
      if (busy) return busy;
      sendCommand(1027, p);
      return txt(`Moving ${args.axis} ${args.distance}mm`);
    },
  );

  writeTool(
    'start_print',
    {
      description:
        'Start printing a file. With a CANVAS connected, the slots and the material the file was sliced for are read from the printer first. Omit slot to use the only slot holding that material; the start is refused if several or none do, or if the named slot is empty or holds something else. If no slot is usable (no CANVAS connected, or all slots empty), a start that names no slot and no material prints from what is loaded, and the answer says so. Reports whether the printer accepted the job.',
      inputSchema: {
        filename: z.string().min(1).describe('Filename to print'),
        source: z.enum(['local', 'u-disk']).optional().describe('Storage (default local)'),
        slot: z
          .number()
          .int()
          .min(1)
          .max(4)
          .optional()
          .describe('CANVAS slot (1-4) for a single-filament file. Use config.slot_map for more'),
        expect_material: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Material the slots must hold, e.g. ABS. Defaults to what the file was sliced for',
          ),
        skip_slot_check: z
          .boolean()
          .optional()
          .describe(
            'Start without these checks and let the printer choose any tray not named. It can pick the wrong material, so only when the user asked for it',
          ),
        config: startConfigSchema,
      },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      const busy = () =>
        isJobActive(store.status)
          ? err('"start_print" refused: Printer already has an active print job.')
          : null;
      const b = busy();
      if (b) return b;
      if (startsInFlight.has(bridge)) {
        return err('"start_print" refused: another start is still waiting for the printer.');
      }
      startsInFlight.add(bridge);
      try {
        // Ask the printer, not the store: a spool may have been changed since the last update.
        const fresh = await bridge.requestCommand(2005, {});
        const info = fresh.ok ? (fresh.result.canvas_info as CanvasInfo | undefined) : undefined;
        const canvas = Array.isArray(info?.canvas_list) ? (info ?? null) : null;
        const cleanConfig = sanitiseStartConfig(args.config);
        const slotMap = cleanConfig?.slot_map as SlotMapEntry[] | undefined;
        const named = args.slot !== undefined || !!slotMap?.length;
        // A reply without slots only passes for a printer that has never reported a CANVAS.
        if (!canvas && (named || !args.skip_slot_check) && (!fresh.ok || store.canvas)) {
          const why = fresh.ok ? 'the reply had none' : fresh.error;
          return err(
            `"start_print" refused: could not read the CANVAS slots (${why}). Try again, or pass skip_slot_check, without a slot, slot_map or expect_material, to let the printer choose.`,
          );
        }
        const storage = args.source ?? 'local';
        // Without a usable slot there is nothing to compare the file's materials with.
        const detail = usableSlots(canvas).length
          ? await bridge.requestCommand(1046, { storage_media: storage, filename: args.filename })
          : null;
        if (detail && !detail.ok && !args.skip_slot_check) {
          return err(
            `"start_print" refused: could not read which materials ${args.filename} needs (${detail.error}).`,
          );
        }
        const check = preflightStart(canvas, {
          slot: args.slot,
          slotMap,
          expectMaterial: args.expect_material,
          fileMaterials: detail?.ok ? fileMaterials(detail.result) : undefined,
          skipCheck: args.skip_slot_check,
        });
        if (!check.ok) return err(`"start_print" refused: ${check.error}`);
        const payload: Record<string, unknown> = {
          filename: args.filename,
          storage_media: storage,
        };
        const config = check.slotMap ? { ...cleanConfig, slot_map: check.slotMap } : cleanConfig;
        if (config) payload.config = config;
        // Reading the slots took time: the screen or the queue may have started a job in it.
        const changed = needConn(bridge) ?? busy();
        if (changed) return changed;
        const reply = await bridge.requestCommand(1020, payload, 15_000);
        if (reply.ok) return txt(`Started: ${args.filename}, ${check.summary}`);
        if (reply.errorCode !== undefined || reply.refused) {
          return err(`The printer refused to start ${args.filename}: ${reply.error}`);
        }
        // A timeout or a dropped connection: the printer may well have received it.
        return err(
          `Start sent for ${args.filename}, but not confirmed (${reply.error}). It may be printing: check print_progress before trying again.`,
        );
      } finally {
        startsInFlight.delete(bridge);
      }
    },
  );

  writeTool('pause_print', { description: 'Pause current print' }, async () => {
    const c = needConn(bridge);
    if (c) return c;
    sendCommand(1021, {});
    return txt('Paused');
  });

  writeTool('resume_print', { description: 'Resume paused print' }, async () => {
    const c = needConn(bridge);
    if (c) return c;
    sendCommand(1023, {});
    return txt('Resumed');
  });

  writeTool('stop_print', { description: 'Stop/cancel current print' }, async () => {
    const c = needConn(bridge);
    if (c) return c;
    sendCommand(1022, {});
    return txt('Stopped');
  });

  writeTool(
    'emergency_stop',
    { description: 'Emergency stop — immediately halts printer' },
    async () => {
      const c = needConn(bridge);
      if (c) return c;
      sendCommand(1007, {});
      return txt('EMERGENCY STOP sent');
    },
  );

  writeTool('auto_level', { description: 'Start auto bed leveling' }, async () => {
    const c = needConn(bridge);
    if (c) return c;
    const busy = refuseWhilePrinting('auto_level', 1032, {});
    if (busy) return busy;
    sendCommand(1032, {});
    return txt('Auto-leveling started');
  });

  writeTool('pid_calibrate', { description: 'Start PID auto-tune' }, async () => {
    const c = needConn(bridge);
    if (c) return c;
    const busy = refuseWhilePrinting('pid_calibrate', 1034, {});
    if (busy) return busy;
    sendCommand(1034, {});
    return txt('PID calibration started');
  });

  writeTool('vibration_calibrate', { description: 'Start resonance optimization' }, async () => {
    const c = needConn(bridge);
    if (c) return c;
    const busy = refuseWhilePrinting('vibration_calibrate', 1033, {});
    if (busy) return busy;
    sendCommand(1033, {});
    return txt('Vibration calibration started');
  });

  writeTool(
    'self_check',
    {
      description: 'Run combined self-test',
      inputSchema: {
        ringing: z.boolean().optional().describe('Include resonance test (default true)'),
        pid: z.boolean().optional().describe('Include PID test (default true)'),
        leveling: z.boolean().optional().describe('Include bed leveling (default true)'),
      },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      const p = {
        ringing_optimize: args.ringing ?? true,
        pid_check: args.pid ?? true,
        auto_bed_leveling: args.leveling ?? true,
      };
      const busy = refuseWhilePrinting('self_check', 1035, p);
      if (busy) return busy;
      sendCommand(1035, p);
      return txt('Self-check started');
    },
  );

  writeTool(
    'delete_file',
    {
      description: 'Delete a file from printer storage',
      inputSchema: {
        path: z.string().min(1).describe('File path (e.g. /model.gcode)'),
        source: z.enum(['local', 'u-disk']).optional().describe('Storage (default local)'),
      },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      // Method 1047 expects `file_path` as an array of paths (matching src/ui/files.ts).
      sendCommand(1047, { storage_media: args.source ?? 'local', file_path: [args.path] });
      return txt(`Deleted: ${args.path}`);
    },
  );

  writeTool('load_filament', { description: 'Feed/load filament into extruder' }, async () => {
    const c = needConn(bridge);
    if (c) return c;
    const busy = refuseWhilePrinting('load_filament', 1024, {});
    if (busy) return busy;
    sendCommand(1024, {});
    return txt('Loading filament');
  });

  writeTool(
    'unload_filament',
    { description: 'Retract/unload filament from extruder' },
    async () => {
      const c = needConn(bridge);
      if (c) return c;
      const busy = refuseWhilePrinting('unload_filament', 1025, {});
      if (busy) return busy;
      sendCommand(1025, {});
      return txt('Unloading filament');
    },
  );

  writeTool(
    'load_tray',
    {
      description: 'Load filament from a specific Canvas tray (method 2001)',
      inputSchema: {
        canvas_id: z.number().int().min(0).max(3).describe('Canvas unit id (0-3)'),
        tray_id: z.number().int().min(0).max(3).describe('Tray slot id (0-3)'),
      },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      const p = { canvas_id: args.canvas_id, tray_id: args.tray_id };
      const busy = refuseWhilePrinting('load_tray', 2001, p);
      if (busy) return busy;
      sendCommand(2001, p);
      return txt(`Loading Canvas ${args.canvas_id} tray ${args.tray_id}`);
    },
  );

  writeTool(
    'unload_tray',
    {
      description: 'Unload filament from a specific Canvas tray (method 2002)',
      inputSchema: {
        canvas_id: z.number().int().min(0).max(3).describe('Canvas unit id (0-3)'),
        tray_id: z.number().int().min(0).max(3).describe('Tray slot id (0-3)'),
      },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      const p = { canvas_id: args.canvas_id, tray_id: args.tray_id };
      const busy = refuseWhilePrinting('unload_tray', 2002, p);
      if (busy) return busy;
      sendCommand(2002, p);
      return txt(`Unloading Canvas ${args.canvas_id} tray ${args.tray_id}`);
    },
  );

  writeTool(
    'set_tray_filament',
    {
      description:
        'Configure filament metadata (material, color, temp range) for a Canvas tray (method 2003)',
      inputSchema: {
        canvas_id: z.number().int().min(0).max(3).describe('Canvas unit id (0-3)'),
        tray_id: z.number().int().min(0).max(3).describe('Tray slot id (0-3)'),
        brand: z.string().min(1).max(64).describe('Filament brand (e.g. Generic, Elegoo)'),
        filament_type: z
          .string()
          .min(1)
          .max(32)
          .describe('Material type (e.g. PLA, PETG, ABS, PA6-CF)'),
        filament_name: z.string().min(1).max(64).describe('Display name (e.g. PLA Basic)'),
        filament_code: z.string().max(32).optional().describe('Optional filament preset code'),
        filament_color: z
          .string()
          .regex(/^#?[0-9A-Fa-f]{6}$/, 'Expected 6-digit hex color like #FF0000')
          .describe('Hex color (#RRGGBB)'),
        filament_min_temp: z.number().int().min(150).max(350).describe('Min nozzle temp °C'),
        filament_max_temp: z.number().int().min(150).max(350).describe('Max nozzle temp °C'),
      },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      if (args.filament_min_temp > args.filament_max_temp) {
        return err('filament_min_temp must be <= filament_max_temp');
      }
      const color = `#${args.filament_color.replace(/^#/, '').toUpperCase()}`;
      const p = {
        canvas_id: args.canvas_id,
        tray_id: args.tray_id,
        brand: args.brand,
        filament_type: args.filament_type,
        filament_name: args.filament_name,
        filament_code: args.filament_code ?? '',
        filament_color: color,
        filament_min_temp: args.filament_min_temp,
        filament_max_temp: args.filament_max_temp,
      };
      sendCommand(2003, p);
      return txt(
        `Updated Canvas ${args.canvas_id} tray ${args.tray_id}: ${args.brand} ${args.filament_name} (${color})`,
      );
    },
  );

  writeTool(
    'set_auto_refill',
    {
      description: 'Enable/disable Canvas auto-refill',
      inputSchema: { enabled: z.boolean().describe('true=enable, false=disable') },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      sendCommand(2004, { auto_refill: args.enabled });
      return txt(`Auto-refill ${args.enabled ? 'enabled' : 'disabled'}`);
    },
  );

  // ── Print Queue tools (6 — all writeTool) ──────────────────

  writeTool(
    'queue_add',
    {
      description: 'Append a file to the print queue',
      inputSchema: {
        filename: z.string().min(1).describe('Filename to queue'),
        source: z.enum(['local', 'u-disk']).optional().describe('Storage (default local)'),
      },
    },
    async (args) => {
      if (!deps?.printQueue) return err('Print queue not available');
      const res = deps.printQueue.add(args.filename, args.source ?? 'local');
      return res.ok ? json(res.item) : err(res.message);
    },
  );

  writeTool(
    'queue_remove',
    {
      description: 'Remove a queued job by ID',
      inputSchema: { id: z.string().min(1).describe('Queued item ID') },
    },
    async (args) => {
      if (!deps?.printQueue) return err('Print queue not available');
      return deps.printQueue.remove(args.id)
        ? txt(`Removed queue item ${args.id}`)
        : err(`Queue item not found: ${args.id}`);
    },
  );

  writeTool(
    'queue_move',
    {
      description: 'Reorder a queued job to a 0-based index',
      inputSchema: {
        id: z.string().min(1).describe('Queued item ID'),
        index: z.number().int().min(0).describe('Target 0-based index'),
      },
    },
    async (args) => {
      if (!deps?.printQueue) return err('Print queue not available');
      return deps.printQueue.move(args.id, args.index)
        ? txt(`Moved queue item ${args.id} to index ${args.index}`)
        : err(`Could not move queue item ${args.id}`);
    },
  );

  writeTool('queue_clear', { description: 'Empty the waiting print queue' }, async () => {
    if (!deps?.printQueue) return err('Print queue not available');
    deps.printQueue.clear();
    return txt('Print queue cleared');
  });

  writeTool(
    'queue_resume',
    { description: 'Release a queue hold (never starts a print on its own)' },
    async () => {
      if (!deps?.printQueue) return err('Print queue not available');
      deps.printQueue.resume();
      return txt('Print queue hold released');
    },
  );

  writeTool(
    'queue_start_next',
    {
      description: 'Start the head job in the print queue (requires explicit bed_cleared=true)',
      inputSchema: {
        bed_cleared: z
          .literal(true)
          .describe('Must be true — confirms the build plate is physically clear'),
        id: z.string().min(1).optional().describe('Expected head item ID (stale check)'),
        config: startConfigSchema,
      },
    },
    async (args) => {
      if (!deps?.printQueue) return err('Print queue not available');
      const res = deps.printQueue.startNext({
        id: args.id,
        bedCleared: args.bed_cleared,
        config: args.config,
      });
      return res.ok ? json(res.item) : err(`Queue start refused (${res.code}): ${res.message}`);
    },
  );

  // ── Camera & Advanced tools ────────────────────────────────

  writeTool(
    'enable_video_stream',
    {
      description: 'Enable camera MJPEG stream via SDCP',
      inputSchema: {
        method: z.enum(['sdcp', 'mqtt']).optional().describe('Method: sdcp (default) or mqtt'),
      },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      if ((args.method ?? 'sdcp') === 'sdcp') {
        const result = await bridge.enableVideoStreamSDCP();
        return result.success
          ? txt(`Stream enabled${result.videoUrl ? ` — URL: ${result.videoUrl}` : ''}`)
          : err(`SDCP failed: ${result.error}`);
      }
      const id = bridge.enableVideoStreamMQTT();
      if (typeof id === 'number') bridge.markInternalRequest?.(id);
      return txt('MQTT 1054 Enable=1 sent — check log for response');
    },
  );

  // Always gated: it sends any method number, reads and writes alike.
  writeTool(
    'send_command',
    {
      description:
        'Send raw MQTT command (advanced; optional wait_ms to await printer api_response)',
      inputSchema: {
        method: z.number().int().positive().describe('CC2 method code (e.g. 1001, 1028)'),
        params: z.string().optional().describe('JSON object params string (default "{}")'),
        wait_ms: z
          .number()
          .int()
          .min(0)
          .max(15000)
          .optional()
          .describe('Optional ms to await api_response (0/omitted = fire-and-forget)'),
      },
    },
    async (args) => {
      const c = needConn(bridge);
      if (c) return c;
      let parsed: unknown;
      try {
        parsed = JSON.parse(args.params ?? '{}');
      } catch {
        return err('Invalid JSON');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return err('params must be a JSON object');
      }
      const p = parsed as Record<string, unknown>;
      const busy = refuseWhilePrinting('send_command', args.method, p);
      if (busy) return busy;
      if (args.wait_ms && args.wait_ms > 0 && typeof bridge.requestCommand === 'function') {
        const reply = await bridge.requestCommand(args.method, p, args.wait_ms);
        return reply.ok ? json(reply.result) : err(`Method ${args.method} failed: ${reply.error}`);
      }
      sendCommand(args.method, p);
      return txt(`Sent method=${args.method} params=${JSON.stringify(p)}`);
    },
  );

  log.info('MCP server configured (6 resources, 48 tools)');
  return mcp;
}

/** Manage per-session transports and handle /mcp requests */
const sessions = new Map<string, StreamableHTTPServerTransport>();

/**
 * `serviceApiKey` is read on every call (the caller passes `config.serviceApiKey`), and the
 * key is checked on every request — initialize, a reused session, GET and DELETE alike:
 *
 *   - a presented but wrong key → HTTP 401, here, before the transport sees the request;
 *   - the right key, or no key configured → `req.auth` carries `WRITE_SCOPE`, which the
 *     SDK passes to this request's tool calls as `extra.authInfo`;
 *   - no key presented → no scope: reads and tools/list work, `writeTool()`s refuse.
 *
 * `req.auth` holds a constant token, never the presented key.
 */
export async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  store: StateStore,
  bridge: MqttBridge,
  serviceApiKey: string,
  deps?: McpDeps,
): Promise<void> {
  if (!guardHttp(req, res, serviceApiKey, false)) return;
  const scopes = authorize(serviceApiKey, extractKey(req), true) === 'ok' ? [WRITE_SCOPE] : [];
  (req as IncomingMessage & { auth?: AuthInfo }).auth = {
    token: 'service-api-key',
    clientId: 'elegoo-web',
    scopes,
  };

  const sessionId = req.headers['mcp-session-id'] as string | undefined;

  if (req.method === 'GET' || req.method === 'DELETE') {
    // GET = SSE stream, DELETE = close session
    if (sessionId && sessions.has(sessionId)) {
      const transport = sessions.get(sessionId)!;
      await transport.handleRequest(req, res);
      if (req.method === 'DELETE') {
        sessions.delete(sessionId);
        log.info(`MCP session closed: ${sessionId}`);
      }
      return;
    }
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'No valid session. Send an initialize request first.' }));
    return;
  }

  // POST request
  if (req.method === 'POST') {
    // Check if there's an existing session
    if (sessionId && sessions.has(sessionId)) {
      const transport = sessions.get(sessionId)!;
      await transport.handleRequest(req, res);
      return;
    }

    // New session — create transport + server
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });

    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid) {
        sessions.delete(sid);
        log.info(`MCP session closed: ${sid}`);
      }
    };

    const mcp = createMcpServer(store, bridge, deps);
    await mcp.connect(transport);

    // Handle the current request (the initialize message)
    await transport.handleRequest(req, res);

    // Store session for future requests
    const newSessionId = transport.sessionId;
    if (newSessionId) {
      sessions.set(newSessionId, transport);
      log.info(`MCP session created: ${newSessionId}`);
    }
    return;
  }

  res.writeHead(405, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Method not allowed' }));
}
