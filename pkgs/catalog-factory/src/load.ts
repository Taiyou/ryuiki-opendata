/**
 * Builds the Factory.
 *
 * - Watershed attributes: watershed-api's service over `data/watersheds/japan/`
 *   (read from the repo here, inlined into the bundle on Vercel).
 * - Polygons: `watersheds.parquet` of the release watershed-api pins in its
 *   `release.json` (the same run as its PMTiles and the committed CSV), read
 *   by HTTP Range. `WATERSHED_PARQUET` overrides it with a URL or local file.
 */

import {
  loadService,
  releaseInfo,
  type ServiceData,
  serviceFromData,
} from "@ryuiki/watershed-api/src/load";
import type { WatershedService } from "@ryuiki/watershed-api/src/service";
import { asyncBufferFromFile, asyncBufferFromUrl } from "hyparquet";
import { Factory } from "./factory";
import { GeometryReader } from "./geometry";

function make(watersheds: WatershedService, parquet?: string): Factory {
  const release = releaseInfo("watersheds.parquet");
  const location = parquet ?? process.env.WATERSHED_PARQUET ?? release.url;
  const reader = new GeometryReader(() =>
    /^https?:\/\//.test(location)
      ? asyncBufferFromUrl({ url: location })
      : asyncBufferFromFile(location),
  );
  return new Factory(watersheds, reader, release);
}

/** The factory over inlined data files (the Vercel function). */
export const factoryFromData = (data: ServiceData, parquet?: string) =>
  make(serviceFromData(data), parquet);

/** The factory over the repo's data files (local server, tests). */
export const loadFactory = (parquet?: string) => make(loadService(), parquet);
