import { Buffer } from 'node:buffer';
import { describe, expect, it, onTestFinished } from 'vitest';
import { MeshCoreSession, Transports } from '../../../src/index.js';
import { channelHashOf } from '../../../src/model/paths.js';
import type { Channel } from '../../../src/model/types.js';
import { deliver, flush, makeSession } from '../../support/harness.js';

/** Send, then answer RESP_OK as the radio does once the packet is queued
 *  (sendChannelText waits for that answer). */
async function sendAcked(session: MeshCoreSession, transport: Transports.Loopback, key: string, text: string) {
  const p = session.sendChannelText(key, text);
  await flush();
  deliver(transport, Uint8Array.from([0x00]));
  return p;
}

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

    const p = session.sendChannelText('ch:Outbound', 'hi there');
    await Promise.resolve();
    transport.receive(Uint8Array.from([0x00])); // RESP_OK
    const result = await p;
    expect(result.ok).toBe(true);

    expect(transport.sent).toHaveLength(1);
    const frame = Buffer.from(transport.sent[0]);
    expect(frame[0]).toBe(0x03); // SEND_CHAN_TXT_MSG
    expect(frame[1]).toBe(0); // flags
    expect(frame[2]).toBe(5); // channel idx
    // bytes 3..6 are the LE timestamp (non-deterministic); body follows at 7.
    expect(frame.subarray(7).toString('utf8')).toBe('hi there');
  });

  it('uses the first persisted entry when restored state repeats a key (#9)', async () => {
    const { session, transport } = makeSession();
    // No live slot map yet, so the send falls back to the persisted idx.
    session.state.setChannels([
      { ...channel, idx: 1 },
      { ...channel, idx: 2 },
    ]);

    const result = await sendAcked(session, transport, 'ch:Outbound', 'hi');
    expect(result.ok).toBe(true);
    expect(Buffer.from(transport.sent[0])[2]).toBe(1);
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

    const result = await sendAcked(session, transport, 'ch:#ops', 'hi');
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

    const result = await sendAcked(session, transport, 'ch:#ops', 'hi');
    expect(result.ok).toBe(true);
    expect(Buffer.from(transport.sent[0])[2]).toBe(1);
  });

  it('drops the slot from a deleted channel so its slot reuse cannot misroute a send', async () => {
    const { session, transport } = makeSession();
    const gone: Channel = { ...ops, key: 'ch:#gone', name: '#gone' };
    session.state.setChannels([gone]);
    session.markChannelPresent(gone);
    // #gone is deleted from slot 1 and #ops is written into the same slot.
    session.markChannelAbsent(1);
    session.markChannelPresent(ops);

    const [storedGone, storedOps] = session.state.getChannels();
    expect(storedGone).not.toHaveProperty('idx');
    expect(storedGone.secretHex).toBe(gone.secretHex);
    expect(storedOps).toEqual(ops);
    const result = await session.sendChannelText('ch:#gone', 'secret');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/no slot index known for ch:#gone/);
    expect(transport.sent).toHaveLength(0);
  });

  it('refuses a persisted idx whose slot the slot map gives to another channel', async () => {
    const { session, transport } = makeSession();
    const gone: Channel = { ...ops, key: 'ch:#gone', name: '#gone' };
    session.markChannelPresent(ops);
    // Model persisted state that disagrees with the slot map.
    session.state.setChannels([gone, { ...ops, idx: undefined }]);

    const result = await session.sendChannelText('ch:#gone', 'secret');
    expect(result.ok).toBe(false);
    expect(result.error).toBe('slot 1 for ch:#gone is now held by ch:#ops');
    expect(transport.sent).toHaveLength(0);
  });

  it('never leaves two persisted channels claiming one slot (restart regression)', async () => {
    const { session } = makeSession();
    const fresh: Channel = { ...ops, key: 'ch:#new', name: '#new', secretHex: '0102030405060708090a0b0c0d0e0f10' };
    session.markChannelPresent(ops);
    session.markChannelAbsent(1);
    session.markChannelPresent(fresh);
    session.markChannelAbsent(1);
    session.markChannelPresent(ops);

    const saved = session.state.getChannels();
    expect(saved.filter((c) => c.idx === 1).map((c) => c.key)).toEqual(['ch:#ops']);

    // Next launch: persisted state is restored before start() seeds the slot
    // map, and sends go out before the handshake re-enumerates.
    const transport = new Transports.Loopback();
    const relaunched = new MeshCoreSession({ transport });
    relaunched.state.setChannels(saved);
    relaunched.start();
    onTestFinished(() => relaunched.stop());

    const toOps = await sendAcked(relaunched, transport, 'ch:#ops', 'hi');
    expect(toOps.ok).toBe(true);
    expect(Buffer.from(transport.sent[0])[2]).toBe(1);
    const toNew = await relaunched.sendChannelText('ch:#new', 'hi');
    expect(toNew.ok).toBe(false);
    expect(transport.sent).toHaveLength(1);
  });

  it('keeps a persisted secret when markChannelPresent omits it', async () => {
    const { session, transport } = makeSession();
    session.state.setChannels([ops]);

    session.markChannelPresent({ key: 'ch:#ops', name: '#ops', kind: 'hashtag', idx: 1 });

    expect(session.state.getChannels()).toEqual([ops]);
    const result = await sendAcked(session, transport, 'ch:#ops', 'hi');
    expect(result.ok).toBe(true);
    expect(result.channelHash).toBe(channelHashOf(ops));
  });
});
