#!/usr/bin/env bash
# Verification gate — the mechanical "Definition of Done".
#
# Runs the checks affected by the current branch's changes
# (diff against the merge-base with origin/main + untracked files):
#   0. Workspace structure: every package is registered the way AGENTS.md
#      ("Adding a workspace package") requires.
#   1. Biome on the whole tree (JS/TS/JSON).
#   2. For every workspace package with changed (non-Markdown) files, plus every
#      package that depends on it (pnpm dependency graph):
#        - its `verify` script if it defines one, otherwise
#        - its `typecheck` and `test` scripts, whichever exist.
#      Python packages are pnpm packages too: their package.json scripts call
#      `uv run ...` (ruff, pytest), so this script needs no Python branch.
#
# No package is named here: a new package under pkgs/ is picked up
# automatically. Don't add per-package branches — add a `verify` script to that
# package's package.json instead.
#
#   scripts/verify.sh            # affected checks only
#   scripts/verify.sh --all      # every package (slow)
#   scripts/verify.sh --list     # print the plan without running it
#
# Used by humans, the Claude Code Stop hook (.claude/hooks/stop-verify.sh),
# the /execute skill, and CI (.github/workflows/check.yml).

set -uo pipefail

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"

# One run at a time per worktree.
if [ -z "${RYUIKI_VERIFY_LOCKED:-}" ] && command -v flock >/dev/null; then
  export RYUIKI_VERIFY_LOCKED=1
  exec flock "$(git rev-parse --absolute-git-dir)/ryuiki-verify.lock" "$0" "$@"
fi

ALL=0; LIST=0
for arg in "$@"; do
  case "$arg" in
    --all) ALL=1 ;;
    --list) LIST=1 ;;
    *) echo "usage: $0 [--all] [--list]" >&2; exit 64 ;;
  esac
done

BASE=$(git merge-base HEAD "${VERIFY_BASE_REF:-origin/main}" 2>/dev/null || git merge-base HEAD main 2>/dev/null || echo HEAD)
CHANGED=$( { git diff --name-only "$BASE"; git ls-files --others --exclude-standard; } | sort -u | grep . || true)
# Markdown-only edits (docs, AGENTS.md) never trigger package checks.
CODE_CHANGED=$(grep -vE '\.mdx?$' <<<"$CHANGED" || true)

declare -a PLAN=()
add() { PLAN+=("$1|$2"); }

# Workspace packages as "relative/dir<TAB>name<TAB>scripts", deepest dir first.
pkg_table() {
  pnpm list "$@" --depth -1 --json 2>/dev/null | ROOT="$ROOT" node -e '
    const fs = require("fs"), path = require("path");
    const raw = fs.readFileSync(0, "utf8").trim();
    (raw ? JSON.parse(raw) : [])
      .map(p => {
        const s = JSON.parse(fs.readFileSync(path.join(p.path, "package.json"), "utf8")).scripts || {};
        return [path.relative(process.env.ROOT, p.path), p.name, ["verify", "typecheck", "test"].filter(k => s[k]).join(" ")];
      })
      .filter(([d]) => d !== "")
      .sort((a, b) => b[0].length - a[0].length)
      .forEach(r => console.log(r.join("\t")));'
}
ALL_PKGS=$(pkg_table -r)

# --- 0. Workspace structure (cheap, always runs) ----------------------------
STRUCT_ERRORS=()
ROOT_SCRIPTS=$(node -e 'console.log(Object.values(require("./package.json").scripts || {}).join("\n"))')
while IFS=$'\t' read -r dir name scripts; do
  [ -z "$dir" ] && continue
  [ -f "$dir/AGENTS.md" ] || STRUCT_ERRORS+=("$dir: missing AGENTS.md")
  [ "$(cat "$dir/CLAUDE.md" 2>/dev/null)" = "@AGENTS.md" ] || STRUCT_ERRORS+=("$dir: CLAUDE.md must contain exactly '@AGENTS.md'")
  grep -qxF "pnpm --filter $name" <<<"$ROOT_SCRIPTS" || STRUCT_ERRORS+=("$dir: no root package.json alias \"pnpm --filter $name\"")
  [ -n "$scripts" ] || STRUCT_ERRORS+=("$dir: defines none of the scripts verify / typecheck / test, so nothing verifies it")
  grep -qF "\`$dir/AGENTS.md\`" AGENTS.md || STRUCT_ERRORS+=("$dir: not listed under 'Per-package guides' in the root AGENTS.md")
  if [ -f "$dir/pyproject.toml" ] && [ ! -f "$dir/uv.lock" ]; then
    STRUCT_ERRORS+=("$dir: pyproject.toml without uv.lock (run 'uv lock' and commit it)")
  fi
done <<<"$ALL_PKGS"
# A pkgs/* directory with code but no package.json is invisible to this script.
for d in pkgs/*/; do
  d=${d%/}
  [ -d "$d" ] || continue
  # Leftovers that are only gitignored files (.venv, out/ after a branch switch) are not packages.
  [ -n "$(git ls-files --cached --others --exclude-standard -- "$d" | head -n 1)" ] || continue
  [ -f "$d/package.json" ] || STRUCT_ERRORS+=("$d: no package.json, so pnpm (and verify) cannot see it")
done

# --- 1. Biome ----------------------------------------------------------------
add "biome" "npx biome check --no-errors-on-unmatched --files-ignore-unknown=true ."

# --- 2. Workspace packages ---------------------------------------------------
if [ $ALL -eq 1 ]; then
  TARGETS=$ALL_PKGS
else
  CHANGED_DIRS=$(while read -r f; do
      [ -z "$f" ] && continue
      while IFS=$'\t' read -r dir _; do
        [ -z "$dir" ] && continue
        case "$f" in "$dir"/*) echo "$dir"; break ;; esac
      done <<<"$ALL_PKGS"
    done <<<"$CODE_CHANGED" | sort -u)
  FILTERS=()
  for d in $CHANGED_DIRS; do FILTERS+=(--filter "...{$d}"); done
  TARGETS=""
  [ ${#FILTERS[@]} -gt 0 ] && TARGETS=$(pkg_table "${FILTERS[@]}")
fi

while IFS=$'\t' read -r _ name scripts; do
  [ -z "$name" ] && continue
  if grep -qw verify <<<"$scripts"; then
    add "$name verify" "pnpm --filter '$name' run verify"
  else
    grep -qw typecheck <<<"$scripts" && add "$name typecheck" "pnpm --filter '$name' run typecheck"
    grep -qw test <<<"$scripts" && add "$name test" "pnpm --filter '$name' run test"
  fi
done <<<"$TARGETS"

# --- Invariant warnings (not failures: a human/agent must judge) -------------
WARN=()
ADDED=$(git diff --name-only --diff-filter=A "$BASE"; git ls-files --others --exclude-standard)
if cut -f1 <<<"$ALL_PKGS" | sed 's|$|/package.json|' | grep -qxF -f - <<<"$ADDED"; then
  WARN+=("A workspace package was added: walk through AGENTS.md > 'Adding a workspace package'.")
fi
if grep -qiE '\.(tif|tiff|parquet|pmtiles|zip|gpkg|shp)$' <<<"$CHANGED"; then
  WARN+=("Binary geodata in the diff. Source data (J-FlwDir etc.) must not be committed; publish outputs as release assets (AGENTS.md > Data and licenses).")
fi

# --- Run ---------------------------------------------------------------------
echo "verify: base=$(git rev-parse --short "$BASE" 2>/dev/null || echo none) mode=$([ $ALL -eq 1 ] && echo all || echo affected) changed_files=$(grep -c . <<<"$CHANGED" || true)"
for w in "${WARN[@]:-}"; do [ -n "$w" ] && echo "WARN: $w"; done
for e in "${STRUCT_ERRORS[@]:-}"; do [ -n "$e" ] && echo "STRUCTURE: $e"; done

if [ $LIST -eq 1 ]; then
  for p in "${PLAN[@]:-}"; do [ -n "$p" ] && echo "  - ${p%%|*}: ${p#*|}"; done
  exit 0
fi

LOGDIR=$(mktemp -d "${TMPDIR:-/tmp}/ryuiki-verify.XXXXXX")
FAILED=()
for p in "${PLAN[@]:-}"; do
  [ -z "$p" ] && continue
  name=${p%%|*}; cmd=${p#*|}
  log="$LOGDIR/$(tr ' /@' '___' <<<"$name").log"
  start=$(date +%s)
  if bash -c "$cmd" >"$log" 2>&1; then
    echo "PASS  $name ($(( $(date +%s) - start ))s)"
  else
    echo "FAIL  $name ($(( $(date +%s) - start ))s)  -> $cmd"
    FAILED+=("$name|$log")
  fi
done

if [ ${#FAILED[@]} -gt 0 ]; then
  echo
  for f in "${FAILED[@]}"; do
    echo "===== ${f%%|*} (last 60 lines; full log: ${f#*|}) ====="
    tail -n 60 "${f#*|}"
  done
fi
if [ ${#FAILED[@]} -gt 0 ] || [ ${#STRUCT_ERRORS[@]} -gt 0 ]; then
  echo
  echo "verify: FAILED (checks: ${#FAILED[@]}, structure: ${#STRUCT_ERRORS[@]})"
  exit 1
fi
echo "verify: OK"
