---
title: Telemetry subscriptions
description: Have a repeater or sensor push its telemetry when a reading changes, instead of polling it.
---

A repeater (firmware 1.19 and later) or a sensor (1.18 and later) can push
its telemetry to you when a reading changes, so you don't have to poll it with
`sendTelemetryReq`. The companion radio needs firmware 1.18 or later too:
older companions throw pushes away (see [When it fails](#when-it-fails)). You subscribe with the values to watch and how much each
must change; the node checks its sensors once a minute and sends a push when
any watched value has moved by more than its threshold since the last push.

## Subscribe

Log in first with the read-only role or higher (an admin password, or a
read-only ACL entry or password). Then:

```ts
import { Protocol } from '@andyshinn/meshcore-ts';

const { LPP_TYPE, TELEM_CHANNEL_SELF } = Protocol;

await session.repeaterLogin(key, 'password');

session.events.on('telemetryPush', (push) => {
  // push.contactKey, push.timestamp (the node's clock, unix seconds), push.fields
  for (const f of push.fields) console.log(push.contactKey, f.channel, f.name, f.value, f.unit);
});

const sub = await session.subscribeTelemetry(key, {
  minDeltas: [
    { channel: TELEM_CHANNEL_SELF, type: LPP_TYPE.VOLTAGE, delta: 0.05 }, // battery, 50 mV
    { channel: 2, type: LPP_TYPE.TEMPERATURE, delta: 0.5 }, // a sensor on channel 2, 0.5 °C
  ],
});
// sub.grantedSecs, sub.expiresAt, sub.scopeName
```

`minDeltas` entries are `{ channel, type, delta }`: the CayenneLPP channel
(`1` is the node itself), the LPP type id (`Protocol.LPP_TYPE`), and the
smallest change that triggers a push, in the type's unit. The node accepts 3
to 14 bytes of thresholds. Most types take 4 bytes, so you can watch three
values; `subscribeTelemetry` throws `RangeError` before sending anything the
node would refuse. Thresholds are truncated to the firmware's resolution
(0.01 V, 0.1 °C, …), as the firmware does, so a reading that moves by more
than your threshold still pushes: a `delta` of 0.6 on a switch is sent as 0,
and its 0 → 1 change pushes. `timeoutSecs` must be at least 1: a node handed 0
replaces its subscription with one that has already expired, then answers as
if it had refused.

A refused SUBSCRIBE still replaces the node's push tag (the firmware stores
it before checking the request), so a lease the node held for you, say from
before a reconnect, keeps pushing under the refused request's tag. The
session keeps routing that tag, so those pushes still arrive as
`telemetryPush` events with no tracked subscription, and subscribing again
reuses it.

### Readings the node can't watch

As of firmware 1.19, the node's threshold check misreads four LPP types.
It sizes two of them differently from the reading it looks them up in
(`LPPDataHelpers.h` `getDataSize`):

- **Relative humidity** (`LPP_TYPE.RELATIVE_HUMIDITY`) is 1 byte in the
  reading but 2 bytes to the check, so a humidity threshold can't hold: a
  0.5 % step looks like a change of 25.6.
- **Polyline** (type 240) has a variable length in the reading but a fixed
  8 bytes to the check.

The other two are three-axis values:

- **Accelerometer** (`LPP_TYPE.ACCELEROMETER`) and **gyrometer**
  (`LPP_TYPE.GYROMETER`) are 6 bytes (X, Y, Z), but the check reads them
  through a 32-bit value (`LPPData::getFloat`). The X axis is shifted out and
  Y and Z are read as one number, so a change on X alone never triggers a
  push.

`subscribeTelemetry` and `encodeTelemetryMinDeltas` reject all four with
`RangeError` (`Protocol.LPP_TYPES_UNWATCHABLE`). Watch out for them in the
node's reading, too: the node walks its reading record by record, and steps
one byte too far past a humidity record. Every value it reports **after** a
humidity reading is then never found, so thresholds on those values never
trigger. On a BME280 or BME680 that is everything after temperature on its
channel (pressure, altitude, gas) and every later channel. The node's own
values on channel 1 (`TELEM_CHANNEL_SELF`) come first and are not affected.
Check the order with `sendTelemetryReq` before you rely on a threshold.

The first push usually comes within a minute: the node compares against a
zeroed snapshot at first. That first check is the same strict comparison as
later ones, so a subscription whose watched values all stay within their
thresholds of 0 (a switch that stays off) gets no push at all, and a renewal
keeps the node's last snapshot rather than starting over. A push carries the whole telemetry reading, not
just the watched values. Like `repeaterTelemetry`, `fields` is decoded
CayenneLPP. On a 1.19 sensor, `LPP_TYPE.GPS` with a `delta` in metres asks
for a push when the node moves further than that. Repeaters, and older
sensors, have no movement detection.

Each push reaches the radio with only a 4-byte push tag, not the sender's
key. The session picks a random tag for each node, so subscriptions to
several nodes at once each report under their own `contactKey`.

The session sends subscribe, renew and unsubscribe requests to one node one
at a time. A request waits until the previous one's reply has arrived or
timed out. The node keeps only the last subscription it accepted, so this
keeps the session's record in step with the node's. If you call
`subscribeTelemetry` twice in a row, the second call goes out after the first
one's reply. Requests to different nodes don't wait for each other.

## When it fails

- **`Errors.TelemetryPushesUnsupportedError`**: the companion radio reports
  firmware ver code 13 or lower (before 1.18). A push is a reply no request
  is waiting for, and companions only hand those to the app from 1.18 on;
  older ones drop them. The node would grant the subscription and push for
  up to an hour into nothing, so `subscribeTelemetry` rejects before sending
  anything. `firmwareVerCode` is what the radio reported. The check uses the
  `DEVICE_INFO` read on the current connection; before that is read (ver
  code 0) the request goes out. `unsubscribeTelemetry` isn't affected: its
  reply is the one the companion is waiting for, which older companions
  deliver.
- **`Errors.TelemetryNoReplyError`**: the node never answered within
  `replyTimeoutMs` (`request` says whether it was a `'subscribe'` or an
  `'unsubscribe'`). A guest login, a repeater older than 1.19 and a sensor
  older than 1.18 all silently ignore the request, and a lost packet looks
  the same. The login reply's firmware level didn't change in 1.19, so the
  session can't tell these apart; word it as "no reply" (the node may not
  support subscriptions, or this login may not be allowed them) rather than
  retrying in a loop. Other failures keep their own errors: `ProtocolError`
  when the radio refuses to send, an Error when the radio never confirms the
  send, the abort reason, or the disconnect reason.
- **`Errors.TelemetrySubscribeRefusedError`**: the node answered with a
  lifetime of 0. Pushes go out under a flood-scope region, so the node needs a
  default region (`region default <name>`) unless your request arrived with a
  scope. A 1.19 sensor also refuses GPS movement alerts to a login with its
  shared read-only password, and leaves location out of that login's pushes.
  A client saved in the sensor's ACL as read-only is not restricted this way
  (see [login roles](../events-and-state/#repeater-and-sensor-login-roles)).
- **A push or subscription reply lands as a login reply.** The companion
  matches a pending login reply by the node's 4-byte key prefix only
  (companion `MyMesh.cpp` `onContactResponse`), not by tag. If the node sends
  a push, or answers a SUBSCRIBE or UNSUBSCRIBE, while a login to it is
  pending, the companion delivers it as the login reply. The radio then stops
  waiting for the real reply, so the login fails:
  - Usually it becomes a failed login.
  - When the byte after its tag is 0, it becomes a *successful* login. That
    happens when a push timestamp's low byte is 0, when a granted lifetime's
    low byte is 0 (256 s, 512 s, …), and on every UNSUBSCRIBE reply. Its
    permissions byte comes from the payload, so a push can claim admin. Its
    tag (the push tag, or the request's tag) sits where a real reply has the
    node's clock. The session recognises its own tags there and rejects the
    login with `Errors.TelemetryPushAsLoginError` (`kind` is `'push'`,
    `'subscribe'` or `'unsubscribe'`); log in again. An UNSUBSCRIBE reply
    taken this way still completes the `unsubscribeTelemetry` call. A
    SUBSCRIBE reply can't be recovered, so that call rejects with
    `Errors.TelemetryNoReplyError`.
  - The session keeps recognising a push tag for 5 minutes after it stops
    routing it (after an unsubscribe), and until the node's lease ends plus
    5 minutes after a disconnect. It recognises a request's tag while it
    waits for the reply, and for 5 minutes after the wait gives up. After
    the app restarts, it recognises the old push tags only if you carry
    them over (see [across an app restart](#across-an-app-restart)).
  - The session learns a request's tag from the radio's `RESP_SENT`, which
    it matches to requests by order alone. When that `RESP_SENT` is lost or
    late, or may have been matched to the wrong request, the session can't
    be sure of the tag. Until it is, `repeaterLogin` to that node waits
    before sending the login, for at most 20 s
    (`Models.ADMIN_REPLY_TIMEOUT_MS`) after the request went out, so the
    node's reply arrives while no login is pending. The login is never
    refused for this, only delayed, and never by more than 20 s. Usually
    the delay is just the moment until the radio has answered every send
    still waiting for its `RESP_SENT` (path discoveries included). It lasts the full 20 s when any
    `RESP_SENT` went missing or came late meanwhile, when an earlier
    command's reply may still come after the session stopped waiting for
    it (until a reply no command waits for arrives, or the link drops), or when the radio
    refused the request (`RESP_ERR`), since that error may be another
    command's, even an older one's that came late. A disconnect or
    `stop()` while it waits rejects the login.
  - The session can't catch every case. A push or reply that arrives after
    those windows, or after the app restarts without the saved leases,
    isn't recognised. Neither is a
    reply to a request of uncertain tag that arrives once the login has
    stopped waiting, nor one whose `RESP_SENT` was matched wrongly without
    the session noticing (a `RESP_SENT` written before a reconnect, or one
    for a command the session didn't send). A few
    pushes match the legacy 8-byte login reply, which carries no tag. In the
    rare case that the node's clock equals one of those tags, a real login
    is rejected; log in again.

  Avoid logging in again on a node while it is pushing or a subscribe or
  unsubscribe to it is in flight.

  Status requests aren't affected. The companion has the same key-prefix
  match for `CMD_SEND_STATUS_REQ`, so `sendStatusReq` sends `GET_STATUS` as a
  binary request instead (the same bytes on the air), whose reply the
  companion matches by tag. A push that arrives first still reaches
  `telemetryPush`.

## Expiry and renewal

A subscription lasts the time the node grants: up to 1 hour on a repeater
(`timeoutSecs` defaults to 3600 and is capped there), whatever you ask on a
sensor. When it runs out, the node stops pushing and the session emits
`telemetrySubscriptionEnded` with `reason: 'expired'`.

The session does not renew unless you ask. A renewal is a mesh request that
costs airtime on every hop, and only your app knows whether anyone is still
watching. To keep a subscription alive:

```ts
await session.subscribeTelemetry(key, { minDeltas, autoRenew: true });
```

With `autoRenew`, the session re-subscribes shortly before expiry (20 % of
the granted time, at most 5 minutes early), with the same push tag, so pushes
keep flowing. A failed renewal is retried every 30 s while time remains. If
the subscription still lapses, `telemetrySubscriptionEnded` fires with
`reason: 'expired'` and the last renewal's `error`. Calling
`subscribeTelemetry` again on the same node does the same thing by hand, and
can change the thresholds.

The session counts each lease from when it sent the request, not from when
the reply arrived. The node starts its lease when it applies the request,
which is never earlier, so the session's `expiresAt` never runs past the
node's and a renewal goes out before the node's lease ends, however slow the
reply was.

While a subscribe or renewal to the node is waiting for its reply, the
session holds back `'expired'`. The node may have applied a renewal just
before the old grant ran out, with its reply arriving just after. If the
reply extends the subscription, nothing ends. If the request fails, the
subscription ends then. The reply wait is bounded by `replyTimeoutMs` (a number of ms from 0 to
2147483647; anything else, such as `NaN`, rejects with `RangeError` before
the request is queued). An
unsubscribe in flight, or a subscribe still queued behind one, doesn't hold
back `'expired'`.

### Renewing under your app's lock

A renewal is a mesh request like any other. The companion matches a
pending login or status reply by the node's key prefix alone, so the reply
to a renewal sent while your app is logging in to the node or polling its
status can be taken for that reply (see above). If your app serialises its mesh requests behind a
lock, pass that lock as `autoRenew: { acquire }` instead of `true`:

```ts
await session.subscribeTelemetry(key, {
  minDeltas,
  autoRenew: {
    // Resolve a release function once your lock is held.
    acquire: ({ contactKey, signal }) => meshLock.acquire({ signal }),
  },
});
```

Before each renewal, retries included, the session calls `acquire` and
waits. Once it resolves, the session sends the renewal, waits for the reply
(or `replyTimeoutMs`), then calls the release function. Take the lock
around your own subscribe and unsubscribe calls too if you like: the
renewal takes the lock before it queues behind other requests to the node,
so the two can't wait on each other.

`signal` aborts when the renewal is no longer wanted: the subscription
expired, was replaced or unsubscribed, or the link dropped. Stop waiting
then if your lock supports it. If `acquire` resolves anyway, the session
releases the lock at once and sends nothing. A rejection, or a value that
isn't a function, counts as a failed renewal: it is retried in 30 s while
time remains, and an `'expired'` end carries its message as `error`.
Nothing holds back expiry while the renewal waits for your lock, so a lock
held past the end of the lease lets the subscription expire. `acquire` is
called with the `autoRenew` object as `this`; anything other than a
function there rejects `subscribeTelemetry` with `TypeError` before
sending. `getTelemetrySubscription()` reports `autoRenew: true` either way.

## Unsubscribe and disconnects

```ts
await session.unsubscribeTelemetry(key);
```

Auto-renewal stops when the request goes out. Once the node acknowledges,
the session stops routing the tag and emits `telemetrySubscriptionEnded` with
`reason: 'unsubscribed'`. If you abort the `signal` before the request goes
out, nothing changes. The request goes out even when the session tracks no
subscription, so you can stop one left over from an earlier connection.

Subscriptions belong to one connection, like logins. When the link drops or
the session stops, every subscription ends with `reason: 'disconnected'`.
A `subscribeTelemetry` or `unsubscribeTelemetry` call still in progress
rejects with the disconnect reason. This holds even if the node's grant
arrived in the same moment, so nothing from the old connection is installed.
The node keeps pushing until its expiry, but the session no longer routes the
tag, so log in and subscribe again after reconnecting.

After `stop()`, or while no radio is connected, `subscribeTelemetry` and
`unsubscribeTelemetry` reject with an Error before sending anything.

### Across an app restart

The node keeps a lease (up to 1 hour on a repeater) after your app exits,
and keeps pushing under its push tag. A new process doesn't know that tag,
so it can't recognise such a push when the radio delivers it as a login
reply (see [when it fails](#when-it-fails)): a login with the wrong password
can even succeed. To carry the tags over, save
`session.getTelemetryPushLeases()` before exiting and hand it to
`guardTelemetryPushLeases` in the next session, before logging in:

```ts
// On exit (after stop() works too):
await db.saveTelemetryLeases(session.getTelemetryPushLeases());

// At startup:
session.guardTelemetryPushLeases(await db.loadTelemetryLeases());
session.start();
```

Each lease is plain JSON: `{ contactKey, pushTagHex, leaseEndsAt }`, with
`leaseEndsAt` when (wall-clock ms) the node's lease on the tag ends. It
lists live subscriptions, ones that expired in the last 5 minutes, leases a
subscribe may have started without its grant arriving, and tags the session
still guards (after a disconnect, an unsubscribe, or an earlier
`guardTelemetryPushLeases`), so saving and loading on every run carries a
lease across several restarts.

The new session guards each tag until its lease ends, plus 5 minutes, as it
does its own after a disconnect, and skips leases already over. It doesn't
route them, so the old lease's pushes don't fire `telemetryPush`; subscribe
again for that. A new subscription never picks a guarded tag. To stop the
old lease instead, log in and call `unsubscribeTelemetry`: the node keeps
one subscription per client, so that ends the old lease too, and the session
then guards its tag for only 5 more minutes. `guardTelemetryPushLeases`
throws `RangeError`, applying nothing, when an entry is malformed (a
`pushTagHex` must be a push tag: 8 hex digits, bit 31 set).

`session.getTelemetrySubscription(key)` and `session.getTelemetrySubscriptions()`
return what the session is tracking.

## Wire format

For building the requests yourself, `Protocol` has `buildSubscribeReqData`,
`buildUnsubscribeReqData`, `parseSubscribeResponse`, `parseTelemetryPush` and
`encodeTelemetryMinDeltas`. Send the request data with `sendBinaryRequest`.
A push arrives as an unmatched `PUSH_BINARY_RESPONSE`:
`[push tag u32][node timestamp u32][CayenneLPP]`.
