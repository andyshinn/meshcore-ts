import * as net from 'node:net';
import type { TransportState } from '../model/types';
import type { Transport } from '../ports/transport';
import { encodeSerialFrame, SerialDeframer } from './serialFraming';
import { isNodeWritable, WriteTracker } from './writeTracker';

/**
 * Minimal structural view of a node:net Socket — satisfied by a real
 * `net.Socket` and by test fakes. Mirrors the duck-typed `SerialPortLike`:
 * we only touch the few members the transport actually uses.
 */
export interface SocketLike {
  /** net.Socket returns a boolean, ignored. `cb` runs once the bytes are
   *  handed to the OS, or the write fails, as net.Socket's write callback
   *  does. A socket that is not a Node.js Writable stream may ignore it; see
   *  {@link TcpTransport.whenWritten}. */
  write(bytes: Uint8Array, cb?: (err?: Error | null) => void): unknown;
  destroy(): unknown;
  readonly destroyed?: boolean;
  on(event: 'connect' | 'close', cb: () => void): unknown;
  on(event: 'data', cb: (chunk: Uint8Array) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
}

export interface TcpTransportOptions {
  /** Host to dial. */
  host: string;
  /** TCP port to dial. */
  port: number;
  /** Reject connect() if no 'connect' arrives within this many ms. Default 10000. */
  connectTimeoutMs?: number;
  /** Max companion-frame payload size for the de-framer. Default 256. */
  maxFrameBytes?: number;
  /**
   * Test seam: build the socket. Defaults to `net.createConnection`, which both
   * creates the socket and starts dialing — so connect() just waits for events.
   */
  createSocket?: (host: string, port: number) => SocketLike;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10000;

/**
 * Complete, batteries-included TCP transport for the MeshCore companion
 * protocol. Unlike Serial/BLE (which are bring-your-own-driver adapters), TCP's
 * only driver is the `node:net` builtin, so this transport owns its socket and
 * its connect/close lifecycle. The wire framing is identical to serial
 * (`[0x3c]`/`[0x3e][uint16 LE length][payload]`), so it reuses
 * `SerialDeframer` + `encodeSerialFrame` rather than reimplementing framing.
 */
export class TcpTransport implements Transport {
  private readonly host: string;
  private readonly port: number;
  private readonly connectTimeoutMs: number;
  private readonly createSocket: (host: string, port: number) => SocketLike;
  private readonly deframer: SerialDeframer;
  private socket?: SocketLike;
  private dataCb?: (chunk: Uint8Array) => void;
  private stateCb?: (s: TransportState) => void;
  private state: TransportState = 'idle';
  /** Writes to the current socket whose callbacks have not run, one tracker
   *  per socket, so whether a socket calls write callbacks is judged on its
   *  own and an old socket's late callback can't touch a newer socket's
   *  writes. A socket's writes count as settled once it is released: a
   *  destroyed socket drops what it had not handed to the OS. */
  private writes?: WriteTracker;
  /** The in-flight dial, so a second connect() while dialing can join it. */
  private pendingConnect?: Promise<void>;

  constructor(opts: TcpTransportOptions) {
    this.host = opts.host;
    this.port = opts.port;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.createSocket = opts.createSocket ?? ((host, port) => net.createConnection({ host, port }));
    this.deframer = new SerialDeframer({ maxFrameBytes: opts.maxFrameBytes });
  }

  /**
   * Dial host:port. Resolves on the socket's 'connect' event, rejects on a
   * socket 'error' or if no connection completes within connectTimeoutMs.
   * Calling it again while a dial is still in progress returns that dial's
   * promise rather than starting a second one; calling it while connected
   * rejects.
   */
  connect(): Promise<void> {
    if (this.pendingConnect) return this.pendingConnect;
    if (this.socket) {
      return Promise.reject(new Error('TcpTransport.connect: already connected'));
    }
    // setState() drops pendingConnect as soon as the dial settles, so a
    // connect() made from a state callback starts a fresh dial.
    const pending = this.dial();
    this.pendingConnect = pending;
    return pending;
  }

  private dial(): Promise<void> {
    this.setState('connecting');
    const socket = this.createSocket(this.host, this.port);
    this.socket = socket;
    // net.Socket always calls write callbacks; trust any Writable the same way.
    this.writes = new WriteTracker(isNodeWritable(socket));

    socket.on('data', (chunk) => {
      if (this.socket !== socket) return;
      for (const frame of this.deframer.push(chunk)) this.dataCb?.(frame);
    });
    // Every socket ends in 'close' (remote hang-up, close(), or a failed
    // connect). Let go of it there so connect() can dial again: firmware takes
    // a new client at any time. A closed socket is idle, even one that saw a
    // runtime error first (node:net always follows an error with 'close'), as
    // SerialTransport does on a port 'close'. A failed dial releases its
    // socket before destroying it, so this is a no-op there and the dial's
    // 'error' stands until the next connect() or close().
    socket.on('close', () => {
      if (!this.release(socket)) return;
      this.setState('idle');
    });

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error): void => {
        settled = true;
        clearTimeout(timer);
        // Release before destroy so the 'close' that follows is a no-op.
        if (this.release(socket)) this.setState('error');
        socket.destroy();
        reject(err);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        fail(new Error(`TcpTransport: connect to ${this.host}:${this.port} timed out after ${this.connectTimeoutMs}ms`));
      }, this.connectTimeoutMs);

      socket.on('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.setState('connected');
        resolve();
      });
      socket.on('error', (err) => {
        if (settled) {
          if (this.socket === socket) this.setState('error'); // post-connect runtime error
          return;
        }
        fail(err);
      });
      // close() while still dialing: settle now rather than leaving the
      // promise to the timer, which would later flip a newer connection to 'error'.
      socket.on('close', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`TcpTransport: connect to ${this.host}:${this.port} closed before it completed`));
      });
    });
  }

  /**
   * Destroy the socket and return to idle, including after a failed connect or
   * a socket error. Safe to call when never connected.
   */
  async close(): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      if (socket) this.release(socket);
      if (this.state !== 'idle') this.setState('idle');
      return;
    }
    await new Promise<void>((resolve) => {
      socket.on('close', () => resolve());
      socket.destroy();
    });
  }

  /** Resolves once the socket has queued the frame, not once its bytes left
   *  the host: net.Socket buffers writes (and, while dialing, holds them until
   *  the connection opens). */
  async send(bytes: Uint8Array): Promise<void> {
    if (!this.socket || !this.writes) throw new Error('TcpTransport.send: not connected');
    const write = this.writes.issue();
    try {
      this.socket.write(encodeSerialFrame(bytes), write.callback);
    } catch (err) {
      write.settle(); // nothing was queued
      throw err;
    }
  }

  /** Resolves when every frame passed to send() so far has been handed to the
   *  OS (or its write failed), by the socket's write callbacks, or was dropped
   *  because its socket closed or the dial failed. Not the radio receiving it:
   *  the OS may still buffer the bytes. A socket that is not a Node.js
   *  Writable stream (a custom `createSocket`) is waited on for at most
   *  10 seconds until that socket first calls a write callback. */
  whenWritten(): Promise<void> {
    return this.writes?.whenWritten() ?? Promise.resolve();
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

  /** Forget `socket` if it is still the current one. Returns whether it was. */
  private release(socket: SocketLike): boolean {
    if (this.socket !== socket) return false;
    this.socket = undefined;
    // Its unsent writes are dropped with it and can no longer reach the radio.
    this.writes?.settleAll();
    this.writes = undefined;
    // The byte stream ended, so any buffered partial frame is now garbage.
    // Without this the stale tail splices itself into the first bytes of the
    // next connection: push() only resyncs on an INVALID header, and a partial
    // frame's header is valid, so it fabricates one bogus frame and swallows
    // the real frames behind it. (Firmware likewise forgets its received frame
    // header when it switches to a new client.)
    this.deframer.reset();
    return true;
  }

  private setState(s: TransportState): void {
    // Leaving 'connecting' means the dial has settled (connected, failed, or
    // closed). Forget it here rather than in a promise callback: that runs a
    // microtask later, after state listeners that may already call connect().
    if (s !== 'connecting') this.pendingConnect = undefined;
    this.state = s;
    this.stateCb?.(s);
  }
}

/** Factory mirroring createBleTransport — returns a ready-to-connect TcpTransport. */
export function createTcpTransport(opts: TcpTransportOptions): TcpTransport {
  return new TcpTransport(opts);
}
