/**
 * What the factory serves without KUKAN: the guide and the authoritative
 * watershed polygon. Watershed attributes and the ID rules come from
 * watershed-api's WatershedService, so both servers answer the same way.
 */

import type {
  ReleaseInfo,
  Result,
  WatershedService,
} from "@ryuiki/watershed-api/src/service";
import type { Feature } from "geojson";
import type { GeometryReader } from "./geometry";
import { guideText } from "./guide";
import type { KukanConfig } from "./writer";

export const SERVER_NAME = "ryuiki-catalog-factory";
export const SERVER_VERSION = "0.1.0";

/** The released GeoParquet the polygons are read from. */
export type ParquetRelease = Pick<ReleaseInfo, "tag" | "asset" | "url">;

export class Factory {
  constructor(
    readonly watersheds: WatershedService,
    private readonly geometry: GeometryReader,
    readonly parquet: ParquetRelease,
    /** Where drafts are written; null when this deploy has no KUKAN configured. */
    readonly kukan: KukanConfig | null = null,
  ) {}

  /** Value for the `clip_geometry` extra: which polygons a clip used. */
  get clipVersion(): string {
    return `${this.parquet.tag}/${this.parquet.asset}`;
  }

  /** Credit for the watershed polygon, to add to `credit` when clipping. */
  get clipCredit(): string {
    return `流域ポリゴン：流域オープンデータ（${this.clipVersion}、${this.watersheds.envelope.license}）。${this.watersheds.envelope.credit}`;
  }

  /** Fields an agent copies into extras; the tool and the GeoJSON share them. */
  private get clipFields() {
    return {
      simplified: false,
      clip_geometry: this.clipVersion,
      clip_credit: this.clipCredit,
      clip_source_url: this.parquet.url,
    };
  }

  guide(): string {
    return guideText({
      clipVersion: this.clipVersion,
      clipCredit: this.clipCredit,
    });
  }

  /** `get_watershed_geometry`: where to fetch the polygon, not the polygon itself. */
  geometryInfo(id: string, origin: string): Result {
    const r = this.watersheds.get(id);
    if (r.status !== 200) return r;
    return {
      status: 200,
      body: {
        ...r.body,
        geojson_url: `${origin}/geometry/${encodeURIComponent(id)}.geojson`,
        geoparquet: {
          url: this.parquet.url,
          filter: { watershed_id: id },
          note: "全国の流域。列 geometry は WKB（GeoParquet 1.1）、bbox で範囲を絞れる",
        },
        crs: "EPSG:4326",
        ...this.clipFields,
      },
    };
  }

  /** The polygon as a GeoJSON Feature, exactly as in the release. */
  async geometryFeature(
    id: string,
  ): Promise<Result | { status: 200; feature: Feature }> {
    const unit = this.watersheds.index.byId.get(id);
    if (!unit) return this.watersheds.get(id); // not_found or retired
    const row = await this.geometry.read(id, unit.outlet);
    if (!row)
      return this.watersheds.error(500, "data_mismatch", {
        id,
        message: `${this.clipVersion} に ${id} が無い。流域の CSV とリリースの版が食い違っている`,
      });
    return {
      status: 200,
      feature: {
        type: "Feature",
        id,
        bbox: [row.bbox.xmin, row.bbox.ymin, row.bbox.xmax, row.bbox.ymax],
        geometry: row.geometry,
        properties: {
          watershed_id: id,
          name: unit.name,
          level: unit.level,
          kind: unit.kind,
          parent_id: unit.parent_id,
          area_km2: row.area_km2,
          ...this.clipFields,
          source_url: this.watersheds.meta().body.source_url,
          ...this.watersheds.envelope,
        },
      },
    };
  }
}
