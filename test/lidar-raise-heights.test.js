"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { gridFromPoints, raiseShortHeights, raisedHeightForRing } = require("../netlify/lib/usgs-lidar");
const exportMode = require("../netlify/lib/export-mode");

const LON0 = -84.27;
const LAT0 = 34.085;
const MX = 111320 * Math.cos((LAT0 * Math.PI) / 180);
const MY = 110540;
const frame = { west: LON0 - 0.001, south: LAT0 - 0.001, east: LON0 + 0.001, north: LAT0 + 0.001 };

function ll(x, y) {
  return [LON0 + x / MX, LAT0 + y / MY];
}

function rect(x0, y0, x1, y1) {
  return [ll(x0, y0), ll(x1, y0), ll(x1, y1), ll(x0, y1), ll(x0, y0)];
}

function building(ring, height, heightSource) {
  return { type: "Feature", properties: { height, heightSource }, geometry: { type: "Polygon", coordinates: [ring] } };
}

/** Ground every 2 m (sloping 0.5 m per 10 m in x), roof returns inside the box. */
function makeGrid(box, roofOf) {
  const pts = [];
  for (let x = -60; x <= 60; x += 2) {
    for (let y = -40; y <= 40; y += 2) {
      const [lon, lat] = ll(x, y);
      const g = 340 + 0.05 * x;
      const inside = x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3];
      if (!inside) {
        pts.push({ lon, lat, z: g, cls: 2, ret: 1, nret: 1 });
        continue;
      }
      const r = roofOf(x, y);
      if (r) pts.push({ lon, lat, z: r.z, cls: r.cls, ret: 1, nret: 1 });
    }
  }
  return gridFromPoints(pts, frame, { spacingM: 2 });
}

const BOX = [-20, -10, 20, 10];
const RING = rect(-20, -10, 20, 10);
const flatRoof = () => ({ z: 349.8, cls: 6 });

describe("lidar raise of too-short source heights", () => {
  it("raises a stock Two Floor height to the level lidar roof above its low ground", () => {
    const grid = makeGrid(BOX, flatRoof);
    const out = raiseShortHeights([building(RING, 7.62, "osm")], grid);
    assert.equal(out.raised, 1);
    const p = out.features[0].properties;
    // low ground under the wing is about 339 (340 - 0.05 * 20); roof 349.8
    assert.ok(p.height >= 10 && p.height <= 11.5, "raised height " + p.height);
    assert.equal(p.heightSource, "usgs-lidar");
    assert.equal(p.heightRaised, true);
    assert.equal(p.heightWas, 7.62);
    assert.equal(out.changes[0].from, 7.62);
  });

  it("raises an overture-floors height and a height-less building too", () => {
    const grid = makeGrid(BOX, flatRoof);
    const out = raiseShortHeights([building(RING, 7.62, "overture-floors"), building(RING, 0, "")], grid);
    assert.equal(out.raised, 2);
  });

  it("keeps a measured model height, a lidar height and a taller source", () => {
    const grid = makeGrid(BOX, flatRoof);
    const list = [building(RING, 7.62, "usgs-lidar"), building(RING, 7.62, "warehouse"), building(RING, 14, "osm")];
    assert.equal(raiseShortHeights(list, grid).raised, 0);
  });

  it("raises a modelled (overture, ms-global) height only on a bigger gap and a flatter roof", () => {
    const grid = makeGrid(BOX, flatRoof);
    const out = raiseShortHeights([building(RING, 7.62, "overture"), building(RING, 7.62, "ms-global"), building(RING, 9.0, "overture")], grid);
    assert.deepEqual(out.changes.map((c) => c.index), [0, 1]);
    const wavy = makeGrid(BOX, (x) => ({ z: 349.8 + (x % 4 === 0 ? 0.5 : -0.5), cls: 6 }));
    assert.equal(raiseShortHeights([building(RING, 7.62, "overture")], wavy).raised, 0);
    assert.equal(raiseShortHeights([building(RING, 7.62, "osm")], wavy).raised, 1);
  });

  it("raises a big multi-tier roof to its dominant tier, not to the taller core or equipment", () => {
    // 60 x 40 m: 70% of the roof at 349.8, a core 2.7 m higher on the rest.
    const big = rect(-30, -20, 30, 20);
    const tiers = makeGrid([-30, -20, 30, 20], (x, y) => ({ z: x > 12 ? 352.5 : 349.8, cls: 6 }));
    const out = raiseShortHeights([building(big, 7.62, "osm")], tiers);
    assert.equal(out.raised, 1);
    assert.ok(out.features[0].properties.height >= 10 && out.features[0].properties.height < 12.5, "tier height " + out.features[0].properties.height);
    // Three tiers of about a third each: no dominant tier, no raise.
    const half = makeGrid([-30, -20, 30, 20], (x) => ({ z: x > 10 ? 356 : x > -10 ? 352.5 : 349.8, cls: 6 }));
    assert.equal(raiseShortHeights([building(big, 7.62, "osm")], half).raised, 0);
    // A tower inside the outline (more than 10% of the returns 4 m or more above a tier that is not the top quarter) is not one roof.
    const tower = makeGrid([-30, -20, 30, 20], (x) => ({ z: x > 6 ? 372 : 349.8, cls: 6 }));
    assert.equal(raiseShortHeights([building(big, 7.62, "osm")], tower).raised, 0);
    // A small multi-tier roof keeps the single-level rule.
    const small = makeGrid(BOX, (x) => ({ z: x > 0 ? 356 : 349.8, cls: 6 }));
    assert.equal(raiseShortHeights([building(RING, 7.62, "osm")], small).raised, 0);
    // A scattered roof (contaminated by trees and neighbours) has no dominant band.
    const noisy = makeGrid([-30, -20, 30, 20], (x, y) => ({ z: 340 + ((x * 7 + y * 13) % 17), cls: 6 }));
    assert.equal(raiseShortHeights([building(big, 7.62, "osm")], noisy).raised, 0);
    // The tier path keeps the building-class check.
    const trees = makeGrid([-30, -20, 30, 20], (x, y) => ({ z: x > 12 ? 356 : 349.8, cls: (x + y) % 3 === 0 ? 5 : 6 }));
    assert.equal(raiseShortHeights([building(big, 7.62, "osm")], trees).raised, 0);
  });

  it("keeps the height when the gap is under 1.5 m", () => {
    const grid = makeGrid(BOX, flatRoof);
    assert.equal(raiseShortHeights([building(RING, 9.6, "osm")], grid).raised, 0);
  });

  it("keeps the height when the roof is not level (a gabled roof reads as a spread)", () => {
    const grid = makeGrid(BOX, (x) => ({ z: 346 + (20 - Math.abs(x)) * 0.35, cls: 6 }));
    assert.equal(raiseShortHeights([building(RING, 5, "osm")], grid).raised, 0);
  });

  it("keeps the height when the returns are mostly vegetation, or sparse", () => {
    const veg = makeGrid(BOX, (x, y) => ({ z: 349.8, cls: (x + y) % 4 === 0 ? 6 : 5 }));
    assert.equal(raiseShortHeights([building(RING, 7.62, "osm")], veg).raised, 0);
    const sparse = makeGrid(BOX, (x, y) => (x % 8 === 0 && y % 8 === 0 ? { z: 349.8, cls: 6 } : null));
    assert.equal(raiseShortHeights([building(RING, 7.62, "osm")], sparse).raised, 0);
  });

  it("keeps the height when the lidar reads ground (the flight predates the roof) and for small sheds", () => {
    const ground = makeGrid(BOX, () => null);
    assert.equal(raiseShortHeights([building(RING, 4.5, "osm")], ground).raised, 0);
    const grid = makeGrid(BOX, flatRoof);
    assert.equal(raiseShortHeights([building(rect(-5, -4, 5, 4), 4.5, "osm")], grid).raised, 0);
  });

  it("caps the raise at 8 m and the top at 30 m", () => {
    const tall = makeGrid(BOX, () => ({ z: 372, cls: 6 }));
    const h = raisedHeightForRing(tall, RING, 7.62);
    assert.equal(h, 15.6);
    const out = raiseShortHeights([building(RING, 25, "osm")], tall);
    assert.ok(out.features[0].properties.height <= 30);
  });

  it("does nothing with no grid", () => {
    assert.equal(raiseShortHeights([building(RING, 7.62, "osm")], null).raised, 0);
  });

  it("is a dev-only flag with an env and body off switch", () => {
    assert.equal(exportMode.lidarRaiseHeightsWanted(false, {}), false);
    assert.equal(exportMode.lidarRaiseHeightsWanted(true, {}), true);
    assert.equal(exportMode.lidarRaiseHeightsWanted(true, { lidarRaiseHeights: false }), false);
    const prev = process.env.OC_LIDAR_RAISE_HEIGHTS;
    process.env.OC_LIDAR_RAISE_HEIGHTS = "0";
    assert.equal(exportMode.lidarRaiseHeightsWanted(true, {}), false);
    if (prev === undefined) delete process.env.OC_LIDAR_RAISE_HEIGHTS;
    else process.env.OC_LIDAR_RAISE_HEIGHTS = prev;
    exportMode.setLidarRaiseHeights(true);
    assert.equal(exportMode.isLidarRaiseHeights(), true);
    exportMode.setLidarRaiseHeights(false);
  });
});
