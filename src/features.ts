// Feature framework contracts + the bounded set of feature types that appear in
// MeshCoreSession's public method signatures (the `Features` namespace), plus
// the few helpers callers need to use those methods well (channel and DM text budgets).
// Internal wiring (FeatureRegistry, encoders, runtime stores) stays internal.

export type { AdminMode } from './features/adminSessions';
export type { AutoAddFlagsInput } from './features/autoAdd';
export type { SendChannelTextResult } from './features/channelMessages';
export { channelMessageId, channelTextBudget, MAX_CHANNEL_TEXT_BYTES } from './features/channelMessages';
export type {
  CompanionCliLevel,
  CompanionGpsFix,
  CompanionGpsFixStats,
  CompanionGpsStatus,
  LocalCliOptions,
  SetBleNameResult,
} from './features/companionCli';
export {
  LOCAL_CLI_MAX_COMMAND_BYTES,
  LOCAL_CLI_TAG_QUARANTINE_MS,
  LOCAL_CLI_UNKNOWN_COMMAND,
  MAX_COMPANION_BLE_NAME_BYTES,
} from './features/companionCli';
export { MAX_DM_TEXT_BYTES } from './features/directMessages';
export type { AckResult, ContactsSyncSignal, Feature, FeatureContext } from './features/feature';
export type { DefaultFloodScope, FloodScopeInput } from './features/floodScope';
export type { RepeatFreqRange } from './features/misc';
export type { AdvertPath, DiscoveredPath } from './features/pathDiagnostics';
export type {
  BinaryRequestOptions,
  RepeaterCliOptions,
  RepeaterReachMode,
  RequestSentInfo,
} from './features/repeaterAdmin';
export type { SelfInfo } from './features/selfInfo';
export type {
  AutoRenewOptions,
  SubscribeTelemetryOptions,
  UnsubscribeTelemetryOptions,
} from './features/telemetrySubscriptions';
export type { TuningParams } from './features/tuning';
