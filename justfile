alias run := serve

host := env_var_or_default("HOST", "0.0.0.0")
port := env_var_or_default("PORT", "8765")
all_host := "0.0.0.0"
dev2_host := "192.168.4.2"
unit := "cubrid-gha-monitor.service"

[private]
default:
    @just --list

# Show my active CI runs, FIFO rank, and ETA.
[group('ci')]
[positional-arguments]
my-ci *args:
    @python3 -m monitor.cli active "$@"

# Refresh the monitor cache and show my active CI runs.
[group('ci')]
[positional-arguments]
my-ci-refresh *args:
    @python3 -m monitor.cli active --refresh "$@"

# Show my completed CI runs from the last 24 hours.
[group('ci')]
[positional-arguments]
my-ci-today *args:
    @python3 -m monitor.cli history --days 1 "$@"

# Show my recently completed CI runs and failed shards (default: 3 days).
[group('ci')]
[positional-arguments]
my-ci-history *args:
    @python3 -m monitor.cli history "$@"

# Show both active and recently completed CI runs for my PRs.
[group('ci')]
[positional-arguments]
my-ci-all *args:
    @python3 -m monitor.cli summary "$@"

# Run the monitor server in the foreground (defaults to 0.0.0.0:8765).
[group('serve')]
[positional-arguments]
serve *args:
    python3 -m monitor.server --host {{host}} --port {{port}} "$@"

# Serve in the foreground bound to all IPv4 interfaces.
[group('serve')]
[positional-arguments]
serve-for-all *args:
    python3 -m monitor.server --host {{all_host}} --port {{port}} "$@"

# Serve in the foreground bound to Dev2 IP (192.168.4.2).
[group('serve')]
[positional-arguments]
serve-dev2 *args:
    python3 -m monitor.server --host {{dev2_host}} --port {{port}} "$@"

# Run the monitor server with built-in demo data.
[group('serve')]
[positional-arguments]
demo *args:
    python3 -m monitor.server --host {{host}} --port {{port}} --demo "$@"

# Install the persistent systemd user unit, enable it at boot, and install bundled skills.
[group('service')]
install:
    @MONITOR_UNIT={{quote(unit)}} utils/service.sh install

# Install bundled skills into ~/.agents/skills and agent config directories.
[group('service')]
install-skills:
    @utils/install-skills.sh

# Start the background service (updates service.env and restarts when options are passed to an installed unit).
[group('service')]
[positional-arguments]
up *args:
    @MONITOR_UNIT={{quote(unit)}} utils/service.sh up "$@"

# Start or switch the background service to Dev2 IP (192.168.4.2).
[group('service')]
[positional-arguments]
up-dev2 *args:
    @MONITOR_UNIT={{quote(unit)}} utils/service.sh up --host {{dev2_host}} "$@"

# Start or switch the background service to all IPv4 interfaces.
[group('service')]
[positional-arguments]
up-for-all *args:
    @MONITOR_UNIT={{quote(unit)}} utils/service.sh up --host {{all_host}} "$@"

# Restart the installed background service.
[group('service')]
restart:
    @MONITOR_UNIT={{quote(unit)}} utils/service.sh restart

# After an update, update bundled skills and restart the installed service only if it is already running.
[group('service')]
sync:
    @MONITOR_UNIT={{quote(unit)}} utils/service.sh sync

# Stop the background service.
[group('service')]
down:
    @MONITOR_UNIT={{quote(unit)}} utils/service.sh down

# Show service status and dashboard URLs.
[group('service')]
status:
    @MONITOR_UNIT={{quote(unit)}} utils/service.sh status

# Show recent service logs.
[group('service')]
[positional-arguments]
logs *args:
    @MONITOR_UNIT={{quote(unit)}} utils/service.sh logs "$@"

# Run Python unit tests.
[group('check')]
test:
    python3 -m unittest discover -s tests -v

# Run headless Playwright smoke tests against demo mode.
[group('check')]
[positional-arguments]
smoke *args:
    utils/smoke.sh "$@"

# Rebuild docs/architecture.html from its archify source.
[group('docs')]
docs:
    utils/build-docs.sh
