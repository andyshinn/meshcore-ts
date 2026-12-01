import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  encodeSetAdvertLatLon,
  encodeSetAdvertName,
  encodeSetOtherParams,
  truncateAdvertName,
} from '../../src/features/advert';

const hex = (b: Buffer) => b.toString('hex');

describe('advert encode', () => {
  it('encodeSetAdvertName appends the UTF-8 name', () => {
    expect(hex(encodeSetAdvertName('Hand'))).toBe('0848616e64');
  });

  it('encodeSetAdvertName cuts the name to the 31 bytes firmware keeps', () => {
    const out = encodeSetAdvertName('Summit Relay Station North Ridge 7'); // 34 bytes
    expect(out.length).toBe(1 + 31);
    expect(out.subarray(1).toString('utf8')).toBe('Summit Relay Station North Ridg');
  });

  it('encodeSetAdvertName never splits a multi-byte character', () => {
    // 29 ASCII bytes + '€' (3 bytes) = 32: the euro sign would straddle byte 31.
    const out = encodeSetAdvertName(`${'a'.repeat(29)}€`);
    expect(hex(out.subarray(1))).toBe(Buffer.from('a'.repeat(29)).toString('hex'));
  });

  it('truncateAdvertName keeps names within 31 bytes and cuts longer ones on a character boundary', () => {
    expect(truncateAdvertName('Hand')).toBe('Hand');
    expect(truncateAdvertName('a'.repeat(31))).toBe('a'.repeat(31));
    expect(truncateAdvertName('a'.repeat(32))).toBe('a'.repeat(31));
    expect(truncateAdvertName(`${'a'.repeat(28)}€x`)).toBe(`${'a'.repeat(28)}€`); // exactly 31 bytes
    expect(truncateAdvertName(`${'a'.repeat(29)}€`)).toBe('a'.repeat(29));
    expect(truncateAdvertName(`${'a'.repeat(28)}🙂`)).toBe('a'.repeat(28)); // 4-byte character
  });

  it('encodeSetAdvertLatLon writes signed micro-degrees (9-byte form)', () => {
    const out = encodeSetAdvertLatLon(37.5, -122.25);
    expect(out.length).toBe(9);
    expect(out[0]).toBe(0x0e);
    expect(out.readInt32LE(1)).toBe(37_500_000);
    expect(out.readInt32LE(5)).toBe(-122_250_000);
  });

  it('encodeSetAdvertLatLon appends a signed altitude when given (13-byte form)', () => {
    const out = encodeSetAdvertLatLon(37.5, -122.25, -55);
    expect(out.length).toBe(13);
    expect(out.readInt32LE(9)).toBe(-55);
  });

  it('encodeSetOtherParams packs telemetry env<<4 | loc<<2 | base', () => {
    const out = encodeSetOtherParams({
      telemetryBase: 1,
      telemetryLoc: 2,
      telemetryEnv: 0,
      advertLocationPolicy: 1,
      multiAcks: 2,
      manualAddContacts: 0,
    });
    // [0x26][manual_add_contacts 0][(0<<4)|(2<<2)|1 = 0x09][0x01][0x02]
    expect(hex(out)).toBe('2600090102');
  });

  it('encodeSetOtherParams puts manualAddContacts in byte 1, which the firmware does not reserve', () => {
    const out = encodeSetOtherParams({
      telemetryBase: 1,
      telemetryLoc: 2,
      telemetryEnv: 0,
      advertLocationPolicy: 1,
      multiAcks: 2,
      manualAddContacts: 1,
    });
    // `MyMesh::handleCmdFrame` assigns `_prefs.manual_add_contacts = cmd_frame[1]` as the first
    // statement of the CMD_SET_OTHER_PARAMS branch, before every length guard — so byte 1
    // overwrites the radio's auto-add pref on every telemetry/share-position save. Sending a
    // hardcoded 0 here silently flips a "selected" radio back to "auto-add everything".
    expect(out[1]).toBe(1);
    expect(hex(out)).toBe('2601090102');
  });

  it('encodeSetOtherParams masks manualAddContacts down to one byte', () => {
    const out = encodeSetOtherParams({
      telemetryBase: 1,
      telemetryLoc: 2,
      telemetryEnv: 0,
      advertLocationPolicy: 1,
      multiAcks: 2,
      manualAddContacts: 0x1ff,
    });
    expect(out.length).toBe(5);
    expect(out[1]).toBe(0xff);
    expect(hex(out)).toBe('26ff090102');
  });
});
