import { describe, expect } from 'vitest';
import { Errors, Protocol } from '../../../src/index.js';
import { faultReplyTo } from './support/faults';
import { connect, settle, test } from './support/mockRadio';
import { untilSettled } from './support/remoteAdmin';

// The companion radio's own CLI over CMD_RUN_CLI_COMMAND / RESP_CODE_CLI_REPLY
// (firmware 1.18+), and the typed helpers for the keys 1.19 added or changed.
// The mock's companion has no GPS location provider, no adjustable battery ADC
// and no buzzer (PIN_BUZZER), so those answer the firmware's error replies.

describe('companion CLI, fw-1.19', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.19', radio: { name: 'Base' } } });

  test('runCompanionCli returns the reply text, error replies included', async ({ world, radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(untilSettled(session.runCompanionCli('ver'))).resolves.toBe(
      `${world.profile.fwVersion} (Build: ${world.profile.buildDate})`,
    );
    await expect(untilSettled(session.runCompanionCli('get name'))).resolves.toBe('> Base');
    await expect(untilSettled(session.runCompanionCli('get nonsense'))).resolves.toBe('Unknown command');
    expect(radio).toHaveReceivedCommand('RUN_CLI_COMMAND');
  });

  test('refuses a control character or reboot before writing', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(session.runCompanionCli('set name a\u001bb')).rejects.toThrow(/control character U\+001B/);
    await expect(session.runCompanionCli('reboot')).rejects.toThrow(/never answers/);
    expect(radio).not.toHaveReceivedCommand('RUN_CLI_COMMAND');
  });

  test('tz.offset keeps quarter and half hours', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(untilSettled(session.getCompanionTzOffset())).resolves.toBe(0);
    await untilSettled(session.setCompanionTzOffset(5.75));
    await expect(untilSettled(session.runCompanionCli('get tz.offset'))).resolves.toBe('> 5.75');
    await expect(untilSettled(session.getCompanionTzOffset())).resolves.toBe(5.75);
    await untilSettled(session.setCompanionTzOffset(-3.5));
    await expect(untilSettled(session.runCompanionCli('get tz.offset'))).resolves.toBe('> -3.5');
    await untilSettled(session.setCompanionTzOffset(9));
    await expect(untilSettled(session.getCompanionTzOffset())).resolves.toBe(9);
    await expect(session.setCompanionTzOffset(15)).rejects.toBeInstanceOf(RangeError);
  });

  test("a timed-out command's late reply does not answer the next command", async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await untilSettled(session.setCompanionTzOffset(5.5));

    // A's reply ("> 5.5") is held past A's timeout and reaches the session
    // just before B's ("Error: unsupported").
    faultReplyTo(radio, transport.faults, 'RUN_CLI_COMMAND', { delayMs: 3_000 });
    const a = session.runCompanionCli('get tz.offset', { timeoutMs: 1_000 }).catch((e: unknown) => e);
    await settle(1_500);
    expect(await a).toBeInstanceOf(Errors.ProtocolTimeoutError);

    const b = await untilSettled(session.getCompanionAdcMultiplier()).catch((e: unknown) => e);
    expect(b).toMatchObject({ name: 'CompanionCliError', reply: 'Error: unsupported' });
  });

  test("a caller's own XX| prefix comes back on the reply; a prefixed reboot is refused", async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(untilSettled(session.runCompanionCli('AB|get name'))).resolves.toBe('AB|> Base');
    await expect(session.runCompanionCli('AB|reboot')).rejects.toThrow(/never answers/);
    expect(radio.frameLog.ofType('RUN_CLI_COMMAND', 'in')).toHaveLength(1);
  });

  test('tz.offset: a non-quarter fraction is stored and read back at print precision', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await untilSettled(session.setCompanionTzOffset(5.125));
    await expect(untilSettled(session.getCompanionTzOffset())).resolves.toBe(5.1);
  });

  test('ble.name: default, set, reset', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(untilSettled(session.getCompanionBleName())).resolves.toBe('MeshCore-Base');
    await expect(untilSettled(session.setCompanionBleName('Field Unit'))).resolves.toEqual({
      name: 'Field Unit',
      rebootRequired: true,
    });
    await expect(untilSettled(session.getCompanionBleName())).resolves.toBe('Field Unit');
    await expect(untilSettled(session.setCompanionBleName(null))).resolves.toEqual({
      name: 'MeshCore-Base',
      rebootRequired: true,
    });
    await expect(untilSettled(session.getCompanionBleName())).resolves.toBe('MeshCore-Base');
  });

  test('adc.multiplier, buzzer and gps surface the firmware error replies', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const adc = await untilSettled(session.getCompanionAdcMultiplier()).catch((e: unknown) => e);
    expect(adc).toBeInstanceOf(Errors.CompanionCliError);
    expect(adc).toMatchObject({ reply: 'Error: unsupported', unknownCommand: false });
    await expect(untilSettled(session.setCompanionAdcMultiplier(1.5))).rejects.toMatchObject({
      reply: 'Error: unsupported',
    });
    // The mock board has no buzzer: the key is not built.
    await expect(untilSettled(session.getCompanionBuzzer())).rejects.toMatchObject({ unknownCommand: true });
    // No location provider.
    await expect(untilSettled(session.getCompanionGpsStatus())).rejects.toMatchObject({
      reply: 'Error, gps provider not found',
    });
    await expect(untilSettled(session.setCompanionGpsEnabled(true))).rejects.toMatchObject({
      reply: 'Error, gps toggle not found',
    });
    await expect(untilSettled(session.getCompanionGpsPeriod())).resolves.toBe(0);
    await expect(untilSettled(session.getCompanionGpsFix())).rejects.toBeInstanceOf(Errors.CompanionCliError);
  });
});

describe('companion CLI, fw-1.18', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.18', radio: { name: 'Base' } } });

  test('tz.offset: whole hours work, a fraction is truncated and rejected', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await untilSettled(session.setCompanionTzOffset(-5));
    await expect(untilSettled(session.getCompanionTzOffset())).resolves.toBe(-5);

    const err = await untilSettled(session.setCompanionTzOffset(5.5)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.CompanionCliError);
    expect((err as Error).message).toMatch(/stored 5.*whole hours only/);
    await expect(untilSettled(session.runCompanionCli('get tz.offset'))).resolves.toBe('> 5');
  });

  test('1.19-only keys answer Unknown command', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const calls: (() => Promise<unknown>)[] = [
      () => session.getCompanionBleName(),
      () => session.setCompanionBleName('X'),
      () => session.getCompanionAdcMultiplier(),
      () => session.getCompanionGpsStatus(),
      () => session.getCompanionGpsPeriod(),
    ];
    for (const call of calls) {
      await expect(untilSettled(call())).rejects.toMatchObject({ unknownCommand: true });
    }
  });
});

describe('companion CLI, fw-1.17', () => {
  test.override({ mockRadioOptions: { profile: 'fw-1.17' } });

  test('is refused before writing: no CMD_RUN_CLI_COMMAND before ver code 14', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const err = await session.runCompanionCli('ver').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect(err).toMatchObject({ errorCode: Protocol.ERR_CODE.UNSUPPORTED_CMD });
    expect(radio).not.toHaveReceivedCommand('RUN_CLI_COMMAND');
  });
});
