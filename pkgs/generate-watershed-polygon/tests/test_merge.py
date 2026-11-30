"""Consistency checks of the nationwide merge, and of the committed nationwide outputs."""

import json
from pathlib import Path

import pytest

from generate_watershed_polygon.merge import AREA_TOLERANCE, check_consistent

REPO = Path(__file__).resolve().parents[3]
PARAMS = {"depth": 3, "upa_min_km2": 10.0, "system_min_km2": 10.0}


def unit(uid: str, lon: str, level: str = "1", kind: str = "basin") -> dict:
    return {
        "watershed_id": uid,
        "level": level,
        "kind": kind,
        "outlet_lon": lon,
        "outlet_lat": "35",
    }


def test_consistent_tiles_pass():
    rows = [unit("a-001", "139.1"), unit("a-001-1", "139.1", level="2"), unit("b-001", "138.1")]
    check_consistent(rows, [{"params": PARAMS}, {"params": PARAMS}], 0.0001)


@pytest.mark.parametrize(
    ("rows", "params", "area_diff", "message"),
    [
        ([unit("a-001", "139.1")], [PARAMS, {**PARAMS, "depth": 4}], 0.0, "different params"),
        ([unit("a-001", "139.1"), unit("a-001", "138.1")], [PARAMS], 0.0, "duplicate"),
        ([unit("a-001", "139.1"), unit("b-001", "139.1")], [PARAMS], 0.0, "share an outlet"),
        ([unit("a-001", "139.1")], [PARAMS], AREA_TOLERANCE * 2, "land area"),
        ([unit("a-001", "139.1")], [PARAMS], None, "land area"),
    ],
)
def test_inconsistent_tiles_are_refused(rows, params, area_diff, message):
    with pytest.raises(ValueError, match=message):
        check_consistent(rows, [{"params": p} for p in params], area_diff)


def test_committed_japan_outputs_partition_the_land():
    meta = json.loads((REPO / "data/watersheds/japan/metadata.json").read_text())
    assert abs(meta["area"]["diff_ratio"]) <= AREA_TOLERANCE
    assert meta["class_a"]["systems"] == 109 and meta["class_a"]["published_area_credit"]
