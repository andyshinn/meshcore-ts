import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import type { Channel } from '../../../src/model/types.js';
import { makeSession } from '../../support/harness.js';

const channel: Channel = {
  key: 'ch:Outbound',
  name: 'Outbound',
  kind: 'public',
  idx: 5,
  secretHex: '00112233445566778899aabbccddeeff',
};

describe('outbound channel send', () => {
  it('encodes the channel-text frame and writes it to the transport', async () => {
    const { session, transport } = makeSession();
    session.state.setChannels([channel]);

    const result = await session.sendChannelText('ch:Outbound', 'hi there');
    expect(result.ok).toBe(true);

    expect(transport.sent).toHaveLength(1);
    const frame = Buffer.from(transport.sent[0]);
    expect(frame[0]).toBe(0x03); // SEND_CHAN_TXT_MSG
    expect(frame[1]).toBe(0); // flags
    expect(frame[2]).toBe(5); // channel idx
    // bytes 3..6 are the LE timestamp (non-deterministic); body follows at 7.
    expect(frame.subarray(7).toString('utf8')).toBe('hi there');
  });

  it('fails cleanly when the channel slot is unknown', async () => {
    const { session, transport } = makeSession();
    session.state.setChannels([{ ...channel, key: 'ch:NoSlot', idx: undefined }]);
    const result = await session.sendChannelText('ch:NoSlot', 'hi');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/no slot index/i);
    expect(transport.sent).toHaveLength(0);
  });
});

describe('outbound channel send: channel added mid-session (#36)', () => {
  const ops: Channel = {
    key: 'ch:#ops',
    name: '#ops',
    kind: 'hashtag',
    idx: 1,
    secretHex: 'ffeeddccbbaa99887766554433221100',
  };

  it('is sendable straight after markChannelPresent and lands in state', async () => {
    const { session, transport } = makeSession();
    session.state.setChannels([{ ...channel, key: 'ch:Public', name: 'Public', idx: 0 }]);
    const emitted: Channel[][] = [];
    session.events.on('channels', (list) => emitted.push(list));

    session.markChannelPresent(ops);

    expect(session.state.getChannels().map((c) => c.key)).toEqual(['ch:Public', 'ch:#ops']);
    expect(emitted.at(-1)?.map((c) => c.key)).toContain('ch:#ops');

    const result = await session.sendChannelText('ch:#ops', 'hi');
    expect(result.ok).toBe(true);
    expect(transport.sent).toHaveLength(1);
    expect(Buffer.from(transport.sent[0])[2]).toBe(1);
  });

  it('prefers the live slot map over a stale persisted idx', async () => {
    const { session, transport } = makeSession();
    session.state.setChannels([{ ...ops, idx: 7 }]);
    // Bypass the state upsert to model the slot map diverging from state.
    session.markChannelPresent(ops);
    session.state.setChannels([{ ...ops, idx: 7 }]);

    const result = await session.sendChannelText('ch:#ops', 'hi');
    expect(result.ok).toBe(true);
    expect(Buffer.from(transport.sent[0])[2]).toBe(1);
  });

  it('refuses a stale persisted idx whose slot now holds another channel', async () => {
    const { session, transport } = makeSession();
    const gone: Channel = { ...ops, key: 'ch:#gone', name: '#gone' };
    session.state.setChannels([gone]);
    session.markChannelPresent(gone);
    // #gone is deleted from slot 1 and #ops is written into the same slot.
    session.markChannelAbsent(1);
    session.markChannelPresent(ops);

    const result = await session.sendChannelText('ch:#gone', 'secret');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/held by ch:#ops/);
    expect(transport.sent).toHaveLength(0);
  });
});
