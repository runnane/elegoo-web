/**
 * Read-only webhook row inside Settings (ELEG-252): whether one is configured, whether it is
 * signed, and how the last delivery went. The URL is set on the host and never shown here.
 */

import { escapeHtml, fetchTimeout } from './helpers';

/** Mirrors `WebhookStatus` in `src/server/webhook-notifier.ts` (`GET /api/config/webhook`). */
export interface WebhookStatus {
  enabled: boolean;
  signed: boolean;
  lastDelivery: { at: string; ok: boolean; status: number | null } | null;
}

function lastDeliveryHtml(last: WebhookStatus['lastDelivery']): string {
  if (!last) return '<span class="settings-hint">Nothing sent since the service started</span>';
  const answer = last.status === null ? 'no answer' : `HTTP ${last.status}`;
  return `
    <span class="${last.ok ? 'ai-config-on' : 'ai-config-off'}">${last.ok ? 'Delivered' : 'Failed'}</span>
    <span class="settings-hint">${escapeHtml(`${new Date(last.at).toLocaleString()} (${answer})`)}</span>
  `;
}

export function renderWebhookStatus(container: HTMLElement, data: WebhookStatus): void {
  if (!data.enabled) {
    container.innerHTML = `
      <div class="settings-telegram-row">
        <span class="ai-config-off">Disabled</span>
        <span class="settings-hint">Set <code>WEBHOOK_URL</code> in <code>.env</code></span>
      </div>
    `;
    return;
  }
  container.innerHTML = `
    <div class="settings-telegram-row">
      <span class="ai-config-on">Enabled</span>
      <span class="settings-hint">${data.signed ? 'Signed' : 'Not signed'}. Last delivery:</span>
      ${lastDeliveryHtml(data.lastDelivery)}
    </div>
  `;
}

export async function loadWebhookStatus(container: HTMLElement): Promise<void> {
  try {
    const res = await fetchTimeout('/api/config/webhook');
    if (!res.ok) {
      container.innerHTML = '<span class="settings-hint">Could not load webhook status</span>';
      return;
    }
    renderWebhookStatus(container, (await res.json()) as WebhookStatus);
  } catch {
    container.innerHTML = '<span class="settings-hint">Could not reach service</span>';
  }
}
