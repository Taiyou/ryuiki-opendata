# pkgs/map-preview

Viewer that overlays watershed outputs on a base map. Runs locally (`dev`, which also shows local scratch outputs) and deploys as a static site to Vercel (`build`, published data only).

## Stack

Vite + React + TypeScript + MapLibre GL. Base map: MapTiler `streets-v2` (key in `VITE_MAPTILER_KEY`; copy `.env.example` to `.env.local`). Without a key the app falls back to OSM raster tiles (`tile.openstreetmap.org`: light local use only, never a public site), so `vite build` fails on purpose when it runs on Vercel (`VERCEL` set) without the key; local/CI builds may omit it. With MapTiler, a MapTiler logo is shown on the map (their terms).

## Commands (from the repo root)

```
pnpm map-preview dev        # http://localhost:5174
pnpm map-preview typecheck
pnpm map-preview test       # Vitest
pnpm map-preview build      # → pkgs/map-preview/dist/ (key required on Vercel)
pnpm map-preview verify     # typecheck + test + build + scripts/check-dist.mjs (what verify.sh runs)
```

## How it finds data

- The app fetches `/__layers/index.json` (list) and `/__layers/<id>` (file; `layerPath` in `src/layerUrls.ts`). `vite.config.ts` provides both paths:
  - `dev`: a middleware lists every `*.geojson` under the repo-root `data/watersheds/` (published, committed), `out/` and `pkgs/*/out/` (local, gitignored). `resolveLayer` serves only listed files.
  - `build`: writes the same paths into `dist/`, from `data/watersheds/` **only** (`findLayers` defaults to published-only; the dev server opts in with `{ local: true }`), so a deploy never contains scratch outputs. `scripts/check-dist.mjs` checks the result.
- GeoJSON can also be dropped onto the page.
- Features are coloured by `watershed_id` (stable hash). If they carry a numeric `level`, a level selector appears: the selected level is filled with thin outlines, and every shallower (parent) level is drawn as thick lines on top (`levelView`). The default is the second-shallowest level. Clicking shows the properties (keys starting with `_` are hidden).

## Credits

- Each layer's attribution comes from its GeoJSON top-level `metadata` (`credit`, `license`, `source_url`, written by the pipeline) via `attributionFor`, which escapes everything because MapLibre renders it as HTML. The MapTiler style brings `© MapTiler © OpenStreetMap contributors` itself.
- A published layer without `metadata.credit` shows no credit: fix the pipeline, not the viewer.

## Deploy (Vercel)

Project settings: Root Directory `pkgs/map-preview` with "Include files outside the root directory" on (the build reads `../../data/watersheds`), Framework Vite, Output Directory `dist`, Node 24. Vercel detects the pnpm workspace and installs from the repo root. Set `VITE_MAPTILER_KEY` in the project's environment variables, and restrict that key to the deployed origins in the MapTiler dashboard (it ships to the browser). Deploying publishes `data/watersheds/`: a human decides that, as with any data release.

## Invariants

- `dev` serves maplibre-gl unbundled, so it hides bundling bugs (a missing worker left the first deploy blank). Check map changes on `vite preview` of a build too; `setWorkerUrl` in `App.tsx` and `check-dist.mjs` keep the worker emitted.
- Pipelines write viewer-ready WGS84 GeoJSON (with `metadata` credit) into one of those directories; this viewer must keep working without code changes when a new output appears.
- Keep pure logic in `src/decorate.ts` / `src/layerUrls.ts` / `server/layers.ts` with tests; `App.tsx` stays thin.
