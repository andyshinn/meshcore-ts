import { toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { keyOf } from '../support/mockRadio';
import { connectTcp, listenTcp, TCP_TEST, test, waitUntil } from '../support/tcp';

// The real `Transports.Tcp` against the mock's TCP listener, on the wall
// clock: the companion serial framing ('<' / '>' + u16 LE length) over a real
// socket, as with a WiFi companion radio.

describe('session over TCP', () => {
  test('handshake reaches done with self info, device info, contacts and channels', TCP_TEST, async ({ world, radio }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const server = await listenTcp(radio);

    const { session, transport, states } = await connectTcp(radio, server);

    expect(transport.getState()).toBe('connected');
    expect(session.getTransportState()).toBe('connected');
    expect(states).toEqual(['connected']);
    expect(server.connections.map((c) => c.connection.kind)).toEqual(['tcp']);
    expect(session.getSyncProgress()).toEqual({
      phase: 'done',
      channels: { done: 40, total: 40 },
      contacts: { done: 1, total: 1 },
    });
    expect(session.state.getDeviceIdentity()).toMatchObject({ name: 'Base', publicKeyHex: toHex(radio.publicKey) });
    expect(session.state.getDeviceInfo()).toMatchObject({
      firmwareVerCode: world.profile.fwVerCode,
      firmwareVersion: world.profile.fwVersion,
    });
    expect(session.state.getContacts().map((c) => [c.key, c.name])).toEqual([[keyOf(alice), 'Alice']]);
    expect(session.state.getChannels().map((c) => c.name)).toEqual(['Public']);
    expect(radio).toHaveReceivedCommand('APP_START', { appName: 'meshcore-ts' });
    expect(radio.frameLog.ofType('GET_CHANNEL', 'in')).toHaveLength(40);
    expect(server.errors).toEqual([]);
  });

  test('sends a DM that the peer receives and ACKs', TCP_TEST, async ({ world, radio }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const server = await listenTcp(radio);
    const { session } = await connectTcp(radio, server);
    const states: string[] = [];
    session.events.on('messageState', (id, state) => {
      if (id === 'm1') states.push(state);
    });

    await expect(session.sendDmText(keyOf(alice), 'hello over tcp', 'm1')).resolves.toMatchObject({ ok: true });
    await waitUntil(() => states.includes('ack'), { what: 'the DM to be ACKed', describe: () => states.join(' → ') });

    expect(alice.messages.map((m) => m.text)).toEqual(['hello over tcp']);
    expect(radio).toHaveReceivedCommand('SEND_TXT_MSG', { text: 'hello over tcp' });
    expect(radio).toHavePushed('SEND_CONFIRMED');
    expect(states).toEqual(['sent', 'ack']);
  });

  test('receives a DM through MSG_WAITING and the message queue', TCP_TEST, async ({ world, radio }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    const server = await listenTcp(radio);
    const { session } = await connectTcp(radio, server);
    const received: string[] = [];
    session.events.on('messageUpserted', (m) => {
      if (m.state === 'received') received.push(m.body);
    });

    alice.dm(radio, 'psst');
    await waitUntil(() => received.length > 0, { what: 'the DM to reach the session' });

    expect(received).toEqual(['psst']);
    expect(radio).toHavePushed('MSG_WAITING');
    expect(session.state.getMessagesForKey(keyOf(alice))).toEqual([
      expect.objectContaining({ body: 'psst', state: 'received', fromPublicKeyHex: toHex(alice.publicKey) }),
    ]);
  });
});
