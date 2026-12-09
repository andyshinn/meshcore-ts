import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { directMessagesFeature } from '../../src/features/directMessages';
import type { FeatureContext } from '../../src/features/feature';
import {
  getTelemetrySubscription,
  getTelemetrySubscriptions,
  registerAdminHooks,
  repeaterAdminFeature,
  repeaterTracePath,
  sendBinaryReq,
  subscribeTelemetry,
  unsubscribeTelemetry,
} from '../../src/features/repeaterAdmin';
import { newPushTag, resetTelemetrySubscriptions } from '../../src/features/telemetrySubscriptions';
import { ADMIN_REPLY_TIMEOUT_MS, ADMIN_SENT_TIMEOUT_MS, TELEMETRY_PUSH_GRACE_MS } from '../../src/model/timeouts';
import type { TelemetryPushEvent, TelemetrySubscriptionEndedEvent } from '../../src/model/types';
import { PUSH } from '../../src/protocol/codes';
import { LPP_TYPE } from '../../src/protocol/telemetrySubscription';
import { addContact, makeFeatureCtx, PK } from '../support/featureCtx';
import { flush } from '../support/harness';

const KEY = `c:${PK}`;
const PK2 = `11${PK.slice(2)}`;
const KEY2 = `c:${PK2}`;
const DELTAS = [{ channel: 1, type: LPP_TYPE.VOLTAGE, minDelta: 0.05 }];

function u32Hex(n: number): string {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b.toString('hex');
}

// RESP_SENT: [0x06][flood][tag u32 LE][est u32 LE].
function sent(ctx: FeatureContext, tagHex: string): void {
  const f = Buffer.alloc(10);
  f[0] = 0x06;
  Buffer.from(tagHex, 'hex').copy(f, 2);
  directMessagesFeature.handle(0x06, f, ctx);
}

// PUSH_BINARY_RESPONSE: [0x8c][0][tag u32][body…].
function binaryResp(ctx: FeatureContext, tagHex: string, body: Buffer): void {
  const frame = Buffer.concat([Buffer.from([PUSH.BINARY_RESPONSE, 0x00]), Buffer.from(tagHex, 'hex'), body]);
  repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, frame, ctx);
}

function grant(expirySecs: number, scope: string): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt16LE(expirySecs, 0);
  return Buffer.concat([b, Buffer.from(scope, 'utf8'), Buffer.alloc(3)]);
}

const REFUSAL = Buffer.alloc(12);

// A push body after the tag: [timestamp u32 LE][LPP voltage 3.94 V].
function pushBody(timestamp: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(timestamp, 0);
  return Buffer.concat([b, Buffer.from('0174018a', 'hex')]);
}

function setup() {
  const h = makeFeatureCtx();
  addContact(h.state, { name: 'Repeater', kind: 'repeater' });
  addContact(h.state, { key: KEY2, publicKeyHex: PK2, name: 'Sensor', kind: 'sensor' });
  registerAdminHooks(h.ctx);
  const pushes: TelemetryPushEvent[] = [];
  const ended: TelemetrySubscriptionEndedEvent[] = [];
  h.events.on('telemetryPush', (p) => pushes.push(p));
  h.events.on('telemetrySubscriptionEnded', (e) => ended.push(e));
  return { ...h, pushes, ended };
}

/** Subscribe `key`, answer RESP_SENT with `reqTag`, return the promise and the push tag it sent. */
function startSubscribe(
  ctx: FeatureContext,
  writes: Buffer[],
  key: string,
  reqTag: string,
  opts: Partial<Parameters<typeof subscribeTelemetry>[2]> = {},
) {
  const p = subscribeTelemetry(ctx, key, { minDeltas: DELTAS, ...opts });
  const reqData = writes[writes.length - 1].subarray(33);
  sent(ctx, reqTag);
  return { p, reqData, pushTag: reqData.readUInt32LE(1) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('subscribeTelemetry', () => {
  it('sends SUBSCRIBE, returns the grant, and routes pushes to telemetryPush', async () => {
    const { ctx, writes, pushes } = setup();
    const { p, reqData, pushTag } = startSubscribe(ctx, writes, KEY, '01000000', { timeoutSecs: 900 });

    expect(writes[0][0]).toBe(0x32); // CMD_SEND_BINARY_REQ
    expect(reqData[0]).toBe(0x08);
    expect(reqData.readUInt16LE(5)).toBe(900);
    expect(reqData[8]).toBe(4);
    expect(reqData.subarray(9).toString('hex')).toBe('01740005');
    // Default push tags sit far from the radio clock (no request tag seen yet: host clock).
    const d = Math.abs(pushTag - Math.floor(Date.now() / 1000));
    expect(Math.min(d, 2 ** 32 - d)).toBeGreaterThanOrEqual(2 ** 30);

    binaryResp(ctx, '01000000', grant(900, '#west'));
    const res = await p;
    expect(res).toMatchObject({ granted: true, expirySecs: 900, scope: '#west', pushTag });
    expect(res.expiresAt).toBeGreaterThan(Date.now() + 899_000);
    expect(getTelemetrySubscription(ctx, KEY)).toEqual({
      contactKey: KEY,
      pushTag,
      expirySecs: 900,
      expiresAt: res.expiresAt,
      scope: '#west',
    });

    binaryResp(ctx, u32Hex(pushTag), pushBody(1_770_000_000));
    expect(pushes).toEqual([
      {
        contactKey: KEY,
        pushTag,
        timestamp: 1_770_000_000,
        receivedAt: expect.any(Number),
        payloadHex: '0174018a',
        fields: [{ channel: 1, typeHex: '0x74', name: 'Voltage', value: 3.94, unit: 'V' }],
      },
    ]);
  });

  it('routes a push that overtakes the grant', async () => {
    const { ctx, writes, pushes } = setup();
    const { p, pushTag } = startSubscribe(ctx, writes, KEY, '01000000');
    binaryResp(ctx, u32Hex(pushTag), pushBody(1));
    expect(pushes).toHaveLength(1);
    binaryResp(ctx, '01000000', grant(3600, 'default'));
    await p;
  });

  it('resolves a refusal and tracks nothing', async () => {
    const { ctx, writes, pushes, ended } = setup();
    const { p, pushTag } = startSubscribe(ctx, writes, KEY, '01000000');
    binaryResp(ctx, '01000000', REFUSAL);
    await expect(p).resolves.toEqual({ granted: false, expirySecs: 0, scope: null, pushTag, expiresAt: null });
    expect(getTelemetrySubscriptions(ctx)).toEqual([]);
    binaryResp(ctx, u32Hex(pushTag), pushBody(1));
    expect(pushes).toEqual([]);
    expect(ended).toEqual([]);
  });

  it('a refused renewal keeps the live subscription, now pushing under the new tag', async () => {
    const { ctx, writes, pushes } = setup();
    const first = startSubscribe(ctx, writes, KEY, '01000000');
    binaryResp(ctx, '01000000', grant(3600, 'default'));
    await first.p;
    const second = startSubscribe(ctx, writes, KEY, '02000000');
    binaryResp(ctx, '02000000', REFUSAL);
    await expect(second.p).resolves.toMatchObject({ granted: false });
    // The firmware stores the new push tag before it validates the request.
    expect(getTelemetrySubscription(ctx, KEY)?.pushTag).toBe(second.pushTag);
    binaryResp(ctx, u32Hex(second.pushTag), pushBody(2));
    binaryResp(ctx, u32Hex(first.pushTag), pushBody(1));
    expect(pushes.map((p) => [p.contactKey, p.timestamp])).toEqual([
      [KEY, 2],
      [KEY, 1],
    ]);
  });

  it('a granted renewal replaces the subscription without an ended event', async () => {
    const { ctx, writes, pushes, ended } = setup();
    const first = startSubscribe(ctx, writes, KEY, '01000000');
    binaryResp(ctx, '01000000', grant(600, 'default'));
    await first.p;
    const second = startSubscribe(ctx, writes, KEY, '02000000');
    binaryResp(ctx, '02000000', grant(1200, 'default'));
    await second.p;
    expect(getTelemetrySubscriptions(ctx)).toEqual([expect.objectContaining({ pushTag: second.pushTag, expirySecs: 1200 })]);
    expect(ended).toEqual([]);
    // A push already in flight under the old tag still lands.
    binaryResp(ctx, u32Hex(first.pushTag), pushBody(1));
    expect(pushes).toHaveLength(1);
  });

  it('a request awaiting the same tag takes the frame first', async () => {
    const { ctx, writes, pushes } = setup();
    const sub = startSubscribe(ctx, writes, KEY, '01000000', { pushTag: 0xa0b0c0d0 });
    binaryResp(ctx, '01000000', grant(600, 'default'));
    await sub.p;
    const req = sendBinaryReq(ctx, KEY2, Buffer.from([0x05, 0, 0]));
    sent(ctx, u32Hex(0xa0b0c0d0));
    binaryResp(ctx, u32Hex(0xa0b0c0d0), Buffer.from('aa', 'hex'));
    await expect(req).resolves.toEqual(Buffer.from('aa', 'hex'));
    expect(pushes).toEqual([]);
  });

  it('a push with a trace tag does not resolve the trace', async () => {
    const { ctx, writes, pushes } = setup();
    const sub = startSubscribe(ctx, writes, KEY, '01000000');
    binaryResp(ctx, '01000000', grant(600, 'default'));
    await sub.p;
    const trace = repeaterTracePath(ctx, { tag: sub.pushTag, authCode: 7, pathHex: 'aa' });
    sent(ctx, '02000000');
    binaryResp(ctx, u32Hex(sub.pushTag), pushBody(1));
    expect(pushes).toHaveLength(1);
    const traceFrame = Buffer.alloc(13);
    traceFrame[0] = PUSH.TRACE_DATA;
    traceFrame.writeUInt32LE(sub.pushTag, 4);
    traceFrame.writeUInt32LE(7, 8);
    traceFrame.writeInt8(20, 12);
    repeaterAdminFeature.handle(PUSH.TRACE_DATA, traceFrame, ctx);
    await expect(trace).resolves.toMatchObject({ tagHex: u32Hex(sub.pushTag), finalSnrDb: 5 });
  });

  it('ignores binary responses whose tag is no subscription', async () => {
    const { ctx, pushes } = setup();
    binaryResp(ctx, 'deadbeef', pushBody(1));
    expect(pushes).toEqual([]);
  });

  it('rejects a push tag that belongs to another contact', async () => {
    const { ctx, writes } = setup();
    const sub = startSubscribe(ctx, writes, KEY, '01000000', { pushTag: 0x90000000 });
    binaryResp(ctx, '01000000', grant(600, 'default'));
    await sub.p;
    await expect(subscribeTelemetry(ctx, KEY2, { minDeltas: DELTAS, pushTag: 0x90000000 })).rejects.toThrow(
      /another contact/,
    );
  });

  it('reserves push tag 0 (the radio reads it as a telemetry reply)', async () => {
    const { ctx, writes } = setup();
    await expect(subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, pushTag: 0 })).rejects.toThrow(/push tag 0 is reserved/);
    expect(writes).toEqual([]);
    // Default allocation never yields 0, even when the random draw lands on it.
    const clock = Math.floor(Date.now() / 1000);
    const zeroDraw = (2 ** 32 - ((clock + 2 ** 31 - 2 ** 30) % 2 ** 32)) / 2 ** 31;
    const rand = vi.spyOn(Math, 'random').mockReturnValueOnce(zeroDraw).mockReturnValueOnce(0.25);
    expect(newPushTag(ctx)).not.toBe(0);
    expect(rand).toHaveBeenCalledTimes(2);
    rand.mockRestore();
  });

  it('rejects a push tag in the range of the radio clock-based request tags', async () => {
    const { ctx, writes } = setup();
    await expect(subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, pushTag: 0x6a000000 })).rejects.toThrow(
      /within 2\^29 of the radio's clock/,
    );
    expect(writes).toEqual([]);
    expect(ctx.rt.telemSubs.byContact.size).toBe(0);
  });

  it('a stale grant arriving after a newer one does not replace it', async () => {
    const { ctx, writes, pushes } = setup();
    const older = startSubscribe(ctx, writes, KEY, '01000000');
    const newer = startSubscribe(ctx, writes, KEY, '02000000');
    binaryResp(ctx, '02000000', grant(3600, 'default'));
    await newer.p;
    binaryResp(ctx, '01000000', grant(60, 'default'));
    await expect(older.p).resolves.toMatchObject({ granted: true, expirySecs: 60 });
    expect(getTelemetrySubscription(ctx, KEY)).toMatchObject({ pushTag: newer.pushTag, expirySecs: 3600 });
    binaryResp(ctx, u32Hex(newer.pushTag), pushBody(1));
    expect(pushes).toHaveLength(1);
  });

  it('renewals that never reached the radio leave the live tag routed', async () => {
    const { ctx, writes, pushes } = setup();
    const first = startSubscribe(ctx, writes, KEY, '01000000');
    binaryResp(ctx, '01000000', grant(600, 'default'));
    await first.p;
    for (let i = 0; i < 2; i += 1) {
      await expect(subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, signal: AbortSignal.abort() })).rejects.toBeDefined();
    }
    expect(ctx.rt.telemSubs.byTag.size).toBe(1);
    binaryResp(ctx, u32Hex(first.pushTag), pushBody(1));
    expect(pushes).toHaveLength(1);
  });

  it('a renewal sent but never answered keeps its tag routed alongside the live one', async () => {
    vi.useFakeTimers();
    const { ctx, writes, pushes } = setup();
    const first = startSubscribe(ctx, writes, KEY, '01000000');
    binaryResp(ctx, '01000000', grant(3600, 'default'));
    await first.p;
    const second = startSubscribe(ctx, writes, KEY, '02000000');
    const failed = expect(second.p).rejects.toThrow(/no reply/);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    await failed;
    // The node may have taken it and re-tagged the subscription.
    binaryResp(ctx, u32Hex(second.pushTag), pushBody(2));
    binaryResp(ctx, u32Hex(first.pushTag), pushBody(1));
    expect(pushes.map((p) => p.timestamp)).toEqual([2, 1]);
  });

  it('a newer refusal arriving first only re-tags the older grant', async () => {
    const { ctx, writes, pushes } = setup();
    const grantReq = startSubscribe(ctx, writes, KEY, '01000000');
    const refusedReq = startSubscribe(ctx, writes, KEY, '02000000');
    binaryResp(ctx, '02000000', REFUSAL);
    await expect(refusedReq.p).resolves.toMatchObject({ granted: false });
    binaryResp(ctx, '01000000', grant(600, 'default'));
    await expect(grantReq.p).resolves.toMatchObject({ granted: true });
    // The node keeps the grant's expiry but pushes under the refused request's tag.
    expect(getTelemetrySubscription(ctx, KEY)).toMatchObject({ expirySecs: 600, pushTag: refusedReq.pushTag });
    binaryResp(ctx, u32Hex(refusedReq.pushTag), pushBody(1));
    expect(pushes).toHaveLength(1);
  });

  it('an older grant does not discard a newer unanswered request tag', async () => {
    vi.useFakeTimers();
    const { ctx, writes, pushes } = setup();
    const older = startSubscribe(ctx, writes, KEY, '01000000');
    await vi.advanceTimersByTimeAsync(1_000);
    const newer = startSubscribe(ctx, writes, KEY, '02000000', { replyTimeoutMs: 2_000 });
    const failed = expect(newer.p).rejects.toThrow(/no reply/);
    await vi.advanceTimersByTimeAsync(2_000);
    await failed;
    binaryResp(ctx, '01000000', grant(600, 'default'));
    await older.p;
    binaryResp(ctx, u32Hex(newer.pushTag), pushBody(2));
    expect(pushes.map((p) => p.timestamp)).toEqual([2]);
  });

  it('a renewal aborted after its write keeps its tag routed', async () => {
    const { ctx, writes, pushes } = setup();
    const first = startSubscribe(ctx, writes, KEY, '01000000');
    binaryResp(ctx, '01000000', grant(600, 'default'));
    await first.p;
    const ac = new AbortController();
    const renewal = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, signal: ac.signal });
    const tag = writes[writes.length - 1].subarray(33).readUInt32LE(1);
    ac.abort();
    await expect(renewal).rejects.toBeDefined();
    sent(ctx, '02000000'); // the radio had queued it after all
    binaryResp(ctx, u32Hex(tag), pushBody(3));
    expect(pushes.map((p) => p.timestamp)).toEqual([3]);
  });

  it('picks push tags far from the radio clock, as seen in its request tags', async () => {
    const { ctx, writes } = setup();
    // A radio clock set forward past 2038.
    const clock = 0xc0000000;
    const req = sendBinaryReq(ctx, KEY2, Buffer.from([0x05, 0, 0]));
    sent(ctx, u32Hex(clock));
    binaryResp(ctx, u32Hex(clock), Buffer.alloc(0));
    await req;
    await expect(subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, pushTag: clock + 1000 })).rejects.toThrow(RangeError);
    const sub = startSubscribe(ctx, writes, KEY, u32Hex(clock + 1));
    const d = Math.abs(sub.pushTag - clock);
    expect(Math.min(d, 2 ** 32 - d)).toBeGreaterThanOrEqual(2 ** 30);
    binaryResp(ctx, u32Hex(clock + 1), grant(60, 'x'));
    await sub.p;
  });

  it('the expiry timer does not keep the process alive', async () => {
    const { ctx, writes } = setup();
    const sub = startSubscribe(ctx, writes, KEY, '01000000');
    binaryResp(ctx, '01000000', grant(600, 'default'));
    await sub.p;
    const timer = ctx.rt.telemSubs.byContact.get(KEY)?.timer as unknown as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
  });

  it('rejects bad deltas before sending anything', async () => {
    const { ctx, writes } = setup();
    await expect(subscribeTelemetry(ctx, KEY, { minDeltas: [] })).rejects.toThrow(RangeError);
    expect(writes).toEqual([]);
    expect(ctx.rt.telemSubs.byTag.size).toBe(0);
  });

  it('explains a missing reply (pre-1.19 repeater / no login) and tracks nothing', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    const { p, pushTag } = startSubscribe(ctx, writes, KEY, '01000000');
    const assertion = expect(p).rejects.toThrow(/no reply within 20000ms \(repeaters before firmware 1\.19/);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    await assertion;
    expect(ctx.rt.telemSubs.byTag.has(pushTag)).toBe(false);
    expect(ctx.rt.telemSubs.byContact.size).toBe(0);
  });

  it('does not blame the node when the radio never confirms the send', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS }); // no RESP_SENT
    const assertion = expect(p).rejects.toThrow(/RESP_SENT timed out/);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    await assertion;
    await expect(p).rejects.not.toThrow(/no reply within/);
  });

  it('drops the subscription after expiry plus the grace window', async () => {
    vi.useFakeTimers();
    const { ctx, writes, pushes, ended } = setup();
    const { p, pushTag } = startSubscribe(ctx, writes, KEY, '01000000');
    binaryResp(ctx, '01000000', grant(60, 'default'));
    await p;
    await vi.advanceTimersByTimeAsync(60_000 + TELEMETRY_PUSH_GRACE_MS - 1);
    binaryResp(ctx, u32Hex(pushTag), pushBody(1)); // late but inside the grace window
    expect(pushes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toEqual([{ contactKey: KEY, reason: 'expired' }]);
    expect(getTelemetrySubscription(ctx, KEY)).toBeNull();
    binaryResp(ctx, u32Hex(pushTag), pushBody(2));
    expect(pushes).toHaveLength(1);
  });
});

describe('unsubscribeTelemetry', () => {
  it('stops routing at once, sends UNSUBSCRIBE and resolves on the reply', async () => {
    const { ctx, writes, pushes, ended } = setup();
    const sub = startSubscribe(ctx, writes, KEY, '01000000');
    binaryResp(ctx, '01000000', grant(600, 'default'));
    await sub.p;

    const p = unsubscribeTelemetry(ctx, KEY);
    expect(ended).toEqual([{ contactKey: KEY, reason: 'unsubscribed' }]);
    expect(writes[writes.length - 1].subarray(33)).toEqual(Buffer.from([0x09]));
    binaryResp(ctx, u32Hex(sub.pushTag), pushBody(1)); // in flight: dropped
    expect(pushes).toEqual([]);
    sent(ctx, '03000000');
    binaryResp(ctx, '03000000', Buffer.alloc(12));
    await expect(p).resolves.toBeUndefined();
  });

  it('a grant that lands after unsubscribe is not tracked', async () => {
    const { ctx, writes, ended } = setup();
    const sub = startSubscribe(ctx, writes, KEY, '01000000');
    const un = unsubscribeTelemetry(ctx, KEY);
    sent(ctx, '02000000');
    binaryResp(ctx, '01000000', grant(600, 'default'));
    await expect(sub.p).resolves.toMatchObject({ granted: true });
    expect(getTelemetrySubscription(ctx, KEY)).toBeNull();
    expect(ended).toEqual([]);
    binaryResp(ctx, '02000000', Buffer.alloc(12));
    await un;
  });
});

describe('resetTelemetrySubscriptions', () => {
  it('ends every subscription with reason stopped', async () => {
    const { ctx, writes, ended, pushes } = setup();
    const a = startSubscribe(ctx, writes, KEY, '01000000');
    binaryResp(ctx, '01000000', grant(600, 'default'));
    await a.p;
    const b = startSubscribe(ctx, writes, KEY2, '02000000');
    binaryResp(ctx, '02000000', grant(600, 'default'));
    await b.p;

    resetTelemetrySubscriptions(ctx);
    await flush();
    expect(ended).toEqual([
      { contactKey: KEY, reason: 'stopped' },
      { contactKey: KEY2, reason: 'stopped' },
    ]);
    binaryResp(ctx, u32Hex(a.pushTag), pushBody(1));
    expect(pushes).toEqual([]);
  });
});
