import type { MockRadio, NodeRef, RepeaterNode, World } from '@andyshinn/meshcore-mock-radio';
import { advanceUntil } from './mockRadio';

// Helpers for the remote-admin tests (repeaters and sensors). Candidates for
// the shared harness in ./mockRadio.ts.

/** How the radio reaches the node under test. */
export type Reach = 'direct' | 'relayed';

/** Both reaches, for `describe.each`. */
export const REACHES: readonly Reach[] = ['direct', 'relayed'];

/**
 * Put `node` on the mesh behind `radio`: linked to it directly, or through a
 * relay repeater named "Relay". Returns the relay (undefined for `'direct'`).
 * The radio does not know the relay, so it never shows up as a contact.
 */
export function placeNode(world: World, radio: MockRadio, node: NodeRef, reach: Reach): RepeaterNode | undefined {
  if (reach === 'direct') {
    world.link(radio, node, { snr: 9.5, rssi: -72 });
    return undefined;
  }
  const relay = world.repeater({ name: 'Relay' });
  world.link(radio, relay, { snr: 9.5, rssi: -72 });
  world.link(relay, node, { snr: 4, rssi: -101 });
  return relay;
}

/**
 * Advance fake time until `promise` settles, then return it (so a rejection
 * reaches the caller's `await` / `expect(...).rejects`). A rejection is handled
 * from the start, so a promise that rejects while time is moving is never
 * reported as unhandled. Rejects itself when `timeoutMs` of fake time pass
 * first (default 60 000, past every admin timeout in the library).
 *
 * Stopgap, like `advanceUntil`: lets a test wait for the session's own answer
 * or timeout without picking a duration.
 */
export async function untilSettled<T>(promise: Promise<T>, opts: { timeoutMs?: number; what?: string } = {}): Promise<T> {
  let settled = false;
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await advanceUntil(() => settled, { timeoutMs: opts.timeoutMs ?? 60_000, what: opts.what ?? 'the promise to settle' });
  return promise;
}
