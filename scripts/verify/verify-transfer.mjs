import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, resolve, relative } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { verifyTransferReading } from './transfer-reading-ui.mjs';
import { verifyTransferComposer } from './transfer-composer-ui.mjs';
import { messageVisibleText } from './message-markdown-text.mjs';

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
// One module graph, like production: mounting and direct view updates must share
// the renderer's per-container source cache rather than two isolated copies.
const controllerBundle = await build({ stdin: { contents: `export * from './src/lib/transfer/transfer-controller.ts';
export * from './src/lib/transfer/transfer-view.ts';
export * from './src/lib/transfer/message-scroll.ts';
export * from './src/lib/transfer/composer-notices.ts';`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' });
const controllerModule = moduleUrl(controllerBundle.outputFiles[0].text);
const chatFixture = {
  screen: 'chat', roomCode: '000000', selfId: 'self-01', connection: 'connected',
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
  await page.evaluate(async ({ controllerModule, state }) => {
    window.__fixtureCleanup?.();
    document.dispatchEvent(new Event('astro:before-swap'));
    window.__transferController = await import(controllerModule);
    window.__transferView = window.__transferController;
    window.__fixtureState = state;
    window.__fixtureCleanup = window.__transferController.mountTransferPage(document.getElementById('transfer-app'), state);
    document.dispatchEvent(new Event('astro:page-load'));
    const rows = document.querySelectorAll('#transfer-app .transfer-message');
    await Promise.all([...rows].flatMap(row => row.getAnimations()).map(animation => animation.finished.catch(() => {})));
  }, { controllerModule, state });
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
  await verifyTransferComposer({ browser, baseUrl, fixture, chatFixture, output: OUTPUT, report, pass });
  await verifyTransferReading({ browser, baseUrl, fixture, chatFixture, output: OUTPUT, report, pass, textContrast });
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
  const errors = [], roomRequests = [], translationRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/transfer/translation', (route) => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ revision: 0, available: false }),
  }));
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;
    if (['/api/transfer/translation', '/api/transfer/translate'].includes(pathname)) translationRequests.push(pathname);
    else if (pathname.startsWith('/api/transfer')) roomRequests.push(request.url());
  });
  page.on('websocket', (socket) => roomRequests.push(socket.url()));
  await fresh(page, baseUrl + '/transfer/');
  const initialStorage = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
  assert.equal(await page.getByRole('button', { name: '创建房间', exact: true }).count(), 1);
  assert.equal(await page.getByRole('button', { name: '加入', exact: true }).count(), 1);
  assert.equal(await page.getByRole('button', { name: '使用系统键盘', exact: true }).count(), 1);
  assert.equal(await page.getByRole('group', { name: '房间码数字键盘', exact: true }).getByRole('button').count(), 12);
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
  await page.evaluate(() => navigator.clipboard.writeText(' 000000 '));
  await page.getByLabel('房间码', { exact: true }).fill('');
  await page.keyboard.press('Control+V');
  await page.waitForFunction(() => document.getElementById('transfer-room-code').value.includes('000000'));
  assert.equal(await page.locator('.transfer-join').evaluate((el) => el.classList.contains('is-ready')), true);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.getElementById('transfer-app').dataset.screen === 'error');
  assert.equal(await page.locator('#transfer-app button').count(), 1);
  assert.doesNotMatch(await page.locator('#transfer-app').textContent(), /尚未就绪|已入房/);
  await page.getByRole('button', { name: '返回', exact: true }).click();
  assert.deepEqual(await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } })), initialStorage);
  pass('大厅创建/显式加入和页面键盘入口，无隐藏模块/灰禁用按钮，格式/原生粘贴/有效点亮与静态服务404时真实不可用反馈');


  report.roomKeypad = [];
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    for (const theme of ['dark', 'light']) {
      await fresh(page, baseUrl + '/transfer/');
      await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      const input = page.getByRole('textbox', { name: '房间码', exact: true });
      const keypad = page.getByRole('group', { name: '房间码数字键盘', exact: true });
      const digit = value => keypad.getByRole('button', { name: `数字 ${value}`, exact: true });
      const clear = keypad.getByRole('button', { name: '清空房间码', exact: true });
      const remove = keypad.getByRole('button', { name: '删除房间码数字', exact: true });
      const beforeRequests = roomRequests.length;
      assert.equal(await input.getAttribute('inputmode'), 'none');
      assert.equal(await input.getAttribute('maxlength'), null);
      assert.equal(await input.isEditable(), true);
      assert.equal(await input.evaluate(el => el.readOnly || el.disabled), false);
      for (let value = 0; value <= 9; value++) {
        assert.equal(await digit(value).count(), 1);
        assert.equal(await digit(value).getAttribute('type'), 'button');
      }
      const targets = await keypad.getByRole('button').evaluateAll(buttons => buttons.map(button => {
        const rect = button.getBoundingClientRect();
        return { label: button.getAttribute('aria-label'), width: rect.width, height: rect.height };
      }));
      assert.equal(targets.length, 12);
      assert.ok(targets.every(({ label, width, height }) => label && width >= 44 && height >= 44), JSON.stringify(targets));
      for (const value of '000001') await digit(value).click();
      assert.equal(await input.inputValue(), '000001');
      assert.equal(await input.evaluate(el => el === document.activeElement), false, 'Page keys do not focus the native input');
      assert.equal(await page.locator('[data-room-code-status]').textContent(), '房间码 0 0 0 0 0 1，可点击加入');
      assert.equal(await page.locator('.transfer-join').evaluate(el => el.classList.contains('is-ready')), true);
      await digit(9).click();
      assert.equal(await input.inputValue(), '000001', 'A full value is unchanged without a selection');
      assert.match(await page.locator('#transfer-room-notice').textContent(), /先删除或选中/);
      await remove.click();
      assert.equal(await input.inputValue(), '00000');
      assert.equal(await page.locator('#transfer-room-notice').textContent(), '');
      await digit(1).click();
      await input.focus();
      await input.evaluate(el => el.setSelectionRange(2, 4));
      await digit(8).click();
      assert.equal(await input.inputValue(), '00801', 'Page keys replace the selected range');
      await input.focus();
      await input.evaluate(el => el.setSelectionRange(2, 2));
      await digit(7).click();
      assert.equal(await input.inputValue(), '007801', 'Page keys insert at the caret');
      await input.focus();
      await input.evaluate(el => el.setSelectionRange(2, 4));
      await remove.click();
      assert.equal(await input.inputValue(), '0001', 'Delete removes the selected range');
      await input.focus();
      await input.evaluate(el => el.setSelectionRange(0, 0));
      await remove.click();
      assert.equal(await input.inputValue(), '0001', 'Delete at the beginning leaves the value intact');
      await clear.click();
      assert.equal(await input.inputValue(), '');
      assert.equal(await page.locator('[data-room-code-status]').textContent(), '房间码已清空');
      await clear.focus();
      await page.keyboard.press('Tab');
      assert.equal(await digit(0).evaluate(el => el === document.activeElement), true);
      assert.notEqual(await digit(0).evaluate(el => getComputedStyle(el).outlineStyle), 'none');
      await page.keyboard.press('Space');
      assert.equal(await input.inputValue(), '0', 'Space activates the focused digit once');
      await page.keyboard.press('Tab');
      assert.equal(await remove.evaluate(el => el === document.activeElement), true);
      await page.keyboard.press('Space');
      assert.equal(await input.inputValue(), '');
      for (const value of '994391') {
        await digit(value).click();
        await input.evaluate(el => {
          el.blur();
          el.setSelectionRange(0, 0);
        });
      }
      assert.equal(await input.inputValue(), '994391', 'Page keys append when Android resets the blurred caret to zero');
      await page.getByRole('button', { name: '使用系统键盘', exact: true }).click();
      assert.deepEqual(await input.evaluate(el => [el.selectionStart, el.selectionEnd]), [6, 6], 'System keyboard restores the saved caret');
      await page.getByRole('button', { name: '使用页面键盘', exact: true }).click();
      assert.equal(await input.getAttribute('inputmode'), 'none');
      assert.equal(await input.inputValue(), '994391');
      await clear.click();
      assert.equal(await input.inputValue(), '');
      await page.getByRole('button', { name: '使用系统键盘', exact: true }).click();
      assert.equal(await input.getAttribute('inputmode'), 'numeric');
      assert.equal(await input.evaluate(el => el === document.activeElement), true);
      await page.keyboard.type('000001');
      assert.equal(await input.inputValue(), '000001', 'Physical typing preserves leading zeros');
      await input.fill('');
      await page.evaluate(() => navigator.clipboard.writeText(' 000001 '));
      await page.keyboard.press('Control+V');
      await page.waitForFunction(() => document.getElementById('transfer-room-code').value === ' 000001 ');
      assert.equal(await page.locator('.transfer-join').evaluate(el => el.classList.contains('is-ready')), true);
      await page.getByRole('button', { name: '使用页面键盘', exact: true }).click();
      assert.equal(await input.getAttribute('inputmode'), 'none');
      assert.equal(await input.inputValue(), ' 000001 ', 'Switching input mode retains the native value');
      await input.fill('00000');
      await page.getByRole('button', { name: '加入', exact: true }).click();
      assert.equal(await input.getAttribute('aria-invalid'), 'true');
      await digit(1).click();
      assert.equal(await input.inputValue(), '000001');
      assert.equal(await input.getAttribute('aria-invalid'), null);
      assert.equal(await page.locator('#transfer-room-notice').textContent(), '');
      assert.equal(await page.locator('#transfer-app').getAttribute('data-screen'), 'lobby', 'Input completion never automatically joins');
      assert.equal(roomRequests.length, beforeRequests, 'Keypad/editing/mode changes do not create or join rooms');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await remove.scrollIntoViewIfNeeded();
      assert.equal(await remove.evaluate(el => { const rect = el.getBoundingClientRect(); return rect.top >= 0 && rect.bottom <= innerHeight; }), true, 'Bottom row remains reachable by scrolling');
      assert.deepEqual((await textContrast(page)).filter(({ ratio }) => ratio < 4.5), []);
      await screenshot(page, `room-keypad-${width}-${theme}`, 'six-digit-page-keypad');
      report.roomKeypad.push({ width, theme, targets, leadingZero: true, selectionEditing: true, nativeInput: true, explicitJoin: true });
    }
  }
  pass('1440/390/320明暗页面数字键盘：前导零/满码显式加入、删除选区插入清空、Tab/Space焦点、系统输入/物理键盘/原生粘贴与44px触控目标');

  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const oldCode of ['123456789012', 'Room-123456789012']) {
      const beforeRequests = roomRequests.length;
      await fresh(page, `${baseUrl}/transfer/?room=${oldCode}`);
      assert.match(await page.locator('#transfer-room-notice').textContent(), /旧版房间码已失效.*创建新房间.*六位房间码/);
      assert.equal(await page.getByRole('button', { name: '创建房间', exact: true }).count(), 1);
      const input = page.getByLabel('房间码', { exact: true });
      assert.equal(await input.getAttribute('inputmode'), 'none');
      assert.equal(await input.getAttribute('maxlength'), null);
      await input.fill(oldCode); await page.getByRole('button', { name: '加入', exact: true }).click();
      assert.equal(await input.inputValue(), oldCode, 'Old input is never truncated');
      assert.equal(await input.getAttribute('aria-invalid'), 'true');
      assert.match(await page.locator('#transfer-room-notice').textContent(), /旧版房间码已失效/);
      assert.equal(roomRequests.length, beforeRequests);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await input.fill('000000');
      assert.equal(await page.locator('.transfer-join').evaluate(el => el.classList.contains('is-ready')), true);
      assert.equal(await page.locator('#transfer-app').getAttribute('data-screen'), 'lobby', 'Six digits still require explicit join');
      assert.equal(await page.locator('#transfer-room-notice').textContent(), '');
    }
    await screenshot(page, `six-digit-lobby-${width}`, 'six-digit-input');
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await fresh(page, baseUrl + '/transfer/');
  const saved = { roomCode: 'Room-123456789012', memberId: null, resumeTokens: ['a'.repeat(64)], expiresAtMs: Date.now() + 60000, state: 'suspended' };
  for (const oldCode of ['123456789012', 'Room-123456789012']) {
    await page.evaluate(value => sessionStorage.setItem('rs-transfer-resume', JSON.stringify(value)), { ...saved, roomCode: oldCode });
    const beforeRequests = roomRequests.length;
    await fresh(page, baseUrl + '/transfer/');
    assert.match(await page.locator('#transfer-room-notice').textContent(), /旧版房间码已失效/);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('rs-transfer-resume')), null);
    assert.equal(roomRequests.length, beforeRequests);
  }
  const currentResume = { ...saved, roomCode: '000000' };
  await page.evaluate(value => sessionStorage.setItem('rs-transfer-resume', JSON.stringify(value)), currentResume);
  const beforeInvalidLink = roomRequests.length;
  await fresh(page, baseUrl + '/transfer/?room=Room-123456789012');
  assert.match(await page.locator('#transfer-room-notice').textContent(), /旧版房间码已失效/);
  assert.equal(roomRequests.length, beforeInvalidLink, 'Old invitation must not resume another valid room');
  assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.getItem('rs-transfer-resume'))), currentResume);
  await page.evaluate(() => sessionStorage.removeItem('rs-transfer-resume'));
  await fresh(page, baseUrl + '/transfer/?room=%3Cscript%3E');
  assert.match(await page.locator('#transfer-room-notice').textContent(), /分享链接中的房间码无效/);
  pass('六位前导零、旧链接/手输/续接恢复，320与390无溢出；旧码不截断且非法邀请不误续接其他房间');

  await fresh(page, baseUrl + '/transfer/?room=000007');
  assert.equal(await page.locator('#transfer-app input').count(), 0);
  assert.equal(await page.locator('#transfer-app button').count(), 1);
  await page.getByRole('button', { name: '加入 000007', exact: true }).click();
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
  await page.waitForFunction(() => document.getElementById('transfer-app').dataset.screen === 'error');
  for (let i = 0; i < 3; i++) {
    if (await page.getByRole('button', { name: '返回', exact: true }).count()) {
      await page.getByRole('button', { name: '返回', exact: true }).click();
    }
    await page.getByRole('button', { name: '数字 1', exact: true }).click();
    assert.equal(await page.getByLabel('房间码', { exact: true }).inputValue(), '1', 'Repeated mounts keep a single keypad listener');
    await page.getByRole('button', { name: '使用系统键盘', exact: true }).click();
    assert.equal(await page.getByLabel('房间码', { exact: true }).getAttribute('inputmode'), 'numeric');
    await page.getByLabel('房间码', { exact: true }).fill('Room-discard');
    await page.evaluate(() => { window.__oldTransfer = document.getElementById('transfer-app'); });
    await page.locator('#nav .mark').click();
    await page.waitForURL(baseUrl + '/');
    assert.equal(await page.evaluate(() => window.__oldTransfer.childElementCount), 0);
    await page.locator('.hero-tools a[href="/transfer/"]').click();
    await ready(page);
    assert.equal(await page.getByLabel('房间码', { exact: true }).inputValue(), '');
    assert.equal(await page.getByLabel('房间码', { exact: true }).getAttribute('inputmode'), 'none');
  }
  await page.getByLabel('房间码', { exact: true }).fill('Room-cross-document');
  await page.evaluate(() => location.assign('/about/'));
  await page.waitForURL(baseUrl + '/about/');
  await page.goBack({ waitUntil: 'domcontentloaded' });
  await ready(page);
  assert.equal(await page.getByLabel('房间码', { exact: true }).inputValue(), '');
  pass('分享链接单按钮、重复挂载单次处理、三轮软导航和跨文档返回恢复初态');

  roomRequests.length = 0; // Isolated display fixtures below must not make room requests.
  const storageBeforeChat = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
  await fixture(page, chatFixture);
  assert.equal(await page.locator('.transfer-connection-label').textContent(), '');
  assert.equal(await page.locator('[data-action="members"]').getAttribute('title'), '全部连通');
  await page.getByRole('button', { name: '成员，3/6', exact: true }).click();
  assert.equal(await page.getByRole('dialog', { name: '成员' }).isVisible(), true);
  assert.equal(await page.locator('html').evaluate((el) => el.classList.contains('rs-lock')), true);
  await page.getByRole('button', { name: '修改我的昵称' }).click();
  assert.equal(await page.getByLabel('我的昵称', { exact: true }).inputValue(), '访客-01');
  await page.getByLabel('我的昵称', { exact: true }).fill('未提交的新昵称');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: '修改我的昵称' }).textContent(), '访客-01');
  await page.getByRole('button', { name: '修改我的昵称' }).click();
  await page.getByLabel('我的昵称', { exact: true }).press('Enter');
  assert.match(await page.locator('[data-rename-form] [role="status"]').textContent(), /原昵称已保留/);
  await page.keyboard.press('Escape');
  assert.equal(await page.getByLabel('我的昵称', { exact: true }).count(), 0);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('dialog').count(), 0);
  assert.equal(await page.getByRole('button', { name: '成员，3/6', exact: true }).evaluate((el) => el === document.activeElement), true);
  await page.getByRole('button', { name: '分享', exact: true }).click();
  await page.getByRole('button', { name: '已复制', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), baseUrl + '/transfer/?room=000000');
  await page.getByRole('button', { name: '000000', exact: true }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '000000');
  await page.waitForFunction(() => document.querySelector('[data-action-feedback]')?.textContent === '房间号已复制');
  assert.equal(await page.locator('[data-action-feedback]').isVisible(), true);
  await page.evaluate(() => {
    window.__nativeClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new DOMException('denied', 'NotAllowedError'); } } });
  });
  await page.getByRole('button', { name: '000000', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-action-feedback]')?.textContent.includes('复制失败'));
  assert.equal(await page.evaluate(() => getSelection().toString()), '000000');
  await page.evaluate(() => { delete navigator.clipboard; });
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
  assert.ok(translationRequests.length > 0 && translationRequests.every((path) => path === '/api/transfer/translation'));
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
  await page.getByRole('button', { name: '↓ 新消息', exact: true }).click();
  assert.ok(await page.locator('[data-message-stream]').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2));
  const aggregate = structuredClone(chatFixture);
  aggregate.messages[1].file.receivers = Array.from({ length: 5 }, (_, i) => ({ name: '接收者-' + i, complete: i < 3, progress: i < 3 ? 100 : 62 }));
  aggregate.messages.push({ id: 'warning', senderId: 'peer-02', senderName: '访客-02', file: { name: 'large.bin', size: 25e9, progress: 0, phase: 'failed', direction: 'send', retryable: true, saveWarning: '此浏览器尚不具备此文件的保存能力' } });
  await fixture(page, aggregate);
  assert.equal(await page.locator('.transfer-receivers > summary').textContent(), '接收详情');
  assert.doesNotMatch(await page.locator('.transfer-receivers').textContent(), /已完成|已保存/);
  await page.locator('.transfer-receivers > summary').click();
  assert.equal(await page.locator('.transfer-receiver').count(), 5);
  assert.equal(await page.locator('.transfer-receiver').last().locator('.transfer-meta').textContent(), '62%');
  assert.equal(await page.locator('.transfer-receiver').last().locator('progress').getAttribute('value'), '62');
  await page.evaluate(() => {
    window.__fixtureState.messages[1].file.progress = 75;
    window.__transferView.renderMessages(document.getElementById('transfer-app'), window.__fixtureState);
  });
  assert.equal(await page.locator('.transfer-receivers').evaluate((el) => el.open), true);
  assert.match(await page.locator('[data-file-phase="failed"]').textContent(), /保存能力/);
  assert.equal(await page.getByRole('button', { name: '取消传输', exact: true }).count(), 1);
  assert.equal(await page.getByRole('button', { name: '重试文件', exact: true }).count(), 1);
  assert.equal(await page.getByRole('button', { name: '关闭文件', exact: true }).count(), 1);
  pass('内部消息滚动/回到最新、聚合进度展开、文件行保存警告及取消/重试入口');

  const longContent = structuredClone(chatFixture);
  longContent.members[0].name = '相同昵称';
  longContent.members[1].name = '相同昵称';
  longContent.members[2].name = '很长的昵称'.repeat(16);
  longContent.messages[0].text = '一段较长的原文，保留换行。\n第二行同样不使用聊天气泡。';
  longContent.messages[0].delivery = Array.from({ length: 5 }, (_, index) => `很长的同房成员昵称需要可以完整显示${index}：${index ? '未发送' : '已确认接收'}`).join('；');
  longContent.messages[1].file.name = '年度资料与评审附件-'.repeat(12) + '.pdf';
  longContent.messages[1].file.receivers = [{ name: '另一端的长昵称'.repeat(8), progress: 62, complete: false }, { name: '接收方二', progress: 100, complete: true }];
  longContent.messages.push({ id: 'text-and-file', senderId: 'peer-02', senderName: '相同昵称', text: '关闭附件后，这段文字应保留', file: { name: 'failed.txt', size: 1024, phase: 'failed', progress: 0 } });
  await fixture(page, longContent);
  await page.locator('[data-message-id="text-and-file"] [data-action="close-file"]').click();
  assert.match(await page.locator('[data-message-id="text-and-file"]').textContent(), /这段文字应保留/);
  assert.equal(await page.locator('[data-message-id="text-and-file"] [data-file-content]').count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await page.locator('[data-message-delivery]').evaluate((element) => element.scrollWidth <= element.clientWidth), true);
  await screenshot(page, 'transfer-390-delivery', 'isolated-five-recipient-delivery-layout');
  await page.getByRole('button', { name: '成员，3/6', exact: true }).click();
  assert.match(await page.getByRole('dialog', { name: '成员' }).textContent(), /相同昵称 · f-01/);
  assert.match(await page.getByRole('dialog', { name: '成员' }).textContent(), /相同昵称 · r-02/);
  assert.match(await page.getByRole('dialog', { name: '成员' }).textContent(), /你 · ID self-01/);
  await screenshot(page, 'transfer-390-members', 'isolated-members-fixture');
  assert.ok(await page.getByRole('dialog', { name: '成员' }).evaluate((el) => el.scrollWidth <= el.clientWidth));
  await page.keyboard.press('Escape');
  await page.locator('.transfer-receivers > summary').click();
  await screenshot(page, 'transfer-390-receivers', 'isolated-file-receivers-fixture');
  assert.equal(await page.locator('.transfer-message-text').first().evaluate((el) => getComputedStyle(el).fontSize), '16px');
  const solo = { ...structuredClone(chatFixture), members: [chatFixture.members[0]], messages: [], connection: 'joined' };
  await fixture(page, solo);
  assert.match(await page.locator('[data-empty-messages]').textContent(), /等待另一端加入/);
  assert.equal(await page.locator('[data-connection-label]').textContent(), '等待成员加入');
  await screenshot(page, 'transfer-390-empty', 'isolated-empty-room-fixture');
  await fixture(page, { ...chatFixture, connection: 'connecting' });
  assert.equal(await page.locator('[data-connection-label]').textContent(), '正在恢复连接');
  await screenshot(page, 'transfer-390-reconnecting', 'isolated-reconnecting-fixture');
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new DOMException('denied', 'NotAllowedError'); } } }));
  await page.getByRole('dialog', { name: '更多操作' }).getByRole('button', { name: '分享', exact: true }).click();
  await page.getByRole('dialog', { name: '更多操作' }).getByLabel('分享链接').waitFor();
  assert.equal(await page.getByLabel('分享链接', { exact: true }).inputValue(), baseUrl + '/transfer/?room=000000');
  assert.match(await page.getByRole('dialog', { name: '更多操作' }).getByRole('status').textContent(), /复制失败/);
  await page.evaluate(() => { delete navigator.clipboard; });
  await page.getByRole('button', { name: '退出房间', exact: true }).click();
  assert.equal(await page.locator('#transfer-app').getAttribute('data-screen'), 'lobby');
  assert.equal(await page.locator('dialog').count(), 0);
  assert.equal(await page.locator('html').evaluate((el) => el.classList.contains('rs-lock')), false);
  pass('长昵称/同名ID与本人标记、编辑取消、复制成功/拒绝、详情展开保持、关闭文件保留原文、空房与恢复反馈');

  const layoutFixture = structuredClone(chatFixture);
  layoutFixture.connection = 'failed';
  const longName = '年度评审材料与原始数据-'.repeat(12) + 'final.pdf';
  layoutFixture.messages = [
    { id: 'layout-offer', senderId: 'peer-02', senderName: '访客-02', file: { name: longName, size: 20_000_000_000, progress: 0, phase: 'offered', direction: 'receive' } },
    { id: 'layout-url', senderId: 'peer-02', senderName: '访客-02', text: 'https://example.test/' + 'unbroken-path'.repeat(60) },
    { id: 'layout-code', senderId: 'self-01', senderName: '访客-01', text: 'const result = "' + 'unbrokenCode'.repeat(60) + '";\n  // 保留缩进与换行' },
    { id: 'layout-progress', senderId: 'self-01', senderName: '访客-01', file: { name: longName, size: 20_000_000_000, progress: NaN, phase: 'transferring', direction: 'send',
      receivers: [{ id: 'peer-02', name: '很长的接收者昵称'.repeat(20), progress: 45, complete: false, phase: 'waiting-delivered', cleanup: 'pending' }] } },
    { id: 'layout-failed', senderId: 'self-01', senderName: '访客-01', file: { name: longName, size: 1024, progress: 0, phase: 'failed', direction: 'send', retryable: true } },
    { id: 'layout-saved', senderId: 'peer-02', senderName: '访客-02', file: { name: longName, size: 1024, progress: 100, phase: 'delivered', direction: 'receive' } },
  ];
  report.layout = [];
  for (const width of [320, 360, 390, 640, 641, 768, 800, 801, 860, 861, 1100, 1101, 1440, 2560, 3440]) {
    await page.setViewportSize({ width, height: width <= 800 ? 844 : 1000 });
    for (const theme of ['dark', 'light']) {
      await fixture(page, structuredClone(layoutFixture));
      await page.evaluate(async (theme) => { document.documentElement.dataset.theme = theme; await document.fonts.ready; }, theme);
      await page.locator('.transfer-receivers > summary').click();
      await page.getByLabel('选择文件', { exact: true }).setInputFiles({ name: longName, mimeType: 'application/pdf', buffer: Buffer.from('layout only') });
      const input = page.getByLabel('输入消息', { exact: true });
      await input.fill('宽度变化后保留消息草稿 ' + 'long-input'.repeat(30));
      await page.getByRole('button', { name: '发送', exact: true }).click();
      const geometry = await page.evaluate(() => {
        const chat = document.querySelector('.transfer-chat').getBoundingClientRect();
        const stream = document.querySelector('[data-message-stream]');
        const header = document.querySelector('.transfer-chat-bar');
        const composer = document.querySelector('.transfer-composer');
        const boxes = [...document.querySelectorAll('.transfer-chat-bar button, .transfer-chat-bar select, .transfer-composer button, .transfer-composer textarea, .transfer-file-actions button')]
          .filter(el => el.checkVisibility()).map(el => {
            const rect = el.getBoundingClientRect();
            const container = el.closest('.transfer-file-content, .transfer-chat-bar, .transfer-composer').getBoundingClientRect();
            return { label: el.getAttribute('aria-label') || el.textContent, left: rect.left, right: rect.right, width: rect.width, height: rect.height,
              containerLeft: container.left, containerRight: container.right };
          });
        const overflowing = [...document.querySelectorAll('.transfer-message, .transfer-message-text, .transfer-file-content, .transfer-file-line, .transfer-receiver, .transfer-pending, .transfer-chat-bar, .transfer-composer')]
          .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => ({ className: el.className, scroll: el.scrollWidth, client: el.clientWidth }));
        const headerControls = [...header.querySelectorAll('button, select')].filter(el => el.checkVisibility()).map(el => el.getBoundingClientRect());
        const overlap = headerControls.some((a, i) => headerControls.slice(i + 1).some(b => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1));
        return { width: innerWidth, chatWidth: chat.width, ratio: chat.width / innerWidth, left: chat.left, right: chat.right,
          documentWidth: document.documentElement.scrollWidth, documentHeight: document.documentElement.scrollHeight, height: innerHeight,
          streamWidth: stream.clientWidth, streamScrollWidth: stream.scrollWidth, headerBottom: header.getBoundingClientRect().bottom,
          streamTop: stream.getBoundingClientRect().top, composerBottom: composer.getBoundingClientRect().bottom,
          noticeLeft: composer.querySelector('[data-notice-panel]').getBoundingClientRect().left,
          inputRowLeft: composer.querySelector('.transfer-input-row').getBoundingClientRect().left + parseFloat(getComputedStyle(composer.querySelector('.transfer-input-row')).paddingLeft),
          maxMessageWidth: Math.max(...[...stream.children].map(el => el.getBoundingClientRect().width)), boxes, overflowing, overlap };
      });
      assert.ok(geometry.ratio >= .8, JSON.stringify(geometry));
      if (width <= 640) assert.ok(Math.abs(geometry.left) < 1 && Math.abs(width - geometry.right) < 1);
      assert.ok(geometry.documentWidth <= width && geometry.documentHeight <= geometry.height, JSON.stringify(geometry));
      assert.ok(geometry.streamScrollWidth <= geometry.streamWidth + 1, JSON.stringify(geometry));
      assert.deepEqual(geometry.overflowing, [], JSON.stringify({ width, theme, overflowing: geometry.overflowing }));
      assert.equal(geometry.overlap, false, 'toolbar controls must not overlap');
      assert.ok(geometry.streamTop >= geometry.headerBottom && geometry.composerBottom <= geometry.height);
      assert.ok(geometry.maxMessageWidth <= (width > 1100 ? 760 : 680) + 1, 'messages retain the responsive reading limit');
      assert.ok(Math.abs(geometry.noticeLeft - geometry.inputRowLeft) < 1, 'composer feedback follows the input reading area');
      for (const box of geometry.boxes) {
        assert.ok(box.left >= box.containerLeft && box.right <= box.containerRight + 1 && box.width >= 44 && box.height >= 44, JSON.stringify({ width, theme, box }));
      }
      for (const action of ['accept-file', 'reject-file', 'cancel-file', 'retry-file', 'close-file']) {
        await page.locator(`.transfer-file-actions [data-action="${action}"]:visible`).first().click({ trial: true });
      }
      await page.getByRole('button', { name: '成员，3/6', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '成员' });
      assert.ok(await dialog.evaluate(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight + 1; }));
      await page.keyboard.press('Escape');
      assert.equal(await page.getByRole('button', { name: '成员，3/6', exact: true }).evaluate(el => el === document.activeElement), true);
      if (width <= 640) {
        await page.getByRole('button', { name: '更多', exact: true }).click();
        await page.getByRole('dialog', { name: '更多操作' }).getByLabel('翻译显示语言').selectOption('original');
        await page.getByRole('dialog', { name: '更多操作' }).getByRole('button', { name: '退出房间', exact: true }).click({ trial: true });
        await page.keyboard.press('Escape');
      } else {
        await page.getByRole('button', { name: '分享', exact: true }).click({ trial: true });
        await page.getByRole('button', { name: '退出房间', exact: true }).click({ trial: true });
      }
      await input.focus();
      assert.match(await input.inputValue(), /宽度变化后保留消息草稿/);
      assert.notEqual(await input.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
      if ([320, 390, 1440, 3440].includes(width)) {
        await page.locator('[data-message-stream]').evaluate(el => el.scrollTop = 0);
        await screenshot(page, `transfer-layout-${width}-${theme}`, 'isolated-wide-room-and-long-content');
      }
      report.layout.push({ ...geometry, theme });
    }
  }
  pass('30组宽度/主题：320/360/390贴边、640/860/1100断点两侧、84%桌面外框、760/680阅读上限；长URL/代码/文件/接收者无裁切，工具与文件操作可达、弹层焦点和附件草稿保留');
  const resizedDraft = await page.getByLabel('输入消息', { exact: true }).inputValue();
  await page.evaluate(() => {
    window.__resizedInput = document.querySelector('textarea');
    window.__resizedPending = document.querySelector('[data-pending-files] li');
  });
  for (const width of [390, 1440, 3440, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.waitForFunction(() => document.getElementById('transfer-app').style.getPropertyValue('--transfer-viewport-height') === innerHeight + 'px');
    assert.equal(await page.getByLabel('输入消息', { exact: true }).inputValue(), resizedDraft);
    assert.equal(await page.evaluate(() => document.activeElement === window.__resizedInput
      && document.querySelector('textarea') === window.__resizedInput && document.querySelector('[data-pending-files] li') === window.__resizedPending), true);
  }
  pass('同一会话390→1440→3440→320缩放保留输入焦点、文字和待发送附件DOM');

  report.markdown = [];
  const markdownOriginal = '## 阅读与传输\n\n这是一段 **重点** 和 *强调*，包含 `roomCode`。\n\n- 第一项\n  - 嵌套条目\n- 第二项\n\n[查看说明](https://example.test/guide)\n\n```js\nconst roomCode = "000001"; // ' + 'long_code_'.repeat(80) + '\n```';
  const markdownTranslation = markdownOriginal.replace('阅读与传输', 'Read and transfer').replace('这是一段', 'This paragraph has');
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    for (const theme of ['dark', 'light']) {
      await page.evaluate((theme) => document.documentElement.dataset.theme = theme, theme);
      const model = structuredClone(chatFixture);
      model.messages = [
        { id: 'markdown', senderId: 'peer-02', senderName: '访客-02', text: markdownOriginal, translation: { state: 'translated', text: markdownTranslation } },
        { id: 'markdown-own', senderId: model.selfId, senderName: '我', text: '**收到。**\n\n- 文件继续传输' },
        structuredClone(chatFixture.messages[1]),
        ...Array.from({ length: 15 }, (_, index) => ({ id: `markdown-scroll-${index}`, senderId: 'peer-02', senderName: '访客-02', text: `后续消息 ${index}` })),
      ];
      await fixture(page, model);
      const row = page.locator('[data-message-id="markdown"]');
      const body = row.locator(':scope > .transfer-message-text');
      assert.equal(await body.getByRole('heading', { name: 'Read and transfer', exact: true }).count(), 1);
      assert.equal(await body.locator('ul ul li').textContent(), '嵌套条目');
      assert.equal(await body.locator('p code').textContent(), 'roomCode');
      const original = row.locator('[data-translation-original]');
      await original.locator('summary').click();
      assert.equal(await original.getByRole('heading', { name: '阅读与传输', exact: true }).count(), 1);
      await page.getByLabel('输入消息', { exact: true }).fill('Markdown展示期间的草稿');
      await page.evaluate(() => {
        const data = new DataTransfer(); data.items.add(new File(['metadata'], 'markdown-draft.txt'));
        document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        const row = document.querySelector('[data-message-id="markdown"]');
        window.__markdownRefs = { row, body: row.querySelector('.transfer-message-text').firstChild,
          details: row.querySelector('details'), original: row.querySelector('details .transfer-message-text').firstChild,
          input: document.querySelector('textarea'), draft: document.querySelector('[data-pending-files] li') };
        document.querySelector('[data-message-stream]').scrollTop = 0;
      });
      const link = body.getByRole('link', { name: '查看说明', exact: true });
      await body.locator('pre').focus();
      await page.keyboard.press('Shift+Tab');
      assert.equal(await link.evaluate((link) => document.activeElement === link), true);
      const beforeScroll = await page.locator('[data-message-stream]').evaluate((stream) => stream.scrollTop);
      assert.notEqual(await link.evaluate((link) => getComputedStyle(link).outlineStyle), 'none');
      await page.evaluate(() => {
        window.__fixtureState.messages[2].file.progress = 71;
        window.__transferView.updateFileMessage(document.getElementById('transfer-app'), window.__fixtureState.messages[2]);
        window.__transferView.renderMessages(document.getElementById('transfer-app'), window.__fixtureState);
      });
      assert.equal(await page.evaluate(() => {
        const refs = window.__markdownRefs;
        return refs.row.isConnected && refs.row.querySelector('.transfer-message-text').firstChild === refs.body
          && refs.details.open && refs.details.querySelector('.transfer-message-text').firstChild === refs.original
          && document.activeElement === refs.row.querySelector('a') && document.querySelector('textarea') === refs.input
          && refs.draft.isConnected && document.querySelector('[data-pending-files] li') === refs.draft;
      }), true);
      assert.equal(await page.locator('[data-message-stream]').evaluate((stream) => stream.scrollTop), beforeScroll);
      assert.equal(await page.getByLabel('输入消息', { exact: true }).inputValue(), 'Markdown展示期间的草稿');
      assert.equal(await body.evaluate((node) => { const content = node.cloneNode(true); content.querySelectorAll('.transfer-code-head').forEach(head => head.remove()); return content.textContent.replace(/\s+/g, ' ').trim(); }), messageVisibleText(markdownTranslation));
      assert.equal(await page.locator('[data-message-id="markdown-own"] strong').textContent(), '收到。');
      const pre = body.locator('pre');
      const geometry = await pre.evaluate((pre) => {
        const start = pre.scrollLeft; pre.scrollLeft = 200;
        return { width: pre.clientWidth, scrollWidth: pre.scrollWidth, moved: pre.scrollLeft > start,
          inside: pre.getBoundingClientRect().right <= document.querySelector('[data-message-stream]').getBoundingClientRect().right };
      });
      assert.ok(geometry.scrollWidth > geometry.width && geometry.moved && geometry.inside);
      await pre.focus(); await page.keyboard.press('ArrowRight');
      assert.equal(await pre.evaluate((pre) => document.activeElement === pre), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth
        && [...document.querySelectorAll('.transfer-message,.transfer-message-text')].every((node) => node.scrollWidth <= node.clientWidth + 1)), true);
      await page.locator('[data-message-stream]').evaluate((stream) => stream.scrollTop = 0);
      const contrast = await textContrast(page); assert.deepEqual(contrast.filter(({ ratio }) => ratio < 4.5), []);
      await screenshot(page, `markdown-${width}-${theme}`, 'isolated-markdown-body-original-own-code-focus-and-drafts');
      report.markdown.push({ width, theme, geometry, structure: true, nodeIdentityFocusScrollAndDraft: true });
    }
  }
  pass('1440/390/320明暗Markdown：正文/原文/本人语义结构，代码块局部横滚和键盘焦点、展开/焦点/滚动/非空附件草稿及文件进度保持');

  const retryOriginal = '## 失败后原地翻译\n\n- **English**，保留原文和 `value`。\n\n[普通链接](https://example.test/retry)\n\n```js\nconst value = 1;\n```';
  const retryTranslated = `## Translated\n\n- **English**, keep the original and \`value\`.\n\n[link](https://example.test/retry)\n\n\`\`\`js\nconst value = 1;\n\`\`\``;
  const retryPosts = [];
  let retryStatus = 502, nextRetryReply;
  const retryMetadata = (route) => route.fulfill({ json: { revision: 1, available: true } });
  const retryTranslation = async (route) => {
    const body = route.request().postDataJSON();
    retryPosts.push(body);
    if (body.text === retryOriginal && nextRetryReply) {
      const held = nextRetryReply;
      nextRetryReply = undefined;
      held.started();
      await held.promise;
    }
    const status = body.text === retryOriginal ? retryStatus : 200;
    await route.fulfill({ status, json: status === 200 ? { revision: 1, text: body.text === retryOriginal ? retryTranslated : `Translated · ${body.text}` } : { error: 'fixture' } });
  };
  const holdRetryReply = () => {
    let release, started;
    const promise = new Promise((done) => { release = done; });
    const began = new Promise((done) => { started = done; });
    nextRetryReply = { promise, started };
    return { release, began };
  };
  async function waitForRetryReply(promise) {
    let timer;
    try {
      await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Translation retry request did not start')), 20000);
      })]);
    } finally { clearTimeout(timer); }
  }
  await page.route('**/api/transfer/translation', retryMetadata);
  await page.route('**/api/transfer/translate', retryTranslation);
  report.translationRetry = [];
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    for (const theme of ['dark', 'light']) {
      retryStatus = 502;
      await page.evaluate((theme) => document.documentElement.dataset.theme = theme, theme);
      const model = structuredClone(chatFixture);
      model.messages = [
        { id: 'translation-stable', senderId: 'peer-02', senderName: '访客-02', text: '已经翻译的原文 English' },
        { id: 'translation-retry', senderId: 'peer-02', senderName: '访客-02', text: retryOriginal, translation: { state: 'failed' } },
        { id: 'translation-own', senderId: model.selfId, senderName: '我', text: '自己的消息 English', translation: { state: 'failed' } },
        { ...structuredClone(chatFixture.messages[1]), translation: { state: 'failed' } },
        ...Array.from({ length: 25 }, (_, index) => ({ id: `retry-scroll-${index}`, senderId: 'peer-02', senderName: '访客-02', text: '1234567890 '.repeat(8) })),
      ];
      await fixture(page, model);
      const retryRow = page.locator('[data-message-id="translation-retry"]');
      const retryButton = retryRow.getByRole('button', { name: '重试翻译', exact: true });
      assert.equal(await page.getByRole('button', { name: '重试翻译', exact: true }).count(), 1, 'Own and file-only rows cannot offer translation retries');
      const beforeOriginal = retryPosts.length;
      await retryButton.click();
      assert.equal(retryPosts.length, beforeOriginal, 'Original mode never admits translation');
      if (width <= 640) await page.getByRole('button', { name: '更多', exact: true }).click();
      await page.getByLabel('翻译显示语言', { exact: true }).filter({ visible: true }).selectOption('en');
      if (width <= 640) await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.querySelector('[data-message-id="translation-retry"] [data-translation-status]')?.textContent === '翻译失败，已显示原文'
        && Boolean(document.querySelector('[data-message-id="translation-stable"] [data-translation-original]')));
      const stableOriginal = page.locator('[data-message-id="translation-stable"] [data-translation-original]');
      await stableOriginal.locator('summary').click();
      await page.getByLabel('输入消息', { exact: true }).fill('重试不影响输入草稿');
      await page.evaluate(() => {
        const data = new DataTransfer(); data.items.add(new File(['metadata'], 'retry-draft.txt'));
        document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        window.__retryRow = document.querySelector('[data-message-id="translation-retry"]');
        window.__retryButton = window.__retryRow.querySelector('button');
        window.__retryInput = document.querySelector('textarea');
        window.__retryDraft = document.querySelector('[data-pending-files] li');
        document.querySelector('[data-message-stream]').scrollTop = 0;
      });
      assert.equal(await page.evaluate(() => Boolean(window.__retryDraft?.isConnected)
        && window.__retryDraft.textContent.includes('retry-draft.txt')), true);
      const rowCount = await page.locator('[data-message-id]').count();
      const beforeRetry = retryPosts.filter(({ text }) => text === retryOriginal).length;
      await screenshot(page, `translation-retry-${width}-${theme}-failed`, 'isolated-translation-retry-failed');
      const failedReply = holdRetryReply();
      await retryButton.focus(); await page.keyboard.press('Enter');
      await waitForRetryReply(failedReply.began);
      await page.waitForFunction(() => window.__retryButton.disabled && document.activeElement === window.__retryRow);
      await retryButton.evaluate((button) => { for (let i = 0; i < 3; i++) button.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
      assert.equal(retryPosts.filter(({ text }) => text === retryOriginal).length, beforeRetry + 1);
      assert.equal(await retryButton.textContent(), '重试中');
      assert.equal(await retryRow.locator(':scope > .transfer-message-text h2').textContent(), '失败后原地翻译');
      assert.equal(await retryRow.locator(':scope > .transfer-message-text li strong').textContent(), 'English');
      assert.equal(await retryRow.locator(':scope > .transfer-message-text pre code').textContent(), 'const value = 1;\n');
      assert.notEqual(await retryRow.evaluate((row) => getComputedStyle(row).outlineStyle), 'none');
      await screenshot(page, `translation-retry-${width}-${theme}-pending`, 'isolated-translation-retry-pending');
      failedReply.release();
      await page.waitForFunction(() => !window.__retryButton.disabled && window.__retryButton.textContent === '重试');
      assert.equal(await page.evaluate(() => document.querySelector('[data-message-id="translation-retry"] button') === window.__retryButton), true);
      retryStatus = 200;
      const successReply = holdRetryReply();
      await retryButton.focus(); await page.keyboard.press('Enter');
      await waitForRetryReply(successReply.began);
      await page.waitForFunction(() => window.__retryButton.disabled && document.activeElement === window.__retryRow);
      successReply.release();
      await page.waitForFunction(() => Boolean(document.querySelector('[data-message-id="translation-retry"] [data-translation-original]')));
      assert.equal(await retryRow.locator(':scope > .transfer-message-text h2').textContent(), 'Translated');
      assert.equal(await retryRow.locator('[data-translation-original] h2').textContent(), '失败后原地翻译');
      assert.equal(await retryRow.locator('[data-translation-original] pre code').textContent(), 'const value = 1;\n');
      assert.equal(await page.evaluate(() => window.__fixtureState.messages.find(({ id }) => id === 'translation-retry').text), retryOriginal);
      assert.equal(await retryButton.count(), 0);
      assert.equal(await page.locator('[data-message-id]').count(), rowCount);
      assert.equal(await page.evaluate(() => document.querySelector('[data-message-id="translation-retry"]') === window.__retryRow
        && document.activeElement === window.__retryRow && document.querySelector('textarea') === window.__retryInput
        && window.__retryDraft?.isConnected && document.querySelector('[data-pending-files] li') === window.__retryDraft), true);
      assert.equal(await page.getByLabel('输入消息', { exact: true }).inputValue(), '重试不影响输入草稿');
      assert.equal(await stableOriginal.evaluate((details) => details.open), true);
      assert.equal(await page.locator('[data-message-stream]').evaluate((stream) => stream.scrollTop), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      const geometry = await retryRow.evaluate((row) => ({ row: row.getBoundingClientRect().toJSON(), width: innerWidth }));
      assert.ok(geometry.row.left >= 0 && geometry.row.right <= geometry.width);
      assert.equal(retryPosts.filter(({ text }) => text === retryOriginal).length, beforeRetry + 2);
      assert.deepEqual(retryPosts.at(-1), { revision: 1, targetLanguage: 'en', text: retryOriginal });
      const samples = await textContrast(page);
      assert.deepEqual(samples.filter(({ ratio }) => ratio < 4.5), []);
      await screenshot(page, `translation-retry-${width}-${theme}-translated`, 'isolated-translation-retry-success');
      report.translationRetry.push({ width, theme, rowCount, originalPreserved: true, retries: 2, focusAndDraftPreserved: true });
    }
  }
  await page.unroute('**/api/transfer/translation', retryMetadata);
  await page.unroute('**/api/transfer/translate', retryTranslation);
  pass('1440/390/320明暗Markdown翻译重试：结构化原文/译文，原串/本人/文件准入，键盘pending焦点、连点单请求、再次失败再成功、原行/展开/滚动及文字附件草稿保持');

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    for (const state of ['lobby', 'chat', 'error']) {
      const model = state === 'chat' ? chatFixture : state === 'error' ? { screen: 'error', reason: 'expired' } : { screen: 'lobby' };
      await fixture(page, model);
      await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
      assert.equal(await page.locator('#transfer-app :disabled').count(), state === 'chat' ? 1 : 0);
      assert.ok(await page.locator('#transfer-app .transfer-primary').count() <= 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (state === 'chat') {
        if (width === 1440) assert.ok(await page.locator('.transfer-chat').evaluate((el) => el.getBoundingClientRect().width / innerWidth >= .8));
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
  await page.setViewportSize({ width: 780, height: 276 });
  await fixture(page, chatFixture);
  const shortLandscape = await page.evaluate(() => ({
    width: innerWidth, height: innerHeight,
    chat: document.querySelector('.transfer-chat').getBoundingClientRect().toJSON(),
    input: document.querySelector('textarea').getBoundingClientRect().toJSON(),
    stream: document.querySelector('[data-message-stream]').getBoundingClientRect().toJSON(),
    nav: document.querySelector('.nav').getBoundingClientRect().toJSON(),
    controls: [...document.querySelectorAll('.transfer-chat-bar button')].filter((el) => el.checkVisibility()).map((el) => {
      const rect = el.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return { action: el.dataset.action, reachable: el === hit || el.contains(hit) };
    }),
    documentWidth: document.documentElement.scrollWidth,
  }));
  assert.equal(shortLandscape.documentWidth <= shortLandscape.width, true);
  assert.ok(shortLandscape.chat.top >= 0 && shortLandscape.chat.bottom <= shortLandscape.height, JSON.stringify(shortLandscape));
  assert.ok(shortLandscape.input.top >= 0 && shortLandscape.input.bottom <= shortLandscape.height, JSON.stringify(shortLandscape));
  assert.ok(shortLandscape.stream.height >= 48, JSON.stringify(shortLandscape));
  assert.equal(await page.locator('.nav').isVisible(), true);
  assert.ok(shortLandscape.chat.top >= shortLandscape.nav.bottom, JSON.stringify(shortLandscape));
  assert.ok(shortLandscape.controls.length >= 3 && shortLandscape.controls.every(({ reachable }) => reachable), JSON.stringify(shortLandscape));
  await page.locator('[data-action=members]').click();
  await page.getByRole('dialog').waitFor({ state: 'visible' });
  await page.getByRole('dialog').locator('[data-action=close-dialog]').click();
  assert.equal(await page.locator('[data-action=more]').isVisible(), false);
  await page.getByRole('button', { name: '分享', exact: true }).click({ trial: true });
  await page.getByRole('button', { name: '退出房间', exact: true }).click({ trial: true });
  report.shortLandscape = shortLandscape;
  report.shortLandscapeDraft = [];
  for (const theme of ['dark', 'light']) {
    await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
    await fixture(page, chatFixture);
    await page.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'landscape-draft.txt', mimeType: 'text/plain', buffer: Buffer.from('layout fixture') });
    await page.getByLabel('输入消息').fill('横屏草稿\n保留第二行');
    await page.evaluate(() => {
      document.querySelector('[data-notice-panel]').hidden = false;
      const turn = document.querySelector('[data-turn-protection]');
      turn.hidden = false;
      turn.textContent = '中继暂时不可用。中继连接已暂停，经中继传输的文件可能中断，直连传输可继续。';
      document.querySelector('[data-compose-notice]').textContent = '逐端接收结果见消息下方';
    });
    const geometry = await page.evaluate(() => {
      const rect = (selector) => document.querySelector(selector).getBoundingClientRect().toJSON();
      const context = document.querySelector('.transfer-compose-context');
      return { height: innerHeight, input: rect('textarea'), composer: rect('.transfer-composer'), timeline: rect('.transfer-timeline'),
        contextHeight: context.clientHeight, contextScrollHeight: context.scrollHeight };
    });
    assert.ok(geometry.input.bottom <= geometry.height && geometry.input.top >= 0, JSON.stringify(geometry));
    assert.ok(geometry.timeline.height >= 48 && geometry.timeline.bottom <= geometry.composer.top, JSON.stringify(geometry));
    assert.ok(geometry.contextHeight > 0 && geometry.contextScrollHeight > geometry.contextHeight, JSON.stringify(geometry));
    await page.getByRole('button', { name: '发送', exact: true }).click({ trial: true });
    await page.locator('.transfer-compose-context').evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await page.locator('[data-compose-notice]').click({ trial: true });
    await screenshot(page, `transfer-short-landscape-draft-${theme}`, 'short-landscape-notice-draft-fixture');
    await page.getByRole('button', { name: '移除 landscape-draft.txt', exact: true }).click();
    assert.equal(await page.locator('[data-pending-files] li').count(), 0);
    assert.equal(await page.getByLabel('输入消息').inputValue(), '横屏草稿\n保留第二行');
    report.shortLandscapeDraft.push({ theme, ...geometry, sendReachable: true, noticeReachable: true, removalPreservesText: true });
  }
  await screenshot(page, 'transfer-short-landscape-chat', 'short-landscape-chat-fixture');
  await fixture(page, { screen: 'lobby' });
  assert.equal(await page.locator('.nav').isVisible(), true);
  await fixture(page, chatFixture);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await page.locator('.transfer-chat').evaluate((el) => getComputedStyle(el).transitionDuration), '0s');
  pass('1440×900/390×844三态六图、780×276低矮横屏、12组明暗AA文本、320px零横溢、移动菜单/底部输入和reduced-motion');

  await page.setViewportSize({ width: 390, height: 844 });
  for (const connection of ['partial', 'failed', 'joined', 'disconnected']) {
    await fixture(page, { ...chatFixture, connection });
    assert.equal(await page.locator('[data-connection-label]').count(), 1);
    assert.ok(await page.locator('[data-connection-label]').textContent());
    if (connection === 'failed') {
      assert.equal(await page.locator('[data-connection-label]').textContent(), '连接失败，请退出房间后重新加入');
      await page.getByLabel('输入消息', { exact: true }).fill('连接恢复前保留这份草稿');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      assert.equal(await page.locator('[data-compose-notice]').textContent(), '连接已失效，请退出房间后重新加入再发送');
      assert.equal(await page.getByLabel('输入消息', { exact: true }).inputValue(), '连接恢复前保留这份草稿');
    }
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
    { platform: 'ios', ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)', secure: true, worker: true, stream: true },
    { platform: 'android', ua: 'Mozilla/5.0 (Linux; Android 16) Chrome/155', secure: true, worker: true, stream: true },
    { platform: 'other', ua: 'fixture', secure: false, worker: true, stream: true },
    { platform: 'other', ua: 'fixture', secure: true, worker: false, stream: true },
    { platform: 'other', ua: 'fixture', secure: true, worker: true, stream: false },
  ];
  for (const sample of matrix) {
    const capabilityContext = await browser.newContext({ userAgent: sample.ua });
    capabilityContext.setDefaultTimeout(20_000);
    await capabilityContext.addInitScript((value) => {
      Object.defineProperty(window, 'isSecureContext', { value: value.secure });
      Object.defineProperty(navigator, 'serviceWorker', { value: value.worker ? {} : undefined });
      if (!value.stream) Object.defineProperty(window, 'TransformStream', { value: undefined });
    }, sample);
    const capabilityPage = await capabilityContext.newPage();
    await fresh(capabilityPage, baseUrl + '/transfer/');
    const actual = await capabilityPage.evaluate(async (url) => (await import(url)).detectFileDownloadCapabilities(), controllerModule);
    assert.deepEqual(actual, { secure: sample.secure, platform: sample.platform, streaming: sample.secure && sample.worker && sample.stream });
    await capabilityContext.close();
  }
  pass('移动断线状态不盖消息，保留iOS/Android/安全上下文及流式下载能力矩阵');

  const keyboardContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  keyboardContext.setDefaultTimeout(20_000);
  await keyboardContext.addInitScript(() => {
    const viewport = new EventTarget();
    Object.assign(viewport, { height: 844, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
    window.__testViewport = viewport;
    window.__navigationObservers = 0;
    const NativeResizeObserver = window.ResizeObserver;
    window.ResizeObserver = class extends NativeResizeObserver {
      observe(element, options) {
        if (element.matches('.nav') && !this.navigationObserved) {
          this.navigationObserved = true;
          window.__navigationObservers++;
        }
        super.observe(element, options);
      }
      disconnect() {
        if (this.navigationObserved) { window.__navigationObservers--; this.navigationObserved = false; }
        super.disconnect();
      }
    };
  });
  const keyboardPage = await keyboardContext.newPage();
  await fresh(keyboardPage, baseUrl + '/transfer/');
  await fixture(keyboardPage, chatFixture);
  await keyboardPage.getByLabel('选择文件', { exact: true }).setInputFiles(Array.from({ length: 6 }, (_, index) => ({ name: `附件-${index}-${longName}`, mimeType: 'application/pdf', buffer: Buffer.from('keyboard layout only') })));
  await keyboardPage.getByLabel('输入消息').fill('键盘出现后保留多行文字\n'.repeat(10));
  for (const offset of [0, 100]) {
    await keyboardPage.evaluate((offset) => {
      Object.assign(window.__testViewport, { height: 480, offsetTop: offset });
      window.__testViewport.dispatchEvent(new Event('resize'));
      window.__testViewport.dispatchEvent(new Event('scroll'));
    }, offset);
    await keyboardPage.waitForFunction((offset) => {
      const root = document.getElementById('transfer-app');
      return root.style.getPropertyValue('--transfer-viewport-height') === '480px' && root.style.getPropertyValue('--transfer-viewport-top') === offset + 'px';
    }, offset);
    const bounds = await keyboardPage.locator('.transfer-chat').evaluate((el) => { const rect = el.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom }; });
    const navBottom = await keyboardPage.locator('.nav').evaluate((element) => element.getBoundingClientRect().bottom);
    assert.ok(Math.abs(bounds.top - Math.max(offset, navBottom)) < 1, JSON.stringify({ bounds, offset, navBottom }));
    assert.ok(bounds.bottom <= offset + 480);
    await keyboardPage.getByLabel('输入消息').focus();
    assert.equal(await keyboardPage.getByLabel('输入消息').evaluate((el) => getComputedStyle(el).fontSize), '16px');
    assert.ok(await keyboardPage.locator('.transfer-composer').evaluate((el, offset) => {
      const rect = el.getBoundingClientRect();
      const header = document.querySelector('.transfer-chat-bar').getBoundingClientRect();
      const textarea = el.querySelector('textarea').getBoundingClientRect();
      return rect.top >= header.bottom && rect.bottom <= offset + 480 && textarea.top >= offset && textarea.bottom <= offset + 480;
    }, offset), 'pending files and a multiline draft must fit above the simulated keyboard');
    await keyboardPage.getByRole('button', { name: '成员，3/6', exact: true }).click();
    const dialogBounds = await keyboardPage.getByRole('dialog', { name: '成员' }).evaluate((el) => { const rect = el.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom }; });
    assert.ok(dialogBounds.top >= offset && dialogBounds.bottom <= offset + 481, JSON.stringify(dialogBounds));
    await keyboardPage.keyboard.press('Escape');
  }
  await screenshot(keyboardPage, 'transfer-390-keyboard', 'simulated-visual-viewport-480-offset-100');
  await keyboardPage.evaluate(() => {
    Object.assign(window.__testViewport, { height: 300, offsetTop: 70, scale: 2 });
    window.__testViewport.dispatchEvent(new Event('resize'));
  });
  await keyboardPage.waitForFunction(() => document.getElementById('transfer-app').style.getPropertyValue('--transfer-viewport-height') === innerHeight + 'px');
  assert.equal(await keyboardPage.evaluate(() => window.__navigationObservers), 1);
  await keyboardPage.locator('.nav').evaluate((element) => { element.style.paddingBottom = '40px'; });
  await keyboardPage.waitForFunction(() => Math.abs(parseFloat(document.getElementById('transfer-app').style.getPropertyValue('--transfer-nav-overlap')) - document.querySelector('.nav').getBoundingClientRect().bottom) < 1);
  await keyboardPage.evaluate(() => {
    window.__testViewport.dispatchEvent(new Event('resize'));
    window.__fixtureCleanup();
    window.__testViewport.dispatchEvent(new Event('resize'));
  });
  await keyboardPage.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await keyboardPage.locator('#transfer-app').getAttribute('style'), '');
  assert.equal(await keyboardPage.evaluate(() => window.__navigationObservers), 0);
  await keyboardContext.close();
  const fallbackContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  fallbackContext.setDefaultTimeout(20_000);
  await fallbackContext.addInitScript(() => Object.defineProperty(window, 'visualViewport', { value: undefined }));
  const fallbackPage = await fallbackContext.newPage();
  await fresh(fallbackPage, baseUrl + '/transfer/');
  await fixture(fallbackPage, chatFixture);
  await fallbackPage.setViewportSize({ width: 390, height: 480 });
  await fallbackPage.waitForFunction(() => document.getElementById('transfer-app').style.getPropertyValue('--transfer-viewport-height') === '480px');
  assert.ok(await fallbackPage.getByLabel('输入消息').evaluate((el) => el.getBoundingClientRect().bottom <= 480));
  await fallbackContext.close();
  pass('模拟键盘480px及偏移、弹层与16px输入可见、缩放不强制重排、无VisualViewport回退、卸载移除事件/RAF/变量');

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
    'S005建立danger语义角色，现有连接和文件失败状态沿yellow与文字表达，入口错误样式由S008接入。',
    'chat/进行中文件为隔离UI夹具；重试测试注入metadata和翻译响应，其余metadata返回不可用。真实入房、收发、取消、改名和翻译由各专项独立验收。',
    '页面键盘使用桌面Chrome视口和键盘/可访问名称验证，真实Android/iOS触控、软键盘、安全区、剪贴板及屏幕阅读器由S019及对应专项留证。',
    '工具文本与占位符按浏览器计算前景和合成实色背景测量，导航目标几何、focus与局部品牌装饰由设计专项观察。',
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
