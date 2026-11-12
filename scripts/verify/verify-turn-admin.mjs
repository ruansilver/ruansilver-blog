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
  page.on('pageerror', (error) => report.errors.push(error.message));
  const fixture = { page, context, value: options.value ?? sample(), status: options.status ?? 200, requests: [], hold: null };
  await page.route('**/api/transfer/admin/turn**', async (route) => {
    const request = route.request();
    fixture.requests.push({ method: request.method(), path: new URL(request.url()).pathname, body: request.postDataJSON() });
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
  return fixture;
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
  assert.equal(await unauthenticated.page.getByRole('button', { name: '保存保护设置' }).isDisabled(), true);
  pass('Missing CMS token requires login and sends no management request');

  for (const [status, message] of [[401, '请先在内容工作台'], [403, '没有本站内容仓库'], [503, 'TURN 监控暂不可用']]) {
    const fixture = await openFixture(base, { status });
    await waitStatus(fixture.page, message);
    assert.equal(await fixture.page.locator('#turn-total').textContent(), '—');
    assert.equal(await fixture.page.getByRole('progressbar').count(), 0);
    assert.equal(await fixture.page.locator('body').innerText().then((text) => text.includes('fixture-secret')), false);
    pass(`HTTP ${status} displays a usable error without zero usage or private upstream details`);
  }

  const normal = await openFixture(base);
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
  normal.status = 200;
  normal.value.settings.revision = 2;
  normal.value.settings.warningPercent = 76;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.locator('#turn-revision').filter({ hasText: '版本 2' }).waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.querySelector('#turn-reload').disabled);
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
  assert.equal(await mobile.page.getByRole('button', { name: '保存保护设置' }).isDisabled(), true);
  pass('GitHub logout clears previous usage and disables management');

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
