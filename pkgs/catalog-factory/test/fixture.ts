/**
 * The factory over the repo's committed watershed CSV and a 15-row parquet cut
 * from the release (test/fixtures/make_fixture.py). No network.
 */

import { fileURLToPath } from "node:url";
import { loadFactory } from "../src/load";

export const FIXTURE_PARQUET = fileURLToPath(
  new URL("fixtures/watersheds-sample.parquet", import.meta.url),
);

export const fixtureFactory = () => loadFactory(FIXTURE_PARQUET);
