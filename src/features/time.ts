import type { Buffer } from 'node:buffer';
import { ProtocolTimeoutError } from '../model/errors';
import { BufferReader, BufferWriter } from '../protocol/buffer';
import { CMD, RESP } from '../protocol/codes';
import type { FeatureContext } from './feature';

// CMD_GET_DEVICE_TIME: [0x05]. Replies RESP_CURR_TIME.
export function encodeGetDeviceTime(): Buffer {
  return new BufferWriter().writeByte(CMD.GET_DEVICE_TIME).toBuffer();
}

// CMD_SET_DEVICE_TIME: [0x06][epoch u32 LE]. Firmware rejects with
// ERR_CODE_ILLEGAL_ARG when epoch < its current clock. Replies RESP_OK/ERR.
export function encodeSetDeviceTime(epochSecs: number): Buffer {
  return new BufferWriter().writeByte(CMD.SET_DEVICE_TIME).writeUInt32LE(epochSecs).toBuffer();
}

// RESP_CURR_TIME: [0x09][epoch u32 LE].
export function decodeCurrTime(frame: Buffer): number | null {
  const r = new BufferReader(frame);
  r.readByte(); // code
  if (r.remaining < 4) return null;
  return r.readUInt32LE();
}

/** Read the radio's RTC clock (unix seconds). */
export async function getDeviceTime(ctx: FeatureContext): Promise<number> {
  const frame = await ctx.request(encodeGetDeviceTime(), { expect: RESP.CURR_TIME });
  const t = decodeCurrTime(frame);
  if (t === null) throw new Error('malformed RESP_CURR_TIME');
  return t;
}

/** Set the radio's RTC clock (unix seconds). Throws ProtocolError on rejection. */
export async function setDeviceTime(ctx: FeatureContext, epochSecs: number): Promise<void> {
  await ctx.request(encodeSetDeviceTime(epochSecs));
}

/** Push the host's current time to the radio. */
export async function syncDeviceTime(ctx: FeatureContext): Promise<void> {
  await setDeviceTime(ctx, Math.floor(Date.now() / 1000));
}

/** A host clock before this (2026-01-01T00:00:00Z, before this feature
 *  shipped) is unset or wrong; {@link syncDeviceTimeIfBehind} won't push it.
 *  A radio clock before it is a stale boot clock, not a real reading. */
export const CLOCK_FLOOR_SECS = 1_767_225_600;

/** The furthest {@link syncDeviceTimeIfBehind} steps a radio clock that already
 *  reads a real time (at or past {@link CLOCK_FLOOR_SECS}). A clock that was
 *  right once doesn't drift a day, so a bigger gap means one of the two clocks
 *  is wrong, and only leaving the radio alone can be undone. */
export const MAX_CLOCK_STEP_SECS = 86_400;

/** What {@link syncDeviceTimeIfBehind} did.
 *  - `skipped`: nothing was written. `reason` is `not-behind` (the radio's
 *    clock is at or ahead of the host's) or `implausible-host-clock` (the host
 *    clock is before {@link CLOCK_FLOOR_SECS}, or more than
 *    {@link MAX_CLOCK_STEP_SECS} ahead of a radio clock that reads a real time).
 *  - `set`: SET_DEVICE_TIME was accepted.
 *  - `rejected`: the radio answered SET_DEVICE_TIME with RESP_ERR (e.g.
 *    ILLEGAL_ARG when its clock moved past ours between the read and the
 *    write) or did not answer.
 *  - `aborted`: nothing was written because GET_DEVICE_TIME failed other than
 *    by a timeout (the link dropped, the session stopped; `error` says how), or
 *    the session could no longer send commands. */
export type DeviceTimeSyncResult =
  | { action: 'skipped'; reason: 'not-behind' | 'implausible-host-clock'; deviceTime: number | null; hostTime: number }
  | { action: 'set'; deviceTime: number | null; hostTime: number }
  | { action: 'rejected'; deviceTime: number | null; hostTime: number; error: Error }
  | { action: 'aborted'; deviceTime: number | null; hostTime: number; error?: Error };

/** Read the radio's clock and push the host's time if the radio is behind.
 *  If GET_DEVICE_TIME times out, answers RESP_ERR or sends a malformed reply,
 *  the host time is pushed anyway: firmware refuses to move its clock
 *  backwards, so the worst case is a RESP_ERR that is reported as `rejected`.
 *  Any other GET failure (a disconnect) returns `aborted` without writing, and
 *  so does `isCommandable()` (default: the transport is connected) returning
 *  false just before the write: an ack waiter armed on a dead link would
 *  outlive the session's teardown and take the RESP_OK of a command sent after
 *  a reconnect. The host clock is sanity-checked before the push, because a
 *  push that turns out to be ahead can't be undone (see
 *  {@link DeviceTimeSyncResult}). Never throws. */
export async function syncDeviceTimeIfBehind(
  ctx: FeatureContext,
  opts: { timeoutMs?: number; now?: () => number; isCommandable?: () => boolean } = {},
): Promise<DeviceTimeSyncResult> {
  const now = opts.now ?? Date.now;
  const isCommandable = opts.isCommandable ?? (() => ctx.getTransportState() === 'connected');
  let deviceTime: number | null = null;
  try {
    const frame = await ctx.requestOrNull(encodeGetDeviceTime(), RESP.CURR_TIME, opts.timeoutMs);
    deviceTime = frame ? decodeCurrTime(frame) : null;
  } catch (err) {
    if (!(err instanceof ProtocolTimeoutError)) {
      return { action: 'aborted', deviceTime: null, hostTime: Math.floor(now() / 1000), error: err as Error };
    }
    ctx.log.debug(`GET_DEVICE_TIME failed: ${err.message}`);
  }
  const hostTime = Math.floor(now() / 1000);
  if (deviceTime !== null && deviceTime >= hostTime) {
    return { action: 'skipped', reason: 'not-behind', deviceTime, hostTime };
  }
  const farAheadOfRealClock =
    deviceTime !== null && deviceTime >= CLOCK_FLOOR_SECS && hostTime - deviceTime > MAX_CLOCK_STEP_SECS;
  if (hostTime < CLOCK_FLOOR_SECS || farAheadOfRealClock) {
    return { action: 'skipped', reason: 'implausible-host-clock', deviceTime, hostTime };
  }
  if (!isCommandable()) return { action: 'aborted', deviceTime, hostTime };
  try {
    await ctx.request(encodeSetDeviceTime(hostTime), { timeoutMs: opts.timeoutMs });
    return { action: 'set', deviceTime, hostTime };
  } catch (err) {
    return { action: 'rejected', deviceTime, hostTime, error: err as Error };
  }
}
