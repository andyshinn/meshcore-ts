import { describe, expect, it, vi } from 'vitest';
import { syncClockAndAdvert } from '../../examples/lib/advert';
import { ProtocolError } from '../../src/model/errors';

describe('examples syncClockAndAdvert', () => {
  const stub = (sync: () => Promise<void>, advert = { ok: true } as { ok: boolean; error?: string }) => {
    const calls: string[] = [];
    return {
      calls,
      session: {
        syncDeviceTime: vi.fn(async () => {
          calls.push('sync');
          await sync();
        }),
        sendSelfAdvert: vi.fn(async (_flood?: boolean) => {
          calls.push('advert');
          return advert;
        }),
      },
    };
  };

  it('syncs the clock before sending a flood advert', async () => {
    const { calls, session } = stub(async () => {});
    const warn = vi.fn();
    await syncClockAndAdvert(session, warn);
    expect(calls).toEqual(['sync', 'advert']);
    expect(session.sendSelfAdvert).toHaveBeenCalledWith(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('still advertises when the radio refuses to move its clock backwards', async () => {
    const { calls, session } = stub(async () => {
      throw new ProtocolError(6); // firmware ERR_CODE_ILLEGAL_ARG
    });
    const warn = vi.fn();
    await expect(syncClockAndAdvert(session, warn)).resolves.toBeUndefined();
    expect(calls).toEqual(['sync', 'advert']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('clock sync skipped'));
  });

  it('logs a failed advert instead of throwing', async () => {
    const { session } = stub(async () => {}, { ok: false, error: 'not connected' });
    const warn = vi.fn();
    await syncClockAndAdvert(session, warn);
    expect(warn).toHaveBeenCalledWith('advert failed: not connected');
  });
});
