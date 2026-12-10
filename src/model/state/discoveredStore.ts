import {
  advTypeToKind,
  type DiscoveredContact,
  hashSizeFromOutPathLen,
  hopsFromOutPathLen,
  remoteCliAllowedFromFlags,
  telemetryPermsFromFlags,
} from '../contacts';

/** Snake_case row shape mirroring the donor sqlite `discovered_contacts` table.
 *  Kept identical so the (later-ported) contacts feature can reference
 *  `row.out_path_len` etc. unchanged. `on_radio` and `favourite` are 0/1 ints,
 *  matching the donor column representation. Block-related fields are dropped. */
export interface DiscoveredRow {
  pubkey: string;
  name: string;
  type: number;
  flags: number;
  out_path_len: number;
  out_path_hex: string;
  last_advert_unix: number;
  gps_lat: number;
  gps_lon: number;
  lastmod: number;
  first_heard_ms: number;
  last_heard_ms: number;
  on_radio: number;
  favourite: number;
}

/** Decoded advert/contact record fed into the discovered pool. Mirrors the
 *  donor protocol layer's `ContactRecord` field shape (self-contained so this
 *  module doesn't depend on the later contacts feature port). */
export interface DiscoveredUpsertRecord {
  publicKeyHex: string;
  type: number;
  flags: number;
  outPathLen: number;
  outPathHex: string;
  name: string;
  lastAdvertUnix: number;
  gpsLat: number;
  gpsLon: number;
  lastmod: number;
}

function rowToDiscovered(row: DiscoveredRow): DiscoveredContact {
  const hasFix = row.gps_lat !== 0 || row.gps_lon !== 0;
  // A path exists only when the packed out_path_len carries a non-zero hop
  // count. A direct contact (0 hops, e.g. 0x40 in 2-byte mode) and 0xFF (flood)
  // both have no path bytes. hashSize comes from the contact's OWN out_path_len,
  // never the radio's current path-hash mode.
  const hasPath = row.out_path_len !== 0xff && (row.out_path_len & 0x3f) > 0;
  return {
    key: `c:${row.pubkey}`,
    publicKeyHex: row.pubkey,
    name: row.name || row.pubkey.slice(0, 12),
    kind: advTypeToKind(row.type),
    hops: hopsFromOutPathLen(row.out_path_len),
    outPathHex: hasPath ? row.out_path_hex : undefined,
    outPathHashSize: hasPath ? hashSizeFromOutPathLen(row.out_path_len) : undefined,
    gpsLat: hasFix ? row.gps_lat : undefined,
    gpsLon: hasFix ? row.gps_lon : undefined,
    lastAdvertMs: row.last_advert_unix > 0 ? row.last_advert_unix * 1000 : undefined,
    lastHeardMs: row.last_heard_ms > 0 ? row.last_heard_ms : undefined,
    firstHeardMs: row.first_heard_ms,
    onRadio: row.on_radio !== 0,
    favourite: row.favourite !== 0,
    telemetryPerms: telemetryPermsFromFlags(row.flags),
    remoteCliAllowed: remoteCliAllowedFromFlags(row.flags),
  };
}

/** In-memory replacement for the donor's sqlite `discoveredStore`. Backed by a
 *  `Map<pubkey, DiscoveredRow>`; reproduces the donor query/merge semantics
 *  exactly, minus all persistence and block-rule logic. */
export class DiscoveredStore {
  private rows = new Map<string, DiscoveredRow>();
  /** Memoized `list()` projection; null when dirty. Every mutator below nulls
   *  it and `list()` rebuilds a NEW array, so a reference a caller already
   *  holds stays a valid snapshot.
   *
   *  INVARIANT: `get()` hands back the live row. Mutating a row outside the
   *  mutators below leaves this cache stale — don't. */
  private listCache: DiscoveredContact[] | null = null;

  /** Upsert from a decoded advert/contact frame. Stamps `first_heard_ms` on the
   *  first sighting; preserves it (and the existing favourite flag) on later
   *  adverts. `onRadio` is set by the caller per context.
   *
   *  `heardLive` distinguishes a live advert — a PUSH_ADVERT (0x80) or a
   *  PUSH_NEW_ADVERT (0x8a), where we actually heard the node — from a
   *  GET_CONTACTS resync (the device listing what it stores).
   *  `last_heard_ms` is our-clock and only advances on a live advert — it never
   *  moves on a resync (committing a contact to the radio can't bump it).
   *
   *  `flagsFromRadio` marks a record read from the radio's contact store
   *  (GET_CONTACTS, GET_CONTACT_BY_KEY): its flags byte is the radio's own and
   *  replaces the row's. An advert record carries no flags (the firmware zeroes
   *  them), so without it the row keeps the flags it had — favourite and the
   *  telemetry permissions — rather than letting a re-advert wipe them. */
  upsert(
    record: DiscoveredUpsertRecord,
    opts: { onRadio: boolean; nowMs: number; heardLive: boolean; flagsFromRadio?: boolean },
  ): void {
    this.listCache = null;
    const heardMs = opts.heardLive ? opts.nowMs : 0;
    const incomingFavourite = record.flags & 0x01 ? 1 : 0;
    const existing = this.rows.get(record.publicKeyHex);
    if (!existing) {
      this.rows.set(record.publicKeyHex, {
        pubkey: record.publicKeyHex,
        name: record.name,
        type: record.type,
        flags: record.flags,
        out_path_len: record.outPathLen,
        out_path_hex: record.outPathHex,
        last_advert_unix: record.lastAdvertUnix,
        gps_lat: record.gpsLat,
        gps_lon: record.gpsLon,
        lastmod: record.lastmod,
        first_heard_ms: opts.nowMs,
        last_heard_ms: heardMs,
        on_radio: opts.onRadio ? 1 : 0,
        favourite: incomingFavourite,
      });
      return;
    }
    // Preserve first_heard_ms; refresh advert fields. The flags byte (and the
    // favourite bit 0 within it) is replaced only by the radio's own record.
    // last_heard_ms uses MAX so a resync (heardMs=0) never lowers it.
    const flags = opts.flagsFromRadio ? record.flags : existing.flags;
    this.rows.set(record.publicKeyHex, {
      ...existing,
      name: record.name,
      type: record.type,
      flags,
      favourite: flags & 1 ? 1 : 0,
      out_path_len: record.outPathLen,
      out_path_hex: record.outPathHex,
      last_advert_unix: record.lastAdvertUnix,
      gps_lat: record.gpsLat,
      gps_lon: record.gpsLon,
      lastmod: record.lastmod,
      last_heard_ms: Math.max(existing.last_heard_ms, heardMs),
      on_radio: opts.onRadio ? 1 : 0,
    });
  }

  /** Projected list ordered by `last_advert_unix` descending. Each contact's
   *  path hash size is derived from its own out_path_len byte, so no radio-mode
   *  argument is needed. Memoized — treat the result as immutable. */
  list(): DiscoveredContact[] {
    this.listCache ??= [...this.rows.values()].sort((a, b) => b.last_advert_unix - a.last_advert_unix).map(rowToDiscovered);
    return this.listCache;
  }

  get(pubkey: string): DiscoveredRow | null {
    return this.rows.get(pubkey) ?? null;
  }

  setOnRadio(pubkey: string, onRadio: boolean): void {
    const row = this.rows.get(pubkey);
    if (!row) return;
    row.on_radio = onRadio ? 1 : 0;
    this.listCache = null;
  }

  /** Mark on_radio for exactly the given set (used after a full GET_CONTACTS
   *  sync): rows in the set → 1, everything else → 0. */
  reconcileOnRadio(onRadioPubkeys: string[]): void {
    const onRadio = new Set(onRadioPubkeys);
    for (const row of this.rows.values()) {
      row.on_radio = onRadio.has(row.pubkey) ? 1 : 0;
    }
    this.listCache = null;
  }

  setFavourite(pubkey: string, favourite: boolean): void {
    const row = this.rows.get(pubkey);
    if (!row) return;
    const bit = favourite ? 1 : 0;
    row.favourite = bit;
    row.flags = (row.flags & ~1) | bit;
    this.listCache = null;
  }

  /** Record a path the radio now holds for this contact (after a successful
   *  CMD_ADD_UPDATE_CONTACT / CMD_RESET_PATH), so a later full-record rewrite
   *  built from this row doesn't put the old path back. */
  setOutPath(pubkey: string, outPathLen: number, outPathHex: string): void {
    const row = this.rows.get(pubkey);
    if (!row) return;
    row.out_path_len = outPathLen & 0xff;
    row.out_path_hex = outPathHex;
    this.listCache = null;
  }

  /** Replace the row's firmware flags byte. `favourite` follows bit 0. */
  setFlags(pubkey: string, flags: number): void {
    const row = this.rows.get(pubkey);
    if (!row) return;
    row.flags = flags & 0xff;
    row.favourite = flags & 1 ? 1 : 0;
    this.listCache = null;
  }

  remove(pubkey: string): void {
    if (this.rows.delete(pubkey)) this.listCache = null;
  }

  /** Drop discovered-only rows, keeping anything currently on the radio. */
  clearDiscoveredOnly(): void {
    for (const [pubkey, row] of this.rows) {
      if (row.on_radio === 0) {
        this.rows.delete(pubkey);
        this.listCache = null;
      }
    }
  }
}
