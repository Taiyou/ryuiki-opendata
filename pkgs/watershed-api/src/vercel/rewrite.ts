/**
 * Vercel routes `/v0/<path>` to the function as `/api/v0?__path=<path>`
 * (scripts/build.mjs). Restore the public URL so the router only ever sees
 * `/v0/<path>`, the same as locally.
 */
export function fromVercelRewrite(request: Request): Request {
  const url = new URL(request.url);
  const path = url.searchParams.get("__path");
  if (path === null) return request;
  url.searchParams.delete("__path");
  url.pathname = `/v0/${path}`;
  return new Request(url, request);
}
