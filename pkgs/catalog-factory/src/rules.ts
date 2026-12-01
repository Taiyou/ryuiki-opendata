/**
 * The guide's rules (src/guide.ts) as machine checks, for `validate_draft`.
 * Pure: takes the draft as KUKAN returns it, so tests need no KUKAN.
 */

import { LIMITS, NAME_PATTERN } from "./guide";
import type { KukanPackage, KukanResource } from "./kukan";

/** KUKAN's licence ID for CC BY 4.0: every factory draft gets it. */
export const LICENSE_ID = "CC-BY-4.0";

export const TAGGINGS = ["clip", "point", "admin-overlap"] as const;
export type Tagging = (typeof TAGGINGS)[number];

/** Extras only the server writes. */
export const SERVER_EXTRAS = [
  "watershed_ids",
  "watershed_id_version",
  "watershed_tagging",
  "factory",
] as const;

/** Extras the agent must write. */
export const AGENT_EXTRAS = [
  "source_url",
  "source_license",
  "credit",
  "derived_from",
  "retrieved_at",
] as const;

/** Resource extras key marking what a file is. */
export const ROLE_KEY = "factory_role";
export const ROLES = ["data", "processing_record"] as const;
export type Role = (typeof ROLES)[number];

/**
 * Source licences that cannot be republished as CC BY 4.0: non-commercial,
 * no-derivatives, share-alike / ODbL, and 国土数値情報's 「非商用」.
 */
const INCOMPATIBLE =
  /((^|[^a-z])(NC|ND|SA)([^a-z]|$)|NonCommercial|NoDerivatives|ShareAlike|ODbL|非商用|商用不可|再配布(不可|禁止)|改変(不可|禁止)|旧国土情報利用約款)/i;
/**
 * Licences known to allow CC BY 4.0 republication with credit, anywhere in
 * the text (国土数値情報 shows 「オープンデータ（CC_BY_4.0）」).
 */
const COMPATIBLE =
  /(CC[-_ ]?BY[-_ ]?(4\.0|2\.1[-_ ]?JP)|CC0|PDM|Public Domain|公共データ利用規約|PDL[-_ ]?1\.0|政府標準利用規約|GJSTU)/i;

export function licenseVerdict(
  license: string,
): "compatible" | "incompatible" | "unknown" {
  if (INCOMPATIBLE.test(license)) return "incompatible";
  if (COMPATIBLE.test(license)) return "compatible";
  return "unknown";
}

export const isFactoryDraft = (p: KukanPackage) =>
  p.state === "draft" &&
  NAME_PATTERN.test(p.name) &&
  typeof p.extras?.factory === "string";

export function roleOf(r: KukanResource): Role | null {
  const v = r.extras?.[ROLE_KEY];
  return (ROLES as readonly string[]).includes(String(v)) ? (v as Role) : null;
}

export type Finding = { field: string; message: string };

export type Validation = {
  ok: boolean;
  errors: Finding[];
  warnings: Finding[];
};

export function validatePackage(
  p: KukanPackage,
  o: { clipVersion: string; clipCredit: string; ownerOrg: string },
): Validation {
  const errors: Finding[] = [];
  const warnings: Finding[] = [];
  const err = (field: string, message: string) =>
    errors.push({ field, message });
  const extras = p.extras ?? {};
  const str = (k: string) =>
    typeof extras[k] === "string" ? (extras[k] as string).trim() : "";

  if (!isFactoryDraft(p))
    err(
      "name",
      "ファクトリーが作った下書きではない（ws- で始まり、extras に factory がある下書きだけを扱う）",
    );
  if (p.name.length > LIMITS.nameMaxLength)
    err("name", `name は ${LIMITS.nameMaxLength} 文字まで`);
  if (p.licenseId !== LICENSE_ID)
    err(
      "licenseId",
      `ライセンスが ${LICENSE_ID} でない。create_or_update_draft で直す`,
    );
  if (p.ownerOrg !== o.ownerOrg)
    err(
      "ownerOrg",
      "組織がファクトリーの組織でない。create_or_update_draft で直す",
    );
  if (!p.title?.trim()) err("title", "題名が無い");
  if (!p.notes?.trim()) err("notes", "説明（notes）が無い");

  for (const k of AGENT_EXTRAS) if (!str(k)) err(`extras.${k}`, `${k} が無い`);
  const url = str("source_url");
  if (url && !/^https?:\/\//.test(url))
    err("extras.source_url", "source_url は http(s) の URL にする");
  const retrieved = str("retrieved_at");
  if (retrieved && Number.isNaN(Date.parse(retrieved)))
    err("extras.retrieved_at", "retrieved_at は ISO 8601 の日時にする");
  const credit = str("credit");
  if (credit && p.notes && !p.notes.includes(credit))
    err("notes", "説明（notes）に credit と同じ出典の文を入れる");

  const license = str("source_license");
  if (license) {
    const v = licenseVerdict(license);
    if (v === "incompatible")
      err(
        "extras.source_license",
        `元データのライセンス「${license}」は CC BY 4.0 で出せない。出せる記録だけに絞るか、登録しない`,
      );
    else if (v === "unknown")
      warnings.push({
        field: "extras.source_license",
        message: `「${license}」が CC BY 4.0 で出せるかを機械では判定できない。公開する人が確かめる`,
      });
  }

  const ids = extras.watershed_ids;
  if (!Array.isArray(ids) || ids.length === 0 || !str("watershed_id_version"))
    err("extras.watershed_ids", "流域タグが無い。tag_watersheds を呼ぶ");
  const tagging = str("watershed_tagging");
  if (tagging && !(TAGGINGS as readonly string[]).includes(tagging))
    err(
      "extras.watershed_tagging",
      `watershed_tagging は ${TAGGINGS.join("・")} のどれか`,
    );
  if (tagging === "clip") {
    if (str("clip_geometry") !== o.clipVersion)
      err(
        "extras.clip_geometry",
        `clip のときは clip_geometry を ${o.clipVersion} にする（get_watershed_geometry の値）`,
      );
    if (credit && !credit.includes(o.clipCredit))
      err(
        "extras.credit",
        `clip のときは credit に流域ポリゴンの出典も書く：「${o.clipCredit}」（get_watershed_geometry の clip_credit に入っている）`,
      );
  }

  const resources = p.resources ?? [];
  const records = resources.filter((r) => roleOf(r) === "processing_record");
  const data = resources.filter((r) => roleOf(r) !== "processing_record");
  if (records.length === 0)
    err(
      "resources",
      "処理の記録のリソースが無い（get_upload_url の role に processing_record を指定して登録する）",
    );
  if (data.length === 0) err("resources", "データのリソースが無い");
  for (const r of resources) {
    const label = `resources[${r.name ?? r.id}]`;
    if (r.size === null || r.size === undefined)
      err(
        label,
        "ファイルが取り込まれていない（PUT のあと complete_upload を呼ぶ）",
      );
    else {
      const mb = r.size / 1024 / 1024;
      if (mb > LIMITS.fileMb) err(label, `${LIMITS.fileMb} MB を超えている`);
      if (
        /geo\+?json/i.test(`${r.format} ${r.mimetype}`) &&
        mb > LIMITS.geojsonMapMb
      )
        err(
          label,
          `GeoJSON は地図で表示できる ${LIMITS.geojsonMapMb} MB までにし、超えるときは分ける`,
        );
    }
  }
  return { ok: errors.length === 0, errors, warnings };
}
