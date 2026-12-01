/**
 * The slice of KUKAN's REST API (`/api/v1`, v0.51.1) the factory uses, called
 * with the contributor's own token. Request/response keys are camelCase.
 *
 * Never add publish (`POST /packages/{name}/publish`), delete, purge or the
 * CKAN `/api/3` routes here: the factory only writes drafts.
 */

export type Extras = Record<string, unknown>;

export type KukanResource = {
  id: string;
  packageId: string;
  name: string | null;
  description?: string | null;
  url: string | null;
  urlType: string | null;
  format: string | null;
  mimetype?: string | null;
  size: number | null;
  extras: Extras | null;
  pipelineStatus?: string | null;
};

export type KukanPackage = {
  id: string;
  name: string;
  title: string | null;
  notes: string | null;
  state: "draft" | "active" | "deleted";
  licenseId: string | null;
  ownerOrg: string | null;
  private: boolean;
  creatorUserId: string | null;
  extras: Extras | null;
  resources?: KukanResource[];
};

export type PackageBody = {
  name?: string;
  title?: string | null;
  notes?: string | null;
  licenseId?: string;
  ownerOrg?: string;
  extras?: Extras;
};

export class KukanError extends Error {
  constructor(
    readonly status: number,
    readonly title: string,
    readonly detail: string,
  ) {
    super(`KUKAN ${status} ${title}: ${detail}`);
  }
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export class KukanClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  private async call<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const res = await this.raw(method, path, body);
    if (!res.ok) throw await kukanError(res);
    return (await res.json()) as T;
  }

  private raw(method: string, path: string, body?: unknown) {
    return this.fetchImpl(`${this.baseUrl}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** The package in `state`, or null (KUKAN answers 404 for both "missing" and "not yours"). */
  async getPackage(
    nameOrId: string,
    state: "draft" | "active",
  ): Promise<KukanPackage | null> {
    const res = await this.raw(
      "GET",
      `/packages/${encodeURIComponent(nameOrId)}?state=${state}`,
    );
    if (res.status === 404) return null;
    if (!res.ok) throw await kukanError(res);
    return (await res.json()) as KukanPackage;
  }

  createDraft(body: PackageBody): Promise<KukanPackage> {
    return this.call("POST", "/packages/drafts", body);
  }

  /**
   * KUKAN updates drafts *and active packages* here: partial on a draft
   * (`extras` replaced whole), full replacement on an active one. Callers
   * re-check the state just before and always send the whole body.
   */
  updatePackage(nameOrId: string, body: PackageBody): Promise<KukanPackage> {
    return this.call("PUT", `/packages/${encodeURIComponent(nameOrId)}`, body);
  }

  createResource(
    packageId: string,
    body: {
      name: string;
      description?: string;
      format?: string;
      extras?: Extras;
    },
  ): Promise<KukanResource> {
    return this.call(
      "POST",
      `/packages/${encodeURIComponent(packageId)}/resources`,
      { ...body, urlType: "upload" },
    );
  }

  getResource(id: string): Promise<KukanResource> {
    return this.call("GET", `/resources/${encodeURIComponent(id)}`);
  }

  /** A presigned S3 PUT URL (15 min). The PUT must send `Content-Type: contentType`. */
  async uploadUrl(
    id: string,
    body: { filename: string; contentType: string; format?: string },
  ): Promise<string> {
    const r = await this.call<{ upload_url: string }>(
      "POST",
      `/resources/${encodeURIComponent(id)}/upload-url`,
      body,
    );
    return r.upload_url;
  }

  uploadComplete(
    id: string,
  ): Promise<{ pipeline_status: string; job_id: string }> {
    return this.call(
      "POST",
      `/resources/${encodeURIComponent(id)}/upload-complete`,
      {},
    );
  }

  /** The uploaded GeoJSON/JSON of a resource (KUKAN refuses above 32 MB). */
  resourceJson(id: string): Promise<unknown> {
    return this.call("GET", `/resources/${encodeURIComponent(id)}/json`);
  }

  getOrganization(nameOrId: string): Promise<{ id: string; name: string }> {
    return this.call("GET", `/organizations/${encodeURIComponent(nameOrId)}`);
  }

  /** Published (indexed) packages whose extras match all of `extras` exactly. */
  async searchActive(
    extras: Record<string, string>,
  ): Promise<{ name: string; title: string | null }[]> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(extras)) q.set(`extras_${k}`, v);
    q.set("limit", "20");
    const r = await this.call<{ items: { name: string; title: string }[] }>(
      "GET",
      `/packages?${q}`,
    );
    return r.items;
  }
}

async function kukanError(res: Response): Promise<KukanError> {
  let title = res.statusText;
  let detail = "";
  try {
    const b = (await res.json()) as { title?: string; detail?: string };
    title = b.title ?? title;
    detail = b.detail ?? "";
  } catch {}
  return new KukanError(res.status, title, detail);
}
