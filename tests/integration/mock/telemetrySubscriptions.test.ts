import type { LppReading } from '@andyshinn/meshcore-mock-radio';
import type { MockRadioFixtures } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe, expect } from 'vitest';
import { Models, Protocol } from '../../../src/index.js';
import { connect, keyOf, settle, test } from './support/mockRadio';
import { placeNode, REACHES, type Reach, untilSettled } from './support/remoteAdmin';

// Telemetry subscriptions (REQ_TYPE_SUBSCRIBE / UNSUBSCRIBE): a 1.19 repeater
// (simple_repeater/MyMesh.cpp handleRequest + loop) and a sensor
// (simple_sensor/SensorMesh.cpp, since 1.18; GPS movement deltas since 1.19).
// The node re-reads its telemetry every 60 s and pushes to each live
// subscriber whose monitored values moved past their deltas. A new client's
// snapshot is all zeros, so the first read after subscribing pushes whenever
// a watched value is further than its delta from zero (true for these tests).

const { LPP_TYPE } = Protocol;
const VOLTAGE_DELTA = [{ channel: 1, type: LPP_TYPE.VOLTAGE, minDelta: 0.05 }];

type Fixtures = Pick<MockRadioFixtures, 'world' | 'radio' | 'transport'>;

/** A session logged in to Hilltop (`regions` default `['#west']`, the default region). */
async function repeaterSession(
  { world, radio, transport }: Fixtures,
  opts: { reach?: Reach; password?: string; regions?: string[] } = {},
) {
  const regions = opts.regions ?? ['#west'];
  const hill = world.repeater({
    name: 'Hilltop',
    password: 'hunter2',
    roPassword: 'look',
    battMv: 4020,
    regions,
    defaultRegion: regions[0],
  });
  placeNode(world, radio, hill, opts.reach ?? 'direct');
  radio.knows(hill);
  const connected = await connect({ radio, transport });
  const key = keyOf(hill);
  await untilSettled(connected.session.repeaterLogin(key, opts.password ?? 'hunter2'));
  await settle(1_000);
  connected.events.clear();
  return { ...connected, hill, key };
}

const voltages = (pushes: [Models.TelemetryPushEvent][]) =>
  pushes.map(([p]) => p.fields.find((f) => f.name === 'Voltage')?.value);

describe.each(REACHES)('fw-1.19 repeater telemetry subscription, %s', (reach) => {
  test('subscribe, receive pushes on change, unsubscribe', async ({ world, radio, transport }) => {
    const { session, events, hill, key } = await repeaterSession({ world, radio, transport }, { reach });

    const res = await untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA, timeoutSecs: 7200 }));
    // The repeater clamps to TELEM_SUBSCRIBE_MAX_SECS and names the scope it pushes in.
    expect(res).toMatchObject({ granted: true, expirySecs: 3600, scope: '#west' });
    expect(session.getTelemetrySubscription(key)).toMatchObject({ contactKey: key, pushTag: res.pushTag, scope: '#west' });

    // First read after subscribing: pushed (4.02 V is past the delta from the zeroed snapshot).
    await settle(61_000);
    expect(voltages(events.of('telemetryPush'))).toEqual([4.02]);
    const [first] = events.of('telemetryPush')[0];
    expect(first).toMatchObject({ contactKey: key, pushTag: res.pushTag });
    expect(Math.abs(first.timestamp - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(61);

    // Within the delta: nothing. Past it: pushed.
    hill.state.battMv = 4000;
    await settle(60_000);
    expect(voltages(events.of('telemetryPush'))).toEqual([4.02]);
    hill.state.battMv = 3900;
    await settle(60_000);
    expect(voltages(events.of('telemetryPush'))).toEqual([4.02, 3.9]);

    // A plain telemetry request alongside the subscription stays on repeaterTelemetry.
    await session.sendTelemetryReq(key);
    await settle(5_000);
    expect(events.of('repeaterTelemetry')).toHaveLength(1);
    expect(events.of('telemetryPush')).toHaveLength(2);

    await untilSettled(session.unsubscribeTelemetry(key));
    expect(events.of('telemetrySubscriptionEnded')).toEqual([[{ contactKey: key, reason: 'unsubscribed' }]]);
    expect(session.getTelemetrySubscriptions()).toEqual([]);
    hill.state.battMv = 3500;
    await settle(120_000);
    expect(events.of('telemetryPush')).toHaveLength(2);
    expect(radio).toHaveReceivedCommand('SEND_BINARY_REQ', { publicKey: hill.publicKey });
  });
});

describe('fw-1.19 repeater telemetry subscription, edge cases', () => {
  test('a read-only login may subscribe', async ({ world, radio, transport }) => {
    const { session, key } = await repeaterSession({ world, radio, transport }, { password: 'look' });
    expect(session.admin.getSession(key)).toMatchObject({ role: 'readOnly', aclPermissionsBits: 1 });
    await expect(untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }))).resolves.toMatchObject({
      granted: true,
    });
  });

  test('a guest login gets no reply', async ({ world, radio, transport }) => {
    const { session, key } = await repeaterSession({ world, radio, transport }, { password: '' });
    await expect(untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }))).rejects.toThrow(
      /no reply within .*read-only login/,
    );
    expect(session.getTelemetrySubscriptions()).toEqual([]);
  });

  test('a repeater with no region refuses', async ({ world, radio, transport }) => {
    const { session, events, key } = await repeaterSession({ world, radio, transport }, { regions: [] });
    const res = await untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }));
    expect(res).toEqual({ granted: false, expirySecs: 0, scope: null, pushTag: res.pushTag, expiresAt: null });
    await settle(61_000);
    expect(events.of('telemetryPush')).toEqual([]);
    expect(session.getTelemetrySubscriptions()).toEqual([]);
  });

  test('the subscription expires on both sides', async ({ world, radio, transport }) => {
    const { session, events, hill, key } = await repeaterSession({ world, radio, transport });
    await untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA, timeoutSecs: 90 }));
    await settle(61_000);
    expect(events.of('telemetryPush')).toHaveLength(1);
    await settle(30_000 + Models.TELEMETRY_PUSH_GRACE_MS);
    expect(events.of('telemetrySubscriptionEnded')).toEqual([[{ contactKey: key, reason: 'expired' }]]);
    hill.state.battMv = 3000;
    await settle(120_000);
    expect(events.of('telemetryPush')).toHaveLength(1);
  });
});

describe('fw-1.18 repeater telemetry subscription', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.18' } });

  test('the repeater ignores SUBSCRIBE: rejects with an explanation, session unaffected', async ({
    world,
    radio,
    transport,
  }) => {
    const { session, events, key } = await repeaterSession({ world, radio, transport });
    await expect(untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }))).rejects.toThrow(
      /no reply within 20000ms \(repeaters before firmware 1\.19/,
    );
    expect(session.getTelemetrySubscriptions()).toEqual([]);
    // Later requests are unaffected.
    await session.sendTelemetryReq(key);
    await settle(5_000);
    expect(events.of('repeaterTelemetry')).toHaveLength(1);
    expect(events.of('telemetryPush')).toEqual([]);
  });
});

/** A sensor at `gps` reporting a GPS reading, with an admin session. */
async function sensorSession({ world, radio, transport }: Fixtures, password = 'password') {
  let gps = { lat: 45.5, lon: -122.6, alt: 50 };
  const probe = world.sensor({
    name: 'Tracker',
    battMv: 3870,
    roPassword: 'look',
    defaultRegion: '#west',
    telemetry: (): readonly LppReading[] => [{ channel: 2, type: 'GPS', value: gps }],
  });
  placeNode(world, radio, probe, 'direct');
  radio.knows(probe);
  const connected = await connect({ radio, transport });
  const key = keyOf(probe);
  await untilSettled(connected.session.repeaterLogin(key, password));
  await settle(1_000);
  connected.events.clear();
  return {
    ...connected,
    key,
    moveTo: (next: typeof gps) => {
      gps = next;
    },
  };
}

const gpsValues = (pushes: [Models.TelemetryPushEvent][]) =>
  pushes.map(([p]) => p.fields.find((f) => f.name === 'GPS')?.value);

describe('fw-1.19 sensor telemetry subscription', () => {
  test('a GPS min delta is a movement distance in metres', async ({ world, radio, transport }) => {
    const { session, events, key, moveTo } = await sensorSession({ world, radio, transport });
    const res = await untilSettled(
      session.subscribeTelemetry(key, { minDeltas: [{ channel: 2, type: LPP_TYPE.GPS, minDelta: 100 }] }),
    );
    expect(res).toMatchObject({ granted: true, scope: '#west' });
    await settle(61_000);
    expect(gpsValues(events.of('telemetryPush'))).toEqual(['45.5,-122.6,50']);

    // ~56 m north: under the threshold.
    moveTo({ lat: 45.5005, lon: -122.6, alt: 50 });
    await settle(60_000);
    expect(events.of('telemetryPush')).toHaveLength(1);
    // ~222 m from the last push: moved.
    moveTo({ lat: 45.502, lon: -122.6, alt: 50 });
    await settle(60_000);
    expect(gpsValues(events.of('telemetryPush'))).toEqual(['45.5,-122.6,50', '45.502,-122.6,50']);
  });

  test('a shared (read-only password) login may not ask for a GPS delta', async ({ world, radio, transport }) => {
    const { session, key } = await sensorSession({ world, radio, transport }, 'look');
    const gps = { channel: 2, type: LPP_TYPE.GPS, minDelta: 100 };
    await expect(untilSettled(session.subscribeTelemetry(key, { minDeltas: [gps] }))).resolves.toMatchObject({
      granted: false,
    });
    await expect(untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }))).resolves.toMatchObject({
      granted: true,
    });
  });
});

describe('fw-1.19 sensor telemetry subscription, no initial push', () => {
  test('a watched value still at zero is not pushed after subscribing', async ({ world, radio, transport }) => {
    let door = 0;
    const probe = world.sensor({
      name: 'Door',
      defaultRegion: '#west',
      telemetry: (): readonly LppReading[] => [{ channel: 2, type: 'SWITCH', value: door }],
    });
    placeNode(world, radio, probe, 'direct');
    radio.knows(probe);
    const { session, events } = await connect({ radio, transport });
    const key = keyOf(probe);
    await untilSettled(session.repeaterLogin(key, 'password'));
    await settle(1_000);
    events.clear();

    // 0.6 is stored as 0 (truncated), so the 0 → 1 step still pushes.
    const deltas = [{ channel: 2, type: LPP_TYPE.SWITCH, minDelta: 0.6 }];
    await expect(untilSettled(session.subscribeTelemetry(key, { minDeltas: deltas }))).resolves.toMatchObject({
      granted: true,
    });
    await settle(121_000);
    expect(events.of('telemetryPush')).toEqual([]);
    door = 1;
    await settle(60_000);
    expect(events.of('telemetryPush').map(([p]) => p.fields.find((f) => f.channel === 2)?.value)).toEqual([1]);
  });
});

describe('fw-1.18 sensor telemetry subscription', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.18' } });

  test('sensors support SUBSCRIBE before 1.19', async ({ world, radio, transport }) => {
    const { session, events, key } = await sensorSession({ world, radio, transport });
    const res = await untilSettled(session.subscribeTelemetry(key, { minDeltas: VOLTAGE_DELTA }));
    // The sensor does not clamp the timeout.
    expect(res).toMatchObject({ granted: true, expirySecs: 3600, scope: '#west' });
    await settle(61_000);
    expect(voltages(events.of('telemetryPush'))).toEqual([3.87]);
  });
});
