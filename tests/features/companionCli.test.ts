import { Buffer } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeCliReply, encodeRunCliCommand } from '../../src/features/companionCli';
import { Errors, Features, Models, Protocol } from '../../src/index.js';
import { deliver, flush, makeSession } from '../support/harness';

const cliReply = (text: string | Buffer) =>
  Buffer.concat([Buffer.from([Protocol.RESP.CLI_REPLY]), typeof text === 'string' ? Buffer.from(text, 'utf8') : text]);

const deviceInfo = (verCode: number) => Buffer.from([Protocol.RESP.DEVICE_INFO, verCode, 50, 40]);

/** A started, connected session whose radio reported `verCode` in DEVICE_INFO
 *  on this connection (none when `verCode` is undefined). */
function connected(verCode: number | undefined = 14): ReturnType<typeof makeSession> {
  const h = makeSession();
  h.transport.setState('connected');
  if (verCode !== undefined) deliver(h.transport, deviceInfo(verCode));
  return h;
}

function cliFrames(transport: ReturnType<typeof makeSession>['transport']): Buffer[] {
  return transport.sent.filter((f) => f[0] === Protocol.CMD.RUN_CLI_COMMAND).map((f) => Buffer.from(f));
}

/** The command texts written, tags included. */
const cliTexts = (transport: ReturnType<typeof makeSession>['transport']): string[] =>
  cliFrames(transport).map((f) => f.subarray(1).toString('utf8'));

/** The radio's reply to the `n`th CLI command written: its `XX|` tag reflected
 *  in front of `text` (fw: companion_radio/MyMesh.cpp:2073-2078). */
function replyTo(transport: ReturnType<typeof makeSession>['transport'], n: number, text: string): Buffer {
  const sent = cliFrames(transport)[n];
  return cliReply(Buffer.concat([sent.subarray(1, 4), Buffer.from(text, 'utf8')]));
}

/** Settled state of a promise without awaiting it. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  p.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await flush();
  return done;
}

describe('companion CLI codes', () => {
  it('match firmware (companion_radio/MyMesh.cpp:68, :104)', () => {
    expect(Protocol.CMD.RUN_CLI_COMMAND).toBe(66);
    expect(Protocol.RESP.CLI_REPLY).toBe(29);
    expect(Protocol.parseCompanionFrame(cliReply('OK'))).toMatchObject({ kind: 'companion', codeName: 'RESP_CLI_REPLY' });
  });
});

describe('encodeRunCliCommand', () => {
  it('writes the opcode and the UTF-8 command, no NUL', () => {
    expect(encodeRunCliCommand('get tz.offset').toString('hex')).toBe(`42${Buffer.from('get tz.offset').toString('hex')}`);
    expect(encodeRunCliCommand('set name Café').subarray(1).toString('utf8')).toBe('set name Café');
  });

  it('accepts 2 to 175 bytes, counting UTF-8 bytes', () => {
    expect(encodeRunCliCommand('ab')).toHaveLength(3);
    expect(encodeRunCliCommand('x'.repeat(175))).toHaveLength(176);
    expect(() => encodeRunCliCommand('x'.repeat(176))).toThrow(RangeError);
    // 88 two-byte characters = 176 bytes
    expect(() => encodeRunCliCommand('é'.repeat(88))).toThrow(/at most 175 UTF-8 bytes, got 176/);
    // firmware needs len >= 3 (fw: companion_radio/MyMesh.cpp:1107)
    expect(() => encodeRunCliCommand('a')).toThrow(/at least 2 bytes/);
    expect(() => encodeRunCliCommand('')).toThrow(RangeError);
    // one character, two bytes: long enough
    expect(encodeRunCliCommand('é')).toHaveLength(3);
  });

  it('rejects NUL, where firmware would cut the command', () => {
    expect(() => encodeRunCliCommand('get\0name')).toThrow(/NUL/);
  });
});

describe('decodeCliReply', () => {
  it('decodes the text after the code byte', () => {
    expect(decodeCliReply(cliReply('> 0'))).toBe('> 0');
    expect(decodeCliReply(cliReply('> Café ✓'))).toBe('> Café ✓');
  });

  it('decodes an empty reply as the empty string', () => {
    expect(decodeCliReply(Buffer.from([0x1d]))).toBe('');
  });

  it('decodes invalid UTF-8 (raw bytes echoed from storage) with U+FFFD', () => {
    expect(decodeCliReply(cliReply(Buffer.from([0x3e, 0x20, 0x41, 0xff, 0x42])))).toBe('> A�B');
  });

  it('stops at a NUL', () => {
    expect(decodeCliReply(cliReply(Buffer.from('OK\0junk')))).toBe('OK');
  });

  it('decodes a full 165-byte reply', () => {
    expect(decodeCliReply(cliReply('r'.repeat(165)))).toBe('r'.repeat(165));
  });
});

describe('session.runCli', () => {
  // A session starts at a random tag; pin it to the first ("00") so the
  // tests can name the tags.
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('tags the command, matches the reply on the tag and strips it', async () => {
    const { session, transport } = connected();
    const p = session.runCli('get tz.offset');
    await flush();
    expect(cliTexts(transport)).toEqual(['00|get tz.offset']);
    deliver(transport, cliReply('00|> 0'));
    await expect(p).resolves.toBe('> 0');
  });

  it('rotates the tag per command', async () => {
    const { session, transport } = connected();
    for (const cmd of ['ver', 'board', 'get name']) {
      const p = session.runCli(cmd);
      await flush();
      deliver(transport, replyTo(transport, cliFrames(transport).length - 1, 'ok'));
      await p;
    }
    expect(cliTexts(transport)).toEqual(['00|ver', '01|board', '02|get name']);
  });

  it('resolves "Unknown command" without the tag', async () => {
    const { session, transport } = connected();
    const p = session.runCli('frobnicate');
    await flush();
    deliver(transport, replyTo(transport, 0, 'Unknown command'));
    await expect(p).resolves.toBe(Features.LOCAL_CLI_UNKNOWN_COMMAND);
  });

  it('resolves an empty reply (the tag alone) as ""', async () => {
    const { session, transport } = connected();
    const p = session.runCli('xx');
    await flush();
    expect(cliTexts(transport)).toEqual(['00|xx']);
    deliver(transport, cliReply('00|'));
    await expect(p).resolves.toBe('');
  });

  it('drops leading spaces, as the firmware does before reading the prefix', async () => {
    const { session, transport } = connected();
    const p = session.runCli('   get name');
    await flush();
    expect(cliTexts(transport)).toEqual(['00|get name']);
    deliver(transport, replyTo(transport, 0, '> Node'));
    await expect(p).resolves.toBe('> Node');
  });

  it('matches concurrent commands to their replies by tag, in any order', async () => {
    const { session, transport } = connected();
    const a = session.runCli('get name');
    const b = session.runCli('ver');
    await flush();
    deliver(transport, replyTo(transport, 1, 'v1.19.0'));
    deliver(transport, replyTo(transport, 0, '> Node'));
    await expect(Promise.all([a, b])).resolves.toEqual(['> Node', 'v1.19.0']);
  });

  it('drops a late reply to a timed-out command delivered after the next command starts', async () => {
    const { session, transport } = connected();
    const first = session.runCli('get name', { timeoutMs: 10 });
    await expect(first).rejects.toBeInstanceOf(Errors.ProtocolTimeoutError);
    const second = session.runCli('ver');
    await flush();
    deliver(transport, replyTo(transport, 0, '> Node'));
    expect(await settled(second)).toBe(false);
    deliver(transport, replyTo(transport, 1, 'v1.19.0'));
    await expect(second).resolves.toBe('v1.19.0');
  });

  it("never takes an untagged reply as a command's answer", async () => {
    const { session, transport } = connected();
    const p = session.runCli('ver', { timeoutMs: 50 });
    await flush();
    deliver(transport, cliReply('v1.19.0'));
    await expect(p).rejects.toBeInstanceOf(Errors.ProtocolTimeoutError);
  });

  it("sends a caller-prefixed command under a generated tag and restores the caller's prefix", async () => {
    const { session, transport } = connected();
    const a = session.runCli('ab|frobnicate');
    const b = session.runCli(' cd|get name');
    await flush();
    expect(cliTexts(transport)).toEqual(['00|frobnicate', '01|get name']);
    deliver(transport, cliReply('01|> Node'));
    deliver(transport, cliReply('00|Unknown command'));
    await expect(a).resolves.toBe('ab|Unknown command');
    await expect(b).resolves.toBe('cd|> Node');
  });

  it("never matches a reply on the caller's own prefix", async () => {
    const { session, transport } = connected();
    const p = session.runCli('ab|ver', { timeoutMs: 50 });
    await flush();
    deliver(transport, cliReply('ab|v1.19.0'));
    await expect(p).rejects.toBeInstanceOf(Errors.ProtocolTimeoutError);
  });

  it('keeps a non-ASCII caller prefix byte for byte', async () => {
    const { session, transport } = connected();
    const p = session.runCli('é|get name');
    await flush();
    expect(cliTexts(transport)).toEqual(['00|get name']);
    deliver(transport, cliReply('00|> Node'));
    await expect(p).resolves.toBe('é|> Node');
  });

  // Regression (review 2, finding 2): a caller prefix went on the wire as is,
  // so `00|ver` matched the late reply to a timed-out command tagged `00`.
  it("drops a late reply to a generated tag that equals a later caller's prefix", async () => {
    const { session, transport } = connected();
    const first = session.runCli('get name', { timeoutMs: 10 });
    await expect(first).rejects.toBeInstanceOf(Errors.ProtocolTimeoutError);
    expect(cliTexts(transport)).toEqual(['00|get name']);
    const second = session.runCli('00|ver');
    await flush();
    expect(cliTexts(transport)[1]).toBe('01|ver');
    deliver(transport, cliReply('00|> Old name'));
    expect(await settled(second)).toBe(false);
    deliver(transport, cliReply('01|v1.19.0'));
    await expect(second).resolves.toBe('00|v1.19.0');
  });

  it('tags a command too short to read as a prefix (`ab|c`)', async () => {
    const { session, transport } = connected();
    const p = session.runCli('ab|c');
    await flush();
    expect(cliTexts(transport)).toEqual(['00|ab|c']);
    deliver(transport, cliReply('00|Unknown command'));
    await expect(p).resolves.toBe('Unknown command');
  });

  it("takes 172 bytes, or 175 with the caller's own prefix", async () => {
    const { session, transport } = connected();
    expect(Features.LOCAL_CLI_MAX_COMMAND_BYTES).toBe(172);
    const a = session.runCli('x'.repeat(172));
    const b = session.runCli(`zz|${'x'.repeat(172)}`);
    await flush();
    expect(cliFrames(transport).map((f) => f.length)).toEqual([176, 176]);
    await expect(session.runCli('x'.repeat(173))).rejects.toThrow(/at most 172 UTF-8 bytes.*got 173/);
    await expect(session.runCli(`zz|${'x'.repeat(173)}`)).rejects.toThrow(/at most 175 UTF-8 bytes, got 176/);
    // leading spaces are not sent, so they don't count
    const c = session.runCli(`  ${'x'.repeat(172)}`);
    await flush();
    expect(cliFrames(transport)).toHaveLength(3);
    deliver(transport, replyTo(transport, 0, 'a'));
    deliver(transport, replyTo(transport, 1, 'b'));
    deliver(transport, replyTo(transport, 2, 'c'));
    await expect(Promise.all([a, b, c])).resolves.toEqual(['a', 'zz|b', 'c']);
  });

  it('rejects a command under 2 bytes once leading spaces are dropped, without sending', async () => {
    const { session, transport } = connected();
    await expect(session.runCli('a')).rejects.toThrow(RangeError);
    await expect(session.runCli('   a')).rejects.toThrow(/at least 2 bytes after leading spaces, got 1/);
    await expect(session.runCli('  ')).rejects.toThrow(RangeError);
    await expect(session.runCli('get\0name')).rejects.toThrow(/NUL/);
    expect(cliFrames(transport)).toHaveLength(0);
  });

  it('refuses firmware below ver code 14 without sending', async () => {
    const { session, transport } = connected(13);
    await expect(session.runCli('get tz.offset')).rejects.toThrow(/ver code 14 \(v1\.18\) or later.*ver code 13/);
    expect(cliFrames(transport)).toHaveLength(0);
  });

  it("ignores the previous connection's ver code until DEVICE_INFO arrives on this one", async () => {
    const { session, transport } = connected(13);
    transport.setState('idle');
    transport.setState('connected');
    // The session model still shows the old radio's version...
    expect(session.state.getDeviceInfo().firmwareVerCode).toBe(13);
    // ...but the radio may have been upgraded, so the command goes out.
    const p = session.runCli('ver');
    await flush();
    expect(cliFrames(transport)).toHaveLength(1);
    deliver(transport, replyTo(transport, 0, 'v1.19.0'));
    await expect(p).resolves.toBe('v1.19.0');
    deliver(transport, deviceInfo(13));
    await expect(session.runCli('ver')).rejects.toThrow(/ver code 13/);
  });

  it('sends when the ver code is not known yet and reports RESP_ERR UNSUPPORTED_CMD', async () => {
    const { session, transport } = connected(undefined);
    const p = session.runCli('get tz.offset');
    await flush();
    expect(cliFrames(transport)).toHaveLength(1);
    deliver(transport, Buffer.from([Protocol.RESP.ERR, Protocol.ERR_CODE.UNSUPPORTED_CMD]));
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect((err as Errors.ProtocolError).errorCode).toBe(Protocol.ERR_CODE.UNSUPPORTED_CMD);
    expect((err as Error).message).toContain('unsupported');
  });

  it('rejects when no radio is attached', async () => {
    const { session } = makeSession();
    await expect(session.runCli('ver')).rejects.toThrow('no radio attached');
  });

  it('rejects ProtocolTimeoutError after timeoutMs', async () => {
    const { session } = connected();
    const err = await session.runCli('ver', { timeoutMs: 10 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.ProtocolTimeoutError);
    expect((err as Errors.ProtocolTimeoutError).expectedCode).toBe(Protocol.RESP.CLI_REPLY);
  });

  it('rejects an already-aborted signal without sending', async () => {
    const { session, transport } = connected();
    const ac = new AbortController();
    ac.abort(new Error('cancelled'));
    await expect(session.runCli('ver', { signal: ac.signal })).rejects.toThrow('cancelled');
    expect(cliFrames(transport)).toHaveLength(0);
  });

  it('rejects with signal.reason on abort and drops the late reply', async () => {
    const { session, transport } = connected();
    const ac = new AbortController();
    const first = session.runCli('ver', { signal: ac.signal });
    await flush();
    ac.abort(new Error('switched'));
    await expect(first).rejects.toThrow('switched');
    const second = session.runCli('board');
    await flush();
    deliver(transport, replyTo(transport, 0, 'v1.19.0'));
    deliver(transport, replyTo(transport, 1, 'Heltec V3'));
    await expect(second).resolves.toBe('Heltec V3');
  });

  it('rejects with signal.reason when the transport aborts during the write', async () => {
    const { session, transport } = connected();
    const ac = new AbortController();
    const send = transport.send.bind(transport);
    transport.send = (bytes: Uint8Array) => {
      if (bytes[0] === Protocol.CMD.RUN_CLI_COMMAND) ac.abort(new Error('aborted in send'));
      return send(bytes);
    };
    const outcome = session.runCli('ver', { signal: ac.signal }).catch((e: unknown) => e);
    await flush();
    deliver(transport, replyTo(transport, 0, 'v1.19.0'));
    expect(await outcome).toEqual(new Error('aborted in send'));
  });

  it('exports the default timeout', () => {
    expect(Models.LOCAL_CLI_TIMEOUT_MS).toBe(5_000);
  });

  // Regression: every session started at tag `00` and a tag was free again
  // once its command timed out, so a late reply could answer a newer command
  // that reused the tag (a new session on the same radio, or after the
  // counter wrapped).
  describe('reply tag reuse', () => {
    const cliRt = (session: unknown) =>
      (session as { ctx: { rt: { companionCli: { nextTag: number } } } }).ctx.rt.companionCli;

    it("starts each session at a random tag, so a late reply to the previous session's command is dropped", async () => {
      const first = connected();
      const old = first.session.runCli('get tz.offset', { timeoutMs: 10 });
      await expect(old).rejects.toBeInstanceOf(Errors.ProtocolTimeoutError);
      expect(cliTexts(first.transport)).toEqual(['00|get tz.offset']);

      // A new session on the same radio, with another random start.
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const { session, transport } = connected();
      const p = session.runCli('get adc.multiplier');
      await flush();
      const [sent] = cliTexts(transport);
      expect(sent).toBe('V0|get adc.multiplier'); // index floor(0.5 * 3844) = 1922
      deliver(transport, cliReply('00|> 5.5')); // the old session's late reply
      expect(await settled(p)).toBe(false);
      deliver(transport, cliReply('V0|> 2.000'));
      await expect(p).resolves.toBe('> 2.000');
    });

    it('holds back a timed-out tag for 5 minutes, even when the counter comes round to it', async () => {
      const { session, transport } = connected();
      await expect(session.runCli('get tz.offset', { timeoutMs: 10 })).rejects.toBeInstanceOf(Errors.ProtocolTimeoutError);
      cliRt(session).nextTag = 0; // as if the counter had wrapped
      const p = session.runCli('get adc.multiplier');
      await flush();
      expect(cliTexts(transport)[1]).toBe('01|get adc.multiplier');
      deliver(transport, cliReply('00|> 5.5')); // late reply to the timed-out command
      expect(await settled(p)).toBe(false);
      deliver(transport, cliReply('01|> 2.000'));
      await expect(p).resolves.toBe('> 2.000');

      // Regression: the hold-back ran on Date.now(), so a wall-clock jump
      // ended it early. A wall-clock change alone must not free the tag.
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + Features.LOCAL_CLI_TAG_QUARANTINE_MS + 1);
      cliRt(session).nextTag = 0;
      const early = session.runCli('board');
      await flush();
      expect(cliTexts(transport)[2]).toBe('01|board');
      deliver(transport, cliReply('00|> 5.5')); // still dropped
      expect(await settled(early)).toBe(false);
      deliver(transport, cliReply('01|Heltec V3'));
      await expect(early).resolves.toBe('Heltec V3');

      // Five minutes of monotonic time frees it.
      const now = performance.now();
      vi.spyOn(performance, 'now').mockReturnValue(now + Features.LOCAL_CLI_TAG_QUARANTINE_MS + 1);
      cliRt(session).nextTag = 0;
      const later = session.runCli('ver');
      await flush();
      expect(cliTexts(transport)[3]).toBe('00|ver');
      deliver(transport, cliReply('00|v1.19.0'));
      await expect(later).resolves.toBe('v1.19.0');
    });

    it('holds back the tag of a command aborted after the write until its reply comes', async () => {
      const { session, transport } = connected();
      const ac = new AbortController();
      const aborted = session.runCli('ver', { signal: ac.signal, timeoutMs: 10 });
      await flush();
      ac.abort(new Error('cancelled'));
      await expect(aborted).rejects.toThrow('cancelled');
      await new Promise((r) => setTimeout(r, 20)); // its wait times out
      cliRt(session).nextTag = 0;
      const p = session.runCli('board');
      await flush();
      expect(cliTexts(transport)[1]).toBe('01|board');
      deliver(transport, cliReply('01|Heltec V3'));
      await p;
    });

    it('refuses a command without sending once a real wrap leaves every tag held back', async () => {
      const { session, transport } = connected();
      // The radio stalls: the counter runs through all 3844 tags for real and
      // every command times out, so every tag is held back.
      const start = performance.now();
      const stalled = Array.from({ length: 62 * 62 }, () => session.runCli('ver', { timeoutMs: 1 }));
      const outcomes = await Promise.allSettled(stalled);
      const end = performance.now();
      expect(outcomes.every((o) => o.status === 'rejected' && o.reason instanceof Errors.ProtocolTimeoutError)).toBe(true);
      expect(new Set(cliTexts(transport)).size).toBe(62 * 62);

      await expect(session.runCli('board')).rejects.toThrow(/all 3844 reply tags/);
      expect(cliFrames(transport)).toHaveLength(62 * 62);

      // The radio recovers: its late reply to the first command finds no
      // waiter. Once the hold-back ends the counter, back at its start,
      // reuses that tag, and the new command takes only its own reply.
      deliver(transport, replyTo(transport, 0, '> Node'));
      // Every hold-back began after `start`, so just short of 5 minutes from
      // it all still hold.
      const clock = vi.spyOn(performance, 'now').mockReturnValue(start + Features.LOCAL_CLI_TAG_QUARANTINE_MS - 1);
      await expect(session.runCli('board')).rejects.toThrow(/all 3844 reply tags/);
      expect(cliFrames(transport)).toHaveLength(62 * 62);
      clock.mockReturnValue(end + Features.LOCAL_CLI_TAG_QUARANTINE_MS + 1);
      const p = session.runCli('board');
      await flush();
      const sent = cliFrames(transport);
      expect(sent).toHaveLength(62 * 62 + 1);
      expect(sent[62 * 62].subarray(1, 4)).toEqual(sent[0].subarray(1, 4));
      deliver(transport, replyTo(transport, 62 * 62, 'Heltec V3'));
      await expect(p).resolves.toBe('Heltec V3');
    });

    // Regression: the hold-back started when the reply wait timed out, even
    // with the write still pending in the transport. A write stalled past the
    // hold-back reaches the radio after its tag was reused, and its reply
    // answered the newer command.
    it('holds back a timed-out tag while its write is pending, and for 5 minutes after it completes', async () => {
      const { session, transport } = connected();
      const send = transport.send.bind(transport);
      let finishWrite = () => {};
      transport.send = (bytes: Uint8Array) => {
        const sent = send(bytes);
        if (cliFrames(transport).length !== 1) return sent;
        return new Promise<void>((resolve) => {
          finishWrite = () => void sent.then(resolve);
        });
      };
      const stuck = session.runCli('ver', { timeoutMs: 10 });
      await expect(stuck).rejects.toBeInstanceOf(Errors.ProtocolTimeoutError);
      expect(cliTexts(transport)).toEqual(['00|ver']);

      // Past the hold-back, but the write has not finished.
      const start = performance.now();
      const clock = vi.spyOn(performance, 'now').mockReturnValue(start + Features.LOCAL_CLI_TAG_QUARANTINE_MS + 1);
      cliRt(session).nextTag = 0;
      const p = session.runCli('board');
      await flush();
      expect(cliTexts(transport)[1]).toBe('01|board');
      deliver(transport, cliReply('00|v1.19.0'));
      expect(await settled(p)).toBe(false);
      deliver(transport, cliReply('01|Heltec V3'));
      await expect(p).resolves.toBe('Heltec V3');

      // The write completes: the hold-back runs from now.
      finishWrite();
      await flush();
      clock.mockReturnValue(start + 2 * Features.LOCAL_CLI_TAG_QUARANTINE_MS);
      cliRt(session).nextTag = 0;
      const q = session.runCli('get name');
      await flush();
      expect(cliTexts(transport)[2]).toBe('01|get name');
      deliver(transport, cliReply('01|> Node'));
      await q;

      clock.mockReturnValue(start + 2 * Features.LOCAL_CLI_TAG_QUARANTINE_MS + 2);
      cliRt(session).nextTag = 0;
      const r = session.runCli('ver');
      await flush();
      expect(cliTexts(transport)[3]).toBe('00|ver');
      deliver(transport, cliReply('00|v1.19.0'));
      await expect(r).resolves.toBe('v1.19.0');
    });

    it('frees an answered tag at once', async () => {
      const { session, transport } = connected();
      const p = session.runCli('ver');
      await flush();
      deliver(transport, cliReply('00|v1.19.0'));
      await p;
      cliRt(session).nextTag = 0;
      const q = session.runCli('board');
      await flush();
      expect(cliTexts(transport)[1]).toBe('00|board');
      deliver(transport, cliReply('00|Heltec V3'));
      await expect(q).resolves.toBe('Heltec V3');
    });
  });
});
