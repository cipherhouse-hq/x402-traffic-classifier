#!/usr/bin/env bash
# Manual production deploy. The check stops a tree that is not the pushed origin/main head.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/predeploy-check.sh
npx wrangler pages deploy public --project-name cipherhouse-x402-classifier --branch main --commit-hash "$(git rev-parse --short HEAD)"
