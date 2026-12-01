/**
 * URL parameters for a reproducible view (links, headless screenshots):
 * `?layer=<id>` (repeatable) loads only those layers, `?level=<n>` picks the
 * level. The camera lives in the URL hash (`#zoom/lat/lng`, MapLibre `hash`).
 */
export type ViewParams = {
  /** Layer ids to load; null = all. */
  layers: string[] | null;
  level: number | null;
};

export function parseViewParams(search: string): ViewParams {
  const q = new URLSearchParams(search);
  const layers = q.getAll("layer").filter((s) => s !== "");
  const level = Number(q.get("level") ?? "");
  return {
    layers: layers.length > 0 ? layers : null,
    level: q.get("level") && Number.isInteger(level) ? level : null,
  };
}

/** True when the hash already carries a camera (`#zoom/lat/lng`), so loading layers must not move it. */
export function hasCamera(hash: string): boolean {
  return /^#-?[\d.]+\/-?[\d.]+\/-?[\d.]+/.test(hash);
}
