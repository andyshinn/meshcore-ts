import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deliver, makeSession } from '../support/harness.js';

const RESP_CUSTOM_VARS = 0x15;
const gpsOn = (): Buffer => Buffer.concat([Buffer.from([RESP_CUSTOM_VARS]), Buffer.from('gps:1', 'utf8')]);

// A RESP_CUSTOM_VARS that resolves a waiter just before the link drops must
// not put back the `gps` capability the teardown cleared.
describe('a custom-vars reply racing a disconnect', () => {
  afterEach(() => vi.useRealTimers());

  it('requestCustomVars resolves the map but leaves gps undefined', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession();
    transport.setState('connected');
    await vi.advanceTimersByTimeAsync(0);
    const vars = session.requestCustomVars();
    await vi.advanceTimersByTimeAsync(0);

    deliver(transport, gpsOn());
    transport.setState('idle'); // same turn: the awaiting code hasn't resumed yet

    await expect(vars).resolves.toEqual({ gps: '1' });
    expect(session.state.getDeviceCapabilities().gps).toBeUndefined();
    expect(session.state.getGpsConfig().enabled).toBe(false);
  });

  it('a settings poll applies nothing', async () => {
    vi.useFakeTimers();
    const { session, transport } = makeSession({ syncTimeOnConnect: false });
    transport.setState('connected');
    // Let the handshake give up on its unanswered steps.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.getSyncProgress().phase).toBe('done');
    session.watchRadioSettings({ intervalMs: 10_000 });
    const before = transport.sent.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transport.sent.slice(before).map((f) => f[0])).toContain(0x28);

    deliver(transport, gpsOn());
    transport.setState('idle');
    await vi.advanceTimersByTimeAsync(0);

    expect(session.state.getDeviceCapabilities().gps).toBeUndefined();
  });
});
