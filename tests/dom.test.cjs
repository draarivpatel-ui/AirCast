"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHarness } = require("./helpers/dom-harness.cjs");

const DASHES = /[\u2013\u2014\u2212\u2015\u2011]|&\u006ddash;|&\u006edash;|&#8(?:211|212);/;
const { FORBIDDEN: FORBIDDEN_WORDS } = require("./helpers/project-hygiene.cjs");
const PII_WORDS = /\b(name|email|phone|address|student id|school|patient|gps|latitude|longitude)\b/i;

const harnesses = new Set();
test.afterEach(() => {
  for (const h of harnesses) h.dom.window.close();
  harnesses.clear();
});
async function until(predicate, deadlineMs = 2000) {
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

test("all five modules load and init without runtime errors", () => {
  const { window: w, document: d, errors } = fresh();
  assert.equal(typeof w.AirCastDSP, "object");
  assert.equal(typeof w.AirCastPrivacy, "object");
  assert.equal(typeof w.AirCastViz, "object");
  assert.equal(typeof w.AirCastAQI, "object");
  assert.equal(typeof w.AirCastApp, "object");
  assert.equal(errors.length, 0);
  assert.match(txt(d, "statusEngine"), /loaded/);
  assert.equal(d.getElementById("frameBadge").className, "badge badge-ok");
});

test("index.html has no em dash, en dash, minus sign, hype word or uppercase eyebrow CSS", () => {
  const { document: d, root } = fresh();
  const fs = require("node:fs");
  const path = require("node:path");
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(root, "styles.css"), "utf8");
  assert.equal(DASHES.test(html), false, "index.html contains a dash character");
  assert.equal(/text-transform\s*:\s*uppercase|font-variant\s*:\s*small-caps/i.test(css), false,
    "styles.css still contains an uppercase eyebrow label");
  assert.equal(FORBIDDEN_WORDS.test(html), false, "index.html mentions a forbidden term");
  assert.equal(/font-variant-caps|letter-spacing\s*:\s*0\.0[6-9]em/i.test(css), false);
  assert.equal(d.querySelectorAll("[data-profile]").length, 3);
});

test("default frame is built, inspected and within a practical airtime", () => {
  const { window: w, document: d } = fresh();
  const state = w.AirCastApp.getState();
  assert.equal(state.profileId, "audible");
  assert.ok(state.frameLength > 0 && state.frameLength < 600);
  assert.match(txt(d, "payloadBytesHint"), /payload bytes/);
  assert.match(txt(d, "kvDuration"), /ms/);
  assert.match(txt(d, "kvNetRate"), /net payload/);
  assert.match(txt(d, "kvBitrate"), /gross frame/);
  assert.match(txt(d, "kvSampleRate"), /Nyquist/);
  assert.equal(d.querySelectorAll("#frameDiagnostics .diag-item").length, 10);
  assert.ok(!/n\/a/.test(txt(d, "hexDump")));
  assert.ok(!/n\/a/.test(txt(d, "symbolTable")));
  assert.ok(txt(d, "symbolTable").includes("Total:"));
});

test("frame diagnostics all report passing states for a clean frame", () => {
  const { document: d } = fresh();
  assert.equal(d.querySelectorAll("#frameDiagnostics .diag-bad").length, 0);
  const labels = [...d.querySelectorAll("#frameDiagnostics .diag-k")].map(e => e.textContent);
  for (const expected of ["CRC-32 verify", "Payload round trip", "SECDED parity",
    "Frame SHA-256", "Nyquist headroom", "Duration check", "PCM peak", "Goertzel bin width"]) {
    assert.ok(labels.includes(expected), "missing diagnostic " + expected);
  }
});

test("profile switching rebuilds the packet and toggles channel controls", () => {
  const { window: w, document: d } = fresh();
  const cc = d.getElementById("channelControls");
  assert.equal(cc.hidden, true);
  for (const id of ["ultrasonic", "stress", "audible"]) {
    w.AirCastApp.setProfile(id);
    assert.equal(w.AirCastApp.getState().profileId, id);
    assert.equal(d.querySelector('#profileSwitcher .pill[data-profile="' + id + '"]').classList.contains("active"), true);
    assert.equal(d.querySelectorAll("#profileSwitcher .pill.active").length, 1);
    assert.equal(cc.hidden, id !== "stress");
    assert.equal(d.getElementById("frameBadge").className, "badge badge-ok");
  }
  // Thrown inside the jsdom realm, so compare by name rather than prototype.
  assert.throws(() => w.AirCastApp.setProfile("does-not-exist"), e => e.name === "RangeError");
});

test("profile switching updates sample rate and carrier readouts", () => {
  const { window: w, document: d } = fresh();
  w.AirCastApp.setProfile("ultrasonic");
  assert.match(txt(d, "kvSampleRate"), /48000 Hz/);
  assert.match(txt(d, "kvCarriers"), /17000/);
  assert.match(txt(d, "profileHint"), /Near-Ultrasonic/);
  w.AirCastApp.setProfile("audible");
  assert.match(txt(d, "kvSampleRate"), /44100 Hz/);
});

test("payload input changes rebuild the frame after the debounce", async () => {
  const { window: w, document: d } = fresh();
  const before = w.AirCastApp.getState().frameLength;
  const input = d.getElementById("payloadInput");
  input.value = "short";
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  await until(() => w.AirCastApp.getState().frameLength !== before);
  const after = w.AirCastApp.getState().frameLength;
  assert.notEqual(after, before);
  assert.ok(after < before);
  assert.equal(d.querySelectorAll(".chip.active[data-preset]").length, 0);
  assert.match(txt(d, "kvFrameSize"), /bytes/);
});

test("oversized payload fails closed instead of silently clamping", async () => {
  const { window: w, document: d } = fresh();
  const input = d.getElementById("payloadInput");
  input.value = "x".repeat(40000);
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  await until(() => w.AirCastApp.getState().frameLength === 0);
  assert.equal(w.AirCastApp.getState().frameLength, 0);
  assert.equal(d.getElementById("frameBadge").className, "badge badge-err");
  assert.equal(d.getElementById("btnTransmit").disabled, true);
  assert.equal(d.getElementById("btnLoopback").disabled, true);
  assert.ok(d.querySelectorAll("#frameDiagnostics .diag-bad").length > 0);
  assert.match(txt(d, "payloadBytesHint"), /32767|exceeds|bounded/i);
});

test("recovering from an invalid payload re-enables the transmit controls", async () => {
  const { window: w, document: d } = fresh();
  const input = d.getElementById("payloadInput");
  input.value = "x".repeat(40000);
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  await until(() => w.AirCastApp.getState().frameLength === 0);
  input.value = "ok";
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  await until(() => w.AirCastApp.getState().frameLength > 0);
  assert.equal(d.getElementById("btnTransmit").disabled, false);
  assert.equal(d.getElementById("btnLoopback").disabled, false);
  assert.equal(d.getElementById("frameBadge").className, "badge badge-ok");
  assert.ok(w.AirCastApp.getState().frameLength > 0);
});

test("clean loopback decodes the payload and updates receiver badges", () => {
  const { window: w, document: d } = fresh();
  const r = w.AirCastApp.runLoopback();
  assert.equal(r.parsed.ok, true);
  assert.equal(r.parsed.corrections.length, 0);
  assert.equal(txt(d, "rxBadge"), "Decoded");
  assert.equal(d.getElementById("rxBadge").className, "badge badge-ok");
  assert.match(txt(d, "kvCrcCheck"), /pass/i);
  assert.match(txt(d, "kvLock"), /marker AA 58 found/);
  assert.match(txt(d, "kvSnrEst"), /in-band contrast/);
  assert.match(txt(d, "correctionLog"), /No errors/);
  assert.ok(d.getElementById("rxBitViz").textContent.length > 100);
  assert.equal(w.AirCastApp.getState().hasResult, true);
});

test("impaired loopback applies noise and echo only when explicitly enabled", () => {
  const { window: w, document: d } = fresh();
  const clean = w.AirCastApp.runLoopback();
  assert.equal(clean.parsed.corrections.length, 0);
  const enabled = d.getElementById("channelEnabled");
  enabled.checked = true;
  d.getElementById("snrSlider").value = "25";
  const impaired = w.AirCastApp.runLoopback();
  assert.equal(impaired.parsed.ok, true);
  assert.match(txt(d, "kvSnrEst"), /input 25 dB/);
  enabled.checked = false;
  const back = w.AirCastApp.runLoopback();
  assert.ok(!/input /.test(txt(d, "kvSnrEst")));
  assert.equal(back.parsed.corrections.length, 0);
});

test("channel sliders update their numeric readouts", () => {
  const { document: d, window: w } = fresh();
  for (const [src, dst, value, expected] of [
    ["snrSlider", "snrVal", "7", "7 dB"],
    ["echoDelay", "echoDelayVal", "35", "35 ms"],
    ["echoAtten", "echoAttenVal", "0.35", "0.35"],
  ]) {
    const el = d.getElementById(src);
    el.value = value;
    el.dispatchEvent(new w.Event("input", { bubbles: true }));
    assert.equal(txt(d, dst), expected);
  }
});

test("quiz card renders localized choices and grades a click", () => {
  const { window: w, document: d } = fresh();
  const r = w.AirCastApp.runLoopback();
  assert.equal(d.querySelectorAll("#cardQuiz .quiz-opt").length, 3);
  assert.match(txt(d, "cardBody"), /5 kg/);
  const wrong = d.querySelector('#cardQuiz .quiz-opt[data-idx="0"]');
  wrong.click();
  assert.equal(d.querySelectorAll(".quiz-opt.wrong").length, 1);
  assert.equal(d.querySelectorAll(".quiz-opt.correct").length, 1);
  d.querySelector('#cardQuiz .quiz-opt[data-idx="1"]').click();
  assert.equal(d.querySelectorAll(".quiz-opt.correct").length, 1);
  assert.equal(d.querySelectorAll(".quiz-opt.wrong").length, 0);
  w.AirCastApp.setCurrentLang("es");
  w.AirCastApp.renderClassroomCard(r.payloadStr, true);
  assert.match(txt(d, "cardBody"), /fuerza/i);
  w.AirCastApp.setCurrentLang("en");
});

test("language tabs switch the active tab and re-render the card", () => {
  const { window: w, document: d } = fresh();
  w.AirCastApp.runLoopback();
  d.querySelector('#langTabs .lang-tab[data-lang="hi"]').click();
  assert.equal(d.querySelectorAll("#langTabs .lang-tab.active").length, 1);
  assert.equal(d.querySelector("#langTabs .lang-tab.active").dataset.lang, "hi");
  assert.equal(w.AirCastApp.getState().currentLang, "hi");
  assert.ok(d.getElementById("cardBody").textContent.length > 0);
});

test("AQI dashboard populates four fixtures and all readout fields", () => {
  const { document: d, window: w } = fresh();
  const sel = d.getElementById("aqiStationSelect");
  assert.equal(sel.options.length, 4);
  assert.equal(sel.options[0].value, "C8");
  assert.match(txt(d, "aqiCompositeVal"), /AQI \(/);
  assert.match(txt(d, "aqiDriverVal"), /O3|PM2\.5|PM10|NO2/);
  assert.match(txt(d, "aqiPm25Val"), /ug\/m3/);
  assert.match(txt(d, "aqiNo2Val"), /ppb/);
  assert.match(txt(d, "aqiPeakCurveVal"), /\+/);
  assert.match(txt(d, "expDoseVal"), /ug PM2\.5/);
  assert.ok(!/cig/i.test(txt(d, "expDoseVal")), "cigarette equivalence must not be claimed");
  assert.match(txt(d, "aqiGuidanceText"), /not health advice/i);
  assert.equal(typeof w.AirCastAQI.updateDashboard(), "object");
});

test("AQI station select and exposure controls update the dashboard", () => {
  const { document: d, window: w } = fresh();
  const start = txt(d, "aqiCompositeVal");
  const sel = d.getElementById("aqiStationSelect");
  sel.value = "C403";
  sel.dispatchEvent(new w.Event("change", { bubbles: true }));
  assert.notEqual(txt(d, "aqiCompositeVal"), start);
  assert.equal(w.AirCastAQI.getStation().id, "C403");
  const hours = d.getElementById("expHours");
  hours.value = "8";
  hours.dispatchEvent(new w.Event("input", { bubbles: true }));
  assert.equal(txt(d, "expHoursLabel"), "8.0 h");
  const dose = txt(d, "expDoseVal");
  const mask = d.getElementById("expMask");
  mask.value = "0.1";
  mask.dispatchEvent(new w.Event("input", { bubbles: true }));
  assert.notEqual(txt(d, "expDoseVal"), dose);
});

test("broadcast button fills the payload with a synthetic telemetry packet", async () => {
  const { document: d } = fresh();
  d.getElementById("btnBroadcastAqi").click();
  await until(() => /Synthetic telemetry/.test(txt(d, "cardTitle")));
  const input = d.getElementById("payloadInput");
  const obj = JSON.parse(input.value);
  assert.equal(obj.type, "AIRCAST_AQI_TELEMETRY");
  assert.equal(obj.epa_feed, false);
  assert.equal(obj.clinical_use, false);
  assert.equal(obj.curve_hours, 96);
  assert.equal(PII_WORDS.test(JSON.stringify(obj)), false, "telemetry packet contains a PII-like field");
  assert.match(txt(d, "cardTitle"), /Synthetic telemetry/);
});

test("exposure controls reject NaN values by falling back to defaults", () => {
  const { document: d } = fresh();
  // A range input coerces an invalid string to its own midpoint, so remove
  // the attribute first to exercise the NaN fallback path directly.
  const hours = d.getElementById("expHours");
  hours.removeAttribute("type");
  hours.value = "not-a-number";
  const activity = d.getElementById("expActivity");
  activity.value = "";
  const result = d.defaultView.AirCastAQI.updateDashboard();
  assert.equal(result.hours, 2);
  assert.equal(result.ventRate, 1.8);
  assert.ok(Number.isFinite(result.dose));
});

test("self-test reports all checks passing and updates verification badges", () => {
  const { window: w, document: d } = fresh();
  const r = w.AirCastApp.selfTest();
  assert.equal(r.ok, true);
  assert.equal(r.checks.length, 23);
  assert.ok(r.checks.every(c => c.ok));
  assert.match(txt(d, "statusSelfTest"), /23 \/ 23 pass/);
  assert.equal(d.getElementById("statusSelfTest").className, "status-item status-ok");
  assert.match(txt(d, "footerStatus"), /pass 23 \/ 23/);
  d.getElementById("footerSelfTest").click();
  assert.equal(txt(d, "statusSelfTest"), "Self-test: 23 / 23 pass");
});

test("privacy check verifies AES-GCM, schema closure and replay rejection", async () => {
  const { window: w, document: d } = fresh();
  const ok = await w.AirCastApp.privacyCheck();
  assert.equal(ok, true);
  assert.match(txt(d, "statusPrivacy"), /AES-GCM and replay pass/);
  assert.equal(d.getElementById("statusPrivacy").className, "status-item status-ok");
  d.getElementById("btnPrivacyDemo").click();
  await until(() => /AES-GCM and replay pass/.test(txt(d, "statusPrivacy")));
});

test("signed identity button produces an ephemeral unsigned-free payload", async () => {
  const { window: w, document: d } = fresh();
  d.getElementById("btnSignedIdentity").click();
  // Wait for the real WebCrypto result; elapsed time is not a completion signal.
  await until(() => d.getElementById("payloadInput").value.includes("signed_identity"));
  const obj = JSON.parse(d.getElementById("payloadInput").value);
  assert.equal(obj.type, "signed_identity");
  assert.equal(await w.AirCastPrivacy.verifyCredential(obj.credential), true);
  assert.equal(Object.hasOwn(obj.credential, "name"), false);
  assert.match(txt(d, "toast"), /No personal fields/);
});

test("WAV export creates a downloadable 16-bit PCM object URL", () => {
  const { window: w, document: d } = fresh();
  let created = null;
  w.URL.createObjectURL = blob => { created = blob; return "blob:test"; };
  d.getElementById("btnWav").click();
  assert.ok(created);
  assert.equal(created.type, "audio/wav");
  assert.ok(created.size > 44);
  assert.equal(PII_WORDS.test(d.getElementById("toast").textContent), false);
});

test("scope zoom buttons change the waveform view without errors", () => {
  const { window: w, document: d, errors } = fresh();
  const scope = w.AirCastViz;
  assert.equal(typeof scope.Oscilloscope, "function");
  d.getElementById("btnScopeZoom").click();
  d.getElementById("btnScopeFull").click();
  assert.equal(errors.length, 0);
});

test("BER sweep reports measured counts and draws a chart", async () => {
  const { window: w, document: d, calls } = fresh();
  const before = calls.length;
  w.AirCastApp.applyPayload("hi", null);
  const results = await w.AirCastApp.runBerSweep({ trialsPerPoint: 2 });
  assert.ok(Array.isArray(results));
  assert.equal(results.length, 10);
  assert.equal(results.every(r => r.trials === 2), true);
  assert.match(txt(d, "berStatus"), /20 trials per branch/);
  assert.equal(d.getElementById("btnBerSweep").disabled, false);
  assert.ok(calls.length > before);
  assert.ok(calls.some(c => c[0] === "fillText"));
});

test("canvas geometry uses CSS pixels after a device-pixel-ratio transform", () => {
  const { document: d, calls } = fresh();
  const ctxCalls = calls.filter(c => c[0] === "setTransform");
  assert.ok(ctxCalls.length > 0);
  assert.ok(ctxCalls.every(c => c[1] === 2 && c[2] === 0 && c[3] === 0 && c[4] === 2));
  const canvas = d.getElementById("scopeCanvas");
  assert.equal(canvas.width, 1200);
  assert.equal(canvas.height, 400);
});

test("no UI copy claims microphone decoding, live EPA feed or clinical advice", () => {
  const { document: d } = fresh();
  const body = d.body.textContent;
  assert.equal(/clinical|diagnos|prescri|medical advice/i.test(d.getElementById("aqiGuidanceText").textContent.replace(/not health advice/i, "")), false);
  assert.match(body, /There is no microphone decoding/);
  assert.match(body, /no health prediction or advice/);
  assert.match(body, /not a live feed/);
  assert.match(body, /software loopback/i);
  assert.equal(DASHES.test(body), false);
  assert.equal(FORBIDDEN_WORDS.test(body), false);
});

test("verification strip shows three distinct status badges", () => {
  const { document: d } = fresh();
  const strip = d.getElementById("verificationStrip");
  assert.equal(strip.querySelectorAll(".status-item").length, 4);
  assert.match(txt(d, "statusScope"), /software loopback/);
  assert.match(txt(d, "statusPrivacy"), /not run/);
});


test("initialization is idempotent and a real debounce keeps the latest input", async () => {
  const { window: w, document: d } = fresh();
  w.AirCastApp.init();
  const input = d.getElementById("payloadInput");
  for (const value of ["first", "latest"]) {
    input.value = value;
    input.dispatchEvent(new w.Event("input", { bubbles: true }));
  }
  // State reads flush the debounce: the latest input wins immediately.
  assert.equal(w.AirCastApp.getState().frameLength, 20);
  assert.equal(w.AirCastApp.runLoopback().payloadStr, "latest");
  assert.equal(d.getElementById("aqiStationSelect").options.length, 4);
});

test("sweep rejection restores the button and exposes the reason", async () => {
  const { window: w, document: d } = fresh();
  assert.equal(await w.AirCastApp.runBerSweep({ trialsPerPoint: 1001 }), null);
  assert.equal(d.getElementById("btnBerSweep").disabled, false);
  assert.match(txt(d, "berStatus"), /Sweep rejected/);
});


test("empty payloads are invalid and the FFT rejects incompatible arrays", () => {
  const { window: w, document: d } = fresh();
  w.AirCastApp.applyPayload("", null);
  assert.equal(w.AirCastApp.getState().frameLength, 0);
  assert.equal(d.getElementById("btnTransmit").disabled, true);
  const fft = w.AirCastViz.Waterfall.fft;
  assert.throws(() => fft(new Float64Array(3), new Float64Array(3)), /power-of-two/);
  const real = new Float64Array(8), imaginary = new Float64Array(8);
  real[0] = 1; fft(real, imaginary);
  assert.ok([...real].every(v => Math.abs(v - 1) < 1e-12));
  assert.ok([...imaginary].every(v => Math.abs(v) < 1e-12));
});

test("the default sweep uses a visible deterministic workload budget", async () => {
  const { window: w, document: d } = fresh();
  const results = await w.AirCastApp.runBerSweep();
  assert.equal(results.length, 10);
  assert.ok(results.every(p => p.trials >= 1 && p.trials <= 50));
  assert.match(txt(d, "berStatus"), new RegExp((results[0].trials * 10) + " trials per branch"));
});


test("a pending microphone request is canceled on pagehide and late streams stop", async () => {
  const { window: w, document: d } = fresh();
  let complete, stopped = 0;
  Object.defineProperty(w.navigator, "mediaDevices", { value: { getUserMedia: () => new Promise(resolve => { complete = resolve; }) }, configurable: true });
  const pending = w.AirCastApp.toggleListen();
  assert.equal(d.getElementById("btnListen").disabled, true);
  assert.equal(w.AirCastApp.getState().microphonePending, true);
  w.dispatchEvent(new w.Event("pagehide"));
  complete({ getTracks: () => [{ stop() { stopped++; } }] });
  assert.equal(await pending, false);
  assert.equal(stopped, 1);
  assert.equal(w.AirCastApp.getState().listening, false);
  assert.equal(d.getElementById("btnListen").disabled, false);
});

test("unavailable audio and microphone APIs leave the controls usable", async () => {
  const { window: w, document: d } = fresh();
  assert.equal(await w.AirCastApp.transmit(), false);
  assert.match(txt(d, "toast"), /Web Audio is unavailable/);
  assert.equal(d.getElementById("btnTransmit").disabled, false);
  assert.equal(await w.AirCastApp.toggleListen(), false);
  assert.equal(d.getElementById("btnListen").disabled, false);
});

// ---------------------------------------------------------------- shortcuts (WCAG 2.1.4)
function press(w, key, options = {}) {
  const target = options.target || w.document;
  target.dispatchEvent(new w.KeyboardEvent("keydown", {
    key, bubbles: true, cancelable: true,
    repeat: !!options.repeat, ctrlKey: !!options.ctrl, metaKey: !!options.meta, altKey: !!options.alt,
  }));
}

test("the l shortcut runs a loopback decode without clicking", () => {
  const { window: w, document: d } = fresh();
  assert.equal(w.AirCastApp.getState().hasResult, false);
  press(w, "l");
  assert.equal(w.AirCastApp.getState().hasResult, true);
  assert.equal(txt(d, "rxBadge"), "Decoded");
});

test("shortcuts are ignored while typing in a field, with modifiers, and on repeat", () => {
  const { window: w, document: d } = fresh();
  const input = d.getElementById("payloadInput");
  press(w, "l", { target: input });
  assert.equal(w.AirCastApp.getState().hasResult, false);
  press(w, "l", { ctrl: true });
  press(w, "l", { meta: true });
  press(w, "l", { alt: true });
  press(w, "l", { repeat: true });
  assert.equal(w.AirCastApp.getState().hasResult, false);
  press(w, "L");
  assert.equal(w.AirCastApp.getState().hasResult, true);
});

test("non-editing controls (checkbox, range) do not absorb shortcut keys", () => {
  const { window: w, document: d } = fresh();
  // A focused checkbox or slider cannot receive typed characters, so it
  // must not disable the single-key shortcuts (WCAG 2.1.4 only protects
  // text-editing contexts).
  press(w, "l", { target: d.getElementById("channelEnabled") });
  assert.equal(w.AirCastApp.getState().hasResult, true);
  w.AirCastApp.getState().hasResult; // state persists; badge check below
  const badge = txt(d, "rxBadge");
  assert.equal(badge, "Decoded");
  press(w, "l", { target: d.getElementById("snrSlider") });
  press(w, "l", { target: d.getElementById("shortcutsEnabled") });
  assert.equal(txt(d, "rxBadge"), "Decoded");
});

test("the Keys checkbox turns every shortcut off and back on", () => {
  const { window: w, document: d } = fresh();
  const toggle = d.getElementById("shortcutsEnabled");
  assert.equal(toggle.checked, true);
  toggle.checked = false;
  toggle.dispatchEvent(new w.Event("change", { bubbles: true }));
  press(w, "l");
  assert.equal(w.AirCastApp.getState().hasResult, false);
  toggle.checked = true;
  toggle.dispatchEvent(new w.Event("change", { bubbles: true }));
  press(w, "l");
  assert.equal(w.AirCastApp.getState().hasResult, true);
});

test("shortcut targets carry aria-keyshortcuts and unmapped keys do nothing", () => {
  const { window: w, document: d } = fresh();
  for (const [id, k] of [["btnTransmit", "t"], ["btnLoopback", "l"], ["btnWav", "w"],
    ["btnAudit", "a"], ["btnListen", "m"], ["btnBerSweep", "b"], ["btnStopTx", "s"]]) {
    assert.equal(d.getElementById(id).getAttribute("aria-keyshortcuts"), k, id);
  }
  press(w, "z");
  press(w, "1");
  assert.equal(w.AirCastApp.getState().hasResult, false);
});

test("the audit shortcut exports the same report as the button", () => {
  const { window: w, document: d } = fresh();
  let blob = null;
  w.URL.createObjectURL = b => { blob = b; return "blob:test"; };
  press(w, "a");
  assert.ok(blob);
  assert.equal(blob.type, "application/json");
});

// ---------------------------------------------------------------- audit export
test("audit export produces a deterministic JSON report with SHA-256 digests", async () => {
  const { window: w, document: d } = fresh();
  let blob = null;
  w.URL.createObjectURL = b => { blob = b; return "blob:test"; };
  const report = w.AirCastApp.exportAudit();
  assert.ok(report);
  assert.equal(report.format, "aircast-audit-v1");
  assert.equal(report.frameSha256.length, 64);
  assert.equal(report.pcmSha256.length, 64);
  assert.equal(report.payloadSha256.length, 64);
  assert.ok(blob);
  const text = await blob.text();
  const parsed = JSON.parse(text);
  assert.equal(parsed.frameSha256, report.frameSha256);
  assert.equal(parsed.profile.id, "audible");
  const liveFrame = w.AirCastDSP.buildFrame(
    w.AirCastDSP.strToBytes(d.getElementById("payloadInput").value)).frame;
  assert.equal(report.frameSha256, w.AirCastDSP.sha256Hex(liveFrame));
  assert.equal(report.frameBytes, liveFrame.length);
  const r2 = w.AirCastApp.exportAudit();
  assert.deepEqual(r2, report);
});

test("audit export refuses an invalid frame", async () => {
  const { window: w, document: d } = fresh();
  const input = d.getElementById("payloadInput");
  input.value = "";
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  await until(() => w.AirCastApp.getState().frameLength === 0);
  assert.equal(w.AirCastApp.exportAudit(), null);
  assert.equal(d.getElementById("btnAudit").disabled, true);
});

// ---------------------------------------------------------------- no-autoplay audio hygiene
test("no audio context, media element or autoplay exists before a user action", () => {
  const { window: w, document: d, root } = fresh();
  assert.equal(typeof w.AudioContext, "undefined");
  assert.equal(d.querySelectorAll("audio, video").length, 0);
  const fs = require("node:fs"), path = require("node:path");
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  assert.equal(/autoplay|<audio|<video/i.test(html), false);
  const app = fs.readFileSync(path.join(root, "js/app.js"), "utf8");
  const ctxUses = [...app.matchAll(/new ACtx|new (?:window\.)?AudioContext/g)].map(m => m.index);
  assert.ok(ctxUses.length >= 1);
  for (const idx of ctxUses) {
    const before = app.slice(0, idx);
    assert.ok(/function transmit|function toggleListen/.test(before.slice(Math.max(0, before.lastIndexOf("function") - 400) || 0)) ||
      /async function transmit|async function toggleListen/.test(before), "AudioContext outside a user-triggered function");
  }
  assert.equal(w.AirCastApp.getState().listening, false);
});

// ---------------------------------------------------------------- SECDED UI
test("an uncorrectable frame shows the detection log honestly", () => {
  const { window: w, document: d } = fresh();
  // Corrupt two bits inside one codeword of the live PCM, then decode it.
  const state = w.AirCastApp.getState();
  assert.ok(state.frameLength > 0);
  const p = w.AirCastDSP.PROFILES.audible;
  const bytes = w.AirCastDSP.strToBytes(d.getElementById("payloadInput").value);
  const broken = w.AirCastDSP.buildFrame(bytes).frame;
  broken[4] ^= 3;
  const synth = w.AirCastDSP.synthesizePCM(broken, p);
  const result = w.AirCastDSP.demodulate(synth.pcm, p);
  assert.equal(result.parsed.ok, false);
  assert.ok(result.parsed.detected.length >= 1);
});

// ------------------------------------------------- adversarial regression
test("the payload textarea has an associated label giving an accessible name", () => {
  const { document: d } = fresh();
  const ta = d.getElementById("payloadInput");
  const label = ta.getAttribute("aria-label") ||
    (d.querySelector('label[for="payloadInput"]') || {}).textContent || "";
  assert.ok(label.trim().length > 0, "textarea needs a name");
});

test("every dt and dd sits inside a dl element", () => {
  const { document: d } = fresh();
  for (const el of d.querySelectorAll("dt, dd")) {
    assert.equal(el.parentElement.tagName, "DL", "orphaned " + el.tagName + " #" + (el.id || el.textContent));
  }
});

test("aria-labelled canvases expose an img role so AT keeps the name", () => {
  const { document: d } = fresh();
  for (const c of d.querySelectorAll("canvas[aria-label]")) {
    assert.equal(c.getAttribute("role"), "img", c.id);
  }
});

test("profile pills, preset chips and language tabs expose pressed state", () => {
  const { window: w, document: d } = fresh();
  for (const sel of ["#profileSwitcher .pill", ".preset-bar .chip[data-preset]", "#langTabs .lang-tab"]) {
    for (const el of d.querySelectorAll(sel)) {
      assert.ok(["true", "false"].includes(el.getAttribute("aria-pressed")), sel + " " + el.textContent.trim());
    }
  }
  d.querySelector('#langTabs .lang-tab[data-lang="es"]').click();
  assert.equal(d.querySelector('#langTabs .lang-tab[data-lang="es"]').getAttribute("aria-pressed"), "true");
  assert.equal(d.querySelector('#langTabs .lang-tab[data-lang="en"]').getAttribute("aria-pressed"), "false");
  w.AirCastApp.applyPayload("x", "beacon");
  assert.equal(d.querySelector('.chip[data-preset="beacon"]').getAttribute("aria-pressed"), "true");
  assert.equal(d.querySelector('.chip[data-preset="quiz"]').getAttribute("aria-pressed"), "false");
});

test("quiz options are keyboard-focusable buttons that grade with text", () => {
  const { window: w, document: d } = fresh();
  w.AirCastApp.runLoopback();
  const opts = d.querySelectorAll("#cardQuiz .quiz-opt");
  assert.equal(opts.length, 3);
  for (const o of opts) assert.equal(o.tagName, "BUTTON", "option must be a real button");
  opts[0].click();
  assert.match(txt(d, "quizStatus"), /correct answer/i, "grading must report text, not colour alone");
  assert.equal(d.querySelectorAll(".qo-verdict").length >= 1, true, "verdict label on options");
});

test("a quiz packet with no valid answer renders inert options honestly", () => {
  const { window: w, document: d } = fresh();
  w.AirCastApp.renderClassroomCard(JSON.stringify({
    type: "quiz", q: "pick", o: ["a", "b"], a: 9
  }), true);
  const opts = d.querySelectorAll("#cardQuiz .quiz-opt");
  assert.equal(opts.length, 2);
  for (const o of opts) assert.equal(o.disabled, true, "unanswerable option must be disabled");
  assert.match(txt(d, "quizStatus"), /no valid answer/i);
});

test("actions inside the debounce window act on the newest payload", () => {
  const { window: w, document: d } = fresh();
  const input = d.getElementById("payloadInput");
  input.value = "fresh typed payload";
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  // The debounce is still pending: the action must flush it, not use stale PCM.
  const r = w.AirCastApp.runLoopback();
  assert.equal(r.payloadStr, "fresh typed payload");
  assert.equal(w.AirCastApp.getState().frameLength, 4 + 19 * 2 + 4);
});

test("profile switch rewrites the channel status line instead of leaving a lie", () => {
  const { window: w, document: d } = fresh();
  w.AirCastApp.setProfile("stress");
  d.getElementById("channelEnabled").checked = true;
  d.getElementById("channelEnabled").dispatchEvent(new w.Event("change", { bubbles: true }));
  assert.match(txt(d, "berStatus"), /impairment enabled/i);
  w.AirCastApp.setProfile("audible");
  assert.equal(d.getElementById("channelEnabled").checked, false);
  assert.match(txt(d, "berStatus"), /Clean channel/i);
});

test("the CSP meta blocks remote code, objects and form submission", () => {
  const { document: d } = fresh();
  const csp = d.querySelector('meta[http-equiv="Content-Security-Policy"]').content;
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /form-action 'none'/);
  // frame-ancestors is deliberately absent: it is ignored in meta delivery
  // and only produces console noise; a static host cannot set the header.
});

test("keyboard users get a skip link straight to the main studio", () => {
  const { document: d } = fresh();
  const skip = d.querySelector('a.skip-link');
  const main = d.querySelector('main');
  assert.ok(skip, "skip link missing");
  assert.equal(skip.getAttribute("href"), "#main");
  assert.equal(main.id, "main");
  assert.equal(main.getAttribute("tabindex"), "-1");
});
