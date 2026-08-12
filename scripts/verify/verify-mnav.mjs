// 移动端目录层视觉验证：自带 dist 静态服务器 + 多状态截图
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { chromium } from 'playwright';

const DIST = join(process.cwd(), 'dist');
const OUT = join(process.cwd(), 'output', 'playwright');
const PORT = 4399;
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
await new Promise((ok) => server.listen(PORT, '127.0.0.1', ok));
console.log(`dist served at http://127.0.0.1:${PORT}`);

// 系统代理会劫持 127.0.0.1 → 仅对回环地址旁路代理，外网（Google Fonts）照常走代理
const args = ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'];
let browser;
try { browser = await chromium.launch({ args }); }
catch { try { browser = await chromium.launch({ channel: 'msedge', args }); }
catch { browser = await chromium.launch({ channel: 'chrome', args }); } }

const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
});
const page = await ctx.newPage();
const shot = (name) => page.screenshot({ path: join(OUT, name) });
const URLBASE = `http://127.0.0.1:${PORT}`;
const homeConfig = JSON.parse(await readFile(join(process.cwd(), 'src/data/home.json'), 'utf8'));
const spacedCoverPath = '/img/covers/test-0811/Bookmarks _ X.jpeg';

// 1) 文章页 · 菜单关：顶栏应有 ☰ 圆钮、无 RSS 钮
await page.goto(`${URLBASE}/blog/claude-md-main/`, { waitUntil: 'networkidle' }).catch(() => {});
await page.waitForTimeout(1200);
await shot('mnav-1-article-closed.png');

// 2) 点开目录层：扫线 + 四行 stagger
await page.click('#menuBtn');
await page.waitForTimeout(1000);
await shot('mnav-2-article-open.png');

// 3) 目录开着切浅色（顶栏在目录层之上仍可点）
await page.click('#themeBtn');
await page.waitForTimeout(800);
await shot('mnav-3-open-light.png');
await page.click('#themeBtn'); // 切回深色
await page.waitForTimeout(400);

// 4) 点「随心」→ 应跳转且目录自动收起
await page.click('#rs-menu a[href="/notes/"]');
await page.waitForTimeout(1400);
await shot('mnav-4-after-nav-notes.png');
console.log('notes url:', page.url());

// 5) 首页移动端 · 菜单开（对照用户反馈的首页场景）
await page.goto(`${URLBASE}/`, { waitUntil: 'networkidle' }).catch(() => {});
await page.waitForTimeout(2600); // 等 loader 扫过
assert.equal(await page.locator('.sign').textContent(), homeConfig.signature, '首页签名必须完整渲染');
const signatureHighlight = page.locator('.sign .hl');
if (homeConfig.signatureHighlight && homeConfig.signature.includes(homeConfig.signatureHighlight)) {
  assert.equal(await signatureHighlight.textContent(), homeConfig.signatureHighlight, '签名高亮词必须匹配配置');
} else {
  assert.equal(await signatureHighlight.count(), 0, '空值或未命中的签名高亮词不应生成空标签');
}
const heroTools = page.locator('.hero-tools');
assert.equal(await heroTools.getAttribute('aria-label'), '小工具', '首页首屏工具入口必须有可识别的导航标签');
for (const [label, href] of [['Clock', '/clock/'], ['Focus', '/focus/']]) {
  const link = heroTools.getByRole('link', { name: label, exact: true });
  assert.equal(await link.getAttribute('href'), href, `首页首屏 ${label} 入口路径必须正确`);
  assert.equal(await link.isVisible(), true, `首页首屏 ${label} 入口必须可见`);
}
await page.click('#menuBtn');
await page.waitForTimeout(1000);
await shot('mnav-5-home-open.png');

// 6) 关于页工具：语义、路径、整块触控和移动端单列均不得退回占位文字。
const aboutPage = await ctx.newPage();
await aboutPage.goto(`${URLBASE}/about/`, { waitUntil: 'networkidle' });
const aboutTools = aboutPage.locator('.about-tools');
assert.equal(await aboutTools.getAttribute('aria-label'), '小工具', '关于页工具区必须是可识别的导航');
assert.equal(await aboutTools.getByRole('link').count(), 2, '关于页应精确提供两个工具入口');
for (const [label, href] of [['Clock', '/clock/'], ['Focus', '/focus/']]) {
  const link = aboutTools.locator(`a[href="${href}"]`);
  assert.equal(await link.count(), 1, `关于页 ${label} 入口必须唯一`);
  assert.match((await link.textContent()) ?? '', new RegExp(label), `关于页 ${label} 入口必须有明确名称`);
  const box = await link.boundingBox();
  assert.ok(box && box.height >= 44 && box.width >= 44, `关于页 ${label} 入口必须满足 44px 触控区`);
  await link.focus();
  const focusStyle = await link.evaluate((element) => {
    const style = getComputedStyle(element);
    return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth };
  });
  assert.notEqual(focusStyle.outlineStyle, 'none', `关于页 ${label} 入口必须有可见键盘焦点`);
  assert.ok(Number.parseFloat(focusStyle.outlineWidth) >= 2, `关于页 ${label} 焦点轮廓不得弱于 2px`);
}
await aboutPage.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
const mobileToolBoxes = await aboutTools.locator('.about-tool').evaluateAll((links) => links.map((link) => link.getBoundingClientRect().toJSON()));
assert.ok(Math.abs(mobileToolBoxes[0].x - mobileToolBoxes[1].x) < 1, '关于页移动端工具入口必须单列对齐');
assert.ok(mobileToolBoxes[1].y > mobileToolBoxes[0].y + mobileToolBoxes[0].height, '关于页移动端工具入口不得重叠');
assert.equal(await aboutPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, '关于页移动端不得横向溢出');
await aboutTools.scrollIntoViewIfNeeded();
await aboutPage.screenshot({ path: join(OUT, 'mnav-6-about-tools-mobile-dark.png') });
await aboutPage.click('#themeBtn');
await aboutPage.waitForTimeout(300);
await aboutPage.screenshot({ path: join(OUT, 'mnav-7-about-tools-mobile-light.png') });

// 7) 桌面端回归：navlinks 原样、无 ☰、页脚新导航
const dpage = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
const requestedPaths = new Set();
const successfulResponsePaths = new Set();
dpage.on('request', (request) => requestedPaths.add(decodeURIComponent(new URL(request.url()).pathname)));
dpage.on('response', (response) => {
  if (response.ok()) successfulResponsePaths.add(decodeURIComponent(new URL(response.url()).pathname));
});
await dpage.goto(`${URLBASE}/about/`, { waitUntil: 'networkidle' });
const desktopToolBoxes = await dpage.locator('.about-tool').evaluateAll((links) => links.map((link) => link.getBoundingClientRect().toJSON()));
assert.ok(Math.abs(desktopToolBoxes[0].y - desktopToolBoxes[1].y) < 1, '关于页桌面端工具入口必须双列对齐');
assert.ok(desktopToolBoxes[1].x > desktopToolBoxes[0].x + desktopToolBoxes[0].width, '关于页桌面端工具入口不得重叠');
await dpage.locator('.about-tools').scrollIntoViewIfNeeded();
await dpage.screenshot({ path: join(OUT, 'mnav-8-about-tools-desktop-dark.png') });
await dpage.goto(`${URLBASE}/blog/claude-md-main/`, { waitUntil: 'networkidle' }).catch(() => {});
await dpage.waitForTimeout(1200);
await dpage.screenshot({ path: join(OUT, 'mnav-6-desktop.png') });
const desktopMenuBtnVisible = await dpage.locator('#menuBtn').isVisible();
console.log('desktop #menuBtn visible (应为 false):', desktopMenuBtnVisible);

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
console.log('spaced cover background:', background);

await browser.close();
server.close();
console.log('done');
