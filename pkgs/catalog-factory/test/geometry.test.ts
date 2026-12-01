import { asyncBufferFromFile, parquetMetadataAsync } from "hyparquet";
import { describe, expect, it } from "vitest";
import { areaKm2, rowGroupSpans } from "../src/geometry";
import { handle } from "../src/http";
import { FIXTURE_PARQUET, fixtureFactory } from "./fixture";

const factory = fixtureFactory();

async function get(path: string) {
  const res = await handle(new Request(`https://factory.test${path}`), factory);
  return { status: res.status, body: await res.json(), res };
}

describe("GET /geometry/<id>.geojson", () => {
  it("returns the unsimplified polygon whose area matches area_km2 of the parquet", async () => {
    const ids = ["830307", "830307-1", "830307-9", "140015-1", "140014-1"];
    for (const id of ids) {
      const { status, body } = await get(`/geometry/${id}.geojson`);
      expect(status, id).toBe(200);
      expect(body.type).toBe("Feature");
      expect(body.properties.watershed_id).toBe(id);
      expect(body.properties.simplified).toBe(false);
      // area_km2 is rounded to 3 decimals; the outline is the exact cell outline.
      expect(
        Math.abs(areaKm2(body.geometry) - body.properties.area_km2),
        id,
      ).toBeLessThan(0.001);
      // ...and equals the committed attribute table.
      const unit = factory.watersheds.index.byId.get(id);
      expect(body.properties.area_km2).toBe(unit?.area_km2);
    }
  });

  it("keeps every vertex: 相模川 has as many as the release's WKB", async () => {
    const { body } = await get("/geometry/830307.geojson");
    const vertices = body.geometry.coordinates
      .flat(2)
      .filter((p: unknown) => Array.isArray(p)).length;
    // The tiles behind watershed-api simplify 相模川 to a few thousand points;
    // the release outline follows every ~30 m grid cell.
    expect(vertices).toBeGreaterThan(5000);
    expect(body.properties.clip_geometry).toBe(
      "watersheds-japan-v0-2026-12-01/watersheds.parquet",
    );
    expect(body.properties.credit).toMatch(/J-FlwDir/);
    expect(body.properties.license).toBe("CC BY 4.0");
    expect(body.properties.source_url).toMatch(/J-FlwDir/);
    expect(body.properties.clip_source_url).toMatch(/watersheds\.parquet$/);
  });

  it("skips a row group whose bbox contains the outlet but not the unit", async () => {
    const meta = await parquetMetadataAsync(
      await asyncBufferFromFile(FIXTURE_PARQUET),
    );
    const [first] = rowGroupSpans(meta);
    const outlet = factory.watersheds.index.byId.get("830307")?.outlet;
    expect(outlet).toBeDefined();
    if (!outlet) return;
    const [xmin, ymin, xmax, ymax] = first.bbox;
    // The fixture is built so that row group 0 is a false candidate.
    expect(outlet.lon >= xmin && outlet.lon <= xmax).toBe(true);
    expect(outlet.lat >= ymin && outlet.lat <= ymax).toBe(true);
    expect((await get("/geometry/830307.geojson")).status).toBe(200);
  });

  it("answers unknown IDs, IDs missing from the parquet and bad methods with JSON", async () => {
    const missing = await get("/geometry/999999.geojson");
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe("not_found");
    // In the CSV but not in this 15-row fixture: the CSV and the release disagree.
    const mismatch = await get("/geometry/010001.geojson");
    expect(mismatch.status).toBe(500);
    expect(mismatch.body.error).toBe("data_mismatch");
    const post = await handle(
      new Request("https://factory.test/geometry/830307.geojson", {
        method: "POST",
      }),
      factory,
    );
    expect(post.status).toBe(405);
    // A broken escape is a JSON 404, not an uncaught URIError.
    const broken = await get("/geometry/%E0.geojson");
    expect(broken.status).toBe(404);
  });
});

describe("areaKm2", () => {
  it("is exact for a one-degree cell on pyflwdir's sphere", () => {
    const cell = {
      type: "Polygon" as const,
      coordinates: [
        [
          [139, 35],
          [140, 35],
          [140, 36],
          [139, 36],
          [139, 35],
        ],
      ],
    };
    const r = 6371000;
    const expected =
      (r ** 2 *
        (Math.PI / 180) *
        (Math.sin((36 * Math.PI) / 180) - Math.sin((35 * Math.PI) / 180))) /
      1e6;
    expect(areaKm2(cell)).toBeCloseTo(expected, 6);
  });
});
