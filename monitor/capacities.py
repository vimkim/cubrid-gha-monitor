"""Low-overhead daily sync of ARC runner pool capacities from CUBRID/qatools-internal."""
import base64
import logging
import re
import sqlite3
import threading
import time

from .model import DEFAULT_CAPACITIES, iso, pool, state

CAPACITY_REPO = 'CUBRID/qatools-internal'
CAPACITY_PATH = 'test-infra/inventory/production/group_vars/arc/runner.yml'
CAPACITY_API_PATH = f'repos/{CAPACITY_REPO}/contents/{CAPACITY_PATH}'
CAPACITY_TTL = 86400
CAPACITY_DRIFT_COOLDOWN = 3600
CAPACITY_ERROR_COOLDOWN = 3600
PRE_BASELINE_SHA = '6278fa1faee6006e1551474daf6ebdaea48afb13'
YAML_KEYS = {
    'arc_build_max_runners': 'build',
    'arc_max_runners': 'general',
    'arc_light_max_runners': 'light',
}
_LINE_RE = re.compile(r'^(arc_build_max_runners|arc_max_runners|arc_light_max_runners)\s*:\s*(\d+)\s*$')


def parse_runner_yml(text):
    """Parse production build/general/light runner capacities from runner.yml."""
    found = {}
    for raw_line in (text or '').splitlines():
        line = raw_line.split('#', 1)[0].strip()
        if not line:
            continue
        match = _LINE_RE.match(line)
        if not match:
            continue
        key, raw_val = match.group(1), match.group(2)
        val = int(raw_val)
        if val < 1 or val > 10000:
            raise ValueError(f'{key} out of range: {val}')
        found[YAML_KEYS[key]] = val
    missing = [pool_name for pool_name in DEFAULT_CAPACITIES if pool_name not in found]
    if missing:
        raise ValueError(f"runner.yml missing capacities: {', '.join(missing)}")
    return {pool_name: found[pool_name] for pool_name in DEFAULT_CAPACITIES}


def observed_pool_running(raw):
    """Count currently running jobs per ARC slot pool across active runs."""
    counts = {pool_name: 0 for pool_name in DEFAULT_CAPACITIES}
    for run in (raw or {}).get('runs') or []:
        if run.get('status') == 'completed':
            continue
        for job in run.get('jobs') or []:
            if state(job) == 'running':
                job_pool = pool(job)
                if job_pool in counts:
                    counts[job_pool] += 1
    return counts


class CapacitySync:
    """Resolve effective pool capacities from manual overrides, daily GitHub sync, and defaults."""

    def __init__(self, github=None, overrides=None, *, enabled=True, store=None,
                 ttl=CAPACITY_TTL, drift_cooldown=CAPACITY_DRIFT_COOLDOWN,
                 error_cooldown=CAPACITY_ERROR_COOLDOWN):
        self.github = github
        self.overrides = {k: int(v) for k, v in (overrides or {}).items() if v is not None}
        self.enabled = bool(enabled)
        self.store = store
        self.ttl = ttl
        self.drift_cooldown = drift_cooldown
        self.error_cooldown = error_cooldown
        self.lock = threading.Lock()
        self.synced = None
        self.sha = None
        self.checked_at = None
        self.updated_at = None
        self.last_attempt_at = None
        self.last_error = None
        self.ignored_stale_sha = False

        if self.store is not None and self.enabled:
            try:
                saved = self.store.load_capacities()
                if isinstance(saved, dict):
                    self._restore(saved)
            except (OSError, sqlite3.Error, ValueError, TypeError, KeyError) as exc:
                logging.warning('Could not restore cached runner capacities: %s', exc)

    def _restore(self, saved):
        raw_synced = saved.get('synced')
        if isinstance(raw_synced, dict):
            parsed = {}
            for pool_name in DEFAULT_CAPACITIES:
                val = raw_synced.get(pool_name)
                if not isinstance(val, int) or isinstance(val, bool) or val < 1 or val > 10000:
                    parsed = None
                    break
                parsed[pool_name] = val
            self.synced = parsed
        sha = saved.get('sha')
        self.sha = str(sha) if sha else None
        checked_at = saved.get('checked_at')
        if isinstance(checked_at, (int, float)) and not isinstance(checked_at, bool):
            self.checked_at = float(checked_at)
            self.last_attempt_at = float(checked_at)
        updated_at = saved.get('updated_at')
        if isinstance(updated_at, (int, float)) and not isinstance(updated_at, bool):
            self.updated_at = float(updated_at)
        self.ignored_stale_sha = bool(saved.get('ignored_stale_sha'))

    def _compute_locked(self, observed_running=None):
        effective = {}
        pool_sources = {}
        for pool_name, default_val in DEFAULT_CAPACITIES.items():
            if pool_name in self.overrides:
                effective[pool_name] = self.overrides[pool_name]
                pool_sources[pool_name] = 'manual'
            elif self.synced is not None:
                synced_val = self.synced[pool_name]
                obs_val = (observed_running or {}).get(pool_name, 0)
                if synced_val < obs_val <= default_val:
                    effective[pool_name] = default_val
                    pool_sources[pool_name] = 'default'
                else:
                    effective[pool_name] = synced_val
                    pool_sources[pool_name] = 'auto'
            else:
                effective[pool_name] = default_val
                pool_sources[pool_name] = 'default'

        distinct = set(pool_sources.values())
        overall = next(iter(distinct)) if len(distinct) == 1 else 'mixed'
        info = {
            'source': overall,
            'pools': pool_sources,
            'auto_enabled': bool(self.enabled),
            'repo': CAPACITY_REPO if self.enabled else None,
            'path': CAPACITY_PATH if self.enabled else None,
            'sha': self.sha[:12] if self.sha else None,
            'checked_at': iso(self.checked_at) if self.checked_at is not None else None,
            'updated_at': iso(self.updated_at) if self.updated_at is not None else None,
            'error': self.last_error,
        }
        return effective, info

    def current(self, observed_running=None):
        """Return current effective capacities and metadata without network I/O."""
        with self.lock:
            return self._compute_locked(observed_running)

    def _needs_refresh_locked(self, now, effective, observed_running):
        if not self.enabled or self.github is None:
            return False
        if all(pool_name in self.overrides for pool_name in DEFAULT_CAPACITIES):
            return False
        if self.last_attempt_at is None:
            return True
        if self.last_error is not None:
            return now - self.last_attempt_at >= self.error_cooldown
        if self.checked_at is not None and now - self.checked_at >= self.ttl:
            return True
        drift = bool(
            observed_running
            and any(
                observed_running.get(pool_name, 0) > effective[pool_name]
                for pool_name in DEFAULT_CAPACITIES
                if pool_name not in self.overrides
            )
        )
        return drift and now - self.last_attempt_at >= self.drift_cooldown

    def _persist_locked(self, checked_at):
        if self.store is None:
            return
        stored_caps = {
            pool_name: (self.synced[pool_name] if self.synced is not None else DEFAULT_CAPACITIES[pool_name])
            for pool_name in DEFAULT_CAPACITIES
        }
        state_payload = {
            'synced': self.synced,
            'capacities': stored_caps,
            'sha': self.sha,
            'checked_at': self.checked_at,
            'updated_at': self.updated_at,
            'ignored_stale_sha': self.ignored_stale_sha,
        }
        try:
            self.store.save_capacities(checked_at, state_payload)
        except (OSError, sqlite3.Error) as exc:
            logging.warning('Could not save synced runner capacities: %s', exc)

    def _fetch(self, now):
        try:
            payload = self.github.api(CAPACITY_API_PATH)
            encoding = (payload.get('encoding') or 'base64').lower()
            raw_content = payload.get('content')
            if not raw_content or encoding != 'base64':
                raise ValueError(f'unexpected runner.yml payload encoding: {encoding}')
            text = base64.b64decode(raw_content).decode('utf-8')
            parsed = parse_runner_yml(text)
            sha = payload.get('sha')
        except Exception as exc:
            with self.lock:
                self.last_attempt_at = now
                self.last_error = str(exc)
            logging.warning('Could not sync runner capacities from %s: %s', CAPACITY_REPO, exc)
            return

        with self.lock:
            self.checked_at = now
            self.last_attempt_at = now
            self.last_error = None
            self.sha = str(sha) if sha else None
            if sha == PRE_BASELINE_SHA:
                self.ignored_stale_sha = True
            else:
                prev_synced = self.synced
                self.synced = parsed
                self.ignored_stale_sha = False
                if parsed != prev_synced:
                    self.updated_at = now
                    logging.info('Synced runner capacities from %s (%s): %s', CAPACITY_REPO, self.sha[:12] if self.sha else 'unknown', parsed)
            self._persist_locked(now)

    def resolve(self, now=None, *, observed_running=None):
        """Return effective capacities and metadata, refreshing from GitHub only when due."""
        now_ts = time.time() if now is None else now
        with self.lock:
            effective, info = self._compute_locked(observed_running)
            if not self._needs_refresh_locked(now_ts, effective, observed_running):
                return effective, info
        self._fetch(now_ts)
        return self.current(observed_running)
