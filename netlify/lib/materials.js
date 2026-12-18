"use strict";

/**
 * Buildings keep Hamina's gold outdoor objects (Jerry's export).
 * Canopy uses the stock outdoor foliage objects from the Attenuating Objects
 * picker, with the same four keys as those buildings, plus the flag Hamina's
 * 3D view already reads on an attenuating zone type:
 *   name, rf_properties.attenuation_per_m, top_height, display_color,
 *   transparencyEnabled
 * OpenIntent 2.0.1 has no opacity property. Hamina's client schema strips
 * unknown keys and does not fail the document for them. transparencyEnabled
 * is the Transparent-in-3D flag (true on foliage and trees, omitted on buildings).
 * No itu_material_type. bottom_height is omitted on flat sites (Hamina rejected
 * bottom_height: 0 on a gold material as "Invalid OpenIntent format").
 * Bare-earth ski hills, and any surface DEM mesh, set it: bottom height from
 * floor is the downhill ground under that piece, and top_height is that bottom
 * plus the building or canopy height. The 20 m gate is bare-earth only.
 *
 * Picker (2026-09): Foliage - Heavy is 19.68 ft / 2 dB/m, Foliage - Light is
 * 19.68 ft / 1 dB/m. Outdoor /dev uses 1.5 dB/m for Heavy (and any canopy
 * at or above 12 m). Light stays 1. A compact measured crown is one tree:
 * the crown's bottom sits above the ground and its top stays the measured
 * height, with a stem ("Foliage - Trunk H.H") from the ground up to that
 * crown bottom. The stem is 3 dB/m. These are 5 GHz per-meter figures.
 * A large stand is two layers on the same ground. "Foliage - Understory H.H"
 * is the trunk zone at about 0.6 dB/m, from the ground to about 3 m, or
 * 30–40% of the height on a tall conifer. The crown above it keeps the
 * Heavy or Light dB/m and ends at the measured canopy height. A measured
 * or CHM height that is not the stock height becomes "Foliage - Heavy 14.2" /
 * "Foliage - Light 7.5": same color and dB/m, real top_height. That is not
 * "Foliage 14.2 m".
 * Still off OpenIntent: the names Tree Trunk, Hotel podium, "Foliage N.N m",
 * "Tree Trunk N.N m", "Building N.N m". A low base under a tower is
 * "Building - Podium", a warm light gray, at the same 5 dB/m. That is not
 * "Hotel podium".
 * A laser-measured building height uses the same custom shape as foliage:
 * "Building - 8.3" (thickness, top_height 8.3). On a slope it is
 * "Building - 8.3 @ 3.2": thickness, then bottom height from floor.
 * That is not "Building N.N m". Stock One/Two/Five/Ten names stay exact
 * catalog objects; a stock name with a different top_height is rejected.
 * compatibilityMode is stock-foliage.
 *
 * Outdoor clutter, same 5 GHz per-meter figures Hamina scales on paste:
 *   Parking structure  2 dB/m  open deck, cool gray, not a solid building (5)
 *   Wall               8 dB/m  masonry, default 2.5 m, about 0.4 m thick
 *   Retaining wall     6 dB/m  default 3 m, about 0.5 m thick
 *   Fence              1 dB/m  chain-link. Field height is about 1.8 m.
 *                              A custom at or under 2 m does not import, so 2.1 m.
 *   Hedge              1 dB/m  light foliage, default 2.1 m, see-through
 *   Light pole        10 dB/m  metal post, default 9 m, about 0.3 m across
 *   Rooftop unit       9 dB/m  sheet-metal HVAC cabinet or fan box measured
 *                              on a flat roof by the lidar (dev hosts). Always
 *                              lifted to the roof it sits on, so a measured
 *                              1.0 to 6.0 m thickness imports like the car
 *                              layer and the water sheet.
 *   Water              0.1 dB/m a 0.1 m sheet. OpenIntent top_height and
 *                              bottom_height are minimum 0, so a pond cannot
 *                              sit below the floor. Hamina rejected
 *                              bottom_height 0. On a slope the top is 0.1 m
 *                              above the terrain seat. OpenIntent has no
 *                              reflection field. This is not an RF mirror.
 */

const { ZONE_TYPES, TYPE_BY_ID, oiMaterialFromType, pickBuildingTypeId } = require("./hamina-clipboard");
const { LIFT_LOCAL_M } = require("./terrain");
const {
  classifyBuildingUse,
  usesCustomBuildingMaterial,
  isUseBuildingName,
  isLiftedUseBuildingName,
  typeFromUseName,
} = require("./building-use");

/**
 * One cool gray for every tower and ordinary building. Height is only a
 * small lightness step: shorter is slightly lighter, taller is slightly
 * darker. A missing height is the middle gray. Footprint area is not a
 * height and is not read here. A podium base is the warm light gray below,
 * not one of these steps. Foliage greens are not in this set.
 * These values are display_color.
 */
const BUILDING_NEUTRAL_COLOR = "#B4BAC0";
const BUILDING_COLOR_SHORT = "#C5CBD1";
const BUILDING_COLOR_LOW = "#BDC3C9";
const BUILDING_COLOR_MID = "#B4BAC0";
const BUILDING_COLOR_TALL = "#ABB1B7";
const BUILDING_COLOR_TOWER = "#A2A8AE";
/** Warm light gray. Still reads as a building, distinct from the cool tower grays. */
const PODIUM_COLOR = "#D8D2C4";
const PODIUM_NAME = "Building - Podium";

/** Hamina-native outdoor building materials (from Jerry's gold OpenIntent zip). */
const OI_BUILDING_TYPES = [
  {
    id: "bldg-one",
    name: "Building - One Floor",
    color: BUILDING_COLOR_SHORT,
    topEdge: 4.5,
    attenuationDbPerMeter: 5,
  },
  {
    id: "bldg-two",
    name: "Building - Two Floor",
    color: BUILDING_COLOR_LOW,
    topEdge: 7.620092660326749,
    attenuationDbPerMeter: 5,
  },
  {
    id: "bldg-five",
    name: "Building - Five Floor",
    color: BUILDING_COLOR_MID,
    topEdge: 15.240185320653499,
    attenuationDbPerMeter: 5,
  },
  {
    id: "bldg-ten",
    name: "Building - Ten Floor",
    color: BUILDING_COLOR_TALL,
    topEdge: 32,
    attenuationDbPerMeter: 5,
  },
];

const OI_BUILDING_BY_ID = Object.fromEntries(OI_BUILDING_TYPES.map((t) => [t.id, t]));
const OI_BUILDING_NAMES = OI_BUILDING_TYPES.map((t) => t.name);

/**
 * Hamina displays feet as metres × 3.280839895, two decimals (gold: 32 m → 104.99 ft).
 * 19.68 / that factor is the metre value that displays as 19.68 ft.
 */
const FT_PER_M = 3.280839895;
const OI_FOLIAGE_TOP_M = 19.68 / FT_PER_M;
const STOCK_HEIGHT_TOL_M = 0.25;
const FOLIAGE_HEAVY_NAME = "Foliage - Heavy";
const FOLIAGE_LIGHT_NAME = "Foliage - Light";
const FOLIAGE_HEAVY_TONES = ["#2D5E20", "#356B26", "#3F782C"];
const FOLIAGE_LIGHT_TONES = ["#5E9240", "#6B9E48", "#76A852"];
const FOLIAGE_HEAVY_LEAF_OFF_TONES = ["#6F6458", "#7A6F62", "#857A6C"];
const FOLIAGE_LIGHT_LEAF_OFF_TONES = ["#8F8476", "#9B8F80", "#A49889"];
const FOLIAGE_HEAVY_COLOR = FOLIAGE_HEAVY_TONES[1];
const FOLIAGE_LIGHT_COLOR = FOLIAGE_LIGHT_TONES[1];
/** Outdoor 5 GHz linear tune (Weissberger / ITU-R P.833 10-60 m match). */
const FOLIAGE_HEAVY_DB = 0.5;
const FOLIAGE_LIGHT_DB = 0.35;
const FOLIAGE_HEAVY_LEAF_OFF_DB = 0.25;
const FOLIAGE_LIGHT_LEAF_OFF_DB = 0.15;

function leafOff() {
  return require("./export-mode").isLeafOff();
}

function foliageTone(tier, heightM) {
  const off = leafOff();
  const list = tier === "light"
    ? (off ? FOLIAGE_LIGHT_LEAF_OFF_TONES : FOLIAGE_LIGHT_TONES)
    : (off ? FOLIAGE_HEAVY_LEAF_OFF_TONES : FOLIAGE_HEAVY_TONES);
  const h = Number(heightM);
  if (!(h > 0)) return list[1];
  const idx = Math.abs(Math.round(h * 10)) % list.length;
  return list[idx];
}

function foliageDb(tier) {
  const off = leafOff();
  if (tier === "light") return off ? FOLIAGE_LIGHT_LEAF_OFF_DB : FOLIAGE_LIGHT_DB;
  return off ? FOLIAGE_HEAVY_LEAF_OFF_DB : FOLIAGE_HEAVY_DB;
}

function allowedFoliageColors(tier) {
  return tier === "light"
    ? FOLIAGE_LIGHT_TONES.concat(FOLIAGE_LIGHT_LEAF_OFF_TONES, ["#6FA84A"])
    : FOLIAGE_HEAVY_TONES.concat(FOLIAGE_HEAVY_LEAF_OFF_TONES, ["#3F7D2A"]);
}

const OI_VEGETATION_NAMES = [FOLIAGE_HEAVY_NAME, FOLIAGE_LIGHT_NAME];

/** Names that previously emptied a whole OpenIntent import. Never emit these. */
const POISONED_OI_NAMES = ["Tree Trunk", "Hotel podium"];

function roundHeightM(heightM) {
  const n = Number(heightM);
  // Foliage and trunk customs stay under 80 m. A building uses roundBuildingHeightM.
  if (!(n > 2 && n < 80)) return 0;
  return Math.round(n * 10) / 10;
}

/** Same rounding as a foliage height, up to the ingest cap. A 190 m tower is kept. */
function roundBuildingHeightM(heightM) {
  const n = Number(heightM);
  if (!(n > 2 && n < 400)) return 0;
  return Math.round(n * 10) / 10;
}

/** True when a measured building is taller than Hamina's Ten Floor stock (32 m). */
function measuredExceedsStock(heightM) {
  const h = roundBuildingHeightM(heightM);
  const ten = OI_BUILDING_BY_ID["bldg-ten"].topEdge;
  return h > ten + STOCK_HEIGHT_TOL_M;
}

/**
 * Cool gray for a real vertical height. Bands match the stock floor cuts
 * (under 6 m, under 11 m, under 24 m, through Ten Floor). Anything taller
 * than Ten Floor is one step darker. No height is the middle gray. Footprint
 * area is not a height and is not read here.
 */
function buildingColor(h) {
  const n = Number(h);
  if (!(n > 2)) return BUILDING_NEUTRAL_COLOR;
  if (n < 6) return BUILDING_COLOR_SHORT;
  if (n < 11) return BUILDING_COLOR_LOW;
  if (n < 24) return BUILDING_COLOR_MID;
  const ten = OI_BUILDING_BY_ID["bldg-ten"].topEdge;
  if (n <= ten + STOCK_HEIGHT_TOL_M) return BUILDING_COLOR_TALL;
  return BUILDING_COLOR_TOWER;
}

function idFor(prefix, h) {
  return prefix + h.toFixed(1).replace(".", "_");
}

function oiMaterial(name, color, top, dbPerM) {
  return {
    name,
    rf_properties: { attenuation_per_m: dbPerM },
    top_height: top,
    display_color: color,
  };
}

/** Same object as a building material, plus Hamina's see-through flag. Buildings never get this key. */
function foliageOiMaterial(name, color, top, dbPerM) {
  return {
    name,
    rf_properties: { attenuation_per_m: dbPerM },
    top_height: top,
    display_color: color,
    transparencyEnabled: true,
  };
}

function roundTenths(n) {
  return Math.round(Number(n) * 10) / 10;
}

/** "Building - One Floor 86.4" — the number is bottom height from floor, not the poisoned "Building N.N m". */
const LIFTED_BUILDING_NAME = /^Building - (One|Two|Five|Ten) Floor (\d+\.\d)$/;

/**
 * "Foliage - Heavy @ 86.4" or "Foliage - Heavy 14.2 @ 86.4".
 * The number after @ is bottom height from floor. A bare "Foliage - Heavy 14.2"
 * is still the unlifted canopy thickness, not a slope bottom.
 */
const LIFTED_FOLIAGE_NAME = /^Foliage - (Heavy|Light)(?: (\d+\.\d))? @ (\d+\.\d)$/;
/** Unlifted laser height. The number is the building thickness, not a slope bottom. */
const MEASURED_BUILDING_NAME = /^Building - (\d+\.\d)$/;
/** "Building - 8.3 @ 3.2" — thickness, then bottom height from floor. */
const LIFTED_MEASURED_BUILDING_NAME = /^Building - (\d+\.\d) @ (\d+\.\d)$/;
/** "Building - Podium 86.4" — the number is bottom height from floor. */
const LIFTED_PODIUM_NAME = /^Building - Podium (\d+\.\d)$/;

function isLiftedBuildingName(name) {
  return LIFTED_BUILDING_NAME.test(name || "");
}

function isLiftedFoliageName(name) {
  return LIFTED_FOLIAGE_NAME.test(name || "");
}

function isMeasuredBuildingOiName(name) {
  return MEASURED_BUILDING_NAME.test(name || "");
}

function isLiftedMeasuredBuildingName(name) {
  return LIFTED_MEASURED_BUILDING_NAME.test(name || "");
}

/**
 * Custom OpenIntent object for a classified wall type whose dB/m is not the
 * stock 5. Name is "Building - Wood frame 4.5" (label, then thickness).
 * Masonry and unknown types keep the gold Building - * Floor objects.
 */
function typedBuildingMaterial(type, heightM, color) {
  if (!usesCustomBuildingMaterial(type)) return null;
  const h = roundBuildingHeightM(heightM);
  if (!h) return null;
  const name = "Building - " + type.label + " " + h.toFixed(1);
  if (!isUseBuildingName(name) || isPoisonedOiName(name)) return null;
  return oiMaterial(name, color || buildingColor(h), h, type.db);
}

function liftedTypedBuildingMaterial(base, bottomM) {
  if (!base || !isUseBuildingName(base.name)) return null;
  const type = typeFromUseName(base.name);
  if (!type) return null;
  const parsed = /^Building - .+ (\d+\.\d)$/.exec(base.name);
  const thickness = parsed ? Number(parsed[1]) : 0;
  if (!(thickness > 0)) return null;
  const bottom = roundTenths(bottomM);
  if (!(bottom >= LIFT_LOCAL_M)) return null;
  const top = roundTenths(bottom + thickness);
  return {
    name: base.name + " @ " + bottom.toFixed(1),
    rf_properties: { attenuation_per_m: type.db },
    top_height: top,
    bottom_height: bottom,
    display_color: base.display_color,
  };
}

function canonicalUseBuilding(material) {
  if (!material || typeof material !== "object" || Array.isArray(material)) return null;
  if ("itu_material_type" in material || "bottom_height" in material) return null;
  const keys = Object.keys(material);
  if (keys.length !== 4) return null;
  if (!keys.every((k) => ["name", "rf_properties", "top_height", "display_color"].includes(k))) return null;
  const type = typeFromUseName(material.name);
  if (!type || !isUseBuildingName(material.name)) return null;
  const canon = typedBuildingMaterial(type, material.top_height, material.display_color);
  if (!canon || JSON.stringify(material) !== JSON.stringify(canon)) return null;
  return cloneMaterial(canon);
}

function canonicalLiftedUseBuilding(material) {
  if (!material || typeof material !== "object" || Array.isArray(material)) return null;
  if ("itu_material_type" in material || !("bottom_height" in material)) return null;
  const keys = Object.keys(material);
  if (keys.length !== 5) return null;
  if (!keys.every((k) => ["name", "rf_properties", "top_height", "bottom_height", "display_color"].includes(k))) return null;
  if (!isLiftedUseBuildingName(material.name)) return null;
  const type = typeFromUseName(material.name);
  if (!type) return null;
  const parsed = /^Building - .+ (\d+\.\d) @ (\d+\.\d)$/.exec(material.name || "");
  if (!parsed) return null;
  const base = typedBuildingMaterial(type, Number(parsed[1]), material.display_color);
  if (!base) return null;
  const canon = liftedTypedBuildingMaterial(base, material.bottom_height);
  if (!canon || JSON.stringify(material) !== JSON.stringify(canon)) return null;
  return cloneMaterial(canon);
}

function isPodiumName(name) {
  return name === PODIUM_NAME;
}

function isLiftedPodiumName(name) {
  return LIFTED_PODIUM_NAME.test(name || "");
}

/**
 * Same attenuation and top as the building it replaces. Only the name and
 * the warm gray change. A slope keeps "Building - Podium B.B".
 */
function asPodium(picked) {
  if (!picked || !picked.material) return picked;
  const src = picked.material;
  // Gold "Building - Podium" / "Building - Podium B.B" catalog objects are
  // 5 dB/m. Copying a typed wall's dB (wood 3, civic/big-box 6, metal 8,
  // carport 0.5) made emitIfValid reject a good ring as "outline was not a
  // valid area" and dropped Vegas podiums 36 to 8 on 1.3.42. Typing a
  // building must never change its geometry or drop it.
  const db = 5;
  const bottom = Number(src.bottom_height);
  const lifted = bottom >= LIFT_LOCAL_M;
  const top = Number(src.top_height);
  if (!(top > 2)) return picked;
  const mat = lifted
    ? {
        name: PODIUM_NAME + " " + roundTenths(bottom).toFixed(1),
        rf_properties: { attenuation_per_m: db },
        top_height: top,
        bottom_height: roundTenths(bottom),
        display_color: PODIUM_COLOR,
      }
    : {
        name: PODIUM_NAME,
        rf_properties: { attenuation_per_m: db },
        top_height: top,
        display_color: PODIUM_COLOR,
      };
  // OpenIntent keeps the stock floor edge. The clipboard keeps the measured
  // top it already had (an 8 m base stays topEdge 8, not the Two Floor 7.62).
  const prior = picked.clipType;
  const clipTop = prior && Number(prior.topEdge) > 2 ? Number(prior.topEdge) : top;
  const clipBottom = lifted ? roundTenths(bottom) : prior && prior.bottomEdge != null ? Number(prior.bottomEdge) : null;
  const id =
    "bldg-podium" +
    (clipBottom != null ? "-b" + roundTenths(clipBottom).toFixed(1).replace(".", "_") : "") +
    "-" +
    String(Math.round(clipTop * 1000));
  return {
    material: mat,
    clipType: {
      id,
      name: mat.name,
      color: PODIUM_COLOR,
      shortcutKey: "",
      topEdge: clipTop,
      bottomEdge: clipBottom,
      attenuationDbPerMeter: db,
      ituRModelEnabled: true,
      transparencyEnabled: false,
    },
    typeId: id,
    measured: picked.measured,
    exactHeight: picked.exactHeight,
    buildingHeight: picked.buildingHeight || picked.exactHeight || top,
    lifted: !!picked.lifted,
  };
}

function canonicalPodium(material) {
  if (!material || typeof material !== "object" || Array.isArray(material)) return null;
  if (!isPodiumName(material.name)) return null;
  if ("itu_material_type" in material || "bottom_height" in material || "transparencyEnabled" in material) return null;
  const keys = Object.keys(material);
  if (keys.length !== 4) return null;
  if (!keys.every((k) => ["name", "rf_properties", "top_height", "display_color"].includes(k))) return null;
  const top = Number(material.top_height);
  if (!(top > 2 && top < 400)) return null;
  const canon = {
    name: PODIUM_NAME,
    rf_properties: { attenuation_per_m: 5 },
    top_height: top,
    display_color: PODIUM_COLOR,
  };
  if (JSON.stringify(material) !== JSON.stringify(canon)) return null;
  return cloneMaterial(canon);
}

function canonicalLiftedPodium(material) {
  if (!material || typeof material !== "object" || Array.isArray(material)) return null;
  if ("itu_material_type" in material || !("bottom_height" in material) || "transparencyEnabled" in material) return null;
  const keys = Object.keys(material);
  if (keys.length !== 5) return null;
  if (!keys.every((k) => ["name", "rf_properties", "top_height", "bottom_height", "display_color"].includes(k))) return null;
  const parsed = LIFTED_PODIUM_NAME.exec(material.name || "");
  if (!parsed) return null;
  const bottom = roundTenths(material.bottom_height);
  if (!(bottom >= LIFT_LOCAL_M) || Number(parsed[1]) !== bottom) return null;
  const top = Number(material.top_height);
  if (!(top > bottom + 2 && top < 400)) return null;
  const canon = {
    name: PODIUM_NAME + " " + bottom.toFixed(1),
    rf_properties: { attenuation_per_m: 5 },
    top_height: top,
    bottom_height: bottom,
    display_color: PODIUM_COLOR,
  };
  if (JSON.stringify(material) !== JSON.stringify(canon)) return null;
  return cloneMaterial(canon);
}

/**
 * OpenIntent object for a measured building thickness.
 * Name is "Building - H.H", the foliage custom shape, not "Building N.N m".
 */
function measuredOiBuildingMaterial(heightM) {
  const h = roundBuildingHeightM(heightM);
  if (!h) return null;
  const name = "Building - " + h.toFixed(1);
  if (!isMeasuredBuildingOiName(name) || isPoisonedOiName(name)) return null;
  return oiMaterial(name, buildingColor(h), h, 5);
}

/** Slope pair for a measured thickness. Null when the bottom stays under 1 m. */
function liftedMeasuredBuildingMaterial(base, bottomM) {
  if (!base || !isMeasuredBuildingOiName(base.name)) return null;
  const parsed = MEASURED_BUILDING_NAME.exec(base.name);
  const thickness = parsed ? Number(parsed[1]) : 0;
  if (!(thickness > 2)) return null;
  const bottom = roundTenths(bottomM);
  if (!(bottom >= LIFT_LOCAL_M)) return null;
  const top = roundTenths(bottom + thickness);
  return {
    name: base.name + " @ " + bottom.toFixed(1),
    rf_properties: { attenuation_per_m: base.rf_properties.attenuation_per_m },
    top_height: top,
    bottom_height: bottom,
    display_color: base.display_color,
  };
}

/**
 * OpenIntent material for one building on a slope.
 * bottom_height = bottom height from floor (downhill ground under that piece).
 * top_height = that bottom + the stock building height (top height from floor).
 * The name stays a Building - * Floor prefix so it is not "Building N.N m".
 */
function liftedBuildingMaterial(stock, bottomM) {
  if (!stock || !stock.name || !OI_BUILDING_NAMES.includes(stock.name)) return null;
  const bottom = roundTenths(bottomM);
  if (!(bottom >= LIFT_LOCAL_M)) return null;
  const top = roundTenths(bottom + Number(stock.top_height));
  return {
    name: stock.name + " " + bottom.toFixed(1),
    rf_properties: { attenuation_per_m: stock.rf_properties.attenuation_per_m },
    top_height: top,
    bottom_height: bottom,
    display_color: stock.display_color,
  };
}

/**
 * Clipboard type uses the same pair: bottomEdge / topEdge are Hamina's
 * bottom height from floor and top height from floor. Thickness is the
 * measured clipboard height when we have one, otherwise the stock topEdge.
 */
function liftPickedBuilding(picked, bottomM) {
  if (!picked || !picked.material) return picked;
  const measuredMat = liftedMeasuredBuildingMaterial(picked.material, bottomM);
  if (measuredMat) {
    const bottom = measuredMat.bottom_height;
    const thickness = roundTenths(measuredMat.top_height - bottom);
    const baseClip = picked.clipType;
    const idBase = baseClip && baseClip.id ? baseClip.id : picked.typeId;
    return {
      material: measuredMat,
      clipType: baseClip
        ? {
            id: idBase + "-b" + bottom.toFixed(1).replace(".", "_"),
            name: measuredMat.name,
            color: measuredMat.display_color,
            shortcutKey: "",
            topEdge: measuredMat.top_height,
            bottomEdge: bottom,
            attenuationDbPerMeter: measuredMat.rf_properties.attenuation_per_m,
            ituRModelEnabled: true,
            transparencyEnabled: !!(baseClip && baseClip.transparencyEnabled),
          }
        : null,
      typeId: idBase + "-b" + bottom.toFixed(1).replace(".", "_"),
      measured: true,
      exactHeight: thickness,
      buildingHeight: thickness,
      lifted: true,
    };
  }
  const useMat = liftedTypedBuildingMaterial(picked.material, bottomM);
  if (useMat) {
    const bottom = useMat.bottom_height;
    const thickness = roundTenths(useMat.top_height - bottom);
    const baseClip = picked.clipType;
    const idBase = baseClip && baseClip.id ? baseClip.id : picked.typeId;
    return {
      material: useMat,
      clipType: baseClip
        ? {
            id: idBase + "-b" + bottom.toFixed(1).replace(".", "_"),
            name: useMat.name,
            color: useMat.display_color,
            shortcutKey: "",
            topEdge: useMat.top_height,
            bottomEdge: bottom,
            attenuationDbPerMeter: useMat.rf_properties.attenuation_per_m,
            ituRModelEnabled: true,
            transparencyEnabled: !!(baseClip && baseClip.transparencyEnabled),
          }
        : {
            id: String(idBase || "bldg-use") + "-b" + bottom.toFixed(1).replace(".", "_"),
            name: useMat.name,
            color: useMat.display_color,
            shortcutKey: "",
            topEdge: useMat.top_height,
            bottomEdge: bottom,
            attenuationDbPerMeter: useMat.rf_properties.attenuation_per_m,
            ituRModelEnabled: true,
            transparencyEnabled: false,
          },
      typeId: String(idBase || "bldg-use") + "-b" + bottom.toFixed(1).replace(".", "_"),
      measured: picked.measured,
      exactHeight: thickness,
      buildingHeight: thickness,
      lifted: true,
    };
  }
  const mat = liftedBuildingMaterial(picked.material, bottomM);
  if (!mat) return picked;
  const bottom = mat.bottom_height;
  const baseClip = picked.clipType;
  const stockClip = TYPE_BY_ID[picked.typeId];
  const thickness =
    baseClip && baseClip.topEdge > 0
      ? baseClip.topEdge
      : stockClip && stockClip.topEdge > 0
        ? stockClip.topEdge
        : roundTenths(mat.top_height - bottom);
  const idBase = baseClip && baseClip.id ? baseClip.id : picked.typeId;
  const baseName = baseClip && baseClip.name ? baseClip.name : stockClip && stockClip.name ? stockClip.name : picked.material.name;
  const color = baseClip && baseClip.color ? baseClip.color : stockClip && stockClip.color ? stockClip.color : picked.material.display_color;
  const db =
    baseClip && baseClip.attenuationDbPerMeter != null
      ? baseClip.attenuationDbPerMeter
      : stockClip && stockClip.attenuationDbPerMeter != null
        ? stockClip.attenuationDbPerMeter
        : picked.material.rf_properties.attenuation_per_m;
  return {
    material: mat,
    clipType: {
      id: idBase + "-b" + bottom.toFixed(1).replace(".", "_"),
      name: baseName + " " + bottom.toFixed(1),
      color,
      shortcutKey: "",
      topEdge: roundTenths(bottom + thickness),
      bottomEdge: bottom,
      attenuationDbPerMeter: db,
      ituRModelEnabled: true,
      transparencyEnabled: !!(baseClip && baseClip.transparencyEnabled),
    },
    typeId: idBase + "-b" + bottom.toFixed(1).replace(".", "_"),
    measured: picked.measured,
    exactHeight: picked.exactHeight,
    buildingHeight: picked.exactHeight || picked.material.top_height,
    lifted: true,
  };
}

/**
 * OpenIntent material for one canopy polygon on a slope.
 * bottom_height = slope top under the footprint.
 * top_height = that bottom + the vegetation material's canopy height
 * (stock ~6 m / 19.68 ft, or the measured "Foliage - Heavy H.H" thickness).
 * The trunk clearance on stock clipboard types (bottomEdge 3.5 / 3) is not added.
 */
function liftedFoliageMaterial(material, bottomM) {
  if (!material || !isVegetationOiName(material.name)) return null;
  const thickness = Number(material.top_height);
  if (!(thickness > 0)) return null;
  const bottom = roundTenths(bottomM);
  if (!(bottom >= LIFT_LOCAL_M)) return null;
  const top = roundTenths(bottom + thickness);
  return {
    name: material.name + " @ " + bottom.toFixed(1),
    rf_properties: { attenuation_per_m: material.rf_properties.attenuation_per_m },
    top_height: top,
    bottom_height: bottom,
    display_color: material.display_color,
    transparencyEnabled: true,
  };
}

/** Clipboard type paired with a lifted foliage material. Stock foliage-heavy/light stay unchanged. */
function liftFoliagePair(material, bottomM) {
  const mat = liftedFoliageMaterial(material, bottomM);
  if (!mat) return null;
  const bottom = mat.bottom_height;
  const measured = !isStockFoliageName(material.name);
  const idBase = measured ? idFor("foliage-m-", roundHeightM(material.top_height)) : material.name === FOLIAGE_LIGHT_NAME ? "foliage-light" : "foliage-heavy";
  if (!idBase || idBase === "foliage-m-0_0") return null;
  const id = idBase + "-b" + bottom.toFixed(1).replace(".", "_");
  return {
    material: mat,
    typeId: id,
    clipType: {
      id,
      name: mat.name,
      color: material.display_color,
      shortcutKey: "",
      topEdge: mat.top_height,
      bottomEdge: bottom,
      attenuationDbPerMeter: material.rf_properties.attenuation_per_m,
      ituRModelEnabled: true,
      transparencyEnabled: true,
    },
  };
}

function clipType(id, name, color, top, dbPerM, opts) {
  return {
    id,
    name,
    color,
    shortcutKey: "",
    topEdge: top,
    bottomEdge: opts && opts.bottomEdge != null ? opts.bottomEdge : null,
    attenuationDbPerMeter: dbPerM,
    ituRModelEnabled: true,
    transparencyEnabled: !!(opts && opts.transparent),
  };
}

function measuredBuildingMaterial(heightM) {
  const h = roundBuildingHeightM(heightM);
  if (!h) return null;
  const name = "Building " + h.toFixed(1) + " m";
  const color = buildingColor(h);
  return {
    material: oiMaterial(name, color, h, 5),
    clipType: clipType(idFor("bldg-m-", h), name, color, h, 5),
    typeId: idFor("bldg-m-", h),
    measured: true,
  };
}

function measuredFoliageMaterial(heightM) {
  const h = roundHeightM(heightM);
  if (!h) return null;
  const name = "Foliage " + h.toFixed(1) + " m";
  const tier = h >= 12 ? "heavy" : "light";
  const color = foliageTone(tier, h);
  const db = foliageDb(tier);
  return {
    material: oiMaterial(name, color, h, db),
    clipType: clipType(idFor("foliage-m-", h), name, color, h, db, {
      bottomEdge: h >= 12 ? 3.5 : 3,
      transparent: true,
    }),
    typeId: idFor("foliage-m-", h),
    measured: true,
  };
}

function measuredTrunkMaterial(heightM) {
  const h = roundHeightM(heightM);
  if (!h) return null;
  const name = "Tree Trunk " + h.toFixed(1) + " m";
  return {
    material: oiMaterial(name, "#8B6B4F", h, TRUNK_DB),
    clipType: clipType(idFor("trunk-m-", h), name, "#8B6B4F", h, TRUNK_DB, { transparent: true }),
    typeId: idFor("trunk-m-", h),
    measured: true,
  };
}

/**
 * Brown stem. The safe name is "Foliage - Trunk H.H", not the poisoned "Tree Trunk".
 * 3 dB/m on a ~1 m stem is about the same crossing loss as Hamina's 1 m example
 * trunk at 10 dB/m. The stem stays that narrow; the rate is not 10.
 */
const TRUNK_COLOR = "#8B6B4F";
const TRUNK_LEAF_OFF_COLOR = "#5C5246";
function trunkColor() {
  return leafOff() ? TRUNK_LEAF_OFF_COLOR : TRUNK_COLOR;
}
const TRUNK_DB = 2;
const TRUNK_NAME = /^Foliage - Trunk (\d+\.\d)$/;
const LIFTED_TRUNK_NAME = /^Foliage - Trunk (\d+\.\d) @ (\d+\.\d)$/;

/**
 * Light trunk zone under a stand. Dark shade green tucked under the crown
 * (0.15 dB/m leaf-on, 0.10 dB/m leaf-off), capped at 4 m thick.
 */
const UNDERSTORY_COLOR = "#3B5530";
const UNDERSTORY_SHADE_COLOR = "#3B5530";
const UNDERSTORY_LEAF_OFF_COLOR = "#5E5448";
function understoryColor() {
  return leafOff() ? UNDERSTORY_LEAF_OFF_COLOR : UNDERSTORY_SHADE_COLOR;
}
const UNDERSTORY_DB = 0.15;
const UNDERSTORY_LEAF_OFF_DB = 0.1;
function understoryDb() {
  return leafOff() ? UNDERSTORY_LEAF_OFF_DB : UNDERSTORY_DB;
}
const UNDERSTORY_NAME = /^Foliage - Understory (\d+\.\d)$/;
const LIFTED_UNDERSTORY_NAME = /^Foliage - Understory (\d+\.\d) @ (\d+\.\d)$/;

/**
 * Height of the light zone under a large stand, in metres above local ground.
 * Deciduous and open woods (and a dense conifer) use about 3 m, so the crown
 * is raised and a dense stand can start low. A tall conifer uses 30–40% of
 * the canopy height. Too short a crown stays one mass.
 */
function standUnderstoryM(heightM, tier) {
  const h = roundHeightM(heightM);
  if (!(h >= 6)) return 0;
  let base = 3;
  if (tier === "heavy" && h >= 22) {
    base = roundTenths(Math.min(4, h * 0.35));
  }
  if (base > 4) base = 4;
  if (!(base >= 2.5)) return 0;
  const crown = roundTenths(h - base);
  if (!(crown >= 2.5)) return 0;
  return roundTenths(base);
}

/**
 * Crown base for one measured tree, in metres above local ground.
 * About a third of the height, at least 2.5 m, and the crown itself stays
 * at least 2.5 m thick. Shorter vegetation stays a single ground-level mass.
 */
function individualTreeCrownBase(heightM) {
  const h = roundHeightM(heightM);
  if (!(h >= 5)) return 0;
  let base = Math.round(h * 0.35 * 10) / 10;
  if (base < 2.5) base = 2.5;
  let crown = Math.round((h - base) * 10) / 10;
  if (crown < 2.5) return 0;
  // Three bands need just over 6.3 m of crown. Lower the stem only to 2.1 m.
  if (crown < 6.3) {
    const lower = Math.round((h - 6.3) * 10) / 10;
    if (lower >= 2.1) {
      base = lower;
      crown = Math.round((h - base) * 10) / 10;
    }
  }
  if (crown < 2.5) return 0;
  return base;
}

/**
 * Stem height under a palm crown. The crown is only the top 2 to 3 m; the
 * rest is the bare stem. Zero when the palm is too short for a stem.
 */
function palmCrownBase(heightM, crownM) {
  const h = roundHeightM(heightM);
  const c = roundTenths(Math.max(2.2, Math.min(3, Number(crownM) || 0)));
  if (!(h >= 6)) return 0;
  const base = roundTenths(h - c);
  return base >= 2.5 ? base : 0;
}

function trunkOiMaterial(stemM, groundM) {
  const stem = roundHeightM(stemM);
  if (!stem) return null;
  const ground = roundTenths(groundM);
  const name = "Foliage - Trunk " + stem.toFixed(1);
  if (ground >= LIFT_LOCAL_M) {
    return {
      name: name + " @ " + ground.toFixed(1),
      rf_properties: { attenuation_per_m: TRUNK_DB },
      top_height: roundTenths(ground + stem),
      bottom_height: ground,
      display_color: trunkColor(),
      transparencyEnabled: true,
    };
  }
  return {
    name,
    rf_properties: { attenuation_per_m: TRUNK_DB },
    top_height: stem,
    display_color: trunkColor(),
    transparencyEnabled: true,
  };
}

function trunkClipPair(stemM, groundM) {
  const mat = trunkOiMaterial(stemM, groundM);
  if (!mat) return null;
  const stem = roundHeightM(stemM);
  const ground = roundTenths(groundM);
  const lifted = ground >= LIFT_LOCAL_M;
  const id = idFor("trunk-m-", stem) + (lifted ? "-b" + ground.toFixed(1).replace(".", "_") : "");
  return {
    typeId: id,
    clipType: {
      id,
      name: mat.name,
      color: trunkColor(),
      shortcutKey: "",
      topEdge: mat.top_height,
      bottomEdge: lifted ? ground : null,
      attenuationDbPerMeter: TRUNK_DB,
      ituRModelEnabled: true,
      transparencyEnabled: true,
    },
  };
}

function isTrunkOiName(name) {
  return TRUNK_NAME.test(name || "") || LIFTED_TRUNK_NAME.test(name || "");
}

function isUnderstoryOiName(name) {
  return UNDERSTORY_NAME.test(name || "") || LIFTED_UNDERSTORY_NAME.test(name || "");
}

function understoryOiMaterial(heightM, groundM) {
  const h = roundHeightM(heightM);
  if (!h) return null;
  const ground = roundTenths(groundM);
  const name = "Foliage - Understory " + h.toFixed(1);
  if (ground >= LIFT_LOCAL_M) {
    return {
      name: name + " @ " + ground.toFixed(1),
      rf_properties: { attenuation_per_m: understoryDb() },
      top_height: roundTenths(ground + h),
      bottom_height: ground,
      display_color: understoryColor(),
      transparencyEnabled: true,
    };
  }
  return {
    name,
    rf_properties: { attenuation_per_m: understoryDb() },
    top_height: h,
    display_color: understoryColor(),
    transparencyEnabled: true,
  };
}

function understoryClipPair(heightM, groundM) {
  const mat = understoryOiMaterial(heightM, groundM);
  if (!mat) return null;
  const h = roundHeightM(heightM);
  const ground = roundTenths(groundM);
  const lifted = ground >= LIFT_LOCAL_M;
  const id = idFor("understory-m-", h) + (lifted ? "-b" + ground.toFixed(1).replace(".", "_") : "");
  return {
    material: mat,
    typeId: id,
    clipType: {
      id,
      name: mat.name,
      color: understoryColor(),
      shortcutKey: "",
      topEdge: mat.top_height,
      bottomEdge: lifted ? ground : null,
      attenuationDbPerMeter: understoryDb(),
      ituRModelEnabled: true,
      transparencyEnabled: true,
    },
  };
}

function canonicalUnderstory(material) {
  if (!material || typeof material !== "object" || Array.isArray(material)) return null;
  if ("itu_material_type" in material || material.transparencyEnabled !== true) return null;
  const lifted = LIFTED_UNDERSTORY_NAME.exec(material.name || "");
  if (lifted) {
    if (!("bottom_height" in material)) return null;
    const keys = Object.keys(material);
    if (keys.length !== 6) return null;
    if (!keys.every((k) => ["name", "rf_properties", "top_height", "bottom_height", "display_color", "transparencyEnabled"].includes(k))) return null;
    const canon = understoryOiMaterial(Number(lifted[1]), Number(lifted[2]));
    if (canon && material.display_color !== canon.display_color && [UNDERSTORY_COLOR, UNDERSTORY_SHADE_COLOR, UNDERSTORY_LEAF_OFF_COLOR, "#A4B56A"].includes(material.display_color)) canon.display_color = material.display_color;
    if (!canon || JSON.stringify(material) !== JSON.stringify(canon)) return null;
    return canon;
  }
  const plain = UNDERSTORY_NAME.exec(material.name || "");
  if (!plain || "bottom_height" in material) return null;
  const keys = Object.keys(material);
  if (keys.length !== 5) return null;
  if (!keys.every((k) => ["name", "rf_properties", "top_height", "display_color", "transparencyEnabled"].includes(k))) return null;
  const canon = understoryOiMaterial(Number(plain[1]), 0);
  if (canon && material.display_color !== canon.display_color && [UNDERSTORY_COLOR, UNDERSTORY_SHADE_COLOR, UNDERSTORY_LEAF_OFF_COLOR, "#A4B56A"].includes(material.display_color)) canon.display_color = material.display_color;
  if (!canon || JSON.stringify(material) !== JSON.stringify(canon)) return null;
  return canon;
}

/**
 * Stem plus a raised crown for one discrete tree.
 * Crown top stays the measured height above local ground. Crown bottom and
 * the stem top are the same clearance. A slope adds that ground under both.
 * Null when the height cannot hold a stem and a crown.
 */
/**
 * Stem height under a crown whose depth is known from its width on the
 * photo (photo-crowns.js): a crown is about as deep as it is wide, so a
 * small head on a tall reading (a palm, a lone eucalyptus top) sits on a
 * long stem instead of a green column to the ground. Never lower than the
 * usual stem, and the crown stays at least 2.5 m deep.
 */
function leafCrownBase(heightM, depthM) {
  const h = roundHeightM(heightM);
  const usual = individualTreeCrownBase(h);
  if (!usual) return 0;
  const depth = Math.max(2.5, Number(depthM) || 0);
  const base = roundTenths(Math.max(usual, h - depth));
  return h - base >= 2.5 ? base : usual;
}

function individualTreeParts(material, groundM, crownM, depthM) {
  if (!material || !isVegetationOiName(material.name) || isLiftedFoliageName(material.name)) return null;
  const height = roundHeightM(material.top_height);
  if (!height) return null;
  let clearance = crownM > 0 ? palmCrownBase(height, crownM) : depthM > 0 ? leafCrownBase(height, depthM) : individualTreeCrownBase(height);
  if (!clearance) return null;
  const tier = String(material.name).indexOf(FOLIAGE_LIGHT_NAME) >= 0 ? "light" : "heavy";
  let thickness = roundTenths(height - clearance);
  let base = materialForVegetation(thickness, tier);
  if (base && Math.abs(Number(base.top_height) - thickness) > 0.05) {
    const nudged = roundTenths(clearance + 0.4);
    const next = roundTenths(height - nudged);
    const retry = next >= 2.5 && nudged >= 2.5 ? materialForVegetation(next, tier) : null;
    if (!retry || Math.abs(Number(retry.top_height) - next) > 0.05) return null;
    clearance = nudged;
    thickness = next;
    base = retry;
  }
  if (!base) return null;
  const localGround = Number(groundM) >= LIFT_LOCAL_M ? roundTenths(groundM) : 0;
  const bottom = roundTenths(localGround + clearance);
  const crownMat = liftedFoliageMaterial(base, bottom);
  const crownClip = liftFoliagePair(base, bottom);
  const trunkMat = trunkOiMaterial(clearance, localGround);
  const trunkClip = trunkClipPair(clearance, localGround);
  if (!crownMat || !crownClip || !trunkMat || !trunkClip) return null;
  const expectTop = roundTenths(localGround + height);
  if (Math.abs(crownMat.top_height - expectTop) > 0.05) return null;
  if (Math.abs(trunkMat.top_height - crownMat.bottom_height) > 0.05) return null;
  return { crownMat, crownClip, trunkMat, trunkClip };
}

function canonicalTrunk(material) {
  if (!material || typeof material !== "object" || Array.isArray(material)) return null;
  if ("itu_material_type" in material || material.transparencyEnabled !== true) return null;
  const lifted = LIFTED_TRUNK_NAME.exec(material.name || "");
  if (lifted) {
    if (!("bottom_height" in material)) return null;
    const keys = Object.keys(material);
    if (keys.length !== 6) return null;
    if (!keys.every((k) => ["name", "rf_properties", "top_height", "bottom_height", "display_color", "transparencyEnabled"].includes(k))) return null;
    const canon = trunkOiMaterial(Number(lifted[1]), Number(lifted[2]));
    if (!canon || JSON.stringify(material) !== JSON.stringify(canon)) return null;
    return canon;
  }
  const plain = TRUNK_NAME.exec(material.name || "");
  if (!plain || "bottom_height" in material) return null;
  const keys = Object.keys(material);
  if (keys.length !== 5) return null;
  if (!keys.every((k) => ["name", "rf_properties", "top_height", "display_color", "transparencyEnabled"].includes(k))) return null;
  const canon = trunkOiMaterial(Number(plain[1]), 0);
  if (!canon || JSON.stringify(material) !== JSON.stringify(canon)) return null;
  return canon;
}

const COMPATIBILITY_MODE = "stock-foliage";

function cloneMaterial(material) {
  return JSON.parse(JSON.stringify(material));
}

const FOLIAGE_HEAVY = foliageOiMaterial(FOLIAGE_HEAVY_NAME, FOLIAGE_HEAVY_COLOR, OI_FOLIAGE_TOP_M, FOLIAGE_HEAVY_DB);
const FOLIAGE_LIGHT = foliageOiMaterial(FOLIAGE_LIGHT_NAME, FOLIAGE_LIGHT_COLOR, OI_FOLIAGE_TOP_M, FOLIAGE_LIGHT_DB);
const STOCK_FOLIAGE_BY_NAME = {
  [FOLIAGE_HEAVY_NAME]: FOLIAGE_HEAVY,
  [FOLIAGE_LIGHT_NAME]: FOLIAGE_LIGHT,
};

function isPoisonedOiName(name) {
  if (!name) return true;
  if (POISONED_OI_NAMES.indexOf(name) >= 0) return true;
  if (/^Foliage \d/.test(name)) return true;
  if (/^Tree Trunk \d/.test(name)) return true;
  if (/^Building \d/.test(name)) return true;
  return false;
}

function isStockFoliageName(name) {
  return name === FOLIAGE_HEAVY_NAME || name === FOLIAGE_LIGHT_NAME;
}

/**
 * Stock "Foliage - Heavy" / "Foliage - Light", or "Foliage - Heavy 14.2".
 * Not the poisoned "Foliage N.N m" form.
 */
function isVegetationOiName(name) {
  if (!name || isPoisonedOiName(name)) return false;
  if (isStockFoliageName(name)) return true;
  if (isLiftedFoliageName(name)) return true;
  return /^Foliage - (?:Heavy|Light) \d+\.\d$/.test(name);
}

function foliageTier(heightM, kind) {
  if (kind === "heavy" || kind === "light") return kind;
  const h = roundHeightM(heightM);
  if (h >= 12) return "heavy";
  if (h > 2) return "light";
  return "heavy";
}

/** 1.2.17 area bins for a roof with no height: a big hall became a tower. */
function legacyUnmeasuredHeightM(areaM2) {
  return areaM2 >= 6000 ? 40 : areaM2 >= 1200 ? 16 : areaM2 >= 400 ? 8 : 4.5;
}

/**
 * A large footprint with no height is far more often a hall, store, or
 * warehouse than a tower: past 1200 m2 it is Two Floor, past 6000 m2 Five
 * Floor. Towers carry a source or lidar height.
 */
function unmeasuredHeightM(areaM2) {
  return areaM2 >= 6000 ? 12 : areaM2 >= 400 ? 8 : 4.5;
}

/**
 * Bucket measured/estimated height into Hamina's four outdoor building materials.
 * Clipboard still uses ZONE_TYPES (incl. foliage / Hotel podium) via pickBuildingTypeId.
 */
function pickOiBuildingTypeId(areaM2, heightM) {
  const h = heightM > 2 ? heightM : require("./export-mode").isSiteTypes() ? unmeasuredHeightM(areaM2) : legacyUnmeasuredHeightM(areaM2);
  if (h >= 24) return "bldg-ten";
  if (h >= 11) return "bldg-five";
  if (h >= 6) return "bldg-two";
  return "bldg-one";
}

/**
 * OpenIntent material is one of the four Hamina Building-* types, unless
 * opts.exactMetres is set (NLS laser, a stacked upper level, a dome or
 * slope piece, or any measured height above the Ten Floor stock). Then it
 * is "Building - H.H" at the measured top_height. Clipboard still keeps
 * the bldg-m-* type.
 */
function materialForBuilding(heightM, areaM2, opts) {
  const exact = measuredBuildingMaterial(heightM);
  const h = exact ? exact.material.top_height : 0;
  const oiId = pickOiBuildingTypeId(areaM2, h);
  const oiType = OI_BUILDING_BY_ID[oiId];
  const clipTypeId = pickBuildingTypeId(areaM2, h);
  const exactOi = opts && opts.exactMetres ? measuredOiBuildingMaterial(h) : null;
  let material = exactOi || oiMaterialFromType(oiType);
  const type = classifyBuildingUse((opts && opts.use) || {});
  // Parking structures already ship as 2 dB/m outdoor "Parking" objects.
  // Leave the building catalog object unchanged.
  if (usesCustomBuildingMaterial(type) && type.id !== "parking" && material) {
    const typed = typedBuildingMaterial(type, material.top_height, material.display_color);
    if (typed) material = typed;
  }
  return {
    material,
    clipType: exact ? exact.clipType : null,
    typeId: exact ? exact.typeId : clipTypeId,
    measured: !!exact,
    exactHeight: exact ? exact.material.top_height : 0,
  };
}

/**
 * Stock Foliage - Heavy / Light when height is missing or within 0.25 m of
 * the picker height (19.68 ft). Otherwise a custom with that stock color and
 * dB/m and the measured top_height (0.1 m). The same inputs always yield the
 * same object, so the area deep-equals its catalog entry.
 */
function materialForVegetation(heightM, kind) {
  const tier = foliageTier(heightM, kind);
  const heavy = tier === "heavy";
  const h = roundHeightM(heightM);
  if (!h || Math.abs(h - OI_FOLIAGE_TOP_M) <= STOCK_HEIGHT_TOL_M) {
    return foliageOiMaterial(
      heavy ? FOLIAGE_HEAVY_NAME : FOLIAGE_LIGHT_NAME,
      foliageTone(tier, OI_FOLIAGE_TOP_M),
      OI_FOLIAGE_TOP_M,
      foliageDb(tier)
    );
  }
  const name = (heavy ? FOLIAGE_HEAVY_NAME : FOLIAGE_LIGHT_NAME) + " " + h.toFixed(1);
  if (!isVegetationOiName(name)) return null;
  return foliageOiMaterial(name, foliageTone(tier, h), h, foliageDb(tier));
}

/** Exact picker object. kind is "heavy" or "light". */
function stockFoliageMaterial(kind) {
  const tier = kind === "light" ? "light" : "heavy";
  return foliageOiMaterial(
    tier === "light" ? FOLIAGE_LIGHT_NAME : FOLIAGE_HEAVY_NAME,
    foliageTone(tier, OI_FOLIAGE_TOP_M),
    OI_FOLIAGE_TOP_M,
    foliageDb(tier)
  );
}

/**
 * Gold building object, exact stock foliage, or the canonical measured custom.
 * A drifted top_height or a poisoned name returns null so that ring is omitted.
 */
function canonicalLiftedBuilding(material) {
  if (!material || typeof material !== "object" || Array.isArray(material)) return null;
  if ("itu_material_type" in material || !("bottom_height" in material)) return null;
  const keys = Object.keys(material);
  if (keys.length !== 5) return null;
  if (!keys.every((k) => ["name", "rf_properties", "top_height", "bottom_height", "display_color"].includes(k))) return null;
  const parsed = LIFTED_BUILDING_NAME.exec(material.name || "");
  if (!parsed) return null;
  const stock = OI_BUILDING_TYPES.find((t) => t.name === "Building - " + parsed[1] + " Floor");
  if (!stock) return null;
  const canon = liftedBuildingMaterial(oiMaterialFromType(stock), material.bottom_height);
  if (!canon || JSON.stringify(material) !== JSON.stringify(canon)) return null;
  return canon;
}

function canonicalLiftedFoliage(material) {
  if (!material || typeof material !== "object" || Array.isArray(material)) return null;
  if ("itu_material_type" in material || !("bottom_height" in material)) return null;
  const keys = Object.keys(material);
  if (keys.length !== 6) return null;
  if (material.transparencyEnabled !== true) return null;
  if (!keys.every((k) => ["name", "rf_properties", "top_height", "bottom_height", "display_color", "transparencyEnabled"].includes(k))) return null;
  const parsed = LIFTED_FOLIAGE_NAME.exec(material.name || "");
  if (!parsed) return null;
  const tier = parsed[1] === "Light" ? "light" : "heavy";
  const thickness = parsed[2] ? Number(parsed[2]) : 0;
  const base = materialForVegetation(thickness, tier);
  if (!base) return null;
  const canon = liftedFoliageMaterial(base, material.bottom_height);
  if (canon && material.display_color !== canon.display_color && allowedFoliageColors(tier).includes(material.display_color)) {
    canon.display_color = material.display_color;
  }
  if (!canon || JSON.stringify(material) !== JSON.stringify(canon)) return null;
  return canon;
}

function canonicalMeasuredBuilding(material) {
  if (!material || typeof material !== "object" || Array.isArray(material)) return null;
  if ("itu_material_type" in material || "bottom_height" in material) return null;
  const keys = Object.keys(material);
  if (keys.length !== 4) return null;
  if (!keys.every((k) => ["name", "rf_properties", "top_height", "display_color"].includes(k))) return null;
  const parsed = MEASURED_BUILDING_NAME.exec(material.name || "");
  if (!parsed) return null;
  const canon = measuredOiBuildingMaterial(Number(parsed[1]));
  if (!canon || JSON.stringify(material) !== JSON.stringify(canon)) return null;
  return cloneMaterial(canon);
}

function canonicalLiftedMeasuredBuilding(material) {
  if (!material || typeof material !== "object" || Array.isArray(material)) return null;
  if ("itu_material_type" in material || !("bottom_height" in material)) return null;
  const keys = Object.keys(material);
  if (keys.length !== 5) return null;
  if (!keys.every((k) => ["name", "rf_properties", "top_height", "bottom_height", "display_color"].includes(k))) return null;
  const parsed = LIFTED_MEASURED_BUILDING_NAME.exec(material.name || "");
  if (!parsed) return null;
  const base = measuredOiBuildingMaterial(Number(parsed[1]));
  if (!base) return null;
  const canon = liftedMeasuredBuildingMaterial(base, material.bottom_height);
  if (!canon || JSON.stringify(material) !== JSON.stringify(canon)) return null;
  return cloneMaterial(canon);
}

/**
 * Outdoor names. "Parking 9.0" is not "Building N.N m".
 * Longer labels are their own alternatives so "Wall" does not eat "Retaining wall".
 */
const OUTDOOR_SPECS = {
  parking: { label: "Parking", db: 2, color: "#B0B8C0", transparent: false },
  wall: { label: "Wall", db: 8, color: "#8E8680", transparent: false },
  fence: { label: "Fence", db: 1, color: "#9AA3AD", transparent: false },
  retaining: { label: "Retaining wall", db: 6, color: "#7A736C", transparent: false },
  hedge: { label: "Hedge", db: 1, color: "#6FA84A", transparent: true },
  pole: { label: "Light pole", db: 10, color: "#FFC20E", transparent: false },
  water: { label: "Water", db: 0.1, color: "#3D7EA6", transparent: false },
  guideway: { label: "Guideway", db: 9, color: "#6A6560", transparent: false },
  bridge: { label: "Bridge", db: 9, color: "#736E68", transparent: false },
  rv: { label: "RV", db: 12, color: "#8A9098", transparent: false },
  trailer: { label: "Trailer", db: 12, color: "#A39888", transparent: false },
  semi: { label: "Semi", db: 12, color: "#5E656C", transparent: false },
  storage: { label: "Storage", db: 3, color: "#8C8478", transparent: false },
  boat: { label: "Boat", db: 6, color: "#3E6A86", transparent: false },
  car: { label: "Car", db: 6, color: "#9AA0A6", transparent: false },
  rtu: { label: "Rooftop unit", db: 9, color: "#6E7881", transparent: false },
};

/**
 * RVs and travel trailers on /dev hosts: 9 dB/m at 5 GHz. Across a drawn
 * width of 2.6 to 3.2 m that is 23 to 29 dB, the range measured for a van
 * or semi trailer blocking a 5.9 GHz link (about 20 and 27 dB) and twice
 * the 3GPP car entry loss (9 dB). 12 dB/m gave 31 to 38 dB over the same
 * widths. Production keeps 12.
 */
const RV_DEV_DB = 9;

function specDb(kind, spec) {
  if ((kind === "rv" || kind === "trailer") && require("./export-mode").isSiteTypes()) return RV_DEV_DB;
  return spec.db;
}

/** OpenIntent 2.0.1 material heights are minimum 0. A 0.1 m sheet is the thin water top. */
const WATER_SHEET_M = 0.1;
/** A car layer is 1.5 m. A usual custom at or under 2 m does not import, same exception as water. */
const CAR_LAYER_M = 1.5;
/**
 * A rooftop unit is a metal cabinet a metre or more tall. Like the car layer
 * it may be under 2 m thick, because it is always lifted onto a roof, so its
 * top height from floor is the roof plus the unit.
 */
const RTU_MIN_M = 1;
const RTU_MAX_M = 6;

const OUTDOOR_LABELS = "Rooftop unit|Parking|Retaining wall|Light pole|Guideway|Bridge|Trailer|Storage|Wall|Fence|Hedge|Water|Semi|Boat|Car|RV";
const OUTDOOR_NAME = new RegExp("^(" + OUTDOOR_LABELS + ") (\\d+\\.\\d)$");
const LIFTED_OUTDOOR_NAME = new RegExp("^(" + OUTDOOR_LABELS + ") (\\d+\\.\\d) @ (\\d+\\.\\d)$");

function outdoorKindFromLabel(label) {
  if (label === "Parking") return "parking";
  if (label === "Wall") return "wall";
  if (label === "Fence") return "fence";
  if (label === "Retaining wall") return "retaining";
  if (label === "Hedge") return "hedge";
  if (label === "Light pole") return "pole";
  if (label === "Water") return "water";
  if (label === "Guideway") return "guideway";
  if (label === "Bridge") return "bridge";
  if (label === "RV") return "rv";
  if (label === "Trailer") return "trailer";
  if (label === "Semi") return "semi";
  if (label === "Storage") return "storage";
  if (label === "Boat") return "boat";
  if (label === "Car") return "car";
  if (label === "Rooftop unit") return "rtu";
  return "";
}

function isOutdoorOiName(name) {
  return OUTDOOR_NAME.test(name || "");
}

function isLiftedOutdoorName(name) {
  return LIFTED_OUTDOOR_NAME.test(name || "");
}

const POLE_MIN_DRAW_M = 3;
const POLE_MAX_DRAW_M = 45;

/**
 * Custom outdoor object. Water is a 0.1 m sheet: OpenIntent rejects a
 * negative height, and bottom_height 0 does not import. A pole keeps a
 * tagged height only inside 8–12 m; otherwise it is 9 m. A fence tagged
 * 1.8 m falls back to 2.1 m because roundHeightM rejects a custom at or
 * under 2 m. Water is a 0.1 m sheet, and a car lot is a 1.5 m layer.
 * Those two are the exceptions. A fence still rises to 2.1 m.
 */
function outdoorHeight(kind, heightM) {
  if (kind === "water") return WATER_SHEET_M;
  if (kind === "car") return CAR_LAYER_M;
  if (kind === "rtu") {
    const n = Math.round(Number(heightM) * 10) / 10;
    return n >= RTU_MIN_M && n <= RTU_MAX_M ? n : 0;
  }
  const round = kind === "parking" ? roundBuildingHeightM : roundHeightM;
  const h = round(heightM);
  // A pole keeps a measured or tagged height from a short post to a
  // high-mast light. Only a missing or implausible height falls back to 9 m.
  if (kind === "pole") {
    if (h >= POLE_MIN_DRAW_M && h <= POLE_MAX_DRAW_M) return h;
    return 9;
  }
  if (h) return h;
  if (kind === "parking") return 9;
  if (kind === "wall") return 2.5;
  if (kind === "fence" || kind === "hedge") return 2.1;
  if (kind === "retaining") return 3;
  if (kind === "guideway") return 4.5;
  if (kind === "bridge") return 2.1;
  if (kind === "rv") return 3.5;
  if (kind === "trailer") return 3.2;
  if (kind === "semi") return 4.1;
  if (kind === "storage") return 0;
  if (kind === "boat") return 3.5;
  return 0;
}

function outdoorMaterial(kind, heightM) {
  const spec = OUTDOOR_SPECS[kind];
  if (!spec) return null;
  const h = outdoorHeight(kind, heightM);
  if (kind === "water") {
    if (h !== WATER_SHEET_M) return null;
  } else if (kind === "car") {
    if (h !== CAR_LAYER_M) return null;
  } else if (kind === "rtu") {
    if (!(h >= RTU_MIN_M && h <= RTU_MAX_M)) return null;
  } else if (!(h > 2)) return null;
  const name = spec.label + " " + h.toFixed(1);
  if (isPoisonedOiName(name) || !isOutdoorOiName(name)) return null;
  if (spec.transparent) return foliageOiMaterial(name, spec.color, h, specDb(kind, spec));
  return oiMaterial(name, spec.color, h, specDb(kind, spec));
}

function liftedOutdoorMaterial(base, bottomM) {
  if (!base || !isOutdoorOiName(base.name)) return null;
  const bottom = roundTenths(bottomM);
  if (!(bottom >= LIFT_LOCAL_M)) return null;
  const thickness = Number(base.top_height);
  const parsed = OUTDOOR_NAME.exec(base.name || "");
  const kind = parsed ? outdoorKindFromLabel(parsed[1]) : "";
  if (kind === "water") {
    if (Number(parsed[2]) !== WATER_SHEET_M) return null;
  } else if (kind === "car") {
    if (Number(parsed[2]) !== CAR_LAYER_M) return null;
  } else if (kind === "rtu") {
    if (!(thickness >= RTU_MIN_M && thickness <= RTU_MAX_M)) return null;
  } else if (!(thickness > 2)) return null;
  const top = roundTenths(bottom + thickness);
  const mat = {
    name: base.name + " @ " + bottom.toFixed(1),
    rf_properties: { attenuation_per_m: base.rf_properties.attenuation_per_m },
    top_height: top,
    bottom_height: bottom,
    display_color: base.display_color,
  };
  if (base.transparencyEnabled === true) mat.transparencyEnabled = true;
  if (!isLiftedOutdoorName(mat.name)) return null;
  return mat;
}

function canonicalOutdoor(material) {
  if (!material || typeof material !== "object" || Array.isArray(material)) return null;
  if ("itu_material_type" in material || "bottom_height" in material) return null;
  const parsed = OUTDOOR_NAME.exec(material.name || "");
  if (!parsed) return null;
  const kind = outdoorKindFromLabel(parsed[1]);
  const spec = OUTDOOR_SPECS[kind];
  if (!spec) return null;
  const h = Number(parsed[2]);
  const name = spec.label + " " + h.toFixed(1);
  const canon = spec.transparent
    ? foliageOiMaterial(name, spec.color, h, specDb(kind, spec))
    : oiMaterial(name, spec.color, h, specDb(kind, spec));
  if (!canon || JSON.stringify(material) !== JSON.stringify(canon)) return null;
  return cloneMaterial(canon);
}

function canonicalLiftedOutdoor(material) {
  if (!material || typeof material !== "object" || Array.isArray(material)) return null;
  if ("itu_material_type" in material || !("bottom_height" in material)) return null;
  const parsed = LIFTED_OUTDOOR_NAME.exec(material.name || "");
  if (!parsed) return null;
  const kind = outdoorKindFromLabel(parsed[1]);
  const spec = OUTDOOR_SPECS[kind];
  if (!spec) return null;
  const base = spec.transparent
    ? foliageOiMaterial(spec.label + " " + Number(parsed[2]).toFixed(1), spec.color, Number(parsed[2]), specDb(kind, spec))
    : oiMaterial(spec.label + " " + Number(parsed[2]).toFixed(1), spec.color, Number(parsed[2]), specDb(kind, spec));
  const canon = liftedOutdoorMaterial(base, Number(parsed[3]));
  if (!canon || JSON.stringify(material) !== JSON.stringify(canon)) return null;
  return cloneMaterial(canon);
}

function canonicalAreaMaterial(material) {
  if (!material || typeof material !== "object" || Array.isArray(material)) return null;
  if ("itu_material_type" in material) return null;
  if (isUnderstoryOiName(material.name)) return canonicalUnderstory(material);
  if (isTrunkOiName(material.name)) return canonicalTrunk(material);
  if (isLiftedPodiumName(material.name)) return canonicalLiftedPodium(material);
  if (isPodiumName(material.name)) return canonicalPodium(material);
  if (isLiftedOutdoorName(material.name)) return canonicalLiftedOutdoor(material);
  if (isOutdoorOiName(material.name)) return canonicalOutdoor(material);
  if ("bottom_height" in material) {
    if (isLiftedFoliageName(material.name)) return canonicalLiftedFoliage(material);
    if (isLiftedUseBuildingName(material.name)) return canonicalLiftedUseBuilding(material);
    if (isLiftedMeasuredBuildingName(material.name)) return canonicalLiftedMeasuredBuilding(material);
    return canonicalLiftedBuilding(material);
  }
  const name = material.name;
  if (isUseBuildingName(name)) return canonicalUseBuilding(material);
  if (isMeasuredBuildingOiName(name)) return canonicalMeasuredBuilding(material);
  if (OI_BUILDING_NAMES.includes(name)) {
    const cat = buildingCatalog().find((m) => m.name === name);
    if (!cat || JSON.stringify(material) !== JSON.stringify(cat)) return null;
    return cloneMaterial(cat);
  }
  if (isStockFoliageName(name)) {
    const tier = name === FOLIAGE_LIGHT_NAME ? "light" : "heavy";
    const cat = stockFoliageMaterial(tier);
    if (cat && material.display_color !== cat.display_color && allowedFoliageColors(tier).includes(material.display_color)) {
      cat.display_color = material.display_color;
    }
    if (!cat || JSON.stringify(material) !== JSON.stringify(cat)) return null;
    return cloneMaterial(cat);
  }
  if (!isVegetationOiName(name)) return null;
  const kind = name.indexOf(FOLIAGE_HEAVY_NAME) === 0 ? "heavy" : "light";
  const canon = materialForVegetation(material.top_height, kind);
  if (canon && material.display_color !== canon.display_color && allowedFoliageColors(kind).includes(material.display_color)) {
    canon.display_color = material.display_color;
  }
  if (!canon || JSON.stringify(material) !== JSON.stringify(canon)) return null;
  return cloneMaterial(canon);
}

function stockMaterials() {
  return ZONE_TYPES.map((t) => oiMaterialFromType(t));
}

function buildingCatalog() {
  return OI_BUILDING_TYPES.map((t) => oiMaterialFromType(t));
}

/** Gold building objects. Vegetation entries are added per measured height by documentMaterials. */
function catalogMaterials() {
  return buildingCatalog();
}

/**
 * Document catalog. Buildings are always the gold prefix.
 * Each measured vegetation object is included only when an area uses it, so a
 * buildings-only zip stays the four gold objects.
 */
function vegetationSortKey(name) {
  if (name === FOLIAGE_HEAVY_NAME) return "0000000";
  if (name === FOLIAGE_LIGHT_NAME) return "1000000";
  const m = /^Foliage - (Heavy|Light) (\d+\.\d)$/.exec(name || "");
  if (!m) return String(name || "");
  return (m[1] === "Heavy" ? "0" : "1") + Number(m[2]).toFixed(1).padStart(6, "0");
}

function measuredBuildingSortKey(name) {
  const m = /^Building - (\d+\.\d)/.exec(name || "");
  return m ? Number(m[1]) : 0;
}

function podiumKey(mat) {
  return mat.name + "\n" + mat.top_height + "\n" + (mat.bottom_height == null ? "" : mat.bottom_height);
}

function documentMaterials(areas) {
  const veg = new Map();
  const lifted = new Map();
  const measured = new Map();
  const trunks = new Map();
  const outdoor = new Map();
  const podiums = new Map();
  for (const a of areas || []) {
    const mat = a && a.area_material;
    if (!mat || typeof mat !== "object") continue;
    if (isPodiumName(mat.name)) {
      const canon = canonicalPodium(mat);
      if (canon) podiums.set(podiumKey(canon), canon);
      continue;
    }
    if (isLiftedPodiumName(mat.name)) {
      const canon = canonicalLiftedPodium(mat);
      if (canon && !lifted.has(podiumKey(canon))) lifted.set(podiumKey(canon), canon);
      continue;
    }
    if (isLiftedOutdoorName(mat.name) || isOutdoorOiName(mat.name)) {
      const canon = isLiftedOutdoorName(mat.name) ? canonicalLiftedOutdoor(mat) : canonicalOutdoor(mat);
      if (!canon) continue;
      if ("bottom_height" in canon) {
        if (!lifted.has(canon.name)) lifted.set(canon.name, canon);
      } else if (!outdoor.has(canon.name)) outdoor.set(canon.name, canon);
      continue;
    }
    if (isTrunkOiName(mat.name) || isUnderstoryOiName(mat.name)) {
      const canon = isUnderstoryOiName(mat.name) ? canonicalUnderstory(mat) : canonicalTrunk(mat);
      if (!canon) continue;
      if ("bottom_height" in canon) {
        if (!lifted.has(canon.name)) lifted.set(canon.name, canon);
      } else if (!trunks.has(canon.name)) trunks.set(canon.name, canon);
      continue;
    }
    if (isVegetationOiName(mat.name) && !isLiftedFoliageName(mat.name)) {
      if (!veg.has(mat.name)) veg.set(mat.name, JSON.parse(JSON.stringify(mat)));
      continue;
    }
    if (isUseBuildingName(mat.name)) {
      const canon = canonicalUseBuilding(mat);
      if (canon && !measured.has(canon.name)) measured.set(canon.name, canon);
      continue;
    }
    if (isMeasuredBuildingOiName(mat.name)) {
      const canon = canonicalMeasuredBuilding(mat);
      if (canon && !measured.has(canon.name)) measured.set(canon.name, canon);
      continue;
    }
    const canon = isLiftedUseBuildingName(mat.name)
      ? canonicalLiftedUseBuilding(mat)
      : isLiftedBuildingName(mat.name)
      ? canonicalLiftedBuilding(mat)
      : isLiftedMeasuredBuildingName(mat.name)
        ? canonicalLiftedMeasuredBuilding(mat)
        : isLiftedFoliageName(mat.name)
          ? canonicalLiftedFoliage(mat)
          : null;
    if (!canon) continue;
    const key = canon.name;
    if (!lifted.has(key)) lifted.set(key, canon);
  }
  const measuredList = Array.from(measured.values()).sort((a, b) => {
    const d = measuredBuildingSortKey(a.name) - measuredBuildingSortKey(b.name);
    if (d) return d;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  const slope = Array.from(lifted.values()).sort((a, b) => {
    if (a.bottom_height !== b.bottom_height) return a.bottom_height - b.bottom_height;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  const extra = Array.from(veg.values()).sort((a, b) => {
    const ka = vegetationSortKey(a.name);
    const kb = vegetationSortKey(b.name);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const trunkList = Array.from(trunks.values()).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const outdoorList = Array.from(outdoor.values()).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const podiumList = Array.from(podiums.values()).sort((a, b) => {
    if (a.top_height !== b.top_height) return a.top_height - b.top_height;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return buildingCatalog().concat(podiumList, measuredList, slope, extra, trunkList, outdoorList);
}

module.exports = {
  roundHeightM,
  roundBuildingHeightM,
  measuredExceedsStock,
  buildingColor,
  BUILDING_NEUTRAL_COLOR,
  BUILDING_COLOR_SHORT,
  BUILDING_COLOR_LOW,
  BUILDING_COLOR_MID,
  BUILDING_COLOR_TALL,
  BUILDING_COLOR_TOWER,
  PODIUM_COLOR,
  PODIUM_NAME,
  asPodium,
  isPodiumName,
  isLiftedPodiumName,
  measuredBuildingMaterial,
  measuredFoliageMaterial,
  measuredTrunkMaterial,
  individualTreeCrownBase,
  leafCrownBase,
  palmCrownBase,
  individualTreeParts,
  trunkOiMaterial,
  trunkClipPair,
  isTrunkOiName,
  standUnderstoryM,
  UNDERSTORY_DB,
  understoryOiMaterial,
  understoryClipPair,
  isUnderstoryOiName,
  materialForBuilding,
  measuredOiBuildingMaterial,
  liftedMeasuredBuildingMaterial,
  isMeasuredBuildingOiName,
  isLiftedMeasuredBuildingName,
  liftPickedBuilding,
  liftedBuildingMaterial,
  liftedFoliageMaterial,
  liftFoliagePair,
  isLiftedBuildingName,
  isLiftedFoliageName,
  materialForVegetation,
  stockFoliageMaterial,
  canonicalAreaMaterial,
  isVegetationOiName,
  isStockFoliageName,
  isPoisonedOiName,
  outdoorMaterial,
  liftedOutdoorMaterial,
  outdoorHeight,
  WATER_SHEET_M,
  CAR_LAYER_M,
  isOutdoorOiName,
  isLiftedOutdoorName,
  OUTDOOR_SPECS,
  pickOiBuildingTypeId,
  stockMaterials,
  catalogMaterials,
  documentMaterials,
  buildingCatalog,
  OI_BUILDING_TYPES,
  OI_BUILDING_NAMES,
  OI_VEGETATION_NAMES,
  OI_FOLIAGE_TOP_M,
  FOLIAGE_HEAVY_NAME,
  FOLIAGE_LIGHT_NAME,
  POISONED_OI_NAMES,
  COMPATIBILITY_MODE,
};
