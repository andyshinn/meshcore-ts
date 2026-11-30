import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../../../src/model/types.js';
import { deliver, makeSession } from '../../support/harness';

const SENDER_PREFIX = 'bbccddeeff00';
const OWNER_KEY = `aa${'11'.repeat(31)}`;

// RESP_CONTACT_MSG_RECV_V3 (0x10): [code][snr*4 int8][2B rsv][6B sender prefix]
// [path_len][txt_type][ts u32 LE][body].
function contactMsgV3(pathLen: number, body = 'hello', snrQuarters = 40, txtType = 0, senderPrefix = SENDER_PREFIX): Buffer {
  const text = Buffer.from(body, 'utf8');
  const f = Buffer.alloc(16 + text.length);
  f[0] = 0x10;
  f.writeInt8(snrQuarters, 1);
  Buffer.from(senderPrefix, 'hex').copy(f, 4);
  f[10] = pathLen;
  f[11] = txtType; // 0 = PLAIN, 1 = CLI_DATA
  f.writeUInt32LE(1_700_000_000, 12);
  text.copy(f, 16);
  return f;
}

// RESP_CONTACT_MSG_RECV (0x07), pre-V3 — no SNR: [code][6B sender prefix]
// [path_len][txt_type][ts u32 LE][body].
function contactMsgV1(pathLen: number, body = 'hello'): Buffer {
  const text = Buffer.from(body, 'utf8');
  const f = Buffer.alloc(13 + text.length);
  f[0] = 0x07;
  Buffer.from(SENDER_PREFIX, 'hex').copy(f, 1);
  f[7] = pathLen;
  f[8] = 0;
  f.writeUInt32LE(1_700_000_000, 9);
  text.copy(f, 13);
  return f;
}

/** PUSH_CODE_LOG_RX_DATA (0x88) carrying a flood TXT_MSG:
 *  [0x88][snr*4][rssi][header][path_len][path…][dest_hash][src_hash][MAC+cipher] */
function logRxTxtMsg(opts: {
  pathHex: string;
  hashSize?: number;
  destHash?: number;
  srcHash?: number;
  snrQuarters?: number;
  cipherHex?: string;
  routeType?: number;
}): Buffer {
  const hashSize = opts.hashSize ?? 1;
  const path = Buffer.from(opts.pathHex, 'hex');
  const hashCount = path.length / hashSize;
  const header = (0x02 << 2) | (opts.routeType ?? 0x01); // TXT_MSG, FLOOD
  const pathLen = ((hashSize - 1) << 6) | hashCount;
  const mesh = Buffer.concat([
    Buffer.from([header, pathLen]),
    path,
    Buffer.from([opts.destHash ?? 0xaa, opts.srcHash ?? 0xbb]),
    Buffer.from(opts.cipherHex ?? 'cafef00d', 'hex'),
  ]);
  return Buffer.concat([Buffer.from([0x88, (opts.snrQuarters ?? 24) & 0xff, -70 & 0xff]), mesh]);
}

function setup() {
  const { session, transport } = makeSession();
  session.state.setOwner({ name: 'Me', publicKeyHex: OWNER_KEY, publicKeyShort: 'aa11' });
  const upserted: Message[] = [];
  session.events.on('messageUpserted', (m: Message) => upserted.push(m));
  return { session, transport, upserted };
}

describe('inbound DM hop count (issue #39)', () => {
  it('flags a direct-routed DM (path_len 0xFF) as direct with no hop count', () => {
    const { transport, upserted } = setup();
    deliver(transport, contactMsgV3(0xff));
    expect(upserted).toHaveLength(1);
    expect(upserted[0].meta).toMatchObject({ snr: 10, direct: true });
    expect(upserted[0].meta).not.toHaveProperty('hops');
    expect(upserted[0].meta).not.toHaveProperty('paths');
  });

  it('reports zero hops for a flood DM heard straight from the sender', () => {
    const { transport, upserted } = setup();
    deliver(transport, contactMsgV3(0x00));
    expect(upserted[0].meta).toMatchObject({ hops: 0 });
    expect(upserted[0].meta).not.toHaveProperty('direct');
  });

  it('decodes the packed path_len: hop count from bits 0..5, ignoring the hash-size bits', () => {
    const { transport, upserted } = setup();
    deliver(transport, contactMsgV3(0x43)); // hashSize 2, 3 hops
    expect(upserted[0].meta?.hops).toBe(3);
  });

  it('builds paths for a flood DM over N relays from the preceding RX-log push', () => {
    const { transport, upserted } = setup();
    deliver(transport, logRxTxtMsg({ pathHex: '010203', snrQuarters: 24 }));
    deliver(transport, contactMsgV3(3));
    const meta = upserted[0].meta;
    expect(meta?.hops).toBe(3);
    expect(meta?.paths).toHaveLength(1);
    const path = meta?.paths?.[0];
    expect(path?.hashMode).toBe(1);
    expect(path?.hops.filter((h) => h.kind === 'hop').map((h) => h.shortId)).toEqual(['01', '02', '03']);
    expect(path?.hops.at(-1)).toMatchObject({ kind: 'sink', name: 'Me' });
    // A V3 frame's own SNR is the decoded copy's; the RX log doesn't override it.
    expect(meta?.snr).toBe(10);
  });

  it('takes SNR from the RX log only for a pre-V3 frame, which carries none', () => {
    const { transport, upserted } = setup();
    deliver(transport, logRxTxtMsg({ pathHex: '0102', snrQuarters: 24 }));
    deliver(transport, contactMsgV1(2));
    expect(upserted[0].meta).toMatchObject({ hops: 2, snr: 6 });
    expect(upserted[0].meta?.paths).toHaveLength(1);
  });

  it('merges multi-path receipts of the same packet into multiple paths', () => {
    const { transport, upserted } = setup();
    deliver(transport, logRxTxtMsg({ pathHex: '0102' }));
    deliver(transport, logRxTxtMsg({ pathHex: '0304' }));
    deliver(transport, contactMsgV3(2));
    expect(upserted[0].meta?.paths).toHaveLength(2);
  });

  it('handles multi-byte path hashes', () => {
    const { transport, upserted } = setup();
    deliver(transport, logRxTxtMsg({ pathHex: '0a0b0c0d', hashSize: 2 }));
    deliver(transport, contactMsgV3(0x42));
    const path = upserted[0].meta?.paths?.[0];
    expect(path?.hashMode).toBe(2);
    expect(path?.hops.filter((h) => h.kind === 'hop').map((h) => h.shortId)).toEqual(['0a0b', '0c0d']);
  });

  it('ignores RX-log TXT_MSG observations for another sender, recipient or hop count', () => {
    const { transport, upserted } = setup();
    deliver(transport, logRxTxtMsg({ pathHex: '0102', srcHash: 0x99 })); // other sender
    deliver(transport, logRxTxtMsg({ pathHex: '0102', destHash: 0x55 })); // not for us
    deliver(transport, logRxTxtMsg({ pathHex: '010203' })); // different hop count
    deliver(transport, contactMsgV3(2));
    expect(upserted[0].meta?.hops).toBe(2);
    expect(upserted[0].meta).not.toHaveProperty('paths');
  });

  it('requires the hash size to match, not just the hop count', () => {
    const { transport, upserted } = setup();
    deliver(transport, logRxTxtMsg({ pathHex: '0102', hashSize: 1 })); // 2 hops, 1-byte hashes
    deliver(transport, contactMsgV3(0x42)); // 2 hops, 2-byte hashes
    expect(upserted[0].meta?.hops).toBe(2);
    expect(upserted[0].meta).not.toHaveProperty('paths');
  });

  it('does not record direct-routed RX-log receptions for a later flood DM', () => {
    const { transport, upserted } = setup();
    // A direct-routed TXT_MSG reaches us with its path consumed (0 hashes).
    // Were it recorded, it would match a 0-hop flood DM from the same sender.
    deliver(transport, logRxTxtMsg({ pathHex: '', routeType: 0x02 }));
    deliver(transport, contactMsgV3(0x00));
    expect(upserted[0].meta?.hops).toBe(0);
    expect(upserted[0].meta).not.toHaveProperty('paths');
  });

  it("consumes a flooded CLI reply's receptions so a later DM does not inherit them", () => {
    const { transport, upserted } = setup();
    deliver(transport, logRxTxtMsg({ pathHex: '0102' }));
    deliver(transport, contactMsgV3(2, 'cli output', 40, 1)); // CLI_DATA reply, not stored
    deliver(transport, contactMsgV3(2));
    expect(upserted).toHaveLength(1);
    expect(upserted[0].meta?.hops).toBe(2);
    expect(upserted[0].meta).not.toHaveProperty('paths');
  });
});

describe('inbound DM path correlation order', () => {
  // Record each reception at a distinct time: everything recorded in the same
  // millisecond hides which cluster the buffer picks.
  const T0 = 1_700_000_000_000;
  afterEach(() => {
    vi.useRealTimers();
  });
  function at(ms: number) {
    vi.setSystemTime(T0 + ms);
  }
  function relays(m: Message | undefined): string[][] {
    return (m?.meta?.paths ?? []).map((p) => p.hops.filter((h) => h.kind === 'hop').map((h) => h.shortId));
  }

  it('pairs two buffered DMs from the same sender with their receptions in FIFO order', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { transport, upserted } = setup();
    at(0);
    deliver(transport, logRxTxtMsg({ pathHex: '0102', cipherHex: 'aa01' }));
    at(100);
    deliver(transport, logRxTxtMsg({ pathHex: '0304', cipherHex: 'bb02' }));
    at(200);
    deliver(transport, contactMsgV3(2, 'first'));
    at(300);
    deliver(transport, contactMsgV3(2, 'second'));
    expect(upserted.map((m) => m.body)).toEqual(['first', 'second']);
    expect(relays(upserted[0])).toEqual([['01', '02']]);
    expect(relays(upserted[1])).toEqual([['03', '04']]);
  });

  it('keeps two senders that share a first key byte in FIFO order', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { transport, upserted } = setup();
    at(0);
    deliver(transport, logRxTxtMsg({ pathHex: '0102', cipherHex: 'aa01' })); // from bbccdd…
    at(100);
    deliver(transport, logRxTxtMsg({ pathHex: '0304', cipherHex: 'bb02' })); // from bb1122…
    at(200);
    deliver(transport, contactMsgV3(2, 'from first', 40, 0, SENDER_PREFIX));
    at(300);
    deliver(transport, contactMsgV3(2, 'from second', 40, 0, 'bb1122334455'));
    expect(relays(upserted[0])).toEqual([['01', '02']]);
    expect(relays(upserted[1])).toEqual([['03', '04']]);
  });

  it('ages out a TXT_MSG that never produced a DM before a later DM can take it', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { transport, upserted } = setup();
    // For another node sharing our first key byte: indistinguishable on the
    // wire, and no message follows it.
    at(0);
    deliver(transport, logRxTxtMsg({ pathHex: '0909', cipherHex: 'dead' }));
    at(16_000);
    deliver(transport, logRxTxtMsg({ pathHex: '0102', cipherHex: 'aa01' }));
    at(16_100);
    deliver(transport, contactMsgV3(2));
    expect(relays(upserted[0])).toEqual([['01', '02']]);
  });

  it('drops late flood duplicates of a delivered DM instead of handing them to the next one', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { transport, upserted } = setup();
    at(0);
    deliver(transport, logRxTxtMsg({ pathHex: '0102', cipherHex: 'aa01' }));
    at(100);
    deliver(transport, contactMsgV3(2, 'first'));
    at(2_000);
    deliver(transport, logRxTxtMsg({ pathHex: '0506', cipherHex: 'aa01' })); // same packet, another route
    at(3_000);
    deliver(transport, logRxTxtMsg({ pathHex: '0304', cipherHex: 'bb02' }));
    at(3_100);
    deliver(transport, contactMsgV3(2, 'second'));
    expect(relays(upserted[0])).toEqual([['01', '02']]);
    expect(relays(upserted[1])).toEqual([['03', '04']]);
  });
});

describe('inbound DM retry merge (hops/direct describe the first reception)', () => {
  const T0 = 1_700_000_000_000;
  afterEach(() => {
    vi.useRealTimers();
  });
  function at(ms: number) {
    vi.setSystemTime(T0 + ms);
  }
  function relays(m: Message | undefined): string[][] {
    return (m?.meta?.paths ?? []).map((p) => p.hops.filter((h) => h.kind === 'hop').map((h) => h.shortId));
  }
  function stored(session: ReturnType<typeof setup>['session']): Message[] {
    return session.state.getMessagesForKey(`c:${SENDER_PREFIX}`);
  }
  function expectOneOfHopsOrDirect(m: Message): void {
    const hasHops = m.meta?.hops != null;
    const hasDirect = m.meta?.direct != null;
    expect(hasHops !== hasDirect).toBe(true);
  }

  it('keeps the flood hop count when a direct-routed retry follows a flood first arrival', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { session, transport, upserted } = setup();
    at(0);
    deliver(transport, logRxTxtMsg({ pathHex: '010203', cipherHex: 'aa01' }));
    at(100);
    deliver(transport, contactMsgV3(3, 'hello', 20)); // flood, 3 hops, snr 5
    at(5_000);
    deliver(transport, contactMsgV3(0xff, 'hello', 36)); // direct retry, snr 9
    const rows = stored(session);
    expect(rows).toHaveLength(1);
    const meta = rows[0].meta;
    // snr follows upsertMessage's usual rule: the newest copy's.
    expect(meta).toMatchObject({ hops: 3, snr: 9, timesHeard: 2 });
    expect(meta).not.toHaveProperty('direct');
    expectOneOfHopsOrDirect(rows[0]);
    expect(relays(rows[0])).toEqual([['01', '02', '03']]);
    expect(upserted.at(-1)?.meta).toEqual(meta);
  });

  it('stays direct when a flood retry follows a direct-routed first arrival, and keeps its paths', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { session, transport } = setup();
    at(0);
    deliver(transport, contactMsgV3(0xff, 'hello', 36)); // direct, snr 9
    at(5_000);
    deliver(transport, logRxTxtMsg({ pathHex: '0102', cipherHex: 'bb02' }));
    at(5_100);
    deliver(transport, contactMsgV3(2, 'hello', 20)); // flood retry, 2 hops, snr 5
    const rows = stored(session);
    expect(rows).toHaveLength(1);
    const meta = rows[0].meta;
    expect(meta).toMatchObject({ direct: true, snr: 5, timesHeard: 2 });
    expect(meta).not.toHaveProperty('hops');
    expectOneOfHopsOrDirect(rows[0]);
    expect(relays(rows[0])).toEqual([['01', '02']]);
  });

  it('keeps the first hop count across flood copies with different hop counts and unions their paths', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { session, transport } = setup();
    at(0);
    deliver(transport, logRxTxtMsg({ pathHex: '0102', cipherHex: 'aa01' }));
    at(100);
    deliver(transport, contactMsgV3(2)); // 2 hops
    at(5_000);
    deliver(transport, logRxTxtMsg({ pathHex: '030405', cipherHex: 'bb02' }));
    at(5_100);
    deliver(transport, contactMsgV3(3)); // retry, 3 hops
    at(10_000);
    deliver(transport, logRxTxtMsg({ pathHex: '030405', cipherHex: 'cc03' })); // same route again
    at(10_100);
    deliver(transport, contactMsgV3(3)); // retry, 3 hops
    const rows = stored(session);
    expect(rows).toHaveLength(1);
    const meta = rows[0].meta;
    expect(meta).toMatchObject({ hops: 2, timesHeard: 3 });
    expect(meta).not.toHaveProperty('direct');
    expectOneOfHopsOrDirect(rows[0]);
    expect(relays(rows[0])).toEqual([
      ['01', '02'],
      ['03', '04', '05'],
    ]);
  });
});
