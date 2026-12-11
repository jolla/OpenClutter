"use strict";

/**
 * USGS 3DEP lidar for a dev-only export (?lidar=1).
 *
 * Points come from the public Entwine tiles on
 * s3://usgs-lidar-public (https://usgs.entwine.io). Each project is an EPT
 * octree of LAZ nodes. A draw reads classification 6 (building) and first
 * returns, binned to a few metres, and subtracts class-2 ground. That is the
 * nDSM. It sets a footprint height from the 90th percentile inside the ring,
 * and it adds a simplified polygon where building returns (or an nDSM over
 * 3 m that is not vegetation) cover more than 200 m² with no footprint.
 * High vegetation can update a tree height the same way.
 *
 * The background export cannot download a full 1 m cloud for a multi-km²
 * draw. Hierarchy counts pick the finest depth that stays inside the point,
 * byte, tile, and time caps. A finer grid would be a cached nDSM, not a
 * live read. Outside 3DEP the export continues with the other heights.
 * Quebec open lidar is not wired in. The page turns this on from Advanced.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { userAgent } = require("./version");
const exportMode = require("./export-mode");
const { makeFineRaster, fineIngest } = require("./rooftop-units");

const HEIGHT_SOURCE = "usgs-lidar";
const EPT_BUCKET = "https://s3-us-west-2.amazonaws.com/usgs-lidar-public";
const MERCATOR_R = 20037508.342789244;

/** Caps for one export. A Wynn-sized draw fits near 3 m; 1 m does not. */
const MAX_POINTS = 3600000;
const MAX_BYTES = 32 * 1024 * 1024;
/**
 * A 1 GB host (a Netlify fallback run) reads a coarser cloud (1.3.94).
 * The 32 MB Fort Wilderness read decoded past 1 GB there and the run was
 * killed; 12 MB is about half the decode memory, at twice the spacing.
 */
const LOW_MEMORY_MAX_BYTES = 12 * 1024 * 1024;
const BYTES_PER_POINT = 8;
const MAX_TILES = 80;
const MAX_MS = 32000;
/** Independent LAZ tiles (and hierarchy JSON) fetch in parallel. */
const TILE_FETCH_CONCURRENCY = 4;
/** Per-server cap, then move on. Clipped to the remaining stage budget. */
const TILE_FETCH_MS = 8000;

/** Keep the Fly worker's disk from filling. Oldest unused tiles go first. */
const LIDAR_CACHE_MAX_BYTES = 512 * 1024 * 1024;
/** Unused tiles expire after a week. A read refreshes the timer. */
const LIDAR_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

let cacheDirOverride = undefined;
let cacheLimitOverride = undefined;

function setLidarCacheDir(dir) {
  cacheDirOverride = dir;
}

function setLidarCacheLimits(opts) {
  cacheLimitOverride = opts || undefined;
}

function lidarCacheMaxBytes() {
  if (cacheLimitOverride && cacheLimitOverride.maxBytes > 0) return cacheLimitOverride.maxBytes;
  const n = Number(process.env.OPENCLUTTER_LIDAR_CACHE_MAX_BYTES);
  return n > 0 ? n : LIDAR_CACHE_MAX_BYTES;
}

function lidarCacheTtlMs() {
  if (cacheLimitOverride && cacheLimitOverride.ttlMs > 0) return cacheLimitOverride.ttlMs;
  const n = Number(process.env.OPENCLUTTER_LIDAR_CACHE_TTL_MS);
  return n > 0 ? n : LIDAR_CACHE_TTL_MS;
}

function lidarCacheDir() {
  if (cacheDirOverride !== undefined) return cacheDirOverride || "";
  if (process.env.OPENCLUTTER_LIDAR_CACHE === "0") return "";
  if (process.env.OPENCLUTTER_LIDAR_CACHE_DIR === "0") return "";
  // Same contract as createDiskCache: leftover CACHE_DIR or ~/.cache
  // must not leak into node --test. Tests that need a cache call setLidarCacheDir().
  if (process.env.NODE_TEST_CONTEXT) return "";
  if (process.env.OPENCLUTTER_LIDAR_CACHE_DIR) return process.env.OPENCLUTTER_LIDAR_CACHE_DIR;
  try {
    const home = os.homedir();
    if (home) return path.join(home, ".cache/openclutter/lidar");
  } catch {
    /* no home directory in this runtime */
  }
  return "";
}

function cacheEnabled(fetchImpl) {
  return fetchImpl === fetch && !!lidarCacheDir();
}

function cachePathFor(url) {
  const dir = lidarCacheDir();
  if (!dir || !url) return "";
  const hash = crypto.createHash("sha1").update(String(url)).digest("hex");
  return path.join(dir, hash.slice(0, 2), hash);
}

async function readLidarCache(url) {
  const file = cachePathFor(url);
  if (!file) return null;
  try {
    const st = await fs.promises.stat(file);
    if (Date.now() - st.mtimeMs > lidarCacheTtlMs()) {
      await fs.promises.unlink(file);
      return null;
    }
    const buf = await fs.promises.readFile(file);
    try {
      const now = new Date();
      await fs.promises.utimes(file, now, now);
    } catch {
      /* a missed touch only means eviction may be slightly less LRU */
    }
    return buf;
  } catch {
    return null;
  }
}

async function listLidarCacheFiles(dir) {
  const out = [];
  async function walk(current) {
    let ents;
    try {
      ents = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const file = path.join(current, ent.name);
      if (ent.isDirectory()) {
        await walk(file);
        continue;
      }
      if (!ent.isFile()) continue;
      try {
        const st = await fs.promises.stat(file);
        if (ent.name.indexOf(".tmp") >= 0) {
          if (Date.now() - st.mtimeMs > 60 * 60 * 1000) await fs.promises.unlink(file);
          continue;
        }
        out.push({ path: file, size: st.size, mtime: st.mtimeMs });
      } catch {
        /* skipped */
      }
    }
  }
  await walk(dir);
  return out;
}

async function pruneLidarCache(now) {
  const dir = lidarCacheDir();
  if (!dir) return { evicted: 0, bytes: 0 };
  const at = now > 0 ? now : Date.now();
  const ttl = lidarCacheTtlMs();
  const maxBytes = lidarCacheMaxBytes();
  const files = await listLidarCacheFiles(dir);
  let evicted = 0;
  let bytes = 0;
  const keep = [];
  for (const file of files) {
    if (ttl > 0 && at - file.mtime > ttl) {
      try {
        await fs.promises.unlink(file.path);
        evicted++;
      } catch {
        /* already gone */
      }
    } else {
      keep.push(file);
      bytes += file.size;
    }
  }
  if (bytes <= maxBytes) return { evicted, bytes };
  keep.sort((a, b) => a.mtime - b.mtime);
  for (let i = 0; i < keep.length && bytes > maxBytes; i++) {
    try {
      await fs.promises.unlink(keep[i].path);
      bytes -= keep[i].size;
      evicted++;
    } catch {
      /* already gone */
    }
  }
  return { evicted, bytes: Math.max(0, bytes) };
}

let pruneChain = Promise.resolve();
function schedulePruneLidarCache() {
  pruneChain = pruneChain.then(() => pruneLidarCache()).catch(() => {});
  return pruneChain;
}

async function writeLidarCache(url, buf) {
  const file = cachePathFor(url);
  if (!file || !buf || !buf.length) return;
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp" + process.pid;
    await fs.promises.writeFile(tmp, buf);
    await fs.promises.rename(tmp, file);
  } catch {
    try {
      await fs.promises.unlink(file + ".tmp" + process.pid);
    } catch {
      /* leftover temp is harmless */
    }
    return;
  }
  await schedulePruneLidarCache();
}

function noteLidarCache(hit) {
  try {
    require("./stage-clock").noteCache("lidar", hit);
  } catch {
    /* clock is optional for library calls */
  }
}

function fetchTimeoutMs(deadline, capMs) {
  const cap = capMs > 0 ? capMs : TILE_FETCH_MS;
  if (!(deadline > 0)) return cap;
  const remain = deadline - Date.now();
  if (remain <= 0) return 0;
  return Math.max(250, Math.min(cap, remain));
}
const MIN_SAMPLES = 6;
const MIN_ADDED_M2 = 200;
const NDSM_BUILDING_M = 3;
const CLASS6_MIN_M = 2;

let indexCache = null;

function loadIndex() {
  if (!indexCache) indexCache = require("./usgs-ept-index.json");
  return indexCache;
}

function projectYear(name) {
  const text = String(name || "");
  let best = 0;
  const years = text.match(/\d{4}/g);
  if (years) {
    for (let i = 0; i < years.length; i++) {
      const n = +years[i];
      if (n >= 2000 && n <= 2030 && n > best) best = n;
    }
  }
  const block = text.match(/[BD](\d{2})(?:_|\b)/);
  if (block) {
    const n = 2000 + +block[1];
    if (n >= 2000 && n <= 2030 && n > best) best = n;
  }
  return best;
}

function bboxArea(row) {
  return Math.max(0, row[3] - row[1]) * Math.max(0, row[4] - row[2]);
}

function centerOf(frame) {
  return [(+frame.west + +frame.east) / 2, (+frame.south + +frame.north) / 2];
}

/** Newest project whose published footprint contains the draw center, then the smallest. */
function rankProjects(frame, index) {
  const list = index || loadIndex();
  const c = centerOf(frame);
  const hits = [];
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    if (c[0] < row[1] || c[0] > row[3] || c[1] < row[2] || c[1] > row[4]) continue;
    hits.push(row);
  }
  hits.sort((a, b) => {
    const year = projectYear(b[0]) - projectYear(a[0]);
    if (year) return year;
    return bboxArea(a) - bboxArea(b);
  });
  return hits;
}

function inQuebec(frame) {
  const c = centerOf(frame);
  return c[0] >= -80 && c[0] <= -56.5 && c[1] >= 44.8 && c[1] <= 62.5;
}

function outsideNote(frame) {
  if (inQuebec(frame)) {
    return "USGS 3DEP lidar does not cover this draw, so building heights are unchanged. Quebec open lidar is not wired in yet.";
  }
  return "USGS 3DEP lidar does not cover this draw, so building heights are unchanged.";
}

function mercator(lon, lat) {
  const x = (lon * MERCATOR_R) / 180;
  const y = Math.log(Math.tan(((90 + lat) * Math.PI) / 360)) * (MERCATOR_R / Math.PI);
  return [x, y];
}

function unmercator(x, y) {
  const lon = (x * 180) / MERCATOR_R;
  const lat = (Math.atan(Math.sinh((y * Math.PI) / MERCATOR_R)) * 180) / Math.PI;
  return [lon, lat];
}

function groundScale(lat) {
  return Math.cos((lat * Math.PI) / 180) || 1;
}

function km2Of(frame) {
  const lat = ((+frame.south) + (+frame.north)) / 2;
  const width = Math.abs(+frame.east - +frame.west) * 111.32 * Math.cos((lat * Math.PI) / 180);
  const height = Math.abs(+frame.north - +frame.south) * 110.54;
  return width * height;
}

function pointInRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const yi = ring[i][1];
    const yj = ring[j][1];
    if (yi > lat === yj > lat) continue;
    const x = ((ring[j][0] - ring[i][0]) * (lat - yi)) / (yj - yi) + ring[i][0];
    if (lon < x) inside = !inside;
  }
  return inside;
}

function exteriorRings(feature) {
  const g = feature && feature.geometry;
  if (!g || !g.coordinates) return [];
  if (g.type === "Polygon") {
    const ring = g.coordinates[0];
    return ring && ring.length >= 4 ? [ring] : [];
  }
  if (g.type === "MultiPolygon") {
    const out = [];
    for (let i = 0; i < g.coordinates.length; i++) {
      const ring = g.coordinates[i] && g.coordinates[i][0];
      if (ring && ring.length >= 4) out.push(ring);
    }
    return out;
  }
  return [];
}

function percentile(values, p) {
  if (!values || !values.length) return null;
  const s = values.slice().sort((a, b) => a - b);
  const i = Math.max(0, Math.min(s.length - 1, Math.round(p * (s.length - 1))));
  return s[i];
}

function pushSample(arr, z, seen, cap) {
  if (arr.length < cap) {
    arr.push(z);
    return;
  }
  if (seen % 4 === 0) arr[seen % cap] = z;
}

function cellSizeM(spacing) {
  const s = spacing > 0 ? spacing : 2;
  return Math.max(2, Math.min(8, Math.round(s)));
}

function ingestPoint(grid, x, y, z, cls, ret, nret, maxX, maxY) {
  if (!Number.isFinite(z) || !Number.isFinite(x) || !Number.isFinite(y)) return;
  if (x < grid.originX || x >= maxX || y < grid.originY || y >= maxY) return;
  if (cls === 7 || cls === 18) return;
  if (grid.fine) fineIngest(grid.fine, x, y, z, cls, ret, nret);
  grid.counts[cls] = (grid.counts[cls] || 0) + 1;
  grid.kept++;
  const ix = Math.floor((x - grid.originX) / grid.cell);
  const iy = Math.floor((y - grid.originY) / grid.cell);
  const key = ix + "," + iy;
  let rec = grid.cells.get(key);
  if (!rec) {
    rec = emptyCell();
    rec.ix = ix;
    rec.iy = iy;
    grid.cells.set(key, rec);
  }
  rec.n++;
  // Tree evidence for lidar canopy. Ground, building, water, rail, road,
  // wire, tower, wire connector, and bridge deck are never a crown.
  if (cls !== 2 && cls !== 6 && cls !== 9 && cls !== 10 && cls !== 11 && !(cls >= 13 && cls <= 17)) {
    if (ret === 1) {
      rec.tc++;
      if (rec.tMax == null || z > rec.tMax) rec.tMax = z;
      if (nret >= 2) rec.mr++;
    } else if (ret >= 2) {
      rec.lr++;
    }
    if (cls === 3 || cls === 4 || cls === 5) {
      rec.vegN++;
      if (nret >= 2) rec.vegMulti++;
      if (rec.vegMax == null || z > rec.vegMax) rec.vegMax = z;
    }
  }
  // Canopy height is the highest first return above ground. Building class
  // stays out so a roof is not a crown. Ground is the class-2 minimum.
  if (cls !== 2 && cls !== 6 && ret === 1) {
    rec.fc++;
    if (rec.fMax == null || z > rec.fMax) rec.fMax = z;
  }
  if (cls === 2) {
    if (rec.g == null || z < rec.g) rec.g = z;
    return;
  }
  if (cls === 3 || cls === 4 || cls === 5 || nret >= 3) {
    rec.vc++;
    pushSample(rec.v, z, rec.vc, 12);
    return;
  }
  if (cls === 6) {
    rec.bc++;
    pushSample(rec.b, z, rec.bc, 16);
    return;
  }
  if ((cls === 0 || cls === 1) && ret <= 1 && nret <= 2) {
    rec.uc++;
    if (rec.uMin == null || z < rec.uMin) rec.uMin = z;
    if (rec.uMax == null || z > rec.uMax) rec.uMax = z;
    pushSample(rec.u, z, rec.uc, 12);
  }
}

function emptyCell() {
  return {
    g: null, b: [], bc: 0, u: [], uc: 0, uMin: null, uMax: null, v: [], vc: 0, n: 0, fc: 0, fMax: null,
    tc: 0, tMax: null, mr: 0, lr: 0, vegN: 0, vegMulti: 0, vegMax: null,
  };
}

/**
 * Metres of first-return canopy above ground in one cell.
 * One return is not enough. No ground sample means no height.
 */
function canopyCellM(grid, rec) {
  if (!rec || rec.fc < 2 || rec.fMax == null) return null;
  const g = groundAt(grid, rec.ix, rec.iy);
  if (g == null) return null;
  const h = rec.fMax - g;
  if (!(h >= 0)) return null;
  return h;
}

/**
 * North-up height raster for the bench. Row 0 is the north edge.
 * Cells with no first returns stay 0.
 */
function canopyRaster(grid) {
  if (!grid || !grid.frame || !grid.cells || !grid.cells.size) return null;
  const frame = grid.frame;
  const southWest = mercator(+frame.west, +frame.south);
  const northEast = mercator(+frame.east, +frame.north);
  const maxX = Math.max(southWest[0], northEast[0]);
  const maxY = Math.max(southWest[1], northEast[1]);
  const fullW = Math.max(1, Math.ceil((maxX - grid.originX) / grid.cell));
  const fullH = Math.max(1, Math.ceil((maxY - grid.originY) / grid.cell));
  let step = 1;
  while (Math.ceil(fullW / step) > 720 || Math.ceil(fullH / step) > 720) step++;
  const width = Math.ceil(fullW / step);
  const height = Math.ceil(fullH / step);
  const values = new Float32Array(width * height);
  let nonzero = 0;
  for (const rec of grid.cells.values()) {
    const h = canopyCellM(grid, rec);
    if (!(h >= 0.5)) continue;
    const ix = Math.floor(rec.ix / step);
    const iy = Math.floor(rec.iy / step);
    if (ix < 0 || iy < 0 || ix >= width || iy >= height) continue;
    const idx = (height - 1 - iy) * width + ix;
    if (h > values[idx]) values[idx] = h;
  }
  for (let i = 0; i < values.length; i++) if (values[i] >= 3) nonzero++;
  return {
    west: +frame.west,
    south: +frame.south,
    east: +frame.east,
    north: +frame.north,
    width,
    height,
    values,
    nonzero,
    source: "lidar",
  };
}

/**
 * Bin lon/lat points into a mercator grid.
 * cls 2 ground, 6 building, 3/4/5 vegetation, 0/1 single-return roof candidates.
 */
function gridFromPoints(points, frame, opts) {
  const opt = opts || {};
  const spacing = opt.spacingM > 0 ? opt.spacingM : 2;
  const cell = opt.cellM > 0 ? opt.cellM : cellSizeM(spacing);
  const southWest = mercator(+frame.west, +frame.south);
  const northEast = mercator(+frame.east, +frame.north);
  const originX = Math.min(southWest[0], northEast[0]);
  const originY = Math.min(southWest[1], northEast[1]);
  const maxX = Math.max(southWest[0], northEast[0]);
  const maxY = Math.max(southWest[1], northEast[1]);
  const grid = {
    originX,
    originY,
    cell,
    cellGroundM: cell * groundScale(((+frame.south) + (+frame.north)) / 2),
    spacingM: spacing,
    cells: new Map(),
    counts: {},
    kept: 0,
    frame,
  };
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p) continue;
    const xy = Number.isFinite(p.x) ? [p.x, p.y] : mercator(+p.lon, +p.lat);
    ingestPoint(grid, xy[0], xy[1], p.z, p.cls | 0, p.ret | 0, p.nret | 0, maxX, maxY);
  }
  return grid;
}

function cellCenter(grid, rec) {
  return unmercator(grid.originX + (rec.ix + 0.5) * grid.cell, grid.originY + (rec.iy + 0.5) * grid.cell);
}

function groundAt(grid, ix, iy) {
  const direct = grid.cells.get(ix + "," + iy);
  if (direct && direct.g != null) return direct.g;
  let best = null;
  for (let r = 1; r <= 3; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const rec = grid.cells.get(ix + dx + "," + (iy + dy));
        if (!rec || rec.g == null) continue;
        if (best == null || rec.g < best) best = rec.g;
      }
    }
    if (best != null) return best;
  }
  return null;
}

function cellNdsM(grid, rec) {
  const g = groundAt(grid, rec.ix, rec.iy);
  if (g == null) return null;
  if (rec.bc >= 1 && rec.b.length) {
    const z = percentile(rec.b, 0.9);
    if (z == null) return null;
    const h = z - g;
    if (h >= CLASS6_MIN_M) return { h, z, kind: "class6" };
  }
  // No building class: a flat single-return patch is a roof. A cell whose
  // returns span more than 6 m is a crown or a wall, not a roof plane.
  if (rec.uc >= 3 && rec.u.length && rec.vc === 0 && rec.uMax != null && rec.uMax - rec.uMin <= 6) {
    const z = percentile(rec.u, 0.9);
    if (z == null) return null;
    const h = z - g;
    if (h > NDSM_BUILDING_M) return { h, z, kind: "ndsm" };
  }
  return null;
}

function coveredRings(features) {
  const rings = [];
  for (let i = 0; i < features.length; i++) {
    const list = exteriorRings(features[i]);
    for (let k = 0; k < list.length; k++) rings.push(list[k]);
  }
  return rings;
}

function ringCovers(rings, lon, lat) {
  for (let i = 0; i < rings.length; i++) {
    if (pointInRing(lon, lat, rings[i])) return true;
  }
  return false;
}

function samplesInside(grid, ring, field) {
  const zs = [];
  const grounds = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < ring.length; i++) {
    const xy = mercator(ring[i][0], ring[i][1]);
    if (xy[0] < minX) minX = xy[0];
    if (xy[1] < minY) minY = xy[1];
    if (xy[0] > maxX) maxX = xy[0];
    if (xy[1] > maxY) maxY = xy[1];
  }
  const x0 = Math.floor((minX - grid.originX) / grid.cell) - 3;
  const y0 = Math.floor((minY - grid.originY) / grid.cell) - 3;
  const x1 = Math.floor((maxX - grid.originX) / grid.cell) + 3;
  const y1 = Math.floor((maxY - grid.originY) / grid.cell) + 3;
  for (let iy = y0; iy <= y1; iy++) {
    for (let ix = x0; ix <= x1; ix++) {
      const rec = grid.cells.get(ix + "," + iy);
      if (!rec) continue;
      const c = cellCenter(grid, rec);
      const inside = pointInRing(c[0], c[1], ring);
      if (rec.g != null) grounds.push(rec.g);
      if (!inside) continue;
      const arr = rec[field];
      if (!arr) continue;
      for (let k = 0; k < arr.length; k++) zs.push(arr[k]);
    }
  }
  return { zs, grounds };
}

function heightForRing(grid, ring) {
  const building = samplesInside(grid, ring, "b");
  let zs = building.zs;
  let grounds = building.grounds;
  if (zs.length < MIN_SAMPLES) {
    const roof = samplesInside(grid, ring, "u");
    zs = roof.zs;
    if (roof.grounds.length > grounds.length) grounds = roof.grounds;
  }
  if (zs.length < MIN_SAMPLES || grounds.length < 2) return null;
  const top = percentile(zs, 0.9);
  const ground = percentile(grounds, 0.2);
  if (top == null || ground == null) return null;
  const h = Math.round((top - ground) * 10) / 10;
  if (h < CLASS6_MIN_M || h > 420) return null;
  return h;
}

function ringAreaM2(ring) {
  if (!ring || ring.length < 4) return 0;
  const lat = ring[0][1];
  const mx = 111320 * Math.cos((lat * Math.PI) / 180);
  const my = 110540;
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += ring[j][0] * mx * ring[i][1] * my - ring[i][0] * mx * ring[j][1] * my;
  }
  return Math.abs(a) / 2;
}

function simplifyMeters(ring, meters) {
  const open = ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring.slice();
  if (open.length < 4) return null;
  const lat = open[0][1];
  const mx = 111320 * Math.cos((lat * Math.PI) / 180);
  const my = 110540;
  const ox = open[0][0];
  const oy = open[0][1];
  const local = open.map((p) => [(p[0] - ox) * mx, (p[1] - oy) * my]);
  const tol = (meters > 0 ? meters : 1) ** 2;
  function dp(pts) {
    if (pts.length < 3) return pts;
    const a = pts[0];
    const b = pts[pts.length - 1];
    let maxD = 0;
    let maxI = 0;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const den = dx * dx + dy * dy || 1;
    for (let i = 1; i < pts.length - 1; i++) {
      const t = ((pts[i][0] - a[0]) * dx + (pts[i][1] - a[1]) * dy) / den;
      const px = a[0] + t * dx;
      const py = a[1] + t * dy;
      const d = (pts[i][0] - px) ** 2 + (pts[i][1] - py) ** 2;
      if (d > maxD) {
        maxD = d;
        maxI = i;
      }
    }
    if (maxD <= tol) return [a, b];
    const left = dp(pts.slice(0, maxI + 1));
    const right = dp(pts.slice(maxI));
    return left.slice(0, -1).concat(right);
  }
  const out = dp(local);
  if (!out || out.length < 3) return null;
  const back = out.map((p) => [ox + p[0] / mx, oy + p[1] / my]);
  back.push(back[0]);
  return back;
}

function traceComponent(cells) {
  const set = new Set();
  for (let i = 0; i < cells.length; i++) set.add(cells[i].ix + "," + cells[i].iy);
  const has = (x, y) => set.has(x + "," + y);
  const next = new Map();
  function addEdge(x0, y0, x1, y1) {
    const k = x0 + "," + y0;
    let arr = next.get(k);
    if (!arr) {
      arr = [];
      next.set(k, arr);
    }
    arr.push(x1 + "," + y1);
  }
  for (let i = 0; i < cells.length; i++) {
    const x = cells[i].ix;
    const y = cells[i].iy;
    if (!has(x, y - 1)) addEdge(x, y, x + 1, y);
    if (!has(x + 1, y)) addEdge(x + 1, y, x + 1, y + 1);
    if (!has(x, y + 1)) addEdge(x + 1, y + 1, x, y + 1);
    if (!has(x - 1, y)) addEdge(x, y + 1, x, y);
  }
  const used = new Set();
  let best = null;
  let bestArea = 0;
  for (const [k, outs] of next) {
    for (let i = 0; i < outs.length; i++) {
      const startEdge = k + ">" + outs[i];
      if (used.has(startEdge)) continue;
      const loop = [];
      let cur = k;
      let guard = 0;
      const start = k;
      while (guard++ < cells.length * 8 + 8) {
        const parts = cur.split(",");
        loop.push([+parts[0], +parts[1]]);
        const step = next.get(cur);
        if (!step) break;
        let moved = null;
        for (let j = 0; j < step.length; j++) {
          const edge = cur + ">" + step[j];
          if (used.has(edge)) continue;
          used.add(edge);
          moved = step[j];
          break;
        }
        if (!moved) break;
        cur = moved;
        if (cur === start) break;
      }
      if (loop.length < 4) continue;
      let area = 0;
      for (let a = 0, b = loop.length - 1; a < loop.length; b = a++) {
        area += loop[b][0] * loop[a][1] - loop[a][0] * loop[b][1];
      }
      area = Math.abs(area) / 2;
      if (area > bestArea) {
        bestArea = area;
        best = loop;
      }
    }
  }
  return best;
}

function polygonForCells(grid, cells) {
  const loop = traceComponent(cells);
  if (!loop) return null;
  const ll = [];
  for (let i = 0; i < loop.length; i++) {
    ll.push(unmercator(grid.originX + loop[i][0] * grid.cell, grid.originY + loop[i][1] * grid.cell));
  }
  ll.push(ll[0]);
  const simple = simplifyMeters(ll, 1);
  if (!simple || simple.length < 4) return null;
  if (ringAreaM2(simple) < MIN_ADDED_M2) return null;
  return simple;
}

function componentHeight(grid, cells) {
  const zs = [];
  const grounds = [];
  for (let i = 0; i < cells.length; i++) {
    const rec = cells[i];
    const nd = cellNdsM(grid, rec);
    if (nd) zs.push(nd.z);
    const g = groundAt(grid, rec.ix, rec.iy);
    if (g != null) grounds.push(g);
  }
  if (zs.length < 3 || !grounds.length) return null;
  const h = Math.round((percentile(zs, 0.9) - percentile(grounds, 0.2)) * 10) / 10;
  if (h < NDSM_BUILDING_M || h > 420) return null;
  return h;
}

const YARD_BUFFER_M = 70;
const YARD_MIN_H = 2.1;
const YARD_MAX_H = 8;
const YARD_MIN_M2 = 400;
const YARD_MAX_M2 = 25000;
const YARD_HOST_M2 = 8000;

function distToSegM(p, a, b) {
  const lat = (a[1] + b[1] + p[1]) / 3;
  const mLon = 111320 * Math.cos((lat * Math.PI) / 180);
  function xy(q) {
    return [q[0] * mLon, q[1] * 110540];
  }
  const P = xy(p);
  const A = xy(a);
  const B = xy(b);
  const dx = B[0] - A[0];
  const dy = B[1] - A[1];
  const len2 = dx * dx + dy * dy || 1;
  let t = ((P[0] - A[0]) * dx + (P[1] - A[1]) * dy) / len2;
  if (t < 0) t = 0;
  if (t > 1) t = 1;
  const x = A[0] + t * dx;
  const y = A[1] + t * dy;
  return Math.hypot(P[0] - x, P[1] - y);
}

function yardHeightM(grid, rec) {
  const g = groundAt(grid, rec.ix, rec.iy);
  if (g == null) return null;
  if (rec.bc >= 2) return null;
  if (rec.vc > 0) return null;
  if (rec.uc < 3 || rec.uMax == null || rec.uMin == null) return null;
  if (rec.uMax - rec.uMin > 6) return null;
  const z = percentile(rec.u, 0.75);
  if (z == null) return null;
  const h = z - g;
  if (h < YARD_MIN_H || h > YARD_MAX_H) return null;
  return h;
}

function nearHost(ring, lon, lat) {
  if (!ring || ring.length < 4) return false;
  if (pointInRing(lon, lat, ring)) return false;
  let best = Infinity;
  for (let i = 0; i < ring.length - 1; i++) {
    const d = distToSegM([lon, lat], ring[i], ring[i + 1]);
    if (d < best) best = d;
  }
  return best <= YARD_BUFFER_M;
}

/**
 * Stacked goods beside a large building. Height is the lidar return above
 * ground. A cell on the roof, in vegetation, or with no cloud stays out.
 * @returns {Array<{kind:string, coords:number[][], closed:boolean, heightM:number, explicitHeight:boolean}>}
 */
function storageYards(grid, rings) {
  const hosts = [];
  for (let i = 0; i < (rings || []).length; i++) {
    if (ringAreaM2(rings[i]) >= YARD_HOST_M2) hosts.push(rings[i]);
  }
  if (!hosts.length || !grid || !grid.cells) return [];
  const seeds = [];
  for (const rec of grid.cells.values()) {
    const h = yardHeightM(grid, rec);
    if (h == null) continue;
    const c = cellCenter(grid, rec);
    if (ringCovers(rings, c[0], c[1])) continue;
    let near = false;
    for (let i = 0; i < hosts.length; i++) {
      if (nearHost(hosts[i], c[0], c[1])) {
        near = true;
        break;
      }
    }
    if (!near) continue;
    rec.yardH = h;
    seeds.push(rec);
  }
  const seen = new Set();
  const out = [];
  const cellArea = (grid.cellGroundM || grid.cell || 2) * (grid.cellGroundM || grid.cell || 2);
  for (let i = 0; i < seeds.length; i++) {
    const seed = seeds[i];
    const sk = seed.ix + "," + seed.iy;
    if (seen.has(sk)) continue;
    const comp = [];
    const stack = [seed];
    seen.add(sk);
    while (stack.length) {
      const cur = stack.pop();
      comp.push(cur);
      const nbs = [
        [cur.ix + 1, cur.iy],
        [cur.ix - 1, cur.iy],
        [cur.ix, cur.iy + 1],
        [cur.ix, cur.iy - 1],
      ];
      for (let k = 0; k < nbs.length; k++) {
        const key = nbs[k][0] + "," + nbs[k][1];
        if (seen.has(key)) continue;
        const nb = grid.cells.get(key);
        if (!nb || !(nb.yardH > 0)) continue;
        seen.add(key);
        stack.push(nb);
      }
    }
    const area = comp.length * cellArea;
    if (area < YARD_MIN_M2 || area > YARD_MAX_M2) continue;
    const ring = polygonForCells(grid, comp);
    if (!ring) continue;
    let sum = 0;
    for (let c = 0; c < comp.length; c++) sum += comp[c].yardH;
    const heightM = Math.round((sum / comp.length) * 10) / 10;
    if (!(heightM >= YARD_MIN_H && heightM <= YARD_MAX_H)) continue;
    for (let c = 0; c < comp.length; c++) comp[c].yardClaimed = true;
    out.push({
      kind: "storage",
      coords: ring,
      closed: true,
      heightM,
      explicitHeight: true,
    });
  }
  return out;
}

function missingFootprints(grid, rings) {
  const seeds = [];
  for (const rec of grid.cells.values()) {
    if (rec.yardClaimed) continue;
    const nd = cellNdsM(grid, rec);
    if (!nd) continue;
    if (nd.kind === "class6" && nd.h < CLASS6_MIN_M) continue;
    if (nd.kind !== "class6" && nd.h <= NDSM_BUILDING_M) continue;
    const c = cellCenter(grid, rec);
    if (ringCovers(rings, c[0], c[1])) continue;
    seeds.push(rec);
  }
  const seen = new Set();
  const added = [];
  const cellArea = grid.cellGroundM * grid.cellGroundM;
  for (let i = 0; i < seeds.length; i++) {
    const seed = seeds[i];
    const sk = seed.ix + "," + seed.iy;
    if (seen.has(sk)) continue;
    const comp = [];
    const stack = [seed];
    seen.add(sk);
    while (stack.length) {
      const cur = stack.pop();
      comp.push(cur);
      const nbs = [
        [cur.ix + 1, cur.iy],
        [cur.ix - 1, cur.iy],
        [cur.ix, cur.iy + 1],
        [cur.ix, cur.iy - 1],
      ];
      for (let k = 0; k < nbs.length; k++) {
        const key = nbs[k][0] + "," + nbs[k][1];
        if (seen.has(key)) continue;
        const nb = grid.cells.get(key);
        if (!nb) continue;
        const nd = cellNdsM(grid, nb);
        if (!nd) continue;
        if (nd.kind === "class6" ? nd.h < CLASS6_MIN_M : nd.h <= NDSM_BUILDING_M) continue;
        const c = cellCenter(grid, nb);
        if (ringCovers(rings, c[0], c[1])) continue;
        seen.add(key);
        stack.push(nb);
      }
    }
    if (comp.length * cellArea < MIN_ADDED_M2) continue;
    const ring = polygonForCells(grid, comp);
    const h = componentHeight(grid, comp);
    if (!ring || h == null) continue;
    added.push({
      type: "Feature",
      properties: {
        height: h,
        heightSource: HEIGHT_SOURCE,
        building: "yes",
        lidarAdded: true,
      },
      geometry: { type: "Polygon", coordinates: [ring] },
    });
  }
  return added;
}

/**
 * Heights from a model source (Overture, Microsoft global, a borrowed
 * neighbour) that the lidar under the same roof contradicts are replaced by
 * the lidar height, and a roof with no height takes the lidar height, so a
 * neighbour's model height is not borrowed. Only a roof the lidar measures
 * well below the source is lowered; a roof the flight predates reads as
 * ground and keeps its height. A tower (TALL_SOURCE_M or more) the lidar reads
 * at under TALL_KEEP_RATIO of its height keeps it too: that is a tower built
 * or topped out after the flight (Block 185 in Austin, 181 m, read 6.6 m in a
 * 2017 flight over its site), the same rule applyLidarSample uses. On /dev
 * hosts only (exportMode staleTowers).
 */
const CHECKED_SOURCES = { overture: true, "overture-floors": true, "ms-global": true, nearby: true };
const CHECK_MIN_SOURCE_M = 6;
const CHECK_RATIO = 0.6;
const CHECK_MIN_LIDAR_M = 2.5;
const TALL_SOURCE_M = 45;
const TALL_KEEP_RATIO = 0.45;

function checkSourceHeights(features, grid, measure) {
  const heightOf = typeof measure === "function" ? measure : heightForRing;
  const source = Array.isArray(features) ? features : [];
  let fixed = 0;
  const next = [];
  for (let i = 0; i < source.length; i++) {
    const feature = source[i];
    const props = (feature && feature.properties) || {};
    const h = Number(props.height) || 0;
    const missing = !(h > 2);
    if (!grid || (!missing && (!CHECKED_SOURCES[props.heightSource] || !(h >= CHECK_MIN_SOURCE_M)))) {
      next.push(feature);
      continue;
    }
    const list = exteriorRings(feature);
    let measured = null;
    for (let k = 0; k < list.length && measured == null; k++) measured = heightOf(grid, list[k]);
    if (measured == null || measured < CHECK_MIN_LIDAR_M || (!missing && measured >= h * CHECK_RATIO)) {
      next.push(feature);
      continue;
    }
    if (exportMode.isStaleTowers() && !missing && h >= TALL_SOURCE_M && measured < h * TALL_KEEP_RATIO) {
      next.push(feature);
      continue;
    }
    fixed++;
    next.push(Object.assign({}, feature, { properties: Object.assign({}, props, { height: measured, heightSource: "lidar-check" }) }));
  }
  return { features: next, fixed };
}

/**
 * Too-short source heights (1.3.111, dev only). checkSourceHeights lowers a
 * model height the lidar contradicts, and fills a missing one; a stock or
 * tag-derived height that is too SHORT (two office wings drawn at the 7.6 m
 * Two Floor stock while the lidar reads both roofs level and about 2 m
 * higher) was never corrected. This raises a building to the lidar roof p90
 * above its low ground, and only when the evidence is tight: the lidar is
 * dense on the roof (RAISE_MIN_COVER of the cells inside the outline carry
 * building returns), the returns are mostly building class (RAISE_MIN_CLASS_SHARE
 * against unclassified and vegetation returns in the same cells), the roof
 * reads level (p10 to p90 within RAISE_MAX_SPREAD_M), the source height is a
 * stock or tag value (RAISE_SOURCES, or none), and the gap is at least
 * RAISE_MIN_GAP_M. A big roof of several tiers (2000 m2 or more) that is not level as a whole is raised to its
 * dominant tier when half of the roof returns sit in one 1.2 m band. The raise is capped at RAISE_MAX_UP_M and the result at
 * RAISE_MAX_TOP_M. A building the flight predates reads as ground and is
 * never touched, and a taller source is never lowered here.
 */
const RAISE_SOURCES = { "overture-floors": true, osm: true, "osm-part": true, nearby: true, stock: true, default: true };
// A modelled height (Overture, Microsoft) is an estimate, not a tag, so it is raised only on a stricter roof read.
const RAISE_MODEL_SOURCES = { overture: true, "ms-global": true };
const RAISE_MODEL_MIN_GAP_M = 2.5;
const RAISE_MODEL_MAX_SPREAD_M = 0.8;
const RAISE_MODEL_MIN_CLASS_SHARE = 0.8;
const RAISE_MIN_GAP_M = 1.5;
const RAISE_MIN_COVER = 0.6;
const RAISE_MIN_CLASS_SHARE = 0.85;
const RAISE_MAX_SPREAD_M = 1.2;
const RAISE_MIN_SAMPLES = 20;
const RAISE_MIN_AREA_M2 = 150;
const RAISE_TIER_MIN_AREA_M2 = 2000;
const RAISE_TIER_BAND_M = 1.2;
const RAISE_TIER_SHARE = 0.5;
const RAISE_TIER_OVER_M = 4;
const RAISE_TIER_OVER_SHARE = 0.1;
const RAISE_TIER_MIN_SAMPLES = 200;
const RAISE_MAX_UP_M = 8;
const RAISE_MAX_TOP_M = 30;

function ringCellCounts(grid, ring) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < ring.length; i++) {
    const xy = mercator(ring[i][0], ring[i][1]);
    if (xy[0] < minX) minX = xy[0];
    if (xy[1] < minY) minY = xy[1];
    if (xy[0] > maxX) maxX = xy[0];
    if (xy[1] > maxY) maxY = xy[1];
  }
  const x0 = Math.floor((minX - grid.originX) / grid.cell);
  const y0 = Math.floor((minY - grid.originY) / grid.cell);
  const x1 = Math.floor((maxX - grid.originX) / grid.cell);
  const y1 = Math.floor((maxY - grid.originY) / grid.cell);
  let cells = 0;
  let withRoof = 0;
  let nb = 0;
  let nOther = 0;
  const zs = [];
  const grounds = [];
  for (let iy = y0; iy <= y1; iy++) {
    for (let ix = x0; ix <= x1; ix++) {
      const rec = grid.cells.get(ix + "," + iy);
      const c = unmercator(grid.originX + (ix + 0.5) * grid.cell, grid.originY + (iy + 0.5) * grid.cell);
      if (!pointInRing(c[0], c[1], ring)) continue;
      cells++;
      if (!rec) continue;
      if (rec.g != null) grounds.push(rec.g);
      if (rec.b && rec.b.length) {
        withRoof++;
        nb += rec.b.length;
        for (let k = 0; k < rec.b.length; k++) zs.push(rec.b[k]);
      }
      nOther += (rec.u ? rec.u.length : 0) + (rec.v ? rec.v.length : 0);
    }
  }
  return { cells, withRoof, nb, nOther, zs, grounds };
}

/** The lidar roof height for a too-short source, or null when the evidence is not tight. */
/** Top (p90) of the densest RAISE_TIER_BAND_M band of roof returns, when it holds at least RAISE_TIER_SHARE of them. */
function dominantTierTop(zs) {
  const sorted = zs.slice().sort((a, b) => a - b);
  const n = sorted.length;
  let best = 0;
  let bestLo = 0;
  let hi = 0;
  for (let lo = 0; lo < n; lo++) {
    if (hi < lo) hi = lo;
    while (hi + 1 < n && sorted[hi + 1] - sorted[lo] <= RAISE_TIER_BAND_M) hi++;
    if (hi - lo + 1 > best) {
      best = hi - lo + 1;
      bestLo = lo;
    }
  }
  if (best < RAISE_TIER_MIN_SAMPLES || best / n < RAISE_TIER_SHARE) return null;
  const band = sorted.slice(bestLo, bestLo + best);
  const top = percentile(band, 0.9);
  // A tower, a taller neighbour or a tree crown inside the outline reads far above the tier: not one roof.
  let over = 0;
  for (let i = n - 1; i >= 0 && sorted[i] > top + RAISE_TIER_OVER_M; i--) over++;
  return over / n > RAISE_TIER_OVER_SHARE ? null : top;
}

function raisedHeightForRing(grid, ring, sourceH, strict) {
  if (ringAreaM2(ring) < RAISE_MIN_AREA_M2) return null;
  const st = ringCellCounts(grid, ring);
  if (st.cells < 4 || st.zs.length < RAISE_MIN_SAMPLES) return null;
  if (st.withRoof / st.cells < RAISE_MIN_COVER) return null;
  if (st.nb / (st.nb + st.nOther) < (strict ? RAISE_MODEL_MIN_CLASS_SHARE : RAISE_MIN_CLASS_SHARE)) return null;
  // Level roof: the lower three quarters of the returns sit within the spread. The top quarter may carry
  // rooftop units, a penthouse or a parapet, so the roof reads at p75 when p90 is that far above it, else p90.
  const p10 = percentile(st.zs, 0.1);
  const p75 = percentile(st.zs, 0.75);
  const p90 = percentile(st.zs, 0.9);
  if (p10 == null || p75 == null || p90 == null) return null;
  let top = null;
  if (p75 - p10 <= (strict ? RAISE_MODEL_MAX_SPREAD_M : RAISE_MAX_SPREAD_M)) {
    top = p90 - p75 > 1 ? p75 : p90;
  } else if (ringAreaM2(ring) >= RAISE_TIER_MIN_AREA_M2) {
    // A big roof of several tiers (wings, a taller core, an atrium or canopy): raise only to a tier that holds
    // at least half of the roof returns inside one RAISE_TIER_BAND_M band. A mixed or contaminated roof has none.
    top = dominantTierTop(st.zs);
  }
  if (top == null) return null;
  // Ground under the roof outline where the lidar has it, else beside it; the low side the roof stands on.
  const grounds = st.grounds.length >= 2 ? st.grounds : samplesInside(grid, ring, "b").grounds;
  const ground = grounds.length >= 2 ? percentile(grounds, 0.1) : null;
  if (ground == null) return null;
  const h = Math.round((top - ground) * 10) / 10;
  const minGap = strict ? RAISE_MODEL_MIN_GAP_M : RAISE_MIN_GAP_M;
  if (!(h - sourceH >= minGap)) return null;
  const capped = Math.min(h, sourceH + RAISE_MAX_UP_M, RAISE_MAX_TOP_M);
  return capped - sourceH >= minGap ? Math.round(capped * 10) / 10 : null;
}

function raiseShortHeights(features, grid) {
  const source = Array.isArray(features) ? features : [];
  const changes = [];
  if (!grid || !grid.cells) return { features: source, raised: 0, changes };
  const next = [];
  for (let i = 0; i < source.length; i++) {
    const feature = source[i];
    const props = (feature && feature.properties) || {};
    const h = Number(props.height) || 0;
    const src = props.heightSource || (h > 2 ? "" : "default");
    // A lidar height and a tower are measurements and stay; stock and tag values are raised, modelled heights only on a stricter read.
    const strict = h > 2 && RAISE_MODEL_SOURCES[src] === true;
    const eligible = h > 2 ? RAISE_SOURCES[src] === true || strict : true;
    if (!feature || !eligible || h >= RAISE_MAX_TOP_M || props.heightRaised) {
      next.push(feature);
      continue;
    }
    const list = exteriorRings(feature);
    let raised = null;
    for (let k = 0; k < list.length && raised == null; k++) raised = raisedHeightForRing(grid, list[k], h > 2 ? h : 0, strict);
    if (raised == null) {
      next.push(feature);
      continue;
    }
    changes.push({ index: i, from: h > 2 ? h : null, to: raised, source: src });
    next.push(
      Object.assign({}, feature, {
        properties: Object.assign({}, props, { height: raised, heightSource: HEIGHT_SOURCE, heightRaised: true, heightWas: h > 2 ? h : null }),
      })
    );
  }
  return { features: next, raised: changes.length, changes };
}

function applyLidarSample(features, trees, grid) {
  const source = Array.isArray(features) ? features : [];
  const rings = coveredRings(source);
  const next = [];
  let heights = 0;
  for (let i = 0; i < source.length; i++) {
    const feature = source[i];
    const list = exteriorRings(feature);
    let measured = null;
    for (let k = 0; k < list.length && measured == null; k++) measured = heightForRing(grid, list[k]);
    if (measured == null) {
      next.push(feature);
      continue;
    }
    // A coarse cell can miss a tower roof and report the podium. Do not
    // replace a tall height with less than half of it.
    const previous = Number(feature.properties && feature.properties.height) || 0;
    if (previous >= TALL_SOURCE_M && measured < previous * TALL_KEEP_RATIO) {
      next.push(feature);
      continue;
    }
    heights++;
    next.push(
      Object.assign({}, feature, {
        properties: Object.assign({}, feature.properties, {
          height: measured,
          heightSource: HEIGHT_SOURCE,
        }),
      })
    );
  }
  const yards = storageYards(grid, rings);
  const added = missingFootprints(grid, rings);
  for (let i = 0; i < added.length; i++) next.push(added[i]);
  const treeList = Array.isArray(trees) ? trees : [];
  const outTrees = [];
  let canopy = 0;
  for (let i = 0; i < treeList.length; i++) {
    const tree = Object.assign({}, treeList[i]);
    const lon = +tree.lon;
    const lat = +tree.lat;
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
      outTrees.push(tree);
      continue;
    }
    const xy = mercator(lon, lat);
    const ix = Math.floor((xy[0] - grid.originX) / grid.cell);
    const iy = Math.floor((xy[1] - grid.originY) / grid.cell);
    const rec = grid.cells.get(ix + "," + iy);
    if (!rec || rec.vc < 2) {
      outTrees.push(tree);
      continue;
    }
    const top = percentile(rec.v, 0.9);
    const g = groundAt(grid, ix, iy);
    if (top == null || g == null) {
      outTrees.push(tree);
      continue;
    }
    const h = Math.round((top - g) * 10) / 10;
    if (h < 2 || h > 70) {
      outTrees.push(tree);
      continue;
    }
    tree.heightM = h;
    tree.heightSource = HEIGHT_SOURCE;
    canopy++;
    outTrees.push(tree);
  }
  return { features: next, trees: outTrees, heights, added: added.length, canopy, yards };
}

function mb(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/** One status line. Used only when a building height or a new roof came from the cloud. */
function lidarStatusLine(sample) {
  const heights = sample ? +sample.heights || 0 : 0;
  const added = sample ? +sample.added || 0 : 0;
  if (sample && !sample.skipped && (heights > 0 || added > 0)) return "Lidar heights used.";
  return "Lidar heights not used.";
}

function lidarNote(sample) {
  if (!sample) return "";
  if (sample.skipped) return sample.warning || outsideNote(sample.frame || {});
  const km = sample.km2 > 0 ? sample.km2 : 0;
  let line = "USGS lidar " + sample.project;
  if (sample.collected) line += " (collected " + sample.collected + ")";
  line +=
    ": " +
    sample.points +
    " points, " +
    mb(sample.bytes) +
    " MB, " +
    sample.spacingM.toFixed(1) +
    " m spacing, " +
    (sample.ms / 1000).toFixed(1) +
    " s.";
  if (km > 0) {
    line +=
      " " +
      (sample.points / km / 1e6).toFixed(2) +
      " million points/km², " +
      (sample.bytes / km / (1024 * 1024)).toFixed(1) +
      " MB/km².";
  }
  if (sample.heights) line += " Heights updated on " + sample.heights + " buildings.";
  if (sample.added) line += " " + sample.added + " footprints added from the cloud.";
  if (sample.canopy) line += " Canopy heights updated on " + sample.canopy + " trees.";
  if (sample.partial) line += " The read stopped early to stay inside the export budget.";
  if (sample.capped && sample.fullBytes > sample.bytes) {
    line +=
      " A " +
      sample.fullSpacingM.toFixed(1) +
      " m read of this draw is about " +
      mb(sample.fullBytes) +
      " MB (" +
      Math.round(sample.fullPoints / 1000) +
      "k points), past this export. A cached nDSM for the project would carry that finer grid.";
  }
  if (sample.lowMemoryCap) line += " This export ran on the backup server, which reads at most 12 MB of the cloud; export again later for the full read.";
  return line;
}

function depthForSpacing(bounds, span, minSpacing) {
  const sx = bounds[3] - bounds[0];
  let d = 0;
  while (d < 18) {
    const next = sx / 2 ** (d + 1) / span;
    if (next < minSpacing) break;
    d++;
  }
  return d;
}

function nodeBox(bounds, key) {
  const parts = key.split("-");
  const d = +parts[0];
  const x = +parts[1];
  const y = +parts[2];
  const z = +parts[3];
  const sx = (bounds[3] - bounds[0]) / 2 ** d;
  const sy = (bounds[4] - bounds[1]) / 2 ** d;
  const sz = (bounds[5] - bounds[2]) / 2 ** d;
  return [bounds[0] + x * sx, bounds[1] + y * sy, bounds[2] + z * sz, bounds[0] + (x + 1) * sx, bounds[1] + (y + 1) * sy, bounds[2] + (z + 1) * sz, d];
}

function overlapsXY(box, query) {
  return box[0] < query[2] && box[3] > query[0] && box[1] < query[3] && box[4] > query[1];
}

async function getJson(url, fetchImpl, deadline) {
  fetchImpl = fetchImpl || fetch;
  const cache = cacheEnabled(fetchImpl);
  if (cache) {
    const hit = await readLidarCache(url);
    if (hit) {
      noteLidarCache(true);
      return JSON.parse(hit.toString("utf8"));
    }
    noteLidarCache(false);
  }
  const ms = fetchTimeoutMs(deadline);
  if (ms <= 0) throw new Error("timeout");
  const res = await fetchImpl(url, {
    headers: { "user-agent": userAgent, accept: "application/json" },
    signal: AbortSignal.timeout(ms),
  });
  if (!res.ok) throw new Error("http " + res.status);
  const text = await res.text();
  if (cache) await writeLidarCache(url, Buffer.from(text));
  return JSON.parse(text);
}

async function getBuf(url, fetchImpl, deadline) {
  fetchImpl = fetchImpl || fetch;
  const cache = cacheEnabled(fetchImpl);
  if (cache) {
    const hit = await readLidarCache(url);
    if (hit) {
      noteLidarCache(true);
      return hit;
    }
    noteLidarCache(false);
  }
  const ms = fetchTimeoutMs(deadline);
  if (ms <= 0) throw new Error("timeout");
  const res = await fetchImpl(url, {
    headers: { "user-agent": userAgent, accept: "application/octet-stream" },
    signal: AbortSignal.timeout(ms),
  });
  if (!res.ok) throw new Error("http " + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (cache) await writeLidarCache(url, buf);
  return buf;
}

function readF64(mod, ptr, off) {
  const u = mod.HEAPU8;
  return Buffer.from(u.buffer, u.byteOffset + ptr + off, 8).readDoubleLE(0);
}

function gpsDay(gps) {
  if (!Number.isFinite(gps) || gps <= 0) return null;
  const epoch = Date.UTC(1980, 0, 6);
  const leap = 18;
  const candidates = [epoch + (gps + 1e9) * 1000 - leap * 1000, epoch + gps * 1000 - leap * 1000];
  for (let i = 0; i < candidates.length; i++) {
    const date = new Date(candidates[i]);
    const y = date.getUTCFullYear();
    if (y >= 2003 && y <= 2026) return date.toISOString().slice(0, 10);
  }
  return null;
}

let lazMod = null;
async function laz() {
  if (!lazMod) {
    const { createLazPerf } = require("laz-perf");
    lazMod = await createLazPerf();
  }
  return lazMod;
}

function decodeTile(mod, buf, onPoint, onGps) {
  const format = buf.readUInt8(104) & 63;
  const scale = [buf.readDoubleLE(131), buf.readDoubleLE(139), buf.readDoubleLE(147)];
  const off = [buf.readDoubleLE(155), buf.readDoubleLE(163), buf.readDoubleLE(171)];
  const laszip = new mod.LASZip();
  const dataPtr = mod._malloc(buf.length);
  mod.HEAPU8.set(buf, dataPtr);
  try {
    laszip.open(dataPtr, buf.length);
    const n = laszip.getCount();
    const plen = laszip.getPointLength();
    const pointPtr = mod._malloc(plen);
    const modern = format >= 6;
    const gpsOff = modern ? 22 : 20;
    const hasGps = format === 1 || format === 3 || format === 4 || format === 5 || modern;
    try {
      for (let i = 0; i < n; i++) {
        laszip.getPoint(pointPtr);
        const x = mod.HEAP32[pointPtr >> 2] * scale[0] + off[0];
        const y = mod.HEAP32[(pointPtr >> 2) + 1] * scale[1] + off[1];
        const z = mod.HEAP32[(pointPtr >> 2) + 2] * scale[2] + off[2];
        let cls;
        let ret;
        let nret;
        if (modern) {
          cls = mod.HEAPU8[pointPtr + 16];
          const flags = mod.HEAPU8[pointPtr + 14];
          ret = flags & 15;
          nret = (flags >> 4) & 15;
        } else {
          cls = mod.HEAPU8[pointPtr + 15] & 31;
          const flags = mod.HEAPU8[pointPtr + 14];
          ret = flags & 7;
          nret = (flags >> 3) & 7;
        }
        if (onGps && hasGps && i < 8) onGps(readF64(mod, pointPtr, gpsOff));
        onPoint(x, y, z, cls, ret, nret);
      }
    } finally {
      mod._free(pointPtr);
    }
    return n;
  } finally {
    laszip.delete();
    mod._free(dataPtr);
  }
}

/**
 * Rooftop units need about 1 return per m2 on a roof. A draw whose full read
 * is over the byte, point or tile caps is read a level or two shallower for
 * the canopy grid (Alpharetta's snapped frame: 3 m spacing), and roofs then
 * look sparse. This second read fetches only the deeper tiles that sit under
 * a building box and feeds them to the 1 m rooftop raster alone, so the
 * canopy grid and every other lidar use stay as they were. Its own caps keep
 * memory bounded: tiles are decoded one at a time and the raster only holds
 * cells under roofs.
 * boxesLL: [west, south, east, north] per building, degrees.
 */
const ROOF_READ_MAX_TILES = 200;
const ROOF_READ_MAX_POINTS = 8000000;
const ROOF_READ_MAX_MS = 25000;
const ROOF_READ_PAD_M = 4;

async function readRooftopTiles(grid, boxesLL, opts) {
  const out = { tiles: 0, points: 0, wanted: 0, skipped: "" };
  const rr = grid && grid.rooftopRead;
  if (!rr || !grid.fine || !Array.isArray(boxesLL) || !boxesLL.length) {
    out.skipped = "none";
    return out;
  }
  if (require("./host-memory").lowMemoryHost()) {
    out.skipped = "low-memory";
    return out;
  }
  const opt = opts || {};
  const maxTiles = opt.maxTiles > 0 ? opt.maxTiles : ROOF_READ_MAX_TILES;
  const maxPoints = opt.maxPoints > 0 ? opt.maxPoints : ROOF_READ_MAX_POINTS;
  const maxMs = opt.maxMs > 0 ? opt.maxMs : ROOF_READ_MAX_MS;
  const deadline = Date.now() + maxMs;
  const fetchImpl = opt.fetchImpl || rr.fetchImpl;
  const boxes = [];
  for (let i = 0; i < boxesLL.length; i++) {
    const b = boxesLL[i];
    if (!b || !(b[2] > b[0]) || !(b[3] > b[1])) continue;
    const a = mercator(b[0], b[1]);
    const c = mercator(b[2], b[3]);
    boxes.push([Math.min(a[0], c[0]) - ROOF_READ_PAD_M, Math.min(a[1], c[1]) - ROOF_READ_PAD_M, Math.max(a[0], c[0]) + ROOF_READ_PAD_M, Math.max(a[1], c[1]) + ROOF_READ_PAD_M]);
  }
  const want = [];
  for (let i = 0; i < rr.deeper.length; i++) {
    const n = rr.deeper[i];
    for (let k = 0; k < boxes.length; k++) {
      if (overlapsXY(n.box, boxes[k])) {
        want.push(n);
        break;
      }
    }
  }
  out.wanted = want.length;
  if (!want.length) {
    out.skipped = "no-tiles";
    return out;
  }
  // Shallow levels first so a cap leaves every roof some density.
  want.sort((a, b) => a.d - b.d || a.box[0] - b.box[0] || a.box[1] - b.box[1]);
  let mod = null;
  try {
    mod = await laz();
  } catch {
    out.skipped = "decoder";
    return out;
  }
  const next = { i: 0 };
  async function worker() {
    while (next.i < want.length) {
      if (out.tiles >= maxTiles || out.points >= maxPoints || Date.now() > deadline) return;
      const node = want[next.i++];
      const url = EPT_BUCKET + "/" + rr.project + "/ept-data/" + node.key + ".laz";
      let buf = null;
      try {
        buf = await getBuf(url, fetchImpl, deadline);
      } catch {
        buf = null;
      }
      if (!buf) continue;
      out.tiles++;
      try {
        out.points += decodeTile(mod, buf, (x, y, z, cls, ret, nret) => {
          if (cls === 7 || cls === 18 || !Number.isFinite(z)) return;
          fineIngest(grid.fine, x, y, z, cls, ret, nret);
        });
      } catch {
        // A bad tile does not fail the export.
      }
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(TILE_FETCH_CONCURRENCY, 4); i++) workers.push(worker());
  await Promise.all(workers);
  if (out.tiles < want.length) out.skipped = "capped";
  return out;
}

function spreadTiles(tiles) {
  const coarse = [];
  const fine = [];
  let maxD = 0;
  for (let i = 0; i < tiles.length; i++) if (tiles[i].d > maxD) maxD = tiles[i].d;
  for (let i = 0; i < tiles.length; i++) {
    if (tiles[i].d < maxD) coarse.push(tiles[i]);
    else fine.push(tiles[i]);
  }
  fine.sort((a, b) => a.x - b.x || a.y - b.y);
  const stride = Math.max(1, Math.ceil(Math.sqrt(fine.length)));
  const ordered = coarse.slice();
  for (let phase = 0; phase < stride; phase++) {
    for (let i = phase; i < fine.length; i += stride) ordered.push(fine[i]);
  }
  return ordered;
}

async function readProject(name, frame, caps, fetchImpl, deadline) {
  const ept = await getJson(EPT_BUCKET + "/" + name + "/ept.json", fetchImpl, deadline);
  const bounds = ept.bounds;
  const span = ept.span || 128;
  if (!bounds || bounds.length < 6) throw new Error("ept bounds");
  const sw = mercator(+frame.west, +frame.south);
  const ne = mercator(+frame.east, +frame.north);
  const query = [Math.min(sw[0], ne[0]), Math.min(sw[1], ne[1]), Math.max(sw[0], ne[0]), Math.max(sw[1], ne[1])];
  const conform = ept.boundsConforming || bounds;
  const cx = (query[0] + query[2]) / 2;
  const cy = (query[1] + query[3]) / 2;
  if (cx < conform[0] || cx > conform[3] || cy < conform[1] || cy > conform[4]) return null;
  const fullDepth = depthForSpacing(bounds, span, 0.5);
  const base = EPT_BUCKET + "/" + name + "/ept-hierarchy/";
  const loaded = new Map();
  async function load(key) {
    if (loaded.has(key)) return;
    loaded.set(key, await getJson(base + key + ".json", fetchImpl, deadline));
  }
  await load("0-0-0-0");
  let grew = true;
  let guard = 0;
  while (grew && guard++ < 40) {
    grew = false;
    const pending = [];
    const seen = new Set(loaded.keys());
    for (const data of loaded.values()) {
      const keys = Object.keys(data);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (data[key] !== -1 || seen.has(key)) continue;
        const d = +key.split("-")[0];
        if (d > fullDepth) continue;
        if (!overlapsXY(nodeBox(bounds, key), query)) continue;
        seen.add(key);
        pending.push(key);
      }
    }
    if (pending.length) {
      grew = true;
      const n = Math.max(1, Math.min(TILE_FETCH_CONCURRENCY, pending.length));
      let cursor = 0;
      async function worker() {
        while (cursor < pending.length) {
          const key = pending[cursor++];
          await load(key);
        }
      }
      const workers = [];
      for (let i = 0; i < n; i++) workers.push(worker());
      await Promise.all(workers);
    }
  }
  const nodes = [];
  for (const data of loaded.values()) {
    const keys = Object.keys(data);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const count = data[key];
      if (!(count > 0)) continue;
      const box = nodeBox(bounds, key);
      if (box[6] > fullDepth) continue;
      if (!overlapsXY(box, query)) continue;
      nodes.push({ key, count, d: box[6], x: +key.split("-")[1], y: +key.split("-")[2] });
    }
  }
  if (!nodes.length) return null;
  const sx = bounds[3] - bounds[0];
  function cum(depth) {
    let points = 0;
    let tiles = 0;
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].d > depth) continue;
      points += nodes[i].count;
      tiles++;
    }
    return { points, tiles, bytes: points * BYTES_PER_POINT, spacing: sx / 2 ** depth / span };
  }
  let downloadDepth = 0;
  for (let d = 0; d <= fullDepth; d++) {
    const stat = cum(d);
    const fits = stat.tiles <= caps.maxTiles && stat.points <= caps.maxPoints && stat.bytes <= caps.maxBytes;
    if (!fits) break;
    downloadDepth = d;
    if (stat.spacing <= 1) break;
  }
  const full = cum(fullDepth);
  const chosen = nodes.filter((n) => n.d <= downloadDepth);
  // Nodes the byte, point and tile caps left out. Rooftop units read the ones
  // under buildings later, into their own raster (readRooftopTiles).
  const deeper = nodes.filter((n) => n.d > downloadDepth).map((n) => ({ key: n.key, count: n.count, d: n.d, box: nodeBox(bounds, n.key) }));
  return {
    name,
    ept,
    nodes: spreadTiles(chosen),
    spacingM: cum(downloadDepth).spacing,
    fullSpacingM: full.spacing,
    fullPoints: full.points,
    fullBytes: full.bytes,
    capped: downloadDepth < fullDepth && full.spacing < cum(downloadDepth).spacing,
    deeper,
  };
}

const NEED_POINTS_PER_KM2 = 400000;
const MAX_SURVEYS_TRIED = 6;

async function fetchUsgsLidar(frame, opts) {
  const { timeSpan } = require("./stage-clock");
  return timeSpan("lidar", () => fetchUsgsLidarWork(frame, opts));
}

async function fetchUsgsLidarWork(frame, opts) {
  const opt = opts || {};
  const fetchImpl = opt.fetchImpl || fetch;
  const started = Date.now();
  const lowMemoryCap = !(opt.maxBytes > 0) && require("./host-memory").lowMemoryHost();
  const caps = {
    maxPoints: opt.maxPoints > 0 ? opt.maxPoints : MAX_POINTS,
    maxBytes: opt.maxBytes > 0 ? opt.maxBytes : lowMemoryCap ? LOW_MEMORY_MAX_BYTES : MAX_BYTES,
    maxTiles: opt.maxTiles > 0 ? opt.maxTiles : MAX_TILES,
    maxMs: opt.maxMs > 0 ? opt.maxMs : MAX_MS,
  };
  const km2 = km2Of(frame);
  const ranked = rankProjects(frame, opt.index || null);
  if (!ranked.length) {
    return {
      skipped: "outside-3dep",
      warning: outsideNote(frame),
      km2,
      frame,
    };
  }
  let plan = null;
  const tried = [];
  // A survey that only clips the edge of the draw is a few thousand points.
  // Enough for the draw is about 0.4 points per m2; short of that the next
  // survey over the draw is read and the fullest one wins.
  const need = Math.max(5000, Math.min(80000, Math.round((km2 > 0 ? km2 : 0.1) * NEED_POINTS_PER_KM2)));
  for (let i = 0; i < ranked.length && i < MAX_SURVEYS_TRIED; i++) {
    // The two newest surveys over the draw are always read, so the clock
    // cannot change which survey a draw gets between runs.
    if (i >= 2 && Date.now() - started > caps.maxMs) break;
    const name = ranked[i][0];
    tried.push(name);
    // A transient fetch error retries the same survey once, so one slow
    // response does not swap the survey and change the trees between runs.
    let candidate = null;
    for (let attempt = 0; attempt < 2 && !candidate; attempt++) {
      try {
        candidate = await readProject(name, frame, caps, fetchImpl, started + caps.maxMs);
        if (!candidate) break;
      } catch {
        candidate = null;
      }
    }
    try {
      if (!candidate || !candidate.nodes.length) continue;
      if (!plan || candidate.fullPoints > plan.fullPoints) plan = candidate;
      if (candidate.fullPoints >= need) break;
    } catch {
      // The next project in the draw may still have a cloud.
    }
  }
  if (!plan) {
    return {
      skipped: "no-points",
      warning: "USGS lidar has no points for this draw" + (tried.length ? " (" + tried.join(", ") + ")" : "") + ".",
      km2,
      tried,
      frame,
    };
  }
  const project = plan.name;
  const southWest = mercator(+frame.west, +frame.south);
  const northEast = mercator(+frame.east, +frame.north);
  const grid = gridFromPoints([], frame, { spacingM: plan.spacingM });
  // Rooftop units (dev hosts): a 1 m first-return raster beside the grid.
  if (exportMode.isRooftopUnits() && !lowMemoryCap) {
    grid.fine = makeFineRaster(frame, grid.originX, grid.originY);
    if (plan.deeper && plan.deeper.length) {
      // Not enumerable and not copied: only readRooftopTiles looks at it.
      Object.defineProperty(grid, "rooftopRead", {
        value: { project, deeper: plan.deeper, fetchImpl, spacingM: plan.spacingM },
        enumerable: false,
        writable: true,
      });
    }
  }
  let points = 0;
  let bytes = 0;
  let tiles = 0;
  let collected = null;
  let mod = null;
  try {
    mod = await laz();
  } catch {
    return {
      skipped: "decoder",
      warning: "USGS lidar omitted: the point decoder is not available. Building heights are unchanged.",
      km2,
      project,
      frame,
    };
  }
  const deadline = started + caps.maxMs;
  let partial = false;
  let cursor = 0;
  let fetchMisses = 0;
  const inflight = [];
  function pumpTiles() {
    while (
      inflight.length < TILE_FETCH_CONCURRENCY &&
      cursor < plan.nodes.length &&
      Date.now() < deadline &&
      bytes < caps.maxBytes &&
      points < caps.maxPoints &&
      tiles < caps.maxTiles
    ) {
      const node = plan.nodes[cursor++];
      const url = EPT_BUCKET + "/" + project + "/ept-data/" + node.key + ".laz";
      inflight.push(
        getBuf(url, fetchImpl, deadline)
          .then((buf) => ({ buf }))
          .catch(() => ({ buf: null }))
      );
    }
  }
  while (true) {
    pumpTiles();
    if (!inflight.length) {
      if (cursor < plan.nodes.length || fetchMisses) partial = true;
      break;
    }
    const got = await inflight.shift();
    if (!got || !got.buf) {
      fetchMisses++;
      if (Date.now() > deadline && cursor < plan.nodes.length) partial = true;
      continue;
    }
    if (Date.now() > deadline || bytes >= caps.maxBytes || points >= caps.maxPoints || tiles >= caps.maxTiles) {
      partial = true;
      break;
    }
    bytes += got.buf.length;
    tiles++;
    try {
      points += decodeTile(
        mod,
        got.buf,
        (x, y, z, cls, ret, nret) => {
          ingestPoint(
            grid,
            x,
            y,
            z,
            cls,
            ret,
            nret,
            Math.max(southWest[0], northEast[0]),
            Math.max(southWest[1], northEast[1])
          );
        },
        (gps) => {
          const day = gpsDay(gps);
          if (day && (!collected || day < collected)) collected = day;
        }
      );
    } catch {
      // A bad tile does not fail the export.
    }
  }
  const ms = Date.now() - started;
  const result = {
    skipped: null,
    project,
    collected,
    spacingM: plan.spacingM,
    fullSpacingM: plan.fullSpacingM,
    fullPoints: plan.fullPoints,
    fullBytes: plan.fullBytes,
    capped: plan.capped,
    partial,
    points,
    bytes,
    tiles,
    ms,
    km2,
    counts: grid.counts,
    grid,
    tried,
    frame,
  };
  if (lowMemoryCap) result.lowMemoryCap = true;
  // A newer survey can rank first from a wide project bbox while none of
  // its points land in the draw (Lancaster: 2016 VT river, kept 0). Try
  // the next survey instead of fusing an empty grid and skipping lidar
  // canopy.
  if (grid.kept < 500) {
    const rest = ranked.filter((row) => tried.indexOf(row[0]) < 0);
    const remain = caps.maxMs - (Date.now() - started);
    if (rest.length && remain > 1000) {
      try {
        const again = await fetchUsgsLidarWork(
          frame,
          Object.assign({}, opt, { index: rest, maxMs: remain })
        );
        if (again && !again.skipped && again.grid && again.grid.kept > grid.kept) {
          again.tried = tried.concat(again.tried || []);
          return again;
        }
      } catch {
        // Keep the first survey's empty grid below.
      }
    }
  }
  return result;
}


/**
 * A background export starts the lidar read beside the JPEG and footprints.
 * The 45 s cap then runs down on a busy event loop, so the cloud is often
 * marked partial with only a slice of the points. Retry once after that
 * other work has settled, with a fresh cap, and keep the fuller read.
 */
async function finishPartialLidar(lidar, frame, opts) {
  if (!lidar || lidar.skipped || !lidar.partial || !frame) return lidar;
  const fetchImpl = opts && opts.fetchLidar ? opts.fetchLidar : fetchUsgsLidar;
  let again;
  try {
    again = await fetchImpl(frame, opts);
  } catch {
    return lidar;
  }
  if (again && !again.skipped && (again.points || 0) > (lidar.points || 0)) return again;
  return lidar;
}

module.exports = {
  readRooftopTiles,
  cellCenter,
  HEIGHT_SOURCE,
  EPT_BUCKET,
  MAX_POINTS,
  MAX_BYTES,
  LOW_MEMORY_MAX_BYTES,
  MAX_TILES,
  MAX_MS,
  TILE_FETCH_MS,
  TILE_FETCH_CONCURRENCY,
  LIDAR_CACHE_MAX_BYTES,
  LIDAR_CACHE_TTL_MS,
  getBuf,
  getJson,
  setLidarCacheDir,
  setLidarCacheLimits,
  pruneLidarCache,
  fetchTimeoutMs,
  projectYear,
  rankProjects,
  inQuebec,
  outsideNote,
  gridFromPoints,
  canopyCellM,
  canopyRaster,
  groundAt,
  unmercator,
  applyLidarSample,
  checkSourceHeights,
  raiseShortHeights,
  ringCellCounts,
  ringAreaM2,
  raisedHeightForRing,
  storageYards,
  traceComponent,
  heightForRing,
  lidarStatusLine,
  lidarNote,
  fetchUsgsLidar,
  finishPartialLidar,
  gpsDay,
  mercator,
  km2Of,
};
