import { type MockRadio, toHex } from '@andyshinn/meshcore-mock-radio';
import { createMockRadioTest, DEFAULT_FAKE_TIMERS } from '@andyshinn/meshcore-mock-radio/vitest';
import { expect, onTestFinished, vi } from 'vitest';
import { MeshCoreSession, type MeshCoreSessionOptions, Ports } from '../../../../src/index.js';

/**
 * Fake-clock start for every test: a fixed instant so timestamps (and so the
 * failure transcript) are the same on every run. Past 2026-01-01, so the
 * session's handshake clock sync treats the host clock as plausible.
 */
export const START_TIME = Date.UTC(2026, 5, 1);

/**
 * The mock's fixture `test` (`world`, `radio`, `transport`) with the suite's
 * defaults: the mock on Vitest fake timers (advancing fake time moves the
 * session and the simulated mesh together), a fixed start time, and a strict
 * world.
 *
 * Strict mode makes the mock throw `StrictModeError` where it would otherwise
 * record a warning. The throw lands in whatever called the mock, which for the
 * in-process transport is `transport.send()` — and the session catches and
 * logs write failures, so a strict-mode rejection alone does not fail a test.
 * The auto `noMockWarnings` fixture closes that gap: a strict test fails in
 * teardown if `world.warnings` is not empty. A test that provokes a warning on
 * purpose turns strict mode off with
 * `test.override({ mockRadioOptions: { world: { strict: false } } })` and
 * asserts `world.warnings` itself.
 */
export const test = createMockRadioTest({
  clock: 'vitest',
  // MOCK_PROFILE=fw-1.18 runs every test without its own `profile` override
  // against that firmware profile instead of the mock's default (fw-1.19), to
  // check the suite still holds on the older firmware.
  ...(process.env.MOCK_PROFILE ? { profile: process.env.MOCK_PROFILE } : {}),
  fakeTimers: { ...DEFAULT_FAKE_TIMERS, now: START_TIME },
  world: { strict: true },
}).extend({
  noMockWarnings: [
    async ({ world, onTestFinished }, use) => {
      onTestFinished(() => {
        if (world.strict) {
          expect(
            world.warnings.map((w) => `[${w.source}] ${w.message}`),
            'mock radio warnings',
          ).toEqual([]);
        }
      });
      await use(undefined);
    },
    { auto: true },
  ],
});

/** One session log call, as collected by {@link connect}. */
export interface LogLine {
  level: 'trace' | 'debug' | 'info' | 'warn' | 'error';
  message: string;
}

/** One session event, as collected by {@link connect}. */
export interface RecordedEvent<K extends Ports.EventName = Ports.EventName> {
  name: K;
  args: Parameters<Ports.EventMap[K]>;
}

/** Every event the session emitted, oldest first, from before `start()`. */
export interface EventLog {
  readonly all: RecordedEvent[];
  /** The argument lists of every `name` event, oldest first. */
  of<K extends Ports.EventName>(name: K): Parameters<Ports.EventMap[K]>[];
  /** Forget everything recorded so far (e.g. after setup). */
  clear(): void;
}

export interface ConnectOptions extends Partial<Omit<MeshCoreSessionOptions, 'transport' | 'logger'>> {
  /**
   * How far to drive the handshake before returning.
   *
   * - `'idle'` (default): through the steps the session runs after it reports
   *   `done` (battery read, clock sync, the first message-queue drain), so a
   *   test starts with no handshake traffic in flight. Ends when the radio
   *   answers that drain with `NO_MORE_MESSAGES`.
   * - `'done'`: as soon as `getSyncProgress().phase` is `'done'`.
   */
  until?: 'idle' | 'done';
  /** Runs on the new session before `start()`, e.g. to seed state the way an
   *  app restores it at startup. */
  beforeStart?: (session: MeshCoreSession) => void;
  /** Fake time to give up after, in ms. Default 30 000. */
  timeoutMs?: number;
}

export interface Connected {
  session: MeshCoreSession;
  /** Session events since construction (the handshake's included). */
  events: EventLog;
  /** Session log lines since construction. */
  logs: LogLine[];
}

/**
 * Build a `MeshCoreSession` on the mock radio's in-process transport, start
 * it, and advance fake time until the handshake is over (see
 * {@link ConnectOptions.until}). Then marks the radio's frame log
 * `'handshake done'`, so a failure transcript starts after the handshake.
 * The session is stopped when the test finishes.
 *
 * `test('…', async ({ radio, transport }) => { const { session } = await connect({ radio, transport }); … })`
 * (Vitest needs the fixtures destructured, so the context can't be passed whole).
 * Throws with the sync progress and the frames the radio saw when the
 * handshake does not finish within `timeoutMs` of fake time.
 */
export async function connect(
  ctx: { radio: MockRadio; transport: Ports.Transport },
  opts: ConnectOptions = {},
): Promise<Connected> {
  const { until = 'idle', timeoutMs = 30_000, beforeStart, ...sessionOpts } = opts;
  const { radio, transport } = ctx;
  const logs: LogLine[] = [];
  const logAt =
    (level: LogLine['level']) =>
    (...args: unknown[]) =>
      logs.push({ level, message: args.map(String).join(' ') });
  const logger: Ports.Logger = {
    trace: logAt('trace'),
    debug: logAt('debug'),
    info: logAt('info'),
    warn: logAt('warn'),
    error: logAt('error'),
  };
  const session = new MeshCoreSession({ ...sessionOpts, transport, logger });
  const events = recordEvents(session);
  beforeStart?.(session);
  session.start();
  onTestFinished(() => session.stop());

  const started = Date.now();
  const describe = () => `sync progress ${JSON.stringify(session.getSyncProgress())}; radio saw: ${commandsSeen(radio, 0)}`;
  await advanceUntil(() => session.getSyncProgress().phase === 'done', {
    timeoutMs,
    what: 'handshake to reach phase "done"',
    describe,
  });
  if (until === 'idle') {
    const after = radio.frameLog.lastSeq;
    await advanceUntil(() => radio.frames.some((f) => f.seq > after && f.type === 'NO_MORE_MESSAGES'), {
      timeoutMs: timeoutMs - (Date.now() - started),
      what: 'the post-handshake drain to end with NO_MORE_MESSAGES',
      describe: () => `radio saw since "done": ${commandsSeen(radio, after)}`,
    });
  }
  radio.frameLog.mark('handshake done');
  return { session, events, logs };
}

/**
 * Advance fake time in small steps until `predicate()` holds. Rejects once
 * `timeoutMs` of fake time has passed without it.
 *
 * Stopgap: proposed upstream as a mock API (see the integration plan), so
 * tests never pick a fixed duration to wait for a condition.
 */
export async function advanceUntil(
  predicate: () => boolean,
  opts: { timeoutMs?: number; stepMs?: number; what?: string; describe?: () => string } = {},
): Promise<void> {
  const { timeoutMs = 30_000, stepMs = 25, what = 'condition' } = opts;
  let waited = 0;
  while (!predicate()) {
    if (waited >= timeoutMs) {
      const detail = opts.describe ? `; ${opts.describe()}` : '';
      throw new Error(`timed out after ${waited} ms of fake time waiting for ${what}${detail}`);
    }
    await vi.advanceTimersByTimeAsync(stepMs);
    waited += stepMs;
  }
}

/** Advance fake time by `ms`, running the session's and the mesh's timers in order. */
export async function settle(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

/** The session's contact key (`c:<hex>`) for a mock node. */
export function keyOf(node: { publicKey: Uint8Array }): string {
  return `c:${toHex(node.publicKey)}`;
}

function recordEvents(session: MeshCoreSession): EventLog {
  const all: RecordedEvent[] = [];
  for (const name of Object.values(Ports.EventName)) {
    session.events.on(name, (...args: unknown[]) => {
      all.push({ name, args } as RecordedEvent);
    });
  }
  return {
    all,
    of: <K extends Ports.EventName>(name: K) =>
      all.filter((e) => e.name === name).map((e) => e.args as Parameters<Ports.EventMap[K]>),
    clear: () => {
      all.length = 0;
    },
  };
}

/** `TYPE ×n` summary of the commands the radio received after `afterSeq`. */
function commandsSeen(radio: MockRadio, afterSeq: number): string {
  const counts = new Map<string, number>();
  for (const f of radio.frames) {
    if (f.seq <= afterSeq || f.dir !== 'in') continue;
    counts.set(f.type, (counts.get(f.type) ?? 0) + 1);
  }
  if (counts.size === 0) return 'no commands';
  return [...counts].map(([type, n]) => (n > 1 ? `${type} ×${n}` : type)).join(', ');
}
