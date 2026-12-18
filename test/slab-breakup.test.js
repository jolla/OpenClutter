const test = require("node:test");
const assert = require("node:assert");
const { breakLargeCrownSlabs } = require("../netlify/lib/vegetation");

const frame = { mpuX: 1, mpuY: 1 };

function rect(x0, y0, x1, y1) {
  const mx = (x0 + x1) / 2;
  return [[x0, y0], [mx, y0], [x1, y0], [x1, y1], [mx, y1], [x0, y1], [x0, y0]];
}
function area(ring, m2) {
  return { ringPx: ring, material: { name: "Foliage - Heavy" }, top: 15, bottom: 6, m2 };
}
function ringArea(r) {
  let s = 0;
  for (let i = 0; i < r.length - 1; i++) s += r[i][0] * r[i + 1][1] - r[i + 1][0] * r[i][1];
  return Math.abs(s / 2);
}

test("large crown slab breaks into rounded crowns", () => {
  const areas = [area(rect(0, 0, 60, 40), 2400)];
  const n = breakLargeCrownSlabs(areas, frame);
  assert.equal(n, 1);
  assert.ok(areas.length >= 4, "slab became several crowns, got " + areas.length);
  for (const a of areas) {
    assert.ok(ringArea(a.ringPx) <= 700, "each crown stays small");
    assert.ok(a.ringPx.length >= 5, "rounded ring");
    assert.equal(a.material.name, "Foliage - Heavy");
    assert.equal(a.bottom, 6);
  }
});

test("small crowns are left alone", () => {
  const r = rect(0, 0, 15, 15);
  const areas = [area(r, 225)];
  assert.equal(breakLargeCrownSlabs(areas, frame), 0);
  assert.equal(areas.length, 1);
  assert.equal(areas[0].ringPx, r);
});

test("stacked bands of one slab break with the same crown centres", () => {
  const lo = { ringPx: rect(0, 0, 60, 40), material: { name: "Foliage - Light" }, _stackId: 7 };
  const hi = { ringPx: rect(0, 0, 60, 40), material: { name: "Foliage - Heavy" }, _stackId: 7 };
  const areas = [lo, hi];
  breakLargeCrownSlabs(areas, frame);
  const rings = (name) => areas.filter((a) => a.material.name === name).map((a) => JSON.stringify(a.ringPx)).sort();
  assert.ok(rings("Foliage - Light").length >= 2);
  assert.deepEqual(rings("Foliage - Light"), rings("Foliage - Heavy"));
});

test("vertex budget stops further splits", () => {
  const areas = [];
  for (let i = 0; i < 40; i++) areas.push(area(rect(i * 400, 0, i * 400 + 300, 250), 75000));
  breakLargeCrownSlabs(areas, frame);
  const verts = areas.reduce((n, a) => n + a.ringPx.length, 0);
  const before = 40 * 5;
  assert.ok(verts - before <= 6000 + 0, "extra vertices " + (verts - before));
  assert.ok(areas.some((a) => ringArea(a.ringPx) > 350), "some slabs left whole by the budget");
});

test("plain 4-corner rectangles are left whole", () => {
  const r = [[0, 0], [60, 0], [60, 40], [0, 40], [0, 0]];
  const areas = [area(r, 2400)];
  assert.equal(breakLargeCrownSlabs(areas, frame), 0);
  assert.equal(areas.length, 1);
});

test("hex crowns do not overlap and cover most of the slab", () => {
  const r = rect(0, 0, 60, 40);
  const areas = [area(r, 2400)];
  breakLargeCrownSlabs(areas, frame);
  let sum = 0;
  for (const a of areas) sum += ringArea(a.ringPx);
  assert.ok(sum / 2400 >= 0.85, "coverage " + (sum / 2400).toFixed(3));
  const pc = require("polygon-clipping");
  let overlap = 0;
  for (let i = 0; i < areas.length; i++) {
    for (let j = i + 1; j < areas.length; j++) {
      const x = pc.intersection([areas[i].ringPx], [areas[j].ringPx]);
      for (const poly of x) overlap += ringArea(poly[0]);
    }
  }
  assert.ok(overlap < 0.01, "overlap " + overlap);
});
