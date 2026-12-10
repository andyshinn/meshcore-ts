import { Buffer } from 'node:buffer';
import { CMD, PERM_BITS, REQ_TYPE, type STATS_TYPE } from './codes';
import { parsePublicKey } from './pubkey';

// PUSH_LOGIN_SUCCESS (firmware: companion_radio/MyMesh.cpp:676-700). Two
// shapes exist on the wire:
//   - Legacy: [0x85][0 is_admin][6B pubkey prefix]                       (8B)
//   - v6+:    [0x85][perms u8][6B prefix][tag u32 LE][acl_perms u8][fw_ver u8] (14B)
// The longer form is the one current firmware sends; we tolerate the short
// form so older repeaters still parse.
export interface LoginSuccess {
  permissions: number;
  pubKeyPrefixHex: string;
  serverTagHex: string | null;
  aclPermissions: number | null;
  firmwareVerLevel: number | null;
  isAdmin: boolean;
  /** ACL role granted by this login: `'admin'` when `isAdmin`, else
   *  {@link decodeAclRole} of `aclPermissions` (`'guest'` on the legacy form). A
   *  firmware ≥ v1.19 repeater or sensor answers its read-only password
   *  (`set ro.password`) with `'readOnly'` (simple_repeater/MyMesh.cpp:117-118,
   *  simple_sensor/SensorMesh.cpp:449-450); a saved ACL entry keeps its own role
   *  whichever shared password it logs in with (MyMesh.cpp:138). */
  role: AclRole;
}

export function parseLoginSuccess(frame: Buffer): LoginSuccess | null {
  if (frame.length < 8) return null;
  const permissions = frame[1];
  const pubKeyPrefixHex = frame.subarray(2, 8).toString('hex');
  if (frame.length >= 14) {
    // frame[1] is NOT a role byte — the repeater firmware sends it as a plain
    // boolean (`reply_data[6] = client->isAdmin() ? 1 : 0`), so testing its low
    // bit is correct here. frame[12] IS the raw ACL role byte, where the low 2
    // bits are a VALUE (PERM_ACL_ADMIN = 3): read-only (1) and read-write (2)
    // must not be read as admin, hence the mask-and-compare.
    const isAdmin = (permissions & 0x01) !== 0 || (frame[12] & 0x03) === 0x03;
    return {
      permissions,
      pubKeyPrefixHex,
      serverTagHex: frame.subarray(8, 12).toString('hex'),
      aclPermissions: frame[12],
      firmwareVerLevel: frame[13],
      isAdmin,
      role: isAdmin ? 'admin' : decodeAclRole(frame[12]),
    };
  }
  return {
    permissions,
    pubKeyPrefixHex,
    serverTagHex: null,
    aclPermissions: null,
    firmwareVerLevel: null,
    isAdmin: permissions !== 0,
    role: permissions !== 0 ? 'admin' : 'guest',
  };
}

// PUSH_LOGIN_FAIL: [0x86][0 reserved][6B pubkey prefix].
export interface LoginFail {
  pubKeyPrefixHex: string;
}

export function parseLoginFail(frame: Buffer): LoginFail | null {
  if (frame.length < 8) return null;
  return { pubKeyPrefixHex: frame.subarray(2, 8).toString('hex') };
}

// PUSH_RAW_DATA: [0x84][snr*4 i8][rssi i8][0xff reserved][raw bytes].
export interface RawData {
  snrDb: number;
  rssi: number;
  payloadHex: string;
}

export function parseRawData(frame: Buffer): RawData | null {
  if (frame.length < 4) return null;
  return {
    snrDb: frame.readInt8(1) / 4,
    rssi: frame.readInt8(2),
    payloadHex: frame.subarray(4).toString('hex'),
  };
}

// PUSH_BINARY_RESPONSE: [0x8c][0 reserved][tag u32 LE][response bytes...].
// The `tag` matches the u32 the firmware echoed in RESP_SENT for the
// originating CMD_SEND_ANON_REQ / CMD_SEND_BINARY_REQ — use it to route the
// response back to the awaiter.
export interface BinaryResponse {
  tagHex: string;
  payloadHex: string;
  payload: Buffer;
}

export function parseBinaryResponse(frame: Buffer): BinaryResponse | null {
  if (frame.length < 6) return null;
  const payload = frame.subarray(6);
  return {
    tagHex: frame.subarray(2, 6).toString('hex'),
    payloadHex: payload.toString('hex'),
    payload,
  };
}

// PUSH_TRACE_DATA frame layout, firmware MyMesh.cpp:820-834.
//
//   [0]    code 0x89
//   [1]    reserved (0)
//   [2]    path_len  (u8) — TOTAL BYTES in the path_hashes block
//   [3]    flags     (u8) — bits 0..1 encode per-hop hash size: bytesPerHash = 1 << (flags & 0x03)
//   [4..7] tag       (u32 LE)
//   [8..11] auth_code(u32 LE)
//   [12 .. 12+path_len-1]        path_hashes (path_len bytes)
//   [12+path_len .. +hopCount-1] path_snrs   (hopCount bytes, each i8 = snr×4)
//   [12+path_len+hopCount]       final SNR   (i8 = snr×4, "to this node")
//
// hopCount = path_len / bytesPerHash.  There is NO pubkey-prefix field.
export interface TraceData {
  tagHex: string;
  authHex: string;
  flags: number;
  pathHashSize: number;
  hops: Array<{ hashHex: string; snrDb: number }>;
  finalSnrDb: number;
}

export function parseTraceData(frame: Buffer): TraceData | null {
  // Minimum frame: header(12) + at least 1 SNR byte even with empty path = 13
  if (frame.length < 13) return null;
  const pathLen = frame[2];
  const flags = frame[3];
  const pathHashSize = 1 << (flags & 0x03);
  const tagHex = frame.subarray(4, 8).toString('hex');
  const authHex = frame.subarray(8, 12).toString('hex');
  const hopCount = Math.floor(pathLen / pathHashSize);
  // Guard: need 12 header bytes + pathLen hash bytes + hopCount SNR bytes + 1 final SNR byte
  if (frame.length < 12 + pathLen + hopCount + 1) return null;
  const hops: Array<{ hashHex: string; snrDb: number }> = [];
  const snrBase = 12 + pathLen;
  for (let k = 0; k < hopCount; k += 1) {
    const hashHex = frame.subarray(12 + k * pathHashSize, 12 + (k + 1) * pathHashSize).toString('hex');
    hops.push({ hashHex, snrDb: frame.readInt8(snrBase + k) / 4 });
  }
  const finalSnrDb = frame.readInt8(snrBase + hopCount) / 4;
  return { tagHex, authHex, flags, pathHashSize, hops, finalSnrDb };
}

// ACL list response body (inside PUSH_BINARY_RESPONSE payload, after the 4B
// tag we already stripped in parseBinaryResponse). Repeating 7-byte entries:
//   [6B pubkey prefix][1B perms]
// Firmware: simple_repeater/MyMesh.cpp handleRequest(REQ_TYPE_GET_ACCESS_LIST).

/** ACL role, decoded from the low 2 bits of a permissions byte. Mirrors the
 *  firmware's helpers/ClientACL.h PERM_ACL_GUEST/READ_ONLY/READ_WRITE/ADMIN. */
export type AclRole = 'guest' | 'readOnly' | 'readWrite' | 'admin';

/** Decode the ACL role out of a raw permissions byte. The low 2 bits hold a
 *  role VALUE (0..3), not independent flag bits — the firmware's own test is
 *  `(permissions & PERM_ACL_ROLE_MASK) == PERM_ACL_ADMIN`. Bits above the role
 *  mask are reserved and ignored. */
export function decodeAclRole(permissions: number): AclRole {
  switch (permissions & PERM_BITS.ACL_ROLE_MASK) {
    case PERM_BITS.ACL_ADMIN:
      return 'admin';
    case PERM_BITS.ACL_READ_WRITE:
      return 'readWrite';
    case PERM_BITS.ACL_READ_ONLY:
      return 'readOnly';
    default:
      return 'guest';
  }
}

export interface AclEntry {
  pubKeyPrefixHex: string;
  /** Raw permissions byte as sent by the repeater (role bits + reserved bits). */
  permissions: number;
  /** Decoded role — the authoritative reading of the low 2 bits. */
  role: AclRole;
  /** Convenience for `role === 'admin'` (PERM_ACL_ADMIN, role bits 0b11). */
  isAdmin: boolean;
  /** Convenience for `role === 'guest'` (PERM_ACL_GUEST, role bits 0b00). */
  isGuest: boolean;
}

export function parseAclList(payload: Buffer): AclEntry[] {
  const out: AclEntry[] = [];
  for (let i = 0; i + 7 <= payload.length; i += 7) {
    const perms = payload[i + 6];
    // Deleted entries carry permissions == 0 — the firmware skips those when it
    // builds the list, and trailing padding decodes identically. meshcore_py's
    // parse_acl additionally drops all-zero pubkey prefixes; do both so padding
    // never surfaces as a bogus guest entry.
    if (perms === 0) continue;
    const pubKeyPrefixHex = payload.subarray(i, i + 6).toString('hex');
    if (pubKeyPrefixHex === '000000000000') continue;
    const role = decodeAclRole(perms);
    out.push({
      pubKeyPrefixHex,
      permissions: perms,
      role,
      isAdmin: role === 'admin',
      isGuest: role === 'guest',
    });
  }
  return out;
}

// Neighbours response body (inside PUSH_BINARY_RESPONSE payload, after the
// tag). Firmware: MyMeshRepeater.cpp:279-374. Layout:
//   [total u16 LE][returned u16 LE]
//   then per-entry: [prefix (prefixLen bytes)][heard_secs_ago u32 LE][snr i8]
// The prefix length is whatever we asked for in the request; we re-use it
// here so the caller doesn't have to thread it through.
export interface Neighbour {
  pubKeyPrefixHex: string;
  heardSecsAgo: number;
  snrDb: number;
}

export interface NeighboursPage {
  total: number;
  neighbours: Neighbour[];
}

export function parseNeighbours(payload: Buffer, prefixLen: number): NeighboursPage | null {
  if (payload.length < 4) return null;
  const total = payload.readUInt16LE(0);
  const returned = payload.readUInt16LE(2);
  const entrySize = prefixLen + 4 + 1;
  const neighbours: Neighbour[] = [];
  let off = 4;
  for (let i = 0; i < returned; i += 1) {
    if (off + entrySize > payload.length) break;
    neighbours.push({
      pubKeyPrefixHex: payload.subarray(off, off + prefixLen).toString('hex'),
      heardSecsAgo: payload.readUInt32LE(off + prefixLen),
      snrDb: payload.readInt8(off + prefixLen + 4) / 4,
    });
    off += entrySize;
  }
  return { total, neighbours };
}

// Owner info response body: ASCII text — firmware version, node name, owner
// info — separated by newlines, optionally null-terminated. Firmware:
// MyMeshRepeater.cpp:375-377.
export interface OwnerInfo {
  firmwareVersion: string;
  nodeName: string;
  ownerInfo: string;
}

export function parseOwnerInfo(payload: Buffer): OwnerInfo {
  const nullIdx = payload.indexOf(0);
  const text = (nullIdx === -1 ? payload : payload.subarray(0, nullIdx)).toString('utf8');
  const lines = text.split(/\r?\n/);
  return {
    firmwareVersion: lines[0] ?? '',
    nodeName: lines[1] ?? '',
    ownerInfo: lines.slice(2).join('\n'),
  };
}

// Anon OWNER response body (ANON_REQ_TYPE_OWNER via CMD_SEND_ANON_REQ). This is
// a DIFFERENT wire shape from the login-gated REQ_TYPE_GET_OWNER_INFO parsed by
// parseOwnerInfo above. After parseBinaryResponse strips the 4-byte tag, the
// remaining body is (firmware simple_repeater/MyMesh.cpp handleAnonOwnerReq):
//   [now u32 LE]            — the repeater's RTC clock (for clock-sync)
//   [node_name "\n" owner_info "\0"…]
// so there is no firmware-version field here — we map name→nodeName,
// owner→ownerInfo and leave firmwareVersion empty to keep the OwnerInfo shape.
// Mirrors meshcore_py binary.py req_owner_sync. Returns null if the body is too
// short to even hold the `now` header.
export function parseAnonOwnerInfo(payload: Buffer): OwnerInfo | null {
  if (payload.length < 4) return null;
  const text = payload.subarray(4).toString('utf8');
  const nl = text.indexOf('\n');
  const rawName = nl === -1 ? text : text.slice(0, nl);
  const rawOwner = nl === -1 ? '' : text.slice(nl + 1);
  const stripNull = (s: string): string => {
    const i = s.indexOf('\0');
    return i === -1 ? s : s.slice(0, i);
  };
  return { firmwareVersion: '', nodeName: stripNull(rawName), ownerInfo: stripNull(rawOwner) };
}

// RESP_CODE_STATS reply to CMD_GET_STATS. Second byte is the subtype echo;
// remaining bytes depend on subtype. Firmware: MyMesh.cpp:1822-1872.
export type LocalStats =
  | {
      kind: 'core';
      battMv: number;
      uptimeSecs: number;
      errFlags: number;
      queueLen: number;
    }
  | {
      kind: 'radio';
      noiseFloor: number;
      lastRssi: number;
      lastSnrDb: number;
      txAirSecs: number;
      rxAirSecs: number;
    }
  | {
      kind: 'packets';
      recv: number;
      sent: number;
      nSentFlood: number;
      nSentDirect: number;
      nRecvFlood: number;
      nRecvDirect: number;
      nRecvErrors: number;
    };

export function parseLocalStats(frame: Buffer): LocalStats | null {
  if (frame.length < 2) return null;
  const subtype = frame[1];
  const b = frame.subarray(2);
  if (subtype === 0x00 && b.length >= 9) {
    return {
      kind: 'core',
      battMv: b.readUInt16LE(0),
      uptimeSecs: b.readUInt32LE(2),
      errFlags: b.readUInt16LE(6),
      queueLen: b.readUInt8(8),
    };
  }
  if (subtype === 0x01 && b.length >= 12) {
    return {
      kind: 'radio',
      noiseFloor: b.readInt16LE(0),
      lastRssi: b.readInt8(2),
      lastSnrDb: b.readInt8(3) / 4,
      txAirSecs: b.readUInt32LE(4),
      rxAirSecs: b.readUInt32LE(8),
    };
  }
  if (subtype === 0x02 && b.length >= 28) {
    return {
      kind: 'packets',
      recv: b.readUInt32LE(0),
      sent: b.readUInt32LE(4),
      nSentFlood: b.readUInt32LE(8),
      nSentDirect: b.readUInt32LE(12),
      nRecvFlood: b.readUInt32LE(16),
      nRecvDirect: b.readUInt32LE(20),
      nRecvErrors: b.readUInt32LE(24),
    };
  }
  return null;
}

// ---- Encoders (admin command framing) ----------------------------------

// CMD_SEND_STATUS_REQ (firmware: companion_radio/MyMesh.cpp):
//   [0x1b][32B recipient pub_key]
// Radio replies with RESP_SENT (tag + est_timeout). The actual status payload
// arrives later as PUSH_STATUS_RESPONSE, matched by the node's key prefix
// only, so whatever that node sends next (a telemetry push, a late reply to an
// earlier request) is handed over as the status. The session sends status
// requests with CMD_SEND_BINARY_REQ and buildStatusReqData instead.
export function buildSendStatusReq(destPublicKeyHex: string): Buffer {
  const pubkey = parsePublicKey(destPublicKeyHex, 'status req');
  const out = Buffer.alloc(1 + 32);
  out[0] = CMD.SEND_STATUS_REQ;
  pubkey.copy(out, 1, 0, 32);
  return out;
}

// CMD_SEND_TELEMETRY_REQ (firmware: companion_radio/MyMesh.cpp).
//   [0x27][3B reserved/filter][32B recipient pub_key]
// The 3 reserved bytes after the opcode are placeholder filter flags in the
// firmware path that takes len >= 4 + PUB_KEY_SIZE; we zero them.
export function buildSendTelemetryReq(destPublicKeyHex: string): Buffer {
  const pubkey = parsePublicKey(destPublicKeyHex, 'telemetry req');
  const out = Buffer.alloc(4 + 32);
  out[0] = CMD.SEND_TELEMETRY_REQ;
  // bytes 1..3 stay zero
  pubkey.copy(out, 4, 0, 32);
  return out;
}

// CMD_SEND_TELEMETRY_REQ, 'self' form (firmware: companion_radio/MyMesh.cpp,
// the `len == 4` branch): [0x27][3B reserved]. No pubkey: the radio reads its
// own battery / MCU temperature / sensors and answers at once with
// PUSH_TELEMETRY_RESPONSE [0x8b][0x00][6B own pubkey prefix][LPP]. Nothing goes
// on the air and no RESP_SENT is sent. Firmware without this branch answers
// RESP_ERR ERR_CODE_UNSUPPORTED_CMD.
export function buildSendSelfTelemetryReq(): Buffer {
  return Buffer.from([CMD.SEND_TELEMETRY_REQ, 0, 0, 0]);
}

/** Which telemetry groups a request asks for. Mirrors the firmware's
 *  TELEM_PERM_* bits: base (battery) 0x01, location 0x02, environment 0x04. */
export interface TelemetryPermsMask {
  base: boolean;
  loc: boolean;
  env: boolean;
}

// REQ_TYPE_GET_TELEMETRY_DATA request body for CMD_SEND_BINARY_REQ:
//   [0x03][~mask][0][0][0][4B random]
// The byte after the type is an INVERSE permission mask (`perm_mask =
// ~payload[1]`; 0x00 asks for everything). How it's applied depends on the
// node answering:
//   - repeater (simple_repeater): uses ~mask as is, but forces 0 for a guest,
//     and always includes battery voltage and MCU temperature;
//   - sensor (simple_sensor): uses ~mask as is; ACL permissions are ignored;
//   - companion (another chat node): ANDs ~mask with what its telemetry modes
//     and our contact flags allow, and sends NO reply at all when the base
//     bit is cleared — a request with base:false to a companion times out.
// The trailing random bytes keep the packet hash unique so repeats aren't
// dropped as duplicates.
export function buildTelemetryReqData(
  mask: TelemetryPermsMask = { base: true, loc: true, env: true },
  random: Buffer = randomBytes4(),
): Buffer {
  const bits = (mask.base ? 0x01 : 0) | (mask.loc ? 0x02 : 0) | (mask.env ? 0x04 : 0);
  const out = Buffer.alloc(9);
  out[0] = REQ_TYPE.GET_TELEMETRY_DATA;
  out[1] = ~bits & 0xff;
  random.copy(out, 5, 0, 4);
  return out;
}

// REQ_TYPE_GET_STATUS request body for CMD_SEND_BINARY_REQ:
//   [0x01][0][0][0][0][4B random]
// The same bytes the companion puts after the tag for CMD_SEND_STATUS_REQ
// (BaseChatMesh::sendRequest(recipient, req_type, ...): req_type, 4 reserved
// zero bytes, 4 random bytes), so the request on the air is the same. Sent
// this way, the companion matches the reply by its tag (`pending_req`) rather
// than by the node's key prefix, and hands it over as PUSH_BINARY_RESPONSE.
export function buildStatusReqData(random: Buffer = randomBytes4()): Buffer {
  const out = Buffer.alloc(9);
  out[0] = REQ_TYPE.GET_STATUS;
  random.copy(out, 5, 0, 4);
  return out;
}

function randomBytes4(): Buffer {
  const out = Buffer.alloc(4);
  for (let i = 0; i < 4; i += 1) out[i] = Math.floor(Math.random() * 256);
  return out;
}

// CMD_SEND_LOGIN: [0x1a][32B dest pubkey][ASCII password...] (firmware:
// MyMesh.cpp:1500-1521). Firmware appends a null terminator beyond `len`, so we
// pass the password as-is — no need to send a trailing 0.
export function buildSendLogin(destPublicKeyHex: string, password: string): Buffer {
  const pubkey = parsePublicKey(destPublicKeyHex, 'login');
  const pw = Buffer.from(password, 'utf8');
  const out = Buffer.alloc(1 + 32 + pw.length);
  out[0] = CMD.SEND_LOGIN;
  pubkey.copy(out, 1, 0, 32);
  pw.copy(out, 1 + 32);
  return out;
}

// CMD_LOGOUT: [0x1d][32B dest pubkey]. Firmware MyMesh.cpp:1656-1659.
export function buildLogout(destPublicKeyHex: string): Buffer {
  const pubkey = parsePublicKey(destPublicKeyHex, 'logout');
  const out = Buffer.alloc(1 + 32);
  out[0] = CMD.LOGOUT;
  pubkey.copy(out, 1, 0, 32);
  return out;
}

// CMD_SEND_ANON_REQ: [0x39][32B dest pubkey][N data bytes]. Firmware requires
// `len > 1 + PUB_KEY_SIZE` (so data must be ≥1 byte). The data sub-type is
// either a password (sub-type byte starts with ASCII), or one of the ANON_REQ
// query types (0x01..0x03). Firmware: MyMesh.cpp:1522-1542.
export function buildSendAnonReq(destPublicKeyHex: string, data: Buffer): Buffer {
  const pubkey = parsePublicKey(destPublicKeyHex, 'anon_req');
  if (data.length === 0) throw new Error('anon_req data must be ≥1 byte');
  const out = Buffer.alloc(1 + 32 + data.length);
  out[0] = CMD.SEND_ANON_REQ;
  pubkey.copy(out, 1, 0, 32);
  data.copy(out, 1 + 32);
  return out;
}

// CMD_SEND_TRACE_PATH: [0x24][tag u32 LE][auth u32 LE][flags u8][path bytes...]
// Firmware checks `len > 10`, so we always emit ≥1 path byte. flags bits 0..1
// encode the per-hop hash size (path length must be multiple of 1<<size).
// Firmware: MyMesh.cpp:1721-1746.
export function buildSendTracePath(opts: { tag: number; authCode: number; flags?: number; path: Buffer }): Buffer {
  if (opts.path.length === 0) throw new Error('trace path must contain ≥1 byte');
  const flags = (opts.flags ?? 0) & 0xff;
  const out = Buffer.alloc(10 + opts.path.length);
  out[0] = CMD.SEND_TRACE_PATH;
  out.writeUInt32LE(opts.tag >>> 0, 1);
  out.writeUInt32LE(opts.authCode >>> 0, 5);
  out[9] = flags;
  opts.path.copy(out, 10);
  return out;
}

// CMD_GET_STATS: [0x38][subtype]. Subtype is one of STATS_TYPE.{CORE,RADIO,
// PACKETS}. Firmware: MyMesh.cpp:1822-1872.
export function buildGetStats(subtype: (typeof STATS_TYPE)[keyof typeof STATS_TYPE]): Buffer {
  return Buffer.from([CMD.GET_STATS, subtype & 0xff]);
}

// Mesh-level admin request encoder. The connected radio wraps this for us via
// CMD_SEND_BINARY_REQ (0x32) — `[0x32][32B pubkey][req_type byte + req_data]`.
// The reply comes back as PUSH_BINARY_RESPONSE tagged with the same u32 the
// firmware echoes in RESP_SENT. Used for REQ_TYPE_GET_ACCESS_LIST,
// REQ_TYPE_GET_NEIGHBOURS, REQ_TYPE_GET_OWNER_INFO, REQ_TYPE_GET_AVG_MIN_MAX —
// anything other than STATUS/TELEMETRY which have dedicated CMD opcodes already.
export function buildSendBinaryReq(destPublicKeyHex: string, reqData: Buffer): Buffer {
  const pubkey = parsePublicKey(destPublicKeyHex, 'binary_req');
  if (reqData.length === 0) throw new Error('binary_req data must be ≥1 byte');
  const out = Buffer.alloc(1 + 32 + reqData.length);
  out[0] = CMD.SEND_BINARY_REQ;
  pubkey.copy(out, 1, 0, 32);
  reqData.copy(out, 1 + 32);
  return out;
}

// ---- Status & telemetry response decoders ------------------------------

// PUSH_STATUS_RESPONSE (firmware: companion_radio/MyMesh.cpp):
//   [0x87][1B reserved][6B sender pub_key_prefix][status bytes...]
// "status bytes" is the node's stats struct, memcpy'd straight onto the wire:
// a repeater's `RepeaterStats` or a room server's `ServerStats` — see
// STATUS_FIELDS / ROOM_STATUS_FIELDS below for the layouts. We surface
// (a) the sender prefix, (b) the raw hex payload so a renderer can fall back
// to hex for firmware versions that grow the struct further, and (c) the
// decoded fields.
export interface StatusResponse {
  senderPubKeyPrefixHex: string;
  payloadHex: string;
  fields: StatusField[];
}

/** The kinds of node a status reply can come from; the same strings as a
 *  contact's `kind`, so `contact.kind` can be passed straight in. */
export type StatusNodeKind = 'chat' | 'repeater' | 'room' | 'sensor';

export interface StatusField {
  name: string;
  value: number | string;
  unit?: string;
}

/** Parse a PUSH_STATUS_RESPONSE frame. `kind` is the sender's contact kind,
 *  which picks the status layout (see {@link decodeStatusFields}); the frame
 *  itself doesn't say. Look the sender up by `senderPubKeyPrefixHex` first when
 *  it may be a room server. */
export function parseStatusResponse(frame: Buffer, kind?: StatusNodeKind): StatusResponse | null {
  if (frame.length < 8) return null;
  const senderPubKeyPrefixHex = frame.subarray(2, 8).toString('hex');
  const payload = frame.subarray(8);
  return {
    senderPubKeyPrefixHex,
    payloadHex: payload.toString('hex'),
    fields: decodeStatusFields(payload, kind),
  };
}

interface StatDescriptor {
  name: string;
  offset: number;
  size: number;
  read: (b: Buffer, o: number) => number | string;
  unit?: string;
}

// The repeater status blob is a packed, naturally aligned `struct RepeaterStats`
// memcpy'd straight onto the wire (no padding) — see
// MeshCore/examples/simple_repeater/MyMesh.h:44. This table mirrors that struct
// field-for-field; the trailing comment on each row is the firmware member name.
// Keep it in declaration order: `decodeStatusFields` stops at the first field the
// payload is too short to hold, which is what makes legacy frames degrade rather
// than throw. Current firmware sends 56 bytes; pre-v1.12.0 repeaters send 52 (no
// `n_recv_errors`).
// Firmware ≥ v1.19 saturates the u16 dup counters at 65535 instead of letting
// the u32 table counts wrap (simple_repeater/MyMesh.cpp:313-314), and sets
// err_events bit 8 (ERR_EVENT_DIAG1, Dispatcher.h:113) when it dropped an
// inbound text that failed its UTF-8 and padding check (MyMesh.cpp:837-839). Room servers
// (simple_room_server/MyMesh.cpp:452-454) and sensors
// (simple_sensor/SensorMesh.cpp:736-738) set the same bit at the same check.
const STATUS_FIELDS: StatDescriptor[] = [
  { name: 'Battery', offset: 0, size: 2, read: (b, o) => b.readUInt16LE(o) / 1000, unit: 'V' }, // batt_milli_volts
  { name: 'TX queue', offset: 2, size: 2, read: (b, o) => b.readUInt16LE(o) }, // curr_tx_queue_len
  { name: 'Noise floor', offset: 4, size: 2, read: (b, o) => b.readInt16LE(o), unit: 'dBm' }, // noise_floor
  { name: 'Last RSSI', offset: 6, size: 2, read: (b, o) => b.readInt16LE(o), unit: 'dBm' }, // last_rssi
  { name: 'RX packets', offset: 8, size: 4, read: (b, o) => b.readUInt32LE(o) }, // n_packets_recv
  { name: 'TX packets', offset: 12, size: 4, read: (b, o) => b.readUInt32LE(o) }, // n_packets_sent
  { name: 'TX airtime', offset: 16, size: 4, read: (b, o) => b.readUInt32LE(o), unit: 's' }, // total_air_time_secs
  { name: 'Uptime', offset: 20, size: 4, read: (b, o) => formatUptime(b.readUInt32LE(o)) }, // total_up_time_secs
  { name: 'Flood sent', offset: 24, size: 4, read: (b, o) => b.readUInt32LE(o) }, // n_sent_flood
  { name: 'Direct sent', offset: 28, size: 4, read: (b, o) => b.readUInt32LE(o) }, // n_sent_direct
  { name: 'Flood rx', offset: 32, size: 4, read: (b, o) => b.readUInt32LE(o) }, // n_recv_flood
  { name: 'Direct rx', offset: 36, size: 4, read: (b, o) => b.readUInt32LE(o) }, // n_recv_direct
  { name: 'Error events', offset: 40, size: 2, read: (b, o) => b.readUInt16LE(o) }, // err_events (was n_full_events); ERR_EVENT bit flags
  { name: 'Last SNR', offset: 42, size: 2, read: (b, o) => b.readInt16LE(o) / 4, unit: 'dB' }, // last_snr (×4)
  { name: 'Direct dups', offset: 44, size: 2, read: (b, o) => b.readUInt16LE(o) }, // n_direct_dups
  { name: 'Flood dups', offset: 46, size: 2, read: (b, o) => b.readUInt16LE(o) }, // n_flood_dups
  { name: 'RX airtime', offset: 48, size: 4, read: (b, o) => b.readUInt32LE(o), unit: 's' }, // total_rx_air_time_secs
  { name: 'RX errors', offset: 52, size: 4, read: (b, o) => b.readUInt32LE(o) }, // n_recv_errors (firmware ≥ v1.12.0)
];

// A room server's `struct ServerStats` (simple_room_server/MyMesh.cpp:26-40 at
// room-server-v1.19.0) shares the repeater's first 48 bytes, then ends with two
// u16 post counters where the repeater has RX airtime and RX errors: 52 bytes
// in all. Rooms have sent this layout since v1.7.0. From v1.4.0 (their first
// status replies) to v1.6.2, byte 4 held a u16 free-queue count rather than
// the noise floor, as on repeaters of that age; the decoder doesn't tell those
// apart, so such a node's `Noise floor` is really that count.
const ROOM_STATUS_FIELDS: StatDescriptor[] = [
  ...STATUS_FIELDS.filter((f) => f.offset < 48),
  { name: 'Posted', offset: 48, size: 2, read: (b, o) => b.readUInt16LE(o) }, // n_posted
  { name: 'Post pushes', offset: 50, size: 2, read: (b, o) => b.readUInt16LE(o) }, // n_post_push
];

/** Decode as much of a status blob as the payload actually carries. `b` is the
 *  status blob alone (a PUSH_STATUS_RESPONSE payload past its 6-byte prefix).
 *
 *  `kind` is the sender's contact kind; the blob doesn't identify its layout.
 *  `'room'` decodes a room server's tail as `Posted` / `Post pushes`; anything
 *  else, including omitting it, uses the repeater layout (`RX airtime` /
 *  `RX errors`). Sensors don't answer status requests with a binary struct
 *  (SensorMesh defines REQ_TYPE_GET_STATUS but never handles it), so there is
 *  no sensor layout.
 *
 *  Truncated and legacy (pre-v1.12.0 repeater) frames are prefixes of the same
 *  struct, so stopping at the first field that doesn't fit yields every field
 *  that is present. */
export function decodeStatusFields(b: Buffer, kind?: StatusNodeKind): StatusField[] {
  const fields: StatusField[] = [];
  for (const f of kind === 'room' ? ROOM_STATUS_FIELDS : STATUS_FIELDS) {
    if (b.length < f.offset + f.size) break;
    fields.push({ name: f.name, value: f.read(b, f.offset), unit: f.unit });
  }
  return fields;
}

function formatUptime(secs: number): string {
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

// PUSH_TELEMETRY_RESPONSE (firmware: companion_radio/MyMesh.cpp):
//   [0x8b][1B reserved][6B sender pub_key_prefix][CayenneLPP-encoded fields...]
// CayenneLPP encoding: each field is [channel u8][type u8][data...]. We decode
// the full standard type table (CAYENNE_TYPES below) plus a fallback hex view
// for unknown types so new firmware additions surface without code changes.
export interface TelemetryResponse {
  senderPubKeyPrefixHex: string;
  payloadHex: string;
  fields: TelemetryField[];
}

export interface TelemetryField {
  channel: number;
  typeHex: string;
  name: string;
  value: number | string;
  unit?: string;
}

export function parseTelemetryResponse(frame: Buffer): TelemetryResponse | null {
  if (frame.length < 8) return null;
  const senderPubKeyPrefixHex = frame.subarray(2, 8).toString('hex');
  const payload = frame.subarray(8);
  return {
    senderPubKeyPrefixHex,
    payloadHex: payload.toString('hex'),
    fields: decodeCayenneLPP(payload),
  };
}

// Decode a bare CayenneLPP telemetry blob into fields. Used for the
// CMD_SEND_BINARY_REQ(TELEMETRY) path where the tagged PUSH_BINARY_RESPONSE
// payload IS the raw LPP (no [reserved][6B prefix] header like the standalone
// PUSH_TELEMETRY_RESPONSE has, and no leading `now` clock like the anon owner
// response) — firmware handleRequest writes the telemetry buffer straight after
// the 4-byte tag. Mirrors meshcore_py reader.py (lpp_parse on response_data).
export function parseTelemetryLpp(lpp: Buffer): TelemetryField[] {
  return decodeCayenneLPP(lpp);
}

interface CayenneDescriptor {
  name: string;
  size: number;
  decode: (b: Buffer) => number | string;
  unit?: string;
}

// CayenneLPP type id → { name, payload size in bytes, decoder, unit }.
// Keys are decimal because biome's useSimpleNumberKeys disallows hex literals
// as object keys; the trailing comment preserves the spec id. Multi-axis types
// (GPS, accelerometer, gyrometer, colour) decode to a comma-separated string so
// `value` stays number|string. POLYLINE (240) is variable-length and omitted —
// it surfaces via the abort-on-unknown fallback. Sizes/scaling match the
// MeshCore reference (meshcore.js/src/cayenne_lpp.js). Signedness follows the
// ElectronicCats CayenneLPP library the firmware encodes with
// (`getTypeSigned()`): voltage, current, analog in/out, temperature,
// accelerometer, altitude, gyrometer and GPS are signed.
const CAYENNE_TYPES: Record<number, CayenneDescriptor> = {
  0: { name: 'Digital input', size: 1, decode: (b) => b.readUInt8(0) }, // 0x00
  1: { name: 'Digital output', size: 1, decode: (b) => b.readUInt8(0) }, // 0x01
  2: { name: 'Analog input', size: 2, decode: (b) => b.readInt16BE(0) / 100 }, // 0x02
  3: { name: 'Analog output', size: 2, decode: (b) => b.readInt16BE(0) / 100 }, // 0x03
  100: { name: 'Generic sensor', size: 4, decode: (b) => b.readUInt32BE(0) }, // 0x64
  101: { name: 'Illuminance', size: 2, decode: (b) => b.readUInt16BE(0), unit: 'lx' }, // 0x65
  102: { name: 'Presence', size: 1, decode: (b) => b.readUInt8(0) }, // 0x66
  103: { name: 'Temperature', size: 2, decode: (b) => b.readInt16BE(0) / 10, unit: '°C' }, // 0x67
  104: { name: 'Humidity', size: 1, decode: (b) => b.readUInt8(0) / 2, unit: '%' }, // 0x68
  113: {
    name: 'Accelerometer',
    size: 6,
    decode: (b) => `${b.readInt16BE(0) / 1000},${b.readInt16BE(2) / 1000},${b.readInt16BE(4) / 1000}`,
    unit: 'G',
  }, // 0x71
  115: { name: 'Barometer', size: 2, decode: (b) => b.readUInt16BE(0) / 10, unit: 'hPa' }, // 0x73
  116: { name: 'Voltage', size: 2, decode: (b) => b.readInt16BE(0) / 100, unit: 'V' }, // 0x74 (signed)
  117: { name: 'Current', size: 2, decode: (b) => b.readInt16BE(0) / 1000, unit: 'A' }, // 0x75 (signed)
  118: { name: 'Frequency', size: 4, decode: (b) => b.readUInt32BE(0), unit: 'Hz' }, // 0x76
  120: { name: 'Percentage', size: 1, decode: (b) => b.readUInt8(0), unit: '%' }, // 0x78
  121: { name: 'Altitude', size: 2, decode: (b) => b.readInt16BE(0), unit: 'm' }, // 0x79
  125: { name: 'Concentration', size: 2, decode: (b) => b.readUInt16BE(0), unit: 'ppm' }, // 0x7d
  128: { name: 'Power', size: 2, decode: (b) => b.readUInt16BE(0), unit: 'W' }, // 0x80
  130: { name: 'Distance', size: 4, decode: (b) => b.readUInt32BE(0) / 1000, unit: 'm' }, // 0x82
  131: { name: 'Energy', size: 4, decode: (b) => b.readUInt32BE(0) / 1000, unit: 'kWh' }, // 0x83
  132: { name: 'Direction', size: 2, decode: (b) => b.readUInt16BE(0), unit: '°' }, // 0x84
  133: { name: 'Unixtime', size: 4, decode: (b) => b.readUInt32BE(0), unit: 's' }, // 0x85
  134: {
    name: 'Gyrometer',
    size: 6,
    decode: (b) => `${b.readInt16BE(0) / 100},${b.readInt16BE(2) / 100},${b.readInt16BE(4) / 100}`,
    unit: '°/s',
  }, // 0x86
  135: {
    name: 'Colour',
    size: 3,
    decode: (b) => `${b.readUInt8(0)},${b.readUInt8(1)},${b.readUInt8(2)}`,
  }, // 0x87
  136: {
    name: 'GPS',
    size: 9,
    decode: (b) => `${b.readIntBE(0, 3) / 10000},${b.readIntBE(3, 3) / 10000},${b.readIntBE(6, 3) / 100}`,
  }, // 0x88
  142: { name: 'Switch', size: 1, decode: (b) => b.readUInt8(0) }, // 0x8e
};

// Decoding stops at trailing zero padding: a telemetry reply that crossed the
// mesh is AES-block padded with zero bytes, which would otherwise decode as
// bogus channel-0 "Digital input" records. MeshCore never uses LPP channel 0
// (TELEM_CHANNEL_SELF is 1), so an all-zero remainder is always padding.
//
// Bytes that can't be decoded are kept, not dropped: an unknown type, or a
// record cut short by the end of the buffer, ends decoding with one 'Unknown'
// field whose `value` is the hex of everything after its channel/type bytes.
function decodeCayenneLPP(b: Buffer): TelemetryField[] {
  const out: TelemetryField[] = [];
  let i = 0;
  while (i < b.length) {
    if (isZeroPadding(b, i)) break;
    if (i + 2 > b.length) {
      // A lone trailing byte, too short for a channel/type header: keep it
      // whole in `value`.
      out.push({ channel: b[i], typeHex: '', name: 'Unknown', value: b.subarray(i).toString('hex') });
      break;
    }
    const channel = b[i];
    const type = b[i + 1];
    const desc = CAYENNE_TYPES[type];
    if (!desc || i + 2 + desc.size > b.length) {
      // Unknown type, or a record cut short — stop rather than mis-frame the
      // rest, and keep the undecoded bytes.
      out.push({
        channel,
        typeHex: `0x${type.toString(16).padStart(2, '0')}`,
        name: 'Unknown',
        value: b.subarray(i + 2).toString('hex'),
      });
      break;
    }
    const data = b.subarray(i + 2, i + 2 + desc.size);
    out.push({
      channel,
      typeHex: `0x${type.toString(16).padStart(2, '0')}`,
      name: desc.name,
      value: desc.decode(data),
      unit: desc.unit,
    });
    i += 2 + desc.size;
  }
  return out;
}

function isZeroPadding(b: Buffer, from: number): boolean {
  for (let i = from; i < b.length; i += 1) if (b[i] !== 0) return false;
  return true;
}

// ---- Avg/Min/Max series (REQ_TYPE_GET_AVG_MIN_MAX) ---------------------
// The series response packs each min/max/avg with size/scale/sign drawn from
// the firmware's getDataSize/getMultiplier/isSigned (NOT the standard CayenneLPP
// decode path — notably Current is UNSIGNED here). Mirrors
// MeshCore/examples/simple_sensor/SensorMesh.cpp:76-148.

function avgMinMaxSize(type: number): number {
  switch (type) {
    case 136:
      return 9; // GPS
    case 240:
      return 8; // POLYLINE
    case 134:
    case 113:
      return 6; // GYROMETER, ACCELEROMETER
    case 100:
    case 118:
    case 130:
    case 131:
    case 133:
      return 4; // GENERIC, FREQ, DIST, ENERGY, UNIXTIME
    case 135:
      return 3; // COLOUR
    case 2:
    case 3:
    case 101:
    case 103:
    case 125:
    case 115:
    case 104:
    case 121:
    case 116:
    case 117:
    case 132:
    case 128:
      return 2;
    default:
      return 1;
  }
}

function avgMinMaxMultiplier(type: number): number {
  switch (type) {
    case 117:
    case 130:
    case 131:
      return 1000; // CURRENT, DISTANCE, ENERGY
    case 116:
    case 2:
    case 3:
      return 100; // VOLTAGE, ANALOG_IN/OUT
    case 103:
    case 115:
    case 104:
      return 10; // TEMPERATURE, BAROMETRIC, HUMIDITY
    default:
      return 1;
  }
}

function avgMinMaxSigned(type: number): boolean {
  // ALTITUDE, TEMPERATURE, GYROMETER, ANALOG_IN/OUT, GPS, ACCELEROMETER
  return type === 121 || type === 103 || type === 134 || type === 2 || type === 3 || type === 136 || type === 113;
}

// Big-endian integer / multiplier, two's-complement when signed. Number math
// (not bitwise) so signedness is correct for multi-byte sizes.
function decodeSeriesFloat(buf: Buffer, size: number, multiplier: number, signed: boolean): number {
  let value = 0;
  for (let i = 0; i < size; i += 1) value = value * 256 + buf[i];
  if (signed) {
    const boundary = 2 ** (size * 8);
    if (value >= boundary / 2) value -= boundary;
  }
  return value / multiplier;
}

export interface AvgMinMaxSeries {
  channel: number;
  lppType: number;
  typeHex: string;
  name: string;
  unit?: string;
  min: number;
  max: number;
  avg: number;
}

export interface AvgMinMaxResult {
  /** Repeater's RTC time (unix seconds) at the moment it built the response. */
  nowUnix: number;
  series: AvgMinMaxSeries[];
}

// `body` is the PUSH_BINARY_RESPONSE payload (tag already stripped):
//   [now u32 LE] then N × [channel u8][lpp_type u8][min][max][avg].
// The firmware hands the decrypted reply over still zero-padded to the cipher
// block (Utils::MACThenDecrypt), and the reply carries no entry count, so an
// all-zero tail is padding, not channel-0 "Digital input" entries.
export function parseAvgMinMax(body: Buffer): AvgMinMaxResult | null {
  if (body.length < 4) return null;
  const nowUnix = body.readUInt32LE(0);
  const series: AvgMinMaxSeries[] = [];
  let i = 4;
  while (i + 2 <= body.length) {
    if (isZeroPadding(body, i)) break;
    const channel = body[i];
    const lppType = body[i + 1];
    const size = avgMinMaxSize(lppType); // unknown types default to 1 (firmware fallback)
    const entryLen = 2 + size * 3;
    if (i + entryLen > body.length) break; // truncated final entry — stop in frame
    const mult = avgMinMaxMultiplier(lppType);
    const signed = avgMinMaxSigned(lppType);
    const base = i + 2;
    const min = decodeSeriesFloat(body.subarray(base, base + size), size, mult, signed);
    const max = decodeSeriesFloat(body.subarray(base + size, base + 2 * size), size, mult, signed);
    const avg = decodeSeriesFloat(body.subarray(base + 2 * size, base + 3 * size), size, mult, signed);
    const desc = CAYENNE_TYPES[lppType];
    series.push({
      channel,
      lppType,
      typeHex: `0x${lppType.toString(16).padStart(2, '0')}`,
      name: desc?.name ?? 'Unknown',
      unit: desc?.unit,
      min,
      max,
      avg,
    });
    i += entryLen;
  }
  return { nowUnix, series };
}

// ---- Firmware LPPData sizing -------------------------------------------
// The firmware's own LPPData::getDataSize / getMultiplier / isSigned
// (src/helpers/sensors/LPPDataHelpers.h:66-117), which the series reply and
// the telemetry-subscription min deltas are packed with. Not the standard
// CayenneLPP table: humidity scales by 10 here, and current is unsigned.

/** Bytes a value of LPP `type` takes in firmware LPPData encoding (1 for an
 *  unknown type, as in firmware). */
export function lppDataSize(type: number): number {
  return avgMinMaxSize(type);
}

/** Firmware LPPData multiplier for LPP `type` (1 for an unknown type). */
export function lppMultiplier(type: number): number {
  return avgMinMaxMultiplier(type);
}

/** Whether firmware LPPData treats LPP `type` as signed. */
export function lppIsSigned(type: number): boolean {
  return avgMinMaxSigned(type);
}
