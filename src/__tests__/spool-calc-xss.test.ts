// @vitest-environment jsdom
/**
 * ELEG-234 — saved spool-calculator state is read back from localStorage and rendered
 * into markup. Hostile saved values must never become elements, and an unknown material
 * must fall back to the default instead of being carried around.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { renderSpoolCalc } from '../ui/spool-calc';

const KEY = 'elegoo-web-spool-calc';
const PAYLOAD = '"><img src=x onerror=alert(1)>';

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = '<div id="tools-content"></div>';
});

describe('spool calculator renders saved state safely', () => {
  it('drops a hostile saved material and renders no injected element', () => {
    localStorage.setItem(KEY, JSON.stringify({ material: PAYLOAD }));
    renderSpoolCalc();
    const root = document.getElementById('tools-content');
    expect(root?.querySelector('img')).toBeNull();
    expect(root?.querySelector('[onerror]')).toBeNull();
    expect((document.getElementById('sc-material') as HTMLSelectElement).value).toBe('PLA');

    // The next edit saves the state; the hostile string must not be carried into storage.
    const hub = document.getElementById('sc-hub-dia') as HTMLInputElement;
    hub.value = '56';
    hub.dispatchEvent(new Event('input', { bubbles: true }));
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}').material).toBe('PLA');
  });

  it('renders hostile string values in numeric fields as numbers, not markup', () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ hubDiameter: PAYLOAD, flangeDiameter: PAYLOAD, spoolWidth: PAYLOAD }),
    );
    renderSpoolCalc();
    const root = document.getElementById('tools-content');
    expect(root?.querySelector('img')).toBeNull();
    expect(root?.querySelector('[onerror]')).toBeNull();
    expect((document.getElementById('sc-hub-dia') as HTMLInputElement).value).toBe('55');
  });
});
