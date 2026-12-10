import { Buffer } from 'node:buffer';
import { AdminSessionStore } from '../../src/features/adminSessions';
import { createChannelsRuntime } from '../../src/features/channels';
import { createCompanionCliRuntime } from '../../src/features/companionCli';
import { contactByKeyTakesErr, createContactsIterRuntime } from '../../src/features/contacts';
import { createGpsRuntime } from '../../src/features/customVars';
import { createDeviceAdminRuntime } from '../../src/features/deviceAdmin';
import { createDmRuntime } from '../../src/features/directMessages';
import { createDrainRuntime } from '../../src/features/drain';
import type { FeatureContext } from '../../src/features/feature';
import { createPathDiagRuntime } from '../../src/features/pathDiagnostics';
import { PendingChannelSends } from '../../src/features/pendingChannelSends';
import { RecentInboundChannelMessages } from '../../src/features/recentInboundChannelMessages';
import { createAdminCorrRuntime } from '../../src/features/repeaterAdmin';
import { createReplyOrderRuntime, markNextReplyMaybeTaken } from '../../src/features/replyOrder';
import { createTelemetrySubsRuntime } from '../../src/features/telemetryPushes';
import { DmObservations, MeshObservations } from '../../src/model/meshObservations';
import { SessionState } from '../../src/model/state/model';
import type { Contact } from '../../src/model/types';
import { MeshCoreEvents } from '../../src/ports/events';
import { noopLogger } from '../../src/ports/logger';
import { RESP } from '../../src/protocol/codes';

/** 32-byte (64 hex) fixture pubkey; the first 6 bytes (12 hex) are the prefix. */
export const PK = 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899';

export interface FeatureCtxHarness {
  ctx: FeatureContext;
  state: SessionState;
  events: MeshCoreEvents;
  admin: AdminSessionStore;
  writes: Buffer[];
}

/**
 * A full per-session ctx: real MeshCoreEvents + SessionState + AdminSessionStore
 * + rt (every sibling rt factory), capturing writes.
 *
 * `admin` is a real AdminSessionStore unless one is supplied — features that
 * never read `ctx.admin` are unaffected by the difference.
 */
export function makeFeatureCtx(opts: { admin?: AdminSessionStore } = {}): FeatureCtxHarness {
  const state = new SessionState();
  const events = new MeshCoreEvents();
  const admin = opts.admin ?? new AdminSessionStore();
  const writes: Buffer[] = [];
  const ctx: FeatureContext = {
    writeFrame: async (frame: Buffer) => {
      writes.push(frame);
    },
    // As if the radio answered RESP_OK.
    writeAckSink: async (frame: Buffer, onAck?: (ack: { ok: boolean }) => void) => {
      writes.push(frame);
      onAck?.({ ok: true });
    },
    writeExpectingReply: async (frame: Buffer) => {
      writes.push(frame);
    },
    // A bare-ack request (no `expect`) writes and resolves as if the radio
    // answered RESP_OK; typed requests aren't modelled here.
    request: async (frame: Buffer, opts?: { expect?: number }) => {
      if (opts?.expect !== undefined) throw new Error('typed request not modelled in these tests');
      writes.push(frame);
      return Buffer.alloc(0);
    },
    requestOrNull: async () => null,
    requestOrError: async () => {
      throw new Error('requestOrError not used in these tests');
    },
    // The session's marking, over the queues this ctx has: no ack FIFO here.
    noteReplyDropped: (code: number, errorCode?: number) => {
      const lookups = contactByKeyTakesErr(errorCode) ? ctx.rt.contactsIter.pendingContactByKey : [];
      if (code === RESP.SENT) markNextReplyMaybeTaken(ctx.rt.adminCorr.adminSentQueue, ctx.rt.dm.dmSendQueue);
      else if (code === RESP.ERR) {
        markNextReplyMaybeTaken(ctx.rt.adminCorr.adminSentQueue, ctx.rt.dm.dmSendQueue, lookups);
      }
    },
    events,
    state,
    log: noopLogger,
    admin,
    rt: {
      link: { firmwareVerCode: 0, generation: 0, companionCliProbe: null, companionCliProbeWait: null },
      meshObs: new MeshObservations(),
      dmObs: new DmObservations(),
      pendingChannelSends: new PendingChannelSends(),
      recentInboundChannelMsgs: new RecentInboundChannelMessages(),
      deviceAdmin: createDeviceAdminRuntime(),
      drain: createDrainRuntime(),
      channels: createChannelsRuntime(),
      contactsIter: createContactsIterRuntime(),
      pathDisc: createPathDiagRuntime(),
      dm: createDmRuntime(),
      telemetrySubs: createTelemetrySubsRuntime(),
      adminCorr: createAdminCorrRuntime(),
      replyOrder: createReplyOrderRuntime(),
      companionCli: createCompanionCliRuntime(),
      gps: createGpsRuntime(),
    },
    getTransportState: () => 'connected',
    contactsSync: () => {},
    withContactRecordLock: (_contactKey, fn) => fn(),
  };
  return { ctx, state, events, admin, writes };
}

/** Upsert the fixture contact (a chat peer) into `state` and return it. */
export function addContact(state: SessionState, overrides: Partial<Contact> = {}): Contact {
  const contact: Contact = {
    key: `c:${PK}`,
    publicKeyHex: PK,
    name: 'Bob',
    kind: 'chat',
    ...overrides,
  };
  state.upsertContact(contact);
  return contact;
}
