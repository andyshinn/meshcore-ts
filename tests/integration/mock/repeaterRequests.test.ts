import { REQ_TYPE, type RepeaterRequestEvent, toHex } from '@andyshinn/meshcore-mock-radio';
import type { MockRadioFixtures } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe, expect } from 'vitest';
import { Errors, Models, Protocol } from '../../../src/index.js';
import { connect, keyOf, settle, test } from './support/mockRadio';
import { placeNode, REACHES, type Reach, untilSettled } from './support/remoteAdmin';

// The login-gated request family against a simple_repeater: status, telemetry,
// ACL, neighbours and raw binary requests. The repeater only decrypts a REQ
// from a client in its ACL (fw: simple_repeater/MyMesh.cpp onPeerDataRecv →
// handleRequest), so each test logs in first.

/** A connected session logged in to Hilltop, reached `reach`. */
async function loggedIn(
  { world, radio, transport }: Pick<MockRadioFixtures, 'world' | 'radio' | 'transport'>,
  reach: Reach,
  password = 'hunter2',
) {
  const relay = world.repeater({ name: 'Relay' });
  const hill = world.repeater({
    name: 'Hilltop',
    password: 'hunter2',
    battMv: 4020,
    noiseFloor: -105,
    telemetry: [{ channel: 2, type: 'TEMPERATURE', value: 21.5 }],
    neighbours: [
      { node: relay, snr: 5.25, heardAgo: '2m' },
      { publicKey: 'aa'.repeat(32), snr: -3.5, heardAgo: '10m' },
      { publicKey: 'bb'.repeat(32), snr: 11, heardAgo: '1h' },
    ],
  });
  if (reach === 'direct') {
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
  } else {
    world.link(radio, relay, { snr: 9.5, rssi: -72 });
    world.link(relay, hill, { snr: 4, rssi: -101 });
  }
  radio.knows(hill);
  const connected = await connect({ radio, transport });
  const key = keyOf(hill);
  await untilSettled(connected.session.repeaterLogin(key, password));
  // Let the session pick up the path the login taught the radio.
  await settle(1_000);
  connected.events.clear();
  return { ...connected, hill, relay, key };
}

describe.each(REACHES)('repeater requests, %s', (reach) => {
  test('sendStatusReq: the snapshot arrives as a repeaterStatus event', async ({ world, radio, transport }) => {
    const { session, events, hill, key } = await loggedIn({ world, radio, transport }, reach);

    expect(await session.sendStatusReq(key)).toEqual({ ok: true });
    await settle(5_000);

    // Sent as a binary request carrying the bytes CMD_SEND_STATUS_REQ would
    // put on the air (REQ_TYPE_GET_STATUS, 4 zero bytes, 4 random), so the
    // companion matches the reply by tag rather than by key (#124).
    expect(radio).not.toHaveReceivedCommand('SEND_STATUS_REQ');
    expect(radio).toHaveReceivedCommand(
      'SEND_BINARY_REQ',
      (c) =>
        toHex(c.publicKey) === toHex(hill.publicKey) && c.data.length === 9 && toHex(c.data.subarray(0, 5)) === '0100000000',
    );
    expect(radio).not.toHavePushed('STATUS_RESPONSE');
    expect(radio).toHavePushed('BINARY_RESPONSE');
    const snaps = events.of('repeaterStatus').map(([s]) => s);
    expect(snaps).toHaveLength(1);
    expect(snaps[0].contactKey).toBe(key);
    const field = (name: string) => snaps[0].fields.find((f) => f.name === name)?.value;
    expect(field('Battery')).toBe(4.02);
    expect(field('Noise floor')).toBe(-105);
    expect(field('RX errors')).toBe(0);
  });

  test('sendTelemetryReq as admin: battery and sensor readings arrive as repeaterTelemetry', async ({
    world,
    radio,
    transport,
  }) => {
    const { session, events, key } = await loggedIn({ world, radio, transport }, reach);

    expect(await session.sendTelemetryReq(key)).toEqual({ ok: true });
    await settle(5_000);

    // Sent as CMD_SEND_BINARY_REQ(GET_TELEMETRY_DATA), not the deprecated CMD_SEND_TELEMETRY_REQ.
    expect(radio).toHaveReceivedCommand('SEND_BINARY_REQ', (c) => c.data[0] === REQ_TYPE.GET_TELEMETRY_DATA);
    expect(radio).not.toHaveReceivedCommand('SEND_TELEMETRY_REQ');
    const snaps = events.of('repeaterTelemetry').map(([s]) => s);
    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({ contactKey: key });
    expect(snaps[0].fields.map((f) => [f.channel, f.name, f.value])).toEqual([
      [1, 'Voltage', 4.02],
      [2, 'Temperature', 21.5],
    ]);
  });

  test('repeaterRequestAcl as admin lists every ACL entry with its role', async ({ world, radio, transport }) => {
    const { session, key, hill } = await loggedIn({ world, radio, transport }, reach);
    hill.grant(Buffer.from('cc'.repeat(32), 'hex'), 'read-write');

    const acl = await untilSettled(session.repeaterRequestAcl(key));

    expect(acl.map((e) => [e.pubKeyPrefixHex, e.role])).toEqual([
      [toHex(radio.publicKey).slice(0, 12), 'admin'],
      ['cc'.repeat(6), 'readWrite'],
    ]);
  });

  test('repeaterRequestNeighbours pages and orders the neighbour table', async ({ world, radio, transport }) => {
    const { session, key, relay } = await loggedIn({ world, radio, transport }, reach);

    const all = await untilSettled(session.repeaterRequestNeighbours(key));
    // Default order: newest heard first. The relay is the only node that also adverts on the
    // relayed mesh, so its entry may have been refreshed; only the seeded fields are checked.
    expect(all.total).toBe(3);
    expect(all.neighbours.map((n) => n.pubKeyPrefixHex)).toEqual([
      toHex(relay.publicKey).slice(0, 12),
      'aa'.repeat(6),
      'bb'.repeat(6),
    ]);
    expect(all.neighbours.map((n) => [n.heardSecsAgo >= 120, n.snrDb])).toEqual([
      [true, 5.25],
      [true, -3.5],
      [true, 11],
    ]);

    // orderBy 2 = strongest first; count, offset and prefix length are honoured.
    const page = await untilSettled(
      session.repeaterRequestNeighbours(key, { orderBy: 2, count: 1, offset: 1, prefixLen: 4 }),
    );
    expect(page).toEqual({
      total: 3,
      neighbours: [{ pubKeyPrefixHex: toHex(relay.publicKey).slice(0, 8), heardSecsAgo: expect.any(Number), snrDb: 5.25 }],
    });
  });

  test('sendBinaryRequest resolves the tagged reply and reports the send', async ({ world, radio, transport }) => {
    const { session, key } = await loggedIn({ world, radio, transport }, reach);
    const sent: Array<{ flood: boolean; estTimeoutMs: number }> = [];

    const body = await untilSettled(
      session.sendBinaryRequest(key, Protocol.buildTelemetryReqData({ base: true, loc: false, env: false }), {
        onSent: (info) => sent.push(info),
      }),
    );

    // The login taught the radio a path, so the request goes direct.
    expect(sent).toEqual([{ flood: false, estTimeoutMs: expect.any(Number) }]);
    expect(sent[0].estTimeoutMs).toBeGreaterThan(0);
    expect(Protocol.parseTelemetryLpp(body).map((f) => f.name)).toEqual(['Voltage']);
  });
});

describe('repeater requests, guest and failure paths', () => {
  test('a guest gets base telemetry only', async ({ world, radio, transport }) => {
    // fw: handleRequest GET_TELEMETRY_DATA forces perm_mask 0 for PERM_ACL_GUEST.
    const { session, events, key } = await loggedIn({ world, radio, transport }, 'direct', '');

    await session.sendTelemetryReq(key);
    await settle(5_000);

    expect(events.of('repeaterTelemetry').map(([s]) => s.fields.map((f) => f.name))).toEqual([['Voltage']]);
  });

  test('a guest gets no ACL: the request times out', async ({ world, radio, transport }) => {
    // fw: GET_ACCESS_LIST is answered only when sender->isAdmin().
    const { session, key } = await loggedIn({ world, radio, transport }, 'direct', '');

    await expect(untilSettled(session.repeaterRequestAcl(key))).rejects.toThrow(/timed out/);
    expect(radio).not.toHavePushed('BINARY_RESPONSE');
  });

  test('requests before a login get no reply', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const requests: RepeaterRequestEvent[] = [];
    hill.on('request', (e) => requests.push(e));
    const { session, events } = await connect({ radio, transport });
    const key = keyOf(hill);

    expect(await session.sendStatusReq(key)).toEqual({ ok: true });
    await expect(untilSettled(session.repeaterRequestAcl(key))).rejects.toThrow(/timed out/);
    await settle(5_000);

    expect(requests).toEqual([]);
    expect(events.of('repeaterStatus')).toEqual([]);
    expect(radio).not.toHavePushed('STATUS_RESPONSE');
  });

  test('a custom request type is answered by its handler', async ({ world, radio, transport }) => {
    const { session, key, hill } = await loggedIn({ world, radio, transport }, 'relayed');
    hill.requestHandlers.set(0x70, (req) => Uint8Array.from([0xbe, 0xef, ...req.payload.subarray(1, 3)]));

    const body = await untilSettled(session.sendBinaryRequest(key, Buffer.from([0x70, 0x01, 0x02])));

    // The body is the decrypted payload, zero-padded to the cipher block as firmware delivers it.
    expect(body.subarray(0, 4).toString('hex')).toBe('beef0102');
    expect(body.subarray(4).every((b) => b === 0)).toBe(true);
  });

  test('a request type the repeater does not handle times out after timeoutMs', async ({ world, radio, transport }) => {
    const { session, key } = await loggedIn({ world, radio, transport }, 'direct');

    const started = Date.now();
    await expect(untilSettled(session.sendBinaryRequest(key, Buffer.from([0x70]), { timeoutMs: 3_000 }))).rejects.toThrow(
      /timed out after 3000ms/,
    );
    expect(Date.now() - started).toBeLessThan(Models.ADMIN_REPLY_TIMEOUT_MS);
  });

  test('an aborted request rejects with the abort reason and drops the late reply', async ({ world, radio, transport }) => {
    const { session, key, hill, logs } = await loggedIn({ world, radio, transport }, 'direct');
    hill.requestHandlers.set(0x70, () => ({ reply: Uint8Array.from([1]), delay: '3s' }));
    const controller = new AbortController();

    const request = session.sendBinaryRequest(key, Buffer.from([0x70]), { signal: controller.signal });
    request.catch(() => {});
    await settle(500);
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });

    await settle(5_000);
    expect(radio).toHavePushed('BINARY_RESPONSE');
    expect(logs.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([]);
  });

  test('sendStatusReq to an unknown key fails without sending', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    expect(await session.sendStatusReq(`c:${'ab'.repeat(32)}`)).toEqual({
      ok: false,
      error: expect.stringMatching(/unknown contact/),
    });
    expect(await session.sendTelemetryReq(`c:${'ab'.repeat(32)}`)).toMatchObject({ ok: false });
    expect(radio).not.toHaveReceivedCommand('SEND_STATUS_REQ');
    expect(radio).not.toHaveReceivedCommand('SEND_BINARY_REQ');
  });

  test('a binary request to a contact the radio has dropped rejects with NOT_FOUND', async ({ world, radio, transport }) => {
    const { session, key, hill } = await loggedIn({ world, radio, transport }, 'direct');
    const entry = radio.state.contacts.find((c) => toHex(c.publicKey) === toHex(hill.publicKey));
    if (!entry) throw new Error('Hilltop not in the radio contact table');
    radio.state.removeContact(entry);

    const err = await untilSettled(session.repeaterRequestAcl(key)).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect((err as Error).message).toMatch(/NOT_FOUND/);
  });
});

describe('requestSelfTelemetry', () => {
  test.override({ mockRadioOptions: { radio: { battery: { mv: 3950 } } } });

  test("resolves the radio's own LPP without touching the air", async ({ world, radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    const onAirBefore = world.onAir.length;

    const lpp = await untilSettled(session.requestSelfTelemetry());

    expect(radio).toHaveReceivedCommand('SEND_TELEMETRY_REQ', (c) => c.publicKey === undefined);
    expect(radio).toHavePushed('TELEMETRY_RESPONSE', { pubKeyPrefix: radio.publicKey.subarray(0, 6) });
    expect(Protocol.parseTelemetryLpp(lpp).map((f) => [f.channel, f.name, f.value])).toEqual([[1, 'Voltage', 3.95]]);
    expect(world.onAir).toHaveLength(onAirBefore);
    // Self telemetry is the caller's answer, not a repeater's.
    expect(events.of('repeaterTelemetry')).toEqual([]);
  });
});
