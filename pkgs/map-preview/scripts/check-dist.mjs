// Smoke check for the static build: every layer in dist/__layers/index.json
// exists at the path the app fetches, and no local scratch output slipped in.
import fs from "node:fs";
import path from "node:path";

const dist = path.resolve(import.meta.dirname, "../dist");
const list = JSON.parse(
  fs.readFileSync(path.join(dist, "__layers/index.json"), "utf8"),
);
const problems = [];
if (list.length === 0) problems.push("index.json lists no layers");
for (const { id, bytes } of list) {
  if (!id.startsWith("data/watersheds/"))
    problems.push(`${id}: not under data/watersheds/`);
  const file = path.join(dist, "__layers", id);
  if (!fs.existsSync(file)) problems.push(`${id}: missing from dist`);
  else if (fs.statSync(file).size !== bytes)
    problems.push(`${id}: size differs from index`);
}
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`check-dist: ${list.length} layer(s) OK`);
