import { EventEmitter } from 'events';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIAlert } from '../ai-monitor.js';
import { forwardAiNotifications } from '../ai-notifications.js';
import { loadConfig, type ServiceConfig } from '../config.js';
import { createRestRouter } from '../rest-api.js';
import type { PrintEvent, StateStore } from '../state-store.js';
import {
  createWebhookNotifier,
  SIGNATURE_HEADER,
  signWebhookBody,
  toWebhookPayload,
  WEBHOOK_BACKOFF_MS,
  WEBHOOK_QUEUE_MAX,
  WEBHOOK_TEST_COOLDOWN_MS,
  WebhookNotifier,
  type WebhookSource,
} from '../webhook-notifier.js';

const { logLines, sleepSpy } = vi.hoisted(() => ({
  logLines: [] as string[],
  sleepSpy: vi.fn(async (_ms: number, _value?: unknown, _options?: unknown) => undefined),
}));

// Every level and every argument, so a URL logged anywhere in this module is seen.
vi.mock('../logger.js', async () => {
  const { inspect } = await import('util');
  const write = (...args: unknown[]) => {
    logLines.push(args.map((a) => inspect(a, { depth: 10 })).join(' '));
  };
  const logger = { info: write, warn: write, error: write, debug: write };
  return { getLogger: () => logger, getEventLogger: () => null, initLogger: () => logger };
});
vi.mock('timers/promises', () => ({ setTimeout: sleepSpy }));

const URL_TOKEN = 'generated-url-token';
const HOST = 'hooks.example.test';
const WEBHOOK_URL = `https://${HOST}/services/${URL_TOKEN}`;
const SECRET = 'generated-signing-secret';
const NOW = Date.UTC(2027, 0, 2, 12, 0, 0);
const NOW_ISO = '2027-01-02T12:00:00.000Z';

const alert: AIAlert = {
  timestamp: NOW,
  status: 'critical',
  issues: [{ type: 'spaghetti', description: 'a tangled mess', confidence: 0.82 }],
  description: 'VLM error: connect ECONNREFUSED 192.0.2.77:11434',
  consecutiveWarnings: 4,
};

type FetchMock = ReturnType<typeof makeFetch>;
function makeFetch(respond: (call: number) => Promise<Response>) {
  let call = 0;
  return vi.fn((_url: string | URL | Request, _init?: RequestInit) => respond(++call));
}
const answering = (...statuses: number[]) =>
  makeFetch(
    async (call) => new Response(null, { status: statuses[Math.min(call, statuses.length) - 1] }),
  );

function makeNotifier(fetchFn: FetchMock, secret = '') {
  const delayFn = vi.fn(async (_ms: number, _signal: AbortSignal) => undefined);
  const notifier = new WebhookNotifier({
    url: WEBHOOK_URL,
    secret,
    fetchFn: fetchFn as unknown as typeof fetch,
    nowFn: () => NOW,
    delayFn,
  });
  return { notifier, delayFn };
}

const delivered = (n: WebhookNotifier) =>
  vi.waitFor(() => {
    const last = n.getStatus().lastDelivery;
    if (!last) throw new Error('no delivery finished yet');
    return last;
  });

beforeEach(() => {
  logLines.length = 0;
  sleepSpy.mockClear();
});

describe('toWebhookPayload', () => {
  const sent: Array<[WebhookSource, Record<string, unknown>]> = [
    [{ type: 'print_started', filename: 'a.gcode' }, { filename: 'a.gcode' }],
    [
      { type: 'print_completed', filename: 'a.gcode', duration: 3600 },
      { filename: 'a.gcode', durationSec: 3600 },
    ],
    [
      { type: 'print_failed', filename: 'a.gcode', reason: 'Stopped' },
      { filename: 'a.gcode', reason: 'Stopped' },
    ],
    [
      { type: 'first_layer_complete', filename: 'a.gcode', totalLayers: 120, durationSec: 95 },
      { filename: 'a.gcode', totalLayers: 120, durationSec: 95 },
    ],
    [{ type: 'filament_runout' }, {}],
    [
      { type: 'error', codes: [109], names: ['Filament runout'] },
      { codes: [109], names: ['Filament runout'] },
    ],
    [
      { type: 'ai_alert', alert },
      {
        status: 'critical',
        issues: [{ type: 'spaghetti', confidence: 0.82 }],
        consecutiveWarnings: 4,
      },
    ],
    [
      {
        type: 'ai_degraded',
        health: { reason: 'camera unavailable — no frame returned', since: NOW - 60_000 },
      },
      { reason: 'camera_unavailable', since: '2027-01-02T11:59:00.000Z' },
    ],
  ];

  it.each(sent)('builds the documented payload for %o', (source, data) => {
    expect(toWebhookPayload(source, NOW)).toEqual({
      version: 1,
      event: source.type,
      timestamp: NOW_ISO,
      data,
    });
  });

  const notSent: PrintEvent[] = [
    { type: 'print_started', filename: 'a.gcode', resumed: true },
    { type: 'connected', sn: 'GENERATED-SERIAL' },
    { type: 'disconnected' },
    {
      type: 'print_progress',
      filename: 'a.gcode',
      progress: 25,
      layer: 1,
      totalLayers: 4,
      remaining: 9,
    },
    { type: 'layer_change', layer: 2, totalLayers: 4, durationSec: 8 },
    { type: 'status_change', from: 'Idle', to: 'Printing', fromCode: 1, toCode: 2 },
    { type: 'sub_status_change', from: 'A', to: 'B', fromCode: 1, toCode: 2 },
  ];

  it.each(notSent)('sends nothing for %o', (event) => {
    expect(toWebhookPayload(event, NOW)).toBeNull();
  });

  it('carries nothing planted on the source beyond its documented fields', () => {
    const planted = {
      sn: 'GENERATED-SERIAL',
      printerIp: '192.0.2.10',
      token: 'generated-printer-token',
      image: 'generated-image-bytes',
    };
    const sources: WebhookSource[] = [
      ...sent.map(([source]) => ({ ...source, ...planted })),
      {
        type: 'ai_alert',
        alert: { ...alert, ...planted, issues: [{ ...alert.issues[0], ...planted }] },
      },
      {
        type: 'ai_degraded',
        health: {
          reason: 'frame fetch error — connect ECONNREFUSED 192.0.2.10:8080',
          since: null,
          ...planted,
        },
      },
    ];
    const bodies = sources.map((s) => JSON.stringify(toWebhookPayload(s, NOW))).join('\n');
    expect(bodies).toContain('"reason":"frame_fetch_error"');
    for (const value of Object.values(planted)) expect(bodies).not.toContain(value);
    // The free-text descriptions, which can quote an address.
    expect(bodies).not.toContain('192.0.2.');
  });
});

describe('WebhookNotifier delivery', () => {
  const event: PrintEvent = { type: 'print_completed', filename: 'a.gcode', duration: 60 };

  it('POSTs JSON once on success, without following redirects', async () => {
    const fetchFn = answering(204);
    const { notifier } = makeNotifier(fetchFn);
    notifier.notify(event);
    expect(await delivered(notifier)).toEqual({ at: NOW_ISO, ok: true, status: 204 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(WEBHOOK_URL);
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(init?.body))).toEqual(toWebhookPayload(event, NOW));
  });

  it.each([503, 429])('retries a %i and succeeds', async (status) => {
    const fetchFn = answering(status, 200);
    const { notifier, delayFn } = makeNotifier(fetchFn);
    notifier.notify(event);
    expect(await delivered(notifier)).toMatchObject({ ok: true, status: 200 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(delayFn.mock.calls.map((c) => c[0])).toEqual([1_000]);
  });

  it('does not retry a 400', async () => {
    const fetchFn = answering(400, 200);
    const { notifier } = makeNotifier(fetchFn);
    notifier.notify(event);
    expect(await delivered(notifier)).toMatchObject({ ok: false, status: 400 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('stops after three attempts, backing off in between, then sends the next event', async () => {
    const fetchFn = answering(503, 503, 503, 200);
    const { notifier, delayFn } = makeNotifier(fetchFn);
    notifier.notify(event);
    expect(await delivered(notifier)).toMatchObject({ ok: false, status: 503 });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(delayFn.mock.calls.map((c) => c[0])).toEqual([...WEBHOOK_BACKOFF_MS]);

    notifier.notify({ type: 'filament_runout' });
    await vi.waitFor(() => expect(notifier.getStatus().lastDelivery?.ok).toBe(true));
    expect(JSON.parse(String(fetchFn.mock.calls[3][1]?.body)).event).toBe('filament_runout');
  });

  it('reports a receiver that never answered with a null status', async () => {
    const fetchFn = makeFetch(async () => {
      throw new TypeError('fetch failed');
    });
    const { notifier } = makeNotifier(fetchFn);
    notifier.notify(event);
    expect(await delivered(notifier)).toMatchObject({ ok: false, status: null });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('keeps the queue bounded, dropping the oldest', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchFn = makeFetch(async () => {
      await gate;
      return new Response(null, { status: 200 });
    });
    const { notifier } = makeNotifier(fetchFn);
    const total = WEBHOOK_QUEUE_MAX + 11; // one in flight, a full queue, ten too many
    for (let i = 0; i < total; i++) {
      notifier.notify({ type: 'print_started', filename: `job-${i}.gcode` });
    }
    expect(fetchFn).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(() =>
      expect(JSON.parse(String(fetchFn.mock.lastCall?.[1]?.body)).data.filename).toBe(
        `job-${total - 1}.gcode`,
      ),
    );
    expect(fetchFn).toHaveBeenCalledTimes(WEBHOOK_QUEUE_MAX + 1);
    const second = JSON.parse(String(fetchFn.mock.calls[1][1]?.body));
    expect(second.data.filename).toBe('job-11.gcode');
    expect(logLines.filter((l) => l.includes('dropped the oldest'))).toHaveLength(10);
  });

  it('stop() aborts the request in flight and sends nothing more', async () => {
    const fetchFn = makeFetch(() => new Promise<Response>(() => {}));
    const { notifier } = makeNotifier(fetchFn);
    notifier.notify(event);
    notifier.notify(event);
    const signal = fetchFn.mock.calls[0][1]?.signal;
    expect(signal?.aborted).toBe(false);
    notifier.stop();
    expect(signal?.aborted).toBe(true);
    notifier.notify(event);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('stop() during a retry wait ends the retries', async () => {
    const fetchFn = answering(503);
    const notifier = new WebhookNotifier({
      url: WEBHOOK_URL,
      fetchFn: fetchFn as unknown as typeof fetch,
      delayFn: async () => notifier.stop(),
    });
    notifier.notify(event);
    await new Promise((resolve) => setImmediate(resolve));
    expect(notifier.getStatus().lastDelivery).toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('waits between attempts on a timer that does not keep the process alive', async () => {
    const notifier = new WebhookNotifier({
      url: WEBHOOK_URL,
      fetchFn: answering(503, 200) as unknown as typeof fetch,
    });
    notifier.notify(event);
    await delivered(notifier);
    expect(sleepSpy).toHaveBeenCalledTimes(1);
    expect(sleepSpy.mock.calls[0][0]).toBe(1_000);
    expect(sleepSpy.mock.calls[0][2]).toMatchObject({ ref: false });
  });
});

describe('signature', () => {
  it('matches a published HMAC-SHA256 vector', () => {
    expect(signWebhookBody('The quick brown fox jumps over the lazy dog', 'key')).toBe(
      'sha256=f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8',
    );
  });

  it('signs the exact body sent, and adds no header without a secret', async () => {
    const signed = answering(200);
    const a = makeNotifier(signed, SECRET).notifier;
    a.notify({ type: 'filament_runout' });
    await delivered(a);
    const init = signed.mock.calls[0][1];
    expect(init?.headers).toMatchObject({
      'X-Elegoo-Web-Signature': signWebhookBody(String(init?.body), SECRET),
    });
    expect(a.getStatus().signed).toBe(true);

    const unsigned = answering(200);
    const b = makeNotifier(unsigned).notifier;
    b.notify({ type: 'filament_runout' });
    await delivered(b);
    expect(unsigned.mock.calls[0][1]?.headers).not.toHaveProperty('X-Elegoo-Web-Signature');
    expect(b.getStatus().signed).toBe(false);
  });
});

describe('failure logging', () => {
  const thrown = () =>
    Object.assign(new TypeError(`Failed to parse URL from ${WEBHOOK_URL}`), {
      cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${HOST} ${SECRET}`), {
        code: 'ENOTFOUND',
        hostname: HOST,
      }),
    });

  it.each([
    ['an HTTP error', answering(500), 'HTTP 500'],
    [
      'a thrown error quoting the URL',
      makeFetch(async () => {
        throw thrown();
      }),
      'ENOTFOUND',
    ],
    [
      'a thrown error whose code is not a code',
      makeFetch(async () => {
        throw Object.assign(new Error(WEBHOOK_URL), { cause: { code: WEBHOOK_URL } });
      }),
      'network error',
    ],
  ])('logs one line for %s, with neither the URL nor the secret', async (_name, fetchFn, why) => {
    const { notifier } = makeNotifier(fetchFn, SECRET);
    notifier.notify({ type: 'print_failed', filename: 'a.gcode', reason: 'Stopped' });
    await delivered(notifier);
    expect(logLines).toHaveLength(1);
    expect(logLines[0]).toContain('print_failed');
    expect(logLines[0]).toContain(why);
    for (const secret of [URL_TOKEN, HOST, SECRET]) expect(logLines[0]).not.toContain(secret);
  });
});

describe('createWebhookNotifier', () => {
  it('registers no listener without a URL', () => {
    const store = new EventEmitter();
    expect(createWebhookNotifier(store, { webhookUrl: '', webhookSecret: SECRET })).toBeNull();
    expect(store.listenerCount('print_event')).toBe(0);
  });

  it('does not delay another listener when the receiver never answers', () => {
    const store = new EventEmitter();
    const fetchFn = makeFetch(() => new Promise<Response>(() => {}));
    createWebhookNotifier(
      store,
      { webhookUrl: WEBHOOK_URL, webhookSecret: '' },
      { fetchFn: fetchFn as unknown as typeof fetch },
    );
    const seen: string[] = [];
    store.on('print_event', (e: PrintEvent) => seen.push(e.type));
    // Synchronously after each emit: the webhook is registered first and awaits nothing.
    store.emit('print_event', { type: 'filament_runout' });
    store.emit('print_event', { type: 'print_failed', filename: 'a.gcode', reason: 'Stopped' });
    expect(seen).toEqual(['filament_runout', 'print_failed']);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('never throws into the store on an event it cannot read', () => {
    const store = new EventEmitter();
    const fetchFn = answering(200);
    const notifier = createWebhookNotifier(
      store,
      { webhookUrl: WEBHOOK_URL, webhookSecret: '' },
      { fetchFn: fetchFn as unknown as typeof fetch },
    );
    // A model can answer with `issues` that is not an array.
    const broken = { ...alert, issues: 'none' } as unknown as AIAlert;
    expect(() => notifier?.notify({ type: 'ai_alert', alert: broken })).not.toThrow();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('forwardAiNotifications', () => {
  const COOLDOWN = 300_000;
  const health = { reason: 'camera unavailable — no frame returned', since: NOW };
  const makeSinks = () => ({
    telegram: { sendAIAlert: vi.fn(async () => {}), sendAIDegraded: vi.fn(async () => {}) },
    webhook: { notify: vi.fn() },
  });

  it('sends alerts and the degraded notice to both, behind one cooldown', () => {
    const monitor = new EventEmitter();
    const { telegram, webhook } = makeSinks();
    let now = NOW;
    forwardAiNotifications(monitor, telegram, webhook, COOLDOWN, () => now);

    monitor.emit('alert', alert);
    expect(telegram.sendAIAlert).toHaveBeenCalledWith(alert);
    expect(webhook.notify).toHaveBeenCalledWith({ type: 'ai_alert', alert });
    webhook.notify.mockClear();

    monitor.emit('degraded', health);
    now += COOLDOWN - 1;
    monitor.emit('degraded', health);
    expect(telegram.sendAIDegraded).toHaveBeenCalledTimes(1);
    expect(webhook.notify).toHaveBeenCalledTimes(1);
    now += 1;
    monitor.emit('degraded', health);
    expect(telegram.sendAIDegraded).toHaveBeenCalledTimes(2);
    expect(webhook.notify).toHaveBeenCalledTimes(2);
    expect(webhook.notify).toHaveBeenLastCalledWith({ type: 'ai_degraded', health });
  });

  it('works with only the webhook, cooldown included', () => {
    const monitor = new EventEmitter();
    const { webhook } = makeSinks();
    forwardAiNotifications(monitor, null, webhook, COOLDOWN, () => NOW);
    monitor.emit('alert', alert);
    monitor.emit('degraded', health);
    monitor.emit('degraded', health);
    expect(webhook.notify.mock.calls.map((c) => c[0].type)).toEqual(['ai_alert', 'ai_degraded']);
  });

  it('works with only Telegram', () => {
    const monitor = new EventEmitter();
    const { telegram } = makeSinks();
    forwardAiNotifications(monitor, telegram, null, COOLDOWN, () => NOW);
    monitor.emit('alert', alert);
    monitor.emit('degraded', health);
    expect(telegram.sendAIAlert).toHaveBeenCalledTimes(1);
    expect(telegram.sendAIDegraded).toHaveBeenCalledTimes(1);
  });
});

describe('WEBHOOK_* config', () => {
  const ORIGINAL = process.env;

  beforeEach(() => {
    process.env = { PRINTER_IP: '192.0.2.10' } as NodeJS.ProcessEnv;
  });

  afterEach(() => {
    process.env = ORIGINAL;
  });

  it('is off by default', () => {
    expect(loadConfig()).toMatchObject({
      webhookUrl: '',
      webhookFormat: 'auto',
      webhookSecret: '',
    });
  });

  it('accepts valid WEBHOOK_FORMAT values and refuses unknown ones', () => {
    process.env.WEBHOOK_FORMAT = 'discord';
    expect(loadConfig()).toMatchObject({ webhookFormat: 'discord' });
    process.env.WEBHOOK_FORMAT = 'bogus';
    expect(() => loadConfig()).toThrow(/Invalid WEBHOOK_FORMAT/);
  });

  it('accepts http and https, private addresses included', () => {
    for (const url of [WEBHOOK_URL, 'http://192.0.2.20:8123/api/webhook/generated']) {
      process.env.WEBHOOK_URL = url;
      process.env.WEBHOOK_SECRET = SECRET;
      expect(loadConfig()).toMatchObject({ webhookUrl: url, webhookSecret: SECRET });
    }
  });

  it.each([
    `${HOST}/${URL_TOKEN}`,
    `ftp://${HOST}/${URL_TOKEN}`,
    `file:///${URL_TOKEN}`,
    `https://user:${URL_TOKEN}@${HOST}/`,
  ])('refuses to start on %s, without echoing it', (url) => {
    process.env.WEBHOOK_URL = url;
    let error: unknown;
    try {
      loadConfig();
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('Invalid WEBHOOK_URL');
    expect(`${(error as Error).stack} ${String((error as Error).cause)}`).not.toContain(URL_TOKEN);
  });
});

describe('GET /api/config/webhook', () => {
  const servers: Server[] = [];
  const config = {
    printerIp: '192.0.2.10',
    cameraEnabled: false,
    corsPolicy: { kind: 'any' },
    serviceApiKey: '',
    webhookUrl: WEBHOOK_URL,
    webhookSecret: SECRET,
  } as unknown as ServiceConfig;
  let configuredUrl = '';
  let disabledUrl = '';

  async function serve(webhook: WebhookNotifier | null): Promise<string> {
    const store = { status: null } as unknown as StateStore;
    const server = createServer(
      createRestRouter(store, config, null, null, null, null, null, null, webhook),
    );
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/config/webhook`;
  }

  beforeAll(async () => {
    const { notifier } = makeNotifier(answering(400), SECRET);
    notifier.notify({ type: 'filament_runout' });
    await delivered(notifier);
    configuredUrl = await serve(notifier);
    disabledUrl = await serve(null);
  });

  afterAll(async () => {
    for (const s of servers) await new Promise<void>((resolve) => s.close(() => resolve()));
  });

  it('answers the state and the last delivery, and nothing else', async () => {
    const res = await fetch(configuredUrl);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      enabled: true,
      format: 'json',
      signed: true,
      lastDelivery: { at: NOW_ISO, ok: false, status: 400 },
    });
  });

  it('answers disabled when no webhook is configured', async () => {
    const res = await fetch(disabledUrl);
    expect(await res.json()).toEqual({
      enabled: false,
      format: null,
      signed: false,
      lastDelivery: null,
    });
  });
});

describe('Discord auto-format and sendTest()', () => {
  const DISCORD_URL = `https://discord.com/api/webhooks/1234567890/${URL_TOKEN}`;

  it('auto-detects Discord URLs, sends an embed, and signs the formatted body', async () => {
    const fetchFn = answering(204);
    const notifier = new WebhookNotifier({
      url: DISCORD_URL,
      secret: SECRET,
      fetchFn: fetchFn as unknown as typeof fetch,
      nowFn: () => NOW,
    });
    expect(notifier.getStatus().format).toBe('discord');
    notifier.notify({ type: 'print_failed', filename: '@everyone.gcode', reason: 'Stopped' });
    const last = await delivered(notifier);
    expect(last).toEqual({ at: NOW_ISO, ok: true, status: 204 });

    const [, init] = fetchFn.mock.calls[0];
    const body = String(init?.body);
    const parsed = JSON.parse(body);
    expect(parsed.allowed_mentions).toEqual({ parse: [] });
    expect(parsed.embeds[0].title).toBe('Print failed');
    const headers = init?.headers as Record<string, string>;
    expect(headers[SIGNATURE_HEADER]).toBe(signWebhookBody(body, SECRET));
  });

  it('sendTest delivers once, updates lastDelivery, and enforces cooldown', async () => {
    let now = NOW;
    const fetchFn = answering(204);
    const notifier = new WebhookNotifier({
      url: DISCORD_URL,
      fetchFn: fetchFn as unknown as typeof fetch,
      nowFn: () => now,
    });
    const first = await notifier.sendTest();
    expect(first).toEqual({ ok: true, status: 204 });
    expect(notifier.getStatus().lastDelivery).toEqual({ at: NOW_ISO, ok: true, status: 204 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(String(fetchFn.mock.calls[0][1]?.body));
    expect(sent.embeds[0].title).toBe('Test notification');

    // Within cooldown -> rate-limited without making another outbound request.
    now += WEBHOOK_TEST_COOLDOWN_MS - 1;
    const second = await notifier.sendTest();
    expect(second).toEqual({ ok: false, status: null, rateLimited: true });
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // After cooldown -> allowed again.
    now += 1;
    const third = await notifier.sendTest();
    expect(third).toEqual({ ok: true, status: 204 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('sendTest logs safely on failure without leaking URL or secret', async () => {
    const fetchFn = answering(401);
    const notifier = new WebhookNotifier({
      url: DISCORD_URL,
      secret: SECRET,
      fetchFn: fetchFn as unknown as typeof fetch,
      nowFn: () => NOW,
    });
    const res = await notifier.sendTest();
    expect(res).toEqual({ ok: false, status: 401 });
    expect(logLines).toHaveLength(1);
    for (const secret of [URL_TOKEN, 'discord.com', SECRET]) {
      expect(logLines[0]).not.toContain(secret);
    }
  });
});

describe('POST /api/config/webhook/test', () => {
  const servers: Server[] = [];
  const KEY = 'a'.repeat(32);

  async function serve(webhook: WebhookNotifier | null, serviceApiKey = ''): Promise<string> {
    const cfg = {
      printerIp: '192.0.2.10',
      cameraEnabled: false,
      corsPolicy: { kind: 'any' },
      serviceApiKey,
      webhookUrl: webhook ? WEBHOOK_URL : '',
      webhookFormat: 'auto',
      webhookSecret: '',
    } as unknown as ServiceConfig;
    const store = { status: null } as unknown as StateStore;
    const server = createServer(
      createRestRouter(store, cfg, null, null, null, null, null, null, webhook),
    );
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/config/webhook/test`;
  }

  afterAll(async () => {
    for (const s of servers) await new Promise<void>((resolve) => s.close(() => resolve()));
  });

  it('returns 400 when webhook is not configured', async () => {
    const url = await serve(null);
    const res = await fetch(url, { method: 'POST' });
    expect(res.status).toBe(400);
  });

  it('requires SERVICE_API_KEY when set, delivers on valid key, and rate-limits repeat sends', async () => {
    let now = NOW;
    const notifier = new WebhookNotifier({
      url: WEBHOOK_URL,
      fetchFn: answering(204) as unknown as typeof fetch,
      nowFn: () => now,
    });
    const url = await serve(notifier, KEY);

    const denied = await fetch(url, { method: 'POST' });
    expect(denied.status).toBe(401);

    const ok = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}` },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, status: 204 });

    const limited = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}` },
    });
    expect(limited.status).toBe(429);

    now += WEBHOOK_TEST_COOLDOWN_MS;
    const afterCooldown = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}` },
    });
    expect(afterCooldown.status).toBe(200);
  });
});
