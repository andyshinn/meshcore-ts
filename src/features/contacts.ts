import { Buffer } from 'node:buffer';
import {
  advTypeToKind,
  CONTACT_FLAG_FAVOURITE,
  flagsWithRemoteCli,
  flagsWithTelemetryPerms,
  hashSizeFromOutPathLen,
  hopsFromOutPathLen,
  remoteCliAllowedFromFlags,
  telemetryPermsFromFlags,
} from '../model/contacts';
import type { ContactRecord, ContactSource } from '../model/contactTypes';
import type { DiscoveredRow } from '../model/state/discoveredStore';
import type { Contact, PathHashSize } from '../model/types';
import { truncateUtf8 } from '../protocol/buffer';
import { ADV_TYPE, CMD, ERR_CODE, PUSH, RESP } from '../protocol/codes';
import { parsePublicKey } from '../protocol/pubkey';
import type { AckResult, Feature, FeatureContext } from './feature';
import { nextReplySeq, noteReplyOrphaned } from './replyOrder';

// ---- Wire types --------------------------------------------------------

// CMD_ADD_UPDATE_CONTACT serialises a complete contact record (see
// encodeAddUpdateContact). The firmware *replaces* every field rather than
// merging, so callers must echo the current type/flags/name etc. when only
// changing one field.
export interface UpdateContactInput {
  publicKeyHex: string;
  advType: number;
  flags: number;
  /** Hex string of the out_path bytes (length <= 64). Empty = a zero-hop
   *  direct path (out_path_len 0); pass `flood` for an unknown path. */
  outPathHex: string;
  /** Write out_path_len 0xFF (no known path: the firmware floods), ignoring
   *  `outPathHex`. Needed to rewrite a flood contact without turning it into a
   *  zero-hop one. */
  flood?: boolean;
  /** Bytes-per-hop for the out_path, used to pack the firmware path_len byte
   *  (byte 35). Defaults to 1 (each hop is one hash byte). Must divide the
   *  outPathHex byte length. */
  outPathHashSize?: PathHashSize;
  /** UTF-8 name; truncated to 31 bytes (leaving room for the null terminator). */
  name: string;
  /** Wall-clock unix seconds for the firmware's `timestamp` slot. Falls back
   *  to `Math.floor(Date.now()/1000)` when unset. */
  timestampUnix?: number;
  /** Optional GPS tail: both or neither. `lastAdvertUnix` adds the record's
   *  `lastmod` (offset 144) after it — despite its name it is not
   *  last_advert_timestamp (that is `timestampUnix`) — and needs the GPS pair.
   *  Without it the firmware stamps lastmod from its own clock. */
  gpsLat?: number;
  gpsLon?: number;
  lastAdvertUnix?: number;
}

// ---- Encoders ----------------------------------------------------------

// CMD_GET_CONTACTS: enumerate the radio's contact store. Replies are
//   RESP_CONTACTS_START [code][count u32 LE]
//   RESP_CONTACT × N (per writeContactRespFrame)
//   RESP_END_OF_CONTACTS [code][most_recent_lastmod u32 LE]
// Optional `since` parameter filters to contacts modified after that lastmod
// (used for incremental sync; omit for a full enumeration).
export function encodeGetContacts(since?: number): Buffer {
  if (since === undefined) return Buffer.from([CMD.GET_CONTACTS]);
  const out = Buffer.alloc(5);
  out[0] = CMD.GET_CONTACTS;
  out.writeUInt32LE(since >>> 0, 1);
  return out;
}

// CMD_ADD_UPDATE_CONTACT: serialise a complete contact record back to the radio
// so it overwrites the existing entry. Layout mirrors RESP_CONTACT (see
// decodeContact) with the leading cmd byte. The 12-byte GPS + last-advert tail
// is all-present or all-absent (issue #427 in zjs81/meshcore-open).
export function encodeAddUpdateContact(input: UpdateContactInput): Buffer {
  const pubkey = parsePublicKey(input.publicKeyHex, 'update contact');
  // An all-zero key is what the firmware's empty slots hold. v1.19 skips those
  // in every lookup (ContactInfo::isEmptySlot, helpers/BaseChatMesh.cpp:895,
  // :913), so each write would add a contact that can never be found or
  // removed. Earlier firmware matches it to a reserved anonymous slot.
  if (pubkey.every((b) => b === 0)) throw new Error('update contact: public key is all zero');
  const path = input.flood ? Buffer.alloc(0) : Buffer.from(input.outPathHex, 'hex');
  if (path.length > 64) {
    throw new Error(`out_path is ${path.length}B, max 64`);
  }
  const hashSize = input.outPathHashSize ?? 1;
  if (path.length % hashSize !== 0) {
    throw new Error(`out_path is ${path.length}B, not a multiple of hashSize ${hashSize}`);
  }
  const hopCount = path.length / hashSize;
  if (hopCount > 0x3f) {
    throw new Error(`out_path is ${hopCount} hops, max 63`);
  }
  // name[32] in the firmware record: at most 31 bytes plus the NUL, cut on a
  // character boundary so the radio never stores half a character.
  const name = Buffer.from(truncateUtf8(input.name, 31), 'utf8');

  const hasGps = input.gpsLat !== undefined && input.gpsLon !== undefined;
  const hasLastmod = hasGps && input.lastAdvertUnix !== undefined;
  const total = hasLastmod ? 148 : hasGps ? 144 : 136;
  const out = Buffer.alloc(total);
  out[0] = CMD.ADD_UPDATE_CONTACT;
  pubkey.copy(out, 1, 0, 32);
  out[33] = input.advType & 0xff;
  out[34] = input.flags & 0xff;
  // Pack the firmware path_len byte: bits 7-6 = hashSize-1, bits 5-0 = hop
  // count. An empty path stays 0 (zero-hop direct); flood is 0xFF.
  out[35] = input.flood ? 0xff : packOutPathLen(path.length, hashSize);
  path.copy(out, 36); // remainder of the 64B region stays zero-padded
  name.copy(out, 100);
  const ts = input.timestampUnix ?? Math.floor(Date.now() / 1000);
  out.writeUInt32LE(ts >>> 0, 132);
  if (hasGps) {
    out.writeInt32LE(Math.round((input.gpsLat ?? 0) * 1_000_000), 136);
    out.writeInt32LE(Math.round((input.gpsLon ?? 0) * 1_000_000), 140);
  }
  if (hasLastmod) out.writeUInt32LE((input.lastAdvertUnix ?? 0) >>> 0, 144);
  return out;
}

/** The firmware flags byte to send when rewriting `contact` with
 *  CMD_ADD_UPDATE_CONTACT, which replaces the whole record. The discovered row
 *  holds the byte the radio last reported, so it wins; without one the byte is
 *  rebuilt from the contact's favourite, telemetry permissions and remote CLI
 *  permission. */
export function contactRecordFlags(
  ctx: FeatureContext,
  contact: Pick<Contact, 'publicKeyHex' | 'favourite' | 'telemetryPerms' | 'remoteCliAllowed'>,
): number {
  const row = ctx.state.discovered.get(contact.publicKeyHex);
  if (row) return row.flags;
  const base = flagsWithRemoteCli(contact.favourite ? CONTACT_FLAG_FAVOURITE : 0, contact.remoteCliAllowed === true);
  return contact.telemetryPerms ? flagsWithTelemetryPerms(base, contact.telemetryPerms) : base;
}

/** CMD_ADD_UPDATE_CONTACT replaces the whole record, so a rewrite carries
 *  every field from the discovered row — the radio's last report — and only
 *  `patch` changes: flags, or the out_path. A flood row stays flood
 *  (out_path_len 0xFF). lastmod is left out, so the firmware stamps it from
 *  its own clock as it does for any update without one. */
export function encodeContactRecordRewrite(
  row: DiscoveredRow,
  patch: { flags?: number; outPathHex?: string; outPathHashSize?: PathHashSize } = {},
): Buffer {
  const keepPath = patch.outPathHex === undefined;
  return encodeAddUpdateContact({
    publicKeyHex: row.pubkey,
    advType: row.type,
    flags: patch.flags ?? row.flags,
    flood: keepPath && row.out_path_len === 0xff,
    outPathHex: keepPath ? row.out_path_hex : (patch.outPathHex ?? ''),
    outPathHashSize: keepPath ? hashSizeFromOutPathLen(row.out_path_len) : patch.outPathHashSize,
    name: row.name,
    timestampUnix: row.last_advert_unix,
    gpsLat: row.gps_lat,
    gpsLon: row.gps_lon,
  });
}

/** The firmware out_path_len byte for a path of `pathBytes` bytes at
 *  `hashSize` bytes per hop: bits 7-6 = hashSize-1, bits 5-0 = hop count; 0
 *  for an empty (zero-hop) path. */
export function packOutPathLen(pathBytes: number, hashSize: number): number {
  if (pathBytes === 0) return 0;
  return (((hashSize - 1) & 0x03) << 6) | ((pathBytes / hashSize) & 0x3f);
}

// CMD_RESET_PATH: [0x0d][32B pubkey]. Drops the contact's out_path → flood.
export function encodeResetPath(destPublicKeyHex: string): Buffer {
  const pubkey = parsePublicKey(destPublicKeyHex, 'reset path');
  const out = Buffer.alloc(1 + 32);
  out[0] = CMD.RESET_PATH;
  pubkey.copy(out, 1, 0, 32);
  return out;
}

// CMD_REMOVE_CONTACT: [0x0f][32B pubkey]. Deletes the contact from the radio's
// on-device store. Replies RESP_OK / RESP_ERR.
export function encodeRemoveContact(destPublicKeyHex: string): Buffer {
  const pubkey = parsePublicKey(destPublicKeyHex, 'remove contact');
  const out = Buffer.alloc(1 + 32);
  out[0] = CMD.REMOVE_CONTACT;
  pubkey.copy(out, 1, 0, 32);
  return out;
}

// CMD_GET_CONTACT_BY_KEY: [0x1e][32B pubkey]. Replies RESP_CONTACT (the full
// 148B contact frame) if the radio has it, else RESP_ERR (NOT_FOUND).
export function encodeGetContactByKey(destPublicKeyHex: string): Buffer {
  const pubkey = parsePublicKey(destPublicKeyHex, 'get contact');
  const out = Buffer.alloc(1 + 32);
  out[0] = CMD.GET_CONTACT_BY_KEY;
  pubkey.copy(out, 1, 0, 32);
  return out;
}

// ---- Decoders ----------------------------------------------------------

const CONTACT_FRAME_LEN = 1 + 32 + 1 + 1 + 1 + 64 + 32 + 4 + 4 + 4 + 4; // 148

export function decodeContact(frame: Buffer): ContactRecord | null {
  if (frame.length < CONTACT_FRAME_LEN) return null;
  const publicKeyHex = frame.subarray(1, 33).toString('hex');
  const type = frame[33];
  const flags = frame[34];
  const outPathLen = frame[35];
  // out_path_len is the packed firmware path_len byte (bits 7-6 = hashSize-1,
  // bits 5-0 = hop count); the real path occupies hops × hashSize bytes. 0xFF
  // means flood/unknown → no path bytes. Clamp to the 64-byte region so an
  // over-long path never reads past frame[99].
  const outPathByteLen = outPathLen === 0xff ? 0 : (outPathLen & 0x3f) * ((outPathLen >> 6) + 1);
  const outPathHex = frame.subarray(36, 36 + Math.min(outPathByteLen, 64)).toString('hex');
  const nameRegion = frame.subarray(100, 132);
  const firstNull = nameRegion.indexOf(0);
  const nameBytes = firstNull === -1 ? nameRegion : nameRegion.subarray(0, firstNull);
  return {
    publicKeyHex,
    type,
    flags,
    outPathLen,
    outPathHex,
    name: nameBytes.toString('utf8'),
    lastAdvertUnix: frame.readUInt32LE(132),
    gpsLat: frame.readInt32LE(136) / 1_000_000,
    gpsLon: frame.readInt32LE(140) / 1_000_000,
    lastmod: frame.readUInt32LE(144),
  };
}

// RESP_CONTACTS_START [0x02][count u32 LE]
export function decodeContactsStart(frame: Buffer): number | null {
  if (frame.length < 5) return null;
  return frame.readUInt32LE(1);
}

// RESP_END_OF_CONTACTS [0x04][most_recent_lastmod u32 LE]
export function decodeEndOfContacts(frame: Buffer): number | null {
  if (frame.length < 5) return null;
  return frame.readUInt32LE(1);
}

// PUSH_CODE_CONTACT_DELETED [0x8f][32B pubkey] — firmware evicted a contact
// (overwrite-oldest). Returns the lowercase hex public key, or null if short.
export function decodeContactDeleted(frame: Buffer): string | null {
  if (frame.length < 1 + 32) return null;
  return frame.subarray(1, 33).toString('hex');
}

// PUSH_ADVERT [0x80][pubkey 32B] — the advertising node IS in the radio's contact
// store, INCLUDING the first advert from a node the radio has just auto-added.
// 0x80 is the only frame that ever announces a newly auto-added contact, so the
// pubkey it carries may well be one we have never seen.
//
// The naming invites the opposite reading. `BaseChatMesh::onAdvertRecv` declares
// `bool is_new = false` and never assigns it true — the auto-add success path
// falls through to `onDiscoveredContact(*from, is_new, ...)` still carrying
// false, and `MyMesh::onDiscoveredContact` maps false -> 0x80. The only `true`
// values are three literals on three refusal early-returns, so the 148B
// PUSH_NEW_ADVERT (0x8a) means the radio REFUSED to store the node.
//
// Returns the lowercase hex public key, or null if short.
export function decodeAdvert(frame: Buffer): string | null {
  if (frame.length < 1 + 32) return null;
  return frame.subarray(1, 33).toString('hex');
}

// ---- Per-session feature state -----------------------------------------

const GET_CONTACT_BY_KEY_TIMEOUT_MS = 5_000;

/** How long a timed-out lookup keeps its place as a tombstone (see
 *  retireContactByKey). Matches the session's ACK_TOMBSTONE_MS. */
const GET_CONTACT_BY_KEY_TOMBSTONE_MS = 5_000;

/** Idle timeout for an open bulk-sync window: a walk silent this long is given
 *  up (its waiters resolve and the next walk may go). The radio streams
 *  records back to back, so a healthy walk never comes close. */
const CONTACTS_BULK_IDLE_MS = 10_000;

/** How long a RESP_END_OF_CONTACTS that can't be shown to be the open walk's
 *  own is held before it ends the walk. START/END carry no iteration id, so an
 *  END that arrives short of the declared count, or whose most_recent_lastmod
 *  isn't the max this walk streamed, is either this walk's own (a RESP_CONTACT
 *  was lost) or a stale END from an earlier walk with this walk's records or
 *  END still to come. A new stream record within the grace proves it stale and
 *  discards it, and a later END replaces it; only silence lets it end the walk
 *  (unpruned when short). The radio streams the next record as soon as its
 *  write queue drains, so this is far longer than any real gap between frames
 *  and far shorter than the 10 s done wait. */
const CONTACTS_SHORT_END_GRACE_MS = 1_000;

/** How long a GET_CONTACTS stays owed its START. Past it the walk is given up
 *  (its waiters resolve and the next queued walk may go), and an END with no
 *  open walk is treated as an orphan again. */
const CONTACTS_START_OWED_MS = 10_000;

/** One CMD_GET_CONTACTS walk, from the moment it is requested until it is
 *  over. Walks run one at a time (see {@link requestContacts}): firmware has a
 *  single iterator and answers a GET_CONTACTS sent while it runs with
 *  RESP_ERR BAD_STATE, and START/END carry no walk id, so with two walks
 *  outstanding nothing could say which one an END belongs to. Nor do they run
 *  alongside getContactByKey lookups: a RESP_CONTACT names its key but not
 *  its request, so a record could be a walk row or a lookup's answer (#116). */
interface ContactsWalk {
  /** RESP_ERR handlers of every request this walk serves. A walk queued
   *  behind another serves every request made while it waited. */
  onErr: ((ack: AckResult) => void)[];
  /** Settles once GET_CONTACTS is written; rejects if the write fails or the
   *  link goes before the walk's turn comes. */
  written: Deferred<void>;
  /** Resolves when the radio has answered the request (START, a refusal, or
   *  an END standing in for a lost START) or the walk is over. */
  started: Deferred<void>;
  /** Resolves when the walk is over: its END, a refusal, a timeout, or a
   *  disconnect. */
  /** Resolves with the contact list as this walk left it, taken before any
   *  queued walk is sent, so a caller resuming late still gets this walk's
   *  list and not the next one's. */
  done: Deferred<Contact[]>;
  /** Expiry of the START this walk is owed; null once it is no longer owed. */
  startTimer: ReturnType<typeof setTimeout> | null;
  /** Stream records that arrived after the write with no START seen: proof
   *  that the START was lost rather than not yet sent. */
  recordsBeforeStart: number;
  /** Frees the session's reply slot for this GET_CONTACTS (set as the slot is
   *  taken, before the write). Used when an END stands in for a lost START: the slot would
   *  otherwise take the next walk's START, leaving that walk's slot to take
   *  some later command's RESP_ERR. */
  releaseSlot: (() => void) | null;
  /** The END stood in for this walk's START: its reply slot is not needed. */
  startLost: boolean;
  /** This walk was sent while a given-up walk's iteration was still open
   *  (see sendWalk). Until its START arrives, a record or END may be that
   *  walk's delayed tail, so neither can prove this walk's START was lost. */
  afterRetired: boolean;
  over: boolean;
}

/** What a caller of {@link requestContacts} waits on. Both promises only
 *  resolve; they never reject. */
export interface ContactsWalkHandle {
  /** The radio answered the GET_CONTACTS (or the walk is already over). */
  started: Promise<void>;
  /** This walk, and not some other one, is over. Resolves with the contact
   *  list as the walk left it. */
  done: Promise<Contact[]>;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A getContactByKey lookup held behind a contacts walk. */
interface HeldLookup {
  order: number;
  /** Write the lookup (true), or resolve it as a miss unsent (false). */
  release: (proceed: boolean) => void;
}

export interface PendingContactByKey {
  publicKeyHex: string;
  /** Write-order stamp (replyOrder.ts): a RESP_ERR NOT_FOUND is this lookup's
   *  only when no older ack / admin / DM send is waiting. */
  seq: number;
  resolve: (record: ContactRecord | null) => void;
  timer: ReturnType<typeof setTimeout>;
  /** The lookup timed out. The entry holds its place so its late answer (a
   *  RESP_CONTACT or a RESP_ERR NOT_FOUND) is dropped here instead of
   *  settling the next command. */
  tombstone?: boolean;
  /** A tombstone ahead of this lookup dropped a RESP_ERR that may have been
   *  this lookup's (the tombstone's own answer was lost), so it leaves no
   *  tombstone behind if it times out. */
  replyMaybeTaken?: boolean;
  /** Lookups for the same key waiting for this entry to leave the queue
   *  (see getContactByKey). Called with false when the link went down. */
  onLeave?: Array<(proceed: boolean) => void>;
}

/** A single-contact refresh, from the moment it is scheduled until its lookup
 *  resolves. `source` is the strongest flavour seen over that whole span —
 *  'advert' outranks 'sync'. `timer` has already fired once the lookup is out;
 *  clearing it again is a harmless no-op. */
export interface ContactRefreshEntry {
  timer: ReturnType<typeof setTimeout>;
  source: ContactSource;
}

/** Per-session contacts iterator + resync + getContactByKey correlation state
 *  (was the module-level iterTotal/iterCount/syncSeen/resyncTimer/
 *  pendingContactByKey). The handshake's progress + waiters are driven by the
 *  emitted `contactsSync` signal, NOT by these directly (see onContactsSync). */
export interface ContactsIterRuntime {
  iterTotal: number;
  iterCount: number;
  syncSeen: string[];
  resyncTimer: ReturnType<typeof setTimeout> | null;
  pendingContactByKey: PendingContactByKey[];
  /** Per-pubkey debounce entries for scheduled single-contact refreshes. Keyed
   *  by publicKeyHex. Prevents a burst of PUSH_ADVERT / PUSH_PATH_UPDATED for
   *  the same contact from spamming CMD_GET_CONTACT_BY_KEY. The entry carries
   *  the source that scheduled it so a PUSH_ADVERT landing inside an already
   *  running PUSH_PATH_UPDATED debounce still reports as heard-live. */
  refreshTimers: Map<string, ContactRefreshEntry>;
  /** True between RESP_CONTACTS_START and RESP_END_OF_CONTACTS: an iteration
   *  the radio started and has not yet terminated. Deliberately separate from
   *  `bulk`: the idle watchdog force-closes the coalescing window but leaves
   *  this set, so a late-but-legitimate END after a watchdog flush is still
   *  honoured. Cleared only by END itself, the disconnect path and `stop()`. */
  iterOpen: boolean;
  /** The open iteration's CONTACTS_START count, or null when no START was
   *  decoded (none seen, or truncated). Firmware reports `getNumContacts()` —
   *  the unfiltered store size — and the library only issues unfiltered walks,
   *  so an END that arrives before this many records is evidence the walk is
   *  incomplete (a dropped frame, or a stale END from an earlier walk). See
   *  {@link isCompleteIteration}. */
  iterDeclared: number | null;
  /** True between RESP_CONTACTS_START and RESP_END_OF_CONTACTS (or the idle
   *  watchdog). While set, full-list snapshot emits are recorded as pending
   *  instead of fired. */
  bulk: boolean;
  /** Snapshot emits requested while `bulk` was set, flushed on close. */
  pendingContacts: boolean;
  pendingDiscovered: boolean;
  /** Idle watchdog that force-closes a window the radio never terminated.
   *  Also armed by records of an iteration it already gave up, should the
   *  radio resume it, so a second stall settles progress too. */
  bulkWatchdog: ReturnType<typeof setTimeout> | null;
  /** Distinct keys the open walk itself streamed. Completeness is judged on
   *  these alone: a getContactByKey reply proves the radio stores a contact
   *  (so it still lands in `syncSeen` and is spared from pruning), but it is
   *  not one of the records the walk's START count declared, and so cannot
   *  stand in for a stream frame that was lost. */
  streamKeys: Set<string>;
  /** Keys a getContactByKey reply answered during the open walk before the
   *  stream delivered them. A later RESP_CONTACT for such a key is either the
   *  walk reaching it or a replay of the lookup reply, and the two are
   *  byte-identical, so it is ingested and spared from pruning but never
   *  counted in `streamKeys`. A walk that needed it to reach its declared
   *  count is reported incomplete rather than risk pruning a lost record. */
  lookupKeys: Set<string>;
  /** Bumped each time the lookup queue is cleared (disconnect, stop). A held
   *  same-key lookup released under a newer epoch belongs to a link that has
   *  gone, so it resolves as a miss instead of being written. */
  lookupEpoch: number;
  /** getContactByKey lookups requested while a contacts walk was in flight
   *  or queued, written once that walk is over (see lookupContactByKey).
   *  Called with false when the link went down or the session stopped. */
  heldLookups: HeldLookup[];
  /** Request-order stamp for lookups, so those held behind a walk are written
   *  in the order they were made, however they came to be held. */
  lookupOrder: number;
  /** While above zero, a walk queued behind lookups is not sent even if the
   *  lookup queue is empty: the session is still releasing held lookups, or
   *  still handling the RESP_CONTACT that emptied the queue. See
   *  {@link holdingNextWalk}. */
  nextWalkHolds: number;
  /** Highest `lastmod` among the records the open walk counted in
   *  `streamKeys`. Firmware's END carries exactly this
   *  (`_most_recent_lastmod`), which is how an END from an earlier walk is
   *  told apart from this walk's own. */
  streamMaxLastmod: number;
  /** The walk whose GET_CONTACTS is written (or being written) and that is
   *  not over yet. Only one is ever outstanding. While it is owed its START,
   *  an END with no open iteration is either the end of this walk whose START
   *  was lost or a stale END from an earlier one; see the END handler. */
  walk: ContactsWalk | null;
  /** The walk requested while `walk` was running, sent once it is over. Every
   *  request made in the meantime joins it. */
  nextWalk: ContactsWalk | null;
  /** The walk whose START opened the current iteration. It can differ from
   *  `walk`: the idle watchdog gives a silent walk up (so the next may go)
   *  but leaves its iteration open, so a late END still reconciles it. */
  iterWalk: ContactsWalk | null;
  /** An END held for {@link CONTACTS_SHORT_END_GRACE_MS}; see there. */
  shortEndTimer: ReturnType<typeof setTimeout> | null;
  /** Bumped by every RESP_CONTACTS_START, so the idle watchdog can tell the
   *  iteration it watched from one a listener started during its flush (a
   *  replayed START can reuse the same walk and record count). */
  iterSeq: number;
}

export function createContactsIterRuntime(): ContactsIterRuntime {
  return {
    iterTotal: 0,
    iterCount: 0,
    syncSeen: [],
    resyncTimer: null,
    pendingContactByKey: [],
    refreshTimers: new Map(),
    iterOpen: false,
    iterDeclared: null,
    bulk: false,
    pendingContacts: false,
    pendingDiscovered: false,
    bulkWatchdog: null,
    streamKeys: new Set(),
    lookupKeys: new Set(),
    lookupEpoch: 0,
    heldLookups: [],
    lookupOrder: 0,
    nextWalkHolds: 0,
    streamMaxLastmod: 0,
    walk: null,
    nextWalk: null,
    iterWalk: null,
    shortEndTimer: null,
    iterSeq: 0,
  };
}

// ---- Ingest / app-logic ------------------------------------------------

/** Push the full contact list to consumers. Coalesced during a bulk sync —
 *  see {@link closeContactsBulk}. */
export function emitContacts(ctx: FeatureContext): void {
  if (ctx.rt.contactsIter.bulk) {
    ctx.rt.contactsIter.pendingContacts = true;
    return;
  }
  ctx.events.emit('contacts', ctx.state.getContacts());
}

/** Push the full discovered pool to consumers. Coalesced during a bulk sync. */
export function emitDiscovered(ctx: FeatureContext): void {
  if (ctx.rt.contactsIter.bulk) {
    ctx.rt.contactsIter.pendingDiscovered = true;
    return;
  }
  ctx.events.emit('discovered', ctx.state.discovered.list());
}

/** (Re)arm the idle watchdog so a radio that stops mid-iteration can't strand
 *  consumers on a stale list. When it fires, the walk ends the way an END
 *  would leave it for consumers: snapshots flushed, `syncProgress` settled at
 *  `{ done, total: done }` (the records actually delivered), waiters released.
 *  It never emits `contactsSynced`, which is how an app tells a walk the
 *  watchdog cut short from a complete one. A stream that resumes afterwards
 *  re-arms it, so a second stall settles progress again. */
function armBulkWatchdog(ctx: FeatureContext): void {
  const rt = ctx.rt.contactsIter;
  if (rt.bulkWatchdog) clearTimeout(rt.bulkWatchdog);
  rt.bulkWatchdog = setTimeout(() => {
    rt.bulkWatchdog = null;
    // The iteration this timer watched. A listener below can run frames
    // synchronously (a late END, a new START); anything they finish or start
    // is not this timer's to settle.
    const walk = rt.iterWalk;
    const done = rt.iterCount;
    const seq = rt.iterSeq;
    ctx.log.warn(`contacts walk went silent at ${done}/${rt.iterTotal} — ending it incomplete`);
    // Detached from any consumer call, so a throwing listener here would be an
    // uncaught exception in a timer callback. Log it instead, like the other
    // timers in this file.
    try {
      closeContactsBulk(ctx);
    } catch (err) {
      ctx.log.warn(`contacts bulk flush failed: ${errorMessage(err)}`);
    } finally {
      try {
        // Settle the progress bar, or a walk nobody awaits (one the library
        // started after an advert) would leave it mid-count with no sign the
        // walk is over (#128). The counters stay: the iteration is still open,
        // so a late END or a resumed stream carries on from here.
        if (rt.iterOpen && rt.iterSeq === seq && rt.iterWalk === walk && rt.iterCount === done) {
          ctx.contactsSync({ phase: 'done', done });
        }
      } catch (err) {
        ctx.log.warn(`contacts progress update failed: ${errorMessage(err)}`);
      } finally {
        // The radio went silent mid-walk: stop making callers wait on it, and
        // let the next walk go. The iteration itself stays open (see `iterOpen`).
        // A START during the flush superseded it: its own END or watchdog
        // releases the walk then.
        if (walk && rt.iterSeq === seq) endWalk(ctx, walk);
      }
    }
  }, CONTACTS_BULK_IDLE_MS);
}

/** A thrown value's message, for a log line. Listeners can throw anything. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Open the snapshot-coalescing window and arm the watchdog. A second
 *  RESP_CONTACTS_START while one is already open closes the old window first,
 *  so an abandoned iteration's suppressed snapshot is published rather than
 *  silently absorbed into the new sync. */
function openContactsBulk(ctx: FeatureContext): void {
  if (ctx.rt.contactsIter.bulk) closeContactsBulk(ctx);
  ctx.rt.contactsIter.bulk = true;
  armBulkWatchdog(ctx);
}

/** Close the coalescing window and flush whatever it suppressed. Safe to call
 *  when no window is open. Never emits `contactsSynced` — only a real
 *  RESP_END_OF_CONTACTS reports a completed iteration.
 *
 *  Each snapshot is flushed independently: a listener that throws on
 *  `contacts` must not cost `discovered` listeners their snapshot. The error
 *  still propagates once both have run, so synchronous callers see it. */
export function closeContactsBulk(ctx: FeatureContext): void {
  const rt = ctx.rt.contactsIter;
  if (rt.bulkWatchdog) {
    clearTimeout(rt.bulkWatchdog);
    rt.bulkWatchdog = null;
  }
  // Clear the gate BEFORE flushing, or the emitters just re-pend.
  rt.bulk = false;
  const { pendingContacts, pendingDiscovered } = rt;
  rt.pendingContacts = false;
  rt.pendingDiscovered = false;
  try {
    if (pendingContacts) emitContacts(ctx);
  } finally {
    if (pendingDiscovered) emitDiscovered(ctx);
  }
}

/** Commit a contact and broadcast it: the `contactUpserted` delta plus the
 *  full-list `contacts` snapshot. The single chokepoint for contact writes —
 *  callers must not reach `ctx.state.upsertContact` directly, or consumers
 *  maintaining their own map will silently miss the change. */
export function upsertContact(ctx: FeatureContext, contact: Contact): void {
  ctx.state.upsertContact(contact);
  ctx.events.emit('contactUpserted', contact);
  emitContacts(ctx);
}

/** Drop a contact and broadcast it. The `contactRemoved` delta fires only when
 *  the key was actually present, so a delta always names a contact that
 *  existed; the snapshot fires either way, matching the previous behavior. */
export function removeContact(ctx: FeatureContext, key: string): void {
  const existed = ctx.state.getContact(key) !== null;
  ctx.state.removeContact(key);
  if (existed) ctx.events.emit('contactRemoved', key);
  emitContacts(ctx);
}

/** Whether the firmware would auto-store an advert of this ADV_TYPE, given the
 *  current auto-add config. Used to decide whether to re-sync after a
 *  not-on-radio advert.
 *
 *  The master switch is bit 0 of `manualAddContacts` — firmware
 *  `_prefs.manual_add_contacts`, mirrored from `RESP_SELF_INFO` byte 47 — NOT
 *  the app-side `mode`. `MyMesh::shouldAutoAddContactType` returns `true`
 *  before ever consulting `_prefs.autoadd_config` while that bit is clear, so:
 *
 *    bit 0 clear -> the radio auto-adds every kind; the per-kind flags are inert.
 *    bit 0 set   -> the radio honours the per-kind flags; so do we.
 *
 *  `mode` is deliberately not consulted: the library never writes it, so it
 *  sits at its `'all'` default for any consumer that doesn't seed the mirror
 *  and would short-circuit this to `true` for every advert type. Only
 *  radio-mirrored state can answer a question about what the radio would do. */
export function shouldAutoAdd(ctx: FeatureContext, advType: number): boolean {
  const cfg = ctx.state.getAutoAddConfig();
  if ((cfg.manualAddContacts & 0x01) === 0) return true;
  switch (advType) {
    case ADV_TYPE.REPEATER:
      return cfg.repeater;
    case ADV_TYPE.ROOM:
      return cfg.room;
    case ADV_TYPE.SENSOR:
      return cfg.sensor;
    default:
      return cfg.chat;
  }
}

/** Debounced full re-sync (CMD_GET_CONTACTS) after an auto-addable advert. */
export function scheduleContactsResync(ctx: FeatureContext): void {
  if (ctx.rt.contactsIter.resyncTimer) return;
  ctx.rt.contactsIter.resyncTimer = setTimeout(() => {
    ctx.rt.contactsIter.resyncTimer = null;
    // Queued behind any walk already in flight, so a RESP_ERR BAD_STATE means
    // the radio is still streaming a walk the library gave up on: try again
    // once it has settled.
    void requestContacts(ctx, (ack) => {
      ctx.log.debug(`contacts re-sync refused (${ack.errorCode}); rescheduling`);
      if (ack.errorCode === ERR_CODE.BAD_STATE) scheduleContactsResync(ctx);
    }).catch((err) => {
      ctx.log.warn(`contacts re-sync failed: ${(err as Error).message}`);
    });
  }, 1500);
}

/** Debounced single-contact refresh (CMD_GET_CONTACT_BY_KEY) after a
 *  PUSH_ADVERT or PUSH_PATH_UPDATED. The firmware updates its in-memory record
 *  (name/gps/flags on advert; out_path on path-updated) but only pushes the
 *  32-byte pubkey, so we re-fetch the full record and ingest it so the updated
 *  fields are visible without waiting for a full sync.
 *
 *  The pubkey need NOT already be a known contact: a PUSH_ADVERT is also how the
 *  radio announces a contact it has just auto-added (see `decodeAdvert`), and
 *  this fetch is the only thing that makes such a contact appear live.
 *
 *  `source` flavours the eventual `ingestContact`: 'advert' marks the record
 *  heard-live, 'sync' (the default, used by PUSH_PATH_UPDATED) does not — a
 *  path update is not an advert.
 *
 *  Non-blocking: the fetch is fire-and-forget (no await in the frame handler).
 *  De-duplicated: a per-pubkey entry covers both the 50ms debounce and the
 *  request's round-trip, so a burst of pushes for the same contact fires one
 *  request and a push arriving mid-flight upgrades that entry instead of
 *  issuing a second. */
export function scheduleContactRefresh(ctx: FeatureContext, publicKeyHex: string, source: ContactSource = 'sync'): void {
  // A refresh already scheduled or in flight for this pubkey covers this push —
  // but upgrade a 'sync' refresh to 'advert' first, so a PUSH_ADVERT arriving
  // inside a PUSH_PATH_UPDATED's window still reports as heard-live. The entry
  // lives until the lookup resolves, not just until the timer fires, so this
  // holds for the whole round-trip rather than only the 50ms debounce.
  //
  // Deliberately NOT gated on `pendingContactByKey`: an app-initiated
  // `getContactByKey` parks an entry there too, but it resolves without
  // ingesting, so deferring to it would drop the advert entirely and defeat the
  // point of this function.
  const scheduled = ctx.rt.contactsIter.refreshTimers.get(publicKeyHex);
  if (scheduled) {
    if (source === 'advert') scheduled.source = 'advert';
    return;
  }
  const timer = setTimeout(() => {
    // Fire-and-forget. The entry stays in `refreshTimers` across the round-trip
    // (see above), and `resolvePendingContactByKey` ingests the reply against it.
    getContactByKey(ctx, publicKeyHex)
      .then(() => {
        // A record is ingested by `resolvePendingContactByKey` — the only path
        // that resolves this promise with one — which also retires the entry.
        // Reaching here with the entry still present means the lookup came back
        // empty: RESP_ERR, the 5s timeout, or teardown.
        ctx.rt.contactsIter.refreshTimers.delete(publicKeyHex);
      })
      .catch((err) => {
        ctx.rt.contactsIter.refreshTimers.delete(publicKeyHex);
        ctx.log.warn(`contact refresh failed for ${publicKeyHex.slice(0, 12)}: ${(err as Error).message}`);
      });
  }, 50);
  ctx.rt.contactsIter.refreshTimers.set(publicKeyHex, { timer, source });
}

/** Upsert a contact from a RESP_CONTACT / PUSH_NEW_ADVERT frame. When the
 *  contact matches an existing placeholder (`c:<6-byte-prefix>`), the
 *  placeholder is removed and the messages keyed to it move to the real
 *  contact (see `SessionState.rekeyMessages`): `messageUpserted` fires for
 *  each moved row, then a `messages` snapshot for both keys. */
export function upsertOnRadioContact(ctx: FeatureContext, record: ContactRecord, opts?: { heardLiveMs?: number }): void {
  const fullKey = `c:${record.publicKeyHex}`;
  const prefix6 = record.publicKeyHex.slice(0, 12);
  const existing = ctx.state.getContact(fullKey);
  // A full record never arrives on a PUSH_ADVERT — that frame carries only the
  // pubkey. A record reaches here from a GET_CONTACTS sync, from our own debounced
  // CMD_GET_CONTACT_BY_KEY refresh, from a PUSH_NEW_ADVERT, or from the local echo
  // after CMD_ADD_UPDATE_CONTACT. However it arrives it is the firmware's entire
  // view of the contact, so preserve the local-only fields it doesn't know about.
  const advertOutPathHex = record.outPathLen === 0xff ? '' : record.outPathHex;
  // Don't let a stray advert that reports "no path" wipe a path the user
  // just set manually — the firmware can occasionally re-emit a contact
  // entry with path_len=0 right after we write CMD_ADD_UPDATE_CONTACT (the
  // advert was generated mid-flight). Only allow overwrites when the advert
  // carries a non-empty path, OR when the existing entry wasn't manually
  // set. Auto-learned paths (pathManual=false) still defer to firmware.
  const keepManualPath = advertOutPathHex.length === 0 && existing?.pathManual === true;
  const newOutPathHex = keepManualPath ? (existing.outPathHex ?? '') : advertOutPathHex;
  // The hash size comes from the contact's OWN out_path_len byte (bits 7-6 + 1),
  // never the radio's current path-hash mode — a contact learned in 2-byte mode
  // keeps a 2-byte path even if the radio later switches modes.
  const newOutPathHashSize = keepManualPath ? existing?.outPathHashSize : hashSizeFromOutPathLen(record.outPathLen);
  const pathChanged = (existing?.outPathHex ?? '') !== newOutPathHex;

  // `record.lastAdvertUnix` is ContactInfo.last_advert_timestamp, which the
  // firmware copies straight off the advert packet — it is the ADVERTISING
  // node's own RTC, not ours and not the radio's. Mesh nodes routinely run with
  // unset or badly-skewed clocks, so this value is only a hint.
  //
  // Clamp it to the present first: a node whose clock reads 2031 would otherwise
  // pin lastSeenMs to a future value that the monotonic guard below then makes
  // permanent. Then take the max with what we already had, so an honest
  // app-clock value (the Date.now() stamped by the PUSH_ADVERT handler ~50ms
  // ago) is never overwritten by an older or bogus remote claim. lastSeenMs
  // must never move backwards.
  const advertClaimMs = record.lastAdvertUnix > 0 ? record.lastAdvertUnix * 1000 : 0;
  const advertSeenMs = advertClaimMs > 0 ? Math.min(advertClaimMs, Date.now()) : 0;
  // `heardLiveMs` is our own clock at the moment we heard the advert. It matters
  // most for a contact we are creating for the first time: there is no `existing`
  // to preserve, so without it `bestSeenMs` would collapse to the advertiser's
  // own unverified RTC — exactly the value this guard exists to distrust.
  const bestSeenMs = Math.max(advertSeenMs, existing?.lastSeenMs ?? 0, opts?.heardLiveMs ?? 0);

  const contact: Contact = {
    key: fullKey,
    publicKeyHex: record.publicKeyHex,
    name: record.name || record.publicKeyHex.slice(0, 12),
    kind: advTypeToKind(record.type),
    // undefined, not 0, when nothing is known — the field is optional and a
    // spurious 0 would render as the epoch.
    lastSeenMs: bestSeenMs > 0 ? bestSeenMs : undefined,
    hops: hopsFromOutPathLen(record.outPathLen),
    favourite: (record.flags & 0x01) !== 0,
    telemetryPerms: telemetryPermsFromFlags(record.flags),
    remoteCliAllowed: remoteCliAllowedFromFlags(record.flags),
    outPathHex: newOutPathHex || undefined,
    outPathHashSize: newOutPathHex ? newOutPathHashSize : existing?.outPathHashSize,
    preferDirect: existing?.preferDirect,
    // If the radio's view of the path drifted away from a path the user set
    // by hand, drop the manual flag — the firmware is the source of truth.
    pathManual: pathChanged ? false : existing?.pathManual,
    pathLearnedAt: pathChanged && newOutPathHex ? Date.now() : existing?.pathLearnedAt,
    // Adverts carry the radio's last GPS fix. 0/0 is the firmware default for
    // radios without a GPS module — treat as "no fix" and fall back to the
    // last known position instead of nuking it.
    gpsLat: record.gpsLat !== 0 || record.gpsLon !== 0 ? record.gpsLat : existing?.gpsLat,
    gpsLon: record.gpsLat !== 0 || record.gpsLon !== 0 ? record.gpsLon : existing?.gpsLon,
  };
  // Reconcile a synth placeholder we created for a prior incoming DM whose
  // sender we hadn't seen an advert for yet. Done BEFORE the upsert so
  // consumers never observe the placeholder and the real contact at once.
  const placeholderKey = `c:${prefix6}`;
  const reconciling = placeholderKey !== fullKey && ctx.state.getContact(placeholderKey) !== null;
  if (reconciling) {
    removeContact(ctx, placeholderKey);
    ctx.log.debug(`reconciled placeholder ${placeholderKey} → ${fullKey}`);
  }

  upsertContact(ctx, contact);

  // Move the DMs filed under the placeholder to the real contact. Done after
  // the upsert so the contact already exists when consumers re-render. Each
  // moved row is announced on `messageUpserted` (its key changed) so
  // consumers that persist by id see the move, as on the retry-merge path.
  if (reconciling) {
    const moved = ctx.state.rekeyMessages(placeholderKey, fullKey, record.publicKeyHex);
    if (moved.length > 0) {
      for (const m of moved) {
        // A listener may remove a later row while handling an earlier one;
        // announce the row as stored now, and skip it if it's gone.
        const current = ctx.state.getMessage(m.id);
        if (current) ctx.events.emit('messageUpserted', current);
      }
      ctx.events.emit('messages', placeholderKey, ctx.state.getMessagesForKey(placeholderKey));
      ctx.events.emit('messages', fullKey, ctx.state.getMessagesForKey(fullKey));
    }
  }
}

/** Upsert a contact heard from RESP_CONTACT (sync, on-radio) or
 *  PUSH_NEW_ADVERT (live advert — on-radio only if already in the store).
 *  Always records into the discovered pool with an app-tracked first-heard.
 *
 *  `opts.onRadio` overrides the source-derived guess for callers that know
 *  better. A record fetched by CMD_GET_CONTACT_BY_KEY is on the radio by
 *  construction — the radio answered for it — even when `source` is 'advert'
 *  and our own map had never heard of the pubkey. */
export function ingestContact(
  ctx: FeatureContext,
  record: ContactRecord,
  source: ContactSource,
  opts?: { onRadio?: boolean },
): void {
  const fullKey = `c:${record.publicKeyHex}`;
  const alreadyOnRadio = ctx.state.getContact(fullKey) !== null;
  const onRadio = opts?.onRadio ?? (source === 'sync' ? true : alreadyOnRadio);

  // First-ever sighting: no row in the discovered pool yet (checked before
  // the upsert below). Only a live advert is a "discovery" — a GET_CONTACTS
  // sync is just the device listing what it already stores.
  const isNewDiscovery = source === 'advert' && ctx.state.discovered.get(record.publicKeyHex) === null;

  const nowMs = Date.now();
  const heardLive = source === 'advert';

  ctx.state.discovered.upsert(record, {
    onRadio,
    nowMs,
    heardLive,
    // A sync or GET_CONTACT_BY_KEY record is the radio's stored entry; a
    // PUSH_NEW_ADVERT record has zeroed flags.
    flagsFromRadio: source === 'sync' || opts?.onRadio === true,
  });

  if (onRadio) {
    // Only a live advert licenses stamping our own clock as the last-seen time;
    // a GET_CONTACTS sync is the radio listing what it stores, which says nothing
    // about when the node last transmitted.
    upsertOnRadioContact(ctx, record, { heardLiveMs: heardLive ? nowMs : 0 });
  }
  emitDiscovered(ctx);

  if (isNewDiscovery) {
    ctx.events.emit('contactDiscovered', {
      key: fullKey,
      name: record.name || record.publicKeyHex.slice(0, 12),
      kind: advTypeToKind(record.type),
    });
  }

  // A refused advert (PUSH_NEW_ADVERT 0x8a) of a kind the radio auto-adds means
  // our contact map is behind the radio's, so walk it. The firmware has THREE
  // refusal early-returns in `BaseChatMesh::onAdvertRecv`, all emitting 0x8a
  // (see PUSH.NEW_ADVERT in src/protocol/codes.ts): (a) auto-add is off for that
  // contact type (`shouldAutoAddContactType` false), (b) the advert exceeded
  // `getAutoAddMaxHops()`, (c) `allocateContactSlot()` returned NULL (contact
  // store full). Only (a) is gated here, by `shouldAutoAdd`. (b) and (c) are
  // INTENTIONAL residuals: each still schedules a walk that cannot produce the
  // contact, and that is the trade we chose.
  //
  //   (b) max hops — DECLINED, not infeasible. `record.outPathLen` and
  //       `hopsFromOutPathLen` are both in hand right here, so the comparison
  //       against `radioMaxHops` is writable today; we decline it because it
  //       would mean guessing the firmware's exact semantics against
  //       `getAutoAddMaxHops()` (`>` vs `>=`, and which hop count it compares),
  //       and the failure modes are asymmetric — a wrong gate SUPPRESSES a
  //       legitimate re-sync, which is worse than an occasional redundant walk.
  //       `radioMaxHops` defaults to 0 = no limit (src/model/types.ts), so this
  //       residual only reaches consumers who deliberately set a hop limit.
  //       Pinned as deliberate by the "max-hop refusal" case in
  //       tests/integration/inbound/auto-add-resync.test.ts. Do not add the hop
  //       gate here without firmware evidence of the exact comparison.
  //   (c) contact store full — the radio reports that condition separately as
  //       PUSH_CONTACTS_FULL (0x90, surfaced as the `contactsFull` event), which
  //       is where a consumer should handle it.
  if (source === 'advert' && !onRadio && shouldAutoAdd(ctx, record.type)) {
    scheduleContactsResync(ctx);
  }

  // Single chokepoint for both sync (RESP_CONTACT) and advert ingestion — one
  // emit surfaces the raw decoded record to consumers that persist it.
  ctx.events.emit('contactObserved', record, source);
}

// ---- Inbound feature ---------------------------------------------------

/** Abandon any in-flight GET_CONTACTS iteration: flush the coalescing window
 *  and forget the walk, so an END_OF_CONTACTS arriving afterwards is treated as
 *  an orphan rather than closing a walk that no longer exists. Firmware clears
 *  its own iterator on CMD_APP_START, so a reconnect can never resume it. */
export function abandonContactsIter(ctx: FeatureContext): void {
  const it = ctx.rt.contactsIter;
  it.iterOpen = false;
  it.iterDeclared = null;
  // The walk's counters go too: a late END must find nothing to finish, or it
  // would move the progress bar and flush a snapshot on a dead link.
  it.iterCount = 0;
  it.iterTotal = 0;
  // Lookups held behind a walk must not be written to a link that has gone
  // when the walk ends below.
  dropHeldLookups(ctx);
  // Every walk goes with the link. One not yet written never will be: its
  // callers get the disconnect as an error, like a write on a dead link.
  const queued = it.nextWalk;
  it.nextWalk = null;
  it.iterWalk = null;
  if (it.walk) endWalk(ctx, it.walk);
  if (queued) {
    queued.written.reject(new Error('connection closed before GET_CONTACTS was sent'));
    endWalk(ctx, queued);
  }
  clearShortEnd(ctx);
  resetWalkRecords(ctx);
  closeContactsBulk(ctx);
}

/** Forget the records the current walk has delivered. */
function resetWalkRecords(ctx: FeatureContext): void {
  const it = ctx.rt.contactsIter;
  it.syncSeen = [];
  it.streamKeys = new Set();
  it.lookupKeys = new Set();
  it.streamMaxLastmod = 0;
}

function clearShortEnd(ctx: FeatureContext): void {
  const it = ctx.rt.contactsIter;
  if (it.shortEndTimer) {
    clearTimeout(it.shortEndTimer);
    it.shortEndTimer = null;
  }
}

/** Request a CMD_GET_CONTACTS walk (unfiltered). Every GET_CONTACTS the
 *  library sends goes through here, and only one is ever outstanding: a
 *  request made while a walk is in flight waits for it to end, and every
 *  request made in that time shares the one walk that follows. A walk that
 *  started earlier is never joined, since it may already have streamed past a
 *  contact stored since. A walk also waits while a getContactByKey lookup or
 *  its tombstone is queued, and lookups requested meanwhile wait for the walk
 *  (see lookupContactByKey), so the two never overlap.
 *
 *  Resolves once this request's GET_CONTACTS is written; rejects if the write
 *  fails, or the link goes before the walk's turn comes. The handle's
 *  promises then track this walk alone, so another walk's END can never end
 *  a caller's wait (#108). `onErr` runs if the radio refuses the request. */
export async function requestContacts(ctx: FeatureContext, onErr?: (ack: AckResult) => void): Promise<ContactsWalkHandle> {
  const it = ctx.rt.contactsIter;
  let walk: ContactsWalk;
  if (it.walk === null && it.pendingContactByKey.length === 0) {
    walk = newWalk();
    sendWalk(ctx, walk);
  } else {
    if (it.nextWalk === null) it.nextWalk = newWalk();
    walk = it.nextWalk;
  }
  if (onErr) walk.onErr.push(onErr);
  await walk.written.promise;
  return { started: walk.started.promise, done: walk.done.promise };
}

function newWalk(): ContactsWalk {
  const walk: ContactsWalk = {
    onErr: [],
    written: deferred(),
    started: deferred(),
    done: deferred(),
    startTimer: null,
    recordsBeforeStart: 0,
    releaseSlot: null,
    startLost: false,
    afterRetired: false,
    over: false,
  };
  // A caller that never awaits the write (or stops awaiting it) must not turn
  // a failed one into an unhandled rejection.
  walk.written.promise.catch(() => undefined);
  return walk;
}

/** Write a walk's GET_CONTACTS and note that its START is owed, so an END
 *  arriving in its place still ends the walk if the START was lost. */
function sendWalk(ctx: FeatureContext, walk: ContactsWalk): void {
  const it = ctx.rt.contactsIter;
  // An iteration still open here belongs to a walk the idle watchdog gave up.
  // Retire it before the new walk goes: otherwise this walk's records (with
  // its START lost) or END would be judged against the old walk's declared
  // count and records, and could prune a contact neither walk streamed. Its
  // late END, if any, now arrives ahead of this walk's START and is held as a
  // possibly stale one.
  if (it.iterOpen) {
    ctx.log.debug('retiring a given-up contacts iteration before the next walk');
    walk.afterRetired = true;
    it.iterOpen = false;
    it.iterDeclared = null;
    it.iterWalk = null;
    it.iterCount = 0;
    it.iterTotal = 0;
    clearShortEnd(ctx);
    resetWalkRecords(ctx);
    try {
      closeContactsBulk(ctx);
    } catch (err) {
      ctx.log.warn(`contacts bulk flush failed: ${(err as Error).message}`);
    }
  }
  it.walk = walk;
  walk.startTimer = setTimeout(() => {
    walk.startTimer = null;
    ctx.log.debug('GET_CONTACTS never answered — giving the walk up');
    endWalk(ctx, walk);
  }, CONTACTS_START_OWED_MS);
  ctx
    .writeExpectingReply(
      encodeGetContacts(),
      RESP.CONTACTS_START,
      (ack) => {
        // The radio answers in order, so this refusal is this walk's: no
        // iteration started, and nothing more will come for it.
        settleOwedStart(walk);
        for (const handler of walk.onErr) handler(ack);
        endWalk(ctx, walk);
      },
      (release) => {
        walk.releaseSlot = release;
      },
    )
    .then(
      () => walk.written.resolve(),
      (err: unknown) => {
        walk.written.reject(err instanceof Error ? err : new Error(String(err)));
        endWalk(ctx, walk);
      },
    );
}

/** The walk's START has arrived (or will not): stop owing it. Returns whether
 *  it was still owed. */
/** An END stood in for the walk's START: the START is not coming, so free
 *  its reply slot. */
function startWasLost(walk: ContactsWalk): void {
  settleOwedStart(walk);
  walk.startLost = true;
  walk.releaseSlot?.();
}

function settleOwedStart(walk: ContactsWalk): boolean {
  if (walk.startTimer === null) return false;
  clearTimeout(walk.startTimer);
  walk.startTimer = null;
  walk.started.resolve();
  return true;
}

/** The walk is over: resolve its waiters and, if it was the one in flight,
 *  write the lookups held behind it, or else send the walk queued behind it.
 *  Safe to call more than once. */
function endWalk(ctx: FeatureContext, walk: ContactsWalk): void {
  if (walk.over) return;
  walk.over = true;
  settleOwedStart(walk);
  walk.started.resolve();
  walk.done.resolve(ctx.state.getContacts());
  const it = ctx.rt.contactsIter;
  if (it.walk !== walk) return;
  it.walk = null;
  // With no iteration open, a held END can only be one waiting on this walk's
  // START, which is no longer coming.
  if (!it.iterOpen) clearShortEnd(ctx);
  // Lookups held behind this walk go first; the next walk then waits for them
  // to leave the queue. Not before the whole batch is out, though: a lookup
  // answered while it is being written would otherwise empty the queue and
  // send the next walk ahead of the rest of the batch.
  const held = it.heldLookups.splice(0);
  holdingNextWalk(ctx, () => {
    for (const h of held) h.release(true);
  });
}

/** Run `fn` with the queued walk held back, then send it if nothing else
 *  stands in its way. */
function holdingNextWalk<T>(ctx: FeatureContext, fn: () => T): T {
  const it = ctx.rt.contactsIter;
  it.nextWalkHolds += 1;
  try {
    return fn();
  } finally {
    it.nextWalkHolds -= 1;
    sendNextWalkIfIdle(ctx);
  }
}

/** Send the queued walk if nothing stands in its way: no walk in flight and
 *  no lookup (or lookup tombstone) queued. */
function sendNextWalkIfIdle(ctx: FeatureContext): void {
  const it = ctx.rt.contactsIter;
  const next = it.nextWalk;
  if (next === null || it.walk !== null || it.nextWalkHolds > 0 || it.pendingContactByKey.length > 0) return;
  it.nextWalk = null;
  sendWalk(ctx, next);
}

/** Resolve every lookup held behind a walk as a miss, without writing it. */
function dropHeldLookups(ctx: FeatureContext): void {
  for (const h of ctx.rt.contactsIter.heldLookups.splice(0)) h.release(false);
}

/** Clear the iterator counters + any pending resync (called on stop). */
export function resetContactsIter(ctx: FeatureContext): void {
  abandonContactsIter(ctx);
  if (ctx.rt.contactsIter.resyncTimer) {
    clearTimeout(ctx.rt.contactsIter.resyncTimer);
    ctx.rt.contactsIter.resyncTimer = null;
  }
  clearPendingContactByKey(ctx);
  for (const entry of ctx.rt.contactsIter.refreshTimers.values()) {
    clearTimeout(entry.timer);
  }
  ctx.rt.contactsIter.refreshTimers.clear();
}

// ---- getContactByKey correlation ---------------------------------------

/** An entry has left the lookup queue: stop its timer and release the
 *  same-key lookups waiting on it. */
function leaveContactByKey(entry: PendingContactByKey, proceed = true): void {
  clearTimeout(entry.timer);
  const waiters = entry.onLeave ?? [];
  entry.onLeave = undefined;
  for (const w of waiters) w(proceed);
}

function removePendingContactByKey(ctx: FeatureContext, entry: PendingContactByKey): void {
  const i = ctx.rt.contactsIter.pendingContactByKey.indexOf(entry);
  if (i !== -1) ctx.rt.contactsIter.pendingContactByKey.splice(i, 1);
  leaveContactByKey(entry);
  sendNextWalkIfIdle(ctx);
}

/** A lookup timed out. The firmware answers every CMD_GET_CONTACT_BY_KEY at
 *  once (RESP_CONTACT, or RESP_ERR NOT_FOUND), so the answer is most likely
 *  late rather than lost: leave the entry in place as a tombstone that drops
 *  it, so a late NOT_FOUND can't fail the next command (#102). The tombstone
 *  expires after GET_CONTACT_BY_KEY_TOMBSTONE_MS in case the answer was lost.
 *  A lookup marked `replyMaybeTaken` is removed outright: its own answer may
 *  already have gone to a tombstone, and a second tombstone would take the
 *  next command's answer too. Either way its answer may still come once the
 *  entry is gone, so it is counted as orphaned (see orphanContactByKey). */
function retireContactByKey(ctx: FeatureContext, entry: PendingContactByKey): void {
  if (entry.replyMaybeTaken) {
    orphanContactByKey(ctx, entry);
    return;
  }
  entry.tombstone = true;
  entry.timer = setTimeout(() => orphanContactByKey(ctx, entry), GET_CONTACT_BY_KEY_TOMBSTONE_MS);
}

/** Drop a lookup whose answer may still come, with nothing left to drop a
 *  NOT_FOUND: an orphaned reply (replyOrder.noteReplyOrphaned). A late
 *  RESP_CONTACT answer doesn't count it down, so it stays counted until the
 *  link goes or an unclaimed RESP_OK / ERR / SENT comes. */
function orphanContactByKey(ctx: FeatureContext, entry: PendingContactByKey): void {
  if (!ctx.rt.contactsIter.pendingContactByKey.includes(entry)) return;
  // Count it first: removing it writes the same-key lookups held behind it,
  // and a write that drops the link tears down (and zeroes the count) at once.
  noteReplyOrphaned(ctx);
  removePendingContactByKey(ctx, entry);
}

/** Resolve a pending getContactByKey whose pubkey matches this RESP_CONTACT
 *  record, so a solicited reply isn't folded into the bulk-sync iterator.
 *  Returns true when the frame was consumed as a getContactByKey reply. */
function resolvePendingContactByKey(ctx: FeatureContext, record: ContactRecord): boolean {
  const queue = ctx.rt.contactsIter.pendingContactByKey;
  // Lookups for one key are written one at a time (see getContactByKey), so
  // at most one entry matches and the record is its answer.
  const entry = queue.find((e) => e.publicKeyHex === record.publicKeyHex);
  if (!entry) return false;
  // A tombstone's late answer only clears the tombstone. The record goes on
  // as it would have with no lookup waiting. No walk of ours runs while a
  // lookup or tombstone is queued (see lookupContactByKey), so an iteration
  // open here is one the library is no longer running: a walk the idle
  // watchdog gave up, or a START nobody asked for. Its records may still
  // stream, and clearing the tombstone for one of those rows would let the
  // lookup's own late NOT_FOUND fail the next command. So the tombstone stays
  // until it drops a RESP_ERR or expires. The cost: if the record really was
  // the lookup's answer, the tombstone drops the next lookup-shaped RESP_ERR,
  // and the command it belonged to times out instead of failing with it.
  if (entry.tombstone) {
    if (ctx.rt.contactsIter.iterOpen) return false;
    removePendingContactByKey(ctx, entry);
    ctx.log.debug(`late RESP_CONTACT for ${record.publicKeyHex.slice(0, 12)}: its lookup already timed out`);
    return false;
  }
  removePendingContactByKey(ctx, entry);
  entry.resolve(record);

  // The radio sends one RESP_CONTACT per request, and the waiter resolved above
  // is simply the oldest one for this pubkey — which may be an app-initiated
  // `getContactByKey` that resolves without ingesting, starving a refresh racing
  // it for the same key. So the refresh entry, not the waiter, owns the ingest:
  // this is the single path by which a solicited record ever surfaces, so doing
  // it here runs exactly once however the waiters happened to be ordered. Retire
  // the entry too, so it cannot fire a second request.
  const refresh = ctx.rt.contactsIter.refreshTimers.get(record.publicKeyHex);
  if (refresh) {
    clearTimeout(refresh.timer);
    ctx.rt.contactsIter.refreshTimers.delete(record.publicKeyHex);
    // The radio answering for this key is proof it holds the contact, whatever
    // our own map said a moment ago. "Is it on the radio" and "did we hear it
    // live" are independent facts; deriving the former from `source` would drop
    // exactly the newly auto-added contact this path exists to rescue.
    ingestContact(ctx, record, refresh.source, { onRadio: true });
    ctx.log.debug(`refreshed contact ${record.publicKeyHex.slice(0, 12)} after push`);
  }
  return true;
}

/** Write-order stamp of the oldest pending getContactByKey. */
export function contactByKeyHeadSeq(ctx: FeatureContext): number | undefined {
  return ctx.rt.contactsIter.pendingContactByKey[0]?.seq;
}

/** Resolve every in-flight getContactByKey as a miss and drop the tombstones,
 *  on disconnect or stop. Lookups still waiting to be written resolve as
 *  misses too, rather than being written to a link that has gone. */
export function clearPendingContactByKey(ctx: FeatureContext): void {
  const queue = ctx.rt.contactsIter.pendingContactByKey;
  ctx.rt.contactsIter.lookupEpoch += 1;
  dropHeldLookups(ctx);
  for (const entry of queue.splice(0)) {
    leaveContactByKey(entry, false);
    entry.resolve(null);
  }
}

/** Whether a RESP_ERR with this error byte can answer a getContactByKey.
 *  The firmware answers a lookup it can't serve with ERR_CODE_NOT_FOUND only
 *  (CMD_GET_CONTACT_BY_KEY in examples/companion_radio/MyMesh.cpp), so any
 *  other code belongs to another command. A bare RESP_ERR (no error byte)
 *  can't be ruled out. */
export function contactByKeyTakesErr(errorCode: number | undefined): boolean {
  return errorCode === undefined || errorCode === ERR_CODE.NOT_FOUND;
}

/** Resolve the oldest pending getContactByKey with null. The session routes a
 *  RESP_ERR (NOT_FOUND) here when this lookup is the oldest command still
 *  waiting for an answer. A tombstone drops the RESP_ERR instead and calls
 *  `onDropped`, where the session marks the next waiter in write order
 *  `replyMaybeTaken`. That runs before the same-key lookups held behind the
 *  entry are released and written, so none of them can be marked for an
 *  error that arrived before it was sent. Returns true when a lookup or its
 *  tombstone was queued. */
export function failPendingContactByKey(ctx: FeatureContext, onDropped?: () => void): boolean {
  const entry = ctx.rt.contactsIter.pendingContactByKey.shift();
  if (!entry) return false;
  clearTimeout(entry.timer);
  if (entry.tombstone) {
    ctx.log.debug('late RESP_ERR dropped: its getContactByKey already timed out');
    onDropped?.();
  } else {
    entry.resolve(null);
  }
  leaveContactByKey(entry);
  sendNextWalkIfIdle(ctx);
  return true;
}

/** Look up a single contact on the radio by public key (CMD_GET_CONTACT_BY_KEY).
 *  Resolves the contact record, or null when the radio doesn't have it. A
 *  lookup requested while a contacts walk is in flight or queued is written
 *  once that walk is over, and its timeout starts then. */
export function getContactByKey(ctx: FeatureContext, destPublicKeyHex: string): Promise<ContactRecord | null> {
  const frame = encodeGetContactByKey(destPublicKeyHex);
  // encodeGetContactByKey already validated the key; normalise to lowercase hex
  // for the pending-lookup match (record.publicKeyHex is lowercase from decode).
  const publicKeyHex = parsePublicKey(destPublicKeyHex, 'get contact').toString('hex');
  return lookupContactByKey(ctx, frame, publicKeyHex, false, ++ctx.rt.contactsIter.lookupOrder);
}

function lookupContactByKey(
  ctx: FeatureContext,
  frame: Buffer,
  publicKeyHex: string,
  afterWalk: boolean,
  order: number,
): Promise<ContactRecord | null> {
  const it = ctx.rt.contactsIter;
  // A RESP_CONTACT names its key but not its request, so while a walk streams
  // a lookup's answer can't be told apart from a walk row for the same key.
  // Hold the lookup until the walk in flight, or the one queued, is over (#116).
  // A walk queued behind lookups holds new ones too, so it can't be starved.
  // `afterWalk` marks a lookup the walk's end already released: it goes ahead
  // of the walk queued next, which waits for it to leave the queue.
  if (!afterWalk && (it.walk !== null || it.nextWalk !== null)) {
    const epoch = it.lookupEpoch;
    return new Promise<ContactRecord | null>((resolve, reject) => {
      // In request order: a same-key lookup released from behind an earlier
      // one can join after a later lookup for that key was already held.
      const at = it.heldLookups.findIndex((h) => h.order > order);
      it.heldLookups.splice(at === -1 ? it.heldLookups.length : at, 0, {
        order,
        release: (proceed) => {
          if (!proceed || epoch !== it.lookupEpoch) resolve(null);
          else lookupContactByKey(ctx, frame, publicKeyHex, true, order).then(resolve, reject);
        },
      });
    });
  }
  // A RESP_CONTACT names its key but not its request. While an earlier lookup
  // for this key (or its tombstone) is queued, a record for the key can't be
  // told apart from that lookup's answer: a late one would resolve this
  // lookup with a stale record and leave this lookup's own answer to settle
  // another command. So write this lookup only once the earlier entry has
  // left the queue, and start its timeout then.
  const ahead = ctx.rt.contactsIter.pendingContactByKey.find((e) => e.publicKeyHex === publicKeyHex);
  if (ahead) {
    const epoch = ctx.rt.contactsIter.lookupEpoch;
    return new Promise<ContactRecord | null>((resolve, reject) => {
      ahead.onLeave ??= [];
      // Queue the lookup in the same turn the earlier entry leaves, not in a
      // later microtask, so a stop() or reconnect in that turn finds it.
      ahead.onLeave.push((proceed) => {
        // A release can come after the link went: releasing an earlier held
        // lookup may write it, and a transport that drops synchronously on
        // that write clears the queue before this one is released.
        if (!proceed || epoch !== ctx.rt.contactsIter.lookupEpoch) resolve(null);
        else lookupContactByKey(ctx, frame, publicKeyHex, afterWalk, order).then(resolve, reject);
      });
    });
  }
  return new Promise<ContactRecord | null>((resolve, reject) => {
    const entry: PendingContactByKey = {
      publicKeyHex,
      seq: nextReplySeq(ctx),
      resolve,
      timer: setTimeout(() => {
        retireContactByKey(ctx, entry);
        resolve(null);
      }, GET_CONTACT_BY_KEY_TIMEOUT_MS),
    };
    ctx.rt.contactsIter.pendingContactByKey.push(entry);
    ctx.writeFrame(frame).catch((err) => {
      // A write that fails after the timeout never reached the radio, so no
      // answer is coming for its tombstone.
      removePendingContactByKey(ctx, entry);
      reject(err as Error);
    });
  });
}

/** End the current walk: reconcile the store when `complete`, flush the
 *  coalesced snapshots, settle the progress bar and waiters, and report a
 *  `contactsSynced` summary for a complete walk. */
function finishContactsIter(
  ctx: FeatureContext,
  walk: ContactsWalk | null,
  endLastmod: number | null,
  complete: boolean,
): void {
  const it = ctx.rt.contactsIter;
  const declared = it.iterDeclared;
  clearShortEnd(ctx);
  it.iterOpen = false;
  it.iterDeclared = null;
  it.iterWalk = null;
  // Firmware's own END for this walk carries the max lastmod streamed, so the
  // END that reaches here either matches it or was held through the grace
  // without a matching one arriving. Then report the lower of the two: a
  // cursor above what this walk streamed could skip a contact stored with an
  // older lastmod (CMD_ADD_UPDATE_CONTACT takes it from the app), while a
  // lower one only re-reads a few. A truncated END (null) reports no cursor.
  const mostRecent = endLastmod === null ? null : Math.min(endLastmod, it.streamMaxLastmod);
  ctx.log.debug(`contacts iterator done: ${it.iterCount}/${it.iterTotal} most_recent_lastmod=${mostRecent}`);
  // A listener can throw from any emit below. The walk must still end, or its
  // caller and every walk queued behind it would wait until a disconnect.
  // Only a walk whose finish ran cleanly reports a summary, though: a cursor
  // for a store a listener left half reconciled could skip what it missed.
  let clean = false;
  try {
    if (complete) {
      const seen = it.syncSeen;
      ctx.state.discovered.reconcileOnRadio(seen);
      const seenSet = new Set(seen.map((pk) => `c:${pk}`));
      for (const c of ctx.state.getContacts()) {
        if (!seenSet.has(c.key) && c.publicKeyHex.length >= 64) {
          removeContact(ctx, c.key);
        }
      }
    } else {
      ctx.log.warn(`contacts iteration incomplete (${it.streamKeys.size}/${declared ?? '?'} records) — skipping reconcile`);
    }
    clean = true;
  } finally {
    resetWalkRecords(ctx);
    // Flush unconditionally: reconcileOnRadio rewrote on_radio across the
    // pool without going through an emit helper, so an iteration that
    // delivered nothing still has state consumers must see.
    it.pendingContacts = true;
    it.pendingDiscovered = true;
    // Snap contact total to the actual delivered count so the bar reads N/N
    // even if the radio's CONTACTS_START total was optimistic.
    const done = it.iterCount;
    it.iterTotal = 0;
    it.iterCount = 0;
    let flushed = false;
    try {
      closeContactsBulk(ctx);
      flushed = true;
    } finally {
      try {
        ctx.contactsSync({ phase: 'done', done });
        // Only a whole walk reports a summary: an incomplete one's cursor
        // could skip records that were lost in transit.
        if (complete && clean && flushed) {
          ctx.events.emit('contactsSynced', { count: done, mostRecentLastmod: mostRecent });
        }
      } finally {
        // Last, so a listener's own getContacts() queues a fresh walk rather
        // than finding this one still in flight.
        if (walk) endWalk(ctx, walk);
      }
    }
  }
}

/** Handle one RESP_CONTACT: a getContactByKey answer or a walk row. */
function handleContactRecord(ctx: FeatureContext, frame: Buffer): void {
  const record = decodeContact(frame);
  // A solicited getContactByKey reply is consumed here, not folded into the
  // bulk-sync iterator (RESP_CONTACT is shared between the two).
  if (record && resolvePendingContactByKey(ctx, record)) {
    // ...but still count it as seen while a bulk window is open. The radio
    // answers a CMD_GET_CONTACT_BY_KEY immediately, even mid-enumeration.
    // The library holds lookups while its own walk runs, but a walk the
    // idle watchdog gave up (or a START nobody asked for) can leave an
    // iteration open, so a solicited reply can still interleave with the
    // stream. RESP_END_OF_CONTACTS
    // prunes every contact missing from `syncSeen`, and the iterator may
    // never emit this one (it can be auto-added into an already-streamed
    // slot). The radio answering for the key is itself proof it is stored,
    // so recording it here can never wrongly spare a stale row. It does not
    // count toward the walk's completeness, though: see `streamKeys`.
    const it = ctx.rt.contactsIter;
    if (it.bulk) it.syncSeen.push(record.publicKeyHex);
    if (it.iterOpen && !it.streamKeys.has(record.publicKeyHex)) it.lookupKeys.add(record.publicKeyHex);
    return;
  }
  if (record) {
    const it = ctx.rt.contactsIter;
    const key = record.publicKeyHex;
    // A record with no iteration open while a START is owed: that START
    // was lost, and this is the walk streaming without it.
    if (!it.iterOpen && it.walk?.startTimer && !it.walk.afterRetired) it.walk.recordsBeforeStart += 1;
    it.syncSeen.push(key);
    // Only a key new to this walk, and not one a lookup already answered,
    // is evidence the stream itself moved on; see `lookupKeys`.
    if (!it.streamKeys.has(key) && !it.lookupKeys.has(key)) {
      it.streamKeys.add(key);
      if (record.lastmod > it.streamMaxLastmod) it.streamMaxLastmod = record.lastmod;
      // The walk is still streaming, so an END held before this record was
      // a stale one from an earlier walk: this walk's own END is to come.
      if (it.shortEndTimer) {
        ctx.log.warn('contacts walk continued after a held RESP_END_OF_CONTACTS — treating that END as stale');
        clearShortEnd(ctx);
      }
    }
    ingestContact(ctx, record, 'sync');
    ctx.rt.contactsIter.iterCount += 1;
    // Also while the window is closed but the iteration open: the watchdog
    // gave the walk up and the radio resumed it, and may stall again.
    if (ctx.rt.contactsIter.bulk || ctx.rt.contactsIter.iterOpen) armBulkWatchdog(ctx);
    // Self-heal if the radio's CONTACTS_START total was optimistic (or
    // never arrived): never let `done` exceed `total`, which would render
    // as e.g. "41/40" in the footer.
    if (ctx.rt.contactsIter.iterCount > ctx.rt.contactsIter.iterTotal) {
      ctx.rt.contactsIter.iterTotal = ctx.rt.contactsIter.iterCount;
    }
    ctx.contactsSync({
      phase: 'progress',
      done: ctx.rt.contactsIter.iterCount,
      total: ctx.rt.contactsIter.iterTotal,
    });
  }
}

export const contactsFeature: Feature = {
  handles: [RESP.CONTACTS_START, RESP.CONTACT, RESP.END_OF_CONTACTS, PUSH.NEW_ADVERT, PUSH.ADVERT, PUSH.CONTACT_DELETED],
  handle: (code, frame, ctx) => {
    if (code === RESP.CONTACTS_START) {
      const total = decodeContactsStart(frame);
      // Any START begins a new walk on the radio, decodable or not.
      const it = ctx.rt.contactsIter;
      it.iterCount = 0;
      it.iterSeq += 1;
      // The radio answers in order, so this START is the walk in flight's,
      // if it is still owed one. A START nobody asked for (a replay) restarts
      // the iteration under the walk it already belonged to.
      const owed = it.walk !== null && settleOwedStart(it.walk);
      if (owed) {
        // Firmware writes a walk's END before the next walk's START, so an END
        // held because it arrived first was a stale one from an earlier walk.
        if (it.shortEndTimer && !it.iterOpen) {
          ctx.log.warn('RESP_CONTACTS_START followed a held RESP_END_OF_CONTACTS — treating that END as stale');
        }
        it.iterWalk = it.walk;
      }
      clearShortEnd(ctx);
      resetWalkRecords(ctx);
      if (total !== null) {
        ctx.rt.contactsIter.iterTotal = total;
        ctx.log.debug(`contacts iterator starting: total=${total}`);
      } else {
        ctx.log.warn('truncated RESP_CONTACTS_START: this iteration will not prune');
      }
      ctx.rt.contactsIter.iterOpen = true;
      ctx.rt.contactsIter.iterDeclared = total;
      openContactsBulk(ctx);
      ctx.contactsSync({ phase: 'start', total });
      return;
    }
    if (code === RESP.CONTACT) {
      // A lookup this record answers (or the tombstone it clears) may be the
      // last thing a queued walk waits for. Send that walk only once this
      // record is handled, or a walk answered at once could store a newer
      // record that this older one then overwrites.
      holdingNextWalk(ctx, () => handleContactRecord(ctx, frame));
      return;
    }
    if (code === RESP.END_OF_CONTACTS) {
      const mostRecent = decodeEndOfContacts(frame);
      const it = ctx.rt.contactsIter;
      // Stock firmware sends exactly one END per START, so everything below is
      // defensive against duplicated/dropped frames (#7). Two separate
      // questions: does this END finish a walk somebody is waiting on, and may
      // it prune the store against `syncSeen`?
      //
      // No walk open and no GET_CONTACTS owed a START: a pure duplicate.
      // Ignore it — it would otherwise prune every full-key contact against an
      // empty seen-set and report a `contactsSynced` whose cursor could skip
      // what it dropped.
      const owedWalk = it.walk?.startTimer ? it.walk : null;
      if (!it.iterOpen && owedWalk === null) {
        ctx.log.warn(`ignoring RESP_END_OF_CONTACTS with no open iteration (most_recent_lastmod=${mostRecent})`);
        return;
      }
      // No walk open, but a request is owed its START. Either the START was
      // lost and this END stands in for it, or this is a stale END from an
      // earlier walk the radio finished just before reading our GET_CONTACTS
      // (it writes that END before our START), with our START still to come
      // (#107). Records streamed since the request prove the former: end the
      // walk now so waiters and the progress bar settle, but without a
      // declared count it can never reconcile.
      if (owedWalk !== null && !it.iterOpen) {
        if (owedWalk.recordsBeforeStart > 0) {
          startWasLost(owedWalk);
          finishContactsIter(ctx, owedWalk, mostRecent, false);
          return;
        }
        // Nothing streamed: hold it. A START within the grace proves it stale
        // (the START handler drops it); silence means the START was lost on an
        // empty (or wholly lost) walk, and it ends the walk, unpruned.
        clearShortEnd(ctx);
        it.shortEndTimer = setTimeout(() => {
          it.shortEndTimer = null;
          if (it.walk !== owedWalk || owedWalk.startTimer === null) return;
          startWasLost(owedWalk);
          try {
            finishContactsIter(ctx, owedWalk, mostRecent, false);
          } catch (err) {
            ctx.log.warn(`contacts walk close failed: ${(err as Error).message}`);
          }
        }, CONTACTS_SHORT_END_GRACE_MS);
        return;
      }
      // A truncated START declared nothing, so nothing can prove the walk
      // whole either: end it now, unpruned.
      const declared = it.iterDeclared;
      const walk = it.iterWalk;
      if (declared === null) {
        finishContactsIter(ctx, walk, mostRecent, false);
        return;
      }
      // Only a walk that is provably whole may reconcile: at least as many
      // distinct streamed keys as START declared. Distinct keys, not frames: a
      // duplicated RESP_CONTACT must not stand in for a dropped one. Streamed,
      // not looked up: see `streamKeys`.
      const whole = it.streamKeys.size >= declared;
      // Firmware's END for this walk carries the max lastmod it streamed; one
      // that doesn't is (or may be) a stale END from an earlier walk.
      const ownEnd = mostRecent === null || mostRecent === it.streamMaxLastmod;
      if (whole && ownEnd) {
        finishContactsIter(ctx, walk, mostRecent, true);
        return;
      }
      // Short of the declared count (a lost record, or a stale END landing
      // mid-walk) or carrying another walk's cursor: hold it briefly rather
      // than end the walk under a waiter with records, or its own END, still
      // to come. A later END is judged afresh and replaces this one; see
      // CONTACTS_SHORT_END_GRACE_MS.
      clearShortEnd(ctx);
      it.shortEndTimer = setTimeout(() => {
        it.shortEndTimer = null;
        try {
          finishContactsIter(ctx, walk, mostRecent, whole);
        } catch (err) {
          ctx.log.warn(`contacts walk close failed: ${(err as Error).message}`);
        }
      }, CONTACTS_SHORT_END_GRACE_MS);
      return;
    }
    if (code === PUSH.NEW_ADVERT) {
      const record = decodeContact(frame);
      if (record) {
        ingestContact(ctx, record, 'advert');
        ctx.log.debug(`new advert: "${record.name}" (${record.publicKeyHex.slice(0, 12)})`);
      }
      return;
    }
    if (code === PUSH.ADVERT) {
      // The advertising node IS in the radio's contact store — which includes a
      // node the radio auto-added microseconds ago, so the pubkey may be one we
      // have never seen (see `decodeAdvert` for why the naming reads backwards).
      //
      // If we already hold the contact, touch its last-seen so the UI reflects
      // liveness: the bare push carries only the pubkey (no timestamp), so we
      // record the moment we heard it.
      //
      // Either way, schedule a non-blocking re-fetch of the full contact record.
      // For a contact we know, that surfaces firmware-side updates (name, GPS,
      // flags); for one we don't, it is the ONLY thing that makes a newly
      // auto-added contact appear without waiting for the next full
      // GET_CONTACTS sync — i.e. in practice, a reconnect.
      const pubkeyHex = decodeAdvert(frame);
      if (pubkeyHex) {
        const existing = ctx.state.getContact(`c:${pubkeyHex}`);
        if (existing) {
          upsertContact(ctx, { ...existing, lastSeenMs: Date.now() });
          ctx.log.trace(`advert: touched ${pubkeyHex.slice(0, 12)}`);
        }
        scheduleContactRefresh(ctx, pubkeyHex, 'advert');
      }
      return;
    }
    // PUSH.CONTACT_DELETED — firmware evicted a contact (overwrite-oldest).
    const pubkey = decodeContactDeleted(frame);
    if (pubkey) {
      // Resolve a display name before dropping the contact, for the toast.
      const name =
        ctx.state.getContact(`c:${pubkey}`)?.name ?? ctx.state.discovered.get(pubkey)?.name ?? pubkey.slice(0, 12);
      ctx.state.discovered.setOnRadio(pubkey, false);
      removeContact(ctx, `c:${pubkey}`);
      emitDiscovered(ctx);
      ctx.events.emit('contactEvicted', name);
      ctx.log.info(`contact evicted by radio: ${name} ${pubkey.slice(0, 12)}`);
    }
  },
};
