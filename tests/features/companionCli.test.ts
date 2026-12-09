import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import * as cli from '../../src/features/companionCli';
import { CompanionCliError, ProtocolError } from '../../src/model/errors';
import { DEFAULT_DEVICE_INFO } from '../../src/model/types';
import { CMD, ERR_CODE, RESP } from '../../src/protocol/codes';
import { makeFeatureCtx } from '../support/featureCtx';

/** A ctx whose radio answers each CLI command from `replies` (a function or a
 *  table; a missing key answers "Unknown command"). Records the commands. */
function cliCtx(replies: Record<string, string> | ((cmd: string) => string | Error), verCode = 14) {
  const h = makeFeatureCtx();
  h.state.setDeviceInfo({ ...DEFAULT_DEVICE_INFO, firmwareVerCode: verCode });
  const commands: string[] = [];
  h.ctx.requestOrError = async (frame, expect) => {
    if (frame[0] !== CMD.RUN_CLI_COMMAND || expect !== RESP.CLI_REPLY) throw new Error('unexpected request');
    const cmd = frame.subarray(1).toString('utf8');
    commands.push(cmd);
    const r = typeof replies === 'function' ? replies(cmd) : (replies[cmd] ?? 'Unknown command');
    if (r instanceof Error) throw r;
    return Buffer.concat([Buffer.from([RESP.CLI_REPLY]), Buffer.from(r, 'utf8')]);
  };
  return { ...h, commands };
}

describe('companionCli: runCompanionCli', () => {
  it('encodes [0x42][command] and decodes [0x1d][reply]', async () => {
    expect([...cli.encodeRunCliCommand('ver')]).toEqual([0x42, 0x76, 0x65, 0x72]);
    expect(cli.decodeCliReply(Buffer.from([0x1d, 0x4f, 0x4b]))).toBe('OK');
    const { ctx, commands } = cliCtx({ ver: 'v1.19.0 (Build: 3 Dec 2026)' });
    await expect(cli.runCompanionCli(ctx, 'ver')).resolves.toBe('v1.19.0 (Build: 3 Dec 2026)');
    expect(commands).toEqual(['ver']);
  });

  it('returns error replies as text; runCliChecked turns them into CompanionCliError', async () => {
    const { ctx } = cliCtx({ 'set tz.offset 20': 'Error, must be from -12 to +14' });
    await expect(cli.runCompanionCli(ctx, 'get nothing')).resolves.toBe('Unknown command');
    const err = await cli.runCliChecked(ctx, 'get nothing').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CompanionCliError);
    expect(err).toMatchObject({ command: 'get nothing', reply: 'Unknown command', unknownCommand: true });
    await expect(cli.runCliChecked(ctx, 'set tz.offset 20')).rejects.toMatchObject({
      reply: 'Error, must be from -12 to +14',
      unknownCommand: false,
    });
  });

  it('refuses bad commands before writing', async () => {
    const { ctx, commands } = cliCtx({});
    await expect(cli.runCompanionCli(ctx, 'set name a\u0007')).rejects.toThrow(/control character U\+0007/);
    await expect(cli.runCompanionCli(ctx, '')).rejects.toThrow(/empty/);
    await expect(cli.runCompanionCli(ctx, 'x'.repeat(176))).rejects.toThrow(/176 bytes, max 175/);
    await expect(cli.runCompanionCli(ctx, 'reboot')).rejects.toThrow(/never answers/);
    await expect(cli.runCompanionCli(ctx, ' poweroff ')).rejects.toThrow(/never answers/);
    expect(commands).toEqual([]);
  });

  it('rejects ProtocolError UNSUPPORTED_CMD on firmware before 1.18, without writing', async () => {
    const { ctx, commands } = cliCtx({}, 13);
    const err = await cli.runCompanionCli(ctx, 'ver').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProtocolError);
    expect(err).toMatchObject({ errorCode: ERR_CODE.UNSUPPORTED_CMD, message: /firmware 1\.18 or later.*ver code 13/ });
    expect(commands).toEqual([]);
  });

  it('maps a RESP_ERR UNSUPPORTED_CMD answer (ver code unknown) to the same error', async () => {
    const { ctx } = cliCtx(() => new ProtocolError(ERR_CODE.UNSUPPORTED_CMD), 0);
    await expect(cli.runCompanionCli(ctx, 'ver')).rejects.toMatchObject({
      errorCode: ERR_CODE.UNSUPPORTED_CMD,
      message: /firmware 1\.18 or later/,
    });
  });
});

describe('companionCli: tz.offset', () => {
  it('parses 1.19 float and 1.18 int replies', async () => {
    for (const [reply, value] of [
      ['> 5.5', 5.5],
      ['> 5.75', 5.75],
      ['> -3.5', -3.5],
      ['> 0.0', 0],
      ['> 2', 2],
    ] as const) {
      await expect(cli.getTzOffset(cliCtx({ 'get tz.offset': reply }).ctx)).resolves.toBe(value);
    }
    await expect(cli.getTzOffset(cliCtx({ 'get tz.offset': '> x' }).ctx)).rejects.toThrow(/unexpected reply/);
  });

  it('sets a whole hour without reading back, and checks a fraction', async () => {
    const whole = cliCtx({ 'set tz.offset -5': 'OK' });
    await cli.setTzOffset(whole.ctx, -5);
    expect(whole.commands).toEqual(['set tz.offset -5']);

    const fw119 = cliCtx({ 'set tz.offset 5.75': 'OK', 'get tz.offset': '> 5.75' });
    await cli.setTzOffset(fw119.ctx, 5.75);
    expect(fw119.commands).toEqual(['set tz.offset 5.75', 'get tz.offset']);

    // 1.18 truncates to int8 and still answers OK.
    const fw118 = cliCtx({ 'set tz.offset 5.5': 'OK', 'get tz.offset': '> 5' });
    await expect(cli.setTzOffset(fw118.ctx, 5.5)).rejects.toThrow(/stored 5.*whole hours only/);
  });

  it('refuses an out-of-range offset before writing', async () => {
    const { ctx, commands } = cliCtx({});
    await expect(cli.setTzOffset(ctx, 14.5)).rejects.toBeInstanceOf(RangeError);
    await expect(cli.setTzOffset(ctx, Number.NaN)).rejects.toBeInstanceOf(RangeError);
    expect(commands).toEqual([]);
  });
});

describe('companionCli: ble.name', () => {
  it('gets, sets and resets', async () => {
    const { ctx, commands } = cliCtx({
      'get ble.name': '> MeshCore-Base',
      'set ble.name Field Unit': '> BLE name is now Field Unit (reboot to apply)',
      'set ble.name': '> BLE name reset to MeshCore-Base (reboot to apply)',
    });
    await expect(cli.getBleName(ctx)).resolves.toBe('MeshCore-Base');
    await expect(cli.setBleName(ctx, 'Field Unit')).resolves.toEqual({ name: 'Field Unit', rebootRequired: true });
    await expect(cli.setBleName(ctx, null)).resolves.toEqual({ name: 'MeshCore-Base', rebootRequired: true });
    await expect(cli.setBleName(ctx, '')).resolves.toMatchObject({ name: 'MeshCore-Base' });
    expect(commands).toEqual(['get ble.name', 'set ble.name Field Unit', 'set ble.name', 'set ble.name']);
  });

  it('refuses bad chars and over-31-byte names before writing', async () => {
    const { ctx, commands } = cliCtx({});
    await expect(cli.setBleName(ctx, 'a:b')).rejects.toBeInstanceOf(RangeError);
    await expect(cli.setBleName(ctx, 'é'.repeat(16))).rejects.toThrow(/32 bytes, max 31/);
    expect(commands).toEqual([]);
  });

  it('surfaces "Unknown command" from 1.18', async () => {
    await expect(cli.getBleName(cliCtx({}).ctx)).rejects.toMatchObject({ unknownCommand: true });
  });
});

describe('companionCli: adc.multiplier and buzzer', () => {
  it('adc.multiplier: parses, sets, and surfaces "Error: unsupported"', async () => {
    const ok = cliCtx({ 'get adc.multiplier': '> 1.850', 'set adc.multiplier 1.85': 'OK - multiplier set to 1.850' });
    await expect(cli.getAdcMultiplier(ok.ctx)).resolves.toBe(1.85);
    await cli.setAdcMultiplier(ok.ctx, 1.85);
    const unsupported = cliCtx({ 'get adc.multiplier': 'Error: unsupported', 'set adc.multiplier 0': 'Error: unsupported' });
    await expect(cli.getAdcMultiplier(unsupported.ctx)).rejects.toMatchObject({ reply: 'Error: unsupported' });
    await expect(cli.setAdcMultiplier(unsupported.ctx, 0)).rejects.toBeInstanceOf(CompanionCliError);
    await expect(cli.setAdcMultiplier(ok.ctx, 10.5)).rejects.toBeInstanceOf(RangeError);
  });

  it('buzzer: on/off, and Unknown command on a board without one', async () => {
    const { ctx, commands } = cliCtx({ 'get buzzer': '> off', 'set buzzer on': 'OK' });
    await expect(cli.getBuzzer(ctx)).resolves.toBe(false);
    await cli.setBuzzer(ctx, true);
    expect(commands).toEqual(['get buzzer', 'set buzzer on']);
    await expect(cli.getBuzzer(cliCtx({}).ctx)).rejects.toMatchObject({ unknownCommand: true });
  });
});

describe('companionCli: gps', () => {
  it('parses gps status replies', () => {
    expect(cli.parseGpsStatus('> off, continuous')).toEqual({ enabled: false, periodSec: 0 });
    expect(cli.parseGpsStatus('> off, periodic (300s)')).toEqual({ enabled: false, periodSec: 300 });
    expect(cli.parseGpsStatus('> on, active, no fix, continuous')).toEqual({
      enabled: true,
      activity: 'active',
      periodSec: 0,
    });
    expect(cli.parseGpsStatus('> on, waiting, 7 sats 12m ago, periodic (900s)')).toEqual({
      enabled: true,
      activity: 'waiting',
      satellites: 7,
      lastFixAgeSec: 720,
      periodSec: 900,
    });
    expect(cli.parseGpsStatus('> on, off(hw), no fix, continuous')).toMatchObject({ activity: 'off(hw)' });
    expect(cli.parseGpsStatus('garbage')).toBeUndefined();
  });

  it('parses gps fix replies', () => {
    expect(cli.parseGpsFix('> No fix')).toEqual({ current: false });
    expect(cli.parseGpsFix('> No fix, acq 45s')).toEqual({ current: false, acquiringSec: 45 });
    expect(cli.parseGpsFix('> Fix (9 sat): 47.610000, -122.330000')).toEqual({
      current: true,
      latitude: 47.61,
      longitude: -122.33,
      satellites: 9,
    });
    expect(cli.parseGpsFix('> Fix 3h ago (5 sat), acq 2m: -33.860000, 151.210000')).toEqual({
      current: false,
      latitude: -33.86,
      longitude: 151.21,
      satellites: 5,
      ageSec: 10_800,
      acquiringSec: 120,
    });
    expect(cli.parseGpsFix('> Fix 10s ago (4 sat): 1.000000, 2.000000')).toMatchObject({ ageSec: 10, current: false });
  });

  it('parses fix_stats', () => {
    expect(cli.parseGpsFixStats('> ttf:-/- ok:0 miss:2')).toEqual({ consecutiveFixes: 0, consecutiveMisses: 2 });
    expect(cli.parseGpsFixStats('> ttf:40s/3m ok:4 miss:0')).toEqual({
      lastTtffSec: 40,
      maxTtffSec: 180,
      consecutiveFixes: 4,
      consecutiveMisses: 0,
    });
  });

  it('period, firstfix, once, sync and diag send the firmware commands', async () => {
    const { ctx, commands } = cliCtx({
      'gps period': '> 0 (continuous)',
      'gps period 600': 'OK',
      'gps firstfix': '> 120',
      'gps firstfix 0': 'OK',
      'gps once -s': 'OK - turning on and acquiring',
      'gps sync': 'OK',
      'gps diag': '> req:1 nmea:42',
      'gps on': 'OK',
    });
    await expect(cli.getGpsPeriod(ctx)).resolves.toBe(0);
    await cli.setGpsPeriod(ctx, 600);
    await expect(cli.getGpsFirstFixTimeout(ctx)).resolves.toBe(120);
    await cli.setGpsFirstFixTimeout(ctx, 0);
    await expect(cli.gpsOnce(ctx, { syncClock: true })).resolves.toBe('turning on and acquiring');
    await cli.gpsSync(ctx);
    await expect(cli.getGpsDiag(ctx)).resolves.toBe('req:1 nmea:42');
    await cli.setGpsEnabled(ctx, true);
    expect(commands).toEqual([
      'gps period',
      'gps period 600',
      'gps firstfix',
      'gps firstfix 0',
      'gps once -s',
      'gps sync',
      'gps diag',
      'gps on',
    ]);
    await expect(cli.setGpsFirstFixTimeout(ctx, 86_401)).rejects.toBeInstanceOf(RangeError);
    await expect(cli.setGpsPeriod(ctx, 1.5)).rejects.toBeInstanceOf(RangeError);
  });

  it('surfaces "Error, gps provider not found"', async () => {
    const { ctx } = cliCtx({ gps: 'Error, gps provider not found' });
    await expect(cli.getGpsStatus(ctx)).rejects.toMatchObject({ reply: 'Error, gps provider not found' });
  });
});
