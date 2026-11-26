"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const HTML = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const CSS = fs.readFileSync(path.join(ROOT, "styles.css"), "utf8");
const APP = fs.readFileSync(path.join(ROOT, "js", "app.js"), "utf8");

test("print report is a direct body child with live summary fields", () => {
  assert.match(HTML, /<section class="print-report" id="printReport"/);
  assert.ok(HTML.indexOf('id="printReport"') < HTML.indexOf('<footer class="app-footer">'));
  for (const id of ["printProfile", "printFrame", "printTiming", "printReceiver", "printSelfTests", "printPrivacy", "printSignature", "printChannel", "printThreshold", "printAqi"]) {
    assert.ok(HTML.includes(`id="${id}"`), id);
  }
  assert.doesNotMatch(HTML.match(/<section class="print-report"[\s\S]*?<\/section>/)?.[0] || "", /<button|<input|<select|<textarea/);
});

test("print stylesheet removes screen chrome from layout and composes one letter page", () => {
  const printStart = CSS.indexOf("@media print");
  assert.notEqual(printStart, -1);
  const printBlock = CSS.slice(printStart);
  assert.match(CSS, /\.print-report \{ display: none; \}/);
  assert.match(printBlock, /@page \{ size: letter; margin: 0\.45in; \}/);
  assert.match(printBlock, /body > \*:not\(#printReport\) \{ display: none !important; \}/);
  assert.match(printBlock, /#printReport \{[\s\S]*?display: block !important;/);
  assert.match(printBlock, /\.print-grid \{ display: grid; grid-template-columns: 1fr 1fr;/);
  assert.match(printBlock, /break-inside: avoid;/);
  assert.doesNotMatch(printBlock, /visibility:\s*hidden/);
});

test("print summary syncs from live state before printing", () => {
  assert.match(APP, /function syncPrintReport\(\)/);
  assert.match(APP, /window\.addEventListener\('beforeprint', syncPrintReport\)/);
  assert.match(APP, /setTimeout\(syncPrintReport, 0\)/);
  assert.match(APP, /syncPrintReport, presets: PRESETS/);
});

test("small interactive affordances keep at least a 24px target contract", () => {
  assert.match(CSS, /\.stack-row input\[type="range"\] \{ width: 100%; height: 24px;/);
  assert.match(CSS, /\.lang-tab \{[^}]*min-height: 28px/);
  assert.match(CSS, /\.footer-actions \{[^}]*min-height: 28px/);
  assert.match(CSS, /\.footer-actions input\[type="checkbox"\] \{ width: 16px; height: 16px;/);
});
