---
title: Companion CLI
description: Run the companion radio's own CLI over the companion protocol, and read or change the settings only it exposes.
---

Firmware 1.18 and later lets an app run a line of the companion radio's own
CLI (the one on its serial console) over the companion protocol:
`CMD_RUN_CLI_COMMAND` (0x42) goes out, `RESP_CODE_CLI_REPLY` (0x1d) comes
back with the reply text. Some settings are only reachable this way, notably
the ones firmware 1.19 added: a fractional timezone offset, the BLE name, the
battery ADC multiplier, the buzzer and the GPS controls.

This is the radio you are connected to. To run CLI commands on a remote
repeater or sensor, log in and use `repeaterSendCli` instead.

## Any command

```ts
const reply = await session.runCompanionCli('get radio');
// '> 869.618,62.5,8,5'
```

`runCompanionCli` resolves the reply exactly as the firmware wrote it,
including error replies such as `Error, bad chars` or `Unknown command`. It
rejects before writing anything when:

- the command holds a control character other than tab, LF or CR, is empty or
  a single byte, or is longer than 172 UTF-8 bytes;
- the command is `reboot`, `poweroff` or `shutdown` (with or without an `XX|`
  prefix), which never answer (use `session.reboot()`);
- the radio's firmware is older than 1.18 (ver code below 14). That is a
  `ProtocolError` with `errorCode` `ERR_CODE.UNSUPPORTED_CMD`, which is also
  what you get if an older radio answers `RESP_ERR`.

No reply within `timeoutMs` (default 5 s) rejects `ProtocolTimeoutError`.

The reply carries no request id, so the session sends every command behind a
two-character tag (`k7|get radio`), which the firmware copies onto its reply.
Only the reply with the right tag answers a call, so a reply that turns up
after its command timed out can't answer the next one. A tag is never reused
while its command is waiting. After a timeout the tag is held back for five
minutes, in case the reply still arrives. Each session starts at a random
point among the 8649 tags, so a fresh session on the same link is unlikely
to pick up a reply meant for the old one. Unlikely, not impossible: the
firmware echoes only the tag, so the library can't tell a stale reply that
happens to carry a matching tag from the real one. If you pass your own
`XX|` prefix, the session swaps it for its tag and puts yours back on the
reply, so `runCompanionCli('AB|get name')` still resolves `'AB|> Base'`.

## Typed helpers

The helpers send the right command, parse the reply, and reject
`Errors.CompanionCliError` when the firmware answers with an error. The error
carries `command`, the firmware's `reply`, and `unknownCommand: true` when
the firmware does not have the key at all. That happens for the 1.19 keys on
a 1.18 radio, and for `buzzer` on a board without one.

```ts
import { Errors } from '@andyshinn/meshcore-ts';

try {
  await session.setCompanionBleName('Field Unit');
} catch (err) {
  if (err instanceof Errors.CompanionCliError && err.unknownCommand) {
    // firmware older than 1.19
  }
}
```

| Method | Command | Notes |
| --- | --- | --- |
| `getCompanionTzOffset()` / `setCompanionTzOffset(hours)` | `get/set tz.offset` | -12 to +14. 1.19 keeps fractions; see below. |
| `getCompanionBleName()` / `setCompanionBleName(name \| null)` | `get/set ble.name` | 1.19+. Max 31 bytes, none of `[ ] \ : , ? *` and no control characters. `null` or `''` resets to `MeshCore-<node name>`. Applies after a reboot. |
| `getCompanionAdcMultiplier()` / `setCompanionAdcMultiplier(v)` | `get/set adc.multiplier` | 1.19+. 0 to 10; 0 = board default. `Error: unsupported` on boards without an adjustable ADC. |
| `getCompanionBuzzer()` / `setCompanionBuzzer(on)` | `get/set buzzer` | 1.19+, boards with a buzzer only. |
| `getCompanionGpsStatus()` | `gps` | `{ enabled, activity?, satellites?, lastFixAgeSec?, periodSec }` |
| `setCompanionGpsEnabled(on)` | `gps on` / `gps off` | |
| `getCompanionGpsPeriod()` / `setCompanionGpsPeriod(s)` | `gps period` | Seconds, 0 = continuous. Setting a period also turns the GPS on. |
| `getCompanionGpsFirstFixTimeout()` / `setCompanionGpsFirstFixTimeout(s)` | `gps firstfix` | Seconds, 0 = no limit, max 86400. |
| `getCompanionGpsFix()` | `gps fix` | `{ current, latitude?, longitude?, satellites?, ageSec?, acquiringSec? }` |
| `companionGpsOnce({ syncClock })` | `gps once [-s]` | Resolves the firmware's state text. |
| `companionGpsSync()` | `gps sync` | Sets the radio's clock from GPS time. |
| `getCompanionGpsFixStats()` | `gps fix_stats` | Time-to-first-fix stats in seconds. |
| `getCompanionGpsDiag()` | `gps diag` | Driver-specific text, unparsed. |

The GPS commands are 1.19+. A build without a GPS answers
`Error, gps provider not found` (`Error, gps toggle not found` for on/off).
Ages and durations come from the firmware rounded down to a single unit
(`45s`, `12m`, `3h`), so `lastFixAgeSec` of 720 means "12 to 13 minutes".

## Timezone offset on 1.18

Firmware 1.18 stores `tz.offset` as a whole number: `set tz.offset 5.5`
answers `OK` but stores 5. `setCompanionTzOffset` reads a fractional value
back and rejects `CompanionCliError` when the radio did not keep it, so you
find out instead of silently running half an hour off. Whole-hour offsets
work on both versions.

On 1.19 the radio stores the exact value but prints it to one decimal place,
or two for odd quarter hours like 5.75. So `getCompanionTzOffset()` reads
5.125 back as 5.1, and the read-back check compares to that precision.
