/** Whether what the service knows about the printer is current, and how old it is if not. */

export interface ConnectionInfo {
  /** `false` means every printer value the service returns is its last known one. */
  live: boolean;
  lastMessageAt: string | null;
  ageSec: number | null;
}

interface ConnectionSource {
  readonly isConnected: boolean;
  readonly lastMessageAt?: number | null;
}

export function connectionInfo(
  bridge: ConnectionSource | null | undefined,
  now = Date.now(),
): ConnectionInfo {
  const at = bridge?.lastMessageAt ?? null;
  return {
    live: bridge?.isConnected ?? false,
    lastMessageAt: at === null ? null : new Date(at).toISOString(),
    ageSec: at === null ? null : Math.max(0, Math.round((now - at) / 1000)),
  };
}

/** The warning for a caller that is about to read stale values, or `null` when live. */
export function staleNotice(
  bridge: ConnectionSource | null | undefined,
  now = Date.now(),
): string | null {
  const { live, ageSec } = connectionInfo(bridge, now);
  if (live) return null;
  const age =
    ageSec === null
      ? 'nothing received from it yet'
      : `last heard from it ${ageSec} s ago; the values can be older`;
  return `WARNING: STALE DATA. The service is not connected to the printer (${age}). These are last known values, not the current state.`;
}
