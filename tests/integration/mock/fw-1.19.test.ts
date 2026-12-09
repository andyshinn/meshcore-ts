import { toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { advanceUntil, connect, keyOf, settle, test } from './support/mockRadio';
import { untilSettled } from './support/remoteAdmin';

// Companion firmware v1.19.0 against the session. fw-1.19 is the suite's
// default profile (support/mockRadio.ts), so every other mock suite already
// runs on it; this file pins the profile and covers what 1.19 changed that the
// session has to account for. 1.19 adds no companion command, response or
// frame layout and keeps FIRMWARE_VER_CODE 14, so the session cannot tell it
// from 1.18 by DEVICE_INFO's ver code and does not need to: nothing below
// branches on the firmware.

// 1.18 and 1.19 both report ver code 14; only the version string differs.
describe.each([
  ['fw-1.18', 'v1.18.0'],
  ['fw-1.19', 'v1.19.0'],
])('%s handshake', (profile, version) => {
  test.override({ mockRadioOptions: { profile } });

  test('reads device info: ver code 14 and the version string', async ({ world, radio, transport }) => {
    expect(world.profile.fwVerCode).toBe(14);
    const { session, logs } = await connect({ radio, transport });

    expect(session.getSyncProgress().phase).toBe('done');
    expect(session.state.getDeviceInfo()).toMatchObject({
      firmwareVerCode: 14,
      firmwareVersion: version,
      firmwareBuildDate: world.profile.buildDate,
    });
    expect(session.state.getDeviceCapabilities()).toMatchObject({ repeatMode: true, identityKeyIO: true });
    expect(logs.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([]);
  });
});

// A 1.19 node drops an inbound DM or CLI command whose text holds a control
// character other than tab / LF / CR (BaseChatMesh::onPeerDataRecv and the
// repeater / room server / sensor onPeerDataRecv, via
// isValidUtf8TextAndPadding), with no ACK and no reply. The session refuses
// such text before writing, so the caller gets an error instead of a timeout.
describe('fw-1.19 outbound text validation', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  test('sendDmText refuses a control character and writes nothing', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });

    const r = await session.sendDmText(keyOf(alice), 'beep\u0007', 'm1');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/control character U\+0007/);
    const retry = await session.sendDmTextWithRetry(keyOf(alice), 'esc\u001b[0m', 'm2');
    expect(retry.ok).toBe(false);
    await settle(1_000);

    expect(radio).not.toHaveReceivedCommand('SEND_TXT_MSG');
    expect(events.of('messageState')).toEqual([]);
    expect(alice.messages).toEqual([]);
  });

  test('tab, LF and CR pass: a 1.19 peer accepts the DM and acks it', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });

    const text = 'line one\r\n\tline two';
    await expect(session.sendDmText(keyOf(alice), text, 'm1')).resolves.toEqual({ ok: true });
    await advanceUntil(() => events.of('messageState').some(([, s]) => s === 'ack'), { what: 'the ACK' });
    expect(alice.messages).toEqual([expect.objectContaining({ text })]);
  });

  test('repeaterSendCli rejects a control character before writing', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    radio.knows(hill);
    const cli: string[] = [];
    hill.on('cli', (e) => cli.push(e.command));
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);
    await untilSettled(session.repeaterLogin(key, 'hunter2'));
    await settle(1_000);
    radio.frameLog.mark();

    await expect(session.repeaterSendCli(key, 'set name Hill\u0000top')).rejects.toThrow(
      /CLI command contains control character U\+0000/,
    );
    await settle(1_000);
    expect(radio.frameLog.ofType('SEND_TXT_MSG', 'in')).toEqual([]);
    expect(cli).toEqual([]);
  });
});

describe('fw-1.19 companion fixes', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19', radio: { name: 'Base', channels: ['Public'] } } });

  // 1.19 answers a CMD_SEND_CHANNEL_TXT_MSG shorter than 7 bytes with ERR
  // UNSUPPORTED_CMD. The session always sends the full 7-byte header, so an
  // empty text still goes out and the radio answers OK.
  test('an empty channel text goes out with the full header and the radio accepts it', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    const { session } = await connect({ radio, transport });
    const channel = session.state.getChannels().find((c) => c.name === 'Public');
    if (!channel) throw new Error('no Public channel');

    const result = await session.sendChannelText(channel.key, '');
    expect(result.ok).toBe(true);
    expect(radio).toHaveReceivedCommand('SEND_CHANNEL_TXT_MSG', { channelIdx: 0, text: '' });
    expect(radio.frameLog.ofType('ERR', 'out')).toEqual([]);
  });

  // 1.19 forces name[31] = 0 on ADD_UPDATE_CONTACT; the session already sends
  // at most 31 bytes, cut on a character boundary, so the radio stores the
  // name the session wrote.
  test('a contact rewrite keeps a 31-byte multi-byte name intact', async ({ world, radio, transport }) => {
    // 28 ASCII + 'é' (2 bytes) = 30 bytes, then '!' = 31 bytes exactly.
    const name = `${'n'.repeat(28)}é!`;
    const alice = world.companion({ name });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });
    expect(session.state.getContact(keyOf(alice))?.name).toBe(name);

    await untilSettled(session.setContactFavourite(toHex(alice.publicKey), true));
    expect(radio).toHaveReceivedCommand('ADD_UPDATE_CONTACT', { publicKey: alice.publicKey, name });
    expect(session.state.getContact(keyOf(alice))?.name).toBe(name);
  });
});
