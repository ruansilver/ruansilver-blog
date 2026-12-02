import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { observeChannelPreparation, observeChannelWriter } from './transfer-file-channel-observer.mjs';
import { failNextWrite } from './transfer-file-catalog-product-failure-ui.mjs';
import { holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { hashFile } from './transfer-file-product-download-browser.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { verifyProtectedRoomExit } from './transfer-file-exit-confirmation-product.mjs';
import { exitTransferRoom } from './transfer-room-controls.mjs';

const blockedHint = '传输资源清理失败，请退出房间后重试';
const identity = ['memberId', 'source', 'intentId', 'request', 'transferId'];

// Tap the promises returned to the product, including the disposal invoked by
// a real room exit. All callers still receive the original promise object.
export function observeCleanupOperations() {
  const { rtc, fileReceiver } = window.__catalogOwner();
  const operations = [], diagnostics = [], promises = new WeakMap();
  for (const [owner, method, label] of [[rtc.files, 'cancel', 'transfer'], [fileReceiver, 'cancel', 'intent'],
    [fileReceiver, 'dispose', 'receiver-dispose'], [rtc, 'dispose', 'rtc-dispose']]) {
    const original = owner[method];
    owner[method] = function(...args) {
      const promise = Reflect.apply(original, this, args);
      if (!promises.has(promise)) promises.set(promise, operations.length + 1);
      const entry = { label, args, promiseId: promises.get(promise), state: 'pending' };
      operations.push(entry);
      void promise.then(() => { entry.state = 'fulfilled'; }, error => {
        Object.assign(entry, { state: 'rejected', name: error.name, cause: error.cause?.name,
          errors: error instanceof AggregateError ? error.errors.map(e => e.name) : null });
      });
      return promise;
    };
  }
  const log = console.error;
  console.error = (...args) => {
    if (args[0] === 'Transfer file operation failed') diagnostics.push({ ...args[1] });
    return Reflect.apply(log, console, args);
  };
  window.__queueCleanupEvidence = () => ({ operations, diagnostics, boundaries: window.__catalogSessionFailures ?? [],
    writer: window.__channelWriter?.writers ?? [], writeFailure: window.__failureUiWrite && { hits: window.__failureUiWrite.hits,
      closedError: window.__failureUiWrite.closedError, sizeBytes: window.__failureUiWrite.sizeBytes },
    slots: window.__catalogSlots(), reservedBytes: window.__catalogResources.usedBytes,
    channels: window.__downloadProbe.channels.map(c => c.readyState), protecting: window.__downloadProbe.beforeUnload.size,
    sealed: window.__catalogOwner().fileCleanupFailed, notice: document.querySelector('[data-compose-notice]')?.textContent });
}

function checkPureSelection(record, source, phase) {
  assert.equal(record.source.sourceId, source.sourceId);
  assert.equal(record.state, phase);
  assert.ok(record.intentId);
  assert.equal(record.request, undefined);
  assert.equal(record.transferId, undefined);
  assert.equal(record.cleanup, 'none');
}

export async function prepareCleanupQueue({ reads, result, check, snapshots, state, row, action, submit, start, finish }, mode) {
  const read = reads[1];
  const main = await submit(0, 5, mode + '-main'), side = await submit(2, 4, mode + '-side');
  const [active] = main.inputs;
  const [sideActive, sideQueued, sideReady] = side.inputs;
  const button = (input, label) => row(1, input.sourceId).getByRole('button', { name: label, exact: true });
  result.initial = await snapshots();
  for (const [i, s] of result.initial.entries()) {
    assert.deepEqual(s.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
    assert.equal(s.iframes, 0); assert.equal(s.reservedBytes, result.readyBudgets[i]); assert.equal(s.protecting, 0);
  }
  const healthy = await finish(2, active, await start(2, active, '接收文件'), true);
  // The live peer retains a ready head AND a later queued choice when the other
  // peer fails. This keeps the page-wide admission check independent of peer loss.
  await read(holdProductWriteSettlement);
  const sideSelection = await start(1, sideActive, '接收文件');
  await until(() => read(() => !!window.__releaseMultiWrite), 'side native write held');
  for (const input of [sideReady, sideQueued]) {
    await action(1, input.sourceId, '接收文件'); checkPureSelection(await state(1, input.sourceId), input, 'queued');
  }
  await read(() => window.__releaseMultiWrite());
  const sideDelivery = await finish(1, sideActive, sideSelection);
  result.sideWaits = await Promise.all([sideReady, sideQueued].map(input => state(1, input.sourceId)));
  checkPureSelection(result.sideWaits[0], sideReady, 'ready'); checkPureSelection(result.sideWaits[1], sideQueued, 'queued');
  assert.equal(await button(sideReady, '继续下载文件').isEnabled(), true);
  check(mode + '-live-peer-ready-and-queued-after-native-delivery-healthy-target-on-disk');
  return { main, side, healthy, sideDelivery };
}

export async function verifyQueueCleanup(context, ui) {
  const { pages, reads, result, check, snapshot, snapshots, state, items, row, action, screenshot, submit, start } = context;
  const mode = result.fault, cancelled = mode === 'cancel-cleanup';
  assert.ok(cancelled || mode === 'write-cleanup');
  const read = reads[1], evidence = () => read(() => window.__queueCleanupEvidence());
  const mark = name => check(mode + '-' + name);
  const { main, side, healthy, sideDelivery } = await prepareCleanupQueue(context, mode);
  const [active, first, second, third, idle] = main.inputs;
  const [sideActive, sideQueued, sideReady, sideIdle] = side.inputs;
  const button = (input, label) => row(1, input.sourceId).getByRole('button', { name: label, exact: true });
  const originalHint = cancelled ? '文件连接暂时不可用，请双方退出房间后重新加入' : '文件写入失败，请检查浏览器下载记录和保存位置后重试';
  const recordState = cancelled ? 'cancelled' : 'failed', cleanupName = cancelled ? 'AggregateError' : 'SecurityError';

  await read(observeChannelWriter); await read(observeChannelPreparation); await read(observeCleanupOperations);
  await read(cancel => { window.__channelWriter.armed = 'release-failed'; window.__channelPreparation.armed = cancel; }, cancelled);
  if (!cancelled) await failNextWrite({ evaluate: read });
  await start(1, active, '接收文件');
  await until(() => read(cancel => cancel ? window.__channelPreparation.held : window.__failureUiWrite.hits === 1, cancelled), 'receiver API boundary');
  const original = result.original = await state(1, active.sourceId);
  assert.equal(original.state, cancelled ? 'opening' : 'transferring'); assert.ok(original.intentId && original.request && original.transferId);
  const queued = result.mainWaits = [];
  for (const input of [second, first, third]) {
    await action(1, input.sourceId, '接收文件');
    const waiting = await state(1, input.sourceId); checkPureSelection(waiting, input, 'queued'); queued.push(waiting);
  }
  const before = result.beforeFault = await snapshot(1);
  assert.equal(before.counters.sinks, 2); assert.equal(before.protecting, 1);
  const registrations = before.downloads.filter(e => e.type === 'register' && e.token !== sideDelivery.registered.token);
  assert.equal(registrations.length, 1);
  const [register] = registrations;
  assert.ok(register?.token); assert.equal(register.sizeBytes, active.sizeBytes);
  const peer = await read(id => window.__productPeers().find(p => p.memberId === id), original.memberId);
  const g = await read(id => window.__catalogOwner().rtc.files.generations(id), original.memberId);
  assert.equal(g.local, original.request.requestGeneration); assert.equal(g.remote, original.source.sourceGeneration);
  for (const [type, direction] of [['file-source-request', 'sent'], ['file-offer', 'received']]) {
    const matches = before.frames.filter(f => f.type === type && f.requestId === original.request.requestId);
    assert.equal(matches.length, 1); assert.equal(matches[0].direction, direction); assert.equal(matches[0].channelId, peer.fileChannelId);
    for (const [key, value] of Object.entries(original.request)) assert.deepEqual(matches[0][key], key === 'type' ? type : value, key);
    if (type === 'file-offer') assert.equal(matches[0].transferId, original.transferId);
  }
  const slot = (await evidence()).slots.findIndex(s => s.busy && s.src.endsWith(register.token)); assert.ok(slot >= 0);
  result.binding = { peer, generations: g, register, slot };
  if (cancelled) await action(1, active.sourceId, '取消接收');
  else await read(() => window.__failureUiWrite.release());
  await until(() => read(() => window.__channelWriter.held), 'original writer.closed settled before releaseLock');
  result.pending = { page: await snapshot(1), api: await evidence() };
  const { page: pending, api } = result.pending;
  assert.equal(pending.reservedBytes, before.reservedBytes); assert.ok(pending.reservedBytes > result.readyBudgets[1]);
  assert.equal(pending.protecting, 1); assert.equal(pending.fileActivity, 1);
  assert.equal(pending.requestActivity, queued.length + result.sideWaits.length + 1);
  assert.equal(api.slots[slot].src, 'about:blank'); assert.equal(api.slots[slot].busy, true); assert.equal(api.sealed, false);
  assert.ok(api.writer[0].settlements.some(s => s.label === 'closed' && s.status === 'rejected' && s.name === 'AbortError'));
  assert.equal(api.writer[0].releaseCalls ?? 0, 0);
  assert.equal(pending.downloads.filter(e => e.type === 'remove' && e.token === register.token).length, 1);
  assert.deepEqual(await Promise.all([second, first, third].map(f => state(1, f.sourceId))), queued);
  if (cancelled) {
    const current = await state(1, active.sourceId); assert.equal(current.cleanup, 'pending');
    assert.ok(api.operations.some(o => o.label === 'transfer' && o.args[1] === original.transferId && o.state === 'pending'));
    assert.ok(api.operations.some(o => o.label === 'intent' && o.args[1] === original.intentId && o.state === 'pending'));
  }
  await action(1, first.sourceId, '取消等待'); checkPureSelection(await state(1, first.sourceId), first, 'cancelled');
  mark('three-same-peer-waits-and-original-slot-budget-protection-during-actual-cleanup');
  await ui?.rememberHistory(main.text);
  await read(() => window.__channelWriter.release());
  await until(async () => (await state(1, active.sourceId))?.cleanup === 'failed', 'receiver publishes both results');
  const senderTarget = id => reads[0](({ sourceId, memberId }) => window.__catalogOwner().fileSender.get(sourceId)?.targets.find(t => t.memberId === memberId),
    { sourceId: active.sourceId, memberId: result.members[id] });
  const failedTarget = await until(async () => { const t = await senderTarget(1); return t?.closure === 'unavailable' && t.cleanup === 'complete' && t; }, 'sender observes failed file connection');
  assert.equal(failedTarget.content, recordState); assert.equal(failedTarget.transferId, original.transferId);
  assert.equal(failedTarget.errorStage, undefined); assert.equal(failedTarget.errorName, undefined);
  const failed = await state(1, active.sourceId), failure = await evidence();
  for (const key of identity) assert.deepEqual(failed[key], original[key]);
  assert.equal(failed.state, recordState); assert.equal(failed.errorStage, cancelled ? undefined : 'receive-write');
  const operationName = cancelled ? 'AbortError' : 'QuotaExceededError';
  assert.equal(failed.errorName, cancelled ? 'AggregateError' : operationName);
  assert.deepEqual(failure.boundaries.filter(b => b.transferId === original.transferId), [{ transferId: original.transferId,
    stage: cancelled ? 'receive-prepare' : 'receive-write', name: 'AggregateError', cause: operationName, errors: [operationName, 'SecurityError'] }]);
  const retirement = failure.operations.filter(o => o.label === 'transfer' && o.args[1] === original.transferId);
  // Receiver ownership and the controller's fileActivity both observe the same retirement.
  assert.ok(retirement.length > 0); assert.equal(new Set(retirement.map(o => o.promiseId)).size, 1);
  assert.ok(retirement.every(o => o.state === 'rejected' && o.name === cleanupName));
  assert.ok(failure.diagnostics.some(d => d.stage === 'file-cleanup' && d.name === cleanupName));
  if (!cancelled) {
    assert.ok(failure.diagnostics.some(d => d.stage === 'receive-write' && d.name === operationName));
    assert.equal(failure.writeFailure.hits, 1); assert.equal(failure.writeFailure.closedError, 'AbortError');
  }
  assert.equal(failure.writer.length, 1);
  const writer = failure.writer[0]; assert.equal(writer.writes, cancelled ? 0 : 1); assert.equal(writer.nativeWrittenBytes, 0);
  assert.equal(writer.releaseCalls, 1); assert.equal(writer.releaseFailure, 'SecurityError'); assert.equal(writer.nativeReleaseCalled, false);
  assert.equal(failure.sealed, true); assert.equal(failure.protecting, 1); assert.deepEqual(failure.slots, api.slots);
  // One file session closed. Its control reservation is independent of the
  // failed payload, which remains charged even after leaving the room.
  const peerCount = result.members.length - 1, controlBytes = result.readyBudgets[1] / peerCount;
  assert.ok(Number.isInteger(controlBytes) && controlBytes > 0);
  assert.equal(failure.reservedBytes, before.reservedBytes - controlBytes);
  assert.ok(failure.notice.includes(blockedHint));
  assert.equal(await row(1, active.sourceId).locator('[data-file-hint]').innerText(), blockedHint + '；' + originalHint);
  await ui?.checkHistory();
  await screenshot(1, mode + '-failed', active.sourceId, recordState);
  result.failureEvidence = { failed, failedTarget, api: failure, page: await snapshot(1) };
  for (const input of queued) {
    const historical = result.failureEvidence.page.rows.find(r => r.file.sourceId === input.source.sourceId)?.file;
    assert.equal(historical.phase, 'cancelled');
    assert.equal(historical.intentId, input.intentId);
    assert.equal(historical.requestId, undefined);
    assert.equal(historical.transferId, undefined);
  }
  const senderRow = row(0, active.sourceId);
  await senderRow.locator('summary').click();
  const failedLine = senderRow.locator('[data-receiver-id=' + JSON.stringify(result.members[1]) + ']');
  assert.equal(await failedLine.locator('.transfer-meta').innerText(), (cancelled ? '传输已取消' : '传输失败') + ' · 文件连接不可用');
  assert.equal(await failedLine.locator('[data-receiver-hint]').innerText(), '文件连接已关闭，请双方退出房间后重新加入');
  mark('original-operation-cause-and-independent-release-error-on-real-transfer-promise-and-file-row');

  // The failed session revokes its own directory. The healthy session still
  // has a ready head, a queued successor and both old and newly advertised idle files.
  // Reads are cumulative. Obtain the exact earlier receipt on each channel
  // before a second message from the same author advances its boundary.
  for (const [from, recipients, text] of [[0, [1, 2], main.text], [2, [0, 1], side.text]])
    result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from, recipients, text }));
  const fresh = await submit(2, 1, mode + '-after');
  for (const input of [second, third, idle]) assert.equal(await button(input, '接收文件').count(), 0);
  for (const input of [sideIdle, fresh.inputs[0]]) {
    assert.equal((await state(1, input.sourceId)).available, true); assert.equal(await button(input, '接收文件').isDisabled(), true);
  }
  assert.deepEqual(await Promise.all([sideReady, sideQueued].map(f => state(1, f.sourceId))), result.sideWaits);
  assert.equal(await button(sideReady, '继续下载文件').isDisabled(), true);
  for (const input of [sideReady, sideQueued]) {
    assert.equal(await row(1, input.sourceId).locator('[data-file-status]').innerText(), '当前无法下载，可取消等待');
    assert.equal(await row(1, input.sourceId).locator('[data-file-hint]').innerText(), blockedHint);
  }
  await screenshot(1, mode + '-sealed-ready', sideReady.sourceId, 'ready');
  await ui?.captureFailure({ active, sideQueued, sideReady, healthy, failed, originalHint });
  for (const [i, input] of [sideReady, sideQueued].entries()) {
    assert.equal(await button(input, '取消等待').isEnabled(), true);
    await action(1, input.sourceId, '取消等待');
    const revoked = await state(1, input.sourceId); checkPureSelection(revoked, input, 'cancelled');
    assert.equal(revoked.intentId, result.sideWaits[i].intentId);
    if (!i) assert.deepEqual(await state(1, sideQueued.sourceId), result.sideWaits[1]);
  }
  if (cancelled) await read(() => window.__channelPreparation.release());
  const after = await snapshot(1), afterApi = await evidence();
  for (const key of ['counters','downloads','binaryBytes','reservedBytes','protecting']) assert.deepEqual(after[key], result.failureEvidence.page[key], key);
  assert.deepEqual(afterApi.slots, failure.slots); assert.equal(afterApi.sealed, true); assert.equal(after.requestActivity, 1);
  assert.deepEqual(await state(1, active.sourceId), failed);
  const pureIds = [...main.inputs.slice(1), ...side.inputs.slice(1), ...fresh.inputs].map(f => f.sourceId);
  assert.ok(!after.frames.some(f => pureIds.includes(f.sourceId) && ['file-source-request', 'file-offer'].includes(f.type)));
  for (const selected of result.sideWaits) assert.ok(afterApi.operations.some(o => o.label === 'intent' && o.args[1] === selected.intentId && o.state === 'fulfilled'));
  result.fileReads = await Promise.all(reads.map(read => read(() => window.__batchFiles.reads)));
  for (const f of [...main.inputs.slice(1), ...side.inputs.slice(1), ...fresh.inputs]) assert.ok(!result.fileReads[f.from].some(r => r.identity === f.identity));
  mark('ready-and-queued-revoked-by-trusted-actions-while-live-peer-old-and-new-admission-stays-sealed');
  result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from: 2, recipients: [0, 1], text: fresh.text }));
  assert.deepEqual(await senderTarget(2), healthy.senderTarget); assert.deepEqual(await state(2, active.sourceId), healthy.received);
  assert.deepEqual(await items(2), [healthy.item]);

  const finalHealthy = await snapshot(2);
  assert.deepEqual(finalHealthy.downloads.filter(e => e.type === 'register'), [healthy.registered]);
  result.healthyFile = await hashFile(healthy.item.filePath);
  assert.deepEqual(result.healthyFile, { sizeBytes: active.sizeBytes, sha256: active.sha256 });
  const begin = await until(() => result.browserDownloadEvents.find(e => e.index === 1 && e.type === 'downloadWillBegin' && e.url.endsWith(register.token)), 'native failed download starts');
  const end = await until(() => result.browserDownloadEvents.find(e => e.index === 1 && e.type === 'downloadProgress' && e.guid === begin.guid && e.state === 'canceled'), 'native failed download cancelled');
  const browserItems = await items(1); assert.ok(browserItems.filter(item => item.url.endsWith(register.token)).every(item => item.state !== 2));
  await until(async () => { const files = await readdir(result.browsers[1].directory); return files.length === 1 && files[0] === sideActive.name; }, 'only the side delivery remains on disk');
  result.browserTerminal = { begin, end, browserItems }; result.final = await snapshots();
  assert.equal(result.loadedScripts.length, 3);
  mark('healthy-target-file-and-token-preserved-native-terminal-and-six-exact-text-receipts');
  result.beforeProtectedExit = await evidence();
  await verifyProtectedRoomExit({ page: pages[1], reads, result, phase: 'cleanup-failed' });
  mark('failed-cleanup-remains-protected-after-staying-and-confirmation-removes-member');
}

export async function exitFailedReceiver(page, read, result) {
  await read(() => { window.__releaseMultiWrite?.(); window.__failureUiWrite?.release?.(); window.__channelWriter?.release?.(); window.__channelPreparation?.release?.(); });
  await page.bringToFront();
  const before = result.beforeProtectedExit ?? await read(() => window.__queueCleanupEvidence?.() ?? null);
  if (result.failure && !before?.sealed) {
    if (await page.locator('#transfer-app[data-screen=chat]').count()) await exitTransferRoom(page);
    // An assertion may interrupt the case before the intended fault. Report
    // the actual state even then. The enclosing case still fails.
    const observed = await read(() => ({ reservedBytes: window.__catalogResources.usedBytes,
      slots: window.__catalogSlots?.() ?? [], protecting: window.__downloadProbe.beforeUnload.size }));
    return { index: 1, interrupted: true, resourcesZero: false, observed };
  }
  if (await page.locator('#transfer-app[data-screen=chat]').count()) await exitTransferRoom(page);
  const after = await until(() => read(() => {
    const sample = window.__queueCleanupEvidence();
    return sample.channels.every(s => s === 'closed') && ['receiver-dispose', 'rtc-dispose'].every(label =>
      sample.operations.some(o => o.label === label && o.state === 'rejected')) && sample;
  }), 'closed channels and original receiver disposal rejection');
  const err = result.fault === 'cancel-cleanup' ? 'AggregateError' : 'SecurityError';
  assert.ok(before.sealed && before.protecting === 1); assert.ok(after.reservedBytes > 0);
  assert.equal(after.slots.filter(s => s.busy).length, 1); assert.deepEqual(after.slots, before.slots);
  assert.equal(after.writer[0].released, false); assert.equal(after.writer[0].nativeReleaseCalled, false);
  assert.ok(['receiver-dispose', 'rtc-dispose'].every(label => after.operations.some(o => o.label === label && o.name === err)));
  assert.equal(after.reservedBytes, result.beforeFault.reservedBytes - result.readyBudgets[1]);
  assert.ok(after.diagnostics.some(d => d.stage === 'receive-cleanup' && d.name === err));
  return { index: 1, resourcesZero: false, retainedCleanupFailure: true, before, after };
}
