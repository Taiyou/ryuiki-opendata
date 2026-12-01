// Runs the built Vercel function (.vercel/output) behind the routes of
// config.json, the way Vercel would, and checks the routes without the
// network (the polygons come from the test fixture via WATERSHED_PARQUET).
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";

process.env.WATERSHED_PARQUET = fileURLToPath(
  new URL("../test/fixtures/watersheds-sample.parquet", import.meta.url),
);

const out = new URL("../.vercel/output/", import.meta.url);
const config = JSON.parse(fs.readFileSync(new URL("config.json", out), "utf8"));
assert.ok(
  fs.existsSync(new URL("static/index.html", out)),
  "static/index.html",
);

const fn = new URL("functions/api/factory.func/", out);
const vc = JSON.parse(fs.readFileSync(new URL(".vc-config.json", fn), "utf8"));
assert.equal(vc.launcherType, "Nodejs");
const handler = (await import(new URL(vc.handler, fn).href)).default;

/** Apply config.json routes: first matching `src` rewrites to `dest` (query merged). */
function rewrite(rawUrl) {
  const url = new URL(rawUrl, "http://x");
  for (const r of config.routes) {
    if (!r.src) continue;
    const m = new RegExp(r.src).exec(url.pathname);
    if (!m) continue;
    const dest = new URL(
      r.dest.replace(/\$(\d)/g, (_, i) => m[Number(i)] ?? ""),
      "http://x",
    );
    for (const [k, v] of url.searchParams) dest.searchParams.append(k, v);
    return dest;
  }
  return url;
}

const server = http.createServer((req, res) => {
  const dest = rewrite(req.url);
  if (dest.pathname !== "/api/factory") return res.writeHead(404).end();
  req.url = dest.pathname + dest.search;
  return handler(req, res);
});
await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;

try {
  const initialize = (path, headers = {}) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "check", version: "0" },
        },
      }),
    });
  for (const [path, headers] of [
    ["/mcp", {}],
    ["/mcp", { authorization: "Bearer t0k3n" }],
    ["/mcp/t0k3n", {}],
  ]) {
    const res = await initialize(path, headers);
    assert.equal(res.status, 200, path);
    assert.equal(
      (await res.json()).result.serverInfo.name,
      "ryuiki-catalog-factory",
    );
  }
  assert.equal(
    (await initialize("/mcp/aaa", { authorization: "Bearer bbb" })).status,
    400,
  );
  assert.equal((await fetch(`${base}/mcp`)).status, 405);

  const geo = await fetch(`${base}/geometry/830307.geojson`);
  assert.equal(geo.status, 200);
  const feature = await geo.json();
  assert.equal(feature.properties.name, "相模川");
  assert.equal(feature.properties.simplified, false);
  assert.equal((await fetch(`${base}/geometry/999999.geojson`)).status, 404);
  console.log("check-build: OK");
} finally {
  server.close();
}
