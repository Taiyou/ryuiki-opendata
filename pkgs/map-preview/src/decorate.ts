import type {
  DataDrivenPropertyValueSpecification,
  FilterSpecification,
} from "@maplibre/maplibre-gl-style-spec";
import type { FeatureCollection } from "geojson";

/** Stable colour for a watershed id, so the same basin keeps its colour across reloads. */
export function colorFor(key: string): string {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  // Final avalanche (murmur3 fmix32): FNV alone leaves ids that differ only in
  // the last character (sagami-1 … sagami-9) on nearly the same hue.
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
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

/** Level shown before the user picks one: the first subdivision, or the only level. */
export function defaultLevel(levels: number[]): number | null {
  if (levels.length === 0) return null;
  return levels.length > 1 ? levels[1] : levels[0];
}

export type LevelView = {
  /** MapLibre filter for the fill layer (null = every feature). */
  fill: FilterSpecification | null;
  /** MapLibre filter for the outline layer. */
  line: FilterSpecification | null;
  /** MapLibre line-width value: ancestors thick, the selected level thin. */
  lineWidth: DataDrivenPropertyValueSpecification<number>;
};

export const PARENT_LINE_WIDTH = 3;
export const CHILD_LINE_WIDTH = 0.8;

/**
 * Fill only the selected level and outline it thinly, with every shallower
 * (ancestor) level drawn as a thick line. Layers without `level` are shown as is.
 */
export function levelView(level: number | null, hasLevels: boolean): LevelView {
  if (level === null || !hasLevels) {
    return { fill: null, line: null, lineWidth: 1 };
  }
  return {
    fill: ["==", ["get", "level"], level],
    line: ["<=", ["get", "level"], level],
    lineWidth: [
      "case",
      ["<", ["get", "level"], level],
      PARENT_LINE_WIDTH,
      CHILD_LINE_WIDTH,
    ],
  };
}

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ] as string,
  );

/**
 * MapLibre attribution HTML for a layer, from the `metadata` block our
 * pipelines write (`credit`, `license`, `source_url`). Every value is escaped
 * and only http(s) links are kept, because the attribution control renders HTML.
 * Undefined when the file carries no credit.
 */
export function attributionFor(fc: unknown): string | undefined {
  const meta = (fc as { metadata?: unknown } | null)?.metadata;
  if (typeof meta !== "object" || meta === null) return undefined;
  const { credit, license, source_url } = meta as Record<string, unknown>;
  if (typeof credit !== "string" || credit.trim() === "") return undefined;
  const text =
    typeof source_url === "string" && /^https?:\/\//.test(source_url)
      ? `<a href="${escapeHtml(source_url)}" target="_blank" rel="noopener">${escapeHtml(credit)}</a>`
      : escapeHtml(credit);
  return typeof license === "string" && license.trim() !== ""
    ? `${text}（${escapeHtml(license)}）`
    : text;
}
