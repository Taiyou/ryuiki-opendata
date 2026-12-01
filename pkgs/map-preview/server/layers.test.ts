import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contentTypeFor, findLayers, parseRange, resolveLayer } from "./layers";

let root: string;
const touch = (rel: string, body = "{}") => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "map-preview-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("findLayers", () => {
  it("with local, finds geojson in data/watersheds/, out/ and pkgs/*/out/ recursively, sorted", () => {
    touch("data/watersheds/sagami/watersheds_sagami.geojson");
    touch("pkgs/x/out/y.geojson");
    touch("out/a.geojson");
    touch("out/notes.txt");
    touch("pkgs/x/src/fixture.geojson");
    expect(findLayers(root, { local: true }).map((l) => l.id)).toEqual([
      "data/watersheds/sagami/watersheds_sagami.geojson",
      "out/a.geojson",
      "pkgs/x/out/y.geojson",
    ]);
  });

  it("lists only published data/watersheds/ by default", () => {
    touch("data/watersheds/sagami/watersheds_sagami.geojson");
    touch("out/a.geojson");
    touch("pkgs/x/out/y.geojson");
    const published = ["data/watersheds/sagami/watersheds_sagami.geojson"];
    expect(findLayers(root).map((l) => l.id)).toEqual(published);
    expect(findLayers(root, { local: false }).map((l) => l.id)).toEqual(
      published,
    );
  });

  it("lists *.pmtiles only with local (they are never committed)", () => {
    touch("data/watersheds/japan/watersheds.pmtiles");
    touch("pkgs/x/out/japan/dist/watersheds.pmtiles");
    expect(findLayers(root, { local: true }).map((l) => l.id)).toEqual([
      "data/watersheds/japan/watersheds.pmtiles",
      "pkgs/x/out/japan/dist/watersheds.pmtiles",
    ]);
    expect(findLayers(root)).toEqual([]);
  });

  it("returns nothing when no output dir exists", () => {
    expect(findLayers(root, { local: true })).toEqual([]);
  });
});

describe("resolveLayer", () => {
  it("resolves only listed layers", () => {
    touch("out/a.geojson");
    touch("secret.geojson");
    expect(resolveLayer(root, "out/a.geojson")).toBe(
      path.join(root, "out/a.geojson"),
    );
    expect(resolveLayer(root, "secret.geojson")).toBeNull();
    expect(resolveLayer(root, "out/../secret.geojson")).toBeNull();
  });
});

describe("contentTypeFor", () => {
  it("goes by extension", () => {
    expect(contentTypeFor("out/a.pmtiles")).toBe("application/vnd.pmtiles");
    expect(contentTypeFor("out/a.geojson")).toBe("application/geo+json");
  });
});

describe("parseRange", () => {
  it("reads single byte ranges, clamped to the file", () => {
    expect(parseRange("bytes=0-16383", 100_000)).toEqual({
      start: 0,
      end: 16383,
    });
    expect(parseRange("bytes=10-", 100)).toEqual({ start: 10, end: 99 });
    expect(parseRange("bytes=90-200", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 });
  });

  it("sends the whole file without a usable header", () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange("bytes=-", 100)).toBeNull();
    expect(parseRange("bytes=0-1,5-6", 100)).toBeNull();
    expect(parseRange("items=0-1", 100)).toBeNull();
  });

  it("rejects ranges outside the file", () => {
    expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=5-2", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-", 0)).toBe("unsatisfiable");
  });
});
