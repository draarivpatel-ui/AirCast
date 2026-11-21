/**
 * AirCast / modem-dsp.js
 * Dependency-free 4-FSK modem: CRC-32/ISO-HDLC, systematic Hamming(7,4) with
 * an overall parity bit per stored codeword (SECDED-style 8,4) so two-bit
 * damage is flagged instead of silently miscorrected, integrated-phase
 * chirp, PCM synthesis, WAV encoding, AWGN plus multipath channel
 * simulation, Goertzel tone detection, a measured sweep runner and a local
 * SHA-256 audit digest.
 *
 * All exported functions are pure with respect to their inputs. The receiver
 * assumes known frame and symbol alignment; it does not acquire timing from
 * an unsynchronised acoustic recording.
 */
(function (global) {
  'use strict';

  // Keep numeric builtins local in embedded browser realms.
  const Math = global.Math;
  const Number = global.Number;

  // Frame markers version the wire format. AA 58 carries SECDED codewords
  // plus a four-byte CRC-32 over the corrected encoded stream; AA 59 is the
  // uncoded comparison frame with the same CRC-32 tail. Legacy AA 56/57
  // frames used a two-byte CRC-16 and are rejected as legacy markers.
  const FRAME_MARKER = Object.freeze([0xAA, 0x58]);
  const UNCODED_MARKER = Object.freeze([0xAA, 0x59]);
  const LEGACY_MARKERS = Object.freeze([[0xAA, 0x56], [0xAA, 0x57]]);
  const MAX_PAYLOAD_BYTES = 32767;
  const MAX_WAVEFORM_SAMPLES = 20000000;

  // CRC-32/ISO-HDLC: reflected polynomial 0xEDB88320, init/xorout 0xFFFFFFFF.
  // The exported table is a frozen plain Array. A typed array cannot be
  // frozen, and a writable lookup would let any consumer silently redefine
  // the integrity check for every caller in the realm.
  const CRC32_TABLE = (() => {
    const t = new Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let b = 0; b < 8; b++) c = (c & 1) ? ((c >>> 1) ^ 0xEDB88320) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return Object.freeze(t);
  })();

  function crc32(data) {
    const bytes = asBytes(data);
    if (!bytes) throw new TypeError('CRC input must be a Uint8Array');
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ bytes[i]) & 0xFF];
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  // Systematic Hamming(7,4). Codeword bits b6..b0 hold d0 d1 d2 d3 p0 p1 p2.
  // p0 = d0^d1^d2, p1 = d0^d1^d3, p2 = d0^d2^d3 (even parity).
  // The syndrome (p0^ep0, p1^ep1, p2^ep2) equals the parity-check column of
  // the flipped bit, indexed 0..6 from the most significant codeword bit.
  const SYNDROME_POS = Object.freeze([-1, 6, 5, 3, 4, 2, 1, 0]);

  function hammingEncode4bits(nibble) {
    const d0 = (nibble >> 3) & 1, d1 = (nibble >> 2) & 1;
    const d2 = (nibble >> 1) & 1, d3 = nibble & 1;
    return (d0 << 6) | (d1 << 5) | (d2 << 4) | (d3 << 3) |
      ((d0 ^ d1 ^ d2) << 2) | ((d0 ^ d1 ^ d3) << 1) | (d0 ^ d2 ^ d3);
  }

  function hammingDecode7bits(codeword) {
    const cw = codeword & 0x7F;
    const d0 = (cw >> 6) & 1, d1 = (cw >> 5) & 1;
    const d2 = (cw >> 4) & 1, d3 = (cw >> 3) & 1;
    const p0 = (cw >> 2) & 1, p1 = (cw >> 1) & 1, p2 = cw & 1;
    const s = ((p0 ^ d0 ^ d1 ^ d2) << 2) | ((p1 ^ d0 ^ d1 ^ d3) << 1) | (p2 ^ d0 ^ d2 ^ d3);
    const errorPos = s === 0 ? -1 : SYNDROME_POS[s];
    const corrected = errorPos >= 0 ? cw ^ (1 << (6 - errorPos)) : cw;
    const nibble = (((corrected >> 6) & 1) << 3) | (((corrected >> 5) & 1) << 2) |
      (((corrected >> 4) & 1) << 1) | ((corrected >> 3) & 1);
    return { nibble, corrected, errorPos, syndrome: s };
  }

  // Even parity of a whole byte. The stored codeword layout is bit7 = parity
  // over bits 6..0, which hold the systematic Hamming(7,4) codeword. With
  // parity set, every stored byte has even weight; that is SECDED(8,4).
  function parity8(byte) {
    let p = byte & 0xFF;
    p ^= p >> 4; p ^= p >> 2; p ^= p >> 1;
    return p & 1;
  }

  function secdedEncode4bits(nibble) {
    const cw = hammingEncode4bits(nibble);
    return cw | (parity8(cw) << 7);
  }

  // Decode one stored SECDED byte. The 7-bit syndrome locates a single
  // flipped bit; the overall parity distinguishes single errors from
  // uncorrectable two-bit damage:
  //   parity even, syndrome 0      -> clean
  //   parity odd,  syndrome 0      -> the parity bit itself flipped
  //   parity odd,  syndrome > 0    -> one flipped bit inside the codeword
  //   parity even, syndrome > 0    -> two or more flipped bits, flag it
  // A codeword byte written by an encoder that left bit 7 clear still decodes
  // correctly: an odd-weight codeword reads as a flipped parity bit and the
  // data nibble is kept.
  function secdedDecodeByte(byte) {
    const b = byte & 0xFF;
    const cw = b & 0x7F;
    const r = hammingDecode7bits(cw);
    const rawNibble = (((cw >> 6) & 1) << 3) | (((cw >> 5) & 1) << 2) |
      (((cw >> 4) & 1) << 1) | ((cw >> 3) & 1);
    const parityBad = parity8(b) !== 0;
    if (!parityBad && r.syndrome === 0) {
      return { nibble: r.nibble, corrected: cw, errorPos: -1, syndrome: 0, doubleError: false };
    }
    if (parityBad && r.syndrome === 0) {
      return { nibble: r.nibble, corrected: cw, errorPos: 7, syndrome: 0, doubleError: false };
    }
    if (parityBad) {
      return { nibble: r.nibble, corrected: r.corrected, errorPos: r.errorPos, syndrome: r.syndrome, doubleError: false };
    }
    return { nibble: rawNibble, corrected: cw, errorPos: -1, syndrome: r.syndrome, doubleError: true };
  }

  function hammingEncode(payloadBytes) {
    const bytes = asBytes(payloadBytes);
    if (!bytes) throw new TypeError('Payload must be a Uint8Array');
    const out = new Uint8Array(bytes.length * 2);
    for (let i = 0; i < bytes.length; i++) {
      out[i * 2] = secdedEncode4bits((bytes[i] >> 4) & 0xF);
      out[i * 2 + 1] = secdedEncode4bits(bytes[i] & 0xF);
    }
    return out;
  }

  function hammingDecode(codewordBytes) {
    const codewords = asBytes(codewordBytes);
    if (!codewords) throw new TypeError('Codewords must be a Uint8Array');
    if (codewords.length % 2 !== 0) throw new RangeError('Codeword count must be even');
    const out = new Uint8Array(codewords.length / 2);
    // fixed[] re-encodes each decoded codeword with its parity bit restored.
    // It is the byte stream the CRC check verifies, so every transmitted
    // bit, including the SECDED parity structure, is integrity-protected.
    const fixed = new Uint8Array(codewords.length);
    const corrections = [];
    const detected = [];
    for (let i = 0; i < codewords.length; i += 2) {
      const r0 = secdedDecodeByte(codewords[i]);
      const r1 = secdedDecodeByte(codewords[i + 1]);
      fixed[i] = r0.corrected | (parity8(r0.corrected) << 7);
      fixed[i + 1] = r1.corrected | (parity8(r1.corrected) << 7);
      if (r0.doubleError) detected.push({ byteIdx: i >> 1, nibble: 0, syndrome: r0.syndrome });
      else if (r0.errorPos >= 0) corrections.push({ byteIdx: i >> 1, nibble: 0, errorPos: r0.errorPos });
      if (r1.doubleError) detected.push({ byteIdx: i >> 1, nibble: 1, syndrome: r1.syndrome });
      else if (r1.errorPos >= 0) corrections.push({ byteIdx: i >> 1, nibble: 1, errorPos: r1.errorPos });
      out[i >> 1] = (r0.nibble << 4) | r1.nibble;
    }
    return { bytes: out, corrections, detected, fixed };
  }

  // Frame v3: AA 58 | encodedLength(2) | SECDED(payload) | CRC-32(4).
  // The CRC covers the length field plus the encoded byte stream as repaired
  // by SECDED, so single-bit errors corrected inside codewords do not
  // invalidate the frame while every codeword bit stays protected.
  // Accepts Uint8Array from any realm (iframe, jsdom, worker). Other typed
  // arrays or plain arrays are rejected because their element width differs.
  function asBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (ArrayBuffer.isView(value) && value.BYTES_PER_ELEMENT === 1 &&
        Object.prototype.toString.call(value) === '[object Uint8Array]') {
      return Uint8Array.from(value);
    }
    return null;
  }

  function crcInput(lenHi, lenLo, payload) {
    const data = new Uint8Array(2 + payload.length);
    data[0] = lenHi; data[1] = lenLo;
    data.set(payload, 2);
    return data;
  }

  function buildFrame(payloadBytes) {
    const bytes = asBytes(payloadBytes);
    if (!bytes) throw new TypeError('Payload must be a Uint8Array');
    if (!bytes.length) throw new RangeError('Payload must not be empty');
    if (bytes.length > MAX_PAYLOAD_BYTES) {
      throw new RangeError('Payload exceeds ' + MAX_PAYLOAD_BYTES + ' bytes');
    }
    const encoded = hammingEncode(bytes);
    const len = encoded.length;
    const lenHi = (len >> 8) & 0xFF, lenLo = len & 0xFF;
    const crc = crc32(crcInput(lenHi, lenLo, encoded));
    const frame = new Uint8Array(4 + len + 4);
    frame.set(FRAME_MARKER, 0);
    frame[2] = lenHi; frame[3] = lenLo;
    frame.set(encoded, 4);
    frame[4 + len] = (crc >>> 24) & 0xFF;
    frame[5 + len] = (crc >>> 16) & 0xFF;
    frame[6 + len] = (crc >>> 8) & 0xFF;
    frame[7 + len] = crc & 0xFF;
    return { frame, encoded, crc, len };
  }

  function parseFrame(frame) {
    const fail = reason => ({
      ok: false, reason, payload: null, corrections: [], detected: [],
      len: null, rxCrc: null, calcCrc: null,
    });
    const bytes = asBytes(frame);
    if (!bytes) return fail('Frame must be bytes');
    if (bytes.length < 8) return fail('Frame too short');
    if (bytes[0] !== FRAME_MARKER[0] || bytes[1] !== FRAME_MARKER[1]) {
      return fail('Bad or legacy marker');
    }
    const len = (bytes[2] << 8) | bytes[3];
    if (len % 2 !== 0 || len === 0 || bytes.length !== 4 + len + 4) {
      return fail('Invalid encoded length');
    }
    const encoded = Uint8Array.from(bytes.subarray(4, 4 + len));
    const rxCrc = ((bytes[4 + len] << 24) | (bytes[5 + len] << 16) |
      (bytes[6 + len] << 8) | bytes[7 + len]) >>> 0;
    // The CRC verifies the corrected encoded stream, so every codeword bit,
    // including the parity structure, is integrity-protected. SECDED flags
    // all two-bit-per-codeword damage, which is rejected before the CRC is
    // even considered. Damage of three or more bits inside one codeword can
    // still alias onto a different valid codeword; the CRC-32 carries that
    // residual risk at about 1 in 4 billion instead of 1 in 65536. It is a
    // checksum, not a cryptographic authenticator: a crafted adversarial
    // frame can defeat any CRC, and keyed authentication belongs to the
    // private-packet boundary.
    const { bytes: payload, corrections, detected, fixed } = hammingDecode(encoded);
    const calcCrc = crc32(crcInput(bytes[2], bytes[3], fixed));
    const crcOk = rxCrc === calcCrc;
    const ok = crcOk && detected.length === 0;
    return {
      ok,
      reason: detected.length ? 'Uncorrectable codeword errors' : (crcOk ? 'OK' : 'CRC mismatch'),
      payload: ok ? payload : null,
      corrections,
      detected,
      len, rxCrc, calcCrc,
    };
  }

  // Uncoded comparison frame: AA 59 | payloadLength(2) | payload | CRC-32(4).
  // It carries the same information bytes without Hamming redundancy.
  function buildUncodedFrame(payload) {
    const bytes = asBytes(payload);
    if (!bytes) throw new TypeError('Payload must be a Uint8Array');
    const len = bytes.length;
    if (len > MAX_PAYLOAD_BYTES) throw new RangeError('Payload exceeds ' + MAX_PAYLOAD_BYTES + ' bytes');
    const frame = new Uint8Array(4 + len + 4);
    frame.set(UNCODED_MARKER, 0);
    frame[2] = (len >> 8) & 0xFF; frame[3] = len & 0xFF;
    frame.set(bytes, 4);
    const crc = crc32(crcInput(frame[2], frame[3], bytes));
    frame[4 + len] = (crc >>> 24) & 0xFF;
    frame[5 + len] = (crc >>> 16) & 0xFF;
    frame[6 + len] = (crc >>> 8) & 0xFF;
    frame[7 + len] = crc & 0xFF;
    return frame;
  }

  function parseUncodedFrame(frame) {
    const bytes = asBytes(frame);
    if (!bytes || bytes.length < 8) return false;
    if (bytes[0] !== UNCODED_MARKER[0] || bytes[1] !== UNCODED_MARKER[1]) return false;
    const len = (bytes[2] << 8) | bytes[3];
    if (len > MAX_PAYLOAD_BYTES || bytes.length !== 4 + len + 4) return false;
    const rx = ((bytes[4 + len] << 24) | (bytes[5 + len] << 16) |
      (bytes[6 + len] << 8) | bytes[7 + len]) >>> 0;
    return crc32(crcInput(bytes[2], bytes[3], bytes.subarray(4, 4 + len))) === rx;
  }

  // Sample arrays accept Float32/Float64 arrays, plain number arrays and
  // other typed views (coerced to Float32). Strings, bare objects and
  // non-indexable values are rejected so garbage cannot become silent NaN.
  function asPcm(value) {
    if (value instanceof Float32Array || value instanceof Float64Array) return value;
    if (Array.isArray(value)) return value;
    if (ArrayBuffer.isView(value) &&
        Object.prototype.toString.call(value) !== '[object DataView]') {
      return Float32Array.from(value);
    }
    return null;
  }

  function strToBytes(str) { return new TextEncoder().encode(String(str)); }
  function bytesToStr(bytes) {
    const input = asBytes(bytes);
    if (!input) throw new TypeError('Payload must be a Uint8Array');
    return new TextDecoder('utf-8', { fatal: true }).decode(input);
  }

  // SHA-256 (FIPS 180-4) over bytes, returned as lowercase hex. A local
  // implementation keeps audit exports available without a secure context
  // or WebCrypto, and stays deterministic across platforms and realms.
  const SHA256_K = Object.freeze([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const SHA256_H0 = Object.freeze([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  function rotr32(x, n) { return ((x >>> n) | (x << (32 - n))) >>> 0; }

  function sha256Hex(data) {
    const bytes = asBytes(data);
    if (!bytes) throw new TypeError('Hash input must be a Uint8Array');
    const bitLenHi = Math.floor(bytes.length / 0x20000000);
    const bitLenLo = (bytes.length << 3) >>> 0;
    const paddedLen = ((bytes.length + 8) >> 6) * 64 + 64;
    const buf = new Uint8Array(paddedLen);
    buf.set(bytes);
    buf[bytes.length] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(paddedLen - 8, bitLenHi);
    dv.setUint32(paddedLen - 4, bitLenLo);
    const h = new Uint32Array(SHA256_H0);
    const w = new Uint32Array(64);
    for (let off = 0; off < paddedLen; off += 64) {
      for (let t = 0; t < 16; t++) w[t] = dv.getUint32(off + t * 4);
      for (let t = 16; t < 64; t++) {
        const s0 = rotr32(w[t - 15], 7) ^ rotr32(w[t - 15], 18) ^ (w[t - 15] >>> 3);
        const s1 = rotr32(w[t - 2], 17) ^ rotr32(w[t - 2], 19) ^ (w[t - 2] >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
      }
      let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
      for (let t = 0; t < 64; t++) {
        const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (hh + s1 + ch + SHA256_K[t] + w[t]) >>> 0;
        const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (s0 + maj) >>> 0;
        hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
      h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
    }
    let out = '';
    for (let i = 0; i < 8; i++) out += h[i].toString(16).padStart(8, '0');
    return out;
  }

  // Explicit little-endian float bytes keep the waveform digest identical on
  // every platform instead of depending on the host array buffer order.
  function pcmBytesLE(pcm) {
    const samples = asPcm(pcm);
    if (!samples) throw new TypeError('PCM must be a sample array');
    const view = new DataView(new ArrayBuffer(samples.length * 4));
    for (let i = 0; i < samples.length; i++) {
      if (!Number.isFinite(samples[i])) {
        throw new TypeError('PCM samples must be finite numbers');
      }
      view.setFloat32(i * 4, samples[i], true);
    }
    return new Uint8Array(view.buffer);
  }

  // Deterministic audit record for one synthesized frame. It carries no
  // clock or environment fields, so the same inputs always produce the same
  // report and the same digests.
  function buildAuditReport(payloadBytes, frame, pcm, profile) {
    const payload = asBytes(payloadBytes);
    const frameBytes = asBytes(frame);
    if (!payload || !frameBytes) {
      throw new TypeError('Audit requires payload and frame bytes');
    }
    if (frameBytes.length < 8) throw new RangeError('Frame too short');
    if (!validateProfile(profile)) throw new RangeError('Invalid acoustic profile');
    const samples = asPcm(pcm);
    if (!samples) throw new TypeError('PCM must be a sample array');
    const sr = profile.sampleRate;
    const symSamples = Math.round((profile.baudMs / 1000) * sr);
    const preambleSamples = Math.round((profile.preambleMs / 1000) * sr);
    return {
      format: 'aircast-audit-v1',
      profile: {
        id: profile.id || 'custom', label: profile.label || '',
        sampleRate: sr, baudMs: profile.baudMs, preambleMs: profile.preambleMs,
        chirpStartHz: profile.freqs[0], chirpEndHz: profile.freqs[5],
        dataHz: getDataFreqs(profile),
      },
      payloadBytes: payload.length,
      payloadSha256: sha256Hex(payload),
      frameBytes: frameBytes.length,
      frameSha256: sha256Hex(frameBytes),
      frameMarker: bytesToHex(frameBytes.subarray(0, 2)),
      frameCrc32: '0x' + (((frameBytes[frameBytes.length - 4] << 24) |
        (frameBytes[frameBytes.length - 3] << 16) |
        (frameBytes[frameBytes.length - 2] << 8) | frameBytes[frameBytes.length - 1]) >>> 0)
        .toString(16).padStart(8, '0'),
      pcmSamples: samples.length,
      pcmSampleRate: sr,
      pcmDurationMs: samples.length / sr * 1000,
      pcmSha256: sha256Hex(pcmBytesLE(samples)),
      symbols: Math.max(0, Math.floor((samples.length - preambleSamples) / symSamples)),
      symSamples, preambleSamples,
    };
  }

  function bytesToHex(value, maxLen) {
    const bytes = asBytes(value);
    if (!bytes) throw new TypeError('Bytes must be a Uint8Array');
    const n = Number.isSafeInteger(maxLen) && maxLen > 0 ? Math.min(bytes.length, maxLen) : bytes.length;
    let s = '';
    for (let i = 0; i < n; i++) s += bytes[i].toString(16).padStart(2, '0') + ' ';
    if (n < bytes.length) s += '...';
    return s.trim();
  }
  function frameToHexDump(frame) { return bytesToHex(frame); }
  function bitStreamStr(frame) {
    const bytes = asBytes(frame);
    if (!bytes) throw new TypeError('Frame must be a Uint8Array');
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(2).padStart(8, '0') + ' ';
    return s.trim();
  }

  // Acoustic profiles. Each has exactly six frequencies below Nyquist: the
  // outer two define the chirp sweep and the inner four are the 4-FSK set.
  const PROFILES = Object.freeze({
    audible: Object.freeze({
      id: 'audible', label: 'Audible Classroom Chime',
      freqs: Object.freeze([1850, 2250, 2650, 3100, 3550, 4000]),
      baudMs: 12, preambleMs: 220, sampleRate: 44100,
    }),
    ultrasonic: Object.freeze({
      id: 'ultrasonic', label: 'Near-Ultrasonic Whisper',
      freqs: Object.freeze([16500, 17000, 17500, 18000, 18600, 19200]),
      baudMs: 14, preambleMs: 180, sampleRate: 48000,
    }),
    stress: Object.freeze({
      id: 'stress', label: 'Noisy Multipath Stress-Test',
      freqs: Object.freeze([1850, 2250, 2650, 3100, 3550, 4000]),
      baudMs: 12, preambleMs: 220, sampleRate: 44100,
    }),
  });

  function validateProfile(profile) {
    if (!profile || !Number.isSafeInteger(profile.sampleRate) ||
        profile.sampleRate < 8000 || profile.sampleRate > 96000) return false;
    if (!Number.isFinite(profile.baudMs) || profile.baudMs < 1 || profile.baudMs > 1000) return false;
    if (!Number.isFinite(profile.preambleMs) || profile.preambleMs < 1 || profile.preambleMs > 1000) return false;
    if (!Array.isArray(profile.freqs) || profile.freqs.length !== 6) return false;
    const nyquist = profile.sampleRate / 2;
    if (!profile.freqs.every(f => Number.isFinite(f) && f > 0 && f < nyquist)) return false;
    const symSamples = Math.round((profile.baudMs / 1000) * profile.sampleRate);
    if (symSamples < 8) return false;
    const dataFreqs = profile.freqs.slice(1, 5);
    // Bin spacing must exceed the Goertzel window resolution, otherwise two
    // symbols share a detection bin and the comparison is not physical.
    const binHz = profile.sampleRate / symSamples;
    const sorted = dataFreqs.slice().sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] - sorted[i - 1] < binHz) return false;
    }
    return true;
  }

  function getDataFreqs(profile) {
    if (!profile || !Array.isArray(profile.freqs) || profile.freqs.length !== 6) {
      throw new RangeError('Invalid acoustic profile');
    }
    return profile.freqs.slice(1, 5);
  }

  function frameToBits(frameBytes) {
    const frame = asBytes(frameBytes);
    if (!frame) throw new TypeError('Frame must be a Uint8Array');
    const bits = new Array(frame.length * 8);
    for (let i = 0; i < frame.length; i++) {
      for (let b = 7; b >= 0; b--) bits[i * 8 + (7 - b)] = (frame[i] >> b) & 1;
    }
    return bits;
  }

  function requireBits(bitArray, name) {
    if (!Array.isArray(bitArray) && !(bitArray instanceof Uint8Array)) {
      throw new TypeError(name + ' must be an array of bits');
    }
    for (let i = 0; i < bitArray.length; i++) {
      if (bitArray[i] !== 0 && bitArray[i] !== 1) {
        throw new RangeError(name + ' must contain only 0 or 1');
      }
    }
    return bitArray;
  }

  function bitsToSymbols(bitArray) {
    const bits = requireBits(bitArray, 'Bit array');
    const symbols = new Array(Math.ceil(bits.length / 2));
    for (let i = 0; i < symbols.length; i++) {
      symbols[i] = ((bits[2 * i] | 0) << 1) | (bits[2 * i + 1] | 0);
    }
    return symbols;
  }

  function symbolsToBits(symbolArray) {
    if (!Array.isArray(symbolArray) && !(symbolArray instanceof Uint8Array)) {
      throw new TypeError('Symbols must be an array');
    }
    const bits = new Array(symbolArray.length * 2);
    for (let i = 0; i < symbolArray.length; i++) {
      const s = symbolArray[i];
      if (!Number.isSafeInteger(s) || s < 0 || s > 3) {
        throw new RangeError('Symbols must be integers in 0..3');
      }
      bits[2 * i] = (s >> 1) & 1;
      bits[2 * i + 1] = s & 1;
    }
    return bits;
  }

  function bitsToFrame(bitArray) {
    const bits = requireBits(bitArray, 'Bit array');
    const numBytes = Math.floor(bits.length / 8);
    const frame = new Uint8Array(numBytes);
    for (let i = 0; i < numBytes; i++) {
      let b = 0;
      for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k];
      frame[i] = b;
    }
    return frame;
  }

  // Integrated linear-frequency chirp: phase(t) = 2*pi*(f0*t + (f1-f0)*t^2/(2*T)).
  // The frequency at t = T is f1. A cosine taper is applied at both edges.
  function synthesizePCM(frame, profile) {
    if (!validateProfile(profile)) throw new RangeError('Invalid or aliased acoustic profile');
    const frameBytes = asBytes(frame);
    if (!frameBytes || !frameBytes.length) throw new RangeError('Frame must be nonempty bytes');
    const sr = profile.sampleRate;
    const symSamples = Math.round((profile.baudMs / 1000) * sr);
    const preambleSamples = Math.round((profile.preambleMs / 1000) * sr);
    const dataFreqs = getDataFreqs(profile);
    const totalSamples = preambleSamples + symbolCount(frameBytes.length) * symSamples;
    if (!Number.isSafeInteger(totalSamples) || totalSamples > MAX_WAVEFORM_SAMPLES) {
      throw new RangeError('Waveform exceeds ' + MAX_WAVEFORM_SAMPLES + ' samples');
    }
    const bits = frameToBits(frameBytes);
    const symbols = bitsToSymbols(bits);
    const pcm = new Float32Array(totalSamples);

    const f0 = profile.freqs[0], f1 = profile.freqs[5];
    const duration = preambleSamples / sr;
    const ramp = Math.max(1, Math.min(Math.round(preambleSamples * 0.1), Math.round(symSamples * 0.3)));
    for (let n = 0; n < preambleSamples; n++) {
      const t = n / sr;
      const phase = 2 * Math.PI * (f0 * t + 0.5 * (f1 - f0) * t * t / duration);
      let env = 1;
      if (n < ramp) env = 0.5 * (1 - Math.cos(Math.PI * n / ramp));
      else if (n > preambleSamples - ramp) {
        env = 0.5 * (1 - Math.cos(Math.PI * (preambleSamples - n) / ramp));
      }
      pcm[n] = Math.sin(phase) * 0.88 * env;
    }

    // Data symbols use phase that is continuous within each symbol, from a
    // local time origin, plus a raised-cosine taper on both edges.
    const rollOff = Math.max(1, Math.round(symSamples * 0.12));
    // Each symbol has the same local phase origin. Reuse its exact sampled
    // tone so repeated symbols do not recompute thousands of trig calls.
    const tones = dataFreqs.map(freq => {
      const tone = new Float32Array(symSamples);
      for (let n = 0; n < symSamples; n++) {
        let w = 1;
        if (n < rollOff) w = 0.5 * (1 - Math.cos(Math.PI * n / rollOff));
        else if (n >= symSamples - rollOff) {
          w = 0.5 * (1 - Math.cos(Math.PI * (symSamples - n) / rollOff));
        }
        tone[n] = Math.sin(2 * Math.PI * freq * (n / sr)) * 0.82 * w;
      }
      return tone;
    });
    for (let s = 0; s < symbols.length; s++) {
      pcm.set(tones[symbols[s]], preambleSamples + s * symSamples);
    }
    return { pcm, sampleRate: sr, symSamples, preambleSamples, numSymbols: symbols.length, dataFreqs, bits };
  }

  // RIFF/WAVE, 16-bit PCM, mono. Values outside [-1, 1] are rejected rather
  // than silently clipped; non-finite values are rejected as well.
  function encodeWAV(pcm, sampleRate) {
    if (!Number.isSafeInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) {
      throw new RangeError('Invalid WAV sample rate');
    }
    const isFloatArray = ArrayBuffer.isView(pcm) &&
      (pcm.BYTES_PER_ELEMENT === 4 || pcm.BYTES_PER_ELEMENT === 8) &&
      /Float(32|64)Array/.test(Object.prototype.toString.call(pcm));
    if (!isFloatArray && !Array.isArray(pcm)) throw new TypeError('PCM must be a float array');
    for (let i = 0; i < pcm.length; i++) {
      if (!Number.isFinite(pcm[i]) || pcm[i] < -1 || pcm[i] > 1) {
        throw new RangeError('PCM sample ' + i + ' is outside [-1, 1]');
      }
    }
    const numSamples = pcm.length;
    const dataSize = numSamples * 2;
    if (44 + dataSize > 0xFFFFFFFF) throw new RangeError('WAV exceeds RIFF size limit');
    const buf = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buf);
    let o = 0;
    function str4(s) { for (let i = 0; i < 4; i++) view.setUint8(o++, s.charCodeAt(i)); }
    function u32(v) { view.setUint32(o, v, true); o += 4; }
    function u16(v) { view.setUint16(o, v, true); o += 2; }
    str4('RIFF'); u32(36 + dataSize); str4('WAVE');
    str4('fmt '); u32(16); u16(1); u16(1); u32(sampleRate); u32(sampleRate * 2); u16(2); u16(16);
    str4('data'); u32(dataSize);
    for (let i = 0; i < numSamples; i++) {
      const s = pcm[i];
      view.setInt16(o, Math.round(s < 0 ? s * 0x8000 : s * 0x7FFF), true);
      o += 2;
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  function seededRandom(seed = 42) {
    if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xFFFFFFFF) {
      throw new RangeError('Seed must be a uint32 integer');
    }
    let state = seed >>> 0;
    return () => { state = (Math.imul(1664525, state) + 1013904223) >>> 0; return state / 4294967296; };
  }

  // Marsaglia polar Box-Muller, avoiding log(0) and division by zero.
  function gaussian(rng) {
    if (typeof rng !== 'function') throw new TypeError('Random source must be a function');
    for (let attempt = 0; attempt < 1024; attempt++) {
      const a = rng(), b = rng();
      if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || a >= 1 || b < 0 || b >= 1) {
        throw new RangeError('Random samples must be in [0,1)');
      }
      const u = a * 2 - 1, v = b * 2 - 1, s = u * u + v * v;
      if (s > 0 && s < 1) return u * Math.sqrt(-2 * Math.log(s) / s);
    }
    throw new RangeError('Random source did not produce a Gaussian sample');
  }

  // SNR = 10*log10(Psignal / Pnoise). Signal power is the mean square of the
  // whole waveform, including the preamble. A zero-power signal is rejected.
  function addAWGN(pcm, snrDb, rng = seededRandom(42)) {
    const data = asPcm(pcm);
    if (!data || !Number.isFinite(snrDb) || snrDb < -100 || snrDb > 100 || !data.length) {
      throw new RangeError('Require nonempty PCM and SNR between -100 and 100 dB');
    }
    let sigPow = 0;
    for (let i = 0; i < data.length; i++) sigPow += data[i] * data[i];
    sigPow /= data.length;
    if (!(sigPow > 0)) throw new RangeError('Signal power must be positive');
    const noiseStd = Math.sqrt(sigPow / Math.pow(10, snrDb / 10));
    if (!Number.isFinite(noiseStd)) throw new RangeError('Noise scale overflow');
    const out = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) out[i] = data[i] + gaussian(rng) * noiseStd;
    return out;
  }

  function addMultipath(pcm, sampleRate, delayMs, attenuation) {
    const data = asPcm(pcm);
    if (!data) throw new TypeError('PCM must be a sample array');
    if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new RangeError('Invalid sample rate');
    if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 1000) throw new RangeError('Invalid echo delay');
    if (!Number.isFinite(attenuation) || attenuation < 0 || attenuation > 1) throw new RangeError('Invalid echo attenuation');
    const delaySamp = Math.round((delayMs / 1000) * sampleRate);
    const out = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) {
      out[i] = data[i] + (i >= delaySamp ? data[i - delaySamp] * attenuation : 0);
    }
    return out;
  }

  // Always returns a fresh Float32Array, even with no channel ops requested,
  // so the caller's input is never aliased by the result.
  function simulateChannel(pcm, sampleRate, opts) {
    const data = asPcm(pcm);
    if (!data || !data.length) throw new TypeError('PCM must be a nonempty sample array');
    const o = opts || {};
    let out = Float32Array.from(data);
    if (o.snrDb != null) out = addAWGN(out, o.snrDb, seededRandom(o.seed ?? 42));
    if (Number.isFinite(o.multipathDelayMs) && Number.isFinite(o.multipathAtten) &&
        o.multipathDelayMs > 0 && o.multipathAtten > 0) {
      out = addMultipath(out, sampleRate, o.multipathDelayMs, o.multipathAtten);
    }
    return out;
  }

  // Goertzel power at an arbitrary target frequency. The returned value is
  // |X(f)|^2; the 1/N^2 scale cancels in the argmax across tone candidates.
  function goertzelMag(samples, start, N, targetFreq, sampleRate) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(N) ||
        !Number.isFinite(targetFreq) || targetFreq < 0 ||
        !Number.isFinite(sampleRate) || sampleRate <= 0 ||
        N < 1 || start < 0 || start + N > samples.length) {
      throw new RangeError('Goertzel window out of bounds');
    }
    const k = (N * targetFreq) / sampleRate;
    const omega = (2 * Math.PI * k) / N;
    const coeff = 2 * Math.cos(omega);
    let s1 = 0, s2 = 0;
    for (let n = 0; n < N; n++) {
      const s0 = samples[start + n] + coeff * s1 - s2;
      s2 = s1; s1 = s0;
    }
    const real = s1 - s2 * Math.cos(omega);
    const imag = s2 * Math.sin(omega);
    return real * real + imag * imag;
  }

  function detectSymbols(pcm, profile) {
    const data = asPcm(pcm);
    if (!data) throw new TypeError('PCM must be a sample array');
    if (data.length > MAX_WAVEFORM_SAMPLES) {
      throw new RangeError('Waveform exceeds ' + MAX_WAVEFORM_SAMPLES + ' samples');
    }
    if (!validateProfile(profile)) throw new RangeError('Invalid acoustic profile');
    const sr = profile.sampleRate;
    const symSamples = Math.round((profile.baudMs / 1000) * sr);
    const preambleSamples = Math.round((profile.preambleMs / 1000) * sr);
    const dataFreqs = getDataFreqs(profile);
    const numSymbols = Math.max(0, Math.floor((data.length - preambleSamples) / symSamples));
    const symbols = [], energies = [];
    for (let s = 0; s < numSymbols; s++) {
      const offset = preambleSamples + s * symSamples;
      const mags = dataFreqs.map(f => goertzelMag(data, offset, symSamples, f, sr));
      energies.push(mags);
      let best = 0, bestMag = mags[0];
      for (let k = 1; k < mags.length; k++) if (mags[k] > bestMag) { bestMag = mags[k]; best = k; }
      symbols.push(best);
    }
    return { symbols, energies, numSymbols, symSamples, preambleSamples, dataFreqs };
  }

  function demodulate(pcm, profile) {
    const { symbols, energies, numSymbols, preambleSamples } = detectSymbols(pcm, profile);
    const bits = symbolsToBits(symbols);
    const frame = bitsToFrame(bits);
    let parsed = parseFrame(frame);
    // The integrated-phase chirp is verified, not decorative: an accepted
    // frame must carry at least a small share of the waveform's energy in
    // the preamble region. A silent or noise-only preamble fails here, so a
    // bare data region cannot fabricate a frame boundary. Genuine low-SNR
    // signals keep comparable power in both regions and are decided
    // downstream by the frame checks.
    if (parsed.ok && preambleSamples > 0 && pcm.length > preambleSamples) {
      let prePow = 0;
      for (let i = 0; i < preambleSamples; i++) prePow += pcm[i] * pcm[i];
      prePow /= preambleSamples;
      let dataPow = 0;
      for (let i = preambleSamples; i < pcm.length; i++) dataPow += pcm[i] * pcm[i];
      dataPow /= (pcm.length - preambleSamples);
      if (dataPow > 0 && prePow < dataPow * 0.05) {
        parsed = { ...parsed, ok: false, reason: 'Missing or weak preamble', payload: null };
      }
    }
    // A real frame ends on a whole-byte boundary: four symbols per byte.
    // Extra symbols beyond that are trailing data the byte assembler would
    // otherwise drop silently, so the decode is rejected honestly.
    const trailingBits = bits.length - frame.length * 8;
    if (parsed.ok && trailingBits > 0) {
      parsed = { ...parsed, ok: false, reason: 'Trailing symbol data', payload: null };
    }
    let payloadStr = '';
    if (parsed.ok) {
      try { payloadStr = bytesToStr(parsed.payload); } catch (_) { payloadStr = ''; }
    }
    return { symbols, energies, bits, frame, parsed, payloadStr, numSymbols, trailingBits };
  }

  // Rough in-band tone contrast, not a calibrated SNR meter. It compares the
  // strongest of the four candidate bins against the mean of the other three.
  function estimateSNR(energies) {
    if (!energies || !energies.length) return 0;
    let sigSum = 0, noiseSum = 0, counted = 0;
    for (const mags of energies) {
      if (!mags || typeof mags.length !== 'number' || mags.length < 2) continue;
      // Sanitise before sorting: NaN compares false and would poison the
      // descending order and every downstream average.
      const clean = Array.from(mags, v => Number.isFinite(v) && v >= 0 ? v : 0);
      clean.sort((a, b) => b - a);
      sigSum += clean[0];
      let n = 0;
      for (let i = 1; i < clean.length; i++) n += clean[i];
      noiseSum += n / (clean.length - 1);
      counted++;
    }
    if (!counted) return 0;
    const sigAvg = sigSum / counted;
    const noiseAvg = Math.max(noiseSum / counted, 1e-12);
    return 10 * Math.log10(Math.max(sigAvg, 1e-12) / noiseAvg);
  }

  // Frame success rate vs input SNR. Both branches use the same seeded noise
  // realisation, the same symbol duration and the same Goertzel detector.
  // Rates are measured counts, never theoretical curves.
  async function runBERSweep(payloadStr, profile, snrPoints, trialsPerPoint, onProgress, seed = 42) {
    if (onProgress != null && typeof onProgress !== 'function') {
      throw new TypeError('onProgress must be a function');
    }
    if (!Number.isInteger(trialsPerPoint) || trialsPerPoint < 1 || trialsPerPoint > 1000) {
      throw new RangeError('Trials must be between 1 and 1000');
    }
    if (!Array.isArray(snrPoints) || !snrPoints.length || snrPoints.length > 32 ||
        !snrPoints.every(s => Number.isFinite(s) && s >= -100 && s <= 100)) {
      throw new RangeError('Require 1 to 32 SNR points between -100 and 100 dB');
    }
    if (!Number.isInteger(seed) || seed < 0 || seed > 0xFFFFFFFF) throw new RangeError('Seed must be uint32');
    const payloadBytes = strToBytes(payloadStr);
    const synth = synthesizePCM(buildFrame(payloadBytes).frame, profile);
    const uncoded = synthesizePCM(buildUncodedFrame(payloadBytes), profile);
    if ((synth.pcm.length + uncoded.pcm.length) * trialsPerPoint * snrPoints.length > 1000000000) {
      throw new RangeError('Sweep exceeds the sample budget; shorten the payload or reduce trials');
    }
    const yieldToHost = () => new Promise(resolve => global.setTimeout(resolve, 0));
    const results = [];
    for (let pi = 0; pi < snrPoints.length; pi++) {
      const snrDb = snrPoints[pi];
      let uncodedOk = 0, codedOk = 0;
      for (let t = 0; t < trialsPerPoint; t++) {
        const trialSeed = (seed + pi * 100003 + t) >>> 0;
        if (demodulate(addAWGN(synth.pcm, snrDb, seededRandom(trialSeed)), profile).parsed.ok) codedOk++;
        const raw = addAWGN(uncoded.pcm, snrDb, seededRandom(trialSeed));
        const rawFrame = bitsToFrame(symbolsToBits(detectSymbols(raw, profile).symbols));
        if (parseUncodedFrame(rawFrame)) uncodedOk++;
        if (onProgress && (t + 1) % 4 === 0) await yieldToHost();
      }
      results.push({
        snrDb,
        codedRate: codedOk / trialsPerPoint,
        uncodedRate: uncodedOk / trialsPerPoint,
        codedSuccesses: codedOk, uncodedSuccesses: uncodedOk, trials: trialsPerPoint, seed,
        codedDurationMs: synth.pcm.length / profile.sampleRate * 1000,
        uncodedDurationMs: uncoded.pcm.length / profile.sampleRate * 1000,
      });
      if (onProgress) {
        onProgress({ done: pi + 1, total: snrPoints.length, point: results[results.length - 1] });
        await yieldToHost();
      }
    }
    return results;
  }

  function symbolCount(frameLen) {
    if (!Number.isSafeInteger(frameLen) || frameLen < 1) throw new RangeError('Invalid frame length');
    return Math.ceil(frameLen * 8 / 2);
  }
  // Durations are derived from integer sample counts, not from the nominal
  // millisecond parameters. Rounding to whole samples changes the real
  // airtime by up to one sample per symbol.
  function sampleCounts(frameLen, profile) {
    if (!Number.isSafeInteger(frameLen) || frameLen < 1) throw new RangeError('Invalid frame length');
    if (!validateProfile(profile)) throw new RangeError('Invalid acoustic profile');
    const symSamples = Math.round((profile.baudMs / 1000) * profile.sampleRate);
    const preambleSamples = Math.round((profile.preambleMs / 1000) * profile.sampleRate);
    const total = preambleSamples + symbolCount(frameLen) * symSamples;
    return { symSamples, preambleSamples, total };
  }
  function estimateDurationMs(frameLen, profile) {
    const { total } = sampleCounts(frameLen, profile);
    return total / profile.sampleRate * 1000;
  }
  // Gross bits over the whole frame divided by total airtime. It is not a
  // user information rate; the payload is only a fraction of frame bits.
  function estimateBitrate(frameLen, profile) {
    const durSec = estimateDurationMs(frameLen, profile) / 1000;
    return Math.round(frameLen * 8 / durSec);
  }
  function estimatePayloadRate(payloadLen, profile) {
    if (!Number.isSafeInteger(payloadLen) || payloadLen < 1 || payloadLen > MAX_PAYLOAD_BYTES) {
      throw new RangeError('Payload length must be 1..' + MAX_PAYLOAD_BYTES + ' bytes');
    }
    if (!validateProfile(profile)) throw new RangeError('Invalid acoustic profile');
    const frameLen = 4 + payloadLen * 2 + 4;
    return Math.round(payloadLen * 8 / (estimateDurationMs(frameLen, profile) / 1000));
  }

  global.AirCastDSP = {
    FRAME_MARKER, UNCODED_MARKER, LEGACY_MARKERS, MAX_PAYLOAD_BYTES, MAX_WAVEFORM_SAMPLES,
    crc32, CRC32_TABLE,
    hammingEncode4bits, hammingDecode7bits, hammingEncode, hammingDecode,
    parity8, secdedEncode4bits, secdedDecodeByte,
    SYNDROME_POS, buildFrame, parseFrame, buildUncodedFrame, parseUncodedFrame,
    strToBytes, bytesToStr, bytesToHex, frameToHexDump, bitStreamStr,
    sha256Hex, pcmBytesLE, buildAuditReport,
    PROFILES, validateProfile, getDataFreqs, frameToBits, bitsToSymbols,
    synthesizePCM, encodeWAV,
    addAWGN, addMultipath, simulateChannel, seededRandom, gaussian,
    goertzelMag, detectSymbols, symbolsToBits, bitsToFrame, demodulate,
    estimateSNR, runBERSweep,
    symbolCount, sampleCounts, estimateDurationMs, estimateBitrate, estimatePayloadRate,
  };

})(typeof window !== 'undefined' ? window : globalThis);
