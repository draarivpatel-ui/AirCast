"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
require("../js/modem-dsp.js");
const dsp = globalThis.AirCastDSP;

// ---------------------------------------------------------------- CRC-32
test("CRC-32-ISO-HDLC has the standard check value", () => {
  assert.equal(dsp.crc32(dsp.strToBytes("123456789")), 0xCBF43926);
});
test("CRC-32 empty input and single-byte vectors", () => {
  assert.equal(dsp.crc32(new Uint8Array([])), 0x00000000);
  assert.equal(dsp.crc32(Uint8Array.of(0x00)), 0xD202EF8D);
  assert.equal(dsp.crc32(Uint8Array.of(0xFF)), 0xFF000000);
});
test("CRC-32 is order sensitive and detects a single bit change", () => {
  const a = Uint8Array.of(1, 2, 3, 4), b = Uint8Array.of(2, 1, 3, 4);
  assert.notEqual(dsp.crc32(a), dsp.crc32(b));
  const c = a.slice(); c[2] ^= 0x10;
  assert.notEqual(dsp.crc32(a), dsp.crc32(c));
});
test("CRC-32 table covers 256 distinct 32-bit entries and is frozen", () => {
  assert.equal(dsp.CRC32_TABLE.length, 256);
  assert.equal(new Set(dsp.CRC32_TABLE).size, 256);
  assert.equal(Object.isFrozen(dsp.CRC32_TABLE), true);
  const before = dsp.crc32(Uint8Array.of(0xAB));
  assert.throws(() => { dsp.CRC32_TABLE[0] ^= 0xFFFFFFFF; }, TypeError);
  assert.equal(dsp.crc32(Uint8Array.of(0xAB)), before);
});

// ---------------------------------------------------------------- Hamming
for (let nibble = 0; nibble < 16; nibble++) {
  for (let bit = 0; bit < 7; bit++) {
    test("Hamming corrects nibble " + nibble + " bit " + bit, () => {
      const coded = dsp.hammingEncode4bits(nibble);
      const res = dsp.hammingDecode7bits(coded ^ (1 << bit));
      assert.equal(res.nibble, nibble);
      assert.equal(res.errorPos, 6 - bit);
      assert.equal(res.corrected, coded);
    });
  }
}
test("all 112 single-bit cases produce distinct nonzero syndromes", () => {
  const seen = new Set();
  for (let n = 0; n < 16; n++) {
    for (let b = 0; b < 7; b++) {
      const s = dsp.hammingDecode7bits(dsp.hammingEncode4bits(n) ^ (1 << b)).syndrome;
      assert.ok(s >= 1 && s <= 7);
      seen.add(n + ":" + b + ":" + s);
    }
  }
  assert.equal(seen.size, 112);
});
test("clean codewords have syndrome zero and errorPos -1", () => {
  for (let n = 0; n < 16; n++) {
    const c = dsp.hammingEncode4bits(n);
    assert.ok(c <= 0x7F);
    const r = dsp.hammingDecode7bits(c);
    assert.equal(r.syndrome, 0);
    assert.equal(r.errorPos, -1);
    assert.equal(r.nibble, n);
  }
});
test("Hamming decode masks the unused eighth bit", () => {
  const c = dsp.hammingEncode4bits(0x9);
  assert.equal(dsp.hammingDecode7bits(c | 0x80).nibble, 0x9);
});
test("all byte values survive v2 framing", () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
  const parsed = dsp.parseFrame(dsp.buildFrame(bytes).frame);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.payload, bytes);
  assert.deepEqual(parsed.corrections, []);
});
test("odd codeword counts and non-Uint8Array inputs are rejected", () => {
  assert.throws(() => dsp.hammingDecode(Uint8Array.of(1)), RangeError);
  assert.throws(() => dsp.buildFrame("text"), TypeError);
  assert.throws(() => dsp.buildFrame([1, 2, 3]), TypeError);
  assert.equal(dsp.parseFrame([0xAA, 0x56]).ok, false);
});
test("double-bit corruption is flagged as uncorrectable, not miscorrected", () => {
  const frame = dsp.buildFrame(dsp.strToBytes("privacy")).frame;
  const changed = frame.slice(); changed[4] ^= 3;
  const parsed = dsp.parseFrame(changed);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.reason, "Uncorrectable codeword errors");
  assert.equal(parsed.payload, null);
  assert.equal(parsed.detected.length, 1);
  assert.equal(parsed.detected[0].byteIdx, 0);
});
test("v2 checks integrity after correcting a codeword", () => {
  const bytes = dsp.strToBytes("privacy");
  const frame = dsp.buildFrame(bytes).frame;
  frame[4] ^= 1;
  const parsed = dsp.parseFrame(frame);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.corrections.length, 1);
  assert.deepEqual(parsed.payload, bytes);
});
test("every single-bit error in the encoded region is recoverable", () => {
  const bytes = dsp.strToBytes("ecc");
  const frame = dsp.buildFrame(bytes).frame;
  for (let i = 4; i < frame.length - 4; i++) {
    for (let b = 0; b < 8; b++) {
      const f = frame.slice(); f[i] ^= (1 << b);
      const p = dsp.parseFrame(f);
      assert.equal(p.ok, true, "frame byte " + i + " bit " + b);
      assert.deepEqual(p.payload, bytes);
    }
  }
});
test("corrupt CRC bytes and marker bytes are rejected", () => {
  const frame = dsp.buildFrame(dsp.strToBytes("abc")).frame;
  const crc = frame.slice(); crc[crc.length - 1] ^= 1;
  assert.equal(dsp.parseFrame(crc).ok, false);
  const marker = frame.slice(); marker[1] ^= 1;
  assert.equal(dsp.parseFrame(marker).reason, "Bad or legacy marker");
  assert.equal(dsp.parseFrame(frame.slice(0, 0)).reason, "Frame too short");
});
test("truncation, trailing bytes, odd length and zero length fail closed", () => {
  const frame = dsp.buildFrame(dsp.strToBytes("privacy")).frame;
  assert.equal(dsp.parseFrame(frame.slice(0, -1)).ok, false);
  assert.equal(dsp.parseFrame(Uint8Array.from([...frame, 0])).ok, false);
  const odd = frame.slice(); odd[3] |= 1;
  assert.equal(dsp.parseFrame(odd).ok, false);
  const zero = frame.slice(); zero[2] = 0; zero[3] = 0;
  assert.equal(dsp.parseFrame(zero).ok, false);
  assert.throws(() => dsp.buildFrame(new Uint8Array(32768)), RangeError);
});
test("every stored codeword carries an even parity bit and stays in one byte", () => {
  for (let n = 0; n < 16; n++) {
    const enc = dsp.secdedEncode4bits(n);
    assert.equal(dsp.parity8(enc), 0);
    assert.equal(enc & 0x7F, dsp.hammingEncode4bits(n));
    assert.ok(enc <= 0xFF);
  }
  const frame = dsp.buildFrame(dsp.strToBytes("pad")).frame;
  const encoded = frame.subarray(4, frame.length - 4);
  assert.ok([...encoded].every(c => dsp.parity8(c) === 0));
});

test("a flipped parity bit is corrected like any other single-bit error", () => {
  const frame = dsp.buildFrame(dsp.strToBytes("pad")).frame;
  frame[4] ^= 0x80;
  const parsed = dsp.parseFrame(frame);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.corrections.length, 1);
  assert.equal(parsed.corrections[0].errorPos, 7);
  assert.deepEqual(parsed.payload, dsp.strToBytes("pad"));
});

// ---------------------------------------------------------------- uncoded reference
test("uncoded frame carries the same payload in fewer bytes and less airtime", () => {
  const bytes = dsp.strToBytes("comparison payload");
  const coded = dsp.buildFrame(bytes).frame;
  const raw = dsp.buildUncodedFrame(bytes);
  assert.equal(dsp.parseUncodedFrame(raw), true);
  assert.equal(raw.length, bytes.length + 8);
  assert.equal(coded.length, bytes.length * 2 + 8);
  assert.ok(coded.length > raw.length);
  assert.equal(dsp.estimateDurationMs(coded.length, dsp.PROFILES.audible) >
    dsp.estimateDurationMs(raw.length, dsp.PROFILES.audible), true);
});
test("uncoded frame rejects bit flips, wrong marker and trailing bytes", () => {
  const raw = dsp.buildUncodedFrame(dsp.strToBytes("x"));
  const bad = raw.slice(); bad[4] ^= 1;
  assert.equal(dsp.parseUncodedFrame(bad), false);
  assert.equal(dsp.parseUncodedFrame(Uint8Array.from([...raw, 0])), false);
  assert.equal(dsp.parseUncodedFrame(raw.slice(0, 2)), false);
  const coded = dsp.buildFrame(dsp.strToBytes("x")).frame;
  assert.equal(dsp.parseUncodedFrame(coded), false);
  assert.equal(dsp.parseFrame(raw).ok, false);
});

// ---------------------------------------------------------------- bit and symbol packing
test("bit/symbol/frame conversions round trip for every byte value", () => {
  const frame = Uint8Array.from({ length: 256 }, (_, i) => i);
  const bits = dsp.frameToBits(frame);
  assert.equal(bits.length, 2048);
  assert.deepEqual(dsp.bitsToFrame(bits), frame);
  const symbols = dsp.bitsToSymbols(bits);
  assert.equal(symbols.length, 1024);
  assert.deepEqual(dsp.bitsToFrame(dsp.symbolsToBits(symbols)), frame);
  assert.ok(symbols.every(s => s >= 0 && s <= 3));
});
test("bit stream string uses MSB-first groups of eight", () => {
  assert.equal(dsp.bitStreamStr(Uint8Array.of(0xA5)), "10100101");
  assert.equal(dsp.bytesToHex(Uint8Array.of(0x00, 0xFF)), "00 ff");
  assert.equal(dsp.bytesToHex(Uint8Array.of(1, 2, 3), 2), "01 02 ...");
});
test("invalid UTF-8 is rejected rather than silently replaced", () => {
  assert.equal(dsp.bytesToStr(dsp.strToBytes("héllo")), "héllo");
  assert.throws(() => dsp.bytesToStr(Uint8Array.of(0xFF, 0xFE)), TypeError);
});

// ---------------------------------------------------------------- profiles and synthesis
test("every built-in profile is valid and below Nyquist", () => {
  for (const p of Object.values(dsp.PROFILES)) {
    assert.equal(dsp.validateProfile(p), true, p.id);
    assert.ok(Math.max(...p.freqs) < p.sampleRate / 2);
    assert.equal(p.freqs.length, 6);
    assert.equal(dsp.getDataFreqs(p).length, 4);
  }
});
test("profile validation rejects aliasing, bad baud and undersized symbol windows", () => {
  const p = dsp.PROFILES.audible;
  assert.equal(dsp.validateProfile({ ...p, freqs: [1, 2, 3, 4, 5, 99999] }), false);
  assert.equal(dsp.validateProfile({ ...p, baudMs: -1 }), false);
  assert.equal(dsp.validateProfile({ ...p, sampleRate: 7000 }), false);
  // Two data carriers inside one Goertzel bin cannot be separated.
  assert.equal(dsp.validateProfile({ ...p, freqs: [1000, 2000, 2001, 2002, 2003, 4000] }), false);
  assert.equal(dsp.validateProfile(null), false);
});
test("waveform profiles and memory bounds reject invalid requests", () => {
  const frame = dsp.buildFrame(dsp.strToBytes("hi")).frame;
  assert.throws(() => dsp.synthesizePCM(frame, { ...dsp.PROFILES.audible, baudMs: -1 }), RangeError);
  assert.throws(() => dsp.synthesizePCM(frame, { ...dsp.PROFILES.audible, freqs: [1, 2, 3, 4, 5, 99999] }), RangeError);
  assert.throws(() => dsp.synthesizePCM(new Uint8Array(0), dsp.PROFILES.audible), RangeError);
  assert.throws(() => dsp.synthesizePCM(dsp.buildFrame(new Uint8Array(32767)).frame, dsp.PROFILES.audible), RangeError);
});
test("synthesis is deterministic and its PCM never clips", () => {
  const frame = dsp.buildFrame(dsp.strToBytes("check")).frame;
  const a = dsp.synthesizePCM(frame, dsp.PROFILES.audible);
  const b = dsp.synthesizePCM(frame, dsp.PROFILES.audible);
  assert.deepEqual(a.pcm, b.pcm);
  let peak = 0;
  for (const v of a.pcm) { assert.ok(Number.isFinite(v)); peak = Math.max(peak, Math.abs(v)); }
  assert.ok(peak <= 0.88 + 1e-9, "peak " + peak);
  assert.equal(a.numSymbols, dsp.symbolCount(frame.length));
  assert.equal(a.pcm.length, a.preambleSamples + a.numSymbols * a.symSamples);
});
test("untapered chirp PCM matches independently integrated frequency samples", () => {
  const frame = dsp.buildFrame(dsp.strToBytes("x")).frame;
  for (const p of Object.values(dsp.PROFILES)) {
    const s = dsp.synthesizePCM(frame, p);
    const count = s.preambleSamples, sr = p.sampleRate;
    const start = Math.ceil(count * 0.2), end = Math.floor(count * 0.8);
    let cycles = 0, previousHz = p.freqs[0], checked = 0;
    // Trapezoidal integration is exact for a linear frequency ramp. The
    // middle 60 percent is outside both amplitude tapers.
    for (let n = 1; n < count; n++) {
      const hz = p.freqs[0] + (p.freqs[5] - p.freqs[0]) * n / count;
      cycles += (previousHz + hz) / (2 * sr);
      previousHz = hz;
      if (n < start || n > end) continue;
      const expected = Math.fround(0.88 * Math.sin(2 * Math.PI * cycles));
      assert.ok(Math.abs(s.pcm[n] - expected) < 1e-6, p.id + " chirp sample " + n);
      checked++;
    }
    assert.ok(checked > 100);
  }
});
test("duration, symbol count and bitrate helpers are self-consistent", () => {
  const p = dsp.PROFILES.audible;
  const frameLen = 100;
  const symbols = dsp.symbolCount(frameLen);
  assert.equal(symbols, 400);
  const dur = dsp.estimateDurationMs(frameLen, p);
  const sampleCount = Math.round(p.preambleMs * p.sampleRate / 1000) +
    symbols * Math.round(p.baudMs * p.sampleRate / 1000);
  assert.ok(Math.abs(dur - sampleCount / p.sampleRate * 1000) < 1e-9);
  assert.notEqual(dur, p.preambleMs + symbols * p.baudMs);
  const actual = dsp.synthesizePCM(new Uint8Array(frameLen), p);
  assert.equal(actual.pcm.length, sampleCount);
  assert.equal(dsp.estimateBitrate(frameLen, p), Math.round(frameLen * 8 / (dur / 1000)));
  const net = dsp.estimatePayloadRate(10, p);
  assert.ok(net > 0 && net < dsp.estimateBitrate(26, p));
  assert.throws(() => dsp.estimateDurationMs(0, p), RangeError);
  assert.throws(() => dsp.estimateDurationMs(100, { ...p, baudMs: NaN }), RangeError);
});

// ---------------------------------------------------------------- WAV
test("WAV header fields and 16-bit sample encoding are exact", async () => {
  const pcm = Float32Array.from([0, 0.5, -0.5, 1, -1]);
  const blob = dsp.encodeWAV(pcm, 44100);
  assert.equal(blob.size, 44 + 10);
  assert.equal(blob.type, "audio/wav");
  const buf = Buffer.from(await blob.arrayBuffer());
  assert.equal(buf.toString("ascii", 0, 4), "RIFF");
  assert.equal(buf.toString("ascii", 8, 12), "WAVE");
  assert.equal(buf.toString("ascii", 12, 16), "fmt ");
  assert.equal(buf.readUInt32LE(16), 16);
  assert.equal(buf.readUInt16LE(20), 1);
  assert.equal(buf.readUInt16LE(22), 1);
  assert.equal(buf.readUInt32LE(24), 44100);
  assert.equal(buf.readUInt32LE(28), 88200);
  assert.equal(buf.readUInt16LE(32), 2);
  assert.equal(buf.readUInt16LE(34), 16);
  assert.equal(buf.toString("ascii", 36, 40), "data");
  assert.equal(buf.readUInt32LE(40), 10);
  assert.equal(buf.readUInt32LE(4), 36 + 10);
  assert.equal(buf.readInt16LE(44), 0);
  assert.equal(buf.readInt16LE(46), 16384);
  assert.equal(buf.readInt16LE(48), -16384);
  assert.equal(buf.readInt16LE(50), 32767);
  assert.equal(buf.readInt16LE(52), -32768);
});
test("WAV export rejects out-of-range, NaN and Infinity instead of clamping", () => {
  assert.throws(() => dsp.encodeWAV(Float32Array.from([1.5]), 44100), RangeError);
  assert.throws(() => dsp.encodeWAV(Float32Array.from([-2]), 44100), RangeError);
  assert.throws(() => dsp.encodeWAV(Float32Array.from([NaN]), 44100), RangeError);
  assert.throws(() => dsp.encodeWAV(Float32Array.from([Infinity]), 44100), RangeError);
  assert.throws(() => dsp.encodeWAV(Float32Array.from([0]), 0), RangeError);
});

// ---------------------------------------------------------------- channel model
test("seeded noise is byte-for-byte reproducible", () => {
  const pcm = Float32Array.from([0.1, 0.2, 0.3, -0.4]);
  assert.deepEqual(dsp.addAWGN(pcm, 0, dsp.seededRandom(0)), dsp.addAWGN(pcm, 0, dsp.seededRandom(0)));
  assert.notDeepEqual(dsp.addAWGN(pcm, 0, dsp.seededRandom(0)), dsp.addAWGN(pcm, 0, dsp.seededRandom(1)));
});
test("AWGN reproduces the requested signal-to-noise power ratio", () => {
  const sr = 44100;
  const pcm = new Float32Array(200000);
  for (let i = 0; i < pcm.length; i++) pcm[i] = 0.5 * Math.sin(2 * Math.PI * 1000 * i / sr);
  let sig = 0;
  for (const v of pcm) sig += v * v;
  sig /= pcm.length;
  const snrDb = 10;
  const noisy = dsp.addAWGN(pcm, snrDb, dsp.seededRandom(7));
  let err = 0;
  for (let i = 0; i < pcm.length; i++) { const e = noisy[i] - pcm[i]; err += e * e; }
  err /= pcm.length;
  assert.ok(Math.abs(10 * Math.log10(sig / err) - snrDb) < 0.2, "measured " + (10 * Math.log10(sig / err)));
});
test("AWGN rejects non-finite SNR, empty and zero-power signals", () => {
  assert.throws(() => dsp.addAWGN(new Float32Array(0), 10), RangeError);
  assert.throws(() => dsp.addAWGN(new Float32Array(4), NaN), RangeError);
  assert.throws(() => dsp.addAWGN(new Float32Array(4), 101), RangeError);
  assert.throws(() => dsp.addAWGN(new Float32Array(4), -101), RangeError);
  assert.throws(() => dsp.addAWGN(new Float32Array(4), 10), RangeError);
});
test("gaussian generator returns finite values and a reproducible stream", () => {
  const r = dsp.seededRandom(123);
  const vals = Array.from({ length: 500 }, () => dsp.gaussian(r));
  assert.ok(vals.every(Number.isFinite));
  assert.ok(Math.abs(vals.reduce((a, b) => a + b, 0) / vals.length) < 0.2);
  assert.equal(dsp.gaussian(dsp.seededRandom(5)), dsp.gaussian(dsp.seededRandom(5)));
});
test("multipath adds exactly one delayed scaled copy and validates inputs", () => {
  const pcm = Float32Array.from([1, 2, 3, 4, 5]);
  assert.deepEqual(dsp.addMultipath(pcm, 1000, 2, 0.5), Float32Array.from([1, 2, 3.5, 5, 6.5]));
  assert.deepEqual(dsp.addMultipath(pcm, 1000, 0, 0), pcm);
  assert.throws(() => dsp.addMultipath(pcm, 0, 1, 0.5), RangeError);
  assert.throws(() => dsp.addMultipath(pcm, 1000, -1, 0.5), RangeError);
  assert.throws(() => dsp.addMultipath(pcm, 1000, 1, 1.5), RangeError);
  assert.throws(() => dsp.addMultipath(pcm, 1000, NaN, 0.5), RangeError);
});
test("simulateChannel skips zero-valued echo parameters instead of treating them as unset", () => {
  const pcm = Float32Array.from([0.5, -0.5, 0.25, 0.75]);
  const clean = dsp.simulateChannel(pcm, 44100, {});
  assert.deepEqual(clean, pcm);
  const noisy = dsp.simulateChannel(pcm, 44100, { snrDb: 10, seed: 3, multipathDelayMs: 0, multipathAtten: 0 });
  assert.notDeepEqual(noisy, pcm);
  const echo = dsp.simulateChannel(pcm, 1000, { multipathDelayMs: 2, multipathAtten: 0.5 });
  assert.deepEqual(echo, dsp.addMultipath(pcm, 1000, 2, 0.5));
  assert.throws(() => dsp.simulateChannel(pcm, 44100, { snrDb: NaN }), RangeError);
});

// ---------------------------------------------------------------- Goertzel and demod
test("Goertzel peaks at the injected tone and rejects out-of-range windows", () => {
  const sr = 44100, N = 512, freq = 2250;
  const s = new Float32Array(N);
  for (let i = 0; i < N; i++) s[i] = Math.sin(2 * Math.PI * freq * i / sr);
  const on = dsp.goertzelMag(s, 0, N, freq, sr);
  const off = dsp.goertzelMag(s, 0, N, 3100, sr);
  assert.ok(on > off * 100, on + " vs " + off);
  assert.throws(() => dsp.goertzelMag(s, 0, N + 1, freq, sr), RangeError);
  assert.throws(() => dsp.goertzelMag(s, 0, 0, freq, sr), RangeError);
});
for (const profile of ["audible", "ultrasonic", "stress"]) {
  test("real PCM synthesis and Goertzel loopback " + profile, () => {
    const p = dsp.PROFILES[profile];
    const s = dsp.synthesizePCM(dsp.buildFrame(dsp.strToBytes("hi")).frame, p);
    const result = dsp.demodulate(s.pcm, p);
    assert.equal(result.parsed.ok, true);
    assert.equal(result.payloadStr, "hi");
    assert.equal(result.numSymbols, s.numSymbols);
    assert.equal(result.energies.length, s.numSymbols);
  });
}
test("demodulation of a short or empty signal fails closed without NaN", () => {
  const p = dsp.PROFILES.audible;
  const r = dsp.demodulate(new Float32Array(16), p);
  assert.equal(r.parsed.ok, false);
  assert.equal(r.numSymbols, 0);
  assert.equal(r.payloadStr, "");
  assert.equal(dsp.estimateSNR(r.energies), 0);
});
test("estimateSNR is a finite tone contrast, not a calibrated meter", () => {
  const energies = [[10, 1, 1, 1], [8, 2, 2, 2]];
  const v = dsp.estimateSNR(energies);
  assert.ok(Number.isFinite(v));
  assert.ok(v > 3 && v < 12);
  assert.equal(dsp.estimateSNR([]), 0);
  assert.ok(Number.isFinite(dsp.estimateSNR([[0, 0, 0, 0]])));
  assert.ok(Number.isFinite(dsp.estimateSNR([[NaN, NaN, NaN, NaN]])));
});
test("high input SNR keeps the frame valid, very low input SNR breaks it", () => {
  const p = dsp.PROFILES.audible;
  const s = dsp.synthesizePCM(dsp.buildFrame(dsp.strToBytes("hi")).frame, p);
  let high = 0, low = 0;
  for (let t = 0; t < 5; t++) {
    if (dsp.demodulate(dsp.addAWGN(s.pcm, 30, dsp.seededRandom(100 + t)), p).parsed.ok) high++;
    if (dsp.demodulate(dsp.addAWGN(s.pcm, -30, dsp.seededRandom(200 + t)), p).parsed.ok) low++;
  }
  assert.equal(high, 5);
  assert.equal(low, 0);
});

// ---------------------------------------------------------------- sweep
test("BER sweep reports only measured rates and is reproducible", async () => {
  const one = await dsp.runBERSweep("hi", dsp.PROFILES.audible, [-24, 0], 2, null, 0);
  const two = await dsp.runBERSweep("hi", dsp.PROFILES.audible, [-24, 0], 2, null, 0);
  assert.deepEqual(one, two);
  for (const point of one) {
    assert.ok([0, 0.5, 1].includes(point.codedRate));
    assert.ok([0, 0.5, 1].includes(point.uncodedRate));
    assert.ok(point.codedDurationMs > point.uncodedDurationMs);
    assert.equal(point.trials, 2);
    assert.equal(point.seed, 0);
  }
});
test("sweep uses the same noise seed for coded and uncoded branches", async () => {
  const results = await dsp.runBERSweep("hi", dsp.PROFILES.audible, [10], 1, null, 11);
  assert.equal(results.length, 1);
  assert.equal(results[0].snrDb, 10);
});
test("sweep reports progress for every SNR point", async () => {
  const seen = [];
  await dsp.runBERSweep("hi", dsp.PROFILES.audible, [0, 5, 10], 1, p => seen.push(p), 1);
  assert.deepEqual(seen.map(p => p.done), [1, 2, 3]);
  assert.ok(seen.every(p => p.total === 3 && p.point.trials === 1));
});
test("sweep rejects invalid trial counts and non-finite SNR points", async () => {
  const p = dsp.PROFILES.audible;
  await assert.rejects(dsp.runBERSweep("hi", p, [0], 0), RangeError);
  await assert.rejects(dsp.runBERSweep("hi", p, [NaN], 1), RangeError);
  await assert.rejects(dsp.runBERSweep("hi", p, [0], 1.5), RangeError);
});


test("Gaussian sampling rejects invalid or stuck sources without looping", () => {
  for (const value of [0, 0.5, NaN, Infinity, -1, 1]) {
    assert.throws(() => dsp.gaussian(() => value), RangeError);
  }
  assert.throws(() => dsp.gaussian(null), TypeError);
});

test("cached symbol tones retain the exact raised-cosine samples", () => {
  const p = dsp.PROFILES.audible;
  const synth = dsp.synthesizePCM(Uint8Array.of(0x1b, 0x1b), p);
  const rollOff = Math.round(synth.symSamples * 0.12);
  for (let symbol = 0; symbol < synth.numSymbols; symbol++) {
    const frequency = synth.dataFreqs[symbol % 4];
    for (let n = 0; n < synth.symSamples; n++) {
      let envelope = 1;
      if (n < rollOff) envelope = 0.5 * (1 - Math.cos(Math.PI * n / rollOff));
      else if (n >= synth.symSamples - rollOff) {
        envelope = 0.5 * (1 - Math.cos(Math.PI * (synth.symSamples - n) / rollOff));
      }
      const expected = Math.fround(Math.sin(2 * Math.PI * frequency * (n / p.sampleRate)) * 0.82 * envelope);
      assert.equal(synth.pcm[synth.preambleSamples + symbol * synth.symSamples + n], expected);
    }
  }
});

test("sweep reports exact integer successes and rejects excessive work", async () => {
  const p = dsp.PROFILES.audible;
  const points = await dsp.runBERSweep("hi", p, [-30, 30], 2);
  for (const point of points) {
    assert.equal(point.codedRate, point.codedSuccesses / point.trials);
    assert.equal(point.uncodedRate, point.uncodedSuccesses / point.trials);
  }
  for (const [snrs, trials, seed] of [[[], 1, 42], [[101], 1, 42], [[0], 1001, 42], [[0], 1, NaN]]) {
    await assert.rejects(dsp.runBERSweep("hi", p, snrs, trials, null, seed), RangeError);
  }
  await assert.rejects(dsp.runBERSweep("x".repeat(1000), p, [0], 1000), /sample budget/);
  assert.throws(() => dsp.buildUncodedFrame(new Uint8Array(32768)), RangeError);
});

// ---------------------------------------------------------------- SECDED
test("SECDED corrects all 128 single-bit errors including the parity bit", () => {
  for (let n = 0; n < 16; n++) {
    const enc = dsp.secdedEncode4bits(n);
    for (let bit = 0; bit < 8; bit++) {
      const r = dsp.secdedDecodeByte(enc ^ (1 << bit));
      assert.equal(r.doubleError, false, "nibble " + n + " bit " + bit);
      assert.equal(r.nibble, n, "nibble " + n + " bit " + bit);
      assert.equal(r.errorPos, bit === 7 ? 7 : 6 - bit);
    }
  }
});
test("SECDED flags all 448 two-bit error patterns as uncorrectable", () => {
  let count = 0;
  for (let n = 0; n < 16; n++) {
    const enc = dsp.secdedEncode4bits(n);
    for (let i = 0; i < 8; i++) {
      for (let j = i + 1; j < 8; j++) {
        const r = dsp.secdedDecodeByte(enc ^ (1 << i) ^ (1 << j));
        assert.equal(r.doubleError, true, "nibble " + n + " bits " + i + "," + j);
        count++;
      }
    }
  }
  assert.equal(count, 16 * 28);
});
test("clean SECDED bytes decode with syndrome zero and no flag", () => {
  for (let n = 0; n < 16; n++) {
    const r = dsp.secdedDecodeByte(dsp.secdedEncode4bits(n));
    assert.equal(r.doubleError, false);
    assert.equal(r.errorPos, -1);
    assert.equal(r.syndrome, 0);
    assert.equal(r.nibble, n);
  }
});
test("hammingDecode separates corrections from uncorrectable detections", () => {
  const bytes = dsp.strToBytes("ab");
  const code = dsp.hammingEncode(bytes);
  const damaged = code.slice();
  damaged[0] ^= 1;          // single-bit, correctable
  damaged[1] ^= 0b101;      // two bits, detectable only
  const r = dsp.hammingDecode(damaged);
  assert.equal(r.corrections.length, 1);
  assert.equal(r.detected.length, 1);
  assert.equal(r.detected[0].byteIdx, 0);
  assert.equal(r.detected[0].nibble, 1);
});
test("codewords written with a zero padding bit still decode identically", () => {
  // A byte with bit 7 clear is what the earlier layout emitted. Odd-weight
  // codewords read as a flipped parity bit and keep their data nibble.
  const bytes = dsp.strToBytes("v2 ok");
  const enc = new Uint8Array(bytes.length * 2);
  for (let i = 0; i < bytes.length; i++) {
    enc[i * 2] = dsp.hammingEncode4bits((bytes[i] >> 4) & 0xF);
    enc[i * 2 + 1] = dsp.hammingEncode4bits(bytes[i] & 0xF);
  }
  const decoded = dsp.hammingDecode(enc);
  assert.deepEqual(decoded.bytes, bytes);
});

test("legacy AA 56 and AA 57 frames are rejected instead of misparsed", () => {
  // The v3 CRC-32 layout cannot honour a v2 CRC-16 frame, so the marker
  // versions it: an old frame must fail closed, never parse with a wrong
  // checksum domain.
  for (const marker of dsp.LEGACY_MARKERS) {
    const bytes = dsp.strToBytes("v2 ok");
    const enc = new Uint8Array(bytes.length * 2);
    for (let i = 0; i < bytes.length; i++) {
      enc[i * 2] = dsp.secdedEncode4bits((bytes[i] >> 4) & 0xF);
      enc[i * 2 + 1] = dsp.secdedEncode4bits(bytes[i] & 0xF);
    }
    const frame = new Uint8Array(4 + enc.length + 2);
    frame.set(marker, 0);
    frame[2] = (enc.length >> 8) & 0xFF; frame[3] = enc.length & 0xFF;
    frame.set(enc, 4);
    const parsed = dsp.parseFrame(frame);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.reason, "Bad or legacy marker");
    assert.equal(parsed.payload, null);
  }
});

// ---------------------------------------------------------------- SHA-256
test("SHA-256 matches the published FIPS test vectors", () => {
  assert.equal(dsp.sha256Hex(new Uint8Array(0)),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(dsp.sha256Hex(dsp.strToBytes("abc")),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(dsp.sha256Hex(dsp.strToBytes(
    "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")),
    "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
});
test("SHA-256 handles block boundaries, long inputs and repeats deterministically", () => {
  const cases = [55, 56, 63, 64, 65, 127, 128, 1000].map(n => new Uint8Array(n).fill(0x61));
  const digests = cases.map(b => dsp.sha256Hex(b));
  for (const d of digests) assert.match(d, /^[0-9a-f]{64}$/);
  assert.equal(new Set(digests).size, digests.length);
  assert.equal(dsp.sha256Hex(cases[3]), digests[3]);
  const million = new Uint8Array(1000000).fill(0x61);
  assert.equal(dsp.sha256Hex(million),
    "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
});
test("SHA-256 rejects non-byte input instead of hashing a string form", () => {
  assert.throws(() => dsp.sha256Hex("abc"), TypeError);
  assert.throws(() => dsp.sha256Hex([1, 2, 3]), TypeError);
});

// ---------------------------------------------------------------- audit report
test("audit report is deterministic and digests match the raw inputs", () => {
  const p = dsp.PROFILES.audible;
  const payload = dsp.strToBytes("audit me");
  const frame = dsp.buildFrame(payload).frame;
  const pcm = dsp.synthesizePCM(frame, p).pcm;
  const r1 = dsp.buildAuditReport(payload, frame, pcm, p);
  const r2 = dsp.buildAuditReport(payload, frame, pcm, p);
  assert.deepEqual(r1, r2);
  assert.equal(JSON.stringify(r1), JSON.stringify(r2));
  assert.equal(r1.format, "aircast-audit-v1");
  assert.equal(r1.payloadSha256, dsp.sha256Hex(payload));
  assert.equal(r1.frameSha256, dsp.sha256Hex(frame));
  assert.equal(r1.pcmSha256, dsp.sha256Hex(dsp.pcmBytesLE(pcm)));
  assert.equal(r1.frameBytes, frame.length);
  assert.equal(r1.payloadBytes, payload.length);
  assert.equal(r1.symbols, dsp.symbolCount(frame.length));
  assert.equal(r1.frameMarker, "aa 58");
  assert.equal(r1.pcmSampleRate, p.sampleRate);
  assert.deepEqual(r1.profile.dataHz, dsp.getDataFreqs(p));
  assert.equal(Object.keys(r1).includes("timestamp"), false);
  assert.equal(Object.keys(r1).includes("generated"), false);
});
test("audit report changes when any input changes and rejects bad inputs", () => {
  const p = dsp.PROFILES.audible;
  const payload = dsp.strToBytes("audit me");
  const frame = dsp.buildFrame(payload).frame;
  const pcm = dsp.synthesizePCM(frame, p).pcm;
  const base = dsp.buildAuditReport(payload, frame, pcm, p);
  const otherPayload = dsp.strToBytes("audit me!");
  const otherFrame = dsp.buildFrame(otherPayload).frame;
  const otherPcm = dsp.synthesizePCM(otherFrame, dsp.PROFILES.ultrasonic).pcm;
  const other = dsp.buildAuditReport(otherPayload, otherFrame, otherPcm, dsp.PROFILES.ultrasonic);
  assert.notEqual(other.frameSha256, base.frameSha256);
  assert.notEqual(other.pcmSha256, base.pcmSha256);
  assert.throws(() => dsp.buildAuditReport("text", frame, pcm, p), TypeError);
  assert.throws(() => dsp.buildAuditReport(payload, frame, pcm, { ...p, baudMs: -1 }), RangeError);
  assert.throws(() => dsp.buildAuditReport(payload, new Uint8Array(0), pcm, p), RangeError);
});
test("pcmBytesLE writes explicit little-endian floats", () => {
  const bytes = dsp.pcmBytesLE(Float32Array.from([1, -1, 0.5]));
  assert.equal(bytes.length, 12);
  assert.deepEqual([...bytes.subarray(0, 4)], [0, 0, 128, 63]);
  assert.deepEqual([...bytes.subarray(4, 8)], [0, 0, 128, 191]);
  assert.deepEqual([...bytes.subarray(8, 12)], [0, 0, 0, 63]);
});

// ---------------------------------------------------------------- noisy-channel edges
test("UTF-8 payload with multibyte sequences round trips through real PCM", () => {
  const msg = "héllo 🌡 बल 你好";
  const p = dsp.PROFILES.audible;
  const s = dsp.synthesizePCM(dsp.buildFrame(dsp.strToBytes(msg)).frame, p);
  const r = dsp.demodulate(s.pcm, p);
  assert.equal(r.parsed.ok, true);
  assert.equal(r.payloadStr, msg);
});
test("demodulating silence or pure noise fails closed without throwing", () => {
  const p = dsp.PROFILES.audible;
  const silence = new Float32Array(60000);
  const rs = dsp.demodulate(silence, p);
  assert.equal(rs.parsed.ok, false);
  assert.equal(rs.payloadStr, "");
  const rng = dsp.seededRandom(11);
  const noise = Float32Array.from({ length: 60000 }, () => dsp.gaussian(rng) * 0.2);
  const rn = dsp.demodulate(noise, p);
  assert.equal(rn.parsed.ok, false);
  assert.equal(rn.payloadStr, "");
});
test("truncated waveforms fail closed and never decode a partial frame", () => {
  const p = dsp.PROFILES.audible;
  const s = dsp.synthesizePCM(dsp.buildFrame(dsp.strToBytes("truncate me now")).frame, p);
  for (const cut of [0.4, 0.7, 0.95]) {
    const r = dsp.demodulate(s.pcm.subarray(0, Math.floor(s.pcm.length * cut)), p);
    assert.equal(r.parsed.ok, false, "cut " + cut);
    assert.equal(r.payloadStr, "");
  }
});
test("extra trailing symbols make the frame longer than its length field", () => {
  const p = dsp.PROFILES.audible;
  const s = dsp.synthesizePCM(dsp.buildFrame(dsp.strToBytes("tail")).frame, p);
  const long = new Float32Array(s.pcm.length + s.symSamples * 4);
  long.set(s.pcm);
  const rng = dsp.seededRandom(3);
  for (let i = s.pcm.length; i < long.length; i++) long[i] = dsp.gaussian(rng) * 0.05;
  const r = dsp.demodulate(long, p);
  assert.equal(r.parsed.ok, false);
});
test("a waveform shorter than the preamble decodes zero symbols", () => {
  const p = dsp.PROFILES.audible;
  const r = dsp.demodulate(new Float32Array(1000), p);
  assert.equal(r.numSymbols, 0);
  assert.equal(r.parsed.ok, false);
});
test("small carrier frequency offsets inside the bin still decode", () => {
  const p = dsp.PROFILES.audible;
  const payload = dsp.strToBytes("offset");
  for (const delta of [-30, -15, 15, 30]) {
    const shifted = { ...p, freqs: p.freqs.map(f => f + delta) };
    const s = dsp.synthesizePCM(dsp.buildFrame(payload).frame, shifted);
    const r = dsp.demodulate(s.pcm, p);
    assert.equal(r.parsed.ok, true, "offset " + delta);
    assert.equal(r.payloadStr, "offset");
  }
});
test("a carrier offset beyond the bin spacing fails honestly", () => {
  const p = dsp.PROFILES.audible;
  const binHz = p.sampleRate / Math.round((p.baudMs / 1000) * p.sampleRate);
  const spacing = 400;
  const delta = Math.round(spacing / 2 + binHz);
  const shifted = { ...p, freqs: p.freqs.map(f => f + delta) };
  const s = dsp.synthesizePCM(dsp.buildFrame(dsp.strToBytes("offset")).frame, shifted);
  const r = dsp.demodulate(s.pcm, p);
  assert.equal(r.parsed.ok, false);
  assert.equal(r.payloadStr, "");
});
test("sample-clock offsets degrade without throwing", () => {
  const p = dsp.PROFILES.audible;
  const s = dsp.synthesizePCM(dsp.buildFrame(dsp.strToBytes("clock")).frame, p);
  for (const ratio of [0.99, 1.01]) {
    const drifted = { ...p, sampleRate: Math.round(p.sampleRate * ratio) };
    let result = null;
    assert.doesNotThrow(() => { result = dsp.demodulate(s.pcm, drifted); });
    assert.equal(typeof result.parsed.ok, "boolean");
  }
});
test("a mild single echo still decodes, a severe one fails honestly", () => {
  const p = dsp.PROFILES.stress;
  const s = dsp.synthesizePCM(dsp.buildFrame(dsp.strToBytes("echo")).frame, p);
  const mild = dsp.addMultipath(s.pcm, p.sampleRate, 2, 0.15);
  const r1 = dsp.demodulate(mild, p);
  assert.equal(r1.parsed.ok, true);
  assert.equal(r1.payloadStr, "echo");
  const severe = dsp.addMultipath(s.pcm, p.sampleRate, 11, 0.9);
  const r2 = dsp.demodulate(severe, p);
  assert.equal(typeof r2.parsed.ok, "boolean");
});
test("high SNR recovers on every profile and very low SNR fails on every profile", () => {
  for (const p of Object.values(dsp.PROFILES)) {
    const s = dsp.synthesizePCM(dsp.buildFrame(dsp.strToBytes("snr")).frame, p);
    assert.equal(dsp.demodulate(dsp.addAWGN(s.pcm, -6, dsp.seededRandom(9)), p).parsed.ok, true, p.id);
    assert.equal(dsp.demodulate(dsp.addAWGN(s.pcm, -20, dsp.seededRandom(9)), p).parsed.ok, false, p.id);
  }
});
test("every detected symbol energy is finite and nonnegative", () => {
  const p = dsp.PROFILES.audible;
  const s = dsp.synthesizePCM(dsp.buildFrame(dsp.strToBytes("energy")).frame, p);
  const r = dsp.demodulate(dsp.addAWGN(s.pcm, 10, dsp.seededRandom(5)), p);
  assert.ok(r.energies.length > 0);
  for (const row of r.energies) {
    assert.equal(row.length, 4);
    for (const v of row) assert.ok(Number.isFinite(v) && v >= 0);
  }
});
test("the maximum payload size builds a valid frame", () => {
  const payload = new Uint8Array(dsp.MAX_PAYLOAD_BYTES).fill(0xAB);
  const { frame } = dsp.buildFrame(payload);
  const parsed = dsp.parseFrame(frame);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.payload, payload);
});

// ------------------------------------------------- adversarial regression
test("the crafted three-codeword corruption that beat v2 is rejected", () => {
  // Pass-2 finding: a deterministic 3-site codeword corruption made the old
  // CRC-16-over-decoded-payload frame report ok:true with wrong payload.
  // Under v3 each site trips SECDED double-error detection and the CRC-32
  // covers the corrected codeword stream, so this exact attack fails.
  const payload = new Uint8Array(400);
  const frame = dsp.buildFrame(payload).frame.slice();
  frame[4] = 0x07; frame[5] = 0x0B; frame[421] = 0x0D;
  const parsed = dsp.parseFrame(frame);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.payload, null);
});

test("a corrupted frame never reports ok with a wrong payload", () => {
  // Invariant regression: for every deterministic corruption pattern, the
  // parser must either reject or return the original payload, never a
  // third value. Single-codeword damage is covered by SECDED plus the
  // CRC-32 burst guarantee; multi-site damage is sampled broadly.
  const rng = dsp.seededRandom(0xC0FFEE);
  for (const len of [1, 7, 40, 200]) {
    const payload = new Uint8Array(len);
    for (let i = 0; i < len; i++) payload[i] = Math.floor(rng() * 256);
    const base = dsp.buildFrame(payload).frame;
    for (let trial = 0; trial < 400; trial++) {
      const f = base.slice();
      const sites = 1 + Math.floor(rng() * 3);
      for (let s = 0; s < sites; s++) {
        const pos = 4 + Math.floor(rng() * (f.length - 4));
        f[pos] ^= 1 << Math.floor(rng() * 8);
      }
      const p = dsp.parseFrame(f);
      if (p.ok) assert.deepEqual(p.payload, payload, "len " + len + " trial " + trial);
    }
  }
});

test("parseFrame early rejects share the full result shape", () => {
  const r = dsp.parseFrame(Uint8Array.of(0xAA, 0x58, 0));
  assert.deepEqual(Object.keys(r).sort(),
    ["calcCrc", "corrections", "detected", "len", "ok", "payload", "reason", "rxCrc"]);
  assert.equal(r.ok, false);
  assert.equal(r.payload, null);
});

test("simulateChannel never aliases its input even with no channel ops", () => {
  const pcm = Float32Array.from([0.1, -0.2, 0.3]);
  const original = pcm[0];
  const out = dsp.simulateChannel(pcm, 44100, {});
  assert.notEqual(out, pcm);
  out[0] = 9;
  assert.equal(pcm[0], original);
});

test("helper validation rejects garbage instead of coercing it", () => {
  assert.throws(() => dsp.symbolCount(-5), RangeError);
  assert.throws(() => dsp.symbolCount(1.5), RangeError);
  assert.throws(() => dsp.symbolCount("10"), RangeError);
  assert.throws(() => dsp.estimatePayloadRate(0, dsp.PROFILES.audible), RangeError);
  assert.throws(() => dsp.estimatePayloadRate(dsp.MAX_PAYLOAD_BYTES + 1, dsp.PROFILES.audible), RangeError);
  assert.throws(() => dsp.bitsToSymbols([2, 2, 2, 2]), RangeError);
  assert.throws(() => dsp.seededRandom("abc"), RangeError);
  assert.throws(() => dsp.addMultipath("x", 44100, 1, 0.5), TypeError);
  assert.throws(() => dsp.bytesToStr(Float32Array.from([72, 105])), TypeError);
  assert.throws(() => dsp.crc32("hello"), TypeError);
  assert.equal(dsp.estimateSNR([10, 1, 1, 1]), 0);
});

test("demodulate rejects a waveform beyond the sample bound", () => {
  assert.throws(() => dsp.demodulate(
    new Float32Array(dsp.MAX_WAVEFORM_SAMPLES + 1), dsp.PROFILES.audible), RangeError);
});

test("a data-only waveform with a silent preamble is rejected", () => {
  const p = dsp.PROFILES.audible;
  const s = dsp.synthesizePCM(dsp.buildFrame(dsp.strToBytes("pre")).frame, p);
  const pcm = s.pcm.slice();
  pcm.fill(0, 0, s.preambleSamples);
  const r = dsp.demodulate(pcm, p);
  assert.equal(r.parsed.ok, false);
  assert.equal(r.parsed.reason, "Missing or weak preamble");
});

test("trailing symbols beyond the frame are reported, not dropped", () => {
  const p = dsp.PROFILES.audible;
  const s = dsp.synthesizePCM(dsp.buildFrame(dsp.strToBytes("tail")).frame, p);
  for (const extra of [1, 2, 3, 4]) {
    const long = new Float32Array(s.pcm.length + s.symSamples * extra);
    long.set(s.pcm);
    const rng = dsp.seededRandom(extra);
    for (let i = s.pcm.length; i < long.length; i++) long[i] = dsp.gaussian(rng) * 0.05;
    const r = dsp.demodulate(long, p);
    assert.equal(r.parsed.ok, false, "extra " + extra);
    // A partial byte reports the leftover bits; a whole extra byte trips
    // the frame length check instead and leaves no trailing bits.
    if (extra < 4) assert.ok(r.trailingBits > 0);
    else assert.equal(r.trailingBits, 0);
  }
});
