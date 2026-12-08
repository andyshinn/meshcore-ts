---
title: Telemetry subscriptions
description: Have a repeater or sensor push its telemetry when a reading changes, instead of polling it.
---

A repeater (firmware 1.19 and later) or a sensor (1.18 and later) can push
its telemetry to you when a reading changes, so you don't have to poll it with
`sendTelemetryReq`. You subscribe with the values to watch and how much each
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
node would refuse. Thresholds are rounded to the firmware's resolution
(0.01 V, 0.1 °C, …).

The first push usually comes within a minute: the node compares against a
zeroed snapshot at first. A push carries the whole telemetry reading, not
just the watched values. Like `repeaterTelemetry`, `fields` is decoded
CayenneLPP. On a 1.19 sensor, `LPP_TYPE.GPS` with a `delta` in metres asks
for a push when the node moves further than that. Repeaters, and older
sensors, have no movement detection.

Each push reaches the radio with only a 4-byte push tag, not the sender's
key. The session picks a random tag for each node, so subscriptions to
several nodes at once each report under their own `contactKey`.

## When it fails

- **The node never answers.** A guest login, or a repeater older than 1.19,
  silently ignores the request, so `subscribeTelemetry` rejects with a
  timeout.
- **`Errors.TelemetrySubscribeRefusedError`**: the node answered with a
  lifetime of 0. Pushes go out under a flood-scope region, so the node needs a
  default region (`region default <name>`) unless your request arrived with a
  scope. A 1.19 sensor also refuses GPS movement alerts to a shared read-only
  login.
- **A push lands as a login or status reply.** The companion matches a
  pending login or `GET_STATUS` reply by the node's 4-byte key prefix only
  (companion `MyMesh.cpp` `onContactResponse`), not by tag. A push from that
  node while one is pending is delivered as that reply instead of a
  `telemetryPush`: a failed login, or a status response holding the push
  bytes. Avoid logging in again or polling status on a node while it is
  pushing.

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

## Unsubscribe and disconnects

```ts
await session.unsubscribeTelemetry(key);
```

Once the node acknowledges, the session stops routing the tag and emits
`telemetrySubscriptionEnded` with `reason: 'unsubscribed'`. The request goes
out even when the session tracks no subscription, so you can stop one left
over from an earlier connection.

Subscriptions belong to one connection, like logins. When the link drops or
the session stops, every subscription ends with `reason: 'disconnected'`.
The node keeps pushing until its expiry, but the session no longer knows the
tag, so log in and subscribe again after reconnecting.

`session.getTelemetrySubscription(key)` and `session.getTelemetrySubscriptions()`
return what the session is tracking.

## Wire format

For building the requests yourself, `Protocol` has `buildSubscribeReqData`,
`buildUnsubscribeReqData`, `parseSubscribeResponse`, `parseTelemetryPush` and
`encodeTelemetryMinDeltas`. Send the request data with `sendBinaryRequest`.
A push arrives as an unmatched `PUSH_BINARY_RESPONSE`:
`[push tag u32][node timestamp u32][CayenneLPP]`.
