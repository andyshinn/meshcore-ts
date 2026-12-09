import { Buffer } from 'node:buffer';
import { REQ_TYPE } from './codes';
import { lppDataSize, lppIsSigned, lppMultiplier } from './lppData';
import { parseTelemetryLpp, type TelemetryField } from './repeater';

// Telemetry subscriptions: REQ_TYPE_SUBSCRIBE (0x08) / REQ_TYPE_UNSUBSCRIBE
// (0x09), sent with CMD_SEND_BINARY_REQ to a repeater (firmware 1.19+) or a
// sensor (1.18+). Needs a login with the read-only role or better. Firmware:
// examples/simple_repeater/MyMesh.cpp and examples/simple_sensor/SensorMesh.cpp
// handleRequest + the telemetry read in loop().

/** CayenneLPP type ids, named as in the firmware's LPPDataHelpers.h. Use them
 *  for {@link TelemetryMinDelta.type}. */
export const LPP_TYPE = {
  DIGITAL_INPUT: 0,
  DIGITAL_OUTPUT: 1,
  ANALOG_INPUT: 2,
  ANALOG_OUTPUT: 3,
  GENERIC_SENSOR: 100,
  LUMINOSITY: 101,
  PRESENCE: 102,
  TEMPERATURE: 103,
  RELATIVE_HUMIDITY: 104,
  ACCELEROMETER: 113,
  BAROMETRIC_PRESSURE: 115,
  VOLTAGE: 116,
  CURRENT: 117,
  FREQUENCY: 118,
  PERCENTAGE: 120,
  ALTITUDE: 121,
  CONCENTRATION: 125,
  POWER: 128,
  DISTANCE: 130,
  ENERGY: 131,
  DIRECTION: 132,
  UNIXTIME: 133,
  GYROMETER: 134,
  COLOUR: 135,
  GPS: 136,
  SWITCH: 142,
  POLYLINE: 240,
} as const;

/** Longest subscription a 1.19 repeater grants (`TELEM_SUBSCRIBE_MAX_SECS`); it
 *  clamps longer requests to this. Sensors do not clamp (up to 65535 s). */
export const TELEM_SUBSCRIBE_MAX_SECS = 3600;

/** Size of the firmware's `min_deltas` buffer (`ClientInfo.extra.sensor`). An
 *  encoded min-deltas list must be 3..14 bytes. */
export const TELEM_MIN_DELTAS_MAX_BYTES = 14;

/** Types the firmware can't compare as one number (multi-axis or variable size). */
const UNMONITORABLE = new Set<number>([LPP_TYPE.ACCELEROMETER, LPP_TYPE.GYROMETER, LPP_TYPE.POLYLINE]);

/** One monitored value of a telemetry subscription: the node pushes telemetry
 *  when the reading `type` on `channel` moves MORE than `minDelta` from the
 *  value it last pushed.
 *
 *  `minDelta` is in the type's own units, as the node scales it (the firmware's
 *  `LPPData` helpers): volts for VOLTAGE (0.01 V steps), °C for TEMPERATURE
 *  (0.1), hPa for BAROMETRIC_PRESSURE (0.1), % for RELATIVE_HUMIDITY (0.1), A
 *  for CURRENT (0.001), and so on, truncated to that step like the
 *  firmware's `LPPData::putFloat`. `0` pushes on any change.
 *
 *  GPS is special (sensors on firmware 1.19+ only): `minDelta` is a distance in
 *  METRES (mm resolution) and the sensor pushes when it has moved further than
 *  that great-circle distance. Sensors refuse a GPS delta from a shared
 *  (guest / read-only password) login. A repeater compares a GPS entry as a
 *  plain number, which is meaningless, so don't send one to a repeater.
 *
 *  Each entry costs `2 + size` bytes of the 14-byte budget, where `size` is the
 *  firmware `LPPData` size of the type: 3 bytes for 1-byte types (PRESENCE,
 *  PERCENTAGE, SWITCH…), 4 for 2-byte types (VOLTAGE, TEMPERATURE, HUMIDITY,
 *  BAROMETRIC_PRESSURE, CURRENT…), 6 for 4-byte types (DISTANCE, ENERGY…), and
 *  11 for GPS. */
export interface TelemetryMinDelta {
  /** LPP channel (`1` is the node's own battery/MCU channel, TELEM_CHANNEL_SELF). */
  channel: number;
  /** LPP type id — see {@link LPP_TYPE}. */
  type: number;
  /** Smallest change that triggers a push (≥ 0), in the type's units; metres for GPS. */
  minDelta: number;
}

/** Encode a min-deltas list the way the firmware reads it:
 *  `[channel u8][type u8][minDelta]…`, each `minDelta` packed with the
 *  firmware's `LPPData::putFloat` size / multiplier / sign for that type. A GPS
 *  entry carries an LPP_DISTANCE value (4 bytes, mm, unsigned) zero-padded to
 *  the 9-byte GPS slot, which is how the 1.19 sensor's movement check reads it.
 *  Throws RangeError on an empty list, a list over 14 bytes, a negative or
 *  non-finite delta, a delta too large for its field, or a multi-axis type
 *  (ACCELEROMETER, GYROMETER, POLYLINE). */
export function encodeTelemetryMinDeltas(deltas: readonly TelemetryMinDelta[]): Buffer {
  if (deltas.length === 0) throw new RangeError('telemetry subscription needs at least one min delta');
  const parts: Buffer[] = [];
  for (const d of deltas) {
    if (!Number.isInteger(d.channel) || d.channel < 0 || d.channel > 0xff) {
      throw new RangeError(`min delta channel must be 0..255, got ${d.channel}`);
    }
    if (!Number.isInteger(d.type) || d.type < 0 || d.type > 0xff) {
      throw new RangeError(`min delta type must be an LPP type id 0..255, got ${d.type}`);
    }
    if (UNMONITORABLE.has(d.type)) {
      throw new RangeError(`LPP type ${d.type} has several values and can't be monitored by a min delta`);
    }
    if (!Number.isFinite(d.minDelta) || d.minDelta < 0) {
      throw new RangeError(`min delta must be a finite number ≥ 0, got ${d.minDelta}`);
    }
    const size = lppDataSize(d.type);
    const entry = Buffer.alloc(2 + size);
    entry[0] = d.channel;
    entry[1] = d.type;
    if (d.type === LPP_TYPE.GPS) {
      // The firmware reads the GPS slot's first 4 bytes as LPP_DISTANCE.
      writeScaled(entry, 2, d.minDelta, LPP_TYPE.DISTANCE, 'GPS distance (m)');
    } else {
      writeScaled(entry, 2, d.minDelta, d.type, `type ${d.type}`);
    }
    parts.push(entry);
  }
  const out = Buffer.concat(parts);
  if (out.length > TELEM_MIN_DELTAS_MAX_BYTES) {
    throw new RangeError(
      `min deltas encode to ${out.length} bytes; the firmware holds at most ${TELEM_MIN_DELTAS_MAX_BYTES}`,
    );
  }
  return out;
}

/** Pack a non-negative `value` big-endian into `type`'s LPPData field at `offset`, truncated to the field's step. */
function writeScaled(out: Buffer, offset: number, value: number, type: number, label: string): void {
  const size = lppDataSize(type);
  // LPPData::putFloat truncates (`uint32_t v = value * multiplier`). With
  // readings quantised to the same step and the node's strict `>` check,
  // truncation pushes exactly when the change exceeds `value`; rounding up
  // would swallow a change of one step (a SWITCH delta of 0.6 → 1). The
  // epsilon only absorbs double error (0.29 × 1000 = 289.99999999999994).
  const scaled = Math.floor(value * lppMultiplier(type) + 1e-6);
  // A signed field's top bit is the sign: a delta past it would read back negative.
  const max = 2 ** (size * 8 - (lppIsSigned(type) ? 1 : 0)) - 1;
  if (scaled > max) {
    throw new RangeError(`min delta ${value} is too large for ${label} (max ${max / lppMultiplier(type)})`);
  }
  out.writeUIntBE(scaled, offset, size);
}

/** Inputs for {@link buildSubscribeReqData}. */
export interface SubscribeReqParams {
  /** u32 the node echoes as the first 4 bytes of every telemetry push. */
  pushTag: number;
  /** Requested subscription length, seconds (1..65535). */
  timeoutSecs: number;
  /** Values to monitor. */
  minDeltas: readonly TelemetryMinDelta[];
}

/** REQ_TYPE_SUBSCRIBE request body for CMD_SEND_BINARY_REQ:
 *  `[0x08][push_tag u32 LE][timeout_secs u16 LE][reserved 0][min_deltas_len u8][min_deltas…]`. */
export function buildSubscribeReqData(params: SubscribeReqParams): Buffer {
  const { pushTag, timeoutSecs } = params;
  if (!Number.isInteger(pushTag) || pushTag < 0 || pushTag > 0xffffffff) {
    throw new RangeError(`push tag must be a u32, got ${pushTag}`);
  }
  // 0 would be granted as 0 s, which reads back as a refusal.
  if (!Number.isInteger(timeoutSecs) || timeoutSecs < 1 || timeoutSecs > 0xffff) {
    throw new RangeError(`subscription timeout must be 1..65535 seconds, got ${timeoutSecs}`);
  }
  const deltas = encodeTelemetryMinDeltas(params.minDeltas);
  const out = Buffer.alloc(9 + deltas.length);
  out[0] = REQ_TYPE.SUBSCRIBE;
  out.writeUInt32LE(pushTag, 1);
  out.writeUInt16LE(timeoutSecs, 5);
  out[7] = 0; // reserved
  out[8] = deltas.length;
  deltas.copy(out, 9);
  return out;
}

/** REQ_TYPE_UNSUBSCRIBE request body: just `[0x09]` (the firmware reads no params). */
export function buildUnsubscribeReqData(): Buffer {
  return Buffer.from([REQ_TYPE.UNSUBSCRIBE]);
}

/** The node's answer to REQ_TYPE_SUBSCRIBE. */
export interface SubscribeReply {
  /** True when the node accepted the subscription (`expirySecs > 0`). */
  granted: boolean;
  /** Seconds the subscription runs for, from when the node handled it. A 1.19
   *  repeater clamps to {@link TELEM_SUBSCRIBE_MAX_SECS}. 0 = refused. */
  expirySecs: number;
  /** Name of the flood-scope region the node will push in (the request's
   *  region, else its default region); null when refused. */
  scope: string | null;
}

/** Parse the SUBSCRIBE reply body (PUSH_BINARY_RESPONSE payload, tag already
 *  stripped): `[expiry_secs u16 LE][reserved u16][scope name…]`, zero padded.
 *  An expiry of 0 is a refusal: the node has no region to push in, or the min
 *  deltas were invalid (or, on a 1.19 sensor, a shared login asked for a GPS
 *  delta). Returns null when the body is shorter than the 4 bytes the firmware
 *  always sends. */
export function parseSubscribeReply(body: Buffer): SubscribeReply | null {
  // The firmware always sends expiry + the reserved u16, refusal included.
  if (body.length < 4) return null;
  const expirySecs = body.readUInt16LE(0);
  if (expirySecs === 0) return { granted: false, expirySecs: 0, scope: null };
  const name = body.subarray(4);
  const nul = name.indexOf(0);
  return { granted: true, expirySecs, scope: (nul === -1 ? name : name.subarray(0, nul)).toString('utf8') };
}

/** One telemetry push from a subscription. */
export interface TelemetryPush {
  /** The node's RTC time of the reading, unix seconds. */
  timestamp: number;
  /** The raw CayenneLPP bytes, as sent (may carry zero padding). */
  lpp: Buffer;
  fields: TelemetryField[];
}

/** Parse a telemetry push body (PUSH_BINARY_RESPONSE payload after the 4-byte
 *  push tag): `[timestamp u32 LE][CayenneLPP…]`. Returns null when too short. */
export function parseTelemetryPush(body: Buffer): TelemetryPush | null {
  if (body.length < 4) return null;
  const lpp = body.subarray(4);
  return { timestamp: body.readUInt32LE(0), lpp, fields: parseTelemetryLpp(lpp) };
}
