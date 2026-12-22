'use strict';
// Shared vocabulary, formatting, and polling for the /, /queue, and /history pages.
// One word per concept: CI (a workflow run), 작업 (a job), 러너 (what executes a job).
const $ = id => document.getElementById(id);

const poolNames = {build: '빌드 풀', general: '일반 풀', light: '경량 풀', hosted: 'GitHub 제공 러너', unknown: '미확인'};
const developPushLabel = 'develop 푸시';
const FAIL_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);
const conclusionNames = {success: '성공', failure: '실패', timed_out: '시간 초과', startup_failure: '시작 실패', cancelled: '취소'};
const unknownReasons = {
  coverage: '진행 중인 CI의 작업 목록을 모두 읽지 못했습니다',
  unknown_jobs: '상태나 러너 풀을 알 수 없는 작업이 있습니다',
  capacity: '최대 러너 수가 설정되지 않았거나 실행 중인 작업보다 적습니다',
  stalled: '빈 자리가 있는데도 5분 넘게 시작하지 못한 작업이 있습니다',
  history: '최근 14일의 성공 기록이 부족한 작업이 있습니다',
  overrun: '과거 기록보다 오래 걸리고 있는 작업이 있습니다',
  timing: '시작 시각을 알 수 없는 실행 중 작업이 있습니다',
  template: '작업 구성을 추정할 완료 이력이 없습니다',
  no_shards: '테스트 작업이 없습니다',
};

function loadStore(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }
function saveStore(key, val) { try { localStorage.setItem(key, val); } catch (_) {} }
function dropStore(key) { try { localStorage.removeItem(key); } catch (_) {} }

function node(tag, text, cls) { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; }
function add(parent, tag, text, cls) { const e = node(tag, text, cls); parent.append(e); return e; }
function link(parent, text, url, cls) { const a = add(parent, 'a', text, cls); a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; }
function button(parent, text, cls, onClick) { const b = add(parent, 'button', text, cls); b.type = 'button'; b.addEventListener('click', onClick); return b; }
function num(value) { return value.toLocaleString('ko-KR'); }

function prUrl(pr) { return `https://github.com/CUBRID/cubrid/pull/${pr}`; }
function runUrl(r) { return `https://github.com/CUBRID/cubrid/actions/runs/${r.id}/attempts/${r.attempt}`; }
function runKey(r) { return `${r.id}:${r.attempt}`; }
function authorLabel(r) { return r.develop_push ? developPushLabel : r.author ? `@${r.author}` : '작성자 미확인'; }

const seoul = opts => new Intl.DateTimeFormat('en-US', {timeZone: 'Asia/Seoul', ...opts});
const dayKey = seoul({year: 'numeric', month: '2-digit', day: '2-digit'});
const hourMinute = seoul({hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
const monthDay = seoul({month: 'numeric', day: 'numeric'});
function clock(value) {
  if (!value) return '미확인';
  const d = new Date(value);
  return dayKey.format(d) === dayKey.format(new Date()) ? hourMinute.format(d) : `${monthDay.format(d)} ${hourMinute.format(d)}`;
}
function clockRange(e) { return `${clock(e.earliest)} ~ ${clock(e.latest)}`; }
function span(seconds) {
  if (seconds == null) return '-';
  const m = Math.max(0, Math.round(seconds / 60));
  if (m < 1) return '1분 미만';
  return m < 60 ? `${m}분` : `${Math.floor(m / 60)}시간 ${m % 60}분`;
}
function secondsBetween(from, to) {
  const a = Date.parse(from), b = Date.parse(to);
  return a && b && b >= a ? (b - a) / 1000 : null;
}
function remaining(value) {
  const seconds = (new Date(value) - Date.now()) / 1000;
  return seconds < 0 ? '예상 시각 지남' : span(seconds);
}
function age(value) {
  const n = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  return n < 60 ? `${n}초 전` : n < 3600 ? `${Math.floor(n / 60)}분 전` : `${Math.floor(n / 3600)}시간 전`;
}

function reasonText(e) { return unknownReasons[e?.reason] || e?.text || '계산할 수 없습니다'; }

// Jobs on the CUBRID runner pools. Skipped and cancelled jobs never use a runner,
// and GitHub-hosted status jobs do not compete for one.
function runnerJobs(run) {
  return run.jobs.filter(j => j.pool !== 'hosted' && j.state !== 'skipped' && j.state !== 'cancelled');
}
function jobCounts(run) {
  const counts = {done: 0, running: 0, waiting: 0, unknown: 0, failed: 0};
  for (const j of runnerJobs(run)) {
    counts[j.state] += 1;
    if (j.state === 'done' && FAIL_CONCLUSIONS.has(j.conclusion)) counts.failed += 1;
  }
  return counts;
}

const ciStates = {
  running: {label: '실행 중', tone: 'is-running'},
  between: {label: '다음 작업 대기', tone: 'is-waiting'},
  before: {label: '시작 전', tone: 'is-waiting'},
};
function ciState(run) {
  const counts = jobCounts(run);
  if (counts.running) return 'running';
  return counts.done ? 'between' : 'before';
}

const stageNames = {빌드: '빌드 단계', 플랜: 'plan 단계', 테스트: '테스트 단계', 수집: '결과 수집 단계', 마무리: '마무리 단계'};
function stageName(stage) { const key = (stage || '').split(' ')[0]; return stageNames[key] || stage || ''; }

// "shell / shard shell 07" becomes "shell 07". A suite's collect failure only repeats its shard failures.
function failedSummary(names) {
  const suites = new Map(), collects = [], others = [];
  for (const name of names) {
    let m = name.match(/^(\S+) \/ shard \S+ (\d+)$/);
    if (m) { if (!suites.has(m[1])) suites.set(m[1], []); suites.get(m[1]).push(m[2]); continue; }
    m = name.match(/^(\S+) \/ collect$/);
    if (m) collects.push(m[1]);
    else others.push(name);
  }
  const parts = [...suites].map(([suite, shards]) => {
    shards.sort((a, b) => a - b);
    return `${suite} ${shards.slice(0, 8).join(', ')}${shards.length > 8 ? ` 외 ${shards.length - 8}개` : ''}`;
  });
  for (const suite of collects) if (!suites.has(suite)) parts.push(`${suite} / collect`);
  return [...parts, ...others].join(' · ');
}

// Each row states a number and, next to it, what that number counts.
function renderSummary(target, rows) {
  target.replaceChildren();
  const body = add(add(target, 'table', null, 'summary-table'), 'tbody');
  for (const {label, value, text, tone, action} of rows) {
    const tr = add(body, 'tr');
    add(tr, 'th', label).scope = 'row';
    add(tr, 'td', value, `summary-value ${tone || ''}`);
    const td = add(tr, 'td', text, 'summary-text');
    if (action) { td.append(' '); button(td, action.label, 'link-btn', action.onClick); }
  }
}

const categoryNames = {
  release: 'build (release)', debug: 'build (debug)', plan: 'plan', collect: 'collect', rerun: '테스트 재실행', other: '기타',
};
function categoryName(key) { return categoryNames[key] || key; }

function capacitySourceText(info) {
  if (!info) return '';
  const names = {auto: '자동으로 가져온 값', manual: '수동으로 지정한 값', default: '프로그램 기본값'};
  let text = `최대 러너 수는 ${names[info.source]}입니다.`;
  if (info.source === 'auto') text = `최대 러너 수는 ${info.repo} 설정에서 자동으로 가져온 값입니다(${clock(info.checked_at)} 확인).`;
  if (info.source === 'mixed') {
    text = `최대 러너 수의 출처는 풀마다 다릅니다: ${Object.entries(info.pools).map(([pool, source]) => `${poolNames[pool]} ${names[source]}`).join(', ')}.`;
  }
  return info.error ? `${text} 자동 동기화 오류: ${info.error}` : text;
}

// Why forecasts are hidden for the whole page, or null when they can be shown.
let forecastBlocked = null;

function showSnapshotStatus(payload, alerts) {
  const s = payload.snapshot;
  const staleMs = (payload.refresh?.stale_after_seconds ?? 180) * 1000;
  const stale = Date.now() - new Date(s.observed_at).getTime() > staleMs;
  forecastBlocked = payload.error ? '최근 갱신 실패' : !s.coverage ? '작업 목록을 모두 읽지 못함' : stale ? '데이터가 오래됨' : null;
  $('freshness').textContent = `${clock(s.observed_at)} 기준 (${age(s.observed_at)})`;
  if (s.source === 'demo') add(alerts, 'div', '예시 데이터입니다. 실제 GitHub 데이터가 아닙니다.', 'alert');
  if (payload.error) add(alerts, 'div', `갱신에 실패해 이전 데이터를 표시합니다. 예상 시각은 표시하지 않습니다. (${payload.error})`, 'alert');
  if (stale) add(alerts, 'div', `${age(s.observed_at)} 데이터입니다. 새 데이터를 받을 때까지 예상 시각을 표시하지 않습니다.`, 'alert');
  if (!s.coverage || s.warnings.length) {
    const more = s.warnings.length > 4 ? ` 외 ${s.warnings.length - 4}건` : '';
    add(alerts, 'div', `일부 데이터를 읽지 못했습니다: ${s.warnings.slice(0, 4).join(' · ') || '진행 중인 CI의 작업 목록'}${more}`, 'alert');
  }
}

// onPayload(payload, alerts) renders the page and returns whether it has data to show.
function startPolling({url, refreshUrl, onPayload}) {
  let timer = null;
  async function refresh() {
    clearTimeout(timer);
    let loading = false, hasData = false;
    const alerts = document.createDocumentFragment();
    try {
      const response = await fetch(url, {cache: 'no-store'});
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      const payload = await response.json();
      loading = Boolean(payload.loading);
      $('refresh-now').disabled = loading;
      $('refresh-now').textContent = loading ? '갱신 중' : '지금 갱신';
      hasData = onPayload(payload, alerts);
      if (!hasData && payload.error) {
        $('freshness').textContent = '데이터 수집 실패';
        add(alerts, 'div', `GitHub 데이터를 읽지 못했습니다: ${payload.error}`, 'alert');
      }
    } catch (e) {
      $('freshness').textContent = '연결 오류';
      add(alerts, 'div', `서버에 연결하지 못했습니다: ${e.message}`, 'alert');
    }
    $('alerts').replaceChildren(alerts);
    timer = setTimeout(refresh, loading ? 2000 : hasData ? 15000 : 1500);
  }
  $('refresh-now').addEventListener('click', async () => {
    $('refresh-now').disabled = true;
    try { await fetch(refreshUrl, {method: 'POST'}); } catch (_) {}
    refresh();
  });
  refresh();
}

function renderSortHead(head, columns, sort, onSort) {
  head.replaceChildren();
  for (const col of columns) {
    const active = sort.key === col.key;
    const th = add(head, 'th', null, col.cls);
    th.setAttribute('aria-sort', active ? (sort.asc ? 'ascending' : 'descending') : 'none');
    button(th, col.label + (active ? (sort.asc ? ' ▲' : ' ▼') : ''), 'sort-btn', () => onSort(col.key));
  }
}
