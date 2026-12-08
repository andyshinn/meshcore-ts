import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { BufferReader, BufferWriter, findRefusedTextChar, refusedTextError, truncateUtf8 } from '../src/protocol/buffer';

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

describe('findRefusedTextChar', () => {
  it('allows printable text, tab, LF, CR, DEL and non-ASCII', () => {
    expect(findRefusedTextChar('')).toBe(-1);
    expect(findRefusedTextChar('hi\tthere\r\nnext line \x7f é 😀 \u0085')).toBe(-1);
  });

  it('finds the first other C0 control character, NUL included', () => {
    expect(findRefusedTextChar('ab\x1b[0m')).toBe(2);
    expect(findRefusedTextChar('a\0b')).toBe(1);
    expect(findRefusedTextChar('\x01')).toBe(0);
  });

  it('refusedTextError names the character and where it is', () => {
    expect(refusedTextError('ok', 'text')).toBeUndefined();
    expect(refusedTextError('ab\x1b', 'text')).toBe(
      'text has control character U+001B at index 2; firmware v1.19+ drops such text',
    );
  });
});
