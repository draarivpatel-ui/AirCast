# AirCast

A browser-local 4-FSK acoustic modem and privacy-boundary laboratory. Actual PCM synthesis, Gaussian channel simulation, Goertzel detection, error correction and integrity checks run in the JavaScript DSP engine.

The software loopback benchmark uses seeded simulated channels. Physical room performance, microphone decoding reliability and communication range have not been measured.

## Start and verify

```bash
npm ci --ignore-scripts
npm run check
npm test
npm run benchmark
npm run audit:browser
python3 -m http.server 8000
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.txt
.venv/bin/python -m pytest -q
```

Open `http://localhost:8000`. Speaker and microphone features require an appropriate secure context and permission. Channel simulations need neither device access nor network.

## Protocol version 3

The frame is `AA 58 | encoded length, 2 bytes | SECDED payload | CRC-32, 4 bytes`. The marker versions the framing: legacy `AA 56`/`AA 57` frames are rejected outright, and the CRC-32 covers the corrected codeword stream so every protected bit is integrity-checked.

Each data nibble becomes a Hamming(7,4) codeword plus an overall parity bit, stored as a byte in SECDED(8,4) form. The syndrome lookup matches the columns of the parity-check matrix, and the parity bit separates double-bit damage from single-bit errors. All 128 single-bit cases and all 448 two-bit cases are tested exhaustively.

The receiver corrects codewords, then checks the CRC-32 over the encoded-length field and the corrected codeword stream. A corrected single-bit error, including a flipped parity bit, recovers a valid frame. Two-bit damage inside one codeword is reported as uncorrectable instead of being silently miscorrected. Damage of three or more bits that aliases onto a different valid codeword is caught by the CRC-32. The earliest layout checked a CRC over corrupted encoded bytes, which defeated error recovery.

Odd codeword counts, oversized payloads, truncation and trailing frame data are rejected. CRC is an error-detection check, not a cryptographic authenticator.

The preamble chirp uses integrated linear-frequency phase. The detector still assumes known frame and symbol alignment in software loopback. Real asynchronous acoustic reception requires additional synchronization work.

## Measured channel comparisons

The BER sweep transmits and decodes both coded and genuinely uncoded frames through seeded Gaussian noise. Both displayed rates are measured counts. There is no theoretical/measured blending to smooth the chart.

The uncoded packet carries the same payload but takes less airtime. Comparisons are at equal input SNR and fixed symbol duration, not equal latency or equal energy per information bit. Coding is not guaranteed to improve frame recovery at every condition.

`npm run benchmark` calls this DSP module directly. It reports seeded frame-recovery counts, coded and uncoded PCM durations, an encrypted PCM round trip, replay rejection, signature verification and software runtime. The inputs are synthetic fixtures. Confidence intervals and physical acoustic performance are not part of this benchmark.

## Deterministic channel stress laboratory

`js/channel-lab.js` composes measured impairments around the existing modem. Six named presets cover a +30 dB studio reference, +12 dB room noise, +4 dB noise with a swept 1.4 to 4.2 kHz siren tone inside the data band, a 300 to 3400 Hz voice-band filter, an 18 ms 0.35-gain echo and a +100 ppm sample-clock mismatch. Every run encodes, modulates, impairs, demodulates and verifies a real frame, then reports the bit error count, corrected and uncorrectable codewords, symbol counts and the frame SHA-256 digest.

The SNR sweep substitutes a noise grid into the selected impairment chain and plots measured packet-decode rate and raw bit error rate on an interactive SVG chart. The grid spans -24 dB to +24 dB because the audible profile loses frames below about -12 dB for the lab packet; the requested 0 to 24 dB span is a subset of what is drawn. The dashed threshold marker is the lowest sampled grid point at or above 90 percent decode, a measured grid fact rather than a fitted bound. Clock drift is asymmetric by design. A slow receiver stretches the waveform and decodes, while a fast receiver truncates the frame and fails its length check.

A noiseless attenuated channel can still decode. Filtering alone reduces carrier energy but leaves the relative order of the four Goertzel bins intact, so the ultrasonic profile survives the voice band at heavy attenuation when no noise is added. Attenuation, not decode failure, is the measured claim for that preset.

## Signed telemetry transcripts

`js/telemetry-export.js` signs each channel run into a closed transcript. The signature is a FIPS 180-4 SHA-256 digest over canonical JSON with sorted keys; it detects tampering but is not a keyed authenticator. The same signed content serializes three ways, JSON, CSV and Markdown, and a paste of any of them verifies against the same digest. CSV cells are prefixed against spreadsheet formula injection, and the parsers re-validate the closed record schema before checking the signature.

The bookmark button encodes the current profile, payload, station and channel preset into a `#aircast=` URL hash. The state is validated against closed keys and bounded lengths; corrupt or foreign hashes are ignored. The hash never leaves the address bar.

## In-page self-test runner

`js/selftest.js` renders a panel of deterministic checks that exercise the real engine paths, including byte-exact loopbacks on all three profiles, single and double-bit codeword behaviour, trailing-byte rejection, SNR monotonicity through the measured cliff, EPA 2024 breakpoint vectors including the 9.0 ug/m3 PM2.5 cutoff and the CO table, CSV injection escaping, transcript tamper detection, URL-hash round trips, CRC-32 ISO-HDLC and the FIPS 180-4 known-answer vectors. Every row reports measured evidence, not a stub.

## Local cryptographic boundary

`js/private-packets.js` provides real WebCrypto AES-GCM packets with a closed schema and replay rejection. Sealing copies and validates the five permitted primitive fields into a fresh snapshot, so inherited serialization hooks cannot add fields. The schema permits only an enumerated intent, enumerated status, bounded numeric measurement and sequence. No direct personal fields or free-form text are accepted.

Concurrent receives cannot both accept the same nonce. Noncanonical nonce encodings cannot bypass replay checks. Keys are generated locally, are nonextractable and are not persisted. This helper has no network transport.

The studio also generates an anonymous Ed25519-signed identity object. It contains an opaque random subject, public key and signature. Verification establishes control of that ephemeral key, not a real identity, school affiliation or recognized credential issuer. The original unsigned example is labelled unsigned.

Closed schemas alone cannot prevent a malicious sender from encoding sensitive information in numbers. Compromised devices, traffic analysis and covert channels are outside the direct-field privacy claim.

## Studio features

The packet inspector exposes bytes, frame duration, carrier mapping and CRC. WAV export produces PCM audio, and the audit export produces a deterministic JSON report with SHA-256 digests of the payload, frame and PCM. The loopback path displays demodulated bits, corrections and decoded demonstration cards. Keyboard shortcuts (t, s, l, w, a, b, m) can be switched off and never fire while a form field has focus.

The quiz examples include language variants. Emergency-beacon examples contain synthetic status data, not real people or locations. Microphone capture is a local spectral-monitor feature, not evidence of reliable two-device reception.

Air-quality panels use explicitly synthetic pollutant fixtures and illustrative curves. There is no live EPA feed, real-time respiratory prediction or clinical advice. Do not make health decisions from the demonstration. The composite now covers PM2.5, PM10, O3, NO2 and CO with a dominant-pollutant readout, EPA-band cautionary statements and a sensitive-group list for the elevated bands. A breakpoint calculator converts one typed concentration into its exact sub-index, band and statement.

## Signed Identity and Scope

The anonymous signed-identity feature provides local Ed25519 key generation and signature verification for acoustic packet payloads.

MIT licensed. Empirical results distinguish software simulation from physical acoustic validation.
