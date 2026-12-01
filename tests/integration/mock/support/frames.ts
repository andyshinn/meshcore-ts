import type { MockRadio, OnAirEntry, World } from '@andyshinn/meshcore-mock-radio';

/**
 * The commands of `type` the radio received after its latest frame-log mark
 * (or after `afterSeq`), oldest first.
 *
 * Stopgap: the mock's `toHaveReceivedCommand` / `toHavePushed` look at the
 * whole log, so "the session did not send X after the handshake" cannot be
 * said with them when the handshake itself sent X (GET_CONTACTS). Proposed
 * upstream as a `since` option on the matchers.
 */
export function commandsSinceMark(radio: MockRadio, type: string, afterSeq = radio.frameLog.lastMark?.seq ?? 0) {
  return radio.frames.filter((f) => f.seq > afterSeq && f.dir === 'in' && f.type === type);
}

/** The push / response types the radio wrote after its latest mark, oldest first. */
export function outTypesSinceMark(radio: MockRadio, afterSeq = radio.frameLog.lastMark?.seq ?? 0): string[] {
  return radio.frames.filter((f) => f.seq > afterSeq && f.dir === 'out').map((f) => f.type);
}

/**
 * Every on-air packet `node` heard (delivered to it while online), recorded
 * from the moment this is called.
 *
 * Stopgap: mock nodes do not keep a log of what they received, only of what
 * they sent (`toHaveSentOnAir`), so "a neighbour heard the advert" is read off
 * the world's `deliver` event. Proposed upstream as a `toHaveHeard` matcher.
 */
export function recordHeard(world: World, node: { id: string }): OnAirEntry[] {
  const heard: OnAirEntry[] = [];
  world.on('deliver', (e) => {
    if (e.to === node.id) heard.push(e.entry);
  });
  return heard;
}
