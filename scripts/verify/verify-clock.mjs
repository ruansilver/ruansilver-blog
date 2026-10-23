import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { access, mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { analyzeImage } from '../../src/lib/immersive-backgrounds/analyze-image.ts';
import { clockTimeSnapshot } from '../../src/lib/immersive-pages/clock-time.ts';
import {
  MAX_LOCAL_OVERLAY,
  decideImmersiveReadability,
  decideRegionReadability,
} from '../../src/lib/immersive-pages/readability.ts';

const PROJECT_ROOT = process.cwd();
const DIST = join(PROJECT_ROOT, 'dist');
const OUTPUT = join(PROJECT_ROOT, 'output', 'playwright');
const temporaryRoot = await mkdtemp(join(tmpdir(), 'ruansilver-clock-'));
const fixtureDirectory = join(temporaryRoot, 'readability-fixtures');
const HOST = '127.0.0.1';
const PORT = 4416;
const BASE_URL = `http://${HOST}:${PORT}`;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.xml': 'application/xml; charset=utf-8',
};

function pass(name) {
  console.log(`PASS — ${name}`);
}

function approximately(actual, expected, tolerance, label) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}：预期 ${expected}±${tolerance}，实际 ${actual}`,
  );
}

function verifyTimeBoundaries() {
  const beforeMidnight = new Date(2024, 1, 29, 23, 59, 59, 999);
  const leapDay = clockTimeSnapshot(beforeMidnight);
  assert.equal(leapDay.time, '23:59');
  assert.equal(leapDay.seconds, '59');
  assert.equal(leapDay.date, '2024年02月29日');
  assert.equal(leapDay.weekday, '星期四');
  assert.equal(leapDay.millisecondsUntilNextMinute, 1);
  assert.equal(clockTimeSnapshot(leapDay.nextMinuteTimestamp).time, '00:00');
  assert.equal(clockTimeSnapshot(leapDay.nextMinuteTimestamp).date, '2024年03月01日');

  const monthEnd = clockTimeSnapshot(new Date(2026, 3, 30, 23, 59, 59, 900));
  assert.equal(clockTimeSnapshot(monthEnd.nextMinuteTimestamp).date, '2026年05月01日');

  const yearEnd = clockTimeSnapshot(new Date(2026, 11, 31, 23, 59, 59, 500));
  const newYear = clockTimeSnapshot(yearEnd.nextMinuteTimestamp);
  assert.equal(newYear.time, '00:00');
  assert.equal(newYear.date, '2027年01月01日');

  const middle = clockTimeSnapshot(new Date(2026, 7, 10, 12, 34, 30, 250));
  approximately(middle.minuteProgress, 0.5041667, 0.000001, '分钟进度');
  assert.equal(middle.millisecondsUntilNextSecond, 750);
  assert.throws(() => clockTimeSnapshot(Number.NaN), /有效日期/);
  pass('23:59 跨日、月末、年末、闰日与分钟进度边界');
}

async function writeReadabilityFixtures() {
  const width = 640;
  const height = 360;
  await mkdir(fixtureDirectory, { recursive: true });

  const rawFixture = async (name, pixel) => {
    const data = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const offset = (y * width + x) * 3;
        const [red, green, blue] = pixel(x, y);
        data[offset] = red;
        data[offset + 1] = green;
        data[offset + 2] = blue;
      }
    }
    const filePath = join(fixtureDirectory, name);
    await sharp(data, { raw: { width, height, channels: 3 } })
      .webp({ quality: 94 })
      .toFile(filePath);
    return filePath;
  };

  return [
    {
      name: '纯白雪景',
      path: await rawFixture('clock-l3-01-snow.webp', () => [255, 255, 255]),
    },
    {
      name: '纯黑夜空',
      path: await rawFixture('clock-l3-02-night.webp', () => [0, 0, 0]),
    },
    {
      name: '高饱和霓虹',
      path: await rawFixture('clock-l3-03-neon.webp', (x, y) => (
        (Math.floor(x / 40) + Math.floor(y / 36)) % 3 === 0
          ? [255, 0, 164]
          : (x % 80 < 40 ? [0, 246, 255] : [75, 0, 255])
      )),
    },
    {
      name: '低对比灰雾',
      path: await rawFixture('clock-l3-04-fog.webp', (x, y) => {
        const value = 132 + Math.round(9 * Math.sin(x / 31) + 7 * Math.cos(y / 27));
        return [value, value + 3, value + 5];
      }),
    },
    {
      name: '上暗下亮渐变',
      path: await rawFixture('clock-l3-05-gradient.webp', (_x, y) => {
        const value = Math.round((y / (height - 1)) * 255);
        return [value, value, value];
      }),
    },
    {
      name: '高频细节纹理',
      path: await rawFixture('clock-l3-06-texture.webp', (x, y) => {
        const value = (x + y) % 4 < 2 ? 8 : 248;
        return [value, value, value];
      }),
    },
  ];
}

async function verifyReadabilityFixtures() {
  const fixtures = await writeReadabilityFixtures();
  for (const fixture of fixtures) {
    const measurements = await analyzeImage(fixture.path);
    const decisions = decideImmersiveReadability(measurements.center, measurements.lowerThird);
    for (const [label, decision] of [
      ['时间大字', decisions.time],
      ['角落微字', decisions.microcopy],
    ]) {
      assert.ok(decision.overlayOpacity >= 0 && decision.overlayOpacity <= MAX_LOCAL_OVERLAY);
      assert.ok(
        decision.estimatedContrast + 1e-6 >= decision.targetContrast || decision.shadow,
        `${fixture.name} / ${label} 既未达到目标对比度，也未启用字形光晕兜底`,
      );
    }
  }

  const white = decideRegionReadability({ mean: 1, p10: 1, p90: 1, contrast: 1 }, 3);
  const black = decideRegionReadability({ mean: 0, p10: 0, p90: 0, contrast: 1 }, 3);
  assert.equal(white.tone, 'dark');
  assert.equal(black.tone, 'light');
  assert.equal(decideRegionReadability(null, 4.5).shadow, true);
  pass('L-3 六类极端夹具的自动明暗、0–60% 局部蒙层与光晕兜底');
}

async function verifySourceContracts() {
  await Promise.all([
    readFile(join(DIST, '_routes.json'), 'utf8').then((source) => {
      assert.deepEqual(JSON.parse(source), {
        version: 1, include: ['/api/transfer', '/api/transfer/*'], exclude: [],
      }, 'Functions 必须仅覆盖 Transfer API，Clock 保持静态');
    }),
    assert.rejects(access(join(DIST, '_worker.js')), { code: 'ENOENT' }),
  ]);

  const [baseSource, clockSource, settingsSource, immersiveCss, packageJson, clockHtml, homeHtml] = await Promise.all([
    readFile(join(PROJECT_ROOT, 'src/layouts/Base.astro'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'src/pages/clock.astro'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'src/components/immersive/ImmersiveSettings.astro'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'src/styles/immersive.css'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'package.json'), 'utf8'),
    readFile(join(DIST, 'clock', 'index.html'), 'utf8'),
    readFile(join(DIST, 'index.html'), 'utf8'),
  ]);

  const packageData = JSON.parse(packageJson);
  assert.ok(packageData.scripts.build.startsWith('node scripts/check-content.mjs &&'));
  assert.doesNotMatch(`${clockSource}\n${settingsSource}\n${immersiveCss}`, /backdrop-filter/);
  assert.doesNotMatch(clockSource, /\b(?:setInterval|requestAnimationFrame)\s*\(/);
  assert.doesNotMatch(clockSource, /localStorage\.(?:getItem|setItem)\(['"]rs-(?:bg-clock|clock|focus)/);

  assert.match(clockHtml, /data-immersive="true"/);
  assert.match(clockHtml, /data-immersive-cursor/);
  assert.match(settingsSource, /data-immersive-custom-cursor/);
  assert.doesNotMatch(clockHtml, /id="(?:nav|bg|rs-search|rs-zoom)"/);
  assert.doesNotMatch(clockHtml, /class="(?:crop|foot)/);
  assert.doesNotMatch(clockHtml, /\/src\/assets\/bg\//);
  assert.match(homeHtml, /id="nav"/);
  assert.match(homeHtml, /class="foot"/);
  assert.match(baseSource, /root\.hasAttribute\('data-immersive'\)/);
  pass('Base opt-in 沉浸外壳、纯静态产物、内容守卫顺序、零模糊与无 \/src 浏览器路径');
}

function createStaticServer() {
  return createServer(async (request, response) => {
    try {
      const requestUrl = new URL(request.url ?? '/', BASE_URL);
      let pathname = decodeURIComponent(requestUrl.pathname).replace(/^\/+/, '');
      if (!pathname || pathname.endsWith('/')) pathname += 'index.html';
      if (!extname(pathname)) pathname += '/index.html';
      const filePath = join(DIST, pathname);
      if (!filePath.startsWith(`${DIST}/`)) throw new Error('越界路径');
      const body = await readFile(filePath);
      response.writeHead(200, {
        'content-type': MIME[extname(filePath)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      response.end(body);
    } catch {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
    }
  });
}

async function launchBrowser() {
  const args = ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'];
  try {
    return await chromium.launch({ args });
  } catch {
    try {
      return await chromium.launch({ channel: 'msedge', args });
    } catch {
      return chromium.launch({ channel: 'chrome', args });
    }
  }
}

function collectPageErrors(page, errors) {
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });
}

async function clockState(page) {
  return page.evaluate(() => {
    const app = document.getElementById('clock-app');
    const controls = document.querySelector('.immersive-controls');
    const progress = document.querySelector('[data-clock-progress]');
    const shell = document.querySelector('.clock-time-shell');
    const seconds = document.querySelector('[data-clock-seconds-value]');
    return {
      time: document.querySelector('[data-clock-hour-minute]')?.textContent ?? '',
      seconds: seconds?.textContent ?? '',
      secondsOpacity: seconds ? Number(getComputedStyle(seconds).opacity) : -1,
      controlsOpacity: controls ? Number(getComputedStyle(controls).opacity) : -1,
      progressTransform: progress ? getComputedStyle(progress).transform : 'none',
      progressPlayState: progress ? getComputedStyle(progress).animationPlayState : 'absent',
      shellAnimation: shell ? getComputedStyle(shell).animationName : 'absent',
      shellPlayState: shell ? getComputedStyle(shell).animationPlayState : 'absent',
      idle: app?.classList.contains('clock-idle') ?? false,
      locked: document.documentElement.classList.contains('rs-lock'),
      modalHidden: document.getElementById('immersive-settings')?.hidden ?? true,
      controllerReady: app?.dataset.controllerReady ?? '',
      scrollWidth: document.documentElement.scrollWidth,
      viewportWidth: innerWidth,
    };
  });
}

function transformScale(transform) {
  if (!transform || transform === 'none') return 1;
  const match = transform.match(/^matrix\(([^,]+)/);
  return match ? Number(match[1]) : 1;
}

async function verifyDesktop(browser) {
  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  const errors = [];
  const sourceRequests = [];
  collectPageErrors(page, errors);
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/src/')) sourceRequests.push(request.url());
  });
  await page.goto(`${BASE_URL}/clock/`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(350);
  let state = await clockState(page);
  assert.match(state.time, /^\d{2}:\d{2}$/);
  assert.match(state.seconds, /^:\d{2}$/);
  assert.equal(state.secondsOpacity, 0);
  assert.equal(state.controllerReady, 'true');
  assert.equal(await page.locator('#nav, #bg, #rs-search, #rs-zoom, body > footer').count(), 0);
  const hasBackgroundImage = await page.locator('#clock-app').evaluate((element) => (
    element.classList.contains('has-background-image')
  ));
  const backgroundImage = page.locator('.clock-background img');
  assert.equal(await backgroundImage.count(), hasBackgroundImage ? 1 : 0);
  if (hasBackgroundImage) {
    assert.match(await backgroundImage.getAttribute('src'), /^\/_astro\/.+\.webp$/);
    assert.ok(await backgroundImage.evaluate((image) => image.naturalWidth > 0));
    assert.equal(await page.locator('link[rel="preload"][as="image"]').count(), 1);
  }
  assert.equal(sourceRequests.length, 0);

  await page.mouse.move(420, 180);
  await page.waitForFunction(() => {
    const cursor = document.querySelector('[data-immersive-cursor]');
    return cursor && Number(getComputedStyle(cursor).opacity) > 0.9;
  });
  const cursorState = await page.locator('[data-immersive-cursor]').evaluate((element) => ({
    opacity: getComputedStyle(element).opacity,
    transform: element.style.transform,
  }));
  assert.ok(Number(cursorState.opacity) > 0.9);
  assert.match(cursorState.transform, /420px.*180px/);
  assert.equal(await page.locator('#clock-app').evaluate((element) => getComputedStyle(element).cursor), 'none');
  assert.equal(await page.getByRole('button', { name: '打开 Clock 设置' }).evaluate((element) => getComputedStyle(element).cursor), 'none');

  const firstProgress = transformScale(state.progressTransform);
  await page.waitForTimeout(240);
  state = await clockState(page);
  assert.ok(transformScale(state.progressTransform) > firstProgress, '秒进度线应由 CSS 动画平滑推进');

  await page.mouse.move(620, 120);
  await page.waitForFunction(() => document.getElementById('clock-app')?.classList.contains('clock-idle'), null, {
    timeout: 3000,
  });
  state = await clockState(page);
  assert.equal(state.idle, true);
  await page.waitForTimeout(240);
  state = await clockState(page);
  assert.equal(state.controlsOpacity, 0);
  await page.mouse.move(24, 24);
  await page.waitForFunction(() => {
    const controls = document.querySelector('.immersive-controls');
    return controls && Number(getComputedStyle(controls).opacity) > 0.99;
  }, null, { timeout: 300 });
  state = await clockState(page);
  assert.equal(state.idle, false);
  assert.ok(state.controlsOpacity >= 0.99);

  await page.getByRole('button', { name: '打开 Clock 设置' }).click();
  await page.waitForTimeout(60);
  state = await clockState(page);
  assert.equal(state.modalHidden, false);
  assert.equal(state.locked, true);
  assert.equal(state.progressPlayState, 'paused');
  assert.equal(state.shellPlayState, 'paused');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '关闭设置');
  assert.equal(await page.getByRole('dialog', { name: 'Clock 设置' }).getByRole('button', { name: '关闭设置' }).evaluate((element) => getComputedStyle(element).cursor), 'pointer');

  const doneButton = page.getByRole('button', { name: '完成' });
  await doneButton.focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '关闭设置');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), '完成');

  await page.getByRole('checkbox', { name: '数字秒' }).check();
  const cursorToggle = page.getByRole('checkbox', { name: '十字光标' });
  assert.equal(await cursorToggle.isChecked(), true);
  await cursorToggle.uncheck();
  assert.equal(await page.locator('#clock-app').evaluate((element) => getComputedStyle(element).cursor), 'default');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('rs-focus-prefs') ?? '{}').clock?.customCursor), false);
  await cursorToggle.check();
  await page.getByRole('combobox', { name: '文字明暗' }).selectOption('dark');
  await page.getByRole('slider', { name: '局部蒙层' }).fill('60');
  assert.equal(await page.locator('[data-immersive-overlay-output]').textContent(), '60%');
  await doneButton.click();
  await page.waitForTimeout(80);
  state = await clockState(page);
  assert.equal(state.modalHidden, true);
  assert.equal(state.locked, false);
  assert.ok(state.secondsOpacity > 0.8);
  assert.equal(state.progressPlayState, 'running');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'clock-settings-button');
  assert.equal(await page.locator('[data-immersive-cursor]').evaluate((element) => getComputedStyle(element).opacity), '0');
  const secondsBefore = state.seconds;
  await page.waitForTimeout(1100);
  state = await clockState(page);
  assert.notEqual(state.seconds, secondsBefore);

  await page.mouse.move(30, 30);
  await page.screenshot({ path: join(OUTPUT, 'clock-step06-desktop.png') });
  assert.deepEqual(errors, []);
  await context.close();
  pass('桌面 Clock：时间 / CSS 秒线 / 控件淡出 / 设置焦点陷阱 / 动画冻结');
}

async function verifyReducedMotion(browser) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 } });
  const page = await context.newPage();
  const errors = [];
  collectPageErrors(page, errors);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${BASE_URL}/clock/`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2600);
  const state = await clockState(page);
  assert.equal(state.shellAnimation, 'none');
  assert.equal(await page.locator('#clock-app').evaluate((element) => getComputedStyle(element).cursor), 'default');
  assert.equal(state.controlsOpacity, 1);
  assert.match(state.time, /^\d{2}:\d{2}$/);
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'clock-back');
  await page.screenshot({ path: join(OUTPUT, 'clock-step06-reduced-motion.png') });
  assert.deepEqual(errors, []);
  await context.close();
  pass('reduced-motion 停用微移 / 淡出 / 进度动画且功能可达');
}

async function verifyMobile(browser) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const errors = [];
  collectPageErrors(page, errors);
  await page.goto(`${BASE_URL}/clock/`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(300);
  let state = await clockState(page);
  assert.ok(state.scrollWidth <= state.viewportWidth);
  await page.touchscreen.tap(195, 422);
  await page.getByRole('button', { name: '打开 Clock 设置' }).tap();
  assert.equal((await clockState(page)).modalHidden, false);
  assert.equal(await page.locator('.immersive-settings__cursor-group').isHidden(), true);
  const panelBox = await page.locator('.immersive-settings__panel').boundingBox();
  assert.ok(panelBox && panelBox.x >= 0 && panelBox.x + panelBox.width <= 390);
  await page.getByRole('button', { name: '完成' }).tap();
  await page.screenshot({ path: join(OUTPUT, 'clock-step06-mobile.png') });
  assert.deepEqual(errors, []);
  await context.close();
  pass('390×844 触屏布局、点击唤醒、弹层边界与零横向溢出');
}

async function installApiStubs(context, { supported }) {
  await context.addInitScript(({ apiSupported }) => {
    window.__clockApi = {
      fullscreenActive: false,
      fullscreenRequests: 0,
      fullscreenExits: 0,
      wakeRequests: 0,
      wakeReleases: 0,
      wakeReject: false,
      hidden: false,
    };

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => window.__clockApi.hidden,
    });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (window.__clockApi.hidden ? 'hidden' : 'visible'),
    });
    window.__setClockHidden = (hidden) => {
      window.__clockApi.hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    };

    Object.defineProperty(document, 'fullscreenEnabled', {
      configurable: true,
      get: () => apiSupported,
    });
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => (window.__clockApi.fullscreenActive ? document.documentElement : null),
    });
    Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
      configurable: true,
      value: async () => {
        window.__clockApi.fullscreenRequests += 1;
        window.__clockApi.fullscreenActive = true;
        document.dispatchEvent(new Event('fullscreenchange'));
      },
    });
    Object.defineProperty(document, 'exitFullscreen', {
      configurable: true,
      value: async () => {
        window.__clockApi.fullscreenExits += 1;
        window.__clockApi.fullscreenActive = false;
        document.dispatchEvent(new Event('fullscreenchange'));
      },
    });

    const wakeLock = apiSupported ? {
      request: async () => {
        window.__clockApi.wakeRequests += 1;
        if (window.__clockApi.wakeReject) throw new DOMException('拒绝', 'NotAllowedError');
        const sentinel = new EventTarget();
        sentinel.released = false;
        sentinel.release = async () => {
          if (sentinel.released) return;
          sentinel.released = true;
          window.__clockApi.wakeReleases += 1;
          sentinel.dispatchEvent(new Event('release'));
        };
        return sentinel;
      },
    } : undefined;
    Object.defineProperty(Navigator.prototype, 'wakeLock', {
      configurable: true,
      get: () => wakeLock,
    });
  }, { apiSupported: supported });
}

async function verifyBrowserApis(browser) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  await installApiStubs(context, { supported: true });
  const page = await context.newPage();
  const errors = [];
  collectPageErrors(page, errors);
  await page.goto(`${BASE_URL}/clock/`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(100);

  await page.keyboard.press('f');
  assert.equal(await page.locator('[data-clock-fullscreen]').getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('F');
  assert.equal(await page.locator('[data-clock-fullscreen]').getAttribute('aria-pressed'), 'false');

  await page.getByRole('button', { name: '打开 Clock 设置' }).focus();
  await page.keyboard.press('Enter');
  const toneSelect = page.getByRole('combobox', { name: '文字明暗' });
  await toneSelect.focus();
  const fullscreenRequestsBeforeTyping = await page.evaluate(() => window.__clockApi.fullscreenRequests);
  await page.keyboard.press('f');
  assert.equal(
    await page.evaluate(() => window.__clockApi.fullscreenRequests),
    fullscreenRequestsBeforeTyping,
  );

  const wakeToggle = page.getByRole('checkbox', { name: '防息屏' });
  await wakeToggle.check();
  await page.waitForTimeout(30);
  assert.equal(await page.locator('[data-immersive-wake-status]').textContent(), '已开启');
  assert.equal(await page.evaluate(() => window.__clockApi.wakeRequests), 1);

  await page.evaluate(() => window.__setClockHidden(true));
  await page.waitForTimeout(30);
  assert.equal(await page.evaluate(() => window.__clockApi.wakeReleases), 1);
  assert.match(await page.locator('[data-immersive-wake-status]').textContent(), /隐藏/);
  await page.evaluate(() => window.__setClockHidden(false));
  await page.waitForTimeout(30);
  assert.equal(await page.evaluate(() => window.__clockApi.wakeRequests), 2);
  await wakeToggle.uncheck();
  await page.waitForTimeout(30);
  assert.equal(await page.evaluate(() => window.__clockApi.wakeReleases), 2);
  assert.equal(await page.locator('[data-immersive-wake-status]').textContent(), '关闭');

  await page.evaluate(() => { window.__clockApi.wakeReject = true; });
  await wakeToggle.check();
  await page.waitForTimeout(30);
  assert.match(await page.locator('[data-immersive-wake-status]').textContent(), /未能开启/);
  assert.deepEqual(errors, []);
  await context.close();

  const unsupportedContext = await browser.newContext({ viewport: { width: 900, height: 700 } });
  await installApiStubs(unsupportedContext, { supported: false });
  const unsupportedPage = await unsupportedContext.newPage();
  const unsupportedErrors = [];
  collectPageErrors(unsupportedPage, unsupportedErrors);
  await unsupportedPage.goto(`${BASE_URL}/clock/`, { waitUntil: 'domcontentloaded' });
  await unsupportedPage.waitForTimeout(100);
  assert.equal(await unsupportedPage.locator('[data-clock-fullscreen]').isHidden(), true);
  await unsupportedPage.getByRole('button', { name: '打开 Clock 设置' }).click();
  assert.equal(await unsupportedPage.getByRole('checkbox', { name: '防息屏' }).isDisabled(), true);
  assert.match(await unsupportedPage.locator('[data-immersive-wake-status]').textContent(), /不支持/);
  assert.deepEqual(unsupportedErrors, []);
  await unsupportedContext.close();
  pass('Fullscreen / Wake Lock 用户手势、隐藏释放、恢复重申请、拒绝与不支持降级');
}

async function verifyBrowser() {
  await mkdir(OUTPUT, { recursive: true });
  const server = createStaticServer();
  let browser;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(PORT, HOST, resolve);
    });
    browser = await launchBrowser();
    await verifyDesktop(browser);
    await verifyReducedMotion(browser);
    await verifyMobile(browser);
    await verifyBrowserApis(browser);
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
  pass('自带静态服务器与浏览器均已关闭，截图仅写入 output/playwright');
}

let completed = false;
try {
  verifyTimeBoundaries();
  await verifyReadabilityFixtures();
  await verifySourceContracts();
  await verifyBrowser();
  completed = true;
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}

if (completed) {
  pass('L-3 六类临时可读性夹具已从系统临时目录清理');
  console.log('\n✓ Clock：时间、可读性、沉浸 DOM、无障碍、动效冻结与 API 降级验证通过。');
}
