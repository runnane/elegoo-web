/**
 * ELEG-250: a failed G-code upload chunk says what the printer answered — HTTP status and
 * a bounded, sanitised body excerpt in the log, the status in the client's error.
 *
 * Against a fake HTTP server on 127.0.0.1 and an ephemeral port; no printer, no MQTT. The
 * password is generated and obviously fake. The two upload routes are driven for real, with
 * the helper wrapped only to point it at the fake server's port instead of 80.
 */
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServiceConfig } from '../config.js';
import { initDataPaths, resetDataPathsForTest } from '../data-paths.js';
import { MoonrakerServer } from '../moonraker-server.js';
import type { MqttBridge } from '../mqtt-bridge.js';
import { EXCERPT_LIMIT, uploadChunk, type ChunkUpload } from '../printer-upload.js';
import { createRestRouter } from '../rest-api.js';
import type { StateStore } from '../state-store.js';

const shared = vi.hoisted(() => ({ lines: [] as string[], port: 0 }));

vi.mock('../logger.js', () => {
  const push = (message: string) => {
    shared.lines.push(message);
  };
  const logger = { info: push, warn: push, error: push, debug: push };
  return { getLogger: () => logger, getEventLogger: () => null };
});

vi.mock('../printer-upload.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../printer-upload.js')>();
  return {
    ...actual,
    uploadChunk: (u: ChunkUpload) => actual.uploadChunk({ ...u, port: u.port ?? shared.port }),
  };
});

const PASSWORD = 'pw-REDACTME-0000';
const OK = { status: 200, body: '{"error_code":0}' };

// ── the fake printer ───────────────────────────────────────────────────────

interface Reply {
  status: number;
  body: string;
  /** Promise more bytes than are sent, then drop the connection. */
  cutOff?: boolean;
  /** Append the request's X-Token to the body, as a careless error page might. */
  echoToken?: boolean;
}

let replies: Reply[] = [];
let requests: IncomingHttpHeaders[] = [];
let printer: Server;

const bridge = Object.assign(new EventEmitter(), { isConnected: true, sendCommand: vi.fn() });
const store = Object.assign(new EventEmitter(), { status: null });

const dataDir = mkdtempSync(join(tmpdir(), 'eleg-250-'));
const config = {
  printerIp: '127.0.0.1',
  printerPassword: PASSWORD,
  serviceApiKey: '',
  corsPolicy: { kind: 'none' },
  dataDir,
  moonrakerPort: 0,
  bindAddress: '127.0.0.1',
  servicePort: 8088,
  cameraEnabled: false,
} as unknown as ServiceConfig;

let restServer: Server;
let moonraker: MoonrakerServer;
let restBase = '';
let moonrakerBase = '';

const listen = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)),
  );
const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

beforeAll(async () => {
  initDataPaths(dataDir);
  printer = createServer((req, res) => {
    requests.push(req.headers);
    req.resume();
    req.on('end', () => {
      const reply = replies.shift() ?? { status: 599, body: 'no reply queued' };
      const body = reply.echoToken ? `${reply.body} ${req.headers['x-token']}` : reply.body;
      if (reply.cutOff) {
        res.writeHead(reply.status, { 'Content-Length': body.length + 100 });
        res.write(body, () => res.destroy());
        return;
      }
      res.writeHead(reply.status);
      res.end(body);
    });
  });
  shared.port = await listen(printer);

  restServer = createServer(
    createRestRouter(
      store as unknown as StateStore,
      config,
      null,
      null,
      bridge as unknown as MqttBridge,
    ),
  );
  restBase = `http://127.0.0.1:${await listen(restServer)}`;

  moonraker = new MoonrakerServer(
    store as unknown as StateStore,
    bridge as unknown as MqttBridge,
    config,
  );
  const http = (moonraker as unknown as { httpServer: Server }).httpServer;
  const listening = new Promise<void>((resolve) => http.once('listening', () => resolve()));
  moonraker.start();
  await listening;
  moonrakerBase = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterAll(async () => {
  moonraker.stop(); // starts a final async save of moonraker-db.json
  await close(restServer);
  await close(printer);
  await new Promise((resolve) => setTimeout(resolve, 50));
  resetDataPathsForTest();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  replies = [];
  requests = [];
  shared.lines.length = 0;
});

const chunkAt = (rangeStart: number): ChunkUpload => ({
  printerIp: '127.0.0.1',
  port: shared.port,
  uploadPath: '/upload',
  password: PASSWORD,
  fileName: 'part.txt',
  md5: '0'.repeat(32),
  chunk: Buffer.from('abcd'),
  rangeStart,
  rangeEnd: rangeStart + 3,
  totalSize: rangeStart + 4,
});

const failureLines = () => shared.lines.filter((l) => l.startsWith('Upload chunk failed'));

// ── the helper ─────────────────────────────────────────────────────────────

describe('uploadChunk', () => {
  it.each([
    [503, '<html>busy</html>'],
    [413, 'too large'],
  ])('reports the status and body of a non-JSON %i reply', async (status, body) => {
    replies = [{ status, body }];
    expect(await uploadChunk(chunkAt(1048576))).toEqual({
      ok: false,
      errorCode: -1,
      httpStatus: status,
    });
    expect(failureLines()).toEqual([
      `Upload chunk failed at offset 1048576: error_code -1, HTTP ${status}, body "${body}"`,
    ]);
    expect(requests).toHaveLength(1);
  });

  it('says nothing about a body when there is none', async () => {
    replies = [{ status: 500, body: '' }];
    await uploadChunk(chunkAt(0));
    expect(failureLines()).toEqual(['Upload chunk failed at offset 0: error_code -1, HTTP 500']);
  });

  it.each(['{}', 'null', '"ok"', '{"error_code":"0"}', '{"error_code":null}'])(
    'treats %s, which has no numeric error_code, as a failure',
    async (body) => {
      replies = [{ status: 200, body }];
      expect(await uploadChunk(chunkAt(0))).toEqual({ ok: false, errorCode: -1, httpStatus: 200 });
    },
  );

  it('succeeds on error_code 0 and logs no failure', async () => {
    replies = [OK];
    expect(await uploadChunk(chunkAt(0))).toEqual({ ok: true });
    expect(failureLines()).toEqual([]);
  });

  it('passes a JSON error_code through without retrying', async () => {
    replies = [{ status: 200, body: '{"error_code":1003}' }, OK];
    expect(await uploadChunk(chunkAt(0))).toEqual({ ok: false, errorCode: 1003, httpStatus: 200 });
    expect(requests).toHaveLength(1);
    expect(failureLines()).toHaveLength(1);
  });

  it('retries an offset mismatch (9000), and logs nothing when the retry succeeds', async () => {
    replies = [{ status: 200, body: '{"error_code":9000}' }, OK];
    expect(await uploadChunk(chunkAt(0))).toEqual({ ok: true });
    expect(requests).toHaveLength(2);
    expect(failureLines()).toEqual([]);
  });

  it('retries 9000 only once, and logs one line', async () => {
    const mismatch = { status: 200, body: '{"error_code":9000}' };
    replies = [mismatch, mismatch, OK];
    expect(await uploadChunk(chunkAt(0))).toEqual({ ok: false, errorCode: 9000, httpStatus: 200 });
    expect(requests).toHaveLength(2);
    expect(failureLines()).toHaveLength(1);
  });

  it('collapses control characters and bounds the excerpt', async () => {
    replies = [{ status: 500, body: `a\r\n\r\nFORGED\u0000\u001b\u2028b ${'x'.repeat(5000)}` }];
    await uploadChunk(chunkAt(0));
    const excerpt = `a FORGED b ${'x'.repeat(EXCERPT_LIMIT - 11)}...`;
    expect(failureLines()).toEqual([
      `Upload chunk failed at offset 0: error_code -1, HTTP 500, body "${excerpt}"`,
    ]);
  });

  it('never logs the password, even when the reply echoes it across the cut', async () => {
    replies = [{ status: 500, body: 'y'.repeat(EXCERPT_LIMIT - 5), echoToken: true }];
    await uploadChunk(chunkAt(0));
    expect(requests[0]['x-token']).toBe(PASSWORD);
    expect(failureLines()).toHaveLength(1);
    expect(shared.lines.join('\n')).not.toContain('pw-');
  });

  it('treats a reply cut off part-way as a failure that keeps the status', async () => {
    replies = [{ status: 200, body: '{"error_code":0}', cutOff: true }];
    expect(await uploadChunk(chunkAt(0))).toEqual({ ok: false, errorCode: -1, httpStatus: 200 });
  });

  it('rejects with the offset when no reply arrives at all', async () => {
    const dead = createServer();
    const port = await listen(dead);
    await close(dead);
    await expect(uploadChunk({ ...chunkAt(1048576), port })).rejects.toThrow(
      /ECONNREFUSED.*\(at offset 1048576\)/,
    );
  });
});

// ── the two routes ─────────────────────────────────────────────────────────

async function upload(url: string): Promise<{ status: number; body: unknown }> {
  const form = new FormData();
  // Two chunks, so the failing offset is the second one. Not `.gcode`: nothing to cache.
  form.append('file', new Blob([Buffer.alloc(1024 * 1024 + 10)]), 'part.txt');
  const res = await fetch(url, { method: 'POST', body: form });
  return { status: res.status, body: await res.json() };
}

const failSecondChunk = (): Reply[] => [OK, { status: 503, body: 'printer says no' }];
const LOGGED =
  'Upload chunk failed at offset 1048576: error_code -1, HTTP 503, body "printer says no"';

describe('the upload routes', () => {
  it('REST: adds the HTTP status to the error and keeps the body out of it', async () => {
    replies = failSecondChunk();
    expect(await upload(`${restBase}/api/files/upload`)).toEqual({
      status: 502,
      body: { error: 'Upload failed at offset 1048576', error_code: -1, http_status: 503 },
    });
    expect(failureLines()).toEqual([LOGGED]);
  });

  it('Moonraker: adds the HTTP status to the error and keeps the body out of it', async () => {
    replies = failSecondChunk();
    expect(await upload(`${moonrakerBase}/server/files/upload`)).toEqual({
      status: 502,
      body: {
        error: { code: 502, message: 'Upload failed at offset 1048576 (error -1)' },
        http_status: 503,
      },
    });
    expect(failureLines()).toEqual([LOGGED]);
  });
});
