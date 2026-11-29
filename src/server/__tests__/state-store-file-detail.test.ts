/**
 * ELEG-214: a 1046 file-detail reply moves the live print's layer total only when it
 * answers a request for the file being printed.
 *
 * A browser sends 1046 for any file it opens in the print dialog, and the reply carries no
 * filename, so the store correlates by request id: it notes each 1046 it sees go out
 * (`bridge.emit('raw', 'sent', …)`) and the filename that request asked about.
 *
 * Driven through the bridge's events, as the running service does. Generated fixtures only.
 */

import { EventEmitter } from 'events';
import { afterEach, describe, expect, it } from 'vitest';
import type { MqttBridge } from '../mqtt-bridge.js';
import { StateStore } from '../state-store.js';

let store: StateStore | null = null;
let bridge: EventEmitter;

function makeStore(): StateStore {
  // The baseline sends a 1046 of its own; a no-op stands in for the bridge's publish.
  bridge = Object.assign(new EventEmitter(), { sendCommand: () => {} });
  store = new StateStore(bridge as unknown as MqttBridge, 25);
  return store;
}

afterEach(() => {
  store?.destroy();
  store = null;
});

function printingStatus(filename: string, totalLayer: number): Record<string, unknown> {
  return {
    result: {
      machine_status: { status: 2, sub_status: 0, exception_status: [], progress: 10 },
      print_status: { filename, uuid: 'u-1', current_layer: 3, total_layer: totalLayer },
    },
  };
}

function sent1046(id: number, filename: string): void {
  bridge.emit('raw', 'sent', 'elegoo/TESTSN/client/api_request', {
    id,
    method: 1046,
    params: { filename },
  });
}

function reply1046(id: number, layers: number): void {
  bridge.emit('response', 1046, {
    id,
    method: 1046,
    result: { error_code: 0, TotalLayers: layers },
  });
}

function startPrint(s: StateStore, filename: string): void {
  bridge.emit('response', 1002, printingStatus(filename, 100));
  expect(s.status?.print_status?.filename).toBe(filename);
}

/** A bridge that behaves like the real one: sendCommand emits the `raw` sent event and returns the id. */
function makeRecordingStore(
  resolve: ((name: string) => Promise<{ storage: string; path: string }>) | null,
): { s: StateStore; sent: Array<{ id: number; params: Record<string, unknown> }> } {
  const sent: Array<{ id: number; params: Record<string, unknown> }> = [];
  let nextId = 100;
  bridge = new EventEmitter();
  Object.assign(bridge, {
    sendCommand: (method: number, params: Record<string, unknown>) => {
      const id = nextId++;
      if (method === 1046) sent.push({ id, params });
      bridge.emit('raw', 'sent', 'elegoo/TESTSN/client/api_request', { id, method, params });
      return id;
    },
  });
  store = new StateStore(bridge as unknown as MqttBridge, 25);
  store.resolveActiveLocation = resolve;
  return { s: store, sent };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('the service 1046 for the active print asks the storage the file is on (ELEG-224)', () => {
  it('sends storage_media u-disk for a USB print, and the reply still sets fileTotalLayers', async () => {
    const { s, sent } = makeRecordingStore(async (name) => ({ storage: 'u-disk', path: name }));
    startPrint(s, 'benchy.gcode');
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0].params).toEqual({ storage_media: 'u-disk', filename: 'benchy.gcode' });
    reply1046(sent[0].id, 240);
    expect(s.fileTotalLayers).toBe(240);
  });

  it('still matches the active file when the resolved path gains a folder', async () => {
    const { s, sent } = makeRecordingStore(async (name) => ({
      storage: 'u-disk',
      path: `models/${name}`,
    }));
    startPrint(s, 'benchy.gcode');
    await flush();
    expect(sent[0].params).toEqual({ storage_media: 'u-disk', filename: 'models/benchy.gcode' });
    reply1046(sent[0].id, 240);
    expect(s.fileTotalLayers).toBe(240);
  });

  it('control: a file that resolves to local at its own name sends the old bare request', async () => {
    const { s, sent } = makeRecordingStore(async (name) => ({ storage: 'local', path: name }));
    startPrint(s, 'benchy.gcode');
    await flush();
    expect(sent[0].params).toEqual({ filename: 'benchy.gcode' });
  });

  it('control: no resolver sends the old bare request', () => {
    const { s, sent } = makeRecordingStore(null);
    startPrint(s, 'benchy.gcode');
    expect(sent[0].params).toEqual({ filename: 'benchy.gcode' });
  });

  it('control: a resolver that fails sends the old bare request', async () => {
    const { s, sent } = makeRecordingStore(() => Promise.reject(new Error('no listing')));
    startPrint(s, 'benchy.gcode');
    await flush();
    expect(sent[0].params).toEqual({ filename: 'benchy.gcode' });
  });

  it('sends nothing when the print changed while the resolver was answering', async () => {
    const { s, sent } = makeRecordingStore(async (name) => ({ storage: 'u-disk', path: name }));
    startPrint(s, 'benchy.gcode');
    bridge.emit('response', 1002, printingStatus('next.gcode', 50));
    await flush();
    expect(sent.map((r) => r.params.filename)).not.toContain('benchy.gcode');
  });
});

describe('1046 file-detail replies and the live print total', () => {
  it('applies the reply to the file being printed', () => {
    const s = makeStore();
    startPrint(s, 'benchy.gcode');
    sent1046(7, 'benchy.gcode');
    reply1046(7, 240);
    expect(s.fileTotalLayers).toBe(240);
  });

  it('ignores a reply for another file opened in the print dialog', () => {
    const s = makeStore();
    startPrint(s, 'benchy.gcode');
    sent1046(7, 'benchy.gcode');
    reply1046(7, 240);
    sent1046(8, 'other.gcode');
    reply1046(8, 9999);
    expect(s.fileTotalLayers).toBe(240);
  });

  it('ignores a reply whose request the store never saw', () => {
    const s = makeStore();
    startPrint(s, 'benchy.gcode');
    reply1046(42, 9999);
    expect(s.fileTotalLayers).toBeNull();
  });

  it('ignores a reply when the print changed between request and reply', () => {
    const s = makeStore();
    startPrint(s, 'benchy.gcode');
    sent1046(7, 'benchy.gcode');
    bridge.emit('response', 1002, printingStatus('next.gcode', 50));
    reply1046(7, 240);
    expect(s.fileTotalLayers).toBeNull();
  });
});
