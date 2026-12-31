import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, relative, resolve } from 'node:path';
import { chromium } from 'playwright';

const PUBLIC = resolve('public');
const OUTPUT = resolve('output/turn-admin');
const TOKEN = 'isolated-turn-admin-token';
const PATH = '/api/transfer/admin/turn';
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };
const report = { scope: 'Production static admin page and module in installed Chrome with isolated management API and GitHub-login fixtures.', checks: [], screenshots: [], errors: [] };
const contexts = new Set();
const heldRequests = new Set();
let browser;
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    const file = resolve(PUBLIC, `.${pathname}`);
    if (relative(PUBLIC, file).startsWith('..')) throw new Error('outside-public');
    const content = await readFile(file);
    response.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    response.end(content);
  } catch { response.writeHead(404); response.end(); }
});
const pass = (name) => { report.checks.push(name); console.log(`PASS ${name}`); };
const waitStatus = (page, text) => page.getByRole('status').filter({ hasText: text }).waitFor({ state: 'visible' });
function sample() {
  return {
    settings: { revision: 0, enabled: true, warningPercent: 80, stopPercent: 90, credentialTtlSeconds: 300 },
    configured: { turn: true, analytics: true, billing: true },
    usage: { sfuEgressBytes: 50e9, sfuIngressBytes: 25e9, cycleStartAtMs: Date.UTC(2026, 10, 1), cycleEndAtMs: Date.UTC(2026, 11, 1), updatedAtMs: Date.now(), accountEgressBytes: 400e9, siteEgressBytes: 350e9, accountIngressBytes: 200e9, siteIngressBytes: 150e9, sharedEgressBytes: 450e9, quotaBytes: 1e12, remainingBytes: 550e9, percent: 45, history: [{ date: '2026-11-10', egressBytes: 150e9 }, { date: '2026-11-11', egressBytes: 250e9 }] },
    protection: { state: 'active', reason: 'ready', activeCredentials: 4, revocationAccepted: 2, reservedBytes: 25e9, lastError: null, updatedAtMs: Date.now() },
    billing: { updatedAtMs: Date.now(), sharedUsageKnown: true, source: 'cloudflare-billable-usage', status: 'daily-estimate' },
  };
}
async function openFixture(base, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  contexts.add(context);
  context.setDefaultTimeout(10000);
  await context.addInitScript(({ token, forceUtc }) => {
    if (forceUtc) {
      const NativeDateTimeFormat = Intl.DateTimeFormat;
      Intl.DateTimeFormat = class extends NativeDateTimeFormat {
        constructor(locale, options) { super(locale, { ...options, timeZone: 'UTC' }); }
      };
    }
    if (token) localStorage.setItem('sveltia-cms.user', JSON.stringify({ token }));
    window.__turnRequests = [];
    const originalFetch = window.fetch;
    window.fetch = (input, init = {}) => {
      const receipt = { path: input, method: init.method, cache: init.cache, credentials: init.credentials, redirect: init.redirect, hasSignal: Boolean(init.signal), authorization: init.headers?.Authorization, aborted: false };
      window.__turnRequests.push(receipt);
      init.signal?.addEventListener('abort', () => { receipt.aborted = true; }, { once: true });
      return originalFetch(input, init);
    };
  }, { token: options.token === undefined ? TOKEN : options.token, forceUtc: options.forceUtc === true });
  const page = await context.newPage();
  if (options.clock) await page.clock.install();
  const moduleResponse = page.waitForResponse((item) => new URL(item.url()).pathname === '/admin/turn.js');
  page.on('pageerror', (error) => report.errors.push(error.message));
  const fixture = { page, context, value: options.value ?? sample(), status: options.status ?? 200, requests: [], hold: null };
  await page.route('**/api/transfer/admin/turn**', async (route) => {
    const request = route.request();
    fixture.requests.push({ method: request.method(), path: new URL(request.url()).pathname, body: request.postDataJSON() });
    if (fixture.abortSave && request.method() === 'PUT') {
      fixture.abortSave = false;
      return route.abort();
    }
    if (fixture.hold) {
      const hold = fixture.hold;
      fixture.hold = null;
      heldRequests.add(hold);
      hold.started();
      await hold.promise;
      heldRequests.delete(hold);
    }
    if (request.method() === 'PUT' && fixture.status === 200) fixture.value.settings = { ...request.postDataJSON(), revision: fixture.value.settings.revision + 1 };
    await route.fulfill({ status: fixture.status, contentType: 'application/json', body: JSON.stringify(fixture.status === 200 ? fixture.value : { error: 'fixture-private-error', apiKey: 'fixture-secret' }) });
  });
  await page.goto(`${base}/admin/turn.html`, { waitUntil: 'domcontentloaded' });
  const script = await moduleResponse;
  assert.equal(script.status(), 200);
  const source = await script.body();
  assert.deepEqual(source, await readFile(resolve(PUBLIC, 'admin/turn.js')));
  report.moduleSha256 = createHash('sha256').update(source).digest('hex');
  return fixture;
}
async function setHidden(page, hidden) {
  await page.evaluate((value) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}
async function poll(fixture, trigger = 'timer') {
  const { page, requests } = fixture;
  const before = requests.length;
  if (trigger === 'visible') {
    await setHidden(page, true);
    await page.clock.fastForward(120000);
    assert.equal(requests.length, before);
  }
  const response = page.waitForResponse((item) => new URL(item.url()).pathname === PATH);
  if (trigger === 'visible') await setHidden(page, false);
  else await page.clock.fastForward(60000);
  assert.equal((await response).status(), fixture.status);
  await page.locator('#turn-form[aria-busy="false"]').waitFor();
  assert.equal(requests.length, before + 1);
  assert.equal(requests.at(-1).method, 'GET');
}
async function observe(fixture, trigger) {
  const result = await fixture.page.evaluate(() => {
    const field = (id) => document.getElementById('turn-' + id);
    const status = field('status');
    return { message: status.textContent, error: status.dataset.error, color: getComputedStyle(status).color,
      total: field('total').textContent, remaining: field('remaining').textContent, percent: field('percent').textContent,
      state: field('state').textContent, reason: field('reason').textContent, warning: field('warning').value,
      saveDisabled: field('save').disabled, reloadDisabled: field('reload').disabled, refreshDisabled: field('refresh').disabled };
  });
  report.recovery.push({ trigger, request: fixture.requests.length, method: fixture.requests.at(-1).method, status: fixture.status, ...result });
  return result;
}
async function screenshot(page, name) {
  const file = resolve(OUTPUT, `${name}.png`);
  await page.screenshot({ path: file, fullPage: true, animations: 'disabled' });
  report.screenshots.push(file);
}

try {
  await mkdir(OUTPUT, { recursive: true });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  report.browser = browser.version();

  const unauthenticated = await openFixture(base, { token: null });
  await waitStatus(unauthenticated.page, '请先在内容工作台');
  assert.equal(unauthenticated.requests.length, 0);
  assert.equal(await unauthenticated.page.locator('#turn-total').textContent(), '—');
  assert.equal(await unauthenticated.page.locator('#turn-login-link').isVisible(), true);
  assert.equal(await unauthenticated.page.locator('#turn-login-link').textContent(), '前往内容工作台登录');
  assert.equal(await unauthenticated.page.locator('#turn-login-link').getAttribute('href'), '/admin/index.html');
  assert.equal(await unauthenticated.page.getByRole('button', { name: '保存保护设置' }).isDisabled(), true);
  // Real two-tab cross-tab login sync on TURN page.
  const turnAuthTab = await unauthenticated.context.newPage();
  await turnAuthTab.goto(`${base}/admin/turn.html`, { waitUntil: 'domcontentloaded' });
  await turnAuthTab.evaluate((token) => {
    localStorage.setItem('sveltia-cms.user', JSON.stringify({ backendName: 'github', id: 2, login: 'turn-admin', token }));
  }, TOKEN);
  await waitStatus(unauthenticated.page, '已加载最新用量');
  assert.equal(await unauthenticated.page.locator('#turn-login-link').isVisible(), false);
  // Same-account unrelated storage write must preserve dirty TURN edits.
  await unauthenticated.page.getByLabel('预警阈值（%）').fill('72');
  const beforeTurnNoise = unauthenticated.requests.length;
  await turnAuthTab.evaluate((token) => {
    localStorage.setItem('sveltia-cms.user', JSON.stringify({ backendName: 'github', id: 2, login: 'turn-admin', token, avatarURL: 'https://example.test/b.png' }));
  }, TOKEN);
  await unauthenticated.page.waitForTimeout(200);
  assert.equal(unauthenticated.requests.length, beforeTurnNoise);
  assert.equal(await unauthenticated.page.getByLabel('预警阈值（%）').inputValue(), '72');
  await turnAuthTab.close();
  pass('Missing CMS token shows workbench login link, recovers across tabs and protects same-account dirty edits');

  for (const [status, message] of [[401, '请先在内容工作台'], [403, '没有本站内容仓库'], [503, 'TURN 监控暂不可用']]) {
    const fixture = await openFixture(base, { status });
    await waitStatus(fixture.page, message);
    assert.equal(await fixture.page.locator('#turn-total').textContent(), '—');
    assert.equal(await fixture.page.locator('#turn-login-link').isVisible(), status === 401);
    assert.equal(await fixture.page.getByRole('progressbar').count(), 0);
    assert.equal(await fixture.page.locator('body').innerText().then((text) => text.includes('fixture-secret')), false);
    pass(`HTTP ${status} displays a usable error, login-link=${status === 401}, without zero usage or private upstream details`);
  }

  report.recovery = [];
  for (const firstRead of [true, false]) {
    for (const trigger of ['timer', 'visible']) {
      const fixture = await openFixture(base, { clock: true, status: firstRead ? 503 : 200 });
      const { page } = fixture;
      await waitStatus(page, firstRead ? '监控暂不可用' : '已加载最新');
      const initial = await observe(fixture, 'load');
      if (!firstRead) {
        await page.locator('#turn-warning').fill('73');
        fixture.status = 503;
        await poll(fixture);
      }
      const failure = firstRead ? initial : await observe(fixture, 'timer');
      assert.equal(failure.error, 'true');
      assert.match(failure.message, /监控暂不可用/);
      assert.equal(failure.total, firstRead ? '—' : '450 GB');
      await poll(fixture);
      const repeated = await observe(fixture, 'timer');
      assert.deepEqual(repeated, failure);

      fixture.status = 200;
      if (trigger === 'visible') {
        Object.assign(fixture.value.usage, { sharedEgressBytes: 900e9, remainingBytes: 100e9, percent: 90 });
        Object.assign(fixture.value.protection, { state: 'stopped', reason: 'turn-budget-exhausted' });
      }
      await poll(fixture, trigger);
      const restored = await observe(fixture, trigger);
      assert.equal(restored.warning, firstRead ? '80' : '73');
      assert.equal(restored.saveDisabled || restored.reloadDisabled || restored.refreshDisabled, false);
      assert.equal(restored.state, trigger === 'visible' ? '已停止签发' : '正常签发');
      assert.equal(restored.total, trigger === 'visible' ? '900 GB' : '450 GB');
      assert.equal(restored.remaining, trigger === 'visible' ? '100 GB' : '550 GB');
      assert.equal(restored.percent, trigger === 'visible' ? '90% 已用' : '45% 已用');
      assert.doesNotMatch(restored.message, /监控暂不可用/);
      assert.equal(restored.error, 'false');
      assert.notEqual(restored.color, failure.color);
      await fixture.context.close();
      contexts.delete(fixture.context);
    }
  }
  pass('Initial and polling 503s persist until timer or foreground recovery, preserving edits and the 900 GB stop');

  const monitoring = await openFixture(base, { clock: true, status: 503 });
  await waitStatus(monitoring.page, '监控暂不可用');
  monitoring.status = 200;
  Object.assign(monitoring.value.protection, { state: 'warning', reason: 'ready' });
  Object.assign(monitoring.value.usage, { sharedEgressBytes: 810e9, percent: 81, remainingBytes: 190e9 });
  await poll(monitoring);
  const warning = await observe(monitoring, 'timer');
  assert.equal(warning.state, '接近保护阈值');
  assert.equal(warning.error, 'false');
  monitoring.status = 503;
  await poll(monitoring);
  monitoring.status = 200;
  Object.assign(monitoring.value.protection, { state: 'unavailable', reason: 'turn-analytics-unavailable', lastError: 'turn-analytics-unavailable' });
  await poll(monitoring);
  const unavailable = await observe(monitoring, 'timer');
  assert.doesNotMatch(unavailable.message, /监控暂不可用/);
  assert.equal(unavailable.state, '暂停签发');
  assert.match(unavailable.reason, /官方用量暂不可用/);
  assert.equal(unavailable.error, 'false');
  Object.assign(monitoring.value.protection, { state: 'disabled', reason: 'turn-disabled' });
  await poll(monitoring);
  const disabled = await observe(monitoring, 'timer');
  assert.equal(disabled.state, '已关闭签发');
  assert.match(disabled.reason, /官方用量暂不可用/);
  pass('Successful GET clears its previous failure without hiding a warning or the current sync error');

  const editing = await openFixture(base, { clock: true });
  await waitStatus(editing.page, '已加载最新');
  await editing.page.locator('#turn-warning').fill('74');
  editing.status = 502;
  await editing.page.locator('#turn-refresh').click();
  await waitStatus(editing.page, 'Cloudflare 返回异常');
  editing.status = 200;
  await poll(editing);
  const failedRefresh = await observe(editing, 'timer');
  assert.match(failedRefresh.message, /Cloudflare 返回异常/);
  assert.equal(failedRefresh.error, 'true');
  assert.equal(failedRefresh.warning, '74');
  assert.equal(failedRefresh.saveDisabled, false);
  pass('A background read does not claim a failed manual sync succeeded');

  editing.abortSave = true;
  await editing.page.locator('#turn-save').click();
  await waitStatus(editing.page, '保存结果');
  assert.equal(editing.requests.at(-1).method, 'PUT');
  assert.equal(await editing.page.locator('#turn-save').isDisabled(), true);
  editing.status = 503;
  await poll(editing);
  editing.status = 200;
  editing.value.settings.revision++;
  await poll(editing, 'visible');
  const unknown = await observe(editing, 'visible');
  assert.match(unknown.message, /保存结果/);
  assert.doesNotMatch(unknown.message, /监控暂不可用/);
  assert.equal(unknown.error, 'true');
  assert.equal(unknown.saveDisabled, true);
  assert.equal(unknown.warning, '74');
  await editing.page.locator('#turn-reload').click();
  await waitStatus(editing.page, '已加载最新');
  assert.equal(await editing.page.locator('#turn-save').isEnabled(), true);
  assert.equal(await editing.page.locator('#turn-warning').inputValue(), '80');
  pass('An unknown save result requires explicit reload across failed and successful background reads');

  const normal = await openFixture(base, { clock: true });
  const page = normal.page;
  await waitStatus(page, '已加载最新用量');
  assert.equal(await page.locator('#turn-total').textContent(), '450 GB');
  assert.equal(await page.locator('#turn-remaining').textContent(), '550 GB');
  assert.equal(await page.locator('#turn-quota').textContent(), '1,000 GB');
  assert.equal(await page.locator('#turn-account-egress').textContent(), '400 GB');
  assert.equal(await page.locator('#turn-sfu-egress').textContent(), '50 GB');
  assert.equal(await page.locator('#turn-active').textContent(), '4 个 · 撤销已受理 2 个');
  assert.equal(await page.locator('#turn-site-egress').textContent(), '350 GB');
  assert.equal(await page.locator('#turn-account-ingress').textContent(), '200 GB');
  assert.equal(await page.getByRole('progressbar').getAttribute('aria-valuetext'), '已使用 45%，估算剩余 550 GB');
  assert.equal(await page.locator('#turn-history-body tr').count(), 2);
  const receipt = (await page.evaluate(() => window.__turnRequests))[0];
  assert.deepEqual(receipt, { path: PATH, method: 'GET', cache: 'no-store', credentials: 'same-origin', redirect: 'error', hasSignal: true, authorization: `Bearer ${TOKEN}`, aborted: false });
  await screenshot(page, 'desktop-normal');
  pass('Official usage, decimal GB, shared allowance, ingress and accessible progress render from API data');
  const legacyValue = sample();
  delete legacyValue.usage.sfuEgressBytes;
  delete legacyValue.usage.sfuIngressBytes;
  const legacySfu = await openFixture(base, { value: legacyValue });
  await waitStatus(legacySfu.page, '已加载最新');
  assert.equal(await legacySfu.page.locator('#turn-sfu-egress').textContent(), '—');
  pass('Older snapshots keep missing SFU usage unknown');
  const invalidSfuValue = sample();
  invalidSfuValue.usage.sfuEgressBytes = -1;
  const invalidSfu = await openFixture(base, { value: invalidSfuValue });
  await waitStatus(invalidSfu.page, '服务返回格式异常');
  assert.equal(await invalidSfu.page.locator('#turn-total').textContent(), '—');
  pass('Malformed SFU usage cannot masquerade as a valid shared estimate');
  const missingRevocationValue = sample();
  delete missingRevocationValue.protection.revocationAccepted;
  const missingRevocation = await openFixture(base, { value: missingRevocationValue });
  await waitStatus(missingRevocation.page, '已加载最新');
  assert.equal(await missingRevocation.page.locator('#turn-active').textContent(), '4 个 · 撤销已受理 — 个');
  pass('Missing revocation acceptance metadata stays unknown');
  const invalidRevocationValue = sample();
  invalidRevocationValue.protection.revocationAccepted = 5;
  const invalidRevocation = await openFixture(base, { value: invalidRevocationValue });
  await waitStatus(invalidRevocation.page, '服务返回格式异常');
  assert.equal(await invalidRevocation.page.locator('#turn-total').textContent(), '—');
  pass('Revocation acceptance cannot exceed the unexpired credential registry');
  const fixedTimeValue = sample();
  fixedTimeValue.usage.updatedAtMs = Date.UTC(2026, 10, 12, 1, 2);
  const fixedTime = await openFixture(base, { value: fixedTimeValue, forceUtc: true });
  await waitStatus(fixedTime.page, '已加载最新');
  assert.equal(await fixedTime.page.locator('#turn-updated').textContent(), '11/12 09:02:00 UTC+8');
  pass('UTC+8 timestamps stay consistent when browser locale formatting forces UTC');

  await page.getByLabel('预警阈值（%）').fill('75');
  assert.equal(await page.locator('#turn-dirty-hint').isVisible(), true);
  const requestsBeforeDirtyReload = normal.requests.length;
  await page.locator('#turn-reload').click();
  await page.locator('#turn-reload-confirm[open]').waitFor({ state: 'visible' });
  await page.locator('#turn-reload-cancel').click();
  assert.equal(await page.locator('#turn-reload-confirm[open]').count(), 0);
  assert.equal(normal.requests.length, requestsBeforeDirtyReload);
  assert.equal(await page.getByLabel('预警阈值（%）').inputValue(), '75');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'turn-reload');
  await page.locator('#turn-reload').click();
  await page.locator('#turn-reload-confirm[open]').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#turn-reload-confirm[open]').count(), 0);
  assert.equal(normal.requests.length, requestsBeforeDirtyReload);
  assert.equal(await page.getByLabel('预警阈值（%）').inputValue(), '75');
  await page.locator('#turn-reload').click();
  await page.locator('#turn-reload-confirm[open]').waitFor({ state: 'visible' });
  const reloadResponse = page.waitForResponse((item) => new URL(item.url()).pathname === PATH);
  await page.locator('#turn-reload-proceed').click();
  await reloadResponse;
  await page.locator('#turn-form[aria-busy="false"]').waitFor();
  await waitStatus(page, '已加载最新用量');
  assert.equal(normal.requests.length, requestsBeforeDirtyReload + 1);
  assert.equal(await page.getByLabel('预警阈值（%）').inputValue(), '80');
  assert.equal(await page.locator('#turn-dirty-hint').isVisible(), false);
  pass('Dirty non-conflict reload asks confirmation, cancel/Escape sends zero requests and keeps edits, confirm reloads');

  await page.getByLabel('预警阈值（%）').fill('75');
  normal.value.usage.sharedEgressBytes = 500e9;
  normal.value.usage.percent = 50;
  normal.value.usage.remainingBytes = 500e9;
  await page.getByRole('button', { name: '同步官方用量' }).click();
  await waitStatus(page, '已完成官方用量同步');
  assert.equal(await page.getByLabel('预警阈值（%）').inputValue(), '75');
  assert.equal(normal.requests.at(-1).method, 'POST');
  assert.equal(normal.requests.at(-1).body, null);
  await page.getByRole('button', { name: '保存保护设置' }).click();
  await waitStatus(page, '保护设置已保存');
  assert.deepEqual(normal.requests.at(-1).body, { revision: 0, enabled: true, warningPercent: 75, stopPercent: 90, credentialTtlSeconds: 300 });
  assert.equal(await page.locator('#turn-revision').textContent(), '版本 1');
  pass('Official refresh preserves edits and save sends the complete revision-checked settings');

  normal.status = 400;
  await page.getByRole('button', { name: '保存保护设置' }).click();
  await waitStatus(page, '设置输入有误');
  assert.equal(await page.getByRole('button', { name: '保存保护设置' }).isEnabled(), true);
  normal.status = 409;
  await page.getByRole('button', { name: '保存保护设置' }).click();
  await waitStatus(page, '保护设置已被更新');
  assert.equal(await page.getByRole('button', { name: '保存保护设置' }).isDisabled(), true);
  normal.status = 503;
  await poll(normal);
  assert.equal(await page.locator('#turn-save').isDisabled(), true);
  normal.status = 200;
  normal.value.settings.revision = 2;
  normal.value.settings.warningPercent = 76;
  await poll(normal, 'visible');
  await page.locator('#turn-revision').filter({ hasText: '版本 2' }).waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.querySelector('#turn-reload').disabled);
  await waitStatus(page, '保护设置已被更新');
  assert.equal(await page.locator('#turn-status').getAttribute('data-error'), 'true');
  assert.equal(await page.getByRole('button', { name: '保存保护设置' }).isDisabled(), true);
  assert.equal(await page.getByLabel('预警阈值（%）').inputValue(), '75');
  await page.getByRole('button', { name: '重新加载' }).click();
  await waitStatus(page, '已加载最新用量');
  assert.equal(await page.getByRole('button', { name: '保存保护设置' }).isEnabled(), true);
  assert.equal(await page.getByLabel('预警阈值（%）').inputValue(), '76');
  pass('400 validation remains editable and 409 requires explicit reload even after a background status update');

  await page.getByLabel('预警阈值（%）').fill('70');
  normal.value.settings.revision = 3;
  await page.getByRole('button', { name: '同步官方用量' }).click();
  await waitStatus(page, '保护设置已被更新');
  assert.equal(await page.getByLabel('预警阈值（%）').inputValue(), '70');
  assert.equal(await page.getByRole('button', { name: '保存保护设置' }).isDisabled(), true);
  pass('Concurrent configuration change cannot be silently overwritten by dirty fields');

  for (const [state, reason, text] of [['warning', 'ready', '接近保护阈值'], ['stopped', 'turn-budget-exhausted', '已停止签发'], ['unavailable', 'turn-usage-stale', '暂停签发'], ['disabled', 'turn-disabled', '已关闭签发']]) {
    const value = sample();
    value.protection.state = state;
    value.protection.reason = reason;
    value.usage.sharedEgressBytes = state === 'stopped' ? 910e9 : 810e9;
    value.usage.percent = state === 'stopped' ? 91 : 81;
    value.usage.remainingBytes = 1e12 - value.usage.sharedEgressBytes;
    const fixture = await openFixture(base, { value });
    await waitStatus(fixture.page, '已加载最新用量');
    assert.equal(await fixture.page.locator('#turn-state').textContent(), text);
    if (state === 'unavailable') assert.match(await fixture.page.locator('#turn-reason').textContent(), /快照已过期/);
    if (state === 'stopped') await screenshot(fixture.page, 'desktop-stopped');
    pass(`Service protection state ${state} is explicit and reflects the server reason`);
  }

  const missingValue = sample();
  missingValue.usage = null;
  missingValue.billing = null;
  missingValue.configured = { turn: false, analytics: false, billing: false };
  missingValue.protection.state = 'unavailable';
  missingValue.protection.reason = 'turn-not-configured';
  const missing = await openFixture(base, { value: missingValue });
  await waitStatus(missing.page, '已加载最新用量');
  assert.equal(await missing.page.locator('#turn-total').textContent(), '—');
  assert.equal(await missing.page.locator('#turn-config-turn').textContent(), '待配置');
  assert.equal(await missing.page.getByRole('progressbar').count(), 0);
  pass('Unconfigured and missing official usage remain unknown');

  const smallValue = sample();
  smallValue.usage.siteEgressBytes = 16384;
  smallValue.billing.sharedUsageKnown = false;
  const small = await openFixture(base, { value: smallValue });
  await waitStatus(small.page, '已加载最新用量');
  assert.equal(await small.page.locator('#turn-site-egress').textContent(), '<0.01 GB');
  assert.match(await small.page.locator('#turn-billing').textContent(), /共享用量待核实/);
  small.status = 503;
  await small.page.getByRole('button', { name: '重新加载' }).click();
  await waitStatus(small.page, 'TURN 监控暂不可用');
  assert.equal(await small.page.locator('#turn-state').textContent(), '上次状态 · 正常签发');
  pass('Small measured usage stays nonzero and failed refresh marks the previous status explicitly');

  const mobile = await openFixture(base);
  await waitStatus(mobile.page, '已加载最新用量');
  await mobile.page.setViewportSize({ width: 320, height: 900 });
  assert.equal(await mobile.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await screenshot(mobile.page, 'mobile-320');
  await mobile.page.getByLabel('预警阈值（%）').fill('90');
  await mobile.page.getByLabel('停止阈值（%）').fill('85');
  const beforeInvalidSubmit = mobile.requests.length;
  await mobile.page.getByRole('button', { name: '保存保护设置' }).click();
  assert.equal(await mobile.page.getByLabel('停止阈值（%）').evaluate((input) => input.validity.valid), false);
  assert.equal(mobile.requests.length, beforeInvalidSubmit);
  pass('320px layout stays within the viewport and invalid threshold ordering is blocked');

  await mobile.page.evaluate(() => { localStorage.removeItem('sveltia-cms.user'); dispatchEvent(new StorageEvent('storage', { key: 'sveltia-cms.user' })); });
  await waitStatus(mobile.page, '请先在内容工作台');
  assert.equal(await mobile.page.locator('#turn-total').textContent(), '—');
  assert.equal(await mobile.page.locator('#turn-login-link').isVisible(), true);
  assert.equal(await mobile.page.getByRole('button', { name: '保存保护设置' }).isDisabled(), true);
  pass('GitHub logout clears previous usage, shows workbench login link and disables management');

  const lifecycle = await openFixture(base);
  await waitStatus(lifecycle.page, '已加载最新用量');
  await lifecycle.page.clock.install();
  let release;
  let started;
  const requestStarted = new Promise((done) => { started = done; });
  lifecycle.hold = { promise: new Promise((done) => { release = done; }), started, release: () => release() };
  await lifecycle.page.getByRole('button', { name: '同步官方用量' }).click();
  await requestStarted;
  const initialRequests = lifecycle.requests.length;
  await lifecycle.page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide')));
  assert.equal(await lifecycle.page.evaluate(() => window.__turnRequests.at(-1).aborted), true);
  release();
  await lifecycle.page.clock.fastForward(120000);
  assert.equal(lifecycle.requests.length, initialRequests);
  pass('Pagehide aborts the pending request and cancels monitoring timers');
  assert.deepEqual(report.errors, []);
  pass('No browser runtime errors');
} finally {
  for (const hold of heldRequests) hold.release();
  for (const context of contexts) await context.close();
  await browser?.close();
  await new Promise((done) => server.close(done));
  report.completedAt = new Date().toISOString();
  await writeFile(resolve(OUTPUT, 'report.json'), JSON.stringify(report, null, 2));
}
