"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { deflateSync } = require("node:zlib");
const { DASHES, FORBIDDEN, PII, pngMetadata } = require("./helpers/project-hygiene.cjs");

const ROOT = path.join(__dirname, "..");
const REPO = "AirCast";
const PREVIEW = "docs/og-preview.png";
const IMAGE = "https://aariv.xyz/" + REPO + "/" + PREVIEW;

function metaValues(html, key) {
  const out = [];
  for (const tag of html.matchAll(/<meta\s[^>]*>/gi)) {
    const attrs = {};
    for (const match of tag[0].matchAll(/([a-z:-]+)="([^"]*)"/gi)) attrs[match[1].toLowerCase()] = match[2];
    if (attrs.property === key || attrs.name === key) out.push(attrs.content);
  }
  return out;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  return out;
}

function png(...chunks) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), ...chunks, chunk("IEND", Buffer.alloc(0))]);
}

test("social preview metadata points at one absolute committed 1200 by 630 PNG", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.deepEqual(metaValues(html, "og:image"), [IMAGE]);
  assert.deepEqual(metaValues(html, "twitter:image"), [IMAGE]);
  assert.deepEqual(metaValues(html, "twitter:card"), ["summary_large_image"]);
  assert.deepEqual(metaValues(html, "og:image:type"), ["image/png"]);
  assert.deepEqual(metaValues(html, "og:image:width"), ["1200"]);
  assert.deepEqual(metaValues(html, "og:image:height"), ["630"]);
  assert.deepEqual(metaValues(html, "og:url"), ["https://aariv.xyz/" + REPO + "/"]);
  assert.ok(metaValues(html, "og:image:alt")[0].length > 20, "og:image:alt describes the card");
  assert.ok(metaValues(html, "twitter:image:alt")[0].length > 20, "twitter:image:alt describes the card");
  assert.equal(new URL(IMAGE).pathname, "/" + REPO + "/" + PREVIEW);

  const file = path.join(ROOT, PREVIEW);
  assert.ok(fs.statSync(file).size > 1000, "committed preview image is present and not a stub");
  const pngBytes = fs.readFileSync(file);
  assert.deepEqual([...pngBytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], "png signature");
  assert.equal(pngBytes.toString("ascii", 12, 16), "IHDR", "first chunk is IHDR");
  assert.equal(pngBytes.readUInt32BE(16), 1200, "width");
  assert.equal(pngBytes.readUInt32BE(20), 630, "height");
  assert.equal(pngBytes.toString("ascii", pngBytes.length - 8, pngBytes.length - 4), "IEND", "png is complete");
  const text = pngMetadata(pngBytes);
  assert.equal(DASHES.test(text), false, "no dash in png metadata");
  assert.equal(FORBIDDEN.test(text), false, "no forbidden term in png metadata");
  assert.equal(PII.test(text), false, "no contact data in png metadata");

  const generator = fs.readFileSync(path.join(ROOT, "scripts", "og-preview.mjs"), "utf8");
  assert.ok(generator.length > 5000, "the render script that produces the PNG is committed with it");
  assert.equal([...generator].every((ch) => ch.charCodeAt(0) < 128), true, "the render script is ASCII");
  assert.equal(generator.includes("innerHTML") || generator.includes("outerHTML") || generator.includes("insertAdjacentHTML"), false, "the render script injects no markup");
});

test("project hygiene reads PNG text chunks and never picture bytes", () => {
  assert.equal(pngMetadata(png(chunk("IDAT", Buffer.from([0, 255, 0, 0, 255])))), "", "pixel bytes are not text");
  const term = String.fromCharCode(0x73, 0x65, 0x61, 0x6d, 0x6c, 0x65, 0x73, 0x73);
  const tagged = pngMetadata(png(chunk("tEXt", Buffer.from("Comment\0built with " + term, "latin1"))));
  assert.match(tagged, /Comment: built with /);
  assert.equal(FORBIDDEN.test(tagged), true, "a forbidden term in a PNG text chunk is still reported");
  const compressed = pngMetadata(png(chunk("zTXt", Buffer.concat([
    Buffer.from("Note\0\0", "latin1"),
    deflateSync(Buffer.from(term, "latin1")),
  ]))));
  assert.equal(FORBIDDEN.test(compressed), true, "a compressed PNG text chunk is still reported");
  assert.throws(() => pngMetadata(Buffer.from("not a png")), /Not a PNG file/);
});
