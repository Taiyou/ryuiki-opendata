/**
 * Where the viewer fetches layers. The dev server answers these paths from the
 * repo (vite.config.ts), and the static build writes the same paths into dist/,
 * so the app is identical in both.
 */
export const LAYERS_BASE = "__layers";

/** Name of the layer list. Layer ids start with a directory (`data/`, `out/`, `pkgs/`), so none equals it. */
export const INDEX_FILE = "index.json";

/** The layer list. */
export const LAYER_INDEX = `${LAYERS_BASE}/${INDEX_FILE}`;

/**
 * Path of one layer, relative to the site root. Slashes stay slashes so a
 * static host finds the file; other characters are percent-encoded.
 */
export function layerPath(id: string): string {
  return `${LAYERS_BASE}/${id.split("/").map(encodeURIComponent).join("/")}`;
}
