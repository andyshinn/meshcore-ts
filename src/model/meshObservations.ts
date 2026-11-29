// Side-channel buffer of recent flood receptions.
//
// Each PUSH_CODE_LOG_RX_DATA (0x88) frame whose mesh payload decodes to a
// GRP_TXT packet gets recorded here. Later, when the firmware drains the
// matching RESP_CHANNEL_MSG_RECV_V3 (0x11), `consumeMatching` returns every
// recorded observation that matches the channel hash + hop count — those
// observations become the Message's `meta.paths`.
//
// Why a side buffer instead of joining inline: the 0x88 and 0x11 frames
// arrive on different firmware code paths. 0x88 fires for every successful
// LoRa receive (including duplicates of the same flood); 0x11 fires once per
// decrypted message via the offline-queue drain. The two only loosely
// correlate by `channel_hash + hashCount`, plus arrival proximity.
//
// Refactored from module-level globals to a per-session class that OWNS the
// buffer. Pure: no events/state deps.

const TTL_MS = 60_000;
const CAP = 256;

export interface MeshObservation {
  recordedAt: number;
  /** First byte of sha256(channel.secret) — present on GRP_TXT/GRP_DATA in the
   *  payload's first byte. Used to filter matches to the right channel. */
  channelHash: number;
  hashSize: number;
  hashCount: number;
  pathHex: string;
  finalSnr: number;
  /** Hash of the encrypted payload bytes (everything after the channel_hash
   *  byte). Identical across multi-path receipts of the same message, so the
   *  lookup can also disambiguate when two channel msgs collide in the same
   *  window with the same hop count. */
  payloadFingerprint: string;
  /** The encrypted payload bytes themselves — `[MAC 2B][ciphertext]`, i.e.
   *  everything after the channel_hash byte — as hex. Retained so relay
   *  attribution can MAC-verify and decrypt the packet against a known channel
   *  secret and read the sender's timestamp out of the plaintext, which is a
   *  far stronger identity than the fingerprint alone. Optional: observations
   *  synthesized by consumers may omit it, and attribution degrades to
   *  fingerprint heuristics when it is absent. */
  encryptedHex?: string;
}

export class MeshObservations {
  private readonly buf: MeshObservation[] = [];

  private evict(now: number): void {
    while (this.buf.length > 0 && now - this.buf[0].recordedAt > TTL_MS) {
      this.buf.shift();
    }
    while (this.buf.length > CAP) {
      this.buf.shift();
    }
  }

  record(obs: MeshObservation): void {
    this.evict(obs.recordedAt);
    this.buf.push(obs);
  }

  /** Return (and remove) every observation matching `channelHash` and
   *  `hashCount`. When multiple distinct messages match (different
   *  `payloadFingerprint`), only the freshest fingerprint's group is returned —
   *  that's the cluster that most likely produced the channel msg the caller
   *  just received. */
  consumeMatching(channelHash: number, hashCount: number): MeshObservation[] {
    const now = Date.now();
    this.evict(now);
    const matches: MeshObservation[] = [];
    const keep: MeshObservation[] = [];
    for (const o of this.buf) {
      if (o.channelHash === channelHash && o.hashCount === hashCount) {
        matches.push(o);
      } else {
        keep.push(o);
      }
    }
    if (matches.length === 0) return [];
    // Pick the freshest fingerprint cluster (multiple GRP_TXT msgs on the same
    // channel with the same hop count is rare but possible inside the window).
    matches.sort((a, b) => b.recordedAt - a.recordedAt);
    const freshest = matches[0].payloadFingerprint;
    const taken: MeshObservation[] = [];
    for (const o of matches) {
      if (o.payloadFingerprint === freshest) taken.push(o);
      else keep.push(o);
    }
    this.buf.length = 0;
    this.buf.push(...keep);
    return taken;
  }

  size(): number {
    return this.buf.length;
  }

  clear(): void {
    this.buf.length = 0;
  }
}

/** One flood reception of a TXT_MSG (direct message) packet, recorded from
 *  PUSH_CODE_LOG_RX_DATA (0x88). A TXT_MSG payload opens with
 *  `[dest_hash 1B][src_hash 1B]` in the clear — the first byte of each party's
 *  public key — followed by `[MAC 2B][ciphertext]`. */
export interface DmObservation {
  recordedAt: number;
  /** First byte of the recipient's public key. */
  destHash: number;
  /** First byte of the sender's public key. */
  srcHash: number;
  hashSize: number;
  hashCount: number;
  pathHex: string;
  finalSnr: number;
  /** Hash of the encrypted bytes after the two hash bytes. Identical across
   *  multi-path receipts of the same packet. */
  payloadFingerprint: string;
}

/** Side-channel buffer of recent TXT_MSG flood receptions. The DM sibling of
 *  `MeshObservations`: the later RESP_CONTACT_MSG_RECV_V3 (0x10) consumes the
 *  observations that match its sender, our own key and the hop count, and they
 *  become the DM's `meta.paths`. Pure: no events/state deps. */
export class DmObservations {
  private readonly buf: DmObservation[] = [];

  private evict(now: number): void {
    while (this.buf.length > 0 && now - this.buf[0].recordedAt > TTL_MS) {
      this.buf.shift();
    }
    while (this.buf.length > CAP) {
      this.buf.shift();
    }
  }

  record(obs: DmObservation): void {
    this.evict(obs.recordedAt);
    this.buf.push(obs);
  }

  /** Return (and remove) every observation from `srcHash` with `hashCount`
   *  hops, addressed to `destHash` when one is given (null = our own key is not
   *  known yet, so match on the sender alone). As with channel observations,
   *  only the freshest `payloadFingerprint` cluster is returned. */
  consumeMatching(srcHash: number, destHash: number | null, hashCount: number): DmObservation[] {
    const now = Date.now();
    this.evict(now);
    const matches: DmObservation[] = [];
    const keep: DmObservation[] = [];
    for (const o of this.buf) {
      if (o.srcHash === srcHash && o.hashCount === hashCount && (destHash == null || o.destHash === destHash)) {
        matches.push(o);
      } else {
        keep.push(o);
      }
    }
    if (matches.length === 0) return [];
    matches.sort((a, b) => b.recordedAt - a.recordedAt);
    const freshest = matches[0].payloadFingerprint;
    const taken: DmObservation[] = [];
    for (const o of matches) {
      if (o.payloadFingerprint === freshest) taken.push(o);
      else keep.push(o);
    }
    keep.sort((a, b) => a.recordedAt - b.recordedAt);
    this.buf.length = 0;
    this.buf.push(...keep);
    return taken;
  }

  size(): number {
    return this.buf.length;
  }

  clear(): void {
    this.buf.length = 0;
  }
}
