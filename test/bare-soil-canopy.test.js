"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const pc = require("../netlify/lib/photo-canopy");
const exportMode = require("../netlify/lib/export-mode");

const N = 40;
const PX = 6;
const frame = { west: 0, south: 0, east: 0.0004, north: 0.0004, imgW: N * PX, imgH: N * PX };

function photoOf(kind) {
  const w = N * PX;
  const data = new Uint8ClampedArray(w * w * 4);
  for (let y = 0; y < w; y++) {
    for (let x = 0; x < w; x++) {
      const k = kind(Math.floor(x / PX), Math.floor(y / PX));
      const odd = (x + y) % 2 === 1;
      let c;
      if (k === "soil") c = [160, 130, 90];
      else if (k === "shadowsoil") c = [70, 55, 38];
      else if (k === "litter") c = odd ? [70, 60, 48] : [128, 108, 84];
      else if (k === "lawn") c = [90, 125, 70];
      else if (k === "pave") c = [140, 140, 140];
      else c = odd ? [30, 55, 22] : [70, 96, 52];
      const i = (y * w + x) * 4;
      data[i] = c[0];
      data[i + 1] = c[1];
      data[i + 2] = c[2];
      data[i + 3] = 255;
    }
  }
  return { width: w, height: w, data };
}

function grid() {
  const values = new Uint8Array(N * N).fill(9);
  return { west: 0, south: 0, east: 0.0004, north: 0.0004, width: N, height: N, values, nonzero: N * N };
}

describe("bare soil canopy check", () => {
  it("is /dev only and can be turned off", () => {
    assert.equal(exportMode.bareSoilCanopyWanted(false, {}), false);
    assert.equal(exportMode.bareSoilCanopyWanted(true, {}), true);
    assert.equal(exportMode.bareSoilCanopyWanted(true, { bareSoilCanopy: false }), false);
  });

  it("reads clay as soil and leaves green, pavement and shadow alone", () => {
    assert.equal(pc.soilPixel(160, 130, 90, 3), true);
    assert.equal(pc.soilPixel(90, 125, 70, 3), false);
    assert.equal(pc.soilPixel(140, 140, 140, 3), false);
    assert.equal(pc.soilPixel(70, 55, 38, 3), false);
    assert.equal(pc.soilPixel(160, 130, 90, 14), false);
  });

  it("clears a large soil patch and keeps the canopy around it", () => {
    const g = grid();
    const photo = photoOf((cx, cy) => (cx >= 8 && cx < 30 && cy >= 8 && cy < 30 ? "soil" : "leafy"));
    const res = pc.clearBareSoilPatches(g, photo, frame);
    assert.equal(res.patches, 1);
    assert.ok(res.cleared >= 22 * 22 - 100 && res.cleared <= 22 * 22, "cleared " + res.cleared);
    assert.equal(g.values[15 * N + 15], 0);
    assert.equal(g.values[5 * N + 5], 9);
    assert.equal(g.nonzero, N * N - res.cleared);
  });

  it("keeps a small soil patch, a lawn, a leaf-off litter floor and a shadowed clay", () => {
    const g = grid();
    const photo = photoOf((cx, cy) => {
      if (cx < 3 && cy < 3) return "soil";
      if (cx >= 10 && cx < 36 && cy < 8) return "lawn";
      if (cx >= 10 && cx < 36 && cy >= 10 && cy < 20) return "litter";
      if (cx >= 10 && cx < 36 && cy >= 24 && cy < 36) return "shadowsoil";
      return "leafy";
    });
    const res = pc.clearBareSoilPatches(g, photo, frame);
    assert.equal(res.cleared, 0);
    assert.equal(g.nonzero, N * N);
  });
});
