import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { channelHashOf } from '../../src/model/paths';
import type { Channel } from '../../src/model/types';
import type { LoopbackTransport } from '../../src/ports/transport';
import type { MeshCoreSession } from '../../src/session/session';
import { encryptGrpTxt } from '../support/grpTxt';
import { makeSession } from '../support/harness';

// A known channel with an explicit slot index so sendChannelText can address it.
const channel: Channel = {
  key: 'ch:Outbound',
  name: 'Outbound',
  kind: 'public',
  idx: 5,
  secretHex: '00112233445566778899aabbccddeeff',
};

// RESP_OK is a bare 0x00 frame.
const RESP_OK = Uint8Array.from([0x00]);

/** Build a PUSH_CODE_LOG_RX_DATA (0x88) frame carrying a GRP_TXT mesh packet
 *  with the given channel-hash byte and a single-hop path. Layout:
 *    [0x88][snr*4 i8][rssi i8][header][path_len][path 1B][channel_hash][cipher…]
 *  header = (GRP_TXT=0x05 << 2) | FLOOD(0x01); path_len = 1 (hashCount=1,
 *  hashSize=1). hashCount must be ≥1 so the pending-send matcher accepts it. */
function logRxGrpTxtFrame(channelHash: number, cipherHex = 'deadbeef'): Uint8Array {
  const header = (0x05 << 2) | 0x01; // GRP_TXT, FLOOD route
  const pathLen = 0x01; // hashCount=1, hashSize=1
  const pathByte = 0xaa; // one repeater hop prefix
  const cipher = Buffer.from(cipherHex, 'hex'); // encrypted body ([MAC][ciphertext])
  const mesh = Buffer.concat([Buffer.from([header, pathLen, pathByte, channelHash]), cipher]);
  const frame = Buffer.concat([Buffer.from([0x88, 16, -40 & 0xff]), mesh]);
  return Uint8Array.from(frame);
}

/** Build a minimal 58-byte RESP_SELF_INFO (0x05) carrying only the
 *  `manual_add_contacts` byte at offset 47 — the radio's report of
 *  `_prefs.manual_add_contacts`, and the only field these tests read. */
function selfInfoFrame(manualAddContacts: number): Uint8Array {
  const frame = Buffer.alloc(58);
  frame[0] = 0x05; // RESP_SELF_INFO
  frame[47] = manualAddContacts;
  return Uint8Array.from(frame);
}

describe('MeshCoreSession command surface', () => {
  let transport: LoopbackTransport;
  let session: MeshCoreSession;

  beforeEach(() => {
    // makeSession registers its own onTestFinished teardown.
    ({ session, transport } = makeSession());
    transport.setState('connected');
    // Drain the handshake's burst of writes so per-test assertions on
    // `transport.sent` start from a clean slate.
    transport.sent.length = 0;
  });

  describe('sendChannelText', () => {
    it('writes the 0x03 channel-text frame for a known channel and returns ok', async () => {
      session.state.setChannels([channel]);

      const p = session.sendChannelText('ch:Outbound', 'hi there');
      await Promise.resolve();
      transport.receive(RESP_OK);
      const result = await p;

      expect(result.ok).toBe(true);
      expect(transport.sent).toHaveLength(1);
      const frame = Buffer.from(transport.sent[0]);
      expect(frame[0]).toBe(0x03); // CMD_SEND_CHAN_TXT_MSG
      expect(frame[1]).toBe(0); // flags
      expect(frame[2]).toBe(5); // channel idx
      // bytes 3..6 are the LE timestamp (non-deterministic); body follows at 7.
      expect(frame.subarray(7).toString('utf8')).toBe('hi there');
      // The returned channelHash matches the channel's derived hash byte.
      expect(result.channelHash).toBe(channelHashOf(channel));
      // The timestamp actually written into the frame comes back, so the
      // caller can register it and get timestamp-accurate relay attribution.
      expect(result.timestampUnix).toBe(frame.readUInt32LE(3));
    });

    it('fails cleanly when the channel slot is unknown', async () => {
      session.state.setChannels([{ ...channel, key: 'ch:NoSlot', idx: undefined }]);

      const result = await session.sendChannelText('ch:NoSlot', 'hi');

      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/no slot index/i);
      expect(transport.sent).toHaveLength(0);
    });

    it('resolves ok: false with the error code when the radio replies RESP_ERR', async () => {
      session.state.setChannels([channel]);

      const p = session.sendChannelText('ch:Outbound', 'hi there');
      await Promise.resolve();
      transport.receive(Uint8Array.from([0x01, 0x02])); // RESP_ERR ERR_CODE_NOT_FOUND
      const result = await p;

      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe(0x02);
      expect(result.timedOut).toBeUndefined();
      expect(result.error).toMatch(/rejected by radio/i);
      expect(result.channelHash).toBeUndefined();
    });

    it('reports a bare one-byte RESP_ERR as a rejection, not a lost connection', async () => {
      session.state.setChannels([channel]);

      const p = session.sendChannelText('ch:Outbound', 'hi there');
      await Promise.resolve();
      transport.receive(Uint8Array.from([0x01])); // RESP_ERR with no error byte
      const result = await p;

      expect(result.ok).toBe(false);
      expect(result.errorCode).toBeUndefined();
      expect(result.timedOut).toBeUndefined();
      expect(result.error).toMatch(/rejected by radio/i);
      expect(result.error).not.toMatch(/connection closed/i);
    });

    it('resolves ok: false with timedOut when the radio never answers', async () => {
      vi.useFakeTimers();
      try {
        session.state.setChannels([channel]);

        const p = session.sendChannelText('ch:Outbound', 'hi there');
        await vi.advanceTimersByTimeAsync(6_000);
        const result = await p;

        expect(transport.sent).toHaveLength(1);
        expect(result.ok).toBe(false);
        expect(result.timedOut).toBe(true);
        expect(result.channelHash).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('resolves ok: false as a lost connection, not a rejection, on disconnect mid-send', async () => {
      session.state.setChannels([channel]);

      const p = session.sendChannelText('ch:Outbound', 'hi there');
      await Promise.resolve();
      transport.setState('idle');
      const result = await p;

      expect(result.ok).toBe(false);
      expect(result.errorCode).toBeUndefined();
      expect(result.timedOut).toBeUndefined();
      expect(result.error).toMatch(/connection closed/i);
      expect(result.error).not.toMatch(/rejected/i);
    });

    it('refuses text the radio would truncate, without writing a frame', async () => {
      session.state.setChannels([channel]);

      // No owner known: the full 160-byte MAX_TEXT_LEN budget applies.
      const result = await session.sendChannelText('ch:Outbound', 'x'.repeat(161));

      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/161 bytes, max 160/);
      expect(transport.sent).toHaveLength(0);
    });

    it('counts the "<name>: " prefix and multi-byte UTF-8 against the budget', async () => {
      session.state.setChannels([channel]);
      session.state.setOwner({ name: 'Node', publicKeyHex: 'ab'.repeat(32), publicKeyShort: 'abab' });

      // "Node: " is 6 bytes, leaving 154; each '€' is 3 bytes in UTF-8.
      const tooLong = await session.sendChannelText('ch:Outbound', '€'.repeat(52)); // 156 bytes
      expect(tooLong.ok).toBe(false);
      expect(tooLong.error).toMatch(/156 bytes, max 154/);
      expect(transport.sent).toHaveLength(0);

      const p = session.sendChannelText('ch:Outbound', '€'.repeat(51)); // 153 bytes
      await Promise.resolve();
      transport.receive(RESP_OK);
      expect((await p).ok).toBe(true);
      expect(transport.sent).toHaveLength(1);
    });
  });

  describe('setPathHashMode', () => {
    it('writes the SET_PATH_HASH_MODE frame and updates radioSettings', async () => {
      const seen: number[] = [];
      session.events.on('radioSettings', (s) => seen.push(s.pathHashMode));

      const p = session.setPathHashMode(3);
      await Promise.resolve();
      transport.receive(Uint8Array.from([0x00])); // RESP_OK
      await p;

      expect(transport.sent).toHaveLength(1);
      const frame = Buffer.from(transport.sent[0]);
      // CMD_SET_PATH_HASH_MODE [0x3d][0x00][mode] — size 3 → mode byte 2.
      expect([...frame]).toEqual([0x3d, 0x00, 0x02]);
      expect(session.state.getRadioSettings().pathHashMode).toBe(3);
      expect(seen).toEqual([3]);
    });
  });

  describe('setRadioParams', () => {
    const params = {
      frequencyHz: 869_495_000,
      bandwidthHz: 250_000,
      spreadingFactor: 11,
      codingRate: 5,
      txPowerDbm: 14,
      repeatMode: false,
    };
    // RESP_ERR [0x01][ERR_CODE_ILLEGAL_ARG].
    const RESP_ERR_ILLEGAL_ARG = Uint8Array.from([0x01, 0x06]);
    /** Has a frame with this command byte been written yet? */
    const sentCmd = (cmd: number): boolean => transport.sent.some((f) => f[0] === cmd);

    it('applies modulation and TX power once both frames are acked', async () => {
      const seen: unknown[] = [];
      session.events.on('radioSettings', (s) => seen.push(s));

      const promise = session.setRadioParams(params);
      await vi.waitFor(() => expect(sentCmd(0x0b)).toBe(true)); // CMD_SET_RADIO_PARAMS
      transport.receive(RESP_OK);
      await vi.waitFor(() => expect(sentCmd(0x0c)).toBe(true)); // CMD_SET_RADIO_TX_POWER
      transport.receive(RESP_OK);

      await expect(promise).resolves.toBe(true);
      expect(session.state.getRadioSettings()).toMatchObject(params);
      expect(seen).toEqual([session.state.getRadioSettings()]);
    });

    it('keeps the acked modulation when the TX power is refused', async () => {
      const before = session.state.getRadioSettings();
      const seen: unknown[] = [];
      session.events.on('radioSettings', (s) => seen.push(s));

      const promise = session.setRadioParams(params);
      await vi.waitFor(() => expect(sentCmd(0x0b)).toBe(true));
      transport.receive(RESP_OK); // the radio is now on the new modulation
      await vi.waitFor(() => expect(sentCmd(0x0c)).toBe(true));
      transport.receive(RESP_ERR_ILLEGAL_ARG);

      await expect(promise).resolves.toBe(false);
      const { txPowerDbm, ...modulation } = params;
      expect(session.state.getRadioSettings()).toMatchObject({ ...modulation, txPowerDbm: before.txPowerDbm });
      expect(seen).toEqual([session.state.getRadioSettings()]);
    });

    it('changes nothing when the modulation is refused', async () => {
      const before = session.state.getRadioSettings();
      const seen: unknown[] = [];
      session.events.on('radioSettings', (s) => seen.push(s));

      const promise = session.setRadioParams(params);
      await vi.waitFor(() => expect(sentCmd(0x0b)).toBe(true));
      transport.receive(RESP_ERR_ILLEGAL_ARG);

      await expect(promise).resolves.toBe(false);
      expect(sentCmd(0x0c)).toBe(false);
      expect(session.state.getRadioSettings()).toEqual(before);
      expect(seen).toEqual([]);
    });
  });

  describe('setAdvertName', () => {
    it('stores the name cut the way the radio stores it', async () => {
      session.state.setOwner({ name: 'Node', publicKeyHex: 'ab'.repeat(32), publicKeyShort: 'abab' });
      const long = `${'a'.repeat(29)}€ tail`; // the euro sign straddles byte 31

      const promise = session.setAdvertName(long);
      await vi.waitFor(() => expect(transport.sent.some((f) => f[0] === 0x08)).toBe(true));
      const frame = Buffer.from(transport.sent.find((f) => f[0] === 0x08) as Uint8Array);
      expect(frame.subarray(1).toString('utf8')).toBe('a'.repeat(29));
      transport.receive(RESP_OK);

      await expect(promise).resolves.toBe(true);
      expect(session.state.getDeviceIdentity().name).toBe('a'.repeat(29));
      expect(session.state.getOwner()?.name).toBe('a'.repeat(29));
    });
  });

  describe('setChannel', () => {
    it('resolves true once the radio acks the write with RESP_OK', async () => {
      const promise = session.setChannel(5, 'Outbound', channel.secretHex as string);
      // setChannel awaits the shared RESP_OK/ERR ack FIFO; feed the ack.
      await vi.waitFor(() => expect(transport.sent).toHaveLength(1));
      const frame = Buffer.from(transport.sent[0]);
      expect(frame[0]).toBe(0x20); // CMD_SET_CHANNEL
      expect(frame[1]).toBe(5); // idx
      transport.receive(RESP_OK);
      await expect(promise).resolves.toBe(true);
    });
  });

  describe('reboot / sendSelfAdvert', () => {
    it('reboot writes the CMD_REBOOT frame', async () => {
      const result = await session.reboot();
      expect(result.ok).toBe(true);
      expect(transport.sent).toHaveLength(1);
      const frame = Buffer.from(transport.sent[0]);
      // CMD_REBOOT [0x13]"reboot".
      expect(frame[0]).toBe(0x13);
      expect(frame.subarray(1).toString('utf8')).toBe('reboot');
    });

    it('sendSelfAdvert writes a flood self-advert by default', async () => {
      const result = await session.sendSelfAdvert();
      expect(result.ok).toBe(true);
      expect(transport.sent).toHaveLength(1);
      // CMD_SEND_SELF_ADVERT [0x07][1] = flood.
      expect([...Buffer.from(transport.sent[0])]).toEqual([0x07, 0x01]);
    });

    it('sendSelfAdvert(false) writes a zero-hop self-advert', async () => {
      await session.sendSelfAdvert(false);
      expect([...Buffer.from(transport.sent[0])]).toEqual([0x07, 0x00]);
    });
  });

  describe('registerChannelSend + 0x88 relay attribution', () => {
    it('emits messagePathHeard when a heard relay matches a registered send', () => {
      // Registration alone is sufficient — the lib does not need to own the
      // message to surface the heard relay (the downstream app may own it).
      const messageId = 'chmsg-test-1';

      const channelHash = channelHashOf(channel);
      expect(channelHash).not.toBeNull();
      session.registerChannelSend({ messageId, channelHash: channelHash as number });

      const heard: Array<{ id: string; path: { id: string } }> = [];
      session.events.on('messagePathHeard', (p) => heard.push({ id: p.id, path: p.path }));

      // A repeater relays our send — the radio surfaces it as a 0x88 log_rx frame
      // whose GRP_TXT payload carries the same channel-hash byte.
      transport.receive(logRxGrpTxtFrame(channelHash as number));

      expect(heard).toHaveLength(1);
      expect(heard[0].id).toBe(messageId);
      expect(heard[0].path.id).toMatch(/^[0-9a-f]{16}$/);
    });

    it('credits a relay to the send carrying that plaintext timestamp', () => {
      // End-to-end tier-2 path: the channel secret is known, so the session
      // MAC-verifies and decrypts the observed packet and matches on the
      // timestamp inside it rather than on arrival order.
      session.state.setChannels([channel]);
      const channelHash = channelHashOf(channel) as number;

      // m1 goes out and is never relayed; m2 follows on the same channel.
      session.registerChannelSend({ messageId: 'm1', channelHash, timestampUnix: 1_768_616_501 });
      session.registerChannelSend({ messageId: 'm2', channelHash, timestampUnix: 1_768_616_502 });

      const heard: string[] = [];
      session.events.on('messagePathHeard', (p) => heard.push(p.id));

      const relay = encryptGrpTxt(channel.secretHex as string, {
        timestampUnix: 1_768_616_502,
        body: 'Me: second message',
      });
      transport.receive(logRxGrpTxtFrame(channelHash, relay));

      expect(heard).toEqual(['m2']);
    });

    it("ignores a stranger's message on a channel we can decrypt", () => {
      session.state.setChannels([channel]);
      const channelHash = channelHashOf(channel) as number;
      session.registerChannelSend({ messageId: 'm1', channelHash, timestampUnix: 1_768_616_501 });

      const heard: string[] = [];
      session.events.on('messagePathHeard', (p) => heard.push(p.id));

      const stranger = encryptGrpTxt(channel.secretHex as string, {
        timestampUnix: 1_768_616_777,
        body: 'Bob: not ours',
      });
      transport.receive(logRxGrpTxtFrame(channelHash, stranger));

      expect(heard).toEqual([]);
    });
  });

  describe('pending channel sends across the session lifecycle', () => {
    it('drops pending sends on stop so they cannot claim a relay later', () => {
      const channelHash = channelHashOf(channel) as number;
      session.registerChannelSend({ messageId: 'm1', channelHash });
      expect(session.rt.pendingChannelSends.size()).toBe(1);

      session.stop();

      expect(session.rt.pendingChannelSends.size()).toBe(0);
    });

    it('drops pending sends on disconnect so a reconnect starts clean', () => {
      const channelHash = channelHashOf(channel) as number;
      session.registerChannelSend({ messageId: 'm1', channelHash });

      transport.setState('idle');

      expect(session.rt.pendingChannelSends.size()).toBe(0);
    });

    it('does not attribute the first relay after a reconnect to a stale send', () => {
      const channelHash = channelHashOf(channel) as number;
      session.registerChannelSend({ messageId: 'stale', channelHash });

      const heard: string[] = [];
      session.events.on('messagePathHeard', (p) => heard.push(p.id));

      transport.setState('idle');
      transport.setState('connected');
      transport.receive(logRxGrpTxtFrame(channelHash));

      expect(heard).toEqual([]);
    });
  });

  describe('setOtherParams', () => {
    // CMD_SET_OTHER_PARAMS is [0x26][manual_add_contacts][telemetry flags]
    //   [advert_loc_policy][multi_acks]. Byte 1 is NOT reserved — the firmware
    //   assigns _prefs.manual_add_contacts from it before any length guard, so
    //   every telemetry save rewrites the radio's auto-add pref.
    const policy = { base: 2, loc: 1, env: 0, multiAcks: 2 } as const;

    /** Pick the SET_OTHER_PARAMS write out of the log — the handshake keeps
     *  writing in the background, so a fixed index isn't dependable. */
    const sentOtherParams = (): Buffer | undefined => transport.sent.map((f) => Buffer.from(f)).find((f) => f[0] === 0x26);

    it('preserves the manual-add byte the radio reported when the caller omits it', async () => {
      // RESP_SELF_INFO byte 47 is the only place the app learns the radio's
      // real pref; saving telemetry must not silently turn auto-add back on.
      transport.receive(selfInfoFrame(1));
      expect(session.state.getAutoAddConfig().manualAddContacts).toBe(1);

      const promise = session.setOtherParams(policy, true);
      await vi.waitFor(() => expect(sentOtherParams()).toBeDefined());
      const frame = sentOtherParams() as Buffer;
      expect(frame[1]).toBe(1); // the radio's value, not a hardcoded 0
      expect(frame[2]).toBe((0 << 4) | (1 << 2) | 2); // env/loc/base
      expect(frame[3]).toBe(1); // advert_loc_policy — share position
      expect(frame[4]).toBe(2); // multi_acks

      transport.receive(RESP_OK);
      await expect(promise).resolves.toBe(true);
      expect(session.state.getAutoAddConfig().manualAddContacts).toBe(1);
    });

    it('writes an explicitly passed manual-add byte in preference to the stored one', async () => {
      transport.receive(selfInfoFrame(1));
      const seen: number[] = [];
      session.events.on('autoAddConfig', (c) => seen.push(c.manualAddContacts));

      const promise = session.setOtherParams(policy, false, 0);
      await vi.waitFor(() => expect(sentOtherParams()).toBeDefined());
      expect((sentOtherParams() as Buffer)[1]).toBe(0);

      transport.receive(RESP_OK);
      await expect(promise).resolves.toBe(true);
      // The radio now holds 0, so the mirrored pref follows it and a later
      // omitted argument preserves 0 instead of resurrecting the stale 1.
      expect(session.state.getAutoAddConfig().manualAddContacts).toBe(0);
      expect(seen).toEqual([0]);
    });
  });
});
