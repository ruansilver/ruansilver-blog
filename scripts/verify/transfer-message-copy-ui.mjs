import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function verifyTransferMessageCopy({ browser, baseUrl, fixture, chatFixture, output, report, pass }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
  await context.route('**/api/transfer/translation', route => route.fulfill({ contentType: 'application/json', body: '{"revision":0,"available":false}' }));
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const original = '# 原文🌏\n\n原文 **重点**\n\n```js\nconst 原 = "<&>";\n```';
  const translated = '# Translated🌏\n\nFirst **bold**\nsecond line\n\n3. Three\n4. Four\n\n[web](https://example.test/a)\n\n```js\nconst value = "<&>";\n```';
  const message = (id, text, senderId = 'peer-02') => ({ id, text, senderId, senderName: '访客', displayedAtMs: 1_790_000_000_000 });
  const state = { ...structuredClone(chatFixture), messages: [
    ...Array.from({ length: 20 }, (_, i) => message('rich-before-' + i, '保留阅读 ' + i)),
    { ...message('rich-main', original), translation: { state: 'translated', text: translated } },
    message('rich-own', '  本人🌏\n末尾  ', 'self-01'),
    { ...message('rich-mixed', '**混合文件**\n\n~~~py\nprint("mixed")\n~~~'), file: structuredClone(chatFixture.messages[1].file) },
    { ...message('rich-file', undefined), file: structuredClone(chatFixture.messages[1].file) },
    { ...message('rich-system', undefined), system: 'joined' },
    ...Array.from({ length: 20 }, (_, i) => message('rich-after-' + i, '后续消息 ' + i)),
  ] };
  const main = () => page.locator('[data-message-id="rich-main"]');
  const copy = () => main().locator('[data-action="copy-message"]');
  const code = () => main().locator(':scope > .transfer-message-text .transfer-code-copy');
  const details = report.messageCopy = { boundary: 'Linux Chrome native dual MIME readback; controlled capability/fault branches; desktop touch simulation', native: [], fallbacks: [], races: [], screenshots: [] };
  async function mount(mode = 'native', legacy = 'native') {
    await fixture(page, structuredClone(state));
    await page.evaluate(({ mode, legacy }) => {
      window.__richClipboard ??= navigator.clipboard;
      window.__richCommand ??= document.execCommand.bind(document);
      const control = window.__richControl = { calls: [], pending: [], legacy: [], mode };
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: mode === 'missing' ? undefined : {
        write(items) {
          control.calls.push({ method: 'write', trusted: window.event?.isTrusted, insideClick: window.event?.type === 'click' && window.event.eventPhase !== 0,
            active: navigator.userActivation.isActive, count: items.length, types: items[0].types });
          if (mode === 'pending' || mode === 'modal') return new Promise((resolve, reject) => control.pending.push({ resolve, reject }));
          if (mode === 'throw') throw new DOMException('controlled rich refusal', 'NotAllowedError');
          if (mode === 'reject' || mode === 'plain' || mode === 'failure') return Promise.reject(new DOMException('controlled rich refusal', 'NotAllowedError'));
          return window.__richClipboard.write(items);
        },
        writeText(text) {
          control.calls.push({ method: 'writeText', text });
          if (mode === 'pending') return new Promise((resolve, reject) => control.pending.push({ resolve, reject }));
          if (mode === 'failure' || mode === 'modal') return Promise.reject(new DOMException('controlled plain refusal', 'NotAllowedError'));
          return window.__richClipboard.writeText(text);
        },
      } });
      document.execCommand = command => {
        control.legacy.push({ focused: document.activeElement?.hasAttribute('data-message-copy-field'), command });
        if (legacy === 'false') return false;
        if (legacy === 'throw') throw new Error('controlled command failure');
        if (legacy === 'plain-event') {
          const native = DataTransfer.prototype.setData;
          DataTransfer.prototype.setData = function(type, data) { if (type === 'text/html') throw new Error('controlled missing HTML slot'); return native.call(this, type, data); };
          try { return window.__richCommand(command); } finally { DataTransfer.prototype.setData = native; }
        }
        return window.__richCommand(command);
      };
      document.querySelector('[data-translation-original]').open = true;
    }, { mode, legacy });
    await main().scrollIntoViewIfNeeded(); await main().hover();
  }
  async function result(button = copy(), value = 'success') {
    await button.evaluate(node => node.dataset.richTest = 'current');
    await page.waitForFunction(value => document.querySelector('[data-rich-test="current"]')?.dataset.copyResult === value, value);
    await button.evaluate(node => node.removeAttribute('data-rich-test'));
  }
  async function read() {
    return page.evaluate(async () => {
      const items = await window.__richClipboard.read(), values = {};
      for (const type of items[0].types) values[type] = await (await items[0].getType(type)).text();
      const html = document.createElement('div'); html.innerHTML = values['text/html'] ?? '';
      return { values, types: items[0].types, code: html.querySelector('pre code')?.textContent,
        forbidden: html.querySelectorAll('button,script,img,svg,[class],[data-action]').length, text: html.textContent,
        background: html.querySelector('pre')?.style.backgroundColor, color: html.querySelector('pre')?.style.color };
    });
  }
  async function settle(index, reject = false) {
    await page.evaluate(({ index, reject }) => { const item = window.__richControl.pending[index]; reject ? item.reject(new Error('late refusal')) : item.resolve(); }, { index, reject });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }
  try {
    await page.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.getElementById('transfer-app')?.dataset.controllerReady === 'true');
    await mount();
    for (const [id, expected] of [['rich-main', translated], ['rich-own', state.messages.find(m => m.id === 'rich-own').text], ['rich-mixed', state.messages.find(m => m.id === 'rich-mixed').text]]) {
      const row = page.locator(`[data-message-id="${id}"]`), button = row.locator('[data-action="copy-message"]');
      await row.hover(); await button.click(); await result(button);
      const actual = await read(); assert.equal(actual.values['text/plain'], expected); assert.ok(actual.types.includes('text/html'));
      assert.equal(actual.forbidden, 0); details.native.push({ id, expected, ...actual });
    }
    assert.equal(details.native[0].code, 'const value = "<&>";\n');
    assert.equal(details.native[0].background, 'rgb(246, 248, 250)'); assert.equal(details.native[0].color, 'rgb(31, 35, 40)');
    assert.equal(await page.locator('[data-message-id="rich-file"] .transfer-message-actions,[data-system-id="rich-system"] .transfer-message-actions').count(), 0);
    const calls = await page.evaluate(() => window.__richControl.calls);
    assert.ok(calls.every(call => call.method === 'write' && call.trusted && call.active && call.insideClick && call.count === 1));
    details.trustedCalls = calls;
    pass('whole-message native clipboard receives one dual-MIME item with exact translated/own/mixed Markdown and neutral safe HTML');

    for (const mode of ['missing', 'reject', 'throw']) {
      await mount(mode);
      await page.getByRole('textbox', { name: '输入消息', exact: true }).fill('整条复制保留草稿和反向选区');
      await copy().scrollIntoViewIfNeeded(); await copy().hover();
      await page.evaluate(() => {
        const field = document.querySelector('textarea'); field.focus({ preventScroll: true }); field.setSelectionRange(2, 8, 'backward');
        const data = new DataTransfer(); data.items.add(new File(['nonempty draft'], 'rich-copy-draft.txt'));
        field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        const row = document.querySelector('[data-message-id="rich-main"]'), body = row.querySelector(':scope > .transfer-message-text'), original = row.querySelector('details');
        window.__richRefs = { row, body: body.firstChild, original, originalChild: original.querySelector('.transfer-message-text').firstChild, field,
          file: document.querySelector('[data-pending-files] li'), stream: document.querySelector('[data-message-stream]') };
      });
      await copy().scrollIntoViewIfNeeded();
      const rect = await copy().boundingBox(); await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
      const before = await page.evaluate(() => window.__richRefs.stream.scrollTop);
      await copy().click(); await result();
      const actual = await read(); assert.equal(actual.values['text/plain'], translated); assert.ok(actual.types.includes('text/html'));
      const identity = await page.evaluate(() => { const r = window.__richRefs; return { body: r.row.querySelector(':scope > .transfer-message-text').firstChild === r.body,
        original: r.original.open && r.original.querySelector('.transfer-message-text').firstChild === r.originalChild, focus: document.activeElement === r.field,
        selection: [r.field.selectionStart, r.field.selectionEnd, r.field.selectionDirection], value: r.field.value,
        file: Boolean(r.file) && document.querySelector('[data-pending-files] li') === r.file, scroll: r.stream.scrollTop,
        fields: document.querySelectorAll('[data-message-copy-field]').length, legacy: window.__richControl.legacy }; });
      assert.ok(identity.body && identity.original && identity.focus && identity.file); assert.deepEqual(identity.selection, [2, 8, 'backward']);
      assert.equal(identity.value, '整条复制保留草稿和反向选区'); assert.ok(before > 0); assert.equal(identity.scroll, before); assert.equal(identity.fields, 0);
      assert.equal(identity.legacy.length, 1); assert.ok(identity.legacy[0].focused); details.fallbacks.push({ mode, ...identity, nativeTypes: actual.types });
    }
    pass('whole-message missing/refused/throwing async clipboard uses native dual-MIME copy fallback and preserves focus, drafts, details and nonzero reading');

    await mount('plain', 'false'); await copy().click(); await result();
    assert.equal((await read()).values['text/plain'], translated);
    assert.equal(await page.locator('[data-code-copy-status]').textContent(), '已复制纯文本，未保留格式');
    details.plain = await page.locator('[data-code-copy-status]').textContent();
    await mount('failure', 'throw'); await copy().click(); await result(copy(), 'failure');
    assert.match(await page.locator('[data-code-copy-status]').textContent(), /手动选中文字/);
    assert.equal(await page.locator('[data-message-copy-field]').count(), 0);
    pass('whole-message text-only downgrade is explicit and terminal clipboard failure offers manual selection');

    await mount('reject', 'plain-event'); await copy().click(); await result();
    assert.equal((await read()).values['text/plain'], translated);
    assert.equal(await page.locator('[data-code-copy-status]').textContent(), '已复制纯文本，未保留格式');
    details.partialLegacy = { types: (await read()).types, message: await page.locator('[data-code-copy-status]').textContent() };
    assert.ok(!details.partialLegacy.types.includes('text/html'));

    await mount('missing');
    const selected = await page.evaluate(() => {
      const row = document.querySelector('[data-message-id="rich-main"]'), body = row.querySelector(':scope > .transfer-message-text');
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT), nodes = [];
      while (walker.nextNode()) if (!walker.currentNode.parentElement.closest('button,.transfer-code-head')) nodes.push(walker.currentNode);
      row.tabIndex = -1; row.focus({ preventScroll: true });
      const anchor = nodes.at(-1), focus = nodes[0]; getSelection().setBaseAndExtent(anchor, anchor.length, focus, 0);
      window.__richSelection = { row, anchor, focus };
      return { text: getSelection().toString(), anchorOffset: getSelection().anchorOffset, focusOffset: getSelection().focusOffset };
    });
    await copy().scrollIntoViewIfNeeded(); await copy().click(); await result();
    const restored = await page.evaluate(() => ({ text: getSelection().toString(), anchorOffset: getSelection().anchorOffset, focusOffset: getSelection().focusOffset,
      nodes: getSelection().anchorNode === window.__richSelection.anchor && getSelection().focusNode === window.__richSelection.focus,
      focused: document.activeElement === window.__richSelection.row }));
    assert.ok(restored.nodes && restored.focused); assert.deepEqual({ text: restored.text, anchorOffset: restored.anchorOffset, focusOffset: restored.focusOffset }, selected);
    details.reverseSelection = restored;

    await mount('modal'); await page.evaluate(() => window.__richClipboard.writeText('whole-modal-sentinel'));
    await copy().click(); await page.locator('[data-action="members"]').click();
    const modal = await page.evaluate(() => {
      window.__richModalField = document.activeElement;
      const text = document.querySelector('dialog h2').firstChild; getSelection().setBaseAndExtent(text, 0, text, text.length);
      return { selection: getSelection().toString() };
    });
    await settle(0, true); await result(copy(), 'failure');
    assert.equal(await page.evaluate(() => window.__richClipboard.readText()), 'whole-modal-sentinel');
    const modalAfter = await page.evaluate(() => ({ selection: getSelection().toString(), focused: document.activeElement === window.__richModalField,
      legacy: window.__richControl.legacy.length, fields: document.querySelectorAll('[data-message-copy-field]').length }));
    assert.equal(modalAfter.selection, modal.selection); assert.ok(modalAfter.focused); assert.equal(modalAfter.legacy, 0); assert.equal(modalAfter.fields, 0);
    details.modal = { before: modal, after: modalAfter, sentinelPreserved: true };
    pass('whole-message partial legacy capabilities report plain only, reverse DOM selection survives and modal inert fallback cannot copy the wrong source');

    for (const direction of ['whole-to-code', 'code-to-whole']) {
      await mount('pending'); const first = direction === 'whole-to-code' ? copy() : code(), second = direction === 'whole-to-code' ? code() : copy();
      await first.click(); await second.click(); await settle(1); await result(second);
      await settle(0, true); assert.equal(await second.getAttribute('data-copy-result'), 'success'); assert.equal(await first.getAttribute('data-copy-result'), null);
      assert.equal(await page.evaluate(() => window.__richControl.legacy.length), 0); details.races.push(direction);
    }
    for (const invalidation of ['content', 'remove', 'language', 'unmount']) {
      await mount('pending'); await copy().click();
      await page.evaluate(invalidation => {
        if (invalidation === 'content') { window.__fixtureState.messages.find(m => m.id === 'rich-main').translation.text += '\nchanged'; window.__transferController.renderMessages(document.getElementById('transfer-app'), window.__fixtureState); }
        if (invalidation === 'remove') { window.__fixtureState.messages = window.__fixtureState.messages.filter(m => m.id !== 'rich-main'); window.__transferController.renderMessages(document.getElementById('transfer-app'), window.__fixtureState); }
        if (invalidation === 'language') document.querySelector('[data-language="original"]').click();
        if (invalidation === 'unmount') window.__fixtureCleanup();
      }, invalidation);
      await settle(0, true); assert.equal(await page.evaluate(() => window.__richControl.legacy.length), 0);
      assert.equal(await page.locator('[data-copy-result]').count(), 0); details.races.push(invalidation);
    }
    pass('whole/code copy share one generation and reject late work after replacement, removal, language change and unmount');

    await mount(); await code().click(); await result(code());
    await page.evaluate(() => { window.__oldCopyAt = performance.now(); });
    await page.waitForFunction(() => performance.now() - window.__oldCopyAt >= 1000);
    await copy().click(); await result(); await page.evaluate(() => { window.__newCopyAt = performance.now(); });
    await page.waitForFunction(() => performance.now() - window.__newCopyAt >= 700);
    assert.equal(await copy().getAttribute('data-copy-result'), 'success');
    await page.waitForFunction(() => !document.querySelector('[data-copy-result]'));
    details.feedbackMs = await page.evaluate(() => performance.now() - window.__newCopyAt); assert.ok(details.feedbackMs >= 1350);

    await mount();
    await copy().focus(); await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab');
    assert.equal(await copy().evaluate(node => document.activeElement === node && getComputedStyle(node).outlineStyle !== 'none'), true);
    const before = await main().evaluate(node => { const r = node.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; });
    await page.mouse.move(0, 0); await page.getByRole('textbox', { name: '输入消息', exact: true }).focus();
    assert.equal(await main().locator('.transfer-message-actions').evaluate(node => getComputedStyle(node).opacity), '0');
    await main().hover(); assert.equal(await main().locator('.transfer-message-actions').evaluate(node => getComputedStyle(node).opacity), '1');
    assert.deepEqual(await main().evaluate(node => { const r = node.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }), before);
    await copy().hover(); await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-message-id="rich-main"] .transfer-message-actions .transfer-copy-tooltip')).visibility === 'visible');
    const rect = await copy().boundingBox(); assert.ok(rect.width >= 44 && rect.height >= 44);
    details.alignment = await copy().evaluate(button => {
      const row = button.closest('article'), box = row.getBoundingClientRect(), body = row.querySelector(':scope > .transfer-message-text').getBoundingClientRect(), action = button.getBoundingClientRect();
      return { bodyLeft: body.left, actionLeft: action.left, actionBottom: action.bottom, rowBottom: box.bottom, bodyBottom: body.bottom, actionTop: action.top };
    });
    assert.ok(Math.abs(details.alignment.bodyLeft - details.alignment.actionLeft) < 1); assert.ok(details.alignment.actionTop >= details.alignment.bodyBottom);
    assert.ok(details.alignment.actionBottom <= details.alignment.rowBottom + 1);
    await copy().click(); await result();
    await page.waitForFunction(() => document.querySelector('[data-message-id="rich-main"] [data-action="copy-message"]').dataset.copyResult === 'success');
    const path = join(output, 'message-copy-desktop.png'); await page.screenshot({ path }); details.screenshots.push(path);
    pass('whole-message action is 44px, keyboard reachable and desktop hover/focus visibility preserves message geometry');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }

  const touch = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, permissions: ['clipboard-read', 'clipboard-write'] });
  await touch.route('**/api/transfer/translation', route => route.fulfill({ contentType: 'application/json', body: '{"revision":0,"available":false}' }));
  const mobile = await touch.newPage();
  try {
    await mobile.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
    await mobile.waitForFunction(() => document.getElementById('transfer-app')?.dataset.controllerReady === 'true');
    await fixture(mobile, { ...structuredClone(chatFixture), messages: [message('touch-one', '**第一条**\n\n```js\nconst x = 1;\n```'), message('touch-two', '第二条内容')] });
    const first = mobile.locator('[data-message-id="touch-one"]'), second = mobile.locator('[data-message-id="touch-two"]');
    await first.locator('strong').tap(); assert.equal(await mobile.locator('[data-message-actions-open]').count(), 1);
    await second.locator('.transfer-message-text').tap(); assert.equal(await first.getAttribute('data-message-actions-open'), null); assert.equal(await mobile.locator('[data-message-actions-open]').count(), 1);
    await second.locator('.transfer-message-text').tap(); assert.equal(await mobile.locator('[data-message-actions-open]').count(), 0);
    await first.locator('strong').tap(); await first.locator('[data-action="copy-message"]').tap();
    await mobile.waitForFunction(() => document.querySelector('[data-code-copy-status]').textContent === '消息已复制');
    await mobile.waitForFunction(() => document.querySelector('[data-code-copy-status]').textContent === '消息已复制');
    assert.equal(await first.locator('.transfer-message-actions .transfer-copy-tooltip').evaluate(node => getComputedStyle(node).visibility), 'hidden');
    await mobile.waitForFunction(() => !document.querySelector('[data-copy-result]'));
    assert.equal(await mobile.locator('[data-message-actions-open]').count(), 1);
    const preserved = await mobile.evaluate(() => {
      const text = document.querySelector('[data-message-id="touch-one"] strong').firstChild;
      getSelection().setBaseAndExtent(text, 0, text, text.length);
      const bubble = document.querySelector('[data-message-id="touch-two"] .transfer-message-text'); bubble.click();
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      return { selected: getSelection().toString(), open: document.querySelector('[data-message-actions-open]').dataset.messageId, contextAllowed: bubble.dispatchEvent(event) };
    });
    assert.deepEqual(preserved, { selected: '第一条', open: 'touch-one', contextAllowed: true });
    await mobile.evaluate(() => getSelection().removeAllRanges()); await mobile.locator('[data-message-stream]').tap({ position: { x: 350, y: 20 } });
    assert.equal(await mobile.locator('[data-message-actions-open]').count(), 0);
    await first.locator('strong').tap(); await first.locator('[data-action="copy-message"]').tap();
    const path = join(output, 'message-copy-touch.png'); await mobile.screenshot({ path }); details.screenshots.push(path);
    details.touch = { singleRow: true, feedbackKeepsOpen: true, selection: preserved, longPressBoundary: 'synthetic contextmenu only; real system long press remains S019' };
    pass('touch message action toggles one row, blank closes it, feedback preserves expansion and native selection/context menu remain available');
  } finally { await touch.close(); }
}
