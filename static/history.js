'use strict';
const $ = id => document.getElementById(id);
const RESULT = {
  success: ['성공', 'ok', '✔'],
  failure: ['실패', 'fail', '✖'],
  timed_out: ['시간 초과', 'fail', '✖'],
  startup_failure: ['시작 실패', 'fail', '✖'],
  cancelled: ['취소', 'cancel', '⊘'],
};
const STATE = {open: '열림', draft: '초안', merged: '머지됨', closed: '닫힘'};
const FAIL_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);
const columns = [
  {key: 'pr', label: 'PR', sort: p => p.pr},
  {key: 'cbrd', label: 'CBRD', sort: p => p.cbrd || ''},
  {key: 'title', label: '제목', sort: p => p.title || ''},
  {key: 'result', label: '결과', sort: p => ({fail: 0, cancel: 1, ok: 2})[result(p.last.conclusion)[1]]},
  {key: 'completed', label: '완료', sort: p => p.last.completed_at || ''},
  {key: 'duration', label: '소요', sort: p => duration(p.last) ?? -1},
  {key: 'runs', label: '이 기간 실행', sort: p => p.visible.length},
];

let data = null;
let refreshTimer = null;
let days = Number(load('history-days')) || 1;
let sortKey = load('history-sort') || 'completed';
let sortAsc = load('history-asc') === 'true';

function load(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }
function save(key, value) { try { localStorage.setItem(key, value); } catch (_) {} }
function result(c) { return RESULT[c] || [c || '알 수 없음', 'cancel', '?']; }
function duration(r) { const a = Date.parse(r.triggered_at), b = Date.parse(r.completed_at); return a && b && b >= a ? (b - a) / 1000 : null; }

for (const id of ['history-cancelled', 'history-failed-only', 'history-pr']) {
  const el = $(id);
  if (!el) continue;
  const saved = load(id);
  if (saved != null) {
    if (el.type === 'checkbox') el.checked = saved === 'true';
    else el.value = saved;
  }
  el.addEventListener('input', () => {
    save(id, el.type === 'checkbox' ? el.checked : el.value);
    render();
  });
}

for (const btn of document.querySelectorAll('.seg button')) {
  btn.addEventListener('click', () => {
    days = Number(btn.dataset.days);
    save('history-days', days);
    render();
  });
}

function node(tag, text, cls) { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; }
function add(parent, tag, text, cls) { const e = node(tag, text, cls); parent.append(e); return e; }
function link(parent, text, url, cls) { const a = add(parent, 'a', text, cls); a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; }
function runUrl(r) { return `https://github.com/CUBRID/cubrid/actions/runs/${r.id}/attempts/${r.attempt}`; }
function cleanTitle(title) { return (title || '').replace(/^\[CBRD-\d+\]\s*/i, ''); }

const seoul = opts => new Intl.DateTimeFormat('ko-KR', {timeZone: 'Asia/Seoul', ...opts});
const dayKey = seoul({year: 'numeric', month: '2-digit', day: '2-digit'});
const hm = seoul({hour: '2-digit', minute: '2-digit', hour12: false});
const md = seoul({month: 'numeric', day: 'numeric'});
function clock(value) {
  if (!value) return '미확인';
  const d = new Date(value);
  const today = dayKey.format(new Date());
  if (dayKey.format(d) === today) return `오늘 ${hm.format(d)}`;
  if (dayKey.format(d) === dayKey.format(new Date(Date.now() - 86400000))) return `어제 ${hm.format(d)}`;
  return `${md.format(d)} ${hm.format(d)}`;
}
function span(seconds) {
  if (seconds == null) return '-';
  const m = Math.max(0, Math.round(seconds / 60));
  return m < 60 ? `${m}분` : `${Math.floor(m / 60)}시간 ${m % 60}분`;
}
function age(value) {
  const n = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  return n < 60 ? `${n}초 전` : n < 3600 ? `${Math.floor(n / 60)}분 전` : `${Math.floor(n / 3600)}시간 전`;
}

function visiblePrs() {
  const since = Date.now() - days * 86400000;
  const withCancelled = $('history-cancelled').checked;
  const failedOnly = $('history-failed-only')?.checked;
  const prQuery = $('history-pr').value.trim().replace(/^#/, '');
  const out = [];
  for (const p of data.prs) {
    if (prQuery && !String(p.pr).includes(prQuery)) continue;
    const visible = p.runs.filter(r => Date.parse(r.completed_at) >= since && (withCancelled || r.conclusion !== 'cancelled'));
    if (!visible.length) continue;
    const last = visible[visible.length - 1];
    if (failedOnly && !FAIL_CONCLUSIONS.has(last.conclusion)) continue;
    out.push({...p, visible, last});
  }
  return out;
}

function renderHead() {
  const head = $('history-head');
  head.replaceChildren();
  for (const col of columns) {
    const th = add(head, 'th');
    const btn = add(th, 'button', col.label + (sortKey === col.key ? (sortAsc ? ' ▲' : ' ▼') : ''), 'q-sort');
    btn.type = 'button';
    th.setAttribute('aria-sort', sortKey === col.key ? (sortAsc ? 'ascending' : 'descending') : 'none');
    btn.addEventListener('click', () => {
      if (sortKey === col.key) sortAsc = !sortAsc;
      else { sortKey = col.key; sortAsc = col.key !== 'completed'; }
      save('history-sort', sortKey);
      save('history-asc', sortAsc);
      render();
    });
  }
}

function failedLine(parent, r) {
  if (!FAIL_CONCLUSIONS.has(r.conclusion)) return;
  if (r.failed_jobs == null) { add(parent, 'div', '실패 작업 목록을 읽지 못했습니다', 'h-failed'); return; }
  if (!r.failed_jobs.length) return;
  add(parent, 'div', `실패 작업: ${failedSummary(r.failed_jobs)}`, 'h-failed');
}

// "shell / shard shell 07" -> "shell 07, ..."; a suite's collect failure only repeats its shard failures.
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

function row(p) {
  const tr = node('tr');
  const pr = add(tr, 'td', null, 'q-nowrap');
  link(pr, `#${p.pr}`, `https://github.com/CUBRID/cubrid/pull/${p.pr}`);
  if (p.state) add(pr, 'div', STATE[p.state] || p.state, `h-state h-state-${p.state}`);

  const cbrd = add(tr, 'td', null, 'q-nowrap');
  if (p.cbrd) link(cbrd, p.cbrd, `https://jira.cubrid.org/browse/${p.cbrd}`);
  else cbrd.textContent = '-';

  const title = add(tr, 'td', null, 'q-title');
  add(title, 'div', cleanTitle(p.title));
  failedLine(title, p.last);

  const [label, tone] = result(p.last.conclusion);
  const res = add(tr, 'td', null, 'q-nowrap');
  add(res, 'span', label, `h-result h-${tone}`);

  const done = add(tr, 'td', null, 'q-nowrap');
  link(done, clock(p.last.completed_at), runUrl(p.last), 'h-time');
  add(done, 'div', `CI #${p.last.run_number ?? p.last.id}${p.last.attempt > 1 ? ` · 시도 ${p.last.attempt}` : ''}`, 'q-sub');

  add(tr, 'td', span(duration(p.last)), 'q-nowrap');
  const chips = add(add(tr, 'td'), 'div', null, 'h-chips');
  for (const r of p.visible) {
    const [text, cls, mark] = result(r.conclusion);
    const tip = `CI #${r.run_number ?? r.id} · ${text} · ${clock(r.completed_at)} 완료 · ${span(duration(r))}`;
    const a = link(chips, mark, runUrl(r), `h-chip h-${cls}`);
    a.title = tip;
    a.setAttribute('aria-label', tip);
  }
  return tr;
}

function renderOverview(list, runs, counts) {
  const target = $('history-overview');
  if (!target) return;
  target.replaceChildren();
  const c1 = add(target, 'div', null, 'ov-cell');
  add(c1, 'div', '조회 기간', 'ov-label');
  add(c1, 'div', `최근 ${days}일`, 'ov-value');
  add(c1, 'div', `PR ${list.length}개 · 실행 ${runs}건`, 'ov-sub');

  const c2 = add(target, 'div', null, 'ov-cell');
  add(c2, 'div', '실행 성공률', 'ov-label');
  const decided = counts.ok + counts.fail;
  const rate = decided ? `${Math.round((counts.ok / decided) * 100)}%` : '-';
  add(c2, 'div', rate, `ov-value${counts.fail > 0 ? '' : decided ? ' is-ok' : ''}`);
  const withCancelled = $('history-cancelled').checked;
  add(c2, 'div', `성공 ${counts.ok} · 실패 ${counts.fail}${withCancelled ? ` · 취소 ${counts.cancel}` : ''}`, 'ov-sub');

  const c3 = add(target, 'div', null, 'ov-cell');
  add(c3, 'div', '마지막 실행 실패 PR', 'ov-label');
  const failedPrs = list.filter(p => FAIL_CONCLUSIONS.has(p.last.conclusion)).length;
  add(c3, 'div', `${failedPrs}개`, `ov-value${failedPrs > 0 ? ' is-warn' : ' is-ok'}`);
  add(c3, 'div', `@${data.viewer} 작성 PR 기준`, 'ov-sub');
}

function render() {
  if (!data) return;
  for (const btn of document.querySelectorAll('.seg button')) btn.setAttribute('aria-pressed', String(Number(btn.dataset.days) === days));
  renderHead();
  const body = $('history-body');
  body.replaceChildren();
  const col = columns.find(c => c.key === sortKey) || columns[4];
  const list = visiblePrs().sort((a, b) => {
    const x = col.sort(a), y = col.sort(b);
    const c = x < y ? -1 : x > y ? 1 : a.pr - b.pr;
    return sortAsc ? c : -c;
  });
  for (const p of list) body.append(row(p));
  if (!list.length) add(add(body, 'tr'), 'td', `최근 ${days}일 동안 조건에 맞는 완료 CI가 없습니다.`, 'q-empty').colSpan = columns.length;
  $('count').textContent = `PR ${list.length}개`;

  const counts = {ok: 0, fail: 0, cancel: 0};
  let runs = 0;
  for (const p of list) for (const r of p.visible) { counts[result(r.conclusion)[1]] += 1; runs += 1; }
  renderOverview(list, runs, counts);

  const summary = $('summary');
  summary.replaceChildren();
  add(summary, 'span', `최근 ${days}일 · 실행 ${runs}건`);
  const tally = add(summary, 'small');
  tally.append(`성공 ${counts.ok} · 실패 ${counts.fail}`);
  if ($('history-cancelled').checked) tally.append(` · 취소 ${counts.cancel}`);

  const notes = $('history-notes');
  notes.replaceChildren();
  add(notes, 'div', `@${data.viewer}이(가) 작성한 PR만 표시합니다. 칩은 기간 안의 실행을 완료 순서대로 보여 주며 누르면 GitHub 실행으로 이동합니다.`);
  for (const w of data.warnings || []) add(notes, 'div', `수집 주의: ${w}`);
}

async function refresh() {
  if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  let loading = false;
  try {
    const response = await fetch('/api/history', {cache: 'no-store'});
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    const payload = await response.json();
    loading = Boolean(payload.loading);
    const btn = $('refresh-now');
    btn.disabled = loading;
    btn.textContent = loading ? '갱신 중...' : '지금 갱신';
    const alerts = $('alerts');
    alerts.replaceChildren();
    if (payload.history) {
      data = payload.history;
      $('freshness').textContent = `${data.source === 'demo' ? 'DEMO' : 'LIVE'} · ${age(data.observed_at)} 수집${loading ? ' · 갱신 중' : ''}`;
      if (data.source === 'demo') add(alerts, 'div', 'DEMO · 실제 GitHub 데이터가 아닌 예시입니다.', 'alert');
      if (payload.error) add(alerts, 'div', `갱신 실패. 이전 데이터를 표시합니다: ${payload.error}`, 'alert');
      if (!data.complete) add(alerts, 'div', '일부 실행을 수집하지 못했을 수 있습니다. 아래 수집 주의를 확인하세요.', 'alert');
      render();
    } else if (payload.error) {
      $('freshness').textContent = '데이터 수집 실패';
      add(alerts, 'div', `GitHub 데이터를 읽지 못했습니다: ${payload.error}`, 'alert');
    } else if (loading) {
      $('freshness').textContent = '최근 5일 실행을 수집하는 중';
    }
  } catch (e) {
    $('freshness').textContent = '연결 오류';
    $('alerts').replaceChildren(node('div', `서버 연결 실패: ${e.message}`, 'alert'));
  }
  refreshTimer = setTimeout(refresh, loading ? 2000 : data ? 15000 : 1500);
}

$('refresh-now').addEventListener('click', async () => {
  $('refresh-now').disabled = true;
  try { await fetch('/api/history/refresh', {method: 'POST'}); } catch (_) {}
  refresh();
});

setInterval(() => { if (data) render(); }, 60000);
refresh();
