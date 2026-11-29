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
   *  `hashCount` that belongs to ONE packet (one `payloadFingerprint`).
   *
   *  Without `accept`, the freshest fingerprint's group is returned — a guess
   *  at the cluster that produced the channel msg the caller just received.
   *  It is wrong whenever two messages on one channel with the same hop count
   *  were both heard before the sync: the radio's offline queue is FIFO, so
   *  the older message is drained first and gets the newer one's group.
   *
   *  With `accept`, each candidate group is offered (freshest first, one
   *  representative observation per group) and the first group it accepts is
   *  returned; when it accepts none, nothing is removed and `[]` is returned.
   *  Callers holding the channel secret pass a predicate that decrypts the
   *  representative and compares it with the delivered message. */
  consumeMatching(
    channelHash: number,
    hashCount: number,
    accept?: (representative: MeshObservation) => boolean,
  ): MeshObservation[] {
    const now = Date.now();
    this.evict(now);
    const matches = this.buf.filter((o) => o.channelHash === channelHash && o.hashCount === hashCount);
    if (matches.length === 0) return [];
    matches.sort((a, b) => b.recordedAt - a.recordedAt);
    let chosen: string | null = null;
    if (!accept) {
      chosen = matches[0].payloadFingerprint;
    } else {
      const tried = new Set<string>();
      for (const o of matches) {
        if (tried.has(o.payloadFingerprint)) continue;
        tried.add(o.payloadFingerprint);
        if (accept(o)) {
          chosen = o.payloadFingerprint;
          break;
        }
      }
      if (chosen === null) return [];
    }
    // Freshest first; everything else stays in arrival order.
    const taken = matches.filter((o) => o.payloadFingerprint === chosen);
    const takenSet = new Set(taken);
    const keep = this.buf.filter((o) => !takenSet.has(o));
    this.buf.length = 0;
    this.buf.push(...keep);
    return taken;
  }

  /** Return (and remove) every observation of one packet — same `channelHash`
   *  and `payloadFingerprint` — regardless of hop count. `consumeMatching`
   *  keys on the hop count the firmware reported, so copies of the same flood
   *  that arrived over a route of a different length before the sync would
   *  otherwise be stranded here. */
  consumeByFingerprint(channelHash: number, payloadFingerprint: string): MeshObservation[] {
    this.evict(Date.now());
    const taken: MeshObservation[] = [];
    const keep: MeshObservation[] = [];
    for (const o of this.buf) {
      if (o.channelHash === channelHash && o.payloadFingerprint === payloadFingerprint) taken.push(o);
      else keep.push(o);
    }
    if (taken.length === 0) return [];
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
