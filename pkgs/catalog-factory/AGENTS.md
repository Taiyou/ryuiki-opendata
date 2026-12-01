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

`WATERSHED_PARQUET=<URL or local file>` replaces the release parquet (`gh release download <tag> -p watersheds.parquet` for offline work). `KUKAN_URL` (e.g. `http://localhost:3000`) and `KUKAN_ORG` (default `ryuiki-opendata`) say where the write tools write; without `KUKAN_URL` they answer 503 `no_kukan`.

## Layout

- `src/mcp.ts` — tools `read_guide`, `get_watershed_geometry`, and the write tools `create_or_update_draft`, `get_upload_url`, `complete_upload`, `tag_watersheds`, `validate_draft`; resource `guide://registration`; `handleMcp` builds a fresh server per request with a `RequestContext` (`kukanToken()` throws `MissingTokenError` when none was sent).
- `src/token.ts` — the KUKAN token from `Authorization: Bearer` or `/mcp/<token>` (both → same value; two different ones → 400).
- `src/guide.ts` — the guide text and the limits it states. `src/rules.ts` (`validatePackage`) checks the same rules' _form_: change both together. **Licence judgement is not in the tools** (decided 2026-12-01): whether a source may be published is the agent's call, guided by the guide, and the reviewer's — do not add licence allow/deny checks to `validate_draft` or the writer.
- `src/kukan.ts` — `KukanClient`, the `/api/v1` routes used (camelCase; `extras` is an object; a draft PUT is partial but replaces `extras` whole, so the writer always sends the merged object). Never add publish/delete/purge or `/api/3`.
- `src/writer.ts` — `Writer`: KUKAN's `PUT /packages/{id}` also updates _active_ packages (as a full replacement), so every PUT re-reads the draft right before it and sends the whole body (name, title, notes, licenseId, ownerOrg, extras). Any org editor may update another contributor's factory draft (KUKAN's draft access); `creatorUserId` stays the first author. Every write first refuses a published package of that name (409 `published`) or a draft without `extras.factory` (409 `not_factory_draft`). `ownerOrg` and `factory` are set by the server, `licenseId` by the agent (`license_id`, default `CC-BY-4.0`, kept on later updates); `watershed_ids`/`watershed_id_version`/`watershed_tagging` only by `tag_watersheds`. KUKAN sets `creatorUserId` from the caller's token. Resources carry `extras.factory_role` (`data` / `processing_record`).
- `tag_watersheds`: `clip` must name its `watershed_id` (other taggings must not) → that unit + ancestors, after checking the data touches that very unit (at the deepest level the extent's tiles allow); otherwise level by level while exactly one unit is hit (several level-1 systems → all of them). Uses watershed-api's `intersect` (PMTiles).
- `src/geometry.ts` — `GeometryReader`: finds the row group whose `bbox` statistics contain the unit's outlet (from `watershed_ids.csv`), reads its `watershed_id` chunk, then the one row. `areaKm2` uses pyflwdir's sphere (R = 6,371,000 m), so it equals `area_km2` for the cell outlines.
- `src/factory.ts` — `Factory`: `geometryInfo` (tool body: `geojson_url`, the parquet URL, `clip_geometry`, `clip_credit`), `geometryFeature` (the GeoJSON). `src/http.ts` routes; `src/load.ts` wires the release; `src/vercel/functions.ts` is the bundle entry.
- The outlet assumption holds for every unit of `watersheds-japan-v0-2026-12-01` (24,551/24,551 outlets inside their row group's bbox, checked 2026-12-01). When the pin moves, re-check it; a miss shows up as 500 `data_mismatch`.
- The parquet is the one in the release `pkgs/watershed-api/release.json` pins (same run as its PMTiles and the committed CSV). Bump that pin and both servers move together.
- `test/fixtures/watersheds-sample.parquet` — 15 rows cut from the release by `test/fixtures/make_fixture.py` (row group 0 is a false candidate on purpose). Committed by a `.gitignore` exception; regenerate it instead of editing.

## Connecting a client

The token is the contributor's own KUKAN API token (KUKAN UI → API tokens; give it an expiry). It is never a tool argument.

- **Claude Code**: `claude mcp add --transport http ryuiki-factory https://<deploy>/mcp --header "Authorization: Bearer <KUKAN token>"` (Codex and other clients that take headers: the same header).
- **Claude Chat (web) / Cowork**: Settings → Connectors → Add custom connector. As of 2026-12, the "Request headers" section of that dialog is a beta that only some organizations see, with header names approved by Anthropic ([docs](https://claude.com/docs/connectors/custom/remote-mcp)). If you see it, choose "No sign-in" and add `Authorization: Bearer <KUKAN token>`; otherwise register `https://<deploy>/mcp/<KUKAN token>` as the URL. The URL is then a credential: do not share it or screenshot it.

## Trying it against a local KUKAN

The test KUKAN is disposable and may hold v0 IDs. In a KUKAN checkout (v0.51.1): `docker compose up -d postgres minio minio-init opensearch`, `pnpm --filter @kukan/db db:migrate`, `pnpm build` (dev mode needs the packages' `dist/`), `pnpm dev` (API at `http://localhost:3000`, MinIO presigned URLs at `localhost:9000`). Create users with `KUKAN_USER_PASSWORD=… pnpm db:create-user --email … --name … [--role sysadmin]`; API tokens can only be made from a signed-in session (`POST /api/auth/sign-in/email`, then `POST /api/v1/api-tokens` with the cookie). As the sysadmin, `POST /api/v1/organizations {"name":"ryuiki-opendata"}` and add the contributor with `POST /api/v1/organizations/ryuiki-opendata/members {"user_id","role":"editor"}`. Then `KUKAN_URL=http://localhost:3000 pnpm catalog-factory dev` and connect with the contributor's token.

## Deploy (Vercel)

A separate Vercel project: Root Directory `pkgs/catalog-factory`, "Include files outside the root directory" on (the bundle inlines `../../data/watersheds/japan`), Framework Other, Node 24; `vercel.json` runs `pnpm build` and Vercel deploys `.vercel/output/` as-is. No secrets (tokens come with each request); set `KUKAN_URL` (and `KUKAN_ORG` if not `ryuiki-opendata`) to the test KUKAN, which must be reachable from Vercel. Never point it at the production KUKAN while IDs are v0.

After the first deploy, in the project's Firewall add a **Rate limit** custom rule: If Request Path starts with `/mcp` or `/geometry`, Fixed window 60 s, 120 requests, keyed by IP, action Too Many Requests (429). Vercel's request logs may keep the `/mcp/<token>` path: that is why tokens must expire. Deploying publishes the v0 IDs and the factory: a human decides that.

## Invariants

- Never log request URLs or paths (`/mcp/<token>` is a credential), never put the token in a tool result, never store it.
- Polygons are never simplified here; the tool returns where to GET them, not the polygon (models should not carry geometry).
- The guide says what a draft must satisfy, never how to make it (no per-source recipes).
- Tests never touch the network or KUKAN: `test/fakeKukan.ts` is an in-memory KUKAN (draft access, creatorUserId, extras replaced on PUT, presigned upload) that also records calls, so tests assert publish/delete are never called.
- v0 watershed IDs go only to the test KUKAN, never production.
