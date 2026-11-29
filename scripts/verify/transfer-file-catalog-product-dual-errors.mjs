import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileCatalogUiChecks } from './transfer-file-catalog-ui-checks.mjs';
import { failNextWrite } from './transfer-file-catalog-product-failure-ui.mjs';
import { observeChannelWriter } from './transfer-file-channel-observer.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

export async function verifyFileCatalogProductDualErrors({ base, owned, downloadPages, items, report, check, out, snapshot }) {
  const pages = [], ids = [];
  const bytes = Buffer.alloc(1024 * 1024 + 23, 71);
  const expected = { sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const name = '现场资料_中英混排_transfer_写入与清理双错误说明_2026-final.bin';
  const row = (index, title = name) => pages[index].locator('[data-file-presentation=catalog]').filter({ hasText: title }).last();
  const baseSnapshot = snapshot;
  snapshot = async page => ({ ...await baseSnapshot(page), ...await page.evaluate(() => ({
    slots: window.__catalogSlots?.() ?? [], sessionFailures: window.__catalogSessionFailures ?? [], diagnostics: window.__dualDiagnostics,
    writer: window.__channelWriter.writers,
    writeFailure: window.__failureUiWrite ? { ...window.__failureUiWrite, release: undefined } : null,
  })) });
  const { text, send, finishDownload, remember, preserved } = fileCatalogUiChecks({ pages, ids, downloadPages, items, report, snapshot, expected });
  async function sendFromThird(title) {
    await pages[2].bringToFront();
    await pages[2].getByLabel('选择文件', { exact: true }).setInputFiles({ name: title,
      mimeType: 'text/plain', buffer: Buffer.from('A live peer cannot bypass failed cleanup.') });
    await pages[2].getByRole('button', { name: '发送', exact: true }).click();
    await pages[1].waitForFunction(name => window.__catalogOwner().fileReceiver.records()
      .some(r => r.source.name === name && r.available && r.state === 'idle'), title);
  }
  try {
    report.stage = 'dual-errors-join';
    for (const [index, chrome] of owned.entries()) {
      const page = await chrome.context.newPage(); pages.push(page); page.setDefaultTimeout(30000);
      await page.addInitScript(observeChannelWriter);
      await page.addInitScript(() => {
        window.__dualDiagnostics = [];
        const original = console.error;
        console.error = (...args) => {
          if (args[0] === 'Transfer file operation failed') window.__dualDiagnostics.push({ ...args[1] });
          return Reflect.apply(original, console, args);
        };
      });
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
    report.memberIds = ids;
    await text(0, '文件分别接收，错误和资源清理状态分别记录。');
    const other = await send('稍后处理_未选择文件.txt', Buffer.from('Keep this source unselected.'));
    await text(2, '**核对要点**\n\n- 文件状态逐端显示\n- 另一端仍可独立接收\n\n> 请检查浏览器下载列表。');
    const healthyExisting = '第三端已有通知_验证全局清理屏障.txt';
    await sendFromThird(healthyExisting);
    const id = await send(name, bytes);
    report.initial = await Promise.all(pages.map(snapshot));
    for (const state of report.initial) {
      assert.deepEqual(state.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
      assert.equal(state.binaryBytes, 0); assert.equal(state.iframes, 0); assert.equal(state.protecting, 0);
    }
    check('dual-errors-native-catalogs-and-zero-early-content');
    await pages[0].bringToFront(); await row(0).locator('summary').click();
    report.stage = 'dual-errors-native-write-and-release';
    // Arm getWriter first; failNextWrite delegates to that writer's release
    // wrapper, preserving the original pre-release fault and real closed state.
    await pages[1].evaluate(() => { window.__channelWriter.armed = 'release-failed'; window.__channelWriter.release(); });
    await failNextWrite(pages[1]);
    await pages[1].bringToFront(); await row(1).getByRole('button', { name: '接收文件', exact: true }).click();
    await pages[1].waitForFunction(() => window.__failureUiWrite.hits === 1);
    await remember(pages[0], row(0), row(0).locator('summary'));
    await remember(pages[1], row(1), row(1).getByRole('button', { name: '关闭文件', exact: true }));
    await pages[1].evaluate(() => window.__failureUiWrite.release());
    await pages[1].waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id
      && r.state === 'failed' && r.cleanup === 'failed'), id);
    await pages[0].waitForFunction(({ id, memberId }) => window.__catalogOwner().fileSender.get(id).targets
      .some(t => t.memberId === memberId && t.content === 'failed' && t.cleanup === 'complete'), { id, memberId: ids[1] });
    report.failureTransition = await Promise.all(pages.slice(0, 2).map(preserved));
    const states = await Promise.all(pages.map(snapshot)), state = states[1];
    const failed = state.received.find(r => r.source.sourceId === id);
    const target = states[0].sources.find(s => s.sourceId === id).targets.find(t => t.memberId === ids[1]);
    report.dualFailure = { states, failed, target };
    assert.equal(failed.errorStage, 'receive-write'); assert.equal(failed.errorName, 'QuotaExceededError');
    assert.equal(failed.writtenBytes, 0); assert.equal(target.errorStage, undefined); assert.equal(target.errorName, undefined);
    const boundary = state.sessionFailures.find(e => e.transferId === failed.transferId && e.stage === 'receive-write');
    assert.deepEqual(boundary, { transferId: failed.transferId, stage: 'receive-write', name: 'AggregateError',
      cause: 'QuotaExceededError', errors: ['QuotaExceededError', 'SecurityError'] });
    assert.ok(state.diagnostics.some(d => d.stage === 'receive-write' && d.name === 'QuotaExceededError'));
    assert.ok(state.diagnostics.some(d => d.stage === 'file-cleanup' && d.name === 'SecurityError'));
    assert.ok(!state.diagnostics.some(d => d.stage === 'receive-write' && d.name === 'SecurityError'));
    assert.equal(state.writer.length, 1); const writer = state.writer[0];
    assert.equal(writer.writes, 1); assert.equal(writer.nativeWrittenBytes, 0); assert.equal(writer.released, false);
    assert.equal(writer.releaseCalls, 1); assert.equal(writer.nativeReleaseCalled, false); assert.equal(writer.releaseFailure, 'SecurityError');
    assert.ok(writer.settlements.some(s => s.label === 'closed' && s.status === 'rejected' && s.name === 'AbortError'));
    assert.equal(state.writeFailure.hits, 1); assert.equal(state.writeFailure.closedError, 'AbortError');
    assert.equal(state.writeFailure.releaseCalls, 1); assert.ok(state.writeFailure.heldMs < 15000);
    const offer = state.frames.find(f => f.type === 'file-offer' && f.direction === 'received' && f.transferId === failed.transferId);
    for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence', 'requestId', 'requestGeneration', 'requestSequence'])
      assert.equal(offer[key], failed.request[key]);
    assert.equal(state.slots.filter(s => s.busy).length, 1); assert.ok(state.reservedBytes > report.initial[1].reservedBytes);
    assert.equal(state.protecting, 1); assert.equal(state.requestActivity, 1);
    assert.equal(state.frames.filter(f => f.type === 'file-delivered').length, 0);
    const cancelled = state.frames.filter(f => f.type === 'file-cancel' && f.transferId === failed.transferId);
    assert.equal(cancelled.length, 1); assert.equal(cancelled[0].reason, 'failed');
    const register = state.downloads.find(d => d.type === 'register');
    assert.equal(state.downloads.filter(d => d.type === 'remove' && d.token === register.token).length, 1);
    await downloadPages[1].waitForFunction(() => [...document.querySelector('downloads-manager').items_].every(i => i.state !== 0), null, { polling: 100 });
    const event = report.downloadEvents.find(e => e.index === 1 && e.url.includes(register.token));
    assert.ok(event); assert.ok(report.downloadCompletions.some(e => e.index === 1 && e.guid === event.guid && e.state === 'canceled'));
    assert.equal((await items(1)).filter(i => i.state === 2).length, 0);
    report.dualFailure = { ...report.dualFailure, boundary, offer, register, event, browserItems: await items(1) };
    check('dual-errors-original-write-error-independent-cleanup-error-and-retained-native-resources');
    report.stage = 'dual-errors-other-target';
    const previous = (await items(2)).map(i => i.id);
    await pages[2].bringToFront(); await row(2).getByRole('button', { name: '接收文件', exact: true }).click();
    await finishDownload(2, name, previous);
    await text(1, '此端清理失败，另一端仍可接收，文字正常。');
    // Existing and fresh sources on the still-live third peer distinguish the
    // global cleanup barrier from the failed sender's revoked directory.
    const healthyName = '第三端新通知_验证全局清理屏障.txt';
    await sendFromThird(healthyName);
    assert.equal(await row(1, healthyName).getByRole('button', { name: '接收文件', exact: true }).isEnabled(), false);
    assert.equal(await row(1, healthyExisting).getByRole('button', { name: '接收文件', exact: true }).isEnabled(), false);
    const after = await snapshot(pages[1]);
    assert.equal(after.received.find(r => r.source.sourceId === id).errorName, 'QuotaExceededError');
    assert.equal(after.received.find(r => r.source.sourceId === id).cleanup, 'failed');
    assert.equal(after.slots.filter(s => s.busy).length, 1); assert.equal(after.reservedBytes, state.reservedBytes);
    assert.equal(after.counters.sinks, 1); assert.equal(after.protecting, 1); assert.equal(after.requestActivity, 1);
    assert.equal(await row(1).getByRole('button', { name: '重试接收文件', exact: true }).count(), 0);
    const otherRow = row(1, '稍后处理_未选择文件.txt');
    assert.equal(await otherRow.getByRole('button', { name: '接收文件', exact: true }).count(), 0);
    const untouched = after.received.find(r => r.source.sourceId === other);
    assert.equal(untouched?.intentId, undefined); assert.equal(untouched?.transferId, undefined);
    assert.equal(after.frames.filter(f => f.type === 'file-source-request' && f.sourceId === other).length, 0);
    for (const sourceName of [healthyExisting, healthyName]) {
      const unselected = after.received.find(r => r.source.name === sourceName);
      assert.equal(unselected.intentId, undefined); assert.equal(unselected.transferId, undefined);
      assert.equal(after.frames.filter(f => f.type === 'file-source-request' && f.sourceId === unselected.source.sourceId).length, 0);
    }
    report.afterHealthyTarget = after;
    check('dual-errors-failed-admission-stays-sealed-during-independent-system-SHA-and-text-ACK-read');
    report.stage = 'dual-errors-purpose-screenshots';
    for (const [index, page] of pages.entries()) {
      await page.bringToFront(); await page.setViewportSize({ width: 1280, height: 1000 });
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await page.evaluate(() => document.fonts.ready);
      await row(index).scrollIntoViewIfNeeded();
      const screenshot = `dual-errors-peer-${index}.png`;
      await page.screenshot({ path: path.join(out, screenshot), fullPage: true });
      (report.screenshots ??= []).push({ screenshot, index, theme: 'dark', width: 1280, height: 1000, scope: 'purpose-only' });
    }
    report.final = await Promise.all(pages.map(snapshot)); assert.equal(report.downloads.length, 1);
  } catch (error) {
    report.failureSnapshots = await Promise.all(pages.map(page => snapshot(page).catch(() => null)));
    throw error;
  } finally {
    for (const page of pages) await page.evaluate(() => { window.__failureUiWrite?.release?.(); window.__channelWriter?.release?.(); }).catch(() => {});
    for (const [index, page] of pages.entries()) {
      try {
        const beforeExit = await snapshot(page);
        if (await page.locator('#transfer-app[data-screen=chat]').count()) { await page.bringToFront(); await exitTransferRoom(page); }
        await page.waitForFunction(() => window.__downloadProbe.channels.every(c => c.readyState === 'closed'));
        if (index !== 1) await page.waitForFunction(() => window.__catalogResources.usedBytes === 0 && !window.__downloadProbe.beforeUnload.size);
        const afterExit = await page.evaluate(() => ({ reservedBytes: window.__catalogResources.usedBytes,
          protecting: window.__downloadProbe.beforeUnload.size, slots: window.__catalogSlots?.() ?? [],
          diagnostics: window.__dualDiagnostics, writer: window.__channelWriter.writers,
          channels: window.__downloadProbe.channels.map(c => c.readyState) }));
        if (beforeExit.received.some(r => r.cleanup === 'failed')) {
          assert.ok(afterExit.reservedBytes > 0); assert.equal(afterExit.slots.filter(s => s.busy).length, 1);
          assert.ok(afterExit.diagnostics.some(d => ['receive-cleanup', 'rtc-dispose'].includes(d.stage) && d.name === 'SecurityError'));
        }
        report.cleanup.push({ index, beforeExit, afterExit, retainedFailure: beforeExit.received.some(r => r.cleanup === 'failed'),
          boundary: 'Page/Chrome closure is test teardown, not successful product cleanup.' });
      } catch (error) { report.errors.push({ stage: 'dual-errors-teardown', index, message: error.message }); }
      await page.close();
    }
  }
}
