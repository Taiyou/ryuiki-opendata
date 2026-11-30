import numpy as np
from rasterio.transform import from_origin

from generate_watershed_polygon.names import burn_streams, main_stem, pick_name

#   col: 0 1 2 3
# upstream[r, c] = linear index of the main upstream cell (-1 = none).
# Stem: (2,3) <- (2,2) <- (2,1) <- (1,1) <- (0,1)
UPSTREAM = np.full((3, 4), -1)
UPSTREAM[2, 3] = 2 * 4 + 2
UPSTREAM[2, 2] = 2 * 4 + 1
UPSTREAM[2, 1] = 1 * 4 + 1
UPSTREAM[1, 1] = 0 * 4 + 1


def test_main_stem_follows_main_upstream_and_stops_at_unit_edge():
    unit = np.ones((3, 4), dtype=bool)
    assert main_stem((2, 3), unit, UPSTREAM) == [(2, 3), (2, 2), (2, 1), (1, 1), (0, 1)]
    unit[1, 1] = False
    assert main_stem((2, 3), unit, UPSTREAM) == [(2, 3), (2, 2), (2, 1)]


def test_pick_name_takes_the_stream_on_most_stem_cells():
    streams = np.zeros((5, 8), dtype="int32")
    streams[4, :] = 1  # main river along the bottom row
    streams[0:4, 2] = 2  # tributary joining it at (4, 2)
    stem = [(4, c) for c in range(8)]
    assert pick_name(stem, streams, ["本川", "支川"]) == "本川"


def test_tributary_does_not_take_the_name_of_the_river_at_its_outlet():
    # The tributary's own stem (column 5, rows 0-3) lies on no named line; the main river
    # runs right next to its outlet cell (3, 5). A neighbourhood vote would say "本川".
    streams = np.zeros((5, 8), dtype="int32")
    streams[4, :] = 1
    stem = [(r, 5) for r in (3, 2, 1, 0)]
    assert pick_name(stem, streams, ["本川"]) is None


def test_pick_name_returns_none_on_tie_or_no_overlap():
    streams = np.array([[1, 2]], dtype="int32")
    assert pick_name([(0, 0), (0, 1)], streams, ["甲川", "乙川"]) is None
    assert pick_name([(0, 0)], np.zeros((2, 2), dtype="int32"), []) is None


def test_burn_streams_indexes_lines_from_one():
    tr = from_origin(0, 4, 1, 1)
    line = {"type": "LineString", "coordinates": [(0.5, 0.5), (3.5, 0.5)]}
    raster, names = burn_streams([(line, "川")], (4, 4), tr)
    assert names == ["川"]
    assert raster[3].tolist() == [1, 1, 1, 1]
    assert raster[:3].sum() == 0
