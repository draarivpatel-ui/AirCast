"use strict";
// Real headless Chromium audit, zero added dependencies: launches the
// installed chrome-headless-shell (Playwright cache) or Google Chrome,
// serves the repo over a local-only HTTP origin, and drives the page over
// the DevTools protocol with Node's built-in WebSocket.
//
// Run: node tests/browser-audit.cjs [--chrome /path/to/chrome]
// Exits nonzero if any check fails.

const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const CHROME_CANDIDATES = [
  process.env.AIRCAST_CHROME,
  path.join(os.homedir(), "Library/Caches/ms-playwright"),
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);

function findChrome() {
  for (const c of CHROME_CANDIDATES) {
    if (c.endsWith("ms-playwright")) {
      // Headless shell first: the "for Testing" full build can stall before
      // printing a DevTools endpoint in this environment.
      const dirs = fs.readdirSync(c).filter(e => e.startsWith("chromium"))
        .sort((a, b) => (b.includes("headless") ? 1 : 0) - (a.includes("headless") ? 1 : 0));
      for (const entry of dirs) {
        const dir = path.join(c, entry);
        for (const name of ["chrome-headless-shell-mac-arm64/chrome-headless-shell",
          "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          "chrome-mac/Chromium.app/Contents/MacOS/Chromium"]) {
          const p = path.join(dir, name);
          if (fs.existsSync(p)) return p;
        }
      }
      continue;
    }
    if (fs.existsSync(c)) return c;
  }
  return null;
}

// Local-only static server; every served byte is a repository file.
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
function serve() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://local");
      let rel = decodeURIComponent(url.pathname);
      if (rel === "/" ) rel = "/index.html";
      const file = path.normalize(path.join(ROOT, rel));
      if (!file.startsWith(ROOT + path.sep) || rel.includes("..")) {
        res.writeHead(403); res.end(); return;
      }
      fs.readFile(file, (err, data) => {
        if (err) { res.writeHead(404); res.end("not found"); return; }
        res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
        res.end(data);
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function launchChrome(binary, profile) {
  const args = [
    "--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-background-networking", "--mute-audio",
    "--remote-debugging-port=0", "--user-data-dir=" + profile,
  ];
  const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("Chrome DevTools endpoint never appeared")), 40000);
    const scan = chunk => {
      buf += chunk;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m) { clearTimeout(timer); resolve({ child, wsUrl: m[1] }); }
    };
    child.stderr.on("data", scan);
    child.stdout.on("data", scan);
    child.on("exit", code => reject(new Error("Chrome exited early: " + code)));
  });
}

// Minimal CDP client over the built-in WebSocket, flattened sessions.
class Cdp {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); this.handlers = []; }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => resolve();
      this.ws.onerror = e => reject(new Error("CDP socket failed"));
      this.ws.onmessage = e => {
        const msg = JSON.parse(e.data);
        if (msg.id != null) {
          const p = this.pending.get(msg.id);
          if (p) { this.pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); }
        } else for (const h of this.handlers) h(msg);
      };
    });
  }
  send(method, params, sessionId) {
    const id = ++this.id;
    const msg = { id, method, params: params || {} };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(msg));
    });
  }
  on(fn) { this.handlers.push(fn); }
  async waitEvent(method, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for " + method)), timeoutMs || 15000);
      const h = msg => {
        if (msg.method === method) {
          clearTimeout(timer);
          this.handlers = this.handlers.filter(x => x !== h);
          resolve(msg.params);
        }
      };
      this.handlers.push(h);
    });
  }
}

async function evalIn(cdp, session, expression) {
  const r = await cdp.send("Runtime.evaluate", {
    expression, returnByValue: true, awaitPromise: true, timeout: 120000,
  }, session);
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error("page evaluate failed: " + (d.exception && d.exception.description || d.text));
  }
  return r.result.value;
}

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: !!ok, detail: detail || "" });
  console.log((ok ? "  PASS " : "  FAIL ") + name + (detail ? " | " + detail : ""));
}

async function auditViewport(cdp, wsUrl, width, height, origin) {
  console.log("\n== viewport " + width + "x" + height + " ==");
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId: session } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const consoleErrors = [], pageErrors = [], requests = [];
  cdp.on(msg => {
    if (msg.sessionId !== session) return;
    if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
      consoleErrors.push("error: " + (msg.params.args || []).map(a => a.value || a.description || "").join(" "));
    }
    if (msg.method === "Runtime.exceptionThrown") {
      pageErrors.push(msg.params.exceptionDetails.exception
        ? msg.params.exceptionDetails.exception.description : msg.params.exceptionDetails.text);
    }
    if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") {
      pageErrors.push("log: " + msg.params.entry.text);
    }
    if (msg.method === "Network.requestWillBeSent") {
      requests.push(msg.params.request.url);
    }
  });
  await cdp.send("Page.enable", {}, session);
  await cdp.send("Runtime.enable", {}, session);
  await cdp.send("Log.enable", {}, session);
  await cdp.send("Network.enable", {}, session);
  await cdp.send("Emulation.setDeviceMetricsOverride",
    { width, height, deviceScaleFactor: 1, mobile: width < 500 }, session);
  const loaded = cdp.waitEvent("Page.loadEventFired", 20000);
  await cdp.send("Page.navigate", { url: origin + "/" }, session);
  await loaded;

  check("page loads every AirCast module", await evalIn(cdp, session,
    "!!(window.AirCastDSP && window.AirCastViz && window.AirCastAQI && window.AirCastApp && " +
    "window.AirCastLab && window.AirCastExport && window.AirCastSelfTest)"));
  check("deployed build marker present", await evalIn(cdp, session,
    "document.querySelector('meta[name=\"aircast-build\"]').content === 'channel-lab-2026-11'"),
    "channel-lab-2026-11");
  check("no horizontal overflow at load", await evalIn(cdp, session,
    "document.documentElement.scrollWidth <= document.documentElement.clientWidth"),
    await evalIn(cdp, session, "document.documentElement.scrollWidth + ' vs ' + document.documentElement.clientWidth"));
  check("six channel preset chips render", await evalIn(cdp, session,
    "document.querySelectorAll('#labPresets button[data-lab-preset]').length === 6"));

  // Channel stress presets, all must decode the 107-byte lab packet.
  for (const preset of ["studio", "classroom", "street", "telephone", "echo", "drift"]) {
    const r = await evalIn(cdp, session,
      "(AirCastLab.selectPreset('" + preset + "'), JSON.stringify((x => ({ok:x.ok,ber:x.ber,reason:x.reason}))(AirCastLab.runLabTest())))")
      .then(JSON.parse);
    check("channel preset " + preset + " decodes the lab packet", r.ok, r.reason + " ber " + r.ber);
  }

  check("SNR sweep draws the chart with a measured threshold", await evalIn(cdp, session, `(async () => {
    document.getElementById('labTrials').value = '8';
    const pts = await AirCastLab.runLabSweep();
    const svg = !!document.querySelector('#labChart svg.snr-svg');
    const tips = document.querySelectorAll('#labChart circle title').length;
    return pts.length === 13 && svg && tips === 26;
  })()`));
  check("sweep reports a 0..90 percent decode threshold", await evalIn(cdp, session,
    "/dB at >=90% decode|not reached/.test(document.getElementById('labThreshold').textContent)"));

  const st = await evalIn(cdp, session, "AirCastSelfTest.runPanel()");
  check("in-page self-tests all pass", st.ok, st.pass + " / " + st.total + " checks");

  const exp = await evalIn(cdp, session, `(() => {
    const t = AirCastExport.exportTranscript('json');
    const text = JSON.stringify(t);
    const clean = AirCastExport.verifyExport(text);
    const bad = JSON.parse(text); bad.records[0].ber = 0.9;
    const tampered = AirCastExport.verifyExport(JSON.stringify(bad));
    const csv = AirCastExport.transcriptToCsv(t);
    const csvOk = AirCastExport.verifyExport(csv).ok;
    const md = AirCastExport.transcriptToMarkdown(t);
    const mdOk = AirCastExport.verifyExport(md).ok;
    return { signed: /^[0-9a-f]{64}$/.test(t.signature_sha256), clean: clean.ok,
             tampered: !tampered.ok, csv: csvOk, md: mdOk };
  })()`);
  check("JSON export is signed and verifies clean", exp.signed && exp.clean);
  check("CSV and Markdown serializations verify against the same signature", exp.csv && exp.md);
  check("tampered record fails verification", exp.tampered);

  const bm = await evalIn(cdp, session, `(() => {
    const h = AirCastExport.bookmark();
    const s = AirCastExport.decodeState(location.hash);
    return { wrote: /^#aircast=/.test(location.hash), state: s && s.channel };
  })()`);
  check("URL bookmark writes a decodable #aircast state", bm.wrote && !!bm.state, bm.state || "no state");

  check("EPA calculator resolves CO 9.5 ppm to AQI 101", await evalIn(cdp, session, `(() => {
    document.getElementById('aqiCalcPollutant').value = 'CO';
    document.getElementById('aqiCalcConc').value = '9.5';
    return AirCastAQI.updateCalculator().aqi === 101;
  })()`));
  check("CO sub-index row renders in the dashboard", await evalIn(cdp, session,
    "/ppm \\(sub-index \\d+\\)/.test(document.getElementById('aqiCoVal').textContent)"));

  const over = await evalIn(cdp, session, `(() => {
    const bad = [];
    for (const elx of document.querySelectorAll('body *')) {
      const r = elx.getBoundingClientRect();
      if (r.width > 0 && r.right > document.documentElement.clientWidth + 1) {
        bad.push((elx.id || elx.className || elx.tagName).toString().slice(0, 40));
      }
    }
    return bad;
  })()`);
  check("no element overflows the viewport after all panels ran", over.length === 0,
    over.length ? "offenders: " + over.slice(0, 4).join(", ") : "");

  const external = requests.filter(u => {
    try {
      const host = new URL(u).host;
      return host && !u.startsWith(origin) && !u.startsWith("blob:") && !u.startsWith("data:");
    } catch (_) { return true; }
  });
  check("zero external network requests", external.length === 0,
    external.length ? external.slice(0, 3).join(", ") : requests.length + " requests all same-origin");
  check("zero console errors", consoleErrors.length === 0, consoleErrors.slice(0, 2).join("; "));
  check("zero uncaught page errors", pageErrors.length === 0, pageErrors.slice(0, 2).join("; "));

  await cdp.send("Target.closeTarget", { targetId });
}

async function main() {
  const chrome = findChrome();
  if (!chrome) { console.error("no chrome binary found"); process.exit(2); }
  console.log("chrome: " + chrome);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "aircast-audit-"));
  const server = await serve();
  const port = server.address().port;
  const origin = "http://127.0.0.1:" + port;
  let child;
  try {
    const boot = await launchChrome(chrome, profile);
    child = boot.child;
    const cdp = new Cdp(boot.wsUrl);
    await cdp.connect();
    await auditViewport(cdp, boot.wsUrl, 1440, 900, origin);
    await auditViewport(cdp, boot.wsUrl, 390, 844, origin);
    cdp.ws.close();
  } finally {
    if (child) {
      child.kill("SIGKILL");
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 1000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    }
    server.close();
    // Chrome can finish a final profile write after SIGKILL. Retry the cleanup
    // briefly so a fast successful audit does not fail on its own teardown.
    for (let attempt = 0; attempt < 10; attempt++) {
      try { fs.rmSync(profile, { recursive: true, force: true }); break; }
      catch (e) {
        if (attempt === 9 || !["ENOTEMPTY", "EBUSY", "EPERM"].includes(e.code)) throw e;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  }
  const failed = checks.filter(c => !c.ok);
  console.log("\n" + checks.length + " checks, " + (checks.length - failed.length) + " pass, " +
    failed.length + " fail");
  if (failed.length) {
    for (const f of failed) console.log("  failed: " + f.name + (f.detail ? " | " + f.detail : ""));
    process.exit(1);
  }
}

main().catch(e => { console.error("audit error: " + e.message); process.exit(2); });
