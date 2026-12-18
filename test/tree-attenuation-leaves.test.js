"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const exportMode = require("../netlify/lib/export-mode");
const m = require("../netlify/lib/materials");
const clip = require("../netlify/lib/hamina-clipboard");

const HEAVY = ["#2D5E20", "#356B26", "#3F782C"];
const LIGHT = ["#5E9240", "#6B9E48", "#76A852"];
const HEAVY_OFF = ["#6F6458", "#7A6F62", "#857A6C"];
const LIGHT_OFF = ["#8F8476", "#9B8F80", "#A49889"];

test.afterEach(() => exportMode.setLeaves("on"));

test("leaves mode parses on/off and defaults to on", () => {
  assert.equal(exportMode.leavesMode({}, null), "on");
  assert.equal(exportMode.leavesMode({ leaves: "off" }, null), "off");
  assert.equal(exportMode.leavesMode({ leaves: "OFF" }, null), "off");
  assert.equal(exportMode.leavesMode({}, { leaves: "off" }), "off");
  assert.equal(exportMode.leavesMode({ leaves: "winter" }, null), "on");
});

test("leaf-on rates and 3-tone green palette", () => {
  exportMode.setLeaves("on");
  const heavy = m.materialForVegetation(14.2, "heavy");
  const light = m.materialForVegetation(9, "light");
  assert.equal(heavy.rf_properties.attenuation_per_m, 0.5);
  assert.equal(light.rf_properties.attenuation_per_m, 0.35);
  assert.ok(HEAVY.includes(heavy.display_color));
  assert.ok(LIGHT.includes(light.display_color));
  assert.equal(heavy.transparencyEnabled, true);
  const under = m.understoryOiMaterial(3, 0);
  assert.equal(under.rf_properties.attenuation_per_m, 0.15);
  assert.equal(under.display_color, "#3B5530");
  const trunk = m.trunkOiMaterial(4, 0);
  assert.equal(trunk.rf_properties.attenuation_per_m, 2);
  assert.equal(trunk.display_color, "#8B6B4F");
  for (const mat of [heavy, light, under, trunk]) {
    assert.equal(JSON.stringify(m.canonicalAreaMaterial(mat)), JSON.stringify(mat));
  }
});

test("leaf-off rates and muted winter palette stay canonical", () => {
  exportMode.setLeaves("off");
  const heavy = m.materialForVegetation(14.2, "heavy");
  const light = m.materialForVegetation(9, "light");
  assert.equal(heavy.rf_properties.attenuation_per_m, 0.25);
  assert.equal(light.rf_properties.attenuation_per_m, 0.15);
  assert.ok(HEAVY_OFF.includes(heavy.display_color));
  assert.ok(LIGHT_OFF.includes(light.display_color));
  assert.equal(heavy.transparencyEnabled, true);
  const under = m.understoryOiMaterial(3, 0);
  assert.equal(under.rf_properties.attenuation_per_m, 0.1);
  assert.equal(under.display_color, "#5E5448");
  const trunk = m.trunkOiMaterial(4, 0);
  assert.equal(trunk.rf_properties.attenuation_per_m, 2);
  assert.equal(trunk.display_color, "#5C5246");
  for (const mat of [heavy, light, under, trunk]) {
    assert.equal(JSON.stringify(m.canonicalAreaMaterial(mat)), JSON.stringify(mat));
  }
  const lifted = m.liftFoliagePair(heavy, 3.8);
  assert.ok(lifted && lifted.material.bottom_height === 3.8);
  assert.equal(lifted.material.rf_properties.attenuation_per_m, 0.25);
  assert.equal(JSON.stringify(m.canonicalAreaMaterial(lifted.material)), JSON.stringify(lifted.material));
});

test("stand understory is capped at 4 m", () => {
  assert.equal(m.standUnderstoryM(30, "heavy"), 4);
  assert.ok(m.standUnderstoryM(14, "heavy") <= 4);
});

test("clipboard stock foliage types follow leaves off", () => {
  exportMode.setLeaves("on");
  let types = Object.fromEntries(clip.emptyClipboard().attenuatingZoneTypes.map((t) => [t.id, t]));
  assert.equal(types["foliage-heavy"].attenuationDbPerMeter, 0.5);
  assert.equal(types["foliage-light"].attenuationDbPerMeter, 0.35);
  exportMode.setLeaves("off");
  types = Object.fromEntries(clip.emptyClipboard().attenuatingZoneTypes.map((t) => [t.id, t]));
  assert.equal(types["foliage-heavy"].attenuationDbPerMeter, 0.25);
  assert.equal(types["foliage-heavy"].color, "#7A6F62");
  assert.equal(types["foliage-light"].attenuationDbPerMeter, 0.15);
  assert.equal(types["tree-trunk"].color, "#5C5246");
});

test("UI and API wire the Leaves toggle", () => {
  const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
  const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
  const api = fs.readFileSync(path.join(__dirname, "../netlify/functions/api-v1.js"), "utf8");
  const clutter = fs.readFileSync(path.join(__dirname, "../netlify/functions/clutter.js"), "utf8");
  assert.ok(html.indexOf('id="leaves-row"') > html.indexOf('id="include-foliage"'));
  assert.ok(html.includes('id="leaves-on" value="on" checked'));
  assert.ok(app.includes('leaves: foliage && document.getElementById("leaves-off")'));
  assert.ok(api.includes("leaves:"));
  assert.ok(clutter.includes("exportMode.setLeaves("));
});
