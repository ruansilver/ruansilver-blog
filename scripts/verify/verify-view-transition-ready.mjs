import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, relative, resolve } from 'node:path';
import { chromium } from 'playwright';

const dist = resolve('dist');
const output = resolve('output/view-transition-ready', `run-${process.pid}`);
const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const report = { pid: process.pid, startedAt: new Date().toISOString(), checks: [], pages: [] };
const server = createServer(async (request, response) => {
  try {
    let pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    if (pathname.endsWith('/')) pathname += 'index.html';
    const file = resolve(dist, '.' + pathname);
    if (relative(dist, file).startsWith('..')) throw new Error('outside dist');
    response.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' });
    response.end(await readFile(file));
  } catch { response.writeHead(404); response.end(); }
});
let browser, current, stage;
async function fresh(withNative = true) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  context.setDefaultTimeout(20_000);
  await context.addInitScript((withNative) => {
    window.__transitions = [];
    window.__rejections = [];
    window.__realm = {};
    if (!withNative) { document.startViewTransition = undefined; return; }
    const start = document.startViewTransition;
    document.startViewTransition = function (...args) {
      const transition = start.apply(this, args);
      const entry = { transition, ready: transition.ready, update: transition.updateCallbackDone, finished: transition.finished, skips: 0 };
      window.__transitions.push(entry);
      const skip = transition.skipTransition;
      transition.skipTransition = function (...args) {
        const result = skip.apply(this, args);
        if (this === transition) entry.skips++;
        return result;
      };
      return transition;
    };
    // Passive: never preventDefault or attach handlers to the observed ready.
    window.addEventListener('unhandledrejection', (event) => {
      window.__rejections.push({ name: event.reason?.name, message: event.reason?.message,
        originalReady: window.__transitions.some((entry) => entry.ready === event.promise) });
    });
  }, withNative);
  const page = await context.newPage();
  const entry = { withNative, errors: [] };
  report.pages.push(entry); current = { page, context, entry };
  page.on('pageerror', (error) => entry.errors.push({ name: error.name, message: error.message }));
  await page.goto(report.base + '/transfer/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#transfer-app[data-controller-ready=true]');
  return current;
}
async function check(name, run) {
  stage = name;
  await run(); report.checks.push(name); console.log('PASS TRANSITION: ' + name);
}
async function settle(page) {
  // Let the browser deliver its unhandledrejection task after native settlement.
  await page.evaluate(() => new Promise((done) => setTimeout(done, 0)));
}
try {
  await mkdir(output, { recursive: true });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  report.port = server.address().port; report.base = `http://127.0.0.1:${report.port}`;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  report.browser = browser.version();
  await check('ready handling is installed while all page and router modules are still withheld', async () => {
    const context = await browser.newContext(); context.setDefaultTimeout(20_000);
    const page = await context.newPage(), held = [], entry = { mode: 'module-gate', errors: [] };
    report.pages.push(entry); current = { page, context, entry };
    page.on('pageerror', (error) => entry.errors.push({ name: error.name, message: error.message }));
    await context.route('**/_astro/*.js', (route) => { held.push(route); });
    try {
      await page.goto(report.base + '/transfer/', { waitUntil: 'commit' });
      await page.waitForFunction(() => document.readyState === 'interactive');
      entry.result = await page.evaluate(() => ({ installed: Boolean(document.startViewTransition?.[Symbol.for('ruansilver.view-transition-ready')]),
        controllerReady: document.querySelector('#transfer-app')?.dataset.controllerReady === 'true' }));
      entry.heldModules = held.length;
      assert.deepEqual(entry.result, { installed: true, controllerReady: false }); assert.ok(held.length > 0);
    } finally { await context.unrouteAll({ behavior: 'ignoreErrors' }); for (const route of held) await route.continue().catch(() => {}); }
    await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    assert.deepEqual(entry.errors, []); await context.close();
  });
  await check('native completion preserves the transition and all three Promise identities', async () => {
    const { page, context, entry } = await fresh();
    entry.result = await page.evaluate(async () => {
      let calls = 0;
      const transition = document.startViewTransition(() => { calls++; });
      const observed = window.__transitions.at(-1);
      await transition.ready;
      await transition.finished;
      return { calls, same: observed.transition === transition && observed.ready === transition.ready
        && observed.update === transition.updateCallbackDone && observed.finished === transition.finished };
    });
    await settle(page); assert.deepEqual(entry.result, { calls: 1, same: true }); assert.deepEqual(entry.errors, []);
    await context.close();
  });
  await check('immediate native skip still updates and finishes without an unhandled ready rejection', async () => {
    const { page, context, entry } = await fresh();
    entry.result = await page.evaluate(async () => {
      let calls = 0;
      const transition = document.startViewTransition(() => { calls++; });
      const beforeSkip = calls;
      transition.skipTransition();
      await transition.updateCallbackDone; await transition.finished;
      return { beforeSkip, calls, skips: window.__transitions.at(-1).skips };
    });
    await settle(page); entry.rejections = await page.evaluate(() => window.__rejections);
    assert.deepEqual(entry.result, { beforeSkip: 0, calls: 1, skips: 1 });
    assert.deepEqual(entry.errors, []); assert.deepEqual(entry.rejections, []);
    await context.close();
  });
  for (const skip of [false, true]) await check(`update callback AbortError stays visible (explicit skip=${skip})`, async () => {
    const { page, context, entry } = await fresh();
    await page.evaluate((skip) => {
      const transition = document.startViewTransition(() => { throw new DOMException('update-error-control', 'AbortError'); });
      // Isolate ready responsibility; the other native failures are observed explicitly.
      transition.updateCallbackDone.catch(() => {}); transition.finished.catch(() => {});
      if (skip) transition.skipTransition();
    }, skip);
    await page.waitForFunction(() => window.__rejections.some((error) => error.message === 'update-error-control'));
    assert.ok(entry.errors.some((error) => error.message.includes('update-error-control')));
    entry.rejections = await page.evaluate(() => window.__rejections);
    await context.close();
  });
  await check('unrequested native ready failure and unrelated AbortError remain visible', async () => {
    const { page, context, entry } = await fresh();
    await page.evaluate(() => {
      for (let index = 0; index < 2; index++) {
        const node = document.createElement('div'); node.textContent = 'duplicate transition name';
        node.style.viewTransitionName = 'duplicate-control'; document.body.append(node);
      }
      const transition = document.startViewTransition(() => {});
      transition.updateCallbackDone.catch(() => {}); transition.finished.catch(() => {});
      Promise.reject(new DOMException('unrelated-error-control', 'AbortError'));
    });
    await page.waitForFunction(() => window.__rejections.some((error) => error.name === 'InvalidStateError')
      && window.__rejections.some((error) => error.message === 'unrelated-error-control'));
    entry.rejections = await page.evaluate(() => window.__rejections);
    assert.ok(entry.errors.some((error) => error.message.includes('unrelated-error-control')));
    assert.ok(entry.errors.length >= 2);
    await context.close();
  });
  await check('rapid Astro About to Transfer keeps the realm, calls native skip and mounts once', async () => {
    const { page, context, entry } = await fresh();
    // Return at page-load, while the first native update callback is still finishing.
    await page.evaluate(() => {
      const realm = window.__realm;
      const installedStart = document.startViewTransition;
      document.addEventListener('astro:page-load', function returnImmediately() {
        if (location.pathname !== '/about/') return;
        document.removeEventListener('astro:page-load', returnImmediately);
        const link = document.createElement('a'); link.href = '/transfer/'; document.body.append(link); link.click();
      });
      window.__sameRealm = () => window.__realm === realm;
      window.__sameStart = () => document.startViewTransition === installedStart;
      const link = document.createElement('a'); link.href = '/about/'; document.body.append(link); link.click();
    });
    await page.waitForFunction(() => location.pathname === '/transfer/' && window.__transitions.length >= 2
      && document.querySelector('#transfer-app')?.dataset.controllerReady === 'true');
    entry.result = await page.evaluate(async () => {
      await Promise.all(window.__transitions.map((entry) => entry.finished));
      return { sameRealm: window.__sameRealm(), sameStart: window.__sameStart(), skips: window.__transitions.reduce((sum, entry) => sum + entry.skips, 0),
        paths: performance.getEntriesByType('navigation').length, roots: document.querySelectorAll('#transfer-app').length };
    });
    await settle(page); entry.rejections = await page.evaluate(() => window.__rejections);
    assert.equal(entry.result.sameRealm, true); assert.equal(entry.result.sameStart, true); assert.ok(entry.result.skips > 0);
    assert.equal(entry.result.paths, 1); assert.equal(entry.result.roots, 1);
    assert.deepEqual(entry.errors, []); assert.deepEqual(entry.rejections, []);
    await context.close();
  });
  await check('Astro fallback still navigates when the native API is unavailable', async () => {
    const { page, context, entry } = await fresh(false);
    await page.evaluate(() => { const link = document.createElement('a'); link.href = '/about/'; document.body.append(link); link.click(); });
    await page.waitForURL('**/about/'); await page.locator('.about-tools').waitFor();
    assert.equal(await page.evaluate(() => typeof document.startViewTransition), 'undefined');
    assert.deepEqual(entry.errors, []); await context.close();
  });
  report.passed = true;
} catch (error) {
  report.passed = false; report.failure = { stage, name: error.name, message: error.message, stack: error.stack };
  if (current) current.entry.rejections = await current.page.evaluate(() => window.__rejections).catch(() => []);
  process.exitCode = 1;
} finally {
  await browser?.close(); await new Promise((done) => server.close(done));
  report.finishedAt = new Date().toISOString();
  await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`TRANSITION_REPORT ${resolve(output, 'report.json')}`);
}
