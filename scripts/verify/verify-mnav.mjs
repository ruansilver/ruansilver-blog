// 移动端目录层视觉验证：自带 dist 静态服务器 + 多状态截图
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { chromium } from 'playwright';

const DIST = join(process.cwd(), 'dist');
const OUT = join(process.cwd(), 'output', 'playwright', `mnav-${process.pid}`);
const PORT = 4399;
const TOOLS = [['Clock', '/clock/'], ['Focus', '/focus/'], ['Transfer', '/transfer/']];
const NAV_PATHS = ['/blog/', '/notes/', '/star/', '/about/'];
const report = { pid: process.pid, node: process.version, startedAt: new Date().toISOString(), status: 'running', checks: [], screenshots: [], network: [], pageErrors: [], cleanup: [] };
const pages = [];
const pendingRequests = new Map();
let browser;
let stage = 'setup';

function pass(name, details) {
  report.checks.push({ name, details });
  console.log(`PASS — ${name}`);
}

function observePage(page) {
  const id = pages.push(page) - 1;
  page.on('request', (request) => {
    const entry = { page: id, url: request.url(), type: request.resourceType() };
    pendingRequests.set(request, entry);
    report.network.push({ ...entry, event: 'request' });
  });
  page.on('response', (response) => report.network.push({ page: id, event: 'response', url: response.url(), status: response.status() }));
  page.on('requestfinished', (request) => pendingRequests.delete(request));
  page.on('requestfailed', (request) => {
    pendingRequests.delete(request);
    report.network.push({ page: id, event: 'requestfailed', url: request.url(), failure: request.failure() });
  });
  page.on('pageerror', (error) => report.pageErrors.push({ page: id, message: error.message }));
  return page;
}

async function shot(page, name) {
  await page.screenshot({ path: join(OUT, name) });
  report.screenshots.push(name);
}

async function shotTools(page, name) {
  // 键盘检查会滚到最后一张卡；将三卡放回固定顶栏下方再保存原视口和整区截图。
  await page.locator('.about-tools').evaluate((element) => {
    const headerBottom = document.getElementById('nav').getBoundingClientRect().bottom;
    window.scrollTo({ top: window.scrollY + element.getBoundingClientRect().top - headerBottom - 16, behavior: 'instant' });
  });
  await shot(page, name);
  const cardsName = name.replace('.png', '-cards.png');
  await page.locator('.about-tools').screenshot({ path: join(OUT, cardsName) });
  report.screenshots.push(cardsName);
}

async function verifyMenu(page, open) {
  const state = await page.evaluate(() => ({
    hidden: document.getElementById('rs-menu').hidden,
    expanded: document.getElementById('menuBtn').getAttribute('aria-expanded'),
    locked: document.documentElement.classList.contains('rs-lock'),
    headerOpen: document.getElementById('nav').classList.contains('menu-open'),
  }));
  assert.deepEqual(state, { hidden: !open, expanded: String(open), locked: open, headerOpen: open }, '菜单的可见性、按钮状态和页面锁必须一致');
  assert.equal(await page.locator('#rs-menu').isVisible(), open, '菜单必须实际显示或收起');
  return state;
}

async function verifyToolLinks(page, selector, about = false) {
  const tools = page.locator(selector);
  assert.equal(await tools.evaluate((element) => element.tagName), 'NAV', '工具入口必须保留导航语义');
  assert.equal(await tools.getAttribute('aria-label'), '小工具', '工具区必须有可识别的导航标签');
  assert.equal(await tools.getByRole('link').count(), 3, '工具区应精确提供三个工具入口');
  assert.deepEqual(await tools.getByRole('link').evaluateAll((links) => links.map((link) => link.getAttribute('href'))), TOOLS.map(([, href]) => href), '三个工具顺序与路径必须正确');
  const observations = [];
  for (const [label, href] of TOOLS) {
    const link = tools.getByRole('link', { name: about ? new RegExp(label) : label, exact: !about });
    assert.equal(await link.count(), 1, `${label} 入口必须唯一且具有可访问名称`);
    assert.equal(await link.getAttribute('href'), href, `${label} 入口路径必须正确`);
    assert.equal(await link.isVisible(), true, `${label} 入口必须可见`);
    if (about) assert.equal(await link.locator('strong').textContent(), label, `${label} 卡片标签必须正确`);
    assert.match((await link.textContent()) ?? '', new RegExp(label), `${label} 入口必须有明确名称`);
    const box = await link.boundingBox();
    assert.ok(box && box.height >= 44 && box.width >= 44, `${label} 入口必须满足 44px 触控区`);
    await link.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    const focusStyle = await link.evaluate((element) => {
      const style = getComputedStyle(element);
      return { active: document.activeElement === element, visible: element.matches(':focus-visible'), outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, outlineColor: style.outlineColor };
    });
    assert.equal(focusStyle.active && focusStyle.visible, true, `${label} 必须能通过键盘取得可见焦点`);
    assert.notEqual(focusStyle.outlineStyle, 'none', `${label} 入口必须有可见键盘焦点`);
    assert.ok(Number.parseFloat(focusStyle.outlineWidth) >= 2, `${label} 焦点轮廓不得弱于 2px`);
    assert.notEqual(focusStyle.outlineColor, 'rgba(0, 0, 0, 0)', `${label} 焦点轮廓不得透明`);
    observations.push({ label, href, box, focusStyle });
  }
  await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
  // 焦点样式有 250ms 位移过渡；等真实卡片回到布局位置，保留原默认期限。
  await page.waitForFunction((selector) => Array.from(document.querySelectorAll(`${selector} a`)).every((link) => getComputedStyle(link).transform === 'none'), selector);
  return observations;
}

async function verifyToolLayout(page, mobile) {
  const boxes = await page.locator('.about-tool').evaluateAll((links) => links.map((link) => link.getBoundingClientRect().toJSON()));
  assert.equal(boxes.length, 3, '布局必须包含全部三卡');
  if (mobile) {
    for (let i = 1; i < boxes.length; i++) {
      assert.ok(Math.abs(boxes[0].x - boxes[i].x) < 1 && Math.abs(boxes[0].width - boxes[i].width) < 1, '关于页移动端三工具必须同宽单列对齐');
      assert.ok(boxes[i].y > boxes[i - 1].bottom, '关于页移动端三工具必须有序且不重叠');
    }
  } else {
    assert.ok(Math.abs(boxes[0].y - boxes[1].y) < 1, '关于页桌面端前两工具必须双列对齐');
    assert.ok(boxes[1].x > boxes[0].right, '关于页桌面端前两工具不得重叠');
    assert.ok(boxes[2].y > Math.max(boxes[0].bottom, boxes[1].bottom), 'Transfer 必须位于第二行且不重叠');
    assert.ok(Math.abs(boxes[2].x - boxes[0].x) < 1 && Math.abs(boxes[2].right - boxes[1].right) < 1, 'Transfer 必须实际跨满两列');
  }
  const width = await page.evaluate(() => document.documentElement.clientWidth);
  assert.ok(boxes.every((box) => box.left >= 0 && box.right <= width), '三卡均不得横向超出视口');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, '关于页不得横向溢出');
  return boxes;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.mjs': 'text/javascript', '.json': 'application/json', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.xml': 'application/xml', '.txt': 'text/plain',
};

const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    if (!extname(p)) p += '/index.html';
    const body = await readFile(join(DIST, p));
    res.writeHead(200, { 'content-type': MIME[extname(p)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404); res.end('not found');
  }
});
await mkdir(OUT, { recursive: true });
try {
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(PORT, '127.0.0.1', () => { server.off('error', fail); ok(); });
  });
  report.server = server.address();
  console.log(`dist served at http://127.0.0.1:${PORT}`);

  // 系统代理会劫持 127.0.0.1 → 仅对回环地址旁路代理，外网（Google Fonts）照常走代理
  const args = ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'];
  try { browser = await chromium.launch({ args }); }
  catch { try { browser = await chromium.launch({ channel: 'msedge', args }); }
  catch { browser = await chromium.launch({ channel: 'chrome', args }); } }

  report.chromium = browser.version();
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  });
  const page = observePage(await ctx.newPage());
  const URLBASE = `http://127.0.0.1:${PORT}`;
  const homeConfig = JSON.parse(await readFile(join(process.cwd(), 'src/data/home.json'), 'utf8'));
  const spacedCoverPath = '/img/covers/test-0811/Bookmarks _ X.jpeg';

  stage = 'article menu closed';
  // 1) 文章页 · 菜单关：顶栏应有 ☰ 圆钮、无 RSS 钮
  await page.goto(`${URLBASE}/blog/claude-md-main/`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  assert.equal(await page.locator('#menuBtn').isVisible(), true, '移动端菜单按钮必须可见');
  assert.equal(await page.locator('.tools .rss-btn').isVisible(), false, '移动端顶栏不显示 RSS 按钮');
  pass(stage, await verifyMenu(page, false));
  await shot(page, 'mnav-1-article-closed.png');

  stage = 'article menu open';
  // 2) 点开目录层：扫线 + 四行 stagger
  await page.click('#menuBtn');
  await page.waitForTimeout(1000);
  assert.deepEqual(await page.locator('#rs-menu .mnav-item a').evaluateAll((links) => links.map((link) => link.getAttribute('href'))), NAV_PATHS, '移动目录四项导航必须保留');
  pass(stage, await verifyMenu(page, true));
  await shot(page, 'mnav-2-article-open.png');

  stage = 'open menu theme toggle';
  // 3) 目录开着切浅色（顶栏在目录层之上仍可点）
  await page.click('#themeBtn');
  await page.waitForTimeout(800);
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light', '目录打开时主题按钮必须可用');
  await verifyMenu(page, true);
  await shot(page, 'mnav-3-open-light.png');
  await page.click('#themeBtn'); // 切回深色
  await page.waitForTimeout(400);
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark', '必须切回深色');
  pass(stage, await verifyMenu(page, true));

  stage = 'notes navigation closes menu';
  // 4) 点「随心」→ 应跳转且目录自动收起
  await page.click('#rs-menu a[href="/notes/"]');
  await page.waitForTimeout(1400);
  await shot(page, 'mnav-4-after-nav-notes.png');
  assert.equal(new URL(page.url()).pathname, '/notes/', '目录必须导航到随心');
  assert.equal(await page.locator('h1').isVisible(), true, '随心页面必须有实际可见内容');
  assert.equal(await page.locator('#nav .navlinks a[aria-current="page"]').getAttribute('href'), '/notes/', '导航选中态必须对应随心');
  pass(stage, await verifyMenu(page, false));

  stage = 'home signature and three tools';
  // 5) 首页移动端 · 菜单开（对照用户反馈的首页场景）
  await page.goto(`${URLBASE}/`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2600); // 等 loader 扫过
  assert.equal(await page.locator('.sign').textContent(), homeConfig.signature, '首页签名必须完整渲染');
  const signatureHighlight = page.locator('.sign .hl');
  if (homeConfig.signatureHighlight && homeConfig.signature.includes(homeConfig.signatureHighlight)) {
    assert.equal(await signatureHighlight.textContent(), homeConfig.signatureHighlight, '签名高亮词必须匹配配置');
  } else {
    assert.equal(await signatureHighlight.count(), 0, '空值或未命中的签名高亮词不应生成空标签');
  }
  pass(stage, await verifyToolLinks(page, '.hero-tools'));
  await page.click('#menuBtn');
  await page.waitForTimeout(1000);
  await verifyMenu(page, true);
  await shot(page, 'mnav-5-home-open.png');
  stage = 'menu 860/861px boundary';
  await page.setViewportSize({ width: 860, height: 844 });
  assert.equal(await page.locator('#menuBtn').isVisible(), true, '860px 仍显示移动菜单按钮');
  await verifyMenu(page, true);
  await page.setViewportSize({ width: 861, height: 844 });
  await page.waitForFunction(() => document.getElementById('rs-menu').hidden);
  assert.equal(await page.locator('#menuBtn').isVisible(), false, '861px 隐藏移动菜单按钮');
  await verifyMenu(page, false);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator('#menuBtn').isVisible(), true, '回到窄屏后菜单按钮恢复');
  pass(stage, await verifyMenu(page, false));

  // 6) 关于页工具：语义、路径、整块触控和移动端单列均不得退回占位文字。
  const aboutPage = observePage(await ctx.newPage());
  stage = 'mobile about dark three tools';
  await aboutPage.goto(`${URLBASE}/about/`, { waitUntil: 'networkidle' });
  assert.equal(await aboutPage.locator('html').getAttribute('data-theme'), 'dark');
  const aboutTools = aboutPage.locator('.about-tools');
  pass(stage, { links: await verifyToolLinks(aboutPage, '.about-tools', true), boxes: await verifyToolLayout(aboutPage, true) });
  await aboutTools.scrollIntoViewIfNeeded();
  await shotTools(aboutPage, 'mnav-6-about-tools-mobile-dark.png');
  stage = 'mobile about light three tools';
  await aboutPage.click('#themeBtn');
  await aboutPage.waitForTimeout(300);
  assert.equal(await aboutPage.locator('html').getAttribute('data-theme'), 'light');
  pass(stage, { links: await verifyToolLinks(aboutPage, '.about-tools', true), boxes: await verifyToolLayout(aboutPage, true) });
  await aboutTools.scrollIntoViewIfNeeded();
  await shotTools(aboutPage, 'mnav-7-about-tools-mobile-light.png');

  // 7) 桌面端回归：navlinks 原样、无 ☰、页脚新导航
  const dpage = observePage(await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage());
  const requestedPaths = new Set();
  const successfulResponsePaths = new Set();
  dpage.on('request', (request) => requestedPaths.add(decodeURIComponent(new URL(request.url()).pathname)));
  dpage.on('response', (response) => {
    if (response.ok()) successfulResponsePaths.add(decodeURIComponent(new URL(response.url()).pathname));
  });
  stage = 'desktop about dark three tools';
  await dpage.goto(`${URLBASE}/about/`, { waitUntil: 'networkidle' });
  assert.equal(await dpage.locator('html').getAttribute('data-theme'), 'dark');
  pass(stage, { links: await verifyToolLinks(dpage, '.about-tools', true), boxes: await verifyToolLayout(dpage, false) });
  await dpage.locator('.about-tools').scrollIntoViewIfNeeded();
  await shotTools(dpage, 'mnav-8-about-tools-desktop-dark.png');
  stage = 'desktop about light three tools';
  await dpage.click('#themeBtn');
  await dpage.waitForTimeout(300);
  assert.equal(await dpage.locator('html').getAttribute('data-theme'), 'light');
  pass(stage, { links: await verifyToolLinks(dpage, '.about-tools', true), boxes: await verifyToolLayout(dpage, false) });
  await dpage.locator('.about-tools').scrollIntoViewIfNeeded();
  await shotTools(dpage, 'mnav-9-about-tools-desktop-light.png');
  await dpage.click('#themeBtn');
  stage = 'desktop navigation';
  await dpage.goto(`${URLBASE}/blog/claude-md-main/`, { waitUntil: 'networkidle' });
  await dpage.waitForTimeout(1200);
  await shot(dpage, 'mnav-6-desktop.png');
  const desktopMenuBtnVisible = await dpage.locator('#menuBtn').isVisible();
  assert.equal(desktopMenuBtnVisible, false, '桌面端不得显示移动菜单按钮');
  assert.equal(await dpage.locator('#nav .navlinks').isVisible(), true, '桌面导航必须实际可见');
  for (const selector of ['#nav .navlinks > a', '.foot-nav > a:not([href="/rss.xml"])']) {
    assert.deepEqual(await dpage.locator(selector).evaluateAll((links) => links.map((link) => link.getAttribute('href'))), NAV_PATHS, '桌面和页脚导航必须保留');
  }
  pass(stage, await verifyMenu(dpage, false));
  stage = 'desktop home three tools';
  await dpage.goto(`${URLBASE}/`, { waitUntil: 'networkidle' });
  await dpage.waitForTimeout(2600);
  pass(stage, await verifyToolLinks(dpage, '.hero-tools'));

  stage = 'spaced cover full request';
  // 8) 含空格封面：内联 CSS 必须可解析，并以完整路径成功请求资源。
  await dpage.goto(`${URLBASE}/blog/`, { waitUntil: 'networkidle' });
  const spacedCover = dpage.locator('a.card[href="/blog/test-0811/"] .cardcover');
  assert.equal(await spacedCover.count(), 1, '博客列表必须包含 test-0811 回归卡片');
  const background = await spacedCover.evaluate((element) => ({
    inline: element.style.backgroundImage,
    computed: getComputedStyle(element).backgroundImage,
  }));
  assert.match(background.inline, /Bookmarks _ X\.jpeg/, 'CSSOM 不应丢弃含空格的封面 URL');
  assert.match(background.computed, /Bookmarks(?: |%20)_(?: |%20)X\.jpeg/, 'computed style 必须保留完整封面 URL');
  assert.ok(requestedPaths.has(spacedCoverPath), '浏览器必须请求含空格封面的完整路径');
  assert.ok(successfulResponsePaths.has(spacedCoverPath), '含空格封面请求必须返回成功响应');
  pass(stage, { ...background, requested: requestedPaths.has(spacedCoverPath), successfulResponse: successfulResponsePaths.has(spacedCoverPath) });
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  report.failure = { stage, name: error.name, message: error.message, stack: error.stack, actual: error.actual, expected: error.expected };
  report.pendingRequests = [...pendingRequests.values()];
  report.pages = [];
  for (const [index, page] of pages.entries()) {
    if (page.isClosed()) continue;
    report.pages.push(await page.evaluate(() => ({
      url: location.href, readyState: document.readyState, title: document.title,
      htmlClass: document.documentElement.className, theme: document.documentElement.dataset.theme,
      fonts: document.fonts.status, loader: document.getElementById('loader')?.outerHTML,
      menu: document.getElementById('rs-menu')?.hidden,
      tools: Array.from(document.querySelectorAll('.hero-tools a, .about-tool'), (link) => ({ href: link.getAttribute('href'), text: link.textContent, box: link.getBoundingClientRect().toJSON() })),
    })).catch((failure) => ({ error: failure.message })));
    await writeFile(join(OUT, `failure-${index}.html`), await page.content()).catch((failure) => report.pages.push({ htmlError: failure.message }));
  }
  // 页面/网络状态先落盘；截图也保留真实字体等待，不因截图失败丢掉原断言。
  await writeFile(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  for (const [index, page] of pages.entries()) {
    if (!page.isClosed()) await shot(page, `failure-${index}.png`).catch((failure) => report.pages.push({ screenshotError: failure.message }));
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  if (browser) {
    for (const context of browser.contexts()) {
      try { await context.close(); report.cleanup.push({ resource: 'context', closed: true }); }
      catch (error) { report.cleanup.push({ resource: 'context', error: error.message }); process.exitCode = 1; }
    }
    try { await browser.close(); report.cleanup.push({ resource: 'browser', closed: !browser.isConnected() }); }
    catch (error) { report.cleanup.push({ resource: 'browser', error: error.message }); process.exitCode = 1; }
  }
  if (server.listening) {
    try {
      await new Promise((ok, fail) => { server.close((error) => error ? fail(error) : ok()); server.closeAllConnections(); });
      report.cleanup.push({ resource: 'server', closed: !server.listening, port: PORT });
    } catch (error) { report.cleanup.push({ resource: 'server', error: error.message }); process.exitCode = 1; }
  }
  if (process.exitCode) report.status = 'failed';
  report.finishedAt = new Date().toISOString();
  await writeFile(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`mnav ${report.status}: ${join(OUT, 'report.json')}`);
}
