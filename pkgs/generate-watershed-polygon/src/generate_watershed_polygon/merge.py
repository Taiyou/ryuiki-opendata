"""Merge the per-tile results of the nationwide run into the committed files.

Per tile, ``out/japan/<tile>.csv`` (unit rows) and ``<tile>.json`` (summary) are written by
``japan.process_tile``. A run over a few tiles only replaces those tiles' files, so merging
always uses every tile found, and the committed table is the same as after a full run.
"""

import csv
import json
from pathlib import Path

from .build import CREDIT, FIELDS, ID_STATUS, LICENSE, SOURCE_URL
from .class_a import match_class_a, read_notes, read_rows, write_validation
from .depressions import pit_key
from .raster import SOURCE_VERSION

#: Level-1 units must cover J-FlwDir's land area within this ratio (AGENTS.md > Invariants).
AREA_TOLERANCE = 0.005
#: Published areas in class_a_validation.csv (per-row URL in its published_area_source column).
PUBLISHED_AREA_CREDIT = "国土交通省「日本の川」の流域面積"


def check_consistent(rows: list[dict], summaries: list[dict], area_diff: float | None) -> None:
    """Refuse to write tiles from mixed runs, or level-1 units that do not partition the land.

    Equal totals alone could hide a unit built twice next to one built by no tile, so IDs and
    level-1 outlets must also be unique.
    """
    params = {json.dumps(s["params"], sort_keys=True) for s in summaries}
    if len(params) > 1:
        raise ValueError(f"tile results come from runs with different params: {sorted(params)}")
    ids = [r["watershed_id"] for r in rows]
    if len(set(ids)) != len(ids):
        raise ValueError("duplicate watershed_id across tiles")
    outlets = [(r["kind"], r["outlet_lon"], r["outlet_lat"]) for r in rows if r["level"] == "1"]
    if len(set(outlets)) != len(outlets):
        raise ValueError("two level-1 units share an outlet: a unit was built by two tiles")
    if area_diff is None or abs(area_diff) > AREA_TOLERANCE:
        raise ValueError(f"level-1 area differs from the land area by {area_diff}")


def read_tiles(local_dir: Path) -> tuple[list[dict], list[dict]]:
    """(unit rows of all tiles sorted by ID, per-tile summaries sorted by tile)."""
    rows, summaries = [], []
    for csv_path in sorted(local_dir.glob("n[0-9][0-9]e[0-9][0-9][0-9].csv")):
        with csv_path.open(newline="", encoding="utf-8") as f:
            rows += list(csv.DictReader(f))
        summaries.append(json.loads(csv_path.with_suffix(".json").read_text()))
    rows.sort(key=lambda r: r["watershed_id"])
    return rows, summaries


def summarize(rows: list[dict], summaries: list[dict], deps: list[dict]) -> dict:
    """Counts, area check, depressions and run time for metadata.json."""
    level1 = [r for r in rows if r["level"] == "1"]
    by_kind: dict[str, dict] = {}
    for r in level1:
        k = by_kind.setdefault(r["kind"], {"units": 0, "area_km2": 0.0})
        k["units"] += 1
        k["area_km2"] += float(r["area_km2"])
    by_level: dict[str, int] = {}
    for r in rows:
        by_level[r["level"]] = by_level.get(r["level"], 0) + 1
    total = sum(k["area_km2"] for k in by_kind.values())
    land = sum(s["land_km2"] for s in summaries)
    unit_of_pit = {
        pit_key(c["pit_lon"], c["pit_lat"]): c["watershed_id"]
        for s in summaries
        for c in s["closed_depressions"]
    }
    return {
        "counts": {
            "level1_by_kind": {k: v["units"] for k, v in sorted(by_kind.items())},
            "units_by_level": dict(sorted(by_level.items())),
            "units_total": len(rows),
        },
        "area": {
            "level1_total_km2": round(total, 1),
            "level1_by_kind_km2": {k: round(v["area_km2"], 1) for k, v in sorted(by_kind.items())},
            "jflwdir_land_km2": round(land, 1),
            "diff_ratio": round(total / land - 1, 5) if land else None,
        },
        "joined_depressions": [
            {
                "pit_lon": round(d["pit_lon"], 6),
                "pit_lat": round(d["pit_lat"], 6),
                "spill_lon": round(d["spill_lon"], 6),
                "spill_lat": round(d["spill_lat"], 6),
                "spill_height_m": d["height"],
                "area_km2": round(d["area_km2"], 3),
            }
            for d in deps
            if not d["closed"]
        ],
        "closed_depressions": [
            {
                "watershed_id": unit_of_pit.get(pit_key(d["pit_lon"], d["pit_lat"])),
                "lon": round(d["centroid_lon"], 6),
                "lat": round(d["centroid_lat"], 6),
                "area_km2": round(d["area_km2"], 3),
            }
            for d in deps
            if d["closed"]
        ],
        "tiles_processed": [s["tile"] for s in summaries],
        "grown_units": sum(len(s["grown"]) for s in summaries),
        "warnings": sum(len(s["warnings"]) for s in summaries),
        # Summed over the tiles (a regional run replaces only its own tiles' entries).
        "run": {
            "tile_seconds_total": round(sum(s["seconds"] for s in summaries)),
            "max_tile_rss_mb": max(s["peak_rss_mb"] for s in summaries),
        },
    }


def merge(local_dir: Path, out_dir: Path, class_a_csv: Path, notes_csv: Path) -> dict:
    """Write watershed_ids.csv, metadata.json and class_a_validation.csv into ``out_dir``."""
    rows, summaries = read_tiles(local_dir)
    if not rows:
        raise FileNotFoundError(f"no tile results under {local_dir}")
    deps_path = local_dir / "depressions.json"
    deps = json.loads(deps_path.read_text()) if deps_path.exists() else []
    meta = {
        "source_version": SOURCE_VERSION,
        "source_url": SOURCE_URL,
        "credit": CREDIT,
        "license": LICENSE,
        "id_status": ID_STATUS,
        "params": summaries[0]["params"],
        **summarize(rows, summaries, deps),
    }
    check_consistent(rows, summaries, meta["area"]["diff_ratio"])
    out_dir.mkdir(parents=True, exist_ok=True)

    with (out_dir / "watershed_ids.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=FIELDS)
        w.writeheader()
        w.writerows(rows)

    if class_a_csv.exists():
        matched = match_class_a(
            read_rows(class_a_csv), [r for r in rows if r["level"] == "1"], read_notes(notes_csv)
        )
        write_validation(out_dir / "class_a_validation.csv", matched)
        meta["class_a"] = {
            "published_area_credit": PUBLISHED_AREA_CREDIT,
            "systems": len(matched),
            "matched": sum(1 for m in matched if m["watershed_id"]),
            "within_5pct": sum(
                1 for m in matched if m["diff_ratio"] != "" and abs(m["diff_ratio"]) <= 0.05
            ),
            # With the extra mouths (distributaries, estuary tributaries) of class_a_notes.csv.
            "within_5pct_combined": sum(
                1
                for m in matched
                if m["diff_ratio"] != ""
                and abs(
                    m["combined_diff_ratio"] if m["combined_diff_ratio"] != "" else m["diff_ratio"]
                )
                <= 0.05
            ),
        }
    (out_dir / "metadata.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n")
    return meta
