/**
 * Pure payload formatters and URL-based auto-detection for webhook notifications.
 *
 * Every format is built strictly from `WebhookPayload` (already field-picked and privacy-
 * filtered by `toWebhookPayload`), so no format can ever leak a printer serial, IP address,
 * auth token, image, or raw backend error message.
 */

import type { WebhookPayload } from './webhook-notifier.js';

export const WEBHOOK_FORMATS = ['auto', 'json', 'discord', 'slack', 'text'] as const;
export type WebhookFormatSetting = (typeof WEBHOOK_FORMATS)[number];
export type ResolvedWebhookFormat = Exclude<WebhookFormatSetting, 'auto'>;

export interface FormattedWebhookRequest {
  contentType: string;
  body: string;
  extraHeaders?: Record<string, string>;
}

const DISCORD_HOSTS = new Set([
  'discord.com',
  'discordapp.com',
  'ptb.discord.com',
  'canary.discord.com',
]);

const SLACK_HOSTS = new Set(['hooks.slack.com', 'hooks.slack-gov.com']);

const COLOR = {
  blue: 0x3498db,
  teal: 0x1abc9c,
  green: 0x2ecc71,
  amber: 0xf39c12,
  red: 0xe74c3c,
  blurple: 0x5865f2,
} as const;

/**
 * Validates `WEBHOOK_FORMAT`. Unset or empty defaults to `auto`, which matches known
 * incoming-webhook URLs (Discord, Slack, Google Chat, ntfy.sh) and falls back to `json`.
 */
export function parseWebhookFormat(raw: string | undefined): WebhookFormatSetting {
  const value = (raw ?? '').trim().toLowerCase();
  if (!value) return 'auto';
  if ((WEBHOOK_FORMATS as readonly string[]).includes(value)) {
    return value as WebhookFormatSetting;
  }
  throw new Error(
    `Invalid WEBHOOK_FORMAT: "${raw?.trim() ?? ''}" (expected auto, json, discord, slack, or text)`,
  );
}

/**
 * Resolves `auto` from the configured webhook URL's host/path, or returns an explicit format.
 * Only called once at notifier construction on a URL already validated by `parseWebhookUrl`.
 */
export function resolveWebhookFormat(
  rawUrl: string,
  setting: WebhookFormatSetting,
): ResolvedWebhookFormat {
  if (setting !== 'auto') return setting;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return 'json';
  }
  const host = url.hostname.toLowerCase();
  const path = url.pathname.replace(/\/+$/, '');

  if (DISCORD_HOSTS.has(host) && /^\/api\/(v\d+\/)?webhooks\//.test(path)) {
    if (path.endsWith('/slack')) return 'slack';
    if (path.endsWith('/github')) return 'json';
    return 'discord';
  }
  if (SLACK_HOSTS.has(host)) return 'slack';
  if (host === 'chat.googleapis.com' && path.startsWith('/v1/spaces/')) return 'slack';
  if (host === 'ntfy.sh') return 'text';
  return 'json';
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function formatDuration(seconds: unknown): string | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
}

function humanDegradedReason(reason: unknown): string {
  switch (reason) {
    case 'camera_disabled':
      return 'Camera disabled';
    case 'frame_fetch_error':
      return 'Frame fetch error';
    default:
      return 'Camera unavailable';
  }
}

interface EventPresentation {
  title: string;
  color: number;
  summary: string;
  description?: string;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function formatIssues(raw: unknown): string {
  if (!Array.isArray(raw) || raw.length === 0) return '';
  return raw
    .map((item) => {
      if (!item || typeof item !== 'object') return '';
      const issue = item as { type?: unknown; confidence?: unknown };
      const type = str(issue.type);
      if (!type) return '';
      if (typeof issue.confidence === 'number' && Number.isFinite(issue.confidence)) {
        return `${type} (${Math.round(issue.confidence * 100)}%)`;
      }
      return type;
    })
    .filter(Boolean)
    .join(', ');
}

function formatErrors(codes: unknown, names: unknown): string {
  const codeList = Array.isArray(codes) ? codes : [];
  const nameList = Array.isArray(names) ? names : [];
  const count = Math.max(codeList.length, nameList.length);
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    const code = codeList[i];
    const name = str(nameList[i]);
    if (code !== undefined && name) parts.push(`${String(code)}: ${name}`);
    else if (name) parts.push(name);
    else if (code !== undefined) parts.push(`Code ${String(code)}`);
  }
  return parts.join(', ');
}

function presentEvent(payload: WebhookPayload): EventPresentation {
  const d = payload.data;
  switch (payload.event) {
    case 'print_started': {
      const file = str(d.filename) || 'unknown file';
      return {
        title: 'Print started',
        color: COLOR.blue,
        summary: `Print started: ${file}`,
        fields: [{ name: 'File', value: file, inline: true }],
      };
    }
    case 'print_completed': {
      const file = str(d.filename) || 'unknown file';
      const dur = formatDuration(d.durationSec);
      const fields = [{ name: 'File', value: file, inline: true }];
      if (dur) fields.push({ name: 'Duration', value: dur, inline: true });
      return {
        title: 'Print completed',
        color: COLOR.green,
        summary: dur ? `Print completed: ${file} (${dur})` : `Print completed: ${file}`,
        fields,
      };
    }
    case 'print_failed': {
      const file = str(d.filename) || 'unknown file';
      const reason = str(d.reason);
      const fields = [{ name: 'File', value: file, inline: true }];
      if (reason) fields.push({ name: 'Reason', value: reason, inline: true });
      return {
        title: 'Print failed',
        color: COLOR.red,
        summary: reason ? `Print failed: ${file} — ${reason}` : `Print failed: ${file}`,
        fields,
      };
    }
    case 'first_layer_complete': {
      const file = str(d.filename) || 'unknown file';
      const dur = formatDuration(d.durationSec);
      const layers =
        typeof d.totalLayers === 'number' && Number.isFinite(d.totalLayers) && d.totalLayers > 0
          ? String(d.totalLayers)
          : null;
      const fields = [{ name: 'File', value: file, inline: true }];
      if (layers) fields.push({ name: 'Layers', value: layers, inline: true });
      if (dur) fields.push({ name: 'Duration', value: dur, inline: true });
      const details = [layers ? `${layers} layers` : null, dur].filter(Boolean).join(', ');
      return {
        title: 'First layer complete',
        color: COLOR.teal,
        summary: details
          ? `First layer complete: ${file} (${details})`
          : `First layer complete: ${file}`,
        fields,
      };
    }
    case 'filament_runout':
      return {
        title: 'Filament runout',
        color: COLOR.amber,
        description: 'Printer reported filament runout.',
        summary: 'Filament runout: printer reported filament runout.',
      };
    case 'error': {
      const errs = formatErrors(d.codes, d.names) || 'Unspecified printer error';
      return {
        title: 'Printer error',
        color: COLOR.red,
        summary: `Printer error: ${errs}`,
        fields: [{ name: 'Errors', value: errs }],
      };
    }
    case 'ai_alert': {
      const status = str(d.status) || 'warning';
      const isCritical = status === 'critical';
      const issues = formatIssues(d.issues) || 'Print issue detected';
      const consecutive =
        typeof d.consecutiveWarnings === 'number' && Number.isFinite(d.consecutiveWarnings)
          ? d.consecutiveWarnings
          : null;
      const fields: Array<{ name: string; value: string; inline?: boolean }> = [
        { name: 'Issues', value: issues },
      ];
      if (consecutive !== null) {
        fields.push({ name: 'Consecutive warnings', value: String(consecutive), inline: true });
      }
      return {
        title: `AI alert (${status})`,
        color: isCritical ? COLOR.red : COLOR.amber,
        summary:
          consecutive !== null
            ? `AI alert (${status}): ${issues} (${consecutive} consecutive)`
            : `AI alert (${status}): ${issues}`,
        fields,
      };
    }
    case 'ai_degraded': {
      const reason = humanDegradedReason(d.reason);
      const since = str(d.since);
      const fields = [{ name: 'Reason', value: reason, inline: true }];
      if (since) fields.push({ name: 'Since', value: since, inline: true });
      return {
        title: 'AI monitoring degraded',
        color: COLOR.amber,
        summary: `AI monitoring degraded: ${reason}`,
        fields,
      };
    }
    case 'test':
      return {
        title: 'Test notification',
        color: COLOR.blurple,
        description: 'elegoo-web webhook is configured and reachable.',
        summary: 'Test notification: elegoo-web webhook is configured and reachable.',
      };
    default: {
      const raw = JSON.stringify(d);
      return {
        title: payload.event,
        color: COLOR.blue,
        description: raw === '{}' ? undefined : truncate(raw, 4000),
        summary: raw === '{}' ? payload.event : `${payload.event}: ${raw}`,
      };
    }
  }
}

/** Strips CR/LF and non-printable ASCII so `Title` is always a valid HTTP header value. */
function sanitizeHeaderValue(value: string): string {
  return value
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Formats an already privacy-filtered `WebhookPayload` for the resolved target format. */
export function formatWebhookRequest(
  payload: WebhookPayload,
  format: ResolvedWebhookFormat,
): FormattedWebhookRequest {
  if (format === 'json') {
    return {
      contentType: 'application/json',
      body: JSON.stringify(payload),
    };
  }

  const view = presentEvent(payload);

  if (format === 'discord') {
    const embed: Record<string, unknown> = {
      title: truncate(view.title, 256),
      color: view.color,
      timestamp: payload.timestamp,
    };
    if (view.description) {
      embed.description = truncate(view.description, 4096);
    }
    if (view.fields?.length) {
      embed.fields = view.fields.map((f) => ({
        name: truncate(f.name, 256),
        value: truncate(f.value || '—', 1024),
        ...(f.inline ? { inline: true } : {}),
      }));
    }
    return {
      contentType: 'application/json',
      // Prevent filenames like `@everyone.gcode` from pinging a channel.
      body: JSON.stringify({
        allowed_mentions: { parse: [] },
        embeds: [embed],
      }),
    };
  }

  if (format === 'slack') {
    return {
      contentType: 'application/json',
      body: JSON.stringify({ text: view.summary }),
    };
  }

  return {
    contentType: 'text/plain; charset=utf-8',
    body: view.summary,
    extraHeaders: {
      Title: sanitizeHeaderValue(view.title) || 'elegoo-web',
    },
  };
}
