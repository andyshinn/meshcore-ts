import { Buffer } from 'node:buffer';
import { TELEMETRY_PUSH_GRACE_MS } from '../model/timeouts';
import type { TelemetrySubscription, TelemetrySubscriptionEndReason } from '../model/types';
import { parseTelemetryPush, type SubscribeReply } from '../protocol/telemetrySubscription';
import type { FeatureContext } from './feature';

// Local bookkeeping for telemetry subscriptions (REQ_TYPE_SUBSCRIBE). The
// requests themselves are sent from repeaterAdmin.ts; this module owns the
// per-contact state and routes the unsolicited pushes.
//
// A push reaches the app as an UNMATCHED PUSH_BINARY_RESPONSE: the companion
// forwards `[push_tag u32][timestamp u32][LPP]` with no sender key, so the push
// tag is the only way to tell who sent it. Request tags (RESP_SENT) are the
// companion's RTC time; push tags are drawn from 0x80000000.. (year 2038+) so
// the two ranges can't meet, and tag-matched request awaiters are always
// offered the frame first (see repeaterAdmin's BINARY_RESPONSE handler).
//
// The node keeps ONE subscription per client (its ACL entry), and its SUBSCRIBE
// handler stores the new push tag before validating the rest, so even a
// refused renewal re-tags a live subscription. Each contact therefore keeps
// the last two tags it was sent: the newest (what the node now uses) and the
// one before (pushes already in flight).

interface ContactSubscription {
  contactKey: string;
  /** The granted subscription; null until the first grant arrives. */
  active: TelemetrySubscription | null;
  /** Push tags this contact's pushes may carry, oldest first (at most 2). */
  tags: number[];
  /** SUBSCRIBE requests still waiting for their reply. */
  pending: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface TelemetrySubsRuntime {
  byContact: Map<string, ContactSubscription>;
  /** push tag → contact key */
  byTag: Map<number, string>;
}

export function createTelemetrySubsRuntime(): TelemetrySubsRuntime {
  return { byContact: new Map(), byTag: new Map() };
}

/** Lowest push tag the library picks: above any plausible RTC-time request tag. */
const PUSH_TAG_MIN = 0x80000000;

/** A fresh random push tag, unused by any tracked subscription. */
export function newPushTag(ctx: FeatureContext): number {
  for (;;) {
    const tag = PUSH_TAG_MIN + Math.floor(Math.random() * PUSH_TAG_MIN);
    if (!ctx.rt.telemSubs.byTag.has(tag)) return tag;
  }
}

/** True when `tag` already belongs to a subscription with another contact. */
export function pushTagInUseElsewhere(ctx: FeatureContext, tag: number, contactKey: string): boolean {
  const owner = ctx.rt.telemSubs.byTag.get(tag);
  return owner !== undefined && owner !== contactKey;
}

/** Handle for one SUBSCRIBE in flight; pass it to {@link completeSubscribe}. */
export interface SubscribeTicket {
  record: ContactSubscription;
  pushTag: number;
}

/** Record a SUBSCRIBE about to go out, so a push that overtakes the reply (the
 *  node sends pushes with no delay, the reply after one) is still routed. */
export function beginSubscribe(ctx: FeatureContext, contactKey: string, pushTag: number): SubscribeTicket {
  const subs = ctx.rt.telemSubs;
  let record = subs.byContact.get(contactKey);
  if (!record) {
    record = { contactKey, active: null, tags: [], pending: 0, timer: null };
    subs.byContact.set(contactKey, record);
  }
  record.pending += 1;
  record.tags = record.tags.filter((t) => t !== pushTag);
  record.tags.push(pushTag);
  subs.byTag.set(pushTag, contactKey);
  while (record.tags.length > 2) {
    const old = record.tags.shift();
    if (old !== undefined && subs.byTag.get(old) === contactKey) subs.byTag.delete(old);
  }
  return { record, pushTag };
}

/** Settle a SUBSCRIBE: `reply` is the node's answer, or null when the request
 *  failed (no reply, aborted, refused by the radio). Returns the subscription
 *  now tracked for the contact, or null when none is. */
export function completeSubscribe(
  ctx: FeatureContext,
  ticket: SubscribeTicket,
  reply: SubscribeReply | null,
): TelemetrySubscription | null {
  const { record, pushTag } = ticket;
  // Unsubscribed (or the session stopped) while the reply was on its way: the
  // node handles the later UNSUBSCRIBE after this SUBSCRIBE, so nothing is live.
  if (ctx.rt.telemSubs.byContact.get(record.contactKey) !== record) return null;
  record.pending -= 1;
  if (reply?.granted) {
    const active: TelemetrySubscription = {
      contactKey: record.contactKey,
      pushTag,
      expirySecs: reply.expirySecs,
      expiresAt: Date.now() + reply.expirySecs * 1000,
      scope: reply.scope ?? '',
    };
    record.active = active;
    if (record.timer) clearTimeout(record.timer);
    record.timer = setTimeout(
      () => endSubscription(ctx, record.contactKey, 'expired'),
      reply.expirySecs * 1000 + TELEMETRY_PUSH_GRACE_MS,
    );
    return active;
  }
  // Refused or failed. A live subscription keeps running on the node (now
  // under this tag, which stays routed); with none, forget the contact.
  if (!record.active && record.pending === 0) dropRecord(ctx, record);
  return record.active;
}

/** Stop tracking a contact's subscription. Emits `telemetrySubscriptionEnded`
 *  when one had been granted. Returns whether anything was tracked. */
export function endSubscription(ctx: FeatureContext, contactKey: string, reason: TelemetrySubscriptionEndReason): boolean {
  const record = ctx.rt.telemSubs.byContact.get(contactKey);
  if (!record) return false;
  dropRecord(ctx, record);
  if (record.active) ctx.events.emit('telemetrySubscriptionEnded', { contactKey, reason });
  return true;
}

function dropRecord(ctx: FeatureContext, record: ContactSubscription): void {
  const subs = ctx.rt.telemSubs;
  if (record.timer) clearTimeout(record.timer);
  record.timer = null;
  for (const tag of record.tags) if (subs.byTag.get(tag) === record.contactKey) subs.byTag.delete(tag);
  if (subs.byContact.get(record.contactKey) === record) subs.byContact.delete(record.contactKey);
}

/** The granted subscription tracked for a contact, if any. */
export function getSubscription(ctx: FeatureContext, contactKey: string): TelemetrySubscription | null {
  return ctx.rt.telemSubs.byContact.get(contactKey)?.active ?? null;
}

/** Every granted subscription being tracked. */
export function listSubscriptions(ctx: FeatureContext): TelemetrySubscription[] {
  const out: TelemetrySubscription[] = [];
  for (const record of ctx.rt.telemSubs.byContact.values()) if (record.active) out.push(record.active);
  return out;
}

/** Offer an unmatched PUSH_BINARY_RESPONSE to the subscriptions. Emits
 *  `telemetryPush` and returns true when its tag belongs to one; false leaves
 *  the frame to the caller. */
export function routeTelemetryPush(ctx: FeatureContext, tagHex: string, body: Buffer): boolean {
  if (tagHex.length !== 8) return false;
  const pushTag = Buffer.from(tagHex, 'hex').readUInt32LE(0);
  const contactKey = ctx.rt.telemSubs.byTag.get(pushTag);
  if (contactKey === undefined) return false;
  const push = parseTelemetryPush(body);
  if (!push) {
    ctx.log.warn(`telemetry push for ${contactKey} too short (${body.length}B), dropped`);
    return true;
  }
  ctx.events.emit('telemetryPush', {
    contactKey,
    pushTag,
    timestamp: push.timestamp,
    receivedAt: Date.now(),
    payloadHex: push.lpp.toString('hex'),
    fields: push.fields,
  });
  ctx.log.debug(`telemetry push from ${contactKey} tag=${tagHex} fields=${push.fields.length}`);
  return true;
}

/** Drop every subscription (session stop). Remote nodes keep pushing until
 *  their subscriptions expire; those pushes are no longer routed. */
export function resetTelemetrySubscriptions(ctx: FeatureContext): void {
  for (const contactKey of [...ctx.rt.telemSubs.byContact.keys()]) endSubscription(ctx, contactKey, 'stopped');
}
