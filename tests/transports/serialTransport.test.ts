import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { SERIAL_WRITE_CALLBACK_GRACE_MS, SerialTransport } from '../../src/transports/serialTransport';

// Minimal node-serialport stand-in: EventEmitter + write() + isOpen.
class FakeSerialPort extends EventEmitter {
  isOpen = false;
  writes: Uint8Array[] = [];
  write(bytes: Uint8Array): boolean {
    this.writes.push(bytes);
    return true;
  }
}

// device→host wire frame: [0x3e][len LE][payload]
function wire(payload: number[]): Uint8Array {
  return Uint8Array.from([0x3e, payload.length & 0xff, (payload.length >> 8) & 0xff, ...payload]);
}

describe('SerialTransport', () => {
  it('starts in "connecting" when the port is not yet open', () => {
    const t = new SerialTransport(new FakeSerialPort());
    expect(t.getState()).toBe('connecting');
  });

  it('starts in "connected" when the port is already open', () => {
    const port = new FakeSerialPort();
    port.isOpen = true;
    expect(new SerialTransport(port).getState()).toBe('connected');
  });

  it('emits "connected" on the next microtask when already open', async () => {
    const port = new FakeSerialPort();
    port.isOpen = true;
    const t = new SerialTransport(port);
    const states: string[] = [];
    t.onStateChange((s) => states.push(s));
    await Promise.resolve();
    expect(states).toEqual(['connected']);
  });

  it('maps open/close/error events to transport state', () => {
    const port = new FakeSerialPort();
    const t = new SerialTransport(port);
    const states: string[] = [];
    t.onStateChange((s) => states.push(s));
    port.emit('open');
    port.emit('error', new Error('boom'));
    port.emit('close');
    expect(states).toEqual(['connected', 'error', 'idle']);
    expect(t.getState()).toBe('idle');
  });

  it('de-frames inbound data into whole companion frames on onData', () => {
    const port = new FakeSerialPort();
    const t = new SerialTransport(port);
    const frames: number[][] = [];
    t.onData((f) => frames.push([...f]));
    port.emit('data', wire([1, 2, 3]));
    port.emit('data', Uint8Array.from([...wire([4]), 0x3e, 0x02, 0x00, 0x05])); // 2nd frame split
    port.emit('data', Uint8Array.from([0x06]));
    expect(frames).toEqual([[1, 2, 3], [4], [5, 6]]);
  });

  it('drops a buffered partial frame on close so a reopen is not spliced into it', () => {
    const port = new FakeSerialPort();
    const t = new SerialTransport(port);
    const frames: number[][] = [];
    t.onData((f) => frames.push([...f]));

    // A truncated frame left in the buffer when the port goes away: the header
    // is valid (0x3e, 16 payload bytes) but only 2 payload bytes arrived, so
    // push() buffers it rather than resyncing past it.
    port.emit('data', Uint8Array.from([0x3e, 0x10, 0x00, 0xaa, 0xbb]));
    expect(frames).toEqual([]);

    port.emit('close');
    port.emit('open');

    // The consumer reopened the same port object. The first frame of the new
    // session must arrive intact, not glued onto the stale 5-byte tail.
    port.emit('data', wire([1, 2, 3]));
    expect(frames).toEqual([[1, 2, 3]]);
  });

  it('keeps the buffer across an "error" that does not end the stream', () => {
    const port = new FakeSerialPort();
    const t = new SerialTransport(port);
    const frames: number[][] = [];
    t.onData((f) => frames.push([...f]));

    // A serialport 'error' (e.g. a failed write) does not imply the byte
    // stream ended, so a partial frame still in flight must survive it.
    port.emit('data', Uint8Array.from([0x3e, 0x03, 0x00, 1, 2]));
    port.emit('error', new Error('write failed'));
    port.emit('data', Uint8Array.from([3]));
    expect(frames).toEqual([[1, 2, 3]]);
  });

  it('encodes outbound frames with the 0x3c header on send', async () => {
    const port = new FakeSerialPort();
    const t = new SerialTransport(port);
    await t.send(Uint8Array.from([0xaa, 0xbb]));
    expect([...port.writes[0]]).toEqual([0x3c, 0x02, 0x00, 0xaa, 0xbb]);
  });

  describe('whenWritten', () => {
    // node-serialport-style port: a Writable stream's state fields, and write
    // callbacks that run when the test says so, in write order.
    class CallbackPort extends FakeSerialPort {
      writableLength = 0;
      writableHighWaterMark = 16384;
      callbacks: ((err?: Error | null) => void)[] = [];
      override write(bytes: Uint8Array, cb?: (err?: Error | null) => void): boolean {
        if (cb) this.callbacks.push(cb);
        return super.write(bytes);
      }
      finish(err: Error | null = null): void {
        this.callbacks.shift()?.(err);
      }
    }

    /** Settled state of a promise without awaiting it. */
    async function isSettled(p: Promise<unknown>): Promise<boolean> {
      let done = false;
      void p.then(() => {
        done = true;
      });
      for (let i = 0; i < 5; i++) await Promise.resolve();
      return done;
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it('resolves at once with no write outstanding', async () => {
      const t = new SerialTransport(new CallbackPort());
      expect(await isSettled(t.whenWritten())).toBe(true);
    });

    it('send() resolves on queueing; whenWritten() waits for the write callback', async () => {
      const port = new CallbackPort();
      const t = new SerialTransport(port);
      await t.send(Uint8Array.from([1])); // the callback has not run
      const written = t.whenWritten();
      expect(await isSettled(written)).toBe(false);
      port.finish();
      expect(await isSettled(written)).toBe(true);
    });

    it('counts a failed write as settled', async () => {
      const port = new CallbackPort();
      const t = new SerialTransport(port);
      await t.send(Uint8Array.from([1]));
      const written = t.whenWritten();
      port.finish(new Error('write failed'));
      expect(await isSettled(written)).toBe(true);
    });

    it('waits for every earlier write, but not for a later one', async () => {
      const port = new CallbackPort();
      const t = new SerialTransport(port);
      await t.send(Uint8Array.from([1]));
      await t.send(Uint8Array.from([2]));
      const written = t.whenWritten();
      await t.send(Uint8Array.from([3]));
      port.finish();
      expect(await isSettled(written)).toBe(false);
      port.finish();
      expect(await isSettled(written)).toBe(true);
      expect(port.callbacks).toHaveLength(1); // the later write is still out
    });

    it('settles a write whose port.write() throws, and rethrows', async () => {
      const port = new CallbackPort();
      port.write = () => {
        throw new Error('port gone');
      };
      const t = new SerialTransport(port);
      await expect(t.send(Uint8Array.from([1]))).rejects.toThrow('port gone');
      expect(await isSettled(t.whenWritten())).toBe(true);
    });

    it('waits on a port that has called back, past the grace', async () => {
      vi.useFakeTimers();
      const port = new CallbackPort();
      const t = new SerialTransport(port);
      await t.send(Uint8Array.from([1]));
      port.finish(); // the port reports writes
      await t.send(Uint8Array.from([2]));
      const written = t.whenWritten();
      vi.advanceTimersByTime(10 * SERIAL_WRITE_CALLBACK_GRACE_MS);
      expect(await isSettled(written)).toBe(false);
      port.finish();
      expect(await isSettled(written)).toBe(true);
    });

    it('gives up on a port that never calls back after the grace', async () => {
      vi.useFakeTimers();
      const port = new FakeSerialPort(); // ignores the callback
      const t = new SerialTransport(port);
      await t.send(Uint8Array.from([1]));
      const written = t.whenWritten();
      vi.advanceTimersByTime(SERIAL_WRITE_CALLBACK_GRACE_MS - 1);
      expect(await isSettled(written)).toBe(false);
      vi.advanceTimersByTime(1);
      expect(await isSettled(written)).toBe(true);
    });

    it('keeps waiting once a port not known to call back has called back', async () => {
      vi.useFakeTimers();
      const port = new CallbackPort();
      const t = new SerialTransport(port, { writeCallback: false });
      await t.send(Uint8Array.from([1]));
      await t.send(Uint8Array.from([2]));
      const written = t.whenWritten();
      port.finish(); // the first write reports: the port does call back
      vi.advanceTimersByTime(SERIAL_WRITE_CALLBACK_GRACE_MS);
      expect(await isSettled(written)).toBe(false);
      port.finish();
      expect(await isSettled(written)).toBe(true);
    });

    // Regression (cross-review): node-serialport's first write stalled before
    // any callback ran, so the port was not yet known to call back, and the
    // grace ended the wait with the write still queued.
    it('waits past the grace for a stalled first write on a Writable-stream port', async () => {
      vi.useFakeTimers();
      const port = new CallbackPort();
      const t = new SerialTransport(port);
      await t.send(Uint8Array.from([1]));
      const written = t.whenWritten();
      vi.advanceTimersByTime(10 * SERIAL_WRITE_CALLBACK_GRACE_MS);
      expect(await isSettled(written)).toBe(false);
      port.finish();
      expect(await isSettled(written)).toBe(true);
    });

    // Regression (cross-review): callback support was guessed from
    // `write.length`, so a `write(bytes, encoding)` adapter that never calls
    // back was trusted, and its writes and runCli tags were held forever.
    it('does not trust a port that only declares a second write parameter', async () => {
      vi.useFakeTimers();
      const port = new FakeSerialPort();
      port.write = function (this: FakeSerialPort, bytes: Uint8Array, _encoding?: unknown): boolean {
        this.writes.push(bytes);
        return true;
      };
      const t = new SerialTransport(port);
      await t.send(Uint8Array.from([1]));
      const written = t.whenWritten();
      vi.advanceTimersByTime(SERIAL_WRITE_CALLBACK_GRACE_MS);
      expect(await isSettled(written)).toBe(true);
    });

    it("trusts node-serialport's SerialPort and settles on its write callback", async () => {
      const { SerialPortMock } = await import('serialport');
      SerialPortMock.binding.createPort('/dev/meshcore-test');
      onTestFinished(() => SerialPortMock.binding.reset());
      const port = new SerialPortMock({ path: '/dev/meshcore-test', baudRate: 115200, autoOpen: false });
      const t = new SerialTransport(port);
      expect((t as unknown as { writes: { reportsWrites: boolean } }).writes.reportsWrites).toBe(true);
      // Queued while closed: node-serialport holds the write until open.
      await t.send(Uint8Array.from([1]));
      const written = t.whenWritten();
      await new Promise((r) => setTimeout(r, 20));
      expect(await isSettled(written)).toBe(false);
      await new Promise<void>((resolve, reject) => port.open((err) => (err ? reject(err) : resolve())));
      onTestFinished(() => new Promise<void>((resolve) => port.close(() => resolve())));
      await written;
    });

    it('writeCallback overrides the guess', async () => {
      vi.useFakeTimers();
      const stream = new CallbackPort();
      const told = new SerialTransport(stream, { writeCallback: false });
      await told.send(Uint8Array.from([1]));
      const gaveUp = told.whenWritten();
      vi.advanceTimersByTime(SERIAL_WRITE_CALLBACK_GRACE_MS);
      expect(await isSettled(gaveUp)).toBe(true);

      const plain = new CallbackPort() as Partial<CallbackPort>;
      delete plain.writableLength;
      delete plain.writableHighWaterMark;
      const trusted = new SerialTransport(plain as CallbackPort, { writeCallback: true });
      await trusted.send(Uint8Array.from([1]));
      const waits = trusted.whenWritten();
      vi.advanceTimersByTime(10 * SERIAL_WRITE_CALLBACK_GRACE_MS);
      expect(await isSettled(waits)).toBe(false);
      (plain as CallbackPort).finish();
      expect(await isSettled(waits)).toBe(true);
    });

    it('does not keep writes forever on a port that never calls back', async () => {
      vi.useFakeTimers();
      const port = new FakeSerialPort();
      const t = new SerialTransport(port);
      for (let i = 0; i < 100; i++) await t.send(Uint8Array.from([i]));
      vi.advanceTimersByTime(SERIAL_WRITE_CALLBACK_GRACE_MS);
      await t.send(Uint8Array.from([0xff]));
      expect((t as unknown as { writes: { unwritten: Map<number, number> } }).writes.unwritten.size).toBe(1);
    });
  });
});
