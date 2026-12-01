import fs from "node:fs";
import path from "node:path";

export type LayerEntry = {
  /** Path relative to the repo root; also the URL key. */
  id: string;
  bytes: number;
};

/**
 * Directories (relative to the repo root) scanned for layer files:
 * data/watersheds/ (published, committed), plus with `local` the gitignored
 * scratch dirs out/ and pkgs/<name>/out/.
 */
export function outputDirs(repoRoot: string, local: boolean): string[] {
  const dirs = [path.join(repoRoot, "data", "watersheds")];
  if (local) {
    dirs.push(path.join(repoRoot, "out"));
    const pkgs = path.join(repoRoot, "pkgs");
    if (fs.existsSync(pkgs)) {
      for (const name of fs.readdirSync(pkgs)) {
        dirs.push(path.join(pkgs, name, "out"));
      }
    }
  }
  return dirs.filter((d) => fs.existsSync(d));
}

/**
 * Every layer file under the output directories, sorted by path. Published
 * data only unless `local` is set, so whatever ends up deployed cannot pick up
 * scratch outputs by omission; the dev server opts in.
 *
 * Published means committed, so that is *.geojson only: *.pmtiles are
 * gitignored and reach a deploy as a pinned release asset (release.ts). With
 * `local`, *.pmtiles are listed too.
 */
export function findLayers(
  repoRoot: string,
  { local = false }: { local?: boolean } = {},
): LayerEntry[] {
  const found: LayerEntry[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (
        ent.isFile() &&
        (ent.name.endsWith(".geojson") ||
          (local && ent.name.endsWith(".pmtiles")))
      ) {
        found.push({
          id: path.relative(repoRoot, full).split(path.sep).join("/"),
          bytes: fs.statSync(full).size,
        });
      }
    }
  };
  for (const dir of outputDirs(repoRoot, local)) walk(dir);
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Resolve a requested layer id to a file path, or null when it is not one of
 * the listed layers (blocks `../` and any file outside the output dirs).
 * Dev-server only, so local scratch outputs are included.
 */
export function resolveLayer(repoRoot: string, id: string): string | null {
  return findLayers(repoRoot, { local: true }).some((l) => l.id === id)
    ? path.join(repoRoot, id)
    : null;
}

/** Content type the dev server sends for a layer file. */
export function contentTypeFor(id: string): string {
  return id.endsWith(".pmtiles")
    ? "application/vnd.pmtiles"
    : "application/geo+json";
}

export type ByteRange = { start: number; end: number };

/**
 * Parse an HTTP Range header for a file of `size` bytes (PMTiles reads by
 * range). Returns null to send the whole file (no header, or a form we do not
 * serve, such as several ranges), "unsatisfiable" for a 416, or the inclusive
 * byte range for a 206.
 */
export function parseRange(
  header: string | undefined,
  size: number,
): ByteRange | "unsatisfiable" | null {
  const m = header?.trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    // Suffix range: the last N bytes.
    const n = Number(m[2]);
    if (n === 0) return "unsatisfiable";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "unsatisfiable";
  return { start, end };
}
