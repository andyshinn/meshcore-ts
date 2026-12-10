import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import * as cli from '../../src/features/companionCli';
import { Errors, Features, MeshCoreSession } from '../../src/index';
import { CMD, RESP } from '../../src/protocol/codes';
import { makeFeatureCtx } from '../support/featureCtx';

// The typed companion CLI helpers over runCli. Reply strings are the
// firmware's (upstream companion-v1.19.0 examples/companion_radio/MyMesh.cpp
// handleCommand, src/helpers/CommonGpsPrefs.cpp).

/** A ctx whose radio answers each CLI command from `replies` (a missing key
 *  answers "Unknown command"), reflecting the session's `XX|` tag as the
 *  firmware does. Records the commands without the tag. */
function cliCtx(replies: Record<string, string>) {
  const h = makeFeatureCtx();
  h.ctx.rt.link.firmwareVerCode = 14;
  const commands: string[] = [];
  h.ctx.requestOrError = async (frame, expect, opts) => {
    if (frame[0] !== CMD.RUN_CLI_COMMAND || expect !== RESP.CLI_REPLY) throw new Error('unexpected request');
    const sent = frame.subarray(1).toString('utf8');
    if (sent[2] !== '|') throw new Error(`untagged CLI command ${JSON.stringify(sent)}`);
    const cmd = sent.slice(3);
    commands.push(cmd);
    const reply = Buffer.concat([
      Buffer.from([RESP.CLI_REPLY]),
      Buffer.from(sent.slice(0, 3) + (replies[cmd] ?? 'Unknown command'), 'utf8'),
    ]);
    if (opts?.match && !opts.match(reply)) throw new Error('reply did not match its own request');
    return reply;
  };
  return { ...h, commands };
}

/** How 1.19 answers the 1.18/1.19 probe with no BLE name set. */
const BLE_NAME_119 = { 'get ble.name': '> MeshCore-node' };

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

    const fw119 = cliCtx({ ...BLE_NAME_119, 'set tz.offset 5.75': 'OK', 'get tz.offset': '> 5.75' });
    await cli.setTzOffset(fw119.ctx, 5.75);
    expect(fw119.commands).toEqual(['get ble.name', 'set tz.offset 5.75', 'get tz.offset']);
    expect(fw119.state.getDeviceCapabilities().companionCli).toBe('1.19');

    // 1.19 prints anything but an odd quarter hour to one decimal.
    const eighth = cliCtx({ ...BLE_NAME_119, 'set tz.offset 5.125': 'OK', 'get tz.offset': '> 5.1' });
    await cli.setTzOffset(eighth.ctx, 5.125);
    const neg = cliCtx({ ...BLE_NAME_119, 'set tz.offset -0.3': 'OK', 'get tz.offset': '> -0.3' });
    await cli.setTzOffset(neg.ctx, -0.3);
  });

  it('refuses a fraction on 1.18 without writing it', async () => {
    // 1.18 does not know `get ble.name`, and would truncate 5.5 to int8 5.
    const fw118 = cliCtx({ 'set tz.offset 5.5': 'OK', 'set tz.offset 5': 'OK' });
    const err = await cli.setTzOffset(fw118.ctx, 5.5).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.CompanionCliError);
    expect((err as Error).message).toMatch(/whole hours only.*not sent/);
    expect((err as Errors.CompanionCliError).unknownCommand).toBe(false);
    expect(fw118.state.getDeviceCapabilities().companionCli).toBe('1.18');
    // One probe per connection; a whole hour needs none.
    await expect(cli.setTzOffset(fw118.ctx, 0.25)).rejects.toThrow(/not sent/);
    await cli.setTzOffset(fw118.ctx, 5);
    expect(fw118.commands).toEqual(['get ble.name', 'set tz.offset 5']);
  });

  it('falls back to the read-back when the probe cannot tell', async () => {
    // A reply that is neither "Unknown command" nor "> name": no capability.
    const fw118 = cliCtx({ 'get ble.name': '', 'set tz.offset 5.5': 'OK', 'get tz.offset': '> 5' });
    await expect(cli.setTzOffset(fw118.ctx, 5.5)).rejects.toThrow(/stored 5.*whole hours only/);
    expect(fw118.commands).toEqual(['get ble.name', 'set tz.offset 5.5', 'get tz.offset']);
    expect(fw118.state.getDeviceCapabilities().companionCli).toBeUndefined();
    // An eighth-hour offset 1.18 truncates is caught by the "%d" format too;
    // the failed probe is forgotten, so this call asks again.
    const fw118eighth = cliCtx({ 'get ble.name': '', 'set tz.offset 0.125': 'OK', 'get tz.offset': '> 0' });
    await expect(cli.setTzOffset(fw118eighth.ctx, 0.125)).rejects.toThrow(/whole hours only/);
    await expect(cli.setTzOffset(fw118eighth.ctx, 0.125)).rejects.toThrow(/whole hours only/);
    expect(fw118eighth.commands.filter((c) => c === 'get ble.name')).toHaveLength(2);
  });

  it('does not probe below ver code 14 or before DEVICE_INFO', async () => {
    const h = cliCtx({ 'set tz.offset 5.5': 'OK', 'get tz.offset': '> 5.5' });
    h.ctx.rt.link.firmwareVerCode = 0;
    await expect(cli.probeCompanionCli(h.ctx)).resolves.toBeUndefined();
    await cli.setTzOffset(h.ctx, 5.5);
    expect(h.commands).toEqual(['set tz.offset 5.5', 'get tz.offset']);
  });

  it('asks again when a probe already in flight fails', async () => {
    // 1.18; the first `get ble.name` (the handshake's) gets no reply.
    const h = cliCtx({ 'set tz.offset 5': 'OK' });
    const answer = h.ctx.requestOrError;
    let lost = 1;
    h.ctx.requestOrError = async (frame, expect, opts) => {
      if (lost > 0 && frame.subarray(4).toString('utf8') === 'get ble.name') {
        lost -= 1;
        h.commands.push('get ble.name');
        throw new Errors.ProtocolTimeoutError(RESP.CLI_REPLY);
      }
      return answer(frame, expect, opts);
    };
    const handshakeProbe = cli.probeCompanionCli(h.ctx);
    await expect(cli.setTzOffset(h.ctx, 5.5)).rejects.toThrow(/not sent/);
    await expect(handshakeProbe).resolves.toBeUndefined();
    expect(h.commands).toEqual(['get ble.name', 'get ble.name']);
  });

  it('does not write once the link it was called on has dropped', async () => {
    const h = cliCtx({ ...BLE_NAME_119, 'set tz.offset 5.5': 'OK', 'get tz.offset': '> 5.5' });
    // Dropped while the probe's reply is on its way.
    const answer = h.ctx.requestOrError;
    let deliver!: () => void;
    const held = new Promise<void>((r) => {
      deliver = r;
    });
    h.ctx.requestOrError = async (frame, expect, opts) => {
      const reply = await answer(frame, expect, opts);
      await held;
      return reply;
    };
    const probing = cli.setTzOffset(h.ctx, 5.5);
    await vi.waitFor(() => expect(h.commands).toEqual(['get ble.name']));
    h.ctx.rt.link.generation += 1; // as the session's teardown does
    h.ctx.rt.link.companionCliProbe = null;
    deliver();
    await expect(probing).rejects.toThrow(/link dropped before tz.offset was written/);
    expect(h.commands).toEqual(['get ble.name']);
    // Queued behind another call, likewise.
    const first = cli.setTzOffset(h.ctx, 5);
    const second = cli.setTzOffset(h.ctx, 4);
    h.ctx.rt.link.generation += 1;
    await expect(first).rejects.toThrow(/link dropped/);
    await expect(second).rejects.toThrow(/link dropped/);
    expect(h.commands).toEqual(['get ble.name']);
  });

  it('sets nothing when the link dropped while the probe was in flight', async () => {
    const h = cliCtx({});
    const probe = cli.probeCompanionCli(h.ctx);
    expect(cli.probeCompanionCli(h.ctx)).toBe(probe); // shared while in flight
    h.ctx.rt.link.companionCliProbe = null; // as the session's teardown does
    await expect(probe).resolves.toBeUndefined();
    expect(h.state.getDeviceCapabilities().companionCli).toBeUndefined();
  });

  it('refuses an out-of-range offset before writing', async () => {
    const { ctx, commands } = cliCtx({});
    await expect(cli.setTzOffset(ctx, 14.5)).rejects.toBeInstanceOf(RangeError);
    await expect(cli.setTzOffset(ctx, Number.NaN)).rejects.toBeInstanceOf(RangeError);
    expect(commands).toEqual([]);
  });
});

describe('companionCli: tz.offset read-back (float32, printed precision)', () => {
  /** A 1.19 radio holding tz_offset as float32, answering `set` / `get` like
   *  MyMesh.cpp:2258-2270, each reply after `delayMs` (so calls can overlap). */
  function fw119Tz(delayMs = 0) {
    const h = makeFeatureCtx();
    h.ctx.rt.link.firmwareVerCode = 14;
    let tz = 0;
    const commands: string[] = [];
    h.ctx.requestOrError = async (frame) => {
      const sent = frame.subarray(1).toString('utf8');
      const cmd = sent.slice(3);
      commands.push(cmd);
      let reply = 'Unknown command';
      if (cmd === 'get ble.name') {
        reply = BLE_NAME_119['get ble.name'];
      } else if (cmd.startsWith('set tz.offset ')) {
        tz = Math.fround(Number(cmd.slice(14)));
        reply = 'OK';
      } else if (cmd === 'get tz.offset') {
        reply = `> ${cli.formatTzOffset119(tz)}`;
      }
      await new Promise((r) => setTimeout(r, delayMs));
      return Buffer.concat([Buffer.from([RESP.CLI_REPLY]), Buffer.from(sent.slice(0, 3) + reply, 'utf8')]);
    };
    return { ctx: h.ctx, commands };
  }

  it('prints like the firmware: %.2f for odd quarter hours, else %.1f, of the float32', () => {
    expect(cli.formatTzOffset119(5.75)).toBe('5.75');
    expect(cli.formatTzOffset119(-5.75)).toBe('-5.75');
    expect(cli.formatTzOffset119(5.5)).toBe('5.5');
    expect(cli.formatTzOffset119(5.125)).toBe('5.1');
    expect(cli.formatTzOffset119(5.14999999)).toBe('5.2'); // float32 5.150000095…
    expect(cli.formatTzOffset119(0.05)).toBe('0.1'); // float32 0.0500000007…
  });

  // Regression: the read-back was compared with the JS double to ±0.05, so a
  // value whose float32 prints the other way (5.14999999 → "5.2") rejected
  // as "keeps whole hours only" although the radio stored it.
  it('accepts a value whose float32 prints rounded the other way', async () => {
    const { ctx } = fw119Tz();
    await expect(cli.setTzOffset(ctx, 5.14999999)).resolves.toBeUndefined();
  });

  // Regression: two overlapping writes (5.5, 5.75) let the second land before
  // the first one's read-back, which then reported "whole hours only".
  it('runs overlapping writes one at a time, each with its own read-back', async () => {
    const { ctx, commands } = fw119Tz(5);
    await expect(Promise.all([cli.setTzOffset(ctx, 5.5), cli.setTzOffset(ctx, 5.75)])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(commands).toEqual(['get ble.name', 'set tz.offset 5.5', 'get tz.offset', 'set tz.offset 5.75', 'get tz.offset']);
  });

  it('keeps going after a failed write', async () => {
    const { ctx } = cliCtx({
      ...BLE_NAME_119,
      'set tz.offset 5.5': 'Error, must be from -12 to +14',
      'set tz.offset 1': 'OK',
    });
    const first = cli.setTzOffset(ctx, 5.5);
    const second = cli.setTzOffset(ctx, 1);
    await expect(first).rejects.toBeInstanceOf(Errors.CompanionCliError);
    await expect(second).resolves.toBeUndefined();
  });

  it('reports a read-back changed by another writer, not "whole hours"', async () => {
    const { ctx } = cliCtx({ ...BLE_NAME_119, 'set tz.offset 5.5': 'OK', 'get tz.offset': '> 3.0' });
    const err = await cli.setTzOffset(ctx, 5.5).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.CompanionCliError);
    expect((err as Error).message).toMatch(/reads back 3.0, expected 5.5: another write/);
    expect((err as Error).message).not.toMatch(/whole hours/);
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
    // A reset echoes whatever node name the radio holds, newline included.
    const odd = cliCtx({ 'set ble.name': '> BLE name reset to MeshCore-A\nB (reboot to apply)' });
    await expect(cli.setBleName(odd.ctx, null)).resolves.toEqual({ name: 'MeshCore-A\nB', rebootRequired: true });
    expect(commands).toEqual(['get ble.name', 'set ble.name Field Unit', 'set ble.name', 'set ble.name']);
  });

  it('refuses bad chars and over-31-byte names before writing', async () => {
    const { ctx, commands } = cliCtx({});
    await expect(cli.setBleName(ctx, 'a:b')).rejects.toBeInstanceOf(RangeError);
    await expect(cli.setBleName(ctx, 'é'.repeat(16))).rejects.toThrow(/32 UTF-8 bytes, max 31/);
    // The firmware would store a newline or tab; refused here.
    await expect(cli.setBleName(ctx, 'A\nB')).rejects.toThrow(/control character/);
    await expect(cli.setBleName(ctx, 'A\tB')).rejects.toThrow(/control character/);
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
    await expect(cli.setAdcMultiplier(unsupported.ctx, 0)).rejects.toBeInstanceOf(Errors.CompanionCliError);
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

  it('gps on / off update the GpsConfig mirror, emitting gpsConfig on a change', async () => {
    const { ctx, state, events } = cliCtx({ 'gps on': 'OK', 'gps off': 'OK' });
    const emitted: unknown[] = [];
    events.on('gpsConfig', (cfg) => emitted.push(cfg));
    await cli.setGpsEnabled(ctx, true);
    expect(state.getGpsConfig()).toEqual({ enabled: true, intervalSec: 300 });
    await cli.setGpsEnabled(ctx, true);
    await cli.setGpsEnabled(ctx, false);
    expect(state.getGpsConfig()).toEqual({ enabled: false, intervalSec: 300 });
    expect(emitted).toEqual([
      { enabled: true, intervalSec: 300 },
      { enabled: false, intervalSec: 300 },
    ]);
  });

  it('gps period turns the GpsConfig mirror on, as the firmware does', async () => {
    const { ctx, state, events } = cliCtx({ 'gps period 600': 'OK', 'gps period 0': 'OK' });
    state.setGpsConfig({ enabled: false, intervalSec: 120 });
    const emitted: unknown[] = [];
    events.on('gpsConfig', (cfg) => emitted.push(cfg));
    await cli.setGpsPeriod(ctx, 600);
    // The period is its own pref, not gps_interval: intervalSec stays.
    expect(state.getGpsConfig()).toEqual({ enabled: true, intervalSec: 120 });
    await cli.setGpsPeriod(ctx, 0);
    expect(emitted).toEqual([{ enabled: true, intervalSec: 120 }]);
  });

  it('a reply landing after the link dropped resolves but leaves GpsConfig alone', async () => {
    const { ctx, state, events } = cliCtx({ 'gps on': 'OK', 'gps period 600': 'OK' });
    const emitted: unknown[] = [];
    events.on('gpsConfig', (cfg) => emitted.push(cfg));
    // Up when the call writes, gone by the time the reply is folded.
    const dropsAfterWrite = () => {
      let checks = 0;
      return () => ++checks === 1;
    };
    await cli.setGpsEnabled(ctx, true, { live: dropsAfterWrite() });
    await cli.setGpsPeriod(ctx, 600, { live: dropsAfterWrite() });
    expect(state.getGpsConfig()).toEqual({ enabled: false, intervalSec: 300 });
    expect(emitted).toEqual([]);
  });

  it('a call whose connection is gone before it writes rejects without sending', async () => {
    const { ctx, state, commands } = cliCtx({ 'gps on': 'OK' });
    await expect(cli.setGpsEnabled(ctx, true, { live: () => false })).rejects.toThrow(
      'the connection closed before the command was sent',
    );
    expect(commands).toEqual([]);
    expect(state.getGpsConfig().enabled).toBe(false);
  });

  it('GPS setters run one at a time, folding in order', async () => {
    const { ctx, state, commands } = cliCtx({ 'gps on': 'OK', 'gps off': 'OK', 'gps period 60': 'OK' });
    await Promise.all([cli.setGpsEnabled(ctx, true), cli.setGpsEnabled(ctx, false), cli.setGpsPeriod(ctx, 60)]);
    expect(commands).toEqual(['gps on', 'gps off', 'gps period 60']);
    expect(state.getGpsConfig().enabled).toBe(true);
  });

  it('a refused gps on / period leaves the GpsConfig mirror alone', async () => {
    const { ctx, state, events } = cliCtx({
      'gps on': 'Error, gps toggle not found',
      'gps period 600': 'Error, gps provider not found',
    });
    const emitted: unknown[] = [];
    events.on('gpsConfig', (cfg) => emitted.push(cfg));
    await expect(cli.setGpsEnabled(ctx, true)).rejects.toBeInstanceOf(Errors.CompanionCliError);
    await expect(cli.setGpsPeriod(ctx, 600)).rejects.toBeInstanceOf(Errors.CompanionCliError);
    expect(state.getGpsConfig()).toEqual({ enabled: false, intervalSec: 300 });
    expect(emitted).toEqual([]);
  });

  it('surfaces "Error, gps provider not found"', async () => {
    const { ctx } = cliCtx({ gps: 'Error, gps provider not found' });
    await expect(cli.getGpsStatus(ctx)).rejects.toMatchObject({ reply: 'Error, gps provider not found' });
  });
});

describe('companionCli: CompanionCliError', () => {
  it('carries the command and reply, and flags an unknown command', async () => {
    const err = await cli.getBuzzer(cliCtx({}).ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.CompanionCliError);
    expect(err).toMatchObject({ command: 'get buzzer', reply: 'Unknown command', unknownCommand: true });
    const bad = await cli.getBuzzer(cliCtx({ 'get buzzer': '> maybe' }).ctx).catch((e: unknown) => e);
    expect(bad).toMatchObject({ reply: '> maybe', unknownCommand: false, unsupported: false });
    expect((bad as Error).message).toMatch(/unexpected reply/);
  });

  it('flags "Error: unsupported" (board without the hardware)', async () => {
    const { ctx } = cliCtx({ 'get adc.multiplier': 'Error: unsupported', 'set adc.multiplier 2': 'Error: unsupported' });
    await expect(cli.getAdcMultiplier(ctx)).rejects.toMatchObject({
      command: 'get adc.multiplier',
      unsupported: true,
      unknownCommand: false,
    });
    await expect(cli.setAdcMultiplier(ctx, 2)).rejects.toMatchObject({ command: 'set adc.multiplier 2', unsupported: true });
    const other = await cli
      .setAdcMultiplier(cliCtx({ 'set adc.multiplier 2': 'Error, must be from 0 to 10' }).ctx, 2)
      .catch((e: unknown) => e);
    expect(other).toMatchObject({ unsupported: false, unknownCommand: false });
  });

  it('exports the BLE name limit and the session helpers', () => {
    expect(Features.MAX_COMPANION_BLE_NAME_BYTES).toBe(31);
    for (const name of [
      'getCompanionTzOffset',
      'setCompanionTzOffset',
      'getCompanionBleName',
      'setCompanionBleName',
      'getCompanionAdcMultiplier',
      'setCompanionAdcMultiplier',
      'getCompanionBuzzer',
      'setCompanionBuzzer',
      'getCompanionGpsStatus',
      'setCompanionGpsEnabled',
      'getCompanionGpsPeriod',
      'setCompanionGpsPeriod',
      'getCompanionGpsFirstFixTimeout',
      'setCompanionGpsFirstFixTimeout',
      'getCompanionGpsFix',
      'companionGpsOnce',
      'companionGpsSync',
      'getCompanionGpsFixStats',
      'getCompanionGpsDiag',
    ] as const) {
      expect(MeshCoreSession.prototype[name]).toBeTypeOf('function');
    }
  });
});
