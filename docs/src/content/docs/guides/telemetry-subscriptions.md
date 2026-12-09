---
title: Telemetry subscriptions
description: Have a repeater or sensor push its telemetry when a reading changes, instead of polling it.
---

A repeater on firmware 1.19 or later, or a sensor (1.18 or later), can push
its telemetry to you whenever a reading moves by more than an amount you
choose. You subscribe once; the node re-reads its sensors every 60 seconds and
sends you a push each time a watched value has changed enough since the last
push. The subscription lasts until it expires or you unsubscribe.

## Subscribe

You need a login on the node with the read-only role or better (admin,
read-write, or the 1.19 read-only password). A guest login is not enough.
The login's role is in `session.admin.getSession(key)?.role`; anything but
`'guest'` may subscribe.

```ts
import { Protocol } from '@andyshinn/meshcore-ts';

await session.repeaterLogin(key, 'password');

const res = await session.subscribeTelemetry(key, {
  minDeltas: [
    { channel: 1, type: Protocol.LPP_TYPE.VOLTAGE, minDelta: 0.05 },    // battery, volts
    { channel: 2, type: Protocol.LPP_TYPE.TEMPERATURE, minDelta: 0.5 }, // °C
  ],
  timeoutSecs: 3600, // default; a 1.19 repeater grants at most 3600
});

if (res.granted) {
  console.log(`pushing in region ${res.scope} for ${res.expirySecs}s`);
} else {
  console.log('the node refused');
}
```

The node answers in one of three ways:

- **Granted.** `expirySecs` is how long the subscription runs (a repeater clamps
  it to 3600 s; a sensor doesn't). `scope` is the flood-scope region the node
  pushes in. `expiresAt` is that moment on your own clock.
- **Refused** (`granted: false`). The node has no region to push in (it has no
  default region and the request didn't arrive in one), or it rejected the
  deltas.
- **No reply.** The promise rejects after the reply timeout (default 20 s,
  `replyTimeoutMs`). Firmware before 1.19 on a repeater, a guest login, no
  login at all, or a node out of reach all end this way. The firmware gives no
  way to tell these apart.

A node keeps one subscription per client. Subscribing again to the same node
renews or replaces it. A refused renewal doesn't end a running subscription:
the node keeps the old expiry, scope and deltas, but it has already switched
to the refused request's push tag, so the library follows the new tag
(`getTelemetrySubscription(key).pushTag` reports it). When renewals overlap,
the library orders the answers by when you sent the requests, as the node
does, not by when the answers arrive.

## Receive pushes

Each push arrives as a `telemetryPush` event:

```ts
session.events.on('telemetryPush', (push) => {
  // push.contactKey   who sent it
  // push.timestamp    the node's clock when it read the values (unix seconds)
  // push.fields       decoded CayenneLPP, the same shape as repeaterTelemetry
  // push.pushTag      the subscription's tag
  render(push.contactKey, push.fields);
});
```

A push carries the node's whole telemetry, not only the value that changed.
Don't count on a push right after you subscribe. The node's first read
compares against the values it last pushed to you, or against zeros if it
never has, using the same delta check as every later read. A battery voltage
usually differs from zero by more than the delta, so it pushes; a switch that
stays at 0 never does, and a renewal pushes only if something moved since the
last push. For a starting reading, call `sendTelemetryReq`. Replies to your own `sendTelemetryReq` still
arrive as `repeaterTelemetry`, not as pushes.

## Choosing min deltas

Each entry names an LPP `channel`, a `type` (see `Protocol.LPP_TYPE`) and a
`minDelta`. The node pushes when the reading moves **more than** `minDelta`
from the value it last pushed. `minDelta: 0` pushes on any change. The node
stores the delta truncated to the reading's resolution (so `0.6` on a
`SWITCH` becomes `0`, and any change pushes).

`minDelta` is in the reading's own units, at the node's resolution:

| Type | Unit | Resolution | Bytes used |
| --- | --- | --- | --- |
| `VOLTAGE` | V | 0.01 | 4 |
| `TEMPERATURE` | °C | 0.1 | 4 |
| `BAROMETRIC_PRESSURE` | hPa | 0.1 | 4 |
| `CURRENT` | A | 0.001 | 4 |
| `ALTITUDE`, `POWER`, `LUMINOSITY`, `CONCENTRATION`, `DIRECTION` | own unit | 1 | 4 |
| `PRESENCE`, `PERCENTAGE`, `SWITCH`, `DIGITAL_INPUT` | own unit | 1 | 3 |
| `DISTANCE`, `ENERGY` | m, kWh | 0.001 | 6 |
| `GPS` (sensors, 1.19+) | metres moved | 0.001 | 11 |

The node has room for **14 bytes** of deltas: for example three 2-byte
readings (12 bytes), or one GPS delta plus one 1-byte reading. The library
rejects a list that doesn't fit, a negative delta, and multi-axis types
(accelerometer, gyrometer) with a `RangeError` before anything is sent.
`Protocol.encodeTelemetryMinDeltas` gives you the encoded bytes if you want to
check a list up front.

**GPS movement.** On a 1.19 sensor, a `GPS` delta is a distance in metres: the
sensor pushes when it has moved further than that from where it was at the
last push. A sensor refuses a GPS delta from a shared login (guest or
read-only password), and pushes to a shared login never include the location.
A repeater doesn't treat GPS specially, so don't send it a GPS delta.

**Humidity.** The firmware compares readings with its own field sizes, and
uses 2 bytes for relative humidity where the telemetry encodes it in 1. A
humidity delta, and any reading that comes after a humidity reading in the
node's telemetry, is compared against misread values. This is a firmware
quirk.

## Ending a subscription

```ts
await session.unsubscribeTelemetry(key);
```

The library stops routing pushes for that node at once, so a push still in
flight is dropped, and then waits for the node to confirm.

The library tracks each granted subscription (`getTelemetrySubscription(key)`,
`getTelemetrySubscriptions()`) and tells you when it stops with
`telemetrySubscriptionEnded`:

| `reason` | When |
| --- | --- |
| `'expired'` | The granted time ran out (plus `Models.TELEMETRY_PUSH_GRACE_MS`, 60 s, for a last push still crossing the mesh). |
| `'unsubscribed'` | You called `unsubscribeTelemetry`. |
| `'stopped'` | You called `session.stop()`. The node keeps pushing until it expires; those pushes are ignored. |

To keep a subscription going, subscribe again before `expiresAt`. A renewal
doesn't fire `telemetrySubscriptionEnded`.

Subscriptions survive a transport disconnect. The node keeps pushing while
you're away, but the radio can't hand you those pushes until you reconnect, so
the ones sent in the meantime are lost.

## Logging in to, or asking the status of, a subscribed node

The companion firmware checks whether a reply is the answer to a pending
login by the sender alone, before it looks at the tag. So if a node you're
subscribed to pushes telemetry while a `repeaterLogin` to that same node is
waiting, the companion takes the push for the login reply. Usually that
reports a failed login (the `repeaterLogin` promise rejects), and the real
login reply then arrives as an unmatched frame and is dropped. The library
can't see or undo this. If a login to a subscribed node fails, retry it; to
avoid it, log in before subscribing, or right after a push (the node reads
once a minute).

`sendStatusReq` has the same problem. The companion also matches a status
reply by the sender alone (the legacy scheme), right after the login check.
A push that arrives while a status request to that node is pending is
reported as a `repeaterStatus` event whose fields are the push's telemetry
bytes read as status, and the subscription never sees that push. The real
status reply then arrives unmatched; the library still matches it by its
request tag and emits a second, correct `repeaterStatus`. To avoid the bogus one, request
status right after a push.

Push tag `0` is reserved: the companion compares every reply's tag with its
idle telemetry-request slot, which is `0`, so a push tagged `0` would surface
as a `repeaterTelemetry` reply instead. `subscribeTelemetry` rejects it and
never picks it.

## Low-level pieces

`Protocol.buildSubscribeReqData`, `buildUnsubscribeReqData`,
`parseSubscribeReply` and `parseTelemetryPush` build and parse the raw request
and reply bodies, for use with `session.sendBinaryRequest`. The session
methods above handle the bookkeeping for you. Pushes reach the app as
unmatched `PUSH_BINARY_RESPONSE` frames, and their push tag is the only way to
tell which node sent one.

The radio tags its own requests with its clock time, and binary and anon
replies arrive with the same opcode as pushes. To keep the two apart, the library
picks push tags on the far side of the 32-bit space from the radio's clock
(read from the tags of its recent requests, else the host clock), and
`subscribeTelemetry` rejects a custom `pushTag` within 2^29 seconds (about 17
years, `Features.PUSH_TAG_MIN_CLOCK_DISTANCE`) of it. A request waiting on a
tag always gets the frame first. The remaining limit: if the radio's clock
jumps by decades onto a live push tag, a push could be taken for that
request's reply. The library logs a warning when a request tag equals a live
push tag. Trace replies use a different opcode and never mix with pushes.
