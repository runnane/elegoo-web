/**
 * The chunked G-code upload to the printer (`PUT /upload`), shared by the REST API and the
 * Moonraker server.
 *
 * A failed chunk is logged with what the printer actually answered: the HTTP status and a
 * short excerpt of the body (ELEG-250). Before that, a reply that was not JSON became a
 * bare `error_code: -1` and nothing said why.
 *
 * The excerpt goes to the log only. It is bounded, has control characters and line breaks
 * collapsed so a reply cannot forge log lines, and has the printer password (sent as
 * `X-Token`) replaced in case the reply echoes it.
 */
import { request as httpRequest } from 'http';
import { getLogger } from './logger.js';

const log = getLogger('Upload');

/** The longest body excerpt a log line carries. */
export const EXCERPT_LIMIT = 200;

/** The printer's "offset mismatch" code: the one failure that is retried, once. */
const OFFSET_MISMATCH = 9000;

export interface ChunkUpload {
  printerIp: string;
  /** The printer's HTTP port. Only tests set it. */
  port?: number;
  uploadPath: string;
  password: string;
  fileName: string;
  md5: string;
  chunk: Buffer;
  rangeStart: number;
  rangeEnd: number;
  totalSize: number;
}

export interface ChunkReply {
  /** The printer's `error_code`, or -1 when the reply carried no numeric one. */
  error_code: number;
  /** The HTTP status of the reply. */
  status: number;
  /** Sanitised start of the reply body; absent when the body was empty. */
  excerpt?: string;
}

export type ChunkOutcome = { ok: true } | { ok: false; errorCode: number; httpStatus: number };

function excerptOf(body: string, password: string): string | undefined {
  // Redact before truncating, so a cut can never leave part of the password behind.
  const safe = password ? body.split(password).join('[redacted]') : body;
  const line = safe.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
  if (!line) return undefined;
  return line.length > EXCERPT_LIMIT ? `${line.slice(0, EXCERPT_LIMIT)}...` : line;
}

function errorCodeOf(body: string): number {
  try {
    const code = (JSON.parse(body) as { error_code?: unknown } | null)?.error_code;
    return typeof code === 'number' ? code : -1;
  } catch {
    return -1;
  }
}

/** PUT one chunk. Rejects only when no HTTP reply arrived at all. */
function putChunk(upload: ChunkUpload): Promise<ChunkReply> {
  const { chunk, password, rangeStart, rangeEnd, totalSize } = upload;
  return new Promise((resolve, reject) => {
    const fail = (err: Error) => reject(new Error(`${err.message} (at offset ${rangeStart})`));
    const req = httpRequest(
      {
        hostname: upload.printerIp,
        port: upload.port ?? 80,
        path: upload.uploadPath,
        method: 'PUT',
        timeout: 30_000,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': chunk.length,
          'Content-Range': `bytes ${rangeStart}-${rangeEnd}/${totalSize}`,
          'X-Token': password,
          'X-File-Name': encodeURIComponent(upload.fileName),
          'X-File-MD5': upload.md5,
        },
      },
      (res) => {
        let body = '';
        const reply = (error_code: number): ChunkReply => ({
          error_code,
          status: res.statusCode ?? 0,
          excerpt: excerptOf(body, password),
        });
        res.on('data', (d: Buffer) => {
          body += d.toString();
        });
        res.on('end', () => resolve(reply(errorCodeOf(body))));
        // A reply cut off part-way never ends. It is a failure, whatever had arrived.
        res.on('close', () => {
          if (!res.complete) resolve(reply(-1));
        });
      },
    );
    req.on('error', fail);
    req.on('timeout', () => {
      req.destroy();
      fail(new Error('Upload chunk timeout'));
    });
    req.write(chunk);
    req.end();
  });
}

/** PUT one chunk, retrying once on an offset mismatch, and log the failure if it stays one. */
export async function uploadChunk(upload: ChunkUpload): Promise<ChunkOutcome> {
  let reply = await putChunk(upload);
  if (reply.error_code === OFFSET_MISMATCH) reply = await putChunk(upload);
  if (reply.error_code === 0) return { ok: true };

  const detail = reply.excerpt === undefined ? '' : `, body ${JSON.stringify(reply.excerpt)}`;
  log.warn(
    `Upload chunk failed at offset ${upload.rangeStart}: error_code ${reply.error_code}, HTTP ${reply.status}${detail}`,
  );
  return { ok: false, errorCode: reply.error_code, httpStatus: reply.status };
}
