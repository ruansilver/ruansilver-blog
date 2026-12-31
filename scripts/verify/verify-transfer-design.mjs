import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import sharp from 'sharp';

// Reuse the production module graph and initialView mounting used by verify-transfer.
// Capture comparable design evidence and verify the responsive shell contract.
const output = resolve('output/playwright/transfer-design');
const dist = resolve('dist');
const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon' };
const hash = (value) => createHash('sha256').update(value).digest('hex');
const viewports = [{ width: 1920, height: 1080 }, { width: 1280, height: 800 }, { width: 390, height: 844 }, { width: 844, height: 390 }];
const fixture = {
  screen: 'chat', roomCode: '001234', selfId: 'self-0001', connection: 'connected',
  members: [
    { id: 'self-0001', name: '阮银', connection: 'connected' },
    { id: 'peer-0002', name: '访客', connection: 'connected' },
    { id: 'peer-0003', name: '访客', connection: 'connected' },
  ],
  messages: [
    { id: 's004-01', senderId: 'peer-0002', senderName: '访客', text: '文字与文件，放在同一个房间。\n这一条与下一条来自同一成员。' },
    { id: 's004-02', senderId: 'peer-0002', senderName: '访客', text: '**保留格式**，包含 `inline code` 和[项目链接](https://ruansilver.com/)。\n\n- 第一项\n- 第二项', translation: { state: 'translated', text: '**Keep formatting** with `inline code` and a [project link](https://ruansilver.com/).\n\n- First item\n- Second item' } },
    { id: 's004-03', senderId: 'self-0001', senderName: '阮银', text: '收到，保留这一段作为本人消息对照。' },
    { id: 's004-04', senderId: 'peer-0003', senderName: '访客', text: '```typescript\nconst roomCode = "001234";\nconst veryLongLine = "' + 'code-line-'.repeat(24) + '";\n```' },
    { id: 's004-05', senderId: 'peer-0003', senderName: '访客', text: '长地址 https://ruansilver.com/transfer/?room=001234&document=' + 'long-document-name-'.repeat(15) },
    { id: 's004-06', senderId: 'peer-0002', senderName: '访客', file: { name: '跨设备设计资料-'.repeat(10) + '最终稿.pdf', size: 12_000_000, progress: 63, phase: 'transferring', direction: 'receive', memberId: 'peer-0002', transferId: 's004-file-active' } },
    { id: 's004-07', senderId: 'self-0001', senderName: '阮银', file: { name: '多接收端资料.zip', size: 24_000_000, progress: 40, phase: 'failed', direction: 'send', receivers: [{ id: 'peer-0002', name: '访客 · 0002', progress: 100, complete: true }, { id: 'peer-0003', name: '访客 · 0003', progress: 40, complete: false }] } },
    { id: 's004-08', senderId: 'peer-0003', senderName: '访客', file: { name: '交付说明.txt', size: 2048, progress: 100, phase: 'delivered', direction: 'receive' } },
  ],
};
fixture.messages.forEach((message, index) => { message.displayedAtMs = Date.parse('2026-11-16T10:30:00+08:00') + index * 1000; });
const report = {
  startedAt: new Date().toISOString(), codeHead: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  fixtureId: 's004-production-initial-view-v1', fixtureSha256: hash(JSON.stringify(fixture)),
  boundary: 'Production lobby and production controller/view initialView. Room membership, network transfer, translations and progress are presentation inputs.',
  inputHashes: {}, screenshots: [], extraSizes: [], pageErrors: [], externalRequests: [], apiRequests: [],
};
for (const path of ['src/styles/global.css', 'src/styles/transfer.css', 'src/layouts/Base.astro', 'src/components/Bg.astro', 'src/pages/transfer.astro', 'src/lib/transfer/transfer-controller.ts', 'src/lib/transfer/transfer-view.ts', 'src/lib/transfer/message-markdown.ts', 'src/lib/transfer/message-scroll.ts', 'src/lib/transfer/composer-notices.ts', 'package-lock.json', 'scripts/verify/verify-transfer-design.mjs', 'dist/transfer/index.html']) {
  report.inputHashes[path] = hash(await readFile(path));
}
const bundle = await build({ stdin: { contents: "export * from './src/lib/transfer/transfer-controller.ts';\nexport * from './src/lib/transfer/transfer-view.ts';", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' });
const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64');
report.moduleSha256 = hash(bundle.outputFiles[0].contents);
const server = createServer(async (request, response) => {
  try {
    let pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    if (pathname.endsWith('/')) pathname += 'index.html';
    const file = resolve(dist, '.' + pathname);
    if (relative(dist, file).startsWith('..')) throw new Error('outside dist');
    const body = await readFile(file);
    response.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' });
    response.end(body);
  } catch (error) {
    (report.missingFiles ??= []).push({ pathname: request.url, code: error.code });
    response.writeHead(404); response.end();
  }
});
let browser;

const innerWidthFor = page => page.viewportSize().width;
async function loadView(page, baseUrl, screen) {
  await page.goto(baseUrl + '/transfer/', { waitUntil: 'load' });
  await page.waitForFunction(() => document.getElementById('transfer-app')?.dataset.controllerReady === 'true');
  if (screen === 'chat') {
    await page.evaluate(async ({ moduleUrl, fixture }) => {
      document.dispatchEvent(new Event('astro:before-swap'));
      window.__designModule = await import(moduleUrl);
      window.__designCleanup = window.__designModule.mountTransferPage(document.getElementById('transfer-app'), fixture);
      document.dispatchEvent(new Event('astro:page-load'));
      document.querySelector('[data-message-stream]').scrollTop = 0;
      const rows = document.querySelectorAll('#transfer-app .transfer-message');
      await Promise.all([...rows].flatMap(row => row.getAnimations()).map(animation => animation.finished.catch(() => {})));
    }, { moduleUrl, fixture });
    assert.equal(await page.locator('[data-message-id]').count(), fixture.messages.length);
    assert.equal(await page.locator('[data-translation-original]').count(), 1);
    assert.equal(await page.locator('pre code').count(), 1);
    assert.equal(await page.locator('[data-file-content]').count(), 3);
    const groups = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-message-id]')];
      const box = element => element.getBoundingClientRect();
      const first = rows[0], second = rows[1], own = rows[2];
      return { first: first.dataset.groupStart, second: second.dataset.groupStart,
        withinGap: box(second).top - box(first).bottom, groupGap: box(own).top - box(second).bottom,
        avatar: box(first.querySelector('.transfer-message-avatar')).width,
        hiddenOwnName: own.querySelector('.transfer-sender').hidden, hiddenOwnAvatar: own.querySelector('.transfer-message-avatar').hidden,
        codeHead: box(document.querySelector('.transfer-code-head')).height,
        contentWidths: rows.map(row => { const style = getComputedStyle(row), inner = row.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          const body = row.querySelector(':scope > .transfer-message-text') ?? row.querySelector('[data-file-content]');
          return { inner, width: box(body).width }; }) };
    });
    assert.equal(groups.first, 'true'); assert.equal(groups.second, 'false');
    assert.equal(groups.withinGap, 4); assert.equal(groups.groupGap, innerWidthFor(page) <= 640 ? 20 : 24);
    assert.equal(groups.avatar, innerWidthFor(page) <= 640 ? 24 : 28);
    assert.equal(groups.hiddenOwnName, true); assert.equal(groups.hiddenOwnAvatar, true); assert.equal(groups.codeHead, 45);
    const maxFraction = innerWidthFor(page) <= 640 ? .85 : .78;
    assert.ok(groups.contentWidths.every(item => item.width <= item.inner * maxFraction + 1));
    (report.messageGroups ??= []).push({ viewport: page.viewportSize(), ...groups });
  }
  // Base applies its preloaded font stylesheet after window.load.
  await page.waitForFunction(() => [...document.querySelectorAll('link')].some((link) => link.href.startsWith('https://fonts.googleapis.com/') && link.rel === 'stylesheet' && link.sheet));
  const fonts = await page.evaluate(async () => {
    const requests = [['Big Shoulders Display', '700', 'TRANSFER'], ['Noto Sans SC', '400', '房间文字'], ['IBM Plex Mono', '400', '001234'], ['Noto Serif SC', '600', '把文字和文件']];
    const loaded = [];
    for (const [family, weight, sample] of requests) {
      const faces = await document.fonts.load(`${weight} 16px "${family}"`, sample);
      loaded.push({ family, faces: faces.length, loaded: faces.every((face) => face.status === 'loaded') });
    }
    await document.fonts.ready;
    return { status: document.fonts.status, loaded, stylesheet: [...document.querySelectorAll('link')].filter((link) => link.href.startsWith('https://fonts.googleapis.com/')).map((link) => ({ href: link.href, rel: link.rel, applied: Boolean(link.sheet) })) };
  });
  assert.equal(fonts.status, 'loaded');
  assert.ok(fonts.loaded.every((font) => font.faces > 0 && font.loaded), JSON.stringify(fonts));
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  return fonts;
}

function assertShell(observation) {
  const { viewport, chat, inputRow, message, nav, coarse } = observation;
  assert.ok(observation.focusContrast >= 3);
  assert.ok(observation.graphicsContrast.every((sample) => sample.ratio >= 3), JSON.stringify(observation.graphicsContrast));
  assert.match(observation.viewportMeta, /viewport-fit=cover/);
  assert.match(observation.viewportMeta, /interactive-widget=resizes-content/);
  if (coarse) {
    assert.equal(observation.visibleOrbs, 2);
    assert.ok(observation.navControls.every((control) => control.width >= 44 && control.height >= 44));
  }
  if (!chat) {
    assert.ok(observation.lobby.width <= (viewport.height < 520 && viewport.width > viewport.height && viewport.width >= 560 ? 760 : 440) && observation.lobby.left >= 16);
    assert.equal(observation.volVisible, true);
    return;
  }
  assert.equal(observation.volVisible, false);
  assert.ok(inputRow.bottom <= viewport.height);
  assert.equal(observation.send.disabled, true);
  assert.equal(observation.send.width, 44);
  assert.equal(observation.send.height, 44);
  assert.equal(observation.attachmentInputs, 3);
  assert.equal(observation.input.height, 44);
  assert.equal(observation.composerRadius, viewport.width <= 640 ? '22px' : '24px');
  const shortLandscape = viewport.height <= 500 && viewport.width > viewport.height;
  const limit = viewport.width > 1100 ? 760 : 680;
  if (shortLandscape && observation.latest.visible) {
    // The history view reserves a separate column for "latest". Both rows
    // must fill and center in their own columns until that column closes.
    const { stream, composer, latest } = observation;
    assert.ok(stream.right <= latest.left && latest.bottom <= composer.top);
    assert.ok(latest.width >= 44 && latest.height >= 44);
    for (const [row, parent] of [[message, stream], [inputRow, composer]]) {
      assert.ok(Math.abs(row.width - Math.min(limit, parent.clientWidth)) < 1);
      assert.ok(Math.abs(row.left - parent.left - (parent.clientWidth - row.width) / 2) < 1);
    }
  } else {
    assert.ok(Math.abs(inputRow.left - message.left) < 1, JSON.stringify({ inputRow, message }));
    assert.ok(Math.abs(inputRow.width - message.width) < 1, JSON.stringify({ inputRow, message }));
  }
  assert.ok(message.width <= limit + 1);
  if (viewport.width <= 640) {
    assert.equal(chat.left, 0);
    assert.equal(chat.width, viewport.width);
    assert.equal(observation.chatBorder, '0px');
    assert.equal(observation.chatRadius, '0px');
    assert.ok(Math.abs(chat.top - nav.bottom) < 1);
  } else {
    assert.ok(Math.abs(chat.width - viewport.width * .84) < 1);
    const gap = shortLandscape ? 4 : 16;
    assert.ok(Math.abs(chat.top - nav.bottom - gap) < 1);
  }
}

async function observe(page) {
  return page.evaluate(() => {
    const root = document.getElementById('transfer-app');
    const box = (selector) => {
      const element = document.querySelector(selector);
      return element ? { ...element.getBoundingClientRect().toJSON(), clientWidth: element.clientWidth, visible: element.checkVisibility(), font: getComputedStyle(element).font, cursor: getComputedStyle(element).cursor } : null;
    };
    const style = getComputedStyle(root);
    const tokens = Object.fromEntries(['--bg', '--ink', '--teal', '--yellow', '--rule', '--soft', '--sans', '--serif', '--disp', '--mono', '--transfer-muted', '--transfer-surface', '--transfer-surface-2', '--transfer-border', '--transfer-accent', '--transfer-on-primary', '--transfer-danger', '--transfer-warn', '--transfer-column-width', '--transfer-nav-overlap'].map((key) => [key, style.getPropertyValue(key).trim()]));
    const controls = [...root.querySelectorAll('button,input,textarea,select,summary')].filter((element) => element.checkVisibility()).map((element) => {
      const rect = element.getBoundingClientRect();
      return { tagName: element.tagName.toLowerCase(), type: element.getAttribute('type'),
        label: element.getAttribute('aria-label') ?? element.textContent.trim().slice(0, 32), width: rect.width, height: rect.height, fontSize: getComputedStyle(element).fontSize };
    });
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    function rgba(value) { context.clearRect(0, 0, 1, 1); context.fillStyle = value; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data]; }
    function over(front, back) { const alpha = front[3] / 255; return [0, 1, 2].map((i) => front[i] * alpha + back[i] * (1 - alpha)).concat(255); }
    function background(element) { return element ? over(rgba(getComputedStyle(element).backgroundColor), background(element.parentElement)) : rgba(style.getPropertyValue('--bg')); }
    function luminance(rgb) { return rgb.slice(0, 3).map((n) => { const v = n / 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0); }
    function contrastRatio(color, bg) {
      const a = luminance(bg), b = luminance(over(rgba(color), bg));
      return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
    }
    const contrast = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const element = walker.currentNode.parentElement;
      const text = walker.currentNode.textContent.trim();
      if (!text || !element.checkVisibility()) continue;
      const bg = background(element), fg = over(rgba(getComputedStyle(element).color), bg);
      const a = luminance(bg), b = luminance(fg);
      contrast.push({ text: text.slice(0, 35), ratio: (Math.max(a, b) + .05) / (Math.min(a, b) + .05) });
    }
    return { theme: document.documentElement.dataset.theme, screen: root.dataset.screen, viewport: { width: innerWidth, height: innerHeight }, tokens,
      nav: box('.nav'), lobby: box('.transfer-lobby'), chat: box('.transfer-chat'), header: box('.transfer-chat-bar'), stream: box('[data-message-stream]'), latest: box('[data-action=latest]'), input: box('textarea'), message: box('.transfer-message'), inputRow: box('.transfer-input-row'), composer: box('.transfer-composer'), title: box('.transfer-lobby h1'), subtitle: box('.transfer-lobby header p'),
      documentWidth: document.documentElement.scrollWidth, documentHeight: document.documentElement.scrollHeight,
      viewportMeta: document.querySelector('meta[name=viewport]').content, orbCount: document.querySelectorAll('.orb').length, visibleOrbs: [...document.querySelectorAll('.orb')].filter((element) => element.checkVisibility()).length,
      navControls: [...document.querySelectorAll('.nav .icon-btn,.nav .mark,.navlinks a')].filter((element) => element.checkVisibility()).map((element) => ({ label: element.getAttribute('aria-label'), ...element.getBoundingClientRect().toJSON() })),
      coarse: matchMedia('(pointer:coarse)').matches,
      volVisible: document.querySelector('.corner').checkVisibility(),
      send: root.querySelector('[data-action="send"]') ? { disabled: root.querySelector('[data-action="send"]').disabled,
        ...root.querySelector('[data-action="send"]').getBoundingClientRect().toJSON() } : null,
      attachmentInputs: root.querySelectorAll('[data-file-input]').length,
      composerRadius: root.querySelector('.transfer-compose-field') ? getComputedStyle(root.querySelector('.transfer-compose-field')).borderRadius : null,
      chatBorder: root.querySelector('.transfer-chat') ? getComputedStyle(root.querySelector('.transfer-chat')).borderLeftWidth : null,
      chatRadius: root.querySelector('.transfer-chat') ? getComputedStyle(root.querySelector('.transfer-chat')).borderRadius : null,
      graphicsContrast: [...document.querySelectorAll('.transfer-dot,.nav .mb-i')].filter((element) => element.checkVisibility()).map((element) => ({
        className: element.className, ratio: contrastRatio(getComputedStyle(element).backgroundColor, background(element.parentElement)) })),
      focusContrast: contrastRatio(style.getPropertyValue('--transfer-accent'), background(root.querySelector('textarea') ?? root.querySelector('input'))),
      controls, textContrastMinimum: Math.min(...contrast.map((entry) => entry.ratio)), contrastFailures: contrast.filter((entry) => entry.ratio < 4.5),
      under44px: controls.filter((control) => control.width < 44 || control.height < 44),
      codeOverflowsLocally: [...root.querySelectorAll('pre')].map((element) => ({ clientWidth: element.clientWidth, scrollWidth: element.scrollWidth })),
    };
  });
}

try {
  await mkdir(output, { recursive: true });
  await writeFile(join(output, 'fixture.json'), JSON.stringify(fixture, null, 2));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ channel: 'chrome', headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] });
  report.browser = browser.version();
  for (const viewport of viewports) {
    for (const theme of ['dark', 'light']) {
      const context = await browser.newContext({ viewport, deviceScaleFactor: 1, locale: 'zh-CN', timezoneId: 'Asia/Singapore', hasTouch: viewport.width <= 844 });
      context.setDefaultTimeout(30_000);
      await context.addInitScript((theme) => localStorage.setItem('rs-theme', theme), theme);
      await context.route('**/api/transfer/**', (route) => {
        report.apiRequests.push({ method: route.request().method(), pathname: new URL(route.request().url()).pathname });
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ revision: 0, available: false }) });
      });
      const page = await context.newPage();
      page.on('pageerror', (error) => report.pageErrors.push(error.message));
      page.on('websocket', (socket) => report.apiRequests.push({ method: 'WS', pathname: socket.url() }));
      page.on('request', (request) => {
        if (request.url().startsWith('http') && !request.url().startsWith(baseUrl)) report.externalRequests.push({ method: request.method(), url: request.url() });
      });
      for (const screen of ['lobby', 'chat']) {
        const fonts = await loadView(page, baseUrl, screen);
        await page.screenshot({ path: join(output, `${viewport.width}x${viewport.height}-${theme}-${screen}.png`), fullPage: false, animations: 'disabled', caret: 'hide' });
        const path = `${viewport.width}x${viewport.height}-${theme}-${screen}.png`;
        const bytes = await readFile(join(output, path));
        const metadata = await sharp(bytes).metadata();
        assert.equal(metadata.width, viewport.width);
        assert.equal(metadata.height, viewport.height);
        const observation = await observe(page);
        assert.equal(observation.theme, theme);
        assert.equal(observation.screen, screen);
        assertShell(observation);
        if (screen === 'chat' && viewport.height <= 500 && viewport.width > viewport.height) {
          assert.ok(observation.latest.visible);
          await page.locator('[data-action=latest]').tap();
          await page.locator('[data-action=latest]').waitFor({ state: 'hidden' });
          const following = await observe(page);
          assert.equal(following.latest.visible, false);
          assertShell(following);
          observation.following = { stream: following.stream, inputRow: following.inputRow, message: following.message };
        }
        if (observation.coarse) {
          const touchTargets = observation.controls.filter((control) => !(control.tagName === 'input' && control.type === 'file'));
          assert.ok(touchTargets.every((control) => control.width >= 44 && control.height >= 44),
            JSON.stringify(touchTargets.filter((control) => control.width < 44 || control.height < 44)));
        }
        assert.ok(observation.documentWidth <= viewport.width, JSON.stringify(observation));
        assert.equal(observation.contrastFailures.length, 0, JSON.stringify(observation.contrastFailures));
        report.screenshots.push({ path, sha256: hash(bytes), bytes: bytes.length, capturedAt: new Date().toISOString(), codeHead: report.codeHead, fixtureId: screen === 'lobby' ? 'production-lobby' : report.fixtureId, fixtureSha256: screen === 'chat' ? report.fixtureSha256 : null, fonts, ...observation });
      }
      const target = page.locator('.transfer-message-text').first();
      await target.scrollIntoViewIfNeeded();
      await target.hover();
      assert.equal(await target.evaluate((element) => getComputedStyle(element).cursor), 'text');
      assert.equal(await page.locator('#cursor').evaluate((element) => getComputedStyle(element).visibility), 'hidden');
      await page.getByRole('button', { name: '明暗切换' }).hover();
      assert.equal(await page.locator('#cursor').evaluate((element) => getComputedStyle(element).visibility), 'visible');
      await page.getByLabel('输入消息', { exact: true }).focus();
      await page.keyboard.press('Shift+Tab');
      report.screenshots.at(-1).keyboardFocus = await page.locator(':focus').evaluate((element) => ({ label: element.getAttribute('aria-label'), outlineStyle: getComputedStyle(element).outlineStyle, outlineWidth: getComputedStyle(element).outlineWidth }));
      assert.equal(report.screenshots.at(-1).keyboardFocus.outlineWidth, '2px');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      report.screenshots.at(-1).reducedMotion = await page.locator('.transfer-chat').evaluate((element) => ({ transition: getComputedStyle(element).transitionDuration, animation: getComputedStyle(element).animationName }));
      assert.equal(report.screenshots.at(-1).reducedMotion.transition, '0s');
      console.log(`PASS matrix ${viewport.width}x${viewport.height} ${theme}`);
      await page.evaluate(() => window.__designCleanup());
      assert.equal(await page.locator('#transfer-app').getAttribute('style'), '');
      assert.equal(await page.locator('.orb').evaluateAll((elements) => elements.filter((element) => element.checkVisibility()).length), 10);
      assert.equal(await page.locator('.nav .mark').evaluate((element) => element.getBoundingClientRect().height), viewport.width <= 844 ? 44 : 34);
      assert.equal(await page.locator('.nav .mark-av').evaluate((element) => element.getBoundingClientRect().height), 34);
      if (viewport.width <= 844) {
        assert.notEqual(await page.locator('.nav .tools').evaluate((element) => getComputedStyle(element).gap), '4px');
      }
      await context.close();
    }
  }
  const syntaxContext = await browser.newContext({ viewport: { width: 320, height: 844 }, hasTouch: true });
  await syntaxContext.route('**/api/transfer/**', route => route.fulfill({ contentType: 'application/json', body: '{"revision":0,"available":false}' }));
  const syntaxPage = await syntaxContext.newPage();
  syntaxPage.on('pageerror', error => report.pageErrors.push(error.message));
  await loadView(syntaxPage, baseUrl, 'chat');
  report.syntaxThemes = [];
  for (const theme of ['dark', 'light']) {
    await syntaxPage.evaluate(async ({ theme, fixture }) => {
      document.documentElement.dataset.theme = theme;
      const chat = structuredClone(fixture);
      chat.messages = [{ id: 'syntax', senderId: 'peer-0002', senderName: '访客', text: '用于代码前的段落。\n\n```js\n// TODO 注释\nfunction read() { return "文字" + 42; }\n```' },
        { id: 'unknown-language', senderId: 'self-0001', senderName: '阮银', text: '```' + 'unknown-language-'.repeat(20) + '\n纯文本\n```' },
        { id: 'system-line', senderId: 'peer-0002', senderName: '访客', system: 'joined', displayedAtMs: 1700000000000 }];
      window.__designModule.renderMessages(document.getElementById('transfer-app'), chat);
      document.querySelector('[data-message-stream]').scrollTop = 0;
      const rows = document.querySelectorAll('#transfer-app .transfer-message');
      await Promise.all([...rows].flatMap(row => row.getAnimations()).map(animation => animation.finished.catch(() => {})));
    }, { theme, fixture });
    const observation = await observe(syntaxPage);
    assert.equal(observation.contrastFailures.length, 0, JSON.stringify(observation.contrastFailures));
    const syntax = await syntaxPage.locator('[data-message-stream]').evaluate(stream => ({
      classes: [...new Set([...stream.querySelectorAll('code span')].map(node => node.className))].sort(),
      headers: [...stream.querySelectorAll('.transfer-code-head')].map(node => ({ height: node.getBoundingClientRect().height,
        width: node.getBoundingClientRect().width, clipped: node.querySelector('.transfer-code-language').scrollWidth > node.querySelector('.transfer-code-language').clientWidth, overflow: getComputedStyle(node.querySelector('.transfer-code-language')).overflow,
        labelLength: node.querySelector('.transfer-code-language').textContent.length })),
      overflow: stream.scrollWidth > stream.clientWidth,
      paragraphCount: stream.querySelectorAll('.transfer-message-text p').length,
      paragraphsHaveNoBorder: [...stream.querySelectorAll('.transfer-message-text p')].every(node => getComputedStyle(node).borderTopWidth === '0px'),
      systemFontSize: getComputedStyle(stream.querySelector('.transfer-system-message')).fontSize,
    }));
    assert.deepEqual(syntax.classes, ['transfer-syntax-comment', 'transfer-syntax-function', 'transfer-syntax-keyword', 'transfer-syntax-number', 'transfer-syntax-string']);
    assert.ok(syntax.headers.every(head => head.height === 45)); assert.equal(syntax.headers[1].clipped, true);
    assert.equal(syntax.headers[1].overflow, 'hidden'); assert.equal(syntax.overflow, false); assert.ok(syntax.paragraphCount > 0); assert.equal(syntax.paragraphsHaveNoBorder, true);
    assert.equal(syntax.systemFontSize, '12px');
    report.syntaxThemes.push({ theme, ...syntax, textContrastMinimum: observation.textContrastMinimum });
    await syntaxPage.screenshot({ path: join(output, `320-syntax-${theme}.png`), animations: 'disabled' });
  }
  await syntaxContext.close();
  const context = await browser.newContext({ hasTouch: true });
  await context.route('**/api/transfer/**', (route) => route.fulfill({ contentType: 'application/json', body: '{"revision":0,"available":false}' }));
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  page.on('websocket', (socket) => report.apiRequests.push({ method: 'WS', pathname: socket.url() }));
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/transfer/')) report.apiRequests.push({ method: request.method(), pathname: url.pathname });
    if (request.url().startsWith('http') && !request.url().startsWith(baseUrl)) report.externalRequests.push({ method: request.method(), url: request.url() });
  });
  for (const width of [320, 360, 390, 640, 641, 768, 800, 801, 860, 861, 1100, 1101, 2560]) {
    await page.setViewportSize({ width, height: 900 });
    await loadView(page, baseUrl, 'chat');
    const observation = await observe(page);
    assertShell(observation);
    if (observation.coarse) {
      const touchTargets = observation.controls.filter((control) => !(control.tagName === 'input' && control.type === 'file'));
      assert.ok(touchTargets.every((control) => control.width >= 44 && control.height >= 44),
        JSON.stringify(touchTargets.filter((control) => control.width < 44 || control.height < 44)));
    }
    assert.ok(observation.documentWidth <= width);
    assert.ok(observation.input.bottom <= 900);
    report.extraSizes.push(observation);
    console.log(`PASS shell ${width}px`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await loadView(page, baseUrl, 'chat');
  await page.evaluate(() => window.__designCleanup());
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => document.getElementById('transfer-app')?.dataset.controllerReady === 'true');
  const navigationTheme = await page.locator('html').getAttribute('data-theme');
  // Use production lobby navigation to exercise its automatic lifecycle cleanup.
  report.navigation = [];
  for (const path of ['/blog/', '/transfer/']) {
    await page.evaluate((path) => {
      const link = document.createElement('a');
      link.href = path;
      document.body.append(link);
      link.click();
    }, path);
    await page.waitForURL(baseUrl + path);
    await page.waitForFunction((path) => location.pathname === path && (path !== '/transfer/' || document.getElementById('transfer-app')?.dataset.controllerReady === 'true'), path);
    const state = await page.evaluate(() => ({ path: location.pathname, viewport: document.querySelector('meta[name=viewport]').content,
      cursor: getComputedStyle(document.getElementById('cursor')).visibility,
      nav: document.querySelector('.nav').checkVisibility(), vol: document.querySelector('.corner').checkVisibility(),
      orbs: [...document.querySelectorAll('.orb')].filter((element) => element.checkVisibility()).length,
      footer: document.querySelector('.foot').checkVisibility(), theme: document.documentElement.dataset.theme }));
    assert.equal(state.nav, true);
    assert.equal(state.vol, true);
    assert.equal(state.footer, true);
    assert.equal(state.cursor, 'visible');
    assert.equal(state.orbs, path === '/blog/' ? 10 : 2);
    assert.equal(state.theme, navigationTheme);
    if (path === '/blog/') assert.equal(state.viewport, 'width=device-width, initial-scale=1');
    else assert.match(state.viewport, /viewport-fit=cover/);
    report.navigation.push(state);
  }
  await context.close();
  assert.equal(report.screenshots.length, 16);
  assert.deepEqual(report.pageErrors, []);
  assert.ok(report.apiRequests.every((request) => request.method === 'GET' && request.pathname === '/api/transfer/translation'));
  assert.ok(report.externalRequests.every((request) => request.method === 'GET' && ['fonts.googleapis.com', 'fonts.gstatic.com'].includes(new URL(request.url).hostname)));
  report.status = 'passed';
  console.log('PASS — 16 Transfer screenshots, loaded fonts, SHA, tokens, contrast, responsive shell and thirteen extra widths');
} catch (error) {
  report.status = 'failed';
  report.error = error.stack;
  throw error;
} finally {
  await browser?.close();
  if (server.listening) await new Promise((done) => server.close(done));
  report.finishedAt = new Date().toISOString();
  report.cleanup = { browserClosed: !browser?.isConnected(), serverClosed: !server.listening };
  await writeFile(join(output, 'results.json'), JSON.stringify(report, null, 2));
}
