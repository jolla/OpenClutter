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
