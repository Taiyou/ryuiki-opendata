"""River names for watershed units.

A unit's name is the name of its main stem: trace upstream from the unit's outlet along the
largest upstream area, then take the river name lying on the most of those cells (exact
overlap; ties and no overlap give no name).

Names come from 国土数値情報 河川 (W05), read locally from data/raw/ksj/. River names are
common facts, so only the name is kept in our output; W05 itself (non-commercial) is never
committed or published, and never used for boundaries.
"""

from collections import Counter
from pathlib import Path

import fiona
import numpy as np
from affine import Affine
from rasterio.features import rasterize

#: Placeholder W05 uses for unnamed streams.
UNNAMED = "名称不明"


def w05_paths(raw_dir: Path, prefectures: tuple[str, ...]) -> list[Path]:
    paths = [raw_dir / p / f"W05-08_{p}-g_Stream.shp" for p in prefectures]
    missing = [str(p) for p in paths if not p.exists()]
    if missing:
        raise FileNotFoundError(
            "国土数値情報 河川 (W05) not found (see pkgs/generate-watershed-polygon/AGENTS.md): "
            + ", ".join(missing)
        )
    return paths


def load_streams(paths: list[Path]) -> list[tuple[dict, str]]:
    """Named stream lines as (GeoJSON geometry, name)."""
    streams = []
    for path in paths:
        with fiona.open(path, encoding="cp932") as src:
            for f in src:
                name = (f["properties"].get("W05_004") or "").strip()
                if name and name != UNNAMED:
                    streams.append((f["geometry"].__geo_interface__, name))
    return streams


def burn_streams(
    streams: list[tuple[dict, str]], shape: tuple[int, int], transform: Affine
) -> tuple[np.ndarray, list[str]]:
    """Raster of stream indices (0 = none) and the name of each index (1-based)."""
    names = [name for _, name in streams]
    shapes_ = ((geom, i + 1) for i, (geom, _) in enumerate(streams))
    raster = rasterize(shapes_, out_shape=shape, transform=transform, fill=0, all_touched=True)
    return raster.astype("int32"), names


def main_stem(
    outlet: tuple[int, int], unit: np.ndarray, upstream: np.ndarray
) -> list[tuple[int, int]]:
    """Cells from the outlet upstream along the main upstream node, staying inside the unit.

    ``upstream`` is pyflwdir's ``main_upstream`` reshaped to the grid (linear index or -1).
    """
    cols = unit.shape[1]
    cells = [outlet]
    r, c = outlet
    while True:
        nxt = int(upstream[r, c])
        if nxt < 0:
            break
        r, c = divmod(nxt, cols)
        if not unit[r, c]:
            break
        cells.append((r, c))
    return cells


def pick_name(cells: list[tuple[int, int]], streams: np.ndarray, names: list[str]) -> str | None:
    """Stream name lying on the most stem cells; None when nothing overlaps or on a tie.

    Only exact overlap counts (lines are burned with ``all_touched``). A neighbourhood window
    would let the downstream river's name, which runs past a tributary's outlet cell, decide
    the tributary's name.
    """
    votes = Counter(names[i - 1] for r, c in cells if (i := int(streams[r, c])) > 0)
    top = votes.most_common(2)
    if not top or (len(top) == 2 and top[0][1] == top[1][1]):
        return None
    return top[0][0]
