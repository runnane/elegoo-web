/**
 * Webhook status and test trigger inside Settings (ELEG-252): whether one is configured,
 * which payload format is active, whether it is signed, and how the last delivery went.
 * The URL is set on the host and never shown here.
 */

import { apiWrite } from './api-key';
import { escapeHtml, fetchTimeout } from './helpers';
import { toast } from './toast';

export type WebhookFormat = 'json' | 'discord' | 'slack' | 'text';

/** Mirrors `WebhookStatus` in `src/server/webhook-notifier.ts` (`GET /api/config/webhook`). */
export interface WebhookStatus {
  enabled: boolean;
  format: WebhookFormat | null;
  signed: boolean;
  lastDelivery: { at: string; ok: boolean; status: number | null } | null;
}

const FORMAT_LABELS: Record<WebhookFormat, string> = {
  json: 'JSON',
  discord: 'Discord',
  slack: 'Slack',
  text: 'Plain text',
};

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
  const formatLabel = data.format ? (FORMAT_LABELS[data.format] ?? data.format) : 'JSON';
  container.innerHTML = `
    <div class="settings-telegram-row">
      <span class="ai-config-on">Enabled</span>
      <span class="settings-hint">${escapeHtml(formatLabel)} · ${data.signed ? 'Signed' : 'Not signed'}. Last delivery:</span>
      ${lastDeliveryHtml(data.lastDelivery)}
      <button type="button" class="btn-sm" id="settings-webhook-test-btn">Send test</button>
    </div>
  `;
  const btn = container.querySelector<HTMLButtonElement>('#settings-webhook-test-btn');
  if (btn) {
    btn.addEventListener('click', () => {
      void sendWebhookTest(container, btn);
    });
  }
}

async function sendWebhookTest(container: HTMLElement, btn: HTMLButtonElement): Promise<void> {
  btn.disabled = true;
  btn.textContent = 'Sending...';
  try {
    const res = await apiWrite('/api/config/webhook/test', { method: 'POST' });
    if (res.status === 401) return;
    if (res.status === 429) {
      toast('Wait a few seconds before sending another test notification', 'error');
      return;
    }
    if (!res.ok) {
      toast('Could not send test notification', 'error');
      return;
    }
    const body = (await res.json()) as { ok: boolean; status: number | null };
    if (body.ok) {
      toast(
        body.status !== null
          ? `Test webhook delivered (HTTP ${body.status})`
          : 'Test webhook delivered',
        'success',
      );
    } else {
      const detail = body.status === null ? 'no answer' : `HTTP ${body.status}`;
      toast(`Test webhook failed (${detail})`, 'error');
    }
    await loadWebhookStatus(container);
  } catch {
    toast('Could not reach service', 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Send test';
  }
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
