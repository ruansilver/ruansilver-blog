import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function verifyTransferPanels({ browser, baseUrl, fixture, chatFixture, output, report, pass }) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  context.setDefaultTimeout(20_000);
  await context.route('**/api/transfer/translation', route => route.fulfill({ json: { revision: 0, available: false } }));
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const panels = report.panels = { layer: 'production controller, isolated chat input, native CDP touch events',
    platformBoundary: 'Linux Chrome touch emulation. Android/iOS system back and keyboard remain S019. Panel history retains its native Back/Forward coverage; direct room exit is S010.',
    layouts: [], gestures: [], screenshots: [] };
  const kinds = ['members', 'language', 'attach', 'share'];

  async function settle() {
    await page.getByRole('dialog').evaluate(async element => {
      await Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {})));
    });
  }
  async function open(kind) {
    const viewport = page.viewportSize();
    if (kind === 'language' && viewport.width > 640) {
      // Open through the real mobile trigger, then exercise the responsive layer.
      await page.setViewportSize({ width: 390, height: viewport.height });
      await page.getByRole('button', { name: '翻译显示语言', exact: true }).click();
      await page.setViewportSize(viewport);
    } else if (kind === 'attach') {
      // Chrome can suppress the next tap after a CDP swipe (pointerup, no click).
      // Use coarse-pointer keyboard activation here. Composer and history cover taps.
      await page.locator('.transfer-composer [data-action="attach"]').press('Enter');
    } else {
      await page.locator(`.transfer-chat-bar [data-action="${kind}"]`).click();
    }
    await page.getByRole('dialog').waitFor({ state: 'visible' });
    await settle();
    return page.getByRole('dialog');
  }
  async function closed() {
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal(await page.locator('html').evaluate(element => element.classList.contains('rs-lock')), false);
    assert.equal(await page.evaluate(() => document.activeElement?.checkVisibility() && document.activeElement?.matches('button')), true);
  }
  async function startSwipe(dx, dy) {
    const bounds = await page.locator('.transfer-dialog-grip').boundingBox();
    const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx, y: y + dy }] });
  }
  async function swipe(dx, dy, { cancel = false } = {}) {
    await startSwipe(dx, dy);
    await cdp.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
  }

  try {
    await page.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
    await fixture(page, structuredClone(chatFixture));
    const originalName = chatFixture.members.find(member => member.id === chatFixture.selfId).name;
    await open('members');
    await page.getByRole('button', { name: '修改我的昵称', exact: true }).click();
    const renameInput = page.getByLabel('我的昵称', { exact: true });
    const renameSelection = await renameInput.evaluate(element => ({
      coarsePointer: matchMedia('(pointer: coarse)').matches,
      focused: document.activeElement === element,
      value: element.value,
      selectionStart: element.selectionStart,
      selectionEnd: element.selectionEnd,
      length: element.value.length,
    }));
    assert.equal(renameSelection.coarsePointer, true);
    assert.equal(renameSelection.focused, true);
    assert.equal(renameSelection.value, originalName);
    assert.equal(renameSelection.selectionStart, renameSelection.length);
    assert.equal(renameSelection.selectionEnd, renameSelection.length);
    await renameInput.fill('尚未保存的触屏昵称');
    await page.getByRole('button', { name: '取消', exact: true }).click();
    const cancelPreservedName = await page.getByRole('button', { name: '修改我的昵称', exact: true }).textContent() === originalName;
    assert.equal(cancelPreservedName, true);
    assert.equal(await renameInput.count(), 0);
    await page.getByRole('dialog').locator('[data-action="close-dialog"]').click();
    await closed();
    const triggerFocused = await page.locator('.transfer-chat-bar [data-action="members"]').evaluate(element => document.activeElement === element);
    assert.equal(triggerFocused, true);
    panels.renameSelection = { ...renameSelection, cancelPreservedName, triggerFocused, lockReleased: true,
      boundary: 'Coarse-pointer selection and cancel regression in Linux Chrome touch emulation; native Android Back acceptance is separate.' };
    pass('触屏昵称保留原值与输入焦点、默认末尾光标不全选，取消未提交编辑并关闭后回焦点和释放锁');

    for (const [width, height] of [[320, 844], [359, 844], [360, 844], [390, 844], [640, 844], [641, 844], [844, 390]]) {
      await page.setViewportSize({ width, height });
      for (const theme of ['dark', 'light']) {
        await fixture(page, structuredClone(chatFixture));
        await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
        await page.getByLabel('输入消息', { exact: true }).fill('关闭面板后保留草稿');
        for (const kind of kinds) {
          const dialog = await open(kind);
          const layout = await dialog.evaluate(element => {
            const bounds = element.getBoundingClientRect().toJSON(), style = getComputedStyle(element);
            const grip = element.querySelector('.transfer-dialog-grip>span');
            const visible = control => control.checkVisibility({ visibilityProperty: true });
            return { bounds, radius: style.borderTopLeftRadius, paddingBottom: style.paddingBottom,
              animationDuration: style.animationDuration, animationName: style.animationName,
              backdrop: getComputedStyle(element, '::backdrop').backgroundColor,
              grip: { visible: visible(grip), width: grip.getBoundingClientRect().width, height: grip.getBoundingClientRect().height,
                targetHeight: grip.parentElement.getBoundingClientRect().height },
              controls: [...element.querySelectorAll('button,input')].filter(visible).map(control => {
                const rect = control.getBoundingClientRect();
                return { label: control.getAttribute('aria-label') || control.textContent.trim(), width: rect.width, height: rect.height, fontSize: getComputedStyle(control).fontSize };
              }), pageOverflow: document.documentElement.scrollWidth > innerWidth };
          });
          assert.equal(layout.pageOverflow, false);
          assert.equal(layout.backdrop, 'rgba(0, 0, 0, 0.4)');
          assert.ok(layout.bounds.left >= 0 && layout.bounds.right <= width + 1 && layout.bounds.top >= 0 && layout.bounds.bottom <= height + 1, JSON.stringify({ kind, width, layout }));
          assert.equal(layout.radius, width <= 640 ? '20px' : '8px');
          assert.equal(layout.grip.visible, width <= 640);
          if (width <= 640) {
            assert.equal(layout.bounds.width, width);
            assert.equal(layout.grip.width, 36);
            assert.equal(layout.grip.height, 4);
            assert.ok(layout.grip.targetHeight >= 44);
            assert.equal(layout.animationDuration, '0.2s');
            assert.ok(parseFloat(layout.paddingBottom) >= 20);
          }
          for (const control of layout.controls) {
            assert.ok(control.width >= 44 && control.height >= 44, JSON.stringify({ kind, width, control }));
          }
          const controls = dialog.locator('button,input').filter({ visible: true });
          await controls.last().focus();
          await page.keyboard.press('Tab');
          assert.equal(await controls.first().evaluate(element => element === document.activeElement), true);
          assert.notEqual(await controls.first().evaluate(element => getComputedStyle(element).outlineStyle), 'none');
          await page.keyboard.press('Shift+Tab');
          assert.equal(await controls.last().evaluate(element => element === document.activeElement), true);
          // This padding is inside the dialog border, beyond every child box.
          await page.mouse.click(layout.bounds.left + 8, layout.bounds.top + layout.bounds.height / 2);
          assert.equal(await dialog.count(), 1, 'inside padding must keep the panel open');
          panels.layouts.push({ width, height, theme, kind, ...layout });
          if (width === 390 || width === 844) {
            const path = join(output, `panel-${kind}-${width}-${theme}.png`);
            await page.screenshot({ path, animations: 'disabled' });
            panels.screenshots.push({ path, width, height, theme, kind });
            report.screenshots.push({ path, kind: 'shared-panel', viewport: { width, height } });
          }
          await page.keyboard.press('Escape');
          await closed();
          assert.equal(await page.getByLabel('输入消息', { exact: true }).inputValue(), '关闭面板后保留草稿');
        }
      }
    }
    pass('四类共用面板56组亮暗尺寸，手机20px/36×4/200ms/40%背板与桌面弹层、双向Tab/可见焦点/内部padding/草稿通过');

    await page.setViewportSize({ width: 390, height: 844 });
    await fixture(page, structuredClone(chatFixture));
    for (const kind of kinds) {
      let dialog = await open(kind);
      let bounds = await dialog.boundingBox();
      // Dragging from inside onto the backdrop must preserve the panel.
      await page.mouse.move(bounds.x + 8, bounds.y + 8);
      await page.mouse.down();
      await page.mouse.move(2, bounds.y - 10);
      await page.mouse.up();
      assert.equal(await dialog.count(), 1);
      await page.mouse.click(2, bounds.y - 10);
      await closed();
      dialog = await open(kind);
      await dialog.locator('[data-action="close-dialog"]').click();
      await closed();
      await open(kind);
      await swipe(0, 81);
      await closed();
    }
    pass('四类面板实际背板/内部拖出、关闭按钮、可信触屏下滑共用清理与焦点还原');

    for (const [dx, dy, cancel] of [[0, 79, false], [0, 80, false], [80, 90, false], [0, -50, false], [0, 100, true]]) {
      await open('members');
      await swipe(dx, dy, { cancel });
      await settle();
      assert.equal(await page.getByRole('dialog').count(), 1);
      assert.equal(await page.getByRole('dialog').getAttribute('data-dragging'), null);
      assert.equal(await page.getByRole('dialog').evaluate(element => element.style.getPropertyValue('--transfer-dialog-drag')), '');
      panels.gestures.push({ dx, dy, cancel, open: true });
      await page.keyboard.press('Escape');
    }
    for (const secondFinger of ['grip', 'content', 'backdrop']) {
      await open('members');
      const grip = await page.locator('.transfer-dialog-grip').boundingBox();
      const x = grip.x + grip.width / 2, y = grip.y + grip.height / 2;
      const second = secondFinger === 'backdrop' ? { x: 2, y: 20 }
        : { x: x + 20, y: Math.min(y + (secondFinger === 'content' ? 170 : 95), 830) };
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 90, id: 1 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y + 90, id: 1 }, { ...second, id: 2 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      assert.equal(await page.getByRole('dialog').count(), 1, `second finger on ${secondFinger} cancels dismissal`);
      await page.keyboard.press('Escape');
    }
    await open('members');
    await page.getByRole('dialog').evaluate(element => { window.__crossBreakpointPanel = element; });
    await startSwipe(0, 40);
    assert.equal(await page.getByRole('dialog').getAttribute('data-dragging'), '');
    await page.setViewportSize({ width: 641, height: 844 });
    await page.waitForFunction(() => !document.querySelector('.transfer-dialog')?.hasAttribute('data-dragging'));
    assert.equal(await page.getByRole('dialog').evaluate(element => element === window.__crossBreakpointPanel), true);
    assert.equal(await page.getByRole('dialog').evaluate(element => element.style.getPropertyValue('--transfer-dialog-drag')), '');
    assert.equal(await page.locator('.transfer-dialog-grip').isVisible(), false);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    assert.equal(await page.getByRole('dialog').count(), 1);
    await page.keyboard.press('Escape');
    await closed();
    pass('80px边界、横向/向上/取消、多指和跨641断点保留面板，拖拽状态释放');

    await page.setViewportSize({ width: 390, height: 276 });
    const crowded = structuredClone(chatFixture);
    crowded.members.push(...Array.from({ length: 3 }, (_, i) => ({ id: 'long-' + i, name: '很长的成员昵称'.repeat(12), connection: 'connected' })));
    await fixture(page, crowded);
    await open('members');
    const scrolling = await page.getByRole('dialog').evaluate(element => ({ scrollHeight: element.scrollHeight, clientHeight: element.clientHeight }));
    assert.ok(scrolling.scrollHeight > scrolling.clientHeight);
    await page.getByRole('dialog').evaluate(element => {
      window.__panelScrollEnded = false;
      element.addEventListener('scrollend', () => { window.__panelScrollEnded = true; }, { once: true });
    });
    const scrollBox = await page.getByRole('dialog').boundingBox();
    const scrollX = scrollBox.x + scrollBox.width / 2, scrollY = scrollBox.y + Math.min(180, scrollBox.height - 20);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: scrollX, y: scrollY }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: scrollX, y: scrollY - 90 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForFunction(() => document.querySelector('.transfer-dialog')?.scrollTop > 0);
    assert.equal(await page.getByRole('dialog').count(), 1);
    await page.waitForFunction(() => window.__panelScrollEnded);
    await page.getByRole('dialog').evaluate(element => { element.scrollTop = 0; });
    await swipe(0, 81);
    await closed();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open('members');
    assert.equal(await page.getByRole('dialog').evaluate(element => getComputedStyle(element).animationName), 'none');
    assert.equal(await page.getByRole('dialog').evaluate(element => getComputedStyle(element).transitionDuration), '0s');
    await page.keyboard.press('Escape');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.setViewportSize({ width: 390, height: 844 });
    await open('members');
    await page.getByRole('dialog').evaluate(element => element.close());
    await page.waitForFunction(() => !document.querySelector('.transfer-dialog'));
    await closed();
    await page.setViewportSize({ width: 320, height: 844 });
    await open('members');
    await page.getByRole('dialog').evaluate(element => { window.__replacedPanel = element; });
    // Explicit replacement boundary; this programmatic action does not claim a trusted click through a modal.
    await page.evaluate(() => document.querySelector('.transfer-chat-bar [data-action="language"]').click());
    await settle();
    const replacement = await page.evaluate(() => {
      const current = document.querySelector('.transfer-dialog'), active = document.activeElement;
      const old = window.__replacedPanel;
      old.dispatchEvent(new Event('close'));
      old.dispatchEvent(new Event('cancel', { cancelable: true }));
      old.querySelector('.transfer-dialog-grip').dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientY: 500, bubbles: true }));
      return { samePanel: current === document.querySelector('.transfer-dialog'), open: current.open,
        locked: document.documentElement.classList.contains('rs-lock'), focusStable: active === document.activeElement };
    });
    assert.deepEqual(replacement, { samePanel: true, open: true, locked: true, focusStable: true });
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 390, height: 844 });
    await open('members');
    await startSwipe(0, 40);
    assert.equal(await page.getByRole('dialog').getAttribute('data-dragging'), '');
    const cleanup = await page.evaluate(async () => {
      const old = document.querySelector('.transfer-dialog'), grip = old.querySelector('.transfer-dialog-grip');
      window.__retiredPanel = old;
      window.__fixtureCleanup();
      const active = document.activeElement;
      for (const type of ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) grip.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientY: 500, bubbles: true }));
      old.dispatchEvent(new Event('close'));
      old.dispatchEvent(new Event('cancel', { cancelable: true }));
      await new Promise(resolve => requestAnimationFrame(resolve));
      return { children: document.getElementById('transfer-app').childElementCount, locked: document.documentElement.classList.contains('rs-lock'), focusStable: active === document.activeElement };
    });
    assert.deepEqual(cleanup, { children: 0, locked: false, focusStable: true });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await fixture(page, structuredClone(chatFixture));
    await open('members');
    const remounted = await page.evaluate(() => {
      const current = document.querySelector('.transfer-dialog'), active = document.activeElement;
      window.__retiredPanel.dispatchEvent(new Event('close'));
      window.__retiredPanel.dispatchEvent(new Event('cancel', { cancelable: true }));
      return { samePanel: current === document.querySelector('.transfer-dialog'), open: current.open,
        locked: document.documentElement.classList.contains('rs-lock'), focusStable: active === document.activeElement };
    });
    assert.deepEqual(remounted, { samePanel: true, open: true, locked: true, focusStable: true });
    await page.keyboard.press('Escape');
    const enteringCleanup = await page.evaluate(() => {
      document.querySelector('.transfer-chat-bar [data-action="members"]').click();
      const old = document.querySelector('.transfer-dialog');
      const entering = old.getAnimations().some(animation => animation.playState === 'running');
      window.__fixtureCleanup();
      return { entering, children: document.getElementById('transfer-app').childElementCount,
        locked: document.documentElement.classList.contains('rs-lock'), animations: old.getAnimations().length };
    });
    assert.deepEqual(enteringCleanup, { entering: true, children: 0, locked: false, animations: 0 });
    assert.deepEqual(errors, []);
    panels.cleanup = { cleanup, replacement, remounted, enteringCleanup };
    pass('短视口成员滚动、reduced-motion、原生close与卸载后晚事件保持清理完成');
  } finally {
    await context.close();
  }
}
