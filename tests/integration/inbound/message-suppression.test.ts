import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { channelMessageId } from '../../../src/features/channelMessages';
import type { Message } from '../../../src/model/types.js';
import { channelHashFor, encryptGrpTxt } from '../../support/grpTxt';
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

// RESP_CONTACT (0x03): [code][32B pubkey][type][flags][out_path_len]...[name @100].
function contactFrame(pubkeyHex: string, name: string): Buffer {
  const frame = Buffer.alloc(148);
  frame[0] = 0x03;
  Buffer.from(pubkeyHex, 'hex').copy(frame, 1);
  frame[33] = 1; // chat
  frame[35] = 0xff;
  Buffer.from(name, 'utf8').copy(frame, 100);
  return frame;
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

  it('two senders posting the same text in the same second get separate rows, deleted separately', () => {
    const { session, transport, upserted } = setup();
    deliver(transport, channelMsgV3(0, 1_700_000_000, 'Alice: hi'));
    deliver(transport, channelMsgV3(0, 1_700_000_000, 'Bob: hi'));
    const [alice, bob] = upserted;
    expect(alice.id).not.toBe(bob.id);
    expect(
      session.state
        .getMessagesForKey('ch:General')
        .map((m) => m.fromPublicKeyHex)
        .sort(),
    ).toEqual(['name:Alice', 'name:Bob']);

    session.state.removeMessage(alice.id);
    upserted.length = 0;
    deliver(transport, channelMsgV3(0, 1_700_000_000, 'Alice: hi'));
    deliver(transport, channelMsgV3(0, 1_700_000_000, 'Bob: hi'));
    expect(upserted.map((m) => m.id)).toEqual([bob.id]);
  });

  it('channelMessageId recomputes a stored id from the row (sender prefix + body)', () => {
    const { transport, upserted } = setup();
    deliver(transport, channelMsgV3(0, 1_700_000_000, 'Alice: hi'));
    deliver(transport, channelMsgV3(0, 1_700_000_001, 'no prefix here'));
    for (const m of upserted) {
      const sender = m.fromPublicKeyHex?.startsWith('name:') ? m.fromPublicKeyHex.slice(5) : null;
      const text = sender === null ? m.body : `${sender}: ${m.body}`;
      expect(channelMessageId(m.key, m.ts / 1000, text)).toBe(m.id);
    }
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

  it('a suppressed DM from an unknown sender still records the sender as a placeholder contact', () => {
    // Suppression covers the message only; contact discovery is independent.
    const earlier = setup();
    deliver(earlier.transport, contactMsgV3('cccccccccccc', 'gone'));
    const id = earlier.upserted[0].id;

    const { session, transport, upserted } = setup();
    session.state.suppressMessageIds([id]);
    deliver(transport, contactMsgV3('cccccccccccc', 'gone'));
    expect(upserted).toEqual([]);
    expect(session.state.getContact('c:cccccccccccc')).not.toBeNull();
  });

  it('a late RX-log copy of a removed channel message does not bring it back', () => {
    const channel = {
      key: 'ch:Diamond',
      name: 'Diamond',
      kind: 'public' as const,
      idx: 2,
      secretHex: '00112233445566778899aabbccddeeff',
    };
    const ts = 1_768_616_500;
    const body = 'Alice: hello diamond';
    const { session, transport } = makeSession();
    transport.setState('connected');
    session.state.setChannels([channel]);
    session.rt.channels.channelByIdx.set(channel.idx, channel);
    const upserted: Message[] = [];
    session.events.on('messageUpserted', (m: Message) => upserted.push(m));

    const cipher = encryptGrpTxt(channel.secretHex, { timestampUnix: ts, body });
    const logRx = (path: number[]): Buffer => {
      const header = (0x05 << 2) | 0x01; // GRP_TXT, FLOOD
      const mesh = Buffer.concat([
        Buffer.from([header, path.length & 0x3f, ...path, channelHashFor(channel.secretHex)]),
        Buffer.from(cipher, 'hex'),
      ]);
      return Buffer.concat([Buffer.from([0x88, 20, -60 & 0xff]), mesh]);
    };
    const frame = channelMsgV3(channel.idx, ts, body);
    frame[5] = 1; // flood, 1 hop

    deliver(transport, logRx([0xaa]));
    deliver(transport, frame);
    expect(upserted).toHaveLength(1);
    const id = upserted[0].id;
    session.state.removeMessage(id);

    deliver(transport, logRx([0xb1, 0xb2, 0xb3])); // later copy, longer route
    expect(upserted).toHaveLength(1);
    expect(session.state.getMessage(id)).toBeUndefined();
  });
  it('a late RX-log copy of a suppressed delivery is absorbed, not left buffered', () => {
    const channel = {
      key: 'ch:Diamond',
      name: 'Diamond',
      kind: 'public' as const,
      idx: 2,
      secretHex: '00112233445566778899aabbccddeeff',
    };
    const ts = 1_768_616_500;
    const body = 'Alice: hello diamond';
    const cipher = encryptGrpTxt(channel.secretHex, { timestampUnix: ts, body });
    const logRx = (path: number[]): Buffer => {
      const header = (0x05 << 2) | 0x01; // GRP_TXT, FLOOD
      const mesh = Buffer.concat([
        Buffer.from([header, path.length & 0x3f, ...path, channelHashFor(channel.secretHex)]),
        Buffer.from(cipher, 'hex'),
      ]);
      return Buffer.concat([Buffer.from([0x88, 20, -60 & 0xff]), mesh]);
    };
    const frame = channelMsgV3(channel.idx, ts, body);
    frame[5] = 1; // flood, 1 hop
    const open = () => {
      const { session, transport } = makeSession();
      transport.setState('connected');
      session.state.setChannels([channel]);
      session.rt.channels.channelByIdx.set(channel.idx, channel);
      const upserted: Message[] = [];
      session.events.on('messageUpserted', (m: Message) => upserted.push(m));
      return { session, transport, upserted };
    };

    // Learn the id in an earlier session, as the consumer's database would.
    const earlier = open();
    deliver(earlier.transport, frame);
    const id = earlier.upserted[0].id;

    const { session, transport, upserted } = open();
    session.state.suppressMessageIds([id]);
    deliver(transport, logRx([0xc1]));
    deliver(transport, frame); // suppressed delivery consumes its 1-hop copy
    deliver(transport, logRx([0xd1, 0xd2, 0xd3])); // later copy, longer route
    expect(upserted).toEqual([]);
    expect(session.state.getMessage(id)).toBeUndefined();
    expect(session.rt.meshObs.size()).toBe(0);
  });
});

describe('placeholder reconciliation respects removals made by listeners', () => {
  it('does not announce a moved DM that a listener removed mid-batch', () => {
    const { session, transport, upserted } = setup();
    const pk = 'dd'.repeat(32);
    const prefix = pk.slice(0, 12);
    deliver(transport, contactMsgV3(prefix, 'first'));
    const second = contactMsgV3(prefix, 'second');
    second.writeUInt32LE(1_700_000_001, 12);
    deliver(transport, second);
    const [a, b] = upserted;
    upserted.length = 0;

    // While handling the first moved row, the consumer deletes the second.
    session.events.on('messageUpserted', (m: Message) => {
      if (m.id === a.id) session.state.removeMessage(b.id);
    });
    // RESP_CONTACT for the full key reconciles the placeholder the DMs made.
    deliver(transport, contactFrame(pk, 'Dora'));

    expect(upserted.map((m) => m.id)).toEqual([a.id]);
    expect(session.state.getMessage(b.id)).toBeUndefined();
  });
});

describe('channel-message id versioning', () => {
  // The pre-chmsg2 id: the hash covered the text after the sender prefix.
  const legacyId = (key: string, ts: number, cleanBody: string) =>
    `chmsg-${key}-${ts}-${createHash('sha1').update(cleanBody).digest('hex').slice(0, 12)}`;

  it("an old tombstone for 'Alice: Bob: hi' doesn't suppress Bob's 'hi'", () => {
    const { session, transport, upserted } = setup();
    // Old scheme: Alice's message hashed 'Bob: hi' — the new input for Bob's 'hi'.
    session.state.suppressMessageIds(legacyId('ch:General', 1_700_000_000, 'Bob: hi'));
    deliver(transport, channelMsgV3(0, 1_700_000_000, 'Bob: hi'));
    expect(upserted.map((m) => [m.fromPublicKeyHex, m.body])).toEqual([['name:Bob', 'hi']]);
    expect(upserted[0].id.startsWith('chmsg2-')).toBe(true);
  });

  it('suppressMessageIds / unsuppressMessageIds take a single id string as one id', () => {
    const { session } = setup();
    session.state.suppressMessageIds('chmsg2-x');
    expect(session.state.suppressedMessageIds()).toEqual(['chmsg2-x']);
    session.state.unsuppressMessageIds('chmsg2-x');
    expect(session.state.suppressedMessageIds()).toEqual([]);
  });
});

describe('late RX-log copies across channels that share a channel hash', () => {
  it("a suppressed delivery on one channel doesn't take another channel's late copy", () => {
    const secretA = '00112233445566778899aabbccddeeff';
    const hash = channelHashFor(secretA);
    let secretB = '';
    for (let i = 1; ; i += 1) {
      const candidate = i.toString(16).padStart(32, '0');
      if (candidate !== secretA && channelHashFor(candidate) === hash) {
        secretB = candidate;
        break;
      }
    }
    const chA = { key: 'ch:A', name: 'A', kind: 'public' as const, idx: 1, secretHex: secretA };
    const chB = { key: 'ch:B', name: 'B', kind: 'public' as const, idx: 2, secretHex: secretB };
    const { session, transport } = makeSession();
    transport.setState('connected');
    session.state.setChannels([chA, chB]);
    session.rt.channels.channelByIdx.set(1, chA);
    session.rt.channels.channelByIdx.set(2, chB);
    const upserted: Message[] = [];
    session.events.on('messageUpserted', (m: Message) => upserted.push(m));

    const ts = 1_768_616_500;
    const body = 'Alice: same words';
    const flood = (idx: number) => {
      const f = channelMsgV3(idx, ts, body);
      f[5] = 1; // flood, 1 hop
      return f;
    };
    // Neither delivery has an RX-log copy yet, so both await the fallback.
    deliver(transport, flood(2));
    const bId = upserted[0].id;
    session.state.suppressMessageIds(channelMessageId('ch:A', ts, body));
    deliver(transport, flood(1));
    expect(upserted).toHaveLength(1);

    const cipher = encryptGrpTxt(secretB, { timestampUnix: ts, body });
    const header = (0x05 << 2) | 0x01; // GRP_TXT, FLOOD
    const mesh = Buffer.concat([Buffer.from([header, 2, 0xb1, 0xb2, hash]), Buffer.from(cipher, 'hex')]);
    deliver(transport, Buffer.concat([Buffer.from([0x88, 20, -60 & 0xff]), mesh]));

    expect(upserted).toHaveLength(2);
    expect(upserted[1].id).toBe(bId);
    expect(session.state.getMessage(bId)?.meta?.paths).toHaveLength(1);
  });
});
