import type { TransportState } from '../model/types';
import type { Transport } from '../ports/transport';
import { encodeSerialFrame, SerialDeframer } from './serialFraming';
import { isNodeWritable, WRITE_CALLBACK_GRACE_MS, WriteTracker } from './writeTracker';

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
export const SERIAL_WRITE_CALLBACK_GRACE_MS = WRITE_CALLBACK_GRACE_MS;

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
  private readonly writes: WriteTracker;

  constructor(port: SerialPortLike, opts?: SerialTransportOptions) {
    this.port = port;
    this.writes = new WriteTracker(opts?.writeCallback ?? isNodeWritable(port));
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
    const write = this.writes.issue();
    try {
      this.port.write(encodeSerialFrame(bytes), write.callback);
    } catch (err) {
      write.settle(); // nothing was queued
      throw err;
    }
  }

  /** Resolves when every frame passed to send() so far has been handed to the
   *  OS (or its write failed), by the port's write callbacks. Not the radio
   *  receiving it: the OS may still buffer the bytes. A port not known to
   *  call write callbacks is waited on for at most
   *  {@link SERIAL_WRITE_CALLBACK_GRACE_MS}. */
  whenWritten(): Promise<void> {
    return this.writes.whenWritten();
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
