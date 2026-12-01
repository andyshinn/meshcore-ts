import { describe, expect, onTestFinished } from 'vitest';
import { Errors, MeshCoreSession } from '../../../src/index.js';
import { advanceUntil, connect, keyOf, settle, test } from './support/mockRadio';
import { ReconnectableTransport } from './support/reconnectable';

// The transport lifecycle as the session sees it: a link the radio drops
// (`faults.disconnect()`), what that does to session state and to requests in
// flight, and a reconnect on a fresh in-process link with a full re-sync.

/** Settle a promise into `{ value }` or `{ error }` so a rejection can be inspected later. */
function outcome<T>(p: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  return p.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

describe('the radio drops the link', () => {
  test('transport state goes idle and the session forgets the connection', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    expect(session.getTransportState()).toBe('connected');
    expect(session.getDevicePresence()).toHaveLength(1);
    events.clear();

    transport.faults.disconnect();
    await settle(0);

    expect(session.getTransportState()).toBe('idle');
    expect(events.of('transportState')).toEqual([['idle']]);
    expect(radio.connections).toEqual([]);
    expect(session.getSyncProgress()).toEqual({
      phase: 'idle',
      channels: { done: 0, total: 0 },
      contacts: { done: 0, total: 0 },
    });
    expect(session.getDevicePresence()).toEqual([]);
    expect(events.of('channelPresence')).toEqual([[[]]]);
    // The model keeps what it learned: channels and contacts survive the drop.
    expect(session.state.getChannels().map((c) => c.name)).toEqual(['Public']);

    // No more polling on a dead link.
    const seen = radio.frames.length;
    await settle(120_000);
    expect(radio.frames.length).toBe(seen);
  });

  test('requests in flight settle at once instead of waiting out their timeouts', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    // The radio answers, but too late to reach the client before the drop.
    transport.faults.delay = '30s';

    const typed = outcome(session.getDeviceTime()); // typed reply (RESP_CURR_TIME)
    const acked = outcome(session.setDeviceTime(Math.floor(Date.now() / 1000) + 5)); // RESP_OK / RESP_ERR
    const contacts = outcome(session.getContacts()); // contact stream waiters
    await settle(100);
    expect(radio).toHaveReceivedCommand('GET_DEVICE_TIME');
    expect(radio).toHaveReceivedCommand('SET_DEVICE_TIME');
    expect(radio.frameLog.ofType('GET_CONTACTS', 'in')).toHaveLength(2);

    const droppedAt = Date.now();
    transport.faults.disconnect();
    await settle(0);

    const [t, a, c] = await Promise.all([typed, acked, contacts]);
    expect(Date.now()).toBe(droppedAt);
    expect(t).toEqual({ error: new Error('transport disconnected') });
    // An ack waiter torn down by the drop surfaces as a bare ProtocolError, the
    // same as a RESP_ERR without an error byte.
    expect('error' in a && a.error).toBeInstanceOf(Errors.ProtocolError);
    expect('error' in a && (a.error as InstanceType<typeof Errors.ProtocolError>).errorCode).toBeUndefined();
    expect(c).toEqual({ value: [] });
  });

  test('commands issued after the drop fail fast', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    transport.faults.disconnect();
    await settle(0);

    const t = outcome(session.getDeviceTime());
    await settle(0);
    expect(await t).toEqual({ error: new Error('in-process transport: not connected') });
  });

  test('a drop during the handshake ends with the session idle', async ({ world, radio, transport }) => {
    radio.knows(world.companion({ name: 'Alice' }));
    const session = new MeshCoreSession({ transport });
    session.start();
    onTestFinished(() => session.stop());

    await advanceUntil(() => session.getSyncProgress().channels.done >= 10, { what: 'channel slot 10' });
    transport.faults.disconnect();
    await settle(10_000);

    expect(session.getTransportState()).toBe('idle');
    expect(session.getSyncProgress()).toEqual({
      phase: 'idle',
      channels: { done: 0, total: 0 },
      contacts: { done: 0, total: 0 },
    });
  });

  // LIBRARY BUG: the handshake is not abandoned when the link drops. The
  // teardown resets progress to idle, but the handshake's channel loop keeps
  // running on the dead link: it emits `syncProgress` 'idle 11/40' … 'idle
  // 40/40', then 'done 40/40' (a finished sync on a disconnected session),
  // and only returns to 'idle 0/0' when its GET_BATT_AND_STORAGE write fails
  // ("handshake failed: in-process transport: not connected"). After the drop
  // the only progress event should be the reset.
  test.fails('a drop during the handshake reports no further progress', async ({ world, radio, transport }) => {
    radio.knows(world.companion({ name: 'Alice' }));
    const session = new MeshCoreSession({ transport });
    const progress: string[] = [];
    session.events.on('syncProgress', (p) => progress.push(`${p.phase} ${p.channels.done}/${p.channels.total}`));
    session.start();
    onTestFinished(() => session.stop());

    await advanceUntil(() => session.getSyncProgress().channels.done >= 10, { what: 'channel slot 10' });
    progress.length = 0;
    transport.faults.disconnect();
    await settle(10_000);

    expect(progress).toEqual(['idle 0/0']);
  });
});

describe('reconnect', () => {
  test('a fresh link runs the handshake again and picks up what changed meanwhile', async ({ world, radio }) => {
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    const carol = world.companion({ name: 'Carol' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice, bob);
    const transport = new ReconnectableTransport(radio);
    const { session, events } = await connect({ radio, transport });
    const firstLink = transport.current.connection.id;

    transport.disconnect();
    await settle(0);
    expect(session.getTransportState()).toBe('idle');

    // While we are away: Bob is removed from the radio, Carol is added, and
    // Alice sends a DM that waits in the offline queue.
    radio.state.contacts = radio.state.contacts.filter((c) => c.name !== 'Bob');
    radio.knows(carol);
    await world.play((s) => s.dm({ from: alice, text: 'while you were out' }).wait('2s'));
    expect(radio.state.offlineQueue).toHaveLength(1);
    events.clear();

    transport.reconnect();
    const after = radio.frameLog.lastSeq;
    await advanceUntil(() => session.getSyncProgress().phase === 'done', { what: 'the second handshake' });
    await advanceUntil(() => radio.frames.some((f) => f.seq > after && f.type === 'NO_MORE_MESSAGES'), {
      what: 'the second drain',
    });

    expect(transport.current.connection.id).not.toBe(firstLink);
    expect(events.of('transportState')).toEqual([['connected']]);
    expect(radio.frameLog.ofType('DEVICE_QUERY', 'in').filter((f) => f.seq > after)).toHaveLength(1);
    expect(radio.frameLog.ofType('APP_START', 'in').filter((f) => f.seq > after)).toHaveLength(1);
    expect(radio.frameLog.ofType('GET_CHANNEL', 'in').filter((f) => f.seq > after)).toHaveLength(40);

    const phases = events.of('syncProgress').map(([p]) => p.phase);
    expect(phases[0]).toBe('syncing');
    expect(phases.at(-1)).toBe('done');
    expect(session.getSyncProgress()).toMatchObject({ contacts: { done: 2, total: 2 } });
    expect(session.getDevicePresence()).toHaveLength(1);

    expect(session.state.getContacts().map((c) => c.name)).toEqual(['Alice', 'Carol']);
    expect(events.of('contactRemoved')).toEqual([[keyOf(bob)]]);
    expect(events.of('contactUpserted').map(([c]) => c.name)).toEqual(['Alice', 'Carol']);
    expect(events.of('contactsSynced')).toEqual([[expect.objectContaining({ count: 2 })]]);

    expect(events.of('messageUpserted').map(([m]) => m.body)).toEqual(['while you were out']);
    expect(radio.state.offlineQueue).toHaveLength(0);
  });

  test('requests made after the reconnect get their own replies', async ({ radio }) => {
    const transport = new ReconnectableTransport(radio);
    const { session } = await connect({ radio, transport });
    // A reply still on its way when the link drops is lost with the link.
    transport.current.faults.delay = '3s';
    const lost = outcome(session.getDeviceTime());
    await settle(100);
    transport.disconnect();
    await settle(0);
    expect(await lost).toEqual({ error: new Error('transport disconnected') });

    transport.reconnect();
    const after = radio.frameLog.lastSeq;
    await advanceUntil(() => radio.frames.some((f) => f.seq > after && f.type === 'NO_MORE_MESSAGES'), {
      what: 'the second handshake and drain',
    });
    const asked = radio.frameLog.lastSeq;
    const fresh = outcome(session.getDeviceTime());
    await advanceUntil(() => radio.frames.some((f) => f.seq > asked && f.type === 'CURR_TIME'), { what: 'CURR_TIME' });
    const [reply] = radio.frameLog.ofType('CURR_TIME', 'out').filter((f) => f.seq > asked);
    expect(await fresh).toEqual({ value: (reply.frame as { epochSecs: number }).epochSecs });
  });
});

describe('reconnect during the handshake', () => {
  // LIBRARY BUG: same root cause as 'a drop during the handshake reports no
  // further progress'. When the link comes back before the abandoned
  // handshake's channel loop has finished (it takes 40 × 50 ms), both
  // handshakes run on the new link at once: the radio sees ~70 GET_CHANNEL,
  // two GET_BATT_AND_STORAGE / GET_DEVICE_TIME / SYNC_NEXT_MESSAGE runs, and
  // `syncProgress` jumps between the two loops' counters (channels 40 → 27)
  // and reports 'done' while the new handshake is still at slot 26. A
  // reconnect should run exactly one handshake.
  test.fails('runs one handshake, with progress that never moves backwards', async ({ world, radio }) => {
    radio.knows(world.companion({ name: 'Alice' }));
    const transport = new ReconnectableTransport(radio);
    const session = new MeshCoreSession({ transport });
    const progress: { phase: string; channels: number }[] = [];
    session.events.on('syncProgress', (p) => progress.push({ phase: p.phase, channels: p.channels.done }));
    session.start();
    onTestFinished(() => session.stop());

    await advanceUntil(() => session.getSyncProgress().channels.done >= 10, { what: 'channel slot 10' });
    transport.disconnect();
    await settle(0);
    progress.length = 0;
    const after = radio.frameLog.lastSeq;
    transport.reconnect();
    await advanceUntil(() => radio.frames.some((f) => f.seq > after && f.type === 'NO_MORE_MESSAGES'), {
      what: 'the second handshake and drain',
    });
    await settle(5_000);

    const since = (type: string) => radio.frameLog.ofType(type, 'in').filter((f) => f.seq > after);
    expect(since('GET_CHANNEL')).toHaveLength(40);
    expect(since('GET_DEVICE_TIME')).toHaveLength(1);
    expect(since('SYNC_NEXT_MESSAGE')).toHaveLength(1);
    const firstDone = progress.findIndex((p) => p.phase === 'done');
    expect(progress[firstDone]).toEqual({ phase: 'done', channels: 40 });
    for (let i = 1; i < progress.length; i += 1) {
      expect(progress[i].channels).toBeGreaterThanOrEqual(progress[i - 1].channels);
    }
  });
});

describe('stop()', () => {
  test('stops the polling on a link that stays open', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await settle(60_000);
    const polls = radio.frameLog.ofType('DEVICE_QUERY', 'in').length;
    expect(polls).toBeGreaterThan(1);

    session.stop();
    await settle(180_000);
    expect(radio.frameLog.ofType('DEVICE_QUERY', 'in')).toHaveLength(polls);
    expect(session.getTransportState()).toBe('connected');
    expect(session.getSyncProgress().phase).toBe('idle');
  });
});
