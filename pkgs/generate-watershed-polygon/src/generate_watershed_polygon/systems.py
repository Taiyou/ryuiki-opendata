"""River systems (水系) the pipeline knows how to build."""

from dataclasses import dataclass


@dataclass(frozen=True)
class RiverSystem:
    slug: str
    name: str
    #: Approximate river mouth (lon, lat). Snapped to the largest upstream area nearby.
    mouth: tuple[float, float]
    #: Prefecture codes whose 国土数値情報 河川 (W05) cover the system, for river names.
    prefectures: tuple[str, ...]
    #: Published basin area and its source, for validation only.
    published_area_km2: float
    published_area_source: str
    #: Optional override of the J-FlwDir 1°×1° tiles, e.g. ("n35e138", "n35e139"). By default
    #: tiles are chosen automatically, starting from the mouth's tile (build.py).
    tiles: tuple[str, ...] | None = None


SYSTEMS: dict[str, RiverSystem] = {
    "sagami": RiverSystem(
        slug="sagami",
        name="相模川",
        mouth=(139.355, 35.315),
        prefectures=("13", "14", "19"),
        published_area_km2=1680.0,
        published_area_source=(
            "https://www.mlit.go.jp/river/toukei_chousa/kasen/jiten/nihon_kawa/0309_sagami/0309_sagami_00.html"
        ),
    ),
}
