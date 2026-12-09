import { Buffer } from 'node:buffer';
import { describe, expect, onTestFinished } from 'vitest';
import { Features, MeshCoreSession } from '../../../src/index.js';
import { advanceUntil, connect, keyOf, settle, test } from './support/mockRadio';

// The radio's offline message queue: firmware puts every received message in
// it and, when a client is connected, pushes PUSH_CODE_MSG_WAITING. The client
// pulls with CMD_SYNC_NEXT_MESSAGE until RESP_CODE_NO_MORE_MESSAGES. The
// session drains once at the end of the handshake and again on every
// MSG_WAITING.

const publicKey = (session: MeshCoreSession) => session.findChannelByName('Public')?.key ?? '';

describe('messages queued while no client was connected', () => {
  test('are drained by the handshake, oldest first', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);

    // No client: the radio queues without pushing anything.
    await transport.close();
    await world.play((s) =>
      s
        .dm({ from: alice, text: 'first' })
        .wait('2s')
        .channelPost({ from: alice, channel: 'Public', text: 'second' })
        .wait('2s')
        .dm({ from: alice, text: 'third' })
        .wait('2s'),
    );
    expect(radio.state.offlineQueue).toHaveLength(3);
    expect(radio).not.toHavePushed('MSG_WAITING');

    const { session, events } = await connect({ radio, transport: radio.connectInProcess() });

    expect(radio.state.offlineQueue).toHaveLength(0);
    // Three messages, then NO_MORE_MESSAGES.
    expect(radio.frameLog.ofType('SYNC_NEXT_MESSAGE', 'in')).toHaveLength(4);
    expect(events.of('messageUpserted').map(([m]) => m.body)).toEqual(['first', 'second', 'third']);
    expect(session.state.getMessagesForKey(keyOf(alice)).map((m) => m.body)).toEqual(['first', 'third']);
    expect(session.state.getMessagesForKey(publicKey(session))).toEqual([
      // A channel message carries only the sender's name.
      expect.objectContaining({ body: 'second', fromPublicKeyHex: 'name:Alice' }),
    ]);
  });
});

describe('MSG_WAITING after the handshake', () => {
  test('a DM is pulled as soon as the radio announces it', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });
    const drainsBefore = radio.frameLog.ofType('SYNC_NEXT_MESSAGE', 'in').length;

    alice.dm(radio, 'psst');
    await advanceUntil(() => events.of('messageUpserted').length > 0, { what: 'the DM to reach the session' });

    const push = radio.frameLog.ofType('MSG_WAITING', 'out')[0];
    const pulls = radio.frameLog.ofType('SYNC_NEXT_MESSAGE', 'in').slice(drainsBefore);
    expect(push).toBeDefined();
    expect(pulls[0].seq).toBeGreaterThan(push.seq);
    expect(session.state.getMessagesForKey(keyOf(alice))).toEqual([
      expect.objectContaining({ body: 'psst', fromPublicKeyHex: keyOf(alice).slice(2) }),
    ]);

    // The round ends with NO_MORE_MESSAGES and the queue is empty.
    await advanceUntil(() => radio.frameLog.ofType('NO_MORE_MESSAGES', 'out').length >= 2, {
      what: 'NO_MORE_MESSAGES',
    });
    expect(radio.state.offlineQueue).toHaveLength(0);
  });

  test('a burst is drained in one round, in order', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    world.link(radio, bob, { snr: 6, rssi: -90 });
    radio.knows(alice, bob);
    const { session, events } = await connect({ radio, transport });

    alice.dm(radio, 'one');
    bob.dm(radio, 'two');
    alice.channelPost('Public', 'three');
    await advanceUntil(() => events.of('messageUpserted').length >= 3, { what: 'three messages' });
    await settle(1_000);

    expect(events.of('messageUpserted').map(([m]) => m.body)).toEqual(['one', 'two', 'three']);
    expect(session.state.getMessagesForKey(keyOf(bob)).map((m) => m.body)).toEqual(['two']);
    expect(radio.state.offlineQueue).toHaveLength(0);
    // Each message is pulled once: no duplicate deliveries.
    expect(events.of('messageUpserted')).toHaveLength(3);
  });
});

describe('a message that arrives during the handshake', () => {
  test('is drained once the handshake is done', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);

    const session = new MeshCoreSession({ transport });
    const bodies: string[] = [];
    session.events.on('messageUpserted', (m) => bodies.push(m.body));
    session.start();
    onTestFinished(() => session.stop());

    await advanceUntil(() => session.getSyncProgress().channels.done >= 10, { what: 'channel slot 10' });
    alice.dm(radio, 'mid-sync');
    await advanceUntil(() => session.getSyncProgress().phase === 'done', { what: 'phase done' });
    await advanceUntil(() => bodies.length > 0, { what: 'the DM' });
    await settle(1_000);

    expect(radio).toHavePushed('MSG_WAITING');
    expect(bodies).toEqual(['mid-sync']);
    expect(radio.state.offlineQueue).toHaveLength(0);
  });
});

describe('suppressed message ids seeded before start()', () => {
  test('a queued suppressed channel post is skipped and the drain continues past it', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);

    await transport.close();
    await world.play((s) =>
      s
        .channelPost({ from: alice, channel: 'Public', text: 'deleted last session' })
        .wait('2s')
        .channelPost({ from: alice, channel: 'Public', text: 'still here' })
        .wait('2s'),
    );
    expect(radio.state.offlineQueue).toHaveLength(2);
    // The sender timestamp is a u32 LE at offset 4 in RESP_CHANNEL_MSG_RECV
    // (0x08, queued while no V3 client was attached) and 7 in the V3 frame.
    const first = Buffer.from(radio.state.offlineQueue[0]);
    const ts = first.readUInt32LE(first[0] === 0x11 ? 7 : 4);
    const deletedId = Features.channelMessageId('ch:Public', ts, 'Alice: deleted last session');

    const { session, events } = await connect(
      { radio, transport: radio.connectInProcess() },
      { beforeStart: (s) => s.state.suppressMessageIds(deletedId) },
    );

    expect(radio.state.offlineQueue).toHaveLength(0);
    expect(events.of('messageUpserted').map(([m]) => m.body)).toEqual(['still here']);
    expect(session.state.getMessagesForKey(publicKey(session)).map((m) => m.body)).toEqual(['still here']);
    expect(session.state.suppressedMessageIds()).toEqual([deletedId]);
  });
});
