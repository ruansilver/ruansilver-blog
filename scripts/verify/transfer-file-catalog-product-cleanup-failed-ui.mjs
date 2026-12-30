import { observeNativeProductDownloads } from './transfer-file-product-observer.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { observeAdmissionPage, oldAttachments, readyPeers, verifyNewMemberFiles, verifyRetiredPeers } from './transfer-file-product-admission.mjs';
import { fileCatalogUiChecks } from './transfer-file-catalog-ui-checks.mjs';
import { failNextWrite } from './transfer-file-catalog-product-failure-ui.mjs';
import { observeChannelPreparation, observeChannelWriter } from './transfer-file-channel-observer.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

export async function verifyFileCatalogProductCleanupFailedUi({ base, owned, downloadPages, items, report, check, out, snapshot, cancelled = false }) {
  const pages = [], ids = [];
  const bytes = Buffer.alloc(1024 * 1024 + 23, 71);
  const expected = { sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const mode = cancelled ? 'cancel-cleanup-failed' : 'dual-errors';
  const name = `现场资料_中英混排_transfer_${cancelled ? '取消后资源清理失败说明' : '写入与清理双错误说明'}_2026-final.bin`;
  const originalState = cancelled ? 'cancelled' : 'failed';
  const cleanupErrorName = cancelled ? 'AggregateError' : 'SecurityError';
  const recordErrorName = cancelled ? 'AggregateError' : 'QuotaExceededError';
  const localHint = '传输资源清理失败，请退出房间后重试；' + (cancelled
    ? '文件连接暂时不可用，请双方退出房间后重新加入'
    : '文件写入失败，请检查浏览器下载记录和保存位置后重试');
  const row = (index, title = name) => pages[index].locator('[data-file-presentation=catalog]').filter({ hasText: title }).last();
  const baseSnapshot = snapshot;
  snapshot = async page => ({ ...await baseSnapshot(page), ...await page.evaluate(() => ({
    slots: window.__catalogSlots?.() ?? [], sessionFailures: window.__catalogSessionFailures ?? [], diagnostics: window.__dualDiagnostics,
    writer: window.__channelWriter.writers,
    preparation: { held: window.__channelPreparation.held, released: window.__channelPreparation.released, token: window.__channelPreparation.token },
    writeFailure: window.__failureUiWrite ? { ...window.__failureUiWrite, release: undefined } : null,
  })) });
  const { text, send, finishDownload, remember, preserved } = fileCatalogUiChecks({ pages, ids, downloadPages, items, report, snapshot, expected });
  async function capture(index, theme, width) {
    const page = pages[index], fileRow = row(index);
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
      assert.equal(failed.status, (cancelled ? '传输已取消' : '传输失败') + ' · 文件连接不可用');
      assert.deepEqual(failed.actions, []);
      assert.equal(failed.hint, '文件连接已关闭，请双方退出房间后重新加入');
      assert.ok(metrics.targets.every(t => t.name));
    } else {
      assert.equal(metrics.phase, index === 1 ? originalState : 'delivered');
      assert.equal(metrics.status, index === 1 ? (cancelled ? '接收已取消' : '传输失败') : '已交给浏览器');
      assert.equal(metrics.hint, index === 1 ? localHint : '');
      assert.deepEqual(metrics.controls.map(b => b.action), index === 1 ? ['close-file'] : ['redownload-file', 'close-file']);
      assert.equal(file.memberId, ids[0]); assert.ok(file.intentId && file.requestId && file.transferId);
      assert.equal(state.protecting, index === 1 ? 1 : 0); assert.equal(state.requestActivity, index === 1 ? 1 : 0);
      if (index === 1) {
        assert.equal(file.intentId, report.dualFailure.failed.intentId); assert.equal(file.transferId, report.dualFailure.failed.transferId);
        assert.equal(file.cleanup, 'failed'); assert.equal(state.slots.filter(s => s.busy).length, 1);
        assert.equal(state.writer[0].released, false); assert.equal(state.writer[0].writes, cancelled ? 0 : 1);
        assert.equal(state.reservedBytes, report.dualFailure.states[1].reservedBytes);
        assert.equal(state.counters.sinks, 1);
        assert.equal(state.received.find(r => r.source.sourceId === file.sourceId).errorName, recordErrorName);
        assert.equal(state.writer[0].releaseFailure, 'SecurityError'); assert.equal(state.writer[0].nativeReleaseCalled, false);
        assert.equal(state.frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent').length, 1);
        if (cancelled) assert.equal(state.binaryBytes, 0);
      }
    }
    const screenshot = `${theme}-${width}-${['sender-details', 'receiver-cleanup-failed', 'receiver-delivered'][index]}.png`;
    const stable = await preserved(page);
    await page.screenshot({ path: path.join(out, screenshot), fullPage: true });
    (report.screenshots ??= []).push({ screenshot, theme, width, height: 1000, index, memberId: ids[index], file, metrics, stable });
    check(`${mode}-${theme}-${width}-peer-${index}-actual-state-and-layout`);
  }
  async function sendFromThird(title) {
    await pages[2].bringToFront();
    await pages[2].getByLabel('选择文件', { exact: true }).setInputFiles({ name: title,
      mimeType: 'text/plain', buffer: Buffer.from('A live peer cannot bypass failed cleanup.') });
    await pages[2].getByRole('button', { name: '发送', exact: true }).click();
    await pages[1].waitForFunction(name => window.__catalogOwner().fileReceiver.records()
      .some(r => r.source.name === name && r.available && r.state === 'idle'), title);
  }
  try {
    report.stage = mode + '-join';
    for (const [index, chrome] of owned.entries()) {
      const page = await chrome.context.newPage(); pages.push(page); page.setDefaultTimeout(30000);
      await observeNativeProductDownloads(page, report, { index });
      await page.addInitScript(observeChannelWriter); await page.addInitScript(observeChannelPreparation);
      await page.addInitScript(() => {
        window.__dualDiagnostics = [];
        const original = console.error;
        console.error = (...args) => {
          if (args[0] === 'Transfer file operation failed') window.__dualDiagnostics.push({ ...args[1] });
          return Reflect.apply(original, console, args);
        };
      });
      page.on('pageerror', error => report.errors.push({ index, message: error.message }));
      await observeAdmissionPage(page, base, report, index);
    }
    await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
    await pages[0].waitForSelector('#transfer-app[data-screen=chat]');
    const roomCode = await readTransferRoomCode(pages[0]);
    for (const page of pages.slice(1)) { await page.bringToFront(); await page.getByLabel('房间码', { exact: true }).fill(roomCode); }
    for (const page of pages) {
      await readyPeers(page);
      ids.push(await page.evaluate(() => window.__catalogOwner().view.selfId));
    }
    report.memberIds = ids;
    await text(0, '文件分别接收，错误和资源清理状态分别记录。');
    const other = await send('稍后处理_未选择文件.txt', Buffer.from('Keep this source unselected.'));
    await text(2, '**核对要点**\n\n- 文件状态逐端显示\n- 另一端仍可独立接收\n\n> 请检查浏览器下载列表。');
    const healthyExisting = '第三端已有通知_验证全局清理屏障.txt';
    await sendFromThird(healthyExisting);
    const oldSources = cancelled ? await oldAttachments({ pages, ids, downloadPages, items, report, snapshot, prefix: 'failed' }) : null;
    const id = await send(name, bytes);
    report.initial = await Promise.all(pages.map(snapshot));
    for (const [index, state] of report.initial.entries()) {
      const prior = oldSources?.afterDelivery[index];
      assert.deepEqual(state.counters, prior?.counters ?? { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
      assert.equal(state.binaryBytes, prior?.binaryBytes ?? 0); assert.equal(state.iframes, prior?.iframes ?? 0);
      assert.equal(state.protecting, 0);
    }
    check(mode + '-native-catalogs-and-zero-early-content');
    await pages[0].bringToFront(); await row(0).locator('summary').click();
    report.stage = mode + '-native-write-and-release';
    // These gates retain actual platform callbacks/settlements and original
    // writer ownership. Cancellation precedes accept/write; dual failure hits
    // one actual write call followed by the independent pre-release fault.
    await pages[1].evaluate(cancelled => {
      window.__channelWriter.armed = 'release-failed';
      if (cancelled) window.__channelPreparation.armed = true;
      else window.__channelWriter.release();
    }, cancelled);
    if (!cancelled) await failNextWrite(pages[1]);
    await pages[1].bringToFront(); await row(1).getByRole('button', { name: '接收文件', exact: true }).click();
    if (cancelled) {
      await pages[1].waitForFunction(() => window.__channelPreparation.held
        && window.__catalogOwner().fileReceiver.records().some(r => r.state === 'opening'));
      const selected = await snapshot(pages[1]), old = selected.received.find(r => r.source.sourceId === id);
      assert.ok(old.intentId && old.request && old.transferId);
      assert.equal(selected.writer[0].writes, 0); assert.equal(selected.binaryBytes, 0);
      assert.equal(selected.frames.filter(f => f.type === 'file-accept' && f.direction === 'sent').length, 0);
      await row(1).getByRole('button', { name: '取消接收', exact: true }).click();
      await pages[1].waitForFunction(id => window.__channelWriter.held && window.__catalogOwner().fileReceiver.records()
        .some(r => r.source.sourceId === id && r.state === 'cancelled' && r.cleanup === 'pending'), id);
      const pending = await snapshot(pages[1]);
      assert.equal(pending.received.find(r => r.source.sourceId === id).intentId, old.intentId);
      assert.equal(pending.reservedBytes, selected.reservedBytes);
      assert.equal(pending.slots.filter(s => s.busy).length, 1); assert.equal(pending.protecting, 1);
      assert.ok(pending.writer[0].settlements.some(s => s.label === 'closed' && s.status === 'rejected' && s.name === 'AbortError'));
      report.cancellation = { selected, old, pending };
    } else await pages[1].waitForFunction(() => window.__failureUiWrite.hits === 1);
    await remember(pages[0], row(0), row(0).locator('summary'));
    await remember(pages[1], row(1), row(1).getByRole('button', { name: '关闭文件', exact: true }));
    await pages[1].evaluate(cancelled => cancelled ? window.__channelWriter.release() : window.__failureUiWrite.release(), cancelled);
    await pages[1].waitForFunction(({ id, originalState }) => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id
      && r.state === originalState && r.cleanup === 'failed'), { id, originalState });
    await pages[0].waitForFunction(({ id, memberId, originalState }) => window.__catalogOwner().fileSender.get(id).targets
      .some(t => t.memberId === memberId && t.content === originalState && t.cleanup === 'complete' && t.closure === 'unavailable'),
    { id, memberId: ids[1], originalState });
    report.failureTransition = await Promise.all(pages.slice(0, 2).map(preserved));
    const states = await Promise.all(pages.map(snapshot)), state = states[1];
    const failed = state.received.find(r => r.source.sourceId === id);
    const target = states[0].sources.find(s => s.sourceId === id).targets.find(t => t.memberId === ids[1]);
    report.dualFailure = { states, failed, target };
    assert.equal(failed.errorStage, cancelled ? undefined : 'receive-write'); assert.equal(failed.errorName, recordErrorName);
    assert.equal(failed.writtenBytes, 0); assert.equal(target.errorStage, undefined); assert.equal(target.errorName, undefined);
    const boundary = state.sessionFailures.find(e => e.transferId === failed.transferId
      && e.stage === (cancelled ? 'receive-prepare' : 'receive-write'));
    if (cancelled) {
      // The cancelled transfer stays terminal. Its preparation rejection is
      // still an owned cleanup aggregate; it must not become a write failure.
      assert.deepEqual(boundary, { transferId: failed.transferId, stage: 'receive-prepare', name: 'AggregateError',
        cause: 'AbortError', errors: ['AbortError', 'SecurityError'] });
      assert.equal(state.sessionFailures.length, 1);
      assert.equal(state.frames.filter(f => f.type === 'file-accept' && f.direction === 'sent').length, 0); assert.equal(state.binaryBytes, 0);
    } else {
      assert.deepEqual(boundary, { transferId: failed.transferId, stage: 'receive-write', name: 'AggregateError',
        cause: 'QuotaExceededError', errors: ['QuotaExceededError', 'SecurityError'] });
      assert.ok(state.diagnostics.some(d => d.stage === 'receive-write' && d.name === 'QuotaExceededError'));
    }
    assert.ok(state.diagnostics.some(d => d.stage === 'file-cleanup' && d.name === cleanupErrorName));
    assert.ok(!state.diagnostics.some(d => d.stage === 'receive-write' && d.name === 'SecurityError'));
    assert.equal(state.writer.length, 1); const writer = state.writer[0];
    assert.equal(writer.writes, cancelled ? 0 : 1); assert.equal(writer.nativeWrittenBytes, 0); assert.equal(writer.released, false);
    assert.equal(writer.releaseCalls, 1); assert.equal(writer.nativeReleaseCalled, false); assert.equal(writer.releaseFailure, 'SecurityError');
    assert.ok(writer.settlements.some(s => s.label === 'closed' && s.status === 'rejected' && s.name === 'AbortError'));
    if (!cancelled) {
      assert.equal(state.writeFailure.hits, 1); assert.equal(state.writeFailure.closedError, 'AbortError');
      assert.equal(state.writeFailure.releaseCalls, 1); assert.ok(state.writeFailure.heldMs < 15000);
    }
    const offer = state.frames.find(f => f.type === 'file-offer' && f.direction === 'received' && f.transferId === failed.transferId);
    for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence', 'requestId', 'requestGeneration', 'requestSequence'])
      assert.equal(offer[key], failed.request[key]);
    assert.equal(state.slots.filter(s => s.busy).length, 1); assert.ok(state.reservedBytes > report.initial[1].reservedBytes);
    assert.equal(state.protecting, 1); assert.equal(state.requestActivity, 1);
    assert.equal(state.frames.filter(f => f.type === 'file-delivered' && f.direction === 'sent').length, 0);
    const cancellations = state.frames.filter(f => f.type === 'file-cancel' && f.transferId === failed.transferId);
    assert.equal(cancellations.length, 1); assert.equal(cancellations[0].reason, cancelled ? 'cancelled' : 'failed');
    const register = state.downloads.find(d => d.type === 'register');
    assert.equal(state.downloads.filter(d => d.type === 'remove' && d.token === register.token).length, 1);
    await downloadPages[1].waitForFunction(() => [...document.querySelector('downloads-manager').items_].every(i => i.state !== 0), null, { polling: 100 });
    const event = report.downloadEvents.find(e => e.index === 1 && e.url.includes(register.token));
    assert.ok(event); assert.ok(report.downloadCompletions.some(e => e.index === 1 && e.guid === event.guid && e.state === 'canceled'));
    assert.equal((await items(1)).filter(i => i.state === 2).length, 0);
    report.dualFailure = { ...report.dualFailure, boundary, offer, register, event, browserItems: await items(1) };
    if (cancelled) {
      await pages[1].evaluate(() => { window.__channelPreparation.release(); window.__channelPreparation.release(); });
      const late = await snapshot(pages[1]);
      for (const key of ['received', 'counters', 'binaryBytes', 'slots', 'reservedBytes', 'protecting', 'requestActivity'])
        assert.deepEqual(late[key], state[key], key);
      report.cancellation.late = late;
    }
    check(`${mode}-original-result-independent-cleanup-error-and-retained-native-resources`);
    report.stage = mode + '-other-target';
    const previous = (await items(2)).map(i => i.id);
    await pages[2].bringToFront(); await row(2).getByRole('button', { name: '接收文件', exact: true }).click();
    await finishDownload(2, name, previous);
    // Capture the selected file as the latest row, after independent delivery
    // and before the later text/new-directory checks append more rows. This is
    // the following-state matrix; active history reading is a separate suite.
    report.stage = `${mode}-full-ui-matrix`;
    for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280])
      for (const index of [0, 1, 2]) await capture(index, theme, width);
    assert.equal(report.screenshots.length, 30);
    report.stage = `${mode}-post-matrix-admission`;
    await text(1, '此端清理失败，另一端仍可接收，文字正常。');
    // Existing and fresh sources on the still-live third peer distinguish the
    // global cleanup barrier from the failed sender's revoked directory.
    const healthyName = '第三端新通知_验证全局清理屏障.txt';
    await sendFromThird(healthyName);
    assert.equal(await row(1, healthyName).getByRole('button', { name: '接收文件', exact: true }).isEnabled(), false);
    assert.equal(await row(1, healthyExisting).getByRole('button', { name: '接收文件', exact: true }).isEnabled(), false);
    const after = await snapshot(pages[1]);
    assert.equal(after.received.find(r => r.source.sourceId === id).errorName, recordErrorName);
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
    check(mode + '-failed-admission-stays-sealed-during-independent-system-SHA-and-text-ACK-read');
    if (oldSources) {
      report.stage = 'failed-old-attachments';
      await oldSources.probe({ failed: true, pending: 0 });
      report.stage = 'failed-cleanup-new-member';
      await pages[0].bringToFront(); await exitTransferRoom(pages[0]);
      await pages[1].waitForFunction(id => !window.__catalogOwner().view.members.some(m => m.id === id), ids[0]);
      await pages[0].getByLabel('房间码', { exact: true }).fill(roomCode);
      await Promise.all(pages.map(readyPeers));
      const sample = await verifyNewMemberFiles({ pages, report, cleanup: { failed: true, pending: 0 }, label: 'failed-new', out });
      assert.notEqual(sample.ids[0], ids[0]);
      check('failed-cleanup-fresh-peer-directories-visible-selection-still-blocked');
    }
    report.final = await Promise.all(pages.map(snapshot)); assert.equal(report.downloads.length, cancelled ? 2 : 1);
  } catch (error) {
    report.failureSnapshots = await Promise.all(pages.map(page => snapshot(page).catch(() => null)));
    for (const [index, page] of pages.entries()) await page.screenshot({ path: path.join(out, `failure-peer-${index}.png`), fullPage: true }).catch(() => {});
    throw error;
  } finally {
    for (const page of pages) await page.evaluate(() => { window.__failureUiWrite?.release?.(); window.__channelWriter?.release?.(); window.__channelPreparation?.release?.(); }).catch(() => {});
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
          assert.ok(afterExit.diagnostics.some(d => ['receive-cleanup', 'rtc-dispose'].includes(d.stage) && d.name === cleanupErrorName));
        }
        report.cleanup.push({ index, beforeExit, afterExit, retainedFailure: beforeExit.received.some(r => r.cleanup === 'failed'),
          boundary: 'Page/Chrome closure is test teardown, not successful product cleanup.' });
      } catch (error) { report.errors.push({ stage: mode + '-teardown', index, message: error.message }); }
      await page.close();
    }
  }
  if (cancelled) {
    await verifyRetiredPeers({ base, owned, downloadPages, items, report, check, out });
    assert.equal(report.downloads.length, 7);
    for (const scenario of [report.admission.failed, report.admission.busy]) {
      assert.equal(scenario.attempts.length, 2);
      for (const attempt of scenario.attempts) {
        assert.equal(attempt.state, 'rejected');
        assert.equal(attempt.reason, 'busy');
        assert.equal(attempt.transferId, null);
        assert.equal(attempt.rejects, 1);
        assert.match(attempt.hint, /稍后重试/);
        assert.deepEqual(attempt.starts, { offers: 0, accepts: 0, reads: 0, reservations: 0 });
      }
      check(scenario.prefix + '-first-and-repeat-rejected-without-content');
    }
  }
}
