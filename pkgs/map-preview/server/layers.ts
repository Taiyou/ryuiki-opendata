import fs from "node:fs";
import path from "node:path";

export type LayerEntry = {
  /** Path relative to the repo root; also the URL key. */
  id: string;
  bytes: number;
};

/**
 * Directories (relative to the repo root) scanned for *.geojson outputs:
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
 * Every *.geojson under the output directories, sorted by path. Published
 * data only unless `local` is set, so whatever ends up deployed cannot pick up
 * scratch outputs by omission; the dev server opts in.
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
      else if (ent.isFile() && ent.name.endsWith(".geojson")) {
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
