import { Buffer } from 'node:buffer';
import { ADMIN_REPLY_TIMEOUT_MS } from '../model/timeouts';
import type { TelemetryPushLease, TelemetrySubscription, TelemetrySubscriptionEndReason } from '../model/types';
import { isPushTag, parseTelemetryPush } from '../protocol/telemetrySubscription';
import type { FeatureContext } from './feature';

// Per-session telemetry-subscription state and push routing. The
// subscribe / unsubscribe requests live in telemetrySubscriptions.ts; this
// half has no dependency on repeaterAdmin, so repeaterAdmin's
// PUSH_BINARY_RESPONSE handler can route pushes here without an import cycle.
//
// A push reaches us as a PUSH_BINARY_RESPONSE whose tag no request awaiter
// holds (companion_radio/MyMesh.cpp:748-762). It carries no sender key, so the
// push tag we chose at subscribe time is the only route back to the node.

/** One tracked subscription. `sub` is the public snapshot (copied out). */
export interface SubscriptionEntry {
  sub: TelemetrySubscription;
  pushTag: number;
  /** Seconds asked for on each (re)subscribe. */
  requestedSecs: number;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  renewTimer: ReturnType<typeof setTimeout> | null;
  /** The app's lock for renewals (`autoRenew: { acquire }`), called with
   *  `autoRenewThis` as `this`. Absent for `autoRenew: true` or off. */
  acquireRenewal?: AcquireRenewal;
  autoRenewThis?: unknown;
  /** Aborts a renewal still waiting on `acquireRenewal`. Null when none is. */
  renewAcquire: AbortController | null;
  /** Message of the last failed renewal. */
  lastError?: string;
  /** Set once the entry is no longer current (unsubscribed, replaced, ended),
   *  so a renewal still in flight doesn't reinstate it. */
  retired: boolean;
}

/** As `AutoRenewOptions.acquire` (features/telemetrySubscriptions). */
export type AcquireRenewal = (info: { contactKey: string; signal: AbortSignal }) => PromiseLike<() => void>;

export interface TelemetrySubsRuntime {
  /** Live subscriptions by contact key. A node keeps one subscription per
   *  client (its ACL entry's `extra.sensor`), so one per contact here too. */
  byContact: Map<string, SubscriptionEntry>;
  /** The push tag used with each contact. Outlives a lapsed subscription, so a
   *  late push still routes and a re-subscribe reuses the tag. */
  tagByContact: Map<string, number>;
  /** Push tag hex (wire byte order) → contact key. */
  contactByTag: Map<string, string>;
  /** Tail of each contact's operation queue. Subscribe, renew and
   *  unsubscribe for one contact run one at a time, each waiting for the
   *  previous one's reply (or timeout), so replies commit in the order the
   *  requests went out. Absent when nothing is queued for the contact. */
  queues: Map<string, Promise<void>>;
  /** Bumped by {@link resetTelemetrySubscriptions}. An operation started
   *  under an older generation (an earlier connection) commits nothing. */
  generation: number;
  /** The reason the last reset gave; stale operations reject with it. */
  resetReason: string;
  /** Tags that mark a login reply as really something else when they sit in
   *  its server-clock field (see {@link telemetryLoginImpostor}): push tags no
   *  longer routed, and the request tags of SUBSCRIBE / UNSUBSCRIBE requests
   *  awaiting their reply or recently given up on. Survives a reset: the node
   *  keeps pushing after a disconnect. Pruned once `until` passes. */
  guardTags: Map<string, GuardTag>;
  /** Contacts with a SUBSCRIBE or renewal on the air, which may extend the
   *  current lease when it answers. Holds back `'expired'` (see
   *  telemetrySubscriptions scheduleTimers). Valued by the operation's token. */
  subscribing: Map<string, object>;
  /** Time asked for by the SUBSCRIBE or renewal to each contact that is on
   *  the air or not yet committed. A node grants at most that, so if the link
   *  drops now it may push for that long from about now. */
  inFlightLeaseMs: Map<string, number>;
  /** Latest a node may keep pushing under the contact's routed tag for a
   *  lease no entry records: one from a SUBSCRIBE or renewal that got no
   *  reply (timed out or aborted; give-up time + time asked for), or an
   *  earlier connection's lease that a SUBSCRIBE under a fresh tag moved
   *  onto it without a grant (see telemetrySubscriptions subscribeNow). Kept
   *  until a reset, or an acknowledged unsubscribe. */
  unansweredLeaseEnd: Map<string, number>;
  /** When the last subscription to each contact that ended `'expired'`
   *  lapsed, while its tag is still routed: counted from the send, so the
   *  node's lease may outlast it by the request's transit time (covered by
   *  {@link TELEMETRY_TAG_GUARD_MS}). Lets {@link listTelemetryPushLeases}
   *  cover a push sent just before then (a disconnect guards the tag for the
   *  margin from now, which already does). Dropped with the routing, and by
   *  a reset. */
  expiredLeaseEnd: Map<string, number>;
  /** SUBSCRIBE / UNSUBSCRIBE requests per contact whose request tag the
   *  session can't be sure of yet (see {@link markTelemetryReqUnresolved}).
   *  Survives a reset: the node may still answer. */
  unresolvedReqs: Map<string, Set<UnresolvedReq>>;
  /** Sweeps `unresolvedReqs` after each RESP_SENT / RESP_ERR while any is
   *  left (a sentQueueListeners entry). */
  sweep?: () => void;
}

/** What a guarded tag was used for. */
export type GuardTagKind = 'push' | 'subscribe' | 'unsubscribe';

export interface GuardTag {
  contactKey: string;
  kind: GuardTagKind;
  /** Wall-clock ms the guard lapses at; Infinity while the request awaits
   *  its reply. */
  until: number;
}

/** How long a retired push tag, or the tag of a telemetry request that got no
 *  reply, stays guarded: long enough for a push or reply already crossing
 *  the mesh to arrive. */
export const TELEMETRY_TAG_GUARD_MS = 5 * 60_000;

export function createTelemetrySubsRuntime(): TelemetrySubsRuntime {
  return {
    byContact: new Map(),
    tagByContact: new Map(),
    contactByTag: new Map(),
    queues: new Map(),
    generation: 0,
    resetReason: 'disconnected',
    guardTags: new Map(),
    subscribing: new Map(),
    inFlightLeaseMs: new Map(),
    unansweredLeaseEnd: new Map(),
    expiredLeaseEnd: new Map(),
    unresolvedReqs: new Map(),
  };
}

/** A u32 tag as PUSH_BINARY_RESPONSE carries it: 4 bytes LE, lowercase hex. */
export function pushTagHexOf(tag: number): string {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, tag >>> 0, true);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** Route an unmatched PUSH_BINARY_RESPONSE. Returns true when the tag is a
 *  push tag this session handed out (the push is then emitted as
 *  `telemetryPush`). */
export function routeTelemetryPush(ctx: FeatureContext, tagHex: string, body: Buffer): boolean {
  const rt = ctx.rt.telemetrySubs;
  const contactKey = rt.contactByTag.get(tagHex.toLowerCase());
  if (contactKey === undefined) return false;
  const push = parseTelemetryPush(body);
  if (!push) {
    ctx.log.debug(`telemetry push from ${contactKey} too short (${body.length}B)`);
    return true;
  }
  ctx.events.emit('telemetryPush', {
    contactKey,
    pushTagHex: tagHex.toLowerCase(),
    timestamp: push.timestamp,
    receivedAt: Date.now(),
    payloadHex: push.payloadHex,
    fields: push.fields,
  });
  ctx.log.debug(`telemetry push from ${contactKey} fields=${push.fields.length}`);
  return true;
}

/** Guard `tagHex` (wire byte order) for `contactKey` until `until`. */
export function guardTag(ctx: FeatureContext, tagHex: string, guard: GuardTag): void {
  const map = ctx.rt.telemetrySubs.guardTags;
  const now = Date.now();
  for (const [hex, g] of map) if (g.until <= now) map.delete(hex);
  map.set(tagHex.toLowerCase(), guard);
}

/** A login reply whose server-clock field holds one of this session's
 *  telemetry tags for the replying node is not a login reply. The companion
 *  matches a pending login by the node's key prefix only
 *  (companion_radio/MyMesh.cpp onContactResponse), so whatever that node
 *  sends next takes the login's place: a push (push tag first), or the reply
 *  to a SUBSCRIBE / UNSUBSCRIBE (its request tag first; an UNSUBSCRIBE reply
 *  is all zeros after the tag, which reads as a guest login). Returns the
 *  contact and what the tag was, or undefined. Checks routed push tags, then
 *  guarded ones. */
export function telemetryLoginImpostor(
  ctx: FeatureContext,
  tagHex: string,
  pubKeyPrefixHex: string,
): { contactKey: string; kind: GuardTagKind } | undefined {
  const rt = ctx.rt.telemetrySubs;
  const hex = tagHex.toLowerCase();
  const routed = rt.contactByTag.get(hex);
  const guard = rt.guardTags.get(hex);
  const hit =
    routed !== undefined
      ? { contactKey: routed, kind: 'push' as const }
      : guard && guard.until > Date.now()
        ? { contactKey: guard.contactKey, kind: guard.kind }
        : undefined;
  if (!hit) return undefined;
  const publicKeyHex = ctx.state.getContact(hit.contactKey)?.publicKeyHex.toLowerCase();
  return publicKeyHex?.startsWith(pubKeyPrefixHex.toLowerCase()) ? hit : undefined;
}

// ---- Logins wait out telemetry requests of unknown tag ------------------
//
// A request's tag is learned only from its RESP_SENT, which carries no
// correlation id: the RESP_SENT queues (admin sends, DM sends, and typed
// RESP_SENT waiters such as a path discovery) credit it by
// write order. A RESP_SENT that is lost, late, or surplus puts the queues out
// of step, so a SUBSCRIBE / UNSUBSCRIBE may be credited another send's tag,
// or none, and its own goes unguarded. The node's reply would then pass as a
// login to that node if a login were pending when it arrived (see
// telemetryLoginImpostor). So a login to the node waits until the request's
// tag is certain, or for at most ADMIN_REPLY_TIMEOUT_MS after the request was
// written, by which time its reply has normally come and gone. A reply later
// than that may still pass as a login: an accepted risk.
//
// The tag is certain once the request has been credited a RESP_SENT and all
// three RESP_SENT queues have since emptied, with nothing out of step on the way
// (ReplyOrderRuntime.sentDisturbances unchanged since the request was
// written). Once every send has had a RESP_SENT and none went missing or
// spare, each had its own. A RESP_SENT that came while an older command's
// orphaned reply might still come counts as out of step
// (ReplyOrderRuntime.orphanedReplies), since it may be that one. A RESP_ERR
// doesn't count: it is routed across more queues than these, so it may be
// another command's, even an older one whose waiter timed out.

interface UnresolvedReq {
  /** When it stops holding back logins regardless. */
  until: number;
  /** `sentDisturbances` when the request was written. */
  disturbances: number;
  /** A RESP_SENT has been credited to it. */
  credited: boolean;
  /** A RESP_SENT credited to it may have been another send's. */
  doubtful: boolean;
}

/** What the request's RESP_SENT slot learned: see markTelemetryReqUnresolved. */
export interface TelemetryReqOutcome {
  /** A RESP_SENT was credited to it; `certain` false when it may be another
   *  send's (`replyMaybeTaken`, or it came after the wait timed out). */
  credited(certain: boolean): void;
}

/** A SUBSCRIBE / UNSUBSCRIBE to `contactKey` is about to be written. Logins
 *  to the contact wait until its tag is certain or ADMIN_REPLY_TIMEOUT_MS has
 *  passed (see untilTelemetryReqsResolved). A RESP_ERR never ends the wait:
 *  it may be an older command's late error, whose waiter (a lookup, an ack)
 *  is gone, with this request on the air. */
export function markTelemetryReqUnresolved(ctx: FeatureContext, contactKey: string): TelemetryReqOutcome {
  const rt = ctx.rt.telemetrySubs;
  sweepUnresolved(ctx);
  const req: UnresolvedReq = {
    until: Date.now() + ADMIN_REPLY_TIMEOUT_MS,
    disturbances: ctx.rt.replyOrder.sentDisturbances,
    credited: false,
    doubtful: false,
  };
  let reqs = rt.unresolvedReqs.get(contactKey);
  if (!reqs) {
    reqs = new Set();
    rt.unresolvedReqs.set(contactKey, reqs);
  }
  reqs.add(req);
  // Settle it as soon as the queues drain, not only when a login looks.
  rt.sweep ??= () => sweepUnresolved(ctx);
  ctx.rt.replyOrder.sentQueueListeners.add(rt.sweep);
  return {
    credited: (certain) => {
      req.credited = true;
      if (!certain) req.doubtful = true;
    },
  };
}

function isResolved(ctx: FeatureContext, req: UnresolvedReq): boolean {
  return (
    req.credited &&
    !req.doubtful &&
    req.disturbances === ctx.rt.replyOrder.sentDisturbances &&
    ctx.rt.adminCorr.adminSentQueue.length === 0 &&
    ctx.rt.dm.dmSendQueue.length === 0 &&
    ctx.rt.replyOrder.typedSentWaiters === 0
  );
}

/** Drop every resolved or lapsed request; stop listening once none is left. */
function sweepUnresolved(ctx: FeatureContext): void {
  const rt = ctx.rt.telemetrySubs;
  const now = Date.now();
  for (const [contactKey, reqs] of rt.unresolvedReqs) {
    for (const req of reqs) if (req.until <= now || isResolved(ctx, req)) reqs.delete(req);
    if (reqs.size === 0) rt.unresolvedReqs.delete(contactKey);
  }
  if (rt.unresolvedReqs.size === 0 && rt.sweep) ctx.rt.replyOrder.sentQueueListeners.delete(rt.sweep);
}

/** When the last unresolved telemetry request to `contactKey` stops holding
 *  back logins, or 0 when none does. */
function unresolvedUntil(ctx: FeatureContext, contactKey: string): number {
  sweepUnresolved(ctx);
  let until = 0;
  for (const req of ctx.rt.telemetrySubs.unresolvedReqs.get(contactKey) ?? []) until = Math.max(until, req.until);
  return until;
}

/** Whether a login to `contactKey` must wait for a telemetry request first. */
export function hasUnresolvedTelemetryReq(ctx: FeatureContext, contactKey: string): boolean {
  return unresolvedUntil(ctx, contactKey) > 0;
}

/** Resolve once no telemetry request to `contactKey` looks unresolved, or at
 *  `giveUpAt` (wall-clock ms) at the latest, or as soon as `signal` aborts
 *  (its timer and listener go with it). Never rejects. The state can
 *  change again before the caller resumes, so check
 *  {@link hasUnresolvedTelemetryReq} again in the turn that acts on it. */
export async function untilTelemetryReqsResolved(
  ctx: FeatureContext,
  contactKey: string,
  giveUpAt: number,
  signal?: AbortSignal,
): Promise<void> {
  const listeners = ctx.rt.replyOrder.sentQueueListeners;
  for (;;) {
    if (signal?.aborted) return;
    const until = Math.min(unresolvedUntil(ctx, contactKey), giveUpAt);
    const now = Date.now();
    if (until <= now) return;
    await new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        listeners.delete(wake);
        signal?.removeEventListener('abort', wake);
        resolve();
      };
      const timer = setTimeout(wake, until - now);
      listeners.add(wake);
      signal?.addEventListener('abort', wake, { once: true });
    });
  }
}

export function clearEntryTimers(entry: SubscriptionEntry): void {
  if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
  entry.expiryTimer = null;
  stopRenewal(entry);
}

/** Cancel a pending renewal: its timer, and any wait on the app's lock.
 *  The wait's signal aborts in a microtask, not here: the app's abort
 *  listeners must not run in the middle of the session's bookkeeping (one
 *  that calls `stop()` would otherwise tear the connection down under a
 *  subscribe about to commit). The renewal is already called off either
 *  way: it rechecks the entry before it sends. */
export function stopRenewal(entry: SubscriptionEntry): void {
  if (entry.renewTimer) clearTimeout(entry.renewTimer);
  entry.renewTimer = null;
  const pending = entry.renewAcquire;
  entry.renewAcquire = null;
  if (!pending) return;
  const reason = new Error(`telemetry subscription renewal for ${entry.sub.contactKey} cancelled`);
  queueMicrotask(() => pending.abort(reason));
}

/** Stop tracking `contactKey`'s subscription (if `entry` is still the current
 *  one) and emit `telemetrySubscriptionEnded`. Push routing is kept unless
 *  `dropRouting`. */
export function endSubscription(
  ctx: FeatureContext,
  entry: SubscriptionEntry,
  reason: TelemetrySubscriptionEndReason,
  opts: { dropRouting?: boolean } = {},
): void {
  const rt = ctx.rt.telemetrySubs;
  const { contactKey, pushTagHex } = entry.sub;
  entry.retired = true;
  clearEntryTimers(entry);
  if (rt.byContact.get(contactKey) === entry) rt.byContact.delete(contactKey);
  if (opts.dropRouting) dropRouting(ctx, contactKey);
  else if (reason === 'expired' && rt.tagByContact.has(contactKey)) {
    rt.expiredLeaseEnd.set(contactKey, Math.max(rt.expiredLeaseEnd.get(contactKey) ?? 0, entry.sub.expiresAt));
  }
  ctx.events.emit('telemetrySubscriptionEnded', {
    contactKey,
    pushTagHex,
    reason,
    ...(entry.lastError !== undefined ? { error: entry.lastError } : {}),
  });
}

/** Forget the push tag used with `contactKey`. It stays guarded against
 *  login replies until `guardUntil` (default {@link TELEMETRY_TAG_GUARD_MS}
 *  from now): a push sent before the node dropped the subscription may still
 *  be crossing the mesh. */
export function dropRouting(ctx: FeatureContext, contactKey: string, guardUntil?: number): void {
  const rt = ctx.rt.telemetrySubs;
  const tag = rt.tagByContact.get(contactKey);
  if (tag === undefined) return;
  rt.tagByContact.delete(contactKey);
  rt.expiredLeaseEnd.delete(contactKey);
  const hex = pushTagHexOf(tag);
  if (rt.contactByTag.get(hex) === contactKey) rt.contactByTag.delete(hex);
  guardTag(ctx, hex, { contactKey, kind: 'push', until: guardUntil ?? Date.now() + TELEMETRY_TAG_GUARD_MS });
}

/** The link dropped or the session stopped: end every subscription
 *  (`'disconnected'`) and stop routing all push tags. Operations still queued
 *  or awaiting a reply belong to the old connection: they reject with
 *  `reason` instead of committing, even when their reply was already in hand.
 *  The node keeps pushing until its lease runs out, so each tag stays guarded
 *  against login replies until then (plus {@link TELEMETRY_TAG_GUARD_MS}),
 *  counting leases a SUBSCRIBE or renewal may have started without its grant
 *  reaching us (lost, or still in flight). */
export function resetTelemetrySubscriptions(ctx: FeatureContext, reason = 'disconnected'): void {
  const rt = ctx.rt.telemetrySubs;
  rt.generation += 1;
  rt.resetReason = reason;
  const leaseEnd = new Map([...rt.byContact].map(([key, entry]) => [key, entry.sub.expiresAt]));
  for (const entry of [...rt.byContact.values()]) endSubscription(ctx, entry, 'disconnected');
  rt.byContact.clear();
  // Read after the events above (time included): a listener may have sent a
  // SUBSCRIBE.
  const now = Date.now();
  for (const [key, end] of rt.unansweredLeaseEnd) leaseEnd.set(key, Math.max(end, leaseEnd.get(key) ?? 0));
  for (const [key, ms] of rt.inFlightLeaseMs) leaseEnd.set(key, Math.max(now + ms, leaseEnd.get(key) ?? 0));
  for (const contactKey of [...rt.tagByContact.keys()]) {
    dropRouting(ctx, contactKey, Math.max(now, leaseEnd.get(contactKey) ?? now) + TELEMETRY_TAG_GUARD_MS);
  }
  rt.contactByTag.clear();
  rt.queues.clear();
  rt.subscribing.clear();
  rt.inFlightLeaseMs.clear();
  rt.unansweredLeaseEnd.clear();
  rt.expiredLeaseEnd.clear();
}

// ---- Leases across a restart --------------------------------------------
//
// A node keeps a subscription for its whole lease (up to 1 h on a repeater)
// whether or not the client that asked for it is still around. A new process
// starts with no record of the push tags its predecessor handed out, so a
// push under one of them, landing while a login to that node is pending,
// would pass as the login's reply (see telemetryLoginImpostor). The app
// carries the leases over: getTelemetryPushLeases() before it exits,
// guardTelemetryPushLeases() in the next session.

/** The latest a node may push under the tag routed for `contactKey`: the
 *  tracked lease, one that just expired, one a SUBSCRIBE or renewal may have
 *  started without its grant reaching us, or one an earlier connection's
 *  lease moved onto it. 0 when the session knows of none. */
function routedLeaseEnd(rt: TelemetrySubsRuntime, contactKey: string, now: number): number {
  const inFlight = rt.inFlightLeaseMs.get(contactKey);
  return Math.max(
    rt.byContact.get(contactKey)?.sub.expiresAt ?? 0,
    rt.expiredLeaseEnd.get(contactKey) ?? 0,
    rt.unansweredLeaseEnd.get(contactKey) ?? 0,
    inFlight !== undefined ? now + inFlight : 0,
  );
}

/** Every push tag a node may still be pushing under, or pushed under
 *  recently enough for the push to still be crossing the mesh: routed tags
 *  with a lease, and push tags guarded after an unsubscribe, a disconnect,
 *  or {@link guardTelemetryPushLeases}. One entry per tag. */
export function listTelemetryPushLeases(ctx: FeatureContext): TelemetryPushLease[] {
  const rt = ctx.rt.telemetrySubs;
  const now = Date.now();
  const byTag = new Map<string, TelemetryPushLease>();
  for (const [contactKey, tag] of rt.tagByContact) {
    const pushTagHex = pushTagHexOf(tag);
    const leaseEndsAt = routedLeaseEnd(rt, contactKey, now);
    if (leaseEndsAt > 0 && leaseEndsAt + TELEMETRY_TAG_GUARD_MS > now) {
      byTag.set(pushTagHex, { contactKey, pushTagHex, leaseEndsAt });
    }
  }
  for (const [pushTagHex, g] of rt.guardTags) {
    if (g.kind !== 'push' || !(g.until > now) || byTag.has(pushTagHex)) continue;
    byTag.set(pushTagHex, { contactKey: g.contactKey, pushTagHex, leaseEndsAt: g.until - TELEMETRY_TAG_GUARD_MS });
  }
  return [...byTag.values()];
}

/** Guard push tags an earlier session handed out (from
 *  {@link listTelemetryPushLeases}) against login replies until each lease
 *  ends, plus {@link TELEMETRY_TAG_GUARD_MS}, as a disconnect does for this
 *  session's own. A fresh push tag avoids them, and a subscribe to the node
 *  bounds what it may move onto the new tag by them. They are not routed:
 *  pushes under them don't fire `telemetryPush`. Leases already over (past
 *  the margin) and tags this session routes are skipped; a tag already
 *  guarded longer keeps its guard. Validates every entry before applying
 *  any: RangeError for a contact key that isn't a non-empty string, a tag
 *  that isn't 8 hex digits of a push tag (bit 31 set, as every tag the
 *  session hands out), or a lease end that isn't a finite number. */
export function guardTelemetryPushLeases(ctx: FeatureContext, leases: Iterable<TelemetryPushLease>): void {
  const valid: TelemetryPushLease[] = [];
  for (const lease of leases) {
    const { contactKey, pushTagHex, leaseEndsAt } = lease ?? ({} as Partial<TelemetryPushLease>);
    if (typeof contactKey !== 'string' || contactKey === '') {
      throw new RangeError(`telemetry push lease contactKey must be a non-empty string, got ${String(contactKey)}`);
    }
    if (
      typeof pushTagHex !== 'string' ||
      !/^[0-9a-f]{8}$/i.test(pushTagHex) ||
      !isPushTag(Buffer.from(pushTagHex, 'hex').readUInt32LE(0))
    ) {
      throw new RangeError(
        `telemetry push lease pushTagHex must be 8 hex digits of a push tag (bit 31 set), got ${String(pushTagHex)}`,
      );
    }
    if (typeof leaseEndsAt !== 'number' || !Number.isFinite(leaseEndsAt)) {
      throw new RangeError(`telemetry push lease leaseEndsAt must be a finite number, got ${String(leaseEndsAt)}`);
    }
    valid.push({ contactKey, pushTagHex: pushTagHex.toLowerCase(), leaseEndsAt });
  }
  const rt = ctx.rt.telemetrySubs;
  const now = Date.now();
  for (const { contactKey, pushTagHex, leaseEndsAt } of valid) {
    const until = leaseEndsAt + TELEMETRY_TAG_GUARD_MS;
    if (until <= now || rt.contactByTag.has(pushTagHex)) continue;
    const existing = rt.guardTags.get(pushTagHex);
    if (existing && existing.until >= until) continue;
    guardTag(ctx, pushTagHex, { contactKey, kind: 'push', until });
  }
}

/** The node acknowledged an UNSUBSCRIBE: it holds no lease for us any more,
 *  so push tags guarded for `contactKey` (an earlier connection's or
 *  session's) need cover only for a push already crossing the mesh. */
export function endGuardedPushLeases(ctx: FeatureContext, contactKey: string): void {
  const until = Date.now() + TELEMETRY_TAG_GUARD_MS;
  for (const g of ctx.rt.telemetrySubs.guardTags.values()) {
    if (g.kind === 'push' && g.contactKey === contactKey && g.until > until) g.until = until;
  }
}
