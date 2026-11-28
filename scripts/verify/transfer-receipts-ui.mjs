import assert from 'node:assert/strict';
import { join } from 'node:path';
import { verifyResponsiveReceipts } from './transfer-receipts-responsive.mjs';

export async function verifyTransferReceipts({ browser, baseUrl, fixture, chatFixture, output, report, pass, textContrast }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/api/transfer/translation', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ revision: 0, available: false }),
  }));
  const target = (index, status = 'confirmed', readStatus = 'unread') => ({
    memberId: `peer-${index}`, rtcGeneration: 'send-generation', peerConnectionId: index,
    label: '同名成员', status, readStatus, textReadSupported: readStatus !== 'unknown',
  });
  const message = { id: 'receipt-message', senderId: chatFixture.selfId, senderName: '我',
    text: '这条消息的接收确认和已读，各自保留。', displayedAtMs: 1790000000000,
    textReceipt: { id: 'receipt-message', sequence: 1, text: 'receipt', recipients: [target(2), target(3)] } };
  const state = { ...chatFixture, messages: [message] };
  const row = () => page.locator('[data-message-id="receipt-message"]');
  const trigger = () => row().locator('[data-receipt-trigger]');
  const panel = () => row().locator('[data-receipt-details]');
  async function update(recipients) {
    await page.evaluate(recipients => {
      const message = window.__fixtureState.messages.find(message => message.id === 'receipt-message');
      message.textReceipt.recipients = recipients;
      window.__transferView.updateMessageReceipt(document.getElementById('transfer-app'), message);
    }, recipients);
  }
  async function openState(open) {
    await page.waitForFunction(open => document.querySelector('[data-receipt-trigger]')?.getAttribute('aria-expanded') === String(open)
      && document.querySelector('[data-receipt-details]')?.matches(':popover-open') === open, open);
  }
  try {
    await page.goto(baseUrl + '/transfer/');
    await fixture(page, structuredClone(state));
    await page.evaluate(() => document.fonts.ready);
    const combinations = [
      ['received', [target(2), target(3)], '已读 0/2'],
      ['partial-read', [target(2, 'confirmed', 'read'), target(3)], '已读 1/2'],
      ['read', [target(2, 'confirmed', 'read'), target(3, 'confirmed', 'read')], '已读 2/2'],
      ['queued', [target(2, 'queued')], '1 人等待确认'],
      ['unconfirmed', [target(2, 'unconfirmed')], '1 人未确认接收'],
      ['unconfirmed', [target(2, 'unconfirmed', 'read')], '已读 1/1'],
      ['unavailable', [target(2, 'unavailable'), target(3, 'confirmed', 'read')], '1 人未发送'],
      ['unknown', [target(2, 'confirmed', 'unknown')], '1 人已读不可获知'],
      ['empty', [], '没有接收成员'],
    ];
    for (const [expected, recipients, label] of combinations) {
      await update(recipients);
      assert.equal(await row().locator('[data-message-delivery]').getAttribute('data-receipt-state'), expected);
      assert.ok((await trigger().getAttribute('aria-label')).includes(label));
      assert.equal(await row().locator('[data-receipt-target]').count(), recipients.length);
      assert.equal(await trigger().locator('svg').getAttribute('aria-hidden'), 'true');
      for (const recipient of recipients) {
        const item = row().locator(`[data-receipt-target][data-member-id="${recipient.memberId}"]`);
        assert.equal(await item.locator('[data-receipt-ack]').getAttribute('data-receipt-ack'), recipient.status);
        assert.equal(await item.locator('[data-receipt-read]').getAttribute('data-receipt-read'), recipient.readStatus);
      }
    }
    pass('receipt UI: nine ACK/read combinations, empty/unknown/failure and unconfirmed + read stay distinct');
    await update([target(2), target(3)]);
    assert.deepEqual(await row().locator('.transfer-receipt-member-id').allTextContents(), ['ID peer-2', 'ID peer-3']);
    await trigger().hover(); await openState(true);
    await panel().hover(); await openState(true);
    // Go through the physical gap, rather than teleporting straight to content.
    const b = await trigger().boundingBox(), p = await panel().boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.move(p.x + p.width / 2, p.y + p.height / 2, { steps: 14 });
    await openState(true);
    await page.mouse.move(8, 8); await openState(false);
    pass('receipt UI: hover opens, crossing into details keeps it visible, leaving dismisses');

    await page.getByLabel('输入消息').focus();
    // Reach the receipt with actual keyboard traversal, preserving real Tab order.
    for (let count = 0; count < 20 && !await trigger().evaluate(element => element === document.activeElement); count++) await page.keyboard.press('Shift+Tab');
    assert.equal(await trigger().evaluate(element => element === document.activeElement), true);
    await openState(true);
    await page.keyboard.press('Enter'); await openState(true);
    await page.keyboard.press('Escape'); await openState(false);
    assert.equal(await trigger().evaluate(element => element === document.activeElement), true);
    await page.keyboard.press('Enter'); await openState(true);
    await page.keyboard.press('Enter'); await openState(false);
    await page.keyboard.press('Enter'); await openState(true);
    await page.keyboard.press('Tab');
    await openState(false);
    assert.equal(await trigger().evaluate(element => element === document.activeElement), false);
    pass('receipt UI: keyboard focus, Enter pin/toggle, Escape focus retention and Tab dismissal');

    await trigger().click(); await openState(true);
    await page.getByLabel('输入消息').click(); await openState(false);
    assert.equal(await page.getByLabel('输入消息').evaluate(element => element === document.activeElement), true);
    pass('receipt UI: outside click closes without stealing the new focus');

    const history = Array.from({ length: 30 }, (_, index) => ({ id: `receipt-history-${index}`, senderId: 'peer-02', senderName: '同名成员',
      text: `阅读位置 ${index}\n回执变化不能移动这段历史。`, displayedAtMs: 1790000000000 + index * 1000 }));
    await fixture(page, { ...structuredClone(state), messages: [...history.slice(0, 20), structuredClone(message), ...history.slice(20)] });
    await trigger().scrollIntoViewIfNeeded();
    await page.locator('[data-message-stream]').hover();
    const beforeWheel = await page.locator('[data-message-stream]').evaluate(stream => stream.scrollTop);
    await page.mouse.wheel(0, -20);
    await page.waitForFunction(top => document.querySelector('[data-message-stream]').scrollTop === top - 20
      && !document.querySelector('[data-action=latest]').hidden, beforeWheel);
    await trigger().focus(); await openState(true);
    await page.evaluate(() => {
      const row = document.querySelector('[data-message-id="receipt-message"]'), text = row.querySelector('.transfer-message-text p').firstChild;
      const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, 5);
      const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
      window.__receiptRetained = { row, text, button: row.querySelector('[data-receipt-trigger]'), panel: row.querySelector('[data-receipt-details]'),
        member: row.querySelector('[data-receipt-target]'), selection: selection.toString(), scroll: document.querySelector('[data-message-stream]').scrollTop };
    });
    await update([target(2, 'unconfirmed', 'read'), target(3)]);
    await openState(true);
    const retained = await page.evaluate(() => {
      const saved = window.__receiptRetained;
      return { row: saved.row === document.querySelector('[data-message-id="receipt-message"]'), text: saved.text.isConnected,
        focus: saved.button === document.activeElement, open: saved.panel.matches(':popover-open'), member: saved.member.isConnected,
        selection: getSelection().toString() === saved.selection, scroll: { before: saved.scroll, after: document.querySelector('[data-message-stream]').scrollTop } };
    });
    assert.ok(retained.row && retained.text && retained.focus && retained.open && retained.member && retained.selection && retained.scroll.before === retained.scroll.after, JSON.stringify(retained));
    await page.evaluate(() => {
      window.__receiptMutations = [];
      window.__receiptObserver = new MutationObserver(records => window.__receiptMutations.push(...records));
      window.__receiptObserver.observe(document.querySelector('[data-message-id="receipt-message"]'), { subtree: true, attributes: true, attributeOldValue: true, childList: true, characterData: true });
    });
    await update([target(2, 'unconfirmed', 'read'), target(3)]);
    const mutations = await page.evaluate(() => window.__receiptMutations.map(record => ({ type: record.type, attribute: record.attributeName,
      before: record.oldValue, after: record.target.getAttribute?.(record.attributeName), target: record.target.className })));
    assert.deepEqual(mutations, [], JSON.stringify(mutations));
    await page.evaluate(() => window.__receiptObserver.disconnect());
    pass('receipt UI: updates preserve open details, DOM, member identity, focus, selection and scroll; unchanged facts mutate nothing');

    await fixture(page, structuredClone(state));
    await update([target(2, 'unconfirmed', 'read'), target(3)]);
    await page.evaluate(() => getSelection().removeAllRanges());
    for (const theme of ['dark', 'light']) {
      await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      await update([target(2, 'unconfirmed', 'read'), target(3)]);
      await trigger().focus(); await openState(true);
      const bounds = await panel().boundingBox();
      assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 1280 && bounds.y + bounds.height <= 860);
      const samples = await textContrast(page);
      assert.ok(samples.every(sample => sample.ratio >= sample.minimum), JSON.stringify(samples.filter(sample => sample.ratio < sample.minimum)));
      const path = join(output, `receipts-${theme}-desktop.png`);
      await page.screenshot({ path, animations: 'disabled' });
      report.screenshots.push({ path, kind: 'receipt-desktop', viewport: page.viewportSize() });
      await page.keyboard.press('Escape'); await openState(false);
      const closedPath = join(output, `receipts-${theme}-closed.png`);
      await page.screenshot({ path: closedPath, animations: 'disabled' });
      report.screenshots.push({ path: closedPath, kind: 'receipt-desktop-closed', viewport: page.viewportSize() });
      await update([target(2, 'confirmed', 'read'), target(3, 'confirmed', 'read')]);
      const readPath = join(output, `receipts-${theme}-read.png`);
      await page.screenshot({ path: readPath, animations: 'disabled' });
      report.screenshots.push({ path: readPath, kind: 'receipt-desktop-read', viewport: page.viewportSize() });
      await page.keyboard.press('Enter'); await openState(true);
    }
    pass('receipt UI: both desktop themes keep details in viewport with readable text contrast');

    await page.evaluate(() => { window.__fixtureCleanup(); });
    assert.equal(await page.locator('[data-receipt-details]:popover-open').count(), 0);
    await fixture(page, structuredClone(state));
    await page.mouse.move(8, 8); await openState(false);
    await trigger().hover(); await openState(true);
    await page.keyboard.press('Escape'); await openState(false);
    assert.deepEqual(errors, []);
    pass('receipt UI: cleanup/remount leaves no old popover or callback');
    const touchContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      await touchContext.route('**/api/transfer/translation', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ revision: 0, available: false }) }));
      const touchPage = await touchContext.newPage();
      await touchPage.goto(baseUrl + '/transfer/'); await fixture(touchPage, structuredClone(state));
      await touchPage.evaluate(() => {
        window.__receiptTouchEvents = [];
        for (const type of ['focusin', 'focusout', 'click']) document.addEventListener(type, event => window.__receiptTouchEvents.push({
          type, target: event.target.className, related: event.relatedTarget?.className ?? null }), true);
      });
      const touchRow = touchPage.locator('[data-message-id="receipt-message"]');
      await touchRow.locator('[data-receipt-trigger]').tap();
      await touchRow.locator('[data-receipt-details]').waitFor({ state: 'visible' });
      await touchRow.locator('.transfer-receipt-name').first().tap();
      assert.equal(await touchRow.getAttribute('data-message-actions-open'), null, 'reading receipt details must not toggle message actions');
      assert.equal(await touchRow.locator('[data-receipt-trigger]').getAttribute('aria-expanded'), 'true');
      await touchRow.locator('[data-receipt-trigger]').tap();
      report.receiptTouchEvents = await touchPage.evaluate(() => window.__receiptTouchEvents);
      assert.equal(await touchRow.locator('[data-receipt-trigger]').getAttribute('aria-expanded'), 'false', JSON.stringify(report.receiptTouchEvents));
      await touchRow.locator('[data-receipt-details]').waitFor({ state: 'hidden' });
      await touchRow.locator('[data-receipt-trigger]').tap();
      await touchRow.locator('[data-receipt-details]').waitFor({ state: 'visible' });
      await touchRow.locator('.transfer-receipt-name').first().tap();
      await touchPage.getByLabel('输入消息').tap();
      await touchRow.locator('[data-receipt-details]').waitFor({ state: 'hidden' });
      await touchPage.waitForFunction(() => document.querySelector('[data-receipt-trigger]')?.getAttribute('aria-expanded') === 'false');
      pass('receipt UI: emulated tap pins/toggles details and reading the panel does not toggle message actions (not a physical-device claim)');
    } finally { await touchContext.close(); }
    await verifyResponsiveReceipts({ browser, baseUrl, fixture, chatFixture, output, report, pass });
  } finally { await context.close(); }
}
