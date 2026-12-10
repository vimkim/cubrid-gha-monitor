#!/usr/bin/env bash
# Rebuild docs/architecture.html from docs/architecture.archify.md with the archify skill.
# Override the CLI path with ARCHIFY=/path/to/archify.mjs.
set -euo pipefail

archify="${ARCHIFY:-$HOME/.agents/skills/archify/bin/archify.mjs}"
if [[ ! -f "$archify" && -f "$HOME/.claude/skills/archify/bin/archify.mjs" ]]; then
    archify="$HOME/.claude/skills/archify/bin/archify.mjs"
fi
[[ -f "$archify" ]] || { echo "build-docs: archify CLI not found at $archify. Set ARCHIFY." >&2; exit 1; }

cd "$(dirname "${BASH_SOURCE[0]}")/../docs"
node "$archify" finalize explainer architecture.archify.md architecture.html --json \
    | python3 -c 'import json, sys; d = json.load(sys.stdin); print("build-docs:", d["status"], d["artifact"]["path"]); sys.exit(0 if d["ok"] else 1)'
