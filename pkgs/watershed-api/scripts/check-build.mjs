// Runs the built Vercel functions (.vercel/output) behind the routes of
// config.json, the way Vercel would, and checks a few requests that need no
// network (attributes are inlined; PMTiles is only read by locate/intersect/geometry).
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";

const out = new URL("../.vercel/output/", import.meta.url);
const config = JSON.parse(fs.readFileSync(new URL("config.json", out), "utf8"));
assert.ok(
  fs.existsSync(new URL("static/index.html", out)),
  "static/index.html",
);

const handlers = {};
for (const dir of fs.readdirSync(new URL("functions/api/", out))) {
  const name = dir.replace(/\.func$/, "");
  const vc = JSON.parse(
    fs.readFileSync(
      new URL(`functions/api/${dir}/.vc-config.json`, out),
      "utf8",
    ),
  );
  assert.equal(vc.launcherType, "Nodejs");
  handlers[`/api/${name}`] = (
    await import(new URL(`functions/api/${dir}/${vc.handler}`, out).href)
  ).default;
}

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
  const handler = handlers[dest.pathname];
  if (!handler) return res.writeHead(404).end();
  req.url = dest.pathname + dest.search;
  return handler(req, res);
});
await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;

try {
  const get = async (path) => {
    const res = await fetch(base + path);
    return { status: res.status, body: await res.json() };
  };
  const meta = await get("/v0/meta");
  assert.equal(meta.status, 200);
  assert.equal(meta.body.id_version, "v0");
  assert.match(meta.body.credit, /J-FlwDir/);
  assert.equal((await get("/v0")).body.id_version, "v0");
  const w = await get("/v0/watersheds/830307");
  assert.equal(w.body.name, "相模川");
  assert.deepEqual(w.body.catalog_tags, ["830307"]);
  assert.equal((await get("/v0/watersheds/999999")).status, 404);
  const s = await get(`/v0/watersheds?q=${encodeURIComponent("境川")}&level=1`);
  assert.ok(s.body.results.length > 1);
  assert.equal((await get("/v0/openapi.json")).body.openapi, "3.1.0");

  const init = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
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
  assert.equal(init.status, 200);
  assert.equal(
    (await init.json()).result.serverInfo.name,
    "watershed-reference",
  );
  assert.equal((await fetch(`${base}/mcp`)).status, 405);
  console.log("check-build: OK");
} finally {
  server.close();
}
