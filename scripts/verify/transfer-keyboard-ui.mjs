import assert from 'node:assert/strict';

export async function verifyTransferKeyboard({ page, context, baseUrl, fresh, fixture, chatFixture, screenshot, report, pass }) {
  const preferenceKey = 'rs-transfer-keyboard';
  const input = page.getByRole('textbox', { name: '房间码', exact: true });
  const keypad = page.locator('#transfer-code-keypad');
  const toggle = page.locator('[data-action="room-keyboard"]');
  const remount = () => fixture(page, { screen: 'lobby' });
  const preference = () => page.evaluate(key => localStorage.getItem(key), preferenceKey);
  async function mode(pageKeyboard) {
    await page.waitForFunction(pageKeyboard => document.getElementById('transfer-room-code')?.inputMode === (pageKeyboard ? 'none' : 'numeric'), pageKeyboard);
    assert.equal(await keypad.isHidden(), !pageKeyboard);
    assert.equal(await toggle.getAttribute('aria-expanded'), String(pageKeyboard));
    assert.equal(await toggle.getAttribute('aria-controls'), 'transfer-code-keypad');
  }
  report.keyboard = { defaults: [], layouts: [], storage: [], motion: [] };
  await page.setViewportSize({ width: 1000, height: 520 });
  await page.evaluate(key => localStorage.removeItem(key), preferenceKey);
  await fresh(page, baseUrl + '/transfer/');
  const cdp = await context.newCDPSession(page);
  try {
    for (const height of [520, 519, 520]) {
      await page.setViewportSize({ width: 1000, height });
      await mode(height < 520);
      assert.equal(await preference(), null);
      report.keyboard.defaults.push({ pointer: 'fine', height, expanded: height < 520 });
    }
    for (const coarse of [true, false]) {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: coarse, maxTouchPoints: 1 });
      await page.waitForFunction(coarse => matchMedia('(pointer: coarse)').matches === coarse, coarse);
      await mode(coarse);
      assert.equal(await preference(), null);
      report.keyboard.defaults.push({ pointer: coarse ? 'coarse' : 'fine', height: 520, expanded: coarse });
    }
    await page.setViewportSize({ width: 1000, height: 519 });
    await mode(true);
    await page.getByRole('button', { name: '数字 1', exact: true }).focus();
    await page.setViewportSize({ width: 1000, height: 520 });
    await mode(false);
    assert.equal(await toggle.evaluate(el => el === document.activeElement), true);
    assert.equal(await preference(), null);
    await toggle.click();
    await mode(true);
    assert.equal(await preference(), 'page');
    await remount(); await mode(true);
    await input.fill('1234');
    await input.evaluate(el => el.setSelectionRange(1, 3));
    await toggle.click(); await mode(false);
    assert.equal(await preference(), 'system');
    assert.deepEqual(await input.evaluate(el => [el.value, el.selectionStart, el.selectionEnd, el === document.activeElement]), ['1234', 1, 3, true]);
    await toggle.click(); await mode(true);
    assert.deepEqual(await input.evaluate(el => [el.value, el.selectionStart, el.selectionEnd]), ['1234', 1, 3]);
    assert.equal(await toggle.evaluate(el => el === document.activeElement), true);
    await page.getByRole('button', { name: '数字 9', exact: true }).click();
    assert.equal(await input.inputValue(), '194');
    await toggle.click(); await mode(false);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await page.setViewportSize({ width: 844, height: 390 });
    await mode(false);
    await remount(); await mode(false);
    await fresh(page, baseUrl + '/transfer/'); await mode(false);
    assert.equal(await preference(), 'system');
    report.keyboard.storage.push('explicit page/system choices survive remount and reload and override coarse/short defaults');
    pass('520/519与coarse/fine实时默认，环境变化零存储、隐藏键焦点返回及主动偏好/选区保留');

    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false, maxTouchPoints: 1 });
    await page.setViewportSize({ width: 1000, height: 900 });
    await page.evaluate(key => {
      localStorage.setItem(key, 'invalid');
      window.__keyboardStorage = { setItem: Storage.prototype.setItem, descriptor: Object.getOwnPropertyDescriptor(window, 'localStorage') };
    }, preferenceKey);
    await remount(); await mode(false);
    assert.equal(await preference(), 'invalid');
    await page.evaluate(key => {
      Storage.prototype.setItem = function (name, value) {
        if (name === key) throw new DOMException('Blocked write', 'QuotaExceededError');
        return window.__keyboardStorage.setItem.call(this, name, value);
      };
    }, preferenceKey);
    await toggle.click(); await mode(true);
    await page.setViewportSize({ width: 1000, height: 520 }); await mode(true);
    assert.equal(await preference(), 'invalid');
    await page.evaluate(() => {
      Storage.prototype.setItem = window.__keyboardStorage.setItem;
      Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('Blocked read', 'SecurityError'); } });
    });
    await remount(); await mode(false);
    await toggle.click(); await mode(true);
    await page.evaluate(() => Object.defineProperty(window, 'localStorage', window.__keyboardStorage.descriptor));
    await page.evaluate(key => localStorage.removeItem(key), preferenceKey);
    await remount(); await mode(false);
    report.keyboard.storage.push('malformed preference ignored, quota write and localStorage getter failures recover without mount failure');
    pass('非法持久值、Storage写入与属性读取异常，当前挂载偏好继续生效');

    for (const viewport of [{ width: 320, height: 844 }, { width: 390, height: 844 }, { width: 844, height: 390 }, { width: 320, height: 300 }, { width: 360, height: 320 }, { width: 480, height: 320 }]) {
      await page.setViewportSize(viewport);
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      await remount(); await mode(true);
      const layout = await page.locator('.transfer-entry').evaluate(entry => {
        const bounds = el => { const { x, y, width, height, bottom, right } = el.getBoundingClientRect(); return { x, y, width, height, bottom, right }; };
        const card = entry.querySelector('.transfer-lobby');
        return { card: bounds(card), title: bounds(card.querySelector('header')), form: bounds(card.querySelector('form')),
          slots: bounds(card.querySelector('.transfer-code-entry')), keypad: bounds(card.querySelector('.transfer-code-keypad')),
          keys: [...card.querySelectorAll('.transfer-code-keypad button')].map(bounds), notes: bounds(entry.querySelector('.transfer-lobby-notes')),
          corner: bounds(document.querySelector('.corner.br')),
          gap: getComputedStyle(card.querySelector('.transfer-code-keypad')).gap, overflow: document.documentElement.scrollWidth > innerWidth };
      });
      assert.equal(layout.overflow, false);
      assert.equal(layout.slots.x, layout.keypad.x);
      assert.equal(layout.slots.width, layout.keypad.width);
      assert.ok(layout.keys.every(key => key.height === (viewport.height < 520 ? 44 : 52) && key.width >= 44));
      if (viewport.height < 520 && viewport.width >= 560) {
        assert.ok(layout.title.right < layout.form.x);
        assert.ok(layout.keypad.bottom <= viewport.height);
        assert.ok(layout.notes.bottom <= viewport.height);
        assert.equal(layout.gap, '6px');
        assert.ok(layout.corner.bottom <= layout.keypad.y || layout.corner.y >= layout.keypad.bottom || layout.corner.x >= layout.keypad.right, JSON.stringify(layout));
        await toggle.click(); await mode(false);
        for (const error of [false, true]) {
          if (error) await input.fill('invalid');
          const compact = await page.locator('.transfer-entry').evaluate(entry => {
            const rect = selector => { const { top, bottom } = entry.querySelector(selector).getBoundingClientRect(); return { top, bottom }; };
            return { primary: rect('.transfer-primary'), status: rect('.transfer-entry-status'), notes: rect('.transfer-lobby-notes') };
          });
          assert.ok(compact.primary.bottom <= compact.status.top, JSON.stringify(compact));
          assert.ok(compact.status.bottom <= compact.notes.top, JSON.stringify(compact));
          assert.ok(compact.notes.bottom <= viewport.height);
          report.keyboard.layouts.push({ viewport, pageKeyboard: false, error, ...compact });
          await screenshot(page, `keyboard-short-system-${error ? 'error' : 'idle'}`, 'entry-keyboard-layout');
        }
        await toggle.click(); await mode(true);
      } else {
        await page.locator('.transfer-lobby-notes').scrollIntoViewIfNeeded();
        assert.equal(await page.locator('.transfer-lobby-notes').isVisible(), true);
      }
      report.keyboard.layouts.push({ viewport, ...layout });
      await screenshot(page, `keyboard-layout-${viewport.width}x${viewport.height}`, 'entry-keyboard-layout');
    }
    await page.setViewportSize({ width: 844, height: 390 });
    for (const state of [{ screen: 'connecting', sharedRoomCode: '123456' }, { screen: 'error', reason: 'expired', sharedRoomCode: '123456' }]) {
      await fixture(page, state);
      const shared = await page.locator('.transfer-lobby').evaluate(card => {
        const rect = selector => { const { top, bottom } = card.querySelector(selector).getBoundingClientRect(); return { top, bottom }; };
        return { title: rect('header'), primary: rect('.transfer-primary'), status: rect('.transfer-entry-status') };
      });
      assert.ok(shared.title.bottom <= shared.primary.top);
      assert.ok(shared.primary.bottom <= shared.status.top);
      report.keyboard.layouts.push({ viewport: page.viewportSize(), sharedState: state.screen, ...shared });
      await screenshot(page, `keyboard-short-shared-${state.screen}`, 'entry-keyboard-layout');
    }
    pass('320/390竖屏52px、844×390两栏44px/6px，六格与键盘共宽及页脚可达');

    const entryTheme = await page.evaluate(() => document.documentElement.dataset.theme);
    for (const viewport of [{ width: 360, height: 419 }, { width: 780, height: 276 }]) {
      await page.setViewportSize(viewport);
      for (const theme of ['dark', 'light']) {
        await page.evaluate(({ theme, preferenceKey }) => {
          document.documentElement.dataset.theme = theme;
          localStorage.setItem(preferenceKey, 'system');
        }, { theme, preferenceKey });
        await remount(); await mode(false);
        await input.focus();
        assert.equal(await page.locator('body > .corner.br').evaluate(el => getComputedStyle(el).display), 'none', 'The decorative entry label must not cover system-keyboard controls');
        await input.blur();
        assert.notEqual(await page.locator('body > .corner.br').evaluate(el => getComputedStyle(el).display), 'none');
        await toggle.click(); await mode(true);
        await input.focus();
        assert.notEqual(await page.locator('body > .corner.br').evaluate(el => getComputedStyle(el).display), 'none', 'Page-keypad focus retains the entry label');
        if (viewport.width > viewport.height) {
          await input.blur();
          await page.getByRole('button', { name: '数字 0', exact: true }).scrollIntoViewIfNeeded();
          const feedback = await page.evaluate(() => ({
            inputTop: document.querySelector('#transfer-room-code').getBoundingClientRect().top,
            navigationBottom: document.querySelector('.nav').getBoundingClientRect().bottom,
          }));
          assert.ok(feedback.inputTop >= feedback.navigationBottom, 'The room-code feedback must remain below navigation while reaching the last keypad row');
        }
        report.keyboard.layouts.push({ viewport, theme, focusedSystemCornerHidden: true, blurAndPageCornerRestored: true });
      }
    }
    await page.evaluate(({ entryTheme, preferenceKey }) => {
      document.documentElement.dataset.theme = entryTheme;
      localStorage.removeItem(preferenceKey);
    }, { entryTheme, preferenceKey });
    pass('手机原生键盘几何下亮暗角标避让，失焦与页面键盘恢复');

    for (const reducedMotion of ['no-preference', 'reduce']) {
      await page.emulateMedia({ reducedMotion });
      await page.setViewportSize({ width: 1000, height: 900 });
      await remount();
      const errorMotion = await input.evaluate(el => {
        const slots = el.nextElementSibling;
        el.value = 'invalid'; el.dispatchEvent(new Event('input', { bubbles: true }));
        const first = slots.getAnimations();
        el.dispatchEvent(new Event('change', { bubbles: true }));
        const again = slots.getAnimations();
        return { animation: getComputedStyle(slots).animationName, duration: getComputedStyle(slots).animationDuration,
          count: first.length, same: first.every((animation, index) => animation === again[index]) };
      });
      assert.equal(errorMotion.animation, reducedMotion === 'reduce' ? 'none' : 'transfer-code-error');
      if (reducedMotion === 'no-preference') { assert.equal(errorMotion.duration, '0.16s'); assert.equal(errorMotion.same, true); }
      await page.evaluate(() => {
        const { renderTransferView } = window.__transferView;
        renderTransferView(document.getElementById('transfer-app'), { screen: 'connecting' });
      });
      const spinner = await page.locator('.transfer-primary').evaluate(el => getComputedStyle(el, '::before').animationName);
      assert.equal(spinner, reducedMotion === 'reduce' ? 'none' : 'transfer-entry-spin');
      await fixture(page, chatFixture);
      const entryMotion = await page.locator('.transfer-chat').evaluate(el => {
        el.dataset.roomEnter = '';
        return { animation: getComputedStyle(el).animationName, duration: getComputedStyle(el).animationDuration };
      });
      assert.equal(entryMotion.animation, reducedMotion === 'reduce' ? 'none' : 'transfer-room-enter');
      if (reducedMotion === 'no-preference') assert.equal(entryMotion.duration, '0.2s');
      const oldRoot = await page.locator('#transfer-app').elementHandle();
      await page.evaluate(() => window.__fixtureCleanup());
      await page.setViewportSize({ width: 1000, height: 519 });
      assert.equal(await oldRoot.evaluate(el => el.childElementCount), 0);
      assert.equal(await oldRoot.getAttribute('style'), '');
      report.keyboard.motion.push({ reducedMotion, errorMotion, spinner, entryMotion, cleanup: true });
    }
    pass('160ms错误重复事件保持一次、200ms入房、reduced-motion及卸载后媒体回调归属');
  } finally {
    await cdp.detach();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(key => localStorage.removeItem(key), preferenceKey);
    await page.setViewportSize({ width: 1440, height: 900 });
    await fresh(page, baseUrl + '/transfer/');
  }
}
