import { toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { Errors, Protocol } from '../../../src/index.js';
import { faultReplyTo } from './support/faults';
import { advanceUntil, connect, settle, test } from './support/mockRadio';
import { ReconnectableTransport } from './support/reconnectable';

// RESP_OK / RESP_ERR carry no request id, so the session pairs them with
// commands in write order. Here the mock radio produces the late or lost
// reply that #46, #48 and #52 describe, and every later command must still
// get its own answer (#68's ack tombstones).
//
// The mock's faults are connection-wide, so `faultReplyTo` aims one at the
// reply to one command. A delayed reply also holds back every frame after it
// (the link keeps order), which is what a slow serial or BLE link does too.

/** Past the session's 5 s request timeout. */
const LATE_MS = 7_000;
/** The session's request timeout, and how long a tombstone lives after it. */
const REQUEST_TIMEOUT_MS = 5_000;
const TOMBSTONE_MS = 5_000;
/** Before the radio's clock: firmware refuses to move its clock backwards
 *  (CMD_SET_DEVICE_TIME → RESP_ERR ILLEGAL_ARG). */
const PAST_SECS = 1_700_000_000;
const { ILLEGAL_ARG } = Protocol.ERR_CODE;

interface Tracked<T> {
  settled: boolean;
  value?: T;
  error?: unknown;
}

/** Follow a promise without awaiting it, so fake time can move meanwhile. */
function track<T>(p: Promise<T>): Tracked<T> {
  const s: Tracked<T> = { settled: false };
  p.then(
    (value) => {
      s.settled = true;
      s.value = value;
    },
    (error: unknown) => {
      s.settled = true;
      s.error = error;
    },
  );
  return s;
}

/** The radio's refusal of a clock set: a ProtocolError carrying ILLEGAL_ARG. */
const refusedClockSet = expect.objectContaining({ name: 'ProtocolError', errorCode: ILLEGAL_ARG });

describe('a late RESP_OK / RESP_ERR (faults.delay)', () => {
  test("a timed-out channel send's late RESP_OK does not settle the next command (#48)", async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const pub = session.state.getChannels()[0].key;

    faultReplyTo(radio, transport.faults, 'SEND_CHANNEL_TXT_MSG', { delayMs: LATE_MS });
    const a = track(session.sendChannelText(pub, 'a'));
    await settle(REQUEST_TIMEOUT_MS);
    expect(a.value).toMatchObject({ ok: false, timedOut: true });

    // The radio refuses B, but A's late RESP_OK reaches the session first.
    const b = track(session.setDeviceTime(PAST_SECS));
    await settle(LATE_MS - REQUEST_TIMEOUT_MS);
    expect(b.error).toEqual(refusedClockSet);

    // The FIFO is back in step.
    const c = track(session.sendChannelText(pub, 'c'));
    await settle(100);
    expect(c.value).toMatchObject({ ok: true });

    expect(radio).toHaveReceivedCommand('SEND_CHANNEL_TXT_MSG', { text: 'a' });
    expect(radio).toHaveReceivedCommand('SET_DEVICE_TIME', { epochSecs: PAST_SECS });
    expect(radio).toHaveReceivedCommand('SEND_CHANNEL_TXT_MSG', { text: 'c' });
  });

  test("a timed-out command's late RESP_ERR does not fail the next command (#52)", async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const pub = session.state.getChannels()[0].key;

    faultReplyTo(radio, transport.faults, 'SET_DEVICE_TIME', { delayMs: LATE_MS });
    const a = track(session.setDeviceTime(PAST_SECS));
    await settle(REQUEST_TIMEOUT_MS);
    // A timeout surfaces as a ProtocolError with no error code (session.ts `request`).
    expect(a.error).toBeInstanceOf(Errors.ProtocolError);
    expect(a.error).toMatchObject({ errorCode: undefined });

    // A's late RESP_ERR arrives first, then B's own RESP_OK.
    const b = track(session.sendChannelText(pub, 'b'));
    await settle(LATE_MS - REQUEST_TIMEOUT_MS);
    expect(b.value).toMatchObject({ ok: true });

    const c = track(session.setDeviceTime(PAST_SECS));
    await settle(100);
    expect(c.error).toEqual(refusedClockSet);
  });

  test("a timed-out typed request's late RESP_ERR does not fail the next command", async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const pub = session.state.getChannels()[0].key;
    // Not a contact, so the radio answers CMD_EXPORT_CONTACT with RESP_ERR NOT_FOUND.
    const stranger = toHex(new Uint8Array(32).fill(0xab));

    faultReplyTo(radio, transport.faults, 'EXPORT_CONTACT', { delayMs: LATE_MS });
    const a = track(session.exportContact(stranger));
    await settle(REQUEST_TIMEOUT_MS);
    expect(a.error).toBeInstanceOf(Errors.ProtocolTimeoutError);

    const b = track(session.sendChannelText(pub, 'b'));
    await settle(LATE_MS - REQUEST_TIMEOUT_MS);
    expect(b.value).toMatchObject({ ok: true });
    // The radio did refuse the export (no matcher covers responses, so read the log).
    expect(radio.frameLog.ofType('ERR', 'out').map((e) => e.frame)).toContainEqual(
      expect.objectContaining({ errCode: Protocol.ERR_CODE.NOT_FOUND }),
    );
  });

  test("a timed-out typed request's late typed reply clears its tombstone", async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    faultReplyTo(radio, transport.faults, 'GET_DEVICE_TIME', { delayMs: LATE_MS });
    const a = track(session.getDeviceTime());
    await settle(REQUEST_TIMEOUT_MS);
    expect(a.error).toBeInstanceOf(Errors.ProtocolTimeoutError);

    // A's late CURR_TIME clears A's tombstone, so B's RESP_ERR right behind it
    // reaches B instead of being dropped (B would then time out with no code).
    const b = track(session.setDeviceTime(PAST_SECS));
    await settle(LATE_MS - REQUEST_TIMEOUT_MS);
    expect(b.error).toEqual(refusedClockSet);
  });

  describe('the handshake clock sync', () => {
    // An hour behind the host: the handshake sets the radio clock.
    test.override({ mockRadioOptions: { radio: { rtc: { offset: '-1h' } } } });

    test("a late RESP_OK to the handshake's SET_DEVICE_TIME does not settle the user's next command (#46)", async ({
      radio,
      transport,
    }) => {
      faultReplyTo(radio, transport.faults, 'SET_DEVICE_TIME', { delayMs: LATE_MS });
      const { session, logs } = await connect({ radio, transport }, { until: 'done' });
      await advanceUntil(() => radio.frameLog.ofType('SET_DEVICE_TIME', 'in').length > 0, {
        what: 'the handshake to set the radio clock',
      });
      // The handshake's SET_DEVICE_TIME times out; the handshake logs it and goes on.
      await settle(REQUEST_TIMEOUT_MS);
      expect(logs.map((l) => l.message)).toContain('radio clock sync not applied: radio returned an error');

      // The user's own clock set, which the radio refuses, is answered right
      // behind the handshake's late RESP_OK.
      const b = track(session.setDeviceTime(PAST_SECS));
      await advanceUntil(() => b.settled, { what: "the user's setDeviceTime to settle" });
      expect(b.error).toEqual(refusedClockSet);
    });
  });
});

describe('a lost RESP_OK (faults.dropNext)', () => {
  test('costs one more timeout, not a chain', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const pub = session.state.getChannels()[0].key;

    faultReplyTo(radio, transport.faults, 'SEND_CHANNEL_TXT_MSG', { drop: true });
    const a = track(session.sendChannelText(pub, 'a'));
    await settle(REQUEST_TIMEOUT_MS);
    expect(a.value).toMatchObject({ ok: false, timedOut: true });

    // A's tombstone can't tell a lost reply from a late one, so it takes B's
    // RESP_OK and B times out too...
    const b = track(session.sendChannelText(pub, 'b'));
    await settle(REQUEST_TIMEOUT_MS);
    expect(b.value).toMatchObject({ ok: false, timedOut: true });

    // ...but B leaves no tombstone of its own, so C gets its own answer.
    const c = track(session.sendChannelText(pub, 'c'));
    await settle(100);
    expect(c.value).toMatchObject({ ok: true });

    // The radio took and answered all three.
    expect(radio.frameLog.ofType('SEND_CHANNEL_TXT_MSG', 'in')).toHaveLength(3);
  });

  test('later commands get their own replies once the tombstone expires', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const pub = session.state.getChannels()[0].key;

    faultReplyTo(radio, transport.faults, 'SEND_CHANNEL_TXT_MSG', { drop: true });
    const a = track(session.sendChannelText(pub, 'a'));
    await settle(REQUEST_TIMEOUT_MS);
    expect(a.value).toMatchObject({ ok: false, timedOut: true });
    await settle(TOMBSTONE_MS);

    const b = track(session.setDeviceTime(PAST_SECS));
    await settle(100);
    expect(b.error).toEqual(refusedClockSet);
    const c = track(session.sendChannelText(pub, 'c'));
    await settle(100);
    expect(c.value).toMatchObject({ ok: true });
  });
});

describe('a command the radio never saw (faults.dropNextIn)', () => {
  test('times out, costs the next command one timeout, and the one after that is answered', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const pub = session.state.getChannels()[0].key;

    transport.faults.dropNextIn = 1;
    const a = track(session.sendChannelText(pub, 'a'));
    await settle(REQUEST_TIMEOUT_MS);
    expect(a.value).toMatchObject({ ok: false, timedOut: true });
    expect(radio).not.toHaveReceivedCommand('SEND_CHANNEL_TXT_MSG', { text: 'a' });

    // To the session a command that never arrived looks like a lost reply.
    const b = track(session.sendChannelText(pub, 'b'));
    await settle(REQUEST_TIMEOUT_MS);
    expect(b.value).toMatchObject({ ok: false, timedOut: true });
    expect(radio).toHaveReceivedCommand('SEND_CHANNEL_TXT_MSG', { text: 'b' });

    const c = track(session.setDeviceTime(PAST_SECS));
    await settle(100);
    expect(c.error).toEqual(refusedClockSet);
  });
});

describe('disconnect with a tombstone outstanding', () => {
  test('the tombstone does not outlive the link: the first command after a reconnect gets its own reply', async ({
    radio,
  }) => {
    const link = new ReconnectableTransport(radio);
    const { session, events } = await connect({ radio, transport: link });
    const pub = session.state.getChannels()[0].key;

    faultReplyTo(radio, link.current.faults, 'SEND_CHANNEL_TXT_MSG', { delayMs: LATE_MS });
    const a = track(session.sendChannelText(pub, 'a'));
    await settle(REQUEST_TIMEOUT_MS);
    expect(a.value).toMatchObject({ ok: false, timedOut: true });

    // The radio drops the link with A's reply still owed; A's reply is lost
    // with it. Reconnect at once, well inside the tombstone's 5 s.
    link.disconnect();
    expect(events.of('transportState').at(-1)).toEqual(['idle']);
    const linkedAt = Date.now();
    link.reconnect();
    await advanceUntil(() => session.getSyncProgress().phase === 'done', { what: 'the re-sync' });
    expect(Date.now() - linkedAt).toBeLessThan(TOMBSTONE_MS);

    // The radio refuses B. A surviving tombstone would drop that RESP_ERR.
    const b = track(session.setDeviceTime(PAST_SECS));
    await settle(100);
    expect(b.error).toEqual(refusedClockSet);
  });
});

describe('a handshake whose first replies are lost', () => {
  // Phase 0 noted that with the first three replies dropped the session
  // ignored the END_OF_CONTACTS that did arrive and sat out its 10 s contacts
  // watchdog. That does not reproduce (here or on the pre-#68 session): the
  // lost CONTACTS_START costs its 3 s wait, END_OF_CONTACTS still completes the
  // contact sync, and the handshake is done well inside 10 s.
  test('DEVICE_INFO, SELF_INFO and CONTACTS_START lost: END_OF_CONTACTS still ends the contact sync', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);

    transport.faults.dropNext = 3;
    const startedAt = Date.now();
    const { session, events } = await connect({ radio, transport }, { until: 'done' });
    expect(Date.now() - startedAt).toBeLessThan(10_000);

    expect(session.getSyncProgress()).toMatchObject({ phase: 'done', contacts: { done: 1, total: 1 } });
    expect(events.of('contactsSynced')).toEqual([[expect.objectContaining({ count: 1 })]]);
    expect(session.state.getContacts().map((c) => c.name)).toEqual(['Alice']);

    // The session does not ask again for the two replies it lost: the radio's
    // identity and device info stay unknown until the app asks.
    expect(session.state.getDeviceIdentity()).toMatchObject({ name: '', publicKeyHex: '' });
    expect(session.state.getDeviceInfo()).toMatchObject({ firmwareVerCode: 0, firmwareVersion: '' });
    const self = track(session.getSelfInfo());
    await settle(100);
    expect(self.value).toMatchObject({ name: 'Base' });
    expect(session.state.getDeviceIdentity()).toMatchObject({ name: 'Base' });
    const info = track(session.requestDeviceInfo());
    await settle(100);
    expect(info.settled).toBe(true);
    expect(session.state.getDeviceInfo()).toMatchObject({ firmwareVerCode: world.profile.fwVerCode });
  });
});
