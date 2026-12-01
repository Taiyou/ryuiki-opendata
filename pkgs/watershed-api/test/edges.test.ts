// Cases the published tiles produce and the simple fixture does not: units
// missing from coarse zooms, outlines simplified inwards, boundaries across a
// tile edge, and levels that disagree near a boundary.
import { describe, expect, it } from "vitest";
import { deepestChain } from "../src/service";
import { FEATURES, fixtureService, RETIRED_CSV, rect } from "./fixture";

/** z12 tile x=3631 spans lon 139.130859…139.21875. */
const TILE_EAST = 139.21875;

describe("geometry", () => {
  it("finds a tiny unit that only exists from z10 on", async () => {
    // 3270042: a real 0.011 km² island (outlet 133.018194, 35.544583)
    const service = fixtureService(RETIRED_CSV, [
      ...FEATURES,
      {
        id: "3270042",
        level: 1,
        ring: rect(133.017, 35.5435, 133.019, 35.5455),
        minzoom: 10,
      },
    ]);
    const { status, body } = await service.geometry("3270042");
    expect(status).toBe(200);
    expect(body.bbox).toEqual([
      expect.closeTo(133.017, 4),
      expect.closeTo(35.5435, 4),
      expect.closeTo(133.019, 4),
      expect.closeTo(35.5455, 4),
    ]);
  });

  it("is not cut where the coarse outline lies inside a tile line", async () => {
    // True west edge 139.128 is in tile 3630; the coarse one (139.133) is in 3631.
    const service = fixtureService(RETIRED_CSV, [
      {
        id: "830307-6",
        level: 2,
        ring: rect(139.128, 35.58, 139.2, 35.65),
        coarse: rect(139.133, 35.585, 139.195, 35.645),
      },
    ]);
    const { body } = await service.geometry("830307-6");
    expect((body.bbox as number[])[0]).toBeCloseTo(139.128, 4);
    expect((body.properties as { zoom: number }).zoom).toBe(12);
  });

  it("keeps the tile geometry when simplify would erase it", async () => {
    const { status, body } = await fixtureService().geometry("830307-52", 1e6);
    expect(status).toBe(200);
    expect(
      (body.geometry as { coordinates: unknown[] }).coordinates,
    ).toHaveLength(1);
    expect((body.bbox as number[]).every(Number.isFinite)).toBe(true);
  });
});

describe("locate near edges", () => {
  it("measures the boundary across the tile edge", async () => {
    // The unit ends 0.00025° (≈ 23 m) east of the tile edge; the point is ≈ 5 m west of it.
    const service = fixtureService(RETIRED_CSV, [
      {
        id: "830307",
        level: 1,
        ring: rect(139.0, 35.5, TILE_EAST + 0.00025, 35.7),
      },
    ]);
    const { body } = await service.locate(35.6, TILE_EAST - 0.00005);
    expect((body.watersheds as { id: string }[]).map((w) => w.id)).toEqual([
      "830307",
    ]);
    expect(body.boundary_distance_m).toBeLessThanOrEqual(30);
    expect(body.near_boundary).toBe(true);
  });

  it("keeps one parent chain when levels disagree, and flags it", async () => {
    // The point is in 830307 (level 1) and, by a sliver, in 140013-5 (level 2 of another system).
    const service = fixtureService(RETIRED_CSV, [
      { id: "830307", level: 1, ring: rect(139.1, 35.55, 139.3, 35.68) },
      { id: "140013-5", level: 2, ring: rect(139.18, 35.6, 139.2, 35.62) },
    ]);
    const { body } = await service.locate(35.61, 139.19);
    expect((body.watersheds as { id: string }[]).map((w) => w.id)).toEqual([
      "830307",
    ]);
    expect(body.catalog_tags).toEqual(["830307"]);
    expect(body.near_boundary).toBe(true);
  });

  it("fills the list from the index so it always matches catalog_tags", async () => {
    // Only the level-2 polygon contains the point (level 1 simplified away there).
    const service = fixtureService(RETIRED_CSV, [
      { id: "830307-5", level: 2, ring: rect(139.15, 35.58, 139.25, 35.65) },
    ]);
    const { body } = await service.locate(35.61, 139.19);
    const ids = (body.watersheds as { id: string }[]).map((w) => w.id);
    expect(ids).toEqual(["830307", "830307-5"]);
    expect(body.catalog_tags).toEqual(ids);
  });
});

describe("deepestChain", () => {
  const row = (id: string, parent_id: string | null, level: number) =>
    ({ id, parent_id, level }) as Parameters<typeof deepestChain>[0][number];
  it("prefers the longest chain, then the shallower root", () => {
    const a = row("A", null, 1);
    const a1 = row("A-1", "A", 2);
    const b1 = row("B-1", "B", 2);
    const b11 = row("B-11", "B-1", 3);
    expect(deepestChain([b1, a, a1]).map((r) => r.id)).toEqual(["A", "A-1"]);
    expect(deepestChain([b1, b11, a]).map((r) => r.id)).toEqual([
      "B-1",
      "B-11",
    ]);
    expect(deepestChain([b1, a]).map((r) => r.id)).toEqual(["A"]);
  });
});
