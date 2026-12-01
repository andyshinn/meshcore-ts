import { describe, expect } from 'vitest';
import { drive, reconnect } from './support/drive';
import { connect, test } from './support/mockRadio';

// What the radio says about itself: advert name, advert location, and the
// "other params" frame (telemetry policy, share-position, multi-acks and the
// manual-add byte that rides along with them).

describe('setAdvertName', () => {
  test('renames the radio, the device identity and the owner, and survives a reconnect', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    await expect(drive(session.setAdvertName('Ridge Base'))).resolves.toBe(true);

    expect(radio).toHaveReceivedCommand('SET_ADVERT_NAME', { name: 'Ridge Base' });
    expect(radio.state.prefs.nodeName).toBe('Ridge Base');
    expect(session.state.getDeviceIdentity().name).toBe('Ridge Base');
    expect(session.state.getOwner()?.name).toBe('Ridge Base');
    expect(events.of('deviceIdentity').at(-1)?.[0].name).toBe('Ridge Base');
    expect(events.of('owner').at(-1)?.[0]?.name).toBe('Ridge Base');

    const { session: next } = await reconnect(radio, session, transport);
    expect(next.state.getDeviceIdentity().name).toBe('Ridge Base');
    expect(next.state.getOwner()?.name).toBe('Ridge Base');
  });

  // Library bug. Firmware keeps at most 31 bytes of the name
  // (`if (nlen > sizeof(_prefs.node_name) - 1) nlen = …`, upstream
  // examples/companion_radio/MyMesh.cpp:1260-1263), and `encodeSetAdvertName`
  // already cuts the wire bytes to 31, but `setAdvertName` stores the full
  // string in DeviceIdentity and Owner. The session shows a name the radio does
  // not have until the next handshake replaces it.
  test.fails('a name longer than 31 bytes is stored as the radio stored it', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const long = 'Summit Relay Station North Ridge 7'; // 34 bytes

    await expect(drive(session.setAdvertName(long))).resolves.toBe(true);

    expect(radio.state.prefs.nodeName).toBe(long.slice(0, 31));
    expect(session.state.getDeviceIdentity().name).toBe(radio.state.prefs.nodeName);
  });
});

describe('setAdvertLatLon', () => {
  test('moves the radio and the device identity, and survives a reconnect', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    await expect(drive(session.setAdvertLatLon(45.523064, -122.676483))).resolves.toBe(true);

    expect(radio).toHaveReceivedCommand('SET_ADVERT_LATLON', { lat: 45.523064, lon: -122.676483 });
    expect(radio.state.prefs).toMatchObject({ nodeLat: 45.523064, nodeLon: -122.676483 });
    expect(session.state.getDeviceIdentity()).toMatchObject({ lat: 45.523064, lon: -122.676483 });
    expect(events.of('deviceIdentity').at(-1)?.[0]).toMatchObject({ lat: 45.523064, lon: -122.676483 });

    const { session: next } = await reconnect(radio, session, transport);
    expect(next.state.getDeviceIdentity()).toMatchObject({ lat: 45.523064, lon: -122.676483 });
  });

  test('accepts the optional altitude', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(drive(session.setAdvertLatLon(-33.8688, 151.2093, 58))).resolves.toBe(true);

    expect(radio).toHaveReceivedCommand('SET_ADVERT_LATLON', { lat: -33.8688, lon: 151.2093, alt: 58 });
    expect(radio.state.prefs).toMatchObject({ nodeLat: -33.8688, nodeLon: 151.2093 });
  });

  test('an impossible coordinate is refused: false, nothing changes', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    const before = session.state.getDeviceIdentity();
    events.clear();

    await expect(drive(session.setAdvertLatLon(91, 0))).resolves.toBe(false);

    expect(radio.state.prefs).toMatchObject({ nodeLat: 0, nodeLon: 0 });
    expect(session.state.getDeviceIdentity()).toEqual(before);
    expect(events.of('deviceIdentity')).toEqual([]);
  });
});

describe('setOtherParams', () => {
  test.override({ mockRadioOptions: { radio: { name: 'Base', prefs: { manualAddContacts: 1 } } } });

  test('writes telemetry policy, share-position and multi-acks, keeps manual-add, survives a reconnect', async ({
    radio,
    transport,
  }) => {
    const { session, events } = await connect({ radio, transport });
    expect(session.state.getAutoAddConfig().manualAddContacts).toBe(1);
    events.clear();
    const policy = { base: 2, loc: 1, env: 0, multiAcks: 2 } as const;

    await expect(drive(session.setOtherParams(policy, true))).resolves.toBe(true);

    expect(radio).toHaveReceivedCommand('SET_OTHER_PARAMS', { manualAddContacts: 1, advertLocPolicy: 1, multiAcks: 2 });
    expect(radio.state.prefs).toMatchObject({
      telemetryModes: { base: 2, loc: 1, env: 0 },
      advertLocPolicy: 1,
      multiAcks: 2,
      manualAddContacts: 1, // omitted argument: the radio's value went back unchanged
    });
    expect(session.state.getTelemetryPolicy()).toEqual(policy);
    expect(session.state.getDeviceIdentity().sharePositionInAdvert).toBe(true);
    expect(events.of('telemetryPolicy').at(-1)?.[0]).toEqual(policy);
    expect(events.of('deviceIdentity').at(-1)?.[0].sharePositionInAdvert).toBe(true);
    expect(events.of('autoAddConfig')).toEqual([]);

    const { session: next } = await reconnect(radio, session, transport);
    expect(next.state.getTelemetryPolicy()).toEqual(policy);
    expect(next.state.getDeviceIdentity().sharePositionInAdvert).toBe(true);
    expect(next.state.getAutoAddConfig().manualAddContacts).toBe(1);
  });

  test('an explicit manual-add byte changes the radio and AutoAddConfig', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    await expect(drive(session.setOtherParams({ base: 0, loc: 0, env: 0, multiAcks: 0 }, false, 0))).resolves.toBe(true);

    expect(radio.state.prefs.manualAddContacts).toBe(0);
    expect(radio.state.prefs.advertLocPolicy).toBe(0);
    expect(session.state.getAutoAddConfig().manualAddContacts).toBe(0);
    expect(events.of('autoAddConfig').at(-1)?.[0].manualAddContacts).toBe(0);
    expect(session.state.getDeviceIdentity().sharePositionInAdvert).toBe(false);
  });
});

describe('with the session stopped', () => {
  test('setters answer false and send nothing', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    session.stop();
    const seen = radio.frameLog.lastSeq;

    await expect(session.setAdvertName('x')).resolves.toBe(false);
    await expect(session.setAdvertLatLon(1, 1)).resolves.toBe(false);
    await expect(session.setOtherParams({ base: 0, loc: 0, env: 0, multiAcks: 0 }, false)).resolves.toBe(false);
    await expect(
      session.setRadioParams({
        frequencyHz: 869_525_000,
        bandwidthHz: 250_000,
        spreadingFactor: 11,
        codingRate: 5,
        txPowerDbm: 14,
        repeatMode: false,
      }),
    ).resolves.toBe(false);
    await expect(session.setGpsConfig({ enabled: true, intervalSec: 600 })).resolves.toBe(false);
    await expect(session.setCustomVar('gps', '1')).resolves.toBe(false);
    await expect(session.requestCustomVars()).rejects.toThrow(/no radio attached/);
    await expect(session.reboot()).resolves.toEqual({ ok: false, error: 'no radio attached' });

    expect(radio.frames.filter((f) => f.seq > seen)).toEqual([]);
  });
});
