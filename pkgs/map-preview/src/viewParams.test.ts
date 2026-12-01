import { describe, expect, it } from "vitest";
import { hasCamera, parseViewParams } from "./viewParams";

describe("parseViewParams", () => {
  it("reads repeated layers and the level", () => {
    expect(parseViewParams("?layer=a.pmtiles&layer=b.geojson&level=3")).toEqual(
      { layers: ["a.pmtiles", "b.geojson"], level: 3 },
    );
  });

  it("defaults to all layers and no level", () => {
    expect(parseViewParams("")).toEqual({ layers: null, level: null });
    expect(parseViewParams("?layer=&level=x")).toEqual({
      layers: null,
      level: null,
    });
  });
});

describe("hasCamera", () => {
  it("recognises the MapLibre hash", () => {
    expect(hasCamera("#9.5/35.45/139.2")).toBe(true);
    expect(hasCamera("#4/36/-138/0/0")).toBe(true);
    expect(hasCamera("")).toBe(false);
    expect(hasCamera("#foo")).toBe(false);
  });
});
