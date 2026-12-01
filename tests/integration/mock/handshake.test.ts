import { hashtagChannelSecret, toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { connect, keyOf, START_TIME, test } from './support/mockRadio';

// The connect handshake against the mock radio: DEVICE_QUERY, APP_START,
// GET_AUTOADD_CONFIG, GET_CONTACTS, the 40 GET_CHANNEL slots, then battery, clock sync and the
// first drain. What the session ends up holding must be what the world was
// built with.

const OPS_SECRET = '00112233445566778899aabbccddeeff';

// connect() marks the frame log after the handshake, and a failure transcript
// normally starts at that mark. Here the handshake is what is under test.
const transcript = { since: 'start' } as const;

describe('handshake on an empty radio', () => {
  test.override({ mockRadioOptions: { transcript } });

  test('reaches done with self and device info and only the Public channel', async ({ world, radio, transport }) => {
    const { session, events, logs } = await connect({ radio, transport });

    expect(session.getSyncProgress()).toEqual({
      phase: 'done',
      channels: { done: 40, total: 40 },
      contacts: { done: 0, total: 0 },
    });
    expect(session.state.getDeviceIdentity()).toMatchObject({
      name: 'Base',
      publicKeyHex: toHex(radio.publicKey),
    });
    expect(session.state.getDeviceInfo()).toMatchObject({
      firmwareVerCode: world.profile.fwVerCode,
      firmwareVersion: world.profile.fwVersion,
      firmwareBuildDate: world.profile.buildDate,
      deviceModel: world.profile.manufacturer,
      maxContacts: world.profile.maxContacts,
      maxChannels: world.profile.maxGroupChannels,
    });
    expect(session.state.getContacts()).toEqual([]);
    expect(session.state.getChannels()).toEqual([
      expect.objectContaining({ name: 'Public', kind: 'public', idx: 0, secretHex: '8b3387e9c5cdea6ac9e5edbaa115cd72' }),
    ]);

    expect(radio).toHaveReceivedCommand('DEVICE_QUERY');
    expect(radio).toHaveReceivedCommand('APP_START', { appName: 'meshcore-ts' });
    // The radio's auto-add flags, read back so advert handling follows them.
    expect(radio).toHaveReceivedCommand('GET_AUTOADD_CONFIG');
    expect(session.state.getAutoAddConfig()).toMatchObject({
      chat: false,
      repeater: false,
      room: false,
      sensor: false,
      overwriteOldest: false,
    });
    expect(radio.frameLog.ofType('GET_CHANNEL', 'in')).toHaveLength(40);
    // The radio's clock already matches the host, so no SET_DEVICE_TIME.
    expect(radio).toHaveReceivedCommand('GET_DEVICE_TIME');
    expect(radio).not.toHaveReceivedCommand('SET_DEVICE_TIME');
    expect(radio).toHaveReceivedCommand('SYNC_NEXT_MESSAGE');

    expect(events.of('syncProgress').at(-1)?.[0].phase).toBe('done');
    expect(logs.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([]);
  });
});

describe('handshake on a populated radio', () => {
  test.override({
    mockRadioOptions: {
      transcript,
      radio: {
        name: 'Field Kit',
        location: { lat: 47.6062, lon: -122.3321 },
        prefs: { freqMhz: 869.525, bwKhz: 250, sf: 11, cr: 5, txPowerDbm: 14 },
        battery: { mv: 3950, storageUsedKb: 12, storageTotalKb: 2048 },
        channels: ['Public', { name: 'Ops', secret: OPS_SECRET }, '#mesh'],
      },
    },
  });

  test('loads contacts, named channels, radio settings and battery', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice', location: { lat: 47.61, lon: -122.33 } });
    const hill = world.repeater({ name: 'Hilltop' });
    const probe = world.sensor({ name: 'Soil Probe' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    world.link(hill, alice, { snr: 4, rssi: -101 });
    world.link(hill, probe, { snr: 6, rssi: -95 });
    radio.knows(alice, hill, probe);

    const { session, logs } = await connect({ radio, transport });

    expect(session.getSyncProgress()).toMatchObject({ phase: 'done', contacts: { done: 3, total: 3 } });
    expect(session.state.getDeviceIdentity()).toEqual({
      name: 'Field Kit',
      publicKeyHex: toHex(radio.publicKey),
      lat: 47.6062,
      lon: -122.3321,
      sharePositionInAdvert: false,
    });
    expect(session.state.getRadioSettings()).toMatchObject({
      frequencyHz: 869_525_000,
      bandwidthHz: 250_000,
      spreadingFactor: 11,
      codingRate: 5,
      txPowerDbm: 14,
    });
    expect(session.state.getDeviceInfo()).toMatchObject({
      batteryMv: 3950,
      storageUsedKb: 12,
      storageTotalKb: 2048,
    });

    const contacts = session.state.getContacts();
    expect(contacts.map((c) => [c.key, c.name, c.kind])).toEqual([
      [keyOf(alice), 'Alice', 'chat'],
      [keyOf(hill), 'Hilltop', 'repeater'],
      [keyOf(probe), 'Soil Probe', 'sensor'],
    ]);
    // Seeded with an unknown out-path (flood), the way an advert heard by flood leaves it.
    for (const c of contacts) expect(c.outPathHex).toBeUndefined();
    expect(session.state.getContact(keyOf(alice))).toMatchObject({
      gpsLat: 47.61,
      gpsLon: -122.33,
      lastSeenMs: START_TIME,
    });

    expect(session.state.getChannels()).toEqual([
      expect.objectContaining({ name: 'Public', kind: 'public', idx: 0 }),
      expect.objectContaining({ name: 'Ops', kind: 'private', idx: 1, secretHex: OPS_SECRET }),
      expect.objectContaining({
        name: '#mesh',
        kind: 'hashtag',
        idx: 2,
        secretHex: toHex(hashtagChannelSecret('#mesh')),
      }),
    ]);

    expect(logs.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([]);
  });
});
