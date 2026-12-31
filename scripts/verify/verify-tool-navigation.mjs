import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { TOOL_PAGES } from '../../src/config/tools.mjs';
import { chromium } from 'playwright';
import { createStaticServer, installRuntimeInstrumentation } from './verify-immersive-entry-seo-performance.mjs';

const { socials } = JSON.parse(await readFile('src/data/home.json', 'utf8'));
const manifest = JSON.parse(await readFile('dist/bg-manifest.json', 'utf8'));
const server = createStaticServer().listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const report = { rounds: [], errors: [], lateManifest: [], scriptSha256: {} };
const localOnly = route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort();
let browser;

// 跟踪工具按钮实际绑定的 signal。第二次 abort 即使没有触发事件也要记入。
function observeNavigation() {
  window.toolAudio = [];
  window.AudioContext = class extends AudioContext {
    constructor(...args) {
      super(...args);
      window.toolAudio.push(this);
    }
  };
  const schedule = window.setTimeout;
  const cancel = window.clearTimeout;
  const timers = new Set();
  window.toolTimers = timers;
  window.setTimeout = (callback, delay, ...args) => {
    const caller = new Error().stack.split('\n')[2];
    if (!/\/_astro\/(?:focus\.astro|clock\.astro|immersive-controls\.)/.test(caller)) {
      return schedule(callback, delay, ...args);
    }
    const handle = schedule(() => {
      timers.delete(handle);
      callback(...args);
    }, delay);
    timers.add(handle);
    return handle;
  };
  window.clearTimeout = handle => {
    timers.delete(handle);
    cancel(handle);
  };
  const owners = new WeakMap();
  const mounts = [];
  const events = [];
  window.toolTrace = { mounts, events };
  function log(event, extra) {
    events.push({ event, path: location.pathname, title: document.title, ...extra });
  }
  for (const type of ['astro:before-swap', 'astro:after-swap', 'astro:page-load']) {
    document.addEventListener(type, () => log(type));
  }
  const title = Object.getOwnPropertyDescriptor(Document.prototype, 'title');
  Object.defineProperty(document, 'title', {
    ...title,
    set(value) {
      title.set.call(this, value);
      log('title', { caller: new Error().stack.split('\n')[2].split('/_astro/').at(-1) });
    },
  });
  const add = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (type === 'click' && options?.signal && this instanceof Element
        && this.matches('[data-focus-toggle], [data-clock-fullscreen]')) {
      const mount = { number: mounts.length + 1, path: location.pathname, cleanups: 0 };
      mounts.push(mount);
      owners.set(options.signal, mount);
      log('mount', { number: mount.number });
    }
    return add.call(this, type, listener, options);
  };
  const abort = AbortController.prototype.abort;
  AbortController.prototype.abort = function (...args) {
    const mount = owners.get(this.signal);
    if (mount) {
      mount.cleanups++;
      log('cleanup', { number: mount.number });
    }
    return abort.apply(this, args);
  };
}

async function navigate(page, action, path) {
  const previous = await page.evaluate(() => [performance.timeOrigin, window.toolTrace.events.length]);
  await action();
  await page.waitForFunction(([expected, start]) =>
    location.pathname === expected && window.toolTrace.events.slice(start).some(({ event }) => event === 'astro:page-load'),
  [path, previous[1]]);
  assert.equal(await page.evaluate(() => performance.timeOrigin), previous[0], '必须为同文档导航');
  assert.equal(page.url(), origin + path);
}

async function verifyLinks(page) {
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  report.home = await page.title();
  assert.ok(report.home);
  for (const id of ['focus', 'clock', 'focus', 'clock']) {
    const path = '/' + id + '/';
    await navigate(page, () => page.locator('.hero-tool[href="' + path + '"]').click(), path);
    await page.locator('#' + id + '-app[data-controller-ready="true"]').waitFor();
    const toolTitle = await page.title();
    await navigate(page, () => page.locator('#' + id + '-back').click(), '/');
    await page.locator('.hero-tools').waitFor();
    await page.locator('.cols a.entry').first().waitFor();
    report.rounds.push({ id, toolTitle, home: await page.title(), path: new URL(page.url()).pathname });
  }
  report.trace = await page.evaluate(() => window.toolTrace);
  console.table(report.rounds);
  assert.deepEqual(report.rounds.map(({ home }) => home), Array(4).fill(report.home));
  assert.deepEqual(report.trace.mounts.map(({ cleanups }) => cleanups), [1, 1, 1, 1]);
  for (const type of ['astro:before-swap', 'astro:after-swap']) {
    assert.equal(report.trace.events.filter(({ event }) => event === type).length, 8);
  }
}

async function verifySocials(page, selector) {
  const links = await page.locator(selector).evaluateAll(nodes => nodes.map(link => ({
    label: link.textContent.trim(), url: link.getAttribute('href'),
  })));
  assert.deepEqual(links, socials);
}

async function verifyStaticPages(context) {
  const noScript = await browser.newPage({ javaScriptEnabled: false });
  await noScript.route('**/*', localOnly);
  await noScript.goto(origin + '/');
  assert.equal(await noScript.locator('#loader').isHidden(), true);
  assert.ok(await noScript.locator('.hero-tool').evaluateAll(links => links.every(link => {
    const box = link.getBoundingClientRect();
    return box.height > 0 && box.top >= 0 && box.bottom <= innerHeight && link.checkVisibility({ opacityProperty: true });
  })));
  const entries = TOOL_PAGES.map(({ title, path }) => [title, path]);
  for (const selector of ['.hero-tool', 'a.tool-tag:not([href="/star/"])']) {
    const links = await noScript.locator(selector).evaluateAll(nodes => nodes.map(link => [
      link.firstChild.textContent.trim(), link.getAttribute('href'),
    ]));
    assert.deepEqual(links, entries);
  }
  const about = noScript.locator('.cols > .col').nth(2);
  assert.equal(await about.locator('.links, .tool-tag:not(a[href])').count(), 0);
  assert.deepEqual(await about.locator('a').evaluateAll(nodes => nodes.map(link => link.getAttribute('href'))),
    ['/star/', ...TOOL_PAGES.map(tool => tool.path), '/about/']);
  await verifySocials(noScript, '.hero .social a');
  await about.locator('a.more[href="/about/"]').click();
  await verifySocials(noScript, '.about-page .prose ul a');
  await noScript.close();
  report.staticLinks = entries;
  report.entries = {};
  for (const path of ['/', '/about/', ...TOOL_PAGES.map(tool => tool.path)]) {
    const page = await context.newPage();
    const scripts = new Map();
    page.on('response', response => {
      if (response.request().resourceType() === 'script' && response.ok()) {
        scripts.set(new URL(response.url()).pathname, response);
      }
    });
    await page.goto(origin + path);
    const tool = TOOL_PAGES.find(tool => tool.path === path);
    if (tool) await page.locator('#' + tool.id + '-app[data-controller-ready="true"]').waitFor();
    const title = await page.title();
    if (tool) assert.equal(title, tool.title + ' · ruansilver');
    const urls = [...scripts.keys()].sort();
    for (const [url, response] of scripts) {
      assert.ok(url.startsWith('/_astro/'));
      const bytes = await response.body();
      assert.ok(bytes.equals(await readFile('dist' + url)), url);
      report.scriptSha256[url] = createHash('sha256').update(bytes).digest('hex');
    }
    for (const { id } of TOOL_PAGES) {
      assert.equal(urls.some(url => url.startsWith('/_astro/' + id + '.astro_')), tool?.id === id, path);
    }
    report.entries[path] = { title, scripts: urls };
    await page.close();
  }
}

async function verifyHistory(page) {
  await navigate(page, () => page.locator('a.tool-tag[href="/focus/"]').click(), '/focus/');
  await page.reload();
  await page.locator('#focus-app[data-controller-ready="true"]').waitFor();
  assert.equal(await page.title(), report.entries['/focus/'].title);
  await page.locator('#focus-duration-input').fill('1');
  await page.locator('[data-focus-toggle]').click();
  assert.match(await page.title(), /^\d{2}:\d{2} · Focus$/);
  report.running = await page.evaluate(() => {
    const state = () => ({
      phase: document.querySelector('#focus-app').dataset.phase,
      timers: window.toolTimers.size,
      contexts: window.toolAudio.length,
      controllers: window.toolTrace.mounts.length,
    });
    const before = state();
    // 单独模拟缓存通知及重复初始化，真实标签隐藏由性能脚本验证。
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    document.dispatchEvent(new Event('astro:page-load'));
    return { before, after: state() };
  });
  assert.deepEqual(report.running.before, { phase: 'running', timers: 2, contexts: 1, controllers: 1 });
  assert.deepEqual(report.running.after, report.running.before);
  await page.locator('[data-focus-toggle]').click();
  assert.equal(await page.title(), '已暂停 · Focus');
  await page.locator('#focus-settings-button').click();
  await navigate(page, () => page.goBack(), '/');
  await checkReleased(page);
  await navigate(page, () => page.goForward(), '/focus/');
  await page.locator('#focus-app[data-controller-ready="true"]').waitFor();
  assert.equal(await page.title(), report.entries['/focus/'].title);
  assert.equal(await page.locator('#focus-duration-input').inputValue(), '1');
  await page.locator('[data-focus-toggle]').click();
  await navigate(page, () => page.locator('#focus-back').click(), '/');
  await checkReleased(page);
  await navigate(page, () => page.locator('.hero-tool[href="/clock/"]').click(), '/clock/');
  assert.equal(await page.evaluate(() => window.toolTimers.size), 1);
  await page.locator('#clock-background-button').click();
  await navigate(page, () => page.goBack(), '/');
  await checkReleased(page);
  await navigate(page, () => page.goForward(), '/clock/');
  assert.equal(await page.title(), report.entries['/clock/'].title);
  await navigate(page, () => page.locator('#clock-back').click(), '/');
  await checkReleased(page);
  report.history = await page.evaluate(() => window.toolTrace.mounts);
  assert.deepEqual(report.history.map(item => item.cleanups), [1, 1, 1, 1]);

  const viewport = page.locator('meta[name="viewport"]');
  const ordinary = 'width=device-width, initial-scale=1';
  const transfer = ordinary + ', viewport-fit=cover, interactive-widget=resizes-content';
  assert.equal(await viewport.getAttribute('content'), ordinary);
  await navigate(page, () => page.locator('.hero-tool[href="/transfer/"]').click(), '/transfer/');
  await page.locator('#transfer-app[data-controller-ready="true"]').waitFor();
  assert.equal(await page.title(), report.entries['/transfer/'].title);
  assert.equal(await viewport.getAttribute('content'), transfer);
  const code = page.locator('#transfer-room-code');
  await code.fill('Room-001');
  assert.equal(await code.inputValue(), '001');
  report.transferCache = await page.evaluate(() => {
    const root = document.querySelector('#transfer-app');
    const before = root.querySelector('input');
    const show = () => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    document.dispatchEvent(new Event('astro:page-load'));
    const same = before === root.querySelector('input') && before.value === '001';
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    const released = !root.dataset.controllerReady && !before.isConnected;
    show();
    const restored = root.querySelector('input');
    show();
    document.dispatchEvent(new Event('astro:page-load'));
    window.previousTransfer = root;
    return { same, released, fresh: !!restored && restored !== before && restored === root.querySelector('input') };
  });
  assert.deepEqual(report.transferCache, { same: true, released: true, fresh: true });
  await code.fill('Room-002');
  assert.equal(await code.inputValue(), '002');
  await navigate(page, () => page.goBack(), '/');
  await checkReleased(page);
  assert.equal(await viewport.getAttribute('content'), ordinary);
  assert.equal(await page.evaluate(() => window.previousTransfer.dataset.controllerReady), undefined);
  await navigate(page, () => page.goForward(), '/transfer/');
  assert.equal(await viewport.getAttribute('content'), transfer);
  await code.fill('Room-003');
  assert.equal(await code.inputValue(), '003');
  await navigate(page, () => page.locator('#nav a.mark').click(), '/');
  await checkReleased(page);
  assert.equal(await viewport.getAttribute('content'), ordinary);
  report.transferReturn = await page.title();
}

async function checkReleased(page) {
  await page.waitForFunction(() => window.toolAudio.every(context => context.state === 'closed'));
  const state = await page.evaluate(() => ({
    title: document.title,
    locked: document.documentElement.matches('.rs-lock, .rs-page-hidden'),
    observers: window.__rsIntersectionStats.galleryLive,
    timers: window.toolTimers.size,
    controllers: document.querySelectorAll('[data-controller-ready="true"]').length,
  }));
  assert.deepEqual(state, { title: report.home, locked: false, observers: 0, timers: 0, controllers: 0 });
}

// 新旧挂载共用清单请求。阻塞响应期间更新偏好，旧控制器不能删除新值。
async function verifyLateManifest(context, id) {
  const page = await context.newPage();
  const resume = Promise.withResolvers();
  await page.route('**/bg-manifest.json', async route => {
    await resume.promise;
    await route.continue();
  });
  try {
    await page.goto(origin + '/');
    const key = 'rs-bg-' + id;
    await page.evaluate(key => localStorage.setItem(key, JSON.stringify({
      id: '/src/assets/bg/no-longer-present.webp', version: 1, savedAt: Date.now(),
    })), key);
    await Promise.all([
      page.waitForRequest('**/bg-manifest.json'),
      navigate(page, () => page.locator('.hero-tool[href="/' + id + '/"]').click(), '/' + id + '/'),
    ]);
    await navigate(page, () => page.locator('#' + id + '-back').click(), '/');
    await checkReleased(page);
    const replacement = await page.evaluate(([key, entry]) => {
      const raw = JSON.stringify({ id: entry, version: 1, savedAt: Date.now() });
      localStorage.setItem(key, raw);
      return raw;
    }, [key, manifest.backgrounds[0].id]);
    const other = id === 'clock' ? 'focus' : 'clock';
    await navigate(page, () => page.locator('.hero-tool[href="/' + other + '/"]').click(), '/' + other + '/');
    resume.resolve();
    await page.waitForFunction(() => document.querySelector('[data-gallery-id]'));
    assert.equal(await page.evaluate(key => localStorage.getItem(key), key), replacement);
    assert.equal(await page.title(), report.entries['/' + other + '/'].title);
    assert.equal(await page.locator('#' + other + '-app[data-controller-ready="true"]').count(), 1);
    assert.equal(await page.evaluate(() => window.__rsIntersectionStats.galleryLive), 1);
    report.lateManifest.push({ from: id, to: other, preservedKey: key });
  } finally {
    resume.resolve();
    await page.close();
  }
}

// 让切图卡在 back 层解码结束处，随后真实离页并释放同一解码结果。
async function verifyLateDecode(context) {
  const page = await context.newPage();
  await page.goto(origin + '/');
  await navigate(page, () => page.locator('.hero-tool[href="/clock/"]').click(), '/clock/');
  await page.evaluate(() => {
    const decode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = async function () {
      await decode.call(this);
      if (this.dataset.backgroundLayer === 'back') {
        window.oldPicture = this.parentElement;
        await new Promise(resolve => { window.releaseDecode = resolve; });
      }
    };
  });
  await page.locator('#clock-background-button').click();
  await page.locator('[data-gallery-id][aria-pressed="false"]').first().click();
  await page.waitForFunction(() => window.releaseDecode !== undefined);
  await navigate(page, () => page.goBack(), '/');
  await checkReleased(page);
  await navigate(page, () => page.locator('.hero-tool[href="/focus/"]').click(), '/focus/');
  const result = await page.evaluate(async () => {
    const current = document.querySelector('#focus-app');
    const snapshot = () => JSON.stringify([
      window.oldPicture.outerHTML, current.dataset, current.querySelector('picture')?.outerHTML,
      document.title, localStorage.getItem('rs-bg-clock'),
    ]);
    const before = snapshot();
    window.releaseDecode();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { detached: !window.oldPicture.isConnected, unchanged: before === snapshot() };
  });
  assert.deepEqual(result, { detached: true, unchanged: true });
  report.lateDecode = result;
  await page.close();
}

async function verifyLateWakeLock(context) {
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.lockCounts = { requests: 0, releases: 0 };
    Object.defineProperty(navigator, 'wakeLock', { value: {
      request: async () => {
        window.lockCounts.requests++;
        await new Promise(resolve => { window.releaseRequest = resolve; });
        const lock = new EventTarget();
        lock.release = async () => { window.lockCounts.releases++; };
        return lock;
      },
    } });
  });
  await page.goto(origin + '/');
  await navigate(page, () => page.locator('.hero-tool[href="/focus/"]').click(), '/focus/');
  await page.locator('#focus-settings-button').click();
  await page.locator('[data-immersive-wake-lock]').check();
  await page.waitForFunction(() => window.lockCounts.requests === 1);
  await navigate(page, () => page.goBack(), '/');
  await page.evaluate(() => window.releaseRequest());
  await page.waitForFunction(() => window.lockCounts.releases === 1);
  await checkReleased(page);
  report.lateWakeLock = await page.evaluate(() => window.lockCounts);
  assert.deepEqual(report.lateWakeLock, { requests: 1, releases: 1 });
  await page.close();
}

async function verifyContent(page) {
  await page.goto(origin + '/');
  await navigate(page, () => page.locator('.cols a.more[href="/about/"]').click(), '/about/');
  await verifySocials(page, '.about-page .prose ul a');
  await navigate(page, () => page.goBack(), '/');
  await verifySocials(page, '.hero .social a');
  const query = '博客';
  await page.locator('#searchBtn').click();
  await page.locator('#rs-search-input').fill(query);
  const result = page.locator('a.rs-result[href^="/blog/"]').first();
  await result.waitFor();
  const path = new URL(await result.getAttribute('href'), origin).pathname;
  await navigate(page, () => result.click(), path);
  await page.locator('[data-pagefind-body]').waitFor();
  const articleTitle = await page.title();
  await page.reload();
  assert.equal(await page.title(), articleTitle);
  assert.equal(await page.locator('link[rel=canonical]').getAttribute('href'), 'https://ruansilver.com' + path);
  await navigate(page, () => page.locator('#nav a[href="/notes/"]').click(), '/notes/');
  await page.locator('article.note').first().waitFor();
  const notesTitle = await page.title();
  await page.reload();
  assert.equal(await page.title(), notesTitle);
  assert.equal(await page.locator('link[rel=canonical]').getAttribute('href'), 'https://ruansilver.com/notes/');
  report.content = { query, searchResult: path, notes: await page.locator('article.note').count() };
}

try {
  browser = await chromium.launch({ channel: 'chrome', args: ['--no-proxy-server'] });
  report.chrome = browser.version();
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  await context.route('**/*', localOnly);
  await installRuntimeInstrumentation(context);
  await context.addInitScript(observeNavigation);
  context.on('weberror', event => report.errors.push(String(event.error())));
  const page = await context.newPage();
  await verifyLinks(page);
  await verifyStaticPages(context);
  await verifyHistory(page);
  await verifyContent(page);
  await page.close();
  for (const id of ['focus', 'clock']) await verifyLateManifest(context, id);
  await verifyLateDecode(context);
  await verifyLateWakeLock(context);
  assert.deepEqual(report.errors, []);
  console.log('PASS — 无脚本首屏、按页加载、链接与历史往返、搜索、资源释放和晚到请求');
} finally {
  await browser?.close();
  server.close();
  await mkdir('output/playwright', { recursive: true });
  await writeFile('output/playwright/tool-navigation.json', JSON.stringify(report, null, 2) + '\n');
}
