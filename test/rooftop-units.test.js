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
    [LON + (o.outlineEast || 60) / M_LON, LAT],
    [LON + (o.outlineEast || 60) / M_LON, LAT + 40 / M_LAT],
    [LON, LAT + 40 / M_LAT],
    [LON, LAT],
  ];
  for (let x = 0.25; x < 60; x += 0.5) {
    for (let y = 0.25; y < 40; y += 0.5) {
      let z = 345 + (o.pitch ? y * 0.4 : 0);
      let cls = o.roofCls || 6;
      // Past the outline: more roof (the outline is wrong) or the ground (a real edge).
      if (o.outlineEast && x >= o.outlineEast && o.groundBeyond) {
        z = 335;
        cls = 2;
      }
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

test("rooftop units: a unit beside a cluster of vegetation-only cells at unit height is left out", () => {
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
  const units = [
    [20, 15, 24, 18],
    [40, 24, 44, 27],
  ];
  // A tree canopy just north of the second unit, with no roof returns under it.
  const canopy = (x, y) => x >= 39 && x < 45 && y >= 28 && y < 31;
  for (let x = 0.25; x < 60; x += 0.5) {
    for (let y = 0.25; y < 40; y += 0.5) {
      const xy = merc(LON + x / M_LON, LAT + y / M_LAT);
      if (canopy(x, y)) {
        R.fineIngest(fine, xy[0], xy[1], 347.5, 5, 1, 2);
        continue;
      }
      let z = 345;
      for (const b of units) if (x >= b[0] && x < b[2] && y >= b[1] && y < b[3]) z += 2;
      R.fineIngest(fine, xy[0], xy[1], z, 6, 1, 1);
    }
  }
  const got = R.detectRooftopUnits(fine, [ring]);
  assert.strictEqual(got.units.length, 1);
  assert.strictEqual(got.stats.treeShade, 1);
  const cx = got.units[0].ring.reduce((s, p) => s + p[0], 0) / got.units[0].ring.length;
  assert.ok(cx < LON + 30 / M_LON);
});

test("rooftop units: OpenIntent and the clipboard both carry the unit lifted onto the exported roof (dev flag)", () => {
  const { buildClutter } = require("../netlify/lib/pipeline");
  const { geoFrame } = require("../netlify/lib/geo-frame");
  const frame = geoFrame({ west: LON - 0.0006, south: LAT - 0.0005, east: LON + 0.0006, north: LAT + 0.0005 });
  const ring = [
    [LON, LAT],
    [LON + 60 / M_LON, LAT],
    [LON + 60 / M_LON, LAT + 40 / M_LAT],
    [LON, LAT + 40 / M_LAT],
    [LON, LAT],
  ];
  const sw = merc(frame.west, frame.south);
  const fine = R.makeFineRaster(frame, sw[0], sw[1]);
  for (let x = 0.25; x < 60; x += 0.5) {
    for (let y = 0.25; y < 40; y += 0.5) {
      const on = x >= 20 && x < 26 && y >= 15 && y < 19;
      const xy = merc(LON + x / M_LON, LAT + y / M_LAT);
      R.fineIngest(fine, xy[0], xy[1], on ? 347 : 345, 6, 1, 1);
    }
  }
  const gj = {
    type: "FeatureCollection",
    features: [{ type: "Feature", properties: { height: 9 }, geometry: { type: "Polygon", coordinates: [ring] } }],
  };
  const run = () =>
    buildClutter({
      frame,
      footprintsGeojson: gj,
      treePoints: [],
      name: "Roof test",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      roofFine: fine,
    });
  exportMode.setRooftopUnits(false);
  const off = run();
  const rtuNames = (b) => b.openintent.floorplans[0].attenuation_areas.filter((a) => /^Rooftop unit /.test(a.area_material.name));
  assert.strictEqual(rtuNames(off).length, 0);
  assert.strictEqual(off.clipboard.attenuatingZoneTypes.filter((t) => /^rtu-/.test(t.id)).length, 0);

  exportMode.setRooftopUnits(true);
  try {
    const on = run();
    const areas = rtuNames(on);
    assert.strictEqual(areas.length, 1);
    const m = areas[0].area_material;
    assert.strictEqual(m.rf_properties.attenuation_per_m, 9);
    assert.ok(m.bottom_height > 2);
    assert.ok(Math.abs(m.top_height - m.bottom_height - 2) < 0.15);
    const roofs = on.openintent.floorplans[0].attenuation_areas.filter((a) => /^Building/.test(a.area_material.name));
    assert.ok(roofs.some((a) => Math.abs(a.area_material.top_height - m.bottom_height) < 0.05));
    const types = on.clipboard.attenuatingZoneTypes.filter((t) => /^rtu-/.test(t.id));
    assert.strictEqual(types.length, 1);
    assert.strictEqual(types[0].name, m.name);
    assert.strictEqual(types[0].bottomEdge, m.bottom_height);
    assert.strictEqual(types[0].topEdge, m.top_height);
    assert.strictEqual(types[0].attenuationDbPerMeter, 9);
    const zones = on.clipboard.attenuatingZones.filter((z) => z.typeId === types[0].id);
    assert.strictEqual(zones.length, 1);
    assert.ok(zones[0].area.coordinates[0].length >= 4);
    assert.strictEqual(on.stats.rooftopUnits, 1);
  } finally {
    exportMode.setRooftopUnits(false);
  }
});

test("rooftop units: three or more small elongated boxes of one height in a line (a seam or pipe run) are dropped", () => {
  const row = (xs) => xs.map((x) => [x, 19, x + 6, 21, 2.3]);
  const four = roofScene(row([4, 16, 28, 40]));
  const got4 = R.detectRooftopUnits(four.fine, [four.ring]);
  assert.strictEqual(got4.units.length, 0);
  assert.strictEqual(got4.stats.stringed, 4);
  // Two in a line are kept.
  const two = roofScene(row([4, 16]));
  assert.strictEqual(R.detectRooftopUnits(two.fine, [two.ring]).units.length, 2);
  // A row of squarish cabinets is a row of units, not a seam.
  const squares = roofScene([6, 16, 26, 36].map((x) => [x, 18, x + 3, 21, 2.3]));
  assert.strictEqual(R.detectRooftopUnits(squares.fine, [squares.ring]).units.length, 4);
  // Three in a line but at different heights are kept.
  const mixed = roofScene([[4, 19, 10, 21, 2.3], [16, 19, 22, 21, 3.4], [28, 19, 34, 21, 1.5]]);
  assert.strictEqual(R.detectRooftopUnits(mixed.fine, [mixed.ring]).units.length, 3);
});

test("rooftop units: a box whose outline side has more roof beyond it (wrong outline, roof seam) is dropped; a real roof edge keeps it", () => {
  const box = [[46, 15, 49, 18, 2]];
  const seam = roofScene(box, { outlineEast: 53 });
  const gs = R.detectRooftopUnits(seam.fine, [seam.ring]);
  assert.strictEqual(gs.units.length, 0);
  assert.strictEqual(gs.stats.seam, 1);
  const edge = roofScene(box, { outlineEast: 53, groundBeyond: true });
  assert.strictEqual(R.detectRooftopUnits(edge.fine, [edge.ring]).units.length, 1);
});

test("rooftop lidar read: only deeper tiles under a building box are wanted, the host guard and missing plan skip it", async () => {
  const usgs = require("../netlify/lib/usgs-lidar");
  const { fine } = roofScene([]);
  const mk = (box, d) => ({ key: d + "-0-0-0", count: 100, d, box });
  const a = merc(LON, LAT);
  const near = [a[0] - 5, a[1] - 5, 0, a[0] + 50, a[1] + 50, 1, 5];
  const far = [a[0] + 5000, a[1] + 5000, 0, a[0] + 5100, a[1] + 5100, 1, 5];
  const grid = { fine };
  Object.defineProperty(grid, "rooftopRead", {
    value: { project: "X", deeper: [mk(near, 5), mk(far, 5)], fetchImpl: async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }) },
    enumerable: false,
    writable: true,
  });
  const box = [[LON, LAT, LON + 50 / M_LON, LAT + 50 / M_LAT]];
  const none = await usgs.readRooftopTiles({ fine }, box, {});
  assert.strictEqual(none.skipped, "none");
  const prev = process.env.OPENCLUTTER_LOW_MEMORY;
  process.env.OPENCLUTTER_LOW_MEMORY = "1";
  try {
    const low = await usgs.readRooftopTiles(grid, box, {});
    assert.strictEqual(low.skipped, "low-memory");
  } finally {
    if (prev === undefined) delete process.env.OPENCLUTTER_LOW_MEMORY;
    else process.env.OPENCLUTTER_LOW_MEMORY = prev;
  }
  process.env.OPENCLUTTER_LOW_MEMORY = "0";
  try {
    const got = await usgs.readRooftopTiles(grid, box, { maxMs: 2000 });
    assert.strictEqual(got.wanted, 1);
    assert.strictEqual(got.tiles, 0);
  } finally {
    if (prev === undefined) delete process.env.OPENCLUTTER_LOW_MEMORY;
    else process.env.OPENCLUTTER_LOW_MEMORY = prev;
  }
});
