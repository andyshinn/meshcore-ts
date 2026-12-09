import { Buffer } from 'node:buffer';
import { ProtocolError } from '../model/errors';
import { LOCAL_CLI_TIMEOUT_MS } from '../model/timeouts';
import { CMD, ERR_CODE, RESP } from '../protocol/codes';
import type { FeatureContext } from './feature';
import { describeErrCode } from './repeaterAdmin';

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
  /** Wait for RESP_CODE_CLI_REPLY. Default `Models.LOCAL_CLI_TIMEOUT_MS`. */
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
   *  (Infinity) or quarantined until a wall-clock time. */
  busy: Map<number, number>;
}

export function createCompanionCliRuntime(): CompanionCliRuntime {
  return { nextTag: Math.floor(Math.random() * TAG_COUNT), busy: new Map() };
}

const tagKey = (bytes: Uint8Array): number => (bytes[0] << 8) | bytes[1];

/** Claim the next tag (2 bytes) that is neither in flight nor quarantined. */
function claimTag(rt: CompanionCliRuntime): Buffer {
  const now = Date.now();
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
  else rt.busy.set(key, Date.now() + LOCAL_CLI_TAG_QUARANTINE_MS);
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
 *  `'ab|Unknown command'`); the radio never sees the caller's prefix. */
export async function runCli(ctx: FeatureContext, command: string, opts: LocalCliOptions = {}): Promise<string> {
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
  const { signal } = opts;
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
  // follow, so its tag is free at once. Otherwise it is quarantined.
  let answered = false;
  const matchesTag = (f: Buffer) => f.length >= 4 && f[1] === tag[0] && f[2] === tag[1] && f[3] === PIPE;

  return new Promise<string>((resolve, reject) => {
    // Listen before the write: a transport may abort the signal from send().
    const onAbort = () => reject(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    // The waiter stays armed after an abort, so the reply is consumed here.
    ctx
      .requestOrError(frame, RESP.CLI_REPLY, {
        timeoutMs: opts.timeoutMs ?? LOCAL_CLI_TIMEOUT_MS,
        match: matchesTag,
      })
      .then(
        (f) => {
          answered = true;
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
        releaseTag(rt, key, answered);
        signal?.removeEventListener('abort', onAbort);
      });
  });
}
