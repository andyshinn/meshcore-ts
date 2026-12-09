import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { BufferReader, BufferWriter, disallowedTextChar, truncateUtf8 } from '../src/protocol/buffer';

describe('BufferWriter', () => {
  it('writes little-endian integers and bytes in order', () => {
    const buf = new BufferWriter()
      .writeByte(0x06)
      .writeUInt32LE(0x01020304)
      .writeUInt16LE(0x0a0b)
      .writeBytes(Buffer.from([0xff, 0xfe]))
      .toBuffer();
    expect(buf.toString('hex')).toBe('06' + '04030201' + '0b0a' + 'fffe');
  });

  it('writeCString pads to maxLen and always null-terminates', () => {
    const buf = new BufferWriter().writeCString('hi', 4).toBuffer();
    expect([...buf]).toEqual([0x68, 0x69, 0x00, 0x00]);
  });

  it('writeCString truncates and keeps a trailing null', () => {
    const buf = new BufferWriter().writeCString('abcd', 3).toBuffer();
    expect(buf.length).toBe(3);
    expect(buf[2]).toBe(0x00);
  });

  it('writeCString does not split a multi-byte character', () => {
    // 'aé' is 61 c3 a9; a 3B field holds 2 bytes + NUL, so 'é' is dropped whole.
    const buf = new BufferWriter().writeCString('aé', 3).toBuffer();
    expect([...buf]).toEqual([0x61, 0x00, 0x00]);
  });

  it('writeString encodes utf8 text', () => {
    expect(new BufferWriter().writeString('hi').toBuffer().toString('hex')).toBe('6869');
  });
});

describe('BufferReader', () => {
  it('round-trips what BufferWriter produced', () => {
    const r = new BufferReader(new BufferWriter().writeByte(0x09).writeUInt32LE(0x01020304).toBuffer());
    expect(r.readByte()).toBe(0x09);
    expect(r.readUInt32LE()).toBe(0x01020304);
    expect(r.remaining).toBe(0);
  });

  it('reads signed 8/16/32 and 24-bit big-endian', () => {
    const r = new BufferReader(Buffer.from([0xff, 0xff, 0xff, 0x80, 0x00, 0x00]));
    expect(r.readInt8()).toBe(-1);
    expect(r.readInt16LE()).toBe(-1);
    expect(r.readInt24BE()).toBe(-0x800000);
  });

  it('readCString stops at the first null and consumes maxLen', () => {
    const r = new BufferReader(Buffer.from([0x68, 0x69, 0x00, 0x7a, 0x55]));
    expect(r.readCString(4)).toBe('hi');
    expect(r.remaining).toBe(1);
    expect(r.readByte()).toBe(0x55);
  });

  it('readString returns the utf8 text of the remaining bytes', () => {
    const r = new BufferReader(Buffer.from('hello', 'utf8'));
    expect(r.readString()).toBe('hello');
    expect(r.remaining).toBe(0);
  });

  it('readBytes throws a clear error on underrun', () => {
    const r = new BufferReader(Buffer.from([0x01, 0x02]));
    expect(() => r.readBytes(3)).toThrow(/only 2 remain/);
  });
});

describe('truncateUtf8', () => {
  it('returns the string unchanged when it fits', () => {
    expect(truncateUtf8('hello', 31)).toBe('hello');
    expect(truncateUtf8('é'.repeat(15), 30)).toBe('é'.repeat(15));
  });

  it('cuts at a byte limit on a character boundary', () => {
    expect(truncateUtf8('abcdef', 3)).toBe('abc');
    // 30 ASCII + 'é' (2B) = 32B: the 31B cut would split 'é', so drop it.
    expect(truncateUtf8(`${'a'.repeat(30)}é`, 31)).toBe('a'.repeat(30));
    // 4-byte emoji straddling the limit is dropped whole.
    expect(truncateUtf8(`${'a'.repeat(29)}😀`, 31)).toBe('a'.repeat(29));
    expect(truncateUtf8('😀😀', 0)).toBe('');
    expect(truncateUtf8('abc', -1)).toBe('');
  });

  it('never yields a replacement character', () => {
    const name = 'Ünïcödé 名前 😀 node name here';
    for (let n = 0; n <= Buffer.byteLength(name); n++) {
      const cut = truncateUtf8(name, n);
      expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(n);
      expect(cut).not.toContain('\uFFFD');
      expect(name.startsWith(cut)).toBe(true);
    }
  });
});

/** Port of firmware 1.19 `isValidUtf8TextAndPadding` (src/helpers/UTF8Helpers.h
 *  at companion-v1.19.0), the check a receiving node runs on DM / CLI text. */
function fwIsValidUtf8TextAndPadding(data: Buffer): boolean {
  let offset = 0;
  let seenNull = false;
  let nullPos = 0;
  while (offset < data.length) {
    const first = data[offset];
    if (seenNull) {
      if (first === 0) offset++;
      else if (offset === nullPos + 1 && first >= 4 && first !== 0xff) offset++;
      else return false;
    } else if (first === 0) {
      seenNull = true;
      nullPos = offset;
      offset++;
    } else {
      let len: number;
      if (first < 0x20 && first !== 0x09 && first !== 0x0a && first !== 0x0d) return false;
      else if (first <= 0x7f) len = 1;
      else if (first >= 0xc2 && first <= 0xdf) len = 2;
      else if (first >= 0xe0 && first <= 0xef) len = 3;
      else if (first >= 0xf0 && first <= 0xf4) len = 4;
      else return false;
      if (offset + len > data.length) return false;
      for (let i = 1; i < len; i++) if ((data[offset + i] & 0xc0) !== 0x80) return false;
      offset += len;
    }
  }
  return true;
}

describe('disallowedTextChar', () => {
  it('flags C0 controls and NUL, allows tab / LF / CR', () => {
    expect(disallowedTextChar('hello\tworld\r\n')).toBeUndefined();
    expect(disallowedTextChar('bell\u0007')).toEqual({ index: 4, codePoint: 7 });
    expect(disallowedTextChar('a\0b')).toEqual({ index: 1, codePoint: 0 });
    expect(disallowedTextChar('\u001b[31mred')).toEqual({ index: 0, codePoint: 0x1b });
    expect(disallowedTextChar('')).toBeUndefined();
  });

  it('agrees with the firmware 1.19 check for every UTF-16 code unit a JS string can hold', () => {
    // Every BMP code unit alone (lone surrogates included, which Buffer encodes
    // as U+FFFD), plus each one after text so a NUL is followed by bytes.
    for (let c = 1; c <= 0xffff; c++) {
      const ch = String.fromCharCode(c);
      for (const s of [ch, `${ch}x`, `ab${ch}cd`]) {
        const ok = fwIsValidUtf8TextAndPadding(Buffer.from(s, 'utf8'));
        expect(disallowedTextChar(s) === undefined, `U+${c.toString(16)} in ${JSON.stringify(s)}`).toBe(ok);
      }
    }
    // NUL is refused everywhere. Firmware reads it as the end of the text:
    // with 2+ bytes after it the message is dropped, otherwise it arrives cut
    // short (the byte after a NUL passes as composeMsgPacket's attempt byte).
    expect(fwIsValidUtf8TextAndPadding(Buffer.from('ab\0cd', 'utf8'))).toBe(false);
    expect(fwIsValidUtf8TextAndPadding(Buffer.from('ab\0c', 'utf8'))).toBe(true);
    expect(disallowedTextChar('ab\0c')).toEqual({ index: 2, codePoint: 0 });
    // Astral characters (surrogate pairs) encode to valid 4-byte sequences.
    expect(fwIsValidUtf8TextAndPadding(Buffer.from('😀\u{10ffff}', 'utf8'))).toBe(true);
    expect(disallowedTextChar('😀\u{10ffff}')).toBeUndefined();
  });
});
