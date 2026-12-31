import assert from 'node:assert/strict';
import { focusSecondsForLocalDay, formatFocusTotal } from '../../src/lib/immersive-pages/focus-stats.ts';
import { FOCUS_LOG_KEY, IMMERSIVE_PREFERENCES_KEY } from '../../src/lib/immersive-pages/immersive-preferences.ts';

const START = new Date(2026, 7, 10, 10).getTime();
const MIDNIGHT = new Date(2026, 7, 11).getTime();
const entry = (startedAt, seconds) => ({ startedAt, seconds });
const previous = entry(START - 120_000, 75);

// A/B 共享真实 Storage。仅在指定文档拦截四键，保留原始读取及拒写的内容作对照。
function installSession({ now, mode, seed, logKey, prefsKey }) {
  const keys = [logKey, prefsKey, 'rs-bg-clock', 'rs-bg-focus'];
  const get = Storage.prototype.getItem;
  for (const [key, value] of Object.entries(seed)) localStorage.setItem(key, JSON.stringify(value));
  const state = window.sessionTest = {
    now, mode, hidden: false, rejected: [], raw: key => JSON.parse(get.call(localStorage, key)),
  };
  state.beforeMount = state.raw(logKey);
  Date.now = () => state.now;
  Object.defineProperty(document, 'hidden', { get: () => state.hidden });
  Object.defineProperty(document, 'visibilityState', { get: () => state.hidden ? 'hidden' : 'visible' });
  for (const method of ['getItem', 'setItem', 'removeItem']) {
    const original = Storage.prototype[method];
    Storage.prototype[method] = function (key, ...args) {
      if (this === localStorage && keys.includes(key)) {
        if (state.mode === 'blocked') throw new DOMException('blocked', 'SecurityError');
        if (state.mode === 'readonly' && method === 'setItem') {
          state.rejected.push({ key, value: JSON.parse(args[0]) });
          throw new DOMException('quota', 'QuotaExceededError');
        }
      }
      return original.call(this, key, ...args);
    };
  }
}

async function openPage(context, path = 'focus', mode = 'normal', seed = {}) {
  const page = await context.newPage();
  await page.addInitScript(installSession, {
    now: context.now, mode, seed, logKey: FOCUS_LOG_KEY, prefsKey: IMMERSIVE_PREFERENCES_KEY,
  });
  await page.goto(context.origin + '/' + path + '/');
  await page.locator('#' + path + '-app[data-controller-ready=true]').waitFor();
  return page;
}

async function advance(context, seconds) {
  context.now += seconds * 1000;
  await Promise.all(context.pages().map(page => page.evaluate(now => { window.sessionTest.now = now; }, context.now)));
}

async function hide(page, hidden) {
  await page.evaluate(value => {
    window.sessionTest.hidden = value;
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

async function run(page, seconds, background = false) {
  const context = page.context();
  const startedAt = context.now;
  await page.locator('#focus-duration-input').fill(seconds > 60 ? '2' : '1');
  await page.locator('[data-focus-toggle]').click();
  await page.locator('#focus-app[data-phase=running]').waitFor();
  if (background) await hide(page, true);
  await advance(context, seconds);
  if (background) await hide(page, false);
  if (seconds === 60) {
    await page.locator('#focus-app[data-phase=completed]').waitFor();
  } else {
    if (seconds === 90) {
      await page.locator('[data-focus-toggle]').click();
      await page.locator('#focus-app[data-phase=paused]').waitFor();
      await advance(context, 15);
    }
    await page.locator('[data-focus-reset]').click();
    await page.locator('#focus-app[data-phase=idle]').waitFor();
  }
  return entry(startedAt, seconds);
}

async function observe(page) {
  return page.evaluate(key => {
    const { raw, beforeMount, rejected } = window.sessionTest;
    return {
      before: beforeMount?.entries ?? [], disk: raw(key)?.entries ?? [],
      today: document.querySelector('[data-focus-today]').value,
      attempted: rejected.filter(item => item.key === key).at(-1)?.value.entries,
    };
  }, FOCUS_LOG_KEY);
}

async function checkSaved(page, entries) {
  const context = page.context();
  const settled = await observe(page);
  const fresh = await observe(await openPage(context));
  console.log('结算与新页', JSON.stringify({ settled, fresh }));
  const today = formatFocusTotal(focusSecondsForLocalDay({ entries }, context.now));
  assert.deepEqual([settled.disk, fresh.before, fresh.disk], [entries, entries, entries]);
  assert.deepEqual([settled.today, fresh.today], [today, today]);
}

async function twoTabs(context, seconds, reverse) {
  const a = await openPage(context);
  const b = await openPage(context);
  const [first, second] = reverse ? [b, a] : [a, b];
  if (!reverse) await hide(second, true);
  const firstRun = await run(first, 60, reverse);
  await first.locator('[data-focus-reset]').click();
  assert.deepEqual((await observe(first)).disk, [firstRun]);
  if (!reverse) await hide(second, false);
  await hide(first, true);
  const next = await run(second, seconds, !reverse);
  await checkSaved(second, seconds < 60 ? [firstRun] : [firstRun, next]);
}

async function overlap(context) {
  const a = await openPage(context);
  const b = await openPage(context);
  await a.locator('#focus-duration-input').fill('1');
  await a.locator('[data-focus-toggle]').click();
  await advance(context, 1);
  await b.locator('#focus-duration-input').fill('1');
  await b.locator('[data-focus-toggle]').click();
  await advance(context, 59);
  await a.locator('#focus-app[data-phase=completed]').waitFor();
  await advance(context, 1);
  await b.locator('#focus-app[data-phase=completed]').waitFor();
  await checkSaved(b, [entry(START, 60), entry(START + 1000, 60)]);
}

async function rejectedLog(context, mode, old) {
  const seed = old ? { [FOCUS_LOG_KEY]: { version: 1, entries: [previous] } } : {};
  const page = await openPage(context, 'focus', mode, seed);
  const first = await run(page, 60);
  const completed = await observe(page);
  const second = await run(page, 90);
  const reset = await observe(page);
  console.log('拒写完成与暂停重置', JSON.stringify({ completed, reset }));
  const base = old ? [previous] : [];
  assert.deepEqual([completed.disk, reset.disk], [base, base]);
  const seconds = old ? previous.seconds : 0;
  assert.equal(completed.today, formatFocusTotal(seconds + 60));
  assert.equal(reset.today, formatFocusTotal(seconds + 150));
  if (mode === 'readonly') {
    assert.deepEqual(reset.attempted, [...base, first, second]);
    assert.equal(focusSecondsForLocalDay({ entries: reset.attempted }, context.now), seconds + 150);
  }
  await page.evaluate(() => { window.sessionTest.mode = 'normal'; });
  await run(page, 1);
  await checkSaved(page, [...base, first, second]);
}

async function recover(context, old, midnight = false) {
  const base = old ? [previous] : [];
  const a = await openPage(context, 'focus', 'readonly', {
    ...(old && { [FOCUS_LOG_KEY]: { version: 1, entries: base } }),
  });
  const b = await openPage(context);
  const first = await run(a, 60);
  assert.deepEqual((await observe(a)).disk, base);
  if (midnight) await advance(context, (MIDNIGHT - context.now) / 1000 - 30);
  const second = await run(b, 90, true);
  const saved = midnight ? [entry(MIDNIGHT, 60)] : [...base, second];
  assert.deepEqual((await observe(b)).disk, saved);
  await a.evaluate(() => { window.sessionTest.mode = 'normal'; });
  await a.locator('#focus-duration-input').fill('3');
  const expected = midnight ? saved : [...base, first, second];
  const restored = await observe(a);
  console.log('改时长后首次恢复', JSON.stringify(restored));
  assert.deepEqual(restored.disk, expected);
  assert.equal(restored.today, formatFocusTotal(focusSecondsForLocalDay({ entries: expected }, context.now)));
  await run(a, 1);
  await checkSaved(a, expected);
}

async function visit(page, from, to) {
  const origin = await page.evaluate(() => performance.timeOrigin);
  await page.locator('#' + from + '-back').click();
  await page.locator('.hero-tool[href="/' + to + '/"]').click();
  await page.locator('#' + to + '-app[data-controller-ready=true]').waitFor();
  assert.equal(await page.evaluate(() => performance.timeOrigin), origin, '必须同文档往返');
}

async function choose(page, tool, id) {
  await page.locator('#' + tool + '-settings-button').click();
  const toggle = page.locator('#' + tool + '-show-seconds');
  await toggle.check();
  if (tool === 'focus') await toggle.uncheck();
  await page.locator('.immersive-settings__header [data-close-immersive-settings]').click();
  await page.locator('#' + tool + '-background-button').click();
  await page.locator('[data-gallery-id="' + id + '"]').click();
  await page.waitForFunction(() => document.querySelector('[data-gallery-status]').textContent.includes('已切换至'));
  await page.locator('.immersive-gallery__header [data-close-immersive-gallery]').click();
}

async function checkChoice(page, tool, id, index) {
  await page.waitForFunction(({ id, index }) => {
    const front = document.querySelector('[data-background-layer=front]');
    return document.querySelector('[data-gallery-id][aria-pressed=true]')?.dataset.galleryId === id
      && front?.complete && front.naturalWidth > 0 && !front.parentElement.classList.contains('is-crossfading')
      && front.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      && ['display', 'hd'].some(type => front.currentSrc.endsWith('/gallery-' + type + '-' + index + '.webp'));
  }, { id, index }, { timeout: 4000 });
  assert.equal(await page.locator('#' + tool + '-show-seconds').isChecked(), tool === 'clock');
  assert.equal(await page.locator('#' + tool + '-app').evaluate(el => el.classList.contains('show-seconds')), tool === 'clock');
}

async function roundTrip(context, mode, gallery) {
  const clock = gallery.backgrounds[1].id;
  const focus = gallery.backgrounds[3].id;
  const page = await openPage(context, 'clock', mode, {
    [IMMERSIVE_PREFERENCES_KEY]: { version: 1, focus: { showSeconds: true } },
  });
  await choose(page, 'clock', clock);
  await checkChoice(page, 'clock', clock, 1);
  await visit(page, 'clock', 'focus');
  await choose(page, 'focus', focus);
  await checkChoice(page, 'focus', focus, 3);
  await visit(page, 'focus', 'clock');
  await checkChoice(page, 'clock', clock, 1);
  await visit(page, 'clock', 'focus');
  await checkChoice(page, 'focus', focus, 3);
  if (mode !== 'normal') {
    const disk = await page.evaluate(key => window.sessionTest.raw(key), IMMERSIVE_PREFERENCES_KEY);
    assert.deepEqual(disk, { version: 1, focus: { showSeconds: true } });
    const other = await openPage(context, 'clock');
    await other.locator('#clock-settings-button').click();
    await other.getByRole('checkbox', { name: '十字光标' }).uncheck();
    await other.locator('.immersive-settings__header [data-close-immersive-settings]').click();
    await page.evaluate(() => { window.sessionTest.mode = 'normal'; });
    await page.locator('#focus-duration-input').fill('2');
    await page.locator('#focus-duration-input').press('Tab');
  }
  const c = await openPage(context, 'clock');
  const prefs = await c.evaluate(key => window.sessionTest.raw(key), IMMERSIVE_PREFERENCES_KEY);
  assert.equal(prefs.clock.showSeconds, true);
  assert.equal(prefs.focus.showSeconds, false);
  if (mode !== 'normal') assert.equal(prefs.clock.customCursor, false);
  assert.deepEqual(await c.evaluate(() => ['rs-bg-clock', 'rs-bg-focus'].map(key => window.sessionTest.raw(key)?.id)), [clock, focus]);
  await checkChoice(c, 'clock', clock, 1);
  await visit(c, 'clock', 'focus');
  await checkChoice(c, 'focus', focus, 3);
}

async function galleryState(page, tool) {
  return page.evaluate(tool => {
    const front = document.querySelector('[data-background-layer=front]');
    const visible = front?.complete && front.naturalWidth > 0 && !front.parentElement.classList.contains('is-crossfading')
      && front.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      && getComputedStyle(front).opacity === '1';
    return {
      src: visible ? new URL(front.currentSrc).pathname : null,
      selected: [...document.querySelectorAll('[data-gallery-id][aria-pressed=true]')].map(el => el.dataset.galleryId),
      stored: window.sessionTest.raw('rs-bg-' + tool)?.id ?? null,
      status: document.querySelector('[data-gallery-status]').textContent,
    };
  }, tool);
}

async function checkGallery(page, tool, entry, stored, message) {
  const state = await galleryState(page, tool);
  assert.ok([entry.variants.display.src, entry.variants.highDensity.src].includes(state.src), JSON.stringify(state));
  assert.deepEqual(state.selected, [entry.id]);
  assert.equal(state.stored, stored);
  assert.match(state.status, message);
}

async function restoreDuringLoad(context, tool, [initial, saved], fail) {
  const release = Promise.withResolvers();
  let requests = 0;
  await context.route('**/bg-manifest.json', async route => {
    requests++;
    if (fail && requests === 1) return route.fulfill({ status: 503 });
    await release.promise;
    await route.fallback();
  });
  try {
    const page = await openPage(context, tool, 'normal', {
      ['rs-bg-' + tool]: { version: 1, id: saved.id, savedAt: START - 1000 },
    });
    if (fail) await page.waitForFunction(() => document.querySelector('[data-gallery-status]').textContent.includes('无法加载'));
    await page.locator('#' + tool + '-background-button').click();
    const before = await galleryState(page, tool);
    assert.ok(before.src);
    await page.locator('[data-gallery-default]').click();
    const during = await galleryState(page, tool);
    assert.equal(during.src, before.src);
    assert.equal(during.stored, saved.id);
    assert.doesNotMatch(during.status, /已恢复/);
    release.resolve();
    await page.waitForFunction(() => document.querySelector('[data-gallery-status]').textContent.includes('已恢复'), null, { timeout: 4000 });
    assert.equal(requests, fail ? 2 : 1);
    await checkGallery(page, tool, initial, null, /已恢复/);
    await page.keyboard.press('Escape');
    await page.locator('#' + tool + '-background-button').click();
    await checkGallery(page, tool, initial, null, /已恢复/);
  } finally {
    release.resolve();
  }
}

// 预载正常，只有实际后层解码被拒绝或挂起。旧结果在新操作完成后才释放。
function observeLayers() {
  const decode = HTMLImageElement.prototype.decode;
  window.layers = { action: '', rejected: 0, preloaded: [] };
  HTMLImageElement.prototype.decode = async function () {
    await decode.call(this);
    const state = window.layers;
    if (!this.dataset.backgroundLayer) state.preloaded.push(this.currentSrc);
    if (this.dataset.backgroundLayer !== 'back' || !state.action) return;
    const action = state.action;
    state.action = '';
    if (action === 'fail') {
      state.rejected++;
      throw new Error('back decode');
    }
    await new Promise(resolve => { state.release = resolve; });
  };
}

async function verifyLayers(context, tool, [initial, a, broken, b, c]) {
  const page = await openPage(context, tool);
  const other = tool === 'clock' ? 'focus' : 'clock';
  const click = entry => page.locator('[data-gallery-id="' + entry.id + '"]').click();
  const wait = text => page.waitForFunction(text => document.querySelector('[data-gallery-status]').textContent.includes(text), text, { timeout: 4000 });
  await page.locator('#' + tool + '-background-button').click();
  await click(a);
  await wait('已切换至');
  await checkGallery(page, tool, a, a.id, /已切换至/);
  await click(broken);
  await wait('预加载失败');
  await checkGallery(page, tool, a, a.id, /失败.*重试/);
  await page.evaluate(observeLayers);
  await page.evaluate(() => { window.layers.action = 'fail'; });
  await click(b);
  await page.waitForFunction(() => window.layers.rejected === 1);
  assert.ok(await page.evaluate(() => window.layers.preloaded.some(src => /gallery-(display|hd)-3\./.test(src))));
  await checkGallery(page, tool, a, a.id, /失败.*重试/);
  await click(b);
  await wait('已切换至');
  await checkGallery(page, tool, b, b.id, /已切换至/);

  // 开启动画后，恢复默认若在后层失败也应保留原图，下一次恢复直接显示默认图。
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => { window.layers.action = 'fail'; });
  await page.locator('[data-gallery-default]').click();
  await wait('切换失败');
  await checkGallery(page, tool, b, b.id, /失败.*重试/);

  for (const action of ['replace', 'restore', 'leave']) {
    await page.evaluate(() => { window.layers.action = 'hold'; window.layers.release = null; });
    await click(a);
    await page.waitForFunction(() => Boolean(window.layers.release));
    const previous = action === 'replace' ? b : action === 'restore' ? c : initial;
    await checkGallery(page, tool, previous, previous === initial ? null : previous.id, /正在/);
    if (action === 'replace') {
      await click(c);
      await wait('已切换至');
    } else if (action === 'restore') {
      await page.locator('[data-gallery-default]').click();
      await wait('已恢复');
    } else {
      await page.keyboard.press('Escape');
      await visit(page, tool, other);
    }
    await page.evaluate(async () => {
      window.layers.release();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    if (action === 'replace') await checkGallery(page, tool, c, c.id, /已切换至/);
    if (action === 'restore') await checkGallery(page, tool, initial, null, /已恢复/);
    if (action === 'leave') {
      await checkGallery(page, other, initial, null, /^$/);
      assert.equal(await page.evaluate(key => window.sessionTest.raw(key), 'rs-bg-' + tool), null);
    }
  }
}

export async function verifyImmersiveSession(browser, origin, gallery, routeGallery) {
  const errors = [];
  async function scenario(name, verify) {
    const context = await browser.newContext({ reducedMotion: 'reduce' });
    context.now = START;
    context.origin = origin;
    try {
      context.on('weberror', event => errors.push(event.error()));
      await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      await routeGallery(context);
      console.log(name);
      await verify(context);
    } catch (error) {
      errors.push(new Error(name, { cause: error }));
    } finally {
      await context.close();
    }
  }
  for (const reverse of [false, true]) {
    for (const seconds of [1, 60, 90]) {
      await scenario('双页 ' + (reverse ? 'B→A ' : 'A→B ') + seconds, ctx => twoTabs(ctx, seconds, reverse));
    }
  }
  await scenario('两页均已开始后依次结算', overlap);
  for (const old of [false, true]) {
    await scenario('仅拒写 old=' + old, ctx => rejectedLog(ctx, 'readonly', old));
    await scenario('交叉恢复 old=' + old, ctx => recover(ctx, old));
  }
  await scenario('跨午夜恢复', ctx => recover(ctx, true, true));
  await scenario('全拒绝', ctx => rejectedLog(ctx, 'blocked', false));
  for (const mode of ['normal', 'readonly', 'blocked']) {
    await scenario('软导航 ' + mode, ctx => roundTrip(ctx, mode, gallery));
  }
  for (const tool of ['clock', 'focus']) {
    for (const fail of [false, true]) {
      await scenario(tool + (fail ? ' 清单失败后重试' : ' 清单加载中恢复'), ctx => restoreDuringLoad(ctx, tool, gallery.backgrounds, fail));
    }
    await scenario(tool + ' 预载、后层拒绝、重选、替换、恢复和离页', ctx => verifyLayers(ctx, tool, gallery.backgrounds));
  }
  if (errors.length) throw new AggregateError(errors, '沉浸页会话回归失败');
  console.log('PASS — 同源先后结算、拒写、恢复与 Clock / Focus 同文档往返');
}
