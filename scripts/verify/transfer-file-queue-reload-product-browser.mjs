import assert from 'node:assert/strict';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { verifyProtectedReload } from './transfer-file-protected-reload-product.mjs';
import { checkDiskDeliveries, checkNativeDownload, checkOriginalCleanup, prepareProtectedReceiver } from './transfer-file-protected-receiver-product.mjs';

export async function verifyQueueReceiverReload(context) {
  const { pages, reads, result, check, state, items, submit, start, finish } = context;
  const phase = result.reloadPhase, waiting = phase === 'waiting';
  const read = reads[1];
  try {
    const { batch, file, healthy, token } = await prepareProtectedReceiver(context, phase, phase);
    const original = result.original;
    const detail = await verifyProtectedReload(context);
    checkOriginalCleanup(phase, detail.before[1], detail.originalCleanup, detail.pagehide, result);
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
    result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from: 0, recipients: [1, 2], text: published.text }));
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
