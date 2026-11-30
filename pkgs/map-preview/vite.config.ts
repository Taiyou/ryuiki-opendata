import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { findLayers, resolveLayer } from "./server/layers";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/** Dev-only API: GET /__layers lists outputs, GET /__layers/<id> serves one. */
function layersApi(): Plugin {
  return {
    name: "ryuiki-layers",
    configureServer(server) {
      server.middlewares.use("/__layers", (req, res) => {
        let id: string;
        try {
          id = decodeURIComponent((req.url ?? "/").replace(/^\/+/, ""));
        } catch {
          res.statusCode = 400;
          res.end("bad request");
          return;
        }
        if (id === "") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(findLayers(repoRoot)));
          return;
        }
        const file = resolveLayer(repoRoot, id);
        if (!file) {
          res.statusCode = 404;
          res.end("not found");
          return;
        }
        res.setHeader("content-type", "application/geo+json");
        fs.createReadStream(file).pipe(res);
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), layersApi()],
  // maplibre-gl's ESM build loads its worker relative to its own file;
  // pre-bundling moves it into .vite/deps and the worker then fails to load.
  optimizeDeps: { exclude: ["maplibre-gl"] },
  server: { port: 5174 },
});
