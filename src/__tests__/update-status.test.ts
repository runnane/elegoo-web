// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadUpdateStatus, renderUpdateStatus, type UpdateCheckStatus } from '../ui/update-status';

function makeStatus(overrides: Partial<UpdateCheckStatus> = {}): UpdateCheckStatus {
  return {
    enabled: true,
    repo: 'runnane/elegoo-web',
    currentVersion: '1.3.0',
    comparedVersion: '1.3.0',
    latestVersion: '1.3.0',
    updateAvailable: false,
    releaseUrl: 'https://github.com/runnane/elegoo-web/releases/tag/v1.3.0',
    publishedAt: '2026-11-20T00:00:00Z',
    checkedAt: '2026-11-28T12:00:00Z',
    error: null,
    note: null,
    ...overrides,
  };
}

describe('renderUpdateStatus', () => {
  it('renders disabled state with opt-in hint and the running version label', () => {
    const el = document.createElement('div');
    renderUpdateStatus(
      el,
      makeStatus({ enabled: false, latestVersion: null, checkedAt: null, currentVersion: '1.3.0' }),
    );
    expect(el.textContent).toContain('Disabled');
    expect(el.textContent).toContain('UPDATE_CHECK_ENABLED=true');
    expect(el.textContent).toContain('1.3.0');
    expect(el.querySelector('#settings-update-refresh')).toBeNull();
  });

  it('shows the server label verbatim, with the base-release note', () => {
    const el = document.createElement('div');
    renderUpdateStatus(
      el,
      makeStatus({
        currentVersion: '1.3.0+12',
        note: 'Builds between releases are compared by their base release (1.3.0).',
      }),
    );
    expect(el.querySelector('code')?.textContent).toBe('1.3.0+12');
    expect(el.textContent).toContain('compared by their base release (1.3.0)');
  });

  it('renders up-to-date state and binds refresh button', () => {
    const el = document.createElement('div');
    const onRefresh = vi.fn();
    renderUpdateStatus(el, makeStatus(), onRefresh);
    expect(el.textContent).toContain('Up to date');
    expect(el.textContent).toContain('v1.3.0');
    const btn = el.querySelector<HTMLButtonElement>('#settings-update-refresh');
    expect(btn).not.toBeNull();
    btn?.click();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('renders update-available badge with safe external release notes link', () => {
    const el = document.createElement('div');
    renderUpdateStatus(
      el,
      makeStatus({
        latestVersion: '1.4.0',
        updateAvailable: true,
        releaseUrl: 'https://github.com/runnane/elegoo-web/releases/tag/v1.4.0',
      }),
    );
    expect(el.textContent).toContain('Update available: v1.4.0');
    const link = el.querySelector<HTMLAnchorElement>('a');
    expect(link?.getAttribute('href')).toBe(
      'https://github.com/runnane/elegoo-web/releases/tag/v1.4.0',
    );
    expect(link?.getAttribute('rel')).toContain('noopener');
  });

  it('omits non-GitHub release links', () => {
    const el = document.createElement('div');
    renderUpdateStatus(
      el,
      makeStatus({
        latestVersion: '1.4.0',
        updateAvailable: true,
        releaseUrl: 'javascript:alert(1)',
      }),
    );
    expect(el.querySelector('a')).toBeNull();
  });

  it('escapes error strings', () => {
    const el = document.createElement('div');
    renderUpdateStatus(el, makeStatus({ error: '<img src=x onerror=alert(1)>' }));
    expect(el.textContent).toContain('Check failed');
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});

describe('loadUpdateStatus', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('requests ?refresh=1 only when forced', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify(makeStatus()), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const el = document.createElement('div');

    await loadUpdateStatus(el);
    await loadUpdateStatus(el, true);

    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([
      '/api/update',
      '/api/update?refresh=1',
    ]);
    expect(el.textContent).toContain('Up to date');
  });

  it('shows a message when the service answers an error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 500 })),
    );
    const el = document.createElement('div');
    await loadUpdateStatus(el);
    expect(el.textContent).toContain('Could not load update status');
  });
});
