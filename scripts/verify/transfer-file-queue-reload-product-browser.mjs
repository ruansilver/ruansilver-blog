import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir } from 'node:fs/promises';
import { failNextWrite } from './transfer-file-catalog-product-failure-ui.mjs';
import { observeChannelPreparation, observeChannelWriter } from './transfer-file-channel-observer.mjs';
import { holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { hashFile } from './transfer-file-product-download-browser.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { readReloadBindings, verifyProtectedReload } from './transfer-file-protected-reload-product.mjs';
import { observeCancellationWriter } from './transfer-file-queue-cancellation-product-browser.mjs';
import { observeCleanupOperations } from './transfer-file-queue-cleanup-product-browser.mjs';
import { observeRoomOwners } from './transfer-file-queue-room-product-browser.mjs';

async function armWriteBoundary(read, phase) {
  if (phase === 'cancel-cleanup' || phase === 'write-cleanup') {
    await read(observeChannelWriter); await read(observeChannelPreparation);
    await read(cancel => { window.__channelWriter.armed = 'release-failed'; window.__channelPreparation.armed = cancel; }, phase === 'cancel-cleanup');
    if (phase === 'write-cleanup') await failNextWrite({ evaluate: read });
  } else {
    await read(holdProductWriteSettlement); await read(observeCancellationWriter);
  }
  await read(observeCleanupOperations);
}

async function checkDiskDeliveries(result, index) {
  const files = result.deliveries.filter(d => d.to === index);
  const names = files.map(d => path.basename(d.item.filePath)).sort();
  const listed = await until(async () => {
    const actual = (await readdir(result.browsers[index].directory)).sort();
    return actual.length === names.length && actual.every((name, i) => name === names[i]) && actual;
  }, 'only completed physical downloads remain');
  for (const d of files) assert.deepEqual(await hashFile(d.item.filePath), d.expected);
  return listed;
}

async function checkNativeDownload(result, items, token, expectedState) {
  const begin = await until(() => result.browserDownloadEvents.find(e => e.index === 1 && e.type === 'downloadWillBegin' && e.url.endsWith('/' + token)), 'original Chrome download GUID');
  const terminal = await until(() => result.browserDownloadEvents.find(e => e.index === 1 && e.guid === begin.guid && e.state === expectedState), 'original Chrome download terminal');
  const history = (await items(1)).filter(item => item.url.endsWith('/' + token));
  if (expectedState === 'completed') assert.ok(history.some(item => item.state === 2));
  else assert.ok(history.every(item => item.state !== 2));
  return { begin, terminal, history };
}

function checkOriginalCleanup(detail, result) {
  const { reloadPhase: phase, original, readyBudgets } = result;
  const waiting = phase === 'waiting', active = phase === 'active', pending = phase === 'cleanup-pending';
  const before = detail.before[1], hidden = detail.pagehide;
  assert.equal(before.wakeDesired, active); assert.equal(before.fileActivity.length, waiting ? 0 : 1);
  assert.equal(before.requestActivity.length, waiting ? 2 : 1); assert.equal(before.sinks, 1);
  const records = before.records.filter(r => ['ready', 'queued'].includes(r.state));
  assert.deepEqual(records.map(r => r.state).sort(), waiting ? ['queued', 'ready'] : []);
  for (const r of records) {
    assert.ok(r.intentId && !r.request && !r.transferId && !r.writtenBytes);
    assert.ok(!before.content.some(f => f.sourceId === r.source.sourceId));
  }
  const old = before.records.find(r => r.transferId === original.transferId);
  assert.deepEqual(old.request, original.request); assert.equal(old.intentId, original.intentId);
  const originalStates = { waiting: ['delivered', 'complete'], active: ['transferring', 'none'],
    'cleanup-pending': ['cancelled', 'pending'], 'cancel-cleanup': ['cancelled', 'failed'], 'write-cleanup': ['failed', 'failed'] };
  assert.deepEqual([old.state, old.cleanup], originalStates[phase]);
  assert.deepEqual(original.source, old.source);
  assert.equal(before.sealed, !waiting && !active && !pending);
  assert.equal(before.slots.filter(s => s.busy).length, waiting ? 0 : 1);
  assert.equal(hidden.api.slots.filter(s => s.busy).length, waiting ? 0 : 1);
  assert.equal(hidden.api.reservedBytes, waiting ? 0 : result.payloadBytes);
  const openLanes = before.peers.filter(p => p.generations).length;
  assert.equal(openLanes, before.sealed ? 1 : 2);
  const controlBytes = readyBudgets[1] / before.peers.length * openLanes;
  assert.equal(before.bytes, controlBytes + (waiting ? 0 : result.payloadBytes));
  assert.ok(hidden.owner.disposals.receiver && hidden.owner.disposals.rtc);
  assert.ok(hidden.owner.disposals.receiver.after.every(r => !r.available && !['ready', 'queued'].includes(r.state)));
  if (waiting) {
    assert.equal(hidden.writer.releaseCalls, 1); assert.equal(hidden.owner.receiverActive, 0); return;
  }
  const slotIndex = result.prepared.slots.findIndex(s => s.busy);
  assert.ok(hidden.api.slots[slotIndex].busy && hidden.api.slots[slotIndex].src === 'about:blank');
  const retained = hidden.owner.received.find(r => r.transferId === original.transferId);
  assert.ok(retained && !retained.available); assert.equal(retained.intentId, original.intentId);
  assert.deepEqual(retained.request, original.request); assert.equal(retained.cleanup, before.sealed ? 'failed' : 'pending');
  const match = op => op.label === 'transfer' && op.args[1] === original.transferId;
  const operations = hidden.api.operations.filter(match);
  assert.ok(operations.length && new Set(operations.map(o => o.promiseId)).size === 1);
  if (pending || active) {
    assert.ok(operations.every(o => o.state === 'pending'));
    assert.equal(hidden.owner.disposals.receiver.state, 'pending'); assert.equal(hidden.owner.disposals.rtc.state, 'pending');
    assert.equal(hidden.writer.releaseCalls, 0); assert.equal(hidden.gate.released, false); assert.ok(hidden.gate.nativeSettledAt > 0);
    if (pending) { assert.equal(detail.originalCleanup.writer.closedError, 'AbortError'); assert.ok(detail.originalCleanup.api.operations.some(match)); }
    return;
  }
  const error = phase === 'cancel-cleanup' ? 'AbortError' : 'QuotaExceededError';
  const cleanupError = phase === 'cancel-cleanup' ? 'AggregateError' : 'SecurityError';
  for (const api of [detail.originalCleanup.api, hidden.api]) {
    assert.ok(api.operations.some(o => match(o) && o.state === 'rejected' && o.name === cleanupError));
    assert.ok(api.boundaries.some(b => b.transferId === original.transferId && b.cause === error && b.name === 'AggregateError'
      && b.errors[0] === error && b.errors[1] === 'SecurityError'));
    assert.ok(api.diagnostics.some(d => d.stage === 'file-cleanup' && d.name === cleanupError));
    const [writer] = api.writer;
    assert.equal(writer.releaseCalls, 1); assert.equal(writer.releaseFailure, 'SecurityError'); assert.equal(writer.nativeReleaseCalled, false);
  }
  for (const label of ['receiver-dispose', 'rtc-dispose']) {
    const op = hidden.api.operations.find(o => o.label === label);
    assert.ok(op && (op.state === 'pending' || (op.state === 'rejected' && op.name === cleanupError)));
  }
}

export async function verifyQueueReceiverReload({ pages, reads, result, check, roomCode, state, items, action, submit, start, finish }) {
  const phase = result.reloadPhase, waiting = phase === 'waiting';
  const failed = phase === 'cancel-cleanup' || phase === 'write-cleanup';
  const read = reads[1];
  const receipt = async text => result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from: 0, recipients: [1, 2], text }));
  result.initialBindings = await readReloadBindings(reads, roomCode, result.members);
  await read(observeRoomOwners, 'original');
  try {
    const batch = await submit(0, result.count, phase + '-original');
    const [file, head, next] = batch.inputs;
    const healthy = await finish(2, file, await start(2, file, '接收文件'), true);
    await receipt(batch.text);
    await armWriteBoundary(read, phase);
    const selection = await start(1, file, '接收文件');
    await until(() => read(phase => phase === 'cancel-cleanup' ? window.__channelPreparation.held
      : phase === 'write-cleanup' ? window.__failureUiWrite.hits === 1 : !!window.__releaseMultiWrite, phase), 'original writer or consumption boundary');
    const original = result.original = await state(1, file.sourceId);
    assert.ok(original.intentId && original.request && original.transferId);
    const prepared = result.prepared = await read(() => ({ bytes: window.__catalogResources.usedBytes, slots: window.__catalogSlots(),
      registrations: window.__downloadProbe.downloads.filter(f => f.type === 'register') }));
    assert.equal(prepared.registrations.length, 1); const token = prepared.registrations[0].token;
    assert.equal(prepared.slots.filter(s => s.busy && s.src.endsWith('/' + token)).length, 1);
    result.payloadBytes = prepared.bytes - result.readyBudgets[1]; assert.ok(result.payloadBytes > 0);
    if (waiting) {
      for (const choice of [head, next]) await action(1, choice.sourceId, '接收文件');
      await read(() => window.__releaseMultiWrite()); await finish(1, file, selection);
      await until(async () => (await state(1, head.sourceId))?.state === 'ready', 'first wait ready after delivery');
      assert.equal((await state(1, next.sourceId)).state, 'queued');
    } else if (phase === 'cleanup-pending' || failed) {
      if (phase === 'write-cleanup') await read(() => window.__failureUiWrite.release());
      else await action(1, file.sourceId, '取消接收');
      if (failed) {
        await until(() => read(() => window.__channelWriter.held), 'real writer.closed settled before releaseLock failure');
        await read(() => window.__channelWriter.release());
        await until(() => read(() => window.__catalogOwner().fileCleanupFailed), 'failed cleanup alone protects receiver');
      } else await until(() => read(() => window.__cancellationWriter.closedError === 'AbortError'), 'cancelled receiver holds old write settlement');
    }
    const detail = await verifyProtectedReload({ pages, reads, result, roomCode });
    checkOriginalCleanup(detail, result);
    check(phase + '-native-dismiss-preserves-original-owners-and-accept-resumes-with-new-channels');
    const fresh = result.fresh = await read(() => {
      const owner = window.__catalogOwner(), probe = window.__downloadProbe;
      return { records: owner.fileReceiver.records(), active: owner.fileReceiver.activeCount, sinks: window.__catalogCounters.sinks,
        slots: window.__catalogSlots?.() ?? [], registered: probe.downloads, requests: probe.frames.filter(f => f.type === 'file-source-request'),
        bytes: window.__catalogResources.usedBytes, protecting: owner.protectingLeave, sealed: owner.fileCleanupFailed };
    });
    assert.deepEqual(fresh, { records: [], active: 0, sinks: 0, slots: [], registered: [], requests: [], bytes: result.readyBudgets[1], protecting: false, sealed: false });
    result.oldTarget = await until(() => reads[0](({ member, id }) => {
      const target = window.__catalogOwner().fileSender.get(id).targets.find(t => t.memberId === member);
      return target.closure === 'unavailable' && target.cleanup === 'complete' && target;
    }, { member: result.members[1], id: file.sourceId }), 'source retires the interrupted target');
    assert.deepEqual(result.oldTarget.source, original.source);
    assert.equal(result.oldTarget.transferId, original.transferId); assert.equal(result.oldTarget.content, waiting ? 'delivered' : phase === 'write-cleanup' ? 'failed' : 'cancelled');
    result.originalDownload = await checkNativeDownload(result, items, token, waiting ? 'completed' : 'canceled');
    result.originalDownload.filesOnDisk = await checkDiskDeliveries(result, 1);
    // Re-select the same file on disk in the surviving source document.
    // It gets a new catalog entry on both peers and still requires a new click.
    const published = await submit(0, 1, phase + '-republished', result.members, [file]);
    await receipt(published.text);
    const replacement = published.inputs[0];
    assert.notEqual(replacement.sourceId, file.sourceId); assert.notEqual(replacement.identity, file.identity);
    const beforeSelection = await read(() => ({ sinks: window.__catalogCounters.sinks,
      requests: window.__downloadProbe.frames.filter(f => f.type === 'file-source-request').length }));
    assert.deepEqual(beforeSelection, { sinks: 0, requests: 0 });
    const delivered = await finish(1, replacement, await start(1, replacement, '接收文件'), true);
    assert.notEqual(delivered.registered.token, token); assert.notEqual(delivered.received.intentId, original.intentId);
    assert.notEqual(delivered.received.transferId, original.transferId); assert.notEqual(delivered.received.request.requestId, original.request.requestId);
    assert.notEqual(delivered.received.source.sourceGeneration, original.source.sourceGeneration);
    assert.deepEqual(delivered.expected, healthy.expected);
    assert.deepEqual(await read(() => window.__downloadProbe.frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent').map(f => f.sourceId)), [replacement.sourceId]);
    assert.deepEqual(await state(2, file.sourceId), healthy.received);
    assert.deepEqual(await items(2), [healthy.item]);
    assert.deepEqual(await reads[0](({ member, id }) => window.__catalogOwner().fileSender.get(id).targets.find(t => t.memberId === member),
      { member: result.members[2], id: file.sourceId }), healthy.senderTarget);
    const fileReads = await reads[0](() => window.__batchFiles.reads);
    assert.ok(batch.inputs.slice(1).every(input => !fileReads.some(r => r.identity === input.identity)));
    result.finalFiles = await Promise.all(pages.map((_, i) => checkDiskDeliveries(result, i)));
    check(phase + '-old-download-terminal-and-fresh-selection-physical-SHA-and-text-receipts');
  } finally {
    await read(() => { window.__releaseMultiWrite?.(); window.__failureUiWrite?.release(); window.__channelWriter?.release(); });
  }
}
