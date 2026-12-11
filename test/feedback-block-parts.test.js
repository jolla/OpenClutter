"use strict";

// Feedback #24: parking lot island trees were missing. A 42 m cut block of
// a large canopy (the lidar ring around a lot plus the island rows) fell
// apart into separate pieces, and only the largest piece got an outline.

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const exportMode = require("../netlify/lib/export-mode");
const { crownsFromChm, pixelParts } = require("../netlify/lib/canopy-height");

const LAT = 34.085;
const W = 160;
const H = 100;
const CELL = 2;
const MX = 111320 * Math.cos((LAT * Math.PI) / 180);

/** A thick canopy ring around a lot, with island rows a few cells inside it. */
function lotGrid() {
  const values = new Uint8Array(W * H);
  const islands = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const ring = x < 6 || y < 6 || x >= W - 6 || y >= H - 6;
      // Island rows, joined to the ring only at the two ends.
      const row = (y >= 12 && y <= 14) || (y >= 40 && y <= 42);
      if (ring) values[y * W + x] = 14;
      else if (row) {
        values[y * W + x] = 11;
        if (x > 30 && x < 130) islands.push([x, y]);
      }
    }
  }
  const west = -84.27;
  const north = LAT;
  return {
    grid: { west, east: west + (W * CELL) / MX, north, south: north - (H * CELL) / 110540, width: W, height: H, values, nonzero: 0 },
    islands,
  };
}

function inRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function islandCover(grid, islands, crowns) {
  let hit = 0;
  for (const [x, y] of islands) {
    const lon = grid.west + ((x + 0.5) / grid.width) * (grid.east - grid.west);
    const lat = grid.north - ((y + 0.5) / grid.height) * (grid.north - grid.south);
    if (crowns.some((c) => inRing([lon, lat], c.ringLonLat))) hit++;
  }
  return hit / islands.length;
}

describe("blockParts (feedback #24, cut blocks traced piece by piece)", () => {
  afterEach(() => exportMode.setBlockParts(false));

  it("is on for /dev hosts only and can be turned off there", () => {
    assert.equal(exportMode.blockPartsWanted(false, {}), false);
    assert.equal(exportMode.blockPartsWanted(true, {}), true);
    assert.equal(exportMode.blockPartsWanted(true, { blockParts: false }), false);
    process.env.OC_BLOCK_PARTS = "0";
    try {
      assert.equal(exportMode.blockPartsWanted(true, {}), false);
    } finally {
      delete process.env.OC_BLOCK_PARTS;
    }
  });

  it("splits a pixel group into its 4-connected pieces", () => {
    const a = [[0, 0], [1, 0], [1, 1]];
    const b = [[5, 5], [5, 6]];
    const diag = [[3, 3]];
    const parts = pixelParts(a.concat(b, diag), 20);
    assert.equal(parts.length, 3);
    assert.deepEqual(parts.map((p) => p.length).sort(), [1, 2, 3]);
  });

  it("keeps the island rows a cut block separated from the lot ring", () => {
    const { grid, islands } = lotGrid();
    exportMode.setBlockParts(false);
    const off = crownsFromChm(grid, { noCap: true });
    exportMode.setBlockParts(true);
    const on = crownsFromChm(grid, { noCap: true });
    const coverOff = islandCover(grid, islands, off);
    const coverOn = islandCover(grid, islands, on);
    assert.ok(coverOn >= 0.95, "island cells covered " + coverOn.toFixed(2));
    assert.ok(coverOn > coverOff, "off " + coverOff.toFixed(2) + " on " + coverOn.toFixed(2));
    // Nothing is added where the grid has no canopy: the open lot stays open.
    const lot = [];
    for (let y = 20; y < 36; y++) for (let x = 20; x < 140; x++) lot.push([x, y]);
    assert.equal(islandCover(grid, lot, on), 0);
  });

  it("keeps them when the lidar trees are segmented too", () => {
    const { grid, islands } = lotGrid();
    exportMode.setBlockParts(true);
    const on = crownsFromChm(grid, { noCap: true, segment: true });
    assert.ok(islandCover(grid, islands, on) >= 0.95);
  });
});
