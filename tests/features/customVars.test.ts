import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  applyCustomVars,
  decodeCustomVars,
  encodeGetCustomVar,
  encodeSetCustomVar,
  setGpsCapability,
} from '../../src/features/customVars';
import type { DeviceCapabilities } from '../../src/model/types';
import { makeFeatureCtx } from '../support/featureCtx';

const hex = (b: Buffer) => b.toString('hex');

describe('customVars encode/decode', () => {
  it('encodeGetCustomVar appends the key, or bare opcode for empty key', () => {
    expect(hex(encodeGetCustomVar())).toBe('28');
    expect(hex(encodeGetCustomVar('gps'))).toBe('28677073');
  });

  it('encodeSetCustomVar formats "key:value" with boolean → 1/0', () => {
    expect(hex(encodeSetCustomVar('gps', true))).toBe('296770733a31');
  });

  it('decodeCustomVars parses comma-separated key:value pairs (firmware format)', () => {
    const frame = Buffer.concat([Buffer.from([0x15]), Buffer.from('gps:1,gps_interval:60', 'utf8')]);
    expect(decodeCustomVars(frame)).toEqual({ gps: '1', gps_interval: '60' });
  });

  it('decodeCustomVars parses a single key:value entry', () => {
    const frame = Buffer.concat([Buffer.from([0x15]), Buffer.from('gps:1', 'utf8')]);
    expect(decodeCustomVars(frame)).toEqual({ gps: '1' });
  });

  it('decodeCustomVars preserves colons in values (only first colon is the separator)', () => {
    const frame = Buffer.concat([Buffer.from([0x15]), Buffer.from('url:http://localhost:8080', 'utf8')]);
    expect(decodeCustomVars(frame)).toEqual({ url: 'http://localhost:8080' });
  });

  it('decodeCustomVars tolerates legacy newline-separated entries', () => {
    const frame = Buffer.concat([Buffer.from([0x15]), Buffer.from('gps:1\ngps_interval:30', 'utf8')]);
    expect(decodeCustomVars(frame)).toEqual({ gps: '1', gps_interval: '30' });
  });

  it('decodeCustomVars returns an empty object for a too-short frame', () => {
    expect(decodeCustomVars(Buffer.from([0x15]))).toEqual({});
  });
});

describe('DeviceCapabilities.gps from RESP_CUSTOM_VARS', () => {
  const reply = (text: string) => Buffer.concat([Buffer.from([0x15]), Buffer.from(text, 'utf8')]);
  const setup = () => {
    const h = makeFeatureCtx();
    const caps: DeviceCapabilities[] = [];
    h.events.on('deviceCapabilities', (c) => caps.push(c));
    return { ...h, caps };
  };

  it('starts undefined', () => {
    const { state } = setup();
    expect(state.getDeviceCapabilities().gps).toBeUndefined();
  });

  it('"gps:1" sets gps: true and emits deviceCapabilities', () => {
    const { ctx, state, caps } = setup();
    applyCustomVars(ctx, reply('gps:1'));
    expect(state.getDeviceCapabilities()).toMatchObject({ gps: true, repeatMode: false, identityKeyIO: false });
    expect(caps).toEqual([{ gps: true, repeatMode: false, identityKeyIO: false }]);
  });

  it('"gps:0" still means the radio can drive GPS', () => {
    const { ctx, state } = setup();
    applyCustomVars(ctx, reply('gps:0'));
    expect(state.getDeviceCapabilities().gps).toBe(true);
    expect(state.getGpsConfig().enabled).toBe(false);
  });

  it('an empty reply sets gps: false', () => {
    const { ctx, state, caps } = setup();
    applyCustomVars(ctx, Buffer.from([0x15]));
    expect(state.getDeviceCapabilities().gps).toBe(false);
    expect(caps).toHaveLength(1);
  });

  it('a reply listing other settings but not gps sets gps: false', () => {
    const { ctx, state } = setup();
    applyCustomVars(ctx, reply('foo:1'));
    expect(state.getDeviceCapabilities().gps).toBe(false);
  });

  it('emits deviceCapabilities only when gps changes', () => {
    const { ctx, caps } = setup();
    applyCustomVars(ctx, reply('gps:1'));
    applyCustomVars(ctx, reply('gps:0'));
    expect(caps).toHaveLength(1);
    applyCustomVars(ctx, Buffer.from([0x15]));
    expect(caps).toHaveLength(2);
    expect(caps[1]?.gps).toBe(false);
  });

  it('setGpsCapability(undefined) removes the key and emits once', () => {
    const { ctx, state, caps } = setup();
    setGpsCapability(ctx, undefined);
    expect(caps).toEqual([]);
    setGpsCapability(ctx, true);
    setGpsCapability(ctx, undefined);
    expect('gps' in state.getDeviceCapabilities()).toBe(false);
    expect(caps).toHaveLength(2);
  });
});
