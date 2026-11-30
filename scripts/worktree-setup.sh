#!/usr/bin/env bash
# Set up a freshly created worktree: env files, shared source data, dependencies.
#
#   scripts/worktree-setup.sh <main checkout> <worktree>
#
# Called by the WorktreeCreate hook (scripts/claude-worktree-create.sh) using the copy
# *inside the new worktree*, so setup always follows origin/main even when the main
# checkout (where the hook itself runs from) has not been pulled. Safe to re-run by hand.
# Progress goes to /dev/tty; stdout stays empty (the hook's stdout is the worktree path).

set -uo pipefail

REPO_PATH=$1
WORKTREE_PATH=$2

TTY=/dev/tty
log() { { echo "$*" > "$TTY"; } 2>/dev/null || true; }

# Copy gitignored env files. .worktreeinclude is bypassed when the hook
# replaces default git behavior, so handle it explicitly.
# Add a package's .env here when you add one (see AGENTS.md > Adding a workspace package).
ENV_FILES=(
  ".claude/settings.local.json"
  "pkgs/map-preview/.env.local"
)
for f in "${ENV_FILES[@]}"; do
  if [ -f "${REPO_PATH}/$f" ]; then
    mkdir -p "$(dirname "${WORKTREE_PATH}/$f")"
    cp "${REPO_PATH}/$f" "${WORKTREE_PATH}/$f"
  fi
done

# Large source data lives in the gitignored data/raw/ of the main checkout
# (AGENTS.md > Data and licenses). Symlink it instead of re-downloading per worktree.
if [ -d "${REPO_PATH}/data/raw" ] && [ ! -e "${WORKTREE_PATH}/data/raw" ]; then
  mkdir -p "${WORKTREE_PATH}/data"
  ln -s "${REPO_PATH}/data/raw" "${WORKTREE_PATH}/data/raw"
fi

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
  { printf "  - %s\n" "${SETUP_ERRORS[@]}" > "$TTY"; } 2>/dev/null || true
  log "Details: ${LOGFILE}"
else
  log "Worktree ready: ${WORKTREE_PATH}"
fi
exit 0
