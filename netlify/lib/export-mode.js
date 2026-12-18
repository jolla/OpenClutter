"use strict";

/**
 * Per-export switch for the resilient fetch paths (Overpass retries and
 * fallback, the sharper-plate wait). The Fly worker and each Netlify
 * function run one export at a time, so a module flag set when the export
 * starts is read by every source module of that export. Every host runs
 * the resilient paths; legacyFetch:true on a /dev host turns them off.
 */

let resilient = false;

function setResilient(on) {
  resilient = !!on;
}

function isResilient() {
  return resilient;
}

// RV park and marina rules from 1.2.18 (road RVs only on photo roofs,
// marinas and piers kept from the map read, the wider boat scan). On for
// /dev hosts from 1.2.18 and every host since 1.2.41 (production batch 1).
let siteTypes = true;

function setSiteTypes(on) {
  siteTypes = !!on;
}

function isSiteTypes() {
  return siteTypes;
}

// RVs and trailers as four walls plus a roof slab (1.2.25). On for every
// host since 1.2.41 unless the request sends rvShell:false. Off by default
// so nothing else turns it on.
let rvShell = false;

function setRvShell(on) {
  rvShell = !!on;
}

function isRvShell() {
  return rvShell;
}

/** Shell on every host since 1.2.41 unless the request says rvShell:false. */
function rvShellWanted(testHost, body) {
  return !(body && body.rvShell === false);
}

// Worst-case pads learn the pad pattern from the whole mapped park, read on
// a second photo past the draw (1.2.26). On for every host since 1.2.41
// unless the request sends parkContext:false.
let parkContext = false;

function setParkContext(on) {
  parkContext = !!on;
}

function isParkContext() {
  return parkContext;
}

/** Park context on every host since 1.2.41 unless the request says parkContext:false. */
function parkContextWanted(testHost, body) {
  return !(body && body.parkContext === false);
}

// Hamina import budget (1.2.29, raised in 1.3.40): DEV_JSON_BUDGET of
// OpenIntent JSON and at most DEV_TOTAL_BUDGET of JSON plus map image. On for every host since 1.2.41 (before
// that production kept the 4.9 MB JSON-only budget).
let bigBudget = false;

function setBigBudget(on) {
  bigBudget = !!on;
}

function isBigBudget() {
  return bigBudget;
}

// Hamina import caps reported Nov 2026: uncompressed project JSON may
// reach 50 MiB, and the compressed blob must also stay at or under 50 MiB.
// Remaining inline metadata stays under about 4.94 MiB. /dev hosts (testHost)
// may use the raised JSON budget and the larger paste room. Production keeps
// the DEV_JSON_BUDGET / DEV_TOTAL_BUDGET budget in pipeline.js. Off by default.
let devImportCaps = false;

function setDevImportCaps(on) {
  devImportCaps = !!on;
}

function isDevImportCaps() {
  return devImportCaps;
}

// Large-draw street-map reads (1.2.31): one shared window across the
// Overpass tiles, two tiles at a time, a 20 s slow-fail to the next server
// and the last resort, a retry pass and a 2x2 split for missing tiles, and a
// plain note naming what is missing. Off by default; set per export (on for
// every host since 1.2.32; the tile stat stays on /dev hosts).
let tiledOsm = false;

function setTiledOsm(on) {
  tiledOsm = !!on;
}

function isTiledOsm() {
  return tiledOsm;
}

/** Hosts that get the tiled street-map reads: every host since 1.2.32. */
function tiledOsmWanted(testHost) {
  return true;
}

// Lidar canopy checked on the current photo (1.2.37): cells lower than a
// vehicle or on bare ground and roofs, with no foliage on a leaf-on photo,
// are cleared. On for every host since 1.2.41.
let photoCanopy = false;

function setPhotoCanopy(on) {
  photoCanopy = !!on;
}

function isPhotoCanopy() {
  return photoCanopy;
}

// Lidar tree crowns shaped on the current photo (1.2.39): inside the zones
// the photo canopy check reads, each crown up to one tree or a small group
// takes the outline of its own leaves, merged crowns split into trees, and
// a crown with no leaves today is left out, where enough crowns have no
// leaves on the photo to show the flight is out of date. Elsewhere crowns
// keep their lidar outline and only a leafless crown on roof or open ground
// is left out. On for /dev hosts only; production keeps lidar crowns
// (the 1.2.37 photo canopy check runs there from 1.2.41).
let photoCrowns = false;

function setPhotoCrowns(on) {
  photoCrowns = !!on;
}

function isPhotoCrowns() {
  return photoCrowns;
}

// Building outlines left on empty RV pads: a small
// footprint inside an RV park, campground or mobile-home park that the
// photo shows as bare pad, with no height in the lidar or no shadow where
// the photo has clear sun, is left out. On for /dev hosts only.
let staleFootprints = false;

function setStaleFootprints(on) {
  staleFootprints = !!on;
}

function isStaleFootprints() {
  return staleFootprints;
}

// Trailers whose light roof breaks up on a pale pad: a
// roof group of RV width that casts a tall shadow along the photo's sun
// direction counts as a unit even without the vent pattern. On for /dev
// hosts only; carried to CPU worker threads with each task.
let shadowTrailers = false;

function setShadowTrailers(on) {
  shadowTrailers = !!on;
}

function isShadowTrailers() {
  return shadowTrailers;
}

// Towers the lidar flight predates (1.2.57): a source height of 45 m or
// more that the lidar under the roof reads at under 45% of it is kept, not
// lowered (Block 185 in Austin, 181 m, read 6.6 m in a 2017 flight). On for
// /dev hosts only until the weekly release turns it on for every host.
// Tall canopy kept by the photo canopy check (1.3.5, feedback #11): inside
// an RV park, campground or mobile home park, a lidar canopy cell or crown
// piece at least 12 m tall that the photo shows dark (no lit pad, gravel or
// roof) stays. No vehicle, awning or park model stands that tall, and a tree
// cut since the flight leaves lit ground; a dark reading there is a leaf-off
// or shaded crown over leaf litter. It keeps lidar canopy the photo check
// used to clear. On every host from 1.3.13 (clutter.js passes true;
// tallCanopyKeep:false or ?tallCanopyKeep=0 turns it off);
// setTallCanopyKeep(false) is the 1.3.4 behaviour.
let tallCanopyKeep = false;

function setTallCanopyKeep(on) {
  tallCanopyKeep = !!on;
}

function isTallCanopyKeep() {
  return tallCanopyKeep;
}

function tallCanopyKeepWanted(testHost, body) {
  if (!testHost) return false;
  const v = body && body.tallCanopyKeep;
  return !(v === false || v === 0 || v === "0" || v === "false");
}

// Feedback #12 and #13 (1.3.8): pool decks and mapped ponds. The roadside RV
// finder skips light strips around a dark covered pool, and foliage is cut
// around the photo pond grown from each mapped water outline. Both only
// remove geometry. On every host from 1.3.13 (clutter.js passes true;
// waterEdges:false or ?waterEdges=0 turns it off); setWaterEdges(false) is the 1.3.7 behaviour. Carried to CPU worker threads
// with each task.
let waterEdges = false;

function setWaterEdges(on) {
  waterEdges = !!on;
}

function isWaterEdges() {
  return waterEdges;
}

function waterEdgesWanted(testHost, body) {
  if (!testHost) return false;
  const v = body && body.waterEdges;
  return !(v === false || v === 0 || v === "0" || v === "false");
}

// Feedback #23 (1.3.88): roof pieces that left holes in a building are
// kept. A square-sided piece of a split roof is no longer dropped as a
// diagonal wedge, a three-corner terrain piece keeps its clipboard zone,
// and a piece whose simplified outline crosses itself is cleaned of
// zero-width spikes or cut in half instead of failing the OpenIntent
// check. On for /dev hosts only; roofRepair:false turns it off.
let roofRepair = false;

function setRoofRepair(on) {
  roofRepair = !!on;
}

function isRoofRepair() {
  return roofRepair;
}

function roofRepairWanted(testHost, body) {
  if (!testHost) return false;
  const v = body && body.roofRepair;
  return !(v === false || v === 0 || v === "0" || v === "false");
}

// Feedback #14: a map note at each light pole the export shipped (merged on
// a lamp-lined street, at most 40 pole notes). Paste only; the OpenIntent is
// unchanged. /dev hosts only (poleNotes:false or ?poleNotes=0 turns it off
// there) until a weekly release turns it on for every host.
let poleNotes = false;

function setPoleNotes(on) {
  poleNotes = !!on;
}

function isPoleNotes() {
  return poleNotes;
}

function poleNotesWanted(testHost, body, query) {
  if (!testHost) return false;
  const raw = body && body.poleNotes != null ? body.poleNotes : query && query.poleNotes != null ? query.poleNotes : null;
  if (raw == null || raw === "") return true;
  return !(raw === false || raw === 0 || raw === "0" || raw === "false");
}

// Feedback #15 (Williams AZ KOA): a campground mapped only as a point
// (tourism=caravan_site or camp_site node, no outline) got no RV read at all.
// campNodes gives such a point a read-only park circle; the photo decides
// each RV, and only a dense cluster near the point is kept. /dev hosts on
// (campNodes:false or ?campNodes=0 turns it off there); production off.
let campNodes = false;

function setCampNodes(on) {
  campNodes = !!on;
}

function isCampNodes() {
  return campNodes;
}

function campNodesWanted(testHost, body) {
  if (!testHost) return false;
  const v = body && body.campNodes;
  return !(v === false || v === 0 || v === "0" || v === "false");
}

// seaWater: the sea from coastlines, and a large river or lake whose
// multipolygon outline mostly lies outside the draw, become water areas (the
// side with far fewer roads and buildings; unclear sides are left out).
// /dev hosts only (seaWater:false or ?seaWater=0 turns it off there).
// Read on the main thread only (street-map parse).
let seaWater = false;

function setSeaWater(on) {
  seaWater = !!on;
}

function isSeaWater() {
  return seaWater;
}

function seaWaterWanted(testHost, body) {
  if (!testHost) return false;
  const v = body && body.seaWater;
  return !(v === false || v === 0 || v === "0" || v === "false");
}

let bareEarthDtm = false;

function setBareEarthDtm(on) {
  bareEarthDtm = !!on;
}

function isBareEarthDtm() {
  return bareEarthDtm;
}

/** Every host (1.3.113) reads an open national lidar DTM where one covers the frame. bareEarthDtm:false turns it off. */
function bareEarthDtmWanted(testHost, body) {
  // Every host since the 1.3.113 weekly release; testHost no longer changes the default.
  const v = body && body.bareEarthDtm;
  return !(v === false || v === 0 || v === "0" || v === "false");
}

// Bare-soil canopy check (1.3.107): lidar canopy standing on a large patch of
// smooth, lit, warm bare soil on the current photo (a graded lot, a clay road,
// a cleared slope) is left out. every host since 1.3.113; bareSoilCanopy:false or
// OC_BARE_SOIL_CANOPY=0 turns it off (benches use the variable for before/after).
let bareSoilCanopy = false;

function setBareSoilCanopy(on) {
  bareSoilCanopy = !!on;
}

function isBareSoilCanopy() {
  return bareSoilCanopy;
}

function bareSoilCanopyWanted(testHost, body) {
  // Every host since the 1.3.113 weekly release; testHost no longer changes the default.
  if (process.env.OC_BARE_SOIL_CANOPY === "0") return false;
  const v = body && body.bareSoilCanopy;
  return !(v === false || v === 0 || v === "0" || v === "false");
}

// Tree height from the lidar canopy height model (1.3.108 prototype): a single
// crown's top is the p90 of the lidar canopy height under its outline.
// every host since 1.3.113; treeHeightLidar:false or OC_TREE_HEIGHT_LIDAR=0 turns it off.
let treeHeightLidar = false;

function setTreeHeightLidar(on) {
  treeHeightLidar = !!on;
}

function isTreeHeightLidar() {
  return treeHeightLidar;
}

function treeHeightLidarWanted(testHost, body) {
  // Every host since the 1.3.113 weekly release; testHost no longer changes the default.
  if (process.env.OC_TREE_HEIGHT_LIDAR === "0") return false;
  const v = body && body.treeHeightLidar;
  return !(v === false || v === 0 || v === "0" || v === "false");
}

let staleTowers = false;

function setStaleTowers(on) {
  staleTowers = !!on;
}

function isStaleTowers() {
  return staleTowers;
}

// Adaptive terrain (1.3.2; production default on as of the 1.3.88 weekly
// release): the DEM is read at its native posting (GLO-30 full resolution,
// a 3DEP raster beside getSamples) and the Copy terrain mesh spends its
// floor budget where that DEM is steep or curved (pit walls, ski runs)
// instead of on a fixed 20x20 lattice. Same 1500 floor and 400 KB paste caps.
// On for every host unless the request sends adaptiveTerrain:false
// (?adaptiveTerrain=0 on the page).
let adaptiveTerrain = false;

function setAdaptiveTerrain(on) {
  adaptiveTerrain = !!on;
}

function isAdaptiveTerrain() {
  return adaptiveTerrain;
}

/**
 * On for every host unless the request opts out. testHost is kept so
 * callers and tests can still pass the page host; it no longer changes
 * the default (the 1.3.88 weekly release turned production on).
 */
function adaptiveTerrainWanted(testHost, body) {
  const v = body && body.adaptiveTerrain;
  if (v === false || v === 0 || v === "0" || v === "false") return false;
  return true;
}

// smoothEdges: a canopy outline traced on the height grid is cut at its
// pixel corners before it is simplified, so a stand edge runs along the
// crowns instead of in grid stair steps. /dev hosts only (smoothEdges:false
// turns it off there; OC_SMOOTH_EDGES=0 or 1 in a local run). Production off.
let smoothEdges = false;

function setSmoothEdges(on) {
  smoothEdges = !!on;
}

function isSmoothEdges() {
  return smoothEdges;
}

function smoothEdgesWanted(testHost, body) {
  if (!testHost) return false;
  if (process.env.OC_SMOOTH_EDGES === "0") return false;
  const v = body && body.smoothEdges;
  return !(v === false || v === 0 || v === "0" || v === "false");
}

// Prototypes for feedback #9 (wide stands read as a grid of 50 m squares).
// Off by default and never on production. /dev hosts pick one with
// forestMode (below); scrubGaps only with OC_SCRUB_GAPS=1 in a local run.
// canopyBands: a wide stand is cut along its canopy height bands.
let canopyBands = false;

function setCanopyBands(on) {
  canopyBands = !!on;
}

function isCanopyBands() {
  return canopyBands;
}

// mergeTiles: neighbouring 50 m tiles whose heights agree ship as one piece.
let mergeTiles = false;

function setMergeTiles(on) {
  mergeTiles = !!on;
}

function isMergeTiles() {
  return mergeTiles;
}

// scrubGaps (with canopyBands): open ground inside a stand is left out.
let scrubGaps = false;

function setScrubGaps(on) {
  scrubGaps = !!on;
}

function isScrubGaps() {
  return scrubGaps;
}

// crownStyle (forest=crowns, with canopyBands): every stemmed tree ships as
// stacked faceted crowns on one axis, sized from its own measured outline.
let crownStyle = false;

function setCrownStyle(on) {
  crownStyle = !!on;
}

function isCrownStyle() {
  return crownStyle;
}

// Understory look under forest=crowns. Default "tuck": shade green, stepped
// 1.5 m back under the crown from open ground. OC_UNDERSTORY=off (or slab)
// gives the 1.3.7 pale slab; shade or patch pick the other prototypes.
// Empty outside crowns, so /dev default (bands) and production never change.
function understoryStyle() {
  const v = String(process.env.OC_UNDERSTORY || "").toLowerCase();
  if (v === "off" || v === "slab") return "";
  if (["shade", "tuck", "patch"].includes(v)) return v;
  return "tuck";
}

// Seasonal foliage state: "on" (default leaf-on) or "off" (winter leaf-off).
let leaves = "on";

function setLeaves(v) {
  leaves = String(v || "").toLowerCase() === "off" ? "off" : "on";
}

function isLeafOff() {
  return leaves === "off";
}

function leavesMode(body, query) {
  const raw =
    body && body.leaves != null
      ? body.leaves
      : query && query.leaves != null
        ? query.leaves
        : process.env.OC_LEAVES;
  return String(raw || "").toLowerCase() === "off" ? "off" : "on";
}

/** Forest cut on a /dev host when the request does not pick one. */
const DEV_FOREST_DEFAULT = "bands";
/** Forest cut on a production host (1.3.13, forest fix A). */
const PROD_FOREST_DEFAULT = "bands";
const FOREST_MODES = ["bands", "merge", "crowns", "off"];

/**
 * Which feedback #9 forest cut runs: "bands" (canopyBands), "merge"
 * (mergeTiles), "crowns" (canopyBands plus crownStyle) or "off" (the 1.3.1 blocks).
 * Production (from 1.3.13) runs "bands", or "off" when body.forest is "off".
 * A /dev host takes body.forest (the page sends ?forest=bands|merge|crowns|off),
 * then OC_FOREST_CROWNS=1, OC_CANOPY_BANDS=1 or OC_MERGE_TILES=1 in a local run, then
 * DEV_FOREST_DEFAULT.
 */
function forestMode(testHost, body) {
  const asked = body && typeof body.forest === "string" ? body.forest.toLowerCase() : "";
  if (!testHost) return asked === "off" ? "off" : PROD_FOREST_DEFAULT;
  if (FOREST_MODES.includes(asked)) return asked;
  if (process.env.OC_FOREST_CROWNS === "1") return "crowns";
  if (process.env.OC_CANOPY_BANDS === "1") return "bands";
  if (process.env.OC_MERGE_TILES === "1") return "merge";
  return DEV_FOREST_DEFAULT;
}

/**
 * trueMetres (1.3.11): OpenIntent meters match the ground at every latitude.
 * On when the caller passes a true testHost (every host from 1.3.38;
 * trueMetres:false or ?trueMetres=0 turns it off, ?trueMetres=1 forces it
 * on). Pass testHost again at the call site to put it back on /dev only.
 */
function trueMetresWanted(testHost, body, query) {
  if (!testHost) return false;
  const raw = body && body.trueMetres != null ? body.trueMetres : query && query.trueMetres != null ? query.trueMetres : null;
  if (raw == null || raw === "") return true;
  return !(raw === false || raw === 0 || raw === "0" || raw === "false");
}

// Feedback #18: a drawn box turned on the map (rotate, degrees clockwise
// from north for the box's top edge) exports square to that box. On when
// the caller passes a true testHost and the request sends rotate (every
// host from 1.3.20). A request without rotate stays north-up.
function rotateWanted(testHost, body, query) {
  if (!testHost) return 0;
  const raw = body && body.rotate != null ? body.rotate : query && query.rotate != null ? query.rotate : null;
  return require("./rotate-export").normalizeRotate(raw);
}

// hamina_properties.environment on the OpenIntent root (1.3.34): Hamina
// sets the project type from this on import, "Outdoor (Trees / Foliage)"
// when the zip has canopy or "Outdoor (Open)" when it does not. On when
// the caller passes a true testHost (every host from 1.3.38;
// haminaEnvironment:false or ?haminaEnvironment=0 turns it off). The
// clipboard paste has no equivalent root key.
let haminaEnvironment = false;

function setHaminaEnvironment(on) {
  haminaEnvironment = !!on;
}

function isHaminaEnvironment() {
  return haminaEnvironment;
}

function haminaEnvironmentWanted(testHost, body, query) {
  if (!testHost) return false;
  const raw =
    body && body.haminaEnvironment != null
      ? body.haminaEnvironment
      : query && query.haminaEnvironment != null
        ? query.haminaEnvironment
        : null;
  if (raw == null || raw === "") return true;
  return !(raw === false || raw === 0 || raw === "0" || raw === "false");
}

/** A prototype switch: only on /dev hosts, and only when asked for. */
// Rooftop units: boxes the lidar measures 1 to 6 m above a flat roof (HVAC
// cabinets, fan housings, small penthouses) become short metal objects lifted
// onto that roof. Every host since 1.3.113; rooftopUnits:false or OC_ROOFTOP_UNITS=0
// turns it off (benches use the variable for before/after).
let rooftopUnits = false;

function setRooftopUnits(on) {
  rooftopUnits = !!on;
}

function isRooftopUnits() {
  return rooftopUnits;
}

function rooftopUnitsWanted(testHost, body) {
  // Every host since the 1.3.113 weekly release; testHost no longer changes the default.
  if (process.env.OC_ROOFTOP_UNITS === "0") return false;
  const v = body && body.rooftopUnits;
  return !(v === false || v === 0 || v === "0" || v === "false");
}

// Too-short source heights raised from the lidar (1.3.111): a stock or
// tag-derived building height that the lidar roof (dense, building class,
// level) stands at least 1.5 m above is raised to the lidar roof height above
// its low ground. Every host since 1.3.113; lidarRaiseHeights:false or
// OC_LIDAR_RAISE_HEIGHTS=0 turns it off (benches use the variable for
// before/after).
let lidarRaiseHeights = false;

function setLidarRaiseHeights(on) {
  lidarRaiseHeights = !!on;
}

function isLidarRaiseHeights() {
  return lidarRaiseHeights;
}

function lidarRaiseHeightsWanted(testHost, body) {
  // Every host since the 1.3.113 weekly release; testHost no longer changes the default.
  if (process.env.OC_LIDAR_RAISE_HEIGHTS === "0") return false;
  const v = body && body.lidarRaiseHeights;
  return !(v === false || v === 0 || v === "0" || v === "false");
}

// Feedback #24 (1.3.112): a cut block of a large canopy that falls apart
// into separate pieces (a 42 m tile across a parking lot, or a small tile
// folded into its neighbour) is traced piece by piece. Only the largest
// piece got an outline, so when the export cap kept the block as one
// outline, the lidar trees on the other pieces (parking lot islands) were
// left out. Adds no canopy the height grid does not have. Every host since 1.3.113;
// blockParts:false or OC_BLOCK_PARTS=0 turns it off.
let blockParts = false;

function setBlockParts(on) {
  blockParts = !!on;
}

function isBlockParts() {
  return blockParts;
}

function blockPartsWanted(testHost, body) {
  // Every host since the 1.3.113 weekly release; testHost no longer changes the default.
  if (process.env.OC_BLOCK_PARTS === "0") return false;
  const v = body && body.blockParts;
  return !(v === false || v === 0 || v === "0" || v === "false");
}

function protoWanted(testHost, body, key, envKey) {
  if (!testHost) return false;
  return !!((body && body[key] === true) || process.env[envKey] === "1");
}

module.exports = {
  setBlockParts,
  isBlockParts,
  blockPartsWanted,
  setLidarRaiseHeights,
  isLidarRaiseHeights,
  lidarRaiseHeightsWanted,
  setRooftopUnits,
  isRooftopUnits,
  rooftopUnitsWanted,
  setHaminaEnvironment,
  isHaminaEnvironment,
  haminaEnvironmentWanted,
  rotateWanted,
  setSmoothEdges,
  isSmoothEdges,
  smoothEdgesWanted,
  setPoleNotes,
  isPoleNotes,
  poleNotesWanted,
  setCampNodes,
  isCampNodes,
  campNodesWanted,
  setSeaWater,
  isSeaWater,
  seaWaterWanted,
  trueMetresWanted,
  setBareEarthDtm,
  isBareEarthDtm,
  bareEarthDtmWanted,
  setWaterEdges,
  isWaterEdges,
  waterEdgesWanted,
  setRoofRepair,
  isRoofRepair,
  roofRepairWanted,
  setTallCanopyKeep,
  isTallCanopyKeep,
  tallCanopyKeepWanted,
  setAdaptiveTerrain,
  isAdaptiveTerrain,
  adaptiveTerrainWanted,
  setCanopyBands,
  isCanopyBands,
  setMergeTiles,
  isMergeTiles,
  setScrubGaps,
  isScrubGaps,
  setCrownStyle,
  isCrownStyle,
  understoryStyle,
  setLeaves,
  isLeafOff,
  leavesMode,
  protoWanted,
  forestMode,
  DEV_FOREST_DEFAULT,
  PROD_FOREST_DEFAULT,
  setBareSoilCanopy,
  isBareSoilCanopy,
  bareSoilCanopyWanted,
  setTreeHeightLidar,
  isTreeHeightLidar,
  treeHeightLidarWanted,
  setStaleTowers,
  isStaleTowers,
  setStaleFootprints,
  isStaleFootprints,
  setShadowTrailers,
  isShadowTrailers,
  setPhotoCrowns,
  isPhotoCrowns,
  setPhotoCanopy,
  isPhotoCanopy,
  setTiledOsm,
  isTiledOsm,
  tiledOsmWanted,
  setBigBudget,
  isBigBudget,
  setDevImportCaps,
  isDevImportCaps,
  setResilient,
  isResilient,
  setSiteTypes,
  isSiteTypes,
  setRvShell,
  isRvShell,
  rvShellWanted,
  setParkContext,
  isParkContext,
  parkContextWanted,
};
