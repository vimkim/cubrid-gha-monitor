#!/usr/bin/env bash
set -euo pipefail

repo_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
unit="${MONITOR_UNIT:-cubrid-gha-monitor.service}"
unit_file="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$unit"
env_file="${XDG_CONFIG_HOME:-$HOME/.config}/cubrid-gha-monitor/service.env"

usage() {
    cat <<'EOF'
Usage: utils/service.sh <command> [args...]

Commands:
  install          Install the persistent systemd user unit, enable it at boot, and install bundled skills.
  up [args...]     Start or update the background service, then show status.
  restart          Restart the installed background service, then show status.
  sync             After an update, update bundled skills and restart the installed service if running.
                   Exits 2 without restarting when it runs as a transient unit.
  down             Stop the background service.
  status           Show service status and dashboard URLs.
  logs [lines]     Show recent service logs (default: 50).
EOF
}

escape_unit_value() {
    local value=$1
    value=${value//\\/\\\\}
    value=${value//\"/\\\"}
    printf '%s' "${value//%/%%}"
}

cmd_install() {
    command -v python3 >/dev/null || { echo 'Install Python 3.11 or newer.' >&2; exit 1; }
    command -v gh >/dev/null || { echo 'Install the authenticated gh CLI and add it to PATH.' >&2; exit 1; }
    if [[ -L "$unit_file" ]] || { [[ -e "$unit_file" ]] && [[ "$(head -n 1 "$unit_file")" != '# Managed by cubrid-gha-monitor' ]]; }; then
        echo "Refusing to replace unmanaged unit $unit_file" >&2
        exit 1
    fi
    local escaped_repo escaped_path service
    escaped_repo=${repo_dir//%/%%}
    escaped_path=$(escape_unit_value "$PATH")
    service=$(<"$repo_dir/systemd/$unit")
    service=${service//@REPO_DIR@/"$escaped_repo"}
    printf '%s\n' "${service//@PATH@/"$escaped_path"}" | install -Dm644 /dev/stdin "$unit_file"
    systemctl --user daemon-reload
    systemctl --user enable --quiet -- "$unit"
    if [[ "${MONITOR_SKIP_SKILLS:-0}" != "1" ]]; then
        "$repo_dir/utils/install-skills.sh"
    fi
    echo 'Monitor unit installed and enabled at boot. Run just up (or just up-dev2 / just up-for-all) when ready to start it.'
}

_up_action() {
    if [[ -f "$unit_file" ]]; then
        if [[ "$#" -eq 0 ]]; then
            if systemctl --user is-active --quiet -- "$unit"; then
                return 0
            fi
            systemctl --user start -- "$unit"
            return 0
        fi
        declare -A updates=()
        while [[ "$#" -gt 0 ]]; do
            case "$1" in
                --host)
                    [[ "$#" -ge 2 ]] || { echo "Missing value for $1" >&2; exit 2; }
                    updates[MONITOR_HOST]=$2; shift 2 ;;
                --port)
                    [[ "$#" -ge 2 ]] || { echo "Missing value for $1" >&2; exit 2; }
                    updates[MONITOR_PORT]=$2; shift 2 ;;
                --interval)
                    [[ "$#" -ge 2 ]] || { echo "Missing value for $1" >&2; exit 2; }
                    updates[MONITOR_INTERVAL]=$2; shift 2 ;;
                --build-capacity)
                    [[ "$#" -ge 2 ]] || { echo "Missing value for $1" >&2; exit 2; }
                    updates[MONITOR_BUILD_CAPACITY]=$2; shift 2 ;;
                --general-capacity)
                    [[ "$#" -ge 2 ]] || { echo "Missing value for $1" >&2; exit 2; }
                    updates[MONITOR_GENERAL_CAPACITY]=$2; shift 2 ;;
                --light-capacity)
                    [[ "$#" -ge 2 ]] || { echo "Missing value for $1" >&2; exit 2; }
                    updates[MONITOR_LIGHT_CAPACITY]=$2; shift 2 ;;
                *)
                    echo "Unsupported option for installed unit: $1" >&2
                    echo "Supported: --host --port --interval --build-capacity --general-capacity --light-capacity" >&2
                    exit 2 ;;
            esac
        done
        mkdir -p -m 700 "$(dirname "$env_file")"
        local tmp key line
        tmp=$(mktemp)
        trap 'rm -f -- "${tmp:?}"' RETURN
        if [[ -f "$env_file" ]]; then
            while IFS= read -r line || [[ -n "$line" ]]; do
                key=${line%%=*}
                if [[ -n "$key" && -v updates["$key"] ]]; then
                    continue
                fi
                printf '%s\n' "$line" >> "$tmp"
            done < "$env_file"
        fi
        for key in MONITOR_HOST MONITOR_PORT MONITOR_INTERVAL MONITOR_BUILD_CAPACITY MONITOR_GENERAL_CAPACITY MONITOR_LIGHT_CAPACITY; do
            if [[ -v updates["$key"] ]]; then
                printf '%s=%s\n' "$key" "${updates[$key]}" >> "$tmp"
            fi
        done
        install -m 600 "$tmp" "$env_file"
        systemctl --user restart -- "$unit"
    elif systemctl --user is-active --quiet -- "$unit"; then
        printf '%s is already running. Run just down before changing start options.\n' "$unit" >&2
    else
        (
            cd "$repo_dir"
            systemd-run --user --quiet --same-dir --collect --unit="$unit" \
                --service-type=notify --property=TimeoutStartSec=30s \
                --property=KillSignal=SIGINT --property=TimeoutStopSec=10s \
                --setenv="PATH=$PATH" --setenv="XDG_CACHE_HOME=${XDG_CACHE_HOME-}" \
                --setenv="GH_CONFIG_DIR=${GH_CONFIG_DIR-}" --setenv="XDG_CONFIG_HOME=${XDG_CONFIG_HOME-}" \
                -- /usr/bin/env python3 -m monitor.server "$@"
        )
    fi
}

cmd_up() {
    _up_action "$@"
    cmd_status
}

cmd_restart() {
    if [[ -f "$unit_file" ]]; then
        systemctl --user restart -- "$unit"
        cmd_status
    else
        printf 'No installed %s found. Run just down && just up (or just install && just up).\n' "$unit" >&2
        exit 1
    fi
}

cmd_sync() {
    if [[ "${MONITOR_SKIP_SKILLS:-0}" != "1" ]]; then
        "$repo_dir/utils/install-skills.sh"
    fi
    if ! systemctl --user is-active --quiet -- "$unit"; then
        printf '%s is not running; left stopped\n' "$unit"
        return 0
    fi
    if [[ ! -f "$unit_file" ]]; then
        printf '%s runs without an installed unit file, so it was not restarted.\n' "$unit" >&2
        echo 'Run just down, then just install and just up to run the updated code.' >&2
        exit 2
    fi
    systemctl --user restart -- "$unit"
    sleep 2
    if ! systemctl --user is-active --quiet -- "$unit"; then
        printf '%s is not active after restart. Run just logs.\n' "$unit" >&2
        exit 1
    fi
    printf '%s restarted and active\n' "$unit"
}

cmd_down() {
    local output status state
    if output=$(systemctl --user stop -- "$unit" 2>&1); then
        if [[ -n "$output" ]]; then
            printf '%s\n' "$output"
        fi
    else
        status=$?
        if state=$(systemctl --user show --property=LoadState --value -- "$unit") && [[ "$state" == "not-found" ]]; then
            exit 0
        fi
        printf '%s\n' "$output" >&2
        exit "$status"
    fi
}

cmd_status() {
    local properties state= url= invocation_id= property value port
    properties=$(systemctl --user show -p ActiveState,StatusText,InvocationID -- "$unit")
    while IFS='=' read -r property value; do
        case "$property" in
            ActiveState) state=$value ;;
            StatusText) url=$value ;;
            InvocationID) invocation_id=$value ;;
        esac
    done <<< "$properties"

    case "$state" in
        active) ;;
        inactive) printf 'Stopped\n'; return 0 ;;
        *) printf 'Service is %s\n' "$state"; return 0 ;;
    esac

    if [[ -z "$url" && -n "$invocation_id" ]]; then
        url=$(journalctl --user -u "$unit" "_SYSTEMD_INVOCATION_ID=$invocation_id" \
            --grep='^(LIVE|DEMO) http://' -o cat --no-pager --reverse 2>/dev/null | sed -n '1s/^[^ ]* //p')
    fi

    case "$url" in
        http://0.0.0.0:*)
            port=${url##*:}
            printf 'Running on all IPv4 interfaces\n  http://127.0.0.1:%s\n' "$port"
            ip -4 -o address show up scope global 2>/dev/null |
                awk -v port="$port" '$3 == "inet" { sub(/\/.*/, "", $4); printf "  http://%s:%s\n", $4, port }'
            ;;
        http://*) printf 'Running at %s\n' "$url" ;;
        *) printf 'Running\n' ;;
    esac
}

cmd_logs() {
    local lines=${1:-50}
    journalctl --user -u "$unit" -n "$lines" --no-pager
}

main() {
    if [[ "$#" -eq 0 ]]; then
        usage >&2
        exit 2
    fi
    local cmd=$1
    shift
    case "$cmd" in
        -h|--help) usage ;;
        install) cmd_install "$@" ;;
        up) cmd_up "$@" ;;
        restart) cmd_restart "$@" ;;
        sync) cmd_sync "$@" ;;
        down) cmd_down "$@" ;;
        status) cmd_status "$@" ;;
        logs) cmd_logs "$@" ;;
        *)
            printf 'Unknown command: %s\n\n' "$cmd" >&2
            usage >&2
            exit 2
            ;;
    esac
}

main "$@"
