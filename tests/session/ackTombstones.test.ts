import { Buffer } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Channel } from '../../src/model/types';
import type { LoopbackTransport } from '../../src/ports/transport';
import { MeshCoreSession } from '../../src/session/session';
import { deliver, makeSession } from '../support/harness';

// RESP_OK / RESP_ERR carry no request id, so the session pairs them with
// commands in write order. A waiter that times out leaves a tombstone in the
// ack FIFO so its late answer is dropped instead of settling the next waiter
// (#52).

const channel: Channel = {
  key: 'ch:Outbound',
  name: 'Outbound',
  kind: 'public',
  idx: 5,
  secretHex: '00112233445566778899aabbccddeeff',
};

const RESP_OK = Buffer.from([0x00]);
const RESP_ERR_ILLEGAL_ARG = Buffer.from([0x01, 0x06]);
const u32le = (n: number): number[] => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
const currTime = (epoch: number): Buffer => Buffer.from([0x09, ...u32le(epoch)]);

/** Tracks whether a promise has settled yet. */
function track(p: Promise<unknown>): { settled: boolean } {
  const s = { settled: false };
  const done = () => {
    s.settled = true;
  };
  p.then(done, done);
  return s;
}

describe('ack FIFO tombstones', () => {
  let session: MeshCoreSession;
  let transport: LoopbackTransport;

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
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** Start a channel send and let its frame reach the transport. */
  async function send(text: string) {
    const p = session.sendChannelText(channel.key, text);
    await vi.advanceTimersByTimeAsync(0);
    return { p, state: track(p) };
  }

  it("does not credit a timed-out send's late RESP_OK to the next send", async () => {
    const { p: a } = await send('a');
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await a).timedOut).toBe(true);

    const { p: b, state: bState } = await send('b');
    deliver(transport, RESP_OK); // A's late answer
    await vi.advanceTimersByTimeAsync(0);
    expect(bState.settled).toBe(false);

    deliver(transport, RESP_ERR_ILLEGAL_ARG); // B's own answer
    const rb = await b;
    expect(rb.ok).toBe(false);
    expect(rb.errorCode).toBe(0x06);

    // The FIFO is back in step: C gets its own answer.
    const { p: c } = await send('c');
    deliver(transport, RESP_OK);
    expect((await c).ok).toBe(true);
  });

  it("does not let a timed-out command's late RESP_ERR reject a pending typed request", async () => {
    const { p: a } = await send('a');
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await a).timedOut).toBe(true);

    const t = session.getDeviceTime();
    const tState = track(t);
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, RESP_ERR_ILLEGAL_ARG); // A's late answer
    await vi.advanceTimersByTimeAsync(0);
    expect(tState.settled).toBe(false);

    deliver(transport, currTime(1_800_000_000));
    await expect(t).resolves.toBe(1_800_000_000);
  });

  it('drops the late RESP_ERR of a timed-out typed request', async () => {
    const t = session.getDeviceTime().catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await t).toBeInstanceOf(Error);

    const { p: b, state: bState } = await send('b');
    deliver(transport, Buffer.from([0x01])); // GET_DEVICE_TIME's late RESP_ERR
    await vi.advanceTimersByTimeAsync(0);
    expect(bState.settled).toBe(false);
    deliver(transport, RESP_OK);
    expect((await b).ok).toBe(true);
  });

  it("clears a typed request's tombstone when its late typed reply arrives", async () => {
    const t = session.getDeviceTime().catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await t).toBeInstanceOf(Error);

    deliver(transport, currTime(1_800_000_000)); // the late typed reply
    const { p: b } = await send('b');
    deliver(transport, RESP_ERR_ILLEGAL_ARG);
    const rb = await b;
    expect(rb.ok).toBe(false);
    expect(rb.errorCode).toBe(0x06);
  });

  it('lets later commands complete once the tombstone of a lost reply expires', async () => {
    const { p: a } = await send('a');
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await a).timedOut).toBe(true);
    // A's answer never comes.
    await vi.advanceTimersByTimeAsync(5_000);

    const { p: b } = await send('b');
    deliver(transport, RESP_OK);
    expect((await b).ok).toBe(true);
  });

  it('does not chain tombstones when a lost reply makes the next command time out', async () => {
    const { p: a } = await send('a');
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await a).timedOut).toBe(true);

    // A's answer was lost, so A's tombstone takes B's answer and B times out.
    const { p: b } = await send('b');
    deliver(transport, RESP_OK);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await b).timedOut).toBe(true);

    // B's answer may have been the one A's tombstone took, so B leaves no
    // tombstone: C, sent straight away, gets its own answer.
    const { p: c } = await send('c');
    deliver(transport, RESP_OK);
    expect((await c).ok).toBe(true);
  });

  it('removes the tombstone of a typed request whose write fails after its timeout', async () => {
    // The write hangs past the 5 s timeout and then fails, so the frame never
    // reached the radio and no late answer is coming for its tombstone.
    vi.spyOn(transport, 'send').mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => setTimeout(() => reject(new Error('write failed')), 6_000)),
    );
    const t = session.getDeviceTime().catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await t).toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(1_000);

    const { p: b } = await send('b');
    deliver(transport, RESP_ERR_ILLEGAL_ARG); // B's own answer, not dropped
    const rb = await b;
    expect(rb.ok).toBe(false);
    expect(rb.errorCode).toBe(0x06);
  });

  it('removes tombstones on disconnect', async () => {
    const { p: a } = await send('a');
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await a).timedOut).toBe(true);

    transport.setState('idle');
    expect((session as unknown as { pendingAcks: unknown[] }).pendingAcks).toHaveLength(0);
  });
});

// A getContactByKey lookup is answered RESP_CONTACT or RESP_ERR NOT_FOUND
// (CMD_GET_CONTACT_BY_KEY in upstream examples/companion_radio/MyMesh.cpp), so
// a lookup that times out leaves a tombstone too. Without it, its late
// NOT_FOUND fails whatever command is waiting next (#102).
describe('getContactByKey tombstones', () => {
  let session: MeshCoreSession;
  let transport: LoopbackTransport;
  const PK_A = 'aa'.repeat(32);
  const PK_B = 'bb'.repeat(32);
  const NOT_FOUND = Buffer.from([0x01, 0x02]);

  function contactFrame(pubkeyHex: string, name: string): Buffer {
    const frame = Buffer.alloc(148);
    frame[0] = 0x03; // RESP_CONTACT
    Buffer.from(pubkeyHex, 'hex').copy(frame, 1);
    frame[33] = 1; // chat
    frame[35] = 0xff;
    Buffer.from(name, 'utf8').copy(frame, 100);
    return frame;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(MeshCoreSession.prototype as unknown as { handshake: () => Promise<void> }, 'handshake').mockResolvedValue(
      undefined,
    );
    ({ session, transport } = makeSession());
    transport.setState('connected');
    session.state.setChannels([channel]);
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

  async function timedOutLookup(pk: string): Promise<void> {
    const lookup = session.getContactByKey(pk);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(lookup).resolves.toBeNull();
  }

  it("does not let a timed-out lookup's late NOT_FOUND fail the next command", async () => {
    await timedOutLookup(PK_A);

    const { p: b, state: bState } = await send('b');
    deliver(transport, NOT_FOUND); // the lookup's late answer
    await vi.advanceTimersByTimeAsync(0);
    expect(bState.settled).toBe(false);

    deliver(transport, RESP_OK); // B's own answer
    expect((await b).ok).toBe(true);
  });

  it("does not let a timed-out lookup's late NOT_FOUND answer a later lookup", async () => {
    await timedOutLookup(PK_A);

    const b = session.getContactByKey(PK_B);
    const bState = track(b);
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, NOT_FOUND); // A's late answer
    await vi.advanceTimersByTimeAsync(0);
    expect(bState.settled).toBe(false);

    deliver(transport, contactFrame(PK_B, 'Bob'));
    expect((await b)?.publicKeyHex).toBe(PK_B);
  });

  it("clears a lookup's tombstone when its late RESP_CONTACT arrives", async () => {
    await timedOutLookup(PK_A);

    deliver(transport, contactFrame(PK_A, 'Alice')); // the late found-answer
    const { p: b } = await send('b');
    deliver(transport, NOT_FOUND); // B's own answer, not dropped
    expect((await b).errorCode).toBe(0x02);
  });

  it('lets later commands get their own RESP_ERR once the tombstone of a lost reply expires', async () => {
    await timedOutLookup(PK_A);
    await vi.advanceTimersByTimeAsync(5_000); // A's answer never comes

    const { p: b } = await send('b');
    deliver(transport, NOT_FOUND);
    expect((await b).errorCode).toBe(0x02);
  });

  it('does not chain lookup tombstones when a lost reply makes the next lookup time out', async () => {
    await timedOutLookup(PK_A);

    // A's answer was lost, so A's tombstone takes B's NOT_FOUND and B times out.
    const b = session.getContactByKey(PK_B);
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, NOT_FOUND);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(b).resolves.toBeNull();

    // B's answer may have been the one A's tombstone took, so B leaves no
    // tombstone: C, sent straight away, gets its own answer.
    const { p: c } = await send('c');
    deliver(transport, NOT_FOUND);
    expect((await c).errorCode).toBe(0x02);
  });

  it('removes the tombstone of a lookup whose write fails after its timeout', async () => {
    vi.spyOn(transport, 'send').mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => setTimeout(() => reject(new Error('write failed')), 6_000)),
    );
    const lookup = session.getContactByKey(PK_A).catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await lookup).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);

    const { p: b } = await send('b');
    deliver(transport, NOT_FOUND); // B's own answer, not dropped
    expect((await b).errorCode).toBe(0x02);
  });

  it('removes lookup tombstones on disconnect', async () => {
    await timedOutLookup(PK_A);

    transport.setState('idle');
    transport.setState('connected');
    const { p: b } = await send('b');
    deliver(transport, NOT_FOUND);
    expect((await b).errorCode).toBe(0x02);
  });

  it('does not let a lookup tombstone take an error a lookup is never answered with', async () => {
    await timedOutLookup(PK_A); // A's answer was lost

    const { p: b } = await send('b');
    deliver(transport, Buffer.from([0x01, 0x03])); // TABLE_FULL: B's, not A's
    expect((await b).errorCode).toBe(0x03);
  });

  it('marks the next waiter in write order, on any queue, when a lookup tombstone drops an error', async () => {
    await timedOutLookup(PK_A);

    const { p: b } = await send('b');
    const c = session.getContactByKey(PK_B);
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, NOT_FOUND); // A's late answer
    deliver(transport, RESP_OK); // B's
    expect((await b).ok).toBe(true);
    // C's answer is late: C times out and must leave a tombstone for it.
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(c).resolves.toBeNull();

    const { p: d, state: dState } = await send('d');
    deliver(transport, NOT_FOUND); // C's late answer
    await vi.advanceTimersByTimeAsync(0);
    expect(dState.settled).toBe(false);
    deliver(transport, RESP_OK);
    expect((await d).ok).toBe(true);
  });

  it('marks a lookup when an ack tombstone drops a NOT_FOUND it could have been answered with', async () => {
    // A send times out and its answer is lost.
    const a = session.sendChannelText(channel.key, 'a');
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await a).timedOut).toBe(true);

    // A's tombstone takes the lookup's NOT_FOUND, so the lookup times out.
    const b = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, NOT_FOUND);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(b).resolves.toBeNull();

    // The lookup's answer may have been the one A's tombstone took, so it
    // leaves no tombstone: C, sent straight away, gets its own answer.
    const { p: c } = await send('c');
    deliver(transport, NOT_FOUND);
    expect((await c).errorCode).toBe(0x02);
  });

  it("keeps a lookup's tombstone when a matching record may be a row of an iteration no walk of ours runs", async () => {
    // A START nobody asked for (or a walk the idle watchdog gave up) leaves an
    // iteration open that the library does not hold lookups for.
    deliver(transport, Buffer.from([0x02, ...u32le(2)])); // RESP_CONTACTS_START
    await timedOutLookup(PK_A);

    deliver(transport, contactFrame(PK_A, 'Alice')); // a walk row, not the lookup's answer
    const { p: b, state: bState } = await send('b');
    deliver(transport, NOT_FOUND); // the lookup's late answer
    await vi.advanceTimersByTimeAsync(0);
    expect(bState.settled).toBe(false);

    deliver(transport, RESP_OK); // B's own answer
    expect((await b).ok).toBe(true);
  });

  /** How many CMD_GET_CONTACT_BY_KEY frames have been written. */
  const lookupsWritten = () => transport.sent.filter((f) => f[0] === 0x1e).length;

  it('holds a same-key retry until the tombstone of a lost answer expires', async () => {
    await timedOutLookup(PK_A); // A's answer was lost

    const retry = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(0);
    expect(lookupsWritten()).toBe(1); // not written while A's tombstone stands
    await vi.advanceTimersByTimeAsync(5_000);
    expect(lookupsWritten()).toBe(2);
    deliver(transport, contactFrame(PK_A, 'Alice')); // the retry's answer
    expect((await retry)?.publicKeyHex).toBe(PK_A);

    const { p: d } = await send('d');
    deliver(transport, NOT_FOUND);
    expect((await d).errorCode).toBe(0x02);
  });

  it("writes a same-key retry once the timed-out lookup's late answer arrives", async () => {
    await timedOutLookup(PK_A);

    const retry = session.getContactByKey(PK_A);
    const retryState = track(retry);
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, contactFrame(PK_A, 'Alice')); // A's late answer
    await vi.advanceTimersByTimeAsync(0);
    expect(retryState.settled).toBe(false);
    expect(lookupsWritten()).toBe(2);
    deliver(transport, contactFrame(PK_A, 'Alice-2')); // the retry's own
    expect((await retry)?.name).toBe('Alice-2');
  });

  it('does not give a same-key retry a stale record or let its NOT_FOUND fail another command', async () => {
    session.state.upsertContact({ key: `c:${PK_A}`, publicKeyHex: PK_A, name: 'Alice', kind: 'chat' });
    await timedOutLookup(PK_A);

    const removal = session.removeContactFromRadio(PK_A);
    const retry = session.getContactByKey(PK_A);
    const { p: s } = await send('s');
    // Replies in write order: A's late record, the removal's OK, the send's
    // OK, then the retry's NOT_FOUND (it is written once A's record lands).
    deliver(transport, contactFrame(PK_A, 'Alice'));
    deliver(transport, RESP_OK);
    deliver(transport, RESP_OK);
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, NOT_FOUND);
    await expect(removal).resolves.toBeUndefined();
    expect((await s).ok).toBe(true);
    await expect(retry).resolves.toBeNull();
  });

  it('does not write a released same-key lookup after stop() in the same turn', async () => {
    const a = session.getContactByKey(PK_A);
    const b = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(0);
    expect(lookupsWritten()).toBe(1);
    deliver(transport, contactFrame(PK_A, 'Alice')); // A's answer releases B
    const written = transport.sent.length;
    session.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.sent.length).toBe(written);
    expect((await a)?.publicKeyHex).toBe(PK_A);
    await expect(b).resolves.toBeNull();
  });

  it('does not mark a held same-key lookup for an error that arrived before it was written', async () => {
    await timedOutLookup(PK_A);

    const retry = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, NOT_FOUND); // A's late answer releases the retry
    await vi.advanceTimersByTimeAsync(0);
    expect(lookupsWritten()).toBe(2);
    // The retry's answer is late: it times out and must leave a tombstone.
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(retry).resolves.toBeNull();

    const { p: d, state: dState } = await send('d');
    deliver(transport, NOT_FOUND); // the retry's late answer
    await vi.advanceTimersByTimeAsync(0);
    expect(dState.settled).toBe(false);
    deliver(transport, RESP_OK);
    expect((await d).ok).toBe(true);
  });

  it('does not write a held same-key lookup after a disconnect during an earlier release', async () => {
    const a = session.getContactByKey(PK_A);
    const b = session.getContactByKey(PK_A);
    const c = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(0);
    expect(lookupsWritten()).toBe(1);
    // The link drops synchronously while B is being written.
    vi.spyOn(transport, 'send').mockImplementationOnce(() => {
      transport.setState('idle');
      return Promise.resolve();
    });
    deliver(transport, contactFrame(PK_A, 'Alice')); // A's answer releases B and C
    await vi.advanceTimersByTimeAsync(0);
    expect((await a)?.publicKeyHex).toBe(PK_A);
    await expect(b).resolves.toBeNull();
    await expect(c).resolves.toBeNull();
    expect(transport.send).toHaveBeenCalledTimes(1); // B only, never C
  });

  it('resolves a held same-key lookup as a miss on disconnect, without writing it', async () => {
    await timedOutLookup(PK_A);

    const retry = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(0);
    transport.setState('idle');
    await expect(retry).resolves.toBeNull();
    expect(lookupsWritten()).toBe(1);
  });
});

// A RESP_CONTACT names its key but not its request, so a lookup and a
// contacts walk never run at the same time (#116): a lookup requested while a
// walk is in flight or queued is written once it is over, and a walk waits
// while a lookup or its tombstone is queued.
describe('getContactByKey lookups and contacts walks', () => {
  let session: MeshCoreSession;
  let transport: LoopbackTransport;
  const PK_A = 'aa'.repeat(32);
  const PK_B = 'bb'.repeat(32);
  const NOT_FOUND = Buffer.from([0x01, 0x02]);
  const START = (n: number) => Buffer.from([0x02, ...u32le(n)]);
  const END = Buffer.from([0x04, ...u32le(0)]);

  function contactFrame(pubkeyHex: string, name: string): Buffer {
    const frame = Buffer.alloc(148);
    frame[0] = 0x03; // RESP_CONTACT
    Buffer.from(pubkeyHex, 'hex').copy(frame, 1);
    frame[33] = 1; // chat
    frame[35] = 0xff;
    Buffer.from(name, 'utf8').copy(frame, 100);
    return frame;
  }

  const lookupsWritten = () => transport.sent.filter((f) => f[0] === 0x1e).length;
  const walksWritten = () => transport.sent.filter((f) => f[0] === 0x04).length;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(MeshCoreSession.prototype as unknown as { handshake: () => Promise<void> }, 'handshake').mockResolvedValue(
      undefined,
    );
    ({ session, transport } = makeSession());
    transport.setState('connected');
    session.state.setChannels([channel]);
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

  it('writes a lookup requested mid-walk only once the walk is over', async () => {
    const walk = session.getContacts();
    await vi.advanceTimersByTimeAsync(0);
    expect(walksWritten()).toBe(1);
    deliver(transport, START(1));

    const lookup = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(0);
    expect(lookupsWritten()).toBe(0);
    // Held past its own 5 s timeout, which starts only once it is written.
    await vi.advanceTimersByTimeAsync(6_000);
    deliver(transport, contactFrame(PK_A, 'Alice')); // a walk row
    deliver(transport, END);
    expect((await walk).map((c) => c.name)).toEqual(['Alice']);
    await vi.advanceTimersByTimeAsync(0);
    expect(lookupsWritten()).toBe(1);

    deliver(transport, contactFrame(PK_A, 'Alice-2')); // the lookup's own answer
    expect((await lookup)?.name).toBe('Alice-2');
  });

  it('holds a walk behind a lookup in flight', async () => {
    const lookup = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(0);
    const walk = session.getContacts();
    await vi.advanceTimersByTimeAsync(0);
    expect(walksWritten()).toBe(0);

    deliver(transport, NOT_FOUND); // the lookup's answer
    await expect(lookup).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(walksWritten()).toBe(1);
    deliver(transport, START(0));
    deliver(transport, END);
    await expect(walk).resolves.toEqual([]);
  });

  it("lets a timed-out lookup's late RESP_CONTACT clear its tombstone, since no walk can be running", async () => {
    const lookup = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(lookup).resolves.toBeNull();

    // The walk waits for the tombstone to leave the queue...
    const walk = session.getContacts();
    await vi.advanceTimersByTimeAsync(0);
    expect(walksWritten()).toBe(0);
    deliver(transport, contactFrame(PK_A, 'Alice')); // ...which the late answer does
    await vi.advanceTimersByTimeAsync(0);
    expect(walksWritten()).toBe(1);
    deliver(transport, START(1));
    deliver(transport, contactFrame(PK_A, 'Alice'));
    deliver(transport, END);
    await walk;

    // No tombstone is left to take a later command's error.
    const removal = session.removeContactFromRadio(PK_B).catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, NOT_FOUND);
    expect(await removal).toBeUndefined(); // NOT_FOUND counts as removed
  });

  it('holds a walk until the tombstone of a lost answer expires', async () => {
    const lookup = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(lookup).resolves.toBeNull();

    const walk = session.getContacts();
    await vi.advanceTimersByTimeAsync(4_900);
    expect(walksWritten()).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(walksWritten()).toBe(1);
    deliver(transport, START(0));
    deliver(transport, END);
    await expect(walk).resolves.toEqual([]);

    const { p: b } = await send('b');
    deliver(transport, NOT_FOUND);
    expect((await b).errorCode).toBe(0x02);
  });

  it('holds lookups requested while a walk waits behind others, so the walk is not starved', async () => {
    const a = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(0);
    const walk = session.getContacts();
    await vi.advanceTimersByTimeAsync(0); // the walk queues behind A
    const b = session.getContactByKey(PK_B);
    await vi.advanceTimersByTimeAsync(0);
    expect(lookupsWritten()).toBe(1);

    deliver(transport, contactFrame(PK_A, 'Alice')); // A's answer: the walk goes, not B
    expect((await a)?.name).toBe('Alice');
    await vi.advanceTimersByTimeAsync(0);
    expect(walksWritten()).toBe(1);
    expect(lookupsWritten()).toBe(1);

    deliver(transport, START(0));
    deliver(transport, END);
    await walk;
    await vi.advanceTimersByTimeAsync(0);
    expect(lookupsWritten()).toBe(2);
    deliver(transport, contactFrame(PK_B, 'Bob'));
    expect((await b)?.name).toBe('Bob');
  });

  it('writes lookups held behind a walk before the walk queued next', async () => {
    const first = session.getContacts();
    await vi.advanceTimersByTimeAsync(0);
    const lookup = session.getContactByKey(PK_A);
    // A refused advert queues a background re-sync behind the first walk. It
    // must not overtake the lookup that has waited longer.
    const refused = contactFrame('ee'.repeat(32), 'Rita');
    refused[0] = 0x8a; // PUSH_NEW_ADVERT
    deliver(transport, refused);
    await vi.advanceTimersByTimeAsync(1_600);
    expect(walksWritten()).toBe(1);

    deliver(transport, START(0));
    deliver(transport, END);
    await first;
    await vi.advanceTimersByTimeAsync(0);
    expect(lookupsWritten()).toBe(1);
    expect(walksWritten()).toBe(1);

    deliver(transport, NOT_FOUND); // the lookup's answer: now the re-sync goes
    await expect(lookup).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(walksWritten()).toBe(2);
  });

  /** Queue a background re-sync walk behind the walk in flight. */
  async function queueResync() {
    const refused = contactFrame('ee'.repeat(32), 'Rita');
    refused[0] = 0x8a; // PUSH_NEW_ADVERT the radio refused
    deliver(transport, refused);
    await vi.advanceTimersByTimeAsync(1_600);
  }

  it('writes every lookup held behind a walk before the next walk, even one answered as it is written', async () => {
    const first = session.getContacts();
    await vi.advanceTimersByTimeAsync(0);
    const a = session.getContactByKey(PK_A);
    const b = session.getContactByKey(PK_B);
    await queueResync();
    // The radio answers A before its write even returns.
    const send = transport.send.bind(transport);
    transport.send = (bytes) => {
      const p = send(bytes);
      if (bytes[0] === 0x1e && Buffer.from(bytes).subarray(1).toString('hex') === PK_A) deliver(transport, NOT_FOUND);
      return p;
    };

    deliver(transport, START(0));
    deliver(transport, END);
    await first;
    await expect(a).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    // B went out before the re-sync, which still waits for B's answer.
    expect(lookupsWritten()).toBe(2);
    expect(walksWritten()).toBe(1);

    deliver(transport, contactFrame(PK_B, 'Bob'));
    expect((await b)?.name).toBe('Bob');
    await vi.advanceTimersByTimeAsync(0);
    expect(walksWritten()).toBe(2);
  });

  it("does not let a timed-out lookup's late record overwrite the walk it releases", async () => {
    const lookup = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(lookup).resolves.toBeNull();
    const walk = session.getContacts();
    await vi.advanceTimersByTimeAsync(0);
    expect(walksWritten()).toBe(0);

    // The radio answers the walk as soon as it is written, with Alice's
    // current record.
    const send = transport.send.bind(transport);
    transport.send = (bytes) => {
      const p = send(bytes);
      if (bytes[0] === 0x04) {
        deliver(transport, START(1));
        deliver(transport, contactFrame(PK_A, 'Alice-new'));
        deliver(transport, END);
      }
      return p;
    };
    deliver(transport, contactFrame(PK_A, 'Alice-old')); // the lookup's late answer
    expect((await walk).map((c) => c.name)).toEqual(['Alice-new']);
    expect(session.state.getContact(`c:${PK_A}`)?.name).toBe('Alice-new');
  });

  it('writes same-key lookups in the order they were made, across a walk', async () => {
    const a1 = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(0);
    const a2 = session.getContactByKey(PK_A); // held behind A1
    const walk = session.getContacts();
    await vi.advanceTimersByTimeAsync(0); // queued behind A1
    const a3 = session.getContactByKey(PK_A); // held behind the walk

    deliver(transport, contactFrame(PK_A, 'r1'));
    expect((await a1)?.name).toBe('r1');
    await vi.advanceTimersByTimeAsync(0);
    expect(walksWritten()).toBe(1);
    deliver(transport, START(0));
    deliver(transport, END);
    await walk;
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, contactFrame(PK_A, 'r2'));
    expect((await a2)?.name).toBe('r2');
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, contactFrame(PK_A, 'r3'));
    expect((await a3)?.name).toBe('r3');
  });

  it('resolves a lookup held behind a walk as a miss on disconnect, without writing it', async () => {
    void session.getContacts().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const lookup = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(0);
    transport.setState('idle');
    await expect(lookup).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(lookupsWritten()).toBe(0);
  });

  it('resolves a lookup held behind a walk as a miss on stop(), without writing it', async () => {
    void session.getContacts().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const lookup = session.getContactByKey(PK_A);
    await vi.advanceTimersByTimeAsync(0);
    session.stop();
    await expect(lookup).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(lookupsWritten()).toBe(0);
  });
});
