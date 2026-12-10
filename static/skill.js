'use strict';
const $ = id => document.getElementById(id);

const baseUrl = window.location.origin && window.location.origin.startsWith('http')
  ? window.location.origin
  : 'http://127.0.0.1:8765';

const INSTALL_TARGETS = {
  claude: {
    dir: '~/.claude/skills/cubrid-gha-monitor',
    note: 'Claude Code 사용자 전역 스킬 경로입니다. 설치 후 새 세션에서 /cubrid-gha-monitor 또는 자연어로 호출합니다.',
  },
  agents: {
    dir: '~/.agents/skills/cubrid-gha-monitor',
    note: 'Codex 및 ~/.agents/skills를 읽는 에이전트용 공용 경로입니다.',
  },
  project: {
    dir: '.claude/skills/cubrid-gha-monitor',
    note: '현재 저장소 안에서만 쓰는 로컬 스킬 경로입니다.',
  },
};

let currentTarget = 'claude';
let rawSkillText = '';

async function copyText(text, btn, idleLabel) {
  const original = idleLabel || btn.textContent;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    btn.textContent = '복사됨';
  } catch (_) {
    btn.textContent = '복사 실패';
  }
  window.setTimeout(() => { btn.textContent = original; }, 1600);
}

function renderInstall() {
  const info = INSTALL_TARGETS[currentTarget] || INSTALL_TARGETS.claude;
  const cmd = `mkdir -p ${info.dir} && curl -fsSL ${baseUrl}/skill/SKILL.md -o ${info.dir}/SKILL.md`;
  $('install-cmd').textContent = cmd;
  $('install-note').textContent = info.note;
  for (const btn of document.querySelectorAll('#install-targets button')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.target === currentTarget));
  }
}

function renderCurls() {
  const prInput = $('skill-pr').value.trim().replace(/^#/, '');
  const pr = /^\d+$/.test(prInput) && Number(prInput) > 0 ? prInput : '8906';
  const authorRaw = $('skill-author').value.trim();
  const author = authorRaw || 'vimkim';

  const items = [
    {
      label: 'PR 완료 예상 · 현재 단계 · 대기 순번',
      cmd: `curl -fsS ${baseUrl}/api/prs/${pr}`,
    },
    {
      label: '작성자별 활성 대기열 조회',
      cmd: `curl -fsS "${baseUrl}/api/queue?author=${encodeURIComponent(author)}"`,
    },
    {
      label: '러너 풀 사용률 · 대기 작업 수',
      cmd: `curl -fsS ${baseUrl}/api/pools`,
    },
    {
      label: '즉시 수집 트리거 (15초 쿨다운)',
      cmd: `curl -fsS -X POST ${baseUrl}/api/refresh`,
    },
  ];

  const list = $('curl-list');
  list.replaceChildren();
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'curl-item';

    const title = document.createElement('div');
    title.className = 'curl-label';
    title.textContent = item.label;

    const box = document.createElement('div');
    box.className = 'code-box';

    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.textContent = item.cmd;
    pre.appendChild(code);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'code-copy-btn';
    btn.textContent = '복사';
    btn.addEventListener('click', () => copyText(item.cmd, btn, '복사'));

    box.append(pre, btn);
    row.append(title, box);
    list.appendChild(row);
  }
}

async function loadSkillMarkdown() {
  const preview = $('skill-preview').querySelector('code');
  try {
    const res = await fetch('/skill/SKILL.md', {cache: 'no-store'});
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    rawSkillText = await res.text();
    preview.textContent = rawSkillText;
  } catch (err) {
    preview.textContent = `SKILL.md를 불러오지 못했습니다: ${err.message}`;
  }
}

for (const btn of document.querySelectorAll('#install-targets button')) {
  btn.addEventListener('click', () => {
    currentTarget = btn.dataset.target || 'claude';
    const tcHealthLink = $('tc-health-link');
if (tcHealthLink && window.location.hostname && window.location.protocol.startsWith('http')) {
  tcHealthLink.href = `${window.location.protocol}//${window.location.hostname}:8772/`;
}

renderInstall();
  });
}

$('copy-install-cmd').addEventListener('click', () => {
  copyText($('install-cmd').textContent, $('copy-install-cmd'), '복사');
});

$('copy-skill-md').addEventListener('click', async () => {
  if (!rawSkillText) await loadSkillMarkdown();
  if (rawSkillText) {
    copyText(rawSkillText, $('copy-skill-md'), 'SKILL.md 전체 복사');
  }
});

$('skill-pr').addEventListener('input', renderCurls);
$('skill-author').addEventListener('input', renderCurls);

const tcHealthLink = $('tc-health-link');
if (tcHealthLink && window.location.hostname && window.location.protocol.startsWith('http')) {
  tcHealthLink.href = `${window.location.protocol}//${window.location.hostname}:8772/`;
}

renderInstall();
renderCurls();
loadSkillMarkdown();
