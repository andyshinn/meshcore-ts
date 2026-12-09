import {
  createIdentityFromSeed,
  exportPrivateKey,
  FW_1_17_COMMANDS,
  FW_1_18_PROFILE,
  toHex,
  verifySignature,
} from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { Errors } from '../../../src/index.js';
import { drive, reconnect } from './support/drive';
import { advanceUntil, connect, keyOf, settle, test } from './support/mockRadio';

// Device housekeeping: battery and device info, the RTC, the BLE PIN, the
// identity key (export, import, signing), reboot and factory reset, local
// stats and server connections.

const nowSecs = () => Math.floor(Date.now() / 1000);

describe('battery, storage and device info', () => {
  test.override({
    mockRadioOptions: { radio: { name: 'Base', battery: { mv: 4010, storageUsedKb: 8, storageTotalKb: 1024 } } },
  });

  test('requestBattAndStorage refreshes DeviceInfo', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    expect(session.state.getDeviceInfo()).toMatchObject({ batteryMv: 4010, storageUsedKb: 8, storageTotalKb: 1024 });
    radio.state.battery = { mv: 3650, storageUsedKb: 40, storageTotalKb: 1024 };
    events.clear();

    await session.requestBattAndStorage();
    await advanceUntil(() => session.state.getDeviceInfo().batteryMv === 3650, { what: 'the new battery reading' });

    expect(radio).toHaveReceivedCommand('GET_BATT_AND_STORAGE');
    expect(session.state.getDeviceInfo()).toMatchObject({ batteryMv: 3650, storageUsedKb: 40 });
    expect(events.of('deviceInfo').at(-1)?.[0]).toMatchObject({ batteryMv: 3650, storageUsedKb: 40 });
  });

  test('requestDeviceInfo re-reads DEVICE_INFO', async ({ world, radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    await session.requestDeviceInfo();
    await advanceUntil(() => events.of('deviceInfo').length > 0, { what: 'a deviceInfo event' });

    expect(radio.frameLog.ofType('DEVICE_QUERY', 'in')).toHaveLength(2);
    expect(events.of('deviceInfo').at(-1)?.[0]).toMatchObject({
      firmwareVerCode: world.profile.fwVerCode,
      firmwareVersion: world.profile.fwVersion,
      maxChannels: world.profile.maxGroupChannels,
      batteryMv: 4010, // kept from the battery read: DEVICE_INFO does not carry it
    });
    expect(events.of('deviceCapabilities').at(-1)?.[0]).toMatchObject({ repeatMode: true });
  });
});

describe('device time', () => {
  test('getDeviceTime reads the radio clock', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    radio.rtc.set(nowSecs() - 600);

    await expect(drive(session.getDeviceTime())).resolves.toBe(radio.rtc.now());
    expect(radio.rtc.now()).toBeLessThan(nowSecs());
  });

  test('setDeviceTime moves the clock forward', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const target = nowSecs() + 3600;

    await drive(session.setDeviceTime(target));

    expect(radio).toHaveReceivedCommand('SET_DEVICE_TIME', { epochSecs: target });
    expect(radio.rtc.now()).toBe(target);
    await expect(drive(session.getDeviceTime())).resolves.toBe(target);
  });

  test('setDeviceTime to a time behind the radio is refused with ILLEGAL_ARG', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const before = radio.rtc.now();

    const err = await drive(session.setDeviceTime(before - 3600)).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect((err as Errors.ProtocolError).errorCode).toBe(6); // ERR_CODE_ILLEGAL_ARG
    expect(radio.rtc.now()).toBe(before);
  });

  test('syncDeviceTime pushes the host clock to a radio that is behind', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    radio.rtc.set(nowSecs() - 900);

    await drive(session.syncDeviceTime());

    expect(radio.rtc.now()).toBe(nowSecs());
  });

  test('syncDeviceTime is refused by a radio that is ahead', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    radio.rtc.set(nowSecs() + 900);

    await expect(drive(session.syncDeviceTime())).rejects.toBeInstanceOf(Errors.ProtocolError);
    expect(radio.rtc.now()).toBeGreaterThan(nowSecs());
  });
});

describe('setDevicePin', () => {
  test('sets the BLE PIN, which DEVICE_INFO then reports', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });

    await drive(session.setDevicePin(246810));

    expect(radio).toHaveReceivedCommand('SET_DEVICE_PIN', { pin: 246810 });
    expect(radio.state.prefs.blePin).toBe(246810);

    events.clear();
    await session.requestDeviceInfo();
    await advanceUntil(() => events.of('deviceInfo').length > 0, { what: 'a deviceInfo event' });
    expect(session.state.getDeviceInfo().blePin).toBe(246810);

    await drive(session.setDevicePin(0));
    expect(radio.state.prefs.blePin).toBe(0);
  });

  // DeviceInfo.blePin is the session's copy of `_prefs.ble_pin`, which
  // firmware stores and acks (upstream
  // examples/companion_radio/MyMesh.cpp:1839-1852), so `setDevicePin` updates
  // it on RESP_OK rather than waiting for the next DEVICE_QUERY.
  test('updates DeviceInfo.blePin on success', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await drive(session.setDevicePin(246810));

    expect(session.state.getDeviceInfo().blePin).toBe(246810);
  });

  test('a PIN firmware would refuse is rejected before anything is sent', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const seen = radio.frameLog.lastSeq;

    await expect(session.setDevicePin(12345)).rejects.toThrow(/6-digit/);

    expect(radio.frames.filter((f) => f.seq > seen)).toEqual([]);
  });
});

describe('identity key', () => {
  test('exportPrivateKey returns the radio’s 64-byte key', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(drive(session.exportPrivateKey())).resolves.toBe(toHex(exportPrivateKey(radio.identity)));
  });

  test('importPrivateKey swaps the identity and the session re-reads it', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    const next = createIdentityFromSeed(new Uint8Array(32).fill(7));
    events.clear();

    await drive(session.importPrivateKey(toHex(exportPrivateKey(next))));

    expect(toHex(radio.publicKey)).toBe(toHex(next.publicKey));
    expect(radio).toHaveReceivedCommand('APP_START'); // the post-import self-info refresh
    expect(session.state.getOwner()?.publicKeyHex).toBe(toHex(next.publicKey));
    expect(session.state.getDeviceIdentity().publicKeyHex).toBe(toHex(next.publicKey));
    expect(events.of('owner').at(-1)?.[0]?.publicKeyHex).toBe(toHex(next.publicKey));

    // The new key signs.
    const sig = await drive(session.signData(Buffer.from('after import')));
    expect(verifySignature(next.publicKey, Buffer.from('after import'), Buffer.from(sig, 'hex'))).toBe(true);
  });

  test('an invalid key is refused and the identity stays', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const before = toHex(radio.publicKey);

    const err = await drive(session.importPrivateKey('00'.repeat(64))).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect((err as Errors.ProtocolError).errorCode).toBe(6); // ILLEGAL_ARG
    expect(toHex(radio.publicKey)).toBe(before);
    expect(session.state.getOwner()?.publicKeyHex).toBe(before);
  });

  describe('on a build without private-key export or import', () => {
    test.override({
      mockRadioOptions: { profile: { ...FW_1_18_PROFILE, privateKeyExport: false, privateKeyImport: false } },
    });

    test('export and import reject with FeatureDisabledError', async ({ radio, transport }) => {
      const { session } = await connect({ radio, transport });
      const before = toHex(radio.publicKey);

      await expect(drive(session.exportPrivateKey())).rejects.toBeInstanceOf(Errors.FeatureDisabledError);
      const key = toHex(exportPrivateKey(createIdentityFromSeed(new Uint8Array(32).fill(7))));
      await expect(drive(session.importPrivateKey(key))).rejects.toBeInstanceOf(Errors.FeatureDisabledError);

      expect(radio).toHaveReceivedCommand('IMPORT_PRIVATE_KEY');
      expect(toHex(radio.publicKey)).toBe(before);
      // The session is still in step: the next command gets its own reply.
      await expect(drive(session.getDeviceTime())).resolves.toBe(radio.rtc.now());
    });
  });
});

describe('signData', () => {
  test('signs a multi-chunk message with the radio’s key', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const data = Buffer.alloc(300, 0xa5);

    const sig = await drive(session.signData(data));

    expect(radio.frameLog.ofType('SIGN_DATA', 'in')).toHaveLength(3);
    expect(radio).toHaveReceivedCommand('SIGN_FINISH');
    expect(verifySignature(radio.publicKey, data, Buffer.from(sig, 'hex'))).toBe(true);
    expect(radio.state.signData).toBeNull();
  });

  test('signs the empty message', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    const sig = await drive(session.signData(Buffer.alloc(0)));

    expect(radio).not.toHaveReceivedCommand('SIGN_DATA');
    expect(verifySignature(radio.publicKey, new Uint8Array(0), Buffer.from(sig, 'hex'))).toBe(true);
  });

  test('more than the radio’s maximum is rejected without sending data', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(drive(session.signData(Buffer.alloc(8193)))).rejects.toThrow(/exceeds the device max of 8192B/);

    expect(radio).toHaveReceivedCommand('SIGN_START');
    expect(radio).not.toHaveReceivedCommand('SIGN_DATA');
  });
});

describe('reboot and factory reset', () => {
  test('reboot drops the link; settings persist and the next session syncs', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    await drive(session.setAdvertName('Persisted'));
    await drive(session.setFloodScopeKey({ keyHex: '0f1e2d3c4b5a69788796a5b4c3d2e1f0' }));
    events.clear();

    await expect(drive(session.reboot())).resolves.toEqual({ ok: true });
    await settle(100);

    expect(radio).toHaveReceivedCommand('REBOOT');
    expect(transport.getState()).not.toBe('connected');
    expect(events.of('transportState').map(([s]) => s)).not.toContain('connected');
    expect(events.of('transportState').length).toBeGreaterThan(0);
    // RAM-only state is gone after a boot.
    expect(radio.state.sendScope).toBeNull();

    const { session: next } = await reconnect(radio, session, transport);
    expect(next.getSyncProgress().phase).toBe('done');
    expect(next.state.getDeviceIdentity().name).toBe('Persisted');
  });

  test('factoryReset wipes the radio: new identity, default name, only Public', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    radio.knows(alice);
    const { session } = await connect({ radio, transport });
    await drive(session.setChannel(1, 'Ops', '00112233445566778899aabbccddeeff'));
    const oldKey = toHex(radio.publicKey);
    expect(session.state.getContacts()).toHaveLength(1);

    await drive(session.factoryReset());
    await settle(100);

    expect(radio).toHaveReceivedCommand('FACTORY_RESET');
    expect(transport.getState()).not.toBe('connected');

    const { session: next } = await reconnect(radio, session, transport);
    const newKey = toHex(radio.publicKey);
    expect(newKey).not.toBe(oldKey);
    expect(next.state.getDeviceIdentity()).toMatchObject({
      publicKeyHex: newKey,
      name: newKey.slice(0, 8).toUpperCase(),
    });
    expect(next.state.getContacts()).toEqual([]);
    expect(next.state.getChannels().filter((c) => c.idx !== undefined)).toEqual([
      expect.objectContaining({ name: 'Public', idx: 0 }),
    ]);
  });

  // Firmware disables the serial interface before formatting
  // (`_serial->disable(); // Phone app disconnects before we can send OK frame`,
  // upstream examples/companion_radio/MyMesh.cpp:1956-1974 @ companion-v1.19.0),
  // so the RESP_OK it writes afterwards never reaches a BLE or WiFi client.
  // factoryReset() waits for no reply: it resolves once the frame is written.
  test('FACTORY_RESET gets no OK; the link drops and the radio boots with factory defaults', async ({
    radio,
    transport,
  }) => {
    const { session, events, logs } = await connect({ radio, transport });
    await drive(session.setAdvertName('Before'));
    const oldKey = toHex(radio.publicKey);
    events.clear();
    radio.frameLog.mark();

    await expect(drive(session.factoryReset())).resolves.toBeUndefined();
    await settle(100);

    expect(radio).toHaveReceivedCommand('FACTORY_RESET');
    expect(radio.frameLog.since().filter((f) => f.dir === 'out')).toEqual([]);
    expect(transport.getState()).not.toBe('connected');
    expect(events.of('transportState').length).toBeGreaterThan(0);
    expect(events.of('transportState').map(([s]) => s)).not.toContain('connected');
    expect(logs.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([]);

    // The radio rebooted with factory defaults: a new identity and the default name.
    const newKey = toHex(radio.publicKey);
    expect(newKey).not.toBe(oldKey);
    expect(radio.state.prefs.nodeName).toBe(newKey.slice(0, 8).toUpperCase());
  });
});

describe('repeaterGetLocalStats', () => {
  test.override({ mockRadioOptions: { radio: { name: 'Base', battery: { mv: 3920 } } } });

  test('core, radio and packet stats', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    radio.state.noiseFloor = -112;
    await drive(session.sendSelfAdvert(true));
    await settle(1_000);

    const core = await drive(session.repeaterGetLocalStats('CORE'));
    expect(core).toMatchObject({ kind: 'core', battMv: 3920, errFlags: 0, queueLen: 0 });
    expect(core.kind === 'core' && core.uptimeSecs).toBeGreaterThan(0);

    await expect(drive(session.repeaterGetLocalStats('RADIO'))).resolves.toMatchObject({
      kind: 'radio',
      noiseFloor: -112,
    });

    await expect(drive(session.repeaterGetLocalStats('PACKETS'))).resolves.toMatchObject({
      kind: 'packets',
      sent: 1,
      nSentFlood: 1,
      nSentDirect: 0,
    });
    expect(radio.frameLog.ofType('GET_STATS', 'in')).toHaveLength(3);
  });

  describe('on firmware without CMD_GET_STATS', () => {
    test.override({
      mockRadioOptions: {
        profile: { ...FW_1_18_PROFILE, commands: new Set([...FW_1_17_COMMANDS].filter((c) => c !== 'GET_STATS')) },
      },
    });

    test('rejects with UNSUPPORTED_CMD and the next command still works', async ({ radio, transport }) => {
      const { session } = await connect({ radio, transport });

      const err = await drive(session.repeaterGetLocalStats('CORE')).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(Errors.ProtocolError);
      expect((err as Errors.ProtocolError).errorCode).toBe(1); // ERR_CODE_UNSUPPORTED_CMD
      await expect(drive(session.getDeviceTime())).resolves.toBe(radio.rtc.now());
    });
  });
});

describe('hasConnection', () => {
  // Firmware starts a connection only when a login reply carries a non-zero
  // keep-alive (upstream examples/companion_radio/MyMesh.cpp:704-707), and
  // current repeaters and room servers always send 0 ("Legacy: was
  // recommended keep-alive interval", examples/simple_repeater/MyMesh.cpp:138,
  // simple_room_server/MyMesh.cpp:386). So against current firmware the answer
  // is false even while logged in; the true branch is not reachable here.
  test('false for a node with no connection, before and after a login', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    world.link(radio, hill, { snr: 9, rssi: -70 });
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const hillKeyHex = toHex(hill.publicKey);

    await expect(drive(session.hasConnection(hillKeyHex))).resolves.toBe(false);
    expect(radio).toHaveReceivedCommand('HAS_CONNECTION', { publicKey: hill.publicKey });

    await drive(session.repeaterLogin(keyOf(hill), 'hunter2'));
    expect(radio.state.hasConnectionTo(hill.publicKey)).toBe(false);
    await expect(drive(session.hasConnection(hillKeyHex))).resolves.toBe(false);
    // The NOT_FOUND was consumed by hasConnection, not left for the next command.
    await expect(drive(session.getDeviceTime())).resolves.toBe(radio.rtc.now());
  });
});
