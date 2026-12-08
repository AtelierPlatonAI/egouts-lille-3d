# Contract: egouts-lille-3d

Goal: from a street photo of a manhole cover in Lille, show the sewer network under it in 3D,
then zoom out to the whole network of the Métropole Européenne de Lille (MEL).
Two deliverables: a public static web app (GitHub Pages, `docs/`) usable on a phone by a sewer
worker, and a 4:5 LinkedIn video filmed from that same app.

Language: all on-screen text in FRENCH (audience is French). Code, identifiers, comments in English.
Never use the em dash or en dash characters anywhere (text, captions, comments). Use commas, colons, parentheses.

## 1. Sources (all open data)
- Network: MEL, PLUi annex, collection `mel_plu:ass_gravit` (gravity sewer pipes, ~202 537 features),
  OGC API Features `https://data.lillemetropole.fr/geoserver/ogc/features/v1/collections/mel_plu:ass_gravit/items`
  (`f=application/geo%2Bjson`, `limit<=5000`, `startIndex`, `bbox=lon1,lat1,lon2,lat2`). Fields:
  `code_obj`, `type_label_lvl1` (UN = Unitaire, EU = Eau usée, EP = Eau pluviale), `type_text_lvl1`, `c_insee`.
  No depth, no diameter, no manholes in the data. Manholes (regards) = pipe end points.
- Ground altitude: IGN RGE ALTI via WMS raster, float32 grid:
  `https://data.geopf.fr/wms-r?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES&STYLES=&CRS=EPSG:2154&BBOX=xmin,ymin,xmax,ymax&WIDTH=w&HEIGHT=h&FORMAT=image/x-bil;bits=32`
  (little-endian float32, row 0 = north). Tested OK. Use 2 m to 5 m pixels.
- Buildings: IGN BD TOPO, WFS with CORS (`access-control-allow-origin: *`), fetched LIVE by the browser:
  `https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&TYPENAMES=BDTOPO_V3:batiment&OUTPUTFORMAT=application/json&SRSNAME=EPSG:2154&BBOX=xmin,ymin,xmax,ymax,urn:ogc:def:crs:EPSG::2154&COUNT=5000`
  Useful properties: `hauteur` (m, may be null: default 9 m), geometry MultiPolygon with Z (roof altitude).
- Photo: Panoramax, MEL pictures, Licence Ouverte 2.0. Chosen one: `data/photo/ballon.jpg` + `ballon.json`
  (rue du Ballon, Lille, azimuth 96 deg, pitch -12.2 deg, cover at pixel ~[1200, 1865] of 2448x2048).
- Address search in the app: BAN `https://api-adresse.data.gouv.fr/search/?q=...&limit=5` (CORS OK,
  returns lon/lat and Lambert-93 `x`, `y` in properties).

## 2. Coordinates
- Planimetry: Lambert-93 (EPSG:2154), meters. Local origin `X0 = 704000`, `Y0 = 7059000`.
- three.js world: `x = X - X0` (east), `y = altitude NGF in meters` (up), `z = -(Y - Y0)` (north is -z).
- Browser GPS gives lon/lat: `docs/app/geo.js` implements Lambert-93 forward (GRS80, standard IGN formulas).
  Python uses pyproj. Both must agree within 0.05 m (test on 3 points).

## 3. Depth estimation (tools/depth.py), stated as an ESTIMATE everywhere
- Graph: nodes = pipe end points, snapped with 0.5 m tolerance. Flow direction = digitizing order
  (first vertex upstream). Checked on central Lille: where terrain differs by more than 0.3 m between
  ends, 1156 pipes go downhill and 480 uphill, so this is an assumption, said as such.
- `g(n)` = ground altitude at node (bilinear on the DEM).
- Parameters: `COVER_MIN = 1.5` m (invert at least 1.5 m below ground), `SLOPE_MIN = 0.003` m/m,
  `DEPTH_CAP = 3.0` m. Chosen by grid search on the west half of Saint-Quentin-en-Yvelines storm pipes
  (tools/calibrate_sqy.py) and measured on the east half never seen during the search; the published error
  is the east half error, next to a constant-depth reference.
- Invert `inv(n)`: process nodes in topological order (break cycles by dropping DFS back edges, count them):
  `inv(n) = min(g(n) - COVER_MIN, min over incoming pipes p from u: inv(u) - SLOPE_MIN * length(p))`,
  then if `g(n) - inv(n) > DEPTH_CAP`: `inv(n) = g(n) - DEPTH_CAP` and flag the node `capped`
  (a lift station is likely there). Depth `d(n) = g(n) - inv(n)`.
- Pipe interior vertices: invert interpolated linearly along cumulative length between its two end nodes;
  ground sampled at each vertex.
- Validation (tools/calibrate_sqy.py, data loading in tools/validate_sqy.py): run the same function on Saint-Quentin-en-Yvelines storm pipes,
  which publish true depth at both ends (`profamon`, `profaval`), report mean absolute error and
  percentiles in `docs/data/validation.json`. The app and the video quote that error.

## 4. Data files written by tools/ into docs/data/ (the app reads only these)
- `meta.json`:
  `{ "origin": [704000, 7059000], "tile_size": 500, "generated": ISO date,
     "counts": {"pipes": n, "nodes": n, "by_type": {"U": n, "EU": n, "EP": n}},
     "length_km": {"total": x, "U": x, "EU": x, "EP": x},
     "depth_stats": {"median": x, "p90": x, "capped_nodes": n, "cycle_edges_dropped": n},
     "params": {"COVER_MIN": 1.5, "SLOPE_MIN": 0.003, "DEPTH_CAP": 3.0},
     "bbox_local": [xmin, zmin, xmax, zmax],
     "overview": {"file": "overview.bin", "y": 20, "by_type": {"U": [offset_segments, count_segments], "EU": [..], "EP": [..]}},
     "sources": [{"name": ..., "url": ..., "licence": ...}] }`
- `overview.bin`: whole MEL network for the zoomed-out view. Int16 little-endian, 1 m units, 4 values per
  segment `[x1, z1, x2, z2]` (local world coords), segments grouped by type in order U, EU, EP
  (offsets in `meta.overview.by_type`). Lines drawn flat at `y = meta.overview.y`.
- `tiles/index.json`: `{ "keys": ["i_j", ...], "pipes": {"i_j": n} }`
- `tiles/{i}_{j}.json` with `i = floor(x / 500)`, `j = floor(z / 500)` (world x, z). A pipe belongs to the
  tile holding its midpoint. Content:
  `{ "i": i, "j": j,
     "nodes": [[x, z, g, inv, deg, flags], ...],      // flags bit 0 = capped, numbers rounded to 0.01
     "pipes": [{"id": code_obj, "t": "U"|"EU"|"EP", "a": nodeIndex, "b": nodeIndex,
                "pts": [[x, z, g, inv], ...]}, ...] }`  // a upstream, b downstream, pts from a to b
  `nodes` holds every node referenced by the tile's pipes (indices are local to the tile).
- `scene/ballon.json`: hero scene for the photo:
  `{ "photo": {"file": "scene/ballon.jpg", ...copy of data/photo/ballon.json fields...},
     "camera": {"x", "z", "y_ground", "height": 2.3, "azimuth_deg": 96, "pitch_deg": -12.2, "roll_deg": 0.3,
                "vfov_deg": estimated vertical FOV of the photo},
     "regard": {"x", "z", "g", "inv", "depth", "dist_to_photo_m", "type": "U", "tile": "i_j"},
     "pipes_from_regard": [pipe ids] }`
  plus a copy of the photo as `scene/ballon.jpg` (keep the HD jpg, re-encode quality 85 if over 900 KB).
- Sizes: overview.bin under 4 MB, every tile under 300 KB.

## 5. Web app (docs/), French UI, works on a phone
Files: `docs/index.html`, `docs/app/main.js` (+ modules `geo.js`, `tiles.js`, `scene.js`, `ui.js`, `buildings.js`),
`docs/app/style.css`, `docs/vendor/three/` (three@0.187.0 from npm, unmodified files, add only the addons used),
`docs/vendor/fonts/` (self-hosted woff2, OFL). No CDN, no tracking, no cookies, no localStorage.

Features:
1. Opens on the whole MEL network (overview) seen from above at an angle, slow idle drift.
2. Buttons: "Me localiser" (Geolocation API), address search (BAN), "Exemple : rue du Ballon".
3. On a position: camera flies there, loads the 3x3 tiles around, fetches buildings within ~350 m (IGN WFS),
   ground becomes a glass plane, pipes as tubes under it, manholes as shafts from the surface to the invert.
4. Tap a manhole: card with type, "Profondeur estimée : ≈ 2,9 m", ground altitude, invert altitude,
   distance from you, and the line "Estimation (altitude IGN + pente minimale), écart moyen mesuré : X m".
5. Permanent small banner: "Profondeurs estimées. Ne remplace pas les plans du gestionnaire ni la DT-DICT."
6. Credits/about panel: sources with licences, method in 5 lines, link to the code (GitHub).
7. Mobile rules: pick lite mode when `(pointer: coarse)` or width < 700 (`?lite=1` / `?full=1` force):
   no bloom, no shadows, DPR <= 1.5, buildings radius 250 m. Handle `webglcontextlost` with a clear message.
8. Video hooks (for the capture script): `?video=1` hides all UI except the caption layer, fixed canvas
   size from `?w=&h=`, exposes `window.__video = { ready: Promise, seek(t): Promise }` which places camera,
   fades and captions deterministically for time t (seconds) and resolves after the frame is rendered.
   No randomness without a fixed seed, no `Date.now()` / `performance.now()` driven motion in video mode.

## 6. Visual direction (decided, do not change without asking)
Night X-ray of the city. Calm, precise, engineering-grade, beautiful.
- Background: vertical gradient `#070C16` (top) to `#122036` (horizon). Light fog `#0B1424` far away.
- Ground: glass plane `#9FB3C8` opacity 0.07, fine 10 m grid `#22324A`, 100 m grid `#2E4262`; fades out with distance.
- Buildings: extruded footprints, fill `#DCE6F2` opacity 0.10, edges `#DCE6F2` opacity 0.35 (EdgesGeometry).
- Pipes, by type, tube radius 0.30 m in detail view, emissive-looking (MeshBasic or unlit + subtle bloom):
  Unitaire `#F5A524` (amber), Eaux usées `#F0563D` (coral red), Eaux pluviales `#3CC4F5` (cyan).
  Flow: short bright dashes sliding downstream along each pipe at about 1.5 m/s (shader UV offset).
- Manholes: cover ring at ground `#E6EDF5`, shaft as a thin vertical line `#CBD5E1` opacity 0.6 down to the
  invert; the selected/hero manhole gets a soft white pulse ring and a depth label.
- Overview (zoomed out): the same three colors as 1 px lines with additive blending, the city as a glowing web.
- Type: "IBM Plex Sans" (UI, captions) and "IBM Plex Mono" (numbers), self-hosted woff2.
  Captions: white `#F4F7FB`, 600 weight, on a soft dark scrim, never over the subject. Numbers use French
  format (`2,9 m`, `202 537`) with narrow no-break spaces for thousands.
- UI chrome: dark translucent panels `rgba(10,16,28,0.72)` with `backdrop-filter: blur(10px)`, 1 px border
  `rgba(220,230,242,0.12)`, radius 14 px, legend chips with the three type colors.

## 7. Video (video/), 1080x1350 (4:5), 30 fps, about 45 s, French captions
Rendered from the app in `?video=1` mode by a headless Chrome capture script (Playwright or Puppeteer),
frames at 2160x2700 then downscaled with ffmpeg lanczos to 1080x1350, H.264 yuv420p, crf 18, plus a web
version crf 27. Rules: slow camera with ease in/out, no shake, wide shot at each change of scale, every
label readable at least 2.5 s, labels never on top of the subject, no meaningless moving lines.
Storyboard v2 (decided with Thomas on 2026-12-08):
- S1 0 to 4 s: the photo full bleed (4:5 crop, cover in the lower third), slow push-in.
  Caption: "Lille, rue du Ballon. Une plaque d'égout." Small credit line for the photo.
  At 2 s a thin ring draws around the cover. Tag: "Regard du réseau unitaire (données MEL)".
- S2 4 to 9 s: THE LINK PHOTO TO 3D (Thomas: without a clear link nobody understands). Camera mapping:
  the photo is projected onto the 3D street (surface model + buildings) from its calibrated pose
  (`street/photo_pose.json`), so the first 3D frame looks exactly like the photo. The camera then moves
  slightly (parallax: trees and curbs gain volume while the photo stays glued to them), then rises smoothly to
  drone height (10 to 15 m) while the projected photo crossfades to the aerial photo texture. The cover ring
  stays on the cover through the whole transition. Once up, a small floating frame of the photo stays at the
  shooting point with thin frustum lines to the cover, so the viewer sees where the photo was taken.
  Caption: "La même rue, en 3D (données IGN)".
- S3 9 to 13 s: push towards the cover; the cover (textured disc, section 8) lifts about 0.3 m and slides
  aside, revealing the shaft. Caption: "On ouvre."
- S4 13 to 20 s: the camera goes down the shaft; the street ground turns to glass; the two pipes leaving the
  manhole appear as glass tubes with flow dashes. Label on the shaft: "≈ 1,5 m sous la chaussée (estimé)".
  Do not invent a realistic sewer interior: no bricks, no water texture, the pipe stays the stylized tube.
- S5 20 to 36 s: "both together": the camera rises back through the glass ground, the 3D street stays visible
  but fades to a faint ghost, the network of the street lights up, then the camera zooms out in steps:
  the district (500 m), Lille (5 km), the whole MEL (35 km) with overview lines. Captions with counters:
  "202 530 tronçons", "5 144 km de réseau", legend of the 3 colors.
- S6 36 to 45 s: end card over the glowing network: "Profondeur estimée (altitude IGN + pente minimale).
  Écart moyen mesuré ailleurs : ≈ 0,8 m. Ne remplace pas la DT-DICT." Sources line and the site URL
  https://atelierplatonai.github.io/egouts-lille-3d/

## 8. Street in 3D around the hero manhole (docs/data/street/), only for the rue du Ballon example
Sources (open, Licence Ouverte 2.0): IGN surface model `ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES.MNS`
(WMS BIL float32 like section 1, 0.5 m pixels, nodata -9999; tested at rue du Ballon: trees, curbs, roundabout
visible) and IGN aerial photo `ORTHOIMAGERY.ORTHOPHOTOS` (WMS jpeg, 0.15 to 0.2 m pixels).
Files:
- `street/ballon.json`: `{ "center": [x, z] (world, = hero manhole), "size_m": 300, "res_m": 0.5,
   "grid": [nx, nz], "height_file": "ballon_height.bin", "ortho_file": "ballon_ortho.jpg",
   "height_lite_file": "ballon_height_lite.bin", "grid_lite": [..], "res_lite_m": 1.0,
   "y_offset": dy applied so that the surface at the manhole equals its DEM ground g,
   "cover": {"file": "cover.jpg", "diameter_m": 0.8, "x", "z", "y"}, "sources": [...] }`
- `street/ballon_height.bin`: Float32 little-endian, row-major, row 0 = north edge, already offset
  (world y), nodata filled by nearest valid value. `ballon_height_lite.bin` the same at 1 m.
- `street/ballon_ortho.jpg`: aerial photo of exactly the same square, north up, about 2048 px, quality 85.
- `street/photo_pose.json`: calibrated pose of the Panoramax camera in world coordinates:
  `{ "position": [x, y, z], "yaw_deg", "pitch_deg", "roll_deg", "vfov_deg", "k1", "k2" (radial distortion,
  normalized by the half-diagonal), "image_size": [2448, 2048], "control_points": [{"name", "px": [u, v],
  "world": [x, y, z]}...], "rms_px": reprojection error }`. Solved from at least 6 correspondences between the
  photo and the aerial photo plus surface model (cover center, ends of white road marks, curb corners, tree
  trunks), e.g. with OpenCV solvePnP and a distortion term. Target rms under 15 px. Also
  `street/photo_undistorted.jpg` if distortion is significant, used for the projection.
- `street/cover.jpg`: the cover seen from above, square 512 px, rectified from the Panoramax photo
  (ellipse stretched to a circle, rough is fine), with a transparent-looking dark rim (no alpha needed).
Rendering: a displaced plane textured with the ortho, unlit or softly lit, slightly desaturated and darkened
to sit in the night palette; building volumes from BD TOPO on top as in section 6. The street surface hides
the pipes until it turns to glass.
