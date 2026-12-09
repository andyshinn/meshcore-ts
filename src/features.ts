// Feature framework contracts + the bounded set of feature types that appear in
// MeshCoreSession's public method signatures (the `Features` namespace), plus
// the few helpers callers need to use those methods well (channel and DM text budgets).
// Internal wiring (FeatureRegistry, encoders, runtime stores) stays internal.

export type { AdminMode } from './features/adminSessions';
export type { AutoAddFlagsInput } from './features/autoAdd';
export type { SendChannelTextResult } from './features/channelMessages';
export { channelTextBudget, MAX_CHANNEL_TEXT_BYTES } from './features/channelMessages';
export type { CompanionGpsFix, CompanionGpsFixStats, CompanionGpsStatus, SetBleNameResult } from './features/companionCli';
export {
  COMPANION_CLI_TAG_QUARANTINE_MS,
  MAX_COMPANION_BLE_NAME_BYTES,
  MAX_COMPANION_CLI_COMMAND_BYTES,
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
  SubscribeTelemetryOptions,
  SubscribeTelemetryResult,
  UnsubscribeTelemetryOptions,
} from './features/repeaterAdmin';
export type { SelfInfo } from './features/selfInfo';
export { PUSH_TAG_MIN_CLOCK_DISTANCE } from './features/telemetrySubscriptions';
export type { TuningParams } from './features/tuning';
