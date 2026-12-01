"""Nationwide watershed map: every land cell of Japan in exactly one level-1 unit.

Level-1 units (see docs/watershed-map-plan.md):

- ``basin``: a sea-draining basin whose river mouth has upa >= SYSTEM_MIN_KM2, subdivided with
  Pfafstetter like any river system (``build.basin_features``). Also an inland depression that
  spills into another depression (closed), which stays a unit of its own.
- ``coast_group``: on a land component with a system, the small sea-draining basins, grouped
  into 8-connected components of their union. Not subdivided.
- ``island``: a land component without a system. Not subdivided.

Work is split by 1° tile. For each centre tile, the 3×3 mosaic is analysed once
(``analysis.Analysis``) and the units whose reference cell (river mouth, depression pit, or the
largest mouth of a group/island) lies in the centre tile are built. A unit touching an open edge
of the mosaic is recomputed on a growing mosaic until complete.
"""

import csv
import json
import multiprocessing as mp
import resource
import time
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
from dataclasses import asdict, dataclass, replace
from datetime import date
from pathlib import Path

import numpy as np
import pyflwdir
from affine import Affine
from rasterio.transform import rowcol, xy

from .analysis import Analysis
from .build import (
    CREDIT,
    FIELDS,
    ID_STATUS,
    LICENSE,
    SOURCE_URL,
    basin_features,
    grow_basin,
    mask_geometry,
    unit_properties,
)
from .components import TileScan, scan_tile, system_flags
from .depressions import DepressionInfo, overflow, pit_key
from .names import StreamIndex, load_streams, w05_all_paths
from .raster import (
    SOURCE_VERSION,
    available_tiles,
    cell_area_km2,
    neighbourhood,
    read_mosaic,
    tile_of,
    tiles_to_add,
)

#: Level-1 threshold: a mouth with at least this upstream area is a river system [km2].
SYSTEM_MIN_KM2 = 10.0
#: Memory estimates for scheduling (``estimate_mb``). A tile's 3×3 mosaic peaks at 5.1 GB
#: (measured). A grown basin took 1.2–1.7 MB per km² of its area (天竜川 6.2 GB … 利根川 25.8 GB
#: in the 2026-12-01 run), so 1.8 leaves a margin. Other jobs (coast groups, islands, closed
#: depressions) get the floor: they start from the 3×3 mosaic and none grew far in that run.
#: The parent process (pending tiles' polygons) is not in the budget; hence the 85% default.
TILE_MB = 5500
JOB_MIN_MB = 6000
JOB_MB_PER_KM2 = 1.8
#: Order of kinds within a tile's level-1 IDs.
KIND_ORDER = {"basin": 0, "coast_group": 1, "island": 2}


@dataclass(frozen=True)
class Ctx:
    raw_dir: Path
    ksj_dir: Path
    out_dir: Path
    flags: dict[str, np.ndarray]
    deps: list[DepressionInfo]
    depth: int
    upa_min: float
    generated_at: str


@dataclass
class Unit:
    kind: str
    #: Level 1 first, then sub-units; IDs use a placeholder until the tile's order is known.
    features: list[dict]
    grown: bool = False
    #: For a closed depression: its pit.
    pit: tuple[float, float] | None = None

    @property
    def props(self) -> dict:
        return self.features[0]["properties"]


# -- names ----------------------------------------------------------------------------


class Names:
    """W05 streams of one mosaic, handed out per basin."""

    def __init__(self, ksj_dir: Path, bounds: tuple[float, float, float, float] | None):
        """``bounds`` None: nothing preloaded, every request reads the shapefiles."""
        self.paths = w05_all_paths(ksj_dir)
        self.bounds = bounds
        self.index = StreamIndex(load_streams(self.paths, bbox=bounds) if bounds else [])

    def near(self, b: tuple[float, float, float, float]) -> list[tuple[dict, str]]:
        inside = self.bounds is not None and (
            b[0] >= self.bounds[0]
            and b[1] >= self.bounds[1]
            and b[2] <= self.bounds[2]
            and b[3] <= self.bounds[3]
        )
        return self.index.near(b) if inside else load_streams(self.paths, bbox=b)


def _bounds(transform: Affine, rows: slice, cols: slice) -> tuple[float, float, float, float]:
    x0, y1 = transform @ (cols.start, rows.start)
    x1, y0 = transform @ (cols.stop, rows.stop)
    return float(x0), float(y0), float(x1), float(y1)


def _mask_bounds(transform: Affine, mask: np.ndarray) -> tuple[float, float, float, float]:
    r = np.flatnonzero(mask.any(axis=1))
    c = np.flatnonzero(mask.any(axis=0))
    return _bounds(transform, slice(int(r[0]), int(r[-1]) + 1), slice(int(c[0]), int(c[-1]) + 1))


# -- units ----------------------------------------------------------------------------


@dataclass(frozen=True)
class Job:
    """A unit cut by the 3×3 mosaic. Growing it takes the memory of a few tiles up to ~26 GB
    (利根川), so the parent schedules it by its memory estimate (``estimate_mb``, ``run``)."""

    tile: str
    #: "basin", "closed" (a depression's own unit), "coast_group" or "island".
    kind: str
    #: Exact cell centre (lon, lat): the mouth, pit, or reference cell.
    seed: tuple[float, float]
    #: Mosaic to start growing from.
    start: tuple[str, ...]
    #: Seeds of the tile's other jobs of the same kind (coast groups and islands). Several may
    #: grow into one unit; only the job with the smallest seed in it builds that unit.
    siblings: tuple[tuple[float, float], ...] = ()
    #: J-FlwDir's upstream area at a basin's mouth (0 for the other kinds), for the estimate.
    upa_km2: float = 0.0


def _upa_warning(lonlat, area_km2: float, expected: float, warnings: list[str]) -> None:
    if area_km2 < expected * 0.99:
        warnings.append(f"{lonlat}: basin {area_km2} km2 < upa {expected:.1f} km2")


def _basin_unit(
    ctx: Ctx,
    a: Analysis,
    names: Names,
    label: int,
    edge: set[int],
    placeholder: str,
    warnings: list[str],
    tile: str,
    closed: bool = False,
) -> Unit | Job:
    """A system basin or closed depression; a Job if the 3×3 mosaic cuts it."""
    joined = [] if closed else a.joined_into(label)
    lonlat = tuple(map(float, xy(a.transform, *a.pit_cell(label))))
    if {label, *(s.pit for s in joined)} & edge:
        upa = float(a.pupa[label - 1])
        return Job(tile, "closed" if closed else "basin", lonlat, a.tiles, upa_km2=upa)
    b = a.crop_basin(label, joined)
    streams = names.near(_mask_bounds(b.transform, b.mask))
    feats = basin_features(b, placeholder, streams, ctx.depth, ctx.upa_min, ctx.generated_at)
    _upa_warning(lonlat, feats[0]["properties"]["area_km2"], float(a.pupa[label - 1]), warnings)
    return Unit("basin", feats, False, lonlat if closed else None)


def _grown_basin(ctx: Ctx, job: Job, warnings: list[str]) -> Unit:
    b = grow_basin(job.seed, ctx.raw_dir, job.start, ctx.deps)
    streams = Names(ctx.ksj_dir, None).near(_mask_bounds(b.transform, b.mask))
    feats = basin_features(b, "~0~", streams, ctx.depth, ctx.upa_min, ctx.generated_at)
    r, c = rowcol(b.transform, *job.seed)
    _upa_warning(job.seed, feats[0]["properties"]["area_km2"], float(b.upa[r, c]), warnings)
    return Unit("basin", feats, True, job.seed if job.kind == "closed" else None)


def run_job(job: Job, ctx: Ctx) -> tuple[Unit | None, list[str], float]:
    """Build a deferred unit on a growing mosaic. None: it belongs to another tile after all."""
    t0 = time.time()
    warnings: list[str] = []
    if job.kind in ("basin", "closed"):
        return _grown_basin(ctx, job, warnings), warnings, time.time() - t0
    a, cc, cid, item = _grow_cc(ctx, job.kind, job.seed, job.start)
    if tile_of(*xy(a.transform, *item.ref)) != job.tile:
        return None, warnings, time.time() - t0  # a bigger group whose reference is elsewhere
    if any(s < job.seed and _inside(a, cc, cid, s) for s in job.siblings):
        return None, warnings, time.time() - t0  # built by the sibling job with that seed
    unit = _cc_unit(a, cc, cid, item.slc, item.ref, job.kind, "~0~", ctx.generated_at)
    unit.grown = True
    return unit, warnings, time.time() - t0


def _inside(a: Analysis, cc: np.ndarray, cid: int, lonlat: tuple[float, float]) -> bool:
    r, c = rowcol(a.transform, *lonlat)
    return 0 <= r < cc.shape[0] and 0 <= c < cc.shape[1] and int(cc[r, c]) == cid


def _cc_unit(
    a: Analysis, cc: np.ndarray, cid: int, slc: tuple[slice, slice], ref: tuple[int, int],
    kind: str, placeholder: str, generated_at: str,
) -> Unit:  # fmt: skip
    mask = cc[slc] == cid
    tr = a.transform @ Affine.translation(slc[1].start, slc[0].start)
    area = float(cell_area_km2(mask.shape, tr)[mask].sum())
    props = unit_properties(
        placeholder, None, 1, None, kind, area, xy(a.transform, *ref), generated_at
    )
    feature = {"type": "Feature", "geometry": mask_geometry(mask, tr), "properties": props}
    return Unit(kind, [feature])


def _grow_cc(ctx: Ctx, kind: str, seed: tuple[float, float], tiles: tuple[str, ...]):
    """Recompute on a growing mosaic until the unit containing ``seed`` is complete."""
    available = available_tiles(ctx.raw_dir)
    while True:
        a = Analysis(ctx.raw_dir, tiles, available, ctx.deps, SYSTEM_MIN_KM2)
        cc, items = a.connected_units(_mask(a, ctx, kind))
        r, c = rowcol(a.transform, *seed)
        cid = int(cc[r, c])
        item = items[cid]
        add = tiles_to_add(cc == cid, a.transform, tiles, available) if item.incomplete else set()
        if not add:
            return a, cc, cid, item
        tiles = tuple(sorted({*tiles, *add}))
        del a, cc


def _mask(a: Analysis, ctx: Ctx, kind: str) -> np.ndarray:
    """Cells of the coast groups or of the islands on this mosaic."""
    flag = a.flag_raster(ctx.flags)
    return a.small_mask(flag) if kind == "coast_group" else a.island_mask(flag)


def _connected_units(
    ctx: Ctx, a: Analysis, tile: str, kind: str, first: int, warnings: list[str]
) -> list[Unit | Job]:
    """Coast groups or islands whose reference cell lies in ``tile``."""
    mask = _mask(a, ctx, kind)
    cc, items = a.connected_units(mask)
    out: list[Unit | Job] = []
    for cid, item in items.items():
        if item.ref is None:
            warnings.append(f"{kind} without a pit on {a.tiles}")
            continue
        if tile_of(*xy(a.transform, *item.ref)) != tile:
            continue  # (a coast group's pieces in this tile are seeded below)
        if item.incomplete:
            seed = tuple(map(float, xy(a.transform, *item.ref)))
            out.append(Job(tile, kind, seed, a.tiles))
        else:
            placeholder = f"~{first + len(out)}~"
            out.append(
                _cc_unit(a, cc, cid, item.slc, item.ref, kind, placeholder, ctx.generated_at)
            )
    if kind == "coast_group":
        # The reference cell of an incomplete component may be in another tile although the
        # cut mosaic only glued two real groups together: defer one job per piece with a pit
        # here. A grown job whose group has its reference elsewhere returns None.
        have = {job.seed for job in out if isinstance(job, Job)}
        for r, c in a.split_seeds(mask, cc, items, tile):
            seed = tuple(map(float, xy(a.transform, r, c)))
            if seed not in have:
                out.append(Job(tile, kind, seed, a.tiles))
    # Jobs that grow into the same unit: each knows the others, so only one builds it.
    seeds = tuple(sorted(job.seed for job in out if isinstance(job, Job)))
    return [
        replace(u, siblings=tuple(s for s in seeds if s != u.seed)) if isinstance(u, Job) else u
        for u in out
    ]


# -- IDs --------------------------------------------------------------------------------


def assign_ids(tile: str, units: list[Unit]) -> list[Unit]:
    """Provisional IDs ``<tile>-<seq>``: basins by area (largest first), then coast groups, then
    islands. Ties break north to south, then west to east, so the order is reproducible.
    """

    def key(u: Unit):
        p = u.props
        return KIND_ORDER[u.kind], -p["area_km2"], -p["outlet_lat"], p["outlet_lon"]

    ordered = sorted(units, key=key)
    width = max(3, len(str(len(ordered))))
    for seq, u in enumerate(ordered, 1):
        old = u.props["watershed_id"]
        new = f"{tile}-{seq:0{width}d}"
        for f in u.features:
            p = f["properties"]
            p["watershed_id"] = new + p["watershed_id"].removeprefix(old)
            if p["parent_id"] is not None:
                p["parent_id"] = new + p["parent_id"].removeprefix(old)
    return ordered


# -- one tile -----------------------------------------------------------------------------


@dataclass
class Partial:
    """A tile with its units built, except the ones that need a bigger mosaic (``jobs``)."""

    tile: str
    units: list[Unit]
    jobs: list[Job]
    mosaic: tuple[str, ...]
    land_km2: float
    warnings: list[str]
    n_basins: int
    seconds: float
    peak_mb: int = 0


def plan_tile(tile: str, ctx: Ctx) -> Partial:
    """Build every unit of the centre tile that the 3×3 mosaic holds completely."""
    t0 = time.time()
    available = available_tiles(ctx.raw_dir)
    a = Analysis(ctx.raw_dir, neighbourhood(tile, available), available, ctx.deps, SYSTEM_MIN_KM2)
    rows, cols = a.d8.shape
    names = Names(ctx.ksj_dir, _bounds(a.transform, slice(0, rows), slice(0, cols)))
    warnings = []
    if not names.paths:
        warnings.append(f"no W05 stream shapefiles under {ctx.ksj_dir}: names are empty")
    by_pit = {pit_key(d.pit_lon, d.pit_lat): d for d in ctx.deps}

    found: list[Unit | Job] = []
    edge = a.edge_labels()
    for label in a.system_labels(tile):
        found.append(_basin_unit(ctx, a, names, label, edge, f"~{len(found)}~", warnings, tile))
    for label in a.depression_labels(tile):
        key = pit_key(*xy(a.transform, *a.pit_cell(label)))
        known = by_pit.get(key)
        if known is not None and not known.closed:
            continue  # joined into a sea-draining basin: part of that unit
        if known is None:
            warnings.append(f"depression at {key} is not in the depression table")
        found.append(
            _basin_unit(ctx, a, names, label, edge, f"~{len(found)}~", warnings, tile, True)
        )
    n_basins = len(found)
    for kind in ("coast_group", "island"):
        found += _connected_units(ctx, a, tile, kind, len(found), warnings)
    partial = Partial(
        tile,
        [u for u in found if isinstance(u, Unit)],
        [j for j in found if isinstance(j, Job)],
        a.tiles,
        a.land_km2(tile),
        warnings,
        n_basins,
        time.time() - t0,
        _peak_mb(),
    )
    del a
    return partial


def _peak_mb() -> int:
    return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024)


def finish_tile(
    ctx: Ctx, p: Partial, built: list[tuple[Unit | None, list[str], float]], job_peak_mb: int = 0
) -> dict:
    """Add the units of the deferred jobs, give IDs and write the tile's files."""
    units = p.units + [u for u, _, _ in built if u is not None]
    warnings = p.warnings + [w for _, ws, _ in built for w in ws]
    seconds = p.seconds + sum(t for _, _, t in built)
    summary = _write_tile(
        ctx, p.tile, assign_ids(p.tile, units), p.mosaic, p.land_km2, warnings, seconds,
        max(p.peak_mb, job_peak_mb),
    )  # fmt: skip
    summary["n_basins"] = p.n_basins
    return summary


def process_tile(tile: str, ctx: Ctx) -> dict:
    """Compute and write one centre tile in this process (jobs run inline)."""
    p = plan_tile(tile, ctx)
    return finish_tile(ctx, p, [run_job(j, ctx) for j in p.jobs])


def _write_tile(
    ctx: Ctx, tile: str, units: list[Unit], mosaic: tuple[str, ...], land_km2: float,
    warnings: list[str], seconds: float, peak_mb: int,
) -> dict:  # fmt: skip
    out = ctx.out_dir
    out.mkdir(parents=True, exist_ok=True)
    features = [f for u in units for f in u.features]
    counts: dict[str, int] = {}
    for u in units:
        counts[u.kind] = counts.get(u.kind, 0) + 1
    meta = {
        "tile": tile,
        "mosaic_tiles": list(mosaic),
        "source_version": SOURCE_VERSION,
        "source_url": SOURCE_URL,
        "credit": CREDIT,
        "license": LICENSE,
        "id_status": ID_STATUS,
        "params": {
            "depth": ctx.depth,
            "upa_min_km2": ctx.upa_min,
            "system_min_km2": SYSTEM_MIN_KM2,
        },
    }
    (out / f"{tile}.geojson").write_text(
        json.dumps(
            {"type": "FeatureCollection", "metadata": meta, "features": features},
            ensure_ascii=False,
        )
    )
    with (out / f"{tile}.csv").open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=FIELDS)
        w.writeheader()
        for feat in features:
            w.writerow(feat["properties"])
    summary = {
        "tile": tile,
        "params": meta["params"],
        "mosaic_tiles": list(mosaic),
        "land_km2": round(land_km2, 3),
        "units_level1": counts,
        "units_total": len(features),
        "grown": [u.props["watershed_id"] for u in units if u.grown],
        "closed_depressions": [
            {"watershed_id": u.props["watershed_id"], "pit_lon": u.pit[0], "pit_lat": u.pit[1]}
            for u in units
            if u.pit is not None
        ],
        "warnings": warnings,
        "seconds": round(seconds, 1),
        "peak_rss_mb": peak_mb,
    }
    (out / f"{tile}.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
    return summary


# -- depressions ----------------------------------------------------------------------------


def resolve_depression(raw_dir: Path, pit: tuple[float, float]) -> DepressionInfo:
    """Spill of one depression, on a mosaic that holds all of it (grown like a basin)."""
    available = available_tiles(raw_dir)
    tiles = neighbourhood(tile_of(*pit), available)
    while True:
        d8, tr = read_mosaic(raw_dir, "dir", tiles)
        d8 = d8.astype("uint8")
        labels = pyflwdir.from_array(d8, ftype="d8", transform=tr, latlon=True).basins()
        r, c = rowcol(tr, *pit)
        label = int(labels[r, c])
        add = tiles_to_add(labels == label, tr, tiles, available)
        if not add:
            break
        tiles = tuple(sorted({*tiles, *add}))
    elv, _ = read_mosaic(raw_dir, "elv", tiles)
    pit_labels = {int(v) for v in np.unique(labels[d8 == 255])} - {0}
    inside = labels == label
    rr, cc = np.nonzero(inside)
    area = float(cell_area_km2(labels.shape, tr)[inside].sum())
    cx, cy = tr @ (float(cc.mean()) + 0.5, float(rr.mean()) + 0.5)
    try:
        s, closed = overflow(labels, elv, label, pit_labels)
    except ValueError:  # no neighbouring basin at all
        return DepressionInfo(*pit, *pit, *pit, 0.0, True, area, cx, cy)
    return DepressionInfo(
        *pit,
        *xy(tr, s.in_row, s.in_col),
        *xy(tr, s.row, s.col),
        s.height,
        closed,
        area,
        cx,
        cy,
    )


# -- orchestration --------------------------------------------------------------------------


def _scan(args):
    return scan_tile(*args)


def _resolve(args):
    return resolve_depression(*args)


def _plan(args) -> dict | Partial:
    """Worker: a finished summary when the tile has no deferred job, else the partial result."""
    tile, ctx = args
    p = plan_tile(tile, ctx)
    return p if p.jobs else finish_tile(ctx, p, [])


def _job(args) -> tuple[tuple[Unit | None, list[str], float], int]:
    job, ctx = args
    return run_job(job, ctx), _peak_mb()


def estimate_mb(task: str | Job) -> int:
    """Estimated peak memory of a tile (its name) or a deferred job."""
    if isinstance(task, str):
        return TILE_MB
    return max(JOB_MIN_MB, round(JOB_MB_PER_KM2 * task.upa_km2))


def next_task(
    estimates: list[int], running_mb: int, n_running: int, budget_mb: int, workers: int
) -> int | None:
    """Index of the ready task to start now, or None to wait for a running one.

    The largest estimate goes first (the first of equals, so tiles keep their order), and it
    starts once it fits the budget, or alone if it never fits. Nothing smaller jumps ahead
    while it waits, so a giant basin is not starved by a stream of tiles.
    """
    if not estimates or n_running >= workers:
        return None
    i = max(range(len(estimates)), key=estimates.__getitem__)
    if n_running == 0 or running_mb + estimates[i] <= budget_mb:
        return i
    return None


def _schedule(ctx: Ctx, todo: list[str], workers: int, budget_mb: int) -> list[dict]:
    """Run the tiles and their deferred jobs; a tile is finished when its last job is."""
    ready: list[str | Job] = list(todo)
    running: dict = {}  # future -> (task, estimate)
    partials: dict[str, Partial] = {}
    built: dict[str, dict[Job, tuple]] = {}
    peak: dict[str, int] = {}
    results: list[dict] = []
    with _executor(workers) as pool:
        while ready or running:
            while (
                i := next_task(
                    [estimate_mb(t) for t in ready],
                    sum(e for _, e in running.values()),
                    len(running),
                    budget_mb,
                    workers,
                )
            ) is not None:
                task = ready.pop(i)
                fn = _plan if isinstance(task, str) else _job
                running[pool.submit(fn, (task, ctx))] = (task, estimate_mb(task))
            done, _ = wait(running, return_when=FIRST_COMPLETED)
            for fut in done:
                task, _ = running.pop(fut)
                r = fut.result()
                if isinstance(task, str):
                    if isinstance(r, Partial):
                        assert len(set(r.jobs)) == len(r.jobs), f"{task}: duplicate jobs"
                        partials[task], built[task], peak[task] = r, {}, r.peak_mb
                        ready += r.jobs
                        print(f"{task}: {len(r.jobs)} deferred units", flush=True)
                        continue
                else:
                    (res, rss), tile = r, task.tile
                    built[tile][task] = res
                    peak[tile] = max(peak[tile], rss)
                    print(
                        f"  job {task.kind} {task.seed} of {tile}: {res[2]:.0f}s rss {rss}MB"
                        f" (estimate {estimate_mb(task)}MB)",
                        flush=True,
                    )
                    p = partials[tile]
                    if len(built[tile]) < len(p.jobs):
                        continue
                    r = finish_tile(ctx, p, [built[tile][j] for j in p.jobs], peak[tile])
                results.append(r)
                _report(len(results), len(todo), r)
    unfinished = set(todo) - {r["tile"] for r in results}
    assert not unfinished, f"tiles never finished: {sorted(unfinished)}"
    return results


def missing_pits(scans: dict[str, TileScan], known: dict) -> list[tuple[float, float]]:
    """Every depression pit of the country that is not resolved yet, whatever ``--tiles`` is: a
    basin grown from a target tile can reach depressions far outside it."""
    return [p for _, s in sorted(scans.items()) for p in s.pits if pit_key(*p) not in known]


def _executor(workers: int) -> ProcessPoolExecutor:
    """Spawned processes, a fresh one per task (memory is given back). A worker that dies (out
    of memory) raises BrokenProcessPool in the parent instead of hanging it."""
    return ProcessPoolExecutor(workers, mp_context=mp.get_context("spawn"), max_tasks_per_child=1)


def _report(done: int, total: int, s: dict) -> None:
    print(
        f"[{done}/{total}] {s['tile']} {s['units_level1']} {s['seconds']}s"
        f" rss {s['peak_rss_mb']}MB grown {len(s['grown'])} warnings {len(s['warnings'])}",
        flush=True,
    )


def run(
    raw_dir: Path,
    ksj_dir: Path,
    out_dir: Path,
    depth: int,
    upa_min: float,
    tiles: list[str] | None,
    workers: int,
    budget_mb: int,
) -> list[dict]:
    """Compute the centre tiles (all with land, or ``tiles``); returns their summaries.

    A tile builds everything its 3×3 mosaic holds; units that need a bigger mosaic (the giant
    basins, up to ~26 GB) come back as jobs. Tiles and jobs share up to ``workers`` processes
    and ``budget_mb`` of estimated memory (``_schedule``).
    """
    t0 = time.time()
    available = available_tiles(raw_dir)
    targets = set(tiles) if tiles else set(available)
    unknown = targets - available
    if unknown:
        raise FileNotFoundError(f"J-FlwDir tiles not found: {sorted(unknown)}")
    out_dir.mkdir(parents=True, exist_ok=True)

    with _executor(workers) as pool:
        print(f"scanning {len(available)} tiles for land components ...", flush=True)
        scans: dict[str, TileScan] = {
            s.tile: s
            for s in pool.map(_scan, [(raw_dir, t, SYSTEM_MIN_KM2) for t in sorted(available)])
        }
        flags = system_flags(scans)

        cache = out_dir / "depressions.json"
        known = {}
        if cache.exists():
            for d in json.loads(cache.read_text()):
                known[pit_key(d["pit_lon"], d["pit_lat"])] = DepressionInfo(**d)
        wanted = missing_pits(scans, known)
        if wanted:
            print(f"resolving {len(wanted)} depressions ...", flush=True)
            for d in pool.map(_resolve, [(raw_dir, p) for p in wanted]):
                known[pit_key(d.pit_lon, d.pit_lat)] = d
            cache.write_text(
                json.dumps([asdict(known[k]) for k in sorted(known)], ensure_ascii=False, indent=1)
                + "\n"
            )
        ctx = Ctx(
            raw_dir, ksj_dir, out_dir, flags, [known[k] for k in sorted(known)], depth, upa_min,
            date.today().isoformat(),
        )  # fmt: skip

    todo = sorted(
        (t for t in targets if scans[t].land_cells > 0), key=lambda t: -scans[t].land_cells
    )
    print(f"{len(todo)} tiles, up to {workers} processes within {budget_mb} MB ...", flush=True)
    results = _schedule(ctx, todo, workers, budget_mb)
    wall = time.time() - t0
    (out_dir / "run.json").write_text(
        json.dumps(
            {
                "wall_seconds": round(wall),
                "workers": workers,
                "memory_budget_mb": budget_mb,
                "tiles": sorted(s["tile"] for s in results),
                "max_worker_rss_mb": max((s["peak_rss_mb"] for s in results), default=0),
            },
            indent=2,
        )
        + "\n"
    )
    return results
