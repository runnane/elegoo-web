// @vitest-environment jsdom
/**
 * ELEG-228 — the buttons that start a print carry the printer glyph, never ▶ (which the
 * Timelapse card uses for "play a video"). Pins the Files card's per-file print button (glyph
 * and accessible name) and the print dialog's confirm label, through the real renderers.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrinterState } from '../printer-state';
import type { FileEntry } from '../types';
import type { CommandSender } from '../ws-client';

const html = readFileSync(resolve(__dirname, '../../index.html'), 'utf8');
const body = html.slice(html.indexOf('<body'), html.lastIndexOf('</body>'));

const file = (filename: string): FileEntry =>
  ({ filename, type: 'file', size: 2048, print_time: 600, layer: 10 }) as unknown as FileEntry;

const state = {
  files: [file('alpha.gcode')],
  storageCapacity: null,
  status: {},
  colorMap: [],
  canvas: null,
  lastFileDetail: null,
  thumbnailRequestQueue: [],
} as unknown as PrinterState;

const client = { sendCommand: vi.fn() } as unknown as CommandSender;

beforeEach(() => {
  document.body.outerHTML = `${body}</body>`;
  vi.resetModules();
});

describe('print-starting buttons use the printer glyph (ELEG-228)', () => {
  it('the Files card print button shows the printer glyph and has an accessible name', async () => {
    const { renderFiles } = await import('../ui/files');
    renderFiles(state, client);
    const btn = document.querySelector<HTMLElement>(
      '.file-item[data-filename="alpha.gcode"] .file-print-btn',
    )!;
    expect(btn.textContent?.trim()).toBe('🖨️');
    expect(btn.getAttribute('aria-label')).toBe('Print alpha.gcode');
    expect(btn.getAttribute('title')).toBe('Print');
  });

  it('the print dialog confirm button reads the printer glyph and Print', async () => {
    const { requestPrintDialog, handleFileDetailForPrint } = await import('../ui/print-dialog');
    requestPrintDialog('alpha.gcode', 'alpha.gcode', client, state);
    handleFileDetailForPrint(state);
    const confirm = document.getElementById('print-dialog-confirm')!;
    expect(confirm.textContent?.trim()).toBe('🖨️ Print');
  });
});
