import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  abandonContactsIter,
  contactsFeature,
  decodeAdvert,
  decodeContact,
  decodeContactDeleted,
  decodeContactsStart,
  decodeEndOfContacts,
  encodeAddUpdateContact,
  encodeGetContactByKey,
  encodeGetContacts,
  encodeRemoveContact,
  encodeResetPath,
  requestContacts,
  shouldAutoAdd,
} from '../../src/features/contacts';
import type { Models, Transports } from '../../src/index';
import { hashSizeFromOutPathLen, hopsFromOutPathLen } from '../../src/model/contacts';
import { DEFAULT_AUTO_ADD_CONFIG } from '../../src/model/types';
import { noopLogger } from '../../src/ports/logger';
import { ADV_TYPE } from '../../src/protocol/codes';
import { makeFeatureCtx } from '../support/featureCtx';
import { deliver, makeSession } from '../support/harness';

const hex = (b: Buffer) => b.toString('hex');
const pk = 'aa'.repeat(32);

describe('decodeAdvert (PUSH_ADVERT re-advert)', () => {
  it('reads the 32-byte pubkey, or null when short', () => {
    const frame = Buffer.concat([Buffer.from([0x80]), Buffer.from(pk, 'hex')]);
    expect(decodeAdvert(frame)).toBe(pk);
    expect(decodeAdvert(Buffer.from([0x80, 0x01]))).toBeNull();
  });
});

describe('contacts encoders', () => {
  it('encodeGetContacts is a bare opcode with no `since`', () => {
    expect(hex(encodeGetContacts())).toBe('04');
  });

  it('encodeGetContacts appends `since` as u32 LE', () => {
    expect(hex(encodeGetContacts(0x100))).toBe('0400010000');
  });

  it('encodeResetPath is [0x0d][32B pubkey]', () => {
    expect(hex(encodeResetPath(pk))).toBe(`0d${pk}`);
  });

  it('encodeRemoveContact is [0x0f][32B pubkey]', () => {
    expect(hex(encodeRemoveContact(pk))).toBe(`0f${pk}`);
  });

  it('encodeGetContactByKey is [0x1e][32B pubkey]', () => {
    expect(hex(encodeGetContactByKey(pk))).toBe(`1e${pk}`);
  });

  it('encodeGetContactByKey rejects a short pubkey', () => {
    expect(() => encodeGetContactByKey('aabb')).toThrow(/32B/);
  });

  it('encodeResetPath / encodeRemoveContact reject short pubkeys', () => {
    expect(() => encodeResetPath('aabb')).toThrow(/32B/);
    expect(() => encodeRemoveContact('aabb')).toThrow(/32B/);
  });

  it('rejects overlong pubkeys instead of silently truncating to 32 bytes', () => {
    const overlong = `${pk}ff`; // 66 hex chars / 33 bytes — must not truncate to `pk`
    expect(() => encodeGetContactByKey(overlong)).toThrow(/32B/);
    expect(() => encodeRemoveContact(overlong)).toThrow(/32B/);
    expect(() => encodeResetPath(overlong)).toThrow(/32B/);
  });

  it('rejects malformed hex (trailing garbage / odd length / non-hex) instead of aliasing', () => {
    expect(() => encodeGetContactByKey(`${pk}zz`)).toThrow(/32B/); // valid key + non-hex tail aliases to `pk`
    expect(() => encodeGetContactByKey('a'.repeat(63))).toThrow(/32B/); // odd hex length
    expect(() => encodeGetContactByKey('gg'.repeat(32))).toThrow(/32B/); // 64 chars but not hex
  });

  it('encodeAddUpdateContact rejects an overlong publicKeyHex', () => {
    expect(() =>
      encodeAddUpdateContact({
        publicKeyHex: `${pk}ff`,
        advType: 1,
        flags: 0,
        outPathHex: '',
        name: 'Bob',
        timestampUnix: 5,
      }),
    ).toThrow(/32B/);
  });

  it('encodeAddUpdateContact rejects an all-zero public key (an empty firmware slot)', () => {
    expect(() =>
      encodeAddUpdateContact({
        publicKeyHex: '00'.repeat(32),
        advType: 1,
        flags: 0,
        outPathHex: '',
        name: 'Bob',
        timestampUnix: 5,
      }),
    ).toThrow(/all zero/);
  });

  it('encodeAddUpdateContact omits the GPS tail when not provided (136 bytes)', () => {
    const out = encodeAddUpdateContact({
      publicKeyHex: pk,
      advType: 1,
      flags: 0,
      outPathHex: '',
      name: 'Bob',
      timestampUnix: 5,
    });
    expect(out.length).toBe(136);
    expect(out[0]).toBe(0x09);
    expect(out.subarray(1, 33).toString('hex')).toBe(pk);
    expect(out[33]).toBe(1); // advType
    expect(out[34]).toBe(0); // flags
    expect(out[35]).toBe(0); // out_path_len
    const nameRegion = out.subarray(100, 132);
    expect(nameRegion.subarray(0, nameRegion.indexOf(0)).toString('utf8')).toBe('Bob');
    expect(out.readUInt32LE(132)).toBe(5);
  });

  it('encodeAddUpdateContact cuts an overlong name on a character boundary', () => {
    const out = encodeAddUpdateContact({
      publicKeyHex: pk,
      advType: 1,
      flags: 0,
      outPathHex: '',
      name: `${'a'.repeat(29)}😀`,
      timestampUnix: 5,
    });
    const nameRegion = out.subarray(100, 132);
    // The 4-byte emoji would straddle the 31-byte limit, so it is dropped whole.
    expect(nameRegion.subarray(0, nameRegion.indexOf(0)).toString('utf8')).toBe('a'.repeat(29));
    expect(nameRegion.subarray(29).every((b) => b === 0)).toBe(true);
    expect(out.readUInt32LE(132)).toBe(5);
  });

  it('encodeAddUpdateContact packs out_path_len from hop count + hashSize (2-byte mode)', () => {
    const out = encodeAddUpdateContact({
      publicKeyHex: pk,
      advType: 1,
      flags: 0,
      outPathHex: 'aabbccdd', // 4 bytes = 2 hops × 2-byte hash
      outPathHashSize: 2,
      name: 'Bob',
      timestampUnix: 5,
    });
    expect(out[35]).toBe(0x42); // hashSize-1=1 in bits 7-6, hop count=2 in bits 5-0
    expect(out.subarray(36, 40).toString('hex')).toBe('aabbccdd');
  });

  it('encodeAddUpdateContact defaults to 1-byte hashSize when outPathHashSize is omitted', () => {
    const out = encodeAddUpdateContact({
      publicKeyHex: pk,
      advType: 1,
      flags: 0,
      outPathHex: 'a1b2', // 2 bytes = 2 hops × 1-byte hash
      name: 'Bob',
      timestampUnix: 5,
    });
    expect(out[35]).toBe(0x02);
  });

  it('encodeAddUpdateContact rejects a path length not divisible by hashSize', () => {
    expect(() =>
      encodeAddUpdateContact({
        publicKeyHex: pk,
        advType: 1,
        flags: 0,
        outPathHex: 'aabbcc', // 3 bytes, not a multiple of hashSize 2
        outPathHashSize: 2,
        name: 'Bob',
        timestampUnix: 5,
      }),
    ).toThrow(/multiple|hashSize|hash size/i);
  });

  it('round-trips a 2-byte-mode path through encode → decode', () => {
    const out = encodeAddUpdateContact({
      publicKeyHex: pk,
      advType: 1,
      flags: 0,
      outPathHex: 'aabbccdd',
      outPathHashSize: 2,
      name: 'Bob',
      timestampUnix: 5,
      gpsLat: 0, // include the tail so the frame is a full 148 bytes for decode
      gpsLon: 0,
      lastAdvertUnix: 0,
    });
    const c = decodeContact(out);
    expect(c?.outPathLen).toBe(0x42);
    expect(c?.outPathHex).toBe('aabbccdd');
    expect(hopsFromOutPathLen(c?.outPathLen ?? 0)).toBe(2);
    expect(hashSizeFromOutPathLen(c?.outPathLen ?? 0)).toBe(2);
  });

  it('encodeAddUpdateContact includes the GPS tail when provided (148 bytes)', () => {
    const out = encodeAddUpdateContact({
      publicKeyHex: pk,
      advType: 1,
      flags: 0,
      outPathHex: '',
      name: 'Bob',
      timestampUnix: 5,
      gpsLat: 1,
      gpsLon: 2,
      lastAdvertUnix: 10,
    });
    expect(out.length).toBe(148);
    expect(out.readInt32LE(136)).toBe(1_000_000);
    expect(out.readInt32LE(140)).toBe(2_000_000);
    expect(out.readUInt32LE(144)).toBe(10);
  });
});

describe('contacts decoders', () => {
  it('decodeContact reads pubkey, type/flags, out_path, name, gps, timestamps', () => {
    const frame = Buffer.alloc(148);
    frame[0] = 0x03;
    Buffer.alloc(32, 0x11).copy(frame, 1); // pubkey
    frame[33] = 2; // type (repeater)
    frame[34] = 0x05; // flags
    frame[35] = 2; // out_path_len
    Buffer.from([0xa1, 0xb2]).copy(frame, 36); // out_path
    Buffer.from('Repeater-1', 'utf8').copy(frame, 100); // name
    frame.writeUInt32LE(1000, 132); // last_advert
    frame.writeInt32LE(37_123456, 136); // gps_lat → 37.123456
    frame.writeInt32LE(-122_654321, 140); // gps_lon → -122.654321
    frame.writeUInt32LE(2000, 144); // lastmod
    const c = decodeContact(frame);
    expect(c?.publicKeyHex).toBe('11'.repeat(32));
    expect(c?.type).toBe(2);
    expect(c?.flags).toBe(0x05);
    expect(c?.outPathLen).toBe(2);
    expect(c?.outPathHex).toBe('a1b2');
    expect(c?.name).toBe('Repeater-1');
    expect(c?.lastAdvertUnix).toBe(1000);
    expect(c?.gpsLat).toBeCloseTo(37.123456, 5);
    expect(c?.gpsLon).toBeCloseTo(-122.654321, 5);
    expect(c?.lastmod).toBe(2000);
  });

  it('decodeContact returns null below 148 bytes', () => {
    expect(decodeContact(Buffer.alloc(147))).toBeNull();
  });

  it('decodeContactsStart / decodeEndOfContacts read a u32 LE at offset 1', () => {
    const start = Buffer.from([0x02, 0x05, 0x00, 0x00, 0x00]);
    const end = Buffer.from([0x04, 0x10, 0x00, 0x00, 0x00]);
    expect(decodeContactsStart(start)).toBe(5);
    expect(decodeEndOfContacts(end)).toBe(16);
    expect(decodeContactsStart(Buffer.alloc(4))).toBeNull();
  });

  it('decodeContactDeleted returns the 32B pubkey hex, or null if short', () => {
    const frame = Buffer.concat([Buffer.from([0x8f]), Buffer.alloc(32, 0x22)]);
    expect(decodeContactDeleted(frame)).toBe('22'.repeat(32));
    expect(decodeContactDeleted(Buffer.alloc(32))).toBeNull();
  });

  it('decodeContact with outPathLen=0xFF returns outPathHex="" (flood/unknown)', () => {
    const frame = Buffer.alloc(148);
    frame[0] = 0x03;
    Buffer.alloc(32, 0x33).copy(frame, 1);
    frame[33] = 1; // type chat
    frame[34] = 0;
    frame[35] = 0xff; // flood sentinel
    // Fill the path region with non-zero garbage to prove it is not read.
    frame.fill(0xab, 36, 100);
    Buffer.from('Flood', 'utf8').copy(frame, 100);
    const c = decodeContact(frame);
    expect(c?.outPathLen).toBe(0xff);
    expect(c?.outPathHex).toBe('');
  });

  it('decodeContact reads a direct 2-byte-mode path (0x40) as zero path bytes, not 64', () => {
    const frame = Buffer.alloc(148);
    frame[0] = 0x03;
    Buffer.alloc(32, 0x44).copy(frame, 1);
    frame[33] = 1;
    frame[34] = 0;
    frame[35] = 0x40; // packed: hashSize=2, hop count=0 → direct, 0 path bytes
    // Fill the (unused) path buffer with garbage to prove it is not read.
    frame.fill(0xcc, 36, 100);
    const c = decodeContact(frame);
    expect(c?.outPathLen).toBe(0x40); // raw packed byte preserved
    expect(c?.outPathHex).toBe(''); // 0 hops × 2 bytes = 0 path bytes
  });

  it('decodeContact reads a 2-byte-mode path by hops × hashSize (0x41 → 2 bytes)', () => {
    const frame = Buffer.alloc(148);
    frame[0] = 0x03;
    Buffer.alloc(32, 0x55).copy(frame, 1);
    frame[33] = 1;
    frame[34] = 0;
    frame[35] = 0x41; // packed: hashSize=2, hop count=1 → 2 path bytes
    frame.fill(0xcc, 36, 100); // garbage past the real 2 path bytes
    Buffer.from([0xa1, 0xb2]).copy(frame, 36);
    const c = decodeContact(frame);
    expect(c?.outPathLen).toBe(0x41);
    expect(c?.outPathHex).toBe('a1b2'); // exactly 2 bytes, not 65 clamped to 64
  });

  it('decodeContact reads a 3-hop 2-byte-mode path (0x43 → 6 bytes)', () => {
    const frame = Buffer.alloc(148);
    frame[0] = 0x03;
    Buffer.alloc(32, 0x66).copy(frame, 1);
    frame[33] = 1;
    frame[34] = 0;
    frame[35] = 0x43; // packed: hashSize=2, hop count=3 → 6 path bytes
    frame.fill(0xcc, 36, 100);
    Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]).copy(frame, 36);
    const c = decodeContact(frame);
    expect(c?.outPathLen).toBe(0x43);
    expect(c?.outPathHex).toBe('010203040506');
  });

  it('decodeContact clamps a path that overflows the 64-byte region', () => {
    const frame = Buffer.alloc(148);
    frame[0] = 0x03;
    Buffer.alloc(32, 0x77).copy(frame, 1);
    frame[33] = 1;
    frame[34] = 0;
    frame[35] = 0x7f; // hashSize=2, hop count=63 → 126 path bytes, past frame[99]
    frame.fill(0xcc, 36, 100); // 64 bytes available
    const c = decodeContact(frame);
    expect(c?.outPathHex).toBe('cc'.repeat(64)); // clamped to the 64-byte region
  });

  it('decodeContact with a normal 1-byte-mode outPathLen still decodes correctly', () => {
    const frame = Buffer.alloc(148);
    frame[0] = 0x03;
    Buffer.alloc(32, 0x55).copy(frame, 1);
    frame[33] = 1;
    frame[34] = 0;
    frame[35] = 3; // 1-byte mode, 3 hops → 3 path bytes
    Buffer.from([0x01, 0x02, 0x03]).copy(frame, 36);
    const c = decodeContact(frame);
    expect(c?.outPathLen).toBe(3);
    expect(c?.outPathHex).toBe('010203');
  });
});

// Helper: build a full 148-byte RESP_CONTACT frame for a known pubkey.
function contactFrame(pubkeyHex: string, name: string, outPathLen = 0xff, lastmod = 0): Buffer {
  const frame = Buffer.alloc(148);
  frame[0] = 0x03; // RESP_CONTACT
  Buffer.from(pubkeyHex, 'hex').copy(frame, 1);
  frame[33] = 1; // type = chat
  frame[35] = outPathLen;
  Buffer.from(name, 'utf8').copy(frame, 100);
  frame.writeUInt32LE(lastmod, 144);
  return frame;
}

function contactsStart(count: number): Buffer {
  const start = Buffer.alloc(5);
  start[0] = 0x02; // RESP_CONTACTS_START
  start.writeUInt32LE(count, 1);
  return start;
}

describe('PUSH_ADVERT schedules a single-contact refresh (Fix B)', () => {
  afterEach(() => vi.useRealTimers());

  it('sends CMD_GET_CONTACT_BY_KEY after the debounce when a known contact re-advertises', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    // Seed a known contact so the PUSH_ADVERT handler finds it.
    const contact: Models.Contact = { key: `c:${pk}`, publicKeyHex: pk, name: 'Alice', kind: 'chat' };
    session.state.upsertContact(contact);

    // Deliver PUSH_ADVERT [0x80][pubkey].
    const advertFrame = Buffer.concat([Buffer.from([0x80]), Buffer.from(pk, 'hex')]);
    deliver(transport, advertFrame);

    // Before the debounce fires, no refresh command should have been sent.
    const sentBeforeDebounce = transport.sent.length;

    // Advance past the 50ms debounce.
    await vi.advanceTimersByTimeAsync(100);

    // CMD_GET_CONTACT_BY_KEY (0x1e) must have been sent for this pubkey.
    const refreshFrames = transport.sent.slice(sentBeforeDebounce);
    expect(refreshFrames.length).toBeGreaterThan(0);
    const lastSent = refreshFrames.at(-1);
    expect(lastSent).toBeDefined();
    const lastFrame = Buffer.from(lastSent ?? []);
    expect(lastFrame[0]).toBe(0x1e); // CMD_GET_CONTACT_BY_KEY
    expect(lastFrame.subarray(1, 33).toString('hex')).toBe(pk);
  });

  it('de-duplicates: a burst of PUSH_ADVERTs for the same contact fires only one refresh', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const contact: Models.Contact = { key: `c:${pk}`, publicKeyHex: pk, name: 'Alice', kind: 'chat' };
    session.state.upsertContact(contact);

    const advertFrame = Buffer.concat([Buffer.from([0x80]), Buffer.from(pk, 'hex')]);
    const sentBefore = transport.sent.length;

    // Deliver three adverts in rapid succession (within the debounce window).
    deliver(transport, advertFrame);
    deliver(transport, advertFrame);
    deliver(transport, advertFrame);

    await vi.advanceTimersByTimeAsync(100);

    // Exactly one CMD_GET_CONTACT_BY_KEY should have been enqueued.
    const refreshFrames = transport.sent.slice(sentBefore).filter((f) => f[0] === 0x1e);
    expect(refreshFrames).toHaveLength(1);
  });

  it('PUSH_ADVERT refresh: ingests the updated contact record when the radio replies', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const contact: Models.Contact = { key: `c:${pk}`, publicKeyHex: pk, name: 'Alice', kind: 'chat' };
    session.state.upsertContact(contact);

    const advertFrame = Buffer.concat([Buffer.from([0x80]), Buffer.from(pk, 'hex')]);
    deliver(transport, advertFrame);

    const sentBefore = transport.sent.length;
    await vi.advanceTimersByTimeAsync(100); // fire the refresh timer

    // The GET_CONTACT_BY_KEY was sent; reply with an updated name.
    const reply = contactFrame(pk, 'Alice-Updated');
    deliver(transport, reply);
    await vi.runAllTimersAsync();

    // The updated name should now be reflected in local state.
    const updated = session.state.getContacts().find((c) => c.key === `c:${pk}`);
    expect(updated?.name).toBe('Alice-Updated');
    void sentBefore; // silence unused-var lint
  });
});

describe('contact deltas', () => {
  it('emits contactUpserted with the merged Contact on a sync record', () => {
    const { session, transport } = makeSession();
    const seen: Models.Contact[] = [];
    session.events.on('contactUpserted', (c) => seen.push(c));
    deliver(transport, contactFrame(pk, 'Alice'));
    expect(seen).toHaveLength(1);
    expect(seen[0].key).toBe(`c:${pk}`);
    expect(seen[0].name).toBe('Alice');
    expect(seen[0].kind).toBe('chat');
  });

  it('emits contactRemoved when the radio evicts a contact', () => {
    const { session, transport } = makeSession();
    deliver(transport, contactFrame(pk, 'Alice'));
    const removed: string[] = [];
    session.events.on('contactRemoved', (key) => removed.push(key));
    // PUSH_CODE_CONTACT_DELETED [0x8f][32B pubkey]
    deliver(transport, Buffer.concat([Buffer.from([0x8f]), Buffer.from(pk, 'hex')]));
    expect(removed).toEqual([`c:${pk}`]);
  });

  it('emits contactRemoved when a placeholder is reconciled to a full key', () => {
    const { session, transport } = makeSession();
    const prefix = pk.slice(0, 12);
    session.state.upsertContact({
      key: `c:${prefix}`,
      publicKeyHex: prefix,
      name: `(${prefix})`,
      kind: 'chat',
    });
    const removed: string[] = [];
    session.events.on('contactRemoved', (key) => removed.push(key));
    deliver(transport, contactFrame(pk, 'Alice'));
    expect(removed).toEqual([`c:${prefix}`]);
    expect(session.state.getContact(`c:${prefix}`)).toBeNull();
    expect(session.state.getContact(`c:${pk}`)?.name).toBe('Alice');
  });

  it('emits contactRemoved when removeContactFromRadio drops a contact', async () => {
    const { session, transport } = makeSession();
    deliver(transport, contactFrame(pk, 'Alice'));
    const removed: string[] = [];
    session.events.on('contactRemoved', (key) => removed.push(key));
    const p = session.removeContactFromRadio(pk);
    await Promise.resolve();
    deliver(transport, Buffer.from([0x00])); // RESP_OK
    await p;
    expect(removed).toEqual([`c:${pk}`]);
    expect(session.state.getContact(`c:${pk}`)).toBeNull();
  });

  it('does not emit contactRemoved for a key that was never present', () => {
    const { session, transport } = makeSession();
    const removed: string[] = [];
    session.events.on('contactRemoved', (key) => removed.push(key));
    deliver(transport, Buffer.concat([Buffer.from([0x8f]), Buffer.from(pk, 'hex')]));
    expect(removed).toEqual([]);
  });
});

/** Drive a complete GET_CONTACTS iteration of `n` contacts through the session. */
function driveSync(transport: Transports.Loopback, n: number, lastmod = 0): void {
  const start = Buffer.alloc(5);
  start[0] = 0x02; // RESP_CONTACTS_START
  start.writeUInt32LE(n, 1);
  deliver(transport, start);
  for (let i = 0; i < n; i += 1) {
    const pubkey = i.toString(16).padStart(2, '0').repeat(32);
    // Firmware's END carries the max lastmod the walk streamed.
    deliver(transport, contactFrame(pubkey, `Contact${i}`, 0xff, lastmod));
  }
  const eoc = Buffer.alloc(5);
  eoc[0] = 0x04; // RESP_END_OF_CONTACTS
  eoc.writeUInt32LE(lastmod, 1);
  deliver(transport, eoc);
}

describe('contacts bulk sync: full-list emits are O(1), not O(N)', () => {
  function countsFor(n: number) {
    const { session, transport } = makeSession();
    const counts = { contacts: 0, discovered: 0, contactUpserted: 0, contactsSynced: 0 };
    session.events.on('contacts', () => {
      counts.contacts += 1;
    });
    session.events.on('discovered', () => {
      counts.discovered += 1;
    });
    session.events.on('contactUpserted', () => {
      counts.contactUpserted += 1;
    });
    session.events.on('contactsSynced', () => {
      counts.contactsSynced += 1;
    });
    driveSync(transport, n);
    return { ...counts };
  }

  it('emits exactly one contacts + one discovered regardless of N', () => {
    const small = countsFor(5);
    const large = countsFor(50);
    expect(small.contacts).toBe(1);
    expect(small.discovered).toBe(1);
    expect(large.contacts).toBe(small.contacts);
    expect(large.discovered).toBe(small.discovered);
    expect(large.contactsSynced).toBe(1);
  });

  it('still emits one contactUpserted delta per contact', () => {
    expect(countsFor(5).contactUpserted).toBe(5);
    expect(countsFor(50).contactUpserted).toBe(50);
  });

  it('flushes contacts, then discovered, then contactsSynced', () => {
    const { session, transport } = makeSession();
    const order: string[] = [];
    let flushedLength = 0;
    session.events.on('contacts', (all) => {
      order.push('contacts');
      flushedLength = all.length;
    });
    session.events.on('discovered', () => order.push('discovered'));
    session.events.on('contactsSynced', () => order.push('contactsSynced'));
    driveSync(transport, 3);
    expect(order).toEqual(['contacts', 'discovered', 'contactsSynced']);
    expect(flushedLength).toBe(3);
  });

  it('reports the delivered count and most_recent_lastmod', () => {
    const { session, transport } = makeSession();
    const seen: Models.ContactsSyncedSummary[] = [];
    session.events.on('contactsSynced', (s) => seen.push(s));
    driveSync(transport, 3, 4242);
    expect(seen).toEqual([{ count: 3, mostRecentLastmod: 4242 }]);
  });

  it('an empty iteration still flushes both snapshots', () => {
    // reconcileOnRadio rewrites on_radio without going through an emit helper,
    // so the flush must not be conditional on a delta having fired.
    const { session, transport } = makeSession();
    const counts = { contacts: 0, discovered: 0 };
    session.events.on('contacts', () => {
      counts.contacts += 1;
    });
    session.events.on('discovered', () => {
      counts.discovered += 1;
    });
    driveSync(transport, 0);
    expect(counts).toEqual({ contacts: 1, discovered: 1 });
  });

  it('emits contactRemoved for a contact the radio no longer lists', () => {
    const { session, transport } = makeSession();
    const stale = 'cc'.repeat(32);
    session.state.upsertContact({
      key: `c:${stale}`,
      publicKeyHex: stale,
      name: 'Stale',
      kind: 'chat',
    });
    const removed: string[] = [];
    session.events.on('contactRemoved', (key) => removed.push(key));
    driveSync(transport, 1);
    expect(removed).toEqual([`c:${stale}`]);
  });
});

describe('contacts bulk sync: the window always closes', () => {
  afterEach(() => vi.useRealTimers());

  function openPartialSync(transport: Transports.Loopback): void {
    const start = Buffer.alloc(5);
    start[0] = 0x02;
    start.writeUInt32LE(2, 1);
    deliver(transport, start);
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice'));
  }

  it('flushes without contactsSynced when the radio abandons the iteration', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    let contacts = 0;
    let synced = 0;
    session.events.on('contacts', () => {
      contacts += 1;
    });
    session.events.on('contactsSynced', () => {
      synced += 1;
    });

    openPartialSync(transport);
    expect(contacts).toBe(0); // coalesced, not yet flushed

    await vi.advanceTimersByTimeAsync(11_000);

    expect(contacts).toBe(1); // watchdog forced the flush
    expect(synced).toBe(0); // no iteration completed
  });

  it('a listener throwing from the watchdog flush is logged, not raised from the timer', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const { session, transport } = makeSession({ logger: { ...noopLogger, warn } });
    let discovered = 0;
    const throwing = () => {
      throw new Error('listener boom');
    };
    session.events.on('contacts', throwing);
    session.events.on('discovered', () => {
      discovered += 1;
    });

    openPartialSync(transport); // pends both a contacts and a discovered snapshot
    expect(discovered).toBe(0);

    // Fake timers run the callback inline: an escaping throw rejects here.
    await expect(vi.advanceTimersByTimeAsync(11_000)).resolves.not.toThrow();

    expect(warn).toHaveBeenCalledWith('contacts bulk flush failed: listener boom');
    expect(discovered).toBe(1); // the contacts throw didn't swallow discovered

    // The gate isn't latched: a later sync's snapshot isn't coalesced away.
    session.events.off('contacts', throwing);
    driveSync(transport, 0);
    expect(discovered).toBe(2);
  });

  it('settles syncProgress at the delivered count, even past a throwing listener', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const { session, transport } = makeSession({ logger: { ...noopLogger, warn } });
    const seen: Array<{ done: number; total: number }> = [];
    session.events.on('syncProgress', (p) => seen.push(p.contacts));

    openPartialSync(transport); // START declares 2, one record arrives
    expect(seen.at(-1)).toEqual({ done: 1, total: 2 });

    const throwing = () => {
      throw new Error('progress boom');
    };
    session.events.on('syncProgress', throwing);
    await expect(vi.advanceTimersByTimeAsync(11_000)).resolves.not.toThrow();

    expect(seen.at(-1)).toEqual({ done: 1, total: 1 });
    expect(session.getSyncProgress().contacts).toEqual({ done: 1, total: 1 });
    expect(warn).toHaveBeenCalledWith('contacts progress update failed: progress boom');
  });

  it('a walk that resumes after the watchdog and stalls again settles progress again', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    deliver(transport, contactsStart(3));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice'));
    await vi.advanceTimersByTimeAsync(11_000);
    expect(session.getSyncProgress().contacts).toEqual({ done: 1, total: 1 });

    deliver(transport, contactFrame('bb'.repeat(32), 'Bob')); // the radio resumes...
    expect(session.getSyncProgress().contacts).toEqual({ done: 2, total: 3 });
    await vi.advanceTimersByTimeAsync(11_000); // ...and goes silent again
    expect(session.getSyncProgress().contacts).toEqual({ done: 2, total: 2 });
  });

  it('does not overwrite the settled progress of an END a snapshot listener delivered', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const synced: unknown[] = [];
    session.events.on('contactsSynced', (s) => synced.push(s));
    let ended = false;
    session.events.on('contacts', () => {
      if (ended) return;
      ended = true;
      deliver(transport, endOfContacts(0)); // the late END, delivered mid-flush
    });
    deliver(transport, contactsStart(1));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice'));
    await vi.advanceTimersByTimeAsync(11_000);

    expect(synced).toHaveLength(1);
    expect(session.getSyncProgress().contacts).toEqual({ done: 1, total: 1 });
  });

  it('does not settle a new iteration a snapshot listener started during the flush', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    let restarted = false;
    session.events.on('contacts', () => {
      if (restarted) return;
      restarted = true;
      // A replayed START, then one record: same walk, same count as before.
      deliver(transport, contactsStart(4));
      deliver(transport, contactFrame('bb'.repeat(32), 'Bob'));
    });
    deliver(transport, contactsStart(3));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice'));
    await vi.advanceTimersByTimeAsync(10_500);

    expect(session.getSyncProgress().contacts).toEqual({ done: 1, total: 4 });
    await vi.advanceTimersByTimeAsync(11_000); // the new iteration's own watchdog
    expect(session.getSyncProgress().contacts).toEqual({ done: 1, total: 1 });
  });

  it('logs a non-Error thrown by a syncProgress listener', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const { session, transport } = makeSession({ logger: { ...noopLogger, warn } });
    openPartialSync(transport);
    session.events.on('syncProgress', () => {
      throw null;
    });
    await expect(vi.advanceTimersByTimeAsync(11_000)).resolves.not.toThrow();
    expect(warn).toHaveBeenCalledWith('contacts progress update failed: null');
  });

  it('re-arms the watchdog on every RESP_CONTACT, not just at START', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    let contacts = 0;
    session.events.on('contacts', () => {
      contacts += 1;
    });

    const start = Buffer.alloc(5);
    start[0] = 0x02;
    start.writeUInt32LE(3, 1);
    deliver(transport, start);

    // Two contacts, ~8s apart — each below the 10s idle timeout on its
    // own, but 16s have elapsed since RESP_CONTACTS_START by the end. If
    // the window only watched the clock from START (no per-contact
    // re-arm), the 10s watchdog would have force-closed it partway
    // through. Since every RESP_CONTACT re-arms the timer, the window
    // must still be open.
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice'));
    await vi.advanceTimersByTimeAsync(8_000);
    deliver(transport, contactFrame('bb'.repeat(32), 'Bob'));
    await vi.advanceTimersByTimeAsync(8_000);

    expect(contacts).toBe(0); // still coalesced — the window never closed
  });

  it('flushes without contactsSynced when the transport drops mid-sync', () => {
    const { session, transport } = makeSession();
    let contacts = 0;
    let synced = 0;
    session.events.on('contacts', () => {
      contacts += 1;
    });
    session.events.on('contactsSynced', () => {
      synced += 1;
    });

    transport.setState('connected'); // arms the handshake
    openPartialSync(transport);
    const beforeDrop = contacts;

    transport.setState('error'); // wasConnected → disconnect branch

    expect(contacts).toBe(beforeDrop + 1);
    expect(synced).toBe(0);
  });

  it('does not latch the gate into the next sync', () => {
    const { session, transport } = makeSession();
    let contacts = 0;
    session.events.on('contacts', () => {
      contacts += 1;
    });

    openPartialSync(transport); // window left open
    expect(contacts).toBe(0); // coalesced, not yet flushed

    driveSync(transport, 2); // a fresh START..END pair must still flush
    // Two distinct flushes are expected here, not just "at least one":
    // the fresh RESP_CONTACTS_START re-opens on top of an already-open
    // window, so openContactsBulk's re-entrancy close flushes window 1's
    // suppressed snapshot first (flush #1); RESP_END_OF_CONTACTS then
    // flushes window 2's snapshot once more (flush #2). A `>=1` assertion
    // can't tell a genuine re-entrancy close from a broken one — deleting
    // either close path still leaves a single flush from the other, so
    // this must pin the exact count.
    expect(contacts).toBe(2);
    expect(session.state.getContacts()).toHaveLength(2);
  });
});

function endOfContacts(lastmod = 0): Buffer {
  const eoc = Buffer.alloc(5);
  eoc[0] = 0x04; // RESP_END_OF_CONTACTS
  eoc.writeUInt32LE(lastmod, 1);
  return eoc;
}

describe('contacts sync: an orphan RESP_END_OF_CONTACTS is ignored (#7)', () => {
  afterEach(() => vi.useRealTimers());

  function track(session: ReturnType<typeof makeSession>['session']) {
    const t = { removed: [] as string[], synced: [] as Models.ContactsSyncedSummary[], contacts: 0 };
    session.events.on('contactRemoved', (k) => t.removed.push(k));
    session.events.on('contactsSynced', (s) => t.synced.push(s));
    session.events.on('contacts', () => {
      t.contacts += 1;
    });
    return t;
  }

  it('START → CONTACT → END → END: the duplicate END does not wipe the store', () => {
    const { session, transport } = makeSession();
    const t = track(session);
    driveSync(transport, 1, 100);
    expect(session.state.getContacts()).toHaveLength(1);
    const onRadioBefore = session.state.discovered.list().map((d) => d.onRadio);

    deliver(transport, endOfContacts(999));

    expect(session.state.getContacts()).toHaveLength(1);
    expect(t.removed).toEqual([]);
    expect(t.synced).toEqual([{ count: 1, mostRecentLastmod: 100 }]); // only the real one
    expect(t.contacts).toBe(1); // no extra snapshot
    expect(session.state.discovered.list().map((d) => d.onRadio)).toEqual(onRadioBefore);
  });

  it('an END with no preceding START is ignored', () => {
    const { session, transport } = makeSession();
    const kept = 'cc'.repeat(32);
    session.state.upsertContact({ key: `c:${kept}`, publicKeyHex: kept, name: 'Kept', kind: 'chat' });
    const t = track(session);

    deliver(transport, endOfContacts(5));

    expect(session.state.getContacts()).toHaveLength(1);
    expect(t.removed).toEqual([]);
    expect(t.synced).toEqual([]);
  });

  it('a late END after the idle watchdog force-closed the window is still honoured', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const stale = 'cc'.repeat(32);
    session.state.upsertContact({ key: `c:${stale}`, publicKeyHex: stale, name: 'Stale', kind: 'chat' });
    const t = track(session);

    const start = Buffer.alloc(5);
    start[0] = 0x02;
    start.writeUInt32LE(1, 1);
    deliver(transport, start);
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice', 0xff, 7));
    await vi.advanceTimersByTimeAsync(11_000); // watchdog flushes the window
    expect(t.synced).toEqual([]);

    deliver(transport, endOfContacts(7));

    expect(t.synced).toEqual([{ count: 1, mostRecentLastmod: 7 }]);
    expect(t.removed).toEqual([`c:${stale}`]); // reconciled against the real walk
    expect(session.state.getContacts().map((c) => c.name)).toEqual(['Alice']);
  });

  it('an END arriving after a transport drop does not prune against the abandoned walk', () => {
    const { session, transport } = makeSession();
    const kept = 'cc'.repeat(32);
    session.state.upsertContact({ key: `c:${kept}`, publicKeyHex: kept, name: 'Kept', kind: 'chat' });
    const t = track(session);

    transport.setState('connected');
    const start = Buffer.alloc(5);
    start[0] = 0x02;
    start.writeUInt32LE(2, 1);
    deliver(transport, start);
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice'));
    transport.setState('error'); // disconnect abandons the walk

    deliver(transport, endOfContacts(3));

    expect(t.removed).toEqual([]);
    expect(t.synced).toEqual([]);
    expect(session.state.getContact(`c:${kept}`)).not.toBeNull();
  });

  it('a lost START: the walk still finishes (no 10s stall) but does not prune or report a summary', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const kept = 'cc'.repeat(32);
    session.state.upsertContact({ key: `c:${kept}`, publicKeyHex: kept, name: 'Kept', kind: 'chat' });
    const t = track(session);

    let resolved = false;
    void session.getContacts().then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    // START never arrives; the records and END do.
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice'));
    deliver(transport, endOfContacts(9));
    await vi.advanceTimersByTimeAsync(3_500); // past the START wait, well short of the 10s done wait

    expect(resolved).toBe(true);
    expect(t.removed).toEqual([]);
    expect(t.synced).toEqual([]);
    expect(
      session.state
        .getContacts()
        .map((c) => c.name)
        .sort(),
    ).toEqual(['Alice', 'Kept']);
  });

  it('a delayed duplicate END landing mid-walk does not prune the records still to come', () => {
    const { session, transport } = makeSession();
    const t = track(session);
    driveSync(transport, 2, 100); // walk 1: contacts 00.., 01..
    expect(session.state.getContacts()).toHaveLength(2);

    // Walk 2 declares 2, delivers one, then walk 1's END is replayed late.
    const start = Buffer.alloc(5);
    start[0] = 0x02;
    start.writeUInt32LE(2, 1);
    deliver(transport, start);
    deliver(transport, contactFrame('00'.repeat(32), 'Contact0', 0xff, 100));
    deliver(transport, endOfContacts(100)); // stale

    expect(t.removed).toEqual([]);
    expect(session.state.getContacts()).toHaveLength(2);

    // The rest of walk 2 shows the END was stale; walk 2's real END then
    // completes it normally.
    deliver(transport, contactFrame('01'.repeat(32), 'Contact1', 0xff, 200));
    deliver(transport, endOfContacts(200));
    expect(t.removed).toEqual([]);
    expect(t.synced).toEqual([
      { count: 2, mostRecentLastmod: 100 },
      { count: 2, mostRecentLastmod: 200 },
    ]);
    expect(session.state.getContacts()).toHaveLength(2);
  });

  it('a truncated START followed by END does not authorize a prune', () => {
    const { session, transport } = makeSession();
    const kept = 'cc'.repeat(32);
    session.state.upsertContact({ key: `c:${kept}`, publicKeyHex: kept, name: 'Kept', kind: 'chat' });
    const t = track(session);

    deliver(transport, Buffer.from([0x02])); // RESP_CONTACTS_START with no count
    deliver(transport, endOfContacts(7));

    expect(t.removed).toEqual([]);
    expect(t.synced).toEqual([]);
    expect(session.state.getContact(`c:${kept}`)).not.toBeNull();
  });

  it('a walk short of its declared count does not prune', () => {
    const { session, transport } = makeSession();
    const kept = 'cc'.repeat(32);
    session.state.upsertContact({ key: `c:${kept}`, publicKeyHex: kept, name: 'Kept', kind: 'chat' });
    const t = track(session);

    const start = Buffer.alloc(5);
    start[0] = 0x02;
    start.writeUInt32LE(3, 1);
    deliver(transport, start);
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice'));
    deliver(transport, endOfContacts(7));

    expect(t.removed).toEqual([]);
    expect(t.synced).toEqual([]);
  });

  it('a duplicated CONTACT frame cannot stand in for a dropped one', () => {
    const { session, transport } = makeSession();
    const kept = 'cc'.repeat(32);
    session.state.upsertContact({ key: `c:${kept}`, publicKeyHex: kept, name: 'Kept', kind: 'chat' });
    const t = track(session);

    const start = Buffer.alloc(5);
    start[0] = 0x02;
    start.writeUInt32LE(2, 1);
    deliver(transport, start);
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice'));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice')); // duplicate; Kept's frame was lost
    deliver(transport, endOfContacts(7));

    expect(t.removed).toEqual([]);
    expect(t.synced).toEqual([]);
    expect(session.state.getContact(`c:${kept}`)).not.toBeNull();
  });

  it('a lookup reply for a key the walk never streamed cannot stand in for a dropped frame', async () => {
    const { session, transport } = makeSession();
    const kept = 'cc'.repeat(32);
    session.state.upsertContact({ key: `c:${kept}`, publicKeyHex: kept, name: 'Kept', kind: 'chat' });
    const t = track(session);

    deliver(transport, contactsStart(2));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice')); // Kept's frame is lost
    // A lookup for a contact the radio added after START: answered mid-walk.
    const newcomer = 'dd'.repeat(32);
    const lookup = session.getContactByKey(newcomer);
    await Promise.resolve();
    deliver(transport, contactFrame(newcomer, 'Newcomer'));
    expect(await lookup).toMatchObject({ publicKeyHex: newcomer });
    deliver(transport, endOfContacts(7));

    expect(t.removed).toEqual([]);
    expect(t.synced).toEqual([]);
    expect(session.state.getContact(`c:${kept}`)).not.toBeNull();
  });

  it('a lookup reply still spares a contact the stream never lists from a complete walk', async () => {
    const { session, transport } = makeSession();
    const t = track(session);
    const newcomer = 'dd'.repeat(32);
    session.state.upsertContact({ key: `c:${newcomer}`, publicKeyHex: newcomer, name: 'Newcomer', kind: 'chat' });

    deliver(transport, contactsStart(1));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice', 0xff, 7));
    const lookup = session.getContactByKey(newcomer);
    await Promise.resolve();
    deliver(transport, contactFrame(newcomer, 'Newcomer'));
    await lookup;
    deliver(transport, endOfContacts(7));

    expect(t.synced).toEqual([{ count: 1, mostRecentLastmod: 7 }]);
    expect(t.removed).toEqual([]);
    expect(session.state.getContact(`c:${newcomer}`)).not.toBeNull();
  });

  it('getContacts does not resolve a partial list when a stale END lands mid-walk', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const t = track(session);
    driveSync(transport, 2, 100); // walk 1

    let result: Models.Contact[] | undefined;
    void session.getContacts().then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(0);
    // Walk 2 gains a contact; walk 1's END is replayed after its first record.
    deliver(transport, contactsStart(3));
    deliver(transport, contactFrame('00'.repeat(32), 'Contact0', 0xff, 100));
    deliver(transport, endOfContacts(100)); // stale
    await vi.advanceTimersByTimeAsync(50);
    expect(result).toBeUndefined();

    deliver(transport, contactFrame('01'.repeat(32), 'Contact1'));
    deliver(transport, contactFrame('02'.repeat(32), 'Contact2', 0xff, 200));
    deliver(transport, endOfContacts(200));
    await vi.advanceTimersByTimeAsync(0);

    expect(result?.map((c) => c.name).sort()).toEqual(['Contact0', 'Contact1', 'Contact2']);
    expect(t.synced).toEqual([
      { count: 2, mostRecentLastmod: 100 },
      { count: 3, mostRecentLastmod: 200 },
    ]);
  });

  it('a short END that nothing follows still ends the walk after a short grace, unpruned', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const kept = 'cc'.repeat(32);
    session.state.upsertContact({ key: `c:${kept}`, publicKeyHex: kept, name: 'Kept', kind: 'chat' });
    const t = track(session);

    let resolved = false;
    void session.getContacts().then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, contactsStart(2));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice')); // Kept's frame is lost
    deliver(transport, endOfContacts(7));
    await vi.advanceTimersByTimeAsync(2_000); // well short of the 10s done wait

    expect(resolved).toBe(true);
    expect(t.removed).toEqual([]);
    expect(t.synced).toEqual([]);
    expect(session.getSyncProgress().contacts).toEqual({ done: 1, total: 1 });
  });

  it('a stale END after every record does not publish the previous walk’s cursor', () => {
    const { session, transport } = makeSession();
    const t = track(session);
    driveSync(transport, 1, 100); // walk 1: cursor 100

    deliver(transport, contactsStart(1));
    deliver(transport, contactFrame('00'.repeat(32), 'Contact0', 0xff, 200)); // modified since walk 1
    deliver(transport, endOfContacts(100)); // walk 1's END, replayed late
    deliver(transport, endOfContacts(200)); // walk 2's real END

    expect(t.synced).toEqual([
      { count: 1, mostRecentLastmod: 100 },
      { count: 1, mostRecentLastmod: 200 },
    ]);
  });

  it('a lost START on an empty radio: END still resolves getContacts promptly', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const t = track(session);

    let resolved = false;
    void session.getContacts().then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, endOfContacts(0)); // START lost; the radio holds nothing
    await vi.advanceTimersByTimeAsync(3_500); // past the START wait, well short of the 10s done wait

    expect(resolved).toBe(true);
    expect(t.synced).toEqual([]);
    expect(t.removed).toEqual([]);
  });

  it('an END arriving after a transport drop leaves progress and snapshots alone', () => {
    const { session, transport } = makeSession();
    const t = track(session);

    transport.setState('connected');
    deliver(transport, contactsStart(2));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice'));
    transport.setState('error'); // disconnect abandons the walk
    const progress = session.getSyncProgress().contacts;
    const snapshots = t.contacts;

    deliver(transport, endOfContacts(3));

    expect(session.getSyncProgress().contacts).toEqual(progress);
    expect(t.contacts).toBe(snapshots);
    expect(t.synced).toEqual([]);
  });

  it('a replayed lookup reply cannot stand in for a lost record either', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const bob = 'bb'.repeat(32);
    session.state.upsertContact({ key: `c:${bob}`, publicKeyHex: bob, name: 'Bob', kind: 'chat' });
    const t = track(session);

    deliver(transport, contactsStart(2));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice', 0xff, 7)); // Bob's frame is lost
    const carol = 'dd'.repeat(32);
    const lookup = session.getContactByKey(carol);
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, contactFrame(carol, 'Carol', 0xff, 9));
    await lookup;
    deliver(transport, contactFrame(carol, 'Carol', 0xff, 9)); // the lookup reply, replayed
    deliver(transport, endOfContacts(7));
    await vi.advanceTimersByTimeAsync(2_000); // past the grace

    expect(t.removed).toEqual([]);
    expect(t.synced).toEqual([]);
    expect(session.state.getContact(`c:${bob}`)).not.toBeNull();
  });

  it('a replayed END whose cursor is above this walk’s is held for the real one', () => {
    const { session, transport } = makeSession();
    const t = track(session);

    deliver(transport, contactsStart(1));
    deliver(transport, contactFrame('00'.repeat(32), 'Contact0', 0xff, 100));
    deliver(transport, endOfContacts(400)); // an earlier walk's, whose newest contact is gone
    expect(t.synced).toEqual([]);
    deliver(transport, endOfContacts(100)); // this walk's own

    expect(t.synced).toEqual([{ count: 1, mostRecentLastmod: 100 }]);
  });

  it('a whole walk whose only END carries another cursor completes after the grace with its own', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const stale = 'cc'.repeat(32);
    session.state.upsertContact({ key: `c:${stale}`, publicKeyHex: stale, name: 'Stale', kind: 'chat' });
    const t = track(session);

    deliver(transport, contactsStart(1));
    deliver(transport, contactFrame('00'.repeat(32), 'Contact0', 0xff, 100));
    deliver(transport, endOfContacts(400)); // stale; this walk's own END is lost
    await vi.advanceTimersByTimeAsync(2_000);

    expect(t.synced).toEqual([{ count: 1, mostRecentLastmod: 100 }]);
    expect(t.removed).toEqual([`c:${stale}`]); // every declared record arrived
  });

  it('a replayed record after a genuinely short END does not hold the walk open', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const t = track(session);

    let resolved = false;
    void session.getContacts().then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, contactsStart(2));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice', 0xff, 7)); // Bob's frame is lost
    deliver(transport, endOfContacts(7));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice', 0xff, 7)); // replayed
    await vi.advanceTimersByTimeAsync(2_000); // well short of the 10s done wait

    expect(resolved).toBe(true);
    expect(t.synced).toEqual([]);
  });

  it('a GET_CONTACTS the radio never answered stops owing a START once it expires', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const t = track(session);

    void session.getContacts(); // every reply is lost
    await vi.advanceTimersByTimeAsync(11_000); // the call gives up; so does its owed START
    const second = session.getContacts(); // a later walk completes normally
    await vi.advanceTimersByTimeAsync(0);
    driveSync(transport, 1, 5);
    await second;
    const progress = session.getSyncProgress().contacts;
    const snapshots = t.contacts;

    deliver(transport, endOfContacts(5)); // that walk's END, replayed

    expect(session.getSyncProgress().contacts).toEqual(progress);
    expect(t.contacts).toBe(snapshots);
    expect(t.synced).toEqual([{ count: 1, mostRecentLastmod: 5 }]);
  });

  it('a fresh START after an orphan END still completes normally', () => {
    const { session, transport } = makeSession();
    const t = track(session);
    deliver(transport, endOfContacts(1)); // orphan, ignored
    driveSync(transport, 2, 50);
    expect(t.synced).toEqual([{ count: 2, mostRecentLastmod: 50 }]);
    expect(session.state.getContacts()).toHaveLength(2);
  });
});

describe('shouldAutoAdd', () => {
  // `manualAddContacts` bit 0 is the only master switch: it is the firmware's
  // own `_prefs.manual_add_contacts`, mirrored from RESP_SELF_INFO byte 47.
  // `mode` is app-side state the library never assigns, so it must not gate
  // this — left at its `'all'` default it would swallow the per-kind flags.
  const config = (over: Partial<Models.AutoAddConfig>) => ({
    ...DEFAULT_AUTO_ADD_CONFIG,
    chat: false,
    repeater: false,
    room: false,
    sensor: false,
    ...over,
  });

  it('honours the per-kind flags when bit 0 is set', () => {
    const { ctx, state } = makeFeatureCtx();
    state.setAutoAddConfig(config({ manualAddContacts: 0x01, chat: true }));

    expect(shouldAutoAdd(ctx, ADV_TYPE.CHAT)).toBe(true);
    expect(shouldAutoAdd(ctx, ADV_TYPE.REPEATER)).toBe(false);
    expect(shouldAutoAdd(ctx, ADV_TYPE.ROOM)).toBe(false);
    expect(shouldAutoAdd(ctx, ADV_TYPE.SENSOR)).toBe(false);
  });

  it('ignores the per-kind flags when bit 0 is clear', () => {
    const { ctx, state } = makeFeatureCtx();
    state.setAutoAddConfig(config({ manualAddContacts: 0x00 }));

    for (const t of [ADV_TYPE.CHAT, ADV_TYPE.REPEATER, ADV_TYPE.ROOM, ADV_TYPE.SENSOR]) {
      expect(shouldAutoAdd(ctx, t)).toBe(true);
    }
  });

  it('reads only bit 0, not the whole byte', () => {
    const { ctx, state } = makeFeatureCtx();
    // Higher bits of `_prefs.manual_add_contacts` are not the auto-add switch;
    // a byte of 0xfe must still read as "auto-add everything".
    state.setAutoAddConfig(config({ manualAddContacts: 0xfe }));
    expect(shouldAutoAdd(ctx, ADV_TYPE.REPEATER)).toBe(true);

    state.setAutoAddConfig(config({ manualAddContacts: 0xff }));
    expect(shouldAutoAdd(ctx, ADV_TYPE.REPEATER)).toBe(false);
  });

  it('does not let the app-side `mode` override the radio byte', () => {
    const { ctx, state } = makeFeatureCtx();
    // `mode` sits at 'all' for any consumer that never seeds the mirror; the
    // radio saying "I honour my per-kind flags" must still win.
    state.setAutoAddConfig(config({ mode: 'all', manualAddContacts: 0x01 }));
    expect(shouldAutoAdd(ctx, ADV_TYPE.REPEATER)).toBe(false);
  });

  // The other direction, and the one that is NOT self-evident: `mode` must not
  // be consulted "only where it narrows" either. A consumer that seeds the
  // mirror (coresense does, from its persisted config) can hold a stale
  // `'selected'` against a radio that has since reported bit 0 CLEAR — the
  // radio auto-adds everything, so a refused advert means our map really is
  // behind it and the walk is legitimate. A `|| cfg.mode === 'selected'` clause
  // would suppress it, and a suppressed legitimate re-sync is a worse failure
  // than a redundant walk (the same trade the max-hop residual is declined on).
  // This case fails the moment that clause is reintroduced; nothing else does.
  it('does not let a stale `mode: selected` close the gate the radio left open', () => {
    const { ctx, state } = makeFeatureCtx();
    state.setAutoAddConfig(config({ mode: 'selected', manualAddContacts: 0x00 }));

    for (const t of [ADV_TYPE.CHAT, ADV_TYPE.REPEATER, ADV_TYPE.ROOM, ADV_TYPE.SENSOR]) {
      expect(shouldAutoAdd(ctx, t)).toBe(true);
    }
  });

  it('defaults an unknown ADV_TYPE to the chat flag', () => {
    const { ctx, state } = makeFeatureCtx();
    state.setAutoAddConfig(config({ manualAddContacts: 0x01, chat: true }));
    expect(shouldAutoAdd(ctx, 0x7f)).toBe(true);

    state.setAutoAddConfig(config({ manualAddContacts: 0x01, chat: false }));
    expect(shouldAutoAdd(ctx, 0x7f)).toBe(false);
  });
});

describe('contacts sync: one walk at a time (#107, #108)', () => {
  afterEach(() => vi.useRealTimers());

  const GET_CONTACTS = 0x04;
  const gets = (writes: Buffer[]) => writes.filter((f) => f[0] === GET_CONTACTS).length;
  const sentGets = (transport: Transports.Loopback) =>
    transport.sent.filter((f) => Buffer.from(f)[0] === GET_CONTACTS).length;

  // PUSH_NEW_ADVERT (0x8a) for a node the radio refused: with auto-add on (the
  // default mirror), the session schedules a background re-sync walk.
  function refusedAdvert(pubkeyHex: string): Buffer {
    const frame = contactFrame(pubkeyHex, 'Rita');
    frame[0] = 0x8a;
    return frame;
  }

  function radioErr(code: number): Buffer {
    return Buffer.from([0x01, code]); // RESP_ERR
  }

  it('queues a request behind the walk in flight, and coalesces those that wait', async () => {
    const { ctx, writes } = makeFeatureCtx();
    const phases: string[] = [];
    ctx.contactsSync = (sig) => phases.push(sig.phase);

    const first = await requestContacts(ctx);
    const second = requestContacts(ctx);
    const third = requestContacts(ctx);
    await Promise.resolve();
    expect(gets(writes)).toBe(1); // nothing else goes while walk 1 runs

    let firstDone = false;
    void first.done.then(() => {
      firstDone = true;
    });
    contactsFeature.handle(0x02, contactsStart(0), ctx);
    contactsFeature.handle(0x04, endOfContacts(0), ctx);
    await Promise.resolve();
    expect(firstDone).toBe(true);

    // One walk serves both waiting requests.
    const [h2, h3] = await Promise.all([second, third]);
    expect(gets(writes)).toBe(2);
    contactsFeature.handle(0x02, contactsStart(0), ctx);
    contactsFeature.handle(0x04, endOfContacts(0), ctx);
    await Promise.all([h2.done, h3.done]);
    expect(phases).toEqual(['start', 'done', 'start', 'done']);
    expect(gets(writes)).toBe(2);
  });

  it('getContacts waits out a background walk instead of taking its END (#108)', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const synced: Models.ContactsSyncedSummary[] = [];
    session.events.on('contactsSynced', (s) => synced.push(s));

    deliver(transport, refusedAdvert('ee'.repeat(32)));
    await vi.advanceTimersByTimeAsync(1_600); // the re-sync walk is written
    expect(sentGets(transport)).toBe(1);
    deliver(transport, contactsStart(2));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice', 0xff, 10));

    let result: Models.Contact[] | undefined;
    void session.getContacts().then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sentGets(transport)).toBe(1); // queued, not sent mid-walk

    // The background walk ends. That END is not getContacts' walk's.
    deliver(transport, contactFrame('ee'.repeat(32), 'Rita', 0xff, 10));
    deliver(transport, endOfContacts(10));
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toBeUndefined();
    expect(sentGets(transport)).toBe(2); // now getContacts' own walk goes

    // The radio stored one more contact in between; the result has it.
    deliver(transport, contactsStart(3));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice', 0xff, 10));
    deliver(transport, contactFrame('ee'.repeat(32), 'Rita', 0xff, 10));
    deliver(transport, contactFrame('ff'.repeat(32), 'Fred', 0xff, 20));
    deliver(transport, endOfContacts(20));
    await vi.advanceTimersByTimeAsync(0);

    expect(result?.map((c) => c.name).sort()).toEqual(['Alice', 'Fred', 'Rita']);
    expect(synced).toEqual([
      { count: 2, mostRecentLastmod: 10 },
      { count: 3, mostRecentLastmod: 20 },
    ]);
  });

  it('a stale END ahead of the walk’s START does not end it early (#107)', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const gone = 'cc'.repeat(32);
    session.state.upsertContact({ key: `c:${gone}`, publicKeyHex: gone, name: 'Gone', kind: 'chat' });
    const synced: Models.ContactsSyncedSummary[] = [];
    session.events.on('contactsSynced', (s) => synced.push(s));

    let result: Models.Contact[] | undefined;
    void session.getContacts().then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(0);
    // An earlier walk's END, written by the radio before our START.
    deliver(transport, endOfContacts(5));
    await vi.advanceTimersByTimeAsync(100);
    expect(result).toBeUndefined();

    deliver(transport, contactsStart(2));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice', 0xff, 30));
    await vi.advanceTimersByTimeAsync(2_000); // well past the grace: that END is gone
    expect(result).toBeUndefined();
    deliver(transport, contactFrame('bb'.repeat(32), 'Bob', 0xff, 40));
    deliver(transport, endOfContacts(40));
    await vi.advanceTimersByTimeAsync(0);

    // The whole walk landed, so it reconciled and reported its own cursor.
    expect(result?.map((c) => c.name).sort()).toEqual(['Alice', 'Bob']);
    expect(synced).toEqual([{ count: 2, mostRecentLastmod: 40 }]);
  });

  it('a refused walk ends at once, runs its handlers, and lets the next one go', async () => {
    const { ctx, writes } = makeFeatureCtx();
    const onErrs: ((ack: { ok: boolean; errorCode?: number }) => void)[] = [];
    ctx.writeExpectingReply = async (frame, _code, onErr) => {
      writes.push(frame);
      if (onErr) onErrs.push(onErr);
    };
    const refused: number[] = [];

    const first = await requestContacts(ctx, (ack) => refused.push(ack.errorCode ?? -1));
    const second = requestContacts(ctx);
    onErrs[0]({ ok: false, errorCode: 4 });
    await first.started;
    await first.done;
    expect(refused).toEqual([4]);
    await second;
    expect(gets(writes)).toBe(2);
  });

  it('a request still queued when the link drops rejects; the walk in flight resolves', async () => {
    const { ctx, writes } = makeFeatureCtx();
    const first = await requestContacts(ctx);
    const queued = requestContacts(ctx);

    abandonContactsIter(ctx); // the session's teardown

    await first.done;
    await expect(queued).rejects.toThrow(/connection closed/);
    expect(gets(writes)).toBe(1);
    // The gate is free for the next connection's walk.
    await requestContacts(ctx);
    expect(gets(writes)).toBe(2);
  });

  it('a failed GET_CONTACTS write rejects getContacts and leaves no timer running', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const send = transport.send.bind(transport);
    transport.send = async () => {
      throw new Error('write failed');
    };

    await expect(session.getContacts()).rejects.toThrow('write failed');
    expect(vi.getTimerCount()).toBe(0);
    // The gate is free: the next walk goes out.
    transport.send = send;
    void session.getContacts();
    await vi.advanceTimersByTimeAsync(0);
    expect(sentGets(transport)).toBe(1);
  });

  it('a listener throwing on the final flush still ends the walk', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    session.events.on('contacts', () => {
      throw new Error('listener blew up');
    });
    let result: Models.Contact[] | undefined;
    void session.getContacts().then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, contactsStart(1));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice', 0xff, 3));
    expect(() => deliver(transport, endOfContacts(3))).toThrow('listener blew up');
    await vi.advanceTimersByTimeAsync(0);

    expect(result?.map((c) => c.name)).toEqual(['Alice']);
    // Nothing is left stuck behind it.
    void session.getContacts();
    await vi.advanceTimersByTimeAsync(0);
    expect(sentGets(transport)).toBe(2);
  });

  it('an END standing in for a lost START frees that request’s reply slot', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    // Walk A: START lost, its record and END arrive.
    const a = session.getContacts();
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice', 0xff, 3));
    deliver(transport, endOfContacts(3));
    await a;
    // Walk B runs normally.
    const b = session.getContacts();
    await vi.advanceTimersByTimeAsync(0);
    driveSync(transport, 1, 3);
    await b;

    // A lookup's RESP_ERR NOT_FOUND must reach the lookup, not a leftover
    // GET_CONTACTS slot.
    let found: unknown = 'pending';
    void session.getContactByKey('bb'.repeat(32)).then((r) => {
      found = r;
    });
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, radioErr(2)); // NOT_FOUND
    await vi.advanceTimersByTimeAsync(0);
    expect(found).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a walk given up by the watchdog cannot lend its records to the next walk', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const kept = 'cc'.repeat(32);
    session.state.upsertContact({ key: `c:${kept}`, publicKeyHex: kept, name: 'Kept', kind: 'chat' });
    const removed: string[] = [];
    session.events.on('contactRemoved', (k) => removed.push(k));

    // Walk A (a background re-sync) declares 2, delivers 1, loses its END.
    deliver(transport, refusedAdvert('ee'.repeat(32)));
    await vi.advanceTimersByTimeAsync(1_600);
    deliver(transport, contactsStart(2));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice', 0xff, 3));
    const b = session.getContacts();
    await vi.advanceTimersByTimeAsync(10_500); // the watchdog gives A up; B goes
    expect(sentGets(transport)).toBe(2);

    // Walk B loses its START and delivers a different record, then END.
    deliver(transport, contactFrame('bb'.repeat(32), 'Bob', 0xff, 4));
    deliver(transport, endOfContacts(4));
    // Bob could be A's delayed tail, so the END waits out the grace.
    await vi.advanceTimersByTimeAsync(1_100);
    await b;

    expect(removed).toEqual([]);
    expect(session.state.getContact(`c:${kept}`)).not.toBeNull();
  });

  it('a lost START’s slot is freed even when replies beat the write’s completion', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const send = transport.send.bind(transport);
    let finishWrite!: () => void;
    let held = false;
    transport.send = async (bytes) => {
      await send(bytes);
      if (!held && bytes[0] === GET_CONTACTS) {
        held = true;
        await new Promise<void>((r) => {
          finishWrite = r;
        });
      }
    };

    // Walk A (a background re-sync): its write has not completed when its
    // record and END arrive with the START lost.
    deliver(transport, refusedAdvert('ee'.repeat(32)));
    await vi.advanceTimersByTimeAsync(1_600);
    const b = session.getContacts(); // walk B, queued
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice', 0xff, 3));
    deliver(transport, endOfContacts(3));
    await vi.advanceTimersByTimeAsync(0);
    expect(sentGets(transport)).toBe(2);
    driveSync(transport, 1, 3); // B runs normally
    finishWrite();
    await b;

    let found: unknown = 'pending';
    void session.getContactByKey('bb'.repeat(32)).then((r) => {
      found = r;
    });
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, radioErr(2)); // NOT_FOUND
    await vi.advanceTimersByTimeAsync(0);
    expect(found).toBeNull();
  });

  it('getContacts returns its own walk’s list even if its write completes after the next walk', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    const send = transport.send.bind(transport);
    let finishWrite!: () => void;
    let held = false;
    transport.send = async (bytes) => {
      await send(bytes);
      if (!held && bytes[0] === GET_CONTACTS) {
        held = true;
        await new Promise<void>((r) => {
          finishWrite = r;
        });
      }
    };

    let result: Models.Contact[] | undefined;
    void session.getContacts().then((r) => {
      result = r;
    }); // walk A: its write stays pending
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, refusedAdvert('ee'.repeat(32)));
    await vi.advanceTimersByTimeAsync(1_600); // walk B (a re-sync) queues behind A

    deliver(transport, contactsStart(1));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice', 0xff, 3));
    deliver(transport, endOfContacts(3)); // A ends; B goes
    await vi.advanceTimersByTimeAsync(0);
    expect(sentGets(transport)).toBe(2);
    deliver(transport, contactsStart(1));
    deliver(transport, contactFrame('bb'.repeat(32), 'Bob', 0xff, 4));
    deliver(transport, endOfContacts(4)); // B replaces the store
    expect(session.state.getContacts().map((c) => c.name)).toEqual(['Bob']);

    finishWrite(); // only now does A's caller resume
    await vi.advanceTimersByTimeAsync(0);
    expect(result?.map((c) => c.name)).toEqual(['Alice']);
  });

  it('a given-up walk’s delayed tail cannot end the next walk early', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    deliver(transport, refusedAdvert('ee'.repeat(32)));
    await vi.advanceTimersByTimeAsync(1_600);
    deliver(transport, contactsStart(2));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice', 0xff, 3));
    let result: Models.Contact[] | undefined;
    void session.getContacts().then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(10_500); // A given up; B sent
    expect(sentGets(transport)).toBe(2);

    // A's last record and END, delayed, then B's START.
    deliver(transport, contactFrame('ee'.repeat(32), 'Rita', 0xff, 3));
    deliver(transport, endOfContacts(3));
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toBeUndefined();
    driveSync(transport, 2, 9);
    await vi.advanceTimersByTimeAsync(0);
    expect(result?.map((c) => c.name).sort()).toEqual(['Contact0', 'Contact1']);
  });

  it('no contactsSynced when a listener aborts the reconcile', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    for (const k of ['cc', 'dd']) {
      const pk = k.repeat(32);
      session.state.upsertContact({ key: `c:${pk}`, publicKeyHex: pk, name: k, kind: 'chat' });
    }
    const synced: Models.ContactsSyncedSummary[] = [];
    session.events.on('contactsSynced', (s) => synced.push(s));
    session.events.on('contactRemoved', () => {
      throw new Error('listener blew up');
    });
    const p = session.getContacts();
    await vi.advanceTimersByTimeAsync(0);
    expect(() => driveSync(transport, 1, 3)).toThrow('listener blew up');
    await p;
    expect(synced).toEqual([]);
  });

  it('a held END does not outlive a walk whose write then fails', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    let fail!: (err: Error) => void;
    transport.send = () =>
      new Promise<void>((_resolve, reject) => {
        fail = reject;
      });

    const p = session.getContacts();
    const rejected = expect(p).rejects.toThrow('write failed');
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, endOfContacts(5)); // held: no START or record yet
    fail(new Error('write failed'));
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a walk gone silent after START is given up, so the next one is not stuck behind it', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    deliver(transport, refusedAdvert('ee'.repeat(32)));
    await vi.advanceTimersByTimeAsync(1_600);
    deliver(transport, contactsStart(3));
    deliver(transport, contactFrame('aa'.repeat(32), 'Alice'));

    let result: Models.Contact[] | undefined;
    void session.getContacts().then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(10_500); // the idle watchdog gives walk 1 up
    expect(sentGets(transport)).toBe(2);
    expect(result).toBeUndefined();

    driveSync(transport, 1, 5);
    await vi.advanceTimersByTimeAsync(0);
    expect(result?.map((c) => c.name)).toEqual(['Contact0']);
  });

  it('a RESP_ERR from the radio settles the queued getContacts walk too', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    let result: Models.Contact[] | undefined;
    void session.getContacts().then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, radioErr(4)); // BAD_STATE
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toEqual([]);
  });
});
