import { afterEach, describe, expect, it } from 'vitest';
import { MoonrakerDatabase } from '../server/moonraker-server.js';

afterEach(() => {
  // A red run must not poison other tests.
  delete (Object.prototype as Record<string, unknown>).polluted;
});

describe('MoonrakerDatabase.postItem prototype pollution', () => {
  it.each([
    '__proto__.polluted',
    'constructor.prototype.polluted',
    'a.__proto__.polluted',
    'a.b.__proto__',
    'a.constructor.prototype.polluted',
    '__proto__',
    'constructor',
    'prototype',
  ])('does not write through %s onto Object.prototype', (key) => {
    const db = new MoonrakerDatabase('/nonexistent');
    const value = JSON.parse('{"__proto__":{"polluted":1}}') as unknown;
    db.postItem('ns', key, 1);
    db.postItem('ns', key, value);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    // The rejected key is a no-op: nothing is stored, not even half-built intermediates.
    expect(db.getItem('ns').value).toEqual({});
  });

  it('still stores plain and dotted keys', () => {
    const db = new MoonrakerDatabase('/nonexistent');
    db.postItem('ns', 'plain', 1);
    db.postItem('ns', 'a.b.c', 2);
    expect(db.getItem('ns', 'plain').value).toBe(1);
    expect(db.getItem('ns', 'a.b.c').value).toBe(2);
  });
});
