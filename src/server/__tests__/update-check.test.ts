import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type ServiceConfig } from '../config.js';
import { createRestRouter } from '../rest-api.js';
import type { StateStore } from '../state-store.js';
import {
  DEFAULT_UPDATE_CHECK_INTERVAL_HOURS,
  DEFAULT_UPDATE_CHECK_REPO,
  MIN_UPDATE_REFRESH_MS,
  UpdateChecker,
  isNewerVersion,
  isSafeGithubReleaseUrl,
  isValidGithubRepo,
  parseSemver,
} from '../update-check.js';

describe('parseSemver & isNewerVersion', () => {
  it('parses standard v-prefixed, bare, and prerelease semver strings', () => {
    expect(parseSemver('v1.3.0')).toEqual({ major: 1, minor: 3, patch: 0, prerelease: null });
    expect(parseSemver('1.4.2-rc.1')).toEqual({ major: 1, minor: 4, patch: 2, prerelease: 'rc.1' });
    expect(parseSemver('2.0.0+abc123')).toEqual({ major: 2, minor: 0, patch: 0, prerelease: null });
    expect(parseSemver('not-a-version')).toBeNull();
    expect(parseSemver(null)).toBeNull();
  });

  it('identifies strictly newer versions only', () => {
    expect(isNewerVersion('1.3.0', '1.3.1')).toBe(true);
    expect(isNewerVersion('1.3.0', '1.4.0')).toBe(true);
    expect(isNewerVersion('1.3.0', '2.0.0')).toBe(true);
    expect(isNewerVersion('v1.3.0', 'v1.3.0')).toBe(false);
    expect(isNewerVersion('1.4.0', '1.3.9')).toBe(false);
    expect(isNewerVersion('1.4.0-rc.1', '1.4.0')).toBe(true);
    expect(isNewerVersion('1.4.0', '1.4.0-rc.1')).toBe(false);
    expect(isNewerVersion(null, '1.4.0')).toBe(false);
    expect(isNewerVersion('1.3.0', null)).toBe(false);
  });
});

describe('repo and release URL validation', () => {
  it('accepts valid owner/repo slugs and rejects traversal or URLs', () => {
    expect(isValidGithubRepo('runnane/elegoo-web')).toBe(true);
    expect(isValidGithubRepo('my-org/repo.name_1')).toBe(true);
    expect(isValidGithubRepo('runnane/elegoo-web/extra')).toBe(false);
    expect(isValidGithubRepo('../evil')).toBe(false);
    expect(isValidGithubRepo('https://evil.example/a/b')).toBe(false);
    expect(isValidGithubRepo('')).toBe(false);
  });

  it('only accepts https://github.com/<repo>/... release links', () => {
    expect(
      isSafeGithubReleaseUrl(
        'https://github.com/runnane/elegoo-web/releases/tag/v1.4.0',
        'runnane/elegoo-web',
      ),
    ).toBe(true);
    expect(isSafeGithubReleaseUrl('javascript:alert(1)', 'runnane/elegoo-web')).toBe(false);
    expect(
      isSafeGithubReleaseUrl('https://evil.example/runnane/elegoo-web', 'runnane/elegoo-web'),
    ).toBe(false);
  });
});

describe('UpdateChecker', () => {
  it('makes zero outbound requests when disabled', async () => {
    const fetchFn = vi.fn();
    const checker = new UpdateChecker({
      enabled: false,
      currentVersion: '1.3.0',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const status = await checker.getStatus({ force: true });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(status.enabled).toBe(false);
    expect(status.updateAvailable).toBe(false);
    expect(status.currentVersion).toBe('1.3.0');
    expect(status.latestVersion).toBeNull();
  });

  it('reports updateAvailable when GitHub has a newer release and caches the result', async () => {
    let now = 1_700_000_000_000;
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v1.4.0',
        html_url: 'https://github.com/runnane/elegoo-web/releases/tag/v1.4.0',
        published_at: '2026-11-28T00:00:00Z',
      }),
    });

    const checker = new UpdateChecker({
      enabled: true,
      currentVersion: '1.3.0',
      intervalHours: 6,
      fetchFn: fetchFn as unknown as typeof fetch,
      nowFn: () => now,
    });

    const first = await checker.getStatus();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(first.updateAvailable).toBe(true);
    expect(first.latestVersion).toBe('1.4.0');
    expect(first.releaseUrl).toBe('https://github.com/runnane/elegoo-web/releases/tag/v1.4.0');
    expect(first.error).toBeNull();

    // Cached inside interval
    now += 10_000;
    const cached = await checker.getStatus();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(cached.latestVersion).toBe('1.4.0');

    // Cooldown guards forced refresh within MIN_UPDATE_REFRESH_MS
    const throttled = await checker.getStatus({ force: true });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(throttled.latestVersion).toBe('1.4.0');

    // Forced refresh allowed once cooldown passes
    now += MIN_UPDATE_REFRESH_MS;
    await checker.getStatus({ force: true });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('reports up to date when running the latest release', async () => {
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v1.3.0',
        html_url: 'https://github.com/runnane/elegoo-web/releases/tag/v1.3.0',
        published_at: '2026-11-20T00:00:00Z',
      }),
    });

    const checker = new UpdateChecker({
      enabled: true,
      currentVersion: '1.3.0',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const status = await checker.getStatus();
    expect(status.updateAvailable).toBe(false);
    expect(status.latestVersion).toBe('1.3.0');
    expect(status.error).toBeNull();
  });

  it('drops untrusted html_url values from the response', async () => {
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v1.5.0',
        html_url: 'https://evil.example/phish',
        published_at: '2026-11-28T00:00:00Z',
      }),
    });

    const checker = new UpdateChecker({
      enabled: true,
      currentVersion: '1.3.0',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const status = await checker.getStatus();
    expect(status.updateAvailable).toBe(true);
    expect(status.releaseUrl).toBeNull();
  });

  it('degrades gracefully on HTTP errors or network failures without throwing', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: false, status: 403 });
    const checker = new UpdateChecker({
      enabled: true,
      currentVersion: '1.3.0',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const status = await checker.getStatus();
    expect(status.updateAvailable).toBe(false);
    expect(status.error).toContain('403');
    expect(status.checkedAt).not.toBeNull();
  });
});

describe('UPDATE_CHECK_* config defaults & validation', () => {
  const ORIGINAL = process.env;

  beforeEach(() => {
    process.env = { PRINTER_IP: '192.0.2.10' } as NodeJS.ProcessEnv;
  });

  afterEach(() => {
    process.env = ORIGINAL;
  });

  it('defaults to disabled with official repo and 6h interval', () => {
    const cfg = loadConfig();
    expect(cfg.updateCheckEnabled).toBe(false);
    expect(cfg.updateCheckRepo).toBe(DEFAULT_UPDATE_CHECK_REPO);
    expect(cfg.updateCheckIntervalHours).toBe(DEFAULT_UPDATE_CHECK_INTERVAL_HOURS);
  });

  it('enables only on explicit UPDATE_CHECK_ENABLED=true', () => {
    process.env.UPDATE_CHECK_ENABLED = 'true';
    expect(loadConfig().updateCheckEnabled).toBe(true);
    process.env.UPDATE_CHECK_ENABLED = 'yes';
    expect(loadConfig().updateCheckEnabled).toBe(false);
  });

  it('rejects malformed UPDATE_CHECK_REPO or out-of-range interval', () => {
    process.env.UPDATE_CHECK_REPO = 'https://example.com/bad';
    expect(() => loadConfig()).toThrow(/UPDATE_CHECK_REPO/);

    process.env.UPDATE_CHECK_REPO = 'runnane/elegoo-web';
    process.env.UPDATE_CHECK_INTERVAL_HOURS = '0';
    expect(() => loadConfig()).toThrow(/UPDATE_CHECK_INTERVAL_HOURS/);

    process.env.UPDATE_CHECK_INTERVAL_HOURS = '200';
    expect(() => loadConfig()).toThrow(/UPDATE_CHECK_INTERVAL_HOURS/);
  });
});

describe('REST endpoints: /api/health jobActive and /api/update', () => {
  const store: { status: { machine_status?: { status: number } } | null } = { status: null };
  let server: Server;
  let port: number;
  let now = 1_700_000_000_000;
  const fetchFn = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      tag_name: 'v1.4.0',
      html_url: 'https://github.com/runnane/elegoo-web/releases/tag/v1.4.0',
      published_at: '2026-11-28T00:00:00Z',
    }),
  });

  beforeAll(async () => {
    const config = {
      printerIp: '192.0.2.10',
      cameraEnabled: false,
      cameraUrl: 'http://192.0.2.10:8080',
      corsPolicy: { kind: 'any' },
      serviceApiKey: 'a'.repeat(32),
      updateCheckEnabled: true,
      updateCheckRepo: DEFAULT_UPDATE_CHECK_REPO,
      updateCheckIntervalHours: 6,
    } as unknown as ServiceConfig;

    const checker = new UpdateChecker({
      enabled: true,
      currentVersion: '1.3.0',
      fetchFn: fetchFn as unknown as typeof fetch,
      nowFn: () => now,
    });

    const router = createRestRouter(
      store as unknown as StateStore,
      config,
      null,
      null,
      null,
      null,
      null,
      checker,
    );
    server = createServer(router);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('reports jobActive=false when idle or null, and jobActive=true when printing or PLR', async () => {
    store.status = null;
    let body = (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as {
      jobActive: boolean;
    };
    expect(body.jobActive).toBe(false);

    store.status = { machine_status: { status: 1 } };
    body = (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as {
      jobActive: boolean;
    };
    expect(body.jobActive).toBe(false);

    store.status = { machine_status: { status: 2 } };
    body = (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as {
      jobActive: boolean;
    };
    expect(body.jobActive).toBe(true);

    store.status = { machine_status: { status: 15 } };
    body = (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as {
      jobActive: boolean;
    };
    expect(body.jobActive).toBe(true);
  });

  it('serves GET /api/update without requiring SERVICE_API_KEY and honours ?refresh=1', async () => {
    fetchFn.mockClear();
    const res1 = await fetch(`http://127.0.0.1:${port}/api/update`);
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as { updateAvailable: boolean; latestVersion: string };
    expect(body1.updateAvailable).toBe(true);
    expect(body1.latestVersion).toBe('1.4.0');
    expect(fetchFn).toHaveBeenCalledTimes(1);

    now += MIN_UPDATE_REFRESH_MS + 1;
    const res2 = await fetch(`http://127.0.0.1:${port}/api/update?refresh=1`);
    expect(res2.status).toBe(200);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});
