/**
 * Finds the printer again after DHCP gives it a new address.
 *
 * The service talks to one configured IPv4 address. When the router hands the printer a
 * different lease, every connection attempt goes to an address nobody holds, and nothing
 * recovers until a human edits the config. The CC2 answers a UDP discovery datagram on port
 * 52700 with its serial number, so the known serial is enough to find it.
 *
 * Off by default (`PRINTER_AUTO_LOCATE=true` turns it on): following a reply means sending
 * the access code to the host that answered, and discovery replies are not authenticated.
 * To narrow that, a reply counts only if it names our serial and comes from the same /24 as
 * the last known address. Discovery only ever runs while the broker connection is down.
 */

import { createSocket } from 'dgram';
import { isIPv4 } from 'net';
import { getLogger } from './logger.js';

const log = getLogger('Locator');

const DISCOVERY_PORT = 52700;
const DISCOVERY_REQUEST = JSON.stringify({ id: 0, method: 7000 });

export type DiscoverFn = (sn: string, lastIp: string) => Promise<string | null>;

const subnet24 = (ip: string) => ip.slice(0, ip.lastIndexOf('.'));

/** Whether a discovery reply is our printer, answering from the network we expect it on. */
export function acceptReply(raw: string, from: string, sn: string, lastIp: string): boolean {
  if (!sn || !isIPv4(from) || !isIPv4(lastIp) || subnet24(from) !== subnet24(lastIp)) return false;
  try {
    const reply = JSON.parse(raw) as { result?: { sn?: unknown } } | null;
    return reply?.result?.sn === sn;
  } catch {
    return false;
  }
}

/**
 * One discovery broadcast on the last known /24. Resolves to the address, or `null`.
 * `target` overrides where the request is sent, so a test can stay on loopback.
 */
export function discoverPrinter(
  sn: string,
  lastIp: string,
  timeoutMs = 2000,
  target: { address?: string; port?: number } = {},
): Promise<string | null> {
  const { address = `${subnet24(lastIp)}.255`, port = DISCOVERY_PORT } = target;
  return new Promise((resolve) => {
    const socket = createSocket('udp4');
    let done = false;
    const finish = (ip: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.close();
      resolve(ip);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    socket.on('error', (err) => {
      log.warn(`Discovery failed: ${err.message}`);
      finish(null);
    });
    socket.on('message', (msg, rinfo) => {
      if (acceptReply(msg.toString(), rinfo.address, sn, lastIp)) finish(rinfo.address);
    });
    socket.bind(() => {
      socket.setBroadcast(true);
      socket.send(DISCOVERY_REQUEST, port, address, (err) => {
        if (err) finish(null);
      });
    });
  });
}

export interface PrinterLocatorDeps {
  bridge: { readonly brokerConnected: boolean; readonly ip: string; readonly serialNumber: string };
  /** Point the service at the printer's new address. */
  onMoved: (ip: string) => void;
  discover?: DiscoverFn;
  /** How long the connection must be down before looking. */
  graceMs?: number;
  intervalMs?: number;
}

export class PrinterLocator {
  private timer: ReturnType<typeof setInterval> | null = null;
  private downSince: number | null = null;
  private searching = false;
  private reportedMissing = false;

  constructor(private deps: PrinterLocatorDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), this.deps.intervalMs ?? 30_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass. Resolves to the new address if the printer had moved. */
  async check(now = Date.now()): Promise<string | null> {
    const { bridge, onMoved, discover = discoverPrinter, graceMs = 20_000 } = this.deps;
    if (bridge.brokerConnected) {
      this.downSince = null;
      this.reportedMissing = false;
      return null;
    }
    this.downSince ??= now;
    if (this.searching || !bridge.serialNumber || now - this.downSince < graceMs) return null;

    this.searching = true;
    try {
      const { serialNumber: sn, ip: lastIp } = bridge;
      const found = await discover(sn, lastIp);
      if (!found && !this.reportedMissing) {
        this.reportedMissing = true; // once per outage: a printer that is off stays silent
        log.info(`No answer from printer ${sn} on ${subnet24(lastIp)}.0/24. Still looking.`);
      }
      // The connection may have come back, or been switched to another printer, meanwhile.
      const unchanged = bridge.ip === lastIp && bridge.serialNumber === sn;
      if (!found || found === lastIp || bridge.brokerConnected || !unchanged) return null;
      log.info(`Printer ${sn} moved: ${lastIp} → ${found}`);
      this.downSince = null;
      onMoved(found);
      return found;
    } finally {
      this.searching = false;
    }
  }
}
