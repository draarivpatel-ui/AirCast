"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const privacy = require("../js/private-packets.js");
const packet = { version: 1, sequence: 0, intent: "measure", level: "ok", value: 7 };

test("closed schemas reject extra fields and free-form values", () => {
  assert.equal(privacy.validatePacket(packet), true);
  assert.equal(privacy.validatePacket({ ...packet, private_field: "synthetic" }), false);
  assert.equal(privacy.validatePacket({ ...packet, intent: "free text" }), false);
  assert.equal(privacy.validatePacket({ ...packet, value: true }), false);
  assert.equal(privacy.validatePacket({ ...packet, name: "someone" }), false);
  assert.equal(privacy.validatePacket({ ...packet, email: "synthetic" }), false);
});

test("packet schema boundary checks reject NaN, floats and out-of-range numbers", () => {
  assert.equal(privacy.validatePacket({ ...packet, value: NaN }), false);
  assert.equal(privacy.validatePacket({ ...packet, value: Infinity }), false);
  assert.equal(privacy.validatePacket({ ...packet, value: 7.5 }), false);
  assert.equal(privacy.validatePacket({ ...packet, value: 1001 }), false);
  assert.equal(privacy.validatePacket({ ...packet, value: -1001 }), false);
  assert.equal(privacy.validatePacket({ ...packet, sequence: -1 }), false);
  assert.equal(privacy.validatePacket({ ...packet, sequence: 65536 }), false);
  assert.equal(privacy.validatePacket({ ...packet, version: 2 }), false);
  assert.equal(privacy.validatePacket(null), false);
  assert.equal(privacy.validatePacket([]), false);
  assert.equal(privacy.validatePacket("string"), false);
  assert.equal(privacy.validatePacket({ ...packet, level: "critical" }), false);
  assert.equal(privacy.validatePacket({ ...packet, intent: "ack", level: "idle", value: -1000 }), true);
});

test("real AES-GCM round trip, replay and wrong-key rejection", async () => {
  const boundary = await privacy.createBoundary();
  const envelope = await boundary.seal(packet);
  assert.deepEqual(await boundary.open(envelope), packet);
  await assert.rejects(boundary.open(envelope));
  const wrong = await privacy.createBoundary();
  await assert.rejects(wrong.open(envelope));
  const second = await boundary.seal({ ...packet, sequence: 1 });
  await assert.rejects(boundary.open({ ...second, ciphertext: "AA==" }));
});

test("seal rejects packets that violate the closed schema", async () => {
  const boundary = await privacy.createBoundary();
  await assert.rejects(boundary.seal({ ...packet, extra: 1 }), /schema/i);
  await assert.rejects(boundary.seal({ ...packet, value: NaN }), /schema/i);
});

test("envelope validation rejects malformed shapes and oversized inputs", async () => {
  const boundary = await privacy.createBoundary();
  const wire = await boundary.seal(packet);
  await assert.rejects(boundary.open({ ...wire, extra: 1 }));
  await assert.rejects(boundary.open({ nonce: wire.nonce }));
  await assert.rejects(boundary.open({ ...wire, ciphertext: "x".repeat(4097) }));
  await assert.rejects(boundary.open({ ...wire, nonce: "x".repeat(25) }));
  await assert.rejects(boundary.open({ ...wire, nonce: "not-base64!" }));
  await assert.rejects(boundary.open({ ...wire, nonce: "" }));
  await assert.rejects(boundary.open({ ...wire, nonce: "AAAAAAAAAAAAAAAA" }));
  await assert.rejects(boundary.open(null));
});

test("noncanonical nonce encodings cannot bypass the replay set", async () => {
  const boundary = await privacy.createBoundary();
  const wire = await boundary.seal(packet);
  await assert.rejects(boundary.open({ ...wire, nonce: " " + wire.nonce }));
  await assert.rejects(boundary.open({ ...wire, nonce: wire.nonce + "=" }));
  // The original canonical envelope is still usable afterwards.
  assert.deepEqual(await boundary.open(wire), packet);
});

test("concurrent receives and alternate nonce encodings cannot bypass replay checks", async () => {
  const boundary = await privacy.createBoundary();
  const wire = await boundary.seal(packet);
  const responses = await Promise.allSettled([boundary.open(wire), boundary.open(wire)]);
  assert.equal(responses.filter(r => r.status === "fulfilled").length, 1);
  await assert.rejects(boundary.open({ ...wire, nonce: " " + wire.nonce }));
});

test("failed decrypts do not burn a nonce or leave entries pending", async () => {
  const boundary = await privacy.createBoundary();
  const wire = await boundary.seal(packet);
  const tampered = { ...wire, ciphertext: wire.ciphertext.slice(0, -4) + "AAAA" };
  await assert.rejects(boundary.open(tampered), /Authentication failed/);
  assert.deepEqual(await boundary.open(wire), packet);
  await assert.rejects(boundary.open(wire), /replayed/i);
  // A fresh envelope with a different nonce must still be accepted.
  assert.deepEqual(await boundary.open(await boundary.seal({ ...packet, sequence: 2 })), { ...packet, sequence: 2 });
});

test("anonymous Ed25519 identity is signed and tampering is rejected", async () => {
  const credential = await privacy.createCredential();
  assert.equal(await privacy.verifyCredential(credential), true);
  assert.equal(await privacy.verifyCredential({ ...credential, badge: "tampered" }), false);
  assert.equal(await privacy.verifyCredential({ ...credential, subject: "not-a-uuid" }), false);
  assert.equal(Object.hasOwn(credential, "name"), false);
  assert.equal(Object.hasOwn(credential, "email"), false);
  assert.equal(Object.hasOwn(credential, "student_id"), false);
  assert.deepEqual(Object.keys(credential).sort(), JSON.parse(privacy.CREDENTIAL_KEYS));
});

test("credential verifier rejects malformed objects and bad encodings", async () => {
  const credential = await privacy.createCredential();
  assert.equal(await privacy.verifyCredential(null), false);
  assert.equal(await privacy.verifyCredential([]), false);
  assert.equal(await privacy.verifyCredential({ ...credential, extra: 1 }), false);
  assert.equal(await privacy.verifyCredential({ ...credential, public_key: "!!" }), false);
  assert.equal(await privacy.verifyCredential({ ...credential, signature: "!!" }), false);
  assert.equal(await privacy.verifyCredential({ ...credential, version: 2 }), false);
  assert.equal(await privacy.verifyCredential({ ...credential, issuer: "trusted-authority" }), false);
});

test("credential subject is an opaque random UUID with no personal fields", async () => {
  const a = await privacy.createCredential();
  const b = await privacy.createCredential();
  assert.match(a.subject, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(a.subject, b.subject);
  assert.notEqual(a.public_key, b.public_key);
  const blob = JSON.stringify(a);
  assert.ok(!/name|email|school|student|address|phone/i.test(blob));
});

test("sealing the same packet twice yields distinct nonces and ciphertexts", async () => {
  const boundary = await privacy.createBoundary();
  const a = await boundary.seal(packet), b = await boundary.seal(packet);
  assert.notEqual(a.nonce, b.nonce);
  assert.notEqual(a.ciphertext, b.ciphertext);
  assert.equal(Buffer.from(a.nonce, "base64").length, 12);
  assert.deepEqual(await boundary.open(a), packet);
  assert.deepEqual(await boundary.open(b), packet);
});


test("closed schemas also reject hidden own fields and symbol fields", async () => {
  const hidden = { ...packet };
  Object.defineProperty(hidden, "extra", { value: "synthetic", enumerable: false });
  assert.equal(privacy.validatePacket(hidden), false);
  assert.equal(privacy.validatePacket({ ...packet, [Symbol("extra")]: 7 }), false);
  const boundary = await privacy.createBoundary();
  await assert.rejects(boundary.seal(hidden), /schema/);
});

test("seal serializes only a primitive snapshot and ignores inherited toJSON", async () => {
  let calls = 0;
  const inherited = Object.assign(Object.create({
    toJSON() { calls++; return { ...packet, private_field: "synthetic" }; }
  }), packet);
  assert.equal(privacy.validatePacket(inherited), true);
  const boundary = await privacy.createBoundary();
  const opened = await boundary.open(await boundary.seal(inherited));
  assert.deepEqual(opened, packet);
  assert.deepEqual(Object.keys(opened).sort(), JSON.parse(privacy.PACKET_KEYS));
  assert.equal(calls, 0);
});

test("seal reads each field once before validating its snapshot", async () => {
  let reads = 0;
  const changing = { ...packet };
  Object.defineProperty(changing, "value", {
    enumerable: true, get() { return ++reads === 1 ? 7 : { private_field: "synthetic" }; }
  });
  const boundary = await privacy.createBoundary();
  assert.deepEqual(await boundary.open(await boundary.seal(changing)), packet);
  assert.equal(reads, 1);
  await assert.rejects(boundary.seal({ ...packet, value: new Number(7) }), /schema/i);
});
