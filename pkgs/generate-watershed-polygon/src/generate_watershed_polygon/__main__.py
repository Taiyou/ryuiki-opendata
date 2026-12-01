"""python -m generate_watershed_polygon <system|japan|distribution>.

Build one river system, all of Japan, or the distribution files of the nationwide run.
"""

import argparse
from pathlib import Path

from .build import build, write
from .systems import SYSTEMS

PKG_DIR = Path(__file__).resolve().parents[2]
REPO_ROOT = PKG_DIR.parents[1]
SRC_DIR = Path(__file__).resolve().parent


def main() -> None:
    p = argparse.ArgumentParser(prog="generate_watershed_polygon")
    p.add_argument("system", choices=[*sorted(SYSTEMS), "japan", "distribution"])
    p.add_argument("--raw", type=Path, default=REPO_ROOT / "data/raw/jflwdir/v1.4")
    p.add_argument("--names", type=Path, default=REPO_ROOT / "data/raw/ksj/W05-08")
    # Published outputs are committed (AGENTS.md > Data and licenses).
    p.add_argument("--out", type=Path, default=REPO_ROOT / "data/watersheds")
    # Provisional until milestone 3 (docs/watershed-map-plan.md).
    p.add_argument("--depth", type=int, default=3, help="Pfafstetter levels below the system")
    p.add_argument("--upa-min", type=float, default=10.0, help="minimum subbasin area [km2]")
    j = p.add_argument_group("japan")
    j.add_argument("--ksj", type=Path, default=REPO_ROOT / "data/raw/ksj", help="W05 root")
    j.add_argument("--local", type=Path, default=PKG_DIR / "out/japan", help="per-tile results")
    j.add_argument("--tiles", help="comma-separated centre tiles, e.g. n35e139,n35e138")
    j.add_argument("--workers", type=int, default=4, help="processes (~5 GB each at peak)")
    j.add_argument("--merge-only", action="store_true", help="only merge existing tile results")
    d = p.add_argument_group("distribution")
    d.add_argument("--dist", type=Path, help="output directory (default: <--local>/dist)")
    args = p.parse_args()

    if args.system == "japan":
        run_japan(args)
        return
    if args.system == "distribution":
        from .distribution import package

        package(args.local, args.dist or args.local / "dist")
        return

    result = build(SYSTEMS[args.system], args.raw, args.names, args.depth, args.upa_min)
    for path in write(result, args.out / args.system):
        print(f"wrote {path}")
    v = result.validation()
    print(
        f"area {v['area_km2']} km2 vs published {v['published_area_km2']} km2"
        f" ({v['diff_ratio']:+.1%}); units {len(result.features)};"
        f" joined depressions {len(result.spills)}"
    )


def run_japan(args: argparse.Namespace) -> None:
    from .japan import run
    from .merge import merge

    if not args.merge_only:
        tiles = args.tiles.split(",") if args.tiles else None
        run(args.raw, args.ksj, args.local, args.depth, args.upa_min, tiles, args.workers)
    out = args.out / "japan"
    meta = merge(args.local, out, SRC_DIR / "class_a_systems.csv", SRC_DIR / "class_a_notes.csv")
    print(f"wrote {out}: {meta['counts']} area {meta['area']}")


if __name__ == "__main__":
    main()
