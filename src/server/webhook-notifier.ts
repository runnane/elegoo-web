/**
 * Opt-in webhook notifications (ELEG-252): a JSON `POST` per print event and AI alert.
 *
 * Off unless `WEBHOOK_URL` is set: with no URL there is no notifier, no listener and no
 * outbound request. The events come from the same `print_event` emission Telegram listens
 * to, so the two cannot drift.
 *
 * Privacy: the payload is built field by field (never by spreading the source event) and
 * carries no serial, printer address, token or image. The URL is treated as a secret,
 * because Discord- and Slack-style webhook URLs are one: it is never logged, returned by
 * the API, or quoted in an error, and neither is a fetch error's message, which can
 * contain it.
 */

import { createHmac } from 'crypto';
import type { EventEmitter } from 'events';
import { setTimeout as sleep } from 'timers/promises';
import type { AIAlert, AIHealth } from './ai-monitor.js';
import { getLogger } from './logger.js';
import type { PrintEvent } from './state-store.js';
import {
  formatWebhookRequest,
  type ResolvedWebhookFormat,
  resolveWebhookFormat,
  type WebhookFormatSetting,
} from './webhook-format.js';

const log = getLogger('Webhook');

const PAYLOAD_VERSION = 1;
export const SIGNATURE_HEADER = 'X-Elegoo-Web-Signature';
export const WEBHOOK_QUEUE_MAX = 50;
/** Waits before the second and the third attempt; their count bounds the retries. */
export const WEBHOOK_BACKOFF_MS: readonly number[] = [1_000, 5_000];
/** Minimum interval between manual `POST /api/config/webhook/test` sends. */
export const WEBHOOK_TEST_COOLDOWN_MS = 5_000;
const REQUEST_TIMEOUT_MS = 5_000;

/** What can be notified: the store's own events, plus the AI monitor's two. */
export type WebhookSource =
  | PrintEvent
  | { type: 'ai_alert'; alert: AIAlert }
  | { type: 'ai_degraded'; health: Pick<AIHealth, 'reason' | 'since'> };

export interface WebhookPayload {
  version: typeof PAYLOAD_VERSION;
  event: string;
  /** ISO 8601, when the event happened (not when it was delivered). */
  timestamp: string;
  data: Record<string, unknown>;
}

/** The body of `GET /api/config/webhook`. Deliberately no URL and no host. */
export interface WebhookStatus {
  enabled: boolean;
  format: ResolvedWebhookFormat | null;
  signed: boolean;
  /** Outcome of the last finished delivery; `status` is null when nothing answered. */
  lastDelivery: { at: string; ok: boolean; status: number | null } | null;
}

export interface WebhookTestResult {
  ok: boolean;
  status: number | null;
  rateLimited?: boolean;
}

export const DISABLED_WEBHOOK_STATUS: WebhookStatus = {
  enabled: false,
  format: null,
  signed: false,
  lastDelivery: null,
};

/**
 * The monitor's reason is free text that can quote a fetch error, and so the camera's (the
 * printer's) address. Only a fixed word leaves the service.
 */
function degradedReason(reason: string | null): string {
  if (reason?.startsWith('camera disabled')) return 'camera_disabled';
  if (reason?.startsWith('frame fetch error')) return 'frame_fetch_error';
  return 'camera_unavailable';
}

/** The event's own fields, picked one by one, or `null` for an event that is not sent. */
function payloadData(source: WebhookSource): Record<string, unknown> | null {
  switch (source.type) {
    case 'print_started':
      // `resumed` is the service joining a running print, not a start. Telegram skips it too.
      return source.resumed ? null : { filename: source.filename };
    case 'print_completed':
      return { filename: source.filename, durationSec: source.duration };
    case 'print_failed':
      return { filename: source.filename, reason: source.reason };
    case 'first_layer_complete':
      return {
        filename: source.filename,
        totalLayers: source.totalLayers,
        durationSec: source.durationSec,
      };
    case 'filament_runout':
      return {};
    case 'error':
      return { codes: source.codes, names: source.names };
    case 'ai_alert':
      // No `description`: it can hold a model backend's error text, address included.
      return {
        status: source.alert.status,
        issues: source.alert.issues.map((i) => ({ type: i.type, confidence: i.confidence })),
        consecutiveWarnings: source.alert.consecutiveWarnings,
      };
    case 'ai_degraded':
      return {
        reason: degradedReason(source.health.reason),
        since: source.health.since === null ? null : new Date(source.health.since).toISOString(),
      };
    default:
      // Progress, layer and status changes are too frequent; connection changes too noisy.
      return null;
  }
}

/** Pure: the documented payload for an event, or `null` when that event is not sent. */
export function toWebhookPayload(source: WebhookSource, now: number): WebhookPayload | null {
  const data = payloadData(source);
  if (!data) return null;
  return {
    version: PAYLOAD_VERSION,
    event: source.type,
    timestamp: new Date(now).toISOString(),
    data,
  };
}

/** `sha256=<hex HMAC-SHA256 of the raw body>`. */
export function signWebhookBody(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

/**
 * A fetch failure as a word that is safe to log. Never the message: it can contain the URL
 * or its host. A system error code (`ECONNREFUSED`) or the error's class is enough.
 */
function describeFetchError(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error';
  const code = (err.cause as { code?: unknown } | undefined)?.code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)) return code;
  return err.name === 'TimeoutError' ? 'timed out' : 'network error';
}

export interface WebhookNotifierOptions {
  url: string;
  /** Payload format: `auto` (default), `json`, `discord`, `slack`, or `text`. */
  format?: WebhookFormatSetting;
  /** Empty means unsigned. */
  secret?: string;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  /** Waits between attempts. The default does not keep the process alive. */
  delayFn?: (ms: number, signal: AbortSignal) => Promise<unknown>;
}

export class WebhookNotifier {
  private readonly url: string;
  private readonly format: ResolvedWebhookFormat;
  private readonly secret: string;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private readonly delayFn: (ms: number, signal: AbortSignal) => Promise<unknown>;

  private readonly stopController = new AbortController();
  private queue: WebhookPayload[] = [];
  private sending = false;
  private testing = false;
  private lastTestAt: number | null = null;
  private lastDelivery: WebhookStatus['lastDelivery'] = null;

  constructor(options: WebhookNotifierOptions) {
    this.url = options.url;
    this.format = resolveWebhookFormat(options.url, options.format ?? 'auto');
    this.secret = options.secret ?? '';
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.delayFn =
      options.delayFn ?? ((ms, signal) => sleep(ms, undefined, { ref: false, signal }));
  }

  /** Queue an event. Returns at once and never throws: callers are on the state stream. */
  notify(source: WebhookSource): void {
    if (this.stopController.signal.aborted) return;
    try {
      const payload = toWebhookPayload(source, this.nowFn());
      if (!payload) return;
      this.queue.push(payload);
      if (this.queue.length > WEBHOOK_QUEUE_MAX) {
        const dropped = this.queue.shift();
        log.warn(`Queue full — dropped the oldest notification (${dropped?.event})`);
      }
      void this.drain();
    } catch {
      log.error(`Could not build a notification for ${source.type}`);
    }
  }

  getStatus(): WebhookStatus {
    return {
      enabled: true,
      format: this.format,
      signed: this.secret !== '',
      lastDelivery: this.lastDelivery,
    };
  }

  /**
   * Sends a single test notification immediately (no retry backoff) and updates `lastDelivery`.
   * Rate-limited so the test route cannot flood the configured receiver.
   */
  async sendTest(): Promise<WebhookTestResult> {
    if (this.stopController.signal.aborted) {
      return { ok: false, status: null };
    }
    const now = this.nowFn();
    if (
      this.testing ||
      (this.lastTestAt !== null && now - this.lastTestAt < WEBHOOK_TEST_COOLDOWN_MS)
    ) {
      return { ok: false, status: null, rateLimited: true };
    }
    this.testing = true;
    this.lastTestAt = now;
    try {
      const payload: WebhookPayload = {
        version: PAYLOAD_VERSION,
        event: 'test',
        timestamp: new Date(now).toISOString(),
        data: {},
      };
      const { status, failure } = await this.attempt(payload);
      if (this.stopController.signal.aborted) {
        return { ok: false, status: null };
      }
      this.lastDelivery = {
        at: new Date(this.nowFn()).toISOString(),
        ok: failure === null,
        status,
      };
      if (failure !== null) {
        log.warn(`Delivery of test failed: ${failure}`);
      }
      return { ok: failure === null, status };
    } finally {
      this.testing = false;
    }
  }

  /** Drop what is queued and abort the request or the wait in progress. */
  stop(): void {
    this.queue = [];
    this.stopController.abort();
  }

  /** One request at a time, in event order. */
  private async drain(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      for (let next = this.queue.shift(); next; next = this.queue.shift()) {
        await this.deliver(next);
      }
    } finally {
      this.sending = false;
    }
  }

  private async deliver(payload: WebhookPayload): Promise<void> {
    const { signal } = this.stopController;
    const maxAttempts = WEBHOOK_BACKOFF_MS.length + 1;

    for (let attempt = 1; ; attempt++) {
      const { status, failure } = await this.attempt(payload);
      if (signal.aborted) return;

      const retryable = status === null || status === 429 || status >= 500;
      if (failure !== null && retryable && attempt < maxAttempts) {
        await this.delayFn(WEBHOOK_BACKOFF_MS[attempt - 1], signal).catch(() => undefined);
        if (signal.aborted) return;
        continue;
      }

      this.lastDelivery = {
        at: new Date(this.nowFn()).toISOString(),
        ok: failure === null,
        status,
      };
      if (failure !== null) {
        log.warn(`Delivery of ${payload.event} failed after ${attempt} attempt(s): ${failure}`);
      }
      return;
    }
  }

  /** One request. `failure` is null on a 2xx, else a description that is safe to log. */
  private async attempt(
    payload: WebhookPayload,
  ): Promise<{ status: number | null; failure: string | null }> {
    const formatted = formatWebhookRequest(payload, this.format);
    const headers: Record<string, string> = {
      'Content-Type': formatted.contentType,
      'User-Agent': 'elegoo-web-webhook',
      ...formatted.extraHeaders,
    };
    if (this.secret) headers[SIGNATURE_HEADER] = signWebhookBody(formatted.body, this.secret);
    try {
      const res = await this.fetchFn(this.url, {
        method: 'POST',
        headers,
        body: formatted.body,
        // The configured address is the only one that may receive this.
        redirect: 'error',
        signal: AbortSignal.any([
          this.stopController.signal,
          AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ]),
      });
      // The answer's body is never read; cancelling it frees the connection.
      await res.body?.cancel().catch(() => undefined);
      return { status: res.status, failure: res.ok ? null : `HTTP ${res.status}` };
    } catch (err) {
      return { status: null, failure: describeFetchError(err) };
    }
  }
}

/**
 * The notifier for this configuration, listening to the store — or `null`, with no listener
 * registered, when `WEBHOOK_URL` is unset.
 */
export function createWebhookNotifier(
  store: EventEmitter,
  config: { webhookUrl: string; webhookSecret: string; webhookFormat?: WebhookFormatSetting },
  overrides: Pick<WebhookNotifierOptions, 'fetchFn' | 'nowFn' | 'delayFn'> = {},
): WebhookNotifier | null {
  if (!config.webhookUrl) return null;
  const notifier = new WebhookNotifier({
    url: config.webhookUrl,
    format: config.webhookFormat,
    secret: config.webhookSecret,
    ...overrides,
  });
  store.on('print_event', (event: PrintEvent) => notifier.notify(event));
  return notifier;
}
