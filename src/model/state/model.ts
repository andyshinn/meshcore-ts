import type { DiscoveredContact } from '../contacts';
import type {
  AutoAddConfig,
  Channel,
  Contact,
  DeviceCapabilities,
  DeviceIdentity,
  DeviceInfo,
  GpsConfig,
  Message,
  MessagePath,
  MessageState,
  Owner,
  RadioSettings,
  TelemetryPolicy,
} from '../types';
import {
  DEFAULT_AUTO_ADD_CONFIG,
  DEFAULT_DEVICE_CAPABILITIES,
  DEFAULT_DEVICE_IDENTITY,
  DEFAULT_DEVICE_INFO,
  DEFAULT_GPS_CONFIG,
  DEFAULT_RADIO_SETTINGS,
  DEFAULT_TELEMETRY_POLICY,
} from '../types';
import { type DiscoveredRow, DiscoveredStore, type DiscoveredUpsertRecord } from './discoveredStore';

// Message state precedence — a merge only ever moves a message forward. Equal
// rank keeps the existing state (incoming must strictly out-rank to win).
const STATE_RANK: Record<MessageState, number> = {
  sending: 0,
  sent: 1,
  received: 1,
  heard: 2,
  ack: 3,
  failed: 0,
};

/** Pure in-memory session state. Holds the collections, scalars, discovered
 *  pool, and message log for one connected device. It has NO dependency on the
 *  events port and NEVER persists — features mutate this and emit separately. */
export class SessionState {
  private channelsByKey = new Map<string, Channel>();
  /** Materialized `channelsByKey` values, with the same invalidation contract
   *  as `contactsArray`: mutators null it, never mutate it, so a reference a
   *  caller already holds stays a valid snapshot. */
  private channelsArray: Channel[] | null = null;
  private contactsByKey = new Map<string, Contact>();
  /** Materialized `contactsByKey` values, rebuilt on demand and nulled by every
   *  mutator. Invalidation MUST allocate a new array rather than mutate this
   *  one: callers hold the returned reference as a stable snapshot (the
   *  END_OF_CONTACTS prune loop iterates it while calling removeContact). */
  private contactsArray: Contact[] | null = null;
  private owner: Owner | null = null;
  private radioSettings: RadioSettings = { ...DEFAULT_RADIO_SETTINGS };
  private deviceInfo: DeviceInfo = { ...DEFAULT_DEVICE_INFO };
  private deviceIdentity: DeviceIdentity = { ...DEFAULT_DEVICE_IDENTITY };
  private deviceCapabilities: DeviceCapabilities = { ...DEFAULT_DEVICE_CAPABILITIES };
  private autoAddConfig: AutoAddConfig = { ...DEFAULT_AUTO_ADD_CONFIG };
  private telemetryPolicy: TelemetryPolicy = { ...DEFAULT_TELEMETRY_POLICY };
  private gpsConfig: GpsConfig = { ...DEFAULT_GPS_CONFIG };

  /** The discovered-contact pool. Exposed directly so callers can reach the
   *  full store API; the named delegate methods below cover the common path. */
  readonly discovered = new DiscoveredStore();

  private messages = new Map<string, Message>();
  /** Ids the consumer deleted. Writes to these ids are dropped, so a
   *  re-delivery of a deterministic id (a channel message, or a DM retry)
   *  cannot resurrect a message the user removed. */
  private suppressedMessages = new Set<string>();

  // ----- Channels -----

  getChannels(): Channel[] {
    this.channelsArray ??= [...this.channelsByKey.values()];
    return this.channelsArray;
  }
  /** O(1) lookup by channel key (e.g. `ch:Public`). Null when absent. Not to
   *  be confused with `MeshCoreSession.getChannel(idx)`, which reads a radio
   *  slot by index. */
  getChannelByKey(key: string): Channel | null {
    return this.channelsByKey.get(key) ?? null;
  }
  /** Replace every stored channel. Keys should be unique; if `next` repeats
   *  one, the FIRST entry wins, matching the `find`-by-key lookup this store
   *  replaced (so a send falls back to the same persisted slot as before). */
  setChannels(next: Channel[]): void {
    const byKey = new Map<string, Channel>();
    for (const c of next) if (!byKey.has(c.key)) byKey.set(c.key, c);
    this.channelsByKey = byKey;
    this.channelsArray = null;
  }
  upsertChannel(channel: Channel): void {
    this.channelsByKey.set(channel.key, channel);
    this.channelsArray = null;
  }
  removeChannel(key: string): void {
    if (this.channelsByKey.delete(key)) this.channelsArray = null;
  }

  // ----- Contacts -----

  getContacts(): Contact[] {
    this.contactsArray ??= [...this.contactsByKey.values()];
    return this.contactsArray;
  }
  /** O(1) lookup by contact key (`c:<pubkey>`). Null when absent. */
  getContact(key: string): Contact | null {
    return this.contactsByKey.get(key) ?? null;
  }
  setContacts(next: Contact[]): void {
    this.contactsByKey = new Map(next.map((c) => [c.key, c]));
    this.contactsArray = null;
  }
  upsertContact(contact: Contact): void {
    this.contactsByKey.set(contact.key, contact);
    this.contactsArray = null;
  }
  removeContact(key: string): void {
    if (this.contactsByKey.delete(key)) this.contactsArray = null;
  }

  // ----- Scalars -----

  getOwner(): Owner | null {
    return this.owner;
  }
  setOwner(next: Owner | null): void {
    this.owner = next;
  }

  getRadioSettings(): RadioSettings {
    return this.radioSettings;
  }
  setRadioSettings(next: RadioSettings): void {
    this.radioSettings = next;
  }

  getDeviceInfo(): DeviceInfo {
    return this.deviceInfo;
  }
  setDeviceInfo(next: DeviceInfo): void {
    this.deviceInfo = next;
  }

  getDeviceIdentity(): DeviceIdentity {
    return this.deviceIdentity;
  }
  setDeviceIdentity(next: DeviceIdentity): void {
    this.deviceIdentity = next;
  }

  getDeviceCapabilities(): DeviceCapabilities {
    return this.deviceCapabilities;
  }
  setDeviceCapabilities(next: DeviceCapabilities): void {
    this.deviceCapabilities = next;
  }

  getAutoAddConfig(): AutoAddConfig {
    return this.autoAddConfig;
  }
  setAutoAddConfig(next: AutoAddConfig): void {
    this.autoAddConfig = next;
  }

  getTelemetryPolicy(): TelemetryPolicy {
    return this.telemetryPolicy;
  }
  setTelemetryPolicy(next: TelemetryPolicy): void {
    this.telemetryPolicy = next;
  }

  getGpsConfig(): GpsConfig {
    return this.gpsConfig;
  }
  setGpsConfig(next: GpsConfig): void {
    this.gpsConfig = next;
  }

  // ----- Discovered pool (delegates to the DiscoveredStore) -----

  listDiscovered(): DiscoveredContact[] {
    return this.discovered.list();
  }
  getDiscovered(pubkey: string): DiscoveredRow | null {
    return this.discovered.get(pubkey);
  }
  upsertDiscovered(record: DiscoveredUpsertRecord, opts: { onRadio: boolean; nowMs: number; heardLive: boolean }): void {
    this.discovered.upsert(record, opts);
  }
  setDiscoveredOnRadio(pubkey: string, onRadio: boolean): void {
    this.discovered.setOnRadio(pubkey, onRadio);
  }
  setDiscoveredFavourite(pubkey: string, favourite: boolean): void {
    this.discovered.setFavourite(pubkey, favourite);
  }
  reconcileDiscoveredOnRadio(onRadioPubkeys: string[]): void {
    this.discovered.reconcileOnRadio(onRadioPubkeys);
  }

  // ----- Messages -----

  /** Most-recent `limit` messages across all keys, presented ts ascending. */
  getRecentMessages(limit = 500): Message[] {
    return [...this.messages.values()]
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit)
      .reverse();
  }

  /** Messages for one key, ts ascending. `before` selects strictly-older
   *  messages; `limit` caps to the newest `limit` of the window. */
  getMessagesForKey(key: string, opts: { limit?: number; before?: number } = {}): Message[] {
    const limit = opts.limit ?? 200;
    let rows = [...this.messages.values()].filter((m) => m.key === key);
    if (opts.before !== undefined) rows = rows.filter((m) => m.ts < (opts.before as number));
    return rows
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit)
      .reverse();
  }

  /** The stored message with this id, or undefined. */
  getMessage(id: string): Message | undefined {
    return this.messages.get(id);
  }

  /** Insert or replace a message by id (no merge). A suppressed id is not
   *  stored; returns whether the message was written. */
  insertMessage(message: Message): boolean {
    if (this.suppressedMessages.has(message.id)) return false;
    this.messages.set(message.id, message);
    return true;
  }

  /** Drop a message from the store. Returns true if it existed.
   *
   *  `suppress` (default true) also records the id so later writes of it
   *  (`insertMessage` / `upsertMessage`, and so `messageUpserted`) are
   *  dropped: channel-message and inbound-DM ids are deterministic, so the
   *  same message delivered again — after the radio's seen-table wraps, after
   *  a radio reboot — would otherwise come back. The id is suppressed even
   *  when it was not stored. Pass `{ suppress: false }` to only drop the row.
   *  Emits nothing; the caller owns the removal. */
  removeMessage(id: string, opts: { suppress?: boolean } = {}): boolean {
    if (opts.suppress ?? true) this.suppressedMessages.add(id);
    return this.messages.delete(id);
  }

  /** Suppress message ids without needing them stored — e.g. seed the set at
   *  startup from the consumer's own record of deleted messages, before the
   *  session delivers anything. A stored message with a suppressed id is
   *  dropped. A single string is one id, not a list of characters. Emits
   *  nothing. */
  suppressMessageIds(ids: string | Iterable<string>): void {
    for (const id of typeof ids === 'string' ? [ids] : ids) {
      this.suppressedMessages.add(id);
      this.messages.delete(id);
    }
  }

  /** Lift suppression so the ids can be stored again (e.g. to GC entries the
   *  consumer no longer expects to see re-delivered). A single string is one
   *  id. */
  unsuppressMessageIds(ids: string | Iterable<string>): void {
    for (const id of typeof ids === 'string' ? [ids] : ids) this.suppressedMessages.delete(id);
  }

  /** Whether writes of this message id are suppressed. */
  isMessageSuppressed(id: string): boolean {
    return this.suppressedMessages.has(id);
  }

  /** Every suppressed message id, in the order it was first suppressed. */
  suppressedMessageIds(): string[] {
    return [...this.suppressedMessages];
  }

  /** Insert a new Message, or merge into the existing row when the id collides
   *  (channel-msg ids are deterministic by ts + body so multi-path receipts hit
   *  the same row; inbound DM ids are deterministic by sender + ts + body so a
   *  sender's retries hit the same row). A new row with paths and no
   *  timesHeard gets one reception per path. Merge rules:
   *    - key and fromPublicKeyHex follow the incoming message, so a DM first
   *      stored under a placeholder contact (`c:<prefix>`) moves to the real
   *      contact when a retry arrives after the contact was reconciled
   *    - paths are unioned by MessagePath.id (keep existing first, then add new)
   *    - timesHeard increments by 1 (a DM retry counts as another hearing)
   *    - ts keeps the earliest receipt
   *    - state only moves forward, never backward
   *  A suppressed id (see `removeMessage`) is not stored; returns whether the
   *  message was written. */
  upsertMessage(message: Message): boolean {
    if (this.suppressedMessages.has(message.id)) return false;
    const existing = this.messages.get(message.id);
    if (!existing) {
      const meta = message.meta ? { ...message.meta } : undefined;
      // Each path is one reception, so a row inserted with several paths
      // (copies over different routes that landed before delivery) starts at
      // the path count.
      if (meta?.paths && meta.paths.length > 0 && meta.timesHeard == null) {
        meta.timesHeard = meta.paths.length;
      }
      this.messages.set(message.id, { ...message, meta });
      return true;
    }

    const existingPaths = existing.meta?.paths ?? [];
    const incomingPaths = message.meta?.paths ?? [];
    const byId = new Map<string, MessagePath>();
    for (const p of existingPaths) byId.set(p.id, p);
    for (const p of incomingPaths) if (!byId.has(p.id)) byId.set(p.id, p);
    const mergedPaths = [...byId.values()];

    const nextState = STATE_RANK[message.state] > STATE_RANK[existing.state] ? message.state : existing.state;

    const merged: Message = {
      ...existing,
      key: message.key,
      fromPublicKeyHex: message.fromPublicKeyHex,
      ts: Math.min(existing.ts, message.ts),
      state: nextState,
      meta: {
        ...existing.meta,
        ...message.meta,
        paths: mergedPaths.length > 0 ? mergedPaths : undefined,
        timesHeard: (existing.meta?.timesHeard ?? 1) + 1,
      },
    };
    this.messages.set(merged.id, merged);
    return true;
  }

  /** Move every message keyed `fromKey` to `toKey`. Used when a placeholder
   *  contact (`c:<prefix>`) is reconciled to the real contact. A
   *  `fromPublicKeyHex` that holds only a prefix of `publicKeyHex` is widened to
   *  the full key; any other value (including an omitted owner sender) is kept.
   *  Returns the moved messages, as stored after the move. */
  rekeyMessages(fromKey: string, toKey: string, publicKeyHex: string): Message[] {
    if (fromKey === toKey) return [];
    const fullHex = publicKeyHex.toLowerCase();
    const moved: Message[] = [];
    for (const [id, m] of this.messages) {
      if (m.key !== fromKey) continue;
      const from = m.fromPublicKeyHex;
      const widen = from !== undefined && from.length < fullHex.length && fullHex.startsWith(from.toLowerCase());
      const next: Message = { ...m, key: toKey, ...(widen ? { fromPublicKeyHex: publicKeyHex } : {}) };
      this.messages.set(id, next);
      moved.push(next);
    }
    return moved;
  }

  setMessageState(id: string, state: MessageState): void {
    const existing = this.messages.get(id);
    if (existing) this.messages.set(id, { ...existing, state });
  }

  /** Append a newly-heard relay path to an outgoing channel message. Dedupes by
   *  MessagePath.id, bumps timesHeard, and (when the message is still 'sent')
   *  advances it to 'heard'. Returns the post-update state, or null if unknown. */
  appendMessagePath(id: string, path: MessagePath): MessageState | null {
    const existing = this.messages.get(id);
    if (!existing) return null;
    const existingPaths = existing.meta?.paths ?? [];
    if (existingPaths.some((p) => p.id === path.id)) {
      return existing.state;
    }
    const nextState: MessageState = existing.state === 'sent' ? 'heard' : existing.state;
    const merged: Message = {
      ...existing,
      state: nextState,
      meta: {
        ...existing.meta,
        paths: [...existingPaths, path],
        timesHeard: (existing.meta?.timesHeard ?? 0) + 1,
      },
    };
    this.messages.set(merged.id, merged);
    return nextState;
  }
}
