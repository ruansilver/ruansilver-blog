import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, resolve, relative } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { chromium } from 'playwright';
import sharp from 'sharp';

const DIST = resolve('dist');
const OUTPUT = resolve('output/playwright/transfer');
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon' };
const report = { startedAt: new Date().toISOString(), checks: [], screenshots: [], contrast: [], fixtures: 'chat and file progress are isolated UI inputs, not a real room or transfer' };
let browser;
const server = createServer(async (request, response) => {
  try {
    let pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    if (pathname.endsWith('/')) pathname += 'index.html';
    const file = resolve(DIST, '.' + pathname);
    if (relative(DIST, file).startsWith('..')) throw new Error('outside dist');
    const body = await readFile(file);
    response.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
    response.end(body);
  } catch { response.writeHead(404); response.end(); }
});
function pass(name) { report.checks.push(name); console.log('PASS — ' + name); }
async function ready(page) { await page.waitForFunction(() => document.getElementById('transfer-app')?.dataset.controllerReady === 'true'); }
async function fresh(page, url) { await page.goto(url, { waitUntil: 'domcontentloaded' }); await ready(page); }
function moduleUrl(source) { return 'data:text/javascript;base64,' + Buffer.from(source).toString('base64'); }
const connectionModule = moduleUrl(stripTypeScriptTypes(await readFile('src/lib/transfer/connection-view.ts', 'utf8')));
const viewModule = moduleUrl(stripTypeScriptTypes(await readFile('src/lib/transfer/transfer-view.ts', 'utf8')).replace("'./connection-view'", JSON.stringify(connectionModule)));
const controllerModule = moduleUrl(stripTypeScriptTypes(await readFile('src/lib/transfer/transfer-controller.ts', 'utf8')).replace("'./transfer-view'", JSON.stringify(viewModule)));
const chatFixture = {
  screen: 'chat', roomCode: 'Room-583921', selfId: 'self-01', connection: 'connected',
  members: [
    { id: 'self-01', name: '访客-01', connection: 'connected' },
    { id: 'peer-02', name: '访客-02', connection: 'connected' },
    { id: 'peer-03', name: '访客-03', connection: 'connected' },
  ],
  messages: [
    { id: 'message-1', senderId: 'peer-02', senderName: '访客-02', text: '你好，文件在这里。' },
    { id: 'message-2', senderId: 'peer-03', senderName: '访客-03', file: { name: 'report.pdf', size: 12_000_000, progress: 62, phase: 'transferring' } },
    { id: 'message-3', senderId: 'self-01', senderName: '访客-01', text: '收到。' },
  ],
};
async function fixture(page, state) {
  await page.evaluate(async ({ controllerModule, viewModule, state }) => {
    window.__fixtureCleanup?.();
    document.dispatchEvent(new Event('astro:before-swap'));
    window.__transferController = await import(controllerModule);
    window.__transferView = await import(viewModule);
    window.__fixtureState = state;
    window.__fixtureCleanup = window.__transferController.mountTransferPage(document.getElementById('transfer-app'), state);
    document.dispatchEvent(new Event('astro:page-load'));
  }, { controllerModule, viewModule, state });
  await ready(page);
}
async function textContrast(page) {
  return page.locator('#transfer-app').evaluate((root) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    function rgba(value) { context.clearRect(0, 0, 1, 1); context.fillStyle = value; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data]; }
    function over(front, back) { const alpha = front[3] / 255; return [0, 1, 2].map((i) => front[i] * alpha + back[i] * (1 - alpha)).concat(255); }
    function background(element) {
      if (!element) return rgba(getComputedStyle(document.documentElement).getPropertyValue('--bg'));
      return over(rgba(getComputedStyle(element).backgroundColor), background(element.parentElement));
    }
    function luminance(rgb) { return rgb.slice(0, 3).map((n) => { const v = n / 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0); }
    const samples = [];
    function sample(element, text, color) {
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height || !element.checkVisibility({ visibilityProperty: true })) return;
      const bg = background(element);
      const fg = over(rgba(color), bg);
      const a = luminance(bg), b = luminance(fg);
      samples.push({ text: text.slice(0, 50), ratio: (Math.max(a, b) + .05) / (Math.min(a, b) + .05) });
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent.trim();
      if (text) sample(walker.currentNode.parentElement, text, getComputedStyle(walker.currentNode.parentElement).color);
    }
    for (const input of root.querySelectorAll('input, textarea')) {
      if (!input.value && input.placeholder) sample(input, input.placeholder, getComputedStyle(input, '::placeholder').color);
    }
    return samples;
  });
}
async function screenshot(page, name, kind) {
  const path = join(OUTPUT, name + '.png');
  await page.screenshot({ path, fullPage: false, animations: 'disabled' });
  report.screenshots.push({ path, kind, viewport: page.viewportSize() });
  return path;
}

try {
  await mkdir(OUTPUT, { recursive: true });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  report.browser = browser.version();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  context.setDefaultTimeout(20_000);
  await context.addInitScript(() => {
    window.__forbiddenCalls = [];
    const forbid = (name) => () => { window.__forbiddenCalls.push(name); throw new Error('Unexpected content/save access: ' + name); };
    for (const name of ['arrayBuffer', 'text', 'stream', 'slice']) File.prototype[name] = forbid('File.' + name);
    for (const name of ['readAsArrayBuffer', 'readAsText', 'readAsDataURL']) FileReader.prototype[name] = forbid(name);
    window.showSaveFilePicker = forbid('showSaveFilePicker');
    if (window.FileSystemFileHandle) FileSystemFileHandle.prototype.createWritable = forbid('createWritable');
    if (navigator.storage) navigator.storage.getDirectory = forbid('getDirectory');
    URL.createObjectURL = forbid('createObjectURL');
  });
  const page = await context.newPage();
  const errors = [], roomRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => { if (new URL(request.url()).pathname.startsWith('/api/transfer')) roomRequests.push(request.url()); });
  page.on('websocket', (socket) => roomRequests.push(socket.url()));
  await fresh(page, baseUrl + '/transfer/');
  const initialStorage = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
  assert.equal(await page.locator('#transfer-app button').count(), 2);
  assert.equal(await page.locator('#transfer-app input').count(), 1);
  assert.equal(await page.locator('#transfer-app :disabled').count(), 0);
  assert.equal(await page.locator('#transfer-app textarea, #transfer-app select, #transfer-app [type="file"], #transfer-app details').count(), 0);
  assert.doesNotMatch(await page.locator('#transfer-app').textContent(), /ROOM|LIVE TEXT|FILES|DEVICE CAPABILITIES|尚未就绪|未取得|未连接/);
  await page.getByLabel('房间码', { exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.getElementById('transfer-room-code').getAttribute('aria-invalid') === 'true');
  assert.equal(await page.getByLabel('房间码', { exact: true }).evaluate((el) => el === document.activeElement), true);
  assert.notEqual(await page.getByLabel('房间码', { exact: true }).evaluate((el) => getComputedStyle(el).outlineStyle), 'none');
  await page.getByLabel('房间码', { exact: true }).fill('<script>');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#transfer-app').getAttribute('data-screen'), 'lobby');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(() => navigator.clipboard.writeText(' room-AbC123 '));
  await page.getByLabel('房间码', { exact: true }).fill('');
  await page.keyboard.press('Control+V');
  await page.waitForFunction(() => document.getElementById('transfer-room-code').value.includes('AbC123'));
  assert.equal(await page.locator('.transfer-join').evaluate((el) => el.classList.contains('is-ready')), true);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.getElementById('transfer-app').dataset.screen === 'error');
  assert.equal(await page.locator('#transfer-app button').count(), 1);
  assert.doesNotMatch(await page.locator('#transfer-app').textContent(), /尚未就绪|已入房/);
  await page.getByRole('button', { name: '返回', exact: true }).click();
  assert.deepEqual(await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } })), initialStorage);
  pass('lobby仅三项操作、无隐藏模块/灰禁用按钮，键盘/格式/原生粘贴/有效点亮与真实不可用反馈');

  await fresh(page, baseUrl + '/transfer/?room=Room-share123');
  assert.equal(await page.locator('#transfer-app input').count(), 0);
  assert.equal(await page.locator('#transfer-app button').count(), 1);
  await page.getByRole('button', { name: '加入 Room-share123', exact: true }).click();
  await page.waitForFunction(() => document.getElementById('transfer-app').dataset.screen === 'error');
  await fresh(page, baseUrl + '/transfer/');
  assert.equal(await page.evaluate(async () => {
    for (let i = 0; i < 4; i++) document.dispatchEvent(new Event('astro:page-load'));
    const root = document.getElementById('transfer-app');
    const observer = new MutationObserver(() => {});
    observer.observe(root, { childList: true });
    root.querySelector('[data-action="create"]').click();
    const count = observer.takeRecords().length;
    observer.disconnect();
    return count;
  }), 1);
  for (let i = 0; i < 3; i++) {
    if (await page.getByRole('button', { name: '返回', exact: true }).count()) {
      await page.getByRole('button', { name: '返回', exact: true }).click();
    }
    await page.getByLabel('房间码', { exact: true }).fill('Room-discard');
    await page.evaluate(() => { window.__oldTransfer = document.getElementById('transfer-app'); });
    await page.locator('#nav .mark').click();
    await page.waitForURL(baseUrl + '/');
    assert.equal(await page.evaluate(() => window.__oldTransfer.childElementCount), 0);
    await page.locator('.hero-tools a[href="/transfer/"]').click();
    await ready(page);
    assert.equal(await page.getByLabel('房间码', { exact: true }).inputValue(), '');
  }
  await page.getByLabel('房间码', { exact: true }).fill('Room-cross-document');
  await page.evaluate(() => location.assign('/about/'));
  await page.waitForURL(baseUrl + '/about/');
  await page.goBack({ waitUntil: 'domcontentloaded' });
  await ready(page);
  assert.equal(await page.getByLabel('房间码', { exact: true }).inputValue(), '');
  pass('分享链接单按钮、重复挂载单次处理、三轮软导航和跨文档返回恢复初态');

  const storageBeforeChat = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
  await fixture(page, chatFixture);
  assert.equal(await page.locator('.transfer-connection-label').textContent(), '');
  assert.equal(await page.locator('[data-action="members"]').getAttribute('title'), '全部连通');
  await page.getByRole('button', { name: '成员，3/6', exact: true }).click();
  assert.equal(await page.getByRole('dialog', { name: '成员' }).isVisible(), true);
  assert.equal(await page.locator('html').evaluate((el) => el.classList.contains('rs-lock')), true);
  await page.getByRole('button', { name: '修改我的昵称' }).click();
  assert.equal(await page.getByLabel('我的昵称').inputValue(), '访客-01');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('dialog').count(), 0);
  assert.equal(await page.getByRole('button', { name: '成员，3/6', exact: true }).evaluate((el) => el === document.activeElement), true);
  await page.getByRole('button', { name: '分享', exact: true }).click();
  await page.getByRole('button', { name: '已复制', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), baseUrl + '/transfer/?room=Room-583921');
  await page.getByRole('button', { name: 'Room-583921', exact: true }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'Room-583921');
  await page.getByLabel('翻译显示语言').selectOption('en');
  assert.match(await page.locator('[data-compose-notice]').textContent(), /第三方/);
  assert.match(await page.locator('[data-message-stream]').textContent(), /你好，文件在这里/);
  const independent = await context.newPage();
  await fresh(independent, baseUrl + '/transfer/');
  await fixture(independent, chatFixture);
  assert.equal(await independent.getByLabel('翻译显示语言').inputValue(), 'original');
  assert.equal(await page.getByLabel('翻译显示语言').inputValue(), 'en');
  await independent.close();
  await page.getByLabel('翻译显示语言').selectOption('original');
  await page.getByLabel('选择文件', { exact: true }).setInputFiles({ name: '<unsafe>.txt', mimeType: 'text/plain', buffer: Buffer.from('actual file') });
  assert.match(await page.locator('[data-pending-files]').textContent(), /<unsafe>.txt.*11 B/);
  assert.equal(await page.locator('[data-pending-files] script, [data-pending-files] img').count(), 0);
  assert.equal(await page.getByLabel('选择文件', { exact: true }).inputValue(), '');
  await page.getByRole('button', { name: '移除 <unsafe>.txt', exact: true }).click();
  await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['image fixture'], 'clipboard.png', { type: 'image/png' }));
    document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    const huge = new File(['metadata only'], 'metadata-25GB.bin');
    Object.defineProperty(huge, 'size', { value: 25_000_000_000 });
    const event = new DragEvent('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { files: [huge] } });
    document.getElementById('transfer-app').dispatchEvent(event);
  });
  assert.match(await page.locator('[data-pending-files]').textContent(), /clipboard.png/);
  assert.match(await page.locator('[data-pending-files]').textContent(), /25 GB/);
  await page.getByLabel('输入消息').fill('保留原文');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('第二行');
  assert.equal(await page.getByLabel('输入消息').inputValue(), '保留原文\n第二行');
  await page.keyboard.press('Enter');
  assert.match(await page.locator('[data-compose-notice]').textContent(), /暂时无法发送/);
  assert.equal(await page.locator('[data-message-id]').count(), 3);
  assert.deepEqual(await page.evaluate(() => window.__forbiddenCalls), []);
  assert.deepEqual(roomRequests, []);
  assert.deepEqual(await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } })), storageBeforeChat);
  pass('隔离chat：成员/就地昵称、真实复制分享、第三方翻译提示、文件选择/图片粘贴/拖放元数据、Enter/Shift+Enter，无假发送/读取/持久化');

  await page.evaluate(() => {
    const state = structuredClone(window.__fixtureState);
    state.messages = Array.from({ length: 30 }, (_, index) => ({ id: 'scroll-' + index, senderId: 'peer-02', senderName: '访客-02', text: '用于滚动验证的消息 ' + index }));
    window.__fixtureState = state;
    window.__transferView.renderMessages(document.getElementById('transfer-app'), state);
    const stream = document.querySelector('[data-message-stream]');
    stream.scrollTop = 0;
    stream.dispatchEvent(new Event('scroll'));
    state.messages.push({ id: 'late-message', senderId: 'peer-02', senderName: '访客-02', text: '最新一条' });
    window.__transferView.renderMessages(document.getElementById('transfer-app'), state);
  });
  assert.equal(await page.locator('[data-message-stream]').evaluate((el) => el.scrollTop), 0);
  await page.getByRole('button', { name: '回到最新 ↓', exact: true }).click();
  assert.ok(await page.locator('[data-message-stream]').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2));
  const aggregate = structuredClone(chatFixture);
  aggregate.messages[1].file.receivers = Array.from({ length: 5 }, (_, i) => ({ name: '接收者-' + i, complete: i < 3, progress: i < 3 ? 100 : 62 }));
  aggregate.messages.push({ id: 'warning', senderId: 'peer-02', senderName: '访客-02', file: { name: 'large.bin', size: 25e9, progress: 0, phase: 'failed', saveWarning: '此浏览器尚不具备此文件的保存能力' } });
  await fixture(page, aggregate);
  assert.match(await page.locator('[data-message-stream]').textContent(), /3\/5 完成/);
  await page.getByText('接收详情', { exact: true }).click();
  assert.match(await page.locator('.transfer-receivers').textContent(), /接收者-4 · 62%/);
  assert.match(await page.locator('[data-file-phase="failed"]').textContent(), /保存能力/);
  assert.equal(await page.getByRole('button', { name: '取消传输', exact: true }).count(), 1);
  assert.equal(await page.getByRole('button', { name: '重试文件', exact: true }).count(), 1);
  assert.equal(await page.getByRole('button', { name: '关闭文件', exact: true }).count(), 1);
  pass('内部消息滚动/回到最新、聚合进度展开、文件行保存警告及取消/重试入口');

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    for (const state of ['lobby', 'chat', 'error']) {
      const model = state === 'chat' ? chatFixture : state === 'error' ? { screen: 'error', reason: 'expired' } : { screen: 'lobby' };
      await fixture(page, model);
      await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
      assert.equal(await page.locator('#transfer-app :disabled').count(), 0);
      assert.ok(await page.locator('#transfer-app .transfer-primary').count() <= 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (state === 'chat') {
        assert.equal(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight), true, 'chat文档不应滚动');
        assert.ok(await page.getByLabel('输入消息').evaluate((el) => { const rect = el.getBoundingClientRect(); return rect.top >= 0 && rect.bottom <= innerHeight; }));
        if (width === 390) {
          assert.equal(await page.locator('.transfer-chat-bar select').isVisible(), false);
          await page.getByRole('button', { name: '更多', exact: true }).click();
          assert.equal(await page.getByRole('dialog', { name: '更多操作' }).isVisible(), true);
          assert.equal(await page.getByRole('dialog').getByLabel('翻译显示语言').isVisible(), true);
          await page.keyboard.press('Escape');
        }
      }
      await screenshot(page, 'transfer-' + width + '-' + state, state === 'chat' ? 'isolated-chat-fixture' : state === 'error' ? 'isolated-error-fixture' : 'lobby');
      for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => document.documentElement.dataset.theme = theme, theme);
        const samples = await textContrast(page);
        assert.ok(samples.length > 0);
        const failures = samples.filter(({ ratio }) => ratio < 4.5);
        assert.deepEqual(failures, [], JSON.stringify({ width, state, theme, failures }));
        report.contrast.push({ width, state, theme, minimum: Math.min(...samples.map(({ ratio }) => ratio)), textNodes: samples.length });
      }
    }
  }
  await page.setViewportSize({ width: 320, height: 844 });
  await fixture(page, chatFixture);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.ok(await page.getByLabel('输入消息').evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await page.locator('.transfer-chat').evaluate((el) => getComputedStyle(el).transitionDuration), '0s');
  pass('1440×900/390×844三态六图、12组明暗AA文本、320px零横溢、移动菜单/底部输入和reduced-motion');

  await page.setViewportSize({ width: 390, height: 844 });
  for (const connection of ['partial', 'failed', 'joined', 'disconnected']) {
    await fixture(page, { ...chatFixture, connection });
    assert.equal(await page.locator('[data-connection-label]').count(), 1);
    assert.ok(await page.locator('[data-connection-label]').textContent());
    const geometry = await page.locator('.transfer-chat-bar').evaluate((header) => {
      const message = document.querySelector('[data-message-stream]');
      const code = header.querySelector('[data-action="copy-code"]').getBoundingClientRect();
      const menu = header.querySelector('[data-action="more"]').getBoundingClientRect();
      return { messageTop: message.getBoundingClientRect().top, headerBottom: header.getBoundingClientRect().bottom, codeTop: code.top, menuTop: menu.top };
    });
    assert.ok(geometry.messageTop >= geometry.headerBottom && Math.abs(geometry.codeTop - geometry.menuTop) < 2, JSON.stringify({ connection, geometry }));
    assert.equal(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight), true);
  }
  await screenshot(page, 'transfer-390-disconnected', 'isolated-disconnected-fixture');
  const matrix = [
    { platform: 'ios', ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)', secure: true, picker: false, writable: true, opfs: true },
    { platform: 'android', ua: 'Mozilla/5.0 (Linux; Android 16) Chrome/155', secure: true, picker: true, writable: true, opfs: true },
    { platform: 'other', ua: 'fixture', secure: false, picker: true, writable: true, opfs: true },
    { platform: 'other', ua: 'fixture', secure: true, picker: false, writable: false, opfs: false },
  ];
  for (const sample of matrix) {
    const capabilityContext = await browser.newContext({ userAgent: sample.ua });
    capabilityContext.setDefaultTimeout(20_000);
    await capabilityContext.addInitScript((value) => {
      Object.defineProperty(window, 'isSecureContext', { value: value.secure });
      if (value.picker) window.showSaveFilePicker = () => { throw new Error('unexpected picker'); };
      else delete window.showSaveFilePicker;
      Object.defineProperty(window, 'FileSystemFileHandle', { value: value.writable ? class { createWritable() { throw new Error('unexpected write'); } } : undefined });
      Object.defineProperty(navigator, 'storage', { value: value.opfs ? { getDirectory() { throw new Error('unexpected private storage'); } } : {} });
    }, sample);
    const capabilityPage = await capabilityContext.newPage();
    await fresh(capabilityPage, baseUrl + '/transfer/');
    const actual = await capabilityPage.evaluate(async (url) => (await import(url)).detectFileSaveCapabilities(), controllerModule);
    assert.deepEqual(actual, { secure: sample.secure, platform: sample.platform, picker: sample.secure && sample.picker, writable: sample.secure && sample.writable, opfs: sample.secure && sample.opfs });
    await capabilityContext.close();
  }
  pass('移动断线状态不盖消息，保留iOS/Android/安全上下文及picker/写流/OPFS独立能力矩阵');

  await page.setViewportSize({ width: 1440, height: 900 });
  await fresh(page, baseUrl + '/transfer/');
  const previousTheme = await page.locator('html').getAttribute('data-theme');
  await page.getByRole('button', { name: '明暗切换' }).click();
  assert.notEqual(await page.locator('html').getAttribute('data-theme'), previousTheme);
  await fixture(page, chatFixture);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => new Promise((resolve) => { window.__resolveCopy = resolve; }) } }));
  await page.getByRole('button', { name: '分享', exact: true }).click();
  await page.evaluate(() => { window.__oldShare = document.querySelector('[data-action="share"]'); window.__fixtureCleanup(); window.__resolveCopy(); });
  assert.equal(await page.evaluate(() => window.__oldShare.textContent), '分享');
  assert.equal(await page.locator('#transfer-app').evaluate((el) => el.childElementCount), 0);
  assert.equal(await page.locator('html').evaluate((el) => el.classList.contains('rs-lock')), false);
  assert.deepEqual(errors, []);
  assert.deepEqual(roomRequests, []);
  pass('Base真实主题切换、迟到复制取消、草稿/附件/弹层清理且无页面异常或房间请求');

  await page.setViewportSize({ width: 1440, height: 900 });
  await fresh(page, baseUrl + '/transfer/');
  await page.evaluate(() => {
    localStorage.setItem('rs-theme', 'dark');
    document.documentElement.dataset.theme = 'dark';
  });
  const comparison = [await screenshot(page, 'comparison-transfer', 'production-lobby')];
  for (const tool of ['clock', 'focus']) {
    await page.goto(baseUrl + '/' + tool + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#' + tool + '-app[data-controller-ready="true"]');
    comparison.push(await screenshot(page, 'comparison-' + tool, 'existing-tool'));
  }
  const tiles = await Promise.all(comparison.map((path) => sharp(path).resize(480, 300).png().toBuffer()));
  await sharp({ create: { width: 1440, height: 300, channels: 4, background: '#070A0B' } }).composite(tiles.map((input, index) => ({ input, left: index * 480, top: 0 }))).png().toFile(join(OUTPUT, 'style-comparison.png'));
  report.styleComparison = join(OUTPUT, 'style-comparison.png');
  report.limitations = [
    '失败点与失败文件行沿用现有yellow及文本；现有样式无红色，遵守不新增颜色。',
    'chat/进行中文件为隔离UI夹具，真实入房、发送、取消、改名及翻译仍由对应后续步骤实现。',
    'AA按浏览器计算的前景/合成实色背景测量工具文本与占位符；不宣称全站导航装饰均已通过AA。',
  ];
  report.status = 'passed';
  await context.close();
} catch (error) {
  report.status = 'failed'; report.error = error.stack; throw error;
} finally {
  report.finishedAt = new Date().toISOString();
  await writeFile(join(OUTPUT, 'results.json'), JSON.stringify(report, null, 2));
  await browser?.close();
  await new Promise((done) => server.close(done));
}
