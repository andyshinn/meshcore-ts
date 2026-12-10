import type { Buffer } from 'node:buffer';
import {
  ProtocolError,
  TelemetryNoReplyError,
  TelemetryPushesUnsupportedError,
  TelemetrySubscribeRefusedError,
} from '../model/errors';
import type { TelemetrySubscription } from '../model/types';
import {
  buildSubscribeReqData,
  buildUnsubscribeReqData,
  parseSubscribeResponse,
  TELEM_SUBSCRIBE_MAX_SECS,
  type TelemetryMinDelta,
} from '../protocol/telemetrySubscription';
import { AdminReplyTimeoutError } from './adminSessions';
import type { FeatureContext } from './feature';
import { lookupRepeaterContact, sendBinaryReq } from './repeaterAdmin';
import {
  type AcquireRenewal,
  clearEntryTimers,
  dropRouting,
  endGuardedPushLeases,
  endSubscription,
  guardTag,
  markTelemetryReqUnresolved,
  pushTagHexOf,
  type SubscriptionEntry,
  stopRenewal,
  TELEMETRY_TAG_GUARD_MS,
} from './telemetryPushes';
import { checkTimeoutMs } from './timeoutOption';

// REQ_TYPE_SUBSCRIBE / REQ_TYPE_UNSUBSCRIBE over CMD_SEND_BINARY_REQ, plus the
// session-side bookkeeping: expiry, opt-in auto-renew. Wire format and
// firmware cites: protocol/telemetrySubscription.ts.
//
// Renewal: a node drops a subscription after the granted time (at most 1 h on
// a repeater). Renewing is a fresh SUBSCRIBE with the same push tag, which the
// node simply overwrites (MyMesh.cpp:465-482), so pushes keep flowing under
// one tag. The session renews only when asked (`autoRenew: true`): a renewal
// is a mesh request that costs airtime on every hop, and the caller is better
// placed to decide whether a subscription is still wanted.
//
// An app that serialises its mesh requests behind its own lock passes
// `autoRenew: { acquire }` instead: each renewal (retries too) takes that
// lock first, so it can't go out in the middle of the app's login or status
// request to the node: the companion matches those replies by the node's key
// prefix alone (companion_radio/MyMesh.cpp onContactResponse), so it could
// take the renewal's reply for one. The lock is taken
// before the renewal joins the per-contact queue (see runQueued): an app
// that subscribes or unsubscribes while holding it would otherwise wait
// behind a renewal that waits for the app.

/** How long before expiry an auto-renewal is attempted: 20 % of the granted
 *  time, at most 5 min (so a 1 h subscription renews at 55 min). */
const RENEW_LEAD_MAX_MS = 5 * 60_000;
/** Wait between renewal attempts after one fails, while time remains. */
export const TELEMETRY_RENEW_RETRY_MS = 30_000;

/** The lowest companion FIRMWARE_VER_CODE (v1.18) that hands a telemetry push
 *  to the app. A push is a reply no request is waiting for: companion 1.18
 *  forwards those as PUSH_BINARY_RESPONSE (companion-v1.18.0
 *  examples/companion_radio/MyMesh.cpp:761-776); 1.17 (ver code 13) drops
 *  them (companion-v1.17.1 MyMesh.cpp:736-747, the last branch, has no
 *  else). A reply to the request the companion is waiting on still gets
 *  through on 1.17, so unsubscribeTelemetry isn't gated. */
export const TELEMETRY_PUSH_MIN_VER = 14;

/** `autoRenew` with an app-supplied lock: see
 *  {@link SubscribeTelemetryOptions.autoRenew}. */
export interface AutoRenewOptions {
  /** Called before each renewal attempt, retries included, with the node's
   *  key and a signal. Resolve a release function once the app's lock is
   *  held: the session then sends the renewal, waits for its reply (or
   *  `replyTimeoutMs`), and calls the release function, in that order. The
   *  renewal waits its turn behind any subscribe or unsubscribe to the node
   *  already queued, still holding the lock.
   *
   *  `signal` aborts when the renewal is no longer wanted: the subscription
   *  ended (expired, replaced, unsubscribed, disconnected), in a microtask
   *  just after. Stop waiting then if the lock allows it; if the promise
   *  resolves anyway, the session calls the release function at once and
   *  sends nothing. Likewise when the lock comes only after the lease has
   *  run out: the subscription then expires. A
   *  rejection (or a value that isn't a function) counts as a failed
   *  renewal: it is retried in 30 s while time remains, and an `'expired'`
   *  end then carries its message as `error`.
   *
   *  Called with the `autoRenew` object as `this`. */
  acquire: (info: { contactKey: string; signal: AbortSignal }) => PromiseLike<() => void>;
}

/** Options for {@link subscribeTelemetry}. */
export interface SubscribeTelemetryOptions {
  /** Values to watch; the node pushes when any of them moves by more than its
   *  delta. Must encode to 3..14 bytes (1 to ~4 entries), with no type in
   *  `LPP_TYPES_UNWATCHABLE`. */
  minDeltas: readonly TelemetryMinDelta[];
  /** Requested lifetime in seconds, at least 1. Default and repeater
   *  maximum: `TELEM_SUBSCRIBE_MAX_SECS` (3600). */
  timeoutSecs?: number;
  /** Re-subscribe automatically shortly before expiry. Default false. Pass
   *  {@link AutoRenewOptions} instead of `true` to have each renewal wait
   *  for the app's own lock (TypeError unless `acquire` is a function). */
  autoRenew?: boolean | AutoRenewOptions;
  /** How long to wait for the node's reply, in ms: a number from 0 to
   *  2147483647 (the longest a timer can hold), else RangeError. Renewals
   *  use it too. Default
   *  `ADMIN_REPLY_TIMEOUT_MS`. */
  replyTimeoutMs?: number;
  /** Abort the wait (see `BinaryRequestOptions.signal`). */
  signal?: AbortSignal;
}

/** Options for {@link unsubscribeTelemetry}. */
export interface UnsubscribeTelemetryOptions {
  /** As {@link SubscribeTelemetryOptions.replyTimeoutMs}. */
  replyTimeoutMs?: number;
  signal?: AbortSignal;
}

function snapshot(entry: SubscriptionEntry): TelemetrySubscription {
  return { ...entry.sub, minDeltas: entry.sub.minDeltas.map((d) => ({ ...d })) };
}

/** A fresh push tag with bit 31 set (see `isPushTag`), unused in this
 *  session: neither routed nor still guarded (a node from an earlier
 *  connection may still be pushing under a guarded tag). */
function newPushTag(ctx: FeatureContext): number {
  const { contactByTag, guardTags } = ctx.rt.telemetrySubs;
  const now = Date.now();
  for (;;) {
    const tag = (0x80000000 | Math.floor(Math.random() * 0x80000000)) >>> 0;
    const hex = pushTagHexOf(tag);
    if (!contactByTag.has(hex) && !((guardTags.get(hex)?.until ?? 0) > now)) return tag;
  }
}

/** Latest the node may still push for `contactKey` under a lease the session
 *  no longer routes (one an earlier connection left): the latest such push
 *  tag guard's end, less the guard margin. 0 when there is none. */
function priorPushLeaseEnd(ctx: FeatureContext, contactKey: string): number {
  const now = Date.now();
  let end = 0;
  for (const g of ctx.rt.telemetrySubs.guardTags.values()) {
    if (g.kind === 'push' && g.contactKey === contactKey && g.until > now) {
      end = Math.max(end, g.until - TELEMETRY_TAG_GUARD_MS);
    }
  }
  return end;
}

/** Send a SUBSCRIBE or UNSUBSCRIBE and resolve the reply body. Its request
 *  tag is guarded against login replies (see telemetryLoginImpostor) while
 *  the reply is awaited, and for TELEMETRY_TAG_GUARD_MS after the wait gives
 *  up, since the reply may still come. That includes a wait aborted before
 *  RESP_SENT, or one whose RESP_SENT came after it timed out: the request is
 *  on the air, and its tag arrives after.
 *
 *  Logins to the contact wait until the request's tag is certain, for at
 *  most ADMIN_REPLY_TIMEOUT_MS (see markTelemetryReqUnresolved): a tag
 *  learned late, or perhaps from another send's RESP_SENT, may not be the
 *  one the node's reply carries. */
async function sendTelemetryReq(
  ctx: FeatureContext,
  contactKey: string,
  kind: 'subscribe' | 'unsubscribe',
  reqData: Buffer,
  opts: { replyTimeoutMs?: number; signal?: AbortSignal },
): Promise<Buffer> {
  const guards = ctx.rt.telemetrySubs.guardTags;
  let tagHex: string | undefined;
  let answered = false;
  let gaveUp = false;
  const outcome = markTelemetryReqUnresolved(ctx, contactKey);
  try {
    const body = await sendBinaryReq(ctx, contactKey, reqData, {
      timeoutMs: opts.replyTimeoutMs,
      signal: opts.signal,
      onTag: (tag, certain) => {
        outcome.credited(certain);
        if (gaveUp) {
          // Gave up before RESP_SENT (aborted, or RESP_SENT timed out):
          // nothing awaits the reply, but it is coming.
          guardTag(ctx, tag, { contactKey, kind, until: Date.now() + TELEMETRY_TAG_GUARD_MS });
          return;
        }
        tagHex = tag;
        guardTag(ctx, tag, { contactKey, kind, until: Number.POSITIVE_INFINITY });
      },
    });
    answered = true;
    return body;
  } catch (err) {
    // The reply wait ran out (not an abort, disconnect or RESP_ERR): say so
    // with a type an app can word as "no reply".
    // An abort rejects with the caller's reason, which could itself be an
    // earlier request's timeout: keep that as it is.
    if (err instanceof AdminReplyTimeoutError && err !== opts.signal?.reason) {
      throw new TelemetryNoReplyError(contactKey, kind, err.timeoutMs);
    }
    throw err;
  } finally {
    gaveUp = !answered;
    const guard = tagHex !== undefined ? guards.get(tagHex) : undefined;
    if (tagHex !== undefined && guard?.contactKey === contactKey && guard.kind === kind) {
      if (answered) guards.delete(tagHex);
      else guard.until = Date.now() + TELEMETRY_TAG_GUARD_MS;
    }
  }
}

/** Whether `err`, from a telemetry request, is the radio's RESP_ERR: the
 *  request never went on the air. A ProtocolError otherwise only comes from
 *  the reply wait, and an abort rejects with the caller's reason, which may
 *  be anything. */
function radioRefusedSend(err: unknown, signal: AbortSignal | undefined): boolean {
  return err instanceof ProtocolError && !signal?.aborted;
}

/** Send one SUBSCRIBE for `contactKey` with `pushTag`; resolve the grant and
 *  when the request was written. The node starts its lease when it applies
 *  the request, which is after that, so a lease counted from `sentAt` never
 *  outlasts the node's. */
async function requestSubscription(
  ctx: FeatureContext,
  contactKey: string,
  pushTag: number,
  timeoutSecs: number,
  minDeltas: readonly TelemetryMinDelta[],
  opts: { replyTimeoutMs?: number; signal?: AbortSignal },
): Promise<{ grantedSecs: number; scopeName: string; sentAt: number }> {
  const reqData = buildSubscribeReqData({ pushTag, timeoutSecs, minDeltas });
  const rt = ctx.rt.telemetrySubs;
  const generation = rt.generation;
  const leaseMs = timeoutSecs * 1000; // a node grants at most this (MyMesh.cpp:478)
  // Until this operation commits, the node may hold a lease from this
  // request that no entry records (see whileSubscribing, which clears it).
  rt.inFlightLeaseMs.set(contactKey, leaseMs);
  const sentAt = Date.now();
  let body: Buffer;
  try {
    body = await sendTelemetryReq(ctx, contactKey, 'subscribe', reqData, opts);
  } catch (err) {
    // Unless the radio refused to send it, the request may reach the node,
    // now or later: it may push for up to the time asked from about now (a
    // request still crossing the mesh is covered by the reset's
    // TELEMETRY_TAG_GUARD_MS on top).
    if (!radioRefusedSend(err, opts.signal) && rt.generation === generation) {
      const prior = rt.unansweredLeaseEnd.get(contactKey) ?? 0;
      rt.unansweredLeaseEnd.set(contactKey, Math.max(prior, Date.now() + leaseMs));
    }
    throw err;
  }
  const resp = parseSubscribeResponse(body);
  if (!resp || resp.grantedSecs === 0) throw new TelemetrySubscribeRefusedError(contactKey);
  return { ...resp, sentAt };
}

/** Run `op`, a SUBSCRIBE or renewal to `contactKey` and its commit, marked as
 *  in flight: the current lease's expiry is held back meanwhile, since the
 *  node may have applied the request before the old lease ran out with its
 *  reply arriving after. Once `op` settles, a lease it didn't extend that has
 *  run out ends as `'expired'`. */
async function whileSubscribing<T>(ctx: FeatureContext, contactKey: string, op: () => Promise<T>): Promise<T> {
  const rt = ctx.rt.telemetrySubs;
  const token = {};
  rt.subscribing.set(contactKey, token);
  try {
    return await op();
  } finally {
    // Not ours after a reset (the connection it belonged to is gone).
    if (rt.subscribing.get(contactKey) === token) {
      rt.subscribing.delete(contactKey);
      // Answered and committed, refused, or recorded as unanswered by now.
      rt.inFlightLeaseMs.delete(contactKey);
      const entry = rt.byContact.get(contactKey);
      if (entry && Date.now() >= entry.sub.expiresAt) endSubscription(ctx, entry, 'expired');
    }
  }
}

// ---- Per-contact operation queue ----------------------------------------
//
// A node keeps one subscription per client and overwrites it on every
// successful SUBSCRIBE (MyMesh.cpp:465-482), so the last request it applied
// wins. If two requests to one node overlapped, their replies could settle in
// either order and the session would record a different subscription from the
// one the node kept. So subscribe, renew and unsubscribe for one contact run
// one at a time: each waits until the previous one's reply has arrived or
// timed out (its awaiter released, so a late reply finds nothing). Requests
// to different contacts don't wait for each other.
//
// Each operation also carries the generation it was started under (see
// resetTelemetrySubscriptions): one whose connection dropped before it
// committed, even with its reply already in hand, rejects instead.

/** Resolve when `prev` settles, or reject with the abort reason first. */
function untilTurn(prev: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return prev;
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    void prev.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

/** Run `op` once every earlier operation on `contactKey` has settled. With an
 *  empty queue `op` starts synchronously (its request is written in the
 *  caller's turn). An abort while queued rejects at once and `op` never runs. */
function runQueued<T>(
  ctx: FeatureContext,
  contactKey: string,
  signal: AbortSignal | undefined,
  op: () => Promise<T>,
): Promise<T> {
  const rt = ctx.rt.telemetrySubs;
  const prev = rt.queues.get(contactKey);
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev ? prev.then(() => mine) : mine;
  rt.queues.set(contactKey, tail);
  void tail.then(() => {
    if (rt.queues.get(contactKey) === tail) rt.queues.delete(contactKey); // else more queued, or reset
  });
  const run = prev
    ? untilTurn(prev, signal).then(() => {
        signal?.throwIfAborted();
        return op();
      })
    : op();
  return run.finally(release);
}

/** Throw when the connection `generation` belonged to is gone. */
function assertGeneration(ctx: FeatureContext, generation: number): void {
  const rt = ctx.rt.telemetrySubs;
  if (rt.generation !== generation) throw new Error(rt.resetReason);
}

/** Subscribe to telemetry pushes from a repeater (firmware 1.19+) or sensor
 *  (1.18+) the session is logged in to with the read-only role or higher.
 *  Resolves the granted subscription; pushes then arrive as `telemetryPush`
 *  events. Subscribing again to the same contact replaces the subscription
 *  (same push tag, new deltas and lifetime). Requests to one contact go out
 *  one at a time, so a call made while another subscribe, renewal or
 *  unsubscribe to that contact is awaiting its reply waits its turn.
 *
 *  Rejects with RangeError for a lifetime under 1 s, a `replyTimeoutMs`
 *  that isn't a number from 0 to 2147483647, or min deltas the
 *  node would refuse, and with TelemetryPushesUnsupportedError when the
 *  companion's ver code (read this connection) is below
 *  TELEMETRY_PUSH_MIN_VER: all before anything is queued or sent (the ver
 *  code is checked again when a queued call's turn comes). Rejects
 *  with TelemetrySubscribeRefusedError when the node answers with a 0
 *  lifetime, and TelemetryNoReplyError when it doesn't answer: a guest
 *  login, or firmware without subscriptions (repeaters before 1.19), gets no
 *  reply at all, and nothing tells those apart from a lost packet. Rejects
 *  with the disconnect reason when the link drops first.
 *
 *  A refused SUBSCRIBE still moves any lease the node holds for this client
 *  onto the request's push tag (the firmware stores the tag before checking
 *  the request), so the session keeps routing that tag: pushes from a lease
 *  an earlier connection left still arrive as `telemetryPush`. */
export function subscribeTelemetry(
  ctx: FeatureContext,
  contactKey: string,
  callerOpts: SubscribeTelemetryOptions,
): Promise<TelemetrySubscription> {
  // Read the options once: what is validated here is what the queued request
  // and its renewals use, even if the caller mutates the object afterwards.
  // Direct reads, not a spread: an options object may carry them as getters.
  const opts: SubscribeTelemetryOptions = {
    minDeltas: callerOpts.minDeltas,
    timeoutSecs: callerOpts.timeoutSecs,
    autoRenew: callerOpts.autoRenew,
    replyTimeoutMs: callerOpts.replyTimeoutMs,
    signal: callerOpts.signal,
  };
  const timeoutSecs = opts.timeoutSecs ?? TELEM_SUBSCRIBE_MAX_SECS;
  const minDeltas = opts.minDeltas.map((d) => ({ channel: d.channel, type: d.type, delta: d.delta }));
  let renewal: RenewalMode;
  try {
    renewal = readAutoRenew(opts.autoRenew);
    // A node handed 0 s still replaces its subscription (expiry = now) but
    // answers 0, which reads as a refusal (MyMesh.cpp:477-488).
    if (!Number.isInteger(timeoutSecs) || timeoutSecs < 1) {
      throw new RangeError(`subscription timeout must be at least 1 second, got ${timeoutSecs}`);
    }
    checkTimeoutMs('replyTimeoutMs', opts.replyTimeoutMs);
    // Validate before anything is queued or goes on the air.
    buildSubscribeReqData({ pushTag: 0x80000000, timeoutSecs, minDeltas });
  } catch (err) {
    return Promise.reject(err);
  }
  if (opts.signal?.aborted) return Promise.reject(opts.signal.reason);
  try {
    assertPushesSupported(ctx);
  } catch (err) {
    return Promise.reject(err);
  }
  const generation = ctx.rt.telemetrySubs.generation;
  return runQueued(ctx, contactKey, opts.signal, async () => {
    // Before marking the contact as subscribing: a stale call must not touch
    // a newer connection's state.
    assertGeneration(ctx, generation);
    return whileSubscribing(ctx, contactKey, () =>
      subscribeNow(ctx, contactKey, generation, timeoutSecs, minDeltas, renewal, opts),
    );
  });
}

/** Throw TelemetryPushesUnsupportedError when the companion drops pushes: a
 *  node would push for up to an hour into nothing. DEVICE_INFO from this
 *  connection only, as runCli: 0 = not read yet, so send and let it be. */
function assertPushesSupported(ctx: FeatureContext): void {
  const verCode = ctx.rt.link.firmwareVerCode;
  if (verCode !== 0 && verCode < TELEMETRY_PUSH_MIN_VER) {
    throw new TelemetryPushesUnsupportedError(verCode, TELEMETRY_PUSH_MIN_VER);
  }
}

/** How a subscription renews: not at all, on the session's own timer, or
 *  under the app's lock (`acquire`, called with `self` as `this`). */
type RenewalMode = false | true | { acquire: AcquireRenewal; self: unknown };

/** Read `autoRenew` once (a getter-backed `acquire` is read here only), or
 *  throw TypeError for an object without an `acquire` function. */
function readAutoRenew(autoRenew: SubscribeTelemetryOptions['autoRenew']): RenewalMode {
  if (autoRenew === null || typeof autoRenew !== 'object') return Boolean(autoRenew);
  const acquire: unknown = autoRenew.acquire;
  if (typeof acquire !== 'function') {
    throw new TypeError(`autoRenew.acquire must be a function, got ${typeof acquire}`);
  }
  return { acquire: acquire as AcquireRenewal, self: autoRenew };
}

async function subscribeNow(
  ctx: FeatureContext,
  contactKey: string,
  generation: number,
  timeoutSecs: number,
  minDeltas: TelemetryMinDelta[],
  renewal: RenewalMode,
  opts: SubscribeTelemetryOptions,
): Promise<TelemetrySubscription> {
  assertGeneration(ctx, generation);
  // Again at its turn: DEVICE_INFO may have arrived while this was queued.
  assertPushesSupported(ctx);
  // Fail before a push tag is reserved for a request that can't be sent.
  const contact = lookupRepeaterContact(ctx, contactKey);
  if (!contact.ok) throw new Error(contact.error);
  const rt = ctx.rt.telemetrySubs;
  const existingTag = rt.tagByContact.get(contactKey);
  const pushTag = existingTag ?? newPushTag(ctx);
  // Route the tag before sending: if the reply is lost but the node accepted,
  // its pushes still find us.
  const tagHex = pushTagHexOf(pushTag);
  rt.tagByContact.set(contactKey, pushTag);
  rt.contactByTag.set(tagHex, contactKey);
  // A node writes the push tag before it checks the request, so even one it
  // refuses moves the lease it already holds for us (say, from the previous
  // connection) onto a tag minted now (MyMesh.cpp:465, SensorMesh.cpp:281;
  // issue #98). Only a grant replaces that lease. Recorded before sending, so
  // a reset that lands before this settles (even with the refusal already in
  // hand) guards the minted tag for the rest of that lease.
  const movedLeaseEnd = existingTag === undefined ? priorPushLeaseEnd(ctx, contactKey) : 0;
  const unansweredBefore = rt.unansweredLeaseEnd.get(contactKey);
  const movesLease = movedLeaseEnd > Date.now();
  if (movesLease) rt.unansweredLeaseEnd.set(contactKey, Math.max(unansweredBefore ?? 0, movedLeaseEnd));
  /** Take back the moved-lease bound: the node no longer holds that lease
   *  under the minted tag (granted over it, or never sent). */
  const unmoveLease = (): void => {
    if (!movesLease || rt.generation !== generation) return;
    if (unansweredBefore === undefined) rt.unansweredLeaseEnd.delete(contactKey);
    else rt.unansweredLeaseEnd.set(contactKey, unansweredBefore);
  };

  let grant: { grantedSecs: number; scopeName: string; sentAt: number };
  try {
    grant = await requestSubscription(ctx, contactKey, pushTag, timeoutSecs, minDeltas, opts);
  } catch (err) {
    // RESP_ERR: the request never went on the air, so the node pushes under
    // nothing minted now. Otherwise (refused, unanswered or aborted) the node
    // may push under the minted tag for the rest of its old lease: keep
    // routing it, and so reuse it next time.
    if (existingTag === undefined && rt.generation === generation && radioRefusedSend(err, opts.signal)) {
      unmoveLease();
      dropRouting(ctx, contactKey);
    }
    throw err;
  }
  // The link may have dropped in the turn the grant arrived: the reset has
  // already cleared the routing table, so installing this now would leave a
  // live-looking subscription (and renewal timers) with no push route.
  assertGeneration(ctx, generation);
  unmoveLease();
  const previous = rt.byContact.get(contactKey);
  if (previous) {
    previous.retired = true;
    clearEntryTimers(previous);
  }
  const entry: SubscriptionEntry = {
    sub: {
      contactKey,
      pushTagHex: tagHex,
      grantedSecs: grant.grantedSecs,
      scopeName: grant.scopeName,
      subscribedAt: grant.sentAt,
      expiresAt: grant.sentAt + grant.grantedSecs * 1000,
      autoRenew: renewal !== false,
      minDeltas,
    },
    pushTag,
    requestedSecs: timeoutSecs,
    expiryTimer: null,
    renewTimer: null,
    ...(typeof renewal === 'object' ? { acquireRenewal: renewal.acquire, autoRenewThis: renewal.self } : {}),
    renewAcquire: null,
    retired: false,
  };
  rt.byContact.set(contactKey, entry);
  scheduleTimers(ctx, entry, opts.replyTimeoutMs);
  ctx.log.debug(
    `telemetry subscription to ${contactKey}: ${grant.grantedSecs}s scope="${grant.scopeName}" tag=${tagHex}` +
      `${entry.sub.autoRenew ? (entry.acquireRenewal ? ' (auto-renew, app lock)' : ' (auto-renew)') : ''}`,
  );
  return snapshot(entry);
}

/** Arm the expiry timer and, with auto-renew, the renewal timer. Expiry is
 *  held back while a SUBSCRIBE or renewal to the contact awaits its reply
 *  (see whileSubscribing), which ends the subscription when it settles if
 *  the reply didn't extend it. Other operations, queued or in flight, don't
 *  hold it back. */
function scheduleTimers(ctx: FeatureContext, entry: SubscriptionEntry, replyTimeoutMs: number | undefined): void {
  clearEntryTimers(entry);
  const now = Date.now();
  entry.expiryTimer = setTimeout(
    () => {
      entry.expiryTimer = null;
      if (entry.retired || ctx.rt.telemetrySubs.subscribing.has(entry.sub.contactKey)) return;
      endSubscription(ctx, entry, 'expired');
    },
    Math.max(0, entry.sub.expiresAt - now),
  );
  if (!entry.sub.autoRenew) return;
  const grantedMs = entry.sub.grantedSecs * 1000;
  const lead = Math.min(RENEW_LEAD_MAX_MS, grantedMs * 0.2);
  scheduleRenewal(ctx, entry, Math.max(0, entry.sub.expiresAt - lead - now), replyTimeoutMs);
}

function scheduleRenewal(ctx: FeatureContext, entry: SubscriptionEntry, delayMs: number, replyTimeoutMs?: number): void {
  if (entry.renewTimer) clearTimeout(entry.renewTimer);
  entry.renewTimer = setTimeout(() => {
    entry.renewTimer = null;
    renew(ctx, entry, replyTimeoutMs);
  }, delayMs);
}

/** Renew `entry`: under the app's lock when it gave one (see
 *  AutoRenewOptions), else straight onto the contact's queue. */
function renew(ctx: FeatureContext, entry: SubscriptionEntry, replyTimeoutMs?: number): void {
  if (entry.retired) return;
  if (!entry.acquireRenewal) {
    void queueRenewal(ctx, entry, replyTimeoutMs);
    return;
  }
  void renewUnderAppLock(ctx, entry, entry.acquireRenewal, replyTimeoutMs).catch((err: unknown) => {
    ctx.log.debug(`telemetry subscription renewal for ${entry.sub.contactKey}: ${errorMessage(err)}`);
  });
}

/** Take the app's lock, queue the renewal, and release the lock once the
 *  renewal has settled. Stops waiting for the lock when the entry is retired
 *  or an unsubscribe turns auto-renew off (both abort `renewAcquire`). */
async function renewUnderAppLock(
  ctx: FeatureContext,
  entry: SubscriptionEntry,
  acquire: AcquireRenewal,
  replyTimeoutMs: number | undefined,
): Promise<void> {
  const { contactKey } = entry.sub;
  const controller = new AbortController();
  entry.renewAcquire = controller;
  let release: unknown;
  try {
    release = await acquire.call(entry.autoRenewThis, { contactKey, signal: controller.signal });
  } catch (err) {
    const wanted = entry.renewAcquire === controller && !controller.signal.aborted && !entry.retired;
    if (entry.renewAcquire === controller) entry.renewAcquire = null;
    if (wanted) renewalFailed(ctx, entry, err, replyTimeoutMs);
    return;
  }
  // Whether the renewal is still wanted. stopRenewal clears renewAcquire
  // before its abort lands, so that is the first sign.
  const wanted = entry.renewAcquire === controller && !controller.signal.aborted && !entry.retired;
  if (entry.renewAcquire === controller) entry.renewAcquire = null;
  if (typeof release !== 'function') {
    if (wanted) {
      const err = new TypeError(`autoRenew.acquire must resolve a release function, got ${typeof release}`);
      renewalFailed(ctx, entry, err, replyTimeoutMs);
    }
    return;
  }
  try {
    if (wanted) await queueRenewal(ctx, entry, replyTimeoutMs);
  } finally {
    try {
      release();
    } catch (err) {
      ctx.log.debug(`telemetry subscription renewal for ${contactKey}: release threw: ${errorMessage(err)}`);
    }
  }
}

/** Queue a renewal of `entry`. It is skipped when, by its turn, the entry has
 *  been replaced or ended, or an unsubscribe turned auto-renew off. Under
 *  the app's lock it is also skipped once the lease has run out (the wait
 *  for the lock outlasted it): the expiry timer, already due, ends it. */
function queueRenewal(ctx: FeatureContext, entry: SubscriptionEntry, replyTimeoutMs?: number): Promise<void> {
  const { contactKey } = entry.sub;
  return runQueued(ctx, contactKey, undefined, async () => {
    if (entry.retired || !entry.sub.autoRenew) return;
    if (entry.acquireRenewal && Date.now() >= entry.sub.expiresAt) return;
    await whileSubscribing(ctx, contactKey, () => renewNow(ctx, entry, replyTimeoutMs));
  });
}

/** A message for `err`, whatever an app's lock rejected with. */
function errorMessage(err: unknown): string {
  try {
    return err instanceof Error ? String(err.message) : String(err);
  } catch {
    return 'renewal failed (unprintable error)';
  }
}

/** Record a failed renewal attempt and retry while time remains. */
function renewalFailed(ctx: FeatureContext, entry: SubscriptionEntry, err: unknown, replyTimeoutMs?: number): void {
  const { contactKey } = entry.sub;
  entry.lastError = errorMessage(err);
  ctx.log.debug(`telemetry subscription renewal for ${contactKey} failed: ${entry.lastError}`);
  // A refused renewal leaves the node's existing subscription untouched
  // (firmware only overwrites on success), so retry while it lasts. Past
  // expiry, whileSubscribing (or the expiry timer, for a lock that was never
  // granted) ends it.
  if (Date.now() + TELEMETRY_RENEW_RETRY_MS < entry.sub.expiresAt) {
    scheduleRenewal(ctx, entry, TELEMETRY_RENEW_RETRY_MS, replyTimeoutMs);
  }
}

async function renewNow(ctx: FeatureContext, entry: SubscriptionEntry, replyTimeoutMs?: number): Promise<void> {
  const { contactKey } = entry.sub;
  try {
    const grant = await requestSubscription(ctx, contactKey, entry.pushTag, entry.requestedSecs, entry.sub.minDeltas, {
      replyTimeoutMs,
    });
    // A reset retires every entry, so this also covers a dropped link.
    if (entry.retired) return;
    entry.sub = {
      ...entry.sub,
      grantedSecs: grant.grantedSecs,
      scopeName: grant.scopeName,
      subscribedAt: grant.sentAt,
      expiresAt: grant.sentAt + grant.grantedSecs * 1000,
    };
    delete entry.lastError;
    scheduleTimers(ctx, entry, replyTimeoutMs);
    ctx.log.debug(`telemetry subscription to ${contactKey} renewed: ${grant.grantedSecs}s`);
  } catch (err) {
    if (entry.retired) return;
    renewalFailed(ctx, entry, err, replyTimeoutMs);
  }
}

/** Cancel the telemetry subscription on a node (REQ_TYPE_UNSUBSCRIBE). Sent
 *  even when the session tracks none (e.g. after a reconnect), so a node
 *  still pushing from an earlier session can be stopped. Waits its turn
 *  behind any subscribe or renewal to the same contact still awaiting its
 *  reply. Auto-renewal stops when the request goes out; once the node
 *  acknowledges, the subscription is dropped, its push tag forgotten, and
 *  `telemetrySubscriptionEnded` fires with `'unsubscribed'`; push tags still
 *  guarded for the node (an earlier connection's or process's) are then
 *  guarded only for TELEMETRY_TAG_GUARD_MS more. Rejects with
 *  RangeError, before anything is queued, for a bad `replyTimeoutMs` (as
 *  subscribeTelemetry). Rejects with TelemetryNoReplyError (and keeps the
 *  subscription until it expires) when the node doesn't answer. Not gated
 *  on the companion's ver code: its reply is the one the companion waits
 *  for, which 1.17 delivers too.
 *  An abort before the request goes out changes nothing. */
export function unsubscribeTelemetry(
  ctx: FeatureContext,
  contactKey: string,
  callerOpts: UnsubscribeTelemetryOptions = {},
): Promise<void> {
  // Read once, as subscribeTelemetry does.
  const opts = { replyTimeoutMs: callerOpts.replyTimeoutMs, signal: callerOpts.signal };
  try {
    checkTimeoutMs('replyTimeoutMs', opts.replyTimeoutMs);
  } catch (err) {
    return Promise.reject(err);
  }
  if (opts.signal?.aborted) return Promise.reject(opts.signal.reason);
  const rt = ctx.rt.telemetrySubs;
  const generation = rt.generation;
  return runQueued(ctx, contactKey, opts.signal, async () => {
    assertGeneration(ctx, generation);
    const entry = rt.byContact.get(contactKey);
    if (entry) {
      entry.sub = { ...entry.sub, autoRenew: false };
      stopRenewal(entry);
    }
    await sendTelemetryReq(ctx, contactKey, 'unsubscribe', buildUnsubscribeReqData(), opts);
    assertGeneration(ctx, generation);
    // The node has dropped whatever lease it held for us, under any tag.
    rt.unansweredLeaseEnd.delete(contactKey);
    endGuardedPushLeases(ctx, contactKey);
    const current = rt.byContact.get(contactKey);
    if (current) endSubscription(ctx, current, 'unsubscribed', { dropRouting: true });
    else dropRouting(ctx, contactKey);
  });
}

/** The session's live subscription to `contactKey`, or null. */
export function getTelemetrySubscription(ctx: FeatureContext, contactKey: string): TelemetrySubscription | null {
  const entry = ctx.rt.telemetrySubs.byContact.get(contactKey);
  return entry ? snapshot(entry) : null;
}

/** Every live subscription the session tracks. */
export function listTelemetrySubscriptions(ctx: FeatureContext): TelemetrySubscription[] {
  return [...ctx.rt.telemetrySubs.byContact.values()].map(snapshot);
}
