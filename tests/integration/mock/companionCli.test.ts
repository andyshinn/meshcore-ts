import { withoutCommands } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { Errors, Protocol } from '../../../src/index.js';
import { drive } from './support/drive';
import { connect, test } from './support/mockRadio';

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
