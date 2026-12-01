import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkAsset,
  loadRelease,
  ReleaseMismatchError,
  type ReleasePin,
  releaseLayerId,
  releaseUrl,
} from "./release";

const body = Buffer.from("PMTiles bytes");
const pin: ReleasePin = {
  repo: "owner/repo",
  tag: "watersheds-2026-12-01",
  asset: "watersheds.pmtiles",
  bytes: body.byteLength,
  sha256: crypto.createHash("sha256").update(body).digest("hex"),
};

let cache: string;
beforeEach(() => {
  cache = fs.mkdtempSync(path.join(os.tmpdir(), "map-preview-release-"));
});
afterEach(() => fs.rmSync(cache, { recursive: true, force: true }));

const ok = (b: Buffer) => vi.fn(async () => new Response(new Uint8Array(b)));

describe("release pin", () => {
  it("builds the download URL and layer id", () => {
    expect(releaseUrl(pin)).toBe(
      "https://github.com/owner/repo/releases/download/watersheds-2026-12-01/watersheds.pmtiles",
    );
    expect(releaseLayerId(pin)).toBe(
      "release/watersheds-2026-12-01/watersheds.pmtiles",
    );
  });

  it("checks size and sha256", () => {
    expect(checkAsset(body, pin)).toBeNull();
    expect(checkAsset(Buffer.from("short"), pin)).toMatch(/size/);
    const same = Buffer.from("PMTiles bytez");
    expect(checkAsset(same, pin)).toMatch(/sha256/);
  });
});

describe("loadRelease", () => {
  it("downloads, verifies and caches, then reads the cache", async () => {
    const f = ok(body);
    expect(await loadRelease(pin, cache, f)).toEqual(body);
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0]).toContain(releaseUrl(pin));
    const again = ok(body);
    expect(await loadRelease(pin, cache, again)).toEqual(body);
    expect(again).not.toHaveBeenCalled();
  });

  it("re-downloads over a corrupt cached copy", async () => {
    fs.mkdirSync(path.join(cache, pin.tag), { recursive: true });
    fs.writeFileSync(path.join(cache, pin.tag, pin.asset), "broken");
    const f = ok(body);
    expect(await loadRelease(pin, cache, f)).toEqual(body);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("fails on HTTP errors and on bytes that do not match the pin", async () => {
    const notFound = vi.fn(async () => new Response("", { status: 404 }));
    await expect(loadRelease(pin, cache, notFound)).rejects.toThrow(/404/);
    await expect(
      loadRelease(pin, cache, ok(Buffer.from("PMTiles bytez"))),
    ).rejects.toThrow(ReleaseMismatchError);
    expect(fs.existsSync(path.join(cache, pin.tag, pin.asset))).toBe(false);
  });
});
