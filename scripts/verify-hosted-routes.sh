#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
pnpm run build
node --test dist/test/{jupiter-real-routes,dry-run-swap-quotes,data-fee-coverage}.test.js
