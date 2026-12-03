import { observeNativeProductDownloads } from './transfer-file-product-observer.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileCatalogUiChecks } from './transfer-file-catalog-ui-checks.mjs';
import { observeChannelPreparation, observeChannelWriter } from './transfer-file-channel-observer.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

export async function verifyFileCatalogProductCleanupUi({ base, owned, downloadPages, items, report, check, out, snapshot }) {
  const pages = [], ids = [];
  const bytes = Buffer.alloc(1024 * 1024 + 23, 71);
  const expected = { sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const row = (index, name) => pages[index].locator('[data-file-presentation=catalog]').filter({ hasText: name }).last();
  const identityKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'requestId', 'requestGeneration', 'requestSequence'];
  const name = '现场资料_中英混排_transfer_取消等待与资源清理说明_2026-final.bin';
  const localHint = '正在清理传输资源';
  const baseSnapshot = snapshot;
  snapshot = async page => ({ ...await baseSnapshot(page), ...await page.evaluate(() => ({
    slots: window.__catalogSlots?.() ?? [],
    writer: { writers: window.__channelWriter.writers, held: window.__channelWriter.held, released: window.__channelWriter.released },
    preparation: { held: window.__channelPreparation.held, released: window.__channelPreparation.released, token: window.__channelPreparation.token },
  })) });
  const { text, send, finishDownload, remember, preserved } = fileCatalogUiChecks({
    pages, ids, downloadPages, items, report, snapshot, expected });
  async function capture(index, theme, width) {
    const page = pages[index], fileRow = row(index, name);
    await page.bringToFront(); await page.setViewportSize({ width, height: 1000 });
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => [...document.querySelectorAll('[data-message-id]')]
      .every(row => row.getAnimations().every(animation => animation.playState === 'finished')), null, { timeout: 5000 });
    await remember(page, fileRow, index === 0 ? fileRow.locator('summary') : fileRow.getByRole('button', { name: '关闭文件', exact: true }));
    const metrics = await fileRow.evaluate(element => {
      const bounds = e => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const visible = e => e.checkVisibility();
      return { row: bounds(element), stream: bounds(document.querySelector('[data-message-stream]')), input: bounds(document.querySelector('textarea')),
        overflow: document.documentElement.scrollWidth > innerWidth + 1, phase: element.dataset.filePhase,
        name: element.querySelector('.transfer-file-identity strong').getAttribute('aria-label'),
        suffix: element.querySelector('[data-file-name-end]').textContent, status: element.querySelector('[data-file-status]').textContent,
        hint: element.querySelector('[data-file-hint]').textContent,
        controls: [...element.querySelectorAll('button,summary')].filter(visible).map(e => ({ label: e.getAttribute('aria-label') ?? e.textContent, action: e.dataset.action, ...bounds(e) })),
        targets: [...element.querySelectorAll('[data-receiver-id]')].map(e => ({ id: e.dataset.receiverId, name: e.firstElementChild.textContent,
          status: e.querySelector('.transfer-meta').textContent, hint: e.querySelector('[data-receiver-hint]').textContent,
          actions: [...e.querySelectorAll('button')].filter(visible).map(b => b.dataset.action) })),
        markdown: document.querySelectorAll('.transfer-message-text strong').length };
    });
    assert.equal(metrics.overflow, false); assert.equal(metrics.name, name); assert.ok(metrics.suffix.endsWith('-final.bin'));
    assert.ok(metrics.row.top >= metrics.stream.top - 1 && metrics.row.bottom <= metrics.stream.bottom + 1, JSON.stringify(metrics));
    assert.ok(metrics.stream.bottom <= metrics.input.top + 1);
    assert.ok(metrics.controls.every(b => b.width >= 43 && b.height >= 43 && b.left >= metrics.row.left - 1 && b.right <= metrics.row.right + 1), JSON.stringify(metrics));
    assert.ok(metrics.markdown > 0);
    const state = await snapshot(page), file = state.rows.find(r => r.file.name === name).file;
    if (index === 0) {
      const good = metrics.targets.find(t => t.id === ids[2]), failed = metrics.targets.find(t => t.id === ids[1]);
      assert.equal(good.status, '已交给对方浏览器'); assert.deepEqual(good.actions, []); assert.equal(good.hint, '');
      assert.equal(failed.status, '传输已取消'); assert.deepEqual(failed.actions, ['retry-file']); assert.equal(failed.hint, '');
      assert.ok(metrics.targets.every(t => t.name));
    } else {
      assert.equal(metrics.phase, index === 1 ? 'cancelled' : 'delivered');
      assert.equal(metrics.status, index === 1 ? '接收已取消' : '已交给浏览器');
      assert.equal(metrics.hint, index === 1 ? localHint : '');
      assert.deepEqual(metrics.controls.map(b => b.action), index === 1 ? ['close-file'] : ['redownload-file', 'close-file']);
      assert.equal(file.memberId, ids[0]); assert.ok(file.intentId && file.requestId && file.transferId);
      assert.equal(state.protecting, index === 1 ? 1 : 0); assert.equal(state.requestActivity, index === 1 ? 1 : 0);
      if (index === 1) {
        assert.equal(file.intentId, report.pending.old.intentId); assert.equal(file.transferId, report.pending.old.transferId);
        assert.equal(file.cleanup, 'pending'); assert.equal(state.slots.filter(s => s.busy).length, 1);
        assert.equal(state.writer.writers[0].released, false); assert.equal(state.writer.writers[0].writes, 0);
        assert.equal(state.reservedBytes, report.pending.pending.reservedBytes);
        assert.equal(state.counters.sinks, 1); assert.equal(state.binaryBytes, 0);
      }
    }
    const screenshot = `${theme}-${width}-${['sender-details', 'receiver-cleanup-pending', 'receiver-delivered'][index]}.png`;
    const stable = await preserved(page);
    await page.screenshot({ path: path.join(out, screenshot), fullPage: true });
    (report.screenshots ??= []).push({ screenshot, theme, width, height: 1000, index, memberId: ids[index], file, metrics, stable });
    check(`cleanup-ui-${theme}-${width}-peer-${index}-actual-state-and-layout`);
  }
  try {
    report.stage = 'cleanup-ui-join';
    for (const [index, chrome] of owned.entries()) {
      const page = await chrome.context.newPage(); pages.push(page); page.setDefaultTimeout(30000);
      await observeNativeProductDownloads(page, report, { index });
      await page.addInitScript(observeChannelPreparation); await page.addInitScript(observeChannelWriter);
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
      await page.evaluate(() => document.fonts.ready);
    }
    report.memberIds = ids;
    await text(0, '这两份资料可以分别接收，取消后请等待资源清理。');
    const other = await send('稍后处理_未选择文件.txt', Buffer.from('Keep this source unselected.'));
    await text(2, '**核对要点**\n\n- 文件状态逐端显示\n- 另一端仍可单独接收\n\n> 交付后请查看浏览器下载列表。');
    const id = await send(name, bytes);
    report.initial = await Promise.all(pages.map(snapshot));
    for (const state of report.initial) {
      assert.deepEqual(state.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
      assert.equal(state.binaryBytes, 0); assert.equal(state.iframes, 0); assert.equal(state.protecting, 0);
    }
    check('cleanup-ui-native-catalogs-mixed-text-and-zero-early-content');
    await pages[0].bringToFront(); await row(0, name).locator('summary').click();
    report.stage = 'cleanup-ui-cancel-preparation';
    await pages[1].evaluate(() => { window.__channelPreparation.armed = true; window.__channelWriter.armed = 'accept'; });
    await pages[1].bringToFront(); await row(1, name).getByRole('button', { name: '接收文件', exact: true }).click();
    await pages[1].waitForFunction(() => window.__channelPreparation.held
      && window.__catalogOwner().fileReceiver.records().some(r => r.state === 'opening'));
    const selected = await snapshot(pages[1]), old = selected.received.find(r => r.source.sourceId === id);
    assert.ok(old.intentId && old.request && old.transferId); assert.equal(old.state, 'opening');
    assert.equal(selected.writer.writers[0].writes, 0); assert.equal(selected.binaryBytes, 0);
    assert.equal(selected.frames.filter(f => f.type === 'file-accept').length, 0);
    assert.equal(selected.slots.filter(s => s.busy).length, 1);
    const offer = selected.frames.find(f => f.type === 'file-offer' && f.direction === 'received' && f.transferId === old.transferId);
    for (const key of identityKeys) assert.equal(offer[key], old.request[key]);
    await remember(pages[0], row(0, name), row(0, name).locator('summary'));
    await row(1, name).getByRole('button', { name: '取消接收', exact: true }).click();
    await pages[1].waitForFunction(id => window.__channelWriter.held && window.__catalogOwner().fileReceiver.records()
      .some(r => r.source.sourceId === id && r.state === 'cancelled' && r.cleanup === 'pending'), id);
    await pages[0].waitForFunction(({ id, memberId }) => window.__catalogOwner().fileSender.get(id).targets
      .some(t => t.memberId === memberId && t.content === 'cancelled' && t.cleanup === 'complete'), { id, memberId: ids[1] });
    report.cancelTransition = await preserved(pages[0]);
    const pending = await snapshot(pages[1]);
    const pendingRecord = pending.received.find(r => r.source.sourceId === id);
    assert.equal(pending.protecting, 1); assert.equal(pending.requestActivity, 1);
    assert.equal(pending.slots.filter(s => s.busy).length, 1);
    assert.equal(pending.writer.writers[0].released, false); assert.equal(pending.writer.writers[0].writes, 0);
    assert.ok(pending.writer.writers[0].settlements.some(s => s.label === 'closed' && s.status === 'rejected' && s.name === 'AbortError'));
    assert.equal(pendingRecord.intentId, old.intentId); assert.deepEqual(pendingRecord.request, old.request);
    assert.ok(pending.reservedBytes > report.initial[1].reservedBytes);
    assert.equal(pending.reservedBytes, selected.reservedBytes);
    const register = pending.downloads.find(d => d.type === 'register' && d.token === selected.preparation.token);
    assert.ok(register); assert.equal(pending.downloads.filter(d => d.type === 'remove' && d.token === register.token).length, 1);
    assert.equal(pending.binaryBytes, 0); assert.equal(pending.frames.filter(f => f.type === 'file-accept').length, 0);
    assert.equal(pending.frames.filter(f => f.type === 'file-delivered').length, 0);
    assert.equal(pending.frames.filter(f => f.type === 'file-cancel' && f.transferId === old.transferId && f.reason === 'cancelled').length, 1);
    const otherRow = row(1, '稍后处理_未选择文件.txt');
    await pages[1].bringToFront();
    const selectOther = otherRow.getByRole('button', { name: '接收文件', exact: true });
    assert.equal(await selectOther.isEnabled(), true);
    await selectOther.click();
    const queued = await snapshot(pages[1]), queuedRecord = queued.received.find(r => r.source.sourceId === other);
    assert.equal(queuedRecord.state, 'queued'); assert.ok(queuedRecord.intentId);
    assert.deepEqual(queuedRecord.source, pending.received.find(r => r.source.sourceId === other).source);
    assert.equal(queuedRecord.request, undefined); assert.equal(queuedRecord.transferId, undefined);
    assert.equal(queuedRecord.cleanup, 'none'); assert.equal(queuedRecord.writtenBytes, 0);
    assert.equal(queued.requestActivity, pending.requestActivity + 1);
    await otherRow.getByRole('button', { name: '取消等待', exact: true }).click();
    const queueCancelled = await snapshot(pages[1]);
    assert.deepEqual(queueCancelled.received.find(r => r.source.sourceId === other), { ...queuedRecord, state: 'cancelled' });
    assert.equal(queueCancelled.requestActivity, pending.requestActivity);
    for (const state of [queued, queueCancelled]) {
      assert.deepEqual(state.received.find(r => r.source.sourceId === id), pendingRecord);
      for (const key of ['counters', 'binaryBytes', 'downloads', 'slots', 'reservedBytes', 'fileActivity', 'protecting'])
        assert.deepEqual(state[key], pending[key], key);
      for (const type of ['file-source-request', 'file-offer', 'file-cancel'])
        assert.equal(state.frames.filter(f => f.type === type).length, pending.frames.filter(f => f.type === type).length);
    }
    report.queueDuringCleanup = { queued, queueCancelled };

    await pages[1].evaluate(() => { window.__channelPreparation.release(); window.__channelPreparation.release(); });
    const late = await snapshot(pages[1]);
    for (const key of ['received', 'counters', 'binaryBytes', 'slots', 'reservedBytes', 'protecting', 'requestActivity'])
      assert.deepEqual(late[key], queueCancelled[key], key);
    report.pending = { selected, old, offer, pending, register, late };
    check('cleanup-ui-real-consumed-cancellation-pending-slot-and-queued-selection-without-new-IO');
    // The other target starts and finishes while the first still owns cleanup.
    const previousGood = (await items(2)).map(item => item.id);
    await pages[2].bringToFront(); await row(2, name).getByRole('button', { name: '接收文件', exact: true }).click();
    await finishDownload(2, name, previousGood);
    const goodBefore = (await snapshot(pages[0])).sources.find(s => s.sourceId === id).targets.find(t => t.memberId === ids[2]);
    const goodDownloads = await items(2);
    assert.equal((await snapshot(pages[1])).received.find(r => r.source.sourceId === id).cleanup, 'pending');
    check('cleanup-ui-other-target-trusted-system-SHA-during-pending-cleanup');
    report.stage = 'cleanup-ui-matrix';
    for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280])
      for (const index of [0, 1, 2]) await capture(index, theme, width);
    assert.equal(report.screenshots.length, 30);
    report.stage = 'cleanup-ui-release-and-retry';
    await remember(pages[1], row(1, name), row(1, name).getByRole('button', { name: '关闭文件', exact: true }));
    await pages[1].evaluate(() => { window.__channelWriter.release(); window.__channelWriter.release(); });
    await pages[1].waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id
      && r.state === 'cancelled' && r.cleanup === 'complete') && !window.__downloadProbe.beforeUnload.size, id);
    report.releaseTransition = await preserved(pages[1]);
    const settled = await snapshot(pages[1]);
    assert.equal(settled.writer.writers[0].released, true); assert.equal(settled.writer.writers[0].releaseCalls, 1);
    assert.equal(settled.slots.filter(s => s.busy).length, 0);
    assert.equal(settled.requestActivity, 0); assert.equal(settled.fileActivity, 0);
    assert.equal(settled.reservedBytes, report.initial[1].reservedBytes);
    assert.equal(settled.received.find(r => r.source.sourceId === id).errorName, undefined);
    assert.equal(await otherRow.getByRole('button', { name: '重试接收文件', exact: true }).isEnabled(), true);
    await pages[1].evaluate(() => { window.__channelPreparation.release(); window.__channelWriter.release(); });
    const lateAfter = await snapshot(pages[1]);
    for (const key of ['received', 'counters', 'binaryBytes', 'slots', 'reservedBytes', 'protecting', 'requestActivity'])
      assert.deepEqual(lateAfter[key], settled[key], key);
    await downloadPages[1].waitForFunction(() => [...document.querySelector('downloads-manager').items_].every(i => i.state !== 0), null, { polling: 100 });
    const cancelledEvent = report.downloadEvents.find(e => e.index === 1 && e.url.includes(register.token));
    assert.ok(cancelledEvent);
    assert.ok(report.downloadCompletions.some(e => e.index === 1 && e.guid === cancelledEvent.guid && e.state === 'canceled'));
    assert.equal((await items(1)).filter(i => i.state === 2).length, 0);
    report.cancelledDownload = { event: cancelledEvent, items: await items(1) };
    const previous = (await items(1)).map(i => i.id);
    await pages[1].bringToFront(); const retry = row(1, name).getByRole('button', { name: '重试接收文件', exact: true });
    await retry.focus(); await retry.press('Enter'); await finishDownload(1, name, previous);
    const recovered = (await snapshot(pages[1])).received.find(r => r.source.sourceId === id);
    assert.notEqual(recovered.intentId, old.intentId); assert.notEqual(recovered.transferId, old.transferId);
    assert.notEqual(recovered.request.requestId, old.request.requestId); assert.deepEqual(recovered.source, old.source);
    assert.equal(recovered.errorName, undefined); assert.equal(recovered.errorStage, undefined);
    assert.deepEqual((await snapshot(pages[0])).sources.find(s => s.sourceId === id).targets.find(t => t.memberId === ids[2]), goodBefore);
    assert.deepEqual(await items(2), goodDownloads);
    const untouched = (await snapshot(pages[2])).received.find(r => r.source.sourceId === other);
    assert.equal(untouched.state, 'idle'); assert.equal(untouched.intentId, undefined); assert.equal(untouched.transferId, undefined);
    assert.deepEqual((await snapshot(pages[1])).received.find(r => r.source.sourceId === other),
      { ...queuedRecord, state: 'cancelled' });
    await text(1, '清理完成后已重新接收，另一端不用重复接收。');
    report.recovery = { settled, lateAfter, recovered, goodBefore, goodDownloads, browserItems: await items(1) };
    check('cleanup-ui-real-release-restores-admission-trusted-new-request-and-second-system-SHA');
    assert.equal(report.downloads.length, 2); report.final = await Promise.all(pages.map(snapshot));
  } catch (error) {
    report.failureSnapshots = await Promise.all(pages.map(page => snapshot(page).catch(() => null)));
    for (const [index, page] of pages.entries()) await page.screenshot({ path: path.join(out, `failure-peer-${index}.png`), fullPage: true }).catch(() => {});
    throw error;
  } finally {
    for (const page of pages) await page.evaluate(() => { window.__channelWriter?.release?.(); window.__channelPreparation?.release?.(); }).catch(() => {});
    for (const page of pages) {
      try {
        if (await page.locator('#transfer-app[data-screen=chat]').count()) { await page.bringToFront(); await exitTransferRoom(page); }
        await page.waitForFunction(() => window.__catalogResources.usedBytes === 0 && !window.__downloadProbe.beforeUnload.size
          && window.__downloadProbe.channels.every(c => c.readyState === 'closed'));
        report.cleanup.push(await page.evaluate(() => ({ reservedBytes: window.__catalogResources.usedBytes,
          protecting: window.__downloadProbe.beforeUnload.size, iframes: document.querySelectorAll('iframe').length })));
      } catch (error) { report.errors.push({ stage: 'cleanup-ui-cleanup', message: error.message }); }
      await page.close();
    }
  }
}
