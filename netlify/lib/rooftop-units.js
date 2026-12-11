"use strict";

/**
 * Rooftop units from the lidar (dev hosts).
 *
 * A flat commercial roof carries HVAC cabinets, fan housings, small
 * penthouses and equipment pads. A US 3DEP survey at about 2 points per m2 or
 * better sees the larger ones as a compact patch of first returns 1 to 6 m
 * above the roof around them. Each one found becomes a short metal box lifted
 * onto the exported roof it sits on ("Rooftop unit 3.1 @ 19.6").
 *
 * Precision over recall:
 *  - Only first returns that are building class 6, or unclassified single
 *    returns, are read. A cell with any vegetation first return is left out,
 *    so a crown over the roof edge is not a unit.
 *  - The roof must be read densely enough (about 1 return per m2 over most of
 *    the roof) and be mostly one flat plane locally (a pitched roof is not
 *    read at all).
 *  - A unit is 3 to 80 m2, at least 1 m above the roof, at least 2 m in from
 *    the outline, and roof-level all around it. A raised roof section along
 *    an edge or a step between roof levels fails that ring test.
 *
 * The roof reference is local: the 40th percentile of each 5 m block, then the
 * median of the blocks within 12 m, so a gentle slope or a second roof level
 * well away from the unit does not lift or bury it.
 */

const FINE_TILE = 32;
const FINE_TILE_CELLS = FINE_TILE * FINE_TILE;
/** About 4 M one-metre cells, 44 MB at most. Past that, new ground is not read. */
const FINE_MAX_TILES = 4000;
/** A roof is read from class 6 only when at least this share of its hard returns is class 6. */
const CLASS6_SHARE = 0.3;
/**
 * Tree shade or a raised roof corner: a cell within 2 m of a unit whose highest
 * vegetation return is at least 1 m above the roof. The 2019 GA survey classes
 * some returns on the equipment itself as high vegetation (about 5%), so only
 * cells with no hard return count. A unit is rejected at SHADE_MIN_CELLS such
 * cells; scattered single cells are common beside real units.
 */
const SEAM_CELLS = 5;
const SEAM_BELOW_M = 1;
/** Roof-level returns beyond the outline within SEAM_CELLS of a box: a seam or a wrong outline. */
const SEAM_MIN_CELLS = 6;
/**
 * A string of small elongated boxes of one height along a line (a pipe run,
 * a roof seam or a parapet joint seen as bumps): three or more are dropped.
 */
const STRING_MIN = 3;
const STRING_MAX_CELLS = 20;
const STRING_MIN_ASPECT = 1.4;
const STRING_HEIGHT_TOL_M = 0.4;
const STRING_LINE_TOL_M = 1;
const STRING_ANGLE_DEG = 25;
const STRING_MIN_SPAN_M = 8;
const SHADE_CELLS = 2;
const SHADE_MIN_CELLS = 6;
/** A box whose cells fill less of its rectangle than this is a sprawl, not one unit. */
const MIN_FILL = 0.45;
const MERCATOR_R = 20037508.342789244;

const MIN_ROOF_M2 = 400;
const MAX_ROOF_CELLS = 400000;
const EDGE_CELLS = 2;
const BLOCK = 5;
const BLOCK_REACH = 2;
const BLOCK_MIN_SAMPLES = 8;
const REF_MIN_BLOCKS = 3;
const ROOF_TOL_M = 0.4;
const FLAT_MIN = 0.6;
const COVER_MIN = 0.5;
const DENSITY_MIN = 1.0;
const MIN_UNIT_M = 1.0;
const MAX_UNIT_M = 6;
const UNIT_TOP_CAP_M = 5;
const MIN_UNIT_CELLS = 3;
const MAX_UNIT_CELLS = 160;
const MIN_UNIT_POINTS = 6;
const RING_CELLS = 2;
const RING_OUTSIDE_MAX = 0.1;
const RING_SEEN_MIN = 0.5;
const RING_ROOF_TOL_M = 0.5;
const RING_ROOF_MIN = 0.6;
const FRAGMENT_CELLS = 6;
const FRAGMENT_GAP_CELLS = 2;
/** Most units an export draws. They rank after every tree, pole and wall. */
const MAX_UNITS = 400;

function groundScale(lat) {
  return Math.cos((lat * Math.PI) / 180);
}

function mercator(lon, lat) {
  const x = (lon * MERCATOR_R) / 180;
  const y = (Math.log(Math.tan(((90 + lat) * Math.PI) / 360)) / (Math.PI / 180)) * (MERCATOR_R / 180);
  return [x, y];
}

function unmercator(x, y) {
  const lon = (x / MERCATOR_R) * 180;
  const lat = (Math.atan(Math.exp((y / MERCATOR_R) * Math.PI)) * 360) / Math.PI - 90;
  return [lon, lat];
}

/** One-metre first-return raster over the frame, filled while the lidar decodes. */
function makeFineRaster(frame, originX, originY, opts) {
  const lat = ((+frame.south) + (+frame.north)) / 2;
  const scale = groundScale(lat);
  if (!(scale > 0.05)) return null;
  return {
    originX,
    originY,
    cell: 1 / scale,
    tiles: new Map(),
    maxTiles: opts && opts.maxTiles > 0 ? opts.maxTiles : FINE_MAX_TILES,
    full: false,
    points: 0,
  };
}

function tileFor(fine, tx, ty, make) {
  const key = tx * 1048576 + ty;
  let t = fine.tiles.get(key);
  if (t || !make) return t || null;
  if (fine.tiles.size >= fine.maxTiles) {
    fine.full = true;
    return null;
  }
  const z = new Float32Array(FINE_TILE_CELLS);
  z.fill(NaN);
  const z6 = new Float32Array(FINE_TILE_CELLS);
  z6.fill(NaN);
  const vz = new Float32Array(FINE_TILE_CELLS);
  vz.fill(NaN);
  t = { z, z6, vz, n: new Uint8Array(FINE_TILE_CELLS), n6: new Uint8Array(FINE_TILE_CELLS), veg: new Uint8Array(FINE_TILE_CELLS) };
  fine.tiles.set(key, t);
  return t;
}

/**
 * One decoded point. Building class 6, or an unclassified single return, is a
 * hard surface. Vegetation first returns only mark the cell.
 */
function fineIngest(fine, x, y, z, cls, ret, nret) {
  if (!fine || ret !== 1) return;
  const veg = cls === 3 || cls === 4 || cls === 5;
  const hard = cls === 6 || ((cls === 0 || cls === 1) && nret === 1);
  if (!veg && !hard) return;
  const ix = Math.floor((x - fine.originX) / fine.cell);
  const iy = Math.floor((y - fine.originY) / fine.cell);
  if (ix < 0 || iy < 0) return;
  const tx = Math.floor(ix / FINE_TILE);
  const ty = Math.floor(iy / FINE_TILE);
  const t = tileFor(fine, tx, ty, hard);
  if (!t) return;
  const idx = (iy - ty * FINE_TILE) * FINE_TILE + (ix - tx * FINE_TILE);
  if (veg) {
    if (t.veg[idx] < 255) t.veg[idx]++;
    if (!(z <= t.vz[idx])) t.vz[idx] = z;
    return;
  }
  if (cls === 6) {
    if (t.n6[idx] < 255) t.n6[idx]++;
    if (!(z <= t.z6[idx])) t.z6[idx] = z;
    fine.points++;
    return;
  }
  if (t.n[idx] < 255) t.n[idx]++;
  if (!(z <= t.z[idx])) t.z[idx] = z;
  fine.points++;
}

function fineCell(fine, ix, iy) {
  if (ix < 0 || iy < 0) return null;
  const tx = Math.floor(ix / FINE_TILE);
  const ty = Math.floor(iy / FINE_TILE);
  const t = tileFor(fine, tx, ty, false);
  if (!t) return null;
  const idx = (iy - ty * FINE_TILE) * FINE_TILE + (ix - tx * FINE_TILE);
  return { z: t.z[idx], n: t.n[idx], z6: t.z6[idx], n6: t.n6[idx], veg: t.veg[idx], vz: t.vz[idx] };
}

function percentileOf(arr, p) {
  if (!arr.length) return NaN;
  const s = Float64Array.from(arr).sort();
  const at = Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))));
  return s[at];
}

function closeRing(ring) {
  if (!ring || ring.length < 3) return null;
  const a = ring[0];
  const b = ring[ring.length - 1];
  if (a[0] === b[0] && a[1] === b[1]) return ring;
  return ring.concat([a]);
}

/** Row-scan fill of a mercator ring on the cell lattice. */
function insideMask(ringXY, x0, y0, nx, ny, cell) {
  const mask = new Uint8Array(nx * ny);
  for (let r = 0; r < ny; r++) {
    const cy = y0 + (r + 0.5) * cell;
    const xs = [];
    for (let i = 0, j = ringXY.length - 1; i < ringXY.length; j = i++) {
      const a = ringXY[i];
      const b = ringXY[j];
      if ((a[1] > cy) !== (b[1] > cy)) xs.push(a[0] + ((cy - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil((xs[k] - x0) / cell - 0.5));
      const c1 = Math.min(nx - 1, Math.floor((xs[k + 1] - x0) / cell - 0.5));
      for (let c = c0; c <= c1; c++) mask[r * nx + c] = 1;
    }
  }
  return mask;
}

function erode4(mask, nx, ny, times) {
  let cur = mask;
  for (let t = 0; t < times; t++) {
    const next = new Uint8Array(nx * ny);
    for (let r = 1; r < ny - 1; r++) {
      for (let c = 1; c < nx - 1; c++) {
        const i = r * nx + c;
        if (cur[i] && cur[i - 1] && cur[i + 1] && cur[i - nx] && cur[i + nx]) next[i] = 1;
      }
    }
    cur = next;
  }
  return cur;
}

/** Longest edge direction of the outline, so boxes square up with the roof. */
function roofAngle(ringXY) {
  let best = 0;
  let angle = 0;
  for (let i = 1; i < ringXY.length; i++) {
    const dx = ringXY[i][0] - ringXY[i - 1][0];
    const dy = ringXY[i][1] - ringXY[i - 1][1];
    const len = dx * dx + dy * dy;
    if (len > best) {
      best = len;
      angle = Math.atan2(dy, dx);
    }
  }
  return angle;
}

/** Cells within SHADE_CELLS of the unit box that hold a canopy return at unit height. */
function vegNearUnit(fine, u) {
  const [r0, r1, c0, c1] = u.bounds;
  const [ix0, iy0, nx, ny] = u.lattice;
  const roofRef = u.roofRef;
  const unitTop = roofRef + u.heightM;
  let cells = 0;
  let high = 0;
  // Trees beside the building sit outside the roof's bounding box, so the
  // search reads the raster directly rather than the roof lattice.
  for (let r = r0 - SHADE_CELLS; r <= r1 + SHADE_CELLS; r++) {
    for (let c = c0 - SHADE_CELLS; c <= c1 + SHADE_CELLS; c++) {
      const got = fineCell(fine, ix0 + c, iy0 + r);
      if (!got || !got.veg || !(got.vz === got.vz) || !(roofRef === roofRef)) continue;
      if (got.vz < roofRef + 1) continue;
      if (got.vz > unitTop + 0.5) high++;
      // A vegetation return in a cell that also has a hard return is the
      // equipment itself misclassified (the 2019 GA survey does this); a
      // cell that is vegetation only is canopy.
      if (got.n6 > 0 || got.n > 0) continue;
      cells++;
    }
  }
  return { cells, high };
}

/**
 * Roof seam or a wrong outline: hard returns at roof height (within 1 m below
 * it, or above) just beyond the outline, within SEAM_CELLS of the box. A real
 * roof edge drops to the ground or to a lower roof.
 */
function roofBeyondOutline(fine, u) {
  const [r0, r1, c0, c1] = u.bounds;
  const [ix0, iy0, nx, ny] = u.lattice;
  if (!(u.roofRef === u.roofRef)) return 0;
  let n = 0;
  for (let r = r0 - SEAM_CELLS; r <= r1 + SEAM_CELLS; r++) {
    for (let c = c0 - SEAM_CELLS; c <= c1 + SEAM_CELLS; c++) {
      if (r >= 0 && c >= 0 && r < ny && c < nx && u.inside[r * nx + c]) continue;
      const got = fineCell(fine, ix0 + c, iy0 + r);
      if (!got || got.veg) continue;
      const gz = Math.max(got.n6 > 0 && got.z6 === got.z6 ? got.z6 : -Infinity, got.n > 0 && got.z === got.z ? got.z : -Infinity);
      if (Number.isFinite(gz) && gz >= u.roofRef - SEAM_BELOW_M) n++;
    }
  }
  return n;
}

function ringCenterAxis(u) {
  const r = u.ring;
  let cx = 0;
  let cy = 0;
  const n = r.length - 1;
  for (let i = 0; i < n; i++) {
    cx += r[i][0];
    cy += r[i][1];
  }
  cx /= n;
  cy /= n;
  const mx = 111320 * Math.cos((cy * Math.PI) / 180);
  let best = 0;
  let ang = 0;
  for (let i = 0; i < n; i++) {
    const dx = (r[i + 1][0] - r[i][0]) * mx;
    const dy = (r[i + 1][1] - r[i][1]) * 110540;
    const len = Math.hypot(dx, dy);
    if (len > best) {
      best = len;
      ang = Math.atan2(dy, dx);
    }
  }
  return { x: cx * mx, y: cy * 110540, ang };
}

/** Indexes of units that sit in a string (see STRING_MIN). */
function stringMembers(units) {
  const cand = [];
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (u.areaM2 > STRING_MAX_CELLS) continue;
    const asp = Math.max(u.sides[0], u.sides[1]) / Math.max(0.1, Math.min(u.sides[0], u.sides[1]));
    if (asp < STRING_MIN_ASPECT) continue;
    cand.push({ i, h: u.heightM, c: ringCenterAxis(u) });
  }
  const drop = new Set();
  const tolA = (STRING_ANGLE_DEG * Math.PI) / 180;
  for (let a = 0; a < cand.length; a++) {
    for (let b = a + 1; b < cand.length; b++) {
      const dx = cand[b].c.x - cand[a].c.x;
      const dy = cand[b].c.y - cand[a].c.y;
      const len = Math.hypot(dx, dy);
      if (len < 1) continue;
      const la = Math.atan2(dy, dx);
      const mem = [];
      let lo = Infinity;
      let hi = -Infinity;
      for (let k = 0; k < cand.length; k++) {
        if (Math.abs(cand[k].h - cand[a].h) > STRING_HEIGHT_TOL_M) continue;
        const px = cand[k].c.x - cand[a].c.x;
        const py = cand[k].c.y - cand[a].c.y;
        const along = (px * dx + py * dy) / len;
        const perp = Math.abs(px * dy - py * dx) / len;
        if (perp > STRING_LINE_TOL_M) continue;
        let d = Math.abs(cand[k].c.ang - la) % Math.PI;
        if (d > Math.PI / 2) d = Math.PI - d;
        if (d > tolA) continue;
        mem.push(cand[k].i);
        if (along < lo) lo = along;
        if (along > hi) hi = along;
      }
      if (mem.length >= STRING_MIN && hi - lo >= STRING_MIN_SPAN_M) for (const m of mem) drop.add(m);
    }
  }
  return drop;
}

function unitBox(cells, nx, x0, y0, cell, angle) {
  const ca = Math.cos(angle);
  const sa = Math.sin(angle);
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let k = 0; k < cells.length; k++) {
    const r = Math.floor(cells[k] / nx);
    const c = cells[k] - r * nx;
    const x = x0 + (c + 0.5) * cell;
    const y = y0 + (r + 0.5) * cell;
    const u = x * ca + y * sa;
    const v = -x * sa + y * ca;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const h = cell / 2;
  minU -= h;
  maxU += h;
  minV -= h;
  maxV += h;
  const corners = [
    [minU, minV],
    [maxU, minV],
    [maxU, maxV],
    [minU, maxV],
  ];
  const ring = corners.map(([u, v]) => unmercator(u * ca - v * sa, u * sa + v * ca));
  ring.push(ring[0]);
  return { ring, sideU: maxU - minU, sideV: maxV - minV };
}

/**
 * Units on one roof outline (lon/lat ring). Returns [] when the roof is not
 * read densely enough, is not flat, or is too small.
 */
function unitsOnRoof(fine, ringLL, stats) {
  const ring = closeRing(ringLL);
  if (!ring || ring.length < 4) return [];
  const xy = ring.map((p) => mercator(+p[0], +p[1]));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let area = 0;
  for (let i = 0; i < xy.length; i++) {
    if (xy[i][0] < minX) minX = xy[i][0];
    if (xy[i][1] < minY) minY = xy[i][1];
    if (xy[i][0] > maxX) maxX = xy[i][0];
    if (xy[i][1] > maxY) maxY = xy[i][1];
    if (i) area += xy[i - 1][0] * xy[i][1] - xy[i][0] * xy[i - 1][1];
  }
  const cell = fine.cell;
  const m2 = Math.abs(area) / 2 / (cell * cell);
  if (!(m2 >= MIN_ROOF_M2)) return [];
  const ix0 = Math.floor((minX - fine.originX) / cell);
  const iy0 = Math.floor((minY - fine.originY) / cell);
  const ix1 = Math.floor((maxX - fine.originX) / cell);
  const iy1 = Math.floor((maxY - fine.originY) / cell);
  const nx = ix1 - ix0 + 1;
  const ny = iy1 - iy0 + 1;
  if (nx < 8 || ny < 8 || nx * ny > MAX_ROOF_CELLS) return [];
  const x0 = fine.originX + ix0 * cell;
  const y0 = fine.originY + iy0 * cell;
  const inside = insideMask(xy, x0, y0, nx, ny, cell);
  const core = erode4(inside, nx, ny, EDGE_CELLS);
  const N = nx * ny;
  const z = new Float32Array(N);
  z.fill(NaN);
  const cnt = new Uint8Array(N);
  let n6 = 0;
  let n1 = 0;
  for (let r = 0; r < ny; r++) {
    for (let c = 0; c < nx; c++) {
      if (!inside[r * nx + c]) continue;
      const got = fineCell(fine, ix0 + c, iy0 + r);
      if (!got) continue;
      n6 += got.n6;
      n1 += got.n;
    }
  }
  // A survey that classifies buildings is read from class 6 only, so a
  // leaf-off branch left unclassified over the roof is not a unit.
  const only6 = n6 + n1 > 0 && n6 >= CLASS6_SHARE * (n6 + n1);
  let coreCells = 0;
  let coreSeen = 0;
  let corePts = 0;
  for (let r = 0; r < ny; r++) {
    for (let c = 0; c < nx; c++) {
      const i = r * nx + c;
      if (!inside[i]) continue;
      const got = fineCell(fine, ix0 + c, iy0 + r);
      if (core[i]) coreCells++;
      if (!got || got.veg) continue;
      const gz = only6 ? got.z6 : Math.max(got.z6 === got.z6 ? got.z6 : -Infinity, got.z === got.z ? got.z : -Infinity);
      const gn = only6 ? got.n6 : got.n6 + got.n;
      if (!(gn > 0) || !Number.isFinite(gz)) continue;
      z[i] = gz;
      cnt[i] = Math.min(255, gn);
      if (core[i]) {
        coreSeen++;
        corePts += gn;
      }
    }
  }
  if (!coreCells || coreSeen < COVER_MIN * coreCells || corePts < DENSITY_MIN * coreCells) {
    if (stats) stats.sparse++;
    return [];
  }
  // Block 40th percentiles, then the median of nearby blocks.
  const bx = Math.ceil(nx / BLOCK);
  const by = Math.ceil(ny / BLOCK);
  const block = new Float32Array(bx * by);
  block.fill(NaN);
  for (let br = 0; br < by; br++) {
    for (let bc = 0; bc < bx; bc++) {
      const vals = [];
      for (let r = br * BLOCK; r < Math.min(ny, (br + 1) * BLOCK); r++) {
        for (let c = bc * BLOCK; c < Math.min(nx, (bc + 1) * BLOCK); c++) {
          const v = z[r * nx + c];
          if (v === v) vals.push(v);
        }
      }
      if (vals.length >= BLOCK_MIN_SAMPLES) block[br * bx + bc] = percentileOf(vals, 0.4);
    }
  }
  const blockRef = new Float32Array(bx * by);
  blockRef.fill(NaN);
  for (let br = 0; br < by; br++) {
    for (let bc = 0; bc < bx; bc++) {
      const vals = [];
      for (let r = Math.max(0, br - BLOCK_REACH); r <= Math.min(by - 1, br + BLOCK_REACH); r++) {
        for (let c = Math.max(0, bc - BLOCK_REACH); c <= Math.min(bx - 1, bc + BLOCK_REACH); c++) {
          const v = block[r * bx + c];
          if (v === v) vals.push(v);
        }
      }
      if (vals.length >= REF_MIN_BLOCKS) blockRef[br * bx + bc] = percentileOf(vals, 0.5);
    }
  }
  const res = new Float32Array(N);
  res.fill(NaN);
  let flatN = 0;
  let validCore = 0;
  for (let r = 0; r < ny; r++) {
    for (let c = 0; c < nx; c++) {
      const i = r * nx + c;
      const v = z[i];
      if (!(v === v)) continue;
      const ref = blockRef[Math.floor(r / BLOCK) * bx + Math.floor(c / BLOCK)];
      if (!(ref === ref)) continue;
      res[i] = v - ref;
      if (core[i]) {
        validCore++;
        if (Math.abs(res[i]) <= ROOF_TOL_M) flatN++;
      }
    }
  }
  if (!validCore || flatN < FLAT_MIN * validCore) {
    if (stats) stats.notFlat++;
    return [];
  }
  if (stats) stats.roofs++;
  const cand = new Uint8Array(N);
  for (let i = 0; i < N; i++) if (core[i] && res[i] >= MIN_UNIT_M && res[i] <= MAX_UNIT_M) cand[i] = 1;
  const label = new Int32Array(N);
  const angle = roofAngle(xy);
  const found = [];
  let next = 0;
  for (let s = 0; s < N; s++) {
    if (!cand[s] || label[s]) continue;
    next++;
    const cells = [s];
    label[s] = next;
    for (let q = 0; q < cells.length; q++) {
      const r = Math.floor(cells[q] / nx);
      const c = cells[q] - r * nx;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const rr = r + dr;
          const cc = c + dc;
          if (rr < 0 || cc < 0 || rr >= ny || cc >= nx) continue;
          const j = rr * nx + cc;
          if (cand[j] && !label[j]) {
            label[j] = next;
            cells.push(j);
          }
        }
      }
    }
    if (cells.length < MIN_UNIT_CELLS || cells.length > MAX_UNIT_CELLS) continue;
    let pts = 0;
    let r0 = ny;
    let r1 = -1;
    let c0 = nx;
    let c1 = -1;
    const hs = [];
    for (let k = 0; k < cells.length; k++) {
      pts += cnt[cells[k]];
      hs.push(res[cells[k]]);
      const r = Math.floor(cells[k] / nx);
      const c = cells[k] - r * nx;
      if (r < r0) r0 = r;
      if (r > r1) r1 = r;
      if (c < c0) c0 = c;
      if (c > c1) c1 = c;
    }
    if (pts < MIN_UNIT_POINTS) continue;
    // Roof level all around: the 2-cell ring must stay inside the roof core,
    // be read, and mostly sit on the roof plane.
    let ringN = 0;
    let ringOut = 0;
    let ringSeen = 0;
    let ringRoof = 0;
    for (let r = r0 - RING_CELLS; r <= r1 + RING_CELLS; r++) {
      for (let c = c0 - RING_CELLS; c <= c1 + RING_CELLS; c++) {
        if (r < 0 || c < 0 || r >= ny || c >= nx) {
          ringN++;
          ringOut++;
          continue;
        }
        const j = r * nx + c;
        if (label[j] === next) continue;
        let near = false;
        for (let dr = -RING_CELLS; dr <= RING_CELLS && !near; dr++) {
          for (let dc = -RING_CELLS; dc <= RING_CELLS && !near; dc++) {
            const rr = r + dr;
            const cc = c + dc;
            if (rr < 0 || cc < 0 || rr >= ny || cc >= nx) continue;
            if (label[rr * nx + cc] === next) near = true;
          }
        }
        if (!near) continue;
        ringN++;
        if (!core[j]) ringOut++;
        const v = res[j];
        if (v === v) {
          ringSeen++;
          if (Math.abs(v) <= RING_ROOF_TOL_M) ringRoof++;
        }
      }
    }
    if (!ringN || ringOut > RING_OUTSIDE_MAX * ringN) continue;
    if (ringSeen < RING_SEEN_MIN * ringN || ringRoof < RING_ROOF_MIN * ringSeen) continue;
    const ringRefs = [];
    for (let r = Math.max(0, r0 - RING_CELLS); r <= Math.min(ny - 1, r1 + RING_CELLS); r++) {
      for (let c = Math.max(0, c0 - RING_CELLS); c <= Math.min(nx - 1, c1 + RING_CELLS); c++) {
        const j = r * nx + c;
        if (label[j] === next || !core[j]) continue;
        if (res[j] === res[j] && Math.abs(res[j]) <= RING_ROOF_TOL_M) ringRefs.push(z[j]);
      }
    }
    const roofRef = ringRefs.length ? percentileOf(ringRefs, 0.5) : NaN;
    const h = Math.min(UNIT_TOP_CAP_M, Math.round(percentileOf(hs, 0.9) * 10) / 10);
    if (!(h >= MIN_UNIT_M)) continue;
    const box = unitBox(cells, nx, x0, y0, cell, angle);
    const fill = (cells.length * cell * cell) / Math.max(1e-9, box.sideU * box.sideV);
    if (fill < MIN_FILL) continue;
    found.push({
      ring: box.ring,
      heightM: h,
      areaM2: cells.length,
      points: pts,
      bounds: [r0, r1, c0, c1],
      lattice: [ix0, iy0, nx, ny],
      inside,
      roofRef,
      sides: [Math.round(box.sideU / cell * 10) / 10, Math.round(box.sideV / cell * 10) / 10],
    });
  }
  // A small piece beside a larger unit is part of the same equipment.
  const keep = [];
  for (let i = 0; i < found.length; i++) {
    const a = found[i];
    let piece = false;
    if (a.areaM2 < FRAGMENT_CELLS) {
      for (let j = 0; j < found.length && !piece; j++) {
        const b = found[j];
        if (j === i || b.areaM2 < a.areaM2 * 2) continue;
        const gapR = Math.max(0, Math.max(a.bounds[0], b.bounds[0]) - Math.min(a.bounds[1], b.bounds[1]) - 1);
        const gapC = Math.max(0, Math.max(a.bounds[2], b.bounds[2]) - Math.min(a.bounds[3], b.bounds[3]) - 1);
        if (Math.max(gapR, gapC) <= FRAGMENT_GAP_CELLS) piece = true;
      }
    }
    if (!piece) keep.push(a);
  }
  const out = [];
  const strung = stringMembers(keep);
  for (let i = 0; i < keep.length; i++) {
    const u = keep[i];
    if (strung.has(i)) {
      if (stats) stats.stringed = (stats.stringed | 0) + 1;
      continue;
    }
    const vg = vegNearUnit(fine, u);
    const veg = vg.cells;
    u.vegNear = veg;
    u.vegHigh = vg.high;
    u.beyond = roofBeyondOutline(fine, u);
    delete u.inside;
    delete u.lattice;
    if (u.beyond >= SEAM_MIN_CELLS) {
      if (stats) stats.seam = (stats.seam | 0) + 1;
      delete u.bounds;
      delete u.roofRef;
      continue;
    }
    delete u.beyond;
    delete u.bounds;
    delete u.roofRef;
    if (veg >= SHADE_MIN_CELLS) {
      if (stats) stats.treeShade = (stats.treeShade | 0) + 1;
      continue;
    }
    out.push(u);
  }
  return out;
}

/**
 * Units on every roof. `roofs` is a list of lon/lat outer rings. Each unit
 * names the roof index it came from. The biggest units come first, so a cap
 * keeps the ones that block the most.
 */
function detectRooftopUnits(fine, roofs, opts) {
  const stats = { roofs: 0, sparse: 0, notFlat: 0, units: 0, treeShade: 0, seam: 0, stringed: 0, capped: 0 };
  const out = [];
  if (!fine || !fine.tiles || !fine.tiles.size || !Array.isArray(roofs)) return { units: out, stats };
  for (let i = 0; i < roofs.length; i++) {
    const got = unitsOnRoof(fine, roofs[i], stats);
    for (let k = 0; k < got.length; k++) {
      got[k].roof = i;
      out.push(got[k]);
    }
  }
  out.sort((a, b) => b.areaM2 * b.heightM - a.areaM2 * a.heightM);
  const max = opts && opts.maxUnits > 0 ? opts.maxUnits : MAX_UNITS;
  if (out.length > max) {
    stats.capped = out.length - max;
    out.length = max;
  }
  stats.units = out.length;
  return { units: out, stats };
}

module.exports = {
  CLASS6_SHARE,
  MIN_FILL,
  makeFineRaster,
  fineIngest,
  fineCell,
  unitsOnRoof,
  detectRooftopUnits,
  MAX_UNITS,
  MIN_UNIT_M,
};
