"""Nationwide units on tiny synthetic tiles (8×8 cells per degree, no real data needed)."""

import csv
import json
import random
from dataclasses import asdict, replace
from pathlib import Path

import numpy as np
import pytest
import rasterio
from affine import Affine
from rasterio.transform import from_origin

from generate_watershed_polygon import codes as codes_module
from generate_watershed_polygon import merge as merge_module
from generate_watershed_polygon.build import FIELDS
from generate_watershed_polygon.class_a import match_class_a
from generate_watershed_polygon.components import scan_tile, system_flags
from generate_watershed_polygon.depressions import DepressionInfo, pit_key
from generate_watershed_polygon.japan import (
    Ctx,
    Job,
    Unit,
    assign_ids,
    estimate_mb,
    finish_tile,
    missing_pits,
    next_task,
    plan_tile,
    process_tile,
    run,
    run_job,
)
from generate_watershed_polygon.merge import ID_MAP, merge
from generate_watershed_polygon.raster import cell_area_km2

N = 8
SEA, E, S, NN, W, PIT = 247, 1, 4, 64, 16, 255


def _tile(rows: dict[int, str]) -> np.ndarray:
    """8×8 d8 grid from rows of 8 tokens: '.' sea, 'E','S','N','W' flow, 'o' mouth, 'p' pit."""
    code = {".": SEA, "E": E, "S": S, "N": NN, "W": W, "o": 0, "p": PIT}
    grid = np.full((N, N), SEA, dtype="uint8")
    for r, line in rows.items():
        grid[r] = [code[ch] for ch in line.replace(" ", "")]
    return grid


def _write(path, arr, lon, lat):
    with rasterio.open(
        path, "w", driver="GTiff", height=N, width=N, count=1, dtype=arr.dtype,
        crs="EPSG:4326", transform=from_origin(lon, lat + 1, 1 / N, 1 / N),
    ) as dst:  # fmt: skip
        dst.write(arr, 1)


def make_raw(tmp_path, tiles: dict[str, tuple[np.ndarray, dict[tuple[int, int], float]]]):
    """Write J-FlwDir-like tiles: (d8, {(row, col): upa}); other land cells have upa 0.5."""
    for kind in ("dir", "upa", "elv"):
        (tmp_path / kind).mkdir(parents=True, exist_ok=True)
    for name, (d8, upas) in tiles.items():
        lat, lon = int(name[1:3]), int(name[4:7])
        upa = np.where(d8 == SEA, 0, 0.5).astype("float32")
        for (r, c), v in upas.items():
            upa[r, c] = v
        for kind, arr in {"dir": d8, "upa": upa, "elv": np.zeros((N, N), "float32")}.items():
            _write(tmp_path / kind / f"{name}_{kind}.tif", arr, lon, lat)
    return tmp_path


def ctx_for(raw, out, deps=()):
    names = sorted(p.name.removesuffix("_dir.tif") for p in (raw / "dir").glob("*_dir.tif"))
    scans = {t: scan_tile(raw, t, 10.0) for t in names}
    return Ctx(raw, raw / "ksj", out, system_flags(scans), list(deps), 1, 0.0, "2026-01-01")


def cell(r, c, lon=139, lat=35):
    """Centre of cell (r, c) of the tile whose south-west corner is (lat, lon)."""
    return lon + (c + 0.5) / N, lat + 1 - (r + 0.5) / N


# A river system with a depression joined into it (row 3, col 0), a two-cell coast group on the
# same land component, a two-cell island, a one-cell island, and a closed depression.
LAYOUT = _tile(
    {
        0: "SSSSSS..",
        1: "EEEEEo..",
        2: "NNNNNN..",
        3: "p.....oo",  # (3,0) depression joined to the river; (3,6), (3,7) small mouths
        5: ".oW.pW..",  # island (5,1)+(5,2); closed depression (5,4)+(5,5)
        7: "......o.",  # one-cell island
    }
)
UPA = {(1, 5): 20.0, (3, 6): 1.0, (3, 7): 2.0, (5, 1): 3.0, (7, 6): 1.0}
JOINED = DepressionInfo(*cell(3, 0), *cell(3, 0), *cell(2, 0), 1.0, False, 1.0)
CLOSED = DepressionInfo(*cell(5, 4), *cell(5, 4), *cell(5, 4), 1.0, True, 2.0)


@pytest.fixture
def single(tmp_path):
    raw = make_raw(tmp_path / "raw", {"n35e139": (LAYOUT, UPA)})
    ctx = ctx_for(raw, tmp_path / "out", [JOINED, CLOSED])
    return ctx, process_tile("n35e139", ctx)


def level1(ctx, tile="n35e139"):
    with (ctx.out_dir / f"{tile}.csv").open() as f:
        return [r for r in csv.DictReader(f) if r["level"] == "1"]


def test_kinds_are_classified(single):
    ctx, summary = single
    kinds = sorted(r["kind"] for r in level1(ctx))
    assert kinds == ["basin", "basin", "coast_group", "island", "island"]
    assert summary["units_level1"] == {"basin": 2, "coast_group": 1, "island": 2}


def test_level1_partitions_the_land(single):
    ctx, summary = single
    total = sum(float(r["area_km2"]) for r in level1(ctx))
    assert total == pytest.approx(summary["land_km2"], abs=1e-2)


def test_coast_group_is_the_component_of_small_basins(single):
    ctx, _ = single
    (group,) = (r for r in level1(ctx) if r["kind"] == "coast_group")
    one_cell = min(float(r["area_km2"]) for r in level1(ctx) if r["kind"] == "island")
    assert float(group["area_km2"]) == pytest.approx(2 * one_cell, rel=0.05)


def test_joined_depression_belongs_to_the_river_system(single):
    ctx, _ = single
    system = max(level1(ctx), key=lambda r: float(r["area_km2"]))
    cells = system["area_km2"]
    one_cell = min(float(r["area_km2"]) for r in level1(ctx) if r["kind"] == "island")
    assert float(cells) == pytest.approx(19 * one_cell, rel=0.05)  # 18 cells + the depression


def test_closed_depression_is_its_own_basin_unit(single):
    ctx, summary = single
    (closed,) = summary["closed_depressions"]
    unit = next(r for r in level1(ctx) if r["watershed_id"] == closed["watershed_id"])
    assert unit["kind"] == "basin"
    assert float(unit["area_km2"]) < float(
        max(level1(ctx), key=lambda r: float(r["area_km2"]))["area_km2"]
    )


def test_ids_are_ordered_basins_then_groups_then_islands(single):
    ctx, _ = single
    rows = level1(ctx)
    assert [r["watershed_id"] for r in rows] == [f"n35e139-00{i}" for i in range(1, 6)]
    assert [r["kind"] for r in rows] == ["basin", "basin", "coast_group", "island", "island"]
    areas = [float(r["area_km2"]) for r in rows if r["kind"] == "basin"]
    assert areas == sorted(areas, reverse=True)


def test_output_has_plan_fields_and_is_reproducible(single, tmp_path):
    ctx, _ = single
    first = (ctx.out_dir / "n35e139.csv").read_text()
    assert first.splitlines()[0] == ",".join(FIELDS)
    gj = json.loads((ctx.out_dir / "n35e139.geojson").read_text())
    assert all(set(f["properties"]) == set(FIELDS) for f in gj["features"])
    process_tile("n35e139", ctx)
    assert (ctx.out_dir / "n35e139.csv").read_text() == first


def test_groups_and_islands_have_no_name_or_subunits(single):
    ctx, _ = single
    with (ctx.out_dir / "n35e139.csv").open() as f:
        rows = list(csv.DictReader(f))
    for r in rows:
        if r["kind"] != "basin":
            assert r["name"] == "" and r["level"] == "1"


def test_a_group_across_a_tile_border_is_built_by_one_tile_only(tmp_path):
    # Coast group straddling the border: the cells of one small basin flow east into tile B,
    # where its mouth (the group's largest) is. Tile B owns it, tile A must not build it too.
    a = LAYOUT.copy()
    a[3, 6:] = [E, E]
    b = _tile({3: "Eo......"})
    raw = make_raw(
        tmp_path / "raw", {"n35e139": (a, {**UPA, (3, 6): 1.0}), "n35e140": (b, {(3, 1): 5.0})}
    )
    ctx = ctx_for(raw, tmp_path / "out", [JOINED, CLOSED])
    sa, sb = process_tile("n35e139", ctx), process_tile("n35e140", ctx)
    assert sa["units_level1"].get("coast_group", 0) == 0
    assert sb["units_level1"] == {"coast_group": 1}
    total = sum(float(r["area_km2"]) for t in ("n35e139", "n35e140") for r in level1(ctx, t))
    assert total == pytest.approx(sa["land_km2"] + sb["land_km2"], abs=1e-2)


def test_land_components_merge_across_tile_borders(tmp_path):
    # A system in the west tile, and a coastal strip that reaches it only through the east tile
    # diagonally: all one component. A far island in the east tile has no system.
    west = _tile({1: "EEEEEEEo"})
    east = _tile({0: "o.......", 6: "..o....."})
    raw = make_raw(tmp_path, {"n35e139": (west, {(1, 7): 20.0}), "n36e140": (east, {})})
    scans = {t: scan_tile(raw, t, 10.0) for t in ("n35e139", "n36e140")}
    flags = system_flags(scans)
    # (1, 7) of n35e139 and (7, 0) of n36e140 would touch diagonally; here row 0 of the north-east
    # tile touches row 7 of the west tile only if the cells are land: they are not.
    assert flags["n35e139"][1] and not flags["n36e140"][1:].any()
    # Same with the corner cells made land: the diagonal neighbour joins the component.
    west2, east2 = west.copy(), east.copy()
    west2[0, 7] = 0
    east2[7, 0] = 0
    raw2 = make_raw(tmp_path / "b", {"n35e139": (west2, {(1, 7): 20.0}), "n36e140": (east2, {})})
    scans2 = {t: scan_tile(raw2, t, 10.0) for t in ("n35e139", "n36e140")}
    flags2 = system_flags(scans2)
    assert flags2["n36e140"][1:].any()


def _unit(area, lat, lon, kind="basin"):
    props = {
        "watershed_id": "~0~",
        "parent_id": None,
        "level": 1,
        "area_km2": area,
        "outlet_lat": lat,
        "outlet_lon": lon,
    }
    sub = {"watershed_id": "~0~-1", "parent_id": "~0~", "level": 2, "area_km2": 1}
    return Unit(kind, [{"properties": props}, {"properties": sub}])


def test_id_order_is_deterministic_and_breaks_ties_north_to_south():
    units = [
        _unit(5, 35.1, 139.5),
        _unit(5, 35.2, 139.5),
        _unit(9, 35.0, 139.0),
        _unit(50, 35.0, 139.0, "coast_group"),
        _unit(1, 35.0, 139.0, "island"),
    ]
    expected = [("basin", 9), ("basin", 5), ("basin", 5), ("coast_group", 50), ("island", 1)]
    for seed in range(3):
        shuffled = units[:]
        random.Random(seed).shuffle(shuffled)
        out = assign_ids("n35e139", [Unit(u.kind, [dict(f) for f in u.features]) for u in shuffled])
        assert [(u.kind, u.props["area_km2"]) for u in out] == expected
        assert [u.props["watershed_id"] for u in out] == [f"n35e139-00{i}" for i in range(1, 6)]
        assert out[1].props["outlet_lat"] == 35.2  # the northern one of the two ties
        assert out[0].features[1]["properties"]["parent_id"] == "n35e139-001"
        assert out[0].features[1]["properties"]["watershed_id"] == "n35e139-001-1"


CLASS_A_UNITS = [
    {"watershed_id": "a", "name": "庄川", "kind": "basin", "level": "1", "area_km2": "1134",
     "outlet_lon": "139.01", "outlet_lat": "35.0"},
    {"watershed_id": "b", "name": "小矢部川", "kind": "basin", "level": "1", "area_km2": "671.3",
     "outlet_lon": "139.001", "outlet_lat": "35.0"},
    {"watershed_id": "c", "name": "", "kind": "coast_group", "level": "1", "area_km2": "9999",
     "outlet_lon": "139.0", "outlet_lat": "35.0"},
    {"watershed_id": "d", "name": "支川", "kind": "basin", "level": "1", "area_km2": "28.7",
     "outlet_lon": "139.2", "outlet_lat": "35.0"},
]  # fmt: skip


def test_class_a_matching_takes_the_nearest_basin_outlet():
    systems = [
        {"code": "1", "name": "小矢部川", "published_area_km2": "667", "mouth_lon": "139.0",
         "mouth_lat": "35.0"},
        {"code": "2", "name": "遠い川", "published_area_km2": "100", "mouth_lon": "140.0",
         "mouth_lat": "36.0"},
    ]  # fmt: skip
    notes = {"2": {"code": "2", "cause": "unknown", "note": "未検出", "extra_mouths": ""}}
    rows = match_class_a(systems, CLASS_A_UNITS, notes)
    # The larger 庄川 sharing the estuary is not taken, nor the coast group at the exact spot.
    assert rows[0]["watershed_id"] == "b" and rows[0]["diff_ratio"] == 0.0064
    assert rows[0]["computed_name"] == "小矢部川" and rows[0]["note"] == ""
    assert rows[0]["combined_area_km2"] == ""
    assert rows[1]["watershed_id"] == "" and rows[1]["note"] == "未検出"
    assert rows[1]["cause"] == "unknown"


def test_class_a_extra_mouths_add_their_basins():
    systems = [
        {"code": "1", "name": "小矢部川", "published_area_km2": "700", "mouth_lon": "139.0",
         "mouth_lat": "35.0"}
    ]  # fmt: skip
    notes = {"1": {"code": "1", "cause": "split_mouths", "note": "", "extra_mouths": "139.2 35.0"}}
    (row,) = match_class_a(systems, CLASS_A_UNITS, notes)
    assert row["extra_ids"] == "d" and row["combined_area_km2"] == 700.0
    assert row["combined_diff_ratio"] == 0.0
    # A note pointing at no computed outlet is stale: fail instead of silently dropping it.
    # A note pointing at no computed outlet, or at the matched basin itself, is stale: fail
    # instead of silently dropping or double-counting it.
    for stale in ("139.3 35.0", "139.001 35.0"):
        notes["1"]["extra_mouths"] = stale
        with pytest.raises(ValueError, match="hits no other basin outlet"):
            match_class_a(systems, CLASS_A_UNITS, notes)


def test_class_a_matching_skips_small_streams_next_to_the_mouth():
    systems = [
        {"code": "1", "name": "安倍川", "published_area_km2": "1000", "mouth_lon": "139.2",
         "mouth_lat": "35.0"},
        {"code": "2", "name": "信濃川", "published_area_km2": "11900", "mouth_lon": "139.0",
         "mouth_lat": "35.0"},
    ]  # fmt: skip
    rows = match_class_a(systems, CLASS_A_UNITS)
    # Only the small 支川 is near the first mouth: still the best guess, reported as is.
    assert rows[0]["watershed_id"] == "d"
    # Nothing reaches half of 11,900 km2: the largest nearby basin, not the nearest.
    assert rows[1]["watershed_id"] == "a"


class FakeLookup:
    """Every basin with a polygon lies on 830307's streams, every outlet in prefecture 14."""

    def system_of(self, polygon):
        return "830307"

    def prefecture_of(self, lon, lat):
        return "14"

    def system_name(self, system):
        return "W05の本川名"


def test_merge_combines_tiles_and_a_rerun_replaces_only_its_tile(single, tmp_path, monkeypatch):
    ctx, _ = single
    local = ctx.out_dir
    (local / "depressions.json").write_text(json.dumps([asdict(d) for d in ctx.deps]))
    # A second tile's result, as if from another run, one degree west (distinct outlets).
    (local / "n35e138.json").write_text(
        (local / "n35e139.json").read_text().replace("n35e139", "n35e138")
    )
    with (local / "n35e139.csv").open(newline="") as f:
        moved = list(csv.DictReader(f))
    for r in moved:
        r["watershed_id"] = r["watershed_id"].replace("n35e139", "n35e138")
        r["parent_id"] = r["parent_id"].replace("n35e139", "n35e138")
        r["outlet_lon"] = str(float(r["outlet_lon"]) - 1)
    with (local / "n35e138.csv").open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=FIELDS)
        w.writeheader()
        w.writerows(moved)
    systems = tmp_path / "systems.csv"
    systems.write_text(
        "code,name,published_area_km2,mouth_lon,mouth_lat,source_url,note\n"
        f"9,テスト川,10,{cell(1, 5)[0]},{cell(1, 5)[1]},,\n"
    )
    notes = tmp_path / "notes.csv"
    notes.write_text("code,cause,note,extra_mouths\n9,unknown,面積が違う理由,\n")
    out = tmp_path / "committed"
    meta = merge(local, out, systems, notes, FakeLookup())
    with (out / "watershed_ids.csv").open() as f:
        ids = [r["watershed_id"] for r in csv.DictReader(f)]
    codes = json.loads((local / ID_MAP).read_text())
    # Every tile key of both tiles got its own code; no tile key is left in the table.
    assert ids == sorted(ids) == sorted(c for c, *_ in codes.values()) and len(set(ids)) == len(ids)
    assert len(ids) == 2 * len(moved) and not any(i.startswith("n35") for i in ids)
    # n35e139 has polygons, so its basins carry the 水系 number (the largest bare, the rest
    # branches); n35e138 has no GeoJSON here, so its basins get 7-digit codes.
    assert sorted(c for c in ids if c.split(".")[0] == "830307") == ["830307", "830307.1"]
    # Meaning lives in attributes: the 水系 number on every basin unit with a polygon, the
    # Pfafstetter code on sub-units. The unit holding the number bare is named after the 水系
    # (class A here, so the published name wins over W05's); a branch keeps its own name.
    with (out / "watershed_ids.csv").open() as f:
        table = {r["watershed_id"]: r for r in csv.DictReader(f)}
    assert all(r["river_system_code"] == "830307" for i, r in table.items() if i[0] == "8")
    assert all(r["pfafstetter"] == i.split("-")[1] for i, r in table.items() if "-" in i)
    assert table["830307"]["name"] == "テスト川"
    assert table["830307.1"]["name"] not in ("テスト川", "W05の本川名")
    assert meta["counts"]["level1_named_after_system"] == 1
    assert (out / "retired_ids.csv").read_text().startswith("watershed_id,")
    assert meta["tiles_processed"] == ["n35e138", "n35e139"]
    assert meta["counts"]["level1_by_kind"] == {"basin": 4, "coast_group": 2, "island": 4}
    assert meta["area"]["diff_ratio"] == pytest.approx(0, abs=1e-4)
    assert len(meta["closed_depressions"]) == 1  # one table entry, listed once
    with (out / "class_a_validation.csv").open() as f:
        (row,) = csv.DictReader(f)
    assert row["watershed_id"] in ids and row["note"] == "面積が違う理由"
    assert meta["closed_depressions"][0]["watershed_id"] in ids
    # Re-running one tile leaves the other's rows alone, and the codes are reproducible.
    process_tile("n35e139", ctx)
    merge(local, out, systems, notes, FakeLookup())
    with (out / "watershed_ids.csv").open() as f:
        again = [r["watershed_id"] for r in csv.DictReader(f)]
    assert again == ids

    # Issuing: with build.ID_STATUS changed, the table becomes the ledger.
    for module in (merge_module, codes_module):
        monkeypatch.setattr(module, "ID_STATUS", "issued")
    merge(local, out, systems, notes, FakeLookup())
    old_retired = "1450099,,1,basin,1.0,139.0,35.0,2026-01-01\n"
    with (out / "retired_ids.csv").open("a") as f:
        f.write(old_retired)
    merge(local, out, systems, notes, FakeLookup())
    with (out / "watershed_ids.csv").open() as f:
        issued = list(csv.DictReader(f))
    assert [r["watershed_id"] for r in issued] == ids and {r["id_status"] for r in issued} == {
        "issued"
    }
    # Earlier retired rows are kept, and their numbers stay taken.
    assert (out / "retired_ids.csv").read_text().endswith(old_retired)
    # A merge missing a tile of the previous merge would retire its codes: refused.
    (local / "n35e138.csv").rename(local / "n35e138.csv.bak")
    with pytest.raises(ValueError, match="missing"):
        merge(local, out, systems, notes, FakeLookup())
    (local / "n35e138.csv.bak").rename(local / "n35e138.csv")
    # So is turning issued codes provisional again.
    for module in (merge_module, codes_module):
        monkeypatch.setattr(module, "ID_STATUS", "provisional")
    with pytest.raises(ValueError, match="provisional"):
        merge(local, out, systems, notes, FakeLookup())


def test_a_basin_cut_by_the_mosaic_edge_is_grown_to_its_full_extent(tmp_path):
    # A river over three tiles with its mouth in the middle one: the 3×3 mosaic of n35e139
    # reaches n35e138 but the basin continues into n35e137, so it is recomputed on more tiles.
    river = _tile({1: "EEEEEEEE"})
    mouth = _tile({1: "EEEEEo.."})
    raw = make_raw(
        tmp_path / "raw",
        {"n35e137": (river, {}), "n35e138": (river, {}), "n35e139": (mouth, {(1, 5): 20.0})},
    )
    ctx = ctx_for(raw, tmp_path / "out")
    summary = process_tile("n35e139", ctx)
    assert summary["grown"] == ["n35e139-001"]
    row1 = from_origin(139, 36, 1 / N, 1 / N) @ Affine.translation(0, 1)
    one_cell = cell_area_km2((1, 1), row1)[0, 0]
    (unit,) = level1(ctx)
    assert float(unit["area_km2"]) == pytest.approx(22 * one_cell, rel=1e-3)


def _cut_river(tmp_path):
    river = _tile({1: "EEEEEEEE"})
    mouth = _tile({1: "EEEEEo.."})
    raw = make_raw(
        tmp_path / "raw",
        {"n35e137": (river, {}), "n35e138": (river, {}), "n35e139": (mouth, {(1, 5): 20.0})},
    )
    return ctx_for(raw, tmp_path / "out")


def test_a_cut_unit_is_deferred_and_finished_later_with_the_same_result(tmp_path):
    ctx = _cut_river(tmp_path)
    p = plan_tile("n35e139", ctx)
    assert p.units == [] and [(j.kind, j.tile) for j in p.jobs] == [("basin", "n35e139")]
    assert not (ctx.out_dir / "n35e139.csv").exists()  # nothing written until the job is done
    summary = finish_tile(ctx, p, [run_job(j, ctx) for j in p.jobs])
    deferred = (ctx.out_dir / "n35e139.csv").read_text()
    assert summary["grown"] == ["n35e139-001"]
    process_tile("n35e139", ctx)
    assert (ctx.out_dir / "n35e139.csv").read_text() == deferred


def test_tiles_that_the_mosaic_holds_have_no_jobs(single):
    ctx, _ = single
    assert plan_tile("n35e139", ctx).jobs == []


def test_cell_area_of_a_single_row_or_column_is_not_nan():
    tr = from_origin(139, 36, 1 / N, 1 / N)
    assert np.isfinite(cell_area_km2((1, 5), tr)).all()
    assert np.isfinite(cell_area_km2((4, 1), tr)).all()
    assert cell_area_km2((1, 5), tr)[0, 0] == cell_area_km2((3, 5), tr)[0, 0]


def test_committed_class_a_validation_explains_every_large_difference():
    """Issue #7: all 109 一級水系 are compared; every one off by more than 5% has a cause."""
    repo = Path(__file__).resolve().parents[3]
    with (repo / "data/watersheds/japan/class_a_validation.csv").open(encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    assert len(rows) == 109 and all(r["watershed_id"] for r in rows)
    unexplained = [
        r["name"]
        for r in rows
        if max(abs(float(r["diff_ratio"])), abs(float(r["combined_diff_ratio"] or 0))) > 0.05
        and not r["note"]
    ]
    assert unexplained == []


# -- a coast group that no tile would build (cut mosaic glues two real groups) --------------


def _glued_groups(tmp_path):
    """A river along row 3 of n35e139..n35e142 with its only mouth (upa 50) in n35e142. Two
    one-cell coast groups sit beside it: G1 in n35e139 (upa 3) and the larger G2 in n35e140
    (upa 5). On the 3×3 mosaic of n35e139 or n35e140 the river is cut at the east edge with a
    small upa there, so it looks SMALL and glues G1 and G2 into one component whose reference
    (G2's mouth) is not in n35e139."""
    river = _tile({3: "EEEEEEEE"})
    g1 = river.copy()
    g1[2, 3] = 0
    g2 = river.copy()
    g2[2, 3] = 0
    mouth = _tile({3: "EEEo...."})
    raw = make_raw(
        tmp_path / "raw",
        {
            "n35e139": (g1, {(2, 3): 3.0}),
            "n35e140": (g2, {(2, 3): 5.0}),
            "n35e141": (river, {}),
            "n35e142": (mouth, {(3, 3): 50.0}),
        },
    )
    return ctx_for(raw, tmp_path / "out")


def test_a_group_glued_to_a_bigger_one_by_a_cut_river_is_still_built(tmp_path):
    ctx = _glued_groups(tmp_path)
    tiles = ("n35e139", "n35e140", "n35e141", "n35e142")
    summaries = {t: process_tile(t, ctx) for t in tiles}
    groups = {t: s["units_level1"].get("coast_group", 0) for t, s in summaries.items()}
    assert groups == {"n35e139": 1, "n35e140": 1, "n35e141": 0, "n35e142": 0}
    total = sum(float(r["area_km2"]) for t in tiles for r in level1(ctx, t))
    assert total == pytest.approx(sum(s["land_km2"] for s in summaries.values()), abs=1e-2)


def test_the_glued_group_is_deferred_by_the_tile_that_holds_its_pit(tmp_path):
    ctx = _glued_groups(tmp_path)
    (job,) = plan_tile("n35e139", ctx).jobs
    assert (job.kind, job.tile, job.seed) == ("coast_group", "n35e139", cell(2, 3, 139, 35))


def test_a_grown_coast_group_job_returns_its_unit_or_none(tmp_path):
    ctx = _glued_groups(tmp_path)
    (job,) = plan_tile("n35e139", ctx).jobs
    unit, _, _ = run_job(job, ctx)
    assert unit is not None and unit.grown and unit.kind == "coast_group"
    assert unit.props["outlet_lon"] == pytest.approx(cell(2, 3, 139, 35)[0])
    # Seeded at G2 but claimed by n35e139: G2's reference is in n35e140, so no unit here.
    stray = Job("n35e139", "coast_group", cell(2, 3, 140, 35), job.start)
    assert run_job(stray, ctx)[0] is None


def test_jobs_of_one_tile_know_each_others_seeds(tmp_path):
    # Like _glued_groups, plus a second one-cell group G1b in n35e139 below the river: G1 and
    # G1b are separate pieces of the glued component, so the tile defers one job for each.
    ctx = _glued_groups(tmp_path)
    for kind, value in (("dir", 0), ("upa", 2.0)):
        with rasterio.open(ctx.raw_dir / kind / f"n35e139_{kind}.tif", "r+") as dst:
            arr = dst.read(1)
            arr[4, 5] = value
            dst.write(arr, 1)
    ctx = ctx_for(ctx.raw_dir, ctx.out_dir)
    jobs = plan_tile("n35e139", ctx).jobs
    seeds = {j.seed for j in jobs}
    assert seeds == {cell(2, 3, 139, 35), cell(4, 5, 139, 35)}
    for j in jobs:
        assert set(j.siblings) == seeds - {j.seed}


def test_a_group_found_by_two_jobs_is_built_by_one_of_them_only(tmp_path):
    ctx = _glued_groups(tmp_path)
    p = plan_tile("n35e140", ctx)
    (job,) = p.jobs
    assert job.siblings == ()
    # A second job of the same tile seeded inside the same group (as when a cut river splits
    # one group into two pieces; here a point in the same cell): the job with the smaller seed
    # builds it, the other does not.
    other = (job.seed[0], job.seed[1] - 0.001)
    jobs = [
        replace(job, siblings=(other,)),
        replace(job, seed=other, siblings=(job.seed,)),
    ]
    built = [run_job(j, ctx) for j in jobs]
    assert [u is not None for u, _, _ in built] == [False, True]
    summary = finish_tile(ctx, replace(p, jobs=jobs), built)
    assert summary["units_level1"] == {"coast_group": 1}


def test_every_unresolved_pit_is_resolved_whatever_the_target_tiles():
    class Scan:
        def __init__(self, pits):
            self.pits = pits

    scans = {"n35e139": Scan([(139.5, 35.5)]), "n43e141": Scan([(141.5, 43.5), (141.6, 43.6)])}
    known = {pit_key(141.5, 43.5): object()}
    assert missing_pits(scans, known) == [(139.5, 35.5), (141.6, 43.6)]


def test_a_basin_job_is_estimated_from_its_upstream_area():
    small = Job("n35e139", "coast_group", (139.5, 35.5), ("n35e139",))
    giant = replace(small, kind="basin", upa_km2=15528.0)  # 利根川 took 25.8 GB
    assert estimate_mb("n35e139") < estimate_mb(small) < 25_800 < estimate_mb(giant)


def test_the_largest_ready_task_starts_first_when_it_fits():
    # A 9 GB job is ready behind two tiles; 10 GB of a 20 GB budget are in use.
    assert next_task([5, 9, 5], 10, 2, 20, 4) == 1
    # It does not fit: wait instead of letting a tile jump ahead of it.
    assert next_task([5, 12, 5], 10, 2, 20, 4) is None
    # Bigger than the whole budget: it runs alone once nothing else does.
    assert next_task([5, 30], 0, 0, 20, 4) == 1
    # Ties keep the given order; the process count is a limit too.
    assert next_task([5, 5], 0, 0, 20, 4) == 0
    assert next_task([5], 5, 4, 100, 4) is None
    assert next_task([], 0, 0, 20, 4) is None


def test_run_schedules_tiles_and_jobs_and_matches_one_tile_at_a_time(tmp_path):
    ctx = _cut_river(tmp_path)
    # A budget below one estimate: every task runs alone, the deferred basin included.
    summaries = run(ctx.raw_dir, ctx.ksj_dir, tmp_path / "par", 1, 0.0, None, 2, 1)
    assert sorted(s["tile"] for s in summaries) == ["n35e137", "n35e138", "n35e139"]
    assert next(s for s in summaries if s["tile"] == "n35e139")["grown"] == ["n35e139-001"]
    process_tile("n35e139", ctx)

    def rows(path):
        with path.open() as f:
            return [{k: v for k, v in r.items() if k != "generated_at"} for r in csv.DictReader(f)]

    assert rows(tmp_path / "par" / "n35e139.csv") == rows(ctx.out_dir / "n35e139.csv")
    # A large budget: tiles and the job overlap, with the same result.
    run(ctx.raw_dir, ctx.ksj_dir, tmp_path / "wide", 1, 0.0, None, 3, 100_000)
    assert rows(tmp_path / "wide" / "n35e139.csv") == rows(ctx.out_dir / "n35e139.csv")
