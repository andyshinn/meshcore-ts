import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { getRequestTypeName, REQ_TYPE } from '../../src/protocol/codes';
import { lppDataSize, lppIsSigned, lppMultiplier } from '../../src/protocol/repeater';
import {
  buildSubscribeReqData,
  buildUnsubscribeReqData,
  decodeTelemetryMinDeltas,
  encodeTelemetryMinDeltas,
  isPushTag,
  LPP_TYPE,
  LPP_TYPES_UNWATCHABLE,
  parseSubscribeResponse,
  parseTelemetryPush,
  TELEM_CHANNEL_SELF,
} from '../../src/protocol/telemetrySubscription';

describe('REQ_TYPE subscription codes', () => {
  it('names SUBSCRIBE (0x08) and UNSUBSCRIBE (0x09)', () => {
    expect(REQ_TYPE.SUBSCRIBE).toBe(0x08);
    expect(REQ_TYPE.UNSUBSCRIBE).toBe(0x09);
    expect(getRequestTypeName(0x08)).toBe('SUBSCRIBE');
    expect(getRequestTypeName(0x09)).toBe('UNSUBSCRIBE');
  });
});

describe('firmware LPPData sizing', () => {
  it('matches LPPDataHelpers.h getDataSize / getMultiplier / isSigned', () => {
    expect([lppDataSize(LPP_TYPE.GPS), lppDataSize(LPP_TYPE.VOLTAGE), lppDataSize(LPP_TYPE.DISTANCE)]).toEqual([9, 2, 4]);
    expect(lppDataSize(LPP_TYPE.PRESENCE)).toBe(1);
    expect(lppMultiplier(LPP_TYPE.RELATIVE_HUMIDITY)).toBe(10); // firmware, not CayenneLPP's 2
    expect(lppMultiplier(LPP_TYPE.CURRENT)).toBe(1000);
    expect(lppIsSigned(LPP_TYPE.TEMPERATURE)).toBe(true);
    expect(lppIsSigned(LPP_TYPE.CURRENT)).toBe(false);
  });
});

describe('encodeTelemetryMinDeltas', () => {
  it('packs [channel][type][big-endian scaled value] per entry', () => {
    const bytes = encodeTelemetryMinDeltas([
      { channel: TELEM_CHANNEL_SELF, type: LPP_TYPE.VOLTAGE, delta: 0.05 },
      { channel: 2, type: LPP_TYPE.TEMPERATURE, delta: 0.5 },
      { channel: 3, type: LPP_TYPE.BAROMETRIC_PRESSURE, delta: 2 },
    ]);
    // voltage 0.05 V × 100 = 5; temperature 0.5 °C × 10 = 5; pressure 2 hPa × 10 = 20.
    expect(bytes.toString('hex')).toBe('0174000502670005037300' + '14');
  });

  it('rejects types the firmware misreads in its threshold check', () => {
    // LPPData::getDataSize says 2 bytes for humidity; the CayenneLPP reading
    // holds 1, so the node can't honour the threshold. Polyline is variable
    // length. The 6-byte three-axis types fold into getFloat's uint32, which
    // drops the X axis.
    for (const type of [LPP_TYPE.RELATIVE_HUMIDITY, LPP_TYPE.ACCELEROMETER, LPP_TYPE.GYROMETER, 240]) {
      expect(LPP_TYPES_UNWATCHABLE.has(type)).toBe(true);
      expect(() =>
        encodeTelemetryMinDeltas([
          { channel: 1, type: LPP_TYPE.VOLTAGE, delta: 0.05 },
          { channel: 2, type, delta: 2 },
        ]),
      ).toThrow(new RegExp(`LPP type ${type} can't be watched`));
    }
  });

  it('keeps a value already on the type resolution despite float error', () => {
    // 0.29 × 100 = 28.999999999999996 in doubles
    expect(encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.VOLTAGE, delta: 0.29 }]).toString('hex')).toBe('0174001d');
  });

  // Regression: deltas were rounded, so a SWITCH delta of 0.6 went out as 1
  // and the node's strict `>` check (MyMesh.cpp:264) never pushed a 0 → 1
  // change. The firmware truncates (LPPData::putFloat).
  // Regression: a 1e-6 epsilon rounded a real sub-step threshold up, so a
  // switch delta of 0.9999995 went out as 1 and 0 → 1 never pushed.
  it('truncates a threshold just under a step, keeping only float noise on exact multiples', () => {
    expect(encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.SWITCH, delta: 0.9999995 }]).toString('hex')).toBe(
      '018e00',
    );
    expect(encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.VOLTAGE, delta: 0.0999999 }]).toString('hex')).toBe(
      '01740009',
    );
    // 0.07 × 100 = 7.000000000000001 and 0.57 × 100 = 56.99999999999999 in doubles
    expect(encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.VOLTAGE, delta: 0.07 }]).toString('hex')).toBe('01740007');
    expect(encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.VOLTAGE, delta: 0.57 }]).toString('hex')).toBe('01740039');
  });

  it('truncates to the type resolution like the firmware', () => {
    expect(encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.SWITCH, delta: 0.6 }]).toString('hex')).toBe('018e00');
    expect(encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.VOLTAGE, delta: 0.056 }]).toString('hex')).toBe(
      '01740005',
    );
    expect(encodeTelemetryMinDeltas([{ channel: 2, type: LPP_TYPE.TEMPERATURE, delta: 1.29 }]).toString('hex')).toBe(
      '0267000c',
    );
  });

  it('encodes a GPS movement threshold as an LPP_DISTANCE padded to the GPS size', () => {
    const bytes = encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.GPS, delta: 25 }]);
    expect(bytes.toString('hex')).toBe('0188000061a80000000000');
    expect(decodeTelemetryMinDeltas(bytes)).toEqual([{ channel: 1, type: LPP_TYPE.GPS, delta: 25 }]);
  });

  it('round-trips through decodeTelemetryMinDeltas', () => {
    const deltas = [
      { channel: 1, type: LPP_TYPE.VOLTAGE, delta: 0.05 },
      { channel: 2, type: LPP_TYPE.TEMPERATURE, delta: 1.5 },
    ];
    expect(decodeTelemetryMinDeltas(encodeTelemetryMinDeltas(deltas))).toEqual(deltas);
  });

  it('rejects encodings a node refuses (under 3 or over 14 bytes)', () => {
    expect(() => encodeTelemetryMinDeltas([])).toThrow(RangeError);
    const five = Array.from({ length: 4 }, (_, i) => ({ channel: i + 1, type: LPP_TYPE.VOLTAGE, delta: 0.1 }));
    expect(encodeTelemetryMinDeltas(five.slice(0, 3))).toHaveLength(12);
    expect(() => encodeTelemetryMinDeltas(five)).toThrow(/16 bytes/);
    expect(() =>
      encodeTelemetryMinDeltas([
        { channel: 1, type: LPP_TYPE.GPS, delta: 10 },
        { channel: 2, type: LPP_TYPE.TEMPERATURE, delta: 1 },
      ]),
    ).toThrow(RangeError);
  });

  it('rejects negative, non-finite and oversized values and bad channel/type bytes', () => {
    expect(() => encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.VOLTAGE, delta: -1 }])).toThrow(RangeError);
    expect(() => encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.VOLTAGE, delta: Number.NaN }])).toThrow(RangeError);
    expect(() => encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.VOLTAGE, delta: 700 }])).toThrow(/does not fit/);
    // Signed 2-byte temperature (× 10): 3276.7 is the largest delta that reads back positive.
    expect(() => encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.TEMPERATURE, delta: 3276.7 }])).not.toThrow();
    expect(() => encodeTelemetryMinDeltas([{ channel: 1, type: LPP_TYPE.TEMPERATURE, delta: 3276.8 }])).toThrow(
      /does not fit/,
    );
    expect(() => encodeTelemetryMinDeltas([{ channel: 256, type: LPP_TYPE.VOLTAGE, delta: 1 }])).toThrow(RangeError);
    expect(() => encodeTelemetryMinDeltas([{ channel: 1, type: 1.5, delta: 1 }])).toThrow(RangeError);
  });
});

describe('buildSubscribeReqData / buildUnsubscribeReqData', () => {
  it('lays out [0x08][push_tag LE][timeout LE][0][len][deltas]', () => {
    const data = buildSubscribeReqData({
      pushTag: 0x89abcdef,
      timeoutSecs: 3600,
      minDeltas: [{ channel: 1, type: LPP_TYPE.VOLTAGE, delta: 0.05 }],
    });
    expect(data.toString('hex')).toBe('08' + 'efcdab89' + '100e' + '00' + '04' + '01740005');
  });

  it('rejects an out-of-range tag or timeout', () => {
    const minDeltas = [{ channel: 1, type: LPP_TYPE.VOLTAGE, delta: 0.05 }];
    expect(() => buildSubscribeReqData({ pushTag: -1, timeoutSecs: 60, minDeltas })).toThrow(RangeError);
    expect(() => buildSubscribeReqData({ pushTag: 2 ** 32, timeoutSecs: 60, minDeltas })).toThrow(RangeError);
    expect(() => buildSubscribeReqData({ pushTag: 1, timeoutSecs: 65536, minDeltas })).toThrow(RangeError);
  });

  it('unsubscribe is the bare request type', () => {
    expect(buildUnsubscribeReqData().toString('hex')).toBe('09');
  });
});

describe('parseSubscribeResponse', () => {
  it('reads the granted lifetime and the NUL-terminated scope name past the cipher padding', () => {
    const body = Buffer.concat([Buffer.from('100e0000', 'hex'), Buffer.from('#ops\0', 'utf8'), Buffer.alloc(7)]);
    expect(parseSubscribeResponse(body)).toEqual({ grantedSecs: 3600, scopeName: '#ops' });
  });

  it('reports a refusal as grantedSecs 0', () => {
    expect(parseSubscribeResponse(Buffer.alloc(12))).toEqual({ grantedSecs: 0, scopeName: '' });
  });

  it('returns null for a short body', () => {
    expect(parseSubscribeResponse(Buffer.from('1000', 'hex'))).toBeNull();
  });
});

describe('parseTelemetryPush', () => {
  it('decodes [timestamp LE][CayenneLPP] and stops at zero padding', () => {
    const ts = Buffer.from('80b44a6a', 'hex').readUInt32LE(0);
    const lpp = Buffer.from('017401920267000b', 'hex');
    const push = parseTelemetryPush(Buffer.concat([Buffer.from('80b44a6a', 'hex'), lpp, Buffer.alloc(4)]));
    expect(push?.timestamp).toBe(ts);
    expect(push?.fields.map((f) => [f.channel, f.name, f.value])).toEqual([
      [1, 'Voltage', 4.02],
      [2, 'Temperature', 1.1],
    ]);
  });

  it('returns null without a timestamp', () => {
    expect(parseTelemetryPush(Buffer.from('0102', 'hex'))).toBeNull();
  });
});

describe('isPushTag', () => {
  it('accepts only tags with bit 31 set', () => {
    expect(isPushTag(0x80000000)).toBe(true);
    expect(isPushTag(0xffffffff)).toBe(true);
    expect(isPushTag(1_780_272_004)).toBe(false); // an RTC-seconds request tag
  });
});
