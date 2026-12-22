"""Lightweight teammate REST API response builders derived from the cached snapshot."""
import re

from .model import iso, stamp, unknown

FAILED_CONCLUSIONS = ('failure', 'timed_out', 'startup_failure')

PUBLIC_API_ROUTES = {
    '/healthz': {'get'},
    '/api/queue': {'get'},
    '/api/pools': {'get'},
    '/api/prs/{pr}': {'get'},
    '/api/runs/{run_id}': {'get'},
    '/api/snapshot': {'get'},
    '/api/history': {'get'},
    '/api/refresh': {'post'},
    '/api/history/refresh': {'post'},
}


def run_url(run_id, attempt=1):
    return f'https://github.com/CUBRID/cubrid/actions/runs/{run_id}/attempts/{attempt or 1}'


def is_stale(snap, now, stale_after=180):
    if not snap:
        return False
    return now - (stamp(snap.get('observed_at')) or 0) > stale_after


def safe_snapshot(value, error, now, stale_after=180):
    if not value:
        return value
    if error:
        reason = ('refresh_failed', '최근 갱신 실패')
    elif not value.get('coverage'):
        reason = ('coverage', '활성 작업 수집 불완전')
    elif is_stale(value, now, stale_after=stale_after):
        reason = ('stale', '관측 데이터가 오래됨')
    else:
        return value

    def suppress(item):
        if isinstance(item, dict):
            if item.get('kind') == 'window':
                return unknown(*reason)
            return {key: suppress(val) for key, val in item.items()}
        if isinstance(item, list):
            return [suppress(val) for val in item]
        return item

    return suppress(value)


def remaining_seconds(finish, now):
    if not isinstance(finish, dict) or finish.get('kind') != 'window':
        return None
    out = {}
    for key in ('earliest', 'expected', 'latest'):
        ts = stamp(finish.get(key))
        if ts is not None:
            out[key] = max(0, int(round(ts - now)))
    return out or None


def enrich_fifo_run(item, now):
    enriched = dict(item)
    rank = item.get('rank')
    enriched['ahead_runs'] = max(0, rank - 1) if isinstance(rank, int) else None
    enriched['url'] = run_url(item['id'], item.get('attempt'))
    enriched['remaining_seconds'] = remaining_seconds(item.get('finish'), now)
    return enriched


def _cbrd(title):
    match = re.search(r'\bCBRD-\d+\b', title or '', re.I)
    return match.group(0).upper() if match else None


def _single_param(query_params, name):
    if name not in query_params:
        return None, None
    values = query_params[name]
    if len(values) != 1:
        return None, f'{name} 파라미터는 한 번만 지정해야 합니다'
    value = values[0].strip()
    if not value:
        return None, f'{name} 파라미터 값이 비어 있습니다'
    return value, None


def _positive_int(raw, name):
    if not raw.isdigit() or int(raw) <= 0:
        return None, f'{name} 파라미터는 양의 정수여야 합니다'
    return int(raw), None


def parse_bool_param(query_params, name, default=False):
    raw, err = _single_param(query_params, name)
    if err:
        return None, err
    if raw is None:
        return default, None
    lower = raw.lower()
    if lower in ('1', 'true', 'yes'):
        return True, None
    if lower in ('0', 'false', 'no'):
        return False, None
    return None, f'{name} 파라미터는 true 또는 false여야 합니다'


def _unavailable(error, loading, refresh_meta):
    return 503, {
        'error': error or '초기 스냅샷을 수집하는 중입니다',
        'loading': bool(loading),
        'refresh': refresh_meta,
    }


def _common_meta(safe, error, loading, refresh_meta, stale):
    return {
        'observed_at': safe.get('observed_at'),
        'source': safe.get('source'),
        'coverage': bool(safe.get('coverage')),
        'stale': stale,
        'error': error,
        'loading': bool(loading),
        'warnings': safe.get('warnings') or [],
        'refresh': refresh_meta,
    }


def build_healthz_response(snap, error, loading, now, stale_after=180):
    return 200, {
        'ok': True,
        'has_snapshot': snap is not None,
        'loading': bool(loading),
        'stale': is_stale(snap, now, stale_after=stale_after),
        'observed_at': snap.get('observed_at') if snap else None,
        'error': error,
    }


def build_queue_response(snap, error, loading, refresh_meta, query_params, now, stale_after=180):
    pr_raw, err = _single_param(query_params, 'pr')
    if err:
        return 400, {'error': err}
    pr_filter = None
    if pr_raw is not None:
        pr_filter, err = _positive_int(pr_raw, 'pr')
        if err:
            return 400, {'error': err}

    author_filter, err = _single_param(query_params, 'author')
    if err:
        return 400, {'error': err}

    cbrd_raw, err = _single_param(query_params, 'cbrd')
    if err:
        return 400, {'error': err}
    cbrd_filter = None
    if cbrd_raw is not None:
        match = re.fullmatch(r'(?:CBRD-)?(\d+)', cbrd_raw, re.I)
        if not match or int(match.group(1)) <= 0:
            return 400, {'error': 'cbrd 파라미터는 CBRD-12345 또는 양의 정수여야 합니다'}
        cbrd_filter = f'CBRD-{match.group(1)}'

    run_id_raw, err = _single_param(query_params, 'run_id')
    if err:
        return 400, {'error': err}
    run_id_filter = None
    if run_id_raw is not None:
        run_id_filter, err = _positive_int(run_id_raw, 'run_id')
        if err:
            return 400, {'error': err}

    status_raw, err = _single_param(query_params, 'status')
    if err:
        return 400, {'error': err}
    status_filter = (status_raw or 'all').lower()
    if status_filter not in ('all', 'running', 'waiting'):
        return 400, {'error': 'status 파라미터는 all, running, waiting 중 하나여야 합니다'}

    if snap is None:
        return _unavailable(error, loading, refresh_meta)

    stale = is_stale(snap, now, stale_after=stale_after)
    safe = safe_snapshot(snap, error, now, stale_after=stale_after)
    fifo = safe.get('fifo') or {}
    fifo_runs = fifo.get('runs') or []

    matched = []
    for item in fifo_runs:
        if pr_filter is not None and item.get('pr') != pr_filter:
            continue
        if author_filter is not None and (item.get('author') or '').lower() != author_filter.lower():
            continue
        if cbrd_filter is not None and (item.get('cbrd') or '').upper() != cbrd_filter:
            continue
        if run_id_filter is not None and item.get('id') != run_id_filter:
            continue
        if status_filter == 'running' and not (item.get('jobs_running') or 0):
            continue
        if status_filter == 'waiting' and (item.get('jobs_running') or 0) > 0:
            continue
        matched.append(enrich_fifo_run(item, now))

    payload = _common_meta(safe, error, loading, refresh_meta, stale)
    payload.update({
        'assumption': fifo.get('assumption'),
        'condition': fifo.get('condition'),
        'capacities': fifo.get('capacities'),
        'capacity_info': safe.get('capacity_info'),
        'quantiles': fifo.get('quantiles'),
        'template_jobs': fifo.get('template_jobs'),
        'fallback_groups': fifo.get('fallback_groups') or [],
        'excluded': fifo.get('excluded') or [],
        'total_active': len(fifo_runs),
        'matched': len(matched),
        'runs': matched,
    })
    return 200, payload


def build_pools_response(snap, error, loading, refresh_meta, now, stale_after=180):
    if snap is None:
        return _unavailable(error, loading, refresh_meta)

    stale = is_stale(snap, now, stale_after=stale_after)
    safe = safe_snapshot(snap, error, now, stale_after=stale_after)
    pools = safe.get('pools') or []
    fifo_runs = (safe.get('fifo') or {}).get('runs') or []

    payload = _common_meta(safe, error, loading, refresh_meta, stale)
    payload.update({
        'summary': {
            'active_runs': len(fifo_runs),
            'running_jobs': sum(p.get('running', 0) for p in pools),
            'waiting_jobs': sum(p.get('waiting', 0) for p in pools),
            'total_capacity': sum(p.get('capacity', 0) for p in pools),
        },
        'capacity_info': safe.get('capacity_info'),
        'pools': pools,
    })
    return 200, payload


def _format_active_run(run, fifo_item, include_jobs, now):
    if fifo_item is not None:
        item = enrich_fifo_run(fifo_item, now)
    else:
        jobs = run.get('jobs') or []
        item = {
            'rank': None,
            'ahead_runs': None,
            'id': run['id'],
            'attempt': run.get('attempt', 1),
            'run_number': run.get('run_number'),
            'pr': run.get('pr'),
            'cbrd': _cbrd(run.get('title')),
            'title': run.get('title'),
            'author': run.get('author'),
            'develop_push': bool(run.get('develop_push')),
            'status': run.get('status'),
            'mine': False,
            'triggered_at': run.get('run_started_at') or run.get('created_at'),
            'actual_start': run.get('actual_start'),
            'jobs_done': len([j for j in jobs if j.get('state') == 'done']),
            'jobs_total': len([j for j in jobs if j.get('state') not in ('skipped', 'cancelled')]),
            'jobs_running': len([j for j in jobs if j.get('state') == 'running']),
            'stage': None,
            'assumed_shape': False,
            'finish': unknown('excluded', 'FIFO 시뮬레이션 대상에서 제외되었습니다'),
            'shard_start': unknown('excluded', 'FIFO 시뮬레이션 대상에서 제외되었습니다'),
            'url': run_url(run['id'], run.get('attempt')),
            'remaining_seconds': None,
        }
    item['stages'] = run.get('stages') or {}
    item['next_start'] = run.get('next_start')
    item['observed_finish'] = run.get('observed_finish')
    item['completion'] = run.get('completion')
    if include_jobs:
        item['jobs'] = run.get('jobs') or []
    return item


def _completed_timestamp(run):
    ends = [stamp(j.get('completed_at')) for j in (run.get('jobs') or []) if j.get('completed_at')]
    ends = [ts for ts in ends if ts is not None]
    if ends:
        return max(ends)
    return None


def _format_completed_run(run, include_jobs):
    end_ts = _completed_timestamp(run)
    jobs = run.get('jobs') or []
    item = {
        'id': run['id'],
        'attempt': run.get('attempt', 1),
        'run_number': run.get('run_number'),
        'pr': run.get('pr'),
        'cbrd': _cbrd(run.get('title')),
        'title': run.get('title'),
        'author': run.get('author'),
        'status': run.get('status'),
        'conclusion': run.get('conclusion'),
        'created_at': run.get('created_at'),
        'actual_start': run.get('actual_start'),
        'completed_at': iso(end_ts) if end_ts is not None else None,
        'stages': run.get('stages') or {},
        'failed_jobs': [j.get('name') or '' for j in jobs if j.get('conclusion') in FAILED_CONCLUSIONS],
        'url': run_url(run['id'], run.get('attempt')),
    }
    if include_jobs:
        item['jobs'] = jobs
    return item


def build_pr_response(snap, error, loading, refresh_meta, pr_num, include_jobs, now, stale_after=180):
    if snap is None:
        return _unavailable(error, loading, refresh_meta)

    stale = is_stale(snap, now, stale_after=stale_after)
    safe = safe_snapshot(snap, error, now, stale_after=stale_after)
    fifo_by_id = {item['id']: item for item in (safe.get('fifo') or {}).get('runs') or []}

    active_runs = []
    recent_completed = []
    for run in safe.get('runs') or []:
        if run.get('pr') != pr_num:
            continue
        if run.get('status') != 'completed':
            active_runs.append(_format_active_run(run, fifo_by_id.get(run['id']), include_jobs, now))
        else:
            recent_completed.append(_format_completed_run(run, include_jobs))

    active_runs.sort(key=lambda r: (r['rank'] if isinstance(r.get('rank'), int) else 10**9, r['id']))
    recent_completed.sort(
        key=lambda r: (stamp(r.get('completed_at')) or stamp(r.get('created_at')) or 0.0, r['id']),
        reverse=True,
    )

    payload = _common_meta(safe, error, loading, refresh_meta, stale)
    payload.update({
        'pr': pr_num,
        'active_runs': active_runs,
        'recent_completed': recent_completed,
    })
    return 200, payload


def build_run_response(snap, error, loading, refresh_meta, run_id, include_jobs, now, stale_after=180):
    if snap is None:
        return _unavailable(error, loading, refresh_meta)

    stale = is_stale(snap, now, stale_after=stale_after)
    safe = safe_snapshot(snap, error, now, stale_after=stale_after)
    run = next((r for r in (safe.get('runs') or []) if r.get('id') == run_id), None)
    if run is None:
        return 404, {'error': f'실행 {run_id}를 현재 스냅샷에서 찾을 수 없습니다'}

    fifo_by_id = {item['id']: item for item in (safe.get('fifo') or {}).get('runs') or []}
    if run.get('status') != 'completed':
        formatted = _format_active_run(run, fifo_by_id.get(run['id']), include_jobs, now)
    else:
        formatted = _format_completed_run(run, include_jobs)

    payload = _common_meta(safe, error, loading, refresh_meta, stale)
    payload['run'] = formatted
    return 200, payload
