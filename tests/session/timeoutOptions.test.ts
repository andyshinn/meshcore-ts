import { Buffer } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkTimeoutMs, MAX_TIMER_DELAY_MS } from '../../src/features/timeoutOption';
import { Errors, type Models } from '../../src/index.js';
import { frameBuf } from '../support/frames';
import { deliver, makeSession } from '../support/harness';

// #123: every caller-supplied `timeoutMs` goes through the same check as the
// telemetry subscriptions' `replyTimeoutMs` (#101). setTimeout fires at once
// for NaN, a negative delay, Infinity or anything over 2^31-1, so such a
// value would time the wait out immediately.

const PK = 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899';
const KEY = `c:${PK}`;

/** Values setTimeout can't hold, or that aren't numbers at all. */
const BAD = [
  Number.NaN,
  -1,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  2 ** 31,
  '5000',
  null,
  Symbol('t'),
  Object.create(null),
] as unknown as number[];

const repeater = (): Models.Contact => ({ key: KEY, publicKeyHex: PK, name: 'Rpt', kind: 'repeater' });

/** A started, connected session that knows its own identity and a repeater. */
function connected(): ReturnType<typeof makeSession> {
  const h = makeSession();
  h.transport.setState('connected');
  deliver(h.transport, frameBuf('selfInfo'));
  h.session.state.upsertContact(repeater());
  return h;
}

/** RESP_SENT: [0x06][flood][tag u32][est u32]. */
function respSent(tagHex: string): Buffer {
  const out = Buffer.alloc(10);
  out[0] = 0x06;
  Buffer.from(tagHex, 'hex').copy(out, 2);
  return out;
}

/** Options whose `timeoutMs` reads `ms` the first time and NaN after that,
 *  counting the reads. */
function readOnceOpts(ms: number): { readonly timeoutMs: number; reads: number } {
  return {
    reads: 0,
    get timeoutMs() {
      this.reads += 1;
      return this.reads === 1 ? ms : Number.NaN;
    },
  };
}

describe('checkTimeoutMs', () => {
  it('accepts unset and any number from 0 to 2^31-1', () => {
    for (const v of [undefined, 0, 1, 0.5, 5000, MAX_TIMER_DELAY_MS]) {
      expect(() => checkTimeoutMs('timeoutMs', v)).not.toThrow();
    }
  });

  it('throws RangeError naming the option for anything else', () => {
    for (const v of BAD) expect(() => checkTimeoutMs('timeoutMs', v)).toThrow(RangeError);
    expect(() => checkTimeoutMs('timeoutMs', -1)).toThrow('timeoutMs must be a number from 0 to 2147483647, got -1');
    expect(() => checkTimeoutMs('replyTimeoutMs', '5')).toThrow(
      'replyTimeoutMs must be a number from 0 to 2147483647, got string',
    );
  });
});

describe('timeoutMs is validated before anything is sent', () => {
  it('sendBinaryRequest', async () => {
    const { session, transport } = connected();
    const before = transport.sent.length;
    for (const timeoutMs of BAD) {
      await expect(session.sendBinaryRequest(KEY, Buffer.from([0x05]), { timeoutMs })).rejects.toThrow(RangeError);
    }
    expect(transport.sent.length).toBe(before);
  });

  it('repeaterSendCli, with or without a reply expected', async () => {
    const { session, transport } = connected();
    const before = transport.sent.length;
    for (const timeoutMs of BAD) {
      await expect(session.repeaterSendCli(KEY, 'ver', { timeoutMs })).rejects.toThrow(RangeError);
      await expect(session.repeaterSendCli(KEY, 'reboot', { timeoutMs, expectReply: false })).rejects.toThrow(RangeError);
    }
    expect(transport.sent.length).toBe(before);
  });

  it('requestSelfTelemetry', async () => {
    const { session, transport } = connected();
    const before = transport.sent.length;
    for (const timeoutMs of BAD) {
      await expect(session.requestSelfTelemetry({ timeoutMs })).rejects.toThrow(RangeError);
    }
    expect(transport.sent.length).toBe(before);
  });

  it('runCli', async () => {
    const { session, transport } = connected();
    const before = transport.sent.length;
    for (const timeoutMs of BAD) {
      await expect(session.runCli('ver', { timeoutMs })).rejects.toThrow(RangeError);
    }
    expect(transport.sent.length).toBe(before);
  });
});

// The options are read once, when the method is called: a getter that turns
// bad after its first read can't slip past the check into the timer.
describe('timeoutMs is read once, at call time', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Assert `p` is still pending at 99 ms and rejects at 100 ms. The
   *  rejection is observed before time advances, so it is never unhandled. */
  async function timesOutAt100(p: Promise<unknown>): Promise<unknown> {
    let outcome: { err: unknown } | undefined;
    p.then(
      () => {
        outcome = { err: undefined };
      },
      (err: unknown) => {
        outcome = { err };
      },
    );
    await vi.advanceTimersByTimeAsync(99);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBeDefined();
    return outcome?.err;
  }

  it('sendBinaryRequest waits the validated time for the reply', async () => {
    const { session, transport } = connected();
    const opts = readOnceOpts(100);
    const p = session.sendBinaryRequest(KEY, Buffer.from([0x05]), opts);
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, respSent('cafebabe'));
    expect(String(await timesOutAt100(p))).toMatch(/timed out after 100ms/);
    expect(opts.reads).toBe(1);
  });

  it('repeaterSendCli', async () => {
    const { session } = connected();
    const opts = readOnceOpts(100);
    const p = session.repeaterSendCli(KEY, 'ver', opts);
    expect(String(await timesOutAt100(p))).toMatch(/timed out after 100ms/);
    expect(opts.reads).toBe(1);
  });

  it('requestSelfTelemetry', async () => {
    const { session } = connected();
    const opts = readOnceOpts(100);
    const p = session.requestSelfTelemetry(opts);
    expect(await timesOutAt100(p)).toBeInstanceOf(Errors.ProtocolTimeoutError);
    expect(opts.reads).toBe(1);
  });

  it('runCli', async () => {
    const { session } = connected();
    const opts = readOnceOpts(100);
    const p = session.runCli('ver', opts);
    expect(await timesOutAt100(p)).toBeInstanceOf(Errors.ProtocolTimeoutError);
    expect(opts.reads).toBe(1);
  });
});
