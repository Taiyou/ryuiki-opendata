"""python -m generate_watershed_polygon <system> — build one river system into out/<system>/."""

import argparse
from pathlib import Path

from .build import build, write
from .systems import SYSTEMS

PKG_DIR = Path(__file__).resolve().parents[2]
REPO_ROOT = PKG_DIR.parents[1]


def main() -> None:
    p = argparse.ArgumentParser(prog="generate_watershed_polygon")
    p.add_argument("system", choices=sorted(SYSTEMS))
    p.add_argument("--raw", type=Path, default=REPO_ROOT / "data/raw/jflwdir/v1.4")
    p.add_argument("--names", type=Path, default=REPO_ROOT / "data/raw/ksj/W05-08")
    # Published outputs are committed (AGENTS.md > Data and licenses).
    p.add_argument("--out", type=Path, default=REPO_ROOT / "data/watersheds")
    # Provisional until milestone 3 (docs/watershed-map-plan.md).
    p.add_argument("--depth", type=int, default=3, help="Pfafstetter levels below the system")
    p.add_argument("--upa-min", type=float, default=10.0, help="minimum subbasin area [km2]")
    args = p.parse_args()

    result = build(SYSTEMS[args.system], args.raw, args.names, args.depth, args.upa_min)
    for path in write(result, args.out / args.system):
        print(f"wrote {path}")
    v = result.validation()
    print(
        f"area {v['area_km2']} km2 vs published {v['published_area_km2']} km2"
        f" ({v['diff_ratio']:+.1%}); units {len(result.features)};"
        f" joined depressions {len(result.spills)}"
    )


if __name__ == "__main__":
    main()
