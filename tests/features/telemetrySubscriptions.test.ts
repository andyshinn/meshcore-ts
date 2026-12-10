import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminReplyTimeoutError } from '../../src/features/adminSessions';
import { directMessagesFeature } from '../../src/features/directMessages';
import type { FeatureContext } from '../../src/features/feature';
import {
  failOldestAdminSend,
  registerAdminHooks,
  repeaterAdminFeature,
  repeaterLogin,
  repeaterTracePath,
  resetAdmin,
  sendBinaryReq,
  sendStatusReq,
} from '../../src/features/repeaterAdmin';
import {
  guardTelemetryPushLeases,
  listTelemetryPushLeases,
  pushTagHexOf,
  resetTelemetrySubscriptions,
  TELEMETRY_TAG_GUARD_MS,
} from '../../src/features/telemetryPushes';
import {
  getTelemetrySubscription,
  listTelemetrySubscriptions,
  subscribeTelemetry,
  TELEMETRY_RENEW_RETRY_MS,
  unsubscribeTelemetry,
} from '../../src/features/telemetrySubscriptions';
import {
  ProtocolError,
  TelemetryNoReplyError,
  TelemetryPushAsLoginError,
  TelemetryPushesUnsupportedError,
  TelemetrySubscribeRefusedError,
} from '../../src/model/errors';
import { ADMIN_REPLY_TIMEOUT_MS, ADMIN_SENT_TIMEOUT_MS } from '../../src/model/timeouts';
import type { TelemetryPushEvent, TelemetryPushLease, TelemetrySubscriptionEndedEvent } from '../../src/model/types';
import { CMD, ERR_CODE, PUSH, REQ_TYPE } from '../../src/protocol/codes';
import { LPP_TYPE } from '../../src/protocol/telemetrySubscription';
import { addContact, makeFeatureCtx, PK } from '../support/featureCtx';
import { deliver, flush, makeSession } from '../support/harness';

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

/** Only the RESP_SENT: the node never answers (or answers later, via
 *  {@link reply} with the returned tag). */
function sentOnly(ctx: FeatureContext): string {
  const sent = Buffer.alloc(10);
  sent[0] = 0x06;
  sent.writeUInt32LE(nextTag++, 2);
  directMessagesFeature.handle(0x06, sent, ctx);
  return sent.subarray(2, 6).toString('hex');
}

/** The node's reply to a request whose RESP_SENT carried `tagHex`. */
function reply(ctx: FeatureContext, tagHex: string, body: Buffer): void {
  repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResponse(tagHex, body), ctx);
}

/** The min delta a SUBSCRIBE write asks for on its first (voltage) entry. */
function voltageDeltaOf(write: Buffer): number {
  return write.subarray(33).readUInt16BE(11) / 100;
}

const volts = (delta: number) => [{ channel: 1, type: LPP_TYPE.VOLTAGE, delta }];

/** PUSH_LOGIN_SUCCESS as the companion builds it from a node reply whose
 *  byte after the tag is 0 (RESP_SERVER_LOGIN_OK): `body` is the reply
 *  after its 4-byte request tag. */
function loginSuccessFromReply(tagHex: string, body: Buffer): Buffer {
  const data = Buffer.concat([Buffer.from(tagHex, 'hex'), body, Buffer.alloc(16)]);
  return Buffer.concat([
    Buffer.from([PUSH.LOGIN_SUCCESS, data[6]]),
    Buffer.from(PK.slice(0, 12), 'hex'),
    data.subarray(0, 4),
    Buffer.from([data[7], data[12]]),
  ]);
}

/** How many CMD_SEND_LOGIN frames have been written. */
function loginWrites(writes: readonly Buffer[]): number {
  return writes.filter((w) => w[0] === CMD.SEND_LOGIN).length;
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
    // The minted tag stays routed: the node stored it before refusing, so
    // any lease it held for us now pushes under it (issue #98).
    expect(ctx.rt.telemetrySubs.contactByTag.size).toBe(1);
    resetTelemetrySubscriptions(ctx);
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

/** A lock an app might serialise its mesh requests with: `acquire` resolves
 *  a release function once the lock is free, in call order. */
function appLock() {
  let held = false;
  const waiters: Array<() => void> = [];
  const calls: Array<{ contactKey: string; signal: AbortSignal }> = [];
  const lock = {
    get held() {
      return held;
    },
    calls,
    releases: 0,
    async take(): Promise<() => void> {
      if (held) await new Promise<void>((resolve) => waiters.push(resolve));
      held = true;
      return () => {
        lock.releases += 1;
        held = false;
        waiters.shift()?.();
      };
    },
    acquire(info: { contactKey: string; signal: AbortSignal }): Promise<() => void> {
      calls.push(info);
      return lock.take();
    },
  };
  return lock;
}

describe('auto-renew under an app lock (#135)', () => {
  it('waits for the lock, sends the renewal, then releases once the reply is in', async () => {
    vi.useFakeTimers();
    const { ctx, writes, ended } = setup();
    const lock = appLock();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew: lock });
    answer(ctx, grant(300));
    const sub = await p;
    expect(sub.autoRenew).toBe(true);

    // The app holds its lock (say, for a login) when the renewal is due.
    const appRelease = await lock.take();
    await vi.advanceTimersByTimeAsync(240_000);
    expect(lock.calls).toEqual([{ contactKey: KEY, signal: expect.any(AbortSignal) }]);
    expect(writes).toHaveLength(1);

    appRelease();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toHaveLength(2);
    expect(writes[1].subarray(34, 38)).toEqual(writes[0].subarray(34, 38));
    expect(lock.held).toBe(true); // held while the reply is awaited

    answer(ctx, grant(300));
    await vi.advanceTimersByTimeAsync(0);
    expect(lock.held).toBe(false);
    expect(lock.releases).toBe(2);
    expect(getTelemetrySubscription(ctx, KEY)?.expiresAt).toBe(Date.now() + 300_000);
    expect(ended).toEqual([]);
    resetTelemetrySubscriptions(ctx);
  });

  it('releases the lock when the renewal times out, and retries under it', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    const lock = appLock();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew: lock });
    answer(ctx, grant(300));
    await p;
    await vi.advanceTimersByTimeAsync(240_000);
    sentOnly(ctx);
    expect(lock.held).toBe(true);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    expect(lock.held).toBe(false);
    await vi.advanceTimersByTimeAsync(TELEMETRY_RENEW_RETRY_MS);
    expect(lock.calls).toHaveLength(2);
    expect(writes).toHaveLength(3);
    resetTelemetrySubscriptions(ctx);
  });

  it('counts a rejected acquire as a failed renewal: retried, then reported on expiry', async () => {
    vi.useFakeTimers();
    const { ctx, writes, ended } = setup();
    const acquire = vi.fn(() => Promise.reject(new Error('lock busy')));
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew: { acquire } });
    answer(ctx, grant(300));
    await p;
    await vi.advanceTimersByTimeAsync(240_000);
    expect(acquire).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(TELEMETRY_RENEW_RETRY_MS);
    expect(acquire).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(writes).toHaveLength(1);
    expect(ended).toEqual([expect.objectContaining({ reason: 'expired', error: 'lock busy' })]);
  });

  it('counts an acquire that resolves no function as a failed renewal', async () => {
    vi.useFakeTimers();
    const { ctx, writes, ended } = setup();
    const acquire = vi.fn(() => Promise.resolve(undefined as unknown as () => void));
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew: { acquire } });
    answer(ctx, grant(300));
    await p;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(writes).toHaveLength(1);
    expect(ended).toEqual([
      expect.objectContaining({ reason: 'expired', error: expect.stringMatching(/release function/) }),
    ]);
  });

  it('aborts the wait when the lease runs out first, and sends nothing once the lock comes', async () => {
    vi.useFakeTimers();
    const { ctx, writes, ended } = setup();
    const lock = appLock();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew: lock });
    answer(ctx, grant(300));
    await p;
    const appRelease = await lock.take();
    await vi.advanceTimersByTimeAsync(240_000);
    const { signal } = lock.calls[0];
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ended).toEqual([expect.objectContaining({ reason: 'expired' })]);
    expect(signal.aborted).toBe(true);

    appRelease();
    await vi.advanceTimersByTimeAsync(0);
    expect(lock.held).toBe(false); // handed back at once
    expect(writes).toHaveLength(1);
  });

  it('aborts the wait on unsubscribe', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    const lock = appLock();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew: lock });
    answer(ctx, grant(300));
    await p;
    const appRelease = await lock.take();
    await vi.advanceTimersByTimeAsync(240_000);
    // The app unsubscribes while holding its lock: no deadlock, and the
    // renewal waiting for that lock is called off.
    const u = unsubscribeTelemetry(ctx, KEY);
    answer(ctx, Buffer.alloc(10));
    await u;
    expect(lock.calls[0].signal.aborted).toBe(true);
    appRelease();
    await vi.advanceTimersByTimeAsync(0);
    expect(lock.held).toBe(false);
    expect(writes.map((w) => w[33])).toEqual([REQ_TYPE.SUBSCRIBE, REQ_TYPE.UNSUBSCRIBE]);
  });

  it('lets the app re-subscribe while holding its lock (the old renewal is called off)', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    const lock = appLock();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew: lock });
    answer(ctx, grant(300));
    await p;
    const appRelease = await lock.take();
    await vi.advanceTimersByTimeAsync(240_000);
    const again = subscribeTelemetry(ctx, KEY, { minDeltas: volts(0.5), timeoutSecs: 300, autoRenew: lock });
    expect(writes).toHaveLength(2);
    answer(ctx, grant(300));
    await again;
    expect(lock.calls[0].signal.aborted).toBe(true);
    appRelease();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toHaveLength(2);
    expect(lock.held).toBe(false);
    resetTelemetrySubscriptions(ctx);
  });

  it('aborts the wait on disconnect', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const lock = appLock();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew: lock });
    answer(ctx, grant(300));
    await p;
    await lock.take();
    await vi.advanceTimersByTimeAsync(240_000);
    resetTelemetrySubscriptions(ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(lock.calls[0].signal.aborted).toBe(true);
  });

  it('runs abort listeners after the session commits, so one that disconnects leaves nothing live', async () => {
    vi.useFakeTimers();
    const { ctx, ended } = setup();
    const lock = appLock();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew: lock });
    answer(ctx, grant(300));
    await p;
    await lock.take();
    await vi.advanceTimersByTimeAsync(240_000);
    // The app tears the connection down from its abort listener.
    lock.calls[0].signal.addEventListener('abort', () => resetTelemetrySubscriptions(ctx));
    const again = subscribeTelemetry(ctx, KEY, { minDeltas: volts(0.5), timeoutSecs: 300 });
    answer(ctx, grant(300));
    const sub = await again;
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toEqual([{ contactKey: KEY, pushTagHex: sub.pushTagHex, reason: 'disconnected' }]);
    expect(listTelemetrySubscriptions(ctx)).toEqual([]);
    expect(ctx.rt.telemetrySubs.contactByTag.size).toBe(0);
  });

  it('sends nothing when the lock comes after the lease ran out, even before the expiry timer', async () => {
    vi.useFakeTimers();
    const { ctx, writes, ended } = setup();
    const lock = appLock();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew: lock });
    answer(ctx, grant(300));
    const sub = await p;
    const appRelease = await lock.take();
    await vi.advanceTimersByTimeAsync(240_000);
    // The clock passes expiresAt with the expiry timer not yet run (a busy
    // event loop), and the app hands its lock over first.
    vi.setSystemTime(sub.expiresAt + 1);
    appRelease();
    await vi.advanceTimersByTimeAsync(0); // the expiry timer is not due yet on the fake clock
    expect(ended).toEqual([]);
    expect(writes).toHaveLength(1);
    expect(lock.held).toBe(false);
    // The fake expiry timer runs on its own clock, 60 s on.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes).toHaveLength(1);
    expect(ended).toEqual([expect.objectContaining({ reason: 'expired' })]);
  });

  it('leaves autoRenew: true sending an overdue renewal as before', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew: true });
    answer(ctx, grant(300));
    const sub = await p;
    // A stalled event loop: the renewal timer runs only once the lease is up.
    vi.setSystemTime(sub.expiresAt + 1);
    await vi.advanceTimersByTimeAsync(240_000);
    expect(writes).toHaveLength(2);
    resetTelemetrySubscriptions(ctx);
  });

  it('survives an acquire rejecting with something unprintable', async () => {
    vi.useFakeTimers();
    const { ctx, ended } = setup();
    const acquire = vi.fn(() => Promise.reject(Object.create(null)));
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew: { acquire } });
    answer(ctx, grant(300));
    await p;
    await vi.advanceTimersByTimeAsync(240_000 + TELEMETRY_RENEW_RETRY_MS);
    expect(acquire).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ended).toEqual([expect.objectContaining({ reason: 'expired', error: expect.stringMatching(/unprintable/) })]);
  });

  it('calls acquire with the autoRenew object as this, read once', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const seen: unknown[] = [];
    const autoRenew = {
      acquire(this: unknown) {
        seen.push(this);
        return Promise.resolve(() => {});
      },
    };
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 300, autoRenew });
    autoRenew.acquire = () => Promise.reject(new Error('swapped'));
    answer(ctx, grant(300));
    await p;
    await vi.advanceTimersByTimeAsync(240_000);
    expect(seen).toEqual([autoRenew]);
    resetTelemetrySubscriptions(ctx);
  });

  it('rejects an autoRenew object without an acquire function before sending', async () => {
    const { ctx, writes } = setup();
    const bad = { acquire: 'yes' } as unknown as { acquire: () => Promise<() => void> };
    await expect(subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, autoRenew: bad })).rejects.toThrow(TypeError);
    expect(writes).toHaveLength(0);
    expect(ctx.rt.telemetrySubs.queues.size).toBe(0);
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

describe('one operation per contact at a time', () => {
  it('sends overlapping subscribes one by one, so the session keeps what the node keeps', async () => {
    const { ctx, writes } = setup();
    const a = subscribeTelemetry(ctx, KEY, { minDeltas: volts(0.05) });
    const b = subscribeTelemetry(ctx, KEY, { minDeltas: volts(0.5) });
    const c = subscribeTelemetry(ctx, KEY, { minDeltas: volts(0.05) });
    expect(writes).toHaveLength(1);
    answer(ctx, grant(600));
    await flush();
    expect(writes).toHaveLength(2);
    answer(ctx, grant(600));
    await flush();
    expect(writes).toHaveLength(3);
    answer(ctx, grant(600));
    expect((await a).minDeltas[0].delta).toBe(0.05);
    expect((await b).minDeltas[0].delta).toBe(0.5);
    expect((await c).minDeltas[0].delta).toBe(0.05);
    expect(writes.map(voltageDeltaOf)).toEqual([0.05, 0.5, 0.05]);
    expect(getTelemetrySubscription(ctx, KEY)?.minDeltas[0].delta).toBe(0.05);
    resetTelemetrySubscriptions(ctx);
  });

  it('a manual re-subscribe waits for an in-flight renewal, whose old thresholds then lose', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: volts(0.05), timeoutSecs: 300, autoRenew: true });
    answer(ctx, grant(300));
    await p;
    await vi.advanceTimersByTimeAsync(240_000);
    expect(writes).toHaveLength(2); // the renewal, with the old 0.05 V
    const renewalTag = sentOnly(ctx);
    const manual = subscribeTelemetry(ctx, KEY, { minDeltas: volts(0.5), timeoutSecs: 300 });
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toHaveLength(2);
    reply(ctx, renewalTag, grant(300));
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toHaveLength(3);
    expect(voltageDeltaOf(writes[2])).toBe(0.5);
    answer(ctx, grant(300));
    await manual;
    expect(getTelemetrySubscription(ctx, KEY)).toMatchObject({ autoRenew: false, minDeltas: volts(0.5) });
    resetTelemetrySubscriptions(ctx);
  });

  it('an unsubscribe waits for a pending subscribe, so a late grant cannot revive it', async () => {
    const { ctx, writes, ended } = setup();
    const s = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    const u = unsubscribeTelemetry(ctx, KEY);
    expect(writes).toHaveLength(1);
    answer(ctx, grant(600));
    const sub = await s;
    await flush();
    expect(writes[1].subarray(33).toString('hex')).toBe('09');
    answer(ctx, Buffer.alloc(10));
    await u;
    expect(ended).toEqual([{ contactKey: KEY, pushTagHex: sub.pushTagHex, reason: 'unsubscribed' }]);
    expect(listTelemetrySubscriptions(ctx)).toEqual([]);
  });

  it('operations on different contacts do not wait for each other', async () => {
    const { ctx, state, writes } = setup();
    const other = addContact(state, {
      key: `c:${'ee'.repeat(32)}`,
      kind: 'repeater',
      name: 'Valley',
      publicKeyHex: 'ee'.repeat(32),
    });
    void subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS }).catch(() => {});
    void subscribeTelemetry(ctx, other.key, { minDeltas: DELTAS }).catch(() => {});
    expect(writes).toHaveLength(2);
    resetTelemetrySubscriptions(ctx);
  });
});

describe('disconnects during an operation', () => {
  it('a grant that lands in the same turn as a disconnect installs nothing', async () => {
    vi.useFakeTimers();
    const { ctx, ended } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, autoRenew: true });
    answer(ctx, grant(3600));
    resetTelemetrySubscriptions(ctx, 'link lost');
    await expect(p).rejects.toThrow('link lost');
    expect(listTelemetrySubscriptions(ctx)).toEqual([]);
    expect(ctx.rt.telemetrySubs.contactByTag.size).toBe(0);
    expect(ended).toEqual([]);
    expect(vi.getTimerCount()).toBe(0); // no expiry or renewal timers left behind
  });

  it('an operation queued before a disconnect never goes out', async () => {
    const { ctx, writes } = setup();
    const a = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    const b = unsubscribeTelemetry(ctx, KEY);
    resetTelemetrySubscriptions(ctx, 'link lost');
    answer(ctx, grant(600));
    await expect(a).rejects.toThrow('link lost');
    await expect(b).rejects.toThrow('link lost');
    expect(writes).toHaveLength(1);
  });
});

describe('renewal replies around expiry', () => {
  it('keeps a renewal whose reply arrives after the old grant ran out, counting its lease from the send', async () => {
    vi.useFakeTimers();
    const { ctx, writes, ended } = setup();
    const start = Date.now();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 60, autoRenew: true });
    answer(ctx, grant(60));
    const sub = await p;
    // Renewal 20 % early: at 48 s. The node applies it then, so its renewed
    // lease runs to 108 s, but its reply takes until 61 s, past the old expiry.
    await vi.advanceTimersByTimeAsync(48_000);
    expect(writes).toHaveLength(2);
    const tag = sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(ended).toEqual([]);
    reply(ctx, tag, grant(60));
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toEqual([]);
    const nodeExpiry = start + 108_000;
    expect(getTelemetrySubscription(ctx, KEY)).toMatchObject({
      pushTagHex: sub.pushTagHex,
      subscribedAt: start + 48_000,
      expiresAt: nodeExpiry,
    });
    // ...and it renews again before the node's lease ends (at 96 s, 12 s early).
    await vi.advanceTimersByTimeAsync(nodeExpiry - 12_000 - 1 - Date.now());
    expect(writes).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toHaveLength(3);
    resetTelemetrySubscriptions(ctx);
  });

  it('a manual re-subscribe answered late counts its lease from when it was sent', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const start = Date.now();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 60 });
    const tag = sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(9_000);
    reply(ctx, tag, grant(60));
    const sub = await p;
    expect(sub).toMatchObject({ subscribedAt: start, expiresAt: start + 60_000 });
    resetTelemetrySubscriptions(ctx);
  });

  it('ends as expired, with the error, when that renewal fails after expiry', async () => {
    vi.useFakeTimers();
    const { ctx, ended } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 60, autoRenew: true });
    answer(ctx, grant(60));
    const sub = await p;
    await vi.advanceTimersByTimeAsync(48_000);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(ended).toEqual([]);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    expect(ended).toEqual([
      { contactKey: KEY, pushTagHex: sub.pushTagHex, reason: 'expired', error: expect.stringMatching(/timed out/) },
    ]);
    expect(getTelemetrySubscription(ctx, KEY)).toBeNull();
  });
});

describe('only a SUBSCRIBE in flight holds back expiry', () => {
  it('unanswered unsubscribes queued around expiry do not keep the subscription alive', async () => {
    vi.useFakeTimers();
    const { ctx, writes, ended } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 120 });
    answer(ctx, grant(120));
    const sub = await p;
    await vi.advanceTimersByTimeAsync(119_000);
    const u1 = unsubscribeTelemetry(ctx, KEY).catch((e: Error) => e);
    const u2 = unsubscribeTelemetry(ctx, KEY).catch((e: Error) => e);
    expect(writes).toHaveLength(2);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ended).toEqual([{ contactKey: KEY, pushTagHex: sub.pushTagHex, reason: 'expired' }]);
    expect(getTelemetrySubscription(ctx, KEY)).toBeNull();
    // Let both unsubscribes run out so nothing is left pending.
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    expect(await u1).toBeInstanceOf(Error);
    expect(await u2).toBeInstanceOf(Error);
  });

  it('a subscribe still queued behind an unanswered unsubscribe does not hold back expiry', async () => {
    vi.useFakeTimers();
    const { ctx, writes, ended } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 120 });
    answer(ctx, grant(120));
    await p;
    await vi.advanceTimersByTimeAsync(119_000);
    const u = unsubscribeTelemetry(ctx, KEY).catch((e: Error) => e);
    const s = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 120 });
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ended).toEqual([expect.objectContaining({ reason: 'expired' })]);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    expect(await u).toBeInstanceOf(Error);
    // The queued subscribe goes out now and installs a fresh subscription.
    expect(writes).toHaveLength(3);
    answer(ctx, grant(120));
    await expect(s).resolves.toMatchObject({ grantedSecs: 120 });
    resetTelemetrySubscriptions(ctx);
  });
});

describe('push routes for requests that never left', () => {
  it('a subscribe to an unknown contact reserves no push tag and writes nothing', async () => {
    const { ctx, writes } = setup();
    for (const key of ['c:unknown1', 'c:unknown2', 'c:unknown3']) {
      await expect(subscribeTelemetry(ctx, key, { minDeltas: DELTAS })).rejects.toThrow(/unknown contact/);
    }
    expect(writes).toEqual([]);
    expect(ctx.rt.telemetrySubs.tagByContact.size).toBe(0);
    expect(ctx.rt.telemetrySubs.contactByTag.size).toBe(0);
  });

  it('a subscribe the radio refuses to send (RESP_ERR) drops its new push tag', async () => {
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    failOldestAdminSend(ctx, ERR_CODE.TABLE_FULL);
    await expect(p).rejects.toBeInstanceOf(ProtocolError);
    expect(ctx.rt.telemetrySubs.tagByContact.size).toBe(0);
    expect(ctx.rt.telemetrySubs.contactByTag.size).toBe(0);
  });

  it('a re-subscribe the radio refuses keeps the tag the node already pushes under', async () => {
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    answer(ctx, grant(600));
    const sub = await p;
    const again = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    failOldestAdminSend(ctx, ERR_CODE.TABLE_FULL);
    await expect(again).rejects.toBeInstanceOf(ProtocolError);
    expect(ctx.rt.telemetrySubs.contactByTag.get(sub.pushTagHex)).toBe(KEY);
    resetTelemetrySubscriptions(ctx);
  });

  it('a subscribe that timed out keeps its route: the node may have accepted', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS }).catch((e: Error) => e);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    expect(await p).toBeInstanceOf(TelemetryNoReplyError);
    expect(ctx.rt.telemetrySubs.contactByTag.size).toBe(1);
    resetTelemetrySubscriptions(ctx);
  });
});

// Firmware writes the SUBSCRIBE's push tag before validating the request
// (simple_repeater MyMesh.cpp:465, simple_sensor SensorMesh.cpp:281), so a
// refused SUBSCRIBE moves the lease the node already holds onto the new tag.
describe('a SUBSCRIBE the node refuses still moves its lease onto the new tag (#98)', () => {
  /** Subscribe for `secs`, then drop the link: the node keeps that lease. */
  async function leaseLeftByEarlierConnection(ctx: FeatureContext, secs: number): Promise<string> {
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: secs });
    answer(ctx, grant(secs));
    const sub = await p;
    resetTelemetrySubscriptions(ctx, 'link lost');
    return sub.pushTagHex;
  }

  it('routes pushes under the refused tag, and re-subscribing reuses it', async () => {
    vi.useFakeTimers();
    const { ctx, pushes, writes } = setup();
    const oldTag = await leaseLeftByEarlierConnection(ctx, 600);
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    const minted = pushTagHexOf(writes.at(-1)?.subarray(34).readUInt32LE(0) ?? 0);
    expect(minted).not.toBe(oldTag);
    answer(ctx, Buffer.alloc(12));
    await expect(p).rejects.toBeInstanceOf(TelemetrySubscribeRefusedError);
    // The node now pushes the old lease under the minted tag.
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResponse(minted, pushBody(1, '01740192')), ctx);
    expect(pushes).toMatchObject([{ contactKey: KEY, pushTagHex: minted }]);
    // A later subscribe keeps the tag the node now holds.
    const again = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    expect(pushTagHexOf(writes.at(-1)?.subarray(34).readUInt32LE(0) ?? 0)).toBe(minted);
    answer(ctx, grant(600));
    expect((await again).pushTagHex).toBe(minted);
    resetTelemetrySubscriptions(ctx);
  });

  it('after another disconnect, the refused tag stays guarded for the moved lease', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    await leaseLeftByEarlierConnection(ctx, 3600);
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 60 });
    const minted = pushTagHexOf(writes.at(-1)?.subarray(34).readUInt32LE(0) ?? 0);
    answer(ctx, Buffer.alloc(12));
    await expect(p).rejects.toBeInstanceOf(TelemetrySubscribeRefusedError);
    resetTelemetrySubscriptions(ctx, 'link lost');
    // Bounded by the old hour-long lease, not by the 60 s asked for.
    expect(ctx.rt.telemetrySubs.guardTags.get(minted)).toMatchObject({ contactKey: KEY, kind: 'push' });
    expect(ctx.rt.telemetrySubs.guardTags.get(minted)?.until).toBeGreaterThanOrEqual(
      Date.now() + 3_600_000 + TELEMETRY_TAG_GUARD_MS - 1000,
    );
  });

  it('an unanswered SUBSCRIBE under a fresh tag is bounded by the moved lease too', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    await leaseLeftByEarlierConnection(ctx, 3600);
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 60 }).catch((e: unknown) => e);
    const minted = pushTagHexOf(writes.at(-1)?.subarray(34).readUInt32LE(0) ?? 0);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    expect(await p).toBeInstanceOf(Error);
    resetTelemetrySubscriptions(ctx, 'link lost');
    expect(ctx.rt.telemetrySubs.guardTags.get(minted)?.until).toBeGreaterThanOrEqual(
      Date.now() + 3_600_000 - ADMIN_REPLY_TIMEOUT_MS + TELEMETRY_TAG_GUARD_MS - 1000,
    );
  });

  it('a disconnect between the refusal and its settling still guards for the moved lease', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    await leaseLeftByEarlierConnection(ctx, 3600);
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 60 }).catch((e: unknown) => e);
    const minted = pushTagHexOf(writes.at(-1)?.subarray(34).readUInt32LE(0) ?? 0);
    answer(ctx, Buffer.alloc(12)); // refusal in hand, catch not yet run
    resetTelemetrySubscriptions(ctx, 'link lost');
    await p;
    expect(ctx.rt.telemetrySubs.guardTags.get(minted)?.until).toBeGreaterThanOrEqual(
      Date.now() + 3_600_000 + TELEMETRY_TAG_GUARD_MS - 1000,
    );
  });

  it('a disconnect while the SUBSCRIBE awaits its reply guards for the moved lease, not the time asked', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    await leaseLeftByEarlierConnection(ctx, 3600);
    void subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 60 }).catch(() => {});
    const minted = pushTagHexOf(writes.at(-1)?.subarray(34).readUInt32LE(0) ?? 0);
    sentOnly(ctx);
    resetTelemetrySubscriptions(ctx, 'link lost');
    expect(ctx.rt.telemetrySubs.guardTags.get(minted)?.until).toBeGreaterThanOrEqual(
      Date.now() + 3_600_000 + TELEMETRY_TAG_GUARD_MS - 1000,
    );
  });

  it('a grant replaces the moved lease, so its bound is dropped', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    await leaseLeftByEarlierConnection(ctx, 3600);
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 60 });
    expect(ctx.rt.telemetrySubs.unansweredLeaseEnd.has(KEY)).toBe(true);
    answer(ctx, grant(60));
    const sub = await p;
    expect(ctx.rt.telemetrySubs.unansweredLeaseEnd.has(KEY)).toBe(false);
    resetTelemetrySubscriptions(ctx, 'link lost');
    expect(ctx.rt.telemetrySubs.guardTags.get(sub.pushTagHex)?.until).toBeLessThanOrEqual(
      Date.now() + 60_000 + TELEMETRY_TAG_GUARD_MS,
    );
  });

  it('a send the radio refuses (RESP_ERR) moves nothing and drops the minted tag', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    await leaseLeftByEarlierConnection(ctx, 3600);
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    failOldestAdminSend(ctx, ERR_CODE.TABLE_FULL);
    await expect(p).rejects.toBeInstanceOf(ProtocolError);
    expect(ctx.rt.telemetrySubs.contactByTag.size).toBe(0);
    expect(ctx.rt.telemetrySubs.unansweredLeaseEnd.size).toBe(0);
  });
});

describe('the session refuses telemetry requests once it is not commandable', () => {
  it('rejects subscribe and unsubscribe after stop() with the transport still open, sending nothing', async () => {
    const { session, transport } = makeSession();
    transport.setState('connected');
    addContact(session.state, { kind: 'repeater', name: 'Hilltop' });
    session.stop();
    const before = transport.sent.length;
    await expect(session.subscribeTelemetry(KEY, { minDeltas: DELTAS })).rejects.toThrow('no radio attached');
    await expect(session.unsubscribeTelemetry(KEY)).rejects.toThrow('no radio attached');
    await flush();
    expect(transport.sent).toHaveLength(before);
    expect(session.getTelemetrySubscriptions()).toEqual([]);
  });
});

describe('session-level login waits', () => {
  function respSent(tag: number): Buffer {
    const sent = Buffer.alloc(10);
    sent[0] = 0x06;
    sent.writeUInt32LE(tag, 2);
    return sent;
  }
  const sessionLoginWrites = (transport: { sent: Uint8Array[] }) =>
    transport.sent.filter((w) => w[0] === CMD.SEND_LOGIN).length;

  it("a path discovery's RESP_SENT credited to a request whose own was lost keeps the login waiting", async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    transport.setState('connected');
    addContact(session.state, { kind: 'repeater', name: 'Hilltop' });
    await vi.advanceTimersByTimeAsync(0);
    const u = session.unsubscribeTelemetry(KEY).catch((e: unknown) => e);
    const p = session.sendPathDiscoveryReq(KEY).catch((e: unknown) => e);
    const login = session.repeaterLogin(KEY, 'hunter2').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    // U's RESP_SENT is lost; the path discovery's goes to U (the older send).
    deliver(transport, respSent(0x6b000001));
    await vi.advanceTimersByTimeAsync(0);
    // The admin and DM queues are empty now, but the path discovery still waits.
    expect(sessionLoginWrites(transport)).toBe(0);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS - 1);
    expect(sessionLoginWrites(transport)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sessionLoginWrites(transport)).toBe(1);
    session.stop();
    void [u, p, login];
  });

  it("a timed-out path discovery's late RESP_SENT, credited to a later unsubscribe, keeps the login waiting", async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    transport.setState('connected');
    addContact(session.state, { kind: 'repeater', name: 'Hilltop' });
    await vi.advanceTimersByTimeAsync(0);
    const p = session.sendPathDiscoveryReq(KEY).catch((e: unknown) => e);
    // The session's RESP_SENT wait (REQUEST_TIMEOUT_MS, 5 s) gives up.
    await vi.advanceTimersByTimeAsync(5_000);
    const u = session.unsubscribeTelemetry(KEY).catch((e: unknown) => e);
    const login = session.repeaterLogin(KEY, 'hunter2').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    // The path discovery's late RESP_SENT: its tombstone sees it, then it is
    // credited to U, whose own is still to come.
    deliver(transport, respSent(0x6b000002));
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionLoginWrites(transport)).toBe(0);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS - 1);
    expect(sessionLoginWrites(transport)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sessionLoginWrites(transport)).toBe(1);
    session.stop();
    void [p, u, login];
  });

  it('a login after stop() is refused up front and is not sent after a restart', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    transport.setState('connected');
    addContact(session.state, { kind: 'repeater', name: 'Hilltop' });
    await vi.advanceTimersByTimeAsync(0);
    void session.unsubscribeTelemetry(KEY).catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    session.stop();
    await expect(session.repeaterLogin(KEY, 'hunter2')).rejects.toThrow('session not started');
    session.start();
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    expect(sessionLoginWrites(transport)).toBe(0);
  });
});

describe('argument and abort checks change nothing', () => {
  it('rejects a lifetime under 1 s before sending (a node would overwrite, then answer 0)', async () => {
    const { ctx, writes } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    answer(ctx, grant(600));
    const sub = await p;
    for (const timeoutSecs of [0, 0.5, -1]) {
      await expect(subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs })).rejects.toThrow(RangeError);
    }
    expect(writes).toHaveLength(1);
    expect(getTelemetrySubscription(ctx, KEY)).toEqual(sub);
    resetTelemetrySubscriptions(ctx);
  });

  it('rejects a replyTimeoutMs that is not a usable timer delay before queueing or sending', async () => {
    const { ctx, writes } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, autoRenew: true });
    answer(ctx, grant(600));
    const sub = await p;
    const bad = [
      Number.NaN,
      -1,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      2 ** 31,
      '5000',
      Symbol('t'),
      Object.create(null),
    ] as unknown as number[];
    for (const replyTimeoutMs of bad) {
      await expect(subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, replyTimeoutMs })).rejects.toThrow(RangeError);
      await expect(unsubscribeTelemetry(ctx, KEY, { replyTimeoutMs })).rejects.toThrow(RangeError);
    }
    expect(writes).toHaveLength(1);
    expect(getTelemetrySubscription(ctx, KEY)).toEqual(sub);
    expect(ctx.rt.telemetrySubs.byContact.get(KEY)?.renewTimer).not.toBeNull();
    resetTelemetrySubscriptions(ctx);
  });

  it('uses the replyTimeoutMs it validated, even if the caller mutates the options afterwards', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    const subOpts = { minDeltas: DELTAS, autoRenew: true, replyTimeoutMs: 5000 };
    const p = subscribeTelemetry(ctx, KEY, subOpts);
    subOpts.replyTimeoutMs = Number.NaN;
    answer(ctx, grant(600));
    await p;
    // The renewal at 480 s waits the validated 5 s, not NaN (an immediate timeout).
    await vi.advanceTimersByTimeAsync(480_000);
    expect(writes).toHaveLength(2);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(ctx.rt.telemetrySubs.byContact.get(KEY)?.lastError).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(ctx.rt.telemetrySubs.byContact.get(KEY)?.lastError).toMatch(/timed out/);

    const unsubOpts = { replyTimeoutMs: 5000 };
    const blocker = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    const u = unsubscribeTelemetry(ctx, KEY, unsubOpts);
    unsubOpts.replyTimeoutMs = Number.NaN;
    answer(ctx, grant(600));
    await blocker;
    await vi.advanceTimersByTimeAsync(0);
    sentOnly(ctx);
    let settled = false;
    u.then(
      () => {},
      () => {},
    ).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_001);
    await expect(u).rejects.toThrow(/timed out/);
    resetTelemetrySubscriptions(ctx);
  });

  it('reads options given as prototype getters', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    class Opts {
      get minDeltas() {
        return DELTAS;
      }
      get replyTimeoutMs() {
        return 5000;
      }
    }
    const p = subscribeTelemetry(ctx, KEY, new Opts());
    sentOnly(ctx);
    let settled = false;
    p.then(
      () => {},
      () => {},
    ).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_001);
    await expect(p).rejects.toThrow(/timed out/);
    resetTelemetrySubscriptions(ctx);
  });

  it('accepts a replyTimeoutMs from 0 to the longest timer delay', async () => {
    const { ctx } = setup();
    for (const replyTimeoutMs of [0, 2 ** 31 - 1]) {
      const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, replyTimeoutMs });
      answer(ctx, grant(600));
      await expect(p).resolves.toMatchObject({ grantedSecs: 600 });
    }
    resetTelemetrySubscriptions(ctx);
  });

  it('an already-aborted unsubscribe sends nothing and keeps auto-renew', async () => {
    const { ctx, writes } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, autoRenew: true });
    answer(ctx, grant(600));
    await p;
    const reason = new Error('nope');
    await expect(unsubscribeTelemetry(ctx, KEY, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(writes).toHaveLength(1);
    expect(getTelemetrySubscription(ctx, KEY)?.autoRenew).toBe(true);
    expect(ctx.rt.telemetrySubs.byContact.get(KEY)?.renewTimer).not.toBeNull();
    resetTelemetrySubscriptions(ctx);
  });

  it('an unsubscribe aborted while queued rejects at once and sends nothing', async () => {
    const { ctx, writes } = setup();
    const first = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, autoRenew: true });
    const controller = new AbortController();
    const u = unsubscribeTelemetry(ctx, KEY, { signal: controller.signal });
    controller.abort();
    await expect(u).rejects.toMatchObject({ name: 'AbortError' });
    answer(ctx, grant(600));
    await first;
    await flush();
    expect(writes).toHaveLength(1);
    expect(getTelemetrySubscription(ctx, KEY)?.autoRenew).toBe(true);
    resetTelemetrySubscriptions(ctx);
  });

  it('an already-aborted subscribe reserves no push tag', async () => {
    const { ctx, writes } = setup();
    await expect(
      subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, signal: AbortSignal.abort(new Error('nope')) }),
    ).rejects.toThrow('nope');
    expect(writes).toEqual([]);
    expect(ctx.rt.telemetrySubs.tagByContact.size).toBe(0);
  });
});

/** PUSH_LOGIN_SUCCESS as the companion builds it from a push whose
 *  timestamp low byte is 0: the push tag where the server clock goes, and
 *  timestamp byte 2 as the permissions byte (0x17 → admin bits). */
function loginSuccessFromPush(pushTagHex: string): Buffer {
  return Buffer.concat([
    Buffer.from([PUSH.LOGIN_SUCCESS, 0x17]),
    Buffer.from(PK.slice(0, 12), 'hex'),
    Buffer.from(pushTagHex, 'hex'),
    Buffer.from([0x6b, 0x12]),
  ]);
}

describe('push tags in other replies', () => {
  it('a SUBSCRIBE sent from a disconnect listener still bounds its tag guard', async () => {
    vi.useFakeTimers();
    const { ctx, events } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 60 });
    answer(ctx, grant(60));
    await p;
    let tagHex = '';
    let sentAt = 0;
    events.on('telemetrySubscriptionEnded', () => {
      vi.setSystemTime(Date.now() + 60_000); // a slow listener
      sentAt = Date.now();
      void subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 3600 }).catch(() => {});
      tagHex = pushTagHexOf(ctx.rt.telemetrySubs.tagByContact.get(KEY) ?? 0);
    });
    resetTelemetrySubscriptions(ctx, 'link lost');
    // The guard runs from the send, not from when the reset began.
    expect(ctx.rt.telemetrySubs.guardTags.get(tagHex)?.until).toBeGreaterThanOrEqual(
      sentAt + 3_600_000 + TELEMETRY_TAG_GUARD_MS,
    );
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    const login = repeaterLogin(ctx, KEY, 'wrong').catch((e: unknown) => e);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush(tagHex), ctx);
    expect(await login).toBeInstanceOf(TelemetryPushAsLoginError);
  });

  it('a fresh push tag never reuses one the previous connection may still be pushing under', async () => {
    const { ctx, state } = setup();
    const other = addContact(state, {
      key: `c:${'ee'.repeat(32)}`,
      kind: 'repeater',
      name: 'Valley',
      publicKeyHex: 'ee'.repeat(32),
    });
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.25);
    const tagOf = (key: string) => pushTagHexOf(ctx.rt.telemetrySubs.tagByContact.get(key) ?? 0);
    try {
      void subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 3600 }).catch(() => {});
      sentOnly(ctx);
      const oldTag = tagOf(KEY);
      resetTelemetrySubscriptions(ctx, 'link lost');
      // Past the plain 5 min guard, inside the requested hour: skipped.
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      random.mockReturnValueOnce(0.25).mockReturnValueOnce(0.25).mockReturnValue(0.75);
      void subscribeTelemetry(ctx, other.key, { minDeltas: DELTAS }).catch(() => {});
      expect(tagOf(other.key)).not.toBe(oldTag);
      resetTelemetrySubscriptions(ctx);
      // Once the node's lease (and the guard margin) is over, the tag is free.
      await vi.advanceTimersByTimeAsync(31 * 60_000 + TELEMETRY_TAG_GUARD_MS);
      // Offered once, so a regression fails here instead of looping forever.
      random.mockReturnValueOnce(0.25).mockReturnValue(0.75);
      void subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS }).catch(() => {});
      expect(tagOf(KEY)).toBe(oldTag);
    } finally {
      random.mockRestore();
      resetTelemetrySubscriptions(ctx);
    }
  });

  it('a login answered by a telemetry push rejects instead of reporting an admin login', async () => {
    const { ctx, admin } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    answer(ctx, grant(600));
    const sub = await p;
    const login = repeaterLogin(ctx, KEY, 'hunter2');
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush(sub.pushTagHex), ctx);
    const err = await login.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TelemetryPushAsLoginError);
    expect(err).toMatchObject({ contactKey: KEY, tagHex: sub.pushTagHex, kind: 'push' });
    expect(admin.getSession(KEY)).toBeNull();
    resetTelemetrySubscriptions(ctx);
  });

  it('a push already in flight when an unsubscribe was acknowledged cannot log in', async () => {
    vi.useFakeTimers();
    const { ctx, admin } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    answer(ctx, grant(600));
    const sub = await p;
    const u = unsubscribeTelemetry(ctx, KEY);
    answer(ctx, Buffer.alloc(10));
    await u;
    expect(ctx.rt.telemetrySubs.contactByTag.size).toBe(0);
    const login = repeaterLogin(ctx, KEY, 'wrong').catch((e: unknown) => e);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush(sub.pushTagHex), ctx);
    expect(await login).toMatchObject({ name: 'TelemetryPushAsLoginError', tagHex: sub.pushTagHex, kind: 'push' });
    expect(admin.getSession(KEY)).toBeNull();
    // The guard is bounded: long after, a node clock that happens to equal
    // the old tag logs in normally.
    await vi.advanceTimersByTimeAsync(TELEMETRY_TAG_GUARD_MS);
    const later = repeaterLogin(ctx, KEY, 'hunter2');
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush(sub.pushTagHex), ctx);
    await expect(later).resolves.toMatchObject({ role: 'admin' });
  });

  it('after a disconnect, a push under the old tag cannot log in while the node may still be pushing', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 600 });
    answer(ctx, grant(600));
    const sub = await p;
    resetTelemetrySubscriptions(ctx, 'link lost');
    await vi.advanceTimersByTimeAsync(590_000);
    const login = repeaterLogin(ctx, KEY, 'wrong').catch((e: unknown) => e);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush(sub.pushTagHex), ctx);
    expect(await login).toBeInstanceOf(TelemetryPushAsLoginError);
  });

  // A SUBSCRIBE whose grant never reached us may still have been applied: the
  // node then pushes for up to the time asked for (capped at
  // TELEM_SUBSCRIBE_MAX_SECS), so a reset must guard the tag that long.
  it('after a disconnect, a subscribe whose grant was lost keeps its tag guarded for the lease it asked for', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 3600 }).catch((e: unknown) => e);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    expect(await p).toBeInstanceOf(Error);
    const [tagHex] = [...ctx.rt.telemetrySubs.contactByTag.keys()];
    resetTelemetrySubscriptions(ctx, 'link lost');
    await vi.advanceTimersByTimeAsync(3_000_000);
    const login = repeaterLogin(ctx, KEY, 'wrong').catch((e: unknown) => e);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush(tagHex), ctx);
    expect(await login).toBeInstanceOf(TelemetryPushAsLoginError);
  });

  it('a subscribe still awaiting its grant when the link drops keeps its tag guarded for the lease it asked for', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 3600 }).catch((e: unknown) => e);
    sentOnly(ctx);
    const [tagHex] = [...ctx.rt.telemetrySubs.contactByTag.keys()];
    resetTelemetrySubscriptions(ctx, 'link lost');
    await vi.advanceTimersByTimeAsync(3_000_000);
    expect(await p).toBeInstanceOf(Error);
    const login = repeaterLogin(ctx, KEY, 'wrong').catch((e: unknown) => e);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush(tagHex), ctx);
    expect(await login).toBeInstanceOf(TelemetryPushAsLoginError);
  });

  it('after a disconnect, a renewal whose grant was lost keeps the tag guarded past the old lease', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 600, autoRenew: true });
    answer(ctx, grant(600));
    const sub = await p;
    // Renewal goes out at 480 s; the node applies it (lease to ~1080 s) but
    // its reply is lost.
    await vi.advanceTimersByTimeAsync(480_000);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    resetTelemetrySubscriptions(ctx, 'link lost');
    // Past the old lease plus the guard (600 + 300 s), inside the new one.
    await vi.advanceTimersByTimeAsync(1_000_000 - 500_000);
    const login = repeaterLogin(ctx, KEY, 'wrong').catch((e: unknown) => e);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush(sub.pushTagHex), ctx);
    expect(await login).toBeInstanceOf(TelemetryPushAsLoginError);
  });

  it('a disconnect while a grant is between its reply and its commit still guards the tag', async () => {
    vi.useFakeTimers();
    // Reset after each number of microtask turns, so one of them lands after
    // the reply resolves but before the subscription is recorded.
    for (let turns = 0; turns < 12; turns++) {
      const { ctx } = setup();
      const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 3600 }).catch((e: unknown) => e);
      answer(ctx, grant(3600));
      for (let i = 0; i < turns; i++) await Promise.resolve();
      const tagHex =
        [...ctx.rt.telemetrySubs.contactByTag.keys()][0] ?? pushTagHexOf(ctx.rt.telemetrySubs.tagByContact.get(KEY) ?? 0);
      resetTelemetrySubscriptions(ctx, 'link lost');
      await p;
      const guard = ctx.rt.telemetrySubs.guardTags.get(tagHex);
      expect(guard?.until, `reset after ${turns} turns`).toBeGreaterThanOrEqual(Date.now() + 3_600_000);
    }
  });

  it('a lost grant is bounded from when the wait gave up, not from the write', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const t0 = Date.now();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 3600, replyTimeoutMs: 1000 }).catch(
      (e: unknown) => e,
    );
    // The radio is slow to confirm the send; the reply wait only starts then.
    await vi.advanceTimersByTimeAsync(4_000);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await p).toBeInstanceOf(Error);
    const [tagHex] = [...ctx.rt.telemetrySubs.contactByTag.keys()];
    resetTelemetrySubscriptions(ctx, 'link lost');
    expect(ctx.rt.telemetrySubs.guardTags.get(tagHex)?.until).toBeGreaterThanOrEqual(
      t0 + 5_000 + 3_600_000 + TELEMETRY_TAG_GUARD_MS,
    );
  });

  it.each([
    ['ProtocolError', () => new ProtocolError(ERR_CODE.BAD_STATE, 'caller gave up')],
    ['TelemetrySubscribeRefusedError', () => new TelemetrySubscribeRefusedError(KEY)],
  ])('an abort after the request went out keeps the route and lease bound, even with a %s reason', async (_name, reason) => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const ac = new AbortController();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 3600, signal: ac.signal }).catch(
      (e: unknown) => e,
    );
    sentOnly(ctx);
    const [tagHex] = [...ctx.rt.telemetrySubs.contactByTag.keys()];
    ac.abort(reason());
    expect(await p).toBe(ac.signal.reason);
    expect(ctx.rt.telemetrySubs.contactByTag.get(tagHex)).toBe(KEY);
    resetTelemetrySubscriptions(ctx, 'link lost');
    expect(ctx.rt.telemetrySubs.guardTags.get(tagHex)?.until).toBeGreaterThanOrEqual(Date.now() + 3_600_000);
  });

  it('a grant shorter than asked for bounds the guard after a disconnect by the grant', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 3600 });
    answer(ctx, grant(600));
    const sub = await p;
    resetTelemetrySubscriptions(ctx, 'link lost');
    await vi.advanceTimersByTimeAsync(600_000 + TELEMETRY_TAG_GUARD_MS);
    const login = repeaterLogin(ctx, KEY, 'hunter2');
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush(sub.pushTagHex), ctx);
    await expect(login).resolves.toMatchObject({ role: 'admin' });
  });

  it('an UNSUBSCRIBE reply taken as the login reply rejects the login and still answers the unsubscribe', async () => {
    const { ctx, admin, ended } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    answer(ctx, grant(600));
    const sub = await p;
    const u = unsubscribeTelemetry(ctx, KEY);
    const reqTag = sentOnly(ctx);
    const login = repeaterLogin(ctx, KEY, '').catch((e: unknown) => e);
    // The node's UNSUBSCRIBE reply: 8 zero bytes and 2 random ones.
    repeaterAdminFeature.handle(
      PUSH.LOGIN_SUCCESS,
      loginSuccessFromReply(reqTag, Buffer.from('0000000000000000a1b2', 'hex')),
      ctx,
    );
    expect(await login).toMatchObject({ name: 'TelemetryPushAsLoginError', tagHex: reqTag, kind: 'unsubscribe' });
    expect(admin.getSession(KEY)).toBeNull();
    await expect(u).resolves.toBeUndefined();
    expect(ended).toEqual([{ contactKey: KEY, pushTagHex: sub.pushTagHex, reason: 'unsubscribed' }]);
  });

  it('a SUBSCRIBE reply taken as the login reply rejects the login', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 512 }).catch((e: unknown) => e);
    const reqTag = sentOnly(ctx);
    const login = repeaterLogin(ctx, KEY, '').catch((e: unknown) => e);
    // 512 s granted: its low byte is 0, which the companion reads as login OK.
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromReply(reqTag, grant(512)), ctx);
    expect(await login).toMatchObject({ name: 'TelemetryPushAsLoginError', tagHex: reqTag, kind: 'subscribe' });
    // The radio consumed the grant, so the subscribe times out (keeping its
    // route: the node did accept).
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    expect(await p).toBeInstanceOf(TelemetryNoReplyError);
    expect(ctx.rt.telemetrySubs.contactByTag.size).toBe(1);
    resetTelemetrySubscriptions(ctx);
  });

  it('a late UNSUBSCRIBE reply after its wait gave up still cannot log in', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const u = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    const reqTag = sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    expect(await u).toBeInstanceOf(Error);
    const login = repeaterLogin(ctx, KEY, '').catch((e: unknown) => e);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromReply(reqTag, Buffer.alloc(10)), ctx);
    expect(await login).toMatchObject({ kind: 'unsubscribe' });
  });

  it('an UNSUBSCRIBE aborted before its RESP_SENT still cannot log in with its reply', async () => {
    vi.useFakeTimers();
    const { ctx, admin } = setup();
    const ac = new AbortController();
    const u = unsubscribeTelemetry(ctx, KEY, { signal: ac.signal }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.rt.adminCorr.adminSentQueue).toHaveLength(1);
    // Written, then aborted before the radio answered: the request is on the air.
    ac.abort();
    expect(await u).toMatchObject({ name: 'AbortError' });
    const reqTag = sentOnly(ctx);
    const login = repeaterLogin(ctx, KEY, '').catch((e: unknown) => e);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromReply(reqTag, Buffer.alloc(10)), ctx);
    expect(await login).toMatchObject({ name: 'TelemetryPushAsLoginError', tagHex: reqTag, kind: 'unsubscribe' });
    expect(admin.getSession(KEY)).toBeNull();
    // The guard is bounded, as for a reply that timed out.
    await vi.advanceTimersByTimeAsync(TELEMETRY_TAG_GUARD_MS);
    const later = repeaterLogin(ctx, KEY, '');
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromReply(reqTag, Buffer.alloc(10)), ctx);
    await expect(later).resolves.toMatchObject({ role: 'guest' });
  });

  it('a SUBSCRIBE aborted before its RESP_SENT still cannot log in with its reply', async () => {
    const { ctx, admin } = setup();
    const ac = new AbortController();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 512, signal: ac.signal }).catch(
      (e: unknown) => e,
    );
    await flush();
    ac.abort();
    expect(await p).toMatchObject({ name: 'AbortError' });
    const reqTag = sentOnly(ctx);
    const login = repeaterLogin(ctx, KEY, '').catch((e: unknown) => e);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromReply(reqTag, grant(512)), ctx);
    expect(await login).toMatchObject({ name: 'TelemetryPushAsLoginError', tagHex: reqTag, kind: 'subscribe' });
    expect(admin.getSession(KEY)).toBeNull();
    resetTelemetrySubscriptions(ctx);
  });

  it('an UNSUBSCRIBE whose RESP_SENT came after its timeout still cannot log in with its reply', async () => {
    vi.useFakeTimers();
    const { ctx, admin, writes } = setup();
    const u = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    expect(await u).toBeInstanceOf(Error);
    const login = repeaterLogin(ctx, KEY, '').catch((e: unknown) => e);
    // The late RESP_SENT for the unsubscribe, dropped by its tombstone. It
    // might be another send's, so the login still waits.
    const reqTag = sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS - ADMIN_SENT_TIMEOUT_MS);
    expect(loginWrites(writes)).toBe(1);
    // The login's RESP_SENT; then a node reply later than the wait covered
    // lands on the login, and its guarded tag still gives it away.
    sentOnly(ctx);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromReply(reqTag, Buffer.alloc(10)), ctx);
    expect(await login).toMatchObject({ name: 'TelemetryPushAsLoginError', tagHex: reqTag, kind: 'unsubscribe' });
    expect(admin.getSession(KEY)).toBeNull();
  });

  it('a login reply whose server clock is not our push tag still logs in', async () => {
    const { ctx, admin } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    answer(ctx, grant(600));
    await p;
    const login = repeaterLogin(ctx, KEY, 'hunter2');
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush('00e8176b'), ctx);
    await expect(login).resolves.toMatchObject({ role: 'admin' });
    expect(admin.getSession(KEY)).not.toBeNull();
    resetTelemetrySubscriptions(ctx);
  });

  it('a trace whose tag equals a push tag is not resolved by the push', async () => {
    const { ctx, pushes } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    answer(ctx, grant(600));
    const sub = await p;
    const tag = Buffer.from(sub.pushTagHex, 'hex').readUInt32LE(0);
    const trace = repeaterTracePath(ctx, { tag, authCode: 7, pathHex: 'aa' });
    await flush();
    reply(ctx, sub.pushTagHex, pushBody(1_780_000_000, '01740192'));
    expect(pushes).toHaveLength(1);
    // PUSH_TRACE_DATA: [0x89][0][path_len][flags 0][tag][auth][hashes][snrs][final snr].
    const traceFrame = Buffer.alloc(15);
    traceFrame[0] = PUSH.TRACE_DATA;
    traceFrame[2] = 1;
    traceFrame.writeUInt32LE(tag, 4);
    traceFrame.writeUInt32LE(7, 8);
    traceFrame[12] = 0xaa;
    traceFrame.writeInt8(8, 13);
    traceFrame.writeInt8(12, 14);
    repeaterAdminFeature.handle(PUSH.TRACE_DATA, traceFrame, ctx);
    await expect(trace).resolves.toMatchObject({ tagHex: sub.pushTagHex });
    resetTelemetrySubscriptions(ctx);
  });
});

describe('logins wait out telemetry requests whose tag is not certain', () => {
  const PREFIX = PK.slice(0, 12);

  /** A real admin login reply from the node (its clock is no tag of ours). */
  function realLoginReply(): Buffer {
    return Buffer.concat([
      Buffer.from([PUSH.LOGIN_SUCCESS, 0x03]),
      Buffer.from(PREFIX, 'hex'),
      Buffer.from('00e8176b', 'hex'),
      Buffer.from([0x03, 0x01]),
    ]);
  }

  it("a login with no telemetry request outstanding is written in the caller's turn", async () => {
    const { ctx, writes } = setup();
    const login = repeaterLogin(ctx, KEY, 'hunter2');
    expect(loginWrites(writes)).toBe(1);
    sentOnly(ctx);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, realLoginReply(), ctx);
    await expect(login).resolves.toMatchObject({ role: 'admin' });
  });

  it('a login waits for a pending RESP_SENT, then goes out at once and still catches the reply', async () => {
    const { ctx, admin, writes } = setup();
    const u = unsubscribeTelemetry(ctx, KEY);
    const login = repeaterLogin(ctx, KEY, '').catch((e: unknown) => e);
    await flush();
    expect(loginWrites(writes)).toBe(0);
    const reqTag = sentOnly(ctx);
    await flush();
    expect(loginWrites(writes)).toBe(1);
    sentOnly(ctx);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromReply(reqTag, Buffer.alloc(10)), ctx);
    expect(await login).toMatchObject({ name: 'TelemetryPushAsLoginError', kind: 'unsubscribe' });
    expect(admin.getSession(KEY)).toBeNull();
    await expect(u).resolves.toBeUndefined();
  });

  it("a RESP_ERR does not end the wait even with nothing written since: it may be an older command's late error", async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    // E.g. a contact lookup whose waiter timed out answers NOT_FOUND late; it
    // lands on the unsubscribe, whose own RESP_SENT is then lost.
    const u = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    const login = repeaterLogin(ctx, KEY, 'hunter2');
    failOldestAdminSend(ctx, ERR_CODE.NOT_FOUND);
    expect(await u).toBeInstanceOf(ProtocolError);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS - 1);
    expect(loginWrites(writes)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(loginWrites(writes)).toBe(1);
    sentOnly(ctx);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, realLoginReply(), ctx);
    await expect(login).resolves.toMatchObject({ role: 'admin' });
  });

  it("a RESP_ERR that may be a later command's does not end the wait", async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    const u = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    const d = sendBinaryReq(ctx, KEY, Buffer.from([REQ_TYPE.GET_TELEMETRY_DATA])).catch((e: unknown) => e);
    const login = repeaterLogin(ctx, KEY, 'hunter2').catch((e: unknown) => e);
    // If U's RESP_SENT was lost, this error is D's.
    failOldestAdminSend(ctx, ERR_CODE.TABLE_FULL);
    expect(await u).toBeInstanceOf(ProtocolError);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS - 1);
    expect(loginWrites(writes)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(loginWrites(writes)).toBe(1);
    void [d, login];
  });

  it('a shifted credit stays doubtful when a RESP_ERR empties the queue', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    // A's RESP_SENT is lost: A takes U's, U takes C's. A later command D's
    // RESP_ERR then goes to C, and D's RESP_SENT to D: the queues empty
    // without a timeout.
    const req = () => sendBinaryReq(ctx, KEY, Buffer.from([REQ_TYPE.GET_TELEMETRY_DATA])).catch((e: unknown) => e);
    const a = req();
    const u = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    const c = req();
    const login = repeaterLogin(ctx, KEY, 'hunter2').catch((e: unknown) => e);
    sentOnly(ctx);
    sentOnly(ctx);
    const d = req();
    failOldestAdminSend(ctx, ERR_CODE.TABLE_FULL);
    sentOnly(ctx);
    expect(ctx.rt.adminCorr.adminSentQueue).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS - 1);
    expect(loginWrites(writes)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(loginWrites(writes)).toBe(1);
    void [a, u, c, d, login];
  });

  it('a shifted credit stays doubtful when a disconnect empties the queue, for a login after reconnect too', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    const req = () => sendBinaryReq(ctx, KEY, Buffer.from([REQ_TYPE.GET_TELEMETRY_DATA])).catch((e: unknown) => e);
    const a = req();
    const u = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    const c = req();
    sentOnly(ctx);
    sentOnly(ctx);
    resetAdmin(ctx, 'link lost');
    resetTelemetrySubscriptions(ctx, 'link lost');
    const login = repeaterLogin(ctx, KEY, 'hunter2').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS - 1);
    expect(loginWrites(writes)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(loginWrites(writes)).toBe(1);
    void [a, u, c, login];
  });

  it('a clean request is settled when the queues drain, so a later unrelated send does not hold the login', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    const u = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    sentOnly(ctx);
    expect(ctx.rt.telemetrySubs.unresolvedReqs.size).toBe(0);
    expect(ctx.rt.replyOrder.sentQueueListeners.size).toBe(0);
    // An unrelated send, still waiting for its RESP_SENT.
    const other = sendBinaryReq(ctx, KEY, Buffer.from([REQ_TYPE.GET_TELEMETRY_DATA])).catch((e: unknown) => e);
    void repeaterLogin(ctx, KEY, 'hunter2').catch(() => {});
    expect(loginWrites(writes)).toBe(1);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    void [u, other];
  });

  it('lapsed records are dropped by the next request, not kept forever', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    void unsubscribeTelemetry(ctx, KEY).catch(() => {});
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    expect(ctx.rt.telemetrySubs.unresolvedReqs.get(KEY)?.size).toBe(1);
    void unsubscribeTelemetry(ctx, KEY).catch(() => {});
    expect(ctx.rt.telemetrySubs.unresolvedReqs.get(KEY)?.size).toBe(1);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS * 2);
  });

  it('a RESP_SENT lost ahead shifts every credit: a clean-looking one waits until the queues settle', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    // A's RESP_SENT is lost. U's goes to A and the next send's (C) to U, which
    // looks clean. Only C, left without one, shows something went missing.
    const a = sendBinaryReq(ctx, KEY, Buffer.from([REQ_TYPE.GET_TELEMETRY_DATA])).catch((e: unknown) => e);
    const u = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    const c = sendBinaryReq(ctx, KEY, Buffer.from([REQ_TYPE.GET_TELEMETRY_DATA])).catch((e: unknown) => e);
    const login = repeaterLogin(ctx, KEY, 'hunter2').catch((e: unknown) => e);
    sentOnly(ctx);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(loginWrites(writes)).toBe(0);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    expect(await c).toBeInstanceOf(Error);
    expect(loginWrites(writes)).toBe(0);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS - ADMIN_SENT_TIMEOUT_MS - 1);
    expect(loginWrites(writes)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(loginWrites(writes)).toBe(1);
    void a;
    void u;
    void login;
  });

  it('a request started while a released login resumes is still waited for', async () => {
    const { ctx, writes } = setup();
    const ac = new AbortController();
    const u1 = unsubscribeTelemetry(ctx, KEY, { signal: ac.signal }).catch((e: unknown) => e);
    ac.abort();
    await u1;
    const login = repeaterLogin(ctx, KEY, 'hunter2');
    // U1's RESP_SENT releases the login, and before the login resumes a
    // second unsubscribe goes out.
    sentOnly(ctx);
    let u2: Promise<unknown> | undefined;
    queueMicrotask(() => {
      u2 = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    });
    await flush();
    expect(u2).toBeDefined();
    expect(loginWrites(writes)).toBe(0);
    const reqTag = sentOnly(ctx);
    await flush();
    expect(loginWrites(writes)).toBe(1);
    sentOnly(ctx);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, realLoginReply(), ctx);
    await expect(login).resolves.toMatchObject({ role: 'admin' });
    reply(ctx, reqTag, Buffer.alloc(10));
    await expect(u2).resolves.toBeUndefined();
  });

  it('a disconnect while a login waits rejects it, and it is never sent', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    void unsubscribeTelemetry(ctx, KEY).catch(() => {});
    const login = repeaterLogin(ctx, KEY, 'hunter2').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    resetAdmin(ctx, 'link lost');
    resetTelemetrySubscriptions(ctx, 'link lost');
    expect(await login).toMatchObject({ message: 'link lost' });
    // The request may still be answered: a new login still waits it out.
    void repeaterLogin(ctx, KEY, 'hunter2').catch(() => {});
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS - 1_000 - 1);
    expect(loginWrites(writes)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    // Only the new login went out.
    expect(loginWrites(writes)).toBe(1);
  });

  it('a disconnect while a login waits clears its wait timer and listener at once', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    void unsubscribeTelemetry(ctx, KEY).catch(() => {});
    const listenersBefore = ctx.rt.replyOrder.sentQueueListeners.size;
    const timersBefore = vi.getTimerCount();
    const login = repeaterLogin(ctx, KEY, 'hunter2').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.rt.replyOrder.sentQueueListeners.size).toBe(listenersBefore + 1);
    expect(vi.getTimerCount()).toBe(timersBefore + 1);
    resetAdmin(ctx, 'session stopped');
    expect(await login).toMatchObject({ message: 'session stopped' });
    expect(ctx.rt.replyOrder.sentQueueListeners.size).toBe(listenersBefore);
    // resetAdmin cleared the unsubscribe's own RESP_SENT timer too.
    expect(vi.getTimerCount()).toBeLessThan(timersBefore);
    resetTelemetrySubscriptions(ctx);
  });

  it('a lost RESP_SENT: the node answers under an unknown tag before the login goes out, which then succeeds', async () => {
    vi.useFakeTimers();
    const { ctx, admin, writes } = setup();
    // The UNSUBSCRIBE's RESP_SENT is lost. The SUBSCRIBE queued behind it
    // goes out when it times out, and its RESP_SENT goes to the
    // unsubscribe's tombstone, so neither request's tag is known for sure.
    const u = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    const s = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    expect(await u).toBeInstanceOf(Error);
    const login = repeaterLogin(ctx, KEY, 'hunter2');
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(loginWrites(writes)).toBe(0);
    // The node's UNSUBSCRIBE reply, under the tag the session never learned:
    // with no login pending, the companion pushes it unmatched.
    reply(ctx, 'deadbeef', Buffer.alloc(10));
    expect(admin.getSession(KEY)).toBeNull();
    // At most ADMIN_REPLY_TIMEOUT_MS after the subscribe was written.
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS - 3_000 - 1);
    expect(loginWrites(writes)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(loginWrites(writes)).toBe(1);
    expect(await s).toBeInstanceOf(Error);
    sentOnly(ctx);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, realLoginReply(), ctx);
    await expect(login).resolves.toMatchObject({ role: 'admin' });
    resetTelemetrySubscriptions(ctx);
  });

  it('a RESP_SENT that a tombstone ahead may have taken the real one of does not end the wait', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    // An unrelated request whose RESP_SENT times out, leaving a tombstone.
    const other = sendBinaryReq(ctx, KEY, Buffer.from([REQ_TYPE.GET_TELEMETRY_DATA])).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    const u = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    const login = repeaterLogin(ctx, KEY, 'hunter2').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS - 1_000);
    expect(await other).toBeInstanceOf(Error);
    // The tombstone drops one RESP_SENT (late, or the unsubscribe's own), so
    // the next one may belong to whatever was sent after the unsubscribe.
    sentOnly(ctx);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(loginWrites(writes)).toBe(0);
    // ADMIN_REPLY_TIMEOUT_MS after the unsubscribe was written.
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS - ADMIN_SENT_TIMEOUT_MS + 1_000 - 1);
    expect(loginWrites(writes)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(loginWrites(writes)).toBe(1);
    void u;
    void login;
  });

  it('never waits more than ADMIN_REPLY_TIMEOUT_MS, even for a request started meanwhile', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    const u1 = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    expect(await u1).toBeInstanceOf(Error);
    const login = repeaterLogin(ctx, KEY, 'hunter2').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(14_000);
    const u2 = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS - 14_000 - 1);
    expect(loginWrites(writes)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(loginWrites(writes)).toBe(1);
    void u2;
    void login;
  });

  it('a request to another contact does not hold back the login', async () => {
    const { ctx, state, writes } = setup();
    const other = addContact(state, {
      key: `c:${'ff'.repeat(32)}`,
      kind: 'repeater',
      name: 'Valley',
      publicKeyHex: 'ff'.repeat(32),
    });
    const u = unsubscribeTelemetry(ctx, other.key).catch((e: unknown) => e);
    void repeaterLogin(ctx, KEY, 'hunter2').catch((e: unknown) => e);
    expect(loginWrites(writes)).toBe(1);
    void u;
  });
});

// #134: companion firmware before v1.18 (ver code 13) drops every push, so
// subscribeTelemetry refuses to send; a node that never answers rejects with a
// type of its own rather than a bare timeout.
describe('companion firmware gate and no-reply error (#134)', () => {
  const binaryReqs = (writes: Buffer[]) => writes.filter((w) => w[0] === CMD.SEND_BINARY_REQ);

  it('rejects before sending on a companion with ver code 13', async () => {
    const { ctx, writes } = setup();
    ctx.rt.link.firmwareVerCode = 13;
    const err = await subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TelemetryPushesUnsupportedError);
    expect(err).toMatchObject({ firmwareVerCode: 13, minVerCode: 14 });
    expect(binaryReqs(writes)).toHaveLength(0);
    expect(ctx.rt.telemetrySubs.queues.size).toBe(0);
    expect(ctx.rt.telemetrySubs.contactByTag.size).toBe(0);
  });

  it('argument errors and an aborted signal still come first', async () => {
    const { ctx } = setup();
    ctx.rt.link.firmwareVerCode = 13;
    await expect(subscribeTelemetry(ctx, KEY, { minDeltas: [] })).rejects.toThrow(RangeError);
    const reason = new Error('caller gave up');
    await expect(subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, signal: AbortSignal.abort(reason) })).rejects.toBe(
      reason,
    );
  });

  it('rechecks at its turn: DEVICE_INFO may report 13 while it is queued', async () => {
    vi.useFakeTimers();
    const { ctx, writes } = setup();
    const u = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    const s = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS }).catch((e: unknown) => e);
    ctx.rt.link.firmwareVerCode = 13;
    answer(ctx, Buffer.from([0]));
    await u;
    expect(await s).toBeInstanceOf(TelemetryPushesUnsupportedError);
    expect(binaryReqs(writes)).toHaveLength(1); // the UNSUBSCRIBE only
    expect(ctx.rt.telemetrySubs.contactByTag.size).toBe(0);
  });

  it('keeps a caller abort reason that is itself an earlier timeout', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const earlier = new AdminReplyTimeoutError('tag:deadbeef', 1); // what an earlier request's wait rejected with
    const ac = new AbortController();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, signal: ac.signal }).catch((e: unknown) => e);
    sentOnly(ctx);
    ac.abort(earlier);
    expect(await p).toBe(earlier);
    resetTelemetrySubscriptions(ctx);
  });

  it.each([14, 0])('sends on ver code %i (0: DEVICE_INFO not read on this connection)', async (verCode) => {
    const { ctx, writes } = setup();
    ctx.rt.link.firmwareVerCode = verCode;
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    answer(ctx, grant(3600));
    await expect(p).resolves.toMatchObject({ grantedSecs: 3600 });
    expect(binaryReqs(writes)).toHaveLength(1);
    resetTelemetrySubscriptions(ctx);
  });

  it('unsubscribe still goes out on ver code 13: its reply is the one the companion waits for', async () => {
    const { ctx, writes } = setup();
    ctx.rt.link.firmwareVerCode = 13;
    const u = unsubscribeTelemetry(ctx, KEY);
    answer(ctx, Buffer.from([0]));
    await expect(u).resolves.toBeUndefined();
    expect(binaryReqs(writes)).toHaveLength(1);
  });

  it('a subscribe or unsubscribe the node never answers rejects with TelemetryNoReplyError', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const s = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, replyTimeoutMs: 5_000 }).catch((e: unknown) => e);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(5_000);
    const subErr = await s;
    expect(subErr).toBeInstanceOf(TelemetryNoReplyError);
    expect(subErr).toMatchObject({ contactKey: KEY, request: 'subscribe', timeoutMs: 5_000 });
    expect((subErr as Error).message).toMatch(/timed out/);

    const u = unsubscribeTelemetry(ctx, KEY).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    sentOnly(ctx);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    expect(await u).toMatchObject({ request: 'unsubscribe', timeoutMs: ADMIN_REPLY_TIMEOUT_MS });
    resetTelemetrySubscriptions(ctx);
  });

  it('a radio that never confirms the send, an abort or a disconnect is not "no reply"', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    // No RESP_SENT: the radio, not the node, went quiet.
    const lost = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    expect(await lost).not.toBeInstanceOf(TelemetryNoReplyError);

    const ac = new AbortController();
    const aborted = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, signal: ac.signal }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    sentOnly(ctx);
    ac.abort(new Error('gave up'));
    expect(await aborted).toMatchObject({ message: 'gave up' });

    const dropped = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    sentOnly(ctx);
    resetAdmin(ctx, 'link lost');
    resetTelemetrySubscriptions(ctx, 'link lost');
    const err = await dropped;
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TelemetryNoReplyError);
  });
});

// #126: a node keeps its lease after the app exits. The app saves the push
// tags with getTelemetryPushLeases and guards them in the next process.
describe('push leases across a restart', () => {
  /** A subscription granted for `secs`, then the process exits (the link
   *  drops with it). Returns the saved leases. */
  async function leasesLeftBy(secs: number): Promise<{ leases: TelemetryPushLease[]; tagHex: string }> {
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: secs });
    answer(ctx, grant(secs));
    const sub = await p;
    resetTelemetrySubscriptions(ctx, 'session stopped');
    return { leases: listTelemetryPushLeases(ctx), tagHex: sub.pushTagHex };
  }

  it('lists a live subscription with its expiry, and keeps listing it after a disconnect', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 600 });
    answer(ctx, grant(600));
    const sub = await p;
    const live = listTelemetryPushLeases(ctx);
    expect(live).toEqual([{ contactKey: KEY, pushTagHex: sub.pushTagHex, leaseEndsAt: sub.expiresAt }]);
    resetTelemetrySubscriptions(ctx, 'link lost');
    expect(listTelemetryPushLeases(ctx)).toEqual(live);
    // Listed through the guard margin, then dropped.
    await vi.advanceTimersByTimeAsync(600_000 + TELEMETRY_TAG_GUARD_MS - 1);
    expect(listTelemetryPushLeases(ctx)).toEqual(live);
    await vi.advanceTimersByTimeAsync(1);
    expect(listTelemetryPushLeases(ctx)).toEqual([]);
  });

  it('lists a lease a subscribe may have started without its grant arriving', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 3600 }).catch((e: unknown) => e);
    sentOnly(ctx);
    const tagHex = pushTagHexOf(ctx.rt.telemetrySubs.tagByContact.get(KEY) ?? 0);
    // Still awaiting the grant: up to the time asked from now.
    expect(listTelemetryPushLeases(ctx)).toEqual([
      { contactKey: KEY, pushTagHex: tagHex, leaseEndsAt: Date.now() + 3_600_000 },
    ]);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);
    expect(await p).toBeInstanceOf(Error);
    // Gave up: up to the time asked from when it gave up.
    expect(listTelemetryPushLeases(ctx)).toEqual([
      { contactKey: KEY, pushTagHex: tagHex, leaseEndsAt: Date.now() + 3_600_000 },
    ]);
    resetTelemetrySubscriptions(ctx);
  });

  it('a seeded tag makes a push taken as a login reply reject that login, until the lease ends', async () => {
    vi.useFakeTimers();
    const { leases, tagHex } = await leasesLeftBy(600);

    // A new process without the saved leases: the push logs in as admin.
    const bare = setup();
    const fooled = repeaterLogin(bare.ctx, KEY, 'wrong');
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush(tagHex), bare.ctx);
    await expect(fooled).resolves.toMatchObject({ role: 'admin' });

    const { ctx, admin } = setup();
    guardTelemetryPushLeases(ctx, JSON.parse(JSON.stringify(leases)));
    expect(listTelemetryPushLeases(ctx)).toEqual(leases);
    await vi.advanceTimersByTimeAsync(590_000);
    const login = repeaterLogin(ctx, KEY, 'wrong').catch((e: unknown) => e);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush(tagHex), ctx);
    expect(await login).toMatchObject({ name: 'TelemetryPushAsLoginError', contactKey: KEY, tagHex, kind: 'push' });
    expect(admin.getSession(KEY)).toBeNull();
    // A disconnect in the new process keeps the guard.
    resetTelemetrySubscriptions(ctx, 'link lost');
    await vi.advanceTimersByTimeAsync(10_000 + TELEMETRY_TAG_GUARD_MS - 1);
    const stillGuarded = repeaterLogin(ctx, KEY, 'wrong').catch((e: unknown) => e);
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush(tagHex), ctx);
    expect(await stillGuarded).toBeInstanceOf(TelemetryPushAsLoginError);
    // Past the lease and its margin, a node clock equal to the tag logs in.
    await vi.advanceTimersByTimeAsync(1);
    const later = repeaterLogin(ctx, KEY, 'hunter2');
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush(tagHex), ctx);
    await expect(later).resolves.toMatchObject({ role: 'admin' });
    expect(listTelemetryPushLeases(ctx)).toEqual([]);
  });

  it('a new subscription avoids a seeded tag, and a refusal bounds its minted tag by the seeded lease', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.25);
    try {
      const { leases, tagHex } = await leasesLeftBy(3600);
      const { ctx } = setup();
      guardTelemetryPushLeases(ctx, leases);
      // Offered the seeded tag first, then another.
      random.mockReturnValueOnce(0.25).mockReturnValue(0.75);
      const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 60 }).catch((e: unknown) => e);
      const minted = pushTagHexOf(ctx.rt.telemetrySubs.tagByContact.get(KEY) ?? 0);
      expect(minted).not.toBe(tagHex);
      answer(ctx, grant(0));
      expect(await p).toBeInstanceOf(TelemetrySubscribeRefusedError);
      // The node moved the old lease onto the minted tag: after a
      // disconnect it stays guarded until that lease ends.
      resetTelemetrySubscriptions(ctx, 'link lost');
      expect(listTelemetryPushLeases(ctx)).toEqual(
        expect.arrayContaining([{ contactKey: KEY, pushTagHex: minted, leaseEndsAt: leases[0].leaseEndsAt }]),
      );
    } finally {
      random.mockRestore();
    }
  });

  it('an acknowledged unsubscribe ends the seeded leases for that node', async () => {
    vi.useFakeTimers();
    const { leases, tagHex } = await leasesLeftBy(3600);
    const { ctx } = setup();
    guardTelemetryPushLeases(ctx, leases);
    const u = unsubscribeTelemetry(ctx, KEY);
    answer(ctx, Buffer.alloc(10));
    await u;
    // Only a push already crossing the mesh is still covered.
    expect(listTelemetryPushLeases(ctx)).toEqual([{ contactKey: KEY, pushTagHex: tagHex, leaseEndsAt: Date.now() }]);
    await vi.advanceTimersByTimeAsync(TELEMETRY_TAG_GUARD_MS);
    expect(listTelemetryPushLeases(ctx)).toEqual([]);
    const login = repeaterLogin(ctx, KEY, 'hunter2');
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFromPush(tagHex), ctx);
    await expect(login).resolves.toMatchObject({ role: 'admin' });
  });

  it('skips leases already over and tags this session routes, and keeps a longer guard', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 600 });
    answer(ctx, grant(600));
    const sub = await p;
    const now = Date.now();
    guardTelemetryPushLeases(ctx, [
      { contactKey: KEY, pushTagHex: sub.pushTagHex, leaseEndsAt: now + 7_200_000 },
      { contactKey: KEY, pushTagHex: '010000c0', leaseEndsAt: now - TELEMETRY_TAG_GUARD_MS },
      { contactKey: KEY, pushTagHex: '020000C0', leaseEndsAt: now + 60_000 },
      { contactKey: KEY, pushTagHex: '020000c0', leaseEndsAt: now + 30_000 },
    ]);
    expect(ctx.rt.telemetrySubs.guardTags.has(sub.pushTagHex)).toBe(false);
    expect(listTelemetryPushLeases(ctx)).toEqual([
      { contactKey: KEY, pushTagHex: sub.pushTagHex, leaseEndsAt: sub.expiresAt },
      { contactKey: KEY, pushTagHex: '020000c0', leaseEndsAt: now + 60_000 },
    ]);
    resetTelemetrySubscriptions(ctx);
  });

  it('rejects a malformed entry with RangeError and applies none of them', () => {
    const { ctx } = setup();
    const good = { contactKey: KEY, pushTagHex: '030000c0', leaseEndsAt: Date.now() + 60_000 };
    const bad: unknown[] = [
      { ...good, contactKey: '' },
      { ...good, pushTagHex: 'c0' },
      { ...good, pushTagHex: '030000cg' },
      { ...good, leaseEndsAt: Number.NaN },
      { ...good, leaseEndsAt: '1' },
      null,
    ];
    for (const entry of bad) {
      expect(() => guardTelemetryPushLeases(ctx, [good, entry as TelemetryPushLease])).toThrow(RangeError);
    }
    expect(listTelemetryPushLeases(ctx)).toEqual([]);
  });
});

describe('push leases after a local expiry', () => {
  it('keeps listing an expired lease through the guard margin', async () => {
    vi.useFakeTimers();
    const { ctx, ended } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 60 });
    answer(ctx, grant(60));
    const sub = await p;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(ended.map((e) => e.reason)).toEqual(['expired']);
    // The node's lease started when the request reached it, a little later:
    // a push it sent just before its own expiry may still be on the way.
    const lease = { contactKey: KEY, pushTagHex: sub.pushTagHex, leaseEndsAt: sub.expiresAt };
    expect(listTelemetryPushLeases(ctx)).toEqual([lease]);
    await vi.advanceTimersByTimeAsync(TELEMETRY_TAG_GUARD_MS - 1_001);
    expect(listTelemetryPushLeases(ctx)).toEqual([lease]);
    await vi.advanceTimersByTimeAsync(1);
    expect(listTelemetryPushLeases(ctx)).toEqual([]);
    // A disconnect now guards it for the margin from now, which covers it.
    resetTelemetrySubscriptions(ctx, 'link lost');
    expect(listTelemetryPushLeases(ctx)).toEqual([{ ...lease, leaseEndsAt: Date.now() }]);
  });

  it('a re-subscribe after expiry lists the new lease', async () => {
    vi.useFakeTimers();
    const { ctx } = setup();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 60 });
    answer(ctx, grant(60));
    await p;
    await vi.advanceTimersByTimeAsync(61_000);
    const again = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS, timeoutSecs: 600 });
    answer(ctx, grant(600));
    const sub = await again;
    expect(listTelemetryPushLeases(ctx)).toEqual([
      { contactKey: KEY, pushTagHex: sub.pushTagHex, leaseEndsAt: sub.expiresAt },
    ]);
    resetTelemetrySubscriptions(ctx);
  });

  it('rejects a tag without bit 31, which the session never hands out', () => {
    const { ctx } = setup();
    // 0x6a1ccb84 little-endian: a plausible node clock, not a push tag.
    expect(() =>
      guardTelemetryPushLeases(ctx, [{ contactKey: KEY, pushTagHex: '84cb1c6a', leaseEndsAt: Date.now() + 60_000 }]),
    ).toThrow(RangeError);
    expect(listTelemetryPushLeases(ctx)).toEqual([]);
  });
});

// #124: a status request goes out as CMD_SEND_BINARY_REQ, so the companion
// matches its reply by tag, and a push or another request's reply from the
// same node keeps its own tag instead of being key-matched as the status.
describe('telemetry replies while a status request is pending', () => {
  function statusResponse(body: Buffer): Buffer {
    return Buffer.concat([Buffer.from([PUSH.STATUS_RESPONSE, 0]), Buffer.from(PK.slice(0, 12), 'hex'), body]);
  }

  /** A fw-1.19 RepeaterStats blob, padded to its 16-byte block as decrypted. */
  function statusBlob(battMv: number): Buffer {
    const b = Buffer.alloc(60);
    b.writeUInt16LE(battMv, 0);
    b.writeInt16LE(-110, 4);
    return b;
  }

  function setupWithStatus() {
    const h = setup();
    const statuses: Array<{ contactKey: string; payloadHex: string; fields: Array<{ name: string; value: unknown }> }> = [];
    h.events.on('repeaterStatus', (s) => statuses.push(s));
    return { ...h, statuses };
  }

  it('a push routes by its tag and the status reply by its own', async () => {
    const { ctx, writes, pushes, statuses } = setupWithStatus();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    answer(ctx, grant(600));
    const sub = await p;
    await sendStatusReq(ctx, KEY);
    const statusWrite = writes.at(-1);
    expect(statusWrite?.[0]).toBe(CMD.SEND_BINARY_REQ);
    expect(statusWrite?.subarray(33, 38).toString('hex')).toBe('0100000000');
    const statusTag = sentOnly(ctx);

    reply(ctx, sub.pushTagHex, pushBody(1_780_000_000, '01740192'));
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ contactKey: KEY, pushTagHex: sub.pushTagHex, timestamp: 1_780_000_000 });
    expect(statuses).toEqual([]);

    reply(ctx, statusTag, statusBlob(4100));
    await flush();
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({ contactKey: KEY, payloadHex: statusBlob(4100).toString('hex') });
    expect(statuses[0].fields[0]).toMatchObject({ name: 'Battery', value: 4.1 });
    expect(pushes).toHaveLength(1);
    resetTelemetrySubscriptions(ctx);
  });

  it('a SUBSCRIBE reply that lands after a status request still answers the subscribe', async () => {
    const { ctx, statuses } = setupWithStatus();
    const p = subscribeTelemetry(ctx, KEY, { minDeltas: DELTAS });
    await flush();
    const subTag = sentOnly(ctx);
    await sendStatusReq(ctx, KEY);
    const statusTag = sentOnly(ctx);
    reply(ctx, subTag, grant(600));
    await expect(p).resolves.toMatchObject({ contactKey: KEY, grantedSecs: 600 });
    expect(statuses).toEqual([]);
    reply(ctx, statusTag, statusBlob(4100));
    await flush();
    expect(statuses).toHaveLength(1);
    resetTelemetrySubscriptions(ctx);
  });

  it('still reports a PUSH_STATUS_RESPONSE it did not ask for (another app on the radio)', () => {
    const { ctx, statuses } = setupWithStatus();
    repeaterAdminFeature.handle(PUSH.STATUS_RESPONSE, statusResponse(statusBlob(4200)), ctx);
    expect(statuses).toHaveLength(1);
    expect(statuses[0].fields[0]).toMatchObject({ name: 'Battery', value: 4.2 });
  });
});
