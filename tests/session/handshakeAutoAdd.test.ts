import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTO_ADD_CONFIG } from '../../src/model/types.js';
import { noopLogger } from '../../src/ports/logger.js';
import { deliver, makeSession } from '../support/harness.js';

const CMD_GET_AUTOADD_CONFIG = 0x3b;
const CMD_GET_CONTACTS = 0x04;
const CMD_GET_CUSTOM_VARS = 0x28;
const RESP_AUTOADD_CONFIG = 0x19;
const RESP_ERR = 0x01;
const ERR_CODE_UNSUPPORTED_CMD = 0x01;
const ERR_CODE_BAD_STATE = 0x04;
const AUTO_ADD_REPEATER = 0x04;

const opcodes = (sent: Uint8Array[]): number[] => sent.map((f) => f[0] as number);

/** Connect and run the handshake up to its GET_AUTOADD_CONFIG write. */
async function connectThroughAppStart() {
  vi.useFakeTimers();
  const warnings: unknown[] = [];
  const logger = { ...noopLogger, warn: (msg: unknown) => warnings.push(msg) };
  const { session, transport } = makeSession({ logger });
  transport.setState('connected');
  await vi.advanceTimersByTimeAsync(100);
  return { session, transport, warnings };
}

describe('handshake reads the auto-add config', () => {
  afterEach(() => vi.useRealTimers());

  it('asks for it after APP_START, before the contact walk', async () => {
    const { transport } = await connectThroughAppStart();
    expect(opcodes(transport.sent)).toEqual([0x16, 0x01, CMD_GET_AUTOADD_CONFIG]);
    await vi.advanceTimersByTimeAsync(50);
    expect(opcodes(transport.sent).at(-1)).toBe(CMD_GET_CUSTOM_VARS);
    await vi.advanceTimersByTimeAsync(50);
    expect(opcodes(transport.sent).at(-1)).toBe(CMD_GET_CONTACTS);
  });

  it("takes the radio's flags in place of the library defaults", async () => {
    const { session, transport } = await connectThroughAppStart();
    const seen: unknown[] = [];
    session.events.on('autoAddConfig', (cfg) => seen.push(cfg));

    deliver(transport, Buffer.from([RESP_AUTOADD_CONFIG, AUTO_ADD_REPEATER, 0x02]));

    const expected = { chat: false, repeater: true, room: false, sensor: false, overwriteOldest: false, radioMaxHops: 2 };
    expect(session.state.getAutoAddConfig()).toMatchObject(expected);
    expect(seen).toEqual([expect.objectContaining(expected)]);
  });

  // Firmware before v1.12.0 has no CMD_GET_AUTOADD_CONFIG and answers any
  // unknown command RESP_ERR ERR_CODE_UNSUPPORTED_CMD. It has no per-kind flags
  // (upstream companion-v1.11.0 MyMesh.cpp: `!isAutoAddEnabled() && is_new`
  // stores nothing) and no overwrite-oldest, so the mirror is every flag off.
  it('carries on with every flag off when older firmware refuses it', async () => {
    const { session, transport, warnings } = await connectThroughAppStart();
    const seen: unknown[] = [];
    session.events.on('autoAddConfig', (cfg) => seen.push(cfg));

    deliver(transport, Buffer.from([RESP_ERR, ERR_CODE_UNSUPPORTED_CMD]));
    await vi.advanceTimersByTimeAsync(100);

    const expected = {
      ...DEFAULT_AUTO_ADD_CONFIG,
      chat: false,
      repeater: false,
      room: false,
      sensor: false,
      overwriteOldest: false,
    };
    expect(opcodes(transport.sent).at(-1)).toBe(CMD_GET_CONTACTS);
    expect(session.state.getAutoAddConfig()).toEqual(expected);
    expect(seen).toEqual([expected]);
    expect(session.getSyncProgress().phase).toBe('syncing');
    expect(warnings).toEqual([]);
  });

  it('keeps the defaults when the refusal is some other error', async () => {
    const { session, transport } = await connectThroughAppStart();

    deliver(transport, Buffer.from([RESP_ERR, ERR_CODE_BAD_STATE]));
    await vi.advanceTimersByTimeAsync(50);

    expect(session.state.getAutoAddConfig()).toEqual(DEFAULT_AUTO_ADD_CONFIG);
  });
});
