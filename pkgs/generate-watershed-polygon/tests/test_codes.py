"""Permanent watershed codes: numbering, branches, sub-units, and inheritance across versions."""

import csv

import pytest

from generate_watershed_polygon.codes import (
    AREA_TOLERANCE,
    MATCH_KM,
    Item,
    apply_codes,
    issue_ids,
    pick_system,
    read_ledger,
    write_retired,
)
from generate_watershed_polygon.merge import items_of, pfaf_of


def top(key, area, lon=139.3, lat=35.3, kind="basin", system=None, pref="14"):
    return Item(key, None, 1, kind, area, lon, lat, system=system, pref=pref)


def sub(key, parent, area, lon=139.3, lat=35.3):
    pfaf = pfaf_of(key)
    return Item(key, parent, len(pfaf) + 1, "basin", area, lon, lat, pfaf=pfaf)


def ledger_rows(codes, items):
    """The ledger a release of ``items`` with ``codes`` leaves (watershed_ids.csv rows)."""
    return [
        {
            "watershed_id": codes[i.key],
            "parent_id": codes[i.parent_key] if i.parent_key else "",
            "level": str(i.level),
            "kind": i.kind,
            "area_km2": str(i.area_km2),
            "outlet_lon": str(i.lon),
            "outlet_lat": str(i.lat),
        }
        for i in items
    ]


SAGAMI = [
    top("t-001", 1700.0, system="830307"),
    sub("t-001-2", "t-001", 400.0, lon=139.2),
    sub("t-001-25", "t-001-2", 100.0, lon=139.1),
    sub("t-001-3", "t-001", 300.0, lon=139.25),
]


def test_system_number_and_sub_units():
    codes, gone = issue_ids(SAGAMI)
    assert codes == {
        "t-001": "830307",
        "t-001-2": "830307-2",
        "t-001-25": "830307-25",
        "t-001-3": "830307-3",
    }
    assert gone == []


def test_split_system_gets_branches_by_area():
    items = [
        top("a-001", 150.0, lon=139.9, system="830303"),  # 江戸川 mouth
        top("b-001", 15000.0, lon=140.8, system="830303"),  # 利根川 mouth
        top("c-001", 70.0, lon=140.0, system="830303"),
        sub("a-001-1", "a-001", 50.0, lon=139.91),
    ]
    codes, _ = issue_ids(items)
    assert codes["b-001"] == "830303"
    assert codes["a-001"] == "830303.1"
    assert codes["c-001"] == "830303.2"
    assert codes["a-001-1"] == "830303.1-1"


def test_units_without_number_get_prefecture_kind_and_sequence():
    items = [
        top("a-001", 20.0, lat=35.1),
        top("a-002", 30.0, lat=35.5),
        top("a-003", 5.0, kind="coast_group"),
        top("a-004", 1.0, kind="island", pref="13", lat=34.0),
        top("a-005", 2.0, kind="island", pref="13", lat=34.7),
    ]
    codes, _ = issue_ids(items)
    # Largest first within a kind (then north to south): like the order of the tile IDs.
    assert codes == {
        "a-002": "1450001",
        "a-001": "1450002",
        "a-003": "1460001",
        "a-005": "1370001",
        "a-004": "1370002",
    }


def test_new_code_needs_a_prefecture():
    with pytest.raises(ValueError, match="prefecture"):
        issue_ids([top("a-001", 20.0, pref=None)])


def test_next_version_inherits_matching_units():
    codes, _ = issue_ids(SAGAMI)
    ledger = ledger_rows(codes, SAGAMI)
    # New version: outlets moved ~100 m, areas within tolerance, Pfafstetter digits renumbered,
    # and keys changed (keys are run-local).
    new = [
        top("n-009", 1750.0, lon=139.301, system="830307"),
        sub("n-009-4", "n-009", 410.0, lon=139.201),  # was -2
        sub("n-009-45", "n-009-4", 104.0, lon=139.101),  # was -25
        sub("n-009-5", "n-009", 300.0, lon=139.251),  # was -3
    ]
    codes2, gone = issue_ids(new, ledger)
    assert codes2 == {
        "n-009": "830307",
        "n-009-4": "830307-2",
        "n-009-45": "830307-25",
        "n-009-5": "830307-3",
    }
    assert gone == []


def test_changed_units_are_retired_and_never_reused():
    codes, _ = issue_ids(SAGAMI)
    ledger = ledger_rows(codes, SAGAMI)
    new = [
        top("n-001", 1700.0, system="830307"),
        # Area off by more than the tolerance: a different unit, so a new code. Its computed
        # code 830307-2 was issued before, so it takes the next free branch.
        sub("n-001-2", "n-001", 400.0 * (1 + AREA_TOLERANCE * 2), lon=139.2),
        sub("n-001-3", "n-001", 300.0, lon=139.25),
        sub("n-001-4", "n-001", 50.0, lon=139.28),  # new
    ]
    codes2, gone = issue_ids(new, ledger)
    assert codes2["n-001"] == "830307"
    assert codes2["n-001-2"] == "830307-2.1"
    assert codes2["n-001-3"] == "830307-3"
    assert codes2["n-001-4"] == "830307-4"
    # 830307-2 and its child are retired (the child's parent no longer exists).
    assert sorted(r["watershed_id"] for r in gone) == ["830307-2", "830307-25"]

    # A third version: retired codes stay taken even though they are not in the ledger.
    ledger2 = ledger_rows(codes2, new)
    third = [top("m-001", 1700.0, system="830307"), sub("m-001-2", "m-001", 900.0, lon=139.0)]
    codes3, _ = issue_ids(third, ledger2, retired=gone)
    assert codes3["m-001-2"] == "830307-2.2"


def test_inheritance_needs_close_outlets_and_same_kind():
    first = [top("a-001", 10.0), top("a-002", 10.0, kind="island", lat=34.0)]
    codes, _ = issue_ids(first)
    ledger = ledger_rows(codes, first)
    lat_far = 35.3 + (MATCH_KM * 2) / 111.0
    new = [top("b-001", 10.0, lat=lat_far), top("b-002", 10.0, kind="coast_group", lat=34.0)]
    codes2, gone = issue_ids(new, ledger)
    assert codes2 == {"b-001": "1450002", "b-002": "1460001"}
    assert {r["watershed_id"] for r in gone} == {"1450001", "1470001"}


def test_inheritance_across_grid_cells():
    # Outlets ~0.3 km apart on either side of a 0.01° grid line (lookup checks the neighbours).
    first = [top("a-001", 10.0, lon=139.2999, lat=35.2999)]
    codes, _ = issue_ids(first)
    codes2, gone = issue_ids(
        [top("b-001", 10.0, lon=139.3020, lat=35.3010)], ledger_rows(codes, first)
    )
    assert codes2 == {"b-001": "1450001"} and gone == []


def test_ledger_with_a_code_twice_is_refused():
    codes, _ = issue_ids(SAGAMI)
    ledger = ledger_rows(codes, SAGAMI)
    with pytest.raises(ValueError, match="twice"):
        issue_ids(SAGAMI, ledger, retired=ledger[:1])


def test_pfaf_of_refuses_other_key_formats():
    assert pfaf_of("n35e139-002-25") == "25"
    for key in ["n35e139-002", "n35e139-002-2-5", "n35e139-002-x"]:
        with pytest.raises(ValueError, match="tile key"):
            pfaf_of(key)


def test_apply_codes():
    id_map = {"t-001": ["830307", "1700.0"], "t-001-2": ["830307-2", 400.0]}
    row = {"watershed_id": "t-001-2", "parent_id": "t-001", "area_km2": "400.0"}
    row["id_status"] = "x"
    assert apply_codes(row, id_map) == {
        "watershed_id": "830307-2",
        "parent_id": "830307",
        "area_km2": "400.0",
        "id_status": "provisional",
    }
    top_row = {"watershed_id": "t-001", "parent_id": None, "area_km2": 1700.0, "id_status": ""}
    assert apply_codes(top_row, id_map)["parent_id"] is None
    with pytest.raises(ValueError, match="no issued code"):
        apply_codes({**row, "watershed_id": "t-002"}, id_map)
    # A map from other tile results: the same key names a unit of another area.
    with pytest.raises(ValueError, match="differs"):
        apply_codes({**row, "area_km2": "401.0"}, id_map)


@pytest.mark.parametrize(
    ("systems", "lengths", "expected"),
    [
        (["830307", "830307", "830306"], [3.0, 2.0, 1.0], "830307"),
        # PP0000 (no 水系) counts in the total but is never picked.
        (["140000", "140000", "140013"], [3.0, 3.0, 1.0], None),
        (["140000", "140013"], [1.0, 1.0], "140013"),
        # A sliver of a neighbour's 水系 does not win.
        (["830307", "830306", "830305"], [4.0, 3.0, 3.0], None),
        ([], [], None),
    ],
)
def test_pick_system(systems, lengths, expected):
    assert pick_system(systems, lengths) == expected


def test_provisional_table_is_no_ledger(tmp_path):
    fields = ["watershed_id", "parent_id", "level", "kind", "area_km2"]
    fields += ["outlet_lon", "outlet_lat", "id_status"]
    row = dict(zip(fields, ["830307", "", "1", "basin", "1", "139", "35", ""], strict=True))
    for status, expected in [("provisional", 0), ("issued", 1)]:
        with (tmp_path / "watershed_ids.csv").open("w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=fields)
            w.writeheader()
            w.writerow({**row, "id_status": status})
        ledger, retired = read_ledger(tmp_path)
        assert len(ledger) == expected and retired == []


def test_retired_file_keeps_earlier_rows(tmp_path):
    path = tmp_path / "retired_ids.csv"
    old = {"watershed_id": "1450001", "parent_id": "", "level": "1", "kind": "basin"}
    old |= {"area_km2": "1", "outlet_lon": "139", "outlet_lat": "35", "retired_at": "2027-01-01"}
    gone = {**old, "watershed_id": "1450002", "id_status": "issued"}
    del gone["retired_at"]
    write_retired(path, [old], [gone], "2028-01-01")
    with path.open(newline="") as f:
        rows = list(csv.DictReader(f))
    assert [(r["watershed_id"], r["retired_at"]) for r in rows] == [
        ("1450001", "2027-01-01"),
        ("1450002", "2028-01-01"),
    ]


class FakeLookup:
    def prefecture_of(self, lon, lat):
        return "14"


def test_items_of_tile_rows():
    rows = [
        {"watershed_id": "n35e139-002", "parent_id": "", "level": "1", "kind": "basin"},
        {"watershed_id": "n35e139-002-25", "parent_id": "n35e139-002-2", "level": "3"},
    ]
    for r in rows:
        r |= {"kind": "basin", "area_km2": "1", "outlet_lon": "139.1", "outlet_lat": "35.1"}
    top_item, sub_item = items_of(rows, {"n35e139-002": "830307"}, FakeLookup())
    assert (top_item.system, top_item.pref, top_item.parent_key) == ("830307", "14", None)
    assert (sub_item.pfaf, sub_item.parent_key, sub_item.pref) == ("25", "n35e139-002-2", None)
