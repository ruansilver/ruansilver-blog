import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { cpus, homedir, platform, release } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { chromium } from 'playwright';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { processIdentity } from './transfer-process-sampler-client.mjs';

const PROJECT_ROOT = process.cwd();
const DIST = join(PROJECT_ROOT, 'dist');
const OUTPUT = join(PROJECT_ROOT, 'output', 'playwright');
const RESULT_PATH = join(OUTPUT, 'immersive-step09-results.json');
const TRACE_PREFIX = 'immersive-step09-failure-';
const SHORT_MODE = process.argv.includes('--short');
const ENTRY_ONLY = process.argv.includes('--entry-only');
const OWNED_CHROME = process.argv.includes('--owned-chrome');
const TOOL_PATHS = ['/clock/', '/focus/', '/transfer/'];
const SOAK_DURATION_MS = 60 * 60 * 1_000;
const SOAK_SAMPLE_INTERVAL_MS = 5 * 60 * 1_000;
const LOCAL_PREFERENCE_KEYS = ['rs-bg-clock', 'rs-bg-focus', 'rs-focus-prefs', 'rs-focus-log'];
const NETWORK_4G = Object.freeze({
  latency: 150,
  downloadThroughput: (4 * 1024 * 1024) / 8,
  uploadThroughput: (3 * 1024 * 1024) / 8,
  connectionType: 'cellular4g',
});
const MOBILE_VIEWPORT = Object.freeze({ width: 390, height: 844 });
const MIME = Object.freeze({
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.xml': 'application/xml; charset=utf-8',
});

const report = {
  startedAt: new Date().toISOString(),
  mode: ENTRY_ONLY ? 'entry-seo-only' : SHORT_MODE ? 'short' : 'full',
  environment: {
    node: process.version,
    os: `${platform()} ${release()}`,
    cpu: cpus()[0]?.model ?? 'unknown',
    viewport: MOBILE_VIEWPORT,
    dpr: 2,
    network4g: NETWORK_4G,
    galleryCpuSlowdown: 4,
  },
  seo: {},
  lcp: [],
  idle: {},
  gallery: {},
  hidden: {},
  soak: null,
};

let browser;
let userChromeBrowser;
let userChromeContext;
const userChromeTestPages = new Set();
let server;
let baseUrl;
let pendingFailureTrace = null;
let shuttingDown = false;
let ownedChromeServer;
let displayOwner;
let displayExit;
let ownedChromeRoot;
let ownedChromeProfile;
const ownedRunRoot = join(PROJECT_ROOT, 'output', 'transfer-rooms', `run-${process.pid}`);

async function startOwnedChrome() {
  report.environment.ownedChrome = { runRoot: ownedRunRoot };
  await mkdir(ownedRunRoot, { recursive: true });
  displayOwner = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], {
    cwd: PROJECT_ROOT, stdio: ['pipe', 'pipe', 'pipe'],
  });
  displayExit = once(displayOwner, 'close').then(([code, signal]) => ({ code, signal }));
  let displayError = '';
  displayOwner.stderr.on('data', bytes => { displayError = (displayError + bytes).slice(-4096); });
  const lines = createInterface({ input: displayOwner.stdout });
  const isolation = await Promise.race([
    once(lines, 'line').then(([line]) => JSON.parse(line)),
    displayExit.then(() => { throw new Error(`Owned display startup failed ${displayError}`); }),
  ]);
  lines.close();
  report.environment.ownedChrome.isolation = isolation;
  report.environment.ownedChrome.displayRoot = await processIdentity(displayOwner.pid, 'Node-driver');
  ownedChromeServer = await chromium.launchServer({ channel: 'chrome', headless: false,
    env: { ...process.env, DISPLAY: isolation.display, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/immersive-owned-no-bus', GTK_USE_PORTAL: '0' },
    args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--window-size=1280,900', '--remote-debugging-port=0'],
  });
  ownedChromeRoot = await processIdentity(ownedChromeServer.process().pid, 'browser');
  assert.ok(ownedChromeRoot);
  const args = (await readFile(`/proc/${ownedChromeRoot.pid}/cmdline`, 'utf8')).split('\0');
  ownedChromeProfile = args.find(value => value.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
  assert.ok(ownedChromeProfile);
  const [debuggingPort] = (await readFile(join(ownedChromeProfile, 'DevToolsActivePort'), 'utf8')).trim().split('\n');
  assert.match(debuggingPort, /^\d+$/);
  userChromeBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${debuggingPort}`, { noDefaults: true });
  userChromeContext = userChromeBrowser.contexts()[0];
  assert.ok(userChromeContext);
  report.environment.userChrome = { version: userChromeBrowser.version(),
    connection: 'Owned headed Chrome with an isolated Xephyr display', mode: 'owned', root: ownedChromeRoot };
  report.environment.ownedChrome.profile = ownedChromeProfile;
}

function pass(name) {
  console.log(`PASS — ${name}`);
}

function median(values) {
  assert.ok(values.length > 0, '无法计算空样本中位数');
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function metricMap(payload) {
  return Object.fromEntries(payload.metrics.map(({ name, value }) => [name, value]));
}

function sleep(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

async function launchBrowser() {
  const args = [
    '--proxy-bypass-list=<-loopback>;127.0.0.1;localhost',
    '--js-flags=--expose-gc',
  ];
  try {
    return await chromium.launch({ headless: true, args });
  } catch {
    try {
      return await chromium.launch({ headless: true, channel: 'msedge', args });
    } catch {
      return chromium.launch({ headless: true, channel: 'chrome', args });
    }
  }
}

async function connectUserChrome() {
  let activePortCause;
  let connection = 'Playwright connectOverCDP(chrome, { noDefaults: true })';
  try {
    const activePortPath = join(homedir(), '.config', 'google-chrome', 'DevToolsActivePort');
    const [port, browserPath] = (await readFile(activePortPath, 'utf8')).trim().split('\n');
    assert.match(port ?? '', /^\d+$/, 'DevToolsActivePort 端口无效');
    assert.match(browserPath ?? '', /^\/devtools\/browser\/[\w-]+$/, 'DevToolsActivePort 路径无效');
    userChromeBrowser = await chromium.connectOverCDP(`ws://127.0.0.1:${port}${browserPath}`, {
      noDefaults: true,
    });
    connection = 'Playwright DevToolsActivePort WebSocket + noDefaults';
  } catch (cause) {
    activePortCause = cause;
  }
  if (!userChromeBrowser) {
    try {
      userChromeBrowser = await chromium.connectOverCDP('chrome', {
        noDefaults: true,
      });
    } catch (channelCause) {
      throw new Error(
        '无法连接用户正在运行的 Chrome。请在该浏览器打开 chrome://inspect/#remote-debugging，'
        + '勾选“Allow remote debugging for this browser instance”，并保持浏览器运行后重试。',
        { cause: new AggregateError([activePortCause, channelCause].filter(Boolean)) },
      );
    }
  }
  userChromeContext = userChromeBrowser.contexts()[0];
  assert.ok(userChromeContext, '用户 Chrome 没有可用的默认浏览器上下文');
  report.environment.userChrome = {
    version: userChromeBrowser.version(),
    connection,
  };
  return userChromeContext;
}

async function createUserChromeTestPage() {
  assert.ok(userChromeContext, '用户 Chrome 尚未连接');
  const page = await userChromeContext.newPage();
  if (OWNED_CHROME) {
    const session = await userChromeContext.newCDPSession(page);
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    await session.detach();
  }
  await page.addInitScript(() => {
    window.__rsAsyncStyleFailed = false;
    document.addEventListener('error', event => {
      if (event.target instanceof HTMLLinkElement && event.target.as === 'style') window.__rsAsyncStyleFailed = true;
    }, true);
  });
  userChromeTestPages.add(page);
  page.once('close', () => userChromeTestPages.delete(page));
  return page;
}

async function waitForAsyncStyles(page) {
  await page.bringToFront();
  const outcome = await page.waitForFunction(() => {
    const pending = document.querySelector('link[rel="preload"][as="style"]');
    return !pending ? 'applied' : window.__rsAsyncStyleFailed ? 'failed' : false;
  });
  report.environment.asyncStyles ??= [];
  report.environment.asyncStyles.push({ url: page.url(), outcome: await outcome.jsonValue() });
  await outcome.dispose();
}

async function waitForOwnedDisplayExit() {
  let timer;
  try {
    return await Promise.race([displayExit, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Owned display exit exceeded 15 seconds')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

async function closeUserChromeTestPages(pages) {
  await Promise.all(pages.map(async (page) => {
    userChromeTestPages.delete(page);
    await page.close().catch(() => {});
  }));
}

function requestPathnameToFile(pathname) {
  let normalized = decodeURIComponent(pathname);
  if (normalized === '/') normalized = '/index.html';
  else if (normalized.endsWith('/')) normalized += 'index.html';
  else if (!extname(normalized)) normalized += '/index.html';
  const filePath = resolve(DIST, `.${normalized}`);
  const relativePath = relative(DIST, filePath);
  if (relativePath.startsWith('..') || relativePath.includes(`..${sep}`)) {
    throw new Error('静态服务器路径越界');
  }
  return filePath;
}

function createStaticServer() {
  return createServer(async (request, response) => {
    try {
      const requestUrl = new URL(request.url ?? '/', baseUrl ?? 'http://127.0.0.1');
      const filePath = requestPathnameToFile(requestUrl.pathname);
      const body = await readFile(filePath);
      response.writeHead(200, {
        'cache-control': requestUrl.pathname.startsWith('/_astro/')
          ? 'public, max-age=31536000, immutable'
          : 'no-cache',
        'content-type': MIME[extname(filePath)] ?? 'application/octet-stream',
        'timing-allow-origin': '*',
      });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
    }
  });
}

async function startStaticServer() {
  server = createStaticServer();
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function cleanup() {
  if (shuttingDown) return;
  shuttingDown = true;
  const failures = [];
  async function attempt(stage, work) {
    try { await work(); }
    catch (error) { failures.push({ stage, error }); }
  }
  await closeUserChromeTestPages([...userChromeTestPages]);
  // 对 connectOverCDP 附着的 Browser，当前 Playwright 只关闭 CDP transport；
  // 不向外部 Chrome 发送 Browser.close，也不改变用户浏览器生命周期。
  if (userChromeBrowser) await userChromeBrowser.close().catch(() => {});
  userChromeBrowser = undefined;
  userChromeContext = undefined;
  if (ownedChromeServer) await attempt('owned-browser-close', () => ownedChromeServer.close());
  ownedChromeServer = undefined;
  if (displayOwner) {
    await attempt('owned-display-close', async () => {
      displayOwner.stdin.end();
      try { report.environment.ownedChrome.displayExit = await waitForOwnedDisplayExit(); }
      catch {
        displayOwner.kill('SIGTERM');
        report.environment.ownedChrome.displayExit = await waitForOwnedDisplayExit();
      }
      const closed = JSON.parse(await readFile(join(ownedRunRoot, 'file-product-native', 'isolation-closed.json'), 'utf8'));
      report.environment.ownedChrome.isolationClosed = closed;
      assert.equal(report.environment.ownedChrome.displayExit.code, 0);
      const initial = report.environment.ownedChrome.isolation;
      for (const field of ['launcherPid', 'ownerPid', 'xephyrPid', 'xephyrStart', 'hostWindow', 'hostDisplay', 'display']) {
        assert.equal(closed[field], initial[field]);
      }
      assert.ok(Number.isInteger(closed.xephyrExitCode));
      const remaining = await processIdentity(initial.xephyrPid, 'display');
      assert.ok(!remaining || remaining.startTicks !== initial.xephyrStart);
    });
    displayOwner = undefined;
  }
  if (ownedChromeRoot) {
    await attempt('owned-profile-release', async () => {
      const remaining = await processIdentity(ownedChromeRoot.pid, 'browser');
      report.environment.ownedChrome.browserExited = !remaining || remaining.startTicks !== ownedChromeRoot.startTicks;
      assert.equal(report.environment.ownedChrome.browserExited, true);
      await rm(ownedChromeProfile, { recursive: true, force: true });
      report.environment.ownedChrome.profileRemoved = true;
    });
  }
  if (browser) await browser.close().catch(() => {});
  browser = undefined;
  if (server?.listening) {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
  server = undefined;
  if (failures.length) {
    report.status = 'failed';
    report.cleanupErrors = failures.map(({ stage, error }) => ({ stage, name: error.name, message: error.message }));
    throw new AggregateError(failures.map(({ error }) => error), 'Performance verification resource cleanup failed');
  }
}

async function removeOldFailureTraces() {
  await mkdir(OUTPUT, { recursive: true });
  const entries = await readdir(OUTPUT).catch(() => []);
  await Promise.all(entries
    .filter((name) => name.startsWith(TRACE_PREFIX))
    .map((name) => rm(join(OUTPUT, name), { force: true })));
}

async function saveReport(status, error) {
  report.status = status;
  report.finishedAt = new Date().toISOString();
  if (error) report.error = error instanceof Error ? error.stack ?? error.message : String(error);
  await mkdir(dirname(RESULT_PATH), { recursive: true });
  await writeFile(RESULT_PATH, `${JSON.stringify(report, null, 2)}\n`);
  if (status === 'failed' && pendingFailureTrace?.raw) {
    const tracePath = join(OUTPUT, `${TRACE_PREFIX}${pendingFailureTrace.name}.json`);
    await writeFile(tracePath, pendingFailureTrace.raw);
    console.error(`诊断 trace 已保留：${tracePath}`);
  }
}

async function readTraceStream(session, handle) {
  const chunks = [];
  while (true) {
    const part = await session.send('IO.read', { handle });
    chunks.push(part.base64Encoded ? Buffer.from(part.data, 'base64') : Buffer.from(part.data));
    if (part.eof) break;
  }
  await session.send('IO.close', { handle });
  return Buffer.concat(chunks).toString('utf8');
}

async function startTrace(session) {
  const completed = new Promise((resolvePromise) => session.once('Tracing.tracingComplete', resolvePromise));
  await session.send('Tracing.start', {
    categories: 'devtools.timeline,blink.user_timing,disabled-by-default-devtools.timeline',
    options: 'sampling-frequency=10000',
    transferMode: 'ReturnAsStream',
  });
  return async () => {
    await session.send('Tracing.end');
    const { stream } = await completed;
    return readTraceStream(session, stream);
  };
}

function summarizeTrace(raw, startMark, endMark) {
  const payload = JSON.parse(raw);
  const events = payload.traceEvents ?? [];
  const start = events.find((event) => event.name === startMark)?.ts ?? -Infinity;
  const end = events.findLast?.((event) => event.name === endMark)?.ts
    ?? [...events].reverse().find((event) => event.name === endMark)?.ts
    ?? Infinity;
  const longTasks = events.filter((event) => (
    event.name === 'RunTask'
    && event.ph === 'X'
    && event.ts >= start
    && event.ts <= end
    && Number(event.dur) > 50_000
  ));
  return {
    longTaskCount: longTasks.length,
    maxTaskMs: longTasks.length ? Math.max(...longTasks.map(({ dur }) => dur / 1_000)) : 0,
  };
}

async function parseXml(page, source, selector) {
  return page.evaluate(({ xml, query }) => {
    const documentNode = new DOMParser().parseFromString(xml, 'application/xml');
    if (documentNode.querySelector('parsererror')) throw new Error('XML 解析失败');
    return Array.from(documentNode.querySelectorAll(query), (node) => node.textContent?.trim() ?? '');
  }, { xml: source, query: selector });
}

async function verifyEntryAndSeo() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  try {
    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    const home = await page.evaluate(() => {
      const column = Array.from(document.querySelectorAll('section.col')).find((section) => (
        section.querySelector('.col-head .ix')?.textContent?.trim() === '03'
      ));
      if (!column) throw new Error('首页第 03 栏不存在');
      return {
        heading: column.querySelector('h3')?.textContent?.trim(),
        heroTools: Array.from(document.querySelectorAll('.hero-tools a'), (anchor) => anchor.getAttribute('href')),
        tools: Array.from(column.querySelectorAll('.tool-tag'), (element) => ({
          tag: element.tagName,
          text: element.textContent?.trim(),
          href: element instanceof HTMLAnchorElement ? element.getAttribute('href') : null,
          tabIndex: element.tabIndex,
        })),
        headerNav: Array.from(document.querySelectorAll('#nav .navlinks > a'), (anchor) => anchor.textContent?.trim()),
        mobileNav: Array.from(document.querySelectorAll('#rs-menu .mnav-item > a'), (anchor) => anchor.textContent?.trim()),
        footerNav: Array.from(document.querySelectorAll('.foot-nav > a:not([href="/rss.xml"])'), (anchor) => anchor.textContent?.trim()),
      };
    });
    assert.equal(home.heading, '关于 / 小工具');
    assert.deepEqual(home.tools.filter(({ tag }) => tag === 'SPAN').map(({ text }) => text), ['配色生成器', '中文排版检查']);
    assert.deepEqual(home.tools.filter(({ tag }) => tag === 'A').map(({ text, href }) => [text, href]), [
      ['星图 ◷', '/star/'],
      ['Clock', '/clock/'],
      ['Focus', '/focus/'],
      ['Transfer', '/transfer/'],
    ]);
    assert.deepEqual(home.heroTools, TOOL_PATHS);
    assert.ok(home.tools.filter(({ href }) => TOOL_PATHS.includes(href)).every(({ tabIndex }) => tabIndex >= 0));
    const expectedNav = ['博客', '随心', '星图', '关于'];
    assert.deepEqual(home.headerNav, expectedNav);
    assert.equal(home.mobileNav.length, 4);
    assert.deepEqual(home.footerNav, expectedNav);

    await page.goto(`${baseUrl}/about/`, { waitUntil: 'domcontentloaded' });
    assert.deepEqual(await page.locator('.about-tool').evaluateAll((anchors) => anchors.map((anchor) => anchor.getAttribute('href'))), TOOL_PATHS);

    for (const pathname of TOOL_PATHS) {
      await page.goto(`${baseUrl}${pathname}`, { waitUntil: 'domcontentloaded' });
      const seo = await page.evaluate(() => ({
        robots: Array.from(document.querySelectorAll('meta[name="robots"]'), (meta) => meta.getAttribute('content')),
        canonical: document.querySelector('link[rel="canonical"]')?.getAttribute('href'),
        title: document.title,
        description: document.querySelector('meta[name="description"]')?.getAttribute('content'),
      }));
      assert.deepEqual(seo.robots, ['noindex, nofollow']);
      assert.equal(seo.canonical, `https://ruansilver.com${pathname}`);
      assert.ok(seo.title.length > 0 && seo.description?.length > 0);
    }

    const sitemapFiles = (await readdir(DIST))
      .filter((name) => /^sitemap-\d+\.xml$/.test(name))
      .sort();
    assert.ok(sitemapFiles.length > 0, '构建产物缺少 sitemap URL 文件');
    const sitemapUrls = [];
    for (const name of sitemapFiles) {
      sitemapUrls.push(...await parseXml(page, await readFile(join(DIST, name), 'utf8'), 'url > loc'));
    }
    const sitemapPaths = sitemapUrls.map((value) => new URL(value).pathname);
    assert.ok(TOOL_PATHS.every((pathname) => !sitemapPaths.includes(pathname)));
    for (const pathname of ['/', '/blog/', '/notes/', '/star/', '/about/']) {
      assert.ok(sitemapPaths.includes(pathname), `sitemap 应保留 ${pathname}`);
    }

    const rssLinks = await parseXml(page, await readFile(join(DIST, 'rss.xml'), 'utf8'), 'item > link');
    assert.ok(rssLinks.length > 0);
    assert.ok(rssLinks.every((value) => !TOOL_PATHS.includes(new URL(value).pathname)));

    await page.goto(`${baseUrl}/star/`, { waitUntil: 'domcontentloaded' });
    const star = await page.evaluate(() => ({
      anchorPaths: Array.from(document.querySelectorAll('a[href]'), (anchor) => new URL(anchor.href).pathname),
      data: JSON.parse(document.getElementById('star-data')?.textContent ?? '{}'),
    }));
    assert.ok(star.anchorPaths.every((pathname) => !TOOL_PATHS.includes(pathname)));
    assert.ok(star.data.nodes.length > 0);
    assert.ok(star.data.nodes.every(({ url }) => !TOOL_PATHS.includes(url)));

    const fragmentDirectory = join(DIST, 'pagefind', 'fragment');
    const fragmentFiles = (await readdir(fragmentDirectory)).filter((name) => name.endsWith('.pf_fragment'));
    assert.ok(fragmentFiles.length > 0, '缺少本轮 Pagefind fragment');
    const pagefindUrls = [];
    for (const name of fragmentFiles) {
      const unpacked = gunzipSync(await readFile(join(fragmentDirectory, name))).toString('utf8');
      assert.ok(unpacked.startsWith('pagefind_dcd'), 'Pagefind fragment 格式已改变，请复核解析');
      pagefindUrls.push(JSON.parse(unpacked.slice('pagefind_dcd'.length)).url);
    }
    const pagefindPaths = pagefindUrls.map((url) => new URL(url, baseUrl).pathname);
    assert.ok(pagefindPaths.every((pathname) => !TOOL_PATHS.includes(pathname)));
    assert.deepEqual([...new Set(pagefindPaths)].sort(), star.data.nodes.map(({ url }) => new URL(url, baseUrl).pathname).sort());

    report.seo = {
      homeToolTags: home.tools,
      heroToolPaths: home.heroTools,
      aboutToolPaths: TOOL_PATHS,
      pagefindUrls: pagefindUrls.sort(),
      navItems: expectedNav,
      sitemapUrlCount: sitemapPaths.length,
      rssItemCount: rssLinks.length,
      starNodeCount: star.data.nodes.length,
    };
    pass('首页两处/About入口、4项导航、三工具SEO排除及实际Pagefind/星图URL集合');
  } finally {
    await context.close();
  }
}

async function verifyStaticPerformanceContracts() {
  const [packageSource, clockSource, focusSource, immersiveCss, focusCss, galleryCss] = await Promise.all([
    readFile(join(PROJECT_ROOT, 'package.json'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'src/pages/clock.astro'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'src/pages/focus.astro'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'src/styles/immersive.css'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'src/styles/focus.css'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'src/styles/immersive-gallery.css'), 'utf8'),
  ]);
  const packageJson = JSON.parse(packageSource);
  assert.ok(packageJson.scripts.build.startsWith('node scripts/check-content.mjs &&'));
  assert.equal(packageJson.scripts['verify:immersive-entry-seo-performance'], 'node scripts/verify/verify-immersive-entry-seo-performance.mjs');
  assert.doesNotMatch(`${clockSource}\n${focusSource}`, /\/src\/assets\/bg\//);
  assert.doesNotMatch(`${immersiveCss}\n${focusCss}\n${galleryCss}`, /backdrop-filter/);
  assert.match(immersiveCss, /html\.rs-page-hidden[\s\S]*animation-play-state:\s*paused/);
  assert.match(focusCss, /html\.rs-page-hidden[\s\S]*animation-play-state:\s*paused/);
  assert.match(galleryCss, /\[data-background-layer\][\s\S]*transition:\s*opacity/);
  pass('build 第一段守卫、零毛玻璃、隐藏页动画暂停与 opacity 切图静态契约');
}

async function installLcpObserver(context) {
  await context.addInitScript((keys) => {
    for (const key of keys) {
      try { localStorage.removeItem(key); } catch {}
    }
    window.__rsLcpEntries = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        window.__rsLcpEntries.push({
          startTime: entry.startTime,
          size: entry.size,
          url: entry.url,
          elementUrl: entry.element?.currentSrc ?? entry.element?.src ?? '',
          tagName: entry.element?.tagName ?? '',
        });
      }
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  }, LOCAL_PREFERENCE_KEYS);
}

async function measureColdLcp(sample) {
  const context = await browser.newContext({
    viewport: MOBILE_VIEWPORT,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  await installLcpObserver(context);
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  const sourceRequests = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/src/assets/bg/')) sourceRequests.push(request.url());
  });
  let stopTrace;
  try {
    await session.send('Network.enable');
    await session.send('Network.clearBrowserCache');
    await session.send('Network.emulateNetworkConditions', { offline: false, ...NETWORK_4G });
    stopTrace = await startTrace(session);
    await page.goto(`${baseUrl}/clock/`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForFunction(() => {
      const image = document.querySelector('.clock-background img');
      return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0;
    }, null, { timeout: 15_000 });
    await page.waitForTimeout(3_000);
    const proof = await page.evaluate(() => {
      const entries = window.__rsLcpEntries ?? [];
      const lcp = entries.at(-1);
      const image = document.querySelector('.clock-background img');
      const preload = document.querySelector('link[rel="preload"][as="image"]');
      const currentSrc = image instanceof HTMLImageElement ? image.currentSrc : '';
      const resource = performance.getEntriesByType('resource').find(({ name }) => name === currentSrc);
      return {
        lcp,
        currentSrc,
        imageFetchPriority: image?.getAttribute('fetchpriority'),
        imageSrcset: image?.getAttribute('srcset'),
        preloadHref: preload?.href ?? '',
        preloadImageSrcset: preload?.getAttribute('imagesrcset') ?? '',
        preloadImageSizes: preload?.getAttribute('imagesizes') ?? '',
        preloadFetchPriority: preload?.getAttribute('fetchpriority'),
        resource: resource ? {
          startTime: resource.startTime,
          responseEnd: resource.responseEnd,
          transferSize: resource.transferSize,
          encodedBodySize: resource.encodedBodySize,
          duration: resource.duration,
        } : null,
        matchingResourceCount: performance.getEntriesByType('resource').filter(({ name }) => name === currentSrc).length,
      };
    });
    const traceRaw = await stopTrace();
    stopTrace = null;
    const trace = summarizeTrace(traceRaw, 'unused-lcp-start', 'unused-lcp-end');
    pendingFailureTrace = { name: `lcp-${sample}`, raw: traceRaw };
    assert.ok(proof.lcp, `LCP 样本 ${sample} 未观察到候选`);
    assert.ok(['IMG', 'TIME', 'P'].includes(proof.lcp.tagName), `LCP 候选类型异常：${proof.lcp.tagName}`);
    if (proof.lcp.tagName === 'IMG') assert.equal(proof.lcp.elementUrl, proof.currentSrc);
    assert.equal(proof.preloadHref, proof.currentSrc);
    assert.equal(proof.preloadImageSrcset, proof.imageSrcset);
    assert.equal(proof.preloadImageSizes, '100vw');
    assert.equal(proof.preloadFetchPriority, 'high');
    assert.equal(proof.imageFetchPriority, 'high');
    assert.equal(proof.matchingResourceCount, 1);
    assert.ok(proof.resource?.encodedBodySize > 0);
    assert.ok(
      proof.resource?.responseEnd <= proof.lcp.startTime + 50,
      `默认背景资源应在 LCP 候选提交前完成：responseEnd=${proof.resource?.responseEnd}ms, LCP=${proof.lcp.startTime}ms`,
    );
    assert.deepEqual(sourceRequests, []);
    pendingFailureTrace = null;
    return { sample, ...proof, trace, traceRaw };
  } finally {
    if (stopTrace) await stopTrace().catch(() => {});
    await session.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    }).catch(() => {});
    await context.close();
  }
}

async function verifyColdLcp() {
  const samples = [];
  for (let index = 1; index <= 3; index += 1) {
    const result = await measureColdLcp(index);
    samples.push(result);
    console.log(`LCP ${index}/3 — ${result.lcp.startTime.toFixed(1)}ms · ${result.currentSrc}`);
  }
  const medianLcp = median(samples.map(({ lcp }) => lcp.startTime));
  const worst = [...samples].sort((a, b) => b.lcp.startTime - a.lcp.startTime)[0];
  pendingFailureTrace = { name: `lcp-${worst.sample}`, raw: worst.traceRaw };
  assert.ok(medianLcp <= 2_500, `4G 冷缓存 LCP 中位数应 ≤2500ms，实际 ${medianLcp.toFixed(1)}ms`);
  pendingFailureTrace = null;
  report.lcp = samples.map(({ traceRaw: _traceRaw, ...sample }) => sample);
  report.lcpMedianMs = medianLcp;
  pass(`4G 冷缓存 Clock LCP 中位数 ${medianLcp.toFixed(1)}ms（3 次）`);
}

async function measureTaskWindow(page, session, label, durationMs, withTrace = false) {
  await session.send('Performance.enable');
  const before = metricMap(await session.send('Performance.getMetrics'));
  const startMark = `rs-${label}-start`;
  const endMark = `rs-${label}-end`;
  const stopTrace = withTrace ? await startTrace(session) : null;
  const result = await page.evaluate(async ({ milliseconds, startName, endName }) => {
    const longTasks = [];
    const layoutShifts = [];
    const frameDeltas = [];
    let previousFrame;
    const longTaskObserver = new PerformanceObserver((list) => {
      longTasks.push(...list.getEntries().map(({ duration, startTime }) => ({ duration, startTime })));
    });
    const layoutObserver = new PerformanceObserver((list) => {
      layoutShifts.push(...list.getEntries()
        .filter((entry) => !entry.hadRecentInput)
        .map(({ value, startTime }) => ({ value, startTime })));
    });
    longTaskObserver.observe({ type: 'longtask', buffered: false });
    layoutObserver.observe({ type: 'layout-shift', buffered: false });
    performance.mark(startName);
    const startedAt = performance.now();
    await new Promise((resolvePromise) => {
      const frame = (timestamp) => {
        if (previousFrame !== undefined) frameDeltas.push(timestamp - previousFrame);
        previousFrame = timestamp;
        if (performance.now() - startedAt >= milliseconds) resolvePromise();
        else requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
    performance.mark(endName);
    longTasks.push(...longTaskObserver.takeRecords().map(({ duration, startTime }) => ({ duration, startTime })));
    layoutShifts.push(...layoutObserver.takeRecords()
      .filter((entry) => !entry.hadRecentInput)
      .map(({ value, startTime }) => ({ value, startTime })));
    longTaskObserver.disconnect();
    layoutObserver.disconnect();
    return {
      wallTimeMs: performance.now() - startedAt,
      longTasks,
      layoutShifts,
      frameDeltas,
    };
  }, { milliseconds: durationMs, startName: startMark, endName: endMark });
  const after = metricMap(await session.send('Performance.getMetrics'));
  const traceRaw = stopTrace ? await stopTrace() : null;
  const taskDurationSeconds = after.TaskDuration - before.TaskDuration;
  return {
    ...result,
    taskDurationSeconds,
    taskRatio: taskDurationSeconds / (result.wallTimeMs / 1_000),
    p50Fps: 1_000 / median(result.frameDeltas),
    slowFrameRatio: result.frameDeltas.filter((value) => value > 50).length / result.frameDeltas.length,
    trace: traceRaw ? summarizeTrace(traceRaw, startMark, endMark) : null,
    traceRaw,
  };
}

function assertTaskWindow(result, label, hidden = false) {
  assert.equal(result.longTasks.length, 0, `${label} 不应出现 Long Task`);
  assert.ok(result.taskRatio <= (hidden ? 0.01 : 0.05), `${label} TaskDuration 占比过高：${(result.taskRatio * 100).toFixed(2)}%`);
  assert.ok(result.p50Fps >= 50, `${label} p50 帧率过低：${result.p50Fps.toFixed(1)}fps`);
  assert.ok(result.slowFrameRatio <= 0.05, `${label} >50ms 慢帧占比过高：${(result.slowFrameRatio * 100).toFixed(2)}%`);
  if (result.trace) assert.equal(result.trace.longTaskCount, 0, `${label} trace 发现 >50ms RunTask`);
}

async function verifyIdlePerformance() {
  const context = await browser.newContext({ viewport: MOBILE_VIEWPORT, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  try {
    await page.goto(`${baseUrl}/clock/`, { waitUntil: 'domcontentloaded' });
    assert.equal(await page.locator('.clock-background img').count(), 1, '静置性能必须使用管理员默认图片背景');
    assert.equal(await page.locator('#bg, .orb, .ring1').count(), 0, '沉浸页不得渲染普通页常驻光球');
    await page.waitForTimeout(3_000);
    const image = await measureTaskWindow(page, session, 'idle-image', 10_000, true);
    pendingFailureTrace = { name: 'idle-image', raw: image.traceRaw };
    assertTaskWindow(image, 'Clock 图片背景静置');
    pendingFailureTrace = null;

    await page.mouse.move(20, 20);
    await page.waitForFunction(() => {
      const controls = document.querySelector('.immersive-controls');
      return controls && Number(getComputedStyle(controls).opacity) > 0.99;
    });
    await page.getByRole('button', { name: '打开 Clock 设置' }).click();
    await page.getByRole('checkbox', { name: '纯色背景' }).check();
    await page.getByRole('button', { name: '完成' }).click();
    await page.waitForTimeout(3_000);
    const solid = await measureTaskWindow(page, session, 'idle-solid', 10_000);
    assertTaskWindow(solid, 'Clock 纯色背景静置');
    assert.ok(solid.taskRatio <= image.taskRatio + 0.01, '纯色背景不应比图片背景产生更多持续任务');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.waitForTimeout(1_000);
    const reduced = await measureTaskWindow(page, session, 'idle-reduced', 5_000);
    assertTaskWindow(reduced, 'Clock reduced-motion 静置');
    report.idle = {
      image: { ...image, traceRaw: undefined, frameDeltas: undefined },
      solid: { ...solid, traceRaw: undefined, frameDeltas: undefined },
      reduced: { ...reduced, traceRaw: undefined, frameDeltas: undefined },
    };
    pass(`静置 CPU：图片 ${(image.taskRatio * 100).toFixed(2)}% / 纯色 ${(solid.taskRatio * 100).toFixed(2)}%，Long Task 0`);
  } finally {
    await context.close();
  }
}

export async function installRuntimeInstrumentation(context) {
  await context.addInitScript(() => {
    const nativeSetTimeout = window.setTimeout.bind(window);
    const nativeClearTimeout = window.clearTimeout.bind(window);
    const nativeSetInterval = window.setInterval.bind(window);
    const nativeClearInterval = window.clearInterval.bind(window);
    const timeouts = new Set();
    const intervals = new Set();
    window.setTimeout = (callback, delay, ...args) => {
      let handle;
      const wrapped = (...callbackArgs) => {
        timeouts.delete(handle);
        if (typeof callback === 'function') callback(...callbackArgs);
        else Function(callback)();
      };
      handle = nativeSetTimeout(wrapped, delay, ...args);
      timeouts.add(handle);
      return handle;
    };
    window.clearTimeout = (handle) => {
      timeouts.delete(handle);
      return nativeClearTimeout(handle);
    };
    window.setInterval = (callback, delay, ...args) => {
      const handle = nativeSetInterval(callback, delay, ...args);
      intervals.add(handle);
      return handle;
    };
    window.clearInterval = (handle) => {
      intervals.delete(handle);
      return nativeClearInterval(handle);
    };
    window.__rsTimerStats = () => ({ timeouts: timeouts.size, intervals: intervals.size });

    window.__rsDecodeLog = [];
    const nativeDecode = HTMLImageElement.prototype.decode;
    if (nativeDecode) {
      HTMLImageElement.prototype.decode = async function decode() {
        const source = this.currentSrc || this.src;
        try {
          return await nativeDecode.call(this);
        } finally {
          window.__rsDecodeLog.push({ source, finishedAt: performance.now() });
        }
      };
    }

    const NativeIntersectionObserver = window.IntersectionObserver;
    window.__rsIntersectionStats = {
      created: 0,
      disconnected: 0,
      live: 0,
      galleryCreated: 0,
      galleryDisconnected: 0,
      galleryLive: 0,
    };
    if (NativeIntersectionObserver) {
      window.IntersectionObserver = class InstrumentedIntersectionObserver {
        constructor(callback, options) {
          this.inner = new NativeIntersectionObserver(callback, options);
          this.closed = false;
          this.gallery = options?.root?.classList?.contains('immersive-gallery__panel') ?? false;
          window.__rsIntersectionStats.created += 1;
          window.__rsIntersectionStats.live += 1;
          if (this.gallery) {
            window.__rsIntersectionStats.galleryCreated += 1;
            window.__rsIntersectionStats.galleryLive += 1;
          }
        }
        observe(target) { return this.inner.observe(target); }
        unobserve(target) { return this.inner.unobserve(target); }
        takeRecords() { return this.inner.takeRecords(); }
        disconnect() {
          if (!this.closed) {
            this.closed = true;
            window.__rsIntersectionStats.disconnected += 1;
            window.__rsIntersectionStats.live -= 1;
            if (this.gallery) {
              window.__rsIntersectionStats.galleryDisconnected += 1;
              window.__rsIntersectionStats.galleryLive -= 1;
            }
          }
          return this.inner.disconnect();
        }
        get root() { return this.inner.root; }
        get rootMargin() { return this.inner.rootMargin; }
        get thresholds() { return this.inner.thresholds; }
      };
    }
  });
}

async function verifyGalleryPerformance() {
  const builtManifest = JSON.parse(await readFile(join(DIST, 'bg-manifest.json'), 'utf8'));
  const defaultEntry = builtManifest.backgrounds[0];
  assert.ok(defaultEntry, '60 图性能夹具依赖有效管理员默认背景');
  const thumbnailPath = join(DIST, decodeURIComponent(defaultEntry.variants.thumbnail.src.slice(1)));
  const fixtureBytes = await readFile(thumbnailPath);
  const fixtureManifest = {
    version: 1,
    backgrounds: Array.from({ length: 60 }, (_, index) => ({
      ...defaultEntry,
      id: index === 0 ? defaultEntry.id : `/src/assets/bg/gallery-${String(index).padStart(2, '0')}.webp`,
      variants: {
        thumbnail: index === 0 ? defaultEntry.variants.thumbnail : {
          ...defaultEntry.variants.thumbnail,
          src: `/_astro/gallery-thumb-${index}.webp`,
        },
        display: index === 0 ? defaultEntry.variants.display : {
          ...defaultEntry.variants.display,
          src: `/_astro/gallery-display-${index}.webp`,
          width: 1920,
          height: 1080,
        },
        highDensity: index === 0 ? defaultEntry.variants.highDensity : {
          ...defaultEntry.variants.highDensity,
          src: `/_astro/gallery-hd-${index}.webp`,
          width: 2560,
          height: 1440,
        },
      },
    })),
  };

  const context = await browser.newContext({
    viewport: MOBILE_VIEWPORT,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  await installRuntimeInstrumentation(context);
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  const thumbnailRequests = new Set();
  const displayRequests = new Set();
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.includes('/gallery-thumb-')) thumbnailRequests.add(pathname);
    if (/\/gallery-(?:display|hd)-/.test(pathname)) displayRequests.add(pathname);
  });
  await page.route('**/bg-manifest.json', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(fixtureManifest),
  }));
  await page.route('**/_astro/gallery-*.webp', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (/gallery-(?:display|hd)-2\.webp$/.test(pathname)) {
      await route.fulfill({ status: 500, body: 'fixture failure' });
      return;
    }
    if (/gallery-(?:display|hd)-1\.webp$/.test(pathname)) await sleep(120);
    await route.fulfill({ status: 200, contentType: 'image/webp', body: fixtureBytes });
  });

  try {
    await session.send('Performance.enable');
    await session.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await page.goto(`${baseUrl}/clock/`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: '切换 Clock 背景' }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-gallery-id]').length === 16);
    const firstPageThumbnailRequests = thumbnailRequests.size;
    assert.ok(firstPageThumbnailRequests <= 16, `图库首屏缩略图请求应 ≤16，实际 ${firstPageThumbnailRequests}`);
    assert.equal(displayRequests.size, 0, '图库打开时不得请求展示档');

    const listenerBaseline = metricMap(await session.send('Performance.getMetrics')).JSEventListeners;
    // 沉浸页字体通过 preload+onload 异步接入。document.fonts.ready 在样式表尚未
    // 转成 stylesheet 时会过早 resolve，导致字体恰好在滚动窗口中到达并触发整页
    // 换字重排（4× CPU 下可突破 50ms）。先等样式表与图库实际使用的字体稳定，
    // 再打开性能窗口；这不是放宽 Long Task 门槛，而是把字体加载初始化排除在
    // “图库滚动自身”测量区间之外。
    await page.waitForFunction(() => (
      Array.from(document.styleSheets).some((sheet) => sheet.href?.includes('fonts.googleapis.com'))
    ), undefined, { timeout: 5_000 }).catch(() => {});
    await page.evaluate(async () => {
      const sampleText = '背景预览 ABC 012';
      const selectors = ['.immersive-gallery__header h2', '.immersive-gallery__label', '.immersive-gallery__status'];
      const fontShorthands = selectors
        .map((selector) => document.querySelector(selector))
        .filter(Boolean)
        .map((element) => getComputedStyle(element).font)
        .filter(Boolean);
      await Promise.all(fontShorthands.map((font) => document.fonts.load(font, sampleText)));
      await document.fonts.ready;
    });
    const stopTrace = await startTrace(session);
    const scroll = await page.evaluate(async () => {
      const panel = document.querySelector('.immersive-gallery__panel');
      if (!(panel instanceof HTMLElement)) throw new Error('图库滚动容器不存在');
      const frameDeltas = [];
      const longTasks = [];
      const layoutShifts = [];
      let previous;
      const longTaskObserver = new PerformanceObserver((list) => longTasks.push(...list.getEntries().map(({ duration }) => duration)));
      const layoutObserver = new PerformanceObserver((list) => layoutShifts.push(...list.getEntries().filter((entry) => !entry.hadRecentInput).map(({ value }) => value)));
      longTaskObserver.observe({ type: 'longtask' });
      layoutObserver.observe({ type: 'layout-shift' });
      performance.mark('rs-gallery-scroll-start');
      const start = performance.now();
      await new Promise((resolvePromise) => {
        const frame = (timestamp) => {
          if (previous !== undefined) frameDeltas.push(timestamp - previous);
          previous = timestamp;
          const progress = Math.min(1, (performance.now() - start) / 6_000);
          panel.scrollTop = progress * Math.max(0, panel.scrollHeight - panel.clientHeight);
          if (progress >= 1) resolvePromise();
          else requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      });
      performance.mark('rs-gallery-scroll-end');
      longTasks.push(...longTaskObserver.takeRecords().map(({ duration }) => duration));
      layoutShifts.push(...layoutObserver.takeRecords()
        .filter((entry) => !entry.hadRecentInput)
        .map(({ value }) => value));
      longTaskObserver.disconnect();
      layoutObserver.disconnect();
      return {
        frameDeltas,
        longTasks,
        cumulativeLayoutShift: layoutShifts.reduce((sum, value) => sum + value, 0),
      };
    });
    const traceRaw = await stopTrace();
    const trace = summarizeTrace(traceRaw, 'rs-gallery-scroll-start', 'rs-gallery-scroll-end');
    const fpsP50 = 1_000 / median(scroll.frameDeltas);
    pendingFailureTrace = { name: 'gallery-scroll', raw: traceRaw };
    assert.ok(fpsP50 >= 50, `图库滚动 p50 应 ≥50fps，实际 ${fpsP50.toFixed(1)}fps`);
    assert.equal(scroll.longTasks.length, 0, '图库滚动不应出现 >50ms Long Task');
    assert.equal(trace.longTaskCount, 0, '图库滚动 trace 不应出现 >50ms RunTask');
    assert.ok(scroll.cumulativeLayoutShift <= 0.1, `图库 CLS 过高：${scroll.cumulativeLayoutShift}`);
    pendingFailureTrace = null;

    await page.evaluate(() => {
      const picture = document.querySelector('[data-background-layer-container]');
      window.__rsSwitchProof = { crossfadeAt: null, samples: [] };
      const observer = new MutationObserver(() => {
        if (picture?.classList.contains('is-crossfading') && window.__rsSwitchProof.crossfadeAt === null) {
          window.__rsSwitchProof.crossfadeAt = performance.now();
        }
      });
      if (picture) observer.observe(picture, { attributes: true, attributeFilter: ['class'] });
      const startedAt = performance.now();
      const sample = () => {
        const images = Array.from(picture?.querySelectorAll('img') ?? []).map((image) => ({
          complete: image.complete,
          naturalWidth: image.naturalWidth,
          opacity: Number(getComputedStyle(image).opacity),
          source: image.currentSrc || image.src,
        }));
        window.__rsSwitchProof.samples.push({ at: performance.now(), images });
        if (performance.now() - startedAt < 900) requestAnimationFrame(sample);
        else observer.disconnect();
      };
      requestAnimationFrame(sample);
    });
    await page.locator('[data-gallery-id="/src/assets/bg/gallery-01.webp"]').click();
    await page.waitForFunction(() => document.querySelector('[data-gallery-status]')?.textContent?.includes('已切换至'));
    await page.waitForTimeout(950);
    const switchProof = await page.evaluate(() => ({
      proof: window.__rsSwitchProof,
      decodeLog: window.__rsDecodeLog,
      frontSource: document.querySelector('[data-background-layer="front"]')?.currentSrc,
    }));
    report.gallery.switchProof = switchProof;
    assert.ok(switchProof.proof.samples.length > 10);
    assert.ok(switchProof.proof.samples.every(({ images }) => images.some(({ complete, naturalWidth, opacity }) => complete && naturalWidth > 0 && opacity > 0.01)), '切图期间出现全透明帧');
    const selectedDecodes = switchProof.decodeLog.filter(({ source }) => /gallery-(?:display|hd)-1/.test(source));
    assert.ok(selectedDecodes.length >= 1 && switchProof.proof.crossfadeAt !== null);
    assert.ok(Math.min(...selectedDecodes.map(({ finishedAt }) => finishedAt)) <= switchProof.proof.crossfadeAt, '图片解码必须先于可见层交叉淡入');

    const oldSource = switchProof.frontSource;
    await page.locator('[data-gallery-id="/src/assets/bg/gallery-02.webp"]').click();
    await page.waitForFunction(() => document.querySelector('[data-gallery-status]')?.textContent?.includes('预加载失败'));
    assert.equal(await page.locator('[data-background-layer="front"]').evaluate((image) => image.currentSrc), oldSource);

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.locator('[data-gallery-id="/src/assets/bg/gallery-03.webp"]').click();
    await page.waitForFunction(() => /gallery-(?:display|hd)-3/.test(
      document.querySelector('[data-background-layer="front"]')?.currentSrc ?? '',
    ));
    assert.equal(await page.locator('[data-background-layer-container]').evaluate((element) => element.classList.contains('is-crossfading')), false);
    assert.equal(await page.locator('[data-background-layer="front"]').evaluate((element) => getComputedStyle(element).transitionDuration), '0s');

    await page.keyboard.press('Escape');
    const cardCount = await page.locator('[data-gallery-id]').count();
    for (let index = 0; index < 20; index += 1) {
      await page.getByRole('button', { name: '切换 Clock 背景' }).click();
      await page.keyboard.press('Escape');
    }
    assert.equal(await page.locator('[data-gallery-id]').count(), cardCount);
    const afterCycles = metricMap(await session.send('Performance.getMetrics')).JSEventListeners;
    const observerStats = await page.evaluate(() => window.__rsIntersectionStats);
    assert.equal(observerStats.galleryLive, 1);
    assert.equal(observerStats.galleryCreated, 1);
    assert.equal(afterCycles, listenerBaseline);

    await page.getByRole('link', { name: '返回首页' }).click();
    await page.waitForURL(`${baseUrl}/`);
    await page.locator('a.tool-tag[href="/clock/"]').click();
    await page.waitForURL(`${baseUrl}/clock/`);
    await page.waitForFunction(() => document.getElementById('clock-app')?.dataset.controllerReady === 'true');
    const roundTrip = await page.evaluate(() => ({
      apps: document.querySelectorAll('#clock-app').length,
      observers: window.__rsIntersectionStats,
      timers: window.__rsTimerStats(),
    }));
    assert.equal(roundTrip.apps, 1);
    assert.equal(roundTrip.observers.galleryLive, 1);
    assert.equal(
      roundTrip.observers.galleryCreated - roundTrip.observers.galleryDisconnected,
      1,
    );

    report.gallery = {
      fpsP50,
      longTasks: scroll.longTasks.length,
      trace,
      cumulativeLayoutShift: scroll.cumulativeLayoutShift,
      firstPageThumbnailRequests,
      displayRequestsAfterSelections: displayRequests.size,
      cardsAfterScroll: cardCount,
      openCloseCycles: 20,
      observerStats: roundTrip.observers,
      timerStatsAfterRoundTrip: roundTrip.timers,
      switchDecodeCount: selectedDecodes.length,
      switchFrames: switchProof.proof.samples.length,
      transparentFrames: switchProof.proof.samples.filter(({ images }) => !images.some(({
        complete,
        naturalWidth,
        opacity,
      }) => complete && naturalWidth > 0 && opacity > 0.01)).length,
      firstDecodeFinishedAt: Math.min(...selectedDecodes.map(({ finishedAt }) => finishedAt)),
      crossfadeStartedAt: switchProof.proof.crossfadeAt,
    };
    pass(`60 图图库：p50 ${fpsP50.toFixed(1)}fps、Long Task 0、20 次开关与 View Transition 无累积`);
  } finally {
    await session.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
    await context.close();
  }
}

async function taskDurationWindow(session, milliseconds) {
  await session.send('Performance.enable');
  const before = metricMap(await session.send('Performance.getMetrics'));
  const startedAt = Date.now();
  await sleep(milliseconds);
  const after = metricMap(await session.send('Performance.getMetrics'));
  return {
    wallTimeMs: Date.now() - startedAt,
    taskDurationSeconds: after.TaskDuration - before.TaskDuration,
    taskRatio: (after.TaskDuration - before.TaskDuration) / ((Date.now() - startedAt) / 1_000),
  };
}

async function startHiddenProbe(page) {
  await page.evaluate(() => {
    const probe = {
      startedAt: performance.now(),
      mutations: 0,
      mutationDetails: [],
      longTasks: [],
      mutationObserver: null,
      longTaskObserver: null,
      recordMutations: null,
    };
    probe.recordMutations = (records) => {
      probe.mutations += records.length;
      const remaining = Math.max(0, 20 - probe.mutationDetails.length);
      probe.mutationDetails.push(...records.slice(0, remaining).map((record) => ({
        at: performance.now(),
        type: record.type,
        attributeName: record.attributeName,
        target: record.target instanceof Element
          ? `${record.target.tagName.toLowerCase()}${record.target.id ? `#${record.target.id}` : ''}`
          : record.target.nodeName,
        addedNodes: [...record.addedNodes].map((node) => (
          node instanceof Element
            ? node.outerHTML.slice(0, 500)
            : `${node.nodeName}:${node.textContent?.slice(0, 200) ?? ''}`
        )),
        removedNodes: [...record.removedNodes].map((node) => (
          node instanceof Element
            ? node.outerHTML.slice(0, 500)
            : `${node.nodeName}:${node.textContent?.slice(0, 200) ?? ''}`
        )),
      })));
    };
    probe.mutationObserver = new MutationObserver(probe.recordMutations);
    probe.mutationObserver.observe(document, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });
    try {
      probe.longTaskObserver = new PerformanceObserver((list) => {
        probe.longTasks.push(...list.getEntries().map(({ duration, startTime }) => ({
          duration,
          startTime,
        })));
      });
      probe.longTaskObserver.observe({ type: 'longtask', buffered: false });
    } catch {
      // 不支持 Long Task API 时仍由 CDP TaskDuration 给出硬门槛；当前 Chrome 应支持。
    }
    window.__rsHiddenProbe = probe;
  });
}

async function finishHiddenProbe(page) {
  return page.evaluate(() => {
    const probe = window.__rsHiddenProbe;
    if (!probe) throw new Error('隐藏页探针不存在');
    probe.recordMutations?.(probe.mutationObserver?.takeRecords() ?? []);
    probe.longTasks.push(...(probe.longTaskObserver?.takeRecords() ?? []).map(({
      duration,
      startTime,
    }) => ({ duration, startTime })));
    probe.mutationObserver?.disconnect();
    probe.longTaskObserver?.disconnect();
    delete window.__rsHiddenProbe;
    return {
      mutations: probe.mutations,
      mutationDetails: probe.mutationDetails,
      longTasks: probe.longTasks.filter(({ startTime }) => startTime >= probe.startedAt),
      startedAt: probe.startedAt,
      finishedAt: performance.now(),
    };
  });
}

async function readFocusRemainingSeconds(page) {
  const dateTime = await page.locator('[data-focus-time]').getAttribute('datetime');
  const match = /^PT(\d+)S$/.exec(dateTime ?? '');
  assert.ok(match, `Focus datetime 格式异常：${dateTime}`);
  return Number(match[1]);
}

async function verifyHiddenPages() {
  const focusPage = await createUserChromeTestPage();
  const clockPage = await createUserChromeTestPage();
  await focusPage.addInitScript(() => {
    localStorage.setItem('rs-focus-log', JSON.stringify({
      version: 1,
      entries: [{ startedAt: Date.now() - 59_000, seconds: 59 }],
    }));
  });
  const focusSession = await userChromeContext.newCDPSession(focusPage);
  const clockSession = await userChromeContext.newCDPSession(clockPage);
  try {
    await focusPage.goto(`${baseUrl}/focus/`, { waitUntil: 'load' });
    await waitForAsyncStyles(focusPage);
    await focusPage.bringToFront();
    await focusPage.getByRole('button', { name: '开始专注倒计时' }).click({ force: true });
    await focusPage.waitForFunction(() => document.getElementById('focus-app')?.dataset.phase === 'running');
    assert.equal(await focusPage.locator('[data-immersive-wake-lock]').isChecked(), false);
    await clockPage.goto(`${baseUrl}/clock/`, { waitUntil: 'load' });
    await waitForAsyncStyles(clockPage);
    await focusPage.bringToFront();
    await focusPage.waitForFunction(() => !document.hidden);
    const focusBefore = await readFocusRemainingSeconds(focusPage);
    const todayBefore = await focusPage.locator('[data-focus-today]').textContent();
    assert.notEqual(todayBefore, '0 秒');
    const focusBeforeAt = await focusPage.evaluate(() => Date.now());
    await clockPage.bringToFront();
    await focusPage.waitForFunction(() => document.hidden && document.documentElement.classList.contains('rs-page-hidden'));
    await startHiddenProbe(focusPage);
    const focusHiddenDisplay = await readFocusRemainingSeconds(focusPage);
    const focusAnimationState = await focusPage.locator('.focus-timer-shell').evaluate((element) => (
      getComputedStyle(element).animationPlayState
    ));
    const focusHidden = await taskDurationWindow(focusSession, 10_000);
    const focusProbe = await finishHiddenProbe(focusPage);
    assert.ok(focusHidden.taskRatio <= 0.01, `Focus 隐藏 CPU 应接近 0，实际 ${(focusHidden.taskRatio * 100).toFixed(2)}%`);
    assert.ok(
      focusHiddenDisplay <= focusBefore,
      `Focus 切入后台前剩余时间不得倒退增加：切页前 ${focusBefore}s，隐藏起点 ${focusHiddenDisplay}s`,
    );
    assert.equal(await readFocusRemainingSeconds(focusPage), focusHiddenDisplay);
    assert.equal(await focusPage.locator('[data-focus-today]').textContent(), todayBefore);
    assert.equal(
      focusProbe.mutations,
      0,
      `Focus 隐藏窗口不得刷新 DOM：${JSON.stringify(focusProbe.mutationDetails)}`,
    );
    assert.equal(focusProbe.longTasks.length, 0, 'Focus 隐藏窗口不得出现 Long Task');
    assert.equal(focusAnimationState, 'paused');

    await focusPage.bringToFront();
    await focusPage.waitForFunction(() => !document.hidden && !document.documentElement.classList.contains('rs-page-hidden'));
    await focusPage.waitForTimeout(350);
    const focusAfter = await readFocusRemainingSeconds(focusPage);
    const focusAfterAt = await focusPage.evaluate(() => Date.now());
    const expectedFocusAfter = Math.max(0, focusBefore - Math.round((focusAfterAt - focusBeforeAt) / 1_000));
    assert.ok(
      Math.abs(focusAfter - expectedFocusAfter) <= 1,
      `Focus 恢复后应按时间戳校准至 ${expectedFocusAfter}s，实际 ${focusAfter}s`,
    );
    const todayAfter = await focusPage.locator('[data-focus-today]').textContent();
    assert.equal(
      todayAfter,
      todayBefore,
      '未满 60 秒的新 Focus 段不得与既有短段拼接计入“今日专注”',
    );

    await clockPage.bringToFront();
    await clockPage.waitForFunction(() => !document.hidden);
    const clockBefore = await clockPage.locator('[data-clock-hour-minute]').textContent();
    await focusPage.bringToFront();
    await clockPage.waitForFunction(() => document.hidden && document.documentElement.classList.contains('rs-page-hidden'));
    await startHiddenProbe(clockPage);
    const clockAnimationState = await clockPage.locator('[data-clock-progress]').evaluate((element) => (
      getComputedStyle(element).animationPlayState
    ));
    const clockHidden = await taskDurationWindow(clockSession, 10_000);
    const clockProbe = await finishHiddenProbe(clockPage);
    assert.ok(clockHidden.taskRatio <= 0.01, `Clock 隐藏 CPU 应接近 0，实际 ${(clockHidden.taskRatio * 100).toFixed(2)}%`);
    assert.equal(await clockPage.locator('[data-clock-hour-minute]').textContent(), clockBefore);
    assert.equal(
      clockProbe.mutations,
      0,
      `Clock 隐藏窗口不得刷新 DOM：${JSON.stringify(clockProbe.mutationDetails)}`,
    );
    assert.equal(clockProbe.longTasks.length, 0, 'Clock 隐藏窗口不得出现 Long Task');
    assert.equal(clockAnimationState, 'paused');
    await clockPage.bringToFront();
    await clockPage.waitForFunction(() => !document.hidden && !document.documentElement.classList.contains('rs-page-hidden'));
    const expectedClock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
    assert.equal(await clockPage.locator('[data-clock-hour-minute]').textContent(), expectedClock);

    const viewport = await clockPage.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
      dpr: devicePixelRatio,
    }));
    report.environment.userChrome.viewport = viewport;
    report.hidden = {
      browser: OWNED_CHROME ? 'owned headed Chrome on isolated Xephyr' : 'user Chrome via Playwright CDP',
      windowSeconds: 10,
      focus: {
        ...focusHidden,
        mutations: focusProbe.mutations,
        mutationDetails: focusProbe.mutationDetails,
        longTasks: focusProbe.longTasks,
        remainingBeforeSeconds: focusBefore,
        remainingAtHiddenSeconds: focusHiddenDisplay,
        remainingAfterSeconds: focusAfter,
        expectedAfterSeconds: expectedFocusAfter,
        todayBefore,
        todayAfter,
      },
      clock: {
        ...clockHidden,
        mutations: clockProbe.mutations,
        mutationDetails: clockProbe.mutationDetails,
        longTasks: clockProbe.longTasks,
        before: clockBefore?.trim(),
        after: expectedClock,
      },
    };
    pass(`真实标签页隐藏：Focus ${(focusHidden.taskRatio * 100).toFixed(2)}% / Clock ${(clockHidden.taskRatio * 100).toFixed(2)}%，DOM 刷新 0`);
  } finally {
    await closeUserChromeTestPages([focusPage, clockPage]);
  }
}

export async function collectSoakPageSample(page, session) {
  const metrics = metricMap(await session.send('Performance.getMetrics'));
  const state = await page.evaluate(() => ({
    hidden: document.hidden,
    timers: window.__rsTimerStats?.() ?? null,
    controllerReady: document.querySelector('[data-controller-ready="true"]') !== null
      || document.getElementById('clock-app')?.dataset.controllerReady === 'true'
      || document.getElementById('focus-app')?.dataset.controllerReady === 'true',
    focusPhase: document.getElementById('focus-app')?.dataset.phase ?? null,
    focusTime: document.querySelector('[data-focus-time]')?.textContent?.trim() ?? null,
    focusRemainingSeconds: (() => {
      const dateTime = document.querySelector('[data-focus-time]')?.getAttribute('datetime') ?? '';
      const match = /^PT(\d+)S$/.exec(dateTime);
      return match ? Number(match[1]) : null;
    })(),
    focusToday: document.querySelector('[data-focus-today]')?.textContent?.trim() ?? null,
    clockTime: document.querySelector('[data-clock-hour-minute]')?.textContent?.trim() ?? null,
  }));
  return {
    heapBytes: metrics.JSHeapUsedSize,
    nodes: metrics.Nodes,
    listeners: metrics.JSEventListeners,
    taskDurationSeconds: metrics.TaskDuration,
    ...state,
  };
}

export async function collectRetainedSoakPageSample(page, session) {
  const gcStartedAt = new Date().toISOString();
  await session.send('HeapProfiler.collectGarbage');
  const gcCompletedAt = new Date().toISOString();
  return { ...await collectSoakPageSample(page, session), gcStartedAt, gcCompletedAt };
}

async function collectSoakSample(elapsedMinutes, clockPage, clockSession, focusPage, focusSession) {
  return {
    elapsedMinutes,
    capturedAt: new Date().toISOString(),
    clock: await collectSoakPageSample(clockPage, clockSession),
    focus: await collectSoakPageSample(focusPage, focusSession),
  };
}

function assertStableResourceMetric(baseline, final, key, label, tolerance = 0) {
  assert.ok(final[key] <= baseline[key] + tolerance, `${label} ${key} 增长：${baseline[key]} → ${final[key]}`);
}

function soakStartupSignature(sample) {
  return JSON.stringify(Object.fromEntries(['clock', 'focus'].map((name) => [name, {
    nodes: sample[name].nodes,
    listeners: sample[name].listeners,
    timers: sample[name].timers,
  }])));
}

async function collectStableSoakBaseline(clockPage, clockSession, focusPage, focusSession) {
  await Promise.all([
    clockPage.waitForLoadState('load'),
    focusPage.waitForLoadState('load'),
    clockPage.waitForFunction(() => document.getElementById('clock-app')?.dataset.controllerReady === 'true'),
    focusPage.waitForFunction(() => document.getElementById('focus-app')?.dataset.controllerReady === 'true'),
  ]);
  await sleep(3_000);

  const attempts = [];
  let previousSignature = null;
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    await Promise.all([
      focusSession.send('HeapProfiler.collectGarbage'),
      clockSession.send('HeapProfiler.collectGarbage'),
    ]);
    const sample = await collectSoakSample(0, clockPage, clockSession, focusPage, focusSession);
    assert.equal(sample.clock.controllerReady, true, 'Clock soak 基线采样前 controller 必须就绪');
    assert.equal(sample.focus.controllerReady, true, 'Focus soak 基线采样前 controller 必须就绪');
    const signature = soakStartupSignature(sample);
    attempts.push({
      attempt,
      capturedAt: sample.capturedAt,
      clock: {
        nodes: sample.clock.nodes,
        listeners: sample.clock.listeners,
        timers: sample.clock.timers,
      },
      focus: {
        nodes: sample.focus.nodes,
        listeners: sample.focus.listeners,
        timers: sample.focus.timers,
      },
    });
    if (signature === previousSignature) return { baseline: sample, attempts };
    previousSignature = signature;
    await sleep(1_000);
  }
  throw new Error(`soak 基线资源指标在 10 次采样内未稳定：${JSON.stringify(attempts)}`);
}

async function verifyOneHourSoak() {
  const focusPage = await createUserChromeTestPage();
  const clockPage = await createUserChromeTestPage();
  await Promise.all([
    installRuntimeInstrumentation(focusPage),
    installRuntimeInstrumentation(clockPage),
  ]);
  const focusSession = await userChromeContext.newCDPSession(focusPage);
  const clockSession = await userChromeContext.newCDPSession(clockPage);
  const samples = [];
  const retainedSamples = [];
  report.soak = {
    status: 'starting',
    durationMinutes: 60,
    sampleIntervalMinutes: 5,
    baselineStabilization: [],
    samples,
    retainedSamples,
    heapTrendBasis: 'Explicit-GC retained samples. Raw allocation samples are recorded separately.',
  };
  try {
    await Promise.all([focusSession.send('Performance.enable'), clockSession.send('Performance.enable')]);
    await focusPage.goto(`${baseUrl}/focus/`, { waitUntil: 'load' });
    await waitForAsyncStyles(focusPage);
    await focusPage.bringToFront();
    await focusPage.locator('#focus-duration-input').fill('120');
    await focusPage.getByRole('button', { name: '开始专注倒计时' }).click({ force: true });
    await focusPage.waitForFunction(() => document.getElementById('focus-app')?.dataset.phase === 'running');
    assert.equal(await focusPage.locator('[data-immersive-wake-lock]').isChecked(), false);
    await clockPage.goto(`${baseUrl}/clock/`, { waitUntil: 'load' });
    await waitForAsyncStyles(clockPage);
    await clockPage.bringToFront();
    await focusPage.waitForFunction(() => document.hidden);
    const { baseline, attempts } = await collectStableSoakBaseline(
      clockPage,
      clockSession,
      focusPage,
      focusSession,
    );
    report.soak.baselineStabilization = attempts;
    report.soak.status = 'running';
    samples.push(baseline);
    retainedSamples.push(baseline);
    console.log('SOAK 00/60 分钟 — 基线已采样（Clock 前台 / Focus 后台运行）');

    const startedAt = Date.now();
    for (let index = 1; index <= SOAK_DURATION_MS / SOAK_SAMPLE_INTERVAL_MS; index += 1) {
      const targetTime = startedAt + index * SOAK_SAMPLE_INTERVAL_MS;
      await sleep(Math.max(0, targetTime - Date.now()));
      if (index === 6) {
        await focusPage.bringToFront();
        await clockPage.waitForFunction(() => document.hidden);
      }
      const elapsedMinutes = index * 5;
      const sample = await collectSoakSample(elapsedMinutes, clockPage, clockSession, focusPage, focusSession);
      samples.push(sample);
      retainedSamples.push({ elapsedMinutes, capturedAt: new Date().toISOString(),
        clock: await collectRetainedSoakPageSample(clockPage, clockSession),
        focus: await collectRetainedSoakPageSample(focusPage, focusSession) });
      console.log(
        `SOAK ${String(elapsedMinutes).padStart(2, '0')}/60 分钟 — `
        + `Clock heap ${(sample.clock.heapBytes / 1024 / 1024).toFixed(2)}MiB · `
        + `Focus heap ${(sample.focus.heapBytes / 1024 / 1024).toFixed(2)}MiB`,
      );
    }

    await clockPage.bringToFront();
    await focusPage.waitForFunction(() => document.hidden);
    await sleep(3_000);
    await Promise.all([
      focusSession.send('HeapProfiler.collectGarbage'),
      clockSession.send('HeapProfiler.collectGarbage'),
    ]);
    const final = await collectSoakSample(60, clockPage, clockSession, focusPage, focusSession);
    Object.assign(report.soak, {
      comparableFinalAfterGc: final,
      heapGrowthBytes: {
        clock: final.clock.heapBytes - baseline.clock.heapBytes,
        focus: final.focus.heapBytes - baseline.focus.heapBytes,
      },
      rawHeapMonotonicGrowth: {
        clock: samples.every((sample, index) => index === 0 || sample.clock.heapBytes > samples[index - 1].clock.heapBytes),
        focus: samples.every((sample, index) => index === 0 || sample.focus.heapBytes > samples[index - 1].focus.heapBytes),
      },
      heapMonotonicGrowth: {
        clock: retainedSamples.every((sample, index) => index === 0 || sample.clock.heapBytes > retainedSamples[index - 1].clock.heapBytes),
        focus: retainedSamples.every((sample, index) => index === 0 || sample.focus.heapBytes > retainedSamples[index - 1].focus.heapBytes),
      },
    });
    for (const [name, label] of [['clock', 'Clock'], ['focus', 'Focus']]) {
      const allowedHeapGrowth = Math.max(5 * 1024 * 1024, baseline[name].heapBytes * 0.1);
      const heapGrowth = final[name].heapBytes - baseline[name].heapBytes;
      assert.ok(heapGrowth <= allowedHeapGrowth, `${label} 一小时 heap 增长 ${(heapGrowth / 1024 / 1024).toFixed(2)}MiB`);
      assertStableResourceMetric(baseline[name], final[name], 'nodes', label);
      assertStableResourceMetric(baseline[name], final[name], 'listeners', label);
      assertStableResourceMetric(baseline[name].timers, final[name].timers, 'timeouts', `${label} timer`);
      assertStableResourceMetric(baseline[name].timers, final[name].timers, 'intervals', `${label} timer`);
      const heapTrend = retainedSamples.map((sample) => sample[name].heapBytes);
      const monotonicallyGrowing = heapTrend.every((value, index) => (
        index === 0 || value > heapTrend[index - 1]
      ));
      assert.equal(monotonicallyGrowing, false, `${label} 一小时 GC 后保留 heap 持续单调增长`);
    }

    await focusPage.bringToFront();
    await focusPage.waitForFunction(() => !document.hidden);
    await focusPage.waitForTimeout(400);
    const focusRestored = await collectSoakPageSample(focusPage, focusSession);
    assert.equal(focusRestored.focusPhase, 'running');
    assert.ok(Number.isFinite(focusRestored.focusRemainingSeconds));
    const remainingMinutes = focusRestored.focusRemainingSeconds / 60;
    assert.ok(remainingMinutes >= 58 && remainingMinutes <= 61, `一小时后 Focus 应剩余约 60 分钟，实际 ${focusRestored.focusTime}`);
    assert.notEqual(focusRestored.focusToday, '0 秒');

    Object.assign(report.soak, {
      status: 'passed',
      restoredFocus: focusRestored,
    });
    pass(`一小时 soak：Clock heap ${((final.clock.heapBytes - baseline.clock.heapBytes) / 1024 / 1024).toFixed(2)}MiB，Focus ${((final.focus.heapBytes - baseline.focus.heapBytes) / 1024 / 1024).toFixed(2)}MiB`);
  } finally {
    await closeUserChromeTestPages([focusPage, clockPage]);
  }
}

async function main() {
  await removeOldFailureTraces();
  await startStaticServer();
  if (ENTRY_ONLY) {
    browser = await launchBrowser();
    report.environment.chromium = browser.version();
    await verifyEntryAndSeo();
    report.soak = { skipped: true, reason: '--entry-only 只验证入口与索引，不执行性能或一小时 soak' };
    return;
  }
  if (OWNED_CHROME) await startOwnedChrome();
  else await connectUserChrome();
  browser = await launchBrowser();
  report.environment.chromium = browser.version();
  console.log(
    `环境 — 自动化 Chromium ${report.environment.chromium} · ${MOBILE_VIEWPORT.width}×${MOBILE_VIEWPORT.height} @2x`
    + `；${OWNED_CHROME ? '独占测试 Chrome' : '用户 Chrome'} ${report.environment.userChrome.version}`,
  );
  await verifyEntryAndSeo();
  await verifyStaticPerformanceContracts();
  await verifyColdLcp();
  await verifyIdlePerformance();
  await verifyGalleryPerformance();
  await verifyHiddenPages();
  if (SHORT_MODE) {
    report.soak = { skipped: true, reason: '--short 仅供开发期短门槛迭代；正式 npm script 不带该参数' };
    console.log('SHORT — 已跳过一小时 soak；正式验收必须运行无参数 npm script。');
  } else {
    await verifyOneHourSoak();
  }
}

const isMain = process.argv[1] && await realpath(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      void cleanup().finally(() => process.exit(128 + (signal === 'SIGINT' ? 2 : 15)));
    });
  }

  try {
    await main();
    await saveReport('passed');
    console.log(`\n✓ ${ENTRY_ONLY ? '入口 / SEO（未执行性能）' : '步骤 09 入口 / SEO / 性能'}验证通过。测量 JSON：${RESULT_PATH}`);
  } catch (error) {
    await saveReport('failed', error).catch(() => {});
    throw error;
  } finally {
    try { await cleanup(); }
    finally { if (report.status) await writeFile(RESULT_PATH, `${JSON.stringify(report, null, 2)}\n`); }
  }
}
