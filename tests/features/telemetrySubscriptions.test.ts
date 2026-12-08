import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { directMessagesFeature } from '../../src/features/directMessages';
import type { FeatureContext } from '../../src/features/feature';
import { registerAdminHooks, repeaterAdminFeature } from '../../src/features/repeaterAdmin';
import { pushTagHexOf, resetTelemetrySubscriptions } from '../../src/features/telemetryPushes';
import {
  getTelemetrySubscription,
  listTelemetrySubscriptions,
  subscribeTelemetry,
  TELEMETRY_RENEW_RETRY_MS,
  unsubscribeTelemetry,
} from '../../src/features/telemetrySubscriptions';
import { TelemetrySubscribeRefusedError } from '../../src/model/errors';
import { ADMIN_REPLY_TIMEOUT_MS } from '../../src/model/timeouts';
import type { TelemetryPushEvent, TelemetrySubscriptionEndedEvent } from '../../src/model/types';
import { PUSH, REQ_TYPE } from '../../src/protocol/codes';
import { LPP_TYPE } from '../../src/protocol/telemetrySubscription';
import { addContact, makeFeatureCtx, PK } from '../support/featureCtx';

const KEY = `c:${PK}`;
const DELTAS = [{ channel: 1, type: LPP_TYPE.VOLTAGE, delta: 0.05 }];

afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  const h = makeFeatureCtx();
  addContact(h.state, { kind: 'repeater', name: 'Hilltop' });
  registerAdminHooks(h.ctx);
  const pushes: TelemetryPushEvent[] = [];
  const ended: TelemetrySubscriptionEndedEvent[] = [];
  h.events.on('telemetryPush', (p) => pushes.push(p));
  h.events.on('telemetrySubscriptionEnded', (e) => ended.push(e));
  return { ...h, pushes, ended };
}

let nextTag = 0x6a000000;
/** Answer the newest request: RESP_SENT with a fresh request tag, then
 *  PUSH_BINARY_RESPONSE carrying `body` under that tag. */
function answer(ctx: FeatureContext, body: Buffer): void {
  const tag = Buffer.alloc(4);
  tag.writeUInt32LE(nextTag++, 0);
  const sent = Buffer.alloc(10);
  sent[0] = 0x06;
  tag.copy(sent, 2);
  directMessagesFeature.handle(0x06, sent, ctx);
  repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResponse(tag.toString('hex'), body), ctx);
}

/** Only the RESP_SENT: the node never answers. */
function sentOnly(ctx: FeatureContext): void {
  const sent = Buffer.alloc(10);
  sent[0] = 0x06;
  sent.writeUInt32LE(nextTag++, 2);
  directMessagesFeature.handle(0x06, sent, ctx);
}

function binaryResponse(tagHex: string, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([PUSH.BINARY_RESPONSE, 0]), Buffer.from(tagHex, 'hex'), body]);
}

function grant(secs: number, scope = '#ops'): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt16LE(secs, 0);
  return Buffer.concat([b, Buffer.from(`${scope}\0`), Buffer.alloc(3)]);
}

function pushBody(timestamp: number, lppHex: string): Buffer {
  const ts = Buffer.alloc(4);
  ts.writeUInt32LE(timestamp, 0);
  return Buffer.concat([ts, Buffer.from(lppHex, 'hex')]);
}

describe('subscribeTelemetry', () => {
  it('sends SUBSCRIBE with a bit-31 push tag and resolves the grant', async () => {
    const { ctx, writes } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    expect(writes).toHaveLength(1);
    const data = writes[0].subarray(33);
    expect(data[0]).toBe(REQ_TYPE.SUBSCRIBE);
    const pushTag = data.readUInt32LE(1);
    expect(pushTag).toBeGreaterThanOrEqual(0x80000000);
    expect(data.readUInt16LE(5)).toBe(3600); // default lifetime
    answer(ctx, grant(3600));
    const sub = await p;
    expect(sub).toMatchObject({ contactKey: KEY, grantedSecs: 3600, scopeName: '#ops', autoRenew: false });
    expect(sub.pushTagHex).toBe(pushTagHexOf(pushTag));
    expect(sub.expiresAt - sub.subscribedAt).toBe(3_600_000);
    expect(getTelemetrySubscription(ctx, KEY)).toEqual(sub);
    resetTelemetrySubscriptions(ctx);
  });

  it('routes pushes by tag to telemetryPush and leaves other unmatched responses alone', async () => {
    const { ctx, pushes } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    answer(ctx, grant(600));
    const sub = await p;

    repeaterAdminFeature.handle(
      PUSH.BINARY_RESPONSE,
      binaryResponse(sub.pushTagHex, Buffer.concat([pushBody(1_780_000_000, '01740192'), Buffer.alloc(4)])),
      ctx,
    );
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResponse('01020304', pushBody(1, '01740192')), ctx);
    expect(pushes).toEqual([
      {
        contactKey: KEY,
        pushTagHex: sub.pushTagHex,
        timestamp: 1_780_000_000,
        receivedAt: expect.any(Number),
        payloadHex: '0174019200000000',
        fields: [{ channel: 1, typeHex: '0x74', name: 'Voltage', value: 4.02, unit: 'V' }],
      },
    ]);
    resetTelemetrySubscriptions(ctx);
  });

  it('rejects a 0 lifetime with TelemetrySubscribeRefusedError and tracks nothing', async () => {
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    answer(ctx, Buffer.alloc(12));
    await expect(p).rejects.toBeInstanceOf(TelemetrySubscribeRefusedError);
    expect(listTelemetrySubscriptions(ctx)).toEqual([]);
    // The freshly minted push tag is forgotten: the node holds nothing under it.
    expect(ctx.rt.telemetrySubs.tagByContact.size).toBe(0);
    expect(ctx.rt.telemetrySubs.contactByTag.size).toBe(0);
  });

  it('rejects invalid deltas without writing', async () => {
    const { ctx, writes } = setup();
    await expect(subscribeTelemetry(ctx, KEY, { minDeltas: [] })).rejects.toThrow(RangeError);
    await expect(subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 70_000 })).rejects.toThrow(RangeError);
    expect(writes).toEqual([]);
  });

  it('re-subscribing reuses the push tag', async () => {
    const { ctx, writes } = setup();
    const a = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    answer(ctx, grant(600));
    const first = await a;
    const b = subscribeTelemetry(ctx, KEY, { minDeltas: [{ channel: 2, type: LPP_TYPE.TEMPERATURE, delta: 1 }] });
    answer(ctx, grant(900));
    const second = await b;
    expect(second.pushTagHex).toBe(first.pushTagHex);
    expect(writes[1].subarray(34, 38)).toEqual(writes[0].subarray(34, 38));
    expect(listTelemetrySubscriptions(ctx)).toHaveLength(1);
    resetTelemetrySubscriptions(ctx);
  });
});

describe('expiry and renewal', () => {
  it('ends with "expired" after the granted time when not renewing', async () => {
    vi.useFakeTimers();
    const { ctx, ended } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 120 });
    answer(ctx, grant(120));
    const sub = await p;
    await vi.advanceTimersByTimeAsync(119_000);
    expect(ended).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ended).toEqual([{ contactKey: KEY, pushTagHex: sub.pushTagHex, reason: 'expired' }]);
    expect(getTelemetrySubscription(ctx, KEY)).toBeNull();
  });

  it('auto-renews 20 % before expiry with the same tag', async () => {
    vi.useFakeTimers();
    const { ctx, writes, ended } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew: true });
    answer(ctx, grant(300));
    const sub = await p;
    await vi.advanceTimersByTimeAsync(239_000);
    expect(writes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(writes).toHaveLength(2);
    expect(writes[1].subarray(34, 38)).toEqual(writes[0].subarray(34, 38));
    answer(ctx, grant(300));
    await vi.advanceTimersByTimeAsync(0);
    const renewed = getTelemetrySubscription(ctx, KEY);
    expect(renewed?.pushTagHex).toBe(sub.pushTagHex);
    expect(renewed?.expiresAt).toBe(Date.now() + 300_000);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(ended).toEqual([]);
    resetTelemetrySubscriptions(ctx);
  });

  it('retries a failed renewal and reports the last error when it lapses', async () => {
    vi.useFakeTimers();
    const { ctx, writes, ended } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew: true });
    answer(ctx, grant(300));
    await p;
    await vi.advanceTimersByTimeAsync(240_000);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS + TELEMETRY_RENEW_RETRY_MS);
    expect(writes).toHaveLength(3); // initial + renewal + one retry
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ended).toEqual([expect.objectContaining({ reason: 'expired', error: expect.stringMatching(/timed out/) })]);
  });
});

describe('unsubscribeTelemetry', () => {
  it('sends UNSUBSCRIBE, ends the subscription and stops routing its tag', async () => {
    const { ctx, writes, ended, pushes } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, autoRenew: true });
    answer(ctx, grant(3600));
    const sub = await p;
    const u = unsubscribeTelemetry(ctx, KEY);
    expect(writes[1].subarray(33).toString('hex')).toBe('09');
    answer(ctx, Buffer.alloc(10));
    await u;
    expect(ended).toEqual([{ contactKey: KEY, pushTagHex: sub.pushTagHex, reason: 'unsubscribed' }]);
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResponse(sub.pushTagHex, pushBody(1, '01740192')), ctx);
    expect(pushes).toEqual([]);
    expect(ctx.rt.telemetrySubs.contactByTag.size).toBe(0);
  });

  it('works without a tracked subscription', async () => {
    const { ctx, ended } = setup();
    const u = unsubscribeTelemetry(ctx, KEY);
    answer(ctx, Buffer.alloc(10));
    await expect(u).resolves.toBeUndefined();
    expect(ended).toEqual([]);
  });
});

describe('resetTelemetrySubscriptions', () => {
  it('ends every subscription as "disconnected" and forgets the tags', async () => {
    const { ctx, ended } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    answer(ctx, grant(3600));
    const sub = await p;
    resetTelemetrySubscriptions(ctx);
    expect(ended).toEqual([{ contactKey: KEY, pushTagHex: sub.pushTagHex, reason: 'disconnected' }]);
    expect(ctx.rt.telemetrySubs.tagByContact.size).toBe(0);
  });
});
