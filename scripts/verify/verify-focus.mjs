import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { access, readFile } from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright';
import { FocusAudioController } from '../../src/lib/immersive-pages/focus-audio.ts';
import {
  createFocusLog,
  appendFocusSession,
  focusSecondsForLocalDay,
  focusSessionEntries,
} from '../../src/lib/immersive-pages/focus-stats.ts';
import {
  createFocusTimer,
  focusTimerSnapshot,
  formatFocusRemaining,
  normalizeFocusPresetMinutes,
  transitionFocusTimer,
} from '../../src/lib/immersive-pages/focus-timer.ts';
import { ScreenWakeLockController } from '../../src/lib/immersive-pages/screen-wake-lock.ts';
import { validateFocusDefaults } from '../lib/validate-focus-defaults.mjs';
import { readBackgroundPaths } from '../lib/validate-tools.mjs';

const PROJECT_ROOT = process.cwd();
const DIST = join(PROJECT_ROOT, 'dist');
const OUTPUT = join(PROJECT_ROOT, 'output', 'playwright');
const HOST = '127.0.0.1';
const PORT = 4417;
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

function transition(state, action) {
  return transitionFocusTimer(state, action);
}

function verifyDefaultGuard() {
  const valid = {
    defaultBackground: '',
    durationMinutes: 25,
    presetMinutes: [15, 25, 45, 60],
    sound: 'glass',
    soundEnabled: true,
    volume: 0.35,
    showSeconds: false,
    autoHideControls: true,
    breathingEnabled: false,
    textTone: 'auto',
    overlayMode: 'auto',
    overlayPercent: 0,
    solidBackground: false,
  };
  assert.deepEqual(validateFocusDefaults(valid), []);
  assert.ok(validateFocusDefaults({ ...valid, extra: true }).some(({ code }) => code === 'unknown-field'));
  assert.ok(validateFocusDefaults({ ...valid, durationMinutes: 0 }).some(({ code }) => code === 'invalid-duration'));
  assert.ok(validateFocusDefaults({ ...valid, presetMinutes: [25, 15] }).some(({ code }) => code === 'unsorted-presets'));
  assert.ok(validateFocusDefaults({ ...valid, presetMinutes: [25, 25] }).some(({ code }) => code === 'duplicate-preset'));
  assert.ok(validateFocusDefaults({ ...valid, sound: 'alarm' }).some(({ code }) => code === 'invalid-sound'));
  assert.ok(validateFocusDefaults({ ...valid, volume: Number.NaN }).some(({ code }) => code === 'invalid-volume'));
  assert.ok(validateFocusDefaults({ ...valid, showSeconds: 'false' }).some(({ code }) => code === 'invalid-boolean'));
  assert.ok(validateFocusDefaults({ ...valid, solidBackground: 'false' }).some(({ code }) => code === 'invalid-boolean'));
  assert.ok(validateFocusDefaults({ ...valid, textTone: 'sepia' }).some(({ code }) => code === 'invalid-tone'));
  assert.ok(validateFocusDefaults({ ...valid, overlayMode: 'fixed' }).some(({ code }) => code === 'invalid-overlay-mode'));
  assert.ok(validateFocusDefaults({ ...valid, overlayPercent: 61 }).some(({ code }) => code === 'invalid-overlay-percent'));
  const missing = { ...valid };
  delete missing.soundEnabled;
  assert.ok(validateFocusDefaults(missing).some(({ code }) => code === 'missing-field'));
  assert.deepEqual(normalizeFocusPresetMinutes([60, 15, 25]), [15, 25, 60]);
  assert.equal(normalizeFocusPresetMinutes([25, 25]), null);
  pass('Focus 默认设置字段、范围、预设唯一有序与音色枚举守卫');
}

function verifyTimerStateMachine() {
  let state = createFocusTimer(25);
  let result = transition(state, { type: 'start', now: 1_000 });
  state = result.state;
  result = transition(state, { type: 'advance', now: 301_000 });
  state = result.state;
  assert.equal(focusTimerSnapshot(state, 301_000).remainingMs, 1_200_000);

  result = transition(state, { type: 'pause', now: 361_000 });
  state = result.state;
  assert.equal(state.phase, 'paused');
  assert.equal(state.elapsedMs, 360_000);
  assert.equal(focusTimerSnapshot(state, 961_000).elapsedMs, 360_000);

  result = transition(state, { type: 'start', now: 961_000 });
  state = result.state;
  result = transition(state, { type: 'advance', now: 2_101_500 });
  state = result.state;
  assert.equal(state.phase, 'completed');
  assert.equal(result.session?.reason, 'completed');
  assert.equal(result.session?.elapsedMs, 1_500_000);
  assert.equal(focusTimerSnapshot(state, 9_999_999).remainingMs, 0);

  const repeated = transition(state, { type: 'advance', now: 2_999_000 });
  assert.equal(repeated.session, null);
  const resetAfterComplete = transition(state, { type: 'reset', now: 2_999_000 });
  assert.equal(resetAfterComplete.session, null);
  assert.equal(resetAfterComplete.state.phase, 'idle');

  let backward = transition(createFocusTimer(5), { type: 'start', now: 10_000 }).state;
  backward = transition(backward, { type: 'advance', now: 70_000 }).state;
  const frozen = transition(backward, { type: 'advance', now: 20_000 }).state;
  assert.equal(focusTimerSnapshot(frozen, 20_000).elapsedMs, 60_000);

  let blocked = transition(createFocusTimer(25), { type: 'start', now: 0 }).state;
  const jumped = transition(blocked, { type: 'advance', now: 5 * 60_000 });
  assert.equal(focusTimerSnapshot(jumped.state, 5 * 60_000).remainingMs, 20 * 60_000);
  assert.deepEqual(formatFocusRemaining(1_500_001), { clock: '25:01', minutes: '25', seconds: '01' });
  pass('时间戳计时、暂停恢复、后台跳时、时钟回拨夹持与完成幂等');
}

function verifyStatistics() {
  let shortState = transition(createFocusTimer(25), { type: 'start', now: 1_000 }).state;
  const shortReset = transition(shortState, { type: 'reset', now: 31_000 });
  assert.equal(shortReset.session?.elapsedMs, 30_000);
  assert.deepEqual(focusSessionEntries(shortReset.session), []);

  let longState = transition(createFocusTimer(25), { type: 'start', now: 1_000 }).state;
  const longReset = transition(longState, { type: 'reset', now: 181_000 });
  let log = appendFocusSession(createFocusLog(), longReset.session);
  assert.equal(log.entries.reduce((sum, entry) => sum + entry.seconds, 0), 180);
  assert.equal(focusSecondsForLocalDay(log, 181_000), 180);

  let paused = transition(createFocusTimer(25), { type: 'start', now: 10_000 }).state;
  paused = transition(paused, { type: 'pause', now: 40_000 }).state;
  paused = transition(paused, { type: 'start', now: 640_000 }).state;
  const pausedReset = transition(paused, { type: 'reset', now: 730_000 });
  assert.equal(pausedReset.session?.elapsedMs, 120_000);
  log = appendFocusSession(log, pausedReset.session);
  assert.equal(log.entries.reduce((sum, entry) => sum + entry.seconds, 0), 300);

  const midnight = new Date(2026, 7, 11, 0, 0, 0, 0).getTime();
  const crossMidnight = {
    elapsedMs: 90_000,
    segments: [{ startedAt: midnight - 30_000, endedAt: midnight + 60_000 }],
  };
  const crossEntries = focusSessionEntries(crossMidnight);
  assert.deepEqual(crossEntries.map(({ seconds }) => seconds), [30, 60]);
  const crossLog = createFocusLog(crossEntries);
  assert.equal(focusSecondsForLocalDay(crossLog, midnight - 1), 30);
  assert.equal(focusSecondsForLocalDay(crossLog, midnight), 60);
  pass('30 秒忽略、3 分钟计入、暂停排除、跨本地零点拆分与今日归零');
}

async function verifyAudioFallback() {
  const calls = [];
  const audioParam = () => ({
    value: 0,
    cancelScheduledValues: (time) => calls.push(['cancel', time]),
    setValueAtTime: (value, time) => calls.push(['set', value, time]),
    linearRampToValueAtTime: (value, time) => calls.push(['linear', value, time]),
    exponentialRampToValueAtTime: (value, time) => calls.push(['exponential', value, time]),
  });
  const fakeContext = {
    currentTime: 4,
    destination: { connect() {} },
    state: 'suspended',
    createOscillator: () => ({
      type: 'sine',
      frequency: audioParam(),
      connect: () => {},
      start: (time) => calls.push(['start', time]),
      stop: (time) => calls.push(['stop', time]),
    }),
    createGain: () => ({ gain: audioParam(), connect: () => {} }),
    resume: async () => { fakeContext.state = 'running'; calls.push(['resume']); },
    close: async () => { calls.push(['close']); },
  };
  const controller = new FocusAudioController(() => fakeContext);
  assert.equal(await controller.play('glass', 0.35), true);
  assert.equal(calls.filter(([name]) => name === 'resume').length, 1);
  assert.equal(calls.filter(([name]) => name === 'start').length, 2);
  assert.ok(calls.some(([name, value]) => name === 'exponential' && value > 0));
  await controller.destroy();

  const rejected = new FocusAudioController(() => { throw new Error('blocked'); });
  assert.equal(await rejected.play('droplet', 0.4), false);
  pass('首次手势音频解锁、三音色包络与 Web Audio 拒绝静默降级');
}

async function verifyWakeLockStateMachine() {
  const fakeDocument = { hidden: false };
  const toggle = { checked: false, disabled: false };
  const status = { value: '' };
  let requests = 0;
  let releases = 0;
  const navigatorLike = {
    wakeLock: {
      request: async () => {
        requests += 1;
        const sentinel = new EventTarget();
        sentinel.released = false;
        sentinel.release = async () => {
          if (sentinel.released) return;
          sentinel.released = true;
          releases += 1;
          sentinel.dispatchEvent(new Event('release'));
        };
        return sentinel;
      },
    },
  };
  const controller = new ScreenWakeLockController(toggle, status, {
    document: fakeDocument,
    navigator: navigatorLike,
  });
  controller.initialize();
  controller.setDesired(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(status.value, '已开启');
  assert.equal(requests, 1);
  fakeDocument.hidden = true;
  controller.handleVisibilityChange();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(releases, 1);
  assert.match(status.value, /隐藏/);
  fakeDocument.hidden = false;
  controller.handleVisibilityChange();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requests, 2);
  controller.setDesired(false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(releases, 2);
  assert.equal(status.value, '关闭');
  await controller.destroy();

  const unsupportedToggle = { checked: true, disabled: false };
  const unsupportedStatus = { value: '' };
  const unsupported = new ScreenWakeLockController(unsupportedToggle, unsupportedStatus, {
    document: fakeDocument,
    navigator: {},
  });
  unsupported.initialize();
  assert.equal(unsupportedToggle.disabled, true);
  assert.equal(unsupportedToggle.checked, false);
  assert.match(unsupportedStatus.value, /不支持/);
  pass('共享 Wake Lock 用户意图、隐藏释放、恢复重申请、关闭与不支持降级');
}

async function verifySourceContracts() {
  await Promise.all([
    readFile(join(DIST, '_routes.json'), 'utf8').then((source) => {
      assert.deepEqual(JSON.parse(source), {
        version: 1, include: ['/api/transfer', '/api/transfer/*'], exclude: [],
      }, 'Functions 必须仅覆盖 Transfer API，Focus 保持静态');
    }),
    assert.rejects(access(join(DIST, '_worker.js')), { code: 'ENOENT' }),
  ]);

  const [
    defaultsSource,
    configSource,
    packageSource,
    focusSource,
    controllerSource,
    audioSource,
    focusCss,
    settingsSource,
    gallerySource,
    focusHtml,
    homeHtml,
  ] = await Promise.all([
    readFile(join(PROJECT_ROOT, 'src/data/focus-defaults.json'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'public/admin/config.yml'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'package.json'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'src/pages/focus.astro'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'src/lib/immersive-pages/focus-controller.ts'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'src/lib/immersive-pages/focus-audio.ts'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'src/styles/focus.css'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'src/components/immersive/ImmersiveSettings.astro'), 'utf8'),
    readFile(join(PROJECT_ROOT, 'src/components/immersive/ImmersiveBackgroundGallery.astro'), 'utf8'),
    readFile(join(DIST, 'focus', 'index.html'), 'utf8'),
    readFile(join(DIST, 'index.html'), 'utf8'),
  ]);
  assert.deepEqual(validateFocusDefaults(JSON.parse(defaultsSource), readBackgroundPaths()), []);
  assert.match(configSource, /label: Focus 默认设置/);
  for (const field of ['defaultBackground', 'textTone', 'overlayMode', 'overlayPercent', 'solidBackground']) {
    assert.match(configSource, new RegExp(`name: ${field}`), `Sveltia Focus 默认设置必须暴露 ${field}`);
  }
  assert.ok(JSON.parse(packageSource).scripts.build.startsWith('node scripts/check-content.mjs &&'));
  assert.doesNotMatch(`${focusSource}\n${controllerSource}\n${audioSource}\n${focusCss}`, /backdrop-filter|Notification/);
  assert.doesNotMatch(`${focusSource}\n${controllerSource}`, /\bsetInterval\s*\(/);
  assert.doesNotMatch(`${focusSource}\n${controllerSource}`, /(?:localStorage|sessionStorage)\.(?:getItem|setItem)\(['"]rs-(?:focus|bg-focus)/);
  assert.match(focusSource, /<ImmersiveSettings[\s\S]*mode="focus"/);
  assert.doesNotMatch(focusSource, /data-focus-theme|focus-duration-range|data-focus-duration-range/);
  assert.doesNotMatch(settingsSource, /data-immersive-solid-background|immersive-settings__footer/);
  assert.match(settingsSource, /data-immersive-custom-cursor/);
  assert.match(settingsSource, /<slot name="focus"/);
  assert.match(gallerySource, /data-gallery-solid="dark"/);
  assert.match(gallerySource, /data-gallery-solid="light"/);
  assert.doesNotMatch(gallerySource, /immersive-gallery__footer/);
  assert.match(focusCss, /\.focus-app\.is-solid \.focus-background/);
  assert.match(focusHtml, /data-immersive="true"/);
  assert.match(focusHtml, /data-immersive-cursor/);
  assert.doesNotMatch(focusHtml, /id="(?:nav|bg|rs-search|rs-zoom)"/);
  assert.doesNotMatch(focusHtml, /\/src\/assets\/bg\//);
  assert.match(homeHtml, /id="nav"/);
  pass('独立默认配置、中文 Sveltia 单例、共享弹层与纯静态页面契约');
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

async function installBrowserStubs(context, { supported = true, audioRejected = false } = {}) {
  await context.addInitScript(({ apiSupported, rejectAudio }) => {
    let fakeNow = new Date(2026, 7, 10, 10, 0, 0, 0).getTime();
    window.__focusApi = {
      fullscreenActive: false,
      fullscreenRequests: 0,
      fullscreenExits: 0,
      wakeRequests: 0,
      wakeReleases: 0,
      wakeReject: false,
      hidden: false,
      audioResumes: 0,
      audioStarts: 0,
      audioStops: 0,
      audioCloses: 0,
    };
    Date.now = () => fakeNow;
    window.__advanceFocusTime = (milliseconds) => { fakeNow += milliseconds; };

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => window.__focusApi.hidden,
    });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (window.__focusApi.hidden ? 'hidden' : 'visible'),
    });
    window.__setFocusHidden = (hidden) => {
      window.__focusApi.hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    };

    Object.defineProperty(document, 'fullscreenEnabled', {
      configurable: true,
      get: () => apiSupported,
    });
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => (window.__focusApi.fullscreenActive ? document.documentElement : null),
    });
    Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
      configurable: true,
      value: async () => {
        window.__focusApi.fullscreenRequests += 1;
        window.__focusApi.fullscreenActive = true;
        document.dispatchEvent(new Event('fullscreenchange'));
      },
    });
    Object.defineProperty(document, 'exitFullscreen', {
      configurable: true,
      value: async () => {
        window.__focusApi.fullscreenExits += 1;
        window.__focusApi.fullscreenActive = false;
        document.dispatchEvent(new Event('fullscreenchange'));
      },
    });

    const wakeLock = apiSupported ? {
      request: async () => {
        window.__focusApi.wakeRequests += 1;
        if (window.__focusApi.wakeReject) throw new DOMException('拒绝', 'NotAllowedError');
        const sentinel = new EventTarget();
        sentinel.released = false;
        sentinel.release = async () => {
          if (sentinel.released) return;
          sentinel.released = true;
          window.__focusApi.wakeReleases += 1;
          sentinel.dispatchEvent(new Event('release'));
        };
        return sentinel;
      },
    } : undefined;
    Object.defineProperty(Navigator.prototype, 'wakeLock', {
      configurable: true,
      get: () => wakeLock,
    });

    const audioParam = () => ({
      value: 0,
      cancelScheduledValues() {},
      setValueAtTime() {},
      linearRampToValueAtTime() {},
      exponentialRampToValueAtTime() {},
    });
    class FakeAudioContext {
      constructor() {
        if (rejectAudio) throw new DOMException('拒绝', 'NotAllowedError');
        this.currentTime = 2;
        this.destination = { connect() {} };
        this.state = 'suspended';
      }

      async resume() {
        this.state = 'running';
        window.__focusApi.audioResumes += 1;
      }

      createOscillator() {
        return {
          type: 'sine',
          frequency: audioParam(),
          connect() {},
          start() { window.__focusApi.audioStarts += 1; },
          stop() { window.__focusApi.audioStops += 1; },
        };
      }

      createGain() {
        return { gain: audioParam(), connect() {} };
      }

      async close() {
        window.__focusApi.audioCloses += 1;
        this.state = 'closed';
      }
    }
    Object.defineProperty(window, 'AudioContext', { configurable: true, value: FakeAudioContext });
  }, { apiSupported: supported, rejectAudio: audioRejected });
}

async function focusState(page) {
  return page.evaluate(() => {
    const app = document.getElementById('focus-app');
    const progress = document.querySelector('[data-focus-progress]');
    const shell = document.querySelector('.focus-timer-shell');
    return {
      phase: app?.dataset.phase ?? '',
      controllerReady: app?.dataset.controllerReady ?? '',
      time: document.querySelector('[data-focus-time]')?.textContent?.replace(/\s+/g, '') ?? '',
      duration: document.querySelector('[data-focus-duration-input]')?.value ?? '',
      today: document.querySelector('[data-focus-today]')?.textContent ?? '',
      title: document.title,
      modalHidden: document.getElementById('immersive-settings')?.hidden ?? true,
      locked: document.documentElement.classList.contains('rs-lock'),
      idle: app?.classList.contains('focus-ui-idle') ?? false,
      breathingAnimation: shell ? getComputedStyle(shell).animationName : 'absent',
      progressTransition: progress ? getComputedStyle(progress).transitionDuration : 'absent',
      progressTransform: progress ? getComputedStyle(progress).transform : 'absent',
      scrollWidth: document.documentElement.scrollWidth,
      viewportWidth: innerWidth,
    };
  });
}

async function assertMinimumTouchTargets(locator, label, minimum = 44) {
  const count = await locator.count();
  assert.ok(count > 0, `${label}应存在`);
  for (let index = 0; index < count; index += 1) {
    const box = await locator.nth(index).boundingBox();
    assert.ok(
      box && box.width >= minimum && box.height >= minimum,
      `${label} #${index + 1}应不小于 ${minimum}×${minimum}px`,
    );
  }
}

async function assertElementsWithinViewport(page, selectors, label) {
  const viewport = page.viewportSize();
  assert.ok(viewport, `${label}应有视口`);
  for (const selector of selectors) {
    const box = await page.locator(selector).boundingBox();
    assert.ok(box, `${label}的 ${selector}应可见`);
    assert.ok(
      box.x >= 0
        && box.y >= 0
        && box.x + box.width <= viewport.width
        && box.y + box.height <= viewport.height,
      `${label}的 ${selector}不得越出视口：${JSON.stringify({ box, viewport })}`,
    );
  }
}

async function verifyDesktopBrowser(browser) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await installBrowserStubs(context);
  const page = await context.newPage();
  const errors = [];
  const sourceRequests = [];
  collectPageErrors(page, errors);
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/src/')) sourceRequests.push(request.url());
  });
  await page.goto(`${BASE_URL}/focus/`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(120);
  let state = await focusState(page);
  assert.equal(state.controllerReady, 'true');
  assert.equal(state.phase, 'idle');
  assert.equal(state.time, '25:00');
  assert.equal(await page.locator('#nav, #bg, #rs-search, #rs-zoom, body > footer').count(), 0);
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
  assert.equal(await page.locator('#focus-app').evaluate((element) => getComputedStyle(element).cursor), 'none');
  assert.equal(await page.getByRole('button', { name: '打开 Focus 设置' }).evaluate((element) => getComputedStyle(element).cursor), 'none');

  assert.equal(await page.locator('[data-focus-theme]').count(), 0, 'Focus 顶栏不应保留独立 ◐ 按钮');
  assert.equal(await page.locator('#focus-duration-range').count(), 0, '准备态不应保留 1–720 滑块');
  await page.getByRole('button', { name: '45 分钟' }).click();
  assert.equal((await focusState(page)).duration, '45');
  await page.getByRole('button', { name: '增加 1 分钟' }).click();
  assert.equal((await focusState(page)).duration, '46');
  await page.getByRole('button', { name: '减少 1 分钟' }).click();
  assert.equal((await focusState(page)).duration, '45');
  await page.locator('#focus-duration-input').fill('1');
  assert.equal(await page.getByRole('button', { name: '减少 1 分钟' }).isDisabled(), true, '1 分钟下界应禁用减号');
  assert.equal(await page.getByRole('button', { name: '增加 1 分钟' }).isDisabled(), false);
  await page.locator('#focus-duration-input').fill('720');
  assert.equal(await page.getByRole('button', { name: '增加 1 分钟' }).isDisabled(), true, '720 分钟上界应禁用加号');
  assert.equal(await page.getByRole('button', { name: '减少 1 分钟' }).isDisabled(), false);
  await page.locator('#focus-duration-input').fill('31');
  assert.equal((await focusState(page)).duration, '31');
  await page.locator('#focus-duration-input').fill('12.5');
  await page.locator('#focus-duration-input').blur();
  assert.equal((await focusState(page)).duration, '31');
  assert.match(await page.locator('[data-focus-duration-message]').textContent(), /1–720/);
  await page.locator('#focus-duration-input').fill('0');
  await page.locator('#focus-duration-input').blur();
  assert.equal((await focusState(page)).duration, '31');
  assert.match(await page.locator('[data-focus-duration-message]').textContent(), /1–720/);

  await page.getByRole('button', { name: '打开 Focus 设置' }).click();
  state = await focusState(page);
  assert.equal(state.modalHidden, false);
  assert.equal(state.locked, true);
  assert.equal(state.progressTransition, '0s');
  assert.equal(await page.locator('#immersive-settings [data-immersive-solid-background]').count(), 0);
  assert.equal(await page.getByRole('button', { name: '完成' }).count(), 0);
  const settingsCloseButton = page.locator('.immersive-settings__header [data-close-immersive-settings]');
  const settingsCloseBox = await settingsCloseButton.boundingBox();
  assert.ok(settingsCloseBox && settingsCloseBox.width >= 48 && settingsCloseBox.height >= 48, 'Focus 设置关闭钮应 ≥48×48px');
  assert.equal(await page.evaluate(() => document.activeElement?.matches('.immersive-settings__header [data-close-immersive-settings]')), true);
  assert.equal(await settingsCloseButton.evaluate((element) => getComputedStyle(element).cursor), 'pointer');
  const previewButton = page.getByRole('button', { name: '试听当前音色' });
  await previewButton.focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.matches('.immersive-settings__header [data-close-immersive-settings]')), true);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), '试听当前音色');

  const presetEditor = page.getByRole('textbox', { name: '常用时长预设' });
  await presetEditor.fill('10, 20, 20');
  await presetEditor.blur();
  assert.match(await page.locator('[data-focus-preset-error]').textContent(), /不重复/);
  assert.equal(await page.getByRole('button', { name: '15 分钟' }).count(), 1);
  await presetEditor.fill('10, 20, 30');
  await presetEditor.blur();
  assert.equal(await page.locator('[data-focus-preset-error]').textContent(), '');
  assert.equal(await page.getByRole('button', { name: '10 分钟' }).count(), 1);

  await page.getByRole('checkbox', { name: '显示数字秒' }).check();
  await page.getByRole('checkbox', { name: '呼吸节律' }).check();
  const cursorToggle = page.getByRole('checkbox', { name: '十字光标' });
  assert.equal(await cursorToggle.isChecked(), true);
  await cursorToggle.uncheck();
  assert.equal(await page.locator('#focus-app').evaluate((element) => getComputedStyle(element).cursor), 'default');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('rs-focus-prefs') ?? '{}').focus?.customCursor), false);
  await cursorToggle.check();
  await page.getByRole('combobox', { name: '文字明暗' }).selectOption('dark');
  await page.getByRole('slider', { name: '局部蒙层' }).fill('30');
  await page.getByRole('combobox', { name: '轻音色' }).selectOption('droplet');
  await page.getByRole('slider', { name: '音量' }).fill('40');
  await previewButton.click();
  assert.equal(await page.locator('[data-focus-audio-status]').textContent(), '已播放');
  const previewStarts = await page.evaluate(() => window.__focusApi.audioStarts);
  assert.equal(previewStarts, 2);

  // 关闭提示音应收起并禁用音色/音量/试听，保留已存音色与音量。
  const soundEnabledToggle = page.getByRole('checkbox', { name: '提示音' });
  await soundEnabledToggle.uncheck();
  assert.equal(await page.locator('[data-focus-sound-controls]').isHidden(), true);
  assert.equal(await page.locator('[data-focus-sound]').isDisabled(), true);
  assert.equal(await page.locator('[data-focus-volume]').isDisabled(), true);
  assert.equal(await page.locator('[data-focus-preview-sound]').isDisabled(), true);
  assert.match(await page.locator('[data-focus-audio-status]').textContent(), /提示音已关闭/);
  await settingsCloseButton.focus();
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'focus-sound-enabled');
  await soundEnabledToggle.check();
  assert.equal(await page.locator('[data-focus-sound-controls]').isHidden(), false);
  assert.equal(await page.locator('[data-focus-sound]').inputValue(), 'droplet');
  assert.equal(await page.locator('[data-focus-volume]').inputValue(), '40');

  const wakeToggle = page.getByRole('checkbox', { name: '防息屏' });
  await wakeToggle.check();
  await page.waitForTimeout(20);
  assert.equal(await page.locator('[data-immersive-wake-status]').textContent(), '已开启');
  await settingsCloseButton.click();
  assert.equal((await focusState(page)).locked, false);
  assert.equal(await page.locator('[data-immersive-cursor]').evaluate((element) => getComputedStyle(element).opacity), '0');

  // 通过背景面板切换纯色，校验设置中局部蒙层禁用且无损保留原 30% 设置。
  await page.getByRole('button', { name: '切换 Focus 背景' }).click();
  assert.equal(await page.getByRole('button', { name: '完成' }).count(), 0);
  await page.locator('[data-gallery-solid="dark"]').click();
  assert.equal(await page.locator('#focus-app').evaluate((element) => element.classList.contains('is-solid')), true);
  assert.equal(await page.locator('.focus-background').evaluate((element) => getComputedStyle(element).display), 'none');
  const storedReadability = await page.evaluate(() => JSON.parse(localStorage.getItem('rs-focus-prefs') ?? '{}').focus);
  assert.equal(storedReadability.solidBackground, true);
  assert.equal(storedReadability.textTone, 'dark');
  assert.equal(storedReadability.overlayPercent, 30);
  await page.locator('.immersive-gallery__header [data-close-immersive-gallery]').click();
  await page.getByRole('button', { name: '打开 Focus 设置' }).click();
  assert.equal(await page.locator('[data-immersive-overlay]').isDisabled(), true);
  assert.equal(await page.locator('[data-immersive-overlay-auto]').isDisabled(), true);
  assert.match(await page.locator('[data-immersive-overlay-status]').textContent(), /纯色背景.*30%/);
  await settingsCloseButton.click();

  await page.locator('#focus-duration-input').fill('25');
  // 焦点位于配置区内启动专注时，配置区隐藏并安全将焦点移至主操作按钮。
  await page.locator('[data-focus-step="1"]').focus();
  await page.evaluate(() => {
    document.querySelector('[data-focus-toggle]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  assert.equal(await page.evaluate(() => window.__focusApi.audioResumes), 1);
  state = await focusState(page);
  assert.equal(state.phase, 'running');
  assert.equal(await page.locator('[data-focus-config]').isHidden(), true, '专注中配置区应完全隐藏不占位');
  assert.equal(await page.locator('[data-focus-config]').boundingBox(), null);
  assert.equal(state.breathingAnimation, 'focus-breathing');
  assert.match(state.title, /^25:00 · Focus$/);
  assert.equal(
    await page.evaluate(() => document.activeElement?.hasAttribute('data-focus-toggle')),
    true,
    '隐藏配置区时应将焦点安全移至主操作按钮',
  );
  await page.waitForTimeout(2_600);
  state = await focusState(page);
  assert.equal(state.phase, 'running', '延迟的页面生命周期事件不得重置计时器');
  assert.equal(state.idle, false, '聚焦于开始按钮时控件应保持可见');
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.waitForFunction(() => document.getElementById('focus-app')?.classList.contains('focus-ui-idle'), null, {
    timeout: 3_000,
  });
  assert.equal((await focusState(page)).idle, true);
  await page.mouse.move(20, 20);
  assert.equal((await focusState(page)).idle, false);

  await page.evaluate(() => window.__advanceFocusTime(30_000));
  await page.waitForTimeout(300);
  assert.match((await focusState(page)).title, /^24:30 · Focus$/);
  await page.evaluate(() => window.__setFocusHidden(true));
  await page.waitForTimeout(20);
  assert.equal(await page.evaluate(() => window.__focusApi.wakeReleases), 1);
  await page.evaluate(() => window.__advanceFocusTime(5 * 60_000));
  await page.evaluate(() => window.__setFocusHidden(false));
  await page.waitForTimeout(40);
  assert.match((await focusState(page)).title, /^19:30 · Focus$/);
  assert.equal(await page.evaluate(() => window.__focusApi.wakeRequests), 2);

  await page.getByRole('button', { name: '暂停专注倒计时' }).click();
  assert.equal((await focusState(page)).title, '已暂停 · Focus');
  assert.equal(await page.locator('[data-focus-config]').isHidden(), true, '暂停态配置区仍应隐藏');
  await page.evaluate(() => window.__advanceFocusTime(10 * 60_000));
  await page.waitForTimeout(300);
  assert.equal((await focusState(page)).title, '已暂停 · Focus');
  await page.getByRole('button', { name: '继续专注倒计时' }).click();
  await page.evaluate(() => window.__advanceFocusTime(19.5 * 60_000));
  await page.waitForTimeout(300);
  state = await focusState(page);
  assert.equal(state.phase, 'completed');
  assert.equal(await page.locator('[data-focus-config]').isHidden(), false, '自然完成后应恢复配置区');
  assert.equal(state.title, '专注完成 · Focus');
  assert.equal(state.today, '25 分钟');
  assert.equal(await page.evaluate(() => window.__focusApi.audioStarts), previewStarts + 2);
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.__focusApi.audioStarts), previewStarts + 2);

  await page.getByRole('button', { name: '重置' }).click();
  assert.equal(await page.locator('[data-focus-config]').isHidden(), false, '重置回 idle 应恢复配置区');
  await page.locator('#focus-duration-input').fill('5');
  await page.getByRole('button', { name: '开始专注倒计时' }).click();
  await page.evaluate(() => window.__advanceFocusTime(30_000));
  await page.getByRole('button', { name: '重置' }).click();
  assert.equal((await focusState(page)).today, '25 分钟');

  await page.getByRole('button', { name: '开始专注倒计时' }).click();
  await page.evaluate(() => window.__advanceFocusTime(3 * 60_000));
  await page.getByRole('button', { name: '重置' }).click();
  assert.equal((await focusState(page)).today, '28 分钟');

  await page.locator('#focus-duration-input').fill('1');
  await page.getByRole('button', { name: '开始专注倒计时' }).click();
  await page.evaluate(() => window.__advanceFocusTime(70_000));
  const audioBeforeRace = await page.evaluate(() => window.__focusApi.audioStarts);
  await page.getByRole('button', { name: '重置' }).click();
  assert.equal((await focusState(page)).today, '29 分钟');
  assert.equal(await page.evaluate(() => window.__focusApi.audioStarts), audioBeforeRace + 2);
  assert.deepEqual(errors, []);
  await page.screenshot({ path: join(OUTPUT, 'focus-step07-desktop.png') });
  await context.close();
  pass('桌面 Focus：预设 / 步进 / 输入、配置区阶段显隐与焦点迁移、声音收束、纯色蒙层与完成竞态');
}

async function dispatchTouchSwipe(page, { startX, startY, endX, endY, pointerId = 1 }) {
  await dispatchTouchPointer(page, 'pointerdown', {
    pointerId,
    x: startX,
    y: startY,
  });
  await dispatchTouchPointer(page, 'pointerup', {
    pointerId,
    x: endX,
    y: endY,
  });
}

async function dispatchTouchPointer(
  page,
  type,
  { pointerId, x, y, isPrimary = true },
) {
  const gestureZone = page.locator('[data-focus-gesture-zone]');
  await gestureZone.dispatchEvent(type, {
    pointerId,
    pointerType: 'touch',
    isPrimary,
    clientX: x,
    clientY: y,
    bubbles: true,
  });
}

async function verifyMobileBrowser(browser) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  await installBrowserStubs(context);
  const page = await context.newPage();
  const errors = [];
  collectPageErrors(page, errors);
  await page.goto(`${BASE_URL}/focus/`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(100);
  let state = await focusState(page);
  assert.ok(state.scrollWidth <= state.viewportWidth);
  assert.equal(await page.locator('[data-focus-gesture-zone]').evaluate((element) => getComputedStyle(element).touchAction), 'none');
  await assertMinimumTouchTargets(
    page.locator('.immersive-controls .immersive-icon-button:visible'),
    '顶部工具按钮',
    48,
  );
  await assertMinimumTouchTargets(page.locator('.focus-preset:visible'), '时长预设按钮', 48);
  await assertMinimumTouchTargets(page.locator('.focus-stepper-button:visible'), '时长步进按钮', 48);
  await assertMinimumTouchTargets(page.locator('.focus-action:visible'), '计时操作按钮', 48);
  const box = await page.locator('[data-focus-gesture-zone]').boundingBox();
  assert.ok(box);
  const centerX = box.x + box.width / 2;
  const centerY = box.y + box.height / 2;

  await dispatchTouchSwipe(page, {
    startX: centerX,
    startY: centerY,
    endX: centerX,
    endY: centerY - 72,
  });
  assert.equal((await focusState(page)).duration, '27');
  await dispatchTouchSwipe(page, {
    startX: centerX,
    startY: centerY,
    endX: centerX,
    endY: centerY + 72,
    pointerId: 2,
  });
  assert.equal((await focusState(page)).duration, '25');
  await dispatchTouchSwipe(page, {
    startX: centerX,
    startY: centerY,
    endX: centerX + 100,
    endY: centerY + 40,
    pointerId: 3,
  });
  assert.equal((await focusState(page)).duration, '25');
  await dispatchTouchSwipe(page, {
    startX: centerX,
    startY: centerY,
    endX: centerX,
    endY: centerY + 20,
    pointerId: 4,
  });
  assert.equal((await focusState(page)).duration, '25');

  await dispatchTouchPointer(page, 'pointerdown', {
    pointerId: 5,
    x: centerX,
    y: centerY,
  });
  await dispatchTouchPointer(page, 'pointercancel', {
    pointerId: 5,
    x: centerX,
    y: centerY - 100,
  });
  await dispatchTouchPointer(page, 'pointerup', {
    pointerId: 5,
    x: centerX,
    y: centerY - 100,
  });
  assert.equal((await focusState(page)).duration, '25');

  await dispatchTouchPointer(page, 'pointerdown', {
    pointerId: 6,
    x: centerX,
    y: centerY,
  });
  await dispatchTouchPointer(page, 'pointerdown', {
    pointerId: 7,
    x: centerX + 18,
    y: centerY,
    isPrimary: false,
  });
  await dispatchTouchPointer(page, 'pointerup', {
    pointerId: 6,
    x: centerX,
    y: centerY - 100,
  });
  assert.equal((await focusState(page)).duration, '25');

  await page.getByRole('button', { name: '开始专注倒计时' }).tap();
  await dispatchTouchSwipe(page, {
    startX: centerX,
    startY: centerY,
    endX: centerX,
    endY: centerY - 100,
    pointerId: 8,
  });
  assert.equal((await focusState(page)).duration, '25');
  await page.getByRole('button', { name: '重置' }).tap();
  await page.getByRole('button', { name: '打开 Focus 设置' }).tap();
  assert.equal(await page.locator('.immersive-settings__cursor-group').isHidden(), true);
  const panelBox = await page.locator('.immersive-settings__panel').boundingBox();
  assert.ok(panelBox && panelBox.x >= 0 && panelBox.x + panelBox.width <= 390);
  await assertMinimumTouchTargets(
    page.locator('.immersive-settings__panel .immersive-icon-button:visible, .immersive-settings__panel .immersive-text-button:visible, .immersive-settings__panel .immersive-setting-row:visible'),
    '设置弹层互动项',
  );
  await page.getByRole('button', { name: '关闭设置' }).last().tap();
  await page.screenshot({ path: join(OUTPUT, 'focus-step07-mobile.png') });
  assert.deepEqual(errors, []);

  await page.setViewportSize({ width: 375, height: 667 });
  state = await focusState(page);
  assert.ok(state.scrollWidth <= state.viewportWidth);
  await assertElementsWithinViewport(
    page,
    ['.immersive-controls', '.focus-time', '.focus-config', '.focus-actions', '.focus-today'],
    '375×667 小屏竖屏',
  );
  await page.screenshot({ path: join(OUTPUT, 'focus-step07-mobile-375.png') });
  await page.getByRole('button', { name: '切换 Focus 背景' }).tap();
  await page.locator('[data-gallery-solid="light"]').tap();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  assert.equal(await page.locator('#focus-app').evaluate((el) => el.classList.contains('is-solid')), true);
  await page.locator('.immersive-gallery__header [data-close-immersive-gallery]').tap();
  await page.screenshot({ path: join(OUTPUT, 'focus-step07-mobile-light.png') });
  await page.getByRole('button', { name: '切换 Focus 背景' }).tap();
  await page.locator('[data-gallery-solid="dark"]').tap();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  await page.getByRole('button', { name: '恢复默认' }).tap();
  await page.waitForFunction(() => !document.getElementById('focus-app')?.classList.contains('is-solid'));
  await page.locator('.immersive-gallery__header [data-close-immersive-gallery]').tap();

  await page.setViewportSize({ width: 844, height: 390 });
  state = await focusState(page);
  assert.ok(state.scrollWidth <= state.viewportWidth);
  await assertElementsWithinViewport(
    page,
    ['.immersive-controls', '.focus-time', '.focus-config', '.focus-actions'],
    '844×390 小屏横屏准备态',
  );
  const toolbarActionsBox = await page.locator('.immersive-controls__actions').boundingBox();
  const configBox = await page.locator('.focus-config').boundingBox();
  assert.ok(toolbarActionsBox && configBox);
  assert.ok(
    toolbarActionsBox.y + toolbarActionsBox.height + 8 <= configBox.y,
    '小屏横屏的工具按钮与时长配置至少间隔 8px',
  );
  await page.screenshot({ path: join(OUTPUT, 'focus-step07-mobile-landscape.png') });

  // 短横屏专注/暂停态应释放原右列占位并居中展示倒计时与操作区。
  await page.getByRole('button', { name: '开始专注倒计时' }).tap();
  assert.equal(await page.locator('[data-focus-config]').isHidden(), true);
  await assertElementsWithinViewport(
    page,
    ['.immersive-controls', '.focus-time', '.focus-actions'],
    '844×390 小屏横屏专注态',
  );
  const runningTimeBox = await page.locator('.focus-time').boundingBox();
  assert.ok(runningTimeBox);
  const runningCenterX = runningTimeBox.x + runningTimeBox.width / 2;
  assert.ok(
    Math.abs(runningCenterX - 422) <= 24,
    `短横屏专注态倒计时应居中显示，实际中心 X=${runningCenterX.toFixed(1)}`,
  );
  await page.getByRole('button', { name: '重置' }).tap();
  assert.equal(await page.locator('[data-focus-config]').isHidden(), false);

  await page.setViewportSize({ width: 390, height: 844 });
  const restoredBox = await page.locator('[data-focus-gesture-zone]').boundingBox();
  assert.ok(restoredBox);
  const restoredCenterX = restoredBox.x + restoredBox.width / 2;
  const restoredCenterY = restoredBox.y + restoredBox.height / 2;

  await dispatchTouchSwipe(page, {
    startX: restoredCenterX,
    startY: restoredCenterY,
    endX: restoredCenterX,
    endY: restoredCenterY + 150,
    pointerId: 9,
  });
  await page.waitForURL(`${BASE_URL}/`);
  assert.match(await page.title(), /ruansilver/);
  await context.close();
  pass('390×844 触屏：上下滑阈值、横滑 / 短滑 / 运行中隔离、弹层边界与下滑返回');
}

async function verifyReducedMotionAndFallback(browser) {
  const reducedContext = await browser.newContext({ viewport: { width: 1024, height: 768 } });
  await installBrowserStubs(reducedContext);
  const reducedPage = await reducedContext.newPage();
  const reducedErrors = [];
  collectPageErrors(reducedPage, reducedErrors);
  await reducedPage.emulateMedia({ reducedMotion: 'reduce' });
  await reducedPage.goto(`${BASE_URL}/focus/`, { waitUntil: 'domcontentloaded' });
  await reducedPage.getByRole('button', { name: '打开 Focus 设置' }).click();
  await reducedPage.getByRole('checkbox', { name: '呼吸节律' }).check();
  await reducedPage.locator('.immersive-settings__header [data-close-immersive-settings]').click();
  await reducedPage.getByRole('button', { name: '开始专注倒计时' }).click();
  await reducedPage.waitForTimeout(2_600);
  let state = await focusState(reducedPage);
  assert.equal(state.idle, false);
  assert.equal(state.breathingAnimation, 'none');
  await reducedPage.evaluate(() => window.__advanceFocusTime(25 * 60_000));
  await reducedPage.waitForTimeout(300);
  assert.equal((await focusState(reducedPage)).phase, 'completed');
  assert.equal(
    await reducedPage.locator('[data-focus-completion-light]').evaluate((element) => getComputedStyle(element).animationName),
    'none',
  );
  assert.deepEqual(reducedErrors, []);
  await reducedContext.close();

  const fallbackContext = await browser.newContext({ viewport: { width: 900, height: 700 } });
  await installBrowserStubs(fallbackContext, { supported: false, audioRejected: true });
  const fallbackPage = await fallbackContext.newPage();
  const fallbackErrors = [];
  collectPageErrors(fallbackPage, fallbackErrors);
  await fallbackPage.goto(`${BASE_URL}/focus/`, { waitUntil: 'domcontentloaded' });
  assert.equal(await fallbackPage.locator('[data-focus-fullscreen]').isHidden(), true);
  await fallbackPage.getByRole('button', { name: '打开 Focus 设置' }).click();
  assert.equal(await fallbackPage.getByRole('checkbox', { name: '防息屏' }).isDisabled(), true);
  assert.match(await fallbackPage.locator('[data-immersive-wake-status]').textContent(), /不支持/);
  await fallbackPage.getByRole('button', { name: '试听当前音色' }).click();
  assert.match(await fallbackPage.locator('[data-focus-audio-status]').textContent(), /未能播放/);
  await fallbackPage.locator('.immersive-settings__header [data-close-immersive-settings]').click();
  await fallbackPage.locator('#focus-duration-input').fill('1');
  await fallbackPage.getByRole('button', { name: '开始专注倒计时' }).click();
  await fallbackPage.evaluate(() => window.__advanceFocusTime(61_000));
  await fallbackPage.waitForTimeout(300);
  assert.equal((await focusState(fallbackPage)).phase, 'completed');
  assert.equal(await fallbackPage.locator('#focus-app.show-completion-light').count(), 1);
  assert.deepEqual(fallbackErrors, []);
  await fallbackContext.close();
  pass('reduced-motion 停止呼吸 / 淡出 / 扩散，API 与音频拒绝保留视觉完成态');
}

async function verifyKeyboardIsolationAndTitleCleanup(browser) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  await installBrowserStubs(context);
  const page = await context.newPage();
  const errors = [];
  collectPageErrors(page, errors);
  await page.goto(`${BASE_URL}/focus/`, { waitUntil: 'domcontentloaded' });
  await page.locator('#focus-duration-input').focus();
  await page.keyboard.press('Space');
  assert.equal((await focusState(page)).phase, 'idle');
  await page.locator('#focus-duration-input').blur();
  await page.keyboard.press('Space');
  assert.equal((await focusState(page)).phase, 'running');
  await page.keyboard.press('Space');
  assert.equal((await focusState(page)).phase, 'paused');
  await page.keyboard.press('r');
  assert.equal((await focusState(page)).phase, 'idle');
  await page.keyboard.press('f');
  assert.equal(await page.locator('[data-focus-fullscreen]').getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('F');
  assert.equal(await page.locator('[data-focus-fullscreen]').getAttribute('aria-pressed'), 'false');
  await page.getByRole('button', { name: '打开 Focus 设置' }).click();
  await page.keyboard.press('Escape');
  assert.equal((await focusState(page)).modalHidden, true);
  await page.keyboard.press('Escape');
  await page.waitForURL(`${BASE_URL}/`);
  assert.doesNotMatch(await page.title(), /Focus|已暂停|\d{2}:\d{2}/);
  assert.deepEqual(errors, []);
  await context.close();
  pass('空格 / R / F / Esc 快捷键隔离、弹层优先级与离页标题恢复');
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
    await verifyDesktopBrowser(browser);
    await verifyMobileBrowser(browser);
    await verifyReducedMotionAndFallback(browser);
    await verifyKeyboardIsolationAndTitleCleanup(browser);
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
  pass('Focus 静态服务器、浏览器、音频与时间替身均已关闭');
}

verifyDefaultGuard();
verifyTimerStateMachine();
verifyStatistics();
await verifyAudioFallback();
await verifyWakeLockStateMachine();
await verifySourceContracts();
await verifyBrowser();

console.log('\n✓ Focus：默认配置、计时、统计、沉浸交互、音频与共享 Wake Lock 验证通过。');
