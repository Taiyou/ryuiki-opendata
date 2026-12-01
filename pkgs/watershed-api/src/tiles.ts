/**
 * Reading watershed polygons from the published `watersheds.pmtiles`
 * (layer `watersheds`, z4–z12; a level enters at LEVEL_MINZOOM, z12 holds
 * every level). Only the tiles a query needs are read, with HTTP Range.
 */

import type { FileHandle } from "node:fs/promises";
import { open } from "node:fs/promises";
import { classifyRings, VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { PMTiles, type Source } from "pmtiles";
import { type BBox, type Polygon, type Pos, polygonsBBox } from "./geo";

const LAYER = "watersheds";
export const MAX_ZOOM = 12;
/** Zoom from which each level is in the tiles (generate-watershed-polygon `LEVEL_MINZOOM`). */
export const LEVEL_MINZOOM: Record<number, number> = { 1: 4, 2: 6, 3: 7, 4: 8 };

export type TileFeature = {
  props: { watershed_id: string; level: number };
  /** Lon/lat, including the tile buffer. */
  polygons: Polygon[];
  bbox: BBox;
  /** Boundary segments that lie (at least partly) inside the tile: excludes the clip edges in the tile buffer. */
  boundary: [Pos, Pos][];
};

export type TileKey = { z: number; x: number; y: number };

export interface TileReader {
  /** Decoded watershed features of one tile ([] for a tile not in the archive). */
  features(key: TileKey): Promise<TileFeature[]>;
}

/** Lon/lat of a point given in tile units (fx, fy ∈ [0, 1] inside tile x, y). */
function tileToLonLat(
  z: number,
  x: number,
  y: number,
  fx: number,
  fy: number,
): Pos {
  const n = 2 ** z;
  const lon = ((x + fx) / n) * 360 - 180;
  const lat =
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + fy)) / n))) * 180) / Math.PI;
  return [lon, lat];
}

export function lonLatToTile(lon: number, lat: number, z: number): TileKey {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const r = (lat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n,
  );
  return {
    z,
    x: Math.min(n - 1, Math.max(0, x)),
    y: Math.min(n - 1, Math.max(0, y)),
  };
}

/** Tiles at zoom `z` covering the lon/lat box. */
export function tilesInBBox([w, s, e, n]: BBox, z: number): TileKey[] {
  const a = lonLatToTile(w, n, z);
  const b = lonLatToTile(e, s, z);
  const out: TileKey[] = [];
  for (let x = a.x; x <= b.x; x++)
    for (let y = a.y; y <= b.y; y++) out.push({ z, x, y });
  return out;
}

/** The tile and its (up to) 8 neighbours that exist at its zoom. */
export function tilesAround({ z, x, y }: TileKey): TileKey[] {
  const n = 2 ** z;
  const out: TileKey[] = [];
  for (let dx = -1; dx <= 1; dx++)
    for (let dy = -1; dy <= 1; dy++)
      if (x + dx >= 0 && y + dy >= 0 && x + dx < n && y + dy < n)
        out.push({ z, x: x + dx, y: y + dy });
  return out;
}

/** The lon/lat box of a tile. */
export function tileBBox({ z, x, y }: TileKey): BBox {
  const [w, n] = tileToLonLat(z, x, y, 0, 0);
  const [e, s] = tileToLonLat(z, x, y, 1, 1);
  return [w, s, e, n];
}

/** Decode the `watersheds` layer of an MVT tile into lon/lat polygons. */
function decodeTile(data: Uint8Array, { z, x, y }: TileKey): TileFeature[] {
  const layer = new VectorTile(new PbfReader(data)).layers[LAYER];
  if (!layer) return [];
  const extent = layer.extent;
  const out: TileFeature[] = [];
  for (let i = 0; i < layer.length; i++) {
    const f = layer.feature(i);
    if (f.type !== 3) continue;
    const id = f.properties.watershed_id;
    const level = Number(f.properties.level);
    if (typeof id !== "string" || !Number.isInteger(level)) continue;
    const rings = f.loadGeometry();
    // Convert each vertex once; classifyRings keeps the same Point objects.
    const lonLat = new Map<object, Pos>();
    for (const ring of rings)
      for (const p of ring)
        lonLat.set(p, tileToLonLat(z, x, y, p.x / extent, p.y / extent));
    const boundary: [Pos, Pos][] = [];
    for (const ring of rings) {
      for (let k = 1; k < ring.length; k++) {
        const a = ring[k - 1];
        const b = ring[k];
        const outside =
          (a.x <= 0 && b.x <= 0) ||
          (a.x >= extent && b.x >= extent) ||
          (a.y <= 0 && b.y <= 0) ||
          (a.y >= extent && b.y >= extent);
        if (!outside)
          boundary.push([lonLat.get(a) as Pos, lonLat.get(b) as Pos]);
      }
    }
    const polygons = classifyRings(rings).map((poly) =>
      poly.map((ring) => ring.map((p) => lonLat.get(p) as Pos)),
    );
    out.push({
      props: { watershed_id: id, level },
      polygons,
      bbox: polygonsBBox(polygons),
      boundary,
    });
  }
  return out;
}

/** A PMTiles archive as a TileReader, with an LRU cache of decoded tiles. */
export class PMTilesReader implements TileReader {
  private archive: PMTiles;
  private cache = new Map<string, Promise<TileFeature[]>>();
  constructor(
    source: Source | string,
    private cacheSize = 256,
  ) {
    this.archive = new PMTiles(source);
  }

  features(key: TileKey): Promise<TileFeature[]> {
    const { z, x, y } = key;
    const k = `${z}/${x}/${y}`;
    let hit = this.cache.get(k);
    if (hit) {
      this.cache.delete(k); // move to the most recent end
    } else {
      hit = this.archive
        .getZxy(z, x, y)
        .then((r) => (r ? decodeTile(new Uint8Array(r.data), key) : []));
      hit.catch(() => this.cache.delete(k));
      if (this.cache.size >= this.cacheSize) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
    }
    this.cache.set(k, hit);
    return hit;
  }
}

/** A local PMTiles file (stdio server, smoke tests); one handle, opened on first read. */
export class NodeFileSource implements Source {
  private handle?: Promise<FileHandle>;
  constructor(private path: string) {}
  getKey() {
    return this.path;
  }
  async getBytes(offset: number, length: number) {
    this.handle ??= open(this.path, "r");
    const buf = new Uint8Array(length);
    const { bytesRead } = await (await this.handle).read(
      buf,
      0,
      length,
      offset,
    );
    return { data: buf.buffer.slice(0, bytesRead) as ArrayBuffer };
  }
}
