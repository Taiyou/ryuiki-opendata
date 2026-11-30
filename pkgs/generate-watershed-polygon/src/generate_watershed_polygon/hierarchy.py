"""Nested watershed units from a Pfafstetter code raster.

pyflwdir writes ``depth`` digits per cell and pads basins that cannot be split further with 1
(e.g. 111 = unit 1, not subdivided). Level 1 is the whole system; level k (k ≥ 2) is the
(k-1)-digit prefix. A unit is emitted only when its parent has two or more children, so a
padded child that is identical to its parent never appears.

IDs (provisional until the ID spec is fixed, docs/watershed-map-plan.md milestone 3):
``<slug>`` for level 1, ``<slug>-<prefix>`` below it.
"""

from dataclasses import dataclass

import numpy as np


@dataclass(frozen=True)
class Unit:
    watershed_id: str
    parent_id: str | None
    level: int
    #: Pfafstetter prefix (0 for level 1).
    code: int


def unit_id(slug: str, level: int, code: int) -> str:
    return slug if level == 1 else f"{slug}-{code}"


def units(slug: str, pfaf: np.ndarray, depth: int) -> list[tuple[Unit, np.ndarray]]:
    """Every emitted unit with its cell mask, ordered by level then code."""
    inside = pfaf > 0
    result: list[tuple[Unit, np.ndarray]] = [(Unit(slug, None, 1, 0), inside)]
    parents = {0: slug}  # prefix -> id of the emitted ancestor at the previous level
    for level in range(2, depth + 2):
        prefix = np.where(inside, pfaf // 10 ** (depth - (level - 1)), 0)
        codes = np.unique(prefix[inside])
        children: dict[int, list[int]] = {}
        for code in codes:
            children.setdefault(int(code) // 10, []).append(int(code))
        next_parents: dict[int, str] = {}
        for parent_code, kids in children.items():
            parent_id = parents[parent_code]
            for code in kids:
                if len(kids) < 2:
                    next_parents[code] = parent_id  # identical to parent: skip, inherit its id
                    continue
                uid = unit_id(slug, level, code)
                result.append((Unit(uid, parent_id, level, code), prefix == code))
                next_parents[code] = uid
        parents = next_parents
    return result
