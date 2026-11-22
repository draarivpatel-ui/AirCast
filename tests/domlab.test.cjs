"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHarness } = require("./helpers/dom-harness.cjs");

const harnesses = new Set();
test.afterEach(() => {
  for (const h of harnesses) h.dom.window.close();
  harnesses.clear();
});
async function until(predicate, deadlineMs = 30000) {
  const end = Date.now() + deadlineMs;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error("Asynchronous UI operation did not finish");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
function fresh() {
  const h = createHarness();
  harnesses.add(h);
  assert.deepEqual(h.errors, []);
  return h;
}
const txt = (d, id) => d.getElementById(id).textContent.trim();

// ------------------------------------------------------- lab panel
test("lab panel renders six preset chips with studio selected", () => {
  const { window: w, document: d } = fresh();
  const chips = d.querySelectorAll("#labPresets button[data-lab-preset]");
  assert.equal(chips.length, 6);
  assert.deepEqual([...chips].map(c => c.dataset.labPreset),
    ["studio", "classroom", "street", "telephone", "echo", "drift"]);
  assert.equal(d.querySelectorAll("#labPresets button.active").length, 1);
  assert.equal(d.querySelector("#labPresets button.active").dataset.labPreset, "studio");
  assert.match(txt(d, "labPresetDetail"), /Studio Loopback/);
  assert.match(txt(d, "labPresetDetail"), /30 dB/);
  assert.equal(txt(d, "labBadge"), "Idle");
});

test("clicking a preset chip moves selection and updates the detail", () => {
  const { window: w, document: d } = fresh();
  const chip = d.querySelector('#labPresets button[data-lab-preset="echo"]');
  chip.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  assert.equal(chip.classList.contains("active"), true);
  assert.equal(chip.getAttribute("aria-pressed"), "true");
  assert.equal(d.querySelectorAll("#labPresets button.active").length, 1);
  assert.match(txt(d, "labPresetDetail"), /Room Multipath Echo/);
  assert.match(txt(d, "labPresetDetail"), /18 ms/);
});

test("running a channel test fills the result grid and logs a record", () => {
  const { window: w, document: d } = fresh();
  const before = w.AirCastExport.getRunLog().length;
  w.AirCastLab.selectPreset("street");
  w.AirCastLab.runLabTest();
  assert.equal(txt(d, "labBadge"), "CRC pass");
  assert.equal(txt(d, "labOk"), "frame decoded");
  assert.match(txt(d, "labBer"), /0\.000e\+0|e-/);
  assert.match(txt(d, "labSymbols"), /\d+ rx \/ \d+ tx/);
  assert.match(txt(d, "labCorrections"), /corrected/);
  assert.match(txt(d, "labSha"), /^[0-9a-f]{20}/);
  assert.match(txt(d, "labPayloadMatch"), /byte-exact/);
  const log = w.AirCastExport.getRunLog();
  assert.equal(log.length, before + 1);
  const rec = log.at(-1);
  assert.equal(rec.preset, "street");
  assert.equal(rec.snr_db, 4);
  assert.equal(rec.decode_ok, true);
});

test("a failing preset shows the rejection reason honestly", () => {
  const { window: w, document: d } = fresh();
  w.AirCastApp.setProfile("ultrasonic");
  w.AirCastLab.selectPreset("telephone");
  const r = w.AirCastLab.runLabTest();
  // Ultrasonic through the voice band is heavily attenuated but still
  // decodable in a noiseless model; either way the badge reports the truth.
  assert.equal(txt(d, "labOk"), r.ok ? "frame decoded" : "decode failed");
  w.AirCastApp.setProfile("audible");
});

test("channel tests are deterministic: two street runs give identical stats", () => {
  const { window: w } = fresh();
  w.AirCastLab.selectPreset("street");
  const a = w.AirCastLab.runLabTest();
  const b = w.AirCastLab.runLabTest();
  assert.equal(a.frameSha256, b.frameSha256);
  assert.equal(a.ber, b.ber);
  assert.equal(a.ok, b.ok);
});

test("load lab packet button writes synthetic telemetry into the composer", async () => {
  const { window: w, document: d } = fresh();
  const input = d.getElementById("payloadInput");
  input.value = "custom text";
  d.getElementById("btnLabPacket").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  await until(() => input.value.includes('"t":"aqi"'));
  const obj = JSON.parse(input.value);
  assert.equal(obj.src, "synthetic");
});

// ------------------------------------------------------- sweep + chart
test("SNR sweep draws an SVG curve with a measured threshold marker", async () => {
  const { window: w, document: d } = fresh();
  d.getElementById("labTrials").value = "8";
  const promise = w.AirCastLab.runLabSweep();
  assert.equal(d.getElementById("btnLabSweep").disabled, true);
  const points = await promise;
  assert.equal(points.length, 13);
  assert.equal(d.getElementById("btnLabSweep").disabled, false);
  const svg = d.querySelector("#labChart svg.snr-svg");
  assert.ok(svg, "chart svg missing");
  assert.ok(svg.querySelectorAll("circle").length >= 26, "expected two series of points");
  assert.match(txt(d, "labStatus"), /Sweep done: 13 points x 8 trials, seed 42/);
  assert.match(txt(d, "labThreshold"), /dB at >=90% decode|not reached/);
  const tips = [...svg.querySelectorAll("circle title")].map(t => t.textContent);
  assert.ok(tips.some(t => /-24 dB: decode/.test(t)), tips[0]);
  assert.ok(tips.some(t => /24 dB: decode 100\.0%/.test(t)), tips.at(-1));
});

test("sweep tooltips carry exact bit counts, not just percentages", async () => {
  const { window: w, document: d } = fresh();
  d.getElementById("labTrials").value = "8";
  await w.AirCastLab.runLabSweep();
  const tips = [...d.querySelectorAll("#labChart circle title")].map(t => t.textContent);
  for (const tip of tips.slice(0, 8)) {
    assert.match(tip, /-?\d+ dB: decode \d+\.\d% \(\d+\/8\), BER \d+\.\d+ \(\d+\/\d+ bits\)/);
  }
});

// ------------------------------------------------------- export panel
test("JSON export renders signed transcript text and flips the badge", () => {
  const { window: w, document: d } = fresh();
  w.AirCastLab.runLabTest();
  const t = w.AirCastExport.exportTranscript("json");
  assert.equal(t.kind, "aircast-transcript-v1");
  assert.match(t.signature_sha256, /^[0-9a-f]{64}$/);
  const preview = txt(d, "exportPreview");
  const parsed = JSON.parse(preview);
  assert.equal(parsed.signature_sha256, t.signature_sha256);
  assert.equal(txt(d, "exportBadge"), "JSON signed");
  assert.match(txt(d, "exportStatus"), /\d+ records signed, sha256 [0-9a-f]{10}/);
});

test("CSV and Markdown exports serialize the same signed content", () => {
  const { window: w, document: d } = fresh();
  w.AirCastLab.selectPreset("echo");
  w.AirCastLab.runLabTest();
  const tj = w.AirCastExport.exportTranscript("json");
  const tc = w.AirCastExport.exportTranscript("csv");
  const tm = w.AirCastExport.exportTranscript("markdown");
  // The signature covers records + meta only; serializations of the same
  // state share the digest. (Meta may include a fresh seq only via records.)
  const a = w.AirCastExport.signContent(tj.kind, tj.meta, tj.records);
  const b = w.AirCastExport.signContent(tc.kind, tc.meta, tc.records);
  assert.equal(a, b);
  assert.equal(txt(d, "exportBadge"), "MARKDOWN signed");
  assert.match(txt(d, "exportPreview"), /signature_sha256: [0-9a-f]{64}/);
});

test("verify button accepts a clean pasted export and replays records", () => {
  const { window: w, document: d } = fresh();
  w.AirCastLab.runLabTest();
  const t = w.AirCastExport.exportTranscript("json");
  d.getElementById("exportVerifyInput").value = JSON.stringify(t);
  w.AirCastExport.verifyPasted();
  assert.equal(txt(d, "exportVerifyBadge"), "Signature valid");
  assert.match(txt(d, "exportStatus"), /signature verified/);
  assert.match(txt(d, "exportReplay"), /seq.*preset.*snr/);
});

test("verify button flags a tampered pasted export", () => {
  const { window: w, document: d } = fresh();
  w.AirCastLab.runLabTest();
  const t = w.AirCastExport.exportTranscript("json");
  const bad = JSON.parse(JSON.stringify(t));
  bad.records[0].ber = 0.9;
  d.getElementById("exportVerifyInput").value = JSON.stringify(bad);
  w.AirCastExport.verifyPasted();
  assert.equal(txt(d, "exportVerifyBadge"), "Tampered or invalid");
  assert.match(txt(d, "exportStatus"), /signature mismatch/);
});

test("verify button rejects garbage and empty input without throwing", () => {
  const { window: w, document: d } = fresh();
  const input = d.getElementById("exportVerifyInput");
  input.value = "totally unrelated text";
  w.AirCastExport.verifyPasted();
  assert.equal(txt(d, "exportVerifyBadge"), "Tampered or invalid");
  input.value = "";
  w.AirCastExport.verifyPasted();
  assert.match(txt(d, "exportStatus"), /unrecognized/);
});

test("a CSV pasted into the verifier verifies and replays", () => {
  const { window: w, document: d } = fresh();
  w.AirCastLab.runLabTest();
  const t = w.AirCastExport.exportTranscript("csv");
  d.getElementById("exportVerifyInput").value = txt(d, "exportPreview");
  const res = w.AirCastExport.verifyPasted();
  assert.equal(res.format, "csv");
  assert.equal(txt(d, "exportVerifyBadge"), "Signature valid");
  assert.match(txt(d, "exportReplay"), /studio/);
});

test("an empty run log still exports a verifiable zero-record transcript", () => {
  const { window: w, document: d } = fresh();
  // The harness starts with a clean run log only on first use; this suite
  // logs earlier runs in the same module realm, so build a fresh transcript
  // directly rather than relying on module state.
  const t = w.AirCastExport.buildTranscript({ tool: "t" }, []);
  assert.equal(t.records.length, 0);
  const res = w.AirCastExport.verifyExport(JSON.stringify(t));
  assert.equal(res.ok, true);
  assert.equal(res.recordCount, 0);
});

// ------------------------------------------------------- bookmark hash
test("bookmark writes a decodable #aircast hash into the address bar", () => {
  const { window: w, document: d } = fresh();
  w.AirCastLab.selectPreset("echo");
  w.AirCastApp.applyPayload("bookmark me", null);
  const hash = w.AirCastExport.bookmark();
  assert.match(hash, /^#aircast=[A-Za-z0-9_-]+$/);
  assert.match(w.location.hash, /^#aircast=/);
  const state = w.AirCastExport.decodeState(w.location.hash);
  assert.equal(state.channel, "echo");
  assert.equal(state.payload, "bookmark me");
  assert.match(txt(d, "exportStatus"), /Bookmark encoded/);
});

test("applying a hash restores profile, payload, station and channel", () => {
  const { window: w, document: d } = fresh();
  const hash = w.AirCastExport.encodeState({
    v: 1, profile: "ultrasonic", payload: "restored", station: "C35", channel: "street",
  });
  const state = w.AirCastExport.applyHashState(hash);
  assert.equal(w.AirCastApp.getState().profileId, "ultrasonic");
  assert.equal(d.getElementById("payloadInput").value, "restored");
  assert.equal(d.getElementById("aqiStationSelect").value, "C35");
  assert.equal(d.querySelector("#labPresets button.active").dataset.labPreset, "street");
  assert.equal(state.channel, "street");
});

test("a corrupt hash is ignored without touching the UI", () => {
  const { window: w, document: d } = fresh();
  const profileBefore = w.AirCastApp.getState().profileId;
  const res = w.AirCastExport.applyHashState("#aircast=AAAAjunk");
  assert.equal(res, null);
  assert.equal(w.AirCastApp.getState().profileId, profileBefore);
  assert.equal(d.querySelector("#labPresets button.active").dataset.labPreset, "studio");
});

test("hashchange on the window applies a new bookmark live", async () => {
  const { window: w, document: d } = fresh();
  const hash = w.AirCastExport.encodeState({ v: 1, channel: "drift" });
  w.history.replaceState(null, "", hash);
  w.dispatchEvent(new w.HashChangeEvent("hashchange"));
  await until(() => d.querySelector("#labPresets button.active").dataset.labPreset === "drift");
});

// ------------------------------------------------------- self-test panel
test("self-test button renders a PASS or FAIL row for every check", async () => {
  const { window: w, document: d } = fresh();
  const total = w.AirCastSelfTest.CHECKS.length;
  assert.ok(total >= 20, "expected 20+ self-test checks, got " + total);
  const promise = w.AirCastSelfTest.runPanel();
  await until(() => d.querySelectorAll("#selftestList .st-row").length === total);
  const res = await promise;
  assert.equal(res.results.length, total);
  const rows = [...d.querySelectorAll("#selftestList .st-row")];
  for (const row of rows) {
    assert.match(row.querySelector(".st-mark").textContent, /PASS|FAIL/);
    assert.ok(row.querySelector(".st-detail").textContent.length > 0);
  }
});

test("every in-page self-test check passes and the badge counts them", async () => {
  const { window: w, document: d } = fresh();
  const res = await w.AirCastSelfTest.runPanel();
  const fails = res.results.filter(r => !r.ok);
  // results is a jsdom-realm array, so compare lengths, not deep equality.
  assert.equal(fails.length, 0, fails.map(f => f.id + ": " + f.detail).join("; "));
  assert.equal(txt(d, "selftestBadge"), "All " + res.total + " pass");
  assert.match(txt(d, "selftestSummary"), new RegExp(res.total + " / " + res.total + "|" + res.pass + " / " + res.total));
  const statuses = res.results.map(r => r.id);
  for (const id of ["sha256-fips", "epa-pm25-2024", "epa-co-2024", "csv-injection",
    "tamper-record", "urlhash-roundtrip", "snr-monotone", "loopback-audible"]) {
    assert.ok(statuses.includes(id), "missing check " + id);
  }
});

// ------------------------------------------------------- AQI calculator + CO
test("AQI dashboard renders the CO row and sensitive-group guidance", () => {
  const { window: w, document: d } = fresh();
  assert.match(txt(d, "aqiCoVal"), /ppm \(sub-index \d+\)/);
  assert.match(txt(d, "aqiSensitiveText"), /Synthetic data, not health advice/);
  w.AirCastAQI.setStation("C403");
  w.AirCastAQI.updateDashboard();
  assert.match(txt(d, "aqiCoVal"), /1\.9 ppm/);
});

test("breakpoint calculator resolves concentration to sub-index and advice", () => {
  const { window: w, document: d } = fresh();
  const sel = d.getElementById("aqiCalcPollutant");
  const input = d.getElementById("aqiCalcConc");
  sel.value = "CO";
  input.value = "9.5";
  const res = w.AirCastAQI.updateCalculator();
  assert.equal(res.aqi, 101);
  assert.match(txt(d, "aqiCalcAqi"), /101 AQI/);
  assert.match(txt(d, "aqiCalcTier"), /Unhealthy for Sensitive Groups/);
  assert.match(txt(d, "aqiCalcTier"), /ppm/);
  assert.match(txt(d, "aqiCalcAdvice"), /not health advice/);
});

test("calculator flags out-of-range input instead of inventing an index", () => {
  const { window: w, document: d } = fresh();
  d.getElementById("aqiCalcPollutant").value = "PM2.5";
  d.getElementById("aqiCalcConc").value = "-5";
  const res = w.AirCastAQI.updateCalculator();
  assert.equal(res.aqi, null);
  assert.equal(txt(d, "aqiCalcAqi"), "n/a");
});

test("calculator input events update the result live", () => {
  const { window: w, document: d } = fresh();
  const input = d.getElementById("aqiCalcConc");
  input.value = "35.4";
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  assert.match(txt(d, "aqiCalcAqi"), /100 AQI/);
});

// ------------------------------------------------------- deployed markers
test("deployed build marker and new script tags are present", () => {
  const { document: d, root } = fresh();
  const fs = require("node:fs");
  const path = require("node:path");
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  assert.match(html, /name="aircast-build" content="channel-lab-2026-11"/);
  for (const src of ["js/channel-lab.js", "js/telemetry-export.js", "js/selftest.js"]) {
    assert.ok(d.querySelector('script[src="' + src + '"]'), "missing script " + src);
  }
  assert.equal(d.querySelectorAll("section.panel").length >= 3, true);
});
