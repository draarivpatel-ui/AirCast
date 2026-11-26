"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
require("../js/modem-dsp.js");
require("../js/aqi-telemetry.js");
require("../js/channel-lab.js");
require("../js/telemetry-export.js");
const dsp = globalThis.AirCastDSP;
const exp = globalThis.AirCastExport;

function rec(seq, over) {
  return Object.assign({
    seq, preset: "studio", snr_db: 12, decode_ok: true, ber: 0,
    bit_errors: 0, total_bits: 96, corrections: 0, detected: 0,
    frame_sha256: dsp.sha256Hex(dsp.strToBytes("frame " + seq)),
  }, over || {});
}

// ------------------------------------------------------- canonical JSON
test("canonical JSON sorts object keys recursively and keeps array order", () => {
  const out = exp.canonicalJson({ b: 1, a: { d: [3, 2], c: "x" } });
  assert.equal(out, '{"a":{"c":"x","d":[3,2]},"b":1}');
});
test("canonical JSON is stable across key insertion order", () => {
  const a = exp.canonicalJson({ x: 1, y: 2, z: 3 });
  const b = exp.canonicalJson({ z: 3, x: 1, y: 2 });
  assert.equal(a, b);
});
for (const bad of [NaN, Infinity, -Infinity]) {
  test("canonical JSON rejects non-finite number " + String(bad), () => {
    assert.throws(() => exp.canonicalJson(bad), TypeError);
  });
}
test("canonical JSON rejects cycles, functions, undefined and class instances", () => {
  const cyc = {}; cyc.self = cyc;
  assert.throws(() => exp.canonicalJson(cyc), TypeError);
  assert.throws(() => exp.canonicalJson(() => 1), TypeError);
  assert.throws(() => exp.canonicalJson({ u: undefined }), TypeError);
  assert.throws(() => exp.canonicalJson(new Date(0)), TypeError);
});
test("canonical JSON handles nested empty containers and escapes", () => {
  assert.equal(exp.canonicalJson({ s: 'q"uote', arr: [], o: {}, n: null, t: true }), '{"arr":[],"n":null,"o":{},"s":"q\\"uote","t":true}');
});
test("canonical JSON distinguishes [] from {}", () => {
  assert.equal(exp.canonicalJson([]), "[]");
  assert.equal(exp.canonicalJson({}), "{}");
});

// ------------------------------------------------------- build + verify
test("transcript is a closed object with kind, meta, records and signature", () => {
  const t = exp.buildTranscript({ tool: "t" }, [rec(0)]);
  assert.deepEqual(Object.keys(t).sort(), ["kind", "meta", "records", "signature_sha256"]);
  assert.equal(t.kind, exp.KIND);
  assert.match(t.signature_sha256, /^[0-9a-f]{64}$/);
  assert.equal(t.records.length, 1);
});
test("transcript signature is deterministic for identical input", () => {
  const a = exp.buildTranscript({ tool: "t", n: 1 }, [rec(0), rec(1)]);
  const b = exp.buildTranscript({ n: 1, tool: "t" }, [rec(0), rec(1)]);
  assert.equal(a.signature_sha256, b.signature_sha256);
});
test("signature changes when a record field changes", () => {
  const a = exp.buildTranscript({ tool: "t" }, [rec(0)]);
  const b = exp.buildTranscript({ tool: "t" }, [rec(0, { ber: 0.01 })]);
  assert.notEqual(a.signature_sha256, b.signature_sha256);
});
test("record schema is closed: missing, extra and mistyped fields rejected", () => {
  assert.throws(() => exp.buildTranscript({ tool: "t" }, [{ ...rec(0), extra: 1 }]), TypeError);
  const missing = rec(0); delete missing.preset;
  assert.throws(() => exp.buildTranscript({ tool: "t" }, [missing]), TypeError);
  assert.throws(() => exp.buildTranscript({ tool: "t" }, [rec(0, { seq: "0" })]), TypeError);
  assert.throws(() => exp.buildTranscript({ tool: "t" }, [rec(0, { decode_ok: 1 })]), TypeError);
  assert.throws(() => exp.buildTranscript({ tool: "t" }, [rec(0, { ber: NaN })]), TypeError);
  assert.throws(() => exp.buildTranscript({ tool: "t" }, [rec(0, { snr_db: undefined })]), TypeError);
});
test("snr_db accepts null for noise-free presets", () => {
  const t = exp.buildTranscript({ tool: "t" }, [rec(0, { snr_db: null })]);
  assert.equal(exp.verifyTranscript(t).ok, true);
});
test("metadata validation rejects overlong keys, values and bad types", () => {
  assert.throws(() => exp.buildTranscript({ ["k".repeat(41)]: 1 }, [rec(0)]), TypeError);
  assert.throws(() => exp.buildTranscript({ t: "x".repeat(201) }, [rec(0)]), TypeError);
  assert.throws(() => exp.buildTranscript({ t: { nested: 1 } }, [rec(0)]), TypeError);
  assert.throws(() => exp.buildTranscript({ t: Symbol.iterator }, [rec(0)]), TypeError);
  assert.throws(() => exp.buildTranscript(null, [rec(0)]), TypeError);
});
test("record list over the 500 cap is refused", () => {
  const many = Array.from({ length: 501 }, (_, i) => rec(i));
  assert.throws(() => exp.buildTranscript({ tool: "t" }, many), TypeError);
});
test("verifyTranscript accepts a clean object or JSON string", () => {
  const t = exp.buildTranscript({ tool: "t" }, [rec(0), rec(1)]);
  assert.equal(exp.verifyTranscript(t).ok, true);
  assert.equal(exp.verifyTranscript(JSON.stringify(t)).ok, true);
  assert.equal(exp.verifyTranscript(t).recordCount, 2);
});
test("verifyTranscript reports precise rejection reasons", () => {
  assert.equal(exp.verifyTranscript("nope").reason, "not valid JSON");
  assert.equal(exp.verifyTranscript([1, 2]).reason, "transcript is not an object");
  assert.equal(exp.verifyTranscript({ kind: "other" }).reason, "unrecognized kind tag");
  const t = exp.buildTranscript({ tool: "t" }, [rec(0)]);
  assert.equal(exp.verifyTranscript({ ...t, meta: 5 }).reason, "metadata failed validation");
  assert.equal(exp.verifyTranscript({ ...t, records: "x" }).reason, "records failed validation");
  assert.equal(exp.verifyTranscript({ ...t, signature_sha256: "z" }).reason, "missing or malformed signature");
});
test("tampering with a record, meta or signature fails verification", () => {
  const t = exp.buildTranscript({ tool: "t", site: "C8" }, [rec(0)]);
  const r = structuredClone(t); r.records[0].bit_errors = 9;
  assert.equal(exp.verifyTranscript(r).ok, false);
  const m = structuredClone(t); m.meta.site = "C35";
  assert.equal(exp.verifyTranscript(m).ok, false);
  const s = structuredClone(t); s.signature_sha256 = s.signature_sha256.replace(/^./, s.signature_sha256[0] === "0" ? "1" : "0");
  assert.equal(exp.verifyTranscript(s).ok, false);
});
test("extra transcript fields are ignored by verify but the digest still governs", () => {
  const t = exp.buildTranscript({ tool: "t" }, [rec(0)]);
  const res = exp.verifyTranscript({ ...t, injected: "note" });
  assert.equal(res.ok, true);
});
test("verifier rejects record arrays containing a tampered-type row", () => {
  const t = exp.buildTranscript({ tool: "t" }, [rec(0)]);
  const bad = structuredClone(t);
  bad.records[0].frame_sha256 = 12345;
  assert.equal(exp.verifyTranscript(bad).ok, false);
});

// ------------------------------------------------------- CSV
test("CSV escape makes every formula-trigger cell read as text", () => {
  // Safety is judged after a real CSV parse, as a spreadsheet would read it:
  // the unescaped cell text must begin with the text-marker apostrophe.
  for (const s of ["=x", "+x", "-x", "@x", "\tx", "\rx", "  =x", "\n@x"]) {
    const parsed = exp.parseCsv(exp.csvEscape(s))[0][0];
    assert.equal(parsed[0], "'", "cell " + JSON.stringify(s) + " not prefixed");
  }
  assert.equal(exp.csvEscape("plain"), "plain");
});
test("CSV escape quotes commas, quotes and newlines and doubles quotes", () => {
  assert.equal(exp.csvEscape('a,b'), '"a,b"');
  assert.equal(exp.csvEscape('a"b'), '"a""b"');
  assert.equal(exp.csvEscape("a\nb"), '"a\nb"');
  // Formula prefix is neutralized inside the normal CSV quoting.
  assert.equal(exp.csvEscape('="x",y'), '"' + "'" + '=""x"",y' + '"');
});
test("CSV null serializes as an empty cell", () => {
  assert.equal(exp.csvEscape(null), "");
});
test("CSV export has kind line, meta lines, header, records and signature", () => {
  const t = exp.buildTranscript({ tool: "t", n: 2 }, [rec(0), rec(1)]);
  const csv = exp.transcriptToCsv(t);
  const lines = csv.trimEnd().split("\n");
  assert.equal(lines[0], "kind," + exp.KIND);
  assert.ok(lines[1].startsWith("meta,") && lines[2].startsWith("meta,"));
  assert.equal(lines[3], exp.RECORD_KEYS.join(","));
  assert.equal(lines.length, 1 + 2 + 1 + 2 + 1);
  assert.match(lines.at(-1), /^signature_sha256,[0-9a-f]{64}$/);
});
test("CSV round trip preserves signed content", () => {
  const t = exp.buildTranscript({ tool: "t", station: "C8" }, [rec(0), rec(1, { snr_db: null })]);
  const back = exp.csvToTranscript(exp.transcriptToCsv(t));
  assert.deepEqual(back.records, t.records);
  assert.deepEqual(back.meta, t.meta);
  assert.equal(back.signature_sha256, t.signature_sha256);
  assert.equal(exp.verifyTranscript(back).ok, true);
});
test("CSV parser handles quoted commas, quotes and CRLF", () => {
  const rows = exp.parseCsv('a,"b,c","d""e"\r\nf,g,h\n');
  assert.deepEqual(rows, [["a", "b,c", 'd"e'], ["f", "g", "h"]]);
});
test("CSV parser rejects unterminated quotes and mid-field quotes", () => {
  assert.throws(() => exp.parseCsv('"open'), /unterminated/);
  assert.throws(() => exp.parseCsv('a"b,c'), /quote inside/);
});
test("CSV transcript with a tampered cell fails signature check", () => {
  const t = exp.buildTranscript({ tool: "t" }, [rec(0)]);
  const csv = exp.transcriptToCsv(t).replace(",studio,", ",street,");
  const res = exp.verifyExport(csv);
  assert.equal(res.ok, false);
  assert.equal(res.reason, "signature mismatch");
});
test("CSV transcript rejects wrong columns and bad cells", () => {
  const t = exp.buildTranscript({ tool: "t" }, [rec(0)]);
  const csv = exp.transcriptToCsv(t);
  const swapped = csv.replace("seq,preset", "preset,seq");
  assert.throws(() => exp.csvToTranscript(swapped), /columns/);
  const badcell = csv.replace(/^0,studio,/m, "xyz,studio,");
  assert.throws(() => exp.csvToTranscript(badcell), /bad cell/);
});
test("CSV transcript without a signature row is refused", () => {
  const t = exp.buildTranscript({ tool: "t" }, [rec(0)]);
  const csv = exp.transcriptToCsv(t).split("\n").filter(l => !l.startsWith("signature_sha256")).join("\n");
  assert.throws(() => exp.csvToTranscript(csv), /missing signature/);
});
test("typed cells reject malformed ints, bools and overlong strings", () => {
  assert.equal(exp.typedCell("12", "int").value, 12);
  assert.equal(exp.typedCell("-1", "int").ok, false);
  assert.equal(exp.typedCell("1.5", "int").ok, false);
  assert.equal(exp.typedCell("true", "bool").value, true);
  assert.equal(exp.typedCell("1", "bool").ok, false);
  assert.equal(exp.typedCell("", "numOrNull").value, null);
  assert.equal(exp.typedCell("2.5e2", "num").value, 250);
  assert.equal(exp.typedCell("x".repeat(201), "str").ok, false);
});
test("a formula-injected preset name cannot reach a CSV cell", () => {
  // preset is a str column: injection survives into the file but is quoted.
  const r = rec(0, { preset: "=2+2" });
  const t = exp.buildTranscript({ tool: "t" }, [r]);
  const csv = exp.transcriptToCsv(t);
  assert.ok(csv.includes("'=2+2"));
  // and parsing restores the raw text (minus the escaping), still signed.
  const back = exp.csvToTranscript(csv);
  assert.equal(back.records[0].preset, "=2+2");
  // The apostrophe is a serialization escape marker, not content, so the
  // signed transcript still verifies after a round trip.
  assert.equal(exp.verifyTranscript(back).ok, true);
});

// ------------------------------------------------------- Markdown
test("Markdown export carries kind, meta lines, a table and the signature", () => {
  const t = exp.buildTranscript({ tool: "t", n: 1 }, [rec(0)]);
  const md = exp.transcriptToMarkdown(t);
  assert.match(md, /kind: aircast-transcript-v1/);
  assert.match(md, /meta\.tool: t/);
  assert.match(md, /\| seq \| preset \|/);
  assert.match(md, /signature_sha256: [0-9a-f]{64}/);
});
test("Markdown round trip preserves signed content", () => {
  const t = exp.buildTranscript({ tool: "t", z: 7 }, [rec(0), rec(1, { snr_db: null })]);
  const back = exp.markdownToTranscript(exp.transcriptToMarkdown(t));
  assert.deepEqual(back.records, t.records);
  assert.equal(back.signature_sha256, t.signature_sha256);
  assert.equal(exp.verifyTranscript(back).ok, true);
});
test("Markdown escapes pipes, backslashes and newlines in cells", () => {
  const r = rec(0, { preset: "a|b\\c" });
  const t = exp.buildTranscript({ tool: "t" }, [r]);
  const md = exp.transcriptToMarkdown(t);
  assert.ok(!/\| a\|b\\c \|/.test(md));
  const back = exp.markdownToTranscript(md);
  assert.equal(back.records[0].preset, "a|b\\c");
});
test("Markdown transcript rejects missing signature, table and junk lines", () => {
  const t = exp.buildTranscript({ tool: "t" }, [rec(0)]);
  const md = exp.transcriptToMarkdown(t);
  assert.throws(() => exp.markdownToTranscript(md.replace(/signature_sha256: [0-9a-f]{64}/, "")), /missing signature/);
  assert.throws(() => exp.markdownToTranscript("kind: x\nsignature_sha256: " + "0".repeat(64) + "\n"), /missing record table|unrecognized/);
  assert.throws(() => exp.markdownToTranscript(md + "bogus line\n"), /unrecognized/);
});
test("Markdown table edit breaks the signature", () => {
  const t = exp.buildTranscript({ tool: "t" }, [rec(0)]);
  const md = exp.transcriptToMarkdown(t).replace("| studio |", "| street |");
  const res = exp.verifyExport(md);
  assert.equal(res.ok, false);
});

// ------------------------------------------------------- format detect + verifyExport
test("detectFormat identifies JSON, CSV and Markdown exports", () => {
  const t = exp.buildTranscript({ tool: "t" }, [rec(0)]);
  assert.equal(exp.detectFormat(exp.transcriptToJson(t)), "json");
  assert.equal(exp.detectFormat(exp.transcriptToCsv(t)), "csv");
  assert.equal(exp.detectFormat(exp.transcriptToMarkdown(t)), "markdown");
  assert.equal(exp.detectFormat("random text"), null);
  assert.equal(exp.detectFormat(""), null);
  assert.equal(exp.detectFormat(42), null);
});
test("verifyExport accepts all three serializations of one transcript", () => {
  const t = exp.buildTranscript({ tool: "t", a: 1 }, [rec(0), rec(1)]);
  for (const text of [exp.transcriptToJson(t), exp.transcriptToCsv(t), exp.transcriptToMarkdown(t)]) {
    const res = exp.verifyExport(text);
    assert.equal(res.ok, true, res.reason);
    assert.equal(res.recordCount, 2);
  }
});
test("verifyExport reports format and parse failures distinctly", () => {
  const t = exp.buildTranscript({ tool: "t" }, [rec(0)]);
  const badCsv = exp.transcriptToCsv(t).replace("seq,preset", "seq,nope");
  const res = exp.verifyExport(badCsv);
  assert.equal(res.ok, false);
  assert.equal(res.format, "csv");
  assert.match(res.reason, /parse failed/);
  const res2 = exp.verifyExport("???");
  assert.equal(res2.format, null);
});
test("JSON export round-trips byte-exact through JSON.parse", () => {
  const t = exp.buildTranscript({ tool: "t" }, [rec(0)]);
  assert.deepEqual(JSON.parse(exp.transcriptToJson(t)), t);
});

// ------------------------------------------------------- URL hash state
test("encodeState emits an #aircast= hash that decodes back", () => {
  const h = exp.encodeState({ v: 1, profile: "audible", payload: "hi", station: "C8", channel: "echo" });
  assert.match(h, /^#aircast=[A-Za-z0-9_-]+$/);
  const s = exp.decodeState(h);
  assert.equal(s.profile, "audible");
  assert.equal(s.payload, "hi");
  assert.equal(s.station, "C8");
  assert.equal(s.channel, "echo");
});
test("state encoding is deterministic and compact", () => {
  const a = exp.encodeState({ v: 1, profile: "audible" });
  const b = exp.encodeState({ v: 1, profile: "audible" });
  assert.equal(a, b);
  const c = exp.encodeState({ v: 1, profile: "ultrasonic" });
  assert.notEqual(a, c);
});
test("decodeState rejects malformed, truncated and foreign hashes", () => {
  assert.equal(exp.decodeState("#other=AAAA"), null);
  assert.equal(exp.decodeState("#aircast="), null);
  assert.equal(exp.decodeState("#aircast=!!!"), null);
  assert.equal(exp.decodeState(""), null);
  assert.equal(exp.decodeState(null), null);
  const h = exp.encodeState({ v: 1, profile: "audible" });
  // Corrupt the first decoded byte ('{' -> 'z') so JSON parsing must fail;
  // trailing base64 chars carry unused bits and are not a reliable tamper.
  const bytes = exp.b64urlDecode(h.slice(9));
  bytes[0] ^= 1;
  assert.equal(exp.decodeState("#aircast=" + exp.b64urlEncode(bytes)), null);
});
test("validateState rejects unknown keys, bad versions and out-of-range values", () => {
  assert.equal(exp.validateState({ v: 2, profile: "audible" }), null);
  assert.equal(exp.validateState({ v: 1, bogus: 1 }), null);
  assert.equal(exp.validateState({ v: 1, profile: "nope" }), null);
  assert.equal(exp.validateState({ v: 1, preset: "nope" }), null);
  assert.equal(exp.validateState({ v: 1, station: "ZZ" }), null);
  assert.equal(exp.validateState({ v: 1, channel: "nope" }), null);
  assert.equal(exp.validateState({ v: 1, payload: "x".repeat(2049) }), null);
  assert.equal(exp.validateState({ v: 1, payload: "" }), null);
  assert.equal(exp.validateState([]), null);
  assert.equal(exp.validateState("s"), null);
});
test("payload presets quiz, beacon and token are bookmarkable", () => {
  for (const p of ["quiz", "beacon", "token"]) {
    const h = exp.encodeState({ v: 1, preset: p });
    assert.equal(exp.decodeState(h).preset, p);
  }
});
test("b64url round-trips arbitrary byte strings without padding chars", () => {
  for (const n of [1, 2, 3, 4, 7, 64]) {
    const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 0xff);
    const enc = exp.b64urlEncode(bytes);
    assert.match(enc, /^[A-Za-z0-9_-]+$/);
    const dec = exp.b64urlDecode(enc);
    assert.deepEqual([...dec], [...bytes]);
  }
});
test("b64urlDecode refuses invalid characters and lengths", () => {
  assert.equal(exp.b64urlDecode("A"), null);
  assert.equal(exp.b64urlDecode("AB=C"), null);
  assert.equal(exp.b64urlDecode("a b"), null);
  assert.equal(exp.b64urlDecode(9), null);
});
test("a state hash over 4 KB of payload data is refused at decode", () => {
  const raw = "#aircast=" + exp.b64urlEncode(new Uint8Array(5000));
  assert.equal(exp.decodeState(raw), null);
});

// ------------------------------------------------------- run log
test("logRun stamps sequence numbers and caps the log", () => {
  exp.logRun(rec(0));
  exp.logRun(rec(0));
  const log = exp.getRunLog();
  assert.ok(log.length >= 2);
  for (let i = 0; i < log.length; i++) assert.equal(log[i].seq, i);
});

test("CSV escape neutralizes invisible Unicode formula prefixes and keeps numeric negatives", () => {
  for (const s of ["\u200b=x", "\u061c+2", "\u00a0@x", "\ufeff=cmd"]) {
    const parsed = exp.parseCsv(exp.csvEscape(s))[0][0];
    assert.equal(parsed[0], "'", "cell not prefixed");
  }
  assert.equal(exp.csvEscape(-12.5), "-12.5");
  const t = exp.buildTranscript({ tool: "t" }, [rec(0, { snr_db: -12.5 })]);
  const back = exp.csvToTranscript(exp.transcriptToCsv(t));
  assert.equal(back.records[0].snr_db, -12.5);
  assert.equal(exp.verifyTranscript(back).ok, true);
});

test("a __proto__ metadata key survives as data and cannot bypass the digest", () => {
  const meta = JSON.parse('{"__proto__":7,"tool":"t"}');
  const t = exp.buildTranscript(meta, [rec(0)]);
  assert.equal(Object.prototype.hasOwnProperty.call(t.meta, "__proto__"), true);
  assert.equal(t.meta.__proto__, 7);
  assert.equal({}.polluted, undefined);
  const back = exp.csvToTranscript(exp.transcriptToCsv(t));
  assert.equal(Object.prototype.hasOwnProperty.call(back.meta, "__proto__"), true);
  assert.equal(back.meta.__proto__, 7);
  assert.equal(exp.verifyTranscript(back).ok, true);

  const csv = exp.transcriptToCsv(exp.buildTranscript({ tool: "t" }, [rec(0)]));
  const injected = csv.replace("signature_sha256,", "meta,__proto__,7\nsignature_sha256,");
  const res = exp.verifyExport(injected);
  assert.equal(res.ok, false);
  assert.equal(res.reason, "signature mismatch");
});
