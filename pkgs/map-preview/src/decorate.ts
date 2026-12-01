import type {
  DataDrivenPropertyValueSpecification,
  ExpressionSpecification,
  FilterSpecification,
} from "@maplibre/maplibre-gl-style-spec";
import type { FeatureCollection } from "geojson";

// Id hash shared by colorFor (GeoJSON, computed here) and colorExpression
// (vector tiles, evaluated by MapLibre), so a basin gets the same colour from
// either source. MapLibre expressions have no bitwise ops or char codes, hence
// a polynomial over each character's position in HASH_ALPHABET, last character
// weighted 1, mod a prime small enough to stay exact in doubles. The expression
// is one flat sum: nested `let`/`var` stalled MapLibre's tile workers.
//
// Index 0 is a sentinel no id contains: a position before the start of the id
// slices to "", and indexOf("") is 0, so padding adds nothing. Unknown
// characters count as -1.
const HASH_ALPHABET =
  "\u0000" +
  "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_.";
/** Only the last this-many characters count (watershed ids are ≤ 16). */
export const HASH_LENGTH = 32;
const HASH_BASE = 67;
const HASH_PRIME = 1_000_003;
/** HASH_BASE^j mod HASH_PRIME: the weight of the j-th character from the end. */
const HASH_WEIGHTS = Array.from({ length: HASH_LENGTH }, (_, j) => {
  let w = 1;
  for (let k = 0; k < j; k++) w = (w * HASH_BASE) % HASH_PRIME;
  return w;
});
/** Golden angle: ids differing by one in the last character land far apart in hue. */
const GOLDEN_ANGLE = 137.508;

/** Stable colour for a watershed id, so the same basin keeps its colour across reloads and sources. */
export function colorFor(key: string): string {
  // Code points, as MapLibre's `slice` counts them.
  const chars = [...key];
  let h = 0;
  for (let j = 0; j < HASH_LENGTH; j++) {
    const c = j < chars.length ? chars[chars.length - 1 - j] : "";
    h += HASH_ALPHABET.indexOf(c) * HASH_WEIGHTS[j];
  }
  h = ((h % HASH_PRIME) + HASH_PRIME) % HASH_PRIME;
  return `hsl(${Math.floor((h * GOLDEN_ANGLE) % 360)}, 65%, 50%)`;
}

/** colorFor(String(watershed_id)) as a MapLibre expression, for vector-tile layers. */
export function colorExpression(): ExpressionSpecification {
  const id: ExpressionSpecification = ["to-string", ["get", "watershed_id"]];
  const terms = HASH_WEIGHTS.map(
    (w, j): ExpressionSpecification => [
      "*",
      [
        "index-of",
        j === 0 ? ["slice", id, -1] : ["slice", id, -(j + 1), -j],
        HASH_ALPHABET,
      ],
      w,
    ],
  );
  const h: ExpressionSpecification = [
    "%",
    ["+", ["%", ["+", ...terms], HASH_PRIME], HASH_PRIME],
    HASH_PRIME,
  ];
  return [
    "to-color",
    [
      "concat",
      "hsl(",
      ["floor", ["%", ["*", h, GOLDEN_ANGLE], 360]],
      ", 65%, 50%)",
    ],
  ];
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
