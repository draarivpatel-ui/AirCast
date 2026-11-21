/**
 * AirCast / spectrogram.js
 * Canvas renderers for the time-domain oscilloscope, the frequency waterfall
 * and the measured frame-success chart. All drawing uses CSS-pixel
 * coordinates after a device-pixel-ratio transform, so the backing store and
 * the visible geometry stay aligned on high-density displays.
 */
(function (global) {
  'use strict';
  const Math = global.Math;
  const Number = global.Number;

  const BG = '#0B101B';
  const INK = 'rgba(226,234,246,0.82)';
  const FAINT = 'rgba(226,234,246,0.65)';
  const GRID = 'rgba(148,163,184,0.14)';
  const CYAN = '#22d3ee';
  const EMERALD = '#34d399';
  const AMBER = '#fbbf24';
  const MONO = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  const MONO_SM = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

  function resizeCanvas(canvas) {
    const dpr = Math.max(1, Math.min(3, global.devicePixelRatio || 1));
    const rect = canvas.getBoundingClientRect();
    const cssW = rect.width || canvas.clientWidth || 1;
    const cssH = rect.height || canvas.clientHeight || 1;
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    return { W: w / dpr, H: h / dpr, dpr };
  }

  function beginFrame(canvas, ctx) {
    const { W, H, dpr } = resizeCanvas(canvas);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);
    return { W, H };
  }

  function emptyState(ctx, W, H, text) {
    ctx.fillStyle = FAINT;
    ctx.font = MONO;
    ctx.textAlign = 'center';
    ctx.fillText(text, W / 2, H / 2 + 4);
  }

  class Oscilloscope {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.pcm = null;
      this.sampleRate = 44100;
      this.playhead = -1;
      this.viewStart = 0;
      this.viewSpan = 0;
    }
    setData(pcm, sampleRate) {
      this.pcm = pcm;
      this.sampleRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 44100;
      this.playhead = -1;
      this.viewStart = 0;
      this.viewSpan = pcm ? pcm.length : 0;
      this.draw();
    }
    setView(startSample, spanSamples) {
      if (!this.pcm) return;
      this.viewStart = Math.max(0, Math.min(startSample, Math.max(0, this.pcm.length - 1)));
      this.viewSpan = Math.max(1, Math.min(spanSamples, this.pcm.length - this.viewStart));
      this.draw();
    }
    setPlayhead(sampleIdx) { this.playhead = sampleIdx; this.draw(); }
    draw() {
      const ctx = this.ctx;
      if (!ctx) return;
      const { W, H } = beginFrame(this.canvas, ctx);

      ctx.strokeStyle = GRID; ctx.lineWidth = 1;
      for (let i = 1; i < 8; i++) {
        ctx.beginPath(); ctx.moveTo(W * i / 8, 0); ctx.lineTo(W * i / 8, H); ctx.stroke();
      }
      for (let i = 1; i < 4; i++) {
        ctx.beginPath(); ctx.moveTo(0, H * i / 4); ctx.lineTo(W, H * i / 4); ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(226,234,246,0.22)';
      ctx.beginPath(); ctx.moveTo(0, H / 2); ctx.lineTo(W, H / 2); ctx.stroke();

      const pcm = this.pcm;
      if (!pcm || !pcm.length) {
        emptyState(ctx, W, H, 'idle: transmit or run loopback to show waveform');
        return;
      }
      const span = this.viewSpan || pcm.length;
      const start = Math.min(this.viewStart, Math.max(0, pcm.length - span));
      const samplesPerPixel = span / W;

      // Min/max envelope per screen column. This preserves peaks when the
      // waveform is downsampled by thousands of samples per pixel.
      ctx.strokeStyle = CYAN; ctx.lineWidth = 1.1;
      ctx.beginPath();
      for (let x = 0; x < W; x++) {
        const a = Math.floor(start + x * samplesPerPixel);
        const b = Math.min(pcm.length, Math.max(a + 1, Math.floor(start + (x + 1) * samplesPerPixel)));
        let mn = Infinity, mx = -Infinity;
        for (let i = a; i < b; i++) {
          const v = pcm[i];
          if (!Number.isFinite(v)) continue;
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
        if (mn === Infinity) continue;
        const yTop = H / 2 - mx * (H * 0.42);
        const yBot = H / 2 - mn * (H * 0.42);
        ctx.moveTo(x + 0.5, yTop);
        ctx.lineTo(x + 0.5, Math.max(yBot, yTop + 0.6));
      }
      ctx.stroke();

      if (this.playhead >= start && this.playhead < start + span) {
        const px = ((this.playhead - start) / span) * W;
        ctx.strokeStyle = AMBER; ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, H); ctx.stroke();
        ctx.setLineDash([]);
      }

      ctx.fillStyle = INK; ctx.font = MONO_SM; ctx.textAlign = 'left';
      ctx.fillText(pcm.length.toLocaleString() + ' samples @ ' + this.sampleRate + ' Hz', 8, 14);
      const ms = (span / this.sampleRate) * 1000;
      ctx.textAlign = 'right';
      ctx.fillText('window ' + ms.toFixed(1) + ' ms', W - 8, 14);
    }
  }

  class Waterfall {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.profile = null;
      this.rows = [];
      this.maxRows = 220;
      this.numBins = 256;
      this.frozen = false;
    }
    setProfile(profile) { this.profile = profile; }
    clear() { this.rows = []; this.drawStatic(); }
    pushRow(mags) {
      if (this.frozen || !mags || !mags.length) return;
      if (!Number.isFinite(mags[0])) return;
      this.rows.push(Float32Array.from(mags, v => Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0));
      if (this.rows.length > this.maxRows) this.rows.shift();
      this.drawStatic();
    }
    // Radix-2 in-place FFT of a Hann-windowed 512-sample slice. Bin k maps
    // exactly to frequency k*sr/512, so the horizontal axis and the carrier
    // markers share one calibration. A naive DFT here would need tens of
    // millions of trig calls for a single long frame.
    static fft(re, im) {
      const n = re.length;
      if (n < 2 || n !== im.length || (n & (n - 1)) !== 0) {
        throw new RangeError('FFT requires matching power-of-two arrays');
      }
      for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
          let t = re[i]; re[i] = re[j]; re[j] = t;
          t = im[i]; im[i] = im[j]; im[j] = t;
        }
      }
      for (let len = 2; len <= n; len <<= 1) {
        const ang = -2 * Math.PI / len;
        const wRe = Math.cos(ang), wIm = Math.sin(ang);
        for (let i = 0; i < n; i += len) {
          let curRe = 1, curIm = 0;
          for (let k = 0; k < len / 2; k++) {
            const uRe = re[i + k], uIm = im[i + k];
            const vRe = re[i + k + len / 2] * curRe - im[i + k + len / 2] * curIm;
            const vIm = re[i + k + len / 2] * curIm + im[i + k + len / 2] * curRe;
            re[i + k] = uRe + vRe; im[i + k] = uIm + vIm;
            re[i + k + len / 2] = uRe - vRe; im[i + k + len / 2] = uIm - vIm;
            const nextRe = curRe * wRe - curIm * wIm;
            curIm = curRe * wIm + curIm * wRe;
            curRe = nextRe;
          }
        }
      }
    }

    buildFromPCM(pcm, sampleRate, profile) {
      this.profile = profile;
      this.rows = [];
      const sr = sampleRate || profile.sampleRate;
      this.sampleRate = sr;
      const winSize = 512, hop = 256;
      const half = winSize / 2;
      const numFrames = Math.min(this.maxRows, Math.max(0, Math.floor((pcm.length - winSize) / hop) + 1));
      const hann = new Float32Array(winSize);
      for (let n = 0; n < winSize; n++) hann[n] = 0.5 * (1 - Math.cos(2 * Math.PI * n / (winSize - 1)));
      const re = new Float64Array(winSize), im = new Float64Array(winSize);
      for (let f = 0; f < numFrames; f++) {
        const off = f * hop;
        for (let n = 0; n < winSize; n++) { re[n] = pcm[off + n] * hann[n]; im[n] = 0; }
        Waterfall.fft(re, im);
        // 256 positive-frequency bins from 0 Hz to Nyquist inclusive.
        const mags = new Float32Array(this.numBins);
        for (let k = 0; k < this.numBins; k++) {
          const src = Math.round(k * half / (this.numBins - 1));
          mags[k] = Math.sqrt(re[src] * re[src] + im[src] * im[src]);
        }
        let mx = 0;
        for (let k = 0; k < mags.length; k++) if (mags[k] > mx) mx = mags[k];
        if (mx > 1e-9) for (let k = 0; k < mags.length; k++) mags[k] /= mx;
        this.rows.push(mags);
      }
      this.drawStatic();
    }
    // AnalyserNode returns dB values in 0..255 spanning 0 Hz to Nyquist; the
    // supplied sampleRate is required for the carrier markers to be correct.
    pushAnalyserData(freqData, sampleRate) {
      if (sampleRate) this.sampleRate = sampleRate;
      const mags = new Float32Array(this.numBins);
      const step = freqData.length / this.numBins;
      for (let k = 0; k < this.numBins; k++) mags[k] = (freqData[Math.floor(k * step)] || 0) / 255;
      this.pushRow(mags);
    }
    drawStatic() {
      const ctx = this.ctx;
      if (!ctx) return;
      const { W, H } = beginFrame(this.canvas, ctx);
      if (!this.rows.length) {
        emptyState(ctx, W, H, 'idle: awaiting signal');
        return;
      }
      const rowH = H / this.rows.length;
      const colW = W / this.numBins;
      for (let r = 0; r < this.rows.length; r++) {
        const mags = this.rows[r];
        const y = r * rowH;
        for (let k = 0; k < mags.length; k++) {
          const v = mags[k];
          if (v < 0.04) continue;
          let color;
          if (v < 0.45) {
            const t = v / 0.45;
            color = 'rgba(' + Math.round(6 + t * 80) + ',' + Math.round(16 + t * 140) + ',' +
              Math.round(27 + t * 120) + ',' + (0.55 + t * 0.45).toFixed(2) + ')';
          } else if (v < 0.75) {
            const t = (v - 0.45) / 0.30;
            color = 'rgba(' + Math.round(86 + t * 120) + ',' + Math.round(156 + t * 40) + ',' +
              Math.round(147 - t * 80) + ',0.9)';
          } else {
            const t = Math.min(1, (v - 0.75) / 0.25);
            color = 'rgba(' + Math.round(206 + t * 30) + ',' + Math.round(196 - t * 80) + ',' +
              Math.round(67 + t * 70) + ',1)';
          }
          ctx.fillStyle = color;
          ctx.fillRect(k * colW, y, colW + 0.6, rowH + 0.6);
        }
      }
      const sr = this.sampleRate || (this.profile && this.profile.sampleRate);
      if (sr && this.profile) {
        const nyquist = sr / 2;
        ctx.strokeStyle = 'rgba(244,114,182,0.85)'; ctx.lineWidth = 1;
        ctx.setLineDash([3, 4]);
        ctx.font = MONO_SM; ctx.fillStyle = 'rgba(244,114,182,0.95)'; ctx.textAlign = 'center';
        const inner = this.profile.freqs.slice(1, 5);
        for (const f of inner) {
          // numBins columns span 0..nyquist, so column index = f/nyquist*(numBins-1).
          const x = (f / nyquist) * ((this.numBins - 1) / this.numBins) * W;
          if (x < 0 || x > W) continue;
          ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
          ctx.fillText(String(Math.round(f)), x, 11);
        }
        ctx.setLineDash([]);
      }
      if (sr) {
        ctx.fillStyle = FAINT; ctx.font = MONO_SM;
        ctx.textAlign = 'left'; ctx.fillText('0 Hz', 4, H - 5);
        ctx.textAlign = 'right'; ctx.fillText(Math.round(sr / 2) + ' Hz', W - 4, H - 5);
        ctx.textAlign = 'center'; ctx.fillText(Math.round(sr / 4) + ' Hz', W / 2, H - 5);
      }
    }
  }

  class BERChart {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.data = null;
    }
    setData(data) { this.data = Array.isArray(data) ? data : null; this.draw(); }
    clear() { this.data = null; this.draw(); }
    draw() {
      const ctx = this.ctx;
      if (!ctx) return;
      const { W, H } = beginFrame(this.canvas, ctx);
      if (!this.data || !this.data.length) {
        emptyState(ctx, W, H, 'measured sweep results will appear here');
        return;
      }
      const pad = { l: 48, r: 14, t: 16, b: 30 };
      const plotW = Math.max(1, W - pad.l - pad.r);
      const plotH = Math.max(1, H - pad.t - pad.b);
      const snrs = this.data.map(d => d.snrDb);
      const minSnr = Math.min(...snrs), maxSnr = Math.max(...snrs);
      const snrRange = maxSnr - minSnr || 1;
      const sx = snr => pad.l + ((snr - minSnr) / snrRange) * plotW;
      const sy = rate => pad.t + (1 - Math.max(0, Math.min(1, rate))) * plotH;

      ctx.strokeStyle = GRID; ctx.lineWidth = 1;
      for (let i = 0; i <= 4; i++) {
        const y = pad.t + (i / 4) * plotH;
        ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(W - pad.r, y); ctx.stroke();
      }
      for (let i = 0; i <= 6; i++) {
        const x = pad.l + (i / 6) * plotW;
        ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, H - pad.b); ctx.stroke();
      }
      ctx.fillStyle = FAINT; ctx.font = MONO_SM;
      ctx.textAlign = 'center';
      for (let i = 0; i <= 6; i++) {
        ctx.fillText(Math.round(minSnr + (i / 6) * snrRange) + ' dB', pad.l + (i / 6) * plotW, H - 9);
      }
      ctx.textAlign = 'right';
      for (let i = 0; i <= 4; i++) {
        ctx.fillText((1 - i / 4).toFixed(2), pad.l - 7, pad.t + (i / 4) * plotH + 3);
      }
      ctx.save();
      ctx.translate(13, pad.t + plotH / 2); ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'center'; ctx.fillStyle = FAINT;
      ctx.fillText('Frame success rate', 0, 0);
      ctx.restore();

      const series = [
        { key: 'uncodedRate', color: AMBER, dashed: true, width: 1.6 },
        { key: 'codedRate', color: EMERALD, dashed: false, width: 2 },
      ];
      for (const s of series) {
        ctx.strokeStyle = s.color; ctx.lineWidth = s.width; ctx.lineJoin = 'round';
        if (s.dashed) ctx.setLineDash([6, 4]);
        ctx.beginPath();
        this.data.forEach((d, i) => {
          const x = sx(d.snrDb), y = sy(d[s.key]);
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        });
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = s.color;
        for (const d of this.data) {
          ctx.beginPath(); ctx.arc(sx(d.snrDb), sy(d[s.key]), 2.8, 0, Math.PI * 2); ctx.fill();
        }
      }

      const legendW = 168, legendH = 34;
      const lx = Math.max(pad.l, W - pad.r - legendW - 6), ly = pad.t + 6;
      ctx.fillStyle = 'rgba(11,16,27,0.9)'; ctx.fillRect(lx - 6, ly - 4, legendW, legendH);
      ctx.strokeStyle = GRID; ctx.strokeRect(lx - 6, ly - 4, legendW, legendH);
      ctx.textAlign = 'left'; ctx.font = MONO_SM;
      ctx.fillStyle = EMERALD; ctx.fillRect(lx, ly + 4, 14, 3);
      ctx.fillStyle = INK; ctx.fillText('Hamming(7,4)', lx + 20, ly + 8);
      ctx.fillStyle = AMBER; ctx.fillRect(lx, ly + 18, 14, 3);
      ctx.fillStyle = FAINT; ctx.fillText('Uncoded', lx + 20, ly + 22);
    }
  }

  global.AirCastViz = { Oscilloscope, Waterfall, BERChart, resizeCanvas };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.AirCastViz;

})(typeof window !== 'undefined' ? window : globalThis);
