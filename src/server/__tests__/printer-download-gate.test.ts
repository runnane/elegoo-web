/**
 * ELEG-205: every printer `/download` takes a turn at one gate, so a browser download, a
 * `POST /api/files/precache` and the idle background precache never overlap, and a user
 * request waits ahead of queued background ones.
 *
 * Driven against a local fake printer on an ephemeral port — nothing touches a real printer.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, get, type Server } from 'http';
import type { AddressInfo } from 'net';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDataPaths, resetDataPathsForTest } from '../data-paths.js';
import { handleFileDownload, precacheGcodeAsync } from '../rest-api.js';
import { PrinterDownloadGate, printerDownloadGate } from '../printer-download-gate.js';
import type { ServiceConfig } from '../config.js';

const config = { printerIp: '127.0.0.1', printerPassword: 'x' } as ServiceConfig;

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('PrinterDownloadGate', () => {
  it('lets one holder in at a time', async () => {
    const gate = new PrinterDownloadGate();
    let inFlight = 0;
    let max = 0;
    const job = () =>
      gate.run('user', async () => {
        inFlight++;
        max = Math.max(max, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
      });
    await Promise.all([job(), job(), job(), job()]);
    expect(max).toBe(1);
  });

  it('serves a user request queued behind a waiting background one first', async () => {
    const gate = new PrinterDownloadGate();
    const order: string[] = [];
    const holder = await gate.acquire('background');
    const bg = gate.acquire('background').then((release) => {
      order.push('background');
      release();
    });
    const user1 = gate.acquire('user').then((release) => {
      order.push('user-1');
      release();
    });
    const user2 = gate.acquire('user').then((release) => {
      order.push('user-2');
      release();
    });
    expect(gate.queued).toBe(3);
    holder();
    await Promise.all([bg, user1, user2]);
    expect(order).toEqual(['user-1', 'user-2', 'background']);
  });

  it('does not abort or pre-empt the download in flight', async () => {
    const gate = new PrinterDownloadGate();
    const holder = await gate.acquire('background');
    let userGranted = false;
    void gate.acquire('user').then(() => {
      userGranted = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(userGranted).toBe(false);
    expect(gate.inFlight).toBe(true);
    holder();
    await until(() => userGranted, 'the user request');
  });

  it('ignores a second release, so it cannot free a turn it no longer holds', async () => {
    const gate = new PrinterDownloadGate();
    const first = await gate.acquire('user');
    let secondGranted = false;
    let thirdGranted = false;
    void gate.acquire('user').then(() => {
      secondGranted = true;
    });
    void gate.acquire('user').then(() => {
      thirdGranted = true;
    });
    first();
    first();
    await until(() => secondGranted, 'the second holder');
    expect(thirdGranted).toBe(false);
  });
});

describe('printer downloads share one gate (ELEG-205)', () => {
  let dataDir: string;
  const servers: Server[] = [];

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'eleg205-'));
    initDataPaths(dataDir);
  });

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections();
      s.close();
    }
    resetDataPathsForTest();
    await rm(dataDir, { recursive: true, force: true });
  });

  function listen(server: Server): Promise<number> {
    servers.push(server);
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    });
  }

  /** Fake printer: records arrival order and the most downloads ever in flight at once. */
  function fakePrinter(holdFirst: Promise<void>) {
    const seen = { order: [] as string[], inFlight: 0, max: 0 };
    const server = createServer((req, res) => {
      const name = new URL(req.url ?? '/', 'http://x').searchParams.get('file_name') ?? '';
      seen.order.push(name);
      seen.inFlight++;
      seen.max = Math.max(seen.max, seen.inFlight);
      res.on('finish', () => {
        seen.inFlight--;
      });
      const body = 'G1 X0 Y0\n';
      const send = () => {
        res.writeHead(200, { 'Content-Length': String(body.length) });
        res.end(body);
      };
      if (name === 'first.gcode') void holdFirst.then(send);
      else send();
    });
    return { server, seen };
  }

  /** The service side of the browser route, straight into handleFileDownload. */
  function startProxy(upstreamPort: number, name: string): Promise<number> {
    return listen(
      createServer((_req, res) => {
        void handleFileDownload(res, name, name, 'local', true, config, {
          port: upstreamPort,
          timeoutMs: 5000,
        });
      }),
    );
  }

  function browserGet(port: number): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
      get({ host: '127.0.0.1', port, path: '/' }, (r) => {
        r.resume();
        r.on('close', () => resolve(r.statusCode));
      }).on('error', reject);
    });
  }

  it('never overlaps a background download with a user one, and the user goes first', async () => {
    let releaseFirst!: () => void;
    const hold = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const printer = fakePrinter(hold);
    const upstream = await listen(printer.server);

    // A background download is in flight, held open by the fake printer...
    const first = precacheGcodeAsync('first.gcode', config, 'local', 'background', upstream);
    await until(() => printer.seen.order.length === 1, 'the first download to reach the printer');

    // ...a second background one and a browser download both arrive while it runs.
    const second = precacheGcodeAsync('second.gcode', config, 'local', 'background', upstream);
    await until(() => printerDownloadGate.queued === 1, 'the background download to queue');
    const proxy = await startProxy(upstream, 'user.gcode');
    const browser = browserGet(proxy);
    await until(() => printerDownloadGate.queued === 2, 'the browser download to queue');
    // Nothing else reached the printer while the first was in flight.
    expect(printer.seen.order).toEqual(['first.gcode']);

    releaseFirst();
    const [a, b, status] = await Promise.all([first, second, browser]);

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(status).toBe(200);
    expect(printer.seen.max).toBe(1);
    expect(printer.seen.order).toEqual(['first.gcode', 'user.gcode', 'second.gcode']);
  });

  it('serves a queued browser download from the cache a precache filled while it waited', async () => {
    let releaseFirst!: () => void;
    const hold = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const printer = fakePrinter(hold);
    const upstream = await listen(printer.server);

    const first = precacheGcodeAsync('first.gcode', config, 'local', 'background', upstream);
    await until(() => printer.seen.order.length === 1, 'the first download to reach the printer');
    const proxy = await startProxy(upstream, 'first.gcode');
    const browser = browserGet(proxy);
    await until(() => printerDownloadGate.queued === 1, 'the browser download to queue');

    releaseFirst();
    await first;

    expect(await browser).toBe(200);
    expect(printer.seen.order).toEqual(['first.gcode']);
  });
});
