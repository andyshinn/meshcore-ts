import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { firstReceptionMeta, routingFromPathLen } from '../model/messageMeta';
import { buildPath, channelHashOf } from '../model/paths';
import type { Message, MessagePath } from '../model/types';
import { CMD, RESP } from '../protocol/codes';
import { decryptObservation } from './channelSecrets';
import * as channels from './channels';
import * as drain from './drain';
import type { AckResult, Feature, FeatureContext } from './feature';
import { describeErrCode } from './repeaterAdmin';

// ---- Encoder -----------------------------------------------------------

/** Firmware MAX_TEXT_LEN (10 × CIPHER_BLOCK_SIZE): the cap on a GRP_TXT body,
 *  which BaseChatMesh::sendGroupMessage fills with "<node name>: <text>". Text
 *  past the cap is silently truncated by the radio, so callers check first. */
export const MAX_CHANNEL_TEXT_BYTES = 160;

/** Firmware MAX_FRAME_SIZE: a companion frame longer than this is discarded. */
const MAX_FRAME_SIZE = 176;
// [0x03][flags][chan_idx][ts 4B] ahead of the text.
const SEND_CHANNEL_TEXT_HEADER = 7;

/** The id an inbound channel message is stored under:
 *  `chmsg2-<channelKey>-<senderTs>-<hash>`. `text` is the full channel text as
 *  it arrived, **including** the `"<sender name>: "` prefix the firmware
 *  prepends (`BaseChatMesh::sendGroupMessage`), so two senders posting the
 *  same words on one channel in the same second get different ids. The
 *  firmware reports no sender key for a channel message, so two nodes with
 *  the same display name can still share one. For a stored {@link Message},
 *  that text is `` `${sender}: ${message.body}` `` when `fromPublicKeyHex` is
 *  `name:<sender>`, and `message.body` otherwise. `timestampUnix` is the
 *  sender's timestamp in seconds (`message.ts / 1000`).
 *
 *  The `chmsg2-` prefix keeps these ids apart from the earlier `chmsg-` ids,
 *  which hashed the text without the prefix: `Alice: Bob: hi` used to hash
 *  `Bob: hi`, the same input as Bob's `hi` now, so an unversioned id would let
 *  an old id stand for a different message. */
export function channelMessageId(channelKey: string, timestampUnix: number, text: string): string {
  const textHash = createHash('sha1').update(text).digest('hex').slice(0, 12);
  return `chmsg2-${channelKey}-${timestampUnix}-${textHash}`;
}

/** UTF-8 bytes of `text` the radio can carry on a channel when the sender's
 *  node name is `senderName` (the firmware prepends "<name>: " to the body). */
export function channelTextBudget(senderName: string | null | undefined): number {
  // An empty name still gets the ": " separator; only an unknown one adds nothing.
  const prefix = senderName == null ? 0 : Buffer.byteLength(`${senderName}: `, 'utf8');
  return Math.max(0, Math.min(MAX_CHANNEL_TEXT_BYTES - prefix, MAX_FRAME_SIZE - SEND_CHANNEL_TEXT_HEADER));
}

// CMD_SEND_CHAN_TXT_MSG payload (per src/main/bridge/drain.ts):
//   [0x03][flags 1B][chan_idx 1B][ts 4B LE][text UTF-8...]
export function encodeSendChannelText(opts: {
  channelIdx: number;
  text: string;
  timestampUnix?: number;
  flags?: number;
}): Buffer {
  const text = Buffer.from(opts.text, 'utf8');
  const ts = opts.timestampUnix ?? Math.floor(Date.now() / 1000);
  const out = Buffer.alloc(7 + text.length);
  out[0] = CMD.SEND_CHAN_TXT_MSG;
  out[1] = opts.flags ?? 0;
  out[2] = opts.channelIdx & 0xff;
  out.writeUInt32LE(ts >>> 0, 3);
  text.copy(out, 7);
  return out;
}

// ---- Decoders ----------------------------------------------------------

// RESP_CHANNEL_MSG_RECV_V3 frame layout (firmware: companion_radio/MyMesh.cpp
// onChannelMessageRecv):
//   [0]: 0x11
//   [1]: snr*4 (signed int8) — divide by 4 for dB
//   [2..3]: 2B reserved — hardcoded 0 by the firmware, NOT rssi (see below)
//   [4]: channel index (slot on the radio)
//   [5]: path_len (hop count for flood; 0xFF for direct)
//   [6]: txt_type
//   [7..10]: timestamp uint32 LE (UNIX seconds)
//   [11..]: text body (often prefixed "name: ")
// Byte 2 is NOT rssi, however tempting the symmetry with snr looks. MyMesh.cpp
// emits `out_frame[i++] = 0; // reserved1` then `= 0; // reserved2` for 0x10,
// 0x11 and 0x1B alike, and companion_protocol.md documents "Bytes 2-3:
// Reserved" with pseudocode that does `offset += 3  # Skip SNR + reserved`.
// The [code][snr*4][rssi][0xFF] shape belongs to PUSH_RAW_DATA (0x84) — see
// rawData.ts — alongside 0x88 and 0x8e; those are the only frames the firmware
// fills from getLastRSSI(). Reading byte 2 here yields a constant 0, and since
// consumers gate on `!= null` that renders as a full-strength "0 dBm" reading
// on every received message. 0.7.1 shipped exactly that; 0.7.2 reverted it.
// Per-message RSSI has to come from correlating the separate 0x88 RX-log push.
export interface ChannelMsgV3 {
  snrDb: number;
  channelIdx: number;
  pathLen: number;
  txtType: number;
  timestampUnix: number;
  body: string;
  /** Body with the trailing "name: " sender prefix split out, when present. */
  senderName: string | null;
  cleanBody: string;
}

export function decodeChannelMsgV3(frame: Buffer): ChannelMsgV3 | null {
  if (frame.length < 11) return null;
  const snrRaw = frame.readInt8(1);
  const channelIdx = frame[4];
  const pathLen = frame[5];
  const txtType = frame[6];
  const timestampUnix = frame.readUInt32LE(7);
  const body = frame.subarray(11).toString('utf8').replace(/\0+$/, '');
  const { senderName, cleanBody } = splitSenderPrefix(body);
  return {
    snrDb: snrRaw / 4,
    channelIdx,
    pathLen,
    txtType,
    timestampUnix,
    body,
    senderName,
    cleanBody,
  };
}

// Older RESP_CHANNEL_MSG_RECV (0x08) — no SNR/reserved prefix.
//   [0]: 0x08
//   [1]: channel index
//   [2]: path_len
//   [3]: txt_type
//   [4..7]: timestamp uint32 LE
//   [8..]: text body
export function decodeChannelMsgV1(frame: Buffer): ChannelMsgV3 | null {
  if (frame.length < 8) return null;
  const channelIdx = frame[1];
  const pathLen = frame[2];
  const txtType = frame[3];
  const timestampUnix = frame.readUInt32LE(4);
  const body = frame.subarray(8).toString('utf8').replace(/\0+$/, '');
  const { senderName, cleanBody } = splitSenderPrefix(body);
  return {
    snrDb: 0,
    channelIdx,
    pathLen,
    txtType,
    timestampUnix,
    body,
    senderName,
    cleanBody,
  };
}

// Sender names on channel messages are conventionally prefixed "name: " by the
// originating node. Strip them for cleaner rendering; keep the original body
// available too.
function splitSenderPrefix(body: string): { senderName: string | null; cleanBody: string } {
  const colon = body.indexOf(': ');
  if (colon <= 0 || colon > 32) return { senderName: null, cleanBody: body };
  const candidate = body.slice(0, colon);
  // Reject control chars but allow non-ASCII (sender names commonly include emoji).
  for (let i = 0; i < candidate.length; i++) {
    const code = candidate.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return { senderName: null, cleanBody: body };
  }
  return { senderName: candidate, cleanBody: body.slice(colon + 2) };
}

// ---- Send --------------------------------------------------------------

/** Result of {@link sendChannelText}. On failure `errorCode` carries the
 *  firmware's RESP_ERR byte (absent for a bare one-byte RESP_ERR) and
 *  `timedOut` marks a command the radio never answered. `channelHash` is set
 *  only when ok; `timestampUnix` is set whenever a frame was written, ok or
 *  not, so a timed-out send (which may still have gone on air) can be
 *  identified. */
export interface SendChannelTextResult {
  ok: boolean;
  error?: string;
  errorCode?: number;
  timedOut?: boolean;
  channelHash?: number;
  timestampUnix?: number;
}

/** Resolves ok once the radio answers RESP_OK (packet queued for TX). A
 *  RESP_ERR, no answer before the request timeout, a write failure, or text
 *  too long for one packet resolves `ok: false`. When ok, `channelHash` is
 *  the byte the firmware tags GRP_TXT packets with on this channel and
 *  `timestampUnix` is the timestamp written into the packet — the caller uses
 *  both to register a pending-send entry so subsequent
 *  PUSH_CODE_LOG_RX_DATA observations can be attributed back to the outgoing
 *  message (repeater relays we hear over the air).
 *
 *  The timestamp is the useful half: the firmware encrypts it into the GRP_TXT
 *  body, so hearing it come back proves the relay is of *this* send and not of
 *  another message on the same channel. */
export async function sendChannelText(
  ctx: FeatureContext,
  channelKey: string,
  text: string,
): Promise<SendChannelTextResult> {
  // Prefer the slot map, then fall back to the persisted list. The slot map is
  // seeded from persisted state at start (rebuildIndexes) and kept up to date
  // by CHANNEL_INFO frames and markChannelPresent/Absent, so it is the best
  // view of what each slot holds now, though not proof the radio confirmed it.
  const liveIdx = channels.findIdxByKey(ctx, channelKey);
  const channel =
    (liveIdx !== null ? channels.getChannelByIdx(ctx, liveIdx) : undefined) ?? ctx.state.getChannelByKey(channelKey);
  if (!channel) return { ok: false, error: `unknown channel ${channelKey}` };
  const idx = liveIdx ?? channel.idx;
  if (idx === undefined || idx === null) {
    return { ok: false, error: `no slot index known for ${channelKey}` };
  }
  // A persisted idx is stale if the radio now holds a different channel in
  // that slot (e.g. this one was deleted and another added in its place).
  // Sending anyway would post the text on the wrong channel.
  if (liveIdx === null) {
    const occupant = channels.getChannelByIdx(ctx, idx);
    if (occupant && occupant.key !== channelKey) {
      return { ok: false, error: `slot ${idx} for ${channelKey} is now held by ${occupant.key}` };
    }
  }

  // Refuse up front what the radio would truncate (or drop as an oversize
  // frame) rather than report a send of text that never goes out whole.
  const budget = channelTextBudget(ctx.state.getOwner()?.name);
  const textBytes = Buffer.byteLength(text, 'utf8');
  if (textBytes > budget) {
    return { ok: false, error: `channel text is ${textBytes} bytes, max ${budget}` };
  }

  // Pinned here rather than left to the encoder's default so the exact value
  // that goes on the air is the one we hand back to the caller.
  const timestampUnix = Math.floor(Date.now() / 1000);
  const frame = encodeSendChannelText({ channelIdx: idx, text, timestampUnix });
  let ack: AckResult;
  try {
    // The radio answers RESP_OK once the packet is queued, or RESP_ERR
    // (NOT_FOUND for a bad slot). The sink holds the command's slot in the ack
    // FIFO so the answer can't settle another command's waiter; we wait for
    // it so a rejected or lost send isn't reported as sent. RESP_OK arrives
    // well before any relay is heard, so registering afterwards loses nothing.
    let deliver!: (ack: AckResult) => void;
    const answered = new Promise<AckResult>((resolve) => {
      deliver = resolve;
    });
    await ctx.writeAckSink(frame, (a) => deliver(a));
    ack = await answered;
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  if (ack.timedOut) {
    ctx.log.warn(`channel send on slot ${idx} got no answer from radio`);
    return { ok: false, timedOut: true, error: 'radio did not answer the channel send', timestampUnix };
  }
  if (ack.closed) {
    // The session settles in-flight acks this way when the link drops: the
    // radio never answered, so don't report it as a rejection.
    return { ok: false, error: 'connection closed before the radio answered the channel send', timestampUnix };
  }
  if (!ack.ok) {
    ctx.log.warn(`channel send on slot ${idx} rejected by radio: ${describeErrCode(ack.errorCode)}`);
    return {
      ok: false,
      errorCode: ack.errorCode,
      error: `channel send rejected by radio: ${describeErrCode(ack.errorCode)}`,
      timestampUnix,
    };
  }
  const channelHash = channelHashOf(channel) ?? undefined;
  return { ok: true, channelHash, timestampUnix };
}

// ---- Inbound feature ---------------------------------------------------

export const channelMessagesFeature: Feature = {
  handles: [RESP.CHANNEL_MSG_RECV_V3, RESP.CHANNEL_MSG_RECV],
  handle: (code, frame, ctx) => {
    const parsed = code === RESP.CHANNEL_MSG_RECV_V3 ? decodeChannelMsgV3(frame) : decodeChannelMsgV1(frame);
    if (!parsed) return;
    const channel = channels.getChannelByIdx(ctx, parsed.channelIdx);
    if (!channel) {
      ctx.log.warn(`incoming channel msg idx=${parsed.channelIdx} doesn't match any known channel slot`);
      return;
    }

    const owner = ctx.state.getOwner();

    // Pull matching mesh-side observations for this channel + hop count and
    // build the Message's paths from them. parsed.pathLen carries the firmware
    // path_len byte (hashSize in bits 6..7, hashCount in bits 0..5); 0xFF means
    // "direct, no flood" — no per-hop bytes to fetch.
    const paths: MessagePath[] = [];
    let finalSnr = parsed.snrDb;
    const channelHashByte = channelHashOf(channel);
    let fingerprint: string | null = null;
    if (parsed.pathLen !== 0xff) {
      const hashCount = parsed.pathLen & 0x3f;
      // channelHashOf is derived from the secret, so a hash implies a secret.
      const secret = channel.secretHex;
      if (channelHashByte != null && secret) {
        // Several messages on this channel with this hop count can be buffered
        // at once (the radio's offline queue is FIFO, so the freshest group is
        // usually NOT the message being drained). Take only the group whose
        // plaintext is provably this message; when none is, attach no paths
        // and leave the observations for their own sync.
        const observations = ctx.rt.meshObs.consumeMatching(channelHashByte, hashCount, (obs) => {
          const plain = decryptObservation(obs, [secret]);
          return plain !== null && plain.timestampUnix === parsed.timestampUnix && plain.body === parsed.body;
        });
        if (observations.length > 0) {
          fingerprint = observations[0].payloadFingerprint;
          // Copies of the same packet over a route of a different length that
          // also landed before the sync share the fingerprint but not the hop
          // count — pull them in too rather than stranding them in the buffer.
          const siblings = ctx.rt.meshObs.consumeByFingerprint(channelHashByte, fingerprint);
          for (const obs of [...observations, ...siblings]) {
            paths.push(buildPath(obs.pathHex, obs.hashSize, obs.finalSnr, parsed.senderName, owner?.name));
          }
          // Prefer the SNR our radio measured on the LoRa frame (mesh side) over
          // the one the firmware quoted in 0x11 — they're the same value when the
          // observation arrived from the same hop, and the mesh one is fresher.
          finalSnr = observations[0].finalSnr;
        }
      }
    }

    // Deterministic id: a second delivery of the same message (the radio's
    // seen-table wrapped, or the radio rebooted) collides here so upsertMessage
    // merges it into one row — or drops it, if the consumer removed the id.
    const id = channelMessageId(channel.key, parsed.timestampUnix, parsed.body);

    const message: Message = {
      id,
      key: channel.key,
      ts: parsed.timestampUnix * 1000,
      // No pubkey at the channel-message layer; the sender is identified by the
      // "name: " prefix the originating node tacks onto the body.
      fromPublicKeyHex: parsed.senderName ? `name:${parsed.senderName}` : 'unknown',
      body: parsed.cleanBody,
      state: 'received',
      meta: firstReceptionMeta(ctx.state.getMessage(id)?.meta, {
        snr: finalSnr,
        ...routingFromPathLen(parsed.pathLen),
        ...(paths.length > 0 ? { paths } : {}),
      }),
    };
    // A re-delivery of a stored message keeps its first reception's hops /
    // direct; its paths are unioned in by upsertMessage.
    const stored = ctx.state.upsertMessage(message);
    // Remember the delivery so a copy that arrives later over a longer route
    // (its 0x88 frame lands after this handler ran) is still merged in. Done
    // for a suppressed delivery too: its late copies are then absorbed
    // (attributeObservation finds no row and drops them) instead of sitting
    // in meshObs.
    if (channelHashByte != null) {
      ctx.rt.recentInboundChannelMsgs.register({
        messageId: id,
        channelKey: channel.key,
        channelHash: channelHashByte,
        senderName: parsed.senderName,
        timestampUnix: parsed.timestampUnix,
        body: parsed.body,
        deliveredAt: Date.now(),
        fingerprint,
      });
    }
    if (!stored) {
      // The consumer removed this id (SessionState.removeMessage): don't store
      // or announce it.
      ctx.log.debug(`channel msg ${id} suppressed`);
      if (drain.isDraining(ctx)) drain.pumpAfterRecv(ctx);
      return;
    }
    // Emit the stored row, as a DM does: it carries timesHeard and merged paths.
    ctx.events.emit('messageUpserted', ctx.state.getMessage(id) ?? message);
    ctx.events.emit('messages', channel.key, ctx.state.getMessagesForKey(channel.key));
    ctx.log.debug(
      `channel msg idx=${parsed.channelIdx} → "${channel.name}" (${channel.key}) ` +
        `from=${parsed.senderName ?? 'unknown'} paths=${paths.length} ` +
        `body=${JSON.stringify(parsed.cleanBody.slice(0, 60))}`,
    );
    if (drain.isDraining(ctx)) drain.pumpAfterRecv(ctx);
  },
};
