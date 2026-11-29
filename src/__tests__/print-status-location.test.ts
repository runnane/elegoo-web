// @vitest-environment jsdom
/**
 * ELEG-223: the print status card asked 1045 (thumbnail) and 1046 (detail) for the active print
 * on `local` whatever the storage, so a USB-drive print got no thumbnail or a same-named local
 * file's. It now asks the storage the service resolved the file to, and `local` when unknown.
 */
import { describe, expect, it } from 'vitest';
import type { PrinterState } from '../printer-state';
import { requestActivePrintFile } from '../ui/print-status';
import type { CommandSender } from '../ws-client';

function fake() {
  const sent: Array<{ method: number; params: Record<string, unknown> }> = [];
  const client = {
    sendCommand: (method: number, params: Record<string, unknown>) => {
      sent.push({ method, params });
    },
  } as unknown as CommandSender;
  const state = { thumbnailRequestQueue: [] as string[] } as unknown as PrinterState;
  return { sent, client, state };
}

describe('requestActivePrintFile (ELEG-223)', () => {
  it('asks the USB storage for 1045 and 1046 when the file resolves to the USB drive', async () => {
    const { sent, client, state } = fake();
    await requestActivePrintFile(state, client, 'usb job.gcode', async () => ({
      storage: 'u-disk',
      path: 'usb job.gcode',
    }));
    expect(sent).toEqual([
      { method: 1045, params: { storage_media: 'u-disk', file_name: 'usb job.gcode' } },
      { method: 1046, params: { storage_media: 'u-disk', filename: 'usb job.gcode' } },
    ]);
    expect(state.thumbnailRequestQueue).toEqual(['print']);
  });

  it('uses the resolved path for a file in a subfolder', async () => {
    const { sent, client, state } = fake();
    await requestActivePrintFile(state, client, 'part.gcode', async () => ({
      storage: 'u-disk',
      path: 'models/part.gcode',
    }));
    expect(sent.map((s) => s.params)).toEqual([
      { storage_media: 'u-disk', file_name: 'models/part.gcode' },
      { storage_media: 'u-disk', filename: 'models/part.gcode' },
    ]);
  });

  it('control: an unknown location still asks local at the status name', async () => {
    const { sent, client, state } = fake();
    await requestActivePrintFile(state, client, 'mystery.gcode', async () => null);
    expect(sent).toEqual([
      { method: 1045, params: { storage_media: 'local', file_name: 'mystery.gcode' } },
      { method: 1046, params: { storage_media: 'local', filename: 'mystery.gcode' } },
    ]);
  });

  it('control: a local resolution keeps the status spelling of the name', async () => {
    const { sent, client, state } = fake();
    await requestActivePrintFile(state, client, '/a.gcode', async () => ({
      storage: 'local',
      path: 'a.gcode',
    }));
    expect(sent[0].params).toEqual({ storage_media: 'local', file_name: '/a.gcode' });
  });

  it('sends nothing for a print that was replaced while the location was being resolved', async () => {
    const { sent, client, state } = fake();
    let release: (v: { storage: string; path: string }) => void = () => {};
    const slow = new Promise<{ storage: string; path: string }>((r) => {
      release = r;
    });
    const first = requestActivePrintFile(state, client, 'old.gcode', () => slow);
    const second = requestActivePrintFile(state, client, 'new.gcode', async () => null);
    release({ storage: 'u-disk', path: 'old.gcode' });
    await Promise.all([first, second]);
    expect(sent.map((s) => s.params.file_name ?? s.params.filename)).toEqual([
      'new.gcode',
      'new.gcode',
    ]);
  });
});
