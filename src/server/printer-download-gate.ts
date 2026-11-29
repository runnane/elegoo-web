/**
 * One gate in front of the printer's `/download` (ELEG-205).
 *
 * The printer's HTTP server copes badly with concurrent downloads, and the background
 * precache (ELEG-201) serialises only its own. A browser download, `POST /api/files/precache`
 * and the Moonraker file route all reach `/download` too, so every one of them takes a turn
 * here first: at most one printer download is in flight at a time. The timelapse video proxy
 * takes a turn per upstream request too (ELEG-212), and gives it back after
 * `TIMELAPSE_IDLE_RELEASE_MS` without bytes so a paused video cannot hold it.
 *
 * Priority: a `user` request waits ahead of every queued `background` one (first come,
 * first served inside a priority). An in-flight download is never aborted or pre-empted —
 * only the order of the waiting ones changes.
 *
 * Reads only. Nothing here talks to the printer; callers do, while they hold a turn.
 */

export type DownloadPriority = 'user' | 'background';

/** Release the turn. Safe to call more than once. */
export type ReleaseDownload = () => void;

interface Waiter {
  priority: DownloadPriority;
  grant: (release: ReleaseDownload) => void;
}

export class PrinterDownloadGate {
  private busy = false;
  private readonly waiting: Waiter[] = [];

  /** Whether a download holds the turn right now (for tests and logging). */
  get inFlight(): boolean {
    return this.busy;
  }

  /** How many requests are waiting for a turn. */
  get queued(): number {
    return this.waiting.length;
  }

  /** Wait for the turn. Resolves with the release function, which the holder must call. */
  acquire(priority: DownloadPriority = 'user'): Promise<ReleaseDownload> {
    return new Promise((resolve) => {
      const waiter: Waiter = { priority, grant: resolve };
      if (!this.busy) {
        this.busy = true;
        resolve(this.makeRelease());
        return;
      }
      if (priority === 'user') {
        // Ahead of every background waiter, behind the user waiters already queued.
        const firstBackground = this.waiting.findIndex((w) => w.priority === 'background');
        if (firstBackground === -1) this.waiting.push(waiter);
        else this.waiting.splice(firstBackground, 0, waiter);
      } else {
        this.waiting.push(waiter);
      }
    });
  }

  /** Run `fn` while holding the turn; the turn is released however `fn` ends. */
  async run<T>(priority: DownloadPriority, fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire(priority);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private makeRelease(): ReleaseDownload {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next) next.grant(this.makeRelease());
      else this.busy = false;
    };
  }
}

/** The process-wide gate: one printer, one `/download`. */
export const printerDownloadGate = new PrinterDownloadGate();
