"use strict";
const test = require("node:test");
const assert = require("node:assert");
const nd = require("../netlify/lib/national-dtm");
const exportMode = require("../netlify/lib/export-mode");

test("bareEarthDtm is dev only and can be turned off", () => {
  assert.strictEqual(exportMode.bareEarthDtmWanted(false, {}), false);
  assert.strictEqual(exportMode.bareEarthDtmWanted(true, {}), true);
  assert.strictEqual(exportMode.bareEarthDtmWanted(true, { bareEarthDtm: false }), false);
  assert.strictEqual(exportMode.bareEarthDtmWanted(true, { bareEarthDtm: "0" }), false);
});

test("sources by frame center", () => {
  const ids = (f) => nd.nationalDtmSources(f).map((s) => s.id);
  assert.deepStrictEqual(ids({ west: 3.22, south: 51.205, east: 3.23, north: 51.212 }), ["flanders", "ahn"]);
  assert.deepStrictEqual(ids({ west: 4.876, south: 52.368, east: 4.886, north: 52.379 }), ["ahn"]);
  assert.deepStrictEqual(ids({ west: -1.26, south: 51.75, east: -1.25, north: 51.756 }), ["ea-england-cog", "ea-england"]);
  assert.deepStrictEqual(ids({ west: 14.41, south: 50.08, east: 14.42, north: 50.09 }), []);
  assert.deepStrictEqual(ids({ west: -87.92, south: 42.89, east: -87.91, north: 42.9 }), []);
});

test("lattice cells average valid ground and skip a cell with none", () => {
  // 4x4 raster over a 0..1 box; NaN marks a building hole.
  const N = NaN;
  const d = Float32Array.from([1, 1, 5, 5, 1, N, 5, N, N, N, 9, 9, N, N, 9, 9]);
  const raster = { west: 0, north: 1, rx: 0.25, ry: -0.25, w: 4, h: 4, d };
  const out = nd.latticeFromRaster(raster, { west: 0, south: 0, east: 1, north: 1 }, 2);
  // bottom-left cell (rows 2-3, cols 0-1) is all hole
  assert.strictEqual(out.length, 3);
  const at = (lon, lat) => out.find((p) => Math.abs(p.lon - lon) < 1e-9 && Math.abs(p.lat - lat) < 1e-9);
  assert.strictEqual(at(0.25, 0.75).z, 1);
  assert.strictEqual(at(0.75, 0.75).z, 5);
  assert.strictEqual(at(0.75, 0.25).z, 9);
  assert.strictEqual(at(0.25, 0.25), undefined);
});

test("England boxes leave Ireland, Northern Ireland and Wales west of 3.7 W out", () => {
  const ids = (f) => nd.nationalDtmSources(f).map((s) => s.id);
  assert.deepStrictEqual(ids({ west: -6.27, south: 53.34, east: -6.25, north: 53.35 }), []); // Dublin
  assert.deepStrictEqual(ids({ west: -5.94, south: 54.59, east: -5.92, north: 54.6 }), []); // Belfast
  assert.deepStrictEqual(ids({ west: -4.09, south: 52.41, east: -4.07, north: 52.42 }), []); // Aberystwyth
  assert.deepStrictEqual(ids({ west: -5.55, south: 50.11, east: -5.53, north: 50.12 }), ["ea-england-cog", "ea-england"]); // Penzance
  assert.deepStrictEqual(ids({ west: -3.1, south: 54.44, east: -3.08, north: 54.45 }), ["ea-england-cog", "ea-england"]); // Langdale
});

test("Finland: TM35FIN matches EPSG:3067 and names the NLS sheet", () => {
  const [e, n] = nd.tm35(27.19, 60.57);
  assert.ok(Math.abs(e - 510414.917) < 0.01 && Math.abs(n - 6714908.582) < 0.01, e + " " + n);
  const [e2, n2] = nd.tm35(24.94, 60.17);
  assert.ok(Math.abs(e2 - 385700.421) < 0.01 && Math.abs(n2 - 6672126.743) < 0.01, e2 + " " + n2);
  assert.strictEqual(nd.tm35SheetName(510414.9, 6714908.6), "L5211C");
  assert.strictEqual(nd.tm35SheetName(107000, 6663000), "K2444F");
  assert.strictEqual(nd.tm35SheetName(383000, 6675000), "L4133B");
  assert.strictEqual(nd.fiSheetUrl("L5211C"), "https://www.nic.funet.fi/index/geodata/mml/dem2m/2008_latest/L5/L52/L5211C.tif");
  const ids = (f) => nd.nationalDtmSources(f).map((s) => s.id);
  assert.deepStrictEqual(ids({ west: 27.18, south: 60.565, east: 27.2, north: 60.575 }), ["nls-fi"]);
  assert.deepStrictEqual(ids({ west: 24.74, south: 59.43, east: 24.76, north: 59.44 }), []); // Tallinn
  // a frame on a sheet corner touches four sheets
  const box = { minE: 509990, maxE: 512010, minN: 6719990, maxN: 6720010 };
  assert.deepStrictEqual(nd.tm35Sheets(box).map((s) => s.name).sort(), ["L5211C", "L5211D", "L5211E", "L5211F"]);
});

test("Finland read: sheet windows become a lattice and a fine grid; a missing sheet is skipped", async () => {
  // East edge 27.22 E crosses into sheet L5211E, which this fake lacks.
  const frame = { west: 27.18, south: 60.565, east: 27.22, north: 60.575 };
  const opened = [];
  // A fake sheet: z = 10 + (E - west) / 100, nodata in one corner block.
  const openTiff = async (url) => {
    opened.push(url);
    const name = url.split("/").pop().replace(".tif", "");
    if (name !== "L5211C") throw new Error("http 404");
    const west = 506000;
    const top = 6720000;
    return {
      async getImage() {
        return {
          getWidth: () => 3000,
          getHeight: () => 3000,
          async readRasters({ window }) {
            const [x0, y0, x1, y1] = window;
            const w = x1 - x0;
            const h = y1 - y0;
            const d = new Float32Array(w * h);
            for (let y = 0; y < h; y++) {
              for (let x = 0; x < w; x++) {
                const E = west + (x0 + x) * 2;
                const N = top - (y0 + y) * 2;
                d[y * w + x] = N > 6715300 && E < 510300 ? -9999 : 10 + (E - west) / 100;
              }
            }
            return [d];
          },
        };
      },
    };
  };
  const got = await nd.fetchNationalDtmSamples(frame, { sampleCount: 576, fineGridSide: 64, openTiff });
  assert.ok(got, "read");
  assert.strictEqual(got.source.id, "nls-fi");
  assert.ok(got.samples.length >= 0.85 * 576);
  for (const s of got.samples) {
    const [E] = nd.tm35(s.lon, s.lat);
    // A cell cut by a hole or the missing sheet averages its valid part only (up to half a cell, 0.46 m here).
    assert.ok(Math.abs(s.z - (10 + (E - 506000) / 100)) < 0.5, "lattice z " + s.z);
  }
  assert.ok(got.fine && got.fine.cols <= 64 && got.fine.rows <= 64);
  assert.ok(got.fine.z.every(Number.isFinite));
  assert.deepStrictEqual(opened.map((u) => u.split("/").pop()).sort(), ["L5211C.tif", "L5211E.tif"]);
  assert.ok(opened.every((u) => u.startsWith("https://www.nic.funet.fi/index/geodata/mml/dem2m/2008_latest/L5/L52/")));
});

test("Finland read: a frame larger than the window cap keeps GLO-30", async () => {
  const frame = { west: 24.8, south: 60.15, east: 24.9, north: 60.2 };
  let calls = 0;
  const got = await nd.fetchNationalDtmSamples(frame, {
    sampleCount: 576,
    openTiff: async () => {
      calls++;
      throw new Error("should not read");
    },
  });
  assert.strictEqual(got, null);
  assert.strictEqual(calls, 0);
});

test("fine grid fills building holes and refuses a mostly empty read", () => {
  const frame = { west: 0, south: 0, east: 0.01, north: 0.01 };
  const holes = { pxM: 1, zAt: (lon, lat) => (lon > 0.004 && lon < 0.005 && lat > 0.004 && lat < 0.005 ? NaN : 5) };
  const fine = nd.fineGridFromSampler(holes, frame, 40);
  assert.ok(fine && fine.z.every((v) => v === 5));
  const empty = { pxM: 1, zAt: (lon) => (lon < 0.002 ? 5 : NaN) };
  assert.strictEqual(nd.fineGridFromSampler(empty, frame, 40), null);
});

test("zip credits name the national bare-earth source", () => {
  const { attributionTxt } = require("../netlify/lib/pipeline");
  const fi = nd.SOURCES.find((s) => s.id === "nls-fi");
  const txt = attributionTxt({ demKind: "bare-earth", demSource: fi.credit, openclutterVersion: "9.9.9" });
  assert.match(txt, /Terrain on this export: National Land Survey of Finland elevation model 2 m \(bare earth\)\. Contains data from the National Land Survey of Finland Elevation model 2 m, CC BY 4\.0\. License: CC BY 4\.0\./);
  assert.doesNotMatch(txt, /Terrain on this export: USGS 3DEP/);
  const us = attributionTxt({ demKind: "bare-earth", demSource: "USGS 3DEP", openclutterVersion: "9.9.9" });
  assert.match(us, /Terrain on this export: USGS 3DEP\./);
  for (const s of nd.SOURCES) assert.ok(s.license && /^https:\/\//.test(s.infoUrl), s.id);
});

test("England: National Grid maths and EA 5 km tile names", () => {
  const [e, n] = nd.bng(-1.2559, 51.752);
  assert.ok(Math.abs(e - 451462.574) < 0.5 && Math.abs(n - 206184.744) < 0.5, e + " " + n);
  const [e2, n2] = nd.bng(-3.0, 54.45);
  assert.ok(Math.abs(e2 - 335256.4) < 0.5 && Math.abs(n2 - 506527.7) < 0.5, e2 + " " + n2);
  assert.strictEqual(nd.bngTileName(451462, 206184), "SP50nw");
  assert.strictEqual(nd.bngTileName(530000, 180000), "TQ38sw");
  assert.strictEqual(nd.bngTileName(300000, 100000), "ST00sw");
  assert.strictEqual(nd.bngTileName(100000, 10000), "SW01sw");
  assert.strictEqual(nd.bngTileName(659999, 319999), "TG51ne");
  assert.strictEqual(nd.gbTileUrl("SP50nw"), "https://data.source.coop/rebalance-earth/ea-dem/DTM/DEFLATE/SP50nw_DTM_1m.tif");
  // a frame over a tile corner touches four tiles
  assert.strictEqual(nd.bngTiles({ minE: 454990, maxE: 455010, minN: 204990, maxN: 205010 }).length, 4);
});

test("England COG read: windows become a lattice, a missing tile is skipped, nodata is a hole", async () => {
  const frame = { west: -1.262, south: 51.751, east: -1.25, north: 51.757 };
  const opened = [];
  const openTiff = async (url) => {
    opened.push(url);
    const name = url.split("/").pop().slice(0, 6);
    if (name !== "SP50nw") throw new Error("http 404");
    const west = 450000;
    const top = 210000;
    return {
      async getImage() {
        return {
          getWidth: () => 5000,
          getHeight: () => 5000,
          async readRasters({ window }) {
            const [x0, y0, x1, y1] = window;
            const w = x1 - x0;
            const h = y1 - y0;
            const d = new Float32Array(w * h);
            for (let y = 0; y < h; y++) {
              for (let x = 0; x < w; x++) {
                const E = west + x0 + x;
                d[y * w + x] = E % 100 < 3 ? -3.4028234663852886e38 : 60 + (E - west) / 100;
              }
            }
            return [d];
          },
        };
      },
    };
  };
  const got = await nd.fetchNationalDtmSamples(frame, { sampleCount: 576, fineGridSide: 64, openTiff });
  assert.ok(got, "read");
  assert.strictEqual(got.source.id, "ea-england-cog");
  assert.ok(got.samples.length >= 0.85 * 576);
  for (const s of got.samples) {
    const [E] = nd.bng(s.lon, s.lat);
    assert.ok(Math.abs(s.z - (60 + (E - 450000) / 100)) < 0.3, "lattice z " + s.z);
  }
  assert.ok(got.fine && got.fine.z.every((v) => v > 59 && v < 80));
  assert.ok(opened.every((u) => /^https:\/\/data\.source\.coop\/rebalance-earth\/ea-dem\/DTM\/DEFLATE\/SP50(nw|ne)_DTM_1m\.tif$/.test(u)));
});

test("England COG read: all tiles missing or a frame past the cap returns null", async () => {
  const frame = { west: -1.262, south: 51.751, east: -1.25, north: 51.757 };
  const miss = await nd.fetchNationalDtmSamples(frame, {
    sampleCount: 576,
    fetchFn: async () => ({ ok: false, status: 429 }),
    openTiff: async () => {
      throw new Error("http 404");
    },
  });
  assert.strictEqual(miss, null);
  let calls = 0;
  const big = await nd.fetchNationalDtmSamples(
    { west: -1.3, south: 51.7, east: -1.2, north: 51.8 },
    { sampleCount: 576, fetchFn: async () => ({ ok: false, status: 429 }), openTiff: async () => { calls++; throw new Error("no"); } }
  );
  assert.strictEqual(big, null);
  assert.strictEqual(calls, 0);
});
