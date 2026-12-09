import type { ContactKind } from './types';

// Default timeouts for the admin / CLI request families. Public so a consumer
// can render an accurate countdown or size its own queue without hardcoding
// values that belong to the library.

/** Default wait for a repeater's CLI reply (`repeaterSendCli`). */
export const CLI_REPLY_TIMEOUT_MS = 30_000;

/** Default wait for the radio's RESP_SENT echo after an admin write. Also the
 *  default for a fire-and-forget CLI send, which resolves on that echo. */
export const ADMIN_SENT_TIMEOUT_MS = 5_000;

/** Default wait for a mesh-routed admin reply — binary/anon requests, login. */
export const ADMIN_REPLY_TIMEOUT_MS = 20_000;

/** Default wait for the radio's own telemetry (`requestSelfTelemetry`). The
 *  radio answers at once, without touching the air. */
export const SELF_TELEMETRY_TIMEOUT_MS = 5_000;

/** How long after a CLI command is abandoned — timed out, aborted, or
 *  superseded by a newer command to the same repeater — the library keeps
 *  expecting its late reply. While it does, a CLI reply from that repeater that
 *  arrives too soon after a newer command was sent to be that command's answer
 *  (see {@link CLI_STALE_REPLY_GUARD_MS}) is treated as the late reply instead,
 *  and surfaces on `cliUnmatched` with `stale: true`. */
export const CLI_STALE_REPLY_WINDOW_MS = 60_000;

/** Default guard, per contact kind, for `repeaterSendCli`'s
 *  `staleReplyGuardMs`: a CLI reply that arrives sooner than this after the
 *  command was sent cannot be its answer, so while an earlier command's late
 *  reply is still owed it is taken to be that late reply. Each value sits
 *  100 ms under the delay the firmware waits before it even transmits a CLI
 *  reply (`CLI_REPLY_DELAY_MILLIS` 600 ms on a repeater and 1000 ms on a
 *  sensor, `SERVER_RESPONSE_DELAY` 300 ms on a room server); the real answer
 *  also has to cross the air twice, so it always arrives later. `chat` nodes
 *  run no CLI and get the smallest value. */
export const CLI_STALE_REPLY_GUARD_MS: Readonly<Record<ContactKind, number>> = {
  repeater: 500,
  room: 200,
  sensor: 900,
  chat: 200,
};

/** How long after a telemetry subscription's expiry the library keeps routing
 *  pushes carrying its tag, so one sent just before expiry and still crossing
 *  the mesh is delivered. The subscription is dropped (and
 *  `telemetrySubscriptionEnded` fires with `'expired'`) once this has passed. */
export const TELEMETRY_PUSH_GRACE_MS = 60_000;
