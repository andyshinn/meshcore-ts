import { calcTransportCode, hashtagKey, type OnAirEntry, toHex } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import type { MeshCoreSession } from '../../../src/index.js';
import { drive, reconnect } from './support/drive';
import { connect, test } from './support/mockRadio';

// Flood scope: the RAM-only send-scope override (SET_FLOOD_SCOPE_KEY) and the
// persisted default scope (SET/GET_DEFAULT_FLOOD_SCOPE). The radio's own floods
// show which one is in force: a scoped flood goes out as TRANSPORT_FLOOD with
// transport code 0 = HMAC(key, type || payload) (upstream
// examples/companion_radio/MyMesh.cpp:491-523).

const PORTLAND_KEY = toHex(hashtagKey('#portland'));
const OPS_KEY = '0f1e2d3c4b5a69788796a5b4c3d2e1f0';

/** Post on Public and return the radio's own transmission of it. */
async function postOnPublic(session: MeshCoreSession, world: { onAir: readonly OnAirEntry[] }, text: string) {
  const before = world.onAir.length;
  await drive(session.sendChannelText('ch:Public', text));
  const sent = world.onAir.slice(before).filter((e) => e.from === 'radio' && e.payloadType === 'GRP_TXT');
  expect(sent).toHaveLength(1);
  return sent[0];
}

/** The transport code a flood scoped to `keyHex` carries. */
function codeFor(keyHex: string, entry: OnAirEntry): number {
  return calcTransportCode(Buffer.from(keyHex, 'hex'), entry.packet.payloadType, entry.packet.payload);
}

describe('send-scope override', () => {
  test('setFloodScopeRegion scopes the radio’s floods to the hashtag region key', async ({ world, radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await drive(session.setFloodScopeRegion('portland'));

    expect(radio).toHaveReceivedCommand('SET_FLOOD_SCOPE_KEY', { op: 0, key: hashtagKey('#portland') });
    expect(toHex(radio.state.sendScope ?? new Uint8Array())).toBe(PORTLAND_KEY);

    const post = await postOnPublic(session, world, 'scoped hello');
    expect(post.routeType).toBe('TRANSPORT_FLOOD');
    expect(post.packet.transportCodes?.[0]).toBe(codeFor(PORTLAND_KEY, post));
  });

  test('setFloodScopeKey with a raw key, then clear', async ({ world, radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await drive(session.setFloodScopeKey({ keyHex: OPS_KEY }));
    expect(toHex(radio.state.sendScope ?? new Uint8Array())).toBe(OPS_KEY);
    const scoped = await postOnPublic(session, world, 'ops only');
    expect(scoped.packet.transportCodes?.[0]).toBe(codeFor(OPS_KEY, scoped));

    await drive(session.setFloodScopeKey({ clear: true }));
    expect(radio.state.sendScope).toBeNull();
    expect(radio.state.sendUnscoped).toBe(false);
    const plain = await postOnPublic(session, world, 'everyone');
    expect(plain.routeType).toBe('FLOOD');
  });

  test('a malformed key is refused before anything is sent', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const seen = radio.frameLog.lastSeq;

    await expect(session.setFloodScopeKey({ keyHex: 'abcd' })).rejects.toThrow(/16 bytes/);

    expect(radio.frames.filter((f) => f.seq > seen)).toEqual([]);
  });
});

describe('default flood scope', () => {
  test('set, read back, used for floods, and still there after a reconnect', async ({ world, radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(drive(session.getDefaultFloodScope())).resolves.toBeNull();

    await drive(session.setDefaultFloodScope('portland', PORTLAND_KEY));

    expect(radio.state.prefs.defaultScope?.name).toBe('portland');
    expect(toHex(radio.state.prefs.defaultScope?.key ?? new Uint8Array())).toBe(PORTLAND_KEY);
    await expect(drive(session.getDefaultFloodScope())).resolves.toEqual({ name: 'portland', keyHex: PORTLAND_KEY });

    // No override set: floods fall back to the default scope.
    const post = await postOnPublic(session, world, 'default scoped');
    expect(post.routeType).toBe('TRANSPORT_FLOOD');
    expect(post.packet.transportCodes?.[0]).toBe(codeFor(PORTLAND_KEY, post));

    const { session: next } = await reconnect(radio, session, transport);
    await expect(drive(next.getDefaultFloodScope())).resolves.toEqual({ name: 'portland', keyHex: PORTLAND_KEY });
  });

  test('the override wins over the default, and unscoped wins over both', async ({ world, radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await drive(session.setDefaultFloodScope('portland', PORTLAND_KEY));

    await drive(session.setFloodScopeKey({ keyHex: OPS_KEY }));
    const overridden = await postOnPublic(session, world, 'override');
    expect(overridden.packet.transportCodes?.[0]).toBe(codeFor(OPS_KEY, overridden));

    await drive(session.setFloodScopeKey({ unscoped: true }));
    expect(radio.state.sendUnscoped).toBe(true);
    const unscoped = await postOnPublic(session, world, 'unscoped');
    expect(unscoped.routeType).toBe('FLOOD');
  });

  test('clearDefaultFloodScope removes it', async ({ world, radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await drive(session.setDefaultFloodScope('portland', PORTLAND_KEY));

    await drive(session.clearDefaultFloodScope());

    expect(radio.state.prefs.defaultScope?.name ?? '').toBe('');
    await expect(drive(session.getDefaultFloodScope())).resolves.toBeNull();
    const post = await postOnPublic(session, world, 'plain');
    expect(post.routeType).toBe('FLOOD');
  });

  test('a name firmware would refuse is rejected before anything is sent', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const seen = radio.frameLog.lastSeq;

    await expect(session.setDefaultFloodScope('', PORTLAND_KEY)).rejects.toThrow(/1-30 bytes/);
    await expect(session.setDefaultFloodScope('x'.repeat(31), PORTLAND_KEY)).rejects.toThrow(/1-30 bytes/);

    expect(radio.frames.filter((f) => f.seq > seen)).toEqual([]);
  });
});
