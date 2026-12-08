import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { decodeCliReply, encodeRunCliCommand } from '../../src/features/companionCli';
import { Errors, Features, Models, Protocol } from '../../src/index.js';
import { deliver, flush, makeSession } from '../support/harness';

const cliReply = (text: string | Buffer) =>
  Buffer.concat([Buffer.from([Protocol.RESP.CLI_REPLY]), typeof text === 'string' ? Buffer.from(text, 'utf8') : text]);

/** A started, connected session whose radio reports `verCode`. */
function connected(verCode = 14): ReturnType<typeof makeSession> {
  const h = makeSession();
  h.transport.setState('connected');
  h.session.state.setDeviceInfo({ ...Models.DEFAULT_DEVICE_INFO, firmwareVerCode: verCode });
  return h;
}

function cliFrames(transport: ReturnType<typeof makeSession>['transport']): Buffer[] {
  return transport.sent.filter((f) => f[0] === Protocol.CMD.RUN_CLI_COMMAND).map((f) => Buffer.from(f));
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
    expect(Features.LOCAL_CLI_MAX_COMMAND_BYTES).toBe(175);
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
  it('sends the command and resolves the reply text', async () => {
    const { session, transport } = connected();
    const p = session.runCli('get tz.offset');
    await flush();
    expect(cliFrames(transport).map((f) => f.subarray(1).toString())).toEqual(['get tz.offset']);
    deliver(transport, cliReply('> 0'));
    await expect(p).resolves.toBe('> 0');
  });

  it('resolves "Unknown command" verbatim, prefix included', async () => {
    const { session, transport } = connected();
    const a = session.runCli('frobnicate');
    const b = session.runCli('ab|frobnicate');
    await flush();
    deliver(transport, cliReply('Unknown command'));
    deliver(transport, cliReply('ab|Unknown command'));
    await expect(a).resolves.toBe(Features.LOCAL_CLI_UNKNOWN_COMMAND);
    await expect(b).resolves.toBe('ab|Unknown command');
  });

  it('resolves an empty reply as ""', async () => {
    const { session, transport } = connected();
    const p = session.runCli('xx');
    await flush();
    deliver(transport, Buffer.from([Protocol.RESP.CLI_REPLY]));
    await expect(p).resolves.toBe('');
  });

  it('matches concurrent commands to replies in order', async () => {
    const { session, transport } = connected();
    const a = session.runCli('get name');
    const b = session.runCli('ver');
    await flush();
    deliver(transport, cliReply('> Node'));
    deliver(transport, cliReply('v1.19.0'));
    await expect(Promise.all([a, b])).resolves.toEqual(['> Node', 'v1.19.0']);
  });

  it('refuses firmware below ver code 14 without sending', async () => {
    const { session, transport } = connected(13);
    await expect(session.runCli('get tz.offset')).rejects.toThrow(/ver code 14 \(v1\.18\) or later.*ver code 13/);
    expect(cliFrames(transport)).toHaveLength(0);
  });

  it('sends when the ver code is not known yet and reports RESP_ERR UNSUPPORTED_CMD', async () => {
    const { session, transport } = connected(0);
    const p = session.runCli('get tz.offset');
    await flush();
    expect(cliFrames(transport)).toHaveLength(1);
    deliver(transport, Buffer.from([Protocol.RESP.ERR, Protocol.ERR_CODE.UNSUPPORTED_CMD]));
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect((err as Errors.ProtocolError).errorCode).toBe(Protocol.ERR_CODE.UNSUPPORTED_CMD);
    expect((err as Error).message).toContain('unsupported');
  });

  it('rejects an invalid command without sending', async () => {
    const { session, transport } = connected();
    await expect(session.runCli('a')).rejects.toThrow(RangeError);
    expect(cliFrames(transport)).toHaveLength(0);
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

  it('rejects with signal.reason on abort and still absorbs the late reply', async () => {
    const { session, transport } = connected();
    const ac = new AbortController();
    const first = session.runCli('ver', { signal: ac.signal });
    await flush();
    ac.abort(new Error('switched'));
    await expect(first).rejects.toThrow('switched');
    const second = session.runCli('board');
    await flush();
    deliver(transport, cliReply('v1.19.0'));
    deliver(transport, cliReply('Heltec V3'));
    await expect(second).resolves.toBe('Heltec V3');
  });

  it('exports the default timeout', () => {
    expect(Models.LOCAL_CLI_TIMEOUT_MS).toBe(5_000);
  });
});
