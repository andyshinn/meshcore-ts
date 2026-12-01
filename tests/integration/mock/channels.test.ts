import { hashtagChannelSecret, toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { Features, type MeshCoreSession } from '../../../src/index.js';
import { advanceUntil, connect, settle, test } from './support/mockRadio';
import { advanceUntilSettled } from './support/settled';

// Channel text against the mock's mesh: sendChannelText and what goes on air,
// inbound channel posts drained from the radio, registerChannelSend matching
// the relays of our own posts heard back through a repeater, and late copies
// of an inbound post that arrive after it was delivered.

const OPS_SECRET = '00112233445566778899aabbccddeeff';

const hashOf = (node: { publicKey: Uint8Array }) => toHex(node.publicKey.subarray(0, 1));

function channelKey(session: MeshCoreSession, name: string): string {
  const channel = session.state.getChannels().find((c) => c.name === name);
  if (!channel) throw new Error(`no channel ${name}`);
  return channel.key;
}

/** Relay hops of a path, by path hash. */
const relayHops = (path: { hops: { kind: string; shortId: string }[] }) =>
  path.hops.filter((h) => h.kind === 'hop').map((h) => h.shortId);

describe('sendChannelText', () => {
  test.override({
    mockRadioOptions: { radio: { name: 'Base', channels: ['Public', { name: 'Ops', secret: OPS_SECRET }, '#mesh'] } },
  });

  test('posts on Public: the radio floods "<name>: <text>" and a neighbour reads it', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    const { session, events } = await connect({ radio, transport });

    const sentAt = Math.floor(Date.now() / 1000);
    const result = await session.sendChannelText(channelKey(session, 'Public'), 'hello mesh');
    await settle(1_000);

    expect(result).toEqual({ ok: true, channelHash: alice.channels[0].hash, timestampUnix: sentAt });
    expect(radio).toHaveReceivedCommand('SEND_CHANNEL_TXT_MSG', { channelIdx: 0, text: 'hello mesh' });
    expect(radio).toHaveSentOnAir('GRP_TXT', { routeType: 'FLOOD' });
    expect(alice.channelMessages).toEqual([
      expect.objectContaining({
        channel: 'Public',
        sender: 'Base',
        message: 'hello mesh',
        timestamp: result.timestampUnix,
        hops: 0,
      }),
    ]);
    // Alice is a companion: she does not relay, so nothing comes back.
    expect(events.of('messagePathHeard')).toEqual([]);
  });

  test('posts on a private and a hashtag channel', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice', channels: [{ name: 'Ops', secret: OPS_SECRET }, '#mesh'] });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    const { session } = await connect({ radio, transport });

    const ops = await session.sendChannelText(channelKey(session, 'Ops'), 'ops only');
    const mesh = await session.sendChannelText(channelKey(session, '#mesh'), 'tagged');
    await settle(1_000);

    expect(ops).toMatchObject({ ok: true, channelHash: alice.channels[0].hash });
    expect(mesh).toMatchObject({ ok: true, channelHash: alice.channels[1].hash });
    expect(toHex(alice.channels[1].secret.subarray(0, 16))).toBe(toHex(hashtagChannelSecret('#mesh')));
    expect(alice.channelMessages.map((m) => [m.channel, m.text])).toEqual([
      ['Ops', 'Base: ops only'],
      ['#mesh', 'Base: tagged'],
    ]);
  });

  test('refuses an unknown channel and text over the budget without writing', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(session.sendChannelText('ch:nope', 'hi')).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/unknown channel/),
    });
    const budget = Features.channelTextBudget('Base');
    await expect(session.sendChannelText(channelKey(session, 'Public'), 'x'.repeat(budget + 1))).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(`max ${budget}`),
    });
    await settle(1_000);
    expect(radio).not.toHaveReceivedCommand('SEND_CHANNEL_TXT_MSG');
  });

  test('the longest text the budget allows goes out whole', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    const { session } = await connect({ radio, transport });
    const text = 'y'.repeat(Features.channelTextBudget('Base'));

    await expect(session.sendChannelText(channelKey(session, 'Public'), text)).resolves.toMatchObject({ ok: true });
    await settle(1_000);

    expect(alice.channelMessages.map((m) => m.message)).toEqual([text]);
  });

  test('a lost reply resolves timedOut, with the timestamp of what may have gone out', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    const { session } = await connect({ radio, transport });
    transport.faults.dropNext = 1;

    const result = await advanceUntilSettled(session.sendChannelText(channelKey(session, 'Public'), 'lost ok'));

    expect(result).toMatchObject({ ok: false, timedOut: true });
    // The radio did send it; only its RESP_OK went missing.
    expect(alice.channelMessages).toEqual([expect.objectContaining({ timestamp: result.timestampUnix })]);
  });
});

describe('registerChannelSend', () => {
  test('a repeater relay of our post is attributed to the registered message', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    world.link(hill, alice, { snr: 4, rssi: -101 });
    const { session, events } = await connect({ radio, transport });

    const sent = await session.sendChannelText(channelKey(session, 'Public'), 'is anyone there');
    if (!sent.ok || sent.channelHash === undefined) throw new Error(`send failed: ${sent.error}`);
    session.registerChannelSend({ messageId: 'mine-1', channelHash: sent.channelHash, timestampUnix: sent.timestampUnix });
    await advanceUntil(() => events.of('messagePathHeard').length > 0, { what: 'the relay to be heard' });

    expect(hill).toHaveSentOnAir('GRP_TXT', { hops: 1 });
    expect(radio).toHavePushed('LOG_RX_DATA');
    const [[heard]] = events.of('messagePathHeard');
    expect(heard.id).toBe('mine-1');
    expect(relayHops(heard.path)).toEqual([hashOf(hill)]);
    expect(heard.path.finalSnr).toBe(9.5);
    expect(alice.channelMessages.map((m) => m.message)).toEqual(['is anyone there']);
    // The radio drops its own packet coming back: no inbound channel message.
    await settle(2_000);
    expect(session.state.getMessagesForKey(channelKey(session, 'Public'))).toEqual([]);
  });

  test('two posts a few seconds apart are each matched to their own relay', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    const { session, events } = await connect({ radio, transport });
    const key = channelKey(session, 'Public');

    for (const [id, text] of [
      ['a', 'first post'],
      ['b', 'second post'],
    ] as const) {
      const sent = await session.sendChannelText(key, text);
      if (!sent.ok || sent.channelHash === undefined) throw new Error(`send failed: ${sent.error}`);
      session.registerChannelSend({ messageId: id, channelHash: sent.channelHash, timestampUnix: sent.timestampUnix });
      await settle(2_000);
    }

    expect(events.of('messagePathHeard').map(([p]) => p.id)).toEqual(['a', 'b']);
  });

  test('an unregistered post, and a relay of someone else, are not attributed', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop' });
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    world.link(hill, alice, { snr: 4, rssi: -101 });
    const { session, events } = await connect({ radio, transport });
    const key = channelKey(session, 'Public');

    const mine = await session.sendChannelText(key, 'not registered');
    await settle(2_000);
    // Register a send, then hear Alice's post relayed by Hilltop on the same channel.
    session.registerChannelSend({
      messageId: 'mine-2',
      channelHash: mine.channelHash ?? 0,
      timestampUnix: (mine.timestampUnix ?? 0) + 100,
    });
    alice.channelPost('Public', 'from alice');
    await advanceUntil(() => session.state.getMessagesForKey(key).length > 0, { what: "Alice's post" });
    await settle(2_000);

    expect(events.of('messagePathHeard')).toEqual([]);
  });
});

describe('inbound channel text', () => {
  test.override({
    mockRadioOptions: { radio: { name: 'Base', channels: ['Public', { name: 'Ops', secret: OPS_SECRET }] } },
  });

  test('from a neighbour: stored on the channel with the sender split out', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice', channels: ['Public', { name: 'Ops', secret: OPS_SECRET }] });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    const { session, events } = await connect({ radio, transport });
    const key = channelKey(session, 'Ops');

    const entry = alice.channelPost({ name: 'Ops', secret: OPS_SECRET }, 'standup in 5');
    await advanceUntil(() => session.state.getMessagesForKey(key).length > 0, { what: 'the post' });

    expect(entry).toBeDefined();
    expect(radio).toHavePushed('MSG_WAITING');
    const [message] = session.state.getMessagesForKey(key);
    expect(message).toMatchObject({
      key,
      body: 'standup in 5',
      fromPublicKeyHex: 'name:Alice',
      state: 'received',
      meta: { snr: 8 },
    });
    // Heard straight from Alice: one path, no relays.
    expect(message.meta?.paths?.map(relayHops)).toEqual([[]]);
    expect(events.of('messageUpserted').map(([m]) => [m.id, m.body])).toEqual([[message.id, 'standup in 5']]);
    expect(session.state.getMessagesForKey(channelKey(session, 'Public'))).toEqual([]);
  });

  test('through a repeater: the route comes from the RX log', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    world.link(alice, hill, { snr: 6, rssi: -95 });
    world.link(hill, radio, { snr: 9, rssi: -70 });
    const { session } = await connect({ radio, transport });
    const key = channelKey(session, 'Public');

    alice.channelPost('Public', 'via the hill');
    await advanceUntil(() => session.state.getMessagesForKey(key).length > 0, { what: 'the post' });

    const [message] = session.state.getMessagesForKey(key);
    expect(message.body).toBe('via the hill');
    expect(message.meta?.paths?.map(relayHops)).toEqual([[hashOf(hill)]]);
    expect(message.meta?.paths?.[0].finalSnr).toBe(9);
  });

  test('a copy over a longer route that lands after delivery is merged in as a second path', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    const dale = world.repeater({ name: 'Dale' });
    const ridge = world.repeater({ name: 'Ridge' });
    // Short route: Alice → Hilltop → radio. Long, slow route: Alice → Dale → Ridge → radio.
    world.link(alice, hill, { snr: 6, rssi: -95 });
    world.link(hill, radio, { snr: 9, rssi: -70 });
    world.link(alice, dale, { snr: 5, rssi: -99, latency: '2s' });
    world.link(dale, ridge, { snr: 5, rssi: -99, latency: '2s' });
    world.link(ridge, radio, { snr: 3, rssi: -105, latency: '2s' });
    const { session, events } = await connect({ radio, transport });
    const key = channelKey(session, 'Public');

    alice.channelPost('Public', 'two ways');
    await advanceUntil(() => session.state.getMessagesForKey(key).length > 0, { what: 'the first copy' });
    const [first] = session.state.getMessagesForKey(key);
    expect(first.meta?.paths?.map(relayHops)).toEqual([[hashOf(hill)]]);

    await advanceUntil(() => (session.state.getMessagesForKey(key)[0].meta?.paths?.length ?? 0) > 1, {
      what: 'the late copy',
    });

    const messages = session.state.getMessagesForKey(key);
    expect(messages).toHaveLength(1);
    expect(messages[0].meta?.paths?.map(relayHops)).toEqual([[hashOf(hill)], [hashOf(dale), hashOf(ridge)]]);
    expect(messages[0].meta?.timesHeard).toBe(2);
    // The radio deduplicated the late copy: only one CHANNEL_MSG_RECV was ever queued.
    expect(radio.frameLog.ofType('CHANNEL_MSG_RECV_V3', 'out')).toHaveLength(1);
    const upserts = events.of('messageUpserted').map(([m]) => m.id);
    expect(upserts).toEqual([first.id, first.id]);
  });
});
