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
// companion's RTC time; push tags must be ≥ 0x80000000 (year 2038+) so the two
// ranges can't meet, and tag-matched request awaiters are always offered the
// frame first (see repeaterAdmin's BINARY_RESPONSE handler).
//
// The node keeps ONE subscription per client (its ACL entry) and applies
// SUBSCRIBEs in request-timestamp order (it drops a REQ older than the last one
// it handled). Its SUBSCRIBE handler stores the new push tag before validating
// the rest, so even a refused renewal re-tags a live subscription. Replies can
// still arrive out of order, so each request gets a per-contact sequence number
// and only a reply newer than the last one applied changes the state.
//
// Push tags routed to a contact: the tag the node uses now (`liveTag`), the one
// before it (pushes already in flight), every SUBSCRIBE still in flight, and
// the tags of up to two recent requests that went on the air but whose reply
// never came (the node may have taken them).

interface ContactSubscription {
  contactKey: string;
  /** The granted subscription; null until the first grant arrives. */
  active: TelemetrySubscription | null;
  /** Sequence number for the next SUBSCRIBE to this contact. */
  nextSeq: number;
  /** Sequence of the newest SUBSCRIBE whose reply was applied (0 = none). */
  appliedSeq: number;
  /** The push tag the node uses, as of the newest applied reply. */
  liveTag: number | null;
  /** The live tag before that. */
  prevTag: number | null;
  /** SUBSCRIBEs waiting for their reply: seq → push tag. */
  pending: Map<number, number>;
  /** Tags of requests that went on the air with no reply, newest last (≤ 2). */
  maybeTags: number[];
  /** Tags currently in `byTag` for this contact. */
  routed: Set<number>;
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

/** Lowest push tag allowed. The companion tags requests with its RTC time
 *  (BaseChatMesh::sendRequest), which stays below this until 2038, so a push
 *  tag from here up can't be mistaken for a request reply or vice versa. */
export const PUSH_TAG_MIN = 0x80000000;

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
  seq: number;
  pushTag: number;
}

/** How a SUBSCRIBE ended: the node's reply, or a failure. `onAir` says whether
 *  the radio had reported the request sent (RESP_SENT), so the node may have
 *  taken it even though no reply came. */
export type SubscribeOutcome = { reply: SubscribeReply } | { failed: true; onAir: boolean };

/** Record a SUBSCRIBE about to go out, so a push that overtakes the reply (the
 *  node sends pushes with no delay, the reply after one) is still routed. */
export function beginSubscribe(ctx: FeatureContext, contactKey: string, pushTag: number): SubscribeTicket {
  const subs = ctx.rt.telemSubs;
  let record = subs.byContact.get(contactKey);
  if (!record) {
    record = {
      contactKey,
      active: null,
      nextSeq: 1,
      appliedSeq: 0,
      liveTag: null,
      prevTag: null,
      pending: new Map(),
      maybeTags: [],
      routed: new Set(),
      timer: null,
    };
    subs.byContact.set(contactKey, record);
  }
  const seq = record.nextSeq++;
  record.pending.set(seq, pushTag);
  syncTags(ctx, record);
  return { record, seq, pushTag };
}

/** Settle a SUBSCRIBE. Returns the subscription now tracked for the contact,
 *  or null when none is. */
export function completeSubscribe(
  ctx: FeatureContext,
  ticket: SubscribeTicket,
  outcome: SubscribeOutcome,
): TelemetrySubscription | null {
  const { record, seq, pushTag } = ticket;
  // Unsubscribed (or the session stopped) while the reply was on its way: the
  // node handles the later UNSUBSCRIBE after this SUBSCRIBE, so nothing is live.
  if (ctx.rt.telemSubs.byContact.get(record.contactKey) !== record) return null;
  record.pending.delete(seq);
  if ('reply' in outcome) {
    // A reply older than one already applied describes a state the node has
    // since replaced: leave the newer state alone.
    if (seq > record.appliedSeq) applyReply(ctx, record, seq, pushTag, outcome.reply);
  } else if (outcome.onAir) {
    record.maybeTags = [...record.maybeTags.filter((t) => t !== pushTag), pushTag].slice(-2);
  }
  if (!record.active && record.pending.size === 0) dropRecord(ctx, record);
  else syncTags(ctx, record);
  return record.active;
}

function applyReply(
  ctx: FeatureContext,
  record: ContactSubscription,
  seq: number,
  pushTag: number,
  reply: SubscribeReply,
): void {
  record.appliedSeq = seq;
  if (record.liveTag !== pushTag) {
    record.prevTag = record.liveTag;
    record.liveTag = pushTag;
  }
  // The node now knows this tag, so the guesses from earlier lost replies are moot.
  record.maybeTags = [];
  if (reply.granted) {
    record.active = {
      contactKey: record.contactKey,
      pushTag,
      expirySecs: reply.expirySecs,
      expiresAt: Date.now() + reply.expirySecs * 1000,
      scope: reply.scope ?? '',
    };
    if (record.timer) clearTimeout(record.timer);
    const timer = setTimeout(
      () => endSubscription(ctx, record.contactKey, 'expired'),
      reply.expirySecs * 1000 + TELEMETRY_PUSH_GRACE_MS,
    );
    // Don't hold a Node process open just to expire a subscription.
    (timer as { unref?: () => void }).unref?.();
    record.timer = timer;
  } else if (record.active) {
    // A refusal still re-tagged the live subscription on the node.
    record.active = { ...record.active, pushTag };
  }
}

/** Point `byTag` at exactly the tags this contact's pushes may carry. */
function syncTags(ctx: FeatureContext, record: ContactSubscription): void {
  const subs = ctx.rt.telemSubs;
  const want = new Set<number>(record.maybeTags);
  for (const tag of record.pending.values()) want.add(tag);
  if (record.prevTag !== null) want.add(record.prevTag);
  if (record.liveTag !== null) want.add(record.liveTag);
  for (const tag of record.routed) {
    if (!want.has(tag) && subs.byTag.get(tag) === record.contactKey) subs.byTag.delete(tag);
  }
  for (const tag of want) subs.byTag.set(tag, record.contactKey);
  record.routed = want;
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
  for (const tag of record.routed) if (subs.byTag.get(tag) === record.contactKey) subs.byTag.delete(tag);
  record.routed = new Set();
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
