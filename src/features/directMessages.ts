import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { DmObservation } from '../model/meshObservations';
import { firstReceptionMeta, routingFromPathLen } from '../model/messageMeta';
import { buildPath } from '../model/paths';
import { ADMIN_SENT_TIMEOUT_MS } from '../model/timeouts';
import type { CliSendPhase, Contact, Message, MessageMeta, MessagePath, MessageState } from '../model/types';
import { refusedTextError } from '../protocol/buffer';
import { CMD, PUSH, RESP, TXT_TYPE } from '../protocol/codes';
import { encodeResetPath, upsertContact } from './contacts';
import * as drain from './drain';
import type { Feature, FeatureContext } from './feature';
import {
  errorKeepsQueuesInStep,
  nextReplySeq,
  noteReplyOrphaned,
  noteSentDisturbance,
  notifySentQueues,
  type SentWaiter,
} from './replyOrder';

// After RESP_SENT lands we hold the expected_ack hash → message id mapping
// until a PUSH_SEND_CONFIRMED arrives (or until ACK_RETENTION_MS).
const ACK_RETENTION_MS = 60_000;
// Per-attempt wait inside sendDmTextWithRetry. The radio's RESP_SENT carries
// an `est_timeout` we could read here, but the worst-case for a multi-hop flood
// is bounded by retention not link speed — pick a value generous enough for a
// 3-hop round-trip but short enough that 3+2 attempts don't take all day.
const PER_ATTEMPT_TIMEOUT_MS = 30_000;
// Upper bound on waiting for a contact refresh that is already scheduled when a
// flood attempt is ACKed: the 50ms debounce plus GET_CONTACT_BY_KEY's 5s timeout.
const PATH_REFRESH_WAIT_MS = 5_500;
// The radio answers a DM send with RESP_SENT or RESP_ERR at once, as it does an
// admin send, so a DM slot waits as long as an admin slot does. One with no
// answer by then is retired as a tombstone for DM_SENT_TOMBSTONE_MS (the admin
// queue's scheme), so a late answer is dropped instead of being credited to
// the send behind it, and a lost one doesn't leave the queue off by one.
const DM_SENT_TIMEOUT_MS = ADMIN_SENT_TIMEOUT_MS;
const DM_SENT_TOMBSTONE_MS = 5_000;

// ---- Per-session feature state -----------------------------------------

/** Repeater-admin hooks. The repeater-admin feature shares the RESP_SENT /
 *  CONTACT_MSG_RECV opcodes with DMs: admin sends and DM sends both answer with
 *  RESP_SENT, and txt_type=CLI_DATA replies route to a pending CLI awaiter.
 *  Those queues live in the repeater-admin feature; it registers these hooks
 *  (via setAdminHooks). */
export interface DmAdminHooks {
  /** Write-order stamp of the oldest admin send still waiting for RESP_SENT,
   *  or undefined when none is. A RESP_SENT goes to whichever of the admin and
   *  DM FIFOs has the older head (see replyOrder.ts). */
  sentHeadSeq?: () => number | undefined;
  /** Hand a RESP_SENT to the oldest admin send. Called only when
   *  `sentHeadSeq` reported an admin head older than the DM head. */
  onSent?: (sent: SentAck) => void;
  /** Offer a CLI reply to the pending CLI awaiter. `true`: an awaiter took
   *  it. `false`: nothing matched. `'stale'`: it is taken to be the late reply
   *  of an abandoned command, and was kept from the pending awaiter (if any).
   *  Anything but `true` surfaces on `cliUnmatched`. */
  onCliReply?: (senderPrefixHex: string, body: string) => boolean | 'stale';
}

/** One outbound DM (or CLI send) waiting for its RESP_SENT. `seq` is its
 *  write-order stamp (replyOrder.ts). */
export interface DmSendSlot extends SentWaiter {
  id: string;
  /** RESP_SENT wait, then (once a tombstone) the tombstone's expiry. */
  timer: ReturnType<typeof setTimeout>;
}

/** A CLI send's identity on the DM send FIFO. */
export interface CliSendMeta {
  /** Contact the command was addressed to — carried on every `cliSendState`. */
  contactKey: string;
  /** Fired for every wire phase this send reports, immediately before the
   *  matching `cliSendState` event (so a listener that retries on 'failed'
   *  finds the failed command already settled), with the failure text when
   *  one is known.
   *  A fire-and-forget CLI send (`expectReply: false`) settles here: it
   *  resolves on 'sent' and rejects on 'failed', so a send the radio or the
   *  transport definitively killed doesn't sit until its timeout and then
   *  report itself as merely unconfirmed. A reply-expecting send rejects on
   *  'failed' too, but keeps waiting for the repeater's answer on 'sent'.
   *  `error` is the failure itself when one exists — a {@link ProtocolError}
   *  carrying the firmware's error byte when the radio answered RESP_ERR. */
  onState?: (state: CliSendPhase, reason?: string, error?: Error) => void;
  /** True once the repeater's reply arrived. The reply proves the send went
   *  out, so a later 'failed' (a RESP_ERR or a disconnect reaching its FIFO
   *  slot after a lost RESP_SENT) is not this send's and is not reported. */
  isAnswered?: () => boolean;
}

/** Per-session DM send/ack state (was the module-level dmSendQueue /
 *  pendingDmAcks / adminHooks). */
export interface DmRuntime {
  // DM send → RESP_SENT has no correlation id, so we FIFO outgoing DMs and pop
  // on each RESP_SENT the DM queue owns.
  dmSendQueue: DmSendSlot[];
  // expected_ack hex → message id, populated on RESP_SENT and cleared on
  // PUSH_SEND_CONFIRMED or after ACK_RETENTION_MS.
  pendingDmAcks: Map<string, { messageId: string; timer: ReturnType<typeof setTimeout> }>;
  // Ids on dmSendQueue that are CLI sends, not DMs. They share the radio's
  // send bookkeeping but report on `cliSendState`, never `messageState`.
  cliSends: Map<string, CliSendMeta>;
  adminHooks: DmAdminHooks;
  // Message id → the sendDmTextWithRetry calls following it. Told of each
  // DM state before the `messageState` event, so a listener on that event
  // can't act (stop the session, say) before the retry has seen it.
  retryWatchers: Map<string, Set<RetryWatcher>>;
  // Per sendDmTextWithRetry call in flight: fails its message once its
  // signal has aborted. See failStoppedDmRetries.
  retryStops: Set<() => void>;
}

/** A sendDmTextWithRetry call's hook on its message's states. */
export type RetryWatcher = (state: MessageState) => void;

export function createDmRuntime(): DmRuntime {
  return {
    dmSendQueue: [],
    pendingDmAcks: new Map(),
    cliSends: new Map(),
    adminHooks: {},
    retryWatchers: new Map(),
    retryStops: new Set(),
  };
}

// ---- Encoder -----------------------------------------------------------

/** Firmware MAX_TEXT_LEN (10 × CIPHER_BLOCK_SIZE): the UTF-8 byte cap on a
 *  DM body. The firmware adds no prefix to a DM, so the whole cap is the
 *  caller's. (The companion frame cap, MAX_FRAME_SIZE 176 less the 13-byte
 *  CMD_SEND_TXT_MSG header, is 163, so this is the tighter limit.) An attempt
 *  number above 3 costs 2 bytes of it; see dmTextBudget. */
export const MAX_DM_TEXT_BYTES = 160;

/** UTF-8 bytes a DM body may use on a given attempt. Only 2 bits of the
 *  attempt fit in the packet's flags byte, so for attempt > 3 the firmware
 *  (BaseChatMesh::composeMsgPacket) appends [0x00][attempt] after the text
 *  and refuses a body over MAX_TEXT_LEN − 2. */
function dmTextBudget(attempt: number | undefined): number {
  return (attempt ?? 0) > 3 ? MAX_DM_TEXT_BYTES - 2 : MAX_DM_TEXT_BYTES;
}

/** Error text for a DM body the radio or the recipient would not deliver:
 *  over the budget for `attempt`, or holding a control character a firmware
 *  ≥ v1.19 recipient drops (see findRefusedTextChar). Undefined when it can
 *  go out. */
function dmTextRefusal(text: string, attempt?: number): string | undefined {
  const budget = dmTextBudget(attempt);
  const textBytes = Buffer.byteLength(text, 'utf8');
  if (textBytes > budget) return `direct message text is ${textBytes} bytes, max ${budget}`;
  return refusedTextError(text, 'direct message text');
}

// CMD_SEND_TXT_MSG payload (firmware: companion_radio/MyMesh.cpp):
//   [0x02][txt_type 1B][attempt 1B][ts 4B LE][dest pubkey prefix 6B][text UTF-8...]
// The firmware looks the recipient up by the first 6 bytes of their public key
// (contacts the device has learned from adverts). Pass the full pubkey hex; we
// take the first 6 bytes ourselves so callers don't have to slice.
export function encodeSendDmText(opts: {
  destPublicKeyHex: string;
  text: string;
  txtType?: number;
  attempt?: number;
  timestampUnix?: number;
}): Buffer {
  const pubkey = Buffer.from(opts.destPublicKeyHex, 'hex');
  if (pubkey.length < 6) {
    throw new Error(`dest public key must be ≥6 bytes, got ${pubkey.length}`);
  }
  const text = Buffer.from(opts.text, 'utf8');
  const ts = opts.timestampUnix ?? Math.floor(Date.now() / 1000);
  const out = Buffer.alloc(13 + text.length);
  out[0] = CMD.SEND_TXT_MSG;
  out[1] = opts.txtType ?? TXT_TYPE.PLAIN;
  out[2] = opts.attempt ?? 0;
  out.writeUInt32LE(ts >>> 0, 3);
  pubkey.copy(out, 7, 0, 6);
  text.copy(out, 13);
  return out;
}

// ---- Decoders ----------------------------------------------------------

// RESP_CONTACT_MSG_RECV_V3 frame (firmware: companion_radio/MyMesh.cpp):
//   [0]: 0x10
//   [1]: snr*4 (signed int8) — divide by 4 for dB
//   [2..3]: 2B reserved — hardcoded 0 by the firmware, NOT rssi (see below)
//   [4..9]: 6B sender public-key prefix
//   [10]: path_len (0xFF = direct/no flood)
//   [11]: txt_type
//   [12..15]: timestamp uint32 LE (UNIX seconds)
//   [16..19]: sender_prefix 4B (ONLY when txt_type == SIGNED_PLAIN)
//   [16..] or [20..]: text body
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
export interface ContactMsgV3 {
  snrDb: number;
  senderPubKeyPrefixHex: string;
  pathLen: number;
  txtType: number;
  timestampUnix: number;
  body: string;
  /** Only present when txtType === TXT_TYPE.SIGNED_PLAIN. */
  senderPrefixExtraHex?: string;
}

export function decodeContactMsgV3(frame: Buffer): ContactMsgV3 | null {
  if (frame.length < 16) return null;
  const snrRaw = frame.readInt8(1);
  const senderPubKeyPrefixHex = frame.subarray(4, 10).toString('hex');
  const pathLen = frame[10];
  const txtType = frame[11];
  const timestampUnix = frame.readUInt32LE(12);
  // When txt_type is SIGNED_PLAIN, the firmware inserts a 4-byte sender_prefix
  // between the timestamp and the text (firmware MyMesh.cpp queueMessage / extra arg).
  let senderPrefixExtraHex: string | undefined;
  let bodyStart = 16;
  if (txtType === TXT_TYPE.SIGNED_PLAIN) {
    senderPrefixExtraHex = frame.subarray(16, 20).toString('hex');
    bodyStart = 20;
  }
  const body = frame.subarray(bodyStart).toString('utf8').replace(/\0+$/, '');
  return {
    snrDb: snrRaw / 4,
    senderPubKeyPrefixHex,
    pathLen,
    txtType,
    timestampUnix,
    body,
    senderPrefixExtraHex,
  };
}

// Older RESP_CONTACT_MSG_RECV (0x07) — pre-V3, no SNR prefix.
//   [0]: 0x07
//   [1..6]: 6B sender pub_key_prefix
//   [7]: path_len
//   [8]: txt_type
//   [9..12]: timestamp uint32 LE
//   [13..16]: sender_prefix 4B (ONLY when txt_type == SIGNED_PLAIN)
//   [13..] or [17..]: text body
export function decodeContactMsgV1(frame: Buffer): ContactMsgV3 | null {
  if (frame.length < 13) return null;
  const senderPubKeyPrefixHex = frame.subarray(1, 7).toString('hex');
  const pathLen = frame[7];
  const txtType = frame[8];
  const timestampUnix = frame.readUInt32LE(9);
  // When txt_type is SIGNED_PLAIN, the firmware inserts a 4-byte sender_prefix
  // between the timestamp and the text.
  let senderPrefixExtraHex: string | undefined;
  let bodyStart = 13;
  if (txtType === TXT_TYPE.SIGNED_PLAIN) {
    senderPrefixExtraHex = frame.subarray(13, 17).toString('hex');
    bodyStart = 17;
  }
  const body = frame.subarray(bodyStart).toString('utf8').replace(/\0+$/, '');
  return { snrDb: 0, senderPubKeyPrefixHex, pathLen, txtType, timestampUnix, body, senderPrefixExtraHex };
}

// RESP_SENT (0x06) acknowledging a CMD_SEND_TXT_MSG / CMD_SEND_CHAN_TXT_MSG:
//   [0]: 0x06
//   [1]: flood_flag (1 = flood, 0 = direct)
//   [2..5]: expected_ack uint32 LE (0 = no ACK expected)
//   [6..9]: est_timeout milliseconds uint32 LE
export interface SentAck {
  flood: boolean;
  expectedAckHex: string;
  estTimeoutMs: number;
}

export function decodeSentAck(frame: Buffer): SentAck | null {
  if (frame.length < 10) return null;
  return {
    flood: frame[1] !== 0,
    expectedAckHex: frame.subarray(2, 6).toString('hex'),
    estTimeoutMs: frame.readUInt32LE(6),
  };
}

// PUSH_SEND_CONFIRMED (0x82) fires when an ACK matching a prior expected_ack
// arrives from the recipient.
//   [0]: 0x82
//   [1..4]: ack_hash uint32 LE
//   [5..8]: trip_time_millis uint32 LE
export interface SendConfirmed {
  ackHex: string;
  tripTimeMs: number;
}

export function decodeSendConfirmed(frame: Buffer): SendConfirmed | null {
  if (frame.length < 9) return null;
  return {
    ackHex: frame.subarray(1, 5).toString('hex'),
    tripTimeMs: frame.readUInt32LE(5),
  };
}

// ---- Send state machine ------------------------------------------------

/** Set the repeater-admin hooks (called by the repeater-admin feature). */
export function setAdminHooks(ctx: FeatureContext, hooks: DmAdminHooks): void {
  ctx.rt.dm.adminHooks = hooks;
}

/** Push a CLI send onto the DM send FIFO. CLI commands are DMs at the wire
 *  level, so they must hold a FIFO slot for the RESP_SENT/ACK bookkeeping to
 *  stay aligned — but they are tagged here so their progress reports on
 *  `cliSendState` instead of `messageState`. */
export function enqueueCliSend(ctx: FeatureContext, id: string, meta: CliSendMeta): DmSendSlot {
  ctx.rt.dm.cliSends.set(id, meta);
  return enqueueDmSend(ctx, id);
}

/** Push a send onto the DM send FIFO, stamped with its write order. Call it in
 *  the same synchronous turn as the writeFrame() it stands for. */
export function enqueueDmSend(ctx: FeatureContext, id: string): DmSendSlot {
  const slot: DmSendSlot = {
    id,
    seq: nextReplySeq(ctx),
    timer: setTimeout(() => retireDmSend(ctx, slot), DM_SENT_TIMEOUT_MS),
  };
  ctx.rt.dm.dmSendQueue.push(slot);
  return slot;
}

/** A DM slot's RESP_SENT wait timed out. As for an admin send (see
 *  repeaterAdmin's retireAdminSent), the answer is most likely late, so the
 *  slot stays as a tombstone that drops it, and expires after
 *  DM_SENT_TOMBSTONE_MS in case it was lost. A slot marked `replyMaybeTaken`
 *  is removed outright: its answer may already have gone to a tombstone.
 *  Either way its answer may still come once the slot is gone, so it is
 *  counted as orphaned (see orphanDmSlot). The send's own state is left
 *  alone; sendDmTextWithRetry's per-attempt wait decides what happens to it. */
function retireDmSend(ctx: FeatureContext, slot: DmSendSlot): void {
  ctx.log.debug(`RESP_SENT timed out for send id=${slot.id}`);
  noteSentDisturbance(ctx);
  // A CLI send's id is unique to this slot, and no reply will reach it now
  // (a tombstone drops it), so free its tag here or it is never freed. A
  // reply-expecting command keeps waiting for the repeater's answer: a late
  // RESP_ERR the tombstone drops can't be told apart from the late answer of
  // another command (one that timed out and left no waiter), so it doesn't
  // reject the command.
  ctx.rt.dm.cliSends.delete(slot.id);
  if (slot.replyMaybeTaken) {
    orphanDmSlot(ctx, slot);
    return;
  }
  slot.tombstone = true;
  slot.timer = setTimeout(() => orphanDmSlot(ctx, slot), DM_SENT_TOMBSTONE_MS);
}

/** Drop a slot whose answer may still come, with nothing left to drop it: an
 *  orphaned reply (replyOrder.noteReplyOrphaned). */
function orphanDmSlot(ctx: FeatureContext, slot: DmSendSlot): void {
  if (!ctx.rt.dm.dmSendQueue.includes(slot)) return;
  removeDmSlot(ctx, slot);
  noteReplyOrphaned(ctx);
}

/** Drop a slot (or its tombstone) without a reply: its write failed, its
 *  tombstone expired, or it timed out marked `replyMaybeTaken`. The queue's
 *  count no longer matches the replies owed, so it is a disturbance (see
 *  ReplyOrderRuntime.sentDisturbances). */
function removeDmSlot(ctx: FeatureContext, slot: DmSendSlot): void {
  const queue = ctx.rt.dm.dmSendQueue;
  const i = queue.indexOf(slot);
  if (i !== -1) {
    queue.splice(i, 1);
    noteSentDisturbance(ctx);
  }
  clearTimeout(slot.timer);
}

/** Remove the oldest DM slot for the RESP_SENT / RESP_ERR in hand and return
 *  it. A tombstone drops the reply instead (returns undefined) and has the
 *  next waiter in write order that could have taken it marked
 *  `replyMaybeTaken`: `onDropped` does that for a RESP_ERR, and a dropped
 *  RESP_SENT is reported to ctx.noteReplyDropped. */
function takeDmSend(ctx: FeatureContext, onDropped?: () => void): DmSendSlot | undefined {
  const queue = ctx.rt.dm.dmSendQueue;
  const head = queue.shift();
  if (!head) return undefined;
  clearTimeout(head.timer);
  if (!head.tombstone) return head;
  ctx.log.debug(`late RESP_SENT/RESP_ERR dropped: send id=${head.id} already timed out`);
  noteSentDisturbance(ctx);
  if (onDropped) onDropped();
  else ctx.noteReplyDropped(RESP.SENT);
  return undefined;
}

/** Write-order stamp of the oldest DM send still waiting for RESP_SENT. */
export function dmSendHeadSeq(ctx: FeatureContext): number | undefined {
  return ctx.rt.dm.dmSendQueue[0]?.seq;
}

/** Remove the slot a failed write stood for from the DM send FIFO, and its
 *  CLI tag if it had one. Bound to the slot, not the id: a retry reuses the
 *  message id, so by the time an asynchronous write failure lands a newer
 *  send with the same id may hold a slot of its own. A slot already gone (a
 *  teardown drained it) leaves the FIFO alone. */
export function dequeueDmSend(ctx: FeatureContext, slot: DmSendSlot): void {
  removeDmSlot(ctx, slot);
  if (!ctx.rt.dm.dmSendQueue.some((s) => s.id === slot.id)) ctx.rt.dm.cliSends.delete(slot.id);
}

/** Send a DM to a contact. Returns ok on transport-level write success; the
 *  message state machine continues asynchronously: RESP_SENT flips 'sending'
 *  → 'sent', PUSH_SEND_CONFIRMED flips 'sent' → 'ack'. Text over
 *  {@link MAX_DM_TEXT_BYTES} UTF-8 bytes (2 fewer when `attempt` > 3), or with
 *  a control character other than tab, LF or CR (a firmware ≥ v1.19 recipient
 *  drops it without an ACK; see findRefusedTextChar), is refused
 *  (`ok: false`) before anything is written. */
export async function sendDmText(
  ctx: FeatureContext,
  contactKey: string,
  text: string,
  messageId: string,
  opts: { attempt?: number } = {},
): Promise<{ ok: boolean; error?: string }> {
  const contact = ctx.state.getContact(contactKey);
  if (!contact) return { ok: false, error: `unknown contact ${contactKey}` };
  if (!contact.publicKeyHex || contact.publicKeyHex.length < 12) {
    return { ok: false, error: `contact ${contactKey} has no usable public key` };
  }
  // The firmware discards a frame over MAX_FRAME_SIZE without answering, so
  // the send would sit in 'sending' until the ACK wait gave up; a body that
  // fits the frame but not MAX_TEXT_LEN gets RESP_ERR (TABLE_FULL) instead.
  const refused = dmTextRefusal(text, opts.attempt);
  if (refused) return { ok: false, error: refused };

  const frame = encodeSendDmText({
    destPublicKeyHex: contact.publicKeyHex,
    text,
    attempt: opts.attempt,
  });
  const slot = enqueueDmSend(ctx, messageId);
  try {
    await ctx.writeFrame(frame);
    return { ok: true };
  } catch (err) {
    // The radio won't reply with RESP_SENT, so pop the entry to keep the
    // FIFO aligned with the next successful write.
    dequeueDmSend(ctx, slot);
    return { ok: false, error: (err as Error).message };
  }
}

/** Send a DM with retry + flood fallback, mirroring the official client's
 *  behavior. If the contact has a known out_path: 3 attempts using the path,
 *  then 2 more after a CMD_RESET_PATH so the radio floods. If no path is
 *  known: 3 flood attempts straight away. When a flood attempt succeeds and
 *  the radio hands us a different out_path (the PUSH_PATH_UPDATED it sends just
 *  before the ACK), emit a `pathLearned` event so the renderer can
 *  prompt-or-toast; the send resolves once that path is known. Text over
 *  {@link MAX_DM_TEXT_BYTES} UTF-8 bytes, or with a control character other
 *  than tab, LF or CR, is refused up front, like {@link sendDmText}.
 *
 *  Aborting `opts.signal` (the session does at the end of stop()) ends the
 *  retries: no further attempt or path reset is written, a pending attempt
 *  stops waiting, and the send resolves `ok: false` with the abort reason's
 *  message. {@link failStoppedDmRetries}, called after the abort, marks the
 *  message 'failed' unless something already failed it. An ACK that arrived before the abort still wins;
 *  one after it (on a later session) is not this call's. */
export async function sendDmTextWithRetry(
  ctx: FeatureContext,
  contactKey: string,
  text: string,
  messageId: string,
  opts: { signal?: AbortSignal } = {},
): Promise<{ ok: boolean; error?: string }> {
  const { signal } = opts;
  const initial = ctx.state.getContact(contactKey);
  if (!initial) return { ok: false, error: `unknown contact ${contactKey}` };
  if (!initial.publicKeyHex || initial.publicKeyHex.length < 64) {
    return { ok: false, error: `contact ${contactKey} has no full 32B public key` };
  }
  // Checked here too so an oversize text fails once, immediately, instead of
  // burning every attempt (and a path reset) on a send that can't go out.
  // A 159–160-byte text still fits attempts 0–3; sendDmText refuses it for
  // attempt 4 (the fifth, made only when the contact had a path), which then
  // ends the retry without writing that attempt.
  const refused = dmTextRefusal(text);
  if (refused) return { ok: false, error: refused };
  const initialPathHex = initial.outPathHex ?? '';
  const initialManual = initial.pathManual === true;
  const hadPath = initialPathHex.length > 0;
  const knownAttempts = hadPath ? 3 : 0;
  const floodAttempts = hadPath ? 2 : 3;

  if (signal?.aborted) return { ok: false, error: abortMessage(signal) };

  // This retry's view of the message, fed by emitSendState before the public
  // `messageState` event goes out (see DmRuntime.retryWatchers), so a stop()
  // from a listener on that event can't overtake an outcome. Nothing is
  // recorded once the signal aborts: a send reusing the id on a later session
  // is not this retry's. `outcome`: the current attempt's ACK or failure.
  // `lastState`: the last state of any kind.
  let outcome: 'ack' | 'failed' | undefined;
  let lastState: MessageState | undefined;
  let wake: (() => void) | undefined;
  const watcher: RetryWatcher = (state) => {
    if (signal?.aborted) return;
    lastState = state;
    if (state !== 'ack' && state !== 'failed') return;
    outcome ??= state;
    wake?.();
  };
  // Run by failStoppedDmRetries, which the session's stop() calls right after
  // aborting the signal, so the message is failed inside stop(), before
  // anything a later start() sends under the same id. Called directly, not
  // from the abort event, so a throwing `messageState` listener throws out of
  // stop() rather than becoming an uncaught exception. Not when an ACK was
  // already recorded, nor when the message was failed already (by the
  // teardown, for a send still waiting for RESP_SENT, or by this retry
  // giving up): it would be failed twice. The ACK of an attempt already
  // written can't be matched any more (the stop dropped the pending ACKs).
  const onStop = () => {
    if (!signal?.aborted || outcome === 'ack' || lastState === 'failed') return;
    lastState = 'failed';
    ctx.state.setMessageState(messageId, 'failed');
    ctx.events.emit('messageState', messageId, 'failed');
  };
  ctx.rt.dm.retryStops.add(onStop);
  const watchers = ctx.rt.dm.retryWatchers;
  const mine = watchers.get(messageId) ?? new Set<RetryWatcher>();
  watchers.set(messageId, mine);
  mine.add(watcher);

  /** Wait for the current attempt's outcome, `timeoutMs`, or the abort. */
  const settled = (timeoutMs: number): Promise<void> => {
    if (outcome || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      wake = done;
      signal?.addEventListener('abort', done);
    });
  };
  /** One attempt: write it, then wait for its outcome. An ACK recorded at any
   *  point wins over a stop, even one while the write is still pending. */
  const tryAttempt = async (attempt: number): Promise<'ack' | 'retry' | 'stopped'> => {
    if (signal?.aborted) return 'stopped';
    outcome = undefined;
    const r = await unlessAborted(sendDmText(ctx, contactKey, text, messageId, { attempt }), signal);
    if (outcome === 'ack') return 'ack';
    if (!r) return 'stopped';
    if (!r.value.ok) return 'retry';
    await settled(PER_ATTEMPT_TIMEOUT_MS);
    if (outcome === 'ack') return 'ack';
    return signal?.aborted ? 'stopped' : 'retry';
  };
  const abandon = () => ({ ok: false, error: abortMessage(signal as AbortSignal) });

  try {
    let attempt = 0;
    // Phase 1: try the known path.
    for (let i = 0; i < knownAttempts; i += 1) {
      const result = await tryAttempt(attempt);
      attempt += 1;
      if (result === 'ack') return { ok: true };
      if (result === 'stopped') return abandon();
    }

    // Phase 2: drop the path on the radio, then flood.
    if (signal?.aborted) return abandon();
    if (hadPath && floodAttempts > 0) {
      try {
        // CMD_RESET_PATH answers RESP_OK; the sink consumes it. Local state
        // follows only once the radio confirms, and the discovered row too, so a
        // later full-record rewrite doesn't put the dead path back.
        const reset = ctx.writeAckSink(encodeResetPath(initial.publicKeyHex), (ack) => {
          if (!ack.ok) return;
          ctx.state.discovered.setOutPath(initial.publicKeyHex, 0xff, '');
          const current = ctx.state.getContact(contactKey) ?? initial;
          upsertContact(ctx, { ...current, outPathHex: undefined, hops: undefined, pathManual: false });
        });
        if (!(await unlessAborted(reset, signal))) return abandon();
      } catch (err) {
        ctx.log.warn(`resetContactPath during retry failed: ${(err as Error).message}`);
      }
    }
    for (let i = 0; i < floodAttempts; i += 1) {
      const result = await tryAttempt(attempt);
      attempt += 1;
      if (result === 'stopped') return abandon();
      if (result === 'ack') {
        // Firmware pushes PATH_UPDATED and then SEND_CONFIRMED back to back
        // (BaseChatMesh::onContactPathRecv); the new path only arrives with the
        // contact refresh that push scheduled, a round trip after the ACK.
        await awaitContactRefresh(ctx, initial.publicKeyHex, PATH_REFRESH_WAIT_MS, signal);
        const post = ctx.state.getContact(contactKey);
        const newPath = post?.outPathHex ?? '';
        if (newPath && newPath !== initialPathHex) {
          ctx.events.emit('pathLearned', {
            contactKey,
            newOutPathHex: newPath,
            newOutPathHashSize: post?.outPathHashSize ?? ctx.state.getRadioSettings().pathHashMode,
            previousOutPathHex: initialPathHex,
            previousManual: initialManual,
            learnedAt: Date.now(),
          });
        }
        return { ok: true };
      }
    }

    // All attempts timed out — surface as 'failed' for the UI.
    if (signal?.aborted) return abandon();
    // Before the emit: a listener that stops the session must not see it
    // failed again by onStop.
    lastState = 'failed';
    ctx.state.setMessageState(messageId, 'failed');
    ctx.events.emit('messageState', messageId, 'failed');
    return { ok: false, error: 'all retry attempts failed' };
  } finally {
    ctx.rt.dm.retryStops.delete(onStop);
    mine.delete(watcher);
    if (mine.size === 0 && watchers.get(messageId) === mine) watchers.delete(messageId);
  }
}

/** Fail the message of every sendDmTextWithRetry call whose signal has
 *  aborted (unless acked, or already failed). The session calls it in stop(),
 *  after aborting the retries' signal. Every call is run even if a
 *  `messageState` listener throws; the first error is rethrown after. */
export function failStoppedDmRetries(ctx: FeatureContext): void {
  let first: { err: unknown } | undefined;
  for (const stop of [...ctx.rt.dm.retryStops]) {
    try {
      stop();
    } catch (err) {
      first ??= { err };
    }
  }
  if (first) throw first.err;
}

/** The error text a retry ended by `signal` resolves with. */
function abortMessage(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason.message : String(reason);
}

/** Settle with `p`'s value (as `{ value }`), or with undefined if `signal`
 *  aborts first, so a stop doesn't leave the retry waiting on a transport
 *  write that never settles. An abandoned `p` runs on and cleans up after
 *  itself when it settles (a failed write still frees its FIFO slot); its
 *  rejection is handled here. */
function unlessAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<{ value: T } | undefined> {
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    p.then(
      (value) => {
        signal?.removeEventListener('abort', onAbort);
        resolve({ value });
      },
      (err: unknown) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
    if (signal?.aborted) resolve(undefined);
    else signal?.addEventListener('abort', onAbort);
  });
}

/** Resolve once no contact refresh is scheduled or in flight for
 *  `publicKeyHex` (see scheduleContactRefresh), after `timeoutMs`, or when
 *  `signal` aborts. A refresh retires its entry before ingesting the record,
 *  so `contactUpserted` for the contact is the signal to look again. */
function awaitContactRefresh(
  ctx: FeatureContext,
  publicKeyHex: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const refreshTimers = ctx.rt.contactsIter.refreshTimers;
  if (!refreshTimers.has(publicKeyHex) || signal?.aborted) return Promise.resolve();
  const key = `c:${publicKeyHex}`;
  return new Promise((resolve) => {
    const onAbort = () => {
      cleanup();
      resolve();
    };
    const handler = (contact: Contact) => {
      if (contact.key !== key || refreshTimers.has(publicKeyHex)) return;
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, timeoutMs);
    const cleanup = () => {
      ctx.events.off('contactUpserted', handler);
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
    };
    ctx.events.on('contactUpserted', handler);
    signal?.addEventListener('abort', onAbort);
  });
}

/** Report a wire-state transition for a queued send. CLI sends go out on
 *  `cliSendState` and never touch the message store — there is no message
 *  record behind a synthetic CLI id, and consumers must be able to tell the
 *  two apart. DMs behave exactly as before.
 *
 *  `reason` is the failure text for a 'failed' transition; it reaches the CLI
 *  send's own `onState` hook (never the event payload, whose shape is public). */
function emitSendState(ctx: FeatureContext, id: string, state: CliSendPhase, reason?: string, error?: Error): void {
  const cli = ctx.rt.dm.cliSends.get(id);
  if (cli) {
    // 'sent' is not terminal — an ACK may still follow. handleSent owns
    // freeing the entry once it knows whether one is coming.
    if (state !== 'sent') ctx.rt.dm.cliSends.delete(id);
    reportCliState(ctx, id, cli, state, reason, error);
    return;
  }
  ctx.state.setMessageState(id, state);
  const watchers = ctx.rt.dm.retryWatchers.get(id);
  if (watchers) for (const watch of [...watchers]) watch(state);
  ctx.events.emit('messageState', id, state);
}

/** Settle a CLI send on its wire phase, then report it on `cliSendState`. The
 *  hook runs first so the command is already settled — its per-repeater slot
 *  free — when a listener reacts to the event, e.g. by retrying. */
function reportCliState(
  ctx: FeatureContext,
  id: string,
  cli: CliSendMeta,
  state: CliSendPhase,
  reason?: string,
  error?: Error,
): void {
  if (state === 'failed' && cli.isAnswered?.()) return;
  cli.onState?.(state, reason, error);
  ctx.events.emit('cliSendState', { id, contactKey: cli.contactKey, state });
}

/** Fail the oldest in-flight send (a RESP_ERR the DM queue owns). Pass the
 *  failure as an Error (the session passes a ProtocolError carrying the
 *  firmware's error byte) so a CLI send can reject with it; a DM only records
 *  the 'failed' state either way. */
export function failOldestDmSend(ctx: FeatureContext, reason: string | Error, onDropped?: () => void): void {
  const error = typeof reason === 'string' ? undefined : reason;
  const text = error ? error.message : (reason as string);
  const slot = takeDmSend(ctx, onDropped);
  if (slot && !errorKeepsQueuesInStep(ctx, slot)) noteSentDisturbance(ctx);
  notifySentQueues(ctx);
  const messageId = slot?.id;
  if (!messageId) return;
  emitSendState(ctx, messageId, 'failed', text, error);
  ctx.log.warn(`send failed id=${messageId}: ${text}`);
}

/** Tear down the DM send/ack state on disconnect so callers don't hang. */
export function resetDmState(ctx: FeatureContext, reason: string): void {
  // Drain a snapshot: a `messageState` / `cliSendState` listener may send
  // again from the 'failed' event below, and a send queued then must not be
  // drained (and failed, and resent) by this same loop forever.
  const slots = ctx.rt.dm.dmSendQueue.splice(0);
  if (slots.length > 0) noteSentDisturbance(ctx);
  for (const slot of slots) {
    clearTimeout(slot.timer);
    if (slot.tombstone) continue;
    emitSendState(ctx, slot.id, 'failed', reason);
    ctx.log.warn(`send failed id=${slot.id}: ${reason}`);
  }
  for (const entry of ctx.rt.dm.pendingDmAcks.values()) clearTimeout(entry.timer);
  ctx.rt.dm.pendingDmAcks.clear();
  // Keep the CLI tags of sends a listener queued above: their replies still
  // need routing to `cliSendState`. Every other tag belonged to the torn-down
  // link.
  const live = new Set(ctx.rt.dm.dmSendQueue.map((slot) => slot.id));
  for (const id of ctx.rt.dm.cliSends.keys()) if (!live.has(id)) ctx.rt.dm.cliSends.delete(id);
}

// ---- Inbound handlers --------------------------------------------------

/** Deterministic id for an inbound DM. When the sender doesn't hear our ACK
 *  its firmware resends the same text with the same sender timestamp; only
 *  the attempt number (and so the packet hash) differs, and the radio hands
 *  us every attempt. Keying on (sender prefix, sender timestamp, txt type,
 *  body) makes those retries collide so they merge into one row, the same
 *  way channel-message ids do. For SIGNED_PLAIN (room server posts) the
 *  outer sender is the room, so the 4-byte author prefix is part of the key
 *  too: two members posting the same text in the same second stay apart. */
export function inboundDmId(parsed: ContactMsgV3): string {
  const bodyHash = createHash('sha1').update(parsed.body).digest('hex').slice(0, 12);
  const prefix = parsed.senderPubKeyPrefixHex.toLowerCase();
  const author = parsed.senderPrefixExtraHex ? `${parsed.senderPrefixExtraHex.toLowerCase()}-` : '';
  return `dm-${prefix}-${parsed.timestampUnix}-${parsed.txtType}-${author}${bodyHash}`;
}

function handleContactMsg(code: number, frame: Buffer, ctx: FeatureContext): void {
  const parsed = code === RESP.CONTACT_MSG_RECV_V3 ? decodeContactMsgV3(frame) : decodeContactMsgV1(frame);
  if (!parsed) return;
  // CLI replies arrive on the same opcode as DMs. Route them to the matching
  // admin awaiter; an unmatched one (late answer to a timed-out or cancelled
  // command, or unsolicited output) surfaces on its own channel. Either way a
  // CLI reply never enters the message store.
  if (parsed.txtType === TXT_TYPE.CLI_DATA) {
    const senderPrefixHex = parsed.senderPubKeyPrefixHex.toLowerCase();
    const taken = ctx.rt.dm.adminHooks.onCliReply?.(senderPrefixHex, parsed.body) ?? false;
    if (taken !== true) {
      const known = ctx.state.getContacts().find((c) => c.publicKeyHex.toLowerCase().startsWith(senderPrefixHex));
      ctx.events.emit('cliUnmatched', {
        contactKey: known?.key,
        senderPrefixHex,
        body: parsed.body,
        receivedAt: Date.now(),
        ...(taken === 'stale' ? { stale: true } : {}),
      });
      ctx.log.debug(`unmatched cli reply from=${senderPrefixHex} body=${JSON.stringify(parsed.body.slice(0, 60))}`);
    }
    // A CLI reply is a TXT_MSG too, so a flooded one was teed into dmObs by
    // its 0x88 receptions. Drop them here so they can't later be misread as
    // the route of a DM from a sender sharing the same first key byte.
    takeDmObservations(parsed, senderPrefixHex, ctx);
    // The radio only tickles PUSH_MSG_WAITING once per queue event; keep
    // pulling until NO_MORE_MESSAGES. Must run on BOTH branches — this return
    // now short-circuits the pump at the end of the function.
    if (drain.isDraining(ctx)) drain.pumpAfterRecv(ctx);
    return;
  }

  // A CLI command from a contact without the remote-CLI permission: companion
  // firmware ≥ v1.18 queues it to the app instead of running it
  // (MyMesh::onCLICommandRecv). It is an attempt to run a command on this
  // radio, not a chat line, so it surfaces on its own event and stays out of
  // the message store, like a CLI reply.
  if (parsed.txtType === TXT_TYPE.CLI_COMMAND) {
    const senderPrefixHex = parsed.senderPubKeyPrefixHex.toLowerCase();
    const known = ctx.state.getContacts().find((c) => c.publicKeyHex.toLowerCase().startsWith(senderPrefixHex));
    ctx.events.emit('cliCommandReceived', {
      contactKey: known?.key,
      senderPrefixHex,
      command: parsed.body,
      ts: parsed.timestampUnix * 1000,
      receivedAt: Date.now(),
    });
    ctx.log.debug(`cli command from=${senderPrefixHex} body=${JSON.stringify(parsed.body.slice(0, 60))}`);
    // Drop its teed flood receptions, as for a CLI reply above.
    takeDmObservations(parsed, senderPrefixHex, ctx);
    if (drain.isDraining(ctx)) drain.pumpAfterRecv(ctx);
    return;
  }

  const prefix = parsed.senderPubKeyPrefixHex;
  let contact = ctx.state.getContacts().find((c) => c.publicKeyHex.toLowerCase().startsWith(prefix.toLowerCase()));

  if (!contact) {
    // Unknown sender — synth a placeholder contact keyed by the 6-byte
    // prefix. A future advert handler will reconcile this when the full
    // pubkey + display name arrive.
    contact = {
      key: `c:${prefix}`,
      publicKeyHex: prefix,
      name: `(${prefix})`,
      kind: 'chat',
    } satisfies Contact;
    upsertContact(ctx, contact);
    ctx.log.debug(`synth contact for unknown sender prefix=${prefix}`);
  }

  const id = inboundDmId(parsed);
  // Always build the incoming meta, even for a retry: it consumes this copy's
  // buffered RX-log receptions so they can't be lent to a later DM.
  const incomingMeta = contactMsgMeta(parsed, code === RESP.CONTACT_MSG_RECV_V3, contact, ctx);
  const existing = ctx.state.getMessage(id);
  const message: Message = {
    id,
    key: contact.key,
    ts: parsed.timestampUnix * 1000,
    fromPublicKeyHex: contact.publicKeyHex,
    body: parsed.body,
    state: 'received',
    meta: existing ? firstReceptionMeta(existing.meta, incomingMeta) : incomingMeta,
  };
  // A retry of a DM we already stored (the sender didn't hear our ACK) lands
  // on the same id; upsertMessage merges it and bumps meta.timesHeard. If the
  // first attempt is still keyed to a placeholder contact (reconciliation
  // normally moves it first — see upsertOnRadioContact), the merge moves the
  // row to this contact's key.
  const previousKey = existing?.key;
  if (ctx.state.upsertMessage(message)) {
    const stored = ctx.state.getMessage(message.id) ?? message;
    ctx.events.emit('messageUpserted', stored);
    if (previousKey !== undefined && previousKey !== contact.key) {
      ctx.events.emit('messages', previousKey, ctx.state.getMessagesForKey(previousKey));
    }
    ctx.events.emit('messages', contact.key, ctx.state.getMessagesForKey(contact.key));
    ctx.log.debug(
      `contact msg from=${prefix} → "${contact.name}" heard=${stored.meta?.timesHeard ?? 1} ` +
        `body=${JSON.stringify(parsed.body.slice(0, 60))}`,
    );
  } else {
    // The consumer removed this id (SessionState.removeMessage): a retry of a
    // deleted DM is dropped, not stored or announced.
    ctx.log.debug(`contact msg ${id} from=${prefix} suppressed`);
  }
  // The radio only tickles PUSH_MSG_WAITING once per queue event; keep
  // pulling until NO_MORE_MESSAGES.
  if (drain.isDraining(ctx)) drain.pumpAfterRecv(ctx);
}

/** Build an inbound DM's meta from the firmware path_len byte. The firmware
 *  writes `isRouteDirect() ? 0xFF : path_len`: 0xFF for a direct-routed
 *  arrival (its path was consumed in transit, so no hop count), otherwise the
 *  packed flood path_len (bits 0..5 hop count, bits 6..7 hashSize-1). For a
 *  flood arrival, the TXT_MSG observations teed from the preceding 0x88
 *  RX-log pushes supply the route(s), the same way channel messages get
 *  theirs — but by best-effort correlation, since a DM can't be decrypted
 *  here to confirm which packet it came from (see `DmObservations`).
 *
 *  `snr` stays the frame's own value when it carries one (V3): that is the
 *  copy the firmware decoded, while the observations may include later
 *  duplicates. Only a V1 frame, which has no SNR, takes it from the RX log. */
function contactMsgMeta(parsed: ContactMsgV3, frameHasSnr: boolean, contact: Contact, ctx: FeatureContext): MessageMeta {
  const routing = routingFromPathLen(parsed.pathLen);
  if (routing.direct) return { snr: parsed.snrDb, ...routing };
  const observations = takeDmObservations(parsed, contact.publicKeyHex, ctx);
  const owner = ctx.state.getOwner();
  const senderName = contact.name === `(${contact.publicKeyHex})` ? null : contact.name;
  const paths: MessagePath[] = observations.map((obs) =>
    buildPath(obs.pathHex, obs.hashSize, obs.finalSnr, senderName, owner?.name),
  );
  const snr = !frameHasSnr && observations.length > 0 ? observations[0].finalSnr : parsed.snrDb;
  return { snr, ...routing, ...(paths.length > 0 ? { paths } : {}) };
}

/** Consume the buffered flood receptions of the TXT_MSG behind `parsed`:
 *  sender = first byte of `senderKeyHex`, recipient = our own first key byte
 *  when known, same hop count and hash size. Direct-routed arrivals (0xFF)
 *  have none. */
function takeDmObservations(parsed: ContactMsgV3, senderKeyHex: string, ctx: FeatureContext): DmObservation[] {
  if (parsed.pathLen === 0xff) return [];
  const srcHash = Number.parseInt(senderKeyHex.slice(0, 2), 16);
  if (Number.isNaN(srcHash)) return [];
  const ownerKey = ctx.state.getOwner()?.publicKeyHex;
  const destHash = ownerKey ? Number.parseInt(ownerKey.slice(0, 2), 16) : Number.NaN;
  return ctx.rt.dmObs.consumeMatching(
    srcHash,
    Number.isNaN(destHash) ? null : destHash,
    parsed.pathLen & 0x3f,
    (parsed.pathLen >> 6) + 1,
  );
}

function handleSent(frame: Buffer, ctx: FeatureContext): void {
  try {
    handleSentFrame(frame, ctx);
  } finally {
    notifySentQueues(ctx);
  }
}

function handleSentFrame(frame: Buffer, ctx: FeatureContext): void {
  const sent = decodeSentAck(frame);
  if (!sent) return;
  // Admin sends and DM sends both answer with RESP_SENT. The firmware replies
  // in command order, so the older queue head owns this one. For an admin send
  // the expected_ack u32 is the `tag` the firmware later echoes back in
  // PUSH_BINARY_RESPONSE.
  const hooks = ctx.rt.dm.adminHooks;
  const adminSeq = hooks.sentHeadSeq?.();
  const dmSeq = dmSendHeadSeq(ctx);
  if (adminSeq !== undefined && (dmSeq === undefined || adminSeq < dmSeq)) {
    hooks.onSent?.(sent);
    return;
  }
  // Nothing waits for it at all: it belongs to a send whose slot is gone
  // (its tombstone expired), so the queues may have been out of step.
  if (ctx.rt.dm.dmSendQueue.length === 0) noteSentDisturbance(ctx);
  const messageId = takeDmSend(ctx)?.id;
  if (!messageId) {
    // RESP_SENT for a non-DM (e.g. channel send echo) — no state machine — or
    // the late reply of a timed-out send, dropped by its tombstone.
    return;
  }
  // Read the CLI tag before emitting: emitSendState may free the entry, and it
  // also fires the send's own onState hook — which is where a fire-and-forget
  // CLI send resolves, the instant the radio confirms it.
  const cli = ctx.rt.dm.cliSends.get(messageId);
  const expectsAck = sent.expectedAckHex !== '00000000';
  // Registered before 'sent' is emitted: a listener that stops the session
  // from that event clears pendingDmAcks, and a mapping added after it would
  // outlive the teardown and credit a late ACK after a restart.
  if (expectsAck) {
    const timer = setTimeout(() => {
      ctx.rt.dm.pendingDmAcks.delete(sent.expectedAckHex);
      // The ack never came — stop tracking the CLI send too, so the tag map
      // can't outlive the ack window.
      ctx.rt.dm.cliSends.delete(messageId);
    }, ACK_RETENTION_MS);
    ctx.rt.dm.pendingDmAcks.set(sent.expectedAckHex, { messageId, timer });
  }
  emitSendState(ctx, messageId, 'sent');
  ctx.log.debug(
    `${cli ? 'cli' : 'dm'} sent id=${messageId} flood=${sent.flood} ack=${sent.expectedAckHex} timeout=${sent.estTimeoutMs}ms`,
  );
  // No ack will follow; 'sent' was this send's final state.
  if (!expectsAck) ctx.rt.dm.cliSends.delete(messageId);
}

function handleSendConfirmed(frame: Buffer, ctx: FeatureContext): void {
  const conf = decodeSendConfirmed(frame);
  if (!conf) return;
  const entry = ctx.rt.dm.pendingDmAcks.get(conf.ackHex);
  if (!entry) return;
  clearTimeout(entry.timer);
  ctx.rt.dm.pendingDmAcks.delete(conf.ackHex);
  emitSendState(ctx, entry.messageId, 'ack');
  ctx.log.debug(`send ack id=${entry.messageId} ack=${conf.ackHex} rtt=${conf.tripTimeMs}ms`);
}

export const directMessagesFeature: Feature = {
  handles: [RESP.CONTACT_MSG_RECV_V3, RESP.CONTACT_MSG_RECV, RESP.SENT, PUSH.SEND_CONFIRMED],
  handle: (code, frame, ctx) => {
    if (code === RESP.SENT) {
      handleSent(frame, ctx);
      return;
    }
    if (code === PUSH.SEND_CONFIRMED) {
      handleSendConfirmed(frame, ctx);
      return;
    }
    handleContactMsg(code, frame, ctx);
  },
};
