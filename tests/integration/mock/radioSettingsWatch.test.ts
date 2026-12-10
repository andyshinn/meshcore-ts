import { type GpsSensorSettings, gpsSensorSettings, type MockRadio } from '@andyshinn/meshcore-mock-radio';
import { describe, expect, vi } from 'vitest';
import { advanceUntil, connect, settle, test } from './support/mockRadio';

// watchRadioSettings(): a GET_CUSTOM_VARS poll for settings that change on
// the device itself (the GPS toggle on the radio's screen), which firmware
// never pushes. Off unless subscribed; one shared timer at the shortest
// subscribed interval (floor 10 s, default 60 s).

/** A board with GPS on, fresh for each test (the hook is stateful). */
const gpsTest = test.extend<{ gps: GpsSensorSettings }>({
  gps: [
    async ({ radio }, use) => {
      const gps = gpsSensorSettings({ active: true, intervalSec: 900 });
      radio.sensors = gps;
      await use(gps);
    },
    { auto: true },
  ],
});

/** Fake-clock times (ms after `since`, exclusive) of the GET_CUSTOM_VARS polls the radio saw. */
function pollTimes(radio: MockRadio, since: number): number[] {
  return radio.frameLog
    .ofType('GET_CUSTOM_VARS', 'in')
    .map((f) => f.at - since)
    .filter((t) => t > 0);
}

describe('on a radio with GPS settings', () => {
  gpsTest('nothing is polled without a subscriber', async ({ radio, transport }) => {
    await connect({ radio, transport });
    await settle(300_000);
    // Only the handshake's one read.
    expect(radio.frameLog.ofType('GET_CUSTOM_VARS', 'in')).toHaveLength(1);
  });

  gpsTest('polls on the interval and reports a change made on the device', async ({ radio, transport, gps }) => {
    const { session, events } = await connect({ radio, transport });
    // The radio never reports the write-only gps_interval, so the session
    // keeps the interval it holds.
    const { intervalSec } = session.state.getGpsConfig();
    events.clear();
    const t0 = Date.now();
    const stop = session.watchRadioSettings({ intervalMs: 15_000 });

    await settle(30_000);
    expect(pollTimes(radio, t0)).toEqual([15_000, 30_000]);
    expect(events.of('customVars')).toEqual([[{ gps: '1' }], [{ gps: '1' }]]);
    // gpsConfig fires when the reading differs from what the session holds,
    // and stays quiet while it does not. The handshake already read gps:1.
    expect(events.of('gpsConfig')).toEqual([]);

    // Someone turns GPS off at the radio.
    gps.active = false;
    await settle(15_000);
    expect(events.of('gpsConfig').at(-1)).toEqual([{ enabled: false, intervalSec }]);
    expect(session.state.getGpsConfig()).toEqual({ enabled: false, intervalSec });

    stop();
    stop(); // a second call is a no-op
    const polls = radio.frameLog.ofType('GET_CUSTOM_VARS', 'in').length;
    await settle(120_000);
    expect(radio.frameLog.ofType('GET_CUSTOM_VARS', 'in')).toHaveLength(polls);
  });

  gpsTest('defaults to 60 s and never polls faster than every 10 s', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const t0 = Date.now();
    const stopDefault = session.watchRadioSettings();
    await settle(120_000);
    expect(pollTimes(radio, t0)).toEqual([60_000, 120_000]);
    stopDefault();

    const t1 = Date.now();
    const stopFast = session.watchRadioSettings({ intervalMs: 1_000 });
    await settle(30_000);
    expect(pollTimes(radio, t1)).toEqual([10_000, 20_000, 30_000]);
    stopFast();
  });

  gpsTest('subscribers share one timer at the shortest interval', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const t0 = Date.now();
    const stopSlow = session.watchRadioSettings({ intervalMs: 40_000 });
    const stopFast = session.watchRadioSettings({ intervalMs: 20_000 });
    await settle(40_000);
    expect(pollTimes(radio, t0)).toEqual([20_000, 40_000]);

    stopFast();
    const t1 = Date.now();
    await settle(80_000);
    expect(pollTimes(radio, t1)).toEqual([40_000, 80_000]);

    stopSlow();
    const t2 = Date.now();
    await settle(80_000);
    expect(pollTimes(radio, t2)).toEqual([]);
  });

  gpsTest('subscribers coming and going do not postpone the tick', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const t0 = Date.now();
    const stop = session.watchRadioSettings({ intervalMs: 30_000 });
    // A second subscriber flickers every 5 s, well inside the interval.
    for (let i = 0; i < 12; i++) {
      await settle(2_500);
      const stopFlicker = session.watchRadioSettings({ intervalMs: 45_000 });
      await settle(2_500);
      stopFlicker();
    }
    expect(pollTimes(radio, t0)).toEqual([30_000, 60_000]);
    stop();
  });

  gpsTest('a lone subscriber coming and going still gets its polls', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const t0 = Date.now();
    // Subscribed for 4 s of every 5 s, e.g. a control scrolling in and out of
    // view. The first subscription sets the phase: polls are due at 12 s, 23 s.
    for (let i = 0; i < 6; i++) {
      await settle(1_000);
      const stop = session.watchRadioSettings({ intervalMs: 11_000 });
      await settle(4_000);
      stop();
    }
    expect(pollTimes(radio, t0)).toEqual([12_000, 23_000]);
  });

  gpsTest(
    "a faster subscriber's first tick is due one of its intervals after the last tick",
    async ({ radio, transport }) => {
      const { session } = await connect({ radio, transport });
      const t0 = Date.now();
      const stopSlow = session.watchRadioSettings({ intervalMs: 60_000 });
      await settle(50_000);
      // 20 s after the timer was armed has passed: poll at once.
      const stopFast = session.watchRadioSettings({ intervalMs: 20_000 });
      await settle(30_000);
      expect(pollTimes(radio, t0)).toEqual([50_000, 70_000]);

      // Back to 60 s, counted from the last tick at 70 s.
      stopFast();
      await settle(60_000);
      expect(pollTimes(radio, t0)).toEqual([50_000, 70_000, 130_000]);
      stopSlow();
    },
  );

  gpsTest('a wall-clock correction does not move the next tick', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const stopSlow = session.watchRadioSettings({ intervalMs: 60_000 });
    await settle(5_000);
    // The system clock is set back an hour; the timer's phase must hold.
    vi.setSystemTime(Date.now() - 3_600_000);
    const t1 = Date.now();
    const before = radio.frameLog.ofType('GET_CUSTOM_VARS', 'in').length;
    const stopFast = session.watchRadioSettings({ intervalMs: 10_000 });
    await settle(15_000);
    const polls = radio.frameLog.ofType('GET_CUSTOM_VARS', 'in').slice(before);
    expect(polls.map((f) => f.at - t1)).toEqual([5_000, 15_000]);
    stopFast();
    stopSlow();
  });

  gpsTest('a poll whose reply is lost is skipped; the next tick polls again', async ({ radio, transport }) => {
    const { session, events, logs } = await connect({ radio, transport });
    events.clear();
    session.watchRadioSettings({ intervalMs: 10_000 });

    const before = radio.frameLog.ofType('GET_CUSTOM_VARS', 'in').length;
    await settle(9_000);
    transport.faults.dropNext = 1; // the CUSTOM_VARS reply to the first poll
    await settle(11_000);
    expect(radio.frameLog.ofType('GET_CUSTOM_VARS', 'in')).toHaveLength(before + 2);
    expect(events.of('customVars')).toHaveLength(1);
    expect(logs).toContainEqual({ level: 'debug', message: 'settings poll failed: timeout waiting for frame 0x15' });
    expect(logs.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([]);
  });

  gpsTest('stops while disconnected and resumes after a reconnect', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    session.watchRadioSettings({ intervalMs: 10_000 });
    await settle(10_000);
    // The handshake's read, then one poll.
    expect(radio.frameLog.ofType('GET_CUSTOM_VARS', 'in')).toHaveLength(2);

    transport.faults.disconnect();
    await settle(60_000);
    expect(radio.frameLog.ofType('GET_CUSTOM_VARS', 'in')).toHaveLength(2);

    transport.reconnect();
    const t0 = Date.now();
    await advanceUntil(() => pollTimes(radio, t0).length >= 3, { what: 'two polls after the reconnect' });
    const [handshakeRead, ...polls] = pollTimes(radio, t0);
    expect(handshakeRead).toBeLessThan(10_000);
    expect(polls).toEqual([10_000, 20_000]);
  });
});

describe('on a radio with no sensor settings', () => {
  test('each poll reports {} and no gpsConfig', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();
    session.watchRadioSettings({ intervalMs: 10_000 });
    await settle(20_000);
    expect(events.of('customVars')).toEqual([[{}], [{}]]);
    expect(events.of('gpsConfig')).toEqual([]);
  });
});
