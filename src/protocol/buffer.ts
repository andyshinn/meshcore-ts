import { Buffer } from 'node:buffer';

/** `s` cut to at most `maxBytes` UTF-8 bytes, backed off to a character
 *  boundary so a multi-byte character is dropped whole rather than split.
 *  Firmware stores names in fixed-width char arrays and cuts at a byte
 *  boundary; a split character comes back from the radio as U+FFFD. */
export function truncateUtf8(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return s;
  // Clamp so a negative limit yields '' rather than subarray(0, -n), which
  // would count from the end and keep almost the whole string.
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--; // continuation byte
  return buf.subarray(0, end).toString('utf8');
}

/** Index (in UTF-16 code units) of the first character a firmware ≥ v1.19
 *  node refuses in a TXT_MSG body, or -1 when there is none. Such a node runs
 *  `mesh::isValidUtf8TextAndPadding` over every inbound DM and CLI text and
 *  silently drops one that fails it: no message, no ACK, no CLI reply
 *  (helpers/UTF8Helpers.h:56-100, helpers/BaseChatMesh.cpp:246-249,
 *  simple_repeater/MyMesh.cpp:837-839, simple_sensor/SensorMesh.cpp:736-738).
 *  A JS string always encodes to valid UTF-8 (a lone surrogate becomes
 *  U+FFFD), so the only text it can refuse is a C0 control character other than
 *  tab, LF and CR. That includes NUL, which ends the text early on every
 *  firmware. */
export function findRefusedTextChar(s: string): number {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return i;
  }
  return -1;
}

/** Error text for a TXT_MSG body that {@link findRefusedTextChar} refuses, or
 *  undefined when every character is allowed. `what` names the text. */
export function refusedTextError(s: string, what: string): string | undefined {
  const i = findRefusedTextChar(s);
  if (i === -1) return undefined;
  const code = s.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  return `${what} has control character U+${code} at index ${i}; firmware v1.19+ drops such text`;
}

/** Cursor-based reader for MeshCore companion frames. Replaces hardcoded
 *  absolute offsets (e.g. `frame.readUInt32LE(132)`) so variable-length frames
 *  decode without off-by-one risk. Ported from meshcore.js's BufferReader. */
export class BufferReader {
  private pos = 0;
  constructor(private readonly buf: Buffer) {}

  get remaining(): number {
    return this.buf.length - this.pos;
  }

  readByte(): number {
    return this.buf.readUInt8(this.pos++);
  }
  readInt8(): number {
    return this.buf.readInt8(this.pos++);
  }
  readUInt16LE(): number {
    const v = this.buf.readUInt16LE(this.pos);
    this.pos += 2;
    return v;
  }
  readInt16LE(): number {
    const v = this.buf.readInt16LE(this.pos);
    this.pos += 2;
    return v;
  }
  readUInt32LE(): number {
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  readInt32LE(): number {
    const v = this.buf.readInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  /** 24-bit big-endian signed — used by CayenneLPP GPS fields. */
  readInt24BE(): number {
    let v = (this.readByte() << 16) | (this.readByte() << 8) | this.readByte();
    if ((v & 0x800000) !== 0) v -= 0x1000000;
    return v;
  }
  readBytes(n: number): Buffer {
    if (n > this.remaining) {
      throw new RangeError(`BufferReader: requested ${n} bytes but only ${this.remaining} remain`);
    }
    const v = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }
  readRemaining(): Buffer {
    return this.readBytes(this.remaining);
  }
  readString(): string {
    return this.readRemaining().toString('utf8');
  }
  /** Fixed-width null-padded string: consumes exactly `maxLen` bytes, returns
   *  the text up to the first null. */
  readCString(maxLen: number): string {
    const slice = this.readBytes(maxLen);
    const nul = slice.indexOf(0);
    return slice.subarray(0, nul === -1 ? maxLen : nul).toString('utf8');
  }
}

/** Cursor-based writer producing MeshCore companion frames. Methods chain. */
export class BufferWriter {
  private readonly bytes: number[] = [];

  writeByte(b: number): this {
    this.bytes.push(b & 0xff);
    return this;
  }
  writeInt8(b: number): this {
    return this.writeByte(b);
  }
  writeUInt16LE(n: number): this {
    this.bytes.push(n & 0xff, (n >>> 8) & 0xff);
    return this;
  }
  writeUInt32LE(n: number): this {
    const v = n >>> 0;
    this.bytes.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    return this;
  }
  writeInt32LE(n: number): this {
    return this.writeUInt32LE(n >>> 0);
  }
  writeBytes(b: Buffer | readonly number[]): this {
    for (const x of b) this.bytes.push(x & 0xff);
    return this;
  }
  writeString(s: string): this {
    return this.writeBytes(Buffer.from(s, 'utf8'));
  }
  /** Fixed-width null-padded string: writes exactly `maxLen` bytes, always
   *  null-terminated (last byte forced to 0). */
  writeCString(s: string, maxLen: number): this {
    const out = Buffer.alloc(maxLen);
    // Cut on a character boundary (truncateUtf8) so the device never stores
    // half a multi-byte character.
    Buffer.from(truncateUtf8(s, maxLen - 1), 'utf8').copy(out);
    out[maxLen - 1] = 0;
    return this.writeBytes(out);
  }
  toBuffer(): Buffer {
    return Buffer.from(this.bytes);
  }
}
