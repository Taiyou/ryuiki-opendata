/**
 * Routes of the deploy, shared by the local server and the Vercel functions:
 *
 * - `POST /mcp`, `POST /mcp/<KUKAN token>` — the MCP server
 * - `GET /geometry/<id>.geojson` — the authoritative polygon (no token needed)
 *
 * Never log request URLs here: `/mcp/<token>` carries a credential.
 */

import type { Factory } from "./factory";
import { handleMcp } from "./mcp";
import { safeDecode } from "./token";

const MCP_PATH = /^\/mcp(?:\/[^/]+)?\/?$/;
const GEOMETRY_PATH = /^\/geometry\/([^/]+)\.geojson$/;

export async function handle(
  request: Request,
  factory: Factory,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (MCP_PATH.test(pathname)) return handleMcp(request, factory);
  const m = GEOMETRY_PATH.exec(pathname);
  if (m) return geometry(safeDecode(m[1]), request, factory);
  return json(404, factory.watersheds.error(404, "not_found").body);
}

async function geometry(
  id: string,
  request: Request,
  factory: Factory,
): Promise<Response> {
  if (request.method === "OPTIONS")
    return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "GET" && request.method !== "HEAD")
    return json(405, factory.watersheds.error(405, "method_not_allowed").body);
  try {
    const r = await factory.geometryFeature(id);
    if (!("feature" in r)) return json(r.status, r.body);
    return json(200, r.feature, {
      "content-type": "application/geo+json; charset=utf-8",
      // The release is pinned: a polygon never changes under the same URL
      // within a deploy, so let the CDN keep it.
      "cache-control": "public, max-age=3600, s-maxage=86400",
    });
  } catch (e) {
    const r = factory.watersheds.upstreamError(e);
    return json(r.status, r.body);
  }
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
};

function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...CORS,
      ...headers,
    },
  });
}
