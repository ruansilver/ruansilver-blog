import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { navigate } from './search-races.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function verifyLayout(page, width, height) {
  await page.setViewportSize({ width, height });
  const layout = await page.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const corner = rect('.corner.br'), cue = rect('.scrollcue'), kicker = rect('.kicker');
    return {
      width: document.documentElement.scrollWidth,
      inBounds: corner.left >= 0 && corner.right <= innerWidth && kicker.left >= 0 && kicker.right <= innerWidth,
      clear: corner.top > rect('.hero-tools').bottom && (corner.left > cue.right || corner.top > cue.bottom),
      lines: Math.round(kicker.height / parseFloat(getComputedStyle(document.querySelector('.kicker')).lineHeight)),
    };
  });
  assert.equal(layout.width, width);
  assert.ok(layout.inBounds && layout.clear, JSON.stringify({ width, height, layout }));
  assert.equal(await page.locator('#menuBtn').isVisible(), width <= 860);
  return { ...layout, height };
}

export async function verifyHomeSettings(browser, origin, { kicker, meta }) {
  const label = `VOL.${meta.vol} / ${meta.year}`;
  const coords = meta.coords?.trim();
  const paths = [], received = {}, pending = [], errors = [];
  const files = readdirSync('dist', { recursive: true }).filter(file => /\.(html|xml|js|json|css)$/.test(file));
  // 共用脚本、其他页面与目录都不能携带首页专用的测试坐标。
  for (const file of files) {
    const text = readFileSync(join('dist', file), 'utf8');
    const marker = 'N12°34′ · E098°56′';
    assert.equal(text.split(marker).length - 1, file === 'index.html' && coords === marker ? 1 : 0, file);
    if (file.endsWith('.html') && !file.startsWith('admin/')) {
      const hosts = !['clock/index.html', 'focus/index.html'].includes(file);
      assert.equal(text.includes('class="corner br mono"'), hosts, file);
      assert.equal(text.includes('class="corner-coords"'), file === 'index.html' && !!coords, file);
    }
  }

  async function visit(page, path) {
    const response = await page.goto(origin + path);
    assert.equal(response.status(), 200);
    const file = path.endsWith('/') ? path + 'index.html' : path;
    received[path] = digest(await response.body());
    assert.equal(received[path], digest(readFileSync(join('dist', file))));
    await page.waitForFunction(() => window.__rsReady && window.firstPageLoaded);
  }
  async function check(page, path) {
    const home = path === '/';
    const immersive = ['/clock/', '/focus/'].includes(path);
    assert.equal(new URL(page.url()).pathname, path);
    assert.equal(await page.locator('html.rs-lock, #rs-menu:visible').count(), 0);
    assert.deepEqual(await page.locator('.mnav-head span:last-child').allTextContents(), immersive ? [] : [label]);
    const corner = await page.locator('.corner.br').allInnerTexts();
    assert.deepEqual(corner, immersive ? [] : [home && coords ? label + '\n' + coords : label], path);
    assert.equal(await page.locator('.corner.br:visible').count(), immersive ? 0 : 1);
    if (!immersive) assert.equal(await page.locator('.foot > span:last-child').innerText(), '© 2026 ruansilver');
    if (home) {
      assert.ok(await page.locator('#loader').isHidden());
      assert.equal(await page.locator('.kicker').innerText(), kicker);
      assert.equal(await page.locator('.corner-coords').count(), coords ? 1 : 0);
      const emphasis = kicker.split('·')[1]?.trim();
      const bold = await page.locator('.kicker b').allInnerTexts();
      assert.deepEqual(bold.map(text => text.trim()), emphasis ? [emphasis] : []);
      if (emphasis) assert.ok(await page.locator('.kicker b').evaluate(el => {
        const style = getComputedStyle(el);
        return style.fontWeight === '600' && style.color !== getComputedStyle(el.parentElement).color;
      }));
    } else if (coords) assert.ok(!(await page.locator('body').textContent()).includes(coords));
    paths.push(path);
  }
  async function open(options) {
    const page = await browser.newPage(options);
    page.setDefaultTimeout(10000);
    await page.addInitScript(() => {
      document.addEventListener('astro:page-load', () => { window.firstPageLoaded = true; }, { once: true });
    });
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://**', route => route.abort());
    page.on('response', response => {
      const url = new URL(response.url());
      const type = response.request().resourceType();
      if (url.origin !== origin || !(type === 'script' || type === 'stylesheet'
          || (type === 'fetch' && url.pathname.endsWith('/')))) return;
      const path = decodeURIComponent(url.pathname);
      pending.push(response.body().then(bytes => {
        received[path] = digest(bytes);
        const file = path.endsWith('/') ? path + 'index.html' : path;
        assert.equal(received[path], digest(readFileSync(join('dist', file))), path);
      }).catch(error => errors.push(path + ' ' + error.message)));
    });
    await visit(page, '/');
    return page;
  }

  const desktop = await open({ viewport: { width: 1280, height: 850 } });
  await desktop.locator('#loader.up').waitFor({ state: 'attached' });
  const loader = await desktop.locator('.loader-meta').textContent();
  assert.equal(loader, `VOL.${meta.vol} — ${meta.year} · 个人数字星球`);
  await desktop.locator('#loader').waitFor({ state: 'hidden' });
  await check(desktop, '/');
  const layouts = [await verifyLayout(desktop, 1280, 850)];
  await navigate(desktop, () => desktop.getByRole('link', { name: /三月新篇/ }).click(), '/blog/march/');
  await check(desktop, '/blog/march/');
  await navigate(desktop, () => desktop.goBack(), '/');
  await check(desktop, '/');
  for (const id of ['clock', 'focus']) {
    await navigate(desktop, () => desktop.locator(`.hero-tool[href="/${id}/"]`).click(), `/${id}/`);
    await check(desktop, `/${id}/`);
    await navigate(desktop, () => desktop.locator(`#${id}-back`).click(), '/');
    await check(desktop, '/');
  }
  for (const path of ['/blog/', '/notes/album/', '/about/', '/star/', '/404.html']) {
    await visit(desktop, path);
    await check(desktop, path);
  }
  await Promise.all(pending);
  await desktop.close();

  const page = await open({ hasTouch: true, reducedMotion: 'reduce', viewport: { width: 320, height: 844 } });
  await check(page, '/');
  for (const [width, height] of [[320, 640], [320, 844], [390, 844], [860, 844]]) {
    layouts.push(await verifyLayout(page, width, height));
  }
  if (kicker.includes('NarrowScreen')) assert.ok(layouts[1].lines > 1);
  const menu = page.getByRole('button', { name: '站内目录' });
  async function openMenu() {
    await menu.press('Enter');
    await page.locator('html.rs-lock .mnav-head').waitFor();
    assert.ok(await menu.evaluate(el => el.matches(':focus')));
    assert.equal(await page.locator('.mnav-head span:last-child').innerText(), label);
    assert.ok(await page.locator('.corner.br').isHidden());
    assert.equal(await page.locator('.mnav-panel').evaluate(el => el.scrollWidth), page.viewportSize().width);
  }
  await openMenu();
  await page.setViewportSize({ width: 861, height: 844 });
  // 媒体查询先隐藏目录，等 change 回调真正收起它再核对滚动锁。
  await page.locator('#rs-menu[hidden]').waitFor({ state: 'attached' });
  await check(page, '/');
  layouts.push(await verifyLayout(page, 861, 844));
  await page.setViewportSize({ width: 320, height: 844 });
  await openMenu();
  await navigate(page, () => page.locator('.mnav-list a[href="/notes/"]').click(), '/notes/');
  await check(page, '/notes/');
  for (const [action, path] of [['goBack', '/'], ['goForward', '/notes/'], ['goBack', '/']]) {
    await navigate(page, () => page[action](), path);
    await check(page, path);
  }
  await page.setViewportSize({ width: 844, height: 390 });
  await navigate(page, () => page.locator('.hero-tool[href="/transfer/"]').click(), '/transfer/');
  await check(page, '/transfer/');
  const corner = page.locator('.corner.br');
  const { x, y } = await corner.boundingBox();
  assert.deepEqual([x, y], [84, 24]);
  await page.getByRole('button', { name: '使用系统键盘', exact: true }).click();
  const input = page.getByRole('textbox', { name: '房间码', exact: true });
  await input.focus();
  await corner.waitFor({ state: 'hidden' });
  await input.blur();
  await corner.waitFor();
  await navigate(page, () => page.goBack(), '/');
  await check(page, '/');
  await Promise.all(pending);
  await page.close();
  assert.deepEqual(errors, []);
  for (const path of paths) assert.ok(received[path], path);
  assert.ok(Object.keys(received).some(path => path.startsWith('/_astro/Base.')));
  assert.ok(Object.keys(received).some(path => path.endsWith('.css')));
  return { kicker, meta, loader, layouts, paths, received, files: files.length };
}
