import numpy as np

from generate_watershed_polygon.depressions import overflow, spill_point

# Basin labels: 1 and 3 drain to the sea, 2 and 4 are depressions.
LABELS = np.array(
    [
        [1, 1, 1, 3, 3],
        [1, 2, 2, 3, 3],
        [1, 2, 2, 3, 4],
        [1, 1, 3, 3, 4],
    ]
)
ELV = np.array(
    [
        [50, 40, 60, 90, 90],
        [50, 10, 12, 95, 95],
        [50, 11, 13, 99, 30],
        [50, 50, 99, 99, 20],
    ],
    dtype="float32",
)


def test_spill_point_is_the_lowest_rim_crossing():
    s = spill_point(LABELS, ELV, 2)
    # Lowest pair: (1,1)=10 -> (0,1)=40 in basin 1, height max(10, 40) = 40.
    assert (s.target, s.row, s.col, s.height) == (1, 0, 1, 40.0)


def test_joins_only_depressions_that_spill_into_a_sea_basin():
    # 4 spills into basin 3 (sea); make 2 spill into depression 4 instead.
    labels = LABELS.copy()
    elv = ELV.copy()
    labels[1:3, 3] = 4  # depression 4 now touches depression 2 ...
    elv[1:3, 3] = 5  # ... and 2 overflows into it (max(12, 5) = 12 < 40)
    elv[1, 4] = 8  # 4 itself overflows into sea basin 3 (max(5, 8) = 8)
    assert [
        (s.target, closed) for s, closed in (overflow(labels, elv, p, {2, 4}) for p in (2, 4))
    ] == [
        (4, True),
        (3, False),
    ]


def test_depression_spilling_directly_to_sea_basin_is_joined():
    spills = [overflow(LABELS, ELV, p, {2, 4}) for p in (2, 4)]
    assert [(s.pit, s.target, closed) for s, closed in spills] == [(2, 1, False), (4, 3, False)]
