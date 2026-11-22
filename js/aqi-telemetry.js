/**
 * AirCast / aqi-telemetry.js
 * Synthetic air-quality fixtures with US EPA AQI breakpoint arithmetic and a
 * clearly labelled illustrative dose model. No live sensor, network or health
 * prediction is involved. Exports window.AirCastAQI for automated testing.
 */
(function () {
  'use strict';

  // All four fixtures are invented. The 48 values are two-hour samples over
  // the timestamps +2 h through +96 h. There is no value at time zero.
  const STATIONS = Object.freeze([
    Object.freeze({
      id: 'C8', name: 'Synthetic Station A',
      pm25: 18.4, pm10: 42.0, o3_ppb: 68, no2_ppb: 21, co_ppm: 0.7,
      pollen_idx: 7.4, wind_mph: 8.5, wind_dir: 'SSE', humidity: 64,
      curve: Object.freeze([
        58, 62, 69, 76, 84, 92, 97, 89, 78, 66, 59, 55,
        61, 70, 82, 95, 108, 114, 104, 88, 74, 65, 58, 52,
        47, 51, 57, 64, 72, 79, 83, 76, 68, 60, 54, 49,
        53, 60, 69, 78, 88, 96, 91, 82, 73, 65, 58, 53,
      ]),
    }),
    Object.freeze({
      id: 'C35', name: 'Synthetic Station B',
      pm25: 26.8, pm10: 61.5, o3_ppb: 79, no2_ppb: 34, co_ppm: 1.3,
      pollen_idx: 6.2, wind_mph: 11.2, wind_dir: 'ESE', humidity: 71,
      curve: Object.freeze([
        74, 80, 88, 96, 109, 118, 124, 112, 95, 84, 76, 71,
        79, 91, 105, 119, 131, 136, 122, 103, 89, 78, 72, 68,
        72, 78, 86, 95, 106, 116, 121, 112, 98, 87, 79, 73,
        77, 85, 96, 108, 120, 129, 124, 111, 98, 88, 80, 74,
      ]),
    }),
    Object.freeze({
      id: 'C53', name: 'Synthetic Station C',
      pm25: 13.2, pm10: 31.0, o3_ppb: 54, no2_ppb: 14, co_ppm: 0.5,
      pollen_idx: 8.6, wind_mph: 6.8, wind_dir: 'S', humidity: 58,
      curve: Object.freeze([
        44, 48, 53, 61, 68, 74, 77, 70, 61, 52, 46, 42,
        47, 55, 64, 73, 81, 85, 76, 65, 54, 49, 45, 41,
        40, 44, 49, 56, 63, 69, 72, 66, 58, 51, 46, 42,
        44, 50, 57, 65, 72, 78, 74, 66, 58, 51, 46, 43,
      ]),
    }),
    Object.freeze({
      id: 'C403', name: 'Synthetic Station D',
      pm25: 31.5, pm10: 78.2, o3_ppb: 74, no2_ppb: 38, co_ppm: 1.9,
      pollen_idx: 5.9, wind_mph: 9.4, wind_dir: 'SE', humidity: 68,
      curve: Object.freeze([
        82, 88, 95, 104, 115, 126, 134, 121, 106, 92, 85, 79,
        86, 98, 112, 128, 139, 144, 129, 110, 96, 87, 81, 75,
        80, 86, 94, 103, 114, 125, 131, 120, 107, 95, 86, 80,
        84, 93, 104, 116, 127, 137, 133, 119, 105, 94, 85, 79,
      ]),
    }),
  ]);

  const CURVE_STEP_HOURS = 2;

  // US EPA 2024 PM2.5 breakpoints, ug/m3 (24-hour average) to AQI category
  // index. Concentrations are truncated to 0.1 ug/m3 before interpolation,
  // matching the EPA reporting convention.
  const PM25_BREAKPOINTS = Object.freeze([
    Object.freeze([0.0, 9.0, 0, 50]),
    Object.freeze([9.1, 35.4, 51, 100]),
    Object.freeze([35.5, 55.4, 101, 150]),
    Object.freeze([55.5, 125.4, 151, 200]),
    Object.freeze([125.5, 225.4, 201, 300]),
    Object.freeze([225.5, 325.4, 301, 500]),
  ]);

  // US EPA 8-hour ozone breakpoints, ppb to AQI. Ozone is reported as an
  // integer ppb value in the EPA calculation.
  const O3_BREAKPOINTS = Object.freeze([
    Object.freeze([0, 54, 0, 50]),
    Object.freeze([55, 70, 51, 100]),
    Object.freeze([71, 85, 101, 150]),
    Object.freeze([86, 105, 151, 200]),
    Object.freeze([106, 200, 201, 300]),
  ]);

  // PM10 breakpoints, ug/m3 (24-hour average) to AQI.
  const PM10_BREAKPOINTS = Object.freeze([
    Object.freeze([0, 54, 0, 50]),
    Object.freeze([55, 154, 51, 100]),
    Object.freeze([155, 254, 101, 150]),
    Object.freeze([255, 354, 151, 200]),
    Object.freeze([355, 424, 201, 300]),
    Object.freeze([425, 604, 301, 500]),
  ]);

  // CO breakpoints, ppm (8-hour average) to AQI. Carbon monoxide is
  // truncated to 0.1 ppm before interpolation under the EPA convention.
  const CO_BREAKPOINTS = Object.freeze([
    Object.freeze([0.0, 4.4, 0, 50]),
    Object.freeze([4.5, 9.4, 51, 100]),
    Object.freeze([9.5, 12.4, 101, 150]),
    Object.freeze([12.5, 15.4, 151, 200]),
    Object.freeze([15.5, 30.4, 201, 300]),
    Object.freeze([30.5, 40.4, 301, 400]),
    Object.freeze([40.5, 50.4, 401, 500]),
  ]);

  // NO2 breakpoints, ppb (1-hour average) to AQI.
  const NO2_BREAKPOINTS = Object.freeze([
    Object.freeze([0, 53, 0, 50]),
    Object.freeze([54, 100, 51, 100]),
    Object.freeze([101, 360, 101, 150]),
    Object.freeze([361, 649, 151, 200]),
    Object.freeze([650, 1249, 201, 300]),
    Object.freeze([1250, 1649, 301, 400]),
    Object.freeze([1650, 2049, 401, 500]),
  ]);

  const MAX_AQI = 500;

  function finiteInRange(value, min, max) {
    return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
  }

  function clamp(value, min, max) { return Math.min(max, Math.max(min, value)); }

  // Piecewise linear index. Values above the last band are capped at 500,
  // which is the top of the AQI scale, rather than at the arbitrary 301.
  function piecewiseAqi(concentration, breakpoints, decimals = 0) {
    if (!finiteInRange(concentration, 0, 10000) || !Array.isArray(breakpoints) || !breakpoints.length ||
        !Number.isInteger(decimals) || decimals < 0 || decimals > 6 ||
        !breakpoints.every(b => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) &&
          b[1] > b[0] && b[3] >= b[2])) return null;
    const c = decimals > 0
      ? Math.floor(concentration * Math.pow(10, decimals)) / Math.pow(10, decimals)
      : Math.trunc(concentration);
    for (const [cLow, cHigh, iLow, iHigh] of breakpoints) {
      if (c <= cHigh) {
        const value = ((iHigh - iLow) / (cHigh - cLow)) * (Math.max(c, cLow) - cLow) + iLow;
        return Math.round(clamp(value, 0, MAX_AQI));
      }
    }
    return MAX_AQI;
  }

  function calcPm25Aqi(c) { return piecewiseAqi(c, PM25_BREAKPOINTS, 1); }
  // Eight-hour ozone does not define the hazardous band. A one-hour
  // measurement would be needed; do not invent an index from this input.
  function calcO3Aqi(ppb) {
    if (!finiteInRange(ppb, 0, 10000) || Math.trunc(ppb) > 200) return null;
    return piecewiseAqi(ppb, O3_BREAKPOINTS, 0);
  }
  function calcPm10Aqi(c) { return piecewiseAqi(c, PM10_BREAKPOINTS, 0); }
  function calcNo2Aqi(ppb) { return piecewiseAqi(ppb, NO2_BREAKPOINTS, 0); }
  function calcCoAqi(ppm) { return piecewiseAqi(ppm, CO_BREAKPOINTS, 1); }

  function aqiTier(aqi) {
    if (!Number.isFinite(aqi)) return { label: 'Unavailable', color: '#94a3b8', guidance: 'AQI input is not a finite number.' };
    if (aqi <= 50) return { label: 'Good', color: '#34d399', guidance: 'Air quality index is in the lowest band.' };
    if (aqi <= 100) return { label: 'Moderate', color: '#fbbf24', guidance: 'Air quality index is in the second band.' };
    if (aqi <= 150) return { label: 'Unhealthy for Sensitive Groups', color: '#fb923c', guidance: 'Air quality index is in the third band.' };
    if (aqi <= 200) return { label: 'Unhealthy', color: '#f87171', guidance: 'Air quality index is in the fourth band.' };
    if (aqi <= 300) return { label: 'Very Unhealthy', color: '#c084fc', guidance: 'Air quality index is in the fifth band.' };
    return { label: 'Hazardous', color: '#f43f5e', guidance: 'Air quality index is in the highest band.' };
  }

  // EPA-style cautionary statements per AQI band, including who counts as a
  // sensitive group. Displayed beside the synthetic fixtures; the data is
  // invented, so this is a lookup demo, not health advice.
  function cautionaryStatement(aqi) {
    if (!Number.isFinite(aqi)) {
      return 'No statement: the AQI input is not a finite number.';
    }
    if (aqi <= 50) return 'None. Air quality is satisfactory and air pollution poses little or no risk.';
    if (aqi <= 100) {
      return 'Unusually sensitive people should consider reducing prolonged or heavy exertion.';
    }
    if (aqi <= 150) {
      return 'People with heart or lung disease, older adults, children and teenagers ' +
        'should reduce prolonged or heavy exertion.';
    }
    if (aqi <= 200) {
      return 'People with heart or lung disease, older adults, children and teenagers ' +
        'should avoid prolonged or heavy exertion; everyone else should reduce it.';
    }
    if (aqi <= 300) {
      return 'People with heart or lung disease, older adults, children and teenagers ' +
        'should avoid all physical activity outdoors; everyone else should avoid prolonged or heavy exertion.';
    }
    return 'Everyone should avoid all physical activity outdoors.';
  }

  // Named sensitive groups for the Unhealthy-for-Sensitive-Groups band,
  // kept separate from the statement so the UI can list them distinctly.
  const SENSITIVE_GROUPS = Object.freeze([
    'people with heart or lung disease', 'older adults', 'children and teenagers',
  ]);
  function sensitiveGroups(aqi) {
    if (!Number.isFinite(aqi) || aqi <= 100) return [];
    return SENSITIVE_GROUPS.slice();
  }

  // Composite AQI is the maximum of the individual pollutant sub-indices.
  // Synthetic NO2 and PM10 sub-indices can dominate, so the displayed value
  // and its driving pollutant are reported together.
  function compositeAqi(station) {
    station = station && typeof station === 'object' ? station : {};
    const sub = {
      'PM2.5': calcPm25Aqi(station.pm25),
      'PM10': calcPm10Aqi(station.pm10),
      'O3': calcO3Aqi(station.o3_ppb),
      'NO2': calcNo2Aqi(station.no2_ppb),
      'CO': calcCoAqi(station.co_ppm),
    };
    let value = -Infinity, driver = 'none';
    for (const [name, v] of Object.entries(sub)) {
      if (v !== null && v > value) { value = v; driver = name; }
    }
    return { value: value === -Infinity ? null : value, driver, sub };
  }

  // Illustrative inhaled dose: concentration x duration x ventilation rate x
  // penetration fraction. Ventilation rates are order-of-magnitude activity
  // placeholders, not measured physiology. The cigarette-equivalence figure
  // is deliberately omitted because that analogy is not a validated conversion.
  function inhaledDose(pm25, hours, ventilationM3PerHour, penetration) {
    if (![pm25, hours, ventilationM3PerHour].every(v => finiteInRange(v, 0, 10000)) ||
        !finiteInRange(penetration, 0, 1)) return null;
    return pm25 * hours * ventilationM3PerHour * penetration;
  }

  let currentStation = STATIONS[0];

  function resizeCanvas(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round((canvas.clientWidth || 540) * dpr));
    const h = Math.max(1, Math.round((canvas.clientHeight || 130) * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    return { w, h, dpr };
  }

  function renderForecastChart(station) {
    const canvas = document.getElementById('aqiForecastCanvas');
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const { w, h, dpr } = resizeCanvas(canvas);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const W = w / dpr, H = h / dpr;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0b1020';
    ctx.fillRect(0, 0, W, H);

    const padL = 38, padR = 12, padT = 14, padB = 22;
    const plotW = Math.max(1, W - padL - padR);
    const plotH = Math.max(1, H - padT - padB);
    const pts = station.curve;
    // The axis upper bound adapts to the data instead of silently clipping it.
    const observedMax = Math.max(...pts);
    const axisMax = Math.max(150, Math.ceil(observedMax / 50) * 50);
    const yOf = v => padT + plotH * (1 - clamp(v, 0, axisMax) / axisMax);
    const xOf = i => padL + (i / Math.max(1, pts.length - 1)) * plotW;

    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (let lvl = 0; lvl <= axisMax; lvl += 50) {
      const y = yOf(lvl);
      ctx.strokeStyle = [50, 100, 150].includes(lvl) ? 'rgba(148,163,184,0.28)' : 'rgba(148,163,184,0.12)';
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
      ctx.fillStyle = '#94a3b8'; ctx.textAlign = 'right';
      ctx.fillText(String(lvl), padL - 6, y + 3);
    }

    ctx.beginPath();
    pts.forEach((v, i) => { if (i === 0) ctx.moveTo(xOf(i), yOf(v)); else ctx.lineTo(xOf(i), yOf(v)); });
    ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 1.8; ctx.stroke();

    pts.forEach((v, i) => {
      ctx.fillStyle = aqiTier(v).color;
      ctx.beginPath(); ctx.arc(xOf(i), yOf(v), 2.4, 0, Math.PI * 2); ctx.fill();
      if (i % 8 === 0 || i === pts.length - 1) {
        ctx.fillStyle = '#94a3b8'; ctx.textAlign = 'center';
        ctx.fillText('+' + ((i + 1) * CURVE_STEP_HOURS) + 'h', xOf(i), H - 6);
      }
    });
    return { axisMax, observedMax, points: pts.length, hours: pts.length * CURVE_STEP_HOURS };
  }

  function readNumber(id, fallback, min, max) {
    const el = document.getElementById(id);
    const v = el ? parseFloat(el.value) : NaN;
    return finiteInRange(v, min, max) ? v : fallback;
  }

  function updateDashboard() {
    const st = currentStation;
    const comp = compositeAqi(st);
    const tier = aqiTier(comp.value);
    const peak = Math.max(...st.curve);
    const peakHour = (st.curve.indexOf(peak) + 1) * CURVE_STEP_HOURS;

    const hours = readNumber('expHours', 2, 0.5, 12);
    const ventRate = readNumber('expActivity', 1.8, 0.1, 10);
    const penetration = readNumber('expMask', 1, 0, 1);
    const dose = inhaledDose(st.pm25, hours, ventRate, penetration);

    const setEl = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
    setEl('aqiCompositeVal', comp.value === null ? 'n/a' : comp.value + ' AQI (' + tier.label + ')');
    const badge = document.getElementById('aqiCompositeVal');
    if (badge) badge.style.color = tier.color;
    setEl('aqiDriverVal', comp.driver);
    setEl('aqiPm25Val', st.pm25.toFixed(1) + ' ug/m3 (sub-index ' + comp.sub['PM2.5'] + ')');
    setEl('aqiPm10Val', st.pm10.toFixed(1) + ' ug/m3 (sub-index ' + comp.sub['PM10'] + ')');
    setEl('aqiO3Val', st.o3_ppb + ' ppb (sub-index ' + comp.sub['O3'] + ')');
    setEl('aqiNo2Val', st.no2_ppb + ' ppb (sub-index ' + comp.sub['NO2'] + ')');
    setEl('aqiCoVal', st.co_ppm.toFixed(1) + ' ppm (sub-index ' + comp.sub['CO'] + ')');
    setEl('aqiAllergenVal', st.pollen_idx.toFixed(1) + ' / 12.0 (synthetic index)');
    setEl('aqiPeakCurveVal', peak + ' AQI at +' + peakHour + ' h (illustrative)');
    setEl('aqiGuidanceText', tier.guidance + ' Synthetic data, not health advice.');
    const groups = sensitiveGroups(comp.value);
    setEl('aqiSensitiveText', cautionaryStatement(comp.value) +
      (groups.length ? ' Sensitive groups: ' + groups.join(', ') + '.' : '') +
      ' Synthetic data, not health advice.');
    setEl('expHoursLabel', hours.toFixed(1) + ' h');
    setEl('expDoseVal', dose === null ? 'n/a' : dose.toFixed(1) + ' ug PM2.5 (illustrative)');

    const meta = renderForecastChart(st);
    return { composite: comp, tier: tier.label, dose, peak, peakHour, chart: meta,
      hours, ventRate, penetration };
  }

  function buildTelemetryPacket(station) {
    const comp = compositeAqi(station);
    return {
      type: 'AIRCAST_AQI_TELEMETRY',
      source: 'synthetic fixture',
      clinical_use: false,
      epa_feed: false,
      station: station.id,
      composite_aqi: comp.value,
      dominant_pollutant: comp.driver,
      pm25_ugm3: station.pm25,
      pm10_ugm3: station.pm10,
      o3_ppb: station.o3_ppb,
      no2_ppb: station.no2_ppb,
      co_ppm: station.co_ppm,
      curve_peak_aqi: Math.max(...station.curve),
      curve_hours: station.curve.length * CURVE_STEP_HOURS,
    };
  }

  // Verified breakpoint calculator: one concentration plus a pollutant name
  // returns the exact EPA sub-index, band label and cautionary statement.
  // Rejects non-finite input rather than inventing an index.
  const CALC_POLLUTANTS = Object.freeze(['PM2.5', 'PM10', 'O3', 'NO2', 'CO']);
  function calcSubIndex(pollutant, concentration) {
    const calc = {
      'PM2.5': calcPm25Aqi, 'PM10': calcPm10Aqi, 'O3': calcO3Aqi,
      'NO2': calcNo2Aqi, 'CO': calcCoAqi,
    }[pollutant];
    if (!calc || !finiteInRange(concentration, 0, 10000)) {
      return { pollutant, concentration, aqi: null, tier: aqiTier(NaN), cautionary: cautionaryStatement(NaN) };
    }
    const aqi = calc(concentration);
    const tier = aqiTier(aqi);
    return { pollutant, concentration, aqi, tier, cautionary: cautionaryStatement(aqi) };
  }

  function updateCalculator() {
    const sel = document.getElementById('aqiCalcPollutant');
    const input = document.getElementById('aqiCalcConc');
    if (!sel || !input) return null;
    const conc = parseFloat(input.value);
    const res = calcSubIndex(sel.value, conc);
    const setEl = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
    const unit = { 'PM2.5': 'ug/m3', 'PM10': 'ug/m3', 'O3': 'ppb', 'NO2': 'ppb', 'CO': 'ppm' }[res.pollutant];
    setEl('aqiCalcAqi', res.aqi === null ? 'n/a' : res.aqi + ' AQI');
    const aqiEl = document.getElementById('aqiCalcAqi');
    if (aqiEl) aqiEl.style.color = res.tier.color;
    setEl('aqiCalcTier', res.tier.label + ' (' + unit + ')');
    setEl('aqiCalcAdvice', res.cautionary + ' Synthetic input, not health advice.');
    return res;
  }

  let initialized = false;
  function initAqiStudio() {
    if (initialized) return;
    initialized = true;
    const sel = document.getElementById('aqiStationSelect');
    if (!sel) return;
    sel.textContent = '';
    for (const station of STATIONS) {
      const opt = document.createElement('option');
      opt.value = station.id;
      opt.textContent = station.name;
      sel.appendChild(opt);
    }
    sel.addEventListener('change', () => {
      currentStation = STATIONS.find(s => s.id === sel.value) || STATIONS[0];
      updateDashboard();
    });
    ['expHours', 'expActivity', 'expMask'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('input', updateDashboard);
    });
    ['aqiCalcPollutant', 'aqiCalcConc'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('input', updateCalculator);
    });
    updateCalculator();
    const btn = document.getElementById('btnBroadcastAqi');
    if (btn) {
      btn.addEventListener('click', () => {
        const app = window.AirCastApp;
        if (!app) return;
        app.applyPayload(JSON.stringify(buildTelemetryPacket(currentStation)), null);
        app.runLoopback();
      });
    }
    updateDashboard();
    window.addEventListener('resize', () => renderForecastChart(currentStation));
  }

  const api = {
    STATIONS, CURVE_STEP_HOURS, MAX_AQI,
    PM25_BREAKPOINTS, O3_BREAKPOINTS, PM10_BREAKPOINTS, NO2_BREAKPOINTS, CO_BREAKPOINTS,
    finiteInRange, clamp, piecewiseAqi,
    calcPm25Aqi, calcO3Aqi, calcPm10Aqi, calcNo2Aqi, calcCoAqi,
    aqiTier, compositeAqi, inhaledDose, buildTelemetryPacket,
    cautionaryStatement, sensitiveGroups, SENSITIVE_GROUPS,
    CALC_POLLUTANTS, calcSubIndex, updateCalculator,
    renderForecastChart, updateDashboard,
    setStation(id) { currentStation = STATIONS.find(s => s.id === id) || STATIONS[0]; return currentStation; },
    getStation() { return currentStation; },
    initAqiStudio,
  };
  if (typeof window !== 'undefined') window.AirCastAQI = api;
  if (typeof globalThis !== 'undefined') globalThis.AirCastAQI = api;

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initAqiStudio);
    else initAqiStudio();
  }
})();
