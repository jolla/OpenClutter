"use strict";

const { describe, it, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  sampleChmGrid,
  applyChmToTrees,
  chmUrl,
  CHM_ZOOM,
  crownsFromChm,
  crownsForExport,
  peakPool,
  selectCrownsForExport,
  segmentTrees,
  fitSegments,
  trimSegmentedCrowns,
  mercator,
  lonLatFromMercator,
  fetchChmGrid,
  STRIP_CONCURRENCY,
  prefetchCanopyWindows,
  encodeCanopyRaster,
  decodeCanopyRaster,
  saveCanopyRaster,
  setChmCacheDir,
  setChmCacheLimits,
  CHM_CACHE_MAX_BYTES,
  CHM_CACHE_TTL_MS,
  loadCanopyRaster,
} = require("../netlify/lib/canopy-height");
const areaCache = require("../netlify/lib/area-cache");
const { quadkeysForBbox } = require("../netlify/lib/ms-global");
const { treePairsFromPoints } = require("../netlify/lib/vegetation");
const { geoFrame, llToPx } = require("../netlify/lib/geo-frame");
const { buildClutter, footprintsToClutter, oiPixelCoords } = require("../netlify/lib/pipeline");
const { terrainFromSamples } = require("../netlify/lib/terrain");
const { intersectionAreaPx } = require("../netlify/lib/poly-clip");
const { canopyHeightM } = require("../netlify/lib/tree-source");

function pointInRing(pt, ring) {
  const pts =
    ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]
      ? ring.slice(0, -1)
      : ring.slice();
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0];
    const yi = pts[i][1];
    const xj = pts[j][0];
    const yj = pts[j][1];
    const hit = yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi || 1e-20) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

function isAxisRect(ring) {
  const open =
    ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]
      ? ring.slice(0, -1)
      : ring.slice();
  if (open.length !== 4) return false;
  for (let i = 0; i < 4; i++) {
    const a = open[i];
    const b = open[(i + 1) % 4];
    if (Math.abs(a[0] - b[0]) > 1e-6 && Math.abs(a[1] - b[1]) > 1e-6) return false;
  }
  return true;
}

function bboxAspect(ring) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of ring) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  const w = maxX - minX;
  const h = maxY - minY;
  return Math.max(w, h) / Math.max(Math.min(w, h), 1e-9);
}

/** ~4.2 m CHM pixels over a small block, north at row 0. */
function syntheticChm() {
  const w = 64;
  const h = 48;
  const values = new Uint8Array(w * h);
  const mLon = 111320 * Math.cos((43 * Math.PI) / 180);
  const dLon = (w * 4.2) / mLon;
  const dLat = (h * 4.2) / 110540;
  return {
    w,
    h,
    values,
    grid: { west: -88, south: 43, east: -88 + dLon, north: 43 + dLat, width: w, height: h, values },
  };
}

function paintPeak(values, w, cx, cy, rx, ry, top) {
  const h = values.length / w;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      const r = Math.sqrt(dx * dx + dy * dy);
      if (r <= 1) {
        const hgt = Math.max(3, Math.round(top * (1 - 0.5 * r)));
        if (hgt > values[y * w + x]) values[y * w + x] = hgt;
      }
    }
  }
}

describe("canopy height grid", () => {
  it("samples a CHM grid in lon/lat with north at row 0 and ignores sub-2 m", () => {
    const values = Buffer.alloc(4);
    values[0] = 12;
    values[1] = 1;
    values[2] = 0;
    values[3] = 9;
    const grid = { west: 0, south: 0, east: 1, north: 1, width: 2, height: 2, values };
    assert.equal(sampleChmGrid(grid, 0, 1), 12);
    assert.equal(sampleChmGrid(grid, 1, 1), 0);
    assert.equal(sampleChmGrid(grid, 1, 0), 9);
    assert.equal(sampleChmGrid(grid, 2, 2), 0);
    const applied = applyChmToTrees(
      [
        { lon: 0, lat: 1, pct: 40 },
        { lon: 1, lat: 1, pct: 40 },
      ],
      (lon, lat) => sampleChmGrid(grid, lon, lat)
    );
    assert.equal(applied.applied, 1);
    assert.equal(applied.trees[0].heightM, 12);
    assert.equal(applied.trees[0].heightSource, "chm");
    assert.equal(applied.trees[1].heightM, undefined);
  });

  it("does not turn a lone CHM point or a median dot into a crown circle", () => {
    const frame = geoFrame({ west: -87.93, south: 42.89, east: -87.91, north: 42.91, name: "C" });
    const lon = frame.west + (frame.east - frame.west) * 0.2;
    const lat = frame.south + (frame.north - frame.south) * 0.2;
    const pairs = treePairsFromPoints([{ lon, lat, pct: 70, heightM: 14.2, median: true }], frame, []);
    assert.equal(pairs.oiAreas.length, 0);
    assert.equal(pairs.overlayPoints.length, 0);
    assert.equal(pairs.clipZones.length, 0);
    assert.equal(pairs.oiAreas.some((a) => a.shape === "circle"), false);
    assert.equal(
      pairs.clipZones.some((z) => z.typeId === "tree-trunk" || String(z.typeId).indexOf("trunk") === 0),
      false
    );
  });

  it("traces a multi-cell NLCD patch as one canopy polygon at the measured height", () => {
    const frame = geoFrame({ west: -87.93, south: 42.89, east: -87.91, north: 42.91, name: "P" });
    const cellLon = 30 / (111320 * Math.cos((42.9 * Math.PI) / 180));
    const cellLat = 30 / 110540;
    const lon0 = frame.west + (frame.east - frame.west) * 0.35;
    const lat0 = frame.south + (frame.north - frame.south) * 0.35;
    const hits = [];
    for (let iy = 0; iy < 2; iy++) {
      for (let ix = 0; ix < 3; ix++) {
        hits.push({ lon: lon0 + ix * cellLon, lat: lat0 + iy * cellLat, pct: 80 });
      }
    }
    const inside = { lon: lon0 + cellLon, lat: lat0 + cellLat * 0.4, pct: 80, heightM: 14.2 };
    const pairs = treePairsFromPoints([inside], frame, [], null, {
      canopyHits: hits,
      heightSample: () => 14.2,
    });
    const canopies = pairs.oiAreas.filter((a) => a.kind === "canopy");
    const layers = pairs.oiAreas.filter((a) => a.kind === "layer");
    assert.equal(canopies.length, 1);
    assert.equal(layers.length, 1);
    assert.equal(canopies[0].shape, "polygon");
    const top = layers[0];
    assert.equal(top.material.top_height, 14.2);
    assert.equal(top.material.rf_properties.attenuation_per_m, 0.5);
    assert.equal(canopies[0].material.rf_properties.attenuation_per_m, 0.15);
    assert.ok(canopies[0].material.top_height <= 3.2);
    assert.ok(canopies[0].ringPx.length >= 5);
    assert.ok(canopies[0].ringPx.length <= 41);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of canopies[0].ringPx) {
      minX = Math.min(minX, p[0]);
      maxX = Math.max(maxX, p[0]);
      minY = Math.min(minY, p[1]);
      maxY = Math.max(maxY, p[1]);
    }
    const aspect = Math.max(maxX - minX, maxY - minY) / Math.min(maxX - minX, maxY - minY);
    assert.ok(aspect > 1.3, "patch outline follows the 3×2 cells, not a circle");
    let layerShort = Infinity;
    let minLX = Infinity;
    let maxLX = -Infinity;
    let minLY = Infinity;
    let maxLY = -Infinity;
    for (const p of top.ringPx) {
      minLX = Math.min(minLX, p[0]);
      maxLX = Math.max(maxLX, p[0]);
      minLY = Math.min(minLY, p[1]);
      maxLY = Math.max(maxLY, p[1]);
    }
    layerShort = Math.min(maxLX - minLX, maxLY - minLY);
    assert.ok(layerShort > Math.min(maxX - minX, maxY - minY) * 0.9, "crown covers the stand");
    assert.equal(pairs.oiAreas.some((a) => a.kind === "trunk"), false);
    assert.ok(pairs.clipTypes.some((t) => t.topEdge === 14.2));
  });

  it("draws separate CHM crowns with measured shape and height", () => {
    const g = syntheticChm();
    paintPeak(g.values, g.w, 14, 16, 4.2, 1.7, 16);
    paintPeak(g.values, g.w, 46, 18, 1.6, 4.4, 9);
    for (let x = 30; x <= 38; x++) {
      for (let y = 34; y <= 36; y++) g.values[y * g.w + x] = 11;
    }
    g.values[4 * g.w + 4] = 2;
    g.values[5 * g.w + 4] = 4;
    const frame = geoFrame({
      west: g.grid.west,
      south: g.grid.south,
      east: g.grid.east,
      north: g.grid.north,
      name: "Crowns",
    });
    const pairs = treePairsFromPoints([], frame, [], null, { chmGrid: g.grid });
    assert.equal(pairs.foliageGeometry, "chm-contour");
    assert.equal(pairs.oiAreas.some((a) => a.shape === "circle" || a.kind === "trunk"), false);
    assert.equal(pairs.overlayPoints.length, 0);
    const heavy = pairs.oiAreas.filter((a) => a.material.top_height >= 14);
    assert.equal(heavy.length, 1);
    assert.equal(heavy[0].material.top_height, 16);
    assert.equal(heavy[0].material.rf_properties.attenuation_per_m, 0.5);
    assert.ok(bboxAspect(heavy[0].ringPx) > 1.6, "wide crown is not a circle");
    const tall = pairs.oiAreas.find((a) => a.material.top_height === 9);
    assert.ok(tall, "tall crown is kept");
    assert.ok(bboxAspect(tall.ringPx) > 1.6, "tall crown keeps its long axis");
    const flat = pairs.oiAreas.filter((a) => a.material.top_height === 11);
    assert.equal(flat.length, 1, "a flat clump is one outline, not a scatter");
    assert.ok(bboxAspect(flat[0].ringPx) > 1.8);
    assert.equal(
      pairs.oiAreas.some((a) => a.material.top_height === 2 || a.material.top_height === 4),
      false,
      "sub-5 m spikes are not trees"
    );
    assert.ok(pairs.oiAreas.every((a) => a.ringPx.length >= 4 && a.ringPx.length <= 40));
  });

  it("keeps an L-shaped crown and drops a short spike off the NLCD field", () => {
    const g = syntheticChm();
    for (let x = 20; x <= 22; x++) g.values[18 * g.w + x] = 14;
    for (let y = 18; y <= 20; y++) g.values[y * g.w + 20] = 14;
    g.values[18 * g.w + 20] = 18;
    paintPeak(g.values, g.w, 50, 8, 1.6, 1.6, 7);
    const frame = geoFrame({
      west: g.grid.west,
      south: g.grid.south,
      east: g.grid.east,
      north: g.grid.north,
      name: "L",
    });
    const bare = treePairsFromPoints([], frame, [], null, { chmGrid: g.grid });
    assert.ok(bare.oiAreas.some((a) => a.material.top_height === 7));
    const hits = [{ lon: g.grid.west + (g.grid.east - g.grid.west) * 0.35, lat: g.grid.south + (g.grid.north - g.grid.south) * 0.62, pct: 80 }];
    for (let i = 0; i < 6; i++) {
      hits.push({
        lon: hits[0].lon + i * 0.00002,
        lat: hits[0].lat,
        pct: 70,
      });
    }
    const filtered = treePairsFromPoints([], frame, [], null, { chmGrid: g.grid, canopyHits: hits });
    assert.equal(filtered.foliageGeometry, "chm-contour");
    assert.ok(
      filtered.oiAreas.some((a) => a.material.top_height === 7),
      "a measured crown stays when it is not on a roof, road, pavement, or water"
    );
    const ell = filtered.oiAreas.find((a) => a.material.top_height === 18);
    assert.ok(ell, "the L stays");
    assert.ok(ell.ringPx.length >= 6);
    assert.equal(isAxisRect(ell.ringPx), false, "the L is a traced outline, not a grid box");
    const px = ell.ringPx;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of px) {
      minX = Math.min(minX, p[0]);
      maxX = Math.max(maxX, p[0]);
      minY = Math.min(minY, p[1]);
      maxY = Math.max(maxY, p[1]);
    }
    const gap = [minX + (maxX - minX) * 0.85, minY + (maxY - minY) * 0.15];
    assert.equal(pointInRing(gap, px), false, "the missing quadrant of the L is empty");
  });

  it("uses CHM crowns instead of one NLCD blob when both describe the same woods", () => {
    const frame = geoFrame({ west: -87.93, south: 42.89, east: -87.91, north: 42.91, name: "Both" });
    const cellLon = 30 / (111320 * Math.cos((42.9 * Math.PI) / 180));
    const cellLat = 30 / 110540;
    const lon0 = frame.west + (frame.east - frame.west) * 0.4;
    const lat0 = frame.south + (frame.north - frame.south) * 0.4;
    const hits = [];
    for (let iy = 0; iy < 3; iy++) {
      for (let ix = 0; ix < 4; ix++) hits.push({ lon: lon0 + ix * cellLon, lat: lat0 + iy * cellLat, pct: 80 });
    }
    const nlcd = treePairsFromPoints([], frame, [], null, { canopyHits: hits, heightSample: () => 14 });
    assert.equal(nlcd.foliageGeometry, "nlcd-polygon");
    // A woods wider than one crown ships as tiles, each with its own top.
    const nlcdCanopy = nlcd.oiAreas.filter((a) => a.kind === "canopy").length;
    assert.ok(nlcdCanopy >= 1);
    assert.ok(nlcd.oiAreas.length >= 2 * nlcdCanopy);
    const mLon = 111320 * Math.cos((42.9 * Math.PI) / 180);
    const w = 36;
    const h = 36;
    const values = new Uint8Array(w * h);
    const dLon = (w * 5) / mLon;
    const dLat = (h * 5) / 110540;
    const grid = {
      west: lon0 - dLon * 0.15,
      south: lat0 - dLat * 0.15,
      east: lon0 - dLon * 0.15 + dLon,
      north: lat0 - dLat * 0.15 + dLat,
      width: w,
      height: h,
      values,
    };
    function pix(lon, lat) {
      const x = Math.round(((lon - grid.west) / (grid.east - grid.west)) * (w - 1));
      const y = Math.round(((grid.north - lat) / (grid.north - grid.south)) * (h - 1));
      return [x, y];
    }
    const [x1, y1] = pix(lon0 + cellLon, lat0 + cellLat);
    const [x2, y2] = pix(lon0 + cellLon * 2.2, lat0 + cellLat * 1.2);
    paintPeak(values, w, x1, y1, 2.2, 1.2, 15);
    paintPeak(values, w, x2, y2, 1.2, 2.4, 8);
    const both = treePairsFromPoints([], frame, [], null, { canopyHits: hits, chmGrid: grid, heightSample: () => 14 });
    assert.equal(both.foliageGeometry, "chm-contour");
    assert.ok(both.oiAreas.length >= 2, "two crowns, not one NLCD polygon");
    const tops = both.oiAreas.map((a) => a.material.top_height).sort((a, b) => a - b);
    assert.ok(tops.includes(15));
    assert.ok(tops.includes(8));
    assert.equal(both.oiAreas.every((a) => a.shape === "polygon"), true);
  });

  it("keeps a tall single-cell crown the 12 m² floor used to drop, and does not invent empty ground", () => {
    const w = 24;
    const h = 24;
    const values = new Uint8Array(w * h);
    const mLon = 111320 * Math.cos((60.57 * Math.PI) / 180);
    const cell = 2.2;
    const dLon = (w * cell) / mLon;
    const dLat = (h * cell) / 110540;
    const grid = {
      west: 27.18,
      south: 60.57,
      east: 27.18 + dLon,
      north: 60.57 + dLat,
      width: w,
      height: h,
      values,
    };
    values[8 * w + 6] = 8;
    values[16 * w + 14] = 4;
    const frame = frameForGrid(grid, "Street");
    const pairs = treePairsFromPoints([], frame, [], null, { chmGrid: grid });
    const kept = pairs.oiAreas.filter((a) => a.kind === "canopy");
    assert.equal(kept.length, 1, "crowns " + kept.map((a) => a.material && a.material.top_height).join(","));
    assert.equal(kept[0].material.top_height, 8);
    const [lon, lat] = cellLonLat(grid, 6, 8);
    const [x, y] = llToPx(lon, lat, frame);
    assert.equal(pointInRing([x, y], kept[0].ringPx), true);
    assert.equal(
      kept.some((a) => a.material.top_height <= 4),
      false,
      "a lone 4 m cell is not a tree"
    );
    const empty = new Uint8Array(w * h);
    const bare = treePairsFromPoints([], frame, [], null, {
      chmGrid: Object.assign({}, grid, { values: empty }),
      canopyHits: [
        { lon, lat, pct: 80 },
        { lon: lon + 0.0002, lat, pct: 70 },
        { lon: lon + 0.0004, lat, pct: 60 },
        { lon, lat: lat + 0.0002, pct: 90 },
      ],
    });
    assert.equal(bare.oiAreas.length, 0, "percent without a measured height does not invent canopy");
  });

  it("traces Oak Creek and wooded residential canopy as simplified outlines, not grid squares", () => {
    for (const id of ["oak-creek-commercial", "residential-woods-wi"]) {
      const grid = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", id, "chm-grid.json"), "utf8"));
      const crowns = crownsFromChm(grid);
      assert.ok(crowns.length >= 40, id + " outlines " + crowns.length);
      const heights = new Set(crowns.map((c) => c.heightM));
      assert.ok(heights.size >= 8, id + " heights " + heights.size);
      assert.ok(crowns.every((c) => c.heightM >= 3 && c.heightM <= 40));
      assert.ok(crowns.every((c) => c.ringLonLat.length >= 4 && c.ringLonLat.length <= 162));
      const traced = crowns.filter((c) => !isAxisRect(c.ringLonLat));
      assert.ok(traced.length >= 8, id + " non-rectangular outlines " + traced.length);
      assert.ok(
        traced.some((c) => c.ringLonLat.length >= 6),
        id + " keeps a canopy edge with a bend"
      );
      const areas = crowns.map((c) => c.areaM2).sort((a, b) => b - a);
      assert.ok(areas[0] > 900, id + " keeps canopy the old per-crown cap dropped, largest " + areas[0]);
    }
  });

  it("keeps a diagonal canopy as one non-rectangular outline", () => {
    const g = syntheticChm();
    for (let i = 0; i < 7; i++) {
      g.values[(10 + i) * g.w + (8 + i)] = 13;
      g.values[(10 + i) * g.w + (9 + i)] = 11;
      g.values[(11 + i) * g.w + (8 + i)] = 9;
    }
    const crowns = crownsFromChm(g.grid);
    assert.equal(crowns.length, 1);
    assert.equal(crowns[0].heightM, 13);
    assert.equal(isAxisRect(crowns[0].ringLonLat), false);
    assert.ok(crowns[0].ringLonLat.length >= 6);
    assert.ok(crowns[0].areaM2 > 200, "the whole band is kept, area " + crowns[0].areaM2);
  });

  it("splits a large stand into shorter and taller tops", () => {
    const g = syntheticChm();
    for (let y = 4; y < 40; y++) {
      for (let x = 4; x < 50; x++) {
        g.values[y * g.w + x] = x < 27 ? 8 : 22;
      }
    }
    const crowns = crownsFromChm(g.grid);
    const short = crowns.filter((c) => c.heightM <= 12);
    const tall = crowns.filter((c) => c.heightM >= 18);
    assert.ok(short.length >= 1, "short tops " + crowns.map((c) => c.heightM).join(","));
    assert.ok(tall.length >= 1, "tall tops " + crowns.map((c) => c.heightM).join(","));
    assert.ok(crowns.every((c) => c.heightM < 28), "one band does not inherit the other top");
  });

  it("breaks a wide even stand into local tops", () => {
    const g = syntheticChm();
    for (let y = 2; y < 36; y++) {
      for (let x = 2; x < 48; x++) {
        g.values[y * g.w + x] = 8 + Math.floor((x - 2) / 10) * 3;
      }
    }
    const crowns = crownsFromChm(g.grid);
    assert.ok(crowns.length >= 3, "local blocks " + crowns.length);
    const heights = new Set(crowns.map((c) => c.heightM));
    assert.ok(heights.size >= 2, "tops " + crowns.map((c) => c.heightM).join(","));
    assert.ok(Math.min(...crowns.map((c) => c.heightM)) <= 11);
    assert.ok(Math.max(...crowns.map((c) => c.heightM)) >= 16);
  });

  it("keeps a noisy forest covered instead of dropping height specks", () => {
    const g = syntheticChm();
    for (let y = 1; y < g.h - 1; y++) {
      for (let x = 1; x < g.w - 1; x++) {
        g.values[y * g.w + x] = (x + y) % 2 ? 8 : 22;
      }
    }
    const crowns = crownsFromChm(g.grid);
    assert.ok(crowns.length >= 3, "local blocks " + crowns.length);
    assert.ok(crowns.length < 120, "not a fragment per cell " + crowns.length);
    let cells = 0;
    let inside = 0;
    for (let y = 0; y < g.h; y++) {
      for (let x = 0; x < g.w; x++) {
        if ((g.values[y * g.w + x] || 0) < 3) continue;
        cells++;
        const px = x + 0.5;
        const py = y + 0.5;
        for (let i = 0; i < crowns.length; i++) {
          const ring = crowns[i].ringLonLat.map(([lon, lat]) => [
            ((lon - g.grid.west) / (g.grid.east - g.grid.west)) * g.w,
            ((g.grid.north - lat) / (g.grid.north - g.grid.south)) * g.h,
          ]);
          if (pointInRing([px, py], ring)) {
            inside++;
            break;
          }
        }
      }
    }
    assert.ok(inside / cells >= 0.85, "covered " + inside + " of " + cells);
  });

  it("keeps the fingers of a comb-shaped stand inside the outline", () => {
    const g = syntheticChm();
    for (let x = 4; x <= 52; x++) {
      g.values[30 * g.w + x] = 12;
      g.values[31 * g.w + x] = 12;
      g.values[32 * g.w + x] = 14;
    }
    for (let f = 0; f < 8; f++) {
      const x0 = 6 + f * 6;
      for (let y = 16; y < 30; y++) {
        g.values[y * g.w + x0] = 11;
        g.values[y * g.w + x0 + 1] = 13;
      }
    }
    const crowns = crownsFromChm(g.grid);
    assert.equal(crowns.length, 1);
    const ring = crowns[0].ringLonLat.map(([lon, lat]) => [
      ((lon - g.grid.west) / (g.grid.east - g.grid.west)) * g.w,
      ((g.grid.north - lat) / (g.grid.north - g.grid.south)) * g.h,
    ]);
    let cells = 0;
    let inside = 0;
    for (let y = 0; y < g.h; y++) {
      for (let x = 0; x < g.w; x++) {
        if ((g.values[y * g.w + x] || 0) < 3) continue;
        cells++;
        if (pointInRing([x + 0.5, y + 0.5], ring)) inside++;
      }
    }
    assert.ok(inside / cells >= 0.9, "covered " + inside + " of " + cells);
    assert.ok(crowns[0].ringLonLat.length <= 162);
  });

  it("keeps canopy in the notch of a building box when it is not on the roof", () => {
    const g = syntheticChm();
    paintPeak(g.values, g.w, 30, 20, 2.2, 1.6, 14);
    const frame = frameForGrid(g.grid, "Notch");
    const [lon, lat] = cellLonLat(g.grid, 30, 20);
    const [x, y] = llToPx(lon, lat, frame);
    const ring = [
      [x - 80, y + 70],
      [x + 70, y + 70],
      [x + 70, y + 28],
      [x - 28, y + 28],
      [x - 28, y - 70],
      [x - 80, y - 70],
      [x - 80, y + 70],
    ];
    const pairs = treePairsFromPoints([], frame, [
      { minX: x - 80, minY: y - 70, maxX: x + 70, maxY: y + 70 },
    ], null, {
      chmGrid: g.grid,
      buildingRings: [ring],
    });
    const kept = pairs.oiAreas.find((a) => a.material && a.material.top_height === 14);
    assert.ok(kept, "canopy in the notch is exported");
    assert.equal(pointInRing([x, y], kept.ringPx), true);
  });

  it("lifts a CHM crown by the slope under it", () => {
    const frame = geoFrame({ west: -89.7, south: 44.91, east: -89.684, north: 44.926, name: "Granite Peak" });
    const samples = [];
    for (let r = 0; r < 6; r++) {
      for (let c = 0; c < 6; c++) {
        const lon = frame.west + ((c + 0.5) / 6) * (frame.east - frame.west);
        const lat = frame.south + ((r + 0.5) / 6) * (frame.north - frame.south);
        const t = (lat - frame.south) / (frame.north - frame.south);
        samples.push({ lon, lat, z: t < 0.35 ? 300 : 300 + ((t - 0.35) / 0.65) * 180 });
      }
    }
    const terrain = terrainFromSamples(samples, frame);
    const w = 24;
    const h = 24;
    const values = new Uint8Array(w * h);
    const mLon = 111320 * Math.cos((44.92 * Math.PI) / 180);
    const dLon = (w * 6) / mLon;
    const dLat = (h * 6) / 110540;
    const lon = frame.west + (frame.east - frame.west) * 0.55;
    const lat = frame.south + (frame.north - frame.south) * 0.72;
    const grid = { west: lon - dLon / 2, south: lat - dLat / 2, east: lon + dLon / 2, north: lat + dLat / 2, width: w, height: h, values };
    paintPeak(values, w, 12, 12, 2.4, 1.5, 14);
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [] },
      treePoints: [],
      name: "Granite Peak",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain,
      chmGrid: grid,
      includeFoliage: true,
      treesSource: "nlcd-canopy",
    });
    assert.equal(built.stats.foliageGeometry, "chm-contour");
    assert.equal(built.stats.includeFoliage, true);
    assert.ok(built.stats.foliageLifted >= 1);
    const foliage = built.openintent.floorplans[0].attenuation_areas.filter((a) =>
      String(a.area_material.name).indexOf("Foliage - Heavy") === 0
    );
    assert.ok(foliage.length >= 2);
    const base = Math.min(...foliage.map((a) => a.area_material.bottom_height || 0));
    assert.ok(base >= 20);
    // The crown may be cut into a skirt and a rounded top band. The stack
    // still spans the measured 14 m above the lifted ground.
    const grounds = foliage.map((a) => a.area_material.bottom_height || 0);
    for (const area of foliage) {
      const t = area.area_material.top_height;
      // A skirt band ends where the top band starts; only a stack top is checked.
      if (grounds.some((g) => Math.abs(g - t) < 0.05)) continue;
      assert.ok(grounds.some((g) => Math.abs(t - Math.round((g + 14) * 10) / 10) < 0.15), "top " + t);
      assert.ok((area.area_material.bottom_height || 0) >= base - 0.05);
    }
    assert.equal(built.stats.openIntentTreeAreas >= 1, true);
    assert.equal(
      built.clipboard.attenuatingZones.some((z) => String(z.typeId).indexOf("trunk") === 0),
      false
    );
  });

  it("points Oak Creek at the zoom-10 CHM quadkey", () => {
    const keys = quadkeysForBbox(-87.9226, 42.8904, -87.9118, 42.9033, CHM_ZOOM);
    assert.deepEqual(keys, ["0302222101"]);
    assert.match(chmUrl(keys[0]), /0302222101\.tif$/);
  });
});

function cellLonLat(grid, x, y) {
  const dLon = grid.east - grid.west;
  const dLat = grid.north - grid.south;
  return [
    grid.west + ((x + 0.5) / grid.width) * dLon,
    grid.north - ((y + 0.5) / grid.height) * dLat,
  ];
}

function frameForGrid(grid, name) {
  return geoFrame({
    west: grid.west,
    south: grid.south,
    east: grid.east,
    north: grid.north,
    name,
  });
}

describe("canopy height replaces the color guess", () => {
  it("does not draw canopy over a known building footprint", () => {
    const g = syntheticChm();
    paintPeak(g.values, g.w, 16, 18, 3.2, 2.4, 16);
    paintPeak(g.values, g.w, 50, 30, 2.8, 2.2, 11);
    const frame = frameForGrid(g.grid, "Roof");
    const [cx, cy] = cellLonLat(g.grid, 16, 18);
    const dLon = (g.grid.east - g.grid.west) / g.w;
    const dLat = (g.grid.north - g.grid.south) / g.h;
    const ring = [
      [cx - dLon * 5, cy - dLat * 4],
      [cx + dLon * 5, cy - dLat * 4],
      [cx + dLon * 5, cy + dLat * 4],
      [cx - dLon * 5, cy + dLat * 4],
      [cx - dLon * 5, cy - dLat * 4],
    ];
    const fp = footprintsToClutter(
      [{ type: "Feature", properties: { height: 8 }, geometry: { type: "Polygon", coordinates: [ring] } }],
      frame
    );
    const built = buildClutter({
      frame,
      footprintsGeojson: {
        features: [{ type: "Feature", properties: { height: 8 }, geometry: { type: "Polygon", coordinates: [ring] } }],
      },
      treePoints: [],
      name: "Roof",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      chmGrid: g.grid,
      includeFoliage: true,
      treesSource: "nlcd-canopy",
    });
    assert.ok(built.stats.openIntentBuildingAreas >= 1);
    const foliage = built.openintent.floorplans[0].attenuation_areas.filter((a) =>
      String(a.area_material.name).indexOf("Foliage") === 0
    );
    assert.ok(foliage.length >= 1, "canopy beside the roof is kept");
    const rings = foliage.map((a) =>
      oiPixelCoords(a.area.coordinates).map((c) => [c.coordinate_xyz.x, c.coordinate_xyz.y])
    );
    const [bx, by] = llToPx(cx, cy, frame);
    assert.equal(
      rings.some((px) => pointInRing([bx, by], px)),
      false
    );
    let overlap = 0;
    for (const px of rings) overlap += intersectionAreaPx(px, fp.overlayRings[0]);
    assert.ok(overlap * frame.mpuX * frame.mpuY < 1, "overlap " + overlap);
    assert.ok(foliage.some((a) => a.area_material.top_height === 11));
  });

  it("leaves canopy off a road pavement polygon", () => {
    const g = syntheticChm();
    paintPeak(g.values, g.w, 14, 16, 2.6, 2.2, 15);
    paintPeak(g.values, g.w, 48, 32, 2.4, 3.1, 9);
    const frame = frameForGrid(g.grid, "Road");
    const [lon, lat] = cellLonLat(g.grid, 14, 16);
    const [x, y] = llToPx(lon, lat, frame);
    const road = [
      [x - 28, y - 18],
      [x + 28, y - 18],
      [x + 28, y + 18],
      [x - 28, y + 18],
      [x - 28, y - 18],
    ];
    const pairs = treePairsFromPoints([], frame, [], null, {
      chmGrid: g.grid,
      maskPolygons: [[road]],
    });
    const foliage = pairs.oiAreas.filter((a) => a.kind === "canopy");
    assert.ok(foliage.length >= 1, "canopy off the road is kept");
    assert.equal(
      foliage.some((a) => pointInRing([x, y], a.ringPx)),
      false,
      "road center is inside canopy"
    );
    let overlap = 0;
    for (const area of foliage) overlap += intersectionAreaPx(area.ringPx, road);
    assert.ok(overlap < 1, "road overlap px " + overlap);
    assert.ok(pairs.oiAreas.some((a) => a.material.top_height === 9));
    assert.equal(
      pairs.oiAreas.some((a) => a.material.top_height === 15),
      false,
      "the crown centered on the road is not exported"
    );
  });

  it("takes canopy height from the CHM sample, not a percent bucket", () => {
    const g = syntheticChm();
    paintPeak(g.values, g.w, 20, 20, 3, 2, 22);
    const frame = frameForGrid(g.grid, "Height");
    const [lon, lat] = cellLonLat(g.grid, 20, 20);
    const hits = [];
    for (let i = 0; i < 6; i++) hits.push({ lon: lon + i * 0.00002, lat, pct: 80 });
    const bucket = canopyHeightM(80, lon, lat);
    assert.notEqual(bucket, 22);
    const pairs = treePairsFromPoints([], frame, [], null, { chmGrid: g.grid, canopyHits: hits });
    const area = pairs.oiAreas.find((a) => a.material && a.material.top_height === 22);
    assert.ok(area, "measured 22 m crown is present");
    assert.equal(area.material.rf_properties.attenuation_per_m, 0.5);
    assert.equal(area.material.top_height, 22);
    assert.notEqual(area.material.top_height, bucket);
    assert.equal(area.shape, "polygon");
  });

  it("soft-omits foliage when canopy height times out and still exports buildings", () => {
    const frame = geoFrame({ west: -87.93, south: 42.89, east: -87.91, north: 42.91, name: "Timeout" });
    const cellLon = 30 / (111320 * Math.cos((42.9 * Math.PI) / 180));
    const cellLat = 30 / 110540;
    const lon0 = frame.west + (frame.east - frame.west) * 0.4;
    const lat0 = frame.south + (frame.north - frame.south) * 0.45;
    const hits = [];
    for (let iy = 0; iy < 2; iy++) {
      for (let ix = 0; ix < 3; ix++) hits.push({ lon: lon0 + ix * cellLon, lat: lat0 + iy * cellLat, pct: 80 });
    }
    const dLon = (frame.east - frame.west) * 0.04;
    const dLat = (frame.north - frame.south) * 0.04;
    const bLon = frame.west + (frame.east - frame.west) * 0.15;
    const bLat = frame.south + (frame.north - frame.south) * 0.15;
    const building = {
      type: "Feature",
      properties: { height: 8 },
      geometry: {
        type: "Polygon",
        coordinates: [[
          [bLon, bLat],
          [bLon + dLon, bLat],
          [bLon + dLon, bLat + dLat],
          [bLon, bLat + dLat],
          [bLon, bLat],
        ]],
      },
    };
    const withCanopy = buildClutter({
      frame,
      footprintsGeojson: { features: [building] },
      treePoints: [],
      name: "Timeout",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      canopyHits: hits,
      heightSample: () => 14.2,
      includeFoliage: true,
      treesSource: "nlcd-canopy",
    });
    assert.ok(withCanopy.stats.openIntentTreeAreas >= 1);
    const omitted = buildClutter({
      frame,
      footprintsGeojson: { features: [building] },
      treePoints: [],
      name: "Timeout",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      canopyHits: hits,
      heightSample: () => 14.2,
      includeFoliage: true,
      omitFoliage: true,
      treesSource: "nlcd-canopy",
    });
    assert.equal(omitted.stats.includeFoliage, true);
    assert.equal(omitted.stats.foliageOmitted, "canopy-height-timeout");
    assert.equal(omitted.stats.openIntentTreeAreas, 0);
    assert.ok(omitted.stats.openIntentBuildingAreas >= 1);
    assert.equal(omitted.stats.buildingsKept, withCanopy.stats.buildingsKept);
    assert.match(omitted.stats.summary, /Foliage omitted \(canopy height timed out\)/);
    assert.match(omitted.stats.summary, /Buildings /);
    const areas = omitted.openintent.floorplans[0].attenuation_areas;
    assert.equal(areas.some((a) => String(a.area_material.name).indexOf("Foliage") === 0), false);
    assert.ok(areas.some((a) => String(a.area_material.name).indexOf("Building") === 0));
    assert.ok(omitted.zip && omitted.zip.length > 50);
  });

  it("retries a canopy tile once when the read throws", async () => {
    const frame = { west: -87.93, south: 42.89, east: -87.929, north: 42.891 };
    const [xW, yS] = mercator(frame.west, frame.south);
    const [xE, yN] = mercator(frame.east, frame.north);
    const width = 40;
    const height = 40;
    const origin = [Math.min(xW, xE), Math.max(yS, yN)];
    const res = [(Math.max(xW, xE) - origin[0]) / width, (Math.min(yS, yN) - origin[1]) / height];
    const image = {
      getWidth: () => width,
      getHeight: () => height,
      getOrigin: () => origin,
      getResolution: () => res,
      readRasters: async ({ window }) => {
        const cols = window[2] - window[0];
        const rows = window[3] - window[1];
        const data = new Uint8Array(cols * rows);
        for (let y = 0; y < rows; y++) {
          for (let x = 4; x < 20; x++) data[y * cols + x] = 14;
        }
        return data;
      },
    };
    let calls = 0;
    const grid = await fetchChmGrid(frame, {
      signal: AbortSignal.timeout(5000),
      loader: {
        fromUrl: async () => {
          calls++;
          if (calls === 1) throw new Error("Error fetching data");
          return { getImage: async () => image };
        },
      },
    });
    assert.equal(calls, 2);
    assert.ok(grid && grid.nonzero > 0, "the second read keeps the canopy");
    let failed = 0;
    await assert.rejects(
      () =>
        fetchChmGrid(frame, {
          signal: AbortSignal.timeout(5000),
          loader: {
            fromUrl: async () => {
              failed++;
              throw new Error("Error fetching data");
            },
          },
        }),
      /Error fetching data/
    );
    assert.equal(failed, 2);
  });

  it("does not start a canopy read after the export has aborted", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const grid = await fetchChmGrid(
      { west: -87.93, south: 42.89, east: -87.91, north: 42.91 },
      { signal: ctrl.signal }
    );
    assert.equal(grid, null);
  });

  it("reads canopy-tile coordinates back to the same lon/lat", () => {
    const [x, y] = mercator(-87.9226, 42.8904);
    const [lon, lat] = lonLatFromMercator(x, y);
    assert.ok(Math.abs(lon + 87.9226) < 1e-9);
    assert.ok(Math.abs(lat - 42.8904) < 1e-9);
  });

  it("keeps a narrow measured crown and does not turn a spike or low grass into one", () => {
    const srcW = 12;
    const srcH = 12;
    const dstW = 4;
    const dstH = 4;
    const src = new Uint8Array(srcW * srcH);
    for (let y = 3; y <= 5; y++) {
      for (let x = 3; x <= 5; x++) src[y * srcW + x] = 9;
    }
    src[1 * srcW + 10] = 12;
    for (let y = 9; y <= 11; y++) {
      for (let x = 3; x <= 5; x++) src[y * srcW + x] = 2;
    }
    for (let y = 9; y <= 11; y++) {
      for (let x = 9; x <= 11; x++) src[y * srcW + x] = 4;
    }
    const values = peakPool(src, srcW, srcH, dstW, dstH);
    assert.equal(values[1 * dstW + 1], 9);
    assert.equal(values[0 * dstW + 3], 0, "one native spike is not a cell");
    assert.equal(values[3 * dstW + 1], 0, "grass under 3 m is not canopy");
    assert.equal(values[3 * dstW + 3], 4);
    const cell = 2.2;
    const mLon = 111320 * Math.cos((42.9 * Math.PI) / 180);
    const grid = {
      west: -87.9,
      south: 42.9,
      east: -87.9 + (dstW * cell) / mLon,
      north: 42.9 + (dstH * cell) / 110540,
      width: dstW,
      height: dstH,
      values,
    };
    const crowns = crownsFromChm(grid);
    assert.equal(crowns.length, 1, "crowns " + crowns.map((c) => c.heightM + ":" + c.areaM2).join(","));
    assert.equal(crowns[0].heightM, 9);
    assert.equal(
      crowns.some((c) => c.heightM <= 4),
      false,
      "a lone 4 m cell is not a tree"
    );
  });

  it("uses foliage budget above 480 for compact crowns and leaves the 480 largest in place", () => {
    const traced = [[0, 0], [3, 0], [3.4, 1], [1, 2], [0, 1.2]];
    const box = [[0, 0], [1, 0], [1, 1], [0, 1]];
    const crowns = [];
    for (let i = 0; i < 500; i++) {
      crowns.push({ areaM2: 200 + i, heightM: 11, ringLonLat: traced });
    }
    for (let i = 0; i < 250; i++) {
      crowns.push({ areaM2: 22, heightM: 5 + (i % 20), ringLonLat: box });
    }
    crowns.push({ areaM2: 18, heightM: 3, ringLonLat: box });
    const at480 = selectCrownsForExport(crowns, 480);
    assert.equal(at480.length, 480);
    assert.equal(at480.every((c) => c.areaM2 >= 200), true);
    const at720 = selectCrownsForExport(crowns, 720);
    assert.equal(at720.length, 720);
    assert.equal(at720.filter((c) => c.areaM2 >= 200).length, 480);
    const compact = at720.filter((c) => c.areaM2 === 22);
    assert.equal(compact.length, 240);
    assert.equal(at720.some((c) => c.heightM === 3), false, "a short speck does not take a tree slot");
    assert.equal(compact[0].heightM >= compact[compact.length - 1].heightM, true);
  });

  it("does not turn NLCD hits into squares when canopy height was required", () => {
    const frame = geoFrame({ west: -87.93, south: 42.89, east: -87.91, north: 42.91, name: "Req" });
    const cellLon = 30 / (111320 * Math.cos((42.9 * Math.PI) / 180));
    const cellLat = 30 / 110540;
    const lon0 = frame.west + (frame.east - frame.west) * 0.4;
    const lat0 = frame.south + (frame.north - frame.south) * 0.4;
    const hits = [];
    for (let iy = 0; iy < 3; iy++) {
      for (let ix = 0; ix < 4; ix++) hits.push({ lon: lon0 + ix * cellLon, lat: lat0 + iy * cellLat, pct: 80 });
    }
    const squares = treePairsFromPoints([], frame, [], null, { canopyHits: hits, heightSample: () => 14 });
    assert.equal(squares.foliageGeometry, "nlcd-polygon");
    assert.ok(squares.oiAreas.length >= 1);
    const required = treePairsFromPoints([], frame, [], null, {
      canopyHits: hits,
      heightSample: () => 14,
      chmRequired: true,
    });
    assert.equal(required.oiAreas.length, 0);
    assert.equal(required.foliageGeometry, "none");
  });

  it("keeps canopy peaks from strips read before the abort", async () => {
    const frame = { west: -87.93, south: 42.89, east: -87.929, north: 42.891 };
    const [xW, yS] = mercator(frame.west, frame.south);
    const [xE, yN] = mercator(frame.east, frame.north);
    const width = 80;
    const height = 600;
    const origin = [Math.min(xW, xE), Math.max(yS, yN)];
    const res = [(Math.max(xW, xE) - origin[0]) / width, (Math.min(yS, yN) - origin[1]) / height];
    const ctrl = new AbortController();
    let strips = 0;
    const image = {
      getWidth: () => width,
      getHeight: () => height,
      getOrigin: () => origin,
      getResolution: () => res,
      readRasters: async ({ window }) => {
        strips++;
        const cols = window[2] - window[0];
        const rows = window[3] - window[1];
        const data = new Uint8Array(cols * rows);
        if (window[1] < 256) {
          for (let y = 0; y < rows; y++) {
            for (let x = 8; x < 48; x++) data[y * cols + x] = 14;
          }
        }
        ctrl.abort();
        return data;
      },
    };
    const grid = await fetchChmGrid(frame, {
      signal: ctrl.signal,
      loader: { fromUrl: async () => ({ getImage: async () => image }) },
    });
    assert.ok(grid && grid.nonzero > 0, "peaks already read stay on the grid");
    assert.equal(strips, 1, "the abort stops the next strip");
  });

  it("keeps a southern crown from the full-site overview when native strips do not run", async () => {
    const frame = { west: -87.93, south: 42.89, east: -87.928, north: 42.892 };
    const [xW, yS] = mercator(frame.west, frame.south);
    const [xE, yN] = mercator(frame.east, frame.north);
    const origin = [Math.min(xW, xE), Math.max(yS, yN)];
    const spanX = Math.max(xW, xE) - origin[0];
    const spanY = Math.min(yS, yN) - origin[1];
    let nativeReads = 0;
    const full = {
      getWidth: () => 80,
      getHeight: () => 1600,
      getOrigin: () => origin,
      getResolution: () => [spanX / 80, spanY / 1600],
      readRasters: async () => {
        nativeReads++;
        return new Uint8Array(80 * 256);
      },
    };
    const ctrl = new AbortController();
    const overview = {
      getWidth: () => 48,
      getHeight: () => 48,
      getOrigin: () => origin,
      getResolution: () => [spanX / 48, spanY / 48],
      readRasters: async () => {
        const data = new Uint8Array(48 * 48);
        for (let y = 0; y < 48; y++) {
          for (let x = 0; x < 48; x++) {
            if (Math.hypot(x - 24, y - 40) <= 6) data[y * 48 + x] = 14;
          }
        }
        ctrl.abort();
        return data;
      },
    };
    const grid = await fetchChmGrid(frame, {
      signal: ctrl.signal,
      loader: {
        fromUrl: async () => ({
          getImageCount: async () => 2,
          getImage: async (index) => (index ? overview : full),
        }),
      },
    });
    assert.equal(nativeReads, 0);
    assert.ok(grid && grid.nonzero > 10, "the overview still covers the draw");
    const midLon = (frame.west + frame.east) / 2;
    const southLat = frame.north - (40.5 / 48) * (frame.north - frame.south);
    const northLat = frame.north - (4 / 48) * (frame.north - frame.south);
    assert.ok(sampleChmGrid(grid, midLon, southLat) >= 5, "south " + sampleChmGrid(grid, midLon, southLat));
    assert.equal(sampleChmGrid(grid, midLon, northLat), 0);
    const crowns = crownsFromChm(grid);
    assert.equal(crowns.length, 1);
    assert.ok(crowns[0].ringLonLat.length >= 6, "ring verts " + crowns[0].ringLonLat.length);
  });

  it("prefetches canopy windows without blocking the heartbeat", async () => {
    const beats = [];
    const timer = setInterval(() => beats.push(Date.now()), 15);
    const image = {
      async readRasters() {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return new Uint8Array(4);
      },
    };
    const windows = [];
    for (let i = 0; i < 8; i++) windows.push({ left: 0, top: i, right: 2, bottom: i + 1 });
    const t0 = Date.now();
    const got = await prefetchCanopyWindows(image, windows, { concurrency: STRIP_CONCURRENCY });
    clearInterval(timer);
    const wall = Date.now() - t0;
    assert.equal(got.length, 8);
    assert.ok(wall < 8 * 40, "windows ran together, wall " + wall);
    assert.ok(beats.length >= 2, "heartbeat ticks during prefetch " + beats.length);
  });

  it("does not start a canopy window past the cap after abort", async () => {
    const ctrl = new AbortController();
    let started = 0;
    const image = {
      async readRasters() {
        started++;
        await new Promise((resolve) => setTimeout(resolve, 40));
        if (started >= STRIP_CONCURRENCY) ctrl.abort();
        return new Uint8Array(1);
      },
    };
    const windows = [];
    for (let i = 0; i < STRIP_CONCURRENCY + 3; i++) windows.push({ left: 0, top: i, right: 1, bottom: i + 1 });
    await prefetchCanopyWindows(image, windows, { concurrency: STRIP_CONCURRENCY, signal: ctrl.signal });
    assert.ok(started >= STRIP_CONCURRENCY, "in flight " + started);
    assert.ok(started < windows.length, "stopped later windows " + started);
  });

  it("keeps a fairway-sized crown when the largest masses fill the first 480", () => {
    const traced = [[0, 0], [3, 0], [3.4, 1], [1, 2], [0, 1.2]];
    const crowns = [];
    for (let i = 0; i < 500; i++) crowns.push({ areaM2: 400 + i, heightM: 14, ringLonLat: traced });
    crowns.push({ areaM2: 120, heightM: 16, ringLonLat: traced });
    const kept = selectCrownsForExport(crowns, 720);
    assert.ok(kept.some((c) => c.areaM2 === 120 && c.heightM === 16));
  });
});

function memoryStore() {
  const map = new Map();
  return {
    async setJSON(key, value) {
      map.set(key, JSON.parse(JSON.stringify(value)));
    },
    async set(key, value) {
      map.set(key, Buffer.from(value));
    },
    async get(key, opts) {
      if (!map.has(key)) return null;
      const value = map.get(key);
      if (opts && opts.type === "arrayBuffer") {
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      }
      if (opts && opts.type === "json" && typeof value === "string") return JSON.parse(value);
      return value;
    },
  };
}

describe("canopy raster cache", () => {
  after(() => {
    areaCache.disable();
  });

  it("stores raw canopy rasters, not polygons, for the canopy TTL", async () => {
    const frame = { west: -115.16942, south: 36.11944, east: -115.15386, north: 36.13183 };
    const values = new Uint8Array([0, 5, 0, 8, 9, 0, 4, 0, 0, 0, 7, 0]);
    const grid = {
      west: frame.west,
      south: frame.south,
      east: frame.east,
      north: frame.north,
      width: 4,
      height: 3,
      values,
      nonzero: 5,
    };
    const raw = encodeCanopyRaster(grid);
    assert.equal(raw.toString("ascii", 0, 4), "CHM1");
    assert.equal(areaCache.looksLikeFinalGeometry(raw), false);
    assert.throws(() => areaCache.assertRaw('{"type":"FeatureCollection","features":[]}'), /raw source/);
    const back = decodeCanopyRaster(raw);
    assert.deepEqual(Array.from(back.values), Array.from(values));
    assert.equal(back.width, 4);
    assert.equal("ringPx" in back, false);
    assert.equal("areas" in back, false);

    areaCache.enable(memoryStore());
    assert.equal(await saveCanopyRaster(frame, grid), true);
    const loaded = await loadCanopyRaster(frame);
    assert.ok(loaded);
    assert.deepEqual(Array.from(loaded.values), Array.from(values));
    const spec = require("../netlify/lib/canopy-height").canopyRasterSpec(frame);
    const key = areaCache.cacheKey(spec.source, spec.resolution, spec.tile);
    const fresh = await areaCache.readRaw(null, key, Date.now());
    assert.equal(fresh.meta.source, "canopy");
    assert.equal(areaCache.ttlFor("canopy"), 14 * 24 * 60 * 60 * 1000);
    const stale = await areaCache.readRaw(null, key, fresh.meta.savedAt + areaCache.ttlFor("canopy") + 1);
    assert.equal(stale, null);
    assert.equal(areaCache.looksLikeFinalGeometry(fresh.body), false);
  });

  it("reuses a disk cache when Netlify blobs are off", async () => {
    const fs = require("node:fs");
    const path = require("node:path");
    areaCache.disable();
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "oc-chm-cache-"));
    setChmCacheDir(dir);
    setChmCacheLimits({ maxBytes: 1024 * 1024, ttlMs: 60 * 1000 });
    assert.equal(CHM_CACHE_MAX_BYTES, 256 * 1024 * 1024);
    assert.equal(CHM_CACHE_TTL_MS, 14 * 24 * 60 * 60 * 1000);
    const frame = { west: -115.17, south: 36.12, east: -115.16, north: 36.13 };
    const values = new Uint8Array([0, 5, 0, 8, 9, 0, 4, 0, 0, 0, 7, 0]);
    const grid = {
      west: frame.west,
      south: frame.south,
      east: frame.east,
      north: frame.north,
      width: 4,
      height: 3,
      values,
      nonzero: 5,
    };
    try {
      assert.equal(await loadCanopyRaster(frame), null);
      assert.equal(await saveCanopyRaster(frame, grid), true);
      const loaded = await loadCanopyRaster(frame);
      assert.ok(loaded);
      assert.deepEqual(Array.from(loaded.values), Array.from(values));
      assert.equal(loaded.width, 4);
    } finally {
      setChmCacheDir(undefined);
      setChmCacheLimits(undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("treetop splitting of merged crowns", () => {
  function gridFromValues(cell, w, h, values) {
    const mLon = 111320 * Math.cos((43 * Math.PI) / 180);
    return {
      west: -88,
      south: 43,
      east: -88 + (w * cell) / mLon,
      north: 43 + (h * cell) / 110540,
      width: w,
      height: h,
      values,
    };
  }

  function pixelsOf(w, h, values) {
    const pixels = [];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if ((values[y * w + x] || 0) >= 3) pixels.push([x, y]);
      }
    }
    return pixels;
  }

  it("splits a closed 12 m-spaced stand into one crown per treetop", () => {
    const cell = 3;
    const w = 40;
    const h = 40;
    const values = new Uint8Array(w * h);
    for (let y = 4; y < 34; y++) {
      for (let x = 4; x < 34; x++) values[y * w + x] = 17;
    }
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 4; col++) {
        const x = 10 + col * 4;
        const y = 10 + row * 4;
        values[y * w + x] = 19;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < w && ny < h && values[ny * w + nx] < 18) values[ny * w + nx] = 18;
        }
      }
    }
    const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : values[y * w + x] || 0);
    const trees = segmentTrees(pixelsOf(w, h, values), at, w, cell, cell, 0);
    assert.ok(trees && trees.length >= 12, "trees " + (trees && trees.length));
    const areas = trees.map((g) => g.length * cell * cell).sort((a, b) => b - a);
    assert.ok(areas[0] < 2500, "largest piece " + areas[0]);
    const crowns = crownsFromChm(gridFromValues(cell, w, h, values), { segment: true });
    assert.ok(crowns.length >= 12, "crowns " + crowns.length);
    assert.ok(Math.max(...crowns.map((c) => c.areaM2)) < 2500, "largest crown " + Math.max(...crowns.map((c) => c.areaM2)));
    assert.ok(crowns.filter((c) => c.segTree).length >= 12, "segmented " + crowns.filter((c) => c.segTree).length);
  });

  it("still splits a connected stand smaller than 2,000 m² into one crown per treetop", () => {
    // Williams KOA-style cluster: several trees share a canopy under
    // SPLIT_MIN_M2. 1.3.48 skipped segmentStand below 2,000 m² and shipped
    // one outline, which dropped the KOA tree count 422→376.
    const cell = 3;
    const w = 20;
    const h = 20;
    const values = new Uint8Array(w * h);
    for (let y = 3; y < 17; y++) {
      for (let x = 3; x < 17; x++) values[y * w + x] = 17;
    }
    const area = 14 * 14 * cell * cell;
    assert.ok(area < 2000, "fixture area " + area);
    const peaks = [
      [6, 6],
      [13, 6],
      [6, 13],
      [13, 13],
    ];
    for (const [x, y] of peaks) {
      values[y * w + x] = 19;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx >= 0 && ny >= 0 && nx < w && ny < h && values[ny * w + nx] < 18) values[ny * w + nx] = 18;
      }
    }
    const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : values[y * w + x] || 0);
    const trees = segmentTrees(pixelsOf(w, h, values), at, w, cell, cell, 0);
    assert.ok(trees && trees.length >= 4, "trees " + (trees && trees.length));
    const grid = gridFromValues(cell, w, h, values);
    const crowns = crownsFromChm(grid, { segment: true });
    assert.ok(crowns.length >= 4, "crowns " + crowns.length);
    assert.ok(crowns.filter((c) => c.segTree).length >= 4, "segmented " + crowns.filter((c) => c.segTree).length);
    assert.ok(Math.max(...crowns.map((c) => c.areaM2)) < area, "largest crown " + Math.max(...crowns.map((c) => c.areaM2)));
    const exported = crownsForExport(grid, { segment: true, maxPolygons: 40 });
    assert.ok(exported.crowns.length >= 4, "exported " + exported.crowns.length);
    assert.ok(
      Math.max(...exported.crowns.map((c) => c.areaM2)) < area,
      "export must not keep the merged outline " + Math.max(...exported.crowns.map((c) => c.areaM2))
    );
  });

  it("keeps a lumpy single crown as one tree", () => {
    const cell = 3;
    const w = 20;
    const h = 20;
    const values = new Uint8Array(w * h);
    const paint = (cx, cy, rx, top) => {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const r = Math.hypot((x - cx) / rx, (y - cy) / rx);
          if (r <= 1) {
            const hgt = Math.max(3, Math.round(top * (1 - 0.15 * r)));
            if (hgt > values[y * w + x]) values[y * w + x] = hgt;
          }
        }
      }
    };
    // Two peaks 6 m apart with a 1 m dip: one tree, not two.
    paint(8, 10, 3, 16);
    paint(10, 10, 3, 15);
    const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : values[y * w + x] || 0);
    const trees = segmentTrees(pixelsOf(w, h, values), at, w, cell, cell, 0);
    assert.equal(trees, null);
    const crowns = crownsFromChm(gridFromValues(cell, w, h, values), { segment: true });
    assert.equal(crowns.length, 1);
  });

  it("does not collapse a large split stand when the export is over budget", () => {
    const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
    const wholeLarge = { areaM2: 8000, heightM: 18, ringLonLat: ring };
    const large = [];
    for (let i = 0; i < 40; i++) {
      large.push({ areaM2: 200, heightM: 18, ringLonLat: ring, segId: 1, segTree: true });
    }
    large[0].whole = wholeLarge;
    const wholeSmall = { areaM2: 240, heightM: 10, ringLonLat: ring };
    const small = [];
    for (let i = 0; i < 10; i++) {
      small.push({ areaM2: 24, heightM: 10, ringLonLat: ring, segId: 2, segTree: true });
    }
    small[0].whole = wholeSmall;
    const rest = [];
    for (let i = 0; i < 20; i++) rest.push({ areaM2: 50, heightM: 8, ringLonLat: ring });
    const out = fitSegments(large.concat(small, rest), 55);
    assert.equal(out.filter((c) => c.segId === 1).length, 40, "large stand stays split");
    assert.equal(out.some((c) => c === wholeLarge), false);
    assert.equal(out.filter((c) => c.segId === 2).length, 0, "small group reverts");
    assert.equal(out.some((c) => c === wholeSmall), true);
    // minCover is 22 (20 leftover + 2 wholes). Expanding the 40-tree stand
    // costs 39, so it still fits at 61 without dropping leftover cover.
    const kept = trimSegmentedCrowns(large.concat(small, rest), 61);
    assert.equal(kept.filter((c) => c.segId === 1).length, 40, "trim keeps the large stand split");
    assert.equal(kept.filter((c) => c.segId === 2).length, 0, "trim reverts the small group");
    assert.equal(kept.filter((c) => c.areaM2 === 50).length, 20, "trim does not drop leftover cover");
  });

  it("splits a gap-filled hammock from the pre-fill treetops", () => {
    const cell = 3;
    const w = 40;
    const h = 40;
    const peaked = new Uint8Array(w * h);
    for (let y = 4; y < 34; y++) {
      for (let x = 4; x < 34; x++) peaked[y * w + x] = 17;
    }
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 4; col++) {
        const x = 10 + col * 4;
        const y = 10 + row * 4;
        peaked[y * w + x] = 19;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < w && ny < h && peaked[ny * w + nx] < 18) peaked[ny * w + nx] = 18;
        }
      }
    }
    // Aerial fill flattens the saddles to one 17 m plateau.
    const filled = new Uint8Array(peaked.length);
    for (let i = 0; i < peaked.length; i++) if (peaked[i]) filled[i] = 17;
    const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : filled[y * w + x] || 0);
    const peak = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : peaked[y * w + x] || 0);
    const pixels = pixelsOf(w, h, filled);
    const flat = segmentTrees(pixels, at, w, cell, cell, 0);
    assert.ok(!flat || flat.length < 4, "a flat fill without pre-fill tops stays one mass");
    const trees = segmentTrees(pixels, at, w, cell, cell, 0, peak);
    assert.ok(trees && trees.length >= 12, "pre-fill tops " + (trees && trees.length));
    const areas = trees.map((g) => g.length * cell * cell).sort((a, b) => b - a);
    assert.ok(areas[0] < 2500, "largest piece " + areas[0]);
    const grid = gridFromValues(cell, w, h, filled);
    grid.topValues = peaked;
    const crowns = crownsFromChm(grid, { segment: true });
    assert.ok(crowns.length >= 12, "crowns " + crowns.length);
    assert.ok(Math.max(...crowns.map((c) => c.areaM2)) < 2500, "largest crown " + Math.max(...crowns.map((c) => c.areaM2)));
  });

  it("splits an oversize gap-filled woods after the 100,000 m² cap", () => {
    // Bigger than SEG_MAX_M2, so a single segmentTrees call used to return
    // null and the 12,000 m² grid-cut shipped huge unsplit pieces.
    const cell = 3;
    const w = 120;
    const h = 120;
    const peaked = new Uint8Array(w * h);
    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) peaked[y * w + x] = 17;
    }
    let tops = 0;
    for (let y = 10; y < h - 10; y += 8) {
      for (let x = 10; x < w - 10; x += 8) {
        peaked[y * w + x] = 19;
        tops++;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx;
          const ny = y + dy;
          if (peaked[ny * w + nx] < 18) peaked[ny * w + nx] = 18;
        }
      }
    }
    const filled = new Uint8Array(peaked.length);
    for (let i = 0; i < peaked.length; i++) if (peaked[i]) filled[i] = 17;
    const area = pixelsOf(w, h, filled).length * cell * cell;
    assert.ok(area > 100000, "stand area " + area);
    const grid = gridFromValues(cell, w, h, filled);
    grid.topValues = peaked;
    const crowns = crownsFromChm(grid, { segment: true, noCap: true });
    const largest = Math.max(...crowns.map((c) => c.areaM2));
    assert.ok(crowns.length >= Math.min(40, tops), "crowns " + crowns.length + " tops " + tops);
    assert.ok(largest < 4000, "largest crown " + largest);
    assert.ok(crowns.filter((c) => c.segTree).length >= 40, "segmented " + crowns.filter((c) => c.segTree).length);
  });

  it("reverts a large stand as a whole instead of dropping some of its trees", () => {
    const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
    const wholeLarge = { areaM2: 8000, heightM: 18, ringLonLat: ring };
    const large = [];
    for (let i = 0; i < 40; i++) {
      large.push({ areaM2: 200, heightM: 18, ringLonLat: ring, segId: 1, segTree: true });
    }
    large[0].whole = wholeLarge;
    const rest = [];
    for (let i = 0; i < 20; i++) rest.push({ areaM2: 50, heightM: 8, ringLonLat: ring });
    const out = trimSegmentedCrowns(large.concat(rest), 25);
    assert.equal(out.filter((c) => c.segId === 1).length, 0, "large group is not kept in part");
    assert.equal(out.some((c) => c === wholeLarge), true, "the stand goes back to its whole outline");
    assert.ok(out.length <= 25, "fits the cap " + out.length);
    assert.equal(out.filter((c) => c.segId != null).length, 0);
    assert.equal(out.filter((c) => c.areaM2 === 50).length, 20, "leftover cover stays");
  });

  it("does not drop leftover cover to keep a split that does not fit", () => {
    const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
    const whole = { areaM2: 500, heightM: 12, ringLonLat: ring };
    const group = [];
    for (let i = 0; i < 10; i++) {
      group.push({ areaM2: 50, heightM: 12, ringLonLat: ring, segId: 1, segTree: true });
    }
    group[0].whole = whole;
    const rest = [];
    for (let i = 0; i < 20; i++) rest.push({ areaM2: 40, heightM: 8, ringLonLat: ring });
    // minCover is 21; expanding the group costs 9 and would need 30 slots.
    const out = trimSegmentedCrowns(group.concat(rest), 25);
    assert.equal(out.some((c) => c === whole), true, "group reverts");
    assert.equal(out.filter((c) => c.segId === 1).length, 0);
    assert.equal(out.filter((c) => c.areaM2 === 40).length, 20, "all leftover cover stays");
    assert.ok(out.length <= 25, "fits the cap " + out.length);
  });

  it("spends leftover slots on the largest stand first and keeps leftover trees", () => {
    const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
    const wholeA = { areaM2: 8000, heightM: 18, ringLonLat: ring };
    const wholeB = { areaM2: 3000, heightM: 14, ringLonLat: ring };
    const a = [];
    for (let i = 0; i < 20; i++) a.push({ areaM2: 400, heightM: 18, ringLonLat: ring, segId: 1, segTree: true });
    a[0].whole = wholeA;
    const b = [];
    for (let i = 0; i < 8; i++) b.push({ areaM2: 375, heightM: 14, ringLonLat: ring, segId: 2, segTree: true });
    b[0].whole = wholeB;
    const rest = [];
    for (let i = 0; i < 10; i++) rest.push({ areaM2: 40, heightM: 8, ringLonLat: ring });
    // minCover is 12; spare 19 is enough for A (cost 19) but not also B (cost 7).
    const out = trimSegmentedCrowns(a.concat(b, rest), 31);
    assert.equal(out.filter((c) => c.segId === 1).length, 20, "largest stand is split");
    assert.equal(out.some((c) => c === wholeB), true, "smaller stand stays one outline");
    assert.equal(out.filter((c) => c.segId === 2).length, 0);
    assert.equal(out.filter((c) => c.areaM2 === 40).length, 10, "leftover trees stay");
    assert.equal(out.length, 31);
  });

  it("does not drop leftover trees when even the wholes exceed the cap", () => {
    const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
    const whole = { areaM2: 8000, heightM: 18, ringLonLat: ring };
    const group = [];
    for (let i = 0; i < 10; i++) {
      group.push({ areaM2: 800, heightM: 18, ringLonLat: ring, segId: 1, segTree: true });
    }
    group[0].whole = whole;
    const rest = [];
    for (let i = 0; i < 30; i++) rest.push({ areaM2: 40, heightM: 8, ringLonLat: ring });
    const out = trimSegmentedCrowns(group.concat(rest), 20);
    assert.equal(out.some((c) => c === whole), true, "stand stays one outline");
    assert.equal(out.filter((c) => c.segId === 1).length, 0);
    assert.equal(out.filter((c) => c.areaM2 === 40).length, 30, "every leftover tree stays");
  });

  it("honors the outline cap when there is no stand split to protect", () => {
    const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
    const rest = [];
    for (let i = 0; i < 30; i++) rest.push({ areaM2: 40 + i, heightM: 8, ringLonLat: ring });
    const out = trimSegmentedCrowns(rest, 20);
    assert.equal(out.length, 20, "output stays at the cap");
    assert.equal(Math.min(...out.map((c) => c.areaM2)), 50, "smallest leftover trees are the ones dropped");
  });

  it("cuts a large unsplit stand into as many pieces as the leftover budget allows", () => {
    const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
    const part = (area) => ({ areaM2: area, heightM: 18, ringLonLat: ring });
    const whole = part(8000);
    whole.cuts = { 2: [part(4000), part(4000)], 4: [part(2000), part(2000), part(2000), part(2000)] };
    const group = [];
    for (let i = 0; i < 40; i++) group.push({ areaM2: 200, heightM: 18, ringLonLat: ring, segId: 1, segTree: true });
    group[0].whole = whole;
    const rest = [];
    for (let i = 0; i < 20; i++) rest.push({ areaM2: 40, heightM: 8, ringLonLat: ring });
    // minCover is 21; spare 3 can take the 4-piece cut (cost 3) but not 40 trees (cost 39).
    const out = trimSegmentedCrowns(group.concat(rest), 24);
    assert.equal(out.filter((c) => c.areaM2 === 2000).length, 4, "largest mass is cut to budget-sized pieces");
    assert.equal(out.filter((c) => c.segId === 1).length, 0, "full tree split did not take the slots");
    assert.equal(out.some((c) => c === whole), false, "the 8,000 m² whole does not ship");
    assert.equal(out.filter((c) => c.areaM2 === 40).length, 20, "leftover trees stay");
    assert.equal(out.length, 24);
  });

  it("cuts a large unsegmented stand when leftover slots remain", () => {
    const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
    const part = (area) => ({ areaM2: area, heightM: 16, ringLonLat: ring });
    const blob = part(6000);
    blob.cuts = { 3: [part(2000), part(2000), part(2000)] };
    const rest = [blob];
    for (let i = 0; i < 10; i++) rest.push({ areaM2: 40, heightM: 8, ringLonLat: ring });
    // minCover is 11; spare 2 is enough for the 3-piece cut.
    const out = trimSegmentedCrowns(rest, 13);
    assert.equal(out.filter((c) => c.areaM2 === 2000).length, 3);
    assert.equal(out.some((c) => c === blob), false);
    assert.equal(out.filter((c) => c.areaM2 === 40).length, 10);
    assert.equal(out.length, 13);
  });

  it("does not upgrade a woods over the 12,000 m² floor to trees, and still splits a hammock", () => {
    const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
    const part = (area) => ({ areaM2: area, heightM: 18, ringLonLat: ring });
    const wholeHuge = part(60000);
    wholeHuge.cuts = { 2: [part(30000), part(30000)], 30: Array.from({ length: 30 }, () => part(2000)) };
    const huge = [];
    for (let i = 0; i < 400; i++) huge.push({ areaM2: 150, heightM: 18, ringLonLat: ring, segId: 1, segTree: true });
    huge[0].whole = wholeHuge;
    const wholeMid = part(6000);
    wholeMid.cuts = { 3: [part(2000), part(2000), part(2000)] };
    const mid = [];
    for (let i = 0; i < 32; i++) mid.push({ areaM2: 180, heightM: 16, ringLonLat: ring, segId: 2, segTree: true });
    mid[0].whole = wholeMid;
    const rest = [];
    for (let i = 0; i < 20; i++) rest.push({ areaM2: 40, heightM: 8, ringLonLat: ring });
    // minCover is 22. Spare can afford 400 trees from the 60,000 m² woods,
    // but that woods stays on its 30-piece cut; the 6,000 m² hammock, under
    // the official 12,000 m² floor, upgrades to trees.
    const out = trimSegmentedCrowns(huge.concat(mid, rest), 800);
    assert.equal(out.filter((c) => c.areaM2 === 2000 && c.segId == null).length, 30, "huge woods stays a coarse cut");
    assert.equal(out.filter((c) => c.segId === 1).length, 0, "huge woods is not upgraded to trees");
    assert.equal(out.filter((c) => c.segId === 2).length, 32, "hammock under 12,000 m² is split into trees");
    assert.equal(out.filter((c) => c.areaM2 === 40).length, 20, "leftover trees stay");
  });

  it("uses leftover slots to tree-split official tiles under 2,000 m²", () => {
    const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
    const whole = { areaM2: 1800, heightM: 16, ringLonLat: ring };
    const tile = [];
    for (let i = 0; i < 8; i++) tile.push({ areaM2: 225, heightM: 16, ringLonLat: ring, segId: 1, segTree: true });
    tile[0].whole = whole;
    const rest = [];
    for (let i = 0; i < 10; i++) rest.push({ areaM2: 40, heightM: 8, ringLonLat: ring });
    // minCover is 11; spare 7 is exactly the tree-split cost of the tile.
    const out = trimSegmentedCrowns(tile.concat(rest), 18);
    assert.equal(out.filter((c) => c.segId === 1).length, 8, "tile is split into trees");
    assert.equal(out.filter((c) => c.areaM2 === 40).length, 10, "leftover trees stay");
    assert.equal(out.length, 18);
  });

  it("cuts a large woods into budget pieces that follow crown shapes, not 42 m tiles", () => {
    // Texas live oak: a reserved ~2,000 m² complete cut used tilePixels, so
    // the dense stand shipped as 42 m squares. Cluster watershed trees and
    // assign stand cells to the nearest treetop instead.
    const cell = 3;
    const w = 52;
    const h = 52;
    const values = new Uint8Array(w * h);
    for (let y = 2; y < 50; y++) {
      for (let x = 2; x < 50; x++) values[y * w + x] = 17;
    }
    const area = 48 * 48 * cell * cell;
    assert.ok(area >= 12000, "fixture area " + area);
    // Irregular spacing so a Voronoi cut is not itself an axis-aligned grid.
    const peaks = [
      [8, 8],
      [20, 7],
      [36, 10],
      [11, 22],
      [28, 24],
      [42, 20],
      [7, 38],
      [22, 41],
      [39, 36],
    ];
    for (const [x, y] of peaks) {
      values[y * w + x] = 19;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx >= 0 && ny >= 0 && nx < w && ny < h && values[ny * w + nx] < 18) values[ny * w + nx] = 18;
      }
    }
    const crowns = crownsFromChm(gridFromValues(cell, w, h, values), { segment: true, noCap: true });
    const host = crowns.find((c) => c.whole && c.whole.cuts);
    assert.ok(host, "stand should carry budget cuts");
    const cuts = host.whole.cuts;
    const keys = Object.keys(cuts);
    assert.ok(keys.length >= 1, "cuts " + keys.join(","));
    function openRing(ring) {
      if (!ring || ring.length < 2) return ring || [];
      const closed = ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];
      return closed ? ring.slice(0, -1) : ring;
    }
    function isAxisRect(open) {
      if (!open || open.length !== 4) return false;
      for (let i = 0; i < 4; i++) {
        const a = open[i];
        const b = open[(i + 1) % 4];
        const dx = Math.abs(a[0] - b[0]);
        const dy = Math.abs(a[1] - b[1]);
        if (dx > 1e-6 && dy > 1e-6) return false;
      }
      return true;
    }
    let checked = 0;
    let rectangles = 0;
    for (const key of keys) {
      const parts = cuts[key];
      assert.ok(parts.length >= 2, "cut " + key + " parts " + parts.length);
      for (const part of parts) {
        checked++;
        if (isAxisRect(openRing(part.ringLonLat))) rectangles++;
      }
    }
    assert.ok(checked >= 2, "checked parts " + checked);
    assert.ok(rectangles === 0, "budget pieces must not be 42 m rectangles, rectangles=" + rectangles + " of " + checked);
  });
});

