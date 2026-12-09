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
// companion's RTC time; push tags are kept at least ~17 years (2^29 s) away
// from the radio's clock in the u32 space so the two can't meet, and
// tag-matched request awaiters are always offered the frame first (see
// repeaterAdmin's BINARY_RESPONSE handler).
//
// The node keeps ONE subscription per client (its ACL entry) and handles
// SUBSCRIBEs in request-timestamp order (it drops a REQ older than the last one
// it handled). Its SUBSCRIBE handler stores the new push tag BEFORE validating
// the rest, and a refusal leaves the previous expiry, scope and deltas alone
// (simple_sensor/SensorMesh.cpp:280-307, simple_repeater/MyMesh.cpp:464-490).
// So the node's state is two things that move separately:
//   - the grant (expiry/scope/deltas): from the newest GRANTED request;
//   - the push tag: from the newest request of either outcome.
// Replies can arrive out of order, so each request gets a per-contact sequence
// number, and each of the two parts only moves forward.
//
// Push tags routed to a contact: the node's current tag (`liveTag`), the one
// before it (pushes already in flight), every SUBSCRIBE still in flight, and
// the tags of up to two requests newer than `liveTag` that may have reached
// the node but whose reply never came.

interface ContactSubscription {
  contactKey: string;
  /** The granted subscription; null until the first grant arrives. */
  active: TelemetrySubscription | null;
  /** Sequence number for the next SUBSCRIBE to this contact. */
  nextSeq: number;
  /** Sequence of the newest granted reply applied (0 = none). */
  grantSeq: number;
  /** Sequence of the newest reply of either kind applied (0 = none). */
  tagSeq: number;
  /** The push tag the node uses, as of the newest applied reply. */
  liveTag: number | null;
  /** The live tag before that. */
  prevTag: number | null;
  /** SUBSCRIBEs waiting for their reply: seq → push tag. */
  pending: Map<number, number>;
  /** Requests that may have reached the node with no reply: seq → push tag (≤ 2, newest kept). */
  maybe: Map<number, number>;
  /** Tags currently in `byTag` for this contact. */
  routed: Set<number>;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface TelemetrySubsRuntime {
  byContact: Map<string, ContactSubscription>;
  /** push tag → contact key */
  byTag: Map<number, string>;
  /** The newest request tag the radio issued (RESP_SENT of a binary/anon/status
   *  request): the companion takes these from its RTC, so this tracks its clock. */
  lastRequestTag: number | null;
}

export function createTelemetrySubsRuntime(): TelemetrySubsRuntime {
  return { byContact: new Map(), byTag: new Map(), lastRequestTag: null };
}

/** How far (circularly, in the u32 space) a push tag must be from the radio's
 *  clock. The companion tags its own requests with its RTC time
 *  (BaseChatMesh::sendRequest: `getCurrentTimeUnique()`), so request tags sit
 *  just at or above "now". 2^29 s is ~17 years either side. */
export const PUSH_TAG_MIN_CLOCK_DISTANCE = 2 ** 29;

const U32 = 2 ** 32;

/** Best estimate of the radio's clock in unix seconds: the newest request tag
 *  it issued, else the host clock. */
export function radioClockEstimate(ctx: FeatureContext): number {
  return ctx.rt.telemSubs.lastRequestTag ?? Math.floor(Date.now() / 1000);
}

/** Record a request tag the radio just issued (RESP_SENT). */
export function noteRequestTag(ctx: FeatureContext, tagHex: string): void {
  if (tagHex.length !== 8) return;
  const tag = Buffer.from(tagHex, 'hex').readUInt32LE(0);
  const subs = ctx.rt.telemSubs;
  subs.lastRequestTag = tag;
  const owner = subs.byTag.get(tag);
  if (owner !== undefined) {
    ctx.log.warn(
      `request tag ${tagHex} equals a push tag of ${owner}'s telemetry subscription: a push may be taken for its reply`,
    );
  }
}

/** Circular distance between two u32 values. */
function u32Distance(a: number, b: number): number {
  const d = Math.abs(a - b) % U32;
  return Math.min(d, U32 - d);
}

/** True when `tag` is far enough from the radio's clock to never be one of its request tags. */
export function pushTagClearOfClock(ctx: FeatureContext, tag: number): boolean {
  return u32Distance(tag, radioClockEstimate(ctx)) >= PUSH_TAG_MIN_CLOCK_DISTANCE;
}

/** A fresh random push tag on the far side of the u32 space from the radio's
 *  clock (now + 2^31 ± 2^30), unused by any tracked subscription. */
export function newPushTag(ctx: FeatureContext): number {
  const opposite = radioClockEstimate(ctx) + 2 ** 31;
  for (;;) {
    const tag = (opposite - 2 ** 30 + Math.floor(Math.random() * 2 ** 31)) % U32;
    // 0 is reserved (the companion's idle pending_telemetry; see subscribeTelemetry).
    if (tag !== 0 && !ctx.rt.telemSubs.byTag.has(tag)) return tag;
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

/** How a SUBSCRIBE ended: the node's reply, or a failure. `mayHaveReachedNode`
 *  is false only when the request certainly never left the radio (aborted
 *  before it was written, or refused by the radio with RESP_ERR). */
export type SubscribeOutcome = { reply: SubscribeReply } | { failed: true; mayHaveReachedNode: boolean };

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
      grantSeq: 0,
      tagSeq: 0,
      liveTag: null,
      prevTag: null,
      pending: new Map(),
      maybe: new Map(),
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
    applyReply(ctx, record, seq, pushTag, outcome.reply);
  } else if (outcome.mayHaveReachedNode && seq > record.tagSeq) {
    record.maybe.set(seq, pushTag);
    for (const old of [...record.maybe.keys()].sort((a, b) => a - b).slice(0, -2)) record.maybe.delete(old);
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
  // The tag: every reply carries the node's tag as of its request.
  if (seq > record.tagSeq) {
    record.tagSeq = seq;
    if (record.liveTag !== pushTag) {
      record.prevTag = record.liveTag;
      record.liveTag = pushTag;
    }
    // Lost requests older than this one are superseded on the node.
    for (const s of [...record.maybe.keys()]) if (s < seq) record.maybe.delete(s);
    if (record.active) record.active = { ...record.active, pushTag: record.liveTag ?? pushTag };
  }
  // The grant: only a newer GRANTED reply replaces it; a refusal leaves the
  // node's expiry, scope and deltas as they were.
  if (reply.granted && seq > record.grantSeq) {
    record.grantSeq = seq;
    record.active = {
      contactKey: record.contactKey,
      pushTag: record.liveTag ?? pushTag,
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
  }
}

/** Point `byTag` at exactly the tags this contact's pushes may carry. */
function syncTags(ctx: FeatureContext, record: ContactSubscription): void {
  const subs = ctx.rt.telemSubs;
  const want = new Set<number>(record.maybe.values());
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
