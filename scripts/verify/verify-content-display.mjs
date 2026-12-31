import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { renderCard } from '../../src/lib/og/render.ts';
import { navigate } from './search-races.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const a = '/s010-a.webp', b = '/s010-b.webp';
const posts = [
  { id: 'march', title: '三月新篇', date: '2028-03-01' },
  { id: 'leap', title: '闰日子文', date: '2028-02-29', updated: '2028-03-01' },
  { id: 'year', title: '元旦系列', date: '2028-01-01' },
];
const notes = [
  { id: 'album', date: '2030-01-03', title: '', images: [a, b, a] },
  { id: '2028-03-01', date: '2028-03-01', title: '', body: '三月的第一条随心，保留正文。' },
  { id: 'null-text', date: '2028-02-29', title: null, body: '闰日的随心。' },
  { id: 'null-image', date: '2028-02-28', title: null, images: [b] },
  { id: 'missing-image-title', date: '2028-02-01', images: [a, b] },
  { id: 'new-year', date: '2028-01-01', body: '新年第一条随心。' },
  { id: 'named-text', date: '2027-12-31', title: '原题 · 文字 ' + 'NarrowScreen'.repeat(4), body: '独立于标题的正文。' },
  { id: 'named-image', date: '2027-12-30', title: '原题 · 图片', images: [b, a, b, a] },
];
const homeMode = process.argv.includes('--home-settings');
const calendarConfig = { kicker: '个人数字星球 · 阅读 · 记录', meta: { vol: '37', year: '2042' } };

function addSamples(group, env, config) {
  const hashes = {};
  function write(file, text) {
    writeFileSync(file, text, { flag: 'wx' });
    hashes[file] = digest(readFileSync(file));
  }
  for (const [file, source] of [[a, 'Bookmarks _ X.webp'], [b, 'The Creation of Orange cat.webp']]) {
    copyFileSync('src/assets/bg/' + source, 'public' + file);
    hashes['public' + file] = digest(readFileSync('public' + file));
  }
  const file = 'src/data/home.json';
  if (config) {
    const home = JSON.parse(readFileSync(file));
    writeFileSync(file, JSON.stringify({ ...home, kicker: config.kicker, meta: { ...home.meta, ...config.meta } }));
  }
  hashes[file] = digest(readFileSync(file));
  for (const { id, title, date, updated } of posts) {
    const fields = id === 'leap' ? [`updated: "${updated}"`, 'parent: year']
      : id === 'year' ? ["updated: ''"] : [];
    write(`src/content/posts/${id}.mdoc`, [
      '---', 'title: ' + title, 'date: ' + (id === 'march' ? JSON.stringify(date) : date),
      ...fields, '---', '正文' + title, '',
    ].join('\n'));
  }
  write('src/content/notes/hidden.mdoc',
    '---\nslug: calendar-draft\ntitle: 不公开的日历样本\ndate: 2031-01-01\ndraft: true\n---\n草稿独有文字\n');
  for (const { id, title, date, images, body } of group) {
    if (id === 'album') {
      write('src/content/notes/album.mdoc', [
        '---', 'title: ""', 'date: 2030-01-03', '"images": # 相册',
        '  - "' + a + '"', '  - "' + b + '" # 中间', '  - "' + a + '"', '---', '',
      ].join('\n'));
      if (env.TZ === 'UTC') {
        rmSync('public' + b);
        const failed = spawnSync('npm', ['run', 'build'], { env, encoding: 'utf8' });
        const log = failed.stdout + failed.stderr;
        assert.equal(failed.status, 1, log);
        assert.match(log, /album\.mdoc\s+L6\s+\[missing-image\]\s+\/s010-b\.webp/);
        assert.ok(!existsSync('dist'));
        console.log(log);
        copyFileSync(join(root, 'src/assets/bg/The Creation of Orange cat.webp'), 'public' + b);
        assert.equal(digest(readFileSync('public' + b)), hashes['public' + b]);
      }
      continue;
    }
    const fields = ['---', 'slug: ' + id, 'date: ' + (body ? JSON.stringify(date) : date)];
    if (title !== undefined) fields.push('title: ' + JSON.stringify(title));
    if (images) fields.push('images: ' + JSON.stringify(images));
    write(`src/content/notes/${id === '2028-03-01' ? 'empty-text' : id}.mdoc`,
      [...fields, '---', body ?? '', ''].join('\n'));
  }
  return hashes;
}

const site = 'https://ruansilver.com';
const read = path => readFileSync(join('dist', path));
const noteDate = date => date.replaceAll('-', ' / ');
const postDate = date => date.replaceAll('-', '.');

async function verifyCards({ kicker, meta }) {
  const hashes = {};
  async function check(file, options) {
    const png = read(file);
    const { format, width, height } = await sharp(png).metadata();
    assert.deepEqual([format, width, height], ['png', 1200, 630]);
    const pixels = async data => digest(await sharp(data).raw().toBuffer());
    assert.equal(await pixels(png), await pixels(await renderCard(options)), file);
    hashes[file] = digest(png);
  }
  await check('og/default.png', { kicker, title: '设计 · 思考 · 记录', meta: `VOL.${meta.vol} · ${meta.year}` });
  for (const post of posts) {
    await check(`og/post/${post.id}.png`, {
      kicker: '个人数字星球 · 展示分析', title: post.title, meta: 'VOL.01 · ' + postDate(post.date).slice(0, 7),
    });
  }
  return hashes;
}

function verifyDraftExcluded() {
  assert.ok(!existsSync('dist/notes/calendar-draft'));
  const files = readdirSync('dist', { recursive: true });
  const fragments = files.filter(path => path.endsWith('.pf_fragment'));
  assert.ok(fragments.length);
  for (const path of files.filter(path => /\.(html|xml)$/.test(path)).concat(fragments)) {
    const bytes = read(path);
    const text = path.endsWith('.pf_fragment') ? gunzipSync(bytes).toString() : bytes.toString();
    assert.doesNotMatch(text, /calendar-draft|不公开的日历样本|草稿独有文字/, path);
  }
  return fragments.length;
}

async function verifyFeed(page, group) {
  const items = await page.evaluate(xml => {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.querySelector('parsererror')) throw Error('RSS 解析失败');
    return [...doc.querySelectorAll('item')].map(item =>
      Object.fromEntries([...item.children].map(node => [node.tagName, node.textContent])));
  }, read('rss.xml').toString());
  const checked = {};
  function check(path, title, description, date) {
    const matches = items.filter(item => item.link === site + path);
    assert.equal(matches.length, 1, path);
    const item = matches[0];
    assert.deepEqual([item.title, item.description, item.pubDate], [title, description, new Date(date).toUTCString()], path);
    checked[path] = item;
  }
  for (const post of posts) {
    check(`/blog/${post.id}/`, post.id === 'leap' ? '元旦系列 · 闰日子文' : post.title, undefined, post.date);
  }
  for (const note of group) check(`/notes/${note.id}/`, note.title || '随心', note.body, note.date);
  return checked;
}

async function verifyMetadata(page, entry, isPost) {
  const canonical = `${site}/${isPost ? 'blog' : 'notes'}/${entry.id}/`;
  const image = site + (isPost ? `/og/post/${entry.id}.png` : '/og/default.png');
  const title = entry.title || '随心';
  const full = title + ' · ruansilver';
  const description = entry.title || entry.body || '随心记录';
  const published = entry.date + 'T00:00:00.000Z';
  const modified = (entry.updated || entry.date) + 'T00:00:00.000Z';
  const head = await page.evaluate(() => {
    const meta = key => document.querySelector(`meta[name="${key}"],meta[property="${key}"]`)?.content;
    const graph = JSON.parse(document.querySelector('script[type="application/ld+json"]').textContent)['@graph'];
    const article = graph.find(node => node['@type'] === 'BlogPosting' || node['@type'] === 'SocialMediaPosting');
    return {
      url: [document.querySelector('link[rel="canonical"]').href, meta('og:url'), article.mainEntityOfPage],
      titles: [document.title, meta('og:title'), meta('twitter:title'), article.headline, article.name],
      descriptions: [meta('description'), meta('og:description'), meta('twitter:description'), article.description],
      images: [meta('og:image'), meta('twitter:image'), article.image],
      dates: [meta('article:published_time'), meta('article:modified_time'), article.datePublished, article.dateModified],
      type: article['@type'],
    };
  });
  assert.deepEqual(head, {
    url: [canonical, canonical, canonical], titles: [full, full, full, title, title],
    descriptions: Array(4).fill(description), images: Array(3).fill(image),
    dates: [published, modified, published, modified], type: isPost ? 'BlogPosting' : 'SocialMediaPosting',
  }, canonical);
}

// Chrome 会自动拆开嵌套的 a，先在两份列表原文中核对开闭顺序。
function verifyAnchorPairs(file) {
  const html = read(file).toString().replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  let open = false;
  for (const [, slash] of html.matchAll(/<(\/?)a(?=\s|>)/gi)) {
    assert.equal(open, !!slash, file + ' 链接嵌套或闭合错误');
    open = !slash;
  }
  assert.equal(open, false, file + ' 链接未闭合');
}

async function verifyNote(page, row, note, view) {
  const home = view === 'home';
  const date = home ? noteDate(note.date).slice(7) : noteDate(note.date);
  const href = `/notes/${note.id}/`;
  assert.equal(await row.locator('.when').innerText(), date);
  if (view === 'detail') {
    assert.equal(await row.locator('a.when, a .when, .when a').count(), 0);
  } else {
    const links = await row.locator('a:not(.prose a)').evaluateAll(nodes =>
      nodes.map(el => [el.matches('.when'), el.innerText, el.getAttribute('href')]));
    const expected = [[true, date, href]];
    if (note.title) expected.push([false, note.title, href]);
    assert.deepEqual(links, expected, view + ' ' + href);
  }
  if (home) {
    assert.equal(await row.locator('p').innerText(), note.title || note.body || '');
  } else {
    assert.equal((await row.locator('.prose').innerText()).trim(), note.body || '');
    if (note.title) await row.getByText(note.title, { exact: true }).waitFor();
  }
  const images = note.images ?? [];
  const shots = row.locator('[data-zoom]');
  assert.ok(await shots.evaluateAll(nodes => nodes.every(el => !el.closest('a'))), view + ' ' + href);
  assert.deepEqual(await shots.evaluateAll(nodes => nodes.map(el => el.dataset.full)), home ? images.slice(0, 3) : images);
  if (images.length) {
    await shots.first().waitFor();
    await shots.evaluateAll(nodes => Promise.all(nodes.map(el => {
      const img = new Image();
      img.src = getComputedStyle(el).backgroundImage.match(/^url\("(.+)"\)$/)[1];
      if (new URL(img.src).pathname !== el.dataset.full) throw Error('缩略图地址不符');
      return img.decode();
    })));
  }
  if (note.id === 'album') {
    const url = page.url();
    await shots.last().click();
    const dialog = page.getByRole('dialog', { name: '图片查看' });
    await dialog.waitFor();
    assert.equal(await dialog.locator('.rs-zoom-count').innerText(), '03 / 03');
    const path = await dialog.locator('#rs-zoom-img').evaluate(async img => {
      await img.decode();
      return new URL(img.currentSrc).pathname;
    });
    assert.equal(path, a);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(page.url(), url);
    assert.ok(await shots.last().evaluate(el => el === document.activeElement));
  }
}

async function verifyPages(browser, origin, group) {
  verifyAnchorPairs('index.html');
  verifyAnchorPairs('notes/index.html');
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  page.setDefaultTimeout(8000);
  const errors = [], pending = [], received = {};
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://**', route => route.abort());
  page.on('response', response => {
    const { pathname, origin: host } = new URL(response.url());
    if (host !== origin || !['document', 'fetch', 'image', 'script'].includes(response.request().resourceType())) return;
    if (!pathname.endsWith('/') && ![a, b].includes(pathname) && !pathname.startsWith('/_astro/Base.')) return;
    pending.push(response.body().then(bytes => {
      assert.equal(response.status(), 200);
      const file = pathname.endsWith('/') ? pathname + 'index.html' : pathname;
      assert.equal(digest(bytes), digest(read(file)), file);
      received[pathname] = digest(bytes);
    }).catch(error => errors.push(error.message)));
  });

  const go = async path => {
    const response = await page.goto(origin + path);
    assert.equal(response.status(), 200, path);
    await page.waitForFunction(() => window.__rsReady);
  };
  await go('/');
  assert.deepEqual(await page.locator('.entry .meta').allInnerTexts(),
    posts.map(post => '展示分析 · ' + noteDate(post.date).slice(7)));
  const top = group.slice(0, 3);
  assert.equal(await page.locator('.note').count(), 3);
  for (const [i, note] of top.entries()) await verifyNote(page, page.locator('.note').nth(i), note, 'home');
  await navigate(page, () => page.getByRole('link', { name: '进入随心时间线' }).click(), '/notes/');
  for (const [i, note] of group.entries()) await verifyNote(page, page.locator('.note').nth(i), note, 'timeline');
  for (const note of group) {
    await go(`/notes/${note.id}/`);
    await verifyNote(page, page.getByRole('main'), note, 'detail');
    await verifyMetadata(page, note, false);
  }
  await navigate(page, () => page.locator('.backto').click(), '/notes/');
  await go('/blog/');
  assert.deepEqual((await page.locator('.card .cmeta').allInnerTexts()).slice(0, 2),
    ['2028.03.01', '2028.01.01 · 1 章 2 篇']);
  assert.equal(await page.locator('.card[href="/blog/leap/"]').count(), 0);
  await navigate(page, () => page.locator('.card[href="/blog/year/"]').click(), '/blog/year/');
  assert.equal(await page.locator('.subwall .cmeta').innerText(), '2028.02.29');
  assert.equal(await page.locator('.pmeta').innerText(), '2028.01.01');
  await verifyMetadata(page, posts[2], true);
  await navigate(page, () => page.locator('.subwall .card').click(), '/blog/leap/');
  assert.equal(await page.locator('.pmeta').innerText(), '2028.02.29 · 更新 2028.03.01 · 系列「元旦系列」');
  await verifyMetadata(page, posts[1], true);
  await go('/blog/march/');
  assert.equal(await page.locator('.pmeta').innerText(), '2028.03.01');
  await verifyMetadata(page, posts[0], true);

  // 最后一批的长标题已进入首页前三。连验列表、详情与固定顶栏下的返回入口。
  if (top.some(note => note.id === 'named-text')) {
    await page.setViewportSize({ width: 320, height: 740 });
    await go('/');
    const path = '/notes/named-text/';
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    assert.ok(await fits());
    await navigate(page, () => page.locator(`.note > p > a[href="${path}"]`).click(), path);
    assert.ok(await fits());
    const back = await page.locator('.backto').boundingBox();
    const nav = await page.locator('#nav').boundingBox();
    assert.ok(back.height >= 44 && back.y >= nav.y + nav.height);
    await navigate(page, () => page.locator('.backto').click(), '/notes/');
    assert.ok(await fits());
    await navigate(page, () => page.locator('.note .when').first().press('Enter'), `/notes/${top[0].id}/`);
  }
  const rss = await verifyFeed(page, group);
  await Promise.all(pending);
  assert.deepEqual(errors, []);
  for (const path of ['/', '/notes/', '/blog/', ...Object.keys(rss)]) assert.ok(received[path], path);
  assert.ok(Object.keys(received).some(path => path.startsWith('/_astro/Base.')));
  await page.close();
  return { home: top.map(note => note.id), received, rss };
}

const root = process.cwd();
async function run(browser, group, zone, config = calendarConfig) {
  const work = mkdtempSync(join(tmpdir(), 'ruansilver-display-'));
  const startedAt = new Date().toISOString();
  let server;
  try {
    for (const name of ['src', 'public', 'scripts', 'node_modules', 'package.json', 'package-lock.json',
      'astro.config.mjs', 'markdoc.config.mjs', 'tsconfig.json']) {
      cpSync(name, join(work, name), {
        recursive: true, verbatimSymlinks: true,
        filter: path => !/^node_modules[/\\]\.(astro|cache|vite|mf)$/.test(path),
      });
    }
    process.chdir(work);
    const env = { ...process.env, TZ: zone };
    const expected = config ?? JSON.parse(readFileSync('src/data/home.json'));
    const inputs = addSamples(group, env, config);
    const tz = execFileSync(process.execPath, ['-p', 'Intl.DateTimeFormat().resolvedOptions().timeZone'], { env }).toString().trim();
    assert.equal(tz, zone);
    console.log('构建', tz, '首页随心', group.slice(0, 3).map(n => n.id));
    execFileSync('npm', ['run', 'build'], { env, stdio: 'inherit' });
    const fragments = verifyDraftExcluded();
    const cards = await verifyCards(expected);
    // 静态服务在导入时记录当前副本的 dist。
    const { createStaticServer } = await import(`./verify-immersive-entry-seo-performance.mjs?build=${work}`);
    server = createStaticServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const pages = await verifyPages(browser, origin, group);
    if (homeMode) {
      const { verifyHomeSettings } = await import('./home-settings-ui.mjs');
      pages.settings = await verifyHomeSettings(browser, origin, expected);
    }
    return { tz, startedAt, finishedAt: new Date().toISOString(), inputs, fragments, cards, ...pages };
  } finally {
    server?.close();
    process.chdir(root);
    rmSync(work, { recursive: true, force: true });
  }
}

const browser = await chromium.launch({ channel: 'chrome', args: ['--no-proxy-server'] });
const report = { node: process.version, chrome: browser.version(), builds: [] };
try {
  if (homeMode) {
    // 最后一份直接使用单例原件，确保恢复时没有沿用测试值。
    for (const config of [
      { kicker: '设计 · 思考 · 记录', meta: { vol: '02', year: '2027', coords: 'N12°34′ · E098°56′' } },
      { kicker: '随笔', meta: { vol: '02', year: '2027', coords: '' } },
      { kicker: '设计·思考··' + 'NarrowScreen'.repeat(4) + '·记录', meta: { vol: '007', year: '2027', coords: '   ' } },
      null,
    ]) report.builds.push(await run(browser, notes, 'Asia/Singapore', config));
    assert.equal(report.builds.at(-1).inputs['src/data/home.json'], digest(readFileSync('src/data/home.json')));
  } else {
    for (const group of [notes, notes.slice(3), notes.slice(5)]) {
      // 主批含全部八种组合，再移除更新的条目，让其余样本真正进入首页前三。
      let first;
      for (const zone of ['UTC', 'Asia/Singapore', 'America/Los_Angeles']) {
        const result = await run(browser, group, zone);
        first ??= result;
        for (const key of ['inputs', 'cards', 'rss']) assert.deepEqual(result[key], first[key], zone + ' ' + key);
        report.builds.push(result);
      }
    }
  }
  mkdirSync('output/playwright', { recursive: true });
  const name = homeMode ? 'home-settings' : 'content-display';
  writeFileSync(`output/playwright/${name}.json`, JSON.stringify(report, null, 2) + '\n');
  console.log(homeMode ? '✓ 首页设置、页面往返、移动目录与分享卡通过'
    : '✓ 三时区的内容日期、随心摘要与图组、详情元数据、文章与默认分享卡、RSS 及草稿排除通过');
} finally {
  await browser.close();
}
