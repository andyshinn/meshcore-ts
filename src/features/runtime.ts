import { DmObservations, MeshObservations } from '../model/meshObservations';
import { type ChannelsRuntime, createChannelsRuntime } from './channels';
import { type CompanionCliLevel, type CompanionCliRuntime, createCompanionCliRuntime } from './companionCli';
import { type ContactsIterRuntime, createContactsIterRuntime } from './contacts';
import { createGpsRuntime, type GpsRuntime } from './customVars';
import { createDeviceAdminRuntime, type DeviceAdminRuntime } from './deviceAdmin';
import { createDmRuntime, type DmRuntime } from './directMessages';
import { createDrainRuntime, type DrainRuntime } from './drain';
import { createPathDiagRuntime, type PathDiagRuntime } from './pathDiagnostics';
import { PendingChannelSends } from './pendingChannelSends';
import { RecentInboundChannelMessages } from './recentInboundChannelMessages';
import { type AdminCorrRuntime, createAdminCorrRuntime } from './repeaterAdmin';
import { createReplyOrderRuntime, type ReplyOrderRuntime } from './replyOrder';
import { createTelemetrySubsRuntime, type TelemetrySubsRuntime } from './telemetryPushes';

/** What the radio has reported on the current connection. Unlike the session
 *  model (`state.getDeviceInfo()`), which keeps the last values across a
 *  reconnect for display, this resets when the link drops, so command gating
 *  never uses a previous connection's (possibly since-upgraded) firmware. */
export interface LinkRuntime {
  /** FIRMWARE_VER_CODE from a RESP_DEVICE_INFO received on this connection;
   *  0 until one arrives. */
  firmwareVerCode: number;
  /** Bumped each time the link drops, so a call can tell it is still on the
   *  connection it started on. */
  generation: number;
  /** The `get ble.name` probe that tells companion CLI 1.18 from 1.19 on this
   *  connection (see `probeCompanionCli`), in flight or answered; null until
   *  one is sent, after one fails, and after the link drops. */
  companionCliProbe: Promise<CompanionCliLevel | undefined> | null;
  /** That probe while it awaits its reply: `seq` is its write-order stamp,
   *  and `abort` gives up the reply and frees its slots. The session calls it
   *  once a command written after the probe is answered (the radio answers in
   *  order, so the probe's reply was lost). Null otherwise. */
  companionCliProbeWait: { seq: number; abort: (reason: Error) => void } | null;
}

/** Per-session mutable state, replacing every former module-level global. */
export interface SessionRuntime {
  link: LinkRuntime;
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
  telemetrySubs: TelemetrySubsRuntime;
  companionCli: CompanionCliRuntime;
  gps: GpsRuntime;
}

/** Build a fresh runtime bundle for one session — every feature's per-session
 *  mutable state in one place, so nothing leaks across session instances. */
export function createSessionRuntime(): SessionRuntime {
  return {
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
    adminCorr: createAdminCorrRuntime(),
    replyOrder: createReplyOrderRuntime(),
    telemetrySubs: createTelemetrySubsRuntime(),
    companionCli: createCompanionCliRuntime(),
    gps: createGpsRuntime(),
  };
}
