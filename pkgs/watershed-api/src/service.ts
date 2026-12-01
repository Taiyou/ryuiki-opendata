/**
 * The watershed reference service: every REST endpoint and MCP tool calls
 * one of these methods, so both return the same bodies.
 *
 * Every body carries the envelope (id_version, id_status, source_version,
 * credit, license), errors included.
 */

import polygonClipping from "polygon-clipping";
import {
  type BBox,
  bboxesOverlap,
  GeometryError,
  intersectBBox,
  metresPerDegree,
  type Polygon,
  type Pos,
  pointInPolygon,
  polygonsBBox,
  type Ring,
  segmentDistanceM,
  shapesBBox,
  shapesIntersectPolygon,
  toShapes,
  unionBBox,
} from "./geo";
import {
  LEVEL_MINZOOM,
  lonLatToTile,
  MAX_ZOOM,
  type TileFeature,
  type TileKey,
  type TileReader,
  tileBBox,
  tilesAround,
  tilesInBBox,
} from "./tiles";
import {
  ancestorsOf,
  isKind,
  KINDS,
  type WatershedIndex,
  type WatershedRow,
} from "./watershedIndex";

export const ID_VERSION = "v0";

/** Published metadata (data/watersheds/japan/metadata.json) the responses need. */
export type DatasetMeta = {
  source_version: string;
  source_url: string;
  credit: string;
  license: string;
  id_status: string;
  generated_at?: string;
};

/** The PMTiles release the geometry comes from (release.json). */
export type ReleaseInfo = {
  repo: string;
  tag: string;
  asset: string;
  url: string;
};

export type Result = { status: number; body: Record<string, unknown> };

export const NOTES = {
  demo: "v0 の流域 ID はデモ用です。v1 の ID の公開で /v0 ごと廃止します。v0 の ID を KUKAN の流域タグなど後に残るところに使わないでください。",
  urban:
    "流域は地形（J-FlwDir）から計算したものです。都市部では下水道や水路で実際の水の流れが違うことがあります。",
  precision:
    "位置の判定は元の格子（約 30 m）より細かくはなりません。境界から 30 m 以内の点には near_boundary: true を付けます。",
  ids: "ID の文字列から親子・水系・階層を推測しないでください。親子は parent_id・ancestors、第1階層は ancestors の先頭（自分が第1階層ならその流域）、階層の符号は pfafstetter を使います。",
};

export const NEAR_BOUNDARY_M = 30;
export const LEVELS = [1, 2, 3, 4] as const;
export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 100;
/** intersect: at most this many tiles at the chosen zoom, and never below MIN_QUERY_ZOOM (else 413). */
export const INTERSECT_MAX_TILES = 16;
export const MIN_QUERY_ZOOM = 9;
/** geometry: at most this many tiles at the chosen zoom. */
const GEOMETRY_MAX_TILES = 32;
/** geometry: at most this many tiles searched for the box at one zoom. */
const BBOX_MAX_TILES = 64;

const isLevel = (l: number) => (LEVELS as readonly number[]).includes(l);

type Ref = { id: string; name: string | null; level: number };

function ref(r: WatershedRow): Ref {
  return { id: r.id, name: r.name, level: r.level };
}

function summary(r: WatershedRow) {
  return {
    id: r.id,
    name: r.name,
    level: r.level,
    kind: r.kind,
    pfafstetter: r.pfafstetter,
    parent_id: r.parent_id,
    area_km2: r.area_km2,
  };
}

/** Approximate ground size of 0.5 px of a 512 px tile at zoom z and latitude lat (the tiles' simplification). */
function toleranceM(z: number, lat: number): number {
  return Math.round(
    ((40_075_016 * Math.cos((lat * Math.PI) / 180)) / 2 ** z / 512) * 0.5,
  );
}

/** The highest zoom in [minZoom, MAX_ZOOM] whose tiles over `bbox` number at most `maxTiles`, with those tiles. */
function pickZoom(
  bbox: BBox,
  minZoom: number,
  maxTiles: number,
): { zoom: number; keys: TileKey[] } | null {
  for (let z = MAX_ZOOM; z >= minZoom; z--) {
    const keys = tilesInBBox(bbox, z);
    if (keys.length <= maxTiles) return { zoom: z, keys };
  }
  return null;
}

export class WatershedService {
  readonly envelope: Record<string, string>;
  /** NFKC names, parallel to index.rows (search). */
  private readonly names: (string | null)[];
  private readonly countsByLevel: Record<string, number> = {};

  constructor(
    readonly index: WatershedIndex,
    private readonly dataset: DatasetMeta,
    readonly tiles: TileReader,
    private readonly release: ReleaseInfo,
  ) {
    this.envelope = {
      id_version: ID_VERSION,
      id_status: dataset.id_status,
      source_version: dataset.source_version,
      credit: dataset.credit,
      license: dataset.license,
    };
    this.names = index.rows.map((r) => r.name?.normalize("NFKC") ?? null);
    for (const r of index.rows)
      this.countsByLevel[r.level] = (this.countsByLevel[r.level] ?? 0) + 1;
  }

  private ok(body: Record<string, unknown>, status = 200): Result {
    return { status, body: { ...body, ...this.envelope } };
  }

  error(
    status: number,
    error: string,
    extra: Record<string, unknown> = {},
  ): Result {
    return this.ok({ error, ...extra }, status);
  }

  /** An uncaught failure (a PMTiles Range read, mostly) as a result with the envelope — REST and MCP alike. */
  upstreamError(e: unknown): Result {
    console.error(e);
    return this.error(502, "upstream_error", {
      message: e instanceof Error ? e.message : String(e),
    });
  }

  private features(keys: TileKey[]): Promise<TileFeature[]> {
    return Promise.all(keys.map((k) => this.tiles.features(k))).then((t) =>
      t.flat(),
    );
  }

  catalogTags(r: WatershedRow): string[] {
    return [...ancestorsOf(this.index, r).map((a) => a.id), r.id];
  }

  /** 404 / 410 for an id that is not a current watershed, else the row. */
  private lookup(id: string): WatershedRow | Result {
    const row = this.index.byId.get(id);
    if (row) return row;
    const retired = this.index.retired.get(id);
    if (retired)
      return this.error(410, "retired", {
        id,
        retired_at: retired.retired_at,
        ...(retired.successor_id ? { successor_id: retired.successor_id } : {}),
      });
    return this.error(404, "not_found", { id });
  }

  /** The tiles hold IDs the attribute index does not: the PMTiles release and watershed_ids.csv differ. */
  private mismatch(ids: string[]): Result {
    return this.error(500, "data_mismatch", {
      message:
        "タイルの ID が属性の索引にありません（PMTiles と watershed_ids.csv の版が違う）",
      ids,
    });
  }

  /** An indexed watershed is in no tile: also a PMTiles / CSV version mismatch. */
  private notInTiles(id: string): Result {
    return this.error(500, "data_mismatch", {
      message: "タイルにこの流域がありません",
      id,
    });
  }

  meta(): Result {
    const { repo, tag, asset } = this.release;
    return this.ok({
      source_url: this.dataset.source_url,
      generated_at:
        this.dataset.generated_at ?? this.index.rows[0]?.generated_at ?? null,
      release: { repo, tag, asset },
      counts: {
        total: this.index.rows.length,
        by_level: this.countsByLevel,
        retired: this.index.retired.size,
      },
      notes: NOTES,
    });
  }

  get(id: string): Result {
    const row = this.lookup(id);
    if (!("id" in row)) return row;
    return this.ok({
      ...summary(row),
      ancestors: ancestorsOf(this.index, row).map(ref),
      children: (this.index.children.get(row.id) ?? []).map(summary),
      catalog_tags: this.catalogTags(row),
      outlet: row.outlet,
      generated_at: row.generated_at,
    });
  }

  search(params: {
    q?: string;
    level?: number;
    kind?: string;
    limit?: number;
  }): Result {
    const q = (params.q ?? "").normalize("NFKC").trim();
    if (!q)
      return this.error(400, "bad_request", { message: "q（名前）が必要です" });
    if (params.level !== undefined && !isLevel(params.level))
      return this.error(400, "bad_request", {
        message: `level は ${LEVELS.join("・")} のどれかです`,
      });
    if (params.kind !== undefined && !isKind(params.kind))
      return this.error(400, "bad_request", {
        message: `kind は ${KINDS.join("・")} のどれかです`,
      });
    const limit = params.limit ?? SEARCH_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_MAX_LIMIT)
      return this.error(400, "bad_request", {
        message: `limit は 1〜${SEARCH_MAX_LIMIT} です`,
      });
    const hits: { row: WatershedRow; rank: number }[] = [];
    this.index.rows.forEach((row, i) => {
      const name = this.names[i];
      if (!name) return;
      if (params.level !== undefined && row.level !== params.level) return;
      if (params.kind !== undefined && row.kind !== params.kind) return;
      const rank =
        name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2 : -1;
      if (rank >= 0) hits.push({ row, rank });
    });
    hits.sort(
      (a, b) =>
        a.rank - b.rank ||
        a.row.level - b.row.level ||
        b.row.area_km2 - a.row.area_km2,
    );
    return this.ok({
      query: {
        q,
        level: params.level ?? null,
        kind: params.kind ?? null,
        limit,
      },
      total: hits.length,
      results: hits.slice(0, limit).map(({ row, rank }) => ({
        ...summary(row),
        match: (["exact", "prefix", "partial"] as const)[rank],
        ancestors: ancestorsOf(this.index, row).map(ref),
        outlet: row.outlet,
      })),
    });
  }

  async locate(lat: number, lon: number): Promise<Result> {
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      Math.abs(lat) > 85 ||
      Math.abs(lon) > 180
    )
      return this.error(400, "bad_request", {
        message: "lat・lon は数値で指定してください",
      });
    const pt: Pos = [lon, lat];
    const t = lonLatToTile(lon, lat, MAX_ZOOM);
    const hits = (await this.tiles.features(t)).filter((f) =>
      f.polygons.some((p) => pointInPolygon(pt, p)),
    );
    const missing = [
      ...new Set(
        hits
          .map((f) => f.props.watershed_id)
          .filter((id) => !this.index.byId.has(id)),
      ),
    ];
    if (missing.length) return this.mismatch(missing);
    const query = { lat, lon };
    if (hits.length) {
      // Units are simplified one by one, so near a boundary the polygons of
      // different levels can disagree: keep the longest parent→child chain.
      const chain = deepestChain(
        hits.map(
          (f) => this.index.byId.get(f.props.watershed_id) as WatershedRow,
        ),
      );
      const deepest = chain[chain.length - 1];
      const ids = new Set(chain.map((r) => r.id));
      const dist = await this.boundaryDistance(pt, t, ids, hits);
      return this.ok({
        query,
        watersheds: [...ancestorsOf(this.index, deepest), deepest].map(summary),
        catalog_tags: this.catalogTags(deepest),
        near_boundary: chain.length !== hits.length || dist <= NEAR_BOUNDARY_M,
        boundary_distance_m: Number.isFinite(dist) ? Math.round(dist) : null,
        nearest: null,
      });
    }
    const best = await this.nearest(pt);
    const row = best && this.index.byId.get(best.id);
    if (best && !row) return this.mismatch([best.id]);
    const nearest =
      best && row
        ? { watershed: summary(row), distance_m: Math.round(best.d) }
        : null;
    return this.ok({
      query,
      watersheds: [],
      catalog_tags: [],
      near_boundary: nearest !== null && nearest.distance_m <= NEAR_BOUNDARY_M,
      boundary_distance_m: nearest?.distance_m ?? null,
      nearest,
    });
  }

  /**
   * Distance from `pt` to the boundary of the units `ids`. A tile drops the
   * boundary lying in its buffer, so when the tile edge is closer than what
   * was found, the neighbouring tiles within that distance are read too.
   */
  private async boundaryDistance(
    pt: Pos,
    tile: TileKey,
    ids: Set<string>,
    features: TileFeature[],
  ): Promise<number> {
    const minDist = (fs: TileFeature[], d0: number) => {
      let d = d0;
      for (const f of fs) {
        if (!ids.has(f.props.watershed_id)) continue;
        for (const [a, b] of f.boundary)
          d = Math.min(d, segmentDistanceM(pt, a, b));
      }
      return d;
    };
    const d = minDist(features, Number.POSITIVE_INFINITY);
    const { kx, ky } = metresPerDegree(pt[1]);
    const near = tilesAround(tile).filter((k) => {
      if (k.x === tile.x && k.y === tile.y) return false;
      const [w, s, e, n] = tileBBox(k);
      const gx = Math.max(w - pt[0], 0, pt[0] - e) * kx;
      const gy = Math.max(s - pt[1], 0, pt[1] - n) * ky;
      return Math.hypot(gx, gy) < d;
    });
    return near.length ? minDist(await this.features(near), d) : d;
  }

  /** The closest level-1 watershed to a point outside every watershed (searching 3×3 tiles, zooming out). */
  private async nearest(pt: Pos): Promise<{ id: string; d: number } | null> {
    for (const z of [12, 10, 8, 6]) {
      const c = lonLatToTile(pt[0], pt[1], z);
      let best: { id: string; d: number } | null = null;
      for (const f of await this.features(tilesAround(c))) {
        if (f.props.level !== 1) continue;
        for (const [a, b] of f.boundary) {
          const d = segmentDistanceM(pt, a, b);
          if (!best || d < best.d) best = { id: f.props.watershed_id, d };
        }
      }
      // Within one tile width, nothing outside the 3×3 window can be closer.
      const [w, , e] = tileBBox(c);
      const tileWidthM = (e - w) * metresPerDegree(pt[1]).kx;
      if (best && (best.d <= tileWidthM || z === 6)) return best;
    }
    return null;
  }

  async intersect(geojson: unknown, level: number): Promise<Result> {
    if (!isLevel(level))
      return this.error(400, "bad_request", {
        message: `level は ${LEVELS.join("・")} のどれかです`,
      });
    let shapes: ReturnType<typeof toShapes>;
    try {
      shapes = toShapes(geojson);
    } catch (e) {
      if (e instanceof GeometryError)
        return this.error(400, "bad_request", { message: e.message });
      throw e;
    }
    const bbox = shapesBBox(shapes);
    const minZoom = Math.max(LEVEL_MINZOOM[level], MIN_QUERY_ZOOM);
    const picked = pickZoom(bbox, minZoom, INTERSECT_MAX_TILES);
    if (!picked)
      return this.error(413, "too_large", {
        message: `範囲が広すぎます（z${minZoom} で ${INTERSECT_MAX_TILES} タイルまで）。範囲を分けるか、GeoParquet を直接使ってください`,
        bbox,
      });
    const ids = new Set<string>();
    for (const f of await this.features(picked.keys)) {
      if (
        f.props.level !== level ||
        ids.has(f.props.watershed_id) ||
        !bboxesOverlap(f.bbox, bbox)
      )
        continue;
      if (f.polygons.some((p) => shapesIntersectPolygon(shapes, p)))
        ids.add(f.props.watershed_id);
    }
    const missing = [...ids].filter((id) => !this.index.byId.has(id));
    if (missing.length) return this.mismatch(missing);
    const rows = [...ids]
      .sort()
      .map((id) => this.index.byId.get(id) as WatershedRow);
    const tags = new Set(rows.flatMap((r) => this.catalogTags(r)));
    return this.ok({
      level,
      bbox,
      zoom: picked.zoom,
      tolerance_m: toleranceM(picked.zoom, (bbox[1] + bbox[3]) / 2),
      watersheds: rows.map((r) => ({
        ...summary(r),
        ancestors: ancestorsOf(this.index, r).map(ref),
      })),
      catalog_tags: [...tags].sort(),
    });
  }

  /** The polygon of one watershed as a GeoJSON Feature, stitched from the tiles. */
  async geometry(id: string, simplifyM?: number): Promise<Result> {
    if (
      simplifyM !== undefined &&
      (!Number.isFinite(simplifyM) || simplifyM < 0)
    )
      return this.error(400, "bad_request", {
        message: "simplify は 0 以上の数（メートル）です",
      });
    const row = this.lookup(id);
    if (!("id" in row)) return row;
    const found = await this.findBBox(row);
    if (!found) return this.notInTiles(id);
    // The box comes from geometry simplified at found.zoom: pad it by a few
    // tolerances so the finer tiles cover the true outline.
    const lat0 = (found.bbox[1] + found.bbox[3]) / 2;
    const { kx, ky } = metresPerDegree(lat0);
    const pad = 4 * toleranceM(found.zoom, lat0);
    const bbox: BBox = [
      found.bbox[0] - pad / kx,
      found.bbox[1] - pad / ky,
      found.bbox[2] + pad / kx,
      found.bbox[3] + pad / ky,
    ];
    const { zoom, keys } = pickZoom(
      bbox,
      found.zoom + 1,
      GEOMETRY_MAX_TILES,
    ) ?? {
      zoom: found.zoom,
      keys: tilesInBBox(bbox, found.zoom),
    };
    // Each tile's pieces carry its buffer: clip to the tile before the union.
    const pieces = (
      await Promise.all(
        keys.map(async (k) => {
          const [w, s, e, n] = tileBBox(k);
          const rect: Polygon = [
            [
              [w, s],
              [e, s],
              [e, n],
              [w, n],
              [w, s],
            ],
          ];
          return (await this.tiles.features(k))
            .filter((f) => f.props.watershed_id === row.id)
            .flatMap((f) =>
              f.polygons.map((p) => polygonClipping.intersection(p, rect)),
            );
        }),
      )
    )
      .flat()
      .filter((p) => p.length);
    const [first, ...rest] = pieces;
    if (!first) return this.notInTiles(id);
    let multi: Polygon[] = polygonClipping.union(first, ...rest);
    let tolerance = toleranceM(zoom, lat0);
    if (simplifyM) {
      const simplified = simplifyMulti(multi, simplifyM);
      // Too coarse a tolerance collapses everything: keep the tile geometry.
      if (simplified.length) {
        multi = simplified;
        tolerance = Math.max(tolerance, simplifyM);
      }
    }
    return this.ok({
      type: "Feature",
      id: row.id,
      bbox: polygonsBBox(multi),
      geometry: { type: "MultiPolygon", coordinates: multi },
      properties: { ...summary(row), zoom, tolerance_m: tolerance },
    });
  }

  /**
   * Bounding box of a watershed from the coarsest tiles that hold it: its
   * level's min zoom, or deeper when it is too small to survive there.
   */
  private async findBBox(
    row: WatershedRow,
  ): Promise<{ bbox: BBox; zoom: number } | null> {
    for (let z = LEVEL_MINZOOM[row.level]; z <= MAX_ZOOM; z++) {
      const bbox = await this.bboxAt(row, z);
      if (bbox) return { bbox, zoom: z };
    }
    return null;
  }

  /** Flood-fill from the outlet's 3×3 tiles to every tile the unit reaches, one wave of reads at a time. */
  private async bboxAt(row: WatershedRow, z: number): Promise<BBox | null> {
    const n = 2 ** z;
    const seen = new Set<string>();
    let wave = tilesAround(lonLatToTile(row.outlet.lon, row.outlet.lat, z));
    let bbox: BBox | null = null;
    while (wave.length && seen.size < BBOX_MAX_TILES) {
      wave = wave.filter((k) => {
        const key = `${k.x}/${k.y}`;
        if (seen.has(key) || k.x < 0 || k.y < 0 || k.x >= n || k.y >= n)
          return false;
        seen.add(key);
        return true;
      });
      const next: TileKey[] = [];
      const tiles = await Promise.all(wave.map((k) => this.tiles.features(k)));
      tiles.forEach((features, i) => {
        const k = wave[i];
        const tb = tileBBox(k);
        for (const f of features) {
          if (f.props.watershed_id !== row.id) continue;
          const clipped = intersectBBox(f.bbox, tb);
          bbox = bbox ? unionBBox(bbox, clipped) : clipped;
          if (f.bbox[0] < tb[0]) next.push({ z, x: k.x - 1, y: k.y });
          if (f.bbox[2] > tb[2]) next.push({ z, x: k.x + 1, y: k.y });
          if (f.bbox[3] > tb[3]) next.push({ z, x: k.x, y: k.y - 1 });
          if (f.bbox[1] < tb[1]) next.push({ z, x: k.x, y: k.y + 1 });
        }
      });
      wave = next;
    }
    return bbox;
  }
}

/** The longest parent→child chain among `rows`; ties go to the shallower root, then the first. */
export function deepestChain(rows: WatershedRow[]): WatershedRow[] {
  const ids = new Set(rows.map((r) => r.id));
  const extend = (r: WatershedRow): WatershedRow[] => {
    let best: WatershedRow[] = [];
    for (const c of rows)
      if (c.parent_id === r.id) {
        const sub = extend(c);
        if (sub.length > best.length) best = sub;
      }
    return [r, ...best];
  };
  let best: WatershedRow[] = [];
  const roots = rows
    .filter((r) => !r.parent_id || !ids.has(r.parent_id))
    .sort((a, b) => a.level - b.level);
  for (const r of roots) {
    const chain = extend(r);
    if (chain.length > best.length) best = chain;
  }
  return best;
}

/** Douglas–Peucker per ring, tolerance in metres; rings that collapse are dropped. */
export function simplifyMulti(polygons: Polygon[], tolM: number): Polygon[] {
  const out: Polygon[] = [];
  for (const [outer, ...holes] of polygons) {
    const o = simplifyRing(outer, tolM);
    if (o.length < 4) continue;
    out.push([
      o,
      ...holes.map((h) => simplifyRing(h, tolM)).filter((h) => h.length >= 4),
    ]);
  }
  return out;
}

function simplifyRing(ring: Ring, tol: number): Ring {
  if (ring.length <= 4) return ring;
  const keep = new Uint8Array(ring.length);
  keep[0] = keep[ring.length - 1] = 1;
  const stack: [number, number][] = [[0, ring.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop() as [number, number];
    let maxD = -1;
    let idx = -1;
    for (let k = i + 1; k < j; k++) {
      const d = segmentDistanceM(ring[k], ring[i], ring[j]);
      if (d > maxD) {
        maxD = d;
        idx = k;
      }
    }
    if (idx >= 0 && maxD > tol) {
      keep[idx] = 1;
      stack.push([i, idx], [idx, j]);
    }
  }
  return ring.filter((_, k) => keep[k]);
}
