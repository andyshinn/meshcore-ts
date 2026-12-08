import { TelemetrySubscribeRefusedError } from '../model/errors';
import type { TelemetrySubscription } from '../model/types';
import {
  buildSubscribeReqData,
  buildUnsubscribeReqData,
  parseSubscribeResponse,
  TELEM_SUBSCRIBE_MAX_SECS,
  type TelemetryMinDelta,
} from '../protocol/telemetrySubscription';
import type { FeatureContext } from './feature';
import { sendBinaryReq } from './repeaterAdmin';
import { clearEntryTimers, dropRouting, endSubscription, pushTagHexOf, type SubscriptionEntry } from './telemetryPushes';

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

/** How long before expiry an auto-renewal is attempted: 20 % of the granted
 *  time, at most 5 min (so a 1 h subscription renews at 55 min). */
const RENEW_LEAD_MAX_MS = 5 * 60_000;
/** Wait between renewal attempts after one fails, while time remains. */
export const TELEMETRY_RENEW_RETRY_MS = 30_000;

/** Options for {@link subscribeTelemetry}. */
export interface SubscribeTelemetryOptions {
  /** Values to watch; the node pushes when any of them moves by more than its
   *  delta. Must encode to 3..14 bytes (1 to ~4 entries). */
  minDeltas: readonly TelemetryMinDelta[];
  /** Requested lifetime in seconds. Default and repeater maximum:
   *  `TELEM_SUBSCRIBE_MAX_SECS` (3600). */
  timeoutSecs?: number;
  /** Re-subscribe automatically shortly before expiry. Default false. */
  autoRenew?: boolean;
  /** How long to wait for the node's reply. Default `ADMIN_REPLY_TIMEOUT_MS`. */
  replyTimeoutMs?: number;
  /** Abort the wait (see `BinaryRequestOptions.signal`). */
  signal?: AbortSignal;
}

/** Options for {@link unsubscribeTelemetry}. */
export interface UnsubscribeTelemetryOptions {
  replyTimeoutMs?: number;
  signal?: AbortSignal;
}

function snapshot(entry: SubscriptionEntry): TelemetrySubscription {
  return { ...entry.sub, minDeltas: entry.sub.minDeltas.map((d) => ({ ...d })) };
}

/** A fresh push tag with bit 31 set (see `isPushTag`), unused in this session. */
function newPushTag(ctx: FeatureContext): number {
  const used = ctx.rt.telemetrySubs.contactByTag;
  for (;;) {
    const tag = (0x80000000 | Math.floor(Math.random() * 0x80000000)) >>> 0;
    if (!used.has(pushTagHexOf(tag))) return tag;
  }
}

/** Send one SUBSCRIBE for `contactKey` with `pushTag`; resolve the grant. */
async function requestSubscription(
  ctx: FeatureContext,
  contactKey: string,
  pushTag: number,
  timeoutSecs: number,
  minDeltas: readonly TelemetryMinDelta[],
  opts: { replyTimeoutMs?: number; signal?: AbortSignal },
): Promise<{ grantedSecs: number; scopeName: string }> {
  const reqData = buildSubscribeReqData({ pushTag, timeoutSecs, minDeltas });
  const body = await sendBinaryReq(ctx, contactKey, reqData, { timeoutMs: opts.replyTimeoutMs, signal: opts.signal });
  const resp = parseSubscribeResponse(body);
  if (!resp || resp.grantedSecs === 0) throw new TelemetrySubscribeRefusedError(contactKey);
  return resp;
}

/** Subscribe to telemetry pushes from a repeater (firmware 1.19+) or sensor
 *  (1.18+) the session is logged in to with the read-only role or higher.
 *  Resolves the granted subscription; pushes then arrive as `telemetryPush`
 *  events. Subscribing again to the same contact replaces the subscription
 *  (same push tag, new deltas and lifetime).
 *
 *  Rejects with RangeError for min deltas the node would refuse,
 *  TelemetrySubscribeRefusedError when the node answers with a 0 lifetime,
 *  and a timeout error when it doesn't answer: a guest login, or firmware
 *  without subscriptions (repeaters before 1.19), gets no reply at all. */
export async function subscribeTelemetry(
  ctx: FeatureContext,
  contactKey: string,
  opts: SubscribeTelemetryOptions,
): Promise<TelemetrySubscription> {
  const rt = ctx.rt.telemetrySubs;
  const timeoutSecs = opts.timeoutSecs ?? TELEM_SUBSCRIBE_MAX_SECS;
  const minDeltas = opts.minDeltas.map((d) => ({ channel: d.channel, type: d.type, delta: d.delta }));
  const existingTag = rt.tagByContact.get(contactKey);
  const pushTag = existingTag ?? newPushTag(ctx);
  // Validate before anything goes on the air or into the routing table.
  buildSubscribeReqData({ pushTag, timeoutSecs, minDeltas });
  // Route the tag before sending: if the reply is lost but the node accepted,
  // its pushes still find us.
  const tagHex = pushTagHexOf(pushTag);
  rt.tagByContact.set(contactKey, pushTag);
  rt.contactByTag.set(tagHex, contactKey);

  let grant: { grantedSecs: number; scopeName: string };
  try {
    grant = await requestSubscription(ctx, contactKey, pushTag, timeoutSecs, minDeltas, opts);
  } catch (err) {
    // An explicit refusal means the node holds no subscription under a tag
    // minted just now, so don't keep routing it. (A timeout keeps the route:
    // the node may have accepted and only the reply was lost.)
    if (err instanceof TelemetrySubscribeRefusedError && existingTag === undefined) dropRouting(ctx, contactKey);
    throw err;
  }
  const previous = rt.byContact.get(contactKey);
  if (previous) {
    previous.retired = true;
    clearEntryTimers(previous);
  }
  const now = Date.now();
  const entry: SubscriptionEntry = {
    sub: {
      contactKey,
      pushTagHex: tagHex,
      grantedSecs: grant.grantedSecs,
      scopeName: grant.scopeName,
      subscribedAt: now,
      expiresAt: now + grant.grantedSecs * 1000,
      autoRenew: opts.autoRenew ?? false,
      minDeltas,
    },
    pushTag,
    requestedSecs: timeoutSecs,
    expiryTimer: null,
    renewTimer: null,
    retired: false,
  };
  rt.byContact.set(contactKey, entry);
  scheduleTimers(ctx, entry, opts.replyTimeoutMs);
  ctx.log.debug(
    `telemetry subscription to ${contactKey}: ${grant.grantedSecs}s scope="${grant.scopeName}" tag=${tagHex}` +
      `${entry.sub.autoRenew ? ' (auto-renew)' : ''}`,
  );
  return snapshot(entry);
}

function scheduleTimers(ctx: FeatureContext, entry: SubscriptionEntry, replyTimeoutMs: number | undefined): void {
  clearEntryTimers(entry);
  const now = Date.now();
  entry.expiryTimer = setTimeout(
    () => {
      if (!entry.retired) endSubscription(ctx, entry, 'expired');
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
    void renew(ctx, entry, replyTimeoutMs);
  }, delayMs);
}

async function renew(ctx: FeatureContext, entry: SubscriptionEntry, replyTimeoutMs?: number): Promise<void> {
  if (entry.retired) return;
  const { contactKey } = entry.sub;
  try {
    const grant = await requestSubscription(ctx, contactKey, entry.pushTag, entry.requestedSecs, entry.sub.minDeltas, {
      replyTimeoutMs,
    });
    if (entry.retired) return;
    const now = Date.now();
    entry.sub = {
      ...entry.sub,
      grantedSecs: grant.grantedSecs,
      scopeName: grant.scopeName,
      subscribedAt: now,
      expiresAt: now + grant.grantedSecs * 1000,
    };
    delete entry.lastError;
    scheduleTimers(ctx, entry, replyTimeoutMs);
    ctx.log.debug(`telemetry subscription to ${contactKey} renewed: ${grant.grantedSecs}s`);
  } catch (err) {
    if (entry.retired) return;
    entry.lastError = (err as Error).message;
    ctx.log.debug(`telemetry subscription renewal for ${contactKey} failed: ${entry.lastError}`);
    // A refused renewal leaves the node's existing subscription untouched
    // (firmware only overwrites on success), so retry while it lasts.
    if (Date.now() + TELEMETRY_RENEW_RETRY_MS < entry.sub.expiresAt) {
      scheduleRenewal(ctx, entry, TELEMETRY_RENEW_RETRY_MS, replyTimeoutMs);
    }
  }
}

/** Cancel the telemetry subscription on a node (REQ_TYPE_UNSUBSCRIBE). Sent
 *  even when the session tracks none (e.g. after a reconnect), so a node
 *  still pushing from an earlier session can be stopped. Auto-renewal stops at
 *  once; once the node acknowledges, the subscription is dropped, its push
 *  tag forgotten, and `telemetrySubscriptionEnded` fires with
 *  `'unsubscribed'`. Rejects (and keeps the subscription until it expires)
 *  when the node doesn't answer. */
export async function unsubscribeTelemetry(
  ctx: FeatureContext,
  contactKey: string,
  opts: UnsubscribeTelemetryOptions = {},
): Promise<void> {
  const rt = ctx.rt.telemetrySubs;
  const entry = rt.byContact.get(contactKey);
  if (entry) {
    entry.sub = { ...entry.sub, autoRenew: false };
    if (entry.renewTimer) clearTimeout(entry.renewTimer);
    entry.renewTimer = null;
  }
  await sendBinaryReq(ctx, contactKey, buildUnsubscribeReqData(), { timeoutMs: opts.replyTimeoutMs, signal: opts.signal });
  const current = rt.byContact.get(contactKey);
  if (current) endSubscription(ctx, current, 'unsubscribed', { dropRouting: true });
  else dropRouting(ctx, contactKey);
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
