// Write-order stamps for the companion protocol's immediate replies.
//
// RESP_SENT and RESP_ERR carry no correlation id: the firmware answers each
// command synchronously, in the order the commands arrived, so the only way to
// pair a reply with its request is that order. The session keeps one awaiter
// queue per reply family (the RESP_OK/ERR ack FIFO, typed-reply waiters, the
// admin RESP_SENT FIFO, the DM send FIFO, getContactByKey lookups). Each entry
// takes a stamp from this one per-session counter when it is queued, which is
// immediately before its frame is written. When a RESP_SENT or RESP_ERR could
// belong to more than one queue, the entry with the smallest stamp sent the
// oldest command still waiting for an answer, so it owns the reply. A waiter
// that times out stays queued as a tombstone for a while, on every one of
// these queues, so its late answer is dropped instead of being taken as the
// answer to the next command. One exception: the handshake's GET_CUSTOM_VARS
// probe leaves no tombstone but holds its live slots for its timeout plus the
// tombstone time instead (see the session's GPS_PROBE_GIVE_UP_MS).
//
// A waiter can still leave its queue while its reply may come: its tombstone
// expired, it timed out after a tombstone ahead dropped a reply that may have
// been its own (`replyMaybeTaken`), or the handshake's GPS probe was given up.
// Nothing is left to drop that orphaned reply, so it goes to whichever waiter
// is oldest and looks like that waiter's own. The session counts these
// (ReplyOrderRuntime.orphanedReplies) and, while any may still come, treats no
// RESP_ERR or RESP_SENT as surely in step.

/** Per-session write-order counter. */
export interface ReplyOrderRuntime {
  next: number;
  /** Bumped whenever the RESP_SENT queues (admin sends, DM sends, typed
   *  RESP_SENT waiters) may have credited a RESP_SENT to the wrong waiter, or
   *  lost a waiter without crediting it: a RESP_SENT wait timed out, a tombstone dropped a reply or
   *  expired without one, a RESP_SENT came with no waiter at all, a waiter
   *  was removed without its reply (write failure, teardown), or a RESP_ERR
   *  went to a waiter other than the newest (see {@link errorKeepsQueuesInStep}),
   *  or a RESP_SENT came while an orphaned reply may still come (see
   *  `orphanedReplies`). While it stays put and all three queues have emptied,
   *  every RESP_SENT went to its own send. */
  sentDisturbances: number;
  /** Replies that may still come for commands whose waiter left its queue
   *  without one, with no tombstone left to drop them (see
   *  {@link noteReplyOrphaned}). One of them would be taken as the oldest
   *  waiter's own reply. Counted down by a RESP_OK, RESP_ERR or RESP_SENT no
   *  waiter takes (see {@link noteUnclaimedReply}): with every command that
   *  gets one of those replies holding a waiter, such a reply is an orphaned
   *  one, or the reply an orphaned one displaced. Zeroed when the link goes.
   *  Nothing else counts it down, however long ago the waiter left: nothing
   *  bounds how late a reply can be. */
  orphanedReplies: number;
  /** Typed RESP_SENT waiters (a path discovery's `ctx.request` for RESP_SENT)
   *  still waiting. They take a RESP_SENT ahead of the admin and DM queues
   *  when theirs is the oldest command, so they are a third RESP_SENT queue. */
  typedSentWaiters: number;
  /** Called after each RESP_SENT / RESP_ERR the RESP_SENT queues handle. */
  sentQueueListeners: Set<() => void>;
}

export function createReplyOrderRuntime(): ReplyOrderRuntime {
  return { next: 0, sentDisturbances: 0, orphanedReplies: 0, typedSentWaiters: 0, sentQueueListeners: new Set() };
}

/** The RESP_SENT queues lost track of which reply is whose (see
 *  `sentDisturbances`). */
export function noteSentDisturbance(ctx: { rt: { replyOrder: ReplyOrderRuntime } }): void {
  ctx.rt.replyOrder.sentDisturbances += 1;
}

/** A waiter left its queue without a reply that may still come, and leaves
 *  no tombstone to drop it: its tombstone expired, it timed out marked
 *  `replyMaybeTaken`, or the session gave up on its GPS probe. Count the
 *  orphaned reply (see ReplyOrderRuntime.orphanedReplies). It may yet be
 *  credited to a send, so it is a disturbance too. */
export function noteReplyOrphaned(ctx: { rt: { replyOrder: ReplyOrderRuntime } }): void {
  ctx.rt.replyOrder.orphanedReplies += 1;
  noteSentDisturbance(ctx);
}

/** A RESP_OK, RESP_ERR or RESP_SENT came that no waiter or tombstone takes:
 *  an orphaned reply, or one an orphaned reply displaced, has arrived (see
 *  ReplyOrderRuntime.orphanedReplies). */
export function noteUnclaimedReply(ctx: { rt: { replyOrder: ReplyOrderRuntime } }): void {
  const order = ctx.rt.replyOrder;
  if (order.orphanedReplies > 0) order.orphanedReplies -= 1;
}

/** Whether a RESP_ERR routed to `waiter` is surely its own, and so leaves the
 *  other waiters' credits sound. The firmware answers in order, so when
 *  `waiter` is the newest command written, no reply ahead of it may have been
 *  its own, and no orphaned reply may still come, every older command has a
 *  waiter or tombstone queued ahead of it to take its reply, and the error
 *  can only be `waiter`'s. Otherwise it may be a younger command's, after a
 *  lost reply shifted the queue, or an older command's orphaned one. */
export function errorKeepsQueuesInStep(ctx: { rt: { replyOrder: ReplyOrderRuntime } }, waiter: SentWaiter): boolean {
  return waiter.seq === ctx.rt.replyOrder.next - 1 && !waiter.replyMaybeTaken && ctx.rt.replyOrder.orphanedReplies === 0;
}

/** A RESP_SENT queue handled a RESP_SENT or RESP_ERR: wake its listeners. */
export function notifySentQueues(ctx: { rt: { replyOrder: ReplyOrderRuntime } }): void {
  for (const listener of [...ctx.rt.replyOrder.sentQueueListeners]) listener();
}

/** Take the next write-order stamp. Call it in the same synchronous turn as
 *  the writeFrame() it stamps, so stamp order matches wire order. */
export function nextReplySeq(ctx: { rt: { replyOrder: ReplyOrderRuntime } }): number {
  const seq = ctx.rt.replyOrder.next;
  ctx.rt.replyOrder.next += 1;
  return seq;
}

/** The smallest stamp among queue heads, ignoring empty queues. */
export function oldestSeq(...seqs: Array<number | undefined>): number | undefined {
  let min: number | undefined;
  for (const s of seqs) {
    if (s !== undefined && (min === undefined || s < min)) min = s;
  }
  return min;
}

/** An awaiter on one of the RESP_SENT queues (admin sends, DM sends). Both use
 *  the tombstone scheme of the session's ack FIFO: a waiter whose reply timed
 *  out stays queued as a tombstone that drops the late reply. */
export interface SentWaiter {
  seq: number;
  /** The reply wait timed out; the slot only drops the late reply now. */
  tombstone?: boolean;
  /** A tombstone ahead of this waiter dropped a reply that may have been its
   *  own, so it leaves no tombstone of its own if it times out (see
   *  {@link markNextReplyMaybeTaken}). */
  replyMaybeTaken?: boolean;
}

/** A tombstone just dropped a reply. If the tombstone's own reply was lost
 *  rather than late, the reply it dropped belonged to the next live waiter in
 *  write order, which may sit on any queue that takes that reply: mark that
 *  one `replyMaybeTaken`. The session's noteReplyDropped (FeatureContext)
 *  picks the queues for each reply code, so every tombstone kind marks the
 *  same way. Waiters already marked are skipped (their reply was already
 *  counted as taken), and a tombstone next in line means the dropped reply
 *  was simply late, so nothing is marked.
 *
 *  A marked waiter that times out leaves no tombstone, but an orphaned reply
 *  ({@link noteReplyOrphaned}). Had the dropped reply been only late, the
 *  marked waiter's own would normally follow it at once, before its timeout;
 *  timing out suggests the dropped reply was its own. A tombstone would then
 *  drop the next command's reply. If its own reply comes after all, the
 *  orphan count keeps it from passing as the next command's for sure. */
export function markNextReplyMaybeTaken(...queues: ReadonlyArray<readonly SentWaiter[]>): void {
  let next: SentWaiter | undefined;
  for (const queue of queues) {
    const candidate = queue.find((e) => !e.replyMaybeTaken);
    if (candidate && (next === undefined || candidate.seq < next.seq)) next = candidate;
  }
  if (next && !next.tombstone) next.replyMaybeTaken = true;
}
