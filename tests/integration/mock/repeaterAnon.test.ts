import { type MockRadio, type RepeaterAnonRequestEvent, toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { Models, Protocol } from '../../../src/index.js';
import { connect, keyOf, settle, test } from './support/mockRadio';
import { placeNode, REACHES, untilSettled } from './support/remoteAdmin';

// Anonymous requests (CMD_SEND_ANON_REQ): OWNER, REGIONS and BASIC/CLOCK need
// no login. Firmware answers them only over a direct route
// (simple_repeater/MyMesh.cpp onAnonDataRecv: `… && packet->isRouteDirect()`),
// so for a flood contact the session briefly gives the radio a zero-hop path
// and resets it after the send. Each reply is prefixed with the repeater's
// clock, which repeaterRequestClock reads.

/** The radio's own contact record for `node`. */
function radioContact(radio: MockRadio, node: { publicKey: Uint8Array }) {
  return radio.state.contacts.find((c) => toHex(c.publicKey) === toHex(node.publicKey));
}

describe.each(REACHES)('anonymous requests, %s', (reach) => {
  test('repeaterRequestOwnerInfo, repeaterRequestRegions and repeaterRequestClock', async ({ world, radio, transport }) => {
    const hill = world.repeater({
      name: 'Hilltop',
      owner: 'Ops|ops@example.com',
      regions: ['#west', 'east', { name: 'closed', allowFlood: false }],
      rtc: { offset: '-90s' },
    });
    const relay = placeNode(world, radio, hill, reach);
    radio.knows(hill);
    const anon: RepeaterAnonRequestEvent[] = [];
    hill.on('anonRequest', (e) => anon.push(e));
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);
    if (relay) {
      // Over a relay a zero-hop path cannot reach the repeater: the radio needs the real path first.
      await untilSettled(session.repeaterLogin(key, ''));
      await settle(1_000);
    }

    await expect(untilSettled(session.repeaterRequestOwnerInfo(key))).resolves.toEqual({
      firmwareVersion: '',
      nodeName: 'Hilltop',
      ownerInfo: 'Ops\nops@example.com',
    });
    // fw: exportNamesTo(…, REGION_DENY_FLOOD) — the wildcard and flood-allowed regions, '#' skipped.
    await expect(untilSettled(session.repeaterRequestRegions(key))).resolves.toBe('*,west,east');
    const clock = await untilSettled(session.repeaterRequestClock(key));
    // The repeater's RTC, not the host's: it runs 90 s behind.
    expect(Math.floor(Date.now() / 1000) - clock).toBeGreaterThanOrEqual(89);
    expect(Math.floor(Date.now() / 1000) - clock).toBeLessThanOrEqual(92);

    expect(anon.map((e) => [e.kind, e.replied])).toEqual([
      ['owner', true],
      ['regions', true],
      ['basic', true],
    ]);
    expect(radio.frameLog.ofType('SEND_ANON_REQ', 'in').map((f) => (f.frame as { data: Uint8Array }).data[0])).toEqual([
      Protocol.ANON_REQ_TYPE.OWNER,
      Protocol.ANON_REQ_TYPE.REGIONS,
      Protocol.ANON_REQ_TYPE.BASIC,
    ]);
    expect(world).toHaveSentOnAir('ANON_REQ', { from: radio.id, routeType: 'DIRECT' });
    if (relay) expect(relay).toHaveSentOnAir('RESPONSE');
  });
});

describe('anonymous requests, routing and failure paths', () => {
  test('a flood contact gets a zero-hop path for the send, then flood again', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', owner: 'Ops' });
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    expect(radioContact(radio, hill)?.outPathLen).toBe(0xff);

    await untilSettled(session.repeaterRequestOwnerInfo(keyOf(hill)));
    await settle(1_000);

    expect(radio).toHaveReceivedCommand('ADD_UPDATE_CONTACT', { publicKey: hill.publicKey, outPathLen: 0 });
    expect(radio).toHaveReceivedCommand('RESET_PATH', { publicKey: hill.publicKey });
    expect(radioContact(radio, hill)).toMatchObject({ outPathLen: 0xff, name: 'Hilltop' });
  });

  test('the zero-hop shim waits for an in-flight flags write and keeps it', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', owner: 'Ops' });
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    await session.setContactRemoteCli(keyOf(hill), true);

    // The shim rewrites the whole record. Started while the revoke awaits its
    // OK, it must carry the revoked flags, not the 0x10 it saw on entry.
    transport.faults.replyTo('ADD_UPDATE_CONTACT', { delay: 1_000 });
    const revoke = session.setContactRemoteCli(keyOf(hill), false);
    const owner = session.repeaterRequestOwnerInfo(keyOf(hill));
    await expect(untilSettled(revoke)).resolves.toBe(true);
    await untilSettled(owner);
    await settle(1_000);

    expect(radioContact(radio, hill)).toMatchObject({ flags: 0, outPathLen: 0xff });
    expect(session.state.getContact(keyOf(hill))?.remoteCliAllowed).toBe(false);
  });

  test('a known path is used as is and left alone', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    placeNode(world, radio, hill, 'relayed');
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    await untilSettled(session.repeaterLogin(keyOf(hill), ''));
    await settle(1_000);

    await untilSettled(session.repeaterRequestClock(keyOf(hill)));

    expect(radio).not.toHaveReceivedCommand('RESET_PATH');
    expect(radio).not.toHaveReceivedCommand('ADD_UPDATE_CONTACT');
    expect(radioContact(radio, hill)?.outPathLen).toBe(1);
  });

  test('over a relay with no known path the request cannot arrive: it times out, and the path is restored', async ({
    world,
    radio,
    transport,
  }) => {
    const hill = world.repeater({ name: 'Hilltop', owner: 'Ops' });
    placeNode(world, radio, hill, 'relayed');
    radio.knows(hill);
    const anon: RepeaterAnonRequestEvent[] = [];
    hill.on('anonRequest', (e) => anon.push(e));
    const { session } = await connect({ radio, transport });

    await expect(untilSettled(session.repeaterRequestOwnerInfo(keyOf(hill)))).rejects.toThrow(/timed out/);

    expect(anon).toEqual([]);
    expect(radioContact(radio, hill)?.outPathLen).toBe(0xff);
  });

  test('sendAnonReq BASIC returns the clock and the feature byte', async ({ world, radio, transport }) => {
    // fw: handleAnonClockReq — reply_data[8] |= 0x80 when the repeater does not forward.
    const hill = world.repeater({ name: 'Hilltop', disableForward: true });
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const { session } = await connect({ radio, transport });

    const body = await untilSettled(session.sendAnonReq(keyOf(hill), Protocol.ANON_REQ_TYPE.BASIC));

    expect(Math.abs(body.readUInt32LE(0) - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(2);
    expect(body[4]).toBe(0x80);
  });

  test('past the anonymous rate limit the repeater stays silent', async ({ world, radio, transport }) => {
    // fw: anon_limiter(4, 180) — four anonymous requests per 180 s.
    const hill = world.repeater({ name: 'Hilltop' });
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);

    for (let i = 0; i < 4; i += 1) await untilSettled(session.repeaterRequestClock(key));
    const started = Date.now();
    await expect(untilSettled(session.repeaterRequestClock(key))).rejects.toThrow(/timed out/);

    expect(Date.now() - started).toBeGreaterThanOrEqual(Models.ADMIN_REPLY_TIMEOUT_MS);
    expect(radio.frameLog.ofType('BINARY_RESPONSE', 'out')).toHaveLength(4);
  });

  test('an unknown contact key rejects without sending', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(session.repeaterRequestOwnerInfo(`c:${'ab'.repeat(32)}`)).rejects.toThrow(/unknown contact/);
    expect(radio).not.toHaveReceivedCommand('SEND_ANON_REQ');
  });
});
