"""Distribution files of the nationwide run: ``watersheds.parquet`` and ``watersheds.pmtiles``.

Both are made from the per-tile GeoJSON in ``out/japan/`` (``japan.process_tile``):

- GeoParquet 1.1 (WKB, lon/lat = OGC:CRS84, the default when ``crs`` is omitted): every unit of
  every level with all attributes (``OUTPUT_FIELDS``), one row group per tile file, so the GeoJSON
  is read one tile at a time. A ``bbox`` covering column allows spatial filtering.
- PMTiles v3 of Mapbox Vector Tiles (gzip): one layer ``watersheds`` with all levels; a level
  appears from ``LEVEL_MINZOOM`` on, so level 1 alone is drawn at low zoom.

Tools are pure Python wheels (pyarrow, shapely, mapbox-vector-tile, pmtiles): the GDAL bundled
in the fiona wheel has the MVT/PMTiles drivers but no Parquet driver, and its writer cannot put
several levels with different zoom ranges into one file through fiona's one-layer API.
"""

import gzip
import json
import math
from collections.abc import Iterable, Iterator
from pathlib import Path

import mapbox_vector_tile
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import shapely
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import Writer

from .build import CREDIT, FIELDS, ID_STATUS, LICENSE, OUTPUT_FIELDS, SOURCE_URL
from .codes import ID_MAP, apply_codes
from .raster import SOURCE_VERSION

GEOPARQUET_VERSION = "1.1.0"
LAYER = "watersheds"
MIN_ZOOM = 4
MAX_ZOOM = 12
#: First zoom at which each level is drawn; deeper levels use the last value.
LEVEL_MINZOOM = {1: 4, 2: 6, 3: 7, 4: 8}
EXTENT = 4096
#: Clip buffer around a tile, in tile units (stops seams at tile borders).
BUFFER = 64
#: Simplification tolerance in tile units (4 units = 0.5 px on a 512 px tile).
SIMPLIFY_UNITS = 4.0
#: Attributes kept in the tiles; the GeoParquet has all of OUTPUT_FIELDS.
TILE_FIELDS = ["watershed_id", "parent_id", "level", "name", "kind", "area_km2"]
#: Half the Web Mercator world width [m].
ORIGIN_SHIFT = 20037508.342789244
ATTRIBUTION = f'<a href="{SOURCE_URL}">{CREDIT}</a> ({LICENSE})'

SCHEMA = pa.schema(
    [
        ("watershed_id", pa.string()),
        ("parent_id", pa.string()),
        ("level", pa.int32()),
        ("name", pa.string()),
        ("kind", pa.string()),
        ("river_system_code", pa.string()),
        ("pfafstetter", pa.string()),
        ("area_km2", pa.float64()),
        ("outlet_lon", pa.float64()),
        ("outlet_lat", pa.float64()),
        ("source_version", pa.string()),
        ("generated_at", pa.string()),
        ("id_status", pa.string()),
        ("geometry", pa.binary()),
        (
            "bbox",
            pa.struct([(k, pa.float64()) for k in ("xmin", "ymin", "xmax", "ymax")]),
        ),
    ]
)
assert SCHEMA.names[: len(OUTPUT_FIELDS)] == OUTPUT_FIELDS


def tile_paths(local: Path) -> list[Path]:
    """Per-tile GeoJSON of the nationwide run (``n35e139.geojson``...), sorted."""
    return sorted(p for p in local.glob("[ns]*[ew]*.geojson") if p.is_file())


def file_metadata() -> dict[str, str]:
    """Credit and licence stored in both files (AGENTS.md > Data and licenses)."""
    return {
        "source_version": SOURCE_VERSION,
        "source_url": SOURCE_URL,
        "credit": CREDIT,
        "license": LICENSE,
        "id_status": ID_STATUS,
    }


def geo_metadata(bbox: list[float], geometry_types: Iterable[str]) -> dict:
    """GeoParquet ``geo`` metadata; no ``crs`` means OGC:CRS84 (lon/lat on WGS 84)."""
    return {
        "version": GEOPARQUET_VERSION,
        "primary_column": "geometry",
        "columns": {
            "geometry": {
                "encoding": "WKB",
                "geometry_types": sorted(set(geometry_types)),
                "bbox": bbox,
                "covering": {"bbox": {k: ["bbox", k] for k in ("xmin", "ymin", "xmax", "ymax")}},
            }
        },
    }


def _table(features: list[dict], source: Path, codes: dict[str, list]) -> pa.Table:
    """Table of one tile's features, with the tile keys replaced by the issued codes."""
    cols: dict[str, list] = {f: [] for f in OUTPUT_FIELDS}
    for feat in features:
        props = feat["properties"]
        if list(props) != FIELDS:
            raise ValueError(f"{source}: attributes {list(props)} are not {FIELDS}")
        props = apply_codes(props, codes, source)
        for f in OUTPUT_FIELDS:
            cols[f].append(props[f])
    geoms = shapely.from_geojson([json.dumps(f["geometry"]) for f in features])
    bounds = shapely.bounds(geoms)
    data = {f: pa.array(cols[f], type=SCHEMA.field(f).type) for f in OUTPUT_FIELDS}
    data["geometry"] = pa.array(shapely.to_wkb(geoms), type=pa.binary())
    data["bbox"] = pa.StructArray.from_arrays(
        [pa.array(bounds[:, i]) for i in range(4)], names=["xmin", "ymin", "xmax", "ymax"]
    )
    return pa.table(data, schema=SCHEMA)


def write_geoparquet(sources: list[Path], out: Path, codes: dict[str, list]) -> dict:
    """Stream the tile GeoJSONs into one GeoParquet with the issued codes (codes.ID_MAP);
    return counts and the level-1 area."""
    if not sources:
        raise ValueError("no tile GeoJSON to package")
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".tmp")
    ids: set[str] = set()
    types: set[str] = set()
    bbox = [math.inf, math.inf, -math.inf, -math.inf]
    counts: dict[int, int] = {}
    area1 = 0.0
    with pq.ParquetWriter(tmp, SCHEMA, compression="zstd") as writer:
        for path in sources:
            features = json.loads(path.read_text())["features"]
            if not features:
                continue
            table = _table(features, path, codes)
            for uid in table["watershed_id"].to_pylist():
                if uid in ids:
                    raise ValueError(f"duplicate watershed_id {uid} ({path})")
                ids.add(uid)
            types.update(f["geometry"]["type"] for f in features)
            b = table["bbox"].combine_chunks()
            bbox = [
                min(bbox[0], min(b.field("xmin").to_pylist())),
                min(bbox[1], min(b.field("ymin").to_pylist())),
                max(bbox[2], max(b.field("xmax").to_pylist())),
                max(bbox[3], max(b.field("ymax").to_pylist())),
            ]
            for f in features:
                p = f["properties"]
                counts[p["level"]] = counts.get(p["level"], 0) + 1
                if p["level"] == 1:
                    area1 += p["area_km2"]
            writer.write_table(table)
        if not ids:
            raise ValueError("no features in the tile GeoJSON")
        writer.add_key_value_metadata(
            {"geo": json.dumps(geo_metadata(bbox, types)), **file_metadata()}
        )
    tmp.replace(out)
    return {
        "units": len(ids),
        "levels": dict(sorted(counts.items())),
        "level1_area_km2": round(area1, 1),
        "bbox": bbox,
    }


# --- vector tiles -------------------------------------------------------------------------


def to_mercator(geoms: np.ndarray) -> np.ndarray:
    """lon/lat (EPSG:4326) → Web Mercator (EPSG:3857) metres."""

    def f(xy: np.ndarray) -> np.ndarray:
        lon, lat = xy[:, 0], np.clip(xy[:, 1], -85.0511, 85.0511)
        x = lon * ORIGIN_SHIFT / 180.0
        y = np.log(np.tan((90.0 + lat) * np.pi / 360.0)) * ORIGIN_SHIFT / np.pi
        return np.column_stack([x, y])

    return shapely.transform(geoms, f)


def tile_size(z: int) -> float:
    return 2 * ORIGIN_SHIFT / 2**z


def tile_bounds(z: int, x: int, y: int) -> tuple[float, float, float, float]:
    """Web Mercator bounds of an XYZ tile (y counted from the north)."""
    s = tile_size(z)
    minx = -ORIGIN_SHIFT + x * s
    maxy = ORIGIN_SHIFT - y * s
    return minx, maxy - s, minx + s, maxy


def tiles_covering(z: int, bounds: tuple[float, float, float, float]) -> Iterator[tuple[int, int]]:
    """(x, y) of the tiles at zoom z that meet Web Mercator ``bounds``."""
    s, n = tile_size(z), 2**z
    x0 = max(0, math.floor((bounds[0] + ORIGIN_SHIFT) / s))
    x1 = min(n - 1, math.floor((bounds[2] + ORIGIN_SHIFT) / s))
    y0 = max(0, math.floor((ORIGIN_SHIFT - bounds[3]) / s))
    y1 = min(n - 1, math.floor((ORIGIN_SHIFT - bounds[1]) / s))
    for x in range(x0, x1 + 1):
        for y in range(y0, y1 + 1):
            yield x, y


def level_minzoom(level: int) -> int:
    return LEVEL_MINZOOM.get(level, max(LEVEL_MINZOOM.values()))


def _tile_properties(row: dict) -> dict:
    # MVT has no null: an absent key means no parent / no name.
    return {k: row[k] for k in TILE_FIELDS if row[k] is not None and row[k] != ""}


def _polygonal(geoms: np.ndarray) -> np.ndarray:
    """Valid polygons: simplifying each part alone can make parts of a MultiPolygon overlap."""
    return shapely.make_valid(geoms, method="structure", keep_collapsed=False)


def encode_tile(z: int, x: int, y: int, geoms: np.ndarray, props: list[dict]) -> bytes | None:
    """One gzipped MVT tile from Web Mercator geometries (already simplified for z)."""
    minx, _, _, maxy = b = tile_bounds(z, x, y)
    unit = tile_size(z) / EXTENT
    pad = BUFFER * unit
    clipped = shapely.clip_by_rect(geoms, b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad)
    # Tile coordinates (y down) on the integer grid, done here with vectorised GEOS calls:
    # the encoder's own quantisation and winding checks run in Python point by point.
    local = shapely.transform(
        clipped, lambda xy: np.column_stack([(xy[:, 0] - minx) / unit, (maxy - xy[:, 1]) / unit])
    )
    try:
        local = shapely.set_precision(local, 1.0)  # snaps to the grid, keeps polygons valid
    except shapely.errors.GEOSException:  # rare: clipping left a ring touching itself
        local = shapely.set_precision(_polygonal(local), 1.0)
    # Exterior rings with positive area in y-down tile space = clockwise on screen (MVT 2.1).
    local = shapely.orient_polygons(local, exterior_cw=False)
    features = [
        {"geometry": g, "properties": p}
        for g, p in zip(local, props, strict=True)
        if g.geom_type in ("Polygon", "MultiPolygon") and not g.is_empty
    ]
    if not features:
        return None
    data = mapbox_vector_tile.encode(
        {"name": LAYER, "features": features},
        default_options={"extents": EXTENT, "y_coord_down": True, "check_winding_order": False},
    )
    return gzip.compress(data, mtime=0)


def _read_units(parquet: Path) -> tuple[np.ndarray, list[dict]]:
    table = pq.read_table(parquet, columns=[*TILE_FIELDS, "geometry"])
    geoms = to_mercator(shapely.from_wkb(table["geometry"].to_numpy(zero_copy_only=False)))
    rows = table.drop_columns(["geometry"]).to_pylist()
    return geoms, rows


def write_pmtiles(
    parquet: Path,
    out: Path,
    min_zoom: int = MIN_ZOOM,
    max_zoom: int = MAX_ZOOM,
    log=print,
) -> dict:
    """Vector tiles of every unit in ``parquet``; return tile counts per zoom."""
    geoms, rows = _read_units(parquet)
    levels = np.array([r["level"] for r in rows])
    props = [_tile_properties(r) for r in rows]
    geo = json.loads(pq.read_metadata(parquet).metadata[b"geo"])
    bbox = geo["columns"]["geometry"]["bbox"]
    order = np.argsort(levels, kind="stable")  # level 1 drawn first in each tile
    counts: dict[int, int] = {}
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".tmp")
    with open(tmp, "wb") as f:
        writer = Writer(f)
        for z in range(min_zoom, max_zoom + 1):
            idx = order[[level_minzoom(int(levels[i])) <= z for i in order]]
            tol = SIMPLIFY_UNITS * tile_size(z) / EXTENT
            simple = _polygonal(shapely.simplify(geoms[idx], tol, preserve_topology=True))
            tiles = sorted(
                tiles_covering(z, tuple(shapely.total_bounds(simple))),
                key=lambda xy: zxy_to_tileid(z, *xy),
            )
            boxes = shapely.box(*np.array([tile_bounds(z, x, y) for x, y in tiles]).T)
            t_idx, g_idx = shapely.STRtree(simple).query(boxes, predicate="intersects")
            by_tile = np.argsort(t_idx, kind="stable")
            t_idx, g_idx = t_idx[by_tile], g_idx[by_tile]
            starts = np.searchsorted(t_idx, np.arange(len(tiles) + 1))
            n = 0
            for t, (x, y) in enumerate(tiles):
                hit = np.sort(g_idx[starts[t] : starts[t + 1]])
                if not len(hit):
                    continue
                data = encode_tile(z, x, y, simple[hit], [props[idx[i]] for i in hit])
                if data is not None:
                    writer.write_tile(zxy_to_tileid(z, x, y), data)
                    n += 1
            counts[z] = n
            log(f"z{z}: {n} tiles, {len(idx)} units")
        header = {
            "tile_type": TileType.MVT,
            "tile_compression": Compression.GZIP,
            "min_lon_e7": int(bbox[0] * 1e7),
            "min_lat_e7": int(bbox[1] * 1e7),
            "max_lon_e7": int(bbox[2] * 1e7),
            "max_lat_e7": int(bbox[3] * 1e7),
            "center_zoom": min_zoom + 1,
            "center_lon_e7": int((bbox[0] + bbox[2]) / 2 * 1e7),
            "center_lat_e7": int((bbox[1] + bbox[3]) / 2 * 1e7),
        }
        writer.finalize(header, pmtiles_metadata(min_zoom, max_zoom))
    tmp.replace(out)
    return {"tiles": counts}


def pmtiles_metadata(min_zoom: int, max_zoom: int) -> dict:
    return {
        "name": "流域オープンデータ 流域ポリゴン",
        "format": "pbf",
        "type": "overlay",
        "attribution": ATTRIBUTION,
        "description": "J-FlwDir から計算した入れ子の流域。IDは暫定（provisional）",
        **file_metadata(),
        "level_minzoom": {str(k): v for k, v in LEVEL_MINZOOM.items()},
        "vector_layers": [
            {
                "id": LAYER,
                "minzoom": min_zoom,
                "maxzoom": max_zoom,
                "fields": {
                    "watershed_id": "String",
                    "parent_id": "String",
                    "level": "Number",
                    "name": "String",
                    "kind": "String",
                    "area_km2": "Number",
                },
            }
        ],
    }


def package(local: Path, dist: Path, log=print) -> dict:
    """``local/<tile>.geojson`` → ``dist/watersheds.parquet`` + ``dist/watersheds.pmtiles``."""
    parquet = dist / "watersheds.parquet"
    id_map = local / ID_MAP
    if not id_map.exists():
        raise FileNotFoundError(f"{id_map} not found: run build:japan (or --merge-only) first")
    stats = write_geoparquet(tile_paths(local), parquet, json.loads(id_map.read_text()))
    log(f"wrote {parquet}: {stats}")
    pmtiles = dist / "watersheds.pmtiles"
    stats |= write_pmtiles(parquet, pmtiles, log=log)
    log(f"wrote {pmtiles}")
    return stats
