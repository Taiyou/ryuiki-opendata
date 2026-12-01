"""GeoParquet and PMTiles packaging on tiny synthetic tile GeoJSONs (no real data needed)."""

import gzip
import json
import math

import mapbox_vector_tile
import numpy as np
import pyarrow.parquet as pq
import pytest
import shapely
from pmtiles.reader import MmapSource, Reader
from pmtiles.tile import TileType

from generate_watershed_polygon.build import CREDIT, LICENSE, OUTPUT_FIELDS, SOURCE_URL
from generate_watershed_polygon.distribution import (
    LAYER,
    LEVEL_MINZOOM,
    encode_tile,
    package,
    tile_bounds,
    tiles_covering,
    to_mercator,
    write_geoparquet,
)


def unit(uid, parent, level, box, name="相模川", kind="basin", area=100.0):
    props = {
        "watershed_id": uid,
        "parent_id": parent,
        "level": level,
        "name": name,
        "kind": kind,
        "area_km2": area,
        "outlet_lon": box[2],
        "outlet_lat": box[1],
        "source_version": "J-FlwDir v1.4",
        "generated_at": "2026-12-01",
        "id_status": "provisional",
    }
    geom = json.loads(shapely.to_geojson(shapely.box(*box)))
    return {"type": "Feature", "geometry": geom, "properties": props}


#: Tile key → [issued code, area_km2, river_system_code, pfafstetter, level-1 name], as merge.py
#: writes it to id_map.json.
CODES = {
    "n35e139-001": ["830307", "1600.0", "830307", "", "相模川"],
    "n35e139-001-1": ["830307-1", "800.0", "830307", "1", None],
    "n35e139-001-2": ["830307-2", "800.0", "830307", "2", None],
    "n34e139-001": ["1470001", "100.0", "", "", None],
    "x-001": ["1470002", "100.0", "", "", None],
}


def write_tile(path, features):
    path.write_text(json.dumps({"type": "FeatureCollection", "metadata": {}, "features": features}))


@pytest.fixture
def local(tmp_path):
    """Two tiles: a basin split in two at level 2, and an island without a name."""
    d = tmp_path / "japan"
    d.mkdir()
    write_tile(
        d / "n35e139.geojson",
        [
            unit("n35e139-001", None, 1, (139.0, 35.0, 139.4, 35.4), area=1600.0),
            unit("n35e139-001-1", "n35e139-001", 2, (139.0, 35.0, 139.2, 35.4), area=800.0),
            unit("n35e139-001-2", "n35e139-001", 2, (139.2, 35.0, 139.4, 35.4), area=800.0),
        ],
    )
    write_tile(
        d / "n34e139.geojson",
        [unit("n34e139-001", None, 1, (139.5, 34.5, 139.6, 34.6), name="", kind="island")],
    )
    (d / "n35e139.csv").write_text("not read\n")
    (d / "id_map.json").write_text(json.dumps(CODES))
    return d


def test_geoparquet_has_every_unit_and_attribute(local, tmp_path):
    out = tmp_path / "dist/watersheds.parquet"
    stats = write_geoparquet(sorted(local.glob("*.geojson")), out, CODES)
    assert stats["units"] == 4
    assert stats["levels"] == {1: 2, 2: 2}
    assert stats["level1_area_km2"] == 1700.0

    table = pq.read_table(out)
    assert table.column_names == [*OUTPUT_FIELDS, "geometry", "bbox"]
    rows = {r["watershed_id"]: r for r in table.select(OUTPUT_FIELDS).to_pylist()}
    assert rows["830307-2"]["river_system_code"] == "830307"
    assert rows["830307-2"]["pfafstetter"] == "2"
    assert rows["1470001"]["river_system_code"] == "" and rows["1470001"]["pfafstetter"] == ""
    assert table.num_rows == 4
    meta = pq.read_metadata(out).metadata
    assert meta[b"credit"].decode() == CREDIT
    assert meta[b"license"].decode() == LICENSE
    assert meta[b"source_url"].decode() == SOURCE_URL

    geo = json.loads(meta[b"geo"])
    assert geo["version"] == "1.1.0"
    assert geo["primary_column"] == "geometry"
    col = geo["columns"]["geometry"]
    assert col["encoding"] == "WKB"
    assert "crs" not in col  # default OGC:CRS84 = lon/lat
    assert col["geometry_types"] == ["Polygon"]
    assert col["bbox"] == [139.0, 34.5, 139.6, 35.4]

    rows = {r["watershed_id"]: r for r in table.to_pylist()}
    assert sorted(rows) == ["1470001", "830307", "830307-1", "830307-2"]
    assert rows["830307"]["parent_id"] is None
    assert rows["830307-2"]["level"] == 2
    assert rows["830307-2"]["parent_id"] == "830307"
    geom = shapely.from_wkb(rows["1470001"]["geometry"])
    assert geom.equals(shapely.box(139.5, 34.5, 139.6, 34.6))
    assert rows["1470001"]["bbox"] == {"xmin": 139.5, "ymin": 34.5, "xmax": 139.6, "ymax": 34.6}


def test_geoparquet_refuses_duplicates_and_wrong_fields(local, tmp_path):
    write_tile(
        local / "n36e139.geojson",
        [unit("n35e139-001", None, 1, (139, 36, 139.1, 36.1), area=1600.0)],
    )
    with pytest.raises(ValueError, match="duplicate watershed_id"):
        write_geoparquet(sorted(local.glob("*.geojson")), tmp_path / "a.parquet", CODES)

    bad = unit("x-001", None, 1, (139, 36, 139.1, 36.1))
    del bad["properties"]["id_status"]
    write_tile(local / "n36e139.geojson", [bad])
    with pytest.raises(ValueError, match="attributes"):
        write_geoparquet(sorted(local.glob("*.geojson")), tmp_path / "b.parquet", CODES)

    with pytest.raises(ValueError, match="no tile GeoJSON"):
        write_geoparquet([], tmp_path / "c.parquet", CODES)

    write_tile(local / "n36e139.geojson", [])
    with pytest.raises(ValueError, match="no features"):
        write_geoparquet([local / "n36e139.geojson"], tmp_path / "d.parquet", CODES)

    write_tile(local / "n36e139.geojson", [unit("n36e139-001", None, 1, (139, 36, 139.1, 36.1))])
    with pytest.raises(ValueError, match="no issued code"):
        write_geoparquet([local / "n36e139.geojson"], tmp_path / "e.parquet", CODES)


def test_encode_tile_repairs_invalid_geometry():
    # Overlapping parts (as simplification can leave them) make GEOS set_precision raise.
    minx, miny, maxx, maxy = tile_bounds(12, 3640, 1613)
    w = maxx - minx
    a = shapely.box(minx, miny, minx + w / 2, miny + w / 2)
    b = shapely.box(minx + w / 4, miny + w / 4, minx + 3 * w / 4, miny + 3 * w / 4)
    bad = shapely.MultiPolygon([a, b])
    assert not bad.is_valid
    data = encode_tile(12, 3640, 1613, np.array([bad]), [{"watershed_id": "x", "level": 1}])
    tile = mapbox_vector_tile.decode(gzip.decompress(data), default_options={"y_coord_down": True})
    (feat,) = tile[LAYER]["features"]
    assert shapely.geometry.shape(feat["geometry"]).is_valid
    # Union of the two boxes, in tile units (a quarter tile is 1024).
    assert shapely.geometry.shape(feat["geometry"]).area == pytest.approx(7 / 16 * 4096**2)


def _world_pixel(z, lon, lat):
    """Standard slippy-map formula, independent of distribution.py."""
    n = 2**z * 4096
    px = (lon + 180) / 360 * n
    py = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n
    return px, py


def test_tiles_covering_and_bounds():
    # z1: four tiles; the north-east quarter of the world is (1, 0).
    assert list(tiles_covering(1, (1.0, 1.0, 2.0, 2.0))) == [(1, 0)]
    assert len(list(tiles_covering(1, (-1.0, -1.0, 1.0, 1.0)))) == 4
    minx, miny, maxx, maxy = tile_bounds(1, 1, 0)
    assert minx == 0 and miny == 0 and maxx == pytest.approx(maxy)
    lon_lat = to_mercator(shapely.points([[180.0, 0.0]]))[0]
    assert lon_lat.x == pytest.approx(maxx)


def _decode(reader, z, x, y):
    data = reader.get(z, x, y)
    if data is None:
        return None
    # Raw tile coordinates (y down), where MVT exterior rings have positive area.
    return mapbox_vector_tile.decode(gzip.decompress(data), default_options={"y_coord_down": True})


def _tile_at(z, lon, lat):
    p = to_mercator(shapely.points([[lon, lat]]))[0]
    return next(iter(tiles_covering(z, (p.x, p.y, p.x, p.y))))


def test_pmtiles_levels_by_zoom(local, tmp_path):
    dist = tmp_path / "dist"
    stats = package(local, dist, log=lambda _: None)
    assert (dist / "watersheds.parquet").exists()
    assert stats["tiles"][4] >= 1 and stats["tiles"][12] >= 1

    with open(dist / "watersheds.pmtiles", "rb") as f:
        reader = Reader(MmapSource(f))
        header = reader.header()
        assert (header["min_zoom"], header["max_zoom"]) == (4, 12)
        assert header["tile_type"] == TileType.MVT
        assert header["min_lon_e7"] == 139_0000000 and header["max_lat_e7"] == 35_4000000
        meta = reader.metadata()
        assert CREDIT in meta["attribution"] and LICENSE in meta["attribution"]
        assert [layer["id"] for layer in meta["vector_layers"]] == [LAYER]

        low = _decode(reader, 4, *_tile_at(4, 139.2, 35.2))
        levels = sorted(f["properties"]["level"] for f in low[LAYER]["features"])
        assert levels == [1, 1]  # level 2 starts at LEVEL_MINZOOM[2]

        z = LEVEL_MINZOOM[2]
        mid = _decode(reader, z, *_tile_at(z, 139.1, 35.2))
        props = [f["properties"] for f in mid[LAYER]["features"]]
        assert {p["watershed_id"] for p in props} >= {"830307", "830307-1"}

        # The island has no name: the key is left out (MVT has no null).
        high = _decode(reader, 12, *_tile_at(12, 139.55, 34.55))
        (island,) = high[LAYER]["features"]
        assert island["properties"] == {
            "watershed_id": "1470001",
            "level": 1,
            "kind": "island",
            "area_km2": 100.0,
        }
        assert island["geometry"]["type"] == "Polygon"
        # Positive area (shapely: ccw) in y-down tile space = clockwise on screen (MVT 2.1).
        assert shapely.Polygon(island["geometry"]["coordinates"][0]).exterior.is_ccw

        # The island's north-west corner lands where the standard formula puts it (y down).
        px, py = _world_pixel(12, 139.5, 34.6)
        tx, ty = int(px // 4096), int(py // 4096)
        corner = _decode(reader, 12, tx, ty)[LAYER]["features"][0]["geometry"]["coordinates"][0]
        expected = (px - tx * 4096, py - ty * 4096)
        assert min(math.dist(c, expected) for c in corner) <= 1.5

        # Level 1 seen at z8 covers the basin's tile and is a valid polygon there too.
        z8 = _decode(reader, 8, *_tile_at(8, 139.2, 35.2))
        basin = next(f for f in z8[LAYER]["features"] if f["properties"]["level"] == 1)
        ring = shapely.Polygon(basin["geometry"]["coordinates"][0])
        assert ring.is_valid and ring.exterior.is_ccw
