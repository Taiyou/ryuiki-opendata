/**
 * A tiny PMTiles archive built in memory for tests: a few rectangles with
 * real watershed IDs, encoded as MVT (layer `watersheds`) at every zoom where
 * their level appears, the way generate-watershed-polygon writes them.
 */

import fs from "node:fs";
import { gzipSync } from "node:zlib";
import { PbfWriter as Pbf } from "pbf";
import type { Source } from "pmtiles";
import { zxyToTileId } from "pmtiles";
import type { Pos } from "../src/geo";
import { type DatasetMeta, WatershedService } from "../src/service";
import {
  LEVEL_MINZOOM,
  MAX_ZOOM,
  PMTilesReader,
  tilesInBBox,
} from "../src/tiles";
import { buildIndex } from "../src/watershedIndex";

/** `minzoom`: absent below it (a unit too small to survive the coarser tiles). */
export type FixtureFeature = {
  id: string;
  level: number;
  ring: Pos[];
  minzoom?: number;
  /** Ring used below z10 instead of `ring` (an outline simplified inwards at coarse zooms). */
  coarse?: Pos[];
};

/** Axis-aligned rectangle ring (lon/lat), closed. */
export function rect(w: number, s: number, e: number, n: number): Pos[] {
  return [
    [w, s],
    [e, s],
    [e, n],
    [w, n],
    [w, s],
  ];
}

/** 相模湖 (35.61, 139.19) lies in 830307 ⊃ 830307-5 ⊃ 830307-52; 140013 (境川) is a separate system to the south-east. */
export const FEATURES: FixtureFeature[] = [
  { id: "830307", level: 1, ring: rect(139.1, 35.55, 139.3, 35.68) },
  { id: "830307-4", level: 2, ring: rect(139.1, 35.55, 139.15, 35.68) },
  { id: "830307-5", level: 2, ring: rect(139.15, 35.58, 139.25, 35.65) },
  { id: "830307-52", level: 3, ring: rect(139.17, 35.6, 139.21, 35.63) },
  { id: "140013", level: 1, ring: rect(139.45, 35.3, 139.52, 35.4) },
  { id: "140013-5", level: 2, ring: rect(139.45, 35.35, 139.52, 35.4) },
];

const EXTENT = 4096;

function zigzag(n: number) {
  return (n << 1) ^ (n >> 31);
}

function encodeTile(
  features: FixtureFeature[],
  z: number,
  x: number,
  y: number,
): Uint8Array {
  const n = 2 ** z;
  const toTile = ([lon, lat]: Pos): [number, number] => {
    const px = ((lon + 180) / 360) * n - x;
    const r = (lat * Math.PI) / 180;
    const py =
      ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n - y;
    return [Math.round(px * EXTENT), Math.round(py * EXTENT)];
  };
  const keys = ["watershed_id", "level"];
  const values: (string | number)[] = [];
  const valueIndex = (v: string | number) => {
    let i = values.indexOf(v);
    if (i < 0) i = values.push(v) - 1;
    return i;
  };
  const encoded = features.map((f) => {
    const pts = f.ring.slice(0, -1).map(toTile);
    const geom: number[] = [];
    let cx = 0;
    let cy = 0;
    pts.forEach(([px, py], i) => {
      if (i === 0) geom.push((1 & 7) | (1 << 3));
      if (i === 1) geom.push((2 & 7) | ((pts.length - 1) << 3));
      geom.push(zigzag(px - cx), zigzag(py - cy));
      cx = px;
      cy = py;
    });
    geom.push(7 | (1 << 3));
    return { tags: [0, valueIndex(f.id), 1, valueIndex(f.level)], geom };
  });
  const pbf = new Pbf();
  pbf.writeMessage(
    3,
    (_: unknown, p: Pbf) => {
      p.writeVarintField(15, 2);
      p.writeStringField(1, "watersheds");
      for (const f of encoded)
        p.writeMessage(
          2,
          (_: unknown, q: Pbf) => {
            q.writePackedVarint(2, f.tags);
            q.writeVarintField(3, 3);
            q.writePackedVarint(4, f.geom);
          },
          null,
        );
      for (const k of keys) p.writeStringField(3, k);
      for (const v of values)
        p.writeMessage(
          4,
          (_: unknown, q: Pbf) => {
            if (typeof v === "string") q.writeStringField(1, v);
            else q.writeSVarintField(6, v);
          },
          null,
        );
      p.writeVarintField(5, EXTENT);
    },
    null,
  );
  return pbf.finish();
}

function varints(values: number[]): number[] {
  const out: number[] = [];
  for (let v of values) {
    while (v >= 0x80) {
      out.push((v % 0x80) | 0x80);
      v = Math.floor(v / 0x80);
    }
    out.push(v);
  }
  return out;
}

/** PMTiles v3, uncompressed, single root directory. */
export function buildPMTiles(
  features: FixtureFeature[] = FEATURES,
): Uint8Array {
  const tiles: { id: number; data: Uint8Array }[] = [];
  for (let z = 4; z <= MAX_ZOOM; z++) {
    const byTile = new Map<string, FixtureFeature[]>();
    for (const f0 of features) {
      const f = z < 10 && f0.coarse ? { ...f0, ring: f0.coarse } : f0;
      if (z < Math.max(LEVEL_MINZOOM[f.level], f.minzoom ?? 0)) continue;
      const xs = f.ring.map((p) => p[0]);
      const ys = f.ring.map((p) => p[1]);
      for (const t of tilesInBBox(
        [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
        z,
      )) {
        const k = `${t.x}/${t.y}`;
        byTile.set(k, [...(byTile.get(k) ?? []), f]);
      }
    }
    for (const [k, fs_] of byTile) {
      const [x, y] = k.split("/").map(Number);
      tiles.push({
        id: zxyToTileId(z, x, y),
        data: gzipSync(encodeTile(fs_, z, x, y)),
      });
    }
  }
  tiles.sort((a, b) => a.id - b.id);
  const offsets: number[] = [];
  let off = 0;
  for (const t of tiles) {
    offsets.push(off);
    off += t.data.length;
  }
  const dir = Uint8Array.from([
    ...varints([tiles.length]),
    ...varints(tiles.map((t, i) => t.id - (i ? tiles[i - 1].id : 0))),
    ...varints(tiles.map(() => 1)),
    ...varints(tiles.map((t) => t.data.length)),
    ...varints(tiles.map((_, i) => (i > 0 ? 0 : offsets[i] + 1))),
  ]);
  const metadata = new TextEncoder().encode("{}");
  const header = new DataView(new ArrayBuffer(127));
  const bytes = new Uint8Array(header.buffer);
  bytes.set(new TextEncoder().encode("PMTiles"), 0);
  bytes[7] = 3;
  const u64 = (pos: number, v: number) =>
    header.setBigUint64(pos, BigInt(v), true);
  const rootOff = 127;
  const metaOff = rootOff + dir.length;
  const dataOff = metaOff + metadata.length;
  u64(8, rootOff);
  u64(16, dir.length);
  u64(24, metaOff);
  u64(32, metadata.length);
  u64(40, dataOff);
  u64(48, 0);
  u64(56, dataOff);
  u64(64, off);
  u64(72, tiles.length);
  u64(80, tiles.length);
  u64(88, tiles.length);
  bytes[96] = 1; // clustered
  bytes[97] = 1; // internal compression: none
  bytes[98] = 2; // tile compression: gzip (as published)
  bytes[99] = 1; // MVT
  bytes[100] = 4;
  bytes[101] = MAX_ZOOM;
  header.setInt32(102, 122 * 1e7, true);
  header.setInt32(106, 20 * 1e7, true);
  header.setInt32(110, 154 * 1e7, true);
  header.setInt32(114, 46 * 1e7, true);
  bytes[118] = 8;
  header.setInt32(119, 139 * 1e7, true);
  header.setInt32(123, 35 * 1e7, true);
  const out = new Uint8Array(dataOff + off);
  out.set(bytes, 0);
  out.set(dir, rootOff);
  out.set(metadata, metaOff);
  tiles.forEach((t, i) => {
    out.set(t.data, dataOff + offsets[i]);
  });
  return out;
}

export class MemorySource implements Source {
  constructor(private data: Uint8Array) {}
  getKey() {
    return "memory";
  }
  async getBytes(offset: number, length: number) {
    return {
      data: this.data.slice(offset, offset + length).buffer as ArrayBuffer,
    };
  }
}

const DATA = new URL("../../../data/watersheds/japan/", import.meta.url);

export const RETIRED_CSV =
  "watershed_id,parent_id,level,kind,area_km2,outlet_lon,outlet_lat,retired_at\n0000001,,1,basin,1.0,139.2,35.5,2026-12-01\n";

/** The service over the published attribute files and the fixture archive. */
export function fixtureService(
  retiredCsv = RETIRED_CSV,
  features: FixtureFeature[] = FEATURES,
): WatershedService {
  const index = buildIndex(
    fs.readFileSync(new URL("watershed_ids.csv", DATA), "utf8"),
    retiredCsv,
  );
  const meta = JSON.parse(
    fs.readFileSync(new URL("metadata.json", DATA), "utf8"),
  ) as DatasetMeta;
  return new WatershedService(
    index,
    meta,
    new PMTilesReader(new MemorySource(buildPMTiles(features))),
    {
      repo: "test/repo",
      tag: "fixture",
      asset: "watersheds.pmtiles",
      url: "memory:",
    },
  );
}
