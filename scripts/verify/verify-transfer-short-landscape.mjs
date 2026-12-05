import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// Focused isolated UI regression. This is a system-Chrome coarse-pointer
// viewport, not an Android device or a real room/transport acceptance test.
const out = resolve(process.argv[2] || 'output/transfer-short-landscape-' + Date.now());
const dist = resolve('dist');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.ico': 'image/x-icon' };
const report = { startedAt: new Date().toISOString(), node: process.version,
  boundary: 'Isolated current controller/view fixture with built site CSS; system Chrome mobile/coarse emulation, trusted browser taps and wheel history setup. No Android hardware, IME or RTC assertion.',
  cases: [], compactCases: [], assets: {}, cleanup: {} };
await mkdir(out, { recursive: true });
report.sourceCssSha256 = hash(await readFile('src/styles/transfer.css'));
const bundle = await build({ stdin: { contents: `export * from './src/lib/transfer/transfer-controller.ts';
export * from './src/lib/transfer/transfer-view.ts';
export * from './src/lib/transfer/message-scroll.ts';
export * from './src/lib/transfer/composer-notices.ts';`, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'esm', platform: 'browser', metafile: true });
report.controllerSha256 = hash(bundle.outputFiles[0].contents);
report.inputs = await Promise.all(Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<')).map(async file => ({ file, sha256: hash(await readFile(file)) })));
const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64');
const server = createServer(async (request, response) => {
  try {
    let pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    if (pathname.endsWith('/')) pathname += 'index.html';
    const file = resolve(dist, '.' + pathname);
    if (relative(dist, file).startsWith('..')) throw Error('outside dist');
    const body = await readFile(file);
    report.assets[relative(dist, file)] = { sizeBytes: body.length, sha256: hash(body) };
    response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' }); response.end(body);
  } catch { response.writeHead(404); response.end(); }
});
let browser;
const targetId = 'short-screen-history-receipt';
const recipient = (number, readStatus) => ({ memberId: 'peer-' + number, rtcGeneration: 'short-screen-generation',
  peerConnectionId: number, label: '接收成员 ' + number, status: 'confirmed', readStatus, textReadSupported: true });
const target = { id: targetId, senderId: 'self', senderName: '我', text: '历史消息的回执在短横屏仍应完整可点。', displayedAtMs: 1790000000000,
  textReceipt: { id: targetId, sequence: 1, text: 'short screen receipt', recipients: [recipient(1, 'read'), recipient(2, 'unread')] } };
const messages = Array.from({ length: 24 }, (_, index) => ({ id: 'short-history-' + index, senderId: 'peer-1', senderName: '接收成员 1',
  text: '历史消息 ' + index + '\n保留原阅读位置、草稿与错误提示，不跳到其他消息替代原控件。', displayedAtMs: 1790000000000 + index * 1000 }));
messages.splice(12, 0, target);
const fixture = { screen: 'chat', roomCode: '123456', selfId: 'self', connection: 'connected',
  members: [{ id: 'self', name: '我', connection: 'connected' }, { id: 'peer-1', name: '接收成员 1', connection: 'connected' },
    { id: 'peer-2', name: '接收成员 2', connection: 'connected' }], messages };
const readGeometry = () => {
  const root = document.querySelector('#transfer-app'), stream = root.querySelector('[data-message-stream]');
  const trigger = root.querySelector('[data-message-id="short-screen-history-receipt"] [data-receipt-trigger]');
  const rectangle = element => element && Object.fromEntries(['x', 'y', 'top', 'bottom', 'left', 'right', 'width', 'height'].map(key => [key, element.getBoundingClientRect()[key]]));
  const control = element => {
    if (!element || !element.checkVisibility()) return null;
    const rect = element.getBoundingClientRect(), x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    return { action: element.dataset.action ?? element.dataset.language ?? element.tagName, ...rectangle(element),
      fits: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
      hit: element.contains(document.elementFromPoint(x, y)), disabled: !!element.disabled,
      hitStack: document.elementsFromPoint(x, y).slice(0, 4).map(e => e.className || e.tagName) };
  };
  const bounds = stream.getBoundingClientRect(), t = trigger.getBoundingClientRect(), style = getComputedStyle(stream);
  return { viewport: { width: innerWidth, height: innerHeight, coarse: matchMedia('(pointer:coarse)').matches },
    theme: document.documentElement.dataset.theme, chat: rectangle(root.querySelector('.transfer-chat')),
    nav: rectangle(document.querySelector('.nav')), timeline: rectangle(root.querySelector('.transfer-timeline')),
    stream: { ...rectangle(stream), clientHeight: stream.clientHeight, paddingTop: parseFloat(style.paddingTop), paddingBottom: parseFloat(style.paddingBottom),
      scrollTop: stream.scrollTop, scrollHeight: stream.scrollHeight },
    composer: rectangle(root.querySelector('.transfer-composer')),
    context: { ...rectangle(root.querySelector('.transfer-compose-context')), clientHeight: root.querySelector('.transfer-compose-context').clientHeight,
      scrollHeight: root.querySelector('.transfer-compose-context').scrollHeight },
    latest: control(root.querySelector('[data-action=latest]')), latestHidden: root.querySelector('[data-action=latest]').hidden,
    receipt: { ...control(trigger), insideStream: t.left >= bounds.left && t.right <= bounds.right && t.top >= bounds.top && t.bottom <= bounds.bottom },
    header: [...root.querySelectorAll('.transfer-chat-bar button')].map(control).filter(Boolean),
    input: control(root.querySelector('textarea')), send: control(root.querySelector('[data-action=send]')),
    draft: root.querySelector('textarea').value, retained: { row: window.__shortRetained.row === trigger.closest('[data-message-id]'),
      trigger: window.__shortRetained.trigger === trigger },
  };
};
const assertControl = (value, label) => assert.ok(value && value.fits && value.hit && value.width >= 43.5 && value.height >= 43.5, label + ': ' + JSON.stringify(value));
const overlaps = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5
  && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
try {
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const base = 'http://127.0.0.1:' + server.address().port; report.port = server.address().port;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  report.browser = browser.version();
  for (const viewport of [{ width: 780, height: 276 }, { width: 640, height: 320 }]) for (const theme of ['dark', 'light']) {
    const item = { viewport, theme, passed: false }, context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });
    report.cases.push(item);
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(10000);
    await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    await context.route('**/api/transfer/translation', route => route.fulfill({ json: { revision: 0, available: false } }));
    try {
      await page.goto(base + '/transfer/', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.controllerReady === 'true');
      await page.evaluate(async ({ moduleUrl, fixture, theme }) => {
        document.dispatchEvent(new Event('astro:before-swap'));
        document.documentElement.dataset.theme = theme;
        const module = window.__shortModule = await import(moduleUrl), root = document.querySelector('#transfer-app');
        window.__shortCleanup = module.mountTransferPage(root, fixture);
        document.dispatchEvent(new Event('astro:page-load'));
        window.__shortRetained = { row: root.querySelector('[data-message-id="short-screen-history-receipt"]'), trigger: root.querySelector('[data-message-id="short-screen-history-receipt"] [data-receipt-trigger]') };
        window.__shortClicks = [];
        root.addEventListener('click', event => {
          const trigger = event.target.closest('[data-receipt-trigger],[data-action=latest]');
          if (trigger) window.__shortClicks.push({ target: trigger.hasAttribute('data-receipt-trigger') ? 'receipt' : 'latest', trusted: event.isTrusted });
        }, true);
        await document.fonts.ready;
        await Promise.all([...root.querySelectorAll('[data-message-id]')].flatMap(row => row.getAnimations()).map(a => a.finished));
      }, { moduleUrl, fixture, theme });
      await page.getByLabel('输入消息', { exact: true }).fill('短横屏保留的草稿');
      await page.evaluate(() => {
        const root = document.querySelector('#transfer-app');
        window.__shortNotices = window.__shortModule.createComposerNotices(root);
        window.__shortNotices.set('turn', '中继暂时不可用。中继连接已暂停，经中继传输的文件可能中断，直连传输可继续。', 'error');
        window.__shortRetained.trigger.scrollIntoView({ block: 'center', behavior: 'instant' });
      });
      const stream = page.locator('[data-message-stream]');
      await stream.hover(); await page.mouse.wheel(0, -20);
      await page.waitForFunction(() => !document.querySelector('[data-action=latest]').hidden);
      await page.setViewportSize(viewport);
      await page.waitForFunction(({ width, height }) => innerWidth === width && innerHeight === height, viewport);
      await page.evaluate(async () => {
        const root = document.querySelector('#transfer-app');
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        window.__shortRetained.trigger.scrollIntoView({ block: 'center', behavior: 'instant' });
        window.__shortModule.markMessageScrollGesture(root); window.__shortModule.recordMessageScroll(root);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      item.before = await page.evaluate(readGeometry);
      item.screenshot = theme + '-' + viewport.width + 'x' + viewport.height + '-history.png';
      await page.screenshot({ path: join(out, item.screenshot) });
      assert.equal(item.before.viewport.coarse, true); assert.equal(item.before.latestHidden, false);
      assert.equal(item.before.draft, '短横屏保留的草稿'); assert.ok(Object.values(item.before.retained).every(Boolean));
      assert.ok(item.before.stream.clientHeight - item.before.stream.paddingTop - item.before.stream.paddingBottom >= 44,
        'Message content area must fit the complete 44px receipt: ' + JSON.stringify(item.before.stream));
      assert.ok(item.before.receipt.insideStream, 'Original receipt must fit within its scroll container');
      assertControl(item.before.receipt, 'historical receipt'); assertControl(item.before.latest, 'latest');
      assertControl(item.before.input, 'composer input'); assertControl(item.before.send, 'send');
      for (const control of item.before.header) assertControl(control, 'header ' + control.action);
      assert.equal(overlaps(item.before.latest, item.before.stream), false, 'Latest must not occupy the readable message area');
      assert.equal(overlaps(item.before.latest, item.before.composer), false, 'Latest must not cover the composer');
      assert.ok(item.before.context.clientHeight > 0, 'Error context remains scrollable above the composer');
      assert.ok(item.before.timeline.bottom <= item.before.composer.top + 1);
      await page.locator('[data-message-id="' + targetId + '"] [data-receipt-trigger]').tap();
      await page.waitForFunction(() => document.querySelector('[data-message-id="short-screen-history-receipt"] [data-receipt-details]').matches(':popover-open'));
      item.open = await page.evaluate(() => {
        const e = document.querySelector('[data-message-id="short-screen-history-receipt"] [data-receipt-details]'), r = e.getBoundingClientRect();
        return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, fits: r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight };
      });
      assert.ok(item.open.fits, JSON.stringify(item.open));
      item.openScreenshot = theme + '-' + viewport.width + 'x' + viewport.height + '-receipt.png';
      await page.screenshot({ path: join(out, item.openScreenshot) });
      await page.locator('[data-message-id="' + targetId + '"] [data-receipt-trigger]').tap();
      await page.waitForFunction(() => !document.querySelector('[data-receipt-details]').matches(':popover-open'));
      item.afterReceipt = await page.evaluate(readGeometry);
      assert.ok(Math.abs(item.afterReceipt.stream.scrollTop - item.before.stream.scrollTop) <= 1,
        'Opening and closing the original receipt preserves its historical reading position');
      await page.locator('[data-action=latest]').tap();
      await page.waitForFunction(() => { const stream = document.querySelector('[data-message-stream]'); return document.querySelector('[data-action=latest]').hidden && stream.scrollHeight - stream.scrollTop - stream.clientHeight < 2; });
      item.following = await page.evaluate(readGeometry);
      assert.ok(Math.abs(item.following.stream.width - item.following.timeline.width) <= 1,
        'Hidden latest button gives its column back to the message stream');
      assert.equal(await page.getByLabel('输入消息', { exact: true }).inputValue(), '短横屏保留的草稿');
      item.clicks = await page.evaluate(() => window.__shortClicks);
      assert.deepEqual(item.clicks, [{ target: 'receipt', trusted: true }, { target: 'receipt', trusted: true }, { target: 'latest', trusted: true }]);
      assert.deepEqual(errors, []); item.passed = true;
    } catch (error) { item.failure = { message: error.message, stack: error.stack }; console.error(theme, viewport, error.message); }
    finally { await page.evaluate(() => window.__shortCleanup?.()).catch(() => {}); await context.close(); item.contextClosed = true; }
  }
  // These are controlled VisualViewport values around the real Android sample,
  // not an emulated keyboard. Keeping the layout viewport larger reproduces
  // Android's separate visual height/offset instead of changing CSS media queries.
  for (const layout of [
    { viewport: { width: 1040, height: 396 }, normalHeight: 276 },
    { viewport: { width: 390, height: 844 }, normalHeight: 844 },
  ]) for (const visual of [{ height: 49.333332, top: 40.444443 }, { height: 120, top: 20 }]) for (const theme of ['dark', 'light']) {
    const item = { layout, visual, theme, passed: false };
    report.compactCases.push(item);
    const context = await browser.newContext({ viewport: layout.viewport, hasTouch: true, isMobile: true });
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    await context.route('**/api/transfer/translation', route => route.fulfill({ json: { revision: 0, available: false } }));
    const geometry = () => {
      const root = document.querySelector('#transfer-app'), v = visualViewport;
      const rectangle = e => e.getBoundingClientRect().toJSON();
      const controls = ['textarea', '[data-action=send]'].map(selector => {
        const e = root.querySelector(selector), r = e.getBoundingClientRect(), ancestors = [];
        let visibleTop = Math.max(r.top, v.offsetTop), visibleBottom = Math.min(r.bottom, v.offsetTop + v.height);
        for (let p = e.parentElement; p; p = p.parentElement) {
          const s = getComputedStyle(p), box = p.getBoundingClientRect();
          ancestors.push({ tag: p.tagName, class: p.className, rect: rectangle(p), overflowY: s.overflowY,
            clientHeight: p.clientHeight, scrollTop: p.scrollTop, maxHeight: s.maxHeight });
          if (s.overflowY !== 'visible') {
            visibleTop = Math.max(visibleTop, box.top + parseFloat(s.borderTopWidth));
            visibleBottom = Math.min(visibleBottom, box.bottom - parseFloat(s.borderBottomWidth));
          }
        }
        return { selector, rect: rectangle(e), visibleHeight: Math.max(0, visibleBottom - visibleTop), ancestors,
          hits: [r.top + 1, r.top + r.height / 2, r.bottom - 1].map(y => ({ y, hit: e.contains(document.elementFromPoint(r.x + r.width / 2, y)) })) };
      });
      const stream = root.querySelector('[data-message-stream]');
      return { compact: root.hasAttribute('data-composer-compact'), visual: { height: v.height, top: v.offsetTop, scale: v.scale },
        controls, draft: root.querySelector('textarea')?.value, inputSame: window.__compactInput === root.querySelector('textarea'),
        streamTop: stream?.scrollTop, streamHeight: stream?.clientHeight, streamSame: window.__compactStream === stream,
        scrollState: window.__shortModule.captureMessageScroll(root),
        timelineHeight: root.querySelector('.transfer-timeline').clientHeight,
        latest: root.querySelector('[data-action=latest]')?.textContent,
        navVisibility: getComputedStyle(document.querySelector('.nav')).visibility,
        headerVisible: root.querySelector('.transfer-chat-bar')?.checkVisibility(), contextVisible: root.querySelector('.transfer-compose-context')?.checkVisibility() };
    };
    const visualViewport = async value => {
      await page.evaluate(value => { Object.assign(window.__shortViewport, value); window.visualViewport.dispatchEvent(new Event('resize')); }, value);
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    };
    const assertInput = result => {
      for (const c of result.controls) {
        assert.ok(c.rect.height >= 44 && c.rect.width >= 44 && c.visibleHeight >= 43.99 && c.hits.every(p => p.hit),
          'Full 44px control must survive ancestor clipping: ' + JSON.stringify(c));
      }
      assert.equal(result.draft, '中文草稿\n保持原节点'); assert.ok(result.inputSame && result.streamSame);
    };
    try {
      await page.goto(base + '/transfer/', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.controllerReady === 'true');
      await page.evaluate(async ({ moduleUrl, fixture, theme, normalHeight }) => {
        document.dispatchEvent(new Event('astro:before-swap'));
        document.documentElement.dataset.theme = theme;
        const module = window.__shortModule = await import(moduleUrl), root = document.querySelector('#transfer-app');
        window.__shortViewport = { height: normalHeight, top: 0, scale: 1 };
        for (const [property, field] of [['height', 'height'], ['offsetTop', 'top'], ['scale', 'scale']])
          Object.defineProperty(window.visualViewport, property, { configurable: true, get: () => window.__shortViewport[field] });
        window.__compactFixture = fixture;
        window.__shortCleanup = module.mountTransferPage(root, fixture);
        document.dispatchEvent(new Event('astro:page-load'));
        window.__compactInput = root.querySelector('textarea'); window.__compactStream = root.querySelector('[data-message-stream]');
        window.__compactClicks = [];
        root.addEventListener('click', event => {
          if (event.target.closest('[data-action=send]')) window.__compactClicks.push({ trusted: event.isTrusted });
        }, true);
        await document.fonts.ready;
      }, { moduleUrl, fixture, theme, normalHeight: layout.normalHeight });
      await page.getByLabel('输入消息', { exact: true }).fill('中文草稿\n保持原节点');
      await page.evaluate(portrait => {
        const root = document.querySelector('#transfer-app'), stream = window.__compactStream;
        // Portrait puts latest on its own row. Exercise reading just outside
        // the follow threshold, where a hidden viewport resize could lose it.
        stream.scrollTop = portrait ? stream.scrollHeight - stream.clientHeight - 100 : 100;
        window.__shortModule.markMessageScrollGesture(root); window.__shortModule.recordMessageScroll(root);
      }, layout.viewport.height > layout.viewport.width);
      await visualViewport({ height: layout.normalHeight, top: 0 });
      item.normal = await page.evaluate(geometry); assertInput(item.normal); assert.equal(item.normal.compact, false);
      assert.equal(item.normal.scrollState.following, false);
      await visualViewport({ height: visual.height, top: visual.top });
      item.focused = await page.evaluate(geometry);
      item.screenshot = theme + '-' + layout.viewport.width + 'x' + layout.viewport.height + '-visual-' + visual.height + '-offset-' + visual.top + '.png';
      await page.screenshot({ path: join(out, item.screenshot) });
      assertInput(item.focused); assert.equal(item.focused.compact, true);
      await page.locator('[data-action=send]').tap();
      await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-action=send]')).transform === 'none');
      item.afterSend = await page.evaluate(geometry); assertInput(item.afterSend);
      // Fixture has no RTC owner: the native click must still reach the actual
      // button once; its honest cannot-send result must retain the draft.
      assert.deepEqual(await page.evaluate(() => window.__compactClicks), [{ trusted: true }]);
      await page.evaluate(() => {
        window.__compactFixture.messages.push({ id: 'compact-incoming', senderId: 'peer-1', senderName: '接收成员 1',
          text: '输入时新收到的消息', displayedAtMs: 1790000099999 });
        window.__shortModule.renderMessages(document.querySelector('#transfer-app'), window.__compactFixture);
      });
      await visualViewport({ height: layout.normalHeight, top: 0 });
      item.restored = await page.evaluate(geometry); assertInput(item.restored);
      assert.equal(item.restored.compact, false); assert.equal(item.restored.navVisibility, 'visible');
      assert.ok(item.restored.headerVisible && item.restored.contextVisible);
      assert.ok(Math.abs(item.restored.streamTop - item.normal.streamTop) <= 1, 'Historical reading position is restored');
      assert.equal(item.restored.scrollState.following, false);
      assert.equal(item.restored.scrollState.unread, true);
      assert.equal(item.restored.latest, '↓ 新消息', 'Incoming messages during compact mode retain the unread marker');
      await page.getByLabel('输入消息', { exact: true }).focus();
      await visualViewport({ height: visual.height, top: visual.top });
      await page.evaluate(() => document.querySelector('textarea').blur());
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      item.blurred = await page.evaluate(geometry); assert.equal(item.blurred.compact, false);
      await visualViewport({ height: layout.normalHeight, top: 0 });
      await page.getByLabel('输入消息', { exact: true }).focus();
      await visualViewport({ height: visual.height, top: visual.top, scale: 2 });
      item.zoomed = await page.evaluate(geometry); assert.equal(item.zoomed.compact, false);
      await visualViewport({ height: 16, top: 0, scale: 1 });
      item.tooSmall = await page.evaluate(geometry);
      assert.ok(item.tooSmall.controls.some(c => c.visibleHeight < 44), '16px is retained as an impossible full-control boundary');
      await visualViewport({ height: visual.height, top: visual.top });
      await page.evaluate(() => window.__shortCleanup());
      await visualViewport({ height: layout.normalHeight, top: 0 });
      item.cleanup = await page.evaluate(() => ({ compact: document.querySelector('#transfer-app').hasAttribute('data-composer-compact'),
        screen: document.querySelector('#transfer-app').dataset.screen, nav: getComputedStyle(document.querySelector('.nav')).visibility,
        viewportHeight: document.querySelector('#transfer-app').style.getPropertyValue('--transfer-viewport-height') }));
      assert.deepEqual(item.cleanup, { compact: false, screen: 'lobby', nav: 'visible', viewportHeight: '' });
      assert.deepEqual(errors, []); item.passed = true;
    } catch (error) { item.failure = { message: error.message, stack: error.stack }; console.error('compact', theme, visual, error.message); }
    finally { await page.evaluate(() => window.__shortCleanup?.()).catch(() => {}); await context.close(); item.contextClosed = true; }
  }
  report.passed = report.cases.every(item => item.passed) && report.compactCases.every(item => item.passed);
} catch (error) { report.passed = false; report.failure = { message: error.message, stack: error.stack }; }
finally {
  if (browser) { await browser.close(); report.cleanup.browserClosed = true; }
  await new Promise(done => server.close(done)); report.cleanup.serverClosed = true;
  report.finishedAt = new Date().toISOString();
  await writeFile(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ passed: report.passed, cases: report.cases.map(({ theme, viewport, passed, failure }) => ({ theme, viewport, passed, failure: failure?.message })), compact: report.compactCases.map(({ theme, layout, visual, passed, failure }) => ({ theme, layout, visual, passed, failure: failure?.message })), out }));
  if (!report.passed) process.exitCode = 1;
}
