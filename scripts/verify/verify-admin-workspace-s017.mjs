import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { chromium } from 'playwright';
import { readBackgroundPaths } from '../lib/validate-tools.mjs';

const PUBLIC = resolve('public');
const OUTPUT = resolve(process.env.S017_OUTPUT_DIR || 'output/s017/admin-workspace');
const API_ORIGIN = 'https://api.github.com';
const TOKEN = 's017-fixture-token';
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.yml': 'text/yaml' };
const files = new Map([
  ['src/content/posts/fixture-post.mdoc', ['---', 'title: Fixture Post', 'description: Fixture body', 'category: Test', 'tags: []', 'cover: /img/covers/fixture.webp', 'date: 2026-11-19', 'updated: ""', 'parent: ""', 'order: 0', 'draft: false', '---', 'Fixture body content.'].join('\n')],
  ['src/content/notes/fixture-note.mdoc', ['---', 'slug: fixture-note', 'title: Fixture Note', 'date: 2026-11-19', 'tags: []', 'draft: false', '---', 'Fixture note.'].join('\n')],
  ['src/data/home.json', JSON.stringify({ kicker: 'Fixture', avatar: '/img/avatar.webp', username: 'ruansilver', usernameSplit: 4, signature: 'Fixture signature', socials: [], meta: { vol: '01', year: '2026', coords: '0,0' } })],
]);
const report = { startedAt: new Date().toISOString(), checks: [], requests: [], externalRequests: [], writes: [], pageErrors: [], consoleErrors: [], screenshots: [], resources: { browserClosed: false, serverClosed: false } };
let browser;
let server;

function pass(name) { report.checks.push(name); console.log('PASS — ' + name); }
function encoded(value) { return Buffer.from(value, 'utf8').toString('base64'); }
function fileSha(path) { return 'fixture-' + path.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, ''); }
function treeEntries() { return [...files].map(([path, value]) => ({ path, type: 'blob', sha: fileSha(path), size: Buffer.byteLength(value) })); }
function reply(data, status = 200) { return { data, status }; }

async function api(request) {
  const url = new URL(request.url, API_ORIGIN);
  let body;
  try { body = request.body ? JSON.parse(request.body) : undefined; } catch { body = undefined; }
  report.requests.push({ path: url.pathname, method: request.method, body });
  const path = url.pathname;
  if (path === '/user') return reply({ id: 17, name: 'S017 Fixture', login: 's017-fixture', email: 's017@example.test', avatar_url: '', html_url: 'https://github.com/s017-fixture', type: 'User' });
  if (path === '/repos/ruansilver/ruansilver') return reply({ full_name: 'ruansilver/ruansilver', default_branch: 'main', permissions: { pull: true, push: true, admin: false } });
  if (path === '/repos/ruansilver/ruansilver/collaborators/s017-fixture') return reply({ login: 's017-fixture', permissions: { pull: true, push: true } });
  if (path === '/graphql') {
    const data = { data: {} };
    if ((body?.query || '').startsWith(' mutation(')) {
      const additions = body?.variables?.input?.fileChanges?.additions || [];
      const deletions = body?.variables?.input?.fileChanges?.deletions || [];
      report.writes.push({ path, method: request.method, additions, deletions });
      for (const addition of additions) files.set(addition.path, Buffer.from(addition.contents, 'base64').toString('utf8'));
      for (const deletion of deletions) files.delete(deletion.path);
      const commit = { oid: 's017-fixture-saved', committedDate: new Date().toISOString() };
      for (const [, index, file] of (body.query.matchAll(/file_(\d+): file\(path: \"([^\"]+)\"\)/g))) commit['file_' + index] = { oid: fileSha(file) };
      return reply({ data: { createCommitOnBranch: { commit } } });
    }
    const contentQueries = [...(body?.query || '').matchAll(/content_(\d+): object\(oid: \"([^\"]+)\"\)/g)];
    if (contentQueries.length) {
      report.graphqlContentQueries = contentQueries.map(([, index, sha]) => ({ index, sha, found: [...files].some(([file]) => fileSha(file) === sha) }));
      for (const [, index, sha] of contentQueries) {
        const entry = [...files].find(([file]) => fileSha(file) === sha);
        data.data.repository ??= {};
        data.data.repository['content_' + index] = { text: entry?.[1] ?? '' };
        data.data.repository['commit_' + index] = { target: { history: { nodes: [{ author: { name: 'S017 Fixture', email: 's017@example.test', user: { id: 17, databaseId: 17, login: 's017-fixture' } }, committedDate: '2026-11-19T00:00:00Z' }] } } };
      }
      return reply(data);
    }
    data.data.repository = { ref: { target: { history: { nodes: [{ oid: 's017-fixture-head', message: 'fixture' }] } } } };
    return reply(data);
  }
  if (path === '/repos/ruansilver/ruansilver/branches/main') return reply({ commit: { id: 's017-fixture-head', message: 'fixture' } });
  if (path === '/repos/ruansilver/ruansilver/git/ref/heads/main') return reply({ ref: 'refs/heads/main', object: { sha: '1'.repeat(40) } });
  if (path.startsWith('/repos/ruansilver/ruansilver/git/trees/')) return reply({ tree: treeEntries(), truncated: false });
  if (path.endsWith('/settings/api')) return reply({ default_paging_num: 30 });
  if (path === '/repos/ruansilver/ruansilver/file-contents') return reply((body?.files || []).map((file) => ({ path: file, encoding: 'base64', content: encoded(files.get(file) || '') })));
  if (path === '/repos/ruansilver/ruansilver/commits') return reply([]);
  if (path.startsWith('/repos/ruansilver/ruansilver/contents/')) {
    const requested = path.slice('/repos/ruansilver/ruansilver/contents/'.length);
    const value = files.get(requested);
    if (request.method === 'GET' && value !== undefined) return reply({ path: requested, name: requested.split('/').at(-1), type: 'file', size: Buffer.byteLength(value), sha: fileSha(requested), encoding: 'base64', content: encoded(value) });
    if (request.method === 'GET') return reply([...files].filter(([file]) => file.startsWith(requested + '/') && !file.slice(requested.length + 1).includes('/')).map(([file, value]) => ({ path: file, name: file.split('/').at(-1), type: 'file', size: Buffer.byteLength(value), sha: fileSha(file) })));
  }
  if (path === '/repos/ruansilver/ruansilver/contents' && request.method === 'POST') {
    const operations = Array.isArray(body?.files) ? body.files : [];
    report.writes.push({ path, method: request.method, operations });
    for (const operation of operations) {
      if (operation.operation === 'delete') files.delete(operation.path);
      else if (typeof operation.content === 'string') files.set(operation.path, Buffer.from(operation.content, 'base64').toString('utf8'));
    }
    return reply({ commit: { sha: 's017-fixture-saved', created: new Date().toISOString() }, files: operations.map((operation) => ({ path: operation.path, sha: fileSha(operation.path) })) });
  }
  return reply({ message: 'Unhandled fixture route ' + request.method + ' ' + path }, 404);
}

async function servePublic(request, response) {
  let pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  if (pathname.endsWith('/')) pathname += 'index.html';
  const file = resolve(PUBLIC, '.' + pathname);
  if (relative(PUBLIC, file).startsWith('..')) { response.writeHead(404); response.end(); return; }
  try { response.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); response.end(await readFile(file)); }
  catch { response.writeHead(404); response.end(); }
}

async function screenshot(page, name) {
  const path = join(OUTPUT, name + '.png');
  await page.evaluate(async () => {
    const finiteAnimations = document.getAnimations().filter((animation) => animation.playState === 'running' && animation.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.allSettled(finiteAnimations.map((animation) => animation.finished));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await page.screenshot({ path, fullPage: true, animations: 'disabled' });
  report.screenshots.push({ path, viewport: page.viewportSize() });
}

async function measureS085(page, width, height) {
  await page.setViewportSize({ width, height });
  await page.waitForTimeout(120);
  if (width <= 980) {
    const treeOpen = page.locator('#rs-admin-tree.is-open');
    if (!(await treeOpen.count())) {
      await page.locator('#tree-mobile-open').click();
      await treeOpen.waitFor({ state: 'visible' });
    }
    await page.waitForFunction(() => { const tree = document.querySelector('#rs-admin-tree'); return tree && Math.abs(tree.getBoundingClientRect().left) < 1; });
    await page.locator('#tree-search-input').focus();
  }
  const parentToggle = page.locator('[data-tree-row][data-id="s085-parent"] [data-tree-toggle]');
  if (await parentToggle.count() && await parentToggle.getAttribute('aria-expanded') !== 'true') await parentToggle.click();
  await page.locator('.tree-toggle:enabled').evaluateAll((toggles) => { for (const toggle of toggles) if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click(); });
  if (width <= 980) {
    await page.locator('#tree-search-input').focus();
  }
  const measurement = await page.evaluate(async () => {
    const box = (selector) => {
      const node = document.querySelector(selector);
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return { width: rect.width, height: rect.height, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, fontSize: style.fontSize, overflowY: style.overflowY };
    };
    const viewport = { width: innerWidth, height: innerHeight, fit: document.querySelector('meta[name="viewport"]')?.content || '' };
    const list = document.querySelector('.tree-list-wrap');
    const tree = document.querySelector('#rs-admin-tree');
    const searchFocus = { focused: document.activeElement?.id === 'tree-search-input', boxShadow: getComputedStyle(document.querySelector('.tree-search')).boxShadow };
    const rows = [...document.querySelectorAll('[data-tree-row]')];
    const last = document.querySelector('[data-tree-row][data-id="s085-deep-6"]') || rows.at(-1);
    if (list && last) {
      list.style.scrollBehavior = 'auto';
      tree.style.scrollBehavior = 'auto';
      list.scrollTop = list.scrollHeight;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      last.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
    const listRect = list?.getBoundingClientRect();
    const lastRect = last?.getBoundingClientRect();
    const treeRect = tree.getBoundingClientRect();
    const lastRowVisible = Boolean(listRect && lastRect && lastRect.top >= Math.max(listRect.top, treeRect.top, 0) - 1 && lastRect.bottom <= Math.min(listRect.bottom, treeRect.bottom, innerHeight) + 1);
    const lastRowHit = lastRowVisible ? document.elementFromPoint(lastRect.left + lastRect.width / 2, lastRect.top + lastRect.height / 2)?.closest('[data-tree-row]') === last : false;
    const result = {
      viewport,
      documentScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      safeArea: { top: getComputedStyle(document.documentElement).getPropertyValue('--rs-safe-top').trim(), right: getComputedStyle(document.documentElement).getPropertyValue('--rs-safe-right').trim(), bottom: getComputedStyle(document.documentElement).getPropertyValue('--rs-safe-bottom').trim(), left: getComputedStyle(document.documentElement).getPropertyValue('--rs-safe-left').trim() },
      nav: box('.rs-admin-nav'),
      navLayer: getComputedStyle(document.querySelector('.rs-admin-nav')).zIndex,
      content: box('#nc-root'),
      tree: box('#rs-admin-tree'),
      treeLayer: getComputedStyle(document.querySelector('#rs-admin-tree')).zIndex,
      treeScrollWidth: document.querySelector('#rs-admin-tree')?.scrollWidth || 0,
      treeClientWidth: document.querySelector('#rs-admin-tree')?.clientWidth || 0,
      treeScrollHeight: document.querySelector('#rs-admin-tree')?.scrollHeight || 0,
      treeClientHeight: document.querySelector('#rs-admin-tree')?.clientHeight || 0,
      controls: Object.fromEntries(['#tree-refresh', '#tree-mobile-close', '#tree-search-input', '[data-filter=all]', '.tree-new', '.tree-toggle', '.tree-grip', '#tree-mobile-open', '.rs-admin-brand', '.rs-admin-mobile-menu summary'].map((selector) => [selector, box(selector)])),
      searchFocus,
      treeRows: rows.length,
      treeEntryWidths: [...document.querySelectorAll('.tree-row:not([hidden]) .tree-entry')].map((entry) => entry.getBoundingClientRect().width),
      lastTreeRow: last ? { hidden: last.hidden, rect: { top: lastRect?.top, bottom: lastRect?.bottom }, expanded: document.querySelector('[data-tree-row][data-id="s085-parent"]')?.querySelector('[data-tree-toggle]')?.getAttribute('aria-expanded') } : null,
      treeScrollable: Boolean(list && list.scrollHeight > list.clientHeight),
      treeOverflow: list ? getComputedStyle(list).overflowY : null,
      lastTreeRowReachable: lastRowVisible && lastRowHit,
      treeList: list ? { scrollHeight: list.scrollHeight, clientHeight: list.clientHeight, scrollTop: list.scrollTop } : null,
    };
    return result;
  });
  if (width <= 980) await page.locator('.rs-admin-mobile-menu').evaluate((menu) => { menu.open = false; });
  measurement.criticalGeometry = await page.evaluate(() => {
    const sheet = [...document.styleSheets].find((item) => item.href?.includes('/admin/content-tree.css'));
    if (!sheet) throw new Error('Workbench stylesheet not found');
    sheet.disabled = true;
    try {
      return Object.fromEntries(['.rs-admin-nav', '#nc-root', '#rs-admin-tree'].map((selector) => { const rect = document.querySelector(selector).getBoundingClientRect(); return [selector, { width: rect.width, height: rect.height, top: rect.top, left: rect.left }]; }));
    } finally { sheet.disabled = false; }
  });
  for (const [selector, expected] of [['.rs-admin-nav', measurement.nav], ['#nc-root', measurement.content], ['#rs-admin-tree', measurement.tree]]) {
    const actual = measurement.criticalGeometry[selector];
    for (const key of ['width', 'height', 'top', 'left']) assert.ok(Math.abs(actual[key] - expected[key]) < 1, `${width}x${height} ${selector} ${key} matches critical and deferred geometry`);
  }
  assert.ok(measurement.documentScrollWidth <= width, `${width}x${height} has no document-level horizontal overflow`);
  if (width <= 980) {
    assert.ok(measurement.nav.top <= 1 && measurement.nav.bottom <= measurement.content.top + 1, `${width}x${height} content starts below the safe-area-aware navigation`);
    assert.ok(measurement.content.bottom <= height - 23, `${width}x${height} editor leaves at least 24px below the safe area`);
    assert.match(measurement.viewport.fit, /viewport-fit=cover/, `${width}x${height} viewport enables safe-area layout`);
    assert.ok(measurement.tree.width <= width - 18, `${width}x${height} tree panel stays within the viewport`);
    assert.ok(measurement.tree.left >= 0 && measurement.tree.right <= width, `${width}x${height} tree remains inside the viewport horizontally`);
    for (const selector of ['#tree-refresh', '#tree-mobile-close', '#tree-search-input', '[data-filter=all]', '.tree-new', '.tree-toggle', '.tree-grip', '#tree-mobile-open', '.rs-admin-brand', '.rs-admin-mobile-menu summary']) {
      const target = measurement.controls[selector];
      assert.ok(target && target.width >= 43.5 && target.height >= 44, `${width}x${height} ${selector} target is at least 44px`);
    }
    assert.ok(Number.parseFloat(measurement.controls['#tree-search-input'].fontSize) >= 16, `${width}x${height} tree search uses at least 16px text`);
    assert.ok(measurement.treeEntryWidths.every((value) => value >= 43.5), `${width}x${height} deep tree links retain a 44px hit width`);
    assert.ok(measurement.searchFocus.focused && measurement.searchFocus.boxShadow !== 'none', `${width}x${height} tree search has visible keyboard focus`);
    assert.ok(measurement.treeScrollable && measurement.lastTreeRowReachable, `${width}x${height} content tree can scroll to its final row`);
    assert.ok(measurement.tree.bottom <= height - 23, `${width}x${height} tree leaves at least 24px below the safe area`);
    assert.ok(Number.parseInt(measurement.treeLayer, 10) >= 35, `${width}x${height} content tree stays above Sveltia's editor toolbar`);
    assert.ok(Number.parseInt(measurement.navLayer, 10) >= 40, `${width}x${height} navigation stays above the content tree`);
    if (height <= 520) assert.ok(measurement.treeScrollHeight > measurement.treeClientHeight, `${width}x${height} full tree panel remains scrollable`);
  }
  await page.locator('.tree-list-wrap').evaluate((list) => { list.scrollTop = 0; });
  if (height <= 520) await page.locator('#rs-admin-tree').evaluate((tree) => { tree.scrollTop = 0; });
  await screenshot(page, `s085-${width}x${height}`);
  if (width <= 980) {
    await page.locator('#tree-mobile-close').click();
    assert.equal(await page.locator('#tree-mobile-open').getAttribute('aria-expanded'), 'false');
    await page.locator('#tree-mobile-open').click();
    await page.waitForFunction(() => { const tree = document.querySelector('#rs-admin-tree'); return tree && Math.abs(tree.getBoundingClientRect().left) < 1; });
  }
  return measurement;
}

try {
  await mkdir(OUTPUT, { recursive: true });
  files.set('src/data/home.json', await readFile('src/data/home.json', 'utf8'));
  for (const path of ['src/data/focus-defaults.json', 'src/data/clock-defaults.json']) {
    const defaults = JSON.parse(await readFile(path, 'utf8'));
    // 站长留空时，仅为内存仓补一张图库图，以便仍能回归移除图片。
    if (defaults.defaultBackground === '') {
      defaults.defaultBackground = [...readBackgroundPaths()].find(item => item.endsWith('.webp'));
    }
    files.set(path, JSON.stringify(defaults));
  }
  server = createServer(servePublic);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  report.browser = browser.version();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  context.setDefaultTimeout(15000);
  await context.addInitScript((token) => localStorage.setItem('sveltia-cms.user', JSON.stringify({ backendName: 'github', token, id: 17, name: 'S017 Fixture', login: 's017-fixture', email: 's017@example.test', avatarURL: '', profileURL: '', bot: false })), TOKEN);
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === baseUrl) return route.continue();
    if (url.origin !== API_ORIGIN) {
      report.externalRequests.push({ url: url.origin + url.pathname, method: request.method(), intercepted: true });
      if (url.origin === 'https://unpkg.com') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ version: '0.182.0' }) });
      if (url.origin === 'https://cdn.jsdelivr.net') return route.fulfill({ status: 204, body: '' });
      if (url.origin === 'https://www.githubstatus.com') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: { indicator: 'none', description: 'All Systems Operational' } }) });
      return route.abort();
    }
    const result = await api({ url: request.url(), method: request.method(), body: request.postData() });
    return route.fulfill({ status: result.status, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(result.data) });
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push({ message: error.message, stack: error.stack }));
  page.on('console', (message) => { if (message.type() === 'error') report.consoleErrors.push(message.text()); });
  await page.goto(baseUrl + '/admin/index.html#/collections/posts', { waitUntil: 'domcontentloaded' });
  await page.locator('#nc-root .app-shell').waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('#rs-posts-guide').waitFor({ state: 'visible', timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('#posts-guide-total')?.textContent === '1');
  assert.equal(await page.locator('#posts-guide-published').textContent(), '1');
  assert.equal(await page.locator('#posts-guide-drafts').textContent(), '0');
  assert.equal(await page.locator('#nc-root #page-container').isVisible(), false);
  report.initialCmsText = await page.locator('#nc-root').innerText();
  await screenshot(page, 'workbench-desktop');
  await page.locator('#posts-guide-native').click();
  await page.locator('#rs-posts-native-bar').waitFor({ state: 'visible' });
  await page.locator('#nc-root').getByText('Fixture Post', { exact: true }).waitFor({ state: 'visible' });
  await page.locator('#posts-guide-return').click();
  await page.locator('#rs-posts-guide').waitFor({ state: 'visible' });
  await page.locator('#nc-root .toolbar-wrapper button[aria-label="Assets"]').click();
  await page.waitForFunction(() => location.hash.startsWith('#/assets'));
  assert.equal(await page.locator('#rs-posts-guide').isVisible(), false);
  await page.locator('#nc-root #page-container[aria-label="Asset Library"]').waitFor({ state: 'visible' });
  await page.locator('.rs-admin-links [data-nav-route="posts"]').click();
  await page.locator('#rs-posts-guide').waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-nav-route]').count(), 10);
  assert.deepEqual(await page.locator('.rs-admin-nav > .rs-admin-links a[data-nav-route]').evaluateAll((links) => links.map((link) => [link.dataset.navRoute, link.textContent, link.getAttribute('href'), link.target])), [
    ['posts', '博客', '/admin/index.html#/collections/posts', '_self'],
    ['notes', '随心记录', '/admin/index.html#/collections/notes', '_self'],
    ['home', '首页设置', '/admin/index.html#/collections/_singletons/entries/home', '_self'],
    ['focus', 'Focus', '/admin/index.html#/collections/_singletons/entries/focus_defaults', '_self'],
    ['clock', 'Clock', '/admin/index.html#/collections/_singletons/entries/clock_defaults', '_self'],
  ]);
  pass('The actual Sveltia vendor mounts after the synchronous shared navigation');

  report.routeViews = {};
  for (const route of ['posts', 'notes', 'home', 'focus', 'clock']) {
    await page.locator('[data-nav-route="' + route + '"]').first().click();
    await page.waitForFunction((expected) => location.hash.includes(expected), route);
    if (route === 'focus' || route === 'clock') {
      const label = route === 'focus' ? 'Focus 默认背景' : 'Clock 默认背景';
      await page.locator('#nc-root .field[data-key-path="defaultBackground"]').getByText(label, { exact: true }).waitFor();
    } else {
      await page.waitForTimeout(500);
    }
    assert.equal(await page.locator('[data-nav-route="' + route + '"]').first().getAttribute('aria-current'), 'page');
    report.routeViews[route] = { text: (await page.locator('#nc-root').innerText()).slice(0, 5000), inputs: await page.locator('#nc-root input').evaluateAll((inputs) => inputs.map((input) => ({ type: input.type, value: input.value, label: input.getAttribute('aria-labelledby') }))) };
    if (route === 'home') {
      await page.locator('#nc-root input[type="text"]').nth(1).fill('Fixture Updated');
      const homeSave = page.waitForResponse((response) => response.url() === API_ORIGIN + '/graphql' && response.request().postData()?.includes('mutation('));
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await homeSave;
      assert.equal(report.writes.length, 1);
      assert.match(files.get('src/data/home.json'), /Fixture Updated/);
      pass('A singleton form loads and saves only into the in-memory repository fixture');
    }
  }
  await page.goBack();
  await page.locator('.rs-admin-links [data-nav-route="focus"][aria-current="page"]').waitFor();
  await page.goForward();
  await page.locator('.rs-admin-links [data-nav-route="clock"][aria-current="page"]').waitFor();
  assert.match(await page.locator('.rs-admin-context').textContent(), /Clock/);
  report.singletonForms = {};
  for (const [route, label, key, target] of [
    ['focus', 'Focus', 'durationMinutes', 30],
    ['clock', 'Clock', 'overlayPercent', 10],
  ]) {
    const path = 'src/data/' + route + '-defaults.json';
    const other = route === 'clock' ? 'src/data/focus-defaults.json' : 'src/data/clock-defaults.json';
    const untouched = files.get(other);
    const original = JSON.parse(files.get(path));
    const value = original[key] === target ? target + 1 : target;
    const settingsPage = await context.newPage();
    settingsPage.on('pageerror', error => report.pageErrors.push({ message: error.message, stack: error.stack }));
    const url = baseUrl + '/admin/index.html#/collections/_singletons/entries/' + route + '_defaults';
    await settingsPage.goto(url, { waitUntil: 'domcontentloaded' });
    const image = settingsPage.locator('#nc-root .field[data-key-path="defaultBackground"]');
    const filename = image.getByRole('textbox', { name: label + ' 默认背景', exact: true });
    const number = settingsPage.locator('#nc-root .field[data-key-path="' + key + '"]').getByRole('spinbutton');
    const saveSettings = async expected => {
      const saved = settingsPage.waitForResponse(response => response.url() === API_ORIGIN + '/graphql' && response.request().postData()?.includes('mutation('));
      await settingsPage.getByRole('button', { name: 'Save', exact: true }).click();
      await saved;
      const write = report.writes.at(-1);
      assert.deepEqual(write.additions.map(item => item.path), [path]);
      assert.equal(write.deletions.length, 0);
      assert.deepEqual(JSON.parse(files.get(path)), expected);
      assert.equal(files.get(other), untouched);
    };
    assert.equal(await filename.innerText(), original.defaultBackground);
    await settingsPage.getByText('显示数字秒', { exact: true }).first().waitFor({ state: 'visible' });
    assert.equal(Number(await number.inputValue()), original[key]);
    report.singletonForms[route] = { background: original.defaultBackground, key, value };
    await screenshot(settingsPage, route + '-settings');
    await number.fill(String(value));
    await saveSettings({ ...original, [key]: value });
    pass(label + ' saves ' + key + ' without changing the default image or the other singleton');

    await settingsPage.reload({ waitUntil: 'domcontentloaded' });
    assert.equal(Number(await number.inputValue()), value);
    assert.equal(await filename.innerText(), original.defaultBackground);
    await image.getByRole('button', { name: 'remove_image', exact: true }).click();
    await saveSettings({ ...original, [key]: value, defaultBackground: '' });
    pass(label + ' clears just its own default image and retains the saved settings');
    await settingsPage.close();
  }
  await page.goto(baseUrl + '/admin/index.html#/collections/_singletons/entries/focus_defaults', { waitUntil: 'domcontentloaded' });
  await page.locator('#nc-root .field[data-key-path="durationMinutes"]').waitFor({ state: 'visible' });
  for (const route of ['home', 'focus', 'clock']) {
    assert.match(report.routeViews[route].text, /Save/);
    assert.match(report.routeViews[route].text, /editing/);
  }
  pass('Five content/settings routes, current context and browser history remain synchronized');

  await page.locator('.rs-admin-links [data-nav-route="posts"]').click();
  // 左树先于列表出现。等 CMS 完成切页并呈现引导卡再改变视口，避免中止正在进行的视图过渡。
  await page.locator('#rs-posts-guide').waitFor({ state: 'visible' });
  await page.evaluate(async () => { await document.activeViewTransition?.finished; });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#posts-guide-open-tree').waitFor({ state: 'visible' });
  const guideOpenBox = await page.locator('#posts-guide-open-tree').boundingBox();
  assert.ok(guideOpenBox.width >= 44 && guideOpenBox.height >= 44, 'mobile guide open-tree button is at least 44px');
  await page.locator('#posts-guide-open-tree').click();
  await page.locator('#rs-admin-tree.is-open').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#posts-guide-open-tree').getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#rs-admin-tree')?.classList.contains('is-open'));
  assert.equal(await page.locator('#posts-guide-open-tree').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'posts-guide-open-tree');
  await page.locator('summary[aria-label="打开后台导航"]').focus();
  await page.keyboard.press('Enter');
  const desktopLinks = await page.locator('.rs-admin-nav > .rs-admin-links a').evaluateAll((links) => links.map((link) => [link.textContent.trim(), link.getAttribute('href')]));
  const mobileLinks = await page.locator('.rs-admin-mobile-menu-panel a').evaluateAll((links) => links.map((link) => [link.textContent.trim(), link.getAttribute('href')]));
  assert.deepEqual(mobileLinks, desktopLinks);
  const hitTargets = await page.locator('.rs-admin-mobile-menu-panel a').evaluateAll((links) => links.map((link) => { const rect = link.getBoundingClientRect(); return { width: rect.width, height: rect.height }; }));
  assert.ok(hitTargets.every(({ width, height }) => width >= 44 && height >= 44));
  assert.ok((await page.locator('.rs-admin-mobile-menu summary').boundingBox()).height >= 44);
  assert.ok((await page.locator('#tree-mobile-open').boundingBox()).height >= 44);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await screenshot(page, 'workbench-mobile');
  pass('The mobile details menu opens by keyboard and fits the viewport');

  await page.locator('.rs-admin-mobile-menu').evaluate((menu) => menu.removeAttribute('open'));
  for (let index = 0; index < 18; index += 1) {
    files.set(`src/content/posts/s085-fixture-${index}.mdoc`, [
      '---',
      `title: S085 Tree Item ${index + 1}`,
      'description: Tree measurement fixture',
      'category: Test',
      'tags: []',
      'parent: null',
      `order: ${index}`,
      'draft: false',
      '---',
      'Tree fixture content.',
    ].join('\n'));
  }
  files.set('src/content/posts/s085-parent.mdoc', ['---', 'title: S085 Parent', 'description: Tree measurement fixture', 'category: Test', 'tags: []', 'parent: null', 'order: 18', 'draft: false', '---', 'Parent fixture.'].join('\n'));
  files.set('src/content/posts/s085-child.mdoc', ['---', 'title: S085 Child', 'description: Tree measurement fixture', 'category: Test', 'tags: []', 'parent: s085-parent', 'order: 0', 'draft: false', '---', 'Child fixture.'].join('\n'));
  for (let depth = 1; depth <= 6; depth += 1) {
    files.set(`src/content/posts/s085-deep-${depth}.mdoc`, ['---', `title: Deep Fixture ${depth} with a long title to verify contained truncation`, 'description: Deep tree fixture', 'category: Test', 'tags: []', `parent: ${depth === 1 ? 's085-child' : 's085-deep-' + (depth - 1)}`, 'order: 0', 'draft: false', '---', 'Nested fixture.'].join('\n'));
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('#tree-refresh').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-tree-row]').length >= 27);
  assert.equal(await page.locator('#posts-guide-total').textContent(), '27');
  report.s085 = { viewports: {} };
  for (const [width, height] of [[320, 844], [390, 844], [844, 390], [1440, 1000]]) {
    report.s085.viewports[width + 'x' + height] = await measureS085(page, width, height);
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  report.s085.reducedMotion = await page.locator('#rs-admin-tree').evaluate((tree) => ({ transitionProperty: getComputedStyle(tree).transitionProperty, transitionDuration: getComputedStyle(tree).transitionDuration }));
  assert.equal(report.s085.reducedMotion.transitionProperty, 'none', 'reduced motion disables the tree transform transition');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(100);
  if (!(await page.locator('#rs-admin-tree.is-open').count())) await page.locator('#tree-mobile-open').click();
  await page.locator('#rs-admin-tree.is-open').waitFor({ state: 'visible' });
  await page.locator('#tree-list').evaluate((list) => { list.hidden = true; });
  await page.locator('#tree-empty').evaluate((empty) => { empty.hidden = false; });
  await page.locator('#tree-connect').scrollIntoViewIfNeeded();
  report.s085.emptyStateButton = await page.locator('#tree-connect').boundingBox();
  assert.ok(report.s085.emptyStateButton.width >= 44 && report.s085.emptyStateButton.height >= 44, 'empty-state connect action is at least 44px');
  report.s085.emptyStateReachable = await page.locator('#tree-connect').evaluate((button) => { const rect = button.getBoundingClientRect(); const tree = document.querySelector('#rs-admin-tree').getBoundingClientRect(); return rect.top >= tree.top && rect.bottom <= tree.bottom && document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === button; });
  assert.equal(report.s085.emptyStateReachable, true, 'empty-state connection action is visible and unobstructed');
  await page.locator('#tree-empty').evaluate((empty) => { empty.hidden = true; });
  await page.locator('#tree-list').evaluate((list) => { list.hidden = false; });
  await page.locator('#tree-confirm').evaluate((dialog) => dialog.showModal());
  report.s085.confirmButtons = await page.locator('.confirm-actions button').evaluateAll((buttons) => buttons.map((button) => { const rect = button.getBoundingClientRect(); return { width: rect.width, height: rect.height }; }));
  assert.ok(report.s085.confirmButtons.every(({ width, height }) => width >= 44 && height >= 44), 'confirmation dialog actions are at least 44px');
  await page.locator('#tree-confirm').evaluate((dialog) => dialog.close());
  await page.setViewportSize({ width: 844, height: 390 });
  await page.locator('summary[aria-label="打开后台导航"]').click();
  await page.locator('.rs-admin-mobile-menu-panel a').last().waitFor({ state: 'visible' });
  report.s085.mobileMenu = await page.evaluate(async () => {
    const panel = document.querySelector('.rs-admin-mobile-menu-panel');
    const last = panel?.querySelector('a:last-of-type');
    if (panel && last) {
      panel.style.scrollBehavior = 'auto';
      last.scrollIntoView({ block: 'end', inline: 'nearest' });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
    const panelRect = panel?.getBoundingClientRect();
    const lastRect = last?.getBoundingClientRect();
    const linkTargets = [...(panel?.querySelectorAll('a') || [])].map((link) => { const rect = link.getBoundingClientRect(); return { width: rect.width, height: rect.height }; });
    return { scrollHeight: panel?.scrollHeight || 0, clientHeight: panel?.clientHeight || 0, scrollTop: panel?.scrollTop || 0, lastLinkReachable: Boolean(panelRect && lastRect && lastRect.bottom <= panelRect.bottom + 1 && lastRect.top >= panelRect.top - 1), linkTargets };
  });
  assert.ok(report.s085.mobileMenu.scrollHeight > report.s085.mobileMenu.clientHeight, '844x390 mobile navigation has an internal scroll region');
  assert.ok(report.s085.mobileMenu.linkTargets.every(({ width, height }) => width >= 44 && height >= 44), '844x390 mobile navigation links retain 44px hit targets');
  assert.equal(report.s085.mobileMenu.lastLinkReachable, true, '844x390 mobile navigation can scroll its last link into view');
  await screenshot(page, 's085-menu-844x390');
  await page.locator('summary[aria-label="打开后台导航"]').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.rs-admin-brand').focus();
  await page.keyboard.press('/');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'tree-search-input');
  await page.locator('#tree-search-input').fill('S085 Child');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-tree-row]')].filter((row) => !row.hidden).length === 2);
  await page.locator('[data-filter=published]').click();
  await page.waitForFunction(() => [...document.querySelectorAll('[data-tree-row]')].filter((row) => !row.hidden).length === 2);
  assert.equal(await page.locator('#posts-guide-total').textContent(), '27');
  await page.locator('#tree-search-input').fill('');
  await page.locator('[data-filter=all]').click();
  await page.waitForFunction(() => [...document.querySelectorAll('[data-tree-row]')].filter((row) => !row.hidden).length >= 21);
  pass('The tree search shortcut, filtering and result restoration remain operable');
  pass('The workbench tree and navigation controls are measured across the S085 viewport matrix');

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('.rs-admin-links [data-nav-route="posts"]').click();
  await page.locator('#rs-posts-guide').waitFor({ state: 'visible' });
  await page.locator('[data-tree-row][data-id="fixture-post"] a.tree-entry').click();
  await page.waitForTimeout(700);
  assert.equal(await page.locator('#rs-posts-guide').isVisible(), false);
  const titleField = page.getByRole('textbox', { name: '标题', exact: true });
  await titleField.fill('Fixture Post Edited');
  assert.equal(await titleField.inputValue(), 'Fixture Post Edited');
  await screenshot(page, 'post-editor');
  const saveResponse = page.waitForResponse((response) => response.url() === API_ORIGIN + '/graphql' && response.request().postData()?.includes('mutation('));
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await saveResponse;
  assert.equal(report.writes.length, 6);
  assert.match(files.get('src/content/posts/fixture-post.mdoc'), /title: Fixture Post Edited/);
  pass('Sveltia edits and saves a content entry only into the in-memory repository fixture');

  assert.deepEqual(report.writes.map(write => write.additions.map(item => item.path)), [
    ['src/data/home.json'], ['src/data/focus-defaults.json'], ['src/data/focus-defaults.json'],
    ['src/data/clock-defaults.json'], ['src/data/clock-defaults.json'], ['src/content/posts/fixture-post.mdoc'],
  ]);
  assert.ok(report.externalRequests.every((item) => item.intercepted && item.method === 'GET'));
  assert.ok(report.requests.every((item) => item.method === 'GET' || item.path === '/graphql'));
  assert.equal(report.pageErrors.length, 0);
  report.resources.browserClosed = true;
  await context.close();
  await new Promise((done) => server.close(done));
  report.resources.serverClosed = true;
  report.complete = true;
} catch (error) {
  report.complete = false;
  report.failure = { message: error.message, stack: error.stack };
  console.error(error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server?.listening) { server.closeAllConnections(); await new Promise((done) => server.close(done)); report.resources.serverClosed = true; }
  await mkdir(OUTPUT, { recursive: true });
  await writeFile(join(OUTPUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log('Report ' + join(OUTPUT, 'report.json') + ' — ' + report.checks.length + ' checks');
}
