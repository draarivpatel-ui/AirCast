"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const CSS = fs.readFileSync(path.resolve(__dirname, "..", "styles.css"), "utf8");

test("mobile-sized controls keep a 44px target contract", () => {
  assert.match(CSS, /\.btn \{[\s\S]*?min-height: 44px; min-width: 44px;/);
  assert.match(CSS, /\.select-input \{[\s\S]*?min-height: 44px; min-width: 44px;/);
  assert.match(CSS, /\.num-input \{[\s\S]*?min-height: 44px; min-width: 44px;/);
  assert.match(CSS, /\.pill \{[\s\S]*?min-height: 44px; min-width: 44px;/);
  assert.match(CSS, /\.chip \{[\s\S]*?min-height: 44px; min-width: 44px;/);
  assert.match(CSS, /\.lang-tab \{[\s\S]*?min-height: 44px; min-width: 44px;/);
  assert.match(CSS, /input\[type="range"\] \{[^}]*height: 44px;/);
  assert.match(CSS, /\.footer-actions \.link-button \{[^}]*border-bottom: 1px solid var\(--border-strong\)/);
  assert.match(CSS, /\.btn-magenta \{[^}]*rgba\(244,114,182,0\.78\)/);
});

test("interactive form controls use a WCAG non-text contrast border", () => {
  assert.match(CSS, /--border-strong: #5d7da3;/);
  for (const selector of ["\\.select-input", "\\.num-input", "\\.chip", "\\.lang-tab"]) {
    assert.match(CSS, new RegExp(selector + " \\{[\\s\\S]*?border: 1px solid var\\(--border-strong\\)"));
  }
});
