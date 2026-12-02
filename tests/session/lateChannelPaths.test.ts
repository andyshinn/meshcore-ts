import { Buffer } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Channel, Message } from '../../src/model/types';
import type { LoopbackTransport } from '../../src/ports/transport';
import type { MeshCoreSession } from '../../src/session/session';
import { channelHashFor, encryptGrpTxt } from '../support/grpTxt';
import { deliver, makeSession } from '../support/harness';

// Issue #40: a copy of an inbound channel message that arrives over a longer
// route AFTER the client synced the message must still be merged into it.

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

/** PUSH_CODE_LOG_RX_DATA (0x88) carrying a flooded GRP_TXT with `path` as the
 *  1-byte-per-hop relay hashes. */
function logRx(cipherHex: string, path: number[], channelHash = CH_HASH): Buffer {
  const header = (0x05 << 2) | 0x01; // GRP_TXT, FLOOD
  const mesh = Buffer.concat([
    Buffer.from([header, path.length & 0x3f, ...path, channelHash]),
    Buffer.from(cipherHex, 'hex'),
  ]);
  return Buffer.concat([Buffer.from([0x88, 20, -60 & 0xff]), mesh]);
}

/** RESP_CHANNEL_MSG_RECV_V3 (0x11) as the radio drains it. */
function channelMsgRecv(hashCount: number, body = BODY, ts = TS): Buffer {
  const text = Buffer.from(body, 'utf8');
  const frame = Buffer.alloc(11 + text.length);
  frame[0] = 0x11;
  frame.writeInt8(20, 1);
  frame[4] = channel.idx as number;
  frame[5] = hashCount & 0x3f;
  frame[6] = 0;
  frame.writeUInt32LE(ts, 7);
  text.copy(frame, 11);
  return frame;
}

describe('late RX-log observations for inbound channel messages', () => {
  let session: MeshCoreSession;
  let transport: LoopbackTransport;
  let upserts: Message[];

  beforeEach(() => {
    ({ session, transport } = makeSession());
    transport.setState('connected');
    session.state.setChannels([channel]);
    session.rt.channels.channelByIdx.set(channel.idx as number, channel);
    upserts = [];
    session.events.on('messageUpserted', (m) => upserts.push(m));
  });

  const stored = (): Message | undefined => session.state.getMessagesForKey(channel.key)[0];

  it('merges a longer route that arrives after the message was delivered', () => {
    const cipher = encryptGrpTxt(channel.secretHex as string, { timestampUnix: TS, body: BODY });
    deliver(transport, logRx(cipher, [0xaa])); // sender → A → radio
    deliver(transport, channelMsgRecv(1));
    expect(stored()?.meta?.paths).toHaveLength(1);

    deliver(transport, logRx(cipher, [0xb1, 0xb2])); // sender → B1 → B2 → radio

    const msg = stored();
    expect(msg?.meta?.paths).toHaveLength(2);
    expect(msg?.meta?.paths?.[1].hops.map((h) => h.shortId)).toEqual(['al', 'b1', 'b2', 'me']);
    expect(msg?.meta?.timesHeard).toBe(2);
    expect(upserts).toHaveLength(2);
    expect(upserts[1].meta?.paths).toHaveLength(2);
    // Absorbed, not left behind for a future RESP_CHANNEL_MSG_RECV to claim.
    expect(session.rt.meshObs.size()).toBe(0);
  });

  it("reports the stored row, with timesHeard, in the first delivery's messageUpserted", () => {
    const cipher = encryptGrpTxt(channel.secretHex as string, { timestampUnix: TS, body: BODY });
    deliver(transport, logRx(cipher, [0xaa]));
    deliver(transport, channelMsgRecv(1));

    expect(upserts).toHaveLength(1);
    expect(upserts[0].meta?.timesHeard).toBe(1);
    expect(upserts[0]).toEqual(stored());
  });

  it('takes a longer route that landed before the sync with a different hop count', () => {
    const cipher = encryptGrpTxt(channel.secretHex as string, { timestampUnix: TS, body: BODY });
    deliver(transport, logRx(cipher, [0xaa]));
    deliver(transport, logRx(cipher, [0xb1, 0xb2])); // also before the sync
    deliver(transport, channelMsgRecv(1));

    expect(stored()?.meta?.paths).toHaveLength(2);
    expect(stored()?.meta?.timesHeard).toBe(2);
    expect(session.rt.meshObs.size()).toBe(0);

    // A third route after the sync keeps the count in step with the paths.
    deliver(transport, logRx(cipher, [0xc1, 0xc2, 0xc3]));
    expect(stored()?.meta?.paths).toHaveLength(3);
    expect(stored()?.meta?.timesHeard).toBe(3);
  });

  it('ignores a repeat copy over a path the message already has', () => {
    const cipher = encryptGrpTxt(channel.secretHex as string, { timestampUnix: TS, body: BODY });
    deliver(transport, logRx(cipher, [0xaa]));
    deliver(transport, channelMsgRecv(1));
    deliver(transport, logRx(cipher, [0xaa]));

    expect(stored()?.meta?.paths).toHaveLength(1);
    expect(stored()?.meta?.timesHeard).toBe(1);
    expect(upserts).toHaveLength(1);
  });

  it('matches by decrypting when the message was delivered without any observation', () => {
    deliver(transport, channelMsgRecv(1));
    expect(stored()?.meta?.paths).toBeUndefined();

    const cipher = encryptGrpTxt(channel.secretHex as string, { timestampUnix: TS, body: BODY });
    deliver(transport, logRx(cipher, [0xb1, 0xb2]));

    expect(stored()?.meta?.paths).toHaveLength(1);
    expect(stored()?.meta?.timesHeard).toBe(2);

    // Once locked, a further copy matches by fingerprint.
    deliver(transport, logRx(cipher, [0xc1, 0xc2, 0xc3]));
    expect(stored()?.meta?.paths).toHaveLength(2);
    expect(stored()?.meta?.timesHeard).toBe(3);
  });

  it('leaves an unrelated message on the same channel for its own sync', () => {
    const cipher = encryptGrpTxt(channel.secretHex as string, { timestampUnix: TS, body: BODY });
    deliver(transport, logRx(cipher, [0xaa]));
    deliver(transport, channelMsgRecv(1));

    const otherBody = 'Bob: something else';
    const other = encryptGrpTxt(channel.secretHex as string, { timestampUnix: TS + 3, body: otherBody });
    deliver(transport, logRx(other, [0xdd]));

    expect(stored()?.meta?.paths).toHaveLength(1);
    expect(upserts).toHaveLength(1);
    expect(session.rt.meshObs.size()).toBe(1);

    deliver(transport, channelMsgRecv(1, otherBody, TS + 3));
    const bob = session.state.getMessagesForKey(channel.key).find((m) => m.body === 'something else');
    expect(bob?.meta?.paths?.[0].hops.map((h) => h.shortId)).toEqual(['bo', 'dd', 'me']);
  });

  describe('two messages with the same hop count heard before the sync', () => {
    const T0 = Date.UTC(2026, 0, 17, 12, 0, 0);
    const ALICE = 'Alice: first';
    const BOB = 'Bob: second';
    const aliceCipher = encryptGrpTxt(channel.secretHex as string, { timestampUnix: TS, body: ALICE });
    const bobCipher = encryptGrpTxt(channel.secretHex as string, { timestampUnix: TS + 1, body: BOB });

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: T0 });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const byBody = (body: string): Message | undefined =>
      session.state.getMessagesForKey(channel.key).find((m) => m.body === body);
    const hops = (m: Message | undefined, i = 0): string[] | undefined => m?.meta?.paths?.[i].hops.map((h) => h.shortId);

    it('gives each message its own observations and routes late copies to the right one', () => {
      deliver(transport, logRx(aliceCipher, [0xa1]));
      vi.setSystemTime(T0 + 50);
      deliver(transport, logRx(bobCipher, [0xb1]));
      // The radio's offline queue is FIFO: Alice is drained first.
      vi.setSystemTime(T0 + 200);
      deliver(transport, channelMsgRecv(1, ALICE, TS));
      deliver(transport, channelMsgRecv(1, BOB, TS + 1));

      expect(hops(byBody('first'))).toEqual(['al', 'a1', 'me']);
      expect(hops(byBody('second'))).toEqual(['bo', 'b1', 'me']);

      // A late 2-hop copy of Alice's packet belongs to Alice, not Bob.
      vi.setSystemTime(T0 + 2_000);
      deliver(transport, logRx(aliceCipher, [0xc1, 0xc2]));
      expect(byBody('first')?.meta?.paths).toHaveLength(2);
      expect(hops(byBody('first'), 1)).toEqual(['al', 'c1', 'c2', 'me']);
      expect(byBody('second')?.meta?.paths).toHaveLength(1);
    });

    it('attaches nothing when no buffered group is the delivered message', () => {
      // Only Bob's copy was heard before Alice's sync.
      deliver(transport, logRx(bobCipher, [0xb1]));
      vi.setSystemTime(T0 + 200);
      deliver(transport, channelMsgRecv(1, ALICE, TS));

      expect(byBody('first')?.meta?.paths).toBeUndefined();
      // Bob's observation is left for Bob's own sync.
      expect(session.rt.meshObs.size()).toBe(1);
      deliver(transport, channelMsgRecv(1, BOB, TS + 1));
      expect(hops(byBody('second'))).toEqual(['bo', 'b1', 'me']);

      // Alice was registered without a fingerprint, so a late copy of hers is
      // matched by decrypting and still lands on Alice.
      vi.setSystemTime(T0 + 2_000);
      deliver(transport, logRx(aliceCipher, [0xc1, 0xc2]));
      expect(hops(byBody('first'))).toEqual(['al', 'c1', 'c2', 'me']);
      expect(byBody('second')?.meta?.paths).toHaveLength(1);
    });
  });

  it('forgets delivered messages on disconnect', () => {
    const cipher = encryptGrpTxt(channel.secretHex as string, { timestampUnix: TS, body: BODY });
    deliver(transport, logRx(cipher, [0xaa]));
    deliver(transport, channelMsgRecv(1));
    expect(session.rt.recentInboundChannelMsgs.size()).toBe(1);

    transport.setState('idle');

    expect(session.rt.recentInboundChannelMsgs.size()).toBe(0);
  });
});
