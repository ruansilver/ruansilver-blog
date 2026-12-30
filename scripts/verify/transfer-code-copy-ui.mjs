import assert from 'node:assert/strict';
import { join } from 'node:path';
import { exitTransferRoom } from './transfer-room-controls.mjs';

export async function verifyTransferCodeCopy({ browser, baseUrl, fixture, chatFixture, output, report, pass }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const errors = [];
  await context.route('**/api/transfer/translation', route => route.fulfill({ contentType: 'application/json', body: '{"revision":0,"available":false}' }));
  await context.addInitScript(() => {
    document.addEventListener('click', event => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-action="copy-message-code"]')) return;
      window.__copyClick = { trusted: event.isTrusted, active: navigator.userActivation.isActive };
    }, true);
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  const original = 'const 名 = "原文🌏<&>";\n';
  const translated = 'const name = "translated🌏<&>";\n';
  const message = (id, text, senderId = 'peer-02') => ({ id, text, senderId, senderName: '访客', displayedAtMs: 1_790_000_000_000 });
  const state = { ...structuredClone(chatFixture), messages: [
    ...Array.from({ length: 20 }, (_, index) => message('copy-before-' + index, '保留阅读和原生选区 ' + index)),
    { ...message('copy-main', '```js\n' + original + '```\n\n```py\n原文末尾'),
      translation: { state: 'translated', text: '```js\n' + translated + '```\n\n```py\nprint("end")' } },
    message('copy-own', '```json\n{"own":true}\n```', 'self-01'),
    { ...message('copy-mixed', '~~~sh\necho mixed\n~~~'), file: structuredClone(chatFixture.messages[1].file) },
    { ...message('copy-file', undefined), file: structuredClone(chatFixture.messages[1].file) },
    { ...message('copy-system', undefined), system: 'joined' },
    ...Array.from({ length: 25 }, (_, index) => message('copy-after-' + index, '复制后继续保留正文 ' + index)),
  ] };
  const mainButtons = () => page.locator('[data-message-id="copy-main"] > .transfer-message-text .transfer-code-copy');
  report.codeCopy = { boundary: 'Linux Chrome native text clipboard and trusted clicks, controlled capability/failure/race branches, touch viewport simulation',
    native: [], controlled: [], timing: {}, screenshots: [] };

  async function mount(mode = 'success', legacy = 'native') {
    await fixture(page, structuredClone(state));
    await page.evaluate(({ mode, legacy }) => {
      window.__nativeCopyClipboard ??= navigator.clipboard;
      window.__nativeCopyCommand ??= document.execCommand.bind(document);
      const control = window.__copyControl = { calls: [], pending: [], legacy: [], mode };
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: mode === 'missing' ? undefined : {
        writeText(text) {
          control.calls.push({ text, ...window.__copyClick, insideClick: window.event?.type === 'click' && window.event.eventPhase !== 0 });
          if (mode === 'pending') return new Promise((resolve, reject) => control.pending.push({ resolve, reject }));
          if (mode === 'throw') throw new DOMException('controlled synchronous refusal', 'NotAllowedError');
          if (mode === 'reject') return Promise.reject(new DOMException('controlled refusal', 'NotAllowedError'));
          if (mode === 'native') return window.__nativeCopyClipboard.writeText(text);
          return Promise.resolve();
        },
      } });
      document.execCommand = command => {
        control.legacy.push({ command, focused: document.activeElement?.hasAttribute('data-code-copy-field'), text: document.activeElement?.value });
        if (legacy === 'throw') throw new Error('controlled legacy failure');
        if (legacy === 'false') return false;
        return window.__nativeCopyCommand(command);
      };
      document.querySelector('[data-translation-original]').open = true;
      const row = document.querySelector('[data-message-id="copy-main"]');
      const stream = document.querySelector('[data-message-stream]');
      stream.scrollTop += row.getBoundingClientRect().top - stream.getBoundingClientRect().top - 40;
    }, { mode, legacy });
    await mainButtons().first().scrollIntoViewIfNeeded();
  }
  async function result(button, expected = 'success') {
    await page.waitForFunction(({ selector, expected }) => document.querySelector(selector)?.dataset.copyResult === expected,
      { selector: await button.evaluate(node => { node.dataset.copyTestTarget = 'current'; return '[data-copy-test-target="current"]'; }), expected });
  }
  async function settle(index, reject = false) {
    await page.evaluate(({ index, reject }) => {
      const item = window.__copyControl.pending[index];
      if (reject) item.reject(new DOMException('late refusal', 'NotAllowedError')); else item.resolve();
    }, { index, reject });
  }
  async function unchanged() {
    assert.equal(await page.locator('[data-code-copy-status]').textContent(), '');
    assert.equal(await page.locator('[data-copy-result]').count(), 0);
    assert.equal(await page.evaluate(() => window.__copyControl.legacy.length), 0);
  }

  try {
    await page.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.getElementById('transfer-app')?.dataset.controllerReady === 'true');
    await mount('native');
    const targets = [
      [mainButtons().nth(0), translated], [mainButtons().nth(1), 'print("end")'],
      [page.locator('[data-translation-original] .transfer-code-copy').nth(0), original],
      [page.locator('[data-translation-original] .transfer-code-copy').nth(1), '原文末尾'],
      [page.locator('[data-message-id="copy-own"] .transfer-code-copy'), '{"own":true}\n'],
      [page.locator('[data-message-id="copy-mixed"] .transfer-code-copy'), 'echo mixed\n'],
    ];
    for (const [button, text] of targets) {
      await button.click(); await result(button);
      const actual = await page.evaluate(() => window.__nativeCopyClipboard.readText());
      assert.equal(actual, text); report.codeCopy.native.push({ expected: text, actual });
      await button.evaluate(node => node.removeAttribute('data-copy-test-target'));
    }
    assert.equal(await page.locator('[data-message-id="copy-file"] .transfer-code-copy,[data-message-id="copy-system"] .transfer-code-copy').count(), 0);
    const calls = await page.evaluate(() => window.__copyControl.calls);
    assert.ok(calls.every(call => call.trusted && call.active && call.insideClick));
    assert.equal(await page.evaluate(() => window.__copyControl.legacy.length), 0);
    report.codeCopy.trustedCalls = calls;
    pass('code copy uses native clipboard in trusted clicks with exact translated/original/own/mixed and multiple-block sources');

    await mount();
    const button = mainButtons().first();
    await button.locator('.transfer-copy-tooltip').evaluate(node => node.dataset.timing = 'tooltip');
    await page.mouse.move(0, 0);
    await button.evaluate(node => node.addEventListener('pointerenter', () => { window.__copyHoverAt = performance.now(); }, { once: true }));
    await button.hover();
    await page.waitForFunction(() => performance.now() - window.__copyHoverAt >= 250);
    assert.equal(await button.locator('.transfer-copy-tooltip').evaluate(node => getComputedStyle(node).visibility), 'hidden');
    // CSS transitions start on the document timeline, before pointerenter may
    // be delivered. Measure against that clock rather than event dispatch lag.
    report.codeCopy.timing.tooltipTransition = await button.locator('.transfer-copy-tooltip').evaluate(node => {
      const transition = node.getAnimations().find(animation => animation.transitionProperty === 'visibility');
      return { startTime: transition?.startTime, delay: transition?.effect.getTiming().delay };
    });
    assert.equal(report.codeCopy.timing.tooltipTransition.delay, 400);
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-timing="tooltip"]')).visibility === 'visible');
    // Convert both DOM timestamps to integral microseconds before subtraction:
    // 3005.7 - 2605.7000000000003 would otherwise fail the 400 ms boundary.
    const visibleAtMs = await page.evaluate(() => document.timeline.currentTime);
    const { startTime } = report.codeCopy.timing.tooltipTransition;
    report.codeCopy.timing.tooltipMs = (Math.round(visibleAtMs * 1000) - Math.round(startTime * 1000)) / 1000;
    assert.ok(report.codeCopy.timing.tooltipMs >= 400);
    await button.focus();
    await page.keyboard.press('Tab');
    assert.equal(await button.evaluate(node => document.activeElement === node.closest('.transfer-code').querySelector('pre')), true);
    await page.keyboard.press('Shift+Tab');
    assert.equal(await button.evaluate(node => document.activeElement === node && getComputedStyle(node).outlineStyle !== 'none'), true);
    await page.keyboard.press('Enter'); await result(button);
    await page.evaluate(() => { window.__copyFeedbackAt = performance.now(); });
    await page.waitForFunction(() => !document.querySelector('[data-copy-test-target="current"]')?.hasAttribute('data-copy-result'));
    report.codeCopy.timing.feedbackMs = await page.evaluate(() => performance.now() - window.__copyFeedbackAt);
    assert.ok(report.codeCopy.timing.feedbackMs >= 1350 && report.codeCopy.timing.feedbackMs < 2400);
    assert.equal(await page.locator('[data-code-copy-status]').textContent(), '');
    await button.click(); await result(button);
    await page.evaluate(() => { window.__firstCopyAt = performance.now(); });
    await page.waitForFunction(() => performance.now() - window.__firstCopyAt >= 1000);
    await button.click(); await result(button);
    await page.evaluate(() => { window.__secondCopyAt = performance.now(); });
    await page.waitForFunction(() => performance.now() - window.__secondCopyAt >= 700);
    assert.equal(await button.getAttribute('data-copy-result'), 'success');
    await page.waitForFunction(() => !document.querySelector('[data-copy-test-target="current"]')?.hasAttribute('data-copy-result'));
    report.codeCopy.timing.repeatedFeedbackMs = await page.evaluate(() => performance.now() - window.__secondCopyAt);
    assert.ok(report.codeCopy.timing.repeatedFeedbackMs >= 1350);
    pass('code copy has delayed desktop tooltip, bidirectional keyboard focus, Enter activation and 1500ms feedback cleanup');

    for (const mode of ['missing', 'reject', 'throw']) {
      await mount(mode);
      const button = mainButtons().first();
      await page.getByRole('textbox', { name: '输入消息', exact: true }).fill('代码复制时保留输入选区与草稿');
      await button.scrollIntoViewIfNeeded();
      await page.evaluate(() => {
        const field = document.querySelector('textarea'); field.focus({ preventScroll: true }); field.setSelectionRange(2, 8, 'backward');
        const data = new DataTransfer(); data.items.add(new File(['file draft'], 'code-copy-draft.txt'));
        field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        const row = document.querySelector('[data-message-id="copy-main"]');
        window.__copyRefs = { row, body: row.querySelector('.transfer-message-text').firstChild,
          original: row.querySelector('details .transfer-message-text').firstChild, details: row.querySelector('details'),
          field, pending: document.querySelector('[data-pending-files] li'), scroll: document.querySelector('[data-message-stream]').scrollTop };
      });
      await button.click(); await result(button);
      assert.equal(await page.evaluate(() => window.__nativeCopyClipboard.readText()), translated);
      const preserved = await page.evaluate(() => {
        const refs = window.__copyRefs;
        return { row: refs.row.isConnected, body: refs.row.querySelector('.transfer-message-text').firstChild === refs.body,
          original: refs.details.open && refs.details.querySelector('.transfer-message-text').firstChild === refs.original,
          focus: document.activeElement === refs.field, input: [refs.field.selectionStart, refs.field.selectionEnd, refs.field.selectionDirection],
          draft: Boolean(refs.pending) && refs.pending === document.querySelector('[data-pending-files] li'), inputValue: refs.field.value,
          scroll: document.querySelector('[data-message-stream]').scrollTop, beforeScroll: refs.scroll,
          offscreen: document.querySelectorAll('[data-code-copy-field]').length, legacy: window.__copyControl.legacy };
      });
      assert.ok(preserved.row && preserved.body && preserved.original && preserved.focus && preserved.draft);
      assert.equal(preserved.inputValue, '代码复制时保留输入选区与草稿');
      assert.deepEqual(preserved.input, [2, 8, 'backward']); assert.ok(preserved.scroll > 0);
      assert.equal(preserved.scroll, preserved.beforeScroll); assert.equal(preserved.offscreen, 0);
      assert.equal(preserved.legacy.length, 1); assert.ok(preserved.legacy[0].focused);
      report.codeCopy.controlled.push({ mode, nativeLegacyClipboard: true, ...preserved });
    }
    pass('missing/refused/synchronously throwing clipboard falls back to native copy while preserving editor selection, drafts and nonzero reading');

    await mount('missing');
    await page.evaluate(() => {
      window.__fixtureState.messages.find(item => item.id === 'copy-main').translation.text = '```js\n' + 'const repeated = "跨节点的长选区🌏";\n'.repeat(45) + '```';
      window.__transferController.renderMessages(document.getElementById('transfer-app'), window.__fixtureState);
    });
    await mainButtons().first().scrollIntoViewIfNeeded();
    const beforeSelection = await page.evaluate(() => {
      const row = document.querySelector('[data-message-id="copy-main"]'); row.tabIndex = -1; row.focus({ preventScroll: true });
      const walker = document.createTreeWalker(row.querySelector('pre code'), NodeFilter.SHOW_TEXT);
      const texts = []; while (walker.nextNode()) texts.push(walker.currentNode);
      window.__selectionNodes = { anchor: texts.at(-1), focus: texts[0] };
      getSelection().setBaseAndExtent(texts.at(-1), texts.at(-1).length, texts[0], 0);
      return { value: getSelection().toString(), anchor: getSelection().anchorOffset, focus: getSelection().focusOffset,
        scroll: document.querySelector('[data-message-stream]').scrollTop };
    });
    await mainButtons().first().click(); await result(mainButtons().first());
    assert.deepEqual(await page.evaluate(() => ({ value: getSelection().toString(), anchor: getSelection().anchorOffset,
      focus: getSelection().focusOffset, scroll: document.querySelector('[data-message-stream]').scrollTop })), beforeSelection);
    assert.equal(await page.locator('[data-message-id="copy-main"]').evaluate(row => document.activeElement === row), true);
    assert.ok(beforeSelection.value.length > 1000);
    assert.equal(await page.evaluate(() => getSelection().anchorNode === window.__selectionNodes.anchor && getSelection().focusNode === window.__selectionNodes.focus), true);
    report.codeCopy.selection = beforeSelection;
    for (const legacy of ['false', 'throw']) {
      await mount('reject', legacy);
      await mainButtons().first().click(); await result(mainButtons().first(), 'failure');
      assert.match(await page.locator('[data-code-copy-status]').textContent(), /手动选中代码/);
      assert.equal(await page.locator('[data-code-copy-status]').getAttribute('aria-live'), 'polite');
      assert.equal(await page.locator('[data-code-copy-field]').count(), 0);
      report.codeCopy.controlled.push({ mode: 'reject', legacy, outcome: 'manual-copy-feedback' });
    }
    pass('legacy copy restores backward DOM selection and focus, and terminal failures expose polite manual-copy feedback');

    await mount('pending');
    await page.evaluate(() => window.__nativeCopyClipboard.writeText('modal clipboard sentinel'));
    await mainButtons().first().click();
    await page.locator('[data-action="members"]').click();
    const modalSelection = await page.evaluate(() => {
      window.__copyModalFocus = document.activeElement;
      const text = document.querySelector('dialog h2').firstChild;
      const range = document.createRange(); range.selectNodeContents(text);
      getSelection().removeAllRanges(); getSelection().addRange(range);
      return getSelection().toString();
    });
    await settle(0, true); await result(mainButtons().first(), 'failure');
    assert.equal(await page.evaluate(() => window.__nativeCopyClipboard.readText()), 'modal clipboard sentinel');
    assert.equal(await page.evaluate(() => document.activeElement === window.__copyModalFocus && getSelection().toString()), modalSelection);
    assert.equal(await page.evaluate(() => window.__copyControl.legacy.length), 0);
    assert.equal(await page.locator('[data-code-copy-field]').count(), 0);
    report.codeCopy.controlled.push({ mutation: 'pending-to-modal', fallbackFocus: false, wrongSourceCopy: false, modalSelectionPreserved: true });

    await mount('pending', 'false');
    await mainButtons().first().click(); await mainButtons().first().click();
    await settle(1); await result(mainButtons().first());
    await settle(0, true);
    assert.equal(await page.evaluate(() => window.__copyControl.legacy.length), 0);
    assert.equal(await page.locator('[data-code-copy-status]').textContent(), '代码已复制');
    for (const mutation of ['body', 'remove', 'language-same-body', 'exit', 'unmount']) {
      await mount('pending', 'false');
      const target = mutation === 'language-same-body' ? page.locator('[data-message-id="copy-own"] .transfer-code-copy') : mainButtons().first();
      await target.click();
      if (mutation === 'language-same-body') await page.getByRole('button', { name: 'EN', exact: true }).click();
      else if (mutation === 'exit') await exitTransferRoom(page);
      else await page.evaluate(mutation => {
        if (mutation === 'unmount') { window.__fixtureCleanup(); return; }
        const state = window.__fixtureState;
        if (mutation === 'remove') state.messages = state.messages.filter(item => item.id !== 'copy-main');
        else state.messages.find(item => item.id === 'copy-main').translation.text = '```js\nchanged\n```';
        window.__transferController.renderMessages(document.getElementById('transfer-app'), state);
      }, mutation);
      await settle(0, true);
      if (mutation === 'exit' || mutation === 'unmount') {
        assert.equal(await page.locator('[data-copy-result],[data-code-copy-field]').count(), 0);
        assert.equal(await page.evaluate(() => window.__copyControl.legacy.length), 0);
      } else await unchanged();
      report.codeCopy.controlled.push({ mutation, lateRejection: 'no-fallback-or-feedback' });
    }
    pass('copy generations block stale fallback and feedback after repeats, body changes, removal, same-body language switch, exit and unmount');

    const cdp = await context.newCDPSession(page);
    await mount(); await mainButtons().first().click(); await result(mainButtons().first());
    const ax = await cdp.send('Accessibility.getFullAXTree');
    const nodes = new Map(ax.nodes.map(node => [node.nodeId, node]));
    const copiedNode = ax.nodes.find(node => node.role?.value === 'StaticText' && node.name?.value === '代码已复制' && !node.ignored);
    assert.ok(copiedNode);
    let statusNode = copiedNode;
    while (statusNode && statusNode.role?.value !== 'status') statusNode = nodes.get(statusNode.parentId);
    assert.ok(statusNode && !statusNode.ignored);
    report.codeCopy.accessibility = { text: copiedNode.name.value, ignored: copiedNode.ignored, role: statusNode.role.value,
      live: statusNode.properties?.find(property => property.name === 'live')?.value?.value };
    assert.equal(report.codeCopy.accessibility.live, 'polite');
    for (const theme of ['dark', 'light']) {
      await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      const path = join(output, `code-copy-${theme}.png`); await page.screenshot({ path, animations: 'disabled' });
      report.codeCopy.screenshots.push(path);
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await mainButtons().first().evaluate(node => getComputedStyle(node).transitionDuration), '0s');
    pass('code copy exposes a polite native accessibility status and respects reduced motion');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }

  const touch = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    await touch.route('**/api/transfer/translation', route => route.fulfill({ contentType: 'application/json', body: '{"revision":0,"available":false}' }));
    const mobile = await touch.newPage();
    mobile.on('pageerror', error => errors.push(error.message));
    await mobile.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
    await mobile.waitForFunction(() => document.getElementById('transfer-app')?.dataset.controllerReady === 'true');
    await fixture(mobile, { ...structuredClone(chatFixture), messages: [message('touch-code', '```js\nconst n = 1;\n```')] });
    await mobile.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.resolve() } }));
    const button = mobile.getByRole('button', { name: '复制代码', exact: true });
    const geometry = await button.boundingBox(); assert.ok(geometry.width >= 44 && geometry.height >= 44);
    await button.tap();
    await mobile.waitForFunction(() => document.querySelector('[data-code-copy-status]').textContent === '代码已复制');
    assert.equal(await button.locator('.transfer-copy-tooltip').evaluate(node => getComputedStyle(node).visibility), 'hidden');
    const layout = await mobile.evaluate(() => {
      const status = document.querySelector('[data-code-copy-status]'), composer = document.querySelector('.transfer-composer');
      const pre = document.querySelector('pre'); const range = document.createRange(); range.selectNodeContents(pre.querySelector('code'));
      getSelection().removeAllRanges(); getSelection().addRange(range);
      const selectionBefore = getSelection().toString();
      const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true }); pre.dispatchEvent(menu);
      return { toast: status.getBoundingClientRect().toJSON(), composer: composer.getBoundingClientRect().toJSON(),
        selection: getSelection().toString(), selectionBefore, rangeText: range.toString(), prevented: menu.defaultPrevented, overflow: document.documentElement.scrollWidth > innerWidth };
    });
    assert.ok(layout.toast.bottom <= layout.composer.top && layout.toast.left >= 0 && layout.toast.right <= 390);
    assert.equal(layout.selection, layout.selectionBefore); assert.equal(layout.rangeText, 'const n = 1;\n'); assert.equal(layout.prevented, false); assert.equal(layout.overflow, false);
    report.codeCopy.touch = { button: geometry, ...layout };
    const path = join(output, 'code-copy-touch-390.png'); await mobile.screenshot({ path, animations: 'disabled' });
    report.codeCopy.screenshots.push(path); assert.deepEqual(errors, []);
    pass('touch code copy has 44px targets and composer-safe toast, preserving programmatic selection and an unprevented synthetic contextmenu');
  } finally { await touch.close(); }
}
