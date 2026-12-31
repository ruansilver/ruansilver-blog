import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function verifyTransferComposer({ browser, baseUrl, fixture, chatFixture, output, report, pass }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1100 } });
  const errors = [];
  await context.route('**/api/transfer/translation', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ revision: 0, available: false }),
  }));
  await context.addInitScript(() => {
    window.__composerObservers = new Set();
    const NativeResizeObserver = window.ResizeObserver;
    window.ResizeObserver = class extends NativeResizeObserver {
      observe(element, options) {
        if (element.matches('textarea')) window.__composerObservers.add(this);
        super.observe(element, options);
      }
      disconnect() { window.__composerObservers.delete(this); super.disconnect(); }
    };
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.getElementById('transfer-app')?.dataset.controllerReady === 'true');
    await fixture(page, structuredClone(chatFixture));
    await page.evaluate(() => document.fonts.ready);
    const input = page.getByLabel('输入消息', { exact: true });
    const send = page.getByRole('button', { name: '发送', exact: true });
    await send.evaluate(button => { window.__composerSend = button; });
    for (const value of ['', ' \n\t', '```js\n\n```']) {
      await input.fill(value);
      assert.equal(await send.count(), 1);
      assert.equal(await send.isDisabled(), true);
    }
    await input.fill('草稿');
    assert.equal(await send.isEnabled(), true);
    assert.equal(await send.evaluate(button => button === window.__composerSend), true);
    const composition = await input.evaluate(element => {
      const press = options => {
        const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options });
        element.dispatchEvent(event);
        return event.defaultPrevented;
      };
      document.querySelector('[data-compose-notice]').textContent = '';
      const results = [press({ isComposing: true }), press({ keyCode: 229 })];
      element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      results.push(press({}));
      element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      results.push(press({ keyCode: 229 }));
      return { prevented: results, notice: document.querySelector('[data-compose-notice]').textContent };
    });
    assert.deepEqual(composition, { prevented: [false, false, false, false], notice: '' });
    await input.press('Enter');
    assert.match(await page.locator('[data-compose-notice]').textContent(), /暂时无法发送/);
    async function verifyEnter(target, pointer) {
      await target.waitForFunction(pointer => matchMedia(`(pointer: ${pointer})`).matches, pointer);
      const draft = target.getByLabel('输入消息', { exact: true });
      await draft.fill('第一行');
      await draft.press('Shift+Enter');
      assert.equal(await draft.inputValue(), '第一行\n');
      await draft.fill('第一行');
      await target.locator('[data-compose-notice]').evaluate(node => { node.textContent = ''; });
      await draft.press('Enter');
      assert.equal(await draft.inputValue(), pointer === 'fine' ? '第一行' : '第一行\n');
      assert.equal(await target.locator('[data-compose-notice]').textContent(), pointer === 'fine' ? '暂时无法发送，请稍后重试' : '');
    }
    const cdp = await context.newCDPSession(page);
    await verifyEnter(page, 'fine');
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await verifyEnter(page, 'coarse');
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    // Chrome restores its original pointer when touch emulation ends. Start a
    // separate no-pointer browser and verify its actual media queries as well.
    const noPointer = await browser.browserType().launch({ channel: 'chrome',
      args: ['--blink-settings=primaryPointerType=1,availablePointerTypes=1', '--no-proxy-server'] });
    try {
      const other = await noPointer.newPage();
      other.on('pageerror', error => errors.push(error.message));
      await other.route('**/api/transfer/translation', route => route.fulfill({ json: { revision: 0, available: false } }));
      await other.goto(baseUrl + '/transfer/');
      await fixture(other, structuredClone(chatFixture));
      const touch = await other.context().newCDPSession(other);
      await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true });
      await verifyEnter(other, 'coarse');
      await touch.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      await verifyEnter(other, 'none');
    } finally {
      await noPointer.close();
    }
    pass('常驻发送按有效内容禁用，动态fine/coarse/none、Shift+Enter和IME组合/结束键保持草稿');

    await input.fill('附件取消时保留文字');
    const source = { name: 'same-image.png', mimeType: 'image/png', buffer: Buffer.from('reference-only') };
    const attach = page.getByRole('button', { name: '添加附件', exact: true });
    const historySnapshot = () => page.evaluate(() => ({ length: history.length, state: history.state, key: navigation.currentEntry.key }));
    const before = await historySnapshot();
    assert.equal(await attach.getAttribute('aria-haspopup'), null);
    for (const key of [null, 'Enter', 'Space']) {
      const choosing = page.waitForEvent('filechooser');
      if (key) await attach.press(key);
      else await attach.click();
      const chooser = await choosing;
      assert.equal(await chooser.element().getAttribute('data-file-input'), 'file');
      assert.equal(chooser.isMultiple(), true);
      assert.equal(await page.locator('dialog, html.rs-lock').count(), 0);
      assert.deepEqual(await historySnapshot(), before);
      await chooser.setFiles(key ? [] : [source, source]);
      assert.equal(await page.locator('[data-pending-files] li').count(), 2);
    }
    for (const remaining of [1, 0]) {
      await page.locator('[data-remove-file]').first().click();
      assert.equal(await page.locator('[data-pending-files] li').count(), remaining);
    }
    assert.equal(await input.inputValue(), '附件取消时保留文字');
    pass('桌面鼠标、Enter 与空格直达多选，取消和逐项移除保留草稿，未开弹层或改写历史');

    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await page.locator('[data-action="attach"][aria-haspopup="dialog"]').waitFor();
    // A physical mouse can still be used on a touch-first machine.
    const direct = page.waitForEvent('filechooser');
    await attach.click();
    await (await direct).setFiles([]);
    assert.equal(await attach.getAttribute('aria-haspopup'), null);
    assert.deepEqual(await historySnapshot(), before);
    for (const entry of [
      { name: '文件', kind: 'file', multiple: true, accept: null, capture: null },
      { name: '相册', kind: 'album', multiple: true, accept: 'image/*', capture: null },
      { name: '拍照', kind: 'camera', multiple: false, accept: 'image/*', capture: 'environment' },
    ]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const { x, y, width, height } = await attach.boundingBox();
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x + width / 2, y: y + height / 2 }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.locator('dialog.transfer-attachment-dialog').waitFor();
        assert.equal(await attach.getAttribute('aria-haspopup'), 'dialog');
        const dialog = page.getByRole('dialog', { name: '添加附件', exact: true });
        assert.equal(await dialog.isVisible(), true);
        assert.equal(await page.evaluate(() => document.documentElement.classList.contains('rs-lock')), true);
        const chooserPromise = page.waitForEvent('filechooser');
        await dialog.getByRole('button', { name: entry.name, exact: true }).click();
        const chooser = await chooserPromise;
        assert.equal(chooser.isMultiple(), entry.multiple);
        assert.equal(await chooser.element().getAttribute('data-file-input'), entry.kind);
        assert.equal(await chooser.element().getAttribute('accept'), entry.accept);
        assert.equal(await chooser.element().getAttribute('capture'), entry.capture);
        assert.equal(await dialog.count(), 0);
        assert.equal(await page.evaluate(() => document.documentElement.classList.contains('rs-lock')), false);
        assert.equal(await page.getByRole('button', { name: '添加附件', exact: true }).evaluate(button => button === document.activeElement), true);
        await chooser.setFiles(source);
        assert.equal(await chooser.element().inputValue(), '');
      }
      const count = await page.locator('[data-pending-files] li').count();
      await attach.press('Enter');
      const chooserPromise = page.waitForEvent('filechooser');
      await page.getByRole('dialog', { name: '添加附件', exact: true }).getByRole('button', { name: entry.name, exact: true }).click();
      await (await chooserPromise).setFiles([]);
      assert.equal(await page.locator('[data-pending-files] li').count(), count);
      assert.equal(await input.inputValue(), '附件取消时保留文字');
    }
    assert.equal(await page.locator('[data-pending-files] li').count(), 6);
    await input.fill('```\n\n```');
    assert.equal(await send.isEnabled(), true);
    await send.click();
    assert.equal(await page.locator('[data-pending-files] li').count(), 6);
    assert.equal(await input.inputValue(), '```\n\n```');
    assert.match(await page.locator('[data-compose-notice]').textContent(), /正在确认文件传输能力/);
    await attach.press('Enter');
    const dialog = page.getByRole('dialog', { name: '添加附件', exact: true });
    await dialog.getByRole('button', { name: '拍照', exact: true }).focus();
    await page.keyboard.press('Tab');
    assert.equal(await dialog.getByRole('button', { name: '关闭附件面板', exact: true }).evaluate(button => button === document.activeElement), true, await page.evaluate(() => document.activeElement.outerHTML.slice(0, 400)));
    await page.keyboard.press('Shift+Tab');
    assert.equal(await dialog.getByRole('button', { name: '拍照', exact: true }).evaluate(button => button === document.activeElement), true);
    await page.keyboard.press('Escape');
    assert.equal(await dialog.count(), 0);
    pass('三附件入口的可信点击/filechooser意图、取消、重复选择、统一草稿与共用dialog焦点陷阱');

    report.composer = { composition, layouts: [], chooser: 'browser filechooser intent and setFiles; native camera/album selection belongs to S019' };
    await fixture(page, structuredClone(chatFixture));
    for (const [width, height, rows] of [[1280, 1100, 8], [390, 1000, 5], [320, 844, 5], [844, 390, 1], [780, 276, 1]]) {
      await page.setViewportSize({ width, height });
      await input.fill('一行\n'.repeat(15));
      const size = await input.evaluate(element => {
        const style = getComputedStyle(element), rect = element.getBoundingClientRect();
        return { height: rect.height, lineHeight: parseFloat(style.lineHeight), padding: parseFloat(style.paddingTop) + parseFloat(style.paddingBottom),
          fontSize: parseFloat(style.fontSize), overflowY: style.overflowY, scrollHeight: element.scrollHeight };
      });
      const expected = rows * size.lineHeight + size.padding;
      assert.ok(Math.abs(size.height - expected) < 1, JSON.stringify({ width, height, rows, size, expected }));
      assert.equal(size.overflowY, 'auto');
      if (width <= 640) assert.equal(size.fontSize, 16);
      await input.fill('一行');
      assert.equal(await input.evaluate(element => element.getBoundingClientRect().height), 44);
      await input.fill('窄屏自动换行 '.repeat(100));
      const before = await input.inputValue();
      if (height === 276) {
        await page.getByLabel('选择文件', { exact: true }).setInputFiles(source);
        await page.locator('[data-compose-notice]').evaluate(element => { element.textContent = '草稿与提示保留'; });
        const available = await page.evaluate(() => ({ context: document.querySelector('.transfer-compose-context').clientHeight,
          timeline: document.querySelector('.transfer-timeline').clientHeight }));
        assert.ok(available.context > 0 && available.timeline >= 48, JSON.stringify(available));
      }
      await attach.press('Enter');
      await dialog.evaluate(async element => { await Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {}))); });
      const bounds = await dialog.evaluate(element => element.getBoundingClientRect().toJSON());
      assert.ok(bounds.top >= 0 && bounds.bottom <= height + 1 && bounds.left >= 0 && bounds.right <= width + 1, JSON.stringify(bounds));
      if (width <= 640) assert.equal(bounds.width, width);
      const shot = join(output, `transfer-composer-${width}-${height}.png`);
      await page.screenshot({ path: shot, animations: 'disabled' });
      report.screenshots.push({ path: shot, kind: 'composer-and-attachment-panel', viewport: { width, height } });
      await page.keyboard.press('Escape');
      assert.equal(await input.inputValue(), before);
      report.composer.layouts.push({ viewport: { width, height }, rows, textarea: size, dialog: bounds });
    }
    await page.setViewportSize({ width: 1280, height: 1100 });
    await input.fill('font\n'.repeat(12));
    await input.evaluate(element => { element.style.lineHeight = '30px'; document.fonts.dispatchEvent(new Event('loadingdone')); });
    await page.waitForFunction(() => document.querySelector('textarea').getBoundingClientRect().height === 258);
    await input.fill('wrap '.repeat(40));
    const wide = await input.evaluate(element => element.getBoundingClientRect().height);
    await input.evaluate(element => { element.style.maxWidth = '160px'; });
    await page.waitForFunction(wide => document.querySelector('textarea').getBoundingClientRect().height > wide, wide);
    assert.equal(await page.evaluate(() => window.__composerObservers.size), 1);
    await attach.press('Enter');
    await page.evaluate(() => {
      window.__staleInput = document.querySelector('textarea');
      window.__staleFile = document.querySelector('[data-file-input="album"]');
      document.fonts.dispatchEvent(new Event('loadingdone'));
      window.__fixtureCleanup();
      document.fonts.dispatchEvent(new Event('loadingdone'));
      window.__staleInput.dispatchEvent(new Event('input', { bubbles: true }));
      window.__staleFile.dispatchEvent(new Event('change', { bubbles: true }));
      window.dispatchEvent(new Event('resize'));
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => window.__composerObservers.size), 0);
    assert.equal(await page.locator('#transfer-app').innerHTML(), '');
    assert.equal(await page.locator('#transfer-app').getAttribute('style'), '');
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('rs-lock')), false);
    assert.deepEqual(errors, []);
    pass('桌面8行/手机5行/短横屏1行，字体和宽度重算，附件面板与observer/晚回调清理');
  } finally {
    await context.close();
  }
}
