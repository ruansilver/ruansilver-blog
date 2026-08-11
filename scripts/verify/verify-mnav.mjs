// 移动端目录层视觉验证：自带 dist 静态服务器 + 多状态截图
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
await page.click('#menuBtn');
await page.waitForTimeout(1000);
await shot('mnav-5-home-open.png');

// 6) 桌面端回归：navlinks 原样、无 ☰、页脚新导航
const dpage = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
await dpage.goto(`${URLBASE}/blog/claude-md-main/`, { waitUntil: 'networkidle' }).catch(() => {});
await dpage.waitForTimeout(1200);
await dpage.screenshot({ path: join(OUT, 'mnav-6-desktop.png') });
const desktopMenuBtnVisible = await dpage.locator('#menuBtn').isVisible();
console.log('desktop #menuBtn visible (应为 false):', desktopMenuBtnVisible);

await browser.close();
server.close();
console.log('done');
