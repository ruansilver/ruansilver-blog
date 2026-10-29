import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, relative, resolve } from 'node:path';
import { chromium } from 'playwright';

// Isolated network controls; the live check still requests the production fonts.
const dist = resolve('dist');
const output = resolve('output/font-loading', `run-${process.pid}`);
const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const report = { pid: process.pid, startedAt: new Date().toISOString(), checks: [], pages: [] };
const server = createServer(async (request, response) => {
  try {
    let pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    if (pathname.endsWith('/')) pathname += 'index.html';
    const file = resolve(dist, '.' + pathname);
    if (relative(dist, file).startsWith('..')) throw new Error('outside dist');
    const body = await readFile(file);
    response.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' });
    response.end(body);
  } catch { response.writeHead(404); response.end(); }
});
let browser, base, current;
const selectors = { '/': '.hero-tools', '/about/': '.about-tools', '/transfer/': '#transfer-app', '/clock/': '#clock-app', '/focus/': '#focus-app' };
const paths = ['/transfer/', '/', '/about/', '/clock/', '/focus/'];
const snapshot = (page) => page.evaluate(() => ({
  path: location.pathname, readyState: document.readyState, theme: document.documentElement.dataset.theme,
  js: document.documentElement.classList.contains('js'), app: Boolean(document.querySelector('#transfer-app')),
  controllerReady: document.querySelector('#transfer-app')?.dataset.controllerReady,
  loaderDisplay: document.querySelector('#loader') && getComputedStyle(document.querySelector('#loader')).display,
  fontFamily: document.body ? getComputedStyle(document.body).fontFamily : null,
  links: [...document.querySelectorAll('link[href^="https://fonts.googleapis.com/"]')].map((link) => ({ href: link.href, rel: link.rel, sheet: Boolean(link.sheet) })),
  navigation: performance.getEntriesByType('navigation').map((entry) => entry.toJSON()),
}));
async function fresh(path, mode, theme = 'light', javaScriptEnabled = true) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, javaScriptEnabled });
  context.setDefaultTimeout(20_000);
  const page = await context.newPage();
  current = { path, mode, theme, javaScriptEnabled, events: [], errors: [], held: [], released: false };
  const entry = current;
  report.pages.push(entry);
  const record = (kind, data = {}) => entry.events.push({ kind, atMs: Date.now(), ...data });
  page.on('pageerror', (error) => entry.errors.push(error.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable'); await cdp.send('Page.enable');
  await cdp.send('Page.setLifecycleEventsEnabled', { enabled: true });
  const urls = new Map();
  const pendingFonts = new Set();
  const pendingFontFiles = new Set();
  cdp.on('Network.requestWillBeSent', (event) => {
    const url = new URL(event.request.url);
    urls.set(event.requestId, url.origin + url.pathname);
    if (url.origin === 'https://fonts.googleapis.com') pendingFonts.add(event.requestId);
    if (url.href === 'https://fonts.gstatic.com/s083-held.woff2') pendingFontFiles.add(event.requestId);
    entry.pendingFontCss = [...pendingFonts];
    entry.pendingFontFiles = [...pendingFontFiles];
    record('request', { id: event.requestId, path: urls.get(event.requestId), type: event.type, frameId: event.frameId, loaderId: event.loaderId });
  });
  cdp.on('Network.loadingFinished', (event) => { pendingFonts.delete(event.requestId); pendingFontFiles.delete(event.requestId); entry.pendingFontCss = [...pendingFonts]; entry.pendingFontFiles = [...pendingFontFiles]; record('finished', { id: event.requestId, path: urls.get(event.requestId) }); });
  cdp.on('Network.loadingFailed', (event) => { pendingFonts.delete(event.requestId); pendingFontFiles.delete(event.requestId); entry.pendingFontCss = [...pendingFonts]; entry.pendingFontFiles = [...pendingFontFiles]; record('failed', { id: event.requestId, path: urls.get(event.requestId), error: event.errorText }); });
  cdp.on('Page.lifecycleEvent', (event) => record('lifecycle', { name: event.name, frameId: event.frameId, loaderId: event.loaderId }));
  page.on('console', (message) => {
    if (message.text().startsWith('FONT_DOM ')) record('dom', JSON.parse(message.text().slice(9)));
  });
  await context.addInitScript((theme) => {
    localStorage.setItem('rs-theme', theme);
    const emit = (name) => console.info('FONT_DOM ' + JSON.stringify({ name, path: location.pathname, readyState: document.readyState,
      theme: document.documentElement?.dataset.theme, app: Boolean(document.querySelector('#transfer-app')),
      ready: document.querySelector('#transfer-app')?.dataset.controllerReady }));
    for (const name of ['DOMContentLoaded', 'readystatechange', 'astro:before-preparation', 'astro:after-preparation', 'astro:before-swap', 'astro:after-swap', 'astro:page-load']) {
      document.addEventListener(name, () => emit(name));
    }
    window.addEventListener('load', () => emit('load'));
    const seen = new WeakSet();
    const observer = new MutationObserver(() => {
      for (const node of document.querySelectorAll('body, #transfer-app[data-controller-ready=true]')) {
        if (!seen.has(node)) { seen.add(node); emit(node.tagName === 'BODY' ? 'body-parsed' : 'controller-ready'); }
      }
    });
    observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-controller-ready'] });
  }, theme);
  const routes = [];
  if (mode === 'font-file') await context.route('https://fonts.gstatic.com/s083-held.woff2', (route) => {
    routes.push(route); record('font-file-held');
  });
  if (mode !== 'live') await context.route('https://fonts.googleapis.com/**', async (route) => {
    record('font-intercepted');
    if (mode === 'failure') { await route.abort('failed'); return; }
    if (mode === 'font-file') {
      // A causal subresource gate, separate from the original-font network checks below.
      await route.fulfill({ status: 200, contentType: 'text/css', body: "@font-face{font-family:'Noto Sans SC';font-weight:100 900;font-display:swap;src:url('https://fonts.gstatic.com/s083-held.woff2') format('woff2')}" });
      return;
    }
    routes.push(route); entry.held.push(new URL(route.request().url()).pathname);
  });
  const release = async (success = false) => {
    entry.released = true; record('font-release', { success });
    for (const route of routes.splice(0)) {
      if (success) await route.continue(); else await route.abort('failed');
    }
  };
  try {
    record('goto-start');
    await page.goto(base + path, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    record('goto-complete');
    return { page, context, entry, release };
  } catch (error) {
    entry.failureSnapshot = await snapshot(page).catch(() => ({ unavailable: true }));
    await release(); await context.close(); throw error;
  }
}
async function usable(page, path, theme) {
  await page.locator(selectors[path]).waitFor({ state: 'visible' });
  await page.waitForFunction((selector) => {
    const node = document.querySelector(selector), loader = document.getElementById('loader');
    if (!node || !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    return !loader || getComputedStyle(loader).display === 'none';
  }, selectors[path]);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme);
  if (path === '/transfer/') {
    await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    await page.getByLabel('房间码', { exact: true }).fill('bad');
    await page.getByLabel('房间码', { exact: true }).press('Enter');
    await page.waitForSelector('#transfer-room-code[aria-invalid=true]');
    const request = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/api/transfer/rooms');
    await page.getByRole('button', { name: '创建房间', exact: true }).click();
    await request;
    // This static host deliberately returns 404; room creation is tested by the signed runtime suite.
    await page.waitForSelector('#transfer-app[data-screen=error]');
  }
}
async function loadedFont(page, text) {
  const result = await page.waitForFunction(async (text) => {
    const faces = await document.fonts.load('400 16px "IBM Plex Mono"', text);
    return faces.length > 0 && faces.every((face) => face.status === 'loaded')
      && document.fonts.check('400 16px "IBM Plex Mono"', text)
      ? faces.map((face) => ({ family: face.family, status: face.status })) : false;
  }, text);
  return result.jsonValue();
}
function pass(name) { report.checks.push(name); console.log('PASS FONT: ' + name); }
try {
  await mkdir(output, { recursive: true });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  report.port = server.address().port; base = `http://127.0.0.1:${report.port}`;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  report.browser = browser.version();
  for (const path of ['/', '/about/', '/transfer/']) {
    const { page, context, entry, release } = await fresh(path, 'font-file');
    try {
      await page.waitForLoadState('load');
      await usable(page, path, 'light');
      await page.waitForFunction(() => document.fonts.status === 'loading');
      assert.ok(entry.pendingFontFiles.length > 0);
      entry.beforeRelease = await snapshot(page); entry.pendingFontFilesBeforeRelease = [...entry.pendingFontFiles];
      assert.ok(entry.beforeRelease.navigation.every((nav) => nav.loadEventEnd > 0));
      assert.equal(entry.released, false); assert.deepEqual(entry.errors, []);
      pass(`held font file: ${path} load and visible UI complete before font bytes`);
    } finally { await release(); await context.close(); }
  }
  for (const mode of ['hold', 'failure']) for (const path of paths) {
    const { page, context, entry, release } = await fresh(path, mode);
    try {
      await usable(page, path, 'light');
      entry.beforeRelease = await snapshot(page);
      if (mode === 'hold') {
        assert.ok(entry.held.length > 0); assert.equal(entry.released, false);
        assert.ok(entry.pendingFontCss.length > 0);
        entry.pendingFontCssBeforeRelease = [...entry.pendingFontCss];
        assert.equal(entry.events.some((event) => event.kind === 'finished' && event.path === 'https://fonts.googleapis.com/css2'), false);
        await release(path === '/transfer/');
        if (path === '/transfer/') {
          await page.waitForFunction(() => [...document.querySelectorAll('link[href^="https://fonts.googleapis.com/"]')].some((link) => link.rel === 'stylesheet' && link.sheet));
          assert.ok(await page.evaluate(() => document.fonts.size > 0));
          entry.loadedFontFaces = await loadedFont(page, 'Transfer');
          entry.afterRelease = await snapshot(page);
        }
      }
      assert.deepEqual(entry.errors, []);
      pass(`${mode}: ${path} visible and interactive before font completion`);
    } catch (error) { entry.failureSnapshot = await snapshot(page); throw error; }
    finally { if (!entry.released) await release(); await context.close(); }
  }
  // Real font response, including stylesheet/font-face registration, without interception.
  {
    const { page, context, entry } = await fresh('/about/', 'live', 'dark');
    try {
      await usable(page, '/about/', 'dark');
      await page.waitForFunction(() => [...document.querySelectorAll('link[href^="https://fonts.googleapis.com/"]')].some((link) => link.rel === 'stylesheet' && link.sheet) && document.fonts.size > 0);
      entry.loadedFontFaces = await loadedFont(page, 'About');
      entry.live = await snapshot(page); assert.deepEqual(entry.errors, []); pass('unmodified live Google Fonts stylesheet applies');
    } finally { await context.close(); }
  }
  // A pending preload must not prevent soft navigation, theme restoration or repeat visits.
  {
    const { page, context, entry, release } = await fresh('/', 'hold');
    try {
      await usable(page, '/', 'light');
      await page.evaluate(() => { window.__fontRealm = crypto.randomUUID(); window.__fontLink = document.querySelector('link[href^="https://fonts.googleapis.com/"]'); });
      const realm = await page.evaluate(() => window.__fontRealm);
      const pendingRequestIds = [...entry.pendingFontCss];
      for (const path of ['/about/', '/transfer/', '/clock/', '/', '/focus/', '/']) {
        const count = entry.events.length;
        const pageLoaded = page.waitForEvent('console', { predicate: (message) => {
          if (!message.text().startsWith('FONT_DOM ')) return false;
          const event = JSON.parse(message.text().slice(9));
          return event.name === 'astro:page-load' && event.path === path;
        } });
        await page.evaluate((path) => { const link = document.createElement('a'); link.href = path; document.body.append(link); link.click(); }, path);
        await page.waitForURL(`**${path}`, { waitUntil: 'domcontentloaded' });
        await pageLoaded;
        await page.waitForFunction((path) => location.pathname === path && document.querySelector(path === '/' ? '.hero-tools' : path === '/about/' ? '.about-tools' : path === '/transfer/' ? '#transfer-app[data-controller-ready=true]' : path === '/clock/' ? '#clock-app' : '#focus-app'), path);
        await usable(page, path, 'light');
        assert.equal(await page.evaluate(() => window.__fontRealm), realm);
        assert.equal(await page.evaluate(() => window.__fontLink === document.querySelector('link[href^="https://fonts.googleapis.com/"]')), true, 'shared font link must survive a soft navigation');
        assert.ok(entry.events.slice(count).some((event) => event.kind === 'dom' && event.name === 'astro:page-load' && event.path === path));
        assert.equal(entry.released, false);
        assert.ok(entry.pendingFontCss.length > 0);
        assert.deepEqual(entry.pendingFontCss, pendingRequestIds);
      }
      entry.beforeRelease = await snapshot(page); entry.pendingFontCssBeforeRelease = [...entry.pendingFontCss]; assert.deepEqual(entry.errors, []);
      pass('held CSS: six real soft navigations preserve theme, realm and visible content');
      await release(true);
      await page.waitForFunction(() => window.__fontLink?.rel === 'stylesheet' && window.__fontLink.sheet);
      entry.loadedFontFaces = await loadedFont(page, 'Home');
      await page.evaluate(() => { const link = document.createElement('a'); link.href = '/about/'; document.body.append(link); link.click(); });
      await page.waitForURL('**/about/', { waitUntil: 'domcontentloaded' });
      await usable(page, '/about/', 'light');
      assert.equal(await page.evaluate(() => window.__fontLink === document.querySelector('link[href^="https://fonts.googleapis.com/"]') && window.__fontLink.rel === 'stylesheet' && Boolean(window.__fontLink.sheet)), true);
      entry.afterRelease = await snapshot(page); assert.deepEqual(entry.errors, []);
      pass('released original font stylesheet and loaded faces survive a soft navigation');
    } finally { if (!entry.released) await release(); await context.close(); }
  }
  for (const path of ['/', '/about/', '/transfer/']) {
    // No-JS stylesheet fallback is intentionally rendering-blocking until its response arrives.
    const html = await readFile(resolve(dist, '.' + path, 'index.html'), 'utf8');
    assert.match(html, /<noscript>\s*<link[^>]*fonts\.googleapis\.com[^>]*rel="stylesheet"/);
    const { page, context, entry } = await fresh(path, 'failure', 'dark', false);
    try {
      await page.locator(selectors[path]).waitFor({ state: 'visible' });
      entry.noScript = await snapshot(page);
      if (path === '/') assert.equal(entry.noScript.loaderDisplay, 'none');
      if (path === '/transfer/') assert.match(await page.locator('#transfer-app noscript').textContent(), /启用 JavaScript/);
      assert.deepEqual(entry.errors, []); pass(`no JS fallback: ${path}`);
    } finally { await context.close(); }
  }
  report.passed = true;
} catch (error) {
  report.passed = false; report.failure = { name: error.name, message: error.message, stack: error.stack };
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.closeAllConnections(); await new Promise((done) => server.close(done));
  report.serverClosed = !server.listening; report.finishedAt = new Date().toISOString();
  await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ report: resolve(output, 'report.json'), passed: report.passed, checks: report.checks.length, failure: report.failure?.message }));
}
