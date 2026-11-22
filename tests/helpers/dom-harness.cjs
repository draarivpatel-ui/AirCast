"use strict";
/**
 * Minimal browser harness for the AirCast UI. jsdom provides the DOM but no
 * canvas context, TextEncoder, WebCrypto or object URLs, so those are supplied
 * explicitly. The harness tracks every 2D canvas call for geometry assertions.
 */
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { webcrypto } = require("node:crypto");

const ROOT = path.resolve(__dirname, "../..");
const SCRIPTS = [
  "js/modem-dsp.js",
  "js/private-packets.js",
  "js/spectrogram.js",
  "js/aqi-telemetry.js",
  "js/app.js",
  "js/channel-lab.js",
  "js/telemetry-export.js",
  "js/selftest.js",
];

function makeCtx(canvas, calls) {
  return {
    canvas,
    setTransform(...a) { calls.push(["setTransform", ...a]); },
    clearRect(...a) { calls.push(["clearRect", ...a]); },
    fillRect(...a) { calls.push(["fillRect", ...a]); },
    strokeRect(...a) { calls.push(["strokeRect", ...a]); },
    fillText(...a) { calls.push(["fillText", ...a]); },
    beginPath() { calls.push(["beginPath"]); },
    moveTo(...a) { calls.push(["moveTo", ...a]); },
    lineTo(...a) { calls.push(["lineTo", ...a]); },
    stroke() { calls.push(["stroke"]); },
    fill() { calls.push(["fill"]); },
    arc(...a) { calls.push(["arc", ...a]); },
    save() { calls.push(["save"]); },
    restore() { calls.push(["restore"]); },
    translate(...a) { calls.push(["translate", ...a]); },
    rotate(...a) { calls.push(["rotate", ...a]); },
    setLineDash(...a) { calls.push(["setLineDash", ...a]); },
    measureText() { return { width: 10 }; },
  };
}

function createHarness(options = {}) {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const dom = new JSDOM(html, {
    url: "https://localhost/",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const w = dom.window;
  const calls = [];
  w.HTMLCanvasElement.prototype.getContext = function () {
    if (!this.__ctx) this.__ctx = makeCtx(this, calls);
    return this.__ctx;
  };
  Object.defineProperty(w.HTMLCanvasElement.prototype, "clientWidth", { get() { return 600; }, configurable: true });
  Object.defineProperty(w.HTMLCanvasElement.prototype, "clientHeight", { get() { return 200; }, configurable: true });
  w.HTMLElement.prototype.getBoundingClientRect = function () {
    return { width: 600, height: 200, top: 0, left: 0, right: 600, bottom: 200, x: 0, y: 0 };
  };
  w.devicePixelRatio = options.dpr || 2;
  // These are the same numeric builtins, without repeated proxy lookups.
  w.Math = Math;
  w.Number = Number;
  w.TextEncoder = TextEncoder;
  w.TextDecoder = TextDecoder;
  w.Blob = Blob;
  // jsdom defines crypto as a read-only getter, so replace the property.
  Object.defineProperty(w, "crypto", { value: webcrypto, configurable: true });
  w.btoa = s => Buffer.from(s, "binary").toString("base64");
  w.atob = s => Buffer.from(s, "base64").toString("binary");
  w.URL.createObjectURL = () => "blob:aircast-test";
  w.URL.revokeObjectURL = () => {};
  w.requestAnimationFrame = () => 1;
  w.cancelAnimationFrame = () => {};
  const errors = [];
  w.addEventListener("error", e => errors.push(e.message));
  for (const script of SCRIPTS) {
    w.eval(fs.readFileSync(path.join(ROOT, script), "utf8"));
  }
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { dom, window: w, document: w.document, calls, errors, root: ROOT };
}

module.exports = { createHarness, ROOT, SCRIPTS };
