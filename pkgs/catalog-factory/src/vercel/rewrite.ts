/** Vercel routes `/x` to `/api/factory?__path=/x` (scripts/build.mjs); restore `/x`. */
export function fromVercelRewrite(request: Request): Request {
  const url = new URL(request.url);
  const path = url.searchParams.get("__path");
  if (path === null) return request;
  url.searchParams.delete("__path");
  url.pathname = path;
  return new Request(url, request);
}
