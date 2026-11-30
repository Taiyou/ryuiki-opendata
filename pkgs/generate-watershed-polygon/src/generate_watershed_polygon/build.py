"""Build the nested watershed map of one river system from J-FlwDir."""

import csv
import json
from dataclasses import asdict, dataclass
from datetime import date
from pathlib import Path

import numpy as np
import pyflwdir
import rasterio
from affine import Affine
from rasterio.features import shapes
from rasterio.transform import rowcol, xy

from .depressions import Spill, joined_depressions
from .hierarchy import units
from .names import burn_streams, load_streams, main_stem, pick_name, w05_paths
from .raster import (
    SOURCE_VERSION,
    available_tiles,
    cell_area_km2,
    read_mosaic,
    tile_of,
    tiles_to_add,
)
from .systems import RiverSystem

#: Only sources actually used. J-FlwDir is itself derived from 国土地理院 基盤地図情報.
CREDIT = "J-FlwDir（東京大学・京都大学。国土地理院 基盤地図情報をもとに作成）を加工して作成"
SOURCE_URL = "https://global-hydrodynamics.github.io/J-FlwDir"
#: IDs stay provisional until the ID spec is fixed (docs/watershed-map-plan.md milestone 3).
ID_STATUS = "provisional"
LICENSE = "CC BY 4.0"
#: Search radius (cells, ~30 m each) for snapping the configured mouth to the real outlet.
SNAP_RADIUS = 200
#: The automatically tiled basin may fall short of J-FlwDir's upstream area at the mouth by
#: at most this ratio (相模川・天竜川 agree within 0.1%).
UPA_TOLERANCE = 0.01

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


@dataclass
class Result:
    system: RiverSystem
    #: J-FlwDir tiles the system was computed from.
    tiles: tuple[str, ...]
    features: list[dict]
    spills: list[dict]
    params: dict

    @property
    def area_km2(self) -> float:
        return self.features[0]["properties"]["area_km2"]  # level 1 comes first

    def validation(self) -> dict:
        diff = self.area_km2 / self.system.published_area_km2 - 1
        return {
            "area_km2": round(self.area_km2, 1),
            "published_area_km2": self.system.published_area_km2,
            "published_area_source": self.system.published_area_source,
            "diff_ratio": round(diff, 4),
        }


def snap_mouth(upa: np.ndarray, transform: Affine, lon: float, lat: float) -> tuple[int, int]:
    """Cell with the largest upstream area within SNAP_RADIUS of (lon, lat)."""
    r0, c0 = rowcol(transform, lon, lat)
    rs = slice(max(r0 - SNAP_RADIUS, 0), r0 + SNAP_RADIUS)
    cs = slice(max(c0 - SNAP_RADIUS, 0), c0 + SNAP_RADIUS)
    win = np.nan_to_num(upa[rs, cs], nan=-1)
    dr, dc = np.unravel_index(np.argmax(win), win.shape)
    return rs.start + int(dr), cs.start + int(dc)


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


def _basin(system: RiverSystem, raw_dir: Path, tiles: tuple[str, ...]) -> _Basin:
    """The system's basin on the mosaic of ``tiles``."""
    d8, transform = read_mosaic(raw_dir, "dir", tiles)
    upa, _ = read_mosaic(raw_dir, "upa", tiles)
    elv, _ = read_mosaic(raw_dir, "elv", tiles)
    d8 = d8.astype("uint8")

    flw = pyflwdir.from_array(d8, ftype="d8", transform=transform, latlon=True)
    labels = flw.basins()
    mr, mc = snap_mouth(upa, transform, *system.mouth)
    main_label = int(labels[mr, mc])
    if main_label == 0:
        raise ValueError(f"{system.slug}: no basin near the mouth {system.mouth} in tiles {tiles}")

    pit_labels = {int(v) for v in np.unique(labels[d8 == 255])} - {0}
    joined = [s for s in joined_depressions(labels, elv, pit_labels) if s.target == main_label]
    mask = np.isin(labels, [main_label, *(s.pit for s in joined)])
    return _Basin(tiles, d8, upa, transform, labels, main_label, joined, mask)


def find_basin(system: RiverSystem, raw_dir: Path) -> _Basin:
    """Start from the mouth's tile; while the basin touches the border of a loaded tile whose
    neighbour exists, add that neighbour and recompute. Missing tiles (sea only) are skipped.

    With ``system.tiles`` set, use exactly those, and touching the mosaic edge is an error.
    """
    if system.tiles is not None:
        b = _basin(system, raw_dir, system.tiles)
        edge = np.zeros_like(b.mask)
        edge[[0, -1], :] = edge[:, [0, -1]] = True
        if (b.mask & edge).any():
            raise ValueError(
                f"{system.slug}: basin reaches the edge of tiles {system.tiles};"
                " add the missing tiles or drop the override"
            )
        return b

    available = available_tiles(raw_dir)
    start = tile_of(*system.mouth)
    if start not in available:
        raise FileNotFoundError(
            f"J-FlwDir tiles not found (see AGENTS.md > Data and licenses): {start}"
            f" (mouth of {system.slug}) under {raw_dir / 'dir'}"
        )
    # Every tile the snap window reaches, so the mouth snaps to the same river as on a full map.
    with rasterio.open(raw_dir / "dir" / f"{start}_dir.tif") as src:
        r = SNAP_RADIUS * src.transform.a
    lon, lat = system.mouth
    window = {tile_of(lon + dx, lat + dy) for dx in (-r, 0, r) for dy in (-r, 0, r)}
    tiles = tuple(sorted(window & available))
    while True:
        b = _basin(system, raw_dir, tiles)
        add = tiles_to_add(b.mask, b.transform, tiles, available)
        if not add:
            break
        tiles = tuple(sorted({*tiles, *add}))
        del b  # free the smaller mosaic before reading the larger one

    # A tile missing from data/raw is taken as sea. If one was simply not downloaded, the basin
    # comes out cut short: J-FlwDir's own upstream area at the mouth gives that away.
    mr, mc = snap_mouth(b.upa, b.transform, *system.mouth)
    expected = float(b.upa[mr, mc])
    got = float(cell_area_km2(b.mask.shape, b.transform)[b.labels == b.main_label].sum())
    if got < expected * (1 - UPA_TOLERANCE):
        raise ValueError(
            f"{system.slug}: basin {got:.1f} km2 on tiles {tiles} is smaller than the upstream"
            f" area at the mouth ({expected:.1f} km2); a J-FlwDir tile is probably missing"
        )
    return b


def build(
    system: RiverSystem, raw_dir: Path, names_dir: Path, depth: int, upa_min: float
) -> Result:
    streams = load_streams(w05_paths(names_dir, system.prefectures))
    b = find_basin(system, raw_dir)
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
    generated_at = date.today().isoformat()
    features = []
    for unit, mask in units(system.slug, pfaf, depth):
        r, c = outlet_cell(mask, main, upa_c)
        lon, lat = xy(tr, r, c)
        props = {
            "watershed_id": unit.watershed_id,
            "parent_id": unit.parent_id,
            "level": unit.level,
            "name": system.name
            if unit.level == 1
            else pick_name(main_stem((r, c), mask & main, upstream), stream_raster, stream_names),
            "kind": "basin",
            "area_km2": round(float(area[mask].sum()), 3),
            "outlet_lon": round(float(lon), 6),
            "outlet_lat": round(float(lat), 6),
            "source_version": SOURCE_VERSION,
            "generated_at": generated_at,
            "id_status": ID_STATUS,
        }
        geoms = [g for g, _ in shapes(mask.astype("uint8"), mask=mask, transform=tr)]
        geometry = (
            geoms[0]
            if len(geoms) == 1
            else {"type": "MultiPolygon", "coordinates": [g["coordinates"] for g in geoms]}
        )
        features.append({"type": "Feature", "geometry": geometry, "properties": props})

    return Result(
        system=system,
        tiles=b.tiles,
        features=features,
        spills=[_spill_dict(s, transform) for s in joined],
        params={"depth": depth, "upa_min_km2": upa_min},
    )


def _spill_dict(s: Spill, transform: Affine) -> dict:
    lon, lat = xy(transform, s.row, s.col)
    return {"spill_lon": round(lon, 6), "spill_lat": round(lat, 6), "spill_height_m": s.height}


def _system_dict(result: Result) -> dict:
    """The system's settings with the tiles actually used, in the published key order."""
    d = asdict(result.system)
    d.pop("tiles")
    slug, name = d.pop("slug"), d.pop("name")
    return {"slug": slug, "name": name, "tiles": list(result.tiles), **d}


def write(result: Result, out_dir: Path) -> list[Path]:
    """Write GeoJSON, the ID table (CSV) and metadata.json into out_dir."""
    out_dir.mkdir(parents=True, exist_ok=True)
    slug = result.system.slug
    meta = {
        "system": _system_dict(result),
        "source_version": SOURCE_VERSION,
        "source_url": SOURCE_URL,
        "credit": CREDIT,
        "license": LICENSE,
        "id_status": ID_STATUS,
        "params": result.params,
        "joined_depressions": result.spills,
        "validation": result.validation(),
    }
    geojson = out_dir / f"watersheds_{slug}.geojson"
    geojson.write_text(
        json.dumps(
            {"type": "FeatureCollection", "metadata": meta, "features": result.features},
            ensure_ascii=False,
        )
    )
    table = out_dir / "watershed_ids.csv"
    with table.open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=FIELDS)
        w.writeheader()
        for feat in result.features:
            w.writerow(feat["properties"])
    metadata = out_dir / "metadata.json"
    metadata.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n")
    return [geojson, table, metadata]
