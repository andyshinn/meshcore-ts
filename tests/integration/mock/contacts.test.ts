import { ERR_CODE, TXT_TYPE, toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { Errors } from '../../../src/index.js';
import { advanceUntil, connect, keyOf, settle, test } from './support/mockRadio';

// Contact management against the radio's contact table: add, remove,
// favourite, telemetry and remote CLI permissions, out-path, the local-only lookups, and the
// discovered pool that holds every node the session has heard of.
//
// Firmware: CMD_ADD_UPDATE_CONTACT / CMD_REMOVE_CONTACT / CMD_RESET_PATH /
// CMD_GET_CONTACT_BY_KEY in upstream examples/companion_radio/MyMesh.cpp.

const CONTACT_FLAG_FAVOURITE = 0x01;

/** Make the radio refuse every CMD_ADD_UPDATE_CONTACT with `errCode`. */
function refuseContactWrites(radio: { handlers: Record<string, unknown> }, errCode: number) {
  radio.handlers = {
    ...radio.handlers,
    ADD_UPDATE_CONTACT: (_cmd: unknown, ctx: { err(code: number): void }) => ctx.err(errCode),
  };
}

describe('addContactToRadio', () => {
  test.override({ mockRadioOptions: { radio: { prefs: { manualAddContacts: 1, autoaddConfig: 0 } } } });

  test('commits a discovered node to the radio and the contact list', async ({ world, radio, transport }) => {
    const carol = world.companion({ name: 'Carol', location: { lat: 51.5, lon: -0.12 } });
    const { session, events } = await connect({ radio, transport });
    radio.hears(carol);
    await settle(3_000);
    expect(session.state.discovered.get(toHex(carol.publicKey))).toMatchObject({ on_radio: 0 });
    events.clear();

    await session.addContactToRadio(toHex(carol.publicKey));

    expect(radio).toHaveReceivedCommand('ADD_UPDATE_CONTACT', { publicKey: carol.publicKey, name: 'Carol' });
    expect(radio.state.findContact(carol.publicKey)).toMatchObject({
      name: 'Carol',
      type: 1,
      gpsLatE6: 51_500_000,
      gpsLonE6: -120_000,
    });
    expect(session.state.getContact(keyOf(carol))).toMatchObject({ name: 'Carol', kind: 'chat', gpsLat: 51.5 });
    expect(session.state.discovered.get(toHex(carol.publicKey))).toMatchObject({ on_radio: 1 });
    expect(events.of('contactUpserted').map(([c]) => c.key)).toEqual([keyOf(carol)]);

    // The session re-walks the table afterwards; Carol survives it.
    await settle(3_000);
    expect(radio).toHaveReceivedCommand('GET_CONTACTS', undefined, { since: 'mark' });
    expect(session.state.getContact(keyOf(carol))).not.toBeNull();
  });

  test('a key the session never heard throws UnknownContactError and sends nothing', async ({ world, radio, transport }) => {
    const ghost = world.companion({ name: 'Ghost' });
    const { session } = await connect({ radio, transport });

    await expect(session.addContactToRadio(toHex(ghost.publicKey))).rejects.toBeInstanceOf(Errors.UnknownContactError);
    expect(radio).not.toHaveReceivedCommand('ADD_UPDATE_CONTACT', undefined, { since: 'mark' });
  });
});

describe('addContactToRadio on a full table', () => {
  test.override({
    mockRadioOptions: { radio: { limits: { maxContacts: 1 }, prefs: { manualAddContacts: 1, autoaddConfig: 0 } } },
  });

  test('ERR_CODE_TABLE_FULL throws ContactTableFullError and leaves the node off-radio', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    const carol = world.companion({ name: 'Carol' });
    radio.knows(alice);
    const { session, logs } = await connect({ radio, transport });
    radio.hears(carol);
    await settle(3_000);

    await expect(session.addContactToRadio(toHex(carol.publicKey))).rejects.toBeInstanceOf(Errors.ContactTableFullError);
    expect(radio.state.findContact(carol.publicKey)).toBeUndefined();
    expect(session.state.getContact(keyOf(carol))).toBeNull();
    expect(session.state.discovered.get(toHex(carol.publicKey))).toMatchObject({ on_radio: 0 });
    expect(logs).toContainEqual({ level: 'warn', message: expect.stringMatching(/contact table full/) });
  });
});

describe('removeContactFromRadio', () => {
  test('deletes the contact on the radio and keeps it in the discovered pool', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    radio.knows(alice, bob);
    const { session, events } = await connect({ radio, transport });
    events.clear();

    await session.removeContactFromRadio(toHex(alice.publicKey));

    expect(radio).toHaveReceivedCommand('REMOVE_CONTACT', { publicKey: alice.publicKey });
    expect(radio.state.findContact(alice.publicKey)).toBeUndefined();
    expect(session.state.getContacts().map((c) => c.name)).toEqual(['Bob']);
    expect(events.of('contactRemoved')).toEqual([[keyOf(alice)]]);
    expect(session.state.discovered.get(toHex(alice.publicKey))).toMatchObject({ on_radio: 0, name: 'Alice' });
    expect(
      events
        .of('discovered')
        .at(-1)?.[0]
        .find((d) => d.key === keyOf(alice)),
    ).toMatchObject({
      onRadio: false,
    });
  });

  test('ERR_CODE_NOT_FOUND counts as removed', async ({ world, radio, transport }) => {
    const ghost = world.companion({ name: 'Ghost' });
    const { session } = await connect({ radio, transport });

    await expect(session.removeContactFromRadio(toHex(ghost.publicKey))).resolves.toBeUndefined();
    expect(radio).toHaveReceivedCommand('REMOVE_CONTACT', { publicKey: ghost.publicKey });
  });

  test('a dropped link rejects and keeps the contact', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });
    transport.faults.disconnect();
    await settle(100);

    await expect(session.removeContactFromRadio(toHex(alice.publicKey))).rejects.toThrow();
    expect(radio.state.findContact(alice.publicKey)).toBeDefined();
  });
});

describe('setContactFavourite', () => {
  test('sets and clears the favourite flag on the radio', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice', location: { lat: 47.61, lon: -122.33 } });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });
    const before = { ...radio.state.findContact(alice.publicKey) };
    events.clear();

    await session.setContactFavourite(toHex(alice.publicKey), true);

    expect(radio).toHaveReceivedCommand('ADD_UPDATE_CONTACT', {
      publicKey: alice.publicKey,
      flags: CONTACT_FLAG_FAVOURITE,
    });
    // CMD_ADD_UPDATE_CONTACT replaces the record: everything else carried through.
    expect(radio.state.findContact(alice.publicKey)).toMatchObject({
      flags: CONTACT_FLAG_FAVOURITE,
      name: before.name,
      type: before.type,
      outPathLen: before.outPathLen,
      gpsLatE6: before.gpsLatE6,
      gpsLonE6: before.gpsLonE6,
      lastAdvertTimestamp: before.lastAdvertTimestamp,
    });
    expect(session.state.getContact(keyOf(alice))).toMatchObject({ favourite: true });
    expect(session.state.discovered.get(toHex(alice.publicKey))).toMatchObject({ favourite: 1 });
    expect(events.of('contactUpserted').at(-1)?.[0]).toMatchObject({ key: keyOf(alice), favourite: true });

    await session.setContactFavourite(toHex(alice.publicKey), false);
    expect(radio.state.findContact(alice.publicKey)?.flags).toBe(0);
    expect(session.state.getContact(keyOf(alice))).toMatchObject({ favourite: false });
  });

  test('a radio refusal rejects with ProtocolError and leaves state alone', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });
    refuseContactWrites(radio, ERR_CODE.TABLE_FULL);

    const err = await session.setContactFavourite(toHex(alice.publicKey), true).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect(err).toMatchObject({ errorCode: ERR_CODE.TABLE_FULL });
    expect(session.state.getContact(keyOf(alice))).toMatchObject({ favourite: false });
    expect(radio.state.findContact(alice.publicKey)?.flags).toBe(0);
  });

  test('an unknown key throws UnknownContactError', async ({ world, radio, transport }) => {
    const ghost = world.companion({ name: 'Ghost' });
    const { session } = await connect({ radio, transport });
    await expect(session.setContactFavourite(toHex(ghost.publicKey), true)).rejects.toBeInstanceOf(
      Errors.UnknownContactError,
    );
  });
});

describe('favourite and telemetry permissions on a discovered-only node', () => {
  test.override({ mockRadioOptions: { radio: { prefs: { manualAddContacts: 1, autoaddConfig: 0 } } } });

  test('update the pool locally and go to the radio with the add', async ({ world, radio, transport }) => {
    const carol = world.companion({ name: 'Carol' });
    const { session } = await connect({ radio, transport });
    radio.hears(carol);
    await settle(3_000);
    radio.frameLog.mark('Carol discovered');

    await session.setContactFavourite(toHex(carol.publicKey), true);
    await expect(session.setContactTelemetryPerms(keyOf(carol), { base: true, loc: false, env: false })).resolves.toBe(true);
    expect(radio).not.toHaveReceivedCommand('ADD_UPDATE_CONTACT', undefined, { since: 'mark' });
    expect(session.state.listDiscovered()).toEqual([
      expect.objectContaining({
        key: keyOf(carol),
        onRadio: false,
        favourite: true,
        telemetryPerms: { base: true, loc: false, env: false },
      }),
    ]);

    await session.addContactToRadio(toHex(carol.publicKey));
    // Telemetry permissions ride along in the flags (bit 1 = base); the
    // favourite bit is set too.
    expect(radio.state.findContact(carol.publicKey)?.flags).toBe(0b0011);
  });
});

describe('setContactTelemetryPerms', () => {
  test('writes the permission bits, keeping the favourite bit', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });
    await session.setContactFavourite(toHex(alice.publicKey), true);
    events.clear();

    await expect(session.setContactTelemetryPerms(keyOf(alice), { base: true, loc: false, env: true })).resolves.toBe(true);

    // bit 0 favourite, bit 1 base, bit 2 location, bit 3 environment
    expect(radio.state.findContact(alice.publicKey)?.flags).toBe(0b1011);
    expect(session.state.getContact(keyOf(alice))).toMatchObject({
      favourite: true,
      telemetryPerms: { base: true, loc: false, env: true },
    });
    expect(events.of('contactUpserted').at(-1)?.[0].telemetryPerms).toEqual({ base: true, loc: false, env: true });

    // A bare public key works too.
    await expect(
      session.setContactTelemetryPerms(toHex(alice.publicKey), { base: false, loc: true, env: false }),
    ).resolves.toBe(true);
    expect(radio.state.findContact(alice.publicKey)?.flags).toBe(0b0101);
  });

  test('a radio refusal resolves false and leaves state alone', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session, logs } = await connect({ radio, transport });
    refuseContactWrites(radio, ERR_CODE.TABLE_FULL);

    await expect(session.setContactTelemetryPerms(keyOf(alice), { base: true, loc: true, env: true })).resolves.toBe(false);
    expect(session.state.getContact(keyOf(alice))?.telemetryPerms).toEqual({ base: false, loc: false, env: false });
    expect(logs).toContainEqual({ level: 'warn', message: expect.stringMatching(/setContactTelemetryPerms not confirmed/) });
  });

  test('a dropped link resolves false without writing', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });
    transport.faults.disconnect();
    await settle(100);

    await expect(session.setContactTelemetryPerms(keyOf(alice), { base: true, loc: true, env: true })).resolves.toBe(false);
    expect(radio).not.toHaveReceivedCommand('ADD_UPDATE_CONTACT', undefined, { since: 'mark' });
  });

  test('an unknown key throws UnknownContactError', async ({ world, radio, transport }) => {
    const ghost = world.companion({ name: 'Ghost' });
    const { session } = await connect({ radio, transport });
    await expect(
      session.setContactTelemetryPerms(keyOf(ghost), { base: true, loc: false, env: false }),
    ).rejects.toBeInstanceOf(Errors.UnknownContactError);
  });
});

describe('setContactRemoteCli', () => {
  test('writes bit 4, keeping the favourite and telemetry bits', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });
    await session.setContactFavourite(toHex(alice.publicKey), true);
    await session.setContactTelemetryPerms(keyOf(alice), { base: true, loc: false, env: true });
    expect(session.state.getContact(keyOf(alice))?.remoteCliAllowed).toBe(false);
    events.clear();

    await expect(session.setContactRemoteCli(keyOf(alice), true)).resolves.toBe(true);

    expect(radio.state.findContact(alice.publicKey)?.flags).toBe(0b1_1011);
    expect(session.state.getContact(keyOf(alice))).toMatchObject({
      favourite: true,
      telemetryPerms: { base: true, loc: false, env: true },
      remoteCliAllowed: true,
    });
    expect(events.of('contactUpserted').at(-1)?.[0].remoteCliAllowed).toBe(true);
    expect(session.state.listDiscovered()).toEqual([expect.objectContaining({ remoteCliAllowed: true })]);

    // Revoking clears only bit 4; a bare public key works too.
    await expect(session.setContactRemoteCli(toHex(alice.publicKey), false)).resolves.toBe(true);
    expect(radio.state.findContact(alice.publicKey)?.flags).toBe(0b1011);
    expect(session.state.getContact(keyOf(alice))?.remoteCliAllowed).toBe(false);
  });

  test('the radio runs a remote CLI command only from a permitted contact', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });
    radio.frameLog.mark('connected');

    // Not permitted: the radio hands the command to the app and does not reply.
    alice.dm(radio, 'get name', { txtType: TXT_TYPE.CLI_COMMAND });
    await settle(3_000);
    expect(radio).toHavePushed('MSG_WAITING', undefined, { since: 'mark' });
    expect(alice.messages).toEqual([]);

    await session.setContactRemoteCli(keyOf(alice), true);
    alice.dm(radio, 'get name', { txtType: TXT_TYPE.CLI_COMMAND });
    await advanceUntil(() => alice.messages.length > 0, { what: 'the CLI reply' });
    expect(alice.messages).toEqual([
      expect.objectContaining({ txtType: TXT_TYPE.CLI_DATA, text: expect.stringContaining(radio.state.prefs.nodeName) }),
    ]);
  });

  test('a revoke overlapping another rewrite of the contact stays revoked', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });
    await session.setContactRemoteCli(keyOf(alice), true);

    // Each call rewrites the whole record. Run concurrently, the second must
    // start from the first one's result, not from the bits both read up front.
    await expect(
      Promise.all([
        session.setContactRemoteCli(keyOf(alice), false),
        session.setContactTelemetryPerms(keyOf(alice), { base: true, loc: false, env: false }),
        session.setContactFavourite(toHex(alice.publicKey), true),
        session.setContactPath(keyOf(alice), ''),
      ]),
    ).resolves.toEqual([true, true, undefined, undefined]);

    expect(radio.state.findContact(alice.publicKey)).toMatchObject({ flags: 0b0011, outPathLen: 0 });
    expect(session.state.getContact(keyOf(alice))).toMatchObject({
      favourite: true,
      telemetryPerms: { base: true, loc: false, env: false },
      remoteCliAllowed: false,
      hops: 0,
    });
    expect(session.state.listDiscovered()).toEqual([
      expect.objectContaining({
        favourite: true,
        remoteCliAllowed: false,
        telemetryPerms: { base: true, loc: false, env: false },
      }),
    ]);
  });

  test('a change queued before a restart does not run on the new session', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });
    await session.setContactRemoteCli(keyOf(alice), true);
    const granted = radio.frameLog.mark('granted');

    transport.faults.replyTo('ADD_UPDATE_CONTACT', { delay: 1_000 });
    const revoke = session.setContactRemoteCli(keyOf(alice), false);
    const regrant = session.setContactRemoteCli(keyOf(alice), true); // queued behind the revoke
    await settle(10);
    session.stop();
    session.start();

    await expect(revoke).resolves.toBe(false);
    await expect(regrant).resolves.toBe(false);
    await settle(3_000);
    // Only the revoke reached the radio.
    expect(radio.frameLog.since(granted).filter((f) => f.type === 'ADD_UPDATE_CONTACT' && f.dir === 'in')).toHaveLength(1);
    expect(radio.state.findContact(alice.publicKey)?.flags).toBe(0);
  });

  test('a change queued before a reconnect does not run on the new link', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });
    await session.setContactRemoteCli(keyOf(alice), true);
    const granted = radio.frameLog.mark('granted');

    transport.faults.replyTo('ADD_UPDATE_CONTACT', { delay: 1_000 });
    const revoke = session.setContactRemoteCli(keyOf(alice), false);
    const regrant = session.setContactRemoteCli(keyOf(alice), true); // queued behind the revoke
    const favourite = session.setContactFavourite(toHex(alice.publicKey), true).catch((e: unknown) => e);
    await settle(10);
    transport.faults.disconnect();
    await settle(0);
    transport.reconnect();
    await advanceUntil(() => session.getSyncProgress().phase === 'done', { what: 'the second handshake' });

    await expect(revoke).resolves.toBe(false);
    await expect(regrant).resolves.toBe(false);
    await expect(favourite).resolves.toEqual(new Error('the connection closed before the request was sent'));
    await settle(3_000);
    // Only the revoke reached the radio.
    expect(radio.frameLog.since(granted).filter((f) => f.type === 'ADD_UPDATE_CONTACT' && f.dir === 'in')).toHaveLength(1);
    expect(radio.state.findContact(alice.publicKey)?.flags).toBe(0);
    expect(session.state.getContact(keyOf(alice))?.remoteCliAllowed).toBe(false);
  });

  test('a radio refusal resolves false and leaves state alone', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session, logs } = await connect({ radio, transport });
    refuseContactWrites(radio, ERR_CODE.TABLE_FULL);

    await expect(session.setContactRemoteCli(keyOf(alice), true)).resolves.toBe(false);
    expect(session.state.getContact(keyOf(alice))?.remoteCliAllowed).toBe(false);
    expect(radio.state.findContact(alice.publicKey)?.flags).toBe(0);
    expect(logs).toContainEqual({ level: 'warn', message: expect.stringMatching(/setContactRemoteCli not confirmed/) });
  });

  test('an unknown key throws UnknownContactError', async ({ world, radio, transport }) => {
    const ghost = world.companion({ name: 'Ghost' });
    const { session } = await connect({ radio, transport });
    await expect(session.setContactRemoteCli(keyOf(ghost), true)).rejects.toBeInstanceOf(Errors.UnknownContactError);
  });
});

describe('remote CLI permission on a discovered-only node', () => {
  test.override({ mockRadioOptions: { radio: { prefs: { manualAddContacts: 1, autoaddConfig: 0 } } } });

  test('a discovered-only node gets the bit when it is added to the radio', async ({ world, radio, transport }) => {
    const carol = world.companion({ name: 'Carol' });
    const { session } = await connect({ radio, transport });
    radio.hears(carol);
    await settle(3_000);
    radio.frameLog.mark('Carol discovered');

    await expect(session.setContactRemoteCli(keyOf(carol), true)).resolves.toBe(true);
    expect(radio).not.toHaveReceivedCommand('ADD_UPDATE_CONTACT', undefined, { since: 'mark' });
    expect(session.state.listDiscovered()).toEqual([
      expect.objectContaining({ key: keyOf(carol), onRadio: false, remoteCliAllowed: true }),
    ]);

    await session.addContactToRadio(toHex(carol.publicKey));
    expect(radio.state.findContact(carol.publicKey)?.flags).toBe(0x10);
  });

  test('a revoke issued while the add is in flight reaches the radio', async ({ world, radio, transport }) => {
    const carol = world.companion({ name: 'Carol' });
    const { session } = await connect({ radio, transport });
    radio.hears(carol);
    await settle(3_000);
    await session.setContactRemoteCli(keyOf(carol), true);

    await Promise.all([session.addContactToRadio(toHex(carol.publicKey)), session.setContactRemoteCli(keyOf(carol), false)]);

    expect(radio.state.findContact(carol.publicKey)?.flags).toBe(0);
    expect(session.state.getContact(keyOf(carol))?.remoteCliAllowed).toBe(false);
  });
});

describe('setContactPreferDirect', () => {
  test('is local only', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });
    events.clear();

    session.setContactPreferDirect(keyOf(alice), true);

    expect(session.state.getContact(keyOf(alice))).toMatchObject({ preferDirect: true });
    expect(events.of('contactUpserted')).toEqual([[expect.objectContaining({ key: keyOf(alice), preferDirect: true })]]);
    await settle(1_000);
    expect(radio.frames.filter((f) => f.seq > (radio.frameLog.lastMark?.seq ?? 0) && f.dir === 'in')).toEqual([]);
    // A later radio refresh of the contact keeps the app-side flag.
    await session.setContactFavourite(toHex(alice.publicKey), true);
    expect(session.state.getContact(keyOf(alice))).toMatchObject({ preferDirect: true, favourite: true });
  });

  test('an unknown contact throws', async ({ world, radio, transport }) => {
    const ghost = world.companion({ name: 'Ghost' });
    const { session } = await connect({ radio, transport });
    expect(() => session.setContactPreferDirect(keyOf(ghost), true)).toThrow(/unknown contact/);
  });
});

describe('setContactPath and resetContactPath', () => {
  test('a manual path goes to the radio, and reset drops it back to flood', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    world.link(hill, alice, { snr: 4, rssi: -101 });
    radio.knows(alice, hill);
    const { session } = await connect({ radio, transport });
    const viaHill = toHex(hill.publicKey.subarray(0, 1));

    await session.setContactPath(keyOf(alice), viaHill);

    const stored = radio.state.findContact(alice.publicKey);
    expect([stored?.outPathLen, toHex(stored?.outPath ?? new Uint8Array())]).toEqual([1, viaHill]);
    expect(session.state.getContact(keyOf(alice))).toMatchObject({
      outPathHex: viaHill,
      outPathHashSize: 1,
      hops: 1,
      pathManual: true,
    });
    expect(session.state.discovered.get(toHex(alice.publicKey))).toMatchObject({
      out_path_len: 1,
      out_path_hex: viaHill,
    });

    await session.resetContactPath(keyOf(alice));

    expect(radio).toHaveReceivedCommand('RESET_PATH', { publicKey: alice.publicKey });
    expect(radio.state.findContact(alice.publicKey)).toMatchObject({ outPathLen: 0xff });
    expect(session.state.getContact(keyOf(alice))).toMatchObject({ outPathHex: undefined, hops: undefined });
    expect(session.state.discovered.get(toHex(alice.publicKey))).toMatchObject({ out_path_len: 0xff });
  });

  test('an empty path is zero-hop direct, not flood', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });

    await session.setContactPath(keyOf(alice), '', { manual: false, preferDirect: true });

    expect(radio.state.findContact(alice.publicKey)).toMatchObject({ outPathLen: 0 });
    expect(session.state.getContact(keyOf(alice))).toMatchObject({
      hops: 0,
      outPathHex: undefined,
      pathManual: false,
      preferDirect: true,
    });
  });

  test('a malformed path or an unknown contact throws before anything is sent', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const ghost = world.companion({ name: 'Ghost' });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });

    await expect(session.setContactPath(keyOf(alice), 'abc')).rejects.toThrow(/even-length/);
    await expect(session.setContactPath(keyOf(ghost), 'ab')).rejects.toThrow(/unknown contact/);
    await expect(session.resetContactPath(keyOf(ghost))).rejects.toThrow(/unknown contact/);
    expect(radio).not.toHaveReceivedCommand('ADD_UPDATE_CONTACT', undefined, { since: 'mark' });
    expect(radio).not.toHaveReceivedCommand('RESET_PATH', undefined, { since: 'mark' });
  });

  test('setContactPath refused by the radio rejects with ProtocolError', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });
    refuseContactWrites(radio, ERR_CODE.TABLE_FULL);

    await expect(session.setContactPath(keyOf(alice), 'ab')).rejects.toBeInstanceOf(Errors.ProtocolError);
    expect(session.state.getContact(keyOf(alice))?.outPathHex).toBeUndefined();
  });

  test('resetContactPath for a contact the radio no longer holds rejects with NOT_FOUND', async ({
    world,
    radio,
    transport,
  }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });
    await session.setContactPath(keyOf(alice), toHex(hill.publicKey.subarray(0, 1)));
    // The radio loses the contact behind the session's back (another client,
    // a factory reset of the contacts file, …).
    const entry = radio.state.findContact(alice.publicKey);
    if (entry) radio.state.removeContact(entry);

    const err = await session.resetContactPath(keyOf(alice)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect(err).toMatchObject({ errorCode: ERR_CODE.NOT_FOUND });
    // Local state is untouched: the session still has the manual path.
    expect(session.state.getContact(keyOf(alice))?.outPathHex).toBe(toHex(hill.publicKey.subarray(0, 1)));
  });
});

describe('getContactByKey', () => {
  test('returns the radio record, or null for a key it does not hold', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice', location: { lat: 47.61, lon: -122.33 } });
    const ghost = world.companion({ name: 'Ghost' });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });

    const found = session.getContactByKey(toHex(alice.publicKey));
    const missing = session.getContactByKey(toHex(ghost.publicKey));
    await settle(100);

    await expect(found).resolves.toMatchObject({
      publicKeyHex: toHex(alice.publicKey),
      name: 'Alice',
      type: 1,
      flags: 0,
      outPathLen: 0xff,
      gpsLat: 47.61,
      gpsLon: -122.33,
    });
    await expect(missing).resolves.toBeNull();
    expect(radio).toHaveReceivedCommand('GET_CONTACT_BY_KEY', { publicKey: ghost.publicKey });
  });
});

// A RESP_CONTACT names its key but not its request, so a lookup and a
// GET_CONTACTS walk never run at the same time (#116). The mock writes a walk's
// frames all at once (firmware streams them from its main loop), so it can't put
// a lookup's answer in the middle of a walk; these check the ordering instead.
describe('getContactByKey and contact list walks', () => {
  test('a lookup made while a walk is in flight is written once the walk is over', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });

    transport.faults.replyTo('GET_CONTACTS', { delay: 2_000 }); // keep the walk in flight
    const walk = session.getContacts();
    await settle(100);
    const lookup = session.getContactByKey(toHex(alice.publicKey));
    await settle(1_000);
    expect(radio).not.toHaveReceivedCommand('GET_CONTACT_BY_KEY');

    await settle(1_000); // the walk's frames arrive
    expect((await walk).map((c) => c.name)).toEqual(['Alice']);
    await settle(100);
    await expect(lookup).resolves.toMatchObject({ name: 'Alice' });
    expect(radio).toHaveReceivedCommand('GET_CONTACT_BY_KEY', { publicKey: alice.publicKey });
  });

  test("a walk waits for a timed-out lookup's late answer, and no tombstone outlives it", async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    const ghost = world.companion({ name: 'Ghost' });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });

    transport.faults.replyTo('GET_CONTACT_BY_KEY', { delay: 7_000 }); // past the 5 s timeout
    const lookup = session.getContactByKey(toHex(alice.publicKey));
    await settle(5_000);
    await expect(lookup).resolves.toBeNull();

    const mark = radio.frameLog.lastSeq;
    const walk = session.getContacts();
    await settle(1_000);
    expect(radio.frames.filter((f) => f.seq > mark && f.type === 'GET_CONTACTS')).toEqual([]);
    // The late RESP_CONTACT clears the tombstone, and the walk goes.
    await settle(1_500);
    expect(radio).toHaveReceivedCommand('GET_CONTACTS');
    expect((await walk).map((c) => c.name)).toEqual(['Alice']);

    // A later command gets its own NOT_FOUND rather than timing out.
    await expect(session.removeContactFromRadio(toHex(ghost.publicKey))).resolves.toBeUndefined();
  });
});

describe('find* lookups', () => {
  test.override({
    mockRadioOptions: {
      radio: { channels: ['Public', { name: 'Ops', secret: '00112233445566778899aabbccddeeff' }, '#mesh'] },
    },
  });

  test('read the synced contacts and channels', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    radio.knows(alice, hill);
    const { session } = await connect({ radio, transport });
    const aliceHex = toHex(alice.publicKey);

    expect(session.findContactByName('Alice')?.key).toBe(keyOf(alice));
    expect(session.findContactByName('alice')).toBeNull();
    expect(session.findContactByPublicKeyPrefix(aliceHex.slice(0, 8).toUpperCase())?.key).toBe(keyOf(alice));
    expect(session.findContactByPublicKeyPrefix(toHex(hill.publicKey).slice(0, 12))?.name).toBe('Hilltop');
    expect(session.findContactByPublicKeyPrefix('')).toBeNull();

    expect(session.findChannelByName('Ops')).toMatchObject({ idx: 1, kind: 'private' });
    expect(session.findChannelByName('#mesh')).toMatchObject({ idx: 2, kind: 'hashtag' });
    expect(session.findChannelByName('Nope')).toBeNull();
    expect(session.findChannelBySecret('00112233445566778899AABBCCDDEEFF')).toMatchObject({ name: 'Ops' });
    expect(session.findChannelBySecret('ff')).toBeNull();
  });

  test('see a contact added mid-session', async ({ world, radio, transport }) => {
    const bob = world.companion({ name: 'Bob' });
    const { session } = await connect({ radio, transport });
    expect(session.findContactByName('Bob')).toBeNull();

    radio.hears(bob);
    await advanceUntil(() => session.findContactByName('Bob') !== null, { what: 'Bob by name' });
    expect(session.findContactByPublicKeyPrefix(toHex(bob.publicKey).slice(0, 6))?.name).toBe('Bob');
  });
});

describe('the discovered pool', () => {
  test.override({ mockRadioOptions: { radio: { prefs: { manualAddContacts: 1, autoaddConfig: 0 } } } });

  test('holds synced contacts and refused adverts, and tracks which are on the radio', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    const carol = world.companion({ name: 'Carol' });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });

    // After the handshake: Alice, on the radio, never heard live.
    expect(session.state.listDiscovered()).toEqual([
      expect.objectContaining({ key: keyOf(alice), onRadio: true, lastHeardMs: undefined }),
    ]);
    expect(events.of('discovered').at(-1)?.[0]).toEqual(session.state.listDiscovered());

    radio.hears(carol);
    await settle(3_000);
    const byKey = () => new Map(session.state.listDiscovered().map((d) => [d.key, d]));
    expect(byKey().get(keyOf(carol))).toMatchObject({ onRadio: false, firstHeardMs: expect.any(Number) });
    expect(session.state.getContacts().map((c) => c.name)).toEqual(['Alice']);

    await session.addContactToRadio(toHex(carol.publicKey));
    await session.removeContactFromRadio(toHex(alice.publicKey));
    await settle(3_000); // the re-walk after the add

    expect(byKey().get(keyOf(alice))).toMatchObject({ onRadio: false });
    expect(byKey().get(keyOf(carol))).toMatchObject({ onRadio: true });
    expect(session.state.getContacts().map((c) => c.name)).toEqual(['Carol']);
    expect(events.of('discovered').at(-1)?.[0]).toEqual(session.state.listDiscovered());
  });
});
