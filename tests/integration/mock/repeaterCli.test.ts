import type { RepeaterCliEvent } from '@andyshinn/meshcore-mock-radio';
import type { MockRadioFixtures } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe, expect } from 'vitest';
import { Errors, Models, Protocol } from '../../../src/index.js';
import { connect, keyOf, settle, test } from './support/mockRadio';
import { placeNode, REACHES, type Reach, untilSettled } from './support/remoteAdmin';

// The remote CLI: repeaterSendCli sends a TXT_MSG with txt_type CLI_DATA and
// the repeater answers with one, after CLI_REPLY_DELAY_MILLIS. Firmware runs
// CLI only for an admin (simple_repeater/MyMesh.cpp onPeerDataRecv:
// `type == PAYLOAD_TYPE_TXT_MSG && len > 5 && client->isAdmin()`), so each
// test logs in first. Late replies are phase 6.

async function loggedIn(
  { world, radio, transport }: Pick<MockRadioFixtures, 'world' | 'radio' | 'transport'>,
  reach: Reach,
  password = 'hunter2',
) {
  const hill = world.repeater({ name: 'Hilltop', password: 'hunter2', owner: 'Ops' });
  const relay = placeNode(world, radio, hill, reach);
  radio.knows(hill);
  const cli: RepeaterCliEvent[] = [];
  hill.on('cli', (e) => cli.push(e));
  const connected = await connect({ radio, transport });
  const key = keyOf(hill);
  await untilSettled(connected.session.repeaterLogin(key, password));
  await settle(1_000);
  connected.events.clear();
  return { ...connected, hill, relay, key, cli };
}

describe.each(REACHES)('repeater CLI, %s', (reach) => {
  test('default firmware replies', async ({ world, radio, transport }) => {
    const { session, hill, key, relay, events } = await loggedIn({ world, radio, transport }, reach);
    const { fwVersion, buildDate } = hill.state.profile;

    await expect(untilSettled(session.repeaterSendCli(key, 'ver'))).resolves.toBe(`${fwVersion} (Build: ${buildDate})`);
    await expect(untilSettled(session.repeaterSendCli(key, 'get name'))).resolves.toBe('> Hilltop');
    await expect(untilSettled(session.repeaterSendCli(key, 'set owner.info Field|Team'))).resolves.toBe('OK');
    expect(hill.state.prefs.ownerInfo).toBe('Field\nTeam');
    await expect(untilSettled(session.repeaterSendCli(key, 'get owner.info'))).resolves.toBe('> Field|Team');

    expect(radio).toHaveReceivedCommand('SEND_TXT_MSG', { text: 'ver', txtType: Protocol.TXT_TYPE.CLI_DATA });
    // CLI replies are answers, not messages: nothing lands in the message store.
    expect(events.of('messageUpserted')).toEqual([]);
    expect(events.of('cliUnmatched')).toEqual([]);
    expect(events.of('cliSendState').map(([e]) => e.state)).toContain('sent');
    if (relay) expect(relay).toHaveSentOnAir('TXT_MSG');
  });

  test('an overridden command answers with the override', async ({ world, radio, transport }) => {
    const { session, hill, key, cli } = await loggedIn({ world, radio, transport }, reach);
    hill.onCli('get bootloader.ver', '> 0.9.1');
    hill.onCli('ver', (_args, ctx) => `${ctx.runDefault()} [patched]`);

    await expect(untilSettled(session.repeaterSendCli(key, 'get bootloader.ver'))).resolves.toBe('> 0.9.1');
    await expect(untilSettled(session.repeaterSendCli(key, 'ver'))).resolves.toMatch(/ \[patched]$/);
    expect(cli.map((e) => e.command)).toEqual(['get bootloader.ver', 'ver']);
  });

  test('a command that never answers times out', async ({ world, radio, transport }) => {
    const { session, hill, key, cli } = await loggedIn({ world, radio, transport }, reach);
    hill.onCli('neighbors', null);

    const started = Date.now();
    await expect(untilSettled(session.repeaterSendCli(key, 'neighbors'))).rejects.toThrow(/timed out/);

    expect(Date.now() - started).toBeGreaterThanOrEqual(Models.CLI_REPLY_TIMEOUT_MS);
    expect(cli).toEqual([expect.objectContaining({ command: 'neighbors', reply: undefined })]);
  });
});

describe('repeater CLI, options and failure paths', () => {
  test('timeoutMs bounds the wait', async ({ world, radio, transport }) => {
    const { session, hill, key } = await loggedIn({ world, radio, transport }, 'direct');
    hill.onCli('neighbors', null);

    const started = Date.now();
    await expect(untilSettled(session.repeaterSendCli(key, 'neighbors', { timeoutMs: 4_000 }))).rejects.toThrow(
      /timed out after 4000ms/,
    );
    expect(Date.now() - started).toBeLessThan(Models.CLI_REPLY_TIMEOUT_MS);
  });

  test('expectReply false resolves on the send, and reboot takes the repeater down', async ({ world, radio, transport }) => {
    const { session, hill, key } = await loggedIn({ world, radio, transport }, 'direct');
    let reboots = 0;
    hill.on('reboot', () => {
      reboots += 1;
    });

    await expect(untilSettled(session.repeaterSendCli(key, 'reboot', { expectReply: false }))).resolves.toBe('');
    await settle(2_000);

    expect(reboots).toBe(1);
  });

  test('a guest gets no CLI: the command times out', async ({ world, radio, transport }) => {
    const { session, key, cli } = await loggedIn({ world, radio, transport }, 'direct', '');

    await expect(untilSettled(session.repeaterSendCli(key, 'ver', { timeoutMs: 5_000 }))).rejects.toThrow(/timed out/);
    expect(cli).toEqual([]);
  });

  test('an unknown contact key rejects without sending', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(session.repeaterSendCli(`c:${'ab'.repeat(32)}`, 'ver')).rejects.toThrow(/unknown contact/);
    expect(radio).not.toHaveReceivedCommand('SEND_TXT_MSG');
  });

  // The radio answers a CLI_DATA send to a contact it doesn't hold with
  // RESP_ERR NOT_FOUND (companion MyMesh.cpp CMD_SEND_TXT_MSG). The command
  // rejects at once instead of waiting out its reply timeout (#4).
  test('a repeater the radio does not hold rejects at once with NOT_FOUND', async ({ world, radio, transport }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    const { session } = await connect({ radio, transport });
    const key = keyOf(hill);
    // Known to the session but never added to the radio.
    session.state.upsertContact({ key, publicKeyHex: key.slice(2), name: 'Hilltop', kind: 'repeater' });

    const err = await untilSettled(session.repeaterSendCli(key, 'ver', { timeoutMs: 60_000 }), {
      timeoutMs: 2_000,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect((err as InstanceType<typeof Errors.ProtocolError>).errorCode).toBe(Protocol.ERR_CODE.NOT_FOUND);
    expect(radio).toHaveReceivedCommand('SEND_TXT_MSG', { text: 'ver', txtType: Protocol.TXT_TYPE.CLI_DATA });
  });
});
