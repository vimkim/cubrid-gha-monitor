import io
import json
import os
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch
import urllib.error

from monitor.cli import (
    discover_server_url,
    failed_summary,
    fetch_history,
    fetch_snapshot,
    filter_active_runs,
    filter_history_prs,
    main,
    render_active,
    render_history,
)
from monitor.demo import fixture, history_fixture
from monitor.model import iso
from monitor.observations import ObservationStore
from monitor.server import render_snapshot

NOW = 1800000000
CAPS = {'build': 8, 'general': 174, 'light': 20}


class DiscoverServerUrlTests(unittest.TestCase):
    def test_explicit_and_env_url(self):
        with patch.dict(os.environ, {'MONITOR_URL': 'http://10.0.0.1:9999/'}):
            self.assertEqual(
                discover_server_url('http://0.0.0.0:7777/'),
                ('http://127.0.0.1:7777', 'http://127.0.0.1:7777'),
            )
            self.assertEqual(
                discover_server_url(),
                ('http://10.0.0.1:9999', 'http://10.0.0.1:9999'),
            )

    def test_systemd_active_normalizes_all_interfaces(self):
        proc = SimpleNamespace(returncode=0, stdout='ActiveState=active\nStatusText=http://0.0.0.0:9000\n')
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(
                discover_server_url(run=lambda *a, **kw: proc, env_path=Path('/nonexistent')),
                ('http://127.0.0.1:9000', 'http://127.0.0.1:9000'),
            )

    def test_service_env_and_default_fallback(self):
        proc = SimpleNamespace(returncode=0, stdout='ActiveState=inactive\nStatusText=\n')
        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / 'service.env'
            env_file.write_text('MONITOR_HOST=192.168.4.2\nMONITOR_PORT=8888\n', encoding='utf-8')
            with patch.dict(os.environ, {}, clear=True):
                self.assertEqual(
                    discover_server_url(run=lambda *a, **kw: proc, env_path=env_file),
                    ('http://192.168.4.2:8888', 'http://192.168.4.2:8888'),
                )
                self.assertEqual(
                    discover_server_url(run=lambda *a, **kw: proc, env_path=Path(tmp) / 'missing.env'),
                    ('http://127.0.0.1:8765', 'http://127.0.0.1:8765'),
                )


class FailedSummaryTests(unittest.TestCase):
    def test_groups_sorts_truncates_and_skips_redundant_collect(self):
        names = [f'shell / shard shell {i:02d}' for i in (10, 2, 1, 9, 4, 5, 6, 7, 8, 3)]
        names.extend(['shell / collect', 'medium / collect', 'build (release)'])
        self.assertEqual(
            failed_summary(names),
            'shell 01, 02, 03, 04, 05, 06, 07, 08 외 2개 · medium / collect · build (release)',
        )


class ActiveRenderTests(unittest.TestCase):
    def setUp(self):
        self.snap = render_snapshot(fixture(NOW), NOW, CAPS)

    def test_filter_active_runs_mine_vs_all_and_pr(self):
        mine = filter_active_runs(self.snap)
        all_runs = filter_active_runs(self.snap, include_all=True)
        self.assertTrue(all(r['mine'] for r in mine))
        self.assertGreater(len(all_runs), len(mine))
        self.assertEqual([r['pr'] for r in filter_active_runs(self.snap, pr='#8601')], [8601])

    def test_filter_active_runs_sorts_by_expected_finish_with_unknown_last(self):
        snap = {
            'fifo': {
                'runs': [
                    {'rank': 1, 'pr': 101, 'mine': True, 'finish': {'kind': 'window', 'expected': iso(NOW + 900)}},
                    {'rank': 2, 'pr': 102, 'mine': True, 'finish': {'kind': 'unknown', 'text': '예상 불가'}},
                    {'rank': 3, 'pr': 103, 'mine': True, 'finish': {'kind': 'window', 'expected': iso(NOW + 120)}},
                    {'rank': 4, 'pr': 104, 'mine': True, 'finish': {'kind': 'unknown', 'text': '예상 불가'}},
                    {'rank': 5, 'pr': 105, 'mine': True, 'finish': {'kind': 'window', 'expected': iso(NOW + 120)}},
                ]
            }
        }
        self.assertEqual([r['pr'] for r in filter_active_runs(snap)], [103, 105, 101, 102, 104])

    def test_render_active_shows_eta_unknown_url_and_dashboard(self):
        text = render_active(self.snap, {'source': 'daemon', 'url': 'http://192.168.4.2:8765'}, now=NOW)
        self.assertIn('[내 CI 진행 중] vimkim', text)
        self.assertIn('PR #8601', text)
        self.assertIn('https://github.com/CUBRID/cubrid/actions/runs/', text)
        self.assertIn('예상 종료', text)
        self.assertIn('대시보드: http://192.168.4.2:8765/queue', text)


class HistoryRenderTests(unittest.TestCase):
    def setUp(self):
        self.hist = history_fixture(NOW)

    def test_filter_history_prs_days_and_cancelled(self):
        one_day = filter_history_prs(self.hist, days=1, now=NOW)
        self.assertEqual([p['pr'] for p in one_day], [8632, 8753, 8757])
        two_days = filter_history_prs(self.hist, days=2, now=NOW)
        self.assertNotIn(8754, [p['pr'] for p in two_days])
        with_cancelled = filter_history_prs(self.hist, days=2, include_cancelled=True, now=NOW)
        self.assertIn(8754, [p['pr'] for p in with_cancelled])

    def test_filter_history_prs_sorts_most_recent_completed_first_with_fractions(self):
        hist = {
            'prs': [
                {'pr': 1, 'runs': [{'id': 1, 'conclusion': 'success', 'completed_at': '2026-11-30T10:00:00Z'}]},
                {'pr': 2, 'runs': [{'id': 2, 'conclusion': 'success', 'completed_at': '2026-11-30T10:00:00.500Z'}]},
                {'pr': 3, 'runs': [{'id': 3, 'conclusion': 'success', 'completed_at': '2026-11-30T10:00:01Z'}]},
            ]
        }
        self.assertEqual([p['pr'] for p in filter_history_prs(hist, days=5, now=1796032810)], [3, 2, 1])

    def test_render_history_shows_failed_shards_and_missing_failed_jobs(self):
        hist = {
            'observed_at': iso(NOW),
            'viewer': 'vimkim',
            'warnings': [],
            'prs': [
                {
                    'pr': 9001, 'cbrd': 'CBRD-1', 'title': '[CBRD-1] Fail shards', 'state': 'open',
                    'runs': [{'id': 11, 'attempt': 1, 'conclusion': 'failure',
                              'triggered_at': iso(NOW - 1200), 'completed_at': iso(NOW - 300),
                              'failed_jobs': ['shell / shard shell 07', 'shell / collect']}],
                },
                {
                    'pr': 9002, 'cbrd': 'CBRD-2', 'title': '[CBRD-2] Unreadable jobs', 'state': 'draft',
                    'runs': [{'id': 12, 'attempt': 1, 'conclusion': 'timed_out',
                              'triggered_at': iso(NOW - 900), 'completed_at': iso(NOW - 600),
                              'failed_jobs': None}],
                },
            ],
        }
        text = render_history(hist, {'source': 'daemon', 'url': 'http://192.168.4.2:8765'}, days=3, now=NOW)
        self.assertIn('PR #9001 (열림)', text)
        self.assertIn('실패 작업: shell 07', text)
        self.assertIn('PR #9002 (초안)', text)
        self.assertIn('실패 작업: 목록을 읽지 못했습니다', text)
        self.assertIn('대시보드: http://192.168.4.2:8765/history', text)


class FetchPollingAndFallbackTests(unittest.TestCase):
    def test_fetch_snapshot_refresh_polls_until_observed_at_changes(self):
        responses = iter([
            {'snapshot': {'observed_at': 't1'}, 'loading': False, 'error': None, 'refresh': {}},
            {'triggered': True, 'loading': False},
            {'snapshot': {'observed_at': 't1'}, 'loading': True, 'error': None, 'refresh': {}},
            {'snapshot': {'observed_at': 't2'}, 'loading': False, 'error': None, 'refresh': {}},
        ])
        now_t = {'v': 0.0}

        def clock():
            return now_t['v']

        def sleep(dt):
            now_t['v'] += dt

        err = io.StringIO()
        snap, meta = fetch_snapshot(
            'http://127.0.0.1:8765', 'http://127.0.0.1:8765',
            refresh=True, timeout=10.0,
            http_json=lambda *a: next(responses), sleep=sleep, clock=clock, err=err,
        )
        self.assertEqual(snap['observed_at'], 't2')
        self.assertEqual(meta['source'], 'daemon')
        self.assertIn('갱신 중', err.getvalue())

    def test_fetch_snapshot_cooldown_returns_immediately(self):
        calls = []
        responses = iter([
            {'snapshot': {'observed_at': 't1'}, 'loading': False, 'error': None, 'refresh': {}},
            {'triggered': False, 'loading': False},
        ])

        def http_json(url, method, timeout):
            calls.append((method, url))
            return next(responses)

        err = io.StringIO()
        snap, _ = fetch_snapshot(
            'http://127.0.0.1:8765', 'http://127.0.0.1:8765',
            refresh=True, http_json=http_json, sleep=lambda _: self.fail('should not sleep'), err=err,
        )
        self.assertEqual(snap['observed_at'], 't1')
        self.assertEqual(len(calls), 2)

    def test_fetch_snapshot_falls_back_to_sqlite_cache_on_daemon_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / 'observations.sqlite3'
            store = ObservationStore(db_path)
            store.save(NOW, fixture(NOW))

            def raise_url(*a):
                raise urllib.error.URLError('down')

            with patch('monitor.cli.cache_path', return_value=db_path):
                snap, meta = fetch_snapshot(
                    'http://127.0.0.1:8765', 'http://127.0.0.1:8765',
                    http_json=raise_url,
                )
            self.assertEqual(meta['source'], 'cache')
            self.assertEqual(snap['viewer'], 'vimkim')

    def test_fetch_history_polls_on_demand_loading_and_refresh(self):
        responses = iter([
            {'history': None, 'loading': True, 'error': None},
            {'history': None, 'loading': True, 'error': None},
            {'history': {'observed_at': 'h1', 'prs': []}, 'loading': False, 'error': None},
        ])
        now_t = {'v': 0.0}
        err = io.StringIO()
        hist, meta = fetch_history(
            'http://127.0.0.1:8765', 'http://127.0.0.1:8765',
            http_json=lambda *a: next(responses),
            sleep=lambda dt: now_t.__setitem__('v', now_t['v'] + dt),
            clock=lambda: now_t['v'], err=err,
        )
        self.assertEqual(hist['observed_at'], 'h1')
        self.assertEqual(meta['source'], 'daemon')
        self.assertIn('이력 수집 중', err.getvalue())

        refresh_calls = []
        refresh_resps = iter([
            {'history': {'observed_at': 'h1', 'prs': []}, 'loading': False, 'error': None},
            {'triggered': True, 'loading': True},
            {'history': {'observed_at': 'h2', 'prs': []}, 'loading': False, 'error': None},
        ])

        def http_refresh(url, method, timeout):
            refresh_calls.append((method, url))
            return next(refresh_resps)

        hist2, _ = fetch_history(
            'http://127.0.0.1:8765', 'http://127.0.0.1:8765',
            refresh=True, http_json=http_refresh,
            sleep=lambda dt: now_t.__setitem__('v', now_t['v'] + dt),
            clock=lambda: now_t['v'], err=io.StringIO(),
        )
        self.assertEqual(hist2['observed_at'], 'h2')
        self.assertEqual(refresh_calls[1], ('POST', 'http://127.0.0.1:8765/api/history/refresh'))


class CliMainSmokeTests(unittest.TestCase):
    def test_demo_subcommands_and_json_output(self):
        for args in (
            ['active', '--demo'],
            ['history', '--demo', '--days', '1'],
            ['summary', '--demo'],
        ):
            out, err = io.StringIO(), io.StringIO()
            rc = main(args, out=out, err=err)
            self.assertEqual(rc, 0)
            self.assertTrue(out.getvalue().strip())

        for args, keys in (
            (['active', '--demo', '--json'], {'meta', 'viewer', 'observed_at', 'total_active', 'runs'}),
            (['history', '--demo', '--json'], {'meta', 'viewer', 'observed_at', 'days', 'prs'}),
            (['summary', '--demo', '--json'], {'active', 'history'}),
        ):
            out, err = io.StringIO(), io.StringIO()
            rc = main(args, out=out, err=err)
            self.assertEqual(rc, 0)
            payload = json.loads(out.getvalue())
            self.assertTrue(keys.issubset(payload.keys()))


if __name__ == '__main__':
    unittest.main()
