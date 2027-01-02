import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLogger, initLogger } from '../logger.js';

// Taken at module level on purpose: this is how nearly every server module does it, and
// it runs before anything can have called initLogger.
const early = getLogger('Early');

let dir: string;

function lines(file: string): Array<{ module?: string; message: string }> {
  return readFileSync(join(dir, 'logs', file), 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'eleg260-logger-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('a logger taken before initLogger (ELEG-260)', () => {
  it('writes to service.log and error.log once initLogger has run, each line once', async () => {
    initLogger(dir);
    early.info('early info');
    early.warn('early warning');
    getLogger('Late').warn('late warning');

    await vi.waitFor(() => expect(lines('error.log')).toHaveLength(2));
    await vi.waitFor(() => expect(lines('service.log')).toHaveLength(3));
    expect(lines('service.log')).toMatchObject([
      { module: 'Early', message: 'early info' },
      { module: 'Early', message: 'early warning' },
      { module: 'Late', message: 'late warning' },
    ]);
    expect(lines('error.log')).toMatchObject([
      { module: 'Early', message: 'early warning' },
      { module: 'Late', message: 'late warning' },
    ]);
  });
});
