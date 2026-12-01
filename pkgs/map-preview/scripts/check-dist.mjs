// Smoke check for the static build: the MapLibre worker is emitted (without it
// the deployed map is blank), every layer in dist/__layers/index.json exists at
// the path the app fetches, and only published data is in it: GeoJSON from
// data/watersheds/ and the release asset pinned in release.json. GeoJSON is
// optional. The release asset is required on Vercel (`VERCEL` set); local/CI
// builds may skip it when the download fails (vite.config.ts warns).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const pkg = path.resolve(import.meta.dirname, "..");
const dist = path.join(pkg, "dist");
const pin = JSON.parse(fs.readFileSync(path.join(pkg, "release.json"), "utf8"));
const releaseId = `release/${pin.tag}/${pin.asset}`;
const list = JSON.parse(
  fs.readFileSync(path.join(dist, "__layers/index.json"), "utf8"),
);
const problems = [];
if (
  !fs
    .readdirSync(path.join(dist, "assets"))
    .some((f) => f.startsWith("maplibre-gl-worker"))
)
  problems.push("maplibre-gl worker missing from dist/assets (setWorkerUrl)");
const hasRelease = list.some((l) => l.id === releaseId);
if (!hasRelease) {
  if (process.env.VERCEL) problems.push(`${releaseId}: missing from the build`);
  else console.warn(`check-dist: ${releaseId} not in this build (skipped)`);
}
for (const { id, bytes } of list) {
  const file = path.join(dist, "__layers", id);
  if (id === releaseId) {
    if (!fs.existsSync(file)) {
      problems.push(`${id}: missing from dist`);
      continue;
    }
    const data = fs.readFileSync(file);
    const sha = crypto.createHash("sha256").update(data).digest("hex");
    if (data.byteLength !== pin.bytes || bytes !== pin.bytes)
      problems.push(`${id}: size differs from release.json`);
    if (sha !== pin.sha256) problems.push(`${id}: sha256 differs`);
    continue;
  }
  if (!(id.startsWith("data/watersheds/") && id.endsWith(".geojson")))
    problems.push(`${id}: not a published layer (data/watersheds/*.geojson)`);
  if (!fs.existsSync(file)) problems.push(`${id}: missing from dist`);
  else if (fs.statSync(file).size !== bytes)
    problems.push(`${id}: size differs from index`);
}
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`check-dist: ${list.length} layer(s) OK`);
