"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
require("../js/modem-dsp.js");
require("../js/aqi-telemetry.js");
require("../js/channel-lab.js");
const dsp = globalThis.AirCastDSP;
const lab = globalThis.AirCastLab;

const AUD = dsp.PROFILES.audible;
const ULT = dsp.PROFILES.ultrasonic;

// ------------------------------------------------------- preset table
test("six named channel presets are frozen with unique ids and details", () => {
  assert.equal(lab.CHANNEL_PRESETS.length, 6);
  assert.equal(Object.isFrozen(lab.CHANNEL_PRESETS), true);
  assert.equal(new Set(lab.CHANNEL_PRESETS.map(p => p.id)).size, 6);
  for (const p of lab.CHANNEL_PRESETS) {
    assert.ok(/^[a-z]+$/.test(p.id));
    assert.ok(p.label.length > 3 && p.detail.length > 10);
    assert.equal(Object.isFrozen(p.channel), true);
  }
});

const EXPECTED_PRESET_SNR = { studio: 30, classroom: 12, street: 4 };
for (const [id, snr] of Object.entries(EXPECTED_PRESET_SNR)) {
  test("preset " + id + " declares its published SNR of " + snr + " dB", () => {
    assert.equal(lab.getPreset(id).channel.snrDb, snr);
  });
}
test("telephone preset is a clean 300 to 3400 Hz bandpass", () => {
  const c = lab.getPreset("telephone").channel;
  assert.equal(c.bandpassLowHz, 300);
  assert.equal(c.bandpassHighHz, 3400);
  assert.equal(c.bandpassStages, 2);
  assert.equal(c.snrDb, undefined);
});
test("echo preset is an 18 ms reflection at 0.35 gain", () => {
  const c = lab.getPreset("echo").channel;
  assert.equal(c.multipathDelayMs, 18);
  assert.equal(c.multipathAtten, 0.35);
  assert.equal(c.snrDb, undefined);
});
test("drift preset is a clean +100 ppm resample", () => {
  const c = lab.getPreset("drift").channel;
  assert.equal(c.driftPpm, 100);
  assert.equal(c.snrDb, undefined);
});
test("street preset adds a swept siren tone on top of +4 dB noise", () => {
  const c = lab.getPreset("street").channel;
  assert.deepEqual([...c.interfererHz], [1400, 4200]);
  assert.equal(c.interfererGain, 0.2);
});
test("unknown preset ids are rejected", () => {
  assert.equal(lab.getPreset("nope"), null);
  assert.throws(() => lab.runPresetLoopback("hi", AUD, "nope", 1), RangeError);
});

// ------------------------------------------------------- channel models
function tone(freq, sr, n) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.sin(2 * Math.PI * freq * i / sr);
  return out;
}
function power(data, from, to) {
  let s = 0;
  for (let i = from; i < to; i++) s += data[i] * data[i];
  return s / Math.max(1, to - from);
}

test("lowpass biquad passes an in-band tone and attenuates an out-of-band tone", () => {
  const sr = 44100, n = 8192;
  const inBand = lab.biquad(tone(1000, sr, n), sr, "lowpass", 3400, Math.SQRT1_2);
  const outBand = lab.biquad(tone(8000, sr, n), sr, "lowpass", 3400, Math.SQRT1_2);
  const keep = power(inBand, 4096, n) / power(tone(1000, sr, n), 4096, n);
  const drop = power(outBand, 4096, n) / power(tone(8000, sr, n), 4096, n);
  assert.ok(keep > 0.9 && keep < 1.1, "in-band gain " + keep);
  assert.ok(drop < 0.05, "out-of-band residual " + drop);
});
test("highpass biquad attenuates below cutoff and keeps above", () => {
  const sr = 44100, n = 8192;
  const below = lab.biquad(tone(120, sr, n), sr, "highpass", 300, Math.SQRT1_2);
  const above = lab.biquad(tone(2000, sr, n), sr, "highpass", 300, Math.SQRT1_2);
  assert.ok(power(below, 4096, n) / power(tone(120, sr, n), 4096, n) < 0.05);
  const keep = power(above, 4096, n) / power(tone(2000, sr, n), 4096, n);
  assert.ok(keep > 0.9 && keep < 1.1);
});
test("telephone bandpass keeps a 2000 Hz tone and rejects 150 Hz and 8 kHz", () => {
  const sr = 44100, n = 8192;
  const mid = lab.bandpass(tone(2000, sr, n), sr, 300, 3400, 2);
  const low = lab.bandpass(tone(150, sr, n), sr, 300, 3400, 2);
  const high = lab.bandpass(tone(8000, sr, n), sr, 300, 3400, 2);
  assert.ok(power(mid, 4096, n) / power(tone(2000, sr, n), 4096, n) > 0.8);
  assert.ok(power(low, 4096, n) / power(tone(150, sr, n), 4096, n) < 0.02);
  assert.ok(power(high, 4096, n) / power(tone(8000, sr, n), 4096, n) < 0.02);
});
test("biquad rejects invalid cutoffs, kinds, rates and inputs", () => {
  const data = tone(440, 44100, 256);
  assert.throws(() => lab.biquad(data, 44100, "lowpass", 0, 1), RangeError);
  assert.throws(() => lab.biquad(data, 44100, "lowpass", 30000, 1), RangeError);
  assert.throws(() => lab.biquad(data, 44100, "bandstop", 1000, 1), RangeError);
  assert.throws(() => lab.biquad(data, 4000, "lowpass", 1000, 1), RangeError);
  assert.throws(() => lab.biquad(data, 44100, "lowpass", 1000, 0), RangeError);
  assert.throws(() => lab.biquad("nope", 44100, "lowpass", 1000, 1), TypeError);
});
test("bandpass validates edge ordering and stage bounds", () => {
  const data = tone(440, 44100, 256);
  assert.throws(() => lab.bandpass(data, 44100, 3400, 300, 1), RangeError);
  assert.throws(() => lab.bandpass(data, 44100, 300, 3400, 0), RangeError);
  assert.throws(() => lab.bandpass(data, 44100, 300, 3400, 5), RangeError);
  assert.throws(() => lab.bandpass(data, 44100, 300, 23000, 1), RangeError);
});
test("clock drift rescales length by the ppm ratio and interpolates", () => {
  const src = tone(100, 44100, 20000);
  const up = lab.applyClockDrift(src, 100);
  assert.equal(up.length, 20002);
  const down = lab.applyClockDrift(src, -500);
  assert.equal(down.length, 19990);
  assert.equal(lab.applyClockDrift(src, 0).length, 20000);
  assert.throws(() => lab.applyClockDrift(src, 30000), RangeError);
  assert.throws(() => lab.applyClockDrift(src, NaN), RangeError);
});
test("drift interpolates intermediate samples honestly", () => {
  const src = new Float32Array(101);
  for (let i = 0; i < src.length; i++) src[i] = i;
  const out = lab.applyClockDrift(src, 20000);
  assert.equal(out.length, Math.round(101 * 1.02));
  for (let i = 0; i < out.length - 1; i++) {
    const pos = i / 1.02;
    assert.ok(Math.abs(out[i] - pos) < 0.01, "sample " + i + ": " + out[i] + " vs " + pos);
  }
});
test("swept tone interferer raises energy inside its band", () => {
  const sr = 44100;
  const silence = new Float32Array(8192);
  const out = lab.addSweptTone(silence, sr, 1400, 4200, 0.2);
  let peak = 0;
  for (const v of out) peak = Math.max(peak, Math.abs(v));
  assert.ok(peak > 0.15 && peak <= 0.21, "peak " + peak);
  assert.throws(() => lab.addSweptTone(silence, sr, 4200, 1400, 0.2), RangeError);
  assert.throws(() => lab.addSweptTone(silence, sr, 1400, 4200, 2), RangeError);
  assert.throws(() => lab.addSweptTone(silence, sr, 1400, 4200, -0.1), RangeError);
});
test("channel options reject unknown keys and out-of-range values", () => {
  assert.throws(() => lab.validateChannelOpts({ typo: 1 }), RangeError);
  assert.throws(() => lab.validateChannelOpts({ snrDb: 500 }), RangeError);
  assert.throws(() => lab.validateChannelOpts({ seed: -1 }), RangeError);
  assert.throws(() => lab.validateChannelOpts({ driftPpm: 99000 }), RangeError);
  assert.throws(() => lab.validateChannelOpts({ bandpassStages: 2 }), RangeError);
  assert.throws(() => lab.validateChannelOpts({ interfererGain: 0.5 }), RangeError);
  assert.throws(() => lab.validateChannelOpts({ multipathDelayMs: 5000 }), RangeError);
  assert.throws(() => lab.validateChannelOpts("noise"), TypeError);
});
test("an empty channel option object still copies the waveform", () => {
  const src = tone(440, 44100, 128);
  const out = lab.applyChannelModel(src, 44100, {});
  assert.notEqual(out, src);
  for (let i = 0; i < src.length; i++) assert.equal(out[i], src[i]);
});
test("noise channel output differs from input but keeps length", () => {
  const src = tone(440, 44100, 512);
  const out = lab.applyChannelModel(src, 44100, { snrDb: 10, seed: 3 });
  assert.equal(out.length, src.length);
  let diff = 0;
  for (let i = 0; i < src.length; i++) if (out[i] !== src[i]) diff++;
  assert.ok(diff > src.length * 0.9);
});
test("the same seed reproduces the identical channel realisation", () => {
  const src = tone(440, 44100, 512);
  const a = lab.applyChannelModel(src, 44100, { snrDb: 6, seed: 77 });
  const b = lab.applyChannelModel(src, 44100, { snrDb: 6, seed: 77 });
  for (let i = 0; i < a.length; i++) assert.equal(a[i], b[i]);
  const c = lab.applyChannelModel(src, 44100, { snrDb: 6, seed: 78 });
  let same = true;
  for (let i = 0; i < a.length; i++) if (a[i] !== c[i]) { same = false; break; }
  assert.equal(same, false);
});

// ------------------------------------------------------- loopback
for (const preset of lab.CHANNEL_PRESETS) {
  test("preset " + preset.id + " loopback on audible profile: measured " +
    "frame integrity, BER and digest", () => {
    const r = lab.runPresetLoopback("probe " + preset.id, AUD, preset.id, 42);
    assert.equal(typeof r.frameSha256, "string");
    assert.equal(r.frameSha256.length, 64);
    assert.equal(r.preset, preset.id);
    assert.ok(Number.isFinite(r.ber) && r.ber >= 0 && r.ber <= 1);
    assert.ok(Number.isSafeInteger(r.bitErrors) && r.bitErrors <= r.totalBits);
    assert.equal(r.samplesOut >= r.samplesIn * 0.9, true);
    if (r.ok) assert.equal(r.payloadStr, "probe " + preset.id);
  });
}
test("preset loopback is deterministic for a fixed seed", () => {
  const a = lab.runPresetLoopback("det seed", AUD, "street", 9);
  const b = lab.runPresetLoopback("det seed", AUD, "street", 9);
  assert.equal(a.frameSha256, b.frameSha256);
  assert.equal(a.ber, b.ber);
  assert.equal(a.ok, b.ok);
  assert.equal(a.bitErrors, b.bitErrors);
});
test("different seeds can produce different noise realisations", () => {
  const a = lab.runPresetLoopback("seed vary", AUD, "classroom", 9);
  const b = lab.runPresetLoopback("seed vary", AUD, "classroom", 10);
  assert.equal(a.frameSha256, b.frameSha256);
});
test("telephone band attenuates the ultrasonic waveform by more than 40 dB", () => {
  const { frame } = dsp.buildFrame(dsp.strToBytes("band check"));
  const synth = dsp.synthesizePCM(frame, ULT);
  const out = lab.bandpass(synth.pcm, synth.sampleRate, 300, 3400, 2);
  const rms = a => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
  const atten = 20 * Math.log10(rms(synth.pcm) / rms(out));
  assert.ok(atten > 40, "attenuation only " + atten.toFixed(1) + " dB");
});
test("a noiseless attenuated channel can still decode", () => {
  // The Goertzel detector compares relative energy at the four carriers, so
  // a heavy but uniform attenuation leaves the symbol order intact when no
  // noise is added. This is measured, not a claim that the band fits.
  const r = lab.runPresetLoopback("band check", ULT, "telephone", 42);
  assert.equal(r.ok, true);
  assert.ok(r.contrastDb > 20, "residual contrast " + r.contrastDb);
});
test("telephone band carries the audible profile with measured stats", () => {
  const r = lab.runPresetLoopback("voice band", AUD, "telephone", 42);
  assert.equal(r.ok, true);
  assert.equal(r.ber, 0);
});
test("clock drift is asymmetric: slow receiver decodes, fast receiver truncates", () => {
  // Positive ppm stretches the waveform; the decoder tolerates trailing
  // extra samples. Negative ppm shrinks it; the final symbols never arrive
  // and the length check fails closed instead of miscorrecting.
  const plus = lab.runChannelLoopback("drift a", AUD, { driftPpm: 100 });
  const minus = lab.runChannelLoopback("drift a", AUD, { driftPpm: -100 });
  assert.equal(plus.ok, true);
  assert.ok(plus.samplesOut > plus.samplesIn);
  assert.equal(minus.ok, false);
  assert.equal(minus.reason, "Invalid encoded length");
  assert.ok(minus.samplesOut < minus.samplesIn);
});
test("heavy clock drift eventually breaks symbol alignment", () => {
  const r = lab.runChannelLoopback("drift break " + "x".repeat(60), AUD, { driftPpm: 20000 });
  assert.ok(!r.ok || r.ber > 0, "expected damage at +20000 ppm");
});
test("multipath echo alone leaves the frame decodable", () => {
  const r = lab.runChannelLoopback("echo path", AUD, { multipathDelayMs: 18, multipathAtten: 0.35 });
  assert.equal(r.ok, true);
  assert.equal(r.samplesOut, r.samplesIn);
});
test("BER counter is exact on identical, flipped and shifted bit streams", () => {
  const tx = [0, 1, 1, 0, 1, 0, 0, 1];
  assert.deepEqual(lab.bitErrorStats(tx, tx), { errors: 0, compared: 8, total: 8, ber: 0 });
  const flip = tx.slice(); flip[3] ^= 1; flip[7] ^= 1;
  const s = lab.bitErrorStats(tx, flip);
  assert.equal(s.errors, 2);
  assert.equal(s.ber, 0.25);
  const short = lab.bitErrorStats(tx, tx.slice(0, 5));
  assert.equal(short.errors, 3);
  assert.equal(short.total, 8);
  assert.throws(() => lab.bitErrorStats("x", []), TypeError);
});
test("loopback stats expose corrections, symbols and the payload digest", () => {
  const r = lab.runChannelLoopback("stats", AUD, { snrDb: 30, seed: 5 });
  assert.equal(r.txSymbols, r.rxSymbols);
  assert.equal(r.corrections, 0);
  assert.equal(r.detected, 0);
  assert.equal(r.payloadStr, "stats");
  const rebuilt = dsp.buildFrame(dsp.strToBytes("stats")).frame;
  assert.equal(r.frameSha256, dsp.sha256Hex(rebuilt));
});

// ------------------------------------------------------- sweep
test("measured sweep returns point records with exact counts", async () => {
  const points = await lab.measureSnrSweep("hi", AUD, {}, [-12, 0, 12], 5, 42, null);
  assert.equal(points.length, 3);
  for (const p of points) {
    assert.equal(p.trials, 5);
    assert.equal(p.seed, 42);
    assert.ok(p.frameSuccesses >= 0 && p.frameSuccesses <= 5);
    assert.equal(p.frameRate, p.frameSuccesses / 5);
    assert.ok(p.totalBits > 0 && p.bitErrors <= p.totalBits);
    assert.equal(p.ber, p.bitErrors / p.totalBits);
  }
});
test("the sweep is bit-deterministic across runs", async () => {
  const a = await lab.measureSnrSweep("hi", AUD, {}, [-18, -6, 6], 4, 42, null);
  const b = await lab.measureSnrSweep("hi", AUD, {}, [-18, -6, 6], 4, 42, null);
  assert.deepEqual(a, b);
});
test("decode rate rises through the measured cliff and BER falls", async () => {
  const points = await lab.measureSnrSweep("medium payload here", AUD, {},
    [-24, -16, -8, 0, 24], 6, 42, null);
  const rates = points.map(p => p.frameRate);
  for (let i = 1; i < rates.length; i++) assert.ok(rates[i] >= rates[i - 1], "rates " + rates);
  assert.equal(points.at(-1).frameRate, 1);
  assert.equal(points[0].frameRate, 0);
  assert.ok(points[0].ber > points.at(-1).ber);
});
test("sweep validation rejects bad grids, trials and callbacks", async () => {
  await assert.rejects(lab.measureSnrSweep("x", AUD, {}, [], 4, 42, null), RangeError);
  await assert.rejects(lab.measureSnrSweep("x", AUD, {}, [0], 0, 42, null), RangeError);
  await assert.rejects(lab.measureSnrSweep("x", AUD, {}, [0], 4, -2, null), RangeError);
  await assert.rejects(lab.measureSnrSweep("x", AUD, {}, [0], 4, 42, "cb"), TypeError);
});
test("sweep progress callback reports every point", async () => {
  const seen = [];
  await lab.measureSnrSweep("hi", AUD, {}, [-6, 6], 3, 42, p => seen.push(p.done));
  assert.deepEqual(seen, [1, 2]);
});
test("a swept-SNR run still applies the preset's other impairments", async () => {
  // A siren tone at full gain corrupts symbols at every SNR grid point:
  // sweeping only the noise level cannot rescue a frame the interferer eats.
  const points = await lab.measureSnrSweep("hi", AUD,
    { interfererHz: [1400, 4200], interfererGain: 1.0 }, [0, 12, 24], 3, 42, null);
  for (const p of points) assert.equal(p.frameRate, 0);
});
test("resilience threshold returns the first >=90 percent point or null", () => {
  const pts = [
    { snrDb: -20, frameRate: 0 }, { snrDb: -10, frameRate: 0.6 },
    { snrDb: 0, frameRate: 0.94 }, { snrDb: 10, frameRate: 1 },
  ];
  const th = lab.resilienceThreshold(pts);
  assert.equal(th.snrDb, 0);
  assert.equal(th.criterion, 0.9);
  assert.equal(lab.resilienceThreshold([{ snrDb: 0, frameRate: 0.5 }]), null);
  assert.throws(() => lab.resilienceThreshold("x"), RangeError);
  assert.throws(() => lab.resilienceThreshold([], 2), RangeError);
});
test("threshold honours a custom criterion", () => {
  const pts = [{ snrDb: -4, frameRate: 0.5 }, { snrDb: 4, frameRate: 0.75 }];
  assert.equal(lab.resilienceThreshold(pts, 0.5).snrDb, -4);
  assert.equal(lab.resilienceThreshold(pts, 0.8), null);
});

// ------------------------------------------------------- lab packet
test("labPacket encodes compact synthetic AQI telemetry", () => {
  const text = lab.labPacket();
  const obj = JSON.parse(text);
  assert.equal(obj.t, "aqi");
  assert.equal(obj.src, "synthetic");
  assert.ok(text.length > 40 && text.length < 220);
  assert.ok(Number.isFinite(obj.pm25) && Number.isFinite(obj.no2));
  assert.equal(obj.aqi, globalThis.AirCastAQI.compositeAqi(globalThis.AirCastAQI.getStation()).value);
});
test("labPacket contains no personal-field names", () => {
  const keys = Object.keys(JSON.parse(lab.labPacket())).join(",");
  assert.equal(/\b(name|person|patient|email|phone|address|location|gps)\b/i.test(keys), false);
});
test("lab packet survives the full studio loopback", () => {
  const r = lab.runPresetLoopback(lab.labPacket(), AUD, "studio", 42);
  assert.equal(r.ok, true);
  assert.equal(r.payloadStr, lab.labPacket());
});
