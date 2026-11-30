import { describe, expect, it } from "vitest";
import { LAYER_INDEX, layerPath } from "./layerUrls";

describe("layerPath", () => {
  it("keeps directory slashes so a static host can serve the file", () => {
    expect(layerPath("data/watersheds/sagami/watersheds_sagami.geojson")).toBe(
      "__layers/data/watersheds/sagami/watersheds_sagami.geojson",
    );
  });

  it("percent-encodes everything else in each segment", () => {
    expect(layerPath("out/相模 #1.geojson")).toBe(
      "__layers/out/%E7%9B%B8%E6%A8%A1%20%231.geojson",
    );
  });

  it("never collides with the index", () => {
    expect(layerPath("out/index.json")).not.toBe(LAYER_INDEX);
  });
});
