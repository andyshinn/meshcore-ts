import { EventEmitter } from 'node:events';
import type { DiscoveredContact } from '../model/contacts';
import type { ContactRecord, ContactSource } from '../model/contactTypes';
import type {
  AutoAddConfig,
  Channel,
  CliCommandReceivedEvent,
  CliSendStateEvent,
  CliUnmatchedEvent,
  Contact,
  ContactKind,
  ContactsSyncedSummary,
  DeviceCapabilities,
  DeviceIdentity,
  DeviceInfo,
  GpsConfig,
  Message,
  MessagePath,
  MessageState,
  Owner,
  PathLearnedEvent,
  RadioSettings,
  RepeaterStatusSnapshot,
  RepeaterTelemetrySnapshot,
  SyncProgress,
  TelemetryPolicy,
  TelemetryPushEvent,
  TelemetrySubscriptionEndedEvent,
  TransportState,
} from '../model/types';
import type { MeshSource } from '../protocol/frame';

/**
 * Strongly-typed map of every event the library emits. The session owns a
 * `MeshCoreEvents` instance and exposes it as `session.events`.
 *
 * Note: there is intentionally NO generic `error` event here — the donor app's
 * `errorMessage` channel was dropped during extraction. Specific recoverable
 * conditions are surfaced as their own dedicated events instead (e.g.
 * {@link MeshCoreEventMap.contactsFull}), which adapters may map onto their own
 * error/toast channel.
 */
export interface MeshCoreEventMap {
  transportState: (s: TransportState) => void;
  rawPacket: (pkt: { hex: string; source: MeshSource; snr: number; rssi: number }) => void;
  channels: (channels: Channel[]) => void;
  channelPresence: (keys: string[]) => void;
  /** Handshake and contact-walk progress. Every contact walk ends with
   *  `contacts` settled at `{ done, total: done }` (records actually
   *  delivered), whether the radio finished it or went 10s without a record
   *  (idle timeout), and whether a caller or the library started it. The last
   *  declared record reads `N/N` before the walk's end does too, so a settled
   *  count alone does not prove the walk is over. Only a complete walk is
   *  followed by {@link MeshCoreEventMap.contactsSynced}. */
  syncProgress: (progress: SyncProgress) => void;
  /** The full contact list. Coalesced during a bulk `GET_CONTACTS` sync: fires
   *  once at the end rather than once per contact. While that window is open,
   *  ALL snapshot emits are suppressed — including ones caused by your own
   *  writes (`setContactFavourite`, `addContactToRadio`, …), not just the
   *  sync's own records. Those writes' deltas ({@link MeshCoreEventMap.contactUpserted}
   *  / {@link MeshCoreEventMap.contactRemoved}) still fire immediately; only
   *  this snapshot waits for the flush, which lands at the end of the sync
   *  or, failing that, once the radio goes 10s without sending another
   *  record (idle timeout, re-armed on every record — not a cap on total
   *  wait; a healthy sync holds the window open for its whole duration).
   *  Memoized: treat as immutable. */
  contacts: (contacts: Contact[]) => void;
  /** A single inserted/updated contact — a delta companion to `contacts`.
   *  Always fires immediately, including during a bulk GET_CONTACTS sync where
   *  the `contacts` snapshot is coalesced to one end-of-sync emit. */
  contactUpserted: (contact: Contact) => void;
  /** A contact dropped from the local store, by key (`c:<pubkey>`) — the delta
   *  companion to a removal reflected in `contacts`. Always fires immediately. */
  contactRemoved: (key: string) => void;
  /** A CMD_GET_CONTACTS iteration finished. Fires after the flushed `contacts`
   *  and `discovered` snapshots, so both are current when it lands. Only
   *  RESP_END_OF_CONTACTS emits this — an iteration abandoned by a disconnect
   *  or a stalled radio flushes its snapshots but reports no summary. So does
   *  one that cannot be shown complete (CONTACTS_START lost or truncated, or
   *  fewer records than it declared), and an END matching no open iteration
   *  (a duplicate frame) is ignored outright; neither prunes the local store.
   *  START/END carry no iteration id, so a delayed duplicate END landing in a
   *  later walk can only be caught by that record count. */
  contactsSynced: (summary: ContactsSyncedSummary) => void;
  /** The full discovered pool — every contact the app has heard of, on-radio
   *  or not. Coalesced during a bulk `GET_CONTACTS` sync exactly like
   *  {@link MeshCoreEventMap.contacts}, and for the same reason: ALL snapshot
   *  emits, including ones from your own writes, are suppressed while the
   *  window is open. Unlike `contacts`, `discovered` has no delta companion —
   *  a write that touches only the discovered pool (e.g. `setContactFavourite`
   *  on a discovered-only/off-radio contact) produces no event at all until
   *  the window flushes. Memoized: treat as immutable. */
  discovered: (rows: DiscoveredContact[]) => void;
  contactEvicted: (name: string) => void;
  /** The radio's contact store is full — a new advert could not be auto-added
   *  (overwrite-oldest off, or all slots favourited). Informational/recoverable:
   *  the user must remove or favourite contacts to make room. Adapters may bridge
   *  this onto their own error/toast channel. */
  contactsFull: () => void;
  contactDiscovered: (c: { key: string; name: string; kind: ContactKind }) => void;
  /** Fires whenever a contact record is ingested (sync or advert), exposing the
   *  raw decoded record so consumers can persist it themselves. */
  contactObserved: (record: ContactRecord, source: ContactSource) => void;
  messages: (key: string, messages: Message[]) => void;
  /** A single inserted/updated message — a delta companion to `messages`.
   *  Fires again with the same `id` each time a reception merges into an
   *  existing row (a channel flood heard on another path, a DM retry, a room
   *  server re-push), carrying the merged row with `meta.timesHeard` bumped.
   *  Consumers that notify on it should dedupe by `id`. */
  messageUpserted: (message: Message) => void;
  messageState: (id: string, state: MessageState) => void;
  /** A heard repeater relay of one of your outgoing channel sends, correlated
   *  back to the message id you passed to {@link registerChannelSend}. Carries
   *  only the message id and the observed path — the library does not track
   *  message state for this; the consumer owns it. */
  messagePathHeard: (p: { id: string; path: MessagePath }) => void;
  /** Wire-level progress of a repeater CLI send. CLI sends never appear on
   *  {@link MeshCoreEventMap.messageState} — that channel carries only real
   *  outbound DMs. */
  cliSendState: (e: CliSendStateEvent) => void;
  /** A CLI reply that matched no pending awaiter — a late answer to a
   *  timed-out or cancelled command, or unsolicited repeater output. */
  cliUnmatched: (e: CliUnmatchedEvent) => void;
  /** A CLI command (txt_type CLI_COMMAND) from a contact without the
   *  remote-CLI permission, which the radio queued instead of running
   *  (companion firmware ≥ v1.18). Never enters the message store. */
  cliCommandReceived: (e: CliCommandReceivedEvent) => void;
  owner: (owner: Owner | null) => void;
  radioSettings: (settings: RadioSettings) => void;
  repeaterStatus: (snap: RepeaterStatusSnapshot) => void;
  repeaterTelemetry: (snap: RepeaterTelemetrySnapshot) => void;
  pathLearned: (event: PathLearnedEvent) => void;
  deviceIdentity: (identity: DeviceIdentity) => void;
  autoAddConfig: (cfg: AutoAddConfig) => void;
  telemetryPolicy: (policy: TelemetryPolicy) => void;
  gpsConfig: (cfg: GpsConfig) => void;
  /** Every RESP_CUSTOM_VARS reply, decoded: the radio's sensor settings as
   *  `key → value`. Fires on every reply, including `{}` from a radio that
   *  exposes no settings (no GPS hardware), so "nothing to configure" can be
   *  told apart from "no reply". */
  customVars: (vars: Record<string, string>) => void;
  deviceInfo: (info: DeviceInfo) => void;
  deviceCapabilities: (caps: DeviceCapabilities) => void;
  /** A telemetry push from a node this session subscribed to
   *  (`subscribeTelemetry`), routed by its push tag. */
  telemetryPush: (push: TelemetryPushEvent) => void;
  /** The session stopped tracking a telemetry subscription (expired,
   *  unsubscribed, or the link dropped). */
  telemetrySubscriptionEnded: (e: TelemetrySubscriptionEndedEvent) => void;
}

/** Named constants for every key in {@link MeshCoreEventMap}, so consumers may
 *  subscribe by readable name instead of a bare string:
 *  `session.events.on(EventName.RAW_PACKET, …)`. Values equal the event keys, so
 *  the constant and the raw string are interchangeable and both infer the typed
 *  listener. `satisfies` validates each value; the guard below enforces coverage. */
export const EventName = {
  TRANSPORT_STATE: 'transportState',
  RAW_PACKET: 'rawPacket',
  CHANNELS: 'channels',
  CHANNEL_PRESENCE: 'channelPresence',
  SYNC_PROGRESS: 'syncProgress',
  CONTACTS: 'contacts',
  CONTACT_UPSERTED: 'contactUpserted',
  CONTACT_REMOVED: 'contactRemoved',
  CONTACTS_SYNCED: 'contactsSynced',
  DISCOVERED: 'discovered',
  CONTACT_EVICTED: 'contactEvicted',
  CONTACTS_FULL: 'contactsFull',
  CONTACT_DISCOVERED: 'contactDiscovered',
  CONTACT_OBSERVED: 'contactObserved',
  MESSAGES: 'messages',
  MESSAGE_UPSERTED: 'messageUpserted',
  MESSAGE_STATE: 'messageState',
  MESSAGE_PATH_HEARD: 'messagePathHeard',
  CLI_SEND_STATE: 'cliSendState',
  CLI_UNMATCHED: 'cliUnmatched',
  CLI_COMMAND_RECEIVED: 'cliCommandReceived',
  OWNER: 'owner',
  RADIO_SETTINGS: 'radioSettings',
  REPEATER_STATUS: 'repeaterStatus',
  REPEATER_TELEMETRY: 'repeaterTelemetry',
  PATH_LEARNED: 'pathLearned',
  DEVICE_IDENTITY: 'deviceIdentity',
  AUTO_ADD_CONFIG: 'autoAddConfig',
  TELEMETRY_POLICY: 'telemetryPolicy',
  GPS_CONFIG: 'gpsConfig',
  CUSTOM_VARS: 'customVars',
  DEVICE_INFO: 'deviceInfo',
  DEVICE_CAPABILITIES: 'deviceCapabilities',
  TELEMETRY_PUSH: 'telemetryPush',
  TELEMETRY_SUBSCRIPTION_ENDED: 'telemetrySubscriptionEnded',
} as const satisfies Record<string, keyof MeshCoreEventMap>;

/** Union of event-name keys (= `keyof MeshCoreEventMap`); interchangeable with `EventName` values. */
export type EventName = keyof MeshCoreEventMap;

// Compile-time drift guard: fails to build if any event key lacks an EventName constant.
type _EventNamesCovered = keyof MeshCoreEventMap extends (typeof EventName)[keyof typeof EventName] ? true : never;
const _eventNamesCovered: _EventNamesCovered = true;
void _eventNamesCovered;

/** The shape `node:events` expects for any registered listener. */
type RawListener = (...args: unknown[]) => void;

/**
 * Typed wrapper around `node:events` EventEmitter. Public method signatures are
 * fully typed against {@link MeshCoreEventMap}; the untyped `node:events` boundary
 * is bridged with a single localized cast in each method.
 */
export class MeshCoreEvents {
  private readonly emitter = new EventEmitter();

  constructor() {
    // The session and any number of consumers may subscribe; disable the
    // default 10-listener warning rather than leak a tuning knob.
    this.emitter.setMaxListeners(0);
  }

  on<K extends keyof MeshCoreEventMap>(event: K, listener: MeshCoreEventMap[K]): this {
    this.emitter.on(event as string, listener as RawListener);
    return this;
  }

  off<K extends keyof MeshCoreEventMap>(event: K, listener: MeshCoreEventMap[K]): this {
    this.emitter.off(event as string, listener as RawListener);
    return this;
  }

  once<K extends keyof MeshCoreEventMap>(event: K, listener: MeshCoreEventMap[K]): this {
    this.emitter.once(event as string, listener as RawListener);
    return this;
  }

  emit<K extends keyof MeshCoreEventMap>(event: K, ...args: Parameters<MeshCoreEventMap[K]>): void {
    this.emitter.emit(event as string, ...args);
  }

  removeAllListeners(): this {
    this.emitter.removeAllListeners();
    return this;
  }
}
