// Reading recorded GRP_TXT observations with the channel secrets the session
// knows. Shared by the RX-side correlation buffers (PendingChannelSends,
// RecentInboundChannelMessages) and the inbound channel-message handler.

import { Buffer } from 'node:buffer';
import type { MeshObservation } from '../model/meshObservations';
import { channelHashOf } from '../model/paths';
import type { SessionState } from '../model/state/model';
import { decryptGrpTxt, type GrpTxtPlaintext } from '../protocol/channelCrypto';

/** Secrets of every known channel whose hash byte is `channelHash`.
 *
 *  Returns all of them, not the first: the hash is a single byte, so two
 *  configured channels collide on it roughly once in 256 (about a 38% chance
 *  that some pair does, across a full 16 slots). Returning only the first would
 *  hand the match a secret whose MAC cannot verify and silently drop a packet
 *  on the other channel. The MAC picks the right one. */
export function secretsForChannelHash(state: SessionState, channelHash: number): string[] {
  const secrets: string[] = [];
  for (const channel of state.getChannels()) {
    if (channel.secretHex && channelHashOf(channel) === channelHash) secrets.push(channel.secretHex);
  }
  return secrets;
}

/** Last decrypt result per observation, keyed by the secrets it was tried
 *  with. The session offers each 0x88 observation to more than one buffer, and
 *  each may need the plaintext; this keeps it to one decrypt. */
const decrypted = new WeakMap<MeshObservation, { secrets: string; plain: GrpTxtPlaintext | null }>();

/** Decrypt an observation's GRP_TXT payload with the first secret whose MAC
 *  verifies. Null when the observation carries no ciphertext or no secret
 *  verifies — i.e. the packet is not on any channel we can read. */
export function decryptObservation(obs: MeshObservation, secrets: readonly string[]): GrpTxtPlaintext | null {
  if (!obs.encryptedHex || secrets.length === 0) return null;
  const key = secrets.join(',');
  const cached = decrypted.get(obs);
  if (cached && cached.secrets === key) return cached.plain;
  const encrypted = Buffer.from(obs.encryptedHex, 'hex');
  let plain: GrpTxtPlaintext | null = null;
  for (const secret of secrets) {
    plain = decryptGrpTxt(secret, encrypted);
    if (plain) break;
  }
  decrypted.set(obs, { secrets: key, plain });
  return plain;
}
