import type { InProcessTransport, MockRadio } from '@andyshinn/meshcore-mock-radio';
import { onTestFinished } from 'vitest';
import type { Ports } from '../../../../src/index.js';

type TransportState = ReturnType<Ports.Transport['getState']>;

/**
 * A `Ports.Transport` over the mock's in-process link that can reconnect,
 * the way a BLE or TCP transport comes back after the radio drops the link.
 *
 * The mock's `InProcessTransport` is single-use: once `faults.disconnect()`
 * closes it, it stays `'idle'`. `relink()` opens a fresh in-process connection
 * to the same radio, moves the session's callbacks onto it and reports
 * `'connected'`, so the same `MeshCoreSession` runs its reconnect path.
 *
 * Stopgap for a reconnectable in-process transport in the mock.
 */
export class RelinkableTransport implements Ports.Transport {
  private inner: InProcessTransport;
  private dataCb?: (chunk: Uint8Array) => void;
  private stateCb?: (s: TransportState) => void;

  constructor(
    private readonly radio: MockRadio,
    first: InProcessTransport = radio.connectInProcess(),
  ) {
    this.inner = first;
    onTestFinished(() => this.inner.close());
  }

  /** The current connection's live fault controls. */
  get faults(): InProcessTransport['faults'] {
    return this.inner.faults;
  }

  send(bytes: Uint8Array): Promise<void> {
    return this.inner.send(bytes);
  }

  onData(cb: (chunk: Uint8Array) => void): void {
    this.dataCb = cb;
    this.inner.onData(cb);
  }

  onStateChange(cb: (s: TransportState) => void): void {
    this.stateCb = cb;
    this.inner.onStateChange(cb);
  }

  getState(): TransportState {
    return this.inner.getState();
  }

  /** Open a new connection to the radio and report `'connected'`. */
  relink(): void {
    this.inner = this.radio.connectInProcess();
    if (this.dataCb) this.inner.onData(this.dataCb);
    if (this.stateCb) this.inner.onStateChange(this.stateCb);
    this.stateCb?.('connected');
  }
}
