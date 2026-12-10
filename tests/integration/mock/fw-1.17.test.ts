import { toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { Protocol } from '../../../src/index.js';
import { advanceUntil, connect, keyOf, settle, test } from './support/mockRadio';

// Companion firmware v1.17.1 (FIRMWARE_VER_CODE 13) against the session. The
// session branches on firmware version in one place: DEVICE_INFO's ver code
// becomes DeviceCapabilities (`repeatMode` at ≥ 9, `identityKeyIO` at ≥ 2),
// and `repeatMode` decides whether setRadioParams sends the client-repeat byte.
// DEVICE_INFO's client_repeat (v9+) and path_hash_mode (v10+) bytes feed radio
// settings. Everything else here is where 1.17 behaves differently from 1.18
// (the mock's FW_1_17_PROFILE) and the session has to cope without branching:
// CLI text types, the channel-data length check, and the 1.17 repeater.

describe('fw-1.17 handshake', () => {
  test.override({
    mockRadioOptions: { profile: 'fw-1.17', radio: { prefs: { clientRepeat: true, pathHashMode: 1 } } },
  });

  test('reads 1.17 device info, capabilities and the radio settings it reports', async ({ world, radio, transport }) => {
    expect(world.profile.fwVerCode).toBe(13);
    const { session, events, logs } = await connect({ radio, transport });

    expect(session.getSyncProgress()).toMatchObject({ phase: 'done', channels: { done: 40, total: 40 } });
    expect(session.state.getDeviceInfo()).toMatchObject({
      firmwareVerCode: 13,
      firmwareVersion: 'v1.17.1',
      firmwareBuildDate: world.profile.buildDate,
      maxContacts: world.profile.maxContacts,
      maxChannels: world.profile.maxGroupChannels,
    });
    expect(session.state.getDeviceIdentity()?.publicKeyHex).toBe(toHex(radio.publicKey));
    // ver code 13 ≥ 9: the client-repeat byte is supported.
    expect(session.state.getDeviceCapabilities().repeatMode).toBe(true);
    expect(events.of('deviceCapabilities').at(-1)?.[0].repeatMode).toBe(true);
    // DEVICE_INFO byte 81 (v10+): path_hash_mode 1 = 2-byte hashes.
    expect(session.state.getRadioSettings().pathHashMode).toBe(2);
    expect(radio).toHaveReceivedCommand('DEVICE_QUERY');

    // requestDeviceInfo re-reads DEVICE_INFO and re-derives the same capabilities.
    events.clear();
    await session.requestDeviceInfo();
    await advanceUntil(() => events.of('deviceCapabilities').length > 0, { what: 'deviceCapabilities' });
    expect(radio.frameLog.ofType('DEVICE_QUERY', 'in')).toHaveLength(2);
    expect(events.of('deviceInfo').at(-1)?.[0]).toMatchObject({ firmwareVerCode: 13, firmwareVersion: 'v1.17.1' });
    expect(events.of('deviceCapabilities').at(-1)?.[0].repeatMode).toBe(true);
    expect(logs.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([]);
  });

  // DeviceCapabilities.identityKeyIO means "firmware supports private-key
  // export/import". CMD_EXPORT_PRIVATE_KEY / CMD_IMPORT_PRIVATE_KEY are handled
  // at upstream companion-v1.17.1 examples/companion_radio/MyMesh.cpp:1483-1492
  // (main :1528-1537; added in 6af97749, Feb 2025, present in every build from
  // ver code 2), and exportPrivateKey below works, so 1.17.1 (ver code 13)
  // reports it.
  test('reports identityKeyIO on firmware that exports and imports private keys', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    expect(session.state.getDeviceCapabilities().identityKeyIO).toBe(true);
  });
});

describe('fw-1.17 device commands', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.17' } });

  test('exportPrivateKey returns the key 1.17 exports', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const key = session.exportPrivateKey();
    await advanceUntil(() => radio.frameLog.ofType('PRIVATE_KEY', 'out').length > 0, { what: 'PRIVATE_KEY' });
    await expect(key).resolves.toBe(toHex(radio.identity.privateKey));
    expect(radio).toHaveReceivedCommand('EXPORT_PRIVATE_KEY');
  });

  test('setRadioParams sends the client-repeat byte 1.17 accepts', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    // 869.495 MHz is in firmware's default ALLOWED_REPEAT_FREQ_RANGE.
    const on = session.setRadioParams({
      frequencyHz: 869_495_000,
      bandwidthHz: 250_000,
      spreadingFactor: 11,
      codingRate: 5,
      txPowerDbm: 14,
      repeatMode: true,
    });
    await advanceUntil(() => radio.frameLog.ofType('SET_RADIO_TX_POWER', 'in').length === 1, {
      what: 'SET_RADIO_TX_POWER',
    });
    await advanceUntil(() => radio.frames.at(-1)?.type === 'OK', { what: 'OK to SET_RADIO_TX_POWER' });
    await expect(on).resolves.toBe(true);
    expect(radio).toHaveReceivedCommand('SET_RADIO_PARAMS', { freqMhz: 869.495, sf: 11, repeat: true });
    expect(radio.state.prefs).toMatchObject({ freqMhz: expect.closeTo(869.495, 3), bwKhz: 250, sf: 11, clientRepeat: true });
    expect(session.state.getRadioSettings()).toMatchObject({ frequencyHz: 869_495_000, repeatMode: true });

    const off = session.setRadioParams({
      frequencyHz: 869_495_000,
      bandwidthHz: 250_000,
      spreadingFactor: 11,
      codingRate: 5,
      txPowerDbm: 14,
      repeatMode: false,
    });
    await advanceUntil(() => radio.frameLog.ofType('SET_RADIO_TX_POWER', 'in').length === 2, {
      what: 'second SET_RADIO_TX_POWER',
    });
    await advanceUntil(() => radio.frames.at(-1)?.type === 'OK', { what: 'OK to SET_RADIO_TX_POWER' });
    await expect(off).resolves.toBe(true);
    expect(radio.frameLog.ofType('SET_RADIO_PARAMS', 'in').at(-1)?.frame).toMatchObject({ repeat: false });
    expect(radio.state.prefs.clientRepeat).toBe(false);
  });

  // 1.17 checked CMD_SEND_CHANNEL_DATA against MAX_CHANNEL_DATA_LENGTH (167),
  // so a 166-byte payload passes the check and the group-data builder refuses
  // it (> MAX_GROUP_DATA_LENGTH 165): ERR TABLE_FULL (upstream
  // companion-v1.17.1 examples/companion_radio/MyMesh.cpp:1183-1189). 1.18
  // answers ILLEGAL_ARG instead. Neither sends it, so the session refuses
  // anything over 165 bytes before writing, whichever firmware it talks to.
  test('sendChannelData: 165 bytes go out, 166 bytes are refused before writing', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    const fits = session.sendChannelData({ channelIdx: 0, dataType: 0xff00, payload: Buffer.alloc(165, 0x41) });
    await advanceUntil(() => radio.frames.at(-1)?.type === 'OK', { what: 'OK to SEND_CHANNEL_DATA' });
    await expect(fits).resolves.toBeUndefined();
    expect(radio).toHaveSentOnAir('GRP_DATA');

    await expect(
      session.sendChannelData({ channelIdx: 0, dataType: 0xff00, payload: Buffer.alloc(166, 0x41) }),
    ).rejects.toThrow(/max 165/);
    expect(radio.frameLog.ofType('SEND_CHANNEL_DATA', 'in')).toHaveLength(1);
  });
});

// 1.17.1 parses CMD_SEND_RAW_DATA's path_len as a byte count but sends the
// path with it read as an encoded path length (hash size in bits 7-6), so with
// 2- or 3-byte path hashes no path_len value goes out with the right path. The
// session refuses those sends before writing; 1-byte hashes still work.
describe('fw-1.17 raw data', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.17', radio: { prefs: { pathHashMode: 1 } } } });

  test('sendRawData is refused before writing with 2-byte path hashes', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    expect(session.state.getRadioSettings().pathHashMode).toBe(2);

    await expect(session.sendRawData({ pathHex: 'aabb', payload: Buffer.from('cafebabe01', 'hex') })).rejects.toThrow(
      /1-byte path hashes/,
    );
    expect(radio).not.toHaveReceivedCommand('SEND_RAW_DATA');
  });
});

describe('fw-1.17 raw data, 1-byte path hashes', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.17', radio: { prefs: { pathHashMode: 0 } } } });

  test('sendRawData still writes the path as a byte count', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    expect(session.state.getRadioSettings().pathHashMode).toBe(1);

    await expect(
      session.sendRawData({ pathHex: 'aabb', payload: Buffer.from('cafebabe01', 'hex') }),
    ).resolves.toBeUndefined();
    expect(radio).toHaveReceivedCommand('SEND_RAW_DATA', { pathLen: 2 });
  });
});

describe('fw-1.17 remote admin', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.17' } });

  // A 1.17 repeater takes CLI only as TXT_TYPE_CLI_DATA (upstream
  // repeater-v1.17.1 examples/simple_repeater/MyMesh.cpp:707), and a 1.17
  // companion refuses SEND_TXT_MSG with CLI_COMMAND (3) and has no
  // CMD_RUN_CLI_COMMAND (66). The session must use CLI_DATA.
  test('login reports the 1.17 repeater level and CLI goes out as CLI_DATA', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);

    const login = session.repeaterLogin(key, 'hunter2');
    await advanceUntil(() => radio.frameLog.ofType('LOGIN_SUCCESS', 'out').length > 0, { what: 'LOGIN_SUCCESS' });
    await expect(login).resolves.toMatchObject({ isAdmin: true, firmwareVerLevel: 2 });

    const reply = session.repeaterSendCli(key, 'ver');
    let done = false;
    void reply.finally(() => {
      done = true;
    });
    await advanceUntil(() => done, { what: 'CLI reply' });
    await expect(reply).resolves.toContain('v1.17.1');
    expect(radio).toHaveReceivedCommand('SEND_TXT_MSG', { txtType: 1, text: 'ver' });
    expect(radio).not.toHaveReceivedCommand('RUN_CLI_COMMAND');
    expect(radio).not.toHaveReceivedCommand('SEND_TXT_MSG', { txtType: 3 });
  });

  // A 1.17 companion has no CLI_COMMAND branch (upstream companion-v1.17.0
  // src/helpers/BaseChatMesh.cpp: "unsupported message type"): an inbound
  // txt_type 3 is dropped, so the app never sees it.
  test('an inbound CLI_COMMAND is dropped by the radio, so no cliCommandReceived', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const { session, events } = await connect({ radio, transport });

    alice.dm(radio, 'ver', { txtType: Protocol.TXT_TYPE.CLI_COMMAND });
    await settle(2_000);

    expect(radio).not.toHavePushed('MSG_WAITING');
    expect(events.of('cliCommandReceived')).toEqual([]);
    expect(session.state.getMessagesForKey(keyOf(alice))).toEqual([]);
  });

  // A 1.17 sensor answers GET_TELEMETRY_DATA with voltage and its sensors but
  // no MCU temperature (upstream repeater-v1.17.1
  // examples/simple_sensor/SensorMesh.cpp:176-187; 1.18 adds it).
  test('telemetry: the session decodes what a 1.17 sensor returns', async ({ world, radio, transport }) => {
    const probe = world.sensor({
      name: 'Soil Probe',
      battMv: 3700,
      telemetry: [{ channel: 2, type: 'TEMPERATURE', value: 21.5 }],
    });
    world.link(radio, probe, { snr: 8, rssi: -80 });
    radio.knows(probe);
    const { session, events } = await connect({ radio, transport });
    const key = keyOf(probe);

    const login = session.repeaterLogin(key, 'password');
    await advanceUntil(() => radio.frameLog.ofType('LOGIN_SUCCESS', 'out').length > 0, { what: 'LOGIN_SUCCESS' });
    await expect(login).resolves.toMatchObject({ isAdmin: true, firmwareVerLevel: 1 });

    await expect(session.sendTelemetryReq(key)).resolves.toMatchObject({ ok: true });
    await advanceUntil(() => events.of('repeaterTelemetry').length > 0, { what: 'repeaterTelemetry' });
    const [telemetry] = events.of('repeaterTelemetry')[0];
    expect(telemetry.contactKey).toBe(key);
    expect(telemetry.fields.map((f) => [f.channel, f.name, f.value])).toEqual([
      [1, 'Voltage', 3.7],
      [2, 'Temperature', 21.5],
    ]);
  });
});
