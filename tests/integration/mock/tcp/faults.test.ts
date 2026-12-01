import { describe, expect, onTestFinished } from 'vitest';
import { MeshCoreSession } from '../../../../src/index.js';
import { keyOf } from '../support/mockRadio';
import {
  connectTcp,
  drainsAnswered,
  listenTcp,
  recordTransportStates,
  TCP_TEST,
  tcpTransport,
  test,
  untilSynced,
  waitUntil,
} from '../support/tcp';

describe('TCP connection faults', () => {
  // `refuse`: the listener accepts and destroys the socket at once. The dial
  // itself succeeds, so the transport reports connected, then drops: 'error'
  // when the session's first write meets the reset (what happens in practice,
  // since the session writes DEVICE_QUERY on the connect edge), 'idle' when
  // the close wins the race. Either way no handshake gets through.
  test('a refused connection drops back to idle without a handshake', TCP_TEST, async ({ radio }) => {
    const server = await listenTcp(radio, { refuse: true });
    const transport = tcpTransport(server);
    const session = new MeshCoreSession({ transport });
    const states = recordTransportStates(session);
    session.start();
    onTestFinished(() => session.stop());

    await transport.connect().catch(() => undefined);
    await waitUntil(() => transport.getState() !== 'connecting' && transport.getState() !== 'connected', {
      what: 'the refused socket to close',
      describe: () => `transport ${transport.getState()}`,
    });

    expect(['idle', 'error']).toContain(transport.getState());
    expect(states.slice(0, 2)).toEqual(['connecting', 'connected']);
    expect(states.at(-1)).toBe(transport.getState());
    expect(session.getSyncProgress().phase).toBe('idle');
    expect(server.connections).toEqual([]);
    expect(radio.isConnected()).toBe(false);
    expect(radio).not.toHaveReceivedCommand('APP_START');
  });

  test('after refuse is lifted, a new connection syncs', TCP_TEST, async ({ radio }) => {
    const server = await listenTcp(radio, { refuse: true });
    const refused = tcpTransport(server);
    await refused.connect().catch(() => undefined);
    await waitUntil(() => refused.getState() === 'idle' || refused.getState() === 'error', {
      what: 'the refused socket to close',
    });

    server.faults.refuse = false;
    const { session } = await connectTcp(radio, server);
    expect(session.getSyncProgress().phase).toBe('done');
    expect(server.connections).toHaveLength(1);
  });

  // `faults.disconnect()` on the listener closes every socket from the radio
  // side, as a WiFi radio dropping its client would.
  test('a radio-side disconnect tears the session down', TCP_TEST, async ({ world, radio }) => {
    const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    radio.knows(hill);
    const server = await listenTcp(radio);
    const { session, transport, states } = await connectTcp(radio, server);

    // A wrong password gets no answer, so this login is still waiting when
    // the link drops: teardown must reject it rather than leave it to time out.
    const login = session.repeaterLogin(keyOf(hill), 'wrong');
    const loginSettled = expect(login).rejects.toThrow(/transport disconnected/);
    await radio.expectCommand('SEND_LOGIN');

    server.faults.disconnect();
    await waitUntil(() => transport.getState() === 'idle', {
      what: 'the transport to see the close',
      describe: () => `transport ${transport.getState()}`,
    });

    await loginSettled;
    expect(states).toEqual(['connected', 'idle']);
    expect(session.getTransportState()).toBe('idle');
    expect(session.getSyncProgress().phase).toBe('idle');
    expect(server.connections).toEqual([]);
    expect(radio.isConnected()).toBe(false);
  });

  test('the radio accepts a new client after a disconnect, which re-syncs', TCP_TEST, async ({ world, radio }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const server = await listenTcp(radio);
    const first = await connectTcp(radio, server);

    server.faults.disconnect();
    await waitUntil(() => first.transport.getState() === 'idle', { what: 'the first socket to close' });
    // A DM arriving while no client is connected waits in the offline queue.
    alice.dm(radio, 'while you were out');

    const second = await connectTcp(radio, server);
    const received = () => second.session.state.getMessagesForKey(keyOf(alice)).map((m) => m.body);
    await waitUntil(() => received().length > 0, { what: 'the queued DM' });

    expect(second.session.getSyncProgress()).toMatchObject({ phase: 'done', contacts: { done: 1, total: 1 } });
    expect(received()).toEqual(['while you were out']);
    expect(server.connections.map((c) => c.connection.id)).toEqual(['tcp-2']);
  });

  // The same session and transport should come back after a drop: the user
  // calls `transport.connect()` again and the session re-runs its handshake
  // on the idle → connected edge. Firmware's WiFi interface takes a new
  // client at any time (upstream main src/helpers/wifi/SerialWifiInterface.cpp:56-65,
  // `server.available()` switches the active connection to the new client). TcpTransport keeps the dead socket after a remote close,
  // so connect() rejects with "already connected" (src/transports/tcpTransport.ts,
  // `if (this.socket)` in connect(); neither the 'close' handler nor close()
  // clears it). It also keeps its de-framer, so a partial frame at the drop
  // would be spliced into the next connection's first bytes. Flips when
  // TcpTransport can reconnect.
  test.fails('the same transport reconnects and the session re-syncs', TCP_TEST, async ({ radio }) => {
    const server = await listenTcp(radio);
    const { session, transport } = await connectTcp(radio, server);

    server.faults.disconnect();
    await waitUntil(() => transport.getState() === 'idle', { what: 'the socket to close' });

    const drainsBefore = drainsAnswered(radio);
    await transport.connect();
    await untilSynced(session, radio, drainsBefore);
    expect(session.getSyncProgress().phase).toBe('done');
    expect(server.connections).toHaveLength(1);
  });
});
