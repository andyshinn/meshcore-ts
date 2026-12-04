import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { deliver, flush, makeSession } from '../support/harness';

const RESP_OK = Buffer.from([0x00]);

function withFirmware(firmwareVerCode: number) {
  const { session, transport } = makeSession();
  session.state.setDeviceInfo({ ...session.state.getDeviceInfo(), firmwareVerCode });
  session.state.setRadioSettings({ ...session.state.getRadioSettings(), pathHashMode: 2 });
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
    const { session, transport } = withFirmware(13);

    const p = session.sendRawData({ pathHex: 'aabb', payload: Buffer.from('01020304', 'hex') });
    await flush();
    deliver(transport, RESP_OK);
    await p;

    expect(Buffer.from(transport.sent.at(-1) ?? []).toString('hex')).toBe('1902aabb01020304');
  });
});
