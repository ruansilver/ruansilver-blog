import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { navigate, verifySearchRaces } from './search-races.mjs';

const a = '/s010-a.webp', b = '/s010-b.webp';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function addAlbums() {
  copyFileSync('src/assets/bg/Bookmarks _ X.webp', 'public' + a);
  copyFileSync('src/assets/bg/The Creation of Orange cat.webp', 'public' + b);
  const files = {
    'notes/album.mdoc': [
      '---', 'title: ""', 'date: 2030-01-03', '"images": # 相册',
      '  - "' + a + '"', '  - "' + b + '" # 中间', '  - "' + a + '"', '---',
    ],
    'notes/long-album.mdoc': [
      '---', 'date: 2030-01-02', 'images: ' + JSON.stringify([b, a, b, a]), '---', '独立相册',
    ],
    'posts/zoom.mdoc': [
      '---', 'title: 图组顺序', 'date: 2030-01-03', '---',
      '![开头](' + a + ')', '', '[![链接图](' + b + ')](/notes/)', '',
      '![中间](' + b + ')', '', '{% youtube id="placeholder" /%}', '', '![结尾](' + a + ')',
    ],
  };
  for (const [file, lines] of Object.entries(files)) {
    writeFileSync('src/content/' + file, lines.join('\n') + '\n', { flag: 'wx' });
  }
}

async function verifyAlbum(page, items, paths, captions = paths.map(() => '')) {
  const dialog = page.getByRole('dialog', { name: '图片查看' });
  const zoom = page.locator('#rs-zoom-img');
  const last = paths.length - 1;
  const album = await items.evaluateAll(elements => elements.map(el =>
    el.tagName === 'IMG' ? new URL(el.currentSrc).pathname : el.dataset.full));
  assert.deepEqual(album, paths);
  const readings = [];
  async function check(index) {
    await dialog.waitFor();
    await zoom.evaluate(img => img.decode());
    const current = await zoom.evaluate(img => [new URL(img.currentSrc).pathname, img.alt]);
    assert.deepEqual(current, [paths[index], captions[index]]);
    const counter = await dialog.locator('.rs-zoom-count').innerText();
    assert.equal(counter, '0' + (index + 1) + ' / 0' + paths.length);
    assert.equal(await dialog.locator('.rs-zoom-alt').textContent(), captions[index]);
    assert.equal(await page.locator('html.rs-lock').count(), 1);
    readings.push([counter, ...current]);
  }
  async function close() {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('html.rs-lock').count(), 0);
  }

  await items.first().click();
  await check(0);
  await page.keyboard.press('Shift+Tab');
  assert.ok(await dialog.getByRole('button', { name: '下一张' }).evaluate(el => el.matches(':focus')));
  await page.keyboard.press('Tab');
  assert.ok(await dialog.getByRole('button', { name: '关闭大图' }).evaluate(el => el.matches(':focus')));
  await page.keyboard.press('ArrowLeft');
  await check(last);
  await close();
  await items.last().click();
  await check(last);
  await page.keyboard.press('/');
  assert.equal(await page.getByRole('searchbox').count(), 0);
  await dialog.getByRole('button', { name: '下一张' }).click();
  await check(0);
  await dialog.getByRole('button', { name: '上一张' }).click();
  await check(last);
  await page.keyboard.press('ArrowLeft');
  await check(last - 1);
  await page.keyboard.press('ArrowRight');
  await check(last);
  await close();
  if (await items.first().getAttribute('data-zoom') !== null) {
    for (const key of ['Enter', 'Space']) {
      for (const index of [0, last]) {
        await items.nth(index).press(key);
        await check(index);
        await close();
        assert.ok(await items.nth(index).evaluate(el => el.matches(':focus')));
      }
    }
  }
  return { album, readings };
}

async function verifyPages(browser, origin) {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  const albums = {}, received = {}, pending = [], errors = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://**', route => route.abort());
  await page.route('https://i.ytimg.com/**', route => route.fulfill({ path: 'public' + b, contentType: 'image/webp' }));
  page.context().on('response', response => {
    const url = new URL(response.url());
    const path = url.pathname;
    // Chrome 的预取也返回 200，Playwright 读到的预取正文为空。只对实际导航响应取摘要。
    if (path.endsWith('/') && !['document', 'fetch'].includes(response.request().resourceType())) return;
    if (url.origin !== origin || !(/^\/(pagefind\/|_astro\/Base\.)/.test(path)
      || path.endsWith('/') || [a, b].includes(path))) return;
    pending.push(response.body().then(body => {
      received[path] = { status: response.status(), sha256: digest(body) };
    }).catch(error => errors.push(path + ' ' + error.message)));
  });

  const shots = index => page.locator('.shots').nth(index).locator('[data-zoom]');
  await page.goto(origin + '/');
  albums.home = await verifyAlbum(page, shots(0), [a, b, a]);
  albums.preview = await verifyAlbum(page, shots(1), [b, a, b]);
  await navigate(page, () => page.locator('.more[href="/notes/"]').click(), '/notes/');
  albums.timeline = await verifyAlbum(page, shots(0), [a, b, a]);
  albums.full = await verifyAlbum(page, shots(1), [b, a, b, a]);
  await navigate(page, () => page.goBack(), '/');

  // 同一文档从目录进入搜索，检查焦点与两层锁，再用真实 Pagefind 返回文章。
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#menuBtn').click();
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await page.keyboard.press('Shift+Tab');
  assert.ok(await page.getByRole('button', { name: '关闭搜索' }).evaluate(el => el.matches(':focus')));
  await page.keyboard.press('Tab');
  assert.ok(await page.getByRole('searchbox').evaluate(el => el.matches(':focus')));
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('html.rs-lock #rs-menu:visible').count(), 1);
  assert.ok(await page.locator('#searchBtn').evaluate(el => el.matches(':focus')));
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('html.rs-lock').count(), 0);
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.keyboard.press('/');
  await page.getByRole('searchbox').fill('图组顺序');
  const result = page.locator('a.rs-result[href="/blog/zoom/"]');
  await result.waitFor();
  assert.equal(await page.locator('html.rs-lock').count(), 1);
  await navigate(page, () => result.click(), '/blog/zoom/');
  assert.equal(await page.locator('html.rs-lock').count(), 0);
  assert.equal(await page.locator('.prose a img, .prose .embed img').count(), 2);
  const images = page.locator('.prose img:is([alt="开头"], [alt="中间"], [alt="结尾"])');
  await images.evaluateAll(elements => Promise.all(elements.map(img => img.decode())));
  albums.body = await verifyAlbum(page, images, [a, b, a], ['开头', '中间', '结尾']);

  await page.goto(origin + '/notes/album/');
  albums.detail = await verifyAlbum(page, shots(0), [a, b, a]);
  // 保持实际 A、B、A 不变，在它们前面加一个无效缩略图。
  await shots(0).first().evaluate(el => {
    const blank = el.cloneNode();
    blank.dataset.full = '';
    el.before(blank);
  });
  await shots(0).first().press('Enter');
  assert.equal(await page.locator('#rs-zoom').isVisible(), false);
  await shots(0).last().click();
  assert.equal(await page.locator('.rs-zoom-count').innerText(), '03 / 03');
  await page.keyboard.press('Escape');

  await Promise.all(pending);
  assert.deepEqual(errors, []);
  for (const path of ['/', '/notes/', '/notes/album/', '/blog/zoom/', a, b,
    '/pagefind/pagefind.js', '/pagefind/pagefind-entry.json']) assert.ok(received[path], path);
  for (const prefix of ['/_astro/Base.', '/pagefind/index/', '/pagefind/fragment/']) {
    assert.ok(Object.keys(received).some(path => path.startsWith(prefix)), prefix);
  }
  for (const [path, response] of Object.entries(received)) {
    const file = join('dist', path, path.endsWith('/') ? 'index.html' : '');
    assert.deepEqual(response, { status: 200, sha256: digest(readFileSync(file)) }, path);
  }
  await page.close();
  return { albums, received, errors };
}

const root = process.cwd();
const work = mkdtempSync(join(tmpdir(), 'ruansilver-search-zoom-'));
const report = { startedAt: new Date().toISOString() };
let browser, server;
try {
  for (const name of ['src', 'public', 'scripts', 'node_modules', 'package.json', 'package-lock.json',
    'astro.config.mjs', 'markdoc.config.mjs', 'tsconfig.json']) {
    cpSync(name, join(work, name), {
      recursive: true, verbatimSymlinks: true,
      filter: path => !/^node_modules[/\\]\.(astro|cache|vite|mf)$/.test(path),
    });
  }
  process.chdir(work);
  addAlbums();
  execFileSync('npm', ['run', 'build'], { stdio: 'inherit' });
  const { createStaticServer } = await import('./verify-immersive-entry-seo-performance.mjs');
  server = createStaticServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ channel: 'chrome', args: ['--no-proxy-server'] });
  report.chrome = browser.version();
  report.pages = await verifyPages(browser, origin);
  report.search = await verifySearchRaces(browser, origin);
  report.finishedAt = new Date().toISOString();
  const out = join(root, 'output/playwright');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'search-zoom.json'), JSON.stringify(report, null, 2) + '\n');
  console.log('✓ 真实搜索、搜索乱序与换页、重复图片定位和键盘操作通过');
} finally {
  await browser?.close();
  server?.close();
  process.chdir(root);
  rmSync(work, { recursive: true, force: true });
}
