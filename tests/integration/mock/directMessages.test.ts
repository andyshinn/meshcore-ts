import { type MockRadio, toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { Features, Protocol } from '../../../src/index.js';
import { drive } from './support/drive';
import { advanceUntil, connect, keyOf, settle, test } from './support/mockRadio';

// Direct messages between the session and companions in the mock's mesh:
// sendDmText and its RESP_SENT / PUSH_SEND_CONFIRMED state machine,
// sendDmTextWithRetry's retry and flood fallback, and inbound DMs drained from
// the radio's offline queue.

/** ContactInfo flag bit: the contact may run CLI commands on this radio
 *  (fw: companion_radio ContactInfo::isRemoteCLIAllowed). */
const CONTACT_FLAG_REMOTE_CLI = 0x10;

/** The one-byte path hash of a node, as it appears in a 1-byte-hash path. */
const hashOf = (node: { publicKey: Uint8Array }) => toHex(node.publicKey.subarray(0, 1));

/** Every SEND_TXT_MSG the radio received, oldest first. */
function dmSends(radio: MockRadio) {
  return radio.frames.filter((f) => f.dir === 'in' && f.type === 'SEND_TXT_MSG');
}

/** The RESP_SENT replies the radio wrote, oldest first. */
function sentReplies(radio: MockRadio) {
  return radio.frameLog.ofType('SENT', 'out').map((f) => f.frame as { isFlood: boolean; expectedAck: number });
}

describe('sendDmText', () => {
  test('floods to a contact with no path, is acked, and the radio learns the return path', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    world.link(hill, alice, { snr: 4, rssi: -101 });
    radio.knows(alice, hill);
    const { session, events } = await connect({ radio, transport });
    expect(session.state.getContact(keyOf(alice))?.outPathHex).toBeUndefined();

    await expect(session.sendDmText(keyOf(alice), 'hello', 'm1')).resolves.toEqual({ ok: true });
    await advanceUntil(() => events.of('messageState').some(([, s]) => s === 'ack'), { what: 'the ACK' });

    expect(events.of('messageState')).toEqual([
      ['m1', 'sent'],
      ['m1', 'ack'],
    ]);
    expect(radio).toHaveReceivedCommand('SEND_TXT_MSG', { text: 'hello', attempt: 0 });
    expect(sentReplies(radio)).toEqual([expect.objectContaining({ isFlood: true })]);
    expect(radio).toHavePushed('SEND_CONFIRMED', { ackCode: sentReplies(radio)[0].expectedAck });
    expect(alice.messages).toEqual([expect.objectContaining({ text: 'hello', flood: true, relays: 1 })]);

    // Alice's ACK came back as a PATH return through Hilltop: the radio now
    // routes to her directly, and the session re-reads the contact.
    expect(radio).toHavePushed('PATH_UPDATED', { publicKey: alice.publicKey });
    await advanceUntil(() => session.state.getContact(keyOf(alice))?.outPathHex !== undefined, {
      what: 'the learned path to reach the session',
    });
    expect(session.state.getContact(keyOf(alice))?.outPathHex).toBe(hashOf(hill));
  });

  test('goes direct along a learned path', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    world.link(hill, alice, { snr: 4, rssi: -101 });
    radio.knows(alice, hill);
    const { session, events } = await connect({ radio, transport });

    await session.sendDmText(keyOf(alice), 'first', 'm1');
    await advanceUntil(() => session.state.getContact(keyOf(alice))?.outPathHex !== undefined, {
      what: 'the learned path',
    });
    await session.sendDmText(keyOf(alice), 'second', 'm2');
    await advanceUntil(() => events.of('messageState').some(([id, s]) => id === 'm2' && s === 'ack'), {
      what: 'the ACK of the second DM',
    });

    expect(sentReplies(radio).map((s) => s.isFlood)).toEqual([true, false]);
    expect(alice.messages.map((m) => [m.text, m.flood, m.relays])).toEqual([
      ['first', true, 1],
      ['second', false, 1],
    ]);
    expect(radio).toHaveSentOnAir('TXT_MSG', { routeType: 'DIRECT', path: [hashOf(hill)] });
  });

  test('stays sent when the peer never acks', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice', ack: false });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });

    await session.sendDmText(keyOf(alice), 'anyone?', 'm1');
    // Past the session's 60 s ACK retention.
    await settle(70_000);

    expect(alice.messages).toEqual([expect.objectContaining({ text: 'anyone?' })]);
    expect(radio).not.toHavePushed('SEND_CONFIRMED');
    expect(events.of('messageState')).toEqual([['m1', 'sent']]);
  });

  test('a contact the radio no longer holds fails the send (ERR NOT_FOUND)', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });
    // Another client removed Alice from the radio; this session still lists her.
    const entry = radio.state.findContact(alice.publicKey);
    if (!entry) throw new Error('Alice not on the radio');
    radio.state.removeContact(entry);

    await expect(session.sendDmText(keyOf(alice), 'hello', 'm1')).resolves.toEqual({ ok: true });
    await advanceUntil(() => events.of('messageState').length > 0, { what: 'a message state' });

    expect(radio).toHaveReceivedCommand('SEND_TXT_MSG', { text: 'hello' });
    expect(events.of('messageState')).toEqual([['m1', 'failed']]);
    expect(alice.messages).toEqual([]);
  });

  test('refuses an unknown contact and oversize text without writing', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });

    await expect(session.sendDmText('c:00112233445566', 'hi', 'm1')).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/unknown contact/),
    });
    const tooLong = 'x'.repeat(Features.MAX_DM_TEXT_BYTES + 1);
    await expect(session.sendDmText(keyOf(alice), tooLong, 'm2')).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/max 160/),
    });
    // A text at the cap fits attempts 0–3 but not 4 (firmware appends the attempt).
    const atCap = 'x'.repeat(Features.MAX_DM_TEXT_BYTES);
    await expect(session.sendDmText(keyOf(alice), atCap, 'm3', { attempt: 4 })).resolves.toMatchObject({ ok: false });

    await settle(1_000);
    expect(radio).not.toHaveReceivedCommand('SEND_TXT_MSG');
  });

  test('the longest text the session allows is accepted by the radio', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });
    const atCap = 'y'.repeat(Features.MAX_DM_TEXT_BYTES);

    await session.sendDmText(keyOf(alice), atCap, 'm1');
    await session.sendDmText(keyOf(alice), 'z'.repeat(Features.MAX_DM_TEXT_BYTES - 2), 'm2', { attempt: 4 });
    await advanceUntil(() => events.of('messageState').filter(([, s]) => s === 'ack').length === 2, {
      what: 'both ACKs',
    });

    expect(alice.messages.map((m) => [m.text.length, m.attempt])).toEqual([
      [Features.MAX_DM_TEXT_BYTES, 0],
      [Features.MAX_DM_TEXT_BYTES - 2, 4],
    ]);
  });
});

describe('sendDmTextWithRetry', () => {
  test('resolves on the first ACK without retrying', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });

    const result = await drive(session.sendDmTextWithRetry(keyOf(alice), 'once', 'm1'));

    expect(result).toEqual({ ok: true });
    expect(dmSends(radio)).toHaveLength(1);
    expect(events.of('messageState')).toEqual([
      ['m1', 'sent'],
      ['m1', 'ack'],
    ]);
  });

  test('retries a dead path three times, resets it, and floods along a new route', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    const dale = world.repeater({ name: 'Dale' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    world.link(hill, alice, { snr: 4, rssi: -101 });
    world.link(radio, dale, { snr: 7, rssi: -85 });
    radio.knows(alice, hill, dale);
    const { session, events } = await connect({ radio, transport });

    // Learn the route through Hilltop.
    await drive(session.sendDmTextWithRetry(keyOf(alice), 'first', 'm1'));
    await advanceUntil(() => session.state.getContact(keyOf(alice))?.outPathHex === hashOf(hill), {
      what: 'the path through Hilltop',
    });
    // Alice moves: Hilltop loses her, Dale can reach her.
    world.unlink(hill, alice);
    world.link(dale, alice, { snr: 5, rssi: -98 });
    events.clear();
    const firstSend = dmSends(radio).length;

    const result = await drive(session.sendDmTextWithRetry(keyOf(alice), 'moved?', 'm2'), {
      timeoutMs: 200_000,
      stepMs: 250,
    });

    expect(result).toEqual({ ok: true });
    const attempts = dmSends(radio).slice(firstSend);
    expect(attempts.map((f) => (f.frame as { attempt: number }).attempt)).toEqual([0, 1, 2, 3]);
    expect(
      sentReplies(radio)
        .slice(-4)
        .map((s) => s.isFlood),
    ).toEqual([false, false, false, true]);
    expect(radio).toHaveReceivedCommand('RESET_PATH', { publicKey: alice.publicKey });
    expect(alice.messages.map((m) => [m.text, m.attempt])).toEqual([
      ['first', 0],
      ['moved?', 3],
    ]);
    expect(events.of('messageState').at(-1)).toEqual(['m2', 'ack']);
    await advanceUntil(() => session.state.getContact(keyOf(alice))?.outPathHex === hashOf(dale), {
      what: 'the path through Dale',
    });
  });

  // Firmware (BaseChatMesh::onContactPathRecv, src/helpers/BaseChatMesh.cpp:353-370
  // on upstream main) handles a PATH return by storing the new out-path,
  // calling onContactPathUpdated (PUSH_PATH_UPDATED) and THEN processing the
  // ACK it carries (PUSH_SEND_CONFIRMED), back to back. The session only learns
  // the new path from the GET_CONTACT_BY_KEY it sends in answer to
  // PUSH_PATH_UPDATED, a round trip later, so sendDmTextWithRetry waits for
  // that refresh before comparing paths. The first send, which had no path,
  // learns one too.
  test('emits pathLearned when the flood fallback teaches a new route', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    const dale = world.repeater({ name: 'Dale' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    world.link(hill, alice, { snr: 4, rssi: -101 });
    world.link(radio, dale, { snr: 7, rssi: -85 });
    radio.knows(alice, hill, dale);
    const { session, events } = await connect({ radio, transport });
    await drive(session.sendDmTextWithRetry(keyOf(alice), 'first', 'm1'));
    await advanceUntil(() => session.state.getContact(keyOf(alice))?.outPathHex === hashOf(hill), {
      what: 'the path through Hilltop',
    });
    world.unlink(hill, alice);
    world.link(dale, alice, { snr: 5, rssi: -98 });

    await drive(session.sendDmTextWithRetry(keyOf(alice), 'moved?', 'm2'), {
      timeoutMs: 200_000,
      stepMs: 250,
    });
    await settle(1_000);

    expect(events.of('pathLearned')).toEqual([
      [expect.objectContaining({ contactKey: keyOf(alice), newOutPathHex: hashOf(hill), previousOutPathHex: '' })],
      [
        expect.objectContaining({
          contactKey: keyOf(alice),
          newOutPathHex: hashOf(dale),
          previousOutPathHex: hashOf(hill),
          previousManual: false,
        }),
      ],
    ]);
  });

  test('gives up after three floods when there is no path and no route', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    radio.knows(alice, hill);
    const { session, events } = await connect({ radio, transport });

    const result = await drive(session.sendDmTextWithRetry(keyOf(alice), 'hello?', 'm1'), {
      timeoutMs: 200_000,
      stepMs: 250,
    });

    expect(result).toEqual({ ok: false, error: 'all retry attempts failed' });
    expect(dmSends(radio).map((f) => (f.frame as { attempt: number }).attempt)).toEqual([0, 1, 2]);
    expect(sentReplies(radio).every((s) => s.isFlood)).toBe(true);
    expect(radio).not.toHaveReceivedCommand('RESET_PATH');
    // Every attempt reached the air and Hilltop relayed it; nobody answered.
    expect(hill).toHaveSentOnAir('TXT_MSG');
    expect(events.of('messageState').at(-1)).toEqual(['m1', 'failed']);
    expect(alice.messages).toEqual([]);
  });

  test('with a path to a peer that is gone: three direct, reset, two floods, then failed', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    world.link(hill, alice, { snr: 4, rssi: -101 });
    radio.knows(alice, hill);
    const { session, events } = await connect({ radio, transport });
    await drive(session.sendDmTextWithRetry(keyOf(alice), 'first', 'm1'));
    await advanceUntil(() => session.state.getContact(keyOf(alice))?.outPathHex === hashOf(hill), {
      what: 'the path through Hilltop',
    });
    world.unlink(hill, alice);
    const firstSend = dmSends(radio).length;

    const result = await drive(session.sendDmTextWithRetry(keyOf(alice), 'gone?', 'm2'), {
      timeoutMs: 200_000,
      stepMs: 250,
    });

    expect(result).toEqual({ ok: false, error: 'all retry attempts failed' });
    expect(
      dmSends(radio)
        .slice(firstSend)
        .map((f) => (f.frame as { attempt: number }).attempt),
    ).toEqual([0, 1, 2, 3, 4]);
    expect(
      sentReplies(radio)
        .slice(-5)
        .map((s) => s.isFlood),
    ).toEqual([false, false, false, true, true]);
    expect(radio).toHaveReceivedCommand('RESET_PATH', { publicKey: alice.publicKey });
    expect(session.state.getContact(keyOf(alice))?.outPathHex).toBeUndefined();
    expect(events.of('messageState').at(-1)).toEqual(['m2', 'failed']);
    expect(alice.messages.map((m) => m.text)).toEqual(['first']);
  });

  // #121: stop() refused each write while stopped, but a retry loop waiting
  // out an attempt resumed after it. A start() before the next attempt was
  // due sent that attempt on the new session.
  test('stop() ends the retries: a quick start() does not send the next attempt', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice', ack: false });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });

    const pending = session.sendDmTextWithRetry(keyOf(alice), 'anyone?', 'm1');
    await advanceUntil(() => events.of('messageState').some(([, s]) => s === 'sent'), { what: 'RESP_SENT' });
    session.stop();
    session.start();

    // Settles at once, not after the attempt's 30 s wait.
    await expect(drive(pending, { timeoutMs: 1_000 })).resolves.toEqual({ ok: false, error: 'session stopped' });
    // Past every attempt the loop would have made.
    await settle(200_000);
    expect(dmSends(radio)).toHaveLength(1);
    expect(events.of('messageState')).toEqual([
      ['m1', 'sent'],
      ['m1', 'failed'],
    ]);
    // The restarted session itself still sends.
    await expect(session.sendDmText(keyOf(alice), 'again', 'm2')).resolves.toEqual({ ok: true });
    expect(dmSends(radio)).toHaveLength(2);
    session.stop();
  });

  test('stop() before RESP_SENT fails the message once', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });
    transport.faults.replyTo('SEND_TXT_MSG', { delay: 7_000 });

    const pending = session.sendDmTextWithRetry(keyOf(alice), 'hello', 'm1');
    await advanceUntil(() => dmSends(radio).length === 1, { what: 'the first attempt' });
    session.stop();

    await expect(drive(pending, { timeoutMs: 1_000 })).resolves.toEqual({ ok: false, error: 'session stopped' });
    await settle(200_000);
    expect(dmSends(radio)).toHaveLength(1);
    expect(events.of('messageState')).toEqual([['m1', 'failed']]);
  });

  test('stop() from a listener on the ACK itself still resolves ok', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });
    // Registered before the retry's own listener, so it runs first.
    session.events.on('messageState', (_id, state) => {
      if (state === 'ack') session.stop();
    });

    const result = await drive(session.sendDmTextWithRetry(keyOf(alice), 'hello', 'm1'));

    expect(result).toEqual({ ok: true });
    expect(events.of('messageState')).toEqual([
      ['m1', 'sent'],
      ['m1', 'ack'],
    ]);
  });

  test("stop() and start() from the 'sent' listener: the old ACK is not credited after the restart", async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });
    session.events.on('messageState', (_id, state) => {
      if (state !== 'sent') return;
      session.stop();
      session.start();
    });

    const result = await drive(session.sendDmTextWithRetry(keyOf(alice), 'hello', 'm1'));
    expect(result).toEqual({ ok: false, error: 'session stopped' });
    // Alice acks; the radio pushes SEND_CONFIRMED to the restarted session.
    await advanceUntil(() => radio.frameLog.ofType('SEND_CONFIRMED', 'out').length > 0, { what: "Alice's ACK" });
    await settle(1_000);

    expect(dmSends(radio)).toHaveLength(1);
    expect(events.of('messageState')).toEqual([
      ['m1', 'sent'],
      ['m1', 'failed'],
    ]);
    session.stop();
  });

  test("a 'failed' listener that throws during stop() throws out of stop(), and the session can start again", async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice', ack: false });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });
    const boom = (_id: string, state: string) => {
      if (state === 'failed') throw new Error('listener failed');
    };

    const pending = session.sendDmTextWithRetry(keyOf(alice), 'anyone?', 'm1');
    await advanceUntil(() => events.of('messageState').some(([, s]) => s === 'sent'), { what: 'RESP_SENT' });
    session.events.on('messageState', boom);
    expect(() => session.stop()).toThrow('listener failed');
    session.events.off('messageState', boom);

    await expect(drive(pending, { timeoutMs: 1_000 })).resolves.toEqual({ ok: false, error: 'session stopped' });
    expect(events.of('messageState')).toEqual([
      ['m1', 'sent'],
      ['m1', 'failed'],
    ]);
    session.start();
    await settle(1_000);
    await expect(session.sendDmText(keyOf(alice), 'again', 'm2')).resolves.toEqual({ ok: true });
    session.stop();
  });

  test('refuses oversize text up front', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });

    const tooLong = 'x'.repeat(Features.MAX_DM_TEXT_BYTES + 1);
    await expect(session.sendDmTextWithRetry(keyOf(alice), tooLong, 'm1')).resolves.toMatchObject({ ok: false });
    await expect(session.sendDmTextWithRetry('c:nobody', 'hi', 'm2')).resolves.toMatchObject({ ok: false });
    await settle(1_000);
    expect(radio).not.toHaveReceivedCommand('SEND_TXT_MSG');
  });
});

describe('inbound DMs', () => {
  test('from a neighbour: drained on MSG_WAITING, stored as received with zero hops, and acked', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });

    const sent = alice.dm(radio, 'psst');
    await advanceUntil(() => session.state.getMessagesForKey(keyOf(alice)).length > 0, { what: 'the DM' });

    expect(radio).toHavePushed('MSG_WAITING');
    expect(radio).toHaveReceivedCommand('SYNC_NEXT_MESSAGE');
    const [message] = session.state.getMessagesForKey(keyOf(alice));
    expect(message).toMatchObject({
      key: keyOf(alice),
      fromPublicKeyHex: toHex(alice.publicKey),
      body: 'psst',
      state: 'received',
      ts: sent.timestamp * 1000,
      meta: { hops: 0, snr: 8 },
    });
    expect(events.of('messageUpserted')).toEqual([[message]]);
    await advanceUntil(() => alice.awaitingAcks.length === 0, { what: "Alice's ACK" });
  });

  test('through two repeaters by flood: hop count and the route from the RX log', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    const dale = world.repeater({ name: 'Dale' });
    world.link(alice, hill, { snr: 6, rssi: -95 });
    world.link(hill, dale, { snr: 5, rssi: -98 });
    world.link(dale, radio, { snr: 9, rssi: -70 });
    radio.knows(alice, hill, dale);
    const { session } = await connect({ radio, transport });

    alice.dm(radio, 'over the hill', { route: 'flood' });
    await advanceUntil(() => session.state.getMessagesForKey(keyOf(alice)).length > 0, { what: 'the DM' });

    const [message] = session.state.getMessagesForKey(keyOf(alice));
    expect(message.body).toBe('over the hill');
    expect(message.meta?.hops).toBe(2);
    expect(message.meta?.direct).toBeUndefined();
    // Origin and sink are labelled by name; the relays by their path hash.
    expect(message.meta?.paths?.map((p) => p.hops.map((h) => [h.kind, h.kind === 'hop' ? h.shortId : h.name]))).toEqual([
      [
        ['origin', 'Alice'],
        ['hop', hashOf(hill)],
        ['hop', hashOf(dale)],
        ['sink', 'Base'],
      ],
    ]);
    expect(message.meta?.paths?.[0].finalSnr).toBe(9);
  });

  test('direct-routed: marked direct, with no hop count', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    world.link(alice, hill, { snr: 6, rssi: -95 });
    world.link(hill, radio, { snr: 9, rssi: -70 });
    radio.knows(alice, hill);
    const { session } = await connect({ radio, transport });
    // A flood DM from the radio teaches both ends a path (PATH return, then
    // the reciprocal path).
    await drive(session.sendDmTextWithRetry(keyOf(alice), 'hi', 'm1'));
    await advanceUntil(() => alice.peer(radio)?.outPathLen === 1, { what: 'Alice to learn a path to the radio' });

    const sent = alice.dm(radio, 'direct reply');
    expect(sent.flood).toBe(false);
    await advanceUntil(() => session.state.getMessagesForKey(keyOf(alice)).some((m) => m.body === 'direct reply'), {
      what: 'the DM',
    });

    const message = session.state.getMessagesForKey(keyOf(alice)).find((m) => m.body === 'direct reply');
    expect(message?.meta).toMatchObject({ direct: true });
    expect(message?.meta?.hops).toBeUndefined();
  });

  test('a sender retry of the same DM merges into one message', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });

    const first = alice.dm(radio, 'did you get this?');
    await advanceUntil(() => events.of('messageUpserted').length === 1, { what: 'the first copy' });
    alice.dm(radio, 'did you get this?', { sentAt: first.timestamp, attempt: 1 });
    await advanceUntil(() => events.of('messageUpserted').length === 2, { what: 'the retry' });

    const messages = session.state.getMessagesForKey(keyOf(alice));
    expect(messages).toHaveLength(1);
    expect(messages[0].meta?.timesHeard).toBe(2);
    const [[a], [b]] = events.of('messageUpserted');
    expect(b.id).toBe(a.id);
  });
});

describe('inbound CLI commands (txt_type CLI_COMMAND)', () => {
  // Companion firmware ≥ v1.18 (MyMesh::onCLICommandRecv): a CLI_COMMAND from a
  // contact without the remote-CLI flag is queued to the app with txt_type 3.
  test('from a contact without remote CLI: cliCommandReceived, not a chat line', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });

    const sent = alice.dm(radio, 'set name pwned', { txtType: Protocol.TXT_TYPE.CLI_COMMAND });
    await advanceUntil(() => events.of('cliCommandReceived').length > 0, { what: 'the CLI command' });

    expect(radio).toHavePushed('MSG_WAITING');
    expect(events.of('cliCommandReceived')).toEqual([
      [
        {
          contactKey: keyOf(alice),
          senderPrefixHex: toHex(alice.publicKey.subarray(0, 6)),
          command: 'set name pwned',
          ts: sent.timestamp * 1000,
          receivedAt: expect.any(Number),
        },
      ],
    ]);
    expect(session.state.getMessagesForKey(keyOf(alice))).toEqual([]);
    expect(events.of('messageUpserted')).toEqual([]);
    expect(events.of('cliUnmatched')).toEqual([]);
    // The radio did not run it: no reply went back, and its name is unchanged.
    await settle(2_000);
    expect(alice.messages).toEqual([]);
    expect(radio.state.prefs.nodeName).not.toBe('pwned');
  });

  test('a DM queued behind a CLI command is still drained', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    // Both land in the radio's offline queue before the session connects, so
    // the handshake drain has to pull the DM after the CLI command.
    alice.dm(radio, 'ver', { txtType: Protocol.TXT_TYPE.CLI_COMMAND });
    await settle(2_000);
    alice.dm(radio, 'and hello');
    await settle(2_000);
    expect(radio.state.offlineQueue).toHaveLength(2);

    const { session, events } = await connect({ radio, transport });
    await advanceUntil(() => radio.frameLog.ofType('NO_MORE_MESSAGES', 'out').length > 0, {
      what: 'the drain to finish',
    });

    expect(radio.state.offlineQueue).toHaveLength(0);
    expect(events.of('cliCommandReceived')).toEqual([[expect.objectContaining({ command: 'ver' })]]);
    expect(session.state.getMessagesForKey(keyOf(alice)).map((m) => m.body)).toEqual(['and hello']);
  });

  test('from a contact with remote CLI: the radio runs it and the app sees nothing', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const entry = radio.state.findContact(alice.publicKey);
    if (!entry) throw new Error('Alice not on the radio');
    entry.flags |= CONTACT_FLAG_REMOTE_CLI;
    const { session, events } = await connect({ radio, transport });

    alice.dm(radio, 'ver', { txtType: Protocol.TXT_TYPE.CLI_COMMAND });
    await advanceUntil(() => alice.messages.length > 0, { what: "the radio's CLI reply" });

    expect(alice.messages).toEqual([expect.objectContaining({ txtType: Protocol.TXT_TYPE.CLI_DATA })]);
    await settle(1_000);
    expect(events.of('cliCommandReceived')).toEqual([]);
    expect(session.state.getMessagesForKey(keyOf(alice))).toEqual([]);
  });
});
