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
    expect(pkg.Protocol.ERR_EVENT).toEqual({ FULL: 1, CAD_TIMEOUT: 2, STARTRX_TIMEOUT: 4, DIAG1: 256 });
    expect(pkg.Transports.Serial).toBeTypeOf('function');
    expect(pkg.Transports.Loopback).toBeTypeOf('function');
    expect(pkg.Ports.noopLogger).toBeDefined();
    expect(pkg.Features.MAX_CHANNEL_TEXT_BYTES).toBe(160);
    expect(pkg.Features.channelTextBudget('Node')).toBe(154);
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

  it('exposes the companion CLI surface', () => {
    expect(pkg.Protocol.CMD.RUN_CLI_COMMAND).toBe(0x42);
    expect(pkg.Protocol.RESP.CLI_REPLY).toBe(0x1d);
    expect(pkg.Errors.CompanionCliError).toBeTypeOf('function');
    expect(pkg.Features.MAX_COMPANION_CLI_COMMAND_BYTES).toBe(172);
    expect(pkg.Features.MAX_COMPANION_BLE_NAME_BYTES).toBe(31);
    const proto = pkg.MeshCoreSession.prototype as unknown as Record<string, unknown>;
    for (const m of [
      'runCompanionCli',
      'getCompanionTzOffset',
      'setCompanionTzOffset',
      'getCompanionBleName',
      'setCompanionBleName',
      'getCompanionAdcMultiplier',
      'setCompanionAdcMultiplier',
      'getCompanionBuzzer',
      'setCompanionBuzzer',
      'getCompanionGpsStatus',
      'setCompanionGpsEnabled',
      'getCompanionGpsPeriod',
      'setCompanionGpsPeriod',
      'getCompanionGpsFirstFixTimeout',
      'setCompanionGpsFirstFixTimeout',
      'getCompanionGpsFix',
      'companionGpsOnce',
      'companionGpsSync',
      'getCompanionGpsFixStats',
      'getCompanionGpsDiag',
    ]) {
      expect(proto[m], m).toBeTypeOf('function');
    }
  });

  it('exposes the telemetry subscription surface', () => {
    expect(pkg.Protocol.REQ_TYPE.SUBSCRIBE).toBe(0x08);
    expect(pkg.Protocol.REQ_TYPE.UNSUBSCRIBE).toBe(0x09);
    expect(pkg.Protocol.LPP_TYPE.GPS).toBe(136);
    expect(pkg.Protocol.TELEM_SUBSCRIBE_MAX_SECS).toBe(3600);
    expect(pkg.Protocol.TELEM_MIN_DELTAS_MAX_BYTES).toBe(14);
    expect(pkg.Protocol.encodeTelemetryMinDeltas).toBeTypeOf('function');
    expect(pkg.Protocol.buildSubscribeReqData).toBeTypeOf('function');
    expect(pkg.Protocol.buildUnsubscribeReqData).toBeTypeOf('function');
    expect(pkg.Protocol.parseSubscribeReply).toBeTypeOf('function');
    expect(pkg.Protocol.parseTelemetryPush).toBeTypeOf('function');
    expect(pkg.Models.TELEMETRY_PUSH_GRACE_MS).toBe(60_000);
    expect(pkg.Ports.EventName.TELEMETRY_PUSH).toBe('telemetryPush');
    expect(pkg.Ports.EventName.TELEMETRY_SUBSCRIPTION_ENDED).toBe('telemetrySubscriptionEnded');
    expect(pkg.MeshCoreSession.prototype.subscribeTelemetry).toBeTypeOf('function');
    expect(pkg.MeshCoreSession.prototype.unsubscribeTelemetry).toBeTypeOf('function');
    const opts: import('../src/index').Features.SubscribeTelemetryOptions = {
      minDeltas: [{ channel: 1, type: pkg.Protocol.LPP_TYPE.VOLTAGE, minDelta: 0.05 }],
    };
    const sub: import('../src/index').Models.TelemetrySubscription | null = null;
    expect([opts, sub]).toBeDefined();
  });

  it('registers the CLI event names', () => {
    expect(pkg.Ports.EventName.CLI_SEND_STATE).toBe('cliSendState');
    expect(pkg.Ports.EventName.CLI_UNMATCHED).toBe('cliUnmatched');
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
});

describe('package exports map — single entry, no wildcard', () => {
  it('declares exactly the "." entry and keeps sideEffects false', () => {
    const meta = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(Object.keys(meta.exports)).toEqual(['.']);
    expect(JSON.stringify(meta.exports)).not.toContain('*');
    expect(meta.sideEffects).toBe(false);
  });
});
