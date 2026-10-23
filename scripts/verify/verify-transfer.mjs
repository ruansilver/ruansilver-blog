import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, resolve, relative } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { chromium } from 'playwright';

const DIST = resolve('dist');
const OUTPUT = resolve('output/playwright/transfer');
const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon' };
const report = { startedAt: new Date().toISOString(), checks: [], screenshots: [], browser: null };
let browser;
const server = createServer(async (request, response) => {
  try {
    let pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    if (pathname.endsWith('/')) pathname += 'index.html';
    const file = resolve(DIST, '.' + pathname);
    if (relative(DIST, file).startsWith('..')) throw new Error('outside dist');
    response.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' });
    response.end(await readFile(file));
  } catch {
    response.writeHead(404);
    response.end();
  }
});
function pass(name) {
  report.checks.push(name);
  console.log('PASS — ' + name);
}
async function ready(page) {
  await page.waitForFunction(() => document.getElementById('transfer-app')?.dataset.controllerReady === 'true');
}
async function fresh(page, baseUrl) {
  await page.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
  await ready(page);
}
async function noticeContains(page, value) {
  await page.waitForFunction((text) => document.querySelector('[data-room-notice]')?.textContent.includes(text), value);
}

try {
  await mkdir(OUTPUT, { recursive: true });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  report.browser = browser.version();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1080 } });
  context.setDefaultTimeout(15_000);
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
  const errors = [];
  const roomRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/transfer')) roomRequests.push(request.url());
  });
  page.on('websocket', (socket) => roomRequests.push(socket.url()));
  await fresh(page, baseUrl);
  const initialStorage = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
  assert.equal(await page.locator('[data-connection-label]').textContent(), '未连接');
  for (const name of ['复制房间码', '分享链接', '修改我的昵称', '退出房间', '发送原文 ↑', '发送文件 ↑']) {
    assert.equal(await page.getByRole('button', { name, exact: true }).isDisabled(), true);
  }
  await page.getByLabel('房间码', { exact: true }).focus();
  await page.keyboard.press('Enter');
  await noticeContains(page, '请输入房间码');
  assert.equal(await page.getByLabel('房间码', { exact: true }).evaluate((el) => document.activeElement === el), true);
  assert.notEqual(await page.getByLabel('房间码', { exact: true }).evaluate((el) => getComputedStyle(el).outlineStyle), 'none');
  await page.getByLabel('房间码', { exact: true }).fill('<script>');
  await page.keyboard.press('Enter');
  await noticeContains(page, '请输入房间码');
  await page.getByLabel('房间码', { exact: true }).fill(' room-AbC123 ');
  await page.keyboard.press('Enter');
  await noticeContains(page, '服务尚未就绪');
  assert.equal(await page.getByLabel('房间码', { exact: true }).inputValue(), 'Room-AbC123');
  await page.getByRole('button', { name: '创建房间' }).click();
  assert.equal(await page.locator('.transfer-room-id strong').textContent(), '未取得');
  assert.equal(await page.locator('#transfer-app').getAttribute('data-connection'), 'disconnected');
  pass('键盘/焦点、空值/非法码/规范化、创建加入未就绪及未取得身份');

  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: async () => ' Room-9876 ' } }));
  await page.getByRole('button', { name: '粘贴房间码', exact: true }).click();
  await noticeContains(page, '已粘贴');
  assert.equal(await page.getByLabel('房间码', { exact: true }).inputValue(), 'Room-9876');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: async () => { throw new DOMException('denied', 'NotAllowedError'); } } }));
  await page.getByRole('button', { name: '粘贴房间码', exact: true }).click();
  await noticeContains(page, '系统粘贴');
  // Actual native clipboard keyboard paste in this isolated browser.
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(async () => { delete navigator.clipboard; await navigator.clipboard.writeText('Room-native123'); });
  await page.getByLabel('房间码', { exact: true }).fill('');
  await page.keyboard.press('Control+V');
  await page.waitForFunction(() => document.getElementById('transfer-room-code').value === 'Room-native123');
  pass('剪贴板成功/拒绝回退，以及真实键盘粘贴');

  await page.getByLabel('要发送的原文').fill('Hello <script>原文</script>');
  await page.getByLabel('接收文字显示为').selectOption('en');
  await page.waitForFunction(() => document.querySelector('[data-language-notice]').textContent.includes('仍显示原文'));
  assert.equal(await page.getByLabel('要发送的原文').inputValue(), 'Hello <script>原文</script>');
  await page.getByLabel('接收文字显示为').selectOption('zh');
  const otherPage = await context.newPage();
  await fresh(otherPage, baseUrl);
  assert.equal(await otherPage.getByLabel('接收文字显示为').inputValue(), 'original');
  await otherPage.close();
  await page.getByLabel('选择文件', { exact: true }).setInputFiles({ name: '<unsafe>.txt', mimeType: 'text/plain', buffer: Buffer.from('actual file') });
  await page.waitForFunction(() => document.querySelector('[data-file-list]').childElementCount === 1);
  assert.equal(await page.locator('[data-file-list] strong').textContent(), '<unsafe>.txt');
  assert.match(await page.locator('[data-file-list]').textContent(), /11 字节/);
  assert.equal(await page.locator('[data-file-list] script, [data-file-list] img').count(), 0);
  assert.equal(await page.locator('#transfer-files').inputValue(), '');
  await page.evaluate(() => {
    const transfer = new DataTransfer();
    const file = new File(['small real content'], 'metadata-only-25GB.bin', { type: 'application/octet-stream' });
    // Only a metadata boundary fixture, NOT a real 25GB transfer or memory test.
    Object.defineProperty(file, 'size', { value: 25_000_000_000 });
    transfer.items.add(file);
    const zone = document.querySelector('[data-dropzone]');
    zone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    zone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  assert.match(await page.locator('[data-file-list]').textContent(), /metadata-only-25GB/);
  assert.match(await page.locator('[data-file-list]').textContent(), /25,000,000,000/);
  assert.equal(await page.locator('[data-dropzone]').evaluate((el) => el.classList.contains('is-dragging')), false);
  assert.deepEqual(await page.evaluate(() => window.__forbiddenCalls), []);
  assert.deepEqual(await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } })), initialStorage);
  assert.deepEqual(roomRequests, []);
  pass('本端语言独立、原文不变、安全文件元数据/拖放、无固定上限拦截/内容读取/保存授权/持久化/房间请求');

  // Repeated page-load must keep a single listener; observe a meaningful single action.
  assert.equal(await page.evaluate(() => {
    for (let i = 0; i < 4; i++) document.dispatchEvent(new Event('astro:page-load'));
    const target = document.querySelector('[data-room-notice]');
    const observer = new MutationObserver(() => {});
    observer.observe(target, { childList: true });
    document.querySelector('[data-create-room]').click();
    const count = observer.takeRecords().length;
    observer.disconnect();
    return count;
  }), 1);
  for (let i = 0; i < 3; i++) {
    await page.getByLabel('要发送的原文').fill('discard on leave');
    await page.getByLabel('房间码', { exact: true }).fill('Room-pending');
    await page.evaluate(() => {
      window.__oldTransfer = document.getElementById('transfer-app');
      window.__oldTransfer.querySelector('[data-room-notice]').textContent = 'disposed marker';
    });
    await page.getByRole('link', { name: '← 返回首页', exact: true }).click();
    await page.waitForURL(baseUrl + '/');
    assert.deepEqual(await page.evaluate(() => {
      const root = window.__oldTransfer;
      root.querySelector('[data-create-room]').click();
      return {
        detached: !root.isConnected,
        ready: root.dataset.controllerReady ?? null,
        text: root.querySelector('[data-room-notice]').textContent,
        draft: root.querySelector('textarea').value,
        fileCount: root.querySelector('[data-file-list]').childElementCount,
      };
    }), { detached: true, ready: null, text: '', draft: '', fileCount: 0 });
    await page.locator('.hero-tools a[href="/transfer/"]').click();
    await ready(page);
    assert.equal(await page.getByLabel('房间码', { exact: true }).inputValue(), '');
    assert.equal(await page.getByLabel('要发送的原文').inputValue(), '');
    assert.equal(await page.locator('[data-room-notice]').textContent(), '');
    assert.equal(await page.locator('#transfer-app').count(), 1);
    assert.equal(await page.locator('[data-connection-label]').textContent(), '未连接');
  }
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { readText: () => new Promise((resolve) => { window.__resolveClipboard = resolve; }) },
  }));
  await page.getByRole('button', { name: '粘贴房间码', exact: true }).click();
  await page.evaluate(() => { window.__pendingRoot = document.getElementById('transfer-app'); });
  await page.getByRole('link', { name: '← 返回首页', exact: true }).click();
  await page.waitForURL(baseUrl + '/');
  await page.evaluate(async () => { window.__resolveClipboard('Room-late'); await Promise.resolve(); });
  assert.equal(await page.evaluate(() => window.__pendingRoot.querySelector('input[type="text"]').value), '');
  await page.locator('.hero-tools a[href="/transfer/"]').click();
  await ready(page);
  assert.equal(await page.getByLabel('房间码', { exact: true }).inputValue(), '');
  pass('重复挂载单次响应、三轮真实软导航清理、旧节点失效与迟到剪贴板取消');

  await page.getByLabel('要发送的原文').fill('cross-document draft');
  await page.evaluate(() => location.assign('/about/'));
  await page.waitForURL(baseUrl + '/about/');
  await page.goBack({ waitUntil: 'domcontentloaded' });
  await ready(page);
  assert.equal(await page.getByLabel('要发送的原文').inputValue(), '');
  assert.equal(await page.locator('[data-room-notice]').textContent(), '');
  pass('真实跨文档离开并后退，pagehide/pageshow恢复空白未连接初态');

  await page.getByRole('link', { name: '← 返回首页', exact: true }).click();
  await page.locator('.tool-tag[href="/transfer/"]').click();
  await ready(page);
  await page.locator('#nav .navlinks a[href="/about/"]').click();
  await page.waitForURL(baseUrl + '/about/');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1080 });
    const cards = await page.locator('.about-tool').evaluateAll((elements) => elements.map((el) => {
      const rect = el.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width };
    }));
    assert.equal(cards.length, 3);
    if (width === 1440) {
      assert.ok(cards[0].x < cards[1].x && Math.abs(cards[0].y - cards[1].y) < 2);
      assert.ok(cards[2].width > cards[0].width && cards[2].y > cards[0].y);
    } else {
      assert.ok(cards[0].y < cards[1].y && cards[1].y < cards[2].y);
    }
    const path = join(OUTPUT, 'about-' + width + '.png');
    await page.screenshot({ path, fullPage: true, animations: 'disabled' });
    report.screenshots.push(path);
  }
  await page.locator('.about-tool[href="/transfer/"]').click();
  await ready(page);
  pass('首页第二入口/About真实点击可达，About桌面两列加通栏第三卡/窄屏单列');

  // Real theme control is inherited from Base; screenshots use this build.
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1080 : 844 });
    for (const theme of ['dark', 'light']) {
      if (await page.locator('html').getAttribute('data-theme') !== theme) await page.getByRole('button', { name: '明暗切换' }).click();
      await page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, '页面横向溢出 ' + width);
      const outside = await page.locator('#transfer-app').evaluate((root) => Array.from(root.querySelectorAll('button, input[type="text"], textarea, select, h1, .transfer-panel')).filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.left < 0 || rect.right > innerWidth + 1;
      }).map((el) => el.tagName + ':' + el.className));
      assert.deepEqual(outside, []);
      const path = join(OUTPUT, 'transfer-' + width + '-' + theme + '.png');
      await page.screenshot({ path, fullPage: true, animations: 'disabled' });
      report.screenshots.push(path);
    }
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready(page);
  assert.equal(await page.locator('[data-connection-label]').textContent(), '未连接');
  assert.deepEqual(errors, []);
  pass('桌面/390/320px明暗主题六张截图、无横溢、reduced-motion及无页面异常');
  await context.close();

  const fixtures = await browser.newContext();
  const fixture = await fixtures.newPage();
  await fixture.setContent('<main><span data-connection-label></span><p data-connection-detail></p></main>');
  const source = stripTypeScriptTypes(await readFile('src/lib/transfer/connection-view.ts', 'utf8'));
  const states = await fixture.evaluate(async (moduleSource) => {
    const { renderConnectionState } = await import('data:text/javascript;base64,' + btoa(unescape(encodeURIComponent(moduleSource))));
    return ['disconnected', 'connecting', 'joined', 'partial', 'connected', 'failed', 'full', 'expired'].map((state) => {
      renderConnectionState(document.querySelector('main'), state);
      return { state, label: document.querySelector('[data-connection-label]').textContent, detail: document.querySelector('[data-connection-detail]').textContent };
    });
  }, source);
  assert.equal(new Set(states.map(({ label }) => label)).size, 8);
  assert.match(states.find(({ state }) => state === 'joined').detail, /尚未全部建立/);
  assert.match(states.find(({ state }) => state === 'partial').detail, /仅与部分/);
  assert.match(states.find(({ state }) => state === 'expired').detail, /重新创建/);
  report.stateFixtures = states;
  await fixtures.close();

  const matrix = [
    { name: 'ios-no-picker', ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)', secure: true, picker: false, writable: true, opfs: true, platform: 'iOS' },
    { name: 'android-with-picker', ua: 'Mozilla/5.0 (Linux; Android 16) Chrome/155', secure: true, picker: true, writable: true, opfs: true, platform: 'Android' },
    { name: 'insecure-no-apis', ua: 'fixture', secure: false, picker: true, writable: true, opfs: true, platform: '桌面或其他设备' },
    { name: 'secure-no-apis', ua: 'fixture', secure: true, picker: false, writable: false, opfs: false, platform: '桌面或其他设备' },
  ];
  for (const sample of matrix) {
    const ctx = await browser.newContext({ userAgent: sample.ua });
    await ctx.addInitScript((capability) => {
      Object.defineProperty(window, 'isSecureContext', { value: capability.secure });
      if (capability.picker) window.showSaveFilePicker = () => { throw new Error('unexpected picker'); };
      else delete window.showSaveFilePicker;
      Object.defineProperty(window, 'FileSystemFileHandle', { value: capability.writable ? class { createWritable() { throw new Error('unexpected write'); } } : undefined });
      Object.defineProperty(navigator, 'storage', { value: capability.opfs ? { getDirectory() { throw new Error('unexpected private storage'); } } : {} });
    }, sample);
    const p = await ctx.newPage();
    await fresh(p, baseUrl);
    assert.match(await p.locator('[data-capability="platform"]').textContent(), new RegExp(sample.platform));
    assert.match(await p.locator('[data-capability="picker"]').textContent(), sample.secure && sample.picker ? /检测到保存/ : /未检测到/);
    assert.match(await p.locator('[data-capability="writable"]').textContent(), sample.secure && sample.writable ? /检测到流式/ : /未检测到/);
    assert.match(await p.locator('[data-capability="opfs"]').textContent(), sample.secure && sample.opfs ? /不等于用户已保存/ : /未检测到/);
    await ctx.close();
  }
  pass('隔离夹具覆盖8类连接状态、iOS/Android/安全上下文与独立保存/写流/OPFS能力');
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  report.error = error.stack;
  throw error;
} finally {
  report.finishedAt = new Date().toISOString();
  await writeFile(join(OUTPUT, 'results.json'), JSON.stringify(report, null, 2));
  await browser?.close();
  await new Promise((done) => server.close(done));
}
