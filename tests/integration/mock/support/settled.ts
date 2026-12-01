import { advanceUntil } from './mockRadio';

/**
 * Advance fake time until `promise` settles, then return its value (or
 * throw its rejection). For session calls that wait on the radio or the mesh
 * across several timers, such as `sendDmTextWithRetry`, so a test never
 * picks how long the call takes.
 *
 * Candidate for the shared harness (`mockRadio.ts`).
 */
export async function advanceUntilSettled<T>(
  promise: Promise<T>,
  opts: { timeoutMs?: number; stepMs?: number; what?: string } = {},
): Promise<T> {
  let settled = false;
  const tracked = promise.then(
    (value) => {
      settled = true;
      return value;
    },
    (err: unknown) => {
      settled = true;
      throw err;
    },
  );
  // Keep a rejection from surfacing as unhandled while time advances.
  tracked.catch(() => {});
  await advanceUntil(() => settled, { what: 'the promise to settle', ...opts });
  return tracked;
}
