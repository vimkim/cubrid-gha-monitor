import unittest

from monitor.demo import fixture
from monitor.fifo import cbrd, quantile
from monitor.model import iso, snapshot, stamp
from monitor.server import safe_snapshot

NOW = 1800000000
LABELS = {'build': 'cubrid-arc-build', 'general': 'cubrid-arc', 'light': 'cubrid-arc-light'}


def job(id, name, pool, status, created, start=None, end=None, conclusion=None):
    return {'id': id, 'name': name, 'labels': [LABELS[pool]], 'status': status, 'conclusion': conclusion,
            'created_at': iso(NOW + created), 'started_at': iso(NOW + start) if start is not None else None,
            'completed_at': iso(NOW + end) if end is not None else None}


def history(n_runs=3, shell=1200, shards=2):
    runs = []
    for n in range(n_runs):
        base = -86400 * (n + 1)
        jobs = [job(n * 100 + 1, 'build (release)', 'build', 'completed', base, base, base + 120, 'success'),
                job(n * 100 + 2, 'plan', 'light', 'completed', base + 120, base + 120, base + 150, 'success')]
        jobs += [job(n * 100 + 10 + i, f'shard shell {i:02d}', 'general', 'completed', base + 150, base + 150,
                     base + 150 + shell, 'success') for i in range(shards)]
        runs.append({'id': 900 + n, 'run_attempt': 1, 'status': 'completed', 'conclusion': 'success',
                     'display_title': f'PR #{7000 + n} · old', 'created_at': iso(NOW + base), 'author': 'x', 'jobs': jobs})
    return runs


def queued(id, created, author='me', shards=2, title=None):
    jobs = [job(id * 10, 'build (release)', 'build', 'completed', created, created, created + 120, 'success'),
            job(id * 10 + 1, 'plan', 'light', 'completed', created + 120, created + 120, created + 150, 'success')]
    jobs += [job(id * 10 + 2 + i, f'shard shell {i:02d}', 'general', 'queued', created + 150, created + 150)
             for i in range(shards)]
    return {'id': id, 'run_attempt': 1, 'run_number': id + 5000, 'status': 'queued',
            'display_title': title or f'PR #{id} · [CBRD-{id}] work', 'pr': id, 'author': author,
            'created_at': iso(NOW + created), 'jobs': jobs}


def forecast(runs, caps=None, viewer='me'):
    raw = {'runs': runs, 'viewer': viewer, 'coverage': True}
    return snapshot(raw, NOW, caps or {'build': 1, 'general': 2, 'light': 1})['fifo']


class FifoTests(unittest.TestCase):
    def test_earlier_trigger_finishes_first_and_later_waits_for_slots(self):
        result = forecast(history() + [queued(2, -300), queued(1, -600)])
        first, second = result['runs']
        self.assertEqual((first['id'], first['rank']), (1, 1))
        self.assertEqual(stamp(first['finish']['expected']), NOW + 1230)
        self.assertEqual(stamp(second['finish']['expected']), NOW + 2430)
        self.assertEqual(stamp(second['shard_start']['expected']), NOW + 1200)
        self.assertEqual(second['run_number'], 5002)
        self.assertEqual(second['shard_start']['kind'], 'window')
        self.assertEqual(second['cbrd'], 'CBRD-2')

    def test_running_job_uses_conditional_remaining_time(self):
        run = queued(1, -900, shards=1)
        run['status'] = 'in_progress'
        run['jobs'][2].update(status='in_progress', started_at=iso(NOW - 600))
        result = forecast(history() + [run])
        self.assertEqual(stamp(result['runs'][0]['finish']['expected']), NOW + 630)
        self.assertEqual(result['runs'][0]['shard_start'], {'kind': 'observed', 'at': iso(NOW - 600)})

    def test_unplanned_run_assumes_most_common_completed_shape(self):
        run = {'id': 3, 'run_attempt': 1, 'status': 'queued', 'display_title': 'PR #3 · x', 'pr': 3, 'author': 'me',
               'created_at': iso(NOW - 10), 'jobs': [job(31, 'build (release)', 'build', 'queued', -10)]}
        item = forecast(history() + [run])['runs'][0]
        self.assertTrue(item['assumed_shape'])
        self.assertEqual(item['jobs_total'], 4)
        self.assertEqual(stamp(item['finish']['expected']), NOW + 120 + 30 + 1200 + 30)

    def test_free_slots_backfill_later_runs_without_delaying_earlier_ones(self):
        early = queued(1, -600, shards=4)
        late = queued(2, -300, shards=1)
        late['jobs'][2]['labels'] = [LABELS['light']]
        late['jobs'][2]['name'] = 'shard medium 00'
        runs = history() + [early, late]
        for n in range(3):
            runs[n]['jobs'].append(job(n * 100 + 50, 'shard medium 00', 'light', 'completed', -86400, -86400, -86400 + 300, 'success'))
        result = {r['id']: r for r in forecast(runs)['runs']}
        self.assertEqual(stamp(result[1]['finish']['expected']), NOW + 2430)
        self.assertEqual(stamp(result[2]['finish']['expected']), NOW + 330)

    def test_mine_flag_and_stuck_empty_runs(self):
        stuck = {'id': 4, 'run_attempt': 1, 'status': 'queued', 'display_title': '[CBRD-1] stuck', 'pr': None,
                 'author': None, 'created_at': iso(NOW - 86400), 'jobs': [], 'jobs_complete': False}
        result = forecast(history() + [queued(1, -600, author='Me'), queued(2, -300, author='other'), stuck])
        self.assertEqual([r['mine'] for r in result['runs']], [True, False])
        self.assertEqual([e['id'] for e in result['excluded']], [4])

    def test_unknown_capacity_and_stale_snapshot_suppress_windows(self):
        result = forecast(history() + [queued(1, -600)], caps={'build': 1, 'general': 0, 'light': 1})
        self.assertEqual(result['runs'][0]['finish']['reason'], 'capacity')
        value = snapshot({'runs': history() + [queued(1, -600)], 'viewer': 'me', 'coverage': True}, NOW,
                         {'build': 1, 'general': 2, 'light': 1})
        stale = safe_snapshot(value, None, NOW + 3600)
        self.assertEqual(stale['fifo']['runs'][0]['finish']['kind'], 'unknown')

    def test_helpers(self):
        self.assertEqual(cbrd('PR #1 · [cbrd-28040] x'), 'CBRD-28040')
        self.assertIsNone(cbrd('no issue'))
        self.assertEqual(quantile([1, 2, 3, 4, 5], 0.5), 3)
        self.assertEqual(quantile([10, 20], 0.1), 11)

    def test_demo_fixture_has_viewer_forecasts(self):
        result = snapshot(fixture(NOW), NOW, {'build': 8, 'general': 174, 'light': 20})['fifo']
        self.assertTrue(any(r['mine'] for r in result['runs']))
        ranks = [r['rank'] for r in result['runs']]
        self.assertEqual(ranks, list(range(1, len(ranks) + 1)))


if __name__ == '__main__':
    unittest.main()
