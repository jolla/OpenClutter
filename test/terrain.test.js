"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  geoFrame,
  llToPx,
  cornerClipboard,
  llToClipboard,
  metersPerDeg,
  esriContentExtent,
  lockIsotropicImagery,
  geodesicSpans,
  IMAGERY_MAX_SIDE_DEV,
} = require("../netlify/lib/geo-frame");
const {
  terrainFromSamples,
  TERRAIN_DB_PER_M,
  terrainAttenDb,
  depressWaterBasins,
  parseDemSamples,
  terrainBundleFields,
  noteMissingTerrain,
  chooseGrid,
  pastePlanQuadBudget,
  squareMeterAxes,
  formatCellM,
  fetchDemSamples,
  fetchTerrainDem,
  samplesFromFineGrid,
  setDemCacheDir,
  setDemCacheLimits,
  DEM_CACHE_MAX_BYTES,
  DEM_CACHE_TTL_MS,
  isDevDemHost,
  frameHas3dep,
  DEP3_PROBE_SAMPLES,
  GLO30_CREDIT,
  normalizeTerrainResolution,
  RAISED_KEYS,
  SLOPED_KEYS,
  TERRAIN_FILENAME,
  MAX_GRID,
  TARGET_CELL_M,
  SAMPLE_COUNT,
  TERRAIN_RESOLUTIONS,
  PASTE_SOFT_GRID,
  ABSOLUTE_MAX_GRID,
  ABSOLUTE_MAX_SAMPLES,
  PASTE_BUILD_MAX_QUADS,
  TERRAIN_PASTE_JSON_MAX,
  TERRAIN_PASTE_MAX_FLOORS,
  TERRAIN_PASTE_MAX_BYTES,
  DEV_PASTE_MAX_FLOORS,
  DEV_PASTE_MAX_BYTES,
  parseTerrainFloorOverride,
  LAMBDA_SYNC_PAYLOAD_MAX,
  EXPORT_PAYLOAD_BUDGET,
  estimateBundlePayload,
  maxPasteJsonForCompanion,
  MIN_CELL_M,
  terrainResolutionNotes,
  fitPasteAxes,
  LIFT_RELIEF_M,
  siteWarrantsLift,
  demUnderFootprint,
  slopeTopUnderRing,
  slopeSeatUnderRing,
  splitRingByFloor,
  SPLIT_FLOOR_M,
  SPLIT_MAX_PIECES,
  pasteableQuad,
  planarSlopedRamp,
  slopeCornerGap,
  slopedRing,
} = require("../netlify/lib/terrain");
const { buildClutter } = require("../netlify/lib/pipeline");
const { pointInRing } = require("../netlify/lib/poly-clip");
const { unzipStore } = require("../netlify/lib/zip-store");
const { canopyHitsGrid } = require("./canopy-grid");
const pasteSample = require("./fixtures/hamina-raised-sloped-clipboard-sample.json");

function pointInOrOn(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const dx = xj - xi;
    const dy = yj - yi;
    const cross = (x - xi) * dy - (y - yi) * dx;
    if (Math.abs(cross) <= 1e-3 * Math.max(1, Math.hypot(dx, dy))) {
      const dot = (x - xi) * dx + (y - yi) * dy;
      const len2 = dx * dx + dy * dy;
      if (dot >= -1e-3 && dot <= len2 + 1e-3) return true;
    }
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-20) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function signedArea(ring) {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i];
    const q = ring[(i + 1) % ring.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

/** Jerry's working Planner Plus paste: open convex CCW quads, not closed GeoJSON rings. */
function assertOpenQuad(ring, dim) {
  assert.equal(ring.length, 4);
  for (let i = 0; i < 4; i++) {
    const p = ring[i];
    const q = ring[(i + 1) % 4];
    assert.equal(p.length, dim);
    assert.ok(p[0] !== q[0] || p[1] !== q[1]);
    const r = ring[(i + 2) % 4];
    const cross = (q[0] - p[0]) * (r[1] - q[1]) - (q[1] - p[1]) * (r[0] - q[0]);
    assert.ok(cross > 0, "convex CCW corner");
  }
  assert.ok(signedArea(ring) > 0);
}

/**
 * Sloped floors are planar ramps, the same shape as the native Hamina paste.
 * Both corners of the first edge share the smaller stored z (the low ground).
 * Both corners of the opposite edge share the larger stored z (higher ground).
 * Four different corner heights are rejected.
 */
function assertSlopedRamp(ring) {
  assert.equal(planarSlopedRamp(ring), true);
  for (const p of ring) assert.ok(p[2] >= 0);
}

function gridSamples(frame, zAt) {
  const samples = [];
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 6; c++) {
      const lon = frame.west + ((c + 0.5) / 6) * (frame.east - frame.west);
      const lat = frame.south + ((r + 0.5) / 6) * (frame.north - frame.south);
      samples.push({ lon, lat, z: zAt(r, c, lon, lat) });
    }
  }
  return samples;
}

function assertFrameSpan(zones, frame) {
  const corners = cornerClipboard(frame);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const z of zones) {
    for (const p of z.area.coordinates[0]) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
  }
  assert.ok(Math.abs(maxX - corners.ne[0]) < 0.05, "NE x " + maxX);
  assert.ok(Math.abs(maxY - corners.ne[1]) < 0.05, "NE y " + maxY);
  assert.ok(Math.abs(minX - corners.sw[0]) < 0.05, "SW x " + minX);
  assert.ok(Math.abs(minY - corners.sw[1]) < 0.05, "SW y " + minY);
}

describe("3DEP terrain clipboard", () => {
  it("turns a flat DEM into raisedFloorZones on the clipboard meter frame", () => {
    const frame = geoFrame({ west: -87.922, south: 42.89, east: -87.912, north: 42.903, name: "Flat" });
    const terrain = terrainFromSamples(gridSamples(frame, () => 214.2), frame);
    assert.ok(terrain);
    assert.equal(terrain.sloped, 0);
    assert.equal(terrain.terrainStyle, "sloped");
    const [cols, rows] = chooseGrid(terrain.reliefM);
    assert.equal(terrain.raised, cols * rows);
    assert.ok(terrain.raised <= PASTE_SOFT_GRID * PASTE_SOFT_GRID);
    assert.ok(terrain.raised > 4);
    assert.equal(terrain.reliefM, 0);
    assert.equal(terrain.clipboard.header.type, "HaminaClipboard");
    assert.equal(terrain.clipboard.attenuatingZones.length, 0);
    assert.equal(terrain.clipboard.slopedFloors.length, 0);
    for (const z of terrain.clipboard.raisedFloorZones) {
      assert.deepEqual(Object.keys(z), RAISED_KEYS);
      assert.equal(z.area.type, "Polygon");
      assert.equal(z.height, 0);
      assert.equal(z.attenuationDbPerMeter, TERRAIN_DB_PER_M);
      assert.equal(z.slabOnly, false);
      assertOpenQuad(z.area.coordinates[0], 2);
    }
    assertFrameSpan(terrain.clipboard.raisedFloorZones, frame);
    const fields = terrainBundleFields(terrain, []);
    assert.equal(fields.terrainFilename, TERRAIN_FILENAME);
    assert.equal(fields.terrainClipboard.raisedFloorZones.length, terrain.raised);
    assert.match(fields.terrainStatus, /Terrain sloped 20×20/);
    assert.match(fields.terrainStatus, /Copy terrain/);
    assert.match(fields.terrainStatus, /paste it in Planner Plus/);
    assert.match(fields.terrainStatus, /Do not import it as OpenIntent/);
    assert.equal(/terrain-clipboard\.json/.test(fields.terrainStatus), false);
  });

  it("requests solid floors, not slab-only, on pads and sloped ramps", () => {
    assert.equal(pasteSample.raisedFloorZones[0].slabOnly, false);
    assert.equal(pasteSample.slopedFloors[0].slabOnly, false);
    const frame = geoFrame({ west: -87.922, south: 42.89, east: -87.912, north: 42.903, name: "Solid" });
    const flat = terrainFromSamples(gridSamples(frame, () => 200), frame);
    const layered = terrainFromSamples(gridSamples(frame, (r) => 180 + r * 8), frame, { terrainStyle: "raised" });
    assert.equal(layered.terrainStyle, "raised");
    assert.equal(layered.clipboard.slopedFloors.length, 0);
    assert.ok(layered.clipboard.raisedFloorZones.length >= 1);
    assert.ok(layered.clipboard.raisedFloorZones.length <= 400);
    for (const z of layered.clipboard.raisedFloorZones) assert.equal(z.slabOnly, false);
    const sloped = terrainFromSamples(gridSamples(frame, (r) => 180 + r * 8), frame, { terrainStyle: "sloped" });
    assert.ok(flat.clipboard.raisedFloorZones.length >= 1);
    assert.equal(flat.clipboard.slopedFloors.length, 0);
    for (const z of flat.clipboard.raisedFloorZones) assert.equal(z.slabOnly, false);
    assert.ok(sloped.clipboard.slopedFloors.length >= 1);
    for (const z of sloped.clipboard.slopedFloors) {
      assert.equal(z.slabOnly, false);
      assertSlopedRamp(z.area.coordinates[0]);
    }
    for (const z of sloped.clipboard.raisedFloorZones) assert.equal(z.slabOnly, false);
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [] },
      treePoints: [],
      name: "Solid",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain: sloped,
    });
    assert.equal(unzipStore(built.zip)["README.txt"], undefined);
    assert.equal(unzipStore(built.zip)["terrain-clipboard.json"], undefined);
    const clip = built.terrain.clipboard;
    const zones = clip.raisedFloorZones.concat(clip.slopedFloors);
    assert.ok(zones.length >= 1);
    assert.ok(zones.every((z) => z.slabOnly === false));
  });

  it("applies TERRAIN_DB_PER_M to every raised and sloped zone on every host", () => {
    assert.equal(TERRAIN_DB_PER_M, 20);
    assert.equal(terrainAttenDb(), TERRAIN_DB_PER_M);
    const frame = geoFrame({ west: -87.922, south: 42.89, east: -87.912, north: 42.903, name: "Atten" });
    const sloped = terrainFromSamples(gridSamples(frame, (r) => 180 + r * 8), frame, {
      terrainStyle: "sloped",
    });
    const raised = terrainFromSamples(gridSamples(frame, (r) => 180 + r * 8), frame, {
      terrainStyle: "raised",
    });
    const flat = terrainFromSamples(gridSamples(frame, () => 200), frame, { terrainStyle: "sloped" });
    const zones = []
      .concat(sloped.clipboard.raisedFloorZones)
      .concat(sloped.clipboard.slopedFloors)
      .concat(raised.clipboard.raisedFloorZones)
      .concat(raised.clipboard.slopedFloors)
      .concat(flat.clipboard.raisedFloorZones)
      .concat(flat.clipboard.slopedFloors);
    assert.ok(zones.length >= 1);
    assert.ok(sloped.clipboard.slopedFloors.length >= 1, "sloped style emits ramps");
    assert.ok(raised.clipboard.raisedFloorZones.length >= 1, "raised style emits pads");
    assert.ok(flat.clipboard.raisedFloorZones.length >= 1, "flat ground emits pads");
    for (const z of zones) {
      assert.equal(z.attenuationDbPerMeter, TERRAIN_DB_PER_M);
      assert.equal(z.slabOnly, false);
      assert.notEqual(z.attenuationDbPerMeter, 0);
    }
    const zeroAtten = zones.filter((z) => z.attenuationDbPerMeter === 0);
    assert.equal(zeroAtten.length, 0, "no terrain zone at 0 dB/m");
  });

  it("turns a sloped DEM into slopedFloors with xyz vertices", () => {
    const frame = geoFrame({ west: -87.922, south: 42.89, east: -87.912, north: 42.903, name: "Slope" });
    const terrain = terrainFromSamples(
      gridSamples(frame, (r) => 180 + r * 4),
      frame,
      { terrainResolution: "default", terrainStyle: "sloped" }
    );
    assert.ok(terrain);
    assert.ok(terrain.reliefM > 2);
    const [cols, rows] = chooseGrid(terrain.reliefM, frame, "default");
    assert.equal(terrain.raised + terrain.sloped, cols * rows);
    assert.ok(terrain.sloped > 9);
    assert.ok(terrain.sloped <= ABSOLUTE_MAX_GRID * ABSOLUTE_MAX_GRID);
    for (const z of terrain.clipboard.slopedFloors) {
      assert.deepEqual(Object.keys(z), SLOPED_KEYS);
      assert.equal(z.area.type, "Polygon");
      assert.equal(z.attenuationDbPerMeter, TERRAIN_DB_PER_M);
      assert.equal(z.crowdEnabled, false);
      assert.equal(z.drawStairs, false);
      assert.equal(z.slabOnly, false);
      assert.equal(z.crowdHeight, 0);
      assert.equal(z.crowdAttenuationDbPerMeter, 0);
      assertSlopedRamp(z.area.coordinates[0]);
      const ring = z.area.coordinates[0];
      const lowY = Math.min(ring[0][1], ring[1][1]);
      const highY = Math.min(ring[2][1], ring[3][1]);
      assert.ok(lowY < highY, "north-rising grade stores the smaller z on the south edge");
    }
    assertFrameSpan(terrain.clipboard.slopedFloors.concat(terrain.clipboard.raisedFloorZones), frame);
  });

  it("stacks raised layers on a slope and keeps the sloped mesh behind terrainStyle", () => {
    const frame = geoFrame({ west: -87.922, south: 42.89, east: -87.912, north: 42.903, name: "Stack" });
    const layered = terrainFromSamples(gridSamples(frame, (r) => 100 + r * 6), frame, {
      terrainResolution: "default",
      terrainStyle: "raised",
    });
    const implicit = terrainFromSamples(gridSamples(frame, (r) => 100 + r * 6), frame, {
      terrainResolution: "default",
    });
    assert.equal(implicit.terrainStyle, "sloped");
    assert.ok(implicit.sloped > 9);
    assert.equal(layered.terrainStyle, "raised");
    assert.equal(layered.sloped, 0);
    assert.ok(layered.raised >= 2 && layered.raised <= 400);
    assert.ok(layered.raised < layered.gridCols * layered.gridRows);
    const zones = layered.clipboard.raisedFloorZones;
    const heights = zones.map((z) => z.height).sort((a, b) => a - b);
    assert.ok(heights[heights.length - 1] > heights[0]);
    const top = Math.max(...heights);
    const ne = cornerClipboard(frame).ne;
    let covers = 0;
    for (const z of zones) {
      const ring = z.area.coordinates[0];
      assertOpenQuad(ring, 2);
      assert.equal(z.slabOnly, false);
      assert.equal(z.attenuationDbPerMeter, TERRAIN_DB_PER_M);
      if (pointInOrOn(ring, ne[0], ne[1]) && z.height > 0) covers += 1;
    }
    assert.ok(covers >= 2, "high corner is in a stack of plates, got " + covers + " top " + top);
    assert.match(terrainBundleFields(layered, []).terrainStatus, /Terrain raised layers/);
    const sloped = terrainFromSamples(gridSamples(frame, (r) => 100 + r * 6), frame, {
      terrainResolution: "default",
      terrainStyle: "sloped",
    });
    assert.equal(sloped.terrainStyle, "sloped");
    assert.ok(sloped.sloped > 9);
    assert.match(terrainBundleFields(sloped, []).terrainStatus, /Terrain sloped/);
  });

  it("notes a soft miss without a terrain file", () => {
    const warnings = [];
    noteMissingTerrain(null, warnings);
    assert.match(warnings[0], /Terrain omitted/);
    noteMissingTerrain(null, warnings);
    assert.equal(warnings.length, 1);
    const fields = terrainBundleFields(null, ["Terrain omitted: timed out"]);
    assert.equal(fields.terrainFilename, null);
    assert.equal(fields.terrainClipboard, null);
    assert.match(fields.terrainStatus, /Terrain omitted: timed out/);
    assert.match(fields.terrainStatus, /OpenIntent zip is unchanged/);
  });

  it("turns a sloped sample grid into a few raised pads or xyz facets", () => {
    const frame = geoFrame({ west: -87.922, south: 42.89, east: -87.912, north: 42.903, name: "Oak" });
    const samples = [];
    for (let r = 0; r < 6; r++) {
      for (let c = 0; c < 6; c++) {
        samples.push({
          lon: frame.west + ((c + 0.5) / 6) * (frame.east - frame.west),
          lat: frame.south + ((r + 0.5) / 6) * (frame.north - frame.south),
          z: 210 + r * 1.1 + c * 0.15,
        });
      }
    }
    const terrain = terrainFromSamples(samples, frame);
    assert.ok(terrain);
    assert.ok(terrain.reliefM > 2);
    assert.equal(terrain.terrainStyle, "sloped");
    assert.ok(terrain.sloped >= 1);
    assert.equal(terrain.slopeGapM, 0);
    assert.ok(terrain.raised + terrain.sloped <= pastePlanQuadBudget());
    assert.equal(terrain.clipboard.header.type, "HaminaClipboard");
    assert.equal(terrain.clipboard.attenuatingZones.length, 0);
    for (const z of terrain.clipboard.slopedFloors) {
      const ring = z.area.coordinates[0];
      assertSlopedRamp(ring);
      assert.equal(z.slabOnly, false);
      assert.equal(z.crowdEnabled, false);
      assert.equal(z.drawStairs, false);
      assert.equal(z.attenuationDbPerMeter, TERRAIN_DB_PER_M);
      for (const p of ring) {
        assert.ok(p[0] <= 0.001 && p[0] >= -frame.widthM - 0.01);
        assert.ok(p[1] <= 0.001 && p[1] >= -frame.lengthM - 0.01);
      }
    }
    for (const z of terrain.clipboard.raisedFloorZones) {
      assertOpenQuad(z.area.coordinates[0], 2);
      assert.equal(z.slabOnly, false);
      assert.ok(z.height >= 0);
    }
  });

  it("uses the same open-quad conventions as a paste that Planner Plus accepts", () => {
    for (const z of pasteSample.raisedFloorZones) {
      assert.deepEqual(Object.keys(z), RAISED_KEYS);
      assertOpenQuad(z.area.coordinates[0], 2);
    }
    for (const z of pasteSample.slopedFloors) {
      assert.deepEqual(Object.keys(z), SLOPED_KEYS);
      assertSlopedRamp(z.area.coordinates[0]);
    }
    const frame = geoFrame({ west: -87.922, south: 42.89, east: -87.912, north: 42.903, name: "EW" });
    const terrain = terrainFromSamples(
      gridSamples(frame, (r, c) => 150 + c * 3),
      frame,
      { terrainResolution: "default", terrainStyle: "sloped" }
    );
    assert.equal(terrain.raised, 0);
    const [cols, rows] = chooseGrid(terrain.reliefM, frame, "default");
    assert.equal(terrain.sloped, cols * rows);
    assert.ok(terrain.sloped > 9);
    assert.ok(terrain.sloped <= MAX_GRID * MAX_GRID);
    for (const z of terrain.clipboard.slopedFloors) {
      assert.deepEqual(Object.keys(z), SLOPED_KEYS);
      const ring = z.area.coordinates[0];
      assertSlopedRamp(ring);
      const lowX = Math.min(ring[0][0], ring[1][0]);
      const highX = Math.min(ring[2][0], ring[3][0]);
      assert.ok(lowX < highX, "east-rising grade stores the smaller z on the west edge");
    }
    for (const z of terrain.clipboard.raisedFloorZones) assertOpenQuad(z.area.coordinates[0], 2);

    const towardWest = terrainFromSamples(
      gridSamples(frame, (r, c) => 400 - c * 4),
      frame,
      { terrainResolution: "default", terrainStyle: "sloped" }
    );
    assert.ok(towardWest.sloped > 9);
    for (const z of towardWest.clipboard.slopedFloors) {
      const ring = z.area.coordinates[0];
      assertSlopedRamp(ring);
      const lowX = (ring[0][0] + ring[1][0]) / 2;
      const highX = (ring[2][0] + ring[3][0]) / 2;
      assert.ok(lowX > highX, "west-rising grade stores the smaller z on the east edge");
    }
    const towardSouth = terrainFromSamples(
      gridSamples(frame, (r) => 400 - r * 4),
      frame,
      { terrainResolution: "default", terrainStyle: "sloped" }
    );
    assert.ok(towardSouth.sloped > 9);
    for (const z of towardSouth.clipboard.slopedFloors) {
      const ring = z.area.coordinates[0];
      assertSlopedRamp(ring);
      const lowY = (ring[0][1] + ring[1][1]) / 2;
      const highY = (ring[2][1] + ring[3][1]) / 2;
      assert.ok(lowY > highY, "south-rising grade stores the smaller z on the north edge");
    }
  });

  it("parses 3DEP getSamples and keeps terrain out of the OpenIntent zip path", () => {
    const parsed = parseDemSamples({
      samples: [
        { location: { x: -87.92, y: 42.9 }, value: "215.2" },
        { location: { x: 0, y: 0 }, value: "nope" },
      ],
    });
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].z, 215.2);
    const frame = geoFrame({ west: -87.93, south: 42.89, east: -87.91, north: 42.91, name: "T" });
    const samples = [];
    for (let i = 0; i < 8; i++) {
      samples.push({
        lon: frame.west + (i % 4) * 0.004,
        lat: frame.south + Math.floor(i / 4) * 0.008,
        z: 200 + i,
      });
    }
    const terrain = terrainFromSamples(samples, frame);
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [] },
      treePoints: [],
      name: "Terrain",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain,
    });
    const files = unzipStore(built.zip);
    assert.equal(files["terrain-clipboard.json"], undefined);
    assert.equal(built.clipboard.raisedFloorZones.length, 0);
    assert.equal(built.clipboard.slopedFloors.length, 0);
    const oi = JSON.stringify(built.openintent);
    assert.equal(oi.includes("raisedFloorZones"), false);
    assert.match(built.alignment, /Copy terrain is a separate paste/);
    const clip = built.terrain.clipboard;
    assert.ok(clip.raisedFloorZones.length + clip.slopedFloors.length >= 1);
    assert.equal(clip.header.type, "HaminaClipboard");
  });
});

describe("sloped floor winding", () => {
  function node(x, y, z) {
    return { x, y, zRel: z };
  }

  /** Clipboard rectangle: x increases east, y increases north. */
  const sw = [-10, -8];
  const se = [-2, -8];
  const ne = [-2, -1];
  const nw = [-10, -1];

  function ringOf(zsw, zse, zne, znw) {
    return slopedRing(node(sw[0], sw[1], zsw), node(se[0], se[1], zse), node(ne[0], ne[1], zne), node(nw[0], nw[1], znw));
  }

  function cornerName(p) {
    const west = p[0] === sw[0];
    const south = p[1] === sw[1];
    if (west && south) return "sw";
    if (!west && south) return "se";
    if (!west && !south) return "ne";
    return "nw";
  }

  function assertGrade(ring, order, lowZ, highZ) {
    assert.equal(pasteableQuad(ring), true);
    assertSlopedRamp(ring);
    assert.equal(ring.map(cornerName).join(","), order);
    assert.equal(ring[0][2], lowZ);
    assert.equal(ring[1][2], lowZ);
    assert.equal(ring[2][2], highZ);
    assert.equal(ring[3][2], highZ);
    assert.ok(ring[0][2] < ring[2][2]);
  }

  it("emits a pasteable CCW ramp for every grade in Hamina's frame", () => {
    // zRel is meters above the low corner. The first edge is that low ground.
    assertGrade(ringOf(0, 0, 6, 6), "sw,se,ne,nw", 0, 6);
    assertGrade(ringOf(6, 6, 0, 0), "ne,nw,sw,se", 0, 6);
    assertGrade(ringOf(0, 6, 6, 0), "nw,sw,se,ne", 0, 6);
    assertGrade(ringOf(6, 0, 0, 6), "se,ne,nw,sw", 0, 6);
    // East corners already agree, so the ramp is east-west even though the
    // raw corners are not one height. East is high, so the west edge is first.
    const eastRise = ringOf(0, 4, 5, 1);
    assert.equal(planarSlopedRamp(eastRise), true);
    assert.equal(eastRise.map(cornerName).join(","), "nw,sw,se,ne");
    assert.equal(eastRise[0][2], 0.5);
    assert.equal(eastRise[1][2], 0.5);
    assert.equal(eastRise[2][2], 4.5);
    assert.equal(eastRise[3][2], 4.5);
    // North and south corners already agree. South is high, so the north edge is first.
    const southRise = ringOf(5, 4, 0, 1);
    assert.equal(planarSlopedRamp(southRise), true);
    assert.equal(southRise.map(cornerName).join(","), "ne,nw,sw,se");
    assert.equal(southRise[0][2], 0.5);
    assert.equal(southRise[1][2], 0.5);
    assert.equal(southRise[2][2], 4.5);
    assert.equal(southRise[3][2], 4.5);
    const twisted = [
      [0, 0, 0],
      [1, 0, 1],
      [1, 1, 4],
      [0, 1, 2],
    ];
    assert.equal(planarSlopedRamp(twisted), false);
  });

  function ringAt(corners, zsw, zse, zne, znw) {
    return slopedRing(
      node(corners.sw[0], corners.sw[1], zsw),
      node(corners.se[0], corners.se[1], zse),
      node(corners.ne[0], corners.ne[1], zne),
      node(corners.nw[0], corners.nw[1], znw)
    );
  }

  function assertElongatedGrade(corners, zsw, zse, zne, znw, order, lowZ, highZ) {
    const ring = ringAt(corners, zsw, zse, zne, znw);
    function cornerNameAt(p) {
      const west = p[0] === corners.sw[0];
      const south = p[1] === corners.sw[1];
      if (west && south) return "sw";
      if (!west && south) return "se";
      if (!west && !south) return "ne";
      return "nw";
    }
    assert.equal(pasteableQuad(ring), true);
    assertSlopedRamp(ring);
    assert.equal(ring.map(cornerNameAt).join(","), order);
    assert.equal(ring[0][2], lowZ);
    assert.equal(ring[2][2], highZ);
  }

  it("picks the axis whose corners already agree", () => {
    // 20 m east-west, 4 m north-south. The short face is steeper, but the east
    // and west corners already agree, so the planar ramp runs east-west.
    const wide = {
      sw: [0, 0],
      se: [20, 0],
      ne: [20, 4],
      nw: [0, 4],
    };
    assertElongatedGrade(wide, 0, 3, 4, 1, "nw,sw,se,ne", 0.5, 3.5);

    // 4 m east-west, 20 m north-south. North and south corners agree.
    const tall = {
      sw: [0, 0],
      se: [4, 0],
      ne: [4, 20],
      nw: [0, 20],
    };
    assertElongatedGrade(tall, 0, 1, 4, 3, "sw,se,ne,nw", 0.5, 3.5);
  });

  it("keeps the steeper north-south ramp when the corner residuals tie", () => {
    // Both axes miss the corners by 1 m. The north-south rise is steeper
    // on this short cell, so that ramp wins.
    const cell = {
      sw: [0, 0],
      se: [10, 0],
      ne: [10, 5],
      nw: [0, 5],
    };
    assertElongatedGrade(cell, 4, 2, 0, 2, "ne,nw,sw,se", 1, 3);
  });

  it("rejects the clockwise low-first orders", () => {
    const xyz = (xy, z) => [xy[0], xy[1], z];
    // North edge first, walked east: clockwise. The CCW walk of that edge starts at ne.
    const northLowClockwise = [xyz(nw, 0), xyz(ne, 0), xyz(se, 6), xyz(sw, 6)];
    // West edge first, walked north: clockwise. The CCW walk of that edge starts at nw.
    const westLowClockwise = [xyz(sw, 0), xyz(nw, 0), xyz(ne, 6), xyz(se, 6)];
    assert.equal(pasteableQuad(northLowClockwise), false);
    assert.equal(pasteableQuad(westLowClockwise), false);
    assert.equal(pasteableQuad(ringOf(6, 6, 0, 0)), true);
    assert.equal(pasteableQuad(ringOf(0, 6, 6, 0)), true);
  });

  function cornerSamples(frame, zAt) {
    const n = 6;
    const samples = [];
    for (let r = 0; r <= n; r++) {
      for (let c = 0; c <= n; c++) {
        samples.push({
          lon: frame.west + (c / n) * (frame.east - frame.west),
          lat: frame.south + (r / n) * (frame.north - frame.south),
          z: zAt(c, r),
        });
      }
    }
    return samples;
  }

  function label(p, ring) {
    const xs = ring.map((q) => q[0]);
    const ys = ring.map((q) => q[1]);
    const midX = (Math.min(...xs) + Math.max(...xs)) / 2;
    const midY = (Math.min(...ys) + Math.max(...ys)) / 2;
    const west = p[0] < midX;
    const south = p[1] < midY;
    if (west && south) return "sw";
    if (!west && south) return "se";
    if (!west && !south) return "ne";
    return "nw";
  }

  it("pastes every relief cell as a DEM-aligned ramp instead of a raised pad", () => {
    const frame = geoFrame({ west: -87.922, south: 42.89, east: -87.912, north: 42.903, name: "Grades" });
    const grades = [
      {
        name: "south low",
        zAt: (c, r) => 100 + r * 2,
        order: "sw,se,ne,nw",
        risesNorth: true,
      },
      {
        name: "north low",
        zAt: (c, r) => 100 + (6 - r) * 2,
        order: "ne,nw,sw,se",
        risesNorth: false,
      },
      {
        name: "west low",
        zAt: (c) => 100 + c * 2,
        order: "nw,sw,se,ne",
        risesEast: true,
      },
      {
        name: "east low",
        zAt: (c) => 100 + (6 - c) * 2,
        order: "se,ne,nw,sw",
        risesEast: false,
      },
    ];
    for (const grade of grades) {
      const terrain = terrainFromSamples(cornerSamples(frame, grade.zAt), frame, { terrainStyle: "sloped" });
      assert.ok(terrain.reliefM > 8 && terrain.reliefM < LIFT_RELIEF_M, grade.name + " relief " + terrain.reliefM);
      const [cols, rows] = chooseGrid(terrain.reliefM, frame);
      assert.equal(terrain.sloped, cols * rows, grade.name + " sloped");
      assert.equal(terrain.raised, 0, grade.name + " fell back to a raised pad");
      for (const zone of terrain.clipboard.slopedFloors) {
        const ring = zone.area.coordinates[0];
        assert.equal(pasteableQuad(ring), true, grade.name);
        assertSlopedRamp(ring);
        assert.equal(ring.map((p) => label(p, ring)).join(","), grade.order, grade.name);
        const lowX = (ring[0][0] + ring[1][0]) / 2;
        const highX = (ring[2][0] + ring[3][0]) / 2;
        const lowY = (ring[0][1] + ring[1][1]) / 2;
        const highY = (ring[2][1] + ring[3][1]) / 2;
        if (grade.risesNorth !== undefined) {
          assert.equal(highY > lowY, grade.risesNorth, grade.name + " north");
        }
        if (grade.risesEast !== undefined) {
          assert.equal(highX > lowX, grade.risesEast, grade.name + " east");
        }
      }
    }
  });
});

describe("Hamina draws the pit as a hole", () => {
  /** Stored z is meters above the lowest sample. Larger z is higher ground. */
  function shownZ(stored) {
    return stored;
  }

  function sharedCornerMismatch(floors) {
    const at = new Map();
    let worst = 0;
    for (const zone of floors) {
      const ring = zone.area.coordinates[0];
      for (const p of ring) {
        const key = p[0].toFixed(3) + "," + p[1].toFixed(3);
        if (at.has(key)) worst = Math.max(worst, Math.abs(at.get(key) - p[2]));
        else at.set(key, p[2]);
      }
    }
    return worst;
  }

  it("stores a north-up plane with the high side on the north and no gaps", () => {
    const frame = geoFrame({ west: -112.15, south: 40.52, east: -112.14, north: 40.53, name: "North up" });
    const terrain = terrainFromSamples(cornerSamplesPlane(frame, (c, r) => 200 + r * 5), frame, {
      terrainStyle: "sloped",
    });
    assert.ok(terrain.sloped >= 4);
    assert.equal(terrain.raised, 0);
    assert.equal(sharedCornerMismatch(terrain.clipboard.slopedFloors), 0);
    for (const zone of terrain.clipboard.slopedFloors) {
      const ring = zone.area.coordinates[0];
      const south = shownZ((ring[0][2] + ring[1][2]) / 2);
      const north = shownZ((ring[2][2] + ring[3][2]) / 2);
      assert.ok(north > south, "the north edge is the higher stored z");
      assert.ok(ring[0][1] < ring[2][1], "the low edge is the south edge");
    }
  });

  it("stores a pit with the center lowest in Hamina's frame and no slivers", () => {
    const frame = geoFrame({ west: -112.16, south: 40.51, east: -112.14, north: 40.53, name: "Pit" });
    const n = 6;
    const samples = [];
    for (let r = 0; r <= n; r++) {
      for (let c = 0; c <= n; c++) {
        const dx = c - n / 2;
        const dy = r - n / 2;
        samples.push({
          lon: frame.west + (c / n) * (frame.east - frame.west),
          lat: frame.south + (r / n) * (frame.north - frame.south),
          z: 1400 + Math.hypot(dx, dy) * 30,
        });
      }
    }
    const terrain = terrainFromSamples(samples, frame, { terrainStyle: "sloped" });
    const floors = terrain.clipboard.slopedFloors;
    assert.ok(floors.length >= 4);
    for (const zone of floors) assert.equal(planarSlopedRamp(zone.area.coordinates[0]), true);
    const gap = slopeCornerGap(floors);
    assert.equal(gap, terrain.slopeGapM);
    assert.equal(gap, 0);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const pts = [];
    for (const zone of floors.concat(terrain.clipboard.raisedFloorZones)) {
      const ring = zone.area.coordinates[0];
      for (const p of ring) {
        minX = Math.min(minX, p[0]);
        maxX = Math.max(maxX, p[0]);
        minY = Math.min(minY, p[1]);
        maxY = Math.max(maxY, p[1]);
        if (p.length === 3) pts.push(p);
      }
    }
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    let center = null;
    let rim = null;
    for (const p of pts) {
      const d = Math.hypot(p[0] - cx, p[1] - cy);
      const z = shownZ(p[2]);
      if (!center || d < center.d) center = { d, z };
      if (!rim || d > rim.d) rim = { d, z };
    }
    assert.ok(center.z < rim.z, "pit center " + center.z + " is below the rim " + rim.z);
    assert.ok(center.z < 5, "center is the floor, got " + center.z);
    assert.equal(terrain.clipboard.tiePoints.length, 2);
    assert.ok(floors.length + terrain.clipboard.raisedFloorZones.length <= pastePlanQuadBudget());
  });

  it("lowers a pond that covers a cell to the shoreline and keeps every ramp planar", () => {
    const frame = geoFrame({ west: -115.17, south: 36.12, east: -115.16, north: 36.13, name: "Pond" });
    const n = 8;
    const samples = [];
    for (let r = 0; r <= n; r++) {
      for (let c = 0; c <= n; c++) {
        const dx = c / n - 0.5;
        const dy = r / n - 0.5;
        const mound = Math.max(0, 1 - Math.hypot(dx, dy) / 0.45) * 12;
        samples.push({
          lon: frame.west + (c / n) * (frame.east - frame.west),
          lat: frame.south + (r / n) * (frame.north - frame.south),
          z: 600 + mound,
        });
      }
    }
    const terrain = terrainFromSamples(samples, frame, { terrainStyle: "sloped" });
    const midLon = (frame.west + frame.east) / 2;
    const midLat = (frame.south + frame.north) / 2;
    const dLon = (frame.east - frame.west) * 0.22;
    const dLat = (frame.north - frame.south) * 0.22;
    const pond = [
      [midLon - dLon, midLat - dLat],
      [midLon + dLon, midLat - dLat],
      [midLon + dLon, midLat + dLat],
      [midLon - dLon, midLat + dLat],
      [midLon - dLon, midLat - dLat],
    ];
    const beforeTop = slopeTopUnderRing(terrain, pond);
    const lowered = depressWaterBasins(terrain, [pond]);
    assert.ok(lowered > 0, "interior nodes " + lowered);
    const afterTop = slopeTopUnderRing(terrain, pond);
    assert.ok(afterTop < beforeTop - 1, "pond top " + afterTop + " stayed near " + beforeTop);
    for (const zone of terrain.clipboard.slopedFloors) {
      assert.equal(planarSlopedRamp(zone.area.coordinates[0]), true);
    }
    const fresh = terrainFromSamples(samples, frame, { terrainStyle: "sloped" });
    const tinyD = (frame.east - frame.west) * 0.01;
    const tiny = [
      [midLon, midLat],
      [midLon + tinyD, midLat],
      [midLon + tinyD, midLat + tinyD],
      [midLon, midLat + tinyD],
      [midLon, midLat],
    ];
    assert.equal(depressWaterBasins(fresh, [tiny]), 0);
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [] },
      name: "Pond",
      terrain,
      includeWater: true,
      outdoorFeatures: [{ kind: "water", coords: pond, heightM: 0.1, explicitHeight: false }],
    });
    const areas = built.openintent.floorplans[0].attenuation_areas;
    const water = areas.find((a) => a.area_material && String(a.area_material.name).indexOf("Water") === 0);
    assert.ok(water);
    assert.equal(water.area_material.rf_properties.attenuation_per_m, 0.1);
    assert.ok(water.area_material.top_height > 0);
    assert.equal(water.area_material.bottom_height > 0, true);
    assert.ok(Math.abs(water.area_material.top_height - water.area_material.bottom_height - 0.1) < 0.001);
    for (const zone of terrain.clipboard.slopedFloors) {
      assert.equal(planarSlopedRamp(zone.area.coordinates[0]), true);
    }
  });

  it("accepts every slope in the native open-pit clipboard", () => {
    const clip = require("./fixtures/hamina-native-open-pit-mine.json");
    assert.equal(clip.header.type, "HaminaClipboard");
    assert.equal(clip.slopedFloors.length, 93);
    assert.equal(clip.raisedFloorZones.length, 3);
    let sawFloor = false;
    let sawRim = false;
    for (const zone of clip.slopedFloors) {
      const ring = zone.area.coordinates[0];
      assert.equal(planarSlopedRamp(ring), true);
      assert.equal(ring[0][2], ring[1][2]);
      assert.equal(ring[2][2], ring[3][2]);
      assert.ok(ring[2][2] > ring[0][2]);
      if (ring[0][2] === 0) sawFloor = true;
      if (ring[2][2] > 200) sawRim = true;
    }
    assert.equal(sawFloor, true);
    assert.equal(sawRim, true);
    const raisedHeights = clip.raisedFloorZones.map((zone) => zone.height).sort((a, b) => b - a);
    assert.ok(raisedHeights[0] > 200);
    assert.ok(clip.raisedFloorZones.every((zone) => zone.slabOnly === false));
  });
});

function cornerSamplesPlane(frame, zAt) {
  const n = 6;
  const samples = [];
  for (let r = 0; r <= n; r++) {
    for (let c = 0; c <= n; c++) {
      samples.push({
        lon: frame.west + (c / n) * (frame.east - frame.west),
        lat: frame.south + (r / n) * (frame.north - frame.south),
        z: zAt(c, r),
      });
    }
  }
  return samples;
}

function squareFeature(west, south, east, north, props) {
  return {
    type: "Feature",
    properties: props || {},
    geometry: {
      type: "Polygon",
      coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]],
    },
  };
}

describe("building height from floor on a slope", () => {
  const frame = geoFrame({ west: -89.7, south: 44.91, east: -89.684, north: 44.926, name: "Granite Peak" });

  function buildOn(zAt, features) {
    const terrain = terrainFromSamples(gridSamples(frame, zAt), frame);
    const built = buildClutter({
      frame,
      footprintsGeojson: { features },
      treePoints: [],
      name: "Granite Peak",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain,
    });
    return { terrain, built };
  }

  it("lifts a building onto a pasted hill even when relief is under 20 m", () => {
    const span = frame.north - frame.south;
    const spanLon = frame.east - frame.west;
    const lat0 = frame.south + span * 0.7;
    const lon0 = frame.west + spanLon * 0.4;
    const lat1 = lat0 + span * 0.012;
    const lon1 = lon0 + spanLon * 0.012;
    const feature = squareFeature(lon0, lat0, lon1, lat1);
    const { terrain, built } = buildOn((r, c, lon, lat) => 400 + ((lat - frame.south) / span) * 12, [feature]);
    assert.ok(terrain.reliefM < LIFT_RELIEF_M);
    assert.equal(siteWarrantsLift(terrain), false);
    assert.equal(typeof demUnderFootprint(terrain), "function");
    assert.equal(built.stats.buildingsLifted, 1);
    const expected = slopeSeatUnderRing(terrain, feature.geometry.coordinates[0]);
    const uphill = slopeTopUnderRing(terrain, feature.geometry.coordinates[0]);
    assert.ok(expected >= 1 && expected < LIFT_RELIEF_M, "bottom " + expected);
    const area = built.openintent.floorplans[0].attenuation_areas[0];
    assert.equal(area.area_material.bottom_height, expected);
    assert.equal(area.area_material.top_height, Math.round((expected + 4.5) * 10) / 10);
    assert.equal(area.area_material.name, "Building - One Floor " + expected.toFixed(1));
    const zone = built.clipboard.attenuatingZones[0];
    const type = built.clipboard.attenuatingZoneTypes.find((t) => t.id === zone.typeId);
    assert.equal(type.bottomEdge, expected);
    assert.equal(type.topEdge, Math.round((expected + 4.5) * 10) / 10);
    assert.ok(type.topEdge > type.bottomEdge);
    assert.ok(type.topEdge + 0.15 >= uphill, "roof " + type.topEdge + " uphill " + uphill);
    assert.ok(type.bottomEdge <= uphill + 0.05, "bottom " + type.bottomEdge + " uphill " + uphill);
    assert.ok(terrain.raised + terrain.sloped > 9);
    for (const z of terrain.clipboard.slopedFloors) assertSlopedRamp(z.area.coordinates[0]);
    for (const z of terrain.clipboard.raisedFloorZones) assertOpenQuad(z.area.coordinates[0], 2);
  });

  it("sets bottom height from floor to the slope top and top height to bottom plus building height", () => {
    const span = frame.north - frame.south;
    const spanLon = frame.east - frame.west;
    const dLat = span * 0.012;
    const dLon = spanLon * 0.012;
    const southB = squareFeature(
      frame.west + spanLon * 0.2,
      frame.south + span * 0.02,
      frame.west + spanLon * 0.2 + dLon,
      frame.south + span * 0.02 + dLat
    );
    const northB = squareFeature(
      frame.west + spanLon * 0.5,
      frame.south + span * 0.75,
      frame.west + spanLon * 0.5 + dLon,
      frame.south + span * 0.75 + dLat,
      { height: 6.4 }
    );
    const { terrain, built } = buildOn((r, c, lon, lat) => {
      const t = (lat - frame.south) / span;
      return t < 0.35 ? 300 : 300 + ((t - 0.35) / 0.65) * 180;
    }, [southB, northB]);
    assert.ok(terrain.reliefM >= LIFT_RELIEF_M);
    assert.equal(siteWarrantsLift(terrain), true);
    assert.equal(terrain.terrainStyle, "sloped");
    assert.ok(terrain.sloped > 9);
    assert.ok(terrain.sloped <= ABSOLUTE_MAX_GRID * ABSOLUTE_MAX_GRID);
    for (const z of terrain.clipboard.slopedFloors) assertSlopedRamp(z.area.coordinates[0]);
    const areas = built.openintent.floorplans[0].attenuation_areas;
    const valley = areas.find((a) => a.area_material.name === "Building - One Floor");
    const hills = areas.filter((a) => String(a.area_material.name).indexOf("Building - Two Floor ") === 0);
    assert.equal(areas.length, 1 + hills.length);
    assert.ok(valley, "valley building stays on the floor");
    assert.equal("bottom_height" in valley.area_material, false);
    assert.equal(valley.area_material.top_height, 4.5);
    assert.ok(hills.length >= 1, "uphill pieces " + hills.length);
    for (const hill of hills) {
      assert.ok(hill.area_material.bottom_height >= 50, "bottom " + hill.area_material.bottom_height);
      assert.equal(
        hill.area_material.top_height,
        Math.round((hill.area_material.bottom_height + 7.620092660326749) * 10) / 10
      );
      assert.equal(hill.area_material.name, "Building - Two Floor " + hill.area_material.bottom_height.toFixed(1));
      assert.deepEqual(Object.keys(hill.area_material), [
        "name",
        "rf_properties",
        "top_height",
        "bottom_height",
        "display_color",
      ]);
      const hillZone = built.clipboard.attenuatingZones.find((z) => {
        const type = built.clipboard.attenuatingZoneTypes.find((t) => t.id === z.typeId);
        return type && type.bottomEdge === hill.area_material.bottom_height;
      });
      const hillType = built.clipboard.attenuatingZoneTypes.find((t) => t.id === hillZone.typeId);
      assert.equal(hillType.bottomEdge, hill.area_material.bottom_height);
      assert.equal(hillType.topEdge, Math.round((hillType.bottomEdge + 6.4) * 10) / 10);
      assert.ok(hillType.topEdge > hillType.bottomEdge);
    }
    const gold = built.openintent.area_materials.slice(0, 4).map((m) => m.name);
    assert.deepEqual(gold, ["Building - One Floor", "Building - Two Floor", "Building - Five Floor", "Building - Ten Floor"]);
    assert.ok(built.openintent.area_materials.some((m) => m.name === hills[0].area_material.name));
    assert.equal(JSON.stringify(built.openintent).includes("raisedFloorZones"), false);
    assert.equal(built.stats.buildingsLifted, hills.length);
  });
});

describe("flat ground when terrain is off or left out", () => {
  const frame = geoFrame({ west: -89.7, south: 44.91, east: -89.684, north: 44.926, name: "Granite Peak" });
  const span = frame.north - frame.south;
  const spanLon = frame.east - frame.west;
  const lat0 = frame.south + span * 0.72;
  const lon0 = frame.west + spanLon * 0.42;
  const lat1 = lat0 + span * 0.02;
  const lon1 = lon0 + spanLon * 0.02;
  const building = squareFeature(lon0, lat0, lon1, lat1, { height: 8 });
  const skywalk = squareFeature(lon0 + spanLon * 0.08, lat0, lon1 + spanLon * 0.08, lat1, {
    height: 10,
    levelBaseM: 6.5,
    floatSpan: true,
    buildingPart: true,
    heightSource: "osm",
  });
  const treeLon = frame.west + spanLon * 0.55;
  const treeLat = frame.south + span * 0.75;
  const rv = {
    kind: "rv",
    heightM: 3.5,
    coords: [
      [treeLon, treeLat],
      [treeLon + spanLon * 0.01, treeLat],
      [treeLon + spanLon * 0.01, treeLat + span * 0.008],
      [treeLon, treeLat + span * 0.008],
      [treeLon, treeLat],
    ],
  };
  const bridge = {
    kind: "bridge",
    deckM: 6.5,
    widthM: 10,
    coords: [
      [frame.west + spanLon * 0.3, frame.south + span * 0.6],
      [frame.west + spanLon * 0.5, frame.south + span * 0.62],
    ],
  };
  const rail = {
    kind: "guideway",
    deckM: 9,
    widthM: 4,
    thicknessM: 4.5,
    coords: [
      [frame.west + spanLon * 0.2, frame.south + span * 0.8],
      [frame.west + spanLon * 0.45, frame.south + span * 0.82],
    ],
  };

  function zAt(_r, _c, _lon, lat) {
    return 400 + ((lat - frame.south) / span) * 18;
  }

  function buildAt(terrain) {
    return buildClutter({
      frame,
      footprintsGeojson: { features: [building, skywalk] },
      treePoints: [],
      name: "Granite Peak",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain,
      canopyHits: canopyHitsGrid(frame, treeLon, treeLat, { pct: 80 }),
      heightSample: () => 14.2,
      includeFoliage: true,
      outdoorFeatures: [rv],
      includeRvs: true,
      bridgeFeatures: [bridge],
      includeBridges: true,
      guidewayFeatures: [rail],
      includeGuideways: true,
    });
  }

  function named(built, prefix) {
    const areas = built.openintent.floorplans[0].attenuation_areas;
    return areas.filter((a) => String(a.area_material.name).indexOf(prefix) === 0);
  }

  function bottom(area) {
    return "bottom_height" in area.area_material ? area.area_material.bottom_height : 0;
  }

  it("keeps the slope when the mesh is exported and uses ground 0 when it is not", () => {
    const terrain = terrainFromSamples(gridSamples(frame, zAt), frame);
    const seat = slopeSeatUnderRing(terrain, building.geometry.coordinates[0]);
    assert.ok(seat >= 8 && seat < LIFT_RELIEF_M, "seat " + seat);
    assert.equal(typeof demUnderFootprint(terrain), "function");

    const on = buildAt(terrain);
    const onBuilding = named(on, "Building - Two Floor")[0];
    const onSky = named(on, "Building - 3.5 @")[0];
    const onRv = named(on, "RV ")[0];
    const onBridge = named(on, "Bridge ")[0];
    const onRail = named(on, "Guideway ")[0];
    const onTrunk = named(on, "Foliage - Understory")[0];
    const onCrown = named(on, "Foliage - Heavy")[0];
    assert.equal(bottom(onBuilding), seat);
    assert.equal(bottom(onSky), Math.round((seat + 6.5) * 10) / 10);
    assert.ok(bottom(onRv) >= 8, "rv " + bottom(onRv));
    assert.ok(bottom(onBridge) > 6.5, "bridge " + bottom(onBridge));
    assert.ok(bottom(onRail) > 9, "rail " + bottom(onRail));
    assert.ok(bottom(onTrunk) >= 8, "trunk " + bottom(onTrunk));
    assert.ok(bottom(onCrown) > bottom(onTrunk), "crown stack " + bottom(onCrown));

    const leftOut = Object.assign({}, terrain, { clipboard: null, pasteOmitted: true });
    assert.equal(demUnderFootprint(leftOut), null);
    assert.equal(demUnderFootprint(null), null);
    const off = buildAt(null);
    const omitted = buildAt(leftOut);
    for (const built of [off, omitted]) {
      const groundBuilding = named(built, "Building - Two Floor")[0];
      const sky = named(built, "Building - 3.5 @")[0];
      const vehicle = named(built, "RV ")[0];
      const deck = named(built, "Bridge ")[0];
      const guide = named(built, "Guideway ")[0];
      const trunk = named(built, "Foliage - Understory")[0];
      const crown = named(built, "Foliage - Heavy")[0];
      assert.equal(bottom(groundBuilding), 0);
      assert.equal("bottom_height" in groundBuilding.area_material, false);
      assert.equal(bottom(vehicle), 0);
      assert.equal("bottom_height" in vehicle.area_material, false);
      assert.equal(bottom(trunk), 0);
      assert.equal("bottom_height" in trunk.area_material, false);
      assert.ok(bottom(crown) > 0 && bottom(crown) < 4, "crown stem " + bottom(crown));
      assert.equal(bottom(sky), 6.5);
      assert.equal(bottom(deck), 6.5);
      assert.equal(bottom(guide), 9);
    }

    const ski = terrainFromSamples(gridSamples(frame, (_r, _c, _lon, lat) => {
      const t = (lat - frame.south) / span;
      return t < 0.35 ? 300 : 300 + ((t - 0.35) / 0.65) * 180;
    }), frame);
    assert.ok(ski.reliefM >= LIFT_RELIEF_M);
    const skiLeft = Object.assign({}, ski, { clipboard: null, pasteOmitted: true, raised: 0, sloped: 0 });
    assert.equal(demUnderFootprint(skiLeft), null);
    const skiBuilt = buildClutter({
      frame,
      footprintsGeojson: { features: [building] },
      treePoints: [],
      name: "Granite Peak",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain: skiLeft,
    });
    const skiArea = skiBuilt.openintent.floorplans[0].attenuation_areas[0];
    assert.equal("bottom_height" in skiArea.area_material, false);
    const skiOn = buildClutter({
      frame,
      footprintsGeojson: { features: [building] },
      treePoints: [],
      name: "Granite Peak",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain: ski,
    });
    const skiOnArea = named(skiOn, "Building -")[0];
    assert.ok(bottom(skiOnArea) >= 50, "ski on " + bottom(skiOnArea));
  });
});

describe("foliage height from floor on a slope", () => {
  const frame = geoFrame({ west: -89.7, south: 44.91, east: -89.684, north: 44.926, name: "Granite Peak" });

  function buildFoliage(zAt, hits, heightSample) {
    const terrain = terrainFromSamples(gridSamples(frame, zAt), frame);
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [] },
      treePoints: [],
      name: "Granite Peak",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain,
      canopyHits: hits,
      heightSample,
      includeFoliage: true,
    });
    return { terrain, built };
  }

  it("lifts foliage onto a pasted hill even when relief is under 20 m", () => {
    const span = frame.north - frame.south;
    const spanLon = frame.east - frame.west;
    const lat = frame.south + span * 0.7;
    const lon = frame.west + spanLon * 0.4;
    const { terrain, built } = buildFoliage(
      (r, c, lon0, lat0) => 400 + ((lat0 - frame.south) / span) * 12,
      canopyHitsGrid(frame, lon, lat, { pct: 80 }),
      () => 14.2
    );
    assert.ok(terrain.reliefM < LIFT_RELIEF_M);
    assert.equal(siteWarrantsLift(terrain), false);
    assert.equal(typeof demUnderFootprint(terrain), "function");
    assert.ok(built.stats.foliageLifted >= 1);
    assert.equal(built.stats.includeFoliage, true);
    const areas = built.openintent.floorplans[0].attenuation_areas;
    assert.ok(areas.length >= 2);
    const lifted = areas.filter((a) => "bottom_height" in a.area_material);
    assert.ok(lifted.length >= 2);
    const under = lifted.filter((a) => String(a.area_material.name).indexOf("Foliage - Understory") === 0);
    const crowns = lifted.filter((a) => String(a.area_material.name).indexOf("Foliage - Heavy") === 0);
    assert.ok(under.length >= 1, "understory " + under.length);
    assert.ok(crowns.length >= 1, "crown " + crowns.length);
    for (const area of under) {
      assert.equal(area.area_material.rf_properties.attenuation_per_m, 0.15);
      const span = area.area_material.top_height - area.area_material.bottom_height;
      assert.ok(span >= 2.5 && span <= 3.2, "understory " + span);
      assert.equal(area.area_material.transparencyEnabled, true);
    }
    for (const area of crowns) {
      assert.equal(area.area_material.rf_properties.attenuation_per_m, 0.5);
      assert.equal(area.area_material.transparencyEnabled, true);
    }
    const base = Math.min(...lifted.map((a) => a.area_material.bottom_height));
    const tip = Math.max(...lifted.map((a) => a.area_material.top_height));
    assert.ok(base >= 1 && base < LIFT_RELIEF_M);
    assert.equal(tip, Math.round((base + 14.2) * 10) / 10);
    const seat = lifted.find((a) => a.area_material.bottom_height === base);
    const zone = built.clipboard.attenuatingZones.find((z) => {
      const type = built.clipboard.attenuatingZoneTypes.find((t) => t.id === z.typeId);
      return type && type.bottomEdge === seat.area_material.bottom_height && type.topEdge === seat.area_material.top_height;
    });
    const type = built.clipboard.attenuatingZoneTypes.find((t) => t.id === zone.typeId);
    assert.equal(type.bottomEdge, seat.area_material.bottom_height);
    assert.equal(type.topEdge, seat.area_material.top_height);
    assert.ok(type.topEdge > type.bottomEdge);
    assert.equal(type.transparencyEnabled, true);
    const floor = maxPastedFloor(terrain, zone.area.coordinates[0]);
    assert.ok(type.bottomEdge + 0.12 >= floor, "bottom " + type.bottomEdge + " floor " + floor);
  });

  it("sets foliage bottom height from floor to the slope top and top height to bottom plus canopy height", () => {
    const span = frame.north - frame.south;
    const spanLon = frame.east - frame.west;
    const valleyHits = canopyHitsGrid(frame, frame.west + spanLon * 0.2, frame.south + span * 0.05, { pct: 40 });
    const stockHill = canopyHitsGrid(frame, frame.west + spanLon * 0.25, frame.south + span * 0.78, { pct: 40 });
    const measuredHill = canopyHitsGrid(frame, frame.west + spanLon * 0.7, frame.south + span * 0.78, { pct: 80 });
    const { terrain, built } = buildFoliage(
      (r, c, lon, lat) => {
        const t = (lat - frame.south) / span;
        return t < 0.35 ? 300 : 300 + ((t - 0.35) / 0.65) * 180;
      },
      valleyHits.concat(stockHill, measuredHill),
      (lon, lat) => {
        if ((lat - frame.south) / span < 0.35) return 14.2;
        return (lon - frame.west) / spanLon < 0.45 ? 6 : 14.2;
      }
    );
    assert.ok(terrain.reliefM >= LIFT_RELIEF_M);
    assert.equal(siteWarrantsLift(terrain), true);
    const areas = built.openintent.floorplans[0].attenuation_areas;
    const valley = areas.filter((a) => a.area_material.name.indexOf("Foliage - Understory") === 0 && !("bottom_height" in a.area_material));
    const hill = areas.filter((a) => String(a.area_material.name).indexOf("Foliage - Light") === 0 || (String(a.area_material.name).indexOf("Foliage - Understory") === 0 && a.area_material.bottom_height >= 50 && a.area_material.top_height - a.area_material.bottom_height < 4));
    const thick = areas.filter((a) => (String(a.area_material.name).indexOf("Foliage - Heavy") === 0 || String(a.area_material.name).indexOf("Foliage - Understory") === 0) && a.area_material.bottom_height >= 50 && !(String(a.area_material.name).indexOf("Light") === 0));
    assert.ok(valley.length >= 1, "valley understory stays on the floor");
    assert.ok(hill.length >= 2, "uphill stock canopy is lifted");
    assert.ok(thick.length >= 2, "uphill measured canopy is lifted");
    for (const area of valley) {
      assert.equal("bottom_height" in area.area_material, false);
      assert.equal(area.area_material.rf_properties.attenuation_per_m, 0.15);
      assert.ok(area.area_material.top_height <= 3.2);
    }
    const valleyCrown = areas.find((a) => String(a.area_material.name).indexOf("Foliage - Heavy") === 0 && a.area_material.bottom_height >= 2.5 && a.area_material.bottom_height < 20);
    assert.ok(valleyCrown, "valley crown is raised");
    assert.equal(valleyCrown.area_material.top_height, 14.2);
    assert.equal(valleyCrown.area_material.rf_properties.attenuation_per_m, 0.5);
    const stockTop = 19.68 / 3.280839895;
    const hillBase = Math.min(...hill.map((a) => a.area_material.bottom_height));
    const hillHigh = Math.max(...hill.map((a) => a.area_material.bottom_height));
    const hillCrown = hill.find((a) => String(a.area_material.name).indexOf("Foliage - Light") === 0);
    assert.ok(hillCrown, "raised light crown");
    const hillMat = hillCrown.area_material;
    assert.ok(hillBase >= 50, "bottom " + hillBase);
    const hillReach = Math.max(...hill.map((a) => a.area_material.top_height)) - hillBase;
    assert.ok(hillReach + 0.2 >= stockTop, "stock canopy reaches " + hillReach);
    if (hill.length > 2) assert.ok(hillHigh > hillBase + 1, "stock canopy follows the slope " + hillBase + ".." + hillHigh);
    assert.match(hillMat.name, /^Foliage - Light /);
    assert.equal(hillMat.transparencyEnabled, true);
    assert.deepEqual(Object.keys(hillMat), [
      "name",
      "rf_properties",
      "top_height",
      "bottom_height",
      "display_color",
      "transparencyEnabled",
    ]);
    assert.equal(hillMat.rf_properties.attenuation_per_m, 0.35);
    assert.ok(["#5E9240", "#6B9E48", "#76A852"].includes(hillMat.display_color));
    const gold = built.openintent.area_materials.slice(0, 4).map((m) => m.name);
    assert.deepEqual(gold, ["Building - One Floor", "Building - Two Floor", "Building - Five Floor", "Building - Ten Floor"]);
    assert.ok(built.openintent.area_materials.some((m) => m.name === hillMat.name));
    const hillZone = built.clipboard.attenuatingZones.find((z) => {
      const t = built.clipboard.attenuatingZoneTypes.find((type) => type.id === z.typeId);
      return t && t.bottomEdge === hillMat.bottom_height && t.topEdge === hillMat.top_height;
    });
    const hillType = built.clipboard.attenuatingZoneTypes.find((t) => t.id === hillZone.typeId);
    assert.equal(hillType.bottomEdge, hillMat.bottom_height);
    assert.equal(hillType.topEdge, hillMat.top_height);
    assert.ok(hillType.topEdge > hillType.bottomEdge);
    assert.equal(hillType.transparencyEnabled, true);
    const stockLight = built.clipboard.attenuatingZoneTypes.find((t) => t.id === "foliage-light");
    assert.equal(stockLight, undefined);
    const thickBase = Math.min(...thick.map((a) => a.area_material.bottom_height));
    const thickHigh = Math.max(...thick.map((a) => a.area_material.bottom_height));
    const thickCrown = thick.find((a) => String(a.area_material.name).indexOf("Foliage - Heavy") === 0);
    assert.ok(thickCrown, "raised heavy crown");
    const thickMat = thickCrown.area_material;
    assert.ok(thickBase >= 50);
    const thickReach = Math.max(...thick.map((a) => a.area_material.top_height)) - thickBase;
    assert.ok(thickReach + 0.2 >= 14.2, "measured canopy reaches " + thickReach);
    for (const area of thick) {
      const mat = area.area_material;
      assert.ok(mat.top_height > mat.bottom_height + 2);
      assert.ok(mat.top_height <= Math.round((mat.bottom_height + 14.2) * 10) / 10 + 0.05);
    }
    if (thick.length > 2) assert.ok(thickHigh > thickBase + 1, "measured canopy follows the slope");
    assert.match(thickMat.name, /^Foliage - Heavy /);
    assert.equal(thickMat.rf_properties.attenuation_per_m, 0.5);
    const thickZone = built.clipboard.attenuatingZones.find((z) => {
      const t = built.clipboard.attenuatingZoneTypes.find((type) => type.id === z.typeId);
      return t && t.bottomEdge === thickMat.bottom_height && t.topEdge === thickMat.top_height;
    });
    const thickType = built.clipboard.attenuatingZoneTypes.find((t) => t.id === thickZone.typeId);
    assert.equal(thickType.bottomEdge, thickMat.bottom_height);
    assert.equal(thickType.topEdge, thickMat.top_height);
    const valleyMat = valley[0].area_material;
    const valleyZone = built.clipboard.attenuatingZones.find((z) => z.typeId && String(z.typeId).indexOf("understory-m-") === 0 && String(z.typeId).indexOf("-b") < 0);
    const valleyType = built.clipboard.attenuatingZoneTypes.find((t) => t.id === valleyZone.typeId);
    assert.equal(valleyType.topEdge, valleyMat.top_height);
    assert.equal(valleyType.transparencyEnabled, true);
    assert.ok(built.stats.foliageLifted >= 2, "lifted " + built.stats.foliageLifted);
    assert.equal(built.stats.buildingsLifted, 0);
    assert.equal(JSON.stringify(built.openintent).includes("Foliage 14.2 m"), false);
  });

  it("cuts a hill-sized canopy onto local ground and keeps a ski run open", () => {
    const span = frame.north - frame.south;
    const spanLon = frame.east - frame.west;
    const terrain = terrainFromSamples(
      gridSamples(frame, (r, c, lon, lat) => 400 + ((lat - frame.south) / span) * 180),
      frame
    );
    const wood = [
      [frame.west + spanLon * 0.15, frame.south + span * 0.2],
      [frame.west + spanLon * 0.85, frame.south + span * 0.2],
      [frame.west + spanLon * 0.85, frame.south + span * 0.92],
      [frame.west + spanLon * 0.15, frame.south + span * 0.92],
      [frame.west + spanLon * 0.15, frame.south + span * 0.2],
    ];
    const piste = [
      [frame.west + spanLon * 0.4, frame.south + span * 0.45],
      [frame.west + spanLon * 0.6, frame.south + span * 0.45],
      [frame.west + spanLon * 0.6, frame.south + span * 0.75],
      [frame.west + spanLon * 0.4, frame.south + span * 0.75],
      [frame.west + spanLon * 0.4, frame.south + span * 0.45],
    ].map((p) => llToPx(p[0], p[1], frame));
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [] },
      treePoints: [],
      name: "Granite Peak",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain,
      includeFoliage: true,
      woodRings: [{ ringLonLat: wood, heightM: 14 }],
      maskRings: [piste],
    });
    const areas = built.openintent.floorplans[0].attenuation_areas.filter((a) =>
      String(a.area_material.name).indexOf("Foliage") === 0
    );
    assert.ok(areas.length >= 4, "pieces " + areas.length);
    const bottoms = areas.map((a) => a.area_material.bottom_height);
    const lo = Math.min(...bottoms);
    const hi = Math.max(...bottoms);
    assert.ok(hi > lo + 8, "bottoms " + lo + ".." + hi);
    for (const area of areas) {
      const mat = area.area_material;
      const bottom = mat.bottom_height || 0;
      assert.ok(mat.top_height > bottom + 2, "band " + bottom + ".." + mat.top_height);
      assert.ok(mat.top_height <= Math.round((bottom + 14) * 10) / 10 + 0.05);
      assert.equal(mat.transparencyEnabled, true);
    }
    const reach = (list) => {
      const bottom = Math.min.apply(null, list.map((a) => a.area_material.bottom_height || 0));
      const top = Math.max.apply(null, list.map((a) => a.area_material.top_height));
      return top - bottom;
    };
    const probe = llToPx(frame.west + spanLon * 0.5, frame.south + span * 0.6, frame);
    const rings = areas.map((a) => a.area.coordinates.map((p) => [p.coordinate_xyz.x, p.coordinate_xyz.y]));
    const covered = rings.some((ring) => pointInRing(probe, ring));
    assert.equal(covered, false, "ski run stays open");
    const south = areas.filter((a) => {
      const ys = a.area.coordinates.map((p) => p.coordinate_xyz.y);
      return ys.reduce((s, y) => s + y, 0) / ys.length < frame.imgH * 0.45;
    });
    const north = areas.filter((a) => {
      const ys = a.area.coordinates.map((p) => p.coordinate_xyz.y);
      return ys.reduce((s, y) => s + y, 0) / ys.length > frame.imgH * 0.7;
    });
    assert.ok(south.length && north.length, "south " + south.length + " north " + north.length);
    assert.ok(reach(south) >= 12, "south crown " + reach(south));
    assert.ok(reach(north) >= 12, "north crown " + reach(north));
    const southTop = Math.max(...south.map((a) => a.area_material.bottom_height));
    const northBot = Math.min(...north.map((a) => a.area_material.bottom_height));
    assert.ok(northBot > southTop, "uphill pieces sit higher " + southTop + " then " + northBot);
  });

  it("seats a jagged hillside crown on local ground", () => {
    const span = frame.north - frame.south;
    const spanLon = frame.east - frame.west;
    const terrain = terrainFromSamples(
      gridSamples(frame, (r, c, lon, lat) => 400 + ((lat - frame.south) / span) * 180),
      frame
    );
    const wood = [];
    const steps = 40;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const jitter = i % 2 ? 0.04 : -0.04;
      wood.push([frame.west + spanLon * (0.2 + jitter), frame.south + span * (0.15 + 0.7 * t)]);
    }
    for (let i = steps; i >= 0; i--) {
      const t = i / steps;
      const jitter = i % 2 ? -0.04 : 0.04;
      wood.push([frame.west + spanLon * (0.8 + jitter), frame.south + span * (0.15 + 0.7 * t)]);
    }
    wood.push(wood[0]);
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [] },
      treePoints: [],
      name: "Jagged hill",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain,
      includeFoliage: true,
      woodRings: [{ ringLonLat: wood, heightM: 14 }],
    });
    const areas = built.openintent.floorplans[0].attenuation_areas.filter((a) =>
      String(a.area_material.name).indexOf("Foliage") === 0
    );
    const bottoms = areas.map((a) => a.area_material.bottom_height || 0);
    const lo = Math.min(...bottoms);
    const hi = Math.max(...bottoms);
    assert.ok(areas.length >= 4, "pieces " + areas.length);
    assert.ok(hi > lo + 8, "bottoms " + lo + ".." + hi);
  });
});

function metersBox(lat, widthM, lengthM, name, opts) {
  const mpdLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const west = -89.72;
  const south = lat;
  return geoFrame(
    {
      west,
      south,
      east: west + widthM / mpdLon,
      north: south + lengthM / 110540,
      name: name || "Box",
    },
    opts || {}
  );
}

describe("terrain resolution presets", () => {
  it("keeps Default at the v1.1.5 ski-hill lattice and sample count", () => {
    assert.equal(TARGET_CELL_M, 80);
    assert.equal(MAX_GRID, 12);
    assert.equal(SAMPLE_COUNT, 144);
    assert.deepEqual(TERRAIN_RESOLUTIONS.default, {
      id: "default",
      label: "Default",
      cellM: 80,
      maxGrid: 12,
      sampleCount: 144,
    });
    assert.equal(TERRAIN_RESOLUTIONS.fine.cellM, 40);
    assert.equal(TERRAIN_RESOLUTIONS.fine.maxGrid, 16);
    assert.equal(TERRAIN_RESOLUTIONS.fine.sampleCount, 324);
    assert.equal(TERRAIN_RESOLUTIONS.finest.cellM, 25);
    assert.equal(TERRAIN_RESOLUTIONS.finest.maxGrid, 20);
    assert.equal(TERRAIN_RESOLUTIONS.finest.sampleCount, 576);
    assert.ok(TERRAIN_RESOLUTIONS.finest.maxGrid <= PASTE_SOFT_GRID);
    assert.ok(TERRAIN_RESOLUTIONS.finest.sampleCount <= ABSOLUTE_MAX_SAMPLES);
    assert.equal(PASTE_SOFT_GRID, 20);
    assert.equal(ABSOLUTE_MAX_GRID, 500);
    assert.equal(ABSOLUTE_MAX_SAMPLES, 2500);
    assert.equal(normalizeTerrainResolution(undefined).id, "auto");
    assert.equal(normalizeTerrainResolution("").id, "auto");
    assert.equal(normalizeTerrainResolution(" AUTO ").id, "auto");
    assert.equal(normalizeTerrainResolution(" FINE ").id, "fine");
    assert.equal(normalizeTerrainResolution("nope").id, "auto");
    assert.equal(normalizeTerrainResolution("default").id, "default");
    assert.equal(normalizeTerrainResolution("20 m").id, "20");
    assert.equal(normalizeTerrainResolution("1m").id, "1");
    assert.equal(TERRAIN_RESOLUTIONS.auto.maxGrid, PASTE_SOFT_GRID);
    assert.equal(TERRAIN_RESOLUTIONS.auto.cellM, null);
    assert.equal(TERRAIN_RESOLUTIONS.auto.experimental, undefined);
    for (const id of ["20", "15", "10", "5", "1"]) {
      const preset = TERRAIN_RESOLUTIONS[id];
      assert.equal(preset.experimental, true);
      assert.equal(preset.cellM, Number(id));
      assert.ok(preset.maxGrid > PASTE_SOFT_GRID);
      assert.ok(preset.maxGrid <= ABSOLUTE_MAX_GRID);
    }
    for (const id of ["20", "15", "10", "5"]) {
      assert.ok(TERRAIN_RESOLUTIONS[id].maxGrid * TERRAIN_RESOLUTIONS[id].cellM >= 2500);
    }
    assert.equal(TERRAIN_RESOLUTIONS["1"].maxGrid, ABSOLUTE_MAX_GRID);
  });

  it("keeps the relief ladder on hidden presets and fills the paste budget on Auto", () => {
    const frame = metersBox(44.91, 900, 700, "Mild");
    for (const id of ["default", "fine", "finest", "20", "15", "10", "5", "1"]) {
      assert.deepEqual(chooseGrid(0.4, frame, id), [2, 2]);
      assert.deepEqual(chooseGrid(5, frame, id), [4, 3]);
      assert.deepEqual(chooseGrid(15, frame, id), [6, 5]);
    }
    assert.deepEqual(chooseGrid(0.4, frame, "auto"), [20, 20]);
    assert.deepEqual(chooseGrid(5, frame, "auto"), [20, 20]);
    assert.deepEqual(chooseGrid(15, frame, "auto"), [20, 20]);
    assert.deepEqual(chooseGrid(15, frame, undefined), [20, 20]);
    const [cols, rows] = chooseGrid(12, frame, "auto");
    assert.ok(cols <= PASTE_SOFT_GRID && rows <= PASTE_SOFT_GRID);
    assert.ok(cols * rows > 6 * 5, "auto is finer than the 6×5 ladder");
  });

  it("densifies only the ski-hill lattice, and caps a huge draw at 20×20", () => {
    const legacy = (frame) => {
      const width = frame && frame.widthM > 0 ? frame.widthM : 800;
      const length = frame && frame.lengthM > 0 ? frame.lengthM : 800;
      return [
        Math.max(6, Math.min(12, Math.round(width / 80))),
        Math.max(6, Math.min(12, Math.round(length / 80))),
      ];
    };
    const wide = metersBox(44.91, 1800, 1400, "Wide hill");
    assert.deepEqual(chooseGrid(200, wide, "default"), legacy(wide));
    assert.deepEqual(chooseGrid(200, wide, "default"), [12, 12]);
    assert.deepEqual(chooseGrid(200, wide, "fine"), [16, 16]);
    assert.deepEqual(chooseGrid(200, wide, "finest"), [20, 20]);
    assert.deepEqual(chooseGrid(200, null, "default"), legacy(null));
    const small = metersBox(44.91, 480, 480, "Small hill");
    const [dC, dR] = chooseGrid(200, small, "default");
    const [fC, fR] = chooseGrid(200, small, "fine");
    const [xC, xR] = chooseGrid(200, small, "finest");
    assert.ok(fC * fR > dC * dR);
    assert.ok(xC * xR > fC * fR);
    assert.ok(xC <= 20 && xR <= 20);
    const capped = metersBox(44.91, 2400, 2400, "Cap");
    const [cC, cR] = chooseGrid(200, capped, "finest");
    assert.deepEqual([cC, cR], [20, 20]);
    assert.ok(cC * cR <= ABSOLUTE_MAX_GRID * ABSOLUTE_MAX_GRID);
  });

  it("builds a denser paste for Fine and Finest and keeps solid floors", () => {
    const frame = metersBox(44.91, 1800, 1400, "Granite Peak");
    const zAt = (r, c, lon, lat) => 300 + ((lat - frame.south) / (frame.north - frame.south)) * 200;
    const samples = gridSamples(frame, zAt);
    const coarse = terrainFromSamples(samples, frame, { terrainResolution: "default" });
    const fine = terrainFromSamples(samples, frame, { terrainResolution: "fine" });
    const finest = terrainFromSamples(samples, frame, { terrainResolution: "finest" });
    assert.equal(coarse.terrainResolution, "default");
    assert.deepEqual([coarse.gridCols, coarse.gridRows], [12, 12]);
    assert.equal(coarse.raised + coarse.sloped, 12 * 12);
    assert.equal(fine.terrainResolution, "fine");
    assert.equal(fine.raised + fine.sloped, 16 * 16);
    assert.equal(finest.terrainResolution, "finest");
    assert.equal(finest.raised + finest.sloped, 20 * 20);
    assert.ok(finest.sloped > fine.sloped);
    assert.ok(fine.sloped > coarse.sloped);
    for (const terrain of [coarse, fine, finest]) {
      assert.ok(terrain.reliefM >= LIFT_RELIEF_M);
      const zones = terrain.clipboard.raisedFloorZones.concat(terrain.clipboard.slopedFloors);
      assert.ok(zones.length <= ABSOLUTE_MAX_GRID * ABSOLUTE_MAX_GRID);
      assert.ok(zones.every((z) => z.slabOnly === false));
      for (const z of terrain.clipboard.slopedFloors) assertSlopedRamp(z.area.coordinates[0]);
    }
    const fields = terrainBundleFields(finest, []);
    assert.match(fields.terrainStatus, /Finest ~25 m/);
    assert.match(fields.terrainStatus, /Copy terrain/);
    const flat = terrainFromSamples(gridSamples(frame, () => 214.2), frame, { terrainResolution: "finest" });
    assert.equal(flat.raised, 4);
    assert.equal(flat.sloped, 0);
    assert.match(terrainBundleFields(flat, []).terrainStatus, /keeps the coarse mesh/);
    const mild = terrainFromSamples(
      gridSamples(frame, (r, c, lon, lat) => 200 + ((lat - frame.south) / (frame.north - frame.south)) * 4),
      frame,
      { terrainResolution: "finest" }
    );
    assert.ok(mild.reliefM < 8);
    assert.equal(mild.raised + mild.sloped, 4 * 3);
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [] },
      treePoints: [],
      name: "Resolution",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain: finest,
      terrainResolution: "finest",
    });
    assert.equal(built.stats.terrainResolution, "finest");
    assert.equal(built.stats.terrainStyle, "sloped");
    assert.equal(unzipStore(built.zip)["terrain-clipboard.json"], undefined);
    const clip = built.terrain.clipboard;
    assert.equal(clip.slopedFloors.length + clip.raisedFloorZones.length, 20 * 20);
    assert.ok(clip.slopedFloors.concat(clip.raisedFloorZones).every((z) => z.slabOnly === false));
  });

  it("requests a denser DEM sample count for Fine and Finest", async () => {
    const frame = metersBox(44.91, 600, 500, "Samples");
    const seen = [];
    const fetchFn = async (url) => {
      seen.push(String(url));
      return { ok: true, json: async () => ({ samples: [] }) };
    };
    await fetchDemSamples(frame, fetchFn);
    await fetchDemSamples(frame, fetchFn, { terrainResolution: "default" });
    await fetchDemSamples(frame, fetchFn, { terrainResolution: "fine" });
    await fetchDemSamples(frame, fetchFn, { terrainResolution: "finest" });
    await fetchDemSamples(frame, fetchFn, { terrainResolution: "ultra" });
    assert.match(seen[0], /sampleCount=576(?:&|$)/);
    assert.match(seen[1], /sampleCount=144(?:&|$)/);
    assert.match(seen[2], /sampleCount=324(?:&|$)/);
    assert.match(seen[3], /sampleCount=576(?:&|$)/);
    assert.match(seen[4], /sampleCount=576(?:&|$)/);
    for (const url of seen) {
      const n = Number(new URL(url).searchParams.get("sampleCount"));
      assert.ok(n <= ABSOLUTE_MAX_SAMPLES);
      assert.ok(n >= 144);
    }
  });

  it("keeps the 4.5s DEM cap on the short path and the planned lattice on a background export", async () => {
    const frame = metersBox(40.52, 2400, 2400, "Pit");
    const seen = [];
    const fetchFn = async (url) => {
      seen.push(String(url));
      return { ok: true, json: async () => ({ samples: [] }) };
    };
    const clock = { terrainResolution: "auto", fitAnswerClock: true, budgetMs: 20000 };
    await fetchDemSamples(frame, fetchFn, clock);
    await fetchDemSamples(frame, fetchFn, Object.assign({ backgroundDem: true }, clock));
    await fetchDemSamples(frame, fetchFn, { terrainResolution: "auto", fitAnswerClock: true, backgroundDem: true });
    assert.equal(new URL(seen[0]).searchParams.get("sampleCount"), "144");
    assert.equal(new URL(seen[1]).searchParams.get("sampleCount"), "576");
    assert.equal(new URL(seen[2]).searchParams.get("sampleCount"), "576");
  });

  it("names the DEM sample count on the terrain status line", () => {
    const frame = metersBox(40.52, 800, 800, "Wall");
    const samples = [];
    for (let r = 0; r < 6; r++) {
      for (let c = 0; c < 6; c++) {
        samples.push({
          lon: frame.west + (c / 5) * (frame.east - frame.west),
          lat: frame.south + (r / 5) * (frame.north - frame.south),
          z: 1200 + r * 40 + c * 5,
        });
      }
    }
    const terrain = terrainFromSamples(samples, frame, { terrainResolution: "auto", terrainStyle: "sloped" });
    assert.match(terrainBundleFields(terrain, []).terrainStatus, /36 DEM samples/);
  });

  it("sizes Auto from the draw inside 20×20 and keeps manuals as fixed overrides", () => {
    const box20 = metersBox(44.91, 20, 20, "Tiny hill", { minSpanM: 1 });
    const [c20, r20] = chooseGrid(200, box20, "auto");
    assert.deepEqual([c20, r20], [20, 20]);
    const cell20 = (box20.widthM / c20 + box20.lengthM / r20) / 2;
    assert.ok(cell20 >= 0.95 && cell20 <= 1.2, "20 m cell " + cell20);
    assert.ok(c20 * r20 <= PASTE_SOFT_GRID * PASTE_SOFT_GRID);

    const box40 = metersBox(44.91, 40, 40, "Small hill", { minSpanM: 1 });
    const [c40, r40] = chooseGrid(200, box40, "auto");
    assert.deepEqual([c40, r40], [20, 20]);
    const cell40 = (box40.widthM / c40 + box40.lengthM / r40) / 2;
    assert.ok(cell40 >= 1.8 && cell40 <= 2.2, "40 m cell " + cell40);

    const box200 = metersBox(44.91, 200, 200, "200");
    const [c200, r200] = chooseGrid(200, box200, "auto");
    assert.deepEqual([c200, r200], [20, 20]);
    const cell200 = box200.widthM / c200;
    assert.ok(Math.abs(cell200 - 10) < 0.6, "200 m cell " + cell200);

    const campus = metersBox(44.91, 600, 450, "Medium campus");
    assert.deepEqual(chooseGrid(35, campus, "auto"), [20, 20]);

    const box800 = metersBox(44.91, 800, 800, "800");
    const [c800, r800] = chooseGrid(200, box800, "auto");
    assert.deepEqual([c800, r800], [20, 20]);
    assert.ok(Math.abs(box800.widthM / c800 - 40) < 1, "800 m cell " + box800.widthM / c800);

    const wide = metersBox(44.91, 1800, 1400, "Granite Peak");
    const [cW, rW] = chooseGrid(200, wide, "auto");
    assert.deepEqual([cW, rW], [20, 20]);
    assert.ok(wide.widthM / cW > 80);
    assert.ok(cW <= PASTE_SOFT_GRID && rW <= PASTE_SOFT_GRID);
    assert.notDeepEqual(chooseGrid(200, wide, "auto"), chooseGrid(200, wide, "1"));

    const tiny = metersBox(44.91, 4, 4, "Too small for 6", { minSpanM: 1 });
    const [tC, tR] = chooseGrid(200, tiny, "auto");
    assert.ok(tC < 6 && tR < 6, "tiny grid " + tC + "x" + tR);
    assert.ok(tiny.widthM / tC >= MIN_CELL_M - 0.05);
    assert.ok(tC * tR <= PASTE_SOFT_GRID * PASTE_SOFT_GRID);

    assert.deepEqual(chooseGrid(0.2, box20, "auto"), [20, 20]);
    assert.deepEqual(chooseGrid(4, box40, "auto"), [20, 20]);
    assert.deepEqual(chooseGrid(12, wide, "auto"), [20, 20]);
    assert.deepEqual(chooseGrid(200, box40, "default"), [6, 6]);
    assert.deepEqual(chooseGrid(200, box40, "finest"), [6, 6]);

    const zAt = (r, c, lon, lat) => 300 + ((lat - box40.south) / (box40.north - box40.south)) * 80;
    const autoTerrain = terrainFromSamples(gridSamples(box40, zAt), box40);
    assert.equal(autoTerrain.terrainResolution, "auto");
    assert.deepEqual([autoTerrain.gridCols, autoTerrain.gridRows], [20, 20]);
    assert.ok(autoTerrain.cellM >= 1.8 && autoTerrain.cellM <= 2.2);
    assert.equal(autoTerrain.pasteOmitted, undefined);
    assert.equal(autoTerrain.pasteReduced, undefined);
    const zones = autoTerrain.clipboard.raisedFloorZones.concat(autoTerrain.clipboard.slopedFloors);
    assert.equal(autoTerrain.terrainStyle, "sloped");
    assert.equal(zones.length, 20 * 20);
    assert.ok(zones.every((z) => z.slabOnly === false));
    assert.match(terrainBundleFields(autoTerrain, []).terrainStatus, /Terrain sloped 20×20/);
    assert.match(terrainBundleFields(autoTerrain, []).terrainStatus, /Auto ~2 m/);
    assert.match(terrainBundleFields(autoTerrain, []).terrainStatus, /Copy terrain/);
    assert.equal(/past 20×20/.test(terrainBundleFields(autoTerrain, []).terrainStatus), false);

    const raisedAuto = terrainFromSamples(gridSamples(box40, zAt), box40, { terrainStyle: "raised" });
    assert.equal(raisedAuto.terrainStyle, "raised");
    assert.equal(raisedAuto.sloped, 0);
    assert.deepEqual([raisedAuto.gridCols, raisedAuto.gridRows], [20, 20]);
    assert.ok(raisedAuto.raised >= 2 && raisedAuto.raised <= 400);
    assert.ok(raisedAuto.clipboard.raisedFloorZones.every((z) => z.slabOnly === false));
    assert.match(terrainBundleFields(raisedAuto, []).terrainStatus, /Terrain raised layers 20×20/);
    assert.equal(/past 20×20/.test(terrainBundleFields(raisedAuto, []).terrainStatus), false);

    const flat = terrainFromSamples(gridSamples(box800, () => 214.2), box800);
    assert.equal(flat.terrainResolution, "auto");
    assert.equal(flat.terrainStyle, "sloped");
    assert.equal(flat.raised, 20 * 20);
    assert.equal(flat.sloped, 0);
    assert.ok(flat.clipboard.raisedFloorZones.every((z) => z.slabOnly === false));
    assert.match(terrainBundleFields(flat, []).terrainStatus, /Terrain sloped 20×20/);
    assert.match(terrainBundleFields(flat, []).terrainStatus, /Auto ~/);

    const manual = terrainFromSamples(gridSamples(wide, (r, c, lon, lat) => 300 + ((lat - wide.south) / (wide.north - wide.south)) * 200), wide, {
      terrainResolution: "default",
    });
    assert.equal(manual.terrainResolution, "default");
    assert.deepEqual([manual.gridCols, manual.gridRows], [12, 12]);
    assert.match(terrainBundleFields(manual, []).terrainStatus, /Default ~80 m/);

    const largeAuto = terrainFromSamples(
      gridSamples(wide, (r, c, lon, lat) => 300 + ((lat - wide.south) / (wide.north - wide.south)) * 200),
      wide
    );
    assert.equal(largeAuto.terrainResolution, "auto");
    assert.deepEqual([largeAuto.gridCols, largeAuto.gridRows], [20, 20]);
    assert.equal(largeAuto.terrainStyle, "sloped");
    assert.equal(largeAuto.raised + largeAuto.sloped, 20 * 20);
    assert.ok(largeAuto.cellM > 70);
    assert.equal(largeAuto.pasteReduced, undefined);
    assert.match(terrainBundleFields(largeAuto, []).terrainStatus, /Auto ~/);
    const ten = metersBox(36.12, 10000, 8000, "Las Vegas Strip");
    assert.deepEqual(chooseGrid(12, ten, "auto"), [20, 20]);
    const tenTerrain = terrainFromSamples(gridSamples(ten, () => 620), ten);
    assert.ok(tenTerrain.cellM > 400 && tenTerrain.cellM < 550, "10 km cell " + tenTerrain.cellM);
    const tenth = Math.round(tenTerrain.cellM * 10) / 10;
    const shown = Math.abs(tenth - Math.round(tenth)) < 1e-6 ? String(Math.round(tenth)) : tenth.toFixed(1);
    assert.match(terrainBundleFields(tenTerrain, []).terrainStatus, new RegExp("Auto ~" + shown + " m"));
    assert.equal(/reduced from/.test(terrainBundleFields(largeAuto, []).terrainStatus), false);
    assert.equal(/past 20×20/.test(terrainBundleFields(largeAuto, []).terrainStatus), false);
    assert.ok(largeAuto.clipboard.slopedFloors.concat(largeAuto.clipboard.raisedFloorZones).every((z) => z.slabOnly === false));

    const campusTerrain = terrainFromSamples(
      gridSamples(campus, (r, c, lon, lat) => 200 + ((lat - campus.south) / (campus.north - campus.south)) * 35),
      campus
    );
    assert.deepEqual([campusTerrain.gridCols, campusTerrain.gridRows], [20, 20]);
    assert.equal(campusTerrain.terrainStyle, "sloped");
    assert.equal(campusTerrain.raised + campusTerrain.sloped, 20 * 20);
    assert.ok(campusTerrain.cellM > 20);
  });

  it("scales Auto's 3DEP sample count with the mesh and leaves manuals fixed", async () => {
    const seen = [];
    const fetchFn = async (url) => {
      seen.push(String(url));
      return { ok: true, json: async () => ({ samples: [] }) };
    };
    const small = metersBox(44.91, 8, 8, "8 m", { minSpanM: 1 });
    const [cols, rows] = chooseGrid(LIFT_RELIEF_M, small, "auto");
    assert.ok(cols < PASTE_SOFT_GRID);
    await fetchDemSamples(small, fetchFn, { terrainResolution: "auto" });
    await fetchDemSamples(small, fetchFn, { terrainResolution: "default" });
    const autoN = Number(new URL(seen[0]).searchParams.get("sampleCount"));
    const defaultN = Number(new URL(seen[1]).searchParams.get("sampleCount"));
    assert.equal(defaultN, 144);
    assert.ok(autoN > (cols + 1) * (rows + 1), "denser than paste nodes");
    assert.ok(autoN < 576, "smaller mesh than a full 20×20 Auto box");
    assert.ok(autoN <= ABSOLUTE_MAX_SAMPLES);
  });

  it("keeps a fine paste that fits and coarsens one that would not", () => {
    const peak = metersBox(44.91, 1800, 1400, "Granite Peak");
    assert.deepEqual(chooseGrid(200, peak, "20"), [90, 70]);
    assert.deepEqual(chooseGrid(200, peak, "15"), [120, 93]);
    assert.deepEqual(chooseGrid(200, peak, "10"), [180, 140]);
    assert.deepEqual(chooseGrid(200, peak, "5"), [360, 280]);
    assert.deepEqual(chooseGrid(200, peak, "1"), [500, 500]);
    assert.ok(180 * 140 > PASTE_SOFT_GRID * PASTE_SOFT_GRID);
    assert.ok(360 <= ABSOLUTE_MAX_GRID && 280 <= ABSOLUTE_MAX_GRID);
    assert.ok(180 * 140 > PASTE_BUILD_MAX_QUADS);
    assert.ok(90 * 70 <= PASTE_BUILD_MAX_QUADS);
    const fit10 = fitPasteAxes(180, 140, PASTE_BUILD_MAX_QUADS);
    const fit1 = fitPasteAxes(500, 500, PASTE_BUILD_MAX_QUADS);
    assert.ok(fit1[0] * fit1[1] <= PASTE_BUILD_MAX_QUADS);
    assert.ok(fit1[0] < 500 && fit1[1] < 500);
    assert.ok(fit10[0] * fit10[1] <= PASTE_BUILD_MAX_QUADS);
    assert.ok((fit10[0] + 1) * fit10[1] > PASTE_BUILD_MAX_QUADS);
    assert.ok(fit10[0] * (fit10[1] + 1) > PASTE_BUILD_MAX_QUADS);
    assert.ok(Math.abs(fit10[0] / fit10[1] - 180 / 140) < 0.05);
    const campus = metersBox(44.91, 2140, 1780, "Campus");
    assert.deepEqual(chooseGrid(200, campus, "10"), [214, 178]);
    const fitCampus = fitPasteAxes(214, 178, PASTE_BUILD_MAX_QUADS);
    assert.ok(fitCampus[0] * fitCampus[1] <= PASTE_BUILD_MAX_QUADS);
    assert.ok(fitCampus[0] < 214 && fitCampus[1] < 178);

    const zAt = (r, c, lon, lat) => 300 + ((lat - peak.south) / (peak.north - peak.south)) * 200;
    const samples = gridSamples(peak, zAt);
    const m20 = terrainFromSamples(samples, peak, { terrainResolution: "20" });
    assert.equal(m20.pasteOmitted, undefined);
    assert.equal(m20.pasteReduced, true);
    assert.deepEqual([m20.requestedGridCols, m20.requestedGridRows], [90, 70]);
    assert.ok(m20.gridCols * m20.gridRows <= TERRAIN_PASTE_MAX_FLOORS);
    assert.ok(m20.gridCols * m20.gridRows < 90 * 70);
    assert.equal(m20.terrainStyle, "sloped");
    assert.equal(m20.raised + m20.sloped, m20.gridCols * m20.gridRows);
    assert.ok(JSON.stringify(m20.clipboard).length <= TERRAIN_PASTE_MAX_BYTES);
    assert.ok(m20.clipboard.slopedFloors.concat(m20.clipboard.raisedFloorZones).every((z) => z.slabOnly === false));
    const notes20 = terrainResolutionNotes(m20, peak);
    assert.match(notes20.join("\n"), /reduced from 90×70/);
    assert.match(terrainBundleFields(m20, []).terrainStatus, /reduced from 90×70/);
    assert.match(terrainBundleFields(m20, []).terrainStatus, /Copy terrain/);
    assert.match(terrainBundleFields(m20, []).terrainStatus, /Terrain sloped/);

    const raised20 = terrainFromSamples(samples, peak, { terrainResolution: "20", terrainStyle: "raised" });
    assert.equal(raised20.terrainStyle, "raised");
    assert.equal(raised20.sloped, 0);
    assert.ok(raised20.raised >= 1 && raised20.raised <= 400);
    assert.ok(raised20.raised < 90 * 70);
    assert.match(terrainBundleFields(raised20, []).terrainStatus, /Terrain raised layers/);

    const m15 = terrainFromSamples(samples, peak, { terrainResolution: "15" });
    assert.equal(m15.pasteOmitted, undefined);
    assert.ok(m15.clipboard);
    assert.ok(JSON.stringify(m15.clipboard).length <= TERRAIN_PASTE_JSON_MAX);
    assert.match(terrainBundleFields(m15, []).terrainStatus, /Copy terrain/);
    const m15Json = JSON.stringify(m15.clipboard);
    if (m15.pasteReduced) {
      assert.ok(m15.gridCols * m15.gridRows < 120 * 93);
      assert.match(terrainBundleFields(m15, []).terrainStatus, /reduced from 120×93/);
    } else {
      assert.deepEqual([m15.gridCols, m15.gridRows], [120, 93]);
    }
    assert.ok(estimateBundlePayload(200 * 1024 + m15Json.length, m15Json) <= EXPORT_PAYLOAD_BUDGET);

    function assertFittedPaste(terrain, frame, fromCols, fromRows) {
      assert.equal(terrain.pasteOmitted, undefined);
      assert.equal(terrain.pasteReduced, true);
      assert.ok(terrain.clipboard);
      assert.deepEqual([terrain.requestedGridCols, terrain.requestedGridRows], [fromCols, fromRows]);
      assert.ok(terrain.gridCols * terrain.gridRows < fromCols * fromRows);
      assert.ok(terrain.gridCols * terrain.gridRows <= TERRAIN_PASTE_MAX_FLOORS);
      assert.equal(terrain.terrainStyle, "sloped");
      assert.equal(terrain.raised + terrain.sloped, terrain.gridCols * terrain.gridRows);
      assert.ok(JSON.stringify(terrain.clipboard).length <= TERRAIN_PASTE_MAX_BYTES);
      const json = JSON.stringify(terrain.clipboard);
      assert.ok(json.length <= TERRAIN_PASTE_JSON_MAX);
      assert.ok(estimateBundlePayload(200 * 1024 + json.length, json) <= EXPORT_PAYLOAD_BUDGET);
      assert.ok(terrain.clipboard.slopedFloors.concat(terrain.clipboard.raisedFloorZones).every((z) => z.slabOnly === false));
      const note = "reduced from " + fromCols + "×" + fromRows + " to " + terrain.gridCols + "×" + terrain.gridRows;
      const notes = terrainResolutionNotes(terrain, frame).join("\n");
      assert.match(notes, new RegExp(note));
      assert.match(notes, /OpenIntent zip is unchanged/);
      const status = terrainBundleFields(terrain, []).terrainStatus;
      assert.match(status, new RegExp(note));
      assert.match(status, /OpenIntent zip is unchanged/);
      assert.match(status, /Copy terrain/);
      assert.equal(status.includes("omitted"), false);
    }

    const m10 = terrainFromSamples(samples, peak, { terrainResolution: "10" });
    assertFittedPaste(m10, peak, 180, 140);
    assert.ok(m10.cellM > 10);
    const warnings = [];
    noteMissingTerrain(m10, warnings);
    assert.equal(warnings.length, 0);

    const campusSamples = gridSamples(campus, (r, c, lon, lat) => 200 + ((lat - campus.south) / (campus.north - campus.south)) * 80);
    const campus10 = terrainFromSamples(campusSamples, campus, { terrainResolution: "10" });
    assertFittedPaste(campus10, campus, 214, 178);
    const uncapped = terrainFromSamples(campusSamples, campus, {
      terrainResolution: "10",
      pasteJsonMax: 3500000,
    });
    const fat = JSON.stringify(uncapped.clipboard);
    assert.ok(uncapped.raised + uncapped.sloped <= TERRAIN_PASTE_MAX_FLOORS);
    assert.ok(fat.length <= TERRAIN_PASTE_MAX_BYTES);
    const aerialMax = maxPasteJsonForCompanion(900000);
    const withAerial = terrainFromSamples(campusSamples, campus, {
      terrainResolution: "10",
      pasteJsonMax: aerialMax,
    });
    const aerialJson = JSON.stringify(withAerial.clipboard);
    assert.ok(withAerial.clipboard);
    assert.ok(aerialJson.length <= aerialMax);
    assert.ok(estimateBundlePayload(900000 + aerialJson.length, aerialJson) <= EXPORT_PAYLOAD_BUDGET);
    const heavyMax = maxPasteJsonForCompanion(4200000);
    assert.ok(heavyMax < TERRAIN_PASTE_JSON_MAX);
    const heavy = terrainFromSamples(campusSamples, campus, {
      terrainResolution: "10",
      pasteJsonMax: heavyMax,
    });
    assert.equal(heavy.pasteOmitted, undefined);
    assert.ok(heavy.clipboard);
    const heavyJson = JSON.stringify(heavy.clipboard);
    assert.ok(heavyJson.length <= heavyMax);
    assert.ok(estimateBundlePayload(4200000 + heavyJson.length, heavyJson) <= EXPORT_PAYLOAD_BUDGET);
    assert.match(terrainBundleFields(heavy, []).terrainStatus, /Copy terrain/);
    assert.match(terrainBundleFields(heavy, []).terrainStatus, /reduced from 214×178/);

    const m1 = terrainFromSamples(samples, peak, { terrainResolution: "1" });
    assertFittedPaste(m1, peak, 500, 500);
    const notes1 = terrainResolutionNotes(m1, peak);
    assert.match(notes1.join("\n"), /not 1 m/);
    assert.match(notes1.join("\n"), /covers about 500×500 m/);
    assert.equal(typeof m1.elevationAt, "function");
    assert.ok(m1.reliefM >= LIFT_RELIEF_M);

    const hill = metersBox(44.91, 30, 30, "1 m hill", { minSpanM: 1 });
    const fineHill = terrainFromSamples(
      gridSamples(hill, (r, c, lon, lat) => 400 + ((lat - hill.south) / (hill.north - hill.south)) * 40),
      hill,
      { terrainResolution: "1" }
    );
    assert.equal(fineHill.pasteOmitted, undefined);
    assert.equal(fineHill.pasteReduced, undefined);
    assert.deepEqual([fineHill.requestedGridCols, fineHill.requestedGridRows], [30, 30]);
    assert.deepEqual([fineHill.gridCols, fineHill.gridRows], [30, 30]);
    assert.ok(fineHill.gridCols * fineHill.gridRows <= TERRAIN_PASTE_MAX_FLOORS);
    assert.ok(fineHill.cellM <= 1.2);
    assert.equal(/reduced from 30×30/.test(terrainResolutionNotes(fineHill, hill).join("\n")), false);
    assert.equal(fineHill.terrainStyle, "sloped");
    assert.equal(fineHill.clipboard.slopedFloors.length + fineHill.clipboard.raisedFloorZones.length, fineHill.gridCols * fineHill.gridRows);

    const wide = metersBox(44.91, 2500, 2500, "Max draw");
    assert.deepEqual(chooseGrid(200, wide, "5"), [500, 500]);
    assert.deepEqual(chooseGrid(200, wide, "10"), [250, 250]);
    assert.deepEqual(chooseGrid(200, wide, "auto"), [20, 20]);
  });

  it("steps experimental DEM samples down when the budget is short", async () => {
    const peak = metersBox(44.91, 1800, 1400, "Granite Peak");
    const seen = [];
    const fetchFn = async (url) => {
      seen.push(String(url));
      const samples = [];
      for (let i = 0; i < 4; i++) {
        samples.push({
          location: {
            x: peak.west + ((i % 2) + 0.5) * (peak.east - peak.west) * 0.5,
            y: peak.south + (Math.floor(i / 2) + 0.5) * (peak.north - peak.south) * 0.5,
          },
          value: 300 + i * 40,
        });
      }
      return { ok: true, json: async () => ({ samples }) };
    };
    await fetchDemSamples(peak, fetchFn, { terrainResolution: "10", budgetMs: 8000 });
    await fetchDemSamples(peak, fetchFn, { terrainResolution: "10", budgetMs: 5000 });
    await fetchDemSamples(peak, fetchFn, { terrainResolution: "10", budgetMs: 900 });
    await fetchDemSamples(peak, fetchFn, { terrainResolution: "default", budgetMs: 900 });
    assert.equal(new URL(seen[0]).searchParams.get("sampleCount"), "2500");
    assert.equal(new URL(seen[1]).searchParams.get("sampleCount"), "1024");
    assert.equal(new URL(seen[2]).searchParams.get("sampleCount"), "16");
    assert.equal(new URL(seen[3]).searchParams.get("sampleCount"), "144");
    const pack = await fetchTerrainDem(peak, fetchFn, { terrainResolution: "10", budgetMs: 8000 });
    assert.equal(pack.kind, "bare-earth");
    const fitted = fitPasteAxes(180, 140, PASTE_BUILD_MAX_QUADS);
    assert.match(pack.notes.join("\n"), /stepped down to 4/);
    assert.match(pack.notes.join("\n"), new RegExp(fitted[0] + "×" + fitted[1]));
    assert.equal(/180×140/.test(pack.notes.join("\n")), false);
  });
});

describe("Copernicus GLO-30 when 3DEP misses", () => {
  const frame = geoFrame({
    west: -0.13,
    south: 51.506,
    east: -0.126,
    north: 51.51,
    name: "Trafalgar",
  });

  function demFetch(body) {
    return async () => ({ ok: true, json: async () => body });
  }

  function gloGeotiff(zAt) {
    const urls = [];
    return {
      urls,
      geotiff: {
        fromUrl: async (url) => {
          urls.push(String(url));
          const m = String(url).match(/_([NS])(\d{2})_00_([EW])(\d{3})_00_DEM\.tif$/);
          if (!m) throw new Error("bad tile url " + url);
          const latSw = (m[1] === "S" ? -1 : 1) * Number(m[2]);
          const lonSw = (m[3] === "W" ? -1 : 1) * Number(m[4]);
          const resX = 1 / 2400;
          const resY = -1 / 3600;
          const width = 2400;
          const height = 3600;
          const origin = [lonSw, latSw + 1, 0];
          return {
            getImage: async () => ({
              getOrigin: () => origin,
              getResolution: () => [resX, resY, 0],
              getWidth: () => width,
              getHeight: () => height,
              getGDALNoData: () => null,
              readRasters: async ({ window }) => {
                const [left, top, right, bottom] = window;
                const w = right - left;
                const h = bottom - top;
                const data = new Float32Array(w * h);
                for (let y = 0; y < h; y++) {
                  for (let x = 0; x < w; x++) {
                    const lon = origin[0] + (left + x + 0.5) * resX;
                    const lat = origin[1] + (top + y + 0.5) * resY;
                    data[y * w + x] = zAt(lon, lat);
                  }
                }
                data.width = w;
                data.height = h;
                return data;
              },
            }),
          };
        },
      },
    };
  }

  it("names the public AWS tiles for London, Helsinki, and a southern point", () => {
    const { glo30TileUrlForPoint, glo30TilesForFrame } = require("../netlify/lib/copernicus-dem");
    const london = glo30TileUrlForPoint(51.508, -0.128);
    assert.match(london, /Copernicus_DSM_COG_10_N51_00_W001_00_DEM\/Copernicus_DSM_COG_10_N51_00_W001_00_DEM\.tif$/);
    assert.match(london, /^https:\/\/copernicus-dem-30m\.s3\.eu-central-1\.amazonaws\.com\//);
    const helsinki = glo30TileUrlForPoint(60.17, 24.952);
    assert.match(helsinki, /Copernicus_DSM_COG_10_N60_00_E024_00_DEM\.tif$/);
    const sydney = glo30TileUrlForPoint(-33.87, 151.21);
    assert.match(sydney, /Copernicus_DSM_COG_10_S34_00_E151_00_DEM\.tif$/);
    const across = glo30TilesForFrame({ west: -0.002, south: 51.2, east: 0.002, north: 51.21 });
    assert.equal(across.length, 2);
    assert.ok(across.some((u) => u.includes("N51_00_W001_00")));
    assert.ok(across.some((u) => u.includes("N51_00_E000_00")));
  });

  it("keeps a 3DEP grid and does not open a GLO-30 COG", async () => {
    const glo = gloGeotiff(() => 40);
    const samples = [];
    for (let i = 0; i < 4; i++) {
      samples.push({
        location: {
          x: frame.west + ((i % 2) + 0.5) * 0.002,
          y: frame.south + (Math.floor(i / 2) + 0.5) * 0.002,
        },
        value: String(200 + i),
      });
    }
    const pack = await fetchTerrainDem(frame, demFetch({ samples }), {
      allowSurfaceFallback: true,
      geotiff: glo.geotiff,
      terrainResolution: "default",
    });
    assert.equal(pack.kind, "bare-earth");
    assert.equal(pack.attribution, "USGS 3DEP");
    assert.equal(pack.samples.length, 4);
    assert.equal(glo.urls.length, 0);
    const terrain = terrainFromSamples(pack.samples, frame, { kind: pack.kind });
    assert.equal(terrain.kind, "bare-earth");
    assert.match(terrainBundleFields(terrain, []).terrainStatus, /USGS 3DEP bare-earth/);
    assert.equal(/Copernicus/.test(terrainBundleFields(terrain, []).terrainStatus), false);
  });

  it("reads GLO-30 samples when 3DEP returns an error, and only on the dev gate", async () => {
    const span = frame.north - frame.south;
    const zAt = (lon, lat) => 15 + ((lat - frame.south) / span) * 80;
    const glo = gloGeotiff(zAt);
    const fail = demFetch({ error: { message: "Invalid or missing input parameters" } });
    await assert.rejects(
      () => fetchTerrainDem(frame, fail, { geotiff: glo.geotiff, terrainResolution: "default" }),
      /3DEP/
    );
    assert.equal(glo.urls.length, 0);

    const pack = await fetchTerrainDem(frame, fail, {
      allowSurfaceFallback: true,
      geotiff: glo.geotiff,
      terrainResolution: "default",
    });
    assert.equal(pack.kind, "surface");
    assert.equal(pack.attribution, GLO30_CREDIT);
    assert.equal(pack.samples.length, 144);
    assert.equal(glo.urls.length, 1);
    assert.match(glo.urls[0], /Copernicus_DSM_COG_10_N51_00_W001_00_DEM\.tif$/);
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const s of pack.samples) {
      assert.ok(s.lon > frame.west && s.lon < frame.east);
      assert.ok(s.lat > frame.south && s.lat < frame.north);
      assert.equal(Object.keys(s).sort().join(","), "lat,lon,z");
      if (s.z < minZ) minZ = s.z;
      if (s.z > maxZ) maxZ = s.z;
    }
    assert.ok(maxZ - minZ > 50, "relief " + (maxZ - minZ));

    const surface = terrainFromSamples(pack.samples, frame, {
      kind: pack.kind,
      attribution: pack.attribution,
      terrainResolution: "default",
    });
    assert.equal(surface.kind, "surface");
    assert.ok(surface.reliefM >= LIFT_RELIEF_M);
    assert.equal(siteWarrantsLift(surface), false);
    const bare = terrainFromSamples(pack.samples, frame, { kind: "bare-earth" });
    assert.equal(siteWarrantsLift(bare), true);

    const dLon = (frame.east - frame.west) * 0.08;
    const dLat = span * 0.08;
    const hill = squareFeature(
      frame.west + (frame.east - frame.west) * 0.4,
      frame.south + span * 0.72,
      frame.west + (frame.east - frame.west) * 0.4 + dLon,
      frame.south + span * 0.72 + dLat,
      { height: 6.4 }
    );
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [hill] },
      treePoints: [],
      name: "Trafalgar",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain: surface,
    });
    assert.equal(siteWarrantsLift(surface), false);
    assert.equal(typeof demUnderFootprint(surface), "function");
    assert.equal(built.stats.demKind, "surface");
    const hillRing = hill.geometry.coordinates[0];
    const expectedBottom = slopeSeatUnderRing(surface, hillRing);
    assert.ok(expectedBottom >= 20, "slope top " + expectedBottom);
    assert.notEqual(expectedBottom, LIFT_RELIEF_M);
    const areas = built.openintent.floorplans[0].attenuation_areas;
    assert.ok(areas.length >= 1);
    assert.equal(built.stats.buildingsLifted, areas.length);
    const stockTwo = 7.620092660326749;
    let lowest = Infinity;
    for (const area of areas) {
      const bottom = area.area_material.bottom_height;
      assert.equal(area.area_material.top_height, Math.round((bottom + stockTwo) * 10) / 10);
      assert.equal(area.area_material.name, "Building - Two Floor " + bottom.toFixed(1));
      assert.ok(bottom + 0.2 >= expectedBottom, "piece " + bottom);
      if (bottom < lowest) lowest = bottom;
      const zone = built.clipboard.attenuatingZones.find((z) => {
        const type = built.clipboard.attenuatingZoneTypes.find((t) => t.id === z.typeId);
        return type && type.bottomEdge === bottom;
      });
      const type = built.clipboard.attenuatingZoneTypes.find((t) => t.id === zone.typeId);
      assert.equal(type.bottomEdge, bottom);
      assert.equal(type.topEdge, Math.round((bottom + 6.4) * 10) / 10);
    }
    assert.ok(Math.abs(lowest - expectedBottom) <= 0.2, "lowest " + lowest + " seat " + expectedBottom);
    assert.equal(built.stats.demKind, "surface");
    assert.equal(unzipStore(built.zip)["README.txt"], undefined);
    assert.match(terrainBundleFields(surface, []).terrainStatus, /Copernicus DEM GLO-30 surface/);
    assert.equal(/3DEP/.test(terrainBundleFields(surface, []).terrainStatus), false);
    const lifted = buildClutter({
      frame,
      footprintsGeojson: { features: [hill] },
      treePoints: [],
      name: "Trafalgar",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain: bare,
    });
    const liftedAreas = lifted.openintent.floorplans[0].attenuation_areas;
    assert.ok(liftedAreas.length >= 1);
    assert.equal(lifted.stats.buildingsLifted, liftedAreas.length);
    for (const area of liftedAreas) assert.ok(area.area_material.bottom_height >= 20);
  });

  it("places buildings and foliage on a surface slope, including relief under 20 m", () => {
    const frame = geoFrame({ west: -89.7, south: 44.91, east: -89.684, north: 44.926, name: "Hamina slope" });
    const span = frame.north - frame.south;
    const spanLon = frame.east - frame.west;
    const zMild = (r, c, lon, lat) => 400 + ((lat - frame.south) / span) * 12;
    const samples = gridSamples(frame, zMild);
    const surface = terrainFromSamples(samples, frame, { kind: "surface", attribution: GLO30_CREDIT });
    const bare = terrainFromSamples(samples, frame);
    assert.ok(surface.reliefM < LIFT_RELIEF_M, "relief " + surface.reliefM);
    assert.equal(surface.kind, "surface");
    assert.equal(siteWarrantsLift(surface), false);
    assert.equal(siteWarrantsLift(bare), false);
    assert.equal(typeof demUnderFootprint(bare), "function");
    assert.equal(typeof demUnderFootprint(surface), "function");

    const dLat = span * 0.012;
    const dLon = spanLon * 0.012;
    const valley = squareFeature(
      frame.west + spanLon * 0.2,
      frame.south + span * 0.02,
      frame.west + spanLon * 0.2 + dLon,
      frame.south + span * 0.02 + dLat
    );
    const hillLon = frame.west + spanLon * 0.4;
    const hillLat = frame.south + span * 0.7;
    const hill = squareFeature(hillLon, hillLat, hillLon + dLon, hillLat + dLat, { height: 6.4 });
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [valley, hill] },
      treePoints: [],
      name: "Hamina slope",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain: surface,
      includeFoliage: true,
      canopyHits: canopyHitsGrid(frame, hillLon + spanLon * 0.2, hillLat, { pct: 80 }).concat(
        canopyHitsGrid(frame, frame.west + spanLon * 0.15, frame.south + span * 0.02, { pct: 80 })
      ),
      heightSample: () => 14.2,
    });
    const bareBuilt = buildClutter({
      frame,
      footprintsGeojson: { features: [valley, hill] },
      treePoints: [],
      name: "Hamina slope",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain: bare,
    });
    assert.ok(bareBuilt.stats.buildingsLifted >= 1);
    const bareExpected = slopeSeatUnderRing(bare, hill.geometry.coordinates[0]);
    const bareHill = bareBuilt.openintent.floorplans[0].attenuation_areas.find(
      (a) => a.area_material.bottom_height >= bareExpected
    );
    assert.ok(bareHill, "bare-earth hill under 20 m still leaves the floor");

    const areas = built.openintent.floorplans[0].attenuation_areas;
    const buildings = areas.filter((a) => String(a.area_material.name).indexOf("Building") === 0);
    assert.equal(buildings.length, 2);
    const southBottom = slopeSeatUnderRing(surface, valley.geometry.coordinates[0]);
    const expected = slopeSeatUnderRing(surface, hill.geometry.coordinates[0]);
    assert.ok(expected > southBottom, "hill " + expected + " valley " + southBottom);
    assert.ok(expected >= 1 && expected < LIFT_RELIEF_M, "bottom " + expected);
    const hillArea = buildings.find((a) => a.area_material.bottom_height === expected);
    const valleyArea = buildings.find((a) => a !== hillArea);
    assert.ok(hillArea, "uphill building sits on the raised layer");
    assert.ok(valleyArea);
    if (southBottom >= 1) {
      assert.equal(valleyArea.area_material.bottom_height, southBottom);
    } else {
      assert.equal("bottom_height" in valleyArea.area_material, false);
      assert.equal(valleyArea.area_material.top_height, 4.5);
    }
    assert.equal(hillArea.area_material.top_height, Math.round((expected + 7.620092660326749) * 10) / 10);
    const hillZone = built.clipboard.attenuatingZones.find((z) => String(z.typeId).indexOf("bldg-m-") === 0);
    const hillType = built.clipboard.attenuatingZoneTypes.find((t) => t.id === hillZone.typeId);
    assert.equal(hillType.bottomEdge, expected);
    assert.equal(hillType.topEdge, Math.round((expected + 6.4) * 10) / 10);
    assert.ok(hillType.topEdge > hillType.bottomEdge);

    const foliage = areas.filter((a) => {
      const n = String(a.area_material.name);
      return (n.indexOf("Foliage - Heavy") === 0 || n.indexOf("Foliage - Understory") === 0) && a.area_material.bottom_height >= 1;
    });
    const foliageFloor = areas.filter((a) => {
      const n = String(a.area_material.name);
      return (n.indexOf("Foliage - Heavy") === 0 || n.indexOf("Foliage - Understory") === 0) && !("bottom_height" in a.area_material);
    });
    assert.ok(foliage.length >= 1, "uphill canopy sits on the raised layer");
    if (southBottom < 1) assert.ok(foliageFloor.length >= 1, "valley canopy stays on the floor");
    const uphill = foliage.filter((a) => a.area_material.bottom_height + 0.05 >= expected);
    assert.ok(uphill.length >= 1, "uphill bands " + foliage.map((a) => a.area_material.bottom_height).join(","));
    const folBase = Math.min(...uphill.map((a) => a.area_material.bottom_height));
    const folTip = Math.max(...uphill.map((a) => a.area_material.top_height));
    const folMat = uphill.find((a) => a.area_material.bottom_height === folBase).area_material;
    assert.ok(folMat.bottom_height >= 1 && folMat.bottom_height < LIFT_RELIEF_M);
    assert.equal(folTip, Math.round((folBase + 14.2) * 10) / 10);
    const folZone = built.clipboard.attenuatingZones.find((z) => {
      const t = built.clipboard.attenuatingZoneTypes.find((type) => type.id === z.typeId);
      return t && t.bottomEdge === folMat.bottom_height && t.topEdge === folMat.top_height;
    });
    const folType = built.clipboard.attenuatingZoneTypes.find((t) => t.id === folZone.typeId);
    assert.equal(folType.bottomEdge, folMat.bottom_height);
    assert.equal(folType.topEdge, folMat.top_height);
    assert.equal(built.stats.demKind, "surface");
    assert.equal(built.stats.buildingsLifted, southBottom >= 1 ? 2 : 1);
    assert.ok(built.stats.foliageLifted >= 1);
    assert.equal(siteWarrantsLift(surface), false);
  });

  it("treats the dev badge host as the only fallback gate", () => {
    assert.equal(isDevDemHost({ headers: { host: "dev--openclutter.netlify.app" } }), true);
    assert.equal(isDevDemHost({ headers: { host: "deploy-preview-50--openclutter.netlify.app" } }), true);
    assert.equal(isDevDemHost({ headers: { Host: "dev--openclutter.netlify.app" } }), true);
    assert.equal(isDevDemHost({ path: "/dev", headers: {} }), true);
    assert.equal(isDevDemHost({ headers: { host: "openclutter.netlify.app" } }), false);
    assert.equal(isDevDemHost({ headers: {} }), false);
    assert.equal(isDevDemHost(undefined), false);
  });
});

describe("Finland terrain does not wait on 3DEP", () => {
  const hamina = geoFrame({
    west: 27.18,
    south: 60.565,
    east: 27.2,
    north: 60.578,
    name: "Hamina",
  });
  const helsinki = geoFrame({
    west: 24.93,
    south: 60.16,
    east: 24.96,
    north: 60.18,
    name: "Helsinki",
  });
  const vegas = geoFrame({
    west: -115.1735,
    south: 36.1205,
    east: -115.1488,
    north: 36.1355,
    name: "Wynn",
  });

  function gloGeotiff(zAt) {
    const urls = [];
    return {
      urls,
      geotiff: {
        fromUrl: async (url) => {
          urls.push(String(url));
          const m = String(url).match(/_([NS])(\d{2})_00_([EW])(\d{3})_00_DEM\.tif$/);
          if (!m) throw new Error("bad tile url " + url);
          const latSw = (m[1] === "S" ? -1 : 1) * Number(m[2]);
          const lonSw = (m[3] === "W" ? -1 : 1) * Number(m[4]);
          const resX = 1 / 2400;
          const resY = -1 / 3600;
          const width = 2400;
          const height = 3600;
          const origin = [lonSw, latSw + 1, 0];
          return {
            getImage: async () => ({
              getOrigin: () => origin,
              getResolution: () => [resX, resY, 0],
              getWidth: () => width,
              getHeight: () => height,
              getGDALNoData: () => null,
              readRasters: async ({ window }) => {
                const [left, top, right, bottom] = window;
                const w = right - left;
                const h = bottom - top;
                const data = new Float32Array(w * h);
                for (let y = 0; y < h; y++) {
                  for (let x = 0; x < w; x++) {
                    const lon = origin[0] + (left + x + 0.5) * resX;
                    const lat = origin[1] + (top + y + 0.5) * resY;
                    data[y * w + x] = zAt(lon, lat);
                  }
                }
                data.width = w;
                data.height = h;
                return data;
              },
            }),
          };
        },
      },
    };
  }

  function hangUntilAbort(seen) {
    return (url, init) => {
      if (seen) seen.push(String(url));
      return new Promise((resolve, reject) => {
        const signal = init && init.signal;
        const fail = () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        };
        if (signal && signal.aborted) fail();
        else if (signal) signal.addEventListener("abort", fail, { once: true });
        else {
          const timer = setTimeout(fail, 20000);
          if (timer.unref) timer.unref();
        }
      });
    };
  }

  it("treats Finland as outside 3DEP and the US as inside", () => {
    assert.equal(frameHas3dep(hamina), false);
    assert.equal(frameHas3dep(helsinki), false);
    assert.equal(frameHas3dep(vegas), true);
    assert.equal(
      frameHas3dep(geoFrame({ west: -87.91, south: 42.89, east: -87.9, north: 42.9, name: "Oak Creek" })),
      true
    );
    assert.equal(DEP3_PROBE_SAMPLES, 4);
    assert.equal(
      frameHas3dep({ west: -73.8305, south: 45.4262, east: -73.8235, north: 45.4312 }),
      false
    );
    assert.equal(frameHas3dep({ west: -73.48, south: 44.68, east: -73.45, north: 44.72 }), true);
  });

  it("returns a surface grid for Hamina without waiting on a slow 3DEP", async () => {
    const seen = [];
    const span = hamina.north - hamina.south;
    const zAt = (lon, lat) => 8 + ((lat - hamina.south) / span) * 12;
    const glo = gloGeotiff(zAt);
    const t0 = Date.now();
    const pack = await fetchTerrainDem(hamina, hangUntilAbort(seen), {
      allowSurfaceFallback: true,
      geotiff: glo.geotiff,
      terrainResolution: "default",
    });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1200, "elapsed " + elapsed);
    assert.equal(seen.length, 1);
    assert.equal(new URL(seen[0]).searchParams.get("sampleCount"), "4");
    assert.equal(pack.kind, "surface");
    assert.equal(pack.attribution, GLO30_CREDIT);
    assert.equal(pack.samples.length, 144);
    assert.equal(glo.urls.length, 1);
    assert.match(glo.urls[0], /Copernicus_DSM_COG_10_N60_00_E027_00_DEM\.tif$/);
    const surface = terrainFromSamples(pack.samples, hamina, {
      kind: pack.kind,
      attribution: pack.attribution,
      terrainResolution: "default",
    });
    assert.equal(surface.kind, "surface");
    assert.equal(siteWarrantsLift(surface), false);
    assert.equal(typeof demUnderFootprint(surface), "function");
    assert.ok(surface.reliefM > 10 && surface.reliefM < LIFT_RELIEF_M, "relief " + surface.reliefM);
    const dLon = (hamina.east - hamina.west) * 0.08;
    const dLat = span * 0.08;
    const hill = squareFeature(
      hamina.west + (hamina.east - hamina.west) * 0.55,
      hamina.south + span * 0.7,
      hamina.west + (hamina.east - hamina.west) * 0.55 + dLon,
      hamina.south + span * 0.7 + dLat,
      { height: 6.4 }
    );
    const built = buildClutter({
      frame: hamina,
      footprintsGeojson: { features: [hill] },
      treePoints: [],
      name: "Hamina",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain: surface,
    });
    const bottom = built.openintent.floorplans[0].attenuation_areas[0].area_material.bottom_height;
    assert.equal(bottom, slopeSeatUnderRing(surface, hill.geometry.coordinates[0]));
    assert.ok(bottom >= 1 && bottom < LIFT_RELIEF_M, "bottom " + bottom);
    assert.equal(built.stats.demKind, "surface");
    assert.equal(built.stats.buildingsLifted, 1);
    assert.match(terrainBundleFields(surface, []).terrainStatus, /Copernicus DEM GLO-30 surface/);
  });

  it("rests Finland buildings on the pasted slope when that ramp is above the DEM sample", () => {
    const frame = geoFrame({
      west: 27.18,
      south: 60.565,
      east: 27.2,
      north: 60.578,
      name: "Hamina",
    });
    const samples = [];
    const n = 10;
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        const lon = frame.west + ((c + 0.5) / n) * (frame.east - frame.west);
        const lat = frame.south + ((r + 0.5) / n) * (frame.north - frame.south);
        const bump = (r + c) % 2 === 0 ? 16 : 0;
        const rise = ((lat - frame.south) / (frame.north - frame.south)) * 6;
        samples.push({ lon, lat, z: 4 + bump + rise });
      }
    }
    const surface = terrainFromSamples(samples, frame, {
      kind: "surface",
      attribution: GLO30_CREDIT,
      terrainResolution: "default",
    });
    assert.equal(surface.kind, "surface");
    assert.equal(typeof demUnderFootprint(surface), "function");
    assert.equal(surface.terrainStyle, "sloped");
    assert.ok(surface.clipboard.slopedFloors.length > 0);

    function rampZ(quad, x, y) {
      return visualRampZ(surface, quad, x, y);
    }
    function floorAt(x, y) {
      let floor = 0;
      const zones = surface.clipboard.slopedFloors.concat(surface.clipboard.raisedFloorZones);
      for (let i = 0; i < zones.length; i++) {
        const quad = zones[i].area.coordinates[0];
        let inside = true;
        for (let k = 0; k < 4; k++) {
          const a = quad[k];
          const b = quad[(k + 1) % 4];
          const cross = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
          if (cross < -0.02) {
            inside = false;
            break;
          }
        }
        if (!inside) continue;
        const z = quad[0].length >= 3 ? rampZ(quad, x, y) : zones[i].height;
        if (z > floor) floor = z;
      }
      return floor;
    }
    function demOnly(ring) {
      const end = ring.length - 1;
      let max = 0;
      let sx = 0;
      let sy = 0;
      for (let i = 0; i < end; i++) {
        const z = Math.max(0, Math.round((surface.elevationAt(ring[i][0], ring[i][1]) - surface.datumZ) * 10) / 10);
        if (z > max) max = z;
        sx += ring[i][0];
        sy += ring[i][1];
      }
      const zc = Math.max(0, Math.round((surface.elevationAt(sx / end, sy / end) - surface.datumZ) * 10) / 10);
      return Math.max(max, zc);
    }

    let picked = null;
    const steps = 12;
    const dLon = (frame.east - frame.west) * 0.02;
    const dLat = (frame.north - frame.south) * 0.02;
    for (let r = 1; r < steps && !picked; r++) {
      for (let c = 1; c < steps && !picked; c++) {
        const lon = frame.west + (c / steps) * (frame.east - frame.west);
        const lat = frame.south + (r / steps) * (frame.north - frame.south);
        const ring = [
          [lon, lat],
          [lon + dLon, lat],
          [lon + dLon, lat + dLat],
          [lon, lat + dLat],
          [lon, lat],
        ];
        let floor = 0;
        for (const [fx, fy] of [
          [0.2, 0.2],
          [0.8, 0.2],
          [0.2, 0.8],
          [0.8, 0.8],
          [0.5, 0.5],
        ]) {
          const xy = llToClipboard(lon + dLon * fx, lat + dLat * fy, frame);
          const z = floorAt(xy[0], xy[1]);
          if (z > floor) floor = z;
        }
        const dem = demOnly(ring);
        if (floor > dem + 0.8) picked = { ring, floor, dem, lon, lat };
      }
    }
    assert.ok(picked, "expected a raised layer above the DEM sample");
    const uphill = slopeTopUnderRing(surface, picked.ring);
    const bottom = slopeSeatUnderRing(surface, picked.ring);
    assert.ok(uphill + 0.05 >= picked.floor, "uphill " + uphill + " floor " + picked.floor);
    assert.ok(bottom + 1.2 >= Math.min(picked.dem, picked.floor), "bottom " + bottom + " dem " + picked.dem);
    assert.ok(bottom <= picked.floor + 0.05, "bottom " + bottom + " floats above " + picked.floor);

    const feature = squareFeature(picked.lon, picked.lat, picked.lon + dLon, picked.lat + dLat, { height: 8.3 });
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [feature] },
      treePoints: [],
      name: "Hamina",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain: surface,
    });
    const areas = built.openintent.floorplans[0].attenuation_areas;
    const zones = built.clipboard.attenuatingZones;
    assert.equal(areas.length, zones.length);
    assert.ok(areas.length >= 1 && areas.length <= SPLIT_MAX_PIECES);
    let lowest = Infinity;
    for (let i = 0; i < areas.length; i++) {
      const mat = areas[i].area_material;
      assert.ok(mat.bottom_height + 0.2 >= bottom, "piece " + mat.bottom_height + " under seat " + bottom);
      assert.ok(mat.bottom_height <= uphill + 0.05, "piece " + mat.bottom_height + " above " + uphill);
      assert.equal(mat.top_height, Math.round((mat.bottom_height + 7.620092660326749) * 10) / 10);
      const type = built.clipboard.attenuatingZoneTypes.find((t) => t.id === zones[i].typeId);
      assert.equal(type.bottomEdge, mat.bottom_height);
      assert.equal(type.topEdge, Math.round((type.bottomEdge + 8.3) * 10) / 10);
      if (mat.bottom_height < lowest) lowest = mat.bottom_height;
    }
    assert.ok(lowest + 0.05 >= bottom && lowest <= bottom + 1.5, "lowest " + lowest + " seat " + bottom);
    assert.equal(built.stats.buildingsLifted, areas.length);
    assert.equal(built.stats.demKind, "surface");

    const us = geoFrame({ west: -89.7, south: 44.91, east: -89.684, north: 44.926, name: "Granite Peak" });
    const span = us.north - us.south;
    const spanLon = us.east - us.west;
    const usSamples = [];
    for (let r = 0; r < 6; r++) {
      for (let c = 0; c < 6; c++) {
        const lon = us.west + ((c + 0.5) / 6) * spanLon;
        const lat = us.south + ((r + 0.5) / 6) * span;
        const t = (lat - us.south) / span;
        usSamples.push({ lon, lat, z: t < 0.35 ? 300 : 300 + ((t - 0.35) / 0.65) * 180 });
      }
    }
    const bare = terrainFromSamples(usSamples, us);
    assert.equal(bare.kind, "bare-earth");
    assert.equal(siteWarrantsLift(bare), true);
    const hill = squareFeature(
      us.west + spanLon * 0.5,
      us.south + span * 0.75,
      us.west + spanLon * 0.5 + spanLon * 0.04,
      us.south + span * 0.75 + span * 0.03,
      { height: 6.4 }
    );
    const usBuilt = buildClutter({
      frame: us,
      footprintsGeojson: { features: [hill] },
      treePoints: [],
      name: "Granite Peak",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain: bare,
    });
    const usAreas = usBuilt.openintent.floorplans[0].attenuation_areas;
    assert.ok(usAreas.length >= 1);
    for (const usArea of usAreas) {
      const usMat = usArea.area_material;
      assert.ok(usMat.bottom_height >= 50, "us bottom " + usMat.bottom_height);
      assert.equal(usMat.top_height, Math.round((usMat.bottom_height + 7.620092660326749) * 10) / 10);
    }
    assert.equal(usBuilt.stats.buildingsLifted, usAreas.length);
    const mild = terrainFromSamples(
      usSamples.map((s) => ({ lon: s.lon, lat: s.lat, z: 400 + ((s.lat - us.south) / span) * 12 })),
      us
    );
    assert.equal(siteWarrantsLift(mild), false);
    assert.equal(typeof demUnderFootprint(mild), "function");
  });

  it("keeps Copernicus when a US 3DEP read is still out at the aside abort", async () => {
    const glo = gloGeotiff((lon, lat) => 620 + (lat - vegas.south) * 2000);
    const seen = [];
    const ctrl = new AbortController();
    const t0 = Date.now();
    const job = fetchTerrainDem(vegas, hangUntilAbort(seen), {
      allowSurfaceFallback: true,
      parallelSurface: true,
      geotiff: glo.geotiff,
      terrainResolution: "auto",
      budgetMs: 4500,
      fitAnswerClock: true,
      signal: ctrl.signal,
    });
    setTimeout(() => ctrl.abort(), 300);
    const pack = await job;
    assert.ok(Date.now() - t0 < 2000, "elapsed " + (Date.now() - t0));
    assert.equal(pack.kind, "surface");
    assert.equal(pack.attribution, GLO30_CREDIT);
    assert.ok(pack.samples.length >= 4, "samples " + pack.samples.length);
    assert.ok(glo.urls.length >= 1);
    assert.ok(seen.length >= 1);
    const terrain = terrainFromSamples(pack.samples, vegas, {
      kind: pack.kind,
      terrainStyle: "sloped",
      terrainResolution: "auto",
    });
    assert.ok(terrain.clipboard);
    assert.ok(terrain.sloped + terrain.raised > 0, "floors " + terrain.sloped + " " + terrain.raised);
    assert.match(terrainBundleFields(terrain, pack.notes).terrainStatus, /Copernicus DEM GLO-30 surface/);
    assert.match(terrainBundleFields(terrain, pack.notes).terrainStatus, /Copy terrain/);
  });

  it("still prefers 3DEP on the aside when bare earth returns in time", async () => {
    const glo = gloGeotiff(() => 900);
    const samples = [];
    for (let i = 0; i < 4; i++) {
      samples.push({
        location: {
          x: vegas.west + ((i % 2) + 0.5) * (vegas.east - vegas.west) * 0.5,
          y: vegas.south + (Math.floor(i / 2) + 0.5) * (vegas.north - vegas.south) * 0.5,
        },
        value: String(600 + i * 10),
      });
    }
    const pack = await fetchTerrainDem(
      vegas,
      async () => ({ ok: true, json: async () => ({ samples }) }),
      {
        allowSurfaceFallback: true,
        parallelSurface: true,
        geotiff: glo.geotiff,
        terrainResolution: "auto",
        budgetMs: 4500,
        fitAnswerClock: true,
      }
    );
    assert.equal(pack.kind, "bare-earth");
    assert.equal(pack.attribution, "USGS 3DEP");
    assert.equal(pack.samples.length, 4);
  });

  it("still prefers a US 3DEP grid over GLO-30", async () => {
    const glo = gloGeotiff(() => 40);
    const samples = [];
    for (let i = 0; i < 4; i++) {
      samples.push({
        location: {
          x: vegas.west + ((i % 2) + 0.5) * (vegas.east - vegas.west) * 0.5,
          y: vegas.south + (Math.floor(i / 2) + 0.5) * (vegas.north - vegas.south) * 0.5,
        },
        value: String(600 + i * 10),
      });
    }
    const seen = [];
    const fetchFn = async (url) => {
      seen.push(String(url));
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { ok: true, json: async () => ({ samples }) };
    };
    const t0 = Date.now();
    const pack = await fetchTerrainDem(vegas, fetchFn, {
      allowSurfaceFallback: true,
      geotiff: glo.geotiff,
      terrainResolution: "finest",
    });
    assert.ok(Date.now() - t0 >= 200);
    assert.equal(pack.kind, "bare-earth");
    assert.equal(pack.attribution, "USGS 3DEP");
    assert.equal(glo.urls.length, 0);
    assert.equal(new URL(seen[0]).searchParams.get("sampleCount"), "576");
    const terrain = terrainFromSamples(pack.samples, vegas, { kind: pack.kind });
    assert.equal(terrain.kind, "bare-earth");
    assert.ok(terrain.reliefM >= LIFT_RELIEF_M);
    assert.equal(siteWarrantsLift(terrain), true);
  });

  it("names a stepped-down 3DEP count and still builds both terrain styles", async () => {
    const seen = [];
    const fetchFn = async (url) => {
      seen.push(String(url));
      const samples = [];
      for (let r = 0; r < 8; r++) {
        for (let c = 0; c < 8; c++) {
          samples.push({
            location: {
              x: vegas.west + ((c + 0.5) / 8) * (vegas.east - vegas.west),
              y: vegas.south + ((r + 0.5) / 8) * (vegas.north - vegas.south),
            },
            value: String(600 + r * 5),
          });
        }
      }
      return { ok: true, json: async () => ({ samples }) };
    };
    const pack = await fetchTerrainDem(vegas, fetchFn, {
      allowSurfaceFallback: true,
      terrainResolution: "auto",
      sampleCount: 64,
    });
    assert.equal(new URL(seen[0]).searchParams.get("sampleCount"), "64");
    assert.equal(pack.kind, "bare-earth");
    assert.match((pack.notes || []).join("\n"), /stepped down to 64/);
    const raised = terrainFromSamples(pack.samples, vegas, {
      terrainStyle: "raised",
      kind: pack.kind,
      terrainResolution: "auto",
    });
    const sloped = terrainFromSamples(pack.samples, vegas, {
      terrainStyle: "sloped",
      kind: pack.kind,
      terrainResolution: "auto",
    });
    assert.equal(raised.terrainStyle, "raised");
    assert.equal(sloped.terrainStyle, "sloped");
    assert.equal(sloped.gridCols, 20);
    assert.equal(sloped.gridRows, 20);
    assert.ok(raised.raised >= 1 && raised.raised <= 400);
    assert.equal(raised.sloped, 0);
    assert.ok(raised.gridCols <= 20 && raised.gridRows <= 20);
    assert.match(terrainBundleFields(raised, pack.notes).terrainStatus, /Terrain raised layers/);
    assert.match(terrainBundleFields(sloped, pack.notes).terrainStatus, /Terrain sloped/);
  });

  it("uses a coarser GLO-30 lattice when little time remains, and the full count when it does not", async () => {
    const zAt = (lon, lat) => 5 + (lat - hamina.south) * 800;
    const short = gloGeotiff(zAt);
    const fail = async () => ({ ok: true, json: async () => ({ error: { message: "outside" } }) });
    const coarse = await fetchTerrainDem(hamina, fail, {
      allowSurfaceFallback: true,
      geotiff: short.geotiff,
      terrainResolution: "finest",
      budgetMs: 900,
    });
    assert.equal(coarse.kind, "surface");
    assert.ok(coarse.samples.length >= 4, "samples " + coarse.samples.length);
    assert.ok(coarse.samples.length <= 16, "samples " + coarse.samples.length);
    const mesh = terrainFromSamples(coarse.samples, hamina, { kind: "surface", terrainResolution: "finest" });
    assert.ok(mesh && mesh.clipboard);
    assert.equal(mesh.kind, "surface");
    assert.equal(siteWarrantsLift(mesh), false);

    const full = gloGeotiff(zAt);
    const fine = await fetchTerrainDem(hamina, fail, {
      allowSurfaceFallback: true,
      geotiff: full.geotiff,
      terrainResolution: "finest",
      budgetMs: 8000,
    });
    assert.equal(fine.samples.length, 576);
    assert.equal(fine.kind, "surface");
    assert.match((coarse.notes || []).join("\n"), /stepped down to 16/);
    assert.equal(/timed out|omitted/i.test((coarse.notes || []).join("\n")), false);
    assert.equal(/stepped down/.test((fine.notes || []).join("\n")), false);
  });

  it("skips the 3DEP probe on a reserved Finland retry and still coarsens", async () => {
    const seen = [];
    const zAt = (lon, lat) => 5 + (lat - hamina.south) * 800;
    const glo = gloGeotiff(zAt);
    const pack = await fetchTerrainDem(hamina, hangUntilAbort(seen), {
      allowSurfaceFallback: true,
      geotiff: glo.geotiff,
      terrainResolution: "auto",
      budgetMs: 900,
      skip3depProbe: true,
    });
    assert.equal(seen.length, 0);
    assert.equal(pack.kind, "surface");
    assert.ok(pack.samples.length >= 4 && pack.samples.length <= 16, "samples " + pack.samples.length);
    assert.match((pack.notes || []).join("\n"), /stepped down/);
    const mesh = terrainFromSamples(pack.samples, hamina, { kind: "surface", terrainResolution: "auto" });
    assert.ok(mesh && mesh.clipboard);
    assert.match(terrainBundleFields(mesh, pack.notes).terrainStatus, /Copy terrain/);
    assert.equal(/timed out/i.test(terrainBundleFields(mesh, pack.notes).terrainStatus), false);
  });

  it("rejects with a timeout only after GLO-30 is aborted too", async () => {
    const ctrl = new AbortController();
    let gloStarted = 0;
    const geotiff = {
      fromUrl: async (url, _opts, signal) => {
        gloStarted += 1;
        await new Promise((resolve, reject) => {
          const fail = () => {
            const err = new Error("The operation was aborted");
            err.name = "AbortError";
            reject(err);
          };
          if (signal && signal.aborted) fail();
          else if (signal) signal.addEventListener("abort", fail, { once: true });
          else setTimeout(fail, 5000);
        });
        throw new Error("unreachable " + url);
      },
    };
    const job = fetchTerrainDem(hamina, hangUntilAbort(), {
      allowSurfaceFallback: true,
      geotiff,
      signal: ctrl.signal,
      terrainResolution: "default",
    });
    setTimeout(() => ctrl.abort(), 900);
    await assert.rejects(job, /abort|timeout/i);
    assert.equal(gloStarted, 1);

    const miss = gloGeotiff(() => 1);
    miss.geotiff.fromUrl = async () => {
      throw new Error("HTTP 404");
    };
    await assert.rejects(
      () =>
        fetchTerrainDem(hamina, hangUntilAbort(), {
          allowSurfaceFallback: true,
          geotiff: miss.geotiff,
          terrainResolution: "default",
        }),
      /Copernicus GLO-30 elevation read failed \(HTTP 404\)/
    );
  });

  function usSamples(n, base) {
    const out = [];
    const side = Math.max(2, Math.round(Math.sqrt(n)));
    for (let r = 0; r < side; r++) {
      for (let c = 0; c < side; c++) {
        out.push({
          location: {
            x: vegas.west + ((c + 0.5) / side) * (vegas.east - vegas.west),
            y: vegas.south + ((r + 0.5) / side) * (vegas.north - vegas.south),
          },
          value: String(base + r * 3),
        });
      }
    }
    return out;
  }

  it("retries a US 3DEP error and keeps bare earth instead of GLO-30", async () => {
    const glo = gloGeotiff(() => 900);
    const seen = [];
    const fetchFn = async (url) => {
      seen.push(String(url));
      if (seen.length === 1) return { ok: false, status: 504, json: async () => ({}) };
      if (seen.length === 2) return { ok: true, json: async () => ({ error: { message: "Error performing getSamples" } }) };
      return { ok: true, json: async () => ({ samples: usSamples(16, 600) }) };
    };
    const pack = await fetchTerrainDem(vegas, fetchFn, {
      allowSurfaceFallback: true,
      geotiff: glo.geotiff,
      terrainResolution: "auto",
      backgroundDem: true,
      dep3RetryWaitMs: 5,
    });
    assert.equal(seen.length, 3);
    assert.equal(pack.kind, "bare-earth");
    assert.equal(pack.attribution, "USGS 3DEP");
    assert.equal(glo.urls.length, 0);
  });

  it("retries a US 3DEP answer with no usable samples", async () => {
    const glo = gloGeotiff(() => 900);
    let calls = 0;
    const fetchFn = async (url) => {
      if (/exportImage/.test(String(url))) return { ok: false, status: 404, json: async () => ({}) };
      calls++;
      return { ok: true, json: async () => ({ samples: calls === 1 ? [] : usSamples(16, 600) }) };
    };
    const pack = await fetchTerrainDem(vegas, fetchFn, {
      allowSurfaceFallback: true,
      geotiff: glo.geotiff,
      terrainResolution: "auto",
      dep3RetryWaitMs: 5,
    });
    assert.equal(calls, 2);
    assert.equal(pack.kind, "bare-earth");
    assert.equal(glo.urls.length, 0);
  });

  it("falls back to GLO-30 in the US only after the 3DEP retries also fail", async () => {
    const glo = gloGeotiff(() => 900);
    let getSamples = 0;
    let exportImage = 0;
    const fetchFn = async (url) => {
      if (/exportImage/.test(String(url))) exportImage++;
      else getSamples++;
      return { ok: false, status: 503, json: async () => ({}) };
    };
    const pack = await fetchTerrainDem(vegas, fetchFn, {
      allowSurfaceFallback: true,
      geotiff: glo.geotiff,
      terrainResolution: "auto",
      dep3RetryWaitMs: 5,
    });
    assert.equal(getSamples, 5);
    assert.ok(exportImage >= 1, "exportImage failover should run after a getSamples 5xx");
    assert.equal(pack.kind, "surface");
    assert.equal(pack.attribution, GLO30_CREDIT);
    assert.equal(glo.urls.length, 1);
  });

  it("does not retry 3DEP when the DEM slice is too short", async () => {
    const glo = gloGeotiff(() => 900);
    let getSamples = 0;
    const fetchFn = async (url) => {
      if (!/exportImage/.test(String(url))) getSamples++;
      return { ok: false, status: 503, json: async () => ({}) };
    };
    const pack = await fetchTerrainDem(vegas, fetchFn, {
      allowSurfaceFallback: true,
      geotiff: glo.geotiff,
      terrainResolution: "auto",
      budgetMs: 4500,
      dep3RetryWaitMs: 5,
    });
    assert.equal(getSamples, 1);
    assert.equal(pack.kind, "surface");
  });

  it("builds a bare-earth lattice from an exportImage grid", () => {
    const fine = {
      west: vegas.west,
      south: vegas.south,
      east: vegas.east,
      north: vegas.north,
      cols: 3,
      rows: 3,
      z: Float32Array.from([600, 601, 602, 610, 611, 612, 620, 621, 622]),
    };
    const samples = samplesFromFineGrid(fine, vegas, 16);
    assert.ok(samples.length >= 4);
    assert.ok(samples.every((s) => s.z >= 600 && s.z <= 622));
    assert.ok(samples.every((s) => s.lon >= vegas.west && s.lon <= vegas.east));
  });

  it("reuses a cached 3DEP grid when a later getSamples is 502", async () => {
    const fs = require("node:fs");
    const path = require("node:path");
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "oc-dem-cache-"));
    setDemCacheDir(dir);
    setDemCacheLimits({ maxBytes: 1024 * 1024, ttlMs: 60 * 1000 });
    assert.equal(DEM_CACHE_MAX_BYTES, 128 * 1024 * 1024);
    assert.equal(DEM_CACHE_TTL_MS, 30 * 24 * 60 * 60 * 1000);
    const glo = gloGeotiff(() => 900);
    const prev = global.fetch;
    let live = 0;
    global.fetch = async (url) => {
      live++;
      if (/exportImage/.test(String(url))) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, json: async () => ({ samples: usSamples(16, 600) }) };
    };
    try {
      const first = await fetchTerrainDem(vegas, null, {
        allowSurfaceFallback: true,
        geotiff: glo.geotiff,
        terrainResolution: "auto",
        dep3RetryWaitMs: 5,
      });
      assert.equal(first.kind, "bare-earth");
      const afterFirst = live;
      assert.ok(afterFirst >= 1);
      global.fetch = async () => {
        live++;
        return { ok: false, status: 502, json: async () => ({}) };
      };
      const second = await fetchTerrainDem(vegas, null, {
        allowSurfaceFallback: true,
        geotiff: glo.geotiff,
        terrainResolution: "auto",
        dep3RetryWaitMs: 5,
      });
      assert.equal(second.kind, "bare-earth");
      assert.equal(second.attribution, "USGS 3DEP");
      assert.equal(second.samples.length, first.samples.length);
      assert.equal(live, afterFirst);
      assert.equal(glo.urls.length, 0);
    } finally {
      global.fetch = prev;
      setDemCacheDir(undefined);
      setDemCacheLimits(undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not retry 3DEP outside coverage", async () => {
    const glo = gloGeotiff(() => 40);
    let calls = 0;
    const fetchFn = async () => {
      calls++;
      return { ok: false, status: 503, json: async () => ({}) };
    };
    const pack = await fetchTerrainDem(hamina, fetchFn, {
      allowSurfaceFallback: true,
      geotiff: glo.geotiff,
      terrainResolution: "auto",
    });
    assert.equal(calls, 1);
    assert.equal(pack.kind, "surface");
  });
});

describe("Finland paste quads are square ground meters", () => {
  function lockedHamina(halfM) {
    const jpeg = require("jpeg-js");
    const lat = 60.5694;
    const lon = 27.1975;
    const mpd = metersPerDeg(lat);
    const box = {
      west: lon - halfM / mpd.lon,
      south: lat - halfM / mpd.lat,
      east: lon + halfM / mpd.lon,
      north: lat + halfM / mpd.lat,
    };
    const drawn = geoFrame(box, { maxSide: IMAGERY_MAX_SIDE_DEV });
    const content = esriContentExtent(box, drawn.imgW, drawn.imgH);
    const snapped = geoFrame(content, {
      imgW: drawn.imgW,
      imgH: drawn.imgH,
      maxSpanM: 10000,
      minSpanM: 1,
    });
    const data = Buffer.alloc(snapped.imgW * snapped.imgH * 4, 90);
    const jpegBuf = Buffer.from(jpeg.encode({ data, width: snapped.imgW, height: snapped.imgH }, 40).data);
    const locked = lockIsotropicImagery(snapped, jpegBuf, { maxSide: IMAGERY_MAX_SIDE_DEV });
    assert.equal(locked.groundMeters, true);
    assert.equal(locked.resampled, true);
    const geo = geodesicSpans(locked.frame);
    assert.ok(Math.abs(locked.frame.widthM - geo.widthM) / geo.widthM < 0.02);
    assert.ok(Math.abs(locked.frame.lengthM - geo.lengthM) / geo.lengthM < 0.02);
    assert.ok(locked.frame.lengthM / locked.frame.widthM > 1.8, "padded N–S ground meters");
    return locked.frame;
  }

  function rampSamples(frame, relief) {
    const samples = [];
    const n = 8;
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        const lon = frame.west + ((c + 0.5) / n) * (frame.east - frame.west);
        const lat = frame.south + ((r + 0.5) / n) * (frame.north - frame.south);
        const t = (lat - frame.south) / (frame.north - frame.south);
        samples.push({ lon, lat, z: 8 + t * relief });
      }
    }
    return samples;
  }

  function cellEdges(terrain) {
    const zones = terrain.clipboard.slopedFloors.concat(terrain.clipboard.raisedFloorZones);
    assert.equal(zones.length, terrain.gridCols * terrain.gridRows);
    let sumW = 0;
    let sumH = 0;
    let n = 0;
    const step = Math.max(1, Math.floor(zones.length / 12));
    for (let i = 0; i < zones.length; i += step) {
      const ring = zones[i].area.coordinates[0];
      const e01 = Math.hypot(ring[1][0] - ring[0][0], ring[1][1] - ring[0][1]);
      const e12 = Math.hypot(ring[2][0] - ring[1][0], ring[2][1] - ring[1][1]);
      const alongX = Math.abs(ring[1][0] - ring[0][0]) >= Math.abs(ring[1][1] - ring[0][1]);
      sumW += alongX ? e01 : e12;
      sumH += alongX ? e12 : e01;
      n += 1;
    }
    return { ew: sumW / n, ns: sumH / n };
  }

  function assertSquareMeters(terrain, frame) {
    const q = cellEdges(terrain);
    const aspect = Math.max(q.ew, q.ns) / Math.min(q.ew, q.ns);
    assert.ok(aspect < 1.12, "aspect " + aspect.toFixed(3) + " edges " + q.ew.toFixed(2) + "×" + q.ns.toFixed(2));
    assert.ok(Math.abs(q.ew * terrain.gridCols - frame.widthM) / frame.widthM < 0.03, "east " + q.ew);
    assert.ok(Math.abs(q.ns * terrain.gridRows - frame.lengthM) / frame.lengthM < 0.03, "north " + q.ns);
    assert.ok(Math.abs(q.ew - terrain.cellM) / terrain.cellM < 0.08, "cell ew " + q.ew + " vs " + terrain.cellM);
    assert.ok(Math.abs(q.ns - terrain.cellM) / terrain.cellM < 0.08, "cell ns " + q.ns + " vs " + terrain.cellM);
    assert.ok(q.ew < 200 && q.ns < 200, "not a degree-stretched slab " + q.ew.toFixed(1) + "×" + q.ns.toFixed(1));
    const status = terrainBundleFields(terrain, []).terrainStatus;
    const shown = formatCellM(terrain.cellM).replace(".", "\\.");
    assert.match(status, new RegExp("~" + shown + " m"));
    assert.match(status, new RegExp(terrain.gridCols + "×" + terrain.gridRows));
    assert.equal(/keeps the coarse mesh/.test(status), false);
    assert.equal(/500×500/.test(status), false);
    return q;
  }

  const frame = lockedHamina(400);

  it("plans a 1 m town under 20 m of relief as square meter cells, finer than native GLO-30", () => {
    const planned = chooseGrid(12, frame, "1");
    assert.ok(!(planned[0] === 6 && planned[1] === 5), "1 m must not stay on the 6×5 ladder");
    const terrain = terrainFromSamples(rampSamples(frame, 12), frame, {
      terrainResolution: "1",
      kind: "surface",
      attribution: GLO30_CREDIT,
    });
    assert.equal(terrain.kind, "surface");
    assert.ok(terrain.reliefM < LIFT_RELIEF_M, "relief " + terrain.reliefM);
    assert.ok(terrain.clipboard);
    const q = assertSquareMeters(terrain, frame);
    assert.ok(terrain.raised + terrain.sloped <= TERRAIN_PASTE_MAX_FLOORS, "floors " + (terrain.raised + terrain.sloped));
    assert.ok(JSON.stringify(terrain.clipboard).length <= TERRAIN_PASTE_MAX_BYTES);
    assert.ok(q.ew > 4 && q.ns > 4);
    assert.equal(terrain.pasteOmitted, undefined);
    assert.equal(terrain.clipboard.slopedFloors.concat(terrain.clipboard.raisedFloorZones).every((z) => z.slabOnly === false), true);
    const notes = terrainResolutionNotes(terrain, frame).join("\n");
    assert.match(notes, /not 1 m/);
    assert.match(terrainBundleFields(terrain, []).terrainStatus, /Copy terrain/);
  });

  it("keeps Auto on that town square and inside 20×20", () => {
    const terrain = terrainFromSamples(rampSamples(frame, 12), frame, {
      terrainResolution: "auto",
      kind: "surface",
    });
    const q = assertSquareMeters(terrain, frame);
    assert.ok(terrain.gridCols <= PASTE_SOFT_GRID && terrain.gridRows <= PASTE_SOFT_GRID);
    assert.equal(terrain.terrainStyle, "sloped");
    assert.equal(terrain.raised + terrain.sloped, terrain.gridCols * terrain.gridRows);
    assert.match(terrainBundleFields(terrain, []).terrainStatus, /Terrain sloped/);
    assert.ok(q.ew > 40 && q.ew < 120, "auto cell " + q.ew);
    const long = Math.max(frame.widthM, frame.lengthM);
    const expect = long / PASTE_SOFT_GRID;
    assert.ok(Math.abs(q.ew - expect) / expect < 0.15, q.ew + " vs " + expect);
    assert.equal(/past 20×20/.test(terrainBundleFields(terrain, []).terrainStatus), false);
  });

  it("keeps a high-relief 1 m Finland mesh square after the paste budget", () => {
    const terrain = terrainFromSamples(rampSamples(frame, 40), frame, {
      terrainResolution: "1",
      kind: "surface",
    });
    assert.ok(terrain.reliefM >= LIFT_RELIEF_M);
    const q = assertSquareMeters(terrain, frame);
    assert.ok(q.ew > 4, "cell " + q.ew);
    assert.ok(terrain.raised + terrain.sloped <= TERRAIN_PASTE_MAX_FLOORS);
    assert.ok(JSON.stringify(terrain.clipboard).length <= TERRAIN_PASTE_MAX_BYTES);
    assert.equal(terrain.pasteReduced, true);
  });

  it("leaves a US 1 m site on the relief ladder and the 500 cap", () => {
    const mild = metersBox(44.91, 800, 800, "US town");
    assert.deepEqual(chooseGrid(12, mild, "1"), [6, 5]);
    assert.deepEqual(chooseGrid(12, mild, "auto"), [20, 20]);
    const peak = metersBox(44.91, 1800, 1400, "Granite Peak");
    assert.deepEqual(chooseGrid(200, peak, "1"), [500, 500]);
    assert.deepEqual(chooseGrid(200, peak, "auto"), [20, 20]);
    const us = terrainFromSamples(rampSamples(mild, 12), mild, { terrainResolution: "1" });
    assert.match(terrainBundleFields(us, []).terrainStatus, /keeps the coarse mesh/);
  });

  it("locks the paste quad budget to the export's first-pass paste cap", () => {
    const budget = pastePlanQuadBudget();
    assert.equal(budget, TERRAIN_PASTE_MAX_FLOORS);
    assert.equal(TERRAIN_PASTE_MAX_FLOORS, 1500);
    assert.equal(TERRAIN_PASTE_MAX_BYTES, 400 * 1024);
    assert.ok(budget <= Math.min(PASTE_BUILD_MAX_QUADS, Math.floor(TERRAIN_PASTE_JSON_MAX / 240)));
    const [cols, rows] = squareMeterAxes(frame.widthM, frame.lengthM, 1, 500);
    assert.ok(Math.max(cols, rows) <= 500);
    assert.ok(Math.abs(frame.widthM / cols - frame.lengthM / rows) / (frame.widthM / cols) < 0.08);
  });
});

/** Meters above the lowest sample. Stored ramp z is already that height. */
function visualRampZ(terrain, quad, x, y) {
  const zLo = quad[0][2];
  const zHi = quad[2][2];
  const p = quad[0];
  const q = quad[1];
  const r = quad[2];
  const ux = q[0] - p[0];
  const uy = q[1] - p[1];
  const uz = q[2] - p[2];
  const vx = r[0] - p[0];
  const vy = r[1] - p[1];
  const vz = r[2] - p[2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  let z = p[2];
  if (Math.abs(nz) > 1e-8) z = p[2] - (nx * (x - p[0]) + ny * (y - p[1])) / nz;
  if (z < zLo) z = zLo;
  else if (z > zHi) z = zHi;
  return Math.round(z * 10) / 10;
}

function pastedFloorAt(terrain, x, y) {
  let floor = null;
  const zones = (terrain.clipboard.slopedFloors || []).concat(terrain.clipboard.raisedFloorZones || []);
  for (let i = 0; i < zones.length; i++) {
    const zone = zones[i];
    const quad = zone.area.coordinates[0];
    let inside = true;
    const closed =
      quad.length > 4 &&
      quad[0][0] === quad[quad.length - 1][0] &&
      quad[0][1] === quad[quad.length - 1][1];
    const n = closed ? quad.length - 1 : quad.length;
    const m = Math.min(n, 4);
    for (let k = 0; k < m; k++) {
      const a = quad[k];
      const b = quad[(k + 1) % m];
      const cross = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
      const edge = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const tol = quad[0].length >= 3 ? 0.05 : 0.02 * Math.max(1, edge);
      if (cross < -tol) {
        inside = false;
        break;
      }
    }
    if (!inside) continue;
    const z = quad[0].length >= 3 ? visualRampZ(terrain, quad, x, y) : Number(zone.height) || 0;
    if (floor == null || z > floor) floor = z;
  }
  return floor;
}

function maxPastedFloor(terrain, clipRing) {
  const n =
    clipRing.length > 1 &&
    clipRing[0][0] === clipRing[clipRing.length - 1][0] &&
    clipRing[0][1] === clipRing[clipRing.length - 1][1]
      ? clipRing.length - 1
      : clipRing.length;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    minX = Math.min(minX, clipRing[i][0]);
    maxX = Math.max(maxX, clipRing[i][0]);
    minY = Math.min(minY, clipRing[i][1]);
    maxY = Math.max(maxY, clipRing[i][1]);
  }
  function inside(x, y) {
    let inn = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = clipRing[i][0];
      const yi = clipRing[i][1];
      const xj = clipRing[j][0];
      const yj = clipRing[j][1];
      const dx = xj - xi;
      const dy = yj - yi;
      const cross = (x - xi) * dy - (y - yi) * dx;
      if (Math.abs(cross) <= 0.05 * Math.max(1, Math.hypot(dx, dy))) {
        const dot = (x - xi) * dx + (y - yi) * dy;
        if (dot >= -0.05 && dot <= dx * dx + dy * dy + 0.05) return true;
      }
      const inter = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-20) + xi;
      if (inter) inn = !inn;
    }
    return inn;
  }
  let max = 0;
  const N = 28;
  for (let r = 0; r <= N; r++) {
    for (let c = 0; c <= N; c++) {
      const x = minX + (c / N) * (maxX - minX);
      const y = minY + (r / N) * (maxY - minY);
      if (!inside(x, y)) continue;
      const z = pastedFloorAt(terrain, x, y);
      if (z == null || !(z > max)) continue;
      max = z;
    }
  }
  return max;
}

/**
 * Visible pasted floor under a clipboard ring: the low and high ends of the
 * ramp Hamina draws, or the plate height where raised layers are flat.
 */
function pastedSpan(terrain, clipRing) {
  const n =
    clipRing.length > 1 &&
    clipRing[0][0] === clipRing[clipRing.length - 1][0] &&
    clipRing[0][1] === clipRing[clipRing.length - 1][1]
      ? clipRing.length - 1
      : clipRing.length;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    minX = Math.min(minX, clipRing[i][0]);
    maxX = Math.max(maxX, clipRing[i][0]);
    minY = Math.min(minY, clipRing[i][1]);
    maxY = Math.max(maxY, clipRing[i][1]);
  }
  let min = Infinity;
  let max = 0;
  let samples = 0;
  const N = 28;
  for (let r = 0; r <= N; r++) {
    for (let c = 0; c <= N; c++) {
      const x = minX + (c / N) * (maxX - minX);
      const y = minY + (r / N) * (maxY - minY);
      let inn = false;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const yi = clipRing[i][1];
        const yj = clipRing[j][1];
        const inter =
          yi > y !== yj > y &&
          x < ((clipRing[j][0] - clipRing[i][0]) * (y - yi)) / (yj - yi || 1e-20) + clipRing[i][0];
        if (inter) inn = !inn;
      }
      if (!inn) continue;
      const z = pastedFloorAt(terrain, x, y);
      if (z == null) continue;
      if (z < min) min = z;
      if (z > max) max = z;
      samples++;
    }
  }
  if (!samples) return { min: 0, max: 0 };
  return { min, max };
}

describe("buildings are cut into the pasted slope", () => {
  const frame = geoFrame({
    west: 27.18,
    south: 60.565,
    east: 27.2,
    north: 60.578,
    name: "Hamina",
  });

  function checkerSamples() {
    const samples = [];
    const n = 10;
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        const lon = frame.west + ((c + 0.5) / n) * (frame.east - frame.west);
        const lat = frame.south + ((r + 0.5) / n) * (frame.north - frame.south);
        const bump = (r + c) % 2 === 0 ? 18 : 0;
        const rise = ((lat - frame.south) / (frame.north - frame.south)) * 30;
        samples.push({ lon, lat, z: 4 + bump + rise });
      }
    }
    return samples;
  }

  function assertCutIntoHill(terrain, built) {
    const types = built.clipboard.attenuatingZoneTypes;
    const zones = built.clipboard.attenuatingZones.filter((z) => String(z.typeId).indexOf("bldg") === 0);
    const areas = built.openintent.floorplans[0].attenuation_areas;
    assert.equal(areas.length, zones.length);
    assert.ok(zones.length >= 1);
    assert.equal(JSON.stringify(built.openintent).includes("slopedFloors"), false);
    assert.equal(JSON.stringify(built.openintent).includes("raisedFloorZones"), false);
    for (let i = 0; i < zones.length; i++) {
      const zone = zones[i];
      const type = types.find((t) => t.id === zone.typeId);
      const bottom = type && type.bottomEdge != null ? type.bottomEdge : 0;
      const oiBottom = "bottom_height" in areas[i].area_material ? areas[i].area_material.bottom_height : 0;
      assert.equal(oiBottom, bottom, areas[i].area_material.name);
      const span = pastedSpan(terrain, zone.area.coordinates[0]);
      if (bottom === 0) {
        assert.ok(
          span.min < 1.3,
          (type && type.id) + " bottom 0 is buried under downhill " + span.min
        );
        continue;
      }
      if (bottom > span.max + 0.3) {
        assert.ok(type.topEdge > type.bottomEdge);
        continue;
      }
      assert.ok(
        bottom <= span.min + 3,
        (type && type.id) + " bottom " + bottom + " floats above downhill " + span.min
      );
      assert.ok(
        bottom + 1.5 >= span.min,
        (type && type.id) + " bottom " + bottom + " is buried under downhill " + span.min
      );
      if (span.max > span.min + 1.5) {
        assert.ok(
          bottom + 0.3 < span.max,
          (type && type.id) + " bottom " + bottom + " is the high edge " + span.max
        );
      } else {
        assert.ok(
          bottom + 1.65 >= span.max,
          (type && type.id) + " bottom " + bottom + " digs under a flat pad " + span.max
        );
        assert.ok(
          bottom <= span.max + 0.15,
          (type && type.id) + " bottom " + bottom + " floats above a flat pad " + span.max
        );
      }
      if (type && type.bottomEdge != null) {
        assert.ok(type.topEdge > type.bottomEdge);
        // A quad keeps each corner's height, so one piece can still include a
        // high corner above bottom + building height. The seat is the downhill side.
        assert.ok(
          type.topEdge + 6.5 >= span.max,
          (type && type.id) + " roof " + type.topEdge + " is under the uphill ground " + span.max
        );
      }
    }
  }

  for (const style of ["sloped", "raised"]) {
    it("cuts every building into a " + style + " floor, including shared cell edges", () => {
      const terrain = terrainFromSamples(checkerSamples(), frame, {
        kind: "surface",
        terrainStyle: style,
        terrainResolution: "default",
      });
      const features = [];
      const steps = 6;
      for (let r = 0; r < steps; r++) {
        for (let c = 0; c < steps; c++) {
          const lon = frame.west + ((c + 0.2) / steps) * (frame.east - frame.west) * 0.85;
          const lat = frame.south + ((r + 0.2) / steps) * (frame.north - frame.south) * 0.85;
          const dLon = (frame.east - frame.west) * 0.08;
          const dLat = (frame.north - frame.south) * 0.08;
          features.push(squareFeature(lon, lat, lon + dLon, lat + dLat, { height: 8.3 }));
        }
      }
      const built = buildClutter({
        frame,
        footprintsGeojson: { features },
        treePoints: [],
        name: "Hamina",
        imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        terrain,
      });
      // A box that climbs more than SPLIT_FLOOR_M becomes more than one object.
      // Each piece meets its own downhill ground. A flat pad is not buried.
      assert.ok(built.stats.buildings >= features.length);
      assert.ok(
        built.stats.buildings <= features.length * SPLIT_MAX_PIECES,
        "buildings " + built.stats.buildings
      );
      assertCutIntoHill(terrain, built);
    });
  }

  it("splits a footprint that climbs a large slope and cuts each piece into the hill", () => {
    const terrain = terrainFromSamples(checkerSamples(), frame, {
      kind: "surface",
      terrainResolution: "default",
    });
    const span = frame.north - frame.south;
    const spanLon = frame.east - frame.west;
    const long = squareFeature(
      frame.west + spanLon * 0.42,
      frame.south + span * 0.08,
      frame.west + spanLon * 0.5,
      frame.south + span * 0.92,
      { height: 9 }
    );
    const smallLon = frame.west + spanLon * 0.7;
    const smallLat = frame.south + span * 0.2;
    const small = squareFeature(
      smallLon,
      smallLat,
      smallLon + spanLon * 0.04,
      smallLat + span * 0.03,
      { height: 6.4 }
    );
    const extent = slopeTopUnderRing(terrain, long.geometry.coordinates[0]);
    assert.ok(extent > SPLIT_FLOOR_M, "long building relief " + extent);
    const parts = splitRingByFloor(terrain, long.geometry.coordinates[0]);
    assert.ok(parts.length >= 2, "pieces " + parts.length);
    const smallParts = splitRingByFloor(terrain, small.geometry.coordinates[0]);
    const smallRise = slopeTopUnderRing(terrain, small.geometry.coordinates[0]) - slopeSeatUnderRing(terrain, small.geometry.coordinates[0]);
    if (smallRise <= SPLIT_FLOOR_M) assert.equal(smallParts.length, 1);
    else assert.ok(smallParts.length >= 1 && smallParts.length <= SPLIT_MAX_PIECES);
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [long, small] },
      treePoints: [],
      name: "Hamina",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain,
    });
    assert.ok(built.stats.buildings >= 3, "buildings " + built.stats.buildings);
    assertCutIntoHill(terrain, built);
    const tops = new Set(
      built.clipboard.attenuatingZones.map((z) => {
        const type = built.clipboard.attenuatingZoneTypes.find((t) => t.id === z.typeId);
        return type && type.bottomEdge;
      })
    );
    assert.ok(tops.size >= 2, "bottoms " + [...tops].join(","));
  });

  function gridFeatures(steps, frac) {
    const features = [];
    for (let r = 0; r < steps; r++) {
      for (let c = 0; c < steps; c++) {
        const lon = frame.west + ((c + 0.12) / steps) * (frame.east - frame.west) * 0.9;
        const lat = frame.south + ((r + 0.12) / steps) * (frame.north - frame.south) * 0.9;
        const dLon = (frame.east - frame.west) * frac;
        const dLat = (frame.north - frame.south) * frac;
        features.push(squareFeature(lon, lat, lon + dLon, lat + dLat, { height: 8.3 }));
      }
    }
    return features;
  }

  function rampSamples(rise, bump) {
    const samples = [];
    const n = 12;
    const chess = bump == null ? 14 : bump;
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        const lon = frame.west + ((c + 0.5) / n) * (frame.east - frame.west);
        const lat = frame.south + ((r + 0.5) / n) * (frame.north - frame.south);
        const odd = (r + c) % 2 === 0 ? chess : 0;
        const grade = ((lat - frame.south) / (frame.north - frame.south)) * rise;
        const cross = ((lon - frame.west) / (frame.east - frame.west)) * rise * 0.35;
        samples.push({ lon, lat, z: 5 + odd + grade + cross });
      }
    }
    return samples;
  }

  for (const kind of ["surface", "bare-earth"]) {
    for (const style of ["sloped", "raised"]) {
      it("cuts every " + kind + " " + style + " building into its own floor, including shared edges", () => {
        const terrain = terrainFromSamples(rampSamples(kind === "bare-earth" ? 8 : 42, kind === "bare-earth" ? 3 : 14), frame, {
          kind,
          terrainStyle: style,
          terrainResolution: "auto",
        });
        assert.ok(terrain.reliefM > 8, "relief " + terrain.reliefM);
        if (kind === "bare-earth") assert.ok(terrain.reliefM < LIFT_RELIEF_M);
        const features = gridFeatures(4, 0.07);
        const built = buildClutter({
          frame,
          footprintsGeojson: { features },
          treePoints: [],
          name: "Hamina",
          imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
          terrain,
        });
        assert.ok(built.stats.buildings >= features.length);
        assert.ok(
          built.stats.buildings <= features.length * SPLIT_MAX_PIECES,
          "buildings " + built.stats.buildings
        );
        assertCutIntoHill(terrain, built);
      });
    }
  }

  for (const style of ["sloped", "raised"]) {
    it("cuts split pieces and a stacked upper level into a " + style + " floor", () => {
      const terrain = terrainFromSamples(rampSamples(48), frame, {
        kind: "surface",
        terrainStyle: style,
        terrainResolution: "auto",
      });
      const span = frame.north - frame.south;
      const spanLon = frame.east - frame.west;
      const long = squareFeature(
        frame.west + spanLon * 0.4,
        frame.south + span * 0.06,
        frame.west + spanLon * 0.52,
        frame.south + span * 0.94,
        { height: 9 }
      );
      const podium = squareFeature(
        frame.west + spanLon * 0.62,
        frame.south + span * 0.35,
        frame.west + spanLon * 0.88,
        frame.south + span * 0.62,
        { height: 8 }
      );
      const tower = squareFeature(
        frame.west + spanLon * 0.7,
        frame.south + span * 0.42,
        frame.west + spanLon * 0.8,
        frame.south + span * 0.54,
        { height: 24 }
      );
      assert.ok(splitRingByFloor(terrain, long.geometry.coordinates[0]).length >= 2);
      const built = buildClutter({
        frame,
        footprintsGeojson: { features: [long, podium, tower] },
        treePoints: [],
        name: "Hamina",
        imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        terrain,
      });
      assert.ok(built.stats.buildings >= 4, "buildings " + built.stats.buildings);
      assert.ok(built.stats.buildings <= 3 * SPLIT_MAX_PIECES, "buildings " + built.stats.buildings);
      assertCutIntoHill(terrain, built);
      const bottoms = built.clipboard.attenuatingZones.map((z) => {
        const type = built.clipboard.attenuatingZoneTypes.find((t) => t.id === z.typeId);
        return type && type.bottomEdge != null ? type.bottomEdge : 0;
      });
      assert.ok(new Set(bottoms).size >= 2, "bottoms " + bottoms.join(","));
    });
  }
});

describe("a sloped building is cut into the hill", () => {
  const frame = geoFrame({ west: -89.7, south: 44.91, east: -89.684, north: 44.926, name: "Granite Peak" });

  it("meets the downhill ramp, keeps the measured roof, and leaves flat ground alone", () => {
    const span = frame.north - frame.south;
    const spanLon = frame.east - frame.west;
    const terrain = terrainFromSamples(
      gridSamples(frame, (r, c, lon, lat) => 400 + ((lat - frame.south) / span) * 40),
      frame,
      { terrainResolution: "default" }
    );
    assert.equal(terrain.terrainStyle, "sloped");
    assert.ok(terrain.clipboard.slopedFloors.length > 0);
    const long = squareFeature(
      frame.west + spanLon * 0.3,
      frame.south + span * 0.12,
      frame.west + spanLon * 0.46,
      frame.south + span * 0.88,
      { height: 10 }
    );
    const ring = long.geometry.coordinates[0];
    const wholeSeat = slopeSeatUnderRing(terrain, ring);
    const wholeTop = slopeTopUnderRing(terrain, ring);
    assert.ok(wholeTop > wholeSeat + SPLIT_FLOOR_M, "rise " + (wholeTop - wholeSeat));
    const parts = splitRingByFloor(terrain, ring);
    assert.ok(parts.length >= 2 && parts.length <= SPLIT_MAX_PIECES, "pieces " + parts.length);
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [long] },
      treePoints: [],
      name: "Granite Peak",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain,
    });
    const areas = built.openintent.floorplans[0].attenuation_areas;
    const hill = areas;
    assert.ok(hill.length >= 2, "hill pieces " + hill.length);
    let lowest = Infinity;
    for (const area of hill) {
      const bottom = area.area_material.bottom_height;
      const top = area.area_material.top_height;
      if (bottom == null) continue;
      const stockTwo = 7.620092660326749;
      assert.equal(top, Math.round((bottom + stockTwo) * 10) / 10);
      assert.ok(bottom + 0.2 >= wholeSeat, "piece under the downhill ground " + bottom);
      assert.ok(bottom <= wholeTop - 0.4, "piece seated on the high edge " + bottom);
      if (bottom < lowest) lowest = bottom;
    }
    assert.ok(Math.abs(lowest - wholeSeat) <= 0.2, "lowest " + lowest + " seat " + wholeSeat);
    assert.equal(JSON.stringify(built.openintent).includes("slopedFloors"), false);
    assert.equal(JSON.stringify(built.openintent).includes("raisedFloorZones"), false);
  });

  it("does not bury a building on flat ground", () => {
    const span = frame.north - frame.south;
    const spanLon = frame.east - frame.west;
    const terrain = terrainFromSamples(gridSamples(frame, () => 400), frame, { terrainResolution: "default" });
    const lon = frame.west + spanLon * 0.4;
    const lat = frame.south + span * 0.4;
    const feature = squareFeature(lon, lat, lon + spanLon * 0.12, lat + span * 0.1, { height: 4.2 });
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [feature] },
      treePoints: [],
      name: "Granite Peak",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain,
    });
    assert.equal(built.stats.buildings, 1);
    const mat = built.openintent.floorplans[0].attenuation_areas[0].area_material;
    assert.equal("bottom_height" in mat, false);
    assert.equal(mat.top_height, 4.5);
    assert.equal(mat.name, "Building - One Floor");
  });

  it("sits on a level pad instead of digging under it", () => {
    const span = frame.north - frame.south;
    const spanLon = frame.east - frame.west;
    const terrain = terrainFromSamples(
      gridSamples(frame, (r, c, lon, lat) => ((lat - frame.south) / span < 0.45 ? 300 : 312)),
      frame,
      { terrainStyle: "raised", terrainResolution: "default" }
    );
    const lon = frame.west + spanLon * 0.55;
    const lat = frame.south + span * 0.7;
    const feature = squareFeature(lon, lat, lon + spanLon * 0.06, lat + span * 0.05, { height: 6.4 });
    const seat = slopeSeatUnderRing(terrain, feature.geometry.coordinates[0]);
    const uphill = slopeTopUnderRing(terrain, feature.geometry.coordinates[0]);
    assert.ok(seat >= 1, "pad " + seat);
    assert.ok(Math.abs(uphill - seat) <= 0.3, "pad rise " + (uphill - seat));
    const built = buildClutter({
      frame,
      footprintsGeojson: { features: [feature] },
      treePoints: [],
      name: "Granite Peak",
      imgBuf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      terrain,
    });
    assert.equal(built.stats.buildings, 1);
    const mat = built.openintent.floorplans[0].attenuation_areas[0].area_material;
    assert.equal(mat.bottom_height, seat);
    assert.equal(mat.top_height, Math.round((seat + 7.620092660326749) * 10) / 10);
    assert.ok(mat.bottom_height + 0.2 >= uphill, "dug under the pad");
  });
});

describe("terrain tips meet the neighbor edge", () => {
  function samples(frame, n, zAt) {
    const out = [];
    for (let r = 0; r <= n; r++) {
      for (let c = 0; c <= n; c++) {
        out.push({
          lon: frame.west + (c / n) * (frame.east - frame.west),
          lat: frame.south + (r / n) * (frame.north - frame.south),
          z: zAt(c / n, r / n),
        });
      }
    }
    return out;
  }

  it("keeps a rolling hill's ramp corners on the neighbor edge", () => {
    const frame = geoFrame({ west: -118.36, south: 34.13, east: -118.345, north: 34.145, name: "Hollywood hill" });
    const terrain = terrainFromSamples(
      samples(frame, 24, (u, v) => {
        const dx = (u - 0.4) * 6;
        const dy = (v - 0.5) * 5;
        return 200 + 35 * Math.exp(-(dx * dx + dy * dy)) + 12 * Math.sin(u * 8) * Math.cos(v * 6);
      }),
      frame,
      { terrainStyle: "sloped" }
    );
    assert.equal(slopeCornerGap(terrain.clipboard.slopedFloors), 0);
    const rings = terrain.clipboard.slopedFloors.map((z) => z.area.coordinates[0]);
    for (const ring of rings) assert.equal(planarSlopedRamp(ring), true);
    const cell = 8;
    const buckets = new Map();
    for (let i = 0; i < rings.length; i++) {
      for (let e = 0; e < rings[i].length; e++) {
        const a = rings[i][e];
        const b = rings[i][(e + 1) % rings[i].length];
        const minX = Math.min(a[0], b[0]);
        const maxX = Math.max(a[0], b[0]);
        const minY = Math.min(a[1], b[1]);
        const maxY = Math.max(a[1], b[1]);
        for (let x = Math.floor((minX - 0.05) / cell); x <= Math.floor((maxX + 0.05) / cell); x++) {
          for (let y = Math.floor((minY - 0.05) / cell); y <= Math.floor((maxY + 0.05) / cell); y++) {
            const key = x + "," + y;
            if (!buckets.has(key)) buckets.set(key, []);
            buckets.get(key).push({ a, b, i });
          }
        }
      }
    }
    let worst = 0;
    for (let i = 0; i < rings.length; i++) {
      for (let k = 0; k < rings[i].length; k++) {
        const p = rings[i][k];
        const cand = buckets.get(Math.floor(p[0] / cell) + "," + Math.floor(p[1] / cell)) || [];
        for (let e = 0; e < cand.length; e++) {
          const edge = cand[e];
          if (edge.i === i) continue;
          const dx = edge.b[0] - edge.a[0];
          const dy = edge.b[1] - edge.a[1];
          const len2 = dx * dx + dy * dy;
          if (len2 < 1e-4) continue;
          const t = ((p[0] - edge.a[0]) * dx + (p[1] - edge.a[1]) * dy) / len2;
          if (t <= 0.02 || t >= 0.98) continue;
          const d = Math.hypot(p[0] - (edge.a[0] + dx * t), p[1] - (edge.a[1] + dy * t));
          if (d > 0.02) continue;
          worst = Math.max(worst, Math.abs(p[2] - (edge.a[2] + (edge.b[2] - edge.a[2]) * t)));
        }
      }
    }
    assert.ok(worst <= 0.15, "edge height disagrees by " + worst);
  });
});

describe("terrain paste stays the size Hamina accepted", () => {
  function hillSamples(frame, n) {
    const out = [];
    for (let r = 0; r <= n; r++) {
      for (let c = 0; c <= n; c++) {
        const u = c / n;
        const v = r / n;
        const dx = (u - 0.35) * 4;
        const dy = (v - 0.6) * 3;
        out.push({
          lon: frame.west + u * (frame.east - frame.west),
          lat: frame.south + v * (frame.north - frame.south),
          z: 180 + 40 * Math.exp(-(dx * dx + dy * dy)) + 6 * Math.sin(u * 9) * Math.cos(v * 7),
        });
      }
    }
    return out;
  }

  function onCentimeter(n) {
    return Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
  }

  it("keeps a hill inside 1500 floors and 400 KB, with centimeter coordinates", () => {
    const frame = geoFrame({ west: -118.36, south: 34.13, east: -118.345, north: 34.145, name: "Cap hill" });
    const terrain = terrainFromSamples(hillSamples(frame, 18), frame, { terrainStyle: "sloped" });
    const sloped = terrain.clipboard.slopedFloors;
    const raised = terrain.clipboard.raisedFloorZones;
    const floors = sloped.length + raised.length;
    assert.ok(floors > 0);
    assert.ok(floors <= TERRAIN_PASTE_MAX_FLOORS, "floors " + floors);
    const bytes = JSON.stringify(terrain.clipboard).length;
    assert.ok(bytes <= TERRAIN_PASTE_MAX_BYTES, "bytes " + bytes);
    assert.equal(slopeCornerGap(sloped), 0);
    for (const zone of sloped) {
      assert.deepEqual(Object.keys(zone), SLOPED_KEYS);
      const ring = zone.area.coordinates[0];
      assert.equal(planarSlopedRamp(ring), true);
      for (const p of ring) {
        for (let k = 0; k < p.length; k++) assert.equal(onCentimeter(p[k]), true, String(p[k]));
      }
    }
    for (const zone of raised) {
      assert.deepEqual(Object.keys(zone), RAISED_KEYS);
      const ring = zone.area.coordinates[0];
      for (const p of ring) {
        for (let k = 0; k < p.length; k++) assert.equal(onCentimeter(p[k]), true, String(p[k]));
      }
    }
  });

  it("seats a one-point light pole on the pasted ramp", () => {
    const frame = geoFrame({ west: -71.55, south: 44.46, east: -71.54, north: 44.47, name: "Pole hill" });
    const a = [-71.5465, 44.4645];
    const ca = llToClipboard(a[0], a[1], frame);
    const pad = 40;
    const terrain = {
      frame,
      clipboard: {
        slopedFloors: [
          {
            area: {
              type: "Polygon",
              coordinates: [[
                [ca[0] - pad, ca[1] - pad, 30],
                [ca[0] + pad, ca[1] - pad, 30],
                [ca[0] + pad, ca[1] + pad, 38],
                [ca[0] - pad, ca[1] + pad, 38],
                [ca[0] - pad, ca[1] - pad, 30],
              ]],
            },
          },
        ],
        raisedFloorZones: [],
      },
    };
    const seat = slopeSeatUnderRing(terrain, [a]);
    // The ramp is 34 m under the pole; the seat is within 0.1 m of it.
    assert.ok(seat >= 33.8 && seat <= 34.05, "seat " + seat);
  });

  it("seats a two-point fence line on the pasted ramp", () => {
    const frame = geoFrame({ west: -71.55, south: 44.46, east: -71.54, north: 44.47, name: "Fence hill" });
    const a = [-71.547, 44.464];
    const b = [-71.546, 44.465];
    const ca = llToClipboard(a[0], a[1], frame);
    const cb = llToClipboard(b[0], b[1], frame);
    const pad = 40;
    const minX = Math.min(ca[0], cb[0]) - pad;
    const maxX = Math.max(ca[0], cb[0]) + pad;
    const minY = Math.min(ca[1], cb[1]) - pad;
    const maxY = Math.max(ca[1], cb[1]) + pad;
    const terrain = {
      frame,
      clipboard: {
        slopedFloors: [
          {
            area: {
              type: "Polygon",
              coordinates: [[
                [minX, minY, 34],
                [maxX, minY, 34],
                [maxX, maxY, 36],
                [minX, maxY, 36],
                [minX, minY, 34],
              ]],
            },
          },
        ],
        raisedFloorZones: [],
      },
    };
    const seat = slopeSeatUnderRing(terrain, [a, b]);
    assert.ok(seat >= 33.5 && seat <= 36, "seat " + seat);
  });

  it("honors a dev floor probe and ignores values outside 100 to 6000", () => {
    assert.equal(parseTerrainFloorOverride(1500), 1500);
    assert.equal(parseTerrainFloorOverride("800"), 800);
    assert.equal(parseTerrainFloorOverride(100), 100);
    assert.equal(parseTerrainFloorOverride(3000), 3000);
    assert.equal(parseTerrainFloorOverride(4000), 4000);
    assert.equal(parseTerrainFloorOverride(6000), 6000);
    assert.equal(parseTerrainFloorOverride(99), 0);
    assert.equal(parseTerrainFloorOverride(6001), 0);
    assert.equal(parseTerrainFloorOverride("40"), 0);
    assert.equal(parseTerrainFloorOverride(null), 0);
    const frame = geoFrame({ west: -118.36, south: 34.13, east: -118.345, north: 34.145, name: "Probe hill" });
    const terrain = terrainFromSamples(hillSamples(frame, 16), frame, {
      terrainStyle: "sloped",
      terrainFloors: 150,
    });
    const n = terrain.sloped + terrain.raised;
    assert.ok(n > 0);
    assert.ok(n <= 150, "floors " + n);
    assert.ok(JSON.stringify(terrain.clipboard).length <= 150 * 480);
  });

  it("on /dev raises the paste byte cap but keeps the 1500-floor default", () => {
    const mode = require("../netlify/lib/export-mode");
    mode.setDevImportCaps(true);
    try {
      assert.equal(DEV_PASTE_MAX_FLOORS, 6000);
      assert.equal(DEV_PASTE_MAX_BYTES, 4900000);
      assert.ok(DEV_PASTE_MAX_BYTES < 4.94 * 1024 * 1024);
      const frame = geoFrame({ west: -118.36, south: 34.13, east: -118.345, north: 34.145, name: "Dev cap hill" });
      const terrain = terrainFromSamples(hillSamples(frame, 18), frame, { terrainStyle: "sloped" });
      const floors = terrain.sloped + terrain.raised;
      assert.ok(floors > 0);
      assert.ok(floors <= TERRAIN_PASTE_MAX_FLOORS, "default floors " + floors);
      assert.ok(JSON.stringify(terrain.clipboard).length <= DEV_PASTE_MAX_BYTES);
      const probed = terrainFromSamples(hillSamples(frame, 18), frame, {
        terrainStyle: "sloped",
        terrainFloors: 6000,
      });
      const probedFloors = probed.sloped + probed.raised;
      assert.ok(probedFloors > 0);
      assert.ok(probedFloors <= DEV_PASTE_MAX_FLOORS, "probe floors " + probedFloors);
      assert.ok(JSON.stringify(probed.clipboard).length <= DEV_PASTE_MAX_BYTES);
    } finally {
      mode.setDevImportCaps(false);
    }
    assert.equal(pastePlanQuadBudget(), TERRAIN_PASTE_MAX_FLOORS);
  });
});

describe("GLO-30 tile read retry", () => {
  const { fetchCopernicusDemSamples } = require("../netlify/lib/copernicus-dem");
  const frame = { west: 121.49, south: -30.79, east: 121.5, north: -30.78 };
  function fakeTiff() {
    const w = 64;
    const data = new Float32Array(w * w).fill(350);
    const image = {
      getWidth: () => 3600,
      getHeight: () => 3600,
      getOrigin: () => [121, -30, 0],
      getResolution: () => [1 / 3600, -1 / 3600, 0],
      getBoundingBox: () => [121, -31, 122, -30],
      getGDALNoData: () => null,
      readRasters: async ({ window }) => {
        const ww = window[2] - window[0];
        const hh = window[3] - window[1];
        const out = new Float32Array(ww * hh).fill(350);
        out.width = ww;
        out.height = hh;
        return out;
      },
    };
    return { getImageCount: async () => 1, getImage: async () => image, data };
  }
  it("reads a tile again once after a dropped read", async () => {
    let calls = 0;
    const geotiff = {
      fromUrl: async () => {
        calls++;
        if (calls === 1) throw new Error("socket hang up");
        return fakeTiff();
      },
    };
    const out = await fetchCopernicusDemSamples(frame, { sampleCount: 16, geotiff, signal: AbortSignal.timeout(5000) });
    assert.equal(calls, 2);
    assert.ok(out.length >= 4);
  });
  it("gives up after the second failure with the read's own reason", async () => {
    let calls = 0;
    const geotiff = {
      fromUrl: async () => {
        calls++;
        throw new Error("socket hang up");
      },
    };
    await assert.rejects(
      fetchCopernicusDemSamples(frame, { sampleCount: 16, geotiff, signal: AbortSignal.timeout(5000) }),
      /GLO-30 socket hang up/
    );
    assert.equal(calls, 2);
  });
});
