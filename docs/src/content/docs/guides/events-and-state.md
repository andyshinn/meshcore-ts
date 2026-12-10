---
title: Events & state
description: Subscribe to the typed event emitter and read the in-memory state model.
---

You don't inject events or state — the session creates them and exposes them:

- `session.events` — a typed emitter. Subscribe with `session.events.on('contacts', cb)`.
- `session.state` — the in-memory model. Read with `session.state.getContacts()`,
  `getChannels()`, `getOwner()`, `getMessagesForKey(key)`, and friends.

## Subscribe before connecting

Subscribe **before** driving the transport to `connected` so you observe the
full handshake and initial sync:

```ts
import { Ports } from '@andyshinn/meshcore-ts';

session.events.on('owner', (owner) => console.log('this device:', owner?.name));
session.events.on('contacts', (contacts) => persistContacts(contacts));
session.events.on('syncProgress', (p) => console.log(p.phase, p.contacts));

// Named constants are available for every event key — both forms are equivalent:
session.events.on(Ports.EventName.RAW_PACKET, (pkt) => { /* … */ });
// equivalent to: session.events.on('rawPacket', (pkt) => { … })

session.start();
transport.setState('connected');
```

## The events

`transportState`, `rawPacket`, `channels`, `channelPresence`, `syncProgress`,
`contacts`, `discovered`, `contactUpserted`, `contactRemoved`, `contactsSynced`,
`contactEvicted`, `contactDiscovered`, `contactsFull`,
`contactObserved`, `messages`, `messageUpserted`, `messageState`,
`messagePathHeard`, `cliSendState`, `cliUnmatched`, `cliCommandReceived`,
`owner`, `radioSettings`,
`repeaterStatus`, `repeaterTelemetry`, `pathLearned`, `deviceIdentity`,
`autoAddConfig`, `telemetryPolicy`, `gpsConfig`, `customVars`, `deviceInfo`,
`deviceCapabilities`.

All payloads are exported types — see `Ports.EventMap` in the
[API reference](../../api/readme/).

## Snapshots and deltas

`contacts` and `discovered` are **snapshots** — the whole list, every time.
`contactUpserted` and `contactRemoved` are **deltas** — one contact each.

During a bulk contact sync the snapshots are **coalesced**: they fire once, at
the end, rather than once per contact. The deltas keep flowing throughout, and
`contactsSynced` closes the sequence after both snapshots have been emitted. So
a sync of 400 contacts costs you two full-list renders, not eight hundred.

The coalescing window suppresses *every* snapshot emit while it's open, not
just the sync's own records — a `setContactFavourite` or `addContactToRadio`
call you make mid-sync also has its `contacts`/`discovered` snapshot deferred
to the same flush, even though its delta (where one exists) fires immediately.

Maintain your own map from the deltas and re-render once at the end:

```ts
let byKey = new Map<string, Contact>();

session.events.on('contacts', (all) => {
  byKey = new Map(all.map((c) => [c.key, c]));
});
session.events.on('contactUpserted', (c) => byKey.set(c.key, c));
session.events.on('contactRemoved', (key) => byKey.delete(key));
session.events.on('contactsSynced', ({ count, mostRecentLastmod }) => {
  console.log(`${count} contacts synced`);
  render(byKey);
});
```

`contactsSynced` fires only when the radio actually finished the iteration. A
sync abandoned by a disconnect or a stalled radio still flushes its snapshots,
so your list is never left stale — you just don't get a summary for it.

Every walk also ends with `syncProgress` settled at `contacts: { done, total:
done }`, where `done` is the number of records actually delivered. That holds
for a walk the radio finished, one it went silent on (after 10 s without a
record), and one the library started on its own (after an advert, say), so a
"syncing contacts" indicator always gets a final update. A settled count is
not by itself proof the walk is over, though: the last declared record already
reads `N/N`, a moment before the radio's end-of-list does the same and the
store is reconciled. If you need the walk finished, wait for `contactsSynced`
(a complete walk) or for `getContacts()` to resolve (a walk you started). A
walk cut short emits no `contactsSynced`, and if a stalled radio later resumes
it, progress picks up from the settled count and settles again.

`mostRecentLastmod` is the radio's newest contact modification time. Keep it and
you can ask for an incremental sync next time instead of a full enumeration.

`contactObserved` is unaffected by any of this. It carries the raw decoded
`ContactRecord` off the wire, for consumers that persist the protocol record
rather than the merged `Contact` — it is a companion to these events, not an
alternative.

Its second argument is a `ContactSource` of `'sync'` or `'advert'`, and the
distinction is meaningful: `'sync'` means the radio listed the contact during a
`GET_CONTACTS` enumeration, while `'advert'` means we heard the node transmit.
Only `'advert'` justifies a "heard live" badge or a first-heard timestamp. A
`PUSH_ADVERT` (0x80) re-fetch reports `'advert'`; a `PUSH_PATH_UPDATED` (0x81)
re-fetch reports `'sync'`, because a routing-path update is not an advert.

Note that 0x80 is also how the radio announces a contact it has just auto-added
— the firmware's `is_new` flag is false on the auto-add success path, so the
148-byte `PUSH_NEW_ADVERT` (0x8a) is reserved for adverts the radio *refused* to
store. A pubkey arriving on 0x80 may therefore be one you have never seen.

There is intentionally no generic `error` event. Specific recoverable
conditions get their own dedicated event instead — for example `contactsFull`
fires when the radio's contact store is full and a new advert could not be
auto-added. Adapters can bridge such events onto their own error/toast channel.

`rawPacket` carries the raw on-air bytes of each received LoRa packet; pair it
with `decodeOnAirPacket` to structurally decode them — see
[Decoding on-air packets](../decoding-packets/).

## CLI sends are not DMs

A repeater CLI command (`repeaterSendCli`) travels as a direct message on the
wire, so it takes a slot in the same send queue a DM does. It is not a message
though, and it never appears on `messageState` — its wire progress reports on
`cliSendState` instead:

```ts
session.events.on('cliSendState', ({ id, contactKey, state }) => {
  // state: 'sent' (radio transmitted) | 'ack' (repeater received) | 'failed'
});
```

A CLI reply that matches no outstanding command — a late answer to one that
timed out or was cancelled, or unsolicited repeater output — is never inserted
into the message store. It surfaces on `cliUnmatched`:

```ts
session.events.on('cliUnmatched', ({ contactKey, body }) => {
  // contactKey is undefined when the sender prefix matches no known contact
});
```

The other direction has its own event. Companion firmware v1.18 and later
lets one companion send a CLI command to another (`Protocol.TXT_TYPE.CLI_COMMAND`,
3). When the sender has the remote-CLI permission on your radio, the radio runs
the command itself and sends any reply it produces, and the app sees nothing. Otherwise the
radio doesn't run it and hands it to the app instead. The session surfaces that
on `cliCommandReceived` and keeps it out of the message store, so it doesn't
show up as a chat line:

```ts
session.events.on('cliCommandReceived', ({ contactKey, senderPrefixHex, command, ts }) => {
  // e.g. "Alice tried to run `set name x` on your radio". Nothing was run and
  // no reply went back. contactKey is undefined for an unknown sender.
});
```

Firmware v1.17 and earlier drops such a command, so this never fires there.

Commands that never answer — `reboot`, `poweroff`, `clkreboot`, `start ota` —
should be sent with `expectReply: false`, which resolves as soon as the radio
confirms the send rather than waiting out the full reply timeout:

```ts
await session.repeaterSendCli(key, 'reboot', { expectReply: false });
```

Such a send rejects promptly if the radio rejects it or the transport drops,
carrying that reason — it only waits out its (much shorter) timeout when the
radio simply never confirms.

Bound or cancel a command that does expect an answer with `timeoutMs` and
`signal`. The defaults are `Models.CLI_REPLY_TIMEOUT_MS` (waiting for a reply)
and `Models.ADMIN_SENT_TIMEOUT_MS` (waiting for the send confirmation, with
`expectReply: false`). A `timeoutMs` that is not a number from 0 to
2147483647 (the longest a timer can hold) rejects with `RangeError` before
anything is sent:

```ts
import { Models } from '@andyshinn/meshcore-ts';

const ac = new AbortController();
cancelButton.onclick = () => ac.abort(new Error('user cancelled'));

try {
  const version = await session.repeaterSendCli(key, 'ver', {
    timeoutMs: Models.CLI_REPLY_TIMEOUT_MS,
    signal: ac.signal,
  });
  console.log('repeater firmware:', version);
} catch (err) {
  // An abort rejects with `signal.reason` verbatim, so the caller can tell a
  // user hitting Cancel from the console tearing the command down itself
  // (e.g. `ac.abort(new Error('repeater switched'))`) — and both from a
  // timeout or a transport failure, which reject with an Error of their own.
  console.warn('cli command failed:', err);
}
```

Aborting drops the awaiter and frees the one per-repeater CLI slot, so the next
command can go out immediately. It does **not** recall a command already on the
air: the repeater may still run it and answer, and that late answer arrives on
`cliUnmatched`.

### Late replies and the next command

A CLI reply carries no request tag, so the library can only match it to
whichever command is pending for that repeater. The late answer to a command
that timed out, was aborted or was superseded could therefore land while the
*next* command is waiting, and be taken as its answer.

To prevent that, the library remembers for `Models.CLI_STALE_REPLY_WINDOW_MS`
(60 s) that such a reply is still owed. While it is, a reply that arrives
sooner after the next command was sent than that command could possibly have
been answered is treated as the late one. It goes to `cliUnmatched` with
`stale: true` and the newer command keeps waiting for its own answer. The
threshold is `Models.CLI_STALE_REPLY_GUARD_MS` for the contact's kind (500 ms
for a repeater), just under the delay the firmware waits before it replies, so
a genuine answer is never mistaken for a late one. A reply arriving with
nothing pending while one is owed is also flagged `stale: true`.

Past that threshold the two can't be told apart, and a reply is taken as the
pending command's answer. On a slow multi-hop path, where a late reply can
trail a retry by seconds, widen the guard for the retry:

```ts
await session.repeaterSendCli(key, 'ver', { staleReplyGuardMs: 5_000 });
```

A genuine answer that arrives inside a widened guard is diverted to
`cliUnmatched` too, and the command times out. `staleReplyGuardMs: 0` turns
the guard off. The guard only acts while a late reply is owed: commands that
don't follow a timeout, abort or supersede are never affected.

## The radio's own CLI

Firmware v1.18 and later (`FIRMWARE_VER_CODE` 14) also runs CLI commands on the
connected companion itself. `runCli` sends one line and resolves the radio's
reply. Nothing goes on the air, so there is no send queue and no
`cliSendState`:

```ts
await session.runCli('get tz.offset'); // '> 0.0' on v1.19, '> 0' on v1.18
await session.runCli('set tz.offset -5'); // 'OK'
await session.runCli('ver'); // 'v1.19.0 (Build: …)'
```

The reply is the firmware's text, verbatim:

- A command the CLI doesn't know resolves `'Unknown command'`
  (`Features.LOCAL_CLI_UNKNOWN_COMMAND`); it does not reject.
- A command it handled without writing anything resolves `''`.
- Reply bytes that aren't valid UTF-8, such as a name stored as raw bytes,
  decode as U+FFFD. A reply is at most 162 bytes (165 for a command with its
  own prefix, prefix included).

The CLI reply carries no request id, so the session tags each command with a
rotating two-character prefix, `XX|`. The firmware copies such a prefix onto
the front of its reply, and the session takes only the reply carrying the
command's tag and strips the tag before resolving. A reply that arrives after
its command timed out or was aborted therefore matches nothing and is dropped,
instead of answering the next command. You never see the tag. The firmware
skips leading spaces before it looks for a prefix, so the session drops them
too.

A tag is never reused while its command is waiting. After a command gets no
reply (a timeout, an abort after the write, or a dropped link), its tag is
held back for 5 minutes (`Features.LOCAL_CLI_TAG_QUARANTINE_MS`) in case the
reply still arrives. Each session starts at a random point among the 3844
tags, so a new session on the same radio is unlikely to pick up a late reply
meant for the previous one. Unlikely, not impossible: the reply carries only
the tag, so a stale reply that happens to carry the new command's tag (about
1 in 3844) can't be told apart.

If a command already starts with its own prefix by the firmware's rule (more
than 4 bytes, `|` as the third byte, e.g. `ab|get name`), the session writes
its own tag over that prefix, matches the reply on the tag, and puts your
prefix back on the reply (`'ab|> MyNode'`, `'ab|Unknown command'`). The
session picks the tag on the wire without regard to your prefix (the two can
match by chance) and matches the reply on that tag alone, so your prefix
plays no part in which reply the command takes.

`command` must not contain NUL. Once leading spaces are dropped it must be 2
to 172 UTF-8 bytes (`Features.LOCAL_CLI_MAX_COMMAND_BYTES`): one frame holds
175, and the tag takes 3. A command with its own prefix has the tag written
over it, so it may be 175 bytes. Anything else throws a `RangeError` before sending.

Against a radio that reported an older firmware ver code on the current
connection, `runCli` throws before sending. Until `DEVICE_INFO` arrives on the
current connection the ver code is unknown, even if
`state.getDeviceInfo()` still shows the previous connection's (the radio may
have been reflashed in between), so `runCli` sends anyway. Older firmware's
`ERR_CODE_UNSUPPORTED_CMD` then rejects with a `ProtocolError` whose message
says "unsupported".

`timeoutMs` (default `Models.LOCAL_CLI_TIMEOUT_MS`, 5 s) and `signal` bound the
wait as they do for `repeaterSendCli`. Aborting does not stop the command:
the radio still runs it, and its reply is dropped.

Use `session.reboot()` rather than `runCli('reboot')`: the radio reboots
without replying, so `runCli` rejects when the link drops.

### Typed CLI helpers

For the settings only the CLI reaches, mostly ones firmware 1.19 added, the
session has typed helpers over `runCli`. They send the command, parse the
reply, and reject `Errors.CompanionCliError` when the radio answers with an
error (`Error, …`, `Error: …`, `Unknown command`) or a reply they can't
parse. The error carries `command`, the firmware's `reply`, and
`unknownCommand: true` when the firmware or board doesn't have the key: the
1.19 keys on a 1.18 radio, or `buzzer` on a board without one. `unsupported:
true` means the firmware has the key but the board lacks the hardware behind
it (`Error: unsupported`): `adc.multiplier` on a board without an adjustable
ADC.

```ts
import { Errors } from '@andyshinn/meshcore-ts';

try {
  await session.setCompanionBleName('Field Unit'); // { name: 'Field Unit', rebootRequired: true }
} catch (err) {
  if (err instanceof Errors.CompanionCliError && err.unknownCommand) {
    // firmware older than 1.19
  }
}

try {
  await session.getCompanionAdcMultiplier();
} catch (err) {
  if (err instanceof Errors.CompanionCliError && err.unsupported) {
    // this board has no adjustable battery ADC
  }
}
```

| Method | Command | Notes |
| --- | --- | --- |
| `getCompanionTzOffset()` / `setCompanionTzOffset(hours)` | `get/set tz.offset` | -12 to +14. Fractions need 1.19; see below. |
| `getCompanionBleName()` / `setCompanionBleName(name \| null)` | `get/set ble.name` | 1.19+. At most 31 UTF-8 bytes (`Features.MAX_COMPANION_BLE_NAME_BYTES`), none of `[ ] \ : , ? *`, no control characters. `null` or `''` resets to `MeshCore-<node name>`. Applies after a reboot. Resolves the configured name; an RP2040 board advertises at most 29 bytes of it in its scan response, so don't rediscover a 30- or 31-byte name there by exact match. |
| `getCompanionAdcMultiplier()` / `setCompanionAdcMultiplier(v)` | `get/set adc.multiplier` | 1.19+. 0 to 10; 0 = board default. A board without an adjustable ADC answers `Error: unsupported` (`unsupported: true`). |
| `getCompanionBuzzer()` / `setCompanionBuzzer(on)` | `get/set buzzer` | 1.19+, boards with a buzzer only. |
| `getCompanionGpsStatus()` | `gps` | `{ enabled, activity?, satellites?, lastFixAgeSec?, periodSec }` |
| `setCompanionGpsEnabled(on)` | `gps on` / `gps off` | Updates `GpsConfig.enabled` and emits `gpsConfig` when it changed. |
| `getCompanionGpsPeriod()` / `setCompanionGpsPeriod(s)` | `gps period` | Seconds, 0 = continuous. Setting a period also turns GPS on, so `GpsConfig.enabled` becomes `true` (`gpsConfig` emitted when it changed). The period is not `GpsConfig.intervalSec`, which is the separate `gps_interval` setting. |
| `getCompanionGpsFirstFixTimeout()` / `setCompanionGpsFirstFixTimeout(s)` | `gps firstfix` | Seconds, 0 = no limit, at most 86400. |
| `getCompanionGpsFix()` | `gps fix` | `{ current, latitude?, longitude?, satellites?, ageSec?, acquiringSec? }` |
| `companionGpsOnce({ syncClock })` | `gps once [-s]` | Resolves the firmware's state text, e.g. `'waking gps'`. |
| `companionGpsSync()` | `gps sync` | Asks the radio to set its clock from the next GPS time. `OK` means the sync was requested, not done: with GPS off or no fix the clock stays as it is. |
| `getCompanionGpsFixStats()` | `gps fix_stats` | Time-to-first-fix stats in seconds. |
| `getCompanionGpsDiag()` | `gps diag` | Driver-specific text, unparsed. |

A build without GPS answers most `gps` commands with
`Error, gps provider not found`, and `gps on` / `gps off` with
`Error, gps toggle not found`; neither sets `unknownCommand` or
`unsupported`. `gps period` still answers with the saved
period, so `getCompanionGpsPeriod()` resolves even without GPS. The firmware prints ages and durations
rounded down to one unit (`45s`, `12m`, `3h`), so a `lastFixAgeSec` of 720
means 12 to 13 minutes.

Firmware 1.18 stores `tz.offset` as whole hours: `set tz.offset 5.5` answers
`OK` but stores 5. So on a radio whose `companionCli` capability is `'1.18'`
(see below), `setCompanionTzOffset` rejects a fractional value with
`CompanionCliError` without sending it. If the capability is not known yet,
it runs the probe first. If the probe gets no answer, the value is written and
read back, and a radio that didn't keep it rejects too, but then the radio
holds the truncated value. 1.19 stores the value as a 32-bit float and
prints it to one decimal, two for odd quarter hours like 5.75, so
`getCompanionTzOffset()` reads 5.125 back as 5.1, and 5.14999999 (5.15 as a
float) as 5.2. The read-back must match the radio's print of the value you
set; if it shows something else, another writer changed the offset in
between, and the error says so. The session runs its own
`setCompanionTzOffset` calls one at a time, each with its read-back.

### 1.18 or 1.19

Firmware 1.18 and 1.19 both report `FIRMWARE_VER_CODE` 14, so `DeviceInfo`
can't tell them apart. `state.getDeviceCapabilities().companionCli` (and the
`deviceCapabilities` event) does, so an app can grey out the 1.19 keys up
front:

- `'1.19'`: the radio knows `ble.name`, `adc.multiplier`, `buzzer`, the
  `gps …` family and fractional `tz.offset` (1.19 or later). `buzzer`,
  `gps …` and `adc.multiplier` still depend on the board and build: without a
  buzzer, a location provider or an adjustable ADC they answer
  `Unknown command` or an error.
- `'1.18'`: none of those keys, and `tz.offset` keeps whole hours.
- `undefined`: not known yet, a ver code below 14 (no CLI), no answer to the
  probe, or no radio connected.

The handshake finds out by sending `get ble.name` (a 1.19 key, read-only)
once per connect on ver code 14 or later. The radio answers before
`syncProgress` reaches `done`; 1.18 answers `Unknown command`. A probe that
gets no answer leaves it `undefined`; `setCompanionTzOffset` asks again when
it needs to know. The firmware version string in `DeviceInfo` is not used: a
build sets it to anything.

## Repeater and sensor login roles

`repeaterLogin` resolves with the role the node granted (`role`: `'admin'`,
`'readWrite'`, `'readOnly'` or `'guest'`), and the session keeps it in
`session.admin.getSession(key)`. Gate admin-only UI on `role === 'admin'`,
not on `role !== 'guest'`: a read-only or read-write login is neither.

Firmware 1.19 repeaters and sensors accept a third password, `ro.password`,
that logs in read-only, next to the admin and guest passwords. Each role
has its own password, and the three must differ. The guest and read-only
passwords are shared by every client that uses them, so the node keeps those
logins in RAM only and never saves them to its ACL. A client already saved in the ACL keeps its
saved role even when it logs in with a shared password. The firmware decides
what each role may do, and a refused request gets no reply, so it times out:

- **Repeater:** `GET_STATUS`, telemetry and neighbours answer any logged-in
  client, though a guest's telemetry is base telemetry only (battery voltage
  and MCU temperature). The ACL list answers admins only.
- **Sensor:** a guest gets base telemetry only (battery voltage and MCU
  temperature). A login with the shared read-only password gets every reading
  except location (GPS), in replies and in telemetry pushes, and can't
  subscribe to GPS movement. The GPS cut follows how the client logged in,
  not its role: a client saved in the sensor's ACL with the read-only role
  still gets location, so `role === 'readOnly'` alone doesn't tell you
  whether GPS will come back.

On 1.18 and older there is no `ro.password`: that password gets no reply,
like any wrong password. On 1.19 setting one password to another's value
answers `Error, must differ …`.

### Letting a contact run the CLI

On firmware 1.18 and later, another companion can send this radio a CLI
command over the air. The radio runs it and sends the reply back only when
the sender's contact has the remote CLI permission (contact flags bit 4);
from any other contact the command reaches the app as a message. Read the
permission from `Contact.remoteCliAllowed` / `DiscoveredContact.remoteCliAllowed`
and change it with `setContactRemoteCli`, which keeps the contact's other flag
bits:

```ts
await session.setContactRemoteCli(contact.key, true); // grant
await session.setContactRemoteCli(contact.key, false); // revoke
```

The permission gives that contact the same control over the radio as
`runCli`, so grant it deliberately. `Models.remoteCliAllowedFromFlags` and
`Models.flagsWithRemoteCli` read and write the bit in a raw flags byte.

### Remote CLI reply length

A 1.19 repeater's CLI reply can be up to 162 bytes on the air, counting any
reflected `XX|` prefix (1.18 allowed 160). The node's reply buffer holds a
few bytes more, but a longer reply doesn't fit in a packet
(`Mesh::createDatagram`), so the node sends nothing and `repeaterSendCli`
times out. The companion also cuts each contact message to fit its 176-byte
frame, which leaves 160 bytes of text, so the last bytes of a maximum-length
reply never reach the app.

### Status: error flags and dup counters

The `Error events` status field is a set of bit flags. Test it with
`Protocol.ERR_EVENT`:

```ts
import { Protocol } from '@andyshinn/meshcore-ts';

session.events.on('repeaterStatus', (s) => {
  const err = s.fields.find((f) => f.name === 'Error events')?.value as number;
  if (err & Protocol.ERR_EVENT.DIAG1) console.warn('node dropped a malformed CLI / text message');
});
```

| Flag | Set when |
| --- | --- |
| `FULL` (0x01) | the node's packet pool was empty when it needed a packet |
| `CAD_TIMEOUT` (0x02) | the channel stayed busy past the CAD limit before a send |
| `STARTRX_TIMEOUT` (0x04) | the radio was out of receive mode for over 8 s |
| `DIAG1` (0x100) | 1.19+: the node dropped a CLI line or text message that isn't valid UTF-8, has a control character other than tab, LF or CR, or has non-zero padding |

The flags stay set until the node reboots or an admin sends the `clear stats`
CLI command.

`Direct dups` and `Flood dups` are 16-bit fields. Firmware 1.19 caps them at
65535, so 65535 means "65535 or more". Older firmware cuts the 32-bit count to
16 bits, so a small value from a pre-1.19 node may have wrapped.

### Status: room servers

A room server's status reply has the repeater's fields up to `Flood dups`,
then `Posted` (posts the room has stored) and `Post pushes` (posts it has
sent on to members) in place of `RX airtime` and `RX errors`. Both are 16-bit
counts since the room booted; `clear stats` doesn't reset them, and they wrap
past 65535. Room servers before v1.7.0 send a free-queue count in place of
the noise floor, so their `Noise floor` field is that count. The session picks the
layout from the contact's `kind`, so keep a room's contact kind correct. To
decode a raw blob yourself, pass the kind:
`Protocol.decodeStatusFields(Buffer.from(s.payloadHex, 'hex'), 'room')`.
Sensors don't answer status requests with a binary struct.

## What the session can do

Beyond messaging, the session covers contacts & paths (`getContactByKey`,
`setContactPath`, `addContactToRadio`, `setContactFavourite`,
`setContactTelemetryPerms`, `setContactRemoteCli`, …), channels (`setChannel`, `pickFreeSlot`,
`deriveSecret`, …), radio/device settings (`setRadioParams`, `setAdvertName`,
`setGpsConfig`, `requestCustomVars`, `setCustomVar`, `reboot`, …), time
(`getDeviceTime` / `setDeviceTime` / `syncDeviceTime`), device admin & signing
(`exportPrivateKey`, `setDevicePin`, `factoryReset`, `signData`), path
diagnostics & raw frames (`sendPathDiscoveryReq`, `sendRawData`, …), and
repeater administration (`repeaterLogin`, `repeaterSendCli`, `repeaterTracePath`,
`sendStatusReq`, `sendTelemetryReq`, `sendBinaryRequest`, …), and the radio's
own telemetry (`requestSelfTelemetry`) and CLI (`runCli` and the typed
`getCompanion…` / `setCompanion…` helpers).

See the [API reference](../../api/readme/) for the complete, typed surface.


## GPS availability

`state.getDeviceCapabilities().gps` (and the `deviceCapabilities` event) says
whether the radio can drive a GPS module, so a GPS toggle can be disabled up
front instead of failing with a refusal:

- `true`: the radio lists the `gps` setting. `setGpsConfig` can turn it on
  and off.
- `false`: it doesn't. The board has no GPS support, or no module was detected
  at boot, and the radio refuses `setGpsConfig`.
- `undefined`: not known yet, the firmware doesn't support
  `CMD_GET_CUSTOM_VARS`, or no radio is connected. Treat it as "allow".

The handshake reads the sensor settings once per connect, before the contact
walk, which also syncs `GpsConfig.enabled`. A radio that answers has set `gps`
by the time `syncProgress` reaches `done`. If it is still `undefined` then, the
radio didn't answer, or the firmware doesn't support the command, and it stays
`undefined` until a `requestCustomVars()` call or a `watchRadioSettings` poll
gets an answer. A `deviceCapabilities` event follows every change. The firmware
detects a GPS module at boot only: one attached after boot reads as `false`
until the radio reboots.

## GPS operations run one at a time

Every call that writes or reads the GPS settings and updates `GpsConfig` is
queued per session: `setCompanionGpsEnabled`, `setCompanionGpsPeriod`,
`setGpsConfig`, `setCustomVar` for `gps` / `gps_interval`,
`requestCustomVars`, and each `watchRadioSettings` poll. Each one is written
only after the one before it has been answered and folded into `GpsConfig`,
so `GpsConfig` follows the order the radio applied them, even when the calls
overlap. A call still waiting when the link drops resolves `false` (or rejects,
for the methods that reject) without writing anything, and the next
connection starts with an empty queue. Other custom vars and
the read-only `gps …` CLI helpers are not queued.

## Settings changed on the radio itself

The firmware never pushes setting changes: pressing the GPS button on a
companion's screen changes the radio but sends the app nothing. Re-reading on
connect covers changes made while disconnected; for changes made while
connected, opt in to polling:

```ts
const stop = session.watchRadioSettings({ intervalMs: 30_000 });
// ... later, e.g. when the settings screen closes
stop();
```

It is off unless you subscribe, so a client that never calls it sees no extra
frames. Each tick sends `CMD_GET_CUSTOM_VARS`; `customVars` is emitted on every
reply, but `gpsConfig` only when the value actually changed. All subscribers
share one timer using the shortest requested interval (default 60 s, minimum
10 s). The timer keeps its phase as subscribers come and go: a new
subscription's first poll is due one interval after the last poll on this
connection (at once if that has already passed), not one interval after it
subscribed, so a subscriber that comes and goes often can't hold the poll off.
Ticks are skipped while the handshake or another device sync is running,
the timer stops on disconnect and resumes on reconnect while subscribers
remain. `stop()` may be called more than once.
