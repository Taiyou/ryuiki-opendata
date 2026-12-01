/**
 * Builds the WatershedService.
 *
 * - Attributes: `watershed_ids.csv`, `retired_ids.csv`, `metadata.json` of
 *   `data/watersheds/japan/` — read from the repo here, inlined into the
 *   bundle for Vercel (src/vercel/functions.ts).
 * - Polygons: the PMTiles release pinned in `release.json`, read with HTTP
 *   Range; `WATERSHED_PMTILES` overrides it with another URL or a local file.
 */

import fs from "node:fs";
import { FetchSource } from "pmtiles";
import releasePin from "../release.json" with { type: "json" };
import {
  type DatasetMeta,
  type ReleaseInfo,
  WatershedService,
} from "./service";
import { NodeFileSource, PMTilesReader } from "./tiles";
import { buildIndex } from "./watershedIndex";

const DATA_DIR = new URL("../../../data/watersheds/japan/", import.meta.url);

/** An asset of the pinned release (default: the PMTiles this service reads). */
export function releaseInfo(asset: string = releasePin.asset): ReleaseInfo {
  const { repo, tag } = releasePin;
  return {
    repo,
    tag,
    asset,
    url: `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`,
  };
}

export type ServiceData = {
  watershedCsv: string;
  retiredCsv: string;
  metadata: DatasetMeta;
};

export function serviceFromData(
  data: ServiceData,
  pmtiles?: string,
): WatershedService {
  const release = releaseInfo();
  const location = pmtiles ?? process.env.WATERSHED_PMTILES ?? release.url;
  const source = /^https?:\/\//.test(location)
    ? new FetchSource(location)
    : new NodeFileSource(location);
  return new WatershedService(
    buildIndex(data.watershedCsv, data.retiredCsv),
    data.metadata,
    new PMTilesReader(source),
    release,
  );
}

/** The service over the repo's data files (local server, stdio). */
export function loadService(pmtiles?: string): WatershedService {
  const read = (name: string) => {
    const file = new URL(name, DATA_DIR);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  };
  return serviceFromData(
    {
      watershedCsv: read("watershed_ids.csv"),
      retiredCsv: read("retired_ids.csv"),
      metadata: JSON.parse(read("metadata.json")) as DatasetMeta,
    },
    pmtiles,
  );
}

let cached: WatershedService | undefined;

/** One service per process (reuses the index and the PMTiles directory cache). */
export function sharedService(): WatershedService {
  cached ??= loadService();
  return cached;
}
