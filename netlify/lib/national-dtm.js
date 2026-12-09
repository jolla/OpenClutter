"use strict";

/**
 * Free national lidar bare-earth DTMs for the dev bareEarthDtm switch.
 * Outside 3DEP the default terrain is Copernicus GLO-30, a surface model: in
 * a dense old town it carries the roofs, so footprints seat several metres
 * above the street (Bruges, Amsterdam). Where an anonymous open-licence lidar
 * DTM covers the frame, these read it instead.
 *
 *   Flanders: Digitaal Vlaanderen DHMV II DTM 1 m, WCS 1.0.0 (Modellicentie
 *     voor gratis hergebruik, attribution "Bron: Digitaal Vlaanderen").
 *   Netherlands: AHN DTM 0.5 m via PDOK, WCS 2.0.1 (CC0). Holes under
 *     buildings and water are nodata.
 *   England: Environment Agency LIDAR Composite DTM 1 m (Open Government
 *     Licence). Read first as 5 km Cloud Optimized GeoTIFF tiles, an OGL copy
 *     on Source Cooperative (Rebalance Earth), by HTTP range, no key. The EA's
 *     own WCS GetCoverage is the second try; it answers 429 at present.
 *     England only: Wales, Scotland, Northern Ireland
 *     and Ireland are outside it, so its boxes stop east of the Irish Sea.
 *   Finland: National Land Survey elevation model 2 m (CC BY 4.0), the
 *     6 x 6 km TM35FIN GeoTIFF sheets on the CSC Funet mirror. No key; the
 *     sheets are tiled, so only the 256 px blocks under the frame are read.
 *
 * Each lattice node takes the mean of the valid ground pixels inside its own
 * cell, so a hole under a building reads the street around it. A source that
 * leaves too many nodes empty (outside its territory) returns null and the
 * caller keeps GLO-30.
 */

const CRS4326 =
  "SUBSETTINGCRS=http://www.opengis.net/def/crs/EPSG/0/4326&OUTPUTCRS=http://www.opengis.net/def/crs/EPSG/0/4326";
const NATIONAL_DTM_MS = 15000;
const TARGET_CELL_M = 2;
const MAX_SIDE_PX = 1024;
const MIN_NODE_SHARE = 0.85;

function pxSides(frame, cellM) {
  const lat = (+frame.south + +frame.north) / 2;
  const wM = (+frame.east - +frame.west) * 111320 * Math.cos((lat * Math.PI) / 180);
  const hM = (+frame.north - +frame.south) * 110540;
  let w = Math.ceil(wM / cellM);
  let h = Math.ceil(hM / cellM);
  const over = Math.max(w, h) / MAX_SIDE_PX;
  if (over > 1) {
    w = Math.ceil(w / over);
    h = Math.ceil(h / over);
  }
  return { w: Math.max(2, w), h: Math.max(2, h), wM, hM };
}

/* ---- Finland: TM35FIN (EPSG:3067) and the NLS map sheet grid ---- */

const FI_DEM_BASE = "https://www.nic.funet.fi/index/geodata/mml/dem2m/2008_latest/";
const FI_PX_M = 2;
const FI_SHEET_M = 6000;
const FI_NODATA = -9999;
/** Window cap: about a 4 km square at 2 m. A larger frame keeps GLO-30. */
const FI_MAX_PX = 4200000;

/** ETRS89 lon/lat to TM35FIN metres (Kruger series, GRS80, k0 0.9996, 27 E). */
function tm35(lon, lat) {
  const a = 6378137;
  const f = 1 / 298.257222101;
  const k0 = 0.9996;
  const n = f / (2 - f);
  const A = (a / (1 + n)) * (1 + (n * n) / 4 + (n ** 4) / 64);
  const al = [(n / 2) - (2 * n * n) / 3 + (5 * n ** 3) / 16, (13 * n * n) / 48 - (3 * n ** 3) / 5, (61 * n ** 3) / 240];
  const phi = (lat * Math.PI) / 180;
  const dl = ((lon - 27) * Math.PI) / 180;
  const e2n = (2 * Math.sqrt(n)) / (1 + n);
  const t = Math.sinh(Math.atanh(Math.sin(phi)) - e2n * Math.atanh(e2n * Math.sin(phi)));
  const xi = Math.atan2(t, Math.cos(dl));
  const eta = Math.atanh(Math.sin(dl) / Math.sqrt(1 + t * t));
  let E = eta;
  let N = xi;
  for (let j = 1; j <= 3; j++) {
    E += al[j - 1] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
    N += al[j - 1] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
  }
  return [500000 + k0 * A * E, k0 * A * N];
}

const FI_ROWS = "KLMNPQRSTUVWX";

/**
 * NLS 1:10 000 sheet name (6 x 6 km) holding a TM35FIN point, e.g. L5211C.
 * Rows of 96 km from 6 570 000 N, columns of 192 km from -76 000 E, then
 * three 2 x 2 splits (1 SW, 2 NW, 3 SE, 4 NE) and a 4 x 2 letter split.
 */
function tm35SheetName(E, N) {
  const r = Math.floor((N - 6570000) / 96000);
  const c = Math.floor((E + 76000) / 192000);
  if (r < 0 || r >= FI_ROWS.length || c < 0 || c > 4) return null;
  let e0 = -76000 + c * 192000;
  let n0 = 6570000 + r * 96000;
  let out = FI_ROWS[r] + (c + 2);
  for (const [w, h] of [[96000, 48000], [48000, 24000], [24000, 12000]]) {
    const i = Math.floor((E - e0) / w);
    const j = Math.floor((N - n0) / h);
    out += 1 + 2 * i + j;
    e0 += i * w;
    n0 += j * h;
  }
  const i = Math.floor((E - e0) / FI_SHEET_M);
  const j = Math.floor((N - n0) / FI_SHEET_M);
  return out + "ABCDEFGH"[2 * i + j];
}

function fiSheetUrl(name) {
  return FI_DEM_BASE + name.slice(0, 2) + "/" + name.slice(0, 3) + "/" + name + ".tif";
}

/** TM35FIN box around the frame (5 x 5 projected points, 4 m pad). */
function tm35Box(frame) {
  let minE = Infinity;
  let maxE = -Infinity;
  let minN = Infinity;
  let maxN = -Infinity;
  for (let i = 0; i <= 4; i++) {
    for (let j = 0; j <= 4; j++) {
      const lon = +frame.west + (i / 4) * (+frame.east - +frame.west);
      const lat = +frame.south + (j / 4) * (+frame.north - +frame.south);
      const [E, N] = tm35(lon, lat);
      minE = Math.min(minE, E);
      maxE = Math.max(maxE, E);
      minN = Math.min(minN, N);
      maxN = Math.max(maxN, N);
    }
  }
  return { minE: minE - 4, maxE: maxE + 4, minN: minN - 4, maxN: maxN + 4 };
}

/** Sheets (name, west E, top N) that the box touches. */
function tm35Sheets(box) {
  const out = [];
  const e0 = -76000 + Math.floor((box.minE + 76000) / FI_SHEET_M) * FI_SHEET_M;
  const n0 = 6570000 + Math.floor((box.minN - 6570000) / FI_SHEET_M) * FI_SHEET_M;
  for (let e = e0; e < box.maxE; e += FI_SHEET_M) {
    for (let n = n0; n < box.maxN; n += FI_SHEET_M) {
      const name = tm35SheetName(e + FI_SHEET_M / 2, n + FI_SHEET_M / 2);
      if (name) out.push({ name, west: e, top: n + FI_SHEET_M });
    }
  }
  return out;
}

/**
 * Read the frame's window from each NLS sheet. A missing sheet (sea,
 * Russia) is skipped. Returns a point sampler, or null when the frame is too
 * large or nothing was read.
 */
async function readFinland(frame, signal, opts) {
  const box = tm35Box(frame);
  if (((box.maxE - box.minE) / FI_PX_M) * ((box.maxN - box.minN) / FI_PX_M) > FI_MAX_PX) return null;
  const sheets = tm35Sheets(box);
  if (!sheets.length || sheets.length > 9) return null;
  const open =
    (opts && opts.openTiff) ||
    ((url, sig) => ((opts && opts.geotiff) || require("geotiff")).fromUrl(url, { allowFullFile: false }, sig));
  const patches = [];
  await Promise.all(
    sheets.map(async (sh) => {
      try {
        const tiff = await open(fiSheetUrl(sh.name), signal);
        const image = await tiff.getImage();
        const x0 = Math.max(0, Math.floor((box.minE - sh.west) / FI_PX_M));
        const x1 = Math.min(image.getWidth(), Math.ceil((box.maxE - sh.west) / FI_PX_M));
        const y0 = Math.max(0, Math.floor((sh.top - box.maxN) / FI_PX_M));
        const y1 = Math.min(image.getHeight(), Math.ceil((sh.top - box.minN) / FI_PX_M));
        if (x1 <= x0 || y1 <= y0) return;
        const [d] = await image.readRasters({ window: [x0, y0, x1, y1], interleave: false, signal });
        patches.push({ west: sh.west + x0 * FI_PX_M, top: sh.top - y0 * FI_PX_M, w: x1 - x0, h: y1 - y0, d });
      } catch (e) {
        if (signal && signal.aborted) throw e;
        console.warn("national dtm nls-fi " + sh.name + ": " + String((e && e.message) || e).slice(0, 100));
      }
    })
  );
  if (!patches.length) return null;
  return {
    pxM: FI_PX_M,
    zAt(lon, lat) {
      const [E, N] = tm35(lon, lat);
      for (let k = 0; k < patches.length; k++) {
        const p = patches[k];
        const x = Math.floor((E - p.west) / FI_PX_M);
        const y = Math.floor((p.top - N) / FI_PX_M);
        if (x < 0 || y < 0 || x >= p.w || y >= p.h) continue;
        const v = p.d[y * p.w + x];
        return v === FI_NODATA || !validZ(v) ? NaN : v;
      }
      return NaN;
    },
  };
}

/**
 * Lattice from a point sampler: each node is the mean of valid points on a
 * k x k grid inside its own cell (about one point per pixel, k <= 12).
 */
function latticeFromSampler(sampler, frame, side) {
  const out = [];
  const spanLon = +frame.east - +frame.west;
  const spanLat = +frame.north - +frame.south;
  const lat = (+frame.south + +frame.north) / 2;
  const cellM = Math.max((spanLon * 111320 * Math.cos((lat * Math.PI) / 180)) / side, (spanLat * 110540) / side);
  const k = Math.max(1, Math.min(12, Math.round(cellM / Math.max(1, sampler.pxM))));
  for (let r = 0; r < side; r++) {
    for (let c = 0; c < side; c++) {
      let sum = 0;
      let n = 0;
      for (let i = 0; i < k; i++) {
        for (let j = 0; j < k; j++) {
          const lo = +frame.west + ((c + (i + 0.5) / k) / side) * spanLon;
          const la = +frame.south + ((r + (j + 0.5) / k) / side) * spanLat;
          const v = sampler.zAt(lo, la);
          if (Number.isFinite(v)) {
            sum += v;
            n++;
          }
        }
      }
      if (!n) continue;
      out.push({ lon: +frame.west + ((c + 0.5) / side) * spanLon, lat: +frame.south + ((r + 0.5) / side) * spanLat, z: sum / n });
    }
  }
  return out;
}

/** Point sampler over a lon/lat raster (the WCS reads). */
function rasterSampler(raster) {
  return {
    pxM: Math.abs(raster.ry) * 110540,
    zAt(lon, lat) {
      const x = Math.floor((lon - raster.west) / raster.rx);
      const y = Math.floor((lat - raster.north) / raster.ry);
      if (x < 0 || y < 0 || x >= raster.w || y >= raster.h) return NaN;
      const v = raster.d[y * raster.w + x];
      return validZ(v) ? v : NaN;
    },
  };
}

/**
 * Adaptive-terrain node grid, edge to edge of the frame like the 3DEP fine
 * grid: posting max(5 m, long side / (maxSide - 1)). Each node averages the
 * valid points within half a posting; a hole (a building in AHN) takes the
 * nearest node on its row or column. Null below 90% coverage.
 */
function fineGridFromSampler(sampler, frame, maxSide) {
  const lat = (+frame.south + +frame.north) / 2;
  const widthM = (+frame.east - +frame.west) * 111320 * Math.cos((lat * Math.PI) / 180);
  const lengthM = (+frame.north - +frame.south) * 110540;
  const posting = Math.max(5, Math.max(widthM, lengthM) / (maxSide - 1));
  const cols = Math.max(2, Math.min(maxSide, Math.round(widthM / posting) + 1));
  const rows = Math.max(2, Math.min(maxSide, Math.round(lengthM / posting) + 1));
  const k = Math.max(1, Math.min(5, Math.round(posting / Math.max(1, sampler.pxM))));
  const dLon = (+frame.east - +frame.west) / (cols - 1);
  const dLat = (+frame.north - +frame.south) / (rows - 1);
  const z = new Float32Array(cols * rows);
  let good = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const lo0 = +frame.west + c * dLon;
      const la0 = +frame.south + r * dLat;
      let sum = 0;
      let n = 0;
      for (let i = 0; i < k; i++) {
        for (let j = 0; j < k; j++) {
          const v = sampler.zAt(lo0 + ((i + 0.5) / k - 0.5) * dLon, la0 + ((j + 0.5) / k - 0.5) * dLat);
          if (Number.isFinite(v)) {
            sum += v;
            n++;
          }
        }
      }
      z[r * cols + c] = n ? sum / n : NaN;
      if (n) good++;
    }
  }
  if (good < cols * rows * 0.9) return null;
  fillHoles(z, cols, rows);
  if (!z.every(Number.isFinite)) return null;
  return { west: +frame.west, south: +frame.south, east: +frame.east, north: +frame.north, cols, rows, z };
}

function fillHoles(z, cols, rows) {
  for (let pass = 0; pass < 3; pass++) {
    let left = 0;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (!Number.isNaN(z[r * cols + c])) continue;
        let best = NaN;
        for (let d = 1; d < Math.max(cols, rows) && Number.isNaN(best); d++) {
          for (const [cc, rr] of [[c - d, r], [c + d, r], [c, r - d], [c, r + d]]) {
            if (cc < 0 || rr < 0 || cc >= cols || rr >= rows) continue;
            const v = z[rr * cols + cc];
            if (!Number.isNaN(v)) {
              best = v;
              break;
            }
          }
        }
        z[r * cols + c] = best;
        if (Number.isNaN(best)) left++;
      }
    }
    if (!left) return;
  }
}

/* ---- England: Ordnance Survey National Grid (EPSG:27700) and the 5 km COG tiles ---- */

const GB_COG_BASE = "https://data.source.coop/rebalance-earth/ea-dem/DTM/DEFLATE/";
const GB_PX_M = 1;
const GB_TILE_M = 5000;
const GB_NODATA_MIN = -1e30;
/** Window cap: about a 2.4 km square at 1 m (24 MB of float32). A larger frame keeps GLO-30. */
const GB_MAX_PX = 6000000;

/**
 * WGS84 (ETRS89) lon/lat to OSGB36 National Grid metres. Helmert datum shift
 * (OS published parameters) then Transverse Mercator on Airy 1830. The shift
 * is good to a few metres against OSTN15, which is fine for a terrain lattice.
 */
function bng(lon, lat) {
  const rad = Math.PI / 180;
  const a1 = 6378137;
  const f1 = 1 / 298.257223563;
  const e1 = 2 * f1 - f1 * f1;
  const ph = lat * rad;
  const la = lon * rad;
  const nu1 = a1 / Math.sqrt(1 - e1 * Math.sin(ph) ** 2);
  const x1 = nu1 * Math.cos(ph) * Math.cos(la);
  const y1 = nu1 * Math.cos(ph) * Math.sin(la);
  const z1 = nu1 * (1 - e1) * Math.sin(ph);
  // WGS84 to OSGB36 (inverse of the published OSGB36 to WGS84 values).
  const tx = -446.448;
  const ty = 125.157;
  const tz = -542.06;
  const sc = 20.4894e-6;
  const rx = (-0.1502 / 3600) * rad;
  const ry = (-0.247 / 3600) * rad;
  const rz = (-0.8421 / 3600) * rad;
  const x2 = tx + (1 + sc) * x1 - rz * y1 + ry * z1;
  const y2 = ty + rz * x1 + (1 + sc) * y1 - rx * z1;
  const z2 = tz - ry * x1 + rx * y1 + (1 + sc) * z1;
  const a = 6377563.396;
  const b = 6356256.909;
  const e2 = 1 - (b * b) / (a * a);
  const p = Math.sqrt(x2 * x2 + y2 * y2);
  let phi = Math.atan2(z2, p * (1 - e2));
  for (let i = 0; i < 6; i++) {
    const nu = a / Math.sqrt(1 - e2 * Math.sin(phi) ** 2);
    phi = Math.atan2(z2 + e2 * nu * Math.sin(phi), p);
  }
  const lam = Math.atan2(y2, x2);
  const F0 = 0.9996012717;
  const phi0 = 49 * rad;
  const lam0 = -2 * rad;
  const N0 = -100000;
  const E0 = 400000;
  const n = (a - b) / (a + b);
  const sin = Math.sin(phi);
  const cos = Math.cos(phi);
  const tan = Math.tan(phi);
  const nu = a * F0 / Math.sqrt(1 - e2 * sin * sin);
  const rho = a * F0 * (1 - e2) / Math.pow(1 - e2 * sin * sin, 1.5);
  const eta2 = nu / rho - 1;
  const Ma = (1 + n + (5 / 4) * n * n + (5 / 4) * n ** 3) * (phi - phi0);
  const Mb = (3 * n + 3 * n * n + (21 / 8) * n ** 3) * Math.sin(phi - phi0) * Math.cos(phi + phi0);
  const Mc = ((15 / 8) * n * n + (15 / 8) * n ** 3) * Math.sin(2 * (phi - phi0)) * Math.cos(2 * (phi + phi0));
  const Md = (35 / 24) * n ** 3 * Math.sin(3 * (phi - phi0)) * Math.cos(3 * (phi + phi0));
  const M = b * F0 * (Ma - Mb + Mc - Md);
  const I = M + N0;
  const II = (nu / 2) * sin * cos;
  const III = (nu / 24) * sin * cos ** 3 * (5 - tan * tan + 9 * eta2);
  const IIIA = (nu / 720) * sin * cos ** 5 * (61 - 58 * tan * tan + tan ** 4);
  const IV = nu * cos;
  const V = (nu / 6) * cos ** 3 * (nu / rho - tan * tan);
  const VI = (nu / 120) * cos ** 5 * (5 - 18 * tan * tan + tan ** 4 + 14 * eta2 - 58 * tan * tan * eta2);
  const dl = lam - lam0;
  const N = I + II * dl ** 2 + III * dl ** 4 + IIIA * dl ** 6;
  const E = E0 + IV * dl + V * dl ** 3 + VI * dl ** 5;
  return [E, N];
}

const GB_LETTERS = "ABCDEFGHJKLMNOPQRSTUVWXYZ";

/** EA 5 km tile name for a National Grid point, e.g. SP50nw (10 km square, then ne/nw/se/sw). */
function bngTileName(E, N) {
  const e100 = Math.floor(E / 100000);
  const n100 = Math.floor(N / 100000);
  if (e100 < 0 || e100 > 6 || n100 < 0 || n100 > 12) return null;
  const l1 = 19 - n100 - ((19 - n100) % 5) + Math.floor((e100 + 10) / 5);
  const l2 = (((19 - n100) * 5) % 25) + (e100 % 5);
  const eIn = E - e100 * 100000;
  const nIn = N - n100 * 100000;
  const e10 = Math.floor(eIn / 10000);
  const n10 = Math.floor(nIn / 10000);
  return (
    GB_LETTERS[l1] + GB_LETTERS[l2] + e10 + n10 + (nIn % 10000 >= 5000 ? "n" : "s") + (eIn % 10000 >= 5000 ? "e" : "w")
  );
}

function bngBox(frame) {
  let minE = Infinity;
  let maxE = -Infinity;
  let minN = Infinity;
  let maxN = -Infinity;
  for (let i = 0; i <= 4; i++) {
    for (let j = 0; j <= 4; j++) {
      const [E, N] = bng(
        +frame.west + (i / 4) * (+frame.east - +frame.west),
        +frame.south + (j / 4) * (+frame.north - +frame.south)
      );
      minE = Math.min(minE, E);
      maxE = Math.max(maxE, E);
      minN = Math.min(minN, N);
      maxN = Math.max(maxN, N);
    }
  }
  return { minE: minE - 4, maxE: maxE + 4, minN: minN - 4, maxN: maxN + 4 };
}

function bngTiles(box) {
  const out = [];
  const e0 = Math.floor(box.minE / GB_TILE_M) * GB_TILE_M;
  const n0 = Math.floor(box.minN / GB_TILE_M) * GB_TILE_M;
  for (let e = e0; e < box.maxE; e += GB_TILE_M) {
    for (let n = n0; n < box.maxN; n += GB_TILE_M) {
      const name = bngTileName(e + GB_TILE_M / 2, n + GB_TILE_M / 2);
      if (name) out.push({ name, west: e, top: n + GB_TILE_M });
    }
  }
  return out;
}

function gbTileUrl(name) {
  return GB_COG_BASE + name + "_DTM_1m.tif";
}

/**
 * England: the frame's window from each 5 km EA LIDAR Composite DTM tile, a
 * Cloud Optimized GeoTIFF (OGL v3.0 copy on Source Cooperative), read by HTTP
 * range so only the 512 px blocks under the frame come down. Replaces the EA
 * WCS GetCoverage, which answers 429. A tile that is missing (sea, outside
 * England) is skipped; null when nothing was read or the frame is too large.
 */
async function readEngland(frame, signal, opts) {
  const box = bngBox(frame);
  if (((box.maxE - box.minE) / GB_PX_M) * ((box.maxN - box.minN) / GB_PX_M) > GB_MAX_PX) return null;
  const tiles = bngTiles(box);
  if (!tiles.length || tiles.length > 4) return null;
  const open =
    (opts && opts.openTiff) ||
    ((url, sig) => ((opts && opts.geotiff) || require("geotiff")).fromUrl(url, { allowFullFile: false }, sig));
  const patches = [];
  await Promise.all(
    tiles.map(async (t) => {
      try {
        const tiff = await open(gbTileUrl(t.name), signal);
        const image = await tiff.getImage();
        const x0 = Math.max(0, Math.floor((box.minE - t.west) / GB_PX_M));
        const x1 = Math.min(image.getWidth(), Math.ceil((box.maxE - t.west) / GB_PX_M));
        const y0 = Math.max(0, Math.floor((t.top - box.maxN) / GB_PX_M));
        const y1 = Math.min(image.getHeight(), Math.ceil((t.top - box.minN) / GB_PX_M));
        if (x1 <= x0 || y1 <= y0) return;
        const [d] = await image.readRasters({ window: [x0, y0, x1, y1], interleave: false, signal });
        patches.push({ west: t.west + x0 * GB_PX_M, top: t.top - y0 * GB_PX_M, w: x1 - x0, h: y1 - y0, d });
      } catch (e) {
        if (signal && signal.aborted) throw e;
        console.warn("national dtm ea-cog " + t.name + ": " + String((e && e.message) || e).slice(0, 100));
      }
    })
  );
  if (!patches.length) return null;
  return {
    pxM: GB_PX_M,
    zAt(lon, lat) {
      const [E, N] = bng(lon, lat);
      for (let k = 0; k < patches.length; k++) {
        const p = patches[k];
        const x = Math.floor((E - p.west) / GB_PX_M);
        const y = Math.floor((p.top - N) / GB_PX_M);
        if (x < 0 || y < 0 || x >= p.w || y >= p.h) continue;
        const v = p.d[y * p.w + x];
        return v > GB_NODATA_MIN && validZ(v) ? v : NaN;
      }
      return NaN;
    },
  };
}

const SOURCES = [
  {
    id: "flanders",
    label: "Digitaal Vlaanderen DHMV II DTM",
    credit: "Bron: Digitaal Vlaanderen, DHMV II DTM 1 m",
    license: "Modellicentie Gratis Hergebruik",
    datum: "TAW",
    infoUrl: "https://geo.api.vlaanderen.be/DHMV/wcs",
    box: { west: 2.5, south: 50.67, east: 5.95, north: 51.51 },
    url(frame) {
      const { w, h } = pxSides(frame, TARGET_CELL_M);
      return (
        "https://geo.api.vlaanderen.be/DHMV/wcs?service=WCS&version=1.0.0&request=GetCoverage&coverage=DHMVII_DTM_1m" +
        "&crs=EPSG:4326&response_crs=EPSG:4326&bbox=" +
        [frame.west, frame.south, frame.east, frame.north].join(",") +
        "&width=" + w + "&height=" + h + "&format=GeoTIFF"
      );
    },
  },
  {
    id: "ahn",
    label: "AHN DTM (PDOK)",
    credit: "AHN, PDOK (CC0)",
    license: "CC0 1.0",
    datum: "NAP",
    infoUrl: "https://www.ahn.nl/",
    box: { west: 3.2, south: 50.74, east: 7.25, north: 53.6 },
    url(frame) {
      const { w, h } = pxSides(frame, TARGET_CELL_M);
      return (
        "https://service.pdok.nl/rws/ahn/wcs/v1_0?SERVICE=WCS&VERSION=2.0.1&REQUEST=GetCoverage&COVERAGEID=dtm_05m&FORMAT=image/tiff&" +
        CRS4326 + "&SUBSET=x(" + frame.west + "," + frame.east + ")&SUBSET=y(" + frame.south + "," + frame.north + ")" +
        "&SCALESIZE=x(" + w + "),y(" + h + ")"
      );
    },
  },
  {
    id: "ea-england-cog",
    label: "Environment Agency LIDAR DTM 1 m (cloud-optimised tiles)",
    credit:
      "Environment Agency LIDAR Composite DTM 1 m, cloud-optimised copy by Rebalance Earth on Source Cooperative. " +
      "Contains public sector information licensed under the Open Government Licence v3.0",
    license: "Open Government Licence v3.0",
    datum: "ODN",
    infoUrl: "https://source.coop/rebalance-earth/ea-dem",
    read: readEngland,
    // Cornwall to Kent below 51.7 N (west of -5.8 is sea or Scilly), and
    // east of -3.7 above it (Wales and the Irish Sea fall outside). Ireland
    // and Northern Ireland are never in these boxes.
    boxes: [
      { west: -5.8, south: 49.85, east: 1.8, north: 51.7 },
      { west: -3.7, south: 51.7, east: 1.8, north: 55.82 },
    ],
  },
  {
    id: "ea-england",
    label: "Environment Agency LIDAR DTM",
    credit:
      "Environment Agency LIDAR Composite DTM. Contains public sector information licensed under the Open Government Licence v3.0",
    license: "Open Government Licence v3.0",
    datum: "ODN",
    infoUrl: "https://environment.data.gov.uk/dataset/13787b9a-26a4-4775-8523-806d13af58fc",
    // Cornwall to Kent below 51.7 N (west of -5.8 is sea or Scilly), and
    // east of -3.7 above it (Wales and the Irish Sea fall outside). Ireland
    // and Northern Ireland are never in these boxes.
    boxes: [
      { west: -5.8, south: 49.85, east: 1.8, north: 51.7 },
      { west: -3.7, south: 51.7, east: 1.8, north: 55.82 },
    ],
    url(frame) {
      const { w, h } = pxSides(frame, 1);
      const want = pxSides(frame, TARGET_CELL_M);
      const factor = Math.min(1, Math.max(0.05, Math.min(want.w / w, want.h / h)));
      return (
        "https://environment.data.gov.uk/spatialdata/lidar-composite-digital-terrain-model-dtm-1m/wcs?SERVICE=WCS&VERSION=2.0.1&REQUEST=GetCoverage" +
        "&COVERAGEID=13787b9a-26a4-4775-8523-806d13af58fc__Lidar_Composite_Elevation_DTM_1m&FORMAT=image/tiff&" +
        CRS4326 + "&SUBSET=Long(" + frame.west + "," + frame.east + ")&SUBSET=Lat(" + frame.south + "," + frame.north + ")" +
        "&SCALEFACTOR=" + factor.toFixed(4)
      );
    },
  },
  {
    id: "nls-fi",
    label: "National Land Survey of Finland elevation model 2 m",
    credit: "Contains data from the National Land Survey of Finland Elevation model 2 m, CC BY 4.0",
    license: "CC BY 4.0",
    datum: "N2000",
    infoUrl: "https://www.maanmittauslaitos.fi/en/opendata-licence-cc40",
    box: { west: 19.0, south: 59.65, east: 31.6, north: 70.1 },
    read: readFinland,
  },
];

function centerIn(frame, src) {
  const lon = (+frame.west + +frame.east) / 2;
  const lat = (+frame.south + +frame.north) / 2;
  const boxes = src.boxes || [src.box];
  return boxes.some((b) => lon >= b.west && lon <= b.east && lat >= b.south && lat <= b.north);
}

/** Sources whose territory box holds the frame center, nearest first. */
function nationalDtmSources(frame) {
  if (!frame || !Number.isFinite(+frame.west) || !Number.isFinite(+frame.north)) return [];
  return SOURCES.filter((s) => centerIn(frame, s));
}

function validZ(v) {
  return Number.isFinite(v) && v > -100 && v < 4000;
}

/**
 * Mean of valid pixels per lattice cell. raster: { west, north, rx, ry (<0), w, h, d }.
 * Nodes run at cell centres, the same lattice GLO-30 uses.
 */
function latticeFromRaster(raster, frame, side) {
  const out = [];
  const spanLon = +frame.east - +frame.west;
  const spanLat = +frame.north - +frame.south;
  for (let r = 0; r < side; r++) {
    const lat0 = +frame.south + (r / side) * spanLat;
    const lat1 = +frame.south + ((r + 1) / side) * spanLat;
    const y0 = Math.max(0, Math.floor((lat1 - raster.north) / raster.ry));
    const y1 = Math.min(raster.h - 1, Math.ceil((lat0 - raster.north) / raster.ry) - 1);
    for (let c = 0; c < side; c++) {
      const lon0 = +frame.west + (c / side) * spanLon;
      const lon1 = +frame.west + ((c + 1) / side) * spanLon;
      const x0 = Math.max(0, Math.floor((lon0 - raster.west) / raster.rx));
      const x1 = Math.min(raster.w - 1, Math.ceil((lon1 - raster.west) / raster.rx) - 1);
      let sum = 0;
      let n = 0;
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const v = raster.d[y * raster.w + x];
          if (validZ(v)) {
            sum += v;
            n++;
          }
        }
      }
      if (!n) continue;
      out.push({ lon: (lon0 + lon1) / 2, lat: (lat0 + lat1) / 2, z: sum / n });
    }
  }
  return out;
}

async function readRaster(geotiff, url, signal, fetchFn) {
  const res = await (fetchFn || fetch)(url, { signal });
  if (!res.ok) throw new Error("http " + res.status);
  const type = String((res.headers && res.headers.get && res.headers.get("content-type")) || "");
  if (/json|xml|html/i.test(type)) throw new Error("not a raster (" + type.slice(0, 40) + ")");
  const buf = await res.arrayBuffer();
  const tiff = await geotiff.fromArrayBuffer(buf);
  const image = await tiff.getImage();
  const [d] = await image.readRasters({ interleave: false });
  const [west, north] = image.getOrigin();
  const [rx, ry] = image.getResolution();
  return { west, north, rx: Math.abs(rx), ry: -Math.abs(ry), w: image.getWidth(), h: image.getHeight(), d };
}

/**
 * opts.fineGridSide > 0 also builds the adaptive-terrain node grid from the
 * same read (samples.fineGrid, like GLO-30 and 3DEP).
 * @returns {Promise<null | { samples: {lon,lat,z}[], source: object, fine: object|null }>}
 */
async function fetchNationalDtmSamples(frame, opts) {
  const sources = nationalDtmSources(frame);
  if (!sources.length) return null;
  const geotiff = (opts && opts.geotiff) || require("geotiff");
  const { sampleLatticeSide } = require("./copernicus-dem");
  const side = sampleLatticeSide(opts && opts.sampleCount);
  const signal = (opts && opts.signal) || AbortSignal.timeout(NATIONAL_DTM_MS);
  const fineSide = opts && opts.fineGridSide > 0 ? opts.fineGridSide | 0 : 0;
  for (const src of sources) {
    try {
      let samples;
      let sampler;
      if (src.read) {
        sampler = await src.read(frame, signal, { geotiff, openTiff: opts && opts.openTiff });
        if (!sampler) continue;
        samples = latticeFromSampler(sampler, frame, side);
      } else {
        const raster = await readRaster(geotiff, src.url(frame), signal, opts && opts.fetchFn);
        samples = latticeFromRaster(raster, frame, side);
        sampler = rasterSampler(raster);
      }
      if (samples.length >= Math.max(4, MIN_NODE_SHARE * side * side)) {
        const fine = fineSide ? fineGridFromSampler(sampler, frame, fineSide) : null;
        return { samples, source: src, fine };
      }
    } catch (e) {
      if (signal.aborted) return null;
      console.warn("national dtm " + src.id + ": " + String((e && e.message) || e).slice(0, 120));
    }
  }
  return null;
}

module.exports = {
  NATIONAL_DTM_MS,
  SOURCES,
  nationalDtmSources,
  latticeFromRaster,
  latticeFromSampler,
  fineGridFromSampler,
  rasterSampler,
  tm35,
  tm35SheetName,
  tm35Sheets,
  tm35Box,
  bng,
  bngTileName,
  bngTiles,
  bngBox,
  gbTileUrl,
  fiSheetUrl,
  fetchNationalDtmSamples,
  pxSides,
};
