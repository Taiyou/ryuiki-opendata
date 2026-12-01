"""One basin's nested watershed units (Pfafstetter) from J-FlwDir, and shared output pieces."""

from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pyflwdir
from affine import Affine
from rasterio.features import shapes
from rasterio.transform import rowcol, xy

from .depressions import DepressionInfo, Spill, dep_links
from .hierarchy import units
from .names import burn_streams, main_stem, pick_name
from .raster import SOURCE_VERSION, available_tiles, cell_area_km2, read_mosaic, tiles_to_add

#: Only sources actually used. J-FlwDir is itself derived from 国土地理院 基盤地図情報.
CREDIT = "J-FlwDir（東京大学・京都大学。国土地理院 基盤地図情報をもとに作成）を加工して作成"
SOURCE_URL = "https://global-hydrodynamics.github.io/J-FlwDir"
#: IDs stay provisional until the ID spec is fixed (docs/watershed-map-plan.md milestone 3).
ID_STATUS = "provisional"
LICENSE = "CC BY 4.0"

FIELDS = [
    "watershed_id",
    "parent_id",
    "level",
    "name",
    "kind",
    "area_km2",
    "outlet_lon",
    "outlet_lat",
    "source_version",
    "generated_at",
    "id_status",
]
#: Attributes the merge adds to every unit (docs/watershed-map-plan.md「流域コード」). They carry
#: the meaning a code must not be parsed for, and may change between versions while the code
#: stays: the 水系 number most of the unit's W05 streams belong to, and the unit's Pfafstetter
#: code (level ≥ 2; empty for level 1).
CODE_FIELDS = ["river_system_code", "pfafstetter"]
#: Attributes of the merged table and the distribution files: FIELDS (per-tile results) with
#: CODE_FIELDS after ``kind``.
OUTPUT_FIELDS = [*FIELDS[:5], *CODE_FIELDS, *FIELDS[5:]]


def outlet_cell(unit: np.ndarray, main: np.ndarray, upa: np.ndarray) -> tuple[int, int]:
    """Largest upstream area of the unit on the main network.

    Joined depressions carry their own, disconnected upstream area (河口湖: 144 km²); counting
    them would put a tributary unit's outlet inside the lake.
    """
    r, c = np.unravel_index(np.argmax(np.where(unit & main, upa, -1)), unit.shape)
    return int(r), int(c)


@dataclass
class _Basin:
    tiles: tuple[str, ...]
    d8: np.ndarray
    upa: np.ndarray
    transform: Affine
    labels: np.ndarray
    main_label: int
    joined: list[Spill]
    mask: np.ndarray  # main basin + joined depressions


def _basin(
    mouth: tuple[float, float],
    raw_dir: Path,
    tiles: tuple[str, ...],
    depressions: list[DepressionInfo],
) -> _Basin:
    """The basin of the exact cell ``mouth`` (lon, lat) on the mosaic of ``tiles``, with the
    depressions that spill into it (resolved beforehand, japan.py)."""
    d8, transform = read_mosaic(raw_dir, "dir", tiles)
    upa, _ = read_mosaic(raw_dir, "upa", tiles)
    d8 = d8.astype("uint8")

    flw = pyflwdir.from_array(d8, ftype="d8", transform=transform, latlon=True)
    labels = flw.basins()
    main_label = int(labels[rowcol(transform, *mouth)])
    if main_label == 0:
        raise ValueError(f"no basin at the mouth {mouth} in tiles {tiles}")
    joined = [s for s in dep_links(depressions, labels, transform) if s.target == main_label]
    mask = np.isin(labels, [main_label, *(s.pit for s in joined)])
    return _Basin(tiles, d8, upa, transform, labels, main_label, joined, mask)


def grow_basin(
    mouth: tuple[float, float],
    raw_dir: Path,
    tiles: tuple[str, ...],
    depressions: list[DepressionInfo],
) -> _Basin:
    """The basin of ``mouth`` on ``tiles``, recomputed with more tiles while it touches the
    border of a loaded tile whose neighbour exists. Missing tiles (sea only) are skipped."""
    available = available_tiles(raw_dir)
    while True:
        b = _basin(mouth, raw_dir, tiles, depressions)
        add = tiles_to_add(b.mask, b.transform, tiles, available)
        if not add:
            return b
        tiles = tuple(sorted({*tiles, *add}))
        del b  # free the smaller mosaic before reading the larger one


def mask_geometry(mask: np.ndarray, transform: Affine) -> dict:
    """GeoJSON (Multi)Polygon of the True cells."""
    geoms = [g for g, _ in shapes(mask.astype("uint8"), mask=mask, transform=transform)]
    if len(geoms) == 1:
        return geoms[0]
    return {"type": "MultiPolygon", "coordinates": [g["coordinates"] for g in geoms]}


def unit_properties(
    watershed_id: str,
    parent_id: str | None,
    level: int,
    name: str | None,
    kind: str,
    area_km2: float,
    lonlat: tuple[float, float],
    generated_at: str,
) -> dict:
    """Output attributes of one unit, in FIELDS order."""
    return {
        "watershed_id": watershed_id,
        "parent_id": parent_id,
        "level": level,
        "name": name,
        "kind": kind,
        "area_km2": round(area_km2, 3),
        "outlet_lon": round(float(lonlat[0]), 6),
        "outlet_lat": round(float(lonlat[1]), 6),
        "source_version": SOURCE_VERSION,
        "generated_at": generated_at,
        "id_status": ID_STATUS,
    }


def basin_features(
    b: _Basin,
    slug: str,
    streams: list[tuple[dict, str]],
    depth: int,
    upa_min: float,
    generated_at: str,
) -> list[dict]:
    """Pfafstetter units of one basin (``b`` may be cropped to the basin's neighbourhood).

    Level 1 is the whole basin. Every unit is named by its main stem (``names.py``).
    """
    d8, upa, transform, labels = b.d8, b.upa, b.transform, b.labels
    main_label, joined, system_mask = b.main_label, b.joined, b.mask

    # Crop to the system's bounding box.
    rows, cols = np.nonzero(system_mask)
    sl = (slice(rows.min(), rows.max() + 1), slice(cols.min(), cols.max() + 1))
    tr = transform @ Affine.translation(cols.min(), rows.min())
    main = (labels == main_label)[sl]
    flw_main = pyflwdir.from_array(d8[sl], ftype="d8", transform=tr, latlon=True, mask=main)
    pfaf, _ = flw_main.subbasins_pfafstetter(depth=depth, uparea=upa[sl], upa_min=upa_min)
    # A joined depression takes the code of the cell it overflows into.
    for s in joined:
        pfaf[labels[sl] == s.pit] = pfaf[s.row - sl[0].start, s.col - sl[1].start]

    area = cell_area_km2(main.shape, tr)
    upa_c = np.nan_to_num(upa[sl], nan=-1)
    upstream = flw_main.main_upstream(uparea=upa_c.ravel()).reshape(main.shape)
    stream_raster, stream_names = burn_streams(streams, main.shape, tr)
    features = []
    for unit, mask in units(slug, pfaf, depth):
        r, c = outlet_cell(mask, main, upa_c)
        stem = main_stem((r, c), mask & main, upstream)
        unit_name = pick_name(stem, stream_raster, stream_names)
        props = unit_properties(
            unit.watershed_id,
            unit.parent_id,
            unit.level,
            unit_name,
            "basin",
            float(area[mask].sum()),
            xy(tr, r, c),
            generated_at,
        )
        features.append(
            {"type": "Feature", "geometry": mask_geometry(mask, tr), "properties": props}
        )
    return features
