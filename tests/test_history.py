import unittest
from urllib.parse import unquote

from monitor.demo import history_fixture
from monitor.github import GitHub
from monitor.history import History, cbrd, pr_number, scan_days
from monitor.model import iso

NOW = 1800000000  # 2027-01-15T08:00:00Z


def run(id, pr, conclusion, hours_ago, attempt=1, title=None):
    end = NOW - hours_ago * 3600
    return {'id': id, 'run_attempt': attempt, 'run_number': 9000 + id, 'status': 'completed', 'conclusion': conclusion,
            'event': 'issue_comment', 'display_title': title or f'PR #{pr} · [CBRD-{pr}] run title', 'pull_requests': [],
            'created_at': iso(end - 3600), 'run_started_at': iso(end - 3000), 'updated_at': iso(end)}


class HelperTests(unittest.TestCase):
    def test_pr_number_prefers_pull_requests_then_title(self):
        self.assertEqual(pr_number({'pull_requests': [{'number': 5}], 'display_title': 'PR #9'}), 5)
        self.assertEqual(pr_number({'pull_requests': [], 'display_title': 'PR #8834 · dispatch all abc'}), 8834)
        self.assertIsNone(pr_number({'display_title': '[CBRD-1] develop push (#8737)'}))

    def test_cbrd_takes_first_title_with_an_issue(self):
        self.assertEqual(cbrd(None, 'no issue', 'PR #1 · [cbrd-28379] x'), 'CBRD-28379')
        self.assertIsNone(cbrd('none'))

    def test_scan_days_cover_window_and_slack(self):
        days = scan_days(NOW, 5)
        self.assertEqual(days[0], '2027-01-15')
        self.assertEqual(days[-1], '2027-01-09')  # 5 days + 1 day of slack, inclusive
        self.assertEqual(len(days), 7)


class CollectTests(unittest.TestCase):
    def make(self, runs, my_prs=(100, 200), failed_jobs=None):
        calls = []

        def api(path):
            calls.append(unquote(path))
            if path == 'user':
                return {'login': 'me'}
            if path.startswith('search/issues'):
                return {'items': [{'number': n, 'title': f'[CBRD-{n}] PR {n}', 'state': 'open', 'draft': n == 200}
                                  for n in my_prs]}
            if '/jobs?' in path:
                return {'jobs': failed_jobs or []}
            if 'created=2027-01-15..2027-01-15' in path:
                return {'workflow_runs': runs}
            return {'workflow_runs': []}
        return History(GitHub(api), days=5, clock=lambda: NOW), calls

    def test_keeps_only_my_completed_runs_inside_window(self):
        runs = [run(1, 100, 'success', 2), run(2, 100, 'failure', 30), run(3, 300, 'success', 1),
                run(4, 200, 'skipped', 1), run(5, 200, 'cancelled', 3), run(6, 100, 'success', 121)]
        history, calls = self.make(runs, failed_jobs=[
            {'name': 'shell / shard shell 03', 'conclusion': 'failure'},
            {'name': 'build (release)', 'conclusion': 'success'}])
        value = history.collect()
        self.assertTrue(value['complete'])
        self.assertEqual([p['pr'] for p in value['prs']], [100, 200])
        pr100 = value['prs'][0]
        self.assertEqual([r['id'] for r in pr100['runs']], [2, 1])  # oldest completion first
        self.assertEqual(pr100['runs'][0]['failed_jobs'], ['shell / shard shell 03'])
        self.assertIsNone(pr100['runs'][1]['failed_jobs'])
        self.assertEqual(pr100['cbrd'], 'CBRD-100')
        self.assertEqual(value['prs'][1]['state'], 'draft')
        self.assertEqual([r['conclusion'] for r in value['prs'][1]['runs']], ['cancelled'])
        self.assertTrue(any('author:me' in c and 'updated:>=2027-01-09' in c for c in calls))
        self.assertEqual(sum('/jobs?' in c for c in calls), 1)
        history.collect()
        self.assertEqual(sum('/jobs?' in c for c in calls), 1, 'failed jobs of an unchanged attempt are cached')

    def test_full_day_reports_truncation(self):
        runs = [run(i, 999, 'success', 1) for i in range(100)]
        history, _ = self.make(runs)
        value = history.collect()
        self.assertFalse(value['complete'])
        self.assertIn('1,000', value['warnings'][0])


class DemoTests(unittest.TestCase):
    def test_demo_history_shape(self):
        value = history_fixture(NOW)
        self.assertEqual(value['source'], 'demo')
        self.assertEqual(value['prs'][0]['pr'], 8632)  # most recent completion first
        states = {p['pr']: p['state'] for p in value['prs']}
        self.assertEqual(states[8757], 'merged')
        self.assertEqual(states[8632], 'draft')


if __name__ == '__main__':
    unittest.main()
