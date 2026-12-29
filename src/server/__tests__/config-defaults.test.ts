import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, printerKey } from '../config.js';

/**
 * Defaults, which are the part of `config.ts` a user actually meets (ELEG-72).
 *
 * `.agents/testing.md` names this module as a high-value target with no coverage. The
 * reason it earned a test now: two of its defaults were wrong in a way that only showed
 * up once the Docker image went public, because the production `.env` sets every AI key
 * explicitly and so the defaults were never exercised on the one install anyone looks at.
 *
 * `loadConfig()` reads `process.env` directly, so these tests swap it out wholesale
 * rather than mutating keys — a stray value inherited from the developer's shell would
 * otherwise make them pass or fail for reasons unrelated to the code.
 */

const ORIGINAL = process.env;

beforeEach(() => {
  // A minimal environment: only what loadConfig() refuses to start without.
  process.env = { PRINTER_IP: '192.0.2.10' } as NodeJS.ProcessEnv;
});

afterEach(() => {
  process.env = ORIGINAL;
});

describe('following the printer (PRINTER_AUTO_LOCATE)', () => {
  it('is off unless asked for', () => {
    expect(loadConfig().printerAutoLocate).toBe(false);
    process.env.PRINTER_AUTO_LOCATE = 'true';
    expect(loadConfig().printerAutoLocate).toBe(true);
  });

  it('files caches under the configured address, also after a move', () => {
    const config = loadConfig();
    expect(printerKey(config)).toBe('192.0.2.10');
    const moved = { ...config, printerIp: '192.0.2.22', printerCacheKey: '192.0.2.10' };
    expect(printerKey(moved)).toBe('192.0.2.10');
  });
});

describe('AI defaults', () => {
  it('leaves AI off entirely unless asked', () => {
    expect(loadConfig().aiEnabled).toBe(false);
  });

  it('does NOT enable VLM just because AI is enabled', () => {
    // The regression. `AI_ENABLED=true` is how the README says to turn on monitoring;
    // it used to switch the VLM on as well, which starts POSTing camera frames to a
    // remote endpoint the user never configured.
    process.env.AI_ENABLED = 'true';
    const config = loadConfig();
    expect(config.aiEnabled).toBe(true);
    expect(config.aiVlmEnabled).toBe(false);
  });

  it('still enables VLM when explicitly asked', () => {
    process.env.AI_ENABLED = 'true';
    process.env.AI_VLM_ENABLED = 'true';
    expect(loadConfig().aiVlmEnabled).toBe(true);
  });

  it('never defaults any endpoint to a private network address', () => {
    // This shipped in a public image: the default pointed at a hardcoded address on the
    // maintainer's own LAN, so every user who enabled AI sent pictures of their printer
    // to whatever happened to hold that IP on THEIR network. Asserted as a pattern
    // rather than an equality so any future private-range default is caught too.
    const { aiVlmBaseUrl } = loadConfig();
    expect(aiVlmBaseUrl).not.toMatch(/\/\/(10|127\.[^0]|172\.(1[6-9]|2\d|3[01])|192\.168)\./);
    expect(aiVlmBaseUrl).toContain('localhost');
  });

  it('defaults to the port ollama actually listens on', () => {
    // The old default was :3000, which could not have worked against a stock ollama
    // even on the right host — so the feature was broken as well as misdirected.
    expect(loadConfig().aiVlmProvider).toBe('ollama');
    expect(loadConfig().aiVlmBaseUrl).toContain('11434');
  });

  it('keeps the local CLIP analyzer opt-out rather than opt-in', () => {
    // Deliberately unchanged: the local model runs in-process and sends nothing
    // anywhere, so defaulting it on is not the same decision as the VLM.
    expect(loadConfig().aiLocalEnabled).toBe(true);
  });
});

describe('PRINTER_IP validation', () => {
  it('refuses a malformed address rather than starting and failing later', () => {
    process.env.PRINTER_IP = 'not-an-ip';
    expect(() => loadConfig()).toThrow(/PRINTER_IP/);
  });

  it('is required, with no fallback address (ELEG-73)', () => {
    // It used to default to a real printer on the maintainer's LAN, which shipped in a
    // public image: a user who forgot to set it got a service that started cleanly and
    // dialled a machine they had never heard of, then sat in `awaiting_sn` for ever.
    process.env.PRINTER_IP = undefined as unknown as string;
    delete process.env.PRINTER_IP;
    expect(() => loadConfig()).toThrow(/PRINTER_IP is not set/);
  });

  it('says what to do, not just what is wrong', () => {
    // The whole point of failing at startup is that the message replaces a silent hang.
    delete process.env.PRINTER_IP;
    expect(() => loadConfig()).toThrow(/192\.168\.1\.150|\.env\.example/);
  });

  it('never falls back to a private address belonging to anyone else', () => {
    delete process.env.PRINTER_IP;
    let message = '';
    try {
      loadConfig();
    } catch (err) {
      message = (err as Error).message;
    }
    // The example in the message is documentation; what must not exist is a silent
    // default. Assert the throw happened rather than a config coming back.
    expect(message).toContain('PRINTER_IP');
  });
});

describe('TELEGRAM_CONNECTION_NOTIFICATIONS (ELEG-189)', () => {
  it('is on by default, so existing installs keep their connection messages', () => {
    expect(loadConfig().telegramConnectionNotifications).toBe(true);
  });

  it('is turned off only by an explicit "false"', () => {
    process.env.TELEGRAM_CONNECTION_NOTIFICATIONS = 'false';
    expect(loadConfig().telegramConnectionNotifications).toBe(false);
    // Anything else leaves it on: a typo must not silently mute a disconnect alert.
    process.env.TELEGRAM_CONNECTION_NOTIFICATIONS = 'true';
    expect(loadConfig().telegramConnectionNotifications).toBe(true);
    process.env.TELEGRAM_CONNECTION_NOTIFICATIONS = 'no';
    expect(loadConfig().telegramConnectionNotifications).toBe(true);
  });
});
