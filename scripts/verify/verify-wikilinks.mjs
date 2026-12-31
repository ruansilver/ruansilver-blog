import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const layoutUrl = 'https://cdn.jsdelivr.net/npm/d3-force@3/+esm';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const post = '/blog/x/', note = '/notes/x/', target = '/blog/target/', guide = '/notes/guide/';

// 每条样本同时声明正文应渲染的链接（含重复与自链）。反链和列表从预期路径独立计算。
function fixtures(mode) {
  const rows = [];
  function add(url, title, body, hrefs = [], extra = {}) {
    rows.push({ url, title, body, hrefs, ...extra });
  }
  if (mode === 'empty') {
    add(post, '文章甲', '独立文章');
    add(note, '随心乙', '独立随心');
    return rows;
  }
  add(target, '唯一目标', '目标正文');
  const both = mode === 'both';
  add(post, '文章甲', mode === 'note' ? '文章正文' : '[[target]] [[TARGET|再读]]' + (both ? ' [[随心乙]] [[文章甲]]' : ''),
    mode === 'note' ? [] : both ? [target, target, note, post] : [target, target]);
  add(note, '随心乙', mode === 'post' ? '随心正文' : '[[target]]' + (both ? ' [[文章甲]] [[随心乙]]' : ''),
    mode === 'post' ? [] : both ? [target, post, note] : [target]);
  add('/blog/third/', '第三篇', '[[文章甲]] [[随心乙]] [[x]]', [post, note, post]);
  if (!both) return rows;

  add(guide, 'Café', '独立目标');
  add('/blog/child/', '纯结构', '子文', [], { parent: 'x' });
  add('/blog/overlap/', '关系重合', '[[x]]', [post], { parent: 'x' });
  add('/blog/draft/', '草稿', '[[target]]', [target], { draft: true });
  const wiki = '[[guide]]', md = '[阅读](./guide.md)', tag = '{% wikilink to="guide" %}阅读{% /wikilink %}';
  const example = [wiki, md, tag].join(' ');
  for (const [dir, prefix] of [['blog', 'p'], ['notes', 'n']]) {
    const path = name => '/' + dir + '/' + prefix + '-' + name + '/';
    add(path('inline'), prefix + '行内', '`' + example + '`');
    add(path('code'), prefix + '围栏', '```md\n' + example + '\n```');
    add(path('tag'), prefix + '标签', tag, [guide]);
    add(path('wiki'), prefix + '双链', wiki, [guide]);
    add(path('link'), prefix + '旧式', md, [guide]);
    add(path('mixed'), prefix + '混排', example + ' [[CAFE\u0301]] [读](../folder/GUIDE.md#section) `[[third]]`',
      [guide, guide, guide, guide, guide]);
    add(path('broken'), prefix + '失效', '[[draft]] [读](./absent.md) {% wikilink to="draft" %}读{% /wikilink %}');
    add(path('hidden'), prefix + '隐藏', '<!-- [[guide]] -->\n\n{% if false %}\n[[guide]]\n{% /if %}\n\n说明');
    // 普通 Markdown 没有 Markdoc 的三路转换，原始相对 href 不会变成内容路由。
    add(path('markdown'), prefix + 'Markdown', example, [], { markdown: true });
  }
  return rows;
}

function buildSample(work, rows) {
  for (const dir of ['src/content', 'dist', '.astro', 'node_modules/.astro']) {
    rmSync(join(work, dir), { recursive: true, force: true });
  }
  for (const { url, title, body, parent, draft, markdown } of rows) {
    const [, section, slug] = url.split('/');
    const folder = join(work, 'src/content', section === 'blog' ? 'posts' : 'notes');
    mkdirSync(folder, { recursive: true });
    const source = '---\n' + JSON.stringify({ title, slug, date: '2026-01-02', parent, draft }) + '\n---\n' + body + '\n';
    writeFileSync(join(folder, 'source-' + slug + (markdown ? '.md' : '.mdoc')), source);
  }
  execFileSync('npm', ['run', 'build'], { cwd: work, stdio: 'inherit' });
}

async function readStaticPage(page, path) {
  const html = readFileSync(join('dist', path, 'index.html'), 'utf8');
  return page.evaluate(source => {
    const doc = new DOMParser().parseFromString(source, 'text/html');
    const hrefs = (selector, root = doc) => Array.from(root.querySelectorAll(selector), a => a.getAttribute('href'));
    const data = doc.querySelector('#star-data');
    return {
      body: hrefs('.prose a'),
      backlinks: hrefs('.backlinks a').sort(),
      graph: data && JSON.parse(data.textContent),
      meta: doc.querySelector('.star-meta')?.textContent.trim(),
      list: Array.from(doc.querySelectorAll('.star-list li'), li => ({
        url: hrefs('.star-item', li)[0],
        degree: li.querySelector('.star-deg').textContent.trim(),
        related: hrefs('.star-conn a', li).sort(),
      })),
    };
  }, html);
}

async function verifyStatic(page, rows) {
  const { graph, list, meta } = await readStaticPage(page, '/star/');
  const urls = rows.map(row => row.url).sort();
  assert.deepEqual(list.map(item => item.url).sort(), urls);
  assert.deepEqual(graph.nodes.map(node => node.url).sort(), urls);
  const pair = (a, b) => [a, b].sort().join(' ');
  const expected = new Map();
  for (const row of rows) {
    const { url } = row;
    const { body, backlinks } = await readStaticPage(page, url);
    assert.deepEqual(body, row.markdown ? ['./guide.md'] : row.hrefs, url + ' 正文');
    const outgoing = [...new Set(row.hrefs)].filter(href => href !== url);
    const incoming = rows.filter(other => other.url !== url && other.hrefs.includes(url)).map(other => other.url).sort();
    assert.deepEqual(backlinks, incoming, url + ' 反链');
    assert.deepEqual(list.find(item => item.url === url), {
      url, degree: `链出 ${outgoing.length} · 链入 ${incoming.length}`,
      related: [...new Set([...outgoing, ...incoming])].sort(),
    }, url + ' 静态列表');
    for (const href of outgoing) expected.set(pair(url, href), 'wiki');
  }
  for (const row of rows.filter(row => row.parent)) {
    const key = pair('/blog/' + row.parent + '/', row.url);
    if (!expected.has(key)) expected.set(key, 'series');
  }
  assert.deepEqual(meta.match(/^节点 (\d+) · 链接 (\d+)/)?.slice(1).map(Number), [urls.length, expected.size]);
  assert.equal(new Set(graph.nodes.map(n => n.id)).size, urls.length);
  const nodeUrl = id => graph.nodes.find(n => n.id === id).url;
  const pairs = graph.edges.map(e => [pair(nodeUrl(e.source), nodeUrl(e.target)), e.kind ?? 'wiki']);
  assert.deepEqual(pairs.sort(), [...expected].sort());
  for (const node of graph.nodes) {
    assert.equal(node.degree, pairs.filter(([key]) => key.split(' ').includes(node.url)).length);
    assert.equal(node.title, rows.find(row => row.url === node.url).title);
    assert.equal(node.type, node.url.startsWith('/blog/') ? 'post' : 'note');
  }
  return graph;
}

async function verifyDrawing(page, graph, mode) {
  await page.waitForSelector('.star-node[transform]');
  // 等最后一次定位完成。在普通模式下不能把力导向的某一帧当成最终坐标。
  await page.waitForFunction(() => {
    const key = [...document.querySelectorAll('.star-node')].map(n => n.getAttribute('transform')).join();
    if (key !== window.lastPositions) {
      window.lastPositions = key;
      window.lastMove = performance.now();
    }
    return performance.now() - window.lastMove > 250;
  });
  const { nodes, lines, data, reduced } = await page.evaluate(() => {
    const bounds = document.querySelector('.starmap-svg').getBoundingClientRect();
    return {
      data: JSON.parse(document.querySelector('#star-data').textContent),
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
      nodes: Array.from(document.querySelectorAll('.star-node'), n => {
        const box = n.querySelector('circle').getBoundingClientRect();
        return {
          title: n.getAttribute('aria-label'), type: n.classList.contains('post') ? 'post' : 'note',
          xy: n.getAttribute('transform').slice(10, -1).split(',').map(Number),
          inside: box.left >= bounds.left && box.top >= bounds.top && box.right <= bounds.right && box.bottom <= bounds.bottom,
        };
      }),
      lines: Array.from(document.querySelectorAll('.star-edge'), line => ({
        series: line.classList.contains('star-edge-series'),
        coords: ['x1', 'y1', 'x2', 'y2'].map(key => line.getAttribute(key)),
      })),
    };
  });
  assert.equal(reduced, mode === 'reduce');
  assert.deepEqual(data, graph);
  assert.equal(nodes.length, graph.nodes.length);
  assert.equal(lines.length, graph.edges.length);
  const points = new Map();
  nodes.forEach(({ title, type, xy, inside }, i) => {
    const node = graph.nodes[i];
    assert.equal(title, node.title);
    assert.equal(type, node.type);
    assert.ok(inside && xy.length === 2 && xy.every(Number.isFinite), node.url);
    points.set(node.id, xy);
  });
  const ring = nodes.every(({ xy: [x, y] }) => Math.abs(Math.hypot(x - 410, y - 280) - 179.2) < 1e-6);
  assert.equal(ring, mode === 'blocked', '布局与预期不符');
  lines.forEach(({ series, coords }, i) => {
    const edge = graph.edges[i];
    assert.equal(series, edge.kind === 'series');
    assert.ok(coords.every(value => value != null && value !== '' && Number.isFinite(+value)));
    assert.deepEqual(coords.map(Number), [...points.get(edge.source), ...points.get(edge.target)]);
  });
  return lines.length;
}

async function followLinks(page, origin, graph) {
  // 列表是原生站内链接，离开、返回均应复用同一文档的 ClientRouter。
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);
  await page.locator('.star-item[href="/blog/third/"]').click();
  await page.waitForURL(origin + '/blog/third/');
  await page.goBack();
  await page.waitForURL(origin + '/star/');
  await verifyDrawing(page, graph, 'blocked');
  assert.equal(await page.evaluate(() => performance.timeOrigin), timeOrigin);

  const clicks = [];
  for (const [source, index, href] of [
    ['/blog/third/', 0, post], ['/blog/third/', 1, note], ['/blog/third/', 2, post],
    ['/blog/p-wiki/', 0, guide], ['/blog/p-link/', 0, guide], ['/blog/p-tag/', 0, guide],
    ['/notes/n-wiki/', 0, guide], ['/notes/n-link/', 0, guide], ['/notes/n-tag/', 0, guide],
  ]) {
    await page.goto(origin + source, { waitUntil: 'domcontentloaded' });
    await page.locator('.prose a.wikilink').nth(index).click();
    await page.waitForURL(origin + href);
    await page.locator('.backlinks a[href="' + source + '"]').waitFor();
    clicks.push([source, href]);
  }
  return clicks;
}

async function verifyBrowser(browser, origin, graph, mode, checkBody) {
  const page = await browser.newPage({ reducedMotion: mode === 'reduce' ? 'reduce' : 'no-preference' });
  const pending = [], errors = [], received = {};
  let blocked = 0;
  page.on('pageerror', error => errors.push(error.message));
  if (mode === 'blocked') await page.route(layoutUrl, route => { blocked++; return route.abort(); });
  page.on('response', response => {
    const path = response.url().replace(origin, '');
    if (path !== '/star/' && !path.startsWith('/_astro/star.') && !path.startsWith('https://cdn.jsdelivr.net/npm/d3-')) return;
    pending.push(response.body().then(bytes => {
      received[path] = { status: response.status(), sha256: digest(bytes) };
      if (path === layoutUrl) received[path].version = bytes.toString().match(/d3-force@(3\.\d+\.\d+)\//)?.[1];
    }));
  });
  try {
    await page.goto(origin + '/star/', { waitUntil: 'domcontentloaded' });
    const checked = await verifyDrawing(page, graph, mode);
    await Promise.all(pending);
    const script = Object.keys(received).find(path => path.startsWith('/_astro/star.'));
    assert.ok(script);
    for (const path of ['/star/', script]) {
      const file = path === '/star/' ? 'dist/star/index.html' : 'dist' + path;
      assert.deepEqual(received[path], { status: 200, sha256: digest(readFileSync(file)) });
    }
    if (mode === 'blocked') {
      assert.ok(blocked > 0);
      assert.ok(!received[layoutUrl]);
    } else assert.equal(received[layoutUrl]?.status, 200);
    for (const [url, action] of [[post, 'click'], [note, 'Enter']]) {
      const node = page.locator('.star-node').nth(graph.nodes.findIndex(n => n.url === url));
      if (action === 'click') await node.locator('circle').click();
      else await node.press('Enter');
      await page.waitForURL(origin + url, { waitUntil: 'domcontentloaded' });
      await page.goBack({ waitUntil: 'domcontentloaded' });
      await verifyDrawing(page, graph, mode);
    }
    const bodyClicks = checkBody ? await followLinks(page, origin, graph) : undefined;
    await Promise.all(pending);
    assert.deepEqual(errors, []);
    return { mode, checked, blocked, received, navigation: [post, note], bodyClicks };
  } finally {
    await page.close();
  }
}

const root = process.cwd();
const work = mkdtempSync(join(tmpdir(), 'ruansilver-wikilinks-'));
const report = { startedAt: new Date().toISOString(), samples: {} };
let browser, server;
try {
  // 只在独立副本替换语料和生成 dist。工具守卫要求副本有自身的依赖目录。
  for (const name of ['src', 'public', 'scripts', 'node_modules', 'package.json', 'package-lock.json',
    'astro.config.mjs', 'markdoc.config.mjs', 'tsconfig.json']) {
    cpSync(name, join(work, name), {
      recursive: true, verbatimSymlinks: true,
      filter: path => !/^node_modules[/\\]\.(astro|cache|vite|mf)$/.test(path),
    });
  }
  process.chdir(work);
  const { createStaticServer } = await import('./verify-immersive-entry-seo-performance.mjs');
  server = createStaticServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ channel: 'chrome', args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  report.chrome = browser.version();
  for (const mode of ['both', 'post', 'note', 'empty']) {
    const rows = fixtures(mode);
    buildSample(work, rows);
    const page = await browser.newPage();
    const graph = await verifyStatic(page, rows.filter(row => !row.draft));
    await page.close();
    const layouts = [];
    for (const layout of mode === 'both' || mode === 'empty' ? ['normal', 'blocked', 'reduce'] : ['blocked']) {
      console.log('核对星图', mode, layout);
      layouts.push(await verifyBrowser(browser, origin, graph, layout, mode === 'both' && layout === 'blocked'));
    }
    const details = rows.filter(row => !row.draft).map(row => readFileSync(join('dist', row.url, 'index.html')));
    report.samples[mode] = {
      input: digest(JSON.stringify(rows)), details: digest(Buffer.concat(details)),
      nodes: graph.nodes.length, edges: graph.edges, layouts,
    };
  }
  report.finishedAt = new Date().toISOString();
  const out = join(root, 'output/playwright');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'wikilinks.json'), JSON.stringify(report, null, 2) + '\n');
  console.log('✓ 正文、反链、星图数据、三种布局与导航通过');
} finally {
  await browser?.close();
  server?.close();
  process.chdir(root);
  rmSync(work, { recursive: true, force: true });
}
