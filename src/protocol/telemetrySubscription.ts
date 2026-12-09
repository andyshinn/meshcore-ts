import { Buffer } from 'node:buffer';
import { REQ_TYPE } from './codes';
import { lppDataSize, lppIsSigned, lppMultiplier, parseTelemetryLpp, type TelemetryField } from './repeater';

// Telemetry subscriptions: REQ_TYPE_SUBSCRIBE (0x08) / REQ_TYPE_UNSUBSCRIBE
// (0x09), sent with CMD_SEND_BINARY_REQ by a client logged in with the
// READ_ONLY role or higher. Repeaters accept them from firmware 1.19
// (examples/simple_repeater/MyMesh.cpp:461-503), sensors from 1.18
// (examples/simple_sensor/SensorMesh.cpp:280-319). A guest, or older
// firmware, gets no reply at all.
//
// Request body after the REQ_TYPE byte (MyMesh.cpp:464-469):
//   [push_tag u32 LE][timeout_secs u16 LE][reserved u8][min_deltas_len u8][min_deltas...]
// Reply body after the 4-byte request tag (MyMesh.cpp:483-490):
//   [granted timeout_secs u16 LE][reserved u16][scope name, NUL-terminated]
// A granted timeout of 0 means refused: no scope region on the node (no
// default region, and the request came unscoped), min_deltas_len outside
// 3..14, or (fw-1.19 sensor) a GPS movement delta from a shared read-only
// login. Repeaters cap the timeout at TELEM_SUBSCRIBE_MAX_SECS (MyMesh.cpp:478);
// sensors grant what was asked.
//
// The node then reads its sensors every SENSOR_READ_INTERVAL_SECS (60 s) and,
// while the subscription is live (`curr <= expiry`), pushes when any watched
// value moved by more than its min delta since the last push
// (telemHasChanged, MyMesh.cpp:253-290). A push is an unsolicited
// PAYLOAD_TYPE_RESPONSE datagram (MyMesh.cpp:1480-1494):
//   [push_tag u32 LE][node RTC timestamp u32 LE][CayenneLPP telemetry]
// The companion radio matches no pending request to it and hands it over
// whole as PUSH_BINARY_RESPONSE [0x8c][0][push_tag][timestamp][LPP]
// (companion_radio/MyMesh.cpp:748-762, "eg. push telemetry packets"): the
// push tag sits where a request reply's tag goes, and no sender key is
// included, so the push tag is the only way to tell which node sent it.

/** Longest subscription a repeater grants (firmware TELEM_SUBSCRIBE_MAX_SECS,
 *  simple_repeater/MyMesh.cpp:50-52). Sensors impose no cap, but the u16
 *  field tops out at 65535 s. */
export const TELEM_SUBSCRIBE_MAX_SECS = 3600;

/** Fewest / most bytes of min deltas a node accepts (`min_deltas_len >= 3 &&
 *  <= sizeof(min_deltas)`, MyMesh.cpp:477; `uint8_t min_deltas[14]`,
 *  helpers/ClientACL.h). */
export const TELEM_MIN_DELTAS_MIN_BYTES = 3;
export const TELEM_MIN_DELTAS_MAX_BYTES = 14;

/** CayenneLPP data type ids as MeshCore uses them
 *  (src/helpers/sensors/LPPDataHelpers.h:5-33). */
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
} as const;

/** The LPP channel a node reports its own battery voltage and MCU
 *  temperature on (TELEM_CHANNEL_SELF, helpers/SensorManager.h:10). */
export const TELEM_CHANNEL_SELF = 1;

/** One watched value of a subscription: push when the reading on `channel`
 *  of LPP `type` moves by more than `delta` since the last push. */
export interface TelemetryMinDelta {
  /** LPP channel (1 = the node itself, {@link TELEM_CHANNEL_SELF}). */
  channel: number;
  /** LPP type id, e.g. `LPP_TYPE.VOLTAGE`. */
  type: number;
  /** Smallest change that triggers a push, in the type's unit (V, °C, %, …),
   *  at least 0. Truncated to the type's firmware resolution (0.01 V,
   *  0.1 °C, …), which still pushes on any reading change larger than
   *  `delta`. For `LPP_TYPE.GPS` it is a distance in metres: firmware 1.19
   *  sensors push when the node has moved further than this; repeaters, and
   *  sensors before 1.19, have no movement detection. */
  delta: number;
}

/** LPP types a node can't watch. Most because the firmware's LPPData helpers
 *  (src/helpers/sensors/LPPDataHelpers.h, getDataSize) size them differently
 *  from the CayenneLPP reading they are looked up in:
 *  - RELATIVE_HUMIDITY (104): 1 byte in the reading (0.5 %), 2 bytes (× 10)
 *    to LPPData. telemHasChanged reads the humidity byte plus the next
 *    record's first byte, so a 0.5 % step looks like 25.6 units, and the
 *    lookup walk (findTelemValue, simple_repeater/MyMesh.cpp:233-249) skips
 *    one byte too many past it, so every value the node reports after a
 *    humidity reading is never found (read as 0).
 *  - POLYLINE (240): variable-length in the reading, a fixed 8 bytes to
 *    LPPData.
 *  And the three-axis types, ACCELEROMETER (113) and GYROMETER (134): 6 bytes
 *  (X, Y, Z), which LPPData::getFloat folds into a uint32 accumulator
 *  (LPPDataHelpers.h:125-140). The X axis is shifted out and Y and Z read as
 *  one number, so a change on X alone is never seen.
 *  As of firmware 1.19. */
export const LPP_TYPES_UNWATCHABLE: ReadonlySet<number> = new Set([
  LPP_TYPE.RELATIVE_HUMIDITY,
  LPP_TYPE.ACCELEROMETER,
  LPP_TYPE.GYROMETER,
  240,
]);

/** Encode subscription min deltas the way the node reads them back
 *  (telemHasChanged): per entry `[channel u8][type u8][value]`, the value in
 *  firmware LPPData form (big-endian, `lppDataSize(type)` bytes, scaled by
 *  `lppMultiplier(type)`). A GPS entry carries an LPP_DISTANCE (u32, mm)
 *  padded to the 9-byte GPS size (simple_sensor/SensorMesh.cpp:152-167, the
 *  entry still advances by the GPS size).
 *
 *  Throws RangeError when the encoding falls outside 3..14 bytes (the node
 *  would refuse it), a value is negative or doesn't fit its type, or the type
 *  is one the firmware can't watch ({@link LPP_TYPES_UNWATCHABLE}). */
export function encodeTelemetryMinDeltas(deltas: readonly TelemetryMinDelta[]): Buffer {
  const parts: Buffer[] = [];
  for (const d of deltas) {
    if (!Number.isInteger(d.channel) || d.channel < 0 || d.channel > 0xff) {
      throw new RangeError(`min delta channel must be 0..255, got ${d.channel}`);
    }
    if (!Number.isInteger(d.type) || d.type < 0 || d.type > 0xff) {
      throw new RangeError(`min delta LPP type must be 0..255, got ${d.type}`);
    }
    if (LPP_TYPES_UNWATCHABLE.has(d.type)) {
      throw new RangeError(
        `min delta LPP type ${d.type} can't be watched: the firmware misreads it in its threshold check ` +
          '(see LPP_TYPES_UNWATCHABLE), so the threshold would not hold',
      );
    }
    if (!Number.isFinite(d.delta) || d.delta < 0) {
      throw new RangeError(`min delta for channel ${d.channel} type ${d.type} must be a number >= 0, got ${d.delta}`);
    }
    const size = lppDataSize(d.type);
    const entry = Buffer.alloc(2 + size);
    entry[0] = d.channel;
    entry[1] = d.type;
    if (d.type === LPP_TYPE.GPS) {
      // Distance in metres → LPP_DISTANCE (4 bytes, × 1000, unsigned).
      writeScaled(entry, 2, 4, d.delta, lppMultiplier(LPP_TYPE.DISTANCE), false, d);
    } else {
      // Every watchable type other than GPS is at most 4 bytes (the wider
      // ones are in LPP_TYPES_UNWATCHABLE). A signed type reads back negative
      // once the top bit of its field is set, so it gets one bit less.
      writeScaled(entry, 2, size, d.delta, lppMultiplier(d.type), lppIsSigned(d.type), d);
    }
    parts.push(entry);
  }
  const out = Buffer.concat(parts);
  if (out.length < TELEM_MIN_DELTAS_MIN_BYTES || out.length > TELEM_MIN_DELTAS_MAX_BYTES) {
    throw new RangeError(
      `min deltas encode to ${out.length} bytes; a node accepts ${TELEM_MIN_DELTAS_MIN_BYTES}..${TELEM_MIN_DELTAS_MAX_BYTES}`,
    );
  }
  return out;
}

/** `floor(x)`, except that an `x` within a few ulps of a whole number (double
 *  error from scaling a decimal that is an exact multiple of the step) is
 *  that whole number. */
function truncateScaled(x: number): number {
  const n = Math.round(x);
  return Math.abs(x - n) <= 8 * Number.EPSILON * Math.max(1, Math.abs(x)) ? n : Math.floor(x);
}

function writeScaled(
  buf: Buffer,
  at: number,
  size: number,
  value: number,
  multiplier: number,
  signed: boolean,
  d: TelemetryMinDelta,
): void {
  // Truncate, as LPPData::putFloat does (`uint32_t v = value * multiplier`,
  // LPPDataHelpers.h:142-148). Readings come in the same steps and the node
  // pushes on a strictly greater change (telemHasChanged, simple_repeater/
  // MyMesh.cpp:264), so truncation pushes exactly when a reading moves by
  // more than `value`; rounding up would swallow a one-step change (a SWITCH
  // delta of 0.6 → 1, so 0 → 1 never pushes). A product within a few ulps of
  // a whole number is that number, which only absorbs double error on exact
  // multiples (0.29 × 100 = 28.999999999999996 → 29); anything further below
  // it is a real sub-step threshold and truncates (0.9999995 → 0).
  const scaled = truncateScaled(value * multiplier);
  if (scaled >= 2 ** (size * 8 - (signed ? 1 : 0))) {
    throw new RangeError(`min delta ${value} for channel ${d.channel} type ${d.type} does not fit in ${size} bytes`);
  }
  buf.writeUIntBE(scaled, at, size);
}

/** Decode min deltas back into entries (inverse of
 *  {@link encodeTelemetryMinDeltas}; stops at a truncated entry). */
export function decodeTelemetryMinDeltas(bytes: Buffer): TelemetryMinDelta[] {
  const out: TelemetryMinDelta[] = [];
  let i = 0;
  while (i + 2 < bytes.length) {
    const channel = bytes[i];
    const type = bytes[i + 1];
    const size = lppDataSize(type);
    if (i + 2 + size > bytes.length) break;
    if (type === LPP_TYPE.GPS) {
      out.push({ channel, type, delta: bytes.readUInt32BE(i + 2) / lppMultiplier(LPP_TYPE.DISTANCE) });
    } else {
      const n = Math.min(size, 4);
      out.push({ channel, type, delta: bytes.readUIntBE(i + 2 + size - n, n) / lppMultiplier(type) });
    }
    i += 2 + size;
  }
  return out;
}

/** Options for {@link buildSubscribeReqData}. */
export interface SubscribeReqParams {
  /** u32 the node stamps on every push, so the client can route it. */
  pushTag: number;
  /** Requested lifetime in seconds (0..65535). Repeaters cap it at
   *  {@link TELEM_SUBSCRIBE_MAX_SECS}. */
  timeoutSecs: number;
  /** Values to watch; see {@link encodeTelemetryMinDeltas}. */
  minDeltas: readonly TelemetryMinDelta[];
}

/** CMD_SEND_BINARY_REQ data for REQ_TYPE_SUBSCRIBE:
 *  `[0x08][push_tag u32 LE][timeout_secs u16 LE][0 reserved][min_deltas_len][min_deltas]`. */
export function buildSubscribeReqData(params: SubscribeReqParams): Buffer {
  const { pushTag, timeoutSecs } = params;
  if (!Number.isInteger(pushTag) || pushTag < 0 || pushTag > 0xffffffff) {
    throw new RangeError(`push tag must be a u32, got ${pushTag}`);
  }
  if (!Number.isInteger(timeoutSecs) || timeoutSecs < 0 || timeoutSecs > 0xffff) {
    throw new RangeError(`subscription timeout must be 0..65535 seconds, got ${timeoutSecs}`);
  }
  const deltas = encodeTelemetryMinDeltas(params.minDeltas);
  const out = Buffer.alloc(9 + deltas.length);
  out[0] = REQ_TYPE.SUBSCRIBE;
  out.writeUInt32LE(pushTag, 1);
  out.writeUInt16LE(timeoutSecs, 5);
  out[7] = 0; // reserved (MyMesh.cpp:468)
  out[8] = deltas.length;
  deltas.copy(out, 9);
  return out;
}

/** CMD_SEND_BINARY_REQ data for REQ_TYPE_UNSUBSCRIBE (no parameters,
 *  MyMesh.cpp:494-503). */
export function buildUnsubscribeReqData(): Buffer {
  return Buffer.from([REQ_TYPE.UNSUBSCRIBE]);
}

/** A node's answer to REQ_TYPE_SUBSCRIBE. */
export interface SubscribeResponse {
  /** Seconds the subscription lasts from when the node handled it; 0 = refused. */
  grantedSecs: number;
  /** Name of the flood-scope region pushes are sent under (the request's
   *  region, else the node's default region). Empty when refused. */
  scopeName: string;
}

/** Decode a REQ_TYPE_SUBSCRIBE reply body (the PUSH_BINARY_RESPONSE payload,
 *  tag stripped). The body arrives zero-padded to the cipher block, so the
 *  name ends at the first NUL. Null when shorter than the 4 fixed bytes. */
export function parseSubscribeResponse(body: Buffer): SubscribeResponse | null {
  if (body.length < 4) return null;
  const grantedSecs = body.readUInt16LE(0);
  const rest = body.subarray(4);
  const nul = rest.indexOf(0);
  const scopeName = (nul === -1 ? rest : rest.subarray(0, nul)).toString('utf8');
  return { grantedSecs, scopeName };
}

/** One telemetry push, decoded from the PUSH_BINARY_RESPONSE payload after the
 *  push tag: `[timestamp u32 LE][CayenneLPP]`. */
export interface TelemetryPush {
  /** The node's RTC (unix seconds) when it read the values. */
  timestamp: number;
  /** The CayenneLPP bytes as received (may end in zero padding). */
  payloadHex: string;
  fields: TelemetryField[];
}

/** Decode a telemetry push body (tag stripped). Null when shorter than the
 *  timestamp. */
export function parseTelemetryPush(body: Buffer): TelemetryPush | null {
  if (body.length < 4) return null;
  const lpp = body.subarray(4);
  return { timestamp: body.readUInt32LE(0), payloadHex: lpp.toString('hex'), fields: parseTelemetryLpp(lpp) };
}

/** True for a u32 tag the subscription layer picks: bit 31 set. Request tags
 *  are the companion's RTC seconds (`getCurrentTimeUnique()`, BaseChatMesh.cpp
 *  sendRequest), below 2^31 until 2038, so a push tag with bit 31 set can't be
 *  mistaken for a request reply's tag. */
export function isPushTag(tag: number): boolean {
  return tag >= 0x80000000 && tag <= 0xffffffff;
}
