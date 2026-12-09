import type { Buffer } from 'node:buffer';
import type { TelemetrySubscription, TelemetrySubscriptionEndReason } from '../model/types';
import { parseTelemetryPush } from '../protocol/telemetrySubscription';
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
  /** Message of the last failed renewal. */
  lastError?: string;
  /** Set once the entry is no longer current (unsubscribed, replaced, ended),
   *  so a renewal still in flight doesn't reinstate it. */
  retired: boolean;
}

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

export function clearEntryTimers(entry: SubscriptionEntry): void {
  if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
  if (entry.renewTimer) clearTimeout(entry.renewTimer);
  entry.expiryTimer = null;
  entry.renewTimer = null;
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
}
