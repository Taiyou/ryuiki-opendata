import { describe, expect, it } from "vitest";
import { isPmtiles, pmtilesInfo } from "./pmtiles";

const header = {
  minLon: 122.9,
  minLat: 24,
  maxLon: 148.9,
  maxLat: 45.6,
  minZoom: 4,
};

describe("pmtilesInfo", () => {
  it("reads layer, levels, bounds and an escaped attribution from our metadata", () => {
    const info = pmtilesInfo(header, {
      attribution: "<script>ignored</script>",
      credit: "J-FlwDir を加工 <b>",
      license: "CC BY 4.0",
      source_url: "https://global-hydrodynamics.github.io/J-FlwDir",
      level_minzoom: { "2": 6, "1": 4, "4": 8, "3": 7 },
      vector_layers: [{ id: "watersheds" }],
    });
    expect(info.sourceLayer).toBe("watersheds");
    expect(info.levels).toEqual([1, 2, 3, 4]);
    expect(info.levelFromZoom).toEqual({ 2: 6, 3: 7, 4: 8 });
    expect(info.bounds).toEqual([122.9, 24, 148.9, 45.6]);
    expect(info.attribution).toBe(
      '<a href="https://global-hydrodynamics.github.io/J-FlwDir" target="_blank" rel="noopener">J-FlwDir を加工 &lt;b&gt;</a>（CC BY 4.0）',
    );
  });

  it("has no levels or credit when the metadata lacks them", () => {
    const info = pmtilesInfo(header, { vector_layers: [{ id: "x" }] });
    expect(info.levels).toEqual([]);
    expect(info.attribution).toBeUndefined();
  });

  it("rejects an archive without vector layers", () => {
    expect(() => pmtilesInfo(header, {})).toThrow(/vector_layers/);
    expect(() => pmtilesInfo(header, null)).toThrow(/vector_layers/);
  });
});

describe("isPmtiles", () => {
  it("goes by extension", () => {
    expect(isPmtiles("release/t/watersheds.pmtiles")).toBe(true);
    expect(isPmtiles("data/watersheds/a.geojson")).toBe(false);
  });
});
