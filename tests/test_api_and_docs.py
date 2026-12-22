import base64
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import time
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from monitor.api import (
    PUBLIC_API_ROUTES,
    build_healthz_response,
    build_pools_response,
    build_pr_response,
    build_queue_response,
    build_run_response,
)
from monitor.demo import fixture, history_fixture
from monitor.github import SnapshotCache
from monitor.model import DEFAULT_CAPACITIES, iso, snapshot
from monitor.server import (
    ARCHIFY_THEME_DEFAULT,
    ARCHIFY_THEME_LIGHT,
    DEFAULT_SKILL_BASE_URL,
    DOCS,
    ROOT,
    SKILL_FILE,
    create_server,
)

NOW = 1800000000
CAPS = DEFAULT_CAPACITIES


def load_spec():
    return json.loads((DOCS / 'openapi.json').read_text(encoding='utf-8'))


def http_fetch(url, method='GET', headers=None):
    req = Request(url, data=b'' if method == 'POST' else None, headers=headers or {}, method=method)
    try:
        with urlopen(req) as resp:
            return resp.status, resp.headers, resp.read().decode('utf-8')
    except HTTPError as err:
        return err.code, err.headers, err.read().decode('utf-8')


@contextmanager
def running_demo_server(snap=None, error=None, loading=False, allow_host=(), public_url=None):
    if snap is None:
        snap = snapshot(fixture(NOW), NOW, CAPS)
    cache = SnapshotCache(lambda: snap, interval=300, initial=snap)
    if error is not None:
        cache.error = error
    cache.loading = loading
    hist = history_fixture(NOW)
    history_cache = SnapshotCache(lambda: hist, interval=600, initial=hist)
    server = create_server(
        '127.0.0.1',
        0,
        cache,
        history_cache,
        stale_after=600,
        allow_host=allow_host,
        public_url=public_url,
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        host, port = server.server_address
        yield f'http://{host}:{port}', cache
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


class ApiBuilderTests(unittest.TestCase):
    def setUp(self):
        self.snap = snapshot(fixture(NOW), NOW, CAPS)
        self.meta = {'duration_ms': 42, 'interval_seconds': 300, 'stale_after_seconds': 600}

    def test_healthz_ready_and_stale(self):
        status, body = build_healthz_response(self.snap, None, False, NOW, stale_after=180)
        self.assertEqual(status, 200)
        self.assertTrue(body['ok'])
        self.assertTrue(body['has_snapshot'])
        self.assertFalse(body['stale'])

        status, stale_body = build_healthz_response(self.snap, None, False, NOW + 300, stale_after=180)
        self.assertEqual(status, 200)
        self.assertTrue(stale_body['stale'])

        status, empty_body = build_healthz_response(None, None, True, NOW, stale_after=180)
        self.assertEqual(status, 200)
        self.assertFalse(empty_body['has_snapshot'])
        self.assertTrue(empty_body['loading'])

    def test_queue_filters_and_validation(self):
        status, all_q = build_queue_response(self.snap, None, False, self.meta, {}, NOW, stale_after=600)
        self.assertEqual(status, 200)
        self.assertEqual(all_q['total_active'], 5)
        self.assertEqual(all_q['matched'], 5)
        self.assertEqual(all_q['runs'][0]['ahead_runs'], all_q['runs'][0]['rank'] - 1)
        self.assertIn('remaining_seconds', all_q['runs'][0])
        self.assertEqual(all_q['runs'][0]['url'], f"https://github.com/CUBRID/cubrid/actions/runs/{all_q['runs'][0]['id']}/attempts/{all_q['runs'][0]['attempt']}")

        status, by_author = build_queue_response(self.snap, None, False, self.meta, {'author': ['VIMKIM']}, NOW, stale_after=600)
        self.assertEqual(status, 200)
        self.assertEqual(by_author['matched'], 4)

        status, by_pr = build_queue_response(self.snap, None, False, self.meta, {'pr': ['8601']}, NOW, stale_after=600)
        self.assertEqual(status, 200)
        self.assertEqual([r['pr'] for r in by_pr['runs']], [8601])

        status, running_only = build_queue_response(self.snap, None, False, self.meta, {'status': ['running']}, NOW, stale_after=600)
        self.assertEqual(status, 200)
        self.assertTrue(all(r['jobs_running'] > 0 for r in running_only['runs']))

        status, waiting_only = build_queue_response(self.snap, None, False, self.meta, {'status': ['waiting']}, NOW, stale_after=600)
        self.assertEqual(status, 200)
        self.assertTrue(all(r['jobs_running'] == 0 for r in waiting_only['runs']))

        for bad_query in ({'pr': ['abc']}, {'pr': ['1', '2']}, {'cbrd': ['bad']}, {'run_id': ['0']}, {'status': ['unknown']}):
            status, err_body = build_queue_response(self.snap, None, False, self.meta, bad_query, NOW, stale_after=600)
            self.assertEqual(status, 400)
            self.assertIn('error', err_body)

        status, unavail = build_queue_response(None, None, True, self.meta, {}, NOW, stale_after=600)
        self.assertEqual(status, 503)
        self.assertTrue(unavail['loading'])

    def test_queue_cbrd_normalization_and_stale_hides_windows(self):
        snap_with_cbrd = snapshot(fixture(NOW), NOW, CAPS)
        snap_with_cbrd['fifo']['runs'][0]['cbrd'] = 'CBRD-28360'
        status, matched = build_queue_response(snap_with_cbrd, None, False, self.meta, {'cbrd': ['28360']}, NOW, stale_after=600)
        self.assertEqual(status, 200)
        self.assertEqual(matched['matched'], 1)

        status, stale_q = build_queue_response(self.snap, None, False, self.meta, {}, NOW + 700, stale_after=600)
        self.assertEqual(status, 200)
        self.assertTrue(stale_q['stale'])
        self.assertEqual(stale_q['runs'][0]['finish']['kind'], 'unknown')
        self.assertIsNone(stale_q['runs'][0]['remaining_seconds'])

    def test_pools_pr_and_run_builders(self):
        status, pools = build_pools_response(self.snap, None, False, self.meta, NOW, stale_after=600)
        self.assertEqual(status, 200)
        self.assertEqual(pools['summary']['active_runs'], 5)
        self.assertEqual(len(pools['pools']), 3)
        self.assertIsNone(pools['capacity_info'])

        cap_info = {
            'source': 'auto',
            'pools': {'build': 'auto', 'general': 'auto', 'light': 'auto'},
            'auto_enabled': True,
            'repo': 'CUBRID/qatools-internal',
            'path': 'test-infra/inventory/production/group_vars/arc/runner.yml',
            'sha': 'abcdef123456',
            'checked_at': iso(NOW),
            'updated_at': iso(NOW),
            'error': None,
        }
        snap_with_cap = snapshot(fixture(NOW), NOW, CAPS, capacity_info=cap_info)
        status, pools_with_cap = build_pools_response(snap_with_cap, None, False, self.meta, NOW, stale_after=600)
        self.assertEqual(status, 200)
        self.assertEqual(pools_with_cap['capacity_info'], cap_info)

        status, queue_with_cap = build_queue_response(snap_with_cap, None, False, self.meta, {}, NOW, stale_after=600)
        self.assertEqual(status, 200)
        self.assertEqual(queue_with_cap['capacity_info'], cap_info)

        status, pr_body = build_pr_response(self.snap, None, False, self.meta, 8601, False, NOW, stale_after=600)
        self.assertEqual(status, 200)
        self.assertEqual(len(pr_body['active_runs']), 1)
        self.assertNotIn('jobs', pr_body['active_runs'][0])
        self.assertEqual(pr_body['active_runs'][0]['completion']['kind'], 'window')

        status, pr_jobs = build_pr_response(self.snap, None, False, self.meta, 8601, True, NOW, stale_after=600)
        self.assertEqual(status, 200)
        self.assertIn('jobs', pr_jobs['active_runs'][0])

        status, pr_done = build_pr_response(self.snap, None, False, self.meta, 8001, False, NOW, stale_after=600)
        self.assertEqual(status, 200)
        self.assertEqual(pr_done['active_runs'], [])
        self.assertEqual(len(pr_done['recent_completed']), 1)

        status, run_body = build_run_response(self.snap, None, False, self.meta, 103, True, NOW, stale_after=600)
        self.assertEqual(status, 200)
        self.assertEqual(run_body['run']['id'], 103)
        self.assertIn('jobs', run_body['run'])

        status, missing_run = build_run_response(self.snap, None, False, self.meta, 999999, True, NOW, stale_after=600)
        self.assertEqual(status, 404)
        self.assertIn('error', missing_run)


class ServerApiAndDocsTests(unittest.TestCase):
    def test_openapi_lists_every_public_api_route_and_nothing_else(self):
        spec = load_spec()
        self.assertTrue(spec['openapi'].startswith('3.'))
        documented = {
            path: {method for method in item if method in ('get', 'post')}
            for path, item in spec['paths'].items()
        }
        self.assertEqual(documented, PUBLIC_API_ROUTES)

    def test_every_documented_operation_is_routed_and_cors_is_readonly(self):
        spec = load_spec()
        now_snap = snapshot(fixture(time.time()), time.time(), CAPS)
        with running_demo_server(snap=now_snap) as (base, _):
            for path, item in spec['paths'].items():
                resolved = path.replace('{pr}', '8601').replace('{run_id}', '103')
                if 'get' in item:
                    status, headers, raw = http_fetch(base + resolved, 'GET')
                    self.assertEqual(status, 200, f'GET {resolved} returned {status}: {raw}')
                    self.assertEqual(headers.get('Access-Control-Allow-Origin'), '*', f'missing CORS on GET {resolved}')
                    json.loads(raw)
                if 'post' in item:
                    status, headers, raw = http_fetch(base + resolved, 'POST')
                    self.assertEqual(status, 200, f'POST {resolved} returned {status}: {raw}')
                    self.assertIsNone(headers.get('Access-Control-Allow-Origin'), f'POST {resolved} should not emit CORS *')
                    json.loads(raw)

            for bad_url in ('/api/prs/abc', '/api/prs/0', '/api/prs/8601?include_jobs=maybe', '/api/runs/abc', '/api/queue?status=bad'):
                status, headers, raw = http_fetch(base + bad_url, 'GET')
                self.assertEqual(status, 400, bad_url)
                self.assertEqual(headers.get('Access-Control-Allow-Origin'), '*')
                self.assertIn('error', json.loads(raw))

            status, headers, _ = http_fetch(base + '/api/runs/999999', 'GET')
            self.assertEqual(status, 404)
            self.assertEqual(headers.get('Access-Control-Allow-Origin'), '*')

    def test_openapi_json_matches_docs_file(self):
        with running_demo_server() as (base, _):
            status, headers, raw = http_fetch(base + '/openapi.json')
            self.assertEqual(status, 200)
            self.assertTrue(headers['Content-Type'].startswith('application/json'))
            self.assertEqual(headers.get('Access-Control-Allow-Origin'), '*')
            self.assertEqual(json.loads(raw), load_spec())

    def test_architecture_is_served_in_light_theme(self):
        built = (DOCS / 'architecture.html').read_text(encoding='utf-8')
        self.assertIn(ARCHIFY_THEME_DEFAULT, built, 'rebuilt archify page lost the theme line')
        with running_demo_server() as (base, _):
            status, headers, page = http_fetch(base + '/architecture')
            self.assertEqual(status, 200)
            self.assertTrue(headers['Content-Type'].startswith('text/html'))
            self.assertIn(ARCHIFY_THEME_LIGHT, page)
            self.assertNotIn(ARCHIFY_THEME_DEFAULT, page)

    def test_api_docs_pins_scalar_in_light_theme_under_csp(self):
        with running_demo_server() as (base, _):
            status, headers, page = http_fetch(base + '/api-docs')
            self.assertEqual(status, 200)
            policy = headers['Content-Security-Policy']
            self.assertIn('@scalar/api-reference@1.87.0/', page)
            self.assertIn('integrity="sha384-', page)
            inline = re.search(r'<script>(.*?)</script>', page, re.DOTALL).group(1)
            self.assertIn('darkMode: false', inline)
            self.assertIn("'/openapi.json'", inline)
            digest = base64.b64encode(hashlib.sha256(inline.encode()).digest()).decode()
            self.assertIn(f"'sha256-{digest}'", policy)

    def test_skill_routes_and_header_footer_links(self):
        self.assertTrue(SKILL_FILE.is_file())
        template_text = SKILL_FILE.read_text(encoding='utf-8')
        self.assertIn(DEFAULT_SKILL_BASE_URL, template_text)
        self.assertNotIn('192.168.4.2', template_text)
        with running_demo_server() as (base, _):
            status, headers, md = http_fetch(base + '/skill/SKILL.md')
            self.assertEqual(status, 200)
            self.assertTrue(headers['Content-Type'].startswith('text/markdown'))
            self.assertEqual(headers.get('Access-Control-Allow-Origin'), '*')
            self.assertIsNone(headers.get('Content-Disposition'))
            self.assertIn('name: cubrid-gha-monitor', md)
            self.assertIn(base, md)
            self.assertNotIn('192.168.4.2', md)

            status, headers, dl = http_fetch(base + '/skill/SKILL.md?download=1')
            self.assertEqual(status, 200)
            self.assertEqual(headers.get('Content-Disposition'), 'attachment; filename="SKILL.md"')
            self.assertEqual(dl, md)

            status, _, skill_page = http_fetch(base + '/skill')
            self.assertEqual(status, 200)
            self.assertIn('/skill/SKILL.md?download=1', skill_page)
            self.assertNotIn('192.168.4.2', skill_page)

            for page_path in ('/', '/queue', '/history', '/skill'):
                status, _, html_doc = http_fetch(base + page_path)
                self.assertEqual(status, 200)
                self.assertIn('href="/skill"', html_doc)
                footer = re.search(r'<footer[^>]*>(.*?)</footer>\s*</main>', html_doc, re.DOTALL)
                self.assertIsNotNone(footer, f'footer missing on {page_path}')
                links = re.findall(r'<a href="([^"]+)">([^<]+)</a>', footer.group(1))
                self.assertEqual(links, [('/architecture', 'Architecture'), ('/api-docs', 'API Docs')])

    def test_skill_renders_forwarded_host_and_public_url(self):
        with running_demo_server(allow_host=('dev2.baboon-rudd.ts.net',)) as (base, _):
            status, _, md = http_fetch(
                base + '/skill/SKILL.md',
                headers={'Host': 'dev2.baboon-rudd.ts.net:8765', 'X-Forwarded-Proto': 'https'},
            )
            self.assertEqual(status, 200)
            self.assertIn('https://dev2.baboon-rudd.ts.net:8765', md)
            self.assertNotIn('127.0.0.1:8765', md)

        with running_demo_server(public_url='https://ci.example.internal/') as (base, _):
            status, _, md = http_fetch(base + '/skill/SKILL.md')
            self.assertEqual(status, 200)
            self.assertIn('https://ci.example.internal', md)
            self.assertIn('https://ci.example.internal/api-docs', md)
            self.assertNotIn('https://ci.example.internal//', md)
            self.assertNotIn('127.0.0.1:8765', md)

    def test_install_skills_script_resolves_base_url_and_links_agents(self):
        script = ROOT / 'utils' / 'install-skills.sh'
        self.assertTrue(script.is_file())
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / 'home'
            xdg_config = home / '.config'
            env_base = {
                'PATH': os.environ['PATH'],
                'HOME': str(home),
                'XDG_CONFIG_HOME': str(xdg_config),
            }

            subprocess.run(['bash', str(script)], check=True, env=env_base)
            installed = home / '.agents' / 'skills' / 'cubrid-gha-monitor' / 'SKILL.md'
            self.assertTrue(installed.is_file())
            self.assertIn('http://127.0.0.1:8765', installed.read_text(encoding='utf-8'))
            self.assertEqual(
                (home / '.claude' / 'skills' / 'cubrid-gha-monitor').resolve(),
                installed.parent.resolve(),
            )
            self.assertEqual(
                (home / '.codex' / 'skills' / 'cubrid-gha-monitor').resolve(),
                installed.parent.resolve(),
            )
            self.assertEqual(
                (home / '.gemini' / 'config' / 'skills' / 'cubrid-gha-monitor').resolve(),
                installed.parent.resolve(),
            )

            service_env = xdg_config / 'cubrid-gha-monitor' / 'service.env'
            service_env.parent.mkdir(parents=True, exist_ok=True)
            service_env.write_text('MONITOR_HOST=192.168.4.2\nMONITOR_PORT=9001\n', encoding='utf-8')
            subprocess.run(['bash', str(script)], check=True, env=env_base)
            self.assertIn('http://192.168.4.2:9001', installed.read_text(encoding='utf-8'))

            env_override = dict(env_base, CUBRID_GHA_MONITOR_URL='https://custom.example:8765/')
            subprocess.run(['bash', str(script)], check=True, env=env_override)
            text_override = installed.read_text(encoding='utf-8')
            self.assertIn('https://custom.example:8765}/api/prs', text_override)
            self.assertIn('https://custom.example:8765/api-docs', text_override)
            self.assertNotIn('https://custom.example:8765//', text_override)


if __name__ == '__main__':
    unittest.main()
