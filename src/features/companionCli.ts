import { Buffer } from 'node:buffer';
import { CompanionCliError, ProtocolError } from '../model/errors';
import { LOCAL_CLI_TIMEOUT_MS } from '../model/timeouts';
import { CMD, ERR_CODE, RESP } from '../protocol/codes';
import { foldGpsVars, queueGpsOp } from './customVars';
import type { FeatureContext } from './feature';
import { describeErrCode } from './repeaterAdmin';
import { checkTimeoutMs } from './timeoutOption';

// The companion radio's own CLI: CMD_RUN_CLI_COMMAND → RESP_CODE_CLI_REPLY
// (firmware v1.18+, FIRMWARE_VER_CODE 14). Unlike repeaterSendCli nothing goes
// on the air: the radio runs the line through MyMesh::handleCommand and writes
// the reply straight back (upstream companion-v1.19.0
// examples/companion_radio/MyMesh.cpp:1107-1120).

/** First FIRMWARE_VER_CODE with CMD_RUN_CLI_COMMAND (fw: companion_radio/MyMesh.cpp:68 "v14+"). */
export const LOCAL_CLI_MIN_VER = 14;

/** Shortest command the firmware runs: the handler needs `len >= 3`, i.e. the
 *  code byte and 2 command bytes (fw: companion_radio/MyMesh.cpp:1107). A
 *  shorter one falls through to ERR_CODE_UNSUPPORTED_CMD. */
export const LOCAL_CLI_MIN_COMMAND_BYTES = 2;

/** Longest command text that fits one companion frame: MAX_FRAME_SIZE 176
 *  (fw: helpers/BaseSerialInterface.h:5) less the code byte. */
export const LOCAL_CLI_MAX_FRAME_COMMAND_BYTES = 175;

/** Bytes of the `XX|` reply tag {@link runCli} puts on every command: in
 *  front of a command with no prefix of its own, in place of a caller's. */
export const LOCAL_CLI_TAG_BYTES = 3;

/** Longest command {@link runCli} takes, not counting leading spaces: the
 *  frame's 175 bytes less the 3-byte reply tag the session adds. A command
 *  carrying its own `XX|` prefix has the tag written over that prefix, so it
 *  may use all 175. */
export const LOCAL_CLI_MAX_COMMAND_BYTES = LOCAL_CLI_MAX_FRAME_COMMAND_BYTES - LOCAL_CLI_TAG_BYTES;

/** Longest reply: `strlen(reply_buf)` of `char reply_buf[166]` (fw:
 *  companion_radio/MyMesh.h:235, MyMesh.cpp:1118-1120). */
export const LOCAL_CLI_MAX_REPLY_BYTES = 165;

/** The reply when the CLI does not know the command (fw:
 *  companion_radio/MyMesh.cpp:1114-1115). It is appended to the reply buffer,
 *  so a command sent with the optional `XX|` prefix gets `XX|Unknown command`. */
export const LOCAL_CLI_UNKNOWN_COMMAND = 'Unknown command';

/** Options for {@link runCli}. */
export interface LocalCliOptions {
  /** Wait for RESP_CODE_CLI_REPLY: a number from 0 to 2147483647 (the
   *  longest a timer can hold), else RangeError before anything is sent.
   *  Default `Models.LOCAL_CLI_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Abort the wait; the promise rejects with `signal.reason`. Aborted before
   *  the write, nothing is sent. Aborted after, the command still runs on the
   *  radio and its reply is dropped. */
  signal?: AbortSignal;
}

/** CMD_RUN_CLI_COMMAND: `[0x42][UTF-8 command]`. The firmware NUL-terminates
 *  the text in place (fw: companion_radio/MyMesh.cpp:1110-1111), so no NUL is
 *  sent. Throws RangeError for a command the firmware cannot run as sent: one
 *  containing NUL (it would be cut there), shorter than 2 bytes (answered
 *  ERR_CODE_UNSUPPORTED_CMD) or longer than 175 bytes (exceeds the frame).
 *  Sends `command` as given: {@link runCli} adds the reply tag. */
export function encodeRunCliCommand(command: string): Buffer {
  if (command.includes('\0')) throw new RangeError('CLI command must not contain NUL');
  const text = Buffer.from(command, 'utf8');
  if (text.length < LOCAL_CLI_MIN_COMMAND_BYTES) {
    throw new RangeError(`CLI command must be at least ${LOCAL_CLI_MIN_COMMAND_BYTES} bytes, got ${text.length}`);
  }
  if (text.length > LOCAL_CLI_MAX_FRAME_COMMAND_BYTES) {
    throw new RangeError(`CLI command must be at most ${LOCAL_CLI_MAX_FRAME_COMMAND_BYTES} UTF-8 bytes, got ${text.length}`);
  }
  const out = Buffer.alloc(1 + text.length);
  out[0] = CMD.RUN_CLI_COMMAND;
  text.copy(out, 1);
  return out;
}

/** RESP_CODE_CLI_REPLY: `[0x1d][reply bytes]`, no NUL, possibly empty. The
 *  firmware copies `reply_buf` byte for byte (fw: companion_radio/
 *  MyMesh.cpp:1118-1120), so text it echoes from storage (e.g. `get name` of a
 *  name written as raw bytes) need not be valid UTF-8: invalid sequences decode
 *  as U+FFFD. Defensively stops at a NUL. */
export function decodeCliReply(frame: Buffer): string {
  const body = frame.subarray(1);
  const nul = body.indexOf(0);
  return (nul === -1 ? body : body.subarray(0, nul)).toString('utf8');
}

// ---- Reply tagging ------------------------------------------------------
//
// RESP_CODE_CLI_REPLY carries no correlation id, so a reply that arrives after
// its command timed out (or was aborted) would otherwise settle the next CLI
// command. The firmware reflects an optional `XX|` prefix: after skipping
// leading spaces, a command with `strlen > 4 && command[2] == '|'` has its first
// 3 bytes copied to the front of the reply (fw: companion_radio/
// MyMesh.cpp:2071-2078, the same in companion-v1.18.0). runCli gives every
// command such a tag and takes only the reply carrying it, so a stale reply
// matches no waiter and is dropped. Every tag on the wire is one the session
// generated: a caller's own `XX|` prefix is replaced by a generated tag and
// put back in front of the reply, so it can never collide with a generated
// tag whose command timed out and whose reply is still on its way.
//
// A tag is never issued while its command awaits a reply, and is held back for
// LOCAL_CLI_TAG_QUARANTINE_MS after a command that got none (timeout, abort
// after the write, lost link). Each session starts at a random tag, so a new
// session on the same radio is unlikely to reuse the tag of a late reply to
// the previous session's command; the reply carries nothing else, so such a
// reply can still match by chance (1 in 3844).

/** Tag characters. A tag must not start with a space (the firmware skips
 *  leading spaces before looking for the prefix). */
const TAG_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const TAG_COUNT = TAG_ALPHABET.length * TAG_ALPHABET.length;
const PIPE = 0x7c;
const SPACE = 0x20;
const EMPTY = Buffer.alloc(0);

/** How long a tag whose command got no reply (timed out, aborted after the
 *  write, or lost with the link) stays out of use: its reply may still be on
 *  its way, and must not find a new command under the same tag. */
export const LOCAL_CLI_TAG_QUARANTINE_MS = 5 * 60_000;

/** Per-session reply-tag state. */
export interface CompanionCliRuntime {
  /** Index of the next tag to try. Starts at a random index, so a new
   *  session on the same radio is unlikely to start on a tag whose late reply
   *  (to the previous session's command) is still on its way. */
  nextTag: number;
  /** Tags (first two bytes, `b0 << 8 | b1`) not to issue: in flight
   *  (Infinity) or quarantined until a `performance.now()` time (monotonic, so a
   *  wall-clock change can't end the hold-back early). */
  busy: Map<number, number>;
  /** Tail of the session's `setTzOffset` calls: each writes and reads back
   *  before the next one writes, so one call's read-back never sees another's
   *  value. */
  tzWrites: Promise<void>;
}

export function createCompanionCliRuntime(): CompanionCliRuntime {
  return { nextTag: Math.floor(Math.random() * TAG_COUNT), busy: new Map(), tzWrites: Promise.resolve() };
}

const tagKey = (bytes: Uint8Array): number => (bytes[0] << 8) | bytes[1];

/** Claim the next tag (2 bytes) that is neither in flight nor quarantined. */
function claimTag(rt: CompanionCliRuntime): Buffer {
  const now = performance.now();
  for (const [key, until] of rt.busy) if (until <= now) rt.busy.delete(key);
  for (let tries = 0; tries < TAG_COUNT; tries++) {
    const n = rt.nextTag;
    rt.nextTag = (n + 1) % TAG_COUNT;
    const tag = Buffer.from(
      TAG_ALPHABET[Math.floor(n / TAG_ALPHABET.length)] + TAG_ALPHABET[n % TAG_ALPHABET.length],
      'latin1',
    );
    const key = tagKey(tag);
    if (rt.busy.has(key)) continue;
    rt.busy.set(key, Number.POSITIVE_INFINITY);
    return tag;
  }
  throw new Error(`runCli has all ${TAG_COUNT} reply tags awaiting a reply or held back after a timeout; try again later`);
}

/** Release a claimed tag: free at once when its command was answered (its
 *  reply, or RESP_ERR), else quarantined for {@link LOCAL_CLI_TAG_QUARANTINE_MS}. */
function releaseTag(rt: CompanionCliRuntime, key: number, answered: boolean): void {
  if (answered) rt.busy.delete(key);
  else rt.busy.set(key, performance.now() + LOCAL_CLI_TAG_QUARANTINE_MS);
}

/** The command runCli writes and the tag its reply must carry. */
interface TaggedCommand {
  /** Command text as written: leading spaces dropped, the generated tag in
   *  front or in place of the caller's prefix. */
  text: Buffer;
  /** The generated tag: the reply's first two bytes (its third is `|`). */
  tag: Buffer;
  /** The caller's own `XX|` prefix, put back in front of the reply text, or
   *  null when the command had none. */
  prefix: Buffer | null;
}

/** Tag `command` for runCli (see "Reply tagging" above). Leading spaces are
 *  dropped, as the firmware would before reading the prefix. A command that
 *  already carries an `XX|` prefix by the firmware's rule has a generated tag
 *  written over it; the reply is matched on that tag and returned with the
 *  caller's prefix in its place. Throws RangeError for
 *  a command with NUL, under 2 bytes once leading spaces are dropped (too
 *  short to tag: `XX|` plus one byte is not a prefix to the firmware), or over
 *  {@link LOCAL_CLI_MAX_COMMAND_BYTES} (175 when it has its own prefix). */
function tagCommand(rt: CompanionCliRuntime, command: string): TaggedCommand {
  if (command.includes('\0')) throw new RangeError('CLI command must not contain NUL');
  const raw = Buffer.from(command, 'utf8');
  let start = 0;
  while (raw[start] === SPACE) start++;
  const body = raw.subarray(start);
  if (body.length < LOCAL_CLI_MIN_COMMAND_BYTES) {
    throw new RangeError(
      `CLI command must be at least ${LOCAL_CLI_MIN_COMMAND_BYTES} bytes after leading spaces, got ${body.length}`,
    );
  }
  if (body.length > 4 && body[2] === PIPE) {
    // The caller's own prefix (fw: MyMesh.cpp:2073 rule).
    if (body.length > LOCAL_CLI_MAX_FRAME_COMMAND_BYTES) {
      throw new RangeError(
        `CLI command must be at most ${LOCAL_CLI_MAX_FRAME_COMMAND_BYTES} UTF-8 bytes, got ${body.length}`,
      );
    }
    const tag = claimTag(rt);
    return { text: Buffer.concat([tag, body.subarray(2)]), tag, prefix: Buffer.from(body.subarray(0, 3)) };
  }
  if (body.length > LOCAL_CLI_MAX_COMMAND_BYTES) {
    throw new RangeError(
      `CLI command must be at most ${LOCAL_CLI_MAX_COMMAND_BYTES} UTF-8 bytes ` +
        `(${LOCAL_CLI_MAX_FRAME_COMMAND_BYTES} less the ${LOCAL_CLI_TAG_BYTES}-byte reply tag), got ${body.length}`,
    );
  }
  const tag = claimTag(rt);
  return { text: Buffer.concat([tag, Buffer.from([PIPE]), body]), tag, prefix: null };
}

/** Run one line on the connected radio's own CLI and resolve its reply text,
 *  verbatim: `''` when the command wrote nothing, `'Unknown command'` when the
 *  CLI did not handle it. The session tags the command with a 2-character
 *  `XX|` prefix the firmware reflects, matches the reply on it and strips it,
 *  so a late reply to an earlier command is never taken for this one's. A
 *  command with its own `XX|` prefix is sent with the session's tag in place
 *  of that prefix and resolved with the caller's prefix restored (e.g.
 *  `'ab|Unknown command'`); the radio never sees the caller's prefix.
 *  `lost` (internal) is for a caller that learns the reply was lost:
 *  aborting it frees the command's reply slots, unlike `opts.signal`, and the
 *  call rejects with its reason. */
export async function runCli(
  ctx: FeatureContext,
  command: string,
  opts: LocalCliOptions = {},
  lost?: AbortSignal,
): Promise<string> {
  // Read once: what is validated here is what the wait uses.
  const { signal, timeoutMs = LOCAL_CLI_TIMEOUT_MS } = opts;
  checkTimeoutMs('timeoutMs', timeoutMs);
  // Gate on DEVICE_INFO from this connection only: the session model keeps the
  // previous connection's version, and the radio may have been upgraded since.
  // 0 = not read yet on this connection: send anyway and let the firmware answer.
  const verCode = ctx.rt.link.firmwareVerCode;
  if (verCode !== 0 && verCode < LOCAL_CLI_MIN_VER) {
    throw new Error(
      `runCli needs firmware ver code ${LOCAL_CLI_MIN_VER} (v1.18) or later; ` +
        `the radio reports ver code ${verCode}, which has no CMD_RUN_CLI_COMMAND`,
    );
  }
  if (signal?.aborted) throw signal.reason;
  const rt = ctx.rt.companionCli;
  const { text, tag, prefix } = tagCommand(rt, command);
  const key = tagKey(tag);
  let frame: Buffer;
  try {
    // `text` is `command`'s UTF-8 from a character boundary, with an ASCII tag.
    frame = encodeRunCliCommand(text.toString('utf8'));
  } catch (err) {
    releaseTag(rt, key, true); // nothing was sent
    throw err;
  }
  // The command was answered (its reply, or RESP_ERR): no late reply can
  // follow, so its tag is free at once. Otherwise it is quarantined, but only
  // once the write has finished: a timeout does not wait for the transport, and
  // a write still pending may reach the radio long after, so the hold-back
  // must run from then. On serial and TCP that is when the port or socket
  // hands the bytes to the OS (Transport.whenWritten), not when send() queues
  // them.
  // Its own tagged reply proves the command reached the radio, so that frees
  // the tag without waiting for the write to report. A RESP_ERR carries no
  // tag (it may be a late answer to an earlier command), so it waits for it.
  let answered = false;
  let replied = false;
  let done = false;
  let written = false;
  let released = false;
  const release = () => {
    if (released || !done || !(written || replied)) return;
    released = true;
    releaseTag(rt, key, answered);
  };
  const matchesTag = (f: Buffer) => f.length >= 4 && f[1] === tag[0] && f[2] === tag[1] && f[3] === PIPE;

  return new Promise<string>((resolve, reject) => {
    // Listen before the write: a transport may abort the signal from send().
    const onAbort = () => reject(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    // The waiter stays armed after an abort, so the reply is consumed here.
    ctx
      .requestOrError(frame, RESP.CLI_REPLY, {
        timeoutMs,
        match: matchesTag,
        release: lost,
        onWriteSettled: () => {
          written = true;
          release();
        },
      })
      .then(
        (f) => {
          answered = true;
          replied = true;
          return decodeCliReply(Buffer.concat([f.subarray(0, 1), prefix ?? EMPTY, f.subarray(1 + LOCAL_CLI_TAG_BYTES)]));
        },
        (err: unknown) => {
          if (!(err instanceof ProtocolError)) throw err;
          answered = true;
          throw new ProtocolError(
            err.errorCode,
            err.errorCode === ERR_CODE.UNSUPPORTED_CMD
              ? `CLI command unsupported by this firmware: ${describeErrCode(err.errorCode)}`
              : `CLI command rejected by radio: ${describeErrCode(err.errorCode)}`,
          );
        },
      )
      .then(resolve, reject)
      .finally(() => {
        done = true;
        release();
        signal?.removeEventListener('abort', onAbort);
      });
  });
}

// ---- Typed helpers -------------------------------------------------------
//
// Typed wrappers over runCli for the companion CLI keys firmware 1.19 added or
// changed (upstream companion-v1.19.0 examples/companion_radio/MyMesh.cpp
// handleCommand, :2070-2270, and src/helpers/CommonGpsPrefs.cpp): tz.offset
// (float since 1.19, int8 in 1.18), ble.name, adc.multiplier, buzzer
// (PIN_BUZZER boards only) and the `gps …` family. An error reply ("Error, …",
// "Error: …", "Unknown command") or one a helper can't parse rejects
// CompanionCliError; on 1.18 the 1.19-only keys answer "Unknown command"
// (`unknownCommand: true`), and a 1.19 board without an adjustable ADC answers
// adc.multiplier with "Error: unsupported" (`unsupported: true`).

/** Longest ble.name the firmware keeps (`char ble_name[32]`, NUL included;
 *  src/helpers/CompanionNodePrefs.h:34). */
export const MAX_COMPANION_BLE_NAME_BYTES = 31;

/** True when a CLI reply reports a failure: "Unknown command" or one of the
 *  firmware's "Error, …" / "Error: …" replies. */
function isCliErrorReply(reply: string): boolean {
  return reply === LOCAL_CLI_UNKNOWN_COMMAND || reply.startsWith('Error');
}

/** runCli, rejecting CompanionCliError on an error reply. */
async function runChecked(ctx: FeatureContext, command: string): Promise<string> {
  const reply = await runCli(ctx, command);
  if (isCliErrorReply(reply)) throw new CompanionCliError(command, reply);
  return reply;
}

/** The value of a `> value` reply. */
function replyValue(command: string, reply: string): string {
  if (!reply.startsWith('> ')) throw new CompanionCliError(command, reply, 'unexpected reply');
  return reply.slice(2);
}

function numberOf(command: string, reply: string, text: string): number {
  const n = Number(text);
  if (text.trim() === '' || !Number.isFinite(n)) throw new CompanionCliError(command, reply, 'unexpected reply');
  return n;
}

async function getNumber(ctx: FeatureContext, command: string): Promise<number> {
  const reply = await runChecked(ctx, command);
  return numberOf(command, reply, replyValue(command, reply));
}

/** Seconds in a firmware duration as CommonGpsPrefs formatDuration prints it:
 *  "45s", "12m", "3h" (one unit, rounded down). Undefined for anything else. */
export function parseCliDuration(text: string): number | undefined {
  const m = /^(\d+)([smh])$/.exec(text);
  if (!m) return undefined;
  return Number(m[1]) * (m[2] === 'h' ? 3600 : m[2] === 'm' ? 60 : 1);
}

// ---- 1.18 / 1.19 ----

/** Which companion CLI a radio runs: `DeviceCapabilities.companionCli`. */
export type CompanionCliLevel = '1.18' | '1.19';

/** The command {@link probeCompanionCli} sends: a read of a key 1.19 added
 *  (fw-1.19: companion_radio/MyMesh.cpp:2160-2167) that 1.18 does not know
 *  (`Unknown command`). It changes nothing on the radio. */
export const COMPANION_CLI_PROBE_COMMAND = 'get ble.name';

/** Set (or, with `undefined`, clear) `DeviceCapabilities.companionCli` and
 *  emit `deviceCapabilities` when it changed. */
export function setCompanionCliCapability(ctx: FeatureContext, level: CompanionCliLevel | undefined): void {
  const current = ctx.state.getDeviceCapabilities();
  if (current.companionCli === level) return;
  const next = { ...current };
  if (level === undefined) delete next.companionCli;
  else next.companionCli = level;
  ctx.state.setDeviceCapabilities(next);
  ctx.events.emit('deviceCapabilities', next);
}

/** Tell companion CLI 1.18 from 1.19 (both report FIRMWARE_VER_CODE 14) by
 *  running {@link COMPANION_CLI_PROBE_COMMAND}: `Unknown command` is 1.18, a
 *  `> name` reply 1.19 (or later). Sets `DeviceCapabilities.companionCli` and
 *  resolves the level, or undefined when the radio has not reported ver code
 *  14+ on this connection, the probe got no reply or RESP_ERR, or the reply
 *  was neither. Never rejects. One probe per connection: a call while one is
 *  in flight or answered shares it; a failed one is forgotten, so the next
 *  call asks again. A probe whose link dropped before it settled sets
 *  nothing and resolves undefined. While it waits, `rt.link.companionCliProbeWait`
 *  lets the session give it up once a later command's answer shows its reply
 *  was lost, so it does not hold the oldest RESP_ERR slot. */
export function probeCompanionCli(ctx: FeatureContext): Promise<CompanionCliLevel | undefined> {
  const link = ctx.rt.link;
  if (link.companionCliProbe) return link.companionCliProbe;
  if (link.firmwareVerCode < LOCAL_CLI_MIN_VER) return Promise.resolve(undefined);
  const lost = new AbortController();
  // The stamp the probe's request is about to get (runCli stamps it
  // synchronously, before its first await).
  const wait = { seq: ctx.rt.replyOrder.next, abort: (reason: Error) => lost.abort(reason) };
  link.companionCliProbeWait = wait;
  const probe: Promise<CompanionCliLevel | undefined> = runCli(ctx, COMPANION_CLI_PROBE_COMMAND, {}, lost.signal)
    .then(
      (reply): CompanionCliLevel | undefined => {
        if (reply === LOCAL_CLI_UNKNOWN_COMMAND) return '1.18';
        if (reply.startsWith('> ')) return '1.19';
        ctx.log.debug(`companion CLI probe: unexpected reply ${JSON.stringify(reply)}`);
        return undefined;
      },
      (err: unknown) => {
        ctx.log.debug(`companion CLI probe: ${(err as Error).message}`);
        return undefined;
      },
    )
    .then((level) => {
      if (link.companionCliProbeWait === wait) link.companionCliProbeWait = null;
      // The teardown clears the slot: this probe's link is gone.
      if (link.companionCliProbe !== probe) return undefined;
      if (level === undefined) link.companionCliProbe = null;
      else setCompanionCliCapability(ctx, level);
      return level;
    });
  link.companionCliProbe = probe;
  return probe;
}

// ---- tz.offset ----

/** `get tz.offset`: hours east of UTC at the precision the radio prints.
 *  1.19 keeps a float and prints odd quarter hours with two decimals, any
 *  other value with one (5.125 reads back as 5.1); 1.18 keeps whole hours. */
export async function getTzOffset(ctx: FeatureContext): Promise<number> {
  return getNumber(ctx, 'get tz.offset');
}

/** How firmware 1.19 prints a stored tz.offset (`get tz.offset`,
 *  companion_radio/MyMesh.cpp:2258-2262): the float32 value with `%.2f` when it
 *  is an odd number of quarter hours, else `%.1f`. */
export function formatTzOffset119(hours: number): string {
  const f = Math.fround(hours); // `float tz = atof(...)`
  const q = f * 4; // exact in float32
  const oddQuarter = q === Math.trunc(q) && (Math.trunc(q) & 1) !== 0;
  // An exact tie would need x.x5 (one decimal) or x.xx5 (two), and every such
  // float32 is an odd quarter or not a quarter at all, so toFixed's tie rule
  // never differs from printf's here.
  return f.toFixed(oddQuarter ? 2 : 1);
}

/** `set tz.offset <hours>`, -12..14. 1.18 stores an int8: it truncates a
 *  fraction yet answers OK. So a fractional offset is checked against
 *  `DeviceCapabilities.companionCli` first, probing for it when unknown
 *  ({@link probeCompanionCli}): on `'1.18'` it rejects CompanionCliError
 *  saying the firmware keeps whole hours, and nothing is written. Otherwise
 *  it is written and read back. A reply printed without a decimal point
 *  (1.18's `%d`, when the probe could not tell) rejects the same way, but
 *  the radio then holds the truncated value. 1.19 stores a float32 and prints
 *  it to one decimal (two for odd quarter hours), so the read-back must equal
 *  that print of `hours` (5.14999999 reads back as `5.2`); any other value
 *  rejects as changed by another write. The session's own calls run one at a
 *  time, so only a write from elsewhere (`runCli`, another app) can do that. */
export function setTzOffset(ctx: FeatureContext, hours: number): Promise<void> {
  if (!Number.isFinite(hours) || hours < -12 || hours > 14) {
    return Promise.reject(new RangeError(`tz offset ${hours} is out of range, must be from -12 to +14`));
  }
  const rt = ctx.rt.companionCli;
  const generation = ctx.rt.link.generation;
  const run = rt.tzWrites.then(() => writeTzOffset(ctx, hours, generation));
  rt.tzWrites = run.then(
    () => {},
    () => {},
  );
  return run;
}

/** Why a fractional tz.offset fails on 1.18. */
const TZ_WHOLE_HOURS = 'this firmware keeps whole hours only (a fractional tz.offset needs 1.19+)';

/** `generation`: the link's when the call was made. A call still queued or
 *  probing when that link drops rejects rather than going on to write on the
 *  next connection, which may be to another radio. */
async function writeTzOffset(ctx: FeatureContext, hours: number, generation: number): Promise<void> {
  const setCommand = `set tz.offset ${hours}`;
  const sameLink = (what: string) => {
    if (ctx.rt.link.generation !== generation) throw new Error(`link dropped ${what}`);
  };
  sameLink('before tz.offset was written');
  if (!Number.isInteger(hours)) {
    // A probe already in flight (the handshake's) may fail; then ask once
    // more before falling back to the write and read-back.
    const shared = ctx.rt.link.companionCliProbe !== null;
    let level = await probeCompanionCli(ctx);
    sameLink('before tz.offset was written');
    if (level === undefined && shared) {
      level = await probeCompanionCli(ctx);
      sameLink('before tz.offset was written');
    }
    if (level === '1.18') throw new CompanionCliError(setCommand, '', `${TZ_WHOLE_HOURS}; not sent`);
  }
  await runChecked(ctx, setCommand);
  if (Number.isInteger(hours)) return;
  sameLink('before tz.offset was read back');
  const command = 'get tz.offset';
  const reply = await runChecked(ctx, command);
  const printed = replyValue(command, reply);
  const stored = numberOf(command, reply, printed);
  if (!printed.includes('.')) {
    throw new CompanionCliError(setCommand, reply, `radio stored ${stored}: ${TZ_WHOLE_HOURS}`);
  }
  const expected = formatTzOffset119(hours);
  if (printed !== expected) {
    throw new CompanionCliError(
      setCommand,
      reply,
      `radio reads back ${printed}, expected ${expected}: another write may have changed tz.offset`,
    );
  }
}

// ---- ble.name ----

/** `get ble.name`: the configured BLE name, or `MeshCore-<node name>` when
 *  none is set. */
export async function getBleName(ctx: FeatureContext): Promise<string> {
  const command = 'get ble.name';
  return replyValue(command, await runChecked(ctx, command));
}

/** Result of {@link setBleName}. */
export interface SetBleNameResult {
  /** The BLE name the radio now has configured, from its reply. It applies
   *  after a reboot. An RP2040 board clips its scan-response name to 29 bytes
   *  (helpers/rp2040/SerialBLEInterface.cpp:58-62), so a 30- or 31-byte name
   *  may be advertised shorter there. */
  name: string;
  /** Always true: the firmware applies a new BLE name only on reboot. */
  rebootRequired: true;
}

/** `set ble.name <name>`, or bare `set ble.name` (`name` null or '') to go
 *  back to `MeshCore-<node name>`. Throws RangeError before sending for a
 *  name the firmware refuses (`[ ] \ : , ? *`, "Error, bad chars"), one over
 *  {@link MAX_COMPANION_BLE_NAME_BYTES} (the firmware would cut it), or one
 *  with a control character (the firmware would store it, but it has no place
 *  in a BLE name and a newline would split the reply). */
export async function setBleName(ctx: FeatureContext, name: string | null): Promise<SetBleNameResult> {
  const reset = name === null || name === '';
  if (!reset) {
    if (/[[\]\\:,?*]/.test(name)) {
      throw new RangeError(`BLE name ${JSON.stringify(name)} has a character from [ ] \\ : , ? *`);
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects
    if (/[\u0000-\u001f\u007f]/.test(name)) {
      throw new RangeError(`BLE name ${JSON.stringify(name)} has a control character`);
    }
    const bytes = Buffer.byteLength(name, 'utf8');
    if (bytes > MAX_COMPANION_BLE_NAME_BYTES) {
      throw new RangeError(`BLE name is ${bytes} UTF-8 bytes, max ${MAX_COMPANION_BLE_NAME_BYTES}`);
    }
  }
  const command = reset ? 'set ble.name' : `set ble.name ${name}`;
  const reply = await runChecked(ctx, command);
  // "> BLE name is now <name> (reboot to apply)" or "> BLE name reset to
  // MeshCore-<node name> (reboot to apply)". `s`: the node name in a reset
  // reply is whatever the radio holds, newlines included.
  const m = /^> BLE name (?:is now|reset to) (.*) \(reboot to apply\)$/s.exec(reply);
  if (!m) throw new CompanionCliError(command, reply, 'unexpected reply');
  return { name: m[1], rebootRequired: true };
}

// ---- adc.multiplier ----

/** `get adc.multiplier`: the battery ADC multiplier in use. A board without
 *  an adjustable ADC answers "Error: unsupported" (CompanionCliError with
 *  `unsupported: true`). */
export async function getAdcMultiplier(ctx: FeatureContext): Promise<number> {
  return getNumber(ctx, 'get adc.multiplier');
}

/** `set adc.multiplier <value>`, 0..10; 0 returns to the board default. A
 *  board without an adjustable ADC answers "Error: unsupported"
 *  (CompanionCliError with `unsupported: true`). */
export async function setAdcMultiplier(ctx: FeatureContext, value: number): Promise<void> {
  if (!Number.isFinite(value) || value < 0 || value > 10) {
    throw new RangeError(`ADC multiplier ${value} is out of range, must be from 0 to 10`);
  }
  // "OK - using default board multiplier" / "OK - multiplier set to %.3f"
  await runChecked(ctx, `set adc.multiplier ${value}`);
}

// ---- buzzer ----

/** `get buzzer`: true when the buzzer is on. Only boards built with
 *  PIN_BUZZER know the key; others answer "Unknown command". */
export async function getBuzzer(ctx: FeatureContext): Promise<boolean> {
  const command = 'get buzzer';
  const reply = await runChecked(ctx, command);
  const v = replyValue(command, reply);
  if (v !== 'on' && v !== 'off') throw new CompanionCliError(command, reply, 'unexpected reply');
  return v === 'on';
}

/** `set buzzer on|off`. */
export async function setBuzzer(ctx: FeatureContext, on: boolean): Promise<void> {
  await runChecked(ctx, `set buzzer ${on ? 'on' : 'off'}`);
}

// ---- gps ----

/** The radio's GPS state, from `gps`. */
export interface CompanionGpsStatus {
  /** The requested state (`gps on` / `gps off`). */
  enabled: boolean;
  /** Receiver activity while enabled: "active", "inactive", "waiting"
   *  (periodic mode, between acquisitions) or "off(hw)" (hardware switch off). */
  activity?: string;
  /** Satellites of the last valid fix, while enabled and one exists. */
  satellites?: number;
  /** Age of the last valid fix in seconds, rounded down to the unit the
   *  firmware printed (s, m or h). */
  lastFixAgeSec?: number;
  /** Acquisition period in seconds; 0 = continuous. */
  periodSec: number;
}

/** Parse a `gps` reply: `> on, <activity>, <n> sats <age> ago | no fix,
 *  <mode>` or `> off, <mode>`, mode `continuous` or `periodic (<n>s)`.
 *  Undefined when it doesn't match. */
export function parseGpsStatus(reply: string): CompanionGpsStatus | undefined {
  const mode = /(?:^|, )(continuous|periodic \((\d+)s\))$/.exec(reply);
  if (!mode) return undefined;
  const periodSec = mode[2] ? Number(mode[2]) : 0;
  const head = reply.slice(0, mode.index);
  if (head === '> off') return { enabled: false, periodSec };
  const on = /^> on, ([^,]+), (?:no fix|(\d+) sats (\d+[smh]) ago)$/.exec(head);
  if (!on) return undefined;
  const status: CompanionGpsStatus = { enabled: true, activity: on[1], periodSec };
  if (on[2] !== undefined) {
    status.satellites = Number(on[2]);
    status.lastFixAgeSec = parseCliDuration(on[3]);
  }
  return status;
}

/** `gps`: requested state, activity, last fix and mode. A build without a
 *  location provider answers "Error, gps provider not found". */
export async function getGpsStatus(ctx: FeatureContext): Promise<CompanionGpsStatus> {
  const reply = await runChecked(ctx, 'gps');
  const status = parseGpsStatus(reply);
  if (!status) throw new CompanionCliError('gps', reply, 'unexpected reply');
  return status;
}

/** Options for the GPS setters that update GpsConfig. */
export interface GpsSetOptions {
  /** Whether the connection the call was made on is still up. Checked before
   *  the command is written (a call queued behind another GPS operation that
   *  outlived its connection rejects without writing) and before GpsConfig is
   *  updated (a reply that lands as the link drops still resolves the call
   *  but leaves session state to the next connection). */
  live?: () => boolean;
}

/** Run a GPS CLI command in the session's GPS queue (see queueGpsOp), then
 *  fold `vars` into GpsConfig, emitting `gpsConfig` when it changed. */
function runGpsSetter(
  ctx: FeatureContext,
  command: string,
  vars: Record<string, string>,
  opts: GpsSetOptions,
): Promise<void> {
  return queueGpsOp(ctx, async () => {
    if (opts.live && !opts.live()) throw new Error('the connection closed before the command was sent');
    await runChecked(ctx, command);
    if (opts.live && !opts.live()) return;
    foldGpsVars(ctx, vars, true);
  });
}

/** `gps on` / `gps off`. On `OK`, updates GpsConfig.enabled and emits
 *  `gpsConfig` when it changed: the CLI toggle and the `gps` custom var are
 *  the same saved pref (fw: CommonGpsPrefs::setGpsEnabled, CompanionNodePrefs
 *  `gps_enabled`). Runs after any GPS operation already in flight, so
 *  GpsConfig follows the order the radio applied them. */
export function setGpsEnabled(ctx: FeatureContext, on: boolean, opts: GpsSetOptions = {}): Promise<void> {
  return runGpsSetter(ctx, on ? 'gps on' : 'gps off', { gps: on ? '1' : '0' }, opts);
}

/** `gps period`: acquisition period in seconds; 0 = continuous. */
export async function getGpsPeriod(ctx: FeatureContext): Promise<number> {
  const command = 'gps period';
  const reply = await runChecked(ctx, command);
  if (reply === '> 0 (continuous)') return 0;
  return numberOf(command, reply, replyValue(command, reply));
}

function checkSeconds(what: string, seconds: number, max: number): void {
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > max) {
    throw new RangeError(`${what} ${seconds} must be a whole number of seconds from 0 to ${max}`);
  }
}

/** `gps period <seconds>`; 0 = continuous. The firmware also turns GPS on
 *  (upstream companion-v1.19.0 src/helpers/CommonGpsPrefs.cpp, `gps period`),
 *  so on `OK` GpsConfig.enabled becomes true, with `gpsConfig` emitted when it
 *  changed. The period is a separate pref from `gps_interval`, so
 *  GpsConfig.intervalSec is left alone. Queued like {@link setGpsEnabled}. */
export function setGpsPeriod(ctx: FeatureContext, seconds: number, opts: GpsSetOptions = {}): Promise<void> {
  try {
    checkSeconds('GPS period', seconds, 0xffffffff);
  } catch (err) {
    return Promise.reject(err);
  }
  return runGpsSetter(ctx, `gps period ${seconds}`, { gps: '1' }, opts);
}

/** `gps firstfix`: how long a start waits for its first fix, in seconds;
 *  0 = no limit. */
export async function getGpsFirstFixTimeout(ctx: FeatureContext): Promise<number> {
  const command = 'gps firstfix';
  const reply = await runChecked(ctx, command);
  if (reply === '> 0 (no limit)') return 0;
  return numberOf(command, reply, replyValue(command, reply));
}

/** `gps firstfix <seconds>`, at most a day; 0 = no limit. */
export async function setGpsFirstFixTimeout(ctx: FeatureContext, seconds: number): Promise<void> {
  checkSeconds('GPS first-fix timeout', seconds, 86_400);
  await runChecked(ctx, `gps firstfix ${seconds}`);
}

/** The radio's current or last GPS fix, from `gps fix`. */
export interface CompanionGpsFix {
  /** True while the receiver has a current fix; false for the last fix
   *  (`ageSec` set) or when there has been none. */
  current: boolean;
  /** Position of the current or last fix; absent with no fix yet. */
  latitude?: number;
  longitude?: number;
  satellites?: number;
  /** Age of the last fix in seconds (rounded down to the printed unit). */
  ageSec?: number;
  /** How long the running receiver has been acquiring, in seconds. */
  acquiringSec?: number;
}

/** Parse a `gps fix` reply: `> Fix (<n> sat): <lat>, <lon>`, `> Fix <age> ago
 *  (<n> sat)[, acq <t>]: <lat>, <lon>` or `> No fix[, acq <t>]`. Undefined
 *  when it doesn't match. */
export function parseGpsFix(reply: string): CompanionGpsFix | undefined {
  const none = /^> No fix(?:, acq (\d+[smh]))?$/.exec(reply);
  if (none) return { current: false, ...(none[1] ? { acquiringSec: parseCliDuration(none[1]) } : {}) };
  const fix = /^> Fix (?:(\d+[smh]) ago )?\((\d+) sat\)(?:, acq (\d+[smh]))?: (-?[\d.]+), (-?[\d.]+)$/.exec(reply);
  if (!fix) return undefined;
  const out: CompanionGpsFix = {
    current: fix[1] === undefined,
    latitude: Number(fix[4]),
    longitude: Number(fix[5]),
    satellites: Number(fix[2]),
  };
  if (fix[1] !== undefined) out.ageSec = parseCliDuration(fix[1]);
  if (fix[3] !== undefined) out.acquiringSec = parseCliDuration(fix[3]);
  return out;
}

/** `gps fix`: the current or last GPS fix. */
export async function getGpsFix(ctx: FeatureContext): Promise<CompanionGpsFix> {
  const reply = await runChecked(ctx, 'gps fix');
  const fix = parseGpsFix(reply);
  if (!fix) throw new CompanionCliError('gps fix', reply, 'unexpected reply');
  return fix;
}

/** `gps once [-s]`: start an acquisition now (with `syncClock`, also set the
 *  clock from it). Resolves the firmware's state text: "turning on and
 *  acquiring", "waking gps" or "gps already on". */
export async function gpsOnce(ctx: FeatureContext, opts: { syncClock?: boolean } = {}): Promise<string> {
  const reply = await runChecked(ctx, opts.syncClock ? 'gps once -s' : 'gps once');
  return reply.replace(/^OK - /, '');
}

/** `gps sync`: ask the radio to set its clock from the next GPS time. `OK`
 *  means the sync was requested (LocationProvider::syncTime sets a flag); with
 *  GPS off or no fix the clock is not changed. */
export async function gpsSync(ctx: FeatureContext): Promise<void> {
  await runChecked(ctx, 'gps sync');
}

/** Time-to-first-fix statistics, from `gps fix_stats`. */
export interface CompanionGpsFixStats {
  /** Last and longest time to first fix, in seconds (rounded to the printed
   *  unit); absent until a start got a fix. */
  lastTtffSec?: number;
  maxTtffSec?: number;
  /** Consecutive starts that got a fix / that did not. */
  consecutiveFixes: number;
  consecutiveMisses: number;
}

/** Parse `> ttf:<last>/<max> ok:<n> miss:<n>` (durations or `-`). Undefined
 *  when it doesn't match. */
export function parseGpsFixStats(reply: string): CompanionGpsFixStats | undefined {
  const m = /^> ttf:(-|\d+[smh])\/(-|\d+[smh]) ok:(\d+) miss:(\d+)$/.exec(reply);
  if (!m) return undefined;
  const out: CompanionGpsFixStats = { consecutiveFixes: Number(m[3]), consecutiveMisses: Number(m[4]) };
  if (m[1] !== '-') out.lastTtffSec = parseCliDuration(m[1]);
  if (m[2] !== '-') out.maxTtffSec = parseCliDuration(m[2]);
  return out;
}

/** `gps fix_stats`: time-to-first-fix statistics. */
export async function getGpsFixStats(ctx: FeatureContext): Promise<CompanionGpsFixStats> {
  const reply = await runChecked(ctx, 'gps fix_stats');
  const stats = parseGpsFixStats(reply);
  if (!stats) throw new CompanionCliError('gps fix_stats', reply, 'unexpected reply');
  return stats;
}

/** `gps diag`: the receiver's diagnostics line, unparsed (driver-specific). */
export async function getGpsDiag(ctx: FeatureContext): Promise<string> {
  const command = 'gps diag';
  return replyValue(command, await runChecked(ctx, command));
}
