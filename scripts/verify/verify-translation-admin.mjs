import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { chromium } from 'playwright';
import { normalizeTranslationBaseUrl } from '../../server/transfer/translation-contract.mjs';

const PUBLIC = resolve('public');
const OUTPUT = resolve('output/s064/admin');
const CONFIGURATION_PATH = '/api/transfer/admin/translation';
const FIXTURE_KEY = 'isolated-admin-fixture-key';
const FIXTURE_GITHUB_TOKEN = 'isolated-cms-github-token';
const PRIVATE_ERROR_MARKER = 'isolated-upstream-error-must-stay-hidden';
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };
const report = {
  startedAt: new Date().toISOString(),
  scope: 'Real public/admin DOM and module in installed Chrome. page.route supplies isolated HTTP fixtures. GitHub login state and management API responses are isolated fixtures; durable storage and live GitHub authorization are separate checks.',
  checks: [],
  screenshots: [],
  pageErrors: [],
  resources: { browserClosed: false, serverClosed: false },
};
let browser;
const heldRequests = new Set();
const server = createServer(async (request, response) => {
  try {
    let pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    if (pathname.endsWith('/')) pathname += 'index.html';
    const file = resolve(PUBLIC, `.${pathname}`);
    if (relative(PUBLIC, file).startsWith('..')) throw new Error('outside public');
    const body = await readFile(file);
    response.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end();
  }
});

function pass(name) {
  report.checks.push(name);
  console.log(`PASS — ${name}`);
}

function deferred() {
  let resolvePromise;
  const promise = new Promise((done) => { resolvePromise = done; });
  return { promise, resolve: resolvePromise };
}

function holdNext(fixture, kind) {
  const hold = { kind, started: deferred(), released: deferred(), done: deferred() };
  fixture.hold = hold;
  heldRequests.add(hold);
  return hold;
}

async function waitForStatus(page, text) {
  await page.getByRole('status').filter({ hasText: text }).waitFor({ state: 'visible' });
}

async function assertCmsTokenReads(page) {
  const calls = await page.evaluate(() => window.__adminStorageCalls);
  assert.ok(calls.length > 0);
  assert.ok(calls.every(({ method, key }) => method === 'getItem' && key === 'sveltia-cms.user'));
}

async function openFixture(baseUrl, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  context.setDefaultTimeout(10000);
  await context.addInitScript(({ githubToken }) => {
    if (githubToken !== null) localStorage.setItem('sveltia-cms.user', JSON.stringify({ token: githubToken }));
    window.__adminFetchReceipts = [];
    window.__adminStorageCalls = [];
    const originalFetch = window.fetch;
    window.fetch = (input, init = {}) => {
      const receipt = {
        path: new URL(typeof input === 'string' ? input : input.url, location.href).pathname,
        method: init.method || 'GET',
        credentials: init.credentials,
        cache: init.cache,
        redirect: init.redirect,
        hasSignal: Boolean(init.signal),
        hasGitHubAuthorization: init.headers?.Authorization === `Bearer ${githubToken}`,
        aborted: false,
        settled: false,
      };
      window.__adminFetchReceipts.push(receipt);
      init.signal?.addEventListener('abort', () => { receipt.aborted = true; }, { once: true });
      return originalFetch(input, init).finally(() => { receipt.settled = true; });
    };
    for (const method of ['getItem', 'setItem', 'removeItem', 'clear']) {
      const original = Storage.prototype[method];
      Storage.prototype[method] = function (...args) {
        window.__adminStorageCalls.push({ method, key: args[0] ?? null });
        return original.apply(this, args);
      };
    }
  }, { githubToken: options.githubToken === undefined ? FIXTURE_GITHUB_TOKEN : options.githubToken });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  const fixture = {
    context,
    page,
    configuration: {
      revision: 0, baseUrl: '', hasApiKey: false, model: '', dailyLimit: 1000, minuteLimit: 20,
      usage: { day: '2026-11-07', attempts: 0 },
      ...options.configuration,
    },
    models: ['chat-main', '模型-中文', '<img src=x onerror=window.__unsafeModel=true>'],
    statuses: { load: 200, save: 200, models: 200, ...options.statuses },
    requests: [],
  };
  await page.route('**/api/transfer/admin/translation**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const kind = url.pathname.endsWith('/models') ? 'models' : request.method() === 'GET' ? 'load' : 'save';
    const body = request.postDataJSON();
    fixture.requests.push({ kind, method: request.method(), pathname: url.pathname, query: url.search, body });
    const hold = fixture.hold?.kind === kind ? fixture.hold : undefined;
    if (hold) {
      fixture.hold = undefined;
      hold.started.resolve();
      await hold.released.promise;
    }
    try {
      const status = fixture.statuses[kind];
      let result;
      if (status !== 200) {
        result = { error: PRIVATE_ERROR_MARKER, apiKey: FIXTURE_KEY };
      } else if (kind === 'models') {
        result = { revision: fixture.modelsRevision ?? fixture.configuration.revision, models: fixture.models };
      } else {
        if (kind === 'save') {
          fixture.configuration = {
            ...fixture.configuration,
            revision: fixture.configuration.revision + 1,
            baseUrl: normalizeTranslationBaseUrl(body.baseUrl),
            hasApiKey: fixture.configuration.hasApiKey || Boolean(body.apiKey),
            model: body.model,
            dailyLimit: body.dailyLimit,
            minuteLimit: body.minuteLimit,
          };
        }
        result = fixture.configuration;
      }
      await route.fulfill({ status, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(result) });
    } finally {
      if (hold) {
        heldRequests.delete(hold);
        hold.done.resolve();
      }
    }
  });
  await page.goto(`${baseUrl}/admin/translation.html`, { waitUntil: 'domcontentloaded' });
  return fixture;
}

async function save(page) {
  await page.getByRole('button', { name: '保存配置', exact: true }).click();
  await waitForStatus(page, '配置已保存');
}

async function verifyConnectionEdits(baseUrl) {
  const root = 'https://api.example.com';
  for (const prefix of [root, root + '/proxy']) {
    const fixture = await openFixture(baseUrl, { configuration: {
      revision: 1, baseUrl: prefix + '/v1', hasApiKey: true, model: 'chat-main',
    } });
    const { page, requests } = fixture;
    const input = page.locator('#translation-base-url');
    const models = page.locator('#translation-load-models');
    const reason = page.locator('#translation-load-models-reason');
    const picker = page.locator('#translation-model-picker');
    const list = page.locator('#translation-model-list');
    await waitForStatus(page, '已加载最新配置');
    assert.equal(await picker.isVisible(), false);
    assert.equal(await reason.isVisible(), false);
    let revision = 1;
    for (const suffix of ['', '/v1', '/v1/']) {
      await input.fill(prefix + suffix);
      assert.ok(await models.isEnabled());
      await models.click();
      await waitForStatus(page, '已获取 3 个模型');
      assert.equal(await picker.isVisible(), true);
      assert.deepEqual(requests.at(-1).body, { revision });
      await list.selectOption('模型-中文');
      await page.locator('#translation-daily-limit').fill(String(320 + revision));
      await save(page);
      assert.deepEqual(requests.at(-1).body, {
        revision, baseUrl: prefix + suffix, model: '模型-中文', dailyLimit: 320 + revision, minuteLimit: 20,
      });
      assert.equal(await input.inputValue(), prefix + '/v1');
      assert.equal(await page.locator('#translation-revision').textContent(), '版本 ' + ++revision);
      assert.equal(await picker.isVisible(), false);
      assert.equal(await list.locator('option').count(), 1);
    }
    await models.click();
    await waitForStatus(page, '已获取 3 个模型');
    assert.equal(await picker.isVisible(), true);
    await page.locator('#translation-api-key').fill(FIXTURE_KEY);
    assert.ok(await models.isDisabled() && await list.isDisabled());
    assert.equal(await picker.isVisible(), false);
    assert.match(await reason.textContent(), /先点击“保存配置”/);
    await page.locator('#translation-api-key').fill('');
    const before = requests.length;
    await input.fill(prefix + '/other');
    await page.locator('#translation-save').click();
    await waitForStatus(page, '请为当前 Base URL 输入 API Key');
    assert.ok(await models.isDisabled() && await list.isDisabled());
    assert.equal(await picker.isVisible(), false);
    assert.match(await reason.textContent(), /先点击“保存配置”/);
    for (const address of [prefix + '?', prefix + '/v2', root + '/'.repeat(2026),
      root + '/' + 'a'.repeat(2022), root + '/' + '中'.repeat(225)]) {
      await input.fill(address);
      assert.equal(await input.inputValue(), address);
      assert.ok(await models.isDisabled() && await list.isDisabled());
      await page.locator('#translation-save').click();
      await waitForStatus(page, '2048');
      assert.ok(await input.isEnabled());
    }
    assert.equal(requests.length, before);
    assert.equal(fixture.configuration.revision, revision);
    await input.fill(prefix);
    fixture.modelsRevision = revision - 1;
    await models.click();
    await waitForStatus(page, '配置已被更新');
    assert.equal(await picker.isVisible(), false);
    assert.equal(await list.locator('option').count(), 1);
    assert.match(await reason.textContent(), /重新加载/);
    assert.ok(await input.isDisabled());
    await fixture.context.close();
  }
  pass('Root and proxy variants keep the saved Key and revision-bound list, while edits and invalid input block reuse');
}

async function verifyLegacyRepair(baseUrl) {
  const exact = 'https://api.example.com/' + 'a'.repeat(2021);
  const fixture = await openFixture(baseUrl, { configuration: {
    revision: 7, baseUrl: exact + 'a/v1', hasApiKey: true, model: 'chat-main',
  } });
  const { page, requests } = fixture;
  const input = page.locator('#translation-base-url');
  const key = page.locator('#translation-api-key');
  const models = page.locator('#translation-load-models');
  await waitForStatus(page, '请修正地址');
  assert.equal(await input.inputValue(), exact + 'a/v1');
  assert.ok(await input.isEnabled() && await models.isDisabled());
  assert.equal(await key.inputValue(), '');
  await input.fill(exact);
  await page.locator('#translation-save').click();
  await waitForStatus(page, '请为当前 Base URL 输入 API Key');
  assert.equal(requests.length, 1);
  await key.fill(FIXTURE_KEY);
  await save(page);
  assert.equal(requests.at(-1).body.revision, 7);
  assert.equal(await key.inputValue(), '');
  await page.reload();
  await waitForStatus(page, '已加载最新配置');
  assert.equal(await input.inputValue(), exact + '/v1');
  assert.ok(await input.isEnabled());
  await models.click();
  await waitForStatus(page, '已获取 3 个模型');
  assert.deepEqual(requests.at(-1).body, { revision: 8 });
  await page.locator('#translation-model').fill('');
  await save(page);
  assert.equal(Object.hasOwn(requests.at(-1).body, 'apiKey'), false);
  assert.equal(fixture.configuration.revision, 9);
  assert.equal(fixture.configuration.model, '');
  assert.ok(await models.isEnabled());
  await fixture.context.close();
  pass('A legacy 2049-character address can be replaced, reloaded at 2048 and edited without exposing the Key');
}

async function screenshot(page, name) {
  const path = join(OUTPUT, `${name}.png`);
  await page.screenshot({ path, fullPage: true, animations: 'disabled' });
  report.screenshots.push({ path, viewport: page.viewportSize() });
}

try {
  await mkdir(OUTPUT, { recursive: true });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROME_BIN || '/usr/bin/google-chrome',
    headless: true,
    args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'],
  });
  report.browser = browser.version();
  for (const [user, expectedText, expectedRequests] of [
    [{ backendName: 'local' }, '请点击下方按钮选择项目根目录', 0],
    [{}, '请先在 Sveltia 内容库完成 GitHub 登录', 0],
    [{ backendName: 'github', token: FIXTURE_GITHUB_TOKEN }, '没有可展示的博客节点', 2],
  ]) {
    const contentContext = await browser.newContext();
    await contentContext.addInitScript((storedUser) => {
      localStorage.setItem('sveltia-cms.user', JSON.stringify(storedUser));
    }, user);
    const contentPage = await contentContext.newPage();
    const contentErrors = [];
    const githubRequests = [];
    contentPage.on('pageerror', (error) => contentErrors.push(error.message));
    await contentPage.route('**/sveltia-cms.js', (route) => route.fulfill({ contentType: 'text/javascript', body: '' }));
    await contentPage.route('https://api.github.com/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      githubRequests.push({ method: request.method(), path: url.pathname + url.search,
        authorized: request.headers().authorization === `Bearer ${FIXTURE_GITHUB_TOKEN}` });
      const head = { ref: 'refs/heads/main', object: { sha: '1'.repeat(40) } };
      await route.fulfill({ json: url.pathname.endsWith('/git/ref/heads/main') ? head : [] });
    });
    await contentPage.goto(`${baseUrl}/admin/index.html`, { waitUntil: 'domcontentloaded' });
    await contentPage.locator('#tree-empty-text').filter({ hasText: expectedText }).waitFor({ state: 'visible', timeout: 5000 });
    assert.deepEqual(contentErrors, []);
    assert.equal(await contentPage.locator('#tree-refresh').isEnabled(), true);
    assert.equal(githubRequests.length, expectedRequests);
    assert.ok(githubRequests.every(request => request.method === 'GET' && request.authorized));
    if (expectedRequests) assert.deepEqual(githubRequests.map(request => request.path), [
      '/repos/ruansilver/ruansilver/git/ref/heads/main',
      '/repos/ruansilver/ruansilver/contents/src/content/posts?ref=' + '1'.repeat(40),
    ]);
    const links = contentPage.locator('.rs-admin-nav a[href="/admin/translation.html"]');
    assert.deepEqual(await links.allTextContents(), ['翻译设置', '翻译设置']);
    await contentContext.close();
  }
  pass('The actual content tree preserves local, signed-out and GitHub login modes through the shared reader');

  await verifyLegacyRepair(baseUrl);
  await verifyConnectionEdits(baseUrl);

  const fixture = await openFixture(baseUrl);
  const { page } = fixture;
  await waitForStatus(page, '已加载最新配置');
  assert.equal(await page.getByLabel('API Key', { exact: true }).inputValue(), '');
  assert.equal(await page.getByLabel('API Key', { exact: true }).getAttribute('type'), 'password');
  assert.equal(await page.getByLabel('API Key', { exact: true }).getAttribute('autocomplete'), 'off');
  assert.equal(await page.getByLabel('每日调用上限', { exact: true }).inputValue(), '1000');
  assert.equal(await page.getByLabel('每分钟调用上限', { exact: true }).inputValue(), '20');
  assert.equal(await page.getByRole('button', { name: '获取模型', exact: true }).isDisabled(), true);
  assert.equal(await page.locator('#translation-model-picker').isVisible(), false);
  assert.match(await page.locator('#translation-load-models-reason').textContent(), /尚未保存可用连接/);
  assert.equal(await page.locator('#translation-revision').textContent(), '版本 0');
  pass('Initial redacted configuration renders revision zero, empty password Key, hidden candidate picker and disabled reason');

  await page.getByLabel('Base URL', { exact: true }).fill('https://models.example.test/proxy/v1');
  await page.getByLabel('API Key', { exact: true }).fill(FIXTURE_KEY);
  await page.getByLabel('每日调用上限', { exact: true }).fill('321');
  await page.getByLabel('每分钟调用上限', { exact: true }).fill('12');
  await save(page);
  assert.deepEqual(fixture.requests.find((request) => request.kind === 'save').body, {
    revision: 0, baseUrl: 'https://models.example.test/proxy/v1', apiKey: FIXTURE_KEY, model: '', dailyLimit: 321, minuteLimit: 12,
  });
  assert.equal(await page.getByLabel('API Key', { exact: true }).inputValue(), '');
  assert.equal(await page.locator('#translation-key-state').textContent(), '已配置');
  assert.doesNotMatch(await page.locator('body').innerText(), new RegExp(FIXTURE_KEY));
  pass('Saving sends the explicit connection payload once and clears the Key without echoing it');

  await page.getByRole('button', { name: '获取模型', exact: true }).click();
  await waitForStatus(page, '已获取 3 个模型');
  const modelsRequest = fixture.requests.find((request) => request.kind === 'models');
  assert.equal(modelsRequest.method, 'POST');
  assert.equal(modelsRequest.query, '');
  assert.deepEqual(modelsRequest.body, { revision: 1 });
  assert.equal(await page.locator('#translation-model-picker').isVisible(), true);
  assert.equal(await page.locator('#translation-model-count').textContent(), '共 3 个');
  assert.deepEqual(await page.getByLabel('可选模型', { exact: true }).locator('option').allTextContents(), ['选择模型填入上方输入框', ...fixture.models]);
  assert.equal(await page.evaluate(() => window.__unsafeModel), undefined);
  assert.equal(await page.locator('main img').count(), 0);
  pass('Saved models use POST with revision and render hostile model IDs on demand as option text');

  await page.getByLabel('可选模型', { exact: true }).selectOption('chat-main');
  assert.equal(await page.getByLabel('当前模型 ID', { exact: true }).inputValue(), 'chat-main');
  assert.equal(await page.locator('#translation-current-model').textContent(), '尚未设置模型');
  await save(page);
  const selectedSave = fixture.requests.filter((request) => request.kind === 'save').at(-1);
  assert.equal(selectedSave.body.model, 'chat-main');
  assert.equal(Object.hasOwn(selectedSave.body, 'apiKey'), false);
  assert.equal(await page.locator('#translation-current-model').textContent(), 'chat-main');
  assert.equal(await page.locator('#translation-model-picker').isVisible(), false);
  pass('Selecting a model fills the primary input, requires an explicit save and hides stale candidates after save');

  const previousModels = fixture.models;
  fixture.models = [];
  await page.getByRole('button', { name: '获取模型', exact: true }).click();
  await waitForStatus(page, '没有返回可选模型');
  assert.equal(await page.locator('#translation-model-picker').isVisible(), false);
  fixture.models = previousModels;
  pass('An empty model response keeps the candidate picker hidden');

  await page.getByLabel('当前模型 ID', { exact: true }).fill('manual-model');
  await save(page);
  assert.equal(fixture.configuration.model, 'manual-model');
  pass('Hand-entered model ID saves through the same optimistic configuration contract');

  for (const status of [429, 502, 503, 504]) {
    fixture.statuses.models = status;
    await page.getByRole('button', { name: '获取模型', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#translation-status').dataset.error === 'true');
    assert.doesNotMatch(await page.locator('body').innerText(), new RegExp(`${PRIVATE_ERROR_MARKER}|${FIXTURE_KEY}`));
    assert.equal(await page.getByLabel('当前模型 ID', { exact: true }).isEnabled(), true);
    assert.equal(await page.getByRole('button', { name: '保存配置', exact: true }).isEnabled(), true);
    pass(`Model list ${status} uses a bounded message and keeps manual model configuration available`);
  }
  fixture.statuses.models = 200;
  await page.getByLabel('当前模型 ID', { exact: true }).fill('manual-after-list-error');
  await save(page);
  assert.equal(fixture.configuration.model, 'manual-after-list-error');
  pass('Manual model save remains usable after model discovery failures');

  const saveCount = fixture.requests.filter((request) => request.kind === 'save').length;
  await page.getByLabel('Base URL', { exact: true }).fill('https://replacement.example.test/v1');
  assert.equal(await page.getByRole('button', { name: '获取模型', exact: true }).isDisabled(), true);
  await page.getByRole('button', { name: '保存配置', exact: true }).click();
  await waitForStatus(page, '请为当前 Base URL 输入 API Key');
  assert.equal(fixture.requests.filter((request) => request.kind === 'save').length, saveCount);
  assert.equal(await page.getByLabel('API Key', { exact: true }).evaluate((input) => input === document.activeElement), true);
  pass('Changing the connection requires a new Key and blocks model discovery until saved');

  await page.getByLabel('API Key', { exact: true }).fill(FIXTURE_KEY);
  const heldSave = holdNext(fixture, 'save');
  await page.getByRole('button', { name: '保存配置', exact: true }).click();
  await heldSave.started.promise;
  assert.equal(await page.getByRole('button', { name: '保存配置', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '重新加载', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '获取模型', exact: true }).isDisabled(), true);
  assert.equal(await page.getByLabel('Base URL', { exact: true }).isDisabled(), true);
  heldSave.released.resolve();
  await heldSave.done.promise;
  await waitForStatus(page, '配置已保存');
  assert.equal(await page.getByLabel('API Key', { exact: true }).inputValue(), '');
  pass('Pending requests lock all operation buttons and form fields, then restore controls');

  fixture.statuses.save = 409;
  await page.getByLabel('当前模型 ID', { exact: true }).fill('conflicting-model');
  await page.getByRole('button', { name: '保存配置', exact: true }).click();
  await waitForStatus(page, '配置已被更新');
  assert.equal(await page.getByRole('button', { name: '保存配置', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '获取模型', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '重新加载', exact: true }).isEnabled(), true);
  fixture.statuses.save = 200;
  fixture.configuration.revision += 1;
  fixture.configuration.model = 'other-admin-model';
  await page.getByRole('button', { name: '重新加载', exact: true }).click();
  await waitForStatus(page, '已加载最新配置');
  assert.equal(await page.getByLabel('当前模型 ID', { exact: true }).inputValue(), 'other-admin-model');
  assert.equal(await page.getByRole('button', { name: '保存配置', exact: true }).isEnabled(), true);
  pass('HTTP 409 locks edits until an explicit reload replaces the stale revision and model');

  fixture.modelsRevision = fixture.configuration.revision + 1;
  await page.getByRole('button', { name: '获取模型', exact: true }).click();
  await waitForStatus(page, '配置已被更新');
  assert.equal(await page.locator('#translation-model-picker').isVisible(), false);
  assert.equal(await page.locator('#translation-model-list option').count(), 1);
  assert.equal(await page.getByRole('button', { name: '保存配置', exact: true }).isDisabled(), true);
  fixture.modelsRevision = undefined;
  await page.getByRole('button', { name: '重新加载', exact: true }).click();
  await waitForStatus(page, '已加载最新配置');
  pass('A model list from another configuration revision is discarded and requires reload');

  const heldModels = holdNext(fixture, 'models');
  await page.getByRole('button', { name: '获取模型', exact: true }).click();
  await heldModels.started.promise;
  await page.getByLabel('当前模型 ID', { exact: true }).evaluate((input) => {
    input.value = 'new-edit-generation';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  heldModels.released.resolve();
  await heldModels.done.promise;
  await waitForStatus(page, '输入已修改');
  assert.equal(await page.getByLabel('当前模型 ID', { exact: true }).inputValue(), 'new-edit-generation');
  assert.equal(await page.locator('#translation-model-picker').isVisible(), false);
  assert.equal(await page.locator('#translation-model-list option').count(), 1);
  pass('A late model list cannot replace input from a newer edit generation');

  await page.getByRole('button', { name: '重新加载', exact: true }).click();
  await waitForStatus(page, '已加载最新配置');
  const changedLogin = holdNext(fixture, 'load');
  await page.getByRole('button', { name: '重新加载', exact: true }).click();
  await changedLogin.started.promise;
  await page.evaluate(() => {
    localStorage.setItem('sveltia-cms.user', JSON.stringify({ token: 'different-fixture-account' }));
    window.__adminStorageCalls = [];
  });
  changedLogin.released.resolve();
  await changedLogin.done.promise;
  await waitForStatus(page, 'GitHub 登录');
  assert.equal(await page.getByRole('button', { name: '保存配置', exact: true }).isDisabled(), true);
  await page.evaluate((token) => {
    localStorage.setItem('sveltia-cms.user', JSON.stringify({ token }));
    window.__adminStorageCalls = [];
  }, FIXTURE_GITHUB_TOKEN);
  await page.getByRole('button', { name: '重新加载', exact: true }).click();
  await waitForStatus(page, '已加载最新配置');
  pass('A response from the previous CMS login cannot populate the current account');

  const receipts = await page.evaluate(() => window.__adminFetchReceipts);
  assert.ok(receipts.length > 10);
  assert.ok(receipts.every((receipt) => receipt.credentials === 'same-origin' && receipt.cache === 'no-store' && receipt.hasSignal && receipt.redirect === 'error' && receipt.hasGitHubAuthorization));
  await assertCmsTokenReads(page);
  assert.deepEqual(await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } })), { local: { 'sveltia-cms.user': JSON.stringify({ token: FIXTURE_GITHUB_TOKEN }) }, session: {} });
  pass('Every API request reuses the CMS GitHub token and reads only the existing CMS login record');

  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const bounds = await page.getByLabel('Base URL', { exact: true }).boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width);
    await screenshot(page, `translation-${viewport.width}`);
    pass(`${viewport.width}px layout keeps the form within the viewport and records a screenshot`);
  }

  const previousModel = await page.locator('#translation-current-model').textContent();
  await page.getByLabel('API Key', { exact: true }).fill(FIXTURE_KEY);
  await page.getByLabel('当前模型 ID', { exact: true }).fill('saved-after-pagehide');
  const hiddenSave = holdNext(fixture, 'save');
  await page.getByRole('button', { name: '保存配置', exact: true }).click();
  await hiddenSave.started.promise;
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await page.waitForFunction(() => window.__adminFetchReceipts.at(-1).aborted && window.__adminFetchReceipts.at(-1).settled);
  assert.equal(await page.getByLabel('API Key', { exact: true }).inputValue(), '');
  hiddenSave.released.resolve();
  await hiddenSave.done.promise;
  assert.equal(await page.locator('#translation-current-model').textContent(), previousModel);
  await assertCmsTokenReads(page);
  pass('Pagehide aborts the pending request, clears Key and prevents a late save response from updating the page');

  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await waitForStatus(page, '已加载最新配置');
  assert.equal(await page.locator('#translation-current-model').textContent(), 'saved-after-pagehide');
  assert.equal(await page.getByLabel('API Key', { exact: true }).inputValue(), '');
  pass('Restoring a cached page remounts once and loads the authoritative saved configuration');

  const missingLogin = await openFixture(baseUrl, { githubToken: null });
  await waitForStatus(missingLogin.page, 'GitHub 登录');
  assert.equal(missingLogin.requests.length, 0);
  assert.equal(await missingLogin.page.getByRole('button', { name: '保存配置', exact: true }).isDisabled(), true);
  assert.equal(await missingLogin.page.locator('#translation-login-link').isVisible(), true);
  assert.equal(await missingLogin.page.locator('#translation-login-link').textContent(), '前往内容工作台登录');
  assert.equal(await missingLogin.page.locator('#translation-login-link').getAttribute('href'), '/admin/index.html');
  await assertCmsTokenReads(missingLogin.page);
  // Real two-tab cross-tab login sync: logging in on a second same-origin tab reloads the signed-out page.
  const secondTab = await missingLogin.context.newPage();
  await secondTab.goto(`${baseUrl}/admin/translation.html`, { waitUntil: 'domcontentloaded' });
  await secondTab.evaluate((token) => {
    localStorage.setItem('sveltia-cms.user', JSON.stringify({ backendName: 'github', id: 1, login: 'admin', token }));
  }, FIXTURE_GITHUB_TOKEN);
  await waitForStatus(missingLogin.page, '已加载最新配置');
  assert.equal(await missingLogin.page.locator('#translation-login-link').isVisible(), false);
  // Same-account unrelated storage update must not overwrite dirty edits.
  await missingLogin.page.getByLabel('当前模型 ID', { exact: true }).fill('unsaved-cross-tab-draft');
  const beforeNoise = missingLogin.requests.length;
  await secondTab.evaluate((token) => {
    localStorage.setItem('sveltia-cms.user', JSON.stringify({ backendName: 'github', id: 1, login: 'admin', token, avatarURL: 'https://example.test/a.png' }));
  }, FIXTURE_GITHUB_TOKEN);
  await missingLogin.page.waitForTimeout(200);
  assert.equal(missingLogin.requests.length, beforeNoise);
  assert.equal(await missingLogin.page.getByLabel('当前模型 ID', { exact: true }).inputValue(), 'unsaved-cross-tab-draft');
  // Cross-tab logout immediately clears the page and reveals the login link.
  await secondTab.evaluate(() => { localStorage.removeItem('sveltia-cms.user'); });
  await waitForStatus(missingLogin.page, 'GitHub 登录');
  assert.equal(await missingLogin.page.locator('#translation-login-link').isVisible(), true);
  assert.equal(await missingLogin.page.getByLabel('当前模型 ID', { exact: true }).inputValue(), '');
  await secondTab.close();
  await missingLogin.context.close();
  pass('A missing CMS login shows the workbench login link and syncs login/logout/same-account edits across tabs');

  for (const status of [401, 403]) {
    const denied = await openFixture(baseUrl, { statuses: { load: status } });
    await denied.page.waitForFunction(() => document.querySelector('#translation-status').dataset.error === 'true');
    const text = await denied.page.getByRole('status').textContent();
    assert.match(text, /GitHub/);
    assert.match(text, status === 401 ? /登录/ : /写权限/);
    assert.equal(await denied.page.locator('#translation-login-link').isVisible(), status === 401);
    assert.equal(await denied.page.getByRole('button', { name: '保存配置', exact: true }).isDisabled(), true);
    assert.equal(await denied.page.getByLabel('API Key', { exact: true }).inputValue(), '');
    assert.doesNotMatch(await denied.page.locator('body').innerText(), new RegExp(`${PRIVATE_ERROR_MARKER}|${FIXTURE_KEY}`));
    await assertCmsTokenReads(denied.page);
    await denied.context.close();
    pass(`Initial ${status} preserves empty Key, sets login-link visibility (${status === 401}) and explains GitHub authorization`);
  }

  const index = await readFile(join(PUBLIC, 'admin/index.html'), 'utf8');
  const navigation = await readFile(join(PUBLIC, 'admin/admin-nav.js'), 'utf8');
  assert.match(index, /<script src="\/admin\/admin-nav\.js"><\/script>/);
  assert.match(index, /window.RSAdminNavigation.mountWorkbench()/);
  assert.match(navigation, /label: '翻译设置'/);
  // 生产地址与源目录直开使用同一导航，检查两处实际渲染的链接。
  const directory = await browser.newPage();
  await directory.route('**/sveltia-cms.js', route => route.fulfill({ contentType: 'text/javascript', body: '' }));
  await directory.goto(baseUrl + '/admin/');
  assert.deepEqual(await directory.locator('.rs-admin-nav a[href="/admin/translation"]').allTextContents(), ['翻译设置', '翻译设置']);
  await directory.close();
  assert.equal(report.pageErrors.length, 0);
  pass('Desktop and mobile workspace navigation expose the settings page and all scenarios have no page errors');
  report.fixtureRequests = fixture.requests.length;
  report.complete = true;
} catch (error) {
  report.complete = false;
  report.failure = { message: error.message, stack: error.stack };
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const hold of heldRequests) hold.released.resolve();
  if (browser) {
    await browser.close();
    report.resources.browserClosed = true;
  }
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  report.resources.serverClosed = true;
  report.finishedAt = new Date().toISOString();
  await mkdir(OUTPUT, { recursive: true });
  await writeFile(join(OUTPUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`Report ${join(OUTPUT, 'report.json')} — ${report.checks.length} checks`);
}
