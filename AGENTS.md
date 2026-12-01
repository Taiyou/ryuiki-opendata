# AGENTS.md

Guidance for coding agents (Claude Code, Codex, Copilot, ...) working in this repository.

> `CLAUDE.md` in each directory is a one-line `@AGENTS.md` import. **Edit `AGENTS.md`, never `CLAUDE.md`.** Claude-Code-only mechanics (hooks, skills, subagents) live under `.claude/`.

## What this repository is

The **factory** for 流域オープンデータカタログ (watershed open-data catalog). Read the plans before working:

- `docs/proposal.md` — the whole project: watershed IDs → catalog (KUKAN) → MCP/API. The catalog itself (KUKAN) is run as-is and is **not** in this repo.
- `docs/watershed-map-plan.md` — the first deliverable: open nested watershed polygons + permanent IDs (Pfafstetter), computed from J-FlwDir for all of Japan (prototyped on the 相模川 system).

When a plan and a request disagree, ask before implementing. Update the plan in the same PR when a decision changes it.

## Required workflow (agent loop)

Rules that must hold are enforced by hooks/scripts, not just by this text. When a rule here and an enforcement mechanism disagree, fix one of them in the same PR.

| Rule                                                                                                   | Enforced by                                         |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| Do not edit the main checkout while it is on `main`                                                    | `.claude/hooks/guard-main-checkout.sh` (PreToolUse) |
| Not done until `scripts/verify.sh` exits 0                                                             | `.claude/hooks/stop-verify.sh` (Stop)               |
| Biome on commit                                                                                        | Lefthook (`lefthook.yaml`)                          |
| Never push to a branch whose PR is merged/closed (start a new branch from `origin/main`)               | Lefthook pre-push → `scripts/check-pr-open.sh`      |
| Same `scripts/verify.sh` on every PR, and `--all` on every push to `main`                              | GitHub Actions `check.yml`                          |
| Every workspace package is registered (AGENTS.md, CLAUDE.md, root alias, a check script, listed below) | `scripts/verify.sh` structure check                 |

### 1. Start in a worktree

- Every change starts in a worktree branched from a fresh `origin/main`: `claude --worktree issue/<n>` from the shell, or `EnterWorktree` inside a session. The `WorktreeCreate` hook creates the worktree, then runs `scripts/worktree-setup.sh` **from the new worktree** (so setup follows `origin/main` even if the main checkout is stale): copies `.claude/settings.local.json`, symlinks `data/raw/` from the main checkout (large source data is downloaded once), runs `pnpm install --frozen-lockfile` and `uv sync --frozen` for every Python package. Re-run it by hand to repair a worktree: `scripts/worktree-setup.sh <main checkout> .`.
- Uncommitted changes on `main` → `git stash -u`, create the worktree, `git stash pop` there.
- To stack on another branch: `RYUIKI_WORKTREE_BASE_REF=<ref> claude --worktree ...`.

### 2. Write down "done" before coding

State 3–7 acceptance criteria that a machine or a quick manual check can decide (test names, commands, output files, numeric tolerances such as "相模川 area within ±5% of the published value"). If only the user can decide something (licence calls, ID scheme, thresholds), ask once, up front, with every open question together.

### 3. Implement → verify → fix (the loop)

- `scripts/verify.sh` is the Definition of Done. It diffs against `origin/main`, runs Biome, and for every changed package **and every package depending on it** runs that package's `verify` script, or else its `typecheck` + `test`. Packages are discovered from `pnpm-workspace.yaml`; give a package special checks via a `verify` script in its `package.json`, not by editing `verify.sh`. `--list` shows the plan, `--all` runs everything.
- The Stop hook runs it whenever code changed and blocks the turn with the failure output, at most `RYUIKI_VERIFY_MAX_ATTEMPTS` (default 3) times in a row; after that, report the remaining failure instead of claiming done. Opt out for exploratory sessions with `RYUIKI_SKIP_STOP_VERIFY=1`.
- Fix root causes. **Never delete, skip, or weaken a test or check to get green**, and never `--no-verify`.
- For multi-session work, open a Draft PR early and keep its body checklist as the progress log.

### 4. Self-review with a separate reviewer

1. `/simplify`.
2. `reviewer` subagent (`.claude/agents/reviewer.md`) — give it the diff and the acceptance criteria, **not your conclusions**. `/code-review` may be used too.
3. Re-run `scripts/verify.sh`; drop out-of-scope changes.

### 5. Commit → push → PR without asking

Once steps 3–4 pass, commit, push, and open the PR without asking (the `/execute` skill does steps 1–5).

- Check `gh pr list --head <branch> --state all` first, so you never push to a merged/closed PR.
- Commit/PR title: `feat(<pkg>): 〜`, `fix(<pkg>): 〜`, `chore: 〜`, `docs: 〜` (short, Japanese OK).
- PR body follows `.github/PULL_REQUEST_TEMPLATE.md`: `Resolves #<n>`, acceptance-criteria checklist, `verify.sh` PASS lines, and a **data/licence impact** line (or "なし"). Map/UI changes get a screenshot attached with `gh pr create|edit --attach` (gh ≥ 2.99); never commit screenshots.
- One task per PR. Independent tasks → separate worktrees and PRs.
- A PR stacked on another branch: say "merge #<lower> first" in its body, and once the lower PR merges, run `gh pr edit <n> --base main` before it is merged — GitHub does not retarget while the old base branch exists, so #19 merged into a dead branch instead of `main`. Changing the base does not start `check.yml` (a PR into a non-`main` base never ran it either), so then merge `origin/main` into the branch and push (#36).

### 6. Babysit the PR until it is mergeable

`/pr-watch <n>` (or `/loop /pr-watch <n>`): resolve conflicts, fix failing CI from `gh run view --log-failed`, answer every unresolved review thread, then resolve it. **Do not merge, publish data, or make licence decisions** — hand those to a human with a PR comment.

### 7. Compound: feed lessons back into the harness

When an agent makes a mistake, fix the environment so it cannot recur.

- Per PR (`/execute` step 6): if you were corrected, asked to explain, or hit the same failure twice, add the fix **in the same PR**, choosing the strongest place: hook → `verify.sh`/test → skill/`reviewer` → `AGENTS.md` (one or two lines). Personal preferences go to the user's own memory, not the repo.
- Across sessions (`/retro`, weekly): `node scripts/retro-signals.mjs` extracts each typed message with the agent's preceding context. Judge meaning in context, confirm doubtful cases with the person, then open a PR with evidence-backed changes and deletions. Never paste transcript text into a PR.
- Every rule should trace back to a real failure; delete rules nothing points to.

### Escalate instead of looping

Stop and ask when: the same check fails 3 times for different reasons, the fix needs a spec/licence decision, data would be published, or the change grows beyond the issue's scope.

## Data and licenses

- Code: MPL-2.0. Data we publish: CC BY 4.0, crediting every source used, with source URL and licence in its metadata.
- `data/raw/<source>/<version>/` — input data. Gitignored, never committed; worktrees share it by symlink.
- `data/<dataset>/` — data this repo builds and publishes (the watershed map). Committed, so the PR shows what changes. Large binaries go to release assets.
- Catalog-factory output (data clipped from other sources) is **not** committed: it is uploaded to KUKAN as a private draft, and a human reviews and publishes it there (`docs/catalog-factory-plan.md`).
- Use only openly licensed sources. New sources and licence decisions are reviewed by a human — in the PR for repo-built data, on the KUKAN draft for factory output.
- Published IDs are permanent: never renumber or reuse them.
- Source-specific details (where to get it, credits, caveats) live in the AGENTS.md of the package that uses it.

## Per-package guides

Each workspace package has its own `AGENTS.md`. **Read the relevant one before working in a package.** Add each new package here as `` `<dir>/AGENTS.md` — <one line> `` (usually `pkgs/<name>`).

- `pkgs/map-preview/AGENTS.md` — Vite + React + MapLibre viewer that overlays watershed GeoJSON outputs on a MapTiler base map; local dev, or a static Vercel deploy of `data/watersheds/`
- `pkgs/generate-watershed-polygon/AGENTS.md` — Python/uv pipeline: J-FlwDir → nested watershed polygons + provisional IDs for all of Japan, and GeoParquet/PMTiles
- `pkgs/catalog-factory/AGENTS.md` — remote MCP (Vercel Functions) for registering watershed data as private KUKAN drafts: the guide, the authoritative watershed polygon, and the caller's KUKAN token
- `pkgs/watershed-api/AGENTS.md` — REST API (`/v0`) + MCP (`/mcp`, stdio) that resolve watershed IDs by ID, name and location; Vercel Functions reading the released PMTiles by Range
- `agent-plugins/AGENTS.md` — plugins we distribute (Agent Plugins + Claude Code formats; the root `.claude-plugin/marketplace.json` lists them): `datafactory` bundles the two MCP servers and a registration skill

## Monorepo layout

pnpm workspace (`pnpm-workspace.yaml` → `pkgs/*`, plus `agent-plugins`). Node 24 (`.nvmrc`), `pnpm@10.15.0`. Root scripts delegate via `pnpm --filter`; always run from the repo root using those aliases:

```
pnpm <alias> <script>     # → pkgs/<name>   (aliases are added with each package)
pnpm map-preview dev      # → pkgs/map-preview: http://localhost:5174
pnpm generate-watershed-polygon build:japan    # → data/watersheds/japan/ (+ local out/japan/)
pnpm watershed-api dev    # → pkgs/watershed-api: http://localhost:5175/v0/meta, /mcp
pnpm catalog-factory dev  # → pkgs/catalog-factory: http://localhost:5176/mcp
pnpm agent-plugins test   # → agent-plugins: checks the distributed plugins
pnpm verify               # = scripts/verify.sh
```

**Node/TypeScript first.** Use Python only where the ecosystem has no real Node equivalent — the raster hydrology for the watershed map (pyflwdir, rasterio). A Python package is still a pnpm package: it has a `package.json` whose scripts call `uv run ...` (e.g. `"verify": "uv run ruff check . && uv run pytest"`), plus `pyproject.toml` and a committed `uv.lock`. That keeps `verify.sh`, CI and the worktree hook language-agnostic.

## Tooling

- **Biome** formats/lints JS/TS/JSON (`pnpm biome:check`). **Lefthook** runs it on commit. Python packages use ruff + pytest through their own scripts.
- **Add dependencies with `pnpm --filter <pkg> add <name>`** (Python: `uv add <name>`), never by hand-writing a version into `package.json`/`pyproject.toml`, so new packages start on the latest release.
- **TypeScript strict** everywhere; each package has its own `tsconfig.json`. Tests: Vitest (Node), pytest (Python).

## Adding a workspace package

`verify.sh` and CI pick up a new package automatically, but the rest of the repo does not. Do all of this in the PR that adds it — items marked ✔ fail `verify.sh` if missing:

- ✔ `package.json` (also for Python packages), `AGENTS.md` (stack, commands, invariants), and `CLAUDE.md` containing only `@AGENTS.md`.
- ✔ A `typecheck` and/or `test` script — or a `verify` script.
- ✔ A root `package.json` alias (`"<alias>": "pnpm --filter <name>"`).
- ✔ An entry under "Per-package guides" above.
- ✔ Python: `pyproject.toml` with a committed `uv.lock`.
- Gitignored env files → add to `ENV_FILES` in `scripts/claude-worktree-create.sh`, and ship an `.env.example`.
- Generated or build-output directories → `.gitignore` (Biome follows it).
