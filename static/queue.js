'use strict';
const columns = [
  {key: 'rank', label: '요청 순번', cls: 'num', sort: r => r.rank},
  {key: 'ci', label: 'CI 번호', sort: r => r.run_number ?? r.id},
  {key: 'cbrd', label: 'CBRD', sort: r => r.cbrd || ''},
  {key: 'pr', label: 'PR', sort: r => r.pr ?? 0},
  {key: 'title', label: '제목', sort: r => cleanTitle(r.title)},
  {key: 'state', label: '상태', sort: r => Object.keys(ciStates).indexOf(stateOf(r))},
  {key: 'progress', label: '완료한 작업', cls: 'num', sort: r => progressOf(r).done / Math.max(1, progressOf(r).total)},
  {key: 'triggered', label: '요청 시각', sort: r => r.triggered_at || ''},
  {key: 'shard', label: '테스트 시작', sort: r => at(r.shard_start) || '~'},
  {key: 'finish', label: '완료 예상', sort: r => at(r.finish) || '~'},
  {key: 'left', label: '남은 시간', sort: r => at(r.finish) || '~'},
];

let snapshot = null;
let runsByKey = new Map();
const sort = {key: loadStore('queue-sort') || 'finish', asc: loadStore('queue-asc') !== 'false'};
let stateFilter = loadStore('queue-stage') || 'all';
if (!(stateFilter in ciStates)) stateFilter = 'all';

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

const stateButtons = document.querySelectorAll('#queue-stage-filter button');
for (const btn of stateButtons) {
  btn.addEventListener('click', () => {
    stateFilter = btn.dataset.state;
    saveStore('queue-stage', stateFilter);
    render();
  });
}

function cleanTitle(title) { return (title || '').replace(/^PR\s*#\d+\s*[·:-]?\s*/i, '').replace(/^\[CBRD-\d+\]\s*/i, ''); }
function at(e) { return e?.kind === 'window' ? e.expected : e?.kind === 'observed' ? e.at : null; }
function stateOf(r) { return ciState(runsByKey.get(runKey(r))); }
// Counts created jobs like the / page does. Before plan finishes the total is the forecast's assumption.
function progressOf(r) {
  const c = jobCounts(runsByKey.get(runKey(r)));
  return {done: c.done, total: r.assumed_shape ? r.jobs_total : c.done + c.running + c.waiting + c.unknown};
}
function hasForecast(e) { return !forecastBlocked && e?.kind === 'window'; }

function renderOverview(fifo) {
  const runs = fifo.runs;
  const mine = runs.filter(r => r.mine).sort((a, b) => a.rank - b.rank);
  const countState = (list, state) => list.filter(r => stateOf(r) === state).length;
  const stateText = list => `실행 중 ${countState(list, 'running')}건, 다음 작업 대기 ${countState(list, 'between')}건, 시작 전 ${countState(list, 'before')}건입니다.`;
  const lastEnd = mine.map(r => r.finish).filter(hasForecast).map(e => e.expected).sort().at(-1);
  const blocked = forecastBlocked || (fifo.condition.kind === 'unknown' ? reasonText(fifo.condition) : null);

  const finish = {label: '내 CI 완료 예상', value: '-', text: '진행 중인 내 CI가 없습니다.'};
  if (mine.length && blocked) Object.assign(finish, {value: '예상 불가', text: `${blocked}.`});
  else if (lastEnd) Object.assign(finish, {value: clock(lastEnd), text: `${mine.length > 1 ? '내 CI가 모두' : '내 CI가'} 끝날 것으로 예상하는 시각입니다. 남은 시간: ${remaining(lastEnd)}.`});

  renderSummary($('queue-overview'), [
    {label: '진행 중인 내 CI', value: `${mine.length}건`, text: mine.length ? `${stateText(mine)} 요청 순번은 전체 ${runs.length}건 중 ${mine.map(r => `${r.rank}번`).join(', ')}입니다.` : '아직 끝나지 않은 내 CI가 없습니다.'},
    finish,
    {label: '전체 진행 중인 CI', value: `${runs.length}건`, text: stateText(runs)},
  ]);
}

function forecastCell(td, e) {
  if (hasForecast(e)) {
    add(td, 'div', clock(e.expected));
    if (e.earliest !== e.latest) add(td, 'div', clockRange(e), 'sub');
  } else {
    add(td, 'div', '예상 불가');
    add(td, 'div', forecastBlocked || reasonText(e), 'sub wraps');
  }
}

function shardCell(td, e) {
  if (e?.kind === 'observed') {
    add(td, 'div', clock(e.at));
    add(td, 'div', '시작됨', 'sub');
  } else if (hasForecast(e)) {
    add(td, 'div', '아직 시작 전');
    add(td, 'div', `예상 ${clock(e.expected)}`, 'sub');
  } else {
    forecastCell(td, e);
  }
}

function row(r, showMine) {
  const tr = node('tr', null, r.mine && showMine ? 'is-mine' : '');
  add(tr, 'td', String(r.rank), 'num rank');
  const ci = add(tr, 'td', null, 'nowrap');
  link(ci, r.run_number ? `#${r.run_number}` : String(r.id), runUrl(r));
  if (r.attempt > 1) add(ci, 'div', `${r.attempt}번째 시도`, 'sub');
  const cbrd = add(tr, 'td', null, 'nowrap');
  if (r.cbrd) link(cbrd, r.cbrd, `https://jira.cubrid.org/browse/${r.cbrd}`);
  else cbrd.textContent = '-';
  const pr = add(tr, 'td');
  if (r.pr) link(pr, `#${r.pr}`, prUrl(r.pr));
  else pr.textContent = '-';
  const title = add(tr, 'td', null, 'title');
  add(title, 'div', cleanTitle(r.title));
  if (r.develop_push || !r.mine || showMine) add(title, 'div', authorLabel(r), 'sub');

  const state = ciStates[stateOf(r)];
  const stateCell = add(tr, 'td', null, 'nowrap');
  add(stateCell, 'div', state.label, `state ${state.tone}`);
  add(stateCell, 'div', stageName(r.stage), 'sub');
  const progress = add(tr, 'td', null, 'num nowrap');
  const {done, total} = progressOf(r);
  add(progress, 'div', `${done} / ${total}`);
  if (r.assumed_shape) add(progress, 'div', '전체 수는 추정', 'sub');

  add(tr, 'td', clock(r.triggered_at), 'nowrap');
  shardCell(add(tr, 'td', null, 'nowrap'), r.shard_start);
  forecastCell(add(tr, 'td', null, 'nowrap finish'), r.finish);
  add(tr, 'td', hasForecast(r.finish) ? remaining(r.finish.expected) : '-', 'nowrap');
  return tr;
}

function renderNotes(fifo) {
  const caps = Object.entries(fifo.capacities).map(([pool, n]) => `${poolNames[pool]} ${n || '미확인'}`).join(', ');
  const lines = [`계산에 쓴 최대 러너 수: ${caps}. ${capacitySourceText(snapshot.capacity_info)}`];
  if (fifo.runs.some(r => r.assumed_shape)) lines.push(`"전체 수는 추정"인 CI는 plan이 끝나지 않아 테스트 작업이 아직 만들어지지 않았습니다. 최근 완료된 CI의 가장 흔한 구성인 작업 ${fifo.template_jobs}개로 계산합니다.`);
  if (fifo.fallback_groups.length) lines.push(`최근 14일 기록이 부족해 다른 풀의 기록이나 기본값으로 계산한 작업: ${fifo.fallback_groups.join(', ')}`);
  for (const ex of fifo.excluded) lines.push(`계산에서 제외: ${ex.pr ? `PR #${ex.pr}, ` : ''}실행 ID ${ex.id}. ${ex.reason}`);
  const notes = $('queue-notes');
  notes.replaceChildren();
  for (const line of lines) if (line) add(notes, 'div', line);
}

function render() {
  if (!snapshot) return;
  for (const btn of stateButtons) btn.setAttribute('aria-pressed', String(btn.dataset.state === stateFilter));
  renderSortHead($('queue-head'), columns, sort, key => {
    sort.asc = sort.key === key ? !sort.asc : true;
    sort.key = key;
    saveStore('queue-sort', key);
    saveStore('queue-asc', sort.asc);
    render();
  });
  const fifo = snapshot.fifo;
  renderOverview(fifo);

  const mineOnly = $('queue-mine').checked;
  const pr = $('queue-pr').value.trim().replace(/^#/, '');
  const col = columns.find(c => c.key === sort.key) || columns.find(c => c.key === 'finish');
  const list = fifo.runs
    .filter(r => (!mineOnly || r.mine) && (!pr || String(r.pr || '').includes(pr)) && (stateFilter === 'all' || stateOf(r) === stateFilter))
    .sort((a, b) => {
      const x = col.sort(a), y = col.sort(b);
      const c = x < y ? -1 : x > y ? 1 : a.rank - b.rank;
      return sort.asc ? c : -c;
    });

  const body = $('queue-body');
  body.replaceChildren(...list.map(r => row(r, !mineOnly)));
  if (!list.length) {
    const msg = mineOnly && !snapshot.viewer ? '현재 사용자를 확인할 수 없습니다.' : '조건에 맞는 진행 중인 CI가 없습니다.';
    add(add(body, 'tr'), 'td', msg, 'empty').colSpan = columns.length;
  }
  $('count').textContent = `전체 ${fifo.runs.length}건 중 ${list.length}건 표시`;
  renderNotes(fifo);
}

startPolling({
  url: '/api/snapshot',
  refreshUrl: '/api/refresh',
  onPayload(payload, alerts) {
    if (!payload.snapshot) return false;
    snapshot = payload.snapshot;
    runsByKey = new Map(snapshot.runs.map(r => [runKey(r), r]));
    showSnapshotStatus(payload, alerts);
    render();
    return true;
  },
});
setInterval(render, 60000);
