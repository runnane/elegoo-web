/**
 * Forwards the AI monitor's two notices to the push channels, Telegram and the webhook
 * (ELEG-252). Either works alone; `null` means not configured. Apart from `index.ts` so a
 * test can reach the shared cooldown.
 */

import type { EventEmitter } from 'events';
import type { AIAlert, AIHealth } from './ai-monitor.js';
import type { TelegramIntegration } from './telegram.js';
import type { WebhookNotifier } from './webhook-notifier.js';

export function forwardAiNotifications(
  aiMonitor: EventEmitter,
  telegram: Pick<TelegramIntegration, 'sendAIAlert' | 'sendAIDegraded'> | null,
  webhook: Pick<WebhookNotifier, 'notify'> | null,
  cooldownMs: number,
  nowFn: () => number = Date.now,
): void {
  // The monitor already rate-limits `alert` itself (AI_ALERT_COOLDOWN).
  aiMonitor.on('alert', (alert: AIAlert) => {
    void telegram?.sendAIAlert(alert);
    webhook?.notify({ type: 'ai_alert', alert });
  });

  // The monitor emits `degraded` once per episode (on the transition), and only runs
  // during a print, so this is one notice per episode during a print (ELEG-168).
  // A flapping camera starts a new episode each time it recovers, so the same alert
  // cooldown as AI alerts also bounds this notice — one cooldown for both channels.
  let lastDegradedNotice = 0;
  aiMonitor.on('degraded', (health: Pick<AIHealth, 'reason' | 'since'>) => {
    const now = nowFn();
    if (now - lastDegradedNotice < cooldownMs) return;
    lastDegradedNotice = now;
    void telegram?.sendAIDegraded(health);
    webhook?.notify({ type: 'ai_degraded', health });
  });
}
