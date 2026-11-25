# AirCast upgrade write-up

## Inspiration

Acoustic data transfer is easier to understand when the waveform, framing and receiver decisions can be inspected together. AirCast is a browser-local test bench for that experiment. Its JavaScript engine synthesizes actual PCM, applies a seeded channel model, detects four data carriers, corrects codewords and checks frame integrity. A separate packet helper makes an inspectable local cryptographic boundary.

The software experiment uses known frame and symbol alignment. Physical room performance, microphone decoding reliability, transmission range and an asynchronous acoustic receiver have not been validated.

## What it does

The studio offers three modem profiles, a payload editor, packet-byte inspection, waveform and spectral views, WAV export, software loopback and a measured channel sweep. Example cards contain synthetic quiz, status and telemetry data. The microphone feature is a local spectral monitor.

Four synthetic air-quality fixtures provide particulate, ozone, nitrogen-dioxide and carbon-monoxide sub-indices. Each fixture contains 48 illustrative curve samples at two-hour intervals. The displayed dose is concentration times duration times ventilation rate times penetration fraction. Penetration is bounded by zero and one. A breakpoint calculator converts one typed concentration into its exact sub-index, EPA band and cautionary statement, and the dashboard names the dominant pollutant plus the sensitive groups for elevated bands. The demonstration supplies neither a live feed nor a validated health prediction.

The private-packet helper generates a local nonextractable AES-GCM key and seals a five-field primitive packet. Opening authenticates the packet, validates its closed schema and rejects replay. A second feature generates and verifies an anonymous Ed25519 identity object. That signature proves possession of the ephemeral key. It does not establish a person's identity or an affiliation.

## How we built it

| File | Responsibility |
| --- | --- |
| `js/modem-dsp.js` | UTF-8 payload conversion, SECDED(8,4) correction and double-bit detection, CRC-32, versioned framing, four-carrier PCM synthesis, Goertzel detection, seeded noise, echo, SHA-256 audit digests and channel sweeps |
| `js/private-packets.js` | Primitive packet snapshots, AES-GCM envelopes, nonce canonicalization, replay and capacity limits, ephemeral Ed25519 identities |
| `js/aqi-telemetry.js` | Synthetic fixtures, pollutant breakpoints, composite index, bounded dose calculation, charts and telemetry payloads |
| `js/spectrogram.js` | Oscilloscope, spectral views and radix-two FFT |
| `js/app.js` | DOM controls, diagnostics, loopback, audio export, microphone lifecycle and verification controls |
| `js/channel-lab.js` | Seeded channel presets, biquad voice-band filter, clock-drift resampler, swept-tone interferer, measured loopback and SNR sweep with an SVG chart |
| `js/telemetry-export.js` | Canonical JSON, SHA-256 transcript digests, JSON, CSV and Markdown emitters and parsers, injection-safe CSV cells, `#aircast=` URL-hash bookmarks and the run log |
| `js/selftest.js` | In-page deterministic self-test runner over the real engine and lab paths |
| `tests/*.test.cjs` | DSP, channel, export, privacy, air-quality, DOM and hygiene regressions |
| `tests/benchmark.cjs` | Seeded channel counts and an authenticated PCM round trip using the same source modules |
| `tests/browser-audit.cjs` | Dependency-free DevTools-protocol audit against real headless Chromium at desktop and phone viewports |

The frame marker is `AA 58`; legacy `AA 56`/`AA 57` frames are rejected outright. A coded frame carries a two-byte encoded-length field, two stored SECDED(8,4) codewords per payload byte and a four-byte CRC-32 over the length plus the corrected codeword stream, so every protected bit including parity is integrity-checked. Each stored byte holds a Hamming(7,4) codeword plus an overall parity bit, so two-bit damage is detected as uncorrectable instead of miscorrected. The receiver corrects codewords before checking integrity. CRC detects errors; it is not a cryptographic authenticator.

The preamble integrates a linear frequency ramp. Data symbols use four carriers and tapered PCM samples. The loopback decoder assumes the generated frame begins at the known preamble boundary.

Sealing reads each of the permitted packet fields once into a fresh object without a prototype, validates those primitive values and serializes that snapshot. Inherited `toJSON()` hooks cannot add fields. Concurrent opens share pending-nonce tracking, and failed authentication clears the pending entry without burning a nonce. Keys and replay state remain local to the boundary instance.

The application loads eight classic scripts without a build step. Pinned development dependencies provide the real DOM test harness. No runtime package installation is required to serve the application.

The channel lab composes its impairments in medium order. The voice band filters first, then the clock-drift resampler, then multipath echo, then the swept interferer and finally receiver-side seeded Gaussian noise. Every trial of a sweep point gets a distinct derived seed so a curve is reproducible without repeating one noise realisation. Positive drift stretches the waveform and negative drift shrinks it, which exposes the asymmetric decoder truth that a slow receiver still parses while a fast one truncates the frame.

The signed transcript covers only the kind tag, sorted metadata and the closed record list through canonical JSON, so an injected envelope field cannot launder a forged file into verifying. CSV and Markdown parsers rebuild the same typed records before the digest is checked, so a malformed cell fails parsing rather than silently verifying against different bytes.

## Challenges

- Checking integrity before correction rejected recoverable codewords. The receiver now corrects the payload before checking its CRC.
- A chirp using instantaneous frequency as a phase expression swept incorrectly. The regression now compares actual untapered PCM with independently integrated frequency samples for every profile.
- Packet serialization could invoke an inherited hook after schema validation. A fresh primitive snapshot closes that route, and a regression verifies both field closure and single reads of accessor fields.
- An authentication-failure test discarded its own failed assertion. It now explicitly opens the original envelope successfully, then separately asserts replay rejection.
- The dose helper accepted penetration values above one. Its fraction check is now independent of the larger concentration, duration and ventilation bounds.
- The repository gate contained expanded blocked phrases in tests. All blocked patterns are encoded, and the gate scans its own suites and helpers. Planted temporary repositories prove that tracked and untracked tests are scanned while ignored installed packages are excluded.
- Plain Hamming(7,4) can miscorrect two-bit errors, so corrupted payloads previously survived to the CRC stage as the wrong nibble. An overall parity bit now flags all 448 two-bit cases as uncorrectable, while every single-bit error, including a parity-bit flip, still corrects.
- Keyboard shortcuts could fire while a user was typing into a field. A master on/off switch, modifier suppression, repeat suppression and a focus guard now keep shortcuts under WCAG 2.1.4 character-key rules.
- Filtering a channel does not decode-fail a noiseless frame, so an early lab claim that the voice band would reject the ultrasonic profile was physically wrong. The lab now reports the measured attenuation, and the noiseless pass is documented as the correct Goertzel behaviour.
- Clock drift is not symmetric. A fast receiver loses tail symbols to the resample and the frame fails its length check, so the drift preset models a slow receiver at +100 ppm which still decodes.
- CSV safety cannot be judged on the escaped text alone, since normal quoting can wrap the formula prefix. The check now parses the cell like a spreadsheet and verifies the unescaped text begins with the text marker.
- Flipping the last URL-hash character is not a reliable tamper because the final base64 character carries unused bits. The regression corrupts a structural byte of the decoded JSON instead.

## Verification

Run from this directory:

```bash
npm ci --ignore-scripts
npm run check
npm test
npm run benchmark
```

`npm run check` parses all 22 project JavaScript files with `node --check`. The nine Node suites report 511 passing cases, zero failures, zero cancellations and zero skips. The hygiene gate checks git-tracked and untracked non-ignored files, including tests, documentation, workflow files, lockfiles and structured container/stream metadata. Contact-data checks use generic email, formatted phone and secret patterns.

The suites cover the SECDED correction and detection matrices (128 single-bit and 448 two-bit cases), framing boundaries, UTF-8, CRC, PCM samples, WAV headers, SHA-256 vectors, audit-report determinism, carrier frequency offsets, truncation, silence and noise rejection, channel reproducibility, measured recovery counts, channel-preset loopbacks and sweeps, filter and drift physics, transcript signing and tamper detection, CSV and Markdown round trips, formula-injection escaping, URL-hash state, packet schema closure, accessor snapshots, replay races, failed-authentication recovery, signatures, all five pollutant breakpoint tables and truncation conventions, dose bounds, real DOM controls, the new lab, export and self-test panels, keyboard-shortcut guards, no-autoplay audio hygiene and microphone cleanup. The Python entry point runs the same Node suite. CI installs with `npm ci --ignore-scripts` and runs syntax checks, the Node and Python entry points and the benchmark.

`npm run audit:browser` launches real headless Chromium over the DevTools protocol with no added dependencies, serves the project over a local-only origin and drives both a 1440x900 desktop and a 390x844 phone viewport. It reports 46 checks, all passing, covering zero console errors, zero uncaught page errors, zero external network requests, zero horizontal overflow, all six channel presets, the SNR curve, the 26 in-page self-tests, signed exports in all three serializations, tamper verification and the URL bookmark.

The benchmark uses payload `hi`, seed 42, ten input SNR points from -30 dB to 24 dB in 6 dB increments, and 50 trials per branch per point. The main grid contains 3,000 coded and uncoded channel trials across the three profiles. Low-SNR points are repeated to assert determinism. These are software channel counts at equal input SNR and symbol duration.

| Profile | Coded PCM duration | Uncoded PCM duration | Coded recovery at -12 dB | Uncoded recovery at -12 dB |
| --- | --- | --- | --- | --- |
| Audible | 699.819 ms | 603.855 ms | 48/50 | 46/50 |
| Near-ultrasonic | 740.000 ms | 628.000 ms | 50/50 | 49/50 |
| Stress | 699.819 ms | 603.855 ms | 48/50 | 46/50 |

Every branch recovers 50/50 at 24 dB. Every coded branch recovers 0/50 at -30 dB. The script also synthesizes, demodulates and authenticates an encrypted packet, rejects its replay and verifies a fresh identity signature. It prints measured software runtime for each run; runtime varies by machine and load.

Coded and uncoded frames have different lengths and airtime. These counts do not establish equal-energy performance or guarantee a coding benefit at every condition. A malicious sender can still encode private information in permitted numeric fields, and compromised endpoints and traffic analysis remain outside the direct-field schema claim.

## What's next

Implement and test asynchronous synchronization, then collect device traces and measure acoustic packet recovery under documented room, speaker, microphone and distance conditions. Compare coding choices at equal energy and latency as well as equal symbol duration. Extend the packet boundary with an explicit threat model and key-lifecycle design before adding transport. Keep all performance and health statements tied to reproducible measurements.
