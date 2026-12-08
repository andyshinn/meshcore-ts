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

/** Longest command that fits one companion frame: MAX_FRAME_SIZE 176 (fw:
 *  helpers/BaseSerialInterface.h:5) less the code byte. */
export const LOCAL_CLI_MAX_COMMAND_BYTES = 175;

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
 *  ERR_CODE_UNSUPPORTED_CMD) or longer than 175 bytes (exceeds the frame). */
export function encodeRunCliCommand(command: string): Buffer {
  if (command.includes('\0')) throw new RangeError('CLI command must not contain NUL');
  const text = Buffer.from(command, 'utf8');
  if (text.length < LOCAL_CLI_MIN_COMMAND_BYTES) {
    throw new RangeError(`CLI command must be at least ${LOCAL_CLI_MIN_COMMAND_BYTES} bytes, got ${text.length}`);
  }
  if (text.length > LOCAL_CLI_MAX_COMMAND_BYTES) {
    throw new RangeError(`CLI command must be at most ${LOCAL_CLI_MAX_COMMAND_BYTES} UTF-8 bytes, got ${text.length}`);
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

/** Run one line on the connected radio's own CLI and resolve its reply text,
 *  verbatim: `''` when the command wrote nothing, `'Unknown command'` (after any
 *  reflected `XX|` prefix) when the CLI did not handle it. */
export async function runCli(ctx: FeatureContext, command: string, opts: LocalCliOptions = {}): Promise<string> {
  const verCode = ctx.state.getDeviceInfo().firmwareVerCode;
  // 0 = DEVICE_INFO not read yet: send anyway and let the firmware answer.
  if (verCode !== 0 && verCode < LOCAL_CLI_MIN_VER) {
    throw new Error(
      `runCli needs firmware ver code ${LOCAL_CLI_MIN_VER} (v1.18) or later; ` +
        `the radio reports ver code ${verCode}, which has no CMD_RUN_CLI_COMMAND`,
    );
  }
  const frame = encodeRunCliCommand(command);
  const { signal } = opts;
  if (signal?.aborted) throw signal.reason;

  const request = ctx
    .requestOrError(frame, RESP.CLI_REPLY, { timeoutMs: opts.timeoutMs ?? LOCAL_CLI_TIMEOUT_MS })
    .then(decodeCliReply, (err: unknown) => {
      if (!(err instanceof ProtocolError)) throw err;
      throw new ProtocolError(
        err.errorCode,
        err.errorCode === ERR_CODE.UNSUPPORTED_CMD
          ? `CLI command unsupported by this firmware: ${describeErrCode(err.errorCode)}`
          : `CLI command rejected by radio: ${describeErrCode(err.errorCode)}`,
      );
    });
  if (!signal) return request;

  // The typed-reply waiter stays armed after an abort, so the reply is still
  // consumed here rather than credited to a later command.
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    request.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
