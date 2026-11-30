"""Reading J-FlwDir tiles."""

from pathlib import Path

import numpy as np
import pyflwdir
import rasterio
from affine import Affine
from rasterio.merge import merge

#: J-FlwDir v1.4 layout under data/raw: <raw>/<kind>/<tile>_<kind>.tif
SOURCE_VERSION = "J-FlwDir v1.4"


def read_mosaic(raw_dir: Path, kind: str, tiles: tuple[str, ...]) -> tuple[np.ndarray, Affine]:
    """Mosaic the given tiles of one layer (dir / upa / elv)."""
    paths = [raw_dir / kind / f"{t}_{kind}.tif" for t in tiles]
    missing = [str(p) for p in paths if not p.exists()]
    if missing:
        raise FileNotFoundError(
            "J-FlwDir tiles not found (see AGENTS.md > Data and licenses): " + ", ".join(missing)
        )
    srcs = [rasterio.open(p) for p in paths]
    try:
        arr, transform = merge(srcs)
    finally:
        for s in srcs:
            s.close()
    return arr[0], transform


def cell_area_km2(shape: tuple[int, int], transform: Affine) -> np.ndarray:
    """Area of every cell of a regular lat/lon grid, in km²."""
    rows, cols = shape
    lats = transform.f + transform.e * (np.arange(rows) + 0.5)
    lons = transform.c + transform.a * (np.arange(cols) + 0.5)
    return pyflwdir.gis_utils.reggrid_area(lats, lons) / 1e6
