#!/usr/bin/env bash
# Run before any manual production deploy: predeploy-check.sh && wrangler ... deploy
# Refuses a tree that would drop someone else's release, or that the next CI deploy would undo.
set -euo pipefail
git fetch --quiet origin main || { echo "STOP: cannot fetch origin/main"; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "STOP: uncommitted or untracked files"; exit 1; }
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || {
  echo "STOP: HEAD $(git rev-parse --short HEAD) is not origin/main $(git rev-parse --short origin/main). Merge and push first, then deploy from origin/main."; exit 1; }
echo "OK: deploying origin/main $(git rev-parse --short HEAD)"
