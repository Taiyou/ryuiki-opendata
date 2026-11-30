import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findLayers, resolveLayer } from "./layers";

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
  it("finds geojson in data/watersheds/, out/ and pkgs/*/out/ recursively, sorted", () => {
    touch("data/watersheds/sagami/watersheds_sagami.geojson");
    touch("pkgs/x/out/y.geojson");
    touch("out/a.geojson");
    touch("out/notes.txt");
    touch("pkgs/x/src/fixture.geojson");
    expect(findLayers(root).map((l) => l.id)).toEqual([
      "data/watersheds/sagami/watersheds_sagami.geojson",
      "out/a.geojson",
      "pkgs/x/out/y.geojson",
    ]);
  });

  it("returns nothing when no output dir exists", () => {
    expect(findLayers(root)).toEqual([]);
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
