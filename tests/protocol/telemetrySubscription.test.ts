import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { getRequestTypeName, REQ_TYPE } from '../../src/protocol/codes';
import {
  buildSubscribeReqData,
  buildUnsubscribeReqData,
  encodeTelemetryMinDeltas,
  LPP_TYPE,
  parseSubscribeReply,
  parseTelemetryPush,
  TELEM_MIN_DELTAS_MAX_BYTES,
  TELEM_SUBSCRIBE_MAX_SECS,
} from '../../src/protocol/telemetrySubscription';

describe('telemetry subscription codes', () => {
  it('names SUBSCRIBE / UNSUBSCRIBE', () => {
    expect(REQ_TYPE.SUBSCRIBE).toBe(0x08);
    expect(REQ_TYPE.UNSUBSCRIBE).toBe(0x09);
    expect(getRequestTypeName(0x08)).toBe('SUBSCRIBE');
    expect(getRequestTypeName(0x09)).toBe('UNSUBSCRIBE');
    expect(TELEM_SUBSCRIBE_MAX_SECS).toBe(3600);
    expect(TELEM_MIN_DELTAS_MAX_BYTES).toBe(14);
  });
});

describe('encodeTelemetryMinDeltas', () => {
  it('packs each delta with the firmware LPPData size, multiplier and sign', () => {
    const out = encodeTelemetryMinDeltas([
      { channel: 1, type: LPP_TYPE.VOLTAGE, minDelta: 0.05 }, // 2 B ×100
      { channel: 2, type: LPP_TYPE.TEMPERATURE, minDelta: 0.5 }, // 2 B ×10, signed
      { channel: 3, type: LPP_TYPE.PRESENCE, minDelta: 0 }, // 1 B
    ]);
    expect(out.toString('hex')).toBe(['0174' + '0005', '0267' + '0005', '0366' + '00'].join(''));
  });

  it('uses LPPData sizes, not CayenneLPP ones (humidity is 2 bytes ×10)', () => {
    expect(encodeTelemetryMinDeltas([{ channel: 2, type: LPP_TYPE.RELATIVE_HUMIDITY, minDelta: 2.5 }])).toEqual(
      Buffer.from([2, 104, 0x00, 25]),
    );
  });

  it('truncates like LPPData::putFloat, so a one-step change still pushes', () => {
    // Firmware pushes when |change| > stored delta; 0.6 must store 0, not 1.
    expect(encodeTelemetryMinDeltas([{ channel: 4, type: LPP_TYPE.SWITCH, minDelta: 0.6 }])).toEqual(
      Buffer.from([4, 142, 0]),
    );
    expect(encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.VOLTAGE, minDelta: 0.059 }])).toEqual(
      Buffer.from([1, 116, 0, 5]),
    );
  });

  it('absorbs double error when truncating', () => {
    // 0.29 × 1000 = 289.99999999999994 in doubles.
    expect(encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.CURRENT, minDelta: 0.29 }])).toEqual(
      Buffer.from([1, 117, 0x01, 0x22]),
    );
  });

  it('encodes a GPS delta as an LPP_DISTANCE (mm, u32) in the 9-byte GPS slot', () => {
    const out = encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.GPS, minDelta: 25 }]);
    expect(out).toHaveLength(11);
    expect(out.subarray(0, 2)).toEqual(Buffer.from([1, 136]));
    expect(out.readUInt32BE(2)).toBe(25_000);
    expect(out.subarray(6)).toEqual(Buffer.alloc(5));
  });

  it('fits a GPS delta plus one 1-byte delta in the 14-byte budget, no more', () => {
    const gps = { channel: 1, type: LPP_TYPE.GPS, minDelta: 100 };
    expect(encodeTelemetryMinDeltas([gps, { channel: 2, type: LPP_TYPE.SWITCH, minDelta: 0 }])).toHaveLength(14);
    expect(() => encodeTelemetryMinDeltas([gps, { channel: 1, type: LPP_TYPE.VOLTAGE, minDelta: 0.1 }])).toThrow(
      /15 bytes.*at most 14/,
    );
  });

  it('rejects what the firmware cannot use', () => {
    expect(() => encodeTelemetryMinDeltas([])).toThrow(RangeError);
    expect(() => encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.VOLTAGE, minDelta: -1 }])).toThrow(/≥ 0/);
    expect(() => encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.VOLTAGE, minDelta: Number.NaN }])).toThrow(
      RangeError,
    );
    expect(() => encodeTelemetryMinDeltas([{ channel: 256, type: LPP_TYPE.VOLTAGE, minDelta: 1 }])).toThrow(/channel/);
    expect(() => encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.ACCELEROMETER, minDelta: 1 }])).toThrow(
      /several values/,
    );
    // Signed 2-byte ×10: 3276.7 is the largest; past it the sign bit would flip.
    expect(encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.TEMPERATURE, minDelta: 3276.7 }]).readUInt16BE(2)).toBe(
      32767,
    );
    expect(() => encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.TEMPERATURE, minDelta: 3276.8 }])).toThrow(
      /too large/,
    );
    expect(() => encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.GPS, minDelta: 5_000_000 }])).toThrow(
      /too large for GPS distance/,
    );
  });
});

describe('buildSubscribeReqData / buildUnsubscribeReqData', () => {
  it('lays out [0x08][push_tag LE][timeout LE][0][len][deltas]', () => {
    const out = buildSubscribeReqData({
      pushTag: 0x89abcdef,
      timeoutSecs: 600,
      minDeltas: [{ channel: 1, type: LPP_TYPE.VOLTAGE, minDelta: 0.1 }],
    });
    expect(out.toString('hex')).toBe(`08${'efcdab89'}${'5802'}00${'04'}${'0174000a'}`);
  });

  it('rejects a timeout the node would read as a refusal or cannot hold', () => {
    const minDeltas = [{ channel: 1, type: LPP_TYPE.VOLTAGE, minDelta: 0.1 }];
    expect(() => buildSubscribeReqData({ pushTag: 1, timeoutSecs: 0, minDeltas })).toThrow(/1\.\.65535/);
    expect(() => buildSubscribeReqData({ pushTag: 1, timeoutSecs: 65_536, minDeltas })).toThrow(RangeError);
    expect(() => buildSubscribeReqData({ pushTag: 2 ** 32, timeoutSecs: 60, minDeltas })).toThrow(/u32/);
  });

  it('unsubscribe is the bare request type', () => {
    expect(buildUnsubscribeReqData()).toEqual(Buffer.from([0x09]));
  });
});

describe('parseSubscribeReply', () => {
  it('reads a grant: expiry and the zero-padded scope name', () => {
    const body = Buffer.concat([Buffer.from([0x10, 0x0e, 0, 0]), Buffer.from('#west', 'utf8'), Buffer.alloc(7)]);
    expect(parseSubscribeReply(body)).toEqual({ granted: true, expirySecs: 3600, scope: '#west' });
  });

  it('reads expiry 0 as a refusal', () => {
    expect(parseSubscribeReply(Buffer.alloc(12))).toEqual({ granted: false, expirySecs: 0, scope: null });
  });

  it('returns null for a too-short body', () => {
    expect(parseSubscribeReply(Buffer.from([1]))).toBeNull();
    // Expiry without the reserved u16 the firmware always sends: not a grant.
    expect(parseSubscribeReply(Buffer.from([0x3c, 0x00]))).toBeNull();
  });
});

describe('parseTelemetryPush', () => {
  it('reads the node timestamp and decodes the LPP', () => {
    const body = Buffer.concat([Buffer.from([0x00, 0x5e, 0x91, 0x69]), Buffer.from('0174018a', 'hex'), Buffer.alloc(4)]);
    const push = parseTelemetryPush(body);
    expect(push?.timestamp).toBe(0x69915e00);
    expect(push?.fields).toEqual([{ channel: 1, typeHex: '0x74', name: 'Voltage', value: 3.94, unit: 'V' }]);
  });

  it('returns null for a too-short body', () => {
    expect(parseTelemetryPush(Buffer.from([1, 2, 3]))).toBeNull();
  });
});
