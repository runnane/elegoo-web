import { describe, expect, it } from 'vitest';
import {
  formatWebhookRequest,
  parseWebhookFormat,
  resolveWebhookFormat,
} from '../webhook-format.js';
import type { WebhookPayload } from '../webhook-notifier.js';

const TS = '2027-01-02T12:00:00.000Z';

describe('parseWebhookFormat', () => {
  it('defaults to auto when unset or blank', () => {
    expect(parseWebhookFormat(undefined)).toBe('auto');
    expect(parseWebhookFormat('')).toBe('auto');
    expect(parseWebhookFormat('   ')).toBe('auto');
  });

  it.each([
    ['auto', 'auto'],
    ['JSON', 'json'],
    [' discord ', 'discord'],
    ['Slack', 'slack'],
    ['TEXT', 'text'],
  ])('accepts %s -> %s', (raw, expected) => {
    expect(parseWebhookFormat(raw)).toBe(expected);
  });

  it('rejects unknown values clearly', () => {
    expect(() => parseWebhookFormat('xml')).toThrow(/Invalid WEBHOOK_FORMAT/);
  });
});

describe('resolveWebhookFormat', () => {
  it.each([
    ['https://discord.com/api/webhooks/123456/token', 'discord'],
    ['https://discordapp.com/api/webhooks/123456/token', 'discord'],
    ['https://ptb.discord.com/api/webhooks/123456/token', 'discord'],
    ['https://canary.discord.com/api/webhooks/123456/token/', 'discord'],
    ['https://discord.com/api/v10/webhooks/123456/token?thread_id=42', 'discord'],
    ['https://discord.com/api/webhooks/123456/token/slack', 'slack'],
    ['https://discord.com/api/webhooks/123456/token/github', 'json'],
    ['https://hooks.slack.com/services/T00/B00/XXX', 'slack'],
    ['https://hooks.slack-gov.com/services/T00/B00/XXX', 'slack'],
    ['https://chat.googleapis.com/v1/spaces/AAA/messages?key=k&token=t', 'slack'],
    ['https://ntfy.sh/my-printer-topic', 'text'],
    ['https://hooks.example.test/services/generated-url-token', 'json'],
    ['http://192.0.2.20:8123/api/webhook/printer', 'json'],
  ])('auto-detects %s as %s', (url, expected) => {
    expect(resolveWebhookFormat(url, 'auto')).toBe(expected);
  });

  it('respects an explicit override regardless of URL', () => {
    expect(resolveWebhookFormat('https://discord.com/api/webhooks/1/tok', 'json')).toBe('json');
    expect(resolveWebhookFormat('https://hooks.example.test/custom', 'discord')).toBe('discord');
    expect(resolveWebhookFormat('https://mattermost.local/hooks/abc', 'slack')).toBe('slack');
    expect(resolveWebhookFormat('http://192.0.2.50:8080/cc2', 'text')).toBe('text');
  });
});

describe('formatWebhookRequest', () => {
  const payloads: WebhookPayload[] = [
    { version: 1, event: 'print_started', timestamp: TS, data: { filename: 'benchy.gcode' } },
    {
      version: 1,
      event: 'print_completed',
      timestamp: TS,
      data: { filename: 'benchy.gcode', durationSec: 3660 },
    },
    {
      version: 1,
      event: 'print_failed',
      timestamp: TS,
      data: { filename: 'benchy.gcode', reason: 'Stopped' },
    },
    {
      version: 1,
      event: 'first_layer_complete',
      timestamp: TS,
      data: { filename: 'benchy.gcode', totalLayers: 120, durationSec: 95 },
    },
    { version: 1, event: 'filament_runout', timestamp: TS, data: {} },
    {
      version: 1,
      event: 'error',
      timestamp: TS,
      data: { codes: [109], names: ['Filament runout'] },
    },
    {
      version: 1,
      event: 'ai_alert',
      timestamp: TS,
      data: {
        status: 'critical',
        issues: [{ type: 'spaghetti', confidence: 0.82 }],
        consecutiveWarnings: 4,
      },
    },
    {
      version: 1,
      event: 'ai_degraded',
      timestamp: TS,
      data: { reason: 'camera_unavailable', since: '2027-01-02T11:59:00.000Z' },
    },
    { version: 1, event: 'test', timestamp: TS, data: {} },
  ];

  it('keeps json byte-for-byte identical to the v1 payload', () => {
    for (const payload of payloads) {
      const req = formatWebhookRequest(payload, 'json');
      expect(req.contentType).toBe('application/json');
      expect(req.extraHeaders).toBeUndefined();
      expect(req.body).toBe(JSON.stringify(payload));
    }
  });

  it('builds valid Discord embeds with mention suppression for every event', () => {
    for (const payload of payloads) {
      const req = formatWebhookRequest(payload, 'discord');
      expect(req.contentType).toBe('application/json');
      const parsed = JSON.parse(req.body) as {
        allowed_mentions: { parse: string[] };
        embeds: Array<{
          title: string;
          color: number;
          timestamp: string;
          description?: string;
          fields?: Array<{ name: string; value: string; inline?: boolean }>;
        }>;
      };
      expect(parsed.allowed_mentions).toEqual({ parse: [] });
      expect(parsed.embeds).toHaveLength(1);
      const [embed] = parsed.embeds;
      expect(embed.title.length).toBeGreaterThan(0);
      expect(embed.title.length).toBeLessThanOrEqual(256);
      expect(embed.timestamp).toBe(TS);
      expect(typeof embed.color).toBe('number');
      for (const f of embed.fields ?? []) {
        expect(f.name.length).toBeGreaterThan(0);
        expect(f.value.length).toBeGreaterThan(0);
        expect(f.value.length).toBeLessThanOrEqual(1024);
      }
    }
  });

  it('formats durations, errors, and AI alerts cleanly in Discord and Slack', () => {
    const completed = formatWebhookRequest(payloads[1], 'discord');
    expect(JSON.parse(completed.body).embeds[0].fields).toEqual([
      { name: 'File', value: 'benchy.gcode', inline: true },
      { name: 'Duration', value: '1h 1m', inline: true },
    ]);

    const alertSlack = formatWebhookRequest(payloads[6], 'slack');
    expect(alertSlack.contentType).toBe('application/json');
    expect(JSON.parse(alertSlack.body)).toEqual({
      text: 'AI alert (critical): spaghetti (82%) (4 consecutive)',
    });
  });

  it('truncates oversized filenames to stay inside Discord field limits', () => {
    const longName = `${'a'.repeat(1500)}.gcode`;
    const req = formatWebhookRequest(
      { version: 1, event: 'print_started', timestamp: TS, data: { filename: longName } },
      'discord',
    );
    const value = JSON.parse(req.body).embeds[0].fields[0].value as string;
    expect(value.length).toBe(1024);
    expect(value.endsWith('…')).toBe(true);
  });

  it('formats plain text with a sanitized single-line Title header for ntfy/generic receivers', () => {
    const req = formatWebhookRequest(payloads[2], 'text');
    expect(req.contentType).toBe('text/plain; charset=utf-8');
    expect(req.body).toBe('Print failed: benchy.gcode — Stopped');
    expect(req.extraHeaders).toEqual({ Title: 'Print failed' });

    const weird = formatWebhookRequest(
      { version: 1, event: 'custom\r\nX-Injected: bad', timestamp: TS, data: {} },
      'text',
    );
    expect(weird.extraHeaders?.Title).not.toMatch(/[\r\n]/);
  });
});
