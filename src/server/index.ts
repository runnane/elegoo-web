/**
 * Elegoo CC2 Service — single MQTT connection shared by all consumers.
 *
 * Architecture:
 *   Printer MQTT ←→ MqttBridge (singleton) ←→ StateStore
 *                                               ↓
 *                            ┌──────────────────┼──────────────────┐
 *                            WebSocket        REST/Camera      Telegram
 *                           (browsers)        (snapshots)       (bot)
 */

import { createServer } from 'http';
import { loadConfig, printerKey } from './config.js';
import { MqttBridge } from './mqtt-bridge.js';
import { StateStore } from './state-store.js';
import { WebSocketTransport } from './ws-transport.js';
import {
  createRestRouter,
  GCODE_CACHE_MAX,
  isGcodeCached,
  precacheGcodeAsync,
  resetCameraForPrinterSwitch,
  resolveGcodeLocation,
  restampGcodeCache,
} from './rest-api.js';
import { UpdateChecker, resolveRunningVersion } from './update-check.js';
import { recordListing } from './gcode-freshness.js';
import { GcodePrecacher, precacheListParams } from './gcode-precache.js';
import {
  locationRef,
  notePrintStartCommand,
  notePrintStarted,
  parseLocationRef,
} from './gcode-location.js';
import { handleMcpRequest } from './mcp-server.js';
import { createOctoPrintRouter } from './octoprint-compat.js';
import { createMoonrakerRouter } from './moonraker-compat.js';
import { MoonrakerServer } from './moonraker-server.js';
import { TelegramIntegration } from './telegram.js';
import { StatePersistence } from './state-persistence.js';
import { AIMonitor, type AIAlert } from './ai-monitor.js';
import { PrintReportCollector } from './print-report-collector.js';
import { getBuildInfo } from './build-info.js';
import { applyCors, corsHeaders } from './cors.js';
import { initLogger, getLogger } from './logger.js';
import { connectionPresetsPath, initDataPaths, printQueueFile } from './data-paths.js';
import { PrintQueue } from './print-queue.js';
import { printBusyRefusal } from './print-guard.js';
import { readCachedSn, writeCachedSn } from './sn-cache.js';
import {
  ConnectionPresets,
  handlePresetsRequest,
  type PresetsRouteDeps,
  type ResolvedPreset,
} from './connection-presets.js';
import { PrinterLocator } from './printer-locator.js';

const config = loadConfig();
initLogger(config.dataDir);
// Beside initLogger on purpose: both exist so DATA_DIR is honoured from one place, and
// keeping them adjacent is what stops the next path from drifting back to cwd (ELEG-70).
initDataPaths(config.dataDir);
const log = getLogger('Service');

// Read the deploy stamp here so it is in the startup banner and in the process cache
// before the first /api/health request arrives.
const build = getBuildInfo();

// --- MQTT Bridge (singleton connection to printer) ---
// A remembered SN turns "wait for the printer to say something" into "register now".
// Without it a restart can hang in broker_only indefinitely (ELEG-60).
//
// Which printer that is comes from the connection presets (ELEG-95): PRINTER_IP unless a
// saved preset was made active. Still one bridge — switching retargets it.
const presets = new ConnectionPresets(
  {
    ip: config.printerIp,
    password: config.printerPassword,
    sn: config.printerSn || readCachedSn(config.dataDir),
    cameraUrl: config.cameraUrl,
    onSnLearned: (sn) => writeCachedSn(config.dataDir, sn),
  },
  connectionPresetsPath(),
);
const envPrinterIp = config.printerIp;
/** Everything that reads the printer's address from `config` follows the active preset. */
function applyActivePrinter(p: ResolvedPreset): void {
  config.printerIp = p.ip;
  config.printerCacheKey = p.configuredIp;
  config.printerPassword = p.password;
  config.cameraUrl = presets.cameraUrlFor(p);
}
const activePrinter = presets.active();
applyActivePrinter(activePrinter);
const knownSn = activePrinter.sn;
const bridge = new MqttBridge(activePrinter.ip, activePrinter.password, knownSn, (sn) =>
  presets.rememberSn(activePrinter.id, sn),
);

log.info('🖨  Elegoo CC2 Service');
log.info(
  `Build:   ${build.describe ?? build.shortCommit ?? 'unstamped (not an installed deploy?)'}`,
);
log.info(
  `Printer: ${config.printerIp}${knownSn ? ` (SN ${knownSn}${config.printerSn ? ', from PRINTER_SN' : ', cached'})` : ' (SN not yet known)'}`,
);
log.info(`Service: http://${config.bindAddress}:${config.servicePort}`);
log.info(`Camera:  ${config.cameraEnabled ? config.cameraUrl : 'disabled'}`);
log.info(`Data:    ${config.dataDir}`);
if (config.telegramEnabled) {
  log.info(`Telegram: enabled (progress every ${config.progressInterval}%)`);
}
if (config.aiEnabled) {
  log.info(
    `AI:       enabled (VLM: ${config.aiVlmEnabled ? config.aiVlmModel : 'off'}, Local: ${config.aiLocalEnabled ? 'on' : 'off'})`,
  );
}
log.info(`Moonraker: http://${config.bindAddress}:${config.moonrakerPort}`);
// Whether writes are gated (ELEG-139). Never the key itself — not even a prefix.
if (config.serviceApiKey) {
  log.info(
    'Write auth: enabled — /api/* writes, /ws commands and /mcp control tools need SERVICE_API_KEY',
  );
} else {
  log.warn(
    '⚠  SERVICE_API_KEY is not set — every /api/* write, /ws command and /mcp control tool is OPEN to anyone who can reach ' +
      'this port (uploads, the print queue, printer commands). Set a key of 32+ characters ' +
      'to require it (see README).',
  );
}

// --- State Store (shared state for all consumers) ---
const store = new StateStore(bridge, config.progressInterval);
// The active print's 1046 asks the storage the file is on (ELEG-224).
store.resolveActiveLocation = (name) => resolveGcodeLocation(name, config);

// --- Print guard backstop (ELEG-176) — every surface checks first; this catches any that forget ---
bridge.setCommandGuard((method, params) => printBusyRefusal(method, params, store.status));

// --- Print Queue (ELEG-35) — holds the list; every start is a human's explicit request ---
const printQueue = new PrintQueue(store, bridge, printQueueFile());

// --- Gcode precache (ELEG-201) — fill the cache while idle; the printer will not serve
// /download mid-print (ELEG-136). Reads only: 1044 listings and downloads, one at a time.
// Files are location refs (ELEG-206): local root, local subfolders and the USB drive.
const precacher = new GcodePrecacher({
  status: () => store.status,
  isCached: (ref) => {
    const loc = parseLocationRef(ref);
    return isGcodeCached(loc.path, config, loc.storage);
  },
  // The only feed of the cache's freshness check (ELEG-207): attributed listings alone.
  onListing: (files, storage, dir) => recordListing(printerKey(config), files, storage, dir),
  download: (ref) => {
    const loc = parseLocationRef(ref);
    return precacheGcodeAsync(loc.path, config, loc.storage, 'background');
  },
  requestList: (storage, dir) => bridge.sendCommand(1044, precacheListParams(storage, dir)),
  restamp: (oldestFirst) => restampGcodeCache(oldestFirst.map(parseLocationRef), config),
  max: GCODE_CACHE_MAX,
  log: getLogger('Precache'),
});
store.on('raw', (entry: { direction: string; data: unknown }) => {
  if (entry.direction !== 'sent') return;
  precacher.onSent(entry.data);
  // Which storage a print was started from, for the preview (ELEG-206).
  notePrintStartCommand(printerKey(config), entry.data);
});
store.on('response', (method: number, data: unknown) => {
  void precacher.onResponse(method, data);
  if (method === 1002) precacher.onStatus();
});
store.on('status', () => precacher.onStatus());
store.on('print_event', (event: { type: string; filename?: string }) => {
  if (event.type === 'connected') precacher.onConnected();
  // The print-start precache stays as a fallback, skipped when the printer is printing.
  // The status names the file but not its storage, so that is resolved (ELEG-206).
  if (event.type === 'print_started' && event.filename && event.filename !== 'unknown') {
    notePrintStarted(printerKey(config), event.filename);
    void resolveGcodeLocation(event.filename, config).then((loc) =>
      precacher.requestOnPrintStart(locationRef(loc)),
    );
  }
});

// --- State Persistence ---
const persistence = new StatePersistence(store, config.dataDir, {
  current: () => presets.active().configuredIp,
  legacy: envPrinterIp,
});

// --- Telegram Bot (optional) ---
let telegram: TelegramIntegration | null = null;
if (config.telegramEnabled) {
  telegram = new TelegramIntegration(store, bridge, config);
}

// --- AI Monitor (optional, created early so REST API can reference it) ---
let aiMonitor: AIMonitor | null = null;
if (config.aiEnabled) {
  aiMonitor = new AIMonitor(store, config);
}

// --- Print Report Collector ---
const reportCollector = new PrintReportCollector(store, config);

// --- Connection presets over REST (ELEG-95) — deliberately not /mcp or the compat layers ---
const presetsDeps: PresetsRouteDeps = {
  presets,
  bridge,
  store,
  writable: config.connectionPresetsApi,
  afterSwitch: (p) => {
    applyActivePrinter(p);
    resetCameraForPrinterSwitch(config);
    precacher.reset();
    // The queue's items, active job and hold all describe the printer that was active
    // when they were made — none of that carries over to the new one (ELEG-107).
    printQueue.resetForPrinterSwitch();
    void persistence.saveNow();
  },
};

// Follow the printer when DHCP moves it. Same printer, so its state and queue are kept.
const locator = new PrinterLocator({
  bridge,
  onMoved: (ip) => {
    presets.rememberIp(presets.active().id, ip);
    const p = presets.active();
    applyActivePrinter(p);
    bridge.retarget({
      ip,
      password: p.password,
      sn: bridge.serialNumber,
      onSnLearned: (sn) => presets.rememberSn(p.id, sn),
    });
    resetCameraForPrinterSwitch(config);
  },
});
if (config.printerAutoLocate) locator.start();

// The one update checker (ELEG-216). Zero outbound requests unless UPDATE_CHECK_ENABLED=true.
const { comparedVersion, versionLabel } = resolveRunningVersion();
const updateChecker = new UpdateChecker({
  enabled: config.updateCheckEnabled,
  repo: config.updateCheckRepo,
  intervalHours: config.updateCheckIntervalHours,
  comparedVersion,
  versionLabel,
});

// --- HTTP Server ---
const restHandler = createRestRouter(
  store,
  config,
  aiMonitor,
  reportCollector,
  bridge,
  (req, res) => handlePresetsRequest(req, res, presetsDeps),
  printQueue,
  updateChecker,
);
const octoPrintHandler = createOctoPrintRouter(store, bridge, config);
const moonrakerHandler = createMoonrakerRouter(store, bridge, config);
const moonrakerServer = new MoonrakerServer(store, bridge, config);
const httpServer = createServer((req, res) => {
  const url = req.url || '';
  if (url === '/mcp' || url.startsWith('/mcp?')) {
    // CORS for MCP endpoint — same-origin unless CORS_ALLOWED_ORIGINS says otherwise
    applyCors(
      res,
      corsHeaders(
        config.corsPolicy,
        req.headers.origin,
        'GET, POST, DELETE, OPTIONS',
        'Content-Type, Authorization, X-Api-Key, mcp-session-id',
        'mcp-session-id',
      ),
    );
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    handleMcpRequest(req, res, store, bridge, config.serviceApiKey, {
      config,
      aiMonitor,
      reportCollector,
      printQueue,
    }).catch((err) => {
      log.error('MCP request error:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal server error' }));
      }
    });
    return;
  }

  // OctoPrint compatibility API
  if (url === '/octoprint' || url.startsWith('/octoprint/') || url.startsWith('/octoprint?')) {
    applyCors(
      res,
      corsHeaders(
        config.corsPolicy,
        req.headers.origin,
        'GET, POST, OPTIONS',
        'Content-Type, X-Api-Key, Authorization',
      ),
    );
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (octoPrintHandler(req, res)) return;
  }

  // Moonraker compatibility API
  if (url === '/moonraker' || url.startsWith('/moonraker/') || url.startsWith('/moonraker?')) {
    applyCors(
      res,
      corsHeaders(
        config.corsPolicy,
        req.headers.origin,
        'GET, POST, DELETE, OPTIONS',
        'Content-Type, Authorization, X-Api-Key',
      ),
    );
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (moonrakerHandler(req, res)) return;
  }

  restHandler(req, res);
});

// --- WebSocket Transport (for browser clients) ---
const wsTransport = new WebSocketTransport(httpServer, store, bridge, config);

// Provide service references for status panel
wsTransport.setServices({ telegram, aiMonitor });

// Replies to requests the service itself made must not reach browsers:
// - the precacher's own 1044 listings (ELEG-204) would replace a Files view;
// - MCP-originated requests (`bridge.isInternalRequest`) belong to the MCP caller, not `/ws`.
// An id only counts as ours when the reply arrived on our own client's topic: another client's
// reply (vendor app, Home Assistant) with a colliding id is not ours to hide (ELEG-249).
wsTransport.setInternalResponseFilter(
  (method, data, ownClient) =>
    ownClient &&
    ((Number(method) === 1044 && precacher.owns(data?.id)) || bridge.isInternalRequest(data?.id)),
);

// Push print queue changes to browsers rather than having the card poll.
printQueue.on('change', (queue: unknown) => {
  wsTransport.broadcast({ type: 'print_queue', queue });
});

// Forward AI events to WS clients
if (aiMonitor) {
  aiMonitor.on('analysis', (analysis: Record<string, unknown>) => {
    wsTransport.broadcast({ type: 'ai_analysis', ...analysis });
  });

  aiMonitor.on('alert', (alert: AIAlert) => {
    wsTransport.broadcast({ type: 'ai_alert', ...alert });
    // Also send to Telegram
    if (telegram) {
      telegram.sendAIAlert(alert);
    }
  });

  // The monitor emits `degraded` once per episode (on the transition), and only runs
  // during a print, so this is one notice per episode during a print (ELEG-168).
  // A flapping camera starts a new episode each time it recovers, so the same alert
  // cooldown as AI alerts also bounds this notice.
  let lastDegradedNotice = 0;
  aiMonitor.on('degraded', (health: { reason: string | null; since: number | null }) => {
    const now = Date.now();
    if (!telegram || now - lastDegradedNotice < config.aiAlertCooldownSec * 1000) return;
    lastDegradedNotice = now;
    void telegram.sendAIDegraded(health);
  });

  aiMonitor.on(
    'ai_chart_data',
    (data: { t: number; motion: number; scores: Record<string, number> }) => {
      store.pushAIChartData(data);
    },
  );
}

// --- Startup ---
async function start(): Promise<void> {
  // Restore persisted state before connecting
  await persistence.load();
  persistence.start();

  // Restore the print queue. Loading never starts a job.
  printQueue.load();

  // Initialize report collector
  await reportCollector.init();

  // Start MQTT connection
  bridge.connect();

  // Start HTTP + WebSocket server
  httpServer.listen(config.servicePort, config.bindAddress, () => {
    log.info(`Listening on :${config.servicePort}`);
  });

  // Start dedicated Moonraker compat server
  moonrakerServer.start();

  // Start Telegram bot if configured
  if (telegram) {
    await telegram.start();
  }

  // Start AI monitor if configured
  if (aiMonitor) {
    await aiMonitor.start();
  }
}

// Graceful shutdown
function shutdown(): void {
  log.info('Shutting down...');
  aiMonitor?.stop();
  locator.stop();
  persistence.stop();
  moonrakerServer.stop();
  wsTransport.close();
  telegram?.stop();
  bridge.disconnect();
  httpServer.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

start().catch((err) => {
  log.error('Fatal:', err);
  process.exit(1);
});
