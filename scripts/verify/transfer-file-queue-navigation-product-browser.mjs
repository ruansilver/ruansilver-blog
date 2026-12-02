import assert from 'node:assert/strict';
import { assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { reenterTransfer, verifyProtectedNavigation } from './transfer-file-protected-navigation-product.mjs';
import { checkDiskDeliveries, checkNativeDownload, checkOriginalCleanup, prepareProtectedReceiver } from './transfer-file-protected-receiver-product.mjs';
import { readReloadBindings } from './transfer-file-protected-reload-product.mjs';
import { observeOriginalConsumption } from './transfer-file-queue-generation-product-browser.mjs';
import { assertReleasedOwners, readCurrentRoom } from './transfer-file-queue-room-product-browser.mjs';

export async function verifyQueueReceiverNavigation(context) {
  const { pages, reads, result, check, roomCode, state, items, action, submit, start, finish } = context;
  const phase = result.navigationPhase, label = result.navigationKind + '-' + phase;
  const waiting = phase === 'waiting', pending = phase === 'active' || phase === 'cleanup-pending';
  const failed = phase === 'cancel-cleanup' || phase === 'write-cleanup';
  const read = reads[1];
  try {
    if (phase !== 'cancel-cleanup') await read(observeOriginalConsumption);
    const { batch, healthy, token } = await prepareProtectedReceiver(context, phase, label);
    await read(() => { window.__navigationWriter = { release: window.__releaseMultiWrite, writer: window.__cancellationWriter }; });
    const detail = await verifyProtectedNavigation(context);
    checkOriginalCleanup(phase, detail.before[1], detail.originalCleanup, detail.retired, result);
    check(label + '-hash-and-panel-preserve-room-and-one-confirm-per-cross-page-attempt');
    result.originalDownload = await checkNativeDownload(result, items, token, waiting ? 'completed' : 'canceled');
    result.originalDownload.filesOnDisk = await checkDiskDeliveries(result, 1);
    const joinOffset = result.membershipFrames.length;
    await reenterTransfer(pages[1], roomCode);
    const members = await Promise.all(reads.map(evaluate => evaluate(() => window.__catalogOwner().view.selfId)));
    assert.notEqual(members[1], result.members[1]); assert.equal(members[0], result.members[0]); assert.equal(members[2], result.members[2]);
    const fresh = result.fresh = { members, bindings: await readReloadBindings(reads, roomCode, members) };
    fresh.signaling = result.membershipFrames.slice(joinOffset).filter(f => f.type !== 'peer-list');
    assert.deepEqual(fresh.signaling.map(f => [f.index, f.direction, f.type]), [[1, 'sent', 'join'], [1, 'received', 'join-accepted']]);
    assert.equal(fresh.signaling[1].memberId, members[1]);
    assert.equal(fresh.bindings[1].epoch, detail.before[1].epoch);
    for (const peer of fresh.bindings[1].peers) {
      const previous = result.initialBindings[1].peers.find(p => p.memberId === peer.memberId);
      for (const k of ['textChannelId', 'fileChannelId']) assert.notEqual(peer[k], previous[k]);
      for (const k of ['local', 'remote']) assert.notEqual(peer.generations[k], previous.generations[k]);
    }
    fresh.initial = await read(readCurrentRoom);
    assert.deepEqual(fresh.initial.records, []); assert.equal(fresh.initial.protecting, false);
    assert.equal(fresh.initial.bytes, result.readyBudgets[1] + detail.retired.api.reservedBytes);
    const published = await submit(0, 2, label + '-new', members);
    result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from: 0, recipients: [1, 2], text: published.text }));
    const [file, next] = published.inputs;
    assert.notEqual(file.sourceId, result.original.source.sourceId);
    await read(holdProductWriteSettlement);
    const selected = await start(1, file, '接收文件');
    await until(() => read(() => window.__multiWrite.nativeSettledAt), 'new writer holds its own native settlement');
    await action(1, next.sourceId, '接收文件');
    fresh.wait = await state(1, next.sourceId); assert.equal(fresh.wait.state, 'queued');
    assert.ok(fresh.wait.intentId && !fresh.wait.transferId && !fresh.wait.request);
    fresh.before = await read(readCurrentRoom);
    assert.equal(fresh.before.slots.filter(s => s.busy).length, waiting ? 1 : 2);
    fresh.lateConsumption = await read(phase => {
      if (phase !== 'cancel-cleanup') return window.__replayGenerationConsumption('after-soft-navigation');
      const held = window.__channelPreparation;
      held.release(); return { token: held.token, released: held.released, held: held.held };
    }, phase);
    assert.equal(fresh.lateConsumption.token, token);
    assert.ok(phase === 'cancel-cleanup' ? fresh.lateConsumption.released && fresh.lateConsumption.held : fresh.lateConsumption.trusted);
    assert.deepEqual(await read(readCurrentRoom), fresh.before);
    if (pending) await read(() => window.__navigationWriter.release());
    const expected = failed ? 'failed' : 'complete';
    detail.finalOwner = await until(() => read(expected => {
      const o = window.__roomOwnerSamples.original();
      return o.disposals.rtc.state === expected && o.disposals.receiver.state === expected && o.channels.flat().every(s => s === 'closed') && o;
    }, expected), 'original RTC and receiver disposal settle in the surviving document');
    if (failed) {
      const error = phase === 'cancel-cleanup' ? 'AggregateError' : 'SecurityError';
      for (const key of ['rtc', 'receiver']) assert.equal(detail.finalOwner.disposals[key].error, error);
      assert.deepEqual(detail.finalOwner.received.find(r => r.transferId === result.original.transferId).request, result.original.request);
      const evidence = detail.failedCleanup = await read(() => window.__queueCleanupEvidence());
      for (const label of ['rtc-dispose', 'receiver-dispose']) assert.ok(evidence.operations.some(o => o.label === label && o.state === 'rejected' && o.name === error));
    } else {
      assertReleasedOwners([detail.finalOwner]);
      assert.equal(await read(() => window.__navigationWriter.writer.releaseCalls), 1);
    }
    fresh.after = await read(readCurrentRoom);
    const oldSlot = result.prepared.slots.findIndex(s => s.busy);
    assert.deepEqual(fresh.after, { ...fresh.before, bytes: fresh.before.bytes - (pending ? result.payloadBytes : 0),
      slots: fresh.before.slots.map((slot, i) => pending && i === oldSlot ? { ...slot, busy: false } : slot) });
    assert.equal(await read(() => window.__multiWrite.released), false);
    check(label + '-late-consumption-and-original-disposals-preserve-new-queue-and-budget');
    await read(() => window.__releaseMultiWrite());
    const delivered = await finish(1, file, selected);
    assert.notEqual(delivered.received.intentId, result.original.intentId); assert.notEqual(delivered.received.transferId, result.original.transferId);
    const ready = await until(async () => { const r = await state(1, next.sourceId); return r?.state === 'ready' && r; }, 'new owner promotes only its own queued selection');
    assert.deepEqual(ready, { ...fresh.wait, state: 'ready' });
    const continued = await finish(1, next, await start(1, next, '继续下载文件'), !failed);
    assert.equal(continued.received.intentId, ready.intentId);
    assert.equal(new Set([token, delivered.registered.token, continued.registered.token]).size, 3);
    fresh.drained = await read(readCurrentRoom);
    assert.deepEqual([fresh.drained.fileActivity, fresh.drained.requestActivity, fresh.drained.protecting], [0, 0, false]);
    assert.equal(fresh.drained.bytes, result.readyBudgets[1] + (failed ? result.payloadBytes : 0));
    assert.deepEqual(fresh.drained.slots.flatMap((s, i) => s.busy ? [i] : []), failed ? [oldSlot] : []);
    assert.deepEqual(await state(2, batch.inputs[0].sourceId), healthy.received);
    assert.deepEqual(await items(2), [healthy.item]);
    const sourceReads = await reads[0](() => window.__batchFiles.reads);
    assert.ok(batch.inputs.slice(1).every(f => !sourceReads.some(r => r.identity === f.identity)));
    fresh.terminals = await Promise.all([healthy, delivered, continued].map((d, i) =>
      checkNativeDownload(result, items, d.registered.token, 'completed', i === 0 ? 2 : 1)));
    assert.deepEqual(result.loadedScripts.map(s => s.index), [0, 1, 2]);
    assert.ok(result.loadedScripts.every(s => s.sha256 === context.report.bundleSha256));
    result.finalFiles = await Promise.all(pages.map((_, i) => checkDiskDeliveries(result, i)));
    check(label + '-original-download-terminal-and-new-trusted-deliveries-with-physical-SHA-and-text-receipts');
  } finally {
    await read(() => { window.__navigationWriter?.release?.(); window.__releaseMultiWrite?.(); window.__failureUiWrite?.release(); window.__channelWriter?.release(); });
  }
}
