"""Compare computed river systems with the 109 一級水系 (class A systems).

``class_a_systems.csv`` (code, name, published_area_km2, mouth_lon, mouth_lat, source_url, note)
lists each system with its published basin area. A system is matched to a computed level-1
basin (kind=basin) whose outlet lies within ``RADIUS_KM`` of the given mouth: the nearest one
of at least ``MIN_SHARE`` of the published area, else the largest one. Nearest alone takes a
small stream next to the mouth (丸子川 for 安倍川) or a large tributary that D8 gives its own
mouth (北川 for 五ヶ瀬川); largest alone takes a neighbour sharing the estuary (庄川 for
小矢部川).

Causes of large differences are researched by hand into ``class_a_notes.csv`` (code, cause,
note, extra_mouths), merged into the validation table so they survive regeneration.
``extra_mouths`` (``lon lat;lon lat``) lists the outlets of other level-1 basins that belong to
the official system, because D8 gives distributaries and tributaries joining in the estuary
their own mouth (木曽三川, 江戸川). Outlets, not IDs, since IDs are provisional. Their areas
are added into ``combined_area_km2``.
"""

import csv
import math
from pathlib import Path

#: Search radius around the published mouth.
RADIUS_KM = 5.0
#: A candidate nearer the mouth must reach this share of the published area to win.
MIN_SHARE = 0.5
#: An extra mouth must hit a computed outlet within this distance (outlets are cell centres).
EXTRA_RADIUS_KM = 0.1

VALIDATION_FIELDS = [
    "code",
    "name",
    "published_area_km2",
    "published_area_source",
    "watershed_id",
    "computed_name",
    "area_km2",
    "diff_ratio",
    "extra_ids",
    "combined_area_km2",
    "combined_diff_ratio",
    "cause",
    "note",
]


def haversine_km(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = (
        math.sin((p2 - p1) / 2) ** 2
        + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    )
    return 2 * 6371.0088 * math.asin(math.sqrt(a))


def _near(basins: list[dict], lon: float, lat: float, radius_km: float) -> list[dict]:
    """Basins with an outlet within ``radius_km``, nearest first."""
    dist = [
        (
            haversine_km(lon, lat, float(u["outlet_lon"]), float(u["outlet_lat"])),
            u["watershed_id"],
            u,
        )
        for u in basins
    ]
    return [d[2] for d in sorted((d for d in dist if d[0] <= radius_km), key=lambda d: d[:2])]


def _match(basins: list[dict], lon: float, lat: float, published: float) -> dict | None:
    near = _near(basins, lon, lat, RADIUS_KM)
    big = [u for u in near if float(u["area_km2"]) >= MIN_SHARE * published]
    if big:
        return big[0]
    return max(near, key=lambda u: (float(u["area_km2"]), u["watershed_id"]), default=None)


def _mouths(text: str) -> list[tuple[float, float]]:
    return [(float(p.split()[0]), float(p.split()[1])) for p in text.split(";") if p.strip()]


def match_class_a(
    systems: list[dict], units: list[dict], notes: dict[str, dict] | None = None
) -> list[dict]:
    """One validation row per class A system.

    ``units`` are level-1 rows (watershed_id, name, kind, area_km2, outlet_lon, outlet_lat);
    only kind=basin counts. No unit within ``RADIUS_KM`` leaves the computed columns empty. An
    extra mouth that hits no computed outlet raises, so a stale note cannot go unnoticed.
    """
    basins = [u for u in units if u["kind"] == "basin" and int(u["level"]) == 1]
    rows = []
    for s in systems:
        note = (notes or {}).get(s["code"], {})
        published = float(s["published_area_km2"])
        best = _match(basins, float(s["mouth_lon"]), float(s["mouth_lat"]), published)
        row = dict.fromkeys(VALIDATION_FIELDS, "")
        row.update(
            code=s["code"],
            name=s["name"],
            published_area_km2=s["published_area_km2"],
            published_area_source=s.get("source_url", ""),
            cause=note.get("cause", ""),
            note=note.get("note", ""),
        )
        if best is not None:
            area = float(best["area_km2"])
            row.update(
                watershed_id=best["watershed_id"],
                computed_name=best["name"] or "",
                area_km2=best["area_km2"],
                diff_ratio=round(area / published - 1, 4),
            )
            extras = []
            for lon, lat in _mouths(note.get("extra_mouths", "")):
                hit = _near(basins, lon, lat, EXTRA_RADIUS_KM)
                if not hit or hit[0] is best or hit[0] in extras:
                    raise ValueError(
                        f"class A {s['code']}: extra mouth {lon} {lat} hits no other basin outlet"
                    )
                extras.append(hit[0])
            if extras:
                combined = area + sum(float(u["area_km2"]) for u in extras)
                row.update(
                    extra_ids=";".join(u["watershed_id"] for u in extras),
                    combined_area_km2=round(combined, 3),
                    combined_diff_ratio=round(combined / published - 1, 4),
                )
        rows.append(row)
    return rows


def read_rows(path: Path) -> list[dict]:
    with path.open(newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def read_notes(path: Path) -> dict[str, dict]:
    return {r["code"]: r for r in read_rows(path)} if path.exists() else {}


def write_validation(path: Path, rows: list[dict]) -> None:
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=VALIDATION_FIELDS)
        w.writeheader()
        w.writerows(rows)
