"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
require("../js/aqi-telemetry.js");
const aqi = globalThis.AirCastAQI;

// ------------------------------------------------------- EPA 2024 PM2.5
// Updated 2024 NAAQS table: Good now ends at 9.0 ug/m3 (was 12.0).
const PM25_TABLE = [
  [0.0, 0], [4.5, 25], [9.0, 50],
  [9.1, 51], [12.0, 56], [21.0, 73], [35.4, 100],
  [35.5, 101], [45.0, 124], [55.4, 150],
  [55.5, 151], [100.0, 182], [125.4, 200],
  [125.5, 201], [200.0, 275], [225.4, 300],
  [225.5, 301], [275.0, 400], [325.4, 500],
];
for (const [conc, want] of PM25_TABLE) {
  test("PM2.5 " + conc + " ug/m3 gives AQI " + want, () => {
    assert.equal(aqi.calcPm25Aqi(conc), want);
  });
}
test("PM2.5 truncates to 0.1 ug/m3 before choosing a band", () => {
  assert.equal(aqi.calcPm25Aqi(9.09), 50);
  assert.equal(aqi.calcPm25Aqi(35.49), 100);
  assert.equal(aqi.calcPm25Aqi(12.09), aqi.calcPm25Aqi(12.0));
});
test("PM2.5 above the table saturates at 500; non-finite and negative are null", () => {
  assert.equal(aqi.calcPm25Aqi(325.5), 500);
  assert.equal(aqi.calcPm25Aqi(NaN), null);
  assert.equal(aqi.calcPm25Aqi(-1), null);
  assert.equal(aqi.calcPm25Aqi("12"), null);
});

// ------------------------------------------------------- PM10
const PM10_TABLE = [
  [0, 0], [27, 25], [54, 50],
  [55, 51], [154, 100],
  [155, 101], [254, 150],
  [255, 151], [354, 200],
  [355, 201], [424, 300],
  [425, 301], [604, 500],
];
for (const [conc, want] of PM10_TABLE) {
  test("PM10 " + conc + " ug/m3 gives AQI " + want, () => {
    assert.equal(aqi.calcPm10Aqi(conc), want);
  });
}
test("PM10 above the table saturates at 500", () => {
  assert.equal(aqi.calcPm10Aqi(605), 500);
});

// ------------------------------------------------------- O3 8-hour
const O3_TABLE = [
  [0, 0], [27, 25], [54, 50],
  [55, 51], [70, 100],
  [71, 101], [85, 150],
  [86, 151], [105, 200],
  [106, 201], [200, 300],
];
for (const [ppb, want] of O3_TABLE) {
  test("O3 " + ppb + " ppb gives AQI " + want, () => {
    assert.equal(aqi.calcO3Aqi(ppb), want);
  });
}
test("O3 beyond 200 ppb (8 h) is off-scale and returns null", () => {
  assert.equal(aqi.calcO3Aqi(201), null);
});
test("O3 truncates to integer ppb before interpolation", () => {
  assert.equal(aqi.calcO3Aqi(70.9), 100);
  assert.equal(aqi.calcO3Aqi(54.9), 50);
});

// ------------------------------------------------------- NO2 1-hour
const NO2_TABLE = [
  [0, 0], [53, 50],
  [54, 51], [100, 100],
  [101, 101], [360, 150],
  [361, 151], [649, 200],
  [650, 201], [1249, 300],
  [1250, 301], [1649, 400],
  [1650, 401], [2049, 500],
];
for (const [ppb, want] of NO2_TABLE) {
  test("NO2 " + ppb + " ppb gives AQI " + want, () => {
    assert.equal(aqi.calcNo2Aqi(ppb), want);
  });
}
test("NO2 above the table saturates at 500", () => {
  assert.equal(aqi.calcNo2Aqi(2050), 500);
});

// ------------------------------------------------------- CO 8-hour (new)
const CO_TABLE = [
  [0.0, 0], [2.0, 23], [4.4, 50],
  [4.5, 51], [7.0, 76], [9.4, 100],
  [9.5, 101], [12.4, 150],
  [12.5, 151], [15.4, 200],
  [15.5, 201], [30.4, 300],
  [30.5, 301], [40.4, 400],
  [40.5, 401], [50.4, 500],
];
for (const [ppm, want] of CO_TABLE) {
  test("CO " + ppm + " ppm gives AQI " + want, () => {
    assert.equal(aqi.calcCoAqi(ppm), want);
  });
}
test("CO above the table saturates at 500; non-finite and negative are null", () => {
  assert.equal(aqi.calcCoAqi(50.5), 500);
  assert.equal(aqi.calcCoAqi(NaN), null);
  assert.equal(aqi.calcCoAqi(-0.1), null);
});
test("CO truncates to 0.1 ppm before interpolation", () => {
  assert.equal(aqi.calcCoAqi(4.49), 50);
  assert.equal(aqi.calcCoAqi(9.49), 100);
});

// ------------------------------------------------------- shared mechanics
test("every pollutant calc returns null for the same invalid inputs", () => {
  const bad = [NaN, Infinity, -Infinity, -0.5, "12", null, undefined];
  for (const fn of [aqi.calcPm25Aqi, aqi.calcPm10Aqi, aqi.calcO3Aqi, aqi.calcNo2Aqi, aqi.calcCoAqi]) {
    for (const v of bad) assert.equal(fn(v), null, fn.name + "(" + v + ")");
  }
});
test("all breakpoint tables are gap-free, monotonic and top out correctly", () => {
  for (const [table, top] of [[aqi.PM25_BREAKPOINTS, 500], [aqi.PM10_BREAKPOINTS, 500],
                              [aqi.O3_BREAKPOINTS, 300], [aqi.NO2_BREAKPOINTS, 500],
                              [aqi.CO_BREAKPOINTS, 500]]) {
    for (let i = 1; i < table.length; i++) {
      assert.ok(table[i][0] > table[i - 1][1], "concentration gap at row " + i);
      assert.ok(table[i][2] > table[i - 1][3], "index overlap at row " + i);
    }
    assert.equal(table.at(-1)[3], top);
  }
});
test("piecewiseAqi interpolates linearly inside a band", () => {
  // Midpoint of the PM2.5 9.1 to 35.4 band should sit midway between 51 and 100.
  const mid = aqi.calcPm25Aqi((9.1 + 35.4) / 2);
  assert.ok(mid > 51 && mid < 100);
  assert.equal(mid, Math.round(51 + ((22.2 - 9.1) / (35.4 - 9.1)) * 49));
});

// ------------------------------------------------------- composite + guidance
test("composite includes all five pollutants and picks the maximum", () => {
  const st = { id: "X", pm25: 20, pm10: 300, o3_ppb: 60, no2_ppb: 40, co_ppm: 5 };
  const comp = aqi.compositeAqi(st);
  assert.deepEqual(Object.keys(comp.sub).sort(), ["CO", "NO2", "O3", "PM10", "PM2.5"].sort());
  assert.equal(comp.driver, "PM10");
  assert.equal(comp.value, aqi.calcPm10Aqi(300));
});
test("CO can drive the composite when it has the highest sub-index", () => {
  const st = { id: "X", pm25: 5, pm10: 30, o3_ppb: 40, no2_ppb: 30, co_ppm: 20 };
  const comp = aqi.compositeAqi(st);
  assert.equal(comp.driver, "CO");
  assert.equal(comp.value, aqi.calcCoAqi(20));
});
test("a null sub-index cannot drive the composite", () => {
  // O3 above 200 ppb and a negative CO both yield null; the maximum falls to
  // the finite sub-indices instead of treating saturation as missing data.
  const st = { id: "X", pm25: 5, pm10: 30, o3_ppb: 300, no2_ppb: 30, co_ppm: -1 };
  const comp = aqi.compositeAqi(st);
  assert.equal(comp.driver, "PM2.5");
  assert.equal(comp.value, 28);
  assert.equal(comp.sub.O3, null);
  assert.equal(comp.sub.CO, null);
});
test("every fixture station produces a finite composite with a CO value", () => {
  for (const s of aqi.STATIONS) {
    const comp = aqi.compositeAqi(s);
    assert.ok(Number.isFinite(comp.value), s.id);
    assert.ok(Number.isFinite(comp.sub.CO), s.id + " CO");
    assert.ok(Number.isFinite(s.co_ppm) && s.co_ppm > 0, s.id + " co_ppm");
  }
});
test("telemetry packet now carries co_ppm and stays synthetic-labelled", () => {
  const p = aqi.buildTelemetryPacket(aqi.STATIONS[0]);
  assert.equal(p.co_ppm, aqi.STATIONS[0].co_ppm);
  assert.equal(p.clinical_use, false);
  assert.equal(p.epa_feed, false);
  assert.equal(p.source, "synthetic fixture");
});

const CAUTION_CASES = [
  [25, "Air quality is satisfactory", "good band"],
  [75, "Unusually sensitive people", "moderate band"],
  [120, "should reduce prolonged or heavy exertion", "USG band"],
  [175, "should avoid prolonged or heavy exertion", "unhealthy band"],
  [250, "avoid all physical activity outdoors", "very unhealthy band"],
  [400, "Everyone should avoid all physical activity outdoors", "hazardous band"],
];
for (const [value, fragment, label] of CAUTION_CASES) {
  test("cautionary statement at AQI " + value + " is the " + label + " wording", () => {
    const s = aqi.cautionaryStatement(value);
    assert.ok(s.includes(fragment), s);
  });
}
test("cautionary statement reports non-finite AQI explicitly", () => {
  assert.match(aqi.cautionaryStatement(null), /not a finite number/);
  assert.match(aqi.cautionaryStatement(NaN), /not a finite number/);
  assert.match(aqi.cautionaryStatement("high"), /not a finite number/);
});
test("sensitive groups appear only above AQI 100", () => {
  assert.equal(aqi.sensitiveGroups(50).length, 0);
  assert.equal(aqi.sensitiveGroups(100).length, 0);
  assert.ok(aqi.sensitiveGroups(101).length >= 2);
  assert.ok(aqi.sensitiveGroups(300).length >= 2);
});
test("sensitive group list names the standard populations", () => {
  const g = aqi.sensitiveGroups(150).join(" ").toLowerCase();
  assert.match(g, /heart or lung/);
  assert.match(g, /older adults/);
  assert.match(g, /children/);
});

// ------------------------------------------------------- calculator API
test("calcSubIndex returns aqi, tier and cautionary for each pollutant", () => {
  const r = aqi.calcSubIndex("PM2.5", 12.0);
  assert.equal(r.aqi, 56);
  assert.equal(r.tier.label, "Moderate");
  assert.ok(r.cautionary.includes("Unusually sensitive"));
  const co = aqi.calcSubIndex("CO", 9.5);
  assert.equal(co.aqi, 101);
  assert.equal(co.tier.label, "Unhealthy for Sensitive Groups");
});
test("calcSubIndex rejects unknown pollutants and bad concentrations", () => {
  assert.equal(aqi.calcSubIndex("SO2", 10).aqi, null);
  assert.equal(aqi.calcSubIndex("PM2.5", -1).aqi, null);
  assert.equal(aqi.calcSubIndex("PM2.5", NaN).aqi, null);
  assert.equal(aqi.calcSubIndex("PM2.5", 99999).aqi, null);
});
test("CALC_POLLUTANTS lists exactly the five supported pollutants", () => {
  assert.deepEqual([...aqi.CALC_POLLUTANTS].sort(), ["CO", "NO2", "O3", "PM10", "PM2.5"].sort());
  assert.equal(Object.isFrozen(aqi.CALC_POLLUTANTS), true);
});
