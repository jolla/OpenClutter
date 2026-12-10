"use strict";

const test = require("node:test");
const assert = require("node:assert");
const R = require("../netlify/lib/rooftop-units");
const materials = require("../netlify/lib/materials");
const exportMode = require("../netlify/lib/export-mode");

const LAT = 34.087;
const LON = -84.268;
const M_LAT = 110540;
const M_LON = 111320 * Math.cos((LAT * Math.PI) / 180);
const MR = 20037508.342789244;

function merc(lon, lat) {
  return [(lon * MR) / 180, (Math.log(Math.tan(((90 + lat) * Math.PI) / 360)) / (Math.PI / 180)) * (MR / 180)];
}

/** A 60 x 40 m flat roof at z 345 with units drawn by `boxes` ([x0,y0,x1,y1,h,cls] in metres). */
function roofScene(boxes, opts) {
  const o = opts || {};
  const frame = { west: LON - 0.001, south: LAT - 0.001, east: LON + 0.001, north: LAT + 0.001 };
  const sw = merc(frame.west, frame.south);
  const fine = R.makeFineRaster(frame, sw[0], sw[1]);
  const ring = [
    [LON, LAT],
    [LON + 60 / M_LON, LAT],
    [LON + 60 / M_LON, LAT + 40 / M_LAT],
    [LON, LAT + 40 / M_LAT],
    [LON, LAT],
  ];
  for (let x = 0.25; x < 60; x += 0.5) {
    for (let y = 0.25; y < 40; y += 0.5) {
      let z = 345 + (o.pitch ? y * 0.4 : 0);
      let cls = o.roofCls || 6;
      for (const b of boxes) {
        if (x >= b[0] && x < b[2] && y >= b[1] && y < b[3]) {
          z += b[4];
          if (b[5]) cls = b[5];
        }
      }
      const xy = merc(LON + x / M_LON, LAT + y / M_LAT);
      R.fineIngest(fine, xy[0], xy[1], z, cls, 1, 1);
    }
  }
  return { fine, ring };
}

test("rooftop units: a 4 x 3 m box 2 m above a flat roof is found once with its height", () => {
  const { fine, ring } = roofScene([[20, 15, 24, 18, 2]]);
  const got = R.detectRooftopUnits(fine, [ring]);
  assert.strictEqual(got.units.length, 1);
  assert.ok(Math.abs(got.units[0].heightM - 2) < 0.15);
  assert.ok(got.units[0].areaM2 >= 9 && got.units[0].areaM2 <= 16);
});

test("rooftop units: a box against the roof edge is a roof step, not a unit", () => {
  const { fine, ring } = roofScene([[0, 15, 4, 20, 3]]);
  assert.strictEqual(R.detectRooftopUnits(fine, [ring]).units.length, 0);
});

test("rooftop units: a pitched roof is not read", () => {
  const { fine, ring } = roofScene([[20, 15, 24, 18, 2]], { pitch: true });
  const got = R.detectRooftopUnits(fine, [ring]);
  assert.strictEqual(got.units.length, 0);
  assert.strictEqual(got.stats.notFlat, 1);
});

test("rooftop units: unclassified returns are ignored on a roof the survey classes as building", () => {
  const { fine, ring } = roofScene([[20, 15, 24, 18, 2, 1]]);
  assert.strictEqual(R.detectRooftopUnits(fine, [ring]).units.length, 0);
  const plain = roofScene([[20, 15, 24, 18, 2]], { roofCls: 1 });
  assert.strictEqual(R.detectRooftopUnits(plain.fine, [plain.ring]).units.length, 1);
});

test("rooftop units: vegetation first returns blank the cell", () => {
  const { fine, ring } = roofScene([[20, 15, 24, 18, 2]]);
  for (let x = 20.25; x < 24; x += 0.5) {
    for (let y = 15.25; y < 18; y += 0.5) {
      const xy = merc(LON + x / M_LON, LAT + y / M_LAT);
      R.fineIngest(fine, xy[0], xy[1], 350, 5, 1, 2);
    }
  }
  assert.strictEqual(R.detectRooftopUnits(fine, [ring]).units.length, 0);
});

test("rooftop units: material is a lifted metal box that may be under 2 m thick", () => {
  const base = materials.outdoorMaterial("rtu", 1.4);
  assert.strictEqual(base.name, "Rooftop unit 1.4");
  assert.strictEqual(base.rf_properties.attenuation_per_m, 9);
  const lifted = materials.liftedOutdoorMaterial(base, 19.6);
  assert.strictEqual(lifted.name, "Rooftop unit 1.4 @ 19.6");
  assert.strictEqual(lifted.bottom_height, 19.6);
  assert.strictEqual(lifted.top_height, 21);
  assert.deepStrictEqual(materials.canonicalAreaMaterial(lifted), lifted);
  assert.strictEqual(materials.outdoorMaterial("rtu", 0.6), null);
});

test("rooftop units: dev hosts only, and off by request or variable", () => {
  assert.strictEqual(exportMode.rooftopUnitsWanted(false, {}), false);
  assert.strictEqual(exportMode.rooftopUnitsWanted(true, {}), true);
  assert.strictEqual(exportMode.rooftopUnitsWanted(true, { rooftopUnits: false }), false);
  process.env.OC_ROOFTOP_UNITS = "0";
  try {
    assert.strictEqual(exportMode.rooftopUnitsWanted(true, {}), false);
  } finally {
    delete process.env.OC_ROOFTOP_UNITS;
  }
});
