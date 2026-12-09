import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Errors, Features, MeshCoreSession, Protocol } from '../../../src/index.js';
import { SERIAL_WRITE_CALLBACK_GRACE_MS, SerialTransport } from '../../../src/transports/serialTransport.js';

// node-serialport stand-in whose write callbacks run at once, except for a
// write the test stalls: node-serialport queues a write (even across a close
// and reopen) and calls back once the OS has the bytes. Its stream calls back
// in write order, so a stalled write holds back every callback behind it.
class StallablePort extends EventEmitter {
  isOpen = true;
  // A Writable stream's state fields: SerialTransport trusts its callbacks.
  writableLength = 0;
  writableHighWaterMark = 16384;
  writes: Uint8Array[] = [];
  /** Stall the next write this accepts. */
  stallNext: ((bytes: Uint8Array) => boolean) | null = null;
  private queue: { cb?: (err?: Error | null) => void; stalled: boolean }[] = [];
  write(bytes: Uint8Array, cb?: (err?: Error | null) => void): boolean {
    this.writes.push(bytes);
    const stalled = this.stallNext?.(bytes) ?? false;
    if (stalled) this.stallNext = null;
    this.queue.push({ cb, stalled });
    this.drainQueue();
    return true;
  }
  /** The stalled write reaches the OS, and the writes queued behind it. */
  unstall(): void {
    for (const w of this.queue) w.stalled = false;
    this.drainQueue();
  }
  private drainQueue(): void {
    while (this.queue.length > 0 && !this.queue[0].stalled) this.queue.shift()?.cb?.(null);
  }
  /** The CLI command texts written, tags included. */
  cliTexts(): string[] {
    return this.writes
      .filter((w) => w[3] === Protocol.CMD.RUN_CLI_COMMAND)
      .map((w) => Buffer.from(w.subarray(4)).toString('utf8'));
  }
  /** Deliver a RESP_CLI_REPLY carrying `text` (tag included). */
  reply(text: string): void {
    const payload = Buffer.concat([Buffer.from([Protocol.RESP.CLI_REPLY]), Buffer.from(text, 'utf8')]);
    this.emit('data', Uint8Array.from([0x3e, payload.length & 0xff, payload.length >> 8, ...payload]));
  }
}

/** Host→device frame: [0x3c][len LE][payload]; payload[0] is the command. */
const isCli = (bytes: Uint8Array) => bytes[3] === Protocol.CMD.RUN_CLI_COMMAND;

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

const cliRt = (session: MeshCoreSession) =>
  (session as unknown as { ctx: { rt: { companionCli: { nextTag: number } } } }).ctx.rt.companionCli;

function startSession(port: StallablePort): MeshCoreSession {
  const session = new MeshCoreSession({ transport: new SerialTransport(port) });
  session.start();
  onTestFinished(() => session.stop());
  return session;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// Issue #100: SerialTransport.send() resolves once node-serialport has queued
// the bytes. runCli started a timed-out tag's 5-minute hold-back then, so a
// write queued for longer reached the radio after the tag was reused, and its
// reply answered the newer command.
describe('runCli tag hold-back over serial', () => {
  it('runs from the write callback, not from send() queueing the bytes', async () => {
    const port = new StallablePort();
    const session = startSession(port);
    await flush();

    port.stallNext = isCli;
    cliRt(session).nextTag = 0;
    await expect(session.runCli('ver', { timeoutMs: 10 })).rejects.toBeInstanceOf(Errors.ProtocolTimeoutError);
    expect(port.cliTexts()).toEqual(['00|ver']);

    // Past the hold-back from send(), but the bytes are still queued.
    const start = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(start + Features.LOCAL_CLI_TAG_QUARANTINE_MS + 1);
    cliRt(session).nextTag = 0;
    const p = session.runCli('board');
    await flush();
    expect(port.cliTexts()[1]).toBe('01|board');
    port.reply('00|v1.19.0'); // the stalled command's reply finds no waiter
    port.reply('01|Heltec V3');
    await expect(p).resolves.toBe('Heltec V3');

    // The port hands the stalled bytes to the OS: the hold-back runs from now.
    port.unstall();
    await flush();
    clock.mockReturnValue(start + 2 * Features.LOCAL_CLI_TAG_QUARANTINE_MS);
    cliRt(session).nextTag = 0;
    const q = session.runCli('get name');
    await flush();
    expect(port.cliTexts()[2]).toBe('01|get name');
    port.reply('01|> Node');
    await q;

    clock.mockReturnValue(start + 2 * Features.LOCAL_CLI_TAG_QUARANTINE_MS + 2);
    cliRt(session).nextTag = 0;
    const r = session.runCli('ver');
    await flush();
    expect(port.cliTexts()[3]).toBe('00|ver');
    port.reply('00|v1.19.0');
    await expect(r).resolves.toBe('v1.19.0');
  });
  // Regression (cross-review): the session's first write stalled before the
  // port had called any write callback, so whenWritten fell back to its
  // 10-second grace and the hold-back ran while the CLI command was queued.
  it('holds the tag while a stalled first write keeps the CLI command queued', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const port = new StallablePort();
    port.stallNext = () => true; // the handshake's first write
    const session = startSession(port);
    await flush();

    cliRt(session).nextTag = 0;
    const timedOut = session.runCli('ver', { timeoutMs: 10 });
    const rejected = expect(timedOut).rejects.toBeInstanceOf(Errors.ProtocolTimeoutError);
    await flush();
    vi.advanceTimersByTime(10);
    await rejected;
    expect(port.cliTexts()).toEqual(['00|ver']);

    // Well past the grace and the hold-back, with the command still queued.
    vi.advanceTimersByTime(10 * SERIAL_WRITE_CALLBACK_GRACE_MS);
    await flush();
    vi.advanceTimersByTime(Features.LOCAL_CLI_TAG_QUARANTINE_MS + 1);
    await flush();
    cliRt(session).nextTag = 0;
    const p = session.runCli('board');
    await flush();
    expect(port.cliTexts()[1]).toBe('01|board');
    port.reply('01|Heltec V3');
    await p;
  });

  // Regression (cross-review): whenWritten() was taken once send() resolved,
  // so it covered a write issued after the CLI command, and a stall there held
  // the CLI tag. It is now taken in the same tick as the write.
  it('runs the hold-back from the CLI write, not from a later stalled write', async () => {
    const port = new StallablePort();
    const transport = new SerialTransport(port);
    const session = new MeshCoreSession({ transport });
    session.start();
    onTestFinished(() => session.stop());
    await flush();

    cliRt(session).nextTag = 0;
    const timedOut = session.runCli('ver', { timeoutMs: 10 });
    port.stallNext = () => true;
    void transport.send(Uint8Array.from([Protocol.CMD.DEVICE_QUERY, 3])); // same tick, stalls
    await expect(timedOut).rejects.toBeInstanceOf(Errors.ProtocolTimeoutError);
    await flush();

    const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + Features.LOCAL_CLI_TAG_QUARANTINE_MS + 1);
    cliRt(session).nextTag = 0;
    const p = session.runCli('board');
    await flush();
    expect(port.cliTexts()[1]).toBe('00|board');
    clock.mockRestore();
    port.unstall();
    port.reply('00|Heltec V3');
    await expect(p).resolves.toBe('Heltec V3');
  });

  it('frees an answered tag while its write has not reported', async () => {
    const port = new StallablePort();
    const session = startSession(port);
    await flush();

    port.stallNext = isCli;
    cliRt(session).nextTag = 0;
    const p = session.runCli('ver');
    await flush();
    port.reply('00|v1.19.0');
    await expect(p).resolves.toBe('v1.19.0');

    cliRt(session).nextTag = 0;
    const q = session.runCli('board');
    await flush();
    expect(port.cliTexts()[1]).toBe('00|board');
    port.unstall();
    port.reply('00|Heltec V3');
    await expect(q).resolves.toBe('Heltec V3');
  });

  // Regression (cross-review): an untagged RESP_ERR (possibly a late answer to
  // an earlier command) freed the tag before the CLI write had reported, so a
  // queued command's reply could answer the tag's next user.
  it('keeps a RESP_ERR-answered tag until its write reports', async () => {
    const port = new StallablePort();
    const session = startSession(port);
    await flush();

    port.stallNext = isCli;
    cliRt(session).nextTag = 0;
    const p = session.runCli('ver');
    await flush();
    port.emit('data', Uint8Array.from([0x3e, 2, 0, Protocol.RESP.ERR, 1]));
    await expect(p).rejects.toBeInstanceOf(Errors.ProtocolError);

    cliRt(session).nextTag = 0;
    const q = session.runCli('board');
    await flush();
    expect(port.cliTexts()[1]).toBe('01|board');
    port.reply('00|v1.19.0'); // the queued `ver` reaches the radio and answers
    port.reply('01|Heltec V3');
    await expect(q).resolves.toBe('Heltec V3');
  });

  // Regression (cross-review): the handshake's GPS probe shares the write hook,
  // and waited on whenWritten too, so a port that never reported writes
  // stalled the handshake before GET_CONTACTS.
  it('does not hold the handshake on a write callback', async () => {
    const port = new StallablePort();
    port.stallNext = () => true; // nothing ever reports
    const session = new MeshCoreSession({ transport: new SerialTransport(port, { writeCallback: true }) });
    session.start();
    onTestFinished(() => session.stop());
    await vi.waitFor(() => expect(port.writes.some((w) => w[3] === Protocol.CMD.GET_CONTACTS)).toBe(true));
  });

  it('runs runCli as usual when the transport hook throws', async () => {
    const port = new StallablePort();
    const transport = new SerialTransport(port);
    transport.whenWritten = () => {
      throw new Error('hook broke');
    };
    const session = new MeshCoreSession({ transport });
    session.start();
    onTestFinished(() => session.stop());
    await flush();

    cliRt(session).nextTag = 0;
    const p = session.runCli('ver');
    await flush();
    port.reply('00|v1.19.0');
    await expect(p).resolves.toBe('v1.19.0');
    cliRt(session).nextTag = 0;
    const q = session.runCli('board');
    await flush();
    expect(port.cliTexts()[1]).toBe('00|board');
    port.reply('00|Heltec V3');
    await q;
  });

  // Regression (cross-review): the hook's error handler read `.message`, so a
  // rejection without a reason threw from the handler: an unhandled rejection.
  it.each([
    ['rejects with no reason', () => Promise.reject()],
    [
      'throws null',
      () => {
        throw null;
      },
    ],
  ])('runs runCli as usual when the transport hook %s', async (_name, hook) => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', onUnhandled);
    });
    const port = new StallablePort();
    const transport = new SerialTransport(port);
    transport.whenWritten = hook as () => Promise<void>;
    const session = new MeshCoreSession({ transport });
    session.start();
    onTestFinished(() => session.stop());
    await flush();

    // send() stays pending for the CLI frame, so nothing awaits the hook's
    // promise yet when it fails.
    const send = transport.send.bind(transport);
    transport.send = (bytes) => (bytes[0] === Protocol.CMD.RUN_CLI_COMMAND ? new Promise<void>(() => {}) : send(bytes));
    cliRt(session).nextTag = 0;
    const p = session.runCli('ver');
    await flush();
    port.reply('00|v1.19.0');
    await expect(p).resolves.toBe('v1.19.0');
    await flush();
    expect(unhandled).toEqual([]);
  });
});
