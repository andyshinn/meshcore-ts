/** How long whenWritten waits for a write callback from a port or socket not
 *  known to call one: it may ignore the callback, and waiting would hold
 *  runCli's reply tags forever. Once it calls one, it is known to. */
export const WRITE_CALLBACK_GRACE_MS = 10_000;

/** True for a Node.js Writable stream (node-serialport's SerialPort and
 *  node:net's Socket are Duplexes), whose `write` always calls its callback,
 *  in write order. */
export function isNodeWritable(stream: object): boolean {
  const s = stream as { writableLength?: unknown; writableHighWaterMark?: unknown };
  return typeof s.writableLength === 'number' && typeof s.writableHighWaterMark === 'number';
}

/**
 * Tracks writes handed to a callback-style `write(bytes, cb)` until their
 * callbacks run, for a transport's `whenWritten()`. Shared by the serial and
 * TCP transports.
 */
export class WriteTracker {
  /** Writes issued, numbering the next one. */
  private writesIssued = 0;
  /** Writes whose callback has not run, by number (ascending) to the
   *  `performance.now()` time each was issued. */
  private readonly unwritten = new Map<number, number>();
  /** True when the writer is known to call write callbacks: declared, or seen. */
  private reportsWrites: boolean;
  private writtenWaiters: { upTo: number; resolve: () => void }[] = [];

  constructor(reportsWrites: boolean) {
    this.reportsWrites = reportsWrites;
  }

  /** Mark the writer as known to call write callbacks. */
  trustCallbacks(): void {
    this.reportsWrites = true;
  }

  /** Start tracking a write. Pass `callback` to `write()`; call `settle` if
   *  `write()` throws (nothing was queued). */
  issue(): { callback: () => void; settle: () => void } {
    const now = performance.now();
    if (!this.reportsWrites) this.forgetUnreported(now);
    const n = this.writesIssued++;
    this.unwritten.set(n, now);
    return {
      callback: () => {
        this.reportsWrites = true;
        this.settleWrite(n);
      },
      settle: () => this.settleWrite(n),
    };
  }

  /** Count every write issued so far as settled, for when the writer dropped
   *  them (a destroyed socket). A callback that runs later is a no-op. */
  settleAll(): void {
    if (this.unwritten.size === 0) return;
    this.unwritten.clear();
    this.wakeWaiters();
  }

  /** Resolves when every write issued so far has called back (or was settled
   *  otherwise). A writer not known to call write callbacks is waited on for
   *  at most {@link WRITE_CALLBACK_GRACE_MS}. */
  whenWritten(): Promise<void> {
    const upTo = this.writesIssued - 1;
    if (!this.pendingUpTo(upTo)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const waiter = { upTo, resolve };
      this.writtenWaiters.push(waiter);
      if (this.reportsWrites) return;
      const timer = setTimeout(() => {
        // A writer that has called back since is waited on for real.
        if (this.reportsWrites) return;
        this.writtenWaiters = this.writtenWaiters.filter((w) => w !== waiter);
        resolve();
      }, WRITE_CALLBACK_GRACE_MS);
      (timer as { unref?: () => void }).unref?.();
    });
  }

  /** True while a write numbered `upTo` or lower has not called back. */
  private pendingUpTo(upTo: number): boolean {
    for (const n of this.unwritten.keys()) return n <= upTo; // ascending: the first is the lowest
    return false;
  }

  /** On a writer not known to call write callbacks, stop tracking writes
   *  issued over {@link WRITE_CALLBACK_GRACE_MS} ago: it may ignore the
   *  callback, and they would otherwise be kept forever. */
  private forgetUnreported(now: number): void {
    let forgot = false;
    for (const [n, issuedAt] of this.unwritten) {
      if (now - issuedAt < WRITE_CALLBACK_GRACE_MS) break;
      this.unwritten.delete(n);
      forgot = true;
    }
    if (forgot) this.wakeWaiters();
  }

  private settleWrite(n: number): void {
    if (this.unwritten.delete(n)) this.wakeWaiters();
  }

  private wakeWaiters(): void {
    const waiting = this.writtenWaiters;
    this.writtenWaiters = [];
    for (const w of waiting) {
      if (this.pendingUpTo(w.upTo)) this.writtenWaiters.push(w);
      else w.resolve();
    }
  }
}
