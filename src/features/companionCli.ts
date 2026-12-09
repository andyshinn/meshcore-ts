import { Buffer } from 'node:buffer';
import { randomInt } from 'node:crypto';
import { CompanionCliError, ProtocolError } from '../model/errors';
import { CMD, ERR_CODE, RESP } from '../protocol/codes';
import { textHasDisallowedChar } from './directMessages';
import type { FeatureContext } from './feature';

// The companion radio's own CLI, run over the companion protocol:
// CMD_RUN_CLI_COMMAND [0x42][command UTF-8] → RESP_CODE_CLI_REPLY [0x1d][reply
// UTF-8] (examples/companion_radio/MyMesh.cpp, "V14+": firmware 1.18 and
// later). The firmware runs MyMesh::handleCommand synchronously and always
// answers; a command it does not know gets "Unknown command". Firmware 1.17
// and older answer RESP_ERR (ERR_CODE_UNSUPPORTED_CMD).
//
// The typed helpers below cover the keys 1.19 added or changed
// (docs/companion_cli.md at companion-v1.19.0): tz.offset (float since 1.19,
// int8 in 1.18), ble.name, adc.multiplier, buzzer (PIN_BUZZER boards only) and
// the `gps …` family (CommonGpsPrefs). On 1.18 the 1.19-only keys answer
// "Unknown command", which surfaces as CompanionCliError with
// `unknownCommand: true`.

/** Longest command, in UTF-8 bytes and not counting an optional `XX|`
 *  prefix: firmware MAX_FRAME_SIZE (176) less the opcode byte and the 3-byte
 *  correlation prefix the session adds. */
export const MAX_COMPANION_CLI_COMMAND_BYTES = 172;

/** Longest ble.name the firmware keeps (`char ble_name[32]`, NUL included). */
export const MAX_COMPANION_BLE_NAME_BYTES = 31;

/** Commands that reboot or power off the radio before it can answer. */
const NO_REPLY_COMMANDS = new Set(['reboot', 'poweroff', 'shutdown']);

/** How long a tag whose reply never came stays out of use: a late reply
 *  still in flight must not find a new command under the same tag. */
export const COMPANION_CLI_TAG_QUARANTINE_MS = 5 * 60_000;

/** Per-session companion CLI state: the correlation tags. */
export interface CompanionCliRuntime {
  /** Index of the next tag to try. Starts at a random index, so a new session
   *  on the same link is unlikely to reuse a tag a late reply still carries. */
  nextTag: number;
  /** Tags not to issue: in flight (Infinity) or quarantined until a time. */
  busy: Map<string, number>;
}

/** Tag characters: printable ASCII except `|` (the separator) and space
 *  (the firmware skips leading spaces before it looks for a prefix). */
const TAG_CHARS = Array.from({ length: 0x7e - 0x21 + 1 }, (_, i) => String.fromCharCode(0x21 + i))
  .filter((c) => c !== '|')
  .join('');
/** 93 × 93 = 8649 tags. */
const TAG_COUNT = TAG_CHARS.length * TAG_CHARS.length;

export function createCompanionCliRuntime(): CompanionCliRuntime {
  return { nextTag: randomInt(TAG_COUNT), busy: new Map() };
}

function tagAt(n: number): string {
  return TAG_CHARS[Math.floor(n / TAG_CHARS.length)] + TAG_CHARS[n % TAG_CHARS.length];
}

/** Claim the next tag that is neither in flight nor quarantined. */
function claimTag(ctx: FeatureContext): string {
  const rt = ctx.rt.companionCli;
  const now = Date.now();
  for (const [tag, until] of rt.busy) if (until <= now) rt.busy.delete(tag);
  for (let i = 0; i < TAG_COUNT; i++) {
    const n = (rt.nextTag + i) % TAG_COUNT;
    const tag = tagAt(n);
    if (rt.busy.has(tag)) continue;
    rt.busy.set(tag, Number.POSITIVE_INFINITY);
    rt.nextTag = (n + 1) % TAG_COUNT;
    return tag;
  }
  throw new Error('every companion CLI tag is in flight or waiting out a late reply; try again later');
}

/** Release a tag: free at once when its reply came (or the radio answered
 *  RESP_ERR), else quarantined, since its reply may still turn up. */
function releaseTag(ctx: FeatureContext, tag: string, answered: boolean): void {
  const busy = ctx.rt.companionCli.busy;
  if (answered) busy.delete(tag);
  else busy.set(tag, Date.now() + COMPANION_CLI_TAG_QUARANTINE_MS);
}

/** Split a command the way MyMesh::handleCommand reads it: leading spaces
 *  skipped, then an optional 3-byte `XX|` prefix when more than 4 bytes
 *  remain. The firmware strips one prefix and reflects it onto the reply. */
export function splitCliPrefix(command: string): { prefix: string; body: string } {
  const trimmed = command.replace(/^ +/, '');
  const b = Buffer.from(trimmed, 'utf8');
  if (b.length > 4 && b[2] === 0x7c) {
    return { prefix: b.subarray(0, 3).toString('utf8'), body: b.subarray(3).toString('utf8') };
  }
  return { prefix: '', body: trimmed };
}

/** CMD_RUN_CLI_COMMAND frame for `command`. */
export function encodeRunCliCommand(command: string): Buffer {
  return Buffer.concat([Buffer.from([CMD.RUN_CLI_COMMAND]), Buffer.from(command, 'utf8')]);
}

/** The reply text of a RESP_CODE_CLI_REPLY frame. */
export function decodeCliReply(frame: Buffer): string {
  return frame.subarray(1).toString('utf8');
}

/** True when a companion CLI reply reports a failure: "Unknown command" or
 *  any of the firmware's "Error, …" / "Error: …" replies. */
export function isCliErrorReply(reply: string): boolean {
  return reply === 'Unknown command' || reply.startsWith('Error');
}

/** Send one companion CLI command and resolve the reply text exactly as the
 *  firmware wrote it (error replies included; see {@link runCliChecked}). */
export async function runCompanionCli(
  ctx: FeatureContext,
  command: string,
  opts: { timeoutMs?: number } = {},
): Promise<string> {
  const invalid = textHasDisallowedChar(command, 'CLI command');
  if (invalid) throw new Error(invalid);
  // The reply carries no request id, so each command goes out behind a fresh
  // `XX|` tag that the firmware reflects onto its reply (MyMesh::
  // handleCommand, 1.18 and 1.19 alike); only the reply with our tag answers
  // this call, so a late reply to a command that timed out cannot. Tags are
  // never reissued while in flight and are quarantined after a timeout
  // (claimTag / releaseTag). A new session on the same link starts at a
  // random tag; the firmware echoes nothing else, so a stale reply from an
  // earlier session can still match by chance (about 1 in 8649). A
  // caller's own prefix is replaced by ours and put back on the reply.
  const { prefix, body } = splitCliPrefix(command);
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes === 0) throw new Error('CLI command is empty');
  // "XX|" plus fewer than 2 bytes is not long enough for the firmware to strip
  // the tag; no companion command is that short anyway.
  if (bytes < 2) throw new Error(`CLI command ${JSON.stringify(body)} is too short`);
  if (bytes > MAX_COMPANION_CLI_COMMAND_BYTES) {
    throw new Error(`CLI command is ${bytes} bytes, max ${MAX_COMPANION_CLI_COMMAND_BYTES}`);
  }
  if (NO_REPLY_COMMANDS.has(body.trim())) {
    throw new Error(`"${body.trim()}" never answers; use session.reboot() to restart the radio`);
  }
  // 0 = not known yet (no DEVICE_INFO): let the radio answer.
  const verCode = ctx.state.getDeviceInfo().firmwareVerCode;
  if (verCode > 0 && verCode < 14) {
    throw new ProtocolError(ERR_CODE.UNSUPPORTED_CMD, unsupportedMessage(verCode));
  }
  const tagText = claimTag(ctx);
  const tag = Buffer.from(`${tagText}|`, 'ascii');
  let answered = false;
  try {
    const frame = await ctx.requestOrError(encodeRunCliCommand(`${tag.toString('ascii')}${body}`), RESP.CLI_REPLY, {
      timeoutMs: opts.timeoutMs,
      match: (f) => f.length >= 4 && f.subarray(1, 4).equals(tag),
    });
    answered = true;
    return prefix + frame.subarray(4).toString('utf8');
  } catch (err) {
    if (err instanceof ProtocolError) {
      // RESP_ERR was this command's answer: no CLI reply will follow.
      answered = true;
      if (err.errorCode === ERR_CODE.UNSUPPORTED_CMD) {
        throw new ProtocolError(ERR_CODE.UNSUPPORTED_CMD, unsupportedMessage(verCode));
      }
    }
    throw err;
  } finally {
    releaseTag(ctx, tagText, answered);
  }
}

function unsupportedMessage(verCode: number): string {
  const fw = verCode > 0 ? ` (this radio reports firmware ver code ${verCode})` : '';
  return `companion CLI needs firmware 1.18 or later (ver code 14)${fw}`;
}

/** {@link runCompanionCli}, rejecting CompanionCliError on an error reply. */
export async function runCliChecked(ctx: FeatureContext, command: string): Promise<string> {
  const reply = await runCompanionCli(ctx, command);
  if (isCliErrorReply(reply)) throw new CompanionCliError(command, reply);
  return reply;
}

/** The value of a "> value" reply. */
function getValue(command: string, reply: string): string {
  if (!reply.startsWith('> ')) throw new CompanionCliError(command, reply, 'unexpected reply');
  return reply.slice(2);
}

async function get(ctx: FeatureContext, command: string): Promise<string> {
  return getValue(command, await runCliChecked(ctx, command));
}

function parseNumber(command: string, reply: string, text: string): number {
  const n = Number(text);
  if (text.trim() === '' || !Number.isFinite(n)) throw new CompanionCliError(command, reply, 'unexpected reply');
  return n;
}

/** Seconds in a firmware duration: "45s", "12m", "3h" (rounded down to the
 *  unit by the firmware's formatDuration). */
export function parseCliDuration(text: string): number | undefined {
  const m = /^(\d+)([smh])$/.exec(text);
  if (!m) return undefined;
  return Number(m[1]) * (m[2] === 'h' ? 3600 : m[2] === 'm' ? 60 : 1);
}

// ---- tz.offset -----------------------------------------------------------

/** `get tz.offset`: hours east of UTC, at the precision the firmware prints.
 *  1.19 keeps fractions but prints odd quarter hours with "%.2f" and anything
 *  else with "%.1f" (5.125 reads back as 5.1); 1.18 stores an int8 and
 *  prints "%d". */
export async function getTzOffset(ctx: FeatureContext): Promise<number> {
  const command = 'get tz.offset';
  const reply = await runCliChecked(ctx, command);
  return parseNumber(command, reply, getValue(command, reply));
}

/** `set tz.offset <hours>`, -12..14. Firmware 1.18 stores an int8: it
 *  truncates a fraction to whole hours yet answers OK. So a fractional
 *  offset is read back, and a reply printed without a decimal point (the
 *  1.18 "%d" format) rejects CompanionCliError. 1.19 stores the float and
 *  prints it to one decimal (two for odd quarter hours), so the read-back
 *  is compared only to that precision. */
export async function setTzOffset(ctx: FeatureContext, hours: number): Promise<void> {
  if (!Number.isFinite(hours) || hours < -12 || hours > 14) {
    throw new RangeError(`tz offset ${hours} is out of range, must be from -12 to +14`);
  }
  await runCliChecked(ctx, `set tz.offset ${hours}`);
  if (Number.isInteger(hours)) return;
  const command = 'get tz.offset';
  const reply = await runCliChecked(ctx, command);
  const printed = getValue(command, reply);
  const stored = parseNumber(command, reply, printed);
  if (!printed.includes('.') || Math.abs(stored - hours) > 0.05 + 1e-6) {
    throw new CompanionCliError(
      `set tz.offset ${hours}`,
      reply,
      `radio stored ${stored}: this firmware keeps whole hours only (fractional tz.offset needs 1.19+)`,
    );
  }
}

// ---- ble.name ------------------------------------------------------------

/** `get ble.name`: the configured BLE name, or "MeshCore-<node name>" when
 *  none is set. */
export async function getBleName(ctx: FeatureContext): Promise<string> {
  return get(ctx, 'get ble.name');
}

export interface SetBleNameResult {
  /** The BLE name the radio will advertise after its next reboot. */
  name: string;
  /** Always true: the firmware applies a new BLE name only on reboot. */
  rebootRequired: true;
}

/** `set ble.name <name>`, or bare `set ble.name` (name null or '') to go
 *  back to "MeshCore-<node name>". The firmware refuses `[ ] \ : , ? *`
 *  ("Error, bad chars") and keeps 31 bytes; both are checked here first, and
 *  so are control characters (tab, LF and CR included), which the firmware
 *  would store but which have no place in a BLE name. */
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
      throw new RangeError(`BLE name is ${bytes} bytes, max ${MAX_COMPANION_BLE_NAME_BYTES}`);
    }
  }
  const command = reset ? 'set ble.name' : `set ble.name ${name}`;
  const reply = await runCliChecked(ctx, command);
  // "> BLE name is now <name> (reboot to apply)" /
  // "> BLE name reset to <prefix><node name> (reboot to apply)". `s`: the node
  // name in a reset reply is whatever the radio holds.
  const m = /^> BLE name (?:is now|reset to) (.*) \(reboot to apply\)$/s.exec(reply);
  if (!m) throw new CompanionCliError(command, reply, 'unexpected reply');
  return { name: m[1], rebootRequired: true };
}

// ---- adc.multiplier ------------------------------------------------------

/** `get adc.multiplier`: the battery ADC multiplier in use. A board without
 *  an adjustable ADC answers "Error: unsupported" (CompanionCliError). */
export async function getAdcMultiplier(ctx: FeatureContext): Promise<number> {
  const command = 'get adc.multiplier';
  const reply = await runCliChecked(ctx, command);
  return parseNumber(command, reply, getValue(command, reply));
}

/** `set adc.multiplier <value>`, 0..10; 0 returns to the board default. */
export async function setAdcMultiplier(ctx: FeatureContext, value: number): Promise<void> {
  if (!Number.isFinite(value) || value < 0 || value > 10) {
    throw new RangeError(`ADC multiplier ${value} is out of range, must be from 0 to 10`);
  }
  // "OK - using default board multiplier" / "OK - multiplier set to %.3f"
  await runCliChecked(ctx, `set adc.multiplier ${value}`);
}

// ---- buzzer --------------------------------------------------------------

/** `get buzzer`: true when the buzzer is on. Only boards built with
 *  PIN_BUZZER know the key; others answer "Unknown command". */
export async function getBuzzer(ctx: FeatureContext): Promise<boolean> {
  const command = 'get buzzer';
  const reply = await runCliChecked(ctx, command);
  const v = getValue(command, reply);
  if (v !== 'on' && v !== 'off') throw new CompanionCliError(command, reply, 'unexpected reply');
  return v === 'on';
}

/** `set buzzer on|off`. */
export async function setBuzzer(ctx: FeatureContext, on: boolean): Promise<void> {
  await runCliChecked(ctx, `set buzzer ${on ? 'on' : 'off'}`);
}

// ---- gps -----------------------------------------------------------------

export interface CompanionGpsStatus {
  /** The requested GPS state (`gps on` / `gps off`). */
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

/** Parse a `gps` reply: "> on, <activity>, <n> sats <age> ago | no fix,
 *  <mode>" or "> off, <mode>", mode "continuous" or "periodic (<n>s)". */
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
  const reply = await runCliChecked(ctx, 'gps');
  const status = parseGpsStatus(reply);
  if (!status) throw new CompanionCliError('gps', reply, 'unexpected reply');
  return status;
}

/** `gps on` / `gps off`. */
export async function setGpsEnabled(ctx: FeatureContext, on: boolean): Promise<void> {
  await runCliChecked(ctx, on ? 'gps on' : 'gps off');
}

/** `gps period`: acquisition period in seconds; 0 = continuous. */
export async function getGpsPeriod(ctx: FeatureContext): Promise<number> {
  const command = 'gps period';
  const reply = await runCliChecked(ctx, command);
  if (reply === '> 0 (continuous)') return 0;
  return parseNumber(command, reply, getValue(command, reply));
}

function checkSeconds(what: string, seconds: number, max = 0xffffffff): void {
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > max) {
    throw new RangeError(`${what} ${seconds} must be a whole number of seconds from 0 to ${max}`);
  }
}

/** `gps period <seconds>`; 0 = continuous. The firmware also turns the GPS on. */
export async function setGpsPeriod(ctx: FeatureContext, seconds: number): Promise<void> {
  checkSeconds('GPS period', seconds);
  await runCliChecked(ctx, `gps period ${seconds}`);
}

/** `gps firstfix`: how long a start waits for its first fix, in seconds;
 *  0 = no limit. */
export async function getGpsFirstFixTimeout(ctx: FeatureContext): Promise<number> {
  const command = 'gps firstfix';
  const reply = await runCliChecked(ctx, command);
  if (reply === '> 0 (no limit)') return 0;
  return parseNumber(command, reply, getValue(command, reply));
}

/** `gps firstfix <seconds>`, at most a day; 0 = no limit. */
export async function setGpsFirstFixTimeout(ctx: FeatureContext, seconds: number): Promise<void> {
  checkSeconds('GPS first-fix timeout', seconds, 86_400);
  await runCliChecked(ctx, `gps firstfix ${seconds}`);
}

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

/** Parse a `gps fix` reply: "> Fix (<n> sat): <lat>, <lon>", "> Fix <age> ago
 *  (<n> sat)[, acq <t>]: <lat>, <lon>" or "> No fix[, acq <t>]". */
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
  const reply = await runCliChecked(ctx, 'gps fix');
  const fix = parseGpsFix(reply);
  if (!fix) throw new CompanionCliError('gps fix', reply, 'unexpected reply');
  return fix;
}

/** `gps once [-s]`: start an acquisition now (and, with `syncClock`, set the
 *  clock from it). Resolves the firmware's state text: "turning on and
 *  acquiring", "waking gps" or "gps already on". */
export async function gpsOnce(ctx: FeatureContext, opts: { syncClock?: boolean } = {}): Promise<string> {
  const reply = await runCliChecked(ctx, opts.syncClock ? 'gps once -s' : 'gps once');
  return reply.replace(/^OK - /, '');
}

/** `gps sync`: set the radio's clock from GPS time. */
export async function gpsSync(ctx: FeatureContext): Promise<void> {
  await runCliChecked(ctx, 'gps sync');
}

export interface CompanionGpsFixStats {
  /** Last and longest time to first fix, in seconds; absent until a start got a fix. */
  lastTtffSec?: number;
  maxTtffSec?: number;
  /** Consecutive starts that got a fix / that did not. */
  consecutiveFixes: number;
  consecutiveMisses: number;
}

/** Parse "> ttf:<last>/<max> ok:<n> miss:<n>" (durations or "-"). */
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
  const reply = await runCliChecked(ctx, 'gps fix_stats');
  const stats = parseGpsFixStats(reply);
  if (!stats) throw new CompanionCliError('gps fix_stats', reply, 'unexpected reply');
  return stats;
}

/** `gps diag`: the receiver's diagnostics line, unparsed (driver-specific). */
export async function getGpsDiag(ctx: FeatureContext): Promise<string> {
  return get(ctx, 'gps diag');
}
