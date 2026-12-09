import { OUT_PATH_UNKNOWN, PERM_ACL, type RepeaterStatsSeed, toHex } from '@andyshinn/meshcore-mock-radio';
import type { MockRadioFixtures } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe, expect } from 'vitest';
import { Protocol } from '../../../src/index.js';
import { advanceUntil, connect, keyOf, settle, test } from './support/mockRadio';
import { untilSettled } from './support/remoteAdmin';

// Companion and repeater firmware v1.19.0 against the session, where it
// behaves differently from v1.18.0 (the mock's FW_1_18_PROFILE). fw-1.19 is the
// mock's default profile, but each block pins it so a MOCK_PROFILE=fw-1.18 run
// of the suite still tests 1.19 here; each fw-1.18 counterpart pins the old
// behaviour. Authority: upstream companion-v1.19.0
// (= repeater-v1.19.0).

describe('fw-1.19 read-only password logins', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  // simple_repeater/MyMesh.cpp:117-118: a login with the read-only password
  // (`set ro.password`) gets PERM_ACL_READ_ONLY. The login reply's is_admin
  // byte is 0 and its ACL byte carries the role, so LoginSuccess.role is the
  // only field that tells it from a guest login.
  test('a repeater read-only login reports role readOnly and can read status', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2', guestPassword: 'visitor', roPassword: 'look' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    radio.knows(hill);
    const { session, events } = await connect({ radio, transport });
    const key = keyOf(hill);

    const login = await untilSettled(session.repeaterLogin(key, 'look'));
    expect(login).toMatchObject({ isAdmin: false, permissions: 0, aclPermissions: PERM_ACL.READ_ONLY, role: 'readOnly' });
    expect(session.admin.getSession(key)).toMatchObject({ role: 'readOnly', aclPermissionsBits: PERM_ACL.READ_ONLY });
    expect(hill.clients.map((c) => [toHex(c.publicKey), c.permissions])).toEqual([
      [toHex(radio.publicKey), PERM_ACL.READ_ONLY],
    ]);
    await settle(1_000);

    expect(await session.sendStatusReq(key)).toEqual({ ok: true });
    await advanceUntil(() => events.of('repeaterStatus').length > 0, { what: 'the status reply' });

    // The guest password still gives a guest.
    const guest = await untilSettled(session.repeaterLogin(key, 'visitor'));
    expect(guest).toMatchObject({ isAdmin: false, role: 'guest' });
    expect(session.admin.getSession(key)?.role).toBe('guest');
  });

  test('get/set ro.password and advert.loc over the CLI', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);
    await untilSettled(session.repeaterLogin(key, 'hunter2'));
    await settle(1_000);

    await expect(untilSettled(session.repeaterSendCli(key, 'get ro.password'))).resolves.toBe('> ');
    // helpers/CommonCLI.cpp:502-506: must differ from the admin and guest passwords.
    await expect(untilSettled(session.repeaterSendCli(key, 'set ro.password hunter2'))).resolves.toBe(
      'Error, must differ from admin and guest passwords',
    );
    await expect(untilSettled(session.repeaterSendCli(key, 'set ro.password look'))).resolves.toBe('OK');
    await expect(untilSettled(session.repeaterSendCli(key, 'get ro.password'))).resolves.toBe('> look');
    // advert.loc is a 1.19 CLI key too (CommonCLI.cpp:476-491, :706-719).
    await expect(untilSettled(session.repeaterSendCli(key, 'set advert.loc share'))).resolves.toBe('OK');
    await expect(untilSettled(session.repeaterSendCli(key, 'get advert.loc'))).resolves.toBe('> share');

    // This radio is a saved admin now, and a saved entry keeps its role
    // whichever shared password it logs in with (MyMesh.cpp:138).
    await expect(untilSettled(session.repeaterLogin(key, 'look'))).resolves.toMatchObject({ role: 'admin' });
    expect(hill.state.prefs.roPassword).toBe('look');
  });

  test('a sensor read-only login reports role readOnly', async ({ world, radio, transport }) => {
    const probe = world.sensor({ name: 'Soil Probe', roPassword: 'look' });
    world.link(radio, probe, { snr: 9.5, rssi: -72 });
    radio.knows(probe);
    const { session } = await connect({ radio, transport });
    const key = keyOf(probe);

    const login = await untilSettled(session.repeaterLogin(key, 'look'));
    expect(login).toMatchObject({ isAdmin: false, aclPermissions: PERM_ACL.READ_ONLY, role: 'readOnly' });
    expect(session.admin.getSession(key)?.role).toBe('readOnly');
  });
});

describe('fw-1.18 read-only password logins', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.18' } });

  // 1.18 has no ro.password: the password is just wrong, and a wrong password
  // gets no reply at all (simple_repeater/MyMesh.cpp handleLoginReq).
  test('the read-only password is not a password on a 1.18 repeater', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2', roPassword: 'look' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    radio.knows(hill);
    const { session } = await connect({ radio, transport });

    await expect(untilSettled(session.repeaterLogin(keyOf(hill), 'look'))).rejects.toThrow(/timed out/);
    expect(hill.clients).toEqual([]);
  });
});

describe('fw-1.19 CLI reply length', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  // A 1.19 repeater's reply buffer holds 163 bytes (temp[169],
  // simple_repeater/MyMesh.cpp:866-867) and 162 fit a datagram, but the
  // companion cuts the text of CONTACT_MSG_RECV_V3 to MAX_FRAME_SIZE (176)
  // less its 16-byte header (companion_radio/MyMesh.cpp:448-451). So a CLI
  // reply reaches the session as at most 160 bytes, as on 1.18.
  test('a 162-byte reply arrives cut to 160 bytes', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);
    await untilSettled(session.repeaterLogin(key, 'hunter2'));
    await settle(1_000);

    hill.onCli('long', 'x'.repeat(162));
    await expect(untilSettled(session.repeaterSendCli(key, 'long'))).resolves.toBe('x'.repeat(160));
  });
});

describe('fw-1.19 text the recipient would drop', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  // A 1.19 node drops a DM or CLI text that fails isValidUtf8TextAndPadding
  // (helpers/BaseChatMesh.cpp:246-249, simple_repeater/MyMesh.cpp:837-839):
  // no message, no ACK, no CLI reply. The session refuses it up front.
  test('sendDmText refuses a control character without writing', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 9.5, rssi: -72 });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });

    await expect(session.sendDmText(keyOf(alice), 'red \x1b[31malert', 'm1')).resolves.toEqual({
      ok: false,
      error: 'direct message text has control character U+001B at index 4; firmware v1.19+ drops such text',
    });
    await expect(session.sendDmTextWithRetry(keyOf(alice), 'a\0b', 'm2')).resolves.toMatchObject({ ok: false });
    expect(radio.frames.filter((f) => f.dir === 'in' && f.type === 'SEND_TXT_MSG')).toEqual([]);

    // Tab, LF and CR are fine.
    await expect(session.sendDmText(keyOf(alice), 'line 1\r\n\tline 2', 'm3')).resolves.toEqual({ ok: true });
    await advanceUntil(() => alice.messages.length > 0, { what: 'Alice to get the DM' });
    expect(alice.messages[0]?.text).toBe('line 1\r\n\tline 2');
  });

  test('repeaterSendCli rejects a control character without writing', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);
    await untilSettled(session.repeaterLogin(key, 'hunter2'));
    const sends = radio.frames.filter((f) => f.dir === 'in' && f.type === 'SEND_TXT_MSG').length;

    await expect(session.repeaterSendCli(key, 'set name \x07')).rejects.toThrow(/U\+0007 at index 9/);
    expect(radio.frames.filter((f) => f.dir === 'in' && f.type === 'SEND_TXT_MSG')).toHaveLength(sends);
  });
});

describe('fw-1.19 channel sends', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  // companion_radio/MyMesh.cpp:1167: CMD_SEND_CHANNEL_TXT_MSG shorter than 7
  // bytes now answers ERR UNSUPPORTED_CMD. The session always sends the full
  // 7-byte header, so even empty text goes out.
  test('an empty channel text is a 7-byte frame the radio accepts', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const channel = session.state.getChannels().find((c) => c.idx === 0);
    if (!channel) throw new Error('no channel in slot 0');

    const result = await untilSettled(session.sendChannelText(channel.key, ''));
    expect(result).toMatchObject({ ok: true });
    expect(radio).toHaveReceivedCommand('SEND_CHANNEL_TXT_MSG', { channelIdx: 0, text: '' });
    expect(radio.frameLog.ofType('ERR', 'out')).toEqual([]);
  });
});

/** Radio and Alice linked directly; the radio has a zero-hop path to Alice but
 *  Alice has none back, so she floods her ACK to a direct DM. */
async function directDmWithFloodedAck({
  world,
  radio,
  transport,
}: Pick<MockRadioFixtures, 'world' | 'radio' | 'transport'>) {
  const alice = world.companion({ name: 'Alice' });
  world.link(radio, alice, { snr: 9.5, rssi: -72 });
  radio.knows(alice);
  const { session, events } = await connect({ radio, transport });
  const key = keyOf(alice);
  await session.setContactPath(key, '');
  expect(alice.peer(radio)?.outPathLen ?? OUT_PATH_UNKNOWN).toBe(OUT_PATH_UNKNOWN);

  await expect(session.sendDmText(key, 'hello', 'm1')).resolves.toEqual({ ok: true });
  await advanceUntil(() => events.of('messageState').some(([, s]) => s === 'ack'), { what: 'the ACK' });
  expect(radio.frameLog.ofType('SENT', 'out').at(-1)?.frame).toMatchObject({ isFlood: false });
  // Past handleReturnPathRetry's 3 s delay (helpers/BaseChatMesh.cpp:401).
  await settle(5_000);
  return { alice, session, events };
}

describe('fw-1.19 ACK return-path retry', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  // helpers/BaseChatMesh.cpp:388-393: a flooded ACK from a contact the radio
  // already routes to directly now gets a reciprocal PATH, so the peer learns
  // a way back. The session sees an ordinary ACK either way.
  test('a flooded ACK to a direct DM teaches the peer a path back', async ({ world, radio, transport }) => {
    const { alice, events } = await directDmWithFloodedAck({ world, radio, transport });
    expect(radio).toHaveSentOnAir('PATH');
    expect(alice.peer(radio)?.outPathLen).toBe(0);
    expect(events.of('messageState')).toEqual([
      ['m1', 'sent'],
      ['m1', 'ack'],
    ]);
  });
});

describe('fw-1.18 ACK return-path retry', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.18' } });

  // fw-1.18 tested isRouteFlood() after markDoNotRetransmit() had rewritten
  // the header, so the retry never fired.
  test('a flooded ACK to a direct DM sends no path back', async ({ world, radio, transport }) => {
    const { alice, events } = await directDmWithFloodedAck({ world, radio, transport });
    expect(radio).not.toHaveSentOnAir('PATH');
    expect(alice.peer(radio)?.outPathLen ?? OUT_PATH_UNKNOWN).toBe(OUT_PATH_UNKNOWN);
    expect(events.of('messageState')).toEqual([
      ['m1', 'sent'],
      ['m1', 'ack'],
    ]);
  });
});

/**
 * Log in to a repeater whose GET_STATUS counters start from `stats`, request
 * its status and return a reader for the decoded fields.
 */
async function seededStatus(
  { world, radio, transport }: Pick<MockRadioFixtures, 'world' | 'radio' | 'transport'>,
  stats: RepeaterStatsSeed,
) {
  const hill = world.repeater({ name: 'Hilltop', password: 'hunter2', stats });
  world.link(radio, hill, { snr: 9.5, rssi: -72 });
  radio.knows(hill);
  const { session, events } = await connect({ radio, transport });
  const key = keyOf(hill);
  await untilSettled(session.repeaterLogin(key, 'hunter2'));
  await settle(1_000);

  expect(await session.sendStatusReq(key)).toEqual({ ok: true });
  await advanceUntil(() => events.of('repeaterStatus').length > 0, { what: 'the status reply' });
  const [[snap]] = events.of('repeaterStatus');
  return (name: string) => snap.fields.find((f) => f.name === name)?.value;
}

// The u32 table dup counts go into the u16 RepeaterStats fields. The seeds
// differ, so a swap of the direct and flood fields shows.
const DIRECT_OVER = { directDups: 70_000, floodDups: 1_234 };
const FLOOD_OVER = { directDups: 1_234, floodDups: 80_000 };

describe('fw-1.19 status counters', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  // simple_repeater/MyMesh.cpp:313-314: the dup counters saturate at 0xFFFF.
  test('a direct dup count past 65535 reads 65535', async ({ world, radio, transport }) => {
    const field = await seededStatus({ world, radio, transport }, DIRECT_OVER);
    expect(field('Direct dups')).toBe(65535);
    expect(field('Flood dups')).toBe(1_234);
  });

  test('a flood dup count past 65535 reads 65535', async ({ world, radio, transport }) => {
    const field = await seededStatus({ world, radio, transport }, FLOOD_OVER);
    expect(field('Direct dups')).toBe(1_234);
    expect(field('Flood dups')).toBe(65535);
  });

  // simple_repeater/MyMesh.cpp:837-839: a dropped non-UTF-8 text sets
  // ERR_EVENT_DIAG1, reported as `Error events` with the other err_events bits.
  test('ERR_EVENT_DIAG1 comes through as bit 8 of Error events', async ({ world, radio, transport }) => {
    const field = await seededStatus({ world, radio, transport }, { errFlags: Protocol.ERR_EVENT.DIAG1 });
    expect(field('Error events')).toBe(0x100);
    expect((field('Error events') as number) & Protocol.ERR_EVENT.DIAG1).toBeTruthy();
  });

  test('the other err_events flags come through alongside DIAG1', async ({ world, radio, transport }) => {
    const { FULL, CAD_TIMEOUT, STARTRX_TIMEOUT, DIAG1 } = Protocol.ERR_EVENT;
    const all = FULL | CAD_TIMEOUT | STARTRX_TIMEOUT | DIAG1;
    const field = await seededStatus({ world, radio, transport }, { errFlags: all });
    expect(field('Error events')).toBe(0x107);
  });
});

describe('fw-1.18 status counters', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.18' } });

  // fw-1.18 truncated the u32 counts to u16, so they wrap: 70 000 reads 4464.
  test('dup counters past 65535 wrap', async ({ world, radio, transport }) => {
    const field = await seededStatus({ world, radio, transport }, { directDups: 70_000, floodDups: 80_000 });
    expect(field('Direct dups')).toBe(70_000 - 65_536);
    expect(field('Flood dups')).toBe(80_000 - 65_536);
  });
});
