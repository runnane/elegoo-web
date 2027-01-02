/**
 * Singleton MQTT bridge — single connection to the CC2 printer.
 * Emits raw events for consumers (state store, WebSocket, etc.)
 */

import mqtt from 'mqtt';
import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { getLogger } from './logger.js';
import { redactSecretPayload } from './secret-payload.js';
import { classifyCommandOutcome, ERROR_CODE_NAMES, type MqttPhase, mqttPhase } from '../types.js';

const log = getLogger('MQTT');

/** Client-facing SDCP video-stream errors: fixed text, never an exception's (ELEG-238). */
export const SDCP_ERROR_CREATE = 'Could not open the SDCP WebSocket (see the service log)';
export const SDCP_ERROR_CONNECT = 'SDCP connection failed (see the service log)';

export interface MqttBridgeEvents {
  connected: [sn: string];
  disconnected: [];
  /** A method response from api_response topic */
  response: [method: number, data: Record<string, unknown>, ownClient: boolean];
  /** A delta status update from api_status topic */
  status: [data: Record<string, unknown>];
  /** Raw MQTT message (for logging) */
  raw: [direction: 'sent' | 'received', topic: string, data: unknown];
}

/** How the bridge opens its client. Injectable so a test can count connections. */
export type MqttConnectFn = (url: string, opts: mqtt.IClientOptions) => mqtt.MqttClient;

/**
 * Decides whether a command may be published: `null` to send it, or the reason it is
 * dropped. See `MqttBridge.setCommandGuard`.
 */
export type CommandGuard = (method: number, params: Record<string, unknown>) => string | null;

/** Outcome of a request-reply MQTT command (`MqttBridge.requestCommand`). */
export type CommandReply =
  | { ok: true; data: Record<string, unknown>; result: Record<string, unknown> }
  | { ok: false; error: string; errorCode?: number; refused?: boolean; timedOut?: boolean };

interface PendingRequest {
  id: number;
  method: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (reply: CommandReply) => void;
}

/** A printer to (re)connect to — see `MqttBridge.retarget`. */
export interface BridgeTarget {
  ip: string;
  password: string;
  sn: string;
  onSnLearned?: (sn: string) => void;
}

export class MqttBridge extends EventEmitter {
  private client: mqtt.MqttClient | null = null;
  private clientId: string;
  private requestId: string;
  private sn = '';
  private commandId = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private registerTimer: ReturnType<typeof setInterval> | null = null;
  private slowRegisterTimer: ReturnType<typeof setInterval> | null = null;
  private _connected = false;
  private _brokerConnected = false;
  private _lastMessageAt: number | null = null;
  private _registerAttempts = 0;
  private _rejected = false;
  private heartbeatMissed = 0;
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  /** The delayed connect() scheduled by a heartbeat-forced reconnect. */
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sawPrinterMessage = false;
  /** Foreign register_response topics on our SN already logged (ELEG-247); never reset. */
  private readonly ignoredRegisterTopics = new Set<string>();
  private commandGuard: CommandGuard | null = null;
  private pendingRequests = new Map<number, PendingRequest>();
  /**
   * Ids of commands sent for internal consumers (`requestCommand` and MCP tools), kept after
   * the reply so `/ws` can keep those replies away from browsers via `isInternalRequest`.
   */
  private readonly internalRequestIds: number[] = [];
  private static readonly MAX_INTERNAL_REQUEST_IDS = 256;

  /**
   * How long to wait after the broker connects before saying out loud that the printer
   * has not spoken. Long enough not to fire during a normal startup handshake, short
   * enough to beat a human reaching for the journal.
   */
  private static readonly SILENCE_WARN_MS = 30_000;

  /**
   * @param initialSn Serial number already known from config or the cache. When set,
   *   registration starts on the first broker connect instead of waiting to overhear a
   *   message the printer will not send while nothing is registered (ELEG-60).
   * @param onSnLearned Called when an SN is discovered, so the caller can remember it.
   * @param connectFn Opens the MQTT client; only a test passes anything else.
   */
  constructor(
    private printerIp: string,
    private password: string,
    initialSn = '',
    private onSnLearned?: (sn: string) => void,
    private connectFn: MqttConnectFn = (url, opts) => mqtt.connect(url, opts),
  ) {
    super();
    this.clientId = this.generateId(10);
    this.requestId = this.generateId(26);
    this.sn = initialSn;
  }

  private generateId(len: number): string {
    const chars = '0123456789abcdef';
    return Array.from({ length: len }, () => chars[Math.floor(Math.random() * 16)]).join('');
  }

  get isConnected(): boolean {
    return this._connected;
  }
  get brokerConnected(): boolean {
    return this._brokerConnected;
  }
  get registerAttempts(): number {
    return this._registerAttempts;
  }
  /** True once the printer has answered `register_response` with `code: 3`. */
  get registrationRejected(): boolean {
    return this._rejected;
  }
  /**
   * The five-state phase, which is what a human should be shown. `isConnected` and
   * `brokerConnected` are kept because the coarse `broker_only` contract on `/api/health`
   * and `/ws` still reports them — see ELEG-59.
   */
  get phase(): MqttPhase {
    return mqttPhase({
      brokerConnected: this._brokerConnected,
      registered: this._connected,
      snKnown: this.sn !== '',
      rejected: this._rejected,
    });
  }
  get serialNumber(): string {
    return this.sn;
  }
  get ip(): string {
    return this.printerIp;
  }
  /** When the current printer last sent anything (epoch ms); `null` if it never has. */
  get lastMessageAt(): number | null {
    return this._lastMessageAt;
  }

  connect(): void {
    const url = `mqtt://${this.printerIp}:1883`;
    log.info(`Connecting to ${url}...`);

    this.client = this.connectFn(url, {
      clientId: this.clientId,
      username: 'elegoo',
      password: this.password,
      keepalive: 60,
      clean: true,
      reconnectPeriod: 5000,
      protocolVersion: 4,
    });

    this.client.on('connect', () => {
      log.info('Connected, discovering printer...');
      this._brokerConnected = true;
      // Subscribe broadly for SN discovery — printer may not publish
      // api_status until a client registers, so catch any elegoo topic
      // Still subscribed broadly even when the SN is known: it is the fallback if the
      // remembered SN is stale because the printer was swapped.
      this.client!.subscribe('elegoo/#', { qos: 1 });
      if (this.sn) {
        log.info(`Registering with known SN ${this.sn}...`);
        this.register();
      } else {
        log.info('No known SN — waiting for the printer to publish. This can hang if the');
        log.info('printer is idle and nothing is registered; set PRINTER_SN to skip it.');
      }
      this.startSilenceWatch();
    });

    this.client.on('message', (topic: string, payload: Buffer) => {
      this.handleMessage(topic, payload);
    });

    this.client.on('error', (err) => {
      log.error(`Error: ${err.message}`);
    });

    this.client.on('close', () => {
      // `close` fires on every FAILED RECONNECT ATTEMPT, not just on a real drop —
      // mqtt.js retries every `reconnectPeriod` (5s) and each cycle lands here. Emitting
      // unconditionally turned that into one `disconnected` event every ~5 seconds for as
      // long as the printer was off, and Telegram sends one urgent message per event:
      // ~780/hour. Measured at 7 events in 32s against a port that refuses (ELEG-74).
      //
      // So announce the TRANSITION, not the attempt. Captured before the flags below are
      // reset, because they are what "was it up?" means.
      //
      // Fixed here rather than in telegram.ts on purpose: the same storm reaches the
      // WebSocket broadcast and the event log, so one guard covers every consumer. The UI
      // loses nothing — ws-transport rebroadcasts service_status on its own 5s timer.
      const wasUp = this._connected || this._brokerConnected;
      this._connected = false;
      this._brokerConnected = false;
      this._registerAttempts = 0;
      // Cleared with the connection: a refusal describes one session's client count, and
      // carrying it across a reconnect would report `rejected` for a printer that has
      // since freed a slot.
      this._rejected = false;
      this.sawPrinterMessage = false;
      this.stopHeartbeat();
      this.stopRegisterRetry();
      this.stopSlowRegisterRetry();
      this.stopSilenceWatch();
      // Never connected in the first place? Then there is no disconnection to report —
      // which is also the case when the printer is simply off when the service starts.
      if (wasUp) {
        this.failPendingRequests('Printer connection closed');
        this.emit('disconnected');
      }
    });
  }

  private handleMessage(topic: string, payload: Buffer): void {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(payload.toString());
    } catch {
      return;
    }

    // `elegoo/#` also delivers what clients send, our own registrations included.
    if (/\/(api_status|api_response|register_response)$/.test(topic)) {
      this._lastMessageAt = Date.now();
    }
    this.emit('raw', 'received', topic, data);

    // Only a response on our own client topic proves our session is alive.
    // endsWith('/api_response') is not enough: `elegoo/#` stays subscribed when
    // the SN is already known, so other clients' responses arrive here too.
    if (topic.endsWith(`/${this.clientId}/api_response`)) this.heartbeatMissed = 0;
    // ...and proves the printer is not the silent one, which is what separates
    // `awaiting_sn` from a genuine registration problem (ELEG-59).
    this.sawPrinterMessage = true;

    // Discover SN from any elegoo/<sn>/... topic
    if (!this.sn && topic.startsWith('elegoo/')) {
      const parts = topic.split('/');
      if (parts.length >= 3 && parts[1].length > 0) {
        this.sn = parts[1];
        log.info(`Discovered printer SN: ${this.sn}`);
        this.onSnLearned?.(this.sn);
        this.client!.unsubscribe('elegoo/#');
        this.register();
      }
    }

    if (topic.includes('/register_response')) {
      // Only the reply to OUR registration counts. `elegoo/#` stays subscribed when the
      // SN is known, so every other client's register_response arrives here too (the
      // vendor app, Home Assistant, a second instance). Taken as ours, a foreign success
      // re-ran init and emitted `connected` again (another Telegram "Printer connected"),
      // and a foreign `code: 3` marked us rejected (ELEG-189, from PR #158).
      if (topic !== `elegoo/${this.sn}/${this.requestId}/register_response`) {
        // Ignored, but not silently when it is on our own SN: a firmware that answers on
        // another topic would otherwise leave only "Retrying registration..." in the
        // journal (ELEG-247). Once per distinct topic, so a foreign client re-registering
        // every few seconds does not flood the log. Topic, error and code only.
        if (
          this.sn &&
          topic.startsWith(`elegoo/${this.sn}/`) &&
          !this.ignoredRegisterTopics.has(topic)
        ) {
          this.ignoredRegisterTopics.add(topic);
          log.info(
            `Ignoring register_response on another client's topic ${topic} (error=${String(data.error)}, code=${String(data.code)})`,
          );
        }
        return;
      }
      if (data.error === 'ok') {
        // A repeated success for a session already up is not a new connection.
        if (this._connected) return;
        log.info('Registered successfully');
        this._connected = true;
        this._registerAttempts = 0;
        this._rejected = false;
        this.stopRegisterRetry();
        this.stopSlowRegisterRetry();
        this.stopSilenceWatch();
        this.subscribeAll();
        this.startHeartbeat();
        // Request initial data
        this.sendCommand(1001, {}); // GET_ATTRIBUTES
        this.sendCommand(1002, {}); // GET_STATUS
        this.sendCommand(2005, {}); // GET_CANVAS_STATUS
        // No connect-time file listing (ELEG-222). It used to ask 1044 for storage 'udisk'
        // with dir ''. Measured 2026-11-29 on an idle printer with no USB drive inserted,
        // one read each over the service's own connection: 'udisk'/'' answered
        // error_code 0 with no file_list at all (the spelling is not recognised as the USB
        // drive, and StateStore ignores a reply without a file_list, so it changed
        // nothing); 'u-disk'/'/' answered error_code 1017 (the real spelling, no drive);
        // 'local'/'/' answered with the full local listing. So the call was a no-op that
        // still put an empty reply on every browser's wire. Switching it to 'u-disk'/'/'
        // would be worse: with a drive it would replace StateStore.files with the drive's
        // files, and without one broadcast an error. Listings are asked for by whoever
        // needs one: the Files view when opened, and the precache on idle (ELEG-204/206).
        this.emit('connected', this.sn);
      } else if ((data.code as number) === 3) {
        log.warn('Registration rejected: too many clients (max 2). Will retry every 30s...');
        this._rejected = true;
        this.stopRegisterRetry();
        this.startSlowRegisterRetry();
      }
    } else if (topic.includes('/api_response')) {
      const method = data.method as number;
      // Only replies on OUR client topic can resolve our pending requests: `elegoo/#` stays
      // subscribed when the SN is known, so other clients' api_response frames arrive here too.
      const ownClient = !!this.sn && topic === `elegoo/${this.sn}/${this.clientId}/api_response`;
      if (ownClient) {
        this.resolvePendingRequest(data);
      }
      // `ownClient` lets `/ws` tell a reply to OUR request from another client's reply whose id
      // happens to collide with one of ours (ELEG-249).
      this.emit('response', method, data, ownClient);
    } else if (topic.includes('/api_status')) {
      this.emit('status', data);
    }
  }

  private register(): void {
    if (!this.client || !this.sn) return;
    this.client.subscribe(`elegoo/${this.sn}/${this.requestId}/register_response`, { qos: 1 });
    this.sendRegister();
    // Retry registration every 5 seconds until successful
    this.stopRegisterRetry();
    this.registerTimer = setInterval(() => {
      if (this._connected) {
        this.stopRegisterRetry();
        return;
      }
      log.info('Retrying registration...');
      this._registerAttempts++;
      this.sendRegister();
    }, 5000);
  }

  private sendRegister(): void {
    if (!this.client || !this.sn) return;
    this.client.publish(
      `elegoo/${this.sn}/api_register`,
      JSON.stringify({ client_id: this.clientId, request_id: this.requestId }),
    );
  }

  private stopRegisterRetry(): void {
    if (this.registerTimer) {
      clearInterval(this.registerTimer);
      this.registerTimer = null;
    }
  }

  /**
   * Say out loud that the printer has not spoken (ELEG-59).
   *
   * The failure this exists for produces **no log line at all**: the broker accepts the
   * connection, `elegoo/#` is subscribed, and then nothing ever arrives — so the most
   * informative thing in the journal is the absence of a line, which is indistinguishable
   * from "still trying". One timer turns that silence into a sentence.
   */
  private startSilenceWatch(): void {
    this.stopSilenceWatch();
    this.silenceTimer = setTimeout(() => {
      if (this._connected || this.sawPrinterMessage) return;
      const secs = Math.round(MqttBridge.SILENCE_WARN_MS / 1000);
      log.warn(
        `Broker connected but the printer has been silent for ${secs}s — no message on ` +
          'elegoo/# has arrived.',
      );
      if (!this.sn) {
        log.warn(
          "No SN discovered, so registration has NOT been attempted. The printer's " +
            'control application is probably not running; a power cycle usually fixes it. ' +
            'Set PRINTER_SN to register without waiting to overhear the printer.',
        );
      } else {
        log.warn(
          `Registering with SN ${this.sn} (${this._registerAttempts} attempts) but the ` +
            'printer is not answering.',
        );
      }
    }, MqttBridge.SILENCE_WARN_MS);
    // Never hold the process open just to complain about silence.
    this.silenceTimer.unref?.();
  }

  private stopSilenceWatch(): void {
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
  }

  /** Slow retry for when registration is rejected (code 3 — too many clients) */
  private startSlowRegisterRetry(): void {
    this.stopSlowRegisterRetry();
    this.slowRegisterTimer = setInterval(() => {
      if (this._connected) {
        this.stopSlowRegisterRetry();
        return;
      }
      log.info('Retrying registration (slow)...');
      this._registerAttempts++;
      this.sendRegister();
    }, 30_000);
  }

  private stopSlowRegisterRetry(): void {
    if (this.slowRegisterTimer) {
      clearInterval(this.slowRegisterTimer);
      this.slowRegisterTimer = null;
    }
  }

  private subscribeAll(): void {
    if (!this.client || !this.sn) return;
    this.client.subscribe(`elegoo/${this.sn}/api_status`, { qos: 1 });
    this.client.subscribe(`elegoo/${this.sn}/${this.clientId}/api_response`, { qos: 1 });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatMissed = 0;
    this.heartbeatTimer = setInterval(() => {
      if (this.client && this.sn) {
        this.heartbeatMissed++;
        if (this.heartbeatMissed >= 2) {
          log.warn('Heartbeat timeout (2 missed) — forcing reconnect...');
          this.stopHeartbeat();
          this._connected = false;
          // Reconnect: destroy the dead client and create a fresh one
          this.reconnect();
          return;
        }
        this.client.publish(
          `elegoo/${this.sn}/${this.clientId}/api_request`,
          JSON.stringify({ type: 'PING' }),
        );
      }
    }, 30_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Install the last-line check every `sendCommand` passes through (ELEG-176). `index.ts`
   * wires the print guard here. It is a **backstop**: each surface consults the same
   * policy itself before sending, so it can answer its caller truthfully; this only catches
   * a surface that forgot to. A dropped command is logged and never published.
   */
  setCommandGuard(guard: CommandGuard | null): void {
    this.commandGuard = guard;
  }

  /**
   * Publish one request. Returns the id it was sent under — the id the printer's reply
   * echoes — or null when nothing was sent (refused, or not connected). The precache uses it
   * to know its own listings from a browser's with the same params (ELEG-204, ELEG-206).
   */
  sendCommand(method: number, params: Record<string, unknown>): number | null {
    const refusal = this.commandGuard?.(method, params) ?? null;
    if (refusal !== null) {
      log.warn(`Dropped method ${method} at the bridge: ${refusal}`);
      return null;
    }
    if (!this.client || !this.sn) return null;
    this.commandId++;
    const id = this.commandId;
    const topic = `elegoo/${this.sn}/${this.clientId}/api_request`;
    const msg = { id, method, params };
    this.client.publish(topic, JSON.stringify(msg));
    this.emit('raw', 'sent', topic, msg);
    return id;
  }

  /**
   * Mark a command `id` returned by `sendCommand` as belonging to an internal caller (such as
   * an MCP tool), so `WebSocketTransport`'s internal-response filter keeps its reply away from
   * `/ws` browsers. `requestCommand` calls this automatically.
   */
  markInternalRequest(id: number | null): void {
    if (typeof id !== 'number') return;
    this.internalRequestIds.push(id);
    if (this.internalRequestIds.length > MqttBridge.MAX_INTERNAL_REQUEST_IDS) {
      this.internalRequestIds.shift();
    }
  }

  /**
   * True when `id` belongs to a request marked internal (either sent through `requestCommand`
   * or recorded via `markInternalRequest`). Survives the reply so `/ws` listeners running after
   * `resolvePendingRequest` still see it.
   */
  isInternalRequest(id: unknown): boolean {
    return typeof id === 'number' && this.internalRequestIds.includes(id);
  }

  /**
   * Publish an MQTT command and wait for its matching `api_response` on our own client topic
   * (`elegoo/<sn>/<clientId>/api_response`), correlated strictly by `id`. Surfaces non-zero
   * `result.error_code` via `ERROR_CODE_NAMES` instead of pretending a rejected command
   * succeeded.
   */
  requestCommand(
    method: number,
    params: Record<string, unknown>,
    timeoutMs = 5000,
  ): Promise<CommandReply> {
    const refusal = this.commandGuard?.(method, params) ?? null;
    if (refusal !== null) {
      log.warn(`Dropped method ${method} at the bridge: ${refusal}`);
      return Promise.resolve({ ok: false, error: refusal, refused: true });
    }
    if (!this.client || !this.sn) {
      return Promise.resolve({ ok: false, error: 'Printer not connected' });
    }
    const id = this.sendCommand(method, params);
    if (id === null) {
      return Promise.resolve({ ok: false, error: 'Printer not connected' });
    }
    this.markInternalRequest(id);
    const clampedMs = Math.max(250, Math.min(30_000, Math.round(timeoutMs)));
    return new Promise<CommandReply>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        resolve({
          ok: false,
          error: `Timed out after ${clampedMs}ms waiting for method ${method} response`,
          timedOut: true,
        });
      }, clampedMs);
      timer.unref?.();
      this.pendingRequests.set(id, { id, method, timer, resolve });
    });
  }

  private resolvePendingRequest(data: Record<string, unknown>): void {
    if (this.pendingRequests.size === 0) return;
    if (typeof data.id !== 'number') return;
    const entry = this.pendingRequests.get(data.id);
    if (!entry) return;
    this.pendingRequests.delete(entry.id);
    clearTimeout(entry.timer);

    const rawResult =
      data.result && typeof data.result === 'object' && !Array.isArray(data.result)
        ? (data.result as Record<string, unknown>)
        : {};
    const code =
      typeof rawResult.error_code === 'number'
        ? rawResult.error_code
        : typeof data.error_code === 'number'
          ? data.error_code
          : 0;
    const outcome = classifyCommandOutcome(code);
    if (outcome !== 'ok') {
      const label = ERROR_CODE_NAMES[code] ?? `Error ${code}`;
      entry.resolve({ ok: false, errorCode: code, error: `${label} (code ${code})` });
      return;
    }
    // This reply goes to the caller without passing `StateStore`, so the printer's auth token
    // is redacted here too (ELEG-248). The raw payload still reaches `StateStore` untouched.
    entry.resolve({
      ok: true,
      data: redactSecretPayload(entry.method, data),
      result: redactSecretPayload(entry.method, { result: rawResult }).result,
    });
  }

  private failPendingRequests(reason: string): void {
    for (const entry of this.pendingRequests.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: reason });
    }
    this.pendingRequests.clear();
  }

  /** Force a reconnect by tearing down the old client and calling connect() again */
  private reconnect(): void {
    this.discardClient();
    this.stopSlowRegisterRetry();
    this._brokerConnected = false;
    log.info('Reconnecting in 5s...');
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 5000);
  }

  /**
   * End the current client for good.
   *
   * Its listeners are removed so nothing it still emits can touch state that by then
   * describes another connection — but mqtt.js can still emit `error` after `end()`: a
   * client ended while CONNECTING keeps its connack timer and fires `connack timeout`
   * about 30s later. An EventEmitter with no `error` listener throws, and that took the
   * whole service down at the receiver while verifying ELEG-95 (switch, then switch again
   * inside 30s). So a no-op `error` listener stays on the discarded client.
   */
  private discardClient(): void {
    this.failPendingRequests('Printer connection closed');
    const client = this.client;
    if (!client) return;
    this.client = null;
    client.removeAllListeners();
    client.on('error', () => {});
    client.end(true);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /**
   * Point the one connection at a different printer (ELEG-95).
   *
   * **Tears down the client to the current printer before it creates the one to the
   * next**, so there is never a moment with two clients alive — AGENTS.md's one-connection
   * rule, which is about not fighting over a printer's small broker. The old client's
   * listeners are removed before it is ended so a late `close` from printer A cannot reset
   * flags that by then describe printer B, and a pending heartbeat reconnect is cancelled
   * so it cannot resurrect a second client after the switch.
   *
   * Emits `disconnected` if the old connection was up, exactly as a real drop would.
   */
  retarget(target: BridgeTarget): void {
    const wasUp = this._connected || this._brokerConnected;

    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.stopRegisterRetry();
    this.stopSlowRegisterRetry();
    this.stopSilenceWatch();
    this.discardClient();
    this.internalRequestIds.length = 0;
    this._connected = false;
    this._brokerConnected = false;
    this._registerAttempts = 0;
    this._rejected = false;
    this.heartbeatMissed = 0;
    this.sawPrinterMessage = false;
    if (wasUp) this.emit('disconnected');

    if (target.sn !== this.sn) this._lastMessageAt = null;
    this.printerIp = target.ip;
    this.password = target.password;
    this.sn = target.sn;
    this.onSnLearned = target.onSnLearned;
    // A fresh identity per printer: request/response topics embed these ids.
    this.clientId = this.generateId(10);
    this.requestId = this.generateId(26);

    this.connect();
  }

  /**
   * Option 1a: Send CmdVideoStreamControl via SDCP WebSocket (port 3030).
   * This is what the official Elegoo app does on every connect.
   * Returns a promise that resolves with the result.
   *
   * `error` goes to an HTTP client verbatim, so it is always one of the fixed strings
   * below. The underlying exception text (which can name the printer's address and
   * port, or carry a stack) goes to the log only (ELEG-238, CodeQL stack-trace-exposure).
   */
  enableVideoStreamSDCP(): Promise<{ success: boolean; videoUrl?: string; error?: string }> {
    const url = `ws://${this.printerIp}:3030/websocket`;
    log.info(`[VideoStream] SDCP: connecting to ${url}`);

    return new Promise((resolve) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(url, { handshakeTimeout: 5000 });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`[VideoStream] SDCP: failed to create WebSocket: ${msg}`);
        resolve({ success: false, error: SDCP_ERROR_CREATE });
        return;
      }

      const timeout = setTimeout(() => {
        log.warn('[VideoStream] SDCP: timed out after 10s');
        ws.terminate();
        resolve({ success: false, error: 'Timed out after 10s' });
      }, 10_000);

      ws.on('open', () => {
        const msg = {
          Id: '',
          Topic: '',
          Data: {
            Cmd: 386,
            Data: { Enable: 1 },
            MainboardID: '',
            RequestID: this.generateId(26),
            TimeStamp: Math.floor(Date.now() / 1000),
            From: 2, // SDCPFromWeb
          },
        };
        ws.send(JSON.stringify(msg));
        log.info('[VideoStream] SDCP: sent CmdVideoStreamControl Enable=1');
      });

      ws.on('message', (data: Buffer) => {
        clearTimeout(timeout);
        try {
          const resp = JSON.parse(data.toString());
          const ack = resp?.Data?.Data?.Ack ?? resp?.Data?.Ack ?? resp?.Ack;
          const videoUrl = resp?.Data?.Data?.VideoUrl ?? resp?.Data?.VideoUrl ?? resp?.VideoUrl;
          if (ack === 0) {
            log.info(`[VideoStream] SDCP: success — VideoUrl: ${videoUrl || '(not returned)'}`);
            resolve({ success: true, videoUrl: videoUrl || undefined });
          } else {
            log.warn(`[VideoStream] SDCP: response Ack=${ack}`);
            resolve({ success: false, error: `Ack=${ack}` });
          }
        } catch {
          log.debug('[VideoStream] SDCP: non-JSON response');
          resolve({ success: false, error: 'Non-JSON response' });
        }
        ws.close();
      });

      ws.on('error', (err: Error) => {
        log.warn(`[VideoStream] SDCP: error: ${err.message}`);
        clearTimeout(timeout);
        resolve({ success: false, error: SDCP_ERROR_CONNECT });
      });

      ws.on('close', () => {
        clearTimeout(timeout);
      });
    });
  }

  /**
   * Option 1b: Send method 1054 (CTRL_LIVE_STREAM) via MQTT.
   * Simpler since we already have the MQTT connection, but the handler
   * may not be implemented on all firmware versions.
   */
  enableVideoStreamMQTT(): number | null {
    log.info('[VideoStream] MQTT: sending method 1054 (CTRL_LIVE_STREAM) Enable=1');
    return this.sendCommand(1054, { Enable: 1 });
  }

  disconnect(): void {
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.stopRegisterRetry();
    this.stopSlowRegisterRetry();
    this.failPendingRequests('Printer disconnected');
    this._connected = false;
    if (this.client) {
      this.client.end();
      this.client = null;
    }
  }
}
