// Carved MeshCore companion-protocol types. Self-contained: no imports from
// other modules — this file only references types it defines internally.

export type TransportState = 'idle' | 'scanning' | 'connecting' | 'connected' | 'error';

/** Which physical transport carried a frame. */
export type TransportType = 'ble' | 'serial';

/** Coarse frame classification: a literal mesh packet vs. a companion-radio
 *  event/response. Mirrors the discriminant on the frame parser's ParsedFrame. */
export type FrameKind = 'mesh' | 'companion';

export interface RawPacket {
  timestamp: number;
  transportType: TransportType;
  kind: FrameKind;
  // Verbatim transport frame — what the bridge fans out to TCP/WS proxy clients.
  // Companion: includes the type code byte. Mesh: includes the 0x84/0x88 + SNR/RSSI prefix.
  hex: string;
  bytes: number[];
  // Parsed payload — what consumers display / feed to the decoder.
  // Companion: payload after the type code. Mesh: the mesh packet only.
  payloadHex: string;
  payloadBytes: number[];
  // Mesh-only: link metrics extracted from companion-radio RAW_DATA / LOG_RX_DATA frames.
  snr?: number;
  rssi?: number;
  // Companion-only: the frame-type byte (e.g. 0x84) and human-readable name.
  code?: number;
  codeName?: string;
}

/** Post-connect handshake progress. `phase` is the high-level state surfaced
 *  alongside the transport-level state; the per-bucket counters for channels
 *  and contacts are summed to drive a "Syncing N/M" indicator. `idle` = not
 *  currently syncing (either pre-connect or post-completion); `syncing` =
 *  handshake in flight; `done` = handshake finished this session. */
export type SyncPhase = 'idle' | 'syncing' | 'done';
export interface SyncProgress {
  phase: SyncPhase;
  channels: { done: number; total: number };
  contacts: { done: number; total: number };
}

export const DEFAULT_SYNC_PROGRESS: SyncProgress = {
  phase: 'idle',
  channels: { done: 0, total: 0 },
  contacts: { done: 0, total: 0 },
};

export type ChannelKind = 'public' | 'hashtag' | 'private';

export interface Channel {
  key: string; // 'ch:<name>'
  name: string;
  kind: ChannelKind;
  secretHex?: string;
  /** Slot index on the radio (0..N). Set after the protocol session learns it
   *  via RESP_CHANNEL_INFO. Required for outbound CMD_SEND_CHAN_TXT_MSG and
   *  used to dispatch incoming RESP_CHANNEL_MSG_RECV(_V3) frames to the right
   *  channel. */
  idx?: number;
}

export type ContactKind = 'chat' | 'repeater' | 'sensor' | 'room';

export type PathHashSize = 1 | 2 | 3;

export interface Contact {
  key: string; // 'c:<publicKeyHex>'
  publicKeyHex: string;
  name: string;
  kind: ContactKind;
  lastSeenMs?: number;
  rssi?: number;
  snr?: number;
  hops?: number;
  /** Radio-level favourite — maps to the firmware contact flag bit 0, which
   *  protects the contact from overwrite-oldest eviction. */
  favourite?: boolean;
  /** Which telemetry this contact may read from us when the radio's
   *  {@link TelemetryPolicy} mode for that group is 1 (allow per contact).
   *  Firmware contact flags bits 1-3. Present on every contact the radio
   *  reported; undefined on placeholders synthesized from a message prefix. */
  telemetryPerms?: TelemetryPerms;
  /** Whether this contact may run this radio's CLI over the air (firmware
   *  contact flags bit 4, companion firmware 1.18+). The radio runs a CLI
   *  command from such a contact and replies to it; from any other contact the
   *  command reaches the app as a message. Present on every contact the radio
   *  reported; undefined on placeholders synthesized from a message prefix. */
  remoteCliAllowed?: boolean;
  /** Hex-encoded out-path bytes (no separators) mirroring the firmware's
   *  advert.out_path. Empty / undefined means "flood" (no source-route). The
   *  byte length must be a multiple of `outPathHashSize`. */
  outPathHex?: string;
  /** Bytes per hop prefix (1, 2 or 4). Snapshot of the radio's `path.hash.mode`
   *  at the time the path was captured / written. Needed to split `outPathHex`
   *  into the per-hop chips. */
  outPathHashSize?: PathHashSize;
  /** When true, mesh routing is skipped entirely and the companion-side direct
   *  flow is used for this contact (CMD_SEND_LOGIN for repeaters; direct DM
   *  otherwise). Takes precedence over `outPathHex`. */
  preferDirect?: boolean;
  /** True iff the current `outPathHex` was set by hand (not learned by the
   *  auto-retry pipeline). Drives the "overwrite manual path?" dialog. */
  pathManual?: boolean;
  /** Wall-clock ms of the most recent auto-learn that wrote `outPathHex`. */
  pathLearnedAt?: number;
  /** Last advertised position in WGS84 degrees. Both present together or both
   *  absent — a partial fix is never written. 0/0 from firmware is treated as
   *  absent (default for radios without a GPS module). */
  gpsLat?: number;
  gpsLon?: number;
}

/** True iff the contact carries a usable WGS84 fix: both coords present, not
 *  the 0/0 "no GPS" sentinel, and within valid lat/lon ranges. Corrupt adverts
 *  can yield out-of-range coords — treat those as no fix. */
export function hasValidFix(c: Contact): c is Contact & { gpsLat: number; gpsLon: number } {
  return (
    typeof c.gpsLat === 'number' &&
    typeof c.gpsLon === 'number' &&
    (c.gpsLat !== 0 || c.gpsLon !== 0) &&
    c.gpsLat >= -90 &&
    c.gpsLat <= 90 &&
    c.gpsLon >= -180 &&
    c.gpsLon <= 180
  );
}

export type MessageState = 'sending' | 'sent' | 'heard' | 'ack' | 'failed' | 'received';

/** One node in a routing path. `kind` distinguishes the message originator
 *  (sender, derived from the "name: " prefix in channel messages), intermediate
 *  repeaters, and the sink (our radio). `shortId` is the per-hop prefix hex
 *  (1, 2, or 3 bytes wide) as encoded by the firmware in the on-air path.
 *  `unnamed: true` means we only know the prefix byte(s) — no advert ever seen
 *  for that prefix. */
export type MessageHopKind = 'origin' | 'hop' | 'sink';
export interface MessageHop {
  kind: MessageHopKind;
  shortId: string;
  name?: string | null;
  pk?: string | null;
  unnamed?: boolean;
}

/** One observed reception of a flood message: the sequence of hops it took
 *  from origin to our radio. A single Message can carry multiple paths when
 *  the same packet arrived via multiple flood routes (merged on receipt by
 *  deterministic id). `hashMode` is the firmware-encoded per-hop hash byte
 *  count (1, 2, or 3 — 4 is reserved). `finalSnr` is the SNR our radio
 *  measured on the LAST hop only; per-hop SNR is never available on flood.
 *
 *  `hops` is NOT the radio hop count: the on-air path carries only the
 *  relaying repeaters (neither endpoint writes itself into it), and `buildPath`
 *  brackets those with a synthesized `origin` and `sink`, so
 *  `hops.length === onAirHopCount + 2`. Count `kind === 'hop'` entries for the
 *  radio hop count.
 *
 *  Origin and sink can be the SAME node — us. A path attributed to one of our
 *  own outgoing channel sends (PendingChannelSends, from a repeater rebroadcast
 *  our radio overheard) really did leave us and come back, so it renders
 *  me → repeater(s) → me. Such a path describes who repeated us, not a route to
 *  a peer; the `sink` is our radio overhearing itself, not a destination. */
export interface MessagePath {
  id: string;
  hops: MessageHop[];
  hashMode: number;
  finalSnr: number;
}

export interface MessageMeta {
  /** Radio hop count: the number of repeaters that relayed the message, from
   *  the firmware's path_len byte. Set on inbound DMs and channel messages
   *  that arrived by flood (0 = heard straight from the sender). Absent when
   *  the hop count is not known — notably for a direct-routed arrival, see
   *  `direct`. */
  hops?: number;
  /** `true` when an inbound DM or channel message arrived direct-routed
   *  (firmware path_len 0xFF). A direct-routed packet consumes its path on the
   *  way, so the hop count is not recoverable and `hops` is left off — this is
   *  NOT "zero hops".
   *
   *  `hops` and `direct` describe a message's first reception: when a later
   *  copy merges into the row (a DM retry, a channel message re-delivered, or
   *  a channel message's late RX-log copy), the copy's routing is ignored (its
   *  routes still join `paths`), so a row carries at most one of the two. */
  direct?: boolean;
  /** Per-message RSSI. **Nothing populates this yet.** The V3 message frames
   *  carry SNR but no RSSI — their bytes 2-3 are firmware `reserved1`/
   *  `reserved2`, hardcoded 0 (0.7.1 misread byte 2 as rssi; 0.7.2 reverted
   *  it). Real per-reception RSSI arrives only on the 0x84/0x88/0x8e pushes,
   *  so filling this in means correlating the 0x88 RX-log push the way
   *  `paths` already is. Prefer `snr` until then. */
  rssi?: number;
  /** Receive SNR in dB. For an inbound DM this is the firmware's figure for
   *  the copy it decoded (V3 frames); a pre-V3 frame carries none, so it is
   *  taken from the first correlated RX-log reception instead — as
   *  best-effort as `paths`. */
  snr?: number;
  /** Decoded route(s) the message travelled, populated when a matching mesh
   *  observation (PUSH_CODE_LOG_RX_DATA 0x88) preceded the channel-msg or
   *  flood-routed contact-msg push.
   *
   *  For DMs this is best-effort correlation, not an exact match: the library
   *  can't decrypt a DM, so it pairs the message with the oldest recent
   *  reception from the same sender key byte, to our key byte, with the same
   *  hop count and hash size. A neighbour sharing a key byte with the sender
   *  (or with us) can occasionally lend a DM the wrong route. */
  paths?: MessagePath[];
  /** Number of receptions merged into this Message row: distinct flood
   *  receptions of a channel message, sender retries of an inbound DM (its ACK
   *  was lost), or a room server re-pushing the same post. Absent ⇒ treat as
   *  1. Bumped on collision. */
  timesHeard?: number;
  signatureHex?: string;
}

export interface Message {
  id: string;
  key: string; // channel or contact key the message belongs to
  fromPublicKeyHex?: string; // omitted when sent by the owner
  body: string;
  ts: number;
  state: MessageState;
  meta?: MessageMeta;
}

export interface Owner {
  name: string;
  publicKeyHex: string;
  publicKeyShort: string;
}

export interface RadioSettings {
  frequencyHz: number;
  bandwidthHz: number;
  spreadingFactor: number;
  codingRate: number;
  txPowerDbm: number;
  repeatMode: boolean;
  /** Firmware `path.hash.mode` — bytes per hop prefix used when source-routing.
   *  All contacts whose path is captured / learned while this radio is connected
   *  inherit this as their `outPathHashSize` default. */
  pathHashMode: PathHashSize;
}

// US-915 defaults from project/data/meshcore-config.json (the egrmesh Hand export).
export const DEFAULT_RADIO_SETTINGS: RadioSettings = {
  frequencyHz: 910_525_000,
  bandwidthHz: 62_500,
  spreadingFactor: 7,
  codingRate: 5,
  txPowerDbm: 20,
  repeatMode: false,
  pathHashMode: 2,
};

// ---- Device-side settings (cached locally, device is source of truth) ----

/** "Public info" the radio advertises about itself. Synced from RESP_SELF_INFO
 *  and mutated via CMD_SET_ADVERT_NAME / CMD_SET_ADVERT_LATLON /
 *  CMD_SET_OTHER_PARAMS.advertLocationPolicy. */
export interface DeviceIdentity {
  name: string;
  publicKeyHex: string;
  lat: number | null;
  lon: number | null;
  sharePositionInAdvert: boolean;
}
export const DEFAULT_DEVICE_IDENTITY: DeviceIdentity = {
  name: '',
  publicKeyHex: '',
  lat: null,
  lon: null,
  sharePositionInAdvert: true,
};

/** Auto-add behaviour (CMD_SET_AUTO_ADD_CONFIG / GET_AUTO_ADD_CONFIG). `mode`
 *  is an app-side convenience: "all" forces all four kind flags true on save;
 *  "selected" respects the per-kind booleans. The radio flag byte only carries
 *  the kinds + overwrite_oldest.
 *
 *  `mode` describes the app's own save UI, not the radio: the library never
 *  assigns it and never derives auto-add behaviour from it. `manualAddContacts`
 *  bit 0 below is the master switch. */
export type AutoAddMode = 'all' | 'selected';
export interface AutoAddConfig {
  mode: AutoAddMode;
  chat: boolean;
  repeater: boolean;
  room: boolean;
  sensor: boolean;
  overwriteOldest: boolean;
  /** App-side filter: drop adverts whose path has more hops than this. `null`
   *  = no limit. The radio doesn't apply this; the companion does pre-upsert. */
  maxHops: number | null;
  /** Radio-side firmware autoadd_max_hops; 0 = no limit. Distinct from the app-side `maxHops` advert filter. */
  radioMaxHops: number;
  /** Firmware `_prefs.manual_add_contacts`, decoded from `RESP_SELF_INFO` byte 47
   *  and written back as byte 1 of `CMD_SET_OTHER_PARAMS`.
   *
   *  Bit 0 CLEAR = auto-add every advert and ignore `autoadd_config` entirely;
   *  bit 0 SET = honour the per-kind `CMD_SET_AUTO_ADD_CONFIG` flags. See
   *  `MyMesh::shouldAutoAddContactType`, which returns `true` before ever
   *  consulting `_prefs.autoadd_config` when the bit is clear — so with bit 0
   *  clear the `chat`/`repeater`/`room`/`sensor` flags above are inert on the
   *  radio.
   *
   *  Corresponds to `mode` (`'all'` <-> bit 0 clear, `'selected'` <-> bit 0 set),
   *  but the two are NOT kept in sync: `mode` is app-side state the library never
   *  writes, so it stays at its default while this byte tracks the radio. Treat
   *  this byte as the source of truth and round-trip it — leave `setOtherParams`'s
   *  `manualAddContacts` argument omitted unless deliberately changing auto-add. */
  manualAddContacts: number;
}
export const DEFAULT_AUTO_ADD_CONFIG: AutoAddConfig = {
  mode: 'all',
  chat: true,
  repeater: true,
  room: true,
  sensor: true,
  overwriteOldest: true,
  maxHops: null,
  radioMaxHops: 0,
  manualAddContacts: 0,
};

/** Per-contact telemetry permissions, stored in the firmware contact flags
 *  byte (`flags >> 1`): bit 1 base (battery), bit 2 location, bit 3
 *  environment sensors. Bit 0 is the favourite flag. The radio consults these
 *  only for a group whose {@link TelemetryPolicy} mode is 1. */
export interface TelemetryPerms {
  base: boolean;
  loc: boolean;
  env: boolean;
}

/** Telemetry/messaging knobs from CMD_SET_OTHER_PARAMS. Each telemetry mode is
 *  0=deny, 1=allow-per-contact-flag, 2=allow-all. `multiAcks` is 0..2 typical;
 *  more ACKs increase reliability at the cost of airtime. */
export interface TelemetryPolicy {
  base: 0 | 1 | 2;
  loc: 0 | 1 | 2;
  env: 0 | 1 | 2;
  multiAcks: number;
}
export const DEFAULT_TELEMETRY_POLICY: TelemetryPolicy = {
  base: 1,
  loc: 1,
  env: 1,
  multiAcks: 1,
};

/** GPS module config exchanged via CMD_SET_CUSTOM_VAR("gps:1"/"gps_interval:N"). */
export interface GpsConfig {
  enabled: boolean;
  intervalSec: number;
}
export const DEFAULT_GPS_CONFIG: GpsConfig = {
  enabled: false,
  intervalSec: 300,
};

/** Aggregate read-only device info. firmwareVerCode 0 means "unknown/no
 *  device connected" — consumers use that to gate firmware-version features
 *  (identity key export needs ≥ 1.7.0, repeat mode needs ≥9, etc.). */
export interface DeviceInfo {
  firmwareVerCode: number;
  deviceModel: string;
  /** Human-readable firmware version, e.g. "v1.15.0" (distinct from firmwareVerCode). */
  firmwareVersion: string;
  /** Firmware build date string, e.g. "19 Apr 2026". */
  firmwareBuildDate: string;
  /** Device BLE pairing PIN; 0 = unset / random per session. */
  blePin: number;
  maxContacts: number;
  maxChannels: number;
  channelsUsed: number;
  contactsUsed: number;
  storageUsedKb: number;
  storageTotalKb: number;
  batteryMv: number;
}
export const DEFAULT_DEVICE_INFO: DeviceInfo = {
  firmwareVerCode: 0,
  deviceModel: '',
  firmwareVersion: '',
  firmwareBuildDate: '',
  blePin: 0,
  maxContacts: 0,
  maxChannels: 0,
  channelsUsed: 0,
  contactsUsed: 0,
  storageUsedKb: 0,
  storageTotalKb: 0,
  batteryMv: 0,
};

/** Per-tab "the device firmware doesn't expose this over BLE" capability flags.
 *  Used to disable rows the official open-source protocol doesn't define. */
export interface DeviceCapabilities {
  /** Firmware ver_code ≥ 2 — the firmware knows CMD_EXPORT_PRIVATE_KEY /
   *  CMD_IMPORT_PRIVATE_KEY. A build can still compile either out, in which
   *  case `exportPrivateKey` / `importPrivateKey` reject with
   *  FeatureDisabledError; DEVICE_INFO does not report those build flags. */
  identityKeyIO: boolean;
  /** Firmware ver_code ≥ 9 — repeat mode and client_repeat byte. */
  repeatMode: boolean;
  /** The radio exposes the `gps` custom var: GPS support is built in and a
   *  module was detected at boot. Unlike the flags above this comes from asking
   *  the radio (CMD_GET_CUSTOM_VARS, sent once per connect and on every
   *  `requestCustomVars()` / settings poll), not from the version code.
   *  `undefined` until a RESP_CUSTOM_VARS answers, when the firmware doesn't
   *  support the command, and after a disconnect. Treat `undefined` as "allow"
   *  so older firmware isn't locked out. The firmware detects the module at
   *  boot only: one attached later reads `false` until the radio reboots. */
  gps?: boolean;
  /** Which companion CLI the radio runs. Firmware 1.18 and 1.19 both report
   *  ver code 14, so the session asks: it runs `get ble.name` (a 1.19 key)
   *  over CMD_RUN_CLI_COMMAND once per connect on ver code 14+, during the
   *  handshake and before phase `done`, and again on demand while unknown.
   *  `'1.18'` (it answers `Unknown command`): tz.offset keeps whole hours, and
   *  the ble.name, adc.multiplier, buzzer and `gps …` keys are unknown.
   *  `'1.19'` (it answers the name): 1.19 or later, with the 1.19 keys and
   *  fractional tz.offset. Some of those keys still depend on the build or
   *  board: `buzzer` needs PIN_BUZZER, `gps …` a location provider, and
   *  `adc.multiplier` an adjustable ADC; without them they answer `Unknown
   *  command` or an error. `undefined` before the probe answers, below ver
   *  code 14, when the probe failed (no reply, RESP_ERR, an unexpected reply)
   *  and after a disconnect. DeviceInfo.firmwareVersion is not used: it is
   *  whatever the build sets FIRMWARE_VERSION to. */
  companionCli?: '1.18' | '1.19';
}
export const DEFAULT_DEVICE_CAPABILITIES: DeviceCapabilities = {
  identityKeyIO: false,
  repeatMode: false,
};

/** Decoded admin-response payload surfaced from a repeater. `payloadHex` is
 *  always populated so raw bytes can be shown when decoding can't make sense of
 *  them; `fields` is the best-effort decode (status: the firmware stats struct
 *  for the sender's contact kind, repeater or room server; telemetry:
 *  CayenneLPP). */
export interface RepeaterStatusSnapshot {
  contactKey: string;
  receivedAt: number;
  payloadHex: string;
  fields: Array<{ name: string; value: number | string; unit?: string }>;
}

export interface RepeaterTelemetrySnapshot {
  contactKey: string;
  receivedAt: number;
  payloadHex: string;
  fields: Array<{
    channel: number;
    typeHex: string;
    name: string;
    value: number | string;
    unit?: string;
  }>;
}

/** Summary of a completed CMD_GET_CONTACTS iteration, carried by the
 *  `contactsSynced` event. */
export interface ContactsSyncedSummary {
  /** RESP_CONTACT records delivered in this iteration. */
  count: number;
  /** `most_recent_lastmod` from RESP_END_OF_CONTACTS. Feed it back as the
   *  `since` argument of a later GET_CONTACTS for an incremental re-sync.
   *  Null when the frame was too short to decode. */
  mostRecentLastmod: number | null;
}

export interface PathLearnedEvent {
  contactKey: string;
  /** New out-path bytes the radio observed when the send succeeded. May be
   *  empty (e.g. a path-known send fell back to flood and the radio still
   *  hasn't a path it trusts). */
  newOutPathHex: string;
  newOutPathHashSize: PathHashSize;
  /** Path that was on the contact immediately before the learn. */
  previousOutPathHex: string;
  /** True iff the previous path was set manually — used to decide whether to
   *  prompt or apply silently. */
  previousManual: boolean;
  /** Wall-clock ms of the learn event. */
  learnedAt: number;
}

/** Wire progress a repeater CLI send can report. Narrower than
 *  {@link MessageState}: a CLI send is never 'sending', 'heard' or 'received'. */
export type CliSendPhase = 'sent' | 'ack' | 'failed';

/** Wire-level progress of an outgoing repeater CLI command. CLI sends occupy a
 *  DM send-FIFO slot (the radio's RESP_SENT/ACK bookkeeping doesn't distinguish
 *  them) but they are not messages — they report here rather than on
 *  `messageState`, so a consumer never mistakes one for a real outbound DM. */
export interface CliSendStateEvent {
  /** Synthetic `cli-<base36>-<rand>` id the library assigned to this send. */
  id: string;
  /** Contact the command was addressed to. */
  contactKey: string;
  state: CliSendPhase;
}

/** A CLI reply (txt_type CLI_DATA) that matched no pending awaiter — a late
 *  answer to a timed-out or cancelled command, or unsolicited repeater output.
 *  These are never inserted into the message store. */
export interface CliUnmatchedEvent {
  /** Set when the sender prefix matches a known contact; absent otherwise. No
   *  placeholder contact is synthesised for CLI traffic. */
  contactKey?: string;
  /** 6-byte sender public-key prefix, lowercase hex. */
  senderPrefixHex: string;
  body: string;
  /** Wall-clock ms at which the reply was decoded. */
  receivedAt: number;
  /** `true` when this is taken to be the late reply of an earlier command to
   *  this contact that timed out, was aborted or was superseded. Such a reply
   *  lands here even while a newer command is pending, if it arrived too soon
   *  after that command was sent to be its answer (see
   *  `RepeaterCliOptions.staleReplyGuardMs`). Absent otherwise. */
  stale?: boolean;
}

/** An inbound CLI command (txt_type CLI_COMMAND) from a contact the radio
 *  did not let run it: companion firmware ≥ v1.18 runs a CLI_COMMAND only from
 *  a contact with the remote-CLI permission flag, and queues any other to the
 *  app instead. The command was not run and no reply went back. These are
 *  never inserted into the message store; render them as "X tried to run a
 *  command on your radio", not as a chat line. */
export interface CliCommandReceivedEvent {
  /** Set when the sender prefix matches a known contact; absent otherwise. No
   *  placeholder contact is synthesised for CLI traffic. */
  contactKey?: string;
  /** 6-byte sender public-key prefix, lowercase hex. */
  senderPrefixHex: string;
  /** The command text, as sent. */
  command: string;
  /** Sender timestamp (the sender's clock), ms since the epoch. */
  ts: number;
  /** Wall-clock ms at which the command was decoded. */
  receivedAt: number;
}

/** A live telemetry subscription on a repeater or sensor, as the session
 *  tracks it (see `MeshCoreSession.subscribeTelemetry`). */
export interface TelemetrySubscription {
  contactKey: string;
  /** The u32 push tag (bit 31 set) the node stamps on each push, lowercase
   *  hex in wire (little-endian) byte order, as `PUSH_BINARY_RESPONSE` carries it. */
  pushTagHex: string;
  /** Seconds the node granted on the last (re)subscribe. Repeaters cap
   *  requests at 3600. */
  grantedSecs: number;
  /** Flood-scope region the node sends pushes under. */
  scopeName: string;
  /** Wall-clock ms the last successful (re)subscribe was sent. The node
   *  starts its lease when it applies the request, never earlier, so the
   *  lease is counted from here. */
  subscribedAt: number;
  /** Wall-clock ms the subscription lapses at (`subscribedAt + grantedSecs`),
   *  unless renewed first. Never later than the node's own expiry. */
  expiresAt: number;
  /** Whether the session re-subscribes before `expiresAt`. */
  autoRenew: boolean;
  /** The watched values (as requested, before firmware rounding). */
  minDeltas: Array<{ channel: number; type: number; delta: number }>;
}

/** A push tag a node may still be pushing under, and until when (see
 *  `MeshCoreSession.getTelemetryPushLeases`). Plain data, safe to persist as
 *  JSON and hand to `guardTelemetryPushLeases` in a later session. */
export interface TelemetryPushLease {
  contactKey: string;
  /** The push tag, lowercase hex in wire (little-endian) byte order, as
   *  `TelemetrySubscription.pushTagHex`. */
  pushTagHex: string;
  /** Wall-clock ms the node's lease on the tag ends, as the session counts
   *  it: from when the request was sent, so the node's may run a few
   *  seconds longer (the request's transit time), which the guard's 5 min
   *  margin covers. May be in the past for a lease that just ended: a push
   *  sent before then may still be crossing the mesh. */
  leaseEndsAt: number;
}

/** One telemetry push from a subscribed node. */
export interface TelemetryPushEvent {
  contactKey: string;
  pushTagHex: string;
  /** The node's RTC (unix seconds) when it read the values. */
  timestamp: number;
  /** Wall-clock ms the push was decoded. */
  receivedAt: number;
  /** Raw CayenneLPP bytes as received (may end in zero padding). */
  payloadHex: string;
  fields: Array<{
    channel: number;
    typeHex: string;
    name: string;
    value: number | string;
    unit?: string;
  }>;
}

/** Why the session stopped tracking a telemetry subscription:
 *  - `'expired'`: its granted time ran out without a successful renewal
 *    (`error` holds the last renewal failure, if auto-renew was on);
 *  - `'unsubscribed'`: `unsubscribeTelemetry` was acknowledged;
 *  - `'disconnected'`: the link dropped or the session stopped. The node keeps
 *    pushing until its expiry, but the session no longer routes those pushes;
 *    subscribe again after reconnecting. */
export type TelemetrySubscriptionEndReason = 'expired' | 'unsubscribed' | 'disconnected';

export interface TelemetrySubscriptionEndedEvent {
  contactKey: string;
  pushTagHex: string;
  reason: TelemetrySubscriptionEndReason;
  /** Message of the last failed renewal, when one failed. */
  error?: string;
}
