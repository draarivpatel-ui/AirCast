"use strict";
const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
require("../js/modem-dsp.js");
const dsp = globalThis.AirCastDSP;
const privacy = require("../js/private-packets.js");

async function main() {
  if (process.argv.slice(2).some(a => a !== "--check")) throw new Error("Usage: node tests/benchmark.cjs --check");
  const started = performance.now();
  const profileResults = [];
  for (const profile of Object.values(dsp.PROFILES)) {
    const points = await dsp.runBERSweep("hi", profile, [-30, -24, -18, -12, -6, 0, 6, 12, 18, 24], 50, null, 42);
    assert.equal(points.at(-1).codedSuccesses, 50);
    assert.equal(points.at(-1).uncodedSuccesses, 50);
    assert.equal(points[0].codedSuccesses, 0);
    for (const p of points) {
      assert.equal(p.codedRate, p.codedSuccesses / p.trials);
      assert.equal(p.uncodedRate, p.uncodedSuccesses / p.trials);
      assert.ok(p.codedDurationMs > p.uncodedDurationMs);
    }
    const repeat = await dsp.runBERSweep("hi", profile, [-30], 50, null, 42);
    assert.deepEqual(repeat[0], points[0]);
    profileResults.push({
      profile: profile.id, payloadBytes: 2, seed: 42, points: points.length,
      trialsPerPoint: 50, trialsPerBranch: 500,
      codedDurationMs: points[0].codedDurationMs,
      uncodedDurationMs: points[0].uncodedDurationMs,
      codedSuccesses: points.map(p => p.codedSuccesses),
      uncodedSuccesses: points.map(p => p.uncodedSuccesses)
    });
  }
  const boundary = await privacy.createBoundary();
  const packet = { version: 1, sequence: 0, intent: "measure", level: "ok", value: 7 };
  const envelope = await boundary.seal(packet);
  const frame = dsp.buildFrame(dsp.strToBytes(JSON.stringify(envelope))).frame;
  const profile = dsp.PROFILES.audible;
  const synth = dsp.synthesizePCM(frame, profile);
  const decoded = dsp.demodulate(synth.pcm, profile);
  assert.equal(decoded.parsed.ok, true);
  assert.deepEqual(await boundary.open(JSON.parse(decoded.payloadStr)), packet);
  await assert.rejects(boundary.open(envelope), /replay/i);
  const credential = await privacy.createCredential();
  assert.equal(await privacy.verifyCredential(credential), true);
  console.log(JSON.stringify({
    ok: true, profiles: profileResults,
    encryptedPcmRoundTrip: true, replayRejected: true, signatureVerified: true,
    runtimeMs: Math.round(performance.now() - started)
  }, null, 2));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
