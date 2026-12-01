import { FW_1_18_PROFILE } from '@andyshinn/meshcore-mock-radio';
import { describe, expect } from 'vitest';
import { drive, reconnect } from './support/drive';
import { connect, test } from './support/mockRadio';

// LoRa modulation and TX power, airtime tuning, path-hash mode and the
// client-repeat frequency list. Each setter is checked three ways: the radio's
// prefs changed, the session's state and events say so, and a fresh session
// reads the same value back from the radio's handshake.

const EU_NARROW = {
  frequencyHz: 869_495_000, // one of firmware's default client-repeat frequencies
  bandwidthHz: 250_000,
  spreadingFactor: 11,
  codingRate: 5,
  txPowerDbm: 14,
  repeatMode: true,
};

describe('setRadioParams', () => {
  test('applies modulation and TX power on the radio, in session state and after a reconnect', async ({
    radio,
    transport,
  }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    await expect(drive(session.setRadioParams(EU_NARROW))).resolves.toBe(true);

    expect(radio).toHaveReceivedCommand('SET_RADIO_PARAMS', { sf: 11, cr: 5, repeat: true });
    expect(radio).toHaveReceivedCommand('SET_RADIO_TX_POWER', { txPowerDbm: 14 });
    expect(radio.state.prefs).toMatchObject({ sf: 11, cr: 5, bwKhz: 250, txPowerDbm: 14, clientRepeat: true });
    expect(radio.state.prefs.freqMhz).toBeCloseTo(869.495, 3);

    expect(session.state.getRadioSettings()).toMatchObject(EU_NARROW);
    expect(events.of('radioSettings').at(-1)?.[0]).toMatchObject(EU_NARROW);

    const { session: next } = await reconnect(radio, session, transport);
    const { repeatMode: _repeat, ...modulation } = EU_NARROW;
    expect(next.state.getRadioSettings()).toMatchObject(modulation);
  });

  // Library bug. Firmware reports client repeat in DEVICE_INFO byte 80 (v9+):
  // `out_frame[i++] = _prefs.isRepeatEn() ? 1 : 0;` (upstream
  // examples/companion_radio/MyMesh.cpp:1073), and `decodeDeviceInfo` reads it
  // into `clientRepeat`, but `deviceInfoFeature` never folds it into
  // RadioSettings.repeatMode. A fresh session therefore says repeat is off on
  // a radio that repeats, and an app that saves radio params from that state
  // turns repeat off.
  test.fails('a fresh session reads repeat mode back from the radio', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    await expect(drive(session.setRadioParams(EU_NARROW))).resolves.toBe(true);
    expect(radio.state.prefs.clientRepeat).toBe(true);

    const { session: next } = await reconnect(radio, session, transport);
    expect(next.state.getRadioSettings().repeatMode).toBe(true);
  });

  test('an out-of-range frequency is refused: false, nothing changes, no TX power write', async ({ radio, transport }) => {
    const { session, events } = await connect({ radio, transport });
    const before = session.state.getRadioSettings();
    const prefsBefore = { ...radio.state.prefs };
    events.clear();

    const ok = await drive(session.setRadioParams({ ...EU_NARROW, frequencyHz: 100_000_000, repeatMode: false }));

    expect(ok).toBe(false);
    expect(radio.frameLog.ofType('ERR', 'out').at(-1)?.frame).toMatchObject({ errCode: 6 }); // ILLEGAL_ARG
    expect(radio).not.toHaveReceivedCommand('SET_RADIO_TX_POWER');
    expect(radio.state.prefs).toMatchObject({
      freqMhz: prefsBefore.freqMhz,
      sf: prefsBefore.sf,
      txPowerDbm: prefsBefore.txPowerDbm,
    });
    expect(session.state.getRadioSettings()).toEqual(before);
    expect(events.of('radioSettings')).toEqual([]);
  });

  test('repeat mode on a frequency outside the allowed ranges is refused', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const before = session.state.getRadioSettings();

    const ok = await drive(session.setRadioParams({ ...EU_NARROW, frequencyHz: 915_000_000 }));

    expect(ok).toBe(false);
    expect(radio.state.prefs.clientRepeat).toBe(false);
    expect(session.state.getRadioSettings()).toEqual(before);
  });

  // Library bug (or at least a state the session cannot recover from without
  // a reconnect). Firmware handles the two frames independently: SET_RADIO_PARAMS
  // saves the modulation and answers OK before SET_RADIO_TX_POWER is even sent
  // (upstream examples/companion_radio/MyMesh.cpp:1441-1454), so a refused
  // power leaves the radio on the new modulation. `setRadioParams` returns
  // false and keeps the old modulation in RadioSettings, so the session's
  // state no longer describes the radio.
  test.fails('a refused TX power leaves session state describing the radio', async ({ world, radio, transport }) => {
    const { session } = await connect({ radio, transport });

    const ok = await drive(
      session.setRadioParams({ ...EU_NARROW, repeatMode: false, txPowerDbm: world.profile.maxTxPowerDbm + 1 }),
    );

    expect(ok).toBe(false);
    expect(radio.state.prefs.sf).toBe(11); // the radio took the modulation
    expect(session.state.getRadioSettings().spreadingFactor).toBe(11);
  });
});

describe('tuning params', () => {
  test('set, read back, and still there after a reconnect', async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });
    const tuning = { rxDelayBase: 2.5, airtimeFactor: 1.25 };

    await drive(session.setTuningParams(tuning));

    expect(radio).toHaveReceivedCommand('SET_TUNING_PARAMS', tuning);
    expect(radio.state.prefs).toMatchObject(tuning);
    await expect(drive(session.getTuningParams())).resolves.toEqual(tuning);

    const { session: next } = await reconnect(radio, session, transport);
    await expect(drive(next.getTuningParams())).resolves.toEqual(tuning);
  });
});

describe('setPathHashMode', () => {
  test('sets the hop-hash size on the radio, in session state, on air and after a reconnect', async ({
    world,
    radio,
    transport,
  }) => {
    const { session, events } = await connect({ radio, transport });
    events.clear();

    await drive(session.setPathHashMode(3));

    expect(radio).toHaveReceivedCommand('SET_PATH_HASH_MODE', { mode: 2 });
    expect(radio.state.prefs.pathHashMode).toBe(2);
    expect(session.state.getRadioSettings().pathHashMode).toBe(3);
    expect(events.of('radioSettings').at(-1)?.[0].pathHashMode).toBe(3);

    // The radio's own floods now carry 3-byte hop hashes.
    await drive(session.sendSelfAdvert(true));
    expect(world).toHaveSentOnAir('ADVERT', { packet: { pathHashSize: 3 } });

    const { session: next } = await reconnect(radio, session, transport);
    expect(next.state.getRadioSettings().pathHashMode).toBe(3);
  });

  describe('on a build that only accepts mode 0', () => {
    test.override({ mockRadioOptions: { profile: { ...FW_1_18_PROFILE, pathHashModes: [0] } } });

    test('a refused mode rejects and leaves the session alone', async ({ radio, transport }) => {
      const { session, events } = await connect({ radio, transport });
      const before = session.state.getRadioSettings().pathHashMode;
      events.clear();

      await expect(drive(session.setPathHashMode(2))).rejects.toThrow(/path hash mode/);

      expect(radio.state.prefs.pathHashMode).toBe(0);
      expect(session.state.getRadioSettings().pathHashMode).toBe(before);
      expect(events.of('radioSettings')).toEqual([]);
    });
  });
});

describe('getAllowedRepeatFreq', () => {
  test("returns firmware's default client-repeat frequencies", async ({ radio, transport }) => {
    const { session } = await connect({ radio, transport });

    await expect(drive(session.getAllowedRepeatFreq())).resolves.toEqual([
      { lowerKhz: 433_000, upperKhz: 433_000 },
      { lowerKhz: 869_495, upperKhz: 869_495 },
      { lowerKhz: 918_000, upperKhz: 918_000 },
    ]);
    expect(radio).toHaveReceivedCommand('GET_ALLOWED_REPEAT_FREQ');
  });

  describe('on a build with its own ALLOWED_REPEAT_FREQ_RANGE', () => {
    test.override({
      mockRadioOptions: {
        profile: {
          ...FW_1_18_PROFILE,
          repeatFreqRangesKhz: [
            [902_000, 928_000],
            [863_000, 870_000],
          ],
        },
      },
    });

    test('returns those ranges', async ({ radio, transport }) => {
      const { session } = await connect({ radio, transport });

      await expect(drive(session.getAllowedRepeatFreq())).resolves.toEqual([
        { lowerKhz: 902_000, upperKhz: 928_000 },
        { lowerKhz: 863_000, upperKhz: 870_000 },
      ]);
    });
  });
});
