import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import { contactsFeature, upsertOnRadioContact } from '../../src/features/contacts';
import {
  decodeContactMsgV1,
  decodeContactMsgV3,
  decodeSendConfirmed,
  decodeSentAck,
  dequeueDmSend,
  directMessagesFeature,
  encodeSendDmText,
  enqueueCliSend,
  enqueueDmSend,
  failOldestDmSend,
  failStoppedDmRetries,
  MAX_DM_TEXT_BYTES,
  resetDmState,
  sendDmText,
  sendDmTextWithRetry,
  setAdminHooks,
} from '../../src/features/directMessages';
import type { FeatureContext } from '../../src/features/feature';
import { pathDiagnosticsFeature } from '../../src/features/pathDiagnostics';
import { nextReplySeq } from '../../src/features/replyOrder';
import { ADMIN_SENT_TIMEOUT_MS } from '../../src/model/timeouts';
import { TXT_TYPE } from '../../src/protocol/codes';
import { addContact, type FeatureCtxHarness, makeFeatureCtx, PK } from '../support/featureCtx';

/** Ids on the DM send FIFO, oldest first. */
const queuedIds = (ctx: FeatureContext): string[] => ctx.rt.dm.dmSendQueue.map((slot) => slot.id);

// ---- Pure codec tests (ported verbatim from the donor) -----------------

describe('directMessages: encodeSendDmText', () => {
  it('lays out [cmd][txt_type][attempt][ts u32 LE][6B pubkey prefix][text]', () => {
    const out = encodeSendDmText({
      destPublicKeyHex: 'aabbccddeeff00112233445566778899',
      text: 'hi',
      timestampUnix: 1,
    });
    expect(out[0]).toBe(0x02); // SEND_TXT_MSG
    expect(out[1]).toBe(0); // PLAIN
    expect(out[2]).toBe(0); // attempt
    expect(out.readUInt32LE(3)).toBe(1); // timestamp
    expect(out.subarray(7, 13).toString('hex')).toBe('aabbccddeeff'); // first 6 bytes
    expect(out.subarray(13).toString('utf8')).toBe('hi');
  });

  it('rejects a public key shorter than 6 bytes', () => {
    expect(() => encodeSendDmText({ destPublicKeyHex: 'aabb', text: 'x' })).toThrow(/≥6 bytes/);
  });
});

describe('directMessages: decodeContactMsgV3', () => {
  it('reads the 6-byte sender prefix and body (no name prefix)', () => {
    const body = Buffer.from('ping', 'utf8');
    const frame = Buffer.alloc(16 + body.length);
    frame[0] = 0x10;
    frame.writeInt8(-4, 1); // snr*4 = -4 → -1 dB
    Buffer.from('aabbccddeeff', 'hex').copy(frame, 4); // sender prefix
    frame[10] = 0xff; // path_len
    frame[11] = 0; // txt_type
    frame.writeUInt32LE(99, 12);
    body.copy(frame, 16);
    const msg = decodeContactMsgV3(frame);
    expect(msg?.snrDb).toBe(-1);
    expect(msg?.senderPubKeyPrefixHex).toBe('aabbccddeeff');
    expect(msg?.timestampUnix).toBe(99);
    expect(msg?.body).toBe('ping');
  });

  // Regression guard for 0.7.1 — see the matching test in channelMessages.
  // Bytes 2-3 are firmware reserved (hardcoded 0), not rssi; the non-zero
  // values here fail loudly if a decoder starts reading them again.
  it('does not surface bytes 2-3 — they are reserved, not rssi', () => {
    const body = Buffer.from('ping', 'utf8');
    const frame = Buffer.alloc(16 + body.length);
    frame[0] = 0x10;
    frame.writeInt8(-4, 1); // snr*4 = -4 → -1 dB
    frame.writeInt8(-112, 2); // reserved1 — a plausible-looking rssi, ignored
    frame.writeInt8(-112, 3); // reserved2
    Buffer.from('aabbccddeeff', 'hex').copy(frame, 4);
    frame[10] = 0xff;
    frame[11] = 0;
    frame.writeUInt32LE(99, 12);
    body.copy(frame, 16);
    const msg = decodeContactMsgV3(frame);
    expect(msg).not.toBeNull();
    expect(msg).not.toHaveProperty('rssi');
    expect(msg?.snrDb).toBe(-1); // and the reserved bytes don't disturb snr
  });
});

describe('directMessages: decodeContactMsgV1 (legacy, no snr prefix)', () => {
  it('reads the 6-byte sender prefix and body, snrDb 0', () => {
    const body = Buffer.from('hey', 'utf8');
    const frame = Buffer.alloc(13 + body.length);
    frame[0] = 0x07;
    Buffer.from('aabbccddeeff', 'hex').copy(frame, 1); // sender prefix
    frame[7] = 3; // path_len
    frame[8] = 0; // txt_type
    frame.writeUInt32LE(123, 9);
    body.copy(frame, 13);
    const msg = decodeContactMsgV1(frame);
    expect(msg?.snrDb).toBe(0);
    expect(msg?.senderPubKeyPrefixHex).toBe('aabbccddeeff');
    expect(msg?.pathLen).toBe(3);
    expect(msg?.timestampUnix).toBe(123);
    expect(msg?.body).toBe('hey');
  });

  it('returns null below 13 bytes', () => {
    expect(decodeContactMsgV1(Buffer.alloc(12))).toBeNull();
  });
});

describe('directMessages: decodeSentAck / decodeSendConfirmed', () => {
  it('decodeSentAck reads flood flag, expected ack, and est timeout', () => {
    const frame = Buffer.alloc(10);
    frame[0] = 0x06;
    frame[1] = 1; // flood
    Buffer.from('deadbeef', 'hex').copy(frame, 2); // expected ack
    frame.writeUInt32LE(1500, 6); // est timeout ms
    const ack = decodeSentAck(frame);
    expect(ack?.flood).toBe(true);
    expect(ack?.expectedAckHex).toBe('deadbeef');
    expect(ack?.estTimeoutMs).toBe(1500);
  });

  it('decodeSendConfirmed reads ack hash and trip time', () => {
    const frame = Buffer.alloc(9);
    frame[0] = 0x82;
    Buffer.from('cafebabe', 'hex').copy(frame, 1);
    frame.writeUInt32LE(321, 5);
    const c = decodeSendConfirmed(frame);
    expect(c?.ackHex).toBe('cafebabe');
    expect(c?.tripTimeMs).toBe(321);
  });
});

// ---- Real-ctx harness for the send/ack FIFO + handle path --------------

// The shared feature ctx plus the two event logs these tests assert on.
function makeCtx(): FeatureCtxHarness & {
  messageStates: Array<{ id: string; state: string }>;
  cliStates: Array<{ id: string; contactKey: string; state: string }>;
} {
  const harness = makeFeatureCtx();
  const messageStates: Array<{ id: string; state: string }> = [];
  const cliStates: Array<{ id: string; contactKey: string; state: string }> = [];
  harness.events.on('messageState', (id, st) => messageStates.push({ id, state: st }));
  harness.events.on('cliSendState', (e) => cliStates.push({ id: e.id, contactKey: e.contactKey, state: e.state }));
  return { ...harness, messageStates, cliStates };
}

// RESP_SENT frame helper.
function sentFrame(expectedAckHex: string, flood = false, estTimeoutMs = 1000): Buffer {
  const frame = Buffer.alloc(10);
  frame[0] = 0x06;
  frame[1] = flood ? 1 : 0;
  Buffer.from(expectedAckHex, 'hex').copy(frame, 2);
  frame.writeUInt32LE(estTimeoutMs, 6);
  return frame;
}

// PUSH_SEND_CONFIRMED frame helper.
function confirmedFrame(ackHex: string, tripTimeMs = 100): Buffer {
  const frame = Buffer.alloc(9);
  frame[0] = 0x82;
  Buffer.from(ackHex, 'hex').copy(frame, 1);
  frame.writeUInt32LE(tripTimeMs, 5);
  return frame;
}

describe('directMessages: sendDmText (FIFO enqueue + write)', () => {
  it('enqueues the message id on ctx.rt.dm.dmSendQueue and writes the frame', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state);
    const r = await sendDmText(ctx, `c:${PK}`, 'hello', 'm1');
    expect(r.ok).toBe(true);
    expect(queuedIds(ctx)).toEqual(['m1']);
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe(0x02);
  });

  it('rejects an unknown contact without enqueuing', async () => {
    const { ctx } = makeCtx();
    const r = await sendDmText(ctx, 'c:nope', 'hi', 'm1');
    expect(r.ok).toBe(false);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);
  });

  it('pops the entry back off the FIFO when the write fails', async () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    ctx.writeFrame = async () => {
      throw new Error('boom');
    };
    const r = await sendDmText(ctx, `c:${PK}`, 'hi', 'm1');
    expect(r.ok).toBe(false);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);
  });

  it('refuses text over the 160-byte budget without writing or enqueuing', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state);
    const r = await sendDmText(ctx, `c:${PK}`, 'x'.repeat(300), 'm1');
    expect(r).toEqual({ ok: false, error: 'direct message text is 300 bytes, max 160' });
    expect(writes).toHaveLength(0);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);
  });

  it('measures the budget in UTF-8 bytes, not characters', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state);
    // Each '€' is 3 bytes: 54 of them is 162 bytes, 53 is 159.
    const tooLong = await sendDmText(ctx, `c:${PK}`, '€'.repeat(54), 'm1');
    expect(tooLong.ok).toBe(false);
    expect(tooLong.error).toMatch(/162 bytes, max 160/);
    expect(writes).toHaveLength(0);

    expect((await sendDmText(ctx, `c:${PK}`, '€'.repeat(53), 'm2')).ok).toBe(true);
    expect((await sendDmText(ctx, `c:${PK}`, 'x'.repeat(MAX_DM_TEXT_BYTES), 'm3')).ok).toBe(true);
    expect(writes).toHaveLength(2);
    resetDmState(ctx, 'cleanup');
  });

  it('allows 2 fewer bytes on attempt > 3, where the firmware appends the attempt after the text', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state);
    const r = await sendDmText(ctx, `c:${PK}`, 'x'.repeat(159), 'm1', { attempt: 4 });
    expect(r).toEqual({ ok: false, error: 'direct message text is 159 bytes, max 158' });
    expect(writes).toHaveLength(0);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);

    expect((await sendDmText(ctx, `c:${PK}`, 'x'.repeat(158), 'm2', { attempt: 4 })).ok).toBe(true);
    expect((await sendDmText(ctx, `c:${PK}`, 'x'.repeat(160), 'm3', { attempt: 3 })).ok).toBe(true);
    expect(writes).toHaveLength(2);
    resetDmState(ctx, 'cleanup');
  });
});

describe('directMessages: sendDmTextWithRetry oversize text', () => {
  it('fails immediately without writing any attempt or resetting the path', async () => {
    const { ctx, state, writes } = makeCtx();
    addContact(state, { outPathHex: 'aabb' });
    const r = await sendDmTextWithRetry(ctx, `c:${PK}`, 'x'.repeat(161), 'm1');
    expect(r).toEqual({ ok: false, error: 'direct message text is 161 bytes, max 160' });
    expect(writes).toHaveLength(0);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);
  });

  it('skips the fifth attempt (attempt 4) for a 160-byte text rather than writing a frame the radio refuses', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, state, writes } = makeCtx();
      addContact(state, { outPathHex: 'aabb' });
      const pending = sendDmTextWithRetry(ctx, `c:${PK}`, 'x'.repeat(160), 'm1');
      await vi.advanceTimersByTimeAsync(5 * 30_000);
      expect(await pending).toEqual({ ok: false, error: 'all retry attempts failed' });
      const dmAttempts = writes.filter((w) => w[0] === 0x02).map((w) => w[2]);
      expect(dmAttempts).toEqual([0, 1, 2, 3]);
      resetDmState(ctx, 'cleanup');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('directMessages: sendDmTextWithRetry pathLearned after a flood', () => {
  // Firmware pushes PATH_UPDATED then SEND_CONFIRMED back to back; the new
  // out-path only arrives with the GET_CONTACT_BY_KEY refresh the push schedules.
  it('waits for the refresh PATH_UPDATED scheduled before comparing paths', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, state, events, writes } = makeCtx();
      addContact(state);
      const learned: unknown[] = [];
      events.on('pathLearned', (e) => learned.push(e));
      let settled = false;
      const pending = sendDmTextWithRetry(ctx, `c:${PK}`, 'hi', 'm1').then((r) => {
        settled = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(0);

      directMessagesFeature.handle(0x06, sentFrame('deadbeef', true), ctx);
      pathDiagnosticsFeature.handle(0x81, Buffer.concat([Buffer.from([0x81]), Buffer.from(PK, 'hex')]), ctx);
      directMessagesFeature.handle(0x82, confirmedFrame('deadbeef'), ctx);
      await vi.advanceTimersByTimeAsync(50);
      expect(writes.at(-1)?.[0]).toBe(0x1e); // CMD_GET_CONTACT_BY_KEY
      expect(settled).toBe(false);

      const contact = Buffer.alloc(148);
      contact[0] = 0x03; // RESP_CONTACT
      Buffer.from(PK, 'hex').copy(contact, 1);
      contact[33] = 1;
      contact[35] = 0x01; // one 1-byte hop
      contact[36] = 0x5a;
      Buffer.from('Bob', 'utf8').copy(contact, 100);
      contactsFeature.handle(0x03, contact, ctx);

      expect(await pending).toEqual({ ok: true });
      expect(learned).toEqual([
        expect.objectContaining({ contactKey: `c:${PK}`, newOutPathHex: '5a', previousOutPathHex: '' }),
      ]);
      resetDmState(ctx, 'cleanup');
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves straight away when no refresh is pending', async () => {
    const { ctx, state, events } = makeCtx();
    addContact(state);
    const learned: unknown[] = [];
    events.on('pathLearned', (e) => learned.push(e));
    const pending = sendDmTextWithRetry(ctx, `c:${PK}`, 'hi', 'm1');
    await new Promise((r) => setTimeout(r, 0));

    directMessagesFeature.handle(0x06, sentFrame('deadbeef', true), ctx);
    directMessagesFeature.handle(0x82, confirmedFrame('deadbeef'), ctx);

    expect(await pending).toEqual({ ok: true });
    expect(learned).toEqual([]);
    resetDmState(ctx, 'cleanup');
  });
});

/** What the session's stop() does to a DM retry, after its teardown: abort
 *  the retries' signal, then fail their messages. */
function stopRetries(ctx: FeatureContext, stop: AbortController): void {
  stop.abort(new Error('session stopped'));
  failStoppedDmRetries(ctx);
}

// #121: the session aborts the retry's signal on stop(). The retry must not
// wait on a transport write that never settles (an unresponsive BLE write).
describe('directMessages: sendDmTextWithRetry aborted during a pending write', () => {
  it('settles on abort while an attempt is still being written, and the write cleans up later', async () => {
    const { ctx, state, messageStates } = makeCtx();
    addContact(state);
    let failWrite!: (err: Error) => void;
    ctx.writeFrame = () =>
      new Promise<void>((_, reject) => {
        failWrite = reject;
      });
    const stop = new AbortController();
    const pending = sendDmTextWithRetry(ctx, `c:${PK}`, 'hi', 'm1', { signal: stop.signal });
    await new Promise((r) => setTimeout(r, 0));
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(1);

    stopRetries(ctx, stop);
    expect(await pending).toEqual({ ok: false, error: 'session stopped' });
    expect(messageStates).toEqual([{ id: 'm1', state: 'failed' }]);

    // The abandoned write fails later and still frees its FIFO slot.
    failWrite(new Error('write timed out'));
    await new Promise((r) => setTimeout(r, 0));
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);
  });

  it('settles on abort while the path reset is being written, and floods nothing', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, state, writes } = makeCtx();
      addContact(state, { outPathHex: 'aabb' });
      ctx.writeAckSink = async (frame: Buffer) => {
        writes.push(frame);
        await new Promise<void>(() => {});
      };
      const stop = new AbortController();
      const pending = sendDmTextWithRetry(ctx, `c:${PK}`, 'hi', 'm1', { signal: stop.signal });
      await vi.advanceTimersByTimeAsync(3 * 30_000);
      expect(writes.at(-1)?.[0]).toBe(0x0d); // CMD_RESET_PATH, still pending

      stopRetries(ctx, stop);
      expect(await pending).toEqual({ ok: false, error: 'session stopped' });
      await vi.advanceTimersByTimeAsync(5 * 30_000);
      expect(writes.filter((w) => w[0] === 0x02).map((w) => w[2])).toEqual([0, 1, 2]);
      resetDmState(ctx, 'cleanup');
    } finally {
      vi.useRealTimers();
    }
  });
});

// The session's stop() runs its teardown (resetDmState) and then aborts the
// retry's signal, all synchronously; these tests do the same by hand.
describe('directMessages: sendDmTextWithRetry and a stop racing an ACK', () => {
  it('an ACK that lands while the write is pending wins over a stop from an ack listener', async () => {
    const { ctx, state, events, messageStates } = makeCtx();
    addContact(state);
    let finishWrite!: () => void;
    ctx.writeFrame = () =>
      new Promise<void>((resolve) => {
        finishWrite = resolve;
      });
    const stop = new AbortController();
    events.on('messageState', (_id, s) => {
      if (s !== 'ack') return;
      resetDmState(ctx, 'session stopped');
      stopRetries(ctx, stop);
    });
    const pending = sendDmTextWithRetry(ctx, `c:${PK}`, 'hi', 'm1', { signal: stop.signal });
    await new Promise((r) => setTimeout(r, 0));

    // The transport hands over the replies before its write promise settles.
    directMessagesFeature.handle(0x06, sentFrame('deadbeef'), ctx);
    directMessagesFeature.handle(0x82, confirmedFrame('deadbeef'), ctx);

    expect(await pending).toEqual({ ok: true });
    expect(messageStates).toEqual([
      { id: 'm1', state: 'sent' },
      { id: 'm1', state: 'ack' },
    ]);
    finishWrite();
  });

  it('an ACK for a send reusing the id after a quick restart does not settle the stopped retry', async () => {
    const { ctx, state, messageStates } = makeCtx();
    addContact(state);
    const stop = new AbortController();
    const pending = sendDmTextWithRetry(ctx, `c:${PK}`, 'hi', 'm1', { signal: stop.signal });
    await new Promise((r) => setTimeout(r, 0));
    directMessagesFeature.handle(0x06, sentFrame('deadbeef'), ctx);

    // stop(), start(), and a send under the same id answered at once, all
    // before the stopped retry's continuation runs.
    resetDmState(ctx, 'session stopped');
    stopRetries(ctx, stop);
    void sendDmText(ctx, `c:${PK}`, 'hi', 'm1');
    directMessagesFeature.handle(0x06, sentFrame('cafebabe'), ctx);
    directMessagesFeature.handle(0x82, confirmedFrame('cafebabe'), ctx);

    expect(await pending).toEqual({ ok: false, error: 'session stopped' });
    // The stopped retry's 'failed' came at the stop, before the new send.
    expect(messageStates).toEqual([
      { id: 'm1', state: 'sent' },
      { id: 'm1', state: 'failed' },
      { id: 'm1', state: 'sent' },
      { id: 'm1', state: 'ack' },
    ]);
    expect(ctx.rt.dm.retryWatchers.size).toBe(0);
  });
});

describe('directMessages: sendDmTextWithRetry stopped from its own final failure', () => {
  it("a stop() from the retry's 'failed' listener does not fail the message again", async () => {
    vi.useFakeTimers();
    try {
      const { ctx, state, events, messageStates } = makeCtx();
      addContact(state);
      const stop = new AbortController();
      events.on('messageState', (_id, s) => {
        if (s === 'failed') stopRetries(ctx, stop);
      });
      const pending = sendDmTextWithRetry(ctx, `c:${PK}`, 'hi', 'm1', { signal: stop.signal });
      await vi.advanceTimersByTimeAsync(3 * 30_000);

      expect(await pending).toEqual({ ok: false, error: 'all retry attempts failed' });
      expect(messageStates).toEqual([{ id: 'm1', state: 'failed' }]);
      resetDmState(ctx, 'cleanup');
    } finally {
      vi.useRealTimers();
    }
  });
});

// The radio answers every DM send with RESP_SENT or RESP_ERR, so a DM slot
// gets the admin queue's tombstone scheme: a slot with no answer within
// ADMIN_SENT_TIMEOUT_MS stays 5 s as a tombstone that drops the late answer,
// then goes, so a lost answer can't leave the FIFO off by one (#76).
describe('directMessages: DM send slot tombstones', () => {
  function setup() {
    vi.useFakeTimers();
    const h = makeCtx();
    addContact(h.state);
    for (const id of ['m1', 'm2']) {
      h.state.insertMessage({ id, key: `c:${PK}`, body: 'hi', ts: 1, state: 'sending' });
    }
    return h;
  }

  it("does not credit a timed-out send's late RESP_SENT to the next send", async () => {
    const { ctx, messageStates } = setup();
    enqueueDmSend(ctx, 'm1');
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    enqueueDmSend(ctx, 'm2');

    directMessagesFeature.handle(0x06, sentFrame('11111111'), ctx); // m1's late RESP_SENT
    directMessagesFeature.handle(0x06, sentFrame('22222222'), ctx); // m2's own
    expect(messageStates).toEqual([{ id: 'm2', state: 'sent' }]);
    expect(ctx.rt.dm.pendingDmAcks.get('22222222')?.messageId).toBe('m2');
    resetDmState(ctx, 'cleanup');
    vi.useRealTimers();
  });

  it("doesn't stay off by one after a RESP_SENT is lost", async () => {
    const { ctx, messageStates } = setup();
    enqueueDmSend(ctx, 'm1');
    // m1's RESP_SENT never comes: its slot times out, then its tombstone expires.
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS + 5_000);
    expect(ctx.rt.dm.dmSendQueue).toEqual([]);

    enqueueDmSend(ctx, 'm2');
    directMessagesFeature.handle(0x06, sentFrame('22222222'), ctx);
    expect(messageStates).toEqual([{ id: 'm2', state: 'sent' }]);
    resetDmState(ctx, 'cleanup');
    vi.useRealTimers();
  });

  it("drops a timed-out send's late RESP_ERR", async () => {
    const { ctx, messageStates } = setup();
    enqueueDmSend(ctx, 'm1');
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    enqueueDmSend(ctx, 'm2');

    failOldestDmSend(ctx, 'radio rejected send'); // m1's late RESP_ERR
    expect(messageStates).toEqual([]);
    expect(queuedIds(ctx)).toEqual(['m2']);
    resetDmState(ctx, 'cleanup');
    vi.useRealTimers();
  });

  it("a failed retry write removes its own slot, not the earlier attempt's tombstone", async () => {
    const { ctx } = setup();
    enqueueDmSend(ctx, 'm1');
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    const retry = enqueueDmSend(ctx, 'm1'); // the retry, reusing the message id
    dequeueDmSend(ctx, retry);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(1);
    expect(ctx.rt.dm.dmSendQueue[0].tombstone).toBe(true);
    resetDmState(ctx, 'cleanup');
    vi.useRealTimers();
  });

  it("frees a CLI send's tag when its slot times out", async () => {
    const { ctx } = setup();
    enqueueCliSend(ctx, 'cli-1', { contactKey: `c:${PK}` });
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    expect(ctx.rt.dm.cliSends.size).toBe(0);
    resetDmState(ctx, 'cleanup');
    vi.useRealTimers();
  });

  it('removes tombstones on reset without reporting them failed', async () => {
    const { ctx, messageStates } = setup();
    enqueueDmSend(ctx, 'm1');
    await vi.advanceTimersByTimeAsync(ADMIN_SENT_TIMEOUT_MS);
    enqueueDmSend(ctx, 'm2');
    resetDmState(ctx, 'disconnected');
    expect(ctx.rt.dm.dmSendQueue).toEqual([]);
    expect(messageStates).toEqual([{ id: 'm2', state: 'failed' }]);
    vi.useRealTimers();
  });
});

describe('directMessages: RESP_SENT → sending→sent + expected-ack registration', () => {
  it('pops the oldest FIFO id, flips it to sent, and registers the expected ack', () => {
    const { ctx, state, messageStates } = makeCtx();
    addContact(state);
    state.insertMessage({ id: 'm1', key: `c:${PK}`, body: 'hi', ts: 1, state: 'sending' });
    enqueueDmSend(ctx, 'm1');

    directMessagesFeature.handle(0x06, sentFrame('deadbeef'), ctx);

    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0); // shifted
    expect(messageStates).toContainEqual({ id: 'm1', state: 'sent' });
    expect(ctx.rt.dm.pendingDmAcks.has('deadbeef')).toBe(true);
    expect(ctx.rt.dm.pendingDmAcks.get('deadbeef')?.messageId).toBe('m1');
    // Drain the retention timer so the test doesn't leak.
    resetDmState(ctx, 'cleanup');
  });

  it('does NOT register an expected ack when expected_ack is 00000000', () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    state.insertMessage({ id: 'm1', key: `c:${PK}`, body: 'hi', ts: 1, state: 'sending' });
    enqueueDmSend(ctx, 'm1');
    directMessagesFeature.handle(0x06, sentFrame('00000000'), ctx);
    expect(ctx.rt.dm.pendingDmAcks.size).toBe(0);
  });

  it('is a harmless no-op for a RESP_SENT with no queued DM (channel echo)', () => {
    const { ctx, messageStates } = makeCtx();
    directMessagesFeature.handle(0x06, sentFrame('deadbeef'), ctx);
    expect(messageStates).toHaveLength(0);
    expect(ctx.rt.dm.pendingDmAcks.size).toBe(0);
  });

  it('preserves FIFO ordering across two in-flight DMs', () => {
    const { ctx, state, messageStates } = makeCtx();
    addContact(state);
    state.insertMessage({ id: 'm1', key: `c:${PK}`, body: 'a', ts: 1, state: 'sending' });
    state.insertMessage({ id: 'm2', key: `c:${PK}`, body: 'b', ts: 2, state: 'sending' });
    enqueueDmSend(ctx, 'm1');
    enqueueDmSend(ctx, 'm2');
    directMessagesFeature.handle(0x06, sentFrame('aaaa0001'), ctx); // first RESP_SENT → m1
    directMessagesFeature.handle(0x06, sentFrame('aaaa0002'), ctx); // second → m2
    expect(messageStates).toEqual([
      { id: 'm1', state: 'sent' },
      { id: 'm2', state: 'sent' },
    ]);
    expect(ctx.rt.dm.pendingDmAcks.get('aaaa0001')?.messageId).toBe('m1');
    expect(ctx.rt.dm.pendingDmAcks.get('aaaa0002')?.messageId).toBe('m2');
    resetDmState(ctx, 'cleanup');
  });
});

describe('directMessages: PUSH_SEND_CONFIRMED → sent→ack lookup/clear', () => {
  it('flips the correlated message to ack and clears the pending entry', () => {
    const { ctx, state, messageStates } = makeCtx();
    addContact(state);
    state.insertMessage({ id: 'm1', key: `c:${PK}`, body: 'hi', ts: 1, state: 'sending' });
    enqueueDmSend(ctx, 'm1');
    directMessagesFeature.handle(0x06, sentFrame('deadbeef'), ctx);
    directMessagesFeature.handle(0x82, confirmedFrame('deadbeef'), ctx);
    expect(messageStates).toContainEqual({ id: 'm1', state: 'ack' });
    expect(ctx.rt.dm.pendingDmAcks.has('deadbeef')).toBe(false);
  });

  it('is a no-op for an unknown ack hash', () => {
    const { ctx, messageStates } = makeCtx();
    directMessagesFeature.handle(0x82, confirmedFrame('00000000'), ctx);
    expect(messageStates).toHaveLength(0);
  });
});

describe('directMessages: admin-hook interception order', () => {
  it('RESP_SENT goes to the admin hook when its head is older than the DM head', () => {
    const { ctx, state, messageStates } = makeCtx();
    addContact(state);
    state.insertMessage({ id: 'm1', key: `c:${PK}`, body: 'hi', ts: 1, state: 'sending' });
    const adminSeq = nextReplySeq(ctx); // admin send written first
    enqueueDmSend(ctx, 'm1');
    const seen: string[] = [];
    setAdminHooks(ctx, {
      sentHeadSeq: () => adminSeq,
      onSent: (sent) => seen.push(sent.expectedAckHex),
    });
    directMessagesFeature.handle(0x06, sentFrame('deadbeef'), ctx);
    expect(seen).toEqual(['deadbeef']);
    // FIFO untouched, no DM state machine ran.
    expect(queuedIds(ctx)).toEqual(['m1']);
    expect(messageStates).toHaveLength(0);
    expect(ctx.rt.dm.pendingDmAcks.size).toBe(0);
  });

  it('RESP_SENT goes to the DM FIFO when the DM was written before the admin send', () => {
    const { ctx, state, messageStates } = makeCtx();
    addContact(state);
    state.insertMessage({ id: 'm1', key: `c:${PK}`, body: 'hi', ts: 1, state: 'sending' });
    enqueueDmSend(ctx, 'm1');
    const adminSeq = nextReplySeq(ctx); // admin send written after the DM
    const seen: string[] = [];
    setAdminHooks(ctx, { sentHeadSeq: () => adminSeq, onSent: (sent) => seen.push(sent.expectedAckHex) });
    directMessagesFeature.handle(0x06, sentFrame('deadbeef'), ctx);
    expect(seen).toEqual([]);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);
    expect(messageStates).toContainEqual({ id: 'm1', state: 'sent' });
    resetDmState(ctx, 'cleanup');
  });

  it('inbound CLI_DATA consults onCliReply and skips the message store when consumed', () => {
    const { ctx, state } = makeCtx();
    const seen: Array<{ prefix: string; body: string }> = [];
    setAdminHooks(ctx, {
      onCliReply: (prefix, body) => {
        seen.push({ prefix, body });
        return true;
      },
    });
    // RESP_CONTACT_MSG_RECV_V3 with txt_type=CLI_DATA(1).
    const body = Buffer.from('OK', 'utf8');
    const frame = Buffer.alloc(16 + body.length);
    frame[0] = 0x10;
    Buffer.from('aabbccddeeff', 'hex').copy(frame, 4);
    frame[10] = 0xff;
    frame[11] = 1; // CLI_DATA
    frame.writeUInt32LE(1, 12);
    body.copy(frame, 16);
    directMessagesFeature.handle(0x10, frame, ctx);
    expect(seen).toEqual([{ prefix: 'aabbccddeeff', body: 'OK' }]);
    // No message stored, no placeholder contact synthesised.
    expect(state.getMessagesForKey('c:aabbccddeeff')).toHaveLength(0);
    expect(state.getContacts()).toHaveLength(0);
  });
});

describe('directMessages: inbound RESP_CONTACT_MSG_RECV placeholder synthesis', () => {
  it('synthesises a placeholder contact for an unknown sender and stores the message', () => {
    const { ctx, state } = makeCtx();
    const body = Buffer.from('ping', 'utf8');
    const frame = Buffer.alloc(16 + body.length);
    frame[0] = 0x10;
    Buffer.from('aabbccddeeff', 'hex').copy(frame, 4); // unknown sender prefix
    frame[10] = 0xff;
    frame[11] = 0; // PLAIN
    frame.writeUInt32LE(99, 12);
    body.copy(frame, 16);
    directMessagesFeature.handle(0x10, frame, ctx);

    const contact = state.getContacts().find((c) => c.key === 'c:aabbccddeeff');
    expect(contact).toBeDefined();
    expect(contact?.name).toBe('(aabbccddeeff)');
    expect(contact?.kind).toBe('chat');
    const messages = state.getMessagesForKey('c:aabbccddeeff');
    expect(messages).toHaveLength(1);
    expect(messages[0].body).toBe('ping');
    expect(messages[0].state).toBe('received');
  });

  it('routes the message to an existing contact matched by pubkey prefix', () => {
    const { ctx, state } = makeCtx();
    addContact(state); // PK starts aabbccddeeff...
    const body = Buffer.from('yo', 'utf8');
    const frame = Buffer.alloc(16 + body.length);
    frame[0] = 0x10;
    Buffer.from('aabbccddeeff', 'hex').copy(frame, 4);
    frame[10] = 0xff;
    frame[11] = 0;
    frame.writeUInt32LE(5, 12);
    body.copy(frame, 16);
    directMessagesFeature.handle(0x10, frame, ctx);
    // No new placeholder; only the existing contact.
    expect(state.getContacts()).toHaveLength(1);
    expect(state.getMessagesForKey(`c:${PK}`)).toHaveLength(1);
  });
});

describe('directMessages: inbound DM retries merge into one message (#38)', () => {
  /** RESP_CONTACT_MSG_RECV_V3 from `prefixHex` with the given ts/body/snr. */
  function dmFrame(prefixHex: string, ts: number, text: string, snrQuarters = 0, txtType = 0): Buffer {
    const body = Buffer.from(text, 'utf8');
    const frame = Buffer.alloc(16 + body.length);
    frame[0] = 0x10;
    frame.writeInt8(snrQuarters, 1);
    Buffer.from(prefixHex, 'hex').copy(frame, 4);
    frame[10] = 0xff;
    frame[11] = txtType;
    frame.writeUInt32LE(ts, 12);
    body.copy(frame, 16);
    return frame;
  }

  it('stores a DM the radio delivers three times (sender retries) once', () => {
    const { ctx, state, events } = makeCtx();
    addContact(state);
    const upserted: Array<{ id: string; timesHeard?: number }> = [];
    events.on('messageUpserted', (m) => upserted.push({ id: m.id, timesHeard: m.meta?.timesHeard }));

    // Attempts 0, 1, 2: same sender, sender timestamp and text. The attempt
    // number never reaches the companion frame.
    for (const snr of [8, 4, -4]) directMessagesFeature.handle(0x10, dmFrame('aabbccddeeff', 1700000000, 'hi', snr), ctx);

    const messages = state.getMessagesForKey(`c:${PK}`);
    expect(messages).toHaveLength(1);
    expect(messages[0].body).toBe('hi');
    expect(messages[0].ts).toBe(1700000000 * 1000);
    expect(messages[0].meta?.timesHeard).toBe(3);
    expect(messages[0].meta?.snr).toBe(-1);
    expect(new Set(upserted.map((u) => u.id)).size).toBe(1);
    expect(upserted.map((u) => u.timesHeard)).toEqual([undefined, 2, 3]);
  });

  it('gives the same DM the same id on every delivery', () => {
    const { ctx, events } = makeCtx();
    const ids: string[] = [];
    events.on('messageUpserted', (m) => ids.push(m.id));
    directMessagesFeature.handle(0x10, dmFrame('aabbccddeeff', 42, 'ping'), ctx);
    directMessagesFeature.handle(0x10, dmFrame('aabbccddeeff', 42, 'ping'), ctx);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[0]).toMatch(/^dm-aabbccddeeff-42-0-[0-9a-f]{12}$/);
  });

  /** Reconcile the `aabbccddeeff` placeholder to the full PK via a contact sync. */
  function reconcileAlice(ctx: FeatureContext): void {
    upsertOnRadioContact(ctx, {
      publicKeyHex: PK,
      type: 1,
      flags: 0,
      outPathLen: 0xff,
      outPathHex: '',
      name: 'Alice',
      lastAdvertUnix: 0,
      gpsLat: 0,
      gpsLon: 0,
      lastmod: 0,
    });
  }

  it('moves placeholder DMs to the real contact when the contact is reconciled (#50)', () => {
    const { ctx, state, events } = makeCtx();
    // The sender isn't a contact yet, so both DMs land on a placeholder.
    directMessagesFeature.handle(0x10, dmFrame('aabbccddeeff', 77, 'hello', 4), ctx);
    directMessagesFeature.handle(0x10, dmFrame('aabbccddeeff', 78, 'again', 4), ctx);
    expect(state.getMessagesForKey('c:aabbccddeeff')).toHaveLength(2);

    const order: string[] = [];
    const snapshots: Array<{ key: string; count: number }> = [];
    const upserted: Array<{ key: string; from?: string }> = [];
    events.on('contacts', () => order.push('contacts'));
    events.on('messageUpserted', (m) => upserted.push({ key: m.key, from: m.fromPublicKeyHex }));
    events.on('messages', (key, rows) => {
      order.push(`messages:${key}`);
      snapshots.push({ key, count: rows.length });
    });

    // The contact sync reconciles the sender. No retry follows.
    reconcileAlice(ctx);

    expect(state.getContact('c:aabbccddeeff')).toBeNull();
    expect(state.getMessagesForKey('c:aabbccddeeff')).toEqual([]);
    const real = state.getMessagesForKey(`c:${PK}`);
    expect(real.map((m) => m.body)).toEqual(['hello', 'again']);
    expect(real.every((m) => m.fromPublicKeyHex === PK)).toBe(true);
    expect(upserted).toEqual([
      { key: `c:${PK}`, from: PK },
      { key: `c:${PK}`, from: PK },
    ]);
    expect(snapshots).toEqual([
      { key: 'c:aabbccddeeff', count: 0 },
      { key: `c:${PK}`, count: 2 },
    ]);
    // The real contact is in place before the messages snapshot lands.
    expect(order.lastIndexOf('contacts')).toBeLessThan(order.indexOf(`messages:c:${PK}`));
  });

  it('emits no messages snapshot when the reconciled placeholder had no DMs', () => {
    const { ctx, state, events } = makeCtx();
    state.upsertContact({ key: 'c:aabbccddeeff', publicKeyHex: 'aabbccddeeff', name: '(aabbccddeeff)', kind: 'chat' });
    const keys: string[] = [];
    events.on('messages', (key) => keys.push(key));
    events.on('messageUpserted', (m) => keys.push(m.id));
    reconcileAlice(ctx);
    expect(state.getContact('c:aabbccddeeff')).toBeNull();
    expect(keys).toEqual([]);
  });

  it('merges a retry that lands after reconciliation into the moved row', () => {
    const { ctx, state, events } = makeCtx();
    const upserted: Array<{ key: string; from?: string }> = [];
    const snapshots: Array<{ key: string; count: number }> = [];
    events.on('messageUpserted', (m) => upserted.push({ key: m.key, from: m.fromPublicKeyHex }));
    events.on('messages', (key, rows) => snapshots.push({ key, count: rows.length }));

    // First attempt: the sender isn't a contact yet, so it lands on a placeholder.
    directMessagesFeature.handle(0x10, dmFrame('aabbccddeeff', 77, 'hello', 4), ctx);
    expect(state.getMessagesForKey('c:aabbccddeeff')).toHaveLength(1);

    // The contact sync reconciles the sender, removes the placeholder and moves the DM.
    reconcileAlice(ctx);
    expect(state.getContact('c:aabbccddeeff')).toBeNull();
    upserted.length = 0;
    snapshots.length = 0;

    // A retry of the same DM now arrives and merges into the moved row.
    directMessagesFeature.handle(0x10, dmFrame('aabbccddeeff', 77, 'hello', 8), ctx);

    const real = state.getMessagesForKey(`c:${PK}`);
    expect(real).toHaveLength(1);
    expect(real[0].fromPublicKeyHex).toBe(PK);
    expect(real[0].meta?.timesHeard).toBe(2);
    expect(state.getMessagesForKey('c:aabbccddeeff')).toHaveLength(0);
    expect(upserted).toEqual([{ key: `c:${PK}`, from: PK }]);
    expect(snapshots).toEqual([{ key: `c:${PK}`, count: 1 }]);
  });

  it('keeps distinct DMs apart: different text, timestamp, sender or txt type', () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    directMessagesFeature.handle(0x10, dmFrame('aabbccddeeff', 10, 'a'), ctx);
    directMessagesFeature.handle(0x10, dmFrame('aabbccddeeff', 10, 'b'), ctx);
    directMessagesFeature.handle(0x10, dmFrame('aabbccddeeff', 11, 'a'), ctx);
    // SIGNED_PLAIN: the first 4 bytes after the timestamp are the sender
    // prefix, so the decoded body is still 'a'.
    directMessagesFeature.handle(0x10, dmFrame('aabbccddeeff', 10, 'wxyza', 0, TXT_TYPE.SIGNED_PLAIN), ctx);
    directMessagesFeature.handle(0x10, dmFrame('112233445566', 10, 'a'), ctx);
    expect(state.getMessagesForKey(`c:${PK}`)).toHaveLength(4);
    expect(state.getMessagesForKey('c:112233445566')).toHaveLength(1);
  });

  it('keeps room-server posts from different authors apart (SIGNED_PLAIN)', () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    // Same room (outer sender), same ts and text, different 4-byte author.
    directMessagesFeature.handle(0x10, dmFrame('aabbccddeeff', 10, '\x01\x02\x03\x04ok', 0, TXT_TYPE.SIGNED_PLAIN), ctx);
    directMessagesFeature.handle(0x10, dmFrame('aabbccddeeff', 10, '\x05\x06\x07\x08ok', 0, TXT_TYPE.SIGNED_PLAIN), ctx);
    // A retry of the first author's post still merges.
    directMessagesFeature.handle(0x10, dmFrame('aabbccddeeff', 10, '\x01\x02\x03\x04ok', 0, TXT_TYPE.SIGNED_PLAIN), ctx);
    const messages = state.getMessagesForKey(`c:${PK}`);
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => m.meta?.timesHeard ?? 1).sort()).toEqual([1, 2]);
    expect(messages.some((m) => /^dm-aabbccddeeff-10-2-01020304-[0-9a-f]{12}$/.test(m.id))).toBe(true);
  });
});

describe('directMessages: failOldestDmSend / resetDmState', () => {
  it('failOldestDmSend fails the oldest queued id and flips it to failed', () => {
    const { ctx, messageStates } = makeCtx();
    enqueueDmSend(ctx, 'm1');
    enqueueDmSend(ctx, 'm2');
    failOldestDmSend(ctx, 'RESP_ERR');
    expect(queuedIds(ctx)).toEqual(['m2']);
    expect(messageStates).toContainEqual({ id: 'm1', state: 'failed' });
  });

  it('failOldestDmSend is a no-op when the FIFO is empty', () => {
    const { ctx, messageStates } = makeCtx();
    failOldestDmSend(ctx, 'RESP_ERR');
    expect(messageStates).toHaveLength(0);
  });

  it('resetDmState fails every queued DM and clears pending acks', () => {
    const { ctx, state, messageStates } = makeCtx();
    addContact(state);
    enqueueDmSend(ctx, 'm1');
    enqueueDmSend(ctx, 'm2');
    directMessagesFeature.handle(0x06, sentFrame('aaaa0001'), ctx); // m1 → sent + pending ack
    expect(ctx.rt.dm.pendingDmAcks.size).toBe(1);
    resetDmState(ctx, 'disconnected');
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);
    expect(ctx.rt.dm.pendingDmAcks.size).toBe(0);
    expect(messageStates.filter((s) => s.state === 'failed').map((s) => s.id)).toContain('m2');
  });
});

// ---- FIX A: SIGNED_PLAIN (txt_type=2) message decoding -----------------

describe('directMessages: decodeContactMsgV3 SIGNED_PLAIN (Fix A)', () => {
  it('strips the 4-byte sender_prefix from the body and exposes it as senderPrefixExtraHex (V3)', () => {
    // V3 signed frame layout:
    //   [0]=0x10 [1]=snr*4 [2..3]=rsv [4..9]=from-prefix [10]=path_len
    //   [11]=txt_type(2) [12..15]=timestamp [16..19]=sender_prefix(4B) [20..]=text
    const senderExtra = Buffer.from('deadbeef', 'hex'); // 4B extra sender prefix
    const text = Buffer.from('hello signed', 'utf8');
    const frame = Buffer.alloc(16 + 4 + text.length);
    frame[0] = 0x10;
    frame.writeInt8(8, 1); // snr*4 = 8 → 2 dB
    Buffer.from('aabbccddeeff', 'hex').copy(frame, 4); // from-prefix
    frame[10] = 0xff; // path_len
    frame[11] = TXT_TYPE.SIGNED_PLAIN; // txt_type = 2
    frame.writeUInt32LE(42, 12); // timestamp
    senderExtra.copy(frame, 16); // 4-byte sender prefix extra
    text.copy(frame, 20); // actual text starts at 20
    const msg = decodeContactMsgV3(frame);
    expect(msg?.txtType).toBe(TXT_TYPE.SIGNED_PLAIN);
    expect(msg?.body).toBe('hello signed'); // clean text, no garbage bytes
    expect(msg?.senderPrefixExtraHex).toBe('deadbeef');
  });

  it('leaves senderPrefixExtraHex undefined for PLAIN messages (V3)', () => {
    const text = Buffer.from('plain msg', 'utf8');
    const frame = Buffer.alloc(16 + text.length);
    frame[0] = 0x10;
    Buffer.from('aabbccddeeff', 'hex').copy(frame, 4);
    frame[10] = 0xff;
    frame[11] = TXT_TYPE.PLAIN; // txt_type = 0
    frame.writeUInt32LE(1, 12);
    text.copy(frame, 16);
    const msg = decodeContactMsgV3(frame);
    expect(msg?.body).toBe('plain msg');
    expect(msg?.senderPrefixExtraHex).toBeUndefined();
  });
});

describe('directMessages: decodeContactMsgV1 SIGNED_PLAIN (Fix A)', () => {
  it('strips the 4-byte sender_prefix from the body and exposes it as senderPrefixExtraHex (V1)', () => {
    // V1 signed frame layout:
    //   [0]=0x07 [1..6]=from-prefix [7]=path_len [8]=txt_type(2)
    //   [9..12]=timestamp [13..16]=sender_prefix(4B) [17..]=text
    const senderExtra = Buffer.from('cafebabe', 'hex');
    const text = Buffer.from('v1 signed', 'utf8');
    const frame = Buffer.alloc(13 + 4 + text.length);
    frame[0] = 0x07;
    Buffer.from('aabbccddeeff', 'hex').copy(frame, 1);
    frame[7] = 3; // path_len
    frame[8] = TXT_TYPE.SIGNED_PLAIN; // txt_type = 2
    frame.writeUInt32LE(77, 9); // timestamp
    senderExtra.copy(frame, 13); // 4-byte sender prefix extra
    text.copy(frame, 17); // actual text starts at 17
    const msg = decodeContactMsgV1(frame);
    expect(msg?.txtType).toBe(TXT_TYPE.SIGNED_PLAIN);
    expect(msg?.body).toBe('v1 signed');
    expect(msg?.senderPrefixExtraHex).toBe('cafebabe');
  });

  it('leaves senderPrefixExtraHex undefined for PLAIN messages (V1)', () => {
    const text = Buffer.from('plain v1', 'utf8');
    const frame = Buffer.alloc(13 + text.length);
    frame[0] = 0x07;
    Buffer.from('aabbccddeeff', 'hex').copy(frame, 1);
    frame[7] = 0;
    frame[8] = TXT_TYPE.PLAIN;
    frame.writeUInt32LE(1, 9);
    text.copy(frame, 13);
    const msg = decodeContactMsgV1(frame);
    expect(msg?.body).toBe('plain v1');
    expect(msg?.senderPrefixExtraHex).toBeUndefined();
  });
});

// ---- FIX C: decodeSentAck flood flag robustness (Fix C) ----------------

describe('directMessages: decodeSentAck flood flag non-zero (Fix C)', () => {
  it('treats any non-zero flood byte as flood=true, not just 1', () => {
    const frame = Buffer.alloc(10);
    frame[0] = 0x06;
    frame[1] = 2; // firmware may write values other than 1
    Buffer.from('deadbeef', 'hex').copy(frame, 2);
    frame.writeUInt32LE(1000, 6);
    const ack = decodeSentAck(frame);
    expect(ack?.flood).toBe(true);
  });

  it('treats flood byte 0 as flood=false', () => {
    const frame = Buffer.alloc(10);
    frame[0] = 0x06;
    frame[1] = 0;
    Buffer.from('deadbeef', 'hex').copy(frame, 2);
    frame.writeUInt32LE(1000, 6);
    const ack = decodeSentAck(frame);
    expect(ack?.flood).toBe(false);
  });
});

describe('directMessages: CLI sends report on cliSendState, not messageState', () => {
  it('RESP_SENT for a CLI id emits cliSendState and leaves messageState untouched', () => {
    const { ctx, state, messageStates, cliStates } = makeCtx();
    addContact(state);
    enqueueCliSend(ctx, 'cli-1', { contactKey: `c:${PK}` });
    expect(queuedIds(ctx)).toEqual(['cli-1']);

    directMessagesFeature.handle(0x06, sentFrame('deadbeef'), ctx);

    expect(messageStates).toHaveLength(0);
    expect(cliStates).toEqual([{ id: 'cli-1', contactKey: `c:${PK}`, state: 'sent' }]);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);
    resetDmState(ctx, 'cleanup');
  });

  it('fires onState with the phase when RESP_SENT pops the entry', () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    const phases: Array<[string, string | undefined]> = [];
    enqueueCliSend(ctx, 'cli-1', {
      contactKey: `c:${PK}`,
      onState: (s, reason) => phases.push([s, reason]),
    });
    directMessagesFeature.handle(0x06, sentFrame('deadbeef'), ctx);
    expect(phases).toEqual([['sent', undefined]]);
    directMessagesFeature.handle(0x82, confirmedFrame('deadbeef'), ctx);
    expect(phases).toEqual([
      ['sent', undefined],
      ['ack', undefined],
    ]);
    resetDmState(ctx, 'cleanup');
  });

  it('fires onState with the failure reason when failOldestDmSend drops the entry', () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    const phases: Array<[string, string | undefined]> = [];
    enqueueCliSend(ctx, 'cli-1', {
      contactKey: `c:${PK}`,
      onState: (s, reason) => phases.push([s, reason]),
    });
    // The entry is deleted for a terminal phase — the hook must still fire, or
    // a fire-and-forget sender never learns the send died.
    failOldestDmSend(ctx, 'radio rejected send');
    expect(phases).toEqual([['failed', 'radio rejected send']]);
    expect(ctx.rt.dm.cliSends.size).toBe(0);
  });

  it('fires onState with the disconnect reason when resetDmState tears the FIFO down', () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    const phases: Array<[string, string | undefined]> = [];
    enqueueCliSend(ctx, 'cli-1', {
      contactKey: `c:${PK}`,
      onState: (s, reason) => phases.push([s, reason]),
    });
    resetDmState(ctx, 'transport disconnected');
    expect(phases).toEqual([['failed', 'transport disconnected']]);
  });

  it('PUSH_SEND_CONFIRMED for a CLI id emits cliSendState ack and frees the entry', () => {
    const { ctx, state, messageStates, cliStates } = makeCtx();
    addContact(state);
    enqueueCliSend(ctx, 'cli-1', { contactKey: `c:${PK}` });
    directMessagesFeature.handle(0x06, sentFrame('deadbeef'), ctx);
    directMessagesFeature.handle(0x82, confirmedFrame('deadbeef'), ctx);

    expect(messageStates).toHaveLength(0);
    expect(cliStates.map((c) => c.state)).toEqual(['sent', 'ack']);
    expect(ctx.rt.dm.cliSends.size).toBe(0);
  });

  it('failOldestDmSend on a CLI id emits cliSendState failed', () => {
    const { ctx, state, messageStates, cliStates } = makeCtx();
    addContact(state);
    enqueueCliSend(ctx, 'cli-1', { contactKey: `c:${PK}` });
    failOldestDmSend(ctx, 'disconnected');
    expect(messageStates).toHaveLength(0);
    expect(cliStates).toEqual([{ id: 'cli-1', contactKey: `c:${PK}`, state: 'failed' }]);
    expect(ctx.rt.dm.cliSends.size).toBe(0);
  });

  it('frees the CLI entry immediately when no ack will follow', () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    enqueueCliSend(ctx, 'cli-1', { contactKey: `c:${PK}` });
    directMessagesFeature.handle(0x06, sentFrame('00000000'), ctx);
    expect(ctx.rt.dm.cliSends.size).toBe(0);
    expect(ctx.rt.dm.pendingDmAcks.size).toBe(0);
  });

  it('routes interleaved DM and CLI sends to their own channels in FIFO order', () => {
    const { ctx, state, messageStates, cliStates } = makeCtx();
    addContact(state);
    state.insertMessage({ id: 'm1', key: `c:${PK}`, body: 'hi', ts: 1, state: 'sending' });
    enqueueDmSend(ctx, 'm1');
    enqueueCliSend(ctx, 'cli-1', { contactKey: `c:${PK}` });
    state.insertMessage({ id: 'm2', key: `c:${PK}`, body: 'yo', ts: 2, state: 'sending' });
    enqueueDmSend(ctx, 'm2');

    directMessagesFeature.handle(0x06, sentFrame('aaaa0001'), ctx); // → m1
    directMessagesFeature.handle(0x06, sentFrame('aaaa0002'), ctx); // → cli-1
    directMessagesFeature.handle(0x06, sentFrame('aaaa0003'), ctx); // → m2

    expect(messageStates).toEqual([
      { id: 'm1', state: 'sent' },
      { id: 'm2', state: 'sent' },
    ]);
    expect(cliStates).toEqual([{ id: 'cli-1', contactKey: `c:${PK}`, state: 'sent' }]);
    resetDmState(ctx, 'cleanup');
  });

  it('dequeueDmSend drops the CLI tag alongside the FIFO entry', () => {
    const { ctx, state } = makeCtx();
    addContact(state);
    const slot = enqueueCliSend(ctx, 'cli-1', { contactKey: `c:${PK}` });
    dequeueDmSend(ctx, slot);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(0);
    expect(ctx.rt.dm.cliSends.size).toBe(0);
  });

  it('dequeueDmSend of a drained slot leaves a newer send with the same id queued', () => {
    const { ctx } = makeCtx();
    const stale = enqueueDmSend(ctx, 'm1');
    resetDmState(ctx, 'session stopped');
    enqueueDmSend(ctx, 'm1');
    dequeueDmSend(ctx, stale);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(1);
    resetDmState(ctx, 'cleanup');
  });

  it('resetDmState does not drain a send queued by a listener on its failed event', () => {
    const { ctx } = makeCtx();
    enqueueDmSend(ctx, 'm1');
    let failures = 0;
    ctx.events.on('messageState', (id, state) => {
      if (state !== 'failed' || failures >= 50) return;
      failures += 1;
      enqueueDmSend(ctx, id);
    });
    resetDmState(ctx, 'session stopped');
    expect(failures).toBe(1);
    expect(ctx.rt.dm.dmSendQueue).toHaveLength(1);
    resetDmState(ctx, 'cleanup');
  });

  it('resetDmState clears the CLI tags after failing the queue', () => {
    const { ctx, state, cliStates } = makeCtx();
    addContact(state);
    enqueueCliSend(ctx, 'cli-1', { contactKey: `c:${PK}` });
    resetDmState(ctx, 'disconnected');
    expect(cliStates).toEqual([{ id: 'cli-1', contactKey: `c:${PK}`, state: 'failed' }]);
    expect(ctx.rt.dm.cliSends.size).toBe(0);
  });
});

describe('directMessages: unmatched CLI replies', () => {
  // RESP_CONTACT_MSG_RECV_V3 with txt_type=CLI_DATA.
  function cliReplyFrame(senderPrefixHex: string, body: string): Buffer {
    const text = Buffer.from(body, 'utf8');
    const frame = Buffer.alloc(16 + text.length);
    frame[0] = 0x10;
    Buffer.from(senderPrefixHex, 'hex').copy(frame, 4);
    frame[10] = 0xff;
    frame[11] = TXT_TYPE.CLI_DATA;
    frame.writeUInt32LE(1, 12);
    text.copy(frame, 16);
    return frame;
  }

  it('emits cliUnmatched with the contactKey and stores no message', () => {
    const { ctx, state, events } = makeCtx();
    addContact(state);
    const seen: unknown[] = [];
    events.on('cliUnmatched', (e) => seen.push(e));

    directMessagesFeature.handle(0x10, cliReplyFrame('aabbccddeeff', 'OK'), ctx);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      contactKey: `c:${PK}`,
      senderPrefixHex: 'aabbccddeeff',
      body: 'OK',
    });
    expect(state.getMessagesForKey(`c:${PK}`)).toHaveLength(0);
  });

  it('omits contactKey and creates no placeholder contact for an unknown sender', () => {
    const { ctx, state, events } = makeCtx();
    const seen: Array<{ contactKey?: string }> = [];
    events.on('cliUnmatched', (e) => seen.push(e));

    directMessagesFeature.handle(0x10, cliReplyFrame('010203040506', 'late'), ctx);

    expect(seen).toHaveLength(1);
    expect(seen[0].contactKey).toBeUndefined();
    expect(state.getContacts()).toHaveLength(0);
  });

  it('still routes to a pending awaiter when one is registered', () => {
    const { ctx, state, events } = makeCtx();
    addContact(state);
    const seen: unknown[] = [];
    events.on('cliUnmatched', (e) => seen.push(e));
    let claimed: string | null = null;
    setAdminHooks(ctx, {
      onCliReply: (_prefix, body) => {
        claimed = body;
        return true;
      },
    });

    directMessagesFeature.handle(0x10, cliReplyFrame('aabbccddeeff', 'PERM SET'), ctx);

    expect(claimed).toBe('PERM SET');
    expect(seen).toHaveLength(0);
    expect(state.getMessagesForKey(`c:${PK}`)).toHaveLength(0);
  });

  it('leaves a plain (non-CLI) DM on the normal message path', () => {
    const { ctx, state, events } = makeCtx();
    addContact(state);
    const seen: unknown[] = [];
    events.on('cliUnmatched', (e) => seen.push(e));
    const frame = cliReplyFrame('aabbccddeeff', 'hello');
    frame[11] = TXT_TYPE.PLAIN;

    directMessagesFeature.handle(0x10, frame, ctx);

    expect(seen).toHaveLength(0);
    expect(state.getMessagesForKey(`c:${PK}`)).toHaveLength(1);
  });
});

describe('directMessages: inbound CLI commands (txt_type CLI_COMMAND)', () => {
  // RESP_CONTACT_MSG_RECV_V3 / RESP_CONTACT_MSG_RECV with txt_type=CLI_COMMAND.
  function cliCommandFrameV3(senderPrefixHex: string, command: string, ts = 1_700_000_000): Buffer {
    const text = Buffer.from(command, 'utf8');
    const frame = Buffer.alloc(16 + text.length);
    frame[0] = 0x10;
    Buffer.from(senderPrefixHex, 'hex').copy(frame, 4);
    frame[10] = 0xff;
    frame[11] = TXT_TYPE.CLI_COMMAND;
    frame.writeUInt32LE(ts, 12);
    text.copy(frame, 16);
    return frame;
  }
  function cliCommandFrameV1(senderPrefixHex: string, command: string, ts = 1_700_000_000): Buffer {
    const text = Buffer.from(command, 'utf8');
    const frame = Buffer.alloc(13 + text.length);
    frame[0] = 0x07;
    Buffer.from(senderPrefixHex, 'hex').copy(frame, 1);
    frame[7] = 0xff;
    frame[8] = TXT_TYPE.CLI_COMMAND;
    frame.writeUInt32LE(ts, 9);
    text.copy(frame, 13);
    return frame;
  }

  it('emits cliCommandReceived from a V3 frame and stores no message', () => {
    const { ctx, state, events } = makeCtx();
    addContact(state);
    const seen: unknown[] = [];
    const unmatched: unknown[] = [];
    events.on('cliCommandReceived', (e) => seen.push(e));
    events.on('cliUnmatched', (e) => unmatched.push(e));

    directMessagesFeature.handle(0x10, cliCommandFrameV3('aabbccddeeff', 'reboot'), ctx);

    expect(seen).toEqual([
      {
        contactKey: `c:${PK}`,
        senderPrefixHex: 'aabbccddeeff',
        command: 'reboot',
        ts: 1_700_000_000_000,
        receivedAt: expect.any(Number),
      },
    ]);
    expect(unmatched).toHaveLength(0);
    expect(state.getMessagesForKey(`c:${PK}`)).toHaveLength(0);
  });

  it('decodes a pre-V3 frame the same way', () => {
    const { ctx, state, events } = makeCtx();
    addContact(state);
    const seen: Array<{ command: string; contactKey?: string }> = [];
    events.on('cliCommandReceived', (e) => seen.push(e));

    directMessagesFeature.handle(0x07, cliCommandFrameV1('aabbccddeeff', 'get name'), ctx);

    expect(seen).toEqual([expect.objectContaining({ contactKey: `c:${PK}`, command: 'get name' })]);
    expect(state.getMessagesForKey(`c:${PK}`)).toHaveLength(0);
  });

  it('omits contactKey and creates no placeholder contact for an unknown sender', () => {
    const { ctx, state, events } = makeCtx();
    const seen: Array<{ contactKey?: string; senderPrefixHex: string }> = [];
    events.on('cliCommandReceived', (e) => seen.push(e));

    directMessagesFeature.handle(0x10, cliCommandFrameV3('010203040506', 'ver'), ctx);

    expect(seen).toHaveLength(1);
    expect(seen[0].contactKey).toBeUndefined();
    expect(seen[0].senderPrefixHex).toBe('010203040506');
    expect(state.getContacts()).toHaveLength(0);
  });
});
