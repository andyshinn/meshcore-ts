import { Buffer } from 'node:buffer';
import { contactKindToAdvType } from '../model/contacts';
import { ProtocolError, TelemetryPushAsLoginError } from '../model/errors';
import {
  ADMIN_REPLY_TIMEOUT_MS,
  ADMIN_SENT_TIMEOUT_MS,
  CLI_REPLY_TIMEOUT_MS,
  CLI_STALE_REPLY_GUARD_MS,
  CLI_STALE_REPLY_WINDOW_MS,
  SELF_TELEMETRY_TIMEOUT_MS,
} from '../model/timeouts';
import type { CliSendPhase, Contact, ContactKind } from '../model/types';
import { refusedTextError } from '../protocol/buffer';
import { ANON_REQ_TYPE, ERR_CODE, PUSH, REQ_TYPE, RESP, STATS_TYPE, TXT_TYPE } from '../protocol/codes';
import {
  type AclEntry,
  type AvgMinMaxResult,
  buildGetStats,
  buildLogout,
  buildSendAnonReq,
  buildSendBinaryReq,
  buildSendLogin,
  buildSendSelfTelemetryReq,
  buildSendTracePath,
  buildStatusReqData,
  decodeStatusFields,
  type LocalStats,
  type LoginSuccess,
  type NeighboursPage,
  type OwnerInfo,
  parseAclList,
  parseAnonOwnerInfo,
  parseAvgMinMax,
  parseBinaryResponse,
  parseLocalStats,
  parseLoginFail,
  parseLoginSuccess,
  parseNeighbours,
  parseRawData,
  parseStatusResponse,
  parseTelemetryLpp,
  parseTelemetryResponse,
  parseTraceData,
  type TraceData,
} from '../protocol/repeater';
import type { AdminMode, AdminRole } from './adminSessions';
import { contactRecordFlags, encodeAddUpdateContact, encodeContactRecordRewrite, encodeResetPath } from './contacts';
import type { SentAck } from './directMessages';
import * as directMessages from './directMessages';
import type { Feature, FeatureContext } from './feature';
import {
  errorKeepsQueuesInStep,
  nextReplySeq,
  noteReplyOrphaned,
  noteSentDisturbance,
  notifySentQueues,
  type SentWaiter,
} from './replyOrder';
import {
  hasUnresolvedTelemetryReq,
  routeTelemetryPush,
  telemetryLoginImpostor,
  untilTelemetryReqsResolved,
} from './telemetryPushes';
import { checkTimeoutMs } from './timeoutOption';

/** How a repeater login was actually dispatched, so the UI can label the toast:
 *  `'direct'` (companion-side CMD_SEND_LOGIN), `'path'` (mesh-routed over a known
 *  out-path) or `'flood'` (mesh-routed, no path). */
export type RepeaterReachMode = 'direct' | 'flood' | 'path';

// ---- Admin-coordination state ------------------------------------------

// FIFO of admin sends still awaiting their RESP_SENT: tagged requests (binary /
// anon), plus logins, status requests and traces, which answer with RESP_SENT
// too and must hold a slot or their RESP_SENT would be credited to the next
// send in line. The directMessages feature owns RESP_SENT and hands it here
// when our head is older than its own (see replyOrder.ts). The session hands
// us a RESP_ERR the same way, via failOldestAdminSend.
interface PendingAdminSent extends SentWaiter {
  /** What was sent, for error text ("binary request", "login", ...). */
  label: string;
  /** RESP_SENT arrived for this send. */
  onSent: (sent: SentAck) => void;
  /** RESP_SENT arrived after this send's wait timed out, and its tombstone
   *  dropped it. The request is on the air even so. */
  onLateSent?: (sent: SentAck) => void;
  /** The send failed: ProtocolError on RESP_ERR, a plain Error on the
   *  RESP_SENT timeout or teardown. */
  fail: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  // `tombstone`: the RESP_SENT wait timed out, and the slot holds its place so
  // the late RESP_SENT / RESP_ERR is dropped here instead of being credited to
  // the next send (see retireAdminSent). `replyMaybeTaken`: a tombstone ahead
  // dropped a reply that may have been this send's, so it leaves no tombstone.
}

// How long a send whose RESP_SENT timed out keeps its slot as a tombstone. The
// firmware answers every admin send with RESP_SENT or RESP_ERR, so a missing
// one is usually just late; if it was lost, the tombstone expires after this
// long so later sends get their own. Same scheme as the session's ack FIFO.
const ADMIN_SENT_TOMBSTONE_MS = 5_000;

// Awaiter for an out-of-band CLI reply (RESP_CONTACT_MSG_RECV with txt_type=1)
// from a specific remote pubkey, keyed by 6B sender pubkey prefix hex. The
// directMessages feature owns CONTACT_MSG_RECV; it calls our `onCliReply` hook.
interface PendingCli {
  pubKeyPrefixHex: string;
  resolve: (text: string) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Wall-clock ms at which the command was written. */
  sentAt: number;
  /** While a stale reply is owed (see StaleCliReplies), a reply arriving
   *  sooner than this after `sentAt` is taken to be that stale reply. */
  guardMs: number;
}

// Firmware CLI replies carry no request tag: a reply is matched to whatever
// command is pending for its sender. So a command abandoned before its reply
// arrived (timed out, aborted, superseded) leaves that reply in flight, and
// when it lands it would answer the NEXT command to that repeater. We note the
// debt here, keyed like pendingCli, and use it to tell the late reply from the
// real one (see onCliReply).
interface StaleCliReplies {
  /** Abandoned commands whose reply hasn't been seen yet. */
  owed: number;
  /** Wall-clock ms after which we stop expecting them. */
  expiresAt: number;
}

/** Per-session admin-correlation state (was the module-level adminSentQueue /
 *  pendingCli / pendingLocalStats). Relocated onto ctx.rt.adminCorr. */
export interface AdminCorrRuntime {
  adminSentQueue: PendingAdminSent[];
  /** Cancels the awaiter of the mesh request the radio is currently tracking.
   *  See claimMeshRequestSlot. */
  meshRequestSlot: ((err: Error) => void) | null;
  pendingCli: Map<string, PendingCli>;
  /** Late CLI replies still owed, by 6B sender prefix hex. */
  staleCli: Map<string, StaleCliReplies>;
  /** Cancels each login still waiting out a telemetry request (see
   *  repeaterLogin), so teardown fails it instead of it writing later. */
  waitingLogins: Set<(err: Error) => void>;
  /** The RESP_SENT tag of the newest status request to each contact, by
   *  contact key, while its reply may still arrive by tag. See awaitStatusByTag. */
  statusTags: Map<string, string>;
  pendingLocalStats: {
    /** The `kind` the reply must carry (the subtype asked for). */
    kind: LocalStats['kind'];
    resolve: (v: LocalStats) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null;
}

export function createAdminCorrRuntime(): AdminCorrRuntime {
  return {
    adminSentQueue: [],
    meshRequestSlot: null,
    pendingCli: new Map(),
    staleCli: new Map(),
    statusTags: new Map(),
    waitingLogins: new Set(),
    pendingLocalStats: null,
  };
}

/** Record that an abandoned reply-expecting CLI command's answer may still
 *  arrive from `prefix`. */
function noteStaleCliReplyOwed(ctx: FeatureContext, prefix: string): void {
  const corr = ctx.rt.adminCorr;
  const now = Date.now();
  const live = liveStaleCli(ctx, prefix, now);
  corr.staleCli.set(prefix, { owed: (live?.owed ?? 0) + 1, expiresAt: now + CLI_STALE_REPLY_WINDOW_MS });
}

/** The unexpired stale-reply debt for `prefix`, dropping an expired one. */
function liveStaleCli(ctx: FeatureContext, prefix: string, now: number): StaleCliReplies | undefined {
  const corr = ctx.rt.adminCorr;
  const entry = corr.staleCli.get(prefix);
  if (!entry) return undefined;
  if (now >= entry.expiresAt) {
    corr.staleCli.delete(prefix);
    return undefined;
  }
  return entry;
}

/** Settle one owed stale reply for `prefix`. */
function payStaleCliReply(ctx: FeatureContext, prefix: string, entry: StaleCliReplies): void {
  entry.owed -= 1;
  if (entry.owed <= 0) ctx.rt.adminCorr.staleCli.delete(prefix);
}

/** Register the directMessages admin-intercept hooks against this session's
 *  queues. Called from ProtocolSession.start(). RESP_SENT / CLI replies arrive
 *  on opcodes owned by the directMessages feature; these hooks give the admin
 *  awaiters first crack (returning true when an awaiter consumed the frame). */
export function registerAdminHooks(ctx: FeatureContext): void {
  directMessages.setAdminHooks(ctx, {
    sentHeadSeq: () => adminSentHeadSeq(ctx),
    onSent: (sent) => {
      const head = ctx.rt.adminCorr.adminSentQueue[0];
      if (head?.tombstone && !head.replyMaybeTaken) {
        try {
          head.onLateSent?.(sent);
        } catch (err) {
          ctx.log.warn(`${head.label}: onLateSent callback threw: ${(err as Error).message}`);
        }
      }
      takeAdminSent(ctx)?.onSent(sent);
    },
    onCliReply: (prefix, body) => {
      const pending = ctx.rt.adminCorr.pendingCli.get(prefix);
      const now = Date.now();
      const stale = liveStaleCli(ctx, prefix, now);
      if (stale) {
        // An abandoned command's reply is still owed. With nothing pending,
        // this is it. With a command pending, a reply that beat the firmware's
        // own reply delay can't be that command's answer, so it's the late one
        // too. Either way it goes to cliUnmatched, flagged stale.
        if (!pending || now - pending.sentAt < pending.guardMs) {
          payStaleCliReply(ctx, prefix, stale);
          ctx.log.debug(
            `stale cli reply from=${prefix}${pending ? ` ${now - pending.sentAt}ms after the pending command` : ''}`,
          );
          return 'stale';
        }
        // Past the guard there's no telling the two apart; take it as the
        // answer. The debt stays, so if this was the late reply after all, the
        // real answer that follows still reaches cliUnmatched flagged stale.
      }
      if (!pending) return false;
      clearTimeout(pending.timer);
      ctx.rt.adminCorr.pendingCli.delete(prefix);
      pending.resolve(body);
      return true;
    },
  });
}

/** The radio tracks ONE outstanding mesh request: every login, binary, anon,
 *  status and path-discovery send calls clearPendingReqs() before arming its
 *  own slot. A reply that no longer matches the current slot is not dropped:
 *  the firmware pushes it as an unmatched PUSH_BINARY_RESPONSE carrying the
 *  4-byte tag from the reply ("app needs to match this to RESP_CODE_SENT.tag",
 *  companion MyMesh.cpp onContactResponse). For binary, anon and status
 *  requests that is the tag from their RESP_SENT, so they keep waiting on it
 *  and claim the slot with a no-op `cancel`. A login reply starts with the
 *  repeater's clock, not a tag, and path discovery is matched by key, so once
 *  a newer request is on the air their reply can no longer be matched: they
 *  pass a `cancel` that fails their awaiter, and the previous holder is failed
 *  at once instead of waiting out its full reply timeout. Call this when a
 *  slot-clearing request's RESP_SENT arrives. Trace, DM / CLI and self
 *  telemetry don't touch the slot.
 *
 *  `cancel` must fail only ITS OWN request, and be a no-op once that request
 *  has settled: it can run long after (the next claim may come minutes
 *  later), and a key-based reject (a login's pubkey prefix) would otherwise
 *  hit a newer request to the same node. Call it in the turn the RESP_SENT is
 *  handled, so claims happen in wire order. */
export function claimMeshRequestSlot(ctx: FeatureContext, cancel: (err: Error) => void): void {
  const previous = ctx.rt.adminCorr.meshRequestSlot;
  ctx.rt.adminCorr.meshRequestSlot = cancel;
  previous?.(new Error('superseded: the radio tracks one pending mesh request at a time, and a newer one replaced it'));
}

/** Write-order stamp of the oldest admin send still waiting for RESP_SENT. */
export function adminSentHeadSeq(ctx: FeatureContext): number | undefined {
  return ctx.rt.adminCorr.adminSentQueue[0]?.seq;
}

const ERR_CODE_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(ERR_CODE).map(([name, code]) => [code, name]),
);

/** Describe a firmware error byte for error text, e.g. `NOT_FOUND (0x02)`. */
export function describeErrCode(errorCode: number | undefined): string {
  if (errorCode === undefined) return 'no error code';
  const hex = `0x${errorCode.toString(16).padStart(2, '0')}`;
  const name = ERR_CODE_NAMES[errorCode];
  return name ? `${name} (${hex})` : hex;
}

/** Fail the oldest admin send with the RESP_ERR the session routed to it.
 *  If the head is a tombstone, `onDropped` marks the next waiter (see
 *  takeAdminSent). */
export function failOldestAdminSend(ctx: FeatureContext, errorCode: number | undefined, onDropped?: () => void): void {
  const head = takeAdminSent(ctx, onDropped);
  if (head && !errorKeepsQueuesInStep(ctx, head)) noteSentDisturbance(ctx);
  notifySentQueues(ctx);
  if (!head) return;
  head.fail(new ProtocolError(errorCode, `${head.label} rejected by radio: ${describeErrCode(errorCode)}`));
}

/** Remove the oldest admin slot for the RESP_SENT / RESP_ERR in hand and
 *  return it. A tombstone drops the reply instead (returns undefined); the
 *  next live waiter in write order would have received it otherwise, so that
 *  waiter is marked `replyMaybeTaken`. It may sit on another queue: a DM send
 *  or a path discovery for a RESP_SENT, and also an ack waiter or a lookup
 *  for a RESP_ERR. `onDropped` does that marking for a RESP_ERR, and a
 *  dropped RESP_SENT is reported to ctx.noteReplyDropped. */
function takeAdminSent(ctx: FeatureContext, onDropped?: () => void): PendingAdminSent | undefined {
  const queue = ctx.rt.adminCorr.adminSentQueue;
  const head = queue.shift();
  if (!head) return undefined;
  clearTimeout(head.timer);
  if (!head.tombstone) return head;
  ctx.log.debug(`late RESP_SENT/RESP_ERR dropped: its ${head.label} already timed out`);
  noteSentDisturbance(ctx);
  if (onDropped) onDropped();
  else ctx.noteReplyDropped(RESP.SENT);
  return undefined;
}

/** An admin send's RESP_SENT wait timed out. The firmware answers in order, so
 *  the reply is most likely late rather than lost: leave the slot in place as
 *  a tombstone that drops it, so it can't be credited to the send behind. The
 *  tombstone expires after ADMIN_SENT_TOMBSTONE_MS in case the reply was lost.
 *  A send marked `replyMaybeTaken` is removed outright: its own reply may
 *  already have gone to a tombstone, and a second tombstone would take the
 *  next send's reply too. Either way its reply may still come once the slot
 *  is gone, so it is counted as orphaned (see orphanAdminSent). */
function retireAdminSent(ctx: FeatureContext, entry: PendingAdminSent): void {
  if (entry.replyMaybeTaken) {
    orphanAdminSent(ctx, entry);
    return;
  }
  entry.tombstone = true;
  entry.timer = setTimeout(() => orphanAdminSent(ctx, entry), ADMIN_SENT_TOMBSTONE_MS);
}

/** Drop a slot whose reply may still come, with nothing left to drop it: an
 *  orphaned reply (replyOrder.noteReplyOrphaned). */
function orphanAdminSent(ctx: FeatureContext, entry: PendingAdminSent): void {
  if (!ctx.rt.adminCorr.adminSentQueue.includes(entry)) return;
  unparkAdminSent(ctx, entry);
  noteReplyOrphaned(ctx);
}

/** Queue an admin send's RESP_SENT slot. Call it in the same synchronous turn
 *  as the writeFrame() it stands for, so its write-order stamp is right. If no
 *  RESP_SENT or RESP_ERR arrives within ADMIN_SENT_TIMEOUT_MS, `fail` gets a
 *  plain Error and the slot is retired as a tombstone (see retireAdminSent). */
function parkAdminSent(
  ctx: FeatureContext,
  label: string,
  handlers: { onSent: (sent: SentAck) => void; onLateSent?: (sent: SentAck) => void; fail: (err: Error) => void },
): PendingAdminSent {
  const entry: PendingAdminSent = {
    seq: nextReplySeq(ctx),
    label,
    onSent: handlers.onSent,
    onLateSent: handlers.onLateSent,
    fail: handlers.fail,
    timer: setTimeout(() => {
      noteSentDisturbance(ctx);
      retireAdminSent(ctx, entry);
      handlers.fail(new Error(`admin RESP_SENT timed out after ${ADMIN_SENT_TIMEOUT_MS}ms`));
    }, ADMIN_SENT_TIMEOUT_MS),
  };
  ctx.rt.adminCorr.adminSentQueue.push(entry);
  return entry;
}

/** Drop a parked slot (or its tombstone) without a reply: its write failed,
 *  its tombstone expired, or it timed out marked `replyMaybeTaken`. The
 *  queue's count no longer matches the replies owed, so it is a disturbance
 *  (see ReplyOrderRuntime.sentDisturbances). */
function unparkAdminSent(ctx: FeatureContext, entry: PendingAdminSent): void {
  const queue = ctx.rt.adminCorr.adminSentQueue;
  const i = queue.indexOf(entry);
  if (i !== -1) {
    queue.splice(i, 1);
    noteSentDisturbance(ctx);
  }
  clearTimeout(entry.timer);
}

/** Fail every in-flight admin awaiter + drop login sessions (on disconnect/stop). */
export function resetAdmin(ctx: FeatureContext, reason: string): void {
  const corr = ctx.rt.adminCorr;
  if (corr.adminSentQueue.length > 0) noteSentDisturbance(ctx);
  while (corr.adminSentQueue.length > 0) {
    const entry = corr.adminSentQueue.shift();
    if (entry) {
      clearTimeout(entry.timer);
      entry.fail(new Error(reason));
    }
  }
  for (const entry of corr.pendingCli.values()) {
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
  }
  corr.pendingCli.clear();
  corr.staleCli.clear();
  corr.statusTags.clear();
  corr.meshRequestSlot = null;
  for (const cancel of [...corr.waitingLogins]) cancel(new Error(reason));
  corr.waitingLogins.clear();
  if (corr.pendingLocalStats) {
    clearTimeout(corr.pendingLocalStats.timer);
    corr.pendingLocalStats.reject(new Error(reason));
    corr.pendingLocalStats = null;
  }
  ctx.admin.reset(reason);
}

// ---- Private helpers ---------------------------------------------------

export function lookupRepeaterContact(
  ctx: FeatureContext,
  contactKey: string,
): { ok: true; publicKeyHex: string; kind: ContactKind } | { ok: false; error: string } {
  const contact = ctx.state.getContact(contactKey);
  if (!contact) return { ok: false, error: `unknown contact ${contactKey}` };
  if (!contact.publicKeyHex || contact.publicKeyHex.length < 64) {
    return { ok: false, error: `contact ${contactKey} has no full 32B public key` };
  }
  return { ok: true, publicKeyHex: contact.publicKeyHex, kind: contact.kind };
}

/** What the radio reported when it put a request on the air (RESP_SENT). */
export interface RequestSentInfo {
  /** True when the radio flooded the request (no known path to the contact). */
  flood: boolean;
  /** The radio's estimate, in ms, of how long the reply may take. */
  estTimeoutMs: number;
}

/** Options for {@link sendBinaryReq}. */
export interface BinaryRequestOptions {
  /** How long to wait for the reply once the radio has sent the request: a
   *  number from 0 to 2147483647 (the longest a timer can hold), else
   *  RangeError before anything is sent. Default
   *  {@link ADMIN_REPLY_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Abort the wait. The promise rejects with `signal.reason` (an `AbortError`
   *  DOMException for a plain `controller.abort()`) and the reply tag is
   *  released, so a late reply is dropped. The request may already be on the
   *  air: aborting does not recall it. */
  signal?: AbortSignal;
  /** Fires once, when RESP_SENT arrives for this request. */
  onSent?: (info: RequestSentInfo) => void;
}

/** {@link BinaryRequestOptions} plus internal hooks for feature modules. */
export interface InternalBinaryRequestOptions extends BinaryRequestOptions {
  /** Fires with the request tag (wire byte order hex) in the RESP_SENT
   *  turn, before the node's reply can arrive. Unlike `onSent` it also fires
   *  when the wait was aborted before RESP_SENT, or when RESP_SENT came after
   *  the wait for it timed out: the request is on the air all the same, and
   *  the node's reply will carry this tag. `certain` is false when the
   *  RESP_SENT may not be this request's: it came after its wait timed out,
   *  or a tombstone ahead may have dropped this request's own (see
   *  markNextReplyMaybeTaken), so it may belong to another send. */
  onTag?: (tagHex: string, certain: boolean) => void;
}

/** Write a pre-built request frame, park an admin RESP_SENT slot for it, then
 *  resolve the PUSH_BINARY_RESPONSE body carrying the tag the RESP_SENT
 *  echoed. Shared by CMD_SEND_BINARY_REQ (sendBinaryReq) and CMD_SEND_ANON_REQ
 *  (sendAnonReq), which correlate their reply the same way. Rejects with
 *  ProtocolError when the radio answers RESP_ERR instead of RESP_SENT
 *  (NOT_FOUND: no such contact; TABLE_FULL: the send failed).
 *
 *  `opts.onSent` fires synchronously when RESP_SENT arrives. sendAnonReq uses
 *  it to restore a flood contact's path the instant the packet is on its way
 *  (mirrors meshcore_py's reset-after-send).
 *
 *  The tag awaiter is registered synchronously inside the RESP_SENT handler so
 *  that a PUSH_BINARY_RESPONSE arriving in the same synchronous turn as
 *  RESP_SENT (as happens in tests and under tight firmware timing) does not
 *  race past the registration.
 *
 *  An abort before RESP_SENT leaves the slot parked but inert: the radio's
 *  RESP_SENT (or RESP_ERR) for this frame is still coming and must be consumed
 *  here, or it would be credited to the next send in line. `opts.onTag` still
 *  fires for it, so a caller can tell the request's reply apart when it
 *  lands (see telemetryLoginImpostor). */
function sendTaggedReq(
  ctx: FeatureContext,
  frame: Buffer,
  label: string,
  opts: {
    timeoutMs?: number;
    signal?: AbortSignal;
    onSent?: (sent: SentAck) => void;
    onTag?: (tagHex: string, certain: boolean) => void;
  } = {},
): Promise<Buffer> {
  const { signal } = opts;
  if (signal?.aborted) return Promise.reject(signal.reason);
  const timeoutMs = opts.timeoutMs ?? ADMIN_REPLY_TIMEOUT_MS;
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let tagHex: string | undefined;
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      finish();
    };
    const onAbort = (): void => {
      if (settled) return;
      settle(() => reject(signal?.reason));
      // Release the tag so a late PUSH_BINARY_RESPONSE finds no awaiter.
      if (tagHex !== undefined) ctx.admin.rejectTag(tagHex, new Error(`${label} aborted`));
    };
    const entry = parkAdminSent(ctx, label, {
      onSent: (sent) => {
        const tag = sent.expectedAckHex;
        // The radio now tracks this request, aborted or not, so it supersedes
        // the previous holder either way. This request's own reply stays
        // matchable by tag when a newer request replaces it (the radio pushes
        // it unmatched, with the tag), so it keeps waiting for the rest of its
        // timeout instead of being cancelled.
        claimMeshRequestSlot(ctx, () => {});
        try {
          opts.onTag?.(tag, !entry.replyMaybeTaken);
        } catch (err) {
          ctx.log.warn(`${label}: onTag callback threw: ${(err as Error).message}`);
        }
        // Aborted before the radio answered: the RESP_SENT is consumed and dropped.
        if (settled) return;
        tagHex = tag;
        ctx.admin.awaitTag<Buffer>(tag, timeoutMs).then(
          (body) => settle(() => resolve(body)),
          (err: Error) => settle(() => reject(err)),
        );
        try {
          opts.onSent?.(sent);
        } catch (err) {
          ctx.log.warn(`${label}: onSent callback threw: ${(err as Error).message}`);
        }
      },
      // RESP_SENT came after its own timeout: the request is on the air, so
      // the caller still learns its tag. The slot is not claimed: the
      // tombstone drops this RESP_SENT as it always has.
      onLateSent: (sent) => opts.onTag?.(sent.expectedAckHex, false),
      fail: (err) => settle(() => reject(err)),
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    ctx.writeFrame(frame).catch((err) => {
      unparkAdminSent(ctx, entry);
      settle(() => reject(err));
    });
  });
}

/** Generic mesh request (ACL / neighbours / avg-min-max / telemetry, or any
 *  custom REQ_TYPE). Issues CMD_SEND_BINARY_REQ, parks an awaiter for the
 *  matching PUSH_BINARY_RESPONSE tag, and returns the response body (which the
 *  caller decodes per req_type). `reqData` is `[REQ_TYPE byte, ...params]`.
 *  Rejects with ProtocolError when the radio refuses the request (RESP_ERR),
 *  and with RangeError, before anything is sent, for a bad `opts.timeoutMs`.
 *
 *  NOTE: this is the LOGIN/ACL-gated request family. Public repeaters answer
 *  OWNER / REGIONS / CLOCK only over the anon family — see sendAnonReq. */
export function sendBinaryReq(
  ctx: FeatureContext,
  contactKey: string,
  reqData: Buffer,
  opts: InternalBinaryRequestOptions = {},
): Promise<Buffer> {
  // Read once: what is validated here is what the wait uses.
  const { timeoutMs, signal, onSent, onTag } = opts;
  try {
    checkTimeoutMs('timeoutMs', timeoutMs);
  } catch (err) {
    return Promise.reject(err);
  }
  const contact = lookupRepeaterContact(ctx, contactKey);
  if (!contact.ok) return Promise.reject(new Error(contact.error));
  let frame: Buffer;
  try {
    frame = buildSendBinaryReq(contact.publicKeyHex, reqData);
  } catch (err) {
    return Promise.reject(err);
  }
  return sendTaggedReq(ctx, frame, 'binary request', {
    timeoutMs,
    signal,
    onTag,
    onSent: onSent ? (sent) => onSent({ flood: sent.flood, estTimeoutMs: sent.estTimeoutMs }) : undefined,
  });
}

/** Build the reverse reply-path an anon request must carry so the repeater can
 *  answer it DIRECT (anon OWNER/REGIONS/CLOCK are direct-only). The bytes are
 *  `[out_path_len][reversed out_path]` where `out_path_len` is the packed
 *  MeshCore path byte `((hashSize-1)<<6)|hopCount` — exactly what the repeater
 *  reads back (firmware handleAnon*Req: `*data & 63` hops, `(*data>>6)+1` size).
 *
 *  A flood contact (no out_path) yields the zero-hop reply `[0x00]`; the caller
 *  then temporarily gives the radio a zero-hop path so the send goes direct.
 *
 *  The route is reversed by HOP (hop order flipped, each hop's bytes kept in
 *  order), which is correct for every hash size and reduces to a plain byte
 *  reversal for the common 1-byte mode. (meshcore_py byte-reverses the whole
 *  path, which is only right for 1-byte hashes.) */
export function buildAnonReplyPath(contact: Pick<Contact, 'outPathHex' | 'outPathHashSize'>): {
  replyPath: Buffer;
  isFlood: boolean;
} {
  const pathHex = contact.outPathHex ?? '';
  if (pathHex.length === 0) {
    return { replyPath: Buffer.from([0x00]), isFlood: true };
  }
  const pathBytes = Buffer.from(pathHex, 'hex');
  const hashSize = contact.outPathHashSize ?? 1;
  const hopCount = Math.floor(pathBytes.length / hashSize);
  const reversed = Buffer.alloc(hopCount * hashSize);
  for (let h = 0; h < hopCount; h += 1) {
    const src = (hopCount - 1 - h) * hashSize;
    pathBytes.copy(reversed, h * hashSize, src, src + hashSize);
  }
  const packed = (((hashSize - 1) & 0x03) << 6) | (hopCount & 0x3f);
  return { replyPath: Buffer.concat([Buffer.from([packed]), reversed]), isFlood: false };
}

/** Public anon request (CMD_SEND_ANON_REQ, 0x39). Unlike sendBinaryReq this is
 *  NOT login-gated — it's how a client reads OWNER (0x02) / REGIONS (0x01) /
 *  CLOCK (0x03) from a repeater that serves them publicly. The repeater answers
 *  these only over a DIRECT route, so the app payload carries a reverse
 *  reply-path and, when the contact is flood-only, we temporarily install a
 *  zero-hop path on the radio so the request is sent direct, restoring flood
 *  afterwards (mirrors meshcore_py send_anon_req). Resolves the tagged
 *  PUSH_BINARY_RESPONSE body. */
export async function sendAnonReq(
  ctx: FeatureContext,
  contactKey: string,
  anonType: number,
  timeoutMs: number = ADMIN_REPLY_TIMEOUT_MS,
): Promise<Buffer> {
  const contact = ctx.state.getContact(contactKey);
  if (!contact) throw new Error(`unknown contact ${contactKey}`);
  if (!contact.publicKeyHex || contact.publicKeyHex.length < 64) {
    throw new Error(`contact ${contactKey} has no full 32B public key`);
  }
  const { replyPath } = buildAnonReplyPath(contact);
  const data = Buffer.concat([Buffer.from([anonType & 0xff]), replyPath]);
  const frame = buildSendAnonReq(contact.publicKeyHex, data);
  // Flood means out_path_len 0xFF. An empty path alone is not flood: a direct
  // neighbour holds a zero-hop route (out_path_len 0), which already sends
  // direct and must not be "restored" to flood afterwards.
  const row = ctx.state.discovered.get(contact.publicKeyHex);
  const isFlood = row ? row.out_path_len === 0xff : contact.hops === undefined && !contact.outPathHex;

  // Restore a flood contact's path exactly once (on RESP_SENT, or as a
  // finally-net if the send never confirms) so no zero-hop path leaks.
  // `shimSent` keeps a shim that never reached the radio from triggering one.
  let shimSent = false;
  let restored = false;
  const restoreFlood = async (): Promise<void> => {
    if (!shimSent || restored) return;
    restored = true;
    try {
      // Await the RESP_OK so it can't resolve some other writer's ack.
      await ctx.request(encodeResetPath(contact.publicKeyHex));
    } catch (err) {
      ctx.log.warn(`anon req: path reset failed for ${contactKey}: ${(err as Error).message}`);
    }
  };

  try {
    if (isFlood) {
      // Temporarily give the radio a zero-hop (empty) path so BaseChatMesh
      // sends this ANON_REQ DIRECT (out_path_len != OUT_PATH_UNKNOWN) — a
      // flooded anon OWNER/REGIONS/CLOCK is answered only with a path-return,
      // never the data. CMD_ADD_UPDATE_CONTACT replaces the whole record, so
      // every other field — flags (favourite + telemetry permissions), name,
      // last advert time, position — is carried through unchanged; a host-clock
      // last_advert_timestamp would make the radio drop the node's next adverts
      // as replays. Awaiting the RESP_OK keeps it from settling another
      // writer's ack. The contact lock, with the row read inside it, keeps an
      // overlapping flags write (a remote CLI revoke, say) from being undone.
      await ctx.withContactRecordLock(contact.publicKeyHex, async () => {
        const current = ctx.state.discovered.get(contact.publicKeyHex);
        shimSent = true;
        await ctx.request(
          current
            ? encodeContactRecordRewrite(current, { outPathHex: '' })
            : encodeAddUpdateContact({
                publicKeyHex: contact.publicKeyHex,
                advType: contactKindToAdvType(contact.kind),
                flags: contactRecordFlags(ctx, contact),
                outPathHex: '',
                name: contact.name,
                timestampUnix: 0,
              }),
        );
      });
    }
    return await sendTaggedReq(ctx, frame, 'anon request', {
      timeoutMs,
      onSent: () => {
        void restoreFlood();
      },
    });
  } finally {
    await restoreFlood();
  }
}

// ---- Public methods ----------------------------------------------------

/** Request a status snapshot from a repeater/room/contact. Returns ok on
 *  transport-level write; the actual `RepeaterStatusSnapshot` arrives later
 *  as emit.repeaterStatus().
 *
 *  Sent as CMD_SEND_BINARY_REQ carrying REQ_TYPE_GET_STATUS
 *  (buildStatusReqData), not CMD_SEND_STATUS_REQ: the request on the air is
 *  the same, but the companion then matches the reply by its tag
 *  (`pending_req`) instead of by the node's 4-byte key prefix
 *  (`pending_status`, companion MyMesh.cpp onContactResponse). Under the key
 *  match, whatever the node sent next took the status reply's place with its
 *  first 4 bytes stripped: a telemetry push from a subscribed node (#124), or
 *  a late reply to an earlier request (every request clears the radio's
 *  pending ones). Matched by tag, those come over as unmatched
 *  PUSH_BINARY_RESPONSEs carrying their own tags, so a push still routes by
 *  its push tag and an earlier request's reply still reaches its waiter. The
 *  status reply comes as PUSH_BINARY_RESPONSE under this request's tag
 *  (see awaitStatusByTag). */
export async function sendStatusReq(ctx: FeatureContext, contactKey: string): Promise<{ ok: boolean; error?: string }> {
  const contact = ctx.state.getContact(contactKey);
  if (!contact) return { ok: false, error: `unknown contact ${contactKey}` };
  if (!contact.publicKeyHex || contact.publicKeyHex.length < 64) {
    return { ok: false, error: `contact ${contactKey} has no full 32B public key` };
  }
  // The radio answers with RESP_SENT (or RESP_ERR), which must not be credited
  // to another send; the snapshot itself arrives later, under RESP_SENT's tag.
  const slot = parkAdminSent(ctx, 'status request', {
    // Nothing waits on a status reply here (it surfaces as an event), but the
    // request still takes the radio's one mesh-request slot.
    onSent: (sent) => {
      claimMeshRequestSlot(ctx, () => {});
      awaitStatusByTag(ctx, contactKey, contact.kind, sent.expectedAckHex, sent.estTimeoutMs);
    },
    fail: (err) => {
      if (err instanceof ProtocolError) ctx.log.warn(`status req for ${contactKey}: ${err.message}`);
    },
  });
  try {
    await ctx.writeFrame(buildSendBinaryReq(contact.publicKeyHex, buildStatusReqData()));
    return { ok: true };
  } catch (err) {
    unparkAdminSent(ctx, slot);
    return { ok: false, error: (err as Error).message };
  }
}

/** Wait for a status request's reply under the tag from its RESP_SENT. The
 *  companion hands it over as PUSH_BINARY_RESPONSE with that tag: matched
 *  while the request is the radio's pending one, unmatched once a newer mesh
 *  request has replaced it (companion MyMesh.cpp onContactResponse). Only the
 *  newest status request to a contact waits: an older one's reply would
 *  report a stale snapshot. It waits ADMIN_REPLY_TIMEOUT_MS, or the radio's
 *  own estimate from RESP_SENT when that is longer (a slow multi-hop route). */
function awaitStatusByTag(
  ctx: FeatureContext,
  contactKey: string,
  kind: ContactKind,
  tagHex: string,
  estTimeoutMs = 0,
): void {
  const tags = ctx.rt.adminCorr.statusTags;
  const previous = tags.get(contactKey);
  if (previous !== undefined) ctx.admin.rejectTag(previous, new Error('superseded by a newer status request'));
  tags.set(contactKey, tagHex);
  const release = (): void => {
    if (tags.get(contactKey) === tagHex) tags.delete(contactKey);
  };
  ctx.admin
    .awaitTag<Buffer>(tagHex, Math.max(ADMIN_REPLY_TIMEOUT_MS, estTimeoutMs))
    .then((payload) => {
      release();
      ctx.log.debug(`status response for ${contactKey} matched by tag ${tagHex}`);
      ctx.events.emit('repeaterStatus', {
        contactKey,
        receivedAt: Date.now(),
        payloadHex: payload.toString('hex'),
        // The kind now, in case a contact refresh corrected it since the send.
        fields: decodeStatusFields(payload, ctx.state.getContact(contactKey)?.kind ?? kind),
      });
    }, release)
    .catch((err) => ctx.log.debug(`status response for ${contactKey}: ${(err as Error).message}`));
}

/** Request a CayenneLPP telemetry blob from a contact. Returns `ok` once the
 *  request is accepted (contact validated + request fired); the decoded
 *  telemetry arrives asynchronously via the `repeaterTelemetry` event.
 *
 *  Uses CMD_SEND_BINARY_REQ(TELEMETRY=0x03) — the firmware deprecated the old
 *  CMD_SEND_TELEMETRY_REQ in its favour. The reply is now a tag-matched
 *  PUSH_BINARY_RESPONSE (raw LPP) instead of the standalone
 *  PUSH_TELEMETRY_RESPONSE, so we correlate it here and re-emit the SAME
 *  `repeaterTelemetry` snapshot shape consumers already handle. */
export async function sendTelemetryReq(ctx: FeatureContext, contactKey: string): Promise<{ ok: boolean; error?: string }> {
  const contact = ctx.state.getContact(contactKey);
  if (!contact) return { ok: false, error: `unknown contact ${contactKey}` };
  if (!contact.publicKeyHex || contact.publicKeyHex.length < 64) {
    return { ok: false, error: `contact ${contactKey} has no full 32B public key` };
  }
  sendBinaryReq(ctx, contactKey, Buffer.from([REQ_TYPE.GET_TELEMETRY_DATA]))
    .then((lpp) => emitTelemetryFromBinary(ctx, contactKey, lpp))
    .catch((err) => ctx.log.debug(`telemetry req for ${contactKey} failed: ${(err as Error).message}`));
  return { ok: true };
}

/** Read the connected radio's own telemetry: CMD_SEND_TELEMETRY_REQ with no
 *  pubkey. The radio samples battery, MCU temperature and its sensors and
 *  answers at once with PUSH_TELEMETRY_RESPONSE carrying its own pubkey
 *  prefix; nothing goes on the air and no RESP_SENT is sent. Resolves the raw
 *  CayenneLPP bytes, unpadded, exactly as the radio sent them. Does NOT emit
 *  `repeaterTelemetry`.
 *
 *  Rejects with ProtocolError on RESP_ERR. Firmware without the self branch
 *  answers ERR_CODE_UNSUPPORTED_CMD; that rejection's message says
 *  "unsupported". Rejects with RangeError, before anything is sent, unless
 *  `timeoutMs` is a number from 0 to 2147483647. */
export async function requestSelfTelemetry(
  ctx: FeatureContext,
  timeoutMs: number = SELF_TELEMETRY_TIMEOUT_MS,
): Promise<Buffer> {
  checkTimeoutMs('timeoutMs', timeoutMs);
  const owner = ctx.state.getOwner();
  if (!owner) throw new Error('self telemetry: radio identity not known yet (no SELF_INFO)');
  const prefix = owner.publicKeyHex.slice(0, 12).toLowerCase();
  let frame: Buffer;
  try {
    frame = await ctx.requestOrError(buildSendSelfTelemetryReq(), PUSH.TELEMETRY_RESPONSE, {
      timeoutMs,
      match: (f) => telemetrySenderPrefix(f) === prefix,
    });
  } catch (err) {
    if (!(err instanceof ProtocolError)) throw err;
    throw new ProtocolError(
      err.errorCode,
      err.errorCode === ERR_CODE.UNSUPPORTED_CMD
        ? `self telemetry unsupported by this firmware: ${describeErrCode(err.errorCode)}`
        : `self telemetry rejected by radio: ${describeErrCode(err.errorCode)}`,
    );
  }
  return Buffer.from(frame.subarray(8));
}

/** The 6-byte sender prefix (lowercase hex) of a PUSH_TELEMETRY_RESPONSE
 *  `[0x8b][0x00][6B prefix][LPP]`, or undefined when the frame is too short. */
function telemetrySenderPrefix(frame: Buffer): string | undefined {
  return frame.length >= 8 ? frame.subarray(2, 8).toString('hex') : undefined;
}

/** Decode a tag-matched telemetry LPP payload and emit `repeaterTelemetry` with
 *  the same snapshot shape as the PUSH_TELEMETRY_RESPONSE path. */
function emitTelemetryFromBinary(ctx: FeatureContext, contactKey: string, lpp: Buffer): void {
  const fields = parseTelemetryLpp(lpp);
  ctx.events.emit('repeaterTelemetry', {
    contactKey,
    receivedAt: Date.now(),
    payloadHex: lpp.toString('hex'),
    fields,
  });
  ctx.log.debug(`telemetry (binary) from "${contactKey}" payload=${lpp.length}B fields=${fields.length}`);
}

/** Login to a repeater. Always dispatched via CMD_SEND_LOGIN (0x1a): the radio
 *  routes it for us — DIRECT when the contact has a known route (including a
 *  known 0-hop route to a direct neighbour), FLOOD only when the `out_path` is
 *  unknown (out_path_len 0xFF) — so the one opcode covers Direct / Flood /
 *  N-hop. An empty `password` is a GUEST login (the flooded reply installs the
 *  out_path and adds us to the repeater's ACL). Success arrives later as
 *  PUSH_LOGIN_SUCCESS keyed on the recipient's pubkey prefix; failure as
 *  PUSH_LOGIN_FAIL.
 *
 *  `mode`/`effective` are UI labels derived from the contact's current path
 *  state (Direct / Flood / N-hop), not a second dispatch decision.
 *
 *  While a telemetry SUBSCRIBE / UNSUBSCRIBE to the contact has a request tag
 *  the session can't be sure of (its RESP_SENT is still due, came late, or
 *  may have been credited to another send), the login waits before it is
 *  sent, for at most ADMIN_REPLY_TIMEOUT_MS: the companion would deliver
 *  that request's reply as the login's, and an unknown tag can't be told
 *  apart from the node's clock (see telemetryPushes, untilTelemetryReqsResolved).
 *  A disconnect or stop meanwhile rejects the login with its reason, unsent. */
export async function repeaterLogin(
  ctx: FeatureContext,
  contactKey: string,
  password: string,
): Promise<LoginSuccess & { mode: AdminMode; effective: RepeaterReachMode }> {
  const lookup = lookupRepeaterContact(ctx, contactKey);
  if (!lookup.ok) throw new Error(lookup.error);
  const contact = ctx.state.getContact(contactKey);
  const preferDirect = contact?.preferDirect === true;
  const mode: AdminMode = preferDirect ? 'local' : 'remote';
  // `contact.hops` is hopsFromOutPathLen(out_path_len): undefined for flood
  // (out_path_len 0xFF, meshcore_py's -1), 0 for a direct neighbour, >=1 for a
  // routed path. A known 0-hop route is DIRECT, not flood — flood is only the
  // unknown path.
  const effective: RepeaterReachMode = preferDirect
    ? 'direct'
    : contact?.hops === undefined
      ? 'flood' // out_path_len 0xFF == py's -1
      : contact.hops === 0
        ? 'direct' // known 0-hop route = direct
        : 'path';

  // Checked in the turn the login is written: a login with nothing to wait
  // for goes out in the caller's turn, as before, and one that waited can't
  // miss a request started while it was resuming.
  if (hasUnresolvedTelemetryReq(ctx, contactKey)) {
    ctx.log.debug(`login to ${contactKey} waits for a telemetry request whose tag is not yet certain`);
    const corr = ctx.rt.adminCorr;
    const giveUpAt = Date.now() + ADMIN_REPLY_TIMEOUT_MS;
    let cancelled: Error | undefined;
    // Teardown aborts the wait, clearing its timer and listener at once.
    const abort = new AbortController();
    const cancel = (err: Error): void => {
      cancelled = err;
      abort.abort();
    };
    corr.waitingLogins.add(cancel);
    try {
      while (cancelled === undefined && Date.now() < giveUpAt && hasUnresolvedTelemetryReq(ctx, contactKey)) {
        await untilTelemetryReqsResolved(ctx, contactKey, giveUpAt, abort.signal);
      }
    } finally {
      corr.waitingLogins.delete(cancel);
    }
    if (cancelled !== undefined) throw cancelled;
  }
  const prefix = lookup.publicKeyHex.slice(0, 12);
  // `rejectMine` fails only this login's awaiter: a rejection keyed by prefix
  // alone would hit a newer login to the same repeater.
  const { promise: wait, reject: rejectMine } = ctx.admin.awaitLoginHandle<LoginSuccess>(prefix, ADMIN_REPLY_TIMEOUT_MS);
  // A RESP_ERR can reject `wait` while the write below is still pending, before
  // anything awaits it; mark it handled so that isn't an unhandled rejection.
  // The `await wait` further down still sees the rejection.
  wait.catch(() => {});
  const frame = buildSendLogin(lookup.publicKeyHex, password);
  // CMD_SEND_LOGIN answers with RESP_SENT, or RESP_ERR when the radio can't
  // send it (NOT_FOUND / TABLE_FULL). Hold a slot so that reply isn't credited
  // to another send, and so a RESP_ERR fails the login now instead of after the
  // 20s reply timeout.
  const slot = parkAdminSent(ctx, 'login', {
    onSent: () => claimMeshRequestSlot(ctx, (err) => rejectMine(err)),
    fail: (err) => {
      if (err instanceof ProtocolError) rejectMine(err);
    },
  });
  try {
    await ctx.writeFrame(frame);
  } catch (err) {
    unparkAdminSent(ctx, slot);
    rejectMine(err as Error);
    throw err;
  }
  const result = await wait;
  const role: AdminRole = result.role;
  ctx.admin.setSession({
    contactKey,
    publicKeyHex: lookup.publicKeyHex,
    mode,
    role,
    permissionsBits: result.permissions,
    aclPermissionsBits: result.aclPermissions,
    firmwareVerLevel: result.firmwareVerLevel,
    loggedInAt: Date.now(),
  });
  return { ...result, mode, effective };
}

export async function repeaterLogout(ctx: FeatureContext, contactKey: string): Promise<void> {
  const contact = lookupRepeaterContact(ctx, contactKey);
  if (!contact.ok) throw new Error(contact.error);
  // CMD_LOGOUT answers RESP_OK; the sink consumes it.
  await ctx.writeAckSink(buildLogout(contact.publicKeyHex));
  ctx.admin.clearSession(contactKey);
}

/** Request the ACL list. Admin-only (firmware returns nothing if guest). */
export async function repeaterRequestAcl(ctx: FeatureContext, contactKey: string): Promise<AclEntry[]> {
  const reqData = Buffer.from([REQ_TYPE.GET_ACCESS_LIST, 0, 0]);
  const payload = await sendBinaryReq(ctx, contactKey, reqData);
  return parseAclList(payload);
}

export async function repeaterRequestNeighbours(
  ctx: FeatureContext,
  contactKey: string,
  opts: {
    count?: number;
    offset?: number;
    orderBy?: number;
    prefixLen?: number;
  } = {},
): Promise<NeighboursPage> {
  const count = opts.count ?? 16;
  const offset = opts.offset ?? 0;
  const orderBy = opts.orderBy ?? 0;
  const prefixLen = opts.prefixLen ?? 6;
  const reqData = Buffer.alloc(11);
  reqData[0] = REQ_TYPE.GET_NEIGHBOURS;
  reqData[1] = 0; // request version
  reqData[2] = count & 0xff;
  reqData.writeUInt16LE(offset & 0xffff, 3);
  reqData[5] = orderBy & 0xff;
  reqData[6] = prefixLen & 0xff;
  // bytes 7..10: random blob to keep packet hash unique (firmware ignores it)
  for (let i = 7; i < 11; i += 1) reqData[i] = Math.floor(Math.random() * 256);
  const payload = await sendBinaryReq(ctx, contactKey, reqData);
  const parsed = parseNeighbours(payload, prefixLen);
  if (!parsed) throw new Error('failed to parse neighbours response');
  return parsed;
}

/** Fetch a repeater's owner info. Uses the PUBLIC anon OWNER request (0x02), not
 *  the login-gated REQ_TYPE_GET_OWNER_INFO — so it works against a repeater that
 *  serves us without a login. The anon response is `name\nowner` (no firmware
 *  version), mapped into the existing OwnerInfo shape with an empty
 *  `firmwareVersion`. Returns null if the response can't be parsed. */
export async function repeaterRequestOwnerInfo(ctx: FeatureContext, contactKey: string): Promise<OwnerInfo | null> {
  const payload = await sendAnonReq(ctx, contactKey, ANON_REQ_TYPE.OWNER);
  return parseAnonOwnerInfo(payload);
}

/** Public anon REGIONS request (0x01). Resolves the repeater's region-name
 *  listing (the leading `now` clock + null padding are stripped). */
export async function requestRegions(ctx: FeatureContext, contactKey: string): Promise<string> {
  const payload = await sendAnonReq(ctx, contactKey, ANON_REQ_TYPE.REGIONS);
  const text = payload.subarray(4).toString('utf8');
  const nul = text.indexOf('\0');
  return nul === -1 ? text : text.slice(0, nul);
}

/** Public anon CLOCK/BASIC request (0x03). Resolves the repeater's RTC clock in
 *  unix seconds — the `now` field every anon response is prefixed with. */
export async function requestClock(ctx: FeatureContext, contactKey: string): Promise<number> {
  const payload = await sendAnonReq(ctx, contactKey, ANON_REQ_TYPE.BASIC);
  if (payload.length < 4) throw new Error('clock response too short');
  return payload.readUInt32LE(0);
}

/** Request a min/max/avg series window from a sensor (REQ_TYPE_GET_AVG_MIN_MAX).
 *  `startSecsAgo`/`endSecsAgo` are the window bounds relative to the repeater's
 *  clock (end is usually 0 = now). Requires read-only ACL perms on the device. */
export async function repeaterRequestAvgMinMax(
  ctx: FeatureContext,
  contactKey: string,
  opts: { startSecsAgo: number; endSecsAgo: number },
): Promise<AvgMinMaxResult> {
  const reqData = Buffer.alloc(11);
  reqData[0] = REQ_TYPE.GET_AVG_MIN_MAX;
  reqData.writeUInt32LE(opts.startSecsAgo >>> 0, 1);
  reqData.writeUInt32LE(opts.endSecsAgo >>> 0, 5);
  // bytes 9-10 reserved; firmware ignores the request if either is non-zero
  const payload = await sendBinaryReq(ctx, contactKey, reqData);
  const parsed = parseAvgMinMax(payload);
  if (!parsed) throw new Error('failed to parse avg/min/max response');
  return parsed;
}

/** Options for {@link repeaterSendCli}. */
export interface RepeaterCliOptions {
  /** Wait for the repeater's CLI reply. Default `true` — current behavior.
   *  Set `false` for commands the firmware never answers (`reboot`,
   *  `poweroff`, `clkreboot`, `start ota`): the handler reboots or powers down
   *  instead of writing a reply, and the firmware only transmits one when
   *  `strlen(reply) > 0`. Such a send registers no reply awaiter — it resolves
   *  `''` the moment the radio confirms the send (RESP_SENT) and rejects as
   *  soon as the send definitively fails. The timer it arms bounds that send
   *  confirmation rather than a reply, which is why the default drops from
   *  {@link CLI_REPLY_TIMEOUT_MS} to the much shorter
   *  {@link ADMIN_SENT_TIMEOUT_MS}. */
  expectReply?: boolean;
  /** Override the wait: a number from 0 to 2147483647 (the longest a timer
   *  can hold), else RangeError before anything is sent. Defaults to
   *  {@link CLI_REPLY_TIMEOUT_MS} when `expectReply` is true,
   *  {@link ADMIN_SENT_TIMEOUT_MS} when it is false. */
  timeoutMs?: number;
  /** Abort the awaiter; the promise rejects with `signal.reason`. The command
   *  may already be on the air — aborting drops our awaiter and frees the
   *  per-repeater slot, it does not recall the send. */
  signal?: AbortSignal;
  /** Guard against a late reply to an earlier command being taken as this
   *  command's answer. Firmware CLI replies carry no request tag, so when an
   *  earlier reply-expecting command to the same repeater timed out, was
   *  aborted or was superseded within the last
   *  {@link CLI_STALE_REPLY_WINDOW_MS} and its reply hasn't arrived yet, a
   *  reply landing sooner than this many ms after this command was sent is
   *  taken to be that late reply: it goes to `cliUnmatched` with
   *  `stale: true` and this command keeps waiting. Has no effect when no late
   *  reply is owed.
   *
   *  Defaults to {@link CLI_STALE_REPLY_GUARD_MS} for the contact's kind
   *  (500 ms for a repeater), just under the delay the firmware itself waits
   *  before replying, so a genuine answer is never dropped. Raise it when
   *  retrying a timed-out command over a slow multi-hop path, where the late
   *  reply can trail the retry by seconds; a genuine answer that arrives
   *  inside a raised guard is dropped to `cliUnmatched` and this command times
   *  out. `0` turns the guard off. */
  staleReplyGuardMs?: number;
}

/** Send a remote CLI command (e.g. "setperm <hex> 1", "discover.neighbors")
 *  as a text message with txt_type=CLI_DATA. The reply arrives as a normal
 *  RESP_CONTACT_MSG_RECV(_V3) with txt_type=CLI_DATA; the directMessages
 *  feature routes it back here (onCliReply) by sender prefix.
 *
 *  Only one CLI command may be outstanding per repeater — a second call
 *  supersedes the first. Callers that need queueing own it.
 *
 *  The reply carries no request tag, so the late reply of a command that
 *  timed out, was aborted or was superseded could answer the next one. While
 *  such a reply is owed, a reply that arrives too soon after this command was
 *  sent to be its answer is diverted to `cliUnmatched` instead (see
 *  {@link RepeaterCliOptions.staleReplyGuardMs}).
 *
 *  A command with a control character other than tab, LF or CR rejects before
 *  anything is written: firmware ≥ v1.19 drops it unanswered (see
 *  findRefusedTextChar).
 *
 *  A send the radio rejects (RESP_ERR) rejects the command at once with a
 *  {@link ProtocolError} carrying the firmware's error byte — NOT_FOUND when
 *  the repeater isn't in the radio's contacts, TABLE_FULL when the radio
 *  couldn't queue it — rather than after the reply timeout. */
export async function repeaterSendCli(
  ctx: FeatureContext,
  contactKey: string,
  command: string,
  opts: RepeaterCliOptions = {},
): Promise<string> {
  // Read once: what is validated here is what the wait uses.
  const { signal, timeoutMs: timeoutOpt, staleReplyGuardMs } = opts;
  const expectReply = opts.expectReply !== false;
  checkTimeoutMs('timeoutMs', timeoutOpt);
  if (signal?.aborted) throw signal.reason;
  const contact = lookupRepeaterContact(ctx, contactKey);
  if (!contact.ok) throw new Error(contact.error);
  // A firmware ≥ v1.19 node drops such a command without replying, so it
  // would only time out.
  const refused = refusedTextError(command, 'CLI command');
  if (refused) throw new Error(refused);

  const timeoutMs = timeoutOpt ?? (expectReply ? CLI_REPLY_TIMEOUT_MS : ADMIN_SENT_TIMEOUT_MS);
  const prefix = contact.publicKeyHex.slice(0, 12);
  const pendingCli = ctx.rt.adminCorr.pendingCli;
  const guardMs = Math.max(0, staleReplyGuardMs ?? CLI_STALE_REPLY_GUARD_MS[contact.kind] ?? 0);

  // Hoisted out of the executor (which runs synchronously) so the send path
  // below can settle the promise.
  let cleanup = (): void => {};
  let answered = false;
  let failWait = (_err: Error): void => {};
  let onSendState: NonNullable<directMessages.CliSendMeta['onState']> = () => {};
  const wait = new Promise<string>((resolve, reject) => {
    let entry: PendingCli | undefined;
    const timer = setTimeout(() => {
      cleanup();
      // The command went out; its reply may still turn up.
      if (expectReply) noteStaleCliReplyOwed(ctx, prefix);
      reject(
        new Error(
          expectReply ? `CLI command timed out after ${timeoutMs}ms` : `CLI send was not confirmed after ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
    const onAbort = (): void => {
      cleanup();
      if (expectReply) noteStaleCliReplyOwed(ctx, prefix);
      reject(signal?.reason);
    };
    // Drop our awaiter and timers. Deliberately does NOT touch the DM send
    // FIFO: a RESP_SENT may still be in flight and must find its entry, or the
    // next real DM's 'sent' event is mis-attributed to this command.
    cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (entry && pendingCli.get(prefix) === entry) pendingCli.delete(prefix);
    };
    failWait = (err: Error): void => {
      cleanup();
      reject(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    // The DM send FIFO reports the send's wire phases here. A definite
    // failure (RESP_ERR, disconnect before RESP_SENT) settles every CLI send
    // at once with the real reason, rather than letting it wait out the whole
    // timeout and then blame a timeout (or, fire-and-forget, an unconfirmed
    // send). A fire-and-forget send registers no awaiter, so nothing else can
    // settle it: resetAdmin has no pendingCli entry to reject. 'sent' finishes
    // only a fire-and-forget send — a reply-expecting command still has to wait
    // for the repeater's answer. 'ack' never arrives for CLI_DATA (the firmware
    // sends it with expected_ack 0); it is ignored either way.
    onSendState = (state: CliSendPhase, reason?: string, error?: Error): void => {
      if (state === 'failed') {
        // The send never left the radio, so no reply is owed: no
        // noteStaleCliReplyOwed here, unlike timeout and abort.
        failWait(cliSendFailure(reason, error));
        return;
      }
      // 'ack' may still follow the resolve; resolve() is a no-op by then.
      if (state === 'sent' && !expectReply) {
        cleanup();
        resolve('');
      }
    };
    if (!expectReply) return;

    const existing = pendingCli.get(prefix);
    if (existing) {
      clearTimeout(existing.timer);
      noteStaleCliReplyOwed(ctx, prefix);
      existing.reject(new Error('superseded by newer CLI command'));
    }
    entry = {
      pubKeyPrefixHex: prefix,
      resolve: (text) => {
        answered = true;
        cleanup();
        resolve(text);
      },
      reject: (err) => {
        cleanup();
        reject(err);
      },
      timer,
      sentAt: Date.now(),
      guardMs,
    };
    pendingCli.set(prefix, entry);
  });

  const frame = directMessages.encodeSendDmText({
    destPublicKeyHex: contact.publicKeyHex,
    text: command,
    txtType: TXT_TYPE.CLI_DATA,
  });
  // CLI sends are still DMs at the wire level — take a DM send FIFO slot so
  // the RESP_SENT FIFO advances correctly. The id is synthetic and tagged as a
  // CLI send, so its progress reports on `cliSendState`, not `messageState`.
  const syntheticId = `cli-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const cliSlot = directMessages.enqueueCliSend(ctx, syntheticId, {
    contactKey,
    onState: onSendState,
    isAnswered: () => answered,
  });
  // Fire the write off and hand `wait` straight back, the same shape
  // sendTaggedReq uses. Awaiting the write here would suspend before anything
  // has chained onto `wait`, so an abort / supersede / short timeout landing
  // inside the write window — a BLE GATT write or serial drain is milliseconds
  // wide — would reject a promise with no handler attached, which Node reports
  // as an unhandled rejection (fatal under its default
  // --unhandled-rejections=throw). The caller still sees the same rejection.
  ctx.writeFrame(frame).catch((err) => {
    // The radio won't reply with RESP_SENT, so pop the entry to keep the FIFO
    // aligned, and settle `wait` with the write error.
    directMessages.dequeueDmSend(ctx, cliSlot);
    failWait(err as Error);
  });
  return wait;
}

// What a RESP_ERR to a CLI_DATA send means (companion MyMesh.cpp,
// CMD_SEND_TXT_MSG): the repeater isn't in the radio's contact table, or the
// radio couldn't queue the packet.
const CLI_SEND_ERR_HINTS: Record<number, string> = {
  [ERR_CODE.NOT_FOUND]: 'repeater is not in the radio contacts',
  [ERR_CODE.TABLE_FULL]: 'radio could not queue the send',
};

/** The rejection for a CLI send the DM send FIFO reported 'failed'. A radio
 *  RESP_ERR stays a ProtocolError with its error byte, so a caller can tell
 *  NOT_FOUND from TABLE_FULL without parsing the message. */
function cliSendFailure(reason: string | undefined, error: Error | undefined): Error {
  const text = reason ? `CLI send failed: ${reason}` : 'CLI send failed';
  if (!(error instanceof ProtocolError)) return new Error(text);
  const hint = error.errorCode === undefined ? undefined : CLI_SEND_ERR_HINTS[error.errorCode];
  return new ProtocolError(error.errorCode, hint ? `${text} (${hint})` : text);
}

/** CMD_SEND_TRACE_PATH — diagnostic trace along a known path. Reply lands
 *  as PUSH_TRACE_DATA. */
export async function repeaterTracePath(
  ctx: FeatureContext,
  opts: {
    tag: number;
    authCode: number;
    flags?: number;
    pathHex: string;
  },
): Promise<TraceData> {
  const path = Buffer.from(opts.pathHex, 'hex');
  const tagHex = Buffer.alloc(4);
  tagHex.writeUInt32LE(opts.tag >>> 0, 0);
  const tag = tagHex.toString('hex');
  // Failures below reject only this call's waiter: a newer trace may reuse the
  // tag before an asynchronous write failure lands.
  const { promise: wait, reject: rejectMine } = ctx.admin.awaitTraceHandle<TraceData>(tag, ADMIN_REPLY_TIMEOUT_MS);
  // As in repeaterLogin: a RESP_ERR may reject `wait` mid-write.
  wait.catch(() => {});
  // CMD_SEND_TRACE_PATH answers with RESP_SENT (or RESP_ERR ILLEGAL_ARG /
  // TABLE_FULL). Hold a slot so that reply isn't credited to another send.
  const slot = parkAdminSent(ctx, 'trace', {
    onSent: () => {},
    fail: (err) => {
      if (err instanceof ProtocolError) rejectMine(err);
    },
  });
  try {
    await ctx.writeFrame(buildSendTracePath({ tag: opts.tag, authCode: opts.authCode, flags: opts.flags, path }));
  } catch (err) {
    unparkAdminSent(ctx, slot);
    rejectMine(err as Error);
  }
  return wait;
}

const STATS_KINDS: Record<keyof typeof STATS_TYPE, LocalStats['kind']> = {
  CORE: 'core',
  RADIO: 'radio',
  PACKETS: 'packets',
};

/** CMD_GET_STATS — local stats for the directly-connected device. Reply
 *  arrives as RESP_CODE_STATS. */
export async function repeaterGetLocalStats(ctx: FeatureContext, subtype: keyof typeof STATS_TYPE): Promise<LocalStats> {
  const corr = ctx.rt.adminCorr;
  if (corr.pendingLocalStats) {
    corr.pendingLocalStats.reject(new Error('superseded by newer GET_STATS'));
    clearTimeout(corr.pendingLocalStats.timer);
    corr.pendingLocalStats = null;
  }
  const wait = new Promise<LocalStats>((resolve, reject) => {
    const timer = setTimeout(() => {
      corr.pendingLocalStats = null;
      reject(new Error('GET_STATS timed out'));
    }, ADMIN_REPLY_TIMEOUT_MS);
    corr.pendingLocalStats = { kind: STATS_KINDS[subtype], resolve, reject, timer };
  });
  // Assigned inside the executor above; TS can't see that.
  const mine = corr.pendingLocalStats as AdminCorrRuntime['pendingLocalStats'];
  // Firmware without CMD_GET_STATS answers RESP_ERR UNSUPPORTED_CMD; the
  // reply slot takes it so it fails this call, not another command.
  // Nobody awaits `wait` until the write below succeeds, so a rejection that
  // lands before then (a teardown failing this call, a newer GET_STATS
  // superseding it) must not surface as unhandled. The caller still sees it.
  wait.catch(() => {});
  try {
    await ctx.writeExpectingReply(buildGetStats(STATS_TYPE[subtype]), RESP.STATS, (ack) => {
      if (!mine || corr.pendingLocalStats !== mine) return;
      clearTimeout(mine.timer);
      corr.pendingLocalStats = null;
      mine.reject(new ProtocolError(ack.errorCode, `GET_STATS rejected by radio: ${describeErrCode(ack.errorCode)}`));
    });
  } catch (err) {
    // Never sent: free this call's slot (not a newer one's) and its timer.
    // TS narrows the slot to null from the supersede block above.
    const current = corr.pendingLocalStats as AdminCorrRuntime['pendingLocalStats'];
    if (mine && current === mine) {
      clearTimeout(mine.timer);
      corr.pendingLocalStats = null;
    }
    throw err;
  }
  return wait;
}

// ---- Inbound handlers --------------------------------------------------

function handleStatusResponse(frame: Buffer, ctx: FeatureContext): void {
  const parsed = parseStatusResponse(frame);
  if (!parsed) return;
  const contact = ctx.state
    .getContacts()
    .find((c) => c.publicKeyHex.toLowerCase().startsWith(parsed.senderPubKeyPrefixHex.toLowerCase()));
  if (!contact) {
    ctx.log.warn(`status response from unknown sender prefix=${parsed.senderPubKeyPrefixHex}`);
    return;
  }
  // The sender's kind picks the layout: a room server's tail is post counters,
  // so decode only once the sender is known.
  const fields = decodeStatusFields(frame.subarray(8), contact.kind);
  ctx.events.emit('repeaterStatus', {
    contactKey: contact.key,
    receivedAt: Date.now(),
    payloadHex: parsed.payloadHex,
    fields,
  });
  ctx.log.debug(`status response from "${contact.name}" payload=${parsed.payloadHex.length / 2}B fields=${fields.length}`);
}

function handleTelemetryResponse(frame: Buffer, ctx: FeatureContext): void {
  const parsed = parseTelemetryResponse(frame);
  if (!parsed) return;
  // The radio's own telemetry carries its own prefix. requestSelfTelemetry's
  // waiter takes it before this handler runs; one that reaches here answered a
  // request that already timed out. It is not a repeater's telemetry.
  const ownerPrefix = ctx.state.getOwner()?.publicKeyHex.slice(0, 12).toLowerCase();
  if (ownerPrefix !== undefined && parsed.senderPubKeyPrefixHex.toLowerCase() === ownerPrefix) {
    ctx.log.debug(`self telemetry reply with no waiter (${parsed.payloadHex.length / 2}B) dropped`);
    return;
  }
  const contact = ctx.state
    .getContacts()
    .find((c) => c.publicKeyHex.toLowerCase().startsWith(parsed.senderPubKeyPrefixHex.toLowerCase()));
  if (!contact) {
    ctx.log.warn(`telemetry response from unknown sender prefix=${parsed.senderPubKeyPrefixHex}`);
    return;
  }
  ctx.events.emit('repeaterTelemetry', {
    contactKey: contact.key,
    receivedAt: Date.now(),
    payloadHex: parsed.payloadHex,
    fields: parsed.fields,
  });
  ctx.log.debug(
    `telemetry response from "${contact.name}" payload=${parsed.payloadHex.length / 2}B fields=${parsed.fields.length}`,
  );
}

export const repeaterAdminFeature: Feature = {
  handles: [
    PUSH.STATUS_RESPONSE,
    PUSH.TELEMETRY_RESPONSE,
    PUSH.LOGIN_SUCCESS,
    PUSH.LOGIN_FAIL,
    PUSH.BINARY_RESPONSE,
    PUSH.TRACE_DATA,
    PUSH.RAW_DATA,
    RESP.STATS,
  ],
  handle: (code, frame, ctx) => {
    if (code === PUSH.STATUS_RESPONSE) {
      handleStatusResponse(frame, ctx);
      return;
    }
    if (code === PUSH.TELEMETRY_RESPONSE) {
      handleTelemetryResponse(frame, ctx);
      return;
    }
    if (code === PUSH.LOGIN_SUCCESS) {
      const parsed = parseLoginSuccess(frame);
      if (!parsed) return;
      // A telemetry push, or the reply to a SUBSCRIBE / UNSUBSCRIBE, that
      // reached the radio while a login to its node was pending is reported
      // as that login's reply (TelemetryPushAsLoginError). Its push or
      // request tag sits where a real reply has the node's clock, and the
      // role byte is a payload byte, so it must not log us in.
      const tag = parsed.serverTagHex;
      const impostor = tag !== null ? telemetryLoginImpostor(ctx, tag, parsed.pubKeyPrefixHex) : undefined;
      if (tag !== null && impostor !== undefined) {
        ctx.log.warn(`login reply from ${impostor.contactKey} is a telemetry ${impostor.kind} (tag ${tag}); login failed`);
        ctx.admin.rejectLogin(
          parsed.pubKeyPrefixHex,
          new TelemetryPushAsLoginError(impostor.contactKey, tag, impostor.kind),
        );
        // Every UNSUBSCRIBE reply means the node dropped the subscription, so
        // this one still answers the request it belongs to (if it is waiting).
        if (impostor.kind === 'unsubscribe') ctx.admin.resolveTag(tag, Buffer.alloc(0));
        return;
      }
      ctx.admin.resolveLogin(parsed.pubKeyPrefixHex, parsed);
      return;
    }
    if (code === PUSH.LOGIN_FAIL) {
      const parsed = parseLoginFail(frame);
      if (parsed) {
        ctx.admin.rejectLogin(parsed.pubKeyPrefixHex, new Error('login rejected by repeater'));
      }
      return;
    }
    if (code === PUSH.BINARY_RESPONSE) {
      const parsed = parseBinaryResponse(frame);
      // No awaiter holds the tag: it may be a telemetry push (its push tag
      // where a reply's tag goes, see protocol/telemetrySubscription.ts).
      if (parsed && !ctx.admin.resolveTag(parsed.tagHex, parsed.payload)) {
        routeTelemetryPush(ctx, parsed.tagHex, parsed.payload);
      }
      return;
    }
    if (code === PUSH.TRACE_DATA) {
      const parsed = parseTraceData(frame);
      if (parsed) ctx.admin.resolveTrace(parsed.tagHex, parsed);
      return;
    }
    if (code === PUSH.RAW_DATA) {
      // Currently only useful for debugging; admin responses arrive via
      // BINARY_RESPONSE / LOGIN_SUCCESS instead.
      const parsed = parseRawData(frame);
      if (parsed) ctx.log.trace(`raw_data snr=${parsed.snrDb} rssi=${parsed.rssi}`);
      return;
    }
    // RESP.STATS — reply to a CMD_GET_STATS write.
    const parsed = parseLocalStats(frame);
    // The reply echoes its subtype; a superseded request's reply (a different
    // kind) must not resolve the newer one.
    if (parsed && ctx.rt.adminCorr.pendingLocalStats?.kind === parsed.kind) {
      clearTimeout(ctx.rt.adminCorr.pendingLocalStats.timer);
      ctx.rt.adminCorr.pendingLocalStats.resolve(parsed);
      ctx.rt.adminCorr.pendingLocalStats = null;
    }
  },
};
