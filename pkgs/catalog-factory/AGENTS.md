# pkgs/catalog-factory

The KUKAN registration factory (plan: `docs/catalog-factory-plan.md`, issues #31–#33): a remote MCP server (Streamable HTTP) that is the factory's only entry point. Agents do the data work in their own environment; this server hands out the rules (the guide), the authoritative watershed polygon, and (#33) writes private KUKAN drafts with the caller's own KUKAN token. No LLM calls inside tools, no data processing, no publish/delete.

## Stack

Node 24 + TypeScript (strict), Vercel Functions via the Build Output API (esbuild bundle, same as `pkgs/watershed-api`). `@modelcontextprotocol/sdk` + `zod`, `hyparquet` + `hyparquet-compressors` (ZSTD) read the released GeoParquet by HTTP Range. Watershed attributes, ID rules and the Node adapter come from `@ryuiki/watershed-api` (workspace dependency: a change there re-runs this package's verify). Tests: Vitest.

## Commands (from the repo root)

```
pnpm catalog-factory dev        # http://localhost:5176/mcp, /mcp/<token>, /geometry/<id>.geojson
pnpm catalog-factory typecheck
pnpm catalog-factory test       # Vitest, no network (test/fixtures/watersheds-sample.parquet)
pnpm catalog-factory build      # .vercel/output/: functions/api/factory.func, static/, config.json
pnpm catalog-factory verify     # typecheck + test + build + scripts/check-build.mjs (runs the built function behind config.json's routes)
```

`WATERSHED_PARQUET=<URL or local file>` replaces the release parquet (`gh release download <tag> -p watersheds.parquet` for offline work).

## Layout

- `src/mcp.ts` — tools `read_guide`, `get_watershed_geometry`; resource `guide://registration`; `handleMcp` builds a fresh server per request with a `RequestContext` (`kukanToken()` throws `MissingTokenError` when none was sent).
- `src/token.ts` — the KUKAN token from `Authorization: Bearer` or `/mcp/<token>` (both → same value; two different ones → 400).
- `src/guide.ts` — the guide text and the limits it states. `validate_draft` (#33) must check the same rules: change both together.
- `src/geometry.ts` — `GeometryReader`: finds the row group whose `bbox` statistics contain the unit's outlet (from `watershed_ids.csv`), reads its `watershed_id` chunk, then the one row. `areaKm2` uses pyflwdir's sphere (R = 6,371,000 m), so it equals `area_km2` for the cell outlines.
- `src/factory.ts` — `Factory`: `geometryInfo` (tool body: `geojson_url`, the parquet URL, `clip_geometry`, `clip_credit`), `geometryFeature` (the GeoJSON). `src/http.ts` routes; `src/load.ts` wires the release; `src/vercel/functions.ts` is the bundle entry.
- The outlet assumption holds for every unit of `watersheds-japan-v0-2026-12-01` (24,551/24,551 outlets inside their row group's bbox, checked 2026-12-01). When the pin moves, re-check it; a miss shows up as 500 `data_mismatch`.
- The parquet is the one in the release `pkgs/watershed-api/release.json` pins (same run as its PMTiles and the committed CSV). Bump that pin and both servers move together.
- `test/fixtures/watersheds-sample.parquet` — 15 rows cut from the release by `test/fixtures/make_fixture.py` (row group 0 is a false candidate on purpose). Committed by a `.gitignore` exception; regenerate it instead of editing.

## Connecting a client

The token is the contributor's own KUKAN API token (KUKAN UI → API tokens; give it an expiry). It is never a tool argument.

- **Claude Code**: `claude mcp add --transport http ryuiki-factory https://<deploy>/mcp --header "Authorization: Bearer <KUKAN token>"` (Codex and other clients that take headers: the same header).
- **Claude Chat (web) / Cowork**: Settings → Connectors → Add custom connector. As of 2026-12, the "Request headers" section of that dialog is a beta that only some organizations see, with header names approved by Anthropic ([docs](https://claude.com/docs/connectors/custom/remote-mcp)). If you see it, choose "No sign-in" and add `Authorization: Bearer <KUKAN token>`; otherwise register `https://<deploy>/mcp/<KUKAN token>` as the URL. The URL is then a credential: do not share it or screenshot it.

## Deploy (Vercel)

A separate Vercel project: Root Directory `pkgs/catalog-factory`, "Include files outside the root directory" on (the bundle inlines `../../data/watersheds/japan`), Framework Other, Node 24; `vercel.json` runs `pnpm build` and Vercel deploys `.vercel/output/` as-is. No secrets and no env vars (tokens come with each request).

After the first deploy, in the project's Firewall add a **Rate limit** custom rule: If Request Path starts with `/mcp` or `/geometry`, Fixed window 60 s, 120 requests, keyed by IP, action Too Many Requests (429). Vercel's request logs may keep the `/mcp/<token>` path: that is why tokens must expire. Deploying publishes the v0 IDs and the factory: a human decides that.

## Invariants

- Never log request URLs or paths (`/mcp/<token>` is a credential), never put the token in a tool result, never store it.
- Polygons are never simplified here; the tool returns where to GET them, not the polygon (models should not carry geometry).
- The guide says what a draft must satisfy, never how to make it (no per-source recipes).
- Tests never touch the network or KUKAN.
- v0 watershed IDs go only to the test KUKAN, never production.
