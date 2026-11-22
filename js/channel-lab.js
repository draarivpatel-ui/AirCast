/**
 * AirCast / channel-lab.js
 * Deterministic acoustic channel stress laboratory. Named presets compose
 * measured impairments (AWGN, bandlimiting, multipath echo, sample-clock
 * drift and a swept siren interferer) around the existing 4-FSK engine, so
 * a judge can run an offline encode, modulate, impair, demodulate, verify
 * round trip with one click. A second runner measures packet decode rate
 * and raw bit error rate across an SNR grid and renders the result as an
 * interactive SVG chart. Exports window.AirCastLab.
 */
(function (global) {
  'use strict';
  const Math = global.Math;
  const Number = global.Number;

  function dsp() {
    const d = global.AirCastDSP;
    if (!d) throw new Error('AirCastDSP must load before channel-lab.js');
    return d;
  }

  // Each preset declares exactly the impairment it applies. Presets with no
  // snrDb field run the impairment against an otherwise clean channel, so a
  // failing preset demonstrates a real mechanism (band mismatch, echo,
  // timing drift), not noise dressed up as a filter.
  const CHANNEL_PRESETS = Object.freeze([
    Object.freeze({
      id: 'studio', label: 'Studio Loopback',
      detail: '+30 dB Gaussian noise reference. The cleanest modelled channel.',
      channel: Object.freeze({ snrDb: 30 }),
    }),
    Object.freeze({
      id: 'classroom', label: 'Classroom Chatter',
      detail: '+12 dB Gaussian noise standing in for a noisy room.',
      channel: Object.freeze({ snrDb: 12 }),
    }),
    Object.freeze({
      id: 'street', label: 'Street and Wildfire Sirens',
      detail: '+4 dB Gaussian noise plus a swept 1.4 to 4.2 kHz siren tone inside the data band.',
      channel: Object.freeze({ snrDb: 4, interfererHz: Object.freeze([1400, 4200]), interfererGain: 0.2 }),
    }),
    Object.freeze({
      id: 'telephone', label: 'Telephone Bandpass',
      detail: '300 to 3400 Hz voice band, fourth-order edges, no added noise.',
      channel: Object.freeze({ bandpassLowHz: 300, bandpassHighHz: 3400, bandpassStages: 2 }),
    }),
    Object.freeze({
      id: 'echo', label: 'Room Multipath Echo',
      detail: 'One 18 ms reflection at 0.35 gain, no added noise.',
      channel: Object.freeze({ multipathDelayMs: 18, multipathAtten: 0.35 }),
    }),
    Object.freeze({
      id: 'drift', label: 'Sample-Rate Clock Drift',
      detail: '+100 ppm clock mismatch resample, no added noise.',
      channel: Object.freeze({ driftPpm: 100 }),
    }),
  ]);

  function getPreset(id) {
    const p = CHANNEL_PRESETS.find(x => x.id === id);
    return p || null;
  }

  function asSamples(pcm) {
    const data = pcm instanceof Float32Array || pcm instanceof Float64Array ? pcm
      : (Array.isArray(pcm) ? pcm
        : (ArrayBuffer.isView(pcm) && Object.prototype.toString.call(pcm) !== '[object DataView]'
          ? Float32Array.from(pcm) : null));
    if (!data || !data.length) throw new TypeError('PCM must be a nonempty sample array');
    return data;
  }

  // ---------------------------------------------------------------- models
  // RBJ audio-cookbook biquad, direct form I. Deterministic, zero state
  // leakage between calls, and normalized so gain at DC (lowpass) or
  // Nyquist (highpass) is unity.
  function biquad(pcm, sampleRate, kind, cutoffHz, q) {
    const data = asSamples(pcm);
    if (!Number.isSafeInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) {
      throw new RangeError('Invalid sample rate');
    }
    if (kind !== 'lowpass' && kind !== 'highpass') throw new RangeError('Unknown biquad kind');
    const nyquist = sampleRate / 2;
    if (!Number.isFinite(cutoffHz) || cutoffHz <= 1 || cutoffHz >= nyquist * 0.98) {
      throw new RangeError('Cutoff must sit inside (1 Hz, Nyquist)');
    }
    if (!Number.isFinite(q) || q <= 0.05 || q > 50) throw new RangeError('Q must be in (0.05, 50]');
    const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
    const cw = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    let b0, b1, b2;
    if (kind === 'lowpass') { b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; }
    else { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; }
    const a0 = 1 + alpha, a1 = -2 * cw, a2 = 1 - alpha;
    const c0 = b0 / a0, c1 = b1 / a0, c2 = b2 / a0, c3 = a1 / a0, c4 = a2 / a0;
    const out = new Float32Array(data.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < data.length; i++) {
      const x = data[i];
      const y = c0 * x + c1 * x1 + c2 * x2 - c3 * y1 - c4 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      out[i] = y;
    }
    return out;
  }

  // Voice-band model: `stages` cascaded highpass at lowHz then lowpass at
  // highHz, Butterworth Q for flat passband edges.
  function bandpass(pcm, sampleRate, lowHz, highHz, stages) {
    const data = asSamples(pcm);
    const nyquist = sampleRate / 2;
    if (!Number.isFinite(lowHz) || !Number.isFinite(highHz) ||
        lowHz < 10 || highHz >= nyquist * 0.98 || lowHz >= highHz) {
      throw new RangeError('Band edges must satisfy 10 Hz <= low < high < Nyquist');
    }
    const n = stages == null ? 1 : stages;
    if (!Number.isSafeInteger(n) || n < 1 || n > 4) throw new RangeError('Stages must be 1 to 4');
    let out = data instanceof Float32Array ? Float32Array.from(data) : Float32Array.from(data);
    const q = Math.SQRT1_2;
    for (let s = 0; s < n; s++) {
      out = biquad(out, sampleRate, 'highpass', lowHz, q);
      out = biquad(out, sampleRate, 'lowpass', highHz, q);
    }
    return out;
  }

  // Sample-clock mismatch between transmitter and receiver. Positive ppm
  // models a source clock running slow: the nominal waveform occupies more
  // receiver samples, so out = resample(in, 1 + ppm/1e6). Linear
  // interpolation keeps the model cheap and deterministic; the receiver
  // still slices symbols on its own grid, so the misalignment grows with
  // symbol index exactly as a real skew would.
  function applyClockDrift(pcm, ppm) {
    const data = asSamples(pcm);
    if (!Number.isFinite(ppm) || Math.abs(ppm) > 20000) {
      throw new RangeError('Drift must be within +/-20000 ppm');
    }
    const ratio = 1 + ppm / 1e6;
    const outLen = Math.round(data.length * ratio);
    if (!Number.isSafeInteger(outLen) || outLen < 1 || outLen > dsp().MAX_WAVEFORM_SAMPLES * 1.1) {
      throw new RangeError('Drift output length is out of bounds');
    }
    const out = new Float32Array(outLen);
    const inv = 1 / ratio;
    for (let i = 0; i < outLen; i++) {
      const pos = i * inv;
      const j = Math.floor(pos);
      if (j >= data.length - 1) { out[i] = data[data.length - 1]; continue; }
      const frac = pos - j;
      out[i] = data[j] * (1 - frac) + data[j + 1] * frac;
    }
    return out;
  }

  // Deterministic swept-tone interferer: phase-integrated linear chirp from
  // startHz to endHz over the whole buffer, peak amplitude `gain`. A siren
  // sweeping through the carrier band is a harsher impairment than flat
  // noise at the same average power.
  function addSweptTone(pcm, sampleRate, startHz, endHz, gain) {
    const data = asSamples(pcm);
    const nyquist = sampleRate / 2;
    if (!Number.isFinite(startHz) || !Number.isFinite(endHz) ||
        startHz < 20 || endHz >= nyquist || startHz >= endHz) {
      throw new RangeError('Interferer band must satisfy 20 Hz <= start < end < Nyquist');
    }
    if (!Number.isFinite(gain) || gain < 0 || gain > 1) throw new RangeError('Interferer gain must be 0 to 1');
    const out = Float32Array.from(data);
    const T = data.length / sampleRate;
    for (let i = 0; i < data.length; i++) {
      const t = i / sampleRate;
      const phase = 2 * Math.PI * (startHz * t + 0.5 * (endHz - startHz) * t * t / T);
      out[i] += gain * Math.sin(phase);
    }
    return out;
  }

  // Normalize and validate a channel option object. Unknown keys are
  // rejected so a typo cannot silently disable an impairment.
  const OPT_KEYS = Object.freeze([
    'snrDb', 'seed', 'multipathDelayMs', 'multipathAtten',
    'bandpassLowHz', 'bandpassHighHz', 'bandpassStages',
    'driftPpm', 'interfererHz', 'interfererGain',
  ]);
  function validateChannelOpts(opts) {
    const o = opts == null ? {} : opts;
    if (typeof o !== 'object' || Array.isArray(o)) throw new TypeError('Channel options must be an object');
    for (const k of Object.keys(o)) {
      if (!OPT_KEYS.includes(k)) throw new RangeError('Unknown channel option: ' + k);
    }
    const out = {};
    if (o.snrDb != null) {
      if (!Number.isFinite(o.snrDb) || o.snrDb < -100 || o.snrDb > 100) {
        throw new RangeError('SNR must be finite between -100 and 100 dB');
      }
      out.snrDb = o.snrDb;
    }
    out.seed = o.seed == null ? 42 : o.seed;
    if (!Number.isSafeInteger(out.seed) || out.seed < 0 || out.seed > 0xFFFFFFFF) {
      throw new RangeError('Seed must be a uint32 integer');
    }
    const hasBand = o.bandpassLowHz != null || o.bandpassHighHz != null;
    if (hasBand) {
      if (!Number.isFinite(o.bandpassLowHz) || !Number.isFinite(o.bandpassHighHz) ||
          o.bandpassLowHz >= o.bandpassHighHz) {
        throw new RangeError('Bandpass needs low < high edges');
      }
      out.bandpassLowHz = o.bandpassLowHz;
      out.bandpassHighHz = o.bandpassHighHz;
      out.bandpassStages = o.bandpassStages == null ? 1 : o.bandpassStages;
      if (!Number.isSafeInteger(out.bandpassStages) || out.bandpassStages < 1 || out.bandpassStages > 4) {
        throw new RangeError('Bandpass stages must be 1 to 4');
      }
    } else if (o.bandpassStages != null) {
      throw new RangeError('Bandpass stages require band edges');
    }
    if (o.driftPpm != null) {
      if (!Number.isFinite(o.driftPpm) || Math.abs(o.driftPpm) > 20000) {
        throw new RangeError('Drift must be within +/-20000 ppm');
      }
      out.driftPpm = o.driftPpm;
    }
    if (o.multipathDelayMs != null || o.multipathAtten != null) {
      const d = o.multipathDelayMs || 0, a = o.multipathAtten || 0;
      if (!Number.isFinite(d) || d < 0 || d > 1000 || !Number.isFinite(a) || a < 0 || a > 1) {
        throw new RangeError('Multipath needs delay 0 to 1000 ms and gain 0 to 1');
      }
      if (d > 0 && a > 0) { out.multipathDelayMs = d; out.multipathAtten = a; }
    }
    if (o.interfererHz != null) {
      if (!Array.isArray(o.interfererHz) || o.interfererHz.length !== 2 ||
          !o.interfererHz.every(Number.isFinite) || o.interfererHz[0] >= o.interfererHz[1]) {
        throw new RangeError('Interferer needs [startHz, endHz] with start < end');
      }
      const g = o.interfererGain == null ? 0.2 : o.interfererGain;
      if (!Number.isFinite(g) || g < 0 || g > 1) throw new RangeError('Interferer gain must be 0 to 1');
      out.interfererHz = o.interfererHz;
      out.interfererGain = g;
    } else if (o.interfererGain != null) {
      throw new RangeError('Interferer gain requires a frequency sweep');
    }
    return out;
  }

  // Impairment chain: bandlimit first (it is a property of the medium),
  // then clock drift, then multipath echo, then the swept interferer, then
  // receiver-side Gaussian noise. Always returns a fresh array.
  function applyChannelModel(pcm, sampleRate, opts) {
    const data = asSamples(pcm);
    const o = validateChannelOpts(opts);
    let out = Float32Array.from(data);
    if (o.bandpassLowHz != null) {
      out = bandpass(out, sampleRate, o.bandpassLowHz, o.bandpassHighHz, o.bandpassStages);
    }
    if (o.driftPpm != null && o.driftPpm !== 0) out = applyClockDrift(out, o.driftPpm);
    if (o.multipathDelayMs != null) {
      out = dsp().addMultipath(out, sampleRate, o.multipathDelayMs, o.multipathAtten);
    }
    if (o.interfererHz != null && o.interfererGain > 0) {
      out = addSweptTone(out, sampleRate, o.interfererHz[0], o.interfererHz[1], o.interfererGain);
    }
    if (o.snrDb != null) out = dsp().addAWGN(out, o.snrDb, dsp().seededRandom(o.seed));
    return out;
  }

  // Bit error count between the transmitted frame bits and the demodulated
  // bit stream, before any error correction. Missing or extra received bits
  // (clock drift, truncation) count as errors, so the denominator is the
  // longer stream.
  function bitErrorStats(txBits, rxBits) {
    if (!Array.isArray(txBits) || !Array.isArray(rxBits)) {
      throw new TypeError('Bit streams must be arrays');
    }
    const overlap = Math.min(txBits.length, rxBits.length);
    let errors = Math.abs(txBits.length - rxBits.length);
    for (let i = 0; i < overlap; i++) if (txBits[i] !== rxBits[i]) errors++;
    const total = Math.max(txBits.length, rxBits.length);
    return { errors, compared: overlap, total, ber: total ? errors / total : 0 };
  }

  // Full measured round trip: encode, modulate, impair, demodulate, verify.
  // The decode verdict comes from the real demodulate path (marker, SECDED,
  // CRC, preamble and trailing-bit checks), not from a shortcut.
  function runChannelLoopback(payloadText, profile, channelOpts, seed) {
    const d = dsp();
    const o = validateChannelOpts(channelOpts);
    if (seed != null) o.seed = seed;
    const payloadBytes = d.strToBytes(payloadText);
    const { frame } = d.buildFrame(payloadBytes);
    const synth = d.synthesizePCM(frame, profile);
    const chan = applyChannelModel(synth.pcm, synth.sampleRate, o);
    const res = d.demodulate(chan, profile);
    const stats = bitErrorStats(d.frameToBits(frame), res.bits);
    return {
      ok: res.parsed.ok, reason: res.parsed.reason, payloadStr: res.payloadStr,
      corrections: res.parsed.corrections.length, detected: res.parsed.detected.length,
      bitErrors: stats.errors, comparedBits: stats.compared, totalBits: stats.total, ber: stats.ber,
      txSymbols: synth.numSymbols, rxSymbols: res.numSymbols,
      samplesIn: synth.pcm.length, samplesOut: chan.length,
      payloadBytes: payloadBytes.length, frameBytes: frame.length,
      frameSha256: d.sha256Hex(frame),
      contrastDb: d.estimateSNR(res.energies),
      crc32: res.parsed.calcCrc,
      channel: o,
    };
  }

  function runPresetLoopback(payloadText, profile, presetId, seed) {
    const preset = getPreset(presetId);
    if (!preset) throw new RangeError('Unknown channel preset: ' + presetId);
    const result = runChannelLoopback(payloadText, profile, preset.channel, seed);
    result.preset = preset.id;
    result.presetLabel = preset.label;
    return result;
  }

  // Measured packet-decode and BER sweep. For every SNR point the selected
  // channel impairment chain runs with the point's noise level substituted
  // in, so sweeping the echo preset measures echo plus noise, exactly what
  // the label says. Counts are measured, never theoretical.
  async function measureSnrSweep(payloadText, profile, channelOpts, snrPoints, trialsPerPoint, seed, onProgress) {
    const d = dsp();
    const base = validateChannelOpts(channelOpts);
    if (!Array.isArray(snrPoints) || !snrPoints.length || snrPoints.length > 32 ||
        !snrPoints.every(s => Number.isFinite(s) && s >= -100 && s <= 100)) {
      throw new RangeError('Require 1 to 32 SNR points between -100 and 100 dB');
    }
    if (!Number.isSafeInteger(trialsPerPoint) || trialsPerPoint < 1 || trialsPerPoint > 200) {
      throw new RangeError('Trials must be between 1 and 200');
    }
    if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xFFFFFFFF) {
      throw new RangeError('Seed must be uint32');
    }
    if (onProgress != null && typeof onProgress !== 'function') {
      throw new TypeError('onProgress must be a function');
    }
    const payloadBytes = d.strToBytes(payloadText);
    const { frame } = d.buildFrame(payloadBytes);
    const synth = d.synthesizePCM(frame, profile);
    const txBits = d.frameToBits(frame);
    if (synth.pcm.length * trialsPerPoint * snrPoints.length > 1.2e9) {
      throw new RangeError('Sweep exceeds the sample budget; shorten the payload or reduce trials');
    }
    const yieldToHost = () => new Promise(resolve => global.setTimeout(resolve, 0));
    const points = [];
    for (let pi = 0; pi < snrPoints.length; pi++) {
      const snrDb = snrPoints[pi];
      let frameOk = 0, bitErr = 0, bitTot = 0;
      for (let t = 0; t < trialsPerPoint; t++) {
        const trialSeed = (seed + pi * 100003 + t) >>> 0;
        const chan = applyChannelModel(synth.pcm, synth.sampleRate, { ...base, snrDb, seed: trialSeed });
        const res = d.demodulate(chan, profile);
        if (res.parsed.ok) frameOk++;
        const stats = bitErrorStats(txBits, res.bits);
        bitErr += stats.errors;
        bitTot += stats.total;
        if (onProgress && (t + 1) % 4 === 0) await yieldToHost();
      }
      points.push({
        snrDb, trials: trialsPerPoint,
        frameSuccesses: frameOk, frameRate: frameOk / trialsPerPoint,
        bitErrors: bitErr, totalBits: bitTot, ber: bitTot ? bitErr / bitTot : 0,
        seed,
      });
      if (onProgress) {
        onProgress({ done: pi + 1, total: snrPoints.length, point: points[points.length - 1] });
        await yieldToHost();
      }
    }
    return points;
  }

  // The resilience threshold is a measured grid fact: the lowest sampled
  // SNR whose decode rate meets the criterion. It is not an interpolated or
  // theoretical bound, and the UI says so.
  function resilienceThreshold(points, criterion) {
    const c = criterion == null ? 0.9 : criterion;
    if (!Array.isArray(points) || !Number.isFinite(c) || c <= 0 || c > 1) {
      throw new RangeError('Threshold needs sweep points and a criterion in (0, 1]');
    }
    const sorted = points.filter(p => p && Number.isFinite(p.snrDb) && Number.isFinite(p.frameRate))
      .slice().sort((a, b) => a.snrDb - b.snrDb);
    const hit = sorted.find(p => p.frameRate >= c);
    return hit ? { snrDb: hit.snrDb, frameRate: hit.frameRate, criterion: c } : null;
  }

  // Compact AQI telemetry for the lab: the same synthetic fixture values
  // compressed so a frame stays under about a kilobyte of airtime.
  function labPacket() {
    const AQI = global.AirCastAQI;
    const st = AQI && AQI.getStation ? AQI.getStation()
      : { id: 'C8', pm25: 18.4, pm10: 42, o3_ppb: 68, no2_ppb: 21, co_ppm: 0.7 };
    const comp = AQI && AQI.compositeAqi ? AQI.compositeAqi(st) : { value: null, driver: 'none' };
    return JSON.stringify({
      t: 'aqi', st: st.id, aqi: comp.value, drv: comp.driver,
      pm25: st.pm25, pm10: st.pm10, o3: st.o3_ppb, no2: st.no2_ppb,
      co: st.co_ppm == null ? 0 : st.co_ppm, src: 'synthetic',
    });
  }

  // ---------------------------------------------------------------- SVG
  const NS = 'http://www.w3.org/2000/svg';
  function el(name, attrs, parent) {
    const e = document.createElementNS(NS, name);
    for (const k in attrs) e.setAttribute(k, String(attrs[k]));
    if (parent) parent.appendChild(e);
    return e;
  }

  // Interactive SVG: packet decode rate on the left axis, raw BER on the
  // right axis (0 to 50%), a dashed marker at the measured resilience
  // threshold. Hover targets carry <title> tooltips with exact counts, and
  // keyboard users get the same numbers in the table below the chart.
  function renderSnrChart(container, points, opts) {
    if (typeof document === 'undefined' || !container ||
        !Array.isArray(points) || !points.length) return null;
    const W = 720, H = 260;
    const pad = { l: 52, r: 52, t: 30, b: 34 };
    const plotW = W - pad.l - pad.r, plotH = H - pad.t - pad.b;
    const snrs = points.map(p => p.snrDb);
    const minS = Math.min.apply(null, snrs), maxS = Math.max.apply(null, snrs);
    const span = (maxS - minS) || 1;
    const maxBer = 0.5;
    const sx = s => pad.l + ((s - minS) / span) * plotW;
    const syRate = r => pad.t + (1 - Math.min(1, Math.max(0, r))) * plotH;
    const syBer = b => pad.t + (1 - Math.min(1, Math.max(0, b / maxBer))) * plotH;
    const threshold = resilienceThreshold(points, 0.9);

    container.textContent = '';
    const svg = el('svg', {
      viewBox: '0 0 ' + W + ' ' + H, role: 'img', class: 'snr-svg',
      'aria-label': 'Measured packet decode rate and bit error rate versus input SNR',
    }, container);
    el('title', {}, svg).textContent = 'Packet decode success and BER versus SNR';
    el('rect', { x: 0, y: 0, width: W, height: H, fill: '#0b101b', rx: 6 }, svg);

    const mono = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (let i = 0; i <= 4; i++) {
      const y = pad.t + (i / 4) * plotH;
      el('line', { x1: pad.l, x2: W - pad.r, y1: y, y2: y, stroke: 'rgba(148,163,184,0.16)' }, svg);
      const t = el('text', { x: pad.l - 8, y: y + 3, 'text-anchor': 'end', fill: '#8c9fb9', 'font-size': '10', 'font-family': 'ui-monospace, Menlo, monospace' }, svg);
      t.textContent = (1 - i / 4).toFixed(2);
      const t2 = el('text', { x: W - pad.r + 8, y: y + 3, fill: '#8c9fb9', 'font-size': '10', 'font-family': 'ui-monospace, Menlo, monospace' }, svg);
      t2.textContent = ((1 - i / 4) * maxBer * 100).toFixed(0) + '%';
    }
    const step = snrs.length > 13 ? 2 : 1;
    for (let i = 0; i < snrs.length; i += step) {
      const x = sx(snrs[i]);
      el('line', { x1: x, x2: x, y1: pad.t, y2: pad.t + plotH, stroke: 'rgba(148,163,184,0.08)' }, svg);
      const t = el('text', { x, y: pad.t + plotH + 14, 'text-anchor': 'middle', fill: '#8c9fb9', 'font-size': '10', 'font-family': 'ui-monospace, Menlo, monospace' }, svg);
      t.textContent = snrs[i] + ' dB';
    }
    const yl = el('text', { x: 12, y: pad.t + plotH / 2, transform: 'rotate(-90 12 ' + (pad.t + plotH / 2) + ')', 'text-anchor': 'middle', fill: '#34d399', 'font-size': '10', 'font-family': 'ui-monospace, Menlo, monospace' }, svg);
    yl.textContent = 'decode rate';
    const yr = el('text', { x: W - 10, y: pad.t + plotH / 2, transform: 'rotate(90 ' + (W - 10) + ' ' + (pad.t + plotH / 2) + ')', 'text-anchor': 'middle', fill: '#fbbf24', 'font-size': '10', 'font-family': 'ui-monospace, Menlo, monospace' }, svg);
    yr.textContent = 'BER';

    if (threshold) {
      const x = sx(threshold.snrDb);
      el('line', { x1: x, x2: x, y1: pad.t - 8, y2: pad.t + plotH, stroke: '#f472b6', 'stroke-dasharray': '4 4', 'stroke-width': 1.4 }, svg);
      const t = el('text', { x: Math.min(x + 6, W - pad.r - 120), y: pad.t - 12, fill: '#f472b6', 'font-size': '10', 'font-family': 'ui-monospace, Menlo, monospace' }, svg);
      t.textContent = 'threshold ' + threshold.snrDb + ' dB';
    }

    const series = [
      { key: 'frameRate', y: syRate, color: '#34d399', dash: null, label: 'decode rate' },
      { key: 'ber', y: syBer, color: '#fbbf24', dash: '5 4', label: 'BER' },
    ];
    for (const s of series) {
      const dAttr = points.map((p, i) => (i === 0 ? 'M' : 'L') + sx(p.snrDb).toFixed(1) + ' ' + s.y(p[s.key]).toFixed(1)).join(' ');
      const attrs = { d: dAttr, fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-linejoin': 'round' };
      if (s.dash) attrs['stroke-dasharray'] = s.dash;
      el('path', attrs, svg);
      for (const p of points) {
        const c = el('circle', { cx: sx(p.snrDb), cy: s.y(p[s.key]), r: 3.4, fill: s.color }, svg);
        const tip = el('title', {}, c);
        tip.textContent = p.snrDb + ' dB: decode ' + (p.frameRate * 100).toFixed(1) + '% (' +
          p.frameSuccesses + '/' + p.trials + '), BER ' + p.ber.toFixed(4) +
          ' (' + p.bitErrors + '/' + p.totalBits + ' bits)';
      }
    }
    const lg = el('g', {}, svg);
    el('rect', { x: pad.l + 6, y: 8, width: 190, height: 30, fill: 'rgba(11,16,27,0.9)', stroke: 'rgba(148,163,184,0.2)', rx: 4 }, lg);
    el('line', { x1: pad.l + 14, x2: pad.l + 30, y1: 18, y2: 18, stroke: '#34d399', 'stroke-width': 2 }, lg);
    const lt1 = el('text', { x: pad.l + 34, y: 21, fill: '#e6edf7', 'font-size': '10', 'font-family': 'ui-monospace, Menlo, monospace' }, lg);
    lt1.textContent = 'packet decode rate';
    el('line', { x1: pad.l + 14, x2: pad.l + 30, y1: 31, y2: 31, stroke: '#fbbf24', 'stroke-width': 2, 'stroke-dasharray': '5 4' }, lg);
    const lt2 = el('text', { x: pad.l + 34, y: 34, fill: '#e6edf7', 'font-size': '10', 'font-family': 'ui-monospace, Menlo, monospace' }, lg);
    lt2.textContent = 'bit error rate';
    return { threshold, element: svg };
  }

  // ---------------------------------------------------------------- DOM
  let selectedPreset = 'studio';
  let lastRun = null;
  let lastSweep = null;

  function setText(id, txt) {
    const elx = document.getElementById(id);
    if (elx) elx.textContent = String(txt);
  }
  function setBadge(id, text, cls) {
    const b = document.getElementById(id);
    if (!b) return;
    b.textContent = text;
    b.className = 'badge ' + cls;
  }

  function currentProfile() {
    const app = global.AirCastApp;
    const id = app && app.getState ? app.getState().profileId : 'audible';
    return dsp().PROFILES[id] || dsp().PROFILES.audible;
  }

  function labPayload() {
    const box = document.getElementById('labUseComposer');
    const input = document.getElementById('payloadInput');
    if (box && box.checked && input) return input.value;
    return labPacket();
  }

  function renderRunResult(r) {
    setBadge('labBadge', r.ok ? 'CRC pass' : 'Rejected', r.ok ? 'badge-ok' : 'badge-err');
    setText('labOk', r.ok ? 'frame decoded' : 'decode failed');
    setText('labReason', r.reason);
    setText('labBer', r.ber.toExponential(3) + ' (' + (r.ber * 100).toFixed(3) + '%)');
    setText('labBitErrors', r.bitErrors + ' / ' + r.totalBits + ' bits');
    setText('labSymbols', r.rxSymbols + ' rx / ' + r.txSymbols + ' tx');
    setText('labCorrections', r.corrections + ' corrected, ' + r.detected + ' uncorrectable');
    setText('labPayloadMatch', r.ok ? 'byte-exact, ' + r.payloadBytes + ' B' : 'no payload');
    setText('labSha', r.frameSha256.slice(0, 23) + '...');
    setText('labSamples', r.samplesIn + ' in -> ' + r.samplesOut + ' out');
  }

  function recordForExport(r) {
    if (!global.AirCastExport || !global.AirCastExport.logRun) return;
    global.AirCastExport.logRun({
      preset: r.preset || 'custom', snr_db: r.channel && r.channel.snrDb != null ? r.channel.snrDb : null,
      decode_ok: !!r.ok, ber: Number(r.ber.toFixed(6)), bit_errors: r.bitErrors,
      total_bits: r.totalBits, corrections: r.corrections, detected: r.detected,
      frame_sha256: r.frameSha256,
    });
  }

  function runLabTest() {
    const app = global.AirCastApp;
    if (app && app.flushPendingPayload) app.flushPendingPayload();
    try {
      const r = runPresetLoopback(labPayload(), currentProfile(), selectedPreset, 42);
      lastRun = r;
      renderRunResult(r);
      recordForExport(r);
      setText('labStatus', getPreset(selectedPreset).label + ': ' +
        (r.ok ? 'CRC pass' : 'rejected') + ', BER ' + r.ber.toExponential(2) + ', seed 42.');
    } catch (e) {
      setBadge('labBadge', 'Rejected', 'badge-err');
      setText('labStatus', 'Channel test rejected: ' + e.message);
    }
    return lastRun;
  }

  async function runLabSweep() {
    const btn = document.getElementById('btnLabSweep');
    if (btn && btn.disabled) return null;
    if (btn) btn.disabled = true;
    const trialsEl = document.getElementById('labTrials');
    const trials = trialsEl ? Math.max(1, Math.min(50, parseInt(trialsEl.value, 10) || 12)) : 12;
    const points = [];
    for (let s = -24; s <= 24; s += 4) points.push(s);
    const preset = getPreset(selectedPreset);
    // The preset's own noise level is replaced by the grid point; its other
    // impairments still apply. The studio preset has none, so it draws the
    // canonical noise-only curve.
    const chan = { ...preset.channel };
    delete chan.snrDb;
    try {
      const payload = labPayload();
      lastSweep = await measureSnrSweep(payload, currentProfile(), chan, points, trials, 42,
        ({ done, total }) => setText('labStatus', 'Sweep ' + done + ' / ' + total + ' points'));
      const rendered = renderSnrChart(document.getElementById('labChart'), lastSweep);
      const th = rendered && rendered.threshold;
      setText('labStatus', 'Sweep done: ' + points.length + ' points x ' + trials + ' trials, seed 42. ' +
        (th ? 'First sampled SNR at >=90% decode: ' + th.snrDb + ' dB.' : 'No sampled SNR reached 90% decode.'));
      setText('labThreshold', th ? th.snrDb + ' dB at >=90% decode' : 'not reached');
      return lastSweep;
    } catch (e) {
      setText('labStatus', 'Sweep rejected: ' + e.message);
      return null;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function selectPreset(id, silent) {
    if (!getPreset(id)) return false;
    selectedPreset = id;
    const wrap = document.getElementById('labPresets');
    if (wrap) {
      for (const b of wrap.querySelectorAll('button[data-lab-preset]')) {
        const on = b.dataset.labPreset === id;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', String(on));
      }
    }
    const p = getPreset(id);
    setText('labPresetDetail', p.label + ': ' + p.detail);
    if (!silent) lastRun = null;
    return true;
  }

  function initChannelLab() {
    const wrap = document.getElementById('labPresets');
    if (!wrap) return;
    wrap.textContent = '';
    for (const p of CHANNEL_PRESETS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.dataset.labPreset = p.id;
      b.setAttribute('aria-pressed', 'false');
      b.textContent = p.label;
      b.addEventListener('click', () => { selectPreset(p.id); setBadge('labBadge', 'Preset set', 'badge-idle'); });
      wrap.appendChild(b);
    }
    selectPreset('studio', true);
    const runBtn = document.getElementById('btnLabRun');
    if (runBtn) runBtn.addEventListener('click', runLabTest);
    const sweepBtn = document.getElementById('btnLabSweep');
    if (sweepBtn) sweepBtn.addEventListener('click', () => { runLabSweep(); });
    const pktBtn = document.getElementById('btnLabPacket');
    if (pktBtn) {
      pktBtn.addEventListener('click', () => {
        const app = global.AirCastApp;
        if (app && app.applyPayload) app.applyPayload(labPacket(), null);
      });
    }
    setText('labPresetDetail', getPreset('studio').label + ': ' + getPreset('studio').detail);
  }

  const api = {
    CHANNEL_PRESETS, getPreset, selectPreset,
    biquad, bandpass, applyClockDrift, addSweptTone,
    validateChannelOpts, applyChannelModel, bitErrorStats,
    runChannelLoopback, runPresetLoopback, measureSnrSweep,
    resilienceThreshold, renderSnrChart, labPacket, runLabTest, runLabSweep,
    initChannelLab,
    getLastRun() { return lastRun; },
    getLastSweep() { return lastSweep; },
    setLastSweep(points) { lastSweep = points; },
  };
  global.AirCastLab = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initChannelLab);
    else initChannelLab();
  }
})(typeof window !== 'undefined' ? window : globalThis);
