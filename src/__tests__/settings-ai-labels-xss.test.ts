// @vitest-environment jsdom
/**
 * ELEG-234 — the AI label editor writes label text into markup, and re-renders from
 * values read back out of its own inputs (Add / Delete). A label or issue type holding
 * HTML must come out as literal text and never as an element.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// settings.ts renders once per module instance, so each test loads a fresh one.
async function renderSettingsContent(): Promise<void> {
  vi.resetModules();
  (await import('../ui/settings')).renderSettingsContent();
}

const PAYLOAD = '"></textarea><img src=x onerror=alert(1)>';

function stubLabels(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        enabled: true,
        labels: [
          {
            label: PAYLOAD,
            issueType: PAYLOAD,
            severity: 'ok',
            warnThreshold: 0.5,
            critThreshold: 0.8,
            group: 'Other',
          },
        ],
      }),
    })),
  );
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = '<div id="settings-content"></div>';
  stubLabels();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AI label editor escapes label text', () => {
  it('renders an HTML-looking label and issue type literally', async () => {
    await renderSettingsContent();
    await flush();
    const list = document.querySelector('.ai-label-config-list') as HTMLElement;
    expect(list).not.toBeNull();
    expect(list.querySelector('img')).toBeNull();
    expect(list.querySelector('[onerror]')).toBeNull();
    expect((list.querySelector('.ai-lc-label') as HTMLTextAreaElement).value).toBe(PAYLOAD);
    expect((list.querySelector('.ai-lc-issue') as HTMLInputElement).value).toBe(PAYLOAD);
  });

  it('keeps the text literal after an Add Label re-render read it back from the DOM', async () => {
    await renderSettingsContent();
    await flush();
    (document.getElementById('ai-labels-add') as HTMLButtonElement).click();
    const list = document.querySelector('.ai-label-config-list') as HTMLElement;
    expect(list.querySelectorAll('.ai-label-config-row').length).toBe(2);
    expect(list.querySelector('img')).toBeNull();
    expect(list.querySelector('[onerror]')).toBeNull();
    expect((list.querySelector('.ai-lc-label') as HTMLTextAreaElement).value).toBe(PAYLOAD);
  });
});
