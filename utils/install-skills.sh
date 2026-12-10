#!/usr/bin/env bash
# Install bundled skills into ~/.agents/skills and symlink for Claude, Codex, and Antigravity.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
skill_root="$repo/skills"
agents_dir="${AGENTS_SKILLS_DIR:-$HOME/.agents/skills}"
claude_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills"
codex_dir="${CODEX_HOME:-$HOME/.codex}/skills"
agy_dir="${AGY_SKILLS_DIR:-$HOME/.gemini/config/skills}"
env_file="${XDG_CONFIG_HOME:-$HOME/.config}/cubrid-gha-monitor/service.env"

resolve_base_url() {
    if [[ -n "${CUBRID_GHA_MONITOR_URL:-}" ]]; then
        printf '%s' "${CUBRID_GHA_MONITOR_URL%/}"
        return 0
    fi
    if [[ -n "${MONITOR_PUBLIC_URL:-}" ]]; then
        printf '%s' "${MONITOR_PUBLIC_URL%/}"
        return 0
    fi
    local host="" port="8765" public_url="" line key val
    if [[ -f "$env_file" ]]; then
        while IFS= read -r line || [[ -n "$line" ]]; do
            [[ "$line" == \#* || "$line" != *=* ]] && continue
            key="${line%%=*}"
            val="${line#*=}"
            key="${key//[[:space:]]/}"
            val="${val#\"}"
            val="${val%\"}"
            val="${val#\'}"
            val="${val%\'}"
            case "$key" in
                MONITOR_PUBLIC_URL) public_url="$val" ;;
                MONITOR_HOST) host="$val" ;;
                MONITOR_PORT) port="$val" ;;
            esac
        done < "$env_file"
    fi
    if [[ -n "$public_url" ]]; then
        printf '%s' "${public_url%/}"
        return 0
    fi
    if [[ -z "$host" || "$host" == "0.0.0.0" || "$host" == "::" ]]; then
        host="127.0.0.1"
    fi
    printf 'http://%s:%s' "$host" "${port:-8765}"
}

link_agent() {
    local target="$1"
    local dir="$2"
    local name="$3"
    local link_path="$dir/$name"
    if [[ -L "$link_path" || -e "$link_path" ]]; then
        rm -rf "${dir:?}/${name:?}"
    fi
    ln -s "$target" "$link_path"
}

base_url="$(resolve_base_url)"
mkdir -p "$agents_dir" "$claude_dir" "$codex_dir" "$agy_dir"

for src in "$skill_root"/*; do
    [[ -d "$src" && -f "$src/SKILL.md" ]] || continue
    name="$(basename "$src")"
    staging="$(mktemp -d "${agents_dir}/.${name}.XXXXXX")"
    cp -R "$src/." "$staging/"
    python3 - "$staging/SKILL.md" "$base_url" <<'PY'
import pathlib, sys
path = pathlib.Path(sys.argv[1])
base_url = sys.argv[2].rstrip("/")
text = path.read_text(encoding="utf-8")
path.write_text(text.replace("http://127.0.0.1:8765", base_url), encoding="utf-8")
PY
    find "$staging" -type f -name '*.pyc' -delete
    find "$staging" -type d -name '__pycache__' -empty -delete
    if [[ -L "$agents_dir/$name" || -e "$agents_dir/$name" ]]; then
        rm -rf "${agents_dir:?}/${name:?}"
    fi
    mv "$staging" "$agents_dir/$name"
    if [[ "$claude_dir" == "$HOME/.claude/skills" && "$agents_dir" == "$HOME/.agents/skills" ]]; then
        link_agent "../../.agents/skills/$name" "$claude_dir" "$name"
    else
        link_agent "$agents_dir/$name" "$claude_dir" "$name"
    fi
    link_agent "$agents_dir/$name" "$codex_dir" "$name"
    link_agent "$agents_dir/$name" "$agy_dir" "$name"
    printf 'Installed skill %s -> %s (base URL: %s)\n' "$name" "$agents_dir/$name" "$base_url"
done
