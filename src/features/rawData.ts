import { Buffer } from 'node:buffer';
import { CMD, PUSH, RESP } from '../protocol/codes';
import * as drain from './drain';
import type { Feature, FeatureContext } from './feature';

// Raw / control / channel datagrams (firmware: companion_radio/MyMesh.cpp).
// Four low-level send variants plus two inbound handlers. These carry custom
// application bytes (not chat text); like PUSH_RAW_DATA (owned by repeaterAdmin)
// the inbound frames are decoded and logged — there is no app consumer yet, so
// no bus event is emitted (that would be IPC/UI scope).

// Firmware MAX_GROUP_DATA_LENGTH = MAX_PACKET_PAYLOAD(184) − CIPHER_BLOCK_SIZE(16)
// − 3 (the data_type + length header inside the encrypted datagram). Firmware
// refuses a longer CMD_SEND_CHANNEL_DATA payload: v1.18 up front, v1.17 when it
// builds the datagram. (Firmware MAX_CHANNEL_DATA_LENGTH, 167, bounds the
// inbound frame, not what can be sent.)
const MAX_GROUP_DATA_LENGTH = 165;
// path_len value meaning "flood" (no explicit path) — firmware OUT_PATH_UNKNOWN.
const PATH_FLOOD = 0xff;
// Firmware MAX_PATH_SIZE: the most path bytes an encoded path_len may describe.
const MAX_PATH_SIZE = 64;
// First FIRMWARE_VER_CODE (v1.18) that reads CMD_SEND_RAW_DATA's path_len as
// an encoded path length rather than a byte count.
const ENCODED_RAW_PATH_LEN_VER = 14;
// First FIRMWARE_VER_CODE whose DEVICE_INFO reports path_hash_mode. Below it
// the radio has only 1-byte path hashes, whatever the session assumes.
const PATH_HASH_MODE_VER = 10;
// data_type 0 is reserved (firmware DATA_TYPE_RESERVED).
const DATA_TYPE_RESERVED = 0x0000;

// ---- Encoders ----------------------------------------------------------

// CMD_SEND_RAW_DATA: [0x19][path_len u8][path bytes][payload]. payload must be
// ≥4 bytes; flood is unsupported. With `hashSize` (firmware ≥ v1.18), path_len
// is the encoded path length — bits 7-6 = hashSize-1, bits 5-0 = hop count —
// that firmware checks with Packet::isValidPathLen (≤64 path bytes). Without
// it, path_len is the raw byte count 0..127 that older firmware reads; the two
// agree for 1-byte hashes.
export function encodeSendRawData(opts: { pathHex: string; payload: Buffer; hashSize?: 1 | 2 | 3 }): Buffer {
  const path = Buffer.from(opts.pathHex, 'hex');
  let pathLen = path.length;
  if (opts.hashSize === undefined) {
    if (path.length > 127) {
      throw new Error(`raw data path is ${path.length}B, max 127 (flood not supported)`);
    }
  } else {
    if (path.length % opts.hashSize !== 0) {
      throw new Error(`raw data path is ${path.length}B, not a multiple of the ${opts.hashSize}B path hash`);
    }
    if (path.length > MAX_PATH_SIZE) {
      throw new Error(`raw data path is ${path.length}B, max ${MAX_PATH_SIZE} (flood not supported)`);
    }
    // An empty (zero-hop) path stays 0, as packOutPathLen writes it.
    if (path.length > 0) pathLen = ((opts.hashSize - 1) << 6) | (path.length / opts.hashSize);
  }
  if (opts.payload.length < 4) {
    throw new Error(`raw data payload must be ≥4 bytes, got ${opts.payload.length}`);
  }
  return Buffer.concat([Buffer.from([CMD.SEND_RAW_DATA, pathLen]), path, opts.payload]);
}

// CMD_SEND_CONTROL_DATA: [0x37][control_data]. The first data byte's high bit
// must be set (firmware guard).
export function encodeSendControlData(payload: Buffer): Buffer {
  if (payload.length < 1) throw new Error('control data must not be empty');
  if ((payload[0] & 0x80) === 0) {
    throw new Error('control data first byte must have its high bit (0x80) set');
  }
  return Buffer.concat([Buffer.from([CMD.SEND_CONTROL_DATA]), payload]);
}

// CMD_SEND_CHANNEL_DATA: [0x3e][channel_idx][0xff flood][data_type u16 LE][payload].
// Only the flood form is exposed (group-channel datagrams broadcast); a
// path-routed channel send is not surfaced.
export function encodeSendChannelData(opts: { channelIdx: number; dataType: number; payload: Buffer }): Buffer {
  if (opts.dataType === DATA_TYPE_RESERVED) {
    throw new Error('channel data_type 0 is reserved');
  }
  if (opts.payload.length > MAX_GROUP_DATA_LENGTH) {
    throw new Error(`channel data payload is ${opts.payload.length}B, max ${MAX_GROUP_DATA_LENGTH}`);
  }
  const header = Buffer.alloc(5);
  header[0] = CMD.SEND_CHANNEL_DATA;
  header[1] = opts.channelIdx & 0xff;
  header[2] = PATH_FLOOD;
  header.writeUInt16LE(opts.dataType & 0xffff, 3);
  return Buffer.concat([header, opts.payload]);
}

// CMD_SEND_RAW_PACKET: [0x41][priority u8][raw packet bytes]. The packet must be
// at least 2 bytes (a parseable mesh packet header).
export function encodeSendRawPacket(opts: { priority: number; packetHex: string }): Buffer {
  const packet = Buffer.from(opts.packetHex, 'hex');
  if (packet.length < 2) {
    throw new Error(`raw packet must be ≥2 bytes, got ${packet.length}`);
  }
  return Buffer.concat([Buffer.from([CMD.SEND_RAW_PACKET, opts.priority & 0xff]), packet]);
}

// ---- Decoders ----------------------------------------------------------

/** An inbound group-channel datagram (RESP_CHANNEL_DATA_RECV). */
export interface ChannelDataRecv {
  snrDb: number;
  channelIdx: number;
  /** Sender path length (or 0xff when the packet was not route-flood). */
  pathLen: number;
  dataType: number;
  dataHex: string;
}

// RESP_CHANNEL_DATA_RECV:
//   [0x1b][snr×4 i8][rsv][rsv][channel_idx][path_len][data_type u16 LE][data_len][data]
export function decodeChannelDataRecv(frame: Buffer): ChannelDataRecv | null {
  if (frame.length < 9) return null;
  const dataLen = frame[8];
  if (frame.length < 9 + dataLen) return null;
  return {
    snrDb: frame.readInt8(1) / 4,
    channelIdx: frame[4],
    pathLen: frame[5],
    dataType: frame.readUInt16LE(6),
    dataHex: frame.subarray(9, 9 + dataLen).toString('hex'),
  };
}

/** An inbound zero-hop control datagram (PUSH_CONTROL_DATA). */
export interface ControlData {
  snrDb: number;
  rssi: number;
  pathLen: number;
  payloadHex: string;
}

// PUSH_CONTROL_DATA: [0x8e][snr×4 i8][rssi i8][path_len u8][payload bytes].
export function decodeControlData(frame: Buffer): ControlData | null {
  if (frame.length < 4) return null;
  return {
    snrDb: frame.readInt8(1) / 4,
    rssi: frame.readInt8(2),
    pathLen: frame[3],
    payloadHex: frame.subarray(4).toString('hex'),
  };
}

// ---- Inbound feature ---------------------------------------------------

export const rawDataFeature: Feature = {
  handles: [RESP.CHANNEL_DATA_RECV, PUSH.CONTROL_DATA],
  handle: (code, frame, ctx) => {
    if (code === RESP.CHANNEL_DATA_RECV) {
      const parsed = decodeChannelDataRecv(frame);
      if (parsed) {
        ctx.log.debug(
          `channel_data ch=${parsed.channelIdx} type=0x${parsed.dataType.toString(16)} len=${parsed.dataHex.length / 2}`,
        );
      }
      // Queued offline + tickled via PUSH_MSG_WAITING like chat messages; keep
      // the drain pump going so the rest of the queue is pulled.
      if (drain.isDraining(ctx)) drain.pumpAfterRecv(ctx);
      return;
    }
    // PUSH.CONTROL_DATA — a live datagram, not queued.
    const parsed = decodeControlData(frame);
    if (parsed) {
      ctx.log.trace(`control_data snr=${parsed.snrDb} rssi=${parsed.rssi} len=${parsed.payloadHex.length / 2}`);
    }
  },
};

// ---- Session-facing functions ------------------------------------------

/** Send raw bytes DIRECT along a known path (CMD_SEND_RAW_DATA). */
export async function sendRawData(ctx: FeatureContext, opts: { pathHex: string; payload: Buffer }): Promise<void> {
  // The path's hops are the radio's path-hash size, as for setContactPath.
  const verCode = ctx.state.getDeviceInfo().firmwareVerCode;
  const pathHashMode = ctx.state.getRadioSettings().pathHashMode;
  // Firmware with path-hash modes but before v1.18 (ver codes 10-13; seen on
  // v1.17.1) parses CMD_SEND_RAW_DATA's path_len as a byte count but sends the
  // path with it read as an encoded path length (hash size in bits 7-6). The
  // two agree only for 1-byte hashes, so with 2- or 3-byte hashes no path_len
  // value sends the right path: refuse before writing.
  if (verCode >= PATH_HASH_MODE_VER && verCode < ENCODED_RAW_PATH_LEN_VER && pathHashMode !== 1) {
    throw new Error(
      `sendRawData needs 1-byte path hashes on firmware ver code ${verCode} (before v1.18); ` +
        `the radio uses ${pathHashMode}-byte hashes, which this firmware cannot send raw data over`,
    );
  }
  const hashSize = verCode >= ENCODED_RAW_PATH_LEN_VER ? pathHashMode : undefined;
  await ctx.request(encodeSendRawData({ ...opts, hashSize }));
}

/** Send a zero-hop control datagram (CMD_SEND_CONTROL_DATA). */
export async function sendControlData(ctx: FeatureContext, payload: Buffer): Promise<void> {
  await ctx.request(encodeSendControlData(payload));
}

/** Broadcast a group-channel datagram (CMD_SEND_CHANNEL_DATA, flood). */
export async function sendChannelData(
  ctx: FeatureContext,
  opts: { channelIdx: number; dataType: number; payload: Buffer },
): Promise<void> {
  await ctx.request(encodeSendChannelData(opts));
}

/** Transmit a fully-formed mesh packet (CMD_SEND_RAW_PACKET). */
export async function sendRawPacket(ctx: FeatureContext, opts: { priority: number; packetHex: string }): Promise<void> {
  await ctx.request(encodeSendRawPacket(opts));
}
