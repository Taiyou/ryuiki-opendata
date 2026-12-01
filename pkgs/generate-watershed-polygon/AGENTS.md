# pkgs/generate-watershed-polygon

Computes the open watershed map (nested watershed polygons + IDs) from J-FlwDir. Plan: `docs/watershed-map-plan.md`.

## Stack

Python 3.12–3.13 + uv (pyflwdir, rasterio, fiona, numpy; pyarrow, shapely, mapbox-vector-tile, pmtiles for the distribution files). `requires-python` stops below 3.14 because fiona has no 3.14 wheel and CI has no GDAL to build it. Lint/format: ruff. Tests: pytest. Run everything through the root alias; the `package.json` scripts call `uv run`.

## Commands (from the repo root)

```
pnpm generate-watershed-polygon build:japan    # all of Japan → out/japan/ (local) + data/watersheds/japan/ (committed); one command, ~49 min on a 31 GB machine (2026-12-01; ~67 min with giants run alone), peak ~26 GB (利根川); `--memory-gb` caps the estimated total
pnpm generate-watershed-polygon build:japan --tiles n35e139,n35e138 --workers 2   # regional run; the merge then keeps every tile found in out/japan/
pnpm generate-watershed-polygon build:distribution   # out/japan/*.geojson → out/japan/dist/watersheds.{parquet,pmtiles} (local)
pnpm generate-watershed-polygon verify         # ruff + pytest (no real data needed)
pnpm map-preview dev                           # shows data/watersheds/ on OSM
```

## Source data

- J-FlwDir v1.4 at `data/raw/jflwdir/v1.4/{dir,upa,elv}/` (1°×1° GeoTIFF). CC BY 4.0; download needs the registration form on https://global-hydrodynamics.github.io/J-FlwDir — ask a human, and never write the download link or password into the repo.
- 国土数値情報 河川 (W05) at `data/raw/ksj/W05-<YY>/<pref>/W05-<YY>_<pref>-g_Stream.shp` (YY = 06–09; one version per prefecture, all 47 present; `https://nlftp.mlit.go.jp/ksj/gml/data/W05/W05-<YY>/W05-<YY>_<pref>_GML.zip`, no registration). Name = `W05_004` (cp932; unnamed = 名称不明 or empty); no `.prj` (lon/lat assumed). Non-commercial: use it locally only to look up river names (names are common facts); never commit or publish its geometry, and never use it for boundaries.
- Areas we compute from J-FlwDir using W05 only as a guide to split them (e.g. which cells drain to which 水系's streams, in `class_a_notes.csv`) may be published; W05's own values (shapes, attributes) are never published (user decision, 2026-12-01). Such areas need no 国土数値情報 credit (user decision, 2026-12-01). The only W05 value we reuse is the 6-digit 水系 number, as a plain number in our IDs (it is the national 河川コード; user decision, 2026-12-01): never add a W05 code column (a `river_system_code` column was rejected, PR #22) or a 国土数値情報 credit for it.
- 国土数値情報 流域メッシュ (W07, non-commercial): never write anything derived from it into the repo — no areas, no classifications, not even in `class_a_notes.csv` (user decision, 2026-12-01, issue #23). Use W05 (above) to check which 水系 a river belongs to.
- YAMAP boundaries have no open licence: compare only counts and names.
- 一級水系 109 for validation (`class_a_systems.csv`): published areas from 国土交通省「日本の川」 (per-row `source_url`, carried into `class_a_validation.csv` with a credit in `metadata.json`); mouth coordinates mostly from OpenStreetMap (ODbL), used only to match outlets. Copying the published areas and committing `class_a_systems.csv` were approved by a human (2026-12-01, PR #14); adding other columns from these sources is a new licence question.

Add dependencies with `uv add <name>` (dev: `uv add --dev`), run from this directory.

## Pipeline (`src/generate_watershed_polygon/`)

The nationwide run (below) is the only entry point; the 相模川 prototype (`build:sagami`, `data/watersheds/sagami/`, milestone 2) was removed on 2026-12-01 because the nationwide run covers it. These modules build one basin and are shared by it:

1. `raster.py` + `build.grow_basin` — the basin of an exact mouth cell, on a mosaic that grows: while the basin touches the border of a loaded tile whose neighbour exists, add that neighbour (diagonal for a corner) and recompute. A tile missing from `data/raw` is taken as a sea-only square: skipped, and gaps in the `dir` mosaic are filled with sea (247), never 0 (= mouth).
2. `depressions.py` — inland depressions (d8 = 255) join the basin across their lowest rim point, **only when that basin drains to the sea**; a depression spilling into another depression stays closed. This puts 河口湖 into 相模川 (+144.5 km²) without pulling in 精進湖・本栖湖 through it. Each depression is resolved once for the whole country (`japan.resolve_depression`, `overflow`).
3. `hierarchy.py` — Pfafstetter codes from pyflwdir (`depth` digits, unsplittable units padded with 1). Level 1 = system, level k = (k−1)-digit prefix. A unit is emitted only if its parent has ≥ 2 children. A joined depression takes the code of the cell it spills into.
4. `names.py` — a unit's name is its main stem's: trace upstream from the outlet along `main_upstream`, then take the W05 name (excluding 名称不明) lying exactly on the most of those cells; no overlap or a tie leaves the name empty (never borrow the neighbouring river's name). Level 1 is named the same way (its own main stem). Names are common facts, so no 国土数値情報 credit is added (decided 2026-11-30).
5. `build.basin_features` — the units as GeoJSON features with the plan's attributes (`FIELDS`); `CREDIT`/`SOURCE_URL`/`LICENSE` live here too.

## Nationwide run (`japan.py`, `analysis.py`, `components.py`, `merge.py`, `class_a.py`)

`python -m generate_watershed_polygon japan` — every land cell of Japan in exactly one level-1 unit (`kind`): `basin` (sea-draining, mouth upa ≥ `SYSTEM_MIN_KM2` = 10 km², Pfafstetter (`build.basin_features`), also a depression that spills into another depression), `coast_group` (8-connected union of the small sea-draining basins of a land component that has a system), `island` (land component without a system). Groups and islands are not subdivided and have no name.

1. Scan (all tiles, pool): label land components per tile, merge labels across tile borders (union-find), flag components that contain a system. Resolve each depression (d8 = 255) once on a mosaic that holds all of it → `out/japan/depressions.json` (cache; delete it when the data changes).
2. Per centre tile (pool, one tile per process): mosaic of the tile + its existing neighbours, flow once. The tile builds the units whose reference cell lies in it: a basin's mouth, a depression's pit, the largest mouth of a group/island. A unit touching a border that faces an unloaded available tile is not built by the tile worker: it is returned as a deferred `Job`. The job runs in a fresh process on a growing mosaic (`grow_basin` from the 3×3 mosaic for basins, `_grow_cc` for groups/islands; the giants 石狩川・利根川・信濃川・北上川 need 10–26 GB); after the tile's last job the parent finishes it (IDs, files). Tiles and jobs share one scheduler (`japan._schedule`): at most `--workers` processes whose estimates (`estimate_mb`: 5.5 GB per tile; a basin job 1.8 MB per km² of its mouth's upa, at least 6 GB; group, island and closed-depression jobs 6 GB) stay within `--memory-gb` (default 85% of RAM; the parent process, which holds the pending tiles' polygons, is outside it). The largest ready estimate starts first and nothing jumps ahead while it waits; one above the budget runs alone. Workers are spawned processes in a `ProcessPoolExecutor`, one task per process; a worker killed by the OOM killer raises `BrokenProcessPool` instead of hanging. Mouths are used as given (no snapping). A river cut by the mosaic edge looks small there and can glue two coast groups into one local component, so every piece of an incomplete group with a mouth in the tile is deferred too (`Analysis.split_seeds`); a job whose grown group has its reference in another tile returns nothing. Jobs of one tile and kind know each other's seeds (`Job.siblings`); when several grow into one group or island, only the one with the smallest seed inside builds it, so nothing is built twice.
3. Tile keys `<tile>-<seq>` (3 digits): basins by area, then coast groups, then islands; ties north→south, west→east. Sub-units `<key>-<pfaf>`. They are run-local: the merge replaces them with the issued codes (step 6), so never publish a tile key.
4. Names: W05 streams read per tile (bbox filter) and handed to each basin; none found → empty names and a warning.
5. Outputs per tile in `out/japan/` (gitignored, with tile keys): `<tile>.geojson|csv|json`. `merge.py` rebuilds `data/watersheds/japan/{watershed_ids.csv,metadata.json,class_a_validation.csv}` from all tiles found there; `class_a.py` matches each 一級水系 to the nearest basin outlet within 5 km that reaches half the published area (else the largest nearby). `class_a_notes.csv` (code, cause, note, extra_mouths) holds researched causes; `extra_mouths` (`lon lat;…`, outlets not IDs, since IDs are provisional) adds the basins D8 split off (distributaries, estuary tributaries) into `combined_area_km2`. A stale extra mouth is an error, and a test requires a note on every row off by more than 5%.
6. Codes (`codes.py`, called by `merge.py`; spec in `docs/watershed-map-plan.md`「流域コード」): level 1 = the W05 水系 number holding ≥ 50% of the W05 stream length inside the basin polygon (`SystemLookup`, all W05 under `data/raw/ksj`, ~15 s), else `<pref><kind digit 5/6/7><seq:04>`; a number used twice → `.1`, `.2`… by area; level k = `<level-1 code>-<pfaf>`. The previous `watershed_ids.csv` is the ledger unless its `id_status` is `provisional`: matching units (same parent and kind, outlet ≤ 0.5 km, area ±20%) keep their code, the rest are retired to `retired_ids.csv`, and no code is ever issued twice. Codes are not to be parsed (docs「流域コード」): the merge adds `build.CODE_FIELDS` (`pfafstetter`) and names a level-1 unit that holds its 水系 number bare after the 水系 (class A: the published name via `match_class_a`; else W05's main river, 河川番号 0001, longest name). The key → [code, area, pfafstetter, level-1 name or None] map goes to `out/japan/id_map.json`, and `codes.apply_codes` (merge and distribution) turns a tile row (`FIELDS`) into `OUTPUT_FIELDS` and sets `id_status` from `build.ID_STATUS`; a map of another shape (an older merge) is an error; `build:japan --merge-only` re-issues codes from existing tile results in ~1 min. To issue codes a human changes `build.ID_STATUS`; with a ledger, the merge refuses a provisional `ID_STATUS` or a tile set missing any tile of the previous merge (`check_ledger_run`), since either would renumber or retire issued codes.

Memory: a 3×3 mosaic takes 1–5 GB per worker (measured max 5.1 GB); `--workers` defaults to 4. Grown basins measured 1.2–1.7 MB per km² (天竜川 6.2 GB … 利根川 25.8 GB, 2026-12-01). If a run is OOM-killed (`BrokenProcessPool`), lower `--memory-gb` or raise `JOB_MB_PER_KM2` rather than `--workers`.

## Distribution files (`distribution.py`)

`build:distribution` reads every `out/japan/<tile>.geojson` (one tile at a time), replaces the tile keys with the codes of `out/japan/id_map.json` (a missing map or key, or an area that differs from the merged unit, is an error: run the merge first), and writes `out/japan/dist/` (gitignored; `--local`/`--dist` to change):

- `watersheds.parquet` — GeoParquet 1.1 (WKB, no `crs` = OGC:CRS84 lon/lat, `bbox` covering column), every unit with all `FIELDS`, one row group per tile; credit, licence, source URL/version and `id_status` in the file key-value metadata. Duplicate IDs or a different attribute list are errors.
- `watersheds.pmtiles` — PMTiles v3, gzipped MVT, z4–z12, one layer `watersheds` with a `level` attribute (MapLibre: filter on `level`); a level enters at `LEVEL_MINZOOM` (1: z4, 2: z6, 3: z7, 4: z8). Tile attributes: `watershed_id`, `parent_id`, `level`, `name`, `kind`, `area_km2` (null/empty keys omitted). Geometries are simplified per zoom (0.5 px at 512 px) and snapped to the 4096 grid. Attribution (credit + CC BY 4.0) and the same credit fields are in the PMTiles metadata.

Full run on the 2026-12-01 baseline (24,551 units): parquet 56 MB, pmtiles 38 MB (11,250 tiles, largest 124 KB gzipped); ~10 min (parquet ~2 min, z12 most of the rest), peak RSS 3.4 GB.

Tool choice: pure Python wheels added with `uv add` (pyarrow, shapely, mapbox-vector-tile, pmtiles), so it runs wherever `uv sync` works. tippecanoe/ogr2ogr are not available, the GDAL in the fiona wheel has MVT/PMTiles but no Parquet driver, and fiona writes one layer per dataset with one zoom range, so per-level zoom ranges would need the GDAL CLI. MVT encoding is done by us in vectorised shapely (clip, grid snap, orientation); `mapbox_vector_tile` only serialises (its own quantisation is per point in Python).

Publishing is a human decision (AGENTS.md > Escalate). To attach the files to a release, a human runs `gh release create <tag> pkgs/generate-watershed-polygon/out/japan/dist/watersheds.{parquet,pmtiles} --title ... --notes ...` (or `gh release upload <tag> ...` for an existing one), with the credit and the provisional-ID note in the release notes. Never commit the files.

## Invariants

- IDs stay `id_status=provisional` until a human decides to issue them (depth, `upa_min` and names are still open in issue #8); do not publish them as permanent. Once issued, a code is never changed or reused (`codes.issue_ids` + the ledger).
- Output attributes follow the table in `docs/watershed-map-plan.md` (`build.OUTPUT_FIELDS`; per-tile results have `FIELDS`); tests assert the field lists.
- Every output carries `CREDIT`, `SOURCE_URL` and `CC BY 4.0` (`build.py`); the CSV carries `id_status`.
- A unit's outlet is chosen on the main network only (`outlet_cell`), never inside a joined depression.
- Children partition their parent exactly (same cells; areas sum to the parent's).
- Level-1 units of the nationwide run partition the land: total area within 0.5% of J-FlwDir's land area (checked in `metadata.json`); a unit is built by exactly one tile.
- Validation: the 109 一級水系 in `class_a_validation.csv` (相模川 0309: +1.5%, as in the prototype); a test requires a note on every row off by more than 5%.
