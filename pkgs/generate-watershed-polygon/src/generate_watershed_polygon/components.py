"""Land components (8-connected non-sea cells) across all tiles, and which contain a system.

A unit of kind ``island`` is a land component without a system, so deciding it needs the
whole country, not one mosaic: Honshu is one component. Each tile is labelled on its own
(``scan_tile``), labels meeting across tile borders are merged (``system_flags``), and every
label gets the flag "its component contains a river mouth of upa >= the system threshold".
Labelling is deterministic, so a worker can relabel a tile later and look the flag up.
"""

from dataclasses import dataclass
from pathlib import Path

import numpy as np
import rasterio
from rasterio.transform import xy
from scipy import ndimage

from .raster import SEA, parse_tile, tile_name

#: 8-connectivity.
EIGHT = np.ones((3, 3), dtype=int)


def label_land(d8: np.ndarray) -> tuple[np.ndarray, int]:
    """8-connected components of the non-sea cells (0 = sea)."""
    return ndimage.label(d8 != SEA, structure=EIGHT)


@dataclass
class TileScan:
    tile: str
    land_cells: int
    n_labels: int
    #: Labels (local to the tile) that hold a river mouth with upa >= the system threshold.
    system: np.ndarray
    #: Labels on the four borders, for merging with the neighbours.
    top: np.ndarray
    bottom: np.ndarray
    left: np.ndarray
    right: np.ndarray
    #: Centres (lon, lat) of depression pits (d8 = 255).
    pits: list[tuple[float, float]]


def scan_tile(raw_dir: Path, tile: str, system_min_km2: float) -> TileScan:
    with rasterio.open(raw_dir / "dir" / f"{tile}_dir.tif") as src:
        d8 = src.read(1)
        transform = src.transform
    with rasterio.open(raw_dir / "upa" / f"{tile}_upa.tif") as src:
        upa = np.nan_to_num(src.read(1), nan=0.0)
    lab, n = label_land(d8)
    system = np.zeros(n + 1, dtype=bool)
    system[lab[(d8 == 0) & (upa >= system_min_km2)]] = True
    pr, pc = np.nonzero(d8 == 255)
    pits = [tuple(map(float, xy(transform, int(r), int(c)))) for r, c in zip(pr, pc, strict=True)]
    return TileScan(
        tile,
        int((d8 != SEA).sum()),
        n,
        system,
        lab[0, :].copy(),
        lab[-1, :].copy(),
        lab[:, 0].copy(),
        lab[:, -1].copy(),
        pits,
    )


class _UnionFind:
    def __init__(self, n: int):
        self.parent = list(range(n))

    def find(self, x: int) -> int:
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]
            x = self.parent[x]
        return x

    def union(self, a: int, b: int) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[max(ra, rb)] = min(ra, rb)


def _touching(a: np.ndarray, b: np.ndarray) -> set[tuple[int, int]]:
    """Label pairs of two border lines whose cells are neighbours (offset -1, 0 or 1)."""
    pairs = set()
    for d in (-1, 0, 1):
        x = a[max(-d, 0) : len(a) - max(d, 0)]
        y = b[max(d, 0) : len(b) - max(-d, 0)]
        both = (x > 0) & (y > 0)
        pairs.update(zip(x[both].tolist(), y[both].tolist(), strict=True))
    return pairs


def system_flags(scans: dict[str, TileScan]) -> dict[str, np.ndarray]:
    """Per tile: bool array over local labels, True where the whole component has a system."""
    offset, total = {}, 0
    for t in sorted(scans):
        offset[t] = total
        total += scans[t].n_labels + 1
    uf = _UnionFind(total)

    for t, s in scans.items():
        lat, lon = parse_tile(t)
        for nb, mine, theirs in (
            (tile_name(lat, lon + 1), s.right, "left"),
            (tile_name(lat + 1, lon), s.top, "bottom"),
            (tile_name(lat + 1, lon + 1), s.top[-1:], "bottom_first"),
            (tile_name(lat + 1, lon - 1), s.top[:1], "bottom_last"),
        ):
            if nb not in scans:
                continue
            other = scans[nb]
            line = {
                "left": other.left,
                "bottom": other.bottom,
                "bottom_first": other.bottom[:1],
                "bottom_last": other.bottom[-1:],
            }[theirs]
            for x, y in _touching(mine, line):
                uf.union(offset[t] + x, offset[nb] + y)

    has = np.zeros(total, dtype=bool)
    for t, s in scans.items():
        for k in np.nonzero(s.system)[0]:
            has[uf.find(offset[t] + int(k))] = True
    flags = {}
    for t, s in scans.items():
        f = np.zeros(s.n_labels + 1, dtype=bool)
        for k in range(1, s.n_labels + 1):
            f[k] = has[uf.find(offset[t] + k)]
        flags[t] = f
    return flags
