"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const exportMode = require("../netlify/lib/export-mode");

describe("treeHeightLidar", () => {
  it("is /dev only and can be turned off", () => {
    assert.equal(exportMode.treeHeightLidarWanted(false, {}), false);
    assert.equal(exportMode.treeHeightLidarWanted(true, {}), true);
    assert.equal(exportMode.treeHeightLidarWanted(true, { treeHeightLidar: false }), false);
  });

  it("is a per-export switch", () => {
    exportMode.setTreeHeightLidar(true);
    assert.equal(exportMode.isTreeHeightLidar(), true);
    exportMode.setTreeHeightLidar(false);
    assert.equal(exportMode.isTreeHeightLidar(), false);
  });
});

describe("lidarCrownTop", () => {
  const { lidarCrownTop } = require("../netlify/lib/vegetation");
  const { geoFrame } = require("../netlify/lib/geo-frame");
  const frame = geoFrame({ west: -84.27, south: 34.085, east: -84.268, north: 34.087, name: "t" });
  const ring = [
    [100, 100],
    [300, 100],
    [300, 300],
    [100, 300],
    [100, 100],
  ];

  it("returns the p90 of the lidar height under the outline", () => {
    // Heights ramp 10..19 m across the outline from west to east.
    const { pxToLl } = require("../netlify/lib/geo-frame");
    const hs = (lon, lat) => {
      const p = require("../netlify/lib/geo-frame").llToPx(lon, lat, frame);
      return 10 + Math.max(0, Math.min(9, ((p[0] - 100) / 200) * 9));
    };
    void pxToLl;
    const top = lidarCrownTop(ring, frame, hs);
    assert.ok(top > 17.5 && top < 19.1, "p90 " + top);
  });

  it("ignores cells under 3 m and needs enough samples", () => {
    assert.equal(lidarCrownTop(ring, frame, () => 2), null);
    assert.equal(lidarCrownTop(ring, frame, null), null);
    const tiny = [[100, 100], [101, 100], [101, 101], [100, 101], [100, 100]];
    assert.equal(lidarCrownTop(tiny, frame, () => 9), null);
  });

  it("is not skewed by a low edge: p90 of a 14 m crown with a 3 m fringe stays near 14", () => {
    const hs = (lon, lat) => {
      const p = require("../netlify/lib/geo-frame").llToPx(lon, lat, frame);
      return p[0] < 120 ? 3.5 : 14;
    };
    const top = lidarCrownTop(ring, frame, hs);
    assert.equal(top, 14);
  });
});
