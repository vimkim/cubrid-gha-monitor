'use strict';
const prStates = {open: '열림', draft: '초안', merged: '머지됨', closed: '닫힘'};
const resultOrder = {failure: 0, timed_out: 0, startup_failure: 0, cancelled: 1, success: 2};
const columns = [
  {key: 'pr', label: 'PR', sort: p => p.pr},
  {key: 'cbrd', label: 'CBRD', sort: p => p.cbrd || ''},
  {key: 'title', label: '제목', sort: p => p.title || ''},
  {key: 'result', label: '마지막 CI 결과', sort: p => resultOrder[p.last.conclusion] ?? 1},
  {key: 'completed', label: '완료 시각', sort: p => p.last.completed_at || ''},
  {key: 'duration', label: '소요 시간', sort: p => duration(p.last) ?? -1},
  {key: 'runs', label: '기간 안의 모든 CI', sort: p => p.visible.length},
];

let data = null;
let days = Number(loadStore('history-days')) || 1;
const sort = {key: loadStore('history-sort') || 'completed', asc: loadStore('history-asc') === 'true'};

for (const id of ['history-cancelled', 'history-failed-only', 'history-pr']) {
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

const dayButtons = document.querySelectorAll('.seg button');
for (const btn of dayButtons) {
  btn.addEventListener('click', () => {
    days = Number(btn.dataset.days);
    saveStore('history-days', days);
    render();
  });
}

function duration(r) { return secondsBetween(r.triggered_at, r.completed_at); }
function resultName(c) { return conclusionNames[c] || c || '결과 미확인'; }
function resultTone(c) { return FAIL_CONCLUSIONS.has(c) ? 'is-failed' : c === 'success' ? 'is-success' : ''; }

function visiblePrs() {
  const since = Date.now() - days * 86400000;
  const withCancelled = $('history-cancelled').checked;
  const failedOnly = $('history-failed-only').checked;
  const pr = $('history-pr').value.trim().replace(/^#/, '');
  const out = [];
  for (const p of data.prs) {
    if (pr && !String(p.pr).includes(pr)) continue;
    const visible = p.runs.filter(r => Date.parse(r.completed_at) >= since && (withCancelled || r.conclusion !== 'cancelled'));
    if (!visible.length) continue;
    const last = visible.at(-1);
    if (failedOnly && !FAIL_CONCLUSIONS.has(last.conclusion)) continue;
    out.push({...p, visible, last});
  }
  return out;
}

function failedLine(parent, r) {
  if (!FAIL_CONCLUSIONS.has(r.conclusion)) return;
  if (r.failed_jobs == null) add(parent, 'div', '실패한 작업 목록을 읽지 못했습니다', 'sub is-failed');
  else if (r.failed_jobs.length) add(parent, 'div', `실패한 작업: ${failedSummary(r.failed_jobs)}`, 'sub is-failed');
}

function row(p) {
  const tr = node('tr');
  const pr = add(tr, 'td', null, 'nowrap');
  link(pr, `#${p.pr}`, prUrl(p.pr));
  if (p.state) add(pr, 'div', prStates[p.state] || p.state, 'sub');
  const cbrd = add(tr, 'td', null, 'nowrap');
  if (p.cbrd) link(cbrd, p.cbrd, `https://jira.cubrid.org/browse/${p.cbrd}`);
  else cbrd.textContent = '-';
  const title = add(tr, 'td', null, 'title');
  add(title, 'div', (p.title || '').replace(/^\[CBRD-\d+\]\s*/i, ''));
  failedLine(title, p.last);
  add(tr, 'td', resultName(p.last.conclusion), `nowrap state ${resultTone(p.last.conclusion)}`);
  const done = add(tr, 'td', null, 'nowrap');
  add(done, 'div', clock(p.last.completed_at));
  add(done, 'div', `CI #${p.last.run_number ?? p.last.id}${p.last.attempt > 1 ? `, ${p.last.attempt}번째 시도` : ''}`, 'sub');
  add(tr, 'td', span(duration(p.last)), 'nowrap');
  const list = add(add(tr, 'td'), 'ul', null, 'run-results');
  for (const r of p.visible) {
    link(add(list, 'li'), `${clock(r.completed_at)} ${resultName(r.conclusion)}`, runUrl(r), resultTone(r.conclusion));
  }
  return tr;
}

function renderOverview(list) {
  const runs = list.flatMap(p => p.visible);
  const ok = runs.filter(r => r.conclusion === 'success').length;
  const failed = runs.filter(r => FAIL_CONCLUSIONS.has(r.conclusion)).length;
  const other = runs.length - ok - failed;
  const failedPrs = list.filter(p => FAIL_CONCLUSIONS.has(p.last.conclusion)).length;
  renderSummary($('history-overview'), [
    {label: '완료된 CI', value: `${runs.length}건`, text: `최근 ${days}일 동안 끝난 내 CI입니다. PR ${list.length}개에서 성공 ${ok}건, 실패 ${failed}건${other ? `, 취소 ${other}건` : ''}입니다.`},
    {label: '마지막 CI가 실패한 PR', value: `${failedPrs}개`, tone: failedPrs ? 'is-failed' : '', text: failedPrs ? '가장 최근에 끝난 CI가 실패로 남아 있는 PR입니다.' : '모든 PR의 마지막 CI가 실패 없이 끝났습니다.'},
  ]);
}

function render() {
  if (!data) return;
  for (const btn of dayButtons) btn.setAttribute('aria-pressed', String(Number(btn.dataset.days) === days));
  renderSortHead($('history-head'), columns, sort, key => {
    sort.asc = sort.key === key ? !sort.asc : key !== 'completed';
    sort.key = key;
    saveStore('history-sort', key);
    saveStore('history-asc', sort.asc);
    render();
  });
  const col = columns.find(c => c.key === sort.key) || columns.find(c => c.key === 'completed');
  const list = visiblePrs().sort((a, b) => {
    const x = col.sort(a), y = col.sort(b);
    const c = x < y ? -1 : x > y ? 1 : a.pr - b.pr;
    return sort.asc ? c : -c;
  });
  const body = $('history-body');
  body.replaceChildren(...list.map(row));
  if (!list.length) add(add(body, 'tr'), 'td', `최근 ${days}일 동안 조건에 맞는 완료된 CI가 없습니다.`, 'empty').colSpan = columns.length;
  $('count').textContent = `PR ${list.length}개`;
  renderOverview(list);

  const notes = $('history-notes');
  notes.replaceChildren();
  add(notes, 'div', `@${data.viewer} 계정이 작성한 PR만 표시합니다.`);
  for (const w of data.warnings || []) add(notes, 'div', `수집 주의: ${w}`);
}

startPolling({
  url: '/api/history',
  refreshUrl: '/api/history/refresh',
  onPayload(payload, alerts) {
    if (!payload.history) {
      if (payload.loading) $('freshness').textContent = '최근 5일의 CI를 수집하는 중';
      return false;
    }
    data = payload.history;
    $('freshness').textContent = `${clock(data.observed_at)} 기준 (${age(data.observed_at)})`;
    if (data.source === 'demo') add(alerts, 'div', '예시 데이터입니다. 실제 GitHub 데이터가 아닙니다.', 'alert');
    if (payload.error) add(alerts, 'div', `갱신에 실패해 이전 데이터를 표시합니다. (${payload.error})`, 'alert');
    if (!data.complete) add(alerts, 'div', '일부 CI를 수집하지 못했을 수 있습니다. 표 아래의 수집 주의를 확인하세요.', 'alert');
    render();
    return true;
  },
});
setInterval(render, 60000);
