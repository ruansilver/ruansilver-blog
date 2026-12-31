import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { chromium } from 'playwright';

// Reuse the same isolated data against an archived PUBLIC root for before images.
const BASELINE = process.argv.includes('--baseline');
const PUBLIC = resolve(process.env.ADMIN_PAGES_PUBLIC || 'public');
const OUTPUT = resolve(process.env.ADMIN_PAGES_OUTPUT || `output/s018/admin-pages/${BASELINE ? 'baseline' : 'final'}`);
const TOKEN = 's018-isolated-cms-token';
const NOW = Date.UTC(2026, 10, 19, 0);
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };
const VIEWPORTS = [
  { width: 1440, height: 1000 }, { width: 861, height: 1000 },
  { width: 860, height: 1000 }, { width: 844, height: 390 },
  { width: 640, height: 844 }, { width: 390, height: 844 }, { width: 320, height: 844 },
];
const report = { scope: 'Static production pages and modules in installed Chrome; all management data, login and writes are isolated fixtures. This is viewport emulation, not a real-device result.', baseline: BASELINE, checks: [], layouts: [], requests: [], blockedExternal: [], unexpectedApi: [], errors: [], screenshots: [] };
const pass = (name) => { report.checks.push(name); console.log('PASS — ' + name); };
const contexts = new Set();
let browser;
let base;
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    const file = resolve(PUBLIC, '.' + pathname);
    if (relative(PUBLIC, file).startsWith('..')) throw new Error('outside-public');
    response.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    response.end(await readFile(file));
  } catch { response.writeHead(404); response.end(); }
});
function turnSample() {
  return {
    settings: { revision: 1, enabled: true, warningPercent: 80, stopPercent: 90, credentialTtlSeconds: 300 },
    configured: { turn: true, analytics: true, billing: true },
    usage: { sfuEgressBytes: 50e9, sfuIngressBytes: 25e9, cycleStartAtMs: Date.UTC(2026, 10, 1), cycleEndAtMs: Date.UTC(2026, 11, 1), updatedAtMs: NOW, accountEgressBytes: 400e9, siteEgressBytes: 350e9, accountIngressBytes: 200e9, siteIngressBytes: 150e9, sharedEgressBytes: 450e9, quotaBytes: 1e12, remainingBytes: 550e9, percent: 45, history: [{ date: '2026-11-17', egressBytes: 150e9 }, { date: '2026-11-18', egressBytes: 250e9 }] },
    protection: { state: 'active', reason: 'ready', activeCredentials: 4, revocationAccepted: 2, reservedBytes: 25e9, lastError: null, updatedAtMs: NOW },
    billing: { updatedAtMs: NOW, sharedUsageKnown: true, source: 'cloudflare-billable-usage', status: 'daily-estimate' },
  };
}
async function openFixture(kind, signedIn = true, viewport = VIEWPORTS[0]) {
  const context = await browser.newContext({ viewport, timezoneId: 'UTC', reducedMotion: 'reduce', serviceWorkers: 'block' });
  contexts.add(context);
  await context.addInitScript(({ token, now }) => {
    if (token) localStorage.setItem('sveltia-cms.user', JSON.stringify({ token }));
    const NativeDate = Date;
    window.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
  }, { token: signedIn ? TOKEN : null, now: NOW });
  const fixture = { context, kind, signedIn, translation: { revision: 1, baseUrl: 'https://models.example.test/v1', hasApiKey: true, model: 'chat-main', dailyLimit: 1000, minuteLimit: 20, usage: { day: '2026-11-19', attempts: 218 } }, turn: turnSample(), requests: [] };
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== base) { report.blockedExternal.push({ origin: url.origin, path: url.pathname, method: request.method() }); return route.abort(); }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    if (url.pathname !== '/api/transfer/admin/' + kind) { report.unexpectedApi.push({ path: url.pathname, method: request.method() }); return route.abort(); }
    const receipt = { kind, signedIn, path: url.pathname, method: request.method(), authorizationMatchesFixture: request.headers().authorization === 'Bearer ' + TOKEN, body: request.postDataJSON(), fixtureOnly: true };
    fixture.requests.push(receipt); report.requests.push(receipt);
    if (request.method() === 'PUT') {
      if (kind === 'translation') fixture.translation = { ...fixture.translation, ...request.postDataJSON(), revision: fixture.translation.revision + 1 };
      else fixture.turn.settings = { ...request.postDataJSON(), revision: fixture.turn.settings.revision + 1 };
    }
    return route.fulfill({ contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(fixture[kind]) });
  });
  fixture.page = await context.newPage();
  fixture.page.on('pageerror', (error) => report.errors.push(error.message));
  await fixture.page.goto(base + '/admin/' + kind + '.html', { waitUntil: 'domcontentloaded' });
  await fixture.page.getByRole('status').filter({ hasText: signedIn ? (kind === 'turn' ? '已加载最新用量' : '已加载最新配置') : '请先在内容工作台' }).waitFor();
  return fixture;
}
async function screenshot(page, name) {
  const path = join(OUTPUT, name + '.png');
  await page.screenshot({ path, fullPage: true, animations: 'disabled' });
  report.screenshots.push({ path, viewport: page.viewportSize() });
}
async function measure(page, kind) {
  return page.evaluate((kind) => {
    const rect = (selector) => { const node = document.querySelector(selector); const b = node.getBoundingClientRect(); return { top: b.top + scrollY, bottom: b.bottom + scrollY, left: b.left, right: b.right, width: b.width, height: b.height }; };
    const columns = (selector) => { const node = document.querySelector(selector); return node ? getComputedStyle(node).gridTemplateColumns.split(' ').length : null; };
    const visible = (node) => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden';
    const controls = [...document.querySelectorAll('main button, main input:not([type=checkbox]), main select, .rs-status-link, .turn-toggle, .rs-admin-nav a, .rs-admin-mobile-menu summary')].filter(visible).map((node) => ({ id: node.id || node.tagName, isInput: ['INPUT', 'SELECT', 'TEXTAREA'].includes(node.tagName), ...rectFor(node), fontSize: parseFloat(getComputedStyle(node).fontSize) }));
    function rectFor(node) { const r = node.getBoundingClientRect(); return { width: r.width, height: r.height }; }
    const result = { kind, viewport: { width: innerWidth, height: innerHeight }, scrollWidth: document.documentElement.scrollWidth, controls, mainPaddingBottom: parseFloat(getComputedStyle(document.querySelector('main')).paddingBottom), bodyCanvas: getComputedStyle(document.body).backgroundColor, main: rect('main'), nav: rect('.rs-admin-nav'), reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches, runningAnimations: document.getAnimations().filter((a) => a.playState === 'running').length };
    if (kind === 'translation') result.order = { form: rect('#translation-form'), summary: rect('.translation-summary'), auth: rect('.translation-auth-note'), asideColumns: columns('.translation-aside') };
    else result.order = { totalsColumns: columns('.turn-totals'), detailsColumns: columns('.turn-detail-grid'), thresholdsColumns: columns('.turn-threshold-inputs'), budget: rect('.turn-budget'), form: rect('#turn-form'), traffic: rect('[aria-labelledby=turn-traffic-title]'), history: rect('#turn-history'), historyScrollWidth: document.querySelector('#turn-history').scrollWidth, historyClientWidth: document.querySelector('#turn-history').clientWidth };
    return result;
  }, kind);
}

try {
  await mkdir(OUTPUT, { recursive: true });
  report.inputPublicRoot = PUBLIC;
  report.inputFiles = await Promise.all((await readdir(join(PUBLIC, 'admin'))).filter((name) => /\.(css|html|js)$/.test(name)).sort().map(async (name) => {
    const bytes = await readFile(join(PUBLIC, 'admin', name));
    return { path: 'admin/' + name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  }));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  base = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  report.browser = browser.version();
  for (const kind of ['translation', 'turn']) {
    const fixture = await openFixture(kind);
    const page = fixture.page;
    for (const viewport of VIEWPORTS) {
      await page.setViewportSize(viewport);
      await page.evaluate(() => scrollTo(0, 0));
      const layout = await measure(page, kind);
      report.layouts.push(layout);
      await screenshot(page, `${kind}-${viewport.width}x${viewport.height}`);
      if (BASELINE) continue;
      assert.ok(layout.scrollWidth <= viewport.width, `${kind} overflows at ${viewport.width}`);
      assert.ok(layout.main.top >= layout.nav.height, `${kind} is covered by fixed navigation`);
      assert.ok(layout.controls.every(({ width, height }) => width >= 44 && height >= 44), `${kind} has a touch target under 44px: ${JSON.stringify(layout.controls.filter(({ width, height }) => width < 44 || height < 44))}`);
      assert.ok(layout.controls.filter(({ isInput }) => isInput).every(({ fontSize }) => fontSize >= 16), `${kind} has an input below 16px`);
      assert.ok(layout.mainPaddingBottom >= 24);
      assert.ok(layout.reducedMotion && layout.runningAnimations === 0);
      if (kind === 'translation' && viewport.width <= 860) {
        assert.ok(layout.order.summary.bottom <= layout.order.form.top && layout.order.form.bottom <= layout.order.auth.top, 'Translation mobile reading order is saved summary, form, authorization (primary P001 spec §5)');
      }
      if (kind === 'turn' && viewport.width <= 640) {
        assert.equal(layout.order.totalsColumns, 1);
        assert.equal(layout.order.detailsColumns, 1);
        assert.equal(layout.order.thresholdsColumns, 1);
        assert.ok(layout.order.budget.bottom <= layout.order.form.top && layout.order.form.bottom <= layout.order.traffic.top, 'TURN mobile reading order is budget and sync summary, thresholds, traffic');
        assert.ok(layout.order.history.left >= 0 && layout.order.history.right <= viewport.width);
      }
      if (kind === 'turn' && viewport.width > 640 && viewport.width <= 860) assert.equal(layout.order.detailsColumns, 2);
      pass(`${kind} ${viewport.width}×${viewport.height}: layout, information order, controls, safe-area base spacing and reduced motion`);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.rs-admin-mobile-menu summary').focus();
    await page.keyboard.press('Enter');
    await screenshot(page, kind + '-mobile-menu');
    if (!BASELINE) {
      assert.equal(await page.locator('.rs-admin-mobile-menu').getAttribute('open'), '');
      const menu = await page.locator('.rs-admin-mobile-menu-panel').boundingBox();
      assert.ok(menu.x >= 0 && menu.x + menu.width <= 390);
      await page.keyboard.press('Tab');
      assert.ok(await page.evaluate(() => { const s = getComputedStyle(document.activeElement); return parseFloat(s.outlineWidth) >= 2 && s.outlineStyle !== 'none'; }));
      await page.locator('.rs-admin-mobile-menu summary').press('Enter');
      const input = page.locator(kind === 'translation' ? '#translation-base-url' : '#turn-warning');
      await input.focus();
      assert.ok(await input.evaluate((node) => { const s = getComputedStyle(node); return parseFloat(s.outlineWidth) >= 2 && s.outlineStyle !== 'none'; }));
      if (kind === 'turn') {
        const history = page.locator('#turn-history');
        assert.equal(await history.getAttribute('tabindex'), '0');
        await history.focus();
        const scrollTest = await history.evaluate((node) => {
          node.querySelector('table').style.minWidth = '600px';
          node.scrollLeft = 100;
          return { scrolled: node.scrollLeft > 0, outer: document.documentElement.scrollWidth, viewport: innerWidth };
        });
        assert.ok(scrollTest.scrolled && scrollTest.outer <= scrollTest.viewport);
        await history.locator('table').evaluate((node) => node.style.removeProperty('min-width'));
      }
      pass(`${kind}: keyboard navigation, visible focus and contained table scrolling`);
      assert.match(await page.locator('meta[name=viewport]').getAttribute('content'), /viewport-fit=cover/);
      const cdp = await fixture.context.newCDPSession(page);
      let supportsSafeArea = true;
      try { await cdp.send('Emulation.setSafeAreaInsets', { insets: { top: 20, left: 12, right: 14, bottom: 34 } }); }
      catch (error) {
        if (!/wasn't found|not found|Unknown method/.test(error.message)) throw error;
        supportsSafeArea = false; report.safeAreaProtocolUnsupported = error.message;
      }
      if (supportsSafeArea) {
        await page.evaluate(() => scrollTo(0, 0));
        const safeArea = await page.evaluate(() => {
          const main = getComputedStyle(document.querySelector('main'));
          const nav = document.querySelector('.rs-admin-nav').getBoundingClientRect();
          return { paddingBottom: parseFloat(main.paddingBottom), paddingLeft: parseFloat(main.paddingLeft), paddingRight: parseFloat(main.paddingRight), navHeight: nav.height, pageWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth };
        });
        report.safeAreaEmulation ??= []; report.safeAreaEmulation.push({ kind, requestedInsets: { top: 20, left: 12, right: 14, bottom: 34 }, ...safeArea });
        assert.ok(safeArea.paddingBottom >= 34 + 24);
        assert.ok(safeArea.paddingLeft >= 12 + 16 && safeArea.paddingRight >= 14 + 16);
        assert.ok(safeArea.navHeight >= 20 + 60);
        assert.ok(safeArea.pageWidth <= safeArea.viewportWidth);
        await screenshot(page, kind + '-emulated-safe-area');
        await cdp.send('Emulation.setSafeAreaInsets', { insets: { top: 0, left: 0, right: 0, bottom: 0 } });
        pass(kind + ': emulated safe-area insets add to content gutters, bottom spacing and navigation height');
      }
      await cdp.detach();
    }
    await fixture.context.close(); contexts.delete(fixture.context);
    const signedOut = await openFixture(kind, false, { width: 390, height: 844 });
    await screenshot(signedOut.page, kind + '-signed-out');
    assert.equal(signedOut.requests.length, 0);
    if (!BASELINE) {
      const loginBox = await signedOut.page.locator(kind === 'translation' ? '#translation-login-link' : '#turn-login-link').boundingBox();
      assert.ok(loginBox && loginBox.width >= 44 && loginBox.height >= 44, `${kind} signed-out login link is at least 44px`);
    }
    await signedOut.context.close(); contexts.delete(signedOut.context);
    pass(kind + ': signed-out state sends no management request');
  }
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.unexpectedApi, []);
  assert.deepEqual(report.blockedExternal, []);
  assert.ok(report.requests.length > 0 && report.requests.every((r) => r.fixtureOnly && r.authorizationMatchesFixture));
  report.complete = true;
} catch (error) {
  report.complete = false; report.failure = { message: error.message, stack: error.stack };
  console.error(error); process.exitCode = 1;
} finally {
  for (const context of contexts) await context.close().catch(() => {});
  if (browser) await browser.close();
  if (server.listening) { server.closeAllConnections(); await new Promise((done) => server.close(done)); }
  await mkdir(OUTPUT, { recursive: true });
  await writeFile(join(OUTPUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log('Report ' + join(OUTPUT, 'report.json'));
}
