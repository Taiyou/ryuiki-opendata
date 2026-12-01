/**
 * Writing to KUKAN drafts with the caller's token. Only drafts the factory
 * made are touched: a published package or a non-factory draft of the same
 * name is refused before anything is written. No publish, no delete.
 *
 * KUKAN's `PUT /packages/{id}` also updates *active* packages (as a full
 * replacement), so every PUT re-reads the draft just before it and sends the
 * whole body — a draft published meanwhile is refused, never half-overwritten.
 */

import {
  ID_VERSION,
  LEVELS,
  type Result,
} from "@ryuiki/watershed-api/src/service";
import { type Factory, SERVER_NAME, SERVER_VERSION } from "./factory";
import { LIMITS, NAME_PATTERN } from "./guide";
import {
  type Extras,
  type Fetch,
  KukanClient,
  KukanError,
  type KukanPackage,
  type KukanResource,
} from "./kukan";
import {
  AGENT_EXTRAS,
  DEFAULT_LICENSE_ID,
  isFactoryDraft,
  ROLE_KEY,
  type Role,
  roleOf,
  SERVER_EXTRAS,
  type Tagging,
  validatePackage,
} from "./rules";

/** Where the factory writes: the KUKAN instance and the factory's organization. */
export type KukanConfig = {
  baseUrl: string;
  org: string;
  /** Tests replace KUKAN with an in-memory fake. */
  fetch?: Fetch;
};

/** Agent-written geometry passed inline to tag_watersheds stays small. */
export const INLINE_GEOJSON_MAX_BYTES = 200_000;

/** A tool answer that is not a success: returned as-is. */
class Refusal extends Error {
  constructor(readonly result: Result) {
    super(String(result.body.message ?? result.body.error));
  }
}

const refuse = (status: number, error: string, message: string): never => {
  throw new Refusal({ status, body: { error, message } });
};

export class Writer {
  private readonly kukan: KukanClient;

  constructor(
    private readonly factory: Factory,
    private readonly config: KukanConfig,
    token: string,
  ) {
    this.kukan = new KukanClient(config.baseUrl, token, config.fetch);
  }

  /** Refusals and KUKAN errors become tool results the agent can act on. */
  private async run(f: () => Promise<Result>): Promise<Result> {
    try {
      return await f();
    } catch (e) {
      if (e instanceof Refusal) return e.result;
      if (e instanceof KukanError)
        return {
          status: e.status,
          body: {
            error: "kukan_error",
            kukan_status: e.status,
            kukan_title: e.title,
            message: e.detail || e.title,
          },
        };
      throw e;
    }
  }

  private draftUrl(name: string) {
    return `${this.config.baseUrl}/dataset/${encodeURIComponent(name)}`;
  }

  /** The factory draft `name`, or null if none; refuses published and non-factory packages. */
  private async optionalDraft(name: string): Promise<KukanPackage | null> {
    if (!NAME_PATTERN.test(name) || name.length > LIMITS.nameMaxLength)
      refuse(
        400,
        "bad_name",
        `name は ws- で始め、英小文字・数字・. _ - だけで ${LIMITS.nameMaxLength} 文字まで`,
      );
    const [active, draft] = await Promise.all([
      this.kukan.getPackage(name, "active"),
      this.kukan.getPackage(name, "draft"),
    ]);
    if (active)
      refuse(
        409,
        "published",
        `${name} は公開済み。公開済みのデータセットはファクトリーから変えない。別の名前にするか、人に相談する`,
      );
    if (draft && !isFactoryDraft(draft))
      refuse(
        409,
        "not_factory_draft",
        `${name} はファクトリーが作った下書きではない（extras に factory が無い）。別の名前にする`,
      );
    return draft;
  }

  private async requireDraft(name: string): Promise<KukanPackage> {
    const draft = await this.optionalDraft(name);
    if (!draft)
      refuse(
        404,
        "not_found",
        `下書き ${name} が無いか、このトークンでは見られない。先に create_or_update_draft を呼ぶ`,
      );
    return draft as KukanPackage;
  }

  private resourceOf(draft: KukanPackage, id: string): KukanResource {
    const r = draft.resources?.find((x) => x.id === id);
    if (!r)
      refuse(400, "not_in_draft", `${id} は ${draft.name} のリソースではない`);
    return r as KukanResource;
  }

  /** Rewrite a draft whole, after re-checking it is still a factory draft. */
  private async putDraft(
    name: string,
    change: (draft: KukanPackage) => {
      title: string | null;
      notes: string | null;
      extras: Extras;
    },
    ownerOrg: string,
    licenseId?: string,
  ): Promise<KukanPackage> {
    const draft = await this.requireDraft(name);
    return this.kukan.updatePackage(draft.id, {
      name,
      licenseId: licenseId ?? draft.licenseId ?? DEFAULT_LICENSE_ID,
      ownerOrg,
      ...change(draft),
    });
  }

  private async orgId(): Promise<string> {
    return (await this.kukan.getOrganization(this.config.org)).id;
  }

  createOrUpdateDraft(input: {
    name: string;
    title: string;
    notes: string;
    license_id?: string;
    extras: Extras;
  }): Promise<Result> {
    return this.run(async () => {
      const blocked = Object.keys(input.extras).filter((k) =>
        (SERVER_EXTRAS as readonly string[]).includes(k),
      );
      if (blocked.length)
        refuse(
          400,
          "server_extras",
          `${blocked.join("・")} はサーバーが書く。流域タグは tag_watersheds で付ける`,
        );
      const [existing, ownerOrg] = await Promise.all([
        this.optionalDraft(input.name),
        this.orgId(),
      ]);
      const body = (draft: KukanPackage | null) => ({
        title: input.title,
        notes: input.notes,
        extras: {
          ...(draft?.extras ?? {}),
          ...input.extras,
          factory: `${SERVER_NAME}@${SERVER_VERSION}`,
        },
      });
      const p = existing
        ? await this.putDraft(input.name, body, ownerOrg, input.license_id)
        : await this.kukan.createDraft({
            name: input.name,
            licenseId: input.license_id ?? DEFAULT_LICENSE_ID,
            ownerOrg,
            ...body(null),
          });
      return {
        status: existing ? 200 : 201,
        body: {
          name: p.name,
          id: p.id,
          state: p.state,
          created: !existing,
          url: this.draftUrl(p.name),
          missing_extras: AGENT_EXTRAS.filter((k) => !p.extras?.[k]),
        },
      };
    });
  }

  getUploadUrl(input: {
    name: string;
    filename: string;
    content_type: string;
    role: Role;
    title?: string;
    description?: string;
    resource_id?: string;
  }): Promise<Result> {
    return this.run(async () => {
      const draft = await this.requireDraft(input.name);
      let resourceId = input.resource_id;
      if (resourceId) {
        const r = this.resourceOf(draft, resourceId);
        if (roleOf(r) !== input.role)
          refuse(
            400,
            "role_mismatch",
            `${resourceId} は ${roleOf(r) ?? "role なし"} のリソース。${input.role} のファイルは新しいリソースにする（resource_id を渡さない）`,
          );
      } else {
        const r = await this.kukan.createResource(draft.id, {
          name: input.title ?? input.filename,
          description: input.description,
          extras: { [ROLE_KEY]: input.role },
        });
        resourceId = r.id;
      }
      const url = await this.kukan.uploadUrl(resourceId, {
        filename: input.filename,
        contentType: input.content_type,
      });
      return {
        status: 200,
        body: {
          resource_id: resourceId,
          upload_url: url,
          method: "PUT",
          headers: { "content-type": input.content_type },
          expires_in_s: 900,
          max_mb: LIMITS.fileMb,
          next: "ファイルを upload_url に PUT し（Content-Type を headers のとおりに）、complete_upload を呼ぶ",
        },
      };
    });
  }

  completeUpload(input: {
    name: string;
    resource_id: string;
  }): Promise<Result> {
    return this.run(async () => {
      this.resourceOf(await this.requireDraft(input.name), input.resource_id);
      const done = await this.kukan.uploadComplete(input.resource_id);
      return { status: 200, body: { resource_id: input.resource_id, ...done } };
    });
  }

  tagWatersheds(input: {
    name: string;
    tagging: Tagging;
    resource_id?: string;
    geojson?: Record<string, unknown>;
    watershed_id?: string;
  }): Promise<Result> {
    return this.run(async () => {
      if (!input.resource_id === !input.geojson)
        refuse(
          400,
          "bad_request",
          "resource_id か geojson のどちらか一方を渡す",
        );
      if (input.tagging === "clip" && !input.watershed_id)
        refuse(
          400,
          "bad_request",
          "clip のときは切り出しに使った流域の watershed_id を渡す",
        );
      if (input.tagging !== "clip" && input.watershed_id)
        refuse(
          400,
          "bad_request",
          "watershed_id は clip のときだけ。point・admin-overlap はデータの範囲から計算する",
        );
      if (
        input.geojson &&
        Buffer.byteLength(JSON.stringify(input.geojson)) >
          INLINE_GEOJSON_MAX_BYTES
      )
        refuse(
          413,
          "too_large",
          "geojson は小さな範囲だけにする。大きいデータはアップロードしたリソースの resource_id を渡す",
        );
      const [draft, ownerOrg] = await Promise.all([
        this.requireDraft(input.name),
        this.orgId(),
      ]);
      let geometry: unknown = input.geojson;
      if (input.resource_id) {
        this.resourceOf(draft, input.resource_id);
        geometry = await this.kukan.resourceJson(input.resource_id);
      }
      const tags = input.watershed_id
        ? await this.clipTags(geometry, input.watershed_id)
        : await this.extentTags(geometry);
      await this.putDraft(
        input.name,
        (d) => ({
          title: d.title,
          notes: d.notes,
          extras: {
            ...(d.extras ?? {}),
            watershed_ids: tags.ids,
            watershed_id_version: ID_VERSION,
            watershed_tagging: input.tagging,
          },
        }),
        ownerOrg,
      );
      return {
        status: 200,
        body: {
          name: input.name,
          watershed_ids: tags.ids,
          deepest: tags.deepest,
          watershed_id_version: ID_VERSION,
          watershed_tagging: input.tagging,
        },
      };
    });
  }

  /** Units hit at `level`, or the intersect's own refusal (400 bad GeoJSON, 413 too wide, 500 mismatch). */
  private async hits(
    geometry: unknown,
    level: number,
  ): Promise<{ id: string; ancestors: { id: string }[] }[]> {
    const r = await this.factory.watersheds.intersect(geometry, level);
    if (r.status !== 200) throw new Refusal(r);
    return r.body.watersheds as { id: string; ancestors: { id: string }[] }[];
  }

  /**
   * clip: the clip unit and its ancestors, once the data is shown to touch
   * that very unit (at the deepest level whose tiles the extent allows).
   */
  private async clipTags(geometry: unknown, watershedId: string) {
    const ws = this.factory.watersheds;
    const unit = ws.index.byId.get(watershedId);
    if (!unit) throw new Refusal(ws.get(watershedId));
    const chain = ws.catalogTags(unit); // level 1 first, ending with the unit
    for (let i = chain.length - 1; i >= 0; i--) {
      let hit: { id: string }[];
      try {
        hit = await this.hits(geometry, i + 1);
      } catch (e) {
        if (e instanceof Refusal && e.result.status === 413 && i > 0) continue;
        throw e;
      }
      if (!hit.some((h) => h.id === chain[i]))
        refuse(
          400,
          "outside_watershed",
          `データが ${chain[i]} にかからない（第${i + 1}階層で ${hit.map((h) => h.id).join("・") || "なし"}）。切り出しに使った流域を確かめる`,
        );
      return { ids: chain, deepest: watershedId };
    }
    return refuse(500, "unreachable", "");
  }

  /** point / admin-overlap: level by level while exactly one unit is hit; several systems → all of them. */
  private async extentTags(geometry: unknown) {
    let ids: string[] = [];
    let deepest: string | null = null;
    for (const level of LEVELS) {
      let hits: Awaited<ReturnType<Writer["hits"]>>;
      try {
        hits = await this.hits(geometry, level);
      } catch (e) {
        // Too wide to look deeper: keep what the coarser levels gave.
        if (e instanceof Refusal && e.result.status === 413 && level > 1) break;
        throw e;
      }
      const inside = hits.filter(
        (h) => deepest === null || h.ancestors.some((a) => a.id === deepest),
      );
      if (level === 1 && inside.length > 1) {
        ids = inside.map((h) => h.id).sort();
        break;
      }
      if (inside.length !== 1) break;
      deepest = inside[0].id;
      ids = [...inside[0].ancestors.map((a) => a.id), deepest];
    }
    if (ids.length === 0)
      refuse(
        400,
        "no_watershed",
        "データがどの流域にもかからない（海の上など）",
      );
    return { ids, deepest };
  }

  validateDraft(input: { name: string }): Promise<Result> {
    return this.run(async () => {
      const [draft, ownerOrg] = await Promise.all([
        this.requireDraft(input.name),
        this.orgId(),
      ]);
      const source = draft.extras?.source_url;
      const dup =
        typeof source === "string" && source
          ? await this.kukan.searchActive({ source_url: source })
          : [];
      const v = validatePackage(draft, {
        clipVersion: this.factory.clipVersion,
        clipCredit: this.factory.watersheds.envelope.credit,
        ownerOrg,
      });
      if (dup.length)
        v.warnings.push({
          field: "extras.source_url",
          message: `公開済みのデータセットに同じ source_url がある：${dup.map((d) => d.name).join("、")}。重ならないか確かめる`,
        });
      return {
        status: 200,
        body: { name: input.name, url: this.draftUrl(input.name), ...v },
      };
    });
  }
}
