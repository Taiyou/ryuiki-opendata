/**
 * The attribute index of every watershed, built from the published
 * `data/watersheds/japan/watershed_ids.csv` (+ `retired_ids.csv`).
 * Pure: takes the CSV text, so tests and the function share it.
 */

export const KINDS = ["basin", "coast_group", "island"] as const;
export type Kind = (typeof KINDS)[number];
export const isKind = (k: string): k is Kind =>
  (KINDS as readonly string[]).includes(k);

export type WatershedRow = {
  id: string;
  parent_id: string | null;
  level: number;
  name: string | null;
  kind: Kind;
  pfafstetter: string | null;
  area_km2: number;
  outlet: { lon: number; lat: number };
  source_version: string;
  generated_at: string;
  id_status: string;
};

type RetiredRow = {
  id: string;
  parent_id: string | null;
  level: number;
  kind: string;
  area_km2: number;
  retired_at: string;
  /** Not in retired_ids.csv yet; present only when a successor is known. */
  successor_id: string | null;
};

export type WatershedIndex = {
  rows: WatershedRow[];
  byId: Map<string, WatershedRow>;
  children: Map<string, WatershedRow[]>;
  retired: Map<string, RetiredRow>;
};

/** Parse CSV (RFC 4180 quoting) into records keyed by the header row. */
export function parseCsv(text: string): Record<string, string>[] {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      record.push(field);
      field = "";
      if (record.length > 1 || record[0] !== "") records.push(record);
      record = [];
    } else field += c;
  }
  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  const [header, ...body] = records;
  if (!header) return [];
  return body.map((r) =>
    Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])),
  );
}

const WATERSHED_COLUMNS = [
  "watershed_id",
  "parent_id",
  "level",
  "name",
  "kind",
  "pfafstetter",
  "area_km2",
  "outlet_lon",
  "outlet_lat",
  "source_version",
  "generated_at",
  "id_status",
];

function requireColumns(
  rows: Record<string, string>[],
  columns: string[],
  file: string,
) {
  const first = rows[0];
  if (!first) return;
  const missing = columns.filter((c) => !(c in first));
  if (missing.length)
    throw new Error(`${file}: missing columns ${missing.join(", ")}`);
}

export function buildIndex(
  watershedCsv: string,
  retiredCsv = "",
): WatershedIndex {
  const raw = parseCsv(watershedCsv);
  requireColumns(raw, WATERSHED_COLUMNS, "watershed_ids.csv");
  const rows: WatershedRow[] = raw.map((r) => {
    if (!isKind(r.kind))
      throw new Error(`watershed_ids.csv: ${r.watershed_id}: kind ${r.kind}`);
    return {
      id: r.watershed_id,
      parent_id: r.parent_id || null,
      level: Number(r.level),
      name: r.name || null,
      kind: r.kind as Kind,
      pfafstetter: r.pfafstetter || null,
      area_km2: Number(r.area_km2),
      outlet: { lon: Number(r.outlet_lon), lat: Number(r.outlet_lat) },
      source_version: r.source_version,
      generated_at: r.generated_at,
      id_status: r.id_status,
    };
  });
  const byId = new Map<string, WatershedRow>();
  const children = new Map<string, WatershedRow[]>();
  for (const row of rows) {
    if (byId.has(row.id))
      throw new Error(`watershed_ids.csv: duplicate id ${row.id}`);
    byId.set(row.id, row);
  }
  for (const row of rows) {
    if (!row.parent_id) continue;
    if (!byId.has(row.parent_id))
      throw new Error(
        `watershed_ids.csv: ${row.id}: unknown parent ${row.parent_id}`,
      );
    const list = children.get(row.parent_id) ?? [];
    list.push(row);
    children.set(row.parent_id, list);
  }
  const retired = new Map<string, RetiredRow>();
  for (const r of parseCsv(retiredCsv)) {
    retired.set(r.watershed_id, {
      id: r.watershed_id,
      parent_id: r.parent_id || null,
      level: Number(r.level),
      kind: r.kind,
      area_km2: Number(r.area_km2),
      retired_at: r.retired_at,
      successor_id: r.successor_id || null,
    });
  }
  return { rows, byId, children, retired };
}

/** The ancestors of `row`, level 1 first (excluding `row`). */
export function ancestorsOf(
  index: WatershedIndex,
  row: WatershedRow,
): WatershedRow[] {
  const out: WatershedRow[] = [];
  let parent = row.parent_id ? index.byId.get(row.parent_id) : undefined;
  while (parent) {
    out.unshift(parent);
    parent = parent.parent_id ? index.byId.get(parent.parent_id) : undefined;
  }
  return out;
}
