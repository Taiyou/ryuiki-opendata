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
log() { { echo "$*" > "$TTY"; } 2>/dev/null || true; }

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

# Run the setup script from the *new worktree* (origin/main), not from this checkout:
# the main checkout may not have been pulled, and its copy of the setup can be stale.
SETUP="${WORKTREE_PATH}/scripts/worktree-setup.sh"
if [ -x "$SETUP" ]; then
  "$SETUP" "$REPO_PATH" "$WORKTREE_PATH" >/dev/null || log "setup failed; see ${WORKTREE_PATH}/.worktree-setup.log"
else
  log "No ${SETUP#"${WORKTREE_PATH}/"} in this branch; skipped setup."
fi

# THE ONLY thing on stdout — Claude parses this as the worktree path.
echo "$WORKTREE_PATH"
