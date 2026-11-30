import type { FeatureCollection } from "geojson";

/** Stable colour for a watershed id, so the same basin keeps its colour across reloads. */
export function colorFor(key: string): string {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const hue = (h >>> 0) % 360;
  return `hsl(${hue}, 65%, 50%)`;
}

export type Decorated = {
  data: FeatureCollection;
  /** Distinct `level` values, ascending. Empty when features carry no level. */
  levels: number[];
};

/**
 * Add `_color` to every feature (from `watershed_id`, falling back to `id` or
 * the feature index) and collect the `level` values present.
 */
export function decorate(fc: FeatureCollection): Decorated {
  const levels = new Set<number>();
  const features = fc.features.map((f, i) => {
    const p = f.properties ?? {};
    const key = String(p.watershed_id ?? p.id ?? f.id ?? i);
    if (typeof p.level === "number") levels.add(p.level);
    return { ...f, properties: { ...p, _color: colorFor(key) } };
  });
  return {
    data: { ...fc, features },
    levels: [...levels].sort((a, b) => a - b),
  };
}

/** Properties to show in the popup: internal `_` keys hidden, numbers rounded. */
export function displayProps(
  props: Record<string, unknown>,
): [string, string][] {
  return Object.entries(props)
    .filter(([k]) => !k.startsWith("_"))
    .map(([k, v]) => [
      k,
      typeof v === "number" && !Number.isInteger(v) ? v.toFixed(4) : String(v),
    ]);
}
