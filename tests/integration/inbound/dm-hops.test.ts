import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import type { Message } from '../../../src/model/types.js';
import { deliver, makeSession } from '../../support/harness';

const SENDER_PREFIX = 'bbccddeeff00';
const OWNER_KEY = `aa${'11'.repeat(31)}`;

// RESP_CONTACT_MSG_RECV_V3 (0x10): [code][snr*4 int8][2B rsv][6B sender prefix]
// [path_len][txt_type][ts u32 LE][body].
function contactMsgV3(pathLen: number, body = 'hello', snrQuarters = 40, txtType = 0): Buffer {
  const text = Buffer.from(body, 'utf8');
  const f = Buffer.alloc(16 + text.length);
  f[0] = 0x10;
  f.writeInt8(snrQuarters, 1);
  Buffer.from(SENDER_PREFIX, 'hex').copy(f, 4);
  f[10] = pathLen;
  f[11] = txtType; // 0 = PLAIN, 1 = CLI_DATA
  f.writeUInt32LE(1_700_000_000, 12);
  text.copy(f, 16);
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
    // SNR comes from the RX-log reception of the last hop.
    expect(meta?.snr).toBe(6);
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

  it('does not attach a path to a direct-routed DM', () => {
    const { transport, upserted } = setup();
    deliver(transport, logRxTxtMsg({ pathHex: '', routeType: 0x02 }));
    deliver(transport, contactMsgV3(0xff));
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
