"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { findings, FORBIDDEN, PII, DASHES, mp4Metadata, listProjectFiles } = require("./helpers/project-hygiene.cjs");
const ROOT = path.resolve(__dirname, "..");
test("all project text and structured media metadata pass the hygiene gate", () => {
  assert.deepEqual(findings(ROOT), []);
});
test("the gate detects constructed probes and permits ordinary identifiers", () => {
  for (const chars of [[65, 73], [76, 76, 77], [71, 80, 84]]) {
    assert.equal(FORBIDDEN.test(String.fromCharCode(...chars)), true);
  }
  for (const word of ["AirCast", "await", "detail", "chair", "mail", "trail"]) assert.equal(FORBIDDEN.test(word), false);
  assert.equal(DASHES.test(String.fromCharCode(0x2013)), true);
  assert.equal(DASHES.test("&" + "m" + "dash;"), true);
});
test("media metadata is scanned without treating compressed bytes as words", () => {
  const atom = (type, data) => {
    const header = Buffer.alloc(8); header.writeUInt32BE(data.length + 8);
    header.write(type, 4, 4, "latin1"); return Buffer.concat([header, data]);
  };
  const probe = Buffer.from(String.fromCharCode(65, 73));
  const media = atom("mdat", probe);
  assert.equal(FORBIDDEN.test(mp4Metadata(media)), false);
  const data = atom("data", Buffer.concat([Buffer.alloc(8), probe]));
  const metadata = atom("moov", atom("udta", atom("meta", Buffer.concat([
    Buffer.alloc(4), atom("ilst", atom("name", data))
  ]))));
  assert.equal(FORBIDDEN.test(mp4Metadata(metadata)), true);
  const box = (type, data) => {
    const header = Buffer.alloc(8); header.writeUInt32BE(data.length + 8);
    header.write(type, 4, 4, "latin1"); return Buffer.concat([header, data]);
  };
  const textProbe = Buffer.from(String.fromCharCode(65, 73));
  const handler = box("moov", box("trak", box("mdia", box("hdlr", Buffer.concat([Buffer.alloc(24), textProbe])))));
  assert.equal(FORBIDDEN.test(mp4Metadata(handler)), true);
  const entry = Buffer.alloc(78); entry[42] = textProbe.length; textProbe.copy(entry, 43);
  const sampleDescription = box("moov", box("trak", box("mdia", box("minf", box("stbl", box("stsd", Buffer.concat([
    Buffer.alloc(8), box("avc1", entry)
  ])))))));
  assert.equal(FORBIDDEN.test(mp4Metadata(sampleDescription)), true);

});
test("temporary caches are absent from the project", () => {
  for (const name of [".pytest_cache", "__pycache__", ".venv", ".DS_Store"]) {
    assert.equal(fs.existsSync(path.join(ROOT, name)), false, name);
  }
});


test("the gate scans its own suites and helpers while ignoring installed packages", () => {
  const files = listProjectFiles(ROOT);
  for (const name of fs.readdirSync(path.join(ROOT, "tests")).filter(name => name.endsWith(".cjs"))) {
    assert.ok(files.includes("tests/" + name), name);
  }
  assert.ok(files.includes("tests/helpers/project-hygiene.cjs"));
  assert.ok(files.every(file => !file.split("/").includes("node_modules")));
});

test("expanded term and generic contact-data probes are detected without literal fixtures", () => {
  const probes = [
    [97,114,116,105,102,105,99,105,97,108,32,105,110,116,101,108,108,105,103,101,110,99,101],
    [109,97,99,104,105,110,101,32,108,101,97,114,110,105,110,103],
    [110,101,117,114,97,108,32,110,101,116,119,111,114,107],
    [103,101,110,101,114,97,116,105,118,101],
    [111,112,101,110,97,105], [99,108,97,117,100,101], [103,101,109,105,110,105]
  ];
  for (const chars of probes) assert.equal(FORBIDDEN.test(String.fromCharCode(...chars)), true);
  const email = String.fromCharCode(102,105,120,116,117,114,101,64,101,120,97,109,112,108,101,46,105,110,118,97,108,105,100);
  const phone = String.fromCharCode(40,53,53,53,41,32,53,53,53,45,48,49,48,48);
  const secret = String.fromCharCode(115,107,45) + "x".repeat(24);
  for (const value of [email, phone, secret]) assert.equal(PII.test(value), true);
  for (const value of ["4294967296", "1000.125", "synthetic", "node --check"]) assert.equal(PII.test(value), false);
});

test("git file discovery includes tracked and untracked tests and excludes ignored vendor files", () => {
  const fixture = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "project-gate-"));
  try {
    execFileSync("git", ["init", "--quiet", fixture], { stdio: "pipe" });
    fs.writeFileSync(path.join(fixture, ".gitignore"), "node_modules/\nignored.txt\n");
    fs.writeFileSync(path.join(fixture, "tracked.txt"), "Ordinary project text");
    execFileSync("git", ["add", "tracked.txt", ".gitignore"], { cwd: fixture, stdio: "pipe" });
    fs.mkdirSync(path.join(fixture, "tests"));
    fs.mkdirSync(path.join(fixture, "node_modules"));
    const term = String.fromCharCode(65, 73);
    fs.writeFileSync(path.join(fixture, "tests/probe.test.cjs"), term);
    fs.writeFileSync(path.join(fixture, "notes.txt"), String.fromCharCode(120,64,101,120,97,109,112,108,101,46,105,110,118,97,108,105,100));
    fs.writeFileSync(path.join(fixture, "node_modules/vendor.js"), term);
    fs.writeFileSync(path.join(fixture, "ignored.txt"), term);
    assert.deepEqual(listProjectFiles(fixture), [".gitignore", "notes.txt", "tests/probe.test.cjs", "tracked.txt"]);
    assert.deepEqual(findings(fixture), [
      "notes.txt contains contact data or a secret-shaped value",
      "tests/probe.test.cjs contains a forbidden term"
    ]);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
