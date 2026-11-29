/**
 * ELEG-212: the timelapse video proxy takes a turn at the printer download gate for a target
 * that reaches the printer's `/download`, never overlaps a file download, and gives the turn
 * back when a paused or stalled stream goes quiet, without cutting a stream that keeps flowing.
 *
 * Driven against a local fake printer on an ephemeral port — nothing touches a real printer.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, get, type IncomingMessage, type Server, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { handleFileDownload, proxyTimelapseVideo, TIMELAPSE_IDLE_RELEASE_MS } from '../rest-api.js';
import { printerDownloadGate } from '../printer-download-gate.js';
import { resolveTimelapseUpstream } from '../timelapse-proxy.js';
import type { ServiceConfig } from '../config.js';

const config = { printerIp: '127.0.0.1', printerPassword: 'x' } as ServiceConfig;
const VIDEO = 'Time-lapse/a.mp4';
const FILE = 'user.txt';

const servers: Server[] = [];

function listen(server: Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

async function until(cond: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return cond();
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
  // The gate is process-wide: a turn leaked here would hang the next test.
  await until(() => !printerDownloadGate.inFlight && printerDownloadGate.queued === 0);
});

type VideoHandler = (res: ServerResponse) => void;

/** Fake printer: records arrival order and the most `/download`s in flight at once. */
function fakePrinter(video: VideoHandler) {
  const seen = { order: [] as string[], inFlight: 0, max: 0 };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const name = new URL(req.url ?? '/', 'http://x').searchParams.get('file_name') ?? '';
    seen.order.push(name);
    seen.inFlight++;
    seen.max = Math.max(seen.max, seen.inFlight);
    res.on('close', () => {
      seen.inFlight--;
    });
    if (name === VIDEO) {
      video(res);
      return;
    }
    res.writeHead(200, { 'Content-Length': '2' });
    res.end('ok');
  });
  return { server, seen };
}

/** The service side of `GET /api/timelapse/video`, with the upstream port swapped in. */
function startTimelapseProxy(upstreamPort: number, idleMs?: number): Promise<number> {
  const target = resolveTimelapseUpstream(VIDEO, config.printerIp);
  if (!target.ok) throw new Error(target.error);
  return listen(
    createServer((req, res) =>
      proxyTimelapseVideo(req, res, config, { ...target, port: upstreamPort }, { idleMs }),
    ),
  );
}

/** The service side of the browser file download (not gcode, so no cache in the way). */
function startFileProxy(upstreamPort: number): Promise<number> {
  return listen(
    createServer((_req, res) => {
      void handleFileDownload(res, FILE, FILE, 'local', false, config, {
        port: upstreamPort,
        timeoutMs: 5000,
      });
    }),
  );
}

interface Fetched {
  status: number | undefined;
  body: string;
  complete: boolean;
}

/** A browser GET that settles however the response ends (complete, aborted, reset). */
function browserGet(port: number): Promise<Fetched> {
  return new Promise((resolve) => {
    const req = get({ host: '127.0.0.1', port, path: '/' }, (r) => {
      let body = '';
      r.on('data', (c: Buffer) => {
        body += c.toString();
      });
      r.on('error', () => undefined);
      r.on('close', () => resolve({ status: r.statusCode, body, complete: r.complete }));
    });
    req.on('error', () => resolve({ status: undefined, body: '', complete: false }));
  });
}

describe('timelapse proxy takes a turn at the printer download gate (ELEG-212)', () => {
  it('keeps the idle bound below the 15 s request timeout', () => {
    expect(TIMELAPSE_IDLE_RELEASE_MS).toBeLessThan(15_000);
  });

  it('never overlaps a timelapse fetch with a file download', async () => {
    let finishVideo!: () => void;
    const printer = fakePrinter((res) => {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': '8' });
      res.write('abcd');
      finishVideo = () => res.end('efgh');
    });
    const upstream = await listen(printer.server);

    // The timelapse is mid-stream at the printer...
    const video = browserGet(await startTimelapseProxy(upstream));
    await until(() => printer.seen.order.length === 1);
    // ...when a file download arrives.
    const file = browserGet(await startFileProxy(upstream));
    await until(() => printerDownloadGate.queued === 1 || printer.seen.order.length === 2);

    // The file download waits its turn rather than reaching the printer beside the video.
    expect(printer.seen.order).toEqual([VIDEO]);

    finishVideo();
    const [v, f] = await Promise.all([video, file]);
    expect(v).toEqual({ status: 200, body: 'abcdefgh', complete: true });
    expect(f.status).toBe(200);
    expect(printer.seen.order).toEqual([VIDEO, FILE]);
    expect(printer.seen.max).toBe(1);
  });

  it('gives the turn back after the idle bound when the stream stalls, ending the upstream', async () => {
    let videoUpstreamClosed = false;
    const printer = fakePrinter((res) => {
      // A paused video: some bytes, then nothing, and the response never ends.
      res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-99/100' });
      res.write('abcd');
      res.on('close', () => {
        videoUpstreamClosed = true;
      });
    });
    const upstream = await listen(printer.server);

    const video = browserGet(await startTimelapseProxy(upstream, 150));
    await until(() => printer.seen.order.length === 1);
    const file = browserGet(await startFileProxy(upstream));
    await until(() => printerDownloadGate.queued === 1 || printer.seen.order.length === 2);
    expect(printer.seen.order).toEqual([VIDEO]);

    // Well inside the 15 s socket timeout, so only the idle release can free the turn.
    const outcome = await Promise.race([
      file,
      new Promise<'still waiting'>((r) => setTimeout(() => r('still waiting'), 2000)),
    ]);
    expect(outcome).not.toBe('still waiting');
    expect((outcome as Fetched).status).toBe(200);
    expect(printer.seen.order).toEqual([VIDEO, FILE]);
    // The stalled upstream was ended, not left open, and the browser saw its stream cut short.
    expect(videoUpstreamClosed).toBe(true);
    const v = await video;
    expect(v.complete).toBe(false);
  });

  it('does not cut off a stream that keeps sending bytes past the idle bound', async () => {
    const chunks = ['aa', 'bb', 'cc', 'dd', 'ee', 'ff', 'gg', 'hh', 'ii', 'jj'];
    const printer = fakePrinter((res) => {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(chunks.length * 2),
      });
      let i = 0;
      // 10 chunks 50 ms apart: 500 ms in all, over three times the 150 ms bound.
      const tick = setInterval(() => {
        res.write(chunks[i++]);
        if (i === chunks.length) {
          clearInterval(tick);
          res.end();
        }
      }, 50);
      res.on('close', () => clearInterval(tick));
    });
    const upstream = await listen(printer.server);

    const v = await browserGet(await startTimelapseProxy(upstream, 150));

    expect(v).toEqual({ status: 200, body: chunks.join(''), complete: true });
  });

  it('frees the turn without asking the printer when the browser left while queued', async () => {
    const holder = await printerDownloadGate.acquire('user');
    const printer = fakePrinter((res) => {
      res.writeHead(200, { 'Content-Length': '2' });
      res.end('ok');
    });
    const upstream = await listen(printer.server);
    const proxy = await startTimelapseProxy(upstream);

    const req = get({ host: '127.0.0.1', port: proxy, path: '/' });
    req.on('error', () => undefined);
    await until(() => printerDownloadGate.queued === 1);
    req.destroy();
    // Give the proxy a moment to see the browser go.
    await new Promise((r) => setTimeout(r, 50));
    holder();

    expect(await until(() => !printerDownloadGate.inFlight, 1000)).toBe(true);
    expect(printer.seen.order).toEqual([]);
  });
});
