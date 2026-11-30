import numpy as np

from generate_watershed_polygon.hierarchy import units

# depth = 2: unit 1 is not subdivided (padded as 11), unit 2 splits into 21 and 22.
PFAF = np.array(
    [
        [0, 11, 11],
        [21, 21, 22],
        [0, 22, 22],
    ]
)


def summary():
    return [(u.watershed_id, u.parent_id, u.level, int(m.sum())) for u, m in units("x", PFAF, 2)]


def test_ids_parents_levels_and_cells():
    assert summary() == [
        ("x", None, 1, 7),
        ("x-1", "x", 2, 2),
        ("x-2", "x", 2, 5),
        ("x-21", "x-2", 3, 2),
        ("x-22", "x-2", 3, 3),
    ]


def test_padded_child_identical_to_parent_is_not_emitted():
    ids = [s[0] for s in summary()]
    assert "x-11" not in ids


def test_children_partition_their_parent():
    found = units("x", PFAF, 2)
    masks = {u.watershed_id: m for u, m in found}
    for u, m in found:
        kids = [masks[k.watershed_id] for k, _ in found if k.parent_id == u.watershed_id]
        if kids:
            assert np.array_equal(np.logical_or.reduce(kids), m)
            assert sum(int(k.sum()) for k in kids) == int(m.sum())
