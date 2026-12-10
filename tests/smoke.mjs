import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { strict as assert } from 'node:assert';

const require = createRequire(import.meta.url);
const playwright = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fullChrome = playwright.chromium.executablePath();
const launchOptions = fs.existsSync(fullChrome) ? {headless: true, executablePath: fullChrome} : {headless: true};
const server = spawn('python3', ['-m', 'monitor.server', '--demo', '--port', '0'], {stdio: ['ignore', 'pipe', 'pipe']});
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
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}, colorScheme: 'dark'});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

  await page.goto(url);
  await page.getByText('DEMO · 실제 GitHub 데이터가 아닌 예시입니다.').waitFor();
  await page.getByText('테스트 계획 확인').waitFor();
  await page.getByText('5분마다 자동 갱신').waitFor();

  // Light theme by default even with dark OS colorScheme
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme || 'light'), 'light');
  assert.equal(await page.locator('#theme-toggle').getAttribute('aria-pressed'), 'false');

  await page.locator('#refresh-now').click();
  assert.match(await page.locator('#overview').innerText(), /진행 · 대기 실행/);
  assert.match(await page.locator('#overview').innerText(), /내 PR 4건/);

  const poolsText = await page.locator('#pools').innerText();
  assert.match(poolsText, /cubrid-arc-build/);
  assert.match(poolsText, /cubrid-arc/);
  assert.match(poolsText, /cubrid-arc-light/);
  assert.match(poolsText, /build \(release\)/);
  assert.match(poolsText, /shell/);
  assert.match(poolsText, /medium/);

  const lightPool = page.locator('.pool').filter({hasText: 'cubrid-arc-light'});
  await lightPool.locator('.pool-entries summary').click();
  assert.match(await lightPool.locator('.pool-entry-list').innerText(), /#8601/);
  await lightPool.locator('.pool-cat').filter({hasText: 'medium'}).click();
  assert.match(await page.locator('#active-filters').innerText(), /라이트 · medium/);
  assert.equal(await page.locator('#active .run').count(), 3);
  await page.locator('#clear').click();
  assert.equal(await page.locator('#active .run').count(), 5);

  const eligible = page.locator('.run').filter({hasText: '테스트 계획 확인'});
  assert.match(await eligible.innerText(), /조건부 시나리오/);
  const notStarted = page.locator('.run').filter({hasText: 'medium 시작 대기'});
  const timingAndQueue = await notStarted.locator('.facts').innerText();
  assert.match(timingAndQueue, /시작 예상\s+예상 /);
  assert.match(timingAndQueue, /관측 작업 완료 예상\s+예상 /);
  assert.match(await notStarted.innerText(), /전체 CI 완료 · .*전체 완료 시각은 알 수 없음/);

  const pushCard = page.locator('.run').filter({hasText: '정렬 비용 개선'});
  assert.match(await pushCard.innerText(), /develop 푸시/);
  assert.doesNotMatch(await pushCard.innerText(), /작성자 미확인/);

  const groupByAuthor = page.getByRole('checkbox', {name: '작성자별로 묶기'});
  assert.equal(await groupByAuthor.isChecked(), false);
  await groupByAuthor.check();
  const activeRuns = page.locator('#active');
  const authorHeadings = activeRuns.getByRole('heading', {level: 4});
  assert.deepEqual(await authorHeadings.allTextContents(), ['@vimkim · 4건', 'develop 푸시 · 1건']);
  const vimkimRuns = activeRuns.locator('section', {has: page.getByRole('heading', {name: '@vimkim · 4건'})});
  assert.deepEqual(await vimkimRuns.getByRole('link', {name: /^#\d+$/}).allTextContents(), ['#8602', '#8600', '#8601', '#8559']);
  assert.deepEqual(await page.locator('#recent').getByRole('heading', {level: 4}).allTextContents(), ['@colleague · 6건']);

  await page.locator('#pr-filter').fill('8559');
  const expanded = page.locator('#active .run');
  assert.equal(await expanded.count(), 1);
  assert.deepEqual(await authorHeadings.allTextContents(), ['@vimkim · 1건']);
  assert.equal(await expanded.locator('.jobs').count(), 0);
  await expanded.locator('summary').click();
  assert.ok(await expanded.locator('details').evaluate(el => el.open));
  await page.setViewportSize({width: 390, height: 844});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'expanded details must fit the viewport');
  const jobs = expanded.locator('.jobs');
  assert.ok(await jobs.evaluate(el => el.scrollWidth > el.clientWidth), 'the jobs table must scroll horizontally');
  await jobs.evaluate(el => { el.scrollLeft = el.scrollWidth; });
  assert.ok(await jobs.evaluate(el => el.scrollLeft > 0), 'the jobs table must be scrollable');

  await page.setViewportSize({width: 1440, height: 1000});
  assert.match(await expanded.innerText(), /추가 단계 대기/);
  assert.match(await expanded.innerText(), /장시간 대기/);
  await page.locator('#pr-filter').fill('8601');
  assert.equal(await page.locator('#active .run').count(), 1);

  await page.reload();
  await page.getByText('테스트 계획 확인').waitFor();
  assert.equal(await page.locator('#pr-filter').inputValue(), '8601');
  assert.equal(await groupByAuthor.isChecked(), true);
  assert.deepEqual(await authorHeadings.allTextContents(), ['@vimkim · 1건']);
  await page.locator('#clear').click();
  assert.equal(await groupByAuthor.isChecked(), false);
  assert.equal(await authorHeadings.count(), 0);

  const timingBeforeMineFilter = await notStarted.locator('.facts').innerText();
  await page.locator('#mine-filter').check();
  assert.equal(await page.locator('#active .run').count(), 4);
  assert.equal(await pushCard.count(), 0);
  assert.equal(await notStarted.locator('.facts').innerText(), timingBeforeMineFilter);

  // Desktop light screenshot for /
  await page.locator('#mine-filter').uncheck();
  await page.screenshot({path: '/tmp/cubrid-gha-monitor-home-light.png', fullPage: true});

  // Toggle dark theme and verify persistence across reload
  await page.locator('#theme-toggle').click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  assert.equal(await page.locator('#theme-toggle').getAttribute('aria-pressed'), 'true');
  await page.reload();
  await page.getByText('테스트 계획 확인').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  await page.screenshot({path: '/tmp/cubrid-gha-monitor-home-dark.png', fullPage: true});
  await page.locator('#theme-toggle').click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme || 'light'), 'light');

  // Mobile 390px screenshot for /
  await page.setViewportSize({width: 390, height: 844});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.screenshot({path: '/tmp/cubrid-gha-monitor-smoke.png', fullPage: true});
  assert.deepEqual(errors, []);

  // /queue page
  await page.setViewportSize({width: 1440, height: 1000});
  await page.getByRole('link', {name: '완료 예상'}).click();
  await page.waitForURL(/\/queue$/);
  const queueRows = page.locator('#queue-body tr');
  await queueRows.first().locator('a').first().waitFor();
  assert.equal(await queueRows.count(), 4);
  assert.equal(await page.locator('#queue-track .track-seg').count(), 5);
  assert.equal(await page.locator('#queue-track .track-mine-btn').count(), 4);
  const queueText = await page.locator('#queue-body').innerText();
  assert.match(queueText, /#8559/);
  assert.doesNotMatch(queueText, /정렬 비용 개선/);
  assert.match(await page.locator('#summary').innerText(), /내 CI 4건 · 마지막 예상 종료 /);
  await page.locator('#queue-mine').uncheck();
  assert.equal(await queueRows.count(), 5);
  assert.match(await page.locator('#queue-body').innerText(), /develop 푸시/);
  await page.locator('#queue-head button', {hasText: '순번'}).click();
  assert.deepEqual(await queueRows.locator('.q-rank').allTextContents(), ['1', '2', '3', '4', '5']);
  await page.locator('#queue-head button', {hasText: '순번'}).click();
  assert.deepEqual(await queueRows.locator('.q-rank').allTextContents(), ['5', '4', '3', '2', '1']);
  await page.screenshot({path: '/tmp/cubrid-gha-monitor-queue-light.png', fullPage: true});
  await page.setViewportSize({width: 390, height: 844});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'queue page must fit the viewport');
  await page.screenshot({path: '/tmp/cubrid-gha-monitor-queue.png', fullPage: true});
  await page.setViewportSize({width: 1440, height: 1000});
  assert.deepEqual(errors, []);

  // /history page
  await page.getByRole('link', {name: '최근 완료'}).click();
  await page.waitForURL(/\/history$/);
  const historyRows = page.locator('#history-body tr');
  await historyRows.first().locator('a').first().waitFor();
  assert.equal(await page.locator('.seg button[aria-pressed=true]').innerText(), '1일');
  assert.deepEqual(await historyRows.locator('td:first-child a').allTextContents(), ['#8632', '#8753', '#8757']);
  assert.match(await page.locator('#summary').innerText(), /최근 1일 · 실행 6건/);
  const merged = historyRows.filter({hasText: '#8757'});
  assert.match(await merged.innerText(), /머지됨/);
  assert.match(await merged.innerText(), /실패 작업: shell 07/);
  assert.equal(await historyRows.filter({hasText: '#8753'}).locator('.h-chip').count(), 3);
  await page.locator('.seg button', {hasText: '5일'}).click();
  assert.equal(await historyRows.count(), 4);
  const cancelledPr = historyRows.filter({hasText: '#8754'});
  assert.equal(await cancelledPr.locator('.h-chip').count(), 1);
  await page.locator('#history-cancelled').check();
  assert.equal(await cancelledPr.locator('.h-chip').count(), 2);
  assert.match(await page.locator('#summary').innerText(), /취소 1/);
  await page.locator('#history-head button', {hasText: 'PR'}).click();
  assert.deepEqual(await historyRows.locator('td:first-child a').allTextContents(), ['#8632', '#8753', '#8754', '#8757']);
  await page.reload();
  await historyRows.first().locator('a').first().waitFor();
  assert.equal(await page.locator('.seg button[aria-pressed=true]').innerText(), '5일');
  await page.screenshot({path: '/tmp/cubrid-gha-monitor-history-light.png', fullPage: true});
  await page.setViewportSize({width: 390, height: 844});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'history page must fit the viewport');
  await page.screenshot({path: '/tmp/cubrid-gha-monitor-history.png', fullPage: true});
  await page.setViewportSize({width: 1440, height: 1000});
  assert.deepEqual(errors, []);

  // Stale, partial, failed, and offline assertions
  await page.goto(url);
  const fresh = await page.evaluate(async () => (await fetch('/api/snapshot')).json());
  const stale = structuredClone(fresh);
  const staleMs = (fresh.refresh?.stale_after_seconds || 180) * 1000 + 60000;
  stale.snapshot.observed_at = new Date(Date.now() - staleMs).toISOString();
  await page.route('**/api/snapshot', route => route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(stale)}));
  await page.reload();
  await page.getByText('관측 데이터가 오래되었습니다.', {exact: false}).waitFor();
  await page.locator('#clear').click();
  assert.match(await page.locator('#active').innerText(), /예상 불가 · 관측 데이터가 오래됨/);
  assert.doesNotMatch(await page.locator('#active').innerText(), /예상 \d/);
  await page.locator('.run').filter({hasText: '테스트 계획 확인'}).locator('summary').click();
  assert.doesNotMatch(await page.locator('#active').innerText(), /예상 \d/);
  await page.unroute('**/api/snapshot');

  const partial = structuredClone(fresh);
  partial.snapshot.coverage = false;
  await page.route('**/api/snapshot', route => route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(partial)}));
  await page.reload();
  await page.getByText('수집 주의:', {exact: false}).waitFor();
  assert.doesNotMatch(await page.locator('#active').innerText(), /예상 \d/);
  await page.unroute('**/api/snapshot');

  const failed = structuredClone(fresh);
  failed.error = 'offline';
  await page.route('**/api/snapshot', route => route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(failed)}));
  await page.reload();
  await page.getByText('갱신 실패.', {exact: false}).waitFor();
  assert.doesNotMatch(await page.locator('#active').innerText(), /예상 \d/);
  await page.unroute('**/api/snapshot');

  await page.route('**/api/snapshot', route => route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({snapshot: null, error: 'offline', loading: false})}));
  await page.reload();
  await page.getByText('GitHub 데이터를 읽지 못했습니다: offline').waitFor();
  await page.unroute('**/api/snapshot');
  assert.deepEqual(errors, []);

  // Root footer links and Agent Skill button
  const rootFooterLinks = await page.locator('footer .footer-links a').allTextContents();
  assert.deepEqual(rootFooterLinks, ['Architecture', 'API Docs']);

  // /skill page (light default even with dark OS colorScheme, target switcher, PR curl, mobile)
  await page.getByRole('link', {name: 'Agent Skill'}).click();
  await page.waitForURL(/\/skill$/);
  await page.getByText('name: cubrid-gha-monitor').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme || 'light'), 'light');
  await page.locator('#install-targets button', {hasText: 'Codex · 공용'}).click();
  assert.match(await page.locator('#install-cmd').innerText(), /\.agents\/skills\/cubrid-gha-monitor/);
  await page.locator('#skill-pr').fill('8601');
  assert.match(await page.locator('#curl-list').innerText(), /\/api\/prs\/8601/);
  await page.screenshot({path: '/tmp/cubrid-gha-monitor-skill-light.png', fullPage: true});

  await page.locator('#theme-toggle').click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  await page.screenshot({path: '/tmp/cubrid-gha-monitor-skill-dark.png', fullPage: true});
  await page.locator('#theme-toggle').click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme || 'light'), 'light');

  await page.setViewportSize({width: 390, height: 844});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'skill page must fit 390px viewport');
  await page.screenshot({path: '/tmp/cubrid-gha-monitor-skill-mobile.png', fullPage: true});
  await page.setViewportSize({width: 1440, height: 1000});
  assert.deepEqual(errors, []);

  // /architecture page (served in light theme with dark OS colorScheme)
  await page.goto(`${url}/architecture`);
  await page.locator('.diagram-title', {hasText: 'CUBRID GHA Monitor 구성'}).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme || 'light'), 'light');
  await page.screenshot({path: '/tmp/cubrid-gha-monitor-architecture-light.png', fullPage: false});
  assert.deepEqual(errors, []);

  // /api-docs page (Scalar in light theme with dark OS colorScheme)
  await page.goto(`${url}/api-docs`);
  await page.getByText('CUBRID GHA Monitor API').first().waitFor({timeout: 15000});
  await page.getByText('/api/queue').first().waitFor({timeout: 15000});
  const isDarkScalar = await page.evaluate(() => document.body.classList.contains('dark-mode'));
  assert.equal(isDarkScalar, false, 'Scalar /api-docs must open in light mode');
  await page.screenshot({path: '/tmp/cubrid-gha-monitor-api-docs-light.png', fullPage: false});
  assert.deepEqual(errors, []);

  console.log('Headless smoke passed: demo, theme toggle, overview, pools breakdown, queue track, forecasts, completed history, stale and partial data, filters, author grouping, develop pushes, persistence, details, mobile, skill, architecture, api-docs, errors.');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}
