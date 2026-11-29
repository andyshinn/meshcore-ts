import type { Buffer } from 'node:buffer';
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

/** What {@link syncDeviceTimeIfBehind} did. `skipped` = the radio's clock was
 *  already at or ahead of the host; `set` = SET_DEVICE_TIME was accepted;
 *  `rejected` = the radio answered RESP_ERR (e.g. ILLEGAL_ARG when its clock
 *  moved past ours between the read and the write) or did not answer. */
export type DeviceTimeSyncResult =
  | { action: 'skipped'; deviceTime: number; hostTime: number }
  | { action: 'set'; deviceTime: number | null; hostTime: number }
  | { action: 'rejected'; deviceTime: number | null; hostTime: number; error: Error };

/** Read the radio's clock and push the host's time if the radio is behind.
 *  If GET_DEVICE_TIME fails (no reply, RESP_ERR), the host time is pushed
 *  anyway: firmware refuses to move its clock backwards, so the worst case is
 *  a RESP_ERR that is reported as `rejected`. Never throws. */
export async function syncDeviceTimeIfBehind(
  ctx: FeatureContext,
  opts: { timeoutMs?: number; now?: () => number } = {},
): Promise<DeviceTimeSyncResult> {
  const now = opts.now ?? Date.now;
  let deviceTime: number | null = null;
  try {
    const frame = await ctx.requestOrNull(encodeGetDeviceTime(), RESP.CURR_TIME, opts.timeoutMs);
    deviceTime = frame ? decodeCurrTime(frame) : null;
  } catch (err) {
    ctx.log.debug(`GET_DEVICE_TIME failed: ${(err as Error).message}`);
  }
  const hostTime = Math.floor(now() / 1000);
  if (deviceTime !== null && deviceTime >= hostTime) {
    return { action: 'skipped', deviceTime, hostTime };
  }
  try {
    await ctx.request(encodeSetDeviceTime(hostTime), { timeoutMs: opts.timeoutMs });
    return { action: 'set', deviceTime, hostTime };
  } catch (err) {
    return { action: 'rejected', deviceTime, hostTime, error: err as Error };
  }
}
