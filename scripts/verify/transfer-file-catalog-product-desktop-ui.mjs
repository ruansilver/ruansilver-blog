import { observeNativeProductDownloads } from './transfer-file-product-observer.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileCatalogUiChecks } from './transfer-file-catalog-ui-checks.mjs';
import { observeChannelPreparation } from './transfer-file-channel-observer.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

// Actual product messages and owners. Only the real SW consumed callback is
// briefly held to make a preparation cancellation reachable through the UI.
export async function verifyFileCatalogProductDesktopUi({ base, owned, downloadPages, items, report, check, out, snapshot }) {
  const pages = [], ids = [];
  const name = '现场资料_中英混排_transfer_桌面交互与逐端接收说明_2026-final.bin';
  const otherName = '稍后接收_独立资料.txt';
  const receiptText = '这份资料可以分别接收，详情中可核对每位成员的回执。';
  const bytes = Buffer.alloc(1024 * 1024 + 29, 73);
  const expected = { sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const { text, send, finishDownload } = fileCatalogUiChecks({ pages, ids, downloadPages, items, report, snapshot, expected });
  const fileRow = (index, fileName = name) => pages[index].locator('[data-file-presentation=catalog]').filter({ hasText: fileName }).last();
  let receiptId;
  const receiptRow = () => pages[0].locator(`[data-message-id="${receiptId}"]`);
  const trigger = () => receiptRow().locator('[data-receipt-trigger]');
  const panel = () => receiptRow().locator('[data-receipt-details]');
  const focused = locator => locator.evaluate(e => document.activeElement === e);
  async function openState(open) {
    await pages[0].waitForFunction(({ id, open }) => {
      const row = [...document.querySelectorAll('[data-message-id]')].find(e => e.dataset.messageId === id);
      return row?.querySelector('[data-receipt-trigger]').getAttribute('aria-expanded') === String(open)
        && row.querySelector('[data-receipt-details]').matches(':popover-open') === open;
    }, { id: receiptId, open });
  }
  async function tabTo(index, locator, label) {
    const page = pages[index];
    await page.bringToFront(); await page.getByLabel('输入消息').click();
    let count = 0;
    while (!await focused(locator) && count < 100) { await page.keyboard.press('Shift+Tab'); count++; }
    assert.equal(await focused(locator), true, `${label} reachable through actual Tab order`);
    assert.ok(count > 0);
    (report.tabTraversals ??= []).push({ index, label, key: 'Shift+Tab', count });
  }
  async function remember(index, excluded = []) {
    await pages[index].evaluate(excluded => {
      window.__desktopNodes = [...document.querySelectorAll('[data-message-id]')].filter(row => !excluded.includes(row.dataset.messageId))
        .map(row => ({ row, id: row.dataset.messageId, time: row.querySelector('time'), timeText: row.querySelector('time')?.textContent }));
    }, excluded);
  }
  async function preserved(index) {
    assert.equal(await pages[index].evaluate(() => window.__desktopNodes.every(({ row, id, time, timeText }) => row.isConnected
      && [...document.querySelectorAll('[data-message-id]')].find(e => e.dataset.messageId === id) === row
      && row.querySelector('time') === time && row.querySelector('time')?.textContent === timeText)), true);
  }
  async function capture(kind, theme, width) {
    const page = pages[0], locator = kind === 'file-details' ? fileRow(0) : receiptRow();
    const metrics = await locator.evaluate((element, kind) => {
      const bounds = e => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const stream = document.querySelector('[data-message-stream]');
      const target = kind === 'file-details' ? element : element.querySelector('[data-receipt-trigger]');
      const details = kind === 'receipt' ? element.querySelector('[data-receipt-details]') : null;
      return { row: bounds(element), target: bounds(target), stream: bounds(stream), input: bounds(document.querySelector('textarea')),
        top: stream.scrollTop, bottomGap: stream.scrollHeight - stream.clientHeight - stream.scrollTop,
        overflow: document.documentElement.scrollWidth > innerWidth + 1,
        name: element.querySelector('.transfer-file-identity strong')?.getAttribute('aria-label'),
        suffix: element.querySelector('[data-file-name-end]')?.textContent,
        open: kind === 'file-details' ? element.querySelector('details').open : details.matches(':popover-open'),
        panel: details ? bounds(details) : null,
        targets: [...element.querySelectorAll('[data-receipt-target]')].map(e => ({ id: e.dataset.memberId,
          ack: e.querySelector('[data-receipt-ack]').dataset.receiptAck, read: e.querySelector('[data-receipt-read]').dataset.receiptRead,
          name: e.querySelector('.transfer-receipt-name').textContent })),
        controls: [...element.querySelectorAll('button,summary')].filter(e => e.checkVisibility()).map(e => ({
          label: e.getAttribute('aria-label') ?? e.textContent, action: e.dataset.action, ...bounds(e) })) };
    }, kind);
    assert.equal(metrics.overflow, false); assert.equal(metrics.open, true);
    assert.ok(metrics.target.top >= metrics.stream.top - 1 && metrics.target.bottom <= metrics.stream.bottom + 1, JSON.stringify(metrics));
    assert.ok(metrics.stream.bottom <= metrics.input.top + 1);
    assert.ok(metrics.controls.every(b => b.width >= 44 && b.height >= 44 && b.left >= -1 && b.right <= width + 1), JSON.stringify(metrics));
    if (kind === 'file-details') { assert.equal(metrics.name, name); assert.ok(metrics.suffix.endsWith('-final.bin')); }
    else {
      assert.ok(metrics.panel.left >= -1 && metrics.panel.right <= width + 1 && metrics.panel.top >= -1 && metrics.panel.bottom <= metrics.input.top + 1, JSON.stringify(metrics));
      assert.deepEqual(metrics.targets.map(t => t.id).sort(), ids.slice(1).sort());
      assert.ok(metrics.targets.every(t => t.name && t.ack === 'confirmed' && t.read === 'read'));
    }
    await preserved(0);
    const screenshot = `${theme}-${width}-${kind}.png`;
    await page.screenshot({ path: path.join(out, screenshot), fullPage: true });
    (report.screenshots ??= []).push({ screenshot, theme, width, height: 1000, kind, metrics });
    check(`desktop-ui-${theme}-${width}-${kind}-geometry-and-stable-nodes`);
  }
  async function interactions(theme, width) {
    const page = pages[0], summary = fileRow(0).locator('summary'), details = fileRow(0).locator('details');
    await page.bringToFront(); await page.setViewportSize({ width, height: 1000 });
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => [...document.querySelectorAll('[data-message-id]')].every(e => e.getAnimations().every(a => a.playState === 'finished')));
    await remember(0);
    if (await details.evaluate(e => e.open)) await summary.click();
    await summary.click(); assert.equal(await details.evaluate(e => e.open), true);
    await summary.click(); assert.equal(await details.evaluate(e => e.open), false);
    await tabTo(0, summary, `${theme}/${width}/file-summary`);
    await page.keyboard.press('Enter'); assert.equal(await details.evaluate(e => e.open), true);
    await page.keyboard.press('Escape'); assert.equal(await details.evaluate(e => e.open), true);
    assert.equal(await focused(summary), true);
    await page.keyboard.press('Enter'); assert.equal(await details.evaluate(e => e.open), false);
    await page.keyboard.press('Enter'); assert.equal(await details.evaluate(e => e.open), true);
    await fileRow(0).scrollIntoViewIfNeeded(); await capture('file-details', theme, width);
    await summary.click(); assert.equal(await details.evaluate(e => e.open), false);
    check(`desktop-ui-${theme}-${width}-native-details-mouse-Tab-Enter-Escape`);

    await page.getByLabel('输入消息').click(); await trigger().hover(); await openState(true);
    const b = await trigger().boundingBox(), p = await panel().boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.move(p.x + p.width / 2, p.y + p.height / 2, { steps: 14 }); await openState(true);
    // Wait across the real 140ms close timer while hovering panel content.
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 180))); await openState(true);
    const leftAtMs = await page.evaluate(() => performance.now());
    await page.mouse.move(8, 8); await openState(false);
    (report.hoverClosures ??= []).push({ theme, width, elapsedMs: await page.evaluate(at => performance.now() - at, leftAtMs) });
    await tabTo(0, trigger(), `${theme}/${width}/receipt`); await openState(true);
    await page.keyboard.press('Enter'); await openState(true);
    await page.keyboard.press('Escape'); await openState(false); assert.equal(await focused(trigger()), true);
    await page.keyboard.press('Enter'); await openState(true);
    await page.keyboard.press('Enter'); await openState(false);
    await page.keyboard.press('Enter'); await openState(true);
    await page.keyboard.press('Tab'); await openState(false); assert.equal(await focused(trigger()), false);
    await trigger().click(); await openState(true);
    await trigger().click(); await openState(false);
    await trigger().click(); await openState(true);
    await page.mouse.move(8, 8); await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 180))); await openState(true);
    await panel().locator('.transfer-receipt-name').first().click(); await openState(true);
    await page.getByLabel('输入消息').click(); await openState(false); assert.equal(await focused(page.getByLabel('输入消息')), true);
    await trigger().click(); await openState(true);
    await downloadPages[0].bringToFront();
    await page.waitForFunction(() => document.visibilityState === 'hidden'); await openState(false);
    await page.bringToFront(); await page.waitForFunction(() => document.visibilityState === 'visible');
    await trigger().click(); await openState(true); await capture('receipt', theme, width);
    await page.getByLabel('输入消息').click(); await openState(false);
    check(`desktop-ui-${theme}-${width}-receipt-hover-gap-keyboard-pin-outside-and-hidden-dismissal`);
  }
  try {
    report.stage = 'desktop-ui-join';
    for (const [index, chrome] of owned.entries()) {
      const page = await chrome.context.newPage(); pages.push(page); page.setDefaultTimeout(30000);
      await observeNativeProductDownloads(page, report, { index });
      await page.addInitScript(observeChannelPreparation);
      await page.addInitScript(() => {
        window.__desktopEvents = [];
        for (const type of ['keydown', 'click', 'pointerdown', 'visibilitychange']) document.addEventListener(type, event => {
          const target = event.target instanceof Element ? event.target : null;
          window.__desktopEvents.push({ type, key: event.key, trusted: event.isTrusted, pointerType: event.pointerType,
            action: target?.closest('[data-action]')?.getAttribute('data-action'), tag: target?.tagName,
            receipt: Boolean(target?.closest('[data-receipt-trigger]')), memberId: target?.closest('[data-member-id]')?.getAttribute('data-member-id'),
            row: target?.closest('[data-message-id]')?.getAttribute('data-message-id'), visibility: document.visibilityState, atMs: performance.now() });
        }, true);
      });
      page.on('pageerror', error => report.errors.push({ index, message: error.message }));
      await page.goto(base + '/transfer/'); await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    }
    await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
    await pages[0].waitForSelector('#transfer-app[data-screen=chat]');
    const roomCode = await readTransferRoomCode(pages[0]);
    for (const page of pages.slice(1)) { await page.bringToFront(); await page.getByLabel('房间码', { exact: true }).fill(roomCode); }
    for (const page of pages) {
      await page.waitForFunction(() => [...window.__catalogOwner().fileCapabilities.values()].filter(v => v.ready).length === 2);
      ids.push(await page.evaluate(() => window.__catalogOwner().view.selfId));
    }
    report.memberIds = ids;
    const other = await send(otherName, Buffer.from('Independent source remains unselected.'));
    await text(2, '**资料核对**\n\n- 按需要选择文件\n- 操作只影响所选接收方');
    await text(0, receiptText);
    receiptId = await pages[0].evaluate(value => window.__catalogOwner().view.messages.find(m => m.text === value).id, receiptText);
    const id = await send(name, bytes);
    report.initial = await Promise.all(pages.map(snapshot));
    for (const state of report.initial) {
      assert.deepEqual(state.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
      assert.equal(state.binaryBytes, 0); assert.equal(state.iframes, 0); assert.equal(state.protecting, 0);
    }
    check('desktop-ui-real-catalogs-two-target-text-ACK-read-and-zero-early-content');
    report.stage = 'desktop-ui-matrix';
    for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280]) await interactions(theme, width);
    assert.equal(report.screenshots.length, 20);

    report.stage = 'desktop-ui-target-actions';
    for (const page of pages) await page.setViewportSize({ width: 1280, height: 1000 });
    const previousGood = (await items(2)).map(i => i.id);
    await pages[2].bringToFront(); await fileRow(2).getByRole('button', { name: '接收文件', exact: true }).click();
    await finishDownload(2, name, previousGood);
    const good = (await snapshot(pages[0])).sources.find(s => s.sourceId === id).targets.find(t => t.memberId === ids[2]);
    const goodDownloads = await items(2), old = (await snapshot(pages[1])).received.find(r => r.source.sourceId === id);
    await pages[0].bringToFront(); await fileRow(0).locator('summary').click();
    const cancel = fileRow(0).locator(`[data-action=cancel-file][data-member-id="${ids[1]}"]`);
    await tabTo(0, cancel, 'cancel-one-unselected-target'); await pages[0].keyboard.press('Enter');
    await pages[0].waitForFunction(({ id, memberId }) => window.__catalogOwner().fileSender.get(id).targets.some(t =>
      t.memberId === memberId && t.closure === 'acknowledged'), { id, memberId: ids[1] });
    await pages[1].waitForFunction(id => !window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id && r.available), id);
    assert.equal((await snapshot(pages[1])).counters.sinks, 0);
    await fileRow(0).locator(`[data-action=retry-file][data-member-id="${ids[1]}"]`).click();
    await pages[1].waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id && r.available && r.state === 'idle'), id);
    const renewed = (await snapshot(pages[1])).received.find(r => r.source.sourceId === id && r.available);
    assert.ok(renewed.source.sourceSequence > old.source.sourceSequence); assert.equal(renewed.intentId, undefined);
    assert.equal((await snapshot(pages[1])).counters.sinks, 0);
    check('desktop-ui-keyboard-target-cancel-and-mouse-renotify-new-source-zero-early-sink');

    await pages[1].evaluate(() => { window.__channelPreparation.armed = true; });
    await tabTo(1, fileRow(1).getByRole('button', { name: '接收文件', exact: true }), 'receive-new-notification');
    await pages[1].keyboard.press('Enter');
    await pages[1].waitForFunction(id => window.__channelPreparation.held && window.__catalogOwner().fileReceiver.records()
      .some(r => r.source.sourceId === id && r.available && r.state === 'opening'), id);
    const opening = (await snapshot(pages[1])).received.find(r => r.source.sourceId === id && r.available);
    assert.ok(opening.intentId && opening.request && opening.transferId);
    await fileRow(1).getByRole('button', { name: '取消接收', exact: true }).click();
    await pages[1].waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id
      && r.available && r.state === 'cancelled' && r.cleanup === 'complete'), id);
    await pages[1].evaluate(() => window.__channelPreparation.release());
    const cancelled = await snapshot(pages[1]);
    assert.equal(cancelled.protecting, 0); assert.equal(cancelled.requestActivity, 0); assert.equal(cancelled.binaryBytes, 0);
    const previousRetry = (await items(1)).map(i => i.id);
    await tabTo(1, fileRow(1).getByRole('button', { name: '重试接收文件', exact: true }), 'retry-cancelled-reception');
    await pages[1].keyboard.press('Enter'); await finishDownload(1, name, previousRetry);
    const recovered = (await snapshot(pages[1])).received.find(r => r.source.sourceId === id && r.available);
    assert.notEqual(recovered.intentId, opening.intentId); assert.notEqual(recovered.request.requestId, opening.request.requestId);
    assert.notEqual(recovered.transferId, opening.transferId); assert.deepEqual(recovered.source, opening.source);
    assert.deepEqual((await snapshot(pages[0])).sources.find(s => s.sourceId === id).targets.find(t => t.memberId === ids[2]), good);
    assert.deepEqual(await items(2), goodDownloads);
    report.actions = { old, renewed, opening, cancelled, recovered, good, goodDownloads };
    check('desktop-ui-receive-cancel-keyboard-retry-new-intent-request-transfer-two-system-SHA');

    report.stage = 'desktop-ui-close-focus';
    const receivedRowId = await fileRow(1).getAttribute('data-message-id');
    await remember(1, [receivedRowId]);
    await pages[1].bringToFront(); await fileRow(1).getByRole('button', { name: '关闭文件', exact: true }).click();
    assert.equal(await pages[1].locator('[data-message-id]').evaluateAll((rows, id) => rows.filter(e => e.dataset.messageId === id).length, receivedRowId), 0);
    assert.equal(await focused(pages[1].getByLabel('输入消息')), true); await preserved(1);
    const sentRowId = await fileRow(0).getAttribute('data-message-id');
    await remember(0, [sentRowId]); await remember(2);
    await pages[2].bringToFront(); await pages[2].getByLabel('输入消息').click();
    await tabTo(0, fileRow(0).getByRole('button', { name: '关闭文件', exact: true }), 'close-sender-row');
    await pages[0].keyboard.press('Enter');
    assert.equal(await pages[0].locator('[data-message-id]').evaluateAll((rows, id) => rows.filter(e => e.dataset.messageId === id).length, sentRowId), 0);
    assert.equal(await focused(pages[0].getByLabel('输入消息')), true); await preserved(0);
    await pages[2].waitForFunction(id => !window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id && r.available), id);
    assert.equal(await focused(pages[2].getByLabel('输入消息')), true); await preserved(2);
    for (const page of pages.slice(1)) {
      const r = (await snapshot(page)).received.find(r => r.source.sourceId === other);
      assert.equal(r.state, 'idle'); assert.equal(r.intentId, undefined);
    }
    report.final = await Promise.all(pages.map(snapshot));
    check('desktop-ui-mouse-receiver-keyboard-sender-close-restores-input-other-nodes-and-focus');
    report.inputEvents = await Promise.all(pages.map(page => page.evaluate(() => window.__desktopEvents)));
    assert.ok(report.inputEvents.flat().every(e => e.trusted));
    for (const key of ['Tab', 'Enter', 'Escape']) assert.ok(report.inputEvents[0].some(e => e.type === 'keydown' && e.key === key));
    assert.ok(report.inputEvents[0].some(e => e.pointerType === 'mouse'));
    assert.ok(report.inputEvents[0].filter(e => e.type === 'visibilitychange' && e.visibility === 'hidden').length >= 10);
    assert.equal(report.downloads.length, 2);
    check('desktop-ui-native-trusted-input-and-document-hidden-events-recorded');
  } catch (error) {
    report.failureSnapshots = await Promise.all(pages.map(page => snapshot(page).catch(() => null)));
    report.inputEvents = await Promise.all(pages.map(page => page.evaluate(() => window.__desktopEvents).catch(() => [])));
    for (const [index, page] of pages.entries()) await page.screenshot({ path: path.join(out, `failure-peer-${index}.png`), fullPage: true }).catch(() => {});
    throw error;
  } finally {
    for (const page of pages) await page.evaluate(() => {
      if (!window.__channelPreparation?.released) window.__channelPreparation?.release?.();
    }).catch(() => {});
    for (const page of pages) {
      try {
        if (await page.locator('#transfer-app[data-screen=chat]').count()) { await page.bringToFront(); await exitTransferRoom(page); }
        await page.waitForFunction(() => window.__catalogResources.usedBytes === 0 && !window.__downloadProbe.beforeUnload.size
          && window.__downloadProbe.channels.every(c => c.readyState === 'closed'));
        report.cleanup.push(await page.evaluate(() => ({ reservedBytes: window.__catalogResources.usedBytes,
          protecting: window.__downloadProbe.beforeUnload.size, iframes: document.querySelectorAll('iframe').length })));
      } catch (error) { report.errors.push({ stage: 'desktop-ui-cleanup', message: error.message }); }
      await page.close();
    }
  }
}
