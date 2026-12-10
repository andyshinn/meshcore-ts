import { Buffer } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GpsConfig } from '../../src/model/types';
import type { LoopbackTransport } from '../../src/ports/transport';
import { CMD, RESP } from '../../src/protocol/codes';
import { MeshCoreSession } from '../../src/session/session';
import { deliver, makeSession } from '../support/harness';

// Every GPS operation (the companion CLI's `gps on|off|period`,
// CMD_SET_CUSTOM_VAR gps / gps_interval, CMD_GET_CUSTOM_VARS) runs one at a
// time: each writes, gets its reply and updates GpsConfig before the next one
// writes. Without that, two in flight could have their replies land in one
// transport read and their GpsConfig updates run in the wrong order (#127).

describe('GPS operations are queued', () => {
  let session: MeshCoreSession;
  let transport: LoopbackTransport;
  let emitted: GpsConfig[];

  beforeEach(() => {
    vi.useFakeTimers();
    // Skip the connect handshake: its own requests would queue ahead.
    vi.spyOn(MeshCoreSession.prototype as unknown as { handshake: () => Promise<void> }, 'handshake').mockResolvedValue(
      undefined,
    );
    ({ session, transport } = makeSession());
    transport.setState('connected');
    emitted = [];
    session.events.on('gpsConfig', (cfg) => emitted.push(cfg));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const sentCodes = () => transport.sent.map((f) => f[0]);

  /** Answer the last CLI command sent, reflecting its `XX|` tag. */
  function answerCli(reply: string): void {
    const sent = Buffer.from(transport.sent.at(-1) as Uint8Array);
    expect(sent[0]).toBe(CMD.RUN_CLI_COMMAND);
    const tag = sent.subarray(1, 4).toString('utf8');
    deliver(transport, Buffer.concat([Buffer.from([RESP.CLI_REPLY]), Buffer.from(tag + reply, 'utf8')]));
  }

  it('a custom-var gps write sent after a CLI gps on waits for it, so GpsConfig ends as the radio does', async () => {
    const cli = session.setCompanionGpsEnabled(true);
    const customVar = session.setCustomVar('gps', '0');
    await vi.advanceTimersByTimeAsync(0);
    // Only the CLI command is on the wire: the custom-var write waits its turn.
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND]);

    answerCli('OK');
    await vi.advanceTimersByTimeAsync(0);
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND, CMD.SET_CUSTOM_VAR]);
    expect(Buffer.from(transport.sent[1]).subarray(1).toString('utf8')).toBe('gps:0');
    deliver(transport, Buffer.from([RESP.OK]));

    await expect(cli).resolves.toBeUndefined();
    await expect(customVar).resolves.toBe(true);
    expect(session.state.getGpsConfig()).toEqual({ enabled: false, intervalSec: 300 });
    expect(emitted).toEqual([
      { enabled: true, intervalSec: 300 },
      { enabled: false, intervalSec: 300 },
    ]);
  });

  it('a custom-vars read waits for a CLI gps write, and its later value wins', async () => {
    const cli = session.setCompanionGpsPeriod(600);
    const read = session.requestCustomVars();
    await vi.advanceTimersByTimeAsync(0);
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND]);

    answerCli('OK');
    await vi.advanceTimersByTimeAsync(0);
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND, CMD.GET_CUSTOM_VAR]);
    // GPS turned off on the radio itself in between.
    deliver(transport, Buffer.concat([Buffer.from([RESP.CUSTOM_VARS]), Buffer.from('gps:0', 'utf8')]));

    await cli;
    await expect(read).resolves.toEqual({ gps: '0' });
    expect(session.state.getGpsConfig().enabled).toBe(false);
    expect(emitted.map((c) => c.enabled)).toEqual([true, false]);
  });

  it('setGpsConfig waits for a CLI gps write', async () => {
    const cli = session.setCompanionGpsEnabled(true);
    const cfg = session.setGpsConfig({ enabled: false, intervalSec: 120 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND]);

    answerCli('OK');
    await vi.advanceTimersByTimeAsync(0);
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND, CMD.SET_CUSTOM_VAR]);
    deliver(transport, Buffer.from([RESP.OK])); // gps:0
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND, CMD.SET_CUSTOM_VAR, CMD.SET_CUSTOM_VAR]);
    deliver(transport, Buffer.from([RESP.OK])); // gps_interval:120

    await cli;
    await expect(cfg).resolves.toBe(true);
    expect(session.state.getGpsConfig()).toEqual({ enabled: false, intervalSec: 120 });
  });

  it('a GPS call queued behind one whose link dropped sends nothing', async () => {
    const cli = session.setCompanionGpsEnabled(true).catch((e: unknown) => e);
    const customVar = session.setCustomVar('gps', '0');
    const read = session.requestCustomVars().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND]);

    transport.setState('idle');
    expect(await cli).toBeInstanceOf(Error);
    await expect(customVar).resolves.toBe(false);
    expect(await read).toEqual(new Error('the connection closed before the request was sent'));
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND]);
    expect(emitted).toEqual([]);
  });

  it('a settings poll tick waits for a CLI gps write', async () => {
    const stop = session.watchRadioSettings({ intervalMs: 10_000 });
    await vi.advanceTimersByTimeAsync(9_000);
    const cli = session.setCompanionGpsEnabled(true);
    await vi.advanceTimersByTimeAsync(1_000); // the tick fires
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND]);

    answerCli('OK');
    await vi.advanceTimersByTimeAsync(0);
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND, CMD.GET_CUSTOM_VAR]);
    deliver(transport, Buffer.concat([Buffer.from([RESP.CUSTOM_VARS]), Buffer.from('gps:1', 'utf8')]));
    await cli;
    await vi.advanceTimersByTimeAsync(0);
    stop();
    expect(session.state.getGpsConfig().enabled).toBe(true);
    expect(emitted.map((c) => c.enabled)).toEqual([true]);
  });

  it('a queued poll tick sends nothing once the last subscriber stopped', async () => {
    const stop = session.watchRadioSettings({ intervalMs: 10_000 });
    await vi.advanceTimersByTimeAsync(9_000);
    const cli = session.setCompanionGpsEnabled(true);
    await vi.advanceTimersByTimeAsync(1_000); // the tick queues behind the CLI write
    stop();
    answerCli('OK');
    await cli;
    await vi.advanceTimersByTimeAsync(0);
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND]);
  });

  it("a GPS write stuck in the transport doesn't hold up the next connection's", async () => {
    // The first write never settles.
    const send = transport.send.bind(transport);
    vi.spyOn(transport, 'send').mockImplementationOnce(() => new Promise<void>(() => {}));
    const stuck = session.setCustomVar('gps', '0');
    const queued = session.setCompanionGpsPeriod(60).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.send).toHaveBeenCalledTimes(1);

    transport.setState('idle');
    // Released by the teardown: fails without writing.
    expect(await queued).toEqual(new Error('the connection closed before the command was sent'));
    transport.setState('connected');
    vi.mocked(transport.send).mockImplementation(send);

    const cli = session.setCompanionGpsEnabled(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND]);
    answerCli('OK');
    await cli;
    expect(session.state.getGpsConfig().enabled).toBe(true);
    void stuck;
  });

  it('a GPS write started from inside another (a synchronous send) still waits its turn', async () => {
    const send = transport.send.bind(transport);
    let inner: Promise<boolean> | undefined;
    vi.spyOn(transport, 'send').mockImplementation((bytes) => {
      inner ??= session.setCustomVar('gps', '0');
      return send(bytes);
    });
    const cli = session.setCompanionGpsEnabled(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND]);

    answerCli('OK');
    await vi.advanceTimersByTimeAsync(0);
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND, CMD.SET_CUSTOM_VAR]);
    deliver(transport, Buffer.from([RESP.OK]));
    await cli;
    await expect(inner).resolves.toBe(true);
    expect(session.state.getGpsConfig().enabled).toBe(false);
  });

  it("setGpsConfig acked as the link drops doesn't fold or write the interval on the next connection", async () => {
    const cfg = session.setGpsConfig({ enabled: true, intervalSec: 120 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sentCodes()).toEqual([CMD.SET_CUSTOM_VAR]);
    deliver(transport, Buffer.from([RESP.OK])); // gps:1 accepted
    transport.setState('idle');
    transport.setState('connected');
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(cfg).resolves.toBe(true);
    expect(sentCodes()).toEqual([CMD.SET_CUSTOM_VAR]);
    expect(emitted).toEqual([]);
  });

  it("setGpsConfig's interval acked as the link drops isn't folded", async () => {
    const cfg = session.setGpsConfig({ enabled: true, intervalSec: 120 });
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, Buffer.from([RESP.OK])); // gps:1
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sentCodes()).toEqual([CMD.SET_CUSTOM_VAR, CMD.SET_CUSTOM_VAR]);
    deliver(transport, Buffer.from([RESP.OK])); // gps_interval:120
    transport.setState('idle');
    transport.setState('connected');
    await expect(cfg).resolves.toBe(true);
    expect(emitted).toEqual([{ enabled: true, intervalSec: 300 }]);
    expect(session.state.getGpsConfig().intervalSec).toBe(300);
  });

  it("setCustomVar('gps') acked as the link drops doesn't fold", async () => {
    const write = session.setCustomVar('gps', '1');
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, Buffer.from([RESP.OK]));
    transport.setState('idle');
    await expect(write).resolves.toBe(true);
    expect(emitted).toEqual([]);
  });

  it('a non-GPS custom var is not queued', async () => {
    const cli = session.setCompanionGpsEnabled(true);
    const other = session.setCustomVar('env', '1');
    await vi.advanceTimersByTimeAsync(0);
    // Both on the wire at once; answer in write order.
    expect(sentCodes()).toEqual([CMD.RUN_CLI_COMMAND, CMD.SET_CUSTOM_VAR]);
    const cliSent = Buffer.from(transport.sent[0]);
    deliver(
      transport,
      Buffer.concat([Buffer.from([RESP.CLI_REPLY]), Buffer.from(`${cliSent.subarray(1, 4).toString('utf8')}OK`, 'utf8')]),
    );
    deliver(transport, Buffer.from([RESP.OK]));
    await cli;
    await expect(other).resolves.toBe(true);
  });
});
