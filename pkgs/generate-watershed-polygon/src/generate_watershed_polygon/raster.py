"""Reading J-FlwDir tiles."""

import math
import re
from pathlib import Path

import numpy as np
import pyflwdir
import rasterio
from affine import Affine
from rasterio.merge import merge

#: J-FlwDir v1.4 layout under data/raw: <raw>/<kind>/<tile>_<kind>.tif
SOURCE_VERSION = "J-FlwDir v1.4"
#: d8 value of the sea. Gaps in a mosaic (sea-only squares, which J-FlwDir does not ship) are
#: filled with it; the default fill 0 would turn them into river mouths.
SEA = 247

_TILE = re.compile(r"n(\d{2})e(\d{3})")
#: Border of a tile facing the neighbour (dlat, dlon): rows by dlat, columns by dlon.
_ROWS = {1: slice(0, 1), 0: slice(None), -1: slice(-1, None)}
_COLS = {-1: slice(0, 1), 0: slice(None), 1: slice(-1, None)}


def tile_name(lat: int, lon: int) -> str:
    """J-FlwDir tile whose south-west corner is (lat, lon), e.g. n35e139."""
    return f"n{lat:02d}e{lon:03d}"


def tile_of(lon: float, lat: float) -> str:
    return tile_name(math.floor(lat), math.floor(lon))


def available_tiles(raw_dir: Path) -> set[str]:
    """Tiles present under <raw>/dir/."""
    return {p.name.removesuffix("_dir.tif") for p in (raw_dir / "dir").glob("*_dir.tif")}


def read_mosaic(raw_dir: Path, kind: str, tiles: tuple[str, ...]) -> tuple[np.ndarray, Affine]:
    """Mosaic the given tiles of one layer (dir / upa / elv); gaps in dir are sea."""
    paths = [raw_dir / kind / f"{t}_{kind}.tif" for t in tiles]
    missing = [str(p) for p in paths if not p.exists()]
    if missing:
        raise FileNotFoundError(
            "J-FlwDir tiles not found (see AGENTS.md > Data and licenses): " + ", ".join(missing)
        )
    srcs = [rasterio.open(p) for p in paths]
    try:
        arr, transform = merge(srcs, nodata=SEA if kind == "dir" else None)
    finally:
        for s in srcs:
            s.close()
    return arr[0], transform


def tiles_to_add(
    mask: np.ndarray, transform: Affine, tiles: tuple[str, ...], available: set[str]
) -> set[str]:
    """Available, not yet loaded tiles that ``mask`` touches across a loaded tile's border.

    ``mask`` is on the mosaic of ``tiles`` (``transform``). A cell on a tile's north row needs
    the tile to the north; a corner cell also needs the diagonal one.
    """
    n = round(1 / transform.a)  # cells per degree
    add = set()
    for t in tiles:
        m = _TILE.fullmatch(t)
        if m is None:
            raise ValueError(f"not a J-FlwDir tile name: {t}")
        lat, lon = int(m[1]), int(m[2])
        r0 = round((transform.f - (lat + 1)) * n)
        c0 = round((lon - transform.c) * n)
        tile = mask[r0 : r0 + n, c0 : c0 + n]
        for dlat in (-1, 0, 1):
            for dlon in (-1, 0, 1):
                nb = tile_name(lat + dlat, lon + dlon)
                if (dlat, dlon) == (0, 0) or nb in tiles or nb not in available:
                    continue
                if tile[_ROWS[dlat], _COLS[dlon]].any():
                    add.add(nb)
    return add


def parse_tile(tile: str) -> tuple[int, int]:
    """(lat, lon) of a tile name."""
    m = _TILE.fullmatch(tile)
    if m is None:
        raise ValueError(f"not a J-FlwDir tile name: {tile}")
    return int(m[1]), int(m[2])


def neighbourhood(tile: str, available: set[str]) -> tuple[str, ...]:
    """The tile and its existing 8 neighbours, sorted."""
    lat, lon = parse_tile(tile)
    around = {tile_name(lat + dy, lon + dx) for dy in (-1, 0, 1) for dx in (-1, 0, 1)}
    return tuple(sorted(around & available))


def tile_slices(tile: str, transform: Affine) -> tuple[slice, slice]:
    """Rows and columns of ``tile`` on a mosaic with ``transform``."""
    n = round(1 / transform.a)
    lat, lon = parse_tile(tile)
    r0 = round((transform.f - (lat + 1)) * n)
    c0 = round((lon - transform.c) * n)
    return slice(r0, r0 + n), slice(c0, c0 + n)


def open_edges(
    shape: tuple[int, int], transform: Affine, tiles: tuple[str, ...], available: set[str]
) -> np.ndarray:
    """Cells on the mosaic's border that face an available tile which is not loaded.

    A unit touching them may continue there: it is incomplete (same rule as tiles_to_add).
    """
    edge = np.zeros(shape, dtype=bool)
    for t in tiles:
        lat, lon = parse_tile(t)
        rs, cs = tile_slices(t, transform)
        for dlat in (-1, 0, 1):
            for dlon in (-1, 0, 1):
                nb = tile_name(lat + dlat, lon + dlon)
                if (dlat, dlon) == (0, 0) or nb in tiles or nb not in available:
                    continue
                edge[rs, cs][_ROWS[dlat], _COLS[dlon]] = True
    return edge


def cell_area_km2(shape: tuple[int, int], transform: Affine) -> np.ndarray:
    """Area of every cell of a regular lat/lon grid, in km²."""
    rows, cols = shape
    # reggrid_area needs two cells per axis to know the spacing (one gives NaN).
    nr, nc = max(rows, 2), max(cols, 2)
    lats = transform.f + transform.e * (np.arange(nr) + 0.5)
    lons = transform.c + transform.a * (np.arange(nc) + 0.5)
    return pyflwdir.gis_utils.reggrid_area(lats, lons)[:rows, :cols] / 1e6
