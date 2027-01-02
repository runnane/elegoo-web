/** Settings panel — persistent card layout + Telegram config */

import { $, escapeAttr, escapeHtml, fetchTimeout } from './helpers';
import { type CardLayout, CARD_NAMES, defaultCardLayout, normaliseCardLayout } from './card-layout';
import { toast } from './toast';
import { confirmDialog } from './confirm-dialog';
import { renderSpoolCalc } from './spool-calc';
import { renderHelp } from './help';
import { getThemeChoice, setThemeChoice, isThemeChoice } from './theme';
import { playAlert } from './alert-sound';
import { notifySupport, requestNotifyPermission } from './notify-desktop';
import { refreshTimestamps } from './relative-time';
import { loadUISettings, saveUISettings } from './ui-settings';
import { mountPrinterPresets } from './printer-presets';
import { syncMobileNavWithTab, tagMobileCards } from './mobile-nav';
import { syncTabHash } from './tab-route';
import { API_KEY_SECTION, apiWrite, getApiKey, setApiKey } from './api-key';
import { loadUpdateStatus } from './update-status';
import { loadWebhookStatus } from './webhook-status';

const STORAGE_KEY = 'elegoo-web-card-layout';

// ---- Card layout settings (localStorage) ----
//
// What the layout *is* lives in `card-layout.ts`, free of DOM and storage so it can be
// unit-tested (ELEG-44). This half owns persistence and the DOM.

function loadCardLayout(): CardLayout {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return normaliseCardLayout(JSON.parse(raw));
  } catch {
    /* unreadable or malformed — fall through to the defaults */
  }
  return defaultCardLayout();
}

function saveCardLayout(layout: CardLayout): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
}

let currentLayout = loadCardLayout();

/** Toggle a card's collapsed state */
export function toggleCardCollapse(cardId: string): void {
  const idx = currentLayout.collapsed.indexOf(cardId);
  if (idx >= 0) {
    currentLayout.collapsed.splice(idx, 1);
  } else {
    currentLayout.collapsed.push(cardId);
  }
  const card = document.getElementById(cardId);
  if (card) card.classList.toggle('collapsed', currentLayout.collapsed.includes(cardId));
  saveCardLayout(currentLayout);
}

/** Apply card order, panel assignment, visibility, and collapse to the DOM */
export function applyCardLayout(): void {
  const sidebar = document.getElementById('dashboard-sidebar');
  const main = document.getElementById('dashboard-main');
  if (!sidebar || !main) return;

  // Backfilling a newly added card used to happen here, on the in-memory copy only —
  // so the settings panel, which re-reads from storage, never saw it. It is part of
  // `normaliseCardLayout` now, which both paths go through (ELEG-44).

  // Move cards into sidebar in order
  for (const id of currentLayout.sidebar) {
    const card = document.getElementById(id);
    if (card) {
      sidebar.appendChild(card);
      card.style.display = currentLayout.hidden.includes(id) ? 'none' : '';
      card.classList.toggle('collapsed', currentLayout.collapsed.includes(id));
    }
  }

  // Move cards into main in order
  for (const id of currentLayout.main) {
    const card = document.getElementById(id);
    if (card) {
      main.appendChild(card);
      card.style.display = currentLayout.hidden.includes(id) ? 'none' : '';
      card.classList.toggle('collapsed', currentLayout.collapsed.includes(id));
    }
  }

  // Bind collapse toggle on card headers (idempotent via data attribute)
  const allCards = [...sidebar.children, ...main.children] as HTMLElement[];
  for (const card of allCards) {
    if (!card.id || card.dataset.collapseInit) continue;
    card.dataset.collapseInit = '1';
    const header =
      (card.querySelector('.card-header, .card-head, .files-header, .log-header') as HTMLElement) ||
      (card.querySelector('h3') as HTMLElement);
    if (!header) continue;
    header.style.cursor = 'pointer';
    header.addEventListener('click', (e) => {
      // Don't collapse when clicking buttons/inputs/selects inside the header
      const t = e.target as HTMLElement;
      if (t.closest('button, input, select, label, a, .toggle')) return;
      toggleCardCollapse(card.id);
    });
  }

  // Tag cards with their mobile section (an inert data attribute above 800px)
  tagMobileCards();
}

// ---- Settings Tab ----

let settingsRendered = false;

/** Switch to the Settings tab */
export function openSettings(): void {
  switchToTab('settings');
  renderSettingsContent();
}

/** Switch between main tabs (dashboard / settings / tools / help / debug) */
export function switchToTab(tab: 'dashboard' | 'settings' | 'tools' | 'help' | 'debug'): void {
  const connectDialog = document.getElementById('connect-dialog');
  const dashboard = document.getElementById('dashboard');
  const settingsPage = document.getElementById('settings-tab-content');
  const toolsPage = document.getElementById('tools-tab-content');
  const helpPage = document.getElementById('help-tab-content');
  const debugPage = document.getElementById('debug-tab-content');
  const tabs = document.querySelectorAll('.main-tab');

  if (!dashboard || !settingsPage) return;

  syncTabHash(tab);

  tabs.forEach((t) => {
    const el = t as HTMLElement;
    el.classList.toggle('active', el.dataset.tab === tab);
  });

  // Hide all pages first
  settingsPage.classList.add('hidden');
  toolsPage?.classList.add('hidden');
  helpPage?.classList.add('hidden');
  debugPage?.classList.add('hidden');
  dashboard.classList.add('hidden');
  connectDialog?.classList.add('hidden');

  if (tab === 'dashboard') {
    // Show dashboard (or connect dialog if not yet connected)
    if (dashboard.dataset.connected !== 'true' && connectDialog) {
      connectDialog.classList.remove('hidden');
    } else {
      dashboard.classList.remove('hidden');
    }
  } else if (tab === 'settings') {
    settingsPage.classList.remove('hidden');
    renderSettingsContent();
  } else if (tab === 'tools') {
    toolsPage?.classList.remove('hidden');
    renderSpoolCalc();
  } else if (tab === 'help') {
    helpPage?.classList.remove('hidden');
    renderHelp();
  } else if (tab === 'debug') {
    debugPage?.classList.remove('hidden');
  }

  syncMobileNavWithTab(tab);
}

/** Render settings content into the settings page (called on tab switch) */
export function renderSettingsContent(): void {
  const content = document.getElementById('settings-content');
  if (!content) return;
  if (settingsRendered) return;
  settingsRendered = true;

  buildSettingsHTML(content);
}

function buildSettingsHTML(content: HTMLElement): void {
  currentLayout = loadCardLayout();

  // Build card list grouped by panel
  function buildCardRows(cards: string[], panel: 'sidebar' | 'main'): string {
    return cards
      .map((id) => {
        const name = CARD_NAMES[id] || id;
        const isHidden = currentLayout.hidden.includes(id);
        return `
        <div class="settings-card-row" data-card-id="${id}" data-panel="${panel}">
          <span class="settings-drag-handle" title="Drag to reorder">⠿</span>
          <label class="settings-card-label">
            <input type="checkbox" class="settings-card-visible" data-card-id="${id}" ${isHidden ? '' : 'checked'}>
            <span>${escapeHtml(name)}</span>
          </label>
          <select class="settings-card-panel log-select" data-card-id="${id}">
            <option value="sidebar" ${panel === 'sidebar' ? 'selected' : ''}>Sidebar</option>
            <option value="main" ${panel === 'main' ? 'selected' : ''}>Main</option>
          </select>
          <span class="settings-card-move">
            <button class="btn btn-sm btn-ghost settings-move-up" data-card-id="${id}" data-panel="${panel}" title="Move up">▲</button>
            <button class="btn btn-sm btn-ghost settings-move-down" data-card-id="${id}" data-panel="${panel}" title="Move down">▼</button>
          </span>
        </div>
      `;
      })
      .join('');
  }

  content.innerHTML = `
    <section class="settings-section">
      <h3>Appearance</h3>
      <p class="settings-hint">Auto follows your operating system's light/dark setting.</p>
      <div class="settings-row">
        <label for="settings-theme">Theme</label>
        <select id="settings-theme" class="log-select">
          <option value="auto">Auto</option>
          <option value="dark">Dark</option>
          <option value="light">Light</option>
        </select>
      </div>
      <p class="settings-hint">Relative log timestamps read as &ldquo;2m ago&rdquo; instead of a clock. The exact time stays on hover. Absolute is the default, because it is what you need when comparing against <code>journalctl</code>, the printer&rsquo;s display or someone else&rsquo;s screenshot.</p>
      <div class="settings-row">
        <label for="settings-relative-time">Relative log timestamps</label>
        <input type="checkbox" id="settings-relative-time">
      </div>
    </section>

    <section class="settings-section">
      <h3>Alerts</h3>
      <p class="settings-hint">Play a sound when a print finishes, fails, or hits a critical error. Off by default. Only events arriving live make a sound — reconnecting never replays old ones.</p>
      <div class="settings-row">
        <label for="settings-alert-sound">Audible alerts</label>
        <input type="checkbox" id="settings-alert-sound">
      </div>
      <div class="settings-row">
        <label for="settings-alert-volume">Volume</label>
        <input type="range" id="settings-alert-volume" min="0" max="100" step="5">
      </div>
      <div class="settings-actions">
        <button id="settings-alert-test" class="btn btn-sm btn-ghost">Test sound</button>
      </div>
      <div id="settings-alert-status" class="settings-hint"></div>

      <p class="settings-hint">A desktop notification for the same events — it survives a backgrounded tab better than sound, but needs an explicit permission grant and a secure connection (HTTPS or <code>localhost</code>).</p>
      <div class="settings-row">
        <label for="settings-notify-desktop">Desktop notifications</label>
        <input type="checkbox" id="settings-notify-desktop">
      </div>
      <div class="settings-actions">
        <button id="settings-notify-permission" class="btn btn-sm btn-ghost">Enable notifications</button>
      </div>
      <div id="settings-notify-status" class="settings-hint"></div>
    </section>

    <section class="settings-section">
      <h3>Panel Layout</h3>
      <p class="settings-hint">Assign cards to the sidebar (always-visible) or main area. Reorder within each panel.</p>
      <h4 class="settings-panel-heading">Sidebar</h4>
      <div id="settings-card-list-sidebar" class="settings-card-list">
        ${buildCardRows(currentLayout.sidebar, 'sidebar')}
      </div>
      <h4 class="settings-panel-heading">Main Area</h4>
      <div id="settings-card-list-main" class="settings-card-list">
        ${buildCardRows(currentLayout.main, 'main')}
      </div>
      <div class="settings-actions">
        <button id="settings-reset-layout" class="btn btn-sm btn-ghost">Reset to default</button>
      </div>
    </section>

    <section class="settings-section">
      <h3>${API_KEY_SECTION}</h3>
      <p class="settings-hint">The service's <code>SERVICE_API_KEY</code>. When the service has one set, uploads, the print queue, settings changes and other writes need it; viewing does not. Stored in this browser only.</p>
      <div class="settings-row">
        <label for="settings-api-key">${API_KEY_SECTION}</label>
        <input type="password" id="settings-api-key" class="log-select" autocomplete="off" spellcheck="false">
      </div>
      <div class="settings-actions">
        <button id="settings-api-key-save" class="btn btn-sm btn-ghost">Save key</button>
        <button id="settings-api-key-clear" class="btn btn-sm btn-ghost">Clear</button>
      </div>
    </section>

    <section class="settings-section">
      <h3>Printer connections</h3>
      <p class="settings-hint">Saved printer addresses. The service talks to one printer at a time: switching disconnects from the current one and clears its charts, layer times and event log. <code>PRINTER_IP</code> is always the default entry.</p>
      <div id="settings-printer-presets"></div>
    </section>

    <section class="settings-section">
      <h3>Telegram</h3>
      <div id="settings-telegram" class="settings-telegram">
        <p class="settings-hint">Telegram settings are configured via environment variables in <code>.env</code> and require a service restart.</p>
        <div id="settings-telegram-status"></div>
      </div>
    </section>

    <section class="settings-section">
      <h3>Webhook</h3>
      <p class="settings-hint">Sends print events and AI alerts as JSON, Discord embeds, Slack-compatible messages, or plain text. Configured via environment variables in <code>.env</code>; requires a service restart.</p>
      <div id="settings-webhook-status">
        <div class="settings-hint">Loading...</div>
      </div>
    </section>

    <section class="settings-section">
      <h3>AI Local Labels</h3>
      <p class="settings-hint">Customize the CLIP/SigLIP classification labels, their severity types, and detection thresholds.</p>
      <div id="settings-ai-labels">
        <div class="settings-hint">Loading...</div>
      </div>
    </section>

    <section class="settings-section">
      <h3>Updates</h3>
      <p class="settings-hint">Read-only check against GitHub releases. Updates are never installed from inside the web app &mdash; update on the host: <code>docker compose pull &amp;&amp; docker compose up -d</code>, or re-run <code>contrib/install.sh</code>.</p>
      <div id="settings-update-status">
        <div class="settings-hint">Loading...</div>
      </div>
    </section>
  `;

  const presetsRoot = document.getElementById('settings-printer-presets');
  if (presetsRoot) mountPrinterPresets(presetsRoot);

  // ---- API key (ELEG-139) ---- set through .value, never interpolated into the HTML.
  const apiKeyInput = content.querySelector('#settings-api-key') as HTMLInputElement | null;
  if (apiKeyInput) {
    apiKeyInput.value = getApiKey();
    content.querySelector('#settings-api-key-save')?.addEventListener('click', () => {
      setApiKey(apiKeyInput.value);
      apiKeyInput.value = getApiKey();
      toast(getApiKey() ? 'API key saved' : 'API key cleared', 'success');
    });
    content.querySelector('#settings-api-key-clear')?.addEventListener('click', () => {
      setApiKey('');
      apiKeyInput.value = '';
      toast('API key cleared', 'success');
    });
  }

  // Bind card visibility toggles
  content.querySelectorAll('.settings-card-visible').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const input = e.target as HTMLInputElement;
      const cardId = input.dataset.cardId!;
      if (input.checked) {
        currentLayout.hidden = currentLayout.hidden.filter((h) => h !== cardId);
      } else {
        if (!currentLayout.hidden.includes(cardId)) {
          currentLayout.hidden.push(cardId);
        }
      }
      saveCardLayout(currentLayout);
      applyCardLayout();
    });
  });

  // Bind panel (sidebar/main) selector
  content.querySelectorAll('.settings-card-panel').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const select = e.target as HTMLSelectElement;
      const cardId = select.dataset.cardId!;
      const newPanel = select.value as 'sidebar' | 'main';
      // Remove from current panel
      currentLayout.sidebar = currentLayout.sidebar.filter((id) => id !== cardId);
      currentLayout.main = currentLayout.main.filter((id) => id !== cardId);
      // Add to new panel
      if (newPanel === 'sidebar') {
        currentLayout.sidebar.push(cardId);
      } else {
        currentLayout.main.push(cardId);
      }
      saveCardLayout(currentLayout);
      applyCardLayout();
      settingsRendered = false;
      renderSettingsContent();
    });
  });

  // Bind move up/down buttons (works within the card's current panel)
  content.querySelectorAll('.settings-move-up').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cardId = (btn as HTMLElement).dataset.cardId!;
      const panel = (btn as HTMLElement).dataset.panel as 'sidebar' | 'main';
      const list = panel === 'sidebar' ? currentLayout.sidebar : currentLayout.main;
      const idx = list.indexOf(cardId);
      if (idx > 0) {
        [list[idx - 1], list[idx]] = [list[idx], list[idx - 1]];
        saveCardLayout(currentLayout);
        applyCardLayout();
        settingsRendered = false;
        renderSettingsContent();
      }
    });
  });

  content.querySelectorAll('.settings-move-down').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cardId = (btn as HTMLElement).dataset.cardId!;
      const panel = (btn as HTMLElement).dataset.panel as 'sidebar' | 'main';
      const list = panel === 'sidebar' ? currentLayout.sidebar : currentLayout.main;
      const idx = list.indexOf(cardId);
      if (idx < list.length - 1) {
        [list[idx], list[idx + 1]] = [list[idx + 1], list[idx]];
        saveCardLayout(currentLayout);
        applyCardLayout();
        settingsRendered = false;
        renderSettingsContent();
      }
    });
  });

  // Reset button
  const themeSelect = content.querySelector('#settings-theme') as HTMLSelectElement | null;
  if (themeSelect) {
    themeSelect.value = getThemeChoice();
    themeSelect.addEventListener('change', () => {
      if (isThemeChoice(themeSelect.value)) setThemeChoice(themeSelect.value);
    });
  }

  // ---- Relative log timestamps (ELEG-45) ----
  const relTime = content.querySelector('#settings-relative-time') as HTMLInputElement | null;
  if (relTime) {
    relTime.checked = loadUISettings().relativeTimestamps;
    relTime.addEventListener('change', () => {
      saveUISettings({ relativeTimestamps: relTime.checked });
      // Apply immediately rather than waiting up to a second for the next tick — and
      // note this rewrites the existing spans in place, so the log is not re-rendered
      // and the scroll position and expanded rows survive the switch.
      refreshTimestamps();
    });
  }

  // ---- Audible alerts (ELEG-46) ----
  const alertToggle = content.querySelector('#settings-alert-sound') as HTMLInputElement | null;
  const alertVolume = content.querySelector('#settings-alert-volume') as HTMLInputElement | null;
  const alertTest = content.querySelector('#settings-alert-test') as HTMLButtonElement | null;
  const alertStatus = content.querySelector('#settings-alert-status') as HTMLElement | null;

  if (alertToggle && alertVolume) {
    const settings = loadUISettings();
    alertToggle.checked = settings.alertSound;
    alertVolume.value = String(Math.round(settings.alertVolume * 100));

    alertToggle.addEventListener('change', () => {
      saveUISettings({ alertSound: alertToggle.checked });
    });
    alertVolume.addEventListener('change', () => {
      saveUISettings({ alertVolume: Number(alertVolume.value) / 100 });
    });
  }

  if (alertTest && alertStatus) {
    alertTest.addEventListener('click', async () => {
      // The test button exists because otherwise the only way to find out whether this
      // works is to wait for a failed print (ELEG-46). It reports the blocked state
      // explicitly rather than appearing to do nothing.
      const state = await playAlert('success');
      if (state === 'blocked') {
        alertStatus.textContent =
          'The browser is blocking audio for this page. Interact with the page (click anywhere), then try again.';
      } else if (state === 'unsupported') {
        alertStatus.textContent = 'This browser has no Web Audio support, so alerts cannot play.';
      } else {
        alertStatus.textContent = 'Played.';
      }
    });
  }

  // ---- Desktop notifications (ELEG-84) ----
  const notifyToggle = content.querySelector('#settings-notify-desktop') as HTMLInputElement | null;
  const notifyPermBtn = content.querySelector(
    '#settings-notify-permission',
  ) as HTMLButtonElement | null;
  const notifyStatus = content.querySelector('#settings-notify-status') as HTMLElement | null;

  function renderNotifyStatus(): void {
    if (!notifyStatus) return;
    const state = notifySupport();
    switch (state) {
      case 'insecure':
        notifyStatus.textContent =
          'Desktop notifications need a secure connection (HTTPS or localhost) — this page is loaded over plain HTTP, so they are unavailable here.';
        break;
      case 'unsupported':
        notifyStatus.textContent = 'This browser has no Notifications API support.';
        break;
      case 'denied':
        notifyStatus.textContent =
          'Notifications are blocked for this site. Allow them in the browser’s site settings, then reload the page.';
        break;
      case 'granted':
        notifyStatus.textContent = 'Notifications are enabled.';
        break;
      default:
        notifyStatus.textContent = 'Click “Enable notifications” to grant permission.';
    }
    if (notifyPermBtn) {
      notifyPermBtn.disabled =
        state === 'insecure' || state === 'unsupported' || state === 'granted';
    }
  }

  if (notifyToggle) {
    notifyToggle.checked = loadUISettings().notifyDesktop;
    notifyToggle.addEventListener('change', () => {
      saveUISettings({ notifyDesktop: notifyToggle.checked });
    });
  }
  if (notifyPermBtn) {
    // Permission is requested only from this click — never on page load (ELEG-84).
    notifyPermBtn.addEventListener('click', async () => {
      await requestNotifyPermission();
      renderNotifyStatus();
    });
  }
  renderNotifyStatus();

  content.querySelector('#settings-reset-layout')?.addEventListener('click', async () => {
    // Confirmed because it discards arranging work and cannot be undone. Scoped to the
    // layout key alone: chart resolution, log filters and camera selection live in a
    // separate store (`ui-settings.ts`) and are untouched — which is the whole reason
    // to have this rather than telling people to clear site data (ELEG-44).
    const ok = await confirmDialog(
      'Reset the dashboard layout to its default?\n\n' +
        'Card order, panel assignment, and hidden and collapsed cards are all restored. ' +
        'Other settings — chart resolution, log filters, camera selection — are kept.',
      { title: 'Reset layout', confirmLabel: 'Reset layout', danger: true },
    );
    if (!ok) return;
    currentLayout = defaultCardLayout();
    saveCardLayout(currentLayout);
    applyCardLayout();
    settingsRendered = false;
    renderSettingsContent();
    toast('Layout reset to default', 'success');
  });

  // Load telegram status
  loadTelegramStatus();
  // Load read-only webhook status (ELEG-252)
  const webhookRoot = $('settings-webhook-status');
  if (webhookRoot) void loadWebhookStatus(webhookRoot);
  // Load AI label configs
  loadAILabels();
  // Load read-only update status (ELEG-217)
  const updateRoot = $('settings-update-status');
  if (updateRoot) void loadUpdateStatus(updateRoot);
}

async function loadTelegramStatus(): Promise<void> {
  const container = $('settings-telegram-status');
  if (!container) return;

  try {
    const res = await fetchTimeout('/api/config/telegram');
    if (!res.ok) {
      container.innerHTML = '<span class="settings-hint">Could not load Telegram config</span>';
      return;
    }
    const data = (await res.json()) as {
      enabled: boolean;
      chatId: string;
      progressInterval: number;
      botUsername?: string;
    };

    if (!data.enabled) {
      container.innerHTML = `
        <div class="settings-telegram-row">
          <span class="ai-config-off">Disabled</span>
          <span class="settings-hint">Set <code>TELEGRAM_BOT_TOKEN</code> and <code>TELEGRAM_CHAT_ID</code> in <code>.env</code></span>
        </div>
      `;
      return;
    }

    container.innerHTML = `
      <div class="settings-telegram-row">
        <span class="ai-config-on">Enabled</span>
        ${data.botUsername ? `<span class="settings-hint">Bot: @${data.botUsername}</span>` : ''}
      </div>
      <div class="settings-telegram-field">
        <label>Chat ID</label>
        <input type="text" class="settings-input" value="${data.chatId}" disabled>
      </div>
      <div class="settings-telegram-field">
        <label>Progress interval</label>
        <div class="settings-input-row">
          <input type="number" id="settings-tg-progress" class="settings-input" value="${data.progressInterval}" min="5" max="50" step="5">
          <span class="settings-hint">%</span>
          <button id="settings-tg-save" class="btn btn-sm btn-primary">Save</button>
        </div>
      </div>
    `;

    container.querySelector('#settings-tg-save')?.addEventListener('click', async () => {
      const input = container.querySelector('#settings-tg-progress') as HTMLInputElement;
      const val = parseInt(input.value, 10);
      if (isNaN(val) || val < 5 || val > 50) {
        toast('Invalid interval (5-50)', 'error');
        return;
      }
      try {
        const saveRes = await apiWrite('/api/config/telegram', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ progressInterval: val }),
        });
        if (saveRes.ok) {
          toast('Telegram settings saved', 'success');
        } else {
          toast('Failed to save', 'error');
        }
      } catch {
        toast('Network error', 'error');
      }
    });
  } catch {
    container.innerHTML = '<span class="settings-hint">Could not reach service</span>';
  }
}

// ---- AI Label Configuration ----

interface AILabelConfig {
  label: string;
  issueType: string;
  severity: 'ok' | 'warning' | 'critical';
  warnThreshold: number;
  critThreshold: number;
  group: string;
}

async function loadAILabels(): Promise<void> {
  const container = $('settings-ai-labels');
  if (!container) return;

  try {
    const res = await fetchTimeout('/api/config/ai-labels');
    if (!res.ok) {
      container.innerHTML = '<span class="settings-hint">Could not load AI label config</span>';
      return;
    }
    const data = (await res.json()) as { labels: AILabelConfig[]; enabled: boolean };

    if (!data.enabled) {
      container.innerHTML = `
        <div class="settings-hint">AI local classification is not enabled. Set <code>AI_ENABLED=true</code> and <code>AI_LOCAL_ENABLED=true</code> in <code>.env</code>.</div>
      `;
      return;
    }

    renderAILabelEditor(container, data.labels);
  } catch {
    container.innerHTML = '<span class="settings-hint">Could not reach service</span>';
  }
}

function renderAILabelEditor(container: HTMLElement, labels: AILabelConfig[]): void {
  const rows = labels
    .map((lc, idx) => {
      const sevOpts = ['ok', 'warning', 'critical']
        .map(
          (s) =>
            `<option value="${s}" ${lc.severity === s ? 'selected' : ''}>${s.toUpperCase()}</option>`,
        )
        .join('');
      const groupOpts = [
        'Print in Progress',
        'Spaghetti/Failure',
        'Empty Bed',
        'Paused/Stopped',
        'Other',
      ]
        .map((g) => `<option value="${g}" ${lc.group === g ? 'selected' : ''}>${g}</option>`)
        .join('');
      return `
      <div class="ai-label-config-row" data-idx="${idx}">
        <div class="ai-label-config-field ai-label-config-label">
          <label>Label</label>
          <textarea class="settings-input ai-lc-label" rows="3" data-idx="${idx}" title="${escapeAttr(lc.label)}">${escapeHtml(lc.label)}</textarea>
        </div>
        <div class="ai-label-config-field">
          <label>Issue Type</label>
          <input type="text" class="settings-input ai-lc-issue" value="${escapeAttr(lc.issueType)}" data-idx="${idx}" placeholder="e.g. spaghetti">
        </div>
        <div class="ai-label-config-field">
          <label>Group</label>
          <select class="settings-input ai-lc-group" data-idx="${idx}">${groupOpts}</select>
        </div>
        <div class="ai-label-config-field">
          <label>Severity</label>
          <select class="settings-input ai-lc-severity" data-idx="${idx}">${sevOpts}</select>
        </div>
        <div class="ai-label-config-field ai-label-config-num">
          <label>Warn @</label>
          <input type="number" class="settings-input ai-lc-warn" value="${Number(lc.warnThreshold)}" data-idx="${idx}" min="0" max="1" step="0.05">
        </div>
        <div class="ai-label-config-field ai-label-config-num">
          <label>Crit @</label>
          <input type="number" class="settings-input ai-lc-crit" value="${Number(lc.critThreshold)}" data-idx="${idx}" min="0" max="1" step="0.05">
        </div>
        <div class="ai-label-config-field ai-label-config-delete">
          <label>&nbsp;</label>
          <button class="btn btn-sm btn-ghost ai-lc-delete" data-idx="${idx}" title="Delete this label">✕</button>
        </div>
      </div>
    `;
    })
    .join('');

  container.innerHTML = `
    <div class="ai-label-config-list">${rows}</div>
    <div class="settings-actions">
      <button id="ai-labels-add" class="btn btn-sm btn-ghost">➕ Add Label</button>
      <button id="ai-labels-save" class="btn btn-sm btn-primary">Save Labels</button>
      <button id="ai-labels-reset" class="btn btn-sm btn-ghost">Reset to Defaults</button>
    </div>
  `;

  // Delete label buttons
  container.querySelectorAll('.ai-lc-delete').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = parseInt((btn as HTMLElement).dataset.idx!, 10);
      const current = collectLabelConfigs(container);
      if (!current) return;
      current.splice(idx, 1);
      renderAILabelEditor(container, current);
    });
  });

  // Add label button
  container.querySelector('#ai-labels-add')?.addEventListener('click', () => {
    const current = collectLabelConfigs(container);
    if (!current) return;
    current.push({
      label: '',
      issueType: 'ok',
      severity: 'ok',
      warnThreshold: 0.5,
      critThreshold: 0.8,
      group: 'Other',
    });
    renderAILabelEditor(container, current);
  });

  container.querySelector('#ai-labels-save')?.addEventListener('click', async () => {
    const updated = collectLabelConfigs(container);
    if (!updated) return;
    if (updated.length === 0) {
      toast('Add at least one label', 'error');
      return;
    }
    const emptyIdx = updated.findIndex((l) => !l.label);
    if (emptyIdx >= 0) {
      toast(`Label ${emptyIdx + 1} cannot be empty`, 'error');
      return;
    }
    try {
      const res = await apiWrite('/api/config/ai-labels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ labels: updated }),
      });
      if (res.ok) {
        toast('AI label config saved', 'success');
      } else {
        const err = await res.json().catch(() => ({ error: 'Unknown' }));
        toast(`Save failed: ${(err as { error: string }).error}`, 'error');
      }
    } catch {
      toast('Network error', 'error');
    }
  });

  container.querySelector('#ai-labels-reset')?.addEventListener('click', async () => {
    const ok = await confirmDialog('Reset all AI label configs to defaults?', {
      title: 'Reset AI labels',
      confirmLabel: 'Reset',
      danger: true,
    });
    if (!ok) return;
    try {
      const res = await apiWrite('/api/config/ai-labels', { method: 'DELETE' });
      if (res.ok) {
        const data = (await res.json()) as { labels: AILabelConfig[] };
        renderAILabelEditor(container, data.labels);
        toast('AI labels reset to defaults', 'success');
      } else {
        toast('Reset failed', 'error');
      }
    } catch {
      toast('Network error', 'error');
    }
  });
}

function collectLabelConfigs(container: HTMLElement): AILabelConfig[] | null {
  const rows = container.querySelectorAll('.ai-label-config-row');
  const configs: AILabelConfig[] = [];
  for (const row of rows) {
    const idx = (row as HTMLElement).dataset.idx!;
    const label = (
      row.querySelector(`.ai-lc-label[data-idx="${idx}"]`) as HTMLTextAreaElement
    )?.value.trim();
    const issueType = (
      row.querySelector(`.ai-lc-issue[data-idx="${idx}"]`) as HTMLInputElement
    )?.value.trim();
    const group =
      (row.querySelector(`.ai-lc-group[data-idx="${idx}"]`) as HTMLSelectElement)?.value || 'Other';
    const severity = (row.querySelector(`.ai-lc-severity[data-idx="${idx}"]`) as HTMLSelectElement)
      ?.value as 'ok' | 'warning' | 'critical';
    const warnThreshold = parseFloat(
      (row.querySelector(`.ai-lc-warn[data-idx="${idx}"]`) as HTMLInputElement)?.value,
    );
    const critThreshold = parseFloat(
      (row.querySelector(`.ai-lc-crit[data-idx="${idx}"]`) as HTMLInputElement)?.value,
    );

    // Allow empty labels only for newly added rows (they'll be filled in)
    configs.push({
      label: label || '',
      issueType: issueType || 'ok',
      severity: severity || 'ok',
      warnThreshold: isNaN(warnThreshold) ? 0.5 : warnThreshold,
      critThreshold: isNaN(critThreshold) ? 0.8 : critThreshold,
      group: group || 'Other',
    });
  }
  return configs;
}
