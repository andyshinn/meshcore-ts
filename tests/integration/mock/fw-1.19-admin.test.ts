import { PERM_ACL, type RepeaterNode, type SensorNode, type World } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { encodeSendDmText } from '../../../src/features/directMessages.js';
import { Protocol } from '../../../src/index.js';
import { connect, keyOf, settle, test } from './support/mockRadio';
import { placeNode, untilSettled } from './support/remoteAdmin';

// Remote-admin changes in repeater / sensor firmware 1.19 (the mock's default
// `fw-1.19` profile), with the fw-1.18 behaviour pinned where it differs:
//
// - `ro.password` logs in with PERM_ACL_READ_ONLY (simple_repeater/MyMesh.cpp
//   handleLoginReq, simple_sensor/SensorMesh.cpp handleLoginReq). The login
//   reply's is_admin byte is 0 and its ACL byte is 0x01, which the session
//   reports as `role: 'readOnly'`.
// - Sensors also gain a guest password; guest telemetry is base-only and a
//   read-only (shared password) login gets no location readings.
// - CommonCLI: `get/set ro.password`, `get/set advert.loc`, and "must differ"
//   checks on the three passwords.
// - GET_STATUS: dup counters saturate at 0xFFFF; a CLI text that is not valid
//   UTF-8 text (control characters included) is dropped and sets
//   ERR_EVENT_DIAG1 in err_events.

const ADMIN = 'hunter2';
const VIEWER = 'viewer';

function hilltop(world: World): RepeaterNode {
  return world.repeater({ name: 'Hilltop', password: ADMIN, roPassword: VIEWER });
}

function probeWithGps(world: World): SensorNode {
  return world.sensor({
    name: 'Tracker',
    password: ADMIN,
    roPassword: VIEWER,
    guestPassword: 'guest',
    battMv: 3900,
    telemetry: [
      { channel: 2, type: 'TEMPERATURE', value: 18.5 },
      { channel: 3, type: 'GPS', value: { lat: 30.25, lon: -97.75, alt: 150 } },
    ],
  });
}

const field = (fields: Array<{ name: string; value: number | string }>, name: string) =>
  fields.find((f) => f.name === name)?.value;

describe('fw-1.19 repeater: read-only password', () => {
  test('ro.password logs in read-only: role readOnly, status works, ACL is refused', async ({ world, radio, transport }) => {
    const hill = hilltop(world);
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const { session, events } = await connect({ radio, transport });
    const key = keyOf(hill);

    const login = await untilSettled(session.repeaterLogin(key, VIEWER));
    expect(login).toMatchObject({
      isAdmin: false,
      permissions: 0,
      aclPermissions: PERM_ACL.READ_ONLY,
      role: 'readOnly',
    });
    expect(session.admin.getSession(key)).toMatchObject({
      role: 'readOnly',
      aclPermissionsBits: PERM_ACL.READ_ONLY,
    });
    // A shared-password login is never saved to the repeater's ACL file.
    expect(hill.clients.map((c) => [c.permissions, c.sharedLogin])).toEqual([[PERM_ACL.READ_ONLY, true]]);
    await settle(1_000);

    // GET_STATUS answers any logged-in client.
    expect(await session.sendStatusReq(key)).toEqual({ ok: true });
    await settle(5_000);
    expect(events.of('repeaterStatus')).toHaveLength(1);

    // GET_ACCESS_LIST is admin-only: firmware sends no reply.
    await expect(untilSettled(session.repeaterRequestAcl(key))).rejects.toThrow(/timed out/);
  });

  test('admin and guest logins still report admin / guest', async ({ world, radio, transport }) => {
    const hill = hilltop(world);
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);

    await expect(untilSettled(session.repeaterLogin(key, ''))).resolves.toMatchObject({ role: 'guest' });
    expect(session.admin.getSession(key)).toMatchObject({ role: 'guest' });
    await settle(1_000);
    await expect(untilSettled(session.repeaterLogin(key, ADMIN))).resolves.toMatchObject({
      isAdmin: true,
      role: 'admin',
    });
    expect(session.admin.getSession(key)).toMatchObject({ role: 'admin' });
  });

  test('a saved admin entry keeps admin when it logs in with the ro password', async ({ world, radio, transport }) => {
    const hill = hilltop(world);
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);

    await untilSettled(session.repeaterLogin(key, ADMIN));
    await settle(1_000);
    // fw-1.19: "shared passwords don't change saved entries".
    await expect(untilSettled(session.repeaterLogin(key, VIEWER))).resolves.toMatchObject({
      isAdmin: true,
      role: 'admin',
    });
  });

  test('CLI: get/set ro.password, get/set advert.loc, and the must-differ checks', async ({ world, radio, transport }) => {
    const hill = hilltop(world);
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);
    await untilSettled(session.repeaterLogin(key, ADMIN));
    await settle(1_000);
    const cli = (cmd: string) => untilSettled(session.repeaterSendCli(key, cmd));

    await expect(cli('get ro.password')).resolves.toBe(`> ${VIEWER}`);
    await expect(cli(`set ro.password ${ADMIN}`)).resolves.toBe('Error, must differ from admin and guest passwords');
    await expect(cli(`password ${VIEWER}`)).resolves.toBe('Error, must differ from guest and ro passwords');
    await expect(cli('set ro.password lookonly')).resolves.toBe('OK');
    await expect(cli('get ro.password')).resolves.toBe('> lookonly');
    // No value clears it, disabling read-only logins.
    await expect(cli('set ro.password')).resolves.toBe('OK');
    await expect(cli('get ro.password')).resolves.toBe('> ');

    await expect(cli('set advert.loc share')).resolves.toBe('OK');
    await expect(cli('get advert.loc')).resolves.toBe('> share');
    await expect(cli('set advert.loc bogus')).resolves.toBe('Error, invalid policy');
    // The older `gps advert` spelling still works on 1.19.
    await expect(cli('gps advert none')).resolves.toBe('OK');
    await expect(cli('get advert.loc')).resolves.toBe('> none');
  });
});

describe('fw-1.19 repeater: CLI reply length', () => {
  test('a 160-byte reply arrives whole', async ({ world, radio, transport }) => {
    const hill = hilltop(world);
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const long = `> ${'x'.repeat(158)}`;
    hill.onCli('get long', long);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);
    await untilSettled(session.repeaterLogin(key, ADMIN));
    await settle(1_000);

    await expect(untilSettled(session.repeaterSendCli(key, 'get long'))).resolves.toBe(long);
  });

  // On the air a 162-byte reply fits; the companion then cuts the contact
  // message to its 176-byte frame (16-byte V3 header + 160 bytes of text).
  test('a 162-byte reply is sent; the companion frame cuts it to 160', async ({ world, radio, transport }) => {
    const hill = hilltop(world);
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const reply = 'y'.repeat(162);
    hill.onCli('get long', reply);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);
    await untilSettled(session.repeaterLogin(key, ADMIN));
    await settle(1_000);

    await expect(untilSettled(session.repeaterSendCli(key, 'get long'))).resolves.toBe(reply.slice(0, 160));
  });

  // 5 + 163 bytes fail createDatagram (MAX_PACKET_PAYLOAD 184 - MAC 2 - block 15
  // = 167), so firmware sends nothing and the command times out.
  test('a 163-byte reply is never sent and the command times out', async ({ world, radio, transport }) => {
    const hill = hilltop(world);
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    hill.onCli('get long', 'z'.repeat(163));
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);
    await untilSettled(session.repeaterLogin(key, ADMIN));
    await settle(1_000);

    await expect(untilSettled(session.repeaterSendCli(key, 'get long', { timeoutMs: 10_000 }))).rejects.toThrow(/timed out/);
  });
});

describe('fw-1.19 repeater: GET_STATUS', () => {
  test('dup counters saturate at 0xFFFF', async ({ world, radio, transport }) => {
    const hill = hilltop(world);
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    // MOCK GAP: there is no public way to preset a node's dup counters; they
    // live on the protected mesh's seen-table (`meshStats` is overwritten from
    // it on every received packet).
    const seen = (hill as unknown as { mesh: { seen: { directDups: number; floodDups: number } } }).mesh.seen;
    seen.directDups = 70_000;
    seen.floodDups = 0x1_0005;
    const { session, events } = await connect({ radio, transport });
    const key = keyOf(hill);
    await untilSettled(session.repeaterLogin(key, ADMIN));
    await settle(1_000);

    await session.sendStatusReq(key);
    await settle(5_000);
    const [[snap]] = events.of('repeaterStatus');
    expect(field(snap.fields, 'Direct dups')).toBe(0xffff);
    expect(field(snap.fields, 'Flood dups')).toBe(0xffff);
  });

  test('a CLI line with a control character is dropped and sets ERR_EVENT.DIAG1', async ({ world, radio, transport }) => {
    const hill = hilltop(world);
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const { session, events } = await connect({ radio, transport });
    const key = keyOf(hill);
    await untilSettled(session.repeaterLogin(key, ADMIN));
    await settle(1_000);

    await session.sendStatusReq(key);
    await settle(5_000);
    const before = field(events.of('repeaterStatus')[0][0].fields, 'Error events') as number;
    expect(before & Protocol.ERR_EVENT.DIAG1).toBe(0);

    // 0x01 is not one of the allowed \t \n \r controls. The library refuses it
    // up front; write the raw CMD_SEND_TXT_MSG ourselves so the repeater sees it,
    // drops it without a reply, and raises DIAG1.
    await expect(session.repeaterSendCli(key, 'ver\x01')).rejects.toThrow(/control character/);
    await transport.send(
      encodeSendDmText({ destPublicKeyHex: key.slice(2), text: 'ver\x01', txtType: Protocol.TXT_TYPE.CLI_DATA }),
    );
    await settle(10_000);

    await session.sendStatusReq(key);
    await settle(5_000);
    const after = field(events.of('repeaterStatus')[1][0].fields, 'Error events') as number;
    expect(after & Protocol.ERR_EVENT.DIAG1).toBe(Protocol.ERR_EVENT.DIAG1);
  });
});

describe('fw-1.18 repeater: no read-only password', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.18' } });

  test('the ro password is just a wrong password; admin / guest unchanged', async ({ world, radio, transport }) => {
    const hill = hilltop(world);
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);

    await expect(untilSettled(session.repeaterLogin(key, VIEWER))).rejects.toThrow(/timed out/);
    expect(session.admin.getSession(key)).toBeNull();
    await expect(untilSettled(session.repeaterLogin(key, ''))).resolves.toMatchObject({ role: 'guest' });
    await settle(1_000);
    await expect(untilSettled(session.repeaterLogin(key, ADMIN))).resolves.toMatchObject({ role: 'admin' });
    await settle(1_000);

    const cli = (cmd: string) => untilSettled(session.repeaterSendCli(key, cmd));
    await expect(cli('get ro.password')).resolves.toBe('??: ro.password');
    await expect(cli('get advert.loc')).resolves.toBe('??: advert.loc');
  });
});

describe('fw-1.19 sensor: shared passwords and role-limited telemetry', () => {
  type Fixtures = { world: World } & Pick<Parameters<typeof connect>[0], 'radio' | 'transport'>;
  const telemetryOf = async ({ world, radio, transport }: Fixtures, password: string) => {
    const probe = probeWithGps(world);
    placeNode(world, radio, probe, 'direct');
    radio.knows(probe);
    const { session, events } = await connect({ radio, transport });
    const key = keyOf(probe);
    const login = await untilSettled(session.repeaterLogin(key, password));
    await settle(1_000);
    await session.sendTelemetryReq(key);
    await settle(5_000);
    const [[t]] = events.of('repeaterTelemetry');
    return { login, session, key, probe, names: t.fields.map((f) => f.name) };
  };

  test('admin sees every reading', async ({ world, radio, transport }) => {
    const { login, names } = await telemetryOf({ world, radio, transport }, ADMIN);
    expect(login).toMatchObject({ isAdmin: true, role: 'admin' });
    expect(names).toEqual(['Voltage', 'Temperature', 'GPS']);
  });

  test('ro.password logs in read-only and gets no location', async ({ world, radio, transport }) => {
    const { login, session, key, probe, names } = await telemetryOf({ world, radio, transport }, VIEWER);
    expect(login).toMatchObject({ isAdmin: false, aclPermissions: PERM_ACL.READ_ONLY, role: 'readOnly' });
    expect(session.admin.getSession(key)).toMatchObject({ role: 'readOnly' });
    expect(probe.clients.map((c) => c.sharedLogin)).toEqual([true]);
    expect(names).toEqual(['Voltage', 'Temperature']);
  });

  test('guest.password logs in as guest and gets base telemetry only', async ({ world, radio, transport }) => {
    const { login, names } = await telemetryOf({ world, radio, transport }, 'guest');
    expect(login).toMatchObject({ isAdmin: false, aclPermissions: PERM_ACL.GUEST, role: 'guest' });
    expect(names).toEqual(['Voltage']);
  });
});

describe('fw-1.19 sensor: saved read-only ACL client', () => {
  // The GPS cut follows `shared_login`, not the read-only role
  // (simple_sensor/SensorMesh.cpp handleRequest GET_TELEMETRY_DATA).
  test('a saved read-only client still gets location', async ({ world, radio, transport }) => {
    const probe = world.sensor({
      name: 'Tracker',
      acl: [{ node: radio, role: 'read-only' }],
      telemetry: [{ channel: 3, type: 'GPS', value: { lat: 30.25, lon: -97.75, alt: 150 } }],
    });
    placeNode(world, radio, probe, 'direct');
    radio.knows(probe);
    const { session, events } = await connect({ radio, transport });
    const key = keyOf(probe);

    await expect(untilSettled(session.repeaterLogin(key, ''))).resolves.toMatchObject({ role: 'readOnly' });
    expect(probe.clients.map((c) => c.sharedLogin)).toEqual([false]);
    await settle(1_000);
    await session.sendTelemetryReq(key);
    await settle(5_000);
    const [[t]] = events.of('repeaterTelemetry');
    expect(t.fields.map((f) => f.name)).toEqual(['Voltage', 'GPS']);
  });
});

describe('fw-1.18 sensor: admin password only', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.18' } });

  test('ro and guest passwords get no reply', async ({ world, radio, transport }) => {
    const probe = probeWithGps(world);
    placeNode(world, radio, probe, 'direct');
    radio.knows(probe);
    const { session } = await connect({ radio, transport });
    const key = keyOf(probe);

    await expect(untilSettled(session.repeaterLogin(key, VIEWER))).rejects.toThrow(/timed out/);
    await expect(untilSettled(session.repeaterLogin(key, 'guest'))).rejects.toThrow(/timed out/);
    await expect(untilSettled(session.repeaterLogin(key, ADMIN))).resolves.toMatchObject({ role: 'admin' });
  });
});
