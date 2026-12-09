import { type GpsSensorSettings, gpsSensorSettings, type SensorSettings } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { Protocol } from '../../../src/index.js';
import { drive, reconnect } from './support/drive';
import { connect, test } from './support/mockRadio';

// Sensor settings (GET_CUSTOM_VARS / SET_CUSTOM_VAR) and the GPS config built
// on them. On firmware these come from the board's SensorManager: the base
// class has none, EnvironmentSensorManager with a detected GPS has `gps`
// (readable) and `gps_interval` (write-only), and the dedicated trackers have
// `gps` only (upstream src/helpers/sensors/EnvironmentSensorManager.cpp:656-700,
// variants/t1000-e/target.cpp:126-147 @ companion-v1.19.0).

describe('a radio without sensor settings', () => {
  test('requestCustomVars resolves {} and emits it', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    await expect(drive(session.requestCustomVars())).resolves.toEqual({});

    expect(radio).toHaveReceivedCommand('GET_CUSTOM_VARS');
    expect(events.of('customVars')).toEqual([[{}]]);
    expect(events.of('gpsConfig')).toEqual([]);
  });

  test('setCustomVar on an unknown setting is refused', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    await expect(drive(session.setCustomVar('gps', '1'))).resolves.toBe(false);

    expect(radio).toHaveReceivedCommand('SET_CUSTOM_VAR', { name: 'gps', value: '1' });
    expect(radio.sensors.get()).toEqual([]);
    expect(events.of('gpsConfig')).toEqual([]);
  });

  test('setGpsConfig answers false and leaves GpsConfig alone', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    const before = session.state.getGpsConfig();
    events.clear();

    await expect(drive(session.setGpsConfig({ enabled: true, intervalSec: 600 }))).resolves.toBe(false);

    // The toggle was refused, so the interval is never sent.
    expect(radio.frameLog.ofType('SET_CUSTOM_VAR', 'in')).toHaveLength(1);
    expect(session.state.getGpsConfig()).toEqual(before);
    expect(events.of('gpsConfig')).toEqual([]);
  });
});

/** A board with a detected GPS, fresh for each test (the hook is stateful). */
const gpsTest = test.extend<{ gps: GpsSensorSettings }>({
  gps: [
    async ({ radio }, use) => {
      const gps = gpsSensorSettings({ intervalSec: 900 });
      radio.sensors = gps;
      await use(gps);
    },
    { auto: true },
  ],
});

describe('a radio with GPS (EnvironmentSensorManager)', () => {
  gpsTest('requestCustomVars reports gps and folds it into GpsConfig', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    const vars = await drive(session.requestCustomVars());

    expect(vars).toEqual({ gps: '0' });
    expect(events.of('customVars')).toEqual([[{ gps: '0' }]]);
    expect(session.state.getGpsConfig().enabled).toBe(false);
  });

  // `gps_interval` is write-only: getNumSettings / getSettingName list only
  // `gps` (EnvironmentSensorManager.cpp:656-666), while setSettingValue also
  // accepts `gps_interval` (:694-698).
  gpsTest('GET_CUSTOM_VARS does not report the write-only gps_interval', async ({ radio, transport, gps }) => {
    const { session } = await connect({ radio, transport });

    await expect(drive(session.setCustomVar('gps_interval', '600'))).resolves.toBe(true);
    expect(gps.intervalSec).toBe(600);

    await expect(drive(session.requestCustomVars())).resolves.toEqual({ gps: '0' });
  });

  gpsTest('setCustomVar writes the setting and updates GpsConfig', async ({ radio, transport, gps }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    // 'true' goes on the wire as '1': firmware persists gps as on only for '1'.
    await expect(drive(session.setCustomVar('gps', 'true'))).resolves.toBe(true);

    expect(radio).toHaveReceivedCommand('SET_CUSTOM_VAR', { name: 'gps', value: '1' });
    expect(gps.active).toBe(true);
    expect(session.state.getGpsConfig().enabled).toBe(true);
    expect(events.of('gpsConfig').at(-1)?.[0].enabled).toBe(true);
  });

  gpsTest('setCustomVar rejects a key the firmware would split', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const seen = radio.frameLog.lastSeq;

    await expect(session.setCustomVar('gps:x', '1')).rejects.toThrow(/invalid custom var key/);
    await expect(session.setCustomVar('', '1')).rejects.toThrow(/invalid custom var key/);

    expect(radio.frames.filter((f) => f.seq > seen)).toEqual([]);
  });

  gpsTest('setGpsConfig toggles GPS and sets a clamped interval, read back after a reconnect', async ({
    radio,
    transport,
    gps,
  }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    await expect(drive(session.setGpsConfig({ enabled: true, intervalSec: 30 }))).resolves.toBe(true);

    expect(radio).toHaveReceivedCommand('SET_CUSTOM_VAR', { name: 'gps', value: '1' });
    expect(radio).toHaveReceivedCommand('SET_CUSTOM_VAR', { name: 'gps_interval', value: '60' });
    expect(gps).toMatchObject({ active: true, intervalSec: 60 });
    expect(session.state.getGpsConfig()).toEqual({ enabled: true, intervalSec: 60 });
    expect(events.of('gpsConfig').at(-1)?.[0]).toEqual({ enabled: true, intervalSec: 60 });

    const { session: next } = await reconnect(radio, session, transport);
    await expect(drive(next.requestCustomVars())).resolves.toEqual({ gps: '1' });
    expect(next.state.getGpsConfig().enabled).toBe(true);
  });
});

/**
 * A dedicated tracker's SensorManager: `gps` only, and `gps_interval` refused
 * (upstream variants/t1000-e/target.cpp:126-147 @ companion-v1.19.0; the
 * Heltec Tracker and MeshTracker X1 are the same).
 */
function trackerSensorSettings(): SensorSettings & { active: boolean } {
  const s = {
    active: false,
    get: () => [{ name: 'gps', value: s.active ? '1' : '0' }],
    set: (name: string, value: string) => {
      if (name !== 'gps') return false;
      s.active = value !== '0';
      return true;
    },
  };
  return s;
}

describe('a GPS tracker that refuses gps_interval', () => {
  test('setGpsConfig still succeeds on the toggle and keeps the old interval', async ({ radio, transport }) => {
    const tracker = trackerSensorSettings();
    radio.sensors = tracker;
    const { session } = await connect({ radio, transport });
    const intervalBefore = session.state.getGpsConfig().intervalSec;

    await expect(drive(session.setGpsConfig({ enabled: true, intervalSec: 600 }))).resolves.toBe(true);

    expect(radio).toHaveReceivedCommand('SET_CUSTOM_VAR', { name: 'gps_interval', value: '600' });
    expect(radio).toHaveResponded('ERR', { errCode: Protocol.ERR_CODE.ILLEGAL_ARG });
    expect(tracker.active).toBe(true);
    expect(session.state.getGpsConfig()).toEqual({ enabled: true, intervalSec: intervalBefore });
  });
});
