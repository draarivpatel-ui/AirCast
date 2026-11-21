"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
require("../js/aqi-telemetry.js");
const aqi = globalThis.AirCastAQI;

test("synthetic fixtures are internally consistent", () => {
  assert.equal(aqi.STATIONS.length, 4);
  assert.equal(new Set(aqi.STATIONS.map(s => s.id)).size, 4);
  for (const s of aqi.STATIONS) {
    assert.equal(s.curve.length, 48, s.id);
    assert.equal(s.curve.length * aqi.CURVE_STEP_HOURS, 96);
    assert.ok(s.curve.every(v => Number.isInteger(v) && v >= 0 && v <= 500));
    for (const key of ["pm25", "pm10", "o3_ppb", "no2_ppb", "pollen_idx", "wind_mph", "humidity"]) {
      assert.ok(Number.isFinite(s[key]) && s[key] >= 0, s.id + "." + key);
    }
    assert.ok(s.name.startsWith("Synthetic"));
  }
});

test("EPA PM2.5 breakpoints reproduce published index values", () => {
  // EPA AQI table examples for the 2024 revised PM2.5 breakpoints.
  assert.equal(aqi.calcPm25Aqi(0.0), 0);
  assert.equal(aqi.calcPm25Aqi(9.0), 50);
  assert.equal(aqi.calcPm25Aqi(9.1), 51);
  assert.equal(aqi.calcPm25Aqi(12.0), 56);
  assert.equal(aqi.calcPm25Aqi(35.4), 100);
  assert.equal(aqi.calcPm25Aqi(35.5), 101);
  assert.equal(aqi.calcPm25Aqi(55.4), 150);
  assert.equal(aqi.calcPm25Aqi(55.5), 151);
  assert.equal(aqi.calcPm25Aqi(125.4), 200);
  assert.equal(aqi.calcPm25Aqi(125.5), 201);
  assert.equal(aqi.calcPm25Aqi(225.4), 300);
});

test("PM2.5 concentrations are truncated to 0.1 ug/m3 before interpolation", () => {
  assert.equal(aqi.calcPm25Aqi(12.05), aqi.calcPm25Aqi(12.0));
  assert.equal(aqi.calcPm25Aqi(12.09), aqi.calcPm25Aqi(12.0));
  assert.ok(aqi.calcPm25Aqi(12.1) >= aqi.calcPm25Aqi(12.0));
});

test("high concentrations extend to AQI 500 instead of a silent 301 cap", () => {
  assert.equal(aqi.calcPm25Aqi(225.5), 301);
  assert.equal(aqi.calcPm25Aqi(325.4), 500);
  assert.equal(aqi.calcPm25Aqi(325.5), 500);
  assert.equal(aqi.calcPm25Aqi(500.4), 500);
  assert.equal(aqi.calcPm25Aqi(600), 500);
  // Eight-hour ozone has no defined hazardous band; it cannot stand
  // in for the missing one-hour ozone measurement.
  assert.equal(aqi.calcO3Aqi(200), 300);
  assert.equal(aqi.calcO3Aqi(400), null);
});

test("ozone breakpoints use integer ppb reporting", () => {
  assert.equal(aqi.calcO3Aqi(0), 0);
  assert.equal(aqi.calcO3Aqi(54), 50);
  assert.equal(aqi.calcO3Aqi(54.9), 50);
  assert.equal(aqi.calcO3Aqi(55), 51);
  assert.equal(aqi.calcO3Aqi(70), 100);
  assert.equal(aqi.calcO3Aqi(71), 101);
  assert.equal(aqi.calcO3Aqi(85), 150);
  assert.equal(aqi.calcO3Aqi(86), 151);
  assert.equal(aqi.calcO3Aqi(105), 200);
});

test("PM10 and NO2 sub-indices use their own breakpoints", () => {
  assert.equal(aqi.calcPm10Aqi(54), 50);
  assert.equal(aqi.calcPm10Aqi(155), 101);
  assert.equal(aqi.calcPm10Aqi(600), 496);
  assert.equal(aqi.calcPm10Aqi(604), 500);
  assert.equal(aqi.calcNo2Aqi(53), 50);
  assert.equal(aqi.calcNo2Aqi(54), 51);
  assert.equal(aqi.calcNo2Aqi(100), 100);
  // Synthetic station C: PM2.5 13.2 gives 59, NO2 14 ppb gives 13.
  assert.equal(aqi.calcNo2Aqi(14), 13);
});

test("AQI sub-indices are monotonic over a wide concentration range", () => {
  let prev = -1;
  for (let c = 0; c <= 600; c += 0.5) {
    const v = aqi.calcPm25Aqi(c);
    assert.ok(v >= prev, "non-monotonic at " + c);
    prev = v;
  }
  assert.ok(prev <= aqi.MAX_AQI);
});

test("non-finite, negative and out-of-range inputs return null, not NaN", () => {
  for (const bad of [NaN, Infinity, -Infinity, -1, "12", null, undefined, 10001]) {
    assert.equal(aqi.calcPm25Aqi(bad), null, String(bad));
    assert.equal(aqi.calcO3Aqi(bad), null, String(bad));
    assert.equal(aqi.calcPm10Aqi(bad), null, String(bad));
    assert.equal(aqi.calcNo2Aqi(bad), null, String(bad));
  }
  assert.equal(aqi.piecewiseAqi(20, aqi.PM25_BREAKPOINTS, 1), aqi.calcPm25Aqi(20));
  assert.equal(aqi.piecewiseAqi(20, []), null);
});

test("AQI tiers cover all six EPA categories", () => {
  assert.equal(aqi.aqiTier(25).label, "Good");
  assert.equal(aqi.aqiTier(75).label, "Moderate");
  assert.equal(aqi.aqiTier(125).label, "Unhealthy for Sensitive Groups");
  assert.equal(aqi.aqiTier(175).label, "Unhealthy");
  assert.equal(aqi.aqiTier(250).label, "Very Unhealthy");
  assert.equal(aqi.aqiTier(400).label, "Hazardous");
  assert.equal(aqi.aqiTier(NaN).label, "Unavailable");
  for (const tier of [0, 50, 100, 150, 200, 300, 500].map(aqi.aqiTier)) {
    assert.ok(/^#[0-9a-f]{6}$/.test(tier.color));
    assert.ok(!/clinical|avoid|limit|should/i.test(tier.guidance));
  }
});

test("composite AQI is the maximum sub-index and names its driver", () => {
  const st = aqi.STATIONS[0];
  const c = aqi.compositeAqi(st);
  const subs = Object.values(c.sub);
  assert.equal(c.value, Math.max(...subs));
  assert.equal(c.sub[c.driver], c.value);
  assert.equal(c.sub["PM2.5"], aqi.calcPm25Aqi(st.pm25));
  assert.equal(c.sub["O3"], aqi.calcO3Aqi(st.o3_ppb));
  assert.equal(c.driver, "O3");
  // A single pollutant raised above the others must become the driver.
  const custom = aqi.compositeAqi({ ...st, pm25: 300 });
  assert.equal(custom.driver, "PM2.5");
  assert.equal(custom.value, aqi.calcPm25Aqi(300));
  assert.equal(custom.value, 449);
});

test("composite AQI degrades gracefully when all sub-indices are invalid", () => {
  const c = aqi.compositeAqi({ pm25: NaN, pm10: NaN, o3_ppb: NaN, no2_ppb: NaN });
  assert.equal(c.value, null);
  assert.equal(c.driver, "none");
});

test("inhaled dose is concentration times duration times ventilation times penetration", () => {
  assert.equal(aqi.inhaledDose(10, 2, 1.8, 1), 36);
  assert.equal(aqi.inhaledDose(10, 2, 1.8, 0.5), 18);
  assert.equal(aqi.inhaledDose(10, 0, 1.8, 1), 0);
  assert.ok(Math.abs(aqi.inhaledDose(18.4, 2, 1.8, 0.1) - 6.624) < 1e-9);
});

test("inhaled dose rejects non-finite and out-of-range inputs", () => {
  for (const bad of [NaN, Infinity, -1, 10001, "2", null]) {
    assert.equal(aqi.inhaledDose(10, bad, 1.8, 1), null, String(bad));
  }
  assert.equal(aqi.inhaledDose(10, 2, NaN, 1), null);
  assert.equal(aqi.inhaledDose(10, 2, 1.8, Infinity), null);
});

test("penetration is a fraction bounded inclusively by zero and one", () => {
  assert.equal(aqi.inhaledDose(10, 2, 1.8, 0), 0);
  assert.equal(aqi.inhaledDose(10, 2, 1.8, 1), 36);
  for (const bad of [-0.001, 1 + Number.EPSILON, 1.001, 2, 10000, NaN, Infinity, "0.5", null, undefined]) {
    assert.equal(aqi.inhaledDose(10, 2, 1.8, bad), null, String(bad));
  }
});

test("telemetry packet declares its synthetic origin and has no personal fields", () => {
  const p = aqi.buildTelemetryPacket(aqi.STATIONS[1]);
  assert.equal(p.source, "synthetic fixture");
  assert.equal(p.clinical_use, false);
  assert.equal(p.epa_feed, false);
  assert.equal(p.curve_hours, 96);
  assert.equal(p.composite_aqi, aqi.compositeAqi(aqi.STATIONS[1]).value);
  assert.equal(p.dominant_pollutant, aqi.compositeAqi(aqi.STATIONS[1]).driver);
  assert.equal(p.curve_peak_aqi, Math.max(...aqi.STATIONS[1].curve));
  const keys = Object.keys(p).join(",");
  assert.ok(!/name|person|patient|email|phone|address|location|gps/i.test(keys));
});

test("setStation falls back to the first fixture for unknown ids", () => {
  assert.equal(aqi.setStation("C35").id, "C35");
  assert.equal(aqi.setStation("does-not-exist").id, "C8");
  assert.equal(aqi.getStation().id, "C8");
});

test("clamp and finiteInRange are exact at their boundaries", () => {
  assert.equal(aqi.clamp(5, 0, 3), 3);
  assert.equal(aqi.clamp(-5, 0, 3), 0);
  assert.equal(aqi.clamp(2, 0, 3), 2);
  assert.equal(aqi.finiteInRange(1, 0, 2), true);
  assert.equal(aqi.finiteInRange(0, 0, 2), true);
  assert.equal(aqi.finiteInRange(NaN, 0, 2), false);
  assert.equal(aqi.finiteInRange(Infinity, 0, 2), false);
  assert.equal(aqi.finiteInRange("1", 0, 2), false);
});


test("hazardous bands match the published particulate breakpoints", () => {
  assert.deepEqual(aqi.PM25_BREAKPOINTS.at(-1), [225.5, 325.4, 301, 500]);
  assert.deepEqual(aqi.PM10_BREAKPOINTS.at(-1), [425, 604, 301, 500]);
  assert.equal(aqi.calcPm25Aqi(300), 449);
  assert.equal(aqi.calcPm10Aqi(504), 389);
  assert.equal(aqi.calcO3Aqi(200.9), 300);
  assert.equal(aqi.calcO3Aqi(201), null);
  assert.equal(aqi.compositeAqi(null).value, null);
  assert.equal(aqi.piecewiseAqi(5, [[0, 0, 0, 50]]), null);
});
