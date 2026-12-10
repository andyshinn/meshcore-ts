import { handleStatusReq, PERM_ACL, REQ_TYPE, type RepeaterRequestEvent, toHex } from '@andyshinn/meshcore-mock-radio';
import type { MockRadioFixtures } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe, expect, vi } from 'vitest';
import { Errors, type Models, Protocol } from '../../../src/index.js';
import { ADMIN_REPLY_TIMEOUT_MS, ADMIN_SENT_TIMEOUT_MS } from '../../../src/model/timeouts';
import { reconnect } from './support/drive';
import { advanceUntil, connect, keyOf, settle, test } from './support/mockRadio';
import { placeNode, REACHES, type Reach, untilSettled } from './support/remoteAdmin';

// Telemetry subscriptions (REQ_TYPE_SUBSCRIBE / UNSUBSCRIBE) against a
// simple_repeater (fw-1.19: examples/simple_repeater/MyMesh.cpp:461-503 and the
// push loop at :1458-1499) and a simple_sensor (SensorMesh.cpp:280-319,
// :1126-1174). The node reads its sensors every 60 s and pushes
// [push_tag][timestamp][LPP] when a watched value moved by more than its min
// delta; the companion hands the push over as an unmatched
// PUSH_BINARY_RESPONSE, which the session routes by push tag.

const { LPP_TYPE, TELEM_CHANNEL_SELF } = Protocol;

/** Watch the node's own battery voltage, pushing on a change over 0.05 V. */
const VOLTAGE_DELTA = [{ channel: TELEM_CHANNEL_SELF, type: LPP_TYPE.VOLTAGE, delta: 0.05 }];

type Fixtures = Pick<MockRadioFixtures, 'world' | 'radio' | 'transport'>;

/** A repeater with a default region (needed for SUBSCRIBE), logged in with `password`. */
async function repeaterLoggedIn(
  { world, radio, transport }: Fixtures,
  opts: { reach?: Reach; password?: string; defaultRegion?: string | null; acl?: 'read-only' } = {},
) {
  const region = opts.defaultRegion === undefined ? '#ops' : opts.defaultRegion;
  const hill = world.repeater({
    name: 'Hilltop',
    password: 'hunter2',
    battMv: 4020,
    telemetry: [{ channel: 2, type: 'TEMPERATURE', value: 21.5 }],
    ...(region !== null ? { regions: [region], defaultRegion: region } : {}),
    ...(opts.acl ? { acl: [{ node: radio, role: opts.acl }] } : {}),
  });
  placeNode(world, radio, hill, opts.reach ?? 'direct');
  radio.knows(hill);
  const connected = await connect({ radio, transport });
  const key = keyOf(hill);
  await untilSettled(connected.session.repeaterLogin(key, opts.password ?? 'hunter2'));
  await settle(1_000);
  connected.events.clear();
  const requests: RepeaterRequestEvent[] = [];
  hill.on('request', (e) => requests.push(e));
  return { ...connected, hill, key, requests };
}

describe.each(REACHES)('repeater telemetry subscription (fw-1.19), %s', (reach) => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  test('subscribe, receive pushes on change, unsubscribe', async ({ world, radio, transport }) => {
    const { session, events, hill, key } = await repeaterLoggedIn({ world, radio, transport }, { reach });

    // 7200 s asked; the repeater caps it at TELEM_SUBSCRIBE_MAX_SECS.
    const sub = await untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA, timeoutSecs: 7200 }));
    expect(sub).toMatchObject({ contactKey: key, grantedSecs: 3600, scopeName: '#ops', autoRenew: false });
    expect(Protocol.isPushTag(Buffer.from(sub.pushTagHex, 'hex').readUInt32LE(0))).toBe(true);
    expect(sub.expiresAt - sub.subscribedAt).toBe(3_600_000);
    expect(session.getTelemetrySubscription(key)).toEqual(sub);
    expect(radio).toHaveReceivedCommand('SEND_BINARY_REQ', (c) => c.data[0] === REQ_TYPE.SUBSCRIBE);

    // First read: every watched value differs from the zeroed snapshot.
    await settle(65_000);
    const pushes = () => events.of('telemetryPush').map(([p]) => p);
    expect(pushes()).toHaveLength(1);
    expect(pushes()[0]).toMatchObject({ contactKey: key, pushTagHex: sub.pushTagHex });
    expect(pushes()[0].fields.map((f) => [f.channel, f.name, f.value])).toEqual([
      [1, 'Voltage', 4.02],
      [2, 'Temperature', 21.5],
    ]);
    expect(Math.abs(pushes()[0].timestamp - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(65);
    expect(hill).toHaveSentOnAir('RESPONSE');

    // Unchanged (and a change under the delta): no push.
    hill.state.battMv = 4050;
    await settle(120_000);
    expect(pushes()).toHaveLength(1);

    // Over the delta: one push.
    hill.state.battMv = 3900;
    await settle(60_000);
    expect(pushes()).toHaveLength(2);
    expect(pushes()[1].fields[0]).toMatchObject({ name: 'Voltage', value: 3.9 });

    await untilSettled(session.unsubscribeTelemetry(key));
    expect(events.of('telemetrySubscriptionEnded').map(([e]) => e)).toEqual([
      { contactKey: key, pushTagHex: sub.pushTagHex, reason: 'unsubscribed' },
    ]);
    expect(session.getTelemetrySubscription(key)).toBeNull();
    hill.state.battMv = 3500;
    await settle(120_000);
    expect(pushes()).toHaveLength(2);
  });
});

describe('repeater telemetry subscription (fw-1.19)', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  test('a read-only client may subscribe', async ({ world, radio, transport }) => {
    const { session, key } = await repeaterLoggedIn({ world, radio, transport }, { password: '', acl: 'read-only' });
    expect(session.admin.getSession(key)).toMatchObject({ aclPermissionsBits: PERM_ACL.READ_ONLY });
    const sub = await untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }));
    expect(sub.grantedSecs).toBe(3600);
  });

  test('a guest gets no reply, so subscribe and unsubscribe time out', async ({ world, radio, transport }) => {
    const { session, key, requests } = await repeaterLoggedIn({ world, radio, transport }, { password: '' });
    expect(session.admin.getSession(key)).toMatchObject({ role: 'guest' });

    await expect(untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }))).rejects.toMatchObject({
      name: 'TelemetryNoReplyError',
      contactKey: key,
      request: 'subscribe',
    });
    await expect(untilSettled(session.unsubscribeTelemetry(key))).rejects.toBeInstanceOf(Errors.TelemetryNoReplyError);
    expect(requests.map((r) => [r.reqType, r.replied])).toEqual([
      [REQ_TYPE.SUBSCRIBE, false],
      [REQ_TYPE.UNSUBSCRIBE, false],
    ]);
    expect(session.getTelemetrySubscriptions()).toEqual([]);
  });

  test('a repeater without a default region refuses', async ({ world, radio, transport }) => {
    const { session, key } = await repeaterLoggedIn({ world, radio, transport }, { defaultRegion: null });
    const result = untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }));
    await expect(result).rejects.toBeInstanceOf(Errors.TelemetrySubscribeRefusedError);
    expect(session.getTelemetrySubscription(key)).toBeNull();
  });

  test('min deltas the node would refuse are rejected before sending', async ({ world, radio, transport }) => {
    const { session, key } = await repeaterLoggedIn({ world, radio, transport });
    await expect(session.subscribeTelemetry(key, { minDeltas: [] })).rejects.toThrow(RangeError);
    expect(radio).not.toHaveReceivedCommand('SEND_BINARY_REQ');
  });

  test('without auto-renew the subscription expires on both ends', async ({ world, radio, transport }) => {
    const { session, events, hill, key } = await repeaterLoggedIn({ world, radio, transport });
    const sub = await untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA, timeoutSecs: 150 }));
    expect(sub.grantedSecs).toBe(150);
    await settle(65_000);
    expect(events.of('telemetryPush')).toHaveLength(1);

    await settle(90_000);
    expect(events.of('telemetrySubscriptionEnded').map(([e]) => e)).toEqual([
      { contactKey: key, pushTagHex: sub.pushTagHex, reason: 'expired' },
    ]);
    expect(session.getTelemetrySubscription(key)).toBeNull();

    // The node has stopped too: a change past expiry pushes nothing.
    hill.state.battMv = 3000;
    await settle(180_000);
    expect(events.of('telemetryPush')).toHaveLength(1);
    expect(radio.frameLog.ofType('SEND_BINARY_REQ', 'in')).toHaveLength(1);
  });

  test('auto-renew re-subscribes with the same tag before expiry', async ({ world, radio, transport }) => {
    const { session, events, hill, key } = await repeaterLoggedIn({ world, radio, transport });
    const sub = await untilSettled(
      session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA, timeoutSecs: 300, autoRenew: true }),
    );

    await settle(19 * 60_000);
    const subscribes = radio.frameLog.ofType('SEND_BINARY_REQ', 'in');
    // Renewed at 80 % of 300 s, counted from each request's send: every
    // 240 s, so four times in 19 minutes.
    expect(subscribes.length).toBe(5);
    const now = session.getTelemetrySubscription(key);
    expect(now).toMatchObject({ pushTagHex: sub.pushTagHex, grantedSecs: 300, autoRenew: true });
    expect(now?.expiresAt).toBeGreaterThan(Date.now());
    expect(events.of('telemetrySubscriptionEnded')).toEqual([]);

    // Pushes still arrive under the same tag.
    events.clear();
    hill.state.battMv = 3700;
    await settle(60_000);
    expect(events.of('telemetryPush').map(([p]) => p.pushTagHex)).toEqual([sub.pushTagHex]);
  });

  test('auto-renew that fails lets the subscription expire with the error', async ({ world, radio, transport }) => {
    const { session, events, hill, key } = await repeaterLoggedIn({ world, radio, transport });
    const sub = await untilSettled(
      session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA, timeoutSecs: 300, autoRenew: true }),
    );
    // The node stops answering SUBSCRIBE (e.g. out of range).
    hill.requestHandlers.set(REQ_TYPE.SUBSCRIBE, () => undefined);

    await settle(6 * 60_000);
    expect(events.of('telemetrySubscriptionEnded').map(([e]) => e)).toEqual([
      { contactKey: key, pushTagHex: sub.pushTagHex, reason: 'expired', error: expect.stringMatching(/timed out/) },
    ]);
    expect(session.getTelemetrySubscription(key)).toBeNull();
  });

  // #135: an app that serialises its mesh requests behind a lock passes it
  // as `autoRenew: { acquire }`, so a renewal never lands in the middle of
  // its login, whose reply the companion would take the SUBSCRIBE reply for.
  test('auto-renew under an app lock waits out a login holding it', async ({ world, radio, transport }) => {
    const { session, events, key } = await repeaterLoggedIn({ world, radio, transport });
    let held: Promise<void> = Promise.resolve();
    const acquire = vi.fn(async () => {
      const prev = held;
      let release!: () => void;
      held = new Promise((resolve) => {
        release = resolve;
      });
      await prev;
      return release;
    });
    const withLock = async <T>(fn: () => Promise<T>): Promise<T> => {
      const release = await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    };
    const sub = await untilSettled(
      withLock(() =>
        session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA, timeoutSecs: 300, autoRenew: { acquire } }),
      ),
    );
    acquire.mockClear();

    // The renewal falls due (80 % of 300 s) while the app logs in again,
    // then lingers holding its lock.
    await advanceUntil(() => Date.now() >= sub.subscribedAt + 239_000, { timeoutMs: 300_000 });
    let releaseApp!: () => void;
    const appHolds = withLock(async () => {
      await session.repeaterLogin(key, 'hunter2');
      await new Promise<void>((resolve) => {
        releaseApp = resolve;
      });
    });
    await advanceUntil(() => releaseApp !== undefined, { what: 'the login' });
    await advanceUntil(() => Date.now() >= sub.subscribedAt + 245_000);
    expect(acquire).toHaveBeenCalledTimes(2); // the app's, then the renewal's
    expect(radio.frameLog.ofType('SEND_BINARY_REQ', 'in')).toHaveLength(1);

    releaseApp();
    await untilSettled(appHolds);
    await advanceUntil(() => (session.getTelemetrySubscription(key)?.subscribedAt ?? 0) > sub.subscribedAt, {
      what: 'the renewal',
    });
    const [login] = radio.frameLog.ofType('SEND_LOGIN', 'in').slice(-1);
    const [renewal] = radio.frameLog.ofType('SEND_BINARY_REQ', 'in').slice(-1);
    expect(renewal.seq).toBeGreaterThan(login.seq);
    expect(session.getTelemetrySubscription(key)).toMatchObject({ pushTagHex: sub.pushTagHex, autoRenew: true });
    expect(events.of('telemetrySubscriptionEnded')).toEqual([]);
    // The lock is free again once the renewal's reply is in.
    await untilSettled(withLock(async () => undefined));
  });

  test('concurrent subscriptions to two nodes route pushes by tag', async ({ world, radio, transport }) => {
    const nodes = ['North', 'South'].map((name, i) => {
      const node = world.repeater({
        name,
        password: 'pw',
        battMv: 4000 + i * 100,
        regions: ['#ops'],
        defaultRegion: '#ops',
      });
      world.link(radio, node, { snr: 9, rssi: -70 });
      radio.knows(node);
      return node;
    });
    const { session, events } = await connect({ radio, transport });
    const keys = nodes.map(keyOf);
    for (const key of keys) await untilSettled(session.repeaterLogin(key, 'pw'));
    const subs = [];
    for (const key of keys) subs.push(await untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA })));
    expect(subs[0].pushTagHex).not.toBe(subs[1].pushTagHex);

    await settle(65_000);
    const byKey = new Map(events.of('telemetryPush').map(([p]) => [p.contactKey, p]));
    expect(byKey.get(keys[0])?.fields[0].value).toBe(4);
    expect(byKey.get(keys[1])?.fields[0].value).toBe(4.1);
    expect(byKey.get(keys[0])?.pushTagHex).toBe(subs[0].pushTagHex);
    expect(byKey.get(keys[1])?.pushTagHex).toBe(subs[1].pushTagHex);
  });

  test('a link drop in the turn the grant arrives installs nothing', async ({ world, radio, transport }) => {
    // Drop the link from inside the session's own frame handling, right after
    // it has taken in the SUBSCRIBE reply: the grant is in hand, but the
    // session has already torn the connection down when it would commit it.
    let dropOnGrant = false;
    const onData = transport.onData.bind(transport);
    transport.onData = (cb) =>
      onData((chunk) => {
        cb(chunk);
        if (dropOnGrant && chunk[0] === 0x8c) {
          dropOnGrant = false;
          transport.faults.disconnect();
        }
      });
    const { session, events, key } = await repeaterLoggedIn({ world, radio, transport });
    dropOnGrant = true;
    const result = untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA, autoRenew: true }));
    await expect(result).rejects.toThrow('transport disconnected');
    expect(radio).toHaveReceivedCommand('SEND_BINARY_REQ', (c) => c.data[0] === REQ_TYPE.SUBSCRIBE);
    expect(session.getTelemetrySubscriptions()).toEqual([]);
    expect(events.of('telemetrySubscriptionEnded')).toEqual([]);
    // No renewal fires later on the dead subscription.
    await settle(2 * 3600_000);
    expect(radio.frameLog.ofType('SEND_BINARY_REQ', 'in')).toHaveLength(1);
  });

  test('a disconnect ends tracked subscriptions', async ({ world, radio, transport }) => {
    const { session, events, key } = await repeaterLoggedIn({ world, radio, transport });
    const sub = await untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA, autoRenew: true }));
    session.stop();
    expect(events.of('telemetrySubscriptionEnded').map(([e]) => e)).toEqual([
      { contactKey: key, pushTagHex: sub.pushTagHex, reason: 'disconnected' },
    ]);
    expect(session.getTelemetrySubscriptions()).toEqual([]);
  });

  // #99: stop() fired its teardown events while the session still took
  // commands, so a listener re-subscribing from one raced the rest of the
  // shutdown onto the wire.
  test('stop() refuses commands sent from its teardown listeners', async ({ world, radio, transport }) => {
    const { session, key } = await repeaterLoggedIn({ world, radio, transport });
    await untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }));
    const framesBefore = radio.frameLog.ofType('SEND_BINARY_REQ', 'in').length;
    const fromListener: Promise<unknown>[] = [];
    session.events.on('telemetrySubscriptionEnded', () => {
      fromListener.push(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }));
      // A command with no isCommandable() check of its own.
      fromListener.push(session.sendStatusReq(key));
    });

    session.stop();

    expect(fromListener).toHaveLength(2);
    const [resub, status] = await Promise.allSettled(fromListener);
    expect(resub).toMatchObject({ status: 'rejected' });
    expect(status).toMatchObject({ status: 'fulfilled', value: { ok: false } });
    await settle(1_000);
    expect(radio.frameLog.ofType('SEND_BINARY_REQ', 'in')).toHaveLength(framesBefore);
    expect(radio).not.toHaveReceivedCommand('SEND_STATUS_REQ');
    expect(session.getTelemetrySubscriptions()).toEqual([]);
  });
});

describe('a login while an UNSUBSCRIBE has lost its RESP_SENT (#97)', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  // The companion matches a pending login by the node's 4-byte key prefix
  // only (MyMesh.cpp onContactResponse), so with a login pending, the node's
  // UNSUBSCRIBE reply (all zeros after its tag) comes back as a guest login.
  // Its tag would give it away, but with the RESP_SENT lost the session never
  // learned it. So the login waits for the reply to pass first.
  test('waits for the reply to pass, then logs in with the real reply', async ({ world, radio, transport }) => {
    const { session, key, requests } = await repeaterLoggedIn({ world, radio, transport });
    const logins = () => radio.frameLog.ofType('SEND_LOGIN', 'in').length;
    const before = logins();
    transport.faults.replyTo('SEND_BINARY_REQ', { drop: true });
    let unsubErr: unknown;
    void session.unsubscribeTelemetry(key).catch((e: unknown) => {
      unsubErr = e;
    });
    const login = session.repeaterLogin(key, 'hunter2');
    await settle(ADMIN_SENT_TIMEOUT_MS);
    expect(unsubErr).toBeInstanceOf(Error);
    // The node answered, and the companion pushed the reply unmatched: no
    // login was pending yet.
    expect(requests.map((r) => [r.reqType, r.replied])).toEqual([[REQ_TYPE.UNSUBSCRIBE, true]]);
    expect(logins()).toBe(before);
    await settle(ADMIN_REPLY_TIMEOUT_MS - ADMIN_SENT_TIMEOUT_MS - 100);
    expect(logins()).toBe(before);
    await expect(untilSettled(login)).resolves.toMatchObject({ role: 'admin' });
    expect(logins()).toBe(before + 1);
    expect(session.admin.getSession(key)).toMatchObject({ role: 'admin' });
  });
});

describe("a login after a SUBSCRIBE is credited an orphaned send's RESP_SENT (#156)", () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  // A DM's RESP_SENT comes after its wait timed out and its tombstone expired,
  // so nothing drops it: it is credited to the SUBSCRIBE written meanwhile,
  // with the DM's tag. The queues are empty again by then, so the SUBSCRIBE's
  // tag looked certain and the login went out with the node's SUBSCRIBE reply
  // still to come. While an orphaned reply may still come, a RESP_SENT
  // credit counts as out of step, so the login waits.
  test('waits instead of taking the tag as certain', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 9, rssi: -70 });
    radio.knows(alice);
    const { session, key } = await repeaterLoggedIn({ world, radio, transport });
    const logins = () => radio.frameLog.ofType('SEND_LOGIN', 'in').length;
    const before = logins();

    // Past the DM's 5 s wait and its 5 s tombstone.
    transport.faults.replyTo('SEND_TXT_MSG', { delay: 11_000 });
    await session.sendDmText(keyOf(alice), 'hi', 'm1');
    await settle(10_500);

    // The SUBSCRIBE's own RESP_SENT comes after the DM's.
    transport.faults.replyTo('SEND_BINARY_REQ', { delay: 3_000 });
    void session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }).catch(() => {});
    // The DM's RESP_SENT has come: credited to the SUBSCRIBE.
    await settle(1_000);

    const login = session.repeaterLogin(key, 'hunter2');
    await settle(100);
    expect(logins()).toBe(before);
    await expect(untilSettled(login)).resolves.toMatchObject({ role: 'admin' });
    expect(logins()).toBe(before + 1);
  });
});

// #126: the node keeps a lease after the app exits. The companion matches a
// pending login by the node's 4-byte key prefix only (MyMesh.cpp
// onContactResponse), so a push under the old lease that lands while a new
// process logs in to the node becomes the login's reply: a successful login
// when the push timestamp's low byte is 0. A new process knows the old push
// tag only if the app carried it over.
describe('telemetry push leases across an app restart (#126)', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  /** Subscribe in one session, save its leases, exit, and start a new
   *  session on the same radio (guarding the saved leases unless `guard` is
   *  false). Then make the node push, with a timestamp whose low byte is 0,
   *  while a login with a wrong password to it is pending. */
  async function loginDuringOldLeasePush(fixtures: Fixtures, guard: boolean) {
    const first = await repeaterLoggedIn(fixtures);
    const { hill, key } = first;
    const sub = await untilSettled(first.session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }));
    // Through JSON, as an app would persist them.
    const saved: Models.TelemetryPushLease[] = JSON.parse(JSON.stringify(first.session.getTelemetryPushLeases()));
    expect(saved).toEqual([{ contactKey: key, pushTagHex: sub.pushTagHex, leaseEndsAt: sub.expiresAt }]);

    const next = await reconnect(fixtures.radio, first.session, fixtures.transport, {
      beforeStart: (s) => (guard ? s.guardTelemetryPushLeases(saved) : undefined),
    });
    // The node reads every 60 s of its clock; pick a read whose push
    // timestamp has a 0 low byte, and move the watched value just before it.
    let readAt = hill.state.lastReadTime;
    while (readAt % 256 !== 0 || readAt < hill.rtc.now() + 70) readAt += 60;
    await settle((readAt - hill.rtc.now()) * 1000 - 2_000);
    hill.state.battMv = 3500;
    await settle(1_500 - (hill.rtc.nowMs() % 1_000));
    const login = next.session.repeaterLogin(key, 'wrong').catch((e: unknown) => e);
    return { ...next, key, hill, sub, saved, login: await untilSettled(login) };
  }

  test('without the saved leases, the old push logs the new session in', async ({ world, radio, transport }) => {
    const { login, logs } = await loginDuringOldLeasePush({ world, radio, transport }, false);
    expect(login).toMatchObject({ role: 'readWrite' });
    expect(logs.filter((l) => l.level === 'warn')).toEqual([]);
  });

  test('guarded saved leases reject that login, and an unsubscribe ends them', async ({ world, radio, transport }) => {
    const { session, login, key, hill, sub, saved, events } = await loginDuringOldLeasePush(
      { world, radio, transport },
      true,
    );
    expect(login).toBeInstanceOf(Errors.TelemetryPushAsLoginError);
    expect(login).toMatchObject({ contactKey: key, tagHex: sub.pushTagHex, kind: 'push' });
    expect(session.admin.getSession(key)).toBeNull();
    // Not routed: the old lease's pushes fire no telemetryPush.
    expect(events.of('telemetryPush')).toEqual([]);
    expect(session.getTelemetryPushLeases()).toEqual(saved);

    // The node keeps one subscription per client, so an UNSUBSCRIBE from the
    // new session ends the old lease; only a push already crossing the mesh
    // is still covered.
    await untilSettled(session.repeaterLogin(key, 'hunter2'));
    await untilSettled(session.unsubscribeTelemetry(key));
    expect(session.getTelemetryPushLeases()).toEqual([
      { contactKey: key, pushTagHex: sub.pushTagHex, leaseEndsAt: Date.now() },
    ]);
    const pushes = () => radio.frameLog.ofType('BINARY_RESPONSE', 'out').length;
    const before = pushes();
    hill.state.battMv = 3000;
    await settle(120_000);
    expect(pushes()).toBe(before);
    await settle(5 * 60_000); // the guard margin
    expect(session.getTelemetryPushLeases()).toEqual([]);
  });
});

describe('repeater telemetry subscription (fw-1.18)', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.18' } });

  test('a 1.18 repeater does not know SUBSCRIBE and never answers', async ({ world, radio, transport }) => {
    const { session, key, requests } = await repeaterLoggedIn({ world, radio, transport });
    // Same error as a guest login on 1.19: nothing tells the two apart.
    await expect(untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }))).rejects.toBeInstanceOf(
      Errors.TelemetryNoReplyError,
    );
    expect(requests.map((r) => [r.reqType, r.replied])).toEqual([[REQ_TYPE.SUBSCRIBE, false]]);
  });
});

// Companion 1.17 (ver code 13) drops every unmatched binary response, so a
// granted subscription's pushes would never reach the app (mock profile
// `unhandledResponsePush: false`, upstream companion-v1.17.1 MyMesh.cpp:736-747).
describe('telemetry subscription on a 1.17 companion (#134)', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.17' } });

  test('subscribe is refused before anything goes on the air', async ({ world, radio, transport }) => {
    const { session, key } = await repeaterLoggedIn({ world, radio, transport });
    expect(session.state.getDeviceInfo().firmwareVerCode).toBe(13);
    const err = await session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.TelemetryPushesUnsupportedError);
    expect(err).toMatchObject({ firmwareVerCode: 13, minVerCode: 14 });
    expect(radio).not.toHaveReceivedCommand('SEND_BINARY_REQ');
    expect(session.getTelemetrySubscriptions()).toEqual([]);
  });

  test('unsubscribe still goes out (its reply would get through)', async ({ world, radio, transport }) => {
    const { session, key, requests } = await repeaterLoggedIn({ world, radio, transport });
    // The 1.17 repeater has no UNSUBSCRIBE either, so it stays silent.
    await expect(untilSettled(session.unsubscribeTelemetry(key))).rejects.toBeInstanceOf(Errors.TelemetryNoReplyError);
    expect(radio).toHaveReceivedCommand('SEND_BINARY_REQ', (c) => c.data[0] === REQ_TYPE.UNSUBSCRIBE);
    expect(requests.map((r) => [r.reqType, r.replied])).toEqual([[REQ_TYPE.UNSUBSCRIBE, false]]);
  });
});

/** A sensor with a default region, logged in with `password`. */
async function sensorLoggedIn({ world, radio, transport }: Fixtures, password = 'password') {
  const probe = world.sensor({
    name: 'Soil Probe',
    battMv: 3870,
    guestPassword: 'guest',
    roPassword: 'ro',
    defaultRegion: '#farm',
    telemetry: [{ channel: 2, type: 'TEMPERATURE', value: 18.5 }],
  });
  placeNode(world, radio, probe, 'direct');
  radio.knows(probe);
  const connected = await connect({ radio, transport });
  const key = keyOf(probe);
  await untilSettled(connected.session.repeaterLogin(key, password));
  await settle(1_000);
  connected.events.clear();
  return { ...connected, probe, key };
}

const TEMP_DELTA = [{ channel: 2, type: LPP_TYPE.TEMPERATURE, delta: 0.5 }];

describe('sensor telemetry subscription (fw-1.19)', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  test('admin subscribes and gets pushes when the watched reading moves', async ({ world, radio, transport }) => {
    const { session, events, probe, key } = await sensorLoggedIn({ world, radio, transport });
    const sub = await untilSettled(session.subscribeTelemetry(key, { minDeltas: TEMP_DELTA, timeoutSecs: 600 }));
    expect(sub).toMatchObject({ grantedSecs: 600, scopeName: '#farm' });

    await settle(65_000);
    const pushes = () => events.of('telemetryPush').map(([p]) => p);
    expect(pushes().map((p) => p.fields.map((f) => [f.channel, f.name, f.value]))).toEqual([
      [
        [1, 'Voltage', 3.87],
        [2, 'Temperature', 18.5],
      ],
    ]);

    // Voltage isn't watched: a battery change alone pushes nothing.
    probe.battMv = 3500;
    await settle(120_000);
    expect(pushes()).toHaveLength(1);
  });

  test('a guest-password login gets no reply', async ({ world, radio, transport }) => {
    const { session, key } = await sensorLoggedIn({ world, radio, transport }, 'guest');
    await expect(untilSettled(session.subscribeTelemetry(key, { minDeltas: TEMP_DELTA }))).rejects.toThrow(/timed out/);
  });

  test('a shared read-only login may subscribe, but not to GPS movement', async ({ world, radio, transport }) => {
    const { session, key } = await sensorLoggedIn({ world, radio, transport }, 'ro');
    const gps = [{ channel: 1, type: LPP_TYPE.GPS, delta: 25 }];
    await expect(untilSettled(session.subscribeTelemetry(key, { minDeltas: gps }))).rejects.toBeInstanceOf(
      Errors.TelemetrySubscribeRefusedError,
    );
    const sub = await untilSettled(session.subscribeTelemetry(key, { minDeltas: TEMP_DELTA }));
    expect(sub.scopeName).toBe('#farm');
  });

  // The firmware stores a SUBSCRIBE's push tag before checking the request
  // (SensorMesh.cpp:281, simple_repeater MyMesh.cpp:465), so a refused one
  // moves the lease an earlier connection left onto the new tag (#98).
  test('a refused subscribe after a restart still routes the lease it moved', async ({ world, radio, transport }) => {
    const first = await sensorLoggedIn({ world, radio, transport }, 'ro');
    const old = await untilSettled(first.session.subscribeTelemetry(first.key, { minDeltas: TEMP_DELTA }));
    const { session, events } = await reconnect(radio, first.session, transport);
    await untilSettled(session.repeaterLogin(first.key, 'ro'));
    const gps = [{ channel: 1, type: LPP_TYPE.GPS, delta: 25 }];
    await expect(untilSettled(session.subscribeTelemetry(first.key, { minDeltas: gps }))).rejects.toBeInstanceOf(
      Errors.TelemetrySubscribeRefusedError,
    );
    const subscribe = radio.frameLog.ofType('SEND_BINARY_REQ', 'in').at(-1);
    const minted = Buffer.from(subscribe?.frame.data.subarray(1, 5) ?? []).toString('hex');
    expect(minted).not.toBe(old.pushTagHex);

    // The old lease (temperature, an hour) makes its first push, every value
    // having moved from the zeroed snapshot, under the minted tag.
    await settle(65_000);
    expect(events.of('telemetryPush').map(([p]) => p)).toMatchObject([{ contactKey: first.key, pushTagHex: minted }]);
    // And a later subscribe keeps that tag.
    const sub = await untilSettled(session.subscribeTelemetry(first.key, { minDeltas: TEMP_DELTA }));
    expect(sub.pushTagHex).toBe(minted);
  });
});

describe('sensor telemetry subscription (fw-1.18)', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.18' } });

  test('a 1.18 sensor subscribes and does not cap the lifetime', async ({ world, radio, transport }) => {
    const { session, events, key } = await sensorLoggedIn({ world, radio, transport });
    const sub = await untilSettled(session.subscribeTelemetry(key, { minDeltas: TEMP_DELTA, timeoutSecs: 7200 }));
    expect(sub.grantedSecs).toBe(7200);
    await settle(65_000);
    expect(events.of('telemetryPush')).toHaveLength(1);
    await untilSettled(session.unsubscribeTelemetry(key));
    expect(events.of('telemetrySubscriptionEnded').map(([e]) => e.reason)).toEqual(['unsubscribed']);
  });
});

// #124: sent as CMD_SEND_STATUS_REQ, a status request is matched by the node's
// 4-byte key prefix only, and the companion strips the first 4 bytes of
// whatever that node sends next (companion MyMesh.cpp onContactResponse), so a
// push that arrived first became the STATUS_RESPONSE, without its push tag.
// The session sends it as CMD_SEND_BINARY_REQ, matched by tag, so the push
// comes over unmatched under its push tag.
describe('a push that arrives while a status request is pending (#124)', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19' } });

  test('is emitted as telemetryPush, and the status is reported', async ({ world, radio, transport }) => {
    const { session, events, hill, key } = await repeaterLoggedIn({ world, radio, transport });
    // The status reply leaves 15 s late, so the next push overtakes it.
    const built: string[] = [];
    hill.requestHandlers.set(REQ_TYPE.GET_STATUS, (req, node) => {
      const reply = handleStatusReq(req, node);
      if (!reply) throw new Error('no status reply');
      built.push(toHex(reply));
      return { reply, delay: 15_000 };
    });
    const sub = await untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }));
    const pushes = () => events.of('telemetryPush').map(([p]) => p);
    await advanceUntil(() => pushes().length === 1, { what: 'the first push', timeoutMs: 70_000, stepMs: 250 });

    // The next read, about 60 s after the first, pushes the new voltage.
    hill.state.battMv = 3900;
    await settle(50_000);
    expect(await session.sendStatusReq(key)).toEqual({ ok: true });
    await advanceUntil(() => pushes().length === 2, { what: 'the second push', timeoutMs: 15_000, stepMs: 100 });
    expect(events.of('repeaterStatus')).toEqual([]);
    await advanceUntil(() => events.of('repeaterStatus').length > 0, {
      what: 'the status reply',
      timeoutMs: 20_000,
      stepMs: 100,
    });

    expect(radio).not.toHavePushed('STATUS_RESPONSE');
    expect(pushes()[1]).toMatchObject({ contactKey: key, pushTagHex: sub.pushTagHex });
    expect(pushes()[1].fields[0]).toMatchObject({ channel: 1, name: 'Voltage', value: 3.9 });
    const statuses = events.of('repeaterStatus').map(([s]) => s);
    expect(built).toHaveLength(1);
    expect(statuses).toHaveLength(1);
    expect(statuses[0].payloadHex.startsWith(built[0])).toBe(true);
    expect(statuses[0].fields[0]).toMatchObject({ name: 'Battery', value: 3.9 });
    expect(pushes()).toHaveLength(2);
  });
});
