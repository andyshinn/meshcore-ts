import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deliver, makeSession } from '../support/harness.js';

const CMD_GET_DEVICE_TIME = 0x05;
const CMD_SET_DEVICE_TIME = 0x06;
const CMD_GET_NEXT_MSG = 0x0a; // the handshake's last step, the inbox drain
const CMD_GET_CHANNEL = 0x1f;
const CMD_GET_CUSTOM_VARS = 0x28;
const RESP_CUSTOM_VARS = 0x15;
const RESP_CONTACTS_START = 0x02;
const RESP_AUTOADD_CONFIG = 0x19;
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
  deliver(transport, Buffer.from([RESP_AUTOADD_CONFIG, 0x00, 0x00]));
  await vi.advanceTimersByTimeAsync(100);
  deliver(transport, Buffer.from([RESP_CONTACTS_START, ...u32le(0)]));
  deliver(transport, Buffer.from([RESP_END_OF_CONTACTS, ...u32le(0)]));
  // 40 channel slots × 50 ms write gap, plus the batt/storage and custom-vars writes.
  await vi.advanceTimersByTimeAsync(40 * 50 + 500);
  // Answer every GET_CHANNEL as an empty slot, as the firmware does. Left
  // unanswered, each would time out into an ack-FIFO tombstone that takes a
  // later reply.
  for (const f of transport.sent) {
    if (f[0] === CMD_GET_CHANNEL) deliver(transport, Buffer.from([0x01, 0x02])); // RESP_ERR NOT_FOUND
  }
  // The handshake reads the sensor settings before the clock step.
  expect(opcodes(transport.sent)).toContain(CMD_GET_CUSTOM_VARS);
  deliver(transport, Buffer.from([RESP_CUSTOM_VARS])); // no settings
  await vi.advanceTimersByTimeAsync(100);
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
    expect(opcodes(transport.sent)).not.toContain(CMD_GET_NEXT_MSG);
    deliver(transport, Buffer.from([0x00])); // RESP_OK
    await vi.advanceTimersByTimeAsync(300);
    expect(opcodes(transport.sent)).toContain(CMD_GET_NEXT_MSG);
  });

  it('leaves the clock alone when the radio is not behind', async () => {
    const { transport } = await connectThroughContacts();
    deliver(transport, currTime(HOST_EPOCH + 5));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(opcodes(transport.sent)).not.toContain(CMD_SET_DEVICE_TIME);
  });

  it('pushes host time anyway when GET_DEVICE_TIME gets no answer, and tolerates RESP_ERR', async () => {
    const { transport } = await connectThroughContacts();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(opcodes(transport.sent)).not.toContain(CMD_SET_DEVICE_TIME);
    await vi.advanceTimersByTimeAsync(1_000); // GET_DEVICE_TIME times out at 5 s
    expect(opcodes(transport.sent)).toContain(CMD_SET_DEVICE_TIME);
    expect(opcodes(transport.sent)).not.toContain(CMD_GET_NEXT_MSG);
    deliver(transport, Buffer.from([0x01])); // GET_DEVICE_TIME's late RESP_ERR: dropped
    await vi.advanceTimersByTimeAsync(300);
    expect(opcodes(transport.sent)).not.toContain(CMD_GET_NEXT_MSG);
    deliver(transport, Buffer.from([0x01, 0x06])); // SET_DEVICE_TIME's RESP_ERR ILLEGAL_ARG
    // The handshake carried on: its drain step writes GET_NEXT_MSG.
    await vi.advanceTimersByTimeAsync(300);
    expect(opcodes(transport.sent)).toContain(CMD_GET_NEXT_MSG);
  });

  it("does not credit SET_DEVICE_TIME's late RESP_OK to a user setDeviceTime", async () => {
    const { session, transport } = await connectThroughContacts();
    deliver(transport, currTime(HOST_EPOCH - 400 * 86_400)); // radio behind → SET
    await vi.advanceTimersByTimeAsync(5_000); // SET_DEVICE_TIME times out
    const settled = session.setDeviceTime(HOST_EPOCH - 10).then(
      () => 'resolved',
      (err: Error) => err.message,
    );
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, Buffer.from([0x00])); // the handshake SET's late RESP_OK
    deliver(transport, Buffer.from([0x01, 0x06])); // the user's RESP_ERR ILLEGAL_ARG
    await vi.advanceTimersByTimeAsync(0);
    await expect(settled).resolves.not.toBe('resolved');
  });

  it('writes no SET_DEVICE_TIME when the link drops during GET_DEVICE_TIME', async () => {
    const { session, transport } = await connectThroughContacts();
    expect(opcodes(transport.sent)).toContain(CMD_GET_DEVICE_TIME);
    transport.setState('idle');
    await vi.advanceTimersByTimeAsync(0);
    expect(opcodes(transport.sent)).not.toContain(CMD_SET_DEVICE_TIME);
    // No ack waiter armed after the teardown cleared the queue.
    expect((session as unknown as { pendingAcks: unknown[] }).pendingAcks).toHaveLength(0);

    // After a fast reconnect, the user's acked command gets its own RESP_OK.
    transport.setState('connected');
    const settled = session.setDeviceTime(HOST_EPOCH).then(
      () => 'resolved',
      (err: Error) => err.message,
    );
    await vi.advanceTimersByTimeAsync(0);
    deliver(transport, Buffer.from([0x00])); // RESP_OK
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(settled).resolves.toBe('resolved');
  });

  it('does nothing with syncTimeOnConnect: false', async () => {
    const { transport } = await connectThroughContacts({ syncTimeOnConnect: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(opcodes(transport.sent)).not.toContain(CMD_GET_DEVICE_TIME);
    expect(opcodes(transport.sent)).not.toContain(CMD_SET_DEVICE_TIME);
  });
});
