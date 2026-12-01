// Writes the Vercel Build Output (v3) to .vercel/output/: one self-contained
// ESM bundle (data files inlined), the static page, and the routes. Vercel
// deploys .vercel/output as-is. scripts/check-build.mjs runs the result.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const pkg = fileURLToPath(new URL("..", import.meta.url));
const out = new URL("../.vercel/output/", import.meta.url);

const CONFIG = {
  version: 3,
  routes: [
    // `/mcp/<KUKAN token>` keeps the token in the path; the function never logs it.
    // KUKAN tokens are `kukan_` + hex, so they survive the trip through `__path`.
    {
      src: "^/(mcp(?:/[^/]+)?/?|geometry/[^/]+\\.geojson)$",
      dest: "/api/factory?__path=/$1",
    },
    { handle: "filesystem" },
  ],
};

fs.rmSync(out, { recursive: true, force: true });
const dir = new URL("functions/api/factory.func/", out);
fs.mkdirSync(dir, { recursive: true });
await build({
  stdin: {
    contents: `export { factoryHandler as default } from "./src/vercel/functions.ts";`,
    resolveDir: pkg,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  loader: { ".csv": "text" },
  // CommonJS dependencies inside an ESM bundle need `require`.
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  outfile: fileURLToPath(new URL("index.mjs", dir)),
  logLevel: "warning",
});
fs.writeFileSync(
  new URL(".vc-config.json", dir),
  `${JSON.stringify(
    {
      runtime: "nodejs24.x",
      handler: "index.mjs",
      launcherType: "Nodejs",
      shouldAddHelpers: false,
      supportsResponseStreaming: true,
      maxDuration: 30,
    },
    null,
    2,
  )}\n`,
);
fs.cpSync(new URL("../public/", import.meta.url), new URL("static/", out), {
  recursive: true,
});
fs.writeFileSync(
  new URL("config.json", out),
  `${JSON.stringify(CONFIG, null, 2)}\n`,
);
console.log(`built ${fileURLToPath(out)}`);
