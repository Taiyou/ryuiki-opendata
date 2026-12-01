# pkgs/generate-watershed-polygon

Computes the open watershed map (nested watershed polygons + IDs) from J-FlwDir. Plan: `docs/watershed-map-plan.md`.

## Stack

Python 3.12–3.13 + uv (pyflwdir, rasterio, fiona, numpy). `requires-python` stops below 3.14 because fiona has no 3.14 wheel and CI has no GDAL to build it. Lint/format: ruff. Tests: pytest. Run everything through the root alias; the `package.json` scripts call `uv run`.

## Commands (from the repo root)

```
pnpm generate-watershed-polygon build:sagami   # → data/watersheds/sagami/ (committed)
pnpm generate-watershed-polygon build:japan    # all of Japan → out/japan/ (local) + data/watersheds/japan/ (committed); one command, ~67 min, peak ~26 GB (one giant basin alone)
pnpm generate-watershed-polygon build:japan --tiles n35e139,n35e138 --workers 2   # regional run; the merge then keeps every tile found in out/japan/
pnpm generate-watershed-polygon verify         # ruff + pytest (no real data needed)
pnpm map-preview dev                           # shows data/watersheds/ on OSM
```

## Source data

- J-FlwDir v1.4 at `data/raw/jflwdir/v1.4/{dir,upa,elv}/` (1°×1° GeoTIFF). CC BY 4.0; download needs the registration form on https://global-hydrodynamics.github.io/J-FlwDir — ask a human, and never write the download link or password into the repo.
- 国土数値情報 河川 (W05) at `data/raw/ksj/W05-<YY>/<pref>/W05-<YY>_<pref>-g_Stream.shp` (YY = 06–09; one version per prefecture, all 47 present; `https://nlftp.mlit.go.jp/ksj/gml/data/W05/W05-<YY>/W05-<YY>_<pref>_GML.zip`, no registration). Name = `W05_004` (cp932; unnamed = 名称不明 or empty); no `.prj` (lon/lat assumed). Non-commercial: use it locally only to look up river names (names are common facts); never commit or publish its geometry, and never use it for boundaries.
- Areas we compute from J-FlwDir using W05 only as a guide to split them (e.g. which cells drain to which 水系's streams, in `class_a_notes.csv`) may be published; W05's own values (shapes, codes, attributes) are never published (user decision, 2026-12-01). Such areas need no 国土数値情報 credit (user decision, 2026-12-01).
- YAMAP boundaries have no open licence: compare only counts and names.
- 一級水系 109 for validation (`class_a_systems.csv`): published areas from 国土交通省「日本の川」 (per-row `source_url`, carried into `class_a_validation.csv` with a credit in `metadata.json`); mouth coordinates mostly from OpenStreetMap (ODbL), used only to match outlets. Copying the published areas and committing `class_a_systems.csv` were approved by a human (2026-12-01, PR #14); adding other columns from these sources is a new licence question.

Add dependencies with `uv add <name>` (dev: `uv add --dev`), run from this directory.

## Pipeline (`src/generate_watershed_polygon/`)

1. `raster.py` + `build.find_basin` — tiles are chosen automatically: start from the tiles the mouth's snap window reaches; while the basin touches the border of a loaded tile whose neighbour exists, add that neighbour (diagonal for a corner) and recompute. A tile missing from `data/raw` is taken as a sea-only square: skipped, and gaps in the `dir` mosaic are filled with sea (247), never 0 (= mouth). Since an undownloaded tile looks the same, the basin must reach J-FlwDir's `upa` at the mouth within 1% (`UPA_TOLERANCE`) or it is an error. Metadata records the tiles used (`system.tiles`).
2. `build.py` — snap the configured mouth to the largest upstream area within 200 cells; the system is that outlet's basin.
3. `depressions.py` — inland depressions (d8 = 255) join the basin across their lowest rim point, **only when that basin drains to the sea**; a depression spilling into another depression stays closed. This puts 河口湖 into 相模川 (+144.5 km²) without pulling in 精進湖・本栖湖 through it.
4. `hierarchy.py` — Pfafstetter codes from pyflwdir (`depth` digits, unsplittable units padded with 1). Level 1 = system, level k = (k−1)-digit prefix. A unit is emitted only if its parent has ≥ 2 children. A joined depression takes the code of the cell it spills into.
5. `names.py` — a unit's name is its main stem's: trace upstream from the outlet along `main_upstream`, then take the W05 name (excluding 名称不明) lying exactly on the most of those cells; no overlap or a tie leaves the name empty (never borrow the neighbouring river's name). Level 1 uses `RiverSystem.name`. Names are common facts, so no 国土数値情報 credit is added (decided 2026-11-30).
6. `build.write` — `watersheds_<slug>.geojson` (with `metadata`), `watershed_ids.csv`, `metadata.json` (credit, licence, params, joined depressions, area validation).

## Nationwide run (`japan.py`, `analysis.py`, `components.py`, `merge.py`, `class_a.py`)

`python -m generate_watershed_polygon japan` — every land cell of Japan in exactly one level-1 unit (`kind`): `basin` (sea-draining, mouth upa ≥ `SYSTEM_MIN_KM2` = 10 km², Pfafstetter like sagami, also a depression that spills into another depression), `coast_group` (8-connected union of the small sea-draining basins of a land component that has a system), `island` (land component without a system). Groups and islands are not subdivided and have no name.

1. Scan (all tiles, pool): label land components per tile, merge labels across tile borders (union-find), flag components that contain a system. Resolve each depression (d8 = 255) once on a mosaic that holds all of it → `out/japan/depressions.json` (cache; delete it when the data changes).
2. Per centre tile (pool, one tile per process): mosaic of the tile + its existing neighbours, flow once. The tile builds the units whose reference cell lies in it: a basin's mouth, a depression's pit, the largest mouth of a group/island. A unit touching a border that faces an unloaded available tile is not built by the tile worker: it is returned as a deferred `Job`. Phase 2 of `japan.run` runs the jobs one at a time, each in a fresh process, on a growing mosaic (`find_basin(exact=True)` for basins, `_grow_cc` for groups/islands; the giants 石狩川・利根川・信濃川・北上川 need 11–27 GB), then the parent finishes the tile (IDs, files). Workers are spawned processes in a `ProcessPoolExecutor`, one task per process; a worker killed by the OOM killer raises `BrokenProcessPool` instead of hanging. Mouths are used as given (no snapping). A river cut by the mosaic edge looks small there and can glue two coast groups into one local component, so every piece of an incomplete group with a mouth in the tile is deferred too (`Analysis.split_seeds`); a job whose grown group has its reference in another tile returns nothing, and `finish_tile` drops a group or island found twice.
3. Provisional IDs `<tile>-<seq>` (3 digits): basins by area, then coast groups, then islands; ties north→south, west→east. Sub-units `<id>-<pfaf>`.
4. Names: W05 streams read per tile (bbox filter) and handed to each basin; none found → empty names and a warning.
5. Outputs per tile in `out/japan/` (gitignored): `<tile>.geojson|csv|json`. `merge.py` rebuilds `data/watersheds/japan/{watershed_ids.csv,metadata.json,class_a_validation.csv}` from all tiles found there; `class_a.py` matches each 一級水系 to the nearest basin outlet within 5 km that reaches half the published area (else the largest nearby). `class_a_notes.csv` (code, cause, note, extra_mouths) holds researched causes; `extra_mouths` (`lon lat;…`, outlets not IDs, since IDs are provisional) adds the basins D8 split off (distributaries, estuary tributaries) into `combined_area_km2`. A stale extra mouth is an error, and a test requires a note on every row off by more than 5%.

Memory: a 3×3 mosaic takes 1–5 GB per worker (measured max 5.1 GB), so `--workers` defaults to 4 (≈20 GB; 5 workers plus concurrent giants reached 31.6 GB and were OOM-killed). Deferred jobs run alone (up to ~27 GB).

## Invariants

- IDs (`<slug>`, `<slug>-<pfaf prefix>`) are **provisional** until milestone 3 fixes the ID spec; do not publish them as permanent.
- Output attributes follow the table in `docs/watershed-map-plan.md`; tests assert the field list.
- Every output carries `CREDIT`, `SOURCE_URL` and `CC BY 4.0` (`build.py`); the CSV carries `id_status`.
- A unit's outlet is chosen on the main network only (`outlet_cell`), never inside a joined depression.
- `RiverSystem.tiles` is only an optional override; with it, a basin reaching the mosaic edge is an error. 天竜川 picks 6 tiles and peaks at ~2.5 GB RAM.
- Children partition their parent exactly (same cells; areas sum to the parent's).
- Level-1 units of the nationwide run partition the land: total area within 0.5% of J-FlwDir's land area (checked in `metadata.json`); a unit is built by exactly one tile.
- Validation for 相模川: area within ±5% of the published 1,680 km² (currently +1.5%).
