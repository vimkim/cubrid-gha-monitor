'use strict';
const runControls = ['pr-filter', 'author-filter', 'mine-filter', 'group-by-author', 'run-sort'];
const categoryNotes = {collect: '결과 수집', plan: '테스트 분할 계획'};
const jobStateNames = {running: '실행 중', waiting: '러너 대기', done: '완료', skipped: '건너뜀', cancelled: '취소', unknown: '미확인'};
const activeColumns = 9;
const recentColumns = 7;
const recentLimit = 20;

let snapshot = null;
let lastRenderedKey = null;
let openRuns = new Set();
let poolFilter = null;
let showAllRecent = false;

for (const id of runControls) {
  const el = $(id);
  const saved = loadStore(id);
  if (el.type === 'checkbox') el.checked = saved === 'true';
  else if (saved != null) el.value = saved;
  el.addEventListener('input', () => {
    saveStore(id, el.type === 'checkbox' ? el.checked : el.value);
    render();
  });
}

$('clear').addEventListener('click', () => {
  for (const id of runControls) {
    const el = $(id);
    if (el.type === 'checkbox') el.checked = false;
    else el.value = el.tagName === 'SELECT' ? 'recent' : '';
    dropStore(id);
  }
  poolFilter = null;
  render();
});

$('recent-more').addEventListener('click', () => { showAllRecent = true; render(); });

function isMine(run) {
  const viewer = snapshot.viewer?.toLowerCase();
  return Boolean(viewer) && run.author?.toLowerCase() === viewer && !run.develop_push;
}

function renderOverview() {
  const active = snapshot.runs.filter(r => r.status !== 'completed');
  const byState = {running: 0, between: 0, before: 0};
  for (const r of active) byState[ciState(r)] += 1;
  const mine = active.filter(isMine).length;
  const total = key => snapshot.pools.reduce((sum, p) => sum + p[key], 0);
  const running = total('running'), waiting = total('waiting'), capacity = total('capacity');
  const waitingCis = active.filter(r => jobCounts(r).waiting > 0).length;
  const mineBox = $('mine-filter');

  renderSummary($('overview'), [
    {
      label: '진행 중인 CI', value: `${active.length}건`,
      text: `아직 끝나지 않은 CI입니다. 실행 중 ${byState.running}건, 다음 작업 대기 ${byState.between}건, 시작 전 ${byState.before}건입니다.${snapshot.viewer ? ` 이 중 내 PR은 ${mine}건입니다.` : ''}`,
      action: snapshot.viewer && {
        label: mineBox.checked ? '전체 보기' : '내 PR만 보기',
        onClick: () => { mineBox.checked = !mineBox.checked; saveStore('mine-filter', mineBox.checked); render(); },
      },
    },
    {
      label: '실행 중인 작업', value: `${num(running)}개`,
      text: `러너를 배정받아 지금 돌고 있는 작업입니다.${capacity ? ` 러너 최대 ${num(capacity)}대의 ${Math.round((running / capacity) * 100)}%를 쓰고 있습니다.` : ''}`,
    },
    {
      label: '러너 대기 작업', value: `${num(waiting)}개`, tone: waiting ? 'is-waiting' : '',
      text: waiting
        ? `아직 실행되지 않은 작업입니다. 러너가 비면 시작합니다. CI ${waitingCis}건에 속해 있습니다.`
        : '러너를 기다리는 작업이 없습니다.',
    },
  ]);
}

function poolStatus(p) {
  if (p.capacity <= 0) return ['설정 없음', '최대 러너 수를 알 수 없습니다.', 'is-failed'];
  if (p.running > p.capacity) return ['설정 초과', '실행 중인 작업이 최대 러너 수보다 많습니다.', 'is-failed'];
  if (p.condition.reason === 'stalled') return ['점검 필요', `${unknownReasons.stalled}. 러너 장애이거나 다른 저장소가 러너를 쓰고 있을 수 있습니다.`, 'is-failed'];
  if (p.waiting > 0) return ['대기 발생', `작업 ${num(p.waiting)}개가 러너를 기다립니다.`, 'is-waiting'];
  if (p.running / p.capacity >= 0.8) return ['거의 다 참', '아직 기다리는 작업은 없습니다.', ''];
  return ['여유', '기다리는 작업이 없습니다.', ''];
}

function togglePoolFilter(pool, category, label) {
  poolFilter = poolFilter?.pool === pool && poolFilter.category === category ? null : {pool, category, label};
  render();
}

function filterButton(parent, text, pool, category, label) {
  const b = button(parent, text, 'link-btn', () => togglePoolFilter(pool, category, label));
  b.setAttribute('aria-pressed', String(poolFilter?.pool === pool && poolFilter.category === category));
}

function countCell(tr, value, cls = '') { add(tr, 'td', num(value), `num ${value ? cls : 'is-zero'}`); }

function renderPools() {
  const table = $('pools');
  for (const old of table.querySelectorAll('tbody')) old.remove();
  for (const p of snapshot.pools) {
    const body = add(table, 'tbody', null, 'pool');
    const name = poolNames[p.name] || p.name;
    const tr = add(body, 'tr', null, 'pool-row');
    const th = add(tr, 'th');
    th.scope = 'row';
    filterButton(th, name, p.name, null, name);
    add(th, 'code', p.label);
    countCell(tr, p.running);
    countCell(tr, p.waiting, 'is-waiting');
    add(tr, 'td', p.capacity ? num(p.capacity) : '미확인', 'num');
    add(tr, 'td', p.capacity ? `${Math.round((p.running / p.capacity) * 100)}%` : '-', 'num');
    const [label, help, tone] = poolStatus(p);
    const status = add(tr, 'td', null, 'pool-status');
    status.rowSpan = 1 + p.breakdown.length;
    add(status, 'div', label, `state ${tone}`);
    add(status, 'div', help, 'sub');
    for (const cat of p.breakdown) {
      const row = add(body, 'tr', null, 'pool-cat');
      const cell = add(row, 'th');
      cell.scope = 'row';
      filterButton(cell, categoryName(cat.key), p.name, cat.key, `${name}의 ${categoryName(cat.key)}`);
      if (categoryNotes[cat.key]) add(cell, 'span', ` ${categoryNotes[cat.key]}`, 'sub');
      countCell(row, cat.running);
      countCell(row, cat.waiting, 'is-waiting');
      add(row, 'td');
      add(row, 'td');
    }
  }
  $('capacity-note').textContent = capacitySourceText(snapshot.capacity_info);
}

function cell(tr, label, cls) { const td = add(tr, 'td', null, cls); td.dataset.label = label; return td; }

function titleCell(tr, run) {
  const td = cell(tr, 'CI', 'run-title');
  const line = add(td, 'div');
  if (run.pr) { link(line, `#${run.pr}`, prUrl(run.pr)); line.append(' '); }
  line.append(run.title.replace(/^PR\s*#\d+\s*[·:-]?\s*/i, ''));
  const meta = [authorLabel(run), `${clock(run.run_started_at || run.created_at)} 요청`];
  if (run.attempt > 1) meta.push(`${run.attempt}번째 시도`);
  add(td, 'div', meta.join(' · '), 'sub');
  return td;
}

// "실행 중: medium 1개 / 러너 대기: shell 50개, sql 10개" so the counts can be traced to a suite.
function unfinishedText(run) {
  const byState = {running: new Map(), waiting: new Map()};
  for (const j of runnerJobs(run)) {
    const groups = byState[j.state];
    if (!groups) continue;
    const name = categoryName(j.category);
    groups.set(name, (groups.get(name) || 0) + 1);
  }
  return Object.entries(byState).filter(([, groups]) => groups.size)
    .map(([state, groups]) => `${jobStateNames[state]}: ${[...groups].map(([name, n]) => `${name} ${n}개`).join(', ')}`)
    .join(' / ');
}

function startCell(tr, run) {
  const td = cell(tr, '첫 작업 시작', 'nowrap');
  if (run.actual_start) {
    add(td, 'div', clock(run.actual_start));
    const waited = secondsBetween(run.run_started_at || run.created_at, run.actual_start);
    if (waited != null) add(td, 'div', `요청 ${span(waited)} 뒤`, 'sub');
    return;
  }
  add(td, 'div', '아직 시작 전');
  const e = run.next_start;
  add(td, 'div', !forecastBlocked && e?.kind === 'window' ? `예상 ${clockRange(e)}` : '예상 불가', 'sub');
}

function finishCell(tr, run, fifoRun) {
  const td = cell(tr, '완료 예상', 'finish');
  if (!forecastBlocked && fifoRun?.finish.kind === 'window') {
    add(td, 'div', clock(fifoRun.finish.expected), 'strong');
    add(td, 'div', clockRange(fifoRun.finish), 'sub nowrap');
    return;
  }
  const excluded = snapshot.fifo?.excluded.find(x => runKey(x) === runKey(run));
  add(td, 'div', '예상 불가');
  add(td, 'div', forecastBlocked || excluded?.reason || reasonText(fifoRun?.finish), 'sub');
}

function jobTimeText(e) {
  if (!e) return '-';
  return !forecastBlocked && e.kind === 'window' ? `예상 ${clockRange(e)}` : '예상 불가';
}

function buildJobsTable(run) {
  const wrap = node('div', null, 'jobs');
  const table = add(wrap, 'table');
  const head = add(add(table, 'thead'), 'tr');
  for (const h of ['작업', '상태', '러너 풀', '시작', '완료', '앞선 대기 작업']) add(head, 'th', h);
  const body = add(table, 'tbody');
  const reasons = new Set();
  for (const j of run.jobs) {
    const tr = add(body, 'tr');
    const failed = FAIL_CONCLUSIONS.has(j.conclusion);
    add(tr, 'td', j.name || '-');
    add(tr, 'td', failed ? conclusionNames[j.conclusion] : jobStateNames[j.state], failed ? 'is-failed' : `is-${j.state}`);
    add(tr, 'td', poolNames[j.pool] || j.pool);
    const started = j.state === 'running' || j.state === 'done';
    add(tr, 'td', started ? clock(j.started_at) : j.state === 'waiting' ? jobTimeText(j.estimate) : '-');
    const unfinished = j.state === 'running' || j.state === 'waiting';
    add(tr, 'td', j.state === 'done' ? clock(j.completed_at) : unfinished ? jobTimeText(j.finish || {}) : '-');
    add(tr, 'td', j.ahead == null ? '-' : `${num(j.ahead)}개`);
    if (j.state === 'waiting' && j.estimate.kind === 'unknown') reasons.add(reasonText(j.estimate));
  }
  if (forecastBlocked) add(wrap, 'p', `작업별 예상 불가: ${forecastBlocked}`, 'sub');
  else if (reasons.size) add(wrap, 'p', `작업별 예상 불가: ${[...reasons].join(', ')}.`, 'sub');
  return wrap;
}

// Pools queue separately, so a position only makes sense within one pool. Report the pool where
// this CI has the most jobs waiting.
function jobsAhead(run) {
  const pools = new Map();
  for (const j of run.jobs) {
    if (j.state !== 'waiting' || j.ahead == null) continue;
    const p = pools.get(j.pool) || {waiting: 0, ahead: Infinity};
    pools.set(j.pool, {waiting: p.waiting + 1, ahead: Math.min(p.ahead, j.ahead)});
  }
  return [...pools.values()].sort((a, b) => b.waiting - a.waiting)[0]?.ahead;
}

// Appends the "작업 보기" cell and the row it opens.
function detailCell(tr, run, columns) {
  const key = runKey(run);
  const td = cell(tr, '상세', 'run-actions');
  const toggle = button(td, '', 'link-btn', () => {
    if (openRuns.has(key)) openRuns.delete(key);
    else openRuns.add(key);
    sync();
  });
  link(td, 'GitHub', runUrl(run));
  let detail = null;
  function sync() {
    const open = openRuns.has(key);
    toggle.textContent = open ? '작업 닫기' : '작업 보기';
    toggle.setAttribute('aria-expanded', String(open));
    if (open && !detail) {
      detail = node('tr', null, 'run-detail');
      const box = add(detail, 'td');
      box.colSpan = columns;
      box.append(buildJobsTable(run));
      tr.after(detail);
    } else if (!open && detail) {
      detail.remove();
      detail = null;
    }
  }
  return sync;
}

function activeRow(body, run, fifoRun) {
  const tr = add(body, 'tr', null, 'run');
  cell(tr, '요청 순번', 'num').textContent = fifoRun?.rank ?? '-';
  const title = titleCell(tr, run);
  const pending = unfinishedText(run);
  if (pending) add(title, 'div', pending, 'sub');

  const state = ciStates[ciState(run)];
  const status = cell(tr, '상태', 'nowrap');
  add(status, 'div', state.label, `state ${state.tone}`);
  if (fifoRun) add(status, 'div', stageName(fifoRun.stage), 'sub');
  if (!run.jobs_complete) add(status, 'div', '작업 목록 일부 누락', 'sub');

  const counts = jobCounts(run);
  const done = cell(tr, '완료', 'num');
  add(done, 'div', num(counts.done));
  if (counts.failed) add(done, 'div', `실패 ${counts.failed}`, 'sub is-failed');
  cell(tr, '실행 중', 'num').textContent = num(counts.running);
  const waiting = cell(tr, '러너 대기', 'num');
  add(waiting, 'div', num(counts.waiting), counts.waiting ? 'is-waiting' : '');
  const ahead = jobsAhead(run);
  if (ahead != null) add(waiting, 'div', `앞에 ${num(ahead)}개`, 'sub nowrap');

  startCell(tr, run);
  finishCell(tr, run, fifoRun);
  detailCell(tr, run, activeColumns)();
}

function recentRow(body, run) {
  const tr = add(body, 'tr', null, 'run');
  titleCell(tr, run);
  const failed = FAIL_CONCLUSIONS.has(run.conclusion);
  cell(tr, '결과', `nowrap ${failed ? 'is-failed' : ''}`).textContent = conclusionNames[run.conclusion] || '결과 미확인';
  cell(tr, '첫 작업 시작', 'nowrap').textContent = clock(run.actual_start);
  const end = run.jobs.map(j => j.completed_at).filter(Boolean).sort().at(-1);
  cell(tr, '완료', 'nowrap').textContent = clock(end);
  cell(tr, '소요 시간', 'nowrap').textContent = span(secondsBetween(run.run_started_at || run.created_at, end));
  const names = runnerJobs(run).filter(j => FAIL_CONCLUSIONS.has(j.conclusion)).map(j => j.name);
  cell(tr, '실패한 작업', 'failed-jobs').textContent = failedSummary(names) || '-';
  detailCell(tr, run, recentColumns)();
}

function renderList(table, list, columns, emptyText, addRow) {
  for (const old of table.querySelectorAll('tbody')) old.remove();
  if (!list.length) {
    add(add(add(table, 'tbody'), 'tr'), 'td', emptyText, 'empty').colSpan = columns;
    return;
  }
  if (!$('group-by-author').checked) {
    const body = add(table, 'tbody');
    for (const run of list) addRow(body, run);
    return;
  }
  const groups = new Map();
  for (const run of list) {
    const key = authorLabel(run).toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  for (const runs of groups.values()) {
    const body = add(table, 'tbody');
    const th = add(add(body, 'tr', null, 'group-row'), 'th', `${authorLabel(runs[0])} · ${runs.length}건`);
    th.colSpan = columns;
    th.scope = 'rowgroup';
    for (const run of runs) addRow(body, run);
  }
}

function renderPoolFilter() {
  const box = $('active-filters');
  box.replaceChildren();
  box.hidden = !poolFilter;
  if (!poolFilter) return;
  add(box, 'span', `${poolFilter.label} 작업이 남아 있는 CI만 표시합니다.`);
  button(box, '해제', 'link-btn', () => { poolFilter = null; render(); });
}

function renderRuns() {
  renderPoolFilter();
  const pr = $('pr-filter').value.trim().replace(/^#/, '');
  const author = $('author-filter').value.trim().toLowerCase();
  const mine = $('mine-filter').checked;
  const fifo = new Map((snapshot.fifo?.runs || []).map(r => [runKey(r), r]));
  const rank = r => fifo.get(runKey(r))?.rank ?? Infinity;
  const newest = (a, b) => (b.created_at || '').localeCompare(a.created_at || '');

  const matches = snapshot.runs.filter(run =>
    (!pr || String(run.pr || '').includes(pr)) &&
    (!author || (run.author || '').toLowerCase().includes(author)) &&
    (!mine || isMine(run)));
  const usesPool = run => runnerJobs(run).some(j => j.pool === poolFilter.pool &&
    (!poolFilter.category || j.category === poolFilter.category) && (j.state === 'running' || j.state === 'waiting'));
  const active = matches.filter(r => r.status !== 'completed' && (!poolFilter || usesPool(r)));
  const recent = matches.filter(r => r.status === 'completed').sort(newest);
  active.sort($('run-sort').value === 'rank' ? (a, b) => (rank(a) - rank(b)) || newest(a, b) : newest);

  const empty = mine && !snapshot.viewer ? '현재 사용자를 확인할 수 없습니다.' : '조건에 맞는 CI가 없습니다.';
  renderList($('active'), active, activeColumns, empty, (body, run) => activeRow(body, run, fifo.get(runKey(run))));
  renderList($('recent'), showAllRecent ? recent : recent.slice(0, recentLimit), recentColumns, empty, recentRow);
  $('recent-more').hidden = showAllRecent || recent.length <= recentLimit;
  $('recent-more').textContent = `나머지 ${recent.length - recentLimit}건 보기`;
  $('active-count').textContent = `${active.length}건`;
  $('recent-count').textContent = `${recent.length}건`;
}

function render() {
  if (!snapshot) return;
  renderOverview();
  renderPools();
  renderRuns();
}

function intervalText(seconds) {
  return seconds % 60 === 0 ? `${seconds / 60}분마다 자동 갱신합니다.` : `${seconds}초마다 자동 갱신합니다.`;
}

startPolling({
  url: '/api/snapshot',
  refreshUrl: '/api/refresh',
  onPayload(payload, alerts) {
    if (payload.refresh?.interval_seconds) $('poll-cadence').textContent = intervalText(payload.refresh.interval_seconds);
    if (!payload.snapshot) return false;
    snapshot = payload.snapshot;
    showSnapshotStatus(payload, alerts);
    // Rebuilding the tables resets scroll and focus, so skip it while nothing changed.
    const key = JSON.stringify([snapshot.observed_at, snapshot.source, snapshot.coverage, forecastBlocked]);
    if (key !== lastRenderedKey) {
      lastRenderedKey = key;
      render();
    }
    return true;
  },
});
