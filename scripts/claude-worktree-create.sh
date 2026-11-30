#!/usr/bin/env bash
# Claude Code WorktreeCreate hook (pnpm workspace, some packages use uv/Python).
#
# Contract (https://code.claude.com/docs/en/hooks):
#   - Receives JSON on stdin with a `.name` field (the requested worktree name).
#   - MUST print the absolute worktree path on stdout (and nothing else).
#   - Progress output goes to /dev/tty so it does not pollute stdout.
#   - Non-zero exit aborts worktree creation.

set -euo pipefail

INPUT=$(cat)
NAME=$(echo "$INPUT" | jq -r '.name')
REPO_PATH="$CLAUDE_PROJECT_DIR"
WORKTREE_PATH="${REPO_PATH}/.claude/worktrees/${NAME}"
BRANCH="worktree-${NAME}"
# Default to a fresh origin/main so a PR never picks up unrelated local commits.
# Override with RYUIKI_WORKTREE_BASE_REF=HEAD (or any ref) when stacking work.
BASE_REF="${RYUIKI_WORKTREE_BASE_REF:-origin/main}"

TTY=/dev/tty
log() { echo "$*" > "$TTY" 2>/dev/null || true; }

mkdir -p "${REPO_PATH}/.claude/worktrees"

if [ "$BASE_REF" = "origin/main" ]; then
  log "Fetching origin/main..."
  git -C "$REPO_PATH" fetch --quiet origin main >/dev/null 2>&1 || log "  fetch failed; using local origin/main"
fi

log "Creating worktree '${NAME}' from ${BASE_REF}..."
if git -C "$REPO_PATH" rev-parse --verify "$BRANCH" >/dev/null 2>&1; then
  git -C "$REPO_PATH" worktree add "$WORKTREE_PATH" "$BRANCH" >/dev/null 2>&1
else
  git -C "$REPO_PATH" worktree add -b "$BRANCH" "$WORKTREE_PATH" "$BASE_REF" >/dev/null 2>&1
fi

# Copy gitignored env files. .worktreeinclude is bypassed when this hook
# replaces default git behavior, so handle it explicitly.
# Add a package's .env here when you add one (see AGENTS.md > Adding a workspace package).
ENV_FILES=(
  ".claude/settings.local.json"
)
for f in "${ENV_FILES[@]}"; do
  if [ -f "${REPO_PATH}/$f" ]; then
    mkdir -p "$(dirname "${WORKTREE_PATH}/$f")"
    cp "${REPO_PATH}/$f" "${WORKTREE_PATH}/$f"
  fi
done

# Large source data (e.g. J-FlwDir tiles under pkgs/*/data/raw) is gitignored and
# must not be re-downloaded per worktree: symlink it from the main checkout.
for raw in "${REPO_PATH}"/pkgs/*/data/raw; do
  [ -d "$raw" ] || continue
  rel=${raw#"${REPO_PATH}/"}
  mkdir -p "$(dirname "${WORKTREE_PATH}/$rel")"
  [ -e "${WORKTREE_PATH}/$rel" ] || ln -s "$raw" "${WORKTREE_PATH}/$rel"
done

LOGFILE="${WORKTREE_PATH}/.worktree-setup.log"
SETUP_ERRORS=()

log "Running pnpm install (output: ${LOGFILE})..."
(cd "$WORKTREE_PATH" && pnpm install --frozen-lockfile) >> "$LOGFILE" 2>&1 \
  || SETUP_ERRORS+=("pnpm install failed")

for py in "${WORKTREE_PATH}"/pkgs/*/pyproject.toml; do
  [ -f "$py" ] || continue
  dir=$(dirname "$py")
  log "Running uv sync in ${dir#"${WORKTREE_PATH}/"}..."
  (cd "$dir" && uv sync --frozen) >> "$LOGFILE" 2>&1 \
    || SETUP_ERRORS+=("uv sync failed in ${dir#"${WORKTREE_PATH}/"}")
done

if [ ${#SETUP_ERRORS[@]} -gt 0 ]; then
  log "Worktree created with warnings:"
  printf '  - %s\n' "${SETUP_ERRORS[@]}" > "$TTY" 2>/dev/null || true
  log "Details: ${LOGFILE}"
else
  log "Worktree ready: ${WORKTREE_PATH}"
fi

# THE ONLY thing on stdout — Claude parses this as the worktree path.
echo "$WORKTREE_PATH"
