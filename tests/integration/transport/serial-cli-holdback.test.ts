import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Errors, Features, MeshCoreSession, Protocol } from '../../../src/index.js';
import { SerialTransport } from '../../../src/transports/serialTransport.js';

// node-serialport stand-in whose write callbacks run at once, except for the
// CLI command the test stalls: node-serialport queues a write (even across a
// close and reopen) and calls back once the OS has the bytes.
class StallablePort extends EventEmitter {
  isOpen = true;
  writes: Uint8Array[] = [];
  stallCli = false;
  stalled: (() => void)[] = [];
  write(bytes: Uint8Array, cb?: (err?: Error | null) => void): boolean {
    this.writes.push(bytes);
    // Host→device frame: [0x3c][len LE][payload]; payload[0] is the command.
    if (this.stallCli && bytes[3] === Protocol.CMD.RUN_CLI_COMMAND) {
      this.stallCli = false;
      this.stalled.push(() => cb?.(null));
    } else {
      cb?.(null);
    }
    return true;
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

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

const cliRt = (session: MeshCoreSession) =>
  (session as unknown as { ctx: { rt: { companionCli: { nextTag: number } } } }).ctx.rt.companionCli;

afterEach(() => {
  vi.restoreAllMocks();
});

// Issue #100: SerialTransport.send() resolves once node-serialport has queued
// the bytes. runCli started a timed-out tag's 5-minute hold-back then, so a
// write queued for longer reached the radio after the tag was reused, and its
// reply answered the newer command.
describe('runCli tag hold-back over serial', () => {
  it('runs from the write callback, not from send() queueing the bytes', async () => {
    const port = new StallablePort();
    const session = new MeshCoreSession({ transport: new SerialTransport(port) });
    session.start();
    onTestFinished(() => session.stop());
    await flush();

    port.stallCli = true;
    cliRt(session).nextTag = 0;
    await expect(session.runCli('ver', { timeoutMs: 10 })).rejects.toBeInstanceOf(Errors.ProtocolTimeoutError);
    expect(port.cliTexts()).toEqual(['00|ver']);
    expect(port.stalled).toHaveLength(1);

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
    port.stalled[0]();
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
});
