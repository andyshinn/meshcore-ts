import type { TransportState } from '../model/types';
import type { Transport } from '../ports/transport';
import { encodeSerialFrame, SerialDeframer } from './serialFraming';

/**
 * Minimal structural view of a node-serialport-style handle. The user passes
 * their own already-constructed port; meshcore-ts never imports serialport.
 */
export interface SerialPortLike {
  /** node-serialport returns a boolean, ignored. `cb` runs once the bytes are
   *  handed to the OS, or the write fails (node-serialport's write callback).
   *  A port may ignore it; see SerialTransportOptions.writeCallback. */
  write(bytes: Uint8Array, cb?: (err?: Error | null) => void): unknown;
  readonly isOpen?: boolean;
  on(event: 'data', cb: (chunk: Uint8Array) => void): unknown;
  on(event: 'open' | 'close', cb: () => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
}

/** How long {@link SerialTransport.whenWritten} waits for a write callback from
 *  a port not known to call one (see SerialTransportOptions.writeCallback):
 *  such a port may ignore it, and waiting would hold runCli's reply tags
 *  forever. Once such a port calls one, it is known to. */
export const SERIAL_WRITE_CALLBACK_GRACE_MS = 10_000;

export interface SerialTransportOptions {
  maxFrameBytes?: number;
  /** Whether the port calls `write`'s callback for every write. When true,
   *  whenWritten waits for the callbacks however long they take (a write
   *  queued on a stalled or closed port keeps runCli's tag held; a port that
   *  never calls back holds it forever). When false, it waits at most
   *  {@link SERIAL_WRITE_CALLBACK_GRACE_MS} until the port first calls one.
   *  Default: whether the port is a Node.js Writable stream (it has numeric
   *  `writableLength` and `writableHighWaterMark`), as node-serialport's
   *  SerialPort is. */
  writeCallback?: boolean;
}

/** True for a Node.js Writable stream (node-serialport's SerialPort is a
 *  Duplex), whose `write` always calls its callback, in write order. */
function isNodeWritable(port: SerialPortLike): boolean {
  const p = port as { writableLength?: unknown; writableHighWaterMark?: unknown };
  return typeof p.writableLength === 'number' && typeof p.writableHighWaterMark === 'number';
}

/**
 * Transport that frames the MeshCore serial protocol over a duck-typed port.
 * The user owns opening/closing the port; this only observes and frames it.
 */
export class SerialTransport implements Transport {
  private readonly port: SerialPortLike;
  private readonly deframer: SerialDeframer;
  private dataCb?: (chunk: Uint8Array) => void;
  private stateCb?: (s: TransportState) => void;
  private state: TransportState;
  /** Writes issued, numbering the next one. */
  private writesIssued = 0;
  /** Writes whose callback has not run, by number (ascending) to the
   *  `performance.now()` time each was issued. */
  private readonly unwritten = new Map<number, number>();
  /** True when the port is known to call write callbacks: declared, or seen. */
  private reportsWrites: boolean;
  private writtenWaiters: { upTo: number; resolve: () => void }[] = [];

  constructor(port: SerialPortLike, opts?: SerialTransportOptions) {
    this.port = port;
    this.reportsWrites = opts?.writeCallback ?? isNodeWritable(port);
    this.deframer = new SerialDeframer({ maxFrameBytes: opts?.maxFrameBytes });
    // No open-assumption: serialport opens asynchronously after construction.
    this.state = port.isOpen ? 'connected' : 'connecting';

    port.on('data', (chunk) => {
      for (const frame of this.deframer.push(chunk)) this.dataCb?.(frame);
    });
    port.on('open', () => this.setState('connected'));
    port.on('close', () => {
      // The byte stream ended, so any buffered partial frame is now garbage.
      // The consumer owns the port and may reopen this same object; without
      // this the stale tail survives and splices itself into the first bytes
      // of the next open. push() only resyncs on an INVALID header, and a
      // partial frame's header is valid, so the splice is not resynced away —
      // it fabricates one bogus frame and swallows the real frames behind it.
      this.deframer.reset();
      this.setState('idle');
    });
    // Deliberately NOT reset on 'error': a serialport 'error' does not imply
    // the stream ended (a failed write leaves the port open and the byte
    // stream flowing), so discarding the buffer there would drop a legitimate
    // in-flight partial frame. Errors that really do end the stream emit
    // 'close' as well, which is handled above.
    port.on('error', () => this.setState('error'));

    // If already open, announce 'connected' after construction so onStateChange
    // subscribers still see it — there is no 'open' event coming for a port
    // that was open before we got it. This microtask is queued HERE, at
    // construction, so it runs ahead of the one MeshCoreSession.start() queues
    // for the same case: this announcement drives the connect, and the
    // session's deferred drive finds the work done and stands down.
    if (this.state === 'connected') {
      queueMicrotask(() => this.stateCb?.('connected'));
    }
  }

  /** Resolves once the port has queued the frame, not once its bytes left the
   *  host: node-serialport queues writes, even across a close and reopen. */
  async send(bytes: Uint8Array): Promise<void> {
    const now = performance.now();
    if (!this.reportsWrites) this.forgetUnreported(now);
    const n = this.writesIssued++;
    this.unwritten.set(n, now);
    try {
      this.port.write(encodeSerialFrame(bytes), () => {
        this.reportsWrites = true;
        this.settleWrite(n);
      });
    } catch (err) {
      this.settleWrite(n); // nothing was queued
      throw err;
    }
  }

  /** Resolves when every frame passed to send() so far has been handed to the
   *  OS (or its write failed), by the port's write callbacks. Not the radio
   *  receiving it: the OS may still buffer the bytes. A port not known to
   *  call write callbacks is waited on for at most
   *  {@link SERIAL_WRITE_CALLBACK_GRACE_MS}. */
  whenWritten(): Promise<void> {
    const upTo = this.writesIssued - 1;
    if (!this.pendingUpTo(upTo)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const waiter = { upTo, resolve };
      this.writtenWaiters.push(waiter);
      if (this.reportsWrites) return;
      const timer = setTimeout(() => {
        // A port that has called back since is waited on for real.
        if (this.reportsWrites) return;
        this.writtenWaiters = this.writtenWaiters.filter((w) => w !== waiter);
        resolve();
      }, SERIAL_WRITE_CALLBACK_GRACE_MS);
      (timer as { unref?: () => void }).unref?.();
    });
  }

  /** True while a write numbered `upTo` or lower has not called back. */
  private pendingUpTo(upTo: number): boolean {
    for (const n of this.unwritten.keys()) return n <= upTo; // ascending: the first is the lowest
    return false;
  }

  /** On a port not known to call write callbacks, stop tracking writes
   *  issued over {@link SERIAL_WRITE_CALLBACK_GRACE_MS} ago: the port may
   *  ignore the callback, and they would otherwise be kept forever. */
  private forgetUnreported(now: number): void {
    let forgot = false;
    for (const [n, issuedAt] of this.unwritten) {
      if (now - issuedAt < SERIAL_WRITE_CALLBACK_GRACE_MS) break;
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

  onData(cb: (chunk: Uint8Array) => void): void {
    this.dataCb = cb;
  }

  onStateChange(cb: (s: TransportState) => void): void {
    this.stateCb = cb;
  }

  getState(): TransportState {
    return this.state;
  }

  private setState(s: TransportState): void {
    this.state = s;
    this.stateCb?.(s);
  }
}
