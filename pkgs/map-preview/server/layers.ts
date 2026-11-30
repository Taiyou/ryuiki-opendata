import fs from "node:fs";
import path from "node:path";

export type LayerEntry = {
  /** Path relative to the repo root; also the URL key. */
  id: string;
  bytes: number;
};

/** Directories (relative to the repo root) scanned for *.geojson outputs. */
export function outputDirs(repoRoot: string): string[] {
  // data/watersheds = published (committed) outputs; out/ = local scratch outputs.
  const dirs = [
    path.join(repoRoot, "data", "watersheds"),
    path.join(repoRoot, "out"),
  ];
  const pkgs = path.join(repoRoot, "pkgs");
  if (fs.existsSync(pkgs)) {
    for (const name of fs.readdirSync(pkgs)) {
      dirs.push(path.join(pkgs, name, "out"));
    }
  }
  return dirs.filter((d) => fs.existsSync(d));
}

/** Every *.geojson under the output directories, sorted by path. */
export function findLayers(repoRoot: string): LayerEntry[] {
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
  for (const dir of outputDirs(repoRoot)) walk(dir);
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Resolve a requested layer id to a file path, or null when it is not one of
 * the listed layers (blocks `../` and any file outside the output dirs).
 */
export function resolveLayer(repoRoot: string, id: string): string | null {
  return findLayers(repoRoot).some((l) => l.id === id)
    ? path.join(repoRoot, id)
    : null;
}
