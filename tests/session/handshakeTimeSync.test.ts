import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deliver, makeSession } from '../support/harness.js';

const CMD_GET_DEVICE_TIME = 0x05;
const CMD_SET_DEVICE_TIME = 0x06;
const RESP_CONTACTS_START = 0x02;
const RESP_END_OF_CONTACTS = 0x04;
const HOST_EPOCH = 1_800_000_000;

const u32le = (n: number): number[] => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
const currTime = (epoch: number): Buffer => Buffer.from([0x09, ...u32le(epoch)]);
const opcodes = (sent: Uint8Array[]): number[] => sent.map((f) => f[0] as number);

/** Connect, answer the contact stream right away, and run the handshake up to
 *  the point where it has written GET_DEVICE_TIME (or finished, if disabled). */
async function connectThroughContacts(opts?: { syncTimeOnConnect?: boolean }) {
  vi.useFakeTimers();
  vi.setSystemTime(HOST_EPOCH * 1000);
  const { session, transport } = makeSession(opts);
  transport.setState('connected');
  await vi.advanceTimersByTimeAsync(200);
  deliver(transport, Buffer.from([RESP_CONTACTS_START, ...u32le(0)]));
  deliver(transport, Buffer.from([RESP_END_OF_CONTACTS, ...u32le(0)]));
  // 40 channel slots × 50 ms write gap, plus the batt/storage write.
  await vi.advanceTimersByTimeAsync(40 * 50 + 500);
  return { session, transport };
}

describe('handshake syncs the radio clock', () => {
  afterEach(() => vi.useRealTimers());

  it('sets the clock when GET_DEVICE_TIME shows the radio is behind', async () => {
    const { transport } = await connectThroughContacts();
    expect(opcodes(transport.sent)).toContain(CMD_GET_DEVICE_TIME);
    expect(opcodes(transport.sent)).not.toContain(CMD_SET_DEVICE_TIME);

    deliver(transport, currTime(HOST_EPOCH - 400 * 86_400)); // 400 days behind
    await vi.advanceTimersByTimeAsync(0);

    const set = transport.sent.find((f) => f[0] === CMD_SET_DEVICE_TIME);
    expect(set).toBeDefined();
    expect(Buffer.from(set as Uint8Array).readUInt32LE(1)).toBe(Math.floor(Date.now() / 1000));
    deliver(transport, Buffer.from([0x00])); // RESP_OK
    await vi.advanceTimersByTimeAsync(0);
  });

  it('leaves the clock alone when the radio is not behind', async () => {
    const { transport } = await connectThroughContacts();
    deliver(transport, currTime(HOST_EPOCH + 5));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(opcodes(transport.sent)).not.toContain(CMD_SET_DEVICE_TIME);
  });

  it('pushes host time anyway when GET_DEVICE_TIME gets no answer, and tolerates RESP_ERR', async () => {
    const { session, transport } = await connectThroughContacts();
    await vi.advanceTimersByTimeAsync(2_000); // GET_DEVICE_TIME times out
    expect(opcodes(transport.sent)).toContain(CMD_SET_DEVICE_TIME);
    deliver(transport, Buffer.from([0x01, 0x06])); // RESP_ERR ILLEGAL_ARG
    await vi.advanceTimersByTimeAsync(0);
    // The handshake carried on: the session still answers a user request.
    const p = session.getDeviceTime();
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, currTime(HOST_EPOCH));
    await expect(p).resolves.toBe(HOST_EPOCH);
  });

  it('does nothing with syncTimeOnConnect: false', async () => {
    const { transport } = await connectThroughContacts({ syncTimeOnConnect: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(opcodes(transport.sent)).not.toContain(CMD_GET_DEVICE_TIME);
    expect(opcodes(transport.sent)).not.toContain(CMD_SET_DEVICE_TIME);
  });
});
