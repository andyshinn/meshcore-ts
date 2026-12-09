import { PERM_ACL, type RepeaterLoginEvent, toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { Errors, Models } from '../../../src/index.js';
import { connect, keyOf, settle, test } from './support/mockRadio';
import { placeNode, REACHES, untilSettled } from './support/remoteAdmin';

// Repeater login, logout and the session's admin-session store, against a
// simple_repeater reached directly and through a relay. Firmware decides the
// login in handleLoginReq (simple_repeater/MyMesh.cpp): the admin password
// gives PERM_ACL_ADMIN, the guest password (blank by default) PERM_ACL_GUEST,
// anything else gets no reply at all.

describe.each(REACHES)('repeater login, %s', (reach) => {
  test('admin password logs in as admin and opens an admin session', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    const relay = placeNode(world, radio, hill, reach);
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);

    const result = await untilSettled(session.repeaterLogin(key, 'hunter2'));

    // The radio has no path yet, so it floods the login.
    expect(result).toMatchObject({
      isAdmin: true,
      permissions: 1,
      aclPermissions: PERM_ACL.ADMIN,
      firmwareVerLevel: hill.state.profile.fwLevel,
      pubKeyPrefixHex: toHex(hill.publicKey).slice(0, 12),
      mode: 'remote',
      effective: 'flood',
    });
    expect(session.admin.getSession(key)).toMatchObject({
      contactKey: key,
      publicKeyHex: toHex(hill.publicKey),
      role: 'admin',
      mode: 'remote',
      aclPermissionsBits: PERM_ACL.ADMIN,
      firmwareVerLevel: hill.state.profile.fwLevel,
    });
    expect(radio).toHaveReceivedCommand('SEND_LOGIN', { publicKey: hill.publicKey, password: 'hunter2' });
    expect(radio).toHavePushed('LOGIN_SUCCESS', { pubKeyPrefix: hill.publicKey.subarray(0, 6) });
    expect(hill.clients.map((c) => [toHex(c.publicKey), c.permissions])).toEqual([[toHex(radio.publicKey), PERM_ACL.ADMIN]]);
    if (relay) expect(relay).toHaveSentOnAir('ANON_REQ');
  });

  test('the flooded login teaches the radio a path, and the next login goes over it', async ({
    world,
    radio,
    transport,
  }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    const relay = placeNode(world, radio, hill, reach);
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);

    await untilSettled(session.repeaterLogin(key, 'hunter2'));
    // The path-return comes in as PUSH_PATH_UPDATED; the session re-reads the contact.
    await settle(1_000);
    expect(radio).toHavePushed('PATH_UPDATED', { publicKey: hill.publicKey });
    expect(session.state.getContact(key)).toMatchObject(
      relay ? { hops: 1, outPathHex: toHex(relay.publicKey.subarray(0, 1)) } : { hops: 0 },
    );

    const again = await untilSettled(session.repeaterLogin(key, 'hunter2'));
    expect(again).toMatchObject({ isAdmin: true, effective: relay ? 'path' : 'direct' });
    expect(radio.frameLog.ofType('SENT', 'out').at(-1)?.frame).toMatchObject({ isFlood: false });
  });

  test('a blank password logs in as guest', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    placeNode(world, radio, hill, reach);
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);

    const result = await untilSettled(session.repeaterLogin(key, ''));

    expect(result).toMatchObject({ isAdmin: false, permissions: 0, aclPermissions: PERM_ACL.GUEST });
    expect(session.admin.getSession(key)).toMatchObject({
      role: 'guest',
      aclRole: 'guest',
      aclPermissionsBits: PERM_ACL.GUEST,
    });
    expect(hill.clients.map((c) => c.permissions)).toEqual([PERM_ACL.GUEST]);
  });

  test('a configured guest password logs in as guest', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2', guestPassword: 'visitor' });
    placeNode(world, radio, hill, reach);
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);

    await expect(untilSettled(session.repeaterLogin(key, 'visitor'))).resolves.toMatchObject({ isAdmin: false });
    expect(session.admin.getSession(key)?.role).toBe('guest');
  });

  test('a wrong password gets no reply, so the login times out', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    placeNode(world, radio, hill, reach);
    radio.knows(hill);
    const logins: RepeaterLoginEvent[] = [];
    hill.on('login', (e) => logins.push(e));
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);

    const started = Date.now();
    await expect(untilSettled(session.repeaterLogin(key, 'nope'))).rejects.toThrow(/timed out/);

    expect(Date.now() - started).toBeGreaterThanOrEqual(Models.ADMIN_REPLY_TIMEOUT_MS);
    expect(logins).toEqual([expect.objectContaining({ password: 'nope', success: false })]);
    expect(radio).not.toHavePushed('LOGIN_SUCCESS');
    expect(radio).not.toHavePushed('LOGIN_FAIL');
    expect(session.admin.getSession(key)).toBeNull();
    expect(hill.clients).toEqual([]);
  });
});

describe('repeater login, admin sessions', () => {
  test('a blank password from a client already in the ACL keeps its admin role', async ({ world, radio, transport }) => {
    // fw: handleLoginReq — a blank password first looks the sender up in the ACL.
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2', acl: [{ node: radio, role: 'admin' }] });
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const { session } = await connect({ radio, transport });

    await expect(untilSettled(session.repeaterLogin(keyOf(hill), ''))).resolves.toMatchObject({
      isAdmin: true,
      aclPermissions: PERM_ACL.ADMIN,
    });
    expect(session.admin.getSession(keyOf(hill))?.role).toBe('admin');
  });

  test('sessions are kept per repeater, and a new login replaces the old role', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    const vale = world.repeater({ name: 'Vale', password: 'valepass' });
    placeNode(world, radio, hill, 'direct');
    placeNode(world, radio, vale, 'direct');
    radio.knows(hill, vale);
    const { session } = await connect({ radio, transport });

    await untilSettled(session.repeaterLogin(keyOf(hill), ''));
    await untilSettled(session.repeaterLogin(keyOf(vale), 'valepass'));
    expect(session.admin.listSessions().map((s) => [s.contactKey, s.role])).toEqual([
      [keyOf(hill), 'guest'],
      [keyOf(vale), 'admin'],
    ]);

    await untilSettled(session.repeaterLogin(keyOf(hill), 'hunter2'));
    expect(session.admin.getSession(keyOf(hill))?.role).toBe('admin');
    expect(session.admin.listSessions()).toHaveLength(2);
  });

  test('logout sends LOGOUT, puts nothing on air and closes only that session', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    const vale = world.repeater({ name: 'Vale', password: 'valepass' });
    placeNode(world, radio, hill, 'direct');
    placeNode(world, radio, vale, 'direct');
    radio.knows(hill, vale);
    const { session } = await connect({ radio, transport });
    await untilSettled(session.repeaterLogin(keyOf(hill), 'hunter2'));
    await untilSettled(session.repeaterLogin(keyOf(vale), 'valepass'));
    await settle(1_000);
    const onAirBefore = world.onAir.length;

    await untilSettled(session.repeaterLogout(keyOf(hill)));

    expect(radio).toHaveReceivedCommand('LOGOUT', { publicKey: hill.publicKey });
    // fw: CMD_LOGOUT only stops the companion's keep-alive; the repeater is not told.
    await settle(5_000);
    expect(world.onAir).toHaveLength(onAirBefore);
    expect(session.admin.getSession(keyOf(hill))).toBeNull();
    expect(session.admin.getSession(keyOf(vale))).toMatchObject({ role: 'admin' });
  });

  test('login to a key the session does not know rejects without sending', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(session.repeaterLogin(`c:${'ab'.repeat(32)}`, 'hunter2')).rejects.toThrow(/unknown contact/);
    expect(radio).not.toHaveReceivedCommand('SEND_LOGIN');
  });

  test('login to a contact the radio has dropped fails at once with NOT_FOUND', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    placeNode(world, radio, hill, 'direct');
    radio.knows(hill);
    const { session } = await connect({ radio, transport });
    // The radio forgets the contact behind the session's back.
    const entry = radio.state.contacts.find((c) => toHex(c.publicKey) === toHex(hill.publicKey));
    if (!entry) throw new Error('Hilltop not in the radio contact table');
    radio.state.removeContact(entry);

    const started = Date.now();
    const err = await untilSettled(session.repeaterLogin(keyOf(hill), 'hunter2')).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect((err as Error).message).toMatch(/NOT_FOUND/);
    expect(Date.now() - started).toBeLessThan(Models.ADMIN_SENT_TIMEOUT_MS);
    expect(session.admin.getSession(keyOf(hill))).toBeNull();
  });
});
