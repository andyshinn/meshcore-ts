/** Thrown when a contact operation references a public key that isn't in the
 *  discovered pool, so it can't be added to the radio or favourited. Maps to
 *  HTTP 422 (request well-formed, but the referenced contact can't be acted
 *  on) rather than a 503 device error. */
export class UnknownContactError extends Error {
  constructor(public readonly publicKeyHex: string) {
    super(`unknown discovered contact ${publicKeyHex}`);
    this.name = 'UnknownContactError';
  }
}

/** Thrown when CMD_ADD_UPDATE_CONTACT is rejected with ERR_CODE_TABLE_FULL —
 *  the radio's on-device contact store is full (overwrite-oldest off, or every
 *  slot is a favourite). Maps to HTTP 409. The message is user-facing. */
export class ContactTableFullError extends Error {
  constructor() {
    super('Contact list full — remove a contact or enable overwrite-oldest.');
    this.name = 'ContactTableFullError';
  }
}

/** Thrown when a companion command is answered with RESP_ERR. `errorCode` is
 *  the firmware error byte (ERR_CODE_*); undefined on a bare RESP_ERR.
 *  `message` overrides the generic text when the caller knows what failed. */
export class ProtocolError extends Error {
  constructor(
    public readonly errorCode?: number,
    message?: string,
  ) {
    super(
      message ??
        (errorCode !== undefined
          ? `radio returned error 0x${errorCode.toString(16).padStart(2, '0')}`
          : 'radio returned an error'),
    );
    this.name = 'ProtocolError';
  }
}

/** Thrown when a build-flag-gated command (e.g. private-key export/import) is
 *  answered with RESP_DISABLED on this firmware build. */
export class FeatureDisabledError extends Error {
  constructor() {
    super('feature disabled on this firmware build');
    this.name = 'FeatureDisabledError';
  }
}

/** Thrown when a companion request times out waiting for its expected reply. */
export class ProtocolTimeoutError extends Error {
  constructor(public readonly expectedCode: number) {
    super(`timeout waiting for frame 0x${expectedCode.toString(16).padStart(2, '0')}`);
    this.name = 'ProtocolTimeoutError';
  }
}

/** A node answered REQ_TYPE_SUBSCRIBE with a granted timeout of 0: it has no
 *  flood-scope region to push under (no default region and an unscoped
 *  request), the min deltas were rejected, or (firmware 1.19 sensor) a shared
 *  read-only login asked for GPS movement alerts. */
export class TelemetrySubscribeRefusedError extends Error {
  constructor(public readonly contactKey: string) {
    super(
      `telemetry subscription refused by ${contactKey}: the node has no scope region to push under, ` +
        'or it rejected the min deltas',
    );
    this.name = 'TelemetrySubscribeRefusedError';
  }
}

/** subscribeTelemetry refused to send: the connected companion runs firmware
 *  with ver code below 14 (before v1.18), which drops telemetry pushes. A
 *  push is a reply with no request waiting for it, and companion firmware
 *  forwards those to the app (as PUSH_BINARY_RESPONSE) only from v1.18
 *  (companion_radio MyMesh.cpp onContactResponse). The node would grant the
 *  subscription and push for up to its lifetime, and the companion would
 *  throw every push away. Update the companion firmware. */
export class TelemetryPushesUnsupportedError extends Error {
  constructor(
    public readonly firmwareVerCode: number,
    public readonly minVerCode: number,
  ) {
    super(
      `telemetry subscriptions need companion firmware ver code ${minVerCode} (v1.18) or later; ` +
        `the radio reports ver code ${firmwareVerCode}, which drops telemetry pushes`,
    );
    this.name = 'TelemetryPushesUnsupportedError';
  }
}

/** A telemetry SUBSCRIBE or UNSUBSCRIBE went out, but the node sent no reply
 *  within `timeoutMs`. The firmware answers neither when the client is a
 *  guest login, nor on firmware without subscriptions (repeaters before
 *  1.19, sensors before 1.18), and the login reply doesn't tell these apart
 *  (its FIRMWARE_VER_LEVEL did not change in 1.19). So this means "the node
 *  doesn't support it, or won't grant it to this login, or the packet was
 *  lost", unlike a refusal (TelemetrySubscribeRefusedError), a radio that
 *  rejected the send (ProtocolError), or a disconnect. */
export class TelemetryNoReplyError extends Error {
  constructor(
    public readonly contactKey: string,
    public readonly request: 'subscribe' | 'unsubscribe',
    public readonly timeoutMs: number,
  ) {
    super(
      `telemetry ${request} to ${contactKey}: no reply (timed out after ${timeoutMs}ms); ` +
        'the node may be a repeater before 1.19, the login a guest, or the packet lost',
    );
    this.name = 'TelemetryNoReplyError';
  }
}

/** A login to a node was answered by one of its telemetry pushes, or by its
 *  reply to a telemetry SUBSCRIBE / UNSUBSCRIBE, instead of its login reply.
 *  The companion matches a pending login by the node's key prefix only
 *  (companion_radio/MyMesh.cpp onContactResponse), so whatever that node
 *  sends first takes the login's place. It is reported as PUSH_LOGIN_SUCCESS
 *  when the byte after the tag is 0 (a push timestamp's low byte, a grant's
 *  low byte, or any UNSUBSCRIBE reply), carrying the push or request tag
 *  where the server's clock goes. The radio then no longer waits for the
 *  real login reply, so the login can't complete; log in again. `kind` says
 *  what the tag was. */
export class TelemetryPushAsLoginError extends Error {
  constructor(
    public readonly contactKey: string,
    public readonly tagHex: string,
    public readonly kind: 'push' | 'subscribe' | 'unsubscribe' = 'push',
  ) {
    super(
      `login to ${contactKey} failed: the radio delivered ${
        kind === 'push' ? 'a telemetry push' : `the reply to a telemetry ${kind} request`
      } (tag ${tagHex}) as the login reply; log in again`,
    );
    this.name = 'TelemetryPushAsLoginError';
  }
}

/** A typed companion CLI helper (`session.getCompanionTzOffset()` and the
 *  like, over `session.runCli`) got an error reply from the radio's own CLI
 *  ("Error, …", "Error: …" or "Unknown command"), or a reply it could not
 *  parse. `reply` is the firmware's text. `unknownCommand` is true when the
 *  firmware or board lacks the setting: a 1.19 key on 1.18, or `buzzer` on a
 *  board built without one. `unsupported` is true when the firmware knows the
 *  key but the board lacks the hardware behind it ("Error: unsupported"):
 *  `adc.multiplier` on a board without an adjustable ADC. */
export class CompanionCliError extends Error {
  readonly unknownCommand: boolean;
  readonly unsupported: boolean;
  constructor(
    public readonly command: string,
    public readonly reply: string,
    message?: string,
  ) {
    super(`companion CLI "${command}": ${message ? `${message} (reply: ${JSON.stringify(reply)})` : reply}`);
    this.name = 'CompanionCliError';
    this.unknownCommand = reply === 'Unknown command';
    this.unsupported = reply === 'Error: unsupported';
  }
}
