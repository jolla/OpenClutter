"use strict";

/**
 * V8 keeps freed heap pages in a pool for reuse and does not hand them back
 * to the system (1.3.104). On a Fort Wilderness export that pool held 100 to
 * 500 MB while the live heap was 100 to 270 MB, so the Netlify function sat at
 * its 1 GB limit. Only a memory-reducing collection empties the pool. On a
 * small host (host-memory.lowMemoryHost) the export runs one at stage edges,
 * at most once every MIN_GAP_MS and only when RSS is above FLOOR_FRACTION of
 * the function memory, and only inside a background export (withHeapTrim),
 * so the short synchronous path keeps its clock. Fly and the benches never
 * trim.
 */
const MIN_GAP_MS = 2000;
const FLOOR_FRACTION = 0.25;

let gcFn;
let enabled = 0;
let deps = null;
let lastAt = 0;
let trims = 0;
let trimMs = 0;
let freedMb = 0;

function getGc() {
  if (deps && deps.gc) return deps.gc;
  if (gcFn !== undefined) return gcFn;
  gcFn = null;
  try {
    if (typeof global.gc === "function") {
      gcFn = global.gc;
    } else {
      require("node:v8").setFlagsFromString("--expose-gc");
      const fn = require("node:vm").runInNewContext("gc");
      if (typeof fn === "function") gcFn = fn;
    }
  } catch (_) {
    gcFn = null;
  }
  return gcFn;
}

function active() {
  if (enabled <= 0) return false;
  try {
    if (!require("node:worker_threads").isMainThread) return false;
    return require("./host-memory").lowMemoryHost();
  } catch (_) {
    return false;
  }
}

/** One memory-reducing GC when due on a small host; returns MB freed or 0. */
function trimHeapPool(force = false) {
  if (!active()) return 0;
  const clock = (deps && deps.now) || Date.now;
  const rss = (deps && deps.rss) || process.memoryUsage.rss;
  const now = clock();
  if (!force && now - lastAt < MIN_GAP_MS) return 0;
  const limitMb = require("./host-memory").functionMemoryMb() || 1024;
  const before = rss();
  if (!force && before < limitMb * FLOOR_FRACTION * 1048576) return 0;
  const gc = getGc();
  if (!gc) return 0;
  lastAt = now;
  const t0 = clock();
  try {
    gc({ type: "major", execution: "sync", flavor: "last-resort" });
  } catch (_) {
    return 0;
  }
  const after = rss();
  const mb = Math.max(0, Math.round((before - after) / 1048576));
  trims++;
  trimMs += clock() - t0;
  freedMb += mb;
  lastAt = clock();
  return mb;
}

/** Run `fn` (a background export) with stage-edge trims on a small host. */
async function withHeapTrim(fn) {
  enabled++;
  try {
    return await fn();
  } finally {
    enabled--;
  }
}

function trimStats() {
  return { trims, trimMs, freedMb };
}

/** Tests inject rss, gc and now; `null` restores the process ones and clears the counters. */
function setDepsForTests(d) {
  deps = d || null;
  lastAt = 0;
  trims = 0;
  trimMs = 0;
  freedMb = 0;
}

module.exports = { trimHeapPool, withHeapTrim, trimStats, setDepsForTests, MIN_GAP_MS, FLOOR_FRACTION };
