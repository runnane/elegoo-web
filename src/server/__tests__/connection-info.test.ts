import { describe, expect, it } from 'vitest';
import { connectionInfo, staleNotice } from '../connection-info.js';

describe('staleNotice', () => {
  it('is silent while live and gives the age when not', () => {
    expect(staleNotice({ isConnected: true, lastMessageAt: 0 }, 5000)).toBeNull();
    expect(staleNotice({ isConnected: false, lastMessageAt: 1000 }, 61_000)).toMatch(
      /STALE DATA.*last heard from it 60 s ago; the values can be older/,
    );
    expect(staleNotice(null)).toMatch(/nothing received from it yet/);
    expect(connectionInfo({ isConnected: false, lastMessageAt: null })).toEqual({
      live: false,
      lastMessageAt: null,
      ageSec: null,
    });
  });
});
