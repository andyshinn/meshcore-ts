import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { deliver, flush, makeSession } from '../support/harness';

const RESP_OK = Buffer.from([0x00]);

function withFirmware(firmwareVerCode: number, pathHashMode: 1 | 2 | 3 = 2) {
  const { session, transport } = makeSession();
  session.state.setDeviceInfo({ ...session.state.getDeviceInfo(), firmwareVerCode });
  session.state.setRadioSettings({ ...session.state.getRadioSettings(), pathHashMode });
  return { session, transport };
}

describe('sendRawData path_len', () => {
  it('encodes hash size and hop count on firmware v1.18 (ver code 14)', async () => {
    const { session, transport } = withFirmware(14);

    const p = session.sendRawData({ pathHex: 'aabb', payload: Buffer.from('01020304', 'hex') });
    await flush();
    deliver(transport, RESP_OK);
    await p;

    // 0x41: hashSize-1=1 (bits 7-6), one hop.
    expect(Buffer.from(transport.sent.at(-1) ?? []).toString('hex')).toBe('1941aabb01020304');
  });

  it('writes the byte count on older firmware, which reads path_len that way', async () => {
    const { session, transport } = withFirmware(13, 1);

    const p = session.sendRawData({ pathHex: 'aabb', payload: Buffer.from('01020304', 'hex') });
    await flush();
    deliver(transport, RESP_OK);
    await p;

    expect(Buffer.from(transport.sent.at(-1) ?? []).toString('hex')).toBe('1902aabb01020304');
  });

  it.each([2, 3] as const)('refuses %i-byte path hashes before v1.18 without writing', async (pathHashMode) => {
    const { session, transport } = withFirmware(13, pathHashMode);
    const before = transport.sent.length;

    await expect(session.sendRawData({ pathHex: 'aabb', payload: Buffer.from('01020304', 'hex') })).rejects.toThrow(
      /1-byte path hashes/,
    );
    expect(transport.sent.length).toBe(before);
  });

  it('does not refuse on firmware too old to report a path-hash mode (1-byte only)', async () => {
    // Ver code 9 has no path_hash_mode byte; the session's 2-byte default is a guess.
    const { session, transport } = withFirmware(9, 2);

    const p = session.sendRawData({ pathHex: 'aabb', payload: Buffer.from('01020304', 'hex') });
    await flush();
    deliver(transport, RESP_OK);
    await p;

    expect(Buffer.from(transport.sent.at(-1) ?? []).toString('hex')).toBe('1902aabb01020304');
  });
});
