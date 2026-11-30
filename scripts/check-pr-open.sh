#!/usr/bin/env bash
# Pre-push guard: refuse to push a branch whose PR is already merged or closed.
# Commits pushed there never reach main (it happened with PR #12's follow-up fix).
# Start a new branch from origin/main instead. Skips silently without gh or network.
set -euo pipefail

branch=${1:-$(git rev-parse --abbrev-ref HEAD)}
if [ "$branch" = "HEAD" ] || [ "$branch" = "main" ]; then exit 0; fi
command -v gh >/dev/null 2>&1 || exit 0

done_prs=$(gh pr list --head "$branch" --state all --json number,state \
  --jq '[.[] | select(.state != "OPEN") | "#\(.number) \(.state)"] | join(", ")' 2>/dev/null) || exit 0
open_prs=$(gh pr list --head "$branch" --state open --json number --jq 'length' 2>/dev/null) || exit 0

if [ -n "$done_prs" ] && [ "$open_prs" = "0" ]; then
  echo "check-pr-open: branch '$branch' belongs to $done_prs." >&2
  echo "Commits pushed here will not reach main. Branch from origin/main and open a new PR:" >&2
  echo "  git switch -c <new-branch> origin/main && git cherry-pick <commits>" >&2
  exit 1
fi
