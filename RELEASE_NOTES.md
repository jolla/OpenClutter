# OpenClutter v1.3.116

Released Dec 21, 2026 on openclutter.com. dev.openclutter.com runs the same build.

## What's new

- **Lower tree attenuation.** Trees block less of the signal at 5 GHz: Heavy canopy 0.50, Light canopy 0.35 and Understory 0.15 dB/m, with trunks at 2.0 dB/m.
- **Leaves On/Off.** A Leaves: On | Off toggle under the Foliage option switches trees to winter, leaf-off attenuation (Heavy 0.25, Light 0.15, Understory 0.10 dB/m, trunks 2.0). Leaves Off applies to all canopy and uses a translucent winter palette with slightly inset, lifted crowns. The choice goes through the API, OpenIntent and the clipboard as leaves "on" or "off".
- **Cleaner 3D trees.** Stacked crowns and the understory under them no longer overlap in 3D. The pale understory slabs are now darker shade tucked under the crowns, crowns use three shades of green, upper stacked crown bands taper, and large crown slabs are split into smaller inset crowns.
- **Export button hint.** Hovering a disabled Export OpenIntent button shows why it is disabled. While a new, unfinished polygon has only 1 or 2 corners, Export stays off instead of answering a click with an open-polygon error (feedback #25).

## Data

No new map data in this release.

## Git / deploy

- Tag v1.3.116 on main; dev is at the same commit.
- leaves "off" in the export request selects Leaf-Off; the default is Leaf-On.
- The 1.3.89 roof repair, the detection preview, and forest=crowns or merge stay on dev.openclutter.com only. Cars stay off.
- Fly worker openclutter-export is redeployed from this commit. Rollback target if smoke fails: v142; Netlify prod deploy 6b200313fa5142dfc839be97.

# OpenClutter v1.3.113

Released Dec 14, 2026 on openclutter.com. dev.openclutter.com runs the same build.

## What's new

- **Terrain outside the US.** England, Finland, Flanders and the Netherlands read open national lidar bare earth instead of the 30 m Copernicus surface, so sites sit on real ground instead of roofs and trees. England reads the Environment Agency 1 m tiles from an open cloud copy. Elsewhere terrain stays Copernicus GLO-30.
- **Rooftop units.** Air conditioners and equipment boxes the lidar sees on flat roofs are added as short attenuating objects on top of the roof (US only).
- **Tree heights from lidar.** A crown's height is the lidar canopy height under it, also for stands and bands.
- **Taller buildings where the lidar says so.** A building drawn shorter than its lidar roof (a stock two-floor height on a taller office) is raised to the roof height.
- **Bare-soil check.** Old lidar canopy over a cleared lot, clay road or graded slope that the current photo shows as bare soil is left out.
- **Parking lot island trees.** Trees on parking lot islands inside a large canopy area are no longer left out (feedback #24).

## Data

No new map data in this release. Open national DTMs: EA LIDAR Composite DTM (OGL), AHN, DHMV II, NLS Finland.

## Git / deploy

- Tag v1.3.113 on main; dev is at the same commit.
- Each new switch turns off per request (bareEarthDtm, bareSoilCanopy, rooftopUnits, treeHeightLidar, lidarRaiseHeights, blockParts set to false).
- The Netlify backup function on production gets MALLOC_ARENA_MAX=2, as on /dev.
- The 1.3.89 roof repair, the detection preview, and forest=crowns or merge stay on dev.openclutter.com only. Cars stay off.
- Fly worker openclutter-export is redeployed from this commit. Rollback target if smoke fails: v141 / deployment-01M8S36PYPRE8ADVC4SWX7M3T5; Netlify prod deploy 6b0ee5c53b0d4957e5d27e13.

# OpenClutter v1.3.103

Released Nov 30, 2026 on openclutter.com. dev.openclutter.com runs the same build.

## What's new

- **Zip names.** The download is named for the drawn area, the city or region, the size, and the date (for example Williams-KOA_Williams-AZ_22ha_20261130.zip). An unsearched draw prefers the enclosing resort or park.
- **Steadier backup exports.** A large export that falls back to the 1 GB Netlify server is more likely to finish, keeps the world cover tree map, and fails with a clear message if it does stop. A warm function reused after a heavy export no longer runs out of room.
- **Repeat exports.** Exporting the same site again keeps the fine terrain grid, so Copy terrain and buildings stay the same.

## Data

No new map data in this release.

## Git / deploy

- Tag `v1.3.103` on `main`; `dev` is at the same commit.
- The 1.3.89 roof repair, the detection preview, and forest=crowns or merge stay on dev.openclutter.com only. Cars stay off.
- Fly worker `openclutter-export` is redeployed from this commit. Rollback target if smoke fails: v137 / deployment-01M875RWDR2C8EZJKCQYPWN1HB; Netlify prod deploy 6b05b971e65ee8d73289adf0.

# OpenClutter v1.3.88

Released Nov 23, 2026 on openclutter.com. dev.openclutter.com runs the same build.

## What's new

- **Adaptive terrain.** Copy terrain follows the native elevation grid on steep or curved ground (pit walls, ski runs) instead of a fixed lattice. ?adaptiveTerrain=0 turns it off.
- **Larger exports.** Up to 14 MB (8.37 MB of OpenIntent JSON plus the map image), so large wooded sites keep more of their canopy.
- **Overture street map and buildings.** Roads, parking, water, woods, barriers, and lights come from Overture Maps (release 2026-11-18.0), with a smaller OpenStreetMap query for campgrounds, palms, and other gaps.
- **Worldwide building outlines.** Exports outside the US add Microsoft's global building outlines, and the false USA data note is gone.
- **Steadier results.** Brief outages of the aerial map, building outlines, street map, ground, and lidar are retried and cached, so the same site gives the same result. An empty OpenStreetMap answer is no longer taken as complete, and a hung street-map read stops at its 30 second deadline.
- **Faster exports.** Waterfront, city, and hillside exports finish sooner (for example Sydney 126 s to 50 s, Seattle 116 s to 74 s).
- **Trees.** Floating trees are reseated on the ground, trees that grew together are split, tile-shaped woods and stale lidar crowns over open ground are cleaned up, and tropical woods are not shortened.
- **Fewer false objects.** Fewer false buildings from parcels, parking lots, parks, and rail lines; bridges no longer raise a whole road.
- **Wall materials.** Buildings get per-type wall materials (wood frame, shed, carport, masonry, big-box, civic, glass, metal warehouse) from OSM and Overture tags.
- **What's new.** A dated, larger, resizable What's new box. The Hamina steps lead with drag-and-drop import and say Copy terrain needs Planner Plus.

## Data

Overture Maps release 2026-11-18.0 for buildings and the street map. Microsoft Global ML building footprints outside the US.

## Git / deploy

- Tag `v1.3.88` on `main`; `dev` is at the same commit.
- The detection preview and forest=crowns or merge stay on dev.openclutter.com only. Cars stay off.
- Fly worker `openclutter-export` is redeployed from this commit. Rollback target if smoke fails: v128 / deployment-01M7JW2RWTAHGAN68MVRD40ZF3.

# OpenClutter v1.3.38

Released Nov 16, 2026 on openclutter.com. dev.openclutter.com runs the same build.

## What's new

- **True scale.** Buildings and clutter export at their real size at every latitude.
- **Hamina project type.** An OpenIntent import sets the project to Outdoor (Trees / Foliage) when the area has tree cover, or Outdoor (Open) when it does not.
- **Turn the export box.** A finished box has a turn handle; the export comes out square to the turned box, including Copy terrain. ?rotate=0 hides the handle.
- **Clear the area.** A muted trash can next to the box clears it.
- **Search auto-fill.** After you draw a box, the search field fills with the nearest landmark and the city. A name you type yourself is left alone.
- **Water and Cars.** Those options are off the settings panel; exports leave both off.
- **Hillside trees (feedback #20).** Woods on a sloped hill sit on the floor instead of under it.
- **Turned terrain paste (feedback #21).** Copy terrain from a turned box pastes into Planner Plus.
- **Steadier street-map reads.** A hanging OpenStreetMap server is dropped after about 20 seconds, so a small export no longer waits a minute on a dead server.
- **Terrain and Copy terrain fixes.** US terrain retries the national elevation source before falling back; no fake trees on crater walls or pit benches; one level surface per lake or pond; Copy terrain floors stay at or under 1000 m.

## Data

No new map data in this release.

## Git / deploy

- Tag `v1.3.38` on `main`; `dev` is at the same commit.
- Adaptive terrain, the forest=crowns style and the 14 MB /dev JSON budget stay on dev.openclutter.com only.

# OpenClutter v1.3.20

Released Nov 9, 2026 on openclutter.com. dev.openclutter.com runs the same build.

## What's new

- **Resize from a corner.** Drag a corner of a finished box to resize it; the opposite corner stays put.
- **Move and clear.** Drag inside a finished box to move it. The small x by its corner, Delete or Backspace clears it.
- **Light pole map notes (feedback #14).** Copy terrain adds a map note at each light pole, so poles are easy to find. The OpenIntent file is unchanged.
- **RVs at point-mapped campgrounds (feedback #15).** A campground mapped only as a point now gets its RVs read from the photo (Williams AZ KOA: 0 to 30 RVs).
- **Sea and large water.** The sea and big rivers or lakes that run past the drawn area are drawn as water.
- **Turned export box (feedback #18).** Open the page with ?rotate=1 to get a turn handle on the box; the export comes out square to the turned box.
- **Smoother tree edges.** Forest outlines follow the crowns instead of stair steps on the height grid.
- **Anonymous usage counts.** Page views and exports are counted by day, week and month with no cookies and no stored IP addresses.

## Data

No new map data in this release.

## Git / deploy

- Tag `v1.3.20` on `main`; `dev` is at the same commit.
- True ground meters (trueMetres), adaptive terrain and the forest=crowns style stay on dev.openclutter.com only.

# OpenClutter v1.3.18

Released Nov 5, 2026 on openclutter.com. dev.openclutter.com runs the same build.

## What's new

- **Steadier street-map reads.** The OpenStreetMap read (Overpass) asks one server at a time, in order, and leaves a server alone for 30 minutes when it blocks this site, so an export no longer fails when the main server is overloaded.
- **Stale map note.** When an export had to use a street-map copy more than 3 days old, the export says so and names the copy's date.
- **Fence fix (from v1.3.16).** A slanted fence cut by the map edge stays on its line instead of stretching across a road.

## Data

No new map data in this release.

## Git / deploy

- Tag `v1.3.18` on `main`; `dev` is at the same commit.
- Sea and river water sides (seaWater), light pole map notes (poleNotes), campground points (campNodes), true ground meters (trueMetres), adaptive terrain and the forest=crowns style stay on dev.openclutter.com only.

# OpenClutter v1.3.13

Released Nov 2, 2026 on openclutter.com and dev.openclutter.com.

## What's new

- **Forests follow the canopy.** Large forests are cut along canopy height bands instead of a grid of about 50 m squares, so tree tops no longer step at every block edge and the file is smaller.
- **Tall trees in leaf-off photos.** Trees 12 m and taller are no longer cleared when a winter photo shows bare branches over leaf litter.
- **Water edges.** No RVs on the deck around a covered pool, and no trees standing in a mapped pond.

## Data

No new map data in this release. Buildings read Overture release 2026-10-21.0.

## Git / deploy

- Tag `v1.3.13` on `main`; `dev` is at the same commit.
- True ground meters (trueMetres), adaptive terrain and the forest=crowns style stay on dev.openclutter.com only.

# OpenClutter v1.3.0

Released Oct 30, 2026 on openclutter.com and dev.openclutter.com.

## What's new

- **Feedback button.** A Feedback button in the bottom-right corner sends a bug report or idea, with up to 3 screenshots and an optional email for a reply. Reports go privately to the OpenClutter team.
- **Shareable links.** The address bar keeps the map view and the drawn box, so a site can be bookmarked or sent to someone and opens ready to export.
- **Clearer network messages.** When a company firewall or proxy blocks part of the site, the page says which step was blocked and suggests another network instead of failing silently. Feedback and Export check this up front.
- **Place labels.** Country, state, city and town names show on the draw map when zoomed out. They are never part of the export.
- **Better RV parks.** More trailers are found in shade and on pale concrete, roof fragments are no longer counted as extra RVs, and old building outlines on empty pads are left out.
- **Better tree crowns.** Crowns follow the leaves on the aerial photo, so tree cover is closer to what is really there.
- **Tower heights.** New towers keep their real height when the lidar flight is older than the building.
- **Copy terrain.** Terrain lines up with the imported map, the Copy terrain button is always shown after an export, and a new Terrain JSON link beside Download again saves the same terrain file.

## Data

No new map data in this release. Buildings read Overture release 2026-10-21.0.

## Git / deploy

- Tag `v1.3.0` on `main`; `dev` is at the same commit.
- Full history in CHANGELOG.md.

# OpenClutter v1.0.0

Production freeze of the working **buildings → Hamina OpenIntent** import.

## Highlights

- Search an address, draw a bbox, export one OpenIntent zip.
- Map + building `attenuation_areas` import in Hamina (Building - One/Two/Five/Ten Floor).
- Floorplan height matches Hamina outdoor default (2.5 m / 8.202 ft).
- Esri content grid preserved; isotropic meter frame via `unifyFrameMpu`.
- Trees and exact measured heights remain on `hamina-clipboard.json` (paste).

## Git / deploy

- Tag: `v1.0.0` on `main` tip that shipped PR #22.
- Long-lived `dev` branch for post-1.0 experiments.
- Production: https://openclutter.netlify.app (`main` only).
- Dev entry: https://openclutter.netlify.app/dev → https://dev--openclutter.netlify.app

## Upgrade / promote

Merge `dev` → `main` only when ready to cut a new production release; tag the new tip.
