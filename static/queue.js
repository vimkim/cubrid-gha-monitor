'use strict';
const $ = id => document.getElementById(id);
const columns = [
  {key: 'rank', label: '순번', sort: r => r.rank},
  {key: 'ci', label: 'CI', sort: r => r.run_number ?? r.id},
  {key: 'cbrd', label: 'CBRD', sort: r => r.cbrd || ''},
  {key: 'pr', label: 'PR', sort: r => r.pr ?? 0},
  {key: 'title', label: '제목', sort: r => cleanTitle(r.title)},
  {key: 'stage', label: '단계 / 진행', sort: r => r.jobs_done / Math.max(1, r.jobs_total)},
  {key: 'triggered', label: '트리거', sort: r => r.triggered_at || ''},
  {key: 'shard', label: '테스트 시작', sort: r => at(r.shard_start) || '~'},
  {key: 'finish', label: '예상 종료', sort: r => at(r.finish) || '~'},
  {key: 'left', label: '남은 시간', sort: r => at(r.finish) || '~'},
];
let snapshot = null, estimateUnavailable = null, refreshTimer = null;
let sortKey = localStorage.getItem('queue-sort') || 'finish';
let sortAsc = localStorage.getItem('queue-asc') !== 'false';

for (const id of ['queue-mine', 'queue-pr']) {
  const el = $(id), saved = localStorage.getItem(id);
  if (saved != null) { if (el.type === 'checkbox') el.checked = saved === 'true'; else el.value = saved; }
  el.addEventListener('input', () => { localStorage.setItem(id, el.type === 'checkbox' ? el.checked : el.value); render(); });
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
function age(value) { const n = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000)); return n < 60 ? `${n}초 전` : n < 3600 ? `${Math.floor(n/60)}분 전` : `${Math.floor(n/3600)}시간 전`; }
function timeCell(td, e, observedLabel) {
  if (e?.kind === 'observed') { add(td, 'div', e.at ? clock(e.at) : '시작됨', 'q-main'); add(td, 'div', observedLabel, 'q-sub'); return; }
  if (e?.kind !== 'window' || estimateUnavailable) { add(td, 'div', estimateUnavailable || e?.text || '예상 불가', 'q-unknown'); return; }
  add(td, 'div', clock(e.expected), 'q-main');
  if (e.earliest !== e.latest) add(td, 'div', `${clock(e.earliest)} ~ ${clock(e.latest)}`, 'q-sub');
}

function renderHead() {
  const head = $('queue-head'); head.replaceChildren();
  for (const col of columns) {
    const th = add(head, 'th');
    const btn = add(th, 'button', col.label + (sortKey === col.key ? (sortAsc ? ' ▲' : ' ▼') : ''), 'q-sort');
    btn.type = 'button';
    th.setAttribute('aria-sort', sortKey === col.key ? (sortAsc ? 'ascending' : 'descending') : 'none');
    btn.addEventListener('click', () => {
      if (sortKey === col.key) sortAsc = !sortAsc; else { sortKey = col.key; sortAsc = true; }
      localStorage.setItem('queue-sort', sortKey); localStorage.setItem('queue-asc', sortAsc);
      render();
    });
  }
}

function row(r, showMine) {
  const tr = node('tr', null, r.mine && showMine ? 'q-mine' : '');
  add(tr, 'td', String(r.rank), 'q-rank');
  const ci = add(tr, 'td');
  link(ci, r.run_number ? `#${r.run_number}` : String(r.id), `https://github.com/CUBRID/cubrid/actions/runs/${r.id}/attempts/${r.attempt}`);
  if (r.attempt > 1) add(ci, 'div', `시도 ${r.attempt}`, 'q-sub');
  const cbrd = add(tr, 'td', null, 'q-nowrap');
  if (r.cbrd) link(cbrd, r.cbrd, `https://jira.cubrid.org/browse/${r.cbrd}`); else cbrd.textContent = '-';
  const pr = add(tr, 'td');
  if (r.pr) link(pr, `#${r.pr}`, `https://github.com/CUBRID/cubrid/pull/${r.pr}`); else pr.textContent = '-';
  const title = add(tr, 'td', null, 'q-title');
  add(title, 'div', cleanTitle(r.title));
  if (r.develop_push) add(title, 'div', 'develop 푸시', 'q-sub');
  else if (!r.mine || showMine) add(title, 'div', r.author ? `@${r.author}` : '작성자 미확인', 'q-sub');
  const stage = add(tr, 'td');
  add(stage, 'div', r.stage, 'q-main');
  const bar = add(stage, 'div', null, 'q-bar');
  add(bar, 'span').style.width = `${Math.round((r.jobs_done / Math.max(1, r.jobs_total)) * 100)}%`;
  add(stage, 'div', `${r.jobs_done}/${r.jobs_total}${r.jobs_running ? ` · 실행 ${r.jobs_running}` : ''}${r.assumed_shape ? ' · 구성 가정' : ''}`, 'q-sub');
  add(tr, 'td', clock(r.triggered_at), 'q-nowrap');
  timeCell(add(tr, 'td', null, 'q-nowrap'), r.shard_start, '실제');
  timeCell(add(tr, 'td', null, 'q-nowrap q-finish'), r.finish);
  const left = add(tr, 'td', null, 'q-nowrap');
  if (r.finish?.kind === 'window' && !estimateUnavailable) {
    add(left, 'div', span((new Date(r.finish.expected) - Date.now()) / 1000), 'q-main');
  } else add(left, 'div', '-', 'q-unknown');
  return tr;
}

function render() {
  if (!snapshot) return;
  renderHead();
  const fifo = snapshot.fifo;
  const body = $('queue-body'); body.replaceChildren();
  if (!fifo) { add(add(body, 'tr'), 'td', '이 서버 버전은 FIFO 예상을 제공하지 않습니다.', 'q-empty').colSpan = columns.length; return; }
  const mineOnly = $('queue-mine').checked, prQuery = $('queue-pr').value.trim().replace(/^#/, '');
  const col = columns.find(c => c.key === sortKey) || columns[8];
  const list = fifo.runs
    .filter(r => (!mineOnly || r.mine) && (!prQuery || String(r.pr || '').includes(prQuery)))
    .sort((a, b) => { const x = col.sort(a), y = col.sort(b); const c = x < y ? -1 : x > y ? 1 : a.rank - b.rank; return sortAsc ? c : -c; });
  for (const r of list) body.append(row(r, !mineOnly));
  if (!list.length) {
    const msg = mineOnly && !snapshot.viewer ? '현재 사용자를 확인할 수 없습니다.' : mineOnly ? '대기 또는 진행 중인 내 CI가 없습니다.' : '조건에 맞는 실행이 없습니다.';
    add(add(body, 'tr'), 'td', msg, 'q-empty').colSpan = columns.length;
  }
  $('count').textContent = `${list.length}건 / 전체 ${fifo.runs.length}건`;

  const summary = $('summary'); summary.replaceChildren();
  const mine = fifo.runs.filter(r => r.mine);
  const ends = mine.map(r => r.finish).filter(e => e?.kind === 'window').map(e => e.expected).sort();
  if (estimateUnavailable || fifo.condition.kind === 'unknown') add(summary, 'span', `예상 불가 · ${estimateUnavailable || fifo.condition.text}`);
  else if (ends.length) add(summary, 'span', `내 CI ${mine.length}건 · 마지막 예상 종료 ${clock(ends[ends.length - 1])}`);
  else add(summary, 'span', `내 CI ${mine.length}건`);
  add(summary, 'small', `설정 용량 build ${fifo.capacities.build} · general ${fifo.capacities.general} · light ${fifo.capacities.light}`);

  const notes = $('queue-notes'); notes.replaceChildren();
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
    const response = await fetch('/api/snapshot', {cache: 'no-store'}); if (!response.ok) throw Error(`HTTP ${response.status}`);
    const data = await response.json();
    loading = Boolean(data.loading);
    const btn = $('refresh-now'); btn.disabled = loading; btn.textContent = loading ? '갱신 중...' : '지금 갱신';
    const alerts = $('alerts'); alerts.replaceChildren();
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
    } else if (data.error) { $('freshness').textContent = '데이터 수집 실패'; add(alerts, 'div', `GitHub 데이터를 읽지 못했습니다: ${data.error}`, 'alert'); }
  } catch (e) { $('freshness').textContent = '연결 오류'; $('alerts').replaceChildren(node('div', `서버 연결 실패: ${e.message}`, 'alert')); }
  refreshTimer = setTimeout(refresh, loading ? 2000 : snapshot ? 15000 : 1500);
}
$('refresh-now').addEventListener('click', async () => {
  $('refresh-now').disabled = true;
  try { await fetch('/api/refresh', {method: 'POST'}); } catch (_) {}
  refresh();
});
setInterval(() => { if (snapshot) render(); }, 60000);
refresh();
