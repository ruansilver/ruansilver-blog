import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { createRepository, openWorkspace, ORIGIN, sha256 } from './admin-writing-fixture.mjs';

const browser = await chromium.launch({ channel: 'chrome', args: ['--no-proxy-server'] });
const report = { browser: browser.version(), visits: [], switches: [], assets: {} };
const routes = [
  ['', 'posts', '博客内容工作台'],
  ['posts/new', 'posts', '博客内容工作台', 'category'],
  ['posts/entries/simple', 'posts', '博客内容工作台', 'category'],
  ['notes', 'notes', '随心记录'],
  ['notes/new', 'notes', '随心记录', 'slug'],
  ['notes/entries/simple-note', 'notes', '随心记录', 'slug'],
  ['_singletons/entries/home', 'home', '首页设置', 'kicker'],
  ['_singletons/entries/focus_defaults', 'focus', 'Focus 默认设置', 'durationMinutes'],
  ['_singletons/entries/clock_defaults', 'clock', 'Clock 默认设置', 'showSeconds'],
];

function snapshot() {
  const current = [...document.querySelectorAll('.rs-admin-nav [aria-current="page"]')];
  return {
    title: document.title, context: document.querySelector('.rs-admin-context').textContent,
    current: current.map(link => link.getAttribute('href')),
    posts: document.body.classList.contains('rs-posts-mode'),
    unified: document.body.classList.contains('rs-unified-content'),
    hash: location.hash,
  };
}

async function verifyNavigationLinks(page) {
  const labels = ['博客', '随心记录', '首页设置', 'Focus', 'Clock', '翻译设置', 'TURN 流量'];
  assert.deepEqual(await page.locator('.rs-admin-links .rs-admin-link').allTextContents(), labels);
  assert.deepEqual(await page.locator('.rs-admin-mobile-menu-panel .rs-admin-menu-link').allTextContents(), labels);
}

async function verify(root, mobile) {
  const repo = await createRepository();
  const context = await openWorkspace(browser, repo, { root, mobile });
  const page = await context.newPage();
  const suffix = root === 'public' ? '.html' : '';
  const workbench = '/admin/' + (suffix ? 'index.html' : '');
  let first;
  // The preload scanner can request the bundle before the parser reaches the body.
  await page.route('**/admin/sveltia-cms.js', async route => {
    await page.waitForFunction(() => !!document.querySelector('script[src="/admin/sveltia-cms.js"]'));
    first = await page.evaluate(snapshot);
    await route.fallback();
  });
  const click = async (tab, href) => {
    if (mobile && !await tab.locator('.rs-admin-mobile-menu[open]').count()) {
      await tab.locator('.rs-admin-mobile-menu summary').tap();
    }
    const scope = mobile ? '.rs-admin-mobile-menu-panel' : '.rs-admin-links';
    const link = tab.locator(scope + ' a[href="' + href + '"]');
    if (mobile) await link.tap();
    else await link.click();
  };
  // The fixture serves static files only. Model the clean Pages paths for the two standalone documents.
  for (const id of ['turn', 'translation']) {
    if (!suffix) await context.route(ORIGIN + '/admin/' + id, async route => {
      const bytes = await readFile(root + '/admin/' + id + '.html');
      await route.fulfill({ body: bytes, contentType: 'text/html; charset=utf-8' });
    });
    await context.route(ORIGIN + '/api/transfer/admin/' + id + '**', route => route.fulfill({ status: 401, json: {} }));
  }
  try {
    for (const [path, id, title, field] of routes) {
      // Force a new document even when only the hash changes.
      await page.goto('about:blank');
      first = null;
      const hash = '#/collections/' + (path || 'posts');
      const href = workbench + (path.startsWith('_singletons/') ? hash : '#/collections/' + id);
      await page.goto(ORIGIN + workbench + '?test=1' + (path ? hash : ''));
      const expected = { title: 'ruansilver · ' + title, context: title, current: [href, href],
        posts: id === 'posts', unified: true, hash };
      assert.deepEqual(first, expected, '首屏 ' + path);
      await verifyNavigationLinks(page);
      assert.equal(page.url(), ORIGIN + workbench + '?test=1' + hash);
      if (field) {
        await page.locator('#nc-root .field[data-key-path="' + field + '"]').first().waitFor({ state: 'attached' });
        if (id === 'focus' || id === 'clock') {
          const image = page.locator('#nc-root .field[data-key-path="defaultBackground"][data-field-type="image"]');
          await image.getByText(title.replace('默认设置', '默认背景'), { exact: true }).waitFor({ state: 'attached' });
        }
        if (id === 'posts' || id === 'notes') {
          const input = page.locator('#nc-root .field[data-key-path=title] input').first();
          assert.equal(await input.inputValue(), path.endsWith('/new') ? '' : id === 'posts' ? 'Simple Post' : 'Simple Note');
        }
      } else if (id === 'posts') {
        await page.locator('#rs-posts-guide').waitFor({ state: 'visible' });
        assert.equal(await page.locator('#nc-root #page-container').isVisible(), false, 'posts root hides duplicate Sveltia flat list');
        const hiddenTabbables = await page.evaluate(() => {
          const pc = document.querySelector('#nc-root #page-container');
          if (!pc) return 0;
          return [...pc.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')]
            .filter(el => el.getClientRects().length > 0).length;
        });
        assert.equal(hiddenTabbables, 0, 'hidden native list exposes zero tabbable controls');
        assert.equal(await page.locator('#posts-guide-new').getAttribute('href'), '#/collections/posts/new');
        await page.locator('#posts-guide-native').click();
        await page.locator('#rs-posts-native-bar').waitFor({ state: 'visible' });
        const toolbar = page.locator('#nc-root [role=toolbar] h2');
        await toolbar.filter({ hasText: '展示分析' }).first().waitFor({ state: 'visible' });
        await page.locator('#posts-guide-return').click();
        await page.locator('#rs-posts-guide').waitFor({ state: 'visible' });
        assert.equal(await page.locator('#rs-posts-native-bar').isVisible(), false);
      } else {
        const toolbar = page.locator('#nc-root [role=toolbar] h2');
        await toolbar.filter({ hasText: '随心记录' }).first().waitFor();
        assert.equal(await page.locator('#rs-posts-guide').isVisible(), false);
      }
      assert.deepEqual(await page.evaluate(snapshot), expected, '编辑器就绪 ' + path);
      assert.equal(await page.locator('.rs-admin-nav .is-active').count(), 2);
      assert.equal(await page.locator('.tree-new').getAttribute('href'), '#/collections/posts/new');
      if (!mobile && path === '') {
        const fineMetrics = await page.evaluate(() => ({
          fine: matchMedia('(pointer:fine)').matches,
          brandHeight: document.querySelector('.rs-admin-brand').getBoundingClientRect().height,
          linkHeights: [...document.querySelectorAll('.rs-admin-links .rs-admin-link, .rs-admin-links .rs-admin-frontdoor')].map(el => el.getBoundingClientRect().height),
        }));
        assert.equal(fineMetrics.fine, true);
        assert.ok(Math.abs(fineMetrics.brandHeight - 25) < 0.5);
        assert.ok(fineMetrics.linkHeights.length === 8 && fineMetrics.linkHeights.every(h => Math.abs(h - 36) < 0.5));
      }
      report.visits.push({ root, mobile, field, ...expected });
    }
    // 直开成功不代表单例之间切换后仍有表单。核对实际编辑区与浏览器历史。
    const initial = await page.evaluate(() => ({ timeOrigin: performance.timeOrigin, length: history.length }));
    for (const [id, action, added] of [
      ['focus', 'click', 1], ['clock', 'click', 2], ['focus', 'back', 2],
      ['clock', 'forward', 2], ['home', 'click', 3], ['focus', 'click', 4],
    ]) {
      const [path, , title, field] = routes.find(route => route[1] === id);
      const hash = '#/collections/' + path;
      const href = workbench + hash;
      if (action === 'back') await page.goBack();
      else if (action === 'forward') await page.goForward();
      else await click(page, href);
      await page.waitForURL(ORIGIN + workbench + '?test=1' + hash);
      if (id !== 'home') {
        await page.locator('#nc-root .field[data-key-path="defaultBackground"]')
          .getByText(title.replace('默认设置', '默认背景'), { exact: true }).waitFor();
      }
      await page.locator('#nc-root .field[data-key-path="' + field + '"]').waitFor();
      assert.deepEqual(await page.evaluate(snapshot), { title: 'ruansilver · ' + title, context: title,
        current: [href, href], posts: false, unified: true, hash });
      assert.deepEqual(await page.evaluate(() => [performance.timeOrigin, history.length]),
        [initial.timeOrigin, initial.length + added]);
      report.switches.push({ root, mobile, action, id, field });
    }
    for (const [id, title] of [['translation', '翻译设置'], ['turn', 'TURN 流量']]) {
      const href = '/admin/' + id + suffix;
      // Sveltia opens non-CMS links in a new tab. Follow the real link back from there.
      const [standalone] = await Promise.all([context.waitForEvent('page'), click(page, href)]);
      await standalone.waitForURL(ORIGIN + href);
      assert.equal(await standalone.locator('h1').innerText(), title);
      await verifyNavigationLinks(standalone);
      assert.equal(await standalone.locator('.rs-admin-brand').getAttribute('href'), workbench + '#/collections/posts');
      const loginLink = standalone.locator(id === 'translation' ? '#translation-login-link' : '#turn-login-link');
      await loginLink.waitFor({ state: 'visible' });
      assert.equal(await loginLink.textContent(), '前往内容工作台登录');
      assert.equal(await loginLink.getAttribute('href'), workbench);
      assert.deepEqual(await standalone.evaluate(snapshot), { title: 'ruansilver · ' + title, context: title,
        current: [href, href], posts: false, unified: false, hash: '' });
      await click(standalone, workbench + '#/collections/notes');
      await standalone.locator('#nc-root [role=toolbar] h2').filter({ hasText: '随心记录' }).first().waitFor();
      assert.equal(await standalone.title(), 'ruansilver · 随心记录');
      assert.equal(standalone.url(), ORIGIN + workbench + '#/collections/notes');
      report.visits.push({ root, mobile, href, returned: new URL(standalone.url()).hash });
      await standalone.close();
      await page.bringToFront();
    }
    assert.equal(repo.attempts, 0);
    assert.deepEqual(repo.errors, []);
    assert.deepEqual(repo.blocked, []);
    for (const [path, hash] of Object.entries(repo.loaded)) {
      const file = path.endsWith('/') ? path + 'index.html' : path;
      assert.equal(hash, sha256(await readFile(root + file)));
      report.assets[file] ??= hash;
      assert.equal(hash, report.assets[file]);
    }
    console.log('PASS', root, mobile ? '390px' : '1440px', '首屏、编辑目标、单例、独立页和返回');
  } finally {
    await context.close();
  }
}

async function verifyCoarseWorkbenchHeader(root) {
  const repo = await createRepository();
  const suffix = root === 'public' ? '.html' : '';
  const workbench = '/admin/' + (suffix ? 'index.html' : '');
  const context = await browser.newContext({
    timezoneId: 'Asia/Singapore', serviceWorkers: 'block',
    viewport: { width: 1024, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true,
  });
  context.setDefaultTimeout(10000);
  await context.addInitScript(({ origin }) => {
    if (location.origin !== origin || window !== window.top) return;
    localStorage.setItem('sveltia-cms.user', JSON.stringify({
      backendName: 'github', token: 'offline-only', id: 27, name: 'Fixture', login: 'fixture',
      email: 'fixture@example.test', avatarURL: '', profileURL: '', bot: false,
    }));
  }, { origin: ORIGIN });
  const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.yml': 'text/yaml; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg' };
  await context.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === ORIGIN) {
      const p = url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname;
      const body = await readFile(root + p).catch(() => null);
      if (!body) return route.fulfill({ status: 404, body: '' });
      const ext = p.slice(p.lastIndexOf('.'));
      return route.fulfill({ body, contentType: mime[ext] || 'application/octet-stream' });
    }
    const response = await repo.respond(url, req.method(), req.postDataJSON());
    return route.fulfill(response);
  });
  const page = await context.newPage();
  const results = [];
  const measure = () => page.evaluate(() => {
    const nodes = [...document.querySelectorAll('.rs-admin-brand, .rs-admin-links .rs-admin-link, .rs-admin-links .rs-admin-frontdoor, #tree-mobile-open, .rs-admin-mobile-menu summary')]
      .filter(el => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      });
    const hit = (el, x, y) => {
      const node = document.elementFromPoint(x, y);
      return Boolean(node && (node === el || el.contains(node)));
    };
    const items = nodes.map(el => {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      return {
        label: el.dataset.navRoute || el.id || el.tagName,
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
          overlaps.push([a.label, b.label]);
        }
      }
    }
    const nav = document.querySelector('.rs-admin-nav').getBoundingClientRect();
    const content = document.querySelector('#nc-root').getBoundingClientRect();
    return {
      coarse: matchMedia('(pointer:coarse)').matches,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      navBottom: nav.bottom, contentTop: content.top, items, overlaps,
    };
  });
  try {
    await page.goto(ORIGIN + workbench + '#/collections/posts', { waitUntil: 'domcontentloaded' });
    await page.locator('#rs-posts-guide').waitFor({ state: 'visible', timeout: 15000 });
    await page.evaluate(async () => {
      await document.activeViewTransition?.finished?.catch(() => {});
      await document.fonts.ready;
    });
    const matrix = [
      [320, 844], [390, 844], [844, 844], [980, 844], [981, 844], [1024, 844], [1120, 844], [1121, 844], [1280, 844],
      [844, 390], [1024, 500],
    ];
    for (const [width, height] of matrix) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      const full = await measure();
      // 首屏关键样式（content-tree.css 尚未就绪）亦须维持 44px 与避让。
      const critical = await page.evaluate(() => {
        const sheet = [...document.styleSheets].find(item => item.href?.includes('/admin/content-tree.css'));
        sheet.disabled = true;
        try {
          const nodes = [...document.querySelectorAll('.rs-admin-brand, .rs-admin-links .rs-admin-link, .rs-admin-links .rs-admin-frontdoor, #tree-mobile-open, .rs-admin-mobile-menu summary')]
            .filter(el => {
              const s = getComputedStyle(el);
              const r = el.getBoundingClientRect();
              return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
            });
          return {
            navBottom: document.querySelector('.rs-admin-nav').getBoundingClientRect().bottom,
            contentTop: document.querySelector('#nc-root').getBoundingClientRect().top,
            items: nodes.map(el => {
              const r = el.getBoundingClientRect();
              return { label: el.dataset.navRoute || el.id || el.tagName, width: Number(r.width.toFixed(2)), height: Number(r.height.toFixed(2)) };
            }),
          };
        } finally { sheet.disabled = false; }
      });
      const expectedCount = width <= 980 ? 3 : 9;
      assert.equal(full.coarse, true, `${root} ${width}x${height} coarse`);
      assert.ok(full.scrollWidth <= width, `${root} ${width}x${height} overflow`);
      assert.ok(full.contentTop >= full.navBottom - 0.5, `${root} ${width}x${height} content below nav`);
      assert.ok(critical.contentTop >= critical.navBottom - 0.5, `${root} ${width}x${height} critical content below nav`);
      assert.equal(full.items.length, expectedCount, `${root} ${width}x${height} count`);
      assert.equal(critical.items.length, expectedCount, `${root} ${width}x${height} critical count`);
      assert.deepEqual(full.overlaps, [], `${root} ${width}x${height} overlaps`);
      for (const item of full.items) {
        assert.ok(item.width >= 44 && item.height >= 44, `${root} ${width}x${height} ${item.label} < 44: ${JSON.stringify(item)}`);
        assert.ok(item.probes.every(Boolean), `${root} ${width}x${height} ${item.label} probe miss: ${JSON.stringify(item)}`);
      }
      for (const item of critical.items) {
        assert.ok(item.width >= 44 && item.height >= 44, `${root} ${width}x${height} critical ${item.label} < 44: ${JSON.stringify(item)}`);
      }
      results.push({ width, height, count: full.items.length });
    }
    // 触屏点按：980px 开合移动菜单；1024px 宽触屏直接点按切换随心并回到博客引导卡。
    await page.setViewportSize({ width: 980, height: 844 });
    await page.locator('.rs-admin-mobile-menu summary').tap();
    assert.equal(await page.locator('.rs-admin-mobile-menu').getAttribute('open'), '');
    await page.locator('.rs-admin-mobile-menu summary').tap();
    assert.equal(await page.locator('.rs-admin-mobile-menu').getAttribute('open'), null);
    await page.setViewportSize({ width: 1024, height: 844 });
    await page.evaluate(async () => { await document.activeViewTransition?.finished?.catch(() => {}); });
    await page.locator('.rs-admin-links [data-nav-route="notes"]').tap();
    await page.locator('#nc-root [role=toolbar] h2').filter({ hasText: '随心记录' }).first().waitFor({ state: 'visible' });
    await page.evaluate(async () => { await document.activeViewTransition?.finished?.catch(() => {}); });
    await page.locator('.rs-admin-links [data-nav-route="posts"]').tap();
    await page.locator('#rs-posts-guide').waitFor({ state: 'visible' });
    assert.equal(repo.attempts, 0);
    report.coarseHeader ??= {};
    report.coarseHeader[root] = results;
    console.log('PASS', root, 'coarse workbench header 44px matrix (' + results.length + ' viewports)');
  } finally {
    await context.close();
  }
}

try {
  for (const root of ['public', 'dist']) {
    for (const mobile of [false, true]) await verify(root, mobile);
    await verifyCoarseWorkbenchHeader(root);
  }
} finally {
  await browser.close();
  await mkdir('output/playwright', { recursive: true });
  await writeFile('output/playwright/admin-navigation.json', JSON.stringify(report, null, 2) + '\n');
}
