import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Errors, Features, MeshCoreSession, Protocol } from '../../../src/index.js';
import { TcpTransport } from '../../../src/transports/tcpTransport.js';

// node:net Socket stand-in (hand-written: the mock radio cannot hold a TCP
// write yet, andyshinn/meshcore-mock-radio#79). Its write callbacks run at
// once, except for a write the test stalls: net.Socket calls back once the OS
// has the bytes, in write order, so a stalled write holds back every callback
// behind it. destroy() drops the queued writes without calling back and emits
// 'close', like a socket whose peer went away.
class StallableSocket extends EventEmitter {
  // A Writable stream's state fields: TcpTransport trusts its callbacks.
  writableLength = 0;
  writableHighWaterMark = 16384;
  destroyed = false;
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
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.queue = [];
    this.emit('close');
  }
  private drainQueue(): void {
    while (this.queue.length > 0 && !this.queue[0].stalled) this.queue.shift()?.cb?.(null);
  }
  /** Deliver a RESP_CLI_REPLY carrying `text` (tag included). */
  reply(text: string): void {
    const payload = Buffer.concat([Buffer.from([Protocol.RESP.CLI_REPLY]), Buffer.from(text, 'utf8')]);
    this.emit('data', Uint8Array.from([0x3e, payload.length & 0xff, payload.length >> 8, ...payload]));
  }
}

/** Host→device frame: [0x3c][len LE][payload]; payload[0] is the command. */
const isCli = (bytes: Uint8Array) => bytes[3] === Protocol.CMD.RUN_CLI_COMMAND;

/** The CLI command texts written to `sockets`, tags included. */
const cliTexts = (...sockets: StallableSocket[]) =>
  sockets.flatMap((s) => s.writes.filter(isCli).map((w) => Buffer.from(w.subarray(4)).toString('utf8')));

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

const cliRt = (session: MeshCoreSession) =>
  (session as unknown as { ctx: { rt: { companionCli: { nextTag: number } } } }).ctx.rt.companionCli;

/** Dial a new socket and return it once the session has seen it connect. */
async function connect(transport: TcpTransport, sockets: StallableSocket[]): Promise<StallableSocket> {
  const dial = transport.connect();
  const socket = sockets[sockets.length - 1];
  socket.emit('connect');
  await dial;
  await flush();
  return socket;
}

function setup(): { sockets: StallableSocket[]; transport: TcpTransport; session: MeshCoreSession } {
  const sockets: StallableSocket[] = [];
  const transport = new TcpTransport({
    host: '127.0.0.1',
    port: 5000,
    createSocket: () => {
      const s = new StallableSocket();
      sockets.push(s);
      return s;
    },
  });
  const session = new MeshCoreSession({ transport });
  session.start();
  onTestFinished(() => session.stop());
  return { sockets, transport, session };
}

afterEach(() => {
  vi.restoreAllMocks();
});

// Issue #120: TcpTransport.send() resolves once net.Socket has queued the
// bytes, so runCli started a timed-out tag's 5-minute hold-back then. A write
// buffered on a stalled socket for longer reached the radio after the tag was
// reused, and its reply answered the newer command.
describe('runCli tag hold-back over TCP', () => {
  it('runs from the write callback, not from send() queueing the bytes', async () => {
    const { sockets, transport, session } = setup();
    const socket = await connect(transport, sockets);

    socket.stallNext = isCli;
    cliRt(session).nextTag = 0;
    await expect(session.runCli('ver', { timeoutMs: 10 })).rejects.toBeInstanceOf(Errors.ProtocolTimeoutError);
    expect(cliTexts(socket)).toEqual(['00|ver']);

    // Past the hold-back from send(), but the bytes are still queued.
    const start = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(start + Features.LOCAL_CLI_TAG_QUARANTINE_MS + 1);
    cliRt(session).nextTag = 0;
    const p = session.runCli('board');
    await flush();
    expect(cliTexts(socket)[1]).toBe('01|board');
    socket.reply('00|v1.19.0'); // the stalled command's reply finds no waiter
    socket.reply('01|Heltec V3');
    await expect(p).resolves.toBe('Heltec V3');

    // The socket hands the stalled bytes to the OS: the hold-back runs from now.
    socket.unstall();
    await flush();
    clock.mockReturnValue(start + 2 * Features.LOCAL_CLI_TAG_QUARANTINE_MS + 2);
    cliRt(session).nextTag = 0;
    const r = session.runCli('ver');
    await flush();
    expect(cliTexts(socket)[2]).toBe('00|ver');
    socket.reply('00|v1.19.0');
    await expect(r).resolves.toBe('v1.19.0');
  });

  it('runs from the socket closing when the stalled write is dropped', async () => {
    const { sockets, transport, session } = setup();
    const first = await connect(transport, sockets);

    first.stallNext = isCli;
    cliRt(session).nextTag = 0;
    await expect(session.runCli('ver', { timeoutMs: 10 })).rejects.toBeInstanceOf(Errors.ProtocolTimeoutError);

    // Well past the hold-back from send(), the peer goes away: the queued
    // command is dropped, never reaching the radio.
    const start = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(start + 2 * Features.LOCAL_CLI_TAG_QUARANTINE_MS);
    first.destroy();
    await flush();

    const second = await connect(transport, sockets);
    cliRt(session).nextTag = 0;
    const p = session.runCli('board');
    await flush();
    expect(cliTexts(second)).toEqual(['01|board']); // held from the close
    second.reply('01|Heltec V3');
    await expect(p).resolves.toBe('Heltec V3');

    clock.mockReturnValue(start + 3 * Features.LOCAL_CLI_TAG_QUARANTINE_MS + 1);
    cliRt(session).nextTag = 0;
    const q = session.runCli('ver');
    await flush();
    expect(cliTexts(second)[1]).toBe('00|ver');
    second.reply('00|v1.19.0');
    await expect(q).resolves.toBe('v1.19.0');
  });
});
