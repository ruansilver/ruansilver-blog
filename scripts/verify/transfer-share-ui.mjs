import { readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function verifyTransferShare({ browser, baseUrl, fixture, chatFixture, output, report, pass }) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const errors = [];
  await context.route('**/api/transfer/translation', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ revision: 0, available: false }),
  }));
  await context.addInitScript(() => {
    document.addEventListener('click', event => {
      if (event.target instanceof Element && event.target.closest('[data-action="share"]')) {
        window.__shareTrustedClick = event.isTrusted;
      }
    }, true);
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  page.on('pageerror', error => errors.push(error.message));
  const link = baseUrl + '/transfer/?room=000000';
  const chat = { ...structuredClone(chatFixture), messages: Array.from({ length: 35 }, (_, index) => ({
    id: 'share-reading-' + index, senderId: 'peer-02', senderName: '访客-02',
    text: '分享过程中保留这条消息与阅读位置 ' + index, displayedAtMs: 1_790_000_000_000 + index * 1000,
  })) };
  report.share = { layer: 'trusted browser click with controlled Web Share and clipboard capabilities',
    nativeSystemUi: 'real Android/iOS share panels and soft keyboards remain S019', cases: [], screenshots: [], accessibility: [] };

  async function mount({ width = 390, height = 844, share = 'success', copy = 'success', roomCode = '000000' } = {}) {
    await page.setViewportSize({ width, height });
    await fixture(page, { ...structuredClone(chat), roomCode });
    await page.evaluate(({ share, copy }) => {
      window.__shareMock = { share, copy, calls: [], copies: [], resolve: null, reject: null };
      window.__shareTrustedClick = false;
      const mock = window.__shareMock;
      const nativeShare = data => {
        mock.calls.push({ data, trusted: window.__shareTrustedClick, active: navigator.userActivation.isActive });
        if (share === 'throw') throw new DOMException('blocked synchronously', 'NotAllowedError');
        if (share === 'pending') return new Promise((resolve, reject) => { mock.resolve = resolve; mock.reject = reject; });
        if (share === 'cancel') return Promise.reject(new DOMException('cancelled', 'AbortError'));
        if (share === 'reject') return Promise.reject(new DOMException('blocked', 'NotAllowedError'));
        return Promise.resolve();
      };
      Object.defineProperty(navigator, 'share', { configurable: true, value: share === 'missing' ? undefined : nativeShare });
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: copy === 'missing' ? undefined : {
        writeText(text) {
          mock.copies.push({ text, trusted: window.__shareTrustedClick, active: navigator.userActivation.isActive });
          if (copy === 'pending') return new Promise((resolve, reject) => { mock.resolve = resolve; mock.reject = reject; });
          if (copy === 'reject') return Promise.reject(new DOMException('clipboard denied', 'NotAllowedError'));
          return Promise.resolve();
        },
      } });
    }, { share, copy });
  }
  async function shareButton() {
    if (page.viewportSize().width <= 640) {
      await page.getByRole('button', { name: '更多', exact: true }).click();
      return page.getByRole('dialog', { name: '更多操作' }).getByRole('button', { name: '分享', exact: true });
    }
    return page.getByRole('button', { name: '分享房间', exact: true });
  }
  async function start() {
    const button = await shareButton();
    await button.tap();
    return button;
  }
  async function calls() {
    return page.evaluate(() => ({ calls: window.__shareMock.calls, copies: window.__shareMock.copies }));
  }
  async function settle(kind) {
    await page.evaluate(async kind => {
      const mock = window.__shareMock;
      if (kind === 'resolve') mock.resolve();
      else mock.reject(new DOMException('late refusal', 'NotAllowedError'));
      await Promise.resolve();
      await Promise.resolve();
    }, kind);
  }
  async function noFeedback() {
    assert.equal(await page.locator('[data-share-fallback]').count(), 0);
    assert.ok((await page.locator('[data-action-feedback]').allTextContents()).every(text => text === ''));
  }

  try {
    await page.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.getElementById('transfer-app')?.dataset.controllerReady === 'true');
    for (const width of [320, 390, 640]) {
      await mount({ width, share: 'pending' });
      const button = page.getByRole('button', { name: '分享房间', exact: true });
      const markup = await button.innerHTML();
      await button.tap();
      assert.equal(await button.isDisabled(), true);
      assert.deepEqual(await calls(), { calls: [{ data: { title: 'Transfer 房间 000000', url: link }, trusted: true, active: true }], copies: [] });
      await settle('resolve');
      assert.equal(await button.isEnabled(), true);
      assert.equal(await button.innerHTML(), markup);
      assert.equal(await page.locator('dialog').count(), 0);
      await noFeedback();
      report.share.cases.push({ width, mode: 'header-native-success', ...(await calls()) });
    }
    for (const width of [320, 390, 640]) {
      await mount({ width });
      const button = await start();
      await page.waitForFunction(() => !document.querySelector('dialog [data-action="share"]')?.disabled);
      const result = await calls();
      assert.deepEqual(result, { calls: [{ data: { title: 'Transfer 房间 000000', url: link }, trusted: true, active: true }], copies: [] });
      assert.equal(await button.textContent(), '分享');
      assert.equal(await button.getAttribute('aria-busy'), null);
      assert.equal(await page.getByRole('dialog', { name: '更多操作' }).isVisible(), true);
      await noFeedback();
      report.share.cases.push({ width, mode: 'native-success', ...result });
    }
    for (const [width, height] of [[641, 844], [844, 390], [1280, 800]]) {
      await mount({ width, height });
      const button = await start();
      const feedback = page.locator('.transfer-chat [data-action-feedback]');
      await feedback.waitFor({ state: 'visible' });
      assert.equal(await feedback.textContent(), '房间链接已复制');
      const result = await calls();
      assert.equal(result.calls.length, 0);
      assert.equal(result.copies.length, 1);
      assert.equal(result.copies[0].text, link);
      assert.equal(result.copies[0].trusted, true);
      assert.equal(await button.getAttribute('aria-label'), '分享房间');
      assert.equal(await button.locator('svg').count(), 1);
      report.share.cases.push({ width, height, mode: 'desktop-copy', ...result });
    }
    pass('分享按640/641px断点选择系统能力，320/390/640可信点击内带六位前导零URL，触屏平板与844横屏复制链接');

    await mount({ share: 'cancel' });
    const cancelled = await start();
    await page.waitForFunction(() => !document.querySelector('dialog [data-action="share"]')?.disabled);
    assert.equal((await calls()).copies.length, 0);
    assert.equal(await cancelled.textContent(), '分享');
    assert.equal(await page.getByRole('dialog', { name: '更多操作' }).isVisible(), true);
    await noFeedback();
    for (const share of ['reject', 'throw', 'missing']) {
      await mount({ share });
      await start();
      const feedback = page.getByRole('dialog', { name: '更多操作' }).locator('[data-action-feedback]');
      assert.equal(await feedback.count(), 1, 'mobile copy feedback belongs to the active dialog');
      await feedback.waitFor({ state: 'visible' });
      assert.equal(await feedback.textContent(), '房间链接已复制');
      assert.equal(await feedback.getAttribute('role'), 'status');
      assert.equal(await feedback.getAttribute('aria-live'), 'polite');
      const { nodes } = await cdp.send('Accessibility.getFullAXTree');
      const matches = nodes.filter(node => node.role?.value === 'StaticText' && node.name?.value === '房间链接已复制');
      const textNode = matches.find(node => !node.ignored);
      assert.ok(textNode, 'copy feedback is available in the accessibility tree: ' + JSON.stringify(matches));
      const nodesById = new Map(nodes.map(node => [node.nodeId, node]));
      let status = nodesById.get(textNode.parentId);
      while (status && status.role?.value !== 'status') status = nodesById.get(status.parentId);
      assert.ok(status && !status.ignored, 'copy feedback has an accessible status ancestor');
      assert.equal(status.properties?.find(property => property.name === 'live')?.value.value, 'polite');
      report.share.accessibility.push({ mode: share, text: textNode.name.value, ignored: textNode.ignored,
        statusRole: status.role.value, live: status.properties.find(property => property.name === 'live').value.value });
      if (share === 'missing') {
        const path = join(output, 'share-copy-success-390.png');
        await page.screenshot({ path, animations: 'disabled' });
        report.share.screenshots.push({ path, width: 390, height: 844, kind: 'copy-success' });
        report.screenshots.push({ path, kind: 'share-copy-success-capability-fixture', viewport: { width: 390, height: 844 } });
      }
      const result = await calls();
      assert.equal(result.calls.length, share === 'missing' ? 0 : 1);
      assert.deepEqual(result.copies.map(({ text }) => text), [link]);
      report.share.cases.push({ mode: share, ...result });
    }
    pass('系统分享AbortError安静取消且零复制，拒绝/同步抛错/缺能力各回退一次复制，成功提示在当前面板可见且AX状态polite');

    for (const [width, height, theme, copy] of [
      [320, 844, 'dark', 'reject'], [390, 844, 'light', 'missing'],
      [1280, 800, 'dark', 'reject'], [844, 390, 'light', 'missing'],
    ]) {
      await mount({ width, height, share: 'reject', copy });
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      await page.getByLabel('输入消息', { exact: true }).fill('分享回退时保留输入草稿');
      await page.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'share-draft.txt', mimeType: 'text/plain', buffer: Buffer.from('metadata') });
      const before = await page.locator('[data-message-stream]').evaluate(stream => { stream.scrollTop = 100; stream.dispatchEvent(new Event('scroll')); return stream.scrollTop; });
      const trigger = width <= 640 ? page.getByRole('button', { name: '更多', exact: true }) : page.getByRole('button', { name: '分享房间', exact: true });
      await start();
      const dialog = width <= 640 ? page.getByRole('dialog', { name: '更多操作' }) : page.getByRole('dialog', { name: '分享房间', exact: true });
      const input = dialog.getByLabel('分享链接', { exact: true });
      await input.waitFor({ state: 'visible' });
      assert.equal(await input.inputValue(), link);
      assert.equal(await input.getAttribute('readonly'), '');
      assert.equal(await input.evaluate(element => element === document.activeElement && element.selectionStart === 0 && element.selectionEnd === element.value.length), true);
      assert.match(await dialog.locator('[data-share-fallback] [role="status"]').textContent(), /复制失败/);
      assert.equal(await page.getByLabel('输入消息', { exact: true }).inputValue(), '分享回退时保留输入草稿');
      assert.equal(await page.locator('[data-pending-files] li').count(), 1);
      assert.equal(await page.locator('[data-message-stream]').evaluate(stream => stream.scrollTop), before);
      assert.equal(await page.locator('html').evaluate(element => element.classList.contains('rs-lock')), true);
      const controls = dialog.locator('button, input').filter({ visible: true });
      await controls.last().focus();
      await page.keyboard.press('Tab');
      assert.equal(await controls.first().evaluate(element => element === document.activeElement), true);
      await page.keyboard.press('Shift+Tab');
      assert.equal(await controls.last().evaluate(element => element === document.activeElement), true);
      await dialog.evaluate(async element => { await Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {}))); });
      const bounds = await dialog.evaluate(element => element.getBoundingClientRect().toJSON());
      assert.ok(bounds.left >= 0 && bounds.right <= width + 1 && bounds.top >= 0 && bounds.bottom <= height + 1, JSON.stringify(bounds));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      const path = join(output, `share-fallback-${width}-${theme}.png`);
      await page.screenshot({ path, animations: 'disabled' });
      report.share.screenshots.push({ path, width, height, theme, bounds });
      report.screenshots.push({ path, kind: 'share-fallback-capability-fixture', viewport: { width, height } });
      if (width <= 640) await page.keyboard.press('Escape');
      else await dialog.getByRole('button', { name: '关闭分享面板', exact: true }).click();
      assert.equal(await dialog.count(), 0);
      assert.equal(await page.locator('html').evaluate(element => element.classList.contains('rs-lock')), false);
      assert.equal(await trigger.evaluate(element => element === document.activeElement), true);
    }
    pass('手机与桌面剪贴板拒绝/缺失均可手选同源链接，320/390亮暗与横屏无溢出，焦点循环/关闭还原并保留文字附件及阅读位置');

    await mount({ share: 'pending' });
    const busy = await start();
    assert.equal(await busy.isDisabled(), true);
    assert.equal(await busy.getAttribute('aria-busy'), 'true');
    const bounds = await busy.boundingBox();
    await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    assert.equal((await calls()).calls.length, 1);
    await settle('resolve');
    assert.equal(await busy.isEnabled(), true);
    assert.equal(await busy.getAttribute('aria-busy'), null);
    pass('系统分享待决时同一按钮禁用并防重复打开，结算后解除busy且按钮名称稳定');

    for (const mode of ['native-close', 'native-replace', 'copy-close', 'copy-replace', 'copy-close-success', 'desktop-replace', 'desktop-replace-success']) {
      const desktop = mode.startsWith('desktop');
      const native = mode.startsWith('native');
      const replace = mode.includes('replace');
      await mount({ width: desktop ? 1280 : 390, share: native ? 'pending' : 'missing', copy: native ? 'success' : 'pending' });
      const button = await start();
      if (!desktop) await page.keyboard.press('Escape');
      if (replace) await page.getByRole('button', { name: '成员，3/6', exact: true }).click();
      await settle(mode.endsWith('success') ? 'resolve' : 'reject');
      await noFeedback();
      assert.equal((await calls()).copies.length, native ? 0 : 1);
      if (replace) assert.equal(await page.getByRole('dialog', { name: '成员', exact: true }).isVisible(), true);
      else assert.equal(await page.locator('dialog').count(), 0);
      if (desktop) { assert.equal(await button.isEnabled(), true); assert.equal(await button.getAttribute('aria-busy'), null); }
      report.share.cases.push({ mode, ...(await calls()) });
    }
    pass('系统分享和复制的旧面板关闭/切换后丢弃晚拒绝及成功，桌面旧分享结果不覆盖成员面板且解除存活按钮busy');

    for (const mode of ['exit', 'room-replace', 'unmount-native', 'unmount-copy']) {
      const copying = mode === 'unmount-copy';
      await mount({ share: copying ? 'missing' : 'pending', copy: copying ? 'pending' : 'success' });
      await start();
      if (mode === 'exit') {
        await page.getByRole('dialog', { name: '更多操作' }).getByRole('button', { name: '退出房间', exact: true }).click();
      } else if (mode === 'room-replace') {
        await fixture(page, { ...structuredClone(chat), roomCode: '000009' });
      } else {
        await page.evaluate(() => window.__fixtureCleanup());
      }
      await settle(copying ? 'resolve' : 'reject');
      assert.equal(await page.locator('[data-share-fallback]').count(), 0);
      assert.equal((await calls()).copies.length, copying ? 1 : 0);
      assert.equal(await page.locator('dialog').count(), 0);
      assert.equal(await page.locator('html').evaluate(element => element.classList.contains('rs-lock')), false);
      if (mode === 'exit') assert.equal(await page.locator('#transfer-app').getAttribute('data-screen'), 'lobby');
      if (mode === 'room-replace') {
        assert.equal(await readTransferRoomCode(page), '000009');
        assert.equal(await page.locator('[data-action-feedback]').textContent(), '');
      }
      report.share.cases.push({ mode, ...(await calls()) });
    }
    assert.deepEqual(errors, []);
    pass('离房、切换房间与卸载后的分享/复制晚结果保持新页面与房间，清理面板和rs-lock且零页面异常');
  } finally {
    await cdp.detach();
    await context.close();
  }
}
