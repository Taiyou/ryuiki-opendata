import { attributionFor } from "./decorate";

/** The parts of a PMTiles header the viewer uses (pmtiles' `Header`). */
export type PmtilesHeader = {
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
  minZoom: number;
};

export type PmtilesInfo = {
  /** Vector layer to draw (the first one in the metadata). */
  sourceLayer: string;
  /** Levels present, ascending (from `level_minzoom`). Empty when unknown. */
  levels: number[];
  /** Levels the tiles drop below some zoom (above the archive's min zoom): level → zoom it appears at. */
  levelFromZoom: Record<number, number>;
  /** Escaped attribution HTML from `credit` / `license` / `source_url`. */
  attribution: string | undefined;
  bounds: [number, number, number, number];
};

/**
 * What the viewer needs from a PMTiles archive. The metadata is what our
 * pipeline writes (credit, license, source_url, level_minzoom, vector_layers);
 * its prebuilt `attribution` HTML is ignored in favour of attributionFor, which
 * escapes everything.
 */
export function pmtilesInfo(
  header: PmtilesHeader,
  metadata: unknown,
): PmtilesInfo {
  const meta = (
    typeof metadata === "object" && metadata !== null ? metadata : {}
  ) as Record<string, unknown>;
  const layers = Array.isArray(meta.vector_layers) ? meta.vector_layers : [];
  const sourceLayer = (layers[0] as { id?: unknown } | undefined)?.id;
  if (typeof sourceLayer !== "string")
    throw new Error("PMTiles のメタデータに vector_layers がありません");
  const levels: number[] = [];
  const levelFromZoom: Record<number, number> = {};
  if (typeof meta.level_minzoom === "object" && meta.level_minzoom !== null) {
    for (const [k, v] of Object.entries(meta.level_minzoom)) {
      const level = Number(k);
      if (!Number.isInteger(level) || typeof v !== "number") continue;
      levels.push(level);
      if (v > header.minZoom) levelFromZoom[level] = v;
    }
  }
  return {
    sourceLayer,
    levels: levels.sort((a, b) => a - b),
    levelFromZoom,
    attribution: attributionFor({ metadata: meta }),
    bounds: [header.minLon, header.minLat, header.maxLon, header.maxLat],
  };
}

export const isPmtiles = (id: string) => id.endsWith(".pmtiles");
