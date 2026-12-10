import { Buffer } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { probeCompanionCli } from '../../src/features/companionCli';
import type { ReplyOrderRuntime } from '../../src/features/replyOrder';
import type { Channel } from '../../src/model/types';
import type { LoopbackTransport } from '../../src/ports/transport';
import { MeshCoreSession } from '../../src/session/session';
import { deliver, makeSession } from '../support/harness';

// A waiter that leaves its queue while its reply may still come leaves that
// reply orphaned: nothing is left to drop it, so it goes to whichever waiter
// is oldest. That happens when a waiter marked `replyMaybeTaken` times out (it
// leaves no tombstone) and when a tombstone expires. The session counts these
// orphaned replies, and while one may still come no RESP_ERR or RESP_SENT is
// taken to be surely its waiter's own (#156).

const channel: Channel = {
  key: 'ch:Outbound',
  name: 'Outbound',
  kind: 'public',
  idx: 5,
  secretHex: '00112233445566778899aabbccddeeff',
};

const PK = 'ab'.repeat(32);
const K = `c:${PK}`;
const RESP_OK = Buffer.from([0x00]);
const RESP_ERR_TABLE_FULL = Buffer.from([0x01, 0x03]);
const RESP_SENT = 0x06;
const currTime = (epoch: number): Buffer =>
  Buffer.from([0x09, epoch & 0xff, (epoch >>> 8) & 0xff, (epoch >>> 16) & 0xff, (epoch >>> 24) & 0xff]);
const CMD_SEND_BINARY_REQ = 0x32;

function sentReply(tag: number): Buffer {
  const f = Buffer.alloc(10);
  f[0] = RESP_SENT;
  f.writeUInt32LE(tag, 2);
  return f;
}

/** Tracks whether a promise has settled yet, and how. */
function track<T>(p: Promise<T>): { settled: boolean; value?: T; error?: unknown } {
  const s: { settled: boolean; value?: T; error?: unknown } = { settled: false };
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

describe('orphaned replies (#156)', () => {
  let session: MeshCoreSession;
  let transport: LoopbackTransport;
  const order = (): ReplyOrderRuntime => (session as unknown as { rt: { replyOrder: ReplyOrderRuntime } }).rt.replyOrder;

  beforeEach(() => {
    vi.useFakeTimers();
    // Skip the connect handshake: its own unanswered requests would time out
    // into tombstones of their own.
    vi.spyOn(MeshCoreSession.prototype as unknown as { handshake: () => Promise<void> }, 'handshake').mockResolvedValue(
      undefined,
    );
    ({ session, transport } = makeSession());
    transport.setState('connected');
    session.state.setChannels([channel]);
    session.state.upsertContact({ key: K, publicKeyHex: PK, name: 'Hilltop', kind: 'repeater' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function send(text: string) {
    const p = session.sendChannelText(channel.key, text);
    await vi.advanceTimersByTimeAsync(0);
    return { p, state: track(p) };
  }

  async function subscribe() {
    const p = session.subscribeTelemetry(K, { minDeltas: [{ channel: 1, type: 116, delta: 0.05 }] });
    const state = track(p);
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.sent.at(-1)?.[0]).toBe(CMD_SEND_BINARY_REQ);
    return state;
  }

  /** Channel send A times out into a tombstone, B is written, and A's late
   *  RESP_OK is dropped by the tombstone, marking B `replyMaybeTaken`. B then
   *  times out too, leaving no tombstone. */
  async function markedWaiterTimesOut() {
    const { p: a } = await send('a');
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await a).timedOut).toBe(true);
    const { p: b } = await send('b');
    deliver(transport, RESP_OK); // A's late answer, dropped
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await b).timedOut).toBe(true);
  }

  it("counts a marked waiter's reply as orphaned when it times out, so its late RESP_ERR is not in step", async () => {
    await markedWaiterTimesOut();
    expect(order().orphanedReplies).toBe(1);

    const sub = await subscribe();
    const before = order().sentDisturbances;
    // B's late answer lands on the SUBSCRIBE, the newest command. The session
    // can't tell it isn't the SUBSCRIBE's own, but it no longer counts it as
    // in step.
    deliver(transport, RESP_ERR_TABLE_FULL);
    await vi.advanceTimersByTimeAsync(0);
    expect(sub.error).toMatchObject({ name: 'ProtocolError', errorCode: 0x03 });
    expect(order().sentDisturbances).toBeGreaterThan(before);

    // The SUBSCRIBE's own RESP_SENT then finds no waiter: the orphaned reply
    // has come and gone.
    deliver(transport, sentReply(0x6a000001));
    expect(order().orphanedReplies).toBe(0);
  });

  it("counts an expired ack tombstone's reply as orphaned", async () => {
    const { p: a } = await send('a');
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await a).timedOut).toBe(true);
    const before = order().sentDisturbances;
    await vi.advanceTimersByTimeAsync(5_000); // the tombstone expires
    expect(order().orphanedReplies).toBe(1);
    expect(order().sentDisturbances).toBeGreaterThan(before);

    // A's very late RESP_ERR fails the SUBSCRIBE, but not in step.
    const sub = await subscribe();
    const atWrite = order().sentDisturbances;
    deliver(transport, RESP_ERR_TABLE_FULL);
    await vi.advanceTimersByTimeAsync(0);
    expect(sub.error).toMatchObject({ name: 'ProtocolError' });
    expect(order().sentDisturbances).toBeGreaterThan(atWrite);
  });

  it('takes a refusal to the newest command as in step again once the orphaned reply has come', async () => {
    await markedWaiterTimesOut();
    deliver(transport, RESP_ERR_TABLE_FULL); // B's late answer, with no waiter
    expect(order().orphanedReplies).toBe(0);

    const sub = await subscribe();
    const before = order().sentDisturbances;
    deliver(transport, RESP_ERR_TABLE_FULL);
    await vi.advanceTimersByTimeAsync(0);
    expect(sub.error).toMatchObject({ name: 'ProtocolError' });
    expect(order().sentDisturbances).toBe(before);
  });

  it('counts a RESP_SENT as a disturbance while an orphaned reply may still come', async () => {
    await markedWaiterTimesOut();
    const sub = await subscribe();
    const before = order().sentDisturbances;
    // Credited to the SUBSCRIBE, but it may be an orphaned send's.
    deliver(transport, sentReply(0x6a000001));
    expect(order().sentDisturbances).toBeGreaterThan(before);
    expect(order().orphanedReplies).toBe(1);
    expect(sub.settled).toBe(false);
  });

  it('counts down for an unclaimed RESP_OK, and not past zero', async () => {
    await markedWaiterTimesOut();
    deliver(transport, RESP_OK);
    expect(order().orphanedReplies).toBe(0);
    deliver(transport, RESP_OK);
    expect(order().orphanedReplies).toBe(0);
  });

  it("does not count down for a path discovery's late RESP_SENT that clears its tombstone", async () => {
    await markedWaiterTimesOut();
    const discovery = track(session.sendPathDiscoveryReq(K));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(discovery.error).toMatchObject({ name: 'ProtocolTimeoutError' });
    // Its own late RESP_SENT clears its tombstone; it is not an orphaned one.
    deliver(transport, sentReply(0x01020304));
    expect(order().orphanedReplies).toBe(1);
  });

  it("counts the displaced reply when a path discovery's late RESP_SENT is passed on to a send", async () => {
    const discovery = track(session.sendPathDiscoveryReq(K));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(discovery.error).toMatchObject({ name: 'ProtocolTimeoutError' });
    await session.sendDmText(K, 'hi', 'm1');
    // The discovery's late RESP_SENT clears its tombstone and is credited to
    // the DM too, so the DM's own RESP_SENT is one more than anything waits for.
    deliver(transport, sentReply(0x01020304));
    expect(order().orphanedReplies).toBe(1);
    deliver(transport, sentReply(0x05060708)); // the DM's own
    expect(order().orphanedReplies).toBe(0);
  });

  it('counts an expired lookup tombstone even when releasing the next lookup drops the link', async () => {
    const first = session.getContactByKey(PK);
    const held = session.getContactByKey(PK);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(first).resolves.toBeNull();
    // Writing the held lookup drops the link in the same turn.
    vi.spyOn(transport, 'send').mockImplementationOnce(() => {
      transport.setState('idle');
      return Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(5_000); // the tombstone expires
    await expect(held).resolves.toBeNull();
    expect(order().orphanedReplies).toBe(0);
  });

  /** Start the companion CLI probe (#155) as the handshake does, and return
   *  its tagged reply. */
  async function startCliProbe(): Promise<{ reply: Buffer; waiting: () => boolean }> {
    const internals = session as unknown as {
      ctx: Parameters<typeof probeCompanionCli>[0];
      rt: { link: { firmwareVerCode: number; companionCliProbeWait: unknown } };
    };
    internals.rt.link.firmwareVerCode = 14;
    void probeCompanionCli(internals.ctx);
    await vi.advanceTimersByTimeAsync(0);
    const sent = Buffer.from(transport.sent.at(-1) ?? []);
    expect(sent.subarray(4).toString()).toBe('get ble.name');
    // RESP_CLI_REPLY carrying the command's `XX|` tag.
    const reply = Buffer.concat([Buffer.from([0x1d]), sent.subarray(1, 4), Buffer.from('> MyRadio')]);
    return { reply, waiting: () => internals.rt.link.companionCliProbeWait !== null };
  }

  it("counts the companion CLI probe's reply when a doubtful later answer frees its slot", async () => {
    await markedWaiterTimesOut();
    const probe = await startCliProbe();
    const { p: c } = await send('c');
    // This RESP_OK may be B's orphaned one rather than C's, so the probe's
    // reply may still come: freeing its slot orphans it too.
    deliver(transport, RESP_OK);
    expect((await c).ok).toBe(true);
    expect(probe.waiting()).toBe(false);
    expect(order().orphanedReplies).toBe(2);
  });

  it('does not count a companion CLI probe already answered in the same read', async () => {
    await markedWaiterTimesOut();
    const probe = await startCliProbe();
    const { p: c } = await send('c');
    deliver(transport, probe.reply);
    deliver(transport, RESP_OK);
    expect((await c).ok).toBe(true);
    expect(order().orphanedReplies).toBe(1);
  });

  it('does not let a typed reply passed on by a tombstone free the CLI probe, and counts the displaced reply', async () => {
    const first = track(session.getDeviceTime());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(first.error).toMatchObject({ name: 'ProtocolTimeoutError' });
    const probe = await startCliProbe();
    const second = track(session.getDeviceTime());
    await vi.advanceTimersByTimeAsync(0);
    // The first request's late reply clears its tombstone and goes on to the
    // second. The radio answered the first, written before the probe, so the
    // probe's reply may still come; the second's own reply is now one more
    // than anything waits for.
    deliver(transport, currTime(1_800_000_000));
    await vi.advanceTimersByTimeAsync(0);
    expect(second.settled).toBe(true);
    expect(probe.waiting()).toBe(true);
    expect(order().orphanedReplies).toBe(1);
  });

  it('forgets orphaned replies when the link goes', async () => {
    await markedWaiterTimesOut();
    expect(order().orphanedReplies).toBe(1);
    transport.setState('idle');
    expect(order().orphanedReplies).toBe(0);
  });
});
