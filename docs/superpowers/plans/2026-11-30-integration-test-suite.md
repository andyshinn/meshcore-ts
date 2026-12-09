# Integration test suite on meshcore-mock-radio

## Goal

Drive the real `MeshCoreSession` against [`@andyshinn/meshcore-mock-radio`](https://www.npmjs.com/package/@andyshinn/meshcore-mock-radio)
(0.1.2, firmware v1.18.0 behaviour) so that every public session method is exercised against a radio that answers
the way firmware does. The unit tests hand-craft reply frames on `Transports.Loopback`; they prove the codec and
the state machine but not that the two ends agree. PR #68 (ack tombstones) is the motivating case: it was never
checked against a device.

## Decisions

| Topic | Decision |
|---|---|
| Scope | Full feature sweep, one integration file per feature area, delivered in phases |
| Transports | In-process for nearly everything; a small TCP smoke set on the real `Transports.Tcp` |
| Run mode | Separate Vitest project; `pnpm test` runs both, CI unchanged |
| Profiles | `fw-1.18` everywhere; `fw-1.17` only where the library branches on firmware version |
| Clock | `clock: 'vitest'` (fake timers move client and mesh together); real clock for TCP only |
| Strictness | Mock in strict mode, so a frame firmware would reject fails the test |

## Layout

```
tests/integration/
  support/
    mockRadio.ts        test = createMockRadioTest({ clock: 'vitest', ... }), connect(), settle(), keyOf()
  handshake.test.ts
  contacts.test.ts
  ...
  tcp/                  real clock, Transports.Tcp against radio.listen({ tcp: 0 })
```

`vitest.config.ts` becomes two projects: `unit` (`tests/**/*.test.ts` minus `tests/integration/**`) and
`integration` (`tests/integration/**/*.test.ts`). New scripts `test:unit` and `test:integration`. Coverage stays
combined.

`support/mockRadio.ts`:

- `test` — the mock's fixture `test` (`world`, `radio`, `transport`) with our defaults.
- `connect(transport, opts?)` — builds a `MeshCoreSession`, `start()`s it, advances fake time until
  `getSyncProgress().phase === 'done'`, calls `radio.frameLog.mark('handshake done')`, registers
  `onTestFinished(() => session.stop())`, and returns the session with collected events.
- `settle(ms)` — `vi.advanceTimersByTimeAsync`.
- `keyOf(node)` — the `c:<hex>` contact key for a mock node.

## Phases

Each phase is one PR. Phase 0 is the gate: if it shows the mock and the session do not fit together cleanly, the
later phases are re-planned.

### 0. Harness and spike

- Add the dev dependency, the Vitest projects and the scripts.
- `support/mockRadio.ts` and `handshake.test.ts`: session reaches `done`; self info, device info, contacts and
  channels match what the world was built with.
- Confirm strict mode is clean for a plain handshake, and that the transcript on failure is readable.
- Confirm the mock's structural `Transport` type-checks against `Ports.Transport`.

### 1. Session core

Handshake and sync progress phases; the 40 `GET_CHANNEL` slots; contacts sync and delta events; handshake time
sync, including the radio refusing a clock that is behind (#53); offline message queue drain on connect and on
`MSG_WAITING`; `faults.disconnect()` → transport state, teardown of pending waiters, reconnect and re-sync;
`watchRadioSettings`.

### 2. Messaging

- DMs: send, ACK, `sendDmTextWithRetry` (retry, then flood fallback), inbound DM across one and several hops.
- Channels: send and receive text; pending-send matching when the post is heard back through a repeater;
  late channel paths; `registerChannelSend`.
- Raw, control and channel data; `sendRawPacket`.
- RX log: the mock's real encrypted on-air bytes through `Protocol` on-air decoding and channel decryption.

### 3. Contacts and adverts

The `knows` / `hears` table from the mock's README, one test per row (auto-add, manual add, table full with and
without overwrite, hop limit, update of a known contact) asserted on session events and model state. Add, remove,
favourite, telemetry permissions; set and reset path; share, export, import; auto-add config; `sendSelfAdvert`
seen on air; discovered store.

### 4. Device configuration

Radio params, tuning params, advert name and location, other params, custom vars, path hash mode, flood scope
(key, region, default), battery and storage, device time, device PIN, private key export and import, `signData`
(signature verified against `radio.publicKey`), reboot, allowed repeat frequencies, local stats.

GPS config goes through `SET_CUSTOM_VAR` and factory reset has a mock handler, so both are testable (phase 0
checked `setGpsConfig` with `radio: { customVars: { gps: '0', gps_interval: '900' } }`).

### 5. Remote admin

Against `world.repeater()` and `world.sensor()`, directly linked and through a relay: login (admin, guest, wrong
password → timeout), logout, admin sessions, status, telemetry, ACL, neighbours, owner info, anonymous regions and
clock, binary request, avg/min/max series, CLI (default replies, overrides, no reply), trace path, path discovery,
advert path.

### 6. Timing and faults (#68)

The scenarios the unit tests for #46, #48 and #52 simulate, now with the mock producing the late reply:

- `faults.delay` past the command timeout: the late `RESP_OK` / `RESP_ERR` is dropped by the tombstone and the
  next commands get their own replies.
- `faults.dropNext`: a lost reply costs one timeout, not a chain; commands recover after the tombstone expires.
- `faults.dropNextIn`: the radio never saw the command.
- Late typed reply clears its tombstone.
- Late repeater replies (`onCli` / `requestHandlers` / `loginHook` with `delay`): tag-matched responses are not
  misattributed; key-matched status and login responses — record what the session does today and decide whether
  that is a bug.
- Disconnect with tombstones outstanding.

### 7. TCP smoke and fw-1.17

- `Transports.Tcp` against `radio.listen({ tcp: 0 })` on the real clock: handshake, one send and receive,
  `splitWrites: 1` (re-assembly), `refuse`, and `disconnect()` followed by reconnect.
- `fw-1.17` profile: handshake, plus each place `deviceInfo` capability flags or `firmwareVerLevel` change what
  the session sends.

### 8. Docs

Suite README (how to run, how to read a transcript, known mock gaps), a short contributor note in the docs site,
changelog entry.

## Phase 0 outcome

The gate passed (`f669c06`). What later phases must know:

- Helpers live in `tests/integration/mock/support/mockRadio.ts`: `test`, `connect({ radio, transport }, opts)`,
  `advanceUntil(predicate, opts)`, `settle(ms)`, `keyOf(node)`, `START_TIME`.
- `connect()` waits until the post-handshake drain is answered (`until: 'idle'`), not just `phase === 'done'`, so
  no `GET_DEVICE_TIME` / `SET_DEVICE_TIME` is in flight when it returns.
- The mock's `expectCommand` / `waitForPush` do not advance a `'vitest'` clock; use `settle` / `advanceUntil`.
- Strict mode is on, and the fixture fails any test that ends with `world.warnings` non-empty.
- The clock starts at a fixed `START_TIME`; set a node's `rtc` to skew a radio clock.
- `test.override({ mockRadioOptions })` replaces the whole options object.
- `connect()` needs fake timers, so the TCP tests need a real-clock variant.
- `tests/integration/inbound`, `outbound` and `transport` already hold 34 Loopback-based tests that are not part
  of this suite. Mock-based tests go in `tests/integration/mock/` to keep the two apart.
- Phase 6 depends on PR #68 (ack tombstones), which is not on `main` yet.

## When a test fails

Upstream firmware `main` is the authority, not either TypeScript project.

- Library wrong → fix it in its own PR with the integration test as the regression test.
- Mock wrong → issue on `meshcore-mock-radio`, and the test stays in as `test.fails` with the issue link so it
  flips when the mock is fixed.
- Mock has no behaviour → issue on `meshcore-mock-radio`; listed in the suite README until it lands.
- Mock API awkward for a test → propose the API change on `meshcore-mock-radio` instead of a test-side
  workaround. Each phase's PR description lists what was raised.

### Mock improvements already identified

Resolved in mock 0.2.0 / 0.3.0 and adopted here:

- **Targeted faults:** `faults.replyTo(command, { delay } | { drop: true }, where?)`.
- **Advance until a condition:** `world.advanceUntil(condition | promise)`.
- **Stale meshcore-ts dev dependency:** the mock now dev-depends on `^0.11.0`, with Dependabot PRs for new minors.
- **Repeater CLI gaps:** fw-1.19 adds the `gps …` family (answered as a board with no GPS).
- **Strict-mode errors swallowed by the client:** the fixture's `failOnWarnings` (default `world.strict`) replaced
  our `noMockWarnings` fixture.
- **Dropped frames look delivered:** `FrameLogEntry.dropped` / `cut`, marked in transcripts.
- **Fake-timer start time / transcript header time:** `startTime`, fixed fake-timer start, header stamped in world
  time.
- **Frame log collapsing:** `TranscriptOptions.collapse`.
- **Cutting a frame in half:** `faults.cutNext` (TCP / WS serial), used by the TCP de-framer reset test.

Still open on `meshcore-mock-radio`:

- [#73](https://github.com/andyshinn/meshcore-mock-radio/issues/73) export the firmware UTF-8 text validator.
- [#74](https://github.com/andyshinn/meshcore-mock-radio/issues/74) companion board options for buzzer,
  `adc.multiplier` and a scriptable GPS.
- [#75](https://github.com/andyshinn/meshcore-mock-radio/issues/75) drop a single reply frame by type
  (e.g. `CONTACTS_START`).
- `start ota` and `erase` are still not implemented on the repeater CLI.

## Risks

- **Pre-1.0 mock.** Pin an exact version; bump it deliberately.
- **Fake timers and the session's own timers.** The `connect()` helper is the one place that knows how far to
  advance; tests should not hard-code handshake durations.
- **Double cover.** Integration tests assert behaviour through the public API and mock matchers
  (`toHaveReceivedCommand`, `toHavePushed`, `toHaveSentOnAir`), not bytes. Byte layouts stay in the unit tests.
- **Dev-dependency loop.** The mock dev-depends on meshcore-ts and this repo will dev-depend on the mock. Neither
  is a runtime dependency, so installs are unaffected, but a breaking session API change can leave the mock's own
  tests behind.
