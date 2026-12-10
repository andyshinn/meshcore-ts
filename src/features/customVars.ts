import { Buffer } from 'node:buffer';
import { CMD } from '../protocol/codes';
import type { FeatureContext } from './feature';

// CMD_GET_CUSTOM_VARS: [0x28]. The firmware ignores anything after the opcode
// and always answers with every setting its sensor manager exposes. `key` is
// still appended for compatibility with callers that pass one.
export function encodeGetCustomVar(key = ''): Buffer {
  const k = Buffer.from(key, 'utf8');
  const out = Buffer.alloc(1 + k.length);
  out[0] = CMD.GET_CUSTOM_VAR;
  k.copy(out, 1);
  return out;
}

// CMD_SET_CUSTOM_VAR: "key:value" UTF-8. The firmware splits on the FIRST ':',
// so a key must not contain one (the value may). Used for GPS enable /
// interval and any other sensor setting the firmware exposes.
export function encodeSetCustomVar(key: string, value: string | number | boolean): Buffer {
  const v = typeof value === 'boolean' ? (value ? '1' : '0') : String(value);
  const body = Buffer.from(`${key}:${v}`, 'utf8');
  const out = Buffer.alloc(1 + body.length);
  out[0] = CMD.SET_CUSTOM_VAR;
  body.copy(out, 1);
  return out;
}

// RESP_CUSTOM_VARS: comma-separated "key:value" pairs (firmware MyMesh.cpp).
// Example payload: "gps:1". The reply is EMPTY (just the code byte) on a radio
// whose sensor manager exposes no settings, e.g. no GPS hardware. `gps_interval`
// is write-only: the firmware accepts it but never reports it. For tolerance
// toward any legacy builds that emit newline or NUL separators we also split
// on those.
export function decodeCustomVars(frame: Buffer): Record<string, string> {
  if (frame.length < 2) return {};
  const text = frame.subarray(1).toString('utf8');
  const out: Record<string, string> = {};
  for (const entry of text.split(/[,\n\0]/)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon === -1) continue;
    out[trimmed.slice(0, colon).trim()] = trimmed.slice(colon + 1).trim();
  }
  return out;
}

/** The current connection's GPS operations: every command that changes or
 *  reads the GPS settings and folds the result into GpsConfig (the companion
 *  CLI's `gps on|off|period`, CMD_SET_CUSTOM_VAR `gps` / `gps_interval`,
 *  CMD_GET_CUSTOM_VARS). Each one writes, waits for its reply and updates
 *  GpsConfig before the next one writes, so the mirror is updated in the
 *  order the radio applied them. */
export interface GpsQueue {
  /** Tail of the queue: settles once every operation queued so far has. */
  tail: Promise<void>;
  /** Operations queued and not yet settled. */
  pending: number;
  /** Wake functions of the operations waiting for their turn; a teardown
   *  (see {@link resetGpsQueue}) calls them all. */
  waiters: Set<() => void>;
}

/** Per-session GPS write state. */
export interface GpsRuntime {
  queue: GpsQueue;
}

function createGpsQueue(): GpsQueue {
  return { tail: Promise.resolve(), pending: 0, waiters: new Set() };
}

export function createGpsRuntime(): GpsRuntime {
  return { queue: createGpsQueue() };
}

/** Resolves once `prev` settles or the queue is released, whichever is first. */
function waitTurn(queue: GpsQueue, prev: Promise<void>): Promise<void> {
  return new Promise<void>((resolve) => {
    const wake = () => {
      queue.waiters.delete(wake);
      resolve();
    };
    queue.waiters.add(wake);
    void prev.then(wake);
  });
}

/** Run `op` once every GPS operation queued before it has settled (resolved
 *  or rejected), or once the connection is torn down, whichever comes first;
 *  at once (in this turn) when none is queued. The slot is taken before `op`
 *  starts, so a GPS operation started from inside it (say, by a listener)
 *  still waits its turn. An op released by a teardown runs alongside the next
 *  connection's queue, so it must check its own connection before it writes
 *  (the session's callers all do, failing without writing). */
export function queueGpsOp<T>(ctx: FeatureContext, op: () => Promise<T>): Promise<T> {
  const queue = ctx.rt.gps.queue;
  const prev = queue.tail;
  const idle = queue.pending === 0;
  let settle!: () => void;
  queue.tail = new Promise<void>((resolve) => {
    settle = resolve;
  });
  queue.pending += 1;
  let run: Promise<T>;
  if (idle) {
    try {
      run = op();
    } catch (err) {
      run = Promise.reject(err);
    }
  } else {
    run = waitTurn(queue, prev).then(op);
  }
  const done = () => {
    queue.pending -= 1;
    settle();
  };
  run.then(done, done);
  return run;
}

/** Start a fresh GPS queue for the next connection and release every
 *  operation waiting in the old one. An operation of the old connection that
 *  never finishes (say, a transport write that never settles) then cannot
 *  hold up the next connection's GPS operations. */
export function resetGpsQueue(ctx: FeatureContext): void {
  const old = ctx.rt.gps.queue;
  ctx.rt.gps.queue = createGpsQueue();
  for (const wake of [...old.waiters]) wake();
}

/** Decode RESP_CUSTOM_VARS, emit `customVars` (always — `{}` is the answer
 *  from a radio with no settings, distinct from no answer at all), set the
 *  `gps` capability (emitting `deviceCapabilities` when it changes), then fold
 *  any gps / gps_interval value into GpsConfig and emit `gpsConfig`. Used by
 *  every session path that reads RESP_CUSTOM_VARS.
 *
 *  `live`, when given, says whether the connection the reply came in on is
 *  still up. It is checked before each step, so a reply from a torn-down link
 *  changes nothing, and a listener that tears the link down mid-way stops the
 *  rest. Returns the decoded map either way. */
export function applyCustomVars(
  ctx: FeatureContext,
  frame: Buffer,
  opts: { gpsOnlyOnChange?: boolean; live?: () => boolean } = {},
): Record<string, string> {
  const kv = decodeCustomVars(frame);
  const live = opts.live ?? (() => true);
  if (!live()) return kv;
  ctx.events.emit('customVars', { ...kv });
  if (!live()) return kv;
  setGpsCapability(ctx, 'gps' in kv);
  if (!live()) return kv;
  foldGpsVars(ctx, kv, opts.gpsOnlyOnChange);
  return kv;
}

/** Set (or, with `undefined`, clear) the three-state `gps` capability and emit
 *  `deviceCapabilities` when it changed. The firmware lists `gps` in
 *  RESP_CUSTOM_VARS only when built with GPS support and a module was detected
 *  at boot (EnvironmentSensorManager::getNumSettings); otherwise it also
 *  refuses CMD_SET_CUSTOM_VAR `gps:…`. */
export function setGpsCapability(ctx: FeatureContext, gps: boolean | undefined): void {
  const current = ctx.state.getDeviceCapabilities();
  if (current.gps === gps) return;
  const next = { ...current };
  if (gps === undefined) delete next.gps;
  else next.gps = gps;
  ctx.state.setDeviceCapabilities(next);
  ctx.events.emit('deviceCapabilities', next);
}

/** Fold gps / gps_interval values (as reported, or as just written) into
 *  GpsConfig and emit `gpsConfig`. No-op when neither key is present. With
 *  `onlyOnChange`, `gpsConfig` is emitted only when the value differs from the
 *  stored one (used by the settings poll so an idle poll is silent). */
export function foldGpsVars(ctx: FeatureContext, kv: Record<string, string>, onlyOnChange = false): void {
  if (kv.gps === undefined && kv.gps_interval === undefined) return;
  const current = ctx.state.getGpsConfig();
  // The firmware reads gps_interval with atoi and uses 1s for 0.
  const interval = kv.gps_interval !== undefined ? Number.parseInt(kv.gps_interval, 10) : Number.NaN;
  const next = {
    enabled: kv.gps !== undefined ? kv.gps !== '0' : current.enabled,
    intervalSec: Number.isNaN(interval) ? current.intervalSec : Math.max(1, interval),
  };
  if (onlyOnChange && next.enabled === current.enabled && next.intervalSec === current.intervalSec) return;
  ctx.state.setGpsConfig(next);
  ctx.events.emit('gpsConfig', next);
}
