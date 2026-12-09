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
`messagePathHeard`, `cliSendState`, `cliUnmatched`, `owner`, `radioSettings`,
`repeaterStatus`, `repeaterTelemetry`, `telemetryPush`,
`telemetrySubscriptionEnded`, `pathLearned`, `deviceIdentity`,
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
`expectReply: false`):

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

## Repeater and sensor login roles

`repeaterLogin` resolves with the role the node granted, and the session keeps
it in `session.admin.getSession(key)`:

```ts
const login = await session.repeaterLogin(key, password);
login.role; // 'admin' | 'readWrite' | 'readOnly' | 'guest'
login.isAdmin; // role === 'admin'
session.admin.getSession(key)?.role; // same value
```

Gate admin-only UI on `role === 'admin'` (or `isAdmin`), not on
`role !== 'guest'`: a read-only or read-write login is neither a guest nor an
admin.

Firmware 1.19 repeaters and sensors accept a third password, `ro.password`,
that logs in read-only. Sensors also gain a guest password. Guest and
read-only logins share one password, so the node keeps them in RAM only and
never saves them to its ACL. A client already saved in the ACL (an admin, say)
keeps its saved role even when it logs in with a shared password. What each
role may do is decided by the firmware, and a refused request gets no reply,
so it times out:

- **Repeater:** `GET_STATUS`, telemetry and neighbours answer any logged-in
  client. The ACL list (`repeaterRequestAcl`) answers admins only.
- **Sensor:** a guest gets base telemetry only (battery voltage and the MCU
  temperature). A login with the shared read-only password gets every reading
  except location (GPS). The GPS cut follows how the client logged in, not its
  role: a client saved in the sensor's ACL with the read-only role still gets
  location, so `role === 'readOnly'` alone doesn't tell you whether GPS will
  come back. The min/max/avg series needs read-only or better, and the ACL list
  needs admin.

On firmware 1.18 and older, `ro.password` doesn't exist: that password gets no
reply, like any wrong password. A 1.18 sensor accepts only the admin password.

### Remote CLI settings

The library has no typed accessors for repeater settings; send them with
`repeaterSendCli`. Firmware 1.19 adds:

| Command | Reply |
| --- | --- |
| `get ro.password` / `set ro.password <pw>` | `> <pw>` / `OK`. `set ro.password` with no value clears it, which turns read-only logins off. |
| `get advert.loc` / `set advert.loc none\|share\|prefs` | `> share` / `OK`. Same policy as `gps advert`, which still works. |
| `gps` and its subcommands (`on`, `off`, `sync`, `diag`, `period`, `firstfix`, …) | These are now part of every build. On a node with no GPS most answer `Error, gps provider not found`. |

The admin, guest and read-only passwords must now differ: setting one to
another's value answers `Error, must differ from …`. Several replies changed
from `ok` / `error` to `OK` / `Error, …`, so match them case-insensitively if you
support both 1.18 and 1.19. On 1.18, `get ro.password` and `get advert.loc`
answer `??: <key>`.

A 1.19 CLI reply can be up to 162 bytes on the air, counting any reflected
`XX|` prefix (1.18 allowed 160). The node's reply buffer holds one more byte,
but a 163-byte reply doesn't fit in a packet, so the node sends nothing and the
command times out. The library has no length limit on CLI replies. The
companion radio does cut each contact message to fit its 176-byte frame,
though, which leaves 160 bytes for the text, so the last bytes of a
maximum-length reply may never reach the app.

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

Firmware 1.19 sets `ERR_EVENT.DIAG1` when it drops a CLI line or text message
that isn't valid UTF-8, contains a control character other than tab, newline
or carriage return, or has non-zero padding. The flag stays set until the node
reboots or an admin sends the `clear stats` CLI command.

`Direct dups` and `Flood dups` are 16-bit fields. Firmware 1.19 caps them at
65535, so 65535 means "65535 or more". Older firmware let them wrap past 65535
back to zero, so a small value from a pre-1.19 node may have wrapped.

## What the session can do

Beyond messaging, the session covers contacts & paths (`getContactByKey`,
`setContactPath`, `addContactToRadio`, `setContactFavourite`,
`setContactTelemetryPerms`, …), channels (`setChannel`, `pickFreeSlot`,
`deriveSecret`, …), radio/device settings (`setRadioParams`, `setAdvertName`,
`setGpsConfig`, `requestCustomVars`, `setCustomVar`, `reboot`, …), time
(`getDeviceTime` / `setDeviceTime` / `syncDeviceTime`), device admin & signing
(`exportPrivateKey`, `setDevicePin`, `factoryReset`, `signData`), path
diagnostics & raw frames (`sendPathDiscoveryReq`, `sendRawData`, …), and
repeater administration (`repeaterLogin`, `repeaterSendCli`, `repeaterTracePath`,
`sendStatusReq`, `sendTelemetryReq`, `sendBinaryRequest`, …), telemetry
subscriptions (`subscribeTelemetry`, `unsubscribeTelemetry`; see
[Telemetry subscriptions](../telemetry-subscriptions/)), and the radio's own
telemetry (`requestSelfTelemetry`).

See the [API reference](../../api/readme/) for the complete, typed surface.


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
10 s). Ticks are skipped while the handshake or another device sync is running,
the timer stops on disconnect and resumes on reconnect while subscribers
remain. `stop()` may be called more than once.
