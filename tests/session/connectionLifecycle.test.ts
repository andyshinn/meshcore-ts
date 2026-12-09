import { Buffer } from 'node:buffer';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { MeshCoreSession, Transports } from '../../src/index.js';

/** Opcodes actually written to the transport, in send order. The handshake
 *  writes frames of its own, so every assertion below names the opcode it wants
 *  rather than counting frames — a count alone is satisfied by the handshake. */
const opcodes = (t: Transports.Loopback): number[] => Array.from(t.sent, (f) => f[0] as number);

const CMD_SET_ADVERT_NAME = 0x08;
const CMD_SET_ADVERT_LATLON = 0x0e;
const CMD_REBOOT = 0x13;
const CMD_GET_CUSTOM_VAR = 0x28;
const CMD_DEVICE_QUERY = 0x16;
const RESP_OK = '00';
const LIVENESS_POLL_MS = 60_000;

/** The handshake opens with exactly one DEVICE_QUERY and the liveness poll adds
 *  one per tick, so counting them tells a doubled connect branch from a clean one. */
const deviceQueries = (t: Transports.Loopback): number => t.sent.filter((f) => f[0] === CMD_DEVICE_QUERY).length;

/**
 * A session started against a transport that is ALREADY connected and that
 * never announces the connect itself. That is the BLE shape: createBleTransport
 * initialises `state` to 'connected' and its `watchState` hook is optional, so a
 * consumer that omits it gets no announcement at all and the deferred drive in
 * `start()` is the only thing that ever moves the session's edge latch.
 */
function startAlreadyConnected(): { session: MeshCoreSession; transport: Transports.Loopback } {
  const transport = new Transports.Loopback();
  transport.setState('connected');
  const session = new MeshCoreSession({ transport });
  session.start();
  onTestFinished(() => session.stop());
  return { session, transport };
}

// Regression: start() used to set `connected` synchronously. Deferring the
// already-connected drive to a microtask left the latch false for one tick, and
// eleven public commands gated on that latch — so `start()` followed by an
// awaited command in the SAME TICK returned early without ever writing a frame.
// start() is synchronous and non-awaitable, so that is the natural call shape.
describe('commands issued in the same tick as start()', () => {
  it('writes setAdvertName to the transport', async () => {
    const { session, transport } = startAlreadyConnected();

    const pending = session.setAdvertName('node-1');
    // The frame must already be on the wire before anything acks it; the ack
    // only unblocks the awaiter.
    await Promise.resolve();
    expect(opcodes(transport)).toContain(CMD_SET_ADVERT_NAME);

    transport.receiveHex(RESP_OK);
    expect(await pending).toBe(true);
  });

  it('writes setAdvertLatLon to the transport', async () => {
    const { session, transport } = startAlreadyConnected();

    const pending = session.setAdvertLatLon(37.7749, -122.4194);
    await Promise.resolve();
    expect(opcodes(transport)).toContain(CMD_SET_ADVERT_LATLON);

    transport.receiveHex(RESP_OK);
    expect(await pending).toBe(true);
  });

  it('writes reboot to the transport', async () => {
    const { session, transport } = startAlreadyConnected();

    // No ack to wait on — CMD_REBOOT gets no reply, the link just drops.
    expect(await session.reboot()).toEqual({ ok: true });
    expect(opcodes(transport)).toContain(CMD_REBOOT);
  });

  it('writes requestCustomVars to the transport', async () => {
    const { session, transport } = startAlreadyConnected();

    const p = session.requestCustomVars('gps');
    await Promise.resolve();
    expect(opcodes(transport)).toContain(CMD_GET_CUSTOM_VAR);
    transport.receiveHex('15'); // RESP_CUSTOM_VARS, empty
    await expect(p).resolves.toEqual({});
  });

  it('does not drive a second handshake or liveness poll', async () => {
    vi.useFakeTimers();
    try {
      const { session, transport } = startAlreadyConnected();

      const pending = session.setAdvertName('node-1');
      await vi.advanceTimersByTimeAsync(0);
      transport.receiveHex(RESP_OK);
      await pending;

      // The command reads the transport directly; it must not touch the edge
      // latch that keeps the connect branch to one run. Two DEVICE_QUERYs here
      // would mean two handshakes.
      expect(deviceQueries(transport)).toBe(1);

      await vi.advanceTimersByTimeAsync(LIVENESS_POLL_MS);

      // One poll tick, one DEVICE_QUERY. A second armed interval would add two.
      expect(deviceQueries(transport)).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still refuses commands before start()', async () => {
    const transport = new Transports.Loopback();
    transport.setState('connected');
    const session = new MeshCoreSession({ transport });

    // Connected transport, unstarted session: nothing is wired up to route the
    // reply, so the gate must still hold.
    expect(await session.setAdvertName('node-1')).toBe(false);
    expect(opcodes(transport)).not.toContain(CMD_SET_ADVERT_NAME);
  });

  it('still refuses commands after stop()', async () => {
    const { session, transport } = startAlreadyConnected();
    await Promise.resolve();
    session.stop();

    expect(await session.setAdvertName('node-1')).toBe(false);
    expect(opcodes(transport)).not.toContain(CMD_SET_ADVERT_NAME);
  });

  it('still refuses commands on a transport that is not connected', async () => {
    const transport = new Transports.Loopback();
    const session = new MeshCoreSession({ transport });
    session.start();
    onTestFinished(() => session.stop());

    expect(await session.setAdvertName('node-1')).toBe(false);
    expect(opcodes(transport)).not.toContain(CMD_SET_ADVERT_NAME);
  });
});

// Regression: stop() started clearing `connected`, so a later transport
// 'disconnected' no longer matched onTransportState's wasConnected edge and the
// disconnect branch never ran — leaving sync progress latched and every
// in-flight awaiter queued for a reply that can no longer arrive.
// `session.stop()` then `port.close()` is the shipped teardown order in the
// examples, so this is the documented path.
describe('stop() tears the connection down', () => {
  it('leaves sync progress idle rather than latched at syncing', () => {
    const transport = new Transports.Loopback();
    const session = new MeshCoreSession({ transport });
    session.start();
    transport.setState('connected');
    expect(session.getSyncProgress().phase).toBe('syncing');

    session.stop();

    expect(session.getSyncProgress().phase).toBe('idle');
  });

  it('leaves sync progress idle after a post-stop transport state change too', () => {
    const transport = new Transports.Loopback();
    const session = new MeshCoreSession({ transport });
    session.start();
    transport.setState('connected');

    session.stop();
    // What `port.close()` looks like from here. With the edge already forgotten
    // this drives neither branch, so the teardown has to have happened in stop().
    transport.setState('idle');

    expect(session.getSyncProgress().phase).toBe('idle');
  });

  it('fails in-flight typed awaiters promptly instead of riding the request timeout', async () => {
    const transport = new Transports.Loopback();
    const session = new MeshCoreSession({ transport });
    session.start();
    transport.setState('connected');

    vi.useFakeTimers();
    try {
      const pending = session.getAllowedRepeatFreq();
      session.stop();

      // Timers frozen: REQUEST_TIMEOUT_MS cannot fire, so this can only reject
      // because the teardown failed it. Before the fix it rode the full 5s and
      // rejected with the watchdog's message instead.
      await expect(pending).rejects.toThrow(/session stopped/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails in-flight ack awaiters instead of leaving callers hung', async () => {
    vi.useFakeTimers();
    try {
      const transport = new Transports.Loopback();
      const session = new MeshCoreSession({ transport });
      session.start();
      transport.setState('connected');

      const pending = session.setAdvertName('node-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(opcodes(transport)).toContain(CMD_SET_ADVERT_NAME);

      session.stop();

      // Timers are frozen from here on, so SET_CHANNEL_TIMEOUT_MS can never
      // expire: the only thing that can settle this is the teardown resolving
      // the ack FIFO. A setter left waiting on a RESP_OK the stopped session
      // will never route just hangs.
      expect(await pending).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // #99: the teardown's events used to fire while the session still took
  // commands, so one sent from a listener raced the rest of the shutdown.
  it('refuses commands sent from a listener on its teardown events', async () => {
    const transport = new Transports.Loopback();
    const session = new MeshCoreSession({ transport });
    session.start();
    transport.setState('connected');
    await Promise.resolve();
    const sentBefore = transport.sent.length;
    const fromListener: Promise<boolean>[] = [];
    session.events.on('syncProgress', () => {
      fromListener.push(session.setAdvertName('node-1'));
      // setChannel has no isCommandable() check of its own.
      fromListener.push(session.setChannel(1, 'ops', '00'.repeat(16)));
    });

    session.stop();

    expect(fromListener.length).toBeGreaterThan(0);
    expect(await Promise.all(fromListener)).toEqual(fromListener.map(() => false));
    expect(transport.sent.length).toBe(sentBefore);
  });

  // Each command refused from a teardown listener must settle cleanly: an
  // awaiter it parked before the refused write must neither leak an unhandled
  // rejection (vitest fails the run on one) nor reach the wire later.
  it('refuses every kind of command from a teardown listener without stray rejections', async () => {
    const PK = 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899';
    const K = `c:${PK}`;
    const transport = new Transports.Loopback();
    const session = new MeshCoreSession({ transport });
    session.start();
    transport.setState('connected');
    await Promise.resolve();
    session.state.upsertContact({ key: K, publicKeyHex: PK, name: 'Hilltop', kind: 'repeater' });
    const sentBefore = transport.sent.length;
    const calls: Array<() => Promise<unknown>> = [
      () => session.getSelfInfo(),
      () => session.getContacts(),
      () => session.getChannels(),
      () => session.getChannel(1),
      () => session.setChannel(1, 'ops', '00'.repeat(16)),
      () => session.getContactByKey(PK),
      () => session.addContactToRadio(PK),
      () => session.removeContactFromRadio(PK),
      () => session.sendChannelText('ch:0', 'hi'),
      () => session.sendDmText(K, 'hi', 'm1'),
      () => session.sendSelfAdvert(),
      () => session.getDeviceTime(),
      () => session.syncDeviceTime(),
      () => session.getTuningParams(),
      () => session.hasConnection(PK),
      () => session.getAllowedRepeatFreq(),
      () => session.exportPrivateKey(),
      () => session.signData(Buffer.from('x')),
      () => session.sendPathDiscoveryReq(K),
      () => session.getAdvertPath(K),
      () => session.sendControlData(Buffer.from([0x80])),
      () => session.exportContact(PK),
      () => session.sendStatusReq(K),
      () => session.sendTelemetryReq(K),
      () => session.repeaterLogin(K, 'pw'),
      () => session.repeaterLogout(K),
      () => session.repeaterRequestAcl(K),
      () => session.repeaterRequestOwnerInfo(K),
      () => session.repeaterRequestNeighbours(K),
      () => session.repeaterRequestClock(K),
      () => session.repeaterSendCli(K, 'ver'),
      () => session.repeaterTracePath({ tag: 1, authCode: 2, pathHex: 'aa' }),
      () => session.repeaterGetLocalStats('CORE'),
      () => session.sendBinaryRequest(K, Buffer.from([0x01])),
      () => session.subscribeTelemetry(K, { minDeltas: [{ channel: 1, type: 116, delta: 0.05 }] }),
    ];
    const fromListener: Promise<unknown>[] = [];
    let fired = false;
    session.events.on('syncProgress', () => {
      if (fired) return;
      fired = true;
      for (const call of calls) fromListener.push(call().catch((e: unknown) => e));
    });

    session.stop();
    expect(fired).toBe(true);
    await Promise.all(fromListener);
    // Let anything parked behind a refused write settle or time out.
    await new Promise((r) => setTimeout(r, 0));
    expect(transport.sent.length).toBe(sentBefore);
  });

  it('ignores a restart from a teardown listener, and still fails in-flight awaiters', async () => {
    vi.useFakeTimers();
    try {
      const transport = new Transports.Loopback();
      const session = new MeshCoreSession({ transport });
      session.start();
      transport.setState('connected');
      const pending = session.setAdvertName('node-1');
      await vi.advanceTimersByTimeAsync(0);
      const sentBefore = transport.sent.length;
      let armed = true;
      const fromListener: Promise<unknown>[] = [];
      session.events.on('syncProgress', () => {
        if (!armed) return;
        armed = false;
        // A nested stop() too: it must not end the outer stop()'s teardown
        // early and let the start() after it through.
        session.stop();
        session.start();
        fromListener.push(session.reboot());
      });

      expect(() => session.stop()).not.toThrow();

      // The ack never arrives: the teardown failed it.
      transport.receiveHex(RESP_OK);
      expect(await pending).toBe(false);
      expect(await Promise.all(fromListener)).toEqual([{ ok: false, error: 'no radio attached' }]);
      expect(transport.sent.length).toBe(sentBefore);
      // The stop completed: a later start() works as usual.
      session.start();
      void session.setAdvertName('node-2');
      await vi.advanceTimersByTimeAsync(0);
      expect(opcodes(transport)).toContain(CMD_SET_ADVERT_NAME);
      session.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a locked getter queued across a repeated start()', async () => {
    const transport = new Transports.Loopback();
    const session = new MeshCoreSession({ transport });
    vi.useFakeTimers();
    try {
      session.start();
      onTestFinished(() => session.stop());
      const queued = session.getChannel(1).catch((e: unknown) => e);
      session.start();

      await vi.advanceTimersByTimeAsync(0);
      // Ran (wrote its GET_CHANNEL) rather than being refused as stale; with
      // nothing answering it then times out.
      expect(opcodes(transport)).toContain(0x1f);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(String(await queued)).not.toMatch(/session not started/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not run a locked getter queued before stop() on a later start()', async () => {
    const transport = new Transports.Loopback();
    const session = new MeshCoreSession({ transport });
    session.start();
    transport.setState('connected');
    // Queued behind the handshake, which holds the sync lock.
    const queued = session.getChannel(1).catch((e: unknown) => e);
    session.stop();
    session.start();
    onTestFinished(() => session.stop());
    transport.sent.length = 0;

    expect(await queued).toBeInstanceOf(Error);
    expect(opcodes(transport)).not.toContain(0x1f);
  });

  it('refuses commands without an isCommandable() check of their own after stop()', async () => {
    const { session, transport } = startAlreadyConnected();
    await Promise.resolve();
    const sentBefore = transport.sent.length;
    session.stop();

    expect(await session.setChannel(1, 'ops', '00'.repeat(16))).toBe(false);
    await expect(session.getAllowedRepeatFreq()).rejects.toThrow(/session not started/);
    expect(transport.sent.length).toBe(sentBefore);
  });

  // Review follow-ups to #99: a command refused from a teardown listener must
  // not leave state behind that a following start() trips over.
  describe('commands from a teardown listener leave nothing behind for a restart', () => {
    const PK = 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899';
    const K = `c:${PK}`;
    const CMD_RESET_PATH = 0x0d;
    const CMD_SEND_TRACE_PATH = 0x24;

    async function connected(): Promise<{ session: MeshCoreSession; transport: Transports.Loopback }> {
      const transport = new Transports.Loopback();
      const session = new MeshCoreSession({ transport });
      session.start();
      transport.setState('connected');
      await Promise.resolve();
      session.state.upsertContact({ key: K, publicKeyHex: PK, name: 'Hilltop', kind: 'repeater' });
      return { session, transport };
    }

    it('does not loop a DM resent from every failed messageState', async () => {
      const { session } = await connected();
      expect((await session.sendDmText(K, 'hi', 'm1')).ok).toBe(true);
      let failures = 0;
      session.events.on('messageState', (id, state) => {
        if (state !== 'failed' || failures >= 20) return;
        failures += 1;
        void session.sendDmText(K, 'hi', id);
      });

      session.stop();

      expect(failures).toBe(1);
    });

    it('does not reset a flood contact path after a restart', async () => {
      const { session, transport } = await connected();
      const fromListener: Promise<unknown>[] = [];
      let fired = false;
      session.events.on('syncProgress', () => {
        if (fired) return;
        fired = true;
        fromListener.push(session.repeaterRequestOwnerInfo(K).catch((e: unknown) => e));
      });

      session.stop();
      session.start();
      onTestFinished(() => session.stop());
      transport.sent.length = 0;

      expect(await Promise.all(fromListener)).toEqual([expect.objectContaining({ message: 'session not started' })]);
      await new Promise((r) => setTimeout(r, 0));
      expect(opcodes(transport)).not.toContain(CMD_RESET_PATH);
    });

    it('does not fail a newer trace that reuses the tag after a restart', async () => {
      const { session, transport } = await connected();
      const opts = { tag: 7, authCode: 2, pathHex: 'aa' };
      let fired = false;
      let refused: Promise<unknown> | undefined;
      session.events.on('syncProgress', () => {
        if (fired) return;
        fired = true;
        refused = session.repeaterTracePath(opts).catch((e: unknown) => e);
      });

      session.stop();
      session.start();
      onTestFinished(() => session.stop());
      let settled = false;
      const newer = session.repeaterTracePath(opts);
      newer.then(
        () => (settled = true),
        () => (settled = true),
      );

      expect(await refused).toBeInstanceOf(Error);
      await new Promise((r) => setTimeout(r, 0));
      expect(opcodes(transport)).toContain(CMD_SEND_TRACE_PATH);
      expect(settled).toBe(false);
    });

    it('keeps routing a CLI send retried from a disconnect teardown listener', async () => {
      const { session, transport } = await connected();
      onTestFinished(() => session.stop());
      void session.repeaterSendCli(K, 'ver').catch(() => {});
      await Promise.resolve();
      let retried = false;
      const cliStates: string[] = [];
      const dmStates: string[] = [];
      session.events.on('messageState', (_id, state) => dmStates.push(state));
      session.events.on('cliSendState', ({ state }) => {
        cliStates.push(state);
        if (state !== 'failed' || retried) return;
        retried = true;
        void session.repeaterSendCli(K, 'ver').catch(() => {});
      });

      transport.setState('idle');
      await Promise.resolve();
      transport.receiveHex(`06${'00'.repeat(9)}`);

      expect(retried).toBe(true);
      expect(cliStates).toContain('sent');
      expect(dmStates).toEqual([]);
    });

    it('does not drop the reply slot of a newer DM that reuses the id after a restart', async () => {
      const { session, transport } = await connected();
      let fired = false;
      let refused: Promise<{ ok: boolean; error?: string }> | undefined;
      session.events.on('syncProgress', () => {
        if (fired) return;
        fired = true;
        refused = session.sendDmText(K, 'hi', 'm1');
      });

      session.stop();
      session.start();
      onTestFinished(() => session.stop());
      const states: string[] = [];
      session.events.on('messageState', (id, state) => {
        if (id === 'm1') states.push(state);
      });
      expect((await session.sendDmText(K, 'hi', 'm1')).ok).toBe(true);

      expect(await refused).toEqual({ ok: false, error: 'session not started' });
      await new Promise((r) => setTimeout(r, 0));
      // The newer send still holds its slot, so RESP_SENT (0x06) settles it.
      transport.receiveHex(`06${'00'.repeat(9)}`);
      expect(states).toContain('sent');
    });
  });

  it('does not tear down a session that was never connected', () => {
    const transport = new Transports.Loopback();
    const session = new MeshCoreSession({ transport });
    session.start();
    const seen: string[] = [];
    session.events.on('syncProgress', () => seen.push('syncProgress'));

    session.stop();

    // Nothing to unwind, so no spurious broadcast to consumers.
    expect(seen).toEqual([]);
  });
});

// Regression: the handshake was not abandoned when the link dropped. Its
// channel loop kept running on the dead link, reporting progress up to
// 'done 40/40', and a reconnect inside that window ran two handshakes on the
// new link at once.
describe('a handshake overtaken by a disconnect', () => {
  const CMD_GET_CHANNEL = 0x1f;
  const getChannels = (t: Transports.Loopback): number => t.sent.filter((f) => f[0] === CMD_GET_CHANNEL).length;

  it('reports no progress after the teardown and writes nothing more', async () => {
    vi.useFakeTimers();
    try {
      const transport = new Transports.Loopback();
      const session = new MeshCoreSession({ transport });
      session.start();
      onTestFinished(() => session.stop());
      transport.setState('connected');
      // Past the 3 s contacts-start watchdog and into the channel loop.
      await vi.advanceTimersByTimeAsync(3_500);
      expect(session.getSyncProgress().channels.done).toBeGreaterThan(0);

      const seen: string[] = [];
      session.events.on('syncProgress', (p) => seen.push(`${p.phase} ${p.channels.done}/${p.channels.total}`));
      transport.setState('idle');
      const sent = transport.sent.length;
      await vi.advanceTimersByTimeAsync(20_000);

      expect(seen).toEqual(['idle 0/0']);
      expect(transport.sent).toHaveLength(sent);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a quick reconnect with exactly one handshake', async () => {
    vi.useFakeTimers();
    try {
      const transport = new Transports.Loopback();
      const session = new MeshCoreSession({ transport });
      session.start();
      onTestFinished(() => session.stop());
      transport.setState('connected');
      await vi.advanceTimersByTimeAsync(3_500);
      transport.setState('idle');
      transport.setState('connected');
      const before = getChannels(transport);
      const queries = deviceQueries(transport);

      await vi.advanceTimersByTimeAsync(20_000);

      expect(deviceQueries(transport)).toBe(queries);
      expect(getChannels(transport) - before).toBe(40);
      expect(session.getSyncProgress()).toMatchObject({ phase: 'done', channels: { done: 40, total: 40 } });
    } finally {
      vi.useRealTimers();
    }
  });
});

// Regression (review 2, finding 3): on an already-connected transport, start()
// accepted commands at once but recorded the connected edge a microtask later.
// A disconnect in between matched no edge, so nothing was torn down: the
// connection generation the telemetry guard checks did not move, and the
// firmware ver code read on the dead link survived into the next one.
describe('a disconnect before the deferred connect drive runs', () => {
  const PK = 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899';
  const CMD_SEND_BINARY_REQ = 0x32;
  const RESP_SENT = 0x06;
  const PUSH_BINARY_RESPONSE = 0x8c;
  const LPP_VOLTAGE = 116;

  function sentReply(tag: number): Buffer {
    const f = Buffer.alloc(10);
    f[0] = RESP_SENT;
    f.writeUInt32LE(tag, 2);
    return f;
  }

  function grantReply(tag: number, secs: number): Buffer {
    const head = Buffer.alloc(6);
    head[0] = PUSH_BINARY_RESPONSE;
    head.writeUInt32LE(tag, 2);
    const body = Buffer.alloc(4);
    body.writeUInt16LE(secs, 0);
    return Buffer.concat([head, body, Buffer.from('#ops\0'), Buffer.alloc(3)]);
  }

  it('tears the connection down, so a grant from the dead link commits nothing', async () => {
    const { session, transport } = startAlreadyConnected();
    session.state.upsertContact({ key: `c:${PK}`, publicKeyHex: PK, name: 'Hilltop', kind: 'repeater' });
    const ended: string[] = [];
    session.events.on('telemetrySubscriptionEnded', (e) => ended.push(e.reason));

    const sub = session
      .subscribeTelemetry(`c:${PK}`, { minDeltas: [{ channel: 1, type: LPP_VOLTAGE, delta: 0.05 }] })
      .catch((e: unknown) => e);
    // Same tick as start(): the deferred drive has not run yet.
    transport.setState('idle');
    await new Promise((r) => setTimeout(r, 0));
    expect(opcodes(transport)).toContain(CMD_SEND_BINARY_REQ);

    // The reply to the request written before the drop.
    transport.receive(Uint8Array.from(sentReply(0x6a000001)));
    transport.receive(Uint8Array.from(grantReply(0x6a000001, 3600)));

    expect(await sub).toBeInstanceOf(Error);
    expect(session.getTelemetrySubscriptions()).toEqual([]);
    expect(session.getSyncProgress().phase).toBe('idle');
  });

  it("forgets the dead link's firmware ver code before the next connect", async () => {
    const { session, transport } = startAlreadyConnected();
    // DEVICE_INFO from a v1.17 radio (ver code 13), then the link drops, all
    // before the deferred drive.
    transport.receive(Uint8Array.from([0x0d, 13, 50, 40]));
    transport.setState('idle');
    await Promise.resolve();
    // A reflashed radio comes back. Until it reports DEVICE_INFO the ver code
    // is unknown, so runCli sends.
    transport.setState('connected');
    const p = session.runCli('ver').catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 0));
    const cli = transport.sent.filter((f) => f[0] === 0x42);
    expect(cli).toHaveLength(1);
    transport.receive(
      Uint8Array.from(Buffer.concat([Buffer.from([0x1d]), Buffer.from(cli[0].subarray(1, 4)), Buffer.from('v1.19.0')])),
    );
    expect(await p).toBe('v1.19.0');
  });

  it('runs the connect branch once when the deferred drive finds the link up', async () => {
    const { session, transport } = startAlreadyConnected();
    const states: string[] = [];
    session.events.on('transportState', (s) => states.push(s));
    await Promise.resolve();
    expect(states).toEqual(['connected']);
    expect(deviceQueries(transport)).toBe(1);
    expect(session.getSyncProgress().phase).toBe('syncing');
  });

  it("runs the connect branch once when the transport's own announcement comes first", async () => {
    const transport = new Transports.Loopback();
    transport.setState('connected');
    const session = new MeshCoreSession({ transport });
    session.start();
    onTestFinished(() => session.stop());
    const states: string[] = [];
    session.events.on('transportState', (s) => states.push(s));
    // What SerialTransport's queued announcement looks like: it lands before
    // start()'s deferred drive.
    transport.setState('connected');
    await Promise.resolve();
    expect(states).toEqual(['connected']);
    expect(deviceQueries(transport)).toBe(1);
  });

  it('ends the connection when the link went down without an announcement', async () => {
    const { session, transport } = startAlreadyConnected();
    transport.receive(Uint8Array.from([0x0d, 13, 50, 40]));
    // The transport reports 'idle' but never told the session.
    transport.getState = () => 'idle';
    const states: string[] = [];
    session.events.on('transportState', (s) => states.push(s));
    await Promise.resolve();
    expect(states).toEqual([]);
    expect(deviceQueries(transport)).toBe(0);
    transport.getState = () => 'connected';
    transport.setState('connected');
    expect(deviceQueries(transport)).toBe(1);
    // The new connection has no ver code yet, so runCli sends.
    void session.runCli('ver', { timeoutMs: 10 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(transport.sent.filter((f) => f[0] === 0x42)).toHaveLength(1);
  });

  it('stop() in the same tick as start() leaves nothing to drive', async () => {
    const { session, transport } = startAlreadyConnected();
    const states: string[] = [];
    session.events.on('transportState', (s) => states.push(s));
    session.stop();
    await Promise.resolve();
    expect(states).toEqual([]);
    expect(deviceQueries(transport)).toBe(0);
    expect(session.getSyncProgress().phase).toBe('idle');
  });
});
