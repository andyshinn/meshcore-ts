import { type MockRadio, toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { type Ports, Protocol } from '../../../src/index.js';
import { advanceUntil, connect, keyOf, type RecordedEvent, test } from './support/mockRadio';

// The RX log: every packet the radio hears reaches the session as a
// PUSH_LOG_RX_DATA carrying the exact on-air bytes, surfaced as a `rawPacket`
// event. The mock's packets are real (encrypted, signed), so these bytes go
// through the library's own on-air decoder and channel decryption and must
// come out as what the world sent.

const OPS_SECRET = '00112233445566778899aabbccddeeff';

const hashOf = (node: { publicKey: Uint8Array }) => toHex(node.publicKey.subarray(0, 1));

type RawPacket = Parameters<Ports.EventMap['rawPacket']>[0];

/** The session's `rawPacket` events from the RX log, decoded. */
function heard(all: RecordedEvent[]) {
  return all
    .filter((e) => e.name === 'rawPacket')
    .map((e) => e.args[0] as RawPacket)
    .filter((p) => p.source === 'log_rx')
    .map((p) => ({ ...p, packet: Protocol.decodeOnAirPacket(p.hex) }));
}

/** Hex of every LOG_RX_DATA the radio pushed. */
function rxLogPushes(radio: MockRadio): string[] {
  return radio.frameLog.ofType('LOG_RX_DATA', 'out').map((f) => toHex((f.frame as { raw: Uint8Array }).raw));
}

describe('RX log', () => {
  test.override({
    mockRadioOptions: { radio: { name: 'Base', channels: ['Public', { name: 'Ops', secret: OPS_SECRET }] } },
  });

  test('a relayed channel post decodes and decrypts to what Alice sent', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice', channels: ['Public', { name: 'Ops', secret: OPS_SECRET }] });
    const hill = world.repeater({ name: 'Hilltop' });
    world.link(alice, hill, { snr: 6, rssi: -95 });
    world.link(hill, radio, { snr: 9, rssi: -70 });
    const { session, events } = await connect({ radio, transport });
    events.clear();
    const channels = session.state.getChannels();
    const publicSecret = channels.find((c) => c.name === 'Public')?.secretHex ?? '';
    const opsSecret = channels.find((c) => c.name === 'Ops')?.secretHex ?? '';

    const sentAt = alice.rtc.now();
    alice.channelPost({ name: 'Ops', secret: OPS_SECRET }, 'meet at the ridge');
    await advanceUntil(() => heard(events.all).length > 0, { what: 'the RX log' });

    const relay = world.onAir.find((e) => e.from === hill.id);
    const [rx] = heard(events.all);
    expect(rx.hex).toBe(toHex(relay?.raw ?? new Uint8Array()));
    expect(rx).toMatchObject({ snr: 9, rssi: -70 });
    expect(rx.packet.payloadTypeName).toBe('GRP_TXT');
    expect(rx.packet.header).toMatchObject({
      routeType: Protocol.ROUTE_TYPE.FLOOD,
      hashCount: 1,
      hashSize: 1,
      pathHex: hashOf(hill),
    });
    expect(rx.packet.payload).toMatchObject({
      kind: Protocol.PayloadKind.GRP_TXT,
      channelHash: alice.channels[1].hash.toString(16).padStart(2, '0'),
    });

    const macAndCipher = rx.packet.header?.payload.subarray(1) ?? Buffer.alloc(0);
    expect(Protocol.decryptGrpTxt(opsSecret, macAndCipher)).toEqual({
      timestampUnix: sentAt,
      flags: 0,
      body: 'Alice: meet at the ridge',
    });
    // The MAC rejects the wrong channel's key.
    expect(Protocol.decryptGrpTxt(publicSecret, macAndCipher)).toBeNull();
  });

  test('every LOG_RX_DATA push surfaces as one rawPacket with the same bytes', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    world.link(alice, hill, { snr: 6, rssi: -95 });
    world.link(hill, radio, { snr: 9, rssi: -70 });
    world.link(alice, radio, { snr: 2, rssi: -110 });
    radio.knows(alice, hill);
    const { events } = await connect({ radio, transport });
    events.clear();

    alice.channelPost('Public', 'one');
    alice.dm(radio, 'two', { route: 'flood' });
    alice.advert();
    await advanceUntil(() => rxLogPushes(radio).length >= 6, { what: 'the RX log' });
    await advanceUntil(() => heard(events.all).length === rxLogPushes(radio).length, { what: 'the session' });

    expect(heard(events.all).map((p) => p.hex)).toEqual(rxLogPushes(radio));
    // Each copy the radio heard: straight from Alice and through Hilltop.
    const kinds = heard(events.all).map((p) => `${p.packet.payloadTypeName}/${p.packet.header?.hashCount}`);
    expect(kinds).toEqual(expect.arrayContaining(['GRP_TXT/0', 'GRP_TXT/1', 'TXT_MSG/0', 'TXT_MSG/1', 'ADVERT/0']));
  });

  test('a flooded DM decodes to Alice → us; our ACK path return is heard relayed', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    world.link(alice, hill, { snr: 6, rssi: -95 });
    world.link(hill, radio, { snr: 9, rssi: -70 });
    radio.knows(alice, hill);
    const { session, events } = await connect({ radio, transport });
    events.clear();

    alice.dm(radio, 'ping', { route: 'flood' });
    await advanceUntil(() => session.state.getMessagesForKey(keyOf(alice)).length > 0, { what: 'the DM' });
    // Hilltop relays our PATH return back towards Alice, and the radio hears that too.
    await advanceUntil(() => heard(events.all).some((p) => p.packet.payloadTypeName === 'PATH'), {
      what: 'the relayed PATH return',
    });

    const dm = heard(events.all).find((p) => p.packet.payloadTypeName === 'TXT_MSG');
    expect(dm?.packet.payload).toMatchObject({
      kind: Protocol.PayloadKind.TXT_MSG,
      destHash: hashOf(radio),
      srcHash: hashOf(alice),
    });
    expect(dm?.packet.header?.pathHex).toBe(hashOf(hill));

    const pathReturn = heard(events.all).find((p) => p.packet.payloadTypeName === 'PATH');
    expect(pathReturn?.packet.header).toMatchObject({ routeType: Protocol.ROUTE_TYPE.FLOOD, pathHex: hashOf(hill) });
  });

  // On air a PATH payload is a peer datagram like TXT_MSG / REQ / RESPONSE:
  // [dest_hash][src_hash][MAC 2B][ciphertext], with path_len, the path and the
  // extra (here the ACK) inside the ciphertext. Upstream main builds it that
  // way in Mesh::createPathReturn (src/Mesh.cpp:448-486) and parses it in the
  // same branch as the other peer datagrams (:130-160). decodeOnAirPacket
  // instead reads the dest hash as path_len and the plaintext layout from
  // there, so a real PATH decodes as garbage `path` fields or, when the
  // lengths happen not to fit, as `raw`.
  test.fails('a PATH return decodes as a peer datagram: our radio → Alice', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    world.link(alice, hill, { snr: 6, rssi: -95 });
    world.link(hill, radio, { snr: 9, rssi: -70 });
    radio.knows(alice, hill);
    const { events } = await connect({ radio, transport });
    events.clear();

    alice.dm(radio, 'ping', { route: 'flood' });
    await advanceUntil(() => heard(events.all).some((p) => p.packet.payloadTypeName === 'PATH'), {
      what: 'the relayed PATH return',
    });

    const pathReturn = heard(events.all).find((p) => p.packet.payloadTypeName === 'PATH');
    expect(pathReturn?.packet.payload).toMatchObject({ destHash: hashOf(alice), srcHash: hashOf(radio) });
  });

  test('an ACK on air carries the code the radio promised in RESP_SENT', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    const dale = world.repeater({ name: 'Dale' });
    world.link(radio, hill, { snr: 9, rssi: -70 });
    world.link(hill, dale, { snr: 7, rssi: -80 });
    world.link(dale, alice, { snr: 6, rssi: -95 });
    radio.knows(alice, hill, dale);
    const { session, events } = await connect({ radio, transport });
    // The first DM floods and teaches both ends the route; the second goes
    // direct and Alice answers it with a direct ACK, which Hilltop relays to us.
    await session.sendDmText(keyOf(alice), 'one', 'm1');
    await advanceUntil(() => session.state.getContact(keyOf(alice))?.outPathHex !== undefined, { what: 'the path' });
    await advanceUntil(() => alice.peer(radio)?.outPathLen === 2, { what: 'Alice to learn the reciprocal path' });
    events.clear();
    await session.sendDmText(keyOf(alice), 'two', 'm2');
    await advanceUntil(() => events.of('messageState').some(([id, s]) => id === 'm2' && s === 'ack'), {
      what: 'the ACK',
    });

    const sent = radio.frameLog.ofType('SENT', 'out').at(-1)?.frame as { expectedAck: number };
    const le = Buffer.alloc(4);
    le.writeUInt32LE(sent.expectedAck);
    const ack = heard(events.all).find((p) => p.packet.payloadTypeName === 'ACK');
    expect(ack?.packet.payload).toEqual({ kind: Protocol.PayloadKind.ACK, checksumHex: le.toString('hex') });
    expect(ack?.packet.header?.routeType).toBe(Protocol.ROUTE_TYPE.DIRECT);
  });

  test("an advert decodes to the node's name, key, type and location", async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', location: { lat: 47.61, lon: -122.33 } });
    world.link(hill, radio, { snr: 9, rssi: -70 });
    const { events } = await connect({ radio, transport });
    events.clear();

    hill.advert({ flood: false });
    await advanceUntil(() => heard(events.all).length > 0, { what: 'the advert' });

    const [rx] = heard(events.all);
    expect(rx.packet.payloadTypeName).toBe('ADVERT');
    expect(rx.packet.payload).toMatchObject({
      kind: Protocol.PayloadKind.ADVERT,
      advert: {
        publicKeyHex: toHex(hill.publicKey),
        timestampUnix: hill.rtc.now(),
        appData: { type: 2, name: 'Hilltop', latlon: { lat: 47.61, lon: -122.33 } },
      },
    });
  });
});
