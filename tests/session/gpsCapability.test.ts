import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deliver, makeSession } from '../support/harness.js';

const RESP_CUSTOM_VARS = 0x15;
const gpsOn = (): Buffer => Buffer.concat([Buffer.from([RESP_CUSTOM_VARS]), Buffer.from('gps:1', 'utf8')]);

/** Answer the handshake's GET_CUSTOM_VARS probe with no settings. Left
 *  unanswered, the probe holds custom-vars reads off (see requestCustomVars). */
async function answerProbe(transport: ReturnType<typeof makeSession>['transport']): Promise<void> {
  for (let i = 0; i < 300 && !transport.sent.some((f) => f[0] === 0x28); i++) {
    await vi.advanceTimersByTimeAsync(50);
  }
  expect(transport.sent.some((f) => f[0] === 0x28)).toBe(true);
  deliver(transport, Buffer.from([RESP_CUSTOM_VARS]));
}

// A RESP_CUSTOM_VARS that resolves a waiter just before the link drops must
// not put back the `gps` capability the teardown cleared.
describe('a custom-vars reply racing a disconnect', () => {
  afterEach(() => vi.useRealTimers());

  it('requestCustomVars resolves the map but leaves gps undefined', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    transport.setState('connected');
    await vi.advanceTimersByTimeAsync(0);
    const vars = session.requestCustomVars();
    await vi.advanceTimersByTimeAsync(0);

    deliver(transport, gpsOn());
    transport.setState('idle'); // same turn: the awaiting code hasn't resumed yet

    await expect(vars).resolves.toEqual({ gps: '1' });
    expect(session.state.getDeviceCapabilities().gps).toBeUndefined();
    expect(session.state.getGpsConfig().enabled).toBe(false);
  });

  it('a settings poll applies nothing', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession({ syncTimeOnConnect: false });
    transport.setState('connected');
    await answerProbe(transport);
    // Let the handshake give up on its other unanswered steps.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.getSyncProgress().phase).toBe('done');
    session.watchRadioSettings({ intervalMs: 10_000 });
    const before = transport.sent.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transport.sent.slice(before).map((f) => f[0])).toContain(0x28);

    deliver(transport, gpsOn());
    transport.setState('idle');
    await vi.advanceTimersByTimeAsync(0);

    expect(session.state.getDeviceCapabilities().gps).toBeUndefined();
  });
});

const RESP_OK = 0x00;
const RESP_ERR = 0x01;
const CMD_GET_CUSTOM_VARS = 0x28;
const CMD_GET_CONTACTS = 0x04;
const gpsOff = (): Buffer => Buffer.concat([Buffer.from([RESP_CUSTOM_VARS]), Buffer.from('gps:0', 'utf8')]);

const CMD_GET_AUTO_ADD_CONFIG = 0x3b;
const CMD_SET_CUSTOM_VAR = 0x29;
const CMD_GET_BATT_AND_STORAGE = 0x14;
const RESP_BATT_AND_STORAGE = 0x0c;
const RESP_CONTACTS_START = 0x02;
/** RESP_CONTACTS_START announcing an empty contact table. */
const contactsStart = (): Buffer => Buffer.from([RESP_CONTACTS_START, 0, 0, 0, 0]);

async function untilSent(transport: ReturnType<typeof makeSession>['transport'], code: number): Promise<void> {
  for (let i = 0; i < 100 && !transport.sent.some((f) => f[0] === code); i++) {
    await vi.advanceTimersByTimeAsync(10);
  }
  expect(transport.sent.some((f) => f[0] === code)).toBe(true);
}
const RESP_AUTOADD_CONFIG = 0x19;

/** Connect and advance fake time until the handshake has written its
 *  GET_CUSTOM_VARS probe. The auto-add read before it is answered, so no
 *  timed-out slot sits ahead of the probe in the ack FIFO. */
async function untilProbeSent(): Promise<ReturnType<typeof makeSession>> {
  vi.useFakeTimers();
  const harness = makeSession({ syncTimeOnConnect: false });
  const { transport } = harness;
  transport.setState('connected');
  let answeredAutoAdd = false;
  for (let i = 0; i < 100 && !transport.sent.some((f) => f[0] === CMD_GET_CUSTOM_VARS); i++) {
    if (!answeredAutoAdd && transport.sent.some((f) => f[0] === CMD_GET_AUTO_ADD_CONFIG)) {
      answeredAutoAdd = true;
      deliver(transport, Buffer.from([RESP_AUTOADD_CONFIG, 0x00]));
    }
    await vi.advanceTimersByTimeAsync(50);
  }
  expect(answeredAutoAdd).toBe(true);
  expect(harness.transport.sent.filter((f) => f[0] === CMD_GET_CUSTOM_VARS)).toHaveLength(1);
  return harness;
}

describe('the handshake GPS probe', () => {
  afterEach(() => vi.useRealTimers());

  it("a requestCustomVars() written after the probe gets its own reply, not the probe's", async () => {
    const { session, transport } = await untilProbeSent();
    const vars = session.requestCustomVars();
    await vi.advanceTimersByTimeAsync(0);

    deliver(transport, gpsOff()); // the probe's reply
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.sent.filter((f) => f[0] === CMD_GET_CUSTOM_VARS)).toHaveLength(2);
    deliver(transport, gpsOn()); // the caller's

    await expect(vars).resolves.toEqual({ gps: '1' });
  });

  it('a requestCustomVars() waits to write until the probe has its answer', async () => {
    const { session, transport } = await untilProbeSent();
    const vars = session.requestCustomVars();
    await vi.advanceTimersByTimeAsync(0);
    // Written now, its reply would be the probe's if the probe's were lost.
    expect(transport.sent.filter((f) => f[0] === CMD_GET_CUSTOM_VARS)).toHaveLength(1);

    // The probe's reply is lost; RESP_CONTACTS_START shows it.
    await untilSent(transport, CMD_GET_CONTACTS);
    deliver(transport, contactsStart());
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.sent.filter((f) => f[0] === CMD_GET_CUSTOM_VARS)).toHaveLength(2);
    deliver(transport, gpsOn());

    await expect(vars).resolves.toEqual({ gps: '1' });
    expect(session.state.getDeviceCapabilities().gps).toBe(true);
  });

  it('frees a lost probe slot in the same read as RESP_CONTACTS_START', async () => {
    const { session, transport } = await untilProbeSent();
    await untilSent(transport, CMD_GET_CONTACTS);
    let result: boolean | undefined;
    void session.setCustomVar('gps', '1').then((ok) => {
      result = ok;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.sent.some((f) => f[0] === CMD_SET_CUSTOM_VAR)).toBe(true);

    // One transport read carrying both: the handshake hasn't resumed between.
    deliver(transport, contactsStart());
    deliver(transport, Buffer.from([RESP_ERR, 0x06]));
    await vi.advanceTimersByTimeAsync(0);

    expect(result).toBe(false);
  });

  it('a requestCustomVars() queued past the probe timeout still gets its own reply, not the late probe reply', async () => {
    const { session, transport } = await untilProbeSent();
    const vars = session.requestCustomVars();
    await vi.advanceTimersByTimeAsync(6_000); // past a request's 5 s timeout
    expect(transport.sent.filter((f) => f[0] === CMD_GET_CUSTOM_VARS)).toHaveLength(1);

    deliver(transport, gpsOff()); // the probe's reply, late
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.sent.filter((f) => f[0] === CMD_GET_CUSTOM_VARS)).toHaveLength(2);
    deliver(transport, gpsOn()); // the caller's

    await expect(vars).resolves.toEqual({ gps: '1' });
  });

  it("a path discovery's late RESP_SENT passed on to a later discovery does not free the probe's slot (#156)", async () => {
    vi.useFakeTimers();
    const harness = makeSession({ syncTimeOnConnect: false });
    const { session, transport } = harness;
    const PK = 'ab'.repeat(32);
    session.state.upsertContact({ key: `c:${PK}`, publicKeyHex: PK, name: 'Hilltop', kind: 'repeater' });
    transport.setState('connected');
    // Written before the probe: its tombstone passes its late RESP_SENT on.
    const early = session.sendPathDiscoveryReq(`c:${PK}`);
    early.catch(() => {});
    let answeredAutoAdd = false;
    for (let i = 0; i < 100 && !transport.sent.some((f) => f[0] === CMD_GET_CUSTOM_VARS); i++) {
      if (!answeredAutoAdd && transport.sent.some((f) => f[0] === CMD_GET_AUTO_ADD_CONFIG)) {
        answeredAutoAdd = true;
        deliver(transport, Buffer.from([RESP_AUTOADD_CONFIG, 0x00]));
      }
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(early).rejects.toMatchObject({ name: 'ProtocolTimeoutError' });

    // Written after the probe. The early discovery's late RESP_SENT clears its
    // tombstone and goes on to this one, but the radio answered the early
    // one: it says nothing about the probe, whose reply may still come.
    const later = session.sendPathDiscoveryReq(`c:${PK}`);
    later.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, Buffer.from([0x06, 0, 1, 2, 3, 4, 0, 0, 0, 0]));
    await vi.advanceTimersByTimeAsync(0);

    // So the probe still holds its slots, and a read waits for its answer.
    const vars = session.requestCustomVars();
    vars.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.sent.filter((f) => f[0] === CMD_GET_CUSTOM_VARS)).toHaveLength(1);
    deliver(transport, gpsOff()); // the probe's reply
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.sent.filter((f) => f[0] === CMD_GET_CUSTOM_VARS)).toHaveLength(2);
    deliver(transport, gpsOn());
    await expect(vars).resolves.toEqual({ gps: '1' });
  });

  it("counts the probe's reply as orphaned when a later answer frees its slot while another reply is orphaned (#156)", async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession({ syncTimeOnConnect: false });
    const order = () => (session as unknown as { rt: { replyOrder: { orphanedReplies: number } } }).rt.replyOrder;
    transport.setState('connected');
    // The auto-add read goes unanswered: its tombstone expires before the
    // probe, written after it, is given up on.
    await untilSent(transport, CMD_GET_CUSTOM_VARS);
    for (let i = 0; i < 400 && order().orphanedReplies === 0; i++) await vi.advanceTimersByTimeAsync(25);
    expect(order().orphanedReplies).toBe(1);
    expect((session as unknown as { gpsProbe: { gaveUp: boolean } | null }).gpsProbe?.gaveUp).toBe(false);

    // Not GPS keys: GPS writes queue one at a time, and these must both be
    // waiting for the two answers delivered in one read.
    const set = session.setCustomVar('x', '1');
    const again = session.setCustomVar('y', '0');
    await vi.advanceTimersByTimeAsync(0);
    // It may be the auto-add read's orphaned reply, not the setter's: the
    // probe's reply may still come, so freeing its slot orphans it too. Once,
    // though a second answer comes in the same read.
    deliver(transport, Buffer.from([RESP_OK]));
    deliver(transport, Buffer.from([RESP_OK]));
    await expect(set).resolves.toBe(true);
    await expect(again).resolves.toBe(true);
    expect(order().orphanedReplies).toBe(2);
  });

  it('a requestCustomVars() queued behind a probe that is given up on rejects without writing', async () => {
    const { session, transport } = await untilProbeSent();
    const vars = session.requestCustomVars();
    vars.catch(() => {});
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(vars).rejects.toMatchObject({ name: 'ProtocolTimeoutError' });
    expect(transport.sent.filter((f) => f[0] === CMD_GET_CUSTOM_VARS)).toHaveLength(1);
  });

  it('after the probe is given up on, a retry is held off until the late probe reply arrives', async () => {
    const { session, transport } = await untilProbeSent();
    const first = session.requestCustomVars();
    first.catch(() => {});
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(first).rejects.toMatchObject({ name: 'ProtocolTimeoutError' });

    // An immediate retry would take the probe's late reply as its own.
    await expect(session.requestCustomVars()).rejects.toMatchObject({ name: 'ProtocolTimeoutError' });
    expect(transport.sent.filter((f) => f[0] === CMD_GET_CUSTOM_VARS)).toHaveLength(1);

    deliver(transport, gpsOff()); // the probe's reply, very late
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.getDeviceCapabilities().gps).toBe(true);
    expect(session.state.getGpsConfig().enabled).toBe(false);

    const retry = session.requestCustomVars();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.sent.filter((f) => f[0] === CMD_GET_CUSTOM_VARS)).toHaveLength(2);
    deliver(transport, gpsOn());
    await expect(retry).resolves.toEqual({ gps: '1' });
  });

  it("after the probe is given up on, a later command's RESP_OK ends the hold on reads", async () => {
    const { session, transport } = await untilProbeSent();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(session.requestCustomVars()).rejects.toMatchObject({ name: 'ProtocolTimeoutError' });

    const set = session.setCustomVar('gps', '1');
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, Buffer.from([RESP_OK]));
    await expect(set).resolves.toBe(true);

    const vars = session.requestCustomVars();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.sent.filter((f) => f[0] === CMD_GET_CUSTOM_VARS)).toHaveLength(2);
    deliver(transport, gpsOn());
    await expect(vars).resolves.toEqual({ gps: '1' });
  });

  it('after the probe is given up on, the settings poll ends the hold without taking the late reply', async () => {
    const { session, transport } = await untilProbeSent();
    await vi.advanceTimersByTimeAsync(30_000); // the handshake gives up on its unanswered steps
    expect(session.getSyncProgress().phase).toBe('done');
    await expect(session.requestCustomVars()).rejects.toMatchObject({ name: 'ProtocolTimeoutError' });

    session.watchRadioSettings({ intervalMs: 10_000 });
    const before = transport.sent.length;
    await vi.advanceTimersByTimeAsync(10_000);
    // Not a custom-vars read, which could take the probe's late reply.
    const polled = transport.sent.slice(before).map((f) => f[0]);
    expect(polled).toContain(CMD_GET_BATT_AND_STORAGE);
    expect(polled).not.toContain(CMD_GET_CUSTOM_VARS);

    deliver(transport, Buffer.from([RESP_BATT_AND_STORAGE, 0x10, 0x0e, 0, 0, 0, 0, 0, 0, 0, 0]));
    await vi.advanceTimersByTimeAsync(0);
    const vars = session.requestCustomVars();
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, gpsOn());
    await expect(vars).resolves.toEqual({ gps: '1' });

    // With the hold gone, the poll reads the settings again.
    const next = transport.sent.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transport.sent.slice(next).map((f) => f[0])).toContain(CMD_GET_CUSTOM_VARS);
  });

  it('a RESP_CONTACTS_START not answering a GET_CONTACTS written after the probe keeps the probe waiting', async () => {
    const { session, transport } = await untilProbeSent();
    expect(transport.sent.some((f) => f[0] === CMD_GET_CONTACTS)).toBe(false);
    const vars = session.requestCustomVars();
    await vi.advanceTimersByTimeAsync(0);

    deliver(transport, contactsStart()); // from some earlier walk
    await vi.advanceTimersByTimeAsync(0);

    expect(transport.sent.filter((f) => f[0] === CMD_GET_CUSTOM_VARS)).toHaveLength(1);
    deliver(transport, gpsOff()); // the probe's reply
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, gpsOn());
    await expect(vars).resolves.toEqual({ gps: '1' });
  });

  it('a requestCustomVars() queued behind the probe rejects when the link is replaced meanwhile', async () => {
    const { session, transport } = await untilProbeSent();
    const vars = session.requestCustomVars();
    vars.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);

    transport.setState('idle');
    transport.setState('connected');
    await vi.advanceTimersByTimeAsync(0);

    await expect(vars).rejects.toThrow('the connection closed before the request was sent');
  });

  it('a probe reply delivered after a transport disconnect leaves gps undefined', async () => {
    const { session, transport } = await untilProbeSent();
    transport.setState('idle');

    deliver(transport, gpsOn());
    await vi.advanceTimersByTimeAsync(0);

    expect(session.state.getDeviceCapabilities().gps).toBeUndefined();
    expect(session.state.getGpsConfig().enabled).toBe(false);
  });

  it('a refusal of a requestCustomVars() written after the probe reaches that caller', async () => {
    const { session, transport } = await untilProbeSent();
    const vars = session.requestCustomVars();
    vars.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);

    deliver(transport, gpsOn()); // the probe's reply
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, Buffer.from([RESP_ERR, 0x06])); // the caller's

    await expect(vars).rejects.toMatchObject({ name: 'ProtocolError' });
    expect(session.state.getDeviceCapabilities().gps).toBe(true);
  });

  it('a probe reply delivered after stop() leaves gps undefined', async () => {
    const { session, transport } = await untilProbeSent();
    session.stop();

    deliver(transport, gpsOn());
    await vi.advanceTimersByTimeAsync(0);

    expect(session.state.getDeviceCapabilities().gps).toBeUndefined();
    expect(session.state.getGpsConfig().enabled).toBe(false);
  });

  it('a customVars listener that disconnects stops the probe reply from setting gps', async () => {
    const { session, transport } = await untilProbeSent();
    session.events.on('customVars', () => transport.setState('idle'));

    deliver(transport, gpsOn());
    await vi.advanceTimersByTimeAsync(0);

    expect(session.state.getDeviceCapabilities().gps).toBeUndefined();
    expect(session.state.getGpsConfig().enabled).toBe(false);
  });

  it('a deviceCapabilities listener that disconnects stops the reply from setting GpsConfig', async () => {
    const { session, transport } = await untilProbeSent();
    session.events.on('deviceCapabilities', (caps) => {
      if (caps.gps) transport.setState('idle');
    });

    deliver(transport, gpsOn());
    await vi.advanceTimersByTimeAsync(0);

    expect(session.state.getDeviceCapabilities().gps).toBeUndefined();
    expect(session.state.getGpsConfig().enabled).toBe(false);
  });

  it('a rejected probe write does not abort the handshake', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession({ syncTimeOnConnect: false });
    const send = transport.send.bind(transport);
    transport.send = (bytes: Uint8Array) =>
      bytes[0] === CMD_GET_CUSTOM_VARS ? Promise.reject(new Error('write failed')) : send(bytes);
    transport.setState('connected');

    await vi.advanceTimersByTimeAsync(30_000);

    expect(transport.sent.some((f) => f[0] === CMD_GET_CONTACTS)).toBe(true);
    expect(session.getSyncProgress().phase).toBe('done');
  });
});

describe('requestCustomVars() racing a listener that disconnects', () => {
  afterEach(() => vi.useRealTimers());

  it('sets neither gps nor GpsConfig', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession({ syncTimeOnConnect: false });
    transport.setState('connected');
    await answerProbe(transport);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.getSyncProgress().phase).toBe('done');
    session.events.on('customVars', () => transport.setState('idle'));
    const vars = session.requestCustomVars();
    await vi.advanceTimersByTimeAsync(0);

    deliver(transport, gpsOn());

    await expect(vars).resolves.toEqual({ gps: '1' });
    expect(session.state.getDeviceCapabilities().gps).toBeUndefined();
    expect(session.state.getGpsConfig().enabled).toBe(false);
  });
});
