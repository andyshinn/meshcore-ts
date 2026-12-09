import {
  type GpsSensorSettings,
  gpsSensorSettings,
  sensorSettingsFromRecord,
  withoutCommands,
} from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { drive } from './support/drive';
import { advanceUntil, connect, settle, test } from './support/mockRadio';

// DeviceCapabilities.gps: the handshake reads CMD_GET_CUSTOM_VARS once, and
// whether the reply lists `gps` says whether the radio can drive a GPS module.
// Firmware lists it only when built with ENV_INCLUDE_GPS and a module was
// detected at boot (upstream EnvironmentSensorManager::getNumSettings).

/** A board with a detected GPS, fresh for each test (the hook is stateful). */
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

describe('on a radio with a GPS module', () => {
  gpsTest('the handshake sets gps: true and reads GpsConfig.enabled back', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });

    expect(radio.frameLog.ofType('GET_CUSTOM_VARS', 'in')).toHaveLength(1);
    expect(session.state.getDeviceCapabilities().gps).toBe(true);
    expect(session.state.getGpsConfig().enabled).toBe(true);
    expect(events.of('deviceCapabilities').at(-1)?.[0]).toMatchObject({ gps: true });
  });

  gpsTest('gps is known by the time the handshake reports done', async ({ radio, transport, gps: _gps }) => {
    const { MeshCoreSession } = await import('../../../src/index.js');
    const session = new MeshCoreSession({ transport });
    let atDone: boolean | undefined | null = null;
    session.events.on('syncProgress', (p) => {
      if (p.phase === 'done' && atDone === null) atDone = session.state.getDeviceCapabilities().gps;
    });
    session.start();
    try {
      await advanceUntil(() => atDone !== null, { what: 'phase done' });
      expect(atDone).toBe(true);
    } finally {
      session.stop();
    }
    expect(radio.frameLog.ofType('GET_CUSTOM_VARS', 'in')).toHaveLength(1);
  });

  gpsTest('a later DEVICE_INFO keeps gps', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    await drive(session.requestDeviceInfo());
    await settle(500);

    expect(events.of('deviceCapabilities').length).toBeGreaterThan(0);
    expect(events.of('deviceCapabilities').at(-1)?.[0]).toMatchObject({ gps: true, repeatMode: true });
    expect(session.state.getDeviceCapabilities().gps).toBe(true);
  });

  gpsTest('a disconnect resets gps to undefined; the reconnect reads it again', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    transport.faults.disconnect();
    await settle(100);
    expect(session.state.getDeviceCapabilities().gps).toBeUndefined();
    expect('gps' in session.state.getDeviceCapabilities()).toBe(false);
    expect(events.of('deviceCapabilities')).toHaveLength(1);

    // Same transport, now a board whose GPS was not detected at boot.
    radio.sensors = sensorSettingsFromRecord({});
    transport.reconnect();
    await advanceUntil(() => session.getSyncProgress().phase === 'done', { what: 'the reconnect handshake' });
    await advanceUntil(() => session.state.getDeviceCapabilities().gps !== undefined, { what: 'the GPS probe' });
    expect(session.state.getDeviceCapabilities().gps).toBe(false);
  });
});

describe('on a radio without sensor settings', () => {
  test('an empty reply sets gps: false', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });

    expect(radio.frameLog.ofType('GET_CUSTOM_VARS', 'in')).toHaveLength(1);
    expect(session.state.getDeviceCapabilities().gps).toBe(false);
    expect(events.of('deviceCapabilities').at(-1)?.[0]).toMatchObject({ gps: false });
    expect(events.of('gpsConfig')).toEqual([]);
  });
});

describe('when the GET_CUSTOM_VARS reply is lost', () => {
  test('gps stays undefined and the connect completes, inbox drain included', async ({ radio, transport }) => {
    transport.faults.replyTo('GET_CUSTOM_VARS', { drop: true });
    const { session, logs } = await connect({ radio, transport });

    expect(session.getSyncProgress().phase).toBe('done');
    expect(session.state.getDeviceCapabilities().gps).toBeUndefined();
    expect(logs.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([]);
  });

  // The radio answers in order, so once GET_CONTACTS (written after the probe)
  // is answered the probe's reply is known lost and must stop holding the
  // oldest RESP_ERR slot.
  test('the drain starts before the probe would time out, and the next refusal reaches its own command', async ({
    radio,
    transport,
  }) => {
    transport.faults.replyTo('GET_CUSTOM_VARS', { drop: true });
    const started = Date.now();
    const { session } = await connect({ radio, transport });
    // connect() returns once the drain has ended; all of it inside the
    // probe's 5 s reply wait (which started after the connect did).
    expect(radio.frameLog.ofType('SYNC_NEXT_MESSAGE', 'in').length).toBeGreaterThan(0);
    expect(Date.now() - started).toBeLessThan(5_000);

    // No GPS on this board, so the radio refuses at once.
    const asked = Date.now();
    await expect(drive(session.setCustomVar('gps', '1'))).resolves.toBe(false);
    expect(radio).toHaveResponded('ERR');
    expect(Date.now() - asked).toBeLessThan(1_000);
  });
});

describe('on firmware without CMD_GET_CUSTOM_VARS', () => {
  test.override({ mockRadioOptions: { profile: withoutCommands('fw-1.19', ['GET_CUSTOM_VARS']) } });

  test('RESP_ERR leaves gps undefined and the connect completes', async ({ radio, transport }) => {
    const { session, logs } = await connect({ radio, transport });

    expect(radio.frameLog.ofType('GET_CUSTOM_VARS', 'in')).toHaveLength(1);
    expect(radio).toHaveResponded('ERR');
    expect(session.getSyncProgress().phase).toBe('done');
    expect(session.state.getDeviceCapabilities().gps).toBeUndefined();
    expect(logs.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([]);
  });
});
