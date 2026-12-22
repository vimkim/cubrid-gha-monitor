'use strict';
const $ = id => document.getElementById(id);
const runControls = ['pr-filter', 'author-filter', 'mine-filter', 'group-by-author', 'run-sort'];
const developPushLabel = 'develop 푸시';
const poolNames = {build: '빌드', general: '일반', light: '라이트'};
const poolRoles = {
  build: 'Release · Debug 컴파일',
  general: 'shell · sql · sql_by_cci 본 테스트',
  light: 'plan · medium · 결과 수집 · 재실행',
};
const categoryColors = {
  release: '#0f6e6b',
  debug: '#3e928e',
  shell: '#0c5250',
  sql: '#28857b',
  sql_by_cci: '#60aba0',
  plan: '#3b6a88',
  medium: '#24786e',
  collect: '#7aa89f',
  rerun: '#c4853b',
  other: '#8e9e9e',
};
const conditionHelp = {
  stalled: '빈 슬롯이 있는데 5분 넘게 대기 중인 작업이 있습니다. 다른 저장소 점유 또는 러너 장애일 수 있습니다.',
};

let snapshot = null;
let lastRenderedKey = null;
let estimateUnavailable = null;
let openRuns = new Set();
let openPools = new Set();
let selectedPoolFilter = null;

function loadStore(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }
function saveStore(key, val) { try { localStorage.setItem(key, val); } catch (_) {} }
function dropStore(key) { try { localStorage.removeItem(key); } catch (_) {} }

for (const id of runControls) {
  const el = $(id);
  if (!el) continue;
  const saved = loadStore(id);
  if (el.type === 'checkbox') el.checked = saved === 'true';
  else if (saved != null) el.value = saved;
  el.addEventListener('input', () => {
    saveStore(id, el.type === 'checkbox' ? el.checked : el.value);
    renderOverview();
    renderRuns();
  });
}

$('clear').addEventListener('click', () => {
  for (const id of runControls) {
    const el = $(id);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = false;
    else if (el.tagName === 'SELECT') el.value = 'recent';
    else el.value = '';
    dropStore(id);
  }
  selectedPoolFilter = null;
  if (snapshot) {
    renderOverview();
    renderPools();
  }
  renderRuns();
});

function node(tag, text, cls) { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; }
function add(parent, tag, text, cls) { const e = node(tag, text, cls); parent.append(e); return e; }
function link(parent, text, url) { const a = add(parent, 'a', text); a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; }

const seoulTime = new Intl.DateTimeFormat('ko-KR', {timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'});
function time(value) { if (!value) return '미확인'; return seoulTime.format(new Date(value)); }
function age(value) {
  const n = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  return n < 60 ? `${n}초 전` : n < 3600 ? `${Math.floor(n / 60)}분 전` : `${Math.floor(n / 3600)}시간 전`;
}
function span(seconds) {
  const m = Math.max(0, Math.round(seconds / 60));
  if (m < 1) return '곧';
  return m < 60 ? `약 ${m}분` : `약 ${Math.floor(m / 60)}시간 ${m % 60}분`;
}
function estimate(e) {
  if (!e || e.kind === 'unknown') return e?.text || '예상 불가';
  if (e.kind === 'observed') return `실제 ${time(e.at)}`;
  if (estimateUnavailable) return `예상 불가 · ${estimateUnavailable}`;
  return `예상 ${time(e.earliest)} ~ ${time(e.latest)} · 표본 ${e.samples}개 · 최신 ${Math.floor(e.sample_age_seconds / 86400)}일 전`;
}
function estimateWindow(e) {
  if (!e || e.kind === 'unknown') return e?.text || '예상 불가';
  if (e.kind === 'observed') return `실제 ${time(e.at)}`;
  if (estimateUnavailable) return `예상 불가 · ${estimateUnavailable}`;
  const start = time(e.earliest);
  const end = time(e.latest);
  return start === end ? `예상 ${start}` : `예상 ${start} ~ ${end}`;
}

function poolHealth(p) {
  if (p.capacity <= 0) return ['용량 미설정', 'is-danger'];
  if (p.running > p.capacity) return ['용량 초과', 'is-danger'];
  if (p.condition?.reason === 'stalled') return ['정체 의심', 'is-warn'];
  if (p.waiting > 0 || (p.capacity > 0 && p.running / p.capacity >= 0.8)) return ['혼잡', 'is-busy'];
  return ['여유', 'is-ok'];
}

function capacitySourceLabel(info) {
  const labels = {auto: '자동 동기화', manual: '수동 설정', mixed: '수동·자동 혼합', default: '기본값'};
  return labels[info?.source] || '기본값';
}

function capacitySourceTitle(info) {
  if (!info) return '';
  const parts = [];
  if (info.repo) parts.push(`${info.repo}${info.sha ? `@${info.sha}` : ''}`);
  if (info.checked_at) parts.push(`확인 ${time(info.checked_at)}`);
  if (info.error) parts.push(`오류: ${info.error}`);
  return parts.join(' · ');
}

function togglePoolFilter(pool, category, label) {
  if (selectedPoolFilter && selectedPoolFilter.pool === pool && selectedPoolFilter.category === category) selectedPoolFilter = null;
  else selectedPoolFilter = {pool, category, label};
  renderPools();
  renderRuns();
}

function renderOverview() {
  const target = $('overview');
  if (!target || !snapshot) return;
  target.replaceChildren();
  const activeRuns = snapshot.runs.filter(r => r.status !== 'completed');
  const viewer = snapshot.viewer?.toLowerCase();
  const mineActive = viewer
    ? activeRuns.filter(r => (r.author || '').toLowerCase() === viewer && !r.develop_push)
    : [];
  const totalRunning = snapshot.pools.reduce((s, p) => s + (p.running || 0), 0);
  const totalCap = snapshot.pools.reduce((s, p) => s + (p.capacity || 0), 0);
  const totalWaiting = snapshot.pools.reduce((s, p) => s + (p.waiting || 0), 0);
  const waitingRunCount = activeRuns.filter(r => r.jobs.some(j => j.state === 'waiting')).length;

  const c1 = add(target, 'div', null, 'ov-cell');
  add(c1, 'div', '진행 · 대기 실행', 'ov-label');
  const v1 = add(c1, 'div', null, 'ov-value');
  add(v1, 'span', `${activeRuns.length}건`);
  if (viewer) {
    const mineOn = $('mine-filter')?.checked;
    const pill = add(v1, 'button', `내 PR ${mineActive.length}건`, 'ov-pill-btn');
    pill.type = 'button';
    pill.setAttribute('aria-pressed', String(Boolean(mineOn)));
    pill.title = mineOn ? '전체 실행 보기' : '내 PR만 필터링';
    pill.addEventListener('click', () => {
      const box = $('mine-filter');
      if (!box) return;
      box.checked = !box.checked;
      saveStore('mine-filter', box.checked);
      renderOverview();
      renderRuns();
    });
  }
  add(c1, 'div', `최근 완료 ${snapshot.runs.length - activeRuns.length}건 별도 표시`, 'ov-sub');

  const c2 = add(target, 'div', null, 'ov-cell');
  add(c2, 'div', '러너 가동 중', 'ov-label');
  const pct = totalCap > 0 ? Math.round((totalRunning / totalCap) * 100) : 0;
  add(c2, 'div', `${totalRunning} / ${totalCap}`, 'ov-value');
  const capInfo = snapshot.capacity_info;
  const capSub = capInfo
    ? `전체 용량 대비 ${pct}% · ${capacitySourceLabel(capInfo)}`
    : `전체 설정 용량 대비 ${pct}% 사용`;
  const c2Sub = add(c2, 'div', capSub, 'ov-sub');
  const capTitle = capacitySourceTitle(capInfo);
  if (capTitle) c2Sub.title = capTitle;

  const c3 = add(target, 'div', null, 'ov-cell');
  add(c3, 'div', '대기열 작업', 'ov-label');
  add(c3, 'div', `${totalWaiting.toLocaleString('ko-KR')}개`, `ov-value${totalWaiting > 0 ? ' is-warn' : ''}`);
  add(c3, 'div', totalWaiting > 0 ? `${waitingRunCount}개 실행이 러너를 기다리는 중` : '대기 중인 작업 없음', 'ov-sub');

  const c4 = add(target, 'div', null, 'ov-cell');
  add(c4, 'div', '현재 병목 상태', 'ov-label');
  const stalled = snapshot.pools.filter(p => p.condition?.reason === 'stalled');
  const topWait = [...snapshot.pools].sort((a, b) => (b.waiting || 0) - (a.waiting || 0))[0];
  if (stalled.length) {
    add(c4, 'div', `정체 의심: ${stalled.map(p => poolNames[p.name] || p.name).join(', ')}`, 'ov-value is-warn');
    add(c4, 'div', '빈 자리 대비 장시간 대기 관측됨', 'ov-sub');
  } else if (topWait && topWait.waiting > 0) {
    add(c4, 'div', `${poolNames[topWait.name] || topWait.name} 풀 대기`, 'ov-value is-warn');
    add(c4, 'div', `대기 ${topWait.waiting.toLocaleString('ko-KR')}개 · 사용 ${topWait.running}/${topWait.capacity}`, 'ov-sub');
  } else {
    add(c4, 'div', '전체 풀 여유', 'ov-value is-ok');
    add(c4, 'div', '모든 러너 풀이 대기 없이 동작 중', 'ov-sub');
  }
}

function renderPools() {
  const target = $('pools');
  target.replaceChildren();
  for (const p of snapshot.pools) {
    const card = add(target, 'article', null, 'pool');
    const head = add(card, 'div', null, 'pool-head');
    const titleWrap = add(head, 'div', null, 'pool-title-wrap');
    const titleRow = add(titleWrap, 'div', null, 'pool-title-row');
    add(titleRow, 'span', poolNames[p.name] || p.name, 'pool-name');
    add(titleRow, 'span', p.label || p.name, 'pool-tag');
    if (poolRoles[p.name]) add(titleWrap, 'div', poolRoles[p.name], 'pool-role');
    const [healthLabel, healthCls] = poolHealth(p);
    add(head, 'span', healthLabel, `pool-health ${healthCls}`);

    const metrics = add(card, 'div', null, 'pool-metrics');
    const slotBox = add(metrics, 'div');
    add(slotBox, 'div', '사용 슬롯', 'pool-metric-label');
    const slotVal = add(slotBox, 'div', null, 'pool-metric-val');
    add(slotVal, 'strong', `${p.running} / ${p.capacity}`);
    if (p.capacity > 0) add(slotVal, 'span', `${Math.round((p.running / p.capacity) * 100)}%`, 'pool-metric-sub');

    const waitBox = add(metrics, 'div');
    add(waitBox, 'div', '대기 작업', 'pool-metric-label');
    const waitVal = add(waitBox, 'div', null, `pool-metric-val${p.waiting > 0 ? ' is-waiting' : ''}`);
    add(waitVal, 'strong', `${p.waiting.toLocaleString('ko-KR')}개`);
    const waitingRuns = (p.entries || []).filter(e => e.waiting > 0).length;
    add(waitVal, 'span', waitingRuns ? `${waitingRuns}건 대기` : '대기 없음', 'pool-metric-sub');

    const bars = add(card, 'div', null, 'pool-bars');
    const bar = add(bars, 'div', null, 'pool-bar');
    const breakdown = p.breakdown || [];
    const denom = Math.max(p.capacity || 0, p.running || 0, 1);
    for (const cat of breakdown) {
      if (!cat.running) continue;
      const seg = add(bar, 'span', null, 'pool-bar-seg');
      seg.style.width = `${(cat.running / denom) * 100}%`;
      seg.style.background = categoryColors[cat.key] || categoryColors.other;
      seg.title = `${cat.label}: 실행 ${cat.running}`;
    }
    if (p.waiting > 0 && p.capacity > 0) {
      const wMeta = add(bars, 'div', null, 'pool-wait-meta');
      const ratio = p.waiting / p.capacity;
      const free = Math.max(0, p.capacity - p.running);
      const ratioText = ratio >= 1
        ? `대기량: 설정 용량의 ${ratio.toFixed(1)}배`
        : `대기 ${p.waiting}개 · 설정상 빈 자리 ${free}개`;
      add(wMeta, 'span', ratioText);
      const wTrack = add(wMeta, 'span', null, 'pool-wait-track');
      const wFill = add(wTrack, 'span', null, 'pool-wait-fill');
      wFill.style.width = `${Math.min(100, Math.round(ratio * 100))}%`;
    }

    if (breakdown.length) {
      const bHead = add(card, 'div', null, 'pool-breakdown-head');
      add(bHead, 'span', '작업 유형 (클릭 필터)');
      add(bHead, 'span', '실행 · 대기');
      const list = add(card, 'div', null, 'pool-breakdown');
      for (const cat of breakdown) {
        const isSelected = selectedPoolFilter?.pool === p.name && selectedPoolFilter?.category === cat.key;
        const isZero = !cat.running && !cat.waiting;
        const btn = add(list, 'button', null, `pool-cat${isZero ? ' zero' : ''}${isSelected ? ' active' : ''}`);
        btn.type = 'button';
        btn.setAttribute('aria-pressed', String(isSelected));
        const left = add(btn, 'span', null, 'pool-cat-left');
        const dot = add(left, 'span', null, 'pool-dot');
        dot.style.background = categoryColors[cat.key] || categoryColors.other;
        add(left, 'span', cat.label, 'pool-cat-name');
        add(btn, 'span', `실행 ${cat.running} · 대기 ${cat.waiting}`, 'pool-cat-counts');
        btn.addEventListener('click', () => togglePoolFilter(p.name, cat.key, `${poolNames[p.name] || p.name} · ${cat.label}`));
      }
    }

    if (p.condition.kind === 'unknown') {
      const extra = conditionHelp[p.condition.reason];
      const msg = extra && extra !== p.condition.text ? `${p.condition.text}. ${extra}` : p.condition.text;
      add(card, 'div', msg, 'pool-foot warning');
    } else {
      add(card, 'div', `설정 용량 ${p.capacity} · ${p.condition.text}`, 'pool-foot');
    }

    const entries = p.entries || [];
    const details = add(card, 'details', null, 'pool-entries');
    details.open = openPools.has(p.name);
    details.addEventListener('toggle', () => { if (details.open) openPools.add(p.name); else openPools.delete(p.name); });
    add(details, 'summary', entries.length ? `포함된 실행 ${entries.length}건` : '현재 점유/대기 실행 없음');
    if (entries.length) {
      const box = add(details, 'div', null, 'pool-entry-list');
      for (const entry of entries) {
        const row = add(box, 'div', null, 'pool-entry');
        const top = add(row, 'div', null, 'pool-entry-top');
        const who = add(top, 'div', null, 'pool-entry-who');
        if (entry.pr) link(who, `#${entry.pr}`, `https://github.com/CUBRID/cubrid/pull/${entry.pr}`);
        if (entry.develop_push) add(who, 'span', developPushLabel, 'develop-push');
        else add(who, 'span', entry.author ? `@${entry.author}` : '작성자 미확인', 'pool-entry-author');
        if (entry.pr) {
          const fbtn = add(who, 'button', '보기', 'pool-filter-btn');
          fbtn.type = 'button';
          fbtn.title = `PR #${entry.pr}만 보기`;
          fbtn.addEventListener('click', () => {
            $('pr-filter').value = String(entry.pr);
            saveStore('pr-filter', String(entry.pr));
            renderRuns();
          });
        }
        const statText = `실행 ${entry.running} · 대기 ${entry.waiting}${entry.min_ahead != null ? ` · 앞 ${entry.min_ahead}` : ''}`;
        add(top, 'span', statText, 'pool-entry-stats');
        const cats = add(row, 'div', null, 'pool-entry-cats');
        for (const c of entry.categories || []) {
          const parts = [];
          if (c.running) parts.push(`실행 ${c.running}`);
          if (c.waiting) parts.push(`대기 ${c.waiting}`);
          add(cats, 'span', `${c.label} ${parts.join(' / ')}`, 'pool-entry-cat');
        }
      }
    }
  }
}

function fact(parent, label, value, sub, pct) {
  const box = add(parent, 'div');
  add(box, 'div', label, 'fact-label');
  add(box, 'div', value, 'fact-value');
  if (pct != null) {
    const bar = add(box, 'div', null, 'fact-bar');
    add(bar, 'span').style.width = `${Math.max(0, Math.min(100, pct))}%`;
  }
  if (sub) add(box, 'div', sub, 'fact-sub');
}

function jobStateLabel(j) {
  const map = {running: '실행 중', waiting: '대기', done: '완료', skipped: '건너뜀', cancelled: '취소', unknown: '미확인'};
  const base = map[j.state] || j.state;
  const cls = j.conclusion && !['success', 'skipped', 'neutral'].includes(j.conclusion)
    ? 'failed'
    : j.state;
  return [j.conclusion && j.state === 'done' ? `${base} · ${j.conclusion}` : base, cls];
}

function buildJobsTable(run) {
  const wrap = node('div', null, 'jobs');
  const table = add(wrap, 'table');
  const head = add(table, 'thead');
  const hr = add(head, 'tr');
  for (const h of ['작업', '상태', '풀', '시작 / 예상', '관측 작업 완료 예상', '앞선 대기 작업']) add(hr, 'th', h);
  const body = add(table, 'tbody');
  for (const j of run.jobs) {
    const tr = add(body, 'tr');
    add(tr, 'td', j.name || '-');
    const stCell = add(tr, 'td');
    const [stText, stCls] = jobStateLabel(j);
    add(stCell, 'span', stText, `job-state ${stCls}`);
    add(tr, 'td', poolNames[j.pool] || j.pool || '-');
    add(tr, 'td', j.state === 'waiting' ? estimate(j.estimate) : j.state === 'running' || j.state === 'done' ? time(j.started_at) : '-');
    add(tr, 'td', j.finish ? estimate(j.finish) : '-');
    add(tr, 'td', j.ahead == null ? '-' : `${j.ahead}개`);
  }
  return wrap;
}

function statusMeta(run) {
  if (run.status === 'completed') {
    const c = run.conclusion;
    const textMap = {success: '완료 · 성공', failure: '완료 · 실패', timed_out: '완료 · 시간 초과', startup_failure: '완료 · 시작 실패', cancelled: '완료 · 취소'};
    const text = textMap[c] || `완료 · ${c || '결과 미확인'}`;
    const cls = ['failure', 'timed_out', 'startup_failure'].includes(c) ? 'failed' : 'done';
    return [text, cls];
  }
  if (run.jobs.some(j => j.state === 'running')) return ['실행 중', ''];
  return ['대기 중', 'waiting'];
}

function card(run, fifoMap) {
  const key = `${run.id}:${run.attempt}`;
  const fifoRun = fifoMap.get(key);
  const completed = run.status === 'completed';
  const el = node('article', null, 'run');
  const top = add(el, 'div', null, 'run-top');
  const titlebox = add(top, 'div');
  const title = add(titlebox, 'div', null, 'run-title');
  if (!completed && fifoRun) add(title, 'span', `대기열 #${fifoRun.rank}`, 'rank-badge');
  if (run.pr) {
    link(title, `#${run.pr}`, `https://github.com/CUBRID/cubrid/pull/${run.pr}`);
    title.append(document.createTextNode(' '));
  }
  title.append(document.createTextNode(run.title.replace(/^PR\s*#\d+\s*[·:-]?\s*/i, '')));

  const meta = add(titlebox, 'div', null, 'run-meta');
  if (run.develop_push) add(meta, 'span', developPushLabel, 'develop-push');
  else add(meta, 'span', `@${run.author || '작성자 미확인'}`);
  if (run.attempt > 1) add(meta, 'span', `· 시도 ${run.attempt}`);
  add(meta, 'span', `· 생성 ${time(run.created_at)}`);

  const [statusText, statusCls] = statusMeta(run);
  add(top, 'span', statusText, `status ${statusCls}`);

  const facts = add(el, 'div', null, 'facts');
  const progressPct = fifoRun && fifoRun.jobs_total > 0 ? Math.round((fifoRun.jobs_done / fifoRun.jobs_total) * 100) : null;
  const progressSub = fifoRun && fifoRun.jobs_total > 0
    ? `${fifoRun.stage} · ${fifoRun.jobs_done}/${fifoRun.jobs_total} 완료`
    : (!run.actual_start && run.next_start?.kind === 'window' && !estimateUnavailable
      ? `표본 ${run.next_start.samples}개`
      : null);
  fact(
    facts,
    run.actual_start ? '실제 시작' : '시작 예상',
    run.actual_start ? time(run.actual_start) : estimate(run.next_start),
    progressSub,
    progressPct,
  );

  const showObservedFinish = !completed && !estimateUnavailable && run.completion.kind !== 'window' && run.observed_finish.kind === 'window';
  if (completed) {
    fact(facts, '전체 CI 완료', statusText);
  } else if (showObservedFinish) {
    fact(facts, '관측 작업 완료 예상', estimate(run.observed_finish), `전체 CI 완료 · ${estimate(run.completion)}`);
  } else if (!estimateUnavailable && run.completion.kind === 'window') {
    fact(facts, '전체 CI 완료 예상', estimateWindow(run.completion), `${run.completion.assumption} · 표본 ${run.completion.samples}개`);
  } else if (!estimateUnavailable && fifoRun?.finish?.kind === 'window') {
    const leftText = span((new Date(fifoRun.finish.expected) - Date.now()) / 1000);
    fact(
      facts,
      '전체 CI 완료 예상 (FIFO)',
      `${time(fifoRun.finish.expected)} (${leftText})`,
      `${time(fifoRun.finish.earliest)} ~ ${time(fifoRun.finish.latest)} · ${run.completion.text}`,
    );
  } else {
    fact(facts, '전체 CI 완료 예상', estimateUnavailable ? `예상 불가 · ${estimateUnavailable}` : estimate(run.completion));
  }

  const waits = run.jobs.filter(j => j.state === 'waiting');
  const blockPools = waits.map(j => poolNames[j.pool] || j.pool).filter((v, i, a) => a.indexOf(v) === i).join(', ');
  const ahead = waits.filter(j => j.ahead != null).map(j => j.ahead);
  const queueMain = waits.length
    ? (ahead.length ? `${blockPools} · 최소 ${Math.min(...ahead)}개 앞` : blockPools)
    : '대기 작업 없음';
  const queueSub = !completed && fifoRun
    ? `전체 대기열 ${fifoRun.rank}번째`
    : (!completed && run.observed_finish.kind === 'window' && !showObservedFinish && !estimateUnavailable
      ? `관측 작업 완료 · ${estimateWindow(run.observed_finish)}`
      : null);
  fact(facts, '대기 풀 / 앞 순서', queueMain, queueSub);

  const stages = add(el, 'div', null, 'stages');
  const stateMap = {done: '완료', running: '실행', waiting: '대기', skipped: '건너뜀', cancelled: '취소', unknown: '미확인'};
  for (const [name, counts] of Object.entries(run.stages)) {
    const parts = Object.entries(counts).map(([s, n]) => `${stateMap[s] || s} ${n}`);
    const stageCls = counts.running ? 'is-running'
      : counts.waiting ? 'is-waiting'
      : counts.done && !counts.skipped && !counts.cancelled ? 'is-done'
      : counts.skipped && Object.keys(counts).length === 1 ? 'is-muted'
      : '';
    add(stages, 'span', `${name} · ${parts.join(' / ')}`, `stage ${stageCls}`);
  }
  if (!run.jobs_complete) add(stages, 'span', '작업 수집 불완전', 'stage is-waiting');

  const bottom = add(el, 'div', null, 'run-bottom');
  const links = add(bottom, 'div', null, 'run-links');
  link(links, 'Actions 실행 ↗', `https://github.com/CUBRID/cubrid/actions/runs/${run.id}/attempts/${run.attempt}`);
  const details = add(bottom, 'details');
  const summary = add(details, 'summary', `작업 상세 ${run.jobs.length}개`);
  let jobsRendered = false;
  const ensureJobs = () => {
    if (jobsRendered) return;
    jobsRendered = true;
    details.append(buildJobsTable(run));
  };
  if (openRuns.has(key)) {
    details.open = true;
    ensureJobs();
  }
  summary.addEventListener('click', () => { if (!details.open) ensureJobs(); });
  details.addEventListener('toggle', () => {
    if (details.open) { openRuns.add(key); ensureJobs(); }
    else openRuns.delete(key);
  });
  return el;
}

function renderAuthorGroups(target, runs, fifoMap) {
  const groups = new Map();
  for (const run of runs) {
    let label = '작성자 미확인';
    if (run.develop_push) label = developPushLabel;
    else if (run.author) label = `@${run.author}`;
    const key = label.toLowerCase();
    if (!groups.has(key)) groups.set(key, {label, runs: []});
    groups.get(key).runs.push(run);
  }
  for (const {label, runs: groupRuns} of groups.values()) {
    const group = add(target, 'section', null, 'author-group');
    add(group, 'h4', `${label} · ${groupRuns.length}건`);
    for (const run of groupRuns) group.append(card(run, fifoMap));
  }
}

function renderActiveFilterChip() {
  const container = $('active-filters');
  container.replaceChildren();
  if (!selectedPoolFilter) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  const chip = add(container, 'span', null, 'filter-chip');
  add(chip, 'span', `풀 필터: ${selectedPoolFilter.label}`);
  const close = add(chip, 'button', '×');
  close.type = 'button';
  close.setAttribute('aria-label', '풀 필터 해제');
  close.addEventListener('click', () => {
    selectedPoolFilter = null;
    renderPools();
    renderRuns();
  });
}

function renderRuns() {
  if (!snapshot) return;
  renderActiveFilterChip();
  const pr = $('pr-filter').value.trim().replace(/^#/, '');
  const author = $('author-filter').value.trim().toLowerCase();
  const mine = $('mine-filter').checked;
  const sortMode = $('run-sort')?.value || 'recent';
  const viewer = snapshot.viewer?.toLowerCase();

  const fifoMap = new Map();
  for (const r of snapshot.fifo?.runs || []) fifoMap.set(`${r.id}:${r.attempt}`, r);

  const matches = snapshot.runs.filter(run => {
    const login = run.author?.toLowerCase() || '';
    return (!pr || String(run.pr || '').includes(pr)) &&
      (!author || login.includes(author)) &&
      (!mine || (viewer && login === viewer && !run.develop_push));
  });

  let visibleCount = 0;
  for (const [id, active] of [['active', true], ['recent', false]]) {
    const target = $(id);
    target.replaceChildren();
    let list = matches.filter(r => (r.status !== 'completed') === active);
    if (active && sortMode === 'rank') {
      list.sort((a, b) => {
        const ra = fifoMap.get(`${a.id}:${a.attempt}`)?.rank ?? 10 ** 9;
        const rb = fifoMap.get(`${b.id}:${b.attempt}`)?.rank ?? 10 ** 9;
        return ra - rb || (b.created_at || '').localeCompare(a.created_at || '');
      });
    } else {
      list.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
    }
    if (active && selectedPoolFilter) {
      list = list.filter(r => r.jobs.some(j => j.pool === selectedPoolFilter.pool && j.category === selectedPoolFilter.category && (j.state === 'running' || j.state === 'waiting')));
    }
    visibleCount += list.length;
    if (!list.length) add(target, 'div', mine && !snapshot.viewer ? '현재 사용자를 확인할 수 없습니다.' : '조건에 맞는 실행이 없습니다.', 'empty');
    else if ($('group-by-author').checked) renderAuthorGroups(target, list, fifoMap);
    else for (const run of list) target.append(card(run, fifoMap));
  }
  $('count').textContent = `${visibleCount}건`;
}

let refreshTimer = null;
function formatInterval(seconds) {
  if (!seconds || seconds <= 0) return '백그라운드 자동 갱신';
  return seconds % 60 === 0 ? `${seconds / 60}분마다 자동 갱신` : `${seconds}초마다 자동 갱신`;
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
    if (btn) { btn.disabled = loading; btn.textContent = loading ? '갱신 중...' : '지금 갱신'; }
    if (data.refresh?.interval_seconds != null && $('poll-cadence')) {
      $('poll-cadence').textContent = formatInterval(data.refresh.interval_seconds);
    }
    if (data.snapshot) {
      snapshot = data.snapshot;
      const staleMs = (data.refresh?.stale_after_seconds ?? 180) * 1000;
      const stale = Date.now() - new Date(snapshot.observed_at).getTime() > staleMs;
      estimateUnavailable = data.error ? '최근 갱신 실패' : !snapshot.coverage ? '활성 작업 수집 불완전' : stale ? '관측 데이터가 오래됨' : null;
      const dur = data.refresh?.duration_ms != null ? ` · 수집 ${(data.refresh.duration_ms / 1000).toFixed(1)}초` : '';
      $('freshness').textContent = `${snapshot.source === 'demo' ? 'DEMO' : 'LIVE'} · ${age(snapshot.observed_at)} 관측${dur}${snapshot.coverage ? '' : ' · 수집 불완전'}${loading ? ' · 갱신 중' : ''}`;
      $('freshness').title = `관측 ${time(snapshot.observed_at)} (서울)`;
      const alerts = $('alerts');
      alerts.replaceChildren();
      if (snapshot.source === 'demo') add(alerts, 'div', 'DEMO · 실제 GitHub 데이터가 아닌 예시입니다.', 'alert');
      if (data.error) add(alerts, 'div', `갱신 실패. 이전 데이터를 표시합니다: ${data.error}`, 'alert');
      if (stale) add(alerts, 'div', loading ? '관측 데이터가 오래되었습니다. 최신 데이터를 수집하는 중이며 완료 전까지 예상은 표시되지 않습니다.' : '관측 데이터가 오래되었습니다. 예상은 현재 상황과 다를 수 있습니다.', 'alert');
      if (!snapshot.coverage || snapshot.warnings.length) add(alerts, 'div', `수집 주의: ${snapshot.warnings.slice(0, 4).join(' · ') || '활성 작업 수집 불완전'}${snapshot.warnings.length > 4 ? ` 외 ${snapshot.warnings.length - 4}건` : ''}`, 'alert');
      const renderKey = JSON.stringify([snapshot.observed_at, snapshot.source, snapshot.coverage, estimateUnavailable, data.error || null]);
      if (renderKey !== lastRenderedKey) {
        lastRenderedKey = renderKey;
        renderOverview();
        renderPools();
        renderRuns();
      }
    } else if (data.error) {
      $('freshness').textContent = '데이터 수집 실패';
      $('alerts').replaceChildren(node('div', `GitHub 데이터를 읽지 못했습니다: ${data.error}`, 'alert'));
    }
  } catch (e) {
    $('freshness').textContent = '연결 오류';
    $('alerts').replaceChildren(node('div', `서버 연결 실패: ${e.message}`, 'alert'));
  }
  refreshTimer = setTimeout(refresh, loading ? 2000 : snapshot ? 15000 : 1500);
}

if ($('refresh-now')) {
  $('refresh-now').addEventListener('click', async () => {
    const btn = $('refresh-now');
    btn.disabled = true;
    try { await fetch('/api/refresh', {method: 'POST'}); } catch (_) {}
    refresh();
  });
}

refresh();
