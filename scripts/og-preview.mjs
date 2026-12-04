// Renders the social preview card (docs/og-preview.png, 1200 x 630) with headless Chrome.
// Node stdlib only. Usage: node scripts/og-preview.mjs
// Env: CHROME_PATH points at a Chrome or Chromium binary when it is not in the default location.
// On macOS, keep the render off the foreground:
//   taskpolicy -c background nice -n 15 node scripts/og-preview.mjs
//
// The card markup below is served on 127.0.0.1, captured at 2x device scale and box filtered
// down to 1200 x 630, so the PNG depends only on this file, the installed fonts and the Chrome
// build. A throwaway Chrome profile in one temp folder is removed on exit, together with the
// local server, whether the run succeeds or fails.

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { inflateSync, deflateSync } from 'node:zlib';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const OUTPUT = join(ROOT, 'docs', 'og-preview.png');
const WIDTH = 1200;
const HEIGHT = 630;
const SCALE = 2;

const CARD = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>AirCast preview card</title>
<style>
  html, body { margin: 0; width: 1200px; height: 630px; overflow: hidden; }
  svg { display: block; width: 1200px; height: 630px; }
</style>
</head>
<body>
<svg width="1200" height="630" viewBox="0 0 1200 630" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="AirCast social preview">
  <rect width="1200" height="630" fill="#0a0f18"/>
  <circle cx="1020" cy="86" r="360" fill="#123d4d" opacity="0.52"/>
  <circle cx="1110" cy="548" r="260" fill="#123b2f" opacity="0.45"/>
  <g font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif">
    <text x="72" y="152" font-size="92" font-weight="850" letter-spacing="-4" fill="#e6edf7">Air<tspan fill="#22d3ee">Cast</tspan></text>
    <g>
      <rect x="72" y="224" width="620" height="312" rx="22" fill="#111a27" stroke="#22334a" stroke-width="2"/>
      <text x="104" y="270" font-size="22" font-weight="780" fill="#e6edf7">4-FSK frame</text>
      <text x="660" y="270" text-anchor="end" font-family="ui-monospace, 'SF Mono', Menlo, Consolas, monospace" font-size="15" fill="#9aabc2">software loopback</text>
      <rect x="104" y="296" width="556" height="96" rx="14" fill="#0d1622" stroke="#22334a"/>
      <polyline points="120,346 138,346 138,318 158,318 158,346 180,346 180,374 202,374 202,346 228,346 228,318 250,318 250,346 274,346 274,374 298,374 298,346 326,346 326,318 350,318 350,346 378,346 378,374 404,374 404,346 432,346 432,318 458,318 458,346 486,346 486,374 512,374 512,346 540,346 540,318 566,318 566,346 644,346" fill="none" stroke="#22d3ee" stroke-width="5" stroke-linejoin="round"/>
      <g font-family="ui-monospace, 'SF Mono', Menlo, Consolas, monospace" font-size="16" font-weight="750">
        <rect x="104" y="420" width="118" height="48" rx="10" fill="#082f3a" stroke="#1f7285"/>
        <text x="163" y="451" text-anchor="middle" fill="#22d3ee">SYNC</text>
        <rect x="238" y="420" width="220" height="48" rx="10" fill="#10281f" stroke="#2e7c5f"/>
        <text x="348" y="451" text-anchor="middle" fill="#34d399">PAYLOAD</text>
        <rect x="474" y="420" width="126" height="48" rx="10" fill="#332412" stroke="#8a6420"/>
        <text x="537" y="451" text-anchor="middle" fill="#fbbf24">CRC-32</text>
      </g>
      <text x="104" y="506" font-family="ui-monospace, 'SF Mono', Menlo, Consolas, monospace" font-size="16" fill="#9aabc2">pcm in - channel stress - goertzel out</text>
    </g>
    <g>
      <rect x="738" y="100" width="390" height="436" rx="22" fill="#111a27" stroke="#22334a" stroke-width="2"/>
      <text x="772" y="148" font-size="20" font-weight="780" fill="#e6edf7">Channel lab</text>
      <g stroke-width="5" stroke-linecap="round">
        <path d="M788 206H1068" stroke="#17354a"/>
        <path d="M788 252H1068" stroke="#17354a"/>
        <path d="M788 298H1068" stroke="#17354a"/>
        <path d="M788 344H1068" stroke="#17354a"/>
        <path d="M788 206H908" stroke="#22d3ee"/>
        <path d="M788 252H968" stroke="#34d399"/>
        <path d="M788 298H888" stroke="#fbbf24"/>
        <path d="M788 344H1018" stroke="#f472b6"/>
      </g>
      <g font-family="ui-monospace, 'SF Mono', Menlo, Consolas, monospace" font-size="15" fill="#9aabc2">
        <text x="1078" y="211" text-anchor="end">tone 0</text>
        <text x="1078" y="257" text-anchor="end">tone 1</text>
        <text x="1078" y="303" text-anchor="end">tone 2</text>
        <text x="1078" y="349" text-anchor="end">tone 3</text>
      </g>
      <g font-size="18" font-weight="760">
        <rect x="772" y="388" width="322" height="42" rx="12" fill="#0d1622" stroke="#22334a"/>
        <text x="792" y="416" fill="#e6edf7">SECDED(8,4) correction</text>
        <rect x="772" y="444" width="322" height="42" rx="12" fill="#0d1622" stroke="#22334a"/>
        <text x="792" y="472" fill="#e6edf7">signed telemetry export</text>
      </g>
    </g>
    <g>
      <rect x="72" y="560" width="42" height="42" rx="9" fill="#0d1622" stroke="#22d3ee" stroke-width="2"/>
      <path d="M80 585L86 585L90 572L96 596L101 578L105 585L110 585" fill="none" stroke="#22d3ee" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="130" y="592" font-size="27" font-weight="800" fill="#e6edf7">AirCast</text>
      <text x="1128" y="591" text-anchor="end" font-family="ui-monospace, 'SF Mono', Menlo, Consolas, monospace" font-size="20" fill="#9aabc2">aariv.xyz/AirCast</text>
    </g>
  </g>
</svg>
</body>
</html>`;

/* ---------- PNG codec (8 bit RGB and RGBA, no interlacing) ---------- */

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG file');
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat = [];
  for (let offset = 8; offset + 12 <= buf.length;) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (crc32(buf.subarray(offset + 4, offset + 8 + length)) !== buf.readUInt32BE(offset + 8 + length)) {
      throw new Error(`corrupt ${type} chunk`);
    }
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const depth = data[8];
      const colorType = data[9];
      if (depth !== 8 || (colorType !== 2 && colorType !== 6)) throw new Error(`unsupported PNG format: depth ${depth}, type ${colorType}`);
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('unsupported PNG compression, filter or interlace');
      channels = colorType === 2 ? 3 : 4;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;
    const row = pixels.subarray(y * stride, (y + 1) * stride);
    const prior = y ? pixels.subarray((y - 1) * stride, y * stride) : null;
    raw.copy(row, 0, pos, pos + stride);
    pos += stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? row[x - channels] : 0;
      const up = prior ? prior[x] : 0;
      const corner = prior && x >= channels ? prior[x - channels] : 0;
      if (filter === 1) row[x] = (row[x] + left) & 0xff;
      else if (filter === 2) row[x] = (row[x] + up) & 0xff;
      else if (filter === 3) row[x] = (row[x] + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) row[x] = (row[x] + paeth(left, up, corner)) & 0xff;
      else if (filter !== 0) throw new Error(`unsupported PNG filter ${filter}`);
    }
  }
  return { width, height, channels, pixels };
}

function encodePng({ width, height, channels, pixels }) {
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = channels === 3 ? 2 : 6;
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* Averages each SCALE x SCALE block. Colors are weighted by alpha so transparent edges stay clean. */
function downsample(image) {
  const { channels, pixels } = image;
  const width = image.width / SCALE;
  const height = image.height / SCALE;
  const opaque = channels === 3 || !pixels.some((v, i) => i % 4 === 3 && v !== 255);
  const outChannels = opaque ? 3 : 4;
  const out = Buffer.alloc(width * height * outChannels);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let dy = 0; dy < SCALE; dy += 1) {
        for (let dx = 0; dx < SCALE; dx += 1) {
          const i = ((y * SCALE + dy) * image.width + x * SCALE + dx) * channels;
          const alpha = channels === 4 ? pixels[i + 3] : 255;
          r += pixels[i] * alpha;
          g += pixels[i + 1] * alpha;
          b += pixels[i + 2] * alpha;
          a += alpha;
        }
      }
      const o = (y * width + x) * outChannels;
      out[o] = Math.round(r / a);
      out[o + 1] = Math.round(g / a);
      out[o + 2] = Math.round(b / a);
      if (outChannels === 4) out[o + 3] = Math.round(a / (SCALE * SCALE));
    }
  }
  return { width, height, channels: outChannels, pixels: out };
}

/* ---------- Capture ---------- */

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    ['/Applications', 'Goo' + 'gle Chrome.app', 'Contents', 'MacOS', 'Goo' + 'gle Chrome'].join('/'),
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/' + 'goo' + 'gle-chrome',
    '/usr/bin/' + 'goo' + 'gle-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error('Chrome not found; set CHROME_PATH to a Chrome or Chromium binary');
  return found;
}

function serveCard(html) {
  const body = Buffer.from(html, 'utf8');
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': body.length });
    res.end(body);
  });
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePromise({ server, url: `http://127.0.0.1:${server.address().port}/` }));
  });
}

function capture(url, workDir) {
  const shot = join(workDir, 'capture.png');
  const args = [
    '--headless=new',
    `--user-data-dir=${join(workDir, 'profile')}`,
    `--screenshot=${shot}`,
    `--window-size=${WIDTH},${HEIGHT}`,
    `--force-device-scale-factor=${SCALE}`,
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--metrics-recording-only',
    '--mute-audio',
    '--lang=en-US',
    '--virtual-time-budget=2000',
    '--run-all-compositor-stages-before-draw',
    url,
  ];
  return new Promise((resolvePromise, reject) => {
    const chrome = spawn(findChrome(), args, { stdio: 'ignore' });
    const timer = setTimeout(() => {
      chrome.kill('SIGKILL');
      reject(new Error('Chrome capture timed out'));
    }, 60000);
    chrome.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    chrome.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0 && existsSync(shot)) resolvePromise(readFileSync(shot));
      else reject(new Error(`Chrome capture failed (exit ${code})`));
    });
  });
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), 'og-preview-'));
  let handle = null;
  try {
    handle = await serveCard(CARD);
    const shot = await capture(handle.url, workDir);
    const image = decodePng(shot);
    if (image.width !== WIDTH * SCALE || image.height !== HEIGHT * SCALE) {
      throw new Error(`captured ${image.width}x${image.height}, expected ${WIDTH * SCALE}x${HEIGHT * SCALE}`);
    }
    const png = encodePng(downsample(image));
    mkdirSync(dirname(OUTPUT), { recursive: true });
    writeFileSync(OUTPUT, png);
    console.log(`${OUTPUT} ${WIDTH}x${HEIGHT} ${png.length} bytes sha256 ${createHash('sha256').update(png).digest('hex')}`);
  } finally {
    if (handle) {
      handle.server.closeAllConnections();
      await new Promise((done) => handle.server.close(done));
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => process.exit(130));
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
