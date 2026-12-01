# pkgs/map-preview

Viewer that overlays watershed outputs (GeoJSON and PMTiles) on a base map. Runs locally (`dev`, which also shows local scratch outputs) and deploys as a static site to Vercel (`build`, published data only).

## Stack

Vite + React + TypeScript + MapLibre GL, with the `pmtiles` MapLibre protocol for `*.pmtiles`. Base map: MapTiler `streets-v2` (key in `VITE_MAPTILER_KEY`; copy `.env.example` to `.env.local`). Without a key the app falls back to OSM raster tiles (`tile.openstreetmap.org`: light local use only, never a public site), so `vite build` fails on purpose when it runs on Vercel (`VERCEL` set) without the key; local/CI builds may omit it. With MapTiler, a MapTiler logo is shown on the map (their terms).

## Commands (from the repo root)

```
pnpm map-preview dev        # http://localhost:5174
pnpm map-preview typecheck
pnpm map-preview test       # Vitest
pnpm map-preview build      # → pkgs/map-preview/dist/ (key and release asset required on Vercel)
pnpm map-preview verify     # typecheck + test + build + scripts/check-dist.mjs (what verify.sh runs)
```

## How it finds data

- The app fetches `/__layers/index.json` (list) and `/__layers/<id>` (file; `layerPath` in `src/layerUrls.ts`). `vite.config.ts` provides both paths:
  - `dev`: a middleware lists every `*.geojson` and `*.pmtiles` under the repo-root `data/watersheds/` (published, committed), `out/` and `pkgs/*/out/` (local, gitignored), e.g. `pkgs/generate-watershed-polygon/out/japan/dist/watersheds.pmtiles` from `build:distribution`. `resolveLayer` serves only listed files, with HTTP Range (`parseRange`), which PMTiles needs.
  - `build`: writes the same paths into `dist/`: `*.geojson` from `data/watersheds/` **only** (`findLayers` defaults to published-only; the dev server opts in with `{ local: true }`), plus the release asset pinned in `release.json` (below). A deploy never contains scratch outputs, and works with no GeoJSON at all. `scripts/check-dist.mjs` checks the result.
- GeoJSON can also be dropped onto the page.
- PMTiles: the vector layer, levels (`level_minzoom`), bounds and credit come from the archive's metadata (`src/pmtiles.ts`). Deeper levels exist only from their `level_minzoom` on, so the sidebar says from which zoom the selected level appears.
- URL: `?layer=<id>` (repeatable) loads only those layers, `?level=<n>` picks the level, and the camera lives in the hash (`#zoom/lat/lng`; with one, loading does not refit the map). Handy for links and headless screenshots.
- Features are coloured by `watershed_id` (stable hash: `colorFor` for GeoJSON, the equivalent MapLibre expression `colorExpression` for tiles; a test checks they agree). If they carry a numeric `level`, a level selector appears: the selected level is filled with thin outlines, and every shallower (parent) level is drawn as thick lines on top (`levelView`). The default is the second-shallowest level. Clicking shows the properties (keys starting with `_` are hidden).

## Release asset (PMTiles on the deploy)

GitHub release downloads send no CORS headers, so the browser cannot read them directly. The build downloads the asset pinned in `release.json` (`repo`, `tag`, `asset`, `bytes`, `sha256`), checks size and sha256, caches it in `node_modules/.cache/map-preview/`, and writes it to `dist/__layers/release/<tag>/<asset>`, served same-origin. Vercel's static hosting and `vite preview` both answer Range requests.

- Download fails: a Vercel build (`VERCEL` set) fails; local/CI builds warn and leave the layer out, so CI does not depend on the network. Bytes that do not match the pin fail every build.
- To bump it after a new release is published: `gh release view <tag> --json assets` gives `size` and `digest` (sha256); update all of `release.json` in one PR. A wrong size or hash fails the build. Publishing a release and deploying it are human decisions.
- Never commit `*.pmtiles` (gitignored).

## Credits

- Each layer's attribution comes from its GeoJSON top-level `metadata` or the PMTiles metadata (`credit`, `license`, `source_url`, written by the pipeline) via `attributionFor`, which escapes everything because MapLibre renders it as HTML. The MapTiler style brings `© MapTiler © OpenStreetMap contributors` itself.
- A published layer without `metadata.credit` shows no credit: fix the pipeline, not the viewer.

## Deploy (Vercel)

Project settings: Root Directory `pkgs/map-preview` with "Include files outside the root directory" on (the build reads `../../data/watersheds`), Framework Vite, Output Directory `dist`, Node 24. Vercel detects the pnpm workspace and installs from the repo root. Set `VITE_MAPTILER_KEY` in the project's environment variables, and restrict that key to the deployed origins in the MapTiler dashboard (it ships to the browser). Deploying publishes `data/watersheds/` and the pinned release asset: a human decides that, as with any data release.

## Invariants

- `dev` serves maplibre-gl unbundled, so it hides bundling bugs (a missing worker left the first deploy blank). Check map changes on `vite preview` of a build too; `setWorkerUrl` in `App.tsx` and `check-dist.mjs` keep the worker emitted.
- Pipelines write viewer-ready WGS84 GeoJSON (with `metadata` credit) into one of those directories; this viewer must keep working without code changes when a new output appears.
- Keep pure logic in `src/decorate.ts` / `src/layerUrls.ts` / `src/pmtiles.ts` / `src/viewParams.ts` / `server/layers.ts` / `server/release.ts` with tests; `App.tsx` stays thin.
- Keep tile-layer expressions flat: a nested `let`/`var` colour expression passed Vitest but left MapLibre's tile workers stuck on "loading". Check PMTiles changes in a browser, not only in tests.
