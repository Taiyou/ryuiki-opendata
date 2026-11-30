# pkgs/map-preview

Local-only viewer for checking watershed outputs on top of OpenStreetMap. Not deployed.

## Stack

Vite + React + TypeScript + MapLibre GL. Base map: OSM raster tiles (`tile.openstreetmap.org`, attribution required; fine for light local use, not for a public deployment).

## Commands (from the repo root)

```
pnpm map-preview dev        # http://localhost:5174
pnpm map-preview typecheck
pnpm map-preview test       # Vitest
pnpm map-preview build
```

## How it finds data

- The dev server (`vite.config.ts`) exposes `GET /__layers` (list) and `GET /__layers/<id>` (file). It lists every `*.geojson` under the repo-root `data/watersheds/` (published, committed), `out/` and `pkgs/*/out/` (local, gitignored). `resolveLayer` serves only listed files.
- GeoJSON can also be dropped onto the page.
- Features are coloured by `watershed_id` (stable hash). If they carry a numeric `level`, a level selector appears: the selected level is filled with thin outlines, and every shallower (parent) level is drawn as thick lines on top (`levelView`). The default is the second-shallowest level. Clicking shows the properties (keys starting with `_` are hidden).

## Invariants

- Pipelines write viewer-ready WGS84 GeoJSON into one of those directories; this viewer must keep working without code changes when a new output appears.
- Keep pure logic in `src/decorate.ts` / `server/layers.ts` with tests; `App.tsx` stays thin.
