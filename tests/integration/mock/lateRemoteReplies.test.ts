import {
  handleStatusReq,
  handleTelemetryReq,
  type InProcessTransport,
  type MockRadio,
  PERM_ACL,
  REQ_TYPE,
  type RepeaterNode,
  toHex,
  type World,
} from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import type { MeshCoreSession } from '../../../src/index.js';
import { advanceUntil, type Connected, connect, keyOf, settle, test } from './support/mockRadio';

// A repeater's answer that turns up after the session gave up on it, while a
// newer request to the same repeater is waiting. How the companion firmware
// hands such a reply over decides what the session can do with it
// (companion_radio MyMesh.cpp `onContactResponse`, upstream main):
//
// - binary, anon and telemetry responses carry the request's tag and are only
//   pushed as matched when the tag is the radio's one pending request
//   (`tag == pending_req`); anything else falls through to the unmatched
//   PUSH_BINARY_RESPONSE at the end of the function;
// - status and login responses are matched by the repeater's key only
//   (`memcmp(&pending_status, contact.id.pub_key, 4)`, "legacy matching
//   scheme"), so a late one is pushed as the newer request's
//   STATUS_RESPONSE / LOGIN_SUCCESS. The session sends status requests as
//   binary requests instead (#124), so their replies take the tagged path;
//   logins still go by key;
// - CLI replies are plain contact messages with nothing to match.

const ADMIN_REPLY_TIMEOUT_MS = 20_000;
const CLI_REPLY_TIMEOUT_MS = 30_000;
const ADMIN_PASSWORD = 'hunter2';

interface Tracked<T> {
  settled: boolean;
  value?: T;
  error?: unknown;
}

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

/** The trailing zero bytes firmware's block cipher pads a response with, removed. */
function text(body: Buffer | undefined): string | undefined {
  return body?.toString('utf8').replace(/\0+$/, '');
}

/** A repeater one hop from the radio, already a contact, and the session logged in to it as admin. */
async function loggedIn({
  world,
  radio,
  transport,
}: {
  world: World;
  radio: MockRadio;
  transport: InProcessTransport;
}): Promise<Connected & { hill: RepeaterNode; key: string }> {
  const hill = world.repeater({ name: 'Hilltop', password: ADMIN_PASSWORD });
  world.link(radio, hill, { snr: 9.5, rssi: -72 });
  radio.knows(hill);
  const connected = await connect({ radio, transport });
  const key = keyOf(hill);
  const login = track(connected.session.repeaterLogin(key, ADMIN_PASSWORD));
  await advanceUntil(() => login.settled, { what: 'the admin login' });
  expect(login.value).toMatchObject({ isAdmin: true });
  radio.frameLog.mark('logged in');
  connected.events.clear();
  return { ...connected, hill, key };
}

/** Answer `type` requests with `replies[n]` for the n-th request, each `delayMs[n]` late. */
function scriptRequests(hill: RepeaterNode, type: number, replies: string[], delayMs: number[]): void {
  let n = 0;
  hill.requestHandlers.set(type, () => {
    const i = n++;
    return { reply: new TextEncoder().encode(replies[i]), delay: delayMs[i] ?? 0 };
  });
}

describe('tag-matched responses', () => {
  test("a timed-out binary request's late response does not answer the next one", async ({ world, radio, transport }) => {
    const { session, key, hill } = await loggedIn({ world, radio, transport });
    scriptRequests(hill, REQ_TYPE.GET_OWNER_INFO, ['first', 'second'], [25_000, 10_000]);
    const req = Buffer.from([REQ_TYPE.GET_OWNER_INFO]);

    const a = track(session.sendBinaryRequest(key, req));
    await settle(ADMIN_REPLY_TIMEOUT_MS);
    expect(a.error).toMatchObject({ message: expect.stringMatching(/timed out/) });

    // B is waiting when A's answer lands (~25 s); B's own comes ~10 s later.
    const b = track(session.sendBinaryRequest(key, req));
    await advanceUntil(() => b.settled, { what: 'the second binary request', timeoutMs: ADMIN_REPLY_TIMEOUT_MS });
    expect(text(b.value)).toBe('second');

    // Both answers reached the radio; A's came through as an unmatched push.
    const pushed = radio.frameLog.ofType('BINARY_RESPONSE', 'out');
    expect(pushed).toHaveLength(2);
    expect(radio).toHavePushed('BINARY_RESPONSE', (f) => text(Buffer.from(f.data)) === 'first');
  });

  // Regression (#73). A newer binary request clears the radio's pending
  // request, but the older one's reply still reaches the session as an
  // unmatched PUSH_BINARY_RESPONSE carrying its RESP_SENT tag. The older
  // request used to be failed as "superseded" when the newer RESP_SENT
  // arrived; it now waits on its tag and gets its answer.
  test('a binary request replaced by a newer one still gets its reply by tag', async ({ world, radio, transport }) => {
    const { session, key, hill } = await loggedIn({ world, radio, transport });
    scriptRequests(hill, REQ_TYPE.GET_OWNER_INFO, ['first', 'second'], [8_000, 0]);
    const req = Buffer.from([REQ_TYPE.GET_OWNER_INFO]);

    const a = track(session.sendBinaryRequest(key, req));
    await settle(2_000);
    const b = track(session.sendBinaryRequest(key, req));
    await advanceUntil(() => a.settled && b.settled, {
      what: 'both binary requests',
      timeoutMs: ADMIN_REPLY_TIMEOUT_MS,
    });
    expect(a.error).toBeUndefined();
    expect(text(a.value)).toBe('first');
    expect(text(b.value)).toBe('second');
  });

  test("a timed-out telemetry request's late response is not reported", async ({ world, radio, transport }) => {
    const { session, key, hill, events } = await loggedIn({ world, radio, transport });
    let n = 0;
    hill.requestHandlers.set(REQ_TYPE.GET_TELEMETRY_DATA, (req, node) => ({
      reply: handleTelemetryReq(req, node),
      delay: n++ === 0 ? 25_000 : 10_000,
    }));

    await expect(session.sendTelemetryReq(key)).resolves.toEqual({ ok: true });
    await settle(ADMIN_REPLY_TIMEOUT_MS);
    expect(events.of('repeaterTelemetry')).toEqual([]);

    await expect(session.sendTelemetryReq(key)).resolves.toEqual({ ok: true });
    await settle(15_000);
    // Only the second request's answer is reported, and only once.
    expect(events.of('repeaterTelemetry')).toEqual([[expect.objectContaining({ contactKey: key })]]);
  });

  // Regression. The admin RESP_SENT queue had the #52 problem that #68 fixed
  // for RESP_OK / RESP_ERR: a send that timed out waiting for RESP_SENT
  // (ADMIN_SENT_TIMEOUT_MS, 5 s) was dropped from the queue, so its late
  // RESP_SENT was credited to the next admin send. A binary request takes its
  // response tag from that RESP_SENT, so it waited on the wrong tag, dropped
  // its own response, and timed out after 20 s. Firmware answers every
  // CMD_SEND_STATUS_REQ / CMD_SEND_BINARY_REQ with RESP_CODE_SENT or RESP_ERR
  // (companion_radio MyMesh.cpp, the CMD_SEND_STATUS_REQ branch), so the
  // RESP_SENT is late, not lost; the timed-out slot now stays queued as a
  // tombstone that drops it.
  test("a timed-out status request's late RESP_SENT does not give the next binary request its tag", async ({
    world,
    radio,
    transport,
  }) => {
    const { session, key, hill } = await loggedIn({ world, radio, transport });
    scriptRequests(hill, REQ_TYPE.GET_OWNER_INFO, ['owner'], [0]);

    // Status requests go out as CMD_SEND_BINARY_REQ carrying GET_STATUS (#124).
    transport.faults.replyTo(
      'SEND_BINARY_REQ',
      { delay: 7_000 },
      (c: { data: Uint8Array }) => c.data[0] === REQ_TYPE.GET_STATUS,
    );
    await expect(session.sendStatusReq(key)).resolves.toEqual({ ok: true });
    await settle(5_000);

    const b = track(session.sendBinaryRequest(key, Buffer.from([REQ_TYPE.GET_OWNER_INFO])));
    await advanceUntil(() => b.settled, { what: 'the binary request', timeoutMs: 25_000 });
    expect(text(b.value)).toBe('owner');
  });
});

// #124: every mesh request clears the radio's pending ones, so with a status
// request sent as CMD_SEND_STATUS_REQ, an earlier request's reply from the
// same node that landed while the status was pending was key-matched as the
// status, its tag stripped: the earlier request timed out and the status
// carried its bytes. As a binary request, the status is matched by tag and the
// earlier reply comes over unmatched under its own tag.
describe('a reply that lands while a status request is pending (#124)', () => {
  test('still answers its own request, and the status is its own', async ({ world, radio, transport }) => {
    const { session, key, hill, events } = await loggedIn({ world, radio, transport });
    scriptRequests(hill, REQ_TYPE.GET_OWNER_INFO, ['owner'], [6_000]);
    const built: string[] = [];
    hill.requestHandlers.set(REQ_TYPE.GET_STATUS, (req, node) => {
      const reply = handleStatusReq(req, node);
      if (!reply) throw new Error('no status reply');
      built.push(toHex(reply));
      return { reply, delay: 9_000 };
    });

    const owner = track(session.sendBinaryRequest(key, Buffer.from([REQ_TYPE.GET_OWNER_INFO])));
    await settle(1_000);
    await expect(session.sendStatusReq(key)).resolves.toEqual({ ok: true });
    await advanceUntil(() => owner.settled && events.of('repeaterStatus').length > 0, {
      what: 'both replies',
      timeoutMs: ADMIN_REPLY_TIMEOUT_MS,
    });

    expect(text(owner.value)).toBe('owner');
    expect(radio).not.toHavePushed('STATUS_RESPONSE');
    const reported = events.of('repeaterStatus').map(([s]) => s.payloadHex);
    expect(reported).toHaveLength(1);
    expect(reported[0].startsWith(built[0])).toBe(true);
  });
});

describe('key-matched responses', () => {
  /** A status request whose snapshot the repeater builds now (its uptime included) and sends `delayMs` late. */
  function scriptStatus(hill: RepeaterNode, delayMs: number[]): string[] {
    const built: string[] = [];
    let n = 0;
    hill.requestHandlers.set(REQ_TYPE.GET_STATUS, (req, node) => {
      const reply = handleStatusReq(req, node);
      if (!reply) throw new Error('no status reply');
      built.push(toHex(reply));
      return { reply, delay: delayMs[n++] ?? 0 };
    });
    return built;
  }

  async function twoStatusRequests(session: MeshCoreSession, key: string): Promise<void> {
    await expect(session.sendStatusReq(key)).resolves.toEqual({ ok: true });
    await settle(9_000);
    await expect(session.sendStatusReq(key)).resolves.toEqual({ ok: true });
    await settle(10_000);
  }

  // Status requests go out as CMD_SEND_BINARY_REQ (#124), so the companion
  // matches their replies by tag, not by key. The first request's late
  // snapshot comes over unmatched under its own tag, which the session dropped
  // when the second request superseded it, so only the newer snapshot is
  // reported. (Sent as CMD_SEND_STATUS_REQ, the late snapshot was key-matched
  // to the second request and reported as its reply.)
  test("a late status snapshot is not reported as the newer request's", async ({ world, radio, transport }) => {
    const { session, key, hill, events } = await loggedIn({ world, radio, transport });
    const built = scriptStatus(hill, [10_000, 5_000]);

    await twoStatusRequests(session, key);

    expect(built).toHaveLength(2);
    expect(radio).not.toHavePushed('STATUS_RESPONSE');
    const reported = events.of('repeaterStatus').map(([s]) => s.payloadHex);
    expect(reported).toHaveLength(1);
    expect(reported[0].startsWith(built[1])).toBe(true);
  });

  // Recorded behaviour. The admin login's success arrives after the session
  // gave up on it, while a second login with a wrong password is pending.
  // Firmware matches login responses by key (`pending_login`), pushes
  // LOGIN_SUCCESS, and the session resolves the wrong-password login as an
  // admin login. Not a session bug: LOGIN_SUCCESS carries the repeater's
  // clock, not anything from the request, and the repeater did log this
  // client in as admin (through the first login), so the session's admin
  // state matches the repeater's ACL. Only the call's result is misleading.
  test("a late login success answers a newer login to the same repeater, whatever that login's password", async ({
    world,
    radio,
    transport,
  }) => {
    const { session, key, hill } = await loggedIn({ world, radio, transport });
    let n = 0;
    hill.loginHook = () => (n++ === 0 ? { permissions: PERM_ACL.ADMIN, delay: '25s' } : null);

    const a = track(session.repeaterLogin(key, ADMIN_PASSWORD));
    await settle(ADMIN_REPLY_TIMEOUT_MS);
    expect(a.error).toMatchObject({ message: expect.stringMatching(/timed out/) });

    const b = track(session.repeaterLogin(key, 'wrong password'));
    await advanceUntil(() => b.settled, { what: 'the second login', timeoutMs: ADMIN_REPLY_TIMEOUT_MS });
    expect(b.value).toMatchObject({ isAdmin: true });
    expect(session.admin.listSessions()).toEqual([expect.objectContaining({ contactKey: key, role: 'admin' })]);
    expect(hill.clients.map((c) => [toHex(c.publicKey), c.permissions & PERM_ACL.ROLE_MASK])).toEqual([
      [toHex(radio.publicKey), PERM_ACL.ADMIN],
    ]);
  });
});

describe('CLI replies', () => {
  test('a late reply that lands inside the stale-reply guard goes to cliUnmatched, not the next command', async ({
    world,
    radio,
    transport,
  }) => {
    const { session, key, hill, events } = await loggedIn({ world, radio, transport });
    hill.onCli('ver', { reply: '> late', delay: '35s' });

    const a = track(session.repeaterSendCli(key, 'ver'));
    await settle(CLI_REPLY_TIMEOUT_MS);
    expect(a.error).toMatchObject({ message: expect.stringMatching(/timed out/) });

    // Send B the moment the radio announces the late reply (MSG_WAITING), so
    // the reply reaches the session well inside B's 500 ms guard: firmware
    // waits 600 ms before it answers a CLI command, so B's own answer can't be
    // that quick.
    let b: Tracked<string> | undefined;
    const off = radio.frameLog.on('frame', (e) => {
      if (!b && e.type === 'MSG_WAITING') b = track(session.repeaterSendCli(key, 'get name'));
    });
    await advanceUntil(() => b?.settled === true, { what: 'the second CLI command', timeoutMs: 15_000 });
    off();

    expect(b?.value).toBe('> Hilltop');
    expect(events.of('cliUnmatched')).toEqual([[expect.objectContaining({ body: '> late', stale: true })]]);
  });

  // Recorded behaviour, inherent in the protocol: a CLI reply carries nothing
  // to match it to its command, so a late reply that arrives past the guard is
  // taken as the pending command's answer. The pending command's real answer
  // then goes to cliUnmatched, flagged stale.
  test('a late reply that lands past the guard answers the next command', async ({ world, radio, transport }) => {
    const { session, key, hill, events } = await loggedIn({ world, radio, transport });
    hill.onCli('ver', { reply: '> late', delay: '35s' });
    hill.onCli('get name', { reply: '> Hilltop', delay: '10s' });

    const a = track(session.repeaterSendCli(key, 'ver'));
    await settle(CLI_REPLY_TIMEOUT_MS);
    expect(a.error).toMatchObject({ message: expect.stringMatching(/timed out/) });

    const b = track(session.repeaterSendCli(key, 'get name'));
    await advanceUntil(() => b.settled, { what: 'the second CLI command', timeoutMs: 15_000 });
    expect(b.value).toBe('> late');
    await settle(10_000);
    expect(events.of('cliUnmatched')).toEqual([[expect.objectContaining({ body: '> Hilltop', stale: true })]]);
  });
});
