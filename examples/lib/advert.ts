/** The session methods {@link syncClockAndAdvert} calls. A structural type (not
 *  `MeshCoreSession`) so the unit test can run it against a stub. */
export interface AdvertSession {
  syncDeviceTime(): Promise<void>;
  sendSelfAdvert(flood?: boolean): Promise<{ ok: boolean; error?: string }>;
}

/**
 * Push the host clock to the radio, then send a flood advert.
 *
 * The handshake syncs the clock too, but only after the contact and channel
 * sync, so an advert sent on connect would carry a stale timestamp without the
 * explicit sync. Firmware refuses to move its clock backwards: when the radio
 * is ahead of the host (an RTC board, or another client set it forward),
 * SET_DEVICE_TIME answers ERR_CODE_ILLEGAL_ARG. That refusal is logged and the
 * advert still goes out, with the radio's (ahead) clock.
 */
export async function syncClockAndAdvert(
  session: AdvertSession,
  warn: (message: string) => void = console.warn,
): Promise<void> {
  try {
    await session.syncDeviceTime();
  } catch (err) {
    warn(`clock sync skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
  const r = await session.sendSelfAdvert(true);
  if (!r.ok) warn(`advert failed: ${r.error ?? 'unknown error'}`);
}
