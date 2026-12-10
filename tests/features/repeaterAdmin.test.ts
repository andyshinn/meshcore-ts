import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { directMessagesFeature, enqueueDmSend, failOldestDmSend, resetDmState } from '../../src/features/directMessages';
import type { FeatureContext } from '../../src/features/feature';
import {
  buildAnonReplyPath,
  createAdminCorrRuntime,
  failOldestAdminSend,
  registerAdminHooks,
  repeaterAdminFeature,
  repeaterLogin,
  repeaterRequestAvgMinMax,
  repeaterRequestOwnerInfo,
  repeaterSendCli,
  resetAdmin,
  sendAnonReq,
  sendBinaryReq,
  sendStatusReq,
  sendTelemetryReq,
} from '../../src/features/repeaterAdmin';
import { ProtocolError } from '../../src/model/errors';
import type { SessionState } from '../../src/model/state/model';
import {
  ADMIN_REPLY_TIMEOUT_MS,
  ADMIN_SENT_TIMEOUT_MS,
  CLI_STALE_REPLY_GUARD_MS,
  CLI_STALE_REPLY_WINDOW_MS,
} from '../../src/model/timeouts';
import type { Contact } from '../../src/model/types';
import { ERR_CODE, PUSH, TXT_TYPE } from '../../src/protocol/codes';
import { addContact as addFixtureContact, makeFeatureCtx as makeCtx, PK } from '../support/featureCtx';
import { flush } from '../support/harness';

const PREFIX = 'aabbccddeeff';

// RESP_SENT: [0x06][flood][expected_ack u32 LE][est u32 LE].
function sentTag(tagHex: string): Buffer {
  const f = Buffer.alloc(10);
  f[0] = 0x06;
  Buffer.from(tagHex, 'hex').copy(f, 2);
  return f;
}
// PUSH_BINARY_RESPONSE: [0x8c][0][tag u32][body…].
function binaryResp(tagHex: string, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([PUSH.BINARY_RESPONSE, 0x00]), Buffer.from(tagHex, 'hex'), body]);
}

// The fixture contact these tests address is a repeater, not a chat peer.
const addContact = (state: SessionState, overrides: Partial<Contact> = {}): Contact =>
  addFixtureContact(state, { name: 'Repeater', kind: 'repeater', ...overrides });

// PUSH_LOGIN_SUCCESS v6+ frame: [0x85][perms u8][6B prefix][tag u32 LE][acl u8][fw u8].
function loginSuccessFrame(prefixHex: string, perms: number, acl: number, fw: number): Buffer {
  const frame = Buffer.alloc(15);
  frame[0] = PUSH.LOGIN_SUCCESS;
  frame[1] = perms;
  Buffer.from(prefixHex, 'hex').copy(frame, 2);
  frame.writeUInt32LE(0x11223344, 8);
  frame[12] = acl;
  frame[13] = fw;
  return frame;
}

// PUSH_LOGIN_FAIL frame: [0x86][0 reserved][6B prefix].
function loginFailFrame(prefixHex: string): Buffer {
  const frame = Buffer.alloc(8);
  frame[0] = PUSH.LOGIN_FAIL;
  Buffer.from(prefixHex, 'hex').copy(frame, 2);
  return frame;
}

// A reply can't land the instant its command is sent: the firmware waits
// before transmitting it, then it crosses the air. While an abandoned
// command's reply is owed, one that does land that fast is taken to be the
// late reply (onCliReply), so tests that supersede or cancel a command move
// the wall clock past that guard before delivering the newer command's
// answer. Needs `vi.useFakeTimers({ toFake: ['Date'] })`.
function pastStaleReplyGuard(): void {
  vi.setSystemTime(Date.now() + 1_000);
}

afterEach(() => {
  vi.useRealTimers();
});

// RESP_CONTACT_MSG_RECV_V3 with txt_type=CLI_DATA.
function cliReplyFrame(senderPrefixHex: string, body: string): Buffer {
  const text = Buffer.from(body, 'utf8');
  const frame = Buffer.alloc(16 + text.length);
  frame[0] = 0x10; // RESP_CONTACT_MSG_RECV_V3
  Buffer.from(senderPrefixHex, 'hex').copy(frame, 4);
  frame[10] = 0xff;
  frame[11] = TXT_TYPE.CLI_DATA;
  frame.writeUInt32LE(1, 12);
  text.copy(frame, 16);
  return frame;
}

describe('repeaterAdmin: createAdminCorrRuntime', () => {
  it('starts with empty queues and no pending stats', () => {
    const corr = createAdminCorrRuntime();
    expect(corr.adminSentQueue).toEqual([]);
    expect(corr.pendingCli.size).toBe(0);
    expect(corr.pendingLocalStats).toBeNull();
  });
});

describe('repeaterAdmin: login round-trip', () => {
  it('writes a direct CMD_SEND_LOGIN, then PUSH_LOGIN_SUCCESS resolves + sets the session', async () => {
    const { ctx, state, admin, writes } = makeCtx();
    addContact(state, { preferDirect: true });

    const p = repeaterLogin(ctx, `c:${PK}`, 'secret');
    // The login frame is written (CMD_SEND_LOGIN = 0x1a) carrying the full pubkey.
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe(0x1a);
    expect(writes[0].subarray(1, 33).toString('hex')).toBe(PK);

    // Firmware answers with PUSH_LOGIN_SUCCESS keyed on the pubkey prefix.
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFrame(PREFIX, 1, 1, 7), ctx);

    const result = await p;
    expect(result.mode).toBe('local');
    expect(result.effective).toBe('direct');
    expect(result.isAdmin).toBe(true);
    expect(result.permissions).toBe(1);

    const session = admin.getSession(`c:${PK}`);
    expect(session).not.toBeNull();
    expect(session?.role).toBe('admin');
    expect(session?.mode).toBe('local');
    expect(session?.publicKeyHex).toBe(PK);
    expect(session?.firmwareVerLevel).toBe(7);
  });

  it('uses CMD_SEND_LOGIN (0x1a) for a mesh login + flood effective when not preferDirect and no path', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state);

    const p = repeaterLogin(ctx, `c:${PK}`, 'pw');
    // CMD_SEND_LOGIN (0x1a) — the radio floods when out_path is unknown. Body is
    // [0x1a][32B pubkey][ascii password].
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe(0x1a);
    expect(writes[0].subarray(1, 33).toString('hex')).toBe(PK);
    expect(writes[0].subarray(33).toString('utf8')).toBe('pw');

    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFrame(PREFIX, 0, 0, 0), ctx);
    const result = await p;
    expect(result.mode).toBe('remote');
    expect(result.effective).toBe('flood');
  });

  it('guest login (empty password) writes [0x1a][32B pubkey] with no password bytes and resolves as guest', async () => {
    const { ctx, state, admin, writes } = makeCtx();
    addContact(state);

    const p = repeaterLogin(ctx, `c:${PK}`, '');
    // Guest bootstrap: CMD_SEND_LOGIN with an empty password → no trailing bytes.
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe(0x1a);
    expect(writes[0].subarray(1, 33).toString('hex')).toBe(PK);
    expect(writes[0]).toHaveLength(1 + 32);

    // Repeater admits the guest: perms=0, acl=PERM_ACL_GUEST(0) → not admin.
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFrame(PREFIX, 0, 0, 0), ctx);
    const result = await p;
    expect(result.isAdmin).toBe(false);
    expect(admin.getSession(`c:${PK}`)?.role).toBe('guest');
  });

  it('reports effective=path when the contact has a known multi-hop out_path', async () => {
    const { ctx, state } = makeCtx();
    addContact(state, { outPathHex: '0102', hops: 2 });
    const p = repeaterLogin(ctx, `c:${PK}`, 'pw');
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFrame(PREFIX, 0, 0, 0), ctx);
    const result = await p;
    expect(result.effective).toBe('path');
  });

  it('reports effective=direct for a known 0-hop route (hops === 0)', async () => {
    // A known route with 0 hops is a direct neighbour, not a flood (matches
    // meshcore_py, where out_path_len 0 is direct and only -1/0xFF is flood).
    const { ctx, state } = makeCtx();
    addContact(state, { hops: 0 });
    const p = repeaterLogin(ctx, `c:${PK}`, 'pw');
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFrame(PREFIX, 0, 0, 0), ctx);
    const result = await p;
    expect(result.effective).toBe('direct');
  });

  it('reports effective=flood only when the out_path is unknown (hops === undefined)', async () => {
    const { ctx, state } = makeCtx();
    addContact(state, { hops: undefined });
    const p = repeaterLogin(ctx, `c:${PK}`, 'pw');
    repeaterAdminFeature.handle(PUSH.LOGIN_SUCCESS, loginSuccessFrame(PREFIX, 0, 0, 0), ctx);
    const result = await p;
    expect(result.effective).toBe('flood');
  });

  it('PUSH_LOGIN_FAIL rejects the login awaiter', async () => {
    const { ctx, state } = makeCtx();
    addContact(state, { preferDirect: true });
    const p = repeaterLogin(ctx, `c:${PK}`, 'wrong');
    repeaterAdminFeature.handle(PUSH.LOGIN_FAIL, loginFailFrame(PREFIX), ctx);
    await expect(p).rejects.toThrow(/login rejected/);
  });
});

describe('repeaterAdmin: CLI command + onCliReply correlation', () => {
  it('registerAdminHooks + onCliReply resolves the pending CLI awaiter by sender prefix', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state);
    // Wire the directMessages hooks against this session's adminCorr queues.
    registerAdminHooks(ctx);

    const p = repeaterSendCli(ctx, `c:${PK}`, 'setperm aa 1');
    // The CLI send is parked on adminCorr.pendingCli keyed by the 6B prefix,
    // a DM-text frame is written, and the synthetic id is on the DM FIFO.
    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(true);
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe(0x02); // CMD_SEND_TXT_MSG
    expect(writes[0][1]).toBe(TXT_TYPE.CLI_DATA);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(1);

    // The reply arrives on the DM opcode; directMessages routes it via onCliReply.
    directMessagesFeature.handle(0x10, cliReplyFrame(PREFIX, 'PERM SET'), ctx);

    await expect(p).resolves.toBe('PERM SET');
    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(false);
  });

  it('an admin send written before a DM takes the first RESP_SENT', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);
    const p = sendBinaryReq(ctx, `c:${PK}`, Buffer.from([0x05, 0x00, 0x00]));
    enqueueDmSend(ctx, 'm1');
    const sent = Buffer.alloc(10);
    sent[0] = 0x06;
    Buffer.from('deadbeef', 'hex').copy(sent, 2);
    directMessagesFeature.handle(0x06, sent, ctx);
    expect(ctx.rt.adminCorr.adminSentQueue).toHaveLength(0);
    expect(ctx.rt.dm.dmSendQueue.map((slot) => slot.id)).toEqual(['m1']);
    ctx.admin.resolveTag('deadbeef', Buffer.from('ok'));
    await expect(p).resolves.toEqual(Buffer.from('ok'));
    resetDmState(ctx, 'cleanup');
  });
});

describe('repeaterAdmin: sendBinaryReq (generic)', () => {
  it('writes CMD_SEND_BINARY_REQ and resolves the tagged response body', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const reqData = Buffer.from([0x05, 0x00, 0x00]); // arbitrary REQ_TYPE + params
    const p = sendBinaryReq(ctx, `c:${PK}`, reqData);

    // CMD_SEND_BINARY_REQ = [0x32][32B pubkey][reqData]
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe(0x32);
    expect(writes[0].subarray(1, 33).toString('hex')).toBe(PK);
    expect(writes[0].subarray(33).toString('hex')).toBe('050000');

    // RESP_SENT echoes the tag; the admin hook claims it ahead of the DM FIFO.
    const sent = Buffer.alloc(10);
    sent[0] = 0x06;
    Buffer.from('cafebabe', 'hex').copy(sent, 2);
    directMessagesFeature.handle(0x06, sent, ctx);

    // PUSH_BINARY_RESPONSE = [0x8c][reserved][tag u32][body...]
    const resp = Buffer.alloc(6 + 2);
    resp[0] = PUSH.BINARY_RESPONSE;
    Buffer.from('cafebabe', 'hex').copy(resp, 2);
    resp[6] = 0xab;
    resp[7] = 0xcd;
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, resp, ctx);

    await expect(p.then((b) => b.toString('hex'))).resolves.toBe('abcd');
  });
});

// RESP_SENT / RESP_ERR carry no request id, so admin sends are paired with
// them in write order. A send whose RESP_SENT wait times out keeps its slot as
// a tombstone, so its late reply is dropped instead of being credited to the
// next send (the #52 scheme, for the admin queue).
describe('repeaterAdmin: admin RESP_SENT tombstones', () => {
  function setup() {
    vi.useFakeTimers();
    const h = makeCtx();
    addContact(h.state);
    registerAdminHooks(h.ctx);
    return h;
  }
  const req = Buffer.from([0x05, 0x00, 0x00]);

  it("does not give a timed-out send's late RESP_SENT to the next send", async () => {
    const { ctx } = setup();
    await sendStatusReq(ctx, `c:${PK}`);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);

    const b = sendBinaryReq(ctx, `c:${PK}`, req);
    directMessagesFeature.handle(0x06, sentTag('11111111'), ctx); // the status request's late RESP_SENT
    directMessagesFeature.handle(0x06, sentTag('22222222'), ctx); // B's own
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('22222222', Buffer.from([0xab])), ctx);
    await expect(b.then((r) => r.toString('hex'))).resolves.toBe('ab');
  });

  it("drops a timed-out send's late RESP_ERR", async () => {
    const { ctx } = setup();
    const a = sendBinaryReq(ctx, `c:${PK}`, req).catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    expect(await a).toMatchObject({ message: expect.stringMatching(/RESP_SENT timed out/) });

    const b = sendBinaryReq(ctx, `c:${PK}`, req);
    failOldestAdminSend(ctx, 0x03); // A's late RESP_ERR
    directMessagesFeature.handle(0x06, sentTag('22222222'), ctx);
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('22222222', Buffer.from([0xcd])), ctx);
    await expect(b.then((r) => r.toString('hex'))).resolves.toBe('cd');
  });

  it('lets later sends get their own reply once the tombstone of a lost reply expires', async () => {
    const { ctx } = setup();
    await sendStatusReq(ctx, `c:${PK}`);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    // The status request's RESP_SENT never comes.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ctx.rt.adminCorr.adminSentQueue).toEqual([]);

    const b = sendBinaryReq(ctx, `c:${PK}`, req);
    directMessagesFeature.handle(0x06, sentTag('22222222'), ctx);
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('22222222', Buffer.from([0xef])), ctx);
    await expect(b.then((r) => r.toString('hex'))).resolves.toBe('ef');
  });

  it('does not chain tombstones when a lost reply makes the next send time out', async () => {
    const { ctx } = setup();
    await sendStatusReq(ctx, `c:${PK}`);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);

    // The status request's RESP_SENT was lost, so its tombstone takes B's and
    // B times out.
    const b = sendBinaryReq(ctx, `c:${PK}`, req).catch((err: Error) => err);
    directMessagesFeature.handle(0x06, sentTag('22222222'), ctx);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    expect(await b).toMatchObject({ message: expect.stringMatching(/RESP_SENT timed out/) });

    // B's RESP_SENT may have been the one the tombstone took, so B leaves no
    // tombstone: C, sent straight away, gets its own.
    expect(ctx.rt.adminCorr.adminSentQueue).toEqual([]);
    const c = sendBinaryReq(ctx, `c:${PK}`, req);
    directMessagesFeature.handle(0x06, sentTag('33333333'), ctx);
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('33333333', Buffer.from([0x01])), ctx);
    await expect(c.then((r) => r.toString('hex'))).resolves.toBe('01');
  });

  // DM sends answer with RESP_SENT too, and share the admin queue's write
  // order (#76).
  it("a lost reply's tombstone marks the DM send whose reply it took, and the queues recover", async () => {
    const { ctx } = setup();
    await sendStatusReq(ctx, `c:${PK}`);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);

    // The status request's RESP_SENT was lost, so its tombstone takes the DM's.
    enqueueDmSend(ctx, 'm1');
    directMessagesFeature.handle(0x06, sentTag('11111111'), ctx);
    expect(ctx.rt.dm.dmSendQueue).toMatchObject([{ id: 'm1', replyMaybeTaken: true }]);

    // The DM's slot times out and, its reply maybe taken, leaves no tombstone;
    // the admin tombstone has expired too. A later send gets its own reply.
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    expect(ctx.rt.dm.dmSendQueue).toEqual([]);
    expect(ctx.rt.adminCorr.adminSentQueue).toEqual([]);
    const b = sendBinaryReq(ctx, `c:${PK}`, req);
    directMessagesFeature.handle(0x06, sentTag('22222222'), ctx);
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('22222222', Buffer.from([0x02])), ctx);
    await expect(b.then((r) => r.toString('hex'))).resolves.toBe('02');
  });

  it('marks the next waiter in write order, not the next admin send behind a DM', async () => {
    const { ctx } = setup();
    await sendStatusReq(ctx, `c:${PK}`);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);

    enqueueDmSend(ctx, 'm1');
    const b = sendBinaryReq(ctx, `c:${PK}`, req).catch((err: Error) => err);
    directMessagesFeature.handle(0x06, sentTag('11111111'), ctx); // dropped by the tombstone
    expect(ctx.rt.dm.dmSendQueue[0].replyMaybeTaken).toBe(true);
    expect(ctx.rt.adminCorr.adminSentQueue.at(-1)?.replyMaybeTaken).toBeUndefined();
    resetAdmin(ctx, 'cleanup');
    resetDmState(ctx, 'cleanup');
    await b;
  });

  it("a DM send's tombstone drops its late RESP_SENT before an admin send's", async () => {
    const { ctx } = setup();
    enqueueDmSend(ctx, 'm1');
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);

    const b = sendBinaryReq(ctx, `c:${PK}`, req);
    directMessagesFeature.handle(0x06, sentTag('11111111'), ctx); // the DM's late RESP_SENT
    directMessagesFeature.handle(0x06, sentTag('22222222'), ctx); // B's own
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('22222222', Buffer.from([0x03])), ctx);
    await expect(b.then((r) => r.toString('hex'))).resolves.toBe('03');
  });

  it('a DM tombstone of a lost reply marks the admin send whose reply it took', async () => {
    const { ctx } = setup();
    enqueueDmSend(ctx, 'm1');
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);

    // The DM's RESP_SENT was lost, so its tombstone takes B's and B times out.
    const b = sendBinaryReq(ctx, `c:${PK}`, req).catch((err: Error) => err);
    directMessagesFeature.handle(0x06, sentTag('22222222'), ctx);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    expect(await b).toMatchObject({ message: expect.stringMatching(/RESP_SENT timed out/) });
    // B's reply may have been the one taken, so B leaves no tombstone.
    expect(ctx.rt.adminCorr.adminSentQueue).toEqual([]);
  });

  it('removes tombstones on reset', async () => {
    const { ctx } = setup();
    await sendStatusReq(ctx, `c:${PK}`);
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    expect(ctx.rt.adminCorr.adminSentQueue).toHaveLength(1);
    resetAdmin(ctx, 'disconnected');
    expect(ctx.rt.adminCorr.adminSentQueue).toEqual([]);
  });
});

// Firmware matches a status reply to the pending status request by the
// repeater's key only; a reply it doesn't match (an older request's late reply
// took the match, or a newer mesh request cleared it) comes as an unmatched
// PUSH_BINARY_RESPONSE carrying the tag from the request's RESP_SENT.
describe('repeaterAdmin: sendStatusReq reply matched by tag', () => {
  function statusBlob(battMv: number): Buffer {
    const b = Buffer.alloc(56);
    b.writeUInt16LE(battMv, 0);
    return b;
  }
  function setup(kind: Contact['kind'] = 'chat') {
    const h = makeCtx();
    addContact(h.state, { kind });
    registerAdminHooks(h.ctx);
    const seen: Array<{ contactKey: string; payloadHex: string; fields: unknown[] }> = [];
    h.events.on('repeaterStatus', (snap) => seen.push(snap));
    return { ...h, seen };
  }

  it("reports a status reply that arrives as a PUSH_BINARY_RESPONSE with the request's tag", async () => {
    const { ctx, seen } = setup();
    await sendStatusReq(ctx, `c:${PK}`);
    directMessagesFeature.handle(0x06, sentTag('51515151'), ctx);

    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('51515151', statusBlob(4200)), ctx);
    await flush();
    expect(seen).toHaveLength(1);
    expect(seen[0].contactKey).toBe(`c:${PK}`);
    expect(seen[0].payloadHex).toBe(statusBlob(4200).toString('hex'));
    expect(seen[0].fields[0]).toMatchObject({ name: 'Battery', value: 4.2, unit: 'V' });
  });

  it("decodes a room server's tag-matched reply with the room layout", async () => {
    const { ctx, seen } = setup('room');
    await sendStatusReq(ctx, `c:${PK}`);
    directMessagesFeature.handle(0x06, sentTag('51515151'), ctx);

    const blob = Buffer.alloc(52); // ServerStats: u16 n_posted @48, u16 n_post_push @50
    blob.writeUInt16LE(3, 48);
    blob.writeUInt16LE(2, 50);
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('51515151', blob), ctx);
    await flush();
    expect(seen).toHaveLength(1);
    expect(seen[0].fields.slice(-2)).toEqual([
      { name: 'Posted', value: 3, unit: undefined },
      { name: 'Post pushes', value: 2, unit: undefined },
    ]);
  });

  it("uses the contact's kind at reply time for a tag-matched reply", async () => {
    const { ctx, state, seen } = setup('repeater');
    await sendStatusReq(ctx, `c:${PK}`);
    directMessagesFeature.handle(0x06, sentTag('51515151'), ctx);
    addContact(state, { kind: 'room' }); // a contact refresh corrects the kind

    const blob = Buffer.alloc(52);
    blob.writeUInt16LE(3, 48);
    blob.writeUInt16LE(2, 50);
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('51515151', blob), ctx);
    await flush();
    expect(seen[0].fields.slice(-2)).toMatchObject([{ name: 'Posted' }, { name: 'Post pushes' }]);
  });

  it("drops an older status request's tag-matched reply once a newer one is sent", async () => {
    const { ctx, seen } = setup();
    await sendStatusReq(ctx, `c:${PK}`);
    directMessagesFeature.handle(0x06, sentTag('51515151'), ctx);
    await sendStatusReq(ctx, `c:${PK}`);
    directMessagesFeature.handle(0x06, sentTag('52525252'), ctx);

    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('51515151', statusBlob(3900)), ctx);
    await flush();
    expect(seen).toEqual([]);
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('52525252', statusBlob(4100)), ctx);
    await flush();
    expect(seen.map((s) => s.payloadHex)).toEqual([statusBlob(4100).toString('hex')]);
  });

  it("waits as long as the radio's estimate when that is longer than the reply timeout", async () => {
    vi.useFakeTimers();
    const { ctx, seen } = setup();
    await sendStatusReq(ctx, `c:${PK}`);
    const sent = sentTag('51515151');
    sent.writeUInt32LE(30_000, 6); // est_timeout: a slow multi-hop route
    directMessagesFeature.handle(0x06, sent, ctx);
    await vi.advanceTimersByTimeAsync(25_000);

    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('51515151', statusBlob(4200)), ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toHaveLength(1);
    expect(seen[0].fields[0]).toMatchObject({ name: 'Battery', value: 4.2 });
  });

  it('stops waiting on the tag after the reply timeout', async () => {
    vi.useFakeTimers();
    const { ctx, seen } = setup();
    await sendStatusReq(ctx, `c:${PK}`);
    directMessagesFeature.handle(0x06, sentTag('51515151'), ctx);
    await vi.advanceTimersByTimeAsync(ADMIN_REPLY_TIMEOUT_MS);

    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('51515151', statusBlob(4200)), ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([]);
    expect(ctx.rt.adminCorr.statusTags.size).toBe(0);
  });
});

describe('repeaterAdmin: buildAnonReplyPath', () => {
  it('flood contact (no out_path) → zero-hop reply-path [0x00]', () => {
    const { replyPath, isFlood } = buildAnonReplyPath({});
    expect(isFlood).toBe(true);
    expect(replyPath.toString('hex')).toBe('00');
  });

  it('1-byte-hash path reverses hop order; length byte packs hop count', () => {
    // out_path aa bb cc (3 one-byte hops) → reversed route cc bb aa;
    // packed byte = ((1-1)<<6) | 3 = 0x03
    const { replyPath, isFlood } = buildAnonReplyPath({ outPathHex: 'aabbcc' });
    expect(isFlood).toBe(false);
    expect(replyPath.toString('hex')).toBe('03ccbbaa');
  });

  it('multi-byte-hash path reverses by HOP not by byte; packs hashSize into bits 7-6', () => {
    // 2 hops × 2 bytes: [1122][3344] → reversed route [3344][1122]
    // packed byte = ((2-1)<<6) | 2 = 0x42
    const { replyPath } = buildAnonReplyPath({ outPathHex: '11223344', outPathHashSize: 2 });
    expect(replyPath.toString('hex')).toBe('4233441122');
  });
});

describe('repeaterAdmin: sendAnonReq', () => {
  it('known-path contact: writes [0x39][32B][anonType][packed][reversed] and resolves the tagged body; no path mutation', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state, { outPathHex: 'aabbcc' });
    registerAdminHooks(ctx);

    const p = sendAnonReq(ctx, `c:${PK}`, 0x02);
    // The only write is the anon frame — no zero-hop add-update for a pathed contact.
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe(0x39);
    expect(writes[0].subarray(1, 33).toString('hex')).toBe(PK);
    // [anonType=02][packed=03][reversed cc bb aa]
    expect(writes[0].subarray(33).toString('hex')).toBe('0203ccbbaa');

    directMessagesFeature.handle(0x06, sentTag('cafebabe'), ctx);
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('cafebabe', Buffer.from([0xde, 0xad])), ctx);
    await expect(p.then((b) => b.toString('hex'))).resolves.toBe('dead');
    // Pathed contact is never reset to flood.
    expect(writes.some((w) => w[0] === 0x0d)).toBe(false);
  });

  it('flood contact: zero-hop dance — add-update(empty) → anon([type][0x00]) → reset to OUT_PATH_UNKNOWN', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state); // no out_path → flood
    registerAdminHooks(ctx);

    const p = sendAnonReq(ctx, `c:${PK}`, 0x02);
    await flush(); // let the awaited zero-hop write + queue-push settle

    // 1st write: CMD_ADD_UPDATE_CONTACT with a zero-hop (empty) path — byte 35 = 0.
    expect(writes[0][0]).toBe(0x09);
    expect(writes[0][35]).toBe(0x00);
    // 2nd write: the anon frame with a zero-hop reply-path [anonType=02][0x00].
    expect(writes[1][0]).toBe(0x39);
    expect(writes[1].subarray(1, 33).toString('hex')).toBe(PK);
    expect(writes[1].subarray(33).toString('hex')).toBe('0200');

    directMessagesFeature.handle(0x06, sentTag('11223344'), ctx);
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('11223344', Buffer.from([0x01, 0x02])), ctx);
    await expect(p.then((b) => b.toString('hex'))).resolves.toBe('0102');
    await flush();

    // The flood contact is restored to OUT_PATH_UNKNOWN via CMD_RESET_PATH — no
    // leaked zero-hop path.
    const reset = writes.find((w) => w[0] === 0x0d);
    expect(reset).toBeDefined();
    expect(reset?.subarray(1, 33).toString('hex')).toBe(PK);
  });

  it('flood contact: resets the path even when RESP_SENT never arrives (write-only, no leak)', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const p = sendAnonReq(ctx, `c:${PK}`, 0x02);
    p.catch(() => {}); // will reject on resetAdmin
    await flush();
    expect(writes[0][0]).toBe(0x09); // zero-hop set happened

    resetAdmin(ctx, 'disconnected'); // fail the in-flight RESP_SENT awaiter
    await expect(p).rejects.toThrow('disconnected');
    await flush();
    // finally-net restored the flood path.
    expect(writes.some((w) => w[0] === 0x0d)).toBe(true);
  });
});

describe('repeaterAdmin: repeaterRequestOwnerInfo (anon OWNER)', () => {
  it('uses CMD_SEND_ANON_REQ with OWNER (0x02) and parses [now][name\\nowner]', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state, { outPathHex: '01' }); // pathed → skip zero-hop dance
    registerAdminHooks(ctx);

    const p = repeaterRequestOwnerInfo(ctx, `c:${PK}`);
    expect(writes[0][0]).toBe(0x39);
    expect(writes[0][33]).toBe(0x02); // anonType = OWNER

    directMessagesFeature.handle(0x06, sentTag('aabbccdd'), ctx);
    const body = Buffer.concat([Buffer.alloc(4), Buffer.from('Node A\nowner notes\0', 'utf8')]);
    body.writeUInt32LE(1700, 0);
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('aabbccdd', body), ctx);

    await expect(p).resolves.toEqual({ firmwareVersion: '', nodeName: 'Node A', ownerInfo: 'owner notes' });
  });
});

describe('repeaterAdmin: sendTelemetryReq (binary req)', () => {
  it('sends CMD_SEND_BINARY_REQ [0x03] and surfaces the tagged LPP as repeaterTelemetry', async () => {
    const { ctx, state, events, writes } = makeCtx();
    addContact(state, { outPathHex: '01' });
    registerAdminHooks(ctx);
    const seen: Array<{ contactKey: string; fields: unknown[] }> = [];
    events.on('repeaterTelemetry', (s) => seen.push(s as { contactKey: string; fields: unknown[] }));

    const res = await sendTelemetryReq(ctx, `c:${PK}`);
    expect(res).toEqual({ ok: true });
    // frame = [0x32][32B pubkey][0x03]
    expect(writes[0][0]).toBe(0x32);
    expect(writes[0].subarray(1, 33).toString('hex')).toBe(PK);
    expect(writes[0].subarray(33).toString('hex')).toBe('03');

    directMessagesFeature.handle(0x06, sentTag('deadbeef'), ctx);
    // tagged LPP: ch0 voltage 4.20 V
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, binaryResp('deadbeef', Buffer.from([0x00, 0x74, 0x01, 0xa4])), ctx);
    await flush();

    expect(seen.at(-1)?.contactKey).toBe(`c:${PK}`);
    expect(seen.at(-1)?.fields.length).toBeGreaterThan(0);
  });

  it('returns { ok:false } for an unknown contact without writing', async () => {
    const { ctx, writes } = makeCtx();
    const res = await sendTelemetryReq(ctx, 'c:nope');
    expect(res.ok).toBe(false);
    expect(writes).toHaveLength(0);
  });
});

describe('repeaterAdmin: resetAdmin', () => {
  it('rejects pending CLI + admin-sent awaiters and clears sessions', async () => {
    const { ctx, state, admin } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    // A pending CLI awaiter.
    const cli = repeaterSendCli(ctx, `c:${PK}`, 'reboot');
    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(true);

    // A live login session to confirm reset() drops it.
    admin.setSession({
      contactKey: `c:${PK}`,
      publicKeyHex: PK,
      mode: 'local',
      role: 'admin',
      permissionsBits: 1,
      aclPermissionsBits: 1,
      firmwareVerLevel: 7,
      loggedInAt: Date.now(),
    });

    resetAdmin(ctx, 'disconnected');

    await expect(cli).rejects.toThrow('disconnected');
    expect(ctx.rt.adminCorr.pendingCli.size).toBe(0);
    expect(admin.getSession(`c:${PK}`)).toBeNull();
  });

  it('rejects a pending local-stats awaiter', async () => {
    const { ctx } = makeCtx();
    ctx.rt.adminCorr.pendingLocalStats = {
      kind: 'core',
      resolve: () => {},
      reject: () => {},
      timer: setTimeout(() => {}, 0),
    };
    // Wrap reject in a promise to assert it fires.
    const seen = new Promise<string>((resolve) => {
      const corr = ctx.rt.adminCorr.pendingLocalStats;
      if (corr) corr.reject = (e) => resolve(e.message);
    });
    resetAdmin(ctx, 'stopped');
    expect(ctx.rt.adminCorr.pendingLocalStats).toBeNull();
    await expect(seen).resolves.toBe('stopped');
  });

  it('rejects an in-flight sendBinaryReq awaiter', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);
    const p = sendBinaryReq(ctx, `c:${PK}`, Buffer.from([0x05, 0, 0]));
    // entry is parked on adminSentQueue
    expect(ctx.rt.adminCorr.adminSentQueue.length).toBeGreaterThan(0);
    resetAdmin(ctx, 'disconnected');
    await expect(p).rejects.toThrow('disconnected');
  });
});

describe('repeaterAdmin: repeaterRequestAvgMinMax', () => {
  it('builds the 11-byte request and parses the response', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const p = repeaterRequestAvgMinMax(ctx, `c:${PK}`, { startSecsAgo: 3600, endSecsAgo: 0 });

    // reqData = [0x04][start u32 LE][end u32 LE][0][0]; framed as CMD_SEND_BINARY_REQ.
    const reqData = writes[0].subarray(33);
    expect(reqData).toHaveLength(11);
    expect(reqData[0]).toBe(0x04);
    expect(reqData.readUInt32LE(1)).toBe(3600);
    expect(reqData.readUInt32LE(5)).toBe(0);
    expect(reqData[9]).toBe(0);
    expect(reqData[10]).toBe(0);

    // Tag echo, then a tagged response: now=42 + one temperature entry.
    const sent = Buffer.alloc(10);
    sent[0] = 0x06;
    Buffer.from('11223344', 'hex').copy(sent, 2);
    directMessagesFeature.handle(0x06, sent, ctx);

    const respBody = Buffer.alloc(4 + 2 + 6);
    respBody.writeUInt32LE(42, 0);
    respBody[4] = 1;
    respBody[5] = 0x67;
    respBody.writeInt16BE(200, 6);
    respBody.writeInt16BE(255, 8);
    respBody.writeInt16BE(225, 10);
    const resp = Buffer.alloc(6 + respBody.length);
    resp[0] = PUSH.BINARY_RESPONSE;
    Buffer.from('11223344', 'hex').copy(resp, 2);
    respBody.copy(resp, 6);
    repeaterAdminFeature.handle(PUSH.BINARY_RESPONSE, resp, ctx);

    const res = await p;
    expect(res.nowUnix).toBe(42);
    expect(res.series[0]).toMatchObject({ channel: 1, name: 'Temperature', min: 20, max: 25.5, avg: 22.5 });
  });
});

describe('repeaterAdmin: repeaterSendCli options — timeout + abort', () => {
  it('honours a per-call timeoutMs and clears the pendingCli slot', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const p = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 10 });
    await expect(p).rejects.toThrow(/timed out after 10ms/);
    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(false);
  });

  it('leaves the DM FIFO entry in place after a timeout', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const p = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 10 });
    await expect(p).rejects.toThrow(/timed out/);
    // A RESP_SENT may still be in flight; popping the entry here would
    // mis-attribute the next real DM's 'sent' event.
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(1);
    resetDmState(ctx, 'cleanup');
  });

  it('rejects immediately on an already-aborted signal, writing nothing', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const ac = new AbortController();
    ac.abort();
    await expect(repeaterSendCli(ctx, `c:${PK}`, 'ver', { signal: ac.signal })).rejects.toThrow();
    expect(writes).toHaveLength(0);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);
    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(false);
  });

  it('rejects with signal.reason when aborted after the send', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const ac = new AbortController();
    const reason = new Error('repeater switched');
    const p = repeaterSendCli(ctx, `c:${PK}`, 'ver', { signal: ac.signal });
    await flush();
    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(true);

    ac.abort(reason);

    await expect(p).rejects.toBe(reason);
    // Awaiter dropped so the next command can use the slot; FIFO untouched.
    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(false);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(1);
    resetDmState(ctx, 'cleanup');
  });

  it('defaults to a 30s reply wait when no timeoutMs is given', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const p = repeaterSendCli(ctx, `c:${PK}`, 'ver');
    await flush();
    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(true);
    // Settle it so the 30s timer doesn't hold the suite open.
    directMessagesFeature.handle(0x10, cliReplyFrame(PREFIX, 'v1.2.3'), ctx);
    await expect(p).resolves.toBe('v1.2.3');
  });

  it('rejects the promise (not just throws) when the write fails', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);
    ctx.writeFrame = async () => {
      throw new Error('transport down');
    };

    await expect(repeaterSendCli(ctx, `c:${PK}`, 'ver')).rejects.toThrow(/transport down/);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);
    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(false);
  });
});

describe('repeaterAdmin: repeaterSendCli settles without unhandled rejections', () => {
  // A real BLE GATT write / serial drain takes milliseconds to complete. The
  // awaiter promise must be in the caller's hands before that write settles —
  // if the send path awaits the write first, an abort / supersede / short
  // timeout landing inside that window rejects a promise nothing is holding
  // yet, which Node reports as an unhandled rejection (fatal in the consumer's
  // process under the default --unhandled-rejections=throw).
  function slowWrite(ctx: FeatureContext, writes: Buffer[], ms: number): void {
    ctx.writeFrame = (frame: Buffer) =>
      new Promise<void>((resolve) => {
        writes.push(frame);
        setTimeout(resolve, ms);
      });
  }

  // Run `fn` with a process-level unhandledRejection probe attached, and hand
  // back everything Node reported while it ran.
  async function unhandledDuring(fn: () => Promise<void>): Promise<unknown[]> {
    const seen: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      seen.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await fn();
      await flush();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    return seen;
  }

  it('an abort landing while the write is in flight is not an unhandled rejection', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);
    slowWrite(ctx, writes, 20);

    const ac = new AbortController();
    const reason = new Error('user cancelled');
    const seen = await unhandledDuring(async () => {
      const p = repeaterSendCli(ctx, `c:${PK}`, 'ver', { signal: ac.signal });
      ac.abort(reason); // the console's Cancel button, mid-write
      await expect(p).rejects.toBe(reason);
    });

    expect(seen).toEqual([]);
    resetDmState(ctx, 'cleanup');
  });

  it('a supersede landing while the write is in flight is not an unhandled rejection', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { ctx, state, writes } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);
    slowWrite(ctx, writes, 20);

    const seen = await unhandledDuring(async () => {
      const first = repeaterSendCli(ctx, `c:${PK}`, 'ver');
      const second = repeaterSendCli(ctx, `c:${PK}`, 'time'); // supersedes mid-write
      await expect(first).rejects.toThrow(/superseded/);
      pastStaleReplyGuard();
      directMessagesFeature.handle(0x10, cliReplyFrame(PREFIX, '1700000000'), ctx);
      await expect(second).resolves.toBe('1700000000');
    });

    expect(seen).toEqual([]);
    resetDmState(ctx, 'cleanup');
  });

  it('a timeout expiring while the write is in flight is not an unhandled rejection', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);
    slowWrite(ctx, writes, 30);

    const seen = await unhandledDuring(async () => {
      const p = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 5 });
      await expect(p).rejects.toThrow(/timed out after 5ms/);
    });

    expect(seen).toEqual([]);
    resetDmState(ctx, 'cleanup');
  });
});

describe('repeaterAdmin: repeaterSendCli supersede/identity race', () => {
  it("a superseded command's late write failure leaves the newer awaiter in place", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { ctx, state, writes } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);
    // The first write hangs until we fail it; every later write succeeds.
    let writeCalls = 0;
    let failFirstWrite = (_err: Error): void => {};
    ctx.writeFrame = (frame: Buffer) => {
      writes.push(frame);
      writeCalls += 1;
      if (writeCalls > 1) return Promise.resolve();
      return new Promise<void>((_resolve, reject) => {
        failFirstWrite = reject;
      });
    };

    const first = repeaterSendCli(ctx, `c:${PK}`, 'ver');
    const firstEntry = ctx.rt.adminCorr.pendingCli.get(PREFIX);
    const second = repeaterSendCli(ctx, `c:${PK}`, 'time');
    const secondEntry = ctx.rt.adminCorr.pendingCli.get(PREFIX);
    expect(secondEntry).toBeDefined();
    expect(secondEntry).not.toBe(firstEntry);
    await expect(first).rejects.toThrow(/superseded/);

    // The superseded command's write now fails, long after the newer command
    // took the slot. Its cleanup must evict only its OWN entry — deleting by
    // prefix would silently drop the live one, whose reply would then land on
    // cliUnmatched and whose caller would time out.
    failFirstWrite(new Error('transport down'));
    await flush();
    expect(ctx.rt.adminCorr.pendingCli.get(PREFIX)).toBe(secondEntry);

    pastStaleReplyGuard();
    directMessagesFeature.handle(0x10, cliReplyFrame(PREFIX, '1700000000'), ctx);
    await expect(second).resolves.toBe('1700000000');
    resetDmState(ctx, 'cleanup');
  });

  it('a fire-and-forget timing out leaves a concurrent reply-expecting awaiter in place', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const fire = repeaterSendCli(ctx, `c:${PK}`, 'reboot', { expectReply: false, timeoutMs: 10 });
    const ask = repeaterSendCli(ctx, `c:${PK}`, 'ver');
    const askEntry = ctx.rt.adminCorr.pendingCli.get(PREFIX);
    expect(askEntry).toBeDefined();

    // The fire-and-forget owns no pendingCli entry, so its timer firing must
    // not clear the slot the reply-expecting command is holding.
    await expect(fire).rejects.toThrow(/send was not confirmed/);
    expect(ctx.rt.adminCorr.pendingCli.get(PREFIX)).toBe(askEntry);

    directMessagesFeature.handle(0x10, cliReplyFrame(PREFIX, 'v1.2.3'), ctx);
    await expect(ask).resolves.toBe('v1.2.3');
    resetDmState(ctx, 'cleanup');
  });
});

describe('repeaterAdmin: repeaterSendCli expectReply:false', () => {
  it('registers no pendingCli awaiter and still writes the CLI_DATA DM', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const p = repeaterSendCli(ctx, `c:${PK}`, 'reboot', { expectReply: false });
    await flush();

    expect(ctx.rt.adminCorr.pendingCli.size).toBe(0);
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe(0x02); // CMD_SEND_TXT_MSG
    expect(writes[0][1]).toBe(TXT_TYPE.CLI_DATA);
    expect(writes[0].subarray(13).toString('utf8')).toBe('reboot');
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(1);

    directMessagesFeature.handle(0x06, sentTag('00000000'), ctx);
    await expect(p).resolves.toBe('');
  });

  it('does not consume the pendingCli slot a concurrent command needs', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const fire = repeaterSendCli(ctx, `c:${PK}`, 'clkreboot', { expectReply: false });
    const ask = repeaterSendCli(ctx, `c:${PK}`, 'ver');
    await flush();

    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(true);

    directMessagesFeature.handle(0x06, sentTag('00000000'), ctx); // pops the fire-and-forget
    await expect(fire).resolves.toBe('');

    directMessagesFeature.handle(0x10, cliReplyFrame(PREFIX, 'v1.2.3'), ctx);
    await expect(ask).resolves.toBe('v1.2.3');
  });

  it('rejects when the send is never confirmed within the timeout', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const p = repeaterSendCli(ctx, `c:${PK}`, 'poweroff', { expectReply: false, timeoutMs: 10 });
    await expect(p).rejects.toThrow(/send was not confirmed after 10ms/);
    expect(ctx.rt.adminCorr.pendingCli.size).toBe(0);
    resetDmState(ctx, 'cleanup');
  });

  it('is abortable before the send is confirmed', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const ac = new AbortController();
    const reason = new Error('user cancelled');
    const p = repeaterSendCli(ctx, `c:${PK}`, 'start ota', { expectReply: false, signal: ac.signal });
    await flush();
    ac.abort(reason);

    await expect(p).rejects.toBe(reason);
    resetDmState(ctx, 'cleanup');
  });

  // A fire-and-forget send registers no pendingCli entry, so resetAdmin has
  // nothing to reject on its behalf — the DM send FIFO is the only thing that
  // knows the send died. Both definite-failure paths must settle it with the
  // real reason instead of letting it wait out the full timeout and then
  // reject with a misleading "not confirmed" message.
  it('rejects with the disconnect reason when resetDmState tears the send FIFO down', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    // Generous timeout: only the failure itself may settle this promise.
    const p = repeaterSendCli(ctx, `c:${PK}`, 'reboot', { expectReply: false, timeoutMs: 60_000 });
    await flush();

    resetDmState(ctx, 'transport disconnected');
    await expect(p).rejects.toThrow(/transport disconnected/);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);
  });

  it('rejects with the radio-rejection reason when failOldestDmSend drops the send', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const p = repeaterSendCli(ctx, `c:${PK}`, 'poweroff', { expectReply: false, timeoutMs: 60_000 });
    await flush();

    failOldestDmSend(ctx, 'radio rejected send');
    await expect(p).rejects.toThrow(/radio rejected send/);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);
  });

  it('reports on cliSendState even after the promise has already resolved', async () => {
    const { ctx, state, events } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);
    const seen: Array<{ id: string; contactKey: string; state: string }> = [];
    events.on('cliSendState', (e) => seen.push({ id: e.id, contactKey: e.contactKey, state: e.state }));

    const p = repeaterSendCli(ctx, `c:${PK}`, 'reboot', { expectReply: false });
    await flush();
    directMessagesFeature.handle(0x06, sentTag('deadbeef'), ctx);
    await expect(p).resolves.toBe('');

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ contactKey: `c:${PK}`, state: 'sent' });
    expect(seen[0].id.startsWith('cli-')).toBe(true);

    // A late ACK still reports — the stronger signal arrives after the resolve.
    directMessagesFeature.handle(
      0x82,
      Buffer.concat([Buffer.from([0x82]), Buffer.from('deadbeef', 'hex'), Buffer.alloc(4)]),
      ctx,
    );
    expect(seen.map((s) => s.state)).toEqual(['sent', 'ack']);
  });
});

// A reply-expecting command also learns of a definite send failure from the
// DM send FIFO (#4): it must reject at once with the radio's reason instead of
// waiting out CLI_REPLY_TIMEOUT_MS and blaming a timeout — but RESP_SENT only
// means the command is on the air, so it must not resolve on that.
describe('repeaterAdmin: repeaterSendCli reply-expecting send failure (#4)', () => {
  it('rejects promptly with the radio error when the send gets RESP_ERR', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    // Generous timeout: only the failure itself may settle this promise.
    const p = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await flush();
    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(true);

    failOldestDmSend(ctx, new ProtocolError(ERR_CODE.NOT_FOUND, 'radio rejected send: NOT_FOUND (0x02)'));
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProtocolError);
    expect((err as ProtocolError).errorCode).toBe(ERR_CODE.NOT_FOUND);
    expect((err as Error).message).toBe(
      'CLI send failed: radio rejected send: NOT_FOUND (0x02) (repeater is not in the radio contacts)',
    );
    // The per-repeater slot is free again, and the queue entry is gone.
    expect(ctx.rt.adminCorr.pendingCli.size).toBe(0);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);
    // The command never left the radio, so no late reply is owed.
    expect(ctx.rt.adminCorr.staleCli.has(PREFIX)).toBe(false);
  });

  it('names TABLE_FULL and keeps a bare RESP_ERR a ProtocolError', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const full = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await flush();
    failOldestDmSend(ctx, new ProtocolError(ERR_CODE.TABLE_FULL, 'radio rejected send: TABLE_FULL (0x03)'));
    await expect(full).rejects.toThrow(/TABLE_FULL \(0x03\) \(radio could not queue the send\)$/);

    const bare = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await flush();
    failOldestDmSend(ctx, new ProtocolError(undefined, 'radio rejected send: no error code'));
    const err = await bare.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProtocolError);
    expect((err as ProtocolError).errorCode).toBeUndefined();
    expect((err as Error).message).toBe('CLI send failed: radio rejected send: no error code');
  });

  it('a following command is answered normally after the failure', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const failed = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await flush();
    failOldestDmSend(ctx, 'radio rejected send');
    await expect(failed).rejects.toThrow('CLI send failed: radio rejected send');

    // No stale reply is owed, so even an instant answer goes to the new command.
    const next = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await flush();
    directMessagesFeature.handle(0x06, sentTag('00000000'), ctx);
    directMessagesFeature.handle(0x10, cliReplyFrame(PREFIX, 'v1.2.3'), ctx);
    await expect(next).resolves.toBe('v1.2.3');
  });

  it('does not resolve on RESP_SENT — only the CLI reply resolves it', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    let settled = false;
    const p = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 60_000 });
    p.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await flush();

    directMessagesFeature.handle(0x06, sentTag('00000000'), ctx);
    await flush();
    expect(settled).toBe(false);
    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(true);

    directMessagesFeature.handle(0x10, cliReplyFrame(PREFIX, 'v1.2.3'), ctx);
    await expect(p).resolves.toBe('v1.2.3');
  });

  it('rejects with the disconnect reason when resetDmState tears the send FIFO down', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const p = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await flush();

    resetDmState(ctx, 'transport disconnected');
    await expect(p).rejects.toThrow('CLI send failed: transport disconnected');
    expect(ctx.rt.adminCorr.pendingCli.size).toBe(0);
  });

  // Past the RESP_SENT wait, a RESP_ERR the tombstone drops can't be told apart
  // from the late answer of another command (one that timed out and left no
  // waiter), so it settles nothing: the command keeps waiting for its reply.
  it("a late RESP_ERR on the send's tombstone does not reject it", async () => {
    vi.useFakeTimers();
    const { ctx, state, events } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);
    const phases: string[] = [];
    events.on('cliSendState', (e) => phases.push(e.state));

    const p = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS + 100); // RESP_SENT lost: tombstone
    expect(ctx.rt.dm.dmSendQueue[0]?.tombstone).toBe(true);

    failOldestDmSend(ctx, new ProtocolError(ERR_CODE.NOT_FOUND, 'radio rejected send: NOT_FOUND (0x02)'));
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0); // the tombstone consumed it
    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(true);
    expect(phases).toEqual([]);

    directMessagesFeature.handle(0x10, cliReplyFrame(PREFIX, 'v1.2.3'), ctx);
    await expect(p).resolves.toBe('v1.2.3');
  });

  it('a disconnect with the send a tombstone rejects with the plain disconnect reason', async () => {
    vi.useFakeTimers();
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const p = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 60_000 });
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS + 100);
    expect(ctx.rt.dm.dmSendQueue[0]?.tombstone).toBe(true);

    resetDmState(ctx, 'transport disconnected');
    resetAdmin(ctx, 'transport disconnected');
    await expect(p).rejects.toThrow(/^transport disconnected$/);
    expect(ctx.rt.adminCorr.pendingCli.size).toBe(0);
  });

  it('reports no failure on disconnect for a tombstoned send that already got its reply', async () => {
    vi.useFakeTimers();
    const { ctx, state, events } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);
    const phases: string[] = [];
    events.on('cliSendState', (e) => phases.push(e.state));

    const p = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS + 100);
    expect(ctx.rt.dm.dmSendQueue[0]?.tombstone).toBe(true);
    directMessagesFeature.handle(0x10, cliReplyFrame(PREFIX, 'v1.2.3'), ctx);
    await expect(p).resolves.toBe('v1.2.3');

    resetDmState(ctx, 'transport disconnected');
    expect(phases).toEqual([]);
  });

  it('a late RESP_SENT on the tombstone leaves the reply wait running', async () => {
    vi.useFakeTimers();
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const p = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS + 100);
    directMessagesFeature.handle(0x06, sentTag('00000000'), ctx); // dropped by the tombstone
    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(true);

    directMessagesFeature.handle(0x10, cliReplyFrame(PREFIX, 'v1.2.3'), ctx);
    await expect(p).resolves.toBe('v1.2.3');
  });

  it("a cliSendState listener retrying on 'failed' does not supersede the failed command", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { ctx, state, events } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    let retry: Promise<string> | undefined;
    events.on('cliSendState', (e) => {
      if (e.state === 'failed' && !retry) retry = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 60_000 });
    });

    const first = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await flush();
    failOldestDmSend(ctx, new ProtocolError(ERR_CODE.TABLE_FULL, 'radio rejected send: TABLE_FULL (0x03)'));

    const err = await first.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProtocolError);
    expect((err as Error).message).toMatch(/^CLI send failed: radio rejected send: TABLE_FULL/);
    // The refused command owes no reply, so the retry's instant answer is its own.
    expect(ctx.rt.adminCorr.staleCli.has(PREFIX)).toBe(false);
    expect(retry).toBeDefined();
    directMessagesFeature.handle(0x06, sentTag('00000000'), ctx);
    directMessagesFeature.handle(0x10, cliReplyFrame(PREFIX, 'v1.2.3'), ctx);
    await expect(retry).resolves.toBe('v1.2.3');
  });

  it('a failure after RESP_SENT has nothing left to fail: the reply wait continues', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    registerAdminHooks(ctx);

    const p = repeaterSendCli(ctx, `c:${PK}`, 'ver', { timeoutMs: 60_000 });
    await flush();
    directMessagesFeature.handle(0x06, sentTag('00000000'), ctx);
    // A RESP_ERR now belongs to no CLI send — the queue is empty.
    failOldestDmSend(ctx, 'radio rejected send');
    await flush();
    expect(ctx.rt.adminCorr.pendingCli.has(PREFIX)).toBe(true);

    directMessagesFeature.handle(0x10, cliReplyFrame(PREFIX, 'v1.2.3'), ctx);
    await expect(p).resolves.toBe('v1.2.3');
  });
});

describe('repeaterAdmin: a late CLI reply is not given to the next command (#55)', () => {
  // Firmware CLI replies carry no request tag; replies are matched to whatever
  // command is pending for the sender. These tests drive the wall clock and
  // the reply timers together.
  function setup() {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const h = makeCtx();
    addContact(h.state, { kind: 'repeater' });
    registerAdminHooks(h.ctx);
    const unmatched: Array<{ body: string; stale?: boolean }> = [];
    h.events.on('cliUnmatched', (e) => unmatched.push({ body: e.body, stale: e.stale }));
    const reply = (body: string): void => {
      directMessagesFeature.handle(0x10, cliReplyFrame(PREFIX, body), h.ctx);
    };
    return { ...h, unmatched, reply };
  }

  /** Send `ver` and let it time out at the default 30 s. */
  async function timeOutVer(ctx: FeatureContext): Promise<void> {
    const ver = repeaterSendCli(ctx, `c:${PK}`, 'ver');
    const settled = expect(ver).rejects.toThrow('CLI command timed out after 30000ms');
    await vi.advanceTimersByTimeAsync(30_000);
    await settled;
  }

  it("the issue's timeline: the stale reply is diverted and the new command gets its real answer", async () => {
    const { ctx, unmatched, reply } = setup();

    await timeOutVer(ctx); // t = 30.0 s
    await vi.advanceTimersByTimeAsync(10_300); // t = 40.3 s
    const getName = repeaterSendCli(ctx, `c:${PK}`, 'get name');
    let resolved: string | undefined;
    void getName.then((v) => {
      resolved = v;
    });

    await vi.advanceTimersByTimeAsync(300); // t = 40.6 s: the late `ver` reply
    reply('MeshCore v1.17.0');
    await vi.advanceTimersByTimeAsync(0);
    expect(resolved).toBeUndefined();
    expect(unmatched).toEqual([{ body: 'MeshCore v1.17.0', stale: true }]);

    await vi.advanceTimersByTimeAsync(300); // t = 40.9 s: the real answer
    reply('> Repeater-1');
    await expect(getName).resolves.toBe('> Repeater-1');
    expect(unmatched).toHaveLength(1);
    expect(ctx.rt.adminCorr.staleCli.size).toBe(0);
    resetDmState(ctx, 'cleanup');
  });

  it('a late reply with nothing pending goes to cliUnmatched flagged stale and settles the debt', async () => {
    const { ctx, unmatched, reply } = setup();

    await timeOutVer(ctx);
    await vi.advanceTimersByTimeAsync(10_000);
    reply('MeshCore v1.17.0');
    expect(unmatched).toEqual([{ body: 'MeshCore v1.17.0', stale: true }]);
    expect(ctx.rt.adminCorr.pendingCli.size).toBe(0);
    expect(ctx.rt.adminCorr.staleCli.size).toBe(0);

    // The debt is paid, so even an implausibly quick reply to the next command
    // is its answer again.
    const next = repeaterSendCli(ctx, `c:${PK}`, 'get name');
    await vi.advanceTimersByTimeAsync(50);
    reply('> Repeater-1');
    await expect(next).resolves.toBe('> Repeater-1');
    expect(unmatched).toHaveLength(1);
    resetDmState(ctx, 'cleanup');
  });

  it('a normal reply resolves its command, however quick, when nothing is owed', async () => {
    const { ctx, unmatched, reply } = setup();

    const ver = repeaterSendCli(ctx, `c:${PK}`, 'ver');
    await vi.advanceTimersByTimeAsync(10);
    reply('MeshCore v1.17.0');
    await expect(ver).resolves.toBe('MeshCore v1.17.0');
    expect(unmatched).toEqual([]);
    expect(ctx.rt.adminCorr.staleCli.size).toBe(0);
    resetDmState(ctx, 'cleanup');
  });

  it('back-to-back commands without a timeout are unaffected', async () => {
    const { ctx, unmatched, reply } = setup();

    for (const [cmd, answer] of [
      ['ver', 'MeshCore v1.17.0'],
      ['get name', '> Repeater-1'],
      ['get radio', '> 910.525,62.5,7,5'],
    ]) {
      const p = repeaterSendCli(ctx, `c:${PK}`, cmd);
      await vi.advanceTimersByTimeAsync(5);
      reply(answer);
      await expect(p).resolves.toBe(answer);
    }
    expect(unmatched).toEqual([]);
    expect(ctx.rt.adminCorr.staleCli.size).toBe(0);
    resetDmState(ctx, 'cleanup');
  });

  it('a superseded command owes its reply too', async () => {
    const { ctx, unmatched, reply } = setup();

    const ver = repeaterSendCli(ctx, `c:${PK}`, 'ver');
    const verSettled = expect(ver).rejects.toThrow(/superseded/);
    await vi.advanceTimersByTimeAsync(2_000);
    const time = repeaterSendCli(ctx, `c:${PK}`, 'clock');
    await verSettled;

    await vi.advanceTimersByTimeAsync(200);
    reply('MeshCore v1.17.0'); // `ver`'s answer
    await vi.advanceTimersByTimeAsync(700);
    reply('06:12 - 29/11/2026 UTC');
    await expect(time).resolves.toBe('06:12 - 29/11/2026 UTC');
    expect(unmatched).toEqual([{ body: 'MeshCore v1.17.0', stale: true }]);
    resetDmState(ctx, 'cleanup');
  });

  it('an aborted command owes its reply too', async () => {
    const { ctx, unmatched, reply } = setup();

    const ac = new AbortController();
    const ver = repeaterSendCli(ctx, `c:${PK}`, 'ver', { signal: ac.signal });
    ac.abort(new Error('cancelled'));
    await expect(ver).rejects.toThrow('cancelled');

    const next = repeaterSendCli(ctx, `c:${PK}`, 'get name');
    await vi.advanceTimersByTimeAsync(100);
    reply('MeshCore v1.17.0');
    await vi.advanceTimersByTimeAsync(600);
    reply('> Repeater-1');
    await expect(next).resolves.toBe('> Repeater-1');
    expect(unmatched).toEqual([{ body: 'MeshCore v1.17.0', stale: true }]);
    resetDmState(ctx, 'cleanup');
  });

  it('past the guard a reply is taken as the answer; if it was the late one, the real answer is flagged stale', async () => {
    const { ctx, unmatched, reply } = setup();

    await timeOutVer(ctx);
    const getName = repeaterSendCli(ctx, `c:${PK}`, 'get name');
    // 500 ms is the repeater default: a reply this late could be either.
    await vi.advanceTimersByTimeAsync(500);
    reply('MeshCore v1.17.0');
    await expect(getName).resolves.toBe('MeshCore v1.17.0');
    await vi.advanceTimersByTimeAsync(400);
    reply('> Repeater-1');
    expect(unmatched).toEqual([{ body: '> Repeater-1', stale: true }]);
    resetDmState(ctx, 'cleanup');
  });

  it('staleReplyGuardMs widens the guard, and 0 turns it off', async () => {
    const { ctx, unmatched, reply } = setup();

    await timeOutVer(ctx);
    const wide = repeaterSendCli(ctx, `c:${PK}`, 'get name', { staleReplyGuardMs: 5_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    reply('MeshCore v1.17.0');
    await vi.advanceTimersByTimeAsync(3_000);
    reply('> Repeater-1');
    await expect(wide).resolves.toBe('> Repeater-1');
    expect(unmatched).toEqual([{ body: 'MeshCore v1.17.0', stale: true }]);

    await timeOutVer(ctx);
    const off = repeaterSendCli(ctx, `c:${PK}`, 'get name', { staleReplyGuardMs: 0 });
    await vi.advanceTimersByTimeAsync(10);
    reply('MeshCore v1.17.0');
    await expect(off).resolves.toBe('MeshCore v1.17.0');
    resetDmState(ctx, 'cleanup');
  });

  it('the guard follows the contact kind (a room server answers sooner)', async () => {
    const { ctx, state, unmatched, reply } = setup();
    addContact(state, { kind: 'room' });

    await timeOutVer(ctx);
    const next = repeaterSendCli(ctx, `c:${PK}`, 'get name');
    await vi.advanceTimersByTimeAsync(CLI_STALE_REPLY_GUARD_MS.room);
    reply('> Room-1');
    await expect(next).resolves.toBe('> Room-1');
    expect(unmatched).toEqual([]);
    resetDmState(ctx, 'cleanup');
  });

  it(`stops expecting a late reply ${CLI_STALE_REPLY_WINDOW_MS / 1000}s after the command was abandoned`, async () => {
    const { ctx, unmatched, reply } = setup();

    await timeOutVer(ctx);
    await vi.advanceTimersByTimeAsync(CLI_STALE_REPLY_WINDOW_MS);
    const next = repeaterSendCli(ctx, `c:${PK}`, 'get name');
    await vi.advanceTimersByTimeAsync(10);
    reply('> Repeater-1');
    await expect(next).resolves.toBe('> Repeater-1');
    expect(unmatched).toEqual([]);
    expect(ctx.rt.adminCorr.staleCli.size).toBe(0);
    resetDmState(ctx, 'cleanup');
  });

  it('a disconnect forgets owed replies', async () => {
    const { ctx } = setup();

    await timeOutVer(ctx);
    expect(ctx.rt.adminCorr.staleCli.get(PREFIX)?.owed).toBe(1);
    resetAdmin(ctx, 'disconnected');
    expect(ctx.rt.adminCorr.staleCli.size).toBe(0);
    resetDmState(ctx, 'cleanup');
  });

  it('a fire-and-forget send owes nothing', async () => {
    const { ctx } = setup();

    const p = repeaterSendCli(ctx, `c:${PK}`, 'reboot', { expectReply: false, timeoutMs: 100 });
    const settled = expect(p).rejects.toThrow(/not confirmed/);
    await vi.advanceTimersByTimeAsync(100);
    await settled;
    expect(ctx.rt.adminCorr.staleCli.size).toBe(0);
    resetDmState(ctx, 'cleanup');
  });
});
