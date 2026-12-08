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
}

export function createTelemetrySubsRuntime(): TelemetrySubsRuntime {
  return { byContact: new Map(), tagByContact: new Map(), contactByTag: new Map() };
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

/** Forget the push tag used with `contactKey`. */
export function dropRouting(ctx: FeatureContext, contactKey: string): void {
  const rt = ctx.rt.telemetrySubs;
  const tag = rt.tagByContact.get(contactKey);
  if (tag === undefined) return;
  rt.tagByContact.delete(contactKey);
  const hex = pushTagHexOf(tag);
  if (rt.contactByTag.get(hex) === contactKey) rt.contactByTag.delete(hex);
}

/** The link dropped or the session stopped: end every subscription
 *  (`'disconnected'`) and forget all push tags. */
export function resetTelemetrySubscriptions(ctx: FeatureContext): void {
  const rt = ctx.rt.telemetrySubs;
  for (const entry of [...rt.byContact.values()]) endSubscription(ctx, entry, 'disconnected');
  rt.byContact.clear();
  rt.tagByContact.clear();
  rt.contactByTag.clear();
}
