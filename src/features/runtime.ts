import { DmObservations, MeshObservations } from '../model/meshObservations';
import { type ChannelsRuntime, createChannelsRuntime } from './channels';
import { type CompanionCliRuntime, createCompanionCliRuntime } from './companionCli';
import { type ContactsIterRuntime, createContactsIterRuntime } from './contacts';
import { createDeviceAdminRuntime, type DeviceAdminRuntime } from './deviceAdmin';
import { createDmRuntime, type DmRuntime } from './directMessages';
import { createDrainRuntime, type DrainRuntime } from './drain';
import { createPathDiagRuntime, type PathDiagRuntime } from './pathDiagnostics';
import { PendingChannelSends } from './pendingChannelSends';
import { RecentInboundChannelMessages } from './recentInboundChannelMessages';
import { type AdminCorrRuntime, createAdminCorrRuntime } from './repeaterAdmin';
import { createReplyOrderRuntime, type ReplyOrderRuntime } from './replyOrder';
import { createTelemetrySubsRuntime, type TelemetrySubsRuntime } from './telemetrySubscriptions';

/** Per-session mutable state, replacing every former module-level global. */
export interface SessionRuntime {
  meshObs: MeshObservations;
  dmObs: DmObservations;
  pendingChannelSends: PendingChannelSends;
  recentInboundChannelMsgs: RecentInboundChannelMessages;
  deviceAdmin: DeviceAdminRuntime;
  drain: DrainRuntime;
  channels: ChannelsRuntime;
  contactsIter: ContactsIterRuntime;
  pathDisc: PathDiagRuntime;
  dm: DmRuntime;
  adminCorr: AdminCorrRuntime;
  replyOrder: ReplyOrderRuntime;
  telemSubs: TelemetrySubsRuntime;
  companionCli: CompanionCliRuntime;
}

/** Build a fresh runtime bundle for one session — every feature's per-session
 *  mutable state in one place, so nothing leaks across session instances. */
export function createSessionRuntime(): SessionRuntime {
  return {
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
    adminCorr: createAdminCorrRuntime(),
    replyOrder: createReplyOrderRuntime(),
    telemSubs: createTelemetrySubsRuntime(),
    companionCli: createCompanionCliRuntime(),
  };
}
