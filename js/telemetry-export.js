/**
 * AirCast / telemetry-export.js
 * Signed telemetry and channel-audit transcripts. A transcript is a closed
 * object {kind, meta, records, signature_sha256} rendered three ways:
 * JSON, CSV and Markdown. All three carry the same signed content, so the
 * same SHA-256 digest verifies a paste of any of them. The signature is a
 * FIPS 180-4 integrity digest over canonical JSON; it detects tampering but
 * it is not a keyed authenticator, and the UI says so.
 *
 * CSV cells are escaped against spreadsheet formula injection. The URL
 * hash codec bookmarks a closed state object under #aircast=...
 * Exports window.AirCastExport.
 */
(function (global) {
  'use strict';
  const Math = global.Math;
  const Number = global.Number;

  function dsp() {
    const d = global.AirCastDSP;
    if (!d) throw new Error('AirCastDSP must load before telemetry-export.js');
    return d;
  }

  const KIND = 'aircast-transcript-v1';
  const MAX_RECORDS = 500;
  const MAX_META_KEYS = 24;
  const MAX_STR = 200;

  // Closed record schema shared by emitters, parsers and the verifier.
  // Types: int (safe integer), num (finite number), numOrNull, bool, str.
  const RECORD_COLUMNS = Object.freeze([
    Object.freeze({ key: 'seq', type: 'int' }),
    Object.freeze({ key: 'preset', type: 'str' }),
    Object.freeze({ key: 'snr_db', type: 'numOrNull' }),
    Object.freeze({ key: 'decode_ok', type: 'bool' }),
    Object.freeze({ key: 'ber', type: 'num' }),
    Object.freeze({ key: 'bit_errors', type: 'int' }),
    Object.freeze({ key: 'total_bits', type: 'int' }),
    Object.freeze({ key: 'corrections', type: 'int' }),
    Object.freeze({ key: 'detected', type: 'int' }),
    Object.freeze({ key: 'frame_sha256', type: 'str' }),
  ]);
  const RECORD_KEYS = Object.freeze(RECORD_COLUMNS.map(c => c.key));

  // ---------------------------------------------------------------- c14n
  // Canonical JSON: object keys sorted, arrays in order, primitives via
  // JSON.stringify. Non-finite numbers, undefined, functions, cycles and
  // non-plain objects are rejected so the signed form is unambiguous.
  function canonicalJson(value) {
    const seen = new Set();
    const walk = v => {
      if (v === null) return 'null';
      const t = typeof v;
      if (t === 'boolean') return v ? 'true' : 'false';
      if (t === 'number') {
        if (!Number.isFinite(v)) throw new TypeError('Non-finite number cannot be canonicalized');
        return JSON.stringify(v);
      }
      if (t === 'string') return JSON.stringify(v);
      if (t === 'object') {
        if (seen.has(v)) throw new TypeError('Cyclic value cannot be canonicalized');
        seen.add(v);
        try {
          if (Array.isArray(v)) return '[' + v.map(walk).join(',') + ']';
          if (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) {
            throw new TypeError('Non-plain object cannot be canonicalized');
          }
          const keys = Object.keys(v).sort();
          return '{' + keys.map(k => JSON.stringify(k) + ':' + walk(v[k])).join(',') + '}';
        } finally { seen.delete(v); }
      }
      throw new TypeError('Unsupported value in canonical JSON');
    };
    return walk(value);
  }

  function validateRecord(rec) {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
    const keys = Object.keys(rec).sort();
    if (JSON.stringify(keys) !== JSON.stringify(RECORD_KEYS.slice().sort())) return false;
    for (const col of RECORD_COLUMNS) {
      const v = rec[col.key];
      switch (col.type) {
        case 'int': if (!Number.isSafeInteger(v) || v < 0) return false; break;
        case 'num': if (!Number.isFinite(v)) return false; break;
        case 'numOrNull': if (v !== null && !Number.isFinite(v)) return false; break;
        case 'bool': if (typeof v !== 'boolean') return false; break;
        case 'str': if (typeof v !== 'string' || v.length > MAX_STR) return false; break;
        default: return false;
      }
    }
    return true;
  }

  function validateMeta(meta) {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
    const keys = Object.keys(meta);
    if (keys.length > MAX_META_KEYS) return false;
    return keys.every(k => {
      if (typeof k !== 'string' || !k.length || k.length > 40) return false;
      const v = meta[k];
      if (typeof v === 'string') return v.length <= MAX_STR;
      if (typeof v === 'boolean' || v === null) return true;
      return Number.isFinite(v);
    });
  }

  function signContent(kind, meta, records) {
    return dsp().sha256Hex(dsp().strToBytes(canonicalJson({ kind, meta, records })));
  }

  function setOwnKey(obj, key, value) {
    Object.defineProperty(obj, key, { value: value, writable: true, enumerable: true, configurable: true });
  }

  function buildTranscript(meta, records) {
    if (!validateMeta(meta)) throw new TypeError('Invalid transcript metadata');
    if (!Array.isArray(records) || records.length > MAX_RECORDS ||
        !records.every(validateRecord)) {
      throw new TypeError('Invalid transcript records');
    }
    const cleanMeta = {};
    for (const k of Object.keys(meta).sort()) setOwnKey(cleanMeta, k, meta[k]);
    const cleanRecords = records.map(r => {
      const out = {};
      for (const col of RECORD_COLUMNS) out[col.key] = r[col.key];
      return out;
    });
    return {
      kind: KIND, meta: cleanMeta, records: cleanRecords,
      signature_sha256: signContent(KIND, cleanMeta, cleanRecords),
    };
  }

  function verifyTranscript(input) {
    let t = input;
    if (typeof t === 'string') {
      try { t = JSON.parse(t); } catch (_) {
        return { ok: false, reason: 'not valid JSON', recordCount: 0 };
      }
    }
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      return { ok: false, reason: 'transcript is not an object', recordCount: 0 };
    }
    if (t.kind !== KIND) return { ok: false, reason: 'unrecognized kind tag', recordCount: 0 };
    if (!validateMeta(t.meta)) return { ok: false, reason: 'metadata failed validation', recordCount: 0 };
    if (!Array.isArray(t.records) || t.records.length > MAX_RECORDS ||
        !t.records.every(validateRecord)) {
      return { ok: false, reason: 'records failed validation', recordCount: 0 };
    }
    if (typeof t.signature_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(t.signature_sha256)) {
      return { ok: false, reason: 'missing or malformed signature', recordCount: t.records.length };
    }
    const expected = signContent(t.kind, t.meta, t.records);
    return {
      ok: expected === t.signature_sha256,
      reason: expected === t.signature_sha256 ? 'signature verified' : 'signature mismatch',
      expected, actual: t.signature_sha256, recordCount: t.records.length,
      transcript: { kind: t.kind, meta: t.meta, records: t.records, signature_sha256: t.signature_sha256 },
    };
  }

  // ---------------------------------------------------------------- CSV
  // OWASP spreadsheet-injection defense: a cell beginning with =, +, -, @,
  // tab or CR is prefixed with a single quote before normal CSV quoting.
  function csvEscape(value) {
    let s = value === null ? '' : String(value);
    // Formula triggers count after leading whitespace or invisible format characters
    // too, and a literal leading escape apostrophe is itself escaped so parsing can
    // round-trip the exact text.
    const formula = /^[\t\r\n]/.test(s) || /^[\p{White_Space}\p{Cc}\p{Cf}\p{M}]*[=+\-@]/u.test(s)
      || /^'[\p{White_Space}\p{Cc}\p{Cf}\p{M}]*[=+\-@]/u.test(s);
    if (typeof value !== 'number' && formula) s = "'" + s;
    if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
  }
  function csvUnescapeText(s) {
    return s.replace(/^'(?=[\p{White_Space}\p{Cc}\p{Cf}\p{M}]*[=+\-@\t\r])/u, '');
  }

  function parseCsv(text) {
    if (typeof text !== 'string' || !text.length) throw new TypeError('CSV text must be nonempty');
    const rows = [];
    let row = [], field = '', inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else field += ch;
      } else if (ch === '"') {
        if (field !== '') throw new Error('CSV quote inside an unquoted field');
        inQuotes = true;
      } else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(field); field = '';
        if (row.length > 1 || row[0] !== '') rows.push(row);
        row = [];
      } else field += ch;
    }
    if (inQuotes) throw new Error('CSV has an unterminated quote');
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  function cellText(v) {
    if (v === null) return '';
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    return String(v);
  }

  function typedCell(raw, type) {
    switch (type) {
      case 'int': {
        if (!/^-?\d+$/.test(raw)) return { ok: false };
        const n = Number(raw);
        return Number.isSafeInteger(n) && n >= 0 ? { ok: true, value: n } : { ok: false };
      }
      case 'num': {
        if (raw === '') return { ok: false };
        const n = Number(raw);
        return Number.isFinite(n) ? { ok: true, value: n } : { ok: false };
      }
      case 'numOrNull':
        if (raw === '') return { ok: true, value: null };
        { const n = Number(raw); return Number.isFinite(n) ? { ok: true, value: n } : { ok: false }; }
      case 'bool':
        if (raw === 'true') return { ok: true, value: true };
        if (raw === 'false') return { ok: true, value: false };
        return { ok: false };
      case 'str': return raw.length <= MAX_STR ? { ok: true, value: csvUnescapeText(raw) } : { ok: false };
      default: return { ok: false };
    }
  }

  function metaValueToText(v) { return v === null ? '' : String(v); }
  function metaValueFromText(s) {
    if (s === '') return null;
    if (s === 'true') return true;
    if (s === 'false') return false;
    const n = Number(s);
    return Number.isFinite(n) && String(n) === s ? n : s;
  }

  function transcriptToCsv(t) {
    const lines = [csvEscape('kind') + ',' + csvEscape(t.kind)];
    for (const k of Object.keys(t.meta).sort()) {
      lines.push('meta,' + csvEscape(k) + ',' + csvEscape(typeof t.meta[k] === 'number' ? t.meta[k] : metaValueToText(t.meta[k])));
    }
    lines.push(RECORD_KEYS.join(','));
    for (const r of t.records) {
      lines.push(RECORD_COLUMNS.map(c => csvEscape(typeof r[c.key] === 'number' ? r[c.key] : cellText(r[c.key]))).join(','));
    }
    lines.push('signature_sha256,' + t.signature_sha256);
    return lines.join('\n') + '\n';
  }

  function tableToTranscript(kind, meta, header, rows, signature) {
    if (kind !== KIND) throw new Error('bad kind tag');
    if (JSON.stringify(header) !== JSON.stringify(RECORD_KEYS.slice())) {
      throw new Error('unexpected record columns');
    }
    const records = rows.map(cells => {
      if (cells.length !== RECORD_COLUMNS.length) throw new Error('record width mismatch');
      const rec = {};
      RECORD_COLUMNS.forEach((c, i) => {
        const parsed = typedCell(cells[i], c.type);
        if (!parsed.ok) throw new Error('bad cell in column ' + c.key);
        rec[c.key] = parsed.value;
      });
      return rec;
    });
    return { kind, meta, records, signature_sha256: signature };
  }

  function csvToTranscript(text) {
    const rows = parseCsv(text);
    if (!rows.length) throw new Error('empty CSV');
    const meta = {};
    let i = 0, kind = null, signature = null, header = null;
    const dataRows = [];
    for (; i < rows.length; i++) {
      const r = rows[i];
      if (r[0] === 'kind' && r.length === 2) { kind = r[1]; continue; }
      if (r[0] === 'meta' && r.length === 3) { setOwnKey(meta, r[1], metaValueFromText(r[2])); continue; }
      if (r[0] === 'signature_sha256' && r.length === 2) { signature = r[1]; continue; }
      if (header === null) { header = r; continue; }
      dataRows.push(r);
    }
    if (!signature) throw new Error('missing signature row');
    return tableToTranscript(kind, meta, header, dataRows, signature);
  }

  // ---------------------------------------------------------------- MD
  function mdEscape(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
  }
  function mdUnescape(s) {
    return s.replace(/\\(.)/g, '$1');
  }

  function transcriptToMarkdown(t) {
    const lines = ['## AirCast signed transcript', '', 'kind: ' + t.kind];
    for (const k of Object.keys(t.meta).sort()) {
      lines.push('meta.' + k + ': ' + mdEscape(metaValueToText(t.meta[k])));
    }
    lines.push('');
    lines.push('| ' + RECORD_KEYS.join(' | ') + ' |');
    lines.push('| ' + RECORD_KEYS.map(() => '---').join(' | ') + ' |');
    for (const r of t.records) {
      lines.push('| ' + RECORD_COLUMNS.map(c => mdEscape(cellText(r[c.key]))).join(' | ') + ' |');
    }
    lines.push('');
    lines.push('signature_sha256: ' + t.signature_sha256);
    return lines.join('\n') + '\n';
  }

  function mdSplitRow(line) {
    const cells = [];
    let cur = '', esc = false;
    const body = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    for (const ch of body) {
      if (esc) { cur += '\\' + ch; esc = false; }
      else if (ch === '\\') esc = true;
      else if (ch === '|') { cells.push(mdUnescape(cur.trim())); cur = ''; }
      else cur += ch;
    }
    cells.push(mdUnescape(cur.trim()));
    return cells;
  }

  function markdownToTranscript(text) {
    if (typeof text !== 'string' || !text.length) throw new TypeError('Markdown text must be nonempty');
    const lines = text.split(/\r?\n/);
    const meta = {};
    let kind = null, signature = null;
    const table = [];
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const sigMatch = /^signature_sha256:\s*([0-9a-f]{64})\s*$/.exec(line);
      if (sigMatch) { signature = sigMatch[1]; continue; }
      const kindMatch = /^kind:\s*(.+)$/.exec(line);
      if (kindMatch) { kind = kindMatch[1].trim(); continue; }
      const metaMatch = /^meta\.([A-Za-z0-9_]{1,40}):\s*(.*)$/.exec(line);
      if (metaMatch) { setOwnKey(meta, metaMatch[1], metaValueFromText(mdUnescape(metaMatch[2]))); continue; }
      if (line.startsWith('|')) {
        const cells = mdSplitRow(line);
        if (cells.every(c => /^-+$/.test(c))) continue;
        table.push(cells);
        continue;
      }
      if (line.startsWith('#')) continue;
      throw new Error('unrecognized markdown line: ' + line.slice(0, 30));
    }
    if (!signature) throw new Error('missing signature line');
    if (!table.length) throw new Error('missing record table');
    return tableToTranscript(kind, meta, table[0], table.slice(1), signature);
  }

  function transcriptToJson(t) { return JSON.stringify(t, null, 2) + '\n'; }

  function detectFormat(text) {
    if (typeof text !== 'string') return null;
    const s = text.trim();
    if (!s) return null;
    if (s[0] === '{') return 'json';
    if (/^kind\s*[,:\n]/.test(s)) return 'csv';
    if (/signature_sha256:/.test(s) && s.includes('|')) return 'markdown';
    return null;
  }

  function verifyExport(text) {
    const format = detectFormat(text);
    if (!format) return { ok: false, format: null, reason: 'unrecognized export format', recordCount: 0 };
    try {
      if (format === 'json') return { ...verifyTranscript(text), format };
      const t = format === 'csv' ? csvToTranscript(text) : markdownToTranscript(text);
      return { ...verifyTranscript(t), format };
    } catch (e) {
      return { ok: false, format, reason: 'parse failed: ' + e.message, recordCount: 0 };
    }
  }

  // ---------------------------------------------------------------- hash
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function b64urlEncode(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const b0 = bytes[i], b1 = i + 1 < bytes.length ? bytes[i + 1] : null, b2 = i + 2 < bytes.length ? bytes[i + 2] : null;
      s += B64[b0 >> 2] + B64[((b0 & 3) << 4) | (b1 === null ? 0 : b1 >> 4)];
      s += b1 === null ? '' : B64[((b1 & 15) << 2) | (b2 === null ? 0 : b2 >> 6)];
      s += b2 === null ? '' : B64[b2 & 63];
    }
    return s.replace(/\+/g, '-').replace(/\//g, '_');
  }
  function b64urlDecode(str) {
    if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+$/.test(str) || str.length % 4 === 1) return null;
    const s = str.replace(/-/g, '+').replace(/_/g, '/');
    const out = [];
    for (let i = 0; i < s.length; i += 4) {
      const c = [0, 1, 2, 3].map(k => (i + k < s.length ? B64.indexOf(s[i + k]) : -1));
      if (c[0] < 0 || c[1] < 0) return null;
      out.push((c[0] << 2) | (c[1] >> 4));
      if (c[2] < 0) { if (i + 4 < s.length) return null; continue; }
      out.push(((c[1] & 15) << 4) | (c[2] >> 2));
      if (c[3] < 0) { if (i + 4 < s.length) return null; continue; }
      out.push(((c[2] & 3) << 6) | c[3]);
    }
    return Uint8Array.from(out);
  }

  const STATE_KEYS = Object.freeze(['v', 'profile', 'preset', 'payload', 'station', 'channel']);
  const MAX_STATE_PAYLOAD = 2048;

  function validateState(state) {
    if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
    for (const k of Object.keys(state)) if (!STATE_KEYS.includes(k)) return null;
    if (state.v !== 1) return null;
    const d = dsp();
    if (state.profile != null && !d.PROFILES[state.profile]) return null;
    if (state.preset != null && !['quiz', 'beacon', 'token'].includes(state.preset)) return null;
    if (state.payload != null && (typeof state.payload !== 'string' || !state.payload.length ||
        state.payload.length > MAX_STATE_PAYLOAD)) return null;
    const stations = global.AirCastAQI ? global.AirCastAQI.STATIONS : null;
    if (state.station != null && (!stations || !stations.some(s => s.id === state.station))) return null;
    const lab = global.AirCastLab;
    if (state.channel != null && (!lab || !lab.CHANNEL_PRESETS.some(p => p.id === state.channel))) return null;
    return {
      v: 1,
      profile: state.profile == null ? undefined : state.profile,
      preset: state.preset == null ? undefined : state.preset,
      payload: state.payload == null ? undefined : state.payload,
      station: state.station == null ? undefined : state.station,
      channel: state.channel == null ? undefined : state.channel,
    };
  }

  function encodeState(state) {
    const clean = validateState(state);
    if (!clean) throw new TypeError('Invalid bookmark state');
    const compact = {};
    for (const k of STATE_KEYS) if (clean[k] !== undefined) compact[k] = clean[k];
    return '#aircast=' + b64urlEncode(dsp().strToBytes(canonicalJson(compact)));
  }

  function decodeState(hash) {
    if (typeof hash !== 'string') return null;
    const m = /^#aircast=([A-Za-z0-9_-]+)$/.exec(hash.trim());
    if (!m) return null;
    const bytes = b64urlDecode(m[1]);
    if (!bytes || bytes.length > 4096) return null;
    let parsed;
    try { parsed = JSON.parse(dsp().bytesToStr(bytes)); } catch (_) { return null; }
    return validateState(parsed);
  }

  function applyHashState(hash) {
    const state = decodeState(hash == null && typeof location !== 'undefined' ? location.hash : hash);
    if (!state) return null;
    const app = global.AirCastApp;
    const aqi = global.AirCastAQI;
    const lab = global.AirCastLab;
    if (state.profile && app && app.setProfile) app.setProfile(state.profile);
    if (state.preset && app && app.presets) app.applyPayload(app.presets[state.preset], state.preset);
    else if (state.payload && app && app.applyPayload) app.applyPayload(state.payload, null);
    if (state.station && aqi) {
      aqi.setStation(state.station);
      const sel = document.getElementById('aqiStationSelect');
      if (sel) sel.value = state.station;
      if (aqi.updateDashboard) aqi.updateDashboard();
    }
    if (state.channel && lab) lab.selectPreset(state.channel);
    return state;
  }

  function currentState() {
    const app = global.AirCastApp;
    const aqi = global.AirCastAQI;
    const lab = global.AirCastLab;
    const state = { v: 1 };
    if (app && app.getState) state.profile = app.getState().profileId;
    const input = document.getElementById('payloadInput');
    if (input && input.value) state.payload = input.value;
    if (aqi && aqi.getStation) state.station = aqi.getStation().id;
    if (lab && lab.CHANNEL_PRESETS) {
      const active = document.querySelector('#labPresets button.active[data-lab-preset]');
      if (active) state.channel = active.dataset.labPreset;
    }
    return state;
  }

  // ---------------------------------------------------------------- UI
  const runLog = [];
  function logRun(rec) {
    if (!rec || typeof rec !== 'object') return;
    runLog.push({ ...rec, seq: runLog.length });
    if (runLog.length > MAX_RECORDS) runLog.shift();
    for (let i = 0; i < runLog.length; i++) runLog[i].seq = i;
  }
  function getRunLog() { return runLog.slice(); }

  function currentMeta() {
    const app = global.AirCastApp;
    const aqi = global.AirCastAQI;
    const meta = { tool: 'AirCast channel lab', synthetic: true };
    if (app && app.getState) meta.profile = app.getState().profileId;
    if (aqi && aqi.getStation) meta.station = aqi.getStation().id;
    return meta;
  }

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

  function download(name, text, mime) {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  let lastTranscript = null;
  function exportTranscript(format) {
    let t;
    try {
      t = buildTranscript(currentMeta(), seedRecordsIfEmpty());
    } catch (e) {
      setBadge('exportBadge', 'Rejected', 'badge-err');
      setText('exportStatus', 'Export rejected: ' + e.message);
      return null;
    }
    lastTranscript = t;
    const serial = t.signature_sha256.slice(0, 10);
    let text, name, mime;
    if (format === 'csv') { text = transcriptToCsv(t); name = 'aircast-transcript.csv'; mime = 'text/csv'; }
    else if (format === 'markdown') { text = transcriptToMarkdown(t); name = 'aircast-transcript.md'; mime = 'text/markdown'; }
    else { text = transcriptToJson(t); name = 'aircast-transcript.json'; mime = 'application/json'; }
    setText('exportPreview', text);
    download(name, text, mime);
    setBadge('exportBadge', format.toUpperCase() + ' signed', 'badge-ok');
    setText('exportStatus', t.records.length + ' records signed, sha256 ' + serial + '...');
    return t;
  }

  // An empty run log still produces a verifiable transcript: the export is
  // honest about carrying zero records.
  function seedRecordsIfEmpty() { return getRunLog(); }

  function replayRender(t, verified) {
    const box = document.getElementById('exportReplay');
    if (!box) return;
    if (!t) {
      box.textContent = verified === false
        ? 'Nothing to replay: the signature did not verify.'
        : 'Paste a signed export and run verification.';
      return;
    }
    if (!t.records || !t.records.length) {
      box.textContent = 'Signature valid. The transcript carries no channel records yet.';
      return;
    }
    const head = 'seq  preset      snr   ok     ber      bits      frame sha';
    const rows = t.records.slice(0, 24).map(r =>
      String(r.seq).padEnd(4) + ' ' + String(r.preset).padEnd(12) + ' ' +
      String(r.snr_db === null ? 'none' : r.snr_db).padEnd(6) + ' ' +
      String(r.decode_ok).padEnd(7) + ' ' +
      String(r.ber).padEnd(9) + ' ' +
      (r.bit_errors + '/' + r.total_bits).padEnd(10) + ' ' +
      String(r.frame_sha256).slice(0, 12));
    box.textContent = head + '\n' + rows.join('\n') +
      (t.records.length > 24 ? '\n+' + (t.records.length - 24) + ' more records' : '');
  }

  function verifyPasted() {
    const input = document.getElementById('exportVerifyInput');
    const res = verifyExport(input ? input.value : '');
    setBadge('exportVerifyBadge',
      res.ok ? 'Signature valid' : 'Tampered or invalid',
      res.ok ? 'badge-ok' : 'badge-err');
    setText('exportStatus', res.reason + (res.recordCount ? ' (' + res.recordCount + ' records)' : ''));
    replayRender(res.ok ? res.transcript : null, res.ok);
    return res;
  }

  function bookmark() {
    try {
      const hash = encodeState(currentState());
      if (typeof history !== 'undefined' && history.replaceState) {
        history.replaceState(null, '', hash);
      } else if (typeof location !== 'undefined') {
        location.hash = hash;
      }
      const url = (typeof location !== 'undefined' ? location.href : '') ;
      setText('exportStatus', 'Bookmark encoded in the address bar (' + hash.length + ' chars).');
      if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).catch(() => {});
      }
      return hash;
    } catch (e) {
      setText('exportStatus', 'Bookmark rejected: ' + e.message);
      return null;
    }
  }

  function initExport() {
    const json = document.getElementById('btnExportJson');
    if (!json) return;
    json.addEventListener('click', () => exportTranscript('json'));
    const csv = document.getElementById('btnExportCsv');
    if (csv) csv.addEventListener('click', () => exportTranscript('csv'));
    const md = document.getElementById('btnExportMd');
    if (md) md.addEventListener('click', () => exportTranscript('markdown'));
    const verify = document.getElementById('btnExportVerify');
    if (verify) verify.addEventListener('click', verifyPasted);
    const mark = document.getElementById('btnExportHash');
    if (mark) mark.addEventListener('click', bookmark);
    if (typeof location !== 'undefined' && decodeState(location.hash)) {
      applyHashState(location.hash);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('hashchange', () => applyHashState());
    }
  }

  const api = {
    KIND, RECORD_COLUMNS, RECORD_KEYS, MAX_RECORDS,
    canonicalJson, validateMeta, validateRecord, signContent,
    buildTranscript, verifyTranscript,
    csvEscape, parseCsv, transcriptToCsv, csvToTranscript, typedCell,
    transcriptToMarkdown, markdownToTranscript, mdEscape, mdUnescape,
    transcriptToJson, detectFormat, verifyExport,
    b64urlEncode, b64urlDecode, encodeState, decodeState, validateState,
    applyHashState, currentState,
    logRun, getRunLog, exportTranscript, verifyPasted, bookmark,
    getLastTranscript() { return lastTranscript; },
    initExport,
  };
  global.AirCastExport = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initExport);
    else initExport();
  }
})(typeof window !== 'undefined' ? window : globalThis);
