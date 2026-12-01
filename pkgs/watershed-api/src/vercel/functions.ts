/**
 * Entry points bundled by scripts/build.mjs into the Vercel Build Output
 * (`.vercel/output/functions/api/{v0,mcp}.func`). The attribute files are
 * inlined as text, so the function reads nothing from disk.
 */

import metadata from "../../../../data/watersheds/japan/metadata.json" with {
  type: "json",
};
import retiredCsv from "../../../../data/watersheds/japan/retired_ids.csv";
import watershedCsv from "../../../../data/watersheds/japan/watershed_ids.csv";
import { serviceFromData } from "../load";
import { handleMcp } from "../mcp";
import { toNodeHandler } from "../node";
import { handleRest } from "../rest";
import type { WatershedService } from "../service";
import { fromVercelRewrite } from "./rewrite";

let service: WatershedService | undefined;
const shared = () => {
  service ??= serviceFromData({ watershedCsv, retiredCsv, metadata });
  return service;
};

export const v0 = toNodeHandler((request) =>
  handleRest(fromVercelRewrite(request), shared()),
);
export const mcp = toNodeHandler((request) => handleMcp(request, shared()));
