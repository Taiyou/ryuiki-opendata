import {
  Color,
  createExpression,
  latest,
} from "@maplibre/maplibre-gl-style-spec";
import type { FeatureCollection } from "geojson";
import { describe, expect, it } from "vitest";
import {
  attributionFor,
  CHILD_LINE_WIDTH,
  colorExpression,
  colorFor,
  decorate,
  defaultLevel,
  displayProps,
  HASH_LENGTH,
  levelView,
  PARENT_LINE_WIDTH,
} from "./decorate";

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

  it("spreads sibling ids (differing only in the last digit) across hues", () => {
    const hues = Array.from({ length: 9 }, (_, i) =>
      Number(colorFor(`sagami-${i + 1}`).match(/\d+/)?.[0]),
    );
    const buckets = new Set(hues.map((h) => Math.floor(h / 30)));
    expect(buckets.size).toBeGreaterThanOrEqual(6);
  });
});

describe("colorExpression", () => {
  it("gives the same colour as colorFor for every kind of id", () => {
    const parsed = createExpression(
      colorExpression(),
      "fill-color",
      latest.paint_fill["fill-color"] as Parameters<typeof createExpression>[2],
    );
    if (parsed.result !== "success")
      throw new Error(JSON.stringify(parsed.value));
    const ids = [
      "n24e123-001",
      "n35e139-002-35",
      "n35e139-002-36",
      "sagami-1",
      "",
      "流域-1",
      "x".repeat(HASH_LENGTH + 5),
    ];
    for (const id of ids) {
      const got = parsed.value.evaluate({ zoom: 8 }, {
        type: "Polygon",
        properties: { watershed_id: id },
      } as never) as Color;
      const want = Color.parse(colorFor(id)) as Color;
      expect(got.toString(), id).toBe(want.toString());
    }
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

describe("defaultLevel", () => {
  it("picks the first subdivision, or the only level", () => {
    expect(defaultLevel([1, 2, 3])).toBe(2);
    expect(defaultLevel([1])).toBe(1);
    expect(defaultLevel([])).toBeNull();
  });
});

describe("levelView", () => {
  it("fills the selected level and outlines ancestors thickly", () => {
    const v = levelView(2, true);
    expect(v.fill).toEqual(["==", ["get", "level"], 2]);
    expect(v.line).toEqual(["<=", ["get", "level"], 2]);
    expect(v.lineWidth).toEqual([
      "case",
      ["<", ["get", "level"], 2],
      PARENT_LINE_WIDTH,
      CHILD_LINE_WIDTH,
    ]);
    expect(PARENT_LINE_WIDTH).toBeGreaterThan(CHILD_LINE_WIDTH);
  });

  it("shows layers without level unfiltered", () => {
    const plain = { fill: null, line: null, lineWidth: 1 };
    expect(levelView(2, false)).toEqual(plain);
    expect(levelView(null, true)).toEqual(plain);
  });
});

describe("attributionFor", () => {
  const meta = {
    credit: "J-FlwDir を加工して作成",
    license: "CC BY 4.0",
    source_url: "https://global-hydrodynamics.github.io/J-FlwDir",
  };

  it("links the credit to its source and appends the licence", () => {
    expect(attributionFor({ metadata: meta })).toBe(
      '<a href="https://global-hydrodynamics.github.io/J-FlwDir" target="_blank" rel="noopener">J-FlwDir を加工して作成</a>（CC BY 4.0）',
    );
  });

  it("escapes HTML and drops non-http links", () => {
    expect(
      attributionFor({
        metadata: {
          credit: '<img src=x onerror="alert(1)">',
          source_url: "javascript:alert(1)",
        },
      }),
    ).toBe("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  it("is undefined without a credit", () => {
    expect(attributionFor({ type: "FeatureCollection" })).toBeUndefined();
    expect(
      attributionFor({ metadata: { license: "CC BY 4.0" } }),
    ).toBeUndefined();
    expect(attributionFor(null)).toBeUndefined();
  });
});
