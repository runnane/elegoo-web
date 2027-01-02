/**
 * Wires the locator (`printer-locator.ts`) to the running service: whether it runs at all,
 * and what a move does. Apart from `index.ts` so a test can reach both (ELEG-258).
 */

import type { ServiceConfig } from './config.js';
import type { ConnectionPresets, ResolvedPreset, SwitchDeps } from './connection-presets.js';
import { PrinterLocator, type DiscoverFn, type PrinterLocatorDeps } from './printer-locator.js';

export interface FollowPrinterDeps {
  config: ServiceConfig;
  presets: ConnectionPresets;
  bridge: PrinterLocatorDeps['bridge'] & Pick<SwitchDeps['bridge'], 'retarget'>;
  /** Point everything that reads the address from `config` at this preset. */
  applyActivePrinter: (preset: ResolvedPreset) => void;
  resetCamera: (config: ServiceConfig) => void;
  discover?: DiscoverFn;
}

/** Follow the printer when DHCP moves it. Same printer, so its state and queue are kept. */
export function followPrinter(deps: FollowPrinterDeps): PrinterLocator {
  const { config, presets, bridge, applyActivePrinter, resetCamera, discover } = deps;
  const locator = new PrinterLocator({
    bridge,
    discover,
    onMoved: (ip) => {
      presets.rememberIp(presets.active().id, ip);
      const p = presets.active();
      applyActivePrinter(p);
      bridge.retarget({
        ip,
        password: p.password,
        sn: bridge.serialNumber,
        onSnLearned: (sn) => presets.rememberSn(p.id, sn),
      });
      resetCamera(config);
    },
  });
  // Off by default: a reply is unauthenticated and following it sends the access code.
  if (config.printerAutoLocate) locator.start();
  return locator;
}
