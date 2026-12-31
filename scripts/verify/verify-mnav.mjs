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

  stage = 'fine desktop header preservation and keyboard focus';
  await dpage.goto(`${URLBASE}/about/`, { waitUntil: 'networkidle' });
  const fineHeader = await dpage.evaluate(() => {
    const rect = (el) => { const r = el.getBoundingClientRect(); return { width: Number(r.width.toFixed(2)), height: Number(r.height.toFixed(2)) }; };
    return {
      fine: matchMedia('(pointer:fine)').matches,
      coarse: matchMedia('(pointer:coarse)').matches,
      mark: rect(document.querySelector('#nav .mark')),
      links: [...document.querySelectorAll('#nav .navlinks a')].map(rect),
      tools: [...document.querySelectorAll('#nav .tools .icon-btn')].filter((el) => getComputedStyle(el).display !== 'none').map(rect),
    };
  });
  assert.equal(fineHeader.fine, true, '桌面对照必须为细指针');
  assert.equal(fineHeader.coarse, false, '桌面对照不得触发粗指针');
  assert.deepEqual(fineHeader.mark, { width: 34, height: 34 }, '细指针头像容器须保持 34x34');
  assert.equal(fineHeader.links.length, 4, '桌面端须展示 4 个主导航链接');
  assert.ok(fineHeader.links.every((b) => b.height < 44), '细指针主导航高度不应被粗指针规则放大');
  assert.equal(fineHeader.tools.length, 4, '桌面端须展示 4 个顶栏工具按钮');
  assert.ok(fineHeader.tools.every((b) => b.width === 36 && b.height === 36), '细指针顶栏按钮须保持 36x36');
  await dpage.locator('#nav .mark').focus();
  await dpage.keyboard.press('Tab');
  const firstNavFocus = await dpage.locator('#nav .navlinks a').first().evaluate((el) => ({
    focused: document.activeElement === el,
    outlineWidth: parseFloat(getComputedStyle(el).outlineWidth),
  }));
  assert.equal(firstNavFocus.focused, true, '桌面顶栏须支持键盘 Tab 导航');
  assert.ok(firstNavFocus.outlineWidth >= 2, '桌面顶栏焦点轮廓不得弱于 2px');
  pass(stage, { ...fineHeader, firstNavFocus });

  stage = 'coarse shared header 44px targets and avoidance';
  const coarseCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await coarseCtx.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === URLBASE) return route.continue();
    if (url.hostname === 'fonts.googleapis.com') return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    if (url.pathname.startsWith('/api/transfer/')) return route.fulfill({ status: 200, contentType: 'application/json', body: '{"revision":0,"available":false}' });
    return route.abort();
  });
  const coarsePage = await coarseCtx.newPage();
  const coarseSummary = [];
  try {
    const coarseMatrix = [
      [320, 844], [390, 844], [844, 844], [860, 844], [861, 844], [1024, 844], [1280, 844], [844, 390],
    ];
    for (const path of ['/', '/about/', '/notes/', '/transfer/']) {
      for (const [width, height] of coarseMatrix) {
        await coarsePage.setViewportSize({ width, height });
        await coarsePage.goto(`${URLBASE}${path}`, { waitUntil: 'domcontentloaded' });
        if (path === '/transfer/') {
          await coarsePage.waitForFunction(() => document.getElementById('transfer-app')?.dataset.controllerReady === 'true');
        }
        await coarsePage.evaluate(async () => {
          const loader = document.getElementById('loader');
          if (loader) {
            await new Promise((done) => {
              const check = () => {
                const s = getComputedStyle(loader);
                if (s.display === 'none' || s.visibility === 'hidden' || loader.getBoundingClientRect().bottom <= 0) done();
                else setTimeout(check, 40);
              };
              check();
            });
          }
          await document.activeViewTransition?.finished?.catch(() => {});
          await document.fonts.ready;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        });
        const sample = await coarsePage.evaluate(() => {
          const nodes = [...document.querySelectorAll('#nav .mark, #nav .navlinks a, #nav .tools .icon-btn')].filter((el) => {
            const s = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
          });
          const hit = (el, x, y) => {
            const node = document.elementFromPoint(x, y);
            return Boolean(node && (node === el || el.contains(node)));
          };
          const items = nodes.map((el) => {
            const r = el.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            return {
              id: el.id || (el.classList.contains('mark') ? 'mark' : el.textContent?.trim()),
              width: Number(r.width.toFixed(2)), height: Number(r.height.toFixed(2)),
              left: r.left, right: r.right, top: r.top, bottom: r.bottom,
              probes: [hit(el, cx, cy), hit(el, cx, cy - 20), hit(el, cx, cy + 20), hit(el, cx - 20, cy), hit(el, cx + 20, cy)],
            };
          });
          const overlaps = [];
          for (let i = 0; i < items.length; i++) {
            for (let j = i + 1; j < items.length; j++) {
              const a = items[i], b = items[j];
              if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) {
                overlaps.push([a.id, b.id]);
              }
            }
          }
          const navBottom = document.getElementById('nav').getBoundingClientRect().bottom;
          const headTop = document.querySelector('main.section .section-head')?.getBoundingClientRect().top ?? null;
          return {
            coarse: matchMedia('(pointer:coarse)').matches,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            markAv: document.querySelector('#nav .mark-av').getBoundingClientRect().height,
            navBottom, headTop, items, overlaps,
          };
        });
        assert.equal(sample.coarse, true, `${path}@${width}x${height} 必须为粗指针`);
        assert.equal(sample.scrollWidth <= width, true, `${path}@${width}x${height} 不得横向溢出`);
        assert.equal(sample.markAv, 34, `${path}@${width}x${height} 头像视觉圆须保持 34px`);
        assert.equal(sample.items.length, width <= 860 ? 5 : 9, `${path}@${width}x${height} 顶栏可见入口数量须保持不变`);
        assert.deepEqual(sample.overlaps, [], `${path}@${width}x${height} 顶栏入口不得重叠`);
        for (const item of sample.items) {
          assert.ok(item.width >= 44 && item.height >= 44, `${path}@${width}x${height} ${item.id} 须达到 44x44: ${JSON.stringify(item)}`);
          assert.ok(item.probes.every(Boolean), `${path}@${width}x${height} ${item.id} 中心与四向 20px 探针须命中: ${JSON.stringify(item)}`);
        }
        if (sample.headTop !== null) {
          assert.ok(sample.headTop >= sample.navBottom - 0.5, `${path}@${width}x${height} 主区标题须避让固定顶栏: head=${sample.headTop}, nav=${sample.navBottom}`);
        }
        coarseSummary.push({ path, width, height, count: sample.items.length });
      }
    }
    // 确认未污染搜索弹层的 .rs-search-x.icon-btn，且触屏开关与焦点回位正常。
    await coarsePage.setViewportSize({ width: 390, height: 844 });
    await coarsePage.goto(`${URLBASE}/`, { waitUntil: 'domcontentloaded' });
    await coarsePage.waitForFunction(() => {
      const loader = document.getElementById('loader');
      return !loader || getComputedStyle(loader).display === 'none' || loader.getBoundingClientRect().bottom <= 0;
    });
    await coarsePage.locator('#searchBtn').tap();
    await coarsePage.locator('#rs-search').waitFor({ state: 'visible' });
    const searchClose = await coarsePage.locator('.rs-search-x.icon-btn').evaluate((el) => ({
      height: el.getBoundingClientRect().height,
      minHeight: getComputedStyle(el).minHeight,
    }));
    assert.ok(Math.abs(searchClose.height - 28) < 0.5 && searchClose.minHeight !== '44px', `搜索弹层关闭钮不得被顶栏粗指针规则改大: ${JSON.stringify(searchClose)}`);
    await coarsePage.keyboard.press('Escape');
    await coarsePage.locator('#rs-search').waitFor({ state: 'hidden' });
    assert.equal(await coarsePage.evaluate(() => document.activeElement?.id), 'searchBtn', '关闭搜索弹层后焦点须回到 #searchBtn');
    await coarsePage.locator('#menuBtn').tap();
    assert.equal(await coarsePage.locator('#menuBtn').getAttribute('aria-expanded'), 'true', '触屏点按 #menuBtn 须打开目录');
    await coarsePage.locator('#menuBtn').tap();
    assert.equal(await coarsePage.locator('#menuBtn').getAttribute('aria-expanded'), 'false', '再次触屏点按 #menuBtn 须关闭目录');
  } finally {
    await coarseCtx.close();
  }
  pass(stage, { samples: coarseSummary.length });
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
