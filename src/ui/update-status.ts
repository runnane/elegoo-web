/**
 * Read-only update availability section inside Settings.
 *
 * Displays whether a newer GitHub release is available when `UPDATE_CHECK_ENABLED=true`
 * on the server. Never triggers an in-app install or service restart — applying updates
 * stays a host-level operation (`contrib/elegooweb-update.sh` or Docker Compose).
 */

import { escapeHtml, fetchTimeout } from './helpers';

export interface UpdateCheckStatus {
  enabled: boolean;
  repo: string;
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  publishedAt: string | null;
  checkedAt: string | null;
  error: string | null;
}

function isSafeReleaseHref(url: string | null): url is string {
  return typeof url === 'string' && url.startsWith('https://github.com/');
}

function formatVersion(version: string | null): string {
  if (!version) return 'unknown';
  return version.startsWith('v') ? version : `v${version}`;
}

export function renderUpdateStatus(
  container: HTMLElement,
  data: UpdateCheckStatus,
  onRefresh?: () => void,
): void {
  const currentLabel = escapeHtml(formatVersion(data.currentVersion));

  if (!data.enabled) {
    container.innerHTML = `
      <div class="settings-telegram-row">
        <span class="ai-config-off">Disabled</span>
        <span class="settings-hint">Current version: <code>${currentLabel}</code>. Set <code>UPDATE_CHECK_ENABLED=true</code> in <code>.env</code> to check GitHub releases (read-only).</span>
      </div>
    `;
    return;
  }

  let statusHtml: string;
  if (data.updateAvailable && data.latestVersion) {
    const latestLabel = escapeHtml(formatVersion(data.latestVersion));
    const linkHtml = isSafeReleaseHref(data.releaseUrl)
      ? ` <a href="${escapeHtml(data.releaseUrl)}" target="_blank" rel="noopener noreferrer">Release notes</a>`
      : '';
    statusHtml = `
      <div class="settings-telegram-row">
        <span class="ai-config-on">Update available: ${latestLabel}</span>
        <span class="settings-hint">Running <code>${currentLabel}</code>.${linkHtml}</span>
      </div>
    `;
  } else if (data.error) {
    statusHtml = `
      <div class="settings-telegram-row">
        <span class="ai-config-off">Check failed</span>
        <span class="settings-hint">${escapeHtml(data.error)} (running <code>${currentLabel}</code>)</span>
      </div>
    `;
  } else {
    statusHtml = `
      <div class="settings-telegram-row">
        <span class="ai-config-on">Up to date</span>
        <span class="settings-hint">Running <code>${currentLabel}</code>${
          data.latestVersion
            ? ` (latest: <code>${escapeHtml(formatVersion(data.latestVersion))}</code>)`
            : ''
        }</span>
      </div>
    `;
  }

  const checkedHint = data.checkedAt
    ? `<div class="settings-hint">Last checked: ${escapeHtml(new Date(data.checkedAt).toLocaleString())}</div>`
    : '';

  container.innerHTML = `
    ${statusHtml}
    ${checkedHint}
    <div class="settings-actions">
      <button id="settings-update-refresh" class="btn btn-sm btn-ghost">Check now</button>
    </div>
  `;

  if (onRefresh) {
    container.querySelector('#settings-update-refresh')?.addEventListener('click', onRefresh);
  }
}

export async function loadUpdateStatus(container: HTMLElement, force = false): Promise<void> {
  try {
    const url = force ? '/api/update?refresh=1' : '/api/update';
    const res = await fetchTimeout(url);
    if (!res.ok) {
      container.innerHTML = '<span class="settings-hint">Could not load update status</span>';
      return;
    }
    const data = (await res.json()) as UpdateCheckStatus;
    renderUpdateStatus(container, data, () => {
      void loadUpdateStatus(container, true);
    });
  } catch {
    container.innerHTML = '<span class="settings-hint">Could not reach service</span>';
  }
}
