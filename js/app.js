/**
 * AirCast / app.js
 * UI controller for framing, synthesis, transmission, loopback, WAV export,
 * the receiver card, the measured sweep and the verification badges.
 * All state is local to this module; nothing is persisted or sent anywhere.
 */
(function () {
  'use strict';
  const DSP = window.AirCastDSP;
  const Viz = window.AirCastViz;
  const AQI = window.AirCastAQI;

  const $ = s => document.querySelector(s);
  const $$ = s => Array.from(document.querySelectorAll(s));
  const setText = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = String(txt); };
  const setHtml = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };

  let profileId = 'audible';
  let currentLang = 'en';
  let currentFrame = null;
  let currentPCM = null;
  let currentPayloadBytes = null;
  let currentSampleRate = 44100;
  let lastDemodResult = null;
  let lastEstimateSnr = null;
  let lastInjectedSnr = null;
  let txAudioCtx = null, micAudioCtx = null;
  let txSource = null, micStream = null, analyser = null;
  let listenRaf = 0, isListening = false, listenFrame = 0;
  let micPending = false, micGeneration = 0, txGeneration = 0, txRaf = 0, txReadyTimer = 0;
  let toastTimer = 0, cardGeneration = 0;
  let scope, waterfall, berChart;
  let initialized = false;
  let payloadTimer = 0;

  // Presets are compact on purpose. Each payload byte becomes two 7-bit
  // codewords, and each 2 bits of the expanded frame consumes one symbol, so
  // a long JSON document would produce an impractically long waveform.
  const PRESETS = Object.freeze({
    quiz: '{"type":"quiz","q":{"en":"5 kg at 3 m/s^2: force?","es":"5 kg a 3 m/s^2: fuerza?","hi":"5 kg, 3 m/s^2: बल?"},"f":"F=ma=15 N","o":["10 N","15 N","25 N"],"a":1,"h":{"en":"m*a","es":"m*a","hi":"m*a"}}',
    beacon: '{"type":"beacon","id":"SYN-0427","triage":"synthetic","loc":"none","ttl":4,"msg":{"en":"demo only","es":"solo demo","hi":"केवल प्रदर्शन"}}',
    token: '{"type":"credential","issuer":"local example","badge":"level 1 example","proof":"unsigned, not an issued credential"}',
  });

  function escHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/`/g, '&#96;');
  }

  function toast(msg) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3000);
  }

  function setStatus(id, text, state) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    el.className = 'status-item' + (state ? ' status-' + state : '');
  }

  function copyPrintText(sourceId, targetId, fallback) {
    const source = document.getElementById(sourceId);
    const text = source && source.textContent.trim() ? source.textContent.trim() : (fallback || 'n/a');
    setText(targetId, text);
  }

  function syncPrintReport() {
    copyPrintText('profileHint', 'printProfile', 'Audible Classroom Chime');
    copyPrintText('payloadBytesHint', 'printFrame');
    copyPrintText('kvDuration', 'printTiming');
    const crc = document.getElementById('kvCrcCheck');
    const corrections = document.getElementById('kvCorrections');
    setText('printReceiver', (crc && crc.textContent.trim() ? crc.textContent.trim() : 'not decoded') +
      ' | corrections ' + (corrections && corrections.textContent.trim() ? corrections.textContent.trim() : 'n/a'));
    copyPrintText('statusSelfTest', 'printSelfTests', 'Self-test: not run');
    copyPrintText('statusPrivacy', 'printPrivacy', 'Privacy check: not run');
    copyPrintText('exportBadge', 'printSignature', 'No export yet');
    const labOk = document.getElementById('labOk');
    const labReason = document.getElementById('labReason');
    setText('printChannel', (labOk && labOk.textContent.trim() ? labOk.textContent.trim() : 'not run') +
      (labReason && labReason.textContent.trim() && labReason.textContent.trim() !== 'n/a'
        ? ' | ' + labReason.textContent.trim() : ''));
    copyPrintText('labThreshold', 'printThreshold', 'run the sweep');
    const station = document.getElementById('aqiStationSelect');
    const composite = document.getElementById('aqiCompositeVal');
    const driver = document.getElementById('aqiDriverVal');
    const stationName = station && station.selectedOptions && station.selectedOptions[0]
      ? station.selectedOptions[0].textContent.trim() : 'synthetic fixture';
    setText('printAqi', stationName + ' | ' + (composite && composite.textContent.trim() ? composite.textContent.trim() : 'n/a') +
      ' | driver ' + (driver && driver.textContent.trim() ? driver.textContent.trim() : 'n/a'));
  }

  // ---------------------------------------------------------------- init
  function init() {
    if (initialized) return true;
    initialized = true;
    scope = new Viz.Oscilloscope($('#scopeCanvas'));
    waterfall = new Viz.Waterfall($('#waterfallCanvas'));
    berChart = new Viz.BERChart($('#berCanvas'));
    bindEvents();
    setStatus('statusEngine', 'Engine: loaded', 'ok');
    setStatus('statusScope', 'Scope: software loopback', '');
    applyPayload(PRESETS.quiz, 'quiz');
    setProfile('audible');
    syncPrintReport();
    window.addEventListener('beforeprint', syncPrintReport);
    setTimeout(syncPrintReport, 0);
    onResize();
    window.addEventListener('resize', onResize);
    const suspendMedia = () => { stopTransmit(); stopListening(); clearTimeout(payloadTimer); };
    window.addEventListener('pagehide', suspendMedia);
    document.addEventListener('visibilitychange', () => { if (document.hidden) suspendMedia(); });
    return true;
  }

  function onResize() {
    if (scope) scope.draw();
    if (waterfall) waterfall.drawStatic();
    if (berChart) berChart.draw();
    if (AQI && AQI.getStation()) AQI.renderForecastChart(AQI.getStation());
  }

  // ---------------------------------------------------------------- profile
  function getProfile() { return DSP.PROFILES[profileId]; }

  function setProfile(id) {
    if (!DSP.PROFILES[id]) throw new RangeError('Unknown profile: ' + id);
    profileId = id;
    $$('#profileSwitcher .pill').forEach(b => {
      const active = b.dataset.profile === id;
      b.classList.toggle('active', active); b.setAttribute('aria-pressed', String(active));
    });
    const p = DSP.PROFILES[id];
    setText('profileHint', p.label + ' | ' + Math.round(p.freqs[0]) + ' to ' +
      Math.round(p.freqs[5]) + ' Hz | ' + p.sampleRate + ' Hz');
    const cc = $('#channelControls');
    if (cc) cc.hidden = (id !== 'stress');
    if (id !== 'stress') $('#channelEnabled').checked = false;
    setText('berStatus', $('#channelEnabled').checked
      ? 'Channel impairment enabled for loopback.'
      : 'Clean channel: loopback uses synthesis only.');
    $$('#channelControls input[type="range"]').forEach(input => { input.disabled = !$('#channelEnabled').checked; });
    waterfall.setProfile(p);
    rebuildPacket();
  }

  // ---------------------------------------------------------------- payload
  function applyPayload(text, presetKey) {
    const input = $('#payloadInput');
    if (input) input.value = text;
    $$('.preset-bar .chip[data-preset]').forEach(c => {
      const on = c.dataset.preset === presetKey;
      c.classList.toggle('active', on);
      c.setAttribute('aria-pressed', String(on));
    });
    clearTimeout(payloadTimer);
    payloadTimer = 0;
    rebuildPacket();
  }

  function setFrameInvalid(reason) {
    currentFrame = null; currentPCM = null; currentPayloadBytes = null;
    setText('payloadBytesHint', reason);
    setText('frameBadge', 'Invalid');
    const badge = $('#frameBadge');
    if (badge) badge.className = 'badge badge-err';
    $$('#btnTransmit, #btnWav, #btnLoopback, #btnAudit').forEach(b => { b.disabled = true; });
    setHtml('frameDiagnostics', '<div class="diag-item diag-bad"><span class="diag-k">Frame</span><span class="diag-v">' + escHtml(reason) + '</span></div>');
    ['segLen', 'segPayload', 'segCrc', 'kvFrameSize', 'kvEncSize', 'kvPreamble', 'kvDataTime',
      'kvDuration', 'kvBitrate', 'kvNetRate', 'kvCarriers', 'kvBaud', 'kvSampleRate',
      'hexDump', 'bitStream', 'symbolTable'].forEach(id => setText(id, 'n/a'));
    if (scope) scope.setData(null, 44100);
    if (waterfall) waterfall.clear();
  }

  function rebuildPacket() {
    try { rebuildPacketUnchecked(); }
    catch (err) { setFrameInvalid(err && err.message ? err.message : 'Frame rejected'); }
  }

  // Typing debounces the rebuild for 200 ms; any action that consumes frame
  // state flushes a pending rebuild first so transmit, export, loopback and
  // state reads never act on a payload the composer no longer shows.
  function flushPendingPayload() {
    if (!payloadTimer) return;
    clearTimeout(payloadTimer);
    payloadTimer = 0;
    rebuildPacket();
  }

  function hexBytes(hi, lo) {
    return (hi & 0xFF).toString(16).padStart(2, '0') + ' ' + (lo & 0xFF).toString(16).padStart(2, '0');
  }

  function rebuildPacketUnchecked() {
    const text = $('#payloadInput') ? $('#payloadInput').value : '';
    const bytes = DSP.strToBytes(text);
    const { frame, encoded, crc } = DSP.buildFrame(bytes);
    const profile = getProfile();
    const synth = DSP.synthesizePCM(frame, profile);
    currentFrame = frame;
    currentPCM = synth.pcm;
    currentPayloadBytes = bytes;
    currentSampleRate = synth.sampleRate;

    $$('#btnTransmit, #btnWav, #btnLoopback, #btnAudit').forEach(b => { b.disabled = false; });
    setText('payloadBytesHint', bytes.length + ' payload bytes | ' + frame.length + ' B frame | ' + synth.numSymbols + ' symbols');
    setText('segLen', hexBytes(encoded.length >> 8, encoded.length));
    setText('segPayload', bytes.length + ' B payload');
    setText('segCrc', hexBytes(crc >>> 24, crc >>> 16) + ' ' + hexBytes(crc >>> 8, crc));
    setText('frameBadge', frame.length + ' B frame');
    const badge = $('#frameBadge');
    if (badge) badge.className = 'badge badge-ok';

    const preambleMs = (synth.preambleSamples / synth.sampleRate) * 1000;
    const dataMs = (synth.numSymbols * synth.symSamples / synth.sampleRate) * 1000;
    const durMs = preambleMs + dataMs;
    const actualMs = (synth.pcm.length / synth.sampleRate) * 1000;
    setText('kvFrameSize', frame.length + ' bytes');
    setText('kvEncSize', encoded.length + ' codewords (2 per payload byte)');
    setText('kvPreamble', preambleMs.toFixed(1) + ' ms chirp (' + synth.preambleSamples + ' samples)');
    setText('kvDataTime', dataMs.toFixed(1) + ' ms (' + synth.numSymbols + ' symbols)');
    setText('kvDuration', durMs.toFixed(1) + ' ms');
    setText('kvBitrate', DSP.estimateBitrate(frame.length, profile) + ' bit/s gross frame');
    setText('kvNetRate', DSP.estimatePayloadRate(bytes.length, profile) + ' bit/s net payload');
    setText('kvCarriers', DSP.getDataFreqs(profile).map(f => Math.round(f)).join(', ') + ' Hz');
    setText('kvBaud', profile.baudMs + ' ms per symbol (4-FSK, 2 bits)');
    setText('kvSampleRate', synth.sampleRate + ' Hz (Nyquist ' + Math.round(synth.sampleRate / 2) + ' Hz)');

    // Hex dump is explicitly capped so a large payload cannot flood the DOM.
    const hexCap = 2048;
    const dump = bytesToHexCapped(frame, hexCap);
    setText('hexDump', dump.text);
    setHtml('hexDumpCount', dump.shown + ' of ' + frame.length + ' bytes');
    const bitStr = DSP.bitStreamStr(frame);
    setText('bitStream', bitStr.length > 1200 ? bitStr.slice(0, 1200) + ' ...' : bitStr);

    const bits = DSP.frameToBits(frame);
    const symbols = DSP.bitsToSymbols(bits);
    const freqs = DSP.getDataFreqs(profile);
    let symStr = '';
    for (let i = 0; i < Math.min(symbols.length, 80); i++) {
      const s = symbols[i];
      symStr += 'S' + String(i).padStart(3, '0') + ': ' + s.toString(2).padStart(2, '0') +
        ' -> ' + Math.round(freqs[s]) + ' Hz\n';
    }
    if (symbols.length > 80) symStr += '... +' + (symbols.length - 80) + ' symbols';
    symStr += '\nTotal: ' + symbols.length + ' symbols | ' + bits.length + ' bits';
    setText('symbolTable', symStr);

    renderFrameDiagnostics(bytes, frame, encoded, crc, synth, profile, durMs, actualMs);
    scope.setData(currentPCM, currentSampleRate);
    waterfall.buildFromPCM(currentPCM, currentSampleRate, profile);
  }

  function bytesToHexCapped(frame, cap) {
    const n = Math.min(frame.length, cap);
    const parts = new Array(n);
    for (let i = 0; i < n; i++) parts[i] = frame[i].toString(16).padStart(2, '0');
    return { text: parts.join(' ') + (n < frame.length ? ' ... (+' + (frame.length - n) + ' bytes omitted)' : ''), shown: n };
  }

  function renderFrameDiagnostics(bytes, frame, encoded, crc, synth, profile, durMs, actualMs) {
    const parsed = DSP.parseFrame(frame);
    const nyquist = profile.sampleRate / 2;
    const inner = DSP.getDataFreqs(profile);
    const rows = [
      { k: 'CRC-32 verify', v: parsed.ok ? 'pass 0x' + crc.toString(16).padStart(8, '0') : 'fail', bad: !parsed.ok },
      { k: 'Payload round trip', v: DSP.bytesToStr(parsed.payload || new Uint8Array()) === DSP.bytesToStr(bytes) ? 'exact' : 'mismatch', bad: !parsed.ok },
      { k: 'SECDED parity', v: encoded.every(c => DSP.parity8(c) === 0) ? 'all even' : 'invalid', bad: !encoded.every(c => DSP.parity8(c) === 0) },
      { k: 'Frame SHA-256', v: DSP.sha256Hex(frame).slice(0, 19) + '...', bad: false },
      { k: 'ECC expansion', v: (encoded.length / Math.max(1, bytes.length)).toFixed(2) + 'x airtime bytes', bad: false },
      { k: 'Nyquist headroom', v: Math.round(nyquist - Math.max(...inner)) + ' Hz below limit', bad: Math.max(...inner) >= nyquist },
      { k: 'Min carrier spacing', v: Math.round(Math.min(...inner.slice(1).map((f, i) => f - inner[i]))) + ' Hz', bad: false },
      { k: 'Goertzel bin width', v: (profile.sampleRate / synth.symSamples).toFixed(1) + ' Hz', bad: false },
      { k: 'Duration check', v: Math.abs(durMs - actualMs) < 1e-6 ? 'exact' : 'mismatch', bad: Math.abs(durMs - actualMs) >= 1e-6 },
      { k: 'PCM peak', v: peakOf(synth.pcm).toFixed(3) + ' (no clipping)', bad: peakOf(synth.pcm) > 1 },
    ];
    setHtml('frameDiagnostics', rows.map(r =>
      '<div class="diag-item' + (r.bad ? ' diag-bad' : '') + '"><span class="diag-k">' +
      escHtml(r.k) + '</span><span class="diag-v">' + escHtml(r.v) + '</span></div>').join(''));
  }

  function peakOf(pcm) {
    let m = 0;
    for (let i = 0; i < pcm.length; i++) if (Number.isFinite(pcm[i]) && Math.abs(pcm[i]) > m) m = Math.abs(pcm[i]);
    return m;
  }

  // ---------------------------------------------------------------- transmit
  async function transmit() {
    flushPendingPayload();
    if (!currentPCM) { toast('No valid frame to transmit'); return false; }
    stopTransmit();
    const generation = txGeneration;
    const ACtx = window.AudioContext || window.webkitAudioContext;
    if (!ACtx) { toast('Web Audio is unavailable in this browser'); return false; }
    const pcm = currentPCM, sampleRate = currentSampleRate, frameLength = currentFrame.length;
    let context;
    try {
      context = new ACtx({ sampleRate });
      txAudioCtx = context;
      if (context.state === 'suspended') await context.resume();
      if (generation !== txGeneration) { await context.close(); return false; }
      const buffer = context.createBuffer(1, pcm.length, sampleRate);
      buffer.getChannelData(0).set(pcm);
      const source = context.createBufferSource();
      txSource = source;
      source.buffer = buffer;
      source.connect(context.destination);
      const startTime = context.currentTime;
      const duration = pcm.length / sampleRate;
      setText('txBadge', 'Transmitting');
      $('#txBadge').className = 'badge badge-warn';
      $('#btnTransmit').disabled = true;
      $('#btnStopTx').disabled = false;
      function tick() {
        if (generation !== txGeneration || txSource !== source) return;
        const elapsed = context.currentTime - startTime;
        scope.setPlayhead(Math.floor(elapsed * sampleRate));
        if (elapsed < duration + 0.15) txRaf = requestAnimationFrame(tick);
      }
      txRaf = requestAnimationFrame(tick);
      source.onended = () => {
        if (generation !== txGeneration) return;
        cancelAnimationFrame(txRaf); txRaf = 0;
        txSource = null; txAudioCtx = null;
        Promise.resolve(context.close()).catch(() => {});
        scope.setPlayhead(-1);
        setText('txBadge', 'Done'); $('#txBadge').className = 'badge badge-ok';
        $('#btnTransmit').disabled = !currentPCM; $('#btnStopTx').disabled = true;
        txReadyTimer = setTimeout(() => {
          setText('txBadge', 'Ready'); $('#txBadge').className = 'badge badge-idle';
        }, 1600);
      };
      source.start();
      toast('Transmitting ' + frameLength + ' B frame (' + Math.round(duration * 1000) + ' ms)');
      return true;
    } catch (e) {
      if (generation === txGeneration) { stopTransmit(); toast('AudioContext error: ' + e.message); }
      else if (context) Promise.resolve(context.close()).catch(() => {});
      return false;
    }
  }

  function stopTransmit() {
    txGeneration++;
    cancelAnimationFrame(txRaf); txRaf = 0;
    clearTimeout(txReadyTimer); txReadyTimer = 0;
    try { if (txSource) { txSource.onended = null; txSource.stop(); } } catch (_) {}
    txSource = null;
    if (txAudioCtx) { try { Promise.resolve(txAudioCtx.close()).catch(() => {}); } catch (_) {} txAudioCtx = null; }
    if (scope) scope.setPlayhead(-1);
    const btn = $('#btnTransmit'), stop = $('#btnStopTx');
    if (btn) btn.disabled = !currentPCM;
    if (stop) stop.disabled = true;
    setText('txBadge', 'Ready');
    const badge = $('#txBadge'); if (badge) badge.className = 'badge badge-idle';
  }

  function exportWAV() {
    flushPendingPayload();
    if (!currentPCM) { toast('No valid frame to export'); return; }
    let blob;
    try { blob = DSP.encodeWAV(currentPCM, currentSampleRate); }
    catch (e) { toast('WAV export rejected: ' + e.message); return; }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'aircast-packet-' + Date.now() + '.wav';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('WAV downloaded (' + Math.round(blob.size / 1024) + ' KB, 16-bit PCM)');
  }

  // The audit file is a deterministic JSON record: SHA-256 digests of the
  // payload, frame and PCM plus the parameters needed to reproduce them.
  // No clock or environment fields are included, so two exports of the same
  // frame are byte-identical.
  function exportAudit() {
    flushPendingPayload();
    if (!currentFrame || !currentPCM || !currentPayloadBytes) {
      toast('No valid frame to audit'); return null;
    }
    let report;
    try { report = DSP.buildAuditReport(currentPayloadBytes, currentFrame, currentPCM, getProfile()); }
    catch (e) { toast('Audit export rejected: ' + e.message); return null; }
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'aircast-audit-' + Date.now() + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('Audit JSON downloaded (frame sha ' + report.frameSha256.slice(0, 16) + '...)');
    return report;
  }

  // ---------------------------------------------------------------- microphone
  async function toggleListen() {
    if (isListening) { stopListening(); return false; }
    if (micPending) return false;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('Microphone capture needs a secure context and device permission'); return false;
    }
    micPending = true;
    const generation = ++micGeneration;
    $('#btnListen').disabled = true;
    let stream, context;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: {
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      } });
      if (generation !== micGeneration || document.hidden) {
        stream.getTracks().forEach(t => t.stop()); return false;
      }
      const ACtx = window.AudioContext || window.webkitAudioContext;
      if (!ACtx) throw new Error('Web Audio is unavailable');
      context = new ACtx();
      if (context.state === 'suspended') await context.resume();
      if (generation !== micGeneration || document.hidden) {
        stream.getTracks().forEach(t => t.stop()); await context.close(); return false;
      }
      const source = context.createMediaStreamSource(stream);
      const meter = context.createAnalyser();
      meter.fftSize = 2048; meter.smoothingTimeConstant = 0.15;
      source.connect(meter);
      micStream = stream; micAudioCtx = context; analyser = meter;
      isListening = true; listenFrame = 0;
      setText('btnListen', 'Stop spectral monitor');
      $('#btnListen').classList.add('active');
      setText('rxBadge', 'Spectral monitor only'); $('#rxBadge').className = 'badge badge-warn';
      waterfall.setProfile(getProfile()); waterfall.clear();
      const frequency = new Uint8Array(meter.frequencyBinCount), time = new Uint8Array(meter.fftSize);
      function loop() {
        if (!isListening || generation !== micGeneration) return;
        meter.getByteFrequencyData(frequency); meter.getByteTimeDomainData(time);
        waterfall.pushAnalyserData(frequency, context.sampleRate);
        if (listenFrame++ % 6 === 0) {
          const pcm = new Float32Array(time.length);
          for (let i = 0; i < time.length; i++) pcm[i] = (time[i] - 128) / 128;
          scope.setData(pcm, context.sampleRate);
        }
        listenRaf = requestAnimationFrame(loop);
      }
      listenRaf = requestAnimationFrame(loop);
      toast('Spectral monitor active. This is not packet decoding.');
      return true;
    } catch (e) {
      if (stream) stream.getTracks().forEach(t => t.stop());
      if (context) { try { await context.close(); } catch (_) {} }
      if (generation === micGeneration) { stopListening(); toast('Microphone monitor unavailable: ' + e.message); }
      return false;
    } finally {
      if (generation === micGeneration) { micPending = false; $('#btnListen').disabled = false; }
    }
  }

  function stopListening() {
    micGeneration++; micPending = false; isListening = false;
    cancelAnimationFrame(listenRaf); listenRaf = 0;
    if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
    if (micAudioCtx) { try { Promise.resolve(micAudioCtx.close()).catch(() => {}); } catch (_) {} micAudioCtx = null; }
    analyser = null;
    setText('btnListen', 'Listen via microphone');
    const button = $('#btnListen'); if (button) { button.classList.remove('active'); button.disabled = false; }
    setText('rxBadge', lastDemodResult ? 'Last result retained' : 'Awaiting signal');
    $('#rxBadge').className = lastDemodResult && lastDemodResult.parsed.ok ? 'badge badge-ok' : 'badge badge-idle';
  }

  // ---------------------------------------------------------------- loopback
  function channelOptions() {
    const enabled = $('#channelEnabled') ? $('#channelEnabled').checked : false;
    if (!enabled) return null;
    const snrDb = readFinite('snrSlider', 12, -100, 100);
    const echoMs = readFinite('echoDelay', 0, 0, 1000);
    const echoAtten = readFinite('echoAtten', 0, 0, 1);
    return {
      snrDb,
      multipathDelayMs: echoMs > 0 ? echoMs : 0,
      multipathAtten: echoAtten > 0 ? echoAtten : 0,
      seed: 42,
    };
  }

  function readFinite(id, fallback, min, max) {
    const el = document.getElementById(id);
    const v = el ? parseFloat(el.value) : NaN;
    return Number.isFinite(v) && v >= min && v <= max ? v : fallback;
  }

  function runLoopback() {
    flushPendingPayload();
    if (!currentPCM) { toast('No valid frame for loopback'); return; }
    const profile = getProfile();
    const opts = channelOptions();
    const noisy = opts ? DSP.simulateChannel(currentPCM, currentSampleRate, opts) : currentPCM;
    scope.setData(noisy, currentSampleRate);
    waterfall.buildFromPCM(noisy, currentSampleRate, profile);
    const result = DSP.demodulate(noisy, profile);
    const contrast = DSP.estimateSNR(result.energies);
    lastDemodResult = result;
    lastEstimateSnr = contrast;
    lastInjectedSnr = opts ? opts.snrDb : null;
    renderReceiver(result, contrast, lastInjectedSnr);
    const channelLabel = opts ? 'input SNR ' + opts.snrDb + ' dB' : 'clean channel';
    toast('Loopback (' + channelLabel + '): CRC ' + (result.parsed.ok ? 'pass' : 'fail') +
      ', ' + result.parsed.corrections.length + ' corrections');
    return result;
  }

  // Each Hamming codeword occupies one frame byte starting at offset 4, so a
  // correction at codeword index k highlights the eight received bits of
  // frame byte 4+k. This replaces the old always-false highlight stub.
  function correctedBitSet(parsed) {
    const set = new Set();
    if (!parsed || !parsed.corrections) return set;
    for (const c of parsed.corrections) {
      const codewordIndex = c.byteIdx * 2 + c.nibble;
      const frameByte = 4 + codewordIndex;
      for (let b = 0; b < 8; b++) set.add(frameByte * 8 + b);
    }
    return set;
  }

  function renderReceiver(result, contrast, injectedSnr) {
    const p = result.parsed;
    const markerOk = result.frame.length >= 2 && result.frame[0] === DSP.FRAME_MARKER[0] &&
      result.frame[1] === DSP.FRAME_MARKER[1];
    const markerHex = DSP.FRAME_MARKER.map(b => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
    setHtml('kvLock', markerOk
      ? '<span style="color:var(--emerald)">marker ' + markerHex + ' found</span> | ' + result.numSymbols + ' symbols'
      : '<span style="color:var(--red)">marker absent</span> | ' + result.numSymbols + ' symbols');
    setText('kvSnrEst', (Number.isFinite(contrast) ? contrast.toFixed(1) : 'n/a') + ' dB in-band contrast' +
      (injectedSnr != null ? ' (input ' + injectedSnr + ' dB)' : ''));
    if (p.ok) {
      setHtml('kvCrcCheck', '<span style="color:var(--emerald)">pass</span> <span style="color:var(--text-dim)">0x' +
        p.calcCrc.toString(16).padStart(8, '0').toUpperCase() + '</span>');
    } else {
      setHtml('kvCrcCheck', '<span style="color:var(--red)">fail</span> <span style="color:var(--text-dim)">rx 0x' +
        (p.rxCrc || 0).toString(16).padStart(8, '0').toUpperCase() + ' / calc 0x' +
        (p.calcCrc || 0).toString(16).padStart(8, '0').toUpperCase() + '</span>');
    }
    const n = p.corrections ? p.corrections.length : 0;
    const bad = p.detected ? p.detected.length : 0;
    setHtml('kvCorrections', n > 0
      ? '<span style="color:var(--emerald)">' + n + ' single-bit error(s) corrected</span>' +
        (bad > 0 ? ' <span style="color:var(--red)">+ ' + bad + ' uncorrectable</span>' : '')
      : (bad > 0 ? '<span style="color:var(--red)">' + bad + ' uncorrectable codeword(s)</span>'
        : (p.ok ? '<span style="color:var(--text-dim)">0, clean frame</span>' : '<span style="color:var(--amber)">0 (uncorrectable)</span>')));
    setText('kvSymbolCount', result.numSymbols + ' decisions | ' + result.bits.length + ' raw bits | ' + result.frame.length + ' frame bytes');
    setText('receiverNote', p.reason === 'OK' ? 'Frame decoded with known symbol alignment. CRC is an integrity check, not authentication.'
      : 'Decode failed: ' + p.reason + '. The detector assumes known symbol alignment, not live timing acquisition.');

    setText('rxBadge', p.ok ? 'Decoded' : 'CRC fail');
    $('#rxBadge').className = p.ok ? 'badge badge-ok' : 'badge badge-err';

    const bits = result.bits || [];
    const corrected = correctedBitSet(p);
    const shown = Math.min(bits.length, 400);
    let bitHtml = '';
    for (let i = 0; i < shown; i++) {
      bitHtml += '<span class="bit ' + (bits[i] ? 'bit-1' : 'bit-0') +
        (corrected.has(i) ? ' bit-corrected' : '') + '" title="bit ' + i + '">' + bits[i] + '</span>';
    }
    if (bits.length > shown) bitHtml += '<span style="font:10px var(--mono);color:var(--text-dim);margin-left:6px;">+' +
      (bits.length - shown) + ' bits</span>';
    setHtml('rxBitViz', '<div class="bit-row">' + bitHtml + '</div>');
    setText('rxBits', bits.slice(0, 600).join('') + (bits.length > 600 ? ' ...' : '') || 'n/a');

    const logRows = [];
    if (p.corrections && p.corrections.length) {
      for (const c of p.corrections) {
        logRows.push('<span style="color:var(--emerald)">payload byte ' + c.byteIdx + ', nibble ' + c.nibble +
          (c.errorPos === 7 ? ', parity bit flipped' : ', codeword bit ' + c.errorPos + ' flipped') + '</span>');
      }
    }
    if (p.detected && p.detected.length) {
      for (const dd of p.detected.slice(0, 12)) {
        logRows.push('<span style="color:var(--red)">payload byte ' + dd.byteIdx + ', nibble ' + dd.nibble +
          ', uncorrectable damage (syndrome ' + dd.syndrome + ')</span>');
      }
      if (p.detected.length > 12) {
        logRows.push('<span style="color:var(--red)">+ ' + (p.detected.length - 12) + ' more uncorrectable codewords</span>');
      }
    }
    if (logRows.length) {
      setHtml('correctionLog', logRows.join('<br>'));
    } else if (!p.ok) {
      setHtml('correctionLog', '<span style="color:var(--red)">No valid single-bit correction. Reason: ' +
        escHtml(p.reason) + '</span>');
    } else {
      setText('correctionLog', 'No errors. Clean channel.');
    }
    renderClassroomCard(result.payloadStr, p.ok);
  }

  // ---------------------------------------------------------------- card
  async function renderClassroomCard(payloadStr, crcOk) {
    const generation = ++cardGeneration;
    if (!payloadStr || !crcOk) {
      setText('cardTitle', 'Classroom receiver');
      setText('cardBadge', crcOk === false ? 'CRC failed' : 'No packet');
      $('#cardBadge').className = crcOk === false ? 'badge badge-err' : 'badge badge-idle';
      setHtml('cardBody', '<p>No verified payload to display.</p>');
      setHtml('cardQuiz', '');
      return;
    }
    let obj = null;
    try { obj = JSON.parse(payloadStr); } catch (_) { obj = null; }
    if (obj === null) {
      setText('cardTitle', 'Decoded text');
      setText('cardBadge', 'CRC integrity passed');
      $('#cardBadge').className = 'badge badge-ok';
      setHtml('cardBody', '<p style="white-space:pre-wrap;word-break:break-word;">' + escHtml(payloadStr) + '</p>');
      setHtml('cardQuiz', '');
      return;
    }
    if (typeof obj !== 'object' || Array.isArray(obj)) {
      setText('cardTitle', 'Decoded JSON value');
      setText('cardBadge', 'CRC integrity passed');
      $('#cardBadge').className = 'badge badge-ok';
      setText('cardBody', JSON.stringify(obj));
      setHtml('cardQuiz', '');
      return;
    }
    if (obj.type === 'quiz') renderQuizCard(obj);
    else if (obj.type === 'signed_identity') {
      setText('cardTitle', 'Anonymous local key');
      setText('cardBadge', 'Checking signature');
      $('#cardBadge').className = 'badge badge-warn';
      setText('cardBody', JSON.stringify(obj.credential, null, 2));
      setHtml('cardQuiz', '');
      let valid = false;
      try { valid = await window.AirCastPrivacy.verifyCredential(obj.credential); } catch (_) { valid = false; }
      if (generation !== cardGeneration) return;
      setText('cardBadge', valid ? 'Ephemeral key signature valid' : 'Signature invalid');
      $('#cardBadge').className = valid ? 'badge badge-ok' : 'badge badge-err';
    } else if (obj.type === 'beacon') {
      setText('cardTitle', 'Synthetic mesh beacon');
      setText('cardBadge', 'Fixture, not a real alert');
      $('#cardBadge').className = 'badge badge-warn';
      const msg = obj.message || obj.msg ? getLocalized(obj.message || obj.msg) : '';
      setHtml('cardBody',
        '<dl class="kv-grid">' +
        row('Beacon id', obj.id) + row('Station', obj.station_id || 'DEMO') +
        row('Triage', obj.triage) + row('Location', obj.location || obj.loc || 'not included') +
        row('TTL', obj.ttl_hops !== undefined ? obj.ttl_hops : obj.ttl) +
        row('Timestamp', obj.ts || 'synthetic') + '</dl>' +
        (msg ? '<p style="margin-top:8px;">' + escHtml(msg) + '</p>' : ''));
      setHtml('cardQuiz', '');
    } else if (obj.type === 'credential') {
      setText('cardTitle', 'Unsigned example object');
      setText('cardBadge', 'Not an issued credential');
      $('#cardBadge').className = 'badge badge-warn';
      setHtml('cardBody', '<dl class="kv-grid">' +
        row('Issuer', obj.issuer) + row('Recipient', obj.recipient) +
        row('Issued', obj.issued) + row('Protection', obj.ecc) +
        row('Proof', obj.proof) + '</dl>');
      setHtml('cardQuiz', '');
    } else if (obj.type === 'AIRCAST_AQI_TELEMETRY') {
      setText('cardTitle', 'Synthetic telemetry packet');
      setText('cardBadge', 'Fixture, not a live feed');
      $('#cardBadge').className = 'badge badge-warn';
      setHtml('cardBody', '<dl class="kv-grid">' +
        row('Fixture', obj.station) + row('Composite AQI', obj.composite_aqi) +
        row('Dominant sub-index', obj.dominant_pollutant) +
        row('Curve peak', obj.curve_peak_aqi) + row('Curve hours', obj.curve_hours) +
        row('Clinical use', String(obj.clinical_use)) + row('EPA feed', String(obj.epa_feed)) + '</dl>');
      setHtml('cardQuiz', '');
    } else {
      setText('cardTitle', 'Decoded JSON');
      setText('cardBadge', 'CRC integrity passed');
      $('#cardBadge').className = 'badge badge-ok';
      setHtml('cardBody', '<pre style="font:11px var(--mono);white-space:pre-wrap;word-break:break-word;margin:0;">' +
        escHtml(JSON.stringify(obj, null, 2)) + '</pre>');
      setHtml('cardQuiz', '');
    }
  }

  function row(k, v) {
    return '<dt>' + escHtml(k) + '</dt><dd>' + escHtml(v == null ? 'n/a' : v) + '</dd>';
  }

  function renderQuizCard(obj) {
    const title = obj.title || { en: 'Decoded physics quiz' };
    setText('cardTitle', getLocalized(title));
    setText('cardBadge', 'Quiz packet');
    $('#cardBadge').className = 'badge badge-ok';
    const q = getLocalized(obj.question || obj.q);
    const hint = obj.hint || obj.h ? getLocalized(obj.hint || obj.h) : '';
    const formula = obj.formula || obj.f;
    setHtml('cardBody',
      '<p style="font-weight:600;color:var(--text);">' + escHtml(q) + '</p>' +
      (formula ? '<p style="font:11.5px var(--mono);background:var(--bg-raised);border:1px solid var(--border);border-radius:6px;padding:8px 10px;color:var(--amber);">' + escHtml(formula) + '</p>' : '') +
      (hint ? '<p style="font-size:11px;color:var(--text-dim);">Hint: ' + escHtml(hint) + '</p>' : ''));
    const opts = getLocalizedArray(obj.options || obj.o);
    const answerValue = obj.answer !== undefined ? obj.answer : obj.a;
    const ans = Number.isInteger(answerValue) && answerValue >= 0 && answerValue < opts.length ? answerValue : -1;
    // Real buttons give keyboard focus and Enter/Space activation for free.
    // Grading reports text in a status line plus a per-option verdict label,
    // so the result never depends on colour alone (WCAG 1.4.1 / 2.1.1).
    const optsHtml = opts.map((o, i) =>
      '<button type="button" class="quiz-opt" data-idx="' + i + '"' + (ans < 0 ? ' disabled' : '') +
      '><span class="qo-letter">' + String.fromCharCode(65 + i) + '</span><span>' + escHtml(o) + '</span></button>').join('');
    setHtml('cardQuiz', optsHtml +
      '<div class="quiz-status" id="quizStatus" role="status" aria-live="polite">' +
      (ans < 0 ? 'This packet declares no valid answer; options are display only.' : '') + '</div>');
    if (ans < 0) return;
    const letter = i => String.fromCharCode(65 + i);
    const mark = (el, label) => {
      if (!el) return;
      const s = document.createElement('span');
      s.className = 'qo-verdict';
      s.textContent = '(' + label + ')';
      el.appendChild(s);
    };
    $$('#cardQuiz .quiz-opt').forEach(el => el.addEventListener('click', () => {
      const idx = parseInt(el.dataset.idx, 10);
      $$('#cardQuiz .quiz-opt').forEach(x => {
        x.classList.remove('correct', 'wrong');
        const v = x.querySelector('.qo-verdict');
        if (v) v.remove();
      });
      const correct = $('#cardQuiz .quiz-opt[data-idx="' + ans + '"]');
      if (idx === ans) {
        el.classList.add('correct');
        mark(el, 'correct');
        setText('quizStatus', 'Correct. Option ' + letter(idx) + ' is the answer.');
      } else {
        el.classList.add('wrong');
        mark(el, 'wrong');
        if (correct) {
          correct.classList.add('correct');
          mark(correct, 'correct answer');
        }
        setText('quizStatus', 'Wrong. The correct answer is option ' + letter(ans) + '.');
      }
    }));
  }

  function getLocalized(map) {
    if (typeof map === 'string') return map;
    if (map === null || map === undefined) return '';
    if (typeof map !== 'object') return String(map);
    return map[currentLang] || map.en || Object.values(map)[0] || '';
  }
  function getLocalizedArray(map) {
    if (Array.isArray(map)) return map;
    if (!map || typeof map !== 'object') return [];
    const candidate = map[currentLang] || map.en || Object.values(map)[0];
    return Array.isArray(candidate) ? candidate : [];
  }

  // ---------------------------------------------------------------- sweep
  async function runBerSweep(options = {}) {
    const btn = $('#btnBerSweep');
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    const text = $('#payloadInput') ? $('#payloadInput').value : 'AirCast';
    const profile = getProfile();
    const snrPoints = options.snrPoints || [-5, -2, 0, 3, 6, 9, 12, 16, 20, 25];
    let trials = options.trialsPerPoint ?? 50;
    setText('berStatus', 'Running ' + trials + ' trials at each of ' + snrPoints.length + ' SNR points...');
    try {
      if (options.trialsPerPoint === undefined) {
        const payloadBytes = DSP.strToBytes(text).length;
        const sampleWork = DSP.sampleCounts(8 + payloadBytes * 2, profile).total +
          DSP.sampleCounts(8 + payloadBytes, profile).total;
        const budgetTrials = Math.floor(20000000 / (sampleWork * snrPoints.length));
        if (budgetTrials < 1) throw new RangeError('Sweep payload is too long; shorten it first');
        trials = Math.min(50, budgetTrials);
        setText('berStatus', 'Running ' + trials + ' trials at each of ' + snrPoints.length + ' SNR points');
      }
      const results = await DSP.runBERSweep(text, profile, snrPoints, trials, ({ done, total }) => {
        setText('berStatus', 'Measured ' + done + ' / ' + total + ' SNR points');
      });
      berChart.setData(results);
      const totals = results.reduce((a, r) => ({
        coded: a.coded + r.codedSuccesses, uncoded: a.uncoded + r.uncodedSuccesses,
      }), { coded: 0, uncoded: 0 });
      setText('berStatus', 'Done. Profile ' + profile.id + ', ' + DSP.strToBytes(text).length + ' payload bytes. ' + snrPoints.length + ' points x ' + trials + ' trials = ' +
        (snrPoints.length * trials) + ' trials per branch. Coded successes ' + totals.coded +
        ', uncoded successes ' + totals.uncoded + '. Coded airtime ' +
        results[0].codedDurationMs.toFixed(1) + ' ms vs uncoded ' +
        results[0].uncodedDurationMs.toFixed(1) + ' ms.');
      toast('Measured sweep complete');
      return results;
    } catch (e) {
      setText('berStatus', 'Sweep rejected: ' + e.message);
      toast('Sweep rejected: ' + e.message);
      return null;
    } finally {
      btn.disabled = false;
    }
  }

  // ---------------------------------------------------------------- self-test
  function selfTest() {
    const checks = [];
    const assert = (name, cond) => checks.push({ name, ok: !!cond });
    assert('CRC-32 empty', DSP.crc32(new Uint8Array([])) === 0);
    assert('CRC-32 check value', DSP.crc32(DSP.strToBytes('123456789')) === 0xCBF43926);
    let allBytes = true;
    for (let b = 0; b < 256; b++) {
      if (DSP.hammingDecode(DSP.hammingEncode(Uint8Array.of(b))).bytes[0] !== b) { allBytes = false; break; }
    }
    assert('Hamming round trip 0x00..0xFF', allBytes);
    let allSingle = true;
    for (let n = 0; n < 16 && allSingle; n++) {
      for (let bit = 0; bit < 7; bit++) {
        if (DSP.hammingDecode7bits(DSP.hammingEncode4bits(n) ^ (1 << bit)).nibble !== n) { allSingle = false; break; }
      }
    }
    assert('All 112 single-bit corrections', allSingle);
    const payload = DSP.strToBytes('Hello AirCast!');
    const built = DSP.buildFrame(payload);
    const parsed = DSP.parseFrame(built.frame);
    assert('Frame CRC pass', parsed.ok);
    assert('Frame payload exact', parsed.payload && DSP.bytesToStr(parsed.payload) === 'Hello AirCast!');
    const broken = built.frame.slice(); broken[4] ^= 1;
    assert('Corrected codeword still passes CRC', DSP.parseFrame(broken).ok);
    const profile = DSP.PROFILES.audible;
    const synth = DSP.synthesizePCM(DSP.buildFrame(DSP.strToBytes('loopback test 123')).frame, profile);
    const res = DSP.demodulate(synth.pcm, profile);
    assert('Clean PCM loopback CRC pass', res.parsed.ok);
    assert('Clean PCM loopback payload', res.payloadStr === 'loopback test 123');
    const blob = DSP.encodeWAV(Float32Array.from([0, 0.5, -0.5, 1, -1]), 44100);
    assert('WAV header plus 10 bytes', blob.size === 54 && blob.type === 'audio/wav');
    const timed = DSP.synthesizePCM(built.frame, profile);
    assert('Estimated duration matches PCM', Math.abs(DSP.estimateDurationMs(built.frame.length, profile) -
      timed.pcm.length / timed.sampleRate * 1000) < 1e-9);
    assert('All profiles below Nyquist', Object.values(DSP.PROFILES).every(p => DSP.validateProfile(p)));
    assert('SHA-256 check value', DSP.sha256Hex(DSP.strToBytes('abc')) ===
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert('SHA-256 empty input', DSP.sha256Hex(new Uint8Array(0)) ===
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    let allDouble = true;
    for (let n = 0; n < 16 && allDouble; n++) {
      const enc = DSP.secdedEncode4bits(n);
      for (let i = 0; i < 8 && allDouble; i++) {
        for (let j = i + 1; j < 8 && allDouble; j++) {
          if (!DSP.secdedDecodeByte(enc ^ (1 << i) ^ (1 << j)).doubleError) allDouble = false;
        }
      }
    }
    assert('All 448 two-bit detections', allDouble);
    let allSingle8 = true;
    for (let n = 0; n < 16 && allSingle8; n++) {
      const enc = DSP.secdedEncode4bits(n);
      for (let bit = 0; bit < 8; bit++) {
        const r = DSP.secdedDecodeByte(enc ^ (1 << bit));
        if (r.doubleError || r.nibble !== n) { allSingle8 = false; break; }
      }
    }
    assert('All 128 single-bit corrections incl parity', allSingle8);
    const doubleFrame = built.frame.slice(); doubleFrame[4] ^= 3;
    assert('Two-bit frame damage is flagged', DSP.parseFrame(doubleFrame).detected.length > 0 &&
      DSP.parseFrame(doubleFrame).ok === false);
    const audit = DSP.buildAuditReport(payload, built.frame, DSP.synthesizePCM(built.frame, profile).pcm, profile);
    assert('Audit report deterministic', JSON.stringify(audit) === JSON.stringify(
      DSP.buildAuditReport(payload, built.frame, DSP.synthesizePCM(built.frame, profile).pcm, profile)));
    assert('Audit digests match inputs', audit.frameSha256 === DSP.sha256Hex(built.frame) &&
      audit.payloadSha256 === DSP.sha256Hex(payload));
    assert('AQI check value', AQI.calcPm25Aqi(12.0) === 56);
    assert('AQI high band capped', AQI.calcPm25Aqi(600) === 500);
    assert('AQI rejects NaN', AQI.calcPm25Aqi(NaN) === null);
    assert('Curve is 48 samples over 96 h', AQI.STATIONS.every(s => s.curve.length === 48) &&
      AQI.CURVE_STEP_HOURS === 2);

    const ok = checks.every(c => c.ok);
    const footer = $('#footerStatus');
    if (footer) {
      footer.textContent = (ok ? 'pass ' : 'fail ') + checks.filter(c => c.ok).length + ' / ' + checks.length + ' checks';
      footer.style.color = ok ? 'var(--emerald)' : 'var(--red)';
    }
    setStatus('statusSelfTest', ok ? 'Self-test: ' + checks.length + ' / ' + checks.length + ' pass' :
      'Self-test: ' + checks.filter(c => !c.ok).length + ' failed', ok ? 'ok' : 'err');
    toast(ok ? 'Self-test: all ' + checks.length + ' checks passed' : 'Self-test: failures reported');
    return { ok, checks };
  }

  async function privacyCheck() {
    setStatus('statusPrivacy', 'Privacy check: running', '');
    try {
      const boundary = await window.AirCastPrivacy.createBoundary();
      const packet = { version: 1, sequence: 0, intent: 'measure', level: 'ok', value: 7 };
      const envelope = await boundary.seal(packet);
      const opened = await boundary.open(envelope);
      let replayRejected = false;
      try { await boundary.open(envelope); } catch (_) { replayRejected = true; }
      const ok = JSON.stringify(opened) === JSON.stringify(packet) && replayRejected &&
        window.AirCastPrivacy.validatePacket({ ...packet, extra: 1 }) === false;
      setStatus('statusPrivacy', ok ? 'Privacy check: AES-GCM and replay pass' : 'Privacy check: failed', ok ? 'ok' : 'err');
      toast(ok ? 'Local AES-GCM round trip and replay rejection verified' : 'Privacy boundary check failed');
      return ok;
    } catch (e) {
      setStatus('statusPrivacy', 'Privacy check: unavailable', 'err');
      toast('Privacy check needs WebCrypto: ' + e.message);
      return false;
    }
  }

  // ---------------------------------------------------------------- shortcuts
  // WCAG 2.1.4: single-key shortcuts exist, they can be turned off with the
  // Keys checkbox, and they never fire while a text-editing control or
  // editable region has focus. Non-editing controls (checkboxes, radios,
  // sliders, buttons) do not absorb keystrokes, so focus there must not
  // disable the shortcuts. Modified keys (ctrl, alt, meta) are ignored so
  // browser and OS shortcuts keep working. Repeat events are ignored.
  const SHORTCUTS = Object.freeze({
    t: 'transmit', s: 'stop', l: 'loopback', w: 'wav', a: 'audit', b: 'sweep', m: 'mic',
  });
  const NON_TEXT_INPUT_TYPES = new Set([
    'checkbox', 'radio', 'range', 'button', 'submit', 'reset',
    'file', 'image', 'hidden', 'color',
  ]);
  function isTextEditingTarget(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') return !NON_TEXT_INPUT_TYPES.has((el.type || 'text').toLowerCase());
    return false;
  }
  function shortcutsOn() {
    const toggle = $('#shortcutsEnabled');
    return !toggle || toggle.checked;
  }
  function runShortcut(action) {
    switch (action) {
      case 'transmit': transmit(); break;
      case 'stop': stopTransmit(); if (isListening) stopListening(); break;
      case 'loopback': runLoopback(); break;
      case 'wav': exportWAV(); break;
      case 'audit': exportAudit(); break;
      case 'sweep': runBerSweep(); break;
      case 'mic': toggleListen(); break;
    }
  }
  function onKeydown(e) {
    if (!e.key || e.key.length !== 1 || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (isTextEditingTarget(t) ||
        (t && typeof t.closest === 'function' && t.closest('[contenteditable="true"]'))) return;
    if (!shortcutsOn()) return;
    const action = SHORTCUTS[e.key.toLowerCase()];
    if (!action) return;
    e.preventDefault();
    runShortcut(action);
  }

  // ---------------------------------------------------------------- events
  function bindEvents() {
    document.addEventListener('keydown', onKeydown);
    const scToggle = $('#shortcutsEnabled');
    if (scToggle) scToggle.addEventListener('change', () =>
      toast(scToggle.checked ? 'Keyboard shortcuts on' : 'Keyboard shortcuts off'));
    $$('#profileSwitcher .pill').forEach(b => b.addEventListener('click', () => setProfile(b.dataset.profile)));
    $$('.preset-bar .chip[data-preset]').forEach(c => c.addEventListener('click', () =>
      applyPayload(PRESETS[c.dataset.preset], c.dataset.preset)));
    $('#payloadInput').addEventListener('input', () => {
      $$('.preset-bar .chip[data-preset]').forEach(c => {
        c.classList.remove('active');
        c.setAttribute('aria-pressed', 'false');
      });
      clearTimeout(payloadTimer);
      payloadTimer = setTimeout(() => {
        payloadTimer = 0;
        rebuildPacket();
      }, 200);
    });
    $('#btnTransmit').addEventListener('click', transmit);
    $('#btnStopTx').addEventListener('click', stopTransmit);
    $('#btnWav').addEventListener('click', exportWAV);
    $('#btnAudit').addEventListener('click', exportAudit);
    $('#btnListen').addEventListener('click', toggleListen);
    $('#btnLoopback').addEventListener('click', runLoopback);
    $('#btnBerSweep').addEventListener('click', runBerSweep);
    $('#footerSelfTest').addEventListener('click', e => { e.preventDefault(); selfTest(); });
    $('#btnPrivacyDemo').addEventListener('click', privacyCheck);
    $('#btnSignedIdentity').addEventListener('click', async () => {
      try {
        const credential = await window.AirCastPrivacy.createCredential();
        applyPayload(JSON.stringify({ type: 'signed_identity', credential }), null);
        toast('Anonymous key generated locally. No personal fields or persistence.');
      } catch (_) { toast('Signed key generation needs a supported secure context'); }
    });
    $('#channelEnabled').addEventListener('change', () => {
      const enabled = $('#channelEnabled').checked;
      $$('#channelControls input[type="range"]').forEach(el => { el.disabled = !enabled; });
      setText('berStatus', enabled ? 'Channel impairment enabled for loopback.' : 'Clean channel: loopback uses synthesis only.');
    });
    [['snrSlider', 'snrVal', v => v + ' dB'], ['echoDelay', 'echoDelayVal', v => v + ' ms'],
      ['echoAtten', 'echoAttenVal', v => Number(v).toFixed(2)]].forEach(([src, dst, fmt]) => {
      $('#' + src).addEventListener('input', e => setText(dst, fmt(e.target.value)));
    });
    $('#btnScopeFull').addEventListener('click', () => { if (scope && currentPCM) scope.setView(0, currentPCM.length); });
    $('#btnScopeZoom').addEventListener('click', () => {
      if (!scope || !currentPCM) return;
      const sym = Math.round((getProfile().baudMs / 1000) * currentSampleRate);
      const start = Math.round((getProfile().preambleMs / 1000) * currentSampleRate);
      scope.setView(start, sym * 3);
    });
    $$('#langTabs .lang-tab').forEach(t => t.addEventListener('click', () => {
      currentLang = t.dataset.lang;
      $$('#langTabs .lang-tab').forEach(x => {
        x.classList.toggle('active', x === t);
        x.setAttribute('aria-pressed', String(x === t));
      });
      if (lastDemodResult) renderClassroomCard(lastDemodResult.payloadStr, lastDemodResult.parsed.ok);
    }));
  }

  if (typeof window !== 'undefined') {
    window.AirCastApp = { init, getProfile, setProfile, applyPayload, rebuildPacket, runLoopback,
      runBerSweep, selfTest, privacyCheck, renderClassroomCard, escHtml, transmit, stopTransmit, toggleListen, stopListening,
      exportWAV, exportAudit, onKeydown, runShortcut, flushPendingPayload, syncPrintReport, presets: PRESETS,
      setCurrentLang(lang) { currentLang = lang; }, getState() {
        flushPendingPayload();
        return { profileId, currentLang, frameLength: currentFrame ? currentFrame.length : 0,
          sampleRate: currentSampleRate, listening: isListening, microphonePending: micPending, hasResult: !!(lastDemodResult && lastDemodResult.parsed.ok) };
      } };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
