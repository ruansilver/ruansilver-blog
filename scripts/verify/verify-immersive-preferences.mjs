import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright';
import { verifyImmersiveSession } from './verify-immersive-session.mjs';
import {
  BACKGROUND_PREFERENCE_TTL_MS,
  CLOCK_BACKGROUND_KEY,
  FOCUS_BACKGROUND_KEY,
  FOCUS_LOG_KEY,
  IMMERSIVE_PREFERENCES_KEY,
  normalizeClockPreferences,
  normalizeFocusPreferences,
  parseFocusLog,
  parseImmersivePreferences,
  clearBackgroundPreference,
  commitFocusEntries,
  readFocusLog,
  readBackgroundPreference,
  saveBackgroundPreference,
  clockPreferences,
  focusPreferences,
} from '../../src/lib/immersive-pages/immersive-preferences.ts';
import { focusSecondsForLocalDay } from '../../src/lib/immersive-pages/focus-stats.ts';
import { clearPreferenceMemory } from '../../src/lib/immersive-pages/local-preference-store.ts';
import { BACKGROUND_GALLERY_PAGE_SIZE, resetBackgroundManifestMemo, fetchBackgroundManifest } from '../../src/lib/immersive-pages/background-gallery.ts';
import { validateClockDefaults } from '../lib/validate-clock-defaults.mjs';

const DIST = join(process.cwd(), 'dist');
const HOST = '127.0.0.1';
const PORT = 4420;
const BASE_URL = `http://${HOST}:${PORT}`;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webp': 'image/webp', '.woff2': 'font/woff2', '.png': 'image/png',
};

class MemoryStorage {
  values = new Map();
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, value); }
  removeItem(key) { this.values.delete(key); }
}

const defaults = {
  clock: { showSeconds: false, solidBackground: false, customCursor: true, textTone: 'auto', overlayPercent: null, wakeLock: false },
  focus: {
    durationMinutes: 25, presetMinutes: [15, 25, 45, 60], sound: 'soft-gong', soundEnabled: true,
    volume: 0.35, showSeconds: false, autoHideControls: true, breathingEnabled: false,
    solidBackground: false, customCursor: true, textTone: 'auto', overlayPercent: null, wakeLock: false,
  },
};

function pass(name) { console.log(`PASS — ${name}`); }

function verifyStorageAndExpiry() {
  clearPreferenceMemory();
  const storage = new MemoryStorage();
  const now = new Date(2026, 7, 11, 12).getTime();
  assert.equal(saveBackgroundPreference(CLOCK_BACKGROUND_KEY, '/src/assets/bg/demo.webp', now - BACKGROUND_PREFERENCE_TTL_MS + 1, storage), true);
  assert.equal(readBackgroundPreference(CLOCK_BACKGROUND_KEY, now, storage)?.id, '/src/assets/bg/demo.webp');
  storage.setItem(CLOCK_BACKGROUND_KEY, JSON.stringify({ version: 1, id: '/src/assets/bg/demo.webp', savedAt: now - BACKGROUND_PREFERENCE_TTL_MS - 1 }));
  assert.equal(readBackgroundPreference(CLOCK_BACKGROUND_KEY, now, storage), null);
  for (const value of [
    '{bad json',
    JSON.stringify({ version: 2, id: '/src/assets/bg/demo.webp', savedAt: now }),
    JSON.stringify({ version: 1, id: '/src/assets/bg/demo.jpg', savedAt: now }),
    JSON.stringify({ version: 1, id: '/src/assets/bg/demo.webp', savedAt: now + 1 }),
  ]) {
    storage.setItem(FOCUS_BACKGROUND_KEY, value);
    assert.equal(readBackgroundPreference(FOCUS_BACKGROUND_KEY, now, storage), null);
  }
  const throwing = {
    getItem() { throw new DOMException('blocked', 'SecurityError'); },
    setItem() { throw new DOMException('blocked', 'SecurityError'); },
    removeItem() { throw new DOMException('blocked', 'SecurityError'); },
  };
  assert.doesNotThrow(() => saveBackgroundPreference(FOCUS_BACKGROUND_KEY, '/src/assets/bg/demo.webp', now, throwing));
  pass('背景 30 天边界、坏 JSON / 版本 / ID / 未来时间戳与 Storage 异常内存降级');
}

function verifyPendingChanges() {
  const now = new Date(2026, 7, 11, 12).getTime();
  const first = { startedAt: now - 150_000, seconds: 60 };
  const second = { startedAt: now - 90_000, seconds: 90 };
  const other = { startedAt: now - 300_000, seconds: 75 };
  const encode = entries => JSON.stringify({ version: 1, entries });
  const quota = () => { throw new DOMException('quota', 'QuotaExceededError'); };
  for (const base of [[], [other]]) {
    clearPreferenceMemory();
    const storage = new MemoryStorage();
    if (base.length) storage.setItem(FOCUS_LOG_KEY, encode(base));
    const original = storage.getItem(FOCUS_LOG_KEY);
    storage.setItem = quota;
    commitFocusEntries([first], now - 90_000, storage);
    const total = () => focusSecondsForLocalDay(readFocusLog(now, storage), now);
    const offset = base.length ? other.seconds : 0;
    assert.equal(total(), offset + 60);
    commitFocusEntries([second], now, storage);
    assert.equal(total(), offset + 150);
    assert.equal(storage.getItem(FOCUS_LOG_KEY), original);
    // 另一页也已保存 first，恢复时两页的同一条记录只保留一次。
    storage.values.set(FOCUS_LOG_KEY, encode([other, first, first]));
    delete storage.setItem;
    assert.equal(total(), 225);
    assert.equal(storage.getItem(FOCUS_LOG_KEY), encode([other, first, second]));
    storage.removeItem(FOCUS_LOG_KEY);
    assert.equal(total(), 0);
    assert.equal(storage.getItem(FOCUS_LOG_KEY), null);
  }

  clearPreferenceMemory();
  const storage = new MemoryStorage();
  const selectedAt = Date.now();
  const old = '/src/assets/bg/old.webp';
  const fresh = '/src/assets/bg/fresh.webp';
  saveBackgroundPreference(CLOCK_BACKGROUND_KEY, old, selectedAt - 100, storage);
  storage.setItem = quota;
  storage.removeItem = quota;
  assert.equal(saveBackgroundPreference(CLOCK_BACKGROUND_KEY, fresh, selectedAt, storage), false);
  assert.equal(readBackgroundPreference(CLOCK_BACKGROUND_KEY, selectedAt, storage)?.id, fresh);
  clearBackgroundPreference(CLOCK_BACKGROUND_KEY, storage);
  assert.equal(readBackgroundPreference(CLOCK_BACKGROUND_KEY, selectedAt, storage), null);
  delete storage.removeItem;
  assert.equal(readBackgroundPreference(CLOCK_BACKGROUND_KEY, selectedAt, storage), null);
  assert.equal(storage.getItem(CLOCK_BACKGROUND_KEY), null);

  // 拒绝删除期间，另一页随后选择的新图应保留。
  storage.values.set(CLOCK_BACKGROUND_KEY, JSON.stringify({ version: 1, id: old, savedAt: selectedAt }));
  storage.removeItem = quota;
  clearBackgroundPreference(CLOCK_BACKGROUND_KEY, storage);
  const newer = Date.now() + 1;
  storage.values.set(CLOCK_BACKGROUND_KEY, JSON.stringify({ version: 1, id: fresh, savedAt: newer }));
  delete storage.removeItem;
  assert.equal(readBackgroundPreference(CLOCK_BACKGROUND_KEY, newer, storage)?.id, fresh);

  saveBackgroundPreference(FOCUS_BACKGROUND_KEY, old, now, storage);
  const later = now + BACKGROUND_PREFERENCE_TTL_MS + 1;
  storage.values.set(FOCUS_BACKGROUND_KEY, JSON.stringify({ version: 1, id: fresh, savedAt: later }));
  delete storage.setItem;
  assert.equal(readBackgroundPreference(FOCUS_BACKGROUND_KEY, later, storage)?.id, fresh);
  assert.equal(JSON.parse(storage.getItem(FOCUS_BACKGROUND_KEY)).id, fresh);

  // 只改显式字段，不把原来的同分区字段或另一分区带回。
  const prefs = { version: 1, clock: { customCursor: true }, focus: { sound: 'glass' } };
  storage.setItem(IMMERSIVE_PREFERENCES_KEY, JSON.stringify(prefs));
  storage.setItem = quota;
  clockPreferences(defaults.clock, storage).persist({ showSeconds: true });
  focusPreferences(defaults.focus, storage).persist({ volume: 0.7 });
  prefs.clock.customCursor = false;
  prefs.focus.sound = 'droplet';
  storage.values.set(IMMERSIVE_PREFERENCES_KEY, JSON.stringify(prefs));
  assert.equal(clockPreferences(defaults.clock, storage).preferences.customCursor, false);
  assert.equal(focusPreferences(defaults.focus, storage).preferences.volume, 0.7);
  delete storage.setItem;
  commitFocusEntries([first], now, storage);
  assert.deepEqual(JSON.parse(storage.getItem(IMMERSIVE_PREFERENCES_KEY)), {
    version: 1, clock: { customCursor: false, showSeconds: true }, focus: { sound: 'droplet', volume: 0.7 },
  });
  clearPreferenceMemory();
  pass('只拒写的 60 + 90 秒、空值与 75 秒旧值、跨页去重、背景过期和清除、逐字段恢复');
}

function verifyPreferenceMerge() {
  const raw = JSON.stringify({
    version: 1,
    clock: { showSeconds: true, overlayPercent: 22, unknown: 'ignored' },
    focus: {
      durationMinutes: 0,
      presetMinutes: [25, 25],
      sound: 'alarm',
      showSeconds: true,
      solidBackground: true,
      customCursor: false,
      textTone: 'sepia',
      overlayPercent: 61,
    },
  });
  const parsed = parseImmersivePreferences(raw, defaults);
  assert.deepEqual(parsed.clock, { ...defaults.clock, showSeconds: true, overlayPercent: 22 });
  assert.equal(parsed.focus.durationMinutes, 25);
  assert.deepEqual(parsed.focus.presetMinutes, defaults.focus.presetMinutes);
  assert.equal(parsed.focus.sound, 'soft-gong');
  assert.equal(parsed.focus.showSeconds, true);
  assert.equal(parsed.focus.solidBackground, true);
  assert.equal(parsed.focus.customCursor, false);
  assert.equal(parsed.focus.textTone, 'auto');
  assert.equal(parsed.focus.overlayPercent, null);
  assert.deepEqual(normalizeClockPreferences({ overlayPercent: 61 }, defaults.clock), defaults.clock);
  assert.equal(normalizeFocusPreferences({ volume: Number.NaN }, defaults.focus).volume, 0.35);
  assert.deepEqual(parseImmersivePreferences(JSON.stringify({ version: 2 }), defaults), {
    version: 1, clock: defaults.clock, focus: { ...defaults.focus, presetMinutes: [...defaults.focus.presetMinutes] },
  });
  const log = parseFocusLog(JSON.stringify({ version: 1, entries: [
    { startedAt: new Date(2026, 7, 10, 23, 59).getTime(), seconds: 90 },
    { startedAt: new Date(2026, 7, 11, 9).getTime(), seconds: 120 },
    { startedAt: new Date(2026, 7, 11, 9).getTime(), seconds: 120 },
    { startedAt: new Date(2026, 7, 11, 13).getTime(), seconds: 60 },
    { startedAt: 'bad', seconds: 30 },
  ] }), new Date(2026, 7, 11, 12).getTime());
  assert.deepEqual(log.entries.map(({ seconds }) => seconds), [120]);
  const storage = new MemoryStorage();
  const clock = clockPreferences(defaults.clock, storage);
  const focus = focusPreferences(defaults.focus, storage);
  focus.persist({ sound: 'glass' });
  assert.equal(JSON.parse(storage.getItem(IMMERSIVE_PREFERENCES_KEY)).clock, undefined);
  clock.persist({ showSeconds: true });
  const independentlyStored = JSON.parse(storage.getItem(IMMERSIVE_PREFERENCES_KEY));
  assert.equal(independentlyStored.clock.showSeconds, true);
  assert.deepEqual(independentlyStored, { version: 1, clock: { showSeconds: true }, focus: { sound: 'glass' } });
  focus.persist({ durationMinutes: 20 });
  assert.deepEqual(focusPreferences({ ...defaults.focus, volume: 0.8 }, storage).preferences, {
    ...defaults.focus, sound: 'glass', durationMinutes: 20, volume: 0.8,
  });
  assert.equal(clockPreferences(defaults.clock, storage).preferences.showSeconds, true);
  pass('Clock / Focus 子域逐字段回落、未知字段隔离与今日日志清理');
}

async function verifyManifestMemo() {
  resetBackgroundManifestMemo();
  let calls = 0;
  const fixture = { version: 1, backgrounds: Array.from({ length: 60 }, (_, index) => ({
    id: `/src/assets/bg/${String(index).padStart(2, '0')}.webp`, width: 1600, height: 900,
    variants: {
      thumbnail: { src: `/_astro/thumb-${index}.webp`, width: 400, height: 225 },
      display: { src: `/_astro/display-${index}.webp`, width: 1600, height: 900 },
      highDensity: { src: `/_astro/hd-${index}.webp`, width: 1600, height: 900 },
    }, readability: { status: 'ok', overall: null, center: null, lowerThird: null },
  })) };
  const fakeFetch = async () => { calls += 1; return { ok: true, status: 200, json: async () => fixture }; };
  const [first, second] = await Promise.all([fetchBackgroundManifest(fakeFetch), fetchBackgroundManifest(fakeFetch)]);
  assert.equal(calls, 1);
  assert.equal(first.backgrounds.length, 60);
  assert.equal(second.backgrounds[0].variants.thumbnail.src.startsWith('/_astro/'), true);
  assert.equal(BACKGROUND_GALLERY_PAGE_SIZE, 16);
  pass('manifest memo、60 张夹具契约与 16 张分页常量');
}

function staticServer() {
  return createServer(async (request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, BASE_URL).pathname);
    const file = pathname.endsWith('/') ? join(DIST, pathname, 'index.html') : join(DIST, pathname);
    try {
      const body = await readFile(file);
      response.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
      response.end(body);
    } catch {
      response.writeHead(404); response.end('not found');
    }
  });
}

async function verifyBrowser() {
  const server = staticServer();
  let browser;
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(PORT, HOST, resolve); });
    const builtManifest = JSON.parse(await readFile(join(DIST, 'bg-manifest.json'), 'utf8'));
    const defaultEntry = builtManifest.backgrounds[0];
    assert.ok(defaultEntry, '正式 manifest 至少应包含 Clock 默认背景');
    const fixtureBytes = await readFile(join(DIST, decodeURIComponent(defaultEntry.variants.thumbnail.src.slice(1))));
    const galleryManifest = {
      version: 1,
      backgrounds: Array.from({ length: 60 }, (_, index) => ({
        ...defaultEntry,
        id: index === 0 ? defaultEntry.id : `/src/assets/bg/gallery-${String(index).padStart(2, '0')}.webp`,
        variants: {
          thumbnail: { ...defaultEntry.variants.thumbnail, src: `/_astro/gallery-thumb-${index}.webp` },
          display: index === 0 ? defaultEntry.variants.display : { ...defaultEntry.variants.display, src: `/_astro/gallery-display-${index}.webp` },
          highDensity: index === 0 ? defaultEntry.variants.highDensity : { ...defaultEntry.variants.highDensity, src: `/_astro/gallery-hd-${index}.webp` },
        },
      })),
    };
    const launchOptions = {
      headless: true,
      args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'],
    };
    try {
      browser = await chromium.launch(launchOptions);
    } catch {
      try {
        browser = await chromium.launch({ ...launchOptions, channel: 'msedge' });
      } catch {
        browser = await chromium.launch({ ...launchOptions, channel: 'chrome' });
      }
    }
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    const sourceRequests = [];
    const thumbnailRequests = [];
    const galleryImageRequests = [];
    page.on('request', (request) => { if (new URL(request.url()).pathname.startsWith('/src/')) sourceRequests.push(request.url()); });
    page.on('request', (request) => { if (new URL(request.url()).pathname.includes('/gallery-thumb-')) thumbnailRequests.push(request.url()); });
    page.on('request', (request) => { if (new URL(request.url()).pathname.includes('/gallery-') && !new URL(request.url()).pathname.includes('/gallery-thumb-')) galleryImageRequests.push(request.url()); });
    async function routeGallery(target) {
      await target.route('**/bg-manifest.json', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(galleryManifest),
      }));
      await target.route('**/_astro/gallery-*.webp', (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname.includes('gallery-display-2') || pathname.includes('gallery-hd-2')) {
          return route.fulfill({ status: 500, body: 'fixture failure' });
        }
        return route.fulfill({ status: 200, contentType: 'image/webp', body: fixtureBytes });
      });
    }
    await routeGallery(page);
    await page.goto(`${BASE_URL}/clock/`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(250);
    await page.getByRole('button', { name: '切换 Clock 背景' }).click();
    assert.equal(await page.locator('#immersive-background-gallery').isHidden(), false);
    assert.equal(await page.locator('html').evaluate((element) => element.classList.contains('rs-lock')), true);
    await page.waitForFunction(() => document.querySelectorAll('[data-gallery-id]').length === 16);
    assert.ok(thumbnailRequests.length <= 16, `首屏只允许请求一页缩略图，实际 ${thumbnailRequests.length}`);
    await page.locator('[data-gallery-sentinel]').scrollIntoViewIfNeeded();
    await page.waitForFunction(() => document.querySelectorAll('[data-gallery-id]').length >= 32);
    const secondCard = page.locator('[data-gallery-id="/src/assets/bg/gallery-01.webp"]');
    await secondCard.click();
    await page.waitForFunction(() => !document.querySelector('[data-gallery-status]')?.textContent?.includes('正在预加载'));
    assert.match(await page.locator('[data-gallery-status]').textContent(), /已切换至/, `图库请求：${galleryImageRequests.join(', ')}`);
    assert.match(await page.evaluate(() => localStorage.getItem('rs-bg-clock') ?? ''), /gallery-01\.webp/);
    assert.equal(await secondCard.getAttribute('aria-pressed'), 'true');
    await page.locator('.immersive-gallery__header [data-close-immersive-gallery]').click();
    await page.getByRole('button', { name: '打开 Clock 设置' }).click();
    await page.getByRole('checkbox', { name: '数字秒' }).check();
    await page.getByRole('checkbox', { name: '十字光标' }).uncheck();
    await page.locator('.immersive-settings__header [data-close-immersive-settings]').click();
    assert.match(await page.evaluate(() => localStorage.getItem('rs-focus-prefs') ?? ''), /\"showSeconds\":true/);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.getElementById('clock-app')?.dataset.controllerReady === 'true');
    assert.equal(await page.locator('#clock-app').evaluate((element) => element.classList.contains('show-seconds')), true);
    assert.equal(await page.locator('#clock-app').evaluate((element) => element.classList.contains('immersive-cursor-disabled')), true);

    await page.getByRole('button', { name: '切换 Clock 背景' }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-gallery-id]').length === 16);
    await page.locator('[data-gallery-id="/src/assets/bg/gallery-02.webp"]').click();
    await page.waitForFunction(() => document.querySelector('[data-gallery-status]')?.textContent?.includes('预加载失败'));
    assert.match(await page.locator('[data-gallery-status]').textContent(), /当前背景未改变/);
    await page.getByRole('button', { name: '恢复默认' }).click();
    await page.waitForFunction(() => document.querySelector('[data-gallery-status]').textContent.includes('已恢复'));
    assert.equal(await page.evaluate(() => localStorage.getItem('rs-bg-clock')), null);
    assert.equal(await page.locator(`[data-gallery-id="${defaultEntry.id}"]`).getAttribute('aria-pressed'), 'true');
    await page.setViewportSize({ width: 844, height: 390 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#immersive-background-gallery').isHidden(), true);

    await page.goto(`${BASE_URL}/focus/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.getElementById('focus-app')?.dataset.controllerReady === 'true');
    await page.getByRole('button', { name: '打开 Focus 设置' }).click();
    assert.equal(await page.getByRole('checkbox', { name: '十字光标' }).isChecked(), true, 'Clock 光标偏好不得覆盖 Focus 子域');
    await page.getByRole('checkbox', { name: '十字光标' }).uncheck();
    await page.getByRole('combobox', { name: '文字明暗' }).selectOption('dark');
    await page.getByRole('slider', { name: '局部蒙层' }).fill('28');
    await page.locator('.immersive-settings__header [data-close-immersive-settings]').click();
    await page.getByRole('button', { name: '切换 Focus 背景' }).click();
    await page.locator('[data-gallery-solid="dark"]').click();
    assert.equal(await page.locator('[data-gallery-solid="dark"]').getAttribute('aria-pressed'), 'true');
    await page.locator('.immersive-gallery__header [data-close-immersive-gallery]').click();
    const storedPreferences = await page.evaluate(() => JSON.parse(localStorage.getItem('rs-focus-prefs') ?? '{}'));
    assert.equal(storedPreferences.clock.showSeconds, true, 'Focus 修改不得覆盖 Clock 子域');
    assert.equal(storedPreferences.clock.customCursor, false);
    assert.equal(storedPreferences.focus.solidBackground, true);
    assert.equal(storedPreferences.focus.customCursor, false);
    assert.equal(storedPreferences.focus.textTone, 'dark');
    assert.equal(storedPreferences.focus.overlayPercent, 28);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.getElementById('focus-app')?.dataset.controllerReady === 'true');
    assert.equal(await page.locator('#focus-app').evaluate((element) => element.classList.contains('is-solid')), true);
    assert.equal(await page.locator('#focus-app').evaluate((element) => element.classList.contains('immersive-cursor-disabled')), true);
    assert.equal(await page.locator('.focus-background').evaluate((element) => getComputedStyle(element).display), 'none');
    await page.getByRole('button', { name: '打开 Focus 设置' }).click();
    assert.equal(await page.getByRole('combobox', { name: '文字明暗' }).inputValue(), 'dark');
    assert.equal(await page.getByRole('slider', { name: '局部蒙层' }).inputValue(), '28');
    assert.equal(await page.getByRole('slider', { name: '局部蒙层' }).isDisabled(), true);
    await page.locator('.immersive-settings__header [data-close-immersive-settings]').click();
    await page.getByRole('button', { name: '切换 Focus 背景' }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-gallery-id]').length === 16);
    // 纯色下选坏图必须保持原纯色不变。
    await page.locator('[data-gallery-id="/src/assets/bg/gallery-02.webp"]').click();
    await page.waitForFunction(() => document.querySelector('[data-gallery-status]')?.textContent?.includes('预加载失败'));
    assert.equal(await page.locator('#focus-app').evaluate((element) => element.classList.contains('is-solid')), true);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('rs-focus-prefs') ?? '{}').focus?.solidBackground), true);
    // 纯色下选有效图解码成功后自动退出纯色，并无损恢复 28% 局部蒙层。
    await page.locator('[data-gallery-id="/src/assets/bg/gallery-01.webp"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-gallery-status]')?.textContent?.includes('正在预加载'));
    assert.equal(await page.locator('#focus-app').evaluate((element) => element.classList.contains('is-solid')), false);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('rs-focus-prefs') ?? '{}').focus?.solidBackground), false);
    assert.equal(await page.locator('#focus-app').evaluate((el) => Number(getComputedStyle(el).getPropertyValue('--focus-time-overlay'))), 0.28);
    assert.equal(await page.locator('[data-gallery-solid="dark"]').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('[data-gallery-id="/src/assets/bg/gallery-01.webp"]').getAttribute('aria-pressed'), 'true');
    await page.locator('.immersive-gallery__header [data-close-immersive-gallery]').click();
    assert.deepEqual(errors, []);
    assert.deepEqual(sourceRequests, []);

    const isolatedContext = await browser.newContext({ viewport: { width: 375, height: 667 } });
    const isolatedPage = await isolatedContext.newPage();
    await isolatedPage.goto(`${BASE_URL}/clock/`, { waitUntil: 'domcontentloaded' });
    assert.equal(await isolatedPage.evaluate(() => localStorage.getItem('rs-bg-clock')), null);
    assert.equal(await isolatedPage.evaluate(() => localStorage.getItem('rs-focus-prefs')), null);
    assert.equal(await isolatedPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
    await isolatedContext.close();
    await context.close();
    await verifyImmersiveSession(browser, BASE_URL, galleryManifest, routeGallery);
    pass('60 张浏览器图库分页、预加载成功 / 失败、刷新持久化、默认恢复、隔离上下文与横竖屏边界');
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

verifyStorageAndExpiry();
verifyPreferenceMerge();
verifyPendingChanges();
await verifyManifestMemo();
await verifyBrowser();
console.log('\n✓ 沉浸页本地偏好与访客图库验证通过，临时存储 / manifest / 浏览器已清理。');
