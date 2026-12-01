/** REST routing for `/v0/*` over a WatershedService (Web Request → Response). */

import { openapi } from "./openapi";
import type { Result, WatershedService } from "./service";

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "cache-control": "public, max-age=300",
};

function json(result: Result): Response {
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers:
      result.status >= 500
        ? { ...HEADERS, "cache-control": "no-store" }
        : HEADERS,
  });
}

/** Optional integer query parameter: undefined when absent, NaN when malformed. */
function intParam(url: URL, name: string): number | undefined {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return undefined;
  return /^-?\d+$/.test(v) ? Number(v) : Number.NaN;
}

function numParam(url: URL, name: string): number {
  const v = url.searchParams.get(name);
  return v === null || v.trim() === "" ? Number.NaN : Number(v);
}

/** Route one request under `/v0` (e.g. `/v0/watersheds/830307`). */
export async function handleRest(
  request: Request,
  service: WatershedService,
): Promise<Response> {
  try {
    return await route(request, service);
  } catch (e) {
    return json(service.upstreamError(e));
  }
}

/** The spec depends only on the envelope, which is fixed per deployment. */
let openapiJson: string | undefined;

async function route(
  request: Request,
  service: WatershedService,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/v0(?=\/|$)/, "");
  const method = request.method.toUpperCase();

  if (method === "OPTIONS")
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type",
      },
    });

  const notAllowed = () =>
    json(service.error(405, "method_not_allowed", { method }));

  if (path === "/openapi.json") {
    if (method !== "GET") return notAllowed();
    openapiJson ??= JSON.stringify(openapi(service.envelope));
    return new Response(openapiJson, { headers: HEADERS });
  }
  if (path === "/meta" || path === "/" || path === "") {
    if (method !== "GET") return notAllowed();
    return json(service.meta());
  }
  if (path === "/locate") {
    if (method !== "GET") return notAllowed();
    return json(
      await service.locate(numParam(url, "lat"), numParam(url, "lon")),
    );
  }
  if (path === "/watersheds") {
    if (method !== "GET") return notAllowed();
    return json(
      service.search({
        q: url.searchParams.get("q") ?? undefined,
        level: intParam(url, "level"),
        kind: url.searchParams.get("kind") || undefined,
        limit: intParam(url, "limit"),
      }),
    );
  }
  if (path === "/intersect") {
    if (method !== "POST") return notAllowed();
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(
        service.error(400, "bad_request", {
          message: "本文は GeoJSON（JSON）にしてください",
        }),
      );
    }
    const level = intParam(url, "level");
    if (level === undefined)
      return json(
        service.error(400, "bad_request", { message: "level が必要です" }),
      );
    return json(await service.intersect(body, level));
  }
  const m = /^\/watersheds\/([^/]+)(\/geometry)?$/.exec(path);
  if (m) {
    if (method !== "GET") return notAllowed();
    let id: string;
    try {
      id = decodeURIComponent(m[1]);
    } catch {
      return json(
        service.error(400, "bad_request", {
          message: "ID の URL エンコードが不正です",
        }),
      );
    }
    if (m[2]) {
      const s = url.searchParams.get("simplify");
      return json(
        await service.geometry(
          id,
          s === null || s === "" ? undefined : Number(s),
        ),
      );
    }
    return json(service.get(id));
  }
  return json(service.error(404, "not_found", { path }));
}
