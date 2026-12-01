/**
 * Entry points bundled by scripts/build.mjs into the Vercel Build Output
 * (`.vercel/output/functions/api/factory.func`). The attribute files are
 * inlined as text, so the function reads nothing from disk.
 */

import { toNodeHandler } from "@ryuiki/watershed-api/src/node";
import metadata from "../../../../data/watersheds/japan/metadata.json" with {
  type: "json",
};
import retiredCsv from "../../../../data/watersheds/japan/retired_ids.csv";
import watershedCsv from "../../../../data/watersheds/japan/watershed_ids.csv";
import type { Factory } from "../factory";
import { handle } from "../http";
import { factoryFromData, kukanConfig } from "../load";
import { fromVercelRewrite } from "./rewrite";

let factory: Factory | undefined;
const shared = () => {
  factory ??= factoryFromData(
    { watershedCsv, retiredCsv, metadata },
    kukanConfig(),
  );
  return factory;
};

export const factoryHandler = toNodeHandler((request) =>
  handle(fromVercelRewrite(request), shared()),
);
