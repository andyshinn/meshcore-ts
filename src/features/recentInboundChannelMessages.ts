// Side-channel buffer of recently DELIVERED inbound channel messages.
//
// An inbound channel message gets its paths once, when RESP_CHANNEL_MSG_RECV
// is handled: `MeshObservations.consumeMatching` hands over every
// PUSH_CODE_LOG_RX_DATA (0x88) observation that arrived before the client
// pulled the message off the radio. A copy that travelled a longer route
// usually lands after that, and the firmware never surfaces a second
// RESP_CHANNEL_MSG_RECV for it (the flood is deduped on the radio). Without
// this buffer the late 0x88 frame matched nothing and the message kept a
// single path forever.
//
// Each delivered message is remembered for a short window. A later
// observation is merged into it when it is provably the same packet:
//
// 1. Payload fingerprint. Flood relays forward the encrypted payload
//    unchanged, so every copy of one message shares `payloadFingerprint`.
//    When the message was delivered with at least one observation, its
//    fingerprint is known and the match is exact.
//
// 2. Plaintext (fallback). When the message was delivered without any
//    observation (none landed in time, so no fingerprint is known), the late
//    observation is MAC-verified and decrypted with the channel secret and
//    matched on the sender's timestamp plus the full body. A hit locks the
//    fingerprint so later copies take the cheap path.
//
// Zero-hop observations are still accepted here, unlike PendingChannelSends:
// a direct copy of somebody else's message is a genuine reception.

import { Buffer } from 'node:buffer';
import type { MeshObservation } from '../model/meshObservations';
import { buildPath, channelHashOf } from '../model/paths';
import type { SessionState } from '../model/state/model';
import type { Message } from '../model/types';
import type { MeshCoreEvents } from '../ports/events';
import { decryptGrpTxt } from '../protocol/channelCrypto';

/** How long a delivered message keeps accepting late copies. Matches the
 *  MeshObservations TTL — a flood's long tail settles well inside it. */
const TTL_MS = 60_000;
const CAP = 64;

export interface DeliveredInboundChannelMessage {
  messageId: string;
  channelKey: string;
  channelHash: number;
  /** Sender name parsed from the body prefix, used to label path origins. */
  senderName: string | null;
  /** UNIX seconds the originating node stamped into the packet. */
  timestampUnix: number;
  /** Full decrypted body, including the "name: " prefix. */
  body: string;
  deliveredAt: number;
  /** Payload fingerprint of the packet, or null when it was delivered without
   *  any matching observation. */
  fingerprint: string | null;
}

export class RecentInboundChannelMessages {
  private readonly buf: DeliveredInboundChannelMessage[] = [];

  private evict(now: number): void {
    for (let i = this.buf.length - 1; i >= 0; i -= 1) {
      if (now - this.buf[i].deliveredAt > TTL_MS) this.buf.splice(i, 1);
    }
    while (this.buf.length > CAP) this.buf.shift();
  }

  register(entry: DeliveredInboundChannelMessage): void {
    this.evict(entry.deliveredAt);
    // A re-delivery of the same message id replaces the old entry, keeping a
    // fingerprint the old one had learned.
    const idx = this.buf.findIndex((e) => e.messageId === entry.messageId);
    if (idx >= 0) {
      const prev = this.buf[idx];
      this.buf.splice(idx, 1);
      this.buf.push({ ...entry, fingerprint: entry.fingerprint ?? prev.fingerprint });
      return;
    }
    this.buf.push(entry);
  }

  /** Return the delivered message this observation is a late copy of, or null.
   *  `channelSecrets` enables the plaintext fallback for entries delivered
   *  without a fingerprint. */
  matchObservation(
    obs: MeshObservation,
    channelSecrets?: string | readonly string[] | null,
  ): DeliveredInboundChannelMessage | null {
    this.evict(obs.recordedAt);
    const candidates = this.buf.filter((e) => e.channelHash === obs.channelHash);
    if (candidates.length === 0) return null;

    for (const entry of candidates) {
      if (entry.fingerprint === obs.payloadFingerprint) return entry;
    }

    // Entries with a known fingerprint that differs are a different packet.
    const unlocked = candidates.filter((e) => e.fingerprint === null);
    if (unlocked.length === 0 || !obs.encryptedHex) return null;
    const secrets = typeof channelSecrets === 'string' ? [channelSecrets] : (channelSecrets ?? []);
    if (secrets.length === 0) return null;

    const encrypted = Buffer.from(obs.encryptedHex, 'hex');
    let plain = null;
    for (const secret of secrets) {
      plain = decryptGrpTxt(secret, encrypted);
      if (plain) break;
    }
    if (!plain) return null;
    const { timestampUnix, body } = plain;
    // Newest first, in case the same text was sent twice in one second.
    for (let i = unlocked.length - 1; i >= 0; i -= 1) {
      const entry = unlocked[i];
      if (entry.timestampUnix === timestampUnix && entry.body === body) {
        entry.fingerprint = obs.payloadFingerprint;
        return entry;
      }
    }
    return null;
  }

  /** Match → append the path to the stored message → announce it. Returns
   *  true when the observation was a late copy of a delivered message (the
   *  caller must then NOT record it for a future RESP_CHANNEL_MSG_RECV, or it
   *  could be credited to an unrelated message on the same channel).
   *
   *  Announced as `messageUpserted` + `messages`, the same events that
   *  surfaced the message originally, carrying the updated paths and
   *  `timesHeard`. A copy over a path the message already has is absorbed
   *  silently. */
  attributeObservation(obs: MeshObservation, state: SessionState, events: MeshCoreEvents): boolean {
    const match = this.matchObservation(obs, secretsForChannelHash(state, obs.channelHash));
    if (!match) return false;
    const owner = state.getOwner();
    const path = buildPath(obs.pathHex, obs.hashSize, obs.finalSnr, match.senderName, owner?.name);
    const before = state.getMessage(match.messageId);
    if (!before) return true;
    if (before.meta?.paths?.some((p) => p.id === path.id)) return true;
    // The delivery itself was one reception even when it carried no path, so
    // an unset count starts from 1, not 0 (appendMessagePath's outgoing rule).
    const updated: Message = {
      ...before,
      meta: {
        ...before.meta,
        paths: [...(before.meta?.paths ?? []), path],
        timesHeard: (before.meta?.timesHeard ?? 1) + 1,
      },
    };
    state.insertMessage(updated);
    events.emit('messageUpserted', updated);
    events.emit('messages', match.channelKey, state.getMessagesForKey(match.channelKey));
    return true;
  }

  size(): number {
    return this.buf.length;
  }

  clear(): void {
    this.buf.length = 0;
  }
}

function secretsForChannelHash(state: SessionState, channelHash: number): string[] {
  const secrets: string[] = [];
  for (const channel of state.getChannels()) {
    if (channel.secretHex && channelHashOf(channel) === channelHash) secrets.push(channel.secretHex);
  }
  return secrets;
}
