import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { chromium } from 'playwright';

const PUBLIC = resolve('public');
const OUTPUT = resolve('output/s017/admin-workspace');
const API_ORIGIN = 'https://api.github.com';
const TOKEN = 's017-fixture-token';
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.yml': 'text/yaml' };
const files = new Map([
  ['src/content/posts/fixture-post.mdoc', ['---', 'title: Fixture Post', 'description: Fixture body', 'category: Test', 'tags: []', 'cover: /img/covers/fixture.webp', 'date: 2026-11-19', 'updated: ""', 'parent: ""', 'order: 0', 'draft: false', '---', 'Fixture body content.'].join('\n')],
  ['src/content/notes/fixture-note.mdoc', ['---', 'slug: fixture-note', 'title: Fixture Note', 'date: 2026-11-19', 'tags: []', 'draft: false', '---', 'Fixture note.'].join('\n')],
  ['src/data/home.json', JSON.stringify({ kicker: 'Fixture', avatar: '/img/avatar.webp', username: 'ruansilver', usernameSplit: 4, signature: 'Fixture signature', socials: [], meta: { vol: '01', year: '2026', coords: '0,0' } })],
  ['src/data/immersive-pages.json', JSON.stringify({ clockDefaultBackground: '', focusDefaultBackground: '' })],
  ['src/data/focus-defaults.json', JSON.stringify({ durationMinutes: 25, presetMinutes: [25, 50], sound: 'glass', soundEnabled: true, volume: 0.5, showSeconds: false, autoHideControls: false, breathingEnabled: false, textTone: 'auto', overlayMode: 'auto', overlayPercent: 0, solidBackground: false })],
  ['src/data/clock-defaults.json', JSON.stringify({ showSeconds: false, textTone: 'auto', overlayMode: 'auto', overlayPercent: 0, solidBackground: false })],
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
  await page.screenshot({ path, fullPage: true, animations: 'disabled' });
  report.screenshots.push({ path, viewport: page.viewportSize() });
}

try {
  await mkdir(OUTPUT, { recursive: true });
  for (const path of ['src/data/home.json', 'src/data/immersive-pages.json', 'src/data/focus-defaults.json', 'src/data/clock-defaults.json']) files.set(path, await readFile(path, 'utf8'));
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
  await page.waitForTimeout(3000);
  report.initialCmsText = await page.locator('#nc-root').innerText();
  await screenshot(page, 'workbench-desktop');
  assert.equal(await page.locator('[data-nav-route]').count(), 12);
  assert.deepEqual(await page.locator('.rs-admin-nav > .rs-admin-links a[data-nav-route]').evaluateAll((links) => links.map((link) => [link.dataset.navRoute, link.textContent, link.getAttribute('href'), link.target])), [
    ['posts', '博客', '/admin/index.html#/collections/posts', '_self'],
    ['notes', '随心记录', '/admin/index.html#/collections/notes', '_self'],
    ['home', '首页设置', '/admin/index.html#/collections/_singletons/entries/home', '_self'],
    ['immersive', '沉浸页', '/admin/index.html#/collections/_singletons/entries/immersive_pages', '_self'],
    ['focus', 'Focus', '/admin/index.html#/collections/_singletons/entries/focus_defaults', '_self'],
    ['clock', 'Clock', '/admin/index.html#/collections/_singletons/entries/clock_defaults', '_self'],
  ]);
  pass('The actual Sveltia vendor mounts after the synchronous shared navigation');

  report.routeViews = {};
  for (const route of ['posts', 'notes', 'home', 'immersive', 'focus', 'clock']) {
    await page.locator('[data-nav-route="' + route + '"]').first().click();
    await page.waitForFunction((expected) => location.hash.includes(expected), route);
    await page.waitForTimeout(500);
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
  await page.goForward();
  assert.match(await page.locator('.rs-admin-context').textContent(), /Clock/);
  const directPage = await context.newPage();
  await directPage.goto(baseUrl + '/admin/index.html#/collections/_singletons/entries/focus_defaults', { waitUntil: 'domcontentloaded' });
  await directPage.waitForTimeout(2500);
  report.focusFreshPageText = await directPage.locator('#nc-root').innerText();
  report.focusFreshPageInputs = await directPage.locator('#nc-root input').evaluateAll((inputs) => inputs.map((input) => ({ type: input.type, value: input.value, label: input.getAttribute('aria-labelledby') })));
  await directPage.locator('#nc-root input[aria-labelledby]').nth(0).fill('30');
  const focusSave = directPage.waitForResponse((response) => response.url() === API_ORIGIN + '/graphql' && response.request().postData()?.includes('mutation('));
  await directPage.getByRole('button', { name: 'Save', exact: true }).click();
  await focusSave;
  assert.equal(JSON.parse(files.get('src/data/focus-defaults.json')).durationMinutes, 30);
  pass('Focus settings load, edit and save into the in-memory repository fixture');
  await directPage.close();
  report.singletonForms = {};
  for (const [route, field] of [['immersive', 'Clock 默认背景'], ['clock', '显示数字秒']]) {
    const settingsPage = await context.newPage();
    await settingsPage.goto(baseUrl + '/admin/index.html#/collections/_singletons/entries/' + (route === 'immersive' ? 'immersive_pages' : 'clock_defaults'), { waitUntil: 'domcontentloaded' });
    await settingsPage.getByText(field, { exact: true }).first().waitFor({ state: 'visible', timeout: 12000 });
    report.singletonForms[route] = { text: (await settingsPage.locator('#nc-root').innerText()).slice(0, 2500), inputs: await settingsPage.locator('#nc-root input').evaluateAll((inputs) => inputs.map((input) => ({ type: input.type, value: input.value, label: input.getAttribute('aria-labelledby') }))), checkboxes: await settingsPage.locator('#nc-root [role=checkbox]').evaluateAll((controls) => controls.map((control) => ({ label: control.getAttribute('aria-label'), checked: control.getAttribute('aria-checked') }))) };
    if (route === 'immersive') {
      assert.match(report.singletonForms[route].text, /沉浸页设置/);
      assert.match(report.singletonForms[route].text, /Clock 默认背景/);
      pass('Immersive settings load through the actual Sveltia singleton editor');
    } else {
      await settingsPage.locator('#nc-root input[aria-labelledby]').nth(0).fill('10');
      const save = settingsPage.waitForResponse((response) => response.url() === API_ORIGIN + '/graphql' && response.request().postData()?.includes('mutation('));
      await settingsPage.getByRole('button', { name: 'Save', exact: true }).click();
      await save;
      assert.equal(JSON.parse(files.get('src/data/clock-defaults.json')).overlayPercent, 10);
      pass('Clock settings load, edit and save into the in-memory repository fixture');
    }
    await screenshot(settingsPage, route + '-settings');
    await settingsPage.close();
  }
  await page.goto(baseUrl + '/admin/index.html#/collections/_singletons/entries/focus_defaults', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  report.focusDirectText = await page.locator('#nc-root').innerText();
  report.focusDirectInputs = await page.locator('#nc-root input').evaluateAll((inputs) => inputs.map((input) => ({ type: input.type, value: input.value, label: input.getAttribute('aria-labelledby') })));
  report.focusEditorHtml = await page.locator('#nc-root .content-editor').innerHTML().catch(() => 'missing editor');
  for (const route of ['home', 'immersive', 'focus', 'clock']) {
    assert.match(report.routeViews[route].text, /Save/);
    assert.match(report.routeViews[route].text, /editing/);
  }
  pass('Six content/settings routes, current context and browser history remain synchronized');

  await page.locator('.rs-admin-links [data-nav-route="posts"]').click();
  await page.getByText('Fixture Post', { exact: true }).waitFor({ state: 'visible' });
  await page.setViewportSize({ width: 390, height: 844 });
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

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('.rs-admin-links [data-nav-route="posts"]').click();
  await page.getByText('Fixture Post', { exact: true }).last().click();
  await page.waitForTimeout(700);
  const titleField = page.getByRole('textbox', { name: '标题', exact: true });
  await titleField.fill('Fixture Post Edited');
  const saveResponse = page.waitForResponse((response) => response.url() === API_ORIGIN + '/graphql' && response.request().postData()?.includes('mutation('));
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await saveResponse;
  assert.equal(report.writes.length, 4);
  assert.match(files.get('src/content/posts/fixture-post.mdoc'), /title: Fixture Post Edited/);
  pass('Sveltia edits and saves a content entry only into the in-memory repository fixture');
  report.editorText = await page.locator('#nc-root').innerText();
  report.editorInputs = await page.locator('#nc-root input').evaluateAll((inputs) => inputs.map((input) => ({ name: input.name, type: input.type, value: input.value, aria: input.getAttribute('aria-label') })));
  report.inputHtml = await page.locator('#nc-root input').evaluateAll((inputs) => inputs.map((input) => input.parentElement?.parentElement?.outerHTML?.slice(0, 900)));
  await screenshot(page, 'post-editor');

  assert.equal(report.writes.length, 4);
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
