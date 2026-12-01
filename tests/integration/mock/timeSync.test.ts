import { ERR_CODE, type MockRadio } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { Errors } from '../../../src/index.js';
import { advanceUntil, connect, test } from './support/mockRadio';

// The connect handshake's radio clock sync: GET_DEVICE_TIME, then
// SET_DEVICE_TIME only when the radio is behind the host. Firmware refuses a
// SET_DEVICE_TIME earlier than its own clock with ERR_CODE_ILLEGAL_ARG
// (companion_radio/MyMesh.cpp, CMD_SET_DEVICE_TIME: `if (secs >= curr)` else
// `writeErrFrame(ERR_CODE_ILLEGAL_ARG)`), which is what issue #53 tripped on.
// The unit-level version is tests/session/handshakeTimeSync.test.ts.

const DAY = 86_400;

/** Host clock (unix seconds) when the radio logged its first `type` frame. */
function secsAtFirst(radio: MockRadio, type: string, dir: 'in' | 'out' = 'in'): number {
  const f = radio.frameLog.ofType(type, dir)[0];
  if (!f) throw new Error(`no ${type} frame`);
  return Math.floor(f.at / 1000);
}

describe('radio clock behind the host', () => {
  test.override({ mockRadioOptions: { radio: { rtc: { offset: '-90s' } } } });

  test('the handshake sets it to host time before draining', async ({ radio, transport }) => {
    const { logs } = await connect({ radio, transport });

    expect(radio).toHaveReceivedCommand('GET_DEVICE_TIME');
    expect(radio).toHaveReceivedCommand('SET_DEVICE_TIME', { epochSecs: secsAtFirst(radio, 'SET_DEVICE_TIME') });
    expect(radio.rtc.now()).toBe(Math.floor(Date.now() / 1000));
    // The drain is the step after the clock sync.
    const set = radio.frameLog.ofType('SET_DEVICE_TIME', 'in')[0];
    const drain = radio.frameLog.ofType('SYNC_NEXT_MESSAGE', 'in')[0];
    expect(drain.seq).toBeGreaterThan(set.seq);
    expect(logs).toContainEqual({ level: 'info', message: 'radio clock set to host time (was behind by 90s)' });
  });
});

describe('radio clock at a stale boot time', () => {
  // A board without an RTC battery boots at its build date.
  test.override({ mockRadioOptions: { radio: { rtc: { epoch: Date.UTC(2024, 4, 1) / 1000 } } } });

  test('is pushed forward however far behind it is', async ({ radio, transport }) => {
    await connect({ radio, transport });
    expect(radio).toHaveReceivedCommand('SET_DEVICE_TIME', { epochSecs: secsAtFirst(radio, 'SET_DEVICE_TIME') });
    expect(radio.rtc.now()).toBe(Math.floor(Date.now() / 1000));
  });
});

describe('radio clock a real time but more than a day behind', () => {
  test.override({ mockRadioOptions: { radio: { rtc: { offset: `-${2 * DAY}s` } } } });

  test('is left alone with a warning: one of the two clocks is wrong', async ({ radio, transport }) => {
    const { logs } = await connect({ radio, transport });
    expect(radio).toHaveReceivedCommand('GET_DEVICE_TIME');
    expect(radio).not.toHaveReceivedCommand('SET_DEVICE_TIME');
    const host = secsAtFirst(radio, 'CURR_TIME', 'out');
    expect(logs.filter((l) => l.level === 'warn').map((l) => l.message)).toEqual([
      `radio clock not synced: host clock ${host} looks wrong (radio reads ${host - 2 * DAY})`,
    ]);
  });
});

describe('radio clock ahead of the host (#53)', () => {
  test.override({ mockRadioOptions: { radio: { rtc: { offset: '1h' } } } });

  test('the handshake reads it and sends no SET_DEVICE_TIME', async ({ radio, transport }) => {
    const { session, logs } = await connect({ radio, transport });
    expect(radio).toHaveReceivedCommand('GET_DEVICE_TIME');
    expect(radio).not.toHaveReceivedCommand('SET_DEVICE_TIME');
    expect(session.getSyncProgress().phase).toBe('done');
    expect(radio).toHaveReceivedCommand('SYNC_NEXT_MESSAGE');
    expect(logs.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([]);
  });

  test('getDeviceTime() reads the radio clock; syncDeviceTime() is refused ILLEGAL_ARG', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const radioSecs = radio.rtc.now();

    const read = session.getDeviceTime();
    await advanceUntil(() => radio.frameLog.ofType('CURR_TIME', 'out').length >= 2, { what: 'CURR_TIME' });
    expect(await read).toBe(radioSecs);

    const before = radio.frameLog.lastSeq;
    const sync = session.syncDeviceTime().then(
      () => null,
      (err: unknown) => err,
    );
    await advanceUntil(() => radio.frames.some((f) => f.seq > before && f.dir === 'out' && f.type === 'ERR'), {
      what: 'the radio to answer SET_DEVICE_TIME',
    });
    const err = await sync;
    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect((err as InstanceType<typeof Errors.ProtocolError>).errorCode).toBe(ERR_CODE.ILLEGAL_ARG);
    expect(radio).toHaveReceivedCommand('SET_DEVICE_TIME', { epochSecs: Math.floor(Date.now() / 1000) });
    // Firmware never moves its clock backwards.
    expect(radio.rtc.now()).toBeGreaterThanOrEqual(radioSecs);
    expect(radio.rtc.now()).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });
});

describe('radio refuses the push the handshake makes', () => {
  // The radio read behind, but its clock passed ours before SET_DEVICE_TIME
  // landed: firmware answers ILLEGAL_ARG.
  test.override({ mockRadioOptions: { radio: { rtc: { offset: '-90s' } } } });

  test('the handshake logs it and still drains', async ({ radio, transport }) => {
    radio.handlers = {
      ...radio.handlers,
      SET_DEVICE_TIME: (_cmd, ctx) => ctx.err(ERR_CODE.ILLEGAL_ARG),
    };
    const { session, logs } = await connect({ radio, transport });
    expect(radio).toHaveReceivedCommand('SET_DEVICE_TIME');
    expect(radio).toHaveReceivedCommand('SYNC_NEXT_MESSAGE');
    expect(session.getSyncProgress().phase).toBe('done');
    expect(logs).toContainEqual({ level: 'debug', message: 'radio clock sync not applied: radio returned error 0x06' });
    expect(logs.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([]);
  });
});

describe('radio that does not answer GET_DEVICE_TIME', () => {
  test.override({ mockRadioOptions: { radio: { rtc: { offset: '-90s' } } } });

  test('the handshake pushes host time after the read times out', async ({ radio, transport }) => {
    radio.handlers = { ...radio.handlers, GET_DEVICE_TIME: () => {} };
    const { logs } = await connect({ radio, transport });
    const get = radio.frameLog.ofType('GET_DEVICE_TIME', 'in')[0];
    const set = radio.frameLog.ofType('SET_DEVICE_TIME', 'in')[0];
    expect(set.at - get.at).toBeGreaterThanOrEqual(5_000);
    expect(set.frame).toMatchObject({ epochSecs: Math.floor(set.at / 1000) });
    expect(radio.rtc.now()).toBe(Math.floor(Date.now() / 1000));
    expect(logs.some((l) => l.message === 'radio clock set to host time (was behind by unknown)')).toBe(true);
  });
});

describe('syncTimeOnConnect: false', () => {
  test.override({ mockRadioOptions: { radio: { rtc: { offset: '-90s' } } } });

  test('leaves the radio clock alone; setDeviceTime() sets it on request', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport }, { syncTimeOnConnect: false });
    expect(radio).not.toHaveReceivedCommand('GET_DEVICE_TIME');
    expect(radio).not.toHaveReceivedCommand('SET_DEVICE_TIME');
    expect(radio.rtc.now()).toBe(Math.floor(Date.now() / 1000) - 90);

    const target = Math.floor(Date.now() / 1000) + 10;
    const set = session.setDeviceTime(target);
    await advanceUntil(() => radio.frameLog.ofType('OK', 'out').length > 0, { what: 'RESP_OK' });
    await set;
    expect(radio.rtc.now()).toBe(target);
  });
});
