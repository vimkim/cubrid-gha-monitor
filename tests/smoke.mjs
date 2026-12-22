import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { strict as assert } from 'node:assert';

const require = createRequire(import.meta.url);
const playwright = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fullChrome = playwright.chromium.executablePath();
const launchOptions = fs.existsSync(fullChrome) ? {headless: true, executablePath: fullChrome} : {headless: true};

const DESKTOP = {width: 1440, height: 1000};
const MOBILE = {width: 390, height: 844};
const theme = page => page.evaluate(() => document.documentElement.dataset.theme || 'light');
const shot = (page, name) => page.screenshot({path: `/tmp/cubrid-gha-monitor-${name}.png`, fullPage: true});
async function assertFits(page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page must fit the viewport');
}
const run = (page, text) => page.locator('#active .run').filter({hasText: text});
const cell = (row, label) => row.locator(`td[data-label="${label}"]`);
async function openHome(page, url) {
  await page.goto(url);
  await run(page, '테스트 계획 확인').waitFor();
}
async function serveSnapshot(page, body) {
  await page.route('**/api/snapshot', route => route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(body)}));
}

// Each check runs in its own browser context, so checks share no state and run at the same time.
const checks = {
  async home(page, url) {
    await openHome(page, url);
    await page.getByText('예시 데이터입니다.', {exact: false}).waitFor();
    await page.getByText('5분마다 자동 갱신합니다.').waitFor();
    assert.equal(await theme(page), 'light', 'light theme is the default even with a dark OS');

    const overview = await page.locator('#overview').innerText();
    assert.match(overview, /진행 중인 CI\s+5건/);
    assert.match(overview, /실행 중 1건, 다음 작업 대기 2건, 시작 전 2건/);
    assert.match(overview, /내 PR은 4건/);
    assert.match(overview, /실행 중인 작업\s+1개/);
    assert.match(overview, /러너 대기 작업\s+5개/);

    // The three CI states: nothing started, something running, started but nothing running now.
    assert.match(await cell(run(page, 'medium 시작 대기'), '상태').innerText(), /^시작 전/);
    assert.match(await cell(run(page, '정렬 비용 개선'), '상태').innerText(), /^실행 중/);
    assert.match(await cell(run(page, '테스트 계획 확인'), '상태').innerText(), /^다음 작업 대기/);
    assert.match(await cell(run(page, 'medium 시작 대기'), '첫 작업 시작').innerText(), /아직 시작 전\s+예상 /);
    assert.match(await cell(run(page, '테스트 계획 확인'), '첫 작업 시작').innerText(), /\d\d:\d\d\s+요청 1분 뒤/);
    assert.match(await cell(run(page, '테스트 계획 확인'), '완료 예상').innerText(), /\d\d:\d\d\s+.*\d\d:\d\d ~ .*\d\d:\d\d/);

    const push = run(page, '정렬 비용 개선');
    assert.match(await push.innerText(), /develop 푸시/);
    assert.doesNotMatch(await push.innerText(), /작성자 미확인/);

    assert.equal(await page.locator('#recent-more').isVisible(), false, 'six completed CIs fit without the button');
    const terms = await page.locator('#terms').innerText();
    for (const term of ['러너 대기', '시작 전', '다음 작업 대기', '첫 작업 시작', '완료 예상', '요청 순번']) assert.ok(terms.includes(term), term);
    assert.deepEqual(await page.locator('footer .footer-links a').allTextContents(), ['Architecture', 'API Docs']);
    await shot(page, 'home-light');

    await page.locator('#theme-toggle').click();
    assert.equal(await theme(page), 'dark');
    assert.equal(await page.locator('#theme-toggle').getAttribute('aria-pressed'), 'true');
    await page.reload();
    await run(page, '테스트 계획 확인').waitFor();
    assert.equal(await theme(page), 'dark');
    await shot(page, 'home-dark');
    await page.locator('#theme-toggle').click();
    assert.equal(await theme(page), 'light');

    await page.setViewportSize(MOBILE);
    await assertFits(page);
    await shot(page, 'smoke');
  },

  async filters(page, url) {
    await openHome(page, url);
    const active = page.locator('#active .run');
    const light = page.locator('.pool').filter({hasText: 'cubrid-arc-light'});
    assert.deepEqual(await page.locator('.pool-row code').allTextContents(), ['cubrid-arc-build', 'cubrid-arc', 'cubrid-arc-light']);
    await light.getByRole('button', {name: 'medium'}).click();
    assert.match(await page.locator('#active-filters').innerText(), /경량 풀의 medium/);
    assert.equal(await active.count(), 3);
    await light.getByRole('button', {name: '경량 풀'}).click();
    assert.equal(await active.count(), 3);
    await page.locator('#active-filters').getByRole('button', {name: '해제'}).click();
    assert.equal(await active.count(), 5);

    const group = page.getByRole('checkbox', {name: '작성자별로 묶기'});
    const headings = page.locator('#active .group-row');
    assert.equal(await group.isChecked(), false);
    await group.check();
    assert.deepEqual(await headings.allTextContents(), ['@vimkim · 4건', 'develop 푸시 · 1건']);
    const vimkim = page.locator('#active tbody').filter({hasText: '@vimkim · 4건'});
    assert.deepEqual(await vimkim.getByRole('link', {name: /^#\d+$/}).allTextContents(), ['#8602', '#8600', '#8601', '#8559']);
    assert.deepEqual(await page.locator('#recent .group-row').allTextContents(), ['@colleague · 6건']);

    await page.locator('#pr-filter').fill('8559');
    assert.equal(await active.count(), 1);
    assert.deepEqual(await headings.allTextContents(), ['@vimkim · 1건']);
    const jobs = page.locator('#active .jobs');
    assert.equal(await jobs.count(), 0);
    await active.getByRole('button', {name: '작업 보기'}).click();
    assert.match(await jobs.innerText(), /shard shell 00\s+러너 대기\s+일반 풀\s+예상 불가/);
    assert.match(await jobs.innerText(), /5분 넘게 시작하지 못한 작업/);
    await page.setViewportSize(MOBILE);
    await assertFits(page);
    assert.ok(await jobs.evaluate(el => el.scrollWidth > el.clientWidth), 'the jobs table must scroll horizontally');
    await jobs.evaluate(el => { el.scrollLeft = el.scrollWidth; });
    assert.ok(await jobs.evaluate(el => el.scrollLeft > 0), 'the jobs table must be scrollable');
    await page.setViewportSize(DESKTOP);
    await active.getByRole('button', {name: '작업 닫기'}).click();
    assert.equal(await jobs.count(), 0);

    await page.locator('#pr-filter').fill('8601');
    await page.reload();
    await run(page, '테스트 계획 확인').waitFor();
    assert.equal(await page.locator('#pr-filter').inputValue(), '8601');
    assert.equal(await group.isChecked(), true);
    assert.deepEqual(await headings.allTextContents(), ['@vimkim · 1건']);
    await page.locator('#clear').click();
    assert.equal(await group.isChecked(), false);
    assert.equal(await headings.count(), 0);

    // Filtering must not change a CI's numbers: rank and forecast cover every CI in progress.
    const before = await run(page, 'medium 시작 대기').innerText();
    await page.getByRole('button', {name: '내 PR만 보기'}).click();
    assert.equal(await page.locator('#mine-filter').isChecked(), true);
    assert.equal(await active.count(), 4);
    assert.equal(await run(page, '정렬 비용 개선').count(), 0);
    assert.equal(await run(page, 'medium 시작 대기').innerText(), before);

    await page.locator('#mine-filter').uncheck();
    await page.locator('#run-sort').selectOption('rank');
    assert.deepEqual(await cell(active, '요청 순번').allTextContents(), ['1', '2', '3', '4', '5']);
  },

  async queue(page, url) {
    await openHome(page, url);
    await page.getByRole('link', {name: '완료 예상'}).click();
    await page.waitForURL(/\/queue$/);
    const rows = page.locator('#queue-body tr');
    await rows.first().locator('a').first().waitFor();
    assert.equal(await rows.count(), 4);
    assert.match(await page.locator('#queue-body').innerText(), /#8559/);
    assert.doesNotMatch(await page.locator('#queue-body').innerText(), /정렬 비용 개선/);
    const overview = await page.locator('#queue-overview').innerText();
    assert.match(overview, /진행 중인 내 CI\s+4건/);
    assert.match(overview, /전체 5건 중 2번, 3번, 4번, 5번/);
    assert.match(overview, /내 CI 완료 예상\s+(\d+\/\d+ )?\d\d:\d\d/);
    await page.locator('#queue-mine').uncheck();
    assert.equal(await rows.count(), 5);
    assert.match(await page.locator('#queue-body').innerText(), /develop 푸시/);
    const byRank = page.locator('#queue-head button', {hasText: '요청 순번'});
    await byRank.click();
    assert.deepEqual(await rows.locator('.rank').allTextContents(), ['1', '2', '3', '4', '5']);
    await byRank.click();
    assert.deepEqual(await rows.locator('.rank').allTextContents(), ['5', '4', '3', '2', '1']);
    for (const [name, count] of [['실행 중', 1], ['다음 작업 대기', 2], ['시작 전', 2], ['전체', 5]]) {
      await page.locator('#queue-stage-filter').getByRole('button', {name, exact: true}).click();
      assert.equal(await rows.count(), count, name);
    }
    await shot(page, 'queue-light');
    await page.setViewportSize(MOBILE);
    await assertFits(page);
    await shot(page, 'queue');
  },

  async history(page, url) {
    await page.goto(`${url}/history`);
    const rows = page.locator('#history-body tr');
    const prs = rows.locator('td:first-child a');
    const period = page.locator('.seg button[aria-pressed=true]');
    await prs.first().waitFor();
    assert.equal(await period.innerText(), '1일');
    assert.deepEqual(await prs.allTextContents(), ['#8632', '#8753', '#8757']);
    assert.match(await page.locator('#history-overview').innerText(), /완료된 CI\s+6건/);
    const merged = rows.filter({hasText: '#8757'});
    assert.match(await merged.innerText(), /머지됨/);
    assert.match(await merged.innerText(), /실패한 작업: shell 07/);
    assert.equal(await rows.filter({hasText: '#8753'}).locator('.run-results a').count(), 3);
    await page.locator('.seg button', {hasText: '5일'}).click();
    assert.equal(await rows.count(), 4);
    const cancelled = rows.filter({hasText: '#8754'}).locator('.run-results a');
    assert.equal(await cancelled.count(), 1);
    await page.locator('#history-cancelled').check();
    assert.equal(await cancelled.count(), 2);
    assert.match(await page.locator('#history-overview').innerText(), /취소 1건/);
    await page.locator('#history-head button', {hasText: 'PR'}).click();
    assert.deepEqual(await prs.allTextContents(), ['#8632', '#8753', '#8754', '#8757']);
    await page.reload();
    await prs.first().waitFor();
    assert.equal(await period.innerText(), '5일');
    await shot(page, 'history-light');
    await page.setViewportSize(MOBILE);
    await assertFits(page);
    await shot(page, 'history');
  },

  // Stale, partial, and failed data must hide every forecast on / and /queue.
  async degraded(page, url) {
    await openHome(page, url);
    const fresh = await page.evaluate(async () => (await fetch('/api/snapshot')).json());
    const stale = structuredClone(fresh);
    stale.snapshot.observed_at = new Date(Date.now() - (fresh.refresh.stale_after_seconds + 60) * 1000).toISOString();
    const partial = structuredClone(fresh);
    partial.snapshot.coverage = false;
    const failed = {...fresh, error: 'offline'};
    for (const [body, alert, reason] of [
      [stale, '새 데이터를 받을 때까지 예상 시각을 표시하지 않습니다.', '데이터가 오래됨'],
      [partial, '일부 데이터를 읽지 못했습니다', '작업 목록을 모두 읽지 못함'],
      [failed, '갱신에 실패해 이전 데이터를 표시합니다.', '최근 갱신 실패'],
    ]) {
      await serveSnapshot(page, body);
      await page.goto(url);
      await page.getByText(alert, {exact: false}).waitFor();
      const row = run(page, '테스트 계획 확인');
      assert.match(await cell(row, '완료 예상').innerText(), new RegExp(`예상 불가\\s+${reason}`));
      await row.getByRole('button', {name: '작업 보기'}).click();
      assert.doesNotMatch(await page.locator('#active').innerText(), /예상 \d/);
      await page.goto(`${url}/queue`);
      await page.locator('#queue-body a').first().waitFor();
      assert.match(await page.locator('#queue-overview').innerText(), new RegExp(`예상 불가\\s+${reason}`));
      assert.doesNotMatch(await page.locator('#queue-body').innerText(), /예상 \d| ~ /);
      await page.unroute('**/api/snapshot');
    }
    await serveSnapshot(page, {snapshot: null, error: 'offline', loading: false});
    await page.goto(url);
    await page.getByText('GitHub 데이터를 읽지 못했습니다: offline').waitFor();
  },

  async skill(page, url) {
    await openHome(page, url);
    await page.getByRole('link', {name: 'Agent Skill'}).click();
    await page.waitForURL(/\/skill$/);
    await page.getByText('name: cubrid-gha-monitor').waitFor();
    assert.equal(await theme(page), 'light');
    await page.locator('#install-targets button', {hasText: 'Codex · 공용'}).click();
    assert.match(await page.locator('#install-cmd').innerText(), /\.agents\/skills\/cubrid-gha-monitor/);
    await page.locator('#skill-pr').fill('8601');
    assert.match(await page.locator('#curl-list').innerText(), /\/api\/prs\/8601/);
    await shot(page, 'skill-light');
    await page.locator('#theme-toggle').click();
    assert.equal(await theme(page), 'dark');
    await shot(page, 'skill-dark');
    await page.setViewportSize(MOBILE);
    await assertFits(page);
    await shot(page, 'skill-mobile');
  },

  async docs(page, url) {
    await page.goto(`${url}/architecture`);
    await page.locator('.diagram-title', {hasText: 'CUBRID GHA Monitor 구성'}).waitFor();
    assert.equal(await theme(page), 'light');
    await page.screenshot({path: '/tmp/cubrid-gha-monitor-architecture-light.png'});
    await page.goto(`${url}/api-docs`);
    await page.getByText('CUBRID GHA Monitor API').first().waitFor({timeout: 15000});
    await page.getByText('/api/queue').first().waitFor({timeout: 15000});
    assert.equal(await page.evaluate(() => document.body.classList.contains('dark-mode')), false, 'Scalar must open in light mode');
    await page.screenshot({path: '/tmp/cubrid-gha-monitor-api-docs-light.png'});
  },
};

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(checks);
const unknownNames = names.filter(name => !checks[name]);
if (unknownNames.length) {
  console.error(`Unknown check: ${unknownNames.join(', ')}. Available: ${Object.keys(checks).join(', ')}`);
  process.exit(2);
}

const server = spawn('python3', ['-m', 'monitor.server', '--demo', '--port', '0'], {stdio: ['ignore', 'pipe', 'ignore']});
let browser;
try {
  const url = await new Promise((resolve, reject) => {
    let output = '';
    server.stdout.on('data', chunk => { output += chunk; const match = output.match(/http:\/\/127\.0\.0\.1:\d+/); if (match) resolve(match[0]); });
    server.on('error', reject);
    server.on('exit', code => reject(new Error(`server exited ${code}`)));
    setTimeout(() => reject(new Error('server startup timed out')), 10000).unref();
  });
  browser = await playwright.chromium.launch(launchOptions);
  const results = await Promise.allSettled(names.map(async name => {
    const context = await browser.newContext({viewport: DESKTOP, colorScheme: 'dark'});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    await checks[name](page, url);
    assert.deepEqual(errors, [], 'the page must log no errors');
  }));
  results.forEach((result, i) => {
    console.log(`${result.status === 'fulfilled' ? 'ok  ' : 'FAIL'} ${names[i]}`);
    if (result.status === 'rejected') console.error(result.reason);
  });
  if (results.some(r => r.status === 'rejected')) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}
