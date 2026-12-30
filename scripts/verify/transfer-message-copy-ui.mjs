import assert from 'node:assert/strict';
import { join } from 'node:path';
import { exitTransferRoom } from './transfer-room-controls.mjs';

export async function verifyTransferMessageCopy({ browser, baseUrl, fixture, chatFixture, output, report, pass }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
  await context.route('**/api/transfer/translation', route => route.fulfill({ contentType: 'application/json', body: '{"revision":0,"available":false}' }));
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const original = '# 原文🌏\n\n原文 **重点**\n\n```js\nconst 原 = "<&>";\n```\n\n~~~py\nprint("第二块")\n~~~\n';
  const translated = '# Translated🌏\n\nFirst **bold**\nsecond line\n\n3. Three\n4. Four\n\n[web](https://example.test/a)\n\n```js\nconst value = "<&>";\n```';
  const message = (id, text, senderId = 'peer-02') => ({ id, text, senderId, senderName: '访客', displayedAtMs: 1_790_000_000_000 });
  const state = { ...structuredClone(chatFixture), messages: [
    ...Array.from({ length: 20 }, (_, i) => message('rich-before-' + i, '保留阅读 ' + i)),
    { ...message('rich-main', original), translation: { state: 'translated', text: translated } },
    message('rich-own', '  本人🌏\n末尾  ', 'self-01'),
    { ...message('rich-pending', '待决🌏\n\n**原文**\n'), translation: { state: 'pending' } },
    { ...message('rich-failed', '失败仍是原文🌏\n'), translation: { state: 'failed' } },
    { ...message('rich-mixed', '**混合文件**\n\n~~~py\nprint("mixed")\n~~~'), file: structuredClone(chatFixture.messages[1].file) },
    { ...message('rich-file', undefined), file: structuredClone(chatFixture.messages[1].file) },
    { ...message('rich-system', undefined), system: 'joined' },
    ...Array.from({ length: 20 }, (_, i) => message('rich-after-' + i, '后续消息 ' + i)),
  ] };
  const main = () => page.locator('[data-message-id="rich-main"]');
  const copy = () => main().locator('[data-action="copy-message"]');
  const code = () => main().locator(':scope > .transfer-message-text .transfer-code-copy');
  const more = (id = 'rich-main') => page.locator(`[data-message-id="${id}"]`).getByRole('button', { name: '更多消息操作', exact: true });
  async function openOriginal(id = 'rich-main') {
    await more(id).scrollIntoViewIfNeeded(); await page.locator(`[data-message-id="${id}"]`).hover(); await more(id).click();
    await page.getByRole('dialog', { name: '消息操作', exact: true }).waitFor({ state: 'visible' });
  }
  async function copyOriginal(id = 'rich-main') {
    await openOriginal(id); await page.getByRole('button', { name: '复制原文', exact: true }).click();
  }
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
            active: navigator.userActivation.isActive, count: items.length, types: items[0].types,
            dialogs: document.querySelectorAll('dialog[open]').length, locked: document.documentElement.classList.contains('rs-lock'),
            focusAction: document.activeElement?.dataset.action, historyPanel: history.state?.__rsTransferPanel?.panel });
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
    const messageGeometry = () => main().evaluate(node => {
      const r = node.getBoundingClientRect();
      return [r.x, r.y + node.closest('[data-message-stream]').scrollTop, r.width, r.height];
    });
    const before = await messageGeometry();
    await page.mouse.move(0, 0); await page.getByRole('textbox', { name: '输入消息', exact: true }).focus();
    assert.equal(await main().locator('.transfer-message-actions').evaluate(node => getComputedStyle(node).opacity), '0');
    await main().hover(); assert.equal(await main().locator('.transfer-message-actions').evaluate(node => getComputedStyle(node).opacity), '1');
    assert.deepEqual(await messageGeometry(), before);
    await copy().hover(); await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-message-id="rich-main"] .transfer-message-actions .transfer-copy-tooltip')).visibility === 'visible');
    const rect = await copy().boundingBox(); assert.ok(rect.width >= 44 && rect.height >= 44);
    details.alignment = await copy().evaluate(button => {
      const row = button.closest('article'), box = row.getBoundingClientRect(), body = row.querySelector(':scope > .transfer-message-text').getBoundingClientRect(), action = button.getBoundingClientRect();
      return { bodyRight: body.right, bodyTop: body.top, actionLeft: action.left, actionBottom: action.bottom, rowBottom: box.bottom, actionTop: action.top };
    });
    assert.ok(details.alignment.actionLeft >= details.alignment.bodyRight && details.alignment.actionLeft - details.alignment.bodyRight <= 16);
    assert.ok(Math.abs(details.alignment.actionTop - details.alignment.bodyTop) < 1);
    assert.ok(details.alignment.actionBottom <= details.alignment.rowBottom + 1);
    await copy().click(); await result();
    await page.waitForFunction(() => document.querySelector('[data-message-id="rich-main"] [data-action="copy-message"]').dataset.copyResult === 'success');
    const path = join(output, 'message-copy-desktop.png'); await page.screenshot({ path }); details.screenshots.push(path);
    pass('whole-message action is 44px, keyboard reachable and desktop hover/focus visibility preserves message geometry');

    const originals = details.original = { native: [], fallbacks: [], races: [], history: [] };
    for (const [id, opened] of [['rich-main', false], ['rich-main', true], ['rich-own', false], ['rich-pending', false], ['rich-failed', false], ['rich-mixed', false]]) {
      await mount();
      await page.evaluate(open => { document.querySelector('[data-translation-original]').open = open; }, opened);
      await copyOriginal(id); await result(more(id));
      const actual = await read(); assert.equal(actual.values['text/plain'], state.messages.find(m => m.id === id).text);
      assert.ok(actual.types.includes('text/html')); assert.equal(actual.forbidden, 0);
      const call = await page.evaluate(() => window.__richControl.calls.at(-1));
      assert.ok(call.trusted && call.active && call.insideClick); assert.equal(call.dialogs, 0); assert.equal(call.locked, false);
      assert.equal(call.focusAction, 'message-more'); assert.equal(call.historyPanel, true);
      assert.equal(await page.locator('[data-code-copy-status]').textContent(), '原文已复制');
      assert.equal(await page.locator('dialog').count(), 0);
      originals.native.push({ id, opened, call, ...actual });
    }
    pass('original menu reads exact cached Markdown and native dual MIME for closed/open translated details, self, pending, failed and mixed text/file');

    // Use the same trigger across the move into collapsed original details.
    // Also finish a translation while a native write is awaiting rejection.
    for (const mode of ['native', 'reject', 'failure', 'pending']) {
      const id = 'rich-pending';
      await mount(mode, mode === 'failure' ? 'throw' : 'native');
      await openOriginal(id);
      const action = await page.getByRole('button', { name: '复制原文', exact: true }).elementHandle();
      if (mode === 'pending') await action.click();
      await page.evaluate(({ id, translated }) => {
        window.__fixtureState.messages.find(message => message.id === id).translation = { state: 'translated', text: translated };
        window.__transferController.renderMessages(document.getElementById('transfer-app'), window.__fixtureState);
      }, { id, translated });
      if (mode === 'pending') await settle(0, true);
      else await action.click();
      const { calls, legacy } = await page.evaluate(() => ({ calls: window.__richControl.calls, legacy: window.__richControl.legacy }));
      assert.deepEqual(calls.map(call => call.method), mode === 'failure' ? ['write', 'writeText'] : ['write']);
      const [call] = calls;
      assert.ok(call.trusted && call.active && call.insideClick && !call.dialogs && !call.locked);
      assert.equal(call.focusAction, 'message-more');
      assert.equal(legacy.length, mode === 'native' ? 0 : 1);
      await result(more(id), mode === 'failure' ? 'failure' : 'success');
      assert.ok(await more(id).evaluate(node => document.activeElement === node));
      const status = await page.locator('[data-code-copy-status]').textContent();
      if (mode === 'failure') assert.match(status, /手动选中文字/);
      else {
        const actual = await read();
        assert.equal(actual.values['text/plain'], state.messages.find(message => message.id === id).text);
        assert.ok(actual.types.includes('text/html')); assert.equal(actual.forbidden, 0);
        assert.equal(status, '原文已复制');
      }
      originals.races.push('translation-during-' + mode);
    }

    for (const mode of ['missing', 'reject', 'throw', 'missing-item', 'plain', 'failure', 'partial']) {
      await mount(mode === 'missing-item' ? 'native' : mode === 'partial' ? 'reject' : mode,
        mode === 'plain' ? 'false' : mode === 'failure' ? 'throw' : mode === 'partial' ? 'plain-event' : 'native');
      await page.evaluate(mode => {
        window.__originalItem = window.ClipboardItem;
        if (mode === 'missing-item') window.ClipboardItem = undefined;
        const field = document.querySelector('textarea'); field.value = '原文菜单保留草稿'; field.dispatchEvent(new Event('input', { bubbles: true }));
        field.setSelectionRange(1, 5, 'backward');
        const data = new DataTransfer(); data.items.add(new File(['original draft'], 'original-draft.txt'));
        field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        const row = document.querySelector('[data-message-id="rich-main"]');
        window.__originalRefs = { field, row, body: row.querySelector('[data-translation-original] .transfer-message-text').firstChild,
          file: document.querySelector('[data-pending-files] li') };
      }, mode);
      await openOriginal();
      const before = await page.evaluate(() => document.querySelector('[data-message-stream]').scrollTop);
      await page.getByRole('button', { name: '复制原文', exact: true }).click(); await result(more(), mode === 'failure' ? 'failure' : 'success');
      await page.evaluate(() => { window.ClipboardItem = window.__originalItem; });
      const status = await page.locator('[data-code-copy-status]').textContent();
      const identity = await page.evaluate(() => { const r = window.__originalRefs; return {
        source: r.row.querySelector('[data-translation-original] .transfer-message-text').firstChild === r.body,
        focus: document.activeElement?.dataset.action, selection: [r.field.selectionStart, r.field.selectionEnd, r.field.selectionDirection],
        draft: r.field.value, file: document.querySelector('[data-pending-files] li') === r.file,
        scroll: document.querySelector('[data-message-stream]').scrollTop,
        fields: document.querySelectorAll('[data-message-copy-field]').length, legacy: window.__richControl.legacy,
      }; });
      assert.ok(identity.source && identity.file); assert.equal(identity.focus, 'message-more');
      assert.deepEqual(identity.selection, [1, 5, 'backward']); assert.equal(identity.draft, '原文菜单保留草稿');
      assert.ok(before > 0); assert.equal(identity.scroll, before); assert.equal(identity.fields, 0);
      if (mode === 'failure') assert.match(status, /手动选中文字/);
      else {
        const actual = await read(); assert.equal(actual.values['text/plain'], original);
        assert.equal(actual.types.includes('text/html'), !['plain', 'partial'].includes(mode));
        assert.equal(status, ['plain', 'partial'].includes(mode) ? '已复制纯文本，未保留格式' : '原文已复制');
      }
      assert.ok(identity.legacy.every(call => call.focused)); originals.fallbacks.push({ mode, status, ...identity });
    }
    pass('original menu closes modal before real selection fallbacks, preserves nonempty drafts/reading/input direction and reports partial/plain/failure accurately');

    await mount('missing');
    const originalSelection = await page.evaluate(() => {
      const body = document.querySelector('[data-message-id="rich-main"] > .transfer-message-text');
      const nodes = []; const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) if (!walker.currentNode.parentElement.closest('button,.transfer-code-head')) nodes.push(walker.currentNode);
      const anchor = nodes.at(-1), focus = nodes[0]; getSelection().setBaseAndExtent(anchor, anchor.length, focus, 0);
      window.__originalSelection = { anchor, focus };
      return getSelection().toString();
    });
    await copyOriginal(); await result(more());
    assert.deepEqual(await page.evaluate(() => ({ text: getSelection().toString(),
      same: getSelection().anchorNode === window.__originalSelection.anchor && getSelection().focusNode === window.__originalSelection.focus })), { text: originalSelection, same: true });

    for (const direction of ['original-to-whole', 'whole-to-original', 'original-to-code', 'code-to-original', 'original-to-original']) {
      await mount('pending');
      const originalFirst = direction.startsWith('original');
      const secondOriginal = direction.endsWith('original');
      const other = direction.includes('code') ? code() : copy();
      if (originalFirst) await copyOriginal(); else await other.click();
      if (secondOriginal) await copyOriginal(); else await other.click();
      await settle(1); const winner = secondOriginal ? more() : other; await result(winner);
      await settle(0, true); assert.equal(await winner.getAttribute('data-copy-result'), 'success');
      assert.equal(await page.evaluate(() => window.__richControl.legacy.length), 0); originals.races.push(direction);
    }
    async function invalidateOriginal(kind) {
      if (kind === 'new-menu') return openOriginal('rich-own');
      if (kind === 'exit' || kind === 'room') {
        await exitTransferRoom(page);
        if (kind === 'room') await fixture(page, { ...structuredClone(state), roomCode: '000001' });
        return;
      }
      await page.evaluate(kind => {
        const view = window.__fixtureState, index = view.messages.findIndex(m => m.id === 'rich-main');
        const message = view.messages[index], row = document.querySelector('[data-message-id="rich-main"]');
        if (kind === 'unrendered-text' || kind === 'rendered-text') message.text += 'changed';
        if (kind === 'sender') message.senderId = 'peer-03';
        if (kind === 'self') view.selfId = 'other';
        if (kind === 'room-code') view.roomCode = '000002';
        if (kind === 'message') view.messages[index] = { ...message };
        if (kind === 'row-id') row.dataset.messageId = 'wrong';
        if (kind === 'detach') row.remove();
        if (kind === 'trigger') {
          const button = row.querySelector('[data-action="message-more"]');
          button.replaceWith(button.cloneNode(true));
        }
        if (kind === 'source') row.querySelector('[data-translation-original] .transfer-message-text')
          .replaceWith(document.querySelector('[data-message-id="rich-own"] > .transfer-message-text'));
        if (kind === 'row') {
          // Keep the ID, button and original source nodes, replace only the row.
          const replacement = row.cloneNode(false);
          replacement.append(...row.childNodes); row.replaceWith(replacement);
        }
        if (kind === 'remove') view.messages.splice(index, 1);
        if (kind === 'rendered-text' || kind === 'remove') window.__transferController.renderMessages(document.getElementById('transfer-app'), view);
        if (kind === 'language') document.querySelector('[data-language="original"]').click();
        if (kind === 'unmount') window.__fixtureCleanup();
      }, kind);
    }
    const stale = ['unrendered-text', 'rendered-text', 'sender', 'self', 'room-code', 'message', 'row-id', 'row', 'detach', 'trigger', 'source',
      'remove', 'unmount', 'exit', 'room'];
    for (const invalidation of [...stale, 'language', 'new-menu']) {
      await mount('pending'); await copyOriginal();
      await invalidateOriginal(invalidation);
      await settle(0, true);
      assert.deepEqual(await page.evaluate(() => [window.__richControl.calls.length, window.__richControl.legacy.length]), [1, 0], invalidation);
      assert.equal(await page.locator('[data-copy-result]').count(), 0); originals.races.push(invalidation);
      if (invalidation === 'new-menu') { assert.equal(await page.getByRole('dialog', { name: '消息操作' }).count(), 1); await page.keyboard.press('Escape'); }
    }
    for (const invalidation of stale) {
      await mount('pending'); await openOriginal();
      const action = await page.getByRole('button', { name: '复制原文', exact: true }).elementHandle();
      await invalidateOriginal(invalidation);
      if (await action.evaluate(node => node.isConnected)) await action.click();
      else await action.evaluate(node => node.click()); // Replay a detached old action after teardown.
      assert.deepEqual(await page.evaluate(() => [window.__richControl.calls.length, window.__richControl.legacy.length]), [0, 0], invalidation);
      assert.equal(await page.locator('[data-copy-result],dialog').count(), 0);
      originals.races.push('before-click-' + invalidation);
    }
    pass('original/current/code share generations and stale original menus reject source changes, new menus, row replacement, language, exit and unmount');

    await mount('pending');
    await page.evaluate(() => {
      const row = document.querySelector('[data-message-id="rich-own"]');
      window.__sameOriginalBody = row.querySelector(':scope > .transfer-message-text').firstChild;
    });
    await copyOriginal('rich-own');
    await page.locator('[data-language="original"]').filter({ visible: true }).click();
    assert.equal(await page.evaluate(() => document.querySelector('[data-message-id="rich-own"] > .transfer-message-text').firstChild === window.__sameOriginalBody), true);
    await settle(0, true); assert.equal(await page.evaluate(() => window.__richControl.legacy.length), 0);
    assert.equal(await page.locator('[data-copy-result]').count(), 0); originals.races.push('same-source-language');

    await mount('modal'); await page.evaluate(() => window.__richClipboard.writeText('original-modal-sentinel'));
    await copyOriginal(); await page.locator('[data-action="members"]').click();
    const originalModal = await page.evaluate(() => {
      window.__originalModalFocus = document.activeElement;
      const text = document.querySelector('dialog h2').firstChild; getSelection().setBaseAndExtent(text, 0, text, text.length);
      return getSelection().toString();
    });
    await settle(0, true); await result(more(), 'failure');
    assert.equal(await page.evaluate(() => window.__richClipboard.readText()), 'original-modal-sentinel');
    assert.deepEqual(await page.evaluate(() => ({ text: getSelection().toString(), focus: document.activeElement === window.__originalModalFocus,
      commands: window.__richControl.legacy.length, fields: document.querySelectorAll('[data-message-copy-field]').length })),
      { text: originalModal, focus: true, commands: 0, fields: 0 });

    await mount(); await copyOriginal(); await result(more());
    await page.evaluate(() => { window.__originalCopyAt = performance.now(); });
    await page.waitForFunction(() => performance.now() - window.__originalCopyAt >= 1000);
    await copyOriginal(); await result(more()); await page.evaluate(() => { window.__originalRepeatAt = performance.now(); });
    await page.waitForFunction(() => performance.now() - window.__originalRepeatAt >= 700);
    assert.equal(await more().getAttribute('data-copy-result'), 'success');
    await page.waitForFunction(() => !document.querySelector('[data-copy-result]'));
    originals.feedbackMs = await page.evaluate(() => performance.now() - window.__originalRepeatAt);
    assert.ok(originals.feedbackMs >= 1350);
    await openOriginal(); await page.keyboard.press('Escape');
    assert.equal(await more().evaluate(node => node === document.activeElement), true);
    await page.waitForFunction(() => history.state?.__rsTransferPanel?.panel === false);
    await openOriginal(); await page.goBack(); await page.getByRole('dialog').waitFor({ state: 'detached' });
    assert.equal(await more().evaluate(node => node === document.activeElement), true);
    await page.goForward(); assert.equal(await page.locator('dialog').count(), 0);
    originals.history.push('Escape-focus', 'Back-focus', 'Forward-stays-closed');
    await more().focus(); await page.keyboard.press('Shift+Tab'); assert.equal(await copy().evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Tab'); assert.equal(await more().evaluate(node => node === document.activeElement && getComputedStyle(node).outlineStyle !== 'none'), true);
    await page.keyboard.press('Enter'); await page.getByRole('dialog', { name: '消息操作' }).waitFor({ state: 'visible' });
    const menuShot = join(output, 'original-menu-desktop.png'); await page.screenshot({ path: menuShot, animations: 'disabled' }); details.screenshots.push(menuShot);
    await page.keyboard.press('Escape');
    await page.getByRole('textbox', { name: '输入消息', exact: true }).focus(); await page.mouse.move(0, 0);
    await more().locator('.transfer-copy-tooltip').waitFor({ state: 'hidden' });
    await main().hover(); await more().hover();
    const tooltipTiming = await more().locator('.transfer-copy-tooltip').evaluate(node => ({ visibility: getComputedStyle(node).visibility, delay: getComputedStyle(node).transitionDelay }));
    assert.equal(tooltipTiming.visibility, 'hidden'); assert.ok(tooltipTiming.delay.split(',').every(value => Number.parseFloat(value) === .4));
    await more().locator('.transfer-copy-tooltip').waitFor({ state: 'visible' });
    originals.moreTooltip = tooltipTiming;
    for (const width of [320, 360, 768, 1280, 3440]) {
      await page.setViewportSize({ width, height: 800 });
      for (const id of ['rich-main', 'rich-own']) {
        await more(id).scrollIntoViewIfNeeded(); await page.locator(`[data-message-id="${id}"]`).hover(); await more(id).hover();
        const geometry = await more(id).evaluate(button => {
          const actions = button.closest('article').querySelector('.transfer-message-actions'), rect = actions.getBoundingClientRect();
          return { width: innerWidth, left: rect.left, right: rect.right, buttons: [...actions.children].map(b => ({ width: b.getBoundingClientRect().width,
            height: b.getBoundingClientRect().height, tooltipOwnsButton: b.querySelector('.transfer-copy-tooltip').offsetParent === b })) };
        });
        assert.ok(geometry.left >= 0 && geometry.right <= width); assert.equal(geometry.buttons.length, 2);
        assert.ok(geometry.buttons.every(b => b.width >= 44 && b.height >= 44 && b.tooltipOwnsButton));
        originals.history.push({ width, id, geometry });
      }
    }
    pass('original copy keeps reverse DOM selection, modal sentinel, repeated feedback timer, keyboard focus, native Back/Forward and two independently positioned 44px actions');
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
    assert.equal(await first.locator('[data-action="copy-message"] .transfer-copy-tooltip').evaluate(node => getComputedStyle(node).visibility), 'hidden');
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
    const moreMobile = first.getByRole('button', { name: '更多消息操作', exact: true });
    await moreMobile.tap();
    await mobile.getByRole('dialog', { name: '消息操作', exact: true }).waitFor({ state: 'visible' });
    const menuPath = join(output, 'original-menu-touch.png'); await mobile.screenshot({ path: menuPath, animations: 'disabled' }); details.screenshots.push(menuPath);
    await mobile.getByRole('button', { name: '复制原文', exact: true }).tap();
    await mobile.waitForFunction(() => document.querySelector('[data-code-copy-status]').textContent === '原文已复制');
    assert.equal(await mobile.locator('dialog').count(), 0);
    assert.equal(await mobile.evaluate(() => navigator.clipboard.readText()), '**第一条**\n\n```js\nconst x = 1;\n```');
    assert.equal(await mobile.locator('[data-message-actions-open]').count(), 1);
    await second.locator('.transfer-message-text').tap();
    assert.equal(await mobile.locator('[data-message-actions-open]').count(), 1);
    assert.equal(await second.getAttribute('data-message-actions-open'), '');
    assert.equal(await first.locator('.transfer-message-actions').evaluate(node => getComputedStyle(node).opacity), '0');
    await second.getByRole('button', { name: '更多消息操作', exact: true }).tap();
    await mobile.getByRole('button', { name: '关闭消息操作', exact: true }).tap();
    assert.equal(await mobile.locator('[data-message-actions-open]').count(), 1);
    assert.equal(await second.getByRole('button', { name: '更多消息操作', exact: true }).evaluate(node => node === document.activeElement), true);
    await second.getByRole('button', { name: '更多消息操作', exact: true }).tap();
    const modal = mobile.getByRole('dialog', { name: '消息操作', exact: true });
    await modal.evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished.catch(() => {}))); });
    await mobile.touchscreen.tap(4, 4);
    await modal.waitFor({ state: 'detached' });
    assert.equal(await second.getAttribute('data-message-actions-open'), '');
    assert.equal(await second.locator('.transfer-message-actions').evaluate(node => getComputedStyle(node).opacity), '1');
    assert.equal(await second.getByRole('button', { name: '更多消息操作', exact: true }).evaluate(node => {
      const rect = node.getBoundingClientRect();
      return node === document.activeElement && node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    }), true, 'a modal backdrop click must not hide the restored message action focus');
    details.touch = { singleRow: true, feedbackKeepsOpen: true, modalBackdropReturnsVisibleFocus: true, selection: preserved, longPressBoundary: 'synthetic contextmenu only; real system long press remains S019' };
    pass('touch message action toggles one row, blank closes it, feedback preserves expansion and native selection/context menu remain available');
  } finally { await touch.close(); }
}
