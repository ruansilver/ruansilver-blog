import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function verifyTransferMessageLayout({ browser, baseUrl, fixture, chatFixture, output, report, pass, textContrast }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await context.route('**/api/transfer/translation', route => route.fulfill({ json: { revision: 0, available: false } }));
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const markdown = '**Mixed 中英**\n\n> 引用中的消息\n\n- 第一项\n- Second item\n\n[查看说明](https://example.test/guide)\n\nhttps://example.test/' + 'long'.repeat(30)
    + '\n\n```js\nconst line = "' + 'wide code '.repeat(18) + '";\n```';
  const message = (id, text, own = false) => ({ id, text, senderId: own ? chatFixture.selfId : 'peer-02', senderName: own ? '我' : '访客', displayedAtMs: 1_790_000_000_000 });
  const state = { ...structuredClone(chatFixture), messages: [
    message('layout-short-received', '收到，Hello。'), message('layout-short-own', '好的，世界。', true),
    message('layout-long-received', markdown),
    { ...message('layout-long-own', markdown, true), translation: { state: 'translated', text: markdown.replace('Mixed 中英', 'Translated 译文') } },
    { ...message('layout-grouped-own', '连续消息原文', true), translation: { state: 'translated', text: 'Grouped translation' },
      textReceipt: { id: 'layout-grouped-own', sequence: 2, text: '连续消息原文', recipients: [] } },
    message('layout-code-first', '```js\n' + 'x'.repeat(160) + '\n```'),
    { ...message('layout-file'), file: structuredClone(chatFixture.messages[1].file) },
    { ...message('layout-system'), system: 'joined' },
  ] };
  const dimensions = [{ width: 320, height: 740 }, { width: 359, height: 740 }, { width: 360, height: 740 },
    { width: 640, height: 740 }, { width: 640, height: 360 }, { width: 1280, height: 860 }];
  const evidence = report.messageLayout = [];
  try {
    await page.goto(baseUrl + '/transfer/');
    for (const viewport of dimensions) {
      await page.setViewportSize(viewport);
      for (const theme of ['dark', 'light']) {
        await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
        await fixture(page, structuredClone(state));
        await page.evaluate(() => document.fonts.ready);
        await page.locator('[data-message-id="layout-long-own"] summary').click();
        const measurements = await page.locator('[data-message-stream]').evaluate(stream => {
          const rect = node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
          return [...stream.querySelectorAll('article:has(> .transfer-message-actions)')].map(row => {
            const body = row.querySelector(':scope > .transfer-message-text'), actions = row.querySelector('.transfer-message-actions');
            const b = rect(body), a = rect(actions), style = getComputedStyle(body);
            const intersects = r => r.left < a.right - 1 && r.right > a.left + 1 && r.top < a.bottom - 1 && r.bottom > a.top + 1;
            const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT), overlaps = [];
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
              if (!node.textContent.trim() || node.parentElement.closest('button,pre')) continue;
              const range = document.createRange(); range.selectNodeContents(node);
              if ([...range.getClientRects()].some(intersects)) overlaps.push(node.textContent.slice(0, 50));
            }
            const code = [...body.querySelectorAll('.transfer-code')].map(node => ({ rect: rect(node),
              intersects: intersects(node.getBoundingClientRect()), width: node.querySelector('pre').clientWidth, scrollWidth: node.querySelector('pre').scrollWidth }));
            const children = [...row.children].filter(node => node.getClientRects().length && !node.matches('.transfer-message-actions'));
            return { id: row.dataset.messageId, own: row.classList.contains('is-own'), body: b, actions: a,
              color: style.backgroundColor, padding: [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft],
              radius: style.borderTopLeftRadius, overlaps, code,
              afterBody: children.filter(node => node.matches('[data-message-delivery],[data-translation-original],[data-translation-feedback],[data-file-content]')).map(rect),
              tail: rect(row).bottom - Math.max(...children.map(node => rect(node).bottom)),
              buttons: [...actions.children].map(rect) };
          });
        });
        for (const item of measurements) {
          assert.notEqual(item.color, 'rgba(0, 0, 0, 0)', JSON.stringify(item));
          assert.equal(item.radius, measurements[0].radius);
          assert.deepEqual(item.padding, measurements[0].padding);
          assert.deepEqual(item.overlaps, [], JSON.stringify(item));
          assert.ok(item.code.every(code => !code.intersects && code.rect.left >= item.body.left && code.rect.right <= item.body.right), JSON.stringify(item));
          assert.ok(item.actions.left >= 0 && item.actions.right <= viewport.width && item.buttons.every(b => b.width >= 44 && b.height >= 44), JSON.stringify(item));
          assert.ok(item.tail < 8, JSON.stringify(item));
          assert.ok(item.afterBody.every(rect => rect.top >= item.body.bottom), JSON.stringify(item));
          assert.ok(Math.abs(item.actions.top - item.body.top) < 1, JSON.stringify(item));
          assert.ok(item.own ? item.actions.right <= item.body.left : item.actions.left >= item.body.right, JSON.stringify(item));
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.deepEqual((await textContrast(page)).filter(sample => sample.ratio < sample.minimum), []);
        assert.equal(await page.locator('[data-message-id="layout-file"] .transfer-message-actions,[data-system-id="layout-system"] .transfer-message-text').count(), 0);
        const longCode = page.locator('[data-message-id="layout-code-first"] pre');
        assert.ok(await longCode.evaluate(node => node.scrollWidth > node.clientWidth));
        for (const id of ['layout-short-received', 'layout-short-own']) {
          const row = page.locator(`[data-message-id="${id}"]`), body = row.locator(':scope > .transfer-message-text');
          await body.scrollIntoViewIfNeeded();
          const textPoint = await body.evaluate(node => {
            const text = node.querySelector('p').firstChild, range = document.createRange();
            range.setStart(text, 0); range.setEnd(text, 1);
            const rect = range.getBoundingClientRect();
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
          });
          await page.mouse.move(textPoint.x, textPoint.y);
          const button = row.getByRole('button', { name: '更多消息操作', exact: true }), b = await button.boundingBox();
          await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 20 });
          assert.equal(await row.locator('.transfer-message-actions').evaluate(node => getComputedStyle(node).opacity), '1');
          await button.click(); await page.getByRole('dialog', { name: '消息操作', exact: true }).waitFor({ state: 'visible' });
          await page.keyboard.press('Escape');
          assert.equal(await button.evaluate(node => document.activeElement === node), true);
        }
        await page.getByRole('textbox', { name: '输入消息', exact: true }).focus();
        await page.mouse.move(0, 0);
        await page.locator('[data-message-id="layout-short-received"]').scrollIntoViewIfNeeded();
        const path = join(output, `message-layout-${theme}-${viewport.width}x${viewport.height}.png`);
        await page.screenshot({ path, animations: 'disabled' });
        report.screenshots.push({ path, kind: 'message-layout', viewport });
        for (const [id, kind] of [['layout-short-received', 'actions'], ['layout-long-own', 'original-code']]) {
          const row = page.locator(`[data-message-id="${id}"]`);
          const target = kind === 'actions' ? row.getByRole('button', { name: '复制消息', exact: true })
            : row.locator('[data-translation-original] .transfer-code');
          await target.scrollIntoViewIfNeeded();
          await row.getByRole('button', { name: '复制消息', exact: true }).focus();
          if (kind === 'original-code') await target.scrollIntoViewIfNeeded();
          const path = join(output, `message-layout-${kind}-${theme}-${viewport.width}x${viewport.height}.png`);
          await page.screenshot({ path, animations: 'disabled' });
          report.screenshots.push({ path, kind: 'message-layout-' + kind, viewport });
        }
        evidence.push({ viewport, theme, measurements });
      }
      pass(`message bubbles/actions: ${viewport.width}x${viewport.height}, both themes, no content obstruction, continuous pointer/menu and compact rows`);
    }
    assert.deepEqual(errors, []);
  } catch (error) {
    await page.screenshot({ path: join(output, 'message-layout-failure.png'), animations: 'disabled' });
    throw error;
  } finally { await context.close(); }
}
