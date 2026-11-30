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

/** Shortest time a genuine CLI reply can take to arrive after we write the
 *  command. The repeater firmware holds every CLI reply back by
 *  `CLI_REPLY_DELAY_MILLIS` (600 ms) before transmitting it, and the command's
 *  own airtime and the reply's come on top. Room servers (1500 ms) and sensors
 *  (1000 ms) wait longer still, so 600 ms is the floor for every node type.
 *  After a CLI command to a repeater goes unanswered (timed out, aborted,
 *  superseded or cut off by a disconnect), a reply from that repeater arriving
 *  sooner than this after the next command was written must be the late answer
 *  to the old command, so `repeaterSendCli` drops it rather than resolving the
 *  new command with it. */
export const CLI_MIN_REPLY_MS = 600;
