import type { FaultSettings, MockRadio, TcpServerHandle } from '@andyshinn/meshcore-mock-radio';
import { createMockRadioTest } from '@andyshinn/meshcore-mock-radio/vitest';
import { onTestFinished } from 'vitest';
import { MeshCoreSession, type Models, type Ports, Transports } from '../../../../src/index.js';
import type { LogLine } from './mockRadio';

// Real-clock counterpart of `mockRadio.ts` for the TCP smoke tests. `connect()`
// there drives fake timers, which cannot move a real socket, so these tests run
// the session, the mock and `node:net` on the wall clock and wait on conditions
// with a bound instead.

/**
 * The mock's fixture `test` on the real clock, strict, with the same
 * `failOnWarnings` check as the shared harness (the mock's default for a strict
 * world; see `mockRadio.ts` for why the check is needed on top of strict mode).
 */
export const test = createMockRadioTest({
  clock: 'real',
  world: { strict: true },
});

/** Upper bound for a single wait in the TCP tests, in real ms. */
export const WAIT_MS = 5_000;

/**
 * Upper bound for a whole handshake, in real ms. The session paces its
 * commands, so the 40 `GET_CHANNEL` slots alone take about 2 s of wall clock.
 */
export const SYNC_WAIT_MS = 15_000;

/** Test options for every TCP test: room for two handshakes and the waits around them. */
export const TCP_TEST = { timeout: 45_000 } as const;

/**
 * Poll `predicate` on the real clock until it holds. Rejects after
 * `timeoutMs`, with `describe()` appended to the message.
 */
export async function waitUntil(
  predicate: () => boolean,
  opts: { timeoutMs?: number; what?: string; describe?: () => string } = {},
): Promise<void> {
  const { timeoutMs = WAIT_MS, what = 'condition' } = opts;
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      const detail = opts.describe ? `; ${opts.describe()}` : '';
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}${detail}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Start the radio's TCP listener on an ephemeral port; closed when the test ends. */
export async function listenTcp(radio: MockRadio, faults?: FaultSettings): Promise<TcpServerHandle> {
  const handle = await radio.listen({ tcp: { port: 0, faults } });
  onTestFinished(() => handle.close());
  if (!handle.tcp) throw new Error('radio.listen did not start a TCP listener');
  return handle.tcp;
}

/** A `Transports.Tcp` dialling `server`; closed when the test ends. */
export function tcpTransport(server: TcpServerHandle): Transports.Tcp {
  const transport = new Transports.Tcp({ host: server.host, port: server.port, connectTimeoutMs: WAIT_MS });
  onTestFinished(() => transport.close());
  return transport;
}

/** The session's transport-state events, in order. */
export function recordTransportStates(session: MeshCoreSession): Models.TransportState[] {
  const states: Models.TransportState[] = [];
  session.events.on('transportState', (s) => states.push(s));
  return states;
}

/** Number of `NO_MORE_MESSAGES` replies the radio has sent so far. */
export function drainsAnswered(radio: MockRadio): number {
  return radio.frames.filter((f) => f.type === 'NO_MORE_MESSAGES').length;
}

/**
 * Wait until `session` has finished a handshake over its (already connected)
 * transport: sync progress `done`, then the post-handshake drain answered with
 * `NO_MORE_MESSAGES`, so no handshake traffic is in flight when it returns.
 * `drainsBefore` is {@link drainsAnswered} from before the handshake started,
 * so a reconnect does not count the first connection's drain.
 */
export async function untilSynced(session: MeshCoreSession, radio: MockRadio, drainsBefore = 0): Promise<void> {
  const describe = () =>
    `sync progress ${JSON.stringify(session.getSyncProgress())}; transport ${session.getTransportState()}; ` +
    `radio saw ${radio.frames.filter((f) => f.dir === 'in').length} commands`;
  await waitUntil(() => session.getSyncProgress().phase === 'done', {
    timeoutMs: SYNC_WAIT_MS,
    what: 'handshake to reach "done"',
    describe,
  });
  await waitUntil(() => drainsAnswered(radio) > drainsBefore, { what: 'the post-handshake drain', describe });
}

export interface TcpConnected {
  session: MeshCoreSession;
  transport: Transports.Tcp;
  /** Every `transportState` the session broadcast, from before `start()`. */
  states: Models.TransportState[];
  /** Every session log call, from before `start()`. */
  logs: LogLine[];
}

/**
 * Dial `server` with a real `Transports.Tcp`, start a session on it and wait
 * until it is synced (see {@link untilSynced}). Marks the frame log
 * `'handshake done'`. The session is stopped and the socket closed when the
 * test ends.
 */
export async function connectTcp(radio: MockRadio, server: TcpServerHandle): Promise<TcpConnected> {
  const transport = tcpTransport(server);
  await transport.connect();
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
  const session = new MeshCoreSession({ transport, logger });
  const states = recordTransportStates(session);
  const drainsBefore = drainsAnswered(radio);
  session.start();
  onTestFinished(() => session.stop());
  await untilSynced(session, radio, drainsBefore);
  radio.frameLog.mark('handshake done');
  return { session, transport, states, logs };
}
