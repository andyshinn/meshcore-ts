import { withoutCommands } from '@andyshinn/meshcore-mock-radio';
import { describe, expect, onTestFinished, vi } from 'vitest';
import { Errors, MeshCoreSession, Protocol } from '../../../src/index.js';
import { drive } from './support/drive';
import { advanceUntil, connect, settle, test } from './support/mockRadio';

// The companion's own CLI: CMD_RUN_CLI_COMMAND → RESP_CODE_CLI_REPLY, added in
// v1.18 (FIRMWARE_VER_CODE 14; upstream companion-v1.19.0
// examples/companion_radio/MyMesh.cpp:1107-1120, CLI table MyMesh::handleCommand
// :2070-2390). Nothing goes on the air.

// fw-1.19 is the mock's default profile, but the block pins it so a
// MOCK_PROFILE=fw-1.18 run still tests 1.19 here (tz.offset format, ble.name).
describe('runCli on fw-1.19', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  test('runs a command and resolves its reply', async ({ world, radio, transport }) => {
    expect(world.profile.id).toBe('fw-1.19');
    const { session } = await connect({ radio, transport });
    const airBefore = world.onAir.length;

    // fw-1.19 tz_offset is a float, printed "%.1f" (fw-1.19: MyMesh.cpp:2258-2262).
    await expect(drive(session.runCli('get tz.offset'))).resolves.toBe('> 0.0');
    await expect(drive(session.runCli('set tz.offset 5.5'))).resolves.toBe('OK');
    await expect(drive(session.runCli('get tz.offset'))).resolves.toBe('> 5.5');
    await expect(drive(session.runCli('ver'))).resolves.toBe(
      `${world.profile.fwVersion} (Build: ${world.profile.buildDate})`,
    );

    // Each command carries the session's rotating `XX|` reply tag.
    expect(radio).toHaveReceivedCommand('RUN_CLI_COMMAND', { command: expect.stringMatching(/^..\|set tz\.offset 5\.5$/) });
    expect(radio).toHaveResponded('CLI_REPLY');
    expect(world.onAir).toHaveLength(airBefore); // local: nothing transmitted
  });

  test('answers the fw-1.19 ble.name command', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(drive(session.runCli('get ble.name'))).resolves.toBe(`> MeshCore-${radio.state.prefs.nodeName}`);
  });

  test('resolves "Unknown command"; a caller\'s own XX| prefix is reflected', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(drive(session.runCli('frobnicate'))).resolves.toBe('Unknown command');
    await expect(drive(session.runCli('ab|frobnicate'))).resolves.toBe('ab|Unknown command');
    // The radio sees the session's tag in place of the caller's prefix.
    expect(radio).toHaveReceivedCommand('RUN_CLI_COMMAND', {
      command: expect.stringMatching(/^[0-9A-Za-z]{2}\|frobnicate$/),
    });
    expect(radio).not.toHaveReceivedCommand('RUN_CLI_COMMAND', { command: 'ab|frobnicate' });
    // A handled command keeps the prefix too (fw: MyMesh.cpp:2073-2078).
    await expect(drive(session.runCli('ab|get tz.offset'))).resolves.toBe('ab|> 0.0');
  });

  test('round-trips UTF-8 through set name / get name', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(drive(session.runCli('set name Café ✓'))).resolves.toBe('OK');
    expect(radio.state.prefs.nodeName).toBe('Café ✓');
    await expect(drive(session.runCli('get name'))).resolves.toBe('> Café ✓');
  });

  test('sends a 172-byte command, the most one frame holds after the reply tag', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const command = `set name ${'x'.repeat(163)}`;
    expect(Buffer.byteLength(command)).toBe(172);
    await expect(drive(session.runCli(command))).resolves.toBe('OK');
    // StrHelper::strncpy into node_name[32] (fw: MyMesh.cpp:2108).
    expect(radio.state.prefs.nodeName).toBe('x'.repeat(31));
    // With its own prefix the tag is written over it, so it may use all 175 bytes.
    const prefixed = `ab|set name ${'y'.repeat(163)}`;
    expect(Buffer.byteLength(prefixed)).toBe(175);
    await expect(drive(session.runCli(prefixed))).resolves.toBe('ab|OK');
    expect(radio.state.prefs.nodeName).toBe('y'.repeat(31));
  });

  test('reboot rejects when the link drops: the radio reboots without replying', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    // board.reboot() does not return (fw: MyMesh.cpp:2096-2099), so no CLI_REPLY.
    await expect(drive(session.runCli('reboot'))).rejects.toThrow('transport disconnected');
    expect(radio.frameLog.ofType('CLI_REPLY', 'out')).toHaveLength(0);
  });

  test('matches back-to-back commands to their replies in order', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const replies = await drive(Promise.all([session.runCli('get tz.offset'), session.runCli('frobnicate')]));
    expect(replies).toEqual(['> 0.0', 'Unknown command']);
  });

  test('drops a late reply to a timed-out command delivered after the next command starts', async ({
    world,
    radio,
    transport,
  }) => {
    const { session } = await connect({ radio, transport });
    // Hold the first reply back past its timeout; the radio keeps replies in
    // order, so the second command's reply arrives right behind it.
    transport.faults.replyTo('RUN_CLI_COMMAND', { delay: '2s' });
    await expect(drive(session.runCli('get name', { timeoutMs: 1_000 }))).rejects.toBeInstanceOf(
      Errors.ProtocolTimeoutError,
    );
    await expect(drive(session.runCli('ver'))).resolves.toBe(
      `${world.profile.fwVersion} (Build: ${world.profile.buildDate})`,
    );
    expect(radio.frameLog.ofType('CLI_REPLY', 'out')).toHaveLength(2);
  });
});

describe('runCli on fw-1.18', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.18' } });

  test('runs a command; tz.offset is an integer and ble.name unknown', async ({ world, radio, transport }) => {
    expect(world.profile.fwVerCode).toBe(14);
    const { session } = await connect({ radio, transport });
    await expect(drive(session.runCli('get tz.offset'))).resolves.toBe('> 0');
    await expect(drive(session.runCli('get ble.name'))).resolves.toBe('Unknown command');
    expect(radio).toHaveReceivedCommand('RUN_CLI_COMMAND', { command: expect.stringMatching(/^..\|get tz\.offset$/) });
  });
});

describe('runCli on fw-1.17', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.17' } });

  test('throws before sending: ver code 13 has no RUN_CLI_COMMAND', async ({ world, radio, transport }) => {
    expect(world.profile.fwVerCode).toBe(13);
    const { session } = await connect({ radio, transport });
    await expect(session.runCli('get tz.offset')).rejects.toThrow(/ver code 14 \(v1\.18\) or later.*ver code 13/);
    expect(radio.frameLog.ofType('RUN_CLI_COMMAND', 'in')).toHaveLength(0);
  });
});

describe('runCli on a ver code 14 build without the command', () => {
  test.override({ mockRadioOptions: { profile: withoutCommands('fw-1.18', ['RUN_CLI_COMMAND']) } });

  test('rejects with an "unsupported" ProtocolError', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const err = await drive(session.runCli('get tz.offset')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect((err as Errors.ProtocolError).errorCode).toBe(Protocol.ERR_CODE.UNSUPPORTED_CMD);
    expect((err as Error).message).toContain('unsupported');
  });
});

// Typed helpers over runCli. The mock's board has no adjustable ADC, no buzzer
// (PIN_BUZZER) and no location provider, so those answer as such a board does.
describe('typed companion CLI helpers on fw-1.19', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  test('tz.offset: fractional offsets, read back at the printed precision', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(drive(session.getCompanionTzOffset())).resolves.toBe(0);
    await drive(session.setCompanionTzOffset(5.75));
    await expect(drive(session.getCompanionTzOffset())).resolves.toBe(5.75);
    // Stored as 5.125, printed "%.1f" (fw-1.19: MyMesh.cpp:2258-2262).
    await drive(session.setCompanionTzOffset(5.125));
    await expect(drive(session.getCompanionTzOffset())).resolves.toBe(5.1);
    // float32 5.150000095…, printed "5.2": accepted (read-back at float32 and printed precision).
    await drive(session.setCompanionTzOffset(5.14999999));
    await expect(drive(session.getCompanionTzOffset())).resolves.toBe(5.2);
    await drive(session.setCompanionTzOffset(-5));
    await expect(drive(session.getCompanionTzOffset())).resolves.toBe(-5);
  });

  test('ble.name: get, set and reset', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const fallback = `MeshCore-${radio.state.prefs.nodeName}`;
    await expect(drive(session.getCompanionBleName())).resolves.toBe(fallback);
    await expect(drive(session.setCompanionBleName('Field Unit'))).resolves.toEqual({
      name: 'Field Unit',
      rebootRequired: true,
    });
    await expect(drive(session.getCompanionBleName())).resolves.toBe('Field Unit');
    await expect(drive(session.setCompanionBleName(null))).resolves.toEqual({ name: fallback, rebootRequired: true });
    await expect(session.setCompanionBleName('A\nB')).rejects.toBeInstanceOf(RangeError);
    expect(radio).not.toHaveReceivedCommand('RUN_CLI_COMMAND', { command: expect.stringContaining('A\nB') });
  });

  test('adc.multiplier, buzzer and gps answer as a board without them', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(drive(session.getCompanionAdcMultiplier())).rejects.toMatchObject({
      name: 'CompanionCliError',
      reply: 'Error: unsupported',
      unknownCommand: false,
      unsupported: true,
    });
    await expect(drive(session.setCompanionAdcMultiplier(2))).rejects.toMatchObject({
      command: 'set adc.multiplier 2',
      reply: 'Error: unsupported',
      unsupported: true,
    });
    await expect(drive(session.getCompanionBuzzer())).rejects.toMatchObject({ unknownCommand: true, unsupported: false });
    await expect(drive(session.getCompanionGpsStatus())).rejects.toMatchObject({
      reply: 'Error, gps provider not found',
      unknownCommand: false,
      unsupported: false,
    });
    await expect(drive(session.getCompanionGpsPeriod())).resolves.toBe(0);
  });

  // The mock has no GPS board (andyshinn/meshcore-mock-radio#74), so only the
  // refused path runs here; a successful `gps on|off|period N` updating
  // GpsConfig is unit-tested in tests/features/companionCliHelpers.test.ts.
  test('a refused gps on / gps period leaves GpsConfig alone', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const before = session.state.getGpsConfig();
    const emitted: unknown[] = [];
    session.events.on('gpsConfig', (cfg) => emitted.push(cfg));
    await expect(drive(session.setCompanionGpsEnabled(true))).rejects.toMatchObject({
      reply: 'Error, gps toggle not found',
    });
    await expect(drive(session.setCompanionGpsPeriod(600))).rejects.toMatchObject({
      reply: 'Error, gps provider not found',
    });
    expect(session.state.getGpsConfig()).toEqual(before);
    expect(emitted).toEqual([]);
  });
});

describe('typed companion CLI helpers on fw-1.18', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.18' } });

  test('a fractional tz.offset is detected as truncated', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const err = await drive(session.setCompanionTzOffset(5.5)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.CompanionCliError);
    expect((err as Error).message).toMatch(/stored 5: this firmware keeps whole hours only/);
    await drive(session.setCompanionTzOffset(-3));
    await expect(drive(session.getCompanionTzOffset())).resolves.toBe(-3);
  });

  test('the 1.19-only keys reject with unknownCommand', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(drive(session.getCompanionBleName())).rejects.toMatchObject({ unknownCommand: true });
    await expect(drive(session.getCompanionAdcMultiplier())).rejects.toMatchObject({
      unknownCommand: true,
      unsupported: false,
    });
  });
});

// A late CLI reply, produced by the mock (`faults.replyTo` with a delay; the
// link keeps order, so frames after it wait too). The reply carries only its
// `XX|` tag, so it must never find a newer command under the same tag.
describe('runCli late replies (faults.replyTo)', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  /** Past the 1 s timeout the tests give the first command. */
  const LATE_MS = 3_000;
  const cliRt = (session: MeshCoreSession) =>
    (session as unknown as { ctx: { rt: { companionCli: { nextTag: number } } } }).ctx.rt.companionCli;
  const sentCommands = (radio: { frameLog: { ofType(t: string, d: 'in'): { frame?: unknown }[] } }) =>
    radio.frameLog.ofType('RUN_CLI_COMMAND', 'in').map((f) => (f.frame as { command: string }).command);

  test("a timed-out command's late reply does not answer the next one, even under a reused tag", async ({
    world,
    radio,
    transport,
  }) => {
    const { session } = await connect({ radio, transport });
    cliRt(session).nextTag = 0; // first tag `00`
    transport.faults.replyTo('RUN_CLI_COMMAND', { delay: LATE_MS });
    await expect(drive(session.runCli('get tz.offset', { timeoutMs: 1_000 }))).rejects.toBeInstanceOf(
      Errors.ProtocolTimeoutError,
    );

    // As if the counter had come round to `00` again: the timed-out tag is
    // held back, so the next command goes out as `01`.
    cliRt(session).nextTag = 0;
    const next = drive(session.runCli('ver'));
    await expect(next).resolves.toBe(`${world.profile.fwVersion} (Build: ${world.profile.buildDate})`);
    expect(sentCommands(radio).slice(-2)).toEqual(['00|get tz.offset', '01|ver']);
    // The late `00|> 0.0` did reach the session, and answered nothing.
    expect(radio.frameLog.ofType('CLI_REPLY', 'out')).toHaveLength(2);
  });

  test("a new session on the same link does not take the previous session's late reply", async ({
    world,
    radio,
    transport,
  }) => {
    const first = await connect({ radio, transport });
    cliRt(first.session).nextTag = 0; // the old session's command goes out as `00`
    transport.faults.replyTo('RUN_CLI_COMMAND', { delay: LATE_MS });
    const stale = first.session.runCli('get tz.offset').catch((e: unknown) => e);
    await settle(10);
    expect(sentCommands(radio)).toContain('00|get tz.offset');
    first.session.stop(); // the reply is still on its way; the transport stays open
    await stale;

    // A new session on the same transport, its random start pinned: index
    // floor(0.5 * 3844) = 1922, tag `V0`. Before random starts every session
    // began at `00`, the stale reply's tag.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const session = new MeshCoreSession({ transport });
    random.mockRestore();
    session.start();
    onTestFinished(() => session.stop());
    await settle(0);
    const reply = session.runCli('ver');
    let settled = false;
    void reply.then(
      () => (settled = true),
      () => (settled = true),
    );
    await advanceUntil(() => settled, { what: "the new session's runCli to settle" });
    await expect(reply).resolves.toBe(`${world.profile.fwVersion} (Build: ${world.profile.buildDate})`);
    expect(sentCommands(radio)).toContain('V0|ver');
    // The stale `00|> 0.0` came first (the link keeps order) and was dropped.
    const outs = radio.frameLog.ofType('CLI_REPLY', 'out');
    expect(outs.length).toBeGreaterThanOrEqual(2);
  });
});
