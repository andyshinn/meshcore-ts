import type { InProcessTransport, MockRadio } from '@andyshinn/meshcore-mock-radio';
import { onTestFinished } from 'vitest';
import type { Models, Ports } from '../../../../src/index.js';

/**
 * A `Ports.Transport` that can reconnect to the same mock radio, the way a TCP
 * or serial transport reconnects without the session being rebuilt.
 *
 * The mock's `InProcessTransport` is one-shot: once `faults.disconnect()` (or
 * `close()`) has run it stays `'idle'` for good. This wrapper forwards to the
 * current in-process link and, on `reconnect()`, swaps in a fresh
 * `radio.connectInProcess()` and announces `'connected'` so the session runs
 * its connect branch again.
 *
 * Stopgap: proposed upstream as `InProcessTransport.reconnect()`, after which
 * this file can go.
 */
export class ReconnectableTransport implements Ports.Transport {
  private dataCb?: (chunk: Uint8Array) => void;
  private stateCb?: (s: Models.TransportState) => void;
  /** The in-process link in use; replaced by {@link reconnect}. */
  current: InProcessTransport;

  constructor(private readonly radio: MockRadio) {
    this.current = this.attach(radio.connectInProcess());
    onTestFinished(() => this.current.close());
  }

  send(bytes: Uint8Array): Promise<void> {
    return this.current.send(bytes);
  }

  onData(cb: (chunk: Uint8Array) => void): void {
    this.dataCb = cb;
  }

  onStateChange(cb: (s: Models.TransportState) => void): void {
    this.stateCb = cb;
  }

  getState(): Models.TransportState {
    return this.current.getState();
  }

  /** Drop the link from the radio side (`faults.disconnect()` on the current link). */
  disconnect(): void {
    this.current.faults.disconnect();
  }

  /** Open a fresh in-process link to the radio and announce `'connected'`. */
  reconnect(): void {
    if (this.current.getState() === 'connected') throw new Error('still connected');
    this.current = this.attach(this.radio.connectInProcess());
    this.stateCb?.('connected');
  }

  private attach(t: InProcessTransport): InProcessTransport {
    t.onData((chunk) => {
      if (t === this.current) this.dataCb?.(chunk);
    });
    t.onStateChange((s) => {
      if (t === this.current) this.stateCb?.(s);
    });
    return t;
  }
}
