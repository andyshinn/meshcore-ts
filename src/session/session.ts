import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { type AdminMode, AdminSessionStore } from '../features/adminSessions';
import { encodeSetAdvertLatLon, encodeSetAdvertName, encodeSetOtherParams, truncateAdvertName } from '../features/advert';
import { type AutoAddFlagsInput, autoAddFeature, requestAutoAddConfig, setAutoAddConfig } from '../features/autoAdd';
import { battStorageFeature, encodeGetBattAndStorage } from '../features/battStorage';
import * as channelMessages from '../features/channelMessages';
import * as channels from '../features/channels';
import * as companionCli from '../features/companionCli';
import * as contactInterop from '../features/contactInterop';
import {
  abandonContactsIter,
  clearPendingContactByKey,
  contactByKeyHeadSeq,
  contactByKeyTakesErr,
  contactRecordFlags,
  contactsFeature,
  emitDiscovered,
  encodeAddUpdateContact,
  encodeContactRecordRewrite,
  encodeRemoveContact,
  encodeResetPath,
  failPendingContactByKey,
  getContactByKey,
  packOutPathLen,
  removeContact,
  requestContacts,
  resetContactsIter,
  scheduleContactsResync,
  upsertContact,
  upsertOnRadioContact,
} from '../features/contacts';
import { contactsFullFeature } from '../features/contactsFull';
import {
  applyCustomVars,
  encodeGetCustomVar,
  encodeSetCustomVar,
  foldGpsVars,
  queueGpsOp,
  resetGpsQueue,
} from '../features/customVars';
import * as deviceAdmin from '../features/deviceAdmin';
import { deviceInfoFeature, encodeDeviceQuery } from '../features/deviceInfo';
import * as directMessages from '../features/directMessages';
import { drainFeature, resetDrain, scheduleDrain } from '../features/drain';
import type { AckResult, ContactsSyncSignal, FeatureContext } from '../features/feature';
import * as floodScope from '../features/floodScope';
import * as misc from '../features/misc';
import * as pathDiagnostics from '../features/pathDiagnostics';
import { encodeSetPathHashMode, pathHashSizeToMode } from '../features/pathHash';
import { encodeSetRadioParams, encodeSetRadioTxPower } from '../features/radioParams';
import * as rawData from '../features/rawData';
import { FeatureRegistry } from '../features/registry';
import * as repeaterAdmin from '../features/repeaterAdmin';
import {
  errorKeepsQueuesInStep,
  markNextReplyMaybeTaken,
  nextReplySeq,
  noteReplyOrphaned,
  noteSentDisturbance,
  noteUnclaimedReply,
  notifySentQueues,
  oldestSeq,
} from '../features/replyOrder';
import { createSessionRuntime, type SessionRuntime } from '../features/runtime';
import { applySelfInfo, encodeAppStart, type SelfInfo, selfInfoFeature } from '../features/selfInfo';
import * as signing from '../features/signing';
import * as telemetryPushes from '../features/telemetryPushes';
import { resetTelemetrySubscriptions } from '../features/telemetryPushes';
import * as telemetrySubscriptions from '../features/telemetrySubscriptions';
import { getDeviceTime, setDeviceTime, syncDeviceTime, syncDeviceTimeIfBehind } from '../features/time';
import { getTuningParams, setTuningParams, type TuningParams } from '../features/tuning';
import { contactKindToAdvType, flagsWithRemoteCli, flagsWithTelemetryPerms } from '../model/contacts';
import type { ContactRecord } from '../model/contactTypes';
import {
  ContactTableFullError,
  FeatureDisabledError,
  ProtocolError,
  ProtocolTimeoutError,
  UnknownContactError,
} from '../model/errors';
import type { DiscoveredRow } from '../model/state/discoveredStore';
import { SessionState } from '../model/state/model';
import type {
  Channel,
  Contact,
  PathHashSize,
  RawPacket,
  SyncProgress,
  TelemetryPerms,
  TelemetryPushLease,
  TelemetrySubscription,
  TransportState,
} from '../model/types';
import { DEFAULT_SYNC_PROGRESS } from '../model/types';
import { MeshCoreEvents } from '../ports/events';
import { type Logger, noopLogger } from '../ports/logger';
import type { Transport } from '../ports/transport';
import { ERR_CODE, RESP, type STATS_TYPE } from '../protocol/codes';
import { buildReboot, buildSendSelfAdvert } from '../protocol/encode';
import { parseCompanionFrame } from '../protocol/frame';
import { PAYLOAD_TYPE, parseMeshPacket, ROUTE_TYPE } from '../protocol/meshPacket';
import type {
  AclEntry,
  AvgMinMaxResult,
  LocalStats,
  LoginSuccess,
  NeighboursPage,
  OwnerInfo,
  TraceData,
} from '../protocol/repeater';

const DEFAULT_APP_NAME = 'meshcore-ts';
const DEFAULT_APP_VERSION = 1;
const { CHANNEL_SLOT_COUNT } = channels; // enumerate idx 0..39 on connect (matches official firmware)

// Cap on how long the handshake waits for RESP_CONTACTS_START before falling
// back to enumerating channels with an unknown contact total. The radio
// normally answers within a frame; this just keeps us from stalling forever on
// a misbehaving device.
const CONTACTS_START_WAIT_MS = 3000;

// Small delay between consecutive cmd writes so the BLE link doesn't queue too
// many frames the radio can't ack in time. Empirical on Heltec/RAK hardware.
const WRITE_GAP_MS = 50;

// How long to wait for RESP_OK / RESP_ERR after a SET_CHANNEL write before
// giving up. The radio normally responds within ~50ms; 2s leaves slack for a
// busy BLE link without leaving the UI hanging on a dead device.
const SET_CHANNEL_TIMEOUT_MS = 2000;

// Periodic CMD_DEVICE_QUERY to keep the link warm — the firmware replies with
// RESP_DEVICE_INFO so a dead link surfaces as a write timeout or missing reply
// rather than waiting on user-initiated traffic. Mirrors meshcore-open's
// battery/radio-stats polling pattern (protocol traffic doubles as liveness).
const LIVENESS_POLL_MS = 60_000;
// Floor for watchRadioSettings(): shorter requested intervals are raised to it.
const MIN_SETTINGS_POLL_MS = 10_000;

/** What a command issued on a session that is not started (never started, or
 *  stopped, including from a listener during stop()'s teardown) rejects with. */
const SESSION_NOT_STARTED = 'session not started';

// Default wait for a typed RESP_* reply to a feature ctx.request({ expect }).
const REQUEST_TIMEOUT_MS = 5_000;

// How long a timed-out ack waiter keeps its place in the ack FIFO as a
// tombstone (see retireAck). The firmware answers every command, so a reply
// that missed its waiter's timeout is usually just late; the tombstone takes
// it so it can't settle the next waiter. If the reply was lost instead, the
// tombstone is dropped after this long so later commands get their own.
const ACK_TOMBSTONE_MS = 5_000;

// How long the handshake's GET_CUSTOM_VARS probe holds its reply slots when
// neither its reply nor a later command's arrives: a waiter's timeout plus
// the tombstone time it would otherwise get.
const GPS_PROBE_GIVE_UP_MS = REQUEST_TIMEOUT_MS + ACK_TOMBSTONE_MS;

interface PendingAck {
  resolve: (result: AckResult) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Write-order stamp (features/replyOrder.ts). */
  seq: number;
  /** The command can't be answered RESP_OK (it has a typed reply, and only a
   *  RESP_ERR stands in for it), so a RESP_OK skips this entry. */
  errOnly?: boolean;
  /** A frame with this code also answers the command, settling the entry. */
  answeredBy?: number;
  /** When `answeredBy` arrives: whether it counts as success, and whether the
   *  frame stops there (true) or still goes on to its feature handler. */
  answerOk?: boolean;
  consumeAnswer?: boolean;
  /** When set, only an `answeredBy` frame this accepts answers the command. */
  answerMatch?: (frame: Buffer) => boolean;
  /** The slot of a typed RESP_SENT waiter (a path discovery): its command is
   *  answered RESP_SENT, so it is one of the waiters a dropped RESP_SENT may
   *  have belonged to (see noteReplyDropped). */
  takesSent?: boolean;
  /** The waiter timed out. The entry holds its place in the FIFO so the late
   *  answer is dropped here instead of settling the next waiter. */
  tombstone?: boolean;
  /** A tombstone ahead of this waiter dropped a reply that would otherwise
   *  have been this waiter's. If it times out, that reply may have been its
   *  own (the tombstone's was lost), so it leaves no tombstone behind, only an
   *  orphaned reply (see retireAck). */
  replyMaybeTaken?: boolean;
}

// Awaiter for a solicited typed reply (a GET command's RESP_* frame), keyed by
// expected code in `pendingTyped`. FIFO per code.
interface PendingTyped {
  resolve: (frame: Buffer) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Write-order stamp (features/replyOrder.ts). */
  seq: number;
  /** When set, only a frame this accepts is this waiter's reply. */
  match?: (frame: Buffer) => boolean;
}

/** What a typed request's write got back: its typed reply, or RESP_OK/ERR. */
type TypedOrAck = { frame: Buffer } | { ack: AckResult };

export interface MeshCoreSessionOptions {
  transport: Transport;
  logger?: Logger;
  /** APP_START app name. Default 'meshcore-ts'. */
  appName?: string;
  /** APP_START version byte. Default 1. */
  appVersion?: number;
  /** Sync the radio's RTC to the host clock during the connect handshake:
   *  GET_DEVICE_TIME, then SET_DEVICE_TIME if the radio is behind, or if
   *  GET_DEVICE_TIME times out or answers RESP_ERR. Most boards have no RTC
   *  battery and boot with a stale clock, which gets their adverts discarded
   *  as replays.
   *
   *  Firmware won't move its clock backwards, so a host clock that is wrongly
   *  ahead would leave the radio ahead for good. The push is skipped (with a
   *  warning) when the host clock reads before 2026-01-01 UTC, or when the
   *  radio already reads a time past that date and the host is more than a day
   *  ahead of it: a clock that was right once doesn't drift that far, so one of
   *  the two is wrong and leaving the radio alone is the safe choice. Call
   *  `syncDeviceTime()` to push anyway.
   *
   *  Each command waits up to 5 s, so a radio that answers neither adds up to
   *  10 s to the handshake. Set `false` to manage the radio clock yourself
   *  (getDeviceTime / setDeviceTime / syncDeviceTime). Default `true`. */
  syncTimeOnConnect?: boolean;
}

/**
 * The protocol session core: owns the inbound-frame ingest, the reply-
 * correlation FIFOs (ack + typed), the handshake, the liveness poll, and the
 * transport-state lifecycle. Feature modules receive a {@link FeatureContext}
 * bound to this session and own their own wire codes via the registry.
 *
 * Ported verbatim from the donor `ProtocolSession`; the ~60 user-facing command
 * methods are layered on in a later task.
 */
export class MeshCoreSession {
  private readonly transport: Transport;
  private readonly appName: string;
  private readonly appVersion: number;
  private readonly syncTimeOnConnect: boolean;

  /** Typed event bus the session and consumers subscribe to. */
  readonly events = new MeshCoreEvents();
  /** In-memory session model. */
  readonly state = new SessionState();
  /** Repeater admin auth + pending-request store. */
  readonly admin = new AdminSessionStore();
  /** Structured logger (defaults to no-op). */
  readonly log: Logger;
  /** Per-session mutable feature state. */
  readonly rt: SessionRuntime;

  private connected = false;
  /** True from a start() on an already-connected transport until the connect
   *  branch runs for that connection (or the connection goes). start() takes
   *  ownership of the connection at once (`connected` is set) but defers the
   *  connect branch's work and broadcast; see start(). */
  private connectDeferred = false;
  /** True between start() and stop(). */
  private started = false;
  /** True while stop() runs its teardown, whose events reach listeners
   *  synchronously; start() is refused meanwhile (see stop()). */
  private stopping = false;
  /** Bumped by every start(), so work queued under one start() can tell it
   *  has been overtaken by a stop() and a later start(). */
  private startGen = 0;
  /** Aborted by stop(), and replaced by the start() that follows, so work
   *  that outlives a single write (a sendDmTextWithRetry retry loop) ends with
   *  the session it started on instead of writing on the next one. */
  private runAbort = new AbortController();
  /** Queue of awaiters for the next RESP_OK / RESP_ERR. The companion protocol
   *  has no correlation id, so we FIFO: any OK/ERR routes to the oldest
   *  pending awaiter. A waiter that times out stays queued for a while as a
   *  tombstone (see retireAck) so its late answer can't settle the next one. */
  private readonly pendingAcks: PendingAck[] = [];
  /** High-level handshake progress surfaced to the UI footer. Updated as we
   *  enumerate channel slots (and, later, contacts) during handshake. */
  private syncProgress: SyncProgress = { ...DEFAULT_SYNC_PROGRESS };
  /** Serializes device-sync operations (handshake + active re-fetch getters)
   *  that share the single-use armWaiter slots and the typed-reply FIFO. */
  private syncLock: Promise<unknown> = Promise.resolve();
  /** Resolved when RESP_CONTACTS_START arrives during the handshake, so the
   *  channel-enumeration loop can wait for the contact total and avoid the
   *  progress bar jumping backwards when total grows mid-sync. */
  /** The handshake's GET_CUSTOM_VARS probe while it holds its reply slots.
   *  `seq`: its write-order stamp; commands stamped above it were written
   *  after it.
   *  `abort` frees the slots. `settled` resolves once they are gone: true
   *  when the probe was answered or its reply is known lost, false when it
   *  was given up on with its reply still possibly in flight. A probe given
   *  up on (`gaveUp`) stays here, holding custom-vars reads off, until its
   *  late reply arrives, a later command's answer shows the reply was lost
   *  (see noteLaterAnswer), or the link goes. */
  private gpsProbe: {
    seq: number;
    abort: (reason: Error) => void;
    settled: Promise<boolean>;
    gaveUp: boolean;
  } | null = null;
  /** FIFO of awaiters per expected RESP_* code, for ctx.request({ expect }). */
  private readonly pendingTyped = new Map<number, PendingTyped[]>();
  /** Per-contact tail of the full-record rewrites in flight; see
   *  withContactRecordLock. */
  private readonly contactRecordLocks = new Map<string, Promise<void>>();
  private livenessTimer: ReturnType<typeof setInterval> | null = null;
  /** Intervals requested by active watchRadioSettings() subscribers. */
  private readonly settingsWatchers = new Set<{ intervalMs: number }>();
  private settingsTimer: ReturnType<typeof setTimeout> | null = null;
  /** Period the armed settings timer runs at. */
  private settingsPollMs = 0;
  /** When the settings poll last ticked (or was first armed) on this
   *  connection; the next tick is due one period after it. Kept while
   *  subscribers come and go so churn can't postpone the tick; cleared on
   *  disconnect. */
  private settingsPollAnchor: number | null = null;
  /** A settings poll tick is waiting in (or running from) the GPS queue. */
  private settingsPollQueued = false;
  /** Device-sync operations (handshake, locked getters) currently in flight. */
  private syncOps = 0;
  /** Why the last teardown happened: what an ack waiter it settled rejects
   *  with in request(), matching the typed-reply waiters it rejects directly. */
  private closeReason = '';
  /** Bumped by every teardown. A handshake records it when it starts and
   *  abandons itself at its next step once it has moved on, so a handshake
   *  overtaken by a disconnect neither reports progress on the dead link nor
   *  keeps writing on the link a reconnect brings up. */
  private connectionGen = 0;

  /** The capability surface handed to feature modules. */
  private readonly ctx: FeatureContext;
  /** Inbound-frame dispatch: every code-owned RESP/PUSH frame is handled by
   *  exactly one of these feature modules. The only frames NOT routed here are
   *  solicited typed replies (ctx.request `expect`, via pendingTyped) and the
   *  shared RESP_OK/RESP_ERR ack channel — see onPacket. */
  private readonly registry = new FeatureRegistry([
    contactsFullFeature,
    battStorageFeature,
    autoAddFeature,
    deviceInfoFeature,
    selfInfoFeature,
    // A RESP_CUSTOM_VARS no waiter claimed: a reply that came in after its
    // request timed out. Applied only while the link it came in on is live, so
    // one delivered after stop() can't restore state the teardown cleared.
    {
      handles: [RESP.CUSTOM_VARS],
      handle: (_code: number, frame: Buffer) => {
        // Custom-vars reads are held off while a given-up probe's reply may
        // still come, so this is it: the hold can end, and the probe's
        // orphaned reply has come.
        if (this.gpsProbe?.gaveUp) {
          this.gpsProbe = null;
          noteUnclaimedReply(this);
        }
        applyCustomVars(this.ctx, frame, { live: this.liveGuard() });
      },
    },
    contactsFeature,
    drainFeature,
    channels.channelsFeature,
    channelMessages.channelMessagesFeature,
    directMessages.directMessagesFeature,
    repeaterAdmin.repeaterAdminFeature,
    deviceAdmin.deviceAdminFeature,
    pathDiagnostics.pathDiagnosticsFeature,
    rawData.rawDataFeature,
  ]);

  constructor(opts: MeshCoreSessionOptions) {
    this.transport = opts.transport;
    this.log = opts.logger ?? noopLogger;
    this.appName = opts.appName ?? DEFAULT_APP_NAME;
    this.appVersion = opts.appVersion ?? DEFAULT_APP_VERSION;
    this.syncTimeOnConnect = opts.syncTimeOnConnect ?? true;
    this.rt = createSessionRuntime();
    this.ctx = {
      writeFrame: (frame) => this.writeFrame(frame),
      writeAckSink: (frame, onAck) => this.writeAckSink(frame, onAck),
      writeExpectingReply: (frame, replyCode, onErr, onSlot) => this.writeExpectingReply(frame, replyCode, onErr, onSlot),
      request: (frame, reqOpts) => this.request(frame, reqOpts),
      requestOrNull: (frame, expect, timeoutMs) => this.requestOrNull(frame, expect, timeoutMs),
      requestOrError: (frame, expect, reqOpts) => this.requestOrError(frame, expect, reqOpts),
      events: this.events,
      state: this.state,
      log: this.log,
      admin: this.admin,
      rt: this.rt,
      getTransportState: () => this.getTransportState(),
      contactsSync: (signal) => this.contactsSync(signal),
      noteReplyDropped: (code, errorCode) => this.noteReplyDropped(code, errorCode),
      withContactRecordLock: (contactKey, fn) => this.withContactRecordLock(contactKey, fn),
    };
  }

  start(): void {
    // A listener on one of stop()'s teardown events restarting the session
    // would reopen command admission mid-teardown, the very race stop()
    // closes, and the rest of the teardown would then run on the new start.
    // Ignored rather than thrown: a throw would unwind through the event
    // emit and abort stop() before it fails the in-flight awaiters.
    if (this.stopping) {
      this.log.warn('start() called from within stop() ignored');
      return;
    }
    // Only a stopped -> started transition opens a new generation; a repeated
    // start() must not strand work queued under the current one.
    if (!this.started) {
      this.startGen += 1;
      this.runAbort = new AbortController();
    }
    this.started = true;
    this.transport.onData((chunk) => this.ingest(chunk));
    this.transport.onStateChange((s) => this.onTransportState(s));
    // The repeaterAdmin feature owns the admin awaiter queues and registers the
    // directMessages intercept hooks (RESP_SENT tag + CLI reply) against them.
    repeaterAdmin.registerAdminHooks(this.ctx);
    this.purgeCorruptedChannels();
    channels.rebuildIndexes(this.ctx);
    // If the transport already happens to be connected at start (e.g. auto-
    // reconnect on app launch, or a serial port the caller opened before
    // constructing the session), drive it through the same connect branch a
    // live idle -> connected transition takes. Doing the work inline here
    // instead meant this path silently skipped everything that branch does
    // beyond the handshake — the presence clear, the liveness poll, and the
    // `transportState` broadcast consumers subscribe to.
    //
    // The connection is owned NOW: `connected` is set before start() returns,
    // because commands are accepted from this point (isCommandable() asks the
    // transport, not the latch). Setting it later left a window in which a
    // disconnect matched no connected edge, so nothing was torn down: the
    // connection generation the telemetry guard checks stayed put, and a
    // firmware ver code read on the dead link outlived it.
    //
    // The connect branch's work and broadcast are deferred by a microtask
    // (`connectDeferred`), which matters twice:
    //
    //  - Consumers routinely subscribe AFTER start() in the same tick. A
    //    broadcast from inside start() reaches nobody; one from a microtask
    //    reaches every handler attached anywhere in that tick.
    //  - A transport that announces an already-open port itself queues that
    //    announcement when it is CONSTRUCTED (SerialTransport does, see
    //    transports/serialTransport.ts), so it runs ahead of this one. That
    //    announcement runs the deferred branch (onTransportState) and leaves
    //    this a no-op. Exactly one 'connected' either way — no de-duplication
    //    of the event bus needed, so genuinely repeated states from a
    //    transport still reach consumers.
    //
    // A disconnect before either runs takes the disconnect branch as for any
    // other connection, and cancels the deferred work.
    if (this.transport.getState() === 'connected') {
      this.connected = true;
      this.connectDeferred = true;
      queueMicrotask(() => {
        // Already run by the transport's own announcement, or the connection
        // went (disconnect or stop()) first: nothing left for us to do.
        if (!this.connectDeferred) return;
        if (this.transport.getState() !== 'connected') {
          // Gone without an announcement: end the connection we took.
          this.connectDeferred = false;
          this.connected = false;
          this.tearDownConnection('transport disconnected');
          return;
        }
        this.onTransportState('connected');
      });
    }
  }

  /** Drop persisted channels whose name contains non-printable bytes — these
   *  are leftovers from before parseChannelInfo correctly null-terminated the
   *  name field. The radio will re-publish the clean version on next handshake. */
  private purgeCorruptedChannels(): void {
    const printable = /^[\x20-\x7e][\x20-\x7e\s]*$/;
    const all = this.state.getChannels();
    const kept = all.filter((c) => printable.test(c.name));
    if (kept.length !== all.length) {
      this.log.warn(`purging ${all.length - kept.length} channel(s) with non-printable names`);
      this.state.setChannels(kept);
      this.events.emit('channels', this.state.getChannels());
    }
  }

  stop(): void {
    // Stopped first, before any teardown below emits an event: a listener
    // that issues a command from one of those events (re-subscribing from
    // `telemetrySubscriptionEnded`, say) must be refused, not race the rest
    // of the shutdown. Every write goes through writeFrame(), which refuses
    // once `started` is false, so this covers commands that skip
    // isCommandable() too.
    // A stop() from a listener on one of this stop()'s own teardown events:
    // the outer call is already tearing down, and clearing `stopping` on the
    // way out here would let a following start() through mid-teardown.
    if (this.stopping) return;
    this.started = false;
    this.stopping = true;
    try {
      this.teardownForStop();
    } finally {
      // Ends in-flight DM retry loops while still inside stop(): one waiting
      // out an attempt would otherwise resume after a quick start() and write
      // its next attempt on the new session. After the teardown, so a retry
      // sees the 'failed' the teardown gives a send still waiting for
      // RESP_SENT, and before `stopping` clears, so the 'failed' a retry
      // reports for its message can't trigger a start() that outruns it.
      // The abort only wakes the retries (no consumer code runs in it); their
      // messages are failed by a direct call, so a listener that throws
      // throws out of stop().
      this.runAbort.abort(new Error('session stopped'));
      try {
        directMessages.failStoppedDmRetries(this.ctx);
      } finally {
        this.stopping = false;
      }
    }
  }

  private teardownForStop(): void {
    resetContactsIter(this.ctx);
    resetDrain(this.ctx);
    directMessages.resetDmState(this.ctx, 'session stopped');
    repeaterAdmin.resetAdmin(this.ctx, 'session stopped');
    resetTelemetrySubscriptions(this.ctx, 'session stopped');
    deviceAdmin.resetDeviceAdmin(this.ctx, 'session stopped');
    pathDiagnostics.resetPathDiagnostics(this.ctx, 'session stopped');
    // Outgoing sends nobody has relayed yet must not survive the session:
    // otherwise the first relay heard after a restart is credited to whatever
    // stale entry is still sitting in the buffer.
    this.rt.pendingChannelSends.clear();
    this.rt.recentInboundChannelMsgs.clear();
    this.rt.meshObs.clear();
    this.rt.dmObs.clear();
    this.stopLivenessPoll();
    // Tear the live connection down before forgetting the edge. Clearing
    // `connected` alone would leave the session holding everything the connect
    // branch set up — in-flight acks and typed awaiters, sync progress, the
    // correlation buffers — with no edge left for a later 'disconnected' to
    // match, so onTransportState's disconnect branch would never run and those
    // awaiters would ride out their full timeouts. `session.stop()` followed by
    // `port.close()` is the shipped teardown order in the examples, so this is
    // the common path, not a corner.
    this.connectDeferred = false;
    if (this.connected) this.tearDownConnection('session stopped');
    // Forget the connected edge too. `connected` exists to make
    // onTransportState's connect branch run once per connect; a stopped
    // session has run it zero times since the stop, so latching it true is a
    // lie that makes stop() -> start() on a still-connected transport a silent
    // no-op — no handshake, no liveness poll, no 'connected' broadcast.
    // Clearing it lets the next start() re-drive the whole connect branch.
    this.connected = false;
  }

  /** Current transport connection state. */
  getTransportState(): TransportState {
    return this.transport.getState();
  }

  /** True when the transport is live AND this session is started — i.e. a
   *  command issued now can actually reach the radio.
   *
   *  Deliberately NOT `this.connected`. That field is an edge latch whose only
   *  job is keeping onTransportState's connect/disconnect branches to one run
   *  apiece. It used to flip one microtask after `start()` on a transport that
   *  was already connected (start() now sets it at once). Gating commands on it
   *  made `session.start()` followed by an awaited command IN THE SAME TICK
   *  silently return false without ever writing the frame — and since start()
   *  is synchronous and non-awaitable, that is the natural call shape. It hit
   *  BLE hardest: createBleTransport initialises its state to 'connected' and
   *  its watchState hook is optional, so a consumer that omits it gets no
   *  announcement at all and start()'s microtask is the only thing that ever
   *  sets the latch. This predicate asks the transport directly, which is what
   *  v0.8.0's synchronous `connected = true` in start() effectively did. */
  private isCommandable(): boolean {
    return this.started && this.transport.getState() === 'connected';
  }

  /** A check that stays true while this session is started on a connected
   *  transport and no teardown has run since connection `gen` (default: the
   *  current one). For state a reply applies across event callbacks, any of
   *  which may tear the link down, and for a reply that arrives after stop()
   *  or a disconnect. */
  private liveGuard(gen = this.connectionGen): () => boolean {
    return () => gen === this.connectionGen && this.isCommandable();
  }

  /** Refuse a command up front, before it touches any shared state (a path
   *  shim, a reply tag, a FIFO slot), on a session that is not started. The
   *  write itself would be refused too, but only after the command had set
   *  that state up, and its cleanup could then land after a following
   *  start() and undo a newer command's. */
  private assertStarted(): void {
    if (!this.started) throw new Error(SESSION_NOT_STARTED);
  }

  /** The one path every command frame takes to the radio. Refuses while the
   *  session is not started, so a command issued from an event a stop()
   *  teardown emits (or any time after stop()) never reaches the transport,
   *  including from methods that skip isCommandable(). */
  private async writeFrame(frame: Buffer): Promise<void> {
    if (!this.started) throw new Error(SESSION_NOT_STARTED);
    await this.transport.send(frame);
  }

  /** Generic send→await for feature modules. See FeatureContext.request. */
  private async request(
    frame: Buffer,
    opts?: { expect?: number; timeoutMs?: number; orDisabled?: boolean },
  ): Promise<Buffer> {
    if (opts?.expect === undefined) {
      // RESP_OK / RESP_ERR path — reuse the shared, correlation-id-less ack FIFO
      // (see the pendingAcks field comment): concurrent OK/ERR writers can
      // cross-resolve, so callers must serialize. Only a RESP_ERR rejects
      // ProtocolError: a timeout rejects ProtocolTimeoutError and a teardown
      // the teardown's reason, as on the typed-reply path below.
      const { promise, entry } = this.awaitAck(opts?.timeoutMs ?? REQUEST_TIMEOUT_MS);
      if (opts?.orDisabled) {
        entry.answeredBy = RESP.DISABLED;
        entry.answerOk = false;
        entry.consumeAnswer = true;
      }
      try {
        await this.writeFrame(frame);
      } catch (err) {
        this.popPendingAck(entry);
        throw err;
      }
      const ack = await promise;
      if (ack.answeredBy === RESP.DISABLED) throw new FeatureDisabledError();
      if (ack.timedOut) throw new ProtocolTimeoutError(RESP.OK);
      if (ack.closed) throw new Error(this.closeReason);
      if (!ack.ok) throw new ProtocolError(ack.errorCode);
      return Buffer.alloc(0);
    }
    // Typed-reply path — resolve the next inbound frame whose code === expect.
    const expect = opts.expect;
    // RESP_OK / RESP_ERR must flow through the bare-ack path above (omit `expect`);
    // intercepting them as typed replies would steal a concurrent device-write's ack.
    if (expect === RESP.OK || expect === RESP.ERR) {
      throw new Error('request({ expect }) cannot await RESP_OK/RESP_ERR — omit `expect`');
    }
    // A RESP_ERR answers in place of the typed reply (e.g. ERR_CODE_UNSUPPORTED_CMD
    // from firmware without the command), so it rejects here rather than
    // waiting out the timeout or being credited to another command.
    const reply = await this.requestTypedOrAck(frame, expect, opts.timeoutMs ?? REQUEST_TIMEOUT_MS);
    if ('frame' in reply) return reply.frame;
    throw new ProtocolError(reply.ack.errorCode);
  }

  /** Send a frame and resolve EITHER its typed reply (code === expect) OR null
   *  on a RESP_ERR. See FeatureContext.requestOrNull. */
  private async requestOrNull(
    frame: Buffer,
    expect: number,
    timeoutMs: number = REQUEST_TIMEOUT_MS,
  ): Promise<Buffer | null> {
    if (expect === RESP.OK || expect === RESP.ERR) {
      throw new Error('requestOrNull cannot expect RESP_OK/RESP_ERR — they resolve to null');
    }
    const reply = await this.requestTypedOrAck(frame, expect, timeoutMs);
    return 'frame' in reply ? reply.frame : null;
  }

  /** Send a frame and resolve its typed reply, rejecting ProtocolError on a
   *  RESP_ERR. See FeatureContext.requestOrError. */
  private async requestOrError(
    frame: Buffer,
    expect: number,
    opts: {
      timeoutMs?: number;
      match?: (frame: Buffer) => boolean;
      onReply?: (frame: Buffer) => void;
      onWriteSettled?: () => void;
      release?: AbortSignal;
    } = {},
  ): Promise<Buffer> {
    if (expect === RESP.OK || expect === RESP.ERR) {
      throw new Error('requestOrError cannot expect RESP_OK/RESP_ERR — omit `expect` and use request()');
    }
    const reply = await this.requestTypedOrAck(
      frame,
      expect,
      opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
      opts.match,
      opts.onReply,
      opts.onWriteSettled,
      opts.release,
      true,
    );
    if ('frame' in reply) return reply.frame;
    throw new ProtocolError(reply.ack.errorCode);
  }

  /** Arm a typed-reply waiter and an ack waiter against one write, so the
   *  command's answer is caught whichever form it takes: its typed reply, or a
   *  RESP_ERR consumed via the ack FIFO (never leaking to another command)
   *  rather than waiting out the typed-reply timeout. A typed command is never
   *  answered RESP_OK, so the ack waiter is `errOnly`: a RESP_OK passes it by
   *  for the next ack waiter. The two waiters share one write-order stamp, a
   *  timer and a settle guard; whichever fires first removes the other.
   *  Rejects ProtocolTimeoutError on timeout, or the write error.
   *  `onWriteSettled` runs when the write completes or fails (with
   *  `waitWritten`, once the transport's `whenWritten`, if any, resolves
   *  too), even after the promise has settled. Aborting `signal` gives up the request's place in
   *  both FIFOs, tombstone included, for when the caller knows its answer was
   *  lost; a pending promise rejects with `signal.reason`. */
  private requestTypedOrAck(
    frame: Buffer,
    expect: number,
    timeoutMs: number,
    match?: (frame: Buffer) => boolean,
    onReply?: (frame: Buffer) => void,
    onWriteSettled?: () => void,
    signal?: AbortSignal,
    waitWritten = false,
  ): Promise<TypedOrAck> {
    return new Promise<TypedOrAck>((resolve, reject) => {
      let settled = false;
      const removeTyped = () => {
        const q = this.pendingTyped.get(expect);
        if (!q) return;
        const i = q.indexOf(typedEntry);
        if (i !== -1) q.splice(i, 1);
        if (q.length === 0) this.pendingTyped.delete(expect);
      };
      const removeAck = () => {
        const i = this.pendingAcks.indexOf(ackEntry);
        if (i !== -1) this.pendingAcks.splice(i, 1);
      };
      // A RESP_SENT waiter is one of the RESP_SENT queues telemetry tag
      // certainty watches (see ReplyOrderRuntime.typedSentWaiters): count it
      // while it waits, and say whether it left the queues in step.
      const sentWaiter = expect === RESP.SENT;
      const sentDone = (disturbed: boolean) => {
        if (!sentWaiter) return;
        this.rt.replyOrder.typedSentWaiters -= 1;
        if (disturbed) noteSentDisturbance(this);
        notifySentQueues(this);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        removeTyped();
        sentDone(true);
        // The late answer may be the typed reply or a RESP_ERR. Either one
        // clears the tombstone; the typed reply then goes on as usual.
        ackEntry.answeredBy = expect;
        ackEntry.answerMatch = match;
        ackEntry.consumeAnswer = false;
        this.retireAck(ackEntry);
        reject(new ProtocolTimeoutError(expect));
      }, timeoutMs);
      const seq = nextReplySeq(this);
      // RESP_OK / RESP_ERR routes here via the ack FIFO.
      const ackEntry: PendingAck = {
        resolve: (ack) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          removeTyped();
          sentDone(ack.closed === true || !errorKeepsQueuesInStep(this, ackEntry));
          resolve({ ack });
        },
        timer,
        seq,
        errOnly: true,
        takesSent: sentWaiter || undefined,
      };
      // The typed reply (the success case) routes here via pendingTyped.
      const typedEntry: PendingTyped = {
        resolve: (f: Buffer) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          removeAck();
          sentDone(false);
          try {
            onReply?.(f);
          } catch (err) {
            this.log.warn(`onReply threw: ${(err as Error).message}`);
          }
          resolve({ frame: f });
        },
        reject: (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          removeAck();
          sentDone(true);
          reject(err);
        },
        timer,
        seq,
        match,
      };
      this.pendingAcks.push(ackEntry);
      const queue = this.pendingTyped.get(expect) ?? [];
      queue.push(typedEntry);
      this.pendingTyped.set(expect, queue);
      if (sentWaiter) this.rt.replyOrder.typedSentWaiters += 1;
      signal?.addEventListener(
        'abort',
        () => {
          this.popPendingAck(ackEntry);
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          removeTyped();
          sentDone(true);
          reject(signal.reason);
        },
        { once: true },
      );
      const write = this.writeFrame(frame);
      // writeFrame hands the frame to transport.send() synchronously, so this
      // covers it and the frames before it, not any written after. A hook that
      // fails counts the frame as written when send() settles.
      let written: Promise<void> | undefined;
      if (onWriteSettled && waitWritten && this.transport.whenWritten) {
        // The hook may throw or reject with anything, null included.
        const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));
        try {
          written = Promise.resolve(this.transport.whenWritten()).catch((err: unknown) => {
            this.log.warn(`transport whenWritten failed: ${describe(err)}`);
          });
        } catch (err) {
          this.log.warn(`transport whenWritten threw: ${describe(err)}`);
        }
      }
      write.catch((err) => {
        // A write that fails after the timeout never reached the radio, so no
        // answer is coming for its tombstone.
        this.popPendingAck(ackEntry);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        removeTyped();
        sentDone(true);
        reject(err as Error);
      });
      if (onWriteSettled) {
        const writeSettled = () => {
          try {
            onWriteSettled();
          } catch (err) {
            this.log.warn(`onWriteSettled threw: ${(err as Error).message}`);
          }
        };
        // A transport whose send() resolves on queueing (serial, TCP) reports when
        // the bytes left the host; only this callback, and only with
        // `waitWritten` (runCli's tag hold-back), waits for it.
        write
          .then(
            () => written,
            () => undefined,
          )
          .then(writeSettled, writeSettled);
      }
    });
  }

  /** Decode one inbound transport chunk (a complete companion frame). Mesh
   *  frames are recorded as flood observations only; companion frames are built
   *  into a RawPacket and dispatched through onPacket. Moved verbatim from the
   *  BLE transport's onData. */
  private ingest(chunk: Uint8Array): void {
    const frame = Buffer.from(chunk);
    const parsed = parseCompanionFrame(frame);
    if (!parsed) return;
    const fullHex = frame.toString('hex');
    const fullBytes = [...frame];
    if (parsed.kind === 'mesh') {
      // Surface the raw on-air bytes to consumers (e.g. a packet inspector)
      // before the internal observation tee. Fires for both sources; only
      // log_rx (0x88) bytes are reliably structurally decodable downstream.
      this.events.emit('rawPacket', {
        hex: parsed.meshHex,
        source: parsed.source,
        snr: parsed.snr,
        rssi: parsed.rssi,
      });
      // PUSH_CODE_LOG_RX_DATA (0x88) carries the raw on-air mesh packet,
      // including the per-hop path bytes our PathViewer renders. Decode it
      // here and tee the observation into the side-channel buffer so the
      // later RESP_CHANNEL_MSG_RECV_V3 can correlate.
      if (parsed.source === 'log_rx') {
        const mesh = parseMeshPacket(parsed.meshBytes);
        if (mesh && mesh.payloadType === PAYLOAD_TYPE.GRP_TXT && mesh.payload.length >= 1) {
          const channelHash = mesh.payload[0];
          const encrypted = mesh.payload.subarray(1);
          const payloadFingerprint = createHash('sha1').update(encrypted).digest('hex').slice(0, 16);
          const observation = {
            recordedAt: Date.now(),
            channelHash,
            hashSize: mesh.hashSize,
            hashCount: mesh.hashCount,
            pathHex: mesh.pathHex,
            finalSnr: parsed.snr,
            payloadFingerprint,
            // Kept, not just hashed: relay attribution MAC-verifies and
            // decrypts this against the channel secret to read the sender's
            // timestamp, which identifies *which* of our sends was relayed.
            encryptedHex: encrypted.toString('hex'),
          };
          // A late copy of an inbound channel message we already delivered
          // (typically a longer route arriving after the sync) is merged into
          // that message. It must not also sit in meshObs, where a later
          // RESP_CHANNEL_MSG_RECV for another message could claim it.
          if (!this.rt.recentInboundChannelMsgs.attributeObservation(observation, this.state, this.events)) {
            this.rt.meshObs.record(observation);
            // If this observation is a repeater relaying one of our recent
            // outgoing channel sends, attribute it back to that message — the
            // helper broadcasts messagePathHeard with the message id and path.
            this.rt.pendingChannelSends.attributeObservation(observation, this.state, this.events);
          }
        } else if (
          mesh &&
          mesh.payloadType === PAYLOAD_TYPE.TXT_MSG &&
          (mesh.routeType === ROUTE_TYPE.FLOOD || mesh.routeType === ROUTE_TYPE.TRANSPORT_FLOOD) &&
          mesh.payload.length >= 2
        ) {
          // A flooded DM. The firmware reports a direct-routed arrival as
          // path_len 0xFF with no path, so only flood receptions are worth
          // keeping for RESP_CONTACT_MSG_RECV_V3 to correlate against.
          this.rt.dmObs.record({
            recordedAt: Date.now(),
            destHash: mesh.payload[0],
            srcHash: mesh.payload[1],
            hashSize: mesh.hashSize,
            hashCount: mesh.hashCount,
            pathHex: mesh.pathHex,
            finalSnr: parsed.snr,
            payloadFingerprint: createHash('sha1').update(mesh.payload.subarray(2)).digest('hex').slice(0, 16),
          });
        }
      }
      // Mesh frames are not routed through onPacket — the donor's onPacket
      // early-returns on non-companion kinds. The observation tee above is the
      // only side effect.
      return;
    }
    const rawPacket: RawPacket = {
      timestamp: Date.now(),
      transportType: 'ble',
      kind: 'companion',
      hex: fullHex,
      bytes: fullBytes,
      payloadHex: parsed.payloadHex,
      payloadBytes: [...parsed.payloadBytes],
      code: parsed.code,
      codeName: parsed.codeName,
    };
    this.onPacket(rawPacket);
  }

  private onPacket = (p: RawPacket): void => {
    if (p.kind !== 'companion') return;
    const code = p.code;
    if (code === undefined) return;
    const frame = Buffer.from(p.bytes);
    this.log.trace(`rx code=0x${code.toString(16).padStart(2, '0')} (${p.codeName ?? '?'}) len=${frame.length}`);

    // (0) A typed frame that also answers a waiting command in the ack FIFO
    //     (writeExpectingReply, request's `orDisabled`) frees that command's
    //     slot, oldest first.
    const answers = (e: PendingAck) => e.answeredBy === code && (!e.answerMatch || e.answerMatch(frame));
    const answered = this.pendingAcks.findIndex(answers);
    // While an orphaned reply may still come, a RESP_SENT may be that one,
    // whichever send it is credited to (see ReplyOrderRuntime.orphanedReplies).
    if (code === RESP.SENT && this.rt.replyOrder.orphanedReplies > 0) noteSentDisturbance(this);
    let tookAck = false;
    // A typed request's tombstone cleared by this frame, which still goes on
    // below (to the next waiter for its code, or for a RESP_SENT the
    // RESP_SENT queues).
    let passedOn = false;
    // RESP_DISABLED also answers a key export, which has its own queue: an
    // export written before the import owns it.
    const exportSeq = code === RESP.DISABLED ? deviceAdmin.exportHeadSeq(this.ctx) : undefined;
    if (answered !== -1 && (exportSeq === undefined || this.pendingAcks[answered].seq < exportSeq)) {
      const entry = this.pendingAcks[answered];
      // A timed-out RESP_SENT waiter's (path discovery's) late reply goes on
      // below and is credited to whichever send waits next, not its own: the
      // RESP_SENT queues are out of step (see ReplyOrderRuntime).
      if (code === RESP.SENT && entry.tombstone) noteSentDisturbance(this);
      tookAck = true;
      passedOn = entry.tombstone === true && !entry.consumeAnswer;
      this.takeAck(answered, { ok: entry.answerOk ?? true, answeredBy: code }, answers);
      if (code !== RESP.CUSTOM_VARS) this.noteLaterAnswer(entry.seq);
      if (entry.consumeAnswer) return;
      // Passed on, the one reply fills two slots: the tombstone's, and the
      // send (or tombstone) it is credited to below. That send's own reply is
      // then one more than the queues wait for: an orphaned reply.
      // (For other codes, see step 1.)
      if (
        passedOn &&
        code === RESP.SENT &&
        ((this.pendingTyped.get(RESP.SENT)?.length ?? 0) > 0 ||
          repeaterAdmin.adminSentHeadSeq(this.ctx) !== undefined ||
          directMessages.dmSendHeadSeq(this.ctx) !== undefined)
      ) {
        noteReplyOrphaned(this);
      }
    }

    // (1) Solicited typed replies (ctx.request with `expect`) get first crack:
    //     the oldest waiter for this code whose `match` (if any) accepts it.
    //     RESP_SENT is also the answer to admin and DM sends, so a RESP_SENT
    //     waiter takes it only when it sent the oldest command still waiting
    //     for one; otherwise it falls through to directMessages, which picks
    //     between those two queues the same way.
    const typedQueue = this.pendingTyped.get(code);
    if (typedQueue && typedQueue.length > 0) {
      const i = typedQueue.findIndex((e) => !e.match || e.match(frame));
      const entry = i === -1 ? undefined : typedQueue[i];
      if (entry && (code !== RESP.SENT || this.typedOwnsSent(entry))) {
        typedQueue.splice(i, 1);
        if (typedQueue.length === 0) this.pendingTyped.delete(code);
        clearTimeout(entry.timer);
        // A RESP_CUSTOM_VARS may be the GPS probe's own late reply, so it
        // shows nothing about the probe. Nor does a frame a tombstone passed
        // on: it may be an older command's. Passed on, it fills two slots, so
        // this waiter's own reply is one more than anything waits for (a
        // RESP_SENT's was counted in step 0).
        if (passedOn && code !== RESP.SENT) noteReplyOrphaned(this);
        if (code !== RESP.CUSTOM_VARS && !passedOn) this.noteLaterAnswer(entry.seq);
        entry.resolve(frame);
        return;
      }
    }
    // A RESP_SENT that no admin, DM or typed send waits for, and that answered
    // no ack slot above, is an orphaned reply (see noteUnclaimedReply).
    if (
      code === RESP.SENT &&
      !tookAck &&
      repeaterAdmin.adminSentHeadSeq(this.ctx) === undefined &&
      directMessages.dmSendHeadSeq(this.ctx) === undefined
    ) {
      noteUnclaimedReply(this);
    }
    // (2) Code-owned frames go to their feature module.
    const feature = this.registry.get(code);
    if (feature) {
      feature.handle(code, frame, this.ctx);
      return;
    }

    // (3) The shared RESP_OK / RESP_ERR ack channel. These have no correlation
    //     id and aren't owned by any single feature. RESP_OK routes to the
    //     oldest queued device-write awaiter (the pendingAcks FIFO that backs
    //     every ctx.request()). RESP_ERR can also be the answer to an admin
    //     send, a DM send or a getContactByKey lookup instead of their usual
    //     reply, so it routes to whichever of those queues holds the oldest
    //     command still waiting (see features/replyOrder.ts). A RESP_ERR
    //     carries an error-code byte (frame[1]) so callers like
    //     addContactToRadio can detect ERR_CODE_TABLE_FULL. Any other unclaimed
    //     code is a no-op (e.g. a reply to a command we don't issue yet).
    if (code === RESP.OK) {
      if (!this.resolveNextAck(true, undefined, () => this.noteReplyDropped(RESP.OK))) {
        this.log.debug('unclaimed RESP_OK');
        noteUnclaimedReply(this);
      }
      return;
    }
    if (code === RESP.ERR) {
      // A truncated/bare one-byte RESP_ERR carries no error byte — read frame[1]
      // only when present so we pass `undefined` explicitly (matching ProtocolError's
      // bare-RESP_ERR semantics) rather than relying on an out-of-bounds read.
      this.routeErr(frame.length >= 2 ? frame[1] : undefined);
    }
  };

  /** Hand a RESP_ERR to the queue holding the oldest command still waiting for
   *  an answer. */
  private routeErr(errorCode: number | undefined): void {
    const ackSeq = this.pendingAcks[0]?.seq;
    const adminSeq = repeaterAdmin.adminSentHeadSeq(this.ctx);
    const dmSeq = directMessages.dmSendHeadSeq(this.ctx);
    // A lookup only takes the error its firmware handler can send.
    const lookupTakes = contactByKeyTakesErr(errorCode);
    const lookupSeq = lookupTakes ? contactByKeyHeadSeq(this.ctx) : undefined;
    const oldest = oldestSeq(ackSeq, adminSeq, dmSeq, lookupSeq);
    // If a tombstone drops the error and its own answer was lost, the error
    // belonged to the next live waiter in write order, on any queue this
    // RESP_ERR can answer, so that waiter leaves no tombstone of its own if it
    // times out.
    const onDropped = () => this.noteReplyDropped(RESP.ERR, errorCode);
    if (oldest === undefined) {
      this.log.debug(`unclaimed RESP_ERR (${repeaterAdmin.describeErrCode(errorCode)})`);
      noteUnclaimedReply(this);
    } else if (oldest === ackSeq) {
      this.resolveNextAck(false, errorCode, onDropped);
    } else if (oldest === adminSeq) {
      repeaterAdmin.failOldestAdminSend(this.ctx, errorCode, onDropped);
    } else if (oldest === lookupSeq) {
      failPendingContactByKey(this.ctx, onDropped);
    } else {
      // Carry the error byte so a CLI send can say why: the firmware answers a
      // CLI_DATA send NOT_FOUND when the repeater isn't in its contacts and
      // TABLE_FULL when it couldn't queue the packet.
      directMessages.failOldestDmSend(
        this.ctx,
        new ProtocolError(errorCode, `radio rejected send: ${repeaterAdmin.describeErrCode(errorCode)}`),
        onDropped,
      );
    }
  }

  /** True when a typed RESP_SENT waiter sent an older command than the admin
   *  and DM send heads, so the RESP_SENT in hand is its reply. */
  private typedOwnsSent(entry: PendingTyped): boolean {
    const other = oldestSeq(repeaterAdmin.adminSentHeadSeq(this.ctx), directMessages.dmSendHeadSeq(this.ctx));
    return other === undefined || entry.seq < other;
  }

  /** A tombstone dropped a RESP_OK, RESP_ERR (with its error byte) or
   *  RESP_SENT. If the tombstone's own reply was lost rather than late, the
   *  dropped reply was the next waiter's in write order, on any queue that
   *  takes this reply: mark that waiter `replyMaybeTaken` (see
   *  markNextReplyMaybeTaken). Every tombstone kind reports its drops here, so
   *  they all look across the same queues (#119):
   *  - RESP_OK: ack waiters, except the `errOnly` ones.
   *  - RESP_ERR: ack waiters, admin sends, DM sends, and lookups when the
   *    error is one a lookup can get (contactByKeyTakesErr).
   *  - RESP_SENT: admin sends, DM sends, and live typed RESP_SENT waiters
   *    (their ack slots, `takesSent`). */
  private noteReplyDropped(code: number, errorCode?: number): void {
    const acks = this.pendingAcks;
    const admin = this.rt.adminCorr.adminSentQueue;
    const dm = this.rt.dm.dmSendQueue;
    if (code === RESP.OK) {
      markNextReplyMaybeTaken(acks.filter((e) => !e.errOnly));
    } else if (code === RESP.ERR) {
      const lookups = contactByKeyTakesErr(errorCode) ? this.rt.contactsIter.pendingContactByKey : [];
      markNextReplyMaybeTaken(acks, admin, dm, lookups);
    } else if (code === RESP.SENT) {
      // A typed waiter's tombstone lets a RESP_SENT go on to the queues
      // (onPacket's step 0) rather than dropping it, so only a live one can
      // be the waiter the dropped reply belonged to.
      markNextReplyMaybeTaken(
        acks.filter((e) => e.takesSent && !e.tombstone),
        admin,
        dm,
      );
    }
  }

  private onTransportState = (state: TransportState): void => {
    // start() on an already-connected transport takes the connection at once
    // and leaves the connect branch to run here (see start()); a disconnect
    // first tears that connection down like any other.
    const deferred = this.connectDeferred;
    this.connectDeferred = false;
    const wasConnected = this.connected;
    this.connected = state === 'connected';
    if (this.connected && (!wasConnected || deferred)) {
      this.log.info('transport connected — running handshake');
      channels.clearPresence(this.ctx);
      void this.handshake();
      this.startLivenessPoll();
      this.syncSettingsPoll();
    } else if (!this.connected && wasConnected) {
      this.tearDownConnection('transport disconnected');
    }
    // Broadcast last, deliberately: the branches above do the internal
    // bookkeeping (presence, liveness poll, drain/correlation buffers, sync
    // progress, awaiter teardown). Emitting first would let a consumer handler
    // observe half-torn-down session state. Neither branch returns early, and
    // a transition that matches neither (e.g. idle → connecting, or an
    // error while already disconnected) still falls through to here, so every
    // state change reaches subscribers exactly once. Nothing here filters
    // repeats: a transport that reports the same state twice (SerialTransport
    // calls setState('error') on every port 'error' event) means it twice, and
    // ports/events.ts documents this channel as un-de-duplicated.
    this.events.emit('transportState', state);
  };

  /** Unwind everything the connect branch stood up: the liveness poll, the
   *  drain round, the RX correlation buffers, presence, sync progress and every
   *  in-flight awaiter. Called on a transport 'disconnected' edge and from
   *  stop() — clearing the queues here is what makes a late reply unmatchable,
   *  and stop() is immediately followed by closing the transport in every
   *  shipped example, so leaving them queued only means callers wait out a
   *  timeout for an answer that is not coming. NOT because a stopped session
   *  stops listening: stop() does not unhook transport.onData and ingest() has
   *  no `started` guard, so a stopped session on a still-open transport keeps
   *  parsing frames and emitting events. `reason` is the message in-flight
   *  awaiters reject with. */
  private tearDownConnection(reason: string): void {
    this.log.info(reason);
    this.connectionGen += 1;
    // GPS operations still queued fail without writing (their connection is
    // gone); the next connection's queue doesn't wait on this one's.
    resetGpsQueue(this.ctx);
    // The next connection may be to an upgraded (or different) radio.
    this.rt.link.firmwareVerCode = 0;
    this.rt.link.generation += 1;
    // A probe still in flight sees its slot gone and sets nothing.
    this.rt.link.companionCliProbe = null;
    this.rt.link.companionCliProbeWait = null;
    // Both capabilities learned by asking the radio go with it, in one
    // `deviceCapabilities`.
    const caps = this.state.getDeviceCapabilities();
    if (caps.gps !== undefined || caps.companionCli !== undefined) {
      const { gps: _gps, companionCli: _cli, ...rest } = caps;
      this.state.setDeviceCapabilities(rest);
      this.events.emit('deviceCapabilities', rest);
    }
    // The teardown below frees the probe's slots.
    this.gpsProbe = null;
    // No reply from the old link can come now.
    this.rt.replyOrder.orphanedReplies = 0;
    this.stopLivenessPoll();
    this.stopSettingsPoll();
    this.settingsPollAnchor = null;
    // Abandon any in-flight drain round; a reconnect's handshake starts fresh.
    resetDrain(this.ctx);
    // Likewise for the four RX-side correlation buffers. Anything we sent
    // before the link dropped will never be matched to a relay now, and
    // leaving the entries behind lets them claim the first 0x88 frame heard
    // after the reconnect.
    this.rt.pendingChannelSends.clear();
    this.rt.recentInboundChannelMsgs.clear();
    this.rt.meshObs.clear();
    this.rt.dmObs.clear();
    channels.clearPresence(this.ctx);
    this.updateSyncProgress({ ...DEFAULT_SYNC_PROGRESS });
    // Fail any typed-reply awaiters (ctx.request with `expect`) so feature GETs
    // reject promptly on disconnect instead of waiting out their timeout. This
    // runs before the ack teardown below: a typed request also holds an ack
    // waiter, and must reject with `reason`, not as a refusal.
    for (const queue of this.pendingTyped.values()) {
      for (const entry of queue) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
    }
    this.pendingTyped.clear();
    // Resolve any in-flight acks as failures rather than leaving callers hung.
    this.closeReason = reason;
    for (const p of this.pendingAcks.splice(0)) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, closed: true });
    }
    // Any DM still awaiting RESP_SENT will never get one — fail them so the
    // UI doesn't leave 'sending' spinners forever.
    directMessages.resetDmState(this.ctx, reason);
    // Fail in-flight admin awaiters + drop login sessions.
    repeaterAdmin.resetAdmin(this.ctx, reason);
    // Telemetry subscriptions are tracked per connection, like logins.
    resetTelemetrySubscriptions(this.ctx, reason);
    // Resolve in-flight getContactByKey lookups as misses. Left queued, their
    // pre-disconnect stamps would claim the first RESP_ERR after a reconnect.
    clearPendingContactByKey(this.ctx);
    // Fail any in-flight private-key export awaiter.
    deviceAdmin.resetDeviceAdmin(this.ctx, reason);
    // Fail any in-flight path-discovery awaiter.
    pathDiagnostics.resetPathDiagnostics(this.ctx, reason);
    // A sync abandoned mid-iteration must not leave snapshot emits latched:
    // flush the partial list, which is what the session actually holds. The
    // walk itself is gone too (firmware resets it on CMD_APP_START), so a
    // stray END_OF_CONTACTS after reconnect must not prune against it. Its
    // waiters (getContacts / handshake) resolve now instead of riding out
    // the watchdog, and a walk still queued fails like a write on a dead link.
    abandonContactsIter(this.ctx);
  }

  /** Snapshot of channel keys currently present on the radio. Empty when the
   *  transport is disconnected. */
  getDevicePresence(): string[] {
    return channels.getDevicePresence(this.ctx);
  }

  /** Snapshot of handshake progress. */
  getSyncProgress(): SyncProgress {
    return {
      phase: this.syncProgress.phase,
      channels: { ...this.syncProgress.channels },
      contacts: { ...this.syncProgress.contacts },
    };
  }

  /** Shallow-merge a patch into the current sync progress and broadcast. Each
   *  sub-object (channels, contacts) is replaced wholesale if present in the
   *  patch — callers pass the new `{done,total}` pair rather than mutating. */
  private updateSyncProgress(patch: Partial<SyncProgress>): void {
    this.syncProgress = { ...this.syncProgress, ...patch };
    this.events.emit('syncProgress', this.getSyncProgress());
  }

  private awaitAck(timeoutMs: number = SET_CHANNEL_TIMEOUT_MS): {
    promise: Promise<AckResult>;
    entry: PendingAck;
  } {
    let entry!: PendingAck;
    const promise = new Promise<AckResult>((resolve) => {
      const timer = setTimeout(() => {
        this.retireAck(entry);
        resolve({ ok: false, timedOut: true });
      }, timeoutMs);
      entry = { resolve, timer, seq: nextReplySeq(this) };
      this.pendingAcks.push(entry);
    });
    return { promise, entry };
  }

  /** Pop a still-pending ack entry (or its tombstone) off the FIFO. Used by
   *  setters that fail at write time so a never-arriving RESP_OK doesn't
   *  permanently shift the FIFO off-by-one. */
  private popPendingAck(entry: PendingAck): void {
    const i = this.pendingAcks.indexOf(entry);
    if (i !== -1) this.pendingAcks.splice(i, 1);
    clearTimeout(entry.timer);
  }

  /** Settle the oldest ack waiter that can take this answer: any waiter for a
   *  RESP_ERR (routeErr has already checked it is the oldest command), the
   *  oldest non-`errOnly` waiter for a RESP_OK. `onDropped` is passed to
   *  takeAck. */
  private resolveNextAck(ok: boolean, errorCode?: number, onDropped?: () => void): boolean {
    const canTake = (e: PendingAck) => !ok || !e.errOnly;
    const i = this.pendingAcks.findIndex(canTake);
    if (i === -1) return false;
    const { seq } = this.pendingAcks[i];
    this.takeAck(i, { ok, errorCode }, canTake, onDropped);
    // A RESP_ERR can't say which command it answers, so only a RESP_OK counts.
    if (ok) this.noteLaterAnswer(seq);
    return true;
  }

  /** A command stamped `seq` was answered. The radio answers in order, so if
   *  it was written after the handshake's GPS or companion CLI probe, that
   *  probe's reply is no longer coming: free the probe's slots now, in this frame's turn, so a
   *  RESP_ERR later in the same transport read reaches the command it
   *  answers, and end a given-up probe's hold on custom-vars reads. While an
   *  orphaned reply may still come, the answer may be that one instead, so
   *  a probe whose slots this frees may still get its reply: it is counted
   *  as orphaned. Only one still holding its ack slot is: one already
   *  answered or given up on (counted then) holds none, though the probe
   *  stays set until its promise settles. */
  private noteLaterAnswer(seq: number): void {
    // Whether this answer may be an orphaned reply rather than the command's.
    const doubtful = this.rt.replyOrder.orphanedReplies > 0;
    const holdsSlot = (probeSeq: number) => this.pendingAcks.some((e) => e.seq === probeSeq);
    const cli = this.rt.link.companionCliProbeWait;
    if (cli && seq > cli.seq) {
      this.rt.link.companionCliProbeWait = null;
      // Its RESP_ERR would find no slot to drop it (a late CLI reply is
      // dropped by its tag).
      if (doubtful && holdsSlot(cli.seq)) noteReplyOrphaned(this);
      cli.abort(new Error('companion CLI probe reply lost'));
    }
    const probe = this.gpsProbe;
    if (!probe || seq <= probe.seq) return;
    if (doubtful && holdsSlot(probe.seq)) noteReplyOrphaned(this);
    probe.abort(new Error('GET_CUSTOM_VARS reply lost'));
    if (probe.gaveUp) this.gpsProbe = null;
  }

  /** Remove the ack entry at `i` and settle it with `result`. A tombstone
   *  drops the answer instead and calls `onDropped`, where a RESP_OK or
   *  RESP_ERR is reported to noteReplyDropped. Without `onDropped` (a typed
   *  frame that also answers ack waiters), the next waiter that `canTake` it
   *  would have received it otherwise, so that waiter is marked
   *  `replyMaybeTaken`. */
  private takeAck(i: number, result: AckResult, canTake: (e: PendingAck) => boolean, onDropped?: () => void): void {
    const [entry] = this.pendingAcks.splice(i, 1);
    clearTimeout(entry.timer);
    if (entry.tombstone) {
      this.log.debug('late RESP_OK/RESP_ERR dropped: its command already timed out');
      if (onDropped) {
        onDropped();
        return;
      }
      const next = this.pendingAcks.slice(i).find((e) => canTake(e) && !e.replyMaybeTaken);
      if (next && !next.tombstone) next.replyMaybeTaken = true;
      return;
    }
    entry.resolve(result);
  }

  /** An ack waiter timed out. The firmware answers every command in order, so
   *  its answer is most likely late rather than lost: leave the entry in place
   *  as a tombstone that drops the next answer that would have settled it,
   *  so the late answer can't settle the waiter behind it. The tombstone
   *  expires after ACK_TOMBSTONE_MS in case the answer was lost. A waiter
   *  marked `replyMaybeTaken` is removed outright: its own answer may already
   *  have gone to a tombstone, and a second tombstone would take the next
   *  waiter's answer too. Either way, once the entry is gone its answer may
   *  still come with nothing to drop it, so it is counted as an orphaned
   *  reply (see ReplyOrderRuntime.orphanedReplies). */
  private retireAck(entry: PendingAck): void {
    const i = this.pendingAcks.indexOf(entry);
    if (i === -1) return;
    clearTimeout(entry.timer);
    if (entry.replyMaybeTaken) {
      this.pendingAcks.splice(i, 1);
      this.orphanAck(entry);
      return;
    }
    entry.tombstone = true;
    entry.resolve = () => {};
    entry.timer = setTimeout(() => {
      const j = this.pendingAcks.indexOf(entry);
      if (j === -1) return;
      this.pendingAcks.splice(j, 1);
      this.orphanAck(entry);
    }, ACK_TOMBSTONE_MS);
  }

  /** An ack entry left the FIFO without its answer, which may still come. */
  private orphanAck(entry: PendingAck): void {
    noteReplyOrphaned(this);
    // A RESP_SENT waiter's (path discovery's) RESP_SENT may be credited to a
    // send now: let the RESP_SENT queues' listeners look again.
    if (entry.answeredBy === RESP.SENT) notifySentQueues(this);
  }

  /** See FeatureContext.writeExpectingReply. */
  private async writeExpectingReply(
    frame: Buffer,
    replyCode: number,
    onErr?: (ack: AckResult) => void,
    onSlot?: (release: () => void) => void,
  ): Promise<void> {
    const { promise, entry } = this.awaitAck(REQUEST_TIMEOUT_MS);
    entry.errOnly = true;
    entry.answeredBy = replyCode;
    onSlot?.(() => this.popPendingAck(entry));
    void promise.then((ack) => {
      if (!ack.ok && !ack.timedOut) onErr?.(ack);
    });
    try {
      await this.writeFrame(frame);
    } catch (err) {
      this.popPendingAck(entry);
      throw err;
    }
  }

  /** See FeatureContext.writeAckSink. */
  private async writeAckSink(frame: Buffer, onAck?: (ack: AckResult) => void): Promise<void> {
    const { promise, entry } = this.awaitAck(REQUEST_TIMEOUT_MS);
    void promise.then((ack) => onAck?.(ack));
    try {
      await this.writeFrame(frame);
    } catch (err) {
      this.popPendingAck(entry);
      throw err;
    }
  }

  private startLivenessPoll(): void {
    this.stopLivenessPoll();
    this.livenessTimer = setInterval(() => {
      if (!this.connected) return;
      this.writeFrame(encodeDeviceQuery()).catch((err) => {
        this.log.debug(`liveness DEVICE_QUERY failed: ${(err as Error).message}`);
      });
      // Refresh battery/storage on the same cadence so the identity card's
      // battery readout stays current without a manual device refresh.
      this.writeFrame(encodeGetBattAndStorage()).catch((err) => {
        this.log.debug(`liveness GET_BATT_AND_STORAGE failed: ${(err as Error).message}`);
      });
    }, LIVENESS_POLL_MS);
  }

  /** (Re)arm the shared settings poll from the current subscribers: no timer
   *  without subscribers or a connection, otherwise the shortest interval.
   *  The timer keeps its phase: adding or removing a subscriber leaves it
   *  alone unless the shortest interval changes, and then (or when a first
   *  subscriber arrives) the next tick is due one new period after the last
   *  tick on this connection, at once if that has passed. */
  private syncSettingsPoll(): void {
    if (!this.connected || this.settingsWatchers.size === 0) {
      this.stopSettingsPoll();
      return;
    }
    const ms = Math.min(...Array.from(this.settingsWatchers, (w) => w.intervalMs));
    if (this.settingsTimer && ms === this.settingsPollMs) return;
    this.stopSettingsPoll();
    this.settingsPollMs = ms;
    // Monotonic clock: a wall-clock correction must not move the next tick.
    this.settingsPollAnchor ??= performance.now();
    this.armSettingsTick(Math.max(0, this.settingsPollAnchor + ms - performance.now()));
  }

  private armSettingsTick(delayMs: number): void {
    this.settingsTimer = setTimeout(() => {
      this.settingsPollAnchor = performance.now();
      this.armSettingsTick(this.settingsPollMs);
      void this.pollRadioSettings();
    }, delayMs);
  }

  private stopSettingsPoll(): void {
    if (this.settingsTimer) {
      clearTimeout(this.settingsTimer);
      this.settingsTimer = null;
    }
  }

  private async pollRadioSettings(): Promise<void> {
    // Stay out of the way of the handshake and other device-sync operations.
    if (!this.isCommandable() || this.syncOps > 0 || this.settingsPollQueued) return;
    const gen = this.connectionGen;
    // A GPS operation: it runs after any GPS write in flight, so its read
    // can't be folded ahead of (or behind) a write the radio applied around
    // it. One tick at a time waits in the queue.
    this.settingsPollQueued = true;
    try {
      await queueGpsOp(this.ctx, () => this.pollRadioSettingsNow(gen));
    } finally {
      this.settingsPollQueued = false;
    }
  }

  private async pollRadioSettingsNow(gen: number): Promise<void> {
    // Re-checked after the wait: the link may have gone, a sync started, or
    // the last subscriber stopped watching.
    if (gen !== this.connectionGen || !this.isCommandable() || this.syncOps > 0 || this.settingsWatchers.size === 0) {
      return;
    }
    if (this.gpsProbe?.gaveUp) {
      // The handshake's GPS probe was given up on and its reply may still
      // come. A custom-vars read now could take that reply, leaving the hold
      // on requestCustomVars() in place. Ask for something with its own reply
      // code instead: its answer shows the probe's reply isn't coming
      // (noteLaterAnswer), and the next tick reads the settings.
      try {
        await this.writeExpectingReply(encodeGetBattAndStorage(), RESP.BATT_AND_STORAGE);
      } catch (err) {
        this.log.debug(`settings poll failed: ${(err as Error).message}`);
      }
      return;
    }
    try {
      const frame = await this.requestOrError(encodeGetCustomVar(), RESP.CUSTOM_VARS);
      // A reply from a link torn down while this awaited (or by a listener
      // below) must not restore state the teardown cleared
      // (DeviceCapabilities.gps).
      applyCustomVars(this.ctx, frame, {
        gpsOnlyOnChange: true,
        live: this.liveGuard(gen),
      });
    } catch (err) {
      this.log.debug(`settings poll failed: ${(err as Error).message}`);
    }
  }

  /** Periodically re-read radio settings that can change on the device itself
   *  (e.g. the GPS button on the radio's screen); the firmware never pushes
   *  these. Off unless subscribed, so a client that never calls this sees no
   *  extra traffic. Each tick sends CMD_GET_CUSTOM_VARS; `customVars` is
   *  emitted on every reply, `gpsConfig` only when the value changed. Ticks are
   *  skipped while the handshake or another device-sync is in flight. One timer
   *  is shared by all subscribers (shortest interval wins) and keeps its
   *  phase as subscribers come and go: a new subscriber's first tick is due
   *  one interval after the last tick, not one interval after it subscribed.
   *  It stops on disconnect and resumes on reconnect while subscribers remain.
   *
   *  @param opts.intervalMs Poll period, default 60 s, floor 10 s.
   *  @returns A stop function; calling it more than once is a no-op. */
  watchRadioSettings(opts: { intervalMs?: number } = {}): () => void {
    const watcher = { intervalMs: Math.max(MIN_SETTINGS_POLL_MS, opts.intervalMs ?? LIVENESS_POLL_MS) };
    this.settingsWatchers.add(watcher);
    this.syncSettingsPoll();
    return () => {
      if (!this.settingsWatchers.delete(watcher)) return;
      this.syncSettingsPoll();
    };
  }

  private stopLivenessPoll(): void {
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
  }

  /** Run `fn` once the previous sync operation settles, so concurrent
   *  handshake/getContacts/getChannels/getSelfInfo calls don't interleave. Errors propagate to the caller but never poison the
   *  lock for the next operation. */
  private withSyncLock<T>(fn: () => Promise<T>): Promise<T> {
    // Refused up front on a stopped session (including from a listener on
    // stop()'s teardown events): queued behind the lock, it could otherwise
    // reach writeFrame() only after a later start() and write on that session.
    if (!this.started) return Promise.reject(new Error(SESSION_NOT_STARTED));
    // Likewise an operation queued before a stop() that is followed by a
    // start() before the lock frees: it belongs to the stopped session.
    const startGen = this.startGen;
    const guarded = (): Promise<T> =>
      this.started && startGen === this.startGen ? fn() : Promise.reject(new Error(SESSION_NOT_STARTED));
    this.syncOps++;
    const run = this.syncLock.then(guarded, guarded);
    this.syncLock = run.then(
      () => undefined,
      () => undefined,
    );
    void this.syncLock.then(() => {
      this.syncOps--;
    });
    return run;
  }

  private async handshake(): Promise<void> {
    // Hold the sync lock for the duration of the handshake so user-facing
    // getters (getSelfInfo / getContacts / getChannels) queue behind us instead
    // of interleaving with it. We do the lock-chain setup here
    // synchronously (before the first `await handshakeInner()`) so the very
    // first handshake write (DEVICE_QUERY) still fires in the same synchronous
    // turn as the `void this.handshake()` call — preserving existing test
    // expectations that clear transport.sent immediately after setState.
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    this.syncLock = this.syncLock.then(
      () => lockHeld,
      () => lockHeld,
    );
    this.syncOps++;
    try {
      await this.handshakeInner();
    } finally {
      this.syncOps--;
      releaseLock();
    }
  }

  private async handshakeInner(): Promise<void> {
    // Every step below awaits, and the link can drop (or drop and come back)
    // during any of them. Past that point this handshake belongs to a dead
    // link: the teardown has already reset progress, so it stops quietly.
    const gen = this.connectionGen;
    const live = (): void => {
      if (gen !== this.connectionGen) throw new HandshakeAbandoned();
    };
    this.updateSyncProgress({
      phase: 'syncing',
      channels: { done: 0, total: CHANNEL_SLOT_COUNT },
      contacts: { done: 0, total: 0 },
    });
    try {
      // DEVICE_QUERY first: it carries our protocol version (4), which the
      // firmware reads into app_target_ver. Without this we'd get V1 message
      // frames (no SNR). APP_START's "version" byte is reserved on the device
      // side, so APP_START alone is not enough to negotiate V3.
      await this.writeFrame(encodeDeviceQuery());
      await sleep(WRITE_GAP_MS);
      live();
      await this.writeFrame(encodeAppStart(this.appName, this.appVersion));
      await sleep(WRITE_GAP_MS);
      live();
      // Read the per-type auto-add flags before any advert can arrive: they
      // decide whether an advert for a contact not on the radio was stored
      // (and so whether to walk the contact table for it). Until the reply
      // lands the session holds library defaults, not the radio's value.
      // Firmware before v1.12.0 has no such command and answers RESP_ERR,
      // which requestAutoAddConfig logs and the handshake goes on.
      await requestAutoAddConfig(this.ctx);
      await sleep(WRITE_GAP_MS);
      live();
      // Read the sensor settings once per connect: whether `gps` is listed
      // sets DeviceCapabilities.gps, and its value syncs GpsConfig.enabled.
      // A typed request, so it owns the first RESP_CUSTOM_VARS (or RESP_ERR)
      // after it in write order, ahead of any requestCustomVars() written
      // later. Not awaited past its write: the reply is applied in the turn it
      // lands (onReply), and the radio answers in order, so it lands before the
      // RESP_CONTACTS_START awaited below and so before phase 'done'. Firmware
      // without the command answers RESP_ERR, which leaves `gps` undefined. A
      // failed write or a lost reply only leaves `gps` undefined too: the
      // handshake goes on either way.
      //
      // The probe has no tombstone: it holds its slots until it is answered,
      // a later GET_CONTACTS is (see onPacket), the link goes, or
      // GPS_PROBE_GIVE_UP_MS passes. So `settled` marks the moment no reply
      // can be mistaken for the probe's, which requestCustomVars() waits for.
      const probe = new AbortController();
      // The stamp requestTypedOrAck is about to give the probe.
      const seq = this.rt.replyOrder.next;
      const giveUp = setTimeout(() => {
        gpsProbe.gaveUp = true;
        probe.abort(new ProtocolTimeoutError(RESP.CUSTOM_VARS));
        // Its reply (RESP_CUSTOM_VARS, or RESP_ERR) may still come, and a
        // RESP_ERR would find no slot to drop it.
        noteReplyOrphaned(this);
      }, GPS_PROBE_GIVE_UP_MS);
      let probeWritten!: () => void;
      const probeWrite = new Promise<void>((resolve) => {
        probeWritten = resolve;
      });
      const probeSettled: Promise<boolean> = this.requestTypedOrAck(
        encodeGetCustomVar(),
        RESP.CUSTOM_VARS,
        // Longer than giveUp, which aborts first.
        2 * GPS_PROBE_GIVE_UP_MS,
        undefined,
        (f) => applyCustomVars(this.ctx, f, { live: this.liveGuard(gen) }),
        probeWritten,
        probe.signal,
      )
        .then(
          (reply) => {
            if ('ack' in reply && !reply.ack.closed) {
              this.log.debug(`handshake GET_CUSTOM_VARS refused: ${repeaterAdmin.describeErrCode(reply.ack.errorCode)}`);
            }
          },
          (err: unknown) => {
            this.log.debug(`handshake GET_CUSTOM_VARS: ${(err as Error).message}`);
          },
        )
        .then((): boolean => {
          clearTimeout(giveUp);
          if (this.gpsProbe === gpsProbe && !gpsProbe.gaveUp) this.gpsProbe = null;
          return !gpsProbe.gaveUp;
        });
      const gpsProbe: NonNullable<typeof this.gpsProbe> = {
        seq,
        abort: (reason: Error) => probe.abort(reason),
        settled: probeSettled,
        gaveUp: false,
      };
      this.gpsProbe = gpsProbe;
      await probeWrite;
      await sleep(WRITE_GAP_MS);
      live();
      // Tell companion CLI 1.18 from 1.19 (both ver code 14): `get ble.name`
      // sets DeviceCapabilities.companionCli. Only on ver code 14+, which the
      // RESP_DEVICE_INFO answered ahead of the auto-add read above has set. Not
      // awaited: the reply (RESP_CLI_REPLY, matched on its tag) lands before
      // RESP_CONTACTS_START, as the radio answers in order, so before phase
      // 'done'. It never rejects; a failed probe leaves the capability
      // undefined, and setCompanionTzOffset asks again when it needs to know.
      // Like the GPS probe, it gives up its reply slots once a later
      // command's answer shows its reply was lost (noteLaterAnswer), so it
      // can't hold the oldest RESP_ERR slot for its whole timeout.
      if (this.rt.link.firmwareVerCode >= companionCli.LOCAL_CLI_MIN_VER) {
        void companionCli.probeCompanionCli(this.ctx);
        await sleep(WRITE_GAP_MS);
        live();
      }
      // Kick the contact iterator FIRST so RESP_CONTACTS_START gives us the
      // contact total before we start incrementing channel progress, and so
      // RESP_CONTACT × N can stream in via onPacket while the channel loop
      // runs below. The walk's handle tracks this walk alone, so no other
      // walk's START or END can stand in for it.
      const contacts = await requestContacts(this.ctx, (ack) => {
        this.log.warn(`handshake GET_CONTACTS refused: ${repeaterAdmin.describeErrCode(ack.errorCode)}`);
      });
      // A probe still waiting when GET_CONTACTS is answered lost its reply;
      // onPacket frees its slots as RESP_CONTACTS_START is dispatched.
      await waitAtMost(contacts.started, CONTACTS_START_WAIT_MS);
      await sleep(WRITE_GAP_MS);
      live();
      // Enumerate channels. Empty slots return RESP_ERR or an all-zero key
      // RESP_CHANNEL_INFO; both are filtered by decodeChannelInfo / channelsFeature.
      for (let i = 0; i < CHANNEL_SLOT_COUNT; i += 1) {
        // Not awaited: the loop keeps its write pacing. getChannel holds a
        // stamped reply slot, so the RESP_ERR NOT_FOUND a slot past the
        // firmware's MAX_GROUP_CHANNELS answers with is consumed here.
        channels.getChannel(this.ctx, i).catch((err) => {
          this.log.debug(`handshake GET_CHANNEL ${i}: ${(err as Error).message}`);
        });
        await sleep(WRITE_GAP_MS);
        live();
        this.updateSyncProgress({
          channels: { done: i + 1, total: CHANNEL_SLOT_COUNT },
        });
      }
      // Wait for the contact stream to finish (or its watchdog to fire)
      // before flipping phase, so the UI doesn't show 'done' while contacts
      // are still ticking in. Every way a walk can stall ends it on a timer.
      await contacts.done;
      live();
      this.updateSyncProgress({
        phase: 'done',
        channels: { done: CHANNEL_SLOT_COUNT, total: CHANNEL_SLOT_COUNT },
      });
      // Pull battery/storage once up front so the identity card has a reading
      // immediately on connect; the liveness poll keeps it fresh thereafter.
      await this.writeFrame(encodeGetBattAndStorage());
      await sleep(WRITE_GAP_MS);
      live();
      // Set the radio's RTC from the host clock if it is behind (boards
      // without an RTC battery boot with a stale clock, so their adverts are
      // signed with old timestamps peers discard as replays). Awaited inside
      // the sync lock so the getters queued behind the handshake wait for it.
      // User writes don't take that lock; the stamped ack FIFO keeps their
      // RESP_OK/ERR apart from this step's in write order.
      if (this.syncTimeOnConnect) await this.syncClockOnConnect();
      live();
      // Drain any messages queued during the disconnect window. Self-advert
      // is user-initiated only — matching the official mobile clients, which
      // never auto-advertise.
      void scheduleDrain(this.ctx);
    } catch (err) {
      if (gen !== this.connectionGen) {
        this.log.debug('handshake abandoned: the connection it ran on is gone');
        return;
      }
      this.log.warn(`handshake failed: ${(err as Error).message}`);
      this.updateSyncProgress({ ...DEFAULT_SYNC_PROGRESS });
    }
  }

  /** Handshake step: sync the radio clock when it is behind the host. Never
   *  throws — a refusal or missing reply is logged and the handshake goes on.
   *  Both commands wait the default REQUEST_TIMEOUT_MS, so a slow answer is
   *  rarely late enough to need the ack FIFO's tombstones (see retireAck).
   *  The radio answers both at once, so this only costs time when it answers
   *  neither (10 s worst case). */
  private async syncClockOnConnect(): Promise<void> {
    const r = await syncDeviceTimeIfBehind(this.ctx, { isCommandable: () => this.isCommandable() });
    if (r.action === 'set') {
      const behind = r.deviceTime === null ? 'unknown' : `${r.hostTime - r.deviceTime}s`;
      this.log.info(`radio clock set to host time (was behind by ${behind})`);
    } else if (r.action === 'rejected') {
      this.log.debug(`radio clock sync not applied: ${r.error.message}`);
    } else if (r.action === 'aborted') {
      this.log.debug(`radio clock sync abandoned: ${r.error?.message ?? 'session not commandable'}`);
    } else if (r.reason === 'implausible-host-clock') {
      const device = r.deviceTime === null ? 'unknown' : String(r.deviceTime);
      this.log.warn(`radio clock not synced: host clock ${r.hostTime} looks wrong (radio reads ${device})`);
    }
  }

  /** Bridge the contacts feature's iterator signals into the handshake's
   *  progress bar + start/done waiters. The feature owns the iterator state;
   *  the session owns the composite SyncProgress and the handshake coordination.
   *  This runs synchronously from the feature's frame handler, so the timing
   *  matches the old inline `updateSyncProgress` / `resolveWaiter` calls. */
  private contactsSync(s: ContactsSyncSignal): void {
    if (s.phase === 'start') {
      if (s.total !== null) this.updateSyncProgress({ contacts: { done: 0, total: s.total } });
    } else if (s.phase === 'progress') {
      this.updateSyncProgress({ contacts: { done: s.done, total: s.total } });
    } else {
      this.updateSyncProgress({ contacts: { done: s.done, total: s.done } });
    }
  }

  // =========================================================================
  // User-facing command surface
  // =========================================================================

  // ---- Channel-relay attribution ----------------------------------------

  /** Track an outgoing channel send so heard repeater relays (0x88) are
   *  attributed back to it (emits 'messagePathHeard'). Call after sendChannelText
   *  returns, passing your message id along with the `channelHash` and
   *  `timestampUnix` it handed back.
   *
   *  Passing `timestampUnix` is strongly recommended: the firmware encrypts it
   *  into the packet, so it identifies the exact send a relay belongs to.
   *  Without it, attribution falls back to a heuristic that cannot reliably
   *  tell two sends on the same channel apart. */
  registerChannelSend(params: { messageId: string; channelHash: number; sentAt?: number; timestampUnix?: number }): void {
    this.rt.pendingChannelSends.register({
      messageId: params.messageId,
      channelHash: params.channelHash,
      sentAt: params.sentAt ?? Date.now(),
      timestampUnix: params.timestampUnix,
    });
  }

  // ---- Messaging ---------------------------------------------------------

  /** Returns ok once the radio answers RESP_OK (packet queued for TX). A
   *  RESP_ERR (`errorCode`), no answer (`timedOut`), a write failure, or text
   *  longer than the firmware's per-packet limit resolves `ok: false`. When
   *  ok, `channelHash` is the byte the firmware tags GRP_TXT packets with on
   *  this channel and `timestampUnix` is the timestamp encrypted into the
   *  outgoing packet.
   *  Pass both to `registerChannelSend` so subsequent PUSH_CODE_LOG_RX_DATA
   *  observations can be attributed back to this message (repeater relays we
   *  hear over the air). */
  async sendChannelText(channelKey: string, text: string): Promise<channelMessages.SendChannelTextResult> {
    return channelMessages.sendChannelText(this.ctx, channelKey, text);
  }

  /** Send a DM to a contact. Returns ok on transport-level write success; the
   *  message state machine continues asynchronously: RESP_SENT flips 'sending'
   *  → 'sent', PUSH_SEND_CONFIRMED flips 'sent' → 'ack'. Text over
   *  `Features.MAX_DM_TEXT_BYTES` UTF-8 bytes (2 fewer when `opts.attempt` > 3),
   *  or with a control character other than tab, LF or CR (firmware ≥ v1.19
   *  recipients drop it), is refused before writing. */
  async sendDmText(
    contactKey: string,
    text: string,
    messageId: string,
    opts: { attempt?: number } = {},
  ): Promise<{ ok: boolean; error?: string }> {
    // Refused before the send takes a FIFO slot: from a `messageState`
    // listener during stop() it would otherwise be drained, failed and resent.
    if (!this.started) return { ok: false, error: SESSION_NOT_STARTED };
    return directMessages.sendDmText(this.ctx, contactKey, text, messageId, opts);
  }

  /** Send a DM with retry + flood fallback, mirroring the official client's
   *  behavior. Text sendDmText would refuse is refused up front. A `stop()`
   *  ends the retries at once: the call resolves `ok: false` with error
   *  `session stopped`, the message goes 'failed' if nothing failed it
   *  already, and no further attempt is written, even after a later
   *  `start()`. */
  async sendDmTextWithRetry(contactKey: string, text: string, messageId: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.started) return { ok: false, error: SESSION_NOT_STARTED };
    return directMessages.sendDmTextWithRetry(this.ctx, contactKey, text, messageId, { signal: this.runAbort.signal });
  }

  // ---- Path management ---------------------------------------------------

  /** Write a contact's out_path back to the radio so the firmware uses it for
   *  future source-routed sends. CMD_ADD_UPDATE_CONTACT *replaces* the record,
   *  so every other field — type, flags (favourite + telemetry permissions),
   *  name, last advert, position — is carried through from the radio's last
   *  report. Awaits the radio's RESP_OK and rejects with ProtocolError when it
   *  refuses; on success updates local state with the new path + `pathManual`.
   *  An empty `outPathHex` sets a zero-hop direct path; use resetContactPath
   *  for flood. */
  async setContactPath(
    contactKey: string,
    outPathHex: string,
    opts: { manual: boolean; preferDirect?: boolean } = { manual: true },
  ): Promise<void> {
    return this.withContactRecordLock(contactKey, () => this.setContactPathLocked(contactKey, outPathHex, opts));
  }

  private async setContactPathLocked(
    contactKey: string,
    outPathHex: string,
    opts: { manual: boolean; preferDirect?: boolean },
  ): Promise<void> {
    const state = this.state;
    const contact = state.getContact(contactKey);
    if (!contact) throw new Error(`unknown contact ${contactKey}`);
    if (!contact.publicKeyHex || contact.publicKeyHex.length < 64) {
      throw new Error(`contact ${contactKey} has no full 32B public key`);
    }
    const hashSize = state.getRadioSettings().pathHashMode;
    if (outPathHex.length % 2 !== 0) {
      throw new Error(`outPathHex must be even-length, got ${outPathHex.length}`);
    }
    const pathBytes = outPathHex.length / 2;
    if (pathBytes % hashSize !== 0) {
      throw new Error(`outPathHex length ${pathBytes}B must be a multiple of pathHashMode ${hashSize}B`);
    }
    const outPathHashSize = outPathHex ? hashSize : undefined;
    const row = this.state.discovered.get(contact.publicKeyHex);
    const ack = row
      ? await this.writeContactRecord(row, { outPathHex, outPathHashSize })
      : await this.writeAckedFrame(
          encodeAddUpdateContact({
            publicKeyHex: contact.publicKeyHex,
            advType: contactKindToAdvType(contact.kind),
            flags: contactRecordFlags(this.ctx, contact),
            outPathHex,
            outPathHashSize,
            name: contact.name,
          }),
        );
    if (!ack.ok) throw this.ackError(ack, 'set contact path');
    this.state.discovered.setOutPath(contact.publicKeyHex, packOutPathLen(pathBytes, hashSize), outPathHex);
    upsertContact(this.ctx, {
      ...contact,
      outPathHex: outPathHex || undefined,
      outPathHashSize: outPathHex ? hashSize : contact.outPathHashSize,
      preferDirect: opts.preferDirect ?? contact.preferDirect,
      pathManual: opts.manual,
      pathLearnedAt: opts.manual ? contact.pathLearnedAt : Date.now(),
      // An empty path is a zero-hop direct route, not flood.
      hops: pathBytes / hashSize,
    });
  }

  /** Drop a contact's path back to flood (CMD_RESET_PATH). Awaits the radio's
   *  RESP_OK and rejects (ProtocolError, or ProtocolTimeoutError) without
   *  touching local state when it doesn't confirm. */
  async resetContactPath(contactKey: string): Promise<void> {
    const state = this.state;
    const contact = state.getContact(contactKey);
    if (!contact) throw new Error(`unknown contact ${contactKey}`);
    if (!contact.publicKeyHex || contact.publicKeyHex.length < 64) {
      throw new Error(`contact ${contactKey} has no full 32B public key`);
    }
    const ack = await this.writeAckedFrame(encodeResetPath(contact.publicKeyHex));
    if (!ack.ok) throw this.ackError(ack, 'reset contact path');
    this.state.discovered.setOutPath(contact.publicKeyHex, 0xff, '');
    upsertContact(this.ctx, {
      ...contact,
      outPathHex: undefined,
      pathManual: true,
      hops: undefined,
    });
  }

  // ---- Contacts ----------------------------------------------------------

  /** Commit a discovered contact to the radio's store (CMD_ADD_UPDATE_CONTACT).
   *  Awaits the radio's RESP_OK/ERR before marking the contact on-radio. */
  async addContactToRadio(publicKeyHex: string): Promise<void> {
    return this.withContactRecordLock(publicKeyHex, () => this.addContactToRadioLocked(publicKeyHex));
  }

  private async addContactToRadioLocked(publicKeyHex: string): Promise<void> {
    const row = this.state.discovered.get(publicKeyHex);
    if (!row) {
      this.log.warn(`unknown discovered contact ${publicKeyHex.slice(0, 12)}`);
      throw new UnknownContactError(publicKeyHex);
    }
    // Await the radio's reply before claiming the contact is on-radio. RESP_ERR
    // with ERR_CODE_TABLE_FULL means the store is full — surface it and leave
    // on_radio untouched rather than lying to the UI.
    const result = await this.writeContactRecord(row);
    if (!result.ok) {
      if (result.errorCode === ERR_CODE.TABLE_FULL) {
        this.log.warn(`add contact rejected: contact table full ${publicKeyHex.slice(0, 12)}`);
        throw new ContactTableFullError();
      }
      throw new Error('radio did not confirm add-contact');
    }
    this.state.discovered.setOnRadio(publicKeyHex, true);
    upsertOnRadioContact(this.ctx, {
      publicKeyHex,
      type: row.type,
      flags: row.flags,
      outPathLen: row.out_path_len,
      outPathHex: row.out_path_hex,
      name: row.name,
      lastAdvertUnix: row.last_advert_unix,
      gpsLat: row.gps_lat,
      gpsLon: row.gps_lon,
      lastmod: row.lastmod,
    });
    emitDiscovered(this.ctx);
    scheduleContactsResync(this.ctx);
  }

  /** Delete a contact from the radio's store (CMD_REMOVE_CONTACT). Keeps it in
   *  the discovered pool, flagged off-radio. */
  async removeContactFromRadio(publicKeyHex: string): Promise<void> {
    const ack = await this.writeAckedFrame(encodeRemoveContact(publicKeyHex));
    // NOT_FOUND: the radio doesn't hold it, which is the state we wanted.
    if (!ack.ok && ack.errorCode !== ERR_CODE.NOT_FOUND) throw this.ackError(ack, 'remove contact');
    this.state.discovered.setOnRadio(publicKeyHex, false);
    removeContact(this.ctx, `c:${publicKeyHex}`);
    emitDiscovered(this.ctx);
  }

  /** Toggle the favourite flag (contact flags bit 0). For on-radio contacts,
   *  round-trips CMD_ADD_UPDATE_CONTACT so the firmware persists the flag
   *  (protects from overwrite-oldest), awaiting the radio's RESP_OK; rejects
   *  with ProtocolError when it refuses. Discovered-only contacts update
   *  locally. */
  async setContactFavourite(publicKeyHex: string, favourite: boolean): Promise<void> {
    return this.withContactRecordLock(publicKeyHex, () => this.setContactFavouriteLocked(publicKeyHex, favourite));
  }

  private async setContactFavouriteLocked(publicKeyHex: string, favourite: boolean): Promise<void> {
    const row = this.state.discovered.get(publicKeyHex);
    if (!row) {
      this.log.warn(`unknown discovered contact ${publicKeyHex.slice(0, 12)}`);
      throw new UnknownContactError(publicKeyHex);
    }
    if (row.on_radio !== 0) {
      const flags = favourite ? row.flags | 0x01 : row.flags & ~0x01;
      const ack = await this.writeContactRecord(row, { flags });
      if (!ack.ok) throw this.ackError(ack, 'set favourite');
    }
    this.state.discovered.setFavourite(publicKeyHex, favourite);
    const state = this.state;
    const existing = state.getContact(`c:${publicKeyHex}`);
    if (existing) {
      upsertContact(this.ctx, { ...existing, favourite });
    }
    emitDiscovered(this.ctx);
  }

  /** Set which telemetry a contact may read from this radio (contact flags
   *  bits 1-3: base, location, environment). The radio consults these only for
   *  a group whose telemetry mode is 1 (allow per contact; see
   *  TelemetryPolicy). `contactKey` is `c:<publicKeyHex>` or the bare key.
   *
   *  For an on-radio contact, rewrites the record with CMD_ADD_UPDATE_CONTACT,
   *  carrying the favourite bit and every other field through unchanged, and
   *  resolves true on RESP_OK, false on RESP_ERR / timeout / no radio. A
   *  discovered-only contact updates locally (resolves true); the permissions
   *  go to the radio when it is added. Throws UnknownContactError for a key not
   *  in the discovered pool. On success, emits `contactUpserted` + `contacts`
   *  (on-radio contacts) and `discovered`. */
  async setContactTelemetryPerms(contactKey: string, perms: TelemetryPerms): Promise<boolean> {
    const next: TelemetryPerms = { base: perms.base, loc: perms.loc, env: perms.env };
    return this.writeContactFlags(
      'setContactTelemetryPerms',
      contactKey,
      (flags) => flagsWithTelemetryPerms(flags, next),
      (contact) => ({ ...contact, telemetryPerms: next }),
    );
  }

  /** Grant or revoke a contact's permission to run this radio's CLI over the
   *  air (contact flags bit 4, companion firmware 1.18+). With it set, the radio
   *  runs a CLI command from that contact itself and replies with the output;
   *  without it the command reaches the app as a message instead. This hands the
   *  contact admin control of the radio, so grant it deliberately.
   *  `contactKey` is `c:<publicKeyHex>` or the bare key.
   *
   *  Writes and resolves like {@link setContactTelemetryPerms}: the other flag
   *  bits (favourite, telemetry permissions) are kept; an on-radio contact is
   *  rewritten with CMD_ADD_UPDATE_CONTACT and resolves true on RESP_OK, false
   *  on RESP_ERR / timeout / no radio; a discovered-only contact updates locally
   *  and the bit goes to the radio when it is added. Throws UnknownContactError
   *  for a key not in the discovered pool. */
  async setContactRemoteCli(contactKey: string, allowed: boolean): Promise<boolean> {
    return this.writeContactFlags(
      'setContactRemoteCli',
      contactKey,
      (flags) => flagsWithRemoteCli(flags, allowed),
      (contact) => ({ ...contact, remoteCliAllowed: allowed }),
    );
  }

  /** Shared body of the contact-flag setters: rewrite the flags byte with
   *  `patchFlags` (on the radio for an on-radio contact, locally otherwise),
   *  then mirror it into the discovered row and, via `patchContact`, the
   *  contact list. */
  private writeContactFlags(
    op: string,
    contactKey: string,
    patchFlags: (flags: number) => number,
    patchContact: (contact: Contact) => Contact,
  ): Promise<boolean> {
    return this.withContactRecordLock(
      contactKey,
      () => this.writeContactFlagsLocked(op, contactKey, patchFlags, patchContact),
      async (reason) => {
        this.log.warn(`${op} not sent: ${reason}`);
        return false;
      },
    );
  }

  private async writeContactFlagsLocked(
    op: string,
    contactKey: string,
    patchFlags: (flags: number) => number,
    patchContact: (contact: Contact) => Contact,
  ): Promise<boolean> {
    const publicKeyHex = (contactKey.startsWith('c:') ? contactKey.slice(2) : contactKey).toLowerCase();
    const row = this.state.discovered.get(publicKeyHex);
    if (!row) {
      this.log.warn(`unknown discovered contact ${publicKeyHex.slice(0, 12)}`);
      throw new UnknownContactError(publicKeyHex);
    }
    const flags = patchFlags(row.flags);
    if (row.on_radio !== 0) {
      if (!this.isCommandable()) return false;
      let ack: AckResult;
      try {
        ack = await this.writeContactRecord(row, { flags });
      } catch (err) {
        this.log.warn(`${op} write failed: ${(err as Error).message}`);
        return false;
      }
      if (!ack.ok) {
        this.log.warn(
          `${op} not confirmed for ${publicKeyHex.slice(0, 12)}: ${repeaterAdmin.describeErrCode(ack.errorCode)}`,
        );
        return false;
      }
    }
    this.state.discovered.setFlags(publicKeyHex, flags);
    const existing = this.state.getContact(`c:${publicKeyHex}`);
    if (existing) upsertContact(this.ctx, patchContact(existing));
    emitDiscovered(this.ctx);
    return true;
  }

  /** Run `fn` after every earlier full-record rewrite of the same contact has
   *  settled. CMD_ADD_UPDATE_CONTACT replaces the whole record, built from the
   *  discovered row as it was when the write started, and local state catches
   *  up only on the radio's OK. Two overlapping rewrites would each carry the
   *  other's old bits, so a revoked permission (remote CLI, say) could come
   *  back on the radio. `contactKey` is `c:<publicKeyHex>` or the bare key.
   *
   *  A call queued on one connection does not run on another: if the link was
   *  torn down (a disconnect, or stop()) while it waited, it runs `stale`
   *  instead of `fn` (default: reject with `reason`), so it can't land on a
   *  reconnected or restarted session after the writes queued ahead of it
   *  failed. Like requestCustomVars, which refuses to send across a
   *  connection change for the same reason. */
  private async withContactRecordLock<T>(
    contactKey: string,
    fn: () => Promise<T>,
    stale: (reason: string) => Promise<T> = (reason) => Promise.reject(new Error(reason)),
  ): Promise<T> {
    const key = (contactKey.startsWith('c:') ? contactKey.slice(2) : contactKey).toLowerCase();
    const startGen = this.startGen;
    const connectionGen = this.connectionGen;
    const prev = this.contactRecordLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => mine);
    this.contactRecordLocks.set(key, tail);
    await prev;
    try {
      if (startGen !== this.startGen) return await stale(SESSION_NOT_STARTED);
      if (connectionGen !== this.connectionGen) return await stale('the connection closed before the request was sent');
      return await fn();
    } finally {
      release();
      if (this.contactRecordLocks.get(key) === tail) this.contactRecordLocks.delete(key);
    }
  }

  /** Rewrite a contact's whole on-radio record (CMD_ADD_UPDATE_CONTACT) and
   *  await the radio's RESP_OK / RESP_ERR. See encodeContactRecordRewrite. */
  private writeContactRecord(
    row: DiscoveredRow,
    patch: { flags?: number; outPathHex?: string; outPathHashSize?: PathHashSize } = {},
  ): Promise<AckResult> {
    return this.writeAckedFrame(encodeContactRecordRewrite(row, patch));
  }

  /** The error to throw for a write the radio did not confirm. */
  private ackError(ack: AckResult, what: string): Error {
    if (ack.timedOut) return new ProtocolTimeoutError(RESP.OK);
    return new ProtocolError(ack.errorCode, `${what} rejected by radio: ${repeaterAdmin.describeErrCode(ack.errorCode)}`);
  }

  /** Write a frame answered by RESP_OK / RESP_ERR and await that answer.
   *  Rejects only on a write failure; a refusal or timeout resolves
   *  `{ ok: false }`. */
  private async writeAckedFrame(frame: Buffer): Promise<AckResult> {
    const ack = this.awaitAck();
    try {
      await this.writeFrame(frame);
    } catch (err) {
      this.popPendingAck(ack.entry);
      throw err;
    }
    return ack.promise;
  }

  /** Toggle the per-contact "always use direct (companion-side) login" flag.
   *  Local-only; no firmware write. */
  setContactPreferDirect(contactKey: string, preferDirect: boolean): void {
    const state = this.state;
    const contact = state.getContact(contactKey);
    if (!contact) throw new Error(`unknown contact ${contactKey}`);
    upsertContact(this.ctx, { ...contact, preferDirect });
  }

  /** Set the radio's global path-hash mode (bytes per hop). Persists on the
   *  radio and updates local RadioSettings on RESP_OK. */
  async setPathHashMode(size: 1 | 2 | 3): Promise<void> {
    const ack = await this.writeAckedFrame(encodeSetPathHashMode(pathHashSizeToMode(size)));
    if (!ack.ok) throw this.ackError(ack, 'set path hash mode');
    const state = this.state;
    const current = state.getRadioSettings();
    state.setRadioSettings({ ...current, pathHashMode: size });
    this.events.emit('radioSettings', state.getRadioSettings());
  }

  /** Look up a single contact on the radio by public key, or null if absent.
   *  Never sent alongside a contacts walk: a lookup made while one runs (or is
   *  queued) is written once it ends, and its 5 s timeout starts then. */
  async getContactByKey(destPublicKeyHex: string): Promise<ContactRecord | null> {
    return getContactByKey(this.ctx, destPublicKeyHex);
  }

  /** Find a contact in current session state by exact display name, or null. */
  findContactByName(name: string): Contact | null {
    return this.state.getContacts().find((c) => c.name === name) ?? null;
  }

  /** Find a contact whose public key starts with the given hex prefix
   *  (case-insensitive), or null. */
  findContactByPublicKeyPrefix(prefixHex: string): Contact | null {
    if (!prefixHex) return null;
    const p = prefixHex.toLowerCase();
    return this.state.getContacts().find((c) => c.publicKeyHex.toLowerCase().startsWith(p)) ?? null;
  }

  /** Find a channel in current session state by exact name, or null. Linear
   *  on purpose (as is findChannelBySecret): channel counts are bounded by the
   *  radio's slot count (MAX_GROUP_CHANNELS is at most 40), so a second index
   *  isn't worth keeping in sync. Use SessionState.getChannelByKey for keys. */
  findChannelByName(name: string): Channel | null {
    return this.state.getChannels().find((c) => c.name === name) ?? null;
  }

  /** Find a channel by its secret (hex, case-insensitive exact match). A
   *  mismatched-length input simply returns null (no validation). */
  findChannelBySecret(secretHex: string): Channel | null {
    const s = secretHex.toLowerCase();
    return this.state.getChannels().find((c) => (c.secretHex ?? '').toLowerCase() === s) ?? null;
  }

  /** Actively re-query the radio's self-info (APP_START → RESP_SELF_INFO),
   *  publish it as the Owner, and return it. Intended for use while connected;
   *  on a dead link it resolves only after the watchdog/request timeout. */
  async getSelfInfo(): Promise<SelfInfo> {
    return this.withSyncLock(async () => {
      const frame = await this.request(encodeAppStart(this.appName, this.appVersion), { expect: RESP.SELF_INFO });
      const info = applySelfInfo(this.ctx, frame);
      if (!info) throw new Error('failed to decode self-info');
      return info;
    });
  }

  /** Actively re-enumerate the radio's contact store (GET_CONTACTS) and resolve
   *  the fresh list once that walk ends. A walk already in flight (a background
   *  re-sync) is waited out first, then a fresh one runs, as is any
   *  getContactByKey lookup still waiting for its answer. Intended for use while
   *  connected; on a dead link it resolves only after the watchdog/request timeout. */
  async getContacts(): Promise<Contact[]> {
    return this.withSyncLock(async () => {
      const walk = await requestContacts(this.ctx, (ack) => {
        this.log.warn(`GET_CONTACTS refused: ${repeaterAdmin.describeErrCode(ack.errorCode)}`);
      });
      // The walk's own snapshot: a walk queued behind it may already have
      // changed the store by the time this resumes.
      return walk.done;
    });
  }

  /** Actively re-enumerate channel slots (GET_CHANNEL 0..N-1) and resolve the
   *  fresh list. Intended for use while connected; on a dead link it resolves
   *  only after the watchdog/request timeout. */
  async getChannels(): Promise<Channel[]> {
    return this.withSyncLock(async () => {
      for (let i = 0; i < CHANNEL_SLOT_COUNT; i += 1) {
        await channels.getChannel(this.ctx, i);
      }
      return this.state.getChannels();
    });
  }

  /** Actively re-query a single channel slot. Intended for use while connected;
   *  on a dead link it resolves only after the watchdog/request timeout. */
  async getChannel(idx: number): Promise<Channel | null> {
    return this.withSyncLock(() => channels.getChannel(this.ctx, idx));
  }

  // ---- Channels ----------------------------------------------------------

  /** Write a channel slot (add / edit / delete). Delete = empty name + zero
   *  key, which our enumerator filters as `empty`. Returns true if the radio
   *  acked, false on RESP_ERR / timeout / disconnect. */
  async setChannel(idx: number, name: string, secretHex: string): Promise<boolean> {
    return channels.setChannel(this.ctx, idx, name, secretHex);
  }

  /** Mark a channel as present on the device. Call after a successful
   *  SET_CHANNEL ack — the firmware doesn't echo CHANNEL_INFO back, so without
   *  this the new channel would stay grayed-out in the UI until the next
   *  full re-enumeration. Like a CHANNEL_INFO frame, it also writes the
   *  channel into `session.state` (merged over any stored entry for the same
   *  key, so an omitted `secretHex` is kept) and emits `'channels'`. */
  markChannelPresent(channel: Channel): void {
    channels.markChannelPresent(this.ctx, channel);
  }

  /** Mark a slot as no longer on the device (paired with a zero-key write).
   *  Frees the slot for pickFreeSlot, clears the presence flag, and drops the
   *  slot from the persisted channel that held it (the channel stays in
   *  `session.state`, just without an `idx`). */
  markChannelAbsent(idx: number): void {
    channels.markChannelAbsent(this.ctx, idx);
  }

  /** Lowest unused slot index below the radio's reported `maxChannels`
   *  (16 before DEVICE_INFO is known), or null if all are taken. */
  pickFreeSlot(): number | null {
    return channels.pickFreeSlot(this.ctx);
  }

  /** Derive the 16-byte secret for a public/hashtag channel by name. Callers
   *  supplying their own secret (e.g. private channel imported from a share
   *  link) should pass it directly to setChannel instead. */
  deriveSecret(name: string): string {
    return channels.deriveChannelSecret(name);
  }

  // ---- Radio / device params (inline ack sequences) ----------------------

  /** Push LoRa modulation params (freq/bw/sf/cr) and TX power to the radio.
   *  Sent as two separate frames since the firmware splits them. Includes the
   *  trailing `clientRepeat` byte only when the connected firmware supports it
   *  (ver_code ≥ 9 — surfaced via DeviceCapabilities.repeatMode).
   *
   *  Resolves true only when both frames are acked. The radio applies the
   *  modulation as soon as it acks the first frame, so if the TX power is then
   *  refused (or fails to send) this resolves false but RadioSettings (and a
   *  `radioSettings` event) still take the new modulation and repeat mode,
   *  with the old TX power. */
  async setRadioParams(opts: {
    frequencyHz: number;
    bandwidthHz: number;
    spreadingFactor: number;
    codingRate: number;
    txPowerDbm: number;
    repeatMode: boolean;
  }): Promise<boolean> {
    if (!this.isCommandable()) return false;
    const caps = this.state.getDeviceCapabilities();
    const paramsAck = this.awaitAck();
    try {
      await this.writeFrame(
        encodeSetRadioParams({
          frequencyHz: opts.frequencyHz,
          bandwidthHz: opts.bandwidthHz,
          spreadingFactor: opts.spreadingFactor,
          codingRate: opts.codingRate,
          clientRepeat: caps.repeatMode ? opts.repeatMode : undefined,
        }),
      );
    } catch (err) {
      this.popPendingAck(paramsAck.entry);
      this.log.warn(`setRadioParams write failed: ${(err as Error).message}`);
      return false;
    }
    const ok1 = (await paramsAck.promise).ok;
    if (!ok1) return false;
    // The firmware saves and applies the modulation before it answers OK, so
    // from here on the radio is on the new modulation even if the TX power
    // frame then fails: state takes the modulation either way, and the TX
    // power only once the radio acks it.
    const state = this.state;
    const modulation = {
      ...state.getRadioSettings(),
      frequencyHz: opts.frequencyHz,
      bandwidthHz: opts.bandwidthHz,
      spreadingFactor: opts.spreadingFactor,
      codingRate: opts.codingRate,
      repeatMode: opts.repeatMode,
    };
    const commit = (next: typeof modulation): void => {
      state.setRadioSettings(next);
      this.events.emit('radioSettings', next);
    };
    await sleep(WRITE_GAP_MS);
    const powerAck = this.awaitAck();
    try {
      await this.writeFrame(encodeSetRadioTxPower(opts.txPowerDbm));
    } catch (err) {
      this.popPendingAck(powerAck.entry);
      this.log.warn(`setRadioTxPower write failed: ${(err as Error).message}`);
      commit(modulation);
      return false;
    }
    const ok2 = (await powerAck.promise).ok;
    if (!ok2) {
      commit(modulation);
      return false;
    }
    commit({ ...modulation, txPowerDbm: opts.txPowerDbm });
    return true;
  }

  /** Push the device's advertised display name. The radio keeps at most 31
   *  UTF-8 bytes, so a longer name is cut (on a character boundary) before it
   *  is sent, and DeviceIdentity / Owner take the cut name. */
  async setAdvertName(fullName: string): Promise<boolean> {
    if (!this.isCommandable()) return false;
    const name = truncateAdvertName(fullName);
    const ack = this.awaitAck();
    try {
      await this.writeFrame(encodeSetAdvertName(name));
    } catch (err) {
      this.popPendingAck(ack.entry);
      this.log.warn(`setAdvertName write failed: ${(err as Error).message}`);
      return false;
    }
    const ok = (await ack.promise).ok;
    if (!ok) return false;
    const state = this.state;
    state.setDeviceIdentity({ ...state.getDeviceIdentity(), name });
    this.events.emit('deviceIdentity', state.getDeviceIdentity());
    const owner = state.getOwner();
    if (owner) {
      const nextOwner = { ...owner, name };
      state.setOwner(nextOwner);
      this.events.emit('owner', nextOwner);
    }
    return true;
  }

  /** Push device GPS coords used in self-adverts. */
  async setAdvertLatLon(lat: number, lon: number, alt?: number): Promise<boolean> {
    if (!this.isCommandable()) return false;
    const ack = this.awaitAck();
    try {
      await this.writeFrame(encodeSetAdvertLatLon(lat, lon, alt));
    } catch (err) {
      this.popPendingAck(ack.entry);
      this.log.warn(`setAdvertLatLon write failed: ${(err as Error).message}`);
      return false;
    }
    const ok = (await ack.promise).ok;
    if (!ok) return false;
    const state = this.state;
    state.setDeviceIdentity({ ...state.getDeviceIdentity(), lat, lon });
    this.events.emit('deviceIdentity', state.getDeviceIdentity());
    return true;
  }

  /** Push manual-add flag + telemetry policy + multi-acks + advert-location-policy
   *  as one frame. The advert-location-policy flag mirrors
   *  `DeviceIdentity.sharePositionInAdvert` and `TelemetryPolicy` fields drive
   *  the rest.
   *
   *  `manualAddContacts` is byte 1 of the frame, which is NOT reserved: the
   *  firmware assigns `_prefs.manual_add_contacts = cmd_frame[1]` as the first
   *  statement of its handler, before any length guard, so every write to this
   *  command overwrites the radio's auto-add pref. Omit the argument and the
   *  value the radio last reported (`RESP_SELF_INFO` byte 47, kept in
   *  `AutoAddConfig.manualAddContacts`) is preserved — which is what a caller
   *  saving telemetry or share-position wants. Pass it explicitly only to change
   *  auto-add behaviour: bit 0 clear = auto-add everything and ignore
   *  `autoadd_config`; bit 0 set = honour the per-kind flags. */
  async setOtherParams(
    policy: { base: 0 | 1 | 2; loc: 0 | 1 | 2; env: 0 | 1 | 2; multiAcks: number },
    sharePositionInAdvert: boolean,
    manualAddContacts?: number,
  ): Promise<boolean> {
    if (!this.isCommandable()) return false;
    const effectiveManualAdd = manualAddContacts ?? this.state.getAutoAddConfig().manualAddContacts;
    const ack = this.awaitAck();
    try {
      await this.writeFrame(
        encodeSetOtherParams({
          telemetryBase: policy.base,
          telemetryLoc: policy.loc,
          telemetryEnv: policy.env,
          advertLocationPolicy: sharePositionInAdvert ? 1 : 0,
          multiAcks: policy.multiAcks,
          manualAddContacts: effectiveManualAdd,
        }),
      );
    } catch (err) {
      this.popPendingAck(ack.entry);
      this.log.warn(`setOtherParams write failed: ${(err as Error).message}`);
      return false;
    }
    const state = this.state;
    // Mirror the manual-add byte BEFORE the ack check, unlike the fields below.
    // The firmware assigns `_prefs.manual_add_contacts = cmd_frame[1]` as the
    // first statement of its handler, before every length guard, so once the
    // frame is on the wire the radio holds this value whether or not it acks.
    // This mirror also feeds back onto the wire — an omitted argument on the next
    // call resends it — so letting it drift would resurrect the clobber bug.
    const prevAutoAdd = state.getAutoAddConfig();
    if (prevAutoAdd.manualAddContacts !== effectiveManualAdd) {
      const nextAutoAdd = { ...prevAutoAdd, manualAddContacts: effectiveManualAdd };
      state.setAutoAddConfig(nextAutoAdd);
      this.events.emit('autoAddConfig', nextAutoAdd);
    }
    const ok = (await ack.promise).ok;
    if (!ok) return false;
    state.setTelemetryPolicy({ ...policy });
    state.setDeviceIdentity({ ...state.getDeviceIdentity(), sharePositionInAdvert });
    this.events.emit('telemetryPolicy', state.getTelemetryPolicy());
    this.events.emit('deviceIdentity', state.getDeviceIdentity());
    return true;
  }

  /** Push the auto-add flags byte. App-side `mode`/`maxHops`/`pullToRefresh`/
   *  `showPublicKeys` are stored locally and don't go on the wire. */
  async setAutoAddConfig(flags: AutoAddFlagsInput): Promise<boolean> {
    if (!this.isCommandable()) return false;
    return setAutoAddConfig(this.ctx, flags);
  }

  /** Ask the radio for its current auto-add flags. RESP_AUTOADD_CONFIG lands in
   *  the feature handler → updates state + emits. */
  async requestAutoAddConfig(): Promise<void> {
    if (!this.isCommandable()) return;
    await requestAutoAddConfig(this.ctx);
  }

  /** Toggle the GPS module, then set its update interval, via custom vars.
   *  Resolves true once the radio accepts the `gps` toggle, false when it
   *  refuses it (no GPS hardware), times out, or no radio is attached.
   *
   *  The interval is best-effort. Only EnvironmentSensorManager builds with
   *  ENV_INCLUDE_GPS accept `gps_interval`; the dedicated trackers (T1000-E,
   *  Heltec Tracker, MeshTracker X1, ...) answer it with RESP_ERR after the
   *  toggle has already taken effect, so a refused interval keeps the previous
   *  `intervalSec` but does not fail the call. The firmware stores any
   *  interval in [0, 86400] (polling at 1s for 0); we clamp to [60, 86400] so
   *  a stray small value can't keep the GPS polling near continuously.
   *
   *  Like every GPS operation (see "GPS operations run one at a time" in the
   *  events-and-state guide), it starts once those already in flight have
   *  finished; resolves false without writing when the link dropped while it
   *  waited. */
  async setGpsConfig(cfg: { enabled: boolean; intervalSec: number }): Promise<boolean> {
    if (!this.isCommandable()) return false;
    const live = this.liveGuard();
    return queueGpsOp(this.ctx, () => (live() ? this.writeGpsConfig(cfg, live) : Promise.resolve(false)));
  }

  /** setGpsConfig's writes. `live` is the caller's connection: once it is
   *  gone, an accepted toggle still resolves true but is neither folded into
   *  GpsConfig nor followed by the interval write on the next connection. */
  private async writeGpsConfig(cfg: { enabled: boolean; intervalSec: number }, live: () => boolean): Promise<boolean> {
    const interval = Math.min(86400, Math.max(60, Math.floor(cfg.intervalSec)));
    const ack1 = this.awaitAck();
    try {
      await this.writeFrame(encodeSetCustomVar('gps', cfg.enabled));
    } catch (err) {
      this.popPendingAck(ack1.entry);
      this.log.warn(`setCustomVar(gps) write failed: ${(err as Error).message}`);
      return false;
    }
    if (!(await ack1.promise).ok) return false;
    if (!live()) return true;
    // The toggle has taken effect on the radio: record it now, whatever
    // happens to the interval.
    foldGpsVars(this.ctx, { gps: cfg.enabled ? '1' : '0' });
    await sleep(WRITE_GAP_MS);
    if (!live()) return true;
    let ack2: AckResult;
    try {
      ack2 = await this.writeAckedFrame(encodeSetCustomVar('gps_interval', interval));
    } catch (err) {
      this.log.warn(`setCustomVar(gps_interval) write failed: ${(err as Error).message}`);
      return true;
    }
    if (ack2.ok) {
      if (live()) foldGpsVars(this.ctx, { gps_interval: String(interval) });
    } else {
      this.log.debug(`gps_interval not applied: ${repeaterAdmin.describeErrCode(ack2.errorCode)}`);
    }
    return true;
  }

  /** Reboot the connected device. The link drops within a few hundred ms; the
   *  transport state machine will reflect that via its own state push. */
  async reboot(): Promise<{ ok: boolean; error?: string }> {
    if (!this.isCommandable()) return { ok: false, error: 'no radio attached' };
    try {
      await this.writeFrame(buildReboot());
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** Query battery + storage. Replies land in onPacket and update DeviceInfo. */
  async requestBattAndStorage(): Promise<void> {
    if (!this.isCommandable()) return;
    try {
      await this.writeFrame(encodeGetBattAndStorage());
    } catch (err) {
      this.log.warn(`requestBattAndStorage write failed: ${(err as Error).message}`);
    }
  }

  /** Re-issue DEVICE_QUERY to refresh DeviceInfo + capabilities. */
  async requestDeviceInfo(): Promise<void> {
    if (!this.isCommandable()) return;
    try {
      await this.writeFrame(encodeDeviceQuery());
    } catch (err) {
      this.log.warn(`requestDeviceInfo write failed: ${(err as Error).message}`);
    }
  }

  /** Read the radio's sensor settings (CMD_GET_CUSTOM_VARS) as
   *  `key → value`, e.g. `{ gps: '1' }`. Resolves `{}` when the radio exposes
   *  none (no GPS hardware). `gps_interval` is write-only in firmware and never
   *  appears. Also emits `customVars` with the same map (and `gpsConfig` when
   *  `gps` is present). Rejects with ProtocolError on RESP_ERR (firmware
   *  without the command), ProtocolTimeoutError when the radio doesn't answer,
   *  or an Error when no radio is attached. Each reply also sets
   *  DeviceCapabilities.gps, unless the link dropped before it was applied.
   *  Called while the connect handshake's own read is pending, it waits for
   *  that read's reply (or for proof it was lost) before writing, and rejects
   *  ProtocolTimeoutError if the handshake gives up on it, or an Error if the
   *  link drops meanwhile. Once given up on, that read's reply may still come,
   *  so calls keep rejecting ProtocolTimeoutError until it does, the radio
   *  answers a later command, or the link drops. A GPS operation too: it is
   *  written once GPS writes already in flight have finished, and rejects an
   *  Error without writing if the link drops while it waits.
   *
   *  @param key Ignored by the firmware, which always returns every setting.
   *    Kept for compatibility. */
  async requestCustomVars(key = ''): Promise<Record<string, string>> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    const gen = this.connectionGen;
    // A GPS operation: it waits for any GPS write in flight, so its reply is
    // folded into GpsConfig in the order the radio answered.
    return queueGpsOp(this.ctx, () => this.readCustomVars(key, gen));
  }

  private async readCustomVars(key: string, gen: number): Promise<Record<string, string>> {
    if (gen !== this.connectionGen || !this.isCommandable()) {
      throw new Error('the connection closed before the request was sent');
    }
    // While the handshake's probe waits for its reply, a second read can't be
    // told apart from it: if the probe's reply is lost, the probe would take
    // this one's, and if this one were written after the probe gave up, a
    // late probe reply would be taken as this one's. Write once the probe's
    // reply is in or known lost; give up when the probe did.
    const probe = this.gpsProbe;
    if (probe) {
      const clear = await probe.settled;
      if (gen !== this.connectionGen || !this.isCommandable()) {
        throw new Error('the connection closed before the request was sent');
      }
      if (!clear) throw new ProtocolTimeoutError(RESP.CUSTOM_VARS);
    }
    const frame = await this.requestOrError(encodeGetCustomVar(key), RESP.CUSTOM_VARS);
    // The link dropped between the reply and here, or a listener drops it
    // part-way: answer the caller, but leave session state (and its events)
    // to the next connection.
    return applyCustomVars(this.ctx, frame, { live: this.liveGuard(gen) });
  }

  /** Write one sensor setting (CMD_SET_CUSTOM_VAR `key:value`), e.g.
   *  `setCustomVar('gps', '1')`. Resolves true on RESP_OK, false on RESP_ERR
   *  (the radio has no such setting, or rejected the value), a timeout, or no
   *  radio. A `gps` value is sent as `'0'` (for `'0'` / `'false'`) or `'1'`
   *  (anything else): the firmware starts the GPS for any value but `'0'` yet
   *  persists it as on only for `'1'`. A successful `gps` / `gps_interval`
   *  write also updates GpsConfig and emits `gpsConfig`. Throws when `key` is
   *  empty or contains `:`, which the firmware uses as the separator. A `gps`
   *  / `gps_interval` write is a GPS operation: it starts once those already
   *  in flight have finished, and resolves false without writing when the
   *  link dropped while it waited. */
  async setCustomVar(key: string, value: string): Promise<boolean> {
    if (key.length === 0 || key.includes(':')) {
      throw new Error(`invalid custom var key ${JSON.stringify(key)}: must be non-empty and contain no ':'`);
    }
    if (!this.isCommandable()) return false;
    const wire = key === 'gps' ? (value === '0' || value === 'false' ? '0' : '1') : value;
    const live = this.liveGuard();
    if (key !== 'gps' && key !== 'gps_interval') return this.writeCustomVar(key, wire, live);
    // A GPS write: queued behind any GPS operation in flight, so GpsConfig
    // follows the order the radio applied them.
    return queueGpsOp(this.ctx, () => (live() ? this.writeCustomVar(key, wire, live) : Promise.resolve(false)));
  }

  /** setCustomVar's write. An accepted value is folded into GpsConfig only
   *  while the caller's connection (`live`) is still up. */
  private async writeCustomVar(key: string, wire: string, live: () => boolean): Promise<boolean> {
    let ack: AckResult;
    try {
      ack = await this.writeAckedFrame(encodeSetCustomVar(key, wire));
    } catch (err) {
      this.log.warn(`setCustomVar(${key}) write failed: ${(err as Error).message}`);
      return false;
    }
    if (!ack.ok) return false;
    if (live()) foldGpsVars(this.ctx, { [key]: wire });
    return true;
  }

  /** Send a self-advert. `flood=true` propagates many hops (so DM-able by
   *  distant peers); `flood=false` is zero-hop (cheap, only direct neighbors). */
  async sendSelfAdvert(flood = true): Promise<{ ok: boolean; error?: string }> {
    try {
      // Resolves on the write, as before; the sink consumes the radio's
      // RESP_OK / RESP_ERR (TABLE_FULL when it couldn't queue the advert).
      await this.writeAckSink(buildSendSelfAdvert(flood), (ack) => {
        if (!ack.ok && !ack.timedOut) {
          this.log.warn(`self advert rejected by radio: ${repeaterAdmin.describeErrCode(ack.errorCode)}`);
        }
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  // ---- Time --------------------------------------------------------------

  /** Read the radio's RTC clock (unix seconds). */
  getDeviceTime(): Promise<number> {
    return getDeviceTime(this.ctx);
  }

  /** Set the radio's RTC clock (unix seconds). Rejects ProtocolError if the
   *  radio returns RESP_ERR (e.g. a clock earlier than its own → ILLEGAL_ARG). */
  setDeviceTime(epochSecs: number): Promise<void> {
    return setDeviceTime(this.ctx, epochSecs);
  }

  /** Push the host's current time to the radio. */
  syncDeviceTime(): Promise<void> {
    return syncDeviceTime(this.ctx);
  }

  // ---- Tuning / flood-scope / misc ---------------------------------------

  /** Read the radio airtime/backoff tuning params (CMD_GET_TUNING_PARAMS). */
  async getTuningParams(): Promise<TuningParams> {
    return getTuningParams(this.ctx);
  }

  /** Write the radio airtime/backoff tuning params (CMD_SET_TUNING_PARAMS). */
  async setTuningParams(params: TuningParams): Promise<void> {
    return setTuningParams(this.ctx, params);
  }

  /** Override the send-scope key for outgoing flood packets (set / clear / unscoped). */
  async setFloodScopeKey(input: floodScope.FloodScopeInput): Promise<void> {
    return floodScope.setFloodScopeKey(this.ctx, input);
  }

  /** Derive the 16-byte scope key for a public hashtag region (SHA-256("#name")[:16])
   *  and set it as the send-scope override. Equivalent to
   *  `setFloodScopeKey({ keyHex: deriveFloodScopeKey(region) })`. */
  async setFloodScopeRegion(region: string): Promise<void> {
    return floodScope.setFloodScopeRegion(this.ctx, region);
  }

  /** Persist the default flood scope (CMD_SET_DEFAULT_FLOOD_SCOPE). */
  async setDefaultFloodScope(name: string, keyHex: string): Promise<void> {
    return floodScope.setDefaultFloodScope(this.ctx, name, keyHex);
  }

  /** Clear the persisted default flood scope. */
  async clearDefaultFloodScope(): Promise<void> {
    return floodScope.clearDefaultFloodScope(this.ctx);
  }

  /** Read the persisted default flood scope, or null when none is set. */
  async getDefaultFloodScope(): Promise<floodScope.DefaultFloodScope | null> {
    return floodScope.getDefaultFloodScope(this.ctx);
  }

  /** Whether the radio reports an active connection to a node. */
  async hasConnection(destPublicKeyHex: string): Promise<boolean> {
    return misc.hasConnection(this.ctx, destPublicKeyHex);
  }

  /** The frequency ranges the radio is allowed to repeat on (region-dependent). */
  async getAllowedRepeatFreq(): Promise<misc.RepeatFreqRange[]> {
    return misc.getAllowedRepeatFreq(this.ctx);
  }

  // ---- Device admin / signing --------------------------------------------

  /** Export the device's 64-byte private key (hex). Rejects FeatureDisabledError
   *  on a firmware build with private-key export compiled out. */
  async exportPrivateKey(): Promise<string> {
    return deviceAdmin.exportPrivateKey(this.ctx);
  }

  /** Import a 64-byte private key (hex), replacing the device identity. Rejects
   *  ProtocolError on a bad key / FS error. */
  async importPrivateKey(privKeyHex: string): Promise<void> {
    await deviceAdmin.importPrivateKey(this.ctx, privKeyHex);
    // The radio swaps identity without a SELF_INFO push; re-read it so the
    // owner (and the prefix requestSelfTelemetry matches on) is the new key.
    try {
      await this.getSelfInfo();
    } catch (err) {
      this.log.warn(`self-info refresh after key import failed: ${(err as Error).message}`);
    }
  }

  /** Set the BLE pairing PIN (0 disables it; otherwise a 6-digit number). */
  async setDevicePin(pin: number): Promise<void> {
    return deviceAdmin.setDevicePin(this.ctx, pin);
  }

  /** Wipe the device to factory state. The link drops mid-reset, so there is no
   *  reply to await (like reboot()). */
  async factoryReset(): Promise<void> {
    return deviceAdmin.factoryReset(this.ctx);
  }

  /** Sign arbitrary bytes with the device's ed25519 identity. Drives the
   *  CMD_SIGN_START → CMD_SIGN_DATA× → CMD_SIGN_FINISH state machine and
   *  returns the 64-byte signature (hex). */
  async signData(data: Buffer): Promise<string> {
    return signing.signData(this.ctx, data);
  }

  // ---- Path diagnostics --------------------------------------------------

  /** Discover the round-trip mesh path to a contact (floods a request, then
   *  awaits PUSH_PATH_DISCOVERY_RESPONSE). Rejects on dispatch error/timeout. */
  async sendPathDiscoveryReq(contactKey: string): Promise<pathDiagnostics.DiscoveredPath> {
    return pathDiagnostics.sendPathDiscoveryReq(this.ctx, contactKey);
  }

  /** The device's cached advert path for a contact, or null when none is cached. */
  async getAdvertPath(contactKey: string): Promise<pathDiagnostics.AdvertPath | null> {
    return pathDiagnostics.getAdvertPath(this.ctx, contactKey);
  }

  // ---- Raw / control / channel data --------------------------------------

  /** Send raw bytes DIRECT along a known path (CMD_SEND_RAW_DATA). On firmware
   *  ≥ v1.18 `pathHex` is read as hops of the radio's `pathHashMode` bytes.
   *  Firmware before v1.18 can only send raw data over 1-byte path hashes:
   *  with a 2- or 3-byte `pathHashMode` this throws before writing. */
  async sendRawData(opts: { pathHex: string; payload: Buffer }): Promise<void> {
    return rawData.sendRawData(this.ctx, opts);
  }

  /** Send a zero-hop control datagram (CMD_SEND_CONTROL_DATA). */
  async sendControlData(payload: Buffer): Promise<void> {
    return rawData.sendControlData(this.ctx, payload);
  }

  /** Broadcast a group-channel datagram (CMD_SEND_CHANNEL_DATA, flood). */
  async sendChannelData(opts: { channelIdx: number; dataType: number; payload: Buffer }): Promise<void> {
    return rawData.sendChannelData(this.ctx, opts);
  }

  /** Transmit a fully-formed mesh packet (CMD_SEND_RAW_PACKET). */
  async sendRawPacket(opts: { priority: number; packetHex: string }): Promise<void> {
    return rawData.sendRawPacket(this.ctx, opts);
  }

  // ---- Contact interop ---------------------------------------------------

  /** Re-broadcast a known contact's advert zero-hop (CMD_SHARE_CONTACT). */
  async shareContact(destPublicKeyHex: string): Promise<void> {
    return contactInterop.shareContact(this.ctx, destPublicKeyHex);
  }

  /** Export an advert blob for the device (no arg) or a known contact, or null
   *  when the contact isn't found. */
  async exportContact(destPublicKeyHex?: string): Promise<string | null> {
    return contactInterop.exportContact(this.ctx, destPublicKeyHex);
  }

  /** Import a contact from a serialized advert blob (CMD_IMPORT_CONTACT). */
  async importContact(blobHex: string): Promise<void> {
    return contactInterop.importContact(this.ctx, blobHex);
  }

  // ---- Repeater administration -------------------------------------------

  /** Request a status snapshot from a repeater/room/contact. The actual
   *  snapshot arrives later as emit.repeaterStatus(). Sent as
   *  CMD_SEND_BINARY_REQ (REQ_TYPE_GET_STATUS), so the radio matches the reply
   *  by its tag: a telemetry push or another reply from the same node can't
   *  take its place. A PUSH_STATUS_RESPONSE from another app's
   *  CMD_SEND_STATUS_REQ is still reported. */
  async sendStatusReq(contactKey: string): Promise<{ ok: boolean; error?: string }> {
    return repeaterAdmin.sendStatusReq(this.ctx, contactKey);
  }

  /** Request a CayenneLPP telemetry blob from a contact. See sendStatusReq. */
  async sendTelemetryReq(contactKey: string): Promise<{ ok: boolean; error?: string }> {
    return repeaterAdmin.sendTelemetryReq(this.ctx, contactKey);
  }

  /** Read the connected radio's own telemetry (battery, MCU temperature,
   *  attached sensors) and resolve the raw CayenneLPP bytes; decode them with
   *  `Protocol.parseTelemetryLpp`. Nothing goes on the air. Does not emit
   *  `repeaterTelemetry`. Rejects with ProtocolError on RESP_ERR — firmware
   *  without self telemetry answers ERR_CODE_UNSUPPORTED_CMD and the message
   *  says "unsupported" — and ProtocolTimeoutError after `timeoutMs`
   *  (default `Models.SELF_TELEMETRY_TIMEOUT_MS`). Throws RangeError, before
   *  sending, unless `timeoutMs` is a number from 0 to 2147483647. */
  async requestSelfTelemetry(opts: { timeoutMs?: number } = {}): Promise<Buffer> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return repeaterAdmin.requestSelfTelemetry(this.ctx, opts.timeoutMs);
  }

  /** Run one command on the connected radio's own CLI (CMD_RUN_CLI_COMMAND,
   *  firmware v1.18+) and resolve the reply text verbatim, e.g.
   *  `runCli('get tz.offset')` → `'> 0'`. Nothing goes on the air. Resolves
   *  `'Unknown command'` when the CLI does not handle the command and `''`
   *  when it handled it without writing a reply. Use `reboot()` rather than
   *  `runCli('reboot')`: the radio reboots without replying.
   *
   *  The session tags the command with a rotating `XX|` prefix the firmware
   *  reflects, takes only the reply carrying it and strips it, so a late reply
   *  to an earlier command is dropped. Tags start at a random point per
   *  session, are never reused while a command awaits its reply, and are held
   *  back for `Features.LOCAL_CLI_TAG_QUARANTINE_MS` after one got none. A
   *  command with its own `XX|` prefix is sent with the session's tag in place
   *  of it and resolves with the caller's prefix restored on the reply.
   *  Leading spaces are dropped, as the firmware would.
   *
   *  Throws an Error before sending when the radio reported a firmware ver
   *  code below 14 on the current connection, and a RangeError when `command`
   *  contains NUL or, without leading spaces, is not 2-172 UTF-8 bytes (175
   *  with its own prefix). Rejects with ProtocolError on RESP_ERR (firmware without the
   *  command answers ERR_CODE_UNSUPPORTED_CMD and the message says
   *  "unsupported"), ProtocolTimeoutError after `timeoutMs` (default
   *  `Models.LOCAL_CLI_TIMEOUT_MS`), `signal.reason` on abort, or an Error when
   *  no radio is attached. Throws RangeError before sending unless
   *  `timeoutMs` is a number from 0 to 2147483647. */
  async runCli(command: string, opts: companionCli.LocalCliOptions = {}): Promise<string> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.runCli(this.ctx, command, opts);
  }

  /** `get tz.offset` on the radio's own CLI: hours east of UTC, at the
   *  precision the radio prints (1.19 keeps fractions: 5.125 reads back as
   *  5.1; 1.18 keeps whole hours). The typed companion CLI helpers run over
   *  `runCli` and reject `Errors.CompanionCliError` on an error reply
   *  (`unknownCommand` when the firmware or board lacks the key, `unsupported`
   *  when the board lacks the hardware behind it) or one they can't parse. */
  async getCompanionTzOffset(): Promise<number> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.getTzOffset(this.ctx);
  }

  /** `set tz.offset <hours>`, -12..14 (RangeError otherwise). Fractional
   *  offsets need firmware 1.19+: on a radio whose
   *  `DeviceCapabilities.companionCli` is `'1.18'` (probed with `get ble.name`
   *  first if not yet known) one rejects `Errors.CompanionCliError` without
   *  being sent. Otherwise it is written and read back; 1.19 stores a float32
   *  and prints it to one decimal (two for odd quarter hours), and the
   *  read-back must match that print. Should the probe fail and the radio be
   *  1.18 after all, the read-back rejects (the radio then holds the
   *  truncated value). The session's calls run one at a time; one whose link
   *  drops before it writes rejects rather than writing on the next one. */
  async setCompanionTzOffset(hours: number): Promise<void> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.setTzOffset(this.ctx, hours);
  }

  /** `get ble.name` (1.19+): the BLE name, or `MeshCore-<node name>` when none
   *  is set. */
  async getCompanionBleName(): Promise<string> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.getBleName(this.ctx);
  }

  /** `set ble.name <name>` (1.19+); `null` or `''` resets to
   *  `MeshCore-<node name>`. Applies after a reboot. Resolves the configured
   *  name from the radio's reply; an RP2040 board advertises at most 29 bytes
   *  of it in its scan response. Throws RangeError before
   *  sending for `[ ] \\ : , ? *`, a control character, or more than
   *  `Features.MAX_COMPANION_BLE_NAME_BYTES` (31) UTF-8 bytes. */
  async setCompanionBleName(name: string | null): Promise<companionCli.SetBleNameResult> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.setBleName(this.ctx, name);
  }

  /** `get adc.multiplier` (1.19+): the battery ADC multiplier. Rejects
   *  `Errors.CompanionCliError` with `unsupported: true` ("Error: unsupported")
   *  on a board without an adjustable ADC. */
  async getCompanionAdcMultiplier(): Promise<number> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.getAdcMultiplier(this.ctx);
  }

  /** `set adc.multiplier <value>` (1.19+), 0..10; 0 returns to the board
   *  default. Rejects `Errors.CompanionCliError` with `unsupported: true` on a
   *  board without an adjustable ADC. */
  async setCompanionAdcMultiplier(value: number): Promise<void> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.setAdcMultiplier(this.ctx, value);
  }

  /** `get buzzer` (1.19+, boards with a buzzer): true when on. */
  async getCompanionBuzzer(): Promise<boolean> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.getBuzzer(this.ctx);
  }

  /** `set buzzer on|off` (1.19+, boards with a buzzer). */
  async setCompanionBuzzer(on: boolean): Promise<void> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.setBuzzer(this.ctx, on);
  }

  /** `gps`: requested state, receiver activity, last fix and mode. Rejects
   *  `Errors.CompanionCliError` ("Error, gps provider not found") on a build
   *  without GPS. */
  async getCompanionGpsStatus(): Promise<companionCli.CompanionGpsStatus> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.getGpsStatus(this.ctx);
  }

  /** `gps on` / `gps off`. On success, updates GpsConfig.enabled and emits
   *  `gpsConfig` when it changed. A GPS operation: it runs once those already
   *  in flight have finished. */
  async setCompanionGpsEnabled(on: boolean): Promise<void> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.setGpsEnabled(this.ctx, on, { live: this.liveGuard() });
  }

  /** `gps period`: acquisition period in seconds; 0 = continuous. */
  async getCompanionGpsPeriod(): Promise<number> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.getGpsPeriod(this.ctx);
  }

  /** `gps period <seconds>`; 0 = continuous. Also turns GPS on, so on success
   *  GpsConfig.enabled becomes true (`gpsConfig` emitted when it changed). A
   *  GPS operation: it runs once those already in flight have finished. */
  async setCompanionGpsPeriod(seconds: number): Promise<void> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.setGpsPeriod(this.ctx, seconds, { live: this.liveGuard() });
  }

  /** `gps firstfix`: first-fix timeout in seconds; 0 = no limit. */
  async getCompanionGpsFirstFixTimeout(): Promise<number> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.getGpsFirstFixTimeout(this.ctx);
  }

  /** `gps firstfix <seconds>`, 0..86400; 0 = no limit. */
  async setCompanionGpsFirstFixTimeout(seconds: number): Promise<void> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.setGpsFirstFixTimeout(this.ctx, seconds);
  }

  /** `gps fix`: the current or last fix. */
  async getCompanionGpsFix(): Promise<companionCli.CompanionGpsFix> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.getGpsFix(this.ctx);
  }

  /** `gps once [-s]`: start an acquisition now (and with `syncClock` set the
   *  clock from it). Resolves the firmware's state text, e.g. "waking gps". */
  async companionGpsOnce(opts: { syncClock?: boolean } = {}): Promise<string> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.gpsOnce(this.ctx, opts);
  }

  /** `gps sync`: ask the radio to set its clock from the next GPS time.
   *  Resolves once requested; with GPS off or no fix the clock is unchanged. */
  async companionGpsSync(): Promise<void> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.gpsSync(this.ctx);
  }

  /** `gps fix_stats`: time-to-first-fix statistics. */
  async getCompanionGpsFixStats(): Promise<companionCli.CompanionGpsFixStats> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.getGpsFixStats(this.ctx);
  }

  /** `gps diag`: the receiver's diagnostics line, unparsed. */
  async getCompanionGpsDiag(): Promise<string> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return companionCli.getGpsDiag(this.ctx);
  }

  /** Login to a repeater via CMD_SEND_LOGIN — the radio routes it (direct when
   *  the contact's out_path is known, flood otherwise). An empty `password` is a
   *  guest login. Returns the effective mode so the UI can label the toast
   *  (Direct / Flood / N-hop). */
  async repeaterLogin(
    contactKey: string,
    password: string,
  ): Promise<LoginSuccess & { mode: AdminMode; effective: repeaterAdmin.RepeaterReachMode }> {
    // Refused before it can wait on a telemetry request: no stop() teardown
    // would end that wait, so it could write after a later start().
    this.assertStarted();
    return repeaterAdmin.repeaterLogin(this.ctx, contactKey, password);
  }

  async repeaterLogout(contactKey: string): Promise<void> {
    return repeaterAdmin.repeaterLogout(this.ctx, contactKey);
  }

  /** Request the ACL list. Admin-only (firmware returns nothing if guest). */
  async repeaterRequestAcl(contactKey: string): Promise<AclEntry[]> {
    return repeaterAdmin.repeaterRequestAcl(this.ctx, contactKey);
  }

  async repeaterRequestNeighbours(
    contactKey: string,
    opts: { count?: number; offset?: number; orderBy?: number; prefixLen?: number } = {},
  ): Promise<NeighboursPage> {
    return repeaterAdmin.repeaterRequestNeighbours(this.ctx, contactKey, opts);
  }

  /** Fetch a repeater's owner info via the PUBLIC anon OWNER request (works
   *  without a login). Returns null if the response can't be parsed. */
  async repeaterRequestOwnerInfo(contactKey: string): Promise<OwnerInfo | null> {
    this.assertStarted();
    return repeaterAdmin.repeaterRequestOwnerInfo(this.ctx, contactKey);
  }

  /** Low-level public anon request (CMD_SEND_ANON_REQ). `anonType` is one of
   *  Protocol.ANON_REQ_TYPE (REGIONS=1, OWNER=2, BASIC/CLOCK=3). Resolves the
   *  tagged response body. Prefer the typed wrappers below where they exist. */
  async sendAnonReq(contactKey: string, anonType: number): Promise<Buffer> {
    this.assertStarted();
    return repeaterAdmin.sendAnonReq(this.ctx, contactKey, anonType);
  }

  /** Public anon REGIONS request — the repeater's region-name listing. */
  async repeaterRequestRegions(contactKey: string): Promise<string> {
    this.assertStarted();
    return repeaterAdmin.requestRegions(this.ctx, contactKey);
  }

  /** Public anon CLOCK request — the repeater's RTC clock (unix seconds). */
  async repeaterRequestClock(contactKey: string): Promise<number> {
    this.assertStarted();
    return repeaterAdmin.requestClock(this.ctx, contactKey);
  }

  /** Send a generic binary request to a contact and resolve the raw response
   *  body. `reqData` is [REQ_TYPE byte, ...params] (see
   *  `Protocol.buildTelemetryReqData` for a telemetry request). The ACL/
   *  neighbours/avg-min-max helpers are thin wrappers over this.
   *
   *  `opts.onSent` fires once the radio reports the request on the air, with
   *  whether it flooded and the radio's reply-time estimate. `opts.signal`
   *  aborts the wait: the promise rejects with `signal.reason` (an AbortError
   *  for a plain `abort()`) and a late reply is dropped. Rejects with
   *  ProtocolError when the radio refuses to send (RESP_ERR NOT_FOUND: the
   *  contact isn't on the radio; TABLE_FULL: the send failed), and with
   *  RangeError, before sending, unless `opts.timeoutMs` is a number from 0
   *  to 2147483647. */
  async sendBinaryRequest(
    contactKey: string,
    reqData: Buffer,
    opts: repeaterAdmin.BinaryRequestOptions = {},
  ): Promise<Buffer> {
    return repeaterAdmin.sendBinaryReq(this.ctx, contactKey, reqData, opts);
  }

  /** Request a min/max/avg series window from a sensor contact. */
  async repeaterRequestAvgMinMax(
    contactKey: string,
    opts: { startSecsAgo: number; endSecsAgo: number },
  ): Promise<AvgMinMaxResult> {
    return repeaterAdmin.repeaterRequestAvgMinMax(this.ctx, contactKey, opts);
  }

  /** Send a remote CLI command; the reply is routed back by sender prefix.
   *  Pass `{ expectReply: false }` for the commands the firmware never answers
   *  (`reboot`, `poweroff`, `clkreboot`, `start ota`) — those resolve `''` as
   *  soon as the radio confirms the send. `timeoutMs` and `signal` bound the
   *  wait; the defaults are `Models.CLI_REPLY_TIMEOUT_MS` and
   *  `Models.ADMIN_SENT_TIMEOUT_MS`; a `timeoutMs` that is not a number from 0
   *  to 2147483647 rejects with RangeError before sending. A command with a
   *  control character other than tab, LF or CR rejects up front: firmware
   *  ≥ v1.19 drops it unanswered. */
  async repeaterSendCli(contactKey: string, command: string, opts: repeaterAdmin.RepeaterCliOptions = {}): Promise<string> {
    this.assertStarted();
    return repeaterAdmin.repeaterSendCli(this.ctx, contactKey, command, opts);
  }

  /** CMD_SEND_TRACE_PATH — diagnostic trace along a known path. */
  async repeaterTracePath(opts: { tag: number; authCode: number; flags?: number; pathHex: string }): Promise<TraceData> {
    this.assertStarted();
    return repeaterAdmin.repeaterTracePath(this.ctx, opts);
  }

  /** CMD_GET_STATS — local stats for the directly-connected device. */
  async repeaterGetLocalStats(subtype: keyof typeof STATS_TYPE): Promise<LocalStats> {
    return repeaterAdmin.repeaterGetLocalStats(this.ctx, subtype);
  }

  // ---- Telemetry subscriptions -------------------------------------------

  /** Subscribe to telemetry pushes from a repeater (firmware 1.19+) or sensor
   *  (1.18+). Log in first with the read-only role or higher. The node pushes
   *  when a watched value (`opts.minDeltas`) moves by more than its delta,
   *  checked once a minute; each push fires `telemetryPush`. Resolves the
   *  grant (lifetime, scope region). The subscription lasts the granted time
   *  (at most 1 h on a repeater); pass `autoRenew: true` to have the session
   *  re-subscribe before it lapses, otherwise call this again. An app that
   *  serialises its mesh requests behind a lock passes
   *  `autoRenew: { acquire }` (`Features.AutoRenewOptions`) so each renewal
   *  waits for that lock. Either way
   *  `telemetrySubscriptionEnded` fires when the session stops tracking it.
   *
   *  Requests to one node go out one at a time: a call made while another
   *  subscribe, renewal or unsubscribe to that node awaits its reply waits
   *  its turn.
   *
   *  Rejects with RangeError for a lifetime under 1 s, a `replyTimeoutMs`
   *  that isn't a number from 0 to 2147483647, TypeError for an `autoRenew`
   *  object without an `acquire` function, or min deltas the node
   *  would refuse or can't watch (`Protocol.LPP_TYPES_UNWATCHABLE`),
   *  `Errors.TelemetrySubscribeRefusedError` when the node refuses (no scope
   *  region configured), `Errors.TelemetryNoReplyError` when it never answers
   *  (a guest login, a repeater before 1.19, or a lost packet: nothing tells
   *  them apart), the disconnect reason when the link drops first, and,
   *  before sending, `Errors.TelemetryPushesUnsupportedError` when the
   *  companion's firmware ver code is below 14 (before v1.18, which drops
   *  pushes) and an Error when no radio is attached (including after
   *  `stop()`). */
  async subscribeTelemetry(
    contactKey: string,
    opts: telemetrySubscriptions.SubscribeTelemetryOptions,
  ): Promise<TelemetrySubscription> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return telemetrySubscriptions.subscribeTelemetry(this.ctx, contactKey, opts);
  }

  /** Cancel a node's telemetry subscription (REQ_TYPE_UNSUBSCRIBE). Sent even
   *  when the session tracks none, after any request to the node still
   *  awaiting its reply. Once acknowledged, it also ends leases an earlier
   *  connection or process left on the node (see `guardTelemetryPushLeases`).
   *  Rejects with RangeError for a bad `replyTimeoutMs` (as
   *  subscribeTelemetry), with `Errors.TelemetryNoReplyError` when the node
   *  doesn't answer, and with an
   *  Error, before sending, when no radio is attached (including after
   *  `stop()`); an abort before the request goes out changes nothing. */
  async unsubscribeTelemetry(
    contactKey: string,
    opts: telemetrySubscriptions.UnsubscribeTelemetryOptions = {},
  ): Promise<void> {
    if (!this.isCommandable()) throw new Error('no radio attached');
    return telemetrySubscriptions.unsubscribeTelemetry(this.ctx, contactKey, opts);
  }

  /** The live telemetry subscription to `contactKey`, or null. */
  getTelemetrySubscription(contactKey: string): TelemetrySubscription | null {
    return telemetrySubscriptions.getTelemetrySubscription(this.ctx, contactKey);
  }

  /** Every live telemetry subscription. */
  getTelemetrySubscriptions(): TelemetrySubscription[] {
    return telemetrySubscriptions.listTelemetrySubscriptions(this.ctx);
  }

  /** Every push tag a node may still be pushing under: live subscriptions,
   *  leases a subscribe may have started without its grant arriving, and
   *  tags kept guarded after an unsubscribe, a disconnect or
   *  {@link guardTelemetryPushLeases}, each with when its lease ends. A node
   *  keeps its lease (up to 1 h on a repeater) after the app exits, so save
   *  this before exiting and hand it to `guardTelemetryPushLeases` in the
   *  next session. Works with no radio attached, and after `stop()`. */
  getTelemetryPushLeases(): TelemetryPushLease[] {
    return telemetryPushes.listTelemetryPushLeases(this.ctx);
  }

  /** Guard push tags an earlier session handed out (as saved from
   *  {@link getTelemetryPushLeases}), e.g. at startup before logging in: until
   *  each lease ends, plus 5 min, a push under one that the radio reports as
   *  a login reply rejects that login with `Errors.TelemetryPushAsLoginError`
   *  instead of passing as one, as for this session's own tags after a
   *  disconnect. A new subscription never picks one of them as its tag, and
   *  an acknowledged `unsubscribeTelemetry` to the node ends their leases.
   *  Pushes under them are not routed: subscribe again to get
   *  `telemetryPush` events. Leases already over are skipped. Throws
   *  RangeError, applying nothing, when an entry is malformed. Needs no
   *  radio; emits nothing. */
  guardTelemetryPushLeases(leases: Iterable<TelemetryPushLease>): void {
    telemetryPushes.guardTelemetryPushLeases(this.ctx, leases);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wait for `p`, but no longer than `ms`. */
function waitAtMost(p: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]).finally(() =>
    clearTimeout(timer),
  );
}

/** Unwinds a handshake whose connection was torn down while it awaited. */
class HandshakeAbandoned extends Error {
  constructor() {
    super('handshake abandoned: connection torn down');
  }
}
