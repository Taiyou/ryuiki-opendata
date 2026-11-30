"""End to end on a tiny synthetic J-FlwDir tile (no real data needed)."""

import csv
import json

import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin

from generate_watershed_polygon.build import FIELDS, build, outlet_cell, write
from generate_watershed_polygon.raster import cell_area_km2
from generate_watershed_polygon.systems import RiverSystem

RES = 1 / 3600  # J-FlwDir: 1 arc-second
ORIGIN = (139.0, 35.01)
E, S, SEA, PIT = 1, 4, 247, 255

# A river flowing east along row 2 to a mouth (0) at column 6; column 7 is sea.
# Rows 0-1 drain south, rows 3-4 drain north into it. A depression sits at (0, 0)-(1, 1).
# The whole thing is wrapped in one ring of sea so the basin does not touch the tile edge.
CORE = np.array(
    [
        [PIT, 16, S, S, S, S, SEA, SEA],
        [64, 32, S, S, S, S, SEA, SEA],
        [E, E, E, E, E, E, 0, SEA],
        [64, 64, 64, 64, 64, 64, SEA, SEA],
        [64, 64, 64, 64, 64, 64, SEA, SEA],
    ],
    dtype="uint8",
)
CORE_ELV = np.full(CORE.shape, 100.0, dtype="float32")
CORE_ELV[0:2, 0:2] = [[5, 6], [7, 8]]
CORE_ELV[0, 2] = 20  # lowest rim of the depression is towards the river basin
DIR = np.pad(CORE, 1, constant_values=SEA)
ELV = np.pad(CORE_ELV, 1, constant_values=0)
MOUTH = (ORIGIN[0] + 7.5 * RES, ORIGIN[1] - 3.5 * RES)  # CORE (2, 6) + ring


def _write(path, arr, transform):
    with rasterio.open(
        path, "w", driver="GTiff", height=arr.shape[0], width=arr.shape[1], count=1,
        dtype=arr.dtype, crs="EPSG:4326", transform=transform,
    ) as dst:  # fmt: skip
        dst.write(arr, 1)


def _upa(d8):
    return np.where(d8 == SEA, 0, 1).astype("float32").cumsum(axis=1) * 0.001


@pytest.fixture
def raw(tmp_path):
    transform = from_origin(ORIGIN[0], ORIGIN[1], RES, RES)
    for kind, arr in {"dir": DIR, "upa": _upa(DIR), "elv": ELV}.items():
        (tmp_path / kind).mkdir()
        _write(tmp_path / kind / f"t_{kind}.tif", arr, transform)
    return tmp_path, transform


def system():
    return RiverSystem("toy", "テスト川", ("t",), MOUTH, 0.03, "test")


def test_level1_covers_basin_and_joined_depression(raw):
    raw_dir, transform = raw
    result = build(system(), raw_dir, depth=1, upa_min=0.0)
    level1 = result.features[0]["properties"]
    land = DIR != SEA
    expected = cell_area_km2(DIR.shape, transform)[land].sum()
    assert level1["watershed_id"] == "toy"
    assert level1["area_km2"] == pytest.approx(expected, abs=1e-3)
    assert len(result.spills) == 1
    assert level1["outlet_lon"] == pytest.approx(MOUTH[0])
    assert level1["id_status"] == "provisional"


def test_outlet_ignores_the_joined_depressions_own_upstream_area():
    unit = np.array([[True, True, True]])
    main = np.array([[False, True, True]])  # cell 0 is a joined depression
    upa = np.array([[144.0, 3.0, 5.0]])
    assert outlet_cell(unit, main, upa) == (0, 2)


def test_basin_touching_the_tile_edge_is_an_error(tmp_path):
    transform = from_origin(ORIGIN[0], ORIGIN[1], RES, RES)
    for kind, arr in {"dir": CORE, "upa": _upa(CORE), "elv": CORE_ELV}.items():
        (tmp_path / kind).mkdir()
        _write(tmp_path / kind / f"t_{kind}.tif", arr, transform)
    s = RiverSystem(
        "toy", "テスト川", ("t",), (ORIGIN[0] + 6.5 * RES, ORIGIN[1] - 2.5 * RES), 1, "t"
    )
    with pytest.raises(ValueError, match="edge of tiles"):
        build(s, tmp_path, depth=1, upa_min=0.0)


def test_write_outputs_have_plan_fields_and_credit(raw, tmp_path):
    raw_dir, _ = raw
    out = tmp_path / "out"
    write(build(system(), raw_dir, depth=1, upa_min=0.0), out)
    with (out / "watershed_ids.csv").open() as f:
        assert csv.DictReader(f).fieldnames == FIELDS
    gj = json.loads((out / "watersheds_toy.geojson").read_text())
    assert gj["metadata"]["license"] == "CC BY 4.0"
    assert "J-FlwDir" in gj["metadata"]["credit"]
    assert all(set(f["properties"]) == set(FIELDS) for f in gj["features"])


def test_missing_tiles_fail_clearly(tmp_path):
    with pytest.raises(FileNotFoundError, match="J-FlwDir tiles not found"):
        build(system(), tmp_path, depth=1, upa_min=0.0)
