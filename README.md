<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./assets/readme/hero-light.svg">
    <img src="./assets/readme/hero-light.svg" width="100%" alt="cubrid-gha-monitor: CUBRID CI queue and timing dashboard">
  </picture>
</p>

<p align="center"><strong>English</strong> · <a href="./README.ko.md">한국어</a></p>

`cubrid-gha-monitor` serves a web dashboard, terminal CLI, and read-only JSON API for active `CUBRID/cubrid` `gha-ci.yml` runs and ARC runner pool queues. Start and completion times are conditional FIFO estimates based on recent completed job durations.

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/how-it-works-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./assets/readme/how-it-works-light.svg">
    <img src="./assets/readme/how-it-works-light.svg" width="100%" alt="Architecture of cubrid-gha-monitor showing web dashboard, agents, CLI, HTTP server, SnapshotCache, GitHub poller, FIFO model, CapacitySync, GitHub API, and SQLite store">
  </picture>
</p>

Only the backend server calls `api.github.com` using `gh auth token`; browsers and agent clients never receive GitHub credentials. A background polling thread refreshes active runs and completed history with `ETag` conditional requests, persists the latest snapshot in `~/.cache/cubrid-gha-monitor/observations.sqlite3` for instant warm restarts, and runs the 14-day pool and FIFO simulation. HTTP handlers serve cached data through `safe_snapshot`, which switches forecast windows to `unknown` whenever data is stale, incomplete, or failed to refresh.

For the interactive architecture walkthrough served by the app itself, open `/architecture` (built from `docs/architecture.archify.md` via `just docs`) or read [docs/architecture.md](docs/architecture.md).

## Quickstart

Requires Python 3.11+ and an authenticated GitHub CLI (`gh`).

```sh
just serve
```

Or run with built-in demo data (no GitHub access required) or pick any recipe interactively:

```sh
just demo
just --choose
```

By default `just serve` binds to `0.0.0.0:8765`. Use `HOST=127.0.0.1 just serve` or `just serve --host 127.0.0.1` for loopback-only access, `just serve-for-all` for all IPv4 interfaces, or `just serve-dev2` for `192.168.4.2:8765`. From another machine, forward the port with `ssh -L 8765:127.0.0.1:8765 <server>`.

## Usage and configuration

### Dashboard views

- **Progress (`/`)**: counts of active CI runs, running jobs, and queued jobs, plus per-CI, runner pool (`cubrid-arc-build`, `cubrid-arc`, `cubrid-arc-light`), and recently completed CI tables. Clicking a pool or job type filters active runs to those with matching remaining jobs. Run states are `시작 전` (no job started yet), `실행 중` (at least one job running), and `다음 작업 대기` (some jobs finished, none currently running).
- **Queue ETA (`/queue`)**: simulates remaining work across active runs under a FIFO assumption and shows estimated completion times. Defaults to your PRs and sorts by column header. The same calculation feeds the progress table.
- **Recent history (`/history`)**: lists your PRs with completed `gha-ci` runs over the last 1, 3, or 5 days, showing final result, finish time, duration, failed shards, and PR state. Skipped runs are excluded; cancelled runs appear when enabled. It collects the last 6 UTC days separately and refreshes every 10 minutes only while the tab is open (first load takes roughly 30 seconds).
- **Agent skill (`/skill`)**: setup guide and `curl` examples for Claude Code, Codex, and Antigravity agents.

### Polling, cache, and runner capacities

- Default poll interval is `300` seconds (`--interval 300`, allowed range `30` to `3600`). Completed attempt details are reused, skipped gate-only runs are ignored, and `ETag` (`304 Not Modified`) saves API quota.
- Cache path is `~/.cache/cubrid-gha-monitor/observations.sqlite3` (or `$XDG_CACHE_HOME/cubrid-gha-monitor/observations.sqlite3`).
- Default runner capacities are `build=10`, `general=450`, `light=16` (checked against config on 2026-12-22, CUBRIDQA-1789). Unless overridden with `--*-capacity` or `MONITOR_*_CAPACITY`, the live server syncs `test-infra/inventory/production/group_vars/arc/runner.yml` from `CUBRID/qatools-internal` once per day using conditional GET, with a 1-hour early recheck if `running > capacity`. Pass `--no-auto-capacity` or `MONITOR_AUTO_CAPACITY=0` to disable. Capacity `0` means unknown.
- Run `python3 -m monitor.server --help` to see all server flags.

### Background service (systemd --user on Linux)

- `just up`: start on `http://127.0.0.1:8765`
- `just up-dev2`: start on `http://192.168.4.2:8765`
- `just up-for-all`: start on all IPv4 interfaces
- `just status` / `just logs` / `just restart` / `just down`: inspect and manage the user service
- `just install`: install and enable `cubrid-gha-monitor.service` at boot from the current checkout and install bundled skills. For startup before login, enable systemd linger (`loginctl enable-linger`).
- `just sync`: update bundled skills and restart the installed unit only if it is already running (exits `2` if running temporarily without an installed unit).
- `just install-skills`: detect `CUBRID_GHA_MONITOR_URL`, `MONITOR_PUBLIC_URL`, or `service.env` host/port and link `skills/cubrid-gha-monitor/SKILL.md` into `~/.agents/skills/` and agent directories.

For installed units, configure `${XDG_CONFIG_HOME:-$HOME/.config}/cubrid-gha-monitor/service.env` with `NAME=value` entries (`MONITOR_HOST`, `MONITOR_PORT`, `MONITOR_INTERVAL`, `MONITOR_BUILD_CAPACITY`, `MONITOR_GENERAL_CAPACITY`, `MONITOR_LIGHT_CAPACITY`, `GH_CONFIG_DIR`, `XDG_CACHE_HOME`), then run `just restart`.

The server only accepts `Host` headers matching the bind address, `localhost`, or `127.0.0.1`, returning HTTP `403` for everything else. Add extra names (such as a Tailscale hostname) via comma-separated `MONITOR_ALLOWED_HOSTS` in `service.env` or repeatable `--allow-host NAME` flags. Disable boot autostart with `systemctl --user disable cubrid-gha-monitor.service`.

### Terminal CLI

The CLI prefers the running daemon (`/api/snapshot` and `/api/history`) and falls back to local SQLite cache or direct `gh` API queries when the daemon is stopped.

- `just my-ci`: show active runs for your PRs with FIFO rank, current stage, and ETA (supports `--all`, `--pr <number>`, `--json`).
- `just my-ci-refresh`: trigger an immediate daemon refresh and print active runs.
- `just my-ci-today`: show completed runs for your PRs from the last 24 hours with failed shards.
- `just my-ci-history`: show completed history for the last 3 days by default (supports `--days 1..5`, `--include-cancelled`, `--pr <number>`, `--json`).
- `just my-ci-all`: print both active runs and 1-day completed history together.

## REST API, docs, and Agent Skill

Read-only `GET` API endpoints return cached snapshots with no extra GitHub API calls and include `Access-Control-Allow-Origin: *`. On the internal network (`http://192.168.4.2:8765`), no authentication header is required.

- `/api-docs`: interactive Scalar OpenAPI documentation backed by `/openapi.json`
- `/skill`: agent skill setup page; `/skill/SKILL.md` serves raw Markdown (`?download=1` downloads as an attachment). Base URL adapts to request `Host` (`X-Forwarded-Proto`) or `MONITOR_PUBLIC_URL`.
- `/architecture`: Archify explainer covering service layout, polling, and the FIFO model

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/healthz` | `GET` | Server health, snapshot loaded flag, and stale flag |
| `/api/prs/<pr>` | `GET` | Active runs (FIFO rank, ETA, remaining seconds) and recent completed runs (`?include_jobs=true`) |
| `/api/queue` | `GET` | Active FIFO queue and completion windows (filters: `pr`, `author`, `cbrd`, `run_id`, `status`) |
| `/api/pools` | `GET` | Utilization and waiting counts for `cubrid-arc-build`, `cubrid-arc`, `cubrid-arc-light` |
| `/api/runs/<run_id>` | `GET` | Workflow run details and job list |
| `/api/refresh` | `POST` | Wake background polling immediately (15-second cooldown) |

For flaky test diagnosis or individual testcase failure analysis, use CUBRID TC Health (`http://192.168.4.2:8772/`).

## Interpretation limits

Queue ordering is modeled from observed job creation timestamps; GitHub Actions does not guarantee strict FIFO scheduling. Cancellations, failures, reruns, newly triggered PRs, runner contention from other repositories, and runner outages are outside the model. When long-waiting jobs persist despite configured spare capacity in the general pool, the UI flags a stall and suppresses estimates. Missing history, overruns, collection errors, or unknown pools/job states also suppress estimates.

At most 100 recently completed runs are scanned. Per-job start/finish windows use a pool-level model and can differ from whole-run completion estimates. In the API, `completion` scenarios appear only when the exact same job shape has completed at least 3 times. See [docs/architecture.md](docs/architecture.md) for details.

## Development and license

Run standard-library unit tests with `just test`, rebuild the `/architecture` explainer with `just docs`, and run headless Playwright smoke checks against demo mode with `just smoke` (pass page names like `just smoke home queue`, or set `PLAYWRIGHT_MODULE=/abs/path/to/playwright`). Playwright is optional and not required to run the server:

```sh
npm install --no-save --no-package-lock playwright
npx playwright install chromium
just smoke
```

The README diagram source lives at `assets/readme/source/how-it-works.json` and exports to `assets/readme/how-it-works-light.svg` and `assets/readme/how-it-works-dark.svg` via Archify `finalize` and `export-svg.mjs`.

This repository does not include a `LICENSE` file.
