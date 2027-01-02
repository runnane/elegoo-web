/** Following the printer to a new DHCP address. Addresses are TEST-NET; no socket is opened. */
import { describe, expect, it, vi } from 'vitest';
import { acceptReply, PrinterLocator } from '../printer-locator.js';

const OLD = '192.0.2.10';
const NEW = '192.0.2.22';
const reply = (sn: string) => JSON.stringify({ id: 0, result: { sn } });

function setup(found: string | null, over: Partial<Record<string, unknown>> = {}) {
  const bridge = { brokerConnected: false, ip: OLD, serialNumber: 'SN1', ...over };
  const discover = vi.fn(async () => found);
  const onMoved = vi.fn();
  const locator = new PrinterLocator({ bridge, discover, onMoved, graceMs: 20_000 });
  return { bridge, discover, onMoved, locator };
}

describe('acceptReply', () => {
  it('takes only our serial, from the /24 the printer was last on', () => {
    expect(acceptReply(reply('SN1'), NEW, 'SN1', OLD)).toBe(true);
    expect(acceptReply(reply('SN2'), NEW, 'SN1', OLD)).toBe(false);
    expect(acceptReply(reply('SN1'), '198.51.100.9', 'SN1', OLD)).toBe(false);
    expect(acceptReply('not json', NEW, 'SN1', OLD)).toBe(false);
    expect(acceptReply('null', NEW, 'SN1', OLD)).toBe(false);
    expect(acceptReply(reply(''), NEW, '', OLD)).toBe(false);
  });
});

describe('PrinterLocator', () => {
  it('waits out the grace period, then reports the new address once', async () => {
    const { locator, discover, onMoved } = setup(NEW);
    expect(await locator.check(0)).toBeNull();
    expect(discover).not.toHaveBeenCalled();
    expect(await locator.check(20_000)).toBe(NEW);
    expect(discover).toHaveBeenCalledWith('SN1', OLD);
    expect(onMoved).toHaveBeenCalledExactlyOnceWith(NEW);
  });

  it('never searches while the broker connection is up, and restarts the grace after it', async () => {
    const { locator, bridge, discover } = setup(NEW);
    await locator.check(0);
    bridge.brokerConnected = true;
    await locator.check(30_000);
    bridge.brokerConnected = false;
    await locator.check(40_000);
    expect(discover).not.toHaveBeenCalled();
  });

  it('does nothing without a serial, with no answer, or when the address is unchanged', async () => {
    for (const s of [setup(NEW, { serialNumber: '' }), setup(null), setup(OLD)]) {
      await s.locator.check(0);
      await s.locator.check(60_000);
      expect(s.onMoved).not.toHaveBeenCalled();
    }
  });

  it('drops the answer if the connection recovered or was switched during the search', async () => {
    for (const change of [{ brokerConnected: true }, { ip: '192.0.2.99' }]) {
      const s = setup(NEW);
      s.discover.mockImplementation(async () => {
        Object.assign(s.bridge, change);
        return NEW;
      });
      await s.locator.check(0);
      await s.locator.check(60_000);
      expect(s.onMoved).not.toHaveBeenCalled();
    }
  });
});
