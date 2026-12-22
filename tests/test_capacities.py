import base64
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from monitor.capacities import (
    CAPACITY_API_PATH,
    CAPACITY_DRIFT_COOLDOWN,
    CAPACITY_ERROR_COOLDOWN,
    CAPACITY_TTL,
    PRE_BASELINE_SHA,
    CapacitySync,
    observed_pool_running,
    parse_runner_yml,
)
from monitor.model import DEFAULT_CAPACITIES
from monitor.observations import ObservationStore

NOW = 1800000000


def _contents_payload(text, sha='abcdef1234567890'):
    return {
        'sha': sha,
        'encoding': 'base64',
        'content': base64.b64encode(text.encode('utf-8')).decode('ascii'),
    }


SAMPLE_YAML = """
# comment
arc_max_runners: 480 # inline comment
arc_light_max_runners: 18
arc_build_max_runners: 12
arc_fork_max_runners: 2
"""


class FakeGitHub:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def api(self, path):
        self.calls.append(path)
        item = self.responses.pop(0) if len(self.responses) > 1 else self.responses[0]
        if isinstance(item, Exception):
            raise item
        return item


class ParseRunnerYmlTests(unittest.TestCase):
    def test_parses_valid_yaml_with_comments_and_ignores_fork_keys(self):
        self.assertEqual(
            parse_runner_yml(SAMPLE_YAML),
            {'build': 12, 'general': 480, 'light': 18},
        )

    def test_rejects_missing_or_out_of_range_keys(self):
        with self.assertRaises(ValueError):
            parse_runner_yml('arc_max_runners: 450\narc_build_max_runners: 10\n')
        with self.assertRaises(ValueError):
            parse_runner_yml('arc_max_runners: 0\narc_build_max_runners: 10\narc_light_max_runners: 16\n')
        with self.assertRaises(ValueError):
            parse_runner_yml('arc_max_runners: 10001\narc_build_max_runners: 10\narc_light_max_runners: 16\n')


class CapacitySyncTests(unittest.TestCase):
    def test_24h_ttl_fetches_once_and_refreshes_after_ttl(self):
        gh = FakeGitHub([
            _contents_payload(SAMPLE_YAML, sha='sha111111111111'),
            _contents_payload('arc_build_max_runners: 14\narc_max_runners: 500\narc_light_max_runners: 20\n', sha='sha222222222222'),
        ])
        sync = CapacitySync(gh)
        caps1, info1 = sync.resolve(NOW)
        self.assertEqual(caps1, {'build': 12, 'general': 480, 'light': 18})
        self.assertEqual(info1['source'], 'auto')
        self.assertEqual(info1['sha'], 'sha111111111')
        self.assertEqual(gh.calls, [CAPACITY_API_PATH])

        caps2, _ = sync.resolve(NOW + CAPACITY_TTL - 1)
        self.assertEqual(caps2, {'build': 12, 'general': 480, 'light': 18})
        self.assertEqual(len(gh.calls), 1)

        caps3, info3 = sync.resolve(NOW + CAPACITY_TTL)
        self.assertEqual(caps3, {'build': 14, 'general': 500, 'light': 20})
        self.assertEqual(info3['sha'], 'sha222222222')
        self.assertEqual(len(gh.calls), 2)

    def test_drift_triggers_early_recheck_with_cooldown(self):
        gh = FakeGitHub([
            _contents_payload(SAMPLE_YAML, sha='sha111111111111'),
            _contents_payload('arc_build_max_runners: 12\narc_max_runners: 520\narc_light_max_runners: 18\n', sha='sha333333333333'),
        ])
        sync = CapacitySync(gh)
        sync.resolve(NOW)
        self.assertEqual(len(gh.calls), 1)

        # Within 1h drift cooldown -> no early fetch
        caps, _ = sync.resolve(NOW + CAPACITY_DRIFT_COOLDOWN - 10, observed_running={'general': 490})
        self.assertEqual(caps['general'], 480)
        self.assertEqual(len(gh.calls), 1)

        # After 1h drift cooldown -> fetches immediately
        caps, _ = sync.resolve(NOW + CAPACITY_DRIFT_COOLDOWN, observed_running={'general': 490})
        self.assertEqual(caps['general'], 520)
        self.assertEqual(len(gh.calls), 2)

    def test_pre_baseline_sha_guard_and_upgrade(self):
        old_yaml = 'arc_build_max_runners: 8\narc_max_runners: 350\narc_light_max_runners: 20\n'
        new_yaml = 'arc_build_max_runners: 10\narc_max_runners: 450\narc_light_max_runners: 16\n'
        gh = FakeGitHub([
            _contents_payload(old_yaml, sha=PRE_BASELINE_SHA),
            _contents_payload(new_yaml, sha='newsha9999999999'),
        ])
        sync = CapacitySync(gh)
        caps, info = sync.resolve(NOW)
        self.assertEqual(caps, DEFAULT_CAPACITIES)
        self.assertEqual(info['source'], 'default')
        self.assertIsNotNone(info['checked_at'])

        caps2, info2 = sync.resolve(NOW + CAPACITY_TTL)
        self.assertEqual(caps2, {'build': 10, 'general': 450, 'light': 16})
        self.assertEqual(info2['source'], 'auto')

    def test_runtime_guard_refuses_downgrade_below_observed_running(self):
        stale_yaml = 'arc_build_max_runners: 8\narc_max_runners: 350\narc_light_max_runners: 20\n'
        gh = FakeGitHub([_contents_payload(stale_yaml, sha='differentsha1234')])
        sync = CapacitySync(gh)
        caps, info = sync.resolve(NOW, observed_running={'build': 4, 'general': 420, 'light': 2})
        self.assertEqual(caps['general'], DEFAULT_CAPACITIES['general'])
        self.assertEqual(info['pools']['general'], 'default')
        self.assertEqual(info['pools']['build'], 'auto')
        self.assertEqual(info['source'], 'mixed')

    def test_manual_override_precedence_and_full_skip(self):
        gh_partial = FakeGitHub([_contents_payload(SAMPLE_YAML, sha='sha111111111111')])
        partial = CapacitySync(gh_partial, overrides={'general': 300})
        caps, info = partial.resolve(NOW)
        self.assertEqual(caps, {'build': 12, 'general': 300, 'light': 18})
        self.assertEqual(info['source'], 'mixed')
        self.assertEqual(info['pools'], {'build': 'auto', 'general': 'manual', 'light': 'auto'})

        gh_full = FakeGitHub([_contents_payload(SAMPLE_YAML, sha='sha111111111111')])
        full = CapacitySync(gh_full, overrides={'build': 5, 'general': 300, 'light': 10})
        caps_full, info_full = full.resolve(NOW)
        self.assertEqual(caps_full, {'build': 5, 'general': 300, 'light': 10})
        self.assertEqual(info_full['source'], 'manual')
        self.assertEqual(gh_full.calls, [])

    def test_error_cooldown_preserves_capacities_and_retries_after_1h(self):
        gh = FakeGitHub([
            RuntimeError('network down'),
            _contents_payload(SAMPLE_YAML, sha='sha111111111111'),
        ])
        sync = CapacitySync(gh)
        caps1, info1 = sync.resolve(NOW)
        self.assertEqual(caps1, DEFAULT_CAPACITIES)
        self.assertEqual(info1['source'], 'default')
        self.assertIn('network down', info1['error'])
        self.assertEqual(len(gh.calls), 1)

        # Within 1h error cooldown -> no retry
        sync.resolve(NOW + CAPACITY_ERROR_COOLDOWN - 10)
        self.assertEqual(len(gh.calls), 1)

        # After 1h error cooldown -> retries and clears error
        caps2, info2 = sync.resolve(NOW + CAPACITY_ERROR_COOLDOWN)
        self.assertEqual(caps2, {'build': 12, 'general': 480, 'light': 18})
        self.assertIsNone(info2['error'])
        self.assertEqual(len(gh.calls), 2)

    def test_error_cooldown_respected_even_when_previous_check_exceeds_ttl(self):
        gh = FakeGitHub([
            _contents_payload(SAMPLE_YAML, sha='sha111111111111'),
            RuntimeError('timeout'),
            _contents_payload('arc_build_max_runners: 12\narc_max_runners: 490\narc_light_max_runners: 18\n', sha='sha222222222222'),
        ])
        sync = CapacitySync(gh)
        sync.resolve(NOW)
        # 24h later -> fetch fails
        caps_err, info_err = sync.resolve(NOW + CAPACITY_TTL)
        self.assertEqual(caps_err['general'], 480)
        self.assertIn('timeout', info_err['error'])
        self.assertEqual(len(gh.calls), 2)

        # 5 minutes later -> still gated by error_cooldown even though checked_at is >24h old
        sync.resolve(NOW + CAPACITY_TTL + 300)
        self.assertEqual(len(gh.calls), 2)

        # After 1h error_cooldown -> retries and succeeds
        caps_ok, info_ok = sync.resolve(NOW + CAPACITY_TTL + CAPACITY_ERROR_COOLDOWN)
        self.assertEqual(caps_ok['general'], 490)
        self.assertIsNone(info_ok['error'])
        self.assertEqual(len(gh.calls), 3)

    def test_sqlite_persistence_survives_restart_without_network(self):
        with TemporaryDirectory() as tmp:
            db_path = Path(tmp) / 'observations.sqlite3'
            store1 = ObservationStore(db_path)
            gh1 = FakeGitHub([_contents_payload(SAMPLE_YAML, sha='sha111111111111')])
            sync1 = CapacitySync(gh1, store=store1)
            sync1.resolve(NOW)
            self.assertEqual(len(gh1.calls), 1)

            store2 = ObservationStore(db_path)
            gh2 = FakeGitHub([RuntimeError('should not be called')])
            sync2 = CapacitySync(gh2, store=store2)
            caps, info = sync2.resolve(NOW + 100)
            self.assertEqual(caps, {'build': 12, 'general': 480, 'light': 18})
            self.assertEqual(info['source'], 'auto')
            self.assertEqual(gh2.calls, [])

    def test_observed_pool_running_counts_only_active_in_progress_jobs(self):
        raw = {
            'runs': [
                {
                    'status': 'completed',
                    'jobs': [{'status': 'in_progress', 'labels': ['cubrid-arc']}],
                },
                {
                    'status': 'in_progress',
                    'jobs': [
                        {'status': 'in_progress', 'labels': ['cubrid-arc-build']},
                        {'status': 'in_progress', 'labels': ['cubrid-arc']},
                        {'status': 'in_progress', 'labels': ['cubrid-arc']},
                        {'status': 'queued', 'labels': ['cubrid-arc']},
                        {'status': 'in_progress', 'labels': ['cubrid-arc-light']},
                        {'status': 'in_progress', 'labels': ['ubuntu-24.04']},
                    ],
                },
            ]
        }
        self.assertEqual(observed_pool_running(raw), {'build': 1, 'general': 2, 'light': 1})


if __name__ == '__main__':
    unittest.main()
