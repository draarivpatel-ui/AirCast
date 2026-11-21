/**
 * AirCast / private-packets.js
 * Local cryptographic boundary primitives: a closed packet schema, AES-GCM
 * envelopes with replay rejection, and an ephemeral Ed25519 identity object.
 * No network transport, no persistence and no personal fields are accepted.
 * A closed field list cannot stop a malicious sender from encoding data in
 * numbers; that limit is stated in the UI and documentation.
 */
(function (root) {
  'use strict';
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });

  const b64 = bytes => {
    const u = new Uint8Array(bytes);
    let s = '';
    for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
    return btoa(s);
  };
  const unb64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

  const PACKET_KEYS = JSON.stringify(['intent', 'level', 'sequence', 'value', 'version']);
  const ENVELOPE_KEYS = JSON.stringify(['ciphertext', 'nonce']);
  const CREDENTIAL_KEYS = JSON.stringify(['badge', 'issuer', 'public_key', 'signature', 'subject', 'version']);
  const AAD = encoder.encode('AirCast-v2');
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  const canonicalCredential = c => JSON.stringify({
    version: c.version, issuer: c.issuer, subject: c.subject, badge: c.badge,
  });

  function ownKeysSorted(obj) {
    if (Object.getOwnPropertySymbols(obj).length) return null;
    return JSON.stringify(Object.getOwnPropertyNames(obj).sort());
  }

  async function createCredential() {
    const key = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']);
    const c = {
      version: 1,
      issuer: 'ephemeral-local-key',
      subject: crypto.randomUUID(),
      badge: 'acoustic-modem-v2',
    };
    const signature = await crypto.subtle.sign('Ed25519', key.privateKey, encoder.encode(canonicalCredential(c)));
    return {
      ...c,
      public_key: b64(await crypto.subtle.exportKey('raw', key.publicKey)),
      signature: b64(signature),
    };
  }

  async function verifyCredential(c) {
    try {
      if (!c || typeof c !== 'object' || Array.isArray(c) || ownKeysSorted(c) !== CREDENTIAL_KEYS) return false;
      if (c.version !== 1 || c.issuer !== 'ephemeral-local-key' || c.badge !== 'acoustic-modem-v2') return false;
      if (typeof c.subject !== 'string' || !UUID_RE.test(c.subject)) return false;
      if (typeof c.public_key !== 'string' || typeof c.signature !== 'string') return false;
      if (c.public_key.length !== 44 || c.signature.length !== 88) return false;
      const key = await crypto.subtle.importKey('raw', unb64(c.public_key), 'Ed25519', false, ['verify']);
      return await crypto.subtle.verify('Ed25519', key, unb64(c.signature), encoder.encode(canonicalCredential(c)));
    } catch (_) { return false; }
  }

  function validatePacket(packet) {
    if (!packet || typeof packet !== 'object' || Array.isArray(packet)) return false;
    if (ownKeysSorted(packet) !== PACKET_KEYS) return false;
    return packet.version === 1 &&
      Number.isInteger(packet.sequence) && packet.sequence >= 0 && packet.sequence <= 65535 &&
      ['measure', 'status', 'ack'].includes(packet.intent) &&
      ['ok', 'warning', 'idle'].includes(packet.level) &&
      Number.isInteger(packet.value) && packet.value >= -1000 && packet.value <= 1000;
  }

  const MAX_ENVELOPE_CHARS = 4096;
  const MAX_REPLAY_ENTRIES = 10000;

  async function createBoundary() {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const seen = new Set(), pending = new Set();
    return {
      async seal(packet) {
        if (!packet || typeof packet !== 'object' || Array.isArray(packet) ||
            ownKeysSorted(packet) !== PACKET_KEYS) throw new Error('Closed packet schema rejected');
        // Read each permitted field once, then validate and serialize only
        // primitive data on a fresh object without inherited serialization hooks.
        const snapshot = Object.assign(Object.create(null), {
          version: packet.version, sequence: packet.sequence,
          intent: packet.intent, level: packet.level, value: packet.value,
        });
        if (!validatePacket(snapshot)) throw new Error('Closed packet schema rejected');
        const nonce = crypto.getRandomValues(new Uint8Array(12));
        const encrypted = await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv: nonce, additionalData: AAD }, key, encoder.encode(JSON.stringify(snapshot)));
        return { nonce: b64(nonce), ciphertext: b64(encrypted) };
      },
      async open(envelope) {
        if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) ||
            ownKeysSorted(envelope) !== ENVELOPE_KEYS ||
            typeof envelope.nonce !== 'string' || typeof envelope.ciphertext !== 'string' ||
            envelope.ciphertext.length > MAX_ENVELOPE_CHARS || envelope.nonce.length > 24) {
          throw new Error('Malformed or capacity-limited packet');
        }
        let nonce;
        try { nonce = unb64(envelope.nonce); } catch (_) { throw new Error('Invalid nonce'); }
        if (nonce.length !== 12) throw new Error('Invalid nonce');
        // Canonical base64 is required, otherwise alternate encodings of the
        // same 12 bytes could be replayed through the nonce set.
        const nonceId = b64(nonce);
        if (envelope.nonce !== nonceId || seen.has(nonceId) || pending.has(nonceId) ||
            seen.size + pending.size >= MAX_REPLAY_ENTRIES) {
          throw new Error('Noncanonical, replayed or capacity-limited packet');
        }
        pending.add(nonceId);
        try {
          let clear, packet;
          try { clear = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: nonce, additionalData: AAD }, key, unb64(envelope.ciphertext)); }
          catch (_) { throw new Error('Authentication failed'); }
          try { packet = JSON.parse(decoder.decode(clear)); }
          catch (_) { throw new Error('Malformed plaintext'); }
          if (!validatePacket(packet)) throw new Error('Closed packet schema rejected');
          seen.add(nonceId);
          return packet;
        } finally { pending.delete(nonceId); }
      },
    };
  }

  const api = { createCredential, verifyCredential, createBoundary, validatePacket,
    PACKET_KEYS, ENVELOPE_KEYS, CREDENTIAL_KEYS, MAX_ENVELOPE_CHARS, MAX_REPLAY_ENTRIES };
  root.AirCastPrivacy = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window === 'undefined' ? globalThis : window);
