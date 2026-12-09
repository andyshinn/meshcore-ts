import { sensorSettingByKey } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { drive, reconnect } from './support/drive';
import { connect, test } from './support/mockRadio';

// Sensor settings (GET_CUSTOM_VARS / SET_CUSTOM_VAR) and the GPS config built
// on them. On firmware these come from the board's SensorManager: the base
// class has none, EnvironmentSensorManager with a detected GPS has `gps`
// (readable) and `gps_interval` (write-only), and the dedicated trackers have
// `gps` only (upstream src/helpers/sensors/EnvironmentSensorManager.cpp:702-747).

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
    expect(radio.state.sensors.get()).toEqual([]);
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

describe('a radio with GPS (EnvironmentSensorManager)', () => {
  test.override({ mockRadioOptions: { radio: { name: 'Base', customVars: { gps: '0', gps_interval: '900' } } } });

  test('requestCustomVars reports gps and folds it into GpsConfig', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    const vars = await drive(session.requestCustomVars());

    expect(vars).toMatchObject({ gps: '0' });
    expect(events.of('customVars').at(-1)?.[0]).toMatchObject({ gps: '0' });
    expect(session.state.getGpsConfig().enabled).toBe(false);
  });

  test('setCustomVar writes the setting and updates GpsConfig', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    // 'true' goes on the wire as '1': firmware persists gps as on only for '1'.
    await expect(drive(session.setCustomVar('gps', 'true'))).resolves.toBe(true);

    expect(radio).toHaveReceivedCommand('SET_CUSTOM_VAR', { name: 'gps', value: '1' });
    expect(sensorSettingByKey(radio.state.sensors, 'gps')).toBe('1');
    expect(session.state.getGpsConfig().enabled).toBe(true);
    expect(events.of('gpsConfig').at(-1)?.[0].enabled).toBe(true);
  });

  test('setCustomVar rejects a key the firmware would split', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const seen = radio.frameLog.lastSeq;

    await expect(session.setCustomVar('gps:x', '1')).rejects.toThrow(/invalid custom var key/);
    await expect(session.setCustomVar('', '1')).rejects.toThrow(/invalid custom var key/);

    expect(radio.frames.filter((f) => f.seq > seen)).toEqual([]);
  });

  test('setGpsConfig toggles GPS and sets a clamped interval, read back after a reconnect', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    await expect(drive(session.setGpsConfig({ enabled: true, intervalSec: 30 }))).resolves.toBe(true);

    expect(radio).toHaveReceivedCommand('SET_CUSTOM_VAR', { name: 'gps', value: '1' });
    expect(radio).toHaveReceivedCommand('SET_CUSTOM_VAR', { name: 'gps_interval', value: '60' });
    expect(sensorSettingByKey(radio.state.sensors, 'gps')).toBe('1');
    expect(sensorSettingByKey(radio.state.sensors, 'gps_interval')).toBe('60');
    expect(session.state.getGpsConfig()).toEqual({ enabled: true, intervalSec: 60 });
    expect(events.of('gpsConfig').at(-1)?.[0]).toEqual({ enabled: true, intervalSec: 60 });

    const { session: next } = await reconnect(radio, session, transport);
    await expect(drive(next.requestCustomVars())).resolves.toMatchObject({ gps: '1' });
    expect(next.state.getGpsConfig().enabled).toBe(true);
  });

  // Mock gap. Firmware never reports `gps_interval`: getNumSettings /
  // getSettingName list only `gps` (upstream
  // src/helpers/sensors/EnvironmentSensorManager.cpp:702-718), while
  // setSettingValue accepts `gps_interval` (:740-744). The mock's `customVars`
  // option is one readable-and-writable map, so the only way to make
  // `gps_interval` settable is to list it, and then GET_CUSTOM_VARS reports it.
  test.fails('GET_CUSTOM_VARS does not report the write-only gps_interval', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    const vars = await drive(session.requestCustomVars());

    expect(vars).toEqual({ gps: '0' });
  });
});

describe('a GPS tracker that refuses gps_interval', () => {
  test.override({ mockRadioOptions: { radio: { name: 'Base', customVars: { gps: '0' } } } });

  test('setGpsConfig still succeeds on the toggle and keeps the old interval', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const intervalBefore = session.state.getGpsConfig().intervalSec;

    await expect(drive(session.setGpsConfig({ enabled: true, intervalSec: 600 }))).resolves.toBe(true);

    expect(radio).toHaveReceivedCommand('SET_CUSTOM_VAR', { name: 'gps_interval', value: '600' });
    expect(sensorSettingByKey(radio.state.sensors, 'gps')).toBe('1');
    expect(sensorSettingByKey(radio.state.sensors, 'gps_interval')).toBeUndefined();
    expect(session.state.getGpsConfig()).toEqual({ enabled: true, intervalSec: intervalBefore });
  });
});
