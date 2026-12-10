---
title: Messaging
description: Send direct and channel messages and track delivery state via events.
---

The session exposes high-level send methods and surfaces delivery progress
through the `messageState` event. You supply the message id; the session tracks
its lifecycle.

## Direct messages

```ts
// You supply the message id and track state via events:
await session.sendDmText('c:<pubkeyhex>', 'hello', 'msg-1');
```

The message moves through states surfaced via the `messageState` event:

```ts
session.events.on('messageState', (id, state) => updateBubble(id, state));
// 'sending' → 'sent' (RESP_SENT) → 'ack' (PUSH_SEND_CONFIRMED)
```

Need retries? Use `sendDmTextWithRetry`:

```ts
await session.sendDmTextWithRetry('c:<pubkeyhex>', 'are you there?', 'msg-2');
```

`session.stop()` ends a retry in progress: it resolves `ok: false` with error
`session stopped`, the message goes `'failed'`, and no further attempt is
sent, even if the session is started again.

Both refuse text longer than one packet can carry up front, resolving
`ok: false` without writing anything: the firmware caps a DM body at 160 UTF-8
bytes (`Features.MAX_DM_TEXT_BYTES`). Unlike a channel message, no prefix is
added, so the whole 160 bytes is yours. The retry variant fails once, straight
away, rather than spending its attempts. One wrinkle: from attempt 4 on the
firmware appends the attempt number after the text, leaving 158 bytes, so
`sendDmText` with `attempt` above 3 is held to that, and a 159–160-byte text
sent with `sendDmTextWithRetry` gets four attempts instead of five.

They also refuse text containing a control character other than tab, LF or CR
(an ANSI escape, a NUL). Firmware v1.19 and later drops such a DM on arrival
without an ACK, so it would only ever time out. `repeaterSendCli` rejects such
a command for the same reason. Channel text is not checked.

`RESP_SENT` has no correlation id either, so DM sends, CLI sends and repeater
admin requests are paired with it in the order they were written. A send whose
`RESP_SENT` hasn't come within 5 s keeps its place for another 5 s, so a late
reply is dropped there instead of being credited to the next send. If the
reply was lost rather than late, a send made in that window, DM or admin, can
lose its own reply to it and time out too; sends after that are not affected.
For a DM the message just stays `'sending'`, and `sendDmTextWithRetry` retries
it after its per-attempt wait.

## Channel messages

```ts
const { ok, channelHash, timestampUnix } = await session.sendChannelText('ch:General', 'hi all');
```

`sendChannelText` resolves once the radio answers. `ok: true` means the radio
replied `RESP_OK` and queued the packet for transmit. It resolves `ok: false`
when the radio refuses the send (`errorCode` carries the firmware error byte),
never answers (`timedOut: true`), the connection drops before it answers, or the
write fails. Text longer than the radio can carry in one packet is refused up front, without writing anything: the
firmware caps a channel message body at 160 UTF-8 bytes, including the
`"<your node name>: "` prefix it adds, and would otherwise cut the text short
without saying so. `Features.channelTextBudget(nodeName)` returns the bytes
left for your text (`Features.MAX_CHANNEL_TEXT_BYTES` is the 160-byte cap).

The companion protocol has no correlation id on `RESP_OK` / `RESP_ERR`, so the
session pairs each reply with the oldest command still waiting for one. A send
that times out keeps its place for another 5 s, so a reply that arrives late is
dropped there instead of being credited to the next command. If the radio's
reply was lost rather than late, a command sent in that window can lose its own
reply to the timed-out one and time out too; later commands are not affected.

A timed-out send may still have gone on air. It carries `timestampUnix` but no
`channelHash`, and retrying it may post the message twice.

Optionally attribute heard repeater relays back to your message — this emits the
`messagePathHeard` event:

```ts
if (ok && channelHash != null) {
  session.registerChannelSend({ messageId: 'msg-3', channelHash, timestampUnix });
}
```

Pass `timestampUnix` whenever you have it. The radio encrypts that timestamp into
the outgoing packet, so when a relay is heard back the library can decrypt it with
the channel secret and prove which send it belongs to. Omit it and attribution
falls back to a heuristic that cannot reliably tell two sends on the same channel
apart — send twice inside the retention window and relays of the second message
may be credited to the first.

Inbound channel messages carry the routes the radio heard them over in
`meta.paths`, and `meta.timesHeard` counts the receptions: one per path, plus
one for the delivery itself when the message arrived before any RX-log copy
of it could be matched (absent means 1). A route is attached only when the
library can decrypt the copy with the channel secret and confirm it is this
message, so two messages on one channel are never given each other's paths. A
copy that arrives over a longer route after the message was already delivered
(up to a minute later) is merged into the stored message, and the library
emits `messageUpserted` and `messages` again with the updated paths.

## Reading message history

Messages are kept in the in-memory state model, keyed by conversation:

```ts
const messages = session.state.getMessagesForKey('c:<pubkeyhex>');
```

## Deleting messages

`session.state.removeMessage(id)` drops a message from the store and returns
whether it was there. It also **suppresses** the id: later deliveries of it
are dropped without being stored, and `messageUpserted` / `messages` don't
fire for them. That matters because inbound ids are deterministic (a channel
message's id comes from its channel, timestamp, sender name and text; a DM's from its
sender, timestamp and text), so the same message can be delivered again under
the same id — after the radio's seen-packet table wraps on a busy mesh, after
the radio reboots, or when a DM sender retries. Pass `{ suppress: false }` to
only drop the row.

The store is in-memory and starts empty each session, so seed it with the ids
your own storage has deleted before the session starts delivering messages:

```ts
session.state.suppressMessageIds(await db.deletedMessageIds());
session.start();
```

Suppression covers the message only: a suppressed DM from an unknown sender
still records the sender as a placeholder contact. A channel message's id
covers its channel, timestamp and display-name-prefixed text, so two senders
posting the same words in the same second are separate messages and are
deleted separately. Two nodes with the same display name can still collide:
the firmware reports no sender key for a channel message. `Features.channelMessageId(channelKey, timestampUnix, text)`
computes the id, where `text` includes the `"<sender>: "` prefix.

`removeMessage` and `suppressMessageIds` emit nothing — your app made the
change, so it already knows. `suppressedMessageIds()` lists the set and
`unsuppressMessageIds(ids)` lifts entries, e.g. to expire ones old enough that
the message no longer circulates.

See [Events & state](../events-and-state/) for the full list of readers and
events, and the [API reference](../../api/readme/) for exact signatures.
