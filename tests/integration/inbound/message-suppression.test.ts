import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import type { Message } from '../../../src/model/types.js';
import { deliver, makeSession } from '../../support/harness';

// RESP_CHANNEL_MSG_RECV_V3 (0x11): [0x11][snr*4 int8][2B rsv][idx][path_len]
// [txt_type][ts u32 LE][body]. path_len 0xFF = direct.
function channelMsgV3(idx: number, ts: number, body: string): Buffer {
  const text = Buffer.from(body, 'utf8');
  const frame = Buffer.alloc(11 + text.length);
  frame[0] = 0x11;
  frame.writeInt8(48, 1);
  frame[4] = idx;
  frame[5] = 0xff;
  frame[6] = 0;
  frame.writeUInt32LE(ts, 7);
  text.copy(frame, 11);
  return frame;
}

// RESP_CONTACT_MSG_RECV_V3 (0x10): [code][snr*4 int8][2B rsv][6B sender prefix]
// [path_len][txt_type][ts u32 LE][body].
function contactMsgV3(prefixHex: string, body: string): Buffer {
  const text = Buffer.from(body, 'utf8');
  const f = Buffer.alloc(16 + text.length);
  f[0] = 0x10;
  f.writeInt8(40, 1);
  Buffer.from(prefixHex, 'hex').copy(f, 4);
  f[10] = 0xff;
  f[11] = 0;
  f.writeUInt32LE(1_700_000_000, 12);
  text.copy(f, 16);
  return f;
}

function setup() {
  const { session, transport } = makeSession();
  session.markChannelPresent({ key: 'ch:General', name: 'General', kind: 'public', idx: 0 });
  const upserted: Message[] = [];
  const lists: Array<[string, Message[]]> = [];
  session.events.on('messageUpserted', (m: Message) => upserted.push(m));
  session.events.on('messages', (key: string, rows: Message[]) => lists.push([key, rows]));
  return { session, transport, upserted, lists };
}

// Channel-message ids are deterministic (channel + ts + body), so the same
// message delivered again — the radio's 160-entry seen-table wrapped, or the
// radio rebooted — lands on the id the consumer deleted.
describe('removed messages stay removed when re-delivered', () => {
  it('a removed channel message is not re-stored or re-announced', () => {
    const { session, transport, upserted, lists } = setup();
    deliver(transport, channelMsgV3(0, 1_700_000_000, 'Alice: hi'));
    const [first] = upserted;
    expect(first).toBeDefined();

    expect(session.state.removeMessage(first.id)).toBe(true);
    upserted.length = 0;
    lists.length = 0;

    deliver(transport, channelMsgV3(0, 1_700_000_000, 'Alice: hi'));
    expect(upserted).toEqual([]);
    expect(lists).toEqual([]);
    expect(session.state.getMessage(first.id)).toBeUndefined();

    // A different message on the same channel is unaffected.
    deliver(transport, channelMsgV3(0, 1_700_000_001, 'Alice: hi again'));
    expect(upserted.map((m) => m.body)).toEqual(['hi again']);
  });

  it('removeMessage with suppress: false lets the message come back', () => {
    const { session, transport, upserted } = setup();
    deliver(transport, channelMsgV3(0, 1_700_000_000, 'Alice: hi'));
    const id = upserted[0].id;
    session.state.removeMessage(id, { suppress: false });
    deliver(transport, channelMsgV3(0, 1_700_000_000, 'Alice: hi'));
    expect(upserted).toHaveLength(2);
    expect(session.state.getMessage(id)?.body).toBe('hi');
  });

  it('ids seeded before delivery (a deletion from an earlier session) are never stored', () => {
    // Learn the deterministic id from a throwaway session, as a consumer's
    // database would have recorded it.
    const earlier = setup();
    deliver(earlier.transport, channelMsgV3(0, 1_700_000_000, 'Alice: hi'));
    const id = earlier.upserted[0].id;

    const { session, transport, upserted } = setup();
    session.state.suppressMessageIds([id]);
    deliver(transport, channelMsgV3(0, 1_700_000_000, 'Alice: hi'));
    expect(upserted).toEqual([]);
    expect(session.state.getMessagesForKey('ch:General')).toEqual([]);

    session.state.unsuppressMessageIds([id]);
    deliver(transport, channelMsgV3(0, 1_700_000_000, 'Alice: hi'));
    expect(upserted.map((m) => m.id)).toEqual([id]);
  });

  it('a removed DM is not revived by the sender retrying it', () => {
    const { session, transport, upserted, lists } = setup();
    deliver(transport, contactMsgV3('bbbbbbbbbbbb', 'hello there'));
    const id = upserted[0].id;
    session.state.removeMessage(id);
    upserted.length = 0;
    lists.length = 0;

    deliver(transport, contactMsgV3('bbbbbbbbbbbb', 'hello there'));
    expect(upserted).toEqual([]);
    expect(lists).toEqual([]);
    expect(session.state.getMessage(id)).toBeUndefined();
  });
});
