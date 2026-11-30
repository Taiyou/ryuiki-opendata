import type { FeatureCollection } from "geojson";
import { describe, expect, it } from "vitest";
import { colorFor, decorate, displayProps } from "./decorate";

const square = {
  type: "Polygon" as const,
  coordinates: [
    [
      [139, 35],
      [139.1, 35],
      [139.1, 35.1],
      [139, 35],
    ],
  ],
};

describe("colorFor", () => {
  it("is stable for the same key and differs across keys", () => {
    expect(colorFor("01-1")).toBe(colorFor("01-1"));
    expect(colorFor("01-1")).not.toBe(colorFor("01-2"));
    expect(colorFor("x")).toMatch(/^hsl\(\d+, 65%, 50%\)$/);
  });
});

describe("decorate", () => {
  it("colours by watershed_id and collects sorted levels", () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: square,
          properties: { watershed_id: "a", level: 2 },
        },
        {
          type: "Feature",
          geometry: square,
          properties: { watershed_id: "b", level: 1 },
        },
        { type: "Feature", geometry: square, properties: null },
      ],
    };
    const { data, levels } = decorate(fc);
    expect(levels).toEqual([1, 2]);
    expect(data.features[0].properties?._color).toBe(colorFor("a"));
    expect(data.features[2].properties?._color).toBe(colorFor("2"));
    expect(fc.features[0].properties).not.toHaveProperty("_color");
  });
});

describe("displayProps", () => {
  it("hides internal keys and rounds floats", () => {
    expect(
      displayProps({ _color: "red", area_km2: 1680.123456, level: 1 }),
    ).toEqual([
      ["area_km2", "1680.1235"],
      ["level", "1"],
    ]);
  });
});
