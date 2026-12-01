import type { MockRadio } from '@andyshinn/meshcore-mock-radio';
import type { MeshCoreSession } from '../../../../src/index.js';
import { advanceUntil, type Connected, type ConnectOptions, connect } from './mockRadio';

/**
 * Await `promise` while advancing fake time in small steps, so a session call
 * whose reply (or timeout) needs the clock to move can settle. Resolves or
 * rejects with the promise's own outcome; throws if it is still pending after
 * `timeoutMs` of fake time.
 *
 * Candidate for the shared harness: every phase that calls a session method
 * with a timer behind it needs this.
 */
export async function drive<T>(promise: Promise<T>, opts: { timeoutMs?: number; what?: string } = {}): Promise<T> {
  let settled = false;
  const tracked = promise.then(
    (v) => {
      settled = true;
      return v;
    },
    (err: unknown) => {
      settled = true;
      throw err;
    },
  );
  // Swallow here so an early rejection is not reported as unhandled; `tracked`
  // is awaited below and rethrows.
  tracked.catch(() => {});
  await advanceUntil(() => settled, { timeoutMs: opts.timeoutMs ?? 30_000, what: opts.what ?? 'the call to settle' });
  return tracked;
}

/**
 * Stop `session`, close its link, and connect a fresh session on a new
 * in-process link to the same radio: what an app does after a restart. The
 * new session learns everything from the radio's handshake, so a setting that
 * survives this was persisted on the radio and read back.
 *
 * Candidate for the shared harness (phase 1 needs the same for re-sync).
 */
export async function reconnect(
  radio: MockRadio,
  session: MeshCoreSession,
  transport: { close(): Promise<void> },
  opts?: ConnectOptions,
): Promise<Connected & { transport: ReturnType<MockRadio['connectInProcess']> }> {
  session.stop();
  await transport.close();
  const next = radio.connectInProcess();
  return { ...(await connect({ radio, transport: next }, opts)), transport: next };
}
