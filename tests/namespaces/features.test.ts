// tests/namespaces/features.test.ts
// NOTE: a *value* import (not `import type`), so the module resolves at runtime.
// The barrel is mostly types; the per-type checks are enforced by `tsc`
// (Step 5), since each `Features.X` reference errors if X is not exported.
import { describe, expect, expectTypeOf, it } from 'vitest';
import * as Features from '../../src/features';

describe('Features namespace barrel', () => {
  it('loads as a namespace object', () => {
    expect(Features).toBeTypeOf('object');
  });

  it('exposes only the channel id/text budget and local CLI helpers as values', () => {
    expect(Object.keys(Features).sort()).toEqual([
      'LOCAL_CLI_MAX_COMMAND_BYTES',
      'LOCAL_CLI_TAG_QUARANTINE_MS',
      'LOCAL_CLI_UNKNOWN_COMMAND',
      'MAX_CHANNEL_TEXT_BYTES',
      'MAX_COMPANION_BLE_NAME_BYTES',
      'MAX_DM_TEXT_BYTES',
      'channelMessageId',
      'channelTextBudget',
    ]);
    expect(Features.LOCAL_CLI_MAX_COMMAND_BYTES).toBe(172);
    expect(Features.LOCAL_CLI_UNKNOWN_COMMAND).toBe('Unknown command');
    expect(Features.LOCAL_CLI_TAG_QUARANTINE_MS).toBe(300_000);
    expect(Features.MAX_COMPANION_BLE_NAME_BYTES).toBe(31);
    expect(Features.MAX_DM_TEXT_BYTES).toBe(160);
    expect(Features.MAX_CHANNEL_TEXT_BYTES).toBe(160);
    expect(Features.channelTextBudget).toBeTypeOf('function');
    expect(Features.channelMessageId).toBeTypeOf('function');
  });

  it('exposes the bounded public feature types (enforced by tsc)', () => {
    // Extension contracts.
    expectTypeOf<Features.Feature>().not.toBeNever();
    expectTypeOf<Features.FeatureContext>().not.toBeNever();
    expectTypeOf<Features.ContactsSyncSignal>().not.toBeNever();
    // Public feature types reached by MeshCoreSession's public methods.
    expectTypeOf<Features.SelfInfo>().not.toBeNever();
    expectTypeOf<Features.TuningParams>().not.toBeNever();
    expectTypeOf<Features.AutoAddFlagsInput>().not.toBeNever();
    expectTypeOf<Features.AdminMode>().not.toBeNever();
    expectTypeOf<Features.RepeaterReachMode>().not.toBeNever();
    expectTypeOf<Features.DefaultFloodScope>().not.toBeNever();
    expectTypeOf<Features.FloodScopeInput>().not.toBeNever();
    expectTypeOf<Features.RepeatFreqRange>().not.toBeNever();
    expectTypeOf<Features.AdvertPath>().not.toBeNever();
    expectTypeOf<Features.DiscoveredPath>().not.toBeNever();
    expectTypeOf<Features.SendChannelTextResult>().not.toBeNever();
    expectTypeOf<Features.LocalCliOptions>().not.toBeNever();
  });
});
