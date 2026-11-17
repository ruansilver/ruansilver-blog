import assert from 'node:assert/strict';

export async function verifyTransferSelectionCopy({ browser, baseUrl, fixture, chatFixture, output, report, pass }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
  await context.route('**/api/transfer/translation', route => route.fulfill({ contentType: 'application/json', body: '{"revision":0,"available":false}' }));
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const message = (id, text, senderId = 'peer-02') => ({ id, text, senderId, senderName: 'excluded nickname', displayedAtMs: 1_790_000_000_000 });
  const rich = 'Alpha **bold** tail 🌏\n\n3. Three\n4. Four\n\n[web](https://example.test/a)\n\n> quote *em*\n\n```js\nconst value = "<&>";\nnext();\n```\n\n```py\nprint("二🌏")\n```';
  const state = { ...structuredClone(chatFixture), messages: [
    ...Array.from({ length: 20 }, (_, index) => message('selection-before-' + index, 'Earlier ' + index)),
    message('selection-rich', rich),
    { ...message('selection-translated', 'CLOSED SECRET 原文'), translation: { state: 'translated', text: 'Translated **bold**' } },
    message('selection-own', 'Own🌏\nline', 'self-01'),
    { ...message('selection-mixed', 'Mix **safe**'), file: structuredClone(chatFixture.messages[1].file) },
    { ...message('selection-file', undefined), file: structuredClone(chatFixture.messages[1].file) },
    { ...message('selection-system', undefined), system: 'joined' },
    message('selection-end', 'End tail'),
    ...Array.from({ length: 20 }, (_, index) => message('selection-after-' + index, 'Later ' + index)),
  ] };
  const body = id => `[data-message-id="selection-${id}"] > .transfer-message-text`;
  const details = report.selectionCopy = { boundary: 'Linux Chrome trusted Control+C and native dual-MIME readback; synthetic dispatch only for ownership/unsupported MIME diagnostics', native: [], passthrough: [], screenshots: [] };
  async function mount() {
    await fixture(page, structuredClone(state));
    await page.getByRole('textbox', { name: '输入消息', exact: true }).fill('Selection keeps draft 🌏');
    await page.evaluate(() => {
      const data = new DataTransfer(); data.items.add(new File(['nonempty file draft'], 'selection-draft.txt'));
      document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await page.locator(body('rich')).scrollIntoViewIfNeeded();
    await page.evaluate(async () => { await document.fonts.ready; await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
  }
  async function select(start, startOffset, end = start, endOffset, reverse = false, blur = false) {
    return page.evaluate(({ start, startOffset, end, endOffset, reverse, blur }) => {
      function point(selector, offset) {
        const element = document.querySelector(selector), walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let last;
        while (walker.nextNode()) {
          const node = walker.currentNode;
          if (offset <= node.length) return [node, offset];
          offset -= node.length; last = node;
        }
        if (last && offset === 0) return [last, last.length];
        throw new Error('Selection endpoint exceeds ' + selector);
      }
      const stream = document.querySelector('[data-message-stream]'); stream.focus({ preventScroll: true });
      const a = point(start, startOffset), b = point(end, endOffset);
      const selection = getSelection(); selection.setBaseAndExtent(...(reverse ? [...b, ...a] : [...a, ...b]));
      if (blur) stream.blur();
      const field = document.querySelector('textarea'), row = document.querySelector('[data-message-id="selection-rich"]');
      const refs = window.__selectionRefs = { stream, field, row, nodes: [...stream.querySelectorAll('.transfer-message-text')].map(node => [node, node.firstChild]),
        file: document.querySelector('[data-pending-files] li'), active: document.activeElement, anchor: selection.anchorNode, focus: selection.focusNode,
        anchorOffset: selection.anchorOffset, focusOffset: selection.focusOffset, top: stream.scrollTop, html: stream.innerHTML };
      return { text: selection.toString(), top: refs.top, direction: reverse ? 'backward' : 'forward' };
    }, { start, startOffset, end, endOffset, reverse, blur });
  }
  async function nativeCopy(name, expected, selectors = []) {
    await page.evaluate(() => {
      window.__selectionCopyEvent = null;
      document.addEventListener('copy', event => { window.__selectionCopyEvent = { trusted: event.isTrusted, target: event.target.nodeName, prevented: event.defaultPrevented }; }, { once: true });
    });
    await page.keyboard.press('Control+c');
    const actual = await page.evaluate(async () => {
      const item = (await navigator.clipboard.read())[0], values = {};
      for (const type of item.types) values[type] = await (await item.getType(type)).text();
      const node = document.createElement('div'); node.innerHTML = values['text/html'] ?? '';
      const r = window.__selectionRefs, selection = getSelection();
      return { values, types: item.types, event: window.__selectionCopyEvent, text: node.textContent,
        tags: [...node.querySelectorAll('*')].map(node => node.localName), html: node.innerHTML,
        forbidden: node.querySelectorAll('button,script,img,svg,summary,details,[class],[data-action],[onclick],[id]').length,
        links: [...node.querySelectorAll('a')].map(node => node.getAttribute('href')),
        preserved: { nodes: r.nodes.every(([node, child]) => node.isConnected && node.firstChild === child), dom: r.stream.innerHTML === r.html,
          selection: selection.anchorNode === r.anchor && selection.focusNode === r.focus && selection.anchorOffset === r.anchorOffset && selection.focusOffset === r.focusOffset,
          focus: document.activeElement === r.active, file: r.file && document.querySelector('[data-pending-files] li') === r.file,
          draft: r.field.value, scroll: r.stream.scrollTop, beforeScroll: r.top } };
    });
    assert.equal(actual.values['text/plain'], expected, name);
    assert.ok(actual.types.includes('text/html'), name);
    assert.ok(actual.event.trusted && actual.event.prevented, name);
    assert.equal(actual.forbidden, 0, name);
    for (const tag of selectors) assert.ok(actual.tags.includes(tag), name + ' missing ' + tag);
    assert.ok(actual.preserved.nodes && actual.preserved.dom && actual.preserved.selection && actual.preserved.focus && actual.preserved.file, name);
    assert.equal(actual.preserved.draft, 'Selection keeps draft 🌏');
    assert.equal(actual.preserved.scroll, actual.preserved.beforeScroll);
    details.native.push({ name, ...actual }); return actual;
  }
  async function synthetic(targetSelector, focusSelector = targetSelector) {
    return page.evaluate(({ targetSelector, focusSelector }) => {
      const target = document.querySelector(targetSelector), focus = document.querySelector(focusSelector);
      focus?.focus({ preventScroll: true });
      const data = new DataTransfer(); data.setData('text/plain', 'passthrough sentinel');
      const event = new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }); target.dispatchEvent(event);
      return { prevented: event.defaultPrevented, text: data.getData('text/plain'), html: data.getData('text/html'), fields: document.querySelectorAll('[data-message-copy-field],[data-code-copy-field]').length };
    }, { targetSelector, focusSelector });
  }
  try {
    await page.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.getElementById('transfer-app')?.dataset.controllerReady === 'true');
    await mount();
    await select(body('rich') + ' > p', 6, body('rich') + ' > p', 10, true, true);
    const half = await nativeCopy('backward half paragraph with body focus', 'bold', ['strong']);
    details.nativeTarget = half.event.target;
    const bodyEvent = await synthetic('body', 'body'); assert.equal(bodyEvent.prevented, true); assert.equal(bodyEvent.text, 'bold');
    details.documentTarget = bodyEvent;
    assert.ok(half.preserved.beforeScroll > 0);
    await select(body('rich') + ' > p', 6, body('rich') + ' > p', 10);
    await page.evaluate(selector => {
      const paragraph = document.querySelector(selector), selection = getSelection();
      const range = document.createRange(); range.setStart(paragraph, 1); range.setEnd(paragraph, 2);
      selection.removeAllRanges(); selection.addRange(range);
      Object.assign(window.__selectionRefs, { anchor: selection.anchorNode, focus: selection.focusNode, anchorOffset: selection.anchorOffset, focusOffset: selection.focusOffset });
    }, body('rich') + ' > p');
    await nativeCopy('element child-index range boundaries', 'bold', ['strong']);

    await select(body('rich') + ' ol li:first-child', 1, body('rich') + ' ol li:last-child', 2);
    await nativeCopy('partial ordered list', 'hree\nFo', ['ol', 'li']);
    await select(body('rich') + ' ol li:last-child', 0, body('rich') + ' ol li:last-child', 4);
    assert.match((await nativeCopy('ordered list retains selected numbering', 'Four')).html, /start="4"/);
    await select(body('rich') + ' a', 0, body('rich') + ' blockquote', 8);
    const link = await nativeCopy('link to quote with emphasis', 'web\n\nquote em', ['a', 'blockquote', 'em']);
    assert.deepEqual(link.links, ['https://example.test/a']);
    const codes = await page.locator(body('rich') + ' .transfer-code').count(); assert.equal(codes, 2);
    await page.locator(body('rich') + ' .transfer-code').nth(0).evaluate(node => node.dataset.selectionCode = 'first');
    await page.locator(body('rich') + ' .transfer-code').nth(1).evaluate(node => node.dataset.selectionCode = 'second');
    const a = '[data-selection-code="first"] pre code', b = '[data-selection-code="second"] pre code';
    await select(a, 6, a, 11); await nativeCopy('highlighted code middle only', 'value', ['pre', 'code']);
    const codeText = 'const value = "<&>";\nnext();\n';
    await select(a, codeText.length - 1, a, codeText.length); await nativeCopy('code trailing newline only', '\n');
    await select(a, 6, b, 8, true); await nativeCopy('backward multiple partial code blocks', 'value = "<&>";\nnext();\n\nprint("二', ['pre', 'code']);
    await select(body('rich') + ' > p', 16, body('rich') + ' > p', 18); await nativeCopy('Unicode scalar intact', '🌏');
    pass('selection trusted native dual MIME keeps partial semantic formatting, ordered numbering, Unicode, highlighted code fragments and trailing newline');

    await select(body('translated') + ' p', 11, body('end') + ' p', 3, true);
    const cross = await nativeCopy('cross translated own mixed file and system rows', 'bold\n\nOwn🌏\nline\n\nMix safe\n\nEnd', ['strong']);
    assert.ok(!/SECRET|nickname|report.pdf|复制|已送达/.test(cross.text));
    await page.locator('[data-message-id="selection-translated"] details').evaluate(node => node.open = true);
    const originalSelector = '[data-message-id="selection-translated"] details .transfer-message-text p';
    await select(originalSelector, 7, originalSelector, 13); await nativeCopy('expanded original independent selection', 'SECRET');
    await select(body('translated') + ' p', 11, body('end') + ' p', 3);
    await nativeCopy('expanded original participates in DOM order', 'bold\n\nCLOSED SECRET 原文\n\nOwn🌏\nline\n\nMix safe\n\nEnd');
    await page.locator('[data-message-id="selection-translated"] details').evaluate(node => node.open = false);
    for (const property of ['hidden', 'display', 'visibility']) {
      await page.locator(body('own')).evaluate((node, property) => { if (property === 'hidden') node.hidden = true; else node.style[property] = property === 'display' ? 'none' : 'hidden'; }, property);
      await select(body('translated') + ' p', 11, body('end') + ' p', 3);
      await nativeCopy('hidden body excluded with ' + property, 'bold\n\nMix safe\n\nEnd');
      await page.locator(body('own')).evaluate(node => { node.hidden = false; node.removeAttribute('style'); });
    }

    for (const mode of ['light', 'dark']) {
      await page.evaluate(mode => document.documentElement.dataset.theme = mode, mode);
      await select(a, 6, a, 11);
      const result = await nativeCopy('neutral code in ' + mode, 'value');
      if (mode === 'light') details.lightHtml = result.values['text/html'];
      else assert.equal(result.values['text/html'], details.lightHtml);
      const path = output + '/selection-' + mode + '.png'; await page.screenshot({ path }); details.screenshots.push(path);
    }
    await page.evaluate(selector => { const a = document.querySelector(selector + ' a'); a.setAttribute('href', 'javascript:alert(1)'); a.setAttribute('onclick', 'unsafe()'); a.style.cssText = 'color:white;background:black;'; }, body('rich'));
    await select(body('rich') + ' a', 0, body('rich') + ' a', 3);
    assert.deepEqual((await nativeCopy('live unsafe attributes discarded', 'web')).links, [null]);
    pass('selection crosses messages without UI or closed originals, includes expanded originals, and exports identical neutral light/dark HTML with safe links');

    for (const selector of ['[data-message-id="selection-file"]', '[data-selection-code="first"] .transfer-code-head', '[data-message-id="selection-translated"] summary']) {
      await page.evaluate(selector => { const r = document.createRange(); r.selectNodeContents(document.querySelector(selector)); getSelection().removeAllRanges(); getSelection().addRange(r); document.activeElement?.blur(); }, selector);
      const result = await synthetic('body', 'body'); assert.equal(result.prevented, false); assert.equal(result.text, 'passthrough sentinel'); details.passthrough.push({ selector, ...result });
    }
    await select(originalSelector, 0, originalSelector, 6);
    assert.equal((await synthetic('body', 'body')).prevented, false);
    await select(body('rich') + ' > p', 6, body('rich') + ' > p', 10);
    await page.evaluate(() => {
      const host = document.createElement('div'); host.id = 'selection-editors';
      host.innerHTML = '<input value="input text"><textarea>textarea text</textarea><div contenteditable="true"><span>editable text</span></div><textarea data-message-copy-field>fallback</textarea><textarea data-code-copy-field>fallback code</textarea>';
      document.body.append(host);
    });
    for (const selector of ['#selection-editors input', '#selection-editors textarea', '#selection-editors [contenteditable]', '#selection-editors [data-message-copy-field]', '#selection-editors [data-code-copy-field]']) {
      const result = await synthetic('body', selector); assert.equal(result.prevented, false); assert.equal(result.text, 'passthrough sentinel'); details.passthrough.push({ selector, ...result });
    }
    for (const tag of ['input', 'textarea']) {
      await select(body('rich') + ' > p', 6, body('rich') + ' > p', 10);
      await page.locator('#selection-editors ' + tag).first().evaluate(node => { node.focus(); node.setSelectionRange(0, 5); });
      await page.keyboard.press('Control+c');
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), tag === 'input' ? 'input' : 'texta');
    }
    await page.locator('#selection-editors [contenteditable]').evaluate(node => {
      node.focus(); const range = document.createRange(); range.selectNodeContents(node);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    });
    await page.keyboard.press('Control+c'); assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'editable text');
    await page.evaluate(() => document.querySelector('#selection-editors').remove());
    await select(body('rich') + ' > p', 6, body('rich') + ' > p', 10);
    await page.evaluate(() => { window.__fixtureCleanup(); });
    const unmounted = await synthetic('body', 'body'); assert.equal(unmounted.prevented, false); details.unmounted = unmounted;
    await mount();
    await select(body('rich') + ' > p', 6, body('rich') + ' > p', 10);
    await nativeCopy('new mount owns selection', 'bold');
    pass('selection listeners release UI-only, closed original, editors and offscreen fallback copy, preserve native input copying and abort with the old mount');
    assert.deepEqual(errors, []); details.errors = errors;
  } finally { await context.close(); }
}
