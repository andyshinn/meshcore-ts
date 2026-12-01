import type { MessageMeta } from './types';

/** `hops` / `direct` for an inbound message from the firmware path_len byte of
 *  a DM or channel-message frame. The firmware writes 0xFF for a non-flood
 *  (direct-routed) arrival, whose path was consumed in transit, so there is no
 *  hop count; otherwise the packed flood path_len (bits 0..5 hop count, bits
 *  6..7 hashSize-1). 0xFF is checked before masking so it can't read as 63
 *  hops, and the result never carries both fields. */
export function routingFromPathLen(pathLen: number): Pick<MessageMeta, 'hops' | 'direct'> {
  return pathLen === 0xff ? { direct: true } : { hops: pathLen & 0x3f };
}

/** Meta to hand upsertMessage for a re-delivery of an already-stored inbound
 *  message (a DM retry, or a channel message received again). upsertMessage
 *  spreads the incoming meta over the stored one, which on its own would mix
 *  receptions: a flood first arrival `{hops: 3}` plus a direct re-delivery
 *  `{direct: true}` would claim both. So:
 *  - `hops` / `direct` describe the first reception: the stored row's values
 *    win and the re-delivery's are dropped, so a row never carries both.
 *  - `paths` is the union of every copy's routes (upsertMessage dedupes by id).
 *  - `snr` is the newest copy's, and `timesHeard` is bumped, as for any merge. */
export function firstReceptionMeta(stored: MessageMeta | undefined, incoming: MessageMeta): MessageMeta {
  const { hops, direct, ...rest } = incoming;
  // Every stored inbound row has one of the two; fall back to the incoming
  // copy's only if the stored row somehow has neither.
  const first = stored?.direct === true || stored?.hops != null ? stored : { hops, direct };
  return {
    ...rest,
    ...(first.direct === true ? { direct: true } : first.hops != null ? { hops: first.hops } : {}),
  };
}
