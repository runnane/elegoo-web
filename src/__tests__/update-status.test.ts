// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { renderUpdateStatus, type UpdateCheckStatus } from '../ui/update-status';

function makeStatus(overrides: Partial<UpdateCheckStatus> = {}): UpdateCheckStatus {
  return {
    enabled: true,
    repo: 'runnane/elegoo-web',
    currentVersion: '1.3.0',
    latestVersion: '1.3.0',
    updateAvailable: false,
    releaseUrl: 'https://github.com/runnane/elegoo-web/releases/tag/v1.3.0',
    publishedAt: '2026-11-20T00:00:00Z',
    checkedAt: '2026-11-28T12:00:00Z',
    error: null,
    ...overrides,
  };
}

describe('renderUpdateStatus', () => {
  it('renders disabled state with opt-in hint and current version', () => {
    const el = document.createElement('div');
    renderUpdateStatus(el, makeStatus({ enabled: false, latestVersion: null, checkedAt: null }));
    expect(el.textContent).toContain('Disabled');
    expect(el.textContent).toContain('UPDATE_CHECK_ENABLED=true');
    expect(el.textContent).toContain('v1.3.0');
    expect(el.querySelector('#settings-update-refresh')).toBeNull();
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

  it('omits non-GitHub release links and escapes error strings', () => {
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

    renderUpdateStatus(
      el,
      makeStatus({
        updateAvailable: false,
        error: '<img src=x onerror=alert(1)>',
      }),
    );
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});
