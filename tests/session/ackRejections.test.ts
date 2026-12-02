import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProtocolError, ProtocolTimeoutError } from '../../src/model/errors';
import type { LoopbackTransport } from '../../src/ports/transport';
import { MeshCoreSession } from '../../src/session/session';
import { deliver, makeSession } from '../support/harness';

// A command answered RESP_OK / RESP_ERR (here setDeviceTime) can fail three
// ways, and only the radio's refusal is a ProtocolError. A timeout or a link
// drop used to reject as ProtocolError with no error code too, which looks the
// same as a bare RESP_ERR.

const EPOCH = 1_800_000_000;

/** Settle a promise into `{ value }` or `{ error }` without an unhandled rejection. */
function outcome<T>(p: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  return p.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

describe('a RESP_OK / RESP_ERR command that fails', () => {
  let session: MeshCoreSession;
  let transport: LoopbackTransport;

  beforeEach(() => {
    vi.useFakeTimers();
    // Skip the connect handshake: its own unanswered requests would queue
    // ahead of the command under test.
    vi.spyOn(MeshCoreSession.prototype as unknown as { handshake: () => Promise<void> }, 'handshake').mockResolvedValue(
      undefined,
    );
    ({ session, transport } = makeSession());
    transport.setState('connected');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('rejects ProtocolError carrying the error byte when the radio refuses it', async () => {
    const p = outcome(session.setDeviceTime(EPOCH));
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, '0106'); // RESP_ERR ILLEGAL_ARG
    const r = await p;
    expect('error' in r && r.error).toBeInstanceOf(ProtocolError);
    expect(r).toMatchObject({ error: { errorCode: 0x06 } });
  });

  it('rejects ProtocolTimeoutError when the radio does not answer', async () => {
    const p = outcome(session.setDeviceTime(EPOCH));
    await vi.advanceTimersByTimeAsync(5_000);
    const r = await p;
    expect('error' in r && r.error).toBeInstanceOf(ProtocolTimeoutError);
    expect('error' in r && r.error).not.toBeInstanceOf(ProtocolError);
  });

  it('rejects with the reason when the link drops first', async () => {
    const p = outcome(session.setDeviceTime(EPOCH));
    await vi.advanceTimersByTimeAsync(0);
    transport.setState('idle');
    expect(await p).toEqual({ error: new Error('transport disconnected') });
  });

  it('rejects with the reason when the session stops first', async () => {
    const p = outcome(session.setDeviceTime(EPOCH));
    await vi.advanceTimersByTimeAsync(0);
    session.stop();
    expect(await p).toEqual({ error: new Error('session stopped') });
  });
});
