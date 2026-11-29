import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import type { FeatureContext } from '../../src/features/feature';
import {
  CLOCK_FLOOR_SECS,
  decodeCurrTime,
  encodeGetDeviceTime,
  encodeSetDeviceTime,
  MAX_CLOCK_STEP_SECS,
  syncDeviceTimeIfBehind,
} from '../../src/features/time';
import { ProtocolError, ProtocolTimeoutError } from '../../src/model/errors';

describe('time feature encode/decode', () => {
  it('encodeGetDeviceTime is the bare opcode', () => {
    expect(encodeGetDeviceTime().toString('hex')).toBe('05');
  });

  it('encodeSetDeviceTime is [0x06][epoch u32 LE]', () => {
    expect(encodeSetDeviceTime(0x01020304).toString('hex')).toBe('06' + '04030201');
  });

  it('decodeCurrTime reads the little-endian epoch after the code byte', () => {
    expect(decodeCurrTime(Buffer.from([0x09, 0x04, 0x03, 0x02, 0x01]))).toBe(0x01020304);
  });

  it('decodeCurrTime returns null for a short frame', () => {
    expect(decodeCurrTime(Buffer.from([0x09, 0x04]))).toBeNull();
  });
});

describe('syncDeviceTimeIfBehind', () => {
  const HOST = 1_800_000_000; // past CLOCK_FLOOR_SECS
  const STALE_BOOT_CLOCK = 1_715_770_351; // before CLOCK_FLOOR_SECS
  const currTime = (epoch: number): Buffer => {
    const b = Buffer.alloc(5);
    b[0] = 0x09;
    b.writeUInt32LE(epoch, 1);
    return b;
  };
  const now = (secs: number) => () => secs * 1000;

  // Only the members syncDeviceTimeIfBehind touches; the cast keeps it local.
  function makeCtx(
    get: () => Promise<Buffer | null>,
    set: (frame: Buffer) => Promise<Buffer> = async () => Buffer.alloc(0),
  ) {
    const request = vi.fn(set);
    const ctx = {
      requestOrNull: vi.fn(get),
      request,
      log: { debug: vi.fn() },
      getTransportState: () => 'connected',
    } as unknown as FeatureContext;
    return { ctx, request };
  }

  it('skips when the radio clock equals the host clock', async () => {
    const { ctx, request } = makeCtx(async () => currTime(HOST));
    await expect(syncDeviceTimeIfBehind(ctx, { now: now(HOST) })).resolves.toEqual({
      action: 'skipped',
      reason: 'not-behind',
      deviceTime: HOST,
      hostTime: HOST,
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('sets the host time when the radio has a stale boot clock', async () => {
    const { ctx, request } = makeCtx(async () => currTime(STALE_BOOT_CLOCK));
    const r = await syncDeviceTimeIfBehind(ctx, { now: now(HOST) });
    expect(r).toEqual({ action: 'set', deviceTime: STALE_BOOT_CLOCK, hostTime: HOST });
    expect(request.mock.calls[0]?.[0]).toEqual(encodeSetDeviceTime(HOST));
  });

  it('pushes blind when GET_DEVICE_TIME answers RESP_ERR or times out', async () => {
    const err = makeCtx(async () => null);
    await expect(syncDeviceTimeIfBehind(err.ctx, { now: now(HOST) })).resolves.toMatchObject({ action: 'set' });
    const timeout = makeCtx(async () => {
      throw new ProtocolTimeoutError(0x09);
    });
    await expect(syncDeviceTimeIfBehind(timeout.ctx, { now: now(HOST) })).resolves.toMatchObject({
      action: 'set',
      deviceTime: null,
    });
  });

  it('aborts without writing when GET_DEVICE_TIME fails with a disconnect', async () => {
    const { ctx, request } = makeCtx(async () => {
      throw new Error('transport disconnected');
    });
    const r = await syncDeviceTimeIfBehind(ctx, { now: now(HOST) });
    expect(r).toMatchObject({ action: 'aborted', error: { message: 'transport disconnected' } });
    expect(request).not.toHaveBeenCalled();
  });

  it('aborts without writing when the session is no longer commandable', async () => {
    const { ctx, request } = makeCtx(async () => null);
    const r = await syncDeviceTimeIfBehind(ctx, { now: now(HOST), isCommandable: () => false });
    expect(r).toMatchObject({ action: 'aborted' });
    expect(request).not.toHaveBeenCalled();
  });

  it('reports a refused SET_DEVICE_TIME as rejected', async () => {
    const { ctx } = makeCtx(
      async () => null,
      async () => {
        throw new ProtocolError(6);
      },
    );
    await expect(syncDeviceTimeIfBehind(ctx, { now: now(HOST) })).resolves.toMatchObject({ action: 'rejected' });
  });

  it('skips a host clock before the floor', async () => {
    const { ctx, request } = makeCtx(async () => currTime(STALE_BOOT_CLOCK - 1_000));
    const r = await syncDeviceTimeIfBehind(ctx, { now: now(CLOCK_FLOOR_SECS - 1) });
    expect(r).toMatchObject({ action: 'skipped', reason: 'implausible-host-clock' });
    expect(request).not.toHaveBeenCalled();
  });

  it('skips a host clock more than a day ahead of a radio clock that reads a real time', async () => {
    const tooFar = makeCtx(async () => currTime(HOST - MAX_CLOCK_STEP_SECS - 1));
    await expect(syncDeviceTimeIfBehind(tooFar.ctx, { now: now(HOST) })).resolves.toMatchObject({
      action: 'skipped',
      reason: 'implausible-host-clock',
    });
    expect(tooFar.request).not.toHaveBeenCalled();
    const oneDay = makeCtx(async () => currTime(HOST - MAX_CLOCK_STEP_SECS));
    await expect(syncDeviceTimeIfBehind(oneDay.ctx, { now: now(HOST) })).resolves.toMatchObject({ action: 'set' });
  });
});
