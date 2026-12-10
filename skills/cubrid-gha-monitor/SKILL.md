---
name: cubrid-gha-monitor
description: Query the dev2 CUBRID GHA monitor REST API (http://192.168.4.2:8765) for live GitHub Actions queue rank, runner pool congestion, and FIFO completion ETA after running `/run all` or `/run shell` on a CUBRID PR. Use when a user asks when their CI will finish, how many runs are ahead in the queue, or whether runners are congested.
---

# cubrid-gha-monitor

Check live `CUBRID/cubrid` `gha-ci.yml` queue rank, runner pool congestion, and completion-time forecasts using `curl` against the dev2 monitor API. No GitHub token or local install is required on the caller side.

Base URL: `CUBRID_GHA_MONITOR_URL` (default `http://192.168.4.2:8765`).

## 1. Choose the narrowest endpoint

| Question | `curl` call |
| --- | --- |
| When will PR `#N` finish? | `curl -fsS "${CUBRID_GHA_MONITOR_URL:-http://192.168.4.2:8765}/api/prs/<N>"` |
| Active runs by GitHub author | `curl -fsS "${CUBRID_GHA_MONITOR_URL:-http://192.168.4.2:8765}/api/queue?author=<LOGIN>"` |
| Active runs by JIRA key | `curl -fsS "${CUBRID_GHA_MONITOR_URL:-http://192.168.4.2:8765}/api/queue?cbrd=CBRD-<ID>"` |
| Full active FIFO queue | `curl -fsS "${CUBRID_GHA_MONITOR_URL:-http://192.168.4.2:8765}/api/queue"` |
| Runner pool utilization and waiting jobs | `curl -fsS "${CUBRID_GHA_MONITOR_URL:-http://192.168.4.2:8765}/api/pools"` |
| One workflow run with job breakdown | `curl -fsS "${CUBRID_GHA_MONITOR_URL:-http://192.168.4.2:8765}/api/runs/<RUN_ID>"` |
| Wake background refresh (15s cooldown) | `curl -fsS -X POST "${CUBRID_GHA_MONITOR_URL:-http://192.168.4.2:8765}/api/refresh"` |

Avoid `/api/snapshot` unless you need every raw job across ~100 runs (~2.6 MB). Pass `?include_jobs=true` to `/api/prs/<N>` only when you need individual shard names and states.

## 2. Read and report the forecast

1. Check `observed_at`, `stale`, `coverage`, and `error` first.
   - If `stale` is `true`, `error` is non-null, or the user just commented `/run all` or `/run shell` within the last few minutes, call `POST /api/refresh` once, wait 3-5 seconds, and query again.
   - If `HTTP 503` is returned, the server is still finishing its initial startup scan (`loading: true`); retry after a few seconds.
2. Inspect `active_runs` (from `/api/prs/<N>`) or `runs` (from `/api/queue`). Key fields per active run:
   - `rank` and `ahead_runs`: FIFO position across all `total_active` runs (`rank == 1` means earliest triggered).
   - `stage`, `jobs_done`, `jobs_total`, `jobs_running`: current CI phase (`빌드`, `플랜`, `테스트`, `수집`) and job progress.
   - `assumed_shape`: when `true`, the `plan` job has not completed yet, so the simulator assumes a typical full-run (`run all`) shard layout; tell the user the estimate will sharpen once `plan` finishes (especially for partial suites such as `/run shell`).
   - `finish`:
     - If `finish.kind == "window"`, convert UTC ISO timestamps `finish.expected` (50th percentile), `finish.earliest` (10th percentile), and `finish.latest` (90th percentile) to KST (`UTC+9`), and cite `remaining_seconds.expected`.
     - If `finish.kind == "unknown"`, report `finish.reason` and `finish.text` as-is rather than inventing an ETA.
   - `shard_start`: when suite shards started (`kind == "observed"`) or are forecast to start (`kind == "window"`).
3. If `active_runs` is empty on `/api/prs/<N>`, check `recent_completed` for a recently finished run (`conclusion`, `completed_at`, `failed_jobs`, `url`) or trigger `POST /api/refresh` if the run was triggered moments ago.

## 3. Scope and caveats

- **FIFO is an assumption, not a GitHub guarantee.** GitHub runner scheduling, cancellations, failures, reruns, new triggers, other repositories sharing runners, and runner outages can shift actual finish times.
- **No TC flakiness data here.** This service tracks CI queue rank, runner pool load, and completion ETA. For testcase flakiness, blockers, or failure diagnosis, query CUBRID TC Health at `http://192.168.4.2:8772/` (`GET /api/v1/diagnose?case=<CASE>` or `GET /api/v1/pr/<N>`).
- Interactive API docs: `http://192.168.4.2:8765/api-docs` (`GET /openapi.json`).
