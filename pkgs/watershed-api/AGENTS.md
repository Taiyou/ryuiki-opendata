# pkgs/watershed-api

The watershed reference service (issue #26): resolve watershed IDs by ID, name and location, as a REST API (`/v0/*`, OpenAPI 3.1 at `/v0/openapi.json`) and MCP (Streamable HTTP at `/mcp`, or stdio). Read-only, no auth, no rate limit. Catalog search stays in KUKAN; this only resolves watersheds.

## Stack

Node 24 + TypeScript (strict), Vercel Functions via the Build Output API (esbuild bundles, so Vercel never compiles our TypeScript: TS 7 has no compiler API and our imports have no extensions). `pmtiles` + `@mapbox/vector-tile` read polygons, `polygon-clipping` stitches tile pieces, `@modelcontextprotocol/sdk` + `zod` for MCP. Tests: Vitest. `tsx` runs the local server and the stdio server.

## Commands (from the repo root)

```
pnpm watershed-api dev          # http://localhost:5175/v0/meta, /mcp (same routes as the deploy)
pnpm watershed-api mcp:stdio    # MCP over stdio for local clients
pnpm watershed-api typecheck
pnpm watershed-api test         # Vitest, no network (in-memory PMTiles fixture)
pnpm watershed-api build        # .vercel/output/ (Build Output v3): functions/api/{v0,mcp}.func, static/, config.json
pnpm watershed-api verify       # typecheck + test + build + scripts/check-build.mjs (runs the built functions behind config.json's routes)
```

`WATERSHED_PMTILES=<URL or local file>` replaces the pinned release (e.g. a local `build:distribution` output).

## Layout

- `src/service.ts` — `WatershedService`: `meta`, `get`, `search`, `locate`, `intersect`, `geometry`. Each returns `{ status, body }`; **REST and MCP both call these, so their bodies are identical** (a test compares them). Every body, errors included, carries `id_version`, `id_status`, `source_version`, `credit`, `license` (`envelope`).
- `src/rest.ts` (routing, CORS), `src/mcp.ts` (4 tools + `watershed://{id}` + `info://watershed-id-spec`; stateless transport, a fresh server per request), `src/openapi.ts` (the spec of record; keep it in step with `rest.ts`).
- `src/watershedIndex.ts` — attribute index from `watershed_ids.csv` (+ `retired_ids.csv`): ancestors, children, search.
- `src/tiles.ts` — `PMTilesReader`: decodes the `watersheds` layer to lon/lat polygons. Boundary segments lying wholly in the tile buffer (clip edges) are dropped for distances.
- `src/load.ts` — builds the service from the repo's `data/watersheds/japan/`; PMTiles from the release pinned in `release.json`, read by HTTP Range (nothing is downloaded whole). `bytes`/`sha256` there are for humans bumping the pin; they are not checked at runtime.
- `src/vercel/functions.ts` — the function entries; the CSV/JSON are inlined into the bundle (`loader: text`), so nothing is read from disk. `scripts/build.mjs` writes the routes (`/v0/*` → `/api/v0?__path=*`, `/mcp` → `/api/mcp`); `src/node.ts` adapts Node (req, res) to Web Request/Response for these and for `scripts/serve.ts`.

## How queries use the tiles

- `locate`: one z12 tile (z12 holds all 4 levels). Each unit is simplified on its own, so near a boundary levels can disagree: the longest parent→child chain wins (`deepestChain`), the list is filled from the index (so it always matches `catalog_tags`), and the disagreement sets `near_boundary`. When the tile edge is closer than the boundary found, the neighbouring tiles are read too (a tile drops boundary lying in its buffer). Outside every polygon → the nearest level-1 unit by boundary distance over 3×3 tiles, zooming out (12 → 10 → 8 → 6) until the hit is within one tile width. `near_boundary` = within 30 m (`NEAR_BOUNDARY_M`); the grid (~30 m) limits precision anyway.
- `intersect`: the highest zoom (≥ z9 and the level's `LEVEL_MINZOOM`) whose tiles over the input's bbox number ≤ 16; else 413.
- `geometry`: bbox from the coarsest tiles holding the unit (the level's min zoom, deeper for units too small to survive there), padded by 4× that zoom's tolerance (coarse outlines lie inside the true one), then pieces at the highest zoom with ≤ 32 tiles, each clipped to its tile and unioned. `tolerance_m` says how coarse it is.
- A tile ID missing from the index → 500 `data_mismatch`: the PMTiles release and `watershed_ids.csv` are of different runs (`watersheds-japan-2026-12-01` still holds tile keys such as `n35e139-002`; `watersheds-japan-v0-2026-12-01` holds the codes). Whenever `watershed_ids.csv` changes, a human publishes a release from `build:distribution` on that merge and bumps `release.json` (tag, bytes, sha256 from `gh release view <tag> --json assets`) in the same PR.

## Deploy (Vercel)

A separate Vercel project from `map-preview`: Root Directory `pkgs/watershed-api`, "Include files outside the root directory" on (the bundle inlines `../../data/watersheds/japan`), Framework Other, Node 24; `vercel.json` sets `pnpm build`, which leaves `.vercel/output/` for Vercel to deploy as-is. No secrets. Deploying publishes the v0 IDs: a human decides that.

## Invariants

- v0 is a demo: `id_status` stays as the data says (`provisional`); tool descriptions and `/v0/meta` say it ends with v1. Do not build v0 → v1 mappings or permanent URIs on v0 (issue #26).
- Tool descriptions must tell clients not to parse IDs (use `parent_id`, `ancestors`, `pfafstetter`) and carry the urban-drainage caveat (a test checks).
- No database and no polygons in the function: attributes from the CSV, geometry only via Range reads of the release.
- Errors are JSON with the envelope too: uncaught failures (PMTiles Range reads) become 502 `upstream_error` in REST and MCP. Exceptions: `OPTIONS` (204, no body), `/v0/openapi.json` (credit as `x-credit`, `x-license`, …), and MCP protocol errors produced by the SDK.
- Tests never touch the network: use `test/fixture.ts` (in-memory PMTiles with real IDs over the committed CSV).
