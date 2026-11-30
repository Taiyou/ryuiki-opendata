"""Inland depressions (J-FlwDir d8 = 255) and the basin they overflow into.

Rule: a depression basin joins the neighbouring basin across its lowest rim point (spill
point = min over 8-neighbour pairs (inside, outside) of max(elv_in, elv_out)) **only when that
basin drains to the sea**. A depression that spills into another depression stays a closed
basin. One pass, no chaining.

Example: Lake Kawaguchi (河口湖) has no outlet in the terrain model; it spills into the Sagami
basin, matching its real man-made outlet (嘯新放水路) to the 桂川. Lakes Shoji and Motosu
spill into the Kawaguchi depression, so they stay closed rather than being pulled into Sagami
through it (chaining added 42 km² that officially belong elsewhere).
"""

from dataclasses import dataclass

import numpy as np
from affine import Affine
from rasterio.transform import rowcol

_NEIGHBOURS = [(dr, dc) for dr in (-1, 0, 1) for dc in (-1, 0, 1) if (dr, dc) != (0, 0)]


@dataclass(frozen=True)
class Spill:
    #: Label of the depression basin.
    pit: int
    #: Label of the basin it overflows into.
    target: int
    #: Cell just outside the depression, inside the target basin.
    row: int
    col: int
    #: Overflow height (m).
    height: float
    #: Cell inside the depression at the rim crossing (-1: unknown).
    in_row: int = -1
    in_col: int = -1


def spill_point(labels: np.ndarray, elv: np.ndarray, label: int) -> Spill:
    """Lowest rim crossing of basin ``label`` into a neighbouring basin."""
    rows, cols = np.nonzero(labels == label)
    r0, r1 = max(rows.min() - 1, 0), min(rows.max() + 2, labels.shape[0])
    c0, c1 = max(cols.min() - 1, 0), min(cols.max() + 2, labels.shape[1])
    lab = labels[r0:r1, c0:c1]
    e = elv[r0:r1, c0:c1].astype("float64")
    inside = lab == label
    h, w = lab.shape
    best: Spill | None = None
    for dr, dc in _NEIGHBOURS:
        # lab[dst][y, x] is the (dr, dc) neighbour of lab[src][y, x]
        src = (slice(max(-dr, 0), h - max(dr, 0)), slice(max(-dc, 0), w - max(dc, 0)))
        dst = (slice(max(dr, 0), h - max(-dr, 0)), slice(max(dc, 0), w - max(-dc, 0)))
        pair = inside[src] & (lab[dst] != label) & (lab[dst] > 0)
        if not pair.any():
            continue
        height = np.where(pair, np.maximum(e[src], e[dst]), np.inf)
        k = np.unravel_index(np.argmin(height), height.shape)
        if best is None or height[k] < best.height:
            rr, cc = int(k[0] + dst[0].start), int(k[1] + dst[1].start)
            best = Spill(
                label,
                int(lab[rr, cc]),
                rr + r0,
                cc + c0,
                float(height[k]),
                int(k[0] + src[0].start) + r0,
                int(k[1] + src[1].start) + c0,
            )
    if best is None:
        raise ValueError(f"basin {label} has no neighbouring basin")
    return best


def joined_depressions(labels: np.ndarray, elv: np.ndarray, pit_labels: set[int]) -> list[Spill]:
    """Spills of the depressions that overflow directly into a sea-draining basin."""
    spills = [spill_point(labels, elv, p) for p in sorted(pit_labels)]
    return [s for s in spills if s.target not in pit_labels]


@dataclass(frozen=True)
class DepressionInfo:
    """A depression resolved on a mosaic big enough to hold all of it (japan.py).

    Cells are given by their centre (lon, lat), so any mosaic can find them again.
    """

    #: Pit cell (d8 = 255).
    pit_lon: float
    pit_lat: float
    #: Cell inside the depression and its neighbour in the target basin at the lowest rim.
    in_lon: float
    in_lat: float
    spill_lon: float
    spill_lat: float
    height: float
    #: True when it spills into another depression (stays a unit of its own).
    closed: bool
    area_km2: float
    #: Centroid of the depression's cells.
    centroid_lon: float = 0.0
    centroid_lat: float = 0.0


def pit_key(lon: float, lat: float) -> tuple[float, float]:
    """Hashable identity of a pit cell by its centre."""
    return round(lon, 6), round(lat, 6)


def dep_links(
    deps: list[DepressionInfo], labels: np.ndarray, transform: Affine
) -> tuple[list[Spill], list[DepressionInfo]]:
    """Depressions of the table on this mosaic: (joined spills, closed ones).

    A joined depression is the label at its inner rim cell, spilling into the label at its
    outer rim cell; both cells must lie on the mosaic.
    """
    rows, cols = labels.shape
    joined, closed = [], []
    for d in deps:
        if d.closed:
            closed.append(d)
            continue
        (ir, sr), (ic, sc) = rowcol(transform, [d.in_lon, d.spill_lon], [d.in_lat, d.spill_lat])
        if min(ir, sr, ic, sc) < 0 or max(ir, sr) >= rows or max(ic, sc) >= cols:
            continue
        pit, target = int(labels[ir, ic]), int(labels[sr, sc])
        if pit > 0 and target > 0 and pit != target:
            joined.append(Spill(pit, target, int(sr), int(sc), d.height))
    return joined, closed


def joined_from_table(
    deps: list[DepressionInfo], labels: np.ndarray, transform: Affine, main_label: int
) -> list[Spill]:
    """Depressions of the table that overflow into basin ``main_label``."""
    return [s for s in dep_links(deps, labels, transform)[0] if s.target == main_label]
