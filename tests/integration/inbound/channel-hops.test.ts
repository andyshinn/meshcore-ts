import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import type { Channel, Message } from '../../../src/model/types.js';
import { channelHashFor, encryptGrpTxt } from '../../support/grpTxt';
import { deliver, makeSession } from '../../support/harness';

const channel: Channel = {
  key: 'ch:Diamond',
  name: 'Diamond',
  kind: 'public',
  idx: 2,
  secretHex: '00112233445566778899aabbccddeeff',
};
const CH_HASH = channelHashFor(channel.secretHex as string);
const TS = 1_768_616_500;
const BODY = 'Alice: hello diamond';

// RESP_CHANNEL_MSG_RECV_V3 (0x11): [0x11][snr*4 int8][2B rsv][idx][path_len]
// [txt_type][ts u32 LE][body]. path_len 0xFF = non-flood.
function channelMsgV3(pathLen: number, body = BODY, ts = TS): Buffer {
  const text = Buffer.from(body, 'utf8');
  const frame = Buffer.alloc(11 + text.length);
  frame[0] = 0x11;
  frame.writeInt8(40, 1); // 10 dB
  frame[4] = channel.idx as number;
  frame[5] = pathLen;
  frame[6] = 0;
  frame.writeUInt32LE(ts, 7);
  text.copy(frame, 11);
  return frame;
}

// RESP_CHANNEL_MSG_RECV (0x08), pre-V3 — no SNR: [0x08][idx][path_len]
// [txt_type][ts u32 LE][body].
function channelMsgV1(pathLen: number, body = BODY, ts = TS): Buffer {
  const text = Buffer.from(body, 'utf8');
  const frame = Buffer.alloc(8 + text.length);
  frame[0] = 0x08;
  frame[1] = channel.idx as number;
  frame[2] = pathLen;
  frame[3] = 0;
  frame.writeUInt32LE(ts, 4);
  text.copy(frame, 8);
  return frame;
}

/** PUSH_CODE_LOG_RX_DATA (0x88) carrying a flooded GRP_TXT with `path` as the
 *  1-byte-per-hop relay hashes. */
function logRx(cipherHex: string, path: number[]): Buffer {
  const header = (0x05 << 2) | 0x01; // GRP_TXT, FLOOD
  const mesh = Buffer.concat([Buffer.from([header, path.length & 0x3f, ...path, CH_HASH]), Buffer.from(cipherHex, 'hex')]);
  return Buffer.concat([Buffer.from([0x88, 20, -60 & 0xff]), mesh]);
}

function setup() {
  const { session, transport } = makeSession();
  transport.setState('connected');
  session.state.setChannels([channel]);
  session.rt.channels.channelByIdx.set(channel.idx as number, channel);
  const upserted: Message[] = [];
  session.events.on('messageUpserted', (m: Message) => upserted.push(m));
  const stored = (): Message | undefined => session.state.getMessagesForKey(channel.key)[0];
  return { session, transport, upserted, stored };
}

describe('inbound channel message hop count (issue #51)', () => {
  it('sets hops on a flood channel message', () => {
    const { transport, upserted, stored } = setup();
    deliver(transport, channelMsgV3(3));
    expect(upserted).toHaveLength(1);
    expect(upserted[0].meta).toMatchObject({ snr: 10, hops: 3 });
    expect(upserted[0].meta).not.toHaveProperty('direct');
    expect(stored()?.meta).toMatchObject({ hops: 3 });
  });

  it('reports 0 hops for a channel message heard straight from the sender', () => {
    const { transport, stored } = setup();
    deliver(transport, channelMsgV3(0));
    expect(stored()?.meta).toMatchObject({ hops: 0 });
    expect(stored()?.meta).not.toHaveProperty('direct');
  });

  it('masks the hash-size bits out of path_len', () => {
    const { transport, stored } = setup();
    deliver(transport, channelMsgV3((1 << 6) | 4)); // 2-byte hashes, 4 hops
    expect(stored()?.meta?.hops).toBe(4);
  });

  it('flags a non-flood channel message (path_len 0xFF) as direct with no hop count', () => {
    const { transport, stored } = setup();
    deliver(transport, channelMsgV3(0xff));
    expect(stored()?.meta).toMatchObject({ snr: 10, direct: true });
    expect(stored()?.meta).not.toHaveProperty('hops');
  });

  it('reads path_len from a pre-V3 frame too', () => {
    const { transport, stored } = setup();
    deliver(transport, channelMsgV1(2));
    expect(stored()?.meta?.hops).toBe(2);
  });

  it('keeps the first reception on a re-delivery with a different hop count', () => {
    const { transport, upserted, stored } = setup();
    deliver(transport, channelMsgV3(1));
    deliver(transport, channelMsgV3(4));
    expect(stored()?.meta).toMatchObject({ hops: 1, timesHeard: 2 });
    expect(stored()?.meta).not.toHaveProperty('direct');
    expect(upserted.at(-1)?.meta?.hops).toBe(1);
  });

  it('never carries both fields when a direct re-delivery follows a flood one', () => {
    const { transport, stored } = setup();
    deliver(transport, channelMsgV3(2));
    deliver(transport, channelMsgV3(0xff));
    expect(stored()?.meta?.hops).toBe(2);
    expect(stored()?.meta).not.toHaveProperty('direct');
  });

  it('keeps direct when a flood re-delivery follows a direct one', () => {
    const { transport, stored } = setup();
    deliver(transport, channelMsgV3(0xff));
    deliver(transport, channelMsgV3(3));
    expect(stored()?.meta?.direct).toBe(true);
    expect(stored()?.meta).not.toHaveProperty('hops');
  });

  it('keeps hops unchanged when a late RX-log copy over a longer route merges in', () => {
    const { transport, stored } = setup();
    const cipher = encryptGrpTxt(channel.secretHex as string, { timestampUnix: TS, body: BODY });
    deliver(transport, logRx(cipher, [0xaa])); // sender → A → radio
    deliver(transport, channelMsgV3(1));
    expect(stored()?.meta).toMatchObject({ hops: 1 });

    deliver(transport, logRx(cipher, [0xb1, 0xb2, 0xb3])); // later, 3 hops

    const meta = stored()?.meta;
    expect(meta?.paths).toHaveLength(2);
    expect(meta?.timesHeard).toBe(2);
    expect(meta?.hops).toBe(1);
    expect(meta).not.toHaveProperty('direct');
  });
});
