import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Models } from '../../../src/index.js';
import { ProtocolError } from '../../../src/model/errors';
import { deliver, flush, makeSession } from '../../support/harness';

const PK = 'aa'.repeat(32);
const PREFIX = 'aaaaaaaaaaaa'; // first 6 bytes of PK

const repeater = (): Models.Contact => ({
  key: `c:${PK}`,
  publicKeyHex: PK,
  name: 'Repeater-1',
  kind: 'repeater',
});

// PUSH_LOGIN_SUCCESS short form: [0x85][perms][6B prefix].
function loginSuccess(prefixHex: string, perms = 1): Buffer {
  const f = Buffer.alloc(8);
  f[0] = 0x85;
  f[1] = perms;
  Buffer.from(prefixHex, 'hex').copy(f, 2);
  return f;
}
// RESP_SENT: [0x06][flood][expected_ack u32 LE][est u32 LE].
function respSent(tagHex: string): Buffer {
  const f = Buffer.alloc(10);
  f[0] = 0x06;
  f[1] = 1;
  Buffer.from(tagHex, 'hex').copy(f, 2);
  f.writeUInt32LE(5000, 6);
  return f;
}
// PUSH_BINARY_RESPONSE: [0x8c][0][tag u32][payload].
function binaryResponse(tagHex: string, body: string | Buffer): Buffer {
  const b = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  return Buffer.concat([Buffer.from([0x8c, 0x00]), Buffer.from(tagHex, 'hex'), b]);
}
// Anon OWNER response body after the tag: [now u32 LE][node_name "\n" owner\0].
function ownerAnonBody(now: number, name: string, owner: string): Buffer {
  const text = Buffer.from(`${name}\n${owner}\0`, 'utf8');
  const body = Buffer.alloc(4 + text.length);
  body.writeUInt32LE(now >>> 0, 0);
  text.copy(body, 4);
  return body;
}
// PUSH_STATUS_RESPONSE: [0x87][0][6B prefix][struct RepeaterStats…].
// Field layout: simple_repeater/MyMesh.h — u16 batt_mv, u16 tx_queue_len,
// i16 noise_floor, i16 last_rssi, … (see protocol/repeater.ts STATUS_FIELDS).
function statusResponse(prefixHex: string): Buffer {
  const stats = Buffer.alloc(8);
  stats.writeUInt16LE(4020, 0); // battery 4.02 V
  stats.writeUInt16LE(2, 2); // tx queue 2
  stats.writeInt16LE(-120, 4); // noise floor
  stats.writeInt16LE(-90, 6); // last rssi
  return Buffer.concat([Buffer.from([0x87, 0x00]), Buffer.from(prefixHex, 'hex'), stats]);
}
// PUSH_TELEMETRY_RESPONSE: [0x8b][0][6B prefix][CayenneLPP].
function telemetryResponse(prefixHex: string): Buffer {
  const lpp = Buffer.from([0x00, 0x74, 0x01, 0xa4]); // ch0 voltage 4.20 V
  return Buffer.concat([Buffer.from([0x8b, 0x00]), Buffer.from(prefixHex, 'hex'), lpp]);
}
// RESP_STATS core: [0x18][subtype 0][battMv u16][uptime u32][errFlags u16][queueLen u8].
function localStatsCore(): Buffer {
  const f = Buffer.alloc(11);
  f[0] = 0x18;
  f[1] = 0x00;
  f.writeUInt16LE(3700, 2); // batt mV
  f.writeUInt32LE(123, 4); // uptime
  f.writeUInt16LE(0, 8); // err flags
  f.writeUInt8(1, 10); // queue len
  return f;
}
// RESP_CONTACT_MSG_RECV_V3 with txt_type=CLI_DATA(1) — a CLI reply.
function cliReply(prefixHex: string, body: string): Buffer {
  const text = Buffer.from(body, 'utf8');
  const f = Buffer.alloc(16 + text.length);
  f[0] = 0x10;
  f.writeInt8(40, 1);
  Buffer.from(prefixHex, 'hex').copy(f, 4);
  f[10] = 0xff;
  f[11] = 1; // CLI_DATA
  f.writeUInt32LE(1_700_000_000, 12);
  text.copy(f, 16);
  return f;
}

describe('repeater administration', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('logs in (mesh mode) and records the admin session on PUSH_LOGIN_SUCCESS', async () => {
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());

    const p = session.repeaterLogin(`c:${PK}`, 'pw');
    await flush();
    expect(transport.sent[0][0]).toBe(0x1a); // CMD_SEND_LOGIN (radio floods when out_path unknown)
    deliver(transport, loginSuccess(PREFIX));
    const result = await p;

    expect(result.isAdmin).toBe(true);
    expect(result.mode).toBe('remote');
    expect(result.effective).toBe('flood');
    expect(session.admin.getSession(`c:${PK}`)?.role).toBe('admin');
  });

  it('round-trips owner-info via the public anon OWNER request (RESP_SENT → BINARY_RESPONSE)', async () => {
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());

    const p = session.repeaterRequestOwnerInfo(`c:${PK}`);
    await flush();
    // Owner info goes out as a PUBLIC anon request (CMD_SEND_ANON_REQ = 0x39),
    // not the login-gated binary req. The flood contact first gets a transient
    // zero-hop path (CMD_ADD_UPDATE_CONTACT = 0x09) so the request is direct;
    // the anon request waits for the radio to confirm it.
    expect(transport.sent.at(-1)?.[0]).toBe(0x09);
    deliver(transport, Buffer.from([0x00])); // RESP_OK
    await flush();
    expect(transport.sent.some((f) => f[0] === 0x39)).toBe(true);

    // RESP_SENT hands back the tag — consumed by the admin queue (onSentTag),
    // NOT the DM FIFO.
    deliver(transport, respSent('deadbeef'));
    await flush();
    // The tagged anon OWNER response ([now u32][name\nowner]) wakes the awaiter.
    deliver(transport, binaryResponse('deadbeef', ownerAnonBody(1_700_000_000, 'Node A', 'owner notes')));
    const owner = await p;

    // Anon OWNER carries no firmware version — it maps to an empty string.
    expect(owner).toEqual({ firmwareVersion: '', nodeName: 'Node A', ownerInfo: 'owner notes' });
    // The transient zero-hop path was restored to flood (CMD_RESET_PATH = 0x0d).
    expect(transport.sent.some((f) => f[0] === 0x0d)).toBe(true);
  });

  it('emits repeaterStatus on PUSH_STATUS_RESPONSE for a known sender', async () => {
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());

    const events: Array<{ contactKey: string }> = [];
    const on = (s: { contactKey: string }) => events.push(s);
    session.events.on('repeaterStatus', on);
    try {
      await session.sendStatusReq(`c:${PK}`);
      deliver(transport, statusResponse(PREFIX));
      expect(events.at(-1)?.contactKey).toBe(`c:${PK}`);
    } finally {
      session.events.off('repeaterStatus', on);
    }
  });

  it("decodes a room server's PUSH_STATUS_RESPONSE with the room layout", async () => {
    const { session, transport } = makeSession();
    session.state.upsertContact({ ...repeater(), name: 'Room-1', kind: 'room' });

    const events: Array<{ fields: Array<{ name: string; value: number | string }> }> = [];
    const on = (s: (typeof events)[number]) => events.push(s);
    session.events.on('repeaterStatus', on);
    try {
      await session.sendStatusReq(`c:${PK}`);
      // ServerStats (room-server-v1.19.0): repeater prefix to byte 48, then
      // u16 n_posted, u16 n_post_push. 3 | 2 << 16 read as a repeater's u32
      // RX airtime would be 131075 s.
      const stats = Buffer.alloc(52);
      stats.writeUInt16LE(4020, 0);
      stats.writeUInt16LE(3, 48);
      stats.writeUInt16LE(2, 50);
      deliver(transport, Buffer.concat([Buffer.from([0x87, 0x00]), Buffer.from(PREFIX, 'hex'), stats]));
      const fields = new Map(events.at(-1)?.fields.map((f) => [f.name, f.value]));
      expect(fields.get('Battery')).toBe(4.02);
      expect(fields.get('Posted')).toBe(3);
      expect(fields.get('Post pushes')).toBe(2);
      expect(fields.has('RX airtime')).toBe(false);
    } finally {
      session.events.off('repeaterStatus', on);
    }
  });

  it('emits repeaterTelemetry via the binary-req path (sendTelemetryReq → RESP_SENT → BINARY_RESPONSE)', async () => {
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());

    const events: Array<{ contactKey: string; fields: unknown[] }> = [];
    const on = (s: { contactKey: string; fields: unknown[] }) => events.push(s);
    session.events.on('repeaterTelemetry', on);
    try {
      const res = await session.sendTelemetryReq(`c:${PK}`);
      expect(res).toEqual({ ok: true });
      // Sent as CMD_SEND_BINARY_REQ [0x32][32B][0x03] — not the deprecated 0x27.
      const req = transport.sent.find((f) => f[0] === 0x32);
      expect(req).toBeDefined();
      if (req) expect(Buffer.from(req).subarray(33).toString('hex')).toBe('03');

      deliver(transport, respSent('deadbeef'));
      await flush();
      // The tagged PUSH_BINARY_RESPONSE carries the raw LPP (ch0 voltage 4.20 V).
      deliver(transport, binaryResponse('deadbeef', Buffer.from([0x00, 0x74, 0x01, 0xa4])));
      await flush();

      expect(events.at(-1)?.contactKey).toBe(`c:${PK}`);
      expect(events.at(-1)?.fields.length).toBeGreaterThan(0);
    } finally {
      session.events.off('repeaterTelemetry', on);
    }
  });

  it('still emits repeaterTelemetry on a standalone PUSH_TELEMETRY_RESPONSE (self/legacy path)', async () => {
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());

    const events: Array<{ contactKey: string }> = [];
    const on = (s: { contactKey: string }) => events.push(s);
    session.events.on('repeaterTelemetry', on);
    try {
      deliver(transport, telemetryResponse(PREFIX));
      expect(events.at(-1)?.contactKey).toBe(`c:${PK}`);
    } finally {
      session.events.off('repeaterTelemetry', on);
    }
  });

  it('resolves local stats from RESP_STATS', async () => {
    const { session, transport } = makeSession();

    const p = session.repeaterGetLocalStats('CORE');
    deliver(transport, localStatsCore());
    const stats = await p;
    expect(stats).toMatchObject({ kind: 'core', battMv: 3700, uptimeSecs: 123, queueLen: 1 });
  });

  it('resolves a CLI command reply routed by sender prefix', async () => {
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());

    const p = session.repeaterSendCli(`c:${PK}`, 'reboot now');
    await flush();
    deliver(transport, cliReply(PREFIX, 'OK rebooting'));
    const reply = await p;
    expect(reply).toBe('OK rebooting');
  });

  it('resolves a fire-and-forget CLI send on RESP_SENT without arming a reply wait', async () => {
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());

    const states: Array<{ contactKey: string; state: string }> = [];
    session.events.on('cliSendState', (e) => states.push({ contactKey: e.contactKey, state: e.state }));
    const messageStates: string[] = [];
    session.events.on('messageState', (id) => messageStates.push(id));

    const p = session.repeaterSendCli(`c:${PK}`, 'reboot', { expectReply: false });
    await flush();
    expect(transport.sent[0][0]).toBe(0x02); // CMD_SEND_TXT_MSG
    expect(transport.sent[0][1]).toBe(1); // TXT_TYPE.CLI_DATA

    deliver(transport, respSent('00000000'));
    await expect(p).resolves.toBe('');

    expect(states).toEqual([{ contactKey: `c:${PK}`, state: 'sent' }]);
    expect(messageStates).toHaveLength(0); // no junk on the DM channel
  });

  it('rejects a reply-expecting CLI command at once when the radio answers RESP_ERR (#4)', async () => {
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());

    const p = session.repeaterSendCli(`c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await flush();
    deliver(transport, Buffer.from([0x01, 0x02])); // RESP_ERR ERR_CODE_NOT_FOUND
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProtocolError);
    expect((err as ProtocolError).errorCode).toBe(0x02);
    expect((err as Error).message).toMatch(/^CLI send failed: radio rejected send: NOT_FOUND \(0x02\)/);

    // A bare one-byte RESP_ERR still settles it, without an error code.
    const bare = session.repeaterSendCli(`c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await flush();
    deliver(transport, Buffer.from([0x01]));
    await expect(bare).rejects.toThrow('CLI send failed: radio rejected send: no error code');
  });

  it("a later getContactByKey does not take the CLI send's RESP_ERR (#4)", async () => {
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());

    const cli = session.repeaterSendCli(`c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await flush();
    const lookup = session.getContactByKey('bb'.repeat(32));
    await flush();

    deliver(transport, Buffer.from([0x01, 0x02])); // the CLI send's NOT_FOUND
    await expect(cli).rejects.toThrow(/NOT_FOUND/);
    deliver(transport, Buffer.from([0x01, 0x02])); // the lookup's own NOT_FOUND
    await expect(lookup).resolves.toBeNull();
  });

  it("a timed-out getContactByKey's late RESP_ERR does not fail a tombstoned CLI send (#4)", async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());

    const cli = session.repeaterSendCli(`c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    const lookup = session.getContactByKey('bb'.repeat(32));
    // The CLI send's RESP_SENT is lost: its slot turns tombstone at 5 s, and the
    // lookup gives up (no waiter left) at 6 s.
    await vi.advanceTimersByTimeAsync(5_100);
    await expect(lookup).resolves.toBeNull();

    deliver(transport, Buffer.from([0x01, 0x02])); // the lookup's late NOT_FOUND
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, cliReply(PREFIX, 'v1.2.3'));
    await expect(cli).resolves.toBe('v1.2.3');
  });

  it("an earlier timed-out getContactByKey's late RESP_ERR does not fail a tombstoned CLI send (#4)", async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());

    const lookup = session.getContactByKey('bb'.repeat(32));
    await vi.advanceTimersByTimeAsync(1_000);
    const cli = session.repeaterSendCli(`c:${PK}`, 'ver', { timeoutMs: 60_000 });
    // Neither answer arrives in time: the lookup gives up at 5 s, the CLI
    // send's slot turns tombstone at 6 s.
    await vi.advanceTimersByTimeAsync(5_100);
    await expect(lookup).resolves.toBeNull();

    deliver(transport, Buffer.from([0x01, 0x02])); // the lookup's late NOT_FOUND
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, cliReply(PREFIX, 'v1.2.3'));
    await expect(cli).resolves.toBe('v1.2.3');
  });

  it('a later command whose write failed does not keep a radio rejection from the CLI send (#4)', async () => {
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());

    const cli = session.repeaterSendCli(`c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await flush();
    const send = transport.send.bind(transport);
    transport.send = () => Promise.reject(new Error('link busy'));
    await expect(session.getContactByKey('bb'.repeat(32))).rejects.toThrow();
    transport.send = send;

    deliver(transport, Buffer.from([0x01, 0x02])); // the CLI send's own NOT_FOUND
    await expect(cli).rejects.toThrow(/NOT_FOUND/);
  });

  it("an answered CLI command is not reported 'failed' when its RESP_SENT was lost (#4)", async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());
    const states: string[] = [];
    session.events.on('cliSendState', (e) => states.push(e.state));

    // Disconnect while the send slot is still live.
    const a = session.repeaterSendCli(`c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, cliReply(PREFIX, 'v1.2.3'));
    await expect(a).resolves.toBe('v1.2.3');
    session.stop();
    expect(states).toEqual([]);

    // A RESP_ERR landing on its tombstone.
    const b = makeSession();
    b.session.state.upsertContact(repeater());
    b.session.events.on('cliSendState', (e) => states.push(e.state));
    const p = b.session.repeaterSendCli(`c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    deliver(b.transport, cliReply(PREFIX, 'v1.2.3'));
    await expect(p).resolves.toBe('v1.2.3');
    await vi.advanceTimersByTimeAsync(5_100);
    deliver(b.transport, Buffer.from([0x01, 0x02]));
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toEqual([]);
  });

  it('cancels an in-flight CLI command via AbortSignal', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());

    const ac = new AbortController();
    const reason = new Error('repeater switched');
    const p = session.repeaterSendCli(`c:${PK}`, 'ver', { signal: ac.signal });
    await flush();
    ac.abort(reason);
    await expect(p).rejects.toBe(reason);

    // A cancel does not poison the session: a follow-up command still registers
    // and still gets its own reply routed to it.
    const next = session.repeaterSendCli(`c:${PK}`, 'time', { timeoutMs: 500 });
    await flush();
    // The cancelled `ver` may still be answered, so a reply the instant `time`
    // went out would be taken for that one. A real answer takes longer.
    vi.setSystemTime(Date.now() + 1_000);
    deliver(transport, cliReply(PREFIX, '1700000000'));
    await expect(next).resolves.toBe('1700000000');
  });

  it('a reply arriving after its command timed out is not given to the next command (#55)', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());
    const late: Array<{ body: string; stale?: boolean }> = [];
    session.events.on('cliUnmatched', (e) => late.push({ body: e.body, stale: e.stale }));

    const ver = session.repeaterSendCli(`c:${PK}`, 'ver');
    const verSettled = expect(ver).rejects.toThrow('CLI command timed out after 30000ms');
    await vi.advanceTimersByTimeAsync(30_000);
    await verSettled;

    await vi.advanceTimersByTimeAsync(10_300); // t = 40.3 s
    const getName = session.repeaterSendCli(`c:${PK}`, 'get name');
    await vi.advanceTimersByTimeAsync(300); // t = 40.6 s: the late `ver` reply
    deliver(transport, cliReply(PREFIX, 'LATE'));
    await vi.advanceTimersByTimeAsync(300); // t = 40.9 s: the real answer
    deliver(transport, cliReply(PREFIX, 'Repeater-1'));

    await expect(getName).resolves.toBe('Repeater-1');
    expect(late).toEqual([{ body: 'LATE', stale: true }]);
  });

  it('surfaces a late reply to a cancelled command on cliUnmatched, not the message store', async () => {
    const { session, transport } = makeSession();
    session.state.upsertContact(repeater());

    const late: Array<{ contactKey?: string; body: string }> = [];
    session.events.on('cliUnmatched', (e) => late.push({ contactKey: e.contactKey, body: e.body }));

    const ac = new AbortController();
    const p = session.repeaterSendCli(`c:${PK}`, 'ver', { signal: ac.signal });
    await flush();
    ac.abort(new Error('cancelled'));
    await expect(p).rejects.toThrow(/cancelled/);

    deliver(transport, cliReply(PREFIX, 'v1.2.3'));
    await flush();

    expect(late).toEqual([{ contactKey: `c:${PK}`, body: 'v1.2.3' }]);
    expect(session.state.getMessagesForKey(`c:${PK}`)).toHaveLength(0);
  });
});
