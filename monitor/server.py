import argparse
import base64
import hashlib
import json
import logging
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import re
import socket
import sqlite3
import time
from urllib.parse import parse_qs, urlsplit

from .api import (
    build_healthz_response,
    build_pools_response,
    build_pr_response,
    build_queue_response,
    build_run_response,
    parse_bool_param,
    safe_snapshot,
)
from .capacities import CapacitySync, observed_pool_running
from .demo import fixture, history_fixture
from .github import GitHub, SnapshotCache
from .history import History
from .model import DEFAULT_CAPACITIES, snapshot
from .observations import ObservationStore, cache_path

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / 'static'
DOCS = ROOT / 'docs'
SKILL_FILE = ROOT / 'skills' / 'cubrid-gha-monitor' / 'SKILL.md'
DEFAULT_SKILL_BASE_URL = 'http://127.0.0.1:8765'
_VALID_HOST_RE = re.compile(r'^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::[0-9]{1,5})?$')

PAGES = {
    '/': 'index.html',
    '/queue': 'queue.html',
    '/history': 'history.html',
    '/skill': 'skill.html',
    '/common.js': 'common.js',
    '/app.js': 'app.js',
    '/queue.js': 'queue.js',
    '/history.js': 'history.js',
    '/skill.js': 'skill.js',
    '/theme.js': 'theme.js',
    '/style.css': 'style.css',
    '/favicon.svg': 'favicon.svg',
}
HISTORY_INTERVAL = 600
MIME = {'html': 'text/html', 'js': 'text/javascript', 'css': 'text/css', 'svg': 'image/svg+xml'}

DEFAULT_POLICY = (
    "default-src 'self'; connect-src 'self'; style-src 'self'; "
    "script-src 'self'; base-uri 'none'; frame-ancestors 'none'"
)
ARCHIFY_THEME_DEFAULT = "let theme = 'auto';"
ARCHIFY_THEME_LIGHT = "let theme = 'light';"
ARCHITECTURE_POLICY = (
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
    "img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; "
    "frame-ancestors 'none'"
)
SCALAR_SCRIPT = 'https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.87.0/dist/browser/standalone.js'
SCALAR_INTEGRITY = 'sha384-+sgZYb2eSTs2GLw3iFI0qYbCoogQntMNTpDj7r+JdL53zyrzVGjlh2zhF9SPmc7M'
SCALAR_INIT = (
    "Scalar.createApiReference('#app', {url: '/openapi.json', darkMode: false, "
    "withDefaultFonts: false, hideClientButton: true, showDeveloperTools: 'never', "
    "agent: {disabled: true}, telemetry: false});"
)
API_DOCS_PAGE = f"""<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CUBRID GHA Monitor API</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"></head><body><div id="app"></div>
<script src="{SCALAR_SCRIPT}" integrity="{SCALAR_INTEGRITY}" crossorigin="anonymous"></script>
<script>{SCALAR_INIT}</script></body></html>""".encode()
_SCALAR_INIT_HASH = base64.b64encode(hashlib.sha256(SCALAR_INIT.encode()).digest()).decode()
API_DOCS_POLICY = (
    f"default-src 'none'; script-src https://cdn.jsdelivr.net 'sha256-{_SCALAR_INIT_HASH}'; "
    "style-src 'unsafe-inline'; img-src 'self' data: blob:; font-src data:; "
    "connect-src 'self'; worker-src blob:; base-uri 'none'; "
    "form-action 'none'; frame-ancestors 'none'"
)


def allowed_host(header, bind_host, local_address, extra=()):
    """Accept only Host headers that name this server, so a rebinding DNS name cannot reach the API."""
    host = header.rsplit(':', 1)[0] if not header.endswith(']') else header
    return host.lower() in {'localhost', '127.0.0.1', bind_host, local_address, *(name.lower() for name in extra)}


def _env_hosts():
    return [name.strip() for name in os.environ.get('MONITOR_ALLOWED_HOSTS', '').split(',') if name.strip()]


def _normalize_public_url(value):
    if not value:
        return None
    raw = str(value).strip()
    if not raw or any(ch.isspace() or ord(ch) < 32 for ch in raw):
        return None
    parsed = urlsplit(raw)
    if parsed.scheme.lower() not in ('http', 'https') or not parsed.netloc:
        return None
    return raw.rstrip('/')


def resolve_public_base_url(headers, bind_host, bind_port, public_url=None):
    """Resolve the external base URL used when rendering SKILL.md for a client request."""
    explicit = _normalize_public_url(public_url or os.environ.get('MONITOR_PUBLIC_URL', '').strip())
    if explicit is not None:
        return explicit
    raw_host = (headers.get('Host') or '').strip() if headers is not None else ''
    if raw_host and _VALID_HOST_RE.fullmatch(raw_host):
        proto = ((headers.get('X-Forwarded-Proto') or '').split(',', 1)[0].strip().lower()) if headers is not None else ''
        scheme = proto if proto in ('http', 'https') else 'http'
        return f'{scheme}://{raw_host}'
    fallback_host = '127.0.0.1' if bind_host in ('', '0.0.0.0', '::') else bind_host
    return f'http://{fallback_host}:{bind_port}'


def render_skill_markdown(template_text, base_url):
    return template_text.replace(DEFAULT_SKILL_BASE_URL, base_url.rstrip('/'))


def stale_after_seconds(interval):
    return max(180, int(interval) * 2 + 60)


def render_snapshot(raw, observed_at, capacities, capacity_info=None):
    result = snapshot(raw, observed_at, capacities, raw['coverage'], capacity_info=capacity_info)
    result['history_scope'] = raw.get('history_scope', '데모 이력')
    return result


def collect_snapshot(github, demo, capacities, store=None, auto=False, capacity_sync=None):
    if demo:
        raw = fixture(time.time())
    elif auto and hasattr(github, 'collect_auto'):
        raw = github.collect_auto()
    else:
        raw = github.collect()
    observed_at = time.time()
    if capacity_sync is not None:
        caps, capacity_info = capacity_sync.resolve(observed_at, observed_running=observed_pool_running(raw))
    else:
        caps, capacity_info = capacities, None
    value = render_snapshot(raw, observed_at, caps, capacity_info=capacity_info)
    if store is not None and raw['coverage'] and raw['history_available']:
        try:
            store.save(observed_at, raw)
        except sqlite3.Error as exc:
            logging.warning('Could not save GitHub observation: %s', exc)
    return value


def create_server(host, port, cache, history_cache, *, stale_after=180, allow_host=(), public_url=None):
    extra_hosts = tuple(allow_host)
    configured_public_url = _normalize_public_url(public_url)

    class Handler(BaseHTTPRequestHandler):
        def _allowed_host(self):
            return allowed_host(self.headers.get('Host', ''), host, self.connection.getsockname()[0], extra_hosts)

        def _json(self, status, payload, *, cors=False):
            body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
            self.respond(body, 'application/json; charset=utf-8', status=status, cors=cors)

        def do_GET(self):
            if not self._allowed_host():
                self.send_error(403)
                return
            parts = urlsplit(self.path)
            path = parts.path
            query = parse_qs(parts.query, keep_blank_values=True)

            if path == '/healthz':
                value, error, loading = cache.get()
                status, payload = build_healthz_response(value, error, loading, time.time(), stale_after=stale_after)
                self._json(status, payload, cors=True)
            elif path == '/api/queue':
                value, error, loading = cache.get()
                status, payload = build_queue_response(
                    value, error, loading, cache.meta(), query, time.time(), stale_after=stale_after,
                )
                self._json(status, payload, cors=True)
            elif path == '/api/pools':
                value, error, loading = cache.get()
                status, payload = build_pools_response(
                    value, error, loading, cache.meta(), time.time(), stale_after=stale_after,
                )
                self._json(status, payload, cors=True)
            elif path.startswith('/api/prs/'):
                raw_pr = path[len('/api/prs/'):]
                if not raw_pr.isdigit() or int(raw_pr) <= 0:
                    self._json(400, {'error': 'PR 번호는 양의 정수여야 합니다'}, cors=True)
                    return
                include_jobs, err = parse_bool_param(query, 'include_jobs', default=False)
                if err:
                    self._json(400, {'error': err}, cors=True)
                    return
                value, error, loading = cache.get()
                status, payload = build_pr_response(
                    value, error, loading, cache.meta(), int(raw_pr), include_jobs, time.time(), stale_after=stale_after,
                )
                self._json(status, payload, cors=True)
            elif path.startswith('/api/runs/'):
                raw_run = path[len('/api/runs/'):]
                if not raw_run.isdigit() or int(raw_run) <= 0:
                    self._json(400, {'error': 'run_id는 양의 정수여야 합니다'}, cors=True)
                    return
                include_jobs, err = parse_bool_param(query, 'include_jobs', default=True)
                if err:
                    self._json(400, {'error': err}, cors=True)
                    return
                value, error, loading = cache.get()
                status, payload = build_run_response(
                    value, error, loading, cache.meta(), int(raw_run), include_jobs, time.time(), stale_after=stale_after,
                )
                self._json(status, payload, cors=True)
            elif path == '/api/snapshot':
                value, error, loading = cache.get()
                self._json(200, {
                    'snapshot': safe_snapshot(value, error, time.time(), stale_after=stale_after),
                    'error': error,
                    'loading': loading,
                    'refresh': cache.meta(),
                }, cors=True)
            elif path == '/api/history':
                value, error, loading = history_cache.get()
                self._json(200, {
                    'history': value,
                    'error': error,
                    'loading': loading,
                    'refresh': history_cache.meta(),
                }, cors=True)
            elif path == '/openapi.json':
                try:
                    data = (DOCS / 'openapi.json').read_bytes()
                except OSError:
                    self.send_error(404)
                    return
                self.respond(data, 'application/json; charset=utf-8', cors=True)
            elif path == '/api-docs':
                self.respond(API_DOCS_PAGE, 'text/html; charset=utf-8', csp=API_DOCS_POLICY)
            elif path == '/architecture':
                try:
                    text = (DOCS / 'architecture.html').read_text(encoding='utf-8')
                except OSError:
                    self.send_error(404)
                    return
                body = text.replace(ARCHIFY_THEME_DEFAULT, ARCHIFY_THEME_LIGHT, 1).encode('utf-8')
                self.respond(body, 'text/html; charset=utf-8', csp=ARCHITECTURE_POLICY)
            elif path == '/skill/SKILL.md':
                try:
                    text = SKILL_FILE.read_text(encoding='utf-8')
                except OSError:
                    self.send_error(404)
                    return
                base_url = resolve_public_base_url(self.headers, host, self.server.server_address[1], configured_public_url)
                data = render_skill_markdown(text, base_url).encode('utf-8')
                extra = {'Content-Disposition': 'attachment; filename="SKILL.md"'} if query.get('download') == ['1'] else None
                self.respond(data, 'text/markdown; charset=utf-8', cors=True, extra_headers=extra)
            elif path in PAGES:
                name = PAGES[path]
                self.respond((STATIC / name).read_bytes(), MIME[name.rsplit('.', 1)[1]] + '; charset=utf-8')
            else:
                self.send_error(404)

        def do_POST(self):
            if not self._allowed_host():
                self.send_error(403)
                return
            path = urlsplit(self.path).path
            if path in ('/api/refresh', '/api/history/refresh'):
                triggered, loading = (cache if path == '/api/refresh' else history_cache).trigger()
                self._json(200, {'triggered': triggered, 'loading': loading}, cors=False)
            else:
                self.send_error(404)

        def respond(self, data, mime, *, status=200, csp=None, cors=False, extra_headers=None):
            self.send_response(status)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Content-Security-Policy', csp or DEFAULT_POLICY)
            if cors:
                self.send_header('Access-Control-Allow-Origin', '*')
            if extra_headers:
                for key, value in extra_headers.items():
                    self.send_header(key, value)
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

    return ThreadingHTTPServer((host, port), Handler)


def _env_bool(name, default=True):
    raw = os.environ.get(name, '').strip().lower()
    if not raw:
        return default
    if raw in ('1', 'true', 'yes', 'on'):
        return True
    if raw in ('0', 'false', 'no', 'off'):
        return False
    return default


def _resolve_capacity_override(arg_value, env_name, parser):
    """Resolve an explicit pool capacity override from CLI argument or environment variable."""
    if arg_value is not None:
        return arg_value
    raw = os.environ.get(env_name, '').strip()
    if not raw:
        return None
    try:
        return int(raw)
    except ValueError:
        parser.error(f'{env_name} must be an integer (got {raw!r})')


def _resolve_capacity(arg_value, env_name, default, parser):
    """Resolve pool capacity from CLI argument, environment variable, or default."""
    override = _resolve_capacity_override(arg_value, env_name, parser)
    return default if override is None else override


def main():
    parser = argparse.ArgumentParser(description='Local CUBRID Actions dashboard')
    parser.add_argument('--host', default='127.0.0.1', help='address to bind (default: %(default)s)')
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--demo', action='store_true')
    parser.add_argument('--interval', type=int, default=300, help='background refresh interval in seconds (default: %(default)s)')
    parser.add_argument(
        '--build-capacity',
        type=int,
        default=None,
        help=f"build pool capacity (default: MONITOR_BUILD_CAPACITY or {DEFAULT_CAPACITIES['build']})",
    )
    parser.add_argument(
        '--general-capacity',
        type=int,
        default=None,
        help=f"general pool capacity (default: MONITOR_GENERAL_CAPACITY or {DEFAULT_CAPACITIES['general']})",
    )
    parser.add_argument(
        '--light-capacity',
        type=int,
        default=None,
        help=f"light pool capacity (default: MONITOR_LIGHT_CAPACITY or {DEFAULT_CAPACITIES['light']})",
    )
    parser.add_argument(
        '--no-auto-capacity',
        action='store_true',
        help='disable daily GitHub sync of runner capacities from CUBRID/qatools-internal (also MONITOR_AUTO_CAPACITY=0)',
    )
    parser.add_argument('--allow-host', action='append', default=_env_hosts(), metavar='NAME',
                        help='also accept requests whose Host header is NAME, such as a Tailscale name; '
                             'repeatable (default: MONITOR_ALLOWED_HOSTS, comma-separated)')
    parser.add_argument('--public-url', default=os.environ.get('MONITOR_PUBLIC_URL', '').strip() or None, metavar='URL',
                        help='external base URL rendered into /skill/SKILL.md (default: MONITOR_PUBLIC_URL or request Host)')
    args = parser.parse_args()
    if args.interval < 30 or args.interval > 3600:
        parser.error('interval must be between 30 and 3600 seconds')
    raw_overrides = {
        'build': _resolve_capacity_override(args.build_capacity, 'MONITOR_BUILD_CAPACITY', parser),
        'general': _resolve_capacity_override(args.general_capacity, 'MONITOR_GENERAL_CAPACITY', parser),
        'light': _resolve_capacity_override(args.light_capacity, 'MONITOR_LIGHT_CAPACITY', parser),
    }
    overrides = {k: v for k, v in raw_overrides.items() if v is not None}
    caps = {k: overrides.get(k, DEFAULT_CAPACITIES[k]) for k in DEFAULT_CAPACITIES}
    if any(value < 0 or value > 10000 for value in caps.values()):
        parser.error('capacities must be between 0 and 10000')
    store, saved, previous, initial = None, None, None, None
    if not args.demo:
        try:
            store = ObservationStore(cache_path())
            saved = store.load()
            if saved is not None:
                previous = saved[1]
        except (OSError, sqlite3.Error, ValueError, TypeError, KeyError) as exc:
            logging.warning('Could not restore GitHub observation: %s', exc)
    github = GitHub(previous=previous)
    auto_capacity = not args.demo and not args.no_auto_capacity and _env_bool('MONITOR_AUTO_CAPACITY', True)
    capacity_sync = CapacitySync(github, overrides=overrides, enabled=auto_capacity, store=store)
    if saved is not None:
        try:
            observed_at, raw = saved
            init_caps, init_info = capacity_sync.current(observed_pool_running(raw))
            initial = render_snapshot(raw, observed_at, init_caps, capacity_info=init_info)
        except (ValueError, TypeError, KeyError) as exc:
            logging.warning('Could not render cached GitHub observation: %s', exc)
            initial = None
    stale_after = stale_after_seconds(args.interval)
    cache = SnapshotCache(
        lambda: collect_snapshot(github, args.demo, caps, store, auto=True, capacity_sync=capacity_sync),
        interval=args.interval,
        initial=initial,
        active_interval=None,
        stale_after=stale_after,
        followup_checker=(lambda: github.needs_history_followup) if not args.demo else None,
        rate_limit_getter=(lambda: (github.rate_limit_remaining, github.rate_limit_reset)) if not args.demo else None,
    )
    # Not started: refreshes on demand only while the /history page polls it.
    history = History(github)
    history_cache = SnapshotCache(
        (lambda: history_fixture(time.time())) if args.demo else history.collect,
        interval=HISTORY_INTERVAL,
        rate_limit_getter=(lambda: (github.rate_limit_remaining, github.rate_limit_reset)) if not args.demo else None,
    )

    with create_server(
        args.host,
        args.port,
        cache,
        history_cache,
        stale_after=stale_after,
        allow_host=args.allow_host,
        public_url=args.public_url,
    ) as server:
        notify_socket = os.environ.pop('NOTIFY_SOCKET', '')
        bound_host, bound_port = server.server_address
        host = bound_host if notify_socket else args.host
        url = f'http://{host}:{bound_port}'
        cache.start()
        print(f"{'DEMO' if args.demo else 'LIVE'} {url}", flush=True)
        if notify_socket:
            if notify_socket.startswith('@'):
                notify_socket = '\0' + notify_socket[1:]
            with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notifier:
                notifier.sendto(f'READY=1\nSTATUS={url}'.encode(), notify_socket)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            cache.stop()


if __name__ == '__main__':
    main()
