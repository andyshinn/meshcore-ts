import { AUTO_ADD, type MockRadio } from '@andyshinn/meshcore-mock-radio';
import { describe, expect, onTestFinished } from 'vitest';
import { MeshCoreSession } from '../../../src/index.js';
import { advanceUntil, connect, keyOf, test } from './support/mockRadio';

// What the connect handshake reports while it runs, and how a contact sync
// (the handshake's and a later `getContacts()`) reaches consumers: the
// progress phases, the per-contact deltas, the coalesced snapshot and the
// end-of-sync summary. handshake.test.ts covers the state it ends with.

describe('sync progress', () => {
  test('runs idle → syncing → done, channels 0..40 and contacts 0..N, never backwards', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    const hill = world.repeater({ name: 'Hilltop' });
    radio.knows(alice, bob, hill);

    const { session, events } = await connect({ radio, transport });

    const progress = events.of('syncProgress').map(([p]) => p);
    expect(progress[0]).toEqual({
      phase: 'syncing',
      channels: { done: 0, total: 40 },
      contacts: { done: 0, total: 0 },
    });
    expect(progress.at(-1)).toEqual({
      phase: 'done',
      channels: { done: 40, total: 40 },
      contacts: { done: 3, total: 3 },
    });
    expect(session.getSyncProgress()).toEqual(progress.at(-1));

    // One 'syncing' run, then 'done': no phase flips back mid-handshake.
    const phases = progress.map((p) => p.phase);
    expect(phases.lastIndexOf('syncing')).toBeLessThan(phases.indexOf('done'));
    expect(phases.slice(phases.indexOf('done')).every((p) => p === 'done')).toBe(true);

    // The contact total arrives (CONTACTS_START) before the first channel slot
    // is counted, so neither bar ever moves backwards or overshoots its total.
    const firstChannel = progress.findIndex((p) => p.channels.done > 0);
    expect(progress[firstChannel].contacts.total).toBe(3);
    for (let i = 1; i < progress.length; i += 1) {
      const [prev, cur] = [progress[i - 1], progress[i]];
      expect(cur.channels.done).toBeGreaterThanOrEqual(prev.channels.done);
      expect(cur.contacts.done).toBeGreaterThanOrEqual(prev.contacts.done);
      expect(cur.contacts.done).toBeLessThanOrEqual(cur.contacts.total);
    }
    expect(progress.map((p) => p.channels.done).filter((n, i, a) => n !== a[i - 1])).toEqual(
      Array.from({ length: 41 }, (_, i) => i),
    );
  });

  test('getSyncProgress is idle before start()', async ({ radio, transport }) => {
    const session = new MeshCoreSession({ transport });
    expect(session.getSyncProgress()).toEqual({
      phase: 'idle',
      channels: { done: 0, total: 0 },
      contacts: { done: 0, total: 0 },
    });
    expect(radio).not.toHaveReceivedCommand('DEVICE_QUERY');
  });
});

describe('sync progress on an empty radio', () => {
  test.override({ mockRadioOptions: { radio: { channels: [] } } });

  test('reaches done on a radio with no contacts and no channels', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    expect(session.getSyncProgress()).toEqual({
      phase: 'done',
      channels: { done: 40, total: 40 },
      contacts: { done: 0, total: 0 },
    });
    expect(session.state.getChannels()).toEqual([]);
    expect(session.getDevicePresence()).toEqual([]);
    expect(events.of('contactsSynced')).toEqual([[{ count: 0, mostRecentLastmod: 0 }]]);
  });
});

describe('channel slots', () => {
  test.override({
    mockRadioOptions: {
      radio: { channels: ['Public', '#mesh', { name: 'Ops', secret: '00112233445566778899aabbccddeeff' }] },
    },
  });

  test('reads all 40 slots and reports every configured channel as present', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });

    expect(radio.frameLog.ofType('GET_CHANNEL', 'in').map((f) => (f.frame as { channelIdx: number }).channelIdx)).toEqual(
      Array.from({ length: 40 }, (_, i) => i),
    );
    const channels = session.state.getChannels();
    expect(channels.map((c) => [c.idx, c.name])).toEqual([
      [0, 'Public'],
      [1, '#mesh'],
      [2, 'Ops'],
    ]);
    expect([...session.getDevicePresence()].sort()).toEqual(channels.map((c) => c.key).sort());
    // Presence is cleared at connect, then grows one channel per reply.
    const presence = events.of('channelPresence').map(([keys]) => keys.length);
    expect(presence[0]).toBe(0);
    expect(presence.at(-1)).toBe(3);
    expect(session.findChannelByName('Ops')?.idx).toBe(2);
  });
});

describe('contact sync events', () => {
  test('the handshake emits one delta per contact, one snapshot, then the summary', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    const hill = world.repeater({ name: 'Hilltop' });
    radio.knows(alice, bob, hill);

    const { events } = await connect({ radio, transport });

    expect(events.of('contactUpserted').map(([c]) => c.key)).toEqual([keyOf(alice), keyOf(bob), keyOf(hill)]);
    // The full-list snapshot is coalesced to one emit for the whole sync.
    const snapshots = events.of('contacts');
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0][0].map((c) => c.name)).toEqual(['Alice', 'Bob', 'Hilltop']);
    const newest = Math.max(...radio.state.contacts.map((c) => c.lastmod));
    expect(events.of('contactsSynced')).toEqual([[{ count: 3, mostRecentLastmod: newest }]]);
    expect(events.of('contactRemoved')).toEqual([]);

    // contactsSynced lands after the snapshot it summarises.
    const names = events.all.map((e) => e.name);
    expect(names.indexOf('contactsSynced')).toBeGreaterThan(names.indexOf('contacts'));
    expect(events.of('contactObserved').map(([r, source]) => [r.name, source])).toEqual([
      ['Alice', 'sync'],
      ['Bob', 'sync'],
      ['Hilltop', 'sync'],
    ]);
  });

  test('getContacts() re-syncs: new contacts are upserted, ones gone from the radio removed', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    const carol = world.companion({ name: 'Carol' });
    radio.knows(alice, bob);
    const { session, events } = await connect({ radio, transport });
    events.clear();

    // Another client changed the radio's table while we were connected: Bob
    // removed, Carol added. Firmware sends no push for either.
    radio.state.contacts = radio.state.contacts.filter((c) => c.name !== 'Bob');
    radio.knows(carol);

    const pending = session.getContacts();
    await advanceUntil(() => events.of('contactsSynced').length > 0, { what: 'contactsSynced' });
    const contacts = await pending;

    expect(radio).toHaveReceivedCommand('GET_CONTACTS');
    expect(contacts.map((c) => c.name)).toEqual(['Alice', 'Carol']);
    expect(session.state.getContact(keyOf(bob))).toBeNull();
    expect(events.of('contactRemoved')).toEqual([[keyOf(bob)]]);
    expect(events.of('contactUpserted').map(([c]) => c.name)).toEqual(['Alice', 'Carol']);
    expect(events.of('contacts')).toHaveLength(1);
    expect(events.of('contactsSynced')).toEqual([[expect.objectContaining({ count: 2 })]]);
    // A user-initiated sync does not move the handshake's progress phase.
    expect(session.getSyncProgress().phase).toBe('done');
  });
});

describe('re-sync getters', () => {
  test.override({ mockRadioOptions: { radio: { channels: ['Public', '#mesh', '#ops'] } } });

  test('getChannels() and getChannel() re-read the slots; a deleted channel loses its presence', async ({
    radio,
    transport,
  }) => {
    const { session, events } = await connect({ radio, transport });
    expect(session.state.getChannels().map((c) => c.name)).toEqual(['Public', '#mesh', '#ops']);
    const mesh = session.findChannelByName('#mesh');
    events.clear();

    // Another client deletes #mesh (an empty name and zero key, the way
    // SET_CHANNEL clears a slot).
    radio.state.channels[1] = { index: 1, name: '', secret: new Uint8Array(32), hash: 0 };

    const before = radio.frameLog.lastSeq;
    const pending = session.getChannels();
    await advanceUntil(() => radio.frames.filter((f) => f.seq > before && f.type === 'CHANNEL_INFO').length >= 40, {
      what: '40 CHANNEL_INFO replies',
    });
    const channels = await pending;

    // The model keeps channels it has seen (consumers may persist them); the
    // presence set is what says which ones the radio holds now.
    expect(channels.map((c) => c.name)).toEqual(['Public', '#mesh', '#ops']);
    expect(session.getDevicePresence()).not.toContain(mesh?.key);
    expect(session.getDevicePresence()).toHaveLength(2);
    expect(events.of('channelPresence').at(-1)?.[0]).toHaveLength(2);

    const one = session.getChannel(2);
    await advanceUntil(() => radio.frameLog.ofType('GET_CHANNEL', 'in').length > 80, { what: 'GET_CHANNEL 2' });
    expect(await one).toMatchObject({ idx: 2, name: '#ops', kind: 'hashtag' });
  });

  test('getSelfInfo() re-reads identity a change on the radio made', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();
    radio.state.prefs.nodeName = 'Renamed';

    const pending = session.getSelfInfo();
    await advanceUntil(() => radio.frameLog.ofType('SELF_INFO', 'out').length >= 2, { what: 'SELF_INFO' });
    expect(await pending).toMatchObject({ name: 'Renamed' });
    expect(session.state.getDeviceIdentity().name).toBe('Renamed');
    expect(events.of('deviceIdentity').at(-1)?.[0]).toMatchObject({ name: 'Renamed' });
  });

  test('a getter called during the handshake waits for it instead of interleaving', async ({ radio, transport }) => {
    const session = new MeshCoreSession({ transport });
    session.start();
    onTestFinished(() => session.stop());
    await advanceUntil(() => session.getSyncProgress().channels.done >= 5, { what: 'channel slot 5' });

    const pending = session.getChannels();
    await advanceUntil(() => radio.frameLog.ofType('GET_CHANNEL', 'in').length >= 80, { what: '80 GET_CHANNEL' });
    await pending;

    // The handshake's 40 slots, then the getter's 40, each run in order.
    const slots = radio.frameLog.ofType('GET_CHANNEL', 'in').map((f) => (f.frame as { channelIdx: number }).channelIdx);
    const run = Array.from({ length: 40 }, (_, i) => i);
    expect(slots).toEqual([...run, ...run]);
    // ...and it starts after the handshake's last step, the clock sync.
    const getterStart = radio.frameLog.ofType('GET_CHANNEL', 'in')[40].seq;
    expect(radio.frameLog.ofType('GET_DEVICE_TIME', 'in')[0].seq).toBeLessThan(getterStart);
  });
});

describe('a contact stream that never arrives', () => {
  test('the handshake still finishes, on its watchdogs, without a contactsSynced', async ({ world, radio, transport }) => {
    radio.knows(world.companion({ name: 'Alice' }));
    // The GET_CONTACTS frame is lost on the way to the radio.
    radio.handlers = { ...radio.handlers, GET_CONTACTS: () => {} };

    const { session, events, logs } = await connect({ radio, transport });

    expect(session.getSyncProgress()).toEqual({
      phase: 'done',
      channels: { done: 40, total: 40 },
      contacts: { done: 0, total: 0 },
    });
    expect(session.state.getContacts()).toEqual([]);
    expect(events.of('contactsSynced')).toEqual([]);
    expect(session.state.getChannels().map((c) => c.name)).toEqual(['Public']);
    expect(radio).toHaveReceivedCommand('SYNC_NEXT_MESSAGE');
    expect(logs.filter((l) => l.level === 'error')).toEqual([]);
  });
});

// A walk the radio goes silent on partway: START and the first record arrive,
// then nothing (no more records, no END). The session's 10 s idle watchdog
// ends it. Modelled by wrapping the mock's GET_CONTACTS handler, because the
// mock has no fault that stalls a reply stream mid-list
// (andyshinn/meshcore-mock-radio#75).
function stallContactsAfter(radio: MockRadio, records: number): void {
  const stock = radio.handlers.GET_CONTACTS;
  if (!stock) throw new Error('mock has no GET_CONTACTS handler');
  radio.handlers = {
    ...radio.handlers,
    GET_CONTACTS: (cmd, ctx) => {
      let sent = 0;
      const reply: typeof ctx.reply = (frame) => {
        const type = frame instanceof Uint8Array ? null : frame.type;
        if (type === 'END_OF_CONTACTS') return;
        if (type === 'CONTACT') {
          sent += 1;
          if (sent > records) return;
        }
        ctx.reply(frame);
      };
      // The handler context is frozen: hand the stock handler a view of it
      // with only `reply` swapped.
      return stock(cmd, Object.create(ctx, { reply: { value: reply } }));
    },
  };
}

describe('a contact walk the radio goes silent on (#128)', () => {
  test('getContacts(): progress settles at what was delivered, with no contactsSynced', async ({
    world,
    radio,
    transport,
  }) => {
    radio.knows(world.companion({ name: 'Alice' }), world.companion({ name: 'Bob' }), world.companion({ name: 'Carol' }));
    const { session, events } = await connect({ radio, transport });
    expect(session.getSyncProgress().contacts).toEqual({ done: 3, total: 3 });
    events.clear();

    stallContactsAfter(radio, 1);
    const result = session.getContacts();
    await advanceUntil(() => events.of('contactUpserted').length >= 1, { what: 'the first record' });
    // Mid-walk: one of the three the START declared.
    expect(session.getSyncProgress().contacts).toEqual({ done: 1, total: 3 });

    let settled = false;
    void result.then(() => {
      settled = true;
    });
    await advanceUntil(() => settled, { what: 'the idle watchdog to end the walk' });
    expect(events.of('syncProgress').at(-1)?.[0]).toEqual({
      phase: 'done',
      channels: { done: 40, total: 40 },
      contacts: { done: 1, total: 1 },
    });
    expect(events.of('contactsSynced')).toEqual([]);
    expect(events.of('contactRemoved')).toEqual([]);
    expect(session.state.getContacts()).toHaveLength(3);
  });

  test('a walk the library started after an advert also settles progress', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    const hill = world.repeater({ name: 'Hilltop' });
    radio.knows(alice, bob);
    radio.state.prefs.autoaddConfig = AUTO_ADD.REPEATER;
    const { session, events } = await connect({ radio, transport });
    expect(session.state.getAutoAddConfig()).toMatchObject({ repeater: true });
    events.clear();
    radio.frameLog.mark('handshake done');

    // The radio reports Hilltop as not stored (PUSH_NEW_ADVERT) although its
    // auto-add config says repeaters are, so the session walks the contacts
    // on its own to find out. Nobody awaits that walk.
    stallContactsAfter(radio, 1);
    radio.hears(hill, { as: 'new-advert' });
    await advanceUntil(() => radio.frameLog.since().some((f) => f.dir === 'in' && f.type === 'GET_CONTACTS'), {
      what: 'the library-started GET_CONTACTS',
    });
    await advanceUntil(() => session.getSyncProgress().contacts.total === 2, { what: 'the walk START' });

    await advanceUntil(
      () => {
        const c = session.getSyncProgress().contacts;
        return c.done === c.total;
      },
      { what: 'progress to settle' },
    );
    expect(session.getSyncProgress().contacts).toEqual({ done: 1, total: 1 });
    expect(events.of('contactsSynced')).toEqual([]);
    expect(events.of('contactRemoved')).toEqual([]);
  });
});
