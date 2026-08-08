// 大图查看器 v2 验证：缩放/平移 + 箭头自动隐藏(桌面)/不显示(移动) + 背景冻结(修卡顿)
// 自带 dist 静态服务器 + 多状态截图 + 断言（绕系统代理劫持）
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { chromium } from 'playwright';

const DIST = join(process.cwd(), 'dist');
const OUT = join(process.cwd(), 'output', 'playwright');
const PORT = 4400;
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
  } catch { res.writeHead(404); res.end('not found'); }
});
await new Promise((ok) => server.listen(PORT, '127.0.0.1', ok));
const URLBASE = `http://127.0.0.1:${PORT}`;
console.log(`dist served at ${URLBASE}`);

const args = ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'];
let browser;
try { browser = await chromium.launch({ args }); }
catch { try { browser = await chromium.launch({ channel: 'msedge', args }); }
catch { browser = await chromium.launch({ channel: 'chrome', args }); } }

const results = [];
const assert = (cond, msg) => { results.push(`${cond ? 'PASS' : 'FAIL'} — ${msg}`); if (!cond) process.exitCode = 1; };

// 弹层状态：缩放矩阵 a=scale, e/f=平移；is-zoomed / rs-zoom-idle；背景 .orb 动画是否暂停
const zstate = (page) => page.evaluate(() => {
  const z = document.getElementById('rs-zoom');
  const img = document.getElementById('rs-zoom-img');
  const cnt = document.querySelector('.rs-zoom-count');
  const prev = document.querySelector('.rs-zoom-prev');
  const next = document.querySelector('.rs-zoom-next');
  const orb = document.querySelector('.orb');
  const t = img ? getComputedStyle(img).transform : 'none';
  const m = (t && t !== 'none') ? new DOMMatrixReadOnly(t) : null;
  return {
    hidden: !z || z.hidden, open: !!z && z.classList.contains('open'),
    imgNatural: img ? img.naturalWidth : -1,
    counter: cnt ? cnt.textContent : '', counterHidden: !cnt || cnt.hidden,
    prevDisplay: prev ? getComputedStyle(prev).display : 'absent',
    nextDisplay: next ? getComputedStyle(next).display : 'absent',
    locked: document.documentElement.classList.contains('rs-lock'),
    scale: m ? +m.a.toFixed(3) : 1, tx: m ? Math.round(m.e) : 0, ty: m ? Math.round(m.f) : 0,
    zoomed: !!z && z.classList.contains('is-zoomed'),
    idle: !!z && z.classList.contains('rs-zoom-idle'),
    orbExists: !!orb, orbPaused: orb ? getComputedStyle(orb).animationPlayState : 'absent',
  };
});

// ---------- 桌面 ----------
const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
const shot = (n) => page.screenshot({ path: join(OUT, n) });
const CX = 683, CY = 410; // 视口中心附近（图大致居中）

// 1) 随心相册（2 图）→ 点首图开大图
await page.goto(`${URLBASE}/notes/2026-06-10-day/`, { waitUntil: 'networkidle' }).catch(() => {});
await page.waitForTimeout(900);
await page.click('.shots [data-zoom]');
await page.waitForTimeout(650);
let s = await zstate(page);
assert(!s.hidden && s.open, '随心相册点击后弹层打开');
assert(s.imgNatural > 0, `大图已加载（naturalWidth=${s.imgNatural}）`);
assert(s.counter === '01 / 02' && !s.counterHidden, `卷号显示 01 / 02（实际 "${s.counter}"）`);
assert(s.locked, '打开时锁定背景滚动（rs-lock）');
assert(s.prevDisplay !== 'none', `桌面显示左右箭头（prev display=${s.prevDisplay}）`);
await shot('zoom-1-note-open.png');

// 2) 背景冻结（修卡顿）：打开时 .orb 动画应暂停
assert(s.orbExists, '页面存在背景光球 .orb');
assert(s.orbPaused === 'paused', `打开大图时背景动画暂停（animation-play-state=${s.orbPaused}）`);

// 3) 翻页仍可用：next → 02/02，← 键 → 01/02
await page.click('.rs-zoom-next');
await page.waitForTimeout(450);
s = await zstate(page);
assert(s.counter === '02 / 02', `下一张 02 / 02（实际 "${s.counter}"）`);
await page.keyboard.press('ArrowLeft');
await page.waitForTimeout(400);
s = await zstate(page);
assert(s.counter === '01 / 02', `← 键回到 01 / 02（实际 "${s.counter}"）`);

// 4) 双击放大 → is-zoomed + scale>2
await page.dblclick('#rs-zoom-img');
await page.waitForTimeout(750); // 等放大过渡(.3s)结束再读，避免读到动画中间值
s = await zstate(page);
assert(s.zoomed && s.scale > 2, `双击放大（zoomed=${s.zoomed} scale=${s.scale}）`);
await shot('zoom-2-zoomed.png');

// 5) 放大态拖拽平移 → translateX 明显变化
await page.mouse.move(CX, CY);
await page.mouse.down();
await page.mouse.move(CX - 180, CY, { steps: 10 });
await page.mouse.up();
await page.waitForTimeout(300);
s = await zstate(page);
assert(s.tx < -20, `拖拽平移生效（translateX=${s.tx}px）`);
await shot('zoom-3-panned.png');

// 6) 再次双击 → 复位 1×
await page.dblclick('#rs-zoom-img');
await page.waitForTimeout(400);
s = await zstate(page);
assert(!s.zoomed && Math.abs(s.scale - 1) < 0.01, `双击复位 1×（zoomed=${s.zoomed} scale=${s.scale}）`);

// 7) 滚轮缩放 → 放大
await page.mouse.move(CX, CY);
await page.mouse.wheel(0, -500);
await page.waitForTimeout(300);
s = await zstate(page);
assert(s.zoomed && s.scale > 1, `滚轮缩放放大（zoomed=${s.zoomed} scale=${s.scale}）`);

// 8) Esc 关闭 + 解锁；重开后缩放已复位
await page.keyboard.press('Escape');
await page.waitForTimeout(550);
s = await zstate(page);
assert(s.hidden && !s.locked, 'Esc 关闭并解除 rs-lock');
await page.click('.shots [data-zoom]');
await page.waitForTimeout(650);
s = await zstate(page);
assert(!s.zoomed && Math.abs(s.scale - 1) < 0.01, `重开后缩放复位（scale=${s.scale}）`);
await shot('zoom-4-reopen.png');

// 9) 桌面箭头静止自动隐藏（~2.2s 无鼠标活动）→ 一动即回
await page.waitForTimeout(2500);
s = await zstate(page);
assert(s.idle, '鼠标静止后进入 idle（箭头淡出）');
await page.mouse.move(CX + 40, CY + 40);
await page.waitForTimeout(200);
s = await zstate(page);
assert(!s.idle, '鼠标一动即退出 idle（箭头复现）');

// 10) 点背景空白处关闭（图本身不再关闭）
await page.mouse.click(18, 18);
await page.waitForTimeout(500);
s = await zstate(page);
assert(s.hidden, '点背景空白处关闭弹层');

// 11) 浅色主题打开截图
await page.click('#themeBtn');
await page.waitForTimeout(250);
await page.click('.shots [data-zoom]');
await page.waitForTimeout(650);
await shot('zoom-5-light.png');
await page.keyboard.press('Escape');
await page.click('#themeBtn');

// 12) 博客正文多图 → .prose 分组
await page.goto(`${URLBASE}/blog/opencode-cc/`, { waitUntil: 'networkidle' }).catch(() => {});
await page.waitForTimeout(900);
await page.click('.prose img');
await page.waitForTimeout(650);
s = await zstate(page);
assert(!s.hidden && s.open, '正文图点击打开弹层');
assert(/^0\d \/ 0\d$/.test(s.counter), `正文图按 .prose 分组显示卷号（实际 "${s.counter}"）`);
await shot('zoom-6-post.png');
await page.keyboard.press('Escape');

await ctx.close();

// ---------- 移动端 ----------
const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const mp = await mctx.newPage();
await mp.goto(`${URLBASE}/notes/2026-06-10-day/`, { waitUntil: 'networkidle' }).catch(() => {});
await mp.waitForTimeout(900);
await mp.tap('.shots [data-zoom]');
await mp.waitForTimeout(650);
const ms = await zstate(mp);
assert(!ms.hidden && ms.open, '移动端点击缩略图打开弹层');
assert(ms.prevDisplay === 'none' && ms.nextDisplay === 'none', `移动端不显示左右箭头（prev=${ms.prevDisplay} next=${ms.nextDisplay}）`);
assert(!ms.counterHidden, '移动端仍显示卷号（提示位置）');
await mp.screenshot({ path: join(OUT, 'zoom-7-mobile.png') });
await mctx.close();

await browser.close();
server.close();
console.log('\n==== 验证结果 ====');
console.log(results.join('\n'));
console.log(`\n截图目录：${OUT}`);
