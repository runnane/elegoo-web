/**
 * Read-only update availability section inside Settings.
 *
 * Displays whether a newer GitHub release is available when `UPDATE_CHECK_ENABLED=true`
 * on the server. Never triggers an in-app install or service restart: applying an update
 * stays a host-level operation.
 *
 * Originally contributed in PR #251 (ELEG-217).
 */

import { escapeHtml, fetchTimeout } from './helpers';

/** Mirrors `UpdateCheckStatus` in `src/server/update-check.ts` (the `GET /api/update` body). */
export interface UpdateCheckStatus {
  enabled: boolean;
  repo: string;
  /** Display label of the running build, as the rest of the app shows it. */
  currentVersion: string | null;
  /** The bare package version the comparison is made on. */
  comparedVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  publishedAt: string | null;
  checkedAt: string | null;
  error: string | null;
  /** Set when the running build is compared by its base release. */
  note?: string | null;
}

function isSafeReleaseHref(url: string | null): url is string {
  return typeof url === 'string' && url.startsWith('https://github.com/');
}

/** A release tag, `v`-prefixed once. */
function formatRelease(version: string | null): string {
  if (!version) return 'unknown';
  return version.startsWith('v') ? version : `v${version}`;
}

export function renderUpdateStatus(
  container: HTMLElement,
  data: UpdateCheckStatus,
  onRefresh?: () => void,
): void {
  // The running build is shown exactly as the server labels it, matching the rest of the app.
  const currentLabel = escapeHtml(data.currentVersion ?? 'unknown');
  const noteHtml = data.note ? `<div class="settings-hint">${escapeHtml(data.note)}</div>` : '';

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
    const latestLabel = escapeHtml(formatRelease(data.latestVersion));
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
            ? ` (latest: <code>${escapeHtml(formatRelease(data.latestVersion))}</code>)`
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
    ${noteHtml}
    ${checkedHint}
    <div class="settings-actions">
      <button id="settings-update-refresh" class="btn btn-sm btn-ghost">Check now</button>
    </div>
  `;

  if (onRefresh) {
    container.querySelector('#settings-update-refresh')?.addEventListener('click', onRefresh);
  }
}

/**
 * `GET /api/update` is an open read like the other GETs, so it goes through `fetchTimeout`
 * without the API key (see `api-key.ts`: reads do not send it).
 */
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
