// Internal: the firmware's own `LPPData` field helpers
// (src/helpers/sensors/LPPDataHelpers.h). These are NOT the CayenneLPP library
// sizes the telemetry decoder uses — notably RELATIVE_HUMIDITY is 2 bytes ×10
// here (1 byte ×2 in CayenneLPP) and CURRENT is unsigned. The firmware uses
// these wherever it packs or compares a single value outside a telemetry
// buffer: the avg/min/max series reply and telemetry-subscription min deltas.
// Not re-exported from the Protocol barrel.

/** `LPPData::getDataSize`. Unknown types are 1 byte (firmware fallback). */
export function lppDataSize(type: number): number {
  switch (type) {
    case 136:
      return 9; // GPS
    case 240:
      return 8; // POLYLINE
    case 134:
    case 113:
      return 6; // GYROMETER, ACCELEROMETER
    case 100:
    case 118:
    case 130:
    case 131:
    case 133:
      return 4; // GENERIC, FREQ, DIST, ENERGY, UNIXTIME
    case 135:
      return 3; // COLOUR
    case 2:
    case 3:
    case 101:
    case 103:
    case 125:
    case 115:
    case 104:
    case 121:
    case 116:
    case 117:
    case 132:
    case 128:
      return 2;
    default:
      return 1;
  }
}

/** `LPPData::getMultiplier`. */
export function lppMultiplier(type: number): number {
  switch (type) {
    case 117:
    case 130:
    case 131:
      return 1000; // CURRENT, DISTANCE, ENERGY
    case 116:
    case 2:
    case 3:
      return 100; // VOLTAGE, ANALOG_IN/OUT
    case 103:
    case 115:
    case 104:
      return 10; // TEMPERATURE, BAROMETRIC, HUMIDITY
    default:
      return 1;
  }
}

/** `LPPData::isSigned`: ALTITUDE, TEMPERATURE, GYROMETER, ANALOG_IN/OUT, GPS, ACCELEROMETER. */
export function lppIsSigned(type: number): boolean {
  return type === 121 || type === 103 || type === 134 || type === 2 || type === 3 || type === 136 || type === 113;
}

/** `LPPData::getFloat`: big-endian integer / multiplier, two's-complement when
 *  signed. Number math (not bitwise) so signedness is correct for multi-byte sizes. */
export function lppGetFloat(buf: Buffer, size: number, multiplier: number, signed: boolean): number {
  let value = 0;
  for (let i = 0; i < size; i += 1) value = value * 256 + buf[i];
  if (signed) {
    const boundary = 2 ** (size * 8);
    if (value >= boundary / 2) value -= boundary;
  }
  return value / multiplier;
}
