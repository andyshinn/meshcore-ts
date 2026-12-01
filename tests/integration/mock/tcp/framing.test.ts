import { toHex } from '@andyshinn/meshcore-mock-radio';
import { expect } from 'vitest';
import { keyOf } from '../support/mockRadio';
import { connectTcp, listenTcp, TCP_TEST, test, waitUntil } from '../support/tcp';

// `splitWrites: 1` makes the listener write every radio → client frame one
// byte per socket write, so the client's de-framer has to re-assemble each
// '>' + u16 LE length + body from single-byte chunks.

test('re-assembles frames written one byte at a time', TCP_TEST, async ({ world, radio }) => {
  const alice = world.companion({ name: 'Alice' });
  world.link(radio, alice, { snr: 8, rssi: -80 });
  radio.knows(alice);
  const server = await listenTcp(radio, { splitWrites: 1 });

  const { session } = await connectTcp(radio, server);

  expect(server.connections[0]?.faults.splitWrites).toBe(1);
  expect(session.getSyncProgress()).toMatchObject({ phase: 'done', contacts: { done: 1, total: 1 } });
  expect(session.state.getDeviceIdentity()).toMatchObject({ name: 'Base', publicKeyHex: toHex(radio.publicKey) });
  expect(session.state.getContacts().map((c) => c.name)).toEqual(['Alice']);
  expect(session.state.getChannels().map((c) => c.name)).toEqual(['Public']);

  // A push and a long response after the handshake, split the same way.
  const received: string[] = [];
  session.events.on('messageUpserted', (m) => {
    if (m.state === 'received') received.push(m.body);
  });
  const text = 'a DM long enough to span many single-byte socket writes';
  alice.dm(radio, text);
  await waitUntil(() => received.length > 0, { what: 'the DM to reach the session' });
  expect(received).toEqual([text]);
  expect(session.state.getMessagesForKey(keyOf(alice)).map((m) => m.body)).toEqual([text]);
});
