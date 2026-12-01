import { channelHash, fromHex, hashtagChannelSecret, toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import type { Models } from '../../../src/index.js';
import { drive, reconnect } from './support/drive';
import { connect, test } from './support/mockRadio';

// Channel slot management: pick a slot, derive or supply the secret, write it,
// tell the session it is there (firmware does not echo CHANNEL_INFO after
// SET_CHANNEL), delete it, and re-read slots on demand.

const OPS_SECRET = '00112233445566778899aabbccddeeff';
const ZERO_SECRET = '00'.repeat(16);

/** Put a channel in a radio slot behind the session's back, as another app would. */
function writeSlot(
  radio: { state: { setChannel: (i: number, c: { name: string; secret: Uint8Array; hash: number }) => boolean } },
  idx: number,
  name: string,
  secretHex: string,
) {
  const secret = new Uint8Array(32);
  secret.set(fromHex(secretHex));
  expect(radio.state.setChannel(idx, { name, secret, hash: channelHash(secret) })).toBe(true);
}

describe('adding a channel', () => {
  test('pick a slot, derive the secret, write, mark present, find it, use it, and see it after a reconnect', async ({
    world,
    radio,
    transport,
  }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    const idx = session.pickFreeSlot();
    expect(idx).toBe(1); // Public holds 0
    const secretHex = session.deriveSecret('#ops');
    expect(secretHex).toBe(toHex(hashtagChannelSecret('#ops')));

    await expect(drive(session.setChannel(idx as number, '#ops', secretHex))).resolves.toBe(true);

    expect(radio).toHaveReceivedCommand('SET_CHANNEL', { channelIdx: 1, name: '#ops' });
    expect(radio.state.channels[1]).toMatchObject({ name: '#ops' });
    expect(toHex(radio.state.channels[1].secret.subarray(0, 16))).toBe(secretHex);
    // Firmware sends no CHANNEL_INFO for a write, so the session has not learnt it yet.
    expect(session.findChannelByName('#ops')).toBeNull();

    const ops: Models.Channel = { key: 'ch:#ops', name: '#ops', kind: 'hashtag', secretHex, idx: 1 };
    session.markChannelPresent(ops);

    expect(session.findChannelByName('#ops')).toEqual(ops);
    expect(session.findChannelBySecret(secretHex.toUpperCase())).toEqual(ops);
    expect(session.pickFreeSlot()).toBe(2);
    expect(events.of('channels').at(-1)?.[0]).toContainEqual(ops);
    expect(events.of('channelPresence').at(-1)?.[0]).toContain('ch:#ops');

    // The new slot is usable for sending straight away.
    const before = world.onAir.length;
    await drive(session.sendChannelText('ch:#ops', 'first post'));
    expect(radio).toHaveReceivedCommand('SEND_CHANNEL_TXT_MSG', { channelIdx: 1 });
    expect(world.onAir.slice(before).some((e) => e.from === 'radio' && e.payloadType === 'GRP_TXT')).toBe(true);

    const { session: next } = await reconnect(radio, session, transport);
    expect(next.findChannelByName('#ops')).toMatchObject({ idx: 1, kind: 'hashtag', secretHex });
  });

  test('a private channel with its own secret', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(drive(session.setChannel(3, 'Ops', OPS_SECRET))).resolves.toBe(true);
    session.markChannelPresent({ key: 'ch:Ops', name: 'Ops', kind: 'private', secretHex: OPS_SECRET, idx: 3 });

    expect(radio.state.channels[3]).toMatchObject({ name: 'Ops' });
    expect(session.findChannelBySecret(OPS_SECRET)).toMatchObject({ name: 'Ops', idx: 3 });
    expect(session.pickFreeSlot()).toBe(1);
  });
});

describe('deleting a channel', () => {
  test.override({
    mockRadioOptions: { radio: { name: 'Base', channels: ['Public', { name: 'Ops', secret: OPS_SECRET }] } },
  });

  test('a zero write empties the slot; markChannelAbsent frees it in the session', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    expect(session.findChannelByName('Ops')).toMatchObject({ idx: 1 });
    expect(session.pickFreeSlot()).toBe(2);
    events.clear();

    await expect(drive(session.setChannel(1, '', ZERO_SECRET))).resolves.toBe(true);
    session.markChannelAbsent(1);

    expect(radio.state.channels[1].name).toBe('');
    expect(session.pickFreeSlot()).toBe(1);
    expect(events.of('channelPresence').at(-1)?.[0]).not.toContain('ch:Ops');
    // Kept in state for the app, but no longer bound to a slot.
    expect(session.findChannelByName('Ops')).toEqual(expect.not.objectContaining({ idx: expect.anything() }));
    await expect(drive(session.getChannel(1))).resolves.toBeNull();
  });
});

describe('re-reading slots', () => {
  test('getChannel picks up a slot written by someone else, and null for an empty slot', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    writeSlot(radio, 2, 'Ops', OPS_SECRET);
    events.clear();

    const ch = await drive(session.getChannel(2));

    expect(ch).toMatchObject({ key: 'ch:Ops', name: 'Ops', kind: 'private', secretHex: OPS_SECRET, idx: 2 });
    expect(session.findChannelByName('Ops')).toMatchObject({ idx: 2 });
    expect(events.of('channels').at(-1)?.[0]).toContainEqual(expect.objectContaining({ name: 'Ops', idx: 2 }));
    expect(session.pickFreeSlot()).toBe(1);

    await expect(drive(session.getChannel(5))).resolves.toBeNull();
  });

  test('getChannels re-enumerates every slot', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    writeSlot(radio, 1, '#mesh', toHex(hashtagChannelSecret('#mesh')));
    writeSlot(radio, 4, 'Ops', OPS_SECRET);
    const seen = radio.frameLog.lastSeq;

    const channels = await drive(session.getChannels());

    expect(radio.frames.filter((f) => f.seq > seen && f.type === 'GET_CHANNEL')).toHaveLength(40);
    expect(channels.map((c) => [c.name, c.idx])).toEqual([
      ['Public', 0],
      ['#mesh', 1],
      ['Ops', 4],
    ]);
    expect(session.pickFreeSlot()).toBe(2);
  });
});

describe('refusals', () => {
  test('a slot past the radio’s table is refused', async ({ world, radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(drive(session.setChannel(world.profile.maxGroupChannels, 'Ops', OPS_SECRET))).resolves.toBe(false);

    expect(radio.frameLog.ofType('ERR', 'out').at(-1)?.frame).toMatchObject({ errCode: 2 }); // ERR_CODE_NOT_FOUND
  });

  test('a secret that is not 16 bytes is refused before anything is sent', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const seen = radio.frameLog.lastSeq;

    await expect(session.setChannel(1, 'Ops', 'abcd')).resolves.toBe(false);

    expect(radio.frames.filter((f) => f.seq > seen)).toEqual([]);
  });

  test('setChannel on a closed link answers false', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await transport.close();
    const seen = radio.frameLog.lastSeq;

    await expect(session.setChannel(1, 'Ops', OPS_SECRET)).resolves.toBe(false);

    expect(radio.frames.filter((f) => f.seq > seen)).toEqual([]);
  });
});

describe('a full channel table', () => {
  test.override({
    mockRadioOptions: {
      radio: { name: 'Base', channels: Array.from({ length: 40 }, (_, i) => (i === 0 ? 'Public' : `#c${i}`)) },
    },
  });

  test('pickFreeSlot answers null', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    expect(session.state.getChannels()).toHaveLength(40);
    expect(session.pickFreeSlot()).toBeNull();
  });
});
