"""Completed gha-ci runs of the viewer's PRs over the last few days (the /history page)."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import re
import threading
import time
from urllib.parse import quote

from .github import BASE, MAX_WORKERS, WORKFLOW, GitHubRateLimitError
from .model import iso, stamp

HISTORY_DAYS = 5
# A run created up to this long before the window can still complete inside it.
CREATED_SLACK = 86400
DAY_PAGE_LIMIT = 10  # the runs API returns at most 1,000 results for a filtered listing
FAILED = ('failure', 'timed_out', 'startup_failure')
RUN_FIELDS = ('id', 'run_attempt', 'run_number', 'conclusion', 'display_title', 'event',
              'created_at', 'run_started_at', 'updated_at')


def pr_number(run):
    pulls = run.get('pull_requests') or []
    if pulls:
        return pulls[0]['number']
    match = re.search(r'\bPR\s*#(\d+)', run.get('display_title') or '', re.I)
    return int(match.group(1)) if match else None


def cbrd(*titles):
    for title in titles:
        match = re.search(r'CBRD-\d+', title or '', re.I)
        if match:
            return match.group(0).upper()
    return None


def pr_state(item):
    if (item.get('pull_request') or {}).get('merged_at'):
        return 'merged'
    if item.get('state') == 'closed':
        return 'closed'
    return 'draft' if item.get('draft') else 'open'


def scan_days(now, days=HISTORY_DAYS):
    """UTC dates whose created runs can complete inside the window, newest first."""
    first = datetime.fromtimestamp(now - days * 86400 - CREATED_SLACK, timezone.utc).date()
    last = datetime.fromtimestamp(now, timezone.utc).date()
    out = []
    while last >= first:
        out.append(last.isoformat())
        last -= timedelta(days=1)
    return out


class History:
    def __init__(self, github, days=HISTORY_DAYS, clock=time.time):
        self.github = github
        self.days = days
        self.clock = clock
        self.lock = threading.Lock()
        self.failed_jobs = {}  # (run id, attempt, updated_at) -> failed job names

    def _my_prs(self, viewer, since):
        day = datetime.fromtimestamp(since, timezone.utc).date().isoformat()
        query = quote(f'repo:CUBRID/cubrid is:pr author:{viewer} updated:>={day}', safe='')
        items, complete = self.github.pages(f'search/issues?q={query}', 'items', 3)
        return {item['number']: item for item in items}, complete

    def _day_runs(self, day):
        path = f'{WORKFLOW}?status=completed&exclude_pull_requests=true&created={day}..{day}'
        return self.github.pages(path, 'workflow_runs', DAY_PAGE_LIMIT)

    def _failed(self, run):
        key = (run['id'], run['run_attempt'], run.get('updated_at'))
        with self.lock:
            if key in self.failed_jobs:
                return self.failed_jobs[key]
        jobs, _ = self.github.pages(f"{BASE}/actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs", 'jobs', 10)
        names = [job.get('name') or '' for job in jobs if job.get('conclusion') in FAILED]
        with self.lock:
            self.failed_jobs[key] = names
        return names

    def collect(self):
        now = self.clock()
        window_start = now - self.days * 86400
        viewer = self.github._viewer()
        if not viewer:
            raise RuntimeError('현재 GitHub 사용자를 확인할 수 없습니다')
        warnings, complete = [], True
        days = scan_days(now, self.days)
        with ThreadPoolExecutor(max_workers=MAX_WORKERS) as executor:
            prs_future = executor.submit(self._my_prs, viewer, now - self.days * 86400 - CREATED_SLACK)
            day_futures = [(day, executor.submit(self._day_runs, day)) for day in days]
            prs, prs_complete = prs_future.result()
            if not prs_complete:
                complete = False
                warnings.append('내 PR 목록이 300개를 넘어 일부가 누락될 수 있습니다')
            runs = {}
            for day, future in day_futures:
                found, full = future.result()
                if not full:
                    complete = False
                    warnings.append(f'{day}: 1,000개 제한으로 완료 실행이 누락될 수 있습니다')
                for run in found:
                    existing = runs.get(run['id'])
                    if existing is None or run['run_attempt'] >= existing['run_attempt']:
                        runs[run['id']] = run
            mine = []
            for run in runs.values():
                completed = stamp(run.get('updated_at'))
                number = pr_number(run)
                if run.get('conclusion') == 'skipped' or number not in prs or not completed or completed < window_start:
                    continue
                item = {field: run.get(field) for field in RUN_FIELDS}
                item['pr'] = number
                mine.append(item)
            failed_futures = {executor.submit(self._failed, run): run for run in mine if run['conclusion'] in FAILED}
            for future, run in failed_futures.items():
                try:
                    run['failed_jobs'] = future.result()
                except GitHubRateLimitError:
                    raise
                except Exception as exc:
                    run['failed_jobs'] = None
                    warnings.append(f"실행 {run['id']} 작업 목록: {exc}")
        with self.lock:
            keep = {(r['id'], r['run_attempt'], r.get('updated_at')) for r in mine}
            self.failed_jobs = {key: value for key, value in self.failed_jobs.items() if key in keep}
        return build(mine, prs, viewer, now, self.days, complete, warnings)


def build(runs, prs, viewer, now, days, complete=True, warnings=(), source='live'):
    grouped = {}
    for run in runs:
        number = run['pr']
        item = prs.get(number) or {}
        entry = grouped.setdefault(number, {
            'pr': number, 'title': item.get('title'), 'state': pr_state(item) if item else None, 'runs': []})
        entry['runs'].append({
            'id': run['id'], 'attempt': run['run_attempt'], 'run_number': run.get('run_number'),
            'conclusion': run.get('conclusion'), 'event': run.get('event'), 'title': run.get('display_title'),
            'triggered_at': run.get('run_started_at') or run.get('created_at'), 'completed_at': run.get('updated_at'),
            'failed_jobs': run.get('failed_jobs')})
    out = []
    for entry in grouped.values():
        entry['runs'].sort(key=lambda r: r['completed_at'] or '')
        if not entry['title']:
            entry['title'] = re.sub(r'^PR\s*#\d+\s*[·:-]?\s*', '', entry['runs'][-1]['title'] or '', flags=re.I)
        entry['cbrd'] = cbrd(entry['title'], *(r['title'] for r in entry['runs']))
        out.append(entry)
    out.sort(key=lambda e: e['runs'][-1]['completed_at'] or '', reverse=True)
    return {'observed_at': iso(now), 'source': source, 'viewer': viewer, 'days': days, 'complete': complete,
            'warnings': list(warnings), 'prs': out}
