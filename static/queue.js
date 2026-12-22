'use strict';
const $ = id => document.getElementById(id);
const poolNames = {build: '빌드', general: '일반', light: '라이트'};
const columns = [
  {key: 'rank', label: '순번', sort: r => r.rank},
  {key: 'ci', label: 'CI', sort: r => r.run_number ?? r.id},
  {key: 'cbrd', label: 'CBRD', sort: r => r.cbrd || ''},
  {key: 'pr', label: 'PR', sort: r => r.pr ?? 0},
  {key: 'title', label: '제목', sort: r => cleanTitle(r.title)},
  {key: 'stage', label: '단계 / 진행', sort: r => r.jobs_done / Math.max(1, r.jobs_total)},
  {key: 'triggered', label: '트리거', sort: r => r.triggered_at || ''},
  {key: 'shard', label: '테스트 시작', title: '일반 풀(shell/sql) 또는 라이트 풀(medium) 샤드가 처음 시작되는 시각', sort: r => at(r.shard_start) || '~'},
  {key: 'finish', label: '예상 종료', sort: r => at(r.finish) || '~'},
  {key: 'left', label: '남은 시간', sort: r => at(r.finish) || '~'},
];

function loadStore(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }
function saveStore(key, val) { try { localStorage.setItem(key, val); } catch (_) {} }

let snapshot = null;
let estimateUnavailable = null;
let refreshTimer = null;
let focusedRunKey = null;
let sortKey = loadStore('queue-sort') || 'finish';
let sortAsc = loadStore('queue-asc') !== 'false';
let stageState = loadStore('queue-stage') || 'all';

for (const id of ['queue-mine', 'queue-pr']) {
  const el = $(id);
  const saved = loadStore(id);
  if (saved != null) {
    if (el.type === 'checkbox') el.checked = saved === 'true';
    else el.value = saved;
  }
  el.addEventListener('input', () => {
    saveStore(id, el.type === 'checkbox' ? el.checked : el.value);
    render();
  });
}

for (const btn of document.querySelectorAll('#queue-stage-filter button')) {
  btn.addEventListener('click', () => {
    stageState = btn.dataset.state || 'all';
    saveStore('queue-stage', stageState);
    render();
  });
}

function node(tag, text, cls) { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; }
function add(parent, tag, text, cls) { const e = node(tag, text, cls); parent.append(e); return e; }
function link(parent, text, url) { const a = add(parent, 'a', text); a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; }
function cleanTitle(title) { return (title || '').replace(/^PR\s*#\d+\s*[·:-]?\s*/i, '').replace(/^\[CBRD-\d+\]\s*/i, ''); }
function at(e) { return e?.kind === 'window' ? e.expected : e?.kind === 'observed' ? e.at : null; }

const seoul = opts => new Intl.DateTimeFormat('ko-KR', {timeZone: 'Asia/Seoul', ...opts});
const dayKey = seoul({year: 'numeric', month: '2-digit', day: '2-digit'});
const hm = seoul({hour: '2-digit', minute: '2-digit', hour12: false});
const md = seoul({month: 'numeric', day: 'numeric'});
function clock(value) {
  if (!value) return '미확인';
  const d = new Date(value);
  return dayKey.format(d) === dayKey.format(new Date()) ? hm.format(d) : `${md.format(d)} ${hm.format(d)}`;
}
function span(seconds) {
  const m = Math.max(0, Math.round(seconds / 60));
  if (m < 1) return '곧';
  return m < 60 ? `약 ${m}분` : `약 ${Math.floor(m / 60)}시간 ${m % 60}분`;
}
function age(value) {
  const n = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  return n < 60 ? `${n}초 전` : n < 3600 ? `${Math.floor(n / 60)}분 전` : `${Math.floor(n / 3600)}시간 전`;
}

function capacitySourceLabel(info) {
  const labels = {auto: '자동 동기화', manual: '수동 설정', mixed: '수동·자동 혼합', default: '기본값'};
  return labels[info?.source] || '기본값';
}

function capacitySourceTitle(info) {
  if (!info) return '';
  const parts = [];
  if (info.repo) parts.push(`${info.repo}${info.sha ? `@${info.sha}` : ''}`);
  if (info.checked_at) parts.push(`확인 ${clock(info.checked_at)}`);
  if (info.error) parts.push(`오류: ${info.error}`);
  return parts.join(' · ');
}

function timeCell(td, e, observedLabel) {
  if (e?.kind === 'observed') {
    add(td, 'div', e.at ? clock(e.at) : '시작됨', 'q-main');
    add(td, 'div', observedLabel, 'q-sub');
    return;
  }
  if (e?.kind !== 'window' || estimateUnavailable) {
    add(td, 'div', estimateUnavailable || e?.text || '예상 불가', 'q-unknown');
    return;
  }
  add(td, 'div', clock(e.expected), 'q-main');
  if (e.earliest !== e.latest) add(td, 'div', `${clock(e.earliest)} ~ ${clock(e.latest)}`, 'q-sub');
}

function renderOverview(fifo) {
  const target = $('queue-overview');
  if (!target) return;
  target.replaceChildren();
  const runs = fifo.runs || [];
  const mine = runs.filter(r => r.mine);
  const mineRunning = mine.filter(r => r.jobs_running > 0).length;
  const totalRunning = runs.filter(r => r.jobs_running > 0).length;
  const ends = mine.map(r => r.finish).filter(e => e?.kind === 'window').map(e => e.expected).sort();

  const c1 = add(target, 'div', null, 'ov-cell');
  add(c1, 'div', '내 활성 CI', 'ov-label');
  add(c1, 'div', `${mine.length}건`, 'ov-value');
  add(c1, 'div', mine.length ? `실행 중 ${mineRunning}건 · 대기 ${mine.length - mineRunning}건` : '진행/대기 중인 내 CI 없음', 'ov-sub');

  const c2 = add(target, 'div', null, 'ov-cell');
  add(c2, 'div', '마지막 내 CI 예상 종료', 'ov-label');
  if (estimateUnavailable || fifo.condition.kind === 'unknown') {
    add(c2, 'div', '예상 불가', 'ov-value is-warn');
    add(c2, 'div', estimateUnavailable || fifo.condition.text, 'ov-sub');
  } else if (ends.length) {
    const lastEnd = ends[ends.length - 1];
    add(c2, 'div', clock(lastEnd), 'ov-value is-ok');
    add(c2, 'div', `남은 시간 ${span((new Date(lastEnd) - Date.now()) / 1000)}`, 'ov-sub');
  } else {
    add(c2, 'div', '-', 'ov-value');
    add(c2, 'div', '대기열에 내 PR 없음', 'ov-sub');
  }

  const c3 = add(target, 'div', null, 'ov-cell');
  add(c3, 'div', '전체 대기열', 'ov-label');
  add(c3, 'div', `${runs.length}건`, 'ov-value');
  add(c3, 'div', `실행 중 ${totalRunning}건 · 순수 대기 ${runs.length - totalRunning}건`, 'ov-sub');

  const c4 = add(target, 'div', null, 'ov-cell');
  add(c4, 'div', '현재 러너 풀 가동', 'ov-label');
  const poolLine = add(c4, 'div', null, 'ov-pools-mini');
  for (const p of snapshot.pools || []) {
    const text = `${poolNames[p.name] || p.name} ${p.running}/${p.capacity}${p.waiting ? ` (대기 ${p.waiting})` : ''}`;
    add(poolLine, 'span', text);
  }
  const sub = add(c4, 'div', null, 'ov-sub');
  const home = add(sub, 'a', '러너 풀 상세 보기');
  home.href = '/';
}

function focusRunRow(runKey, isMine) {
  focusedRunKey = runKey;
  if (!isMine && $('queue-mine').checked) {
    $('queue-mine').checked = false;
    saveStore('queue-mine', false);
  }
  if (stageState !== 'all') {
    stageState = 'all';
    saveStore('queue-stage', 'all');
  }
  render();
  const tr = document.querySelector(`tr[data-run-key="${runKey}"]`);
  if (tr) tr.scrollIntoView({block: 'nearest', behavior: 'smooth'});
}

function renderTrack(fifo) {
  const target = $('queue-track');
  if (!target) return;
  target.replaceChildren();
  const runs = [...(fifo.runs || [])].sort((a, b) => a.rank - b.rank);
  const head = add(target, 'div', null, 'track-head');
  add(head, 'div', `전체 FIFO 대기열 위치 (${runs.length}건)`, 'track-title');
  const legend = add(head, 'div', null, 'track-legend');
  for (const [cls, label] of [['is-running', '실행 중'], ['is-waiting', '대기 중'], ['is-mine', '내 PR']]) {
    const item = add(legend, 'span', null, 'track-legend-item');
    add(item, 'span', null, `track-swatch ${cls}`);
    item.append(document.createTextNode(label));
  }

  if (!runs.length) {
    add(target, 'div', '현재 활성 CI 실행이 없습니다.', 'ov-sub');
    return;
  }

  const bar = add(target, 'div', null, 'track-bar');
  const ordered = runs.slice(0, 60);
  for (const r of ordered) {
    const isRunning = r.jobs_running > 0;
    const cls = `track-seg${r.mine ? ' is-mine' : isRunning ? ' is-running' : ''}`;
    const seg = add(bar, 'button', null, cls);
    seg.type = 'button';
    const finishText = !estimateUnavailable && r.finish?.kind === 'window' ? ` · 예상 ${clock(r.finish.expected)}` : '';
    const name = r.pr ? `PR #${r.pr}` : 'develop 푸시';
    const tip = `#${r.rank} ${name} · ${r.stage}${finishText}`;
    seg.title = tip;
    seg.setAttribute('aria-label', tip);
    seg.addEventListener('click', () => focusRunRow(`${r.id}:${r.attempt}`, r.mine));
  }
  if (runs.length > ordered.length) {
    add(target, 'div', `상위 ${ordered.length}건까지 표시 (전체 ${runs.length}건)`, 'q-sub');
  }

  const mineRuns = runs.filter(r => r.mine);
  if (mineRuns.length) {
    const mineList = add(target, 'div', null, 'track-mine-list');
    for (const r of mineRuns) {
      const finishText = !estimateUnavailable && r.finish?.kind === 'window' ? ` · ${clock(r.finish.expected)}` : '';
      const btn = add(mineList, 'button', `#${r.rank} · ${r.pr ? `PR #${r.pr}` : '내 CI'}${finishText}`, 'track-mine-btn');
      btn.type = 'button';
      btn.addEventListener('click', () => focusRunRow(`${r.id}:${r.attempt}`, true));
    }
  }
}

function renderHead() {
  const head = $('queue-head');
  head.replaceChildren();
  for (const col of columns) {
    const th = add(head, 'th');
    const btn = add(th, 'button', col.label + (sortKey === col.key ? (sortAsc ? ' ▲' : ' ▼') : ''), 'q-sort');
    btn.type = 'button';
    if (col.title) btn.title = col.title;
    th.setAttribute('aria-sort', sortKey === col.key ? (sortAsc ? 'ascending' : 'descending') : 'none');
    btn.addEventListener('click', () => {
      if (sortKey === col.key) sortAsc = !sortAsc;
      else { sortKey = col.key; sortAsc = true; }
      saveStore('queue-sort', sortKey);
      saveStore('queue-asc', sortAsc);
      render();
    });
  }
}

function row(r, showMine) {
  const key = `${r.id}:${r.attempt}`;
  const classes = [];
  if (r.mine && showMine) classes.push('q-mine');
  if (focusedRunKey === key) classes.push('q-focused');
  const tr = node('tr', null, classes.join(' '));
  tr.dataset.runKey = key;

  add(tr, 'td', String(r.rank), 'q-rank');
  const ci = add(tr, 'td', null, 'q-nowrap');
  link(ci, r.run_number ? `#${r.run_number}` : String(r.id), `https://github.com/CUBRID/cubrid/actions/runs/${r.id}/attempts/${r.attempt}`);
  if (r.attempt > 1) add(ci, 'div', `시도 ${r.attempt}`, 'q-sub');

  const cbrd = add(tr, 'td', null, 'q-nowrap');
  if (r.cbrd) link(cbrd, r.cbrd, `https://jira.cubrid.org/browse/${r.cbrd}`);
  else cbrd.textContent = '-';

  const pr = add(tr, 'td');
  if (r.pr) link(pr, `#${r.pr}`, `https://github.com/CUBRID/cubrid/pull/${r.pr}`);
  else pr.textContent = '-';

  const title = add(tr, 'td', null, 'q-title');
  add(title, 'div', cleanTitle(r.title));
  if (r.develop_push) add(title, 'div', 'develop 푸시', 'q-sub');
  else if (!r.mine || showMine) add(title, 'div', r.author ? `@${r.author}` : '작성자 미확인', 'q-sub');

  const stage = add(tr, 'td');
  add(stage, 'span', r.stage, `q-stage-badge ${r.jobs_running > 0 ? 'is-running' : 'is-waiting'}`);
  const bar = add(stage, 'div', null, 'q-bar');
  add(bar, 'span').style.width = `${Math.round((r.jobs_done / Math.max(1, r.jobs_total)) * 100)}%`;
  const stageMeta = `${r.jobs_done}/${r.jobs_total}${r.jobs_running ? ` · 실행 ${r.jobs_running}` : ''}${r.assumed_shape ? ' · 구성 가정' : ''}`;
  const sub = add(stage, 'div', stageMeta, 'q-sub');
  if (r.assumed_shape) sub.title = 'plan 완료 전이라 최근 완료된 가장 흔한 작업 구성을 가정해 계산했습니다.';

  add(tr, 'td', clock(r.triggered_at), 'q-nowrap');
  timeCell(add(tr, 'td', null, 'q-nowrap'), r.shard_start, '실제');
  timeCell(add(tr, 'td', null, 'q-nowrap q-finish'), r.finish);

  const left = add(tr, 'td', null, 'q-nowrap');
  if (r.finish?.kind === 'window' && !estimateUnavailable) {
    add(left, 'div', span((new Date(r.finish.expected) - Date.now()) / 1000), 'q-main');
  } else {
    add(left, 'div', '-', 'q-unknown');
  }
  return tr;
}

function render() {
  if (!snapshot) return;
  for (const btn of document.querySelectorAll('#queue-stage-filter button')) {
    btn.setAttribute('aria-pressed', String((btn.dataset.state || 'all') === stageState));
  }
  renderHead();
  const fifo = snapshot.fifo;
  const body = $('queue-body');
  body.replaceChildren();
  if (!fifo) {
    add(add(body, 'tr'), 'td', '이 서버 버전은 FIFO 예상을 제공하지 않습니다.', 'q-empty').colSpan = columns.length;
    return;
  }

  renderOverview(fifo);
  renderTrack(fifo);

  const mineOnly = $('queue-mine').checked;
  const prQuery = $('queue-pr').value.trim().replace(/^#/, '');
  const col = columns.find(c => c.key === sortKey) || columns[8];
  const list = fifo.runs
    .filter(r => (!mineOnly || r.mine)
      && (!prQuery || String(r.pr || '').includes(prQuery))
      && (stageState === 'all' || (stageState === 'running' ? r.jobs_running > 0 : r.jobs_running === 0)))
    .sort((a, b) => {
      const x = col.sort(a), y = col.sort(b);
      const c = x < y ? -1 : x > y ? 1 : a.rank - b.rank;
      return sortAsc ? c : -c;
    });

  for (const r of list) body.append(row(r, !mineOnly));
  if (!list.length) {
    const msg = mineOnly && !snapshot.viewer ? '현재 사용자를 확인할 수 없습니다.' : mineOnly ? '대기 또는 진행 중인 내 CI가 없습니다.' : '조건에 맞는 실행이 없습니다.';
    add(add(body, 'tr'), 'td', msg, 'q-empty').colSpan = columns.length;
  }
  $('count').textContent = `${list.length}건 / 전체 ${fifo.runs.length}건`;

  const summary = $('summary');
  summary.replaceChildren();
  const mine = fifo.runs.filter(r => r.mine);
  const ends = mine.map(r => r.finish).filter(e => e?.kind === 'window').map(e => e.expected).sort();
  if (estimateUnavailable || fifo.condition.kind === 'unknown') add(summary, 'span', `예상 불가 · ${estimateUnavailable || fifo.condition.text}`);
  else if (ends.length) add(summary, 'span', `내 CI ${mine.length}건 · 마지막 예상 종료 ${clock(ends[ends.length - 1])}`);
  else add(summary, 'span', `내 CI ${mine.length}건`);
  const capInfo = snapshot.capacity_info;
  const capLine = `설정 용량 build ${fifo.capacities.build} · general ${fifo.capacities.general} · light ${fifo.capacities.light}${capInfo ? ` · ${capacitySourceLabel(capInfo)}` : ''}`;
  const capSmall = add(summary, 'small', capLine);
  const capTitle = capacitySourceTitle(capInfo);
  if (capTitle) capSmall.title = capTitle;

  const notes = $('queue-notes');
  notes.replaceChildren();
  const lines = [fifo.assumption];
  if (fifo.template_jobs) lines.push(`작업이 아직 생성되지 않은 실행은 최근 완료된 가장 흔한 전체 구성(러너 작업 ${fifo.template_jobs}개)을 가정합니다 ("구성 가정").`);
  if (fifo.fallback_groups.length) lines.push(`이력이 부족해 다른 풀의 같은 작업 시간을 쓴 그룹: ${fifo.fallback_groups.join(', ')}`);
  for (const ex of fifo.excluded) lines.push(`제외: ${ex.pr ? `PR #${ex.pr} ` : ''}실행 ${ex.id} · ${ex.reason}`);
  for (const line of lines) add(notes, 'div', line);
}

async function refresh() {
  if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  let loading = false;
  try {
    const response = await fetch('/api/snapshot', {cache: 'no-store'});
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    const data = await response.json();
    loading = Boolean(data.loading);
    const btn = $('refresh-now');
    btn.disabled = loading;
    btn.textContent = loading ? '갱신 중...' : '지금 갱신';
    const alerts = $('alerts');
    alerts.replaceChildren();
    if (data.snapshot) {
      snapshot = data.snapshot;
      const staleMs = (data.refresh?.stale_after_seconds ?? 180) * 1000;
      const stale = Date.now() - new Date(snapshot.observed_at).getTime() > staleMs;
      estimateUnavailable = data.error ? '최근 갱신 실패' : !snapshot.coverage ? '활성 작업 수집 불완전' : stale ? '관측 데이터가 오래됨' : null;
      $('freshness').textContent = `${snapshot.source === 'demo' ? 'DEMO' : 'LIVE'} · ${age(snapshot.observed_at)} 관측${loading ? ' · 갱신 중' : ''}`;
      if (snapshot.source === 'demo') add(alerts, 'div', 'DEMO · 실제 GitHub 데이터가 아닌 예시입니다.', 'alert');
      if (data.error) add(alerts, 'div', `갱신 실패. 이전 데이터를 표시합니다: ${data.error}`, 'alert');
      if (stale) add(alerts, 'div', '관측 데이터가 오래되어 예상을 표시하지 않습니다.', 'alert');
      render();
    } else if (data.error) {
      $('freshness').textContent = '데이터 수집 실패';
      add(alerts, 'div', `GitHub 데이터를 읽지 못했습니다: ${data.error}`, 'alert');
    }
  } catch (e) {
    $('freshness').textContent = '연결 오류';
    $('alerts').replaceChildren(node('div', `서버 연결 실패: ${e.message}`, 'alert'));
  }
  refreshTimer = setTimeout(refresh, loading ? 2000 : snapshot ? 15000 : 1500);
}

$('refresh-now').addEventListener('click', async () => {
  $('refresh-now').disabled = true;
  try { await fetch('/api/refresh', {method: 'POST'}); } catch (_) {}
  refresh();
});

setInterval(() => { if (snapshot) render(); }, 60000);
refresh();
