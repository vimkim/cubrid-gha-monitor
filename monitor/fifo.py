"""Whole-queue completion forecast under the assumption that GitHub serves runs FIFO.

Every active run is ordered by the time its current attempt was triggered. A discrete-event
simulation replays the remaining work of all runs on the configured pool capacities: a free slot
always goes to the ready job of the earliest-triggered run, and a slot no earlier run can use goes
to a later run. Job dependencies follow gha-ci: build -> plan -> suite shards -> collect.
Runs whose suite shards have not materialized yet use the most common completed full-run shape.
"""
from collections import Counter, defaultdict
import heapq
from itertools import count
import re

from .model import group, iso, stamp, unknown

SLOT_POOLS = ('build', 'general', 'light')
SHARD_STAGES = ('shell', 'sql', 'medium', 'sql_by_cci')
SCENARIOS = (('earliest', 0.1), ('expected', 0.5), ('latest', 0.9))
HISTORY_WINDOW = 14 * 86400
MIN_SAMPLES = 3
STUCK_EMPTY_RUN = 3600
OVERRUN_REMAINING = 60
FALLBACK_DURATION = 300
FALLBACK_DURATIONS = {'collect': 30}


def phase(job):
    if job['stage'] == 'build':
        return 0
    if job['stage'] == 'plan':
        return 1
    if job['stage'] in SHARD_STAGES:
        return 2
    if group(job.get('name')) == 'collect':
        return 3
    return None


def cbrd(title):
    match = re.search(r'\bCBRD-\d+\b', title or '', re.I)
    return match.group(0).upper() if match else None


def quantile(values, q):
    if not values:
        return None
    pos = (len(values) - 1) * q
    low = int(pos)
    high = min(low + 1, len(values) - 1)
    return values[low] + (values[high] - values[low]) * (pos - low)


def durations(runs, now):
    """Successful job durations from the last 14 days keyed by (pool, group) and by group."""
    by_key, by_group = defaultdict(list), defaultdict(list)
    for run in runs:
        if run['status'] != 'completed' or not run['jobs_complete']:
            continue
        for j in run['jobs']:
            start, end = stamp(j.get('started_at')), stamp(j.get('completed_at'))
            if j['state'] != 'done' or j.get('conclusion') != 'success' or not start or not end:
                continue
            if not 0 < end - start < 86400 or not 0 <= now - end <= HISTORY_WINDOW:
                continue
            by_key[(j['pool'], group(j.get('name')))].append(end - start)
            by_group[group(j.get('name'))].append(end - start)
    for values in (*by_key.values(), *by_group.values()):
        values.sort()
    return by_key, by_group


def template(runs):
    """Most common slot-pool job multiset among completed runs that ran shell shards."""
    shapes = Counter()
    for run in runs:
        if run['status'] != 'completed' or not run['jobs_complete']:
            continue
        jobs = [j for j in run['jobs'] if j['pool'] in SLOT_POOLS and j['state'] == 'done' and phase(j) in (0, 1, 2)]
        if not any(j['stage'] == 'shell' for j in jobs):
            continue
        shapes[tuple(sorted(Counter((j['pool'], j['stage'], group(j.get('name')), phase(j)) for j in jobs).items()))] += 1
    if not shapes:
        return None
    shape, _ = shapes.most_common(1)[0]
    return [{'pool': p, 'stage': s, 'group': g, 'phase': ph} for (p, s, g, ph), n in shape for _ in range(n)]


def trigger_time(run):
    return run.get('run_started_at') or run.get('created_at') or ''


def forecast(runs, now, capacities, viewer=None, coverage=True):
    by_key, by_group = durations(runs, now)
    shape = template(runs)
    active, excluded = [], []
    for run in runs:
        if run['status'] == 'completed':
            continue
        if not run['jobs'] and now - (stamp(trigger_time(run)) or now) > STUCK_EMPTY_RUN:
            excluded.append({'id': run['id'], 'attempt': run['attempt'], 'pr': run['pr'], 'title': run['title'],
                             'reason': '작업이 생성되지 않은 채 1시간 넘게 대기 중'})
            continue
        active.append(run)
    active.sort(key=lambda r: (trigger_time(r), r['id'], r['attempt']))
    fallbacks = set()

    def samples(pool_name, group_name):
        values = by_key.get((pool_name, group_name), [])
        if len(values) >= MIN_SAMPLES:
            return values
        fallbacks.add(f'{pool_name}/{group_name}')
        values = by_group.get(group_name, [])
        return values if len(values) >= MIN_SAMPLES else None

    memo = {}

    def duration(pool_name, group_name, q, elapsed=None):
        if elapsed is None and (pool_name, group_name, q) in memo:
            return memo[(pool_name, group_name, q)]
        values = samples(pool_name, group_name)
        if values is None:
            default = FALLBACK_DURATIONS.get(group_name, FALLBACK_DURATION)
            return default if elapsed is None else max(OVERRUN_REMAINING, default - elapsed)
        if elapsed is None:
            memo[(pool_name, group_name, q)] = quantile(values, q)
            return memo[(pool_name, group_name, q)]
        longer = [v for v in values if v > elapsed]
        return quantile(longer, q) - elapsed if longer else OVERRUN_REMAINING

    plans = []
    for rank, run in enumerate(active, 1):
        jobs = []
        for j in run['jobs']:
            ph = phase(j)
            if j['pool'] not in SLOT_POOLS or ph is None or j['state'] in ('skipped', 'cancelled'):
                continue
            jobs.append({'pool': j['pool'], 'stage': j['stage'], 'group': group(j.get('name')), 'phase': ph,
                         'state': 'waiting' if j['state'] == 'unknown' else j['state'],
                         'started_at': stamp(j.get('started_at')) if j['state'] in ('running', 'done') else None,
                         'order': (j.get('created_at') or '', j.get('id') or 0)})
        planned = any(j['stage'] == 'plan' and j['state'] == 'done' for j in run['jobs'])
        has_shards = any(j['phase'] == 2 for j in jobs)
        assumed = False
        if not planned and not has_shards and shape:
            have = Counter((j['pool'], j['group']) for j in jobs)
            for t in shape:
                key = (t['pool'], t['group'])
                if have[key]:
                    have[key] -= 1
                    continue
                jobs.append({**t, 'state': 'waiting', 'started_at': None, 'order': ('~', 0)})
            assumed = True
        if any(j['phase'] == 2 and j['state'] != 'done' for j in jobs):
            jobs.append({'pool': 'light', 'stage': 'other', 'group': 'collect', 'phase': 3, 'state': 'waiting',
                         'started_at': None, 'order': ('~~', 0), 'virtual': True})
        lead = 'general' if any(j['phase'] == 2 and j['pool'] == 'general' for j in jobs) else 'light'
        shard_starts = [j['started_at'] for j in jobs if j['phase'] == 2 and j['pool'] == lead and j['started_at']]
        plans.append({'run': run, 'rank': rank, 'jobs': jobs, 'assumed': assumed, 'planned': planned, 'lead': lead,
                      'shard_started': min(shard_starts) if shard_starts else None})

    def simulate(q):
        free = {p: capacities.get(p, 0) for p in SLOT_POOLS}
        events, ready, tick = [], {p: [] for p in SLOT_POOLS}, count()
        state = []
        for idx, plan in enumerate(plans):
            remaining = Counter(j['phase'] for j in plan['jobs'] if j['state'] != 'done')
            state.append({'remaining': remaining, 'released': set(), 'finish': now, 'shard_start': None})
            for j in plan['jobs']:
                if j['state'] == 'running':
                    elapsed = max(0, now - j['started_at']) if j['started_at'] else 0
                    free[j['pool']] -= 1
                    heapq.heappush(events, (now + duration(j['pool'], j['group'], q, elapsed), next(tick), idx, j))

        def release(idx):
            st = state[idx]
            for ph in range(4):
                if ph not in st['released']:
                    st['released'].add(ph)
                    for j in plans[idx]['jobs']:
                        if j['phase'] == ph and j['state'] == 'waiting':
                            heapq.heappush(ready[j['pool']], (plans[idx]['rank'], j['order'], next(tick), idx, j))
                if st['remaining'][ph]:
                    return

        for idx in range(len(plans)):
            release(idx)
        t = now
        while True:
            for p in SLOT_POOLS:
                while free[p] > 0 and ready[p]:
                    *_, idx, j = heapq.heappop(ready[p])
                    free[p] -= 1
                    heapq.heappush(events, (t + duration(j['pool'], j['group'], q), next(tick), idx, j))
                    if j['phase'] == 2 and j['pool'] == plans[idx]['lead'] and state[idx]['shard_start'] is None:
                        state[idx]['shard_start'] = t
            if not events:
                break
            t, _, idx, j = heapq.heappop(events)
            free[j['pool']] += 1
            st = state[idx]
            st['remaining'][j['phase']] -= 1
            st['finish'] = max(st['finish'], t)
            release(idx)
        return state, any(ready[p] for p in SLOT_POOLS)

    missing = [p for p in SLOT_POOLS if not capacities.get(p)]
    reason = None
    if missing:
        reason = ('capacity', f"풀 용량 미확인: {', '.join(missing)}")
    elif not coverage:
        reason = ('coverage', '활성 작업 수집이 불완전합니다')
    elif not shape and any(not p['planned'] and not any(j['phase'] == 2 for j in p['jobs']) for p in plans):
        reason = ('template', '완료된 전체 실행 이력이 없어 작업 구성을 가정할 수 없습니다')

    results = {}
    if not reason:
        for name, q in SCENARIOS:
            state, stuck = simulate(q)
            if stuck:
                reason = ('capacity', '풀 용량 설정을 확인하세요')
                break
            results[name] = state

    viewer_login = (viewer or '').lower()
    items = []
    for idx, plan in enumerate(plans):
        run = plan['run']
        materialized = [j for j in run['jobs'] if j['pool'] in SLOT_POOLS and j['state'] not in ('skipped', 'cancelled')]
        total = len([j for j in plan['jobs'] if not j.get('virtual')])
        done = len([j for j in plan['jobs'] if j['state'] == 'done' and not j.get('virtual')])
        running = len([j for j in materialized if j['state'] == 'running'])
        item = {
            'rank': plan['rank'], 'id': run['id'], 'attempt': run['attempt'], 'run_number': run.get('run_number'),
            'pr': run['pr'], 'cbrd': cbrd(run['title']), 'title': run['title'], 'author': run['author'],
            'develop_push': run['develop_push'], 'status': run['status'],
            'mine': bool(viewer_login) and (run['author'] or '').lower() == viewer_login and not run['develop_push'],
            'triggered_at': trigger_time(run) or None, 'actual_start': run['actual_start'],
            'jobs_done': done, 'jobs_total': total, 'jobs_running': running,
            'stage': current_stage(plan['jobs']), 'assumed_shape': plan['assumed'],
        }
        if reason:
            item['finish'] = unknown(*reason)
            item['shard_start'] = ({'kind': 'observed', 'at': iso(plan['shard_started'])}
                                   if plan['shard_started'] is not None else unknown(*reason))
        else:
            exp = results['expected'][idx]
            item['finish'] = {'kind': 'window', 'expected': iso(exp['finish']),
                              'earliest': iso(min(r[idx]['finish'] for r in results.values())),
                              'latest': iso(max(r[idx]['finish'] for r in results.values()))}
            if plan['shard_started'] is not None:
                item['shard_start'] = {'kind': 'observed', 'at': iso(plan['shard_started'])}
            elif exp['shard_start'] is not None:
                item['shard_start'] = {'kind': 'window', 'expected': iso(exp['shard_start']),
                                       'earliest': iso(min(r[idx]['shard_start'] for r in results.values())),
                                       'latest': iso(max(r[idx]['shard_start'] for r in results.values()))}
            else:
                item['shard_start'] = unknown('no_shards', '스위트 샤드 없음')
        items.append(item)

    return {
        'assumption': 'run all 트리거 순서대로 FIFO로 실행된다는 가정의 시뮬레이션',
        'condition': unknown(*reason) if reason else {'kind': 'model', 'text': 'FIFO 시뮬레이션'},
        'capacities': {p: capacities.get(p, 0) for p in SLOT_POOLS},
        'quantiles': {name: q for name, q in SCENARIOS},
        'template_jobs': len(shape) if shape else 0,
        'fallback_groups': sorted(fallbacks),
        'excluded': excluded,
        'runs': items,
    }


def current_stage(jobs):
    real = [j for j in jobs if not j.get('virtual')]
    for ph, name in ((0, '빌드'), (1, '플랜'), (2, '테스트'), (3, '수집')):
        group_jobs = [j for j in real if j['phase'] == ph]
        if not group_jobs or all(j['state'] == 'done' for j in group_jobs):
            continue
        if any(j['state'] == 'running' for j in group_jobs):
            return f'{name} 실행 중'
        if any(j['state'] == 'done' for j in group_jobs) and ph == 2:
            return f'{name} 일부 대기'
        return f'{name} 대기'
    return '마무리 중'
