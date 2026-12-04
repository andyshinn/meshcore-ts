import { describe, expect, it } from 'vitest';
import { decodeOnAirPacket } from '../src/protocol/onAirPackets';

describe('decodeOnAirPacket — ack + path', () => {
  it('decodes an ACK checksum as raw wire-order hex (4 bytes)', () => {
    // header 0x0d → FLOOD/ACK; path_len 0x04 (path b891647e); payload bb40ba70.
    const pkt = decodeOnAirPacket('0d04b891647ebb40ba70');
    expect(pkt.payloadTypeName).toBe('ACK');
    expect(pkt.payload).toEqual({ kind: 'ack', checksumHex: 'bb40ba70' });
  });

  it('decodes a PATH payload as a peer datagram: dest/src hash, MAC, then ciphertext', () => {
    // header 0x21 → FLOOD/PATH; path_len 0x05 (path f464c77e41); payload
    // [dest 12][src 79][MAC 399e][16B ciphertext].
    const pkt = decodeOnAirPacket('2105f464c77e411279399efe1942b8a3ffa10f54d9c602ff2c8cf4');
    expect(pkt.payloadTypeName).toBe('PATH');
    expect(pkt.payload).toEqual({ kind: 'path', destHash: '12', srcHash: '79', macHex: '399e', cipherLen: 16 });
  });

  it('falls back to raw for a PATH payload shorter than its 4-byte header', () => {
    const pkt = decodeOnAirPacket('2100127939');
    expect(pkt.payload).toEqual({ kind: 'raw', payloadType: 0x08, payloadHex: '127939' });
  });
});
