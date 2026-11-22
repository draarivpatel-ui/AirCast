/**
 * AirCast / selftest.js
 * In-page deterministic self-test runner. Each check exercises a real
 * engine or lab path (encode, modulate, demodulate, verify; EPA 2024
 * breakpoints; CSV escaping; SHA-256 signing; tamper detection; URL hash
 * codec) and reports a measured verdict. No network, no randomness outside
 * seeded generators. Exports window.AirCastSelfTest.
 */
(function (global) {
  'use strict';
  const Math = global.Math;
  const Number = global.Number;

  function dsp() { return global.AirCastDSP; }
  function lab() { return global.AirCastLab; }
  function exp() { return global.AirCastExport; }
  function aqi() { return global.AirCastAQI; }

  // Each check returns a short detail string on success or throws on
  // failure, so the rendered row always shows measured evidence.
  const CHECKS = Object.freeze([
    {
      id: 'loopback-audible', label: 'Byte-exact loopback, audible profile',
      run() {
        const r = lab().runChannelLoopback('selftest aqi 42', dsp().PROFILES.audible, {});
        if (!r.ok || r.payloadStr !== 'selftest aqi 42') throw new Error('decode failed: ' + r.reason);
        return 'payload recovered byte-exact, ' + r.txSymbols + ' symbols';
      },
    },
    {
      id: 'loopback-ultrasonic', label: 'Byte-exact loopback, ultrasonic profile',
      run() {
        const r = lab().runChannelLoopback('selftest aqi 42', dsp().PROFILES.ultrasonic, {});
        if (!r.ok || r.payloadStr !== 'selftest aqi 42') throw new Error('decode failed: ' + r.reason);
        return 'payload recovered byte-exact at 16.5 to 19.2 kHz';
      },
    },
    {
      id: 'loopback-stress', label: 'Byte-exact loopback, stress profile',
      run() {
        const r = lab().runChannelLoopback('selftest aqi 42', dsp().PROFILES.stress, {});
        if (!r.ok || r.payloadStr !== 'selftest aqi 42') throw new Error('decode failed: ' + r.reason);
        return 'payload recovered byte-exact';
      },
    },
    {
      id: 'bitflip-single', label: 'Single-bit damage still passes CRC',
      run() {
        const d = dsp();
        const { frame } = d.buildFrame(d.strToBytes('bitflip probe'));
        const broken = frame.slice();
        broken[4] ^= 1;
        const parsed = d.parseFrame(broken);
        if (!parsed.ok || parsed.corrections.length !== 1) throw new Error('single-bit correction failed');
        return 'one codeword bit repaired, CRC valid';
      },
    },
    {
      id: 'bitflip-double', label: 'Two-bit damage is rejected, not miscorrected',
      run() {
        const d = dsp();
        const { frame } = d.buildFrame(d.strToBytes('bitflip probe'));
        const broken = frame.slice();
        broken[4] ^= 3;
        const parsed = d.parseFrame(broken);
        if (parsed.ok || !parsed.detected.length) throw new Error('two-bit damage slipped through');
        return parsed.detected.length + ' uncorrectable codeword(s) flagged';
      },
    },
    {
      id: 'crc-rejects-trailing', label: 'Trailing frame bytes are rejected',
      run() {
        const d = dsp();
        const { frame } = d.buildFrame(d.strToBytes('trailer'));
        const longer = new Uint8Array(frame.length + 1);
        longer.set(frame);
        if (d.parseFrame(longer).ok) throw new Error('trailing byte accepted');
        return 'oversized frame refused by length check';
      },
    },
    {
      id: 'snr-monotone', label: 'Decode rate recovers monotonically with SNR',
      async run() {
        const points = await lab().measureSnrSweep(lab().labPacket(), dsp().PROFILES.audible,
          {}, [-24, -8, 0, 24], 6, 42, null);
        for (let i = 1; i < points.length; i++) {
          if (points[i].frameRate < points[i - 1].frameRate) {
            throw new Error('non-monotone at ' + points[i].snrDb + ' dB');
          }
        }
        return 'rates ' + points.map(p => p.frameRate.toFixed(2)).join(' -> ') + ' across -24 to 24 dB';
      },
    },
    {
      id: 'snr-ber-falls', label: 'BER falls as SNR rises through the cliff',
      async run() {
        const points = await lab().measureSnrSweep(lab().labPacket(), dsp().PROFILES.audible,
          {}, [-24, -16, -8], 6, 42, null);
        if (!(points[0].ber > points[2].ber)) {
          throw new Error('BER did not fall: ' + points.map(p => p.ber.toFixed(4)).join(', '));
        }
        return 'BER ' + points[0].ber.toFixed(3) + ' at -24 dB down to ' + points[2].ber.toFixed(4) + ' at -8 dB';
      },
    },
    {
      id: 'epa-pm25-2024', label: 'EPA 2024 PM2.5 breakpoints exact',
      run() {
        const a = aqi();
        const table = [[0, 0], [9.0, 50], [9.1, 51], [12.0, 56], [35.4, 100], [55.5, 151], [325.4, 500]];
        for (const [c, v] of table) {
          if (a.calcPm25Aqi(c) !== v) throw new Error('PM2.5 ' + c + ' gave ' + a.calcPm25Aqi(c));
        }
        return '7/7 breakpoint values including the 9.0 ug/m3 Good cutoff';
      },
    },
    {
      id: 'epa-pm25-truncate', label: 'PM2.5 truncates to 0.1 ug/m3 before interpolation',
      run() {
        const a = aqi();
        if (a.calcPm25Aqi(12.09) !== a.calcPm25Aqi(12.0)) throw new Error('truncation convention broken');
        return '12.09 ug/m3 resolves as 12.0';
      },
    },
    {
      id: 'epa-co-2024', label: 'EPA CO 8-hour breakpoints exact',
      run() {
        const a = aqi();
        if (typeof a.calcCoAqi !== 'function') throw new Error('CO sub-index missing');
        const table = [[0.0, 0], [4.4, 50], [4.5, 51], [9.4, 100], [30.4, 300], [50.4, 500]];
        for (const [c, v] of table) {
          if (a.calcCoAqi(c) !== v) throw new Error('CO ' + c + ' ppm gave ' + a.calcCoAqi(c));
        }
        return '6/6 breakpoint values';
      },
    },
    {
      id: 'epa-dominant', label: 'Dominant pollutant is the max sub-index',
      run() {
        const a = aqi();
        const comp = a.compositeAqi(a.getStation());
        if (comp.sub[comp.driver] !== comp.value) throw new Error('driver mismatch');
        return comp.driver + ' drives composite ' + comp.value;
      },
    },
    {
      id: 'csv-injection', label: 'CSV cells escape formula injection',
      run() {
        const e = exp();
        for (const bad of ['=1+1', '+cmd', '-2+3', '@SUM(A1)', '\t=1', '\r=2']) {
          // A spreadsheet reads the unescaped cell, so verify safety after a
          // real CSV parse: the cell text must begin with the text-marker quote.
          const parsed = e.parseCsv(e.csvEscape(bad))[0][0];
          if (parsed[0] !== "'") throw new Error('unescaped dangerous cell ' + JSON.stringify(bad));
        }
        return 'all 6 dangerous prefixes gain a leading quote';
      },
    },
    {
      id: 'csv-roundtrip', label: 'CSV export parses back to the same records',
      run() {
        const e = exp();
        const t = e.buildTranscript({ tool: 'selftest' }, [sampleRecord(7)]);
        const back = e.csvToTranscript(e.transcriptToCsv(t));
        if (e.signContent(back.kind, back.meta, back.records) !== t.signature_sha256 ||
            JSON.stringify(back.records) !== JSON.stringify(t.records)) {
          throw new Error('records did not round trip');
        }
        return 'signed content identical after CSV parse';
      },
    },
    {
      id: 'sign-verify', label: 'Signed transcript verifies clean',
      run() {
        const e = exp();
        const t = e.buildTranscript({ tool: 'selftest' }, [sampleRecord(0)]);
        const res = e.verifyTranscript(JSON.stringify(t));
        if (!res.ok) throw new Error('verify failed on a clean transcript');
        return 'sha256 ' + t.signature_sha256.slice(0, 16) + '...';
      },
    },
    {
      id: 'tamper-record', label: 'Record tampering breaks the signature',
      run() {
        const e = exp();
        const t = e.buildTranscript({ tool: 'selftest' }, [sampleRecord(0)]);
        t.records[0].ber = 0.5;
        const res = e.verifyTranscript(t);
        if (res.ok) throw new Error('tampered record still verified');
        return 'mutated ber flagged: ' + res.reason;
      },
    },
    {
      id: 'tamper-meta', label: 'Metadata tampering breaks the signature',
      run() {
        const e = exp();
        const t = e.buildTranscript({ tool: 'selftest' }, [sampleRecord(0)]);
        t.meta.station = 'ZZ';
        if (e.verifyTranscript(t).ok) throw new Error('tampered meta still verified');
        return 'mutated meta flagged';
      },
    },
    {
      id: 'tamper-signature', label: 'Forged signatures are rejected',
      run() {
        const e = exp();
        const t = e.buildTranscript({ tool: 'selftest' }, [sampleRecord(0)]);
        t.signature_sha256 = 'f'.repeat(64);
        if (e.verifyTranscript(t).ok) throw new Error('forged signature accepted');
        return 'recomputed digest did not match';
      },
    },
    {
      id: 'sha256-fips', label: 'SHA-256 FIPS 180-4 known answers',
      run() {
        const d = dsp();
        const vectors = [
          ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
          ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
          ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
            '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
          ['abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu',
            'cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1'],
        ];
        for (const [msg, want] of vectors) {
          if (d.sha256Hex(d.strToBytes(msg)) !== want) throw new Error('vector mismatch for ' + msg.slice(0, 12));
        }
        return '4/4 FIPS vectors match';
      },
    },
    {
      id: 'channel-determinism', label: 'Channel presets are bit-deterministic',
      run() {
        const l = lab();
        const a = l.runPresetLoopback('det', dsp().PROFILES.audible, 'street', 7);
        const b = l.runPresetLoopback('det', dsp().PROFILES.audible, 'street', 7);
        if (a.frameSha256 !== b.frameSha256 || a.ber !== b.ber || a.ok !== b.ok) {
          throw new Error('same seed gave different channel outcomes');
        }
        return 'two runs identical: sha ' + a.frameSha256.slice(0, 12) + '...';
      },
    },
    {
      id: 'channel-bandlimit', label: 'Telephone band attenuates out-of-band carriers',
      run() {
        const l = lab();
        const d = dsp();
        const { frame } = d.buildFrame(d.strToBytes('band check'));
        const synth = d.synthesizePCM(frame, d.PROFILES.ultrasonic);
        const out = l.bandpass(synth.pcm, synth.sampleRate, 300, 3400, 2);
        const rms = a => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
        const atten = 20 * Math.log10(rms(synth.pcm) / rms(out));
        if (!(atten > 40)) throw new Error('attenuation only ' + atten.toFixed(1) + ' dB');
        return atten.toFixed(1) + ' dB attenuation outside the voice band';
      },
    },
    {
      id: 'drift-length', label: 'Clock drift rescales sample count by the ppm ratio',
      run() {
        const l = lab();
        const src = new Float32Array(10000);
        for (let i = 0; i < src.length; i++) src[i] = Math.sin(i * 0.01);
        const out = l.applyClockDrift(src, 500);
        if (Math.abs(out.length - 10005) > 1) throw new Error('drift length ' + out.length);
        return '10000 samples -> ' + out.length + ' at +500 ppm';
      },
    },
    {
      id: 'urlhash-roundtrip', label: 'URL hash state round-trips and validates',
      run() {
        const e = exp();
        const hash = e.encodeState({ v: 1, profile: 'audible', payload: 'demo', station: 'C8', channel: 'echo' });
        const back = e.decodeState(hash);
        if (!back || back.profile !== 'audible' || back.payload !== 'demo' || back.channel !== 'echo') {
          throw new Error('state did not round trip');
        }
        // Corrupt the decoded JSON's first byte: '{' (0x7b) becomes 'z',
        // which breaks parsing deterministically regardless of padding bits.
        const bytes = e.b64urlDecode(hash.slice(9));
        const corrupted = new Uint8Array(bytes);
        corrupted[0] ^= 1;
        if (e.decodeState('#aircast=' + e.b64urlEncode(corrupted)) !== null) {
          throw new Error('corrupted hash accepted');
        }
        if (e.decodeState('#aircast=!!!') !== null) throw new Error('malformed hash accepted');
        return hash.slice(0, 24) + '... decodes and rejects edits';
      },
    },
    {
      id: 'hamming-1bit', label: 'All 128 SECDED single-bit corrections',
      run() {
        const d = dsp();
        for (let n = 0; n < 16; n++) {
          const enc = d.secdedEncode4bits(n);
          for (let bit = 0; bit < 8; bit++) {
            const r = d.secdedDecodeByte(enc ^ (1 << bit));
            if (r.doubleError || r.nibble !== n) throw new Error('failed nibble ' + n + ' bit ' + bit);
          }
        }
        return '128/128 corrected including parity flips';
      },
    },
    {
      id: 'hamming-2bit', label: 'All 448 SECDED two-bit detections',
      run() {
        const d = dsp();
        let count = 0;
        for (let n = 0; n < 16; n++) {
          const enc = d.secdedEncode4bits(n);
          for (let i = 0; i < 8; i++) {
            for (let j = i + 1; j < 8; j++) {
              if (!d.secdedDecodeByte(enc ^ (1 << i) ^ (1 << j)).doubleError) {
                throw new Error('undetected two-bit case');
              }
              count++;
            }
          }
        }
        return count + '/448 flagged uncorrectable';
      },
    },
    {
      id: 'crc32-vector', label: 'CRC-32 ISO-HDLC check value',
      run() {
        const d = dsp();
        if (d.crc32(d.strToBytes('123456789')) !== 0xCBF43926) throw new Error('check value mismatch');
        return '0xCBF43926 matches ISO-HDLC';
      },
    },
  ]);

  function sampleRecord(seq) {
    return {
      seq, preset: 'selftest', snr_db: null, decode_ok: true, ber: 0,
      bit_errors: 0, total_bits: 96, corrections: 0, detected: 0,
      frame_sha256: dsp().sha256Hex(dsp().strToBytes('selftest frame ' + seq)),
    };
  }

  async function runAll() {
    const results = [];
    for (const c of CHECKS) {
      let ok = true, detail = '';
      try {
        const out = c.run();
        detail = out && typeof out.then === 'function' ? await out : out;
      } catch (e) {
        ok = false;
        detail = e && e.message ? e.message : String(e);
      }
      results.push({ id: c.id, label: c.label, ok, detail: String(detail == null ? '' : detail) });
    }
    const pass = results.filter(r => r.ok).length;
    return { ok: pass === results.length, pass, total: results.length, results };
  }

  function renderList(container, results) {
    if (!container) return;
    container.textContent = '';
    for (const r of results) {
      const row = document.createElement('div');
      row.className = 'st-row ' + (r.ok ? 'st-ok' : 'st-fail');
      const mark = document.createElement('span');
      mark.className = 'st-mark';
      mark.textContent = r.ok ? 'PASS' : 'FAIL';
      const label = document.createElement('span');
      label.textContent = r.label;
      const detail = document.createElement('span');
      detail.className = 'st-detail';
      detail.textContent = r.detail;
      row.appendChild(mark); row.appendChild(label); row.appendChild(detail);
      container.appendChild(row);
    }
  }

  async function runPanel() {
    const btn = document.getElementById('btnSelfTests');
    const badge = document.getElementById('selftestBadge');
    if (btn) btn.disabled = true;
    if (badge) { badge.textContent = 'Running'; badge.className = 'badge badge-warn'; }
    const list = document.getElementById('selftestList');
    if (list) list.textContent = '';
    try {
      const res = await runAll();
      renderList(list, res.results);
      if (badge) {
        badge.textContent = res.ok ? 'All ' + res.total + ' pass' : (res.total - res.pass) + ' failed';
        badge.className = 'badge ' + (res.ok ? 'badge-ok' : 'badge-err');
      }
      const status = document.getElementById('statusSelfTest');
      if (status) {
        status.textContent = 'Self-test: ' + res.pass + ' / ' + res.total + ' pass';
        status.className = 'status-item ' + (res.ok ? 'status-ok' : 'status-err');
      }
      const summary = document.getElementById('selftestSummary');
      if (summary) {
        summary.textContent = res.pass + ' / ' + res.total + ' deterministic checks passed. ' +
          'Failures, if any, name the broken invariant above.';
      }
      return res;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function initSelfTestPanel() {
    const btn = document.getElementById('btnSelfTests');
    if (!btn) return;
    btn.addEventListener('click', () => { runPanel(); });
  }

  const api = { CHECKS, runAll, runPanel, renderList, initSelfTestPanel, sampleRecord };
  global.AirCastSelfTest = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initSelfTestPanel);
    } else {
      initSelfTestPanel();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
