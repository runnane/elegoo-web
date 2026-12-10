import { describe, expect, it } from 'vitest';
import { allowOriginFor, parseCorsPolicy } from '../server/cors.js';
import { multipartBoundary, trimTrailingSlashes } from '../server/http-text.js';

// ELEG-233: CodeQL js/polynomial-redos. Each hostile input is long enough that the old
// quadratic regex takes many seconds; the linear helpers finish in well under 200 ms.
const HOSTILE = 50_000;
const BUDGET_MS = 200;

function timed<T>(fn: () => T): { value: T; ms: number } {
  const t0 = performance.now();
  const value = fn();
  return { value, ms: performance.now() - t0 };
}

describe('trimTrailingSlashes', () => {
  it('strips only trailing slashes', () => {
    expect(trimTrailingSlashes('http://a.test///')).toBe('http://a.test');
    expect(trimTrailingSlashes('http://a.test')).toBe('http://a.test');
    expect(trimTrailingSlashes('///')).toBe('');
    expect(trimTrailingSlashes('')).toBe('');
    expect(trimTrailingSlashes('a//b/')).toBe('a//b');
  });

  it('is linear on a long run of slashes ended by another character', () => {
    const hostile = `${'/'.repeat(HOSTILE)}x`;
    const { value, ms } = timed(() => trimTrailingSlashes(hostile));
    expect(value).toBe(hostile);
    expect(ms).toBeLessThan(BUDGET_MS);
  });
});

describe('allowOriginFor with a hostile Origin', () => {
  it('rejects quickly and still matches the normal case', () => {
    const policy = parseCorsPolicy('http://ok.test/');
    expect(allowOriginFor(policy, 'http://ok.test//')).toBe('http://ok.test//');
    const hostile = `${'/'.repeat(HOSTILE)}x`;
    const { value, ms } = timed(() => allowOriginFor(policy, hostile));
    expect(value).toBeNull();
    expect(ms).toBeLessThan(BUDGET_MS);
  });
});

describe('multipartBoundary', () => {
  it('extracts the boundary up to the next semicolon', () => {
    expect(multipartBoundary('multipart/form-data; boundary=abc123')).toBe('abc123');
    expect(multipartBoundary('multipart/form-data; boundary=abc123; charset=utf-8')).toBe('abc123');
    expect(multipartBoundary('multipart/form-data')).toBeNull();
    expect(multipartBoundary('multipart/form-data; boundary=')).toBeNull();
    expect(multipartBoundary('multipart/form-data; boundary=;x')).toBeNull();
  });

  it('is linear on a long header with repeated boundary= and no terminator', () => {
    // The trailing newline makes `.` stop short of `$`, so the old regex failed from
    // every one of the ~5k start positions after scanning to the end each time.
    const hostile = `${'boundary='.repeat((HOSTILE * 4) / 9)}\n`;
    const { value, ms } = timed(() => multipartBoundary(hostile));
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(value).toBe(hostile.slice('boundary='.length));
  });
});
