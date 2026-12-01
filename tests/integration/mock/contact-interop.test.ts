import { ERR_CODE, encodePacket, toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { Errors } from '../../../src/index.js';
import { commandsSinceMark, recordHeard } from './support/frames';
import { advanceUntil, connect, keyOf, settle, test } from './support/mockRadio';

// Contacts as advert blobs: share (re-broadcast zero-hop), export and import.
// Firmware: CMD_SHARE_CONTACT / CMD_EXPORT_CONTACT / CMD_IMPORT_CONTACT in
// upstream examples/companion_radio/MyMesh.cpp, with shareContactZeroHop /
// exportContact / importContact in src/helpers/BaseChatMesh.cpp.

describe('shareContact', () => {
  test("re-broadcasts the contact's advert zero-hop to the neighbours only", async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    world.link(hill, bob, { snr: 4, rssi: -101 });
    radio.knows(alice);
    const heardByHill = recordHeard(world, hill);
    const heardByBob = recordHeard(world, bob);
    const { session } = await connect({ radio, transport });

    await session.shareContact(toHex(alice.publicKey));
    await settle(5_000);

    expect(radio).toHaveReceivedCommand('SHARE_CONTACT', { publicKey: alice.publicKey });
    // Zero-hop with transport codes {0, 0}: TRANSPORT_DIRECT, empty path.
    expect(radio).toHaveSentOnAir('ADVERT', { routeType: 'TRANSPORT_DIRECT', hops: 0 });
    expect(heardByHill.map((e) => [e.from, e.payloadType])).toEqual([[radio.id, 'ADVERT']]);
    expect(hill).not.toHaveSentOnAir('ADVERT');
    expect(heardByBob).toEqual([]);
    // The packet on air is Alice's own signed advert, not the radio's.
    const shared = world.onAir.filter((e) => e.from === radio.id && e.payloadType === 'ADVERT');
    expect(shared).toHaveLength(1);
    expect(toHex(shared[0].raw)).toContain(toHex(alice.publicKey));
  });

  test('a contact the radio does not hold rejects with NOT_FOUND', async ({ world, radio, transport }) => {
    const ghost = world.companion({ name: 'Ghost' });
    const { session } = await connect({ radio, transport });

    const err = await session.shareContact(toHex(ghost.publicKey)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect(err).toMatchObject({ errorCode: ERR_CODE.NOT_FOUND });
    expect(world.onAir).toEqual([]);
  });

  test('a malformed key throws before anything is sent', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(session.shareContact('abcd')).rejects.toThrow();
    expect(commandsSinceMark(radio, 'SHARE_CONTACT')).toEqual([]);
  });
});

describe('exportContact', () => {
  test('with no key, exports the radio own advert', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    const blob = session.exportContact();
    await settle(100);

    expect(radio).toHaveReceivedCommand('EXPORT_CONTACT', { publicKey: undefined });
    await expect(blob).resolves.toEqual(expect.stringContaining(toHex(radio.publicKey)));
  });

  test('with a key, exports the stored advert of that contact', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });

    const blob = await session.exportContact(toHex(alice.publicKey));

    const stored = radio.state.findContact(alice.publicKey)?.advertPacket;
    expect(stored).toBeDefined();
    expect(blob).toBe(toHex(stored ?? new Uint8Array()));
  });

  test('a contact the radio does not hold resolves null', async ({ world, radio, transport }) => {
    const ghost = world.companion({ name: 'Ghost' });
    const { session } = await connect({ radio, transport });
    await expect(session.exportContact(toHex(ghost.publicKey))).resolves.toBeNull();
    expect(radio).toHaveReceivedCommand('EXPORT_CONTACT', { publicKey: ghost.publicKey });
  });
});

describe('importContact', () => {
  test('an exported blob, imported after the contact was removed, brings it back', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice', location: { lat: 47.61, lon: -122.33 } });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });
    const blob = await session.exportContact(toHex(alice.publicKey));
    expect(blob).not.toBeNull();
    await session.removeContactFromRadio(toHex(alice.publicKey));
    expect(session.state.getContact(keyOf(alice))).toBeNull();
    events.clear();

    await session.importContact(blob ?? '');
    await advanceUntil(() => session.state.getContact(keyOf(alice)) !== null, { what: 'Alice back in the contacts' });

    expect(radio).toHaveReceivedCommand('IMPORT_CONTACT');
    // Processed as if heard: auto-added, PUSH_ADVERT, then the session fetches it.
    expect(radio).toHavePushed('ADVERT', { publicKey: alice.publicKey });
    expect(radio.state.findContact(alice.publicKey)).toMatchObject({ name: 'Alice' });
    expect(session.state.getContact(keyOf(alice))).toMatchObject({ name: 'Alice', gpsLat: 47.61, gpsLon: -122.33 });
    expect(session.state.discovered.get(toHex(alice.publicKey))).toMatchObject({ on_radio: 1 });
  });

  test("a node's advert the radio never heard imports as a new contact", async ({ world, radio, transport }) => {
    const dave = world.companion({ name: 'Dave', location: { lat: -33.87, lon: 151.21 } });
    const { session, events } = await connect({ radio, transport });
    const advert = dave.buildAdvert();
    if (!advert) throw new Error('no advert');

    await session.importContact(toHex(encodePacket(advert.packet)));
    await advanceUntil(() => session.state.getContact(keyOf(dave)) !== null, { what: 'Dave in the contacts' });

    expect(session.state.getContact(keyOf(dave))).toMatchObject({ name: 'Dave', kind: 'chat', gpsLat: -33.87 });
    expect(events.of('contactDiscovered')).toEqual([[{ key: keyOf(dave), name: 'Dave', kind: 'chat' }]]);
    // Nothing went on air: an import is a local loop-back.
    expect(world.onAir).toEqual([]);
  });

  test('importing the radio own export stores nothing', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const self = await session.exportContact();
    // Importing our own advert is ignored by firmware (it is from self), so
    // the radio says OK and stores nothing.
    await expect(session.importContact(self ?? '')).resolves.toBeUndefined();
    await settle(1_000);
    expect(radio.state.contacts).toEqual([]);
    expect(session.state.getContacts()).toEqual([]);
  });

  test('a blob that is not an advert rejects with ILLEGAL_ARG', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    // A well-formed flood TXT_MSG packet (header 0x09, empty path), long
    // enough to pass the 98-byte minimum.
    const notAnAdvert = `0900${'00'.repeat(97)}`;

    const err = await session.importContact(notAnAdvert).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect(err).toMatchObject({ errorCode: ERR_CODE.ILLEGAL_ARG });
    expect(radio).toHaveReceivedCommand('IMPORT_CONTACT');
  });

  test('a blob under 98 bytes throws before anything is sent', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(session.importContact('11'.repeat(40))).rejects.toThrow(/need ≥98/);
    expect(commandsSinceMark(radio, 'IMPORT_CONTACT')).toEqual([]);
  });
});
