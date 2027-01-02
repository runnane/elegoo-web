/**
 * The wiring of the locator into the service (ELEG-258): the off switch, and what a move
 * does. Addresses are TEST-NET and discovery is a stub, so no socket is opened.
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServiceConfig } from '../config.js';
import { ConnectionPresets, type ResolvedPreset } from '../connection-presets.js';
import { followPrinter } from '../follow-printer.js';
import type { PrinterLocator } from '../printer-locator.js';

const ENV_IP = '192.0.2.1';
const OLD = '192.0.2.10';
const NEW = '192.0.2.22';

let dir: string;
let locator: PrinterLocator | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), 'eleg258-follow-'));
});

afterEach(() => {
  locator?.stop();
  locator = null;
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

/** A saved preset at `OLD` is active, and its printer has gone quiet. */
function setup(printerAutoLocate: boolean) {
  const config = { printerAutoLocate } as ServiceConfig;
  const presets = new ConnectionPresets(
    { ip: ENV_IP, password: 'env-code', sn: '', cameraUrl: '' },
    join(dir, 'connection-presets.json'),
  );
  const { id } = presets.add({ name: 'Second', ip: OLD, password: 'preset-code' });
  presets.setActive(id);
  const bridge = { brokerConnected: false, ip: OLD, serialNumber: 'SN258', retarget: vi.fn() };
  const applyActivePrinter = vi.fn<(p: ResolvedPreset) => void>();
  const resetCamera = vi.fn<(c: ServiceConfig) => void>();
  const discover = vi.fn(async () => NEW);
  locator = followPrinter({
    config,
    presets,
    bridge,
    applyActivePrinter,
    resetCamera,
    discover,
  });
  return { config, presets, id, bridge, applyActivePrinter, resetCamera, discover };
}

describe('followPrinter', () => {
  it('never looks for the printer unless PRINTER_AUTO_LOCATE is on', async () => {
    const s = setup(false);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.discover).not.toHaveBeenCalled();
    expect(s.bridge.retarget).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('remembers, applies, retargets and resets the camera when the printer has moved', async () => {
    const s = setup(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.discover).toHaveBeenCalledWith('SN258', OLD);

    // Remembered: the preset now answers at the new address, under the old identity.
    expect(s.presets.active()).toMatchObject({ id: s.id, ip: NEW, configuredIp: OLD });
    expect(s.applyActivePrinter).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: s.id, ip: NEW, configuredIp: OLD }),
    );
    expect(s.bridge.retarget).toHaveBeenCalledExactlyOnceWith({
      ip: NEW,
      password: 'preset-code',
      sn: 'SN258',
      onSnLearned: expect.any(Function),
    });
    expect(s.resetCamera).toHaveBeenCalledExactlyOnceWith(s.config);
    // The camera URL comes from `config`, so it must be applied before the camera resets.
    expect(s.applyActivePrinter).toHaveBeenCalledBefore(s.resetCamera);

    s.bridge.retarget.mock.calls[0][0].onSnLearned('SNLEARNED258');
    expect(s.presets.active().sn).toBe('SNLEARNED258');
  });
});
