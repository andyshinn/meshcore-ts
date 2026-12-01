import { toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { connect, keyOf, START_TIME, settle, test } from './support/mockRadio';
import { placeNode, REACHES, untilSettled } from './support/remoteAdmin';

// Path diagnostics against a repeater reached directly and through a relay:
// trace (CMD_SEND_TRACE_PATH → PUSH_TRACE_DATA, matched by tag), path discovery
// (CMD_SEND_PATH_DISCOVERY_REQ → PUSH_PATH_DISCOVERY_RESPONSE) and the radio's
// cached advert path (CMD_GET_ADVERT_PATH).

/** One-byte path hash of a node, as hex. */
const hashOf = (node: { publicKey: Uint8Array }) => toHex(node.publicKey.subarray(0, 1));

describe.each(REACHES)('path diagnostics, %s', (reach) => {
  test('repeaterTracePath walks the path and collects each hop’s SNR', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    const relay = placeNode(world, radio, hill, reach);
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    // Out to Hilltop and back: [hill] direct, [relay, hill, relay] through the relay.
    const hops = relay ? [relay, hill, relay] : [hill];
    const pathHex = hops.map(hashOf).join('');

    const trace = await untilSettled(session.repeaterTracePath({ tag: 0x1234, authCode: 0xcafe, pathHex }));

    expect(radio).toHaveReceivedCommand('SEND_TRACE_PATH', { tag: 0x1234, authCode: 0xcafe, flags: 0 });
    expect(trace).toMatchObject({ tagHex: '34120000', authHex: 'feca0000', flags: 0, pathHashSize: 1 });
    // Each hop records the SNR it heard the trace at; the last is the radio's own.
    const snrs = relay ? [9.5, 4, 4] : [9.5];
    expect(trace.hops).toEqual(hops.map((n, i) => ({ hashHex: hashOf(n), snrDb: snrs[i] })));
    expect(trace.finalSnrDb).toBe(9.5);
    expect(world).toHaveSentOnAir('TRACE', { from: hill.id });
  });

  test('sendPathDiscoveryReq resolves both legs of the route', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    const relay = placeNode(world, radio, hill, reach);
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    // Discovery is a flooded REQ, which a repeater decrypts only for a client in its ACL.
    await untilSettled(session.repeaterLogin(keyOf(hill), ''));
    await settle(1_000);

    const found = await untilSettled(session.sendPathDiscoveryReq(keyOf(hill)));

    const leg = relay ? hashOf(relay) : '';
    expect(found).toEqual({
      pubKeyPrefixHex: toHex(hill.publicKey).slice(0, 12),
      outHops: relay ? 1 : 0,
      outPathHex: leg,
      inHops: relay ? 1 : 0,
      inPathHex: leg,
    });
    expect(radio).toHaveReceivedCommand('SEND_PATH_DISCOVERY_REQ', { publicKey: hill.publicKey });
    expect(radio).toHavePushed('PATH_DISCOVERY_RESPONSE', { pubKeyPrefix: hill.publicKey.subarray(0, 6) });
  });

  test('getAdvertPath returns the path the advert was heard over', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    const relay = placeNode(world, radio, hill, reach);
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    await settle(5_000);
    radio.hears(hill, { via: relay ? [relay] : [] });
    await settle(1_000);

    const path = await untilSettled(session.getAdvertPath(keyOf(hill)));

    expect(path).toEqual({
      recvTimestampUnix: expect.any(Number),
      hops: relay ? 1 : 0,
      pathHex: relay ? hashOf(relay) : '',
    });
    expect(path?.recvTimestampUnix).toBeGreaterThan(Math.floor(START_TIME / 1000));
  });
});

describe('path diagnostics, failure paths', () => {
  test('a trace through a hash nobody answers to times out', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const stranger = (hill.publicKey[0] + 1) & 0xff;

    await expect(
      untilSettled(session.repeaterTracePath({ tag: 7, authCode: 0, pathHex: stranger.toString(16).padStart(2, '0') })),
    ).rejects.toThrow(/timed out/);
    expect(radio).not.toHavePushed('TRACE_DATA');
  });

  test('path discovery to a repeater that does not know the client times out', async ({ world, radio, transport }) => {
    // fw: simple_repeater searchPeersByHash looks only in the ACL, so the REQ is never decrypted
    // and the repeater just relays the flood.
    const hill = world.repeater({ name: 'Hilltop' });
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const { session } = await connect({ radio, transport });

    await expect(untilSettled(session.sendPathDiscoveryReq(keyOf(hill)))).rejects.toThrow(/timed out/);
    expect(hill).toHaveSentOnAir('REQ', { routeType: 'FLOOD', relays: 1 });
    expect(radio).not.toHavePushed('PATH_DISCOVERY_RESPONSE');
  });

  test('path discovery to a node off the mesh times out', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    radio.knows(hill); // known, but not linked to anything
    const { session } = await connect({ radio, transport });

    await expect(untilSettled(session.sendPathDiscoveryReq(keyOf(hill)))).rejects.toThrow(/timed out/);
    expect(radio).not.toHavePushed('PATH_DISCOVERY_RESPONSE');
  });

  test('getAdvertPath is null for a contact whose advert the radio never heard', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill); // seeded, so no advert path is cached
    const { session } = await connect({ radio, transport });

    await expect(untilSettled(session.getAdvertPath(keyOf(hill)))).resolves.toBeNull();
    expect(radio).toHaveReceivedCommand('GET_ADVERT_PATH', { publicKey: hill.publicKey });
  });
});
