import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as pkg from '../src/index';

describe('public surface — top-level', () => {
  it('exposes only the essentials + namespaces, with no leakage', () => {
    // Every namespace has runtime members and must be present.
    const allowed = ['Errors', 'Features', 'MeshCoreSession', 'Models', 'Ports', 'Protocol', 'Transports', 'VERSION'];
    const required = allowed;
    const keys = Object.keys(pkg);
    for (const k of keys) expect(allowed).toContain(k); // no internal leakage
    for (const r of required) expect(keys).toContain(r);
    // Internals stay out of the top level.
    expect(keys).not.toContain('ProtocolError');
    expect(keys).not.toContain('SerialTransport');
    expect(keys).not.toContain('LoopbackTransport');
  });

  it('top-level values are the three essentials', () => {
    expect(pkg.MeshCoreSession).toBeTypeOf('function');
    expect(pkg.VERSION).toBeTypeOf('string');
  });

  it('namespaces expose representative members', () => {
    expect(pkg.Models.DEFAULT_RADIO_SETTINGS).toBeDefined();
    expect(pkg.Errors.ProtocolError).toBeTypeOf('function');
    expect(pkg.Protocol.BufferReader).toBeTypeOf('function');
    expect(pkg.Protocol.CMD).toBeDefined();
    expect(pkg.Protocol.RESP).toBeDefined();
    expect(pkg.Transports.Serial).toBeTypeOf('function');
    expect(pkg.Transports.Loopback).toBeTypeOf('function');
    expect(pkg.Ports.noopLogger).toBeDefined();
    expect(pkg.Features.MAX_CHANNEL_TEXT_BYTES).toBe(160);
    expect(pkg.Features.channelTextBudget('Node')).toBe(154);
    expect(pkg.Features.channelMessageId('ch:Public', 1, 'Node: hi')).toMatch(/^chmsg2-ch:Public-1-[0-9a-f]{12}$/);
    expect(pkg.Features.MAX_DM_TEXT_BYTES).toBe(160);
    // Named-constant maps reachable via their namespaces.
    expect(pkg.Protocol.PayloadKind.GRP_TXT).toBe('grpTxt');
    expect(pkg.Ports.EventName.RAW_PACKET).toBe('rawPacket');
  });

  it('exposes the admin/CLI timeout defaults on Models', () => {
    expect(pkg.Models.CLI_REPLY_TIMEOUT_MS).toBe(30_000);
    expect(pkg.Models.ADMIN_SENT_TIMEOUT_MS).toBe(5_000);
    expect(pkg.Models.ADMIN_REPLY_TIMEOUT_MS).toBe(20_000);
  });

  it('exposes telemetry subscriptions', () => {
    expect(pkg.Ports.EventName.TELEMETRY_PUSH).toBe('telemetryPush');
    expect(pkg.Ports.EventName.TELEMETRY_SUBSCRIPTION_ENDED).toBe('telemetrySubscriptionEnded');
    expect(pkg.Errors.TelemetrySubscribeRefusedError).toBeTypeOf('function');
    expect(pkg.Errors.TelemetryPushAsLoginError).toBeTypeOf('function');
    expect(pkg.Errors.TelemetryPushesUnsupportedError).toBeTypeOf('function');
    expect(pkg.Errors.TelemetryNoReplyError).toBeTypeOf('function');
    expect(pkg.Protocol.LPP_TYPES_UNWATCHABLE.has(pkg.Protocol.LPP_TYPE.RELATIVE_HUMIDITY)).toBe(true);
    expect(pkg.Protocol.REQ_TYPE.SUBSCRIBE).toBe(0x08);
    expect(pkg.Protocol.buildSubscribeReqData).toBeTypeOf('function');
    expect(pkg.Protocol.TELEM_SUBSCRIBE_MAX_SECS).toBe(3600);
    expect(pkg.MeshCoreSession.prototype.subscribeTelemetry).toBeTypeOf('function');
  });

  it('exposes the companion CLI helpers, CLI tag quarantine and ERR_EVENT', () => {
    expect(pkg.Errors.CompanionCliError).toBeTypeOf('function');
    expect(pkg.Features.MAX_COMPANION_BLE_NAME_BYTES).toBe(31);
    expect(pkg.Features.LOCAL_CLI_TAG_QUARANTINE_MS).toBe(300_000);
    expect(pkg.Protocol.ERR_EVENT.DIAG1).toBe(0x100);
    expect(pkg.MeshCoreSession.prototype.getCompanionTzOffset).toBeTypeOf('function');
    const status: import('../src/index').Features.CompanionGpsStatus = { enabled: false, periodSec: 0 };
    const fix: import('../src/index').Features.CompanionGpsFix = { current: false };
    const stats: import('../src/index').Features.CompanionGpsFixStats = { consecutiveFixes: 0, consecutiveMisses: 0 };
    const ble: import('../src/index').Features.SetBleNameResult = { name: 'x', rebootRequired: true };
    expect([status, fix, stats, ble]).toHaveLength(4);
  });

  it('registers the CLI event names', () => {
    expect(pkg.Ports.EventName.CLI_SEND_STATE).toBe('cliSendState');
    expect(pkg.Ports.EventName.CLI_UNMATCHED).toBe('cliUnmatched');
    expect(pkg.Ports.EventName.CLI_COMMAND_RECEIVED).toBe('cliCommandReceived');
    expect(pkg.Protocol.TXT_TYPE.CLI_COMMAND).toBe(3);
  });

  it('registers the contact delta + sync event names', () => {
    expect(pkg.Ports.EventName.CONTACT_UPSERTED).toBe('contactUpserted');
    expect(pkg.Ports.EventName.CONTACT_REMOVED).toBe('contactRemoved');
    expect(pkg.Ports.EventName.CONTACTS_SYNCED).toBe('contactsSynced');
  });

  it('exposes ContactsSyncedSummary on Models', () => {
    const summary: import('../src/index').Models.ContactsSyncedSummary = {
      count: 3,
      mostRecentLastmod: null,
    };
    expect(summary.count).toBe(3);
  });

  it('Features types are reachable at compile time', () => {
    const _check: import('../src/index').Features.SelfInfo | undefined = undefined;
    expect(_check).toBeUndefined();
  });

  it('Features carries the telemetry subscription option types', () => {
    const sub: import('../src/index').Features.SubscribeTelemetryOptions = { minDeltas: [], autoRenew: true };
    const unsub: import('../src/index').Features.UnsubscribeTelemetryOptions = { replyTimeoutMs: 1 };
    expect([sub.autoRenew, unsub.replyTimeoutMs]).toEqual([true, 1]);
  });
});

describe('package exports map — single entry, no wildcard', () => {
  it('declares exactly the "." entry and keeps sideEffects false', () => {
    const meta = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(Object.keys(meta.exports)).toEqual(['.']);
    expect(JSON.stringify(meta.exports)).not.toContain('*');
    expect(meta.sideEffects).toBe(false);
  });
});
