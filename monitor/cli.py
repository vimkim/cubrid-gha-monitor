"""Terminal CLI for inspecting the viewer's CUBRID GHA CI runs."""
import argparse
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit, urlunsplit
from zoneinfo import ZoneInfo

from .demo import fixture, history_fixture
from .github import GitHub
from .history import FAILED, History
from .model import DEFAULT_CAPACITIES, stamp
from .observations import ObservationStore, cache_path
from .server import collect_snapshot, render_snapshot

DEFAULT_CAPS = dict(DEFAULT_CAPACITIES)
UNIT = 'cubrid-gha-monitor.service'
KST = ZoneInfo('Asia/Seoul')
RESULT_LABELS = {
    'success': ('✔', '성공'),
    'failure': ('✖', '실패'),
    'timed_out': ('✖', '시간 초과'),
    'startup_failure': ('✖', '시작 실패'),
    'cancelled': ('⊘', '취소'),
}
PR_STATES = {'open': '열림', 'draft': '초안', 'merged': '머지됨', 'closed': '닫힘'}
SOURCE_LABELS = {'daemon': '데몬', 'cache': '로컬 캐시', 'direct': '직접 조회', 'demo': '데모'}


def _normalize_url(raw):
    text = (raw or '').strip().rstrip('/')
    if not text:
        return None
    if '://' not in text:
        text = f'http://{text}'
    parts = urlsplit(text)
    host = parts.hostname
    if not host:
        return None
    if host == '0.0.0.0':
        netloc = f'127.0.0.1:{parts.port}' if parts.port else '127.0.0.1'
        parts = parts._replace(netloc=netloc)
    return urlunsplit((parts.scheme, parts.netloc, parts.path.rstrip('/'), '', ''))


def _read_service_env(env_path=None):
    if env_path is None:
        config_home = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config')
        env_path = config_home / 'cubrid-gha-monitor' / 'service.env'
    if not env_path.is_file():
        return {}
    values = {}
    try:
        lines = env_path.read_text(encoding='utf-8').splitlines()
    except OSError:
        return {}
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith('#') or '=' not in stripped:
            continue
        key, value = stripped.split('=', 1)
        values[key.strip()] = value.strip().strip('"').strip("'")
    return values


def discover_server_url(explicit_url=None, *, run=subprocess.run, env_path=None):
    """Return (connect_url, display_url) for the monitor daemon."""
    direct = explicit_url or os.environ.get('MONITOR_URL')
    if direct:
        normalized = _normalize_url(direct)
        if normalized:
            return normalized, normalized

    try:
        proc = run(
            ['systemctl', '--user', 'show', '-p', 'ActiveState,StatusText', '--', UNIT],
            capture_output=True, text=True, timeout=2.0, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        proc = None

    if proc is not None and proc.returncode == 0:
        props = {}
        for line in proc.stdout.splitlines():
            if '=' in line:
                k, v = line.split('=', 1)
                props[k.strip()] = v.strip()
        status_text = props.get('StatusText', '')
        if props.get('ActiveState') == 'active' and status_text.startswith(('http://', 'https://')):
            normalized = _normalize_url(status_text)
            if normalized:
                return normalized, normalized

    env_values = _read_service_env(env_path)
    host = env_values.get('MONITOR_HOST') or '127.0.0.1'
    port = env_values.get('MONITOR_PORT') or '8765'
    normalized = _normalize_url(f'http://{host}:{port}') or 'http://127.0.0.1:8765'
    return normalized, normalized


def _http_json(url, method='GET', timeout=5.0):
    req = urllib.request.Request(url, data=b'' if method == 'POST' else None, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode('utf-8'))


def _poll_until(getter, *, timeout, sleep, clock, stop_fn):
    start = clock()
    while clock() - start < timeout:
        sleep(0.5)
        data = getter()
        if stop_fn(data, clock() - start):
            return data
    return getter()


def fetch_snapshot(connect_url, display_url, *, refresh=False, demo=False, no_daemon=False,
                   timeout=90.0, http_json=_http_json, sleep=time.sleep, clock=time.monotonic,
                   err=sys.stderr):
    """Fetch active/recent CI snapshot from demo, daemon, local SQLite cache, or GitHub."""
    if demo:
        now = time.time()
        return render_snapshot(fixture(now), now, DEFAULT_CAPS), {
            'source': 'demo', 'error': None, 'loading': False, 'refresh': None, 'url': None,
        }

    if not no_daemon:
        try:
            data = http_json(f'{connect_url}/api/snapshot', 'GET', 5.0)
            if refresh:
                prev_observed = (data.get('snapshot') or {}).get('observed_at')
                res = http_json(f'{connect_url}/api/refresh', 'POST', 5.0)
                triggered, loading = bool(res.get('triggered')), bool(res.get('loading'))
                if triggered or loading:
                    print('모니터 캐시 갱신 중...', file=err)
                    saw_loading = loading

                    def done(cur, elapsed):
                        nonlocal saw_loading
                        now_observed = (cur.get('snapshot') or {}).get('observed_at')
                        now_loading = bool(cur.get('loading'))
                        if now_loading:
                            saw_loading = True
                        if now_observed and now_observed != prev_observed:
                            return True
                        if saw_loading and not now_loading:
                            return True
                        return elapsed >= 2.0 and not saw_loading and not now_loading

                    data = _poll_until(
                        lambda: http_json(f'{connect_url}/api/snapshot', 'GET', 5.0),
                        timeout=timeout, sleep=sleep, clock=clock, stop_fn=done,
                    )
                else:
                    print('모니터 캐시가 최근에 갱신되었거나 대기 중이라 현재 스냅샷을 표시합니다.', file=err)
            elif data.get('snapshot') is None and data.get('loading'):
                print('모니터 초기 스냅샷 수집 중...', file=err)
                data = _poll_until(
                    lambda: http_json(f'{connect_url}/api/snapshot', 'GET', 5.0),
                    timeout=timeout, sleep=sleep, clock=clock,
                    stop_fn=lambda cur, _: cur.get('snapshot') is not None or not cur.get('loading'),
                )
            return data.get('snapshot'), {
                'source': 'daemon',
                'error': data.get('error'),
                'loading': bool(data.get('loading')),
                'refresh': data.get('refresh'),
                'url': display_url,
            }
        except (urllib.error.URLError, OSError, TimeoutError, ValueError):
            pass

    store, previous, saved = None, None, None
    caps = DEFAULT_CAPS
    try:
        store = ObservationStore(cache_path())
        saved = store.load()
        if saved is not None:
            previous = saved[1]
        cached_caps = store.load_capacities()
        if isinstance(cached_caps, dict) and isinstance(cached_caps.get('capacities'), dict) and cached_caps['capacities']:
            caps = {k: int(cached_caps['capacities'].get(k, DEFAULT_CAPS[k])) for k in DEFAULT_CAPS}
    except Exception:
        store = None

    if not refresh and saved is not None:
        observed_at, raw = saved
        return render_snapshot(raw, observed_at, caps), {
            'source': 'cache', 'error': None, 'loading': False, 'refresh': None, 'url': None,
        }

    print('GitHub에서 활성 CI 실행을 직접 수집 중...', file=err)
    snap = collect_snapshot(GitHub(previous=previous), False, caps, store=store)
    return snap, {'source': 'direct', 'error': None, 'loading': False, 'refresh': None, 'url': None}


def fetch_history(connect_url, display_url, *, refresh=False, demo=False, no_daemon=False,
                  timeout=90.0, http_json=_http_json, sleep=time.sleep, clock=time.monotonic,
                  err=sys.stderr):
    """Fetch recently completed PR CI history from demo, daemon, or GitHub."""
    if demo:
        return history_fixture(time.time()), {
            'source': 'demo', 'error': None, 'loading': False, 'url': None,
        }

    if not no_daemon:
        try:
            data = http_json(f'{connect_url}/api/history', 'GET', 5.0)
            if refresh:
                prev_observed = (data.get('history') or {}).get('observed_at')
                res = http_json(f'{connect_url}/api/history/refresh', 'POST', 5.0)
                triggered, loading = bool(res.get('triggered')), bool(res.get('loading'))
                if triggered or loading:
                    print('최근 완료 이력 갱신 중...', file=err)
                    saw_loading = loading

                    def done(cur, elapsed):
                        nonlocal saw_loading
                        now_observed = (cur.get('history') or {}).get('observed_at')
                        now_loading = bool(cur.get('loading'))
                        if now_loading:
                            saw_loading = True
                        if now_observed and now_observed != prev_observed and not now_loading:
                            return True
                        if saw_loading and not now_loading:
                            return True
                        return elapsed >= 2.0 and not saw_loading and not now_loading

                    data = _poll_until(
                        lambda: http_json(f'{connect_url}/api/history', 'GET', 5.0),
                        timeout=timeout, sleep=sleep, clock=clock, stop_fn=done,
                    )
                else:
                    print('최근 완료 이력이 최근에 갱신되었거나 대기 중이라 기존 이력을 표시합니다.', file=err)
            elif data.get('history') is None and data.get('loading'):
                print('최근 완료 이력 수집 중 (최초 30초 정도 소요)...', file=err)
                data = _poll_until(
                    lambda: http_json(f'{connect_url}/api/history', 'GET', 5.0),
                    timeout=timeout, sleep=sleep, clock=clock,
                    stop_fn=lambda cur, _: not cur.get('loading'),
                )
            return data.get('history'), {
                'source': 'daemon',
                'error': data.get('error'),
                'loading': bool(data.get('loading')),
                'url': display_url,
            }
        except (urllib.error.URLError, OSError, TimeoutError, ValueError):
            pass

    print('GitHub에서 최근 완료 CI 이력을 직접 수집 중...', file=err)
    hist = History(GitHub()).collect()
    return hist, {'source': 'direct', 'error': None, 'loading': False, 'url': None}


def failed_summary(names):
    """Collapse shard job names into a concise per-suite failure summary."""
    suites, collects, others = {}, [], []
    for name in names:
        m = re.match(r'^(\S+) / shard \S+ (\d+)$', name)
        if m:
            suites.setdefault(m.group(1), []).append(m.group(2))
            continue
        m = re.match(r'^(\S+) / collect$', name)
        if m:
            collects.append(m.group(1))
        else:
            others.append(name)
    parts = []
    for suite, shards in suites.items():
        ordered = sorted(shards, key=lambda x: int(x))
        shown = ', '.join(ordered[:8])
        extra = f' 외 {len(ordered) - 8}개' if len(ordered) > 8 else ''
        parts.append(f'{suite} {shown}{extra}')
    for suite in collects:
        if suite not in suites:
            parts.append(f'{suite} / collect')
    return ' · '.join([*parts, *others])


def clean_title(title, max_len=68):
    text = re.sub(r'^PR\s*#\d+\s*[·:-]?\s*', '', title or '', flags=re.I)
    text = re.sub(r'^\[CBRD-\d+\]\s*', '', text, flags=re.I)
    text = re.sub(r'\s+', ' ', text).strip()
    if len(text) <= max_len:
        return text
    return text[:max_len - 1].rstrip() + '…'


def format_clock(iso_str, now=None):
    ts = stamp(iso_str)
    if ts is None:
        return '미확인'
    now_ts = time.time() if now is None else now
    dt = datetime.fromtimestamp(ts, KST)
    today = datetime.fromtimestamp(now_ts, KST).date()
    d = dt.date()
    hm = dt.strftime('%H:%M')
    if d == today:
        return f'오늘 {hm}'
    if d == today - timedelta(days=1):
        return f'어제 {hm}'
    if d == today + timedelta(days=1):
        return f'내일 {hm}'
    return f'{dt.month}/{dt.day} {hm}'


def format_span(seconds):
    if seconds is None:
        return '-'
    minutes = max(0, round(seconds / 60))
    if minutes < 1:
        return '<1분'
    if minutes < 60:
        return f'{minutes}분'
    return f'{minutes // 60}시간 {minutes % 60}분'


def format_age(iso_str, now=None):
    ts = stamp(iso_str)
    if ts is None:
        return '시각 미확인'
    now_ts = time.time() if now is None else now
    delta = max(0, int(now_ts - ts))
    if delta < 60:
        return f'{delta}초 전'
    if delta < 3600:
        return f'{delta // 60}분 전'
    return f'{delta // 3600}시간 전'


def run_url(run):
    attempt = run.get('attempt') or run.get('run_attempt') or 1
    return f"https://github.com/CUBRID/cubrid/actions/runs/{run['id']}/attempts/{attempt}"


def _clean_pr(pr):
    if pr is None:
        return None
    cleaned = str(pr).strip().lstrip('#')
    return cleaned or None


def _finish_sort_key(run):
    finish = run.get('finish') or {}
    if finish.get('kind') == 'window':
        ts = stamp(finish.get('expected'))
        if ts is not None:
            return (0, ts, run.get('rank', 0))
    return (1, float('inf'), run.get('rank', 0))


def filter_active_runs(snap, *, include_all=False, pr=None):
    fifo_runs = (snap.get('fifo') or {}).get('runs') or []
    pr_query = _clean_pr(pr)
    out = []
    for run in fifo_runs:
        if not include_all and not run.get('mine'):
            continue
        if pr_query and pr_query not in str(run.get('pr') or ''):
            continue
        out.append(run)
    out.sort(key=_finish_sort_key)
    return out


def filter_history_prs(hist, *, days=3, include_cancelled=False, pr=None, now=None):
    now_ts = time.time() if now is None else now
    since = now_ts - days * 86400
    pr_query = _clean_pr(pr)
    out = []
    for entry in hist.get('prs') or []:
        if pr_query and pr_query not in str(entry.get('pr') or ''):
            continue
        visible = []
        for run in entry.get('runs') or []:
            completed_ts = stamp(run.get('completed_at'))
            if completed_ts is None or completed_ts < since:
                continue
            if not include_cancelled and run.get('conclusion') == 'cancelled':
                continue
            visible.append(run)
        if visible:
            visible.sort(key=lambda r: stamp(r.get('completed_at')) or 0.0)
            out.append({**entry, 'visible': visible, 'last': visible[-1]})
    out.sort(key=lambda e: (stamp(e['last'].get('completed_at')) or 0.0, e.get('pr') or 0), reverse=True)
    return out


def render_active(snap, meta, *, include_all=False, pr=None, now=None):
    now_ts = time.time() if now is None else now
    fifo = snap.get('fifo') or {}
    all_runs = fifo.get('runs') or []
    runs = filter_active_runs(snap, include_all=include_all, pr=pr)
    title_label = '전체 CI 진행 중' if include_all else '내 CI 진행 중'
    viewer = snap.get('viewer') or '미확인'
    age_str = format_age(snap.get('observed_at'), now_ts)
    src_label = SOURCE_LABELS.get(meta.get('source'), meta.get('source') or '')
    src_part = f' ({src_label})' if src_label else ''

    lines = [f'[{title_label}] {viewer} · {len(runs)}건 (전체 활성 {len(all_runs)}건) · {age_str}{src_part}']
    if meta.get('error'):
        lines.append(f"경고: 최근 갱신 오류 ({meta['error']})")
    condition = fifo.get('condition') or {}
    if condition.get('kind') == 'unknown' and condition.get('text'):
        lines.append(f"참고: FIFO 예상 제한 ({condition['text']})")
    for warning in (snap.get('warnings') or [])[:3]:
        lines.append(f'참고: {warning}')

    if not runs:
        if not include_all and not snap.get('viewer'):
            lines.append('현재 사용자를 확인할 수 없습니다.')
        elif pr:
            lines.append(f"PR #{_clean_pr(pr)}에 해당하는 진행 중 CI가 없습니다.")
        elif not include_all:
            lines.append('대기 또는 진행 중인 내 CI가 없습니다.')
        else:
            lines.append('대기 또는 진행 중인 CI가 없습니다.')
    else:
        for run in runs:
            pr_str = f"PR #{run['pr']}" if run.get('pr') else 'develop 푸시'
            cbrd_str = run.get('cbrd') or '-'
            running_part = f", 실행 {run['jobs_running']}" if run.get('jobs_running') else ''
            progress = f"{run.get('stage') or '-'} ({run.get('jobs_done', 0)}/{run.get('jobs_total', 0)}{running_part})"
            finish = run.get('finish') or {}
            if finish.get('kind') == 'window' and finish.get('expected'):
                exp_ts = stamp(finish['expected'])
                left_str = format_span(max(0, exp_ts - now_ts)) if exp_ts is not None else '-'
                eta_str = f"{format_clock(finish['expected'], now_ts)} ({left_str} 남음)"
            elif finish.get('kind') == 'unknown':
                eta_str = finish.get('text') or '예상 불가'
            else:
                eta_str = '예상 불가'
            lines.append(f"#{run.get('rank', '-')}  {pr_str}  {cbrd_str}  {progress}  예상 종료 {eta_str}")
            extra = ''
            if include_all and not run.get('mine'):
                if run.get('develop_push'):
                    extra = ' [develop]'
                elif run.get('author'):
                    extra = f" [@{run['author']}]"
            lines.append(f"    {clean_title(run.get('title'))}{extra} · {run_url(run)}")

    if meta.get('url'):
        lines.append(f"대시보드: {meta['url']}/queue")
    return '\n'.join(lines)


def render_history(hist, meta, *, days=3, include_cancelled=False, pr=None, now=None):
    now_ts = time.time() if now is None else now
    prs = filter_history_prs(hist, days=days, include_cancelled=include_cancelled, pr=pr, now=now_ts)
    counts = {'ok': 0, 'fail': 0, 'cancel': 0}
    total_runs = 0
    for entry in prs:
        for run in entry['visible']:
            total_runs += 1
            conc = run.get('conclusion')
            if conc == 'success':
                counts['ok'] += 1
            elif conc in FAILED:
                counts['fail'] += 1
            else:
                counts['cancel'] += 1

    viewer = hist.get('viewer') or '미확인'
    age_str = format_age(hist.get('observed_at'), now_ts)
    src_label = SOURCE_LABELS.get(meta.get('source'), meta.get('source') or '')
    src_part = f' ({src_label})' if src_label else ''
    cancel_part = f" · 취소 {counts['cancel']}" if include_cancelled else ''
    lines = [
        f"[내 CI 최근 완료 ({days}일)] {viewer} · PR {len(prs)}개 · 실행 {total_runs}건 "
        f"(성공 {counts['ok']} · 실패 {counts['fail']}{cancel_part}) · {age_str}{src_part}"
    ]
    if meta.get('error'):
        lines.append(f"경고: 최근 갱신 오류 ({meta['error']})")
    for warning in (hist.get('warnings') or [])[:3]:
        lines.append(f'참고: {warning}')

    if not prs:
        lines.append(f'최근 {days}일 동안 완료된 내 CI가 없습니다.')
    else:
        for entry in prs:
            last = entry['last']
            conc = last.get('conclusion')
            mark, label = RESULT_LABELS.get(conc, ('?', conc or '알 수 없음'))
            state_text = PR_STATES.get(entry.get('state'), entry.get('state') or '')
            state_part = f' ({state_text})' if state_text else ''
            cbrd_str = entry.get('cbrd') or '-'
            start_ts = stamp(last.get('triggered_at'))
            end_ts = stamp(last.get('completed_at'))
            dur = (end_ts - start_ts) if (start_ts is not None and end_ts is not None and end_ts >= start_ts) else None
            chips = ''.join(RESULT_LABELS.get(r.get('conclusion'), ('?', ''))[0] for r in entry['visible'])
            lines.append(
                f"{mark} PR #{entry['pr']}{state_part}  {cbrd_str}  {label}  "
                f"{format_clock(last.get('completed_at'), now_ts)} ({format_span(dur)})  [{chips}]"
            )
            lines.append(f"    {clean_title(entry.get('title'))} · {run_url(last)}")
            if conc in FAILED:
                failed_jobs = last.get('failed_jobs')
                if failed_jobs is None:
                    lines.append('    실패 작업: 목록을 읽지 못했습니다')
                elif failed_jobs:
                    lines.append(f'    실패 작업: {failed_summary(failed_jobs)}')

    if meta.get('url'):
        lines.append(f"대시보드: {meta['url']}/history")
    return '\n'.join(lines)


def _active_json_payload(snap, meta, *, include_all=False, pr=None):
    fifo_runs = (snap.get('fifo') or {}).get('runs') or []
    return {
        'meta': meta,
        'viewer': snap.get('viewer'),
        'observed_at': snap.get('observed_at'),
        'total_active': len(fifo_runs),
        'runs': filter_active_runs(snap, include_all=include_all, pr=pr),
    }


def _history_json_payload(hist, meta, *, days=3, include_cancelled=False, pr=None, now=None):
    return {
        'meta': meta,
        'viewer': hist.get('viewer'),
        'observed_at': hist.get('observed_at'),
        'days': days,
        'prs': filter_history_prs(hist, days=days, include_cancelled=include_cancelled, pr=pr, now=now),
    }


def _validate_days(value):
    days = int(value)
    if not 1 <= days <= 5:
        raise argparse.ArgumentTypeError('--days must be between 1 and 5')
    return days


def build_parser():
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument('--url', help='Explicit monitor daemon URL')
    common.add_argument('--refresh', action='store_true', help='Force refresh before displaying')
    common.add_argument('--json', action='store_true', dest='as_json', help='Output structured JSON')
    common.add_argument('--timeout', type=float, default=90.0, help='Max polling timeout in seconds')
    common.add_argument('--no-daemon', action='store_true', help='Skip daemon HTTP API and use local/direct')
    common.add_argument('--pr', help='Filter by PR number')
    common.add_argument('--demo', action='store_true', help='Use built-in demo fixture data')

    parser = argparse.ArgumentParser(prog='python3 -m monitor.cli', description='CUBRID GHA CI terminal status')
    sub = parser.add_subparsers(dest='command', required=True)

    p_active = sub.add_parser('active', parents=[common], help='Show active CI runs')
    p_active.add_argument('--all', action='store_true', dest='include_all', help='Include all active runs')

    p_history = sub.add_parser('history', parents=[common], help='Show recently completed CI runs')
    p_history.add_argument('--days', type=_validate_days, default=3, help='Lookback window in days (1..5)')
    p_history.add_argument('--include-cancelled', action='store_true', help='Include cancelled runs')

    p_summary = sub.add_parser('summary', parents=[common], help='Show active + recent completed CI runs')
    p_summary.add_argument('--days', type=_validate_days, default=1, help='History lookback window in days (1..5)')
    p_summary.add_argument('--include-cancelled', action='store_true', help='Include cancelled runs')
    return parser


def main(argv=None, *, out=None, err=None):
    out = sys.stdout if out is None else out
    err = sys.stderr if err is None else err
    args = build_parser().parse_args(argv)
    connect_url, display_url = discover_server_url(args.url)
    now_ts = time.time()

    try:
        if args.command == 'active':
            snap, meta = fetch_snapshot(
                connect_url, display_url, refresh=args.refresh, demo=args.demo,
                no_daemon=args.no_daemon, timeout=args.timeout, err=err,
            )
            if snap is None:
                msg = meta.get('error') or '스냅샷을 가져오지 못했습니다.'
                print(f'오류: {msg}', file=err)
                return 1
            if args.as_json:
                print(json.dumps(_active_json_payload(snap, meta, include_all=args.include_all, pr=args.pr),
                                 ensure_ascii=False, indent=2), file=out)
            else:
                print(render_active(snap, meta, include_all=args.include_all, pr=args.pr, now=now_ts), file=out)
            return 0

        if args.command == 'history':
            hist, meta = fetch_history(
                connect_url, display_url, refresh=args.refresh, demo=args.demo,
                no_daemon=args.no_daemon, timeout=args.timeout, err=err,
            )
            if hist is None:
                msg = meta.get('error') or '최근 완료 이력을 가져오지 못했습니다.'
                print(f'오류: {msg}', file=err)
                return 1
            if args.as_json:
                print(json.dumps(_history_json_payload(hist, meta, days=args.days,
                                                       include_cancelled=args.include_cancelled,
                                                       pr=args.pr, now=now_ts),
                                 ensure_ascii=False, indent=2), file=out)
            else:
                print(render_history(hist, meta, days=args.days,
                                     include_cancelled=args.include_cancelled, pr=args.pr, now=now_ts), file=out)
            return 0

        if args.command == 'summary':
            snap, snap_meta = fetch_snapshot(
                connect_url, display_url, refresh=args.refresh, demo=args.demo,
                no_daemon=args.no_daemon, timeout=args.timeout, err=err,
            )
            hist, hist_meta = fetch_history(
                connect_url, display_url, refresh=args.refresh, demo=args.demo,
                no_daemon=args.no_daemon, timeout=args.timeout, err=err,
            )
            if snap is None or hist is None:
                msg = (snap_meta.get('error') if snap is None else hist_meta.get('error')) or 'CI 정보를 가져오지 못했습니다.'
                print(f'오류: {msg}', file=err)
                return 1
            if args.as_json:
                payload = {
                    'active': _active_json_payload(snap, snap_meta, include_all=False, pr=args.pr),
                    'history': _history_json_payload(hist, hist_meta, days=args.days,
                                                     include_cancelled=args.include_cancelled,
                                                     pr=args.pr, now=now_ts),
                }
                print(json.dumps(payload, ensure_ascii=False, indent=2), file=out)
            else:
                print(render_active(snap, snap_meta, include_all=False, pr=args.pr, now=now_ts), file=out)
                print('', file=out)
                print(render_history(hist, hist_meta, days=args.days,
                                     include_cancelled=args.include_cancelled, pr=args.pr, now=now_ts), file=out)
            return 0
    except Exception as exc:
        print(f'오류: {exc}', file=err)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
