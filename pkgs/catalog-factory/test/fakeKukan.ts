/**
 * An in-memory KUKAN (v0.51.1 `/api/v1`, the routes src/kukan.ts calls) for
 * tests: drafts vs active packages, creatorUserId from the token, draft
 * access (creator or editor of the draft's org), extras replaced on PUT, the
 * presigned-upload flow. Every request is recorded so tests can assert that
 * publish/delete were never called.
 */

import type { KukanPackage, KukanResource } from "../src/kukan";

export const BASE = "https://kukan.test";
export const ORG = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "ryuiki-opendata",
};

type User = { id: string; editorOf: string[] };

export class FakeKukan {
  readonly packages: KukanPackage[] = [];
  readonly resources = new Map<string, KukanResource & { body?: string }>();
  readonly calls: { method: string; path: string }[] = [];
  /** Every PUT, with the state of the package it hit. */
  readonly puts: { name: string; state: KukanPackage["state"] }[] = [];
  /** Called before each request is handled (tests change state mid-tool-call). */
  beforeRequest?: (method: string, path: string) => void;
  /** Objects PUT to presigned URLs, by resource id. */
  readonly storage = new Map<string, string>();
  private seq = 0;

  constructor(readonly users: Record<string, User>) {}

  private id(prefix: string) {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  /** Simulate the agent's PUT to the presigned URL. */
  put(resourceId: string, body: string) {
    this.storage.set(resourceId, body);
  }

  addPackage(
    p: Partial<KukanPackage> & { name: string; state: KukanPackage["state"] },
  ) {
    const pkg: KukanPackage = {
      id: this.id("pkg"),
      title: null,
      notes: null,
      licenseId: null,
      ownerOrg: null,
      private: false,
      creatorUserId: null,
      extras: {},
      resources: [],
      ...p,
    };
    this.packages.push(pkg);
    return pkg;
  }

  fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const path = url.pathname.replace(/^\/api\/v1/, "");
    this.calls.push({ method, path });
    this.beforeRequest?.(method, path);
    const token = /^Bearer (.+)$/.exec(
      new Headers(init.headers).get("authorization") ?? "",
    )?.[1];
    const user = token ? this.users[token] : undefined;
    if (!user) return problem(401, "UNAUTHORIZED");
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const canEdit = (p: KukanPackage) =>
      p.state === "draft"
        ? p.creatorUserId === user.id ||
          (p.ownerOrg !== null && user.editorOf.includes(p.ownerOrg))
        : p.ownerOrg !== null && user.editorOf.includes(p.ownerOrg);
    const find = (nameOrId: string, state: string) =>
      this.packages.find(
        (p) => (p.name === nameOrId || p.id === nameOrId) && p.state === state,
      );
    const withResources = (p: KukanPackage) => ({
      ...p,
      resources: [...this.resources.values()]
        .filter((r) => r.packageId === p.id)
        .map(({ body: _, ...r }) => r),
    });
    const pkgM = /^\/packages\/([^/]+)$/.exec(path);
    const resListM = /^\/packages\/([^/]+)\/resources$/.exec(path);
    const resM = /^\/resources\/([^/]+)(\/.*)?$/.exec(path);
    const orgM = /^\/organizations\/([^/]+)$/.exec(path);

    if (/\/publish$|\/purge$|\/restore$/.test(path) || method === "DELETE")
      return problem(500, "FORBIDDEN_IN_TEST");

    if (method === "GET" && pkgM) {
      const state = url.searchParams.get("state") ?? "active";
      const p = find(decodeURIComponent(pkgM[1]), state);
      if (!p || (p.state === "draft" && !canEdit(p)))
        return problem(404, "NOT_FOUND");
      return json(200, withResources(p));
    }
    if (method === "GET" && path === "/packages") {
      const items = this.packages.filter(
        (p) =>
          p.state === "active" &&
          [...url.searchParams].every(
            ([k, v]) =>
              !k.startsWith("extras_") || p.extras?.[k.slice(7)] === v,
          ),
      );
      return json(200, { items, total: items.length, offset: 0, limit: 20 });
    }
    if (method === "POST" && path === "/packages/drafts") {
      if (body.ownerOrg && !user.editorOf.includes(body.ownerOrg))
        return problem(403, "FORBIDDEN");
      if (this.packages.some((p) => p.name === body.name))
        return problem(400, "VALIDATION_ERROR", "package-name-taken");
      const p = this.addPackage({
        ...body,
        state: "draft",
        creatorUserId: user.id,
      });
      return json(201, withResources(p));
    }
    if (method === "PUT" && pkgM) {
      // Like KUKAN: drafts AND active packages (packages.ts getByNameOrIdWithAccessCheck(['active','draft'])).
      const key = decodeURIComponent(pkgM[1]);
      const p = find(key, "draft") ?? find(key, "active");
      if (!p) return problem(404, "NOT_FOUND");
      if (!canEdit(p)) return problem(403, "FORBIDDEN", "draft-access-denied");
      const { state: _ignored, ...rest } = body; // zod strips `state`
      if (p.state === "active") {
        // Full replacement: omitted fields are cleared.
        for (const k of ["title", "notes", "licenseId"] as const) p[k] = null;
        p.extras = {};
      }
      Object.assign(p, rest);
      this.puts.push({ name: p.name, state: p.state });
      return json(200, p);
    }
    if (method === "POST" && resListM) {
      const p = this.packages.find(
        (x) => x.id === resListM[1] || x.name === resListM[1],
      );
      if (!p) return problem(404, "NOT_FOUND");
      if (!canEdit(p)) return problem(403, "FORBIDDEN");
      const r: KukanResource = {
        id: this.id("res"),
        packageId: p.id,
        url: null,
        urlType: body.urlType ?? null,
        name: body.name ?? null,
        description: body.description ?? null,
        format: body.format ?? null,
        size: null,
        extras: body.extras ?? null,
      };
      this.resources.set(r.id, r);
      return json(201, r);
    }
    if (resM) {
      const r = this.resources.get(resM[1]);
      const p = r && this.packages.find((x) => x.id === r.packageId);
      if (!r || !p || !canEdit(p)) return problem(404, "NOT_FOUND");
      const sub = resM[2] ?? "";
      if (method === "GET" && sub === "") {
        const { body: _, ...meta } = r;
        return json(200, meta);
      }
      if (method === "POST" && sub === "/upload-url") {
        r.format =
          r.format ?? (/\.geojson$/i.test(body.filename) ? "GeoJSON" : null);
        r.mimetype = body.contentType;
        return json(200, {
          upload_url: `https://s3.test/kukan-dev/${r.id}?X-Amz-Signature=x`,
        });
      }
      if (method === "POST" && sub === "/upload-complete") {
        const stored = this.storage.get(r.id);
        if (stored === undefined)
          return problem(
            400,
            "VALIDATION_ERROR",
            "Uploaded object not found in storage",
          );
        r.body = stored;
        r.size = Buffer.byteLength(stored);
        return json(200, { pipeline_status: "queued", job_id: this.id("job") });
      }
      if (method === "GET" && sub === "/json") {
        if (r.body === undefined) return problem(404, "NOT_FOUND");
        return json(200, JSON.parse(r.body));
      }
    }
    if (method === "GET" && orgM) {
      const name = decodeURIComponent(orgM[1]);
      if (name !== ORG.name && name !== ORG.id)
        return problem(404, "NOT_FOUND");
      return json(200, ORG);
    }
    return problem(404, "NOT_FOUND", `fake: no route ${method} ${path}`);
  };
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function problem(status: number, title: string, detail = "") {
  return json(status, { type: "about:blank", title, status, detail });
}
