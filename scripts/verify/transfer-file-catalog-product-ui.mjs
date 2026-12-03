import { observeNativeProductDownloads } from './transfer-file-product-observer.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { hashFile } from './transfer-file-product-download-browser.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

// Stable states only. All mutations are trusted UI actions; the shared observer
// exposes actual owner identities and counters without replacing their behavior.
export async function verifyFileCatalogProductUi({ base, owned, downloadPages, items, report, check, out, snapshot }) {
  const pages = [], ids = [];
  const mainName = '现场资料_中英混排_transfer_完整目录与逐端交付说明_2026-final.pdf';
  const otherName = '稍后任选_第二份说明.txt';
  const bytes = Buffer.from('%PDF-1.4\n' + 'Transfer UI verification\n'.repeat(12000));
  const fileRow = (index, name = mainName) => pages[index].locator('[data-file-presentation=catalog]').filter({ hasText: name });
  const textMessage = (page, text) => page.evaluate(text => window.__catalogOwner().view.messages.find(m => m.text === text), text);
  async function text(from, value) {
    const page = pages[from];
    await page.bringToFront(); await page.getByLabel('输入消息').fill(value); await page.getByLabel('输入消息').press('Enter');
    await page.waitForFunction(value => window.__catalogOwner().view.messages.some(m => m.text === value
      && m.textReceipt?.recipients.length === 2 && m.textReceipt.recipients.every(t => t.status === 'confirmed')), value);
    for (const index of [0, 1, 2].filter(index => index !== from)) {
      await pages[index].waitForFunction(value => window.__catalogOwner().view.messages.some(m => m.text === value), value);
      await pages[index].bringToFront(); await pages[index].mouse.move(80, 120); await pages[index].mouse.move(160, 180);
    }
    await page.waitForFunction(value => window.__catalogOwner().view.messages.some(m => m.text === value
      && m.textReceipt.recipients.every(t => t.readStatus === 'read')), value);
    const message = await textMessage(page, value);
    assert.deepEqual(message.textReceipt.recipients.map(t => t.memberId).sort(), ids.filter((_, index) => index !== from).sort());
    (report.textReceipts ??= []).push({ from, message });
    return message.id;
  }
  async function send(name, buffer) {
    await pages[0].bringToFront();
    await pages[0].getByLabel('选择文件', { exact: true }).setInputFiles({ name, mimeType: name.endsWith('.pdf') ? 'application/pdf' : 'text/plain', buffer });
    await pages[0].getByRole('button', { name: '发送', exact: true }).click();
    await pages[0].waitForFunction(name => {
      const message = window.__catalogOwner().view.messages.find(m => m.file?.name === name);
      return message && window.__catalogOwner().fileSender.get(message.file.sourceId).targets.every(t => t.notification === 'notified');
    }, name);
    for (const page of pages.slice(1)) await page.waitForFunction(name => window.__catalogOwner().fileReceiver.records().some(r => r.source.name === name && r.available), name);
    return pages[0].evaluate(name => window.__catalogOwner().view.messages.find(m => m.file?.name === name).file.sourceId, name);
  }
  async function receive(action) {
    const previous = new Set((await items(1)).map(item => item.id));
    const before = (await snapshot(pages[1])).rows.find(row => row.file.name === mainName);
    await pages[1].bringToFront(); await fileRow(1).getByRole('button', { name: action, exact: true }).click();
    await pages[1].waitForFunction(id => window.__catalogOwner().view.messages.find(m => m.id === id)?.file.phase === 'delivered', before.id);
    await downloadPages[1].waitForFunction(ids => Array.from(document.querySelector('downloads-manager')?.items_ ?? []).some(item => item.state === 2 && !ids.includes(item.id)), [...previous], { polling: 100 });
    const item = (await items(1)).find(item => item.state === 2 && !previous.has(item.id));
    const actual = await hashFile(item.filePath), expected = { sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    assert.deepEqual(actual, expected);
    const state = await snapshot(pages[1]), file = state.rows.find(row => row.id === before.id).file;
    const offer = state.frames.find(frame => frame.direction === 'received' && frame.type === 'file-offer' && frame.transferId === file.transferId);
    for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence', 'requestId', 'requestGeneration', 'requestSequence']) assert.equal(offer[key], file[key]);
    assert.equal(offer.version, 5);
    if (before.file.intentId) { assert.notEqual(file.intentId, before.file.intentId); assert.notEqual(file.transferId, before.file.transferId); }
    const gesture = await pages[1].evaluate(() => window.__downloadProbe.clicks.at(-1));
    assert.equal(gesture.trusted, true); assert.equal(gesture.active, true);
    await pages[0].waitForFunction(({ sourceId, memberId, transferId }) => window.__catalogOwner().fileSender.get(sourceId).targets
      .some(t => t.memberId === memberId && t.content === 'delivered' && t.cleanup === 'complete' && t.transferId === transferId),
    { sourceId: file.sourceId, memberId: ids[1], transferId: file.transferId });
    const event = report.downloadEvents.find(event => event.index === 1 && event.url === item.url);
    assert.ok(event); assert.ok(report.downloadCompletions.some(done => done.index === 1 && done.guid === event.guid && done.state === 'completed'));
    report.downloads.push({ action, item, actual, expected, file, offer, gesture, event });
    check(`stable-ui-${action}-default-SW-system-SHA-and-exact-identity`);
  }
  async function capture(index, theme, width) {
    const page = pages[index], row = fileRow(index);
    await page.bringToFront(); await page.setViewportSize({ width, height: 1000 });
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await page.evaluate(() => document.fonts.ready);
    const id = await row.getAttribute('data-message-id');
    await page.waitForFunction(id => {
      const row = Array.from(document.querySelectorAll('[data-message-id]')).find(row => row.dataset.messageId === id);
      return row && row.getAnimations().every(animation => animation.playState === 'finished');
    }, id, { timeout: 5000 });
    await row.scrollIntoViewIfNeeded();
    const metrics = await row.evaluate(element => {
      const bounds = e => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const stream = document.querySelector('[data-message-stream]');
      const visible = e => e.checkVisibility();
      return { row: bounds(element), stream: bounds(stream), input: bounds(document.querySelector('textarea')), scrollTop: stream.scrollTop,
        overflow: document.documentElement.scrollWidth > innerWidth + 1, phase: element.dataset.filePhase,
        name: element.querySelector('.transfer-file-identity strong').getAttribute('aria-label'),
        suffix: element.querySelector('[data-file-name-end]').textContent, status: element.querySelector('[data-file-status]').textContent,
        controls: [...element.querySelectorAll('button,summary')].filter(visible).map(e => ({ label: e.getAttribute('aria-label') ?? e.textContent, ...bounds(e) })),
        targets: [...element.querySelectorAll('[data-receiver-id]')].map(e => ({ id: e.dataset.receiverId, name: e.firstElementChild.textContent,
          status: e.querySelector('.transfer-meta').textContent, hint: e.querySelector('[data-receiver-hint]').textContent,
          actions: [...e.querySelectorAll('button')].filter(visible).map(b => b.dataset.action) })),
        markdown: document.querySelectorAll('.transfer-message-text strong').length,
        fileRows: [...document.querySelectorAll('[data-file-presentation=catalog]')].map(e => ({ id: e.dataset.messageId, phase: e.dataset.filePhase })),
      };
    });
    assert.equal(metrics.overflow, false); assert.equal(metrics.name, mainName); assert.ok(metrics.suffix.endsWith('-final.pdf'));
    assert.ok(metrics.row.top >= metrics.stream.top - 1 && metrics.row.bottom <= metrics.stream.bottom + 1, JSON.stringify(metrics));
    assert.ok(metrics.stream.bottom <= metrics.input.top + 1, JSON.stringify(metrics));
    assert.ok(metrics.controls.every(b => b.width >= 43 && b.height >= 43 && b.left >= metrics.row.left - 1 && b.right <= metrics.row.right + 1), JSON.stringify(metrics));
    assert.ok(metrics.markdown > 0);
    assert.equal(metrics.phase, ['partial', 'delivered', 'declined'][index]);
    if (index === 0) {
      const delivered = metrics.targets.find(t => t.id === ids[1]), idle = metrics.targets.find(t => t.id === ids[2]);
      assert.equal(delivered.status, '已交给对方浏览器'); assert.deepEqual(delivered.actions, []);
      assert.equal(idle.status, '已通知，等待对方选择'); assert.deepEqual(idle.actions, ['cancel-file']);
      assert.ok(metrics.targets.every(t => t.name && !t.hint));
    }
    const screenshot = `${theme}-${width}-${['sender-details', 'receiver-delivered', 'receiver-declined'][index]}.png`;
    await page.screenshot({ path: path.join(out, screenshot), fullPage: true });
    (report.screenshots ??= []).push({ screenshot, theme, width, height: 1000, index, memberId: ids[index], messageId: id, metrics });
    check(`stable-ui-${theme}-${width}-peer-${index}-layout-and-real-state`);
  }
  try {
    report.stage = 'stable-ui-join';
    for (const [index, chrome] of owned.entries()) {
      const page = await chrome.context.newPage(); pages.push(page); page.setDefaultTimeout(30000);
      await observeNativeProductDownloads(page, report, { index });
      page.on('pageerror', error => report.errors.push({ index, message: error.message }));
      await page.goto(base + '/transfer/'); await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    }
    await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
    await pages[0].waitForSelector('#transfer-app[data-screen=chat]');
    const roomCode = await readTransferRoomCode(pages[0]);
    for (const page of pages.slice(1)) { await page.bringToFront(); await page.getByLabel('房间码', { exact: true }).fill(roomCode); }
    for (const page of pages) {
      await page.waitForFunction(() => Array.from(window.__catalogOwner().fileCapabilities.values()).filter(v => v.ready).length === 2);
      ids.push(await page.evaluate(() => window.__catalogOwner().view.selfId));
    }
    const firstText = await text(0, '资料已备好，请按需要选择。');
    const main = await send(mainName, bytes);
    await text(2, '**核对要点**\n\n- 文件通知已收到\n- Transfer 内容按需接收\n\n> 交给浏览器后，请核对下载列表。');
    const other = await send(otherName, Buffer.from('Independent file remains unselected.'));
    await text(1, '第二份稍后处理。');
    report.initial = await Promise.all(pages.map(snapshot));
    for (const state of report.initial) {
      assert.deepEqual(state.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
      assert.equal(state.binaryBytes, 0); assert.equal(state.downloads.length, 0); assert.equal(state.iframes, 0); assert.equal(state.protecting, 0);
    }
    check('stable-ui-native-catalogs-and-interleaved-markdown-exact-text-ACK-read-zero-content');
    await pages[0].bringToFront(); await fileRow(0).locator('summary').click();
    assert.equal(await fileRow(0).locator('details').evaluate(e => e.open), true);
    await fileRow(0).locator('summary').press('Enter');
    assert.equal(await fileRow(0).locator('details').evaluate(e => e.open), false);
    await fileRow(0).locator('summary').press('Enter');
    await pages[2].bringToFront(); await fileRow(2).getByRole('button', { name: '暂不接收文件', exact: true }).click();
    await pages[2].waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id && r.state === 'declined'), main);
    await pages[0].bringToFront(); await fileRow(0).locator('summary').focus();
    for (const page of pages) await page.evaluate(() => {
      window.__stableUiNodes = [...document.querySelectorAll('[data-message-id]')].map(row => ({ row, id: row.dataset.messageId,
        time: row.querySelector('time'), timeText: row.querySelector('time')?.textContent }));
    });
    report.stage = 'stable-ui-delivery';
    await receive('接收文件'); await receive('再次下载文件');
    for (const page of pages) assert.equal(await page.evaluate(() => window.__stableUiNodes.every(({ row, id, time, timeText }) => row.isConnected
      && [...document.querySelectorAll('[data-message-id]')].find(e => e.dataset.messageId === id) === row
      && row.querySelector('time') === time && row.querySelector('time')?.textContent === timeText)), true);
    assert.equal(await fileRow(0).locator('summary').evaluate(e => document.activeElement === e), true);
    assert.equal((await snapshot(pages[2])).counters.sinks, 0);
    const final = await Promise.all(pages.map(snapshot));
    for (const state of final.slice(1)) assert.equal(state.received.find(r => r.source.sourceId === other).state, 'idle');
    report.final = final; report.memberIds = ids;
    check('stable-ui-redownload-keeps-other-target-unselected-source-row-time-and-sender-focus');
    report.stage = 'stable-ui-matrix';
    for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280]) for (const index of [0, 1, 2]) await capture(index, theme, width);
    assert.equal(report.screenshots.length, 30);
    assert.equal((await textMessage(pages[0], '资料已备好，请按需要选择。')).id, firstText);
  } catch (error) {
    report.failureSnapshots = await Promise.all(pages.map(page => snapshot(page).catch(() => null)));
    for (const [index, page] of pages.entries()) await page.screenshot({ path: path.join(out, `failure-peer-${index}.png`), fullPage: true }).catch(() => {});
    throw error;
  } finally {
    for (const page of pages) {
      try {
        if (await page.locator('#transfer-app[data-screen=chat]').count()) { await page.bringToFront(); await exitTransferRoom(page); }
        await page.waitForFunction(() => window.__catalogResources.usedBytes === 0 && window.__downloadProbe.beforeUnload.size === 0
          && window.__downloadProbe.channels.every(c => c.readyState === 'closed'));
        report.cleanup.push(await page.evaluate(() => ({ reservedBytes: window.__catalogResources.usedBytes,
          protecting: window.__downloadProbe.beforeUnload.size, iframes: document.querySelectorAll('iframe').length })));
      } catch (error) { report.errors.push({ stage: 'stable-ui-cleanup', message: error.message }); }
      await page.close();
    }
  }
}
