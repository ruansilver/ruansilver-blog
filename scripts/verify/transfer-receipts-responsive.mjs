import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function verifyResponsiveReceipts({ browser, baseUrl, fixture, chatFixture, output, report, pass }) {
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 740 } });
  await context.route('**/api/transfer/translation', route => route.fulfill({ json: { revision: 0, available: false } }));
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const recipients = ['read', 'unread', 'unknown', 'read', 'unread'].map((readStatus, index) => ({
    memberId: `long-peer-${index}`, rtcGeneration: 'receipt-generation', peerConnectionId: index,
    label: '同名长昵称'.repeat(4) + ' 🌏', status: index === 3 ? 'unconfirmed' : index === 4 ? 'unavailable' : 'confirmed',
    readStatus, textReadSupported: readStatus !== 'unknown',
  }));
  const original = '原文 **重点**\n\n> 引用保持可读\n\n- 第一项\n- 第二项\n\n```js\nconst original = "原文";\n```';
  const translated = 'Translated **message**\n\n> Readable quotation\n\n1. First\n2. Second\n\n[Long link](https://example.test/' + 'long'.repeat(30) + ')\n\n```js\nconst translated = "' + 'long code '.repeat(12) + '";\n```';
  const main = { id: 'responsive-receipt', senderId: chatFixture.selfId, senderName: '我', text: original,
    translation: { state: 'translated', text: translated },
    textReceipt: { id: 'responsive-receipt', sequence: 1, text: original, recipients } };
  const state = { ...structuredClone(chatFixture), messages: [
    { id: 'long-received', senderId: 'peer-02', senderName: '同名成员', text: ('收到的长文，和发送回执共同出现在消息流中。\n').repeat(8) },
    structuredClone(chatFixture.messages[1]), main,
    { id: 'short-received', senderId: 'peer-02', senderName: '同名成员', text: '短消息' },
  ] };
  const row = () => page.locator('[data-message-id="responsive-receipt"]');
  const trigger = () => row().locator('[data-receipt-trigger]');
  const panel = () => row().locator('[data-receipt-details]');
  const openState = open => page.waitForFunction(open => {
    const row = document.querySelector('[data-message-id="responsive-receipt"]');
    return row.querySelector('[data-receipt-trigger]').getAttribute('aria-expanded') === String(open)
      && row.querySelector('[data-receipt-details]').matches(':popover-open') === open;
  }, open);
  async function geometry() {
    return panel().evaluate(panel => {
      const rect = panel.getBoundingClientRect(), viewport = visualViewport;
      return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom,
        viewport: { x: viewport.offsetLeft, y: viewport.offsetTop, width: viewport.width, height: viewport.height },
        fits: rect.left >= viewport.offsetLeft && rect.top >= viewport.offsetTop
          && rect.right <= viewport.offsetLeft + viewport.width && rect.bottom <= viewport.offsetTop + viewport.height,
        noHorizontalOverflow: panel.scrollWidth <= panel.clientWidth,
        documentFits: document.documentElement.scrollWidth <= innerWidth,
        scrollHeight: panel.scrollHeight, clientHeight: panel.clientHeight };
    });
  }
  async function shot(name) {
    const path = join(output, name + '.png');
    await page.screenshot({ path, animations: 'disabled' });
    report.screenshots.push({ path, kind: 'responsive-receipt', viewport: page.viewportSize() });
  }
  report.responsiveReceipts = [];
  try {
    await page.goto(baseUrl + '/transfer/');
    for (const viewport of [{ width: 320, height: 740 }, { width: 359, height: 740 }, { width: 360, height: 740 },
      { width: 640, height: 740 }, { width: 640, height: 360 }, { width: 1280, height: 860 }]) {
      await page.setViewportSize(viewport);
      for (const theme of ['dark', 'light']) {
        await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
        await fixture(page, structuredClone(state));
        await page.evaluate(() => document.fonts.ready);
        await page.evaluate(() => {
          window.__receiptCopies = [];
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
            async write(items) { window.__receiptCopies.push(await (await items[0].getType('text/plain')).text()); },
            async writeText(text) { window.__receiptCopies.push(text); },
          } });
        });
        await row().locator('[data-translation-original] summary').tap();
        assert.equal(await row().locator('[data-translation-original]').getAttribute('open'), '');
        await trigger().tap(); await openState(true);
        const bounds = await geometry(), button = await trigger().boundingBox();
        assert.ok(bounds.fits && bounds.noHorizontalOverflow && bounds.documentFits, JSON.stringify(bounds));
        assert.ok(button.width >= 44 && button.height >= 44);
        assert.equal(await panel().locator('[data-receipt-target]').count(), 5);
        assert.equal(new Set(await panel().locator('.transfer-receipt-member-id').allTextContents()).size, 5);
        await shot(`receipts-${theme}-${viewport.width}x${viewport.height}`);
        if (bounds.scrollHeight > bounds.clientHeight) {
          const rect = await panel().boundingBox();
          await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
          await page.mouse.wheel(0, 120);
          await page.waitForFunction(() => document.querySelector('[data-receipt-details]:popover-open').scrollTop > 0);
          await openState(true);
        }
        const actionsBefore = await row().getAttribute('data-message-actions-open');
        await panel().locator('.transfer-receipt-name').last().tap();
        assert.equal(await row().getAttribute('data-message-actions-open'), actionsBefore);
        await openState(true);
        // Updates must retain original expansion, text/selection and an open panel.
        const retained = await page.evaluate(() => {
          const row = document.querySelector('[data-message-id="responsive-receipt"]'), panel = row.querySelector('[data-receipt-details]');
          const text = row.querySelector('.transfer-message-text p').firstChild, range = document.createRange();
          range.setStart(text, 0); range.setEnd(text, 5); getSelection().removeAllRanges(); getSelection().addRange(range);
          const before = { row, panel, text, top: document.querySelector('[data-message-stream]').scrollTop,
            selection: getSelection().toString(), member: panel.querySelector('[data-receipt-target]') };
          const message = window.__fixtureState.messages.find(m => m.id === 'responsive-receipt');
          message.textReceipt.recipients[1].readStatus = 'read';
          window.__transferView.updateMessageReceipt(document.getElementById('transfer-app'), message);
          return { same: row === before.row && panel === before.panel && before.member.isConnected && before.text.isConnected,
            selected: getSelection().toString() === before.selection, top: before.top,
            after: document.querySelector('[data-message-stream]').scrollTop, originalOpen: row.querySelector('details').open };
        });
        assert.ok(retained.same && retained.selected && retained.originalOpen && retained.top === retained.after, JSON.stringify(retained));
        await openState(true);
        await page.evaluate(() => getSelection().removeAllRanges());
        const triggerReachable = await trigger().evaluate(button => {
          const b = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
        });
        assert.equal(triggerReachable, true, 'details must leave their toggle reachable');
        await trigger().tap(); await openState(false);
        const code = row().locator('[data-translation-original] [data-action="copy-message-code"]');
        await code.tap();
        await page.waitForFunction(() => window.__receiptCopies.length === 1);
        assert.equal(await page.evaluate(() => window.__receiptCopies[0]), 'const original = "原文";\n');
        await row().locator('[data-action="copy-message"]').focus();
        await row().locator('[data-action="copy-message"]').click();
        await page.waitForFunction(() => window.__receiptCopies.length === 2);
        assert.equal(await page.evaluate(() => window.__receiptCopies[1]), translated);
        await trigger().focus(); await openState(true);
        await page.keyboard.press('Escape'); await openState(false);
        await row().locator('[data-action="message-more"]').focus();
        await row().locator('[data-action="message-more"]').click();
        await page.getByRole('dialog', { name: '消息操作', exact: true }).waitFor({ state: 'visible' });
        assert.equal(await page.locator('[data-receipt-details]:popover-open').count(), 0);
        await page.getByRole('button', { name: '复制原文', exact: true }).click();
        await page.waitForFunction(() => window.__receiptCopies.length === 3);
        assert.equal(await page.evaluate(() => window.__receiptCopies[2]), original);
        await trigger().scrollIntoViewIfNeeded(); await trigger().focus(); await openState(true);
        await page.evaluate(() => {
          const message = window.__fixtureState.messages.find(m => m.id === 'responsive-receipt');
          message.textReceipt.recipients = [];
          window.__transferView.updateMessageReceipt(document.getElementById('transfer-app'), message);
        });
        await openState(true);
        assert.match(await trigger().getAttribute('aria-label'), /没有接收成员/);
        assert.ok((await geometry()).fits);
        // Removing a live source closes its native top-layer panel and its observer.
        await page.evaluate(() => {
          window.__fixtureState.messages = window.__fixtureState.messages.filter(m => m.id !== 'responsive-receipt');
          window.__transferView.renderMessages(document.getElementById('transfer-app'), window.__fixtureState);
        });
        assert.equal(await page.locator('[data-receipt-details]:popover-open').count(), 0);
        await page.setViewportSize({ ...viewport, height: viewport.height - 1 });
        await page.setViewportSize(viewport);
        report.responsiveReceipts.push({ viewport, theme, bounds, retained, copyBoundary: 'clipboard sink observed; not OS readback' });
      }
      pass(`receipt mixed layout: ${viewport.width}x${viewport.height}, both themes, five identities, overflow, updates, copy/menu and source removal`);
    }
    assert.deepEqual(errors, []);
  } catch (error) {
    await shot('receipts-responsive-failure');
    throw error;
  } finally { await context.close(); }
}
