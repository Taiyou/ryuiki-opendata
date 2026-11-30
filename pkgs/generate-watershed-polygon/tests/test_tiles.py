"""Automatic tile selection on tiny synthetic 1°×1° tiles (8×8 cells, no real data needed)."""

import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin

from generate_watershed_polygon import build
from generate_watershed_polygon.build import find_basin
from generate_watershed_polygon.raster import SEA, cell_area_km2, read_mosaic, tiles_to_add
from generate_watershed_polygon.systems import RiverSystem

N = 8  # cells per degree
E, S, N_, MOUTH = 1, 4, 64, 0

# n35e139 (mouth tile): a river along row 4 to a mouth at column 6. Rows 3 and 5 drain into it,
# and a stream along column 2 starts at the north edge, where no tile exists (sea only).
EAST = np.full((N, N), SEA, dtype="uint8")
EAST[4, :6], EAST[4, 6] = E, MOUTH
EAST[3, :6], EAST[5, :6] = S, N_
EAST[0:3, 2] = S
# n35e138: the river's upper reach, flowing east across the shared border. Its west edge
# borders n35e137, which does not exist either.
WEST = np.full((N, N), SEA, dtype="uint8")
WEST[4, :], WEST[3, :], WEST[5, :] = E, S, N_
# n34e139: exists, all sea; the basin never touches it, so it must not be loaded.
SOUTH = np.full((N, N), SEA, dtype="uint8")
TILES = {"n35e139": EAST, "n35e138": WEST, "n34e139": SOUTH}
MOUTH_LONLAT = (139 + 6.5 / N, 36 - 4.5 / N)


def _land_km2(d8, lon, lat):
    return float(cell_area_km2((N, N), from_origin(lon, lat + 1, 1 / N, 1 / N))[d8 != SEA].sum())


#: J-FlwDir's upstream area at the mouth: the whole basin (both tiles).
BASIN_KM2 = _land_km2(EAST, 139, 35) + _land_km2(WEST, 138, 35)


def _write(path, arr, lon, lat):
    with rasterio.open(
        path, "w", driver="GTiff", height=N, width=N, count=1, dtype=arr.dtype,
        crs="EPSG:4326", transform=from_origin(lon, lat + 1, 1 / N, 1 / N),
    ) as dst:  # fmt: skip
        dst.write(arr, 1)


@pytest.fixture(autouse=True)
def small_snap_window(monkeypatch):
    monkeypatch.setattr(build, "SNAP_RADIUS", 2)  # cells; the default would span every tile


def _raw(tmp_path, mouth_upa):
    for kind in ("dir", "upa", "elv"):
        (tmp_path / kind).mkdir()
    for name, d8 in TILES.items():
        lat, lon = int(name[1:3]), int(name[4:7])
        upa = np.where(d8 == SEA, 0, 1).astype("float32")
        if name == "n35e139":
            upa[4, 6] = mouth_upa
        for kind, arr in {"dir": d8, "upa": upa, "elv": np.zeros((N, N), "float32")}.items():
            _write(tmp_path / kind / f"{name}_{kind}.tif", arr, lon, lat)
    return tmp_path


@pytest.fixture
def raw(tmp_path):
    return _raw(tmp_path, BASIN_KM2)


def _system(tiles=None):
    return RiverSystem("toy", "テスト川", MOUTH_LONLAT, (), 1.0, "test", tiles=tiles)


def test_basin_touching_a_tile_edge_pulls_in_that_tile(raw):
    b = find_basin(_system(), raw)
    assert b.tiles == ("n35e138", "n35e139")  # no n34e139 (untouched), no n36e139 (missing)
    land = sum(int((d8 != SEA).sum()) for d8 in (EAST, WEST))
    assert int(b.mask.sum()) == land


def test_basin_smaller_than_the_upstream_area_at_the_mouth_is_an_error(tmp_path):
    # As if the source of the river were in a tile that was never downloaded.
    raw = _raw(tmp_path, BASIN_KM2 * 2)
    with pytest.raises(ValueError, match="tile is probably missing"):
        find_basin(_system(), raw)


def test_start_includes_tiles_the_snap_window_reaches(raw, monkeypatch):
    monkeypatch.setattr(build, "SNAP_RADIUS", 8)  # 1° reaches n34e139 to the south
    assert "n34e139" in find_basin(_system(), raw).tiles


def test_tile_override_still_errors_at_the_mosaic_edge(raw):
    with pytest.raises(ValueError, match="edge of tiles"):
        find_basin(_system(tiles=("n35e139",)), raw)


def test_mouth_tile_must_exist(raw):
    s = RiverSystem("toy", "テスト川", (130.5, 30.5), (), 1.0, "test")
    with pytest.raises(FileNotFoundError, match="n30e130"):
        find_basin(s, raw)


def test_gaps_in_the_mosaic_are_sea_not_river_mouths(raw):
    # Diagonal tiles: the two other squares of the 2×2 mosaic have no file.
    d8, _ = read_mosaic(raw, "dir", ("n34e139", "n35e138"))
    assert d8.shape == (2 * N, 2 * N)
    assert (d8[:N, N:] == SEA).all() and (d8[N:, :N] == SEA).all()


@pytest.mark.parametrize(
    ("cell", "expected"),
    [
        ((0, 3), {"n36e139"}),  # north row
        ((3, N - 1), {"n35e140"}),  # east column
        ((N - 1, 0), {"n34e138", "n34e139", "n35e138"}),  # south-west corner
        ((3, 3), set()),  # interior
    ],
)
def test_tiles_to_add_by_border(cell, expected):
    mask = np.zeros((N, N), dtype=bool)
    mask[cell] = True
    transform = from_origin(139, 36, 1 / N, 1 / N)
    available = {"n36e139", "n35e140", "n34e138", "n34e139", "n35e138"}
    assert tiles_to_add(mask, transform, ("n35e139",), available) == expected
