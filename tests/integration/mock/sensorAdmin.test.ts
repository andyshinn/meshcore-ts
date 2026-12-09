import {
  PERM_ACL,
  type RepeaterRequestEvent,
  SENSOR_PERM,
  type SensorNode,
  toHex,
  type World,
} from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { connect, keyOf, settle, test } from './support/mockRadio';
import { placeNode, REACHES, untilSettled } from './support/remoteAdmin';

// Remote admin of a simple_sensor (examples/simple_sensor/SensorMesh.cpp).
// Unlike a repeater it has no guest password: a blank password logs in only a
// client already in its ACL (handleLoginReq), the admin password adds the
// client with PERM_RECV_ALERTS_HI | _LO | PERM_ACL_ADMIN, and handleRequest
// serves telemetry to anyone in the ACL, GET_AVG_MIN_MAX from read-only up and
// GET_ACCESS_LIST to admins. There is no GET_STATUS.

/** Soil Probe with two readings and a two-entry series; `seriesCalls` records each series query. */
function sensorWith(world: World): SensorNode & { seriesCalls: Array<[number, number]> } {
  const seriesCalls: Array<[number, number]> = [];
  const probe = world.sensor({
    name: 'Soil Probe',
    battMv: 3870,
    telemetry: [
      { channel: 2, type: 'TEMPERATURE', value: 18.5 },
      { channel: 3, type: 'RELATIVE_HUMIDITY', value: 41 },
    ],
    series: (startSecsAgo, endSecsAgo) => {
      seriesCalls.push([startSecsAgo, endSecsAgo]);
      return [
        { channel: 2, type: 'TEMPERATURE', min: 10, max: 20.5, avg: 15.2 },
        { channel: 3, type: 'RELATIVE_HUMIDITY', min: 30, max: 60, avg: 45 },
      ];
    },
  });
  return Object.assign(probe, { seriesCalls });
}

describe.each(REACHES)('sensor admin, %s', (reach) => {
  test('admin login, telemetry, avg/min/max series and ACL', async ({ world, radio, transport }) => {
    const probe = sensorWith(world);
    const relay = placeNode(world, radio, probe, reach);
    radio.knows(probe);
    const { session, events } = await connect({ radio, transport });
    const key = keyOf(probe);

    const login = await untilSettled(session.repeaterLogin(key, 'password'));
    expect(login).toMatchObject({
      isAdmin: true,
      aclPermissions: PERM_ACL.ADMIN | SENSOR_PERM.RECV_ALERTS_HI | SENSOR_PERM.RECV_ALERTS_LO,
      firmwareVerLevel: probe.profile.fwLevel,
    });
    expect(session.admin.getSession(key)).toMatchObject({ role: 'admin' });
    await settle(1_000);

    await session.sendTelemetryReq(key);
    await settle(5_000);
    expect(events.of('repeaterTelemetry').map(([s]) => s.fields.map((f) => [f.channel, f.name, f.value]))).toEqual([
      [
        [1, 'Voltage', 3.87],
        [2, 'Temperature', 18.5],
        [3, 'Humidity', 41],
      ],
    ]);

    const series = await untilSettled(session.repeaterRequestAvgMinMax(key, { startSecsAgo: 3600, endSecsAgo: 60 }));
    expect(probe.seriesCalls).toEqual([[3600, 60]]);
    expect(Math.abs(series.nowUnix - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(2);
    // The exact list is pinned by the padding test below (library bug).
    expect(series.series.map((s) => [s.channel, s.name, s.min, s.max, s.avg])).toEqual(
      expect.arrayContaining([
        [2, 'Temperature', 10, 20.5, 15.2],
        [3, 'Humidity', 30, 60, 45],
      ]),
    );

    const acl = await untilSettled(session.repeaterRequestAcl(key));
    expect(acl).toEqual([expect.objectContaining({ pubKeyPrefixHex: toHex(radio.publicKey).slice(0, 12), role: 'admin' })]);
    if (relay) expect(relay).toHaveSentOnAir('RESPONSE');
  });

  test('CLI goes to the sensor and comes back', async ({ world, radio, transport }) => {
    const probe = sensorWith(world);
    placeNode(world, radio, probe, reach);
    radio.knows(probe);
    probe.onCli('get interval', '> 900');
    const { session } = await connect({ radio, transport });
    const key = keyOf(probe);
    await untilSettled(session.repeaterLogin(key, 'password'));
    await settle(1_000);

    await expect(untilSettled(session.repeaterSendCli(key, 'get interval'))).resolves.toBe('> 900');
  });

  // SensorMesh::handleCommand falls through to the CommonCLI
  // (`_cli.handleCommand`, upstream examples/simple_sensor/SensorMesh.cpp:608 @
  // companion-v1.19.0), so the repeater's commands answer the same way.
  test('default CommonCLI replies', async ({ world, radio, transport }) => {
    const probe = sensorWith(world);
    placeNode(world, radio, probe, reach);
    radio.knows(probe);
    const { session } = await connect({ radio, transport });
    const key = keyOf(probe);
    await untilSettled(session.repeaterLogin(key, 'password'));
    await settle(1_000);
    const { fwVersion, buildDate } = probe.profile;

    await expect(untilSettled(session.repeaterSendCli(key, 'ver'))).resolves.toBe(`${fwVersion} (Build: ${buildDate})`);
    await expect(untilSettled(session.repeaterSendCli(key, 'get name'))).resolves.toBe('> Soil Probe');
    await expect(untilSettled(session.repeaterSendCli(key, 'set owner.info Field|Team'))).resolves.toBe('OK');
    expect(probe.state.prefs.ownerInfo).toBe('Field\nTeam');
    await expect(untilSettled(session.repeaterSendCli(key, 'get owner.info'))).resolves.toBe('> Field|Team');
  });
});

describe('sensor admin, permissions and failure paths', () => {
  test('a blank password from a client not in the ACL gets no reply', async ({ world, radio, transport }) => {
    const probe = sensorWith(world);
    placeNode(world, radio, probe, 'direct');
    radio.knows(probe);
    const { session } = await connect({ radio, transport });

    await expect(untilSettled(session.repeaterLogin(keyOf(probe), ''))).rejects.toThrow(/timed out/);
    expect(radio).not.toHavePushed('LOGIN_SUCCESS');
    expect(session.admin.getSession(keyOf(probe))).toBeNull();
  });

  test('a wrong password gets no reply', async ({ world, radio, transport }) => {
    const probe = sensorWith(world);
    placeNode(world, radio, probe, 'direct');
    radio.knows(probe);
    const { session } = await connect({ radio, transport });

    await expect(untilSettled(session.repeaterLogin(keyOf(probe), 'nope'))).rejects.toThrow(/timed out/);
    expect(probe.clients).toEqual([]);
  });

  test('a read-only ACL client logs in blank, reads the series, but gets no ACL', async ({ world, radio, transport }) => {
    const probe = world.sensor({
      name: 'Soil Probe',
      acl: [{ node: radio, role: 'read-only' }],
      series: () => [{ channel: 2, type: 'TEMPERATURE', min: 1, max: 2, avg: 1.5 }],
    });
    placeNode(world, radio, probe, 'direct');
    radio.knows(probe);
    const requests: RepeaterRequestEvent[] = [];
    probe.on('request', (e) => requests.push(e));
    const { session } = await connect({ radio, transport });
    const key = keyOf(probe);

    const login = await untilSettled(session.repeaterLogin(key, ''));
    expect(login).toMatchObject({ isAdmin: false, aclPermissions: PERM_ACL.READ_ONLY, role: 'readOnly' });
    expect(session.admin.getSession(key)).toMatchObject({ role: 'readOnly' });
    await settle(1_000);

    const series = await untilSettled(session.repeaterRequestAvgMinMax(key, { startSecsAgo: 600, endSecsAgo: 0 }));
    expect(series.series).toHaveLength(1);
    await expect(untilSettled(session.repeaterRequestAcl(key))).rejects.toThrow(/timed out/);
    expect(requests.map((r) => r.replied)).toEqual([true, false]);
  });

  test('a guest ACL client gets telemetry but no series', async ({ world, radio, transport }) => {
    const probe = world.sensor({
      name: 'Soil Probe',
      acl: [{ node: radio, permissions: PERM_ACL.GUEST | SENSOR_PERM.RECV_ALERTS_LO }],
      series: () => [{ channel: 2, type: 'TEMPERATURE', min: 1, max: 2, avg: 1.5 }],
    });
    placeNode(world, radio, probe, 'direct');
    radio.knows(probe);
    const { session, events } = await connect({ radio, transport });
    const key = keyOf(probe);
    await untilSettled(session.repeaterLogin(key, ''));
    await settle(1_000);

    await session.sendTelemetryReq(key);
    await settle(5_000);
    expect(events.of('repeaterTelemetry')).toHaveLength(1);
    await expect(untilSettled(session.repeaterRequestAvgMinMax(key, { startSecsAgo: 600, endSecsAgo: 0 }))).rejects.toThrow(
      /timed out/,
    );
  });

  // Regression: Protocol.parseAvgMinMax used to decode the reply's zero padding as series
  // entries. Firmware delivers the decrypted payload padded to the AES block: Utils::MACThenDecrypt
  // returns the block-aligned length and companion_radio MyMesh.cpp onContactResponse copies
  // `len - 4` bytes into PUSH_BINARY_RESPONSE. SensorMesh handleRequest(GET_AVG_MIN_MAX) writes
  // `now` and N entries, so the zero tail reads as channel 0 / LPP type 0 ("Digital input")
  // entries. parseAvgMinMax now stops at zero padding, as decodeCayenneLPP does.
  test('a sensor with no series answers an empty one', async ({ world, radio, transport }) => {
    const probe = world.sensor({ name: 'Soil Probe' });
    placeNode(world, radio, probe, 'direct');
    radio.knows(probe);
    const { session } = await connect({ radio, transport });
    const key = keyOf(probe);
    await untilSettled(session.repeaterLogin(key, 'password'));
    await settle(1_000);

    const series = await untilSettled(session.repeaterRequestAvgMinMax(key, { startSecsAgo: 600, endSecsAgo: 0 }));
    expect(series.series).toEqual([]);
  });

  // Regression: the same padding, after real entries (see above).
  test('a series reply lists only the entries the sensor sent', async ({ world, radio, transport }) => {
    const probe = sensorWith(world);
    placeNode(world, radio, probe, 'direct');
    radio.knows(probe);
    const { session } = await connect({ radio, transport });
    const key = keyOf(probe);
    await untilSettled(session.repeaterLogin(key, 'password'));
    await settle(1_000);

    const series = await untilSettled(session.repeaterRequestAvgMinMax(key, { startSecsAgo: 600, endSecsAgo: 0 }));
    expect(series.series.map((s) => [s.channel, s.name])).toEqual([
      [2, 'Temperature'],
      [3, 'Humidity'],
    ]);
  });

  test('a sensor does not answer GET_STATUS', async ({ world, radio, transport }) => {
    const probe = sensorWith(world);
    placeNode(world, radio, probe, 'direct');
    radio.knows(probe);
    const { session, events } = await connect({ radio, transport });
    const key = keyOf(probe);
    await untilSettled(session.repeaterLogin(key, 'password'));
    await settle(1_000);

    expect(await session.sendStatusReq(key)).toEqual({ ok: true });
    await settle(10_000);

    expect(radio).not.toHavePushed('STATUS_RESPONSE');
    expect(events.of('repeaterStatus')).toEqual([]);
  });
});
