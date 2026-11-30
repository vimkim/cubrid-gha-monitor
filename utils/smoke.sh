#!/usr/bin/env bash
set -euo pipefail

repo_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)

if [[ -z "${PLAYWRIGHT_MODULE:-}" && ! -d "$repo_dir/node_modules/playwright" ]]; then
    fallback="$HOME/.local/share/mermaid-validation/node_modules/playwright"
    if [[ -d "$fallback" ]]; then
        export PLAYWRIGHT_MODULE="$fallback"
    fi
fi

exec node "$repo_dir/tests/smoke.mjs" "$@"
