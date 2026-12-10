---
title: Changelog
description: Notable changes to meshcore-ts, newest first.
---

Notable changes to `meshcore-ts`, newest first. Versions follow
[semantic versioning](https://semver.org/); pre-`1.0` minor bumps may still
carry behaviour changes.

## Unreleased

### Added

- **`Errors.CompanionCliError` flags `unsupported`.** It is true when the
  firmware knows the key but the board lacks the hardware behind it and
  answers `Error: unsupported`: `getCompanionAdcMultiplier` /
  `setCompanionAdcMultiplier` on a board without an adjustable ADC. Before,
  only the reply text told this apart from a refused value. See
  [Typed CLI helpers](../guides/events-and-state/#typed-cli-helpers).

- **Inbound CLI commands surface on `cliCommandReceived`.** Companion firmware
  v1.18+ queues a CLI command (`TXT_TYPE_CLI_COMMAND`, 3) from a contact
  without the remote-CLI permission to the app instead of running it. The
  session used to store it as an ordinary DM whose text was the command. It
  now emits `cliCommandReceived` (`{ contactKey, senderPrefixHex, command, ts,
  receivedAt }`) and keeps it out of the message store, the way a stray CLI
  reply goes to `cliUnmatched`, so an app can show "X tried to run a command
  on your radio" instead of a chat line. New `Protocol.TXT_TYPE.CLI_COMMAND`,
  `Models.CliCommandReceivedEvent` and `Ports.EventName.CLI_COMMAND_RECEIVED`.
  Firmware v1.17 drops these commands, so the event never fires there. See
  [CLI sends are not DMs](../guides/events-and-state/#cli-sends-are-not-dms).
  ([#131](https://github.com/andyshinn/meshcore-ts/issues/131))

- **Auto-renew under an app-supplied lock.** `subscribeTelemetry`'s
  `autoRenew` also takes `{ acquire }`, a function the session calls before
  each renewal (retries too) that resolves a release function once the
  app's lock is held. The renewal goes out under that lock and the lock is
  released once its reply is in or timed out, so a renewal can no longer
  land in the middle of the app's login or status request to the node. The
  `signal` passed to `acquire` aborts when the renewal is no longer wanted;
  a rejected `acquire` counts as a failed renewal and is retried. An
  `autoRenew` object without an `acquire` function rejects with `TypeError`
  before sending. `autoRenew: true` is unchanged. New
  `Features.AutoRenewOptions` type. See
  [Renewing under your app's lock](../guides/telemetry-subscriptions/#renewing-under-your-apps-lock).
  ([#135](https://github.com/andyshinn/meshcore-ts/issues/135))

- **Telemetry push tags survive an app restart.** A node keeps its
  subscription lease (up to 1 h on a repeater) after the app exits, and a
  push under it that lands during a `repeaterLogin` to that node could pass
  as the login's reply in the next process (a failed login, or a successful
  one when the push timestamp's low byte is 0). New
  `session.getTelemetryPushLeases()` lists every push tag a node may still be
  pushing under, as `Models.TelemetryPushLease`
  (`{ contactKey, pushTagHex, leaseEndsAt }`, plain JSON), and
  `session.guardTelemetryPushLeases(leases)` guards them in a new session
  until each lease ends, plus 5 min, as a disconnect does within one
  process: such a login rejects with `Errors.TelemetryPushAsLoginError`.
  Seeded tags are not routed, and a fresh push tag avoids them. An
  acknowledged `unsubscribeTelemetry` now also ends the guarded leases for
  that node, since the node drops its one subscription per client. See
  [across an app restart](../guides/telemetry-subscriptions/#across-an-app-restart).
  ([#126](https://github.com/andyshinn/meshcore-ts/issues/126))

- **Remote CLI permission per contact.** Companion firmware 1.18 added contact
  flag bit 4 (`0x10`): a contact holding it can run this radio's CLI over the
  air. `Contact.remoteCliAllowed` and `DiscoveredContact.remoteCliAllowed`
  decode it, and `session.setContactRemoteCli(contactKey, allowed)` grants or
  revokes it, keeping the favourite and telemetry bits. It writes and resolves
  like `setContactTelemetryPerms`. Helpers: `Models.remoteCliAllowedFromFlags`,
  `Models.flagsWithRemoteCli`, `Models.CONTACT_FLAG_REMOTE_CLI`.
  ([#132](https://github.com/andyshinn/meshcore-ts/issues/132))

- **`DeviceCapabilities.companionCli` tells companion CLI 1.18 from 1.19.**
  Both report `FIRMWARE_VER_CODE` 14. On ver code 14+ the handshake runs
  `get ble.name` (a 1.19 key) once per connect: `Unknown command` sets
  `'1.18'`, a name sets `'1.19'`, before `syncProgress` reaches `done`. It is
  `undefined` below ver code 14, when the probe gets no answer (it stops
  waiting once a later command is answered, so it never holds up the next
  command's `RESP_ERR`), and after a disconnect, which now clears `gps` and
  `companionCli` in one `deviceCapabilities` event. New `Features.CompanionCliLevel` type. See
  [1.18 or 1.19](../guides/events-and-state/#118-or-119).
  ([#133](https://github.com/andyshinn/meshcore-ts/issues/133))

### Changed

- **`subscribeTelemetry` refuses a companion that drops pushes, and names
  "no reply".** Companion firmware before v1.18 (`FIRMWARE_VER_CODE` 13)
  throws away every reply no request is waiting for, which is what a
  telemetry push is, so a node could grant a subscription and push for an
  hour into nothing. `subscribeTelemetry` now rejects with the new
  `Errors.TelemetryPushesUnsupportedError` (`firmwareVerCode`, `minVerCode`)
  before sending when this connection's `DEVICE_INFO` reports a ver code
  below 14. `unsubscribeTelemetry` still goes out. A SUBSCRIBE or
  UNSUBSCRIBE the node never answers now rejects with the new
  `Errors.TelemetryNoReplyError` (`contactKey`, `request`, `timeoutMs`)
  instead of a plain Error; its message still says "timed out". A guest
  login, a repeater before 1.19 and a lost packet all end this way and
  can't be told apart. See
  [When it fails](../guides/telemetry-subscriptions/#when-it-fails).
  ([#134](https://github.com/andyshinn/meshcore-ts/issues/134))

### Docs

- `Protocol.ERR_EVENT.DIAG1` and the 0.12.0 note on it now say that 1.19 room
  servers set it too, not just repeaters and sensors.
  ([#137](https://github.com/andyshinn/meshcore-ts/issues/137))

### Fixed

- **A reply nothing is left to drop no longer passes as the newest command's
  own.** A command's waiter could leave its queue while its reply might still
  come: its tombstone expired, or it timed out after a tombstone ahead of it
  dropped a reply that may have been its own (it leaves no tombstone then).
  That late `RESP_ERR` or `RESP_SENT` then went to the oldest waiting command,
  and when that was the newest one (a telemetry SUBSCRIBE / UNSUBSCRIBE, say)
  the session took it as surely that command's. So a SUBSCRIBE credited
  another send's late `RESP_SENT` looked certain of its tag, and a login to
  the node went out at once with the node's reply still to come (the case
  #97 guards against). The session now counts these orphaned replies. While
  one may still come, no `RESP_ERR` or `RESP_SENT` counts as in step. The
  count drops when a reply arrives that no command waits for, and resets when
  the link goes. Nothing else ends it: nothing bounds how late a reply can be.
  The late reply itself still lands on the oldest waiting command, as before:
  a reply carries no request id.
  ([#156](https://github.com/andyshinn/meshcore-ts/issues/156))

- **`setCompanionGpsEnabled` and `setCompanionGpsPeriod` now update
  `GpsConfig`.** They changed the radio's GPS through its CLI but left the
  session's mirror stale until the next custom-vars read. After an `OK`, the
  session now sets `GpsConfig.enabled` (`true` for `gps on` and for any
  `gps period N`, which also turns GPS on in firmware 1.19:
  `src/helpers/CommonGpsPrefs.cpp` at `companion-v1.19.0`; `false` for
  `gps off`) and emits `gpsConfig` when it changed. `intervalSec` is left
  alone: the CLI period is a separate setting from `gps_interval`. A refused
  command changes nothing, and neither does a reply that lands after the link
  dropped. ([#127](https://github.com/andyshinn/meshcore-ts/issues/127))

- **GPS operations now run one at a time, so `GpsConfig` follows the radio.**
  `setCompanionGpsEnabled`, `setCompanionGpsPeriod`, `setGpsConfig`,
  `setCustomVar` for `gps` / `gps_interval`, `requestCustomVars` and the
  `watchRadioSettings` poll each update `GpsConfig` after their reply, with a
  different number of steps in between. Two of them in flight together could
  have both replies land in one transport read and their updates applied in
  the wrong order, leaving `GpsConfig.enabled` opposite to the radio. They now
  share a per-session queue: each is written only after the previous one was
  answered and applied. A queued call whose link drops before its turn sends
  nothing (`false`, or a rejection for the methods that reject).
  ([#127](https://github.com/andyshinn/meshcore-ts/issues/127))

- **The remaining `timeoutMs` options are validated.** `sendBinaryRequest`,
  `repeaterSendCli`, `requestSelfTelemetry` and `runCli` accepted any
  `timeoutMs`, and `setTimeout` fires almost at once for `NaN`, a negative
  value, `Infinity` or anything over 2147483647, so the wait timed out
  immediately. They now reject with `RangeError`, before anything is sent,
  when it is set to anything but a number from 0 to 2147483647, as
  `replyTimeoutMs` already does for telemetry subscriptions; leaving it unset
  still uses the default. Each reads its options once, when it is called.
  The ACL, neighbours and avg/min/max helpers and the typed companion CLI
  helpers take no timeout and are unchanged.
  ([#123](https://github.com/andyshinn/meshcore-ts/issues/123))

- **`watchRadioSettings()` keeps its timer's phase as subscribers come and
  go.** Each subscribe or unsubscribe used to restart the shared timer, so a
  subscriber that came and went more often than the interval (a GPS control
  scrolling in and out of view) could stop the poll from ever firing. The
  timer is now left alone unless the shortest interval changes; then, or when
  a first subscriber arrives, the next poll is due one interval after the last
  poll on this connection, at once if that has passed. ([#129](https://github.com/andyshinn/meshcore-ts/issues/129))

- **Over TCP, a `runCli` tag's hold-back starts once the socket hands the
  bytes to the OS.** `TcpTransport.send()` resolves once `net.Socket` has
  queued the frame, so bytes buffered on a stalled socket could reach the
  radio after a timed-out command's hold-back ended and its tag was reused.
  `TcpTransport` now passes a callback to `socket.write()` and implements
  `Transport.whenWritten()`, as `SerialTransport` does. Writes the socket drops
  when it closes (or when a dial fails) count as written then, since they can
  no longer reach the radio. `SocketLike.write` takes the optional callback; a
  `createSocket` socket that is not a Node.js Writable stream is waited on for
  at most 10 seconds until it first calls one. No command's timing changes.
  ([#120](https://github.com/andyshinn/meshcore-ts/issues/120))

- **Room server status replies decode their post counters.** A room server's
  status struct (`ServerStats`, `simple_room_server/MyMesh.cpp:26-40`) matches
  the repeater's for its first 48 bytes, then ends with two `u16` counters,
  `n_posted` and `n_post_push`, where a repeater sends `RX airtime` and
  `RX errors` (`u32` each). Every reply was decoded with the repeater layout,
  so a room showed a bogus `RX airtime` such as 131075 s. The
  `repeaterStatus` event now decodes a room's tail as **`Posted`** and
  **`Post pushes`**. `Protocol.decodeStatusFields(b, kind?)` and
  `Protocol.parseStatusResponse(frame, kind?)` take an optional
  `Protocol.StatusNodeKind` (a contact's `kind`); `'room'` selects the room
  layout and anything else, or none, keeps the repeater one. Sensors have no
  binary status reply, so there is no sensor layout.
  ([#125](https://github.com/andyshinn/meshcore-ts/issues/125))

- **A lost `RESP_SENT` no longer leaves a path discovery able to swallow the
  next command's error.** When a timed-out DM or repeater-admin send's
  `RESP_SENT` was lost, the send's tombstone dropped the next `RESP_SENT`,
  which could be a `sendPathDiscoveryReq`'s. The discovery then timed out and
  left a tombstone of its own, which dropped the next command's `RESP_ERR`:
  that command timed out instead of rejecting with the radio's error code.
  Every tombstone kind (acks, admin sends, DM sends, lookups) now flags the
  same waiters when it drops a reply, so the discovery leaves no tombstone.
  ([#119](https://github.com/andyshinn/meshcore-ts/issues/119))

- **A contact walk the radio goes silent on now reports a settled
  `syncProgress`.** When the 10 s idle watchdog ends a walk that stopped
  mid-list, the session now emits `syncProgress` with `contacts: { done,
  total: done }`, the same settled shape a normal end produces, counting the
  records actually delivered. Before, the bar stayed mid-count, and for a
  walk the library started itself (after an advert) the app had no sign the
  walk was over. A walk cut short still emits no `contactsSynced`, which is
  how to tell it from a complete one. A walk the radio resumes after that is
  watched again, so a second stall settles progress too.
  ([#128](https://github.com/andyshinn/meshcore-ts/issues/128))

- **Overlapping writes to one contact no longer undo each other.**
  `setContactFavourite`, `setContactTelemetryPerms`, `setContactRemoteCli`,
  `setContactPath` and `addContactToRadio` each send the whole contact record,
  built from what the session knew when the call started. Two of them running
  at once for the same contact could put back a bit the other had just changed,
  for example re-granting a revoked remote CLI permission on the radio while
  the app showed it revoked. Calls for the same contact now run one after
  another, and so does the temporary zero-hop path an anonymous request to a
  flood contact (`repeaterRequestOwnerInfo` and friends) writes; calls for
  different contacts are not held up. A call still queued when the link drops
  (a disconnect, or `stop()`) does not run on the next connection:
  `setContactRemoteCli` / `setContactTelemetryPerms` resolve false and the
  others reject.
  ([#132](https://github.com/andyshinn/meshcore-ts/issues/132))

- **`stop()` ends in-flight `sendDmTextWithRetry` retries.** 0.12.0 blocked
  each write while the session is stopped, but a retry loop waiting out an
  attempt resumed after `stop()`, and a `start()` before its next attempt was
  due sent that attempt on the new session (the caveat noted under 0.12.0's
  "Radio writes are blocked during `stop()`"). `stop()` now ends the loop at
  once: the call resolves `ok: false` with error `session stopped`, the
  message is marked `'failed'` (once; a send still waiting for `RESP_SENT`
  is already failed by the stop), and no further attempt or path reset is
  written, even after a later `start()`. It settles even while a transport
  write it made has not. A send whose ACK (`PUSH_SEND_CONFIRMED`) arrived
  before the `stop()`, including a `stop()` from a listener on that `'ack'`,
  still resolves `ok: true`. A `stop()` and `start()` from a listener on a
  DM's `'sent'` event no longer leave its ACK to be credited on the
  restarted session.
  ([#121](https://github.com/andyshinn/meshcore-ts/issues/121))

- **`getContactByKey` lookups and contact walks no longer overlap.** A
  `RESP_CONTACT` names its key but not its request, so while a
  `GET_CONTACTS` walk streamed, a record could be a walk row or a lookup's
  answer. When a timed-out lookup's late answer arrived mid-walk, the session
  took it for a walk row and kept the lookup's tombstone, which then dropped
  the next command's `NOT_FOUND`: that command (e.g. `removeContactFromRadio`)
  timed out instead of getting its error. Now a lookup requested while a walk
  is running or queued is written once the walk is over, and its 5 s timeout
  starts then; a walk waits while a lookup is in flight or its tombstone is
  queued (up to 5 s more). Lookups held behind a walk go before the next
  walk, and lookups requested while a walk waits go after it, so neither
  starves. A held lookup resolves `null` without being sent if the link drops
  or `stop()` is called. A walk the session gave up on (no frames for 10 s)
  can still leave the radio's iteration open; a late lookup answer that
  arrives then still keeps the tombstone, as before.
  ([#116](https://github.com/andyshinn/meshcore-ts/issues/116))

- **A telemetry push, or another reply from the node, no longer takes a
  status reply's place.** `sendStatusReq` now sends `GET_STATUS` with
  `CMD_SEND_BINARY_REQ` instead of `CMD_SEND_STATUS_REQ`. The request on the
  air is byte for byte the same, but the companion now matches the reply by
  its tag rather than by the node's key prefix. Before, whatever the node
  sent next while a status request was pending was handed over as the status,
  its first 4 bytes stripped: a push from a subscribed node (reported as a
  `repeaterStatus` decoded from push bytes), or a late reply to an earlier
  request (which then timed out). Pushes now reach `telemetryPush` and
  earlier requests get their replies. The `repeaterStatus` event is
  unchanged, and a `PUSH_STATUS_RESPONSE` from another app's
  `CMD_SEND_STATUS_REQ` is still reported. An older status request's late
  snapshot is no longer reported as a newer request's. The session waits
  for the reply for 20 s, or for the radio's own estimate from `RESP_SENT`
  when that is longer. `Protocol.buildStatusReqData` builds the request body.
  Like `sendTelemetryReq` and the other admin requests, status now needs a
  companion with `CMD_SEND_BINARY_REQ` (v1.7.3 or later).
  ([#124](https://github.com/andyshinn/meshcore-ts/issues/124))

- **`setCompanionTzOffset` no longer writes a fractional offset to a 1.18
  radio.** 1.18 truncates it to whole hours and answers `OK`, so the old
  read-back rejected only after the radio had stored the truncated value. On
  `companionCli: '1.18'` (probed first if not yet known) a fractional offset
  now rejects `CompanionCliError` without being sent. If the probe gets no
  answer, the write and read-back run as before. A call whose link drops
  before it writes (still queued behind another, or probing) now rejects
  instead of writing on the next connection.
  ([#130](https://github.com/andyshinn/meshcore-ts/issues/130))

### For consumers

- **`getContactByKey` can wait for a contact walk before it is sent.** A
  lookup made during `getContacts()`, the handshake's sync or a background
  re-sync now resolves after that walk ends, so allow for the walk's length
  on top of the 5 s lookup timeout. A `getContacts()` made while a lookup is
  outstanding waits for it, up to 10 s when its answer is late or lost.

## 0.12.0

_Companion and repeater firmware v1.19.0 support, including telemetry
subscriptions and the radio's own CLI. 1.19 changes no companion frame layout;
the session now handles the behaviour it changed, and is tested against
v1.19.0 and v1.18.0. This release also fixes late and stray replies landing on
the wrong command, contact walks overlapping, and commands racing `stop()`.
See **For consumers**._

### Added

- **`SessionState.getChannelByKey(key)`** — O(1) lookup by channel key,
  returning `null` when absent. `SessionState` channels are now backed by a
  `Map` with a memoized `getChannels()` array, mirroring contacts: ordering is
  unchanged, and an array a caller already holds stays a valid snapshot across
  later mutations. If `setChannels()` is given a repeated key, the first entry
  is kept (the one the old `find`-based lookup used). Named `ByKey` to avoid confusion with
  `session.getChannel(idx)`, which reads a radio slot. ([#9](https://github.com/andyshinn/meshcore-ts/issues/9))

- **`session.runCli(command, opts?)` runs a command on the radio's own CLI.**
  Firmware v1.18+ (`FIRMWARE_VER_CODE` 14) answers `CMD_RUN_CLI_COMMAND` with
  `RESP_CODE_CLI_REPLY`, and `runCli` resolves that reply text verbatim, e.g.
  `runCli('get tz.offset')` → `'> 0.0'`. Nothing goes on the air. The session
  tags each command with an `XX|` prefix the firmware reflects, so a late
  reply to a timed-out command is dropped rather than answering the next one.
  A caller's own `XX|` prefix is replaced on the wire by a session tag and
  restored on the reply, so it can't collide with one.
  New `Protocol.CMD.RUN_CLI_COMMAND` (66) and `Protocol.RESP.CLI_REPLY` (29),
  `Models.LOCAL_CLI_TIMEOUT_MS` (5 s), the `Features.LocalCliOptions` type, and
  `Features.LOCAL_CLI_MAX_COMMAND_BYTES` (172) and
  `Features.LOCAL_CLI_UNKNOWN_COMMAND`. See
  [The radio's own CLI](../guides/events-and-state/#the-radios-own-cli).

- **Read-only logins report their role.** `LoginSuccess` has a new `role`
  field (`'guest' | 'readOnly' | 'readWrite' | 'admin'`), read from the login
  reply's ACL byte. A v1.19 repeater or sensor grants `'readOnly'` to a login
  with its read-only password (`set ro.password` on the remote CLI). The admin
  session store (`session.admin.getSession(...).role`) records the same role;
  it used to record every non-admin login as `'guest'`.

- **Telemetry subscriptions.** `session.subscribeTelemetry(key, { minDeltas })`
  asks a repeater (firmware 1.19+) or sensor (1.18+) to push its telemetry
  when a watched reading moves by more than a threshold. Pushes arrive as
  `telemetryPush` events, routed by a per-node push tag, so several nodes can
  be subscribed at once. `unsubscribeTelemetry`, `getTelemetrySubscription`
  and `getTelemetrySubscriptions` go with it. `telemetrySubscriptionEnded`
  reports expiry, unsubscribe and disconnect. Subscriptions last at most 1 h
  on a repeater; pass `autoRenew: true` to have the session re-subscribe.
  `Protocol` gains `REQ_TYPE.SUBSCRIBE` / `UNSUBSCRIBE`, `LPP_TYPE`, the
  request builders and reply decoders, and the firmware LPP sizing helpers
  (`lppDataSize`, `lppMultiplier`, `lppIsSigned`). See the
  [Telemetry subscriptions guide](../guides/telemetry-subscriptions/).
  Requests to one node go out one at a time, so the session's record matches
  the subscription the node kept. Leases are counted from when each request
  was sent, so a slow reply never makes the session renew after the node's
  lease ended. `Errors.TelemetryPushAsLoginError` reports a login that the
  companion answered with one of the node's pushes, or with its reply to a
  SUBSCRIBE or UNSUBSCRIBE (`kind`). While the radio's `RESP_SENT` for such
  a request is lost or late, so its tag is uncertain, a `repeaterLogin` to
  that node waits up to 20 s before sending, rather than risk taking the
  request's reply as a login. `Protocol.LPP_TYPES_UNWATCHABLE` lists
  the LPP types the firmware can't watch (humidity, polyline, accelerometer,
  gyrometer). `Features.SubscribeTelemetryOptions` and
  `Features.UnsubscribeTelemetryOptions` type the options.
- **`DeviceCapabilities.gps` says whether the radio can drive a GPS module.**
  The handshake now sends `CMD_GET_CUSTOM_VARS` once, after the auto-add
  read and before the contact walk, so a radio that answers has set it before
  `syncProgress` reaches `done`. Every `RESP_CUSTOM_VARS` (handshake, `requestCustomVars()`,
  `watchRadioSettings` polls) sets `gps: true` when the reply lists `gps`
  and `gps: false` when it doesn't. Firmware lists it only when the board is
  built with GPS support and a module was detected at boot; without it, the
  radio also refuses `setGpsConfig` / `setCustomVar('gps', …)`. It stays
  `undefined` until a reply arrives, on firmware that answers the command with
  `RESP_ERR` or loses the reply (the connect still completes), and after a
  disconnect. A reply that lands as the link drops, after a disconnect or
  after `stop()` is not applied, and a listener that drops the link part-way
  stops the rest of it. A `requestCustomVars()` made while the handshake's
  read is pending waits for that read to settle, then gets its own reply.
  If the radio leaves that read unanswered for 10 s, `requestCustomVars()`
  rejects `ProtocolTimeoutError` until the late reply arrives, the radio
  answers another command, or the link drops. `deviceCapabilities` is emitted when it changes. See
  [GPS availability](../guides/events-and-state/#gps-availability).
- **Deleting a message from the session store now sticks.**
  `session.state.removeMessage(id, { suppress? })` drops a message and, by
  default, suppresses its id so a later delivery of the same message (channel
  and inbound DM ids are deterministic) is neither stored nor announced on
  `messageUpserted` / `messages`. `suppressMessageIds(ids)` seeds the set from
  your own deletions at startup; `unsuppressMessageIds(ids)`,
  `isMessageSuppressed(id)` and `suppressedMessageIds()` manage it.
  `insertMessage` and `upsertMessage` now return whether they stored the
  message. See [Deleting messages](../guides/messaging/#deleting-messages).

- **Typed helpers for the radio's own CLI.** Over `runCli`, the session can
  now read and change the settings firmware 1.19 added to the companion CLI:
  `getCompanionTzOffset` / `setCompanionTzOffset` (fractional offsets),
  `getCompanionBleName` / `setCompanionBleName`, `getCompanionAdcMultiplier` /
  `setCompanionAdcMultiplier`, `getCompanionBuzzer` / `setCompanionBuzzer`,
  and the GPS family (`getCompanionGpsStatus`, `setCompanionGpsEnabled`,
  `getCompanionGpsPeriod` / `setCompanionGpsPeriod`,
  `getCompanionGpsFirstFixTimeout` / `setCompanionGpsFirstFixTimeout`,
  `getCompanionGpsFix`, `companionGpsOnce`, `companionGpsSync`,
  `getCompanionGpsFixStats`, `getCompanionGpsDiag`). An error reply, or one a
  helper can't parse, rejects the new `Errors.CompanionCliError`, with
  `command`, the firmware's `reply`, and `unknownCommand: true` when the
  firmware or board lacks the key (a 1.19 key on 1.18, `buzzer` on a board
  without one). `setCompanionTzOffset` reads a fractional offset back and
  rejects on 1.18, which keeps whole hours; on 1.19 the read-back must match
  the radio's print of the float32 value (5.125 as 5.1, 5.14999999 as 5.2),
  and the session runs its tz writes one at a time so one call's read-back
  never sees another's value. `setCompanionBleName` resolves the configured
  name (an RP2040 board advertises at most 29 bytes of it) and refuses `[ ] \ : , ? *`, control characters and names over 31 UTF-8 bytes
  (`Features.MAX_COMPANION_BLE_NAME_BYTES`) before sending. Types:
  `Features.CompanionGpsStatus`, `CompanionGpsFix`, `CompanionGpsFixStats`,
  `SetBleNameResult`. See
  [Typed CLI helpers](../guides/events-and-state/#typed-cli-helpers).
- **`Protocol.ERR_EVENT`** names the bits of the status `Error events` field:
  `FULL`, `CAD_TIMEOUT`, `STARTRX_TIMEOUT` and `DIAG1`. They stay set until
  the node reboots or an admin runs `clear stats`.

### Changed

- **Breaking: channel-message ids now include the sender.** The id hashed the
  text with the `"<sender>: "` prefix stripped, so two senders posting the
  same words on one channel in the same second shared an id. They were merged
  into one row, and deleting one dropped the other. Inbound channel ids are
  now `chmsg2-<channelKey>-<senderTs>-<hash>`, where the hash covers the full
  display-name-prefixed text the firmware sends
  (`BaseChatMesh::sendGroupMessage`). Two nodes with the same display name
  can still share an id: a channel message carries no sender key. Every
  inbound channel id changes, including ones without a sender prefix. The new
  `chmsg2-` prefix means an old id can never stand for a different message:
  `Alice: Bob: hi` used to hash `Bob: hi`, which is what Bob's `hi` hashes
  now. The new `Features.channelMessageId(channelKey, timestampUnix, text)`
  computes an id. See **For consumers** for migration.

- **Text a v1.19 node would drop is refused up front.** Firmware v1.19 drops an
  inbound DM or remote-CLI text that contains a control character other than
  tab, LF or CR (NUL included), with no ACK and no CLI reply. `sendDmText` and
  `sendDmTextWithRetry` now resolve `ok: false` for such text, and
  `repeaterSendCli` rejects, without writing anything. The new
  `Protocol.findRefusedTextChar` and `Protocol.refusedTextError` run the same
  check, for apps that want to flag the text before sending.
  Channel text is not checked: v1.19 does not check it either.
- **A trace no longer resolves from another reply with the same tag.**
  `repeaterTracePath` waited under the same key as binary requests, so a
  `PUSH_BINARY_RESPONSE` whose tag matched the caller-chosen trace tag (a
  request reply, or a telemetry push) resolved the trace with raw bytes.
  Trace waiters are now matched against `PUSH_TRACE_DATA` only, through the
  new `AdminSessionStore.awaitTrace` / `resolveTrace` / `rejectTrace`.
- **`encodeAddUpdateContact` throws on an all-zero public key.** That is the
  key of an empty firmware slot. v1.19 skips such slots in every lookup, so
  each write would add a contact that can never be found or removed.
- **A disconnect right after `start()` tears the connection down.** On a
  transport already connected at `start()`, the session accepted commands at
  once but recorded the connection a microtask later, so a link drop in
  between ended nothing: a telemetry grant from the dead link still
  installed a subscription, and the firmware ver code read on it gated
  `runCli` on the next connection. The session now owns the connection
  before `start()` returns. The `'connected'` broadcast and handshake are
  still deferred a microtask; a `stop()` in the same tick as `start()` now
  fails in-flight requests as it does for any connection.

- **`runCli` reply tags start at random and are held back after a timeout.**
  Every session started at tag `00`, and a tag was free again as soon as its
  command timed out, so a late reply could answer a newer command that reused
  the tag: the first commands of the next session on the same radio, or a
  command after the counter wrapped. Each session now starts at a random tag,
  and a tag whose command got no reply (timeout, abort after the write,
  dropped link) is held back for 5 minutes of monotonic time
  (`Features.LOCAL_CLI_TAG_QUARANTINE_MS`), so a wall-clock change can't
  end it early. The reply carries only the tag, so
  a stale reply from an earlier session can still match by chance (about 1 in
  3844).
- **A `runCli` tag stays held while its write is still pending.** The reply
  wait times out without waiting for the transport, and the 5-minute hold-back
  started then. A write stalled past it (a blocked BLE or serial write)
  reached the radio after its tag was reused, and the late reply answered the
  newer command. The hold-back now starts once the write completes or fails.
- **Over serial, a `runCli` tag's hold-back starts once the port hands the
  bytes to the OS.** `SerialTransport.send()` resolves once node-serialport
  has queued the frame, which can be long before it is written (a write
  queued while the port is closed waits for the next open), so the hold-back
  could still end before the command reached the radio. `SerialTransport`
  now passes a callback to `port.write()` and exposes it as the new optional
  `Transport.whenWritten()`, which runCli's hold-back waits on. No command's
  timing changes: `send()` still resolves on queueing. A port that is a
  Node.js Writable stream (node-serialport's `SerialPort` is) is trusted to
  call the callback; any other port is waited on for at most 10 seconds until
  it first calls one, so a port ignoring the callback can't hold tags forever.
  The new `SerialTransportOptions.writeCallback` overrides that guess. A
  command answered by its own tagged reply frees its tag at once, whether or
  not its write has reported.
  The callback means the OS has the bytes, not the radio. ([#100](https://github.com/andyshinn/meshcore-ts/issues/100))
- **Telemetry thresholds are truncated, not rounded.** `subscribeTelemetry`
  and `encodeTelemetryMinDeltas` rounded each `delta` to the type's
  resolution, so a switch `delta` of 0.6 went out as 1 and the node's strict
  `>` check never pushed a 0 → 1 change. They now truncate, as the firmware's
  `LPPData::putFloat` does, which pushes exactly when a reading moves by more
  than `delta` (0.9999995 on a switch goes out as 0). Only a product within
  float noise of a whole step counts as that step (0.29 V is 29, not 28).

### Docs

- Repeater and sensor login roles: what guest, read-only and admin logins may
  request, and that a sensor withholds location from a login with its shared
  read-only password, not from a client saved in its ACL as read-only, so
  `role === 'readOnly'` alone doesn't say whether GPS comes back.
- The 162-byte on-air limit on a 1.19 repeater's CLI reply (a longer one is
  never sent, so `repeaterSendCli` times out), the `ERR_EVENT` flags, and
  the dup counters saturating at 65535.
- A subscription whose watched values stay within their thresholds of 0 gets
  no initial push.

### Fixed

- **A refused telemetry subscribe no longer loses pushes from an earlier
  lease.** Repeater and sensor firmware store a SUBSCRIBE's push tag before
  checking the request (`simple_repeater/MyMesh.cpp:465`,
  `simple_sensor/SensorMesh.cpp:281`), so a refused one moves any lease the
  node still holds for us (say, from before a reconnect or restart) onto the
  new tag. The session dropped that tag on a refusal, so those pushes went
  unrouted and, after a later disconnect, unguarded. It now keeps routing
  the tag, re-subscribing reuses it, and after a disconnect it stays guarded
  against login replies for the rest of the old lease when the session knows
  it. ([#98](https://github.com/andyshinn/meshcore-ts/issues/98))

- **A late `NOT_FOUND` from a timed-out `getContactByKey` no longer fails
  the next command.** The radio answers a lookup for a contact it doesn't
  hold with `RESP_ERR` `NOT_FOUND`, which names no request. When that answer
  arrived after the lookup's 5 s timeout, it was taken as the answer to
  whatever command was waiting next: a setter or typed request rejected with
  `NOT_FOUND`, or another lookup resolved `null` for a contact the radio has.
  A timed-out lookup now keeps its place for another 5 s, as other commands
  already do, so an answer that late is dropped. One later still can be taken
  as the next command's, as before. Only `NOT_FOUND` (or a `RESP_ERR` with no
  error byte) can answer a lookup, so other errors still reach their own
  command. Lookups for the same key are now sent one at a time: a second
  lookup for a key is written once the first is answered or given up on, and
  its 5 s timeout starts then. A lookup still waiting to be written when the
  link drops or `stop()` is called resolves `null` without being sent.
  ([#102](https://github.com/andyshinn/meshcore-ts/issues/102))

- **A reply-expecting `repeaterSendCli` rejects at once when the send fails.**
  When the radio answered the command's send with `RESP_ERR`, the command
  waited out the whole 30 s reply timeout and then rejected with
  `CLI command timed out after 30000ms`, holding the repeater's CLI slot
  all that time. It now rejects immediately with a `ProtocolError` carrying
  the firmware's error byte, e.g. `CLI send failed: radio rejected send:
  NOT_FOUND (0x02) (repeater is not in the radio contacts)`, or
  `TABLE_FULL (0x03)` when the radio couldn't queue the packet. A disconnect
  within the radio's 5 s confirmation wait now rejects with
  `CLI send failed: <reason>`. A `RESP_ERR` arriving after that wait can't be
  told apart from another command's late answer, so the command keeps
  waiting for its reply as before. `RESP_SENT` still doesn't resolve the
  command; only the repeater's reply does. (#4)

- **Contact sync survives more lost and stray frames.** A follow-up to #89
  ([#7](https://github.com/andyshinn/meshcore-ts/issues/7)), which stopped a
  duplicate `RESP_END_OF_CONTACTS` from wiping the contact store:
  - a `getContactByKey` reply that lands mid-walk, or a replay of one, no
    longer counts toward the walk's declared total, so it can't make a walk
    with a lost record look complete and prune that contact;
  - an END that arrives before the declared count, or whose
    `most_recent_lastmod` isn't the newest `lastmod` the walk delivered, is
    held for 1 s. If more records or another END follow, it was a stale END
    from an earlier walk: `getContacts()` waits for the real END and returns
    the full list instead of a partial one, and `contactsSynced` reports this
    walk's cursor rather than the earlier walk's;
  - a lost `RESP_CONTACTS_START` on a radio with no contacts no longer stalls
    `getContacts()` for 10 s;
  - an END arriving after a disconnect no longer moves the sync progress or
    emits a `contacts` snapshot.

- **Telemetry `replyTimeoutMs` is validated.** `subscribeTelemetry` and
  `unsubscribeTelemetry` accepted any `replyTimeoutMs`, and `setTimeout`
  fires almost at once for `NaN`, a negative value, `Infinity` or anything
  over 2147483647, so the reply wait and every auto-renewal timed out
  immediately. They now reject with `RangeError`, before anything is queued
  or sent, when it is set to anything but a number from 0 to 2147483647;
  leaving it unset still uses the default. The options are read
  once, when the method is called, so changing the object afterwards no longer
  affects the queued request or later renewals.
  ([#101](https://github.com/andyshinn/meshcore-ts/issues/101))

- **Contact walks run one at a time, and `getContacts()` waits for its own.**
  `RESP_CONTACTS_START` and `RESP_END_OF_CONTACTS` carry no walk id, so with
  two `GET_CONTACTS` walks outstanding (say a background re-sync after an
  advert and an app's `getContacts()`), the first walk's END ended the second
  caller's wait and it returned the other walk's list. The session now sends
  one `GET_CONTACTS` at a time: a request made while a walk is running waits
  for it to end, and every request made in that time shares the one fresh walk
  that follows. `getContacts()` resolves when that walk ends, however long a
  healthy walk streams, rather than after a fixed 10 s. A walk gone silent for
  10 s is given up so the next one isn't stuck behind it, and a `getContacts()`
  still queued when the link drops rejects with `connection closed before
  GET_CONTACTS was sent`. `getContacts()` returns the list as its own walk
  left it, even if a walk queued behind it has changed the store since.
  Known limit: once a walk is given up, a reply to it that is still in flight
  can't be told apart from the next walk's (the frames carry no walk id), so a
  `START` that arrives more than 10 s late is taken as the next walk's and
  that walk can return the earlier walk's list.
  ([#108](https://github.com/andyshinn/meshcore-ts/issues/108))

- **A stale END ahead of a walk's START no longer ends that walk early.** The
  radio writes a walk's END before the next walk's START, so an END that
  arrives while this walk's START is owed and before any of its records may
  be an earlier walk's. It is now held for 1 s: a START in that time shows it
  was stale and the walk runs to its real END; silence means this walk's
  START was lost, and the END ends it unpruned, as before.
  ([#107](https://github.com/andyshinn/meshcore-ts/issues/107))

- **Radio writes are blocked during `stop()`.** `session.stop()` emitted its teardown events
  (`telemetrySubscriptionEnded`, `syncProgress`, ...) while the session still
  accepted commands, so one sent from a listener, a re-subscribe say, raced
  the rest of the shutdown onto the wire. The session now counts as stopped
  before the first of those events, and the session blocks every write to the
  radio while it is stopped, including from commands that had no check of
  their own (`setChannel`, `sendStatusReq`, the feature getters, ...). A
  blocked write rejects with `session not started`; depending on the command,
  the caller sees that rejection, `no radio attached` (commands that check
  first), or the command's usual failure value. The block
  applies to each write when it is attempted: a command that writes again
  later, such as a `sendDmTextWithRetry` retry, can still write once the
  session is started again. A getter queued behind the sync lock is the
  exception: one queued before a `stop()`, or called during it, does not run
  after a following `start()`. A `start()` from a teardown listener is
  ignored with a warning, and a nested `stop()` returns at once. A refused
  `repeaterGetLocalStats` no longer leaves an unhandled rejection behind.
  DM sends, anonymous requests (`repeaterRequestOwnerInfo`, ...), CLI
  commands and traces are refused before they set anything up, so a refused
  one can't reset a contact's path or fail a newer send or trace reusing its
  id or tag after a following `start()`; and a `messageState` listener that
  resends every failed DM can no longer keep `stop()` from returning.
  ([#99](https://github.com/andyshinn/meshcore-ts/issues/99))

### For consumers

- **Call `start()` before sending commands.** A session that was never
  started now blocks every write to the radio, even when its transport is
  already connected; some commands used to write regardless. Writes from a
  listener during `stop()` are blocked too.
- **`getContacts()` resolves when its walk ends, not after a fixed 10 s.**
  A call made while another walk is running waits for it. If the link drops
  while it is queued behind that walk, it rejects with `connection closed
  before GET_CONTACTS was sent`. A call still waiting for the session's sync
  lock is not covered by that: it can fail with a transport-specific error
  when it later attempts the write. A walk already
  sent when the link drops can resolve with a partial list.
- **A reply-expecting `repeaterSendCli` rejects at once when the radio
  refuses the send.** It used to wait out the 30 s reply timeout; it now
  rejects immediately with a `ProtocolError` carrying the firmware's error
  code (e.g. `NOT_FOUND`, `TABLE_FULL`). Handle that alongside the timeout.
  See **Fixed**.
- **`repeaterLogin` can wait up to 20 s before sending.** It does so only
  while a telemetry subscribe or unsubscribe to the same node has an uncertain
  tag; size login timeouts or spinners with that in mind.
- **Treat `deviceCapabilities.gps === undefined` as "allow".** Only `false`
  means the radio can't drive GPS. Detection happens at boot only, so a module
  attached later reads `false` until the radio reboots.
- **`GpsConfig.enabled` is now read from the radio on every connect** (when it
  has GPS), so expect a `gpsConfig` event during the handshake.
- **The handshake sends one more command** (`CMD_GET_CUSTOM_VARS`), and a
  later `RESP_DEVICE_INFO` merges its flags into the existing capabilities
  instead of replacing them.
- **Migrate stored channel-message ids.** This applies only to ids this
  library generated for inbound channel messages, which start with `chmsg-`.
  Leave ids your app made for its own outgoing messages alone.
  - Rows: set each id to `Features.channelMessageId(row.key, row.ts / 1000,
    text)`. `text` is `` `${sender}: ${row.body}` `` when `fromPublicKeyHex`
    is `name:<sender>`, and `row.body` otherwise. If you skip this, a later
    delivery of an old message arrives under its new id and becomes a second
    row.
  - Deleted ids: recompute tombstones the same way if you kept the body and
    sender. An old `chmsg-` tombstone is harmless, because it never matches a
    `chmsg2-` id, but it no longer suppresses anything. A message deleted
    under its old id can come back if the radio delivers it again: after its
    seen-packet table wraps, after a reboot, or from its offline queue on the
    next connect.
  - Rows that were merged under one old id can't be split.

- **`runCli` resolves `'Unknown command'` rather than rejecting** when the
  radio's CLI doesn't know the command, and `''` when the command wrote no
  reply. It throws before sending on firmware older than v1.18 (as reported
  on the current connection) and on a command that contains NUL or, without
  its leading spaces, is not 2-172 UTF-8 bytes (175 for a command that
  carries its own `XX|` prefix).
- **`AdminRole` is now `AclRole`.** `AdminSessionState.role` can be
  `'readOnly'` or `'readWrite'` as well as `'admin'` and `'guest'`. A
  `switch` over it needs the two new cases; code that treated "not admin" as
  guest keeps working.
- **`sendDmText`, `sendDmTextWithRetry` and `repeaterSendCli` refuse control
  characters.** Strip or replace characters below U+0020 other than `\t`,
  `\n` and `\r` before sending (for example ANSI escape sequences).
- **Remote CLI replies are still at most 160 bytes.** A v1.19 repeater can
  write a 162-byte reply, but the companion cuts the text of
  `CONTACT_MSG_RECV_V3` to 160 bytes, so the session never sees more.
- **Status dup counters saturate.** A v1.19 repeater reports `Direct dups` and
  `Flood dups` as 65535 once they pass it. Before v1.19 they wrap: the u32
  count is cut to 16 bits, so 70 000 dups read as 4464. Bit 8 (0x100) of
  `Error events` (`Protocol.ERR_EVENT.DIAG1`) means a v1.19 repeater, room
  server or sensor dropped an inbound text that failed its UTF-8 and padding
  check.
- **Renewal is opt-in.** Without `autoRenew`, a subscription ends when the
  granted time runs out; listen for `telemetrySubscriptionEnded` and subscribe
  again if you still want pushes.
- **A guest login, or a repeater before 1.19, never answers a subscribe.** The
  call rejects with a timeout. A node with no flood-scope region rejects with
  `Errors.TelemetrySubscribeRefusedError`.
- **Subscriptions don't survive a reconnect.** They end with
  `reason: 'disconnected'`; log in and subscribe again.
- **A push can be taken for a pending login or status reply.** The companion
  matches those replies by the node's key prefix only (companion
  `MyMesh.cpp` `onContactResponse`), so a push that arrives while a login or
  `GET_STATUS` to the same node is pending is delivered as that reply: a
  failed login, or a status response holding the push bytes. When a push
  timestamp's low byte is 0 it becomes a successful login. The same goes
  for the node's reply to a SUBSCRIBE or UNSUBSCRIBE (every UNSUBSCRIBE
  reply reads as a guest login). The session recognises its own push and
  request tags in that reply, including a push tag for 5 minutes after an
  unsubscribe and until the node's lease ends after a disconnect, and
  rejects the login with `Errors.TelemetryPushAsLoginError` instead. Avoid
  logging in again or polling status on a node while it is pushing or a
  subscribe or unsubscribe to it is in flight.
- **Humidity can't be watched, and hides what follows it.** Firmware 1.19
  reads a 1-byte humidity value as 2 bytes in its threshold check, so
  `subscribeTelemetry` rejects `LPP_TYPE.RELATIVE_HUMIDITY` (and polyline)
  with `RangeError`. Thresholds on values the node reports after a humidity
  reading (a BME280's pressure, later channels) never trigger.
- **Accelerometer and gyrometer can't be watched.** Firmware 1.19 reads their
  6-byte X/Y/Z values through a 32-bit number, losing the X axis, so
  `subscribeTelemetry` rejects both with `RangeError`.
- **`subscribeTelemetry` and `unsubscribeTelemetry` reject when no radio is
  attached**, including after `stop()` with the transport still open, and
  send nothing.
- **The typed CLI helpers reject on error replies; `runCli` still doesn't.**
  Catch `Errors.CompanionCliError` and check `unknownCommand` to tell
  firmware without the key from a refused value.
- **`timeoutSecs` must be at least 1.** A node handed 0 replaces its
  subscription with one that has already expired, then answers as if it had
  refused.

## 0.11.0

_Fixes from running the session against a mock radio that answers like
firmware: late and lost replies no longer land on the wrong command, a dropped
link cancels the handshake, `Transports.Tcp` can reconnect, and session state
follows the radio in more places. A few fixes change types or how calls
reject; see **For consumers**._

### Changed

- **Inbound channel messages carry their hop count.** Channel messages now set
  `meta.hops` and `meta.direct` from the frame's `path_len` byte, by the same
  rule as DMs: a flood arrival sets `hops` (`0` = heard straight from the
  sender), and a non-flood arrival (`path_len` `0xFF`) sets `direct: true`
  with no `hops`. When a channel message is merged again, through a
  re-delivery or a late RX-log copy, `hops`/`direct` keep describing the
  first reception and the copy's routes still join `paths`. Consumers that
  assumed these fields only appear on DMs will now see them on channel
  messages too. ([#51](https://github.com/andyshinn/meshcore-ts/issues/51))

### Fixed

- **Contact and channel names no longer split a multi-byte character.**
  `encodeAddUpdateContact` and `encodeSetChannel` cut an overlong name to 31
  UTF-8 bytes and back off to a character boundary, so the radio never stores
  half a character and reports the name ending in U+FFFD. A channel name is now
  capped at 31 bytes, matching the firmware's NUL-terminated `name[32]`. The
  `truncateUtf8` helper behind this also backs `BufferWriter.writeCString`.
  ([#71](https://github.com/andyshinn/meshcore-ts/issues/71))
- **Firmware older than companion v1.14.0 gets 1-byte path hashes.** Firmware
  before `FIRMWARE_VER_CODE` 10 has no path-hash-mode setting, routes with
  1-byte hashes, and sends `DEVICE_INFO` without the `path_hash_mode` byte.
  The session kept its 2-byte default against such radios, so
  `setContactPath`, `sendRawData` and other path splitting and encoding
  assumed 2-byte hops. A `DEVICE_INFO` without the byte now sets
  `RadioSettings.pathHashMode` to `1` (and emits `radioSettings` when that
  changes it). ([#74](https://github.com/andyshinn/meshcore-ts/issues/74))
- **`Transports.Tcp` can reconnect.** After the device closed the connection,
  after `close()`, or after a refused or timed-out `connect()`, the transport
  kept its dead socket, so the next `connect()` rejected with "already
  connected". It now lets go of the socket when it closes, and `connect()`
  dials a new one; a started session re-runs its handshake on it. Calling
  `close()` while a connect is still dialing now rejects that `connect()` at
  once instead of leaving it to the connect timeout, which used to set the
  transport to `error` later, even if a newer connection was up by then.
- **`Transports.Tcp` ends `idle` after `close()` or a dropped connection.**
  `close()` after a socket error or a failed `connect()` left the state at
  `error`, so a caller could not tell a closed transport from a failed one,
  and a remote hang-up ended in `error` or `idle` depending on whether a write
  hit the reset first. A closed socket now always leaves the transport `idle`
  (the `error` is still reported first), matching `Transports.Serial`. A
  `connect()` that fails while dialing still ends in `error` until the next
  `connect()` or `close()`.
  ([#75](https://github.com/andyshinn/meshcore-ts/issues/75))
- **`Transports.Tcp`: a second `connect()` while dialing joins the first.** It
  used to reject with "already connected" though nothing was connected yet; it
  now returns the in-progress connect's promise.
  ([#75](https://github.com/andyshinn/meshcore-ts/issues/75))
- **`Transports.Tcp` no longer splices a cut-off frame into the next
  connection.** A partial frame buffered when the socket closed stayed in the
  de-framer, so after a reconnect the first frames from the device were glued
  onto it and lost. The buffer is now dropped when the socket closes, as
  `Transports.Serial` already does.
- **A channel message's `messageUpserted` carries the stored row.** On
  delivery the event carried the incoming message rather than the row in the
  store, so it lacked `meta.timesHeard` (and, on a re-delivery, the paths
  merged in from earlier copies). It now carries the stored row, as a DM's
  does.

- **`pathLearned` fires when a flood attempt teaches a route.** Firmware
  pushes `PATH_UPDATED` and then `SEND_CONFIRMED` back to back, but the session
  only learns the new path from the contact refresh that `PATH_UPDATED`
  schedules, a round trip after the ACK. `sendDmTextWithRetry` compared paths
  the moment the ACK landed, so it never saw a new one. It now waits for that
  refresh (at most about 5.5 s) before comparing, so after a flood that
  learns a route the send resolves one `GET_CONTACT_BY_KEY` round trip later
  than before, with `pathLearned` already emitted.

- **`decodeOnAirPacket` decodes PATH packets as encrypted peer datagrams.**
  On air a PATH return is `[dest_hash][src_hash][MAC 2B][ciphertext]`, like a
  `TXT_MSG`, with its path and extra inside the ciphertext. The decoder read
  it as plaintext, so real PATH packets came out as garbage `path` fields or
  as `raw`. **Type change:** the `path` variant of `OnAirPayload` is now
  `{ kind: 'path'; destHash; srcHash; macHex; cipherLen }`, the same fields as
  `txtMsg` / `req` / `response`; `pathLen`, `hashSize`, `pathHashesHex`,
  `extraType` and `extraHex` are gone.

- **`sendChannelData` refuses payloads over 165 bytes.** The client-side cap
  was 167 (`MAX_CHANNEL_DATA_LENGTH`, which bounds the inbound
  `RESP_CHANNEL_DATA_RECV` frame), but firmware sends at most 165 bytes
  (`MAX_GROUP_DATA_LENGTH`): v1.18 answers `ERR ILLEGAL_ARG` and v1.17
  `ERR TABLE_FULL`. A 166- or 167-byte payload now throws `max 165` before
  anything is written, instead of rejecting with the radio's `ProtocolError`.

- **`sendRawData` works with 2- and 3-byte path hashes.** Firmware v1.18
  (ver code 14) reads `CMD_SEND_RAW_DATA`'s `path_len` as an encoded path
  length (hash size in bits 7-6, hop count in bits 5-0), but the session
  wrote the path's byte count, so with 2-byte hashes a one-hop path went out
  as two 1-byte hops. On v1.18 and later `pathHex` is now read as hops of the
  radio's `pathHashMode` and must be a whole number of them (at most 64
  bytes). Older firmware, which reads a byte count, still gets one; there the
  two only agree for 1-byte hashes.
- **A binary or anon request is no longer failed when a newer one replaces
  it.** The radio tracks one pending mesh request, and the session failed the
  older request with a "superseded" error as soon as a newer one's `RESP_SENT`
  arrived, on the belief that the radio drops the older reply. It doesn't: it
  pushes that reply as an unmatched `PUSH_BINARY_RESPONSE` carrying the tag
  from the request's `RESP_SENT`. `sendBinaryRequest`, `sendAnonReq` and the
  helpers built on them now keep waiting on their tag for the rest of their
  timeout and resolve with that reply. A login or path discovery, whose reply
  can't be matched by tag, is still failed at once when a newer mesh request
  replaces it. ([#73](https://github.com/andyshinn/meshcore-ts/issues/73))
- **`sendRawData` refuses multi-byte path hashes before v1.18.** Firmware
  v1.17.1 (ver code 13) parses `CMD_SEND_RAW_DATA`'s `path_len` as a byte
  count but sends the path with it read as an encoded path length, so with 2-
  or 3-byte path hashes no `path_len` sends the right path. On firmware that
  reports a path-hash mode (ver code 10+) but is older than v1.18,
  `sendRawData` now throws before writing when `pathHashMode` is not 1.
  1-byte hashes are unaffected.
- **A status request's own reply is reported when it arrives by tag.** The
  firmware matches a status reply to the pending status request by the
  repeater's key alone. When an older request's late reply takes that match,
  or a newer mesh request clears it, the radio hands the request's own reply
  over as an unmatched `PUSH_BINARY_RESPONSE` carrying the tag from its
  `RESP_SENT`, and the session dropped it, so the newest snapshot was lost.
  `sendStatusReq` now also waits on that tag (for
  `Models.ADMIN_REPLY_TIMEOUT_MS`, 20 s) and emits the reply as
  `repeaterStatus`. Only the newest status request to a contact waits this
  way, so an older request's reply is never reported after a newer one's. A
  late reply to an older request can still be reported as a newer request's,
  as before (nothing in that push says which request it answers); the newer
  request's own snapshot now follows it. `Protocol.decodeStatusFields`, which
  decodes a bare status blob, is now exported.

- **A late admin `RESP_SENT` no longer goes to the next admin send.** Logins,
  status requests, traces and binary / anon requests are paired with the
  radio's `RESP_SENT` / `RESP_ERR` in write order. A send that waited longer
  than `Models.ADMIN_SENT_TIMEOUT_MS` (5 s) for it used to drop out of that
  queue, so its late `RESP_SENT` was credited to the next admin send. A
  `sendBinaryRequest` that got it waited on the wrong tag, dropped its own
  response and timed out after 20 s. The timed-out send now keeps its place
  for another 5 s and its late reply is dropped there, as #52 does for
  `RESP_OK` / `RESP_ERR`. If the reply was lost rather than late, the next
  admin send in that window can time out in its place; that send leaves no
  placeholder, so sends after it get their own replies.
- **A lost `RESP_SENT` no longer stalls DM sends.** DM and CLI sends are
  paired with `RESP_SENT` / `RESP_ERR` in write order too, but a DM send that
  never got one stayed at the head of its queue for the rest of the
  connection, so every later DM and admin send was handed the reply of the
  send before it. That happened when the radio's reply was lost, and also
  when a timed-out admin send's placeholder took a DM send's reply. A DM send
  now gets the admin sends' scheme: after 5 s without an answer it keeps its
  place for another 5 s to drop the late reply, then goes. When a placeholder
  drops a reply, the send behind it in write order, DM or admin, is the one
  that leaves no placeholder of its own if it times out (before, only the
  next admin send was). The message's state is unchanged by this; a
  `sendDmTextWithRetry` attempt still retries after its own wait.
  ([#76](https://github.com/andyshinn/meshcore-ts/issues/76))

- **`repeaterRequestAvgMinMax` no longer reports padding as series.** The
  firmware hands the reply over zero-padded to the 16-byte cipher block, and
  `parseAvgMinMax` decoded that tail as extra channel-0 "Digital input"
  entries; a sensor with no series answered one or two of them. The parser now
  stops at an all-zero tail, as the telemetry parser already did.
- **A command answered `RESP_OK` / `RESP_ERR` no longer reports a timeout or a
  dropped link as a radio error.** Commands such as `setDeviceTime`,
  `setTuningParams`, `setDevicePin`, `shareContact`, `importContact`,
  `setFloodScopeKey`, `signData` and the raw-data sends used to reject with an
  `Errors.ProtocolError` with no `errorCode` when the radio did not answer or
  the link dropped, which looked the same as a `RESP_ERR` without an error
  byte (the handshake logged a timed-out clock set as "radio returned an
  error"). They now reject `Errors.ProtocolTimeoutError` on a timeout and a
  plain `Error` naming the reason (`transport disconnected`, `session
  stopped`) when the link goes first, as typed requests already did.
  `ProtocolError` now always means the radio refused the command. Code that
  caught `ProtocolError` to handle every failure should catch these too.

- **The connect handshake reads the radio's auto-add config.** Until the app
  called `requestAutoAddConfig()`, the session assumed every contact type
  auto-adds with overwrite-oldest on, while firmware defaults to none
  (`autoadd_config = 0`). On a radio set to manual add, every advert from a
  type the radio refused made the session walk the whole contact table, and
  `getAutoAddConfig()` reported `overwriteOldest: true`. The handshake now
  sends `CMD_GET_AUTOADD_CONFIG` right after `APP_START`, so `autoAddConfig`
  is emitted and state follows the radio from the start of each connection.
  Firmware before v1.12.0 has no such command and answers `RESP_ERR
  UNSUPPORTED_CMD`; the handshake carries on. That firmware has no per-type
  flags and no overwrite-oldest (with manual add on it stores no advert), so
  the session now mirrors the refusal as every flag off instead of keeping
  the library defaults.

- **A link drop cancels the connect handshake.** The handshake used to keep
  running after a disconnect: on a dead link it went on reporting
  `syncProgress` up to `done 40/40`, and on a reconnect within about 2 s the
  old and new handshakes both ran on the new link (two channel enumerations,
  two battery / clock / drain rounds, progress jumping between the two). A
  handshake now stops at its next step once its connection is torn down, so
  the teardown's reset to `idle` is the last progress it reports and a
  reconnect runs exactly one handshake.

- **A late `RESP_OK` / `RESP_ERR` no longer answers the next command.** These
  replies carry no request id, so the session matches them to commands in
  write order. A command that timed out used to drop out of that queue, and
  its reply, if it came late, settled the next command instead: a late
  `RESP_OK` to a timed-out `sendChannelText` reported the next send as sent,
  and a late `RESP_ERR` could fail an unrelated getter. A timed-out command now
  keeps its place for 5 s, and its late reply (or, for a typed request, its
  late typed reply) is dropped there. If the reply was lost instead, the next
  command sent in that window can time out in its place; that command leaves
  no placeholder, so commands after it get their own replies.
  ([#52](https://github.com/andyshinn/meshcore-ts/issues/52))

- **`setRadioParams` sends the frequency in kHz.** `CMD_SET_RADIO_PARAMS`
  wrote `frequencyHz` straight into the frame, but the firmware reads that
  field in kHz (300000–2500000, the same unit `SELF_INFO` reports) and refused
  every call with `ERR_CODE_ILLEGAL_ARG`, whatever field changed. The encoder
  now writes `Math.round(frequencyHz / 1000)`; bandwidth stays in Hz. The
  `frequencyHz` option is unchanged. ([#60](https://github.com/andyshinn/meshcore-ts/issues/60))
- **The echo and command example bots advertise when the radio's clock is
  ahead.** Their connect handler awaited `syncDeviceTime()` before
  `sendSelfAdvert(true)`, and firmware answers `SET_DEVICE_TIME` with
  `ERR_CODE_ILLEGAL_ARG` when the new time is earlier than its own. On a radio
  ahead of the host (an RTC board, or one another client set forward) the
  handler threw with an unhandled rejection and the bot never advertised. Both
  now call a shared `syncClockAndAdvert` helper that logs the refused sync and
  still sends the advert. ([#53](https://github.com/andyshinn/meshcore-ts/issues/53))
- **A throwing listener no longer crashes the process from the contacts
  bulk-sync watchdog.** When a contact sync stalls, the idle watchdog flushes
  the coalesced `contacts` / `discovered` snapshots from a timer, so a listener
  that threw became an uncaught exception, which ends the process under Node's
  defaults, with a stack trace pointing only at the timer. The watchdog now
  logs the failure (`contacts bulk flush failed: …`) instead. A listener that
  throws on `contacts` also no longer stops the `discovered` snapshot from
  being flushed. ([#8](https://github.com/andyshinn/meshcore-ts/issues/8))
- **DMs from a new sender follow the sender's contact once it is known.** A
  DM from a sender not yet in the contact list is filed under a placeholder
  contact, `c:<6-byte-prefix>`. When the real contact later arrived (contact
  sync or advert), the placeholder was removed but its messages stayed behind,
  so `getMessagesForKey('c:<fullPubKey>')` missed them unless the sender
  happened to retry. Reconciling the contact now moves those messages to the
  real contact's key, widens a prefix-only `fromPublicKeyHex` to the full key,
  emits `messageUpserted` for each moved row and `messages` for both keys. The move is done by the new
  `SessionState.rekeyMessages(fromKey, toKey, publicKeyHex)`. ([#50](https://github.com/andyshinn/meshcore-ts/issues/50))

- **Repeat mode is read back from the radio.** Firmware 9+ reports client
  repeat in `RESP_DEVICE_INFO` (byte 80), but the session never copied it into
  `RadioSettings.repeatMode`, so a fresh session said repeat was off on a radio
  that repeats, and an app that saved radio params from that state turned it
  off. `DEVICE_INFO` now sets `repeatMode` (and emits `radioSettings` when it
  changes), the same way it already set `pathHashMode`.

- **A refused TX power no longer leaves stale radio settings.** The firmware
  saves and applies the modulation (frequency, bandwidth, SF, CR, repeat) as
  soon as it acks `CMD_SET_RADIO_PARAMS`, before the TX power frame is sent.
  When the TX power was then refused, `setRadioParams` returned `false` and
  kept the old modulation in `RadioSettings` while the radio ran the new one.
  It still returns `false`, but `RadioSettings` now takes the acked modulation
  (keeping the old TX power) and `radioSettings` is emitted.

- **`setAdvertName` stores the name the radio keeps.** The firmware keeps at
  most 31 bytes of the advert name. The session stored the full string in
  `DeviceIdentity.name` and `Owner.name` until the next handshake. It now
  stores the cut name. The cut also moves back to a character boundary: a
  multi-byte character that would straddle byte 31 is dropped whole, where
  before its leading bytes were sent and the radio reported the name with a
  trailing `U+FFFD`.

- **`setDevicePin` updates `DeviceInfo.blePin`.** The firmware stores the PIN
  and acks, but the session kept the old `blePin` until the next
  `DEVICE_QUERY`. On success it now sets `blePin` and emits `deviceInfo`.

- **`DeviceCapabilities.identityKeyIO` is set on firmware that has the
  commands.** It was gated on firmware version code 25, which no firmware
  reports (1.17.1 is 13, 1.18.0 is 14), so it was always `false`.
  `CMD_EXPORT_PRIVATE_KEY` / `CMD_IMPORT_PRIVATE_KEY` are in every build from
  version code 2 (companion v1.0.0), so the flag is now `true` from 2. It means
  the firmware version knows the commands: a build can still compile either
  out, and then `exportPrivateKey` / `importPrivateKey` reject with
  `FeatureDisabledError`, as before.

### For consumers

- **Catch more than `ProtocolError`.** Commands answered `RESP_OK` /
  `RESP_ERR` (`setDeviceTime`, `setTuningParams`, `setDevicePin`,
  `shareContact`, `importContact`, `setFloodScopeKey`, `signData`, the raw-data
  sends) now reject `Errors.ProtocolTimeoutError` on a timeout and a plain
  `Error` when the link drops. `ProtocolError` means the radio refused.
- **`OnAirPayload`'s `path` variant changed shape.** It is now
  `{ kind: 'path'; destHash; srcHash; macHex; cipherLen }`. Code that read
  `pathLen`, `hashSize`, `pathHashesHex`, `extraType` or `extraHex` from it
  was reading garbage and should drop those reads.
- **`sendRawData` and `sendChannelData` can throw before writing.**
  `sendChannelData` throws above 165 bytes. `sendRawData` throws on v1.18+
  when `pathHex` is not a whole number of hops of the radio's `pathHashMode`
  (or is over 64 bytes), and on firmware ver codes 10–13 (before v1.18) when
  `pathHashMode` is not 1.
- **Names are cut to 31 bytes on a character boundary.** Contact, channel and
  advert names the radio reports may be up to 3 bytes shorter than before when
  the cut falls inside a multi-byte character. `setAdvertName` now also stores
  the cut name in `DeviceIdentity.name` / `Owner.name` (and emits it), where
  it used to keep the full string until the next handshake.
- **Radios before companion v1.14.0 now use 1-byte path hashes.** A
  `DEVICE_INFO` without `path_hash_mode` sets `RadioSettings.pathHashMode` to
  `1` (was the library's `2`), so `setContactPath` / `sendRawData` read
  `pathHex` as 1-byte hops on those radios.
- **More events.** The handshake now sends `CMD_GET_AUTOADD_CONFIG`, so
  `autoAddConfig` is emitted on connect when the radio reports its config (a
  radio before v1.12.0 has no such command: it emits once, if any flag was
  still on, and a timeout emits nothing). `getAutoAddConfig()` now reflects
  the radio (firmware default: nothing auto-adds) instead of the library
  defaults. `radioSettings` can be emitted when `DEVICE_INFO` changes
  `repeatMode` or `pathHashMode`. `setRadioParams` can emit `radioSettings`
  and still return `false` (modulation applied, TX power refused).
  `setDevicePin` emits `deviceInfo` on success.
- **`Transports.Tcp` state after a failure.** A closed socket always leaves the
  transport `idle`, and `close()` while dialing rejects the pending
  `connect()` at once. To reconnect, call `connect()` again on the same
  transport.
- **Requests replaced by a newer one may now resolve.** `sendBinaryRequest`,
  `sendAnonReq` and the helpers built on them no longer reject with
  "superseded" when a newer mesh request is sent; they wait out their own
  timeout and resolve if the reply arrives. `repeaterStatus` can fire twice
  for two overlapping status requests.
- **Channel messages now carry `meta.hops` / `meta.direct`.** Code that took
  those fields to mean "this is a DM" should check the message's `key` instead.
- **Placeholder-sender DMs move to the real contact.** Once a sender filed
  under `c:<6-byte-prefix>` becomes a known contact, its messages are re-keyed
  to `c:<fullPubKey>`, with a `messageUpserted` per moved row and `messages`
  for both keys. Views keyed on the placeholder will see it empty out.
- **`DeviceCapabilities.identityKeyIO` is now `true` on real firmware.** UI
  gated on it (private-key export / import) will start showing; keep handling
  `FeatureDisabledError` for builds that compile the commands out.
- **`sendDmTextWithRetry` can resolve later after a flood.** When the flood
  teaches a route it waits for the contact refresh (up to about 5.5 s) so
  `pathLearned` is emitted before it resolves.

## 0.10.1

_Two send-path fixes: oversize direct messages fail straight away, and a
repeater CLI reply that arrives after its command gave up no longer answers
the next command._

### Fixed

- **A late repeater CLI reply no longer answers the next command.** Firmware
  CLI replies carry no request tag, so a reply that arrived after its command
  timed out, was aborted or was superseded resolved whatever command was
  pending next (`ver` times out, `get name` is sent, and `get name` resolves
  with the version string). Now, when a reply-expecting command ends without
  its reply, the library records that the sender still owes one, for
  `Models.CLI_STALE_REPLY_WINDOW_MS` (60 s). While it does, a reply from that
  sender is taken to be the late one when nothing is pending or when it
  arrives sooner after the pending command than the firmware's own reply
  delay allows. `Models.CLI_STALE_REPLY_GUARD_MS` sets that guard per contact
  kind (repeater 500 ms, room 200 ms, sensor 900 ms). The late reply goes to
  `cliUnmatched` with the new `stale: true` flag, and the pending command
  keeps waiting for its own answer. A late reply that arrives after the guard
  still can't be told apart from a real one; the new per-call
  `staleReplyGuardMs` option on `repeaterSendCli` widens the guard for a
  retry on a slow path (`0` turns it off). Commands that don't follow an
  unanswered one behave as before. ([#55](https://github.com/andyshinn/meshcore-ts/issues/55))

- **Oversize direct messages are refused up front.** `sendDmText` and
  `sendDmTextWithRetry` now measure the text's UTF-8 byte length against the
  firmware's 160-byte DM cap and resolve `ok: false` (`direct message text is
  300 bytes, max 160`) before writing anything, matching `sendChannelText`.
  Before, an oversize DM reported ok, never went on air, and sat in `sending`
  until the ACK wait gave up. The cap is exported as
  `Features.MAX_DM_TEXT_BYTES`; from attempt 4 on it is 158, since the
  firmware appends the attempt number after the text. ([#56](https://github.com/andyshinn/meshcore-ts/issues/56))

## 0.10.0

_Messaging correctness: channel sends report what the radio actually did,
channels added mid-session can be sent to right away, DM retries collapse into
one message, inbound DMs carry their hop count, late copies of channel messages
add their routes, and the handshake sets the radio clock. Several of these
change behaviour; see **Changed**._

### Added

- **`session.watchRadioSettings({ intervalMs? })`** polls
  `CMD_GET_CUSTOM_VARS` for settings changed on the radio itself (the firmware
  never pushes them, e.g. the GPS button on a companion's screen). It is off
  unless you subscribe and returns an idempotent stop function. All
  subscribers share one timer at the shortest requested interval (default
  60 s, minimum 10 s). `customVars` is emitted on every reply, `gpsConfig`
  only when it changed. Ticks are skipped while the handshake or another
  device sync is running, and the timer stops on disconnect and resumes on
  reconnect while subscribers remain. ([#34](https://github.com/andyshinn/meshcore-ts/issues/34))

- **`Features.MAX_CHANNEL_TEXT_BYTES` and `Features.channelTextBudget(name)`.**
  The firmware caps channel text at 160 bytes including the `"<node name>: "`
  prefix it adds, and silently truncates the rest. `channelTextBudget` returns
  the UTF-8 byte budget left for a given node name (an empty name still costs
  the 2-byte `": "`; an unknown name gets the full 160), so a UI can show a
  byte counter. `Features` now exports these runtime values as well as types.

- **`SessionState.getMessage(id)`** returns one stored message by id.

- **Inbound DMs carry their hop count.** `RESP_CONTACT_MSG_RECV_V3` reports
  `path_len`, which the library decoded and then dropped. A DM that arrived by
  flood now sets `meta.hops` to the number of relaying repeaters (`0` = heard
  straight from the sender). A direct-routed arrival (firmware `path_len`
  `0xFF`) sets the new `meta.direct: true` and leaves `hops` off, because the
  path is consumed in transit and the hop count can't be recovered. `0xFF` does
  not mean zero hops. When a sender retry merges into an existing DM row,
  `hops`/`direct` keep describing the first reception (the retry's are
  ignored, so a row never has both), `paths` collects every copy's routes, and
  `snr` is the newest copy's. ([#39](https://github.com/andyshinn/meshcore-ts/issues/39))

- **Flood DMs get best-effort `meta.paths`.** TXT_MSG packets heard on
  `PUSH_CODE_LOG_RX_DATA` (0x88) are buffered for 15 s by the clear
  `dest_hash`/`src_hash` bytes, hop count and hash size. The DM that follows
  takes the oldest matching packet's receptions as its route(s), mirroring the
  firmware's FIFO message queue. Because the library can't decrypt a DM to
  confirm the match, these paths are a correlation, not an exact record: a
  neighbour that shares a first key byte with the sender or with you can
  occasionally lend a DM the wrong route. `meta.snr` stays the firmware's
  value for the decoded copy; only a pre-V3 frame, which has no SNR, takes it
  from the correlated reception. The buffer is exported as `DmObservations`,
  next to `MeshObservations`.

### Changed

- **The connect handshake now syncs the radio clock.** After the contact and
  channel sync it reads the radio's RTC with `GET_DEVICE_TIME` and, if it is
  behind the host, pushes the host time with `SET_DEVICE_TIME`. Most boards
  have no RTC battery and boot with a stale clock, so their adverts were
  signed with old timestamps that peers discarded as replays. If
  `GET_DEVICE_TIME` gets no answer or a `RESP_ERR`, the host time is pushed
  anyway: firmware won't move its clock backwards, and the `RESP_ERR` it may
  send back is ignored. Because that also means a wrong push can't be undone,
  the push is skipped (with a warning) when the host clock reads before
  2026-01-01 UTC, or is more than a day ahead of a radio clock that already
  reads a real time. The step adds two round trips to the handshake; each
  command waits up to 5 s, so a radio that answers neither adds up to 10 s.
  Pass `syncTimeOnConnect: false` to `MeshCoreSession` to manage the clock
  yourself. ([#42](https://github.com/andyshinn/meshcore-ts/issues/42))

- **`sendChannelText` waits for the radio's answer.** It used to resolve
  `ok: true` as soon as the frame was written. It now resolves after the
  radio's `RESP_OK` (packet queued for TX), and resolves `ok: false` on a
  `RESP_ERR` (with `errorCode`), on no answer within 5 s (`timedOut: true`),
  or when the link drops before an answer. Text over the byte budget (see
  `channelTextBudget` above) is refused before anything is written instead of
  being truncated by the firmware. The result type is
  `Features.SendChannelTextResult`; it only gains fields. Two limits remain:
  the protocol's replies carry no request id, so a reply that arrives after
  the timeout can be credited to the next command waiting on one
  ([#52](https://github.com/andyshinn/meshcore-ts/issues/52)); and a
  timed-out send may still have gone on air (it has `timestampUnix` but no
  `channelHash`), so retrying it can post twice.
  ([#37](https://github.com/andyshinn/meshcore-ts/issues/37))

- **Channels added mid-session are sendable straight away.**
  `markChannelPresent` now also writes the channel to `session.state` (merged
  over any saved entry, so an omitted `secretHex` is kept) and emits
  `channels`. `sendChannelText` looks the slot up in the live slot map first,
  so a channel written to the radio this session no longer fails with
  "unknown channel". When a channel takes a slot, any other saved channel
  claiming that slot loses its `idx`, and `markChannelAbsent` clears the
  deleted channel's `idx`, so two saved channels never share a slot across a
  restart. A send whose saved slot now holds a different channel is refused
  (`slot N for <key> is now held by <key>`) instead of posting on the wrong
  channel. ([#36](https://github.com/andyshinn/meshcore-ts/issues/36))

- **`pickFreeSlot` uses the radio's channel count.** It scanned a hard-coded
  16 slots, so a radio with 40 slots and 16 in use was told it was full. It
  now scans `DEVICE_INFO`'s `max_group_channels` (16 before `DEVICE_INFO`
  arrives or when it reports 0), capped at the 40 slots the session
  enumerates. A radio reporting fewer than 16 slots now gets `null` once those
  are full. ([#41](https://github.com/andyshinn/meshcore-ts/issues/41))

- **DM retries merge into one message.** When an ACK is lost the sender
  retries with the same timestamp and text, and each retry used to be stored
  as a new message. Inbound DMs now get a deterministic id,
  `dm-<senderPrefix>-<senderTs>-<txtType>-[<authorPrefix>-]<bodyHash>`
  (replacing `radio-<time>-<random>`), and a retry merges into the first
  message: `meta.timesHeard` goes up and `messageUpserted` fires again with the
  same id. A retry that arrives after its placeholder sender (`c:<prefix>`)
  was reconciled moves the message to the real contact. Identical text from
  the same sender within the same second now collapses to one message, since
  the frame carries nothing else to tell them apart.
  ([#38](https://github.com/andyshinn/meshcore-ts/issues/38))

- **Late RX-log copies merge into delivered channel messages.** A longer route
  heard on `PUSH_CODE_LOG_RX_DATA` after the message was synced used to be
  dropped. Inbound channel messages are now remembered for 60 s, and a late
  copy (matched by payload fingerprint, or by decrypting it and comparing
  timestamp and text) adds its path, raises `timesHeard`, and re-emits
  `messageUpserted` and `messages`. At delivery, the observation group is
  chosen by decrypting each candidate and matching the message, which also
  fixes two messages on one channel with the same hop count swapping routes.
  ([#40](https://github.com/andyshinn/meshcore-ts/issues/40))

- **`messageUpserted` can fire several times for one message id**: DM retries,
  room-server re-pushes and late channel-message routes all re-emit the merged
  row. Consumers that notify on it should de-duplicate by id.

- **`meta.timesHeard` starts at the path count.** A new message delivered with
  several paths now starts at that count instead of 1, and the field also
  counts DM retries.

## 0.9.0

_Telemetry: the radio's own sensors, per-contact telemetry permissions, the
telemetry policy read back from the radio, and the sensor settings behind
custom vars. Getting binary requests to report RESP_SENT and accept an abort
meant fixing how the library pairs the radio's id-less replies with the
commands that caused them, and that fix reaches well beyond telemetry._

### Added

- **`session.requestSelfTelemetry({ timeoutMs? })`** reads the connected
  radio's own battery, MCU temperature and attached sensors, and resolves the
  raw CayenneLPP bytes exactly as the radio sent them. Decode them with
  `Protocol.parseTelemetryLpp`. The request never goes on the air and does not
  emit `repeaterTelemetry`. Firmware without self telemetry answers
  `ERR_CODE_UNSUPPORTED_CMD`; the call then rejects with an
  `Errors.ProtocolError` whose message says "unsupported". The default timeout
  is `Models.SELF_TELEMETRY_TIMEOUT_MS` (5 s).

- **`sendBinaryRequest` takes `onSent` and `signal`.** `onSent({ flood,
  estTimeoutMs })` fires once, when the radio reports the request on the air,
  so a UI can show "flooded, reply expected within N s". `signal` aborts the
  wait: the promise rejects with `signal.reason` (an `AbortError` for a plain
  `abort()`), and the reply tag is released, so a late reply is dropped. The
  options type is `Features.BinaryRequestOptions`, and the `onSent` payload is
  `Features.RequestSentInfo`.

- **Per-contact telemetry permissions.** `Contact.telemetryPerms` and
  `DiscoveredContact.telemetryPerms` (`{ base, loc, env }`) are decoded from
  bits 1–3 of the firmware contact flags. `session.setContactTelemetryPerms
  (contactKey, perms)` writes them and resolves `true` on the radio's
  `RESP_OK`. The radio consults these bits only for a group whose
  `TelemetryPolicy` mode is 1. Helpers: `Models.telemetryPermsFromFlags`,
  `Models.flagsWithTelemetryPerms`.

- **Custom vars as a generic map.** `session.requestCustomVars()` now resolves
  `Record<string, string>` (`{}` when the radio exposes no settings, e.g. no
  GPS hardware), and the new `customVars` event fires on every reply,
  including `{}`, so "nothing to configure" can be told apart from "no reply".
  `session.setCustomVar(key, value)` writes one setting. `gpsConfig` still
  fires as before.

- **`Protocol.buildTelemetryReqData(mask?)`** builds a
  `REQ_TYPE_GET_TELEMETRY_DATA` body with the inverse permission mask, ready
  for `sendBinaryRequest`. Its doc comment spells out how repeaters, sensors
  and companions each apply the mask. In particular, a companion contact sends
  no reply at all to a request with `base: false`.

### Fixed

- **`telemetryPolicy` now reflects the radio.** `RESP_SELF_INFO` bytes 44 and
  46 (multi-acks and the three telemetry modes) are folded into the policy,
  and `telemetryPolicy` is emitted on every SELF_INFO. Until now the library's
  `{1,1,1,1}` default survived until the first `setOtherParams`.

- **Rewriting a contact no longer clobbers it.** `CMD_ADD_UPDATE_CONTACT`
  replaces the whole record. `setContactPath` sent flags `0`, wiping the
  favourite and the telemetry permissions. The anon-request zero-hop shim kept
  only the favourite bit, and stamped the host clock into
  `last_advert_timestamp`. That last one is the worst: after the shim, the
  radio dropped the node's next adverts as replays whenever the node's clock
  was behind ours, which is common for repeaters. `setContactFavourite` and
  `setContactTelemetryPerms` turned flood contacts into zero-hop ones, and
  `addContactToRadio` wrote the advert time into `lastmod` and the host time
  into `last_advert_timestamp`. Every rewrite now carries each field from the
  radio's last report: flags, name, last advert time, position, and the path
  (flood stays `0xFF`). `lastmod` is left for the radio to stamp from its own
  clock.

- **Each command's reply goes to that command.** `RESP_SENT` and `RESP_ERR`
  carry no correlation id. The library used to give the admin queue first claim
  on every `RESP_SENT`, and every `RESP_ERR` to the oldest settings write.
  Several writes held no reply slot at all, so their `RESP_OK`/`RESP_ERR`
  settled whatever was waiting: channel sends, self adverts, path resets,
  contact removal, path-hash mode, logout, the handshake's channel probes past
  the firmware's channel count, and a `GET_CONTACTS` refused with `BAD_STATE`
  while an enumeration was already running. The firmware answers commands in arrival
  order, so every waiter now takes a write-order stamp, and each reply goes to
  the oldest command still waiting for one. Some fixes that follow:
  - A DM sent just before a binary request keeps its own `RESP_SENT`.
  - A `RESP_ERR` to a binary request rejects it with `ProtocolError`
    (`NOT_FOUND`: the contact isn't on the radio; `TABLE_FULL`: the send
    failed) instead of a 5 s timeout.
  - A refused login fails at once, not after 20 s.
  - A typed request (`getDeviceTime`, `getTuningParams`,
    `repeaterGetLocalStats`, …) answered with `RESP_ERR` rejects with
    `ProtocolError` instead of timing out.
  - A refused auto-resync is retried instead of failing an in-flight DM.

- **An older mesh request fails as soon as a newer one replaces it.** The
  radio tracks one outstanding login / binary / anon / status /
  path-discovery request and silently drops the reply to any earlier one. The
  earlier request now rejects with a "superseded" error when the newer one's
  `RESP_SENT` arrives, instead of waiting out its full timeout.

- **A flood-only repeater no longer keeps a zero-hop path after a failed anon
  request**, and a zero-hop neighbour is no longer reset to flood by one.

- **`importPrivateKey` re-reads SELF_INFO**, so the owner (and anything keyed
  on its prefix) follows the new identity. On a build without
  `ENABLE_PRIVATE_KEY_IMPORT` it now rejects `Errors.FeatureDisabledError` at
  once. Before, it waited for a reply that never came, and the next unrelated
  `RESP_OK` could be taken as success.

- **`parseTelemetryLpp`** reads voltage as signed, as the CayenneLPP library
  the firmware uses encodes it. It stops at trailing zero padding (mesh replies
  are AES-block padded) and keeps the bytes of a truncated record in an
  `Unknown` field instead of dropping them.

### Changed

- **`setContactFavourite`, `setContactPath`, `resetContactPath`,
  `removeContactFromRadio` and `setPathHashMode` wait for the radio's
  `RESP_OK`.** They reject when it doesn't come: `Errors.ProtocolError` on a
  refusal, `Errors.ProtocolTimeoutError` on silence. They update local state
  only after the radio confirms. `removeContactFromRadio` treats `NOT_FOUND` as
  done.

- **`requestCustomVars` returns the map and rejects** when no radio is
  attached, on firmware without the command, and on a timeout. It used to
  resolve `void` whatever happened.

- **`setGpsConfig` resolves `true` once the `gps` toggle is applied, even
  when the radio refuses `gps_interval`.** Only EnvironmentSensorManager
  builds accept the interval; the T1000-E and other dedicated trackers refuse
  it after the toggle has already taken effect. The interval clamp is now
  `[60, 86400]` (the firmware stores `[0, 86400]`).

- **`setCustomVar('gps', v)` sends `'0'` or `'1'`.** The firmware starts the
  GPS for any value but `'0'`, but persists it as on only for `'1'`.

### For consumers

- **CoreSense:** every name and shape in the 0.9.0 telemetry contract is as
  specified, so `sessionAdapter.ts` needs no change. Two details differ from
  the letter of the spec. An abort rejects with `signal.reason`, which is an
  `AbortError` unless you pass your own reason. `Contact.telemetryPerms` is
  optional, because placeholder contacts synthesized from an unknown DM sender
  have no flags. Once you see `telemetryPolicy` after connect, the
  `getSelfInfo()` workaround can go.

- **Wrap the five contact/path setters listed under Changed in `try`/`catch`**
  if you call them fire-and-forget; they can now reject.

## 0.8.1

_Two things 0.8.0 made reachable — an empty path that could not say why it was
empty, and an auto-add gate that was never really consulted — plus the
`transportState` event finally leaving the session, the two regressions that
emitting it introduced on the way, and a stale serial frame that no longer
survives a reconnect._

### Fixed

- **A decoded path could not say whether "zero hops" meant "heard direct" or
  "no path at all".** 0.8.0 taught both `path_len` helpers that `0xFF` is the
  flood / no-path sentinel rather than a compound length, which is what stopped
  a flood reply from being rejected as a short frame. But it left `path_len`
  `0x00` and `path_len` `0xFF` decoding to the identical
  `{ hops: 0, pathHex: '' }`, and `getAdvertPath` / `sendPathDiscoveryReq`
  hand the caller nothing else — unlike a contact row, which keeps its raw
  `outPathLen` byte alongside the decoded path, so its consumer can still tell
  the two apart.

  Downstream, that empty path reads as a fact: an app building an inbound-hops
  column from `getAdvertPath` persisted "heard direct — 0 hops" for nodes it
  held no path information about whatsoever, and the value is stored and sorted
  on, so the wrong reading outlives the query that produced it.

  `AdvertPath` now carries `flood?: true`, and `DiscoveredPath` carries
  `outFlood?: true` / `inFlood?: true` — each leg has its own `path_len` byte,
  so either can be the sentinel independently of the other. The flags are
  optional and only ever `true`: every existing field keeps its type and
  existing consumers keep compiling. Widening `hops` to `number | undefined`
  would have said the same thing more honestly and broken every consumer doing
  arithmetic on it; it was deliberately not taken.

- **The post-advert re-sync ignored the auto-add flags it was supposed to
  check.** `shouldAutoAdd` gated on `AutoAddConfig.mode`, which nothing in this
  library ever assigns — so for any consumer that does not seed the mirror
  itself, `mode` sits at its `'all'` default forever and the function
  short-circuited to `true` for every advert type, never reading the per-kind
  `chat` / `repeater` / `room` / `sensor` flags.

  That was inert while `encodeSetOtherParams` hardcoded
  `manual_add_contacts = 0`: the radio was forced to auto-add everything, so
  essentially every advert arrived as an on-radio `PUSH_ADVERT` (0x80) and
  never reached the gate. 0.8.0 let consumers set bit 0 — and then every
  *refused* advert (`PUSH_NEW_ADVERT`, 0x8a, not on radio) reaches it, each one
  scheduling a full `CMD_GET_CONTACTS` walk behind the 1.5s debounce. On a busy
  mesh that is near-continuous contact enumeration for contacts the radio has
  already declined to store.

  The master switch is now bit 0 of `manualAddContacts`, a genuinely
  radio-mirrored field (`RESP_SELF_INFO` byte 47) rather than app-side state:
  clear means the radio auto-adds everything and its per-kind flags are inert
  (`MyMesh::shouldAutoAddContactType` returns `true` before it ever reads
  `_prefs.autoadd_config`), set means those flags decide.

  `mode` is no longer consulted at all — not in either direction, not as a
  fallback. Only radio-mirrored state can answer a question about what the
  radio would do, and `mode` is not that: the library never assigns it, so it
  reflects whatever the consumer last seeded, which can be arbitrarily stale
  against a byte the radio may have changed since (or that another client
  changed). Honouring it "only where it narrows" was tried and rejected: a
  stored `'selected'` against a radio reporting bit 0 clear would then
  *suppress* a re-sync the radio's own behaviour justifies, and a suppressed
  legitimate walk is a worse failure than an occasional redundant one.

  Two refusals deliberately survive the gate, documented at the
  `scheduleContactsResync` call site rather than guessed at in code, because
  `PUSH_NEW_ADVERT` is emitted by all three of `BaseChatMesh::onAdvertRecv`'s
  early returns and only the first is answerable from the auto-add flags: the
  advert exceeded `getAutoAddMaxHops()`, or `allocateContactSlot()` returned
  `NULL` because the contact store is *full*. Each still schedules a walk that
  cannot produce the contact. The hop case is declined rather than infeasible —
  gating it would mean guessing the firmware's exact comparison — and the
  store-full case the firmware reports separately as `PUSH_CONTACTS_FULL`
  (0x90), which this library already surfaces as the `contactsFull` event.

- **`transportState` was declared, documented, and never emitted.** The event is
  in `MeshCoreEventMap`, exposed as `EventName.TRANSPORT_STATE` and described in
  the README and the events guide, but nothing in the session ever emitted it:
  `onTransportState` drove handshake, liveness and teardown internally and threw
  the state away. Consumers could not route around it either — `Transport.onStateChange`
  is a single-slot setter in every implementation and the session claims that
  slot in `start()`, so 11 of the 17 files in `examples/` gated their whole body
  on an event that never arrived.

  It is now emitted at the *end* of `onTransportState`, after the
  connect/disconnect branch, so a handler never observes half-torn-down session
  state. `start()` routes the already-connected case through the same function
  instead of setting `connected` and kicking the handshake inline, which is what
  used to skip the broadcast — along with the presence clear and the liveness
  poll that branch also owns, so a session started on a live link never polled
  it. That drive is deferred to a microtask, both so a consumer subscribing
  after `start()` in the same tick still hears it and so a transport that
  announces its own open port (as `SerialTransport` does) gets there first and
  leaves it a no-op. Exactly one `'connected'` either way, with no
  de-duplication of the event bus, so genuinely repeated states from a transport
  still reach consumers.

  **That deferral had two consequences of its own, fixed before release in the
  next two entries.** The defer itself is right — it is what makes the event
  reachable at all, and it stands. What it exposed is that `connected` was
  carrying two meanings at once: as well as marking the connect edge it was the
  gate on eleven of the session's commands, so deferring it deferred those too;
  and clearing it in `stop()` (which the same change introduced, correctly, so
  that `stop()` then `start()` is not a silent no-op) left the disconnect
  teardown with no edge to match. What the entries below change is not the defer
  but the double duty: `connected` no longer answers "can I write to the
  radio".

- **`start()` followed immediately by an awaited command wrote nothing.** The
  first of two regressions from the entry above, both in `session.ts` and both
  on the shipped BLE and serial paths. v0.8.0's `start()` set `connected = true`
  synchronously on an already-connected transport; the deferred drive replaced
  that with a `queueMicrotask`. But eleven public commands gated on that same
  field, so it doubled as a "can I write to the radio" flag, and deferring it
  left all eleven returning early for one microtask after `start()`. `start()`
  is synchronous and non-awaitable, so `session.start()` followed by
  `await session.setAdvertName(name)` is the natural call shape — and it wrote
  nothing and returned `false`.

  BLE is always the already-connected case: `createBleTransport` initialises its
  state to `'connected'` and its `watchState` hook is optional, so a consumer
  that omits it gets no announcement at all and `start()`'s microtask is the
  only thing that ever moves the latch. Measured on a BLE-shaped transport: the
  same tick wrote opcodes `[0x16]` and returned `false`; one microtask later it
  wrote `[0x16, 0x08]` and returned `true`.

  The two meanings are now split apart rather than the defer undone. `connected`
  stays exactly the edge latch it became — its one job is keeping
  `onTransportState`'s connect and disconnect branches to a single run per
  connect — and the eleven commands moved to `isCommandable()`,
  `started && transport.getState() === 'connected'`, which asks the transport
  directly the way v0.8.0's synchronous assignment did. The liveness poll's
  guard deliberately stays on `connected`: that timer is armed by the connect
  branch and cleared by the disconnect branch, so it belongs to the edge, not to
  the command surface.

- **`session.stop()` stopped tearing the connection down.** The second
  regression from the same change. Clearing `connected` in `stop()` is right for
  restart — latching it true made `stop()` then `start()` on a still-connected
  transport a silent no-op — but it also meant a later transport
  `'disconnected'` no longer matched the `wasConnected` edge, so the disconnect
  branch never ran at all. `session.stop()` followed by `port.close()` is the
  shipped teardown order in nine of the examples (the two BLE examples do the
  same with `peripheral.disconnectAsync()`), so this is the common path.
  Measured: `stop()` then an idle state change left `getSyncProgress().phase`
  latched at `'syncing'` forever, and a typed awaiter rode the full 5 s
  `REQUEST_TIMEOUT_MS` instead of rejecting; v0.8.0 gave `idle` and an immediate
  rejection.

  The disconnect branch is now extracted verbatim into
  `tearDownConnection(reason)` and called from `stop()` while the latch is still
  set, before clearing it — a pure extraction, same work in the same order, with
  the provenance comments moved alongside the code. The teardown is what clears
  those awaiters, so nothing is left for a late reply to be matched against, and
  `stop()` is immediately followed by closing the transport in every shipped
  example; leaving them queued only makes callers wait out a timeout for an answer that can no longer arrive. All
  fifteen `transportState` tests still pass unchanged; none of them had encoded
  the buggy behaviour.

- **A half-received serial frame survived a reconnect and swallowed the frames
  behind it.** `SerialDeframer.reset()` existed but had zero callers in `src/` —
  only its own unit test called it. `SerialTransport` observes a `SerialPort`
  the consumer owns, and its `'close'` handler only set the state to `'idle'`,
  so a partial frame sitting in the deframer buffer at close time survived into
  the next open of that same port object.

  That is not self-correcting. `push()` drops a byte only when the HEADER is
  invalid, and a buffered partial frame has a valid header, so it is never
  resynced away: it splices the reconnect's first bytes into itself, fabricating
  one bogus frame and swallowing the real ones behind it. Observed at session
  level — feed a 5-byte partial (`3e 10 00 aa bb`), close, reopen, then deliver
  `RESP_SELF_INFO`: the deframer emitted a single bogus 16-byte frame (the stale
  tail, then the reconnect's real header, then the first 11 bytes of the real
  payload) and zero real frames, leaving `session.state.getOwner()` `null` where
  the same run without the partial yields the real owner key.

  `'close'` now resets the deframer. The `'error'` handler is deliberately left
  alone: a serialport `'error'` does not imply the byte stream ended (a failed
  write leaves the port open and data flowing), so resetting there would discard
  a legitimate in-flight partial frame — and an error that really does end the
  stream emits `'close'` as well, which now resets. This one is **pre-existing
  rather than a 0.8.1 regression**: the new tests fail against v0.8.0's
  `serialTransport.ts` too, which differs from the pre-fix 0.8.1 file only by a
  comment. `TcpTransport` is unaffected and untouched — `connect()` rejects when
  a socket already exists and `close()` never clears it, so the instance is
  single-use and its deframer cannot outlive its socket.

- **`parseCompanionFrame` could not name RESP code `0x1a`.** `frame.ts` kept its
  own hand-written `PUSH_NAMES` / `RESP_NAMES` mirrors of the code tables in
  `codes.ts`, and the copy had drifted: `RESP_ALLOWED_REPEAT_FREQ` (26) was
  missing, so a frame carrying it came back with the
  `codeName: 'frame 0x1a'` fallback. Consumers render that string — a packet
  inspector or a trace log prints it verbatim — so the gap was visible, not
  internal.

  Both tables are now derived from `codes.ts` by inverting it, so a new
  `PUSH_*` / `RESP_*` constant is named automatically and the two cannot drift
  again. `codeName` for `0x1a` changes from `'frame 0x1a'` to
  `'RESP_ALLOWED_REPEAT_FREQ'`; every other code keeps the name it had in
  v0.8.0 (a full 256-code sweep of `parseCompanionFrame` finds that one
  difference and no other). If you have a fixture, a filter or a log assertion
  keyed on the `'frame 0x1a'` fallback, that is the one string to update.

### Added

- **`Protocol.PUSH.LOG_RX_DATA` (`0x88`).** The one push code the `PUSH` table
  was missing, added while `frame.ts` moved off its private `const
  PUSH_LOG_RX_DATA = 0x88` copy onto the shared table. Purely additive — if you
  were hand-rolling the constant to recognise raw on-air frames, you can now
  import it.

### For consumers

- **`AutoAddConfig.mode` no longer influences the post-advert re-sync.** The
  field is unchanged, still public, still defaulting to `'all'`; only its
  effect on that internal gate is gone. If you seed the mirror through
  `session.state.setAutoAddConfig` and were relying on `mode: 'selected'` to
  hold the gate closed before the radio had reported byte 47, set bit 0 of
  `manualAddContacts` instead — that is the value the gate reads, and the one
  the radio will confirm or correct on the next `RESP_SELF_INFO`.

- **`transportState` now actually fires, so a handler you already wrote goes
  live.** Through v0.8.0 the event was declared, typed and documented but
  emitted from nowhere, so any subscription to it was dead code — and upgrading
  activates it with no edit on your side. That makes it the one change here you
  should look at before taking the bump: check that your handler is idempotent
  (nothing de-duplicates the channel, and a transport that reports the same
  state twice means it twice), and that it is not competing with your own
  transport-state plumbing for the same downstream state. The payload is a bare
  `TransportState` and carries no device identity, so a handler that
  re-broadcasts it onto an app-level bus expecting one can blank whatever the
  app had recorded — that is exactly what it did to the first consumer to take
  0.8.1, whose re-broadcast had been inert since it was written.

- **The two session-lifecycle fixes and the serial-deframer fix ask nothing of
  you.** No public type, field, event payload or call signature changed in any
  of the three, and the members the lifecycle fix adds — `started`,
  `isCommandable()`, `tearDownConnection()` — are all private. Upgrading is the
  entire action.

  Worth naming anyway, because one of them restores a call shape.
  `session.start()` followed immediately by an awaited command — say
  `await session.setAdvertName(name)` — writes the frame in 0.8.1 exactly as it
  did in 0.8.0. It stopped writing only on unreleased `main`, in between — the
  `transportState` work that broke it and the fix that restored it both land
  here — so **no published version has that regression**, and there is no
  version to avoid. If you are tracking `main` and added a timer, a
  `queueMicrotask`, or a wait on the `transportState` event to work around it,
  that workaround is no longer needed; it also stays correct, so there is no
  hurry to unpick it.

## 0.8.0

_The contact list finally goes live: a newly auto-added contact no longer waits
for a reconnect._

### Fixed

- **A node the radio had just auto-added never reached the contact list.** The
  firmware announces it with `PUSH_ADVERT` (0x80) — and this library dropped
  exactly that case on the floor, because it looked the pubkey up in its own map
  first and returned when it found nothing. The contact stayed invisible until
  the next full `CMD_GET_CONTACTS` sync, which in practice means a reconnect.
  That was the entirety of "the contact list is not live".

  The two push codes mean the opposite of what their names suggest, and this is
  worth writing down permanently. `BaseChatMesh::onAdvertRecv`
  (`src/helpers/BaseChatMesh.cpp`) declares

  ```cpp
  bool is_new = false; // true = not in contacts[], false = exists in contacts[]
  ```

  and **never assigns it `true` anywhere in the function** — `grep -n is_new
  BaseChatMesh.cpp` returns exactly two hits, the declaration and the final
  call. The only `true` values are three *literals* passed on three *early
  return* paths, and every one of those is a **refusal**: auto-add is off for
  that contact type, the advert exceeded `getAutoAddMaxHops()`, or
  `allocateContactSlot()` returned `NULL`. The success path — including the very
  first time a node is heard and auto-added — falls straight through to

  ```cpp
  onDiscoveredContact(*from, is_new, packet->path_len, packet->path);  // still false
  ```

  and `MyMesh::onDiscoveredContact` (`examples/companion_radio/MyMesh.cpp`) maps
  `false` to `PUSH_CODE_ADVERT` and `true` to `PUSH_CODE_NEW_ADVERT`. So on the
  wire, `0x8a` **`PUSH_NEW_ADVERT`** (148 B) means *"here is a node I refused to
  store"* — it is **not** on the radio — and `0x80` **`PUSH_ADVERT`** (33 B)
  means *"a node that is in my contact store advertised"*, **including
  microseconds after the radio itself auto-added it**. `0x80` is the only frame
  that ever announces a newly auto-added contact. There is no other.

  `PUSH_ADVERT` now always schedules the debounced
  `CMD_GET_CONTACT_BY_KEY` re-fetch, for any pubkey it decodes, rather than only
  for contacts already in the map. The `lastSeenMs` touch still requires an
  existing contact — there is nothing to merge into otherwise. The refresh
  remains fire-and-forget and de-duplicated per pubkey, so a burst of adverts
  still produces a single request; when the radio genuinely does not hold the
  contact the lookup resolves `null` and the cost is one wasted 33-byte request.

- **A contact recovered that way would still not have appeared, because
  `onRadio` was inferred from the ingest source.** `ingestContact` derived
  `onRadio` as `source === 'sync' ? true : alreadyOnRadio`, and only an
  `onRadio` record reaches `upsertOnRadioContact` — the call that actually puts
  the contact into state and fires `contactUpserted` and the `contacts`
  snapshot. For the brand-new contact the fix above exists to rescue,
  `alreadyOnRadio` is `false` by definition, so simply re-ingesting as
  `'advert'` would have changed nothing observable.

  "Is it on the radio" and "did we hear it live" are independent facts, and the
  old code conflated them. A record returned by `CMD_GET_CONTACT_BY_KEY` is on
  the radio by construction — the radio answered for it — so the refresh path
  now asserts `onRadio: true` explicitly, whatever the source. A genuinely
  first-seen contact consequently emits `contactDiscovered`, records a real
  first-heard timestamp in the discovered pool, and lands in the contact list
  within the 50 ms debounce.

- **`lastSeenMs` could jump backwards — sometimes by years — moments after a
  correct value was shown.** `upsertOnRadioContact` set it from
  `record.lastAdvertUnix`, which is `ContactInfo.last_advert_timestamp`: a value
  the firmware copies straight off the advert packet. It is the **advertising
  node's own RTC**, not ours and not the radio's, and mesh nodes routinely run
  with unset or badly-skewed clocks. The `PUSH_ADVERT` handler would stamp an
  honest `Date.now()`, and ~50 ms later the debounced refresh re-ingested the
  same contact and overwrote it with the advertiser's claim.

  `lastSeenMs` is now monotonic. The advertiser's timestamp is first clamped to
  the present — otherwise a node whose clock reads 2031 pins the field to a
  future value that the monotonic guard then makes permanent — and then
  `Math.max`'d against the value already held. `undefined` is still produced
  when nothing is known, so an unknown last-seen never renders as the epoch.

- **Every telemetry or share-position save silently forced the radio into
  auto-add-everything, and made `CMD_SET_AUTO_ADD_CONFIG` a no-op.**
  `encodeSetOtherParams` wrote a hardcoded `0` into byte 1 of
  `CMD_SET_OTHER_PARAMS`, commented `// reserved`. Byte 1 is not reserved. It is
  the first thing `MyMesh::handleCmdFrame` assigns, before every length guard:

  ```cpp
  } else if (cmd_frame[0] == CMD_SET_OTHER_PARAMS) {
      _prefs.manual_add_contacts = cmd_frame[1];
      if (len >= 3) { ...telemetry... }
      savePrefs();
  ```

  and that pref gates auto-add entirely:

  ```cpp
  bool MyMesh::shouldAutoAddContactType(uint8_t contact_type) const {
    if ((_prefs.manual_add_contacts & 1) == 0) {
      return true;                     // auto-add EVERYTHING; autoadd_config ignored
    }
    ... return (_prefs.autoadd_config & type_bit) != 0;
  }
  ```

  Two consequences compounded. Writing bit 0 clear put the radio into
  auto-add-everything, so every advert from an unknown node was auto-added — and
  therefore arrived as a `0x80` frame, precisely the frame this library dropped.
  The two defects were the same bug seen from opposite ends. And because
  `shouldAutoAddContactType` returns `true` before ever consulting
  `_prefs.autoadd_config`, this library's entire `setAutoAddConfig` surface —
  the per-kind chat/repeater/room/sensor flags — was writing a byte the firmware
  then refused to read. Downstream auto-add settings UIs were decorative.

  `manual_add_contacts` is now preserved rather than zeroed. It was already
  decoded from `RESP_SELF_INFO` byte 47 and then dropped on the floor; it is now
  folded into `AutoAddConfig` and written back on every successful
  `setOtherParams`.

- **`repeaterStatus` fields now match the firmware's `RepeaterStats` struct.**
  The repeater memcpy's the struct straight onto the wire
  (`examples/simple_repeater/MyMesh.h`), so the payload is packed, naturally
  aligned, little-endian, with no padding. We were decoding
  `battery u32 / tx_queue u32 / free_queue u32 / last_rssi i16 / …` — the
  widths were wrong from byte 2 onward, and `free_queue` is not a field at all.
  The real head of the struct is `u16 batt_milli_volts`,
  `u16 curr_tx_queue_len`, `i16 noise_floor`, `i16 last_rssi`, then the u32
  counters.

  Battery appeared to work only because an idle repeater's TX queue is zero:
  reading `[0..3]` as a u32 picked up `batt_mv | (tx_queue << 16)`, which equals
  `batt_mv` exactly when the queue is empty. On a busy repeater with 3 queued
  packets, a 4.02 V battery was reported as 200.628 V. Every field after it —
  RSSI, packet counts, airtime, uptime, dup counters — was read from the wrong
  offset and was garbage regardless of queue depth.

  Fields added, previously missing entirely: **Noise floor** (`i16`, dBm),
  **RX airtime** (`u32`, seconds) and **RX errors** (`u32`). Renamed:
  `Airtime` → **TX airtime** (it is `total_air_time_secs`, the TX side — the
  new `RX airtime` would otherwise be ambiguous); `Queue-full evts` →
  **Error events** (the firmware renamed `n_full_events` to `err_events`).
  Removed: `Free queue`, which never existed. `Direct dups` / `Flood dups` are
  `u16`, not `u8`, so counts above 255 no longer wrap.

  Frames are decoded field by field against the length actually received, so a
  pre-v1.12.0 repeater's 52-byte frame (no `n_recv_errors`) still decodes
  everything up to `RX airtime` instead of throwing.

  The old unit test built its fixture to the same wrong layout, so it confirmed
  the bug rather than catching it. It now builds frames from the firmware struct
  — including a non-zero TX queue, which is what exposes the battery error, and
  a legacy 52-byte frame.

- **Every ACL role decoded wrong.** `parseAclList` read the permissions byte as
  independent flag bits (`perms & 0x01` = admin, `perms & 0x02` = guest), but the
  firmware stores a 2-bit role *value* there (`helpers/ClientACL.h`:
  `PERM_ACL_GUEST=0`, `READ_ONLY=1`, `READ_WRITE=2`, `ADMIN=3`, with
  `isAdmin() == ((permissions & PERM_ACL_ROLE_MASK) == PERM_ACL_ADMIN)`). All
  four roles came out incorrect, not just the edge cases: read-only reported as
  admin, read-write as guest, admin as both admin *and* guest, and guest as
  neither. Any consumer gating on `isAdmin` was granting or denying on noise.

  Decoding now goes through the existing `PERM_BITS` constants. Deleted and
  padding entries are filtered the way both producers do it — the repeater skips
  clients with `permissions == 0` when building the list, and meshcore_py's
  `parse_acl` drops all-zero pubkey prefixes — without which trailing padding
  surfaced as bogus guest entries.

  `parseLoginSuccess` is unaffected: its `frame[1]` genuinely is a boolean
  (`reply_data[6] = client->isAdmin() ? 1 : 0`), and the raw role byte at
  `frame[12]` was already masked correctly. Only its comment changed.

- **A flood-routed advert was rejected instead of decoded.** The mesh `path_len`
  byte is normally compound (low 6 bits = hop count, top 2 bits + 1 =
  bytes-per-hop), but `0xFF` is a sentinel meaning flood / no path, with no path
  bytes following. `pathByteLen()` unpacked it blindly as 63 hops × 4 bytes = 252
  required bytes, so `decodeAdvertPath` threw out an otherwise valid
  `RESP_ADVERT_PATH` frame rather than decoding it as a zero-hop result. The same
  blind spot hit `decodePathDiscoveryResponse`'s `out_path_len` and `in_path_len`.

  Both helpers now special-case the sentinel, so every caller sees zero hops and
  an empty path. `AdvertPath` deliberately kept its shape rather than gaining a
  flood flag — an empty path is already how the rest of the library surfaces a
  `0xFF` path length (`decodeContact`, the session contact rows). That call did
  not hold: with no raw `path_len` to fall back on, a `getAdvertPath` caller
  could no longer tell "heard direct" from "no path cached", so 0.8.1 adds the
  flag after all.

- **Zero-filled trailing entries surfaced as real frequency ranges.**
  `decodeAllowedRepeatFreq` walked the whole `RESP_ALLOWED_REPEAT_FREQ` frame in
  8-byte steps and emitted every pair it found, so a zero-padded frame produced
  spurious `{ lowerKhz: 0, upperKhz: 0 }` ranges. It now stops at a pair with
  either bound zero, matching meshcore_py's end-of-list sentinel. The
  companion_radio firmware writes exactly one pair per configured range and sizes
  the frame to match, so this is defensive rather than a fix for observed output;
  the existing tolerance for a trailing partial (<8 byte) chunk is unchanged.

### Changed

- **`MeshCoreSession.setOtherParams` takes an optional third argument,
  `manualAddContacts?: number`.** Omit it — as every existing caller does — and
  the value the radio last reported is preserved. Existing callers saving
  telemetry policy or share-position get the correct behaviour on upgrade with
  no source change; that is deliberate, since neither of those operations is
  about auto-add and forcing them to supply an unrelated byte is how the
  original bug arrived. Pass it explicitly only to change auto-add behaviour:
  bit 0 clear = auto-add everything and ignore `autoadd_config`, bit 0 set =
  honour the per-kind flags.

- **`OtherParamsInput.manualAddContacts` is required** on the internal
  `encodeSetOtherParams`. The encoder is not re-exported, so this is not a
  public break; it exists to make the compiler find any call site that would
  otherwise silently reintroduce the zero.

- `PUSH_ADVERT` re-fetches now carry the `'advert'` source through to
  `contactObserved` and the discovered pool, where they previously reported
  `'sync'`. `PUSH_PATH_UPDATED` still reports `'sync'` — a path update is not an
  advert and must not mark a contact heard-live. Where a `PUSH_ADVERT` lands
  inside an already-running `PUSH_PATH_UPDATED` debounce, the pending refresh is
  upgraded to `'advert'` rather than swallowing the flag.

### Added

- **`AutoAddConfig.manualAddContacts: number`** — the firmware's
  `_prefs.manual_add_contacts`, decoded from `RESP_SELF_INFO` byte 47 and
  emitted on the existing `autoAddConfig` event, so consumers can read and
  round-trip it. It corresponds to the existing `AutoAddConfig.mode` — `'all'` ↔
  bit 0 clear, `'selected'` ↔ bit 0 set — so `mode`, documented as an app-side
  convenience, turns out to describe a real firmware bit. The two are **not**
  kept in sync by the library: nothing here ever assigns `mode`, so it sits at
  its default while `manualAddContacts` tracks the radio. Treat the byte as the
  source of truth; a consumer with an auto-add settings panel should drive the
  byte and derive its `mode` display from it, not the reverse.


- **`AclEntry.role: AclRole`** (`'guest' | 'readOnly' | 'readWrite' | 'admin'`) —
  the authoritative reading of the permissions byte's low 2 bits, alongside the
  raw `permissions` byte that is still exposed. `isAdmin` and `isGuest` remain,
  now as exact role checks rather than flag tests.

- **`decodeAclRole(permissions: number): AclRole`** is exported for callers
  holding a raw permissions byte from somewhere other than an ACL list entry —
  `LoginSuccess.aclPermissions`, for instance.

### For consumers

- **`heardLive`-style checks on `source === 'advert'` keep working and become
  correct with no code change.** `ContactSource` is unchanged (`'sync' |
  'advert'`); widening it to add a `'re-advert'` member was considered and
  rejected, because every downstream `source === 'advert'` check would have
  silently stopped meaning "heard live" — a behavioural regression that compiles
  clean. A consumer doing
  `discoveredStore.upsert(record, { heardLive: source === 'advert' })` gets
  accurate first-heard data from a version bump alone.
- **One type-level caveat:** `AutoAddConfig` gains a *required* member, which
  breaks external code that builds one as an object literal. Spread an existing
  config, or add `manualAddContacts` to the literal. Code that only reads
  `AutoAddConfig` is unaffected.
- **The ACL role fix changes what `isAdmin` means.** `AclEntry.isAdmin` was
  `(permissions & 0x01) !== 0` and is now `role === 'admin'`. Code gating admin
  UI or destructive repeater actions on it was previously wrong for every role —
  it needs no source change, but it will start behaving differently, and that is
  the point.
- **A second type-level caveat:** `AclEntry` gains a *required* `role` member,
  which breaks external code that builds one as an object literal (test fixtures,
  mostly). Code that only reads `AclEntry` is unaffected.
- `ingestContact` and `scheduleContactRefresh` changed signatures but are
  internal — neither is re-exported from `src/index.ts` or `src/features.ts`.

## 0.7.2

_Reverts 0.7.1: the V3 message header byte read as RSSI is a firmware reserved
byte, so 0.7.1 published `rssi: 0` on every received message._

### Fixed

- **`Message.meta.rssi` is no longer populated from a reserved byte.** 0.7.1
  read byte 2 of `RESP_CONTACT_MSG_RECV_V3` (0x10) and
  `RESP_CHANNEL_MSG_RECV_V3` (0x11) as RSSI. It is not RSSI. The firmware emits
  `out_frame[i++] = 0; // reserved1` followed by `= 0; // reserved2` for 0x10,
  0x11 and 0x1B alike (`companion_radio/MyMesh.cpp`), and the official
  `companion_protocol.md` documents "Bytes 2-3: Reserved", with pseudocode that
  does `offset += 3  # Skip SNR + reserved`.

  The `[code][snr*4 i8][rssi i8][0xFF]` header 0.7.1 assumed belongs to
  `PUSH_RAW_DATA` (0x84) — the parsers in `rawData.ts` were right all along —
  along with 0x88 and 0x8e. Those are the only frames the firmware fills from
  `getLastRSSI()`, which is why RSSI has always reached the packet log but
  never a `Message`.

  Because byte 2 is a compile-time `0`, 0.7.1 published `rssi: 0` on **every**
  received V3 message, and `0 !== undefined` meant the conditional spread always
  emitted the key. Consumers that gate on `rssi != null` therefore rendered a
  full-strength "0 dBm" reading on every message — worse than the absent value
  the change set out to fix. **Upgrade from 0.7.1 — it reports a bogus RSSI on
  every received message.**

  `MessageMeta.rssi` remains declared but unpopulated. Filling it in means
  correlating the separate 0x88 RX-log push, the way `meta.paths` already is —
  the approach `meshcore_py` takes. Prefer `meta.snr`, which is real.

  Three regression tests now build V3 frames with deliberately non-zero
  reserved bytes and assert no `rssi` surfaces, so re-reading byte 2 fails in
  CI rather than on a radio.

## 0.7.1

:::caution[Retracted — superseded by 0.7.2]
**The frame layout described below is wrong, and this release should not be
used.** Bytes 2-3 of the V3 message frames are firmware reserved bytes
(hardcoded 0), not `[rssi][1B rsv]`. Reading byte 2 made `meta.rssi` a constant
`0` on every received message. See [0.7.2](#072). The entry is kept as written
for the historical record.
:::

_`meta.rssi` is finally populated on inbound messages._

### Fixed

- **`Message.meta.rssi` was never populated.** The V3 message frames carry both
  link metrics in one header — `[code][snr*4 i8][rssi i8][1B rsv][…]` — but
  `decodeChannelMsgV3` and `decodeContactMsgV3` read byte 1 for SNR and then
  jumped straight to byte 4, so the RSSI byte was dropped. RSSI reached
  `rawPacket` (whose parsers do read byte 2) but never a `Message`, so
  `MessageMeta.rssi` — which has been declared all along — was always
  `undefined`. Both V3 decoders now read byte 2 and include it in `meta` at the
  two `messageUpserted` emit sites, alongside `snr`.

  `rssi` is optional on `ChannelMsgV3` / `ContactMsgV3` and spread
  conditionally. V1 frames carry no signal header at all (which is why they
  hardcode `snrDb` 0), so a V1-decoded message has no RSSI to report — and
  omitting the key rather than setting it `undefined` keeps a V1 re-receipt
  from wiping an RSSI that an earlier V3 reception merged onto the same row.

## 0.7.0

_Syncing contacts stops being quadratic, and consumers get per-contact deltas._

### Added

- **`contactUpserted` and `contactRemoved`** — per-contact delta events, so a
  consumer can maintain its own map instead of re-rendering the whole list on
  every change. `contactUpserted` carries the merged `Contact`, not the raw wire
  record, so the library's path/GPS/favourite merge rules aren't something you
  have to reimplement.
- **`contactsSynced`** — fires when a `GET_CONTACTS` iteration completes,
  carrying `ContactsSyncedSummary { count, mostRecentLastmod }`.
  `mostRecentLastmod` was previously decoded and discarded, leaving no way to
  obtain the value an incremental re-sync needs.
- **`SessionState.getContact(key)`** — O(1) lookup by contact key.

### Changed

- **`contacts` and `discovered` are coalesced during a contact sync.** They
  previously fired once per `RESP_CONTACT`; they now fire once, at the end of
  the iteration, immediately before `contactsSynced`. Syncing N contacts emits
  2 full-list events instead of 2N. If you were relying on the list growing
  incrementally mid-sync, subscribe to `contactUpserted` instead — and
  `syncProgress` still reports done/total throughout.
- Contact ingest is O(1) per record rather than O(N): `SessionState` is backed
  by a `Map` and `DiscoveredStore.list()` is memoized behind a dirty flag. A
  full sync drops from O(N² log N) to O(N log N). `getContacts()` and
  `DiscoveredStore.list()` now return memoized arrays — treat them as
  immutable, as `getContacts()` already required.
- Placeholder-to-full-key reconciliation now removes the placeholder before
  upserting the real contact, not after. The placeholder is the synthesised
  stand-in a DM from an unknown sender creates until an advert supplies the
  full public key; reconciling it outside a coalesced sync window — for
  example, `addContactToRadio` committing a discovered contact that already
  has an outstanding placeholder — now fires one `contacts` snapshot where
  the contact is absent entirely, immediately followed by a second snapshot
  with the real contact. Both emits land in the same synchronous call, so
  batching frameworks (React 18+) never render the gap, but code that reacts
  to `contacts` directly will see the transient.

## 0.6.0

_Heard repeater relays are attributed to the send they actually belong to._

### Fixed

- **Channel relay chips landed on the wrong message.** Sending two channel
  messages inside the retention window, where the first was never relayed,
  credited every relay of the *second* send to the *first* one — the first
  bubble showed `✓ ×2` while the second stayed `sent`. Attribution matched on
  arrival order rather than on identity: the first pending entry whose channel
  hash matched and which had not yet locked a ciphertext claimed the
  observation, with no content, causality, or ownership check. Three distinct
  failures came out of that one rule, all now fixed:
  - relays of a later send credited to an earlier unheard one;
  - a late relay of the earlier send then credited to the later one, swapping
    the two permanently;
  - a stranger's message on the same channel claiming a pending entry, after
    which the sender's own relay no longer matched at all.
- **Expiry only ever inspected the oldest entry.** Eviction walked the head of
  the buffer and stopped at the first live entry, so anything behind a
  longer-lived entry survived indefinitely. It now scans the whole buffer.
- **Stale sends survived a reconnect.** Pending sends and recorded mesh
  observations are now dropped on `session.stop()` and on transport disconnect,
  so the first relay heard after reconnecting cannot be claimed by a send from
  the previous link.

### Added

- **`Protocol.decryptGrpTxt(secretHex, macAndCipher)`.** Verifies the 2-byte
  HMAC-SHA256 MAC on a channel packet and decrypts the AES-128-ECB body,
  returning `{ timestampUnix, flags, body }`. Validated against a real captured
  `#bachelorette` packet.
- **`sendChannelText` returns `timestampUnix`** — the timestamp the radio
  encrypts into the outgoing packet.
- **`registerChannelSend` accepts `timestampUnix`.** Supplying it upgrades relay
  attribution from a heuristic to an exact match: the timestamp inside a heard
  packet identifies which send it is a relay of, and the MAC check rejects
  packets from a foreign channel whose one-byte hash collides with yours.
  Existing callers that omit it keep the previous (improved) heuristic
  behaviour.

## 0.5.0

_A repeater CLI console API: its own send-state events, per-call timeouts,
cancellation, and fire-and-forget commands._

### Added

- **`cliSendState` event.** A repeater CLI command travels as a direct message
  on the wire but is not conversation traffic, so it no longer lands in the
  message store. Its lifecycle surfaces on `cliSendState`
  (`{ id, contactKey, state }`) instead.
- **`cliUnmatched` event.** A CLI reply that arrives with no awaiter waiting for
  it — a late answer, or one the console already gave up on — is emitted as
  `cliUnmatched` (`{ contactKey, body }`) rather than dropped or forced into the
  message store.
- **`repeaterSendCli(contactKey, command, opts)` options:**
  - `timeoutMs` — per-call override of the wait.
  - `signal` — an `AbortSignal`; the promise rejects with `signal.reason`. The
    command may already be on the air, so aborting drops our awaiter and frees
    the per-repeater slot, it does not recall the send.
  - `expectReply: false` — for commands the firmware never answers (`reboot`,
    `poweroff`, `clkreboot`, `start ota`): the handler reboots or powers down
    instead of writing a reply, and the firmware only transmits one when the
    reply is non-empty. Such a send registers no awaiter, resolves `''` as soon
    as the radio confirms the send, and rejects as soon as the send definitively
    fails. Its timer bounds that confirmation rather than a reply, so the
    default drops from `CLI_REPLY_TIMEOUT_MS` to the much shorter
    `ADMIN_SENT_TIMEOUT_MS`.
- **Timeout defaults exported on `Models`:** `CLI_REPLY_TIMEOUT_MS` (30s),
  `ADMIN_REPLY_TIMEOUT_MS` (20s), `ADMIN_SENT_TIMEOUT_MS` (5s).

### Changed

- **CLI sends no longer emit `messageState` or enter the message store.**
  Consumers driving a repeater console listen on `cliSendState`; anything that
  correlated CLI traffic through `messageState` has to move.

### Fixed

- **Unhandled rejection when a CLI send was aborted mid-write.**
  `repeaterSendCli` awaited `ctx.writeFrame` before anything was attached to its
  wait promise, so an abort, supersede, or short timeout landing inside that
  window rejected a promise nobody was holding — fatal in the consumer's process
  under Node's default `--unhandled-rejections=throw`, and not catchable by the
  caller, since the rejection was detected before `return wait` ever chained it.
  The headline case is a console user clicking Cancel while a BLE GATT write
  drains. The write is now fired off and the wait returned in the same
  synchronous turn.
- **Fire-and-forget sends reported the wrong failure reason.** A send with
  `expectReply: false` registers no pending entry, so a disconnect or a radio
  rejection left it pending until its timeout, which then blamed "send was not
  confirmed" rather than what actually happened.

## 0.4.1

_Tagged `v0.4.1` but never published to npm — no GitHub Release was cut, so the
publish workflow never ran. Shipped as part of 0.5.0._

### Fixed

- **`repeaterLogin` mislabelled a direct neighbour as flood.** The `effective`
  label derived reachability from `outPathHex`, so a known 0-hop route (empty
  `out_path`, but `out_path_len != 0xFF`) read as flood. The label now derives
  from `contact.hops`, matching meshcore_py: undefined (`out_path_len` `0xFF`,
  py's `-1`) is the only flood case, `0` is direct, and `>= 1` is a routed path.
  `sendAnonReq`'s zero-hop-direct routing already mirrored meshcore_py and is
  unchanged.

### Changed

- **Sends nobody has relayed yet expire after 30s** rather than riding out the
  full 90s retention. An unclaimed entry is the one that can mis-claim a
  passing packet, so it should not linger; 30s still comfortably covers a
  one-way relay. Sends whose relay has been heard keep the full 90s window so
  late extra hops still attribute.

## 0.4.0

_Guest logins, and repeater logins now route over the mesh._

### Added

- **Guest login.** `session.repeaterLogin(contactKey, '')` now performs a guest
  login with an empty password. This is the bootstrap a public repeater expects
  before it will answer login-gated requests: the flooded login reply installs
  the contact's `out_path` and adds you to the repeater's ACL.

### Changed

- **Repeater logins always dispatch via `CMD_SEND_LOGIN` (`0x1a`).** The radio
  routes the frame for us — **direct** when the contact's `out_path` is known,
  **flood** when it isn't — so the one command covers Direct / Flood / N-hop.
  Previously only `preferDirect` contacts used `CMD_SEND_LOGIN`; mesh logins went
  out as an anonymous request (`CMD_SEND_ANON_REQ`, `0x39`) that rejected empty
  passwords, so a guest login was impossible.
- `repeaterLogin`'s signature and return shape are unchanged
  (`repeaterLogin(contactKey, password) → LoginSuccess & { mode, effective }`);
  `mode`/`effective` remain UI labels derived from the contact's path state.

### Removed

- **`Protocol.buildAnonLogin`.** It only existed to wrap a password as anon-request
  data for the old mesh-login path, and it could not build a valid guest frame (an
  empty anon request is rejected by the firmware). Login framing now goes through
  `Protocol.buildSendLogin`, which accepts an empty password.

## 0.3.2

_Developed after 0.3.1 as the `0.3.2-dev` series and shipped as part of 0.4.0._

### Fixed

- **Public owner-info and telemetry now work without a login.** These requests
  previously targeted the wrong companion command families, so a repeater serving
  them publicly never answered (while `meshcore_py` did).
  - `session.repeaterRequestOwnerInfo(contactKey)` now uses the public anon OWNER
    request and parses `[now][name\nowner]`; it returns `OwnerInfo | null`
    (`firmwareVersion` is empty — the anon response carries no version).
  - `session.sendTelemetryReq(contactKey)` now uses the binary TELEMETRY request
    and decodes the tagged CayenneLPP payload, re-emitting the same
    `repeaterTelemetry` snapshot. The legacy `PUSH_TELEMETRY_RESPONSE` handler is
    retained for self/legacy devices.
- **Multi-byte path-hash sizes are handled correctly.** The `out_path` length byte
  is now packed/parsed as MeshCore's `((hashSize - 1) << 6) | hopCount`, and routes
  are reversed by hop, so hash sizes larger than one byte are no longer mangled
  (previously the code assumed 1-byte hashes).

### Added

- Low-level public anon request access: `session.sendAnonReq(contactKey, anonType)`
  (`anonType` from `Protocol.ANON_REQ_TYPE`).
- Typed public anon wrappers: `session.repeaterRequestRegions(contactKey)`
  (region-name listing) and `session.repeaterRequestClock(contactKey)` (the
  repeater's RTC clock, unix seconds).
