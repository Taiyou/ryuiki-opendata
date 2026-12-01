/**
 * The authoritative watershed polygon, read from the released
 * `watersheds.parquet` (GeoParquet 1.1, not simplified) by HTTP Range.
 *
 * The release is sorted spatially, not by ID, so the row group is found from
 * the unit's outlet (from `watershed_ids.csv`): the outlet cell lies inside the
 * unit, so the unit's row group is one whose bbox statistics contain it. Only
 * those row groups' `watershed_id` chunks are read, then the one row.
 */

import type { MultiPolygon, Polygon } from "geojson";
import {
  type AsyncBuffer,
  type FileMetaData,
  parquetMetadataAsync,
  parquetReadObjects,
} from "hyparquet";
import { compressors } from "hyparquet-compressors";

/** Earth radius used by pyflwdir's `cellarea`, which computed `area_km2`. */
const EARTH_RADIUS_M = 6371000;

export type ParquetRow = {
  watershed_id: string;
  area_km2: number;
  geometry: Polygon | MultiPolygon;
  bbox: { xmin: number; ymin: number; xmax: number; ymax: number };
};

type RowGroupSpan = {
  rowStart: number;
  rowEnd: number;
  bbox: [number, number, number, number];
};

type Opened = {
  file: AsyncBuffer;
  metadata: FileMetaData;
  spans: RowGroupSpan[];
};

export class GeometryReader {
  #opened?: Promise<Opened>;

  /** `open` is called on the first read (a URL source sends a HEAD), and again after a failure. */
  constructor(private readonly open: () => Promise<AsyncBuffer>) {}

  #ready(): Promise<Opened> {
    this.#opened ??= (async () => {
      const file = await this.open();
      const metadata = await parquetMetadataAsync(file);
      return { file, metadata, spans: rowGroupSpans(metadata) };
    })().catch((e) => {
      this.#opened = undefined; // don't cache a failed open on a warm instance
      throw e;
    });
    return this.#opened;
  }

  /** The row of `id`, or null if no row group near `outlet` holds it. */
  async read(
    id: string,
    outlet: { lon: number; lat: number },
  ): Promise<ParquetRow | null> {
    const { file, metadata, spans } = await this.#ready();
    const candidates = spans.filter(({ bbox: [xmin, ymin, xmax, ymax] }) => {
      const { lon, lat } = outlet;
      return lon >= xmin && lon <= xmax && lat >= ymin && lat <= ymax;
    });
    // Neighbouring row groups overlap: read their ID chunks at once.
    const found = await Promise.all(
      candidates.map(async (g) => {
        const ids = await parquetReadObjects({
          file,
          metadata,
          columns: ["watershed_id"],
          rowStart: g.rowStart,
          rowEnd: g.rowEnd,
          compressors,
        });
        const k = ids.findIndex((r) => r.watershed_id === id);
        return k < 0 ? null : g.rowStart + k;
      }),
    );
    const at = found.find((k) => k !== null);
    if (at === undefined || at === null) return null;
    const [row] = await parquetReadObjects({
      file,
      metadata,
      columns: ["area_km2", "geometry", "bbox"],
      rowStart: at,
      rowEnd: at + 1,
      compressors,
    });
    // Without the GeoParquet `geo` metadata hyparquet returns raw WKB.
    if (typeof row.geometry?.type !== "string")
      throw new Error(`${id}: geometry is not GeoParquet (no geo metadata?)`);
    return { ...row, watershed_id: id } as ParquetRow;
  }
}

/** Row ranges and bbox statistics (from the `bbox` covering column) of every row group. */
export function rowGroupSpans(metadata: FileMetaData): RowGroupSpan[] {
  let rowStart = 0;
  return metadata.row_groups.map((rg) => {
    const stat = (name: string, which: "min_value" | "max_value") => {
      const c = rg.columns.find(
        (c) => c.meta_data?.path_in_schema.join(".") === `bbox.${name}`,
      );
      const v = c?.meta_data?.statistics?.[which];
      // No statistics: never skip this row group.
      if (typeof v !== "number")
        return which === "min_value" ? -Infinity : Infinity;
      return v;
    };
    const span: RowGroupSpan = {
      rowStart,
      rowEnd: rowStart + Number(rg.num_rows),
      bbox: [
        stat("xmin", "min_value"),
        stat("ymin", "min_value"),
        stat("xmax", "max_value"),
        stat("ymax", "max_value"),
      ],
    };
    rowStart = span.rowEnd;
    return span;
  });
}

/**
 * Area in km² on the sphere pyflwdir uses. Exact for outlines made of
 * meridians and parallels (grid-cell edges), so it equals `area_km2` up to
 * its rounding: Σ R²·Δλ·sin φ over the edges.
 */
export function areaKm2(geometry: Polygon | MultiPolygon): number {
  const polygons =
    geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  let total = 0;
  for (const rings of polygons)
    rings.forEach((ring, i) => {
      const a = Math.abs(ringArea(ring));
      total += i === 0 ? a : -a;
    });
  return (total * EARTH_RADIUS_M ** 2) / 1e6;
}

function ringArea(ring: number[][]): number {
  let sum = 0;
  for (let i = 0; i + 1 < ring.length; i++) {
    const [lon1, lat1] = ring[i];
    const [lon2, lat2] = ring[i + 1];
    const rad = Math.PI / 180;
    sum +=
      (lon2 - lon1) * rad * ((Math.sin(lat1 * rad) + Math.sin(lat2 * rad)) / 2);
  }
  return sum;
}
