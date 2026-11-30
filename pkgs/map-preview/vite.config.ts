import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { findLayers, resolveLayer } from "./server/layers";
import { INDEX_FILE, LAYER_INDEX, LAYERS_BASE } from "./src/layerUrls";

const pkgDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(pkgDir, "../..");

/**
 * Layers at `/__layers/index.json` (list) and `/__layers/<id>` (file).
 * Dev: served live from the repo, local scratch outputs included.
 * Build: written into dist/ for a static host, published data/watersheds/ only.
 */
function layers(): Plugin {
  return {
    name: "ryuiki-layers",
    configureServer(server) {
      server.middlewares.use(`/${LAYERS_BASE}`, (req, res) => {
        let id: string;
        try {
          id = decodeURIComponent(
            (req.url ?? "/").split("?")[0].replace(/^\/+/, ""),
          );
        } catch {
          res.statusCode = 400;
          res.end("bad request");
          return;
        }
        if (id === INDEX_FILE) {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(findLayers(repoRoot, { local: true })));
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
    generateBundle() {
      const list = findLayers(repoRoot);
      this.emitFile({
        type: "asset",
        fileName: LAYER_INDEX,
        source: JSON.stringify(list),
      });
      for (const { id } of list) {
        this.emitFile({
          type: "asset",
          // Raw id: the static host decodes the request path from layerPath().
          fileName: `${LAYERS_BASE}/${id}`,
          source: fs.readFileSync(path.join(repoRoot, id)),
        });
      }
    },
  };
}

export default defineConfig(({ command, mode }) => {
  // The public OSM tile servers must not back a public site, so a Vercel
  // build needs the MapTiler key (see AGENTS.md). Local/CI builds may omit it.
  if (
    command === "build" &&
    process.env.VERCEL &&
    !loadEnv(mode, pkgDir).VITE_MAPTILER_KEY
  ) {
    throw new Error(
      "VITE_MAPTILER_KEY is not set. Add it to the Vercel project's environment variables (see pkgs/map-preview/.env.example).",
    );
  }
  return {
    plugins: [react(), layers()],
    // maplibre-gl's ESM build loads its worker relative to its own file;
    // pre-bundling moves it into .vite/deps and the worker then fails to load.
    optimizeDeps: { exclude: ["maplibre-gl"] },
    server: { port: 5174 },
  };
});
