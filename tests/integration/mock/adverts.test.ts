import { AUTO_ADD, toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { commandsSinceMark, outTypesSinceMark, recordHeard } from './support/frames';
import { advanceUntil, connect, keyOf, settle, test } from './support/mockRadio';

// Adverts heard by the radio mid-session, one test per row of the mock's
// `knows` / `hears` table, asserted on what the session ends up holding. Then
// the radio's own advert (sendSelfAdvert) and the auto-add config the radio
// applies to adverts.
//
// Firmware: BaseChatMesh::onAdvertRecv (upstream src/helpers/BaseChatMesh.cpp)
// decides; MyMesh::onDiscoveredContact pushes PUSH_ADVERT (0x80) for a stored
// contact and PUSH_NEW_ADVERT (0x8A, full record) for one it did not store.

describe('auto-add: a new node is stored', () => {
  test('PUSH_ADVERT, then the session fetches the record and adds the contact', async ({ world, radio, transport }) => {
    const bob = world.companion({ name: 'Bob', location: { lat: 47.6, lon: -122.3 } });
    const { session, events } = await connect({ radio, transport });
    events.clear();

    radio.hears(bob);
    await advanceUntil(() => session.state.getContact(keyOf(bob)) !== null, { what: 'Bob in the contacts' });

    expect(radio).toHavePushed('ADVERT', { publicKey: bob.publicKey });
    expect(radio).not.toHavePushed('NEW_ADVERT');
    expect(radio).toHaveReceivedCommand('GET_CONTACT_BY_KEY', { publicKey: bob.publicKey });
    expect(session.state.getContact(keyOf(bob))).toMatchObject({
      name: 'Bob',
      kind: 'chat',
      gpsLat: 47.6,
      gpsLon: -122.3,
      favourite: false,
      lastSeenMs: Date.now(),
    });
    expect(events.of('contactDiscovered')).toEqual([[{ key: keyOf(bob), name: 'Bob', kind: 'chat' }]]);
    expect(events.of('contactUpserted').map(([c]) => c.key)).toEqual([keyOf(bob)]);
    expect(events.of('contactObserved')).toEqual([[expect.objectContaining({ name: 'Bob' }), 'advert']]);
    expect(session.state.discovered.get(toHex(bob.publicKey))).toMatchObject({ on_radio: 1, name: 'Bob' });
  });

  test('a repeater heard by flood is added with its kind', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    const far = world.repeater({ name: 'Far Hill' });
    const { session } = await connect({ radio, transport });

    radio.hears(far, { via: [hill], snr: 4, rssi: -101 });
    await advanceUntil(() => session.state.getContact(keyOf(far)) !== null, { what: 'Far Hill in the contacts' });

    expect(session.state.getContact(keyOf(far))).toMatchObject({ name: 'Far Hill', kind: 'repeater' });
    expect(radio.state.findContact(far.publicKey)).toBeDefined();
  });
});

describe('manual add: a new node is reported, not stored', () => {
  test.override({ mockRadioOptions: { radio: { prefs: { manualAddContacts: 1, autoaddConfig: 0 } } } });

  test('PUSH_NEW_ADVERT lands in the discovered pool only', async ({ world, radio, transport }) => {
    const carol = world.companion({ name: 'Carol', location: { lat: 51.5, lon: -0.12 } });
    const { session, events } = await connect({ radio, transport });
    events.clear();

    radio.hears(carol);
    await settle(3_000);

    expect(radio).toHavePushed('NEW_ADVERT', { name: 'Carol', publicKey: carol.publicKey });
    expect(radio.state.findContact(carol.publicKey)).toBeUndefined();
    expect(session.state.getContact(keyOf(carol))).toBeNull();
    expect(session.state.listDiscovered()).toEqual([
      expect.objectContaining({
        key: keyOf(carol),
        name: 'Carol',
        kind: 'chat',
        onRadio: false,
        gpsLat: 51.5,
        gpsLon: -0.12,
        lastHeardMs: expect.any(Number),
      }),
    ]);
    expect(events.of('contactDiscovered')).toEqual([[{ key: keyOf(carol), name: 'Carol', kind: 'chat' }]]);
    expect(events.of('contactObserved')).toEqual([[expect.objectContaining({ name: 'Carol' }), 'advert']]);
    expect(events.of('contactUpserted')).toEqual([]);
    expect(
      events
        .of('discovered')
        .at(-1)?.[0]
        .map((d) => d.key),
    ).toEqual([keyOf(carol)]);
  });

  // The handshake reads GET_AUTOADD_CONFIG, so the session gates its "radio
  // should have stored this, walk the contacts" resync on the radio's flags
  // rather than DEFAULT_AUTO_ADD_CONFIG (every type on, overwrite on).
  // Firmware's default is `autoadd_config = 0` (upstream
  // examples/companion_radio/NodePrefs.h:38): the radio here refuses chat
  // nodes, so a Carol advert must not send GET_CONTACTS.
  test('after the handshake, a refused type starts no contacts walk', async ({ world, radio, transport }) => {
    const carol = world.companion({ name: 'Carol' });
    const { session } = await connect({ radio, transport });
    expect(session.state.getAutoAddConfig()).toMatchObject({ manualAddContacts: 1, chat: false });

    radio.hears(carol);
    await settle(5_000);

    expect(radio).toHavePushed('NEW_ADVERT', { name: 'Carol' });
    expect(commandsSinceMark(radio, 'GET_CONTACTS')).toEqual([]);
  });

  test('with the radio auto-add config read back, a refused type starts no contacts walk', async ({
    world,
    radio,
    transport,
  }) => {
    const carol = world.companion({ name: 'Carol' });
    const { session } = await connect({ radio, transport });
    await session.requestAutoAddConfig();
    await settle(100);
    expect(session.state.getAutoAddConfig()).toMatchObject({ manualAddContacts: 1, chat: false });
    radio.frameLog.mark('auto-add config read');

    radio.hears(carol);
    await settle(5_000);

    expect(radio).toHavePushed('NEW_ADVERT', { name: 'Carol' });
    expect(commandsSinceMark(radio, 'GET_CONTACTS')).toEqual([]);
  });

  test('a type with its auto-add bit set is still stored', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    radio.state.prefs.autoaddConfig = AUTO_ADD.REPEATER;
    const { session } = await connect({ radio, transport });

    radio.hears(hill);
    await advanceUntil(() => session.state.getContact(keyOf(hill)) !== null, { what: 'Hilltop in the contacts' });
    expect(radio).toHavePushed('ADVERT', { publicKey: hill.publicKey });
  });
});

describe('table full, AUTO_ADD_OVERWRITE_OLDEST set', () => {
  test.override({
    mockRadioOptions: { radio: { limits: { maxContacts: 2 }, prefs: { autoaddConfig: AUTO_ADD.OVERWRITE_OLDEST } } },
  });

  test('the oldest contact is evicted and the new one takes its slot', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    const dave = world.companion({ name: 'Dave' });
    radio.knows(alice);
    await settle(2_000); // Bob's lastmod is newer than Alice's
    radio.knows(bob);
    const { session, events } = await connect({ radio, transport });
    events.clear();

    radio.hears(dave);
    await advanceUntil(() => session.state.getContact(keyOf(dave)) !== null, { what: 'Dave in the contacts' });

    expect(outTypesSinceMark(radio).filter((t) => t === 'CONTACT_DELETED' || t === 'ADVERT')).toEqual([
      'CONTACT_DELETED',
      'ADVERT',
    ]);
    expect(radio).toHavePushed('CONTACT_DELETED', { publicKey: alice.publicKey });
    expect(events.of('contactEvicted')).toEqual([['Alice']]);
    expect(events.of('contactRemoved')).toEqual([[keyOf(alice)]]);
    expect(session.state.getContacts().map((c) => c.name)).toEqual(['Bob', 'Dave']);
    expect(session.state.discovered.get(toHex(alice.publicKey))).toMatchObject({ on_radio: 0 });
  });

  test('a favourite is skipped for the oldest non-favourite', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    const dave = world.companion({ name: 'Dave' });
    radio.knows(alice);
    await settle(2_000);
    radio.knows(bob);
    const { session, events } = await connect({ radio, transport });
    await session.setContactFavourite(toHex(alice.publicKey), true);
    events.clear();

    radio.hears(dave);
    await advanceUntil(() => session.state.getContact(keyOf(dave)) !== null, { what: 'Dave in the contacts' });

    expect(radio).toHavePushed('CONTACT_DELETED', { publicKey: bob.publicKey });
    expect(events.of('contactEvicted')).toEqual([['Bob']]);
    expect(session.state.getContacts().map((c) => [c.name, c.favourite])).toEqual([
      ['Alice', true],
      ['Dave', false],
    ]);
  });
});

describe('table full, no overwrite', () => {
  test.override({ mockRadioOptions: { radio: { limits: { maxContacts: 1 } } } });

  test('PUSH_NEW_ADVERT and PUSH_CONTACTS_FULL: reported, not stored', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const dave = world.companion({ name: 'Dave' });
    radio.knows(alice);
    const { session, events, logs } = await connect({ radio, transport });
    events.clear();

    radio.hears(dave);
    await settle(5_000);

    expect(radio).toHavePushed('NEW_ADVERT', { name: 'Dave' });
    expect(radio).toHavePushed('CONTACTS_FULL');
    expect(radio).not.toHavePushed('CONTACT_DELETED');
    expect(events.of('contactsFull')).toHaveLength(1);
    expect(logs).toContainEqual({ level: 'warn', message: expect.stringMatching(/contact store is full/) });
    expect(session.state.getContacts().map((c) => c.name)).toEqual(['Alice']);
    expect(session.state.discovered.get(toHex(dave.publicKey))).toMatchObject({ on_radio: 0, name: 'Dave' });
    expect(events.of('contactDiscovered')).toEqual([[{ key: keyOf(dave), name: 'Dave', kind: 'chat' }]]);
  });

  test('every contact a favourite: overwrite has nothing to evict', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const dave = world.companion({ name: 'Dave' });
    radio.knows(alice);
    radio.state.prefs.autoaddConfig = AUTO_ADD.OVERWRITE_OLDEST;
    const { session, events } = await connect({ radio, transport });
    await session.setContactFavourite(toHex(alice.publicKey), true);
    events.clear();

    radio.hears(dave);
    await settle(5_000);

    expect(radio).toHavePushed('CONTACTS_FULL');
    expect(radio).not.toHavePushed('CONTACT_DELETED');
    expect(events.of('contactsFull')).toHaveLength(1);
    expect(events.of('contactEvicted')).toEqual([]);
    expect(session.state.getContacts().map((c) => c.name)).toEqual(['Alice']);
  });
});

describe('auto-add hop limit', () => {
  // autoadd_max_hops: 0 = no limit, 1 = direct only, N = up to N-1 hops
  // (upstream BaseChatMesh::onAdvertRecv compares getPathHashCount() >= max).
  test.override({ mockRadioOptions: { radio: { prefs: { autoaddMaxHops: 2 } } } });

  test('an advert from further than the limit is reported, not stored', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    const ridge = world.repeater({ name: 'Ridge' });
    const erin = world.companion({ name: 'Erin' });
    const { session, events } = await connect({ radio, transport });
    events.clear();

    radio.hears(erin, { via: [ridge, hill] });
    await settle(3_000);

    expect(radio).toHavePushed('NEW_ADVERT', { name: 'Erin' });
    expect(session.state.getContact(keyOf(erin))).toBeNull();
    expect(session.state.discovered.get(toHex(erin.publicKey))).toMatchObject({ on_radio: 0 });
    expect(events.of('contactDiscovered')).toHaveLength(1);
  });

  test('an advert within the limit is stored', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    const erin = world.companion({ name: 'Erin' });
    const { session } = await connect({ radio, transport });

    radio.hears(erin, { via: [hill] });
    await advanceUntil(() => session.state.getContact(keyOf(erin)) !== null, { what: 'Erin in the contacts' });
    expect(radio).toHavePushed('ADVERT', { publicKey: erin.publicKey });
  });
});

describe('an advert from a known contact', () => {
  test('updates name, location and last-seen without a new discovery', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice', location: { lat: 47.61, lon: -122.33 } });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });
    const before = session.state.getContact(keyOf(alice));
    expect(before).toMatchObject({ name: 'Alice', gpsLat: 47.61 });
    events.clear();

    await settle(10_000);
    alice.name = 'Alice (mobile)';
    alice.location = { lat: 47.7, lon: -122.4 };
    radio.hears(alice);
    await advanceUntil(() => session.state.getContact(keyOf(alice))?.name === 'Alice (mobile)', {
      what: 'the renamed contact',
    });

    expect(radio).toHavePushed('ADVERT', { publicKey: alice.publicKey });
    expect(radio).not.toHavePushed('NEW_ADVERT');
    expect(session.state.getContact(keyOf(alice))).toMatchObject({
      name: 'Alice (mobile)',
      gpsLat: 47.7,
      gpsLon: -122.4,
    });
    expect(session.state.getContact(keyOf(alice))?.lastSeenMs).toBeGreaterThan(before?.lastSeenMs ?? 0);
    expect(session.state.getContacts()).toHaveLength(1);
    expect(events.of('contactDiscovered')).toEqual([]);
    expect(events.of('contactObserved')).toEqual([[expect.objectContaining({ name: 'Alice (mobile)' }), 'advert']]);
    expect(session.state.discovered.get(toHex(alice.publicKey))).toMatchObject({
      name: 'Alice (mobile)',
      on_radio: 1,
    });
  });
});

describe('sendSelfAdvert', () => {
  test('flood: on air, relayed by a repeater and heard beyond it', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    world.link(hill, alice, { snr: 4, rssi: -101 });
    const heardByHill = recordHeard(world, hill);
    const heardByAlice = recordHeard(world, alice);
    const { session } = await connect({ radio, transport });

    await expect(session.sendSelfAdvert(true)).resolves.toEqual({ ok: true });
    await settle(5_000);

    expect(radio).toHaveReceivedCommand('SEND_SELF_ADVERT', { flood: true });
    expect(radio).toHaveSentOnAir('ADVERT', { routeType: 'FLOOD', hops: 0 });
    expect(hill).toHaveSentOnAir('ADVERT', { routeType: 'FLOOD', hops: 1 });
    expect(heardByHill.map((e) => [e.from, e.payloadType])).toContainEqual([radio.id, 'ADVERT']);
    expect(heardByAlice.map((e) => [e.from, e.payloadType])).toContainEqual([hill.id, 'ADVERT']);
  });

  test('zero-hop: heard by the neighbour only, not relayed', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    world.link(hill, alice, { snr: 4, rssi: -101 });
    const heardByHill = recordHeard(world, hill);
    const heardByAlice = recordHeard(world, alice);
    const { session } = await connect({ radio, transport });

    await expect(session.sendSelfAdvert(false)).resolves.toEqual({ ok: true });
    await settle(5_000);

    expect(radio).toHaveReceivedCommand('SEND_SELF_ADVERT', { flood: false });
    expect(radio).toHaveSentOnAir('ADVERT', { routeType: 'DIRECT', hops: 0 });
    expect(radio).not.toHaveSentOnAir('ADVERT', { routeType: 'FLOOD' });
    expect(hill).not.toHaveSentOnAir('ADVERT');
    expect(heardByHill.map((e) => e.payloadType)).toEqual(['ADVERT']);
    expect(heardByAlice).toEqual([]);
  });

  test('the default is flood', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(session.sendSelfAdvert()).resolves.toEqual({ ok: true });
    await settle(1_000);
    expect(radio).toHaveSentOnAir('ADVERT', { routeType: 'FLOOD' });
  });

  test('a dropped link resolves { ok: false } with the write error', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    transport.faults.disconnect();
    await settle(100);

    const result = await session.sendSelfAdvert(true);
    expect(result.ok).toBe(false);
    expect(result.error).toEqual(expect.any(String));
    expect(radio).not.toHaveReceivedCommand('SEND_SELF_ADVERT');
  });
});

describe('auto-add config', () => {
  test.override({
    mockRadioOptions: {
      radio: {
        prefs: { manualAddContacts: 1, autoaddConfig: AUTO_ADD.CHAT | AUTO_ADD.SENSOR, autoaddMaxHops: 3 },
      },
    },
  });

  test('requestAutoAddConfig reads the radio flags and hop limit into state', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    await session.requestAutoAddConfig();
    await settle(100);

    expect(radio).toHaveReceivedCommand('GET_AUTOADD_CONFIG');
    const expected = {
      chat: true,
      repeater: false,
      room: false,
      sensor: true,
      overwriteOldest: false,
      radioMaxHops: 3,
      manualAddContacts: 1,
    };
    expect(session.state.getAutoAddConfig()).toMatchObject(expected);
    expect(events.of('autoAddConfig')).toEqual([[expect.objectContaining(expected)]]);
  });

  test('setAutoAddConfig writes the flags and hop limit the radio then applies', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    const { session } = await connect({ radio, transport });

    await expect(
      session.setAutoAddConfig({
        chat: true,
        repeater: true,
        room: false,
        sensor: false,
        overwriteOldest: true,
        radioMaxHops: 5,
      }),
    ).resolves.toBe(true);

    expect(radio).toHaveReceivedCommand('SET_AUTOADD_CONFIG', {
      config: AUTO_ADD.OVERWRITE_OLDEST | AUTO_ADD.CHAT | AUTO_ADD.REPEATER,
      maxHops: 5,
    });
    expect(radio.state.prefs).toMatchObject({
      autoaddConfig: AUTO_ADD.OVERWRITE_OLDEST | AUTO_ADD.CHAT | AUTO_ADD.REPEATER,
      autoaddMaxHops: 5,
    });

    // The repeater bit is on now, so the radio stores a repeater it hears.
    radio.hears(hill);
    await advanceUntil(() => session.state.getContact(keyOf(hill)) !== null, { what: 'Hilltop in the contacts' });
  });

  test('setAutoAddConfig without radioMaxHops keeps the radio hop limit', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(
      session.setAutoAddConfig({ chat: false, repeater: false, room: false, sensor: false, overwriteOldest: false }),
    ).resolves.toBe(true);
    expect(radio.state.prefs).toMatchObject({ autoaddConfig: 0, autoaddMaxHops: 3 });
  });

  // Firmware stores `min(cmd_frame[2], 64)` (upstream
  // examples/companion_radio/MyMesh.cpp:2026), and the session reads back
  // what the radio stored, not what it sent.
  test('the radio clamps a hop limit above 64', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await session.setAutoAddConfig({
      chat: true,
      repeater: true,
      room: true,
      sensor: true,
      overwriteOldest: false,
      radioMaxHops: 200,
    });
    await session.requestAutoAddConfig();
    await settle(100);
    expect(session.state.getAutoAddConfig().radioMaxHops).toBe(64);
  });

  test('a dropped link: set resolves false, request sends nothing', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    transport.faults.disconnect();
    await settle(100);

    await expect(
      session.setAutoAddConfig({ chat: true, repeater: true, room: true, sensor: true, overwriteOldest: true }),
    ).resolves.toBe(false);
    await expect(session.requestAutoAddConfig()).resolves.toBeUndefined();
    expect(commandsSinceMark(radio, 'SET_AUTOADD_CONFIG')).toEqual([]);
    expect(commandsSinceMark(radio, 'GET_AUTOADD_CONFIG')).toEqual([]);
  });
});
