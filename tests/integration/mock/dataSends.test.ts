import { encodePacket, type MockRadio, toHex, type World } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { Errors, Protocol } from '../../../src/index.js';
import { advanceUntil, connect, test } from './support/mockRadio';

// The low-level datagram sends: sendRawData (RAW_CUSTOM along a path),
// sendControlData (zero-hop CONTROL), sendChannelData (GRP_DATA flood) and
// sendRawPacket (a whole packet as given). The receiving end is a second mock
// radio with its own session, so the far side's pushes are the companion
// frames firmware sends for each datagram.

const hashOf = (node: { publicKey: Uint8Array }) => toHex(node.publicKey.subarray(0, 1));

/** A second radio, with a session of its own, that `radio` reaches through a repeater. */
async function farRadio(world: World, radio: MockRadio, opts: { direct?: boolean } = {}) {
  const peer = world.radio({ id: 'peer', name: 'Peer', channels: ['Public'] });
  const hill = world.repeater({ name: 'Hilltop' });
  world.link(radio, hill, { snr: 9.5, rssi: -72 });
  world.link(hill, peer, { snr: 4, rssi: -101 });
  if (opts.direct) world.link(radio, peer, { snr: 7, rssi: -88 });
  const far = await connect({ radio: peer, transport: peer.connectInProcess() });
  return { peer, hill, far };
}

describe('sendRawData', () => {
  test('goes direct along the given path and reaches the radio at its end', async ({ world, radio, transport }) => {
    const { peer, hill } = await farRadio(world, radio);
    const { session } = await connect({ radio, transport });
    const payload = Buffer.from('cafebabe01', 'hex');

    await expect(session.sendRawData({ pathHex: hashOf(hill), payload })).resolves.toBeUndefined();
    await advanceUntil(() => peer.frames.some((f) => f.type === 'RAW_DATA'), { what: 'RAW_DATA at the peer' });

    expect(radio).toHaveReceivedCommand('SEND_RAW_DATA', { pathLen: 1 });
    expect(radio).toHaveSentOnAir('RAW_CUSTOM', { routeType: 'DIRECT', path: [hashOf(hill)] });
    expect(hill).toHaveSentOnAir('RAW_CUSTOM', { routeType: 'DIRECT' });
    expect(peer).toHavePushed('RAW_DATA', { snr: 4, rssi: -101, payload });
  });

  test('refuses a payload under 4 bytes without writing', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(session.sendRawData({ pathHex: '', payload: Buffer.from('abc') })).rejects.toThrow(/≥4 bytes/);
    expect(radio).not.toHaveReceivedCommand('SEND_RAW_DATA');
  });

  // Firmware v1.18 (FIRMWARE_VER_CODE 14) reads CMD_SEND_RAW_DATA's path_len as
  // an encoded path length — hop count in bits 0..5, hash size − 1 in bits
  // 6..7 — validated with Packet::isValidPathLen and copied with
  // Packet::writePath (examples/companion_radio/MyMesh.cpp:1557-1576 on
  // upstream main). The session writes the path's byte count instead, which
  // only coincides with the encoding for 1-byte hashes. With 2-byte path
  // hashes a one-hop path [hill:2B] goes out as path_len 2, which firmware
  // reads as two 1-byte hops, so the packet never reaches the far end.
  test.fails('uses the encoded path length when the radio uses 2-byte path hashes', async ({ world, radio, transport }) => {
    const { peer, hill } = await farRadio(world, radio);
    const { session } = await connect({ radio, transport });
    await session.setPathHashMode(2);
    const twoByteHash = toHex(hill.publicKey.subarray(0, 2));

    await session.sendRawData({ pathHex: twoByteHash, payload: Buffer.from('cafebabe01', 'hex') });
    await advanceUntil(() => world.onAir.length > 1, { what: 'the relay' });

    expect(radio).toHaveSentOnAir('RAW_CUSTOM', { path: [twoByteHash] });
    await advanceUntil(() => peer.frames.some((f) => f.type === 'RAW_DATA'), {
      what: 'RAW_DATA at the peer',
      timeoutMs: 5_000,
    });
  });
});

describe('sendControlData', () => {
  test('goes out zero-hop: a neighbour radio pushes it, the repeater does not relay it', async ({
    world,
    radio,
    transport,
  }) => {
    const { peer, hill } = await farRadio(world, radio, { direct: true });
    const { session } = await connect({ radio, transport });
    const payload = Buffer.from('8f0102030405', 'hex');

    await expect(session.sendControlData(payload)).resolves.toBeUndefined();
    await advanceUntil(() => peer.frames.some((f) => f.type === 'CONTROL_DATA'), { what: 'CONTROL_DATA' });

    expect(radio).toHaveSentOnAir('CONTROL', { routeType: 'DIRECT', hops: 0 });
    expect(peer).toHavePushed('CONTROL_DATA', { snr: 7, rssi: -88, pathLen: 0, payload });
    expect(hill).not.toHaveSentOnAir('CONTROL');
  });

  test('refuses a payload without the zero-hop bit without writing', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(session.sendControlData(Buffer.from('0f01', 'hex'))).rejects.toThrow(/high bit/);
    await expect(session.sendControlData(Buffer.alloc(0))).rejects.toThrow(/empty/);
    expect(radio).not.toHaveReceivedCommand('SEND_CONTROL_DATA');
  });
});

describe('sendChannelData', () => {
  test('floods a GRP_DATA that a radio on the channel queues as CHANNEL_DATA_RECV', async ({ world, radio, transport }) => {
    const { peer, hill, far } = await farRadio(world, radio);
    const { session } = await connect({ radio, transport });
    const payload = Buffer.from('0102030405060708', 'hex');

    await expect(session.sendChannelData({ channelIdx: 0, dataType: 0x1234, payload })).resolves.toBeUndefined();
    await advanceUntil(() => peer.frames.some((f) => f.type === 'CHANNEL_DATA_RECV'), {
      what: 'the far session to drain CHANNEL_DATA_RECV',
    });

    expect(radio).toHaveReceivedCommand('SEND_CHANNEL_DATA', { channelIdx: 0, pathLen: 0xff, dataType: 0x1234 });
    expect(radio).toHaveSentOnAir('GRP_DATA', { routeType: 'FLOOD' });
    expect(hill).toHaveSentOnAir('GRP_DATA', { hops: 1 });
    expect(peer).toHavePushed('MSG_WAITING');
    const received = peer.frameLog.ofType('CHANNEL_DATA_RECV', 'out').map((f) => f.frame);
    expect(received).toEqual([expect.objectContaining({ channelIdx: 0, dataType: 0x1234 })]);
    expect(toHex((received[0] as { data: Uint8Array }).data)).toBe(toHex(payload));
    // The far session drains it (and logs it; there is no event for channel data).
    expect(far.logs.some((l) => l.message.includes('channel_data ch=0 type=0x1234 len=8'))).toBe(true);
  });

  test("a slot past the radio's channel table is refused with ERR NOT_FOUND", async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    const err = await session
      .sendChannelData({ channelIdx: 40, dataType: 1, payload: Buffer.from('01', 'hex') })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect((err as Errors.ProtocolError).errorCode).toBe(Protocol.ERR_CODE.NOT_FOUND);
    expect(radio).toHaveReceivedCommand('SEND_CHANNEL_DATA', { channelIdx: 40 });
    expect(radio).not.toHaveSentOnAir('GRP_DATA');
  });

  test('refuses the reserved data type and an oversize payload without writing', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(session.sendChannelData({ channelIdx: 0, dataType: 0, payload: Buffer.alloc(1) })).rejects.toThrow(
      /reserved/,
    );
    await expect(session.sendChannelData({ channelIdx: 0, dataType: 1, payload: Buffer.alloc(168) })).rejects.toThrow(
      /max 167/,
    );
    expect(radio).not.toHaveReceivedCommand('SEND_CHANNEL_DATA');
  });

  test('a payload at the firmware limit (165 bytes) goes out', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await session.sendChannelData({ channelIdx: 0, dataType: 1, payload: Buffer.alloc(165, 7) });

    expect(radio).toHaveSentOnAir('GRP_DATA');
  });

  // Upstream main rejects a CMD_SEND_CHANNEL_DATA payload over
  // MAX_GROUP_DATA_LENGTH (MAX_PACKET_PAYLOAD − CIPHER_BLOCK_SIZE − 3 = 165,
  // src/MeshCore.h:21) with ERR_CODE_ILLEGAL_ARG
  // (examples/companion_radio/MyMesh.cpp:1230-1232). The session's client-side
  // cap is MAX_CHANNEL_DATA_LENGTH (MAX_FRAME_SIZE − 9 = 167), the limit
  // firmware applies to the inbound RESP_CHANNEL_DATA_RECV frame (:603) and
  // the one companion-v1.17.1 used for sends. So 166–167-byte payloads are
  // written and come back as a bare RESP_ERR instead of being refused up front
  // with the limit in the message, like 168.
  test.fails('refuses a 166-byte payload before writing, like any other over the limit', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(session.sendChannelData({ channelIdx: 0, dataType: 1, payload: Buffer.alloc(166) })).rejects.toThrow(
      /max 165/,
    );
    expect(radio).not.toHaveReceivedCommand('SEND_CHANNEL_DATA');
  });
});

describe('sendRawPacket', () => {
  test('puts a whole packet on air as given, and it travels like any other', async ({ world, radio, transport }) => {
    const { peer, hill } = await farRadio(world, radio);
    const alice = world.companion({ name: 'Alice' });
    const { session } = await connect({ radio, transport });
    // Alice's self advert, built but never sent: replay it through our radio.
    const built = alice.buildAdvert();
    if (!built) throw new Error('advert did not build');
    const packetHex = toHex(encodePacket(built.packet));

    await expect(session.sendRawPacket({ priority: 1, packetHex })).resolves.toBeUndefined();
    await advanceUntil(() => peer.frames.some((f) => f.type === 'ADVERT' || f.type === 'NEW_ADVERT'), {
      what: "the peer to hear Alice's advert",
    });

    expect(radio).toHaveReceivedCommand('SEND_RAW_PACKET', { priority: 1 });
    expect(radio).toHaveSentOnAir('ADVERT', (e: { raw: Uint8Array }) => toHex(e.raw) === packetHex);
    expect(hill).toHaveSentOnAir('ADVERT', { hops: 1 });
    expect(peer).toHavePushed('ADVERT', { publicKey: alice.publicKey });
  });

  test('a packet the radio cannot parse is refused with ERR ILLEGAL_ARG', async ({ world, radio, transport }) => {
    const { session } = await connect({ radio, transport });

    // Header 0xFF: payload version 3, which firmware does not accept.
    const err = await session.sendRawPacket({ priority: 0, packetHex: 'ff000102' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect((err as Errors.ProtocolError).errorCode).toBe(Protocol.ERR_CODE.ILLEGAL_ARG);
    expect(world.onAir.filter((e) => e.from === radio.id)).toEqual([]);
  });

  test('refuses fewer than 2 bytes without writing', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(session.sendRawPacket({ priority: 0, packetHex: '11' })).rejects.toThrow(/≥2 bytes/);
    expect(radio).not.toHaveReceivedCommand('SEND_RAW_PACKET');
  });
});
