"""Permanent watershed codes (docs/watershed-map-plan.md「流域コード」).

Like the 全国地方公共団体コード, a code names its parent in its prefix and, once issued, is never
changed or reused:

- level 1 with a 水系 number: that 6-digit number (一級 ``8R0Rnn``, 二級 ``PPnnnn``). The number
  follows the national 河川コード, looked up in 国土数値情報 河川 (W05); only the number is
  kept, never W05's values themselves (user decision, 2026-12-01). Several units with the same
  number (a 水系 that D8 splits over several mouths): the largest takes the number, the others
  ``<number>.1``, ``.2``... by area.
- level 1 without one: 7 digits ``<prefecture><kind digit><seq:04>`` (kind digit 5 = basin,
  6 = coast_group, 7 = island), numbered north to south, then west to east.
- level k > 1: ``<level-1 code>-<Pfafstetter code>``.

A code already issued (in the ledger, i.e. the previous ``watershed_ids.csv``, or retired) is
never handed out again: the next free ``<code>.<n>`` is used instead. A unit of a new version
inherits the code of the previous unit it matches (same parent and kind, outlet within
``MATCH_KM``, area within ``AREA_TOLERANCE``); previous units left unmatched are retired.
"""

import csv
import math
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path

import fiona
import numpy as np
import shapely
from shapely.geometry import shape

from .build import ID_STATUS, OUTPUT_FIELDS
from .class_a import haversine_km, read_rows
from .names import ENCODING, NAME_FIELD, UNNAMED, w05_all_paths

#: Middle digit of a 7-digit code, by kind (自治体コードの 100・200・300 番台にあたる).
KIND_DIGIT = {"basin": "5", "coast_group": "6", "island": "7"}
KIND_ORDER = {"basin": 0, "coast_group": 1, "island": 2}
#: W05 attributes holding the 6-digit 水系コード and the 10-digit 河川コード.
SYSTEM_FIELD = "W05_001"
RIVER_FIELD = "W05_002"
#: 河川番号 of a 水系's main river (its name is the 水系's name; 河川コード仕様書).
MAIN_RIVER_SUFFIX = "0001"
#: W05's ``PP0000``: streams that belong to no 水系.
NO_SYSTEM_SUFFIX = "0000"
#: A 水系 number is used only when its streams make up at least this share of the W05 stream
#: length inside the unit (so a unit holding a sliver of a neighbour's river keeps its own).
MIN_SHARE = 0.5
#: A unit inherits a previous unit's code when their outlets are this close and their areas
#: differ by at most AREA_TOLERANCE (ratio).
MATCH_KM = 0.5
AREA_TOLERANCE = 0.2
#: Grid (degrees) for finding previous outlets near a new one; a cell is wider than MATCH_KM
#: up to 46°N (0.01° of longitude ≈ 0.69 km there), so the 3×3 neighbourhood is enough.
GRID_DEG = 0.01
#: ``id_status`` of a table whose IDs are not yet issued: such a table is not a ledger.
PROVISIONAL = "provisional"
LEDGER_FIELDS = [
    "watershed_id",
    "parent_id",
    "level",
    "kind",
    "area_km2",
    "outlet_lon",
    "outlet_lat",
]
RETIRED_FIELDS = [*LEDGER_FIELDS, "retired_at"]
#: Run-local tile key → [issued code, area_km2, river_system_code, pfafstetter, level-1 name or
#: None (keep the tile's)], written by the merge next to the tiles and read by distribution.py
#: (the area catches a map left over from other tile results).
ID_MAP = "id_map.json"
ID_MAP_ENTRY = 5


@dataclass(frozen=True)
class Item:
    """One unit to be coded. ``key`` is any unique run-local ID (the tile ID)."""

    key: str
    parent_key: str | None
    level: int
    kind: str
    area_km2: float
    lon: float
    lat: float
    #: Level > 1: the Pfafstetter code (all digits from level 2 down).
    pfaf: str = ""
    #: Level 1: the W05 水系 number, or None.
    system: str | None = None
    #: Level 1: 2-digit prefecture of the outlet.
    pref: str | None = None


def unit_order(kind: str, area_km2: float, lat: float, lon: float):
    """Sort key of units: basins, coast groups, islands; largest first; north→south, west→east.
    Shared by the tile keys (japan.assign_ids) and the 7-digit sequence numbers."""
    return KIND_ORDER[kind], -area_km2, -lat, lon


def _cell(lon: float, lat: float) -> tuple[int, int]:
    return math.floor(lon / GRID_DEG), math.floor(lat / GRID_DEG)


class _Previous:
    """Ledger rows of one level, indexed by (parent, kind, grid cell) of their outlet."""

    def __init__(self, rows: Iterable[dict]):
        self.index: dict[tuple, list[dict]] = {}
        for r in rows:
            lon, lat = float(r["outlet_lon"]), float(r["outlet_lat"])
            key = (r["parent_id"] or None, r["kind"], *_cell(lon, lat))
            self.index.setdefault(key, []).append({**r, "_lon": lon, "_lat": lat})

    def pop_match(self, item: Item, parent: str | None) -> str | None:
        """Code of the nearest unmatched row matching ``item``, removed from the index."""
        best, best_d, best_list = None, MATCH_KM, None
        cx, cy = _cell(item.lon, item.lat)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                rows = self.index.get((parent, item.kind, cx + dx, cy + dy), [])
                for r in rows:
                    old_area = float(r["area_km2"])
                    if old_area <= 0 or abs(item.area_km2 / old_area - 1) > AREA_TOLERANCE:
                        continue
                    d = haversine_km(item.lon, item.lat, r["_lon"], r["_lat"])
                    if d <= best_d:
                        best, best_d, best_list = r, d, rows
        if best is None:
            return None
        best_list.remove(best)
        return best["watershed_id"]


def issue_ids(
    items: Iterable[Item], ledger: Sequence[dict] = (), retired: Sequence[dict] = ()
) -> tuple[dict[str, str], list[dict]]:
    """(key → code, rows of the ledger left unmatched, to retire).

    ``ledger``/``retired`` are rows with at least LEDGER_FIELDS (strings, as read from CSV).
    """
    items = list(items)
    taken = {r["watershed_id"] for r in ledger} | {r["watershed_id"] for r in retired}
    if len(taken) != len(ledger) + len(retired):
        raise ValueError("the ledger lists a code twice")
    codes: dict[str, str] = {}
    matched: set[str] = set()
    seq: dict[str, int] = {}  # 7-digit prefix → last sequence number used

    def free(base: str) -> str:
        code, n = base, 0
        while code in taken:
            n += 1
            code = f"{base}.{n}"
        return code

    def next_seq(prefix: str) -> str:
        if prefix not in seq:
            used = (int(t[3:]) for t in taken if len(t) == 7 and t.isdigit() and t[:3] == prefix)
            seq[prefix] = max(used, default=0)
        seq[prefix] += 1
        if seq[prefix] > 9999:
            raise ValueError(f"no 4-digit sequence left for {prefix}")
        return f"{prefix}{seq[prefix]:04d}"

    for level in sorted({i.level for i in items}):
        previous = _Previous(r for r in ledger if int(r["level"]) == level)
        level_items = (i for i in items if i.level == level)
        for item in sorted(level_items, key=lambda i: unit_order(i.kind, i.area_km2, i.lat, i.lon)):
            parent = codes[item.parent_key] if item.parent_key is not None else None
            code = previous.pop_match(item, parent)
            if code is not None:
                matched.add(code)
            elif level == 1 and item.system:
                code = free(item.system)
            elif level == 1:
                if not item.pref:
                    raise ValueError(f"{item.key}: no prefecture for a new code")
                code = next_seq(item.pref + KIND_DIGIT[item.kind])
            else:
                # Level-1 codes contain no "-": the root is the part before the first one.
                code = free(f"{parent.split('-', 1)[0]}-{item.pfaf}")
            taken.add(code)
            codes[item.key] = code
    gone = [r for r in ledger if r["watershed_id"] not in matched]
    return codes, gone


def apply_codes(props: dict, codes: dict[str, list], where: object = "") -> dict:
    """``props`` (a tile row or feature properties, FIELDS) as OUTPUT_FIELDS: the issued codes,
    the CODE_FIELDS, the level-1 name of the map if any, and ``ID_STATUS``.

    ``codes`` is the ID_MAP content; a key missing from it, or mapped from a unit of another
    area, means the map does not belong to these tile results.
    """
    out = dict(props)
    for k in ("watershed_id", "parent_id"):
        if not props[k]:
            continue
        if props[k] not in codes:
            raise ValueError(f"{where}: {props[k]} has no issued code (run the merge first)")
        out[k] = codes[props[k]][0]
    entry = codes[props["watershed_id"]]
    if len(entry) != ID_MAP_ENTRY:
        raise ValueError(f"{where}: {ID_MAP} is from an older merge (run the merge again)")
    if float(props["area_km2"]) != float(entry[1]):
        raise ValueError(f"{where}: {props['watershed_id']} differs from the merged unit")
    out["river_system_code"], out["pfafstetter"] = entry[2], entry[3]
    if entry[4] is not None:
        out["name"] = entry[4]
    out["id_status"] = ID_STATUS
    return {k: out[k] for k in OUTPUT_FIELDS}


# -- ledger files ------------------------------------------------------------------------------


def read_ledger(out_dir: Path) -> tuple[list[dict], list[dict]]:
    """(previous issued rows, retired rows) of ``out_dir``. A provisional table is no ledger."""
    ids, retired = out_dir / "watershed_ids.csv", out_dir / "retired_ids.csv"
    ledger = read_rows(ids) if ids.exists() else []
    if not ledger or ledger[0].get("id_status") == PROVISIONAL:
        return [], []
    return ledger, read_rows(retired) if retired.exists() else []


def write_retired(path: Path, retired: list[dict], gone: list[dict], generated_at: str) -> None:
    rows = list(retired) + [
        {**{k: r[k] for k in LEDGER_FIELDS}, "retired_at": generated_at} for r in gone
    ]
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=RETIRED_FIELDS, extrasaction="ignore")
        w.writeheader()
        w.writerows(rows)


# -- W05 lookups ----------------------------------------------------------------------------------


class SystemLookup:
    """水系 numbers and prefectures from the W05 streams under ``ksj_dir`` (data/raw/ksj).

    Only the numbers leave this class; W05's shapes and attributes are never written out.
    """

    def __init__(self, ksj_dir: Path):
        paths = w05_all_paths(ksj_dir)
        if not paths:
            raise FileNotFoundError(f"no W05 stream shapefiles under {ksj_dir}")
        geoms, systems, prefs = [], [], []
        main: dict[str, dict[str, float]] = {}  # 水系 number → main-river name → length
        for path in paths:
            pref = path.parent.name
            with fiona.open(path, encoding=ENCODING) as src:
                for f in src:
                    # A few W05 lines have a single vertex: no length, no direction.
                    if f.geometry is None or len(f.geometry["coordinates"]) < 2:
                        continue
                    geom = shape(f.geometry)
                    system = str(f["properties"][SYSTEM_FIELD] or "")
                    geoms.append(geom)
                    systems.append(system)
                    prefs.append(pref)
                    river = str(f["properties"][RIVER_FIELD] or "")
                    name = str(f["properties"][NAME_FIELD] or "").strip()
                    if river == system + MAIN_RIVER_SUFFIX and name and name != UNNAMED:
                        by = main.setdefault(system, {})
                        by[name] = by.get(name, 0.0) + geom.length
        self.names = {s: longest_name(by) for s, by in main.items()}
        lines = np.array(geoms, dtype=object)
        self.mid = shapely.line_interpolate_point(lines, 0.5, normalized=True)
        self.length = shapely.length(lines)
        self.system = np.array(systems)
        self.pref = np.array(prefs)
        self.tree = shapely.STRtree(self.mid)

    def system_of(self, polygon) -> str | None:
        """The 水系 number of most of the stream length inside ``polygon`` (by midpoint)."""
        idx = self.tree.query(polygon, predicate="contains")
        return pick_system(self.system[idx], self.length[idx])

    def system_name(self, system: str) -> str | None:
        """The 水系's name: the name of its main river (河川番号 0001), if W05 has one."""
        return self.names.get(system)

    def prefecture_of(self, lon: float, lat: float) -> str:
        """Prefecture of the W05 stream nearest to the point."""
        return str(self.pref[self.tree.query_nearest(shapely.Point(lon, lat))[0]])


def pick_system(systems: Sequence[str], lengths: Sequence[float]) -> str | None:
    """The 水系 number holding at least MIN_SHARE of the total length, ignoring PP0000."""
    total = float(np.sum(lengths))
    if total <= 0:
        return None
    by: dict[str, float] = {}
    for s, n in zip(systems, lengths, strict=True):
        if len(s) == 6 and s.isdigit() and not s.endswith(NO_SYSTEM_SUFFIX):
            by[s] = by.get(s, 0.0) + float(n)
    if not by:
        return None
    best = max(by, key=lambda s: (by[s], s))
    return best if by[best] / total >= MIN_SHARE else None


def longest_name(lengths: dict[str, float]) -> str:
    """The name covering the most length (a main river named differently along its course,
    e.g. 熊野川 vs 川迫川, takes its dominant name); ties by name."""
    return max(lengths, key=lambda n: (lengths[n], n))
