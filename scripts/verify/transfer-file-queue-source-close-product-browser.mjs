import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { holdProductWriteSettlement, holdProductCatalogAck } from './transfer-file-multi-product-browser.mjs';
import { observeCancellationWriter } from './transfer-file-queue-cancellation-product-browser.mjs';
import { assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';

// All product mutations use trusted controls. The two real API gates expose
// independent catalog-ACK and writer-cleanup ownership without changing results.
export async function verifySourceClosure({ pages, reads, result, check, snapshot, snapshots,
  state, items, row, action, screenshot, submit, resources, start, finish }) {
  const wire = ({ direction, channelId, trusted, atMs, ...frame }) => frame;
  const main = await submit(0, 5, 'close-main'), side = await submit(2, 1, 'close-side');
  const files = main.inputs, ids = files.map(f => f.sourceId), waitingIds = ids.slice(1, 4);
  result.initial = await snapshots();
  for (const [i, s] of result.initial.entries()) {
    assert.deepEqual(s.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
    assert.equal(s.iframes, 0); assert.equal(s.binaryBytes, 0); assert.deepEqual(s.downloads, []);
    assert.equal(s.reservedBytes, result.readyBudgets[i]);
  }
  await reads[1](holdProductWriteSettlement);
  await reads[1](observeCancellationWriter);
  result.firstSelection = await start(1, files[0], '接收文件');
  await until(() => reads[1](() => !!window.__releaseMultiWrite), 'actual first write settlement held');
  const original = await state(1, ids[0]);
  assert.equal(original.state, 'transferring'); assert.ok(original.transferId && original.request && original.intentId);
  result.original = original;
  result.peers = await Promise.all(reads.map(read => read(() => window.__productPeers())));
  const requestFrames = (await snapshot(1)).frames;
  const request = requestFrames.filter(f => f.type === 'file-source-request' && f.direction === 'sent' && f.requestId === original.request.requestId);
  const offer = requestFrames.filter(f => f.type === 'file-offer' && f.direction === 'received' && f.transferId === original.transferId);
  assert.equal(request.length, 1); assert.equal(offer.length, 1);
  for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType', 'requestId', 'requestSequence', 'requestGeneration']) {
    assert.equal(request[0][key], original.request[key]); assert.equal(offer[0][key], original.request[key]);
  }
  const peer = result.peers[1].find(p => p.memberId === original.memberId);
  result.generations = await Promise.all([reads[0](id => window.__catalogOwner().rtc.files.generations(id), result.members[1]),
    reads[1](id => window.__catalogOwner().rtc.files.generations(id), result.members[0])]);
  assert.equal(result.generations[0].local, original.source.sourceGeneration);
  assert.equal(result.generations[1].remote, original.source.sourceGeneration);
  assert.equal(result.generations[0].remote, original.request.requestGeneration);
  assert.equal(result.generations[1].local, original.request.requestGeneration);
  assert.equal(request[0].channelId, peer.fileChannelId); assert.equal(offer[0].channelId, peer.fileChannelId);
  const senderPeer = result.peers[0].find(p => p.memberId === result.members[1]);
  const senderFrames = (await snapshot(0)).frames;
  const senderRequest = senderFrames.filter(f => f.type === 'file-source-request' && f.direction === 'received' && f.requestId === original.request.requestId);
  const senderOffer = senderFrames.filter(f => f.type === 'file-offer' && f.direction === 'sent' && f.transferId === original.transferId);
  assert.equal(senderRequest.length, 1); assert.equal(senderOffer.length, 1);
  assert.deepEqual(wire(senderRequest[0]), wire(request[0]));
  assert.deepEqual(wire(senderOffer[0]), wire(offer[0]));
  assert.equal(senderRequest[0].channelId, senderPeer.fileChannelId); assert.equal(senderOffer[0].channelId, senderPeer.fileChannelId);
  result.originalWire = { request: request[0], offer: offer[0], peer, senderRequest: senderRequest[0], senderOffer: senderOffer[0], senderPeer };
  const occupied = await resources();
  for (const id of waitingIds) await action(1, id, '接收文件');
  assert.deepEqual(await resources(), occupied);
  const queued = await Promise.all(waitingIds.map(id => state(1, id)));
  for (const r of queued) { assert.equal(r.state, 'queued'); assert.ok(r.intentId); assert.equal(r.request, undefined); assert.equal(r.transferId, undefined); }
  result.queued = await snapshot(1);
  await screenshot(1, 'source-close-queued', ids[3], 'queued');
  check('actual-active-transfer-and-three-local-waits-keep-exact-identities-without-early-content');

  const healthy = await finish(2, files[0], await start(2, files[0], '接收文件'), true);
  const sender = id => reads[0](id => ({ source: window.__catalogOwner().fileSender.get(id),
    size: window.__catalogOwner().fileSender.size, activeCount: window.__catalogOwner().fileSender.activeCount,
    hasControllerSource: window.__catalogOwner().fileSources.has(id) }), id);
  const sourceKeys = ['sourceId', 'sourceGeneration', 'sourceSequence'];
  result.closures = [];
  // ACK does not carry sourceId. Tie it to the exact target's close sequence,
  // source generation and original peer channel on BOTH ends.
  async function verifyClosedTargets(id, before, old) {
    await until(async () => !(await sender(id)).source, 'all source target closures and sender cleanup settled');
    const after = await snapshots(), evidence = { id, before, old, targets: [], sender: await sender(id) };
    assert.equal(evidence.sender.hasControllerSource, false);
    assert.equal(evidence.sender.activeCount, 0);
    assert.equal(evidence.sender.size, before[0].sources.length - 1);
    assert.equal(await row(0, id).count(), 0);
    for (const to of [1, 2]) {
      const t = old.targets.find(t => t.memberId === result.members[to]);
      const lp = result.peers[0].find(p => p.memberId === result.members[to]);
      const rp = result.peers[to].find(p => p.memberId === result.members[0]);
      const local = after[0].frames.slice(before[0].frames.length), remote = after[to].frames.slice(before[to].frames.length);
      const sent = local.filter(f => f.type === 'file-source-close' && f.direction === 'sent' && f.sourceId === id && f.channelId === lp.fileChannelId);
      const received = remote.filter(f => f.type === 'file-source-close' && f.direction === 'received' && f.sourceId === id && f.channelId === rp.fileChannelId);
      assert.equal(sent.length, 1); assert.equal(received.length, 1); assert.ok(received[0].trusted);
      for (const key of sourceKeys) assert.equal(sent[0][key], t.source[key]);
      assert.deepEqual(wire(sent[0]), wire(received[0]));
      const matching = f => f.type === 'file-source-ack' && f.sourceGeneration === t.source.sourceGeneration && f.catalogSequence === sent[0].catalogSequence;
      const ack = local.filter(f => matching(f) && f.direction === 'received' && f.channelId === lp.fileChannelId);
      const remoteAck = remote.filter(f => matching(f) && f.direction === 'sent' && f.channelId === rp.fileChannelId);
      assert.equal(ack.length, 1); assert.equal(remoteAck.length, 1); assert.ok(ack[0].trusted);
      assert.deepEqual(wire(ack[0]), wire(remoteAck[0]));
      const generations = await reads[to](id => window.__catalogOwner().rtc.files.generations(id), result.members[0]);
      assert.equal(generations.remote, t.source.sourceGeneration);
      evidence.targets.push({ to, target: t, lp, rp, close: sent[0], received: received[0], ack: ack[0], remoteAck: remoteAck[0], generations });
    }
    result.closures.push(evidence);
    return after;
  }
  function historicalRow(s, to, id, previous, phase) {
    const r = s.rows.find(r => r.id === result.rowIds[to][id]);
    assert.ok(r); assert.equal(r.file.phase, phase); assert.equal(r.file.sourceUnavailable, true);
    for (const key of sourceKeys) assert.equal(r.file[key], previous.source[key]);
    assert.equal(r.file.intentId, previous.intentId); assert.equal(r.file.transferId, previous.transferId);
    assert.equal(r.file.requestId, previous.request?.requestId);
    assert.deepEqual(r.file.actions.map(a => a.label), ['关闭文件']);
    return r;
  }
  result.healthyBefore = { received: await state(2, ids[0]), snapshot: await snapshot(2), item: healthy.item,
    reads: await reads[2](() => window.__batchFiles.reads) };
  const beforeClose = await snapshots(), oldSource = (await sender(ids[0])).source;
  result.beforeClose = beforeClose;
  await reads[1](holdProductCatalogAck, result.members[0]);
  await action(0, ids[0], '关闭文件');
  await until(() => reads[1](() => !!window.__releaseMultiAck), 'original close ACK held on original channel');
  await until(() => reads[1](() => window.__cancellationWriter.closedError === 'AbortError'), 'native writer abort observed');
  result.fileReleasedBeforeAck = await until(async () => {
    const s = await sender(ids[0]);
    return s.source?.targets.find(t => t.memberId === result.members[2]).closure === 'acknowledged' && s;
  }, 'healthy target acknowledged independently');
  assert.equal(result.fileReleasedBeforeAck.hasControllerSource, false);
  assert.equal(result.fileReleasedBeforeAck.source.hasSource, false);
  assert.equal(result.fileReleasedBeforeAck.source.closing, true);
  assert.equal(result.fileReleasedBeforeAck.size, files.length);
  assert.equal(result.fileReleasedBeforeAck.source.targets.find(t => t.memberId === result.members[1]).closure, 'sent');
  assert.equal(await row(0, ids[0]).count(), 0);
  result.pending = await snapshot(1);
  const cancelled = result.pending.received.find(r => r.source.sourceId === ids[0]);
  assert.equal(cancelled.state, 'cancelled'); assert.equal(cancelled.available, false); assert.equal(cancelled.cleanup, 'pending');
  for (const key of ['source', 'intentId', 'request', 'transferId', 'memberId']) assert.deepEqual(cancelled[key], original[key]);
  assert.equal(result.pending.reservedBytes, occupied.bytes); assert.ok(result.pending.reservedBytes > result.readyBudgets[1]);
  assert.equal(result.pending.protecting, 1); assert.ok(result.pending.fileActivity > 0);
  assert.deepEqual(await Promise.all(waitingIds.map(id => state(1, id))), queued);
  assert.equal((await reads[1](() => window.__cancellationWriter)).releaseCalls, 0);
  const register = result.pending.downloads.filter(e => e.type === 'register'); assert.equal(register.length, 1);
  result.cancelledRegistration = register[0];
  assert.equal(result.pending.downloads.filter(e => e.type === 'remove' && e.token === register[0].token).length, 1);
  assert.equal((await reads[1](() => window.__catalogSlots())).filter(s => s.busy && s.src === 'about:blank').length, 1);
  result.cancelFrames = result.pending.frames.filter(f => f.type === 'file-cancel' && f.transferId === original.transferId);
  assert.equal(result.cancelFrames.length, 1); assert.equal(result.cancelFrames[0].reason, 'cancelled');
  assert.equal(result.cancelFrames[0].channelId, peer.fileChannelId);
  result.senderCancelFrames = (await snapshot(0)).frames.filter(f => f.type === 'file-cancel' && f.transferId === original.transferId);
  assert.equal(result.senderCancelFrames.length, 1); assert.equal(result.senderCancelFrames[0].channelId, senderPeer.fileChannelId);
  assert.notEqual(result.cancelFrames[0].direction, result.senderCancelFrames[0].direction);
  assert.deepEqual(wire(result.cancelFrames[0]), wire(result.senderCancelFrames[0]));
  await reads[1](() => window.__releaseMultiAck());
  result.ackGate = await reads[1](() => window.__multiAck);
  assert.equal(result.ackGate.hits, 1); assert.equal(result.ackGate.released, true); assert.equal(result.ackGate.channelState, 'open');
  await verifyClosedTargets(ids[0], beforeClose, oldSource);
  const heldAckTarget = result.closures[0].targets.find(t => t.to === 1);
  assert.deepEqual(result.ackGate.frame, wire(heldAckTarget.remoteAck));
  assert.equal(result.ackGate.peer.fileChannelId, heldAckTarget.rp.fileChannelId);
  assert.deepEqual(result.ackGate.generations, heldAckTarget.generations);
  assert.equal((await state(1, ids[0])).cleanup, 'pending');
  assert.equal(await state(2, ids[0]), undefined);
  result.healthyClosedHistory = historicalRow(await snapshot(2), 2, ids[0], result.healthyBefore.received, 'delivered');
  await screenshot(1, 'source-close-cleanup-pending', ids[0], 'cancelled');
  check('source-File-released-before-exact-per-target-close-ACK-and-sender-owner-collected-while-receiver-cleanup-pending');

  async function closeWaiting(index, remaining, readyId) {
    const id = ids[index], prior = await state(1, id), before = await snapshots(), old = (await sender(id)).source;
    const preserved = await Promise.all(remaining.map(id => state(1, id)));
    const resourcesBefore = await resources();
    await action(0, id, '关闭文件');
    const after = await verifyClosedTargets(id, before, old);
    assert.equal(await state(1, id), undefined); assert.equal(await state(2, id), undefined);
    for (const previous of preserved) assert.deepEqual(await state(1, previous.source.sourceId),
      { ...previous, state: previous.source.sourceId === readyId ? 'ready' : previous.state });
    const now = await resources();
    for (const key of ['counters', 'activeTransferIds', 'downloads', 'slots', 'iframes', 'bytes']) assert.deepEqual(now[key], resourcesBefore[key]);
    assert.deepEqual(now.contentFrames.filter(f => !['file-source-close', 'file-source-ack'].includes(f.type)),
      resourcesBefore.contentFrames.filter(f => !['file-source-close', 'file-source-ack'].includes(f.type)));
    historicalRow(after[1], 1, id, prior, 'cancelled');
    for (const i of [0, 1, 2]) assert.ok(!after[i].frames.some(f => f.sourceId === id && ['file-source-request', 'file-offer'].includes(f.type)));
    assert.equal(after[1].requestActivity, remaining.length + (readyId ? 0 : 1));
    if (!readyId) assert.equal((await state(1, ids[0])).cleanup, 'pending');
    (result.waitingClosures ??= []).push({ id, prior, after, resourcesBefore, resourcesAfter: now });
  }
  await closeWaiting(2, [ids[1], ids[3]], undefined);
  assert.equal((await state(1, ids[0])).cleanup, 'pending');
  await screenshot(1, 'source-close-queued-removed', ids[2], 'cancelled');
  check('sender-close-of-queued-source-revokes-only-that-intent-with-zero-content-and-keeps-other-waits');
  await finish(2, files[4], await start(2, files[4], '接收文件'), true);
  await finish(1, side.inputs[0], await start(1, side.inputs[0], '接收文件'));
  for (const [from, recipients, text] of [[0, [1, 2], main.text], [2, [0, 1], side.text]])
    result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from, recipients, text }));
  assert.equal((await state(1, ids[0])).cleanup, 'pending');
  assert.equal((await reads[1](() => window.__multiWrite)).released, false);
  for (const i of [1, 3]) assert.deepEqual(await state(1, ids[i]), queued[i === 1 ? 0 : 2]);
  result.independent = await snapshots();
  await screenshot(2, 'source-close-healthy-history', ids[0], 'delivered');
  check('same-batch-other-source-and-another-member-deliver-native-SHA-during-pending-with-exact-text-ACK-read');

  await reads[1](() => window.__releaseMultiWrite());
  await until(async () => !(await state(1, ids[0])) && (await state(1, ids[1]))?.state === 'ready', 'receiver owner collected and next valid head ready');
  await until(() => reads[1](budget => window.__catalogResources.usedBytes === budget && !window.__catalogOwner().fileActivity.size, result.readyBudgets[1]), 'actual receive payload drained');
  result.ready = await snapshot(1);
  result.writer = await reads[1](() => window.__cancellationWriter);
  result.writeReleased = await reads[1](() => window.__multiWrite);
  assert.equal(result.writer.releaseCalls, 1); assert.equal(result.writer.closedError, 'AbortError');
  assert.ok(result.writer.releasedAt >= result.writer.closedAt && result.writer.releasedAt >= result.writeReleased.releasedAt);
  assert.deepEqual(await state(1, ids[1]), { ...queued[0], state: 'ready' });
  assert.deepEqual(await state(1, ids[3]), queued[2]);
  assert.equal(result.ready.requestActivity, 2); assert.equal(result.ready.protecting, 1);
  assert.equal(await reads[1](() => window.__catalogOwner().wakeDesired), false);
  assert.equal(result.ready.counters.sinks, 2); assert.equal(result.ready.downloads.filter(e => e.type === 'register').length, 2);
  result.cancelledBrowser = await until(() => {
    const begin = result.browserDownloadEvents?.find(e => e.index === 1 && e.type === 'downloadWillBegin' && e.url.endsWith(register[0].token));
    const end = begin && result.browserDownloadEvents.find(e => e.index === 1 && e.type === 'downloadProgress' && e.guid === begin.guid && e.state === 'canceled');
    return end && { begin, end };
  }, 'native cancelled download terminal');
  result.cancelledItems = (await items(1)).filter(item => item.url.endsWith(register[0].token));
  assert.ok(result.cancelledItems.every(item => item.state !== 2));
  await until(async () => (await readdir(result.browsers[1].directory)).every(name => name === side.inputs[0].name), 'no partial cancelled file');
  await screenshot(1, 'source-close-next-ready', ids[1], 'ready');
  await closeWaiting(1, [ids[3]], ids[3]);
  await screenshot(1, 'source-close-ready-removed', ids[3], 'ready');
  check('native-writer-release-collects-old-receiver-and-ready-source-close-promotes-only-next-valid-intent');
  await finish(1, files[3], await start(1, files[3], '继续下载文件'), true);
  result.final = await snapshots();
  const receiver = result.final[1];
  assert.equal(receiver.requestActivity, 0); assert.equal(receiver.fileActivity, 0); assert.equal(receiver.protecting, 0);
  assert.equal(receiver.counters.sinks, 3); assert.equal(receiver.downloads.filter(e => e.type === 'register').length, 3);
  assert.equal(receiver.frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent').length, 3);
  assert.ok(!receiver.frames.some(f => f.type === 'file-delivered' && f.transferId === original.transferId));
  for (const id of ids.slice(0, 3)) { assert.equal(await state(1, id), undefined); assert.equal((await sender(id)).source, undefined); }
  assert.equal((await state(1, ids[4])).state, 'idle');
  for (const i of [1, 2]) for (const id of [ids[1], ids[2]])
    assert.ok(!result.final[i].frames.some(f => f.sourceId === id && ['file-source-request', 'file-offer'].includes(f.type)));
  result.fileReads = await reads[0](() => window.__batchFiles.reads);
  assert.ok(result.fileReads.every(r => ![files[1].identity, files[2].identity].includes(r.identity)));
  result.healthyAfter = (await items(2)).find(item => item.id === healthy.item.id);
  assert.deepEqual(result.healthyAfter, healthy.item);
  const healthyBytes = await readFile(healthy.item.filePath);
  result.healthyFileRechecked = { sizeBytes: healthyBytes.length, sha256: createHash('sha256').update(healthyBytes).digest('hex') };
  assert.deepEqual(result.healthyFileRechecked, { sizeBytes: files[0].sizeBytes, sha256: files[0].sha256 });
  assert.equal(await state(2, ids[0]), undefined);
  const healthyHistory = historicalRow(result.final[2], 2, ids[0], result.healthyBefore.received, 'delivered');
  for (const key of ['sourceId', 'intentId', 'requestId', 'transferId', 'phase', 'writtenBytes', 'sourceUnavailable'])
    assert.equal(healthyHistory.file[key], result.healthyClosedHistory.file[key]);
  const healthyFrames = result.final[2].frames;
  assert.equal(healthyFrames.filter(f => f.type === 'file-source-request' && f.direction === 'sent' && f.sourceId === ids[0]).length, 1);
  assert.equal(healthyFrames.filter(f => f.type === 'file-offer' && f.direction === 'received' && f.sourceId === ids[0]).length, 1);
  assert.ok(!healthyFrames.some(f => f.type === 'file-cancel' && f.transferId === healthy.received.transferId));
  assert.deepEqual(result.final[2].downloads.filter(e => e.token === healthy.registered.token),
    result.healthyBefore.snapshot.downloads.filter(e => e.token === healthy.registered.token));
  result.healthySideReads = await reads[2](() => window.__batchFiles.reads);
  assert.deepEqual(result.healthySideReads.slice(0, result.healthyBefore.reads.length), result.healthyBefore.reads);
  assert.ok(result.healthySideReads.slice(result.healthyBefore.reads.length).every(r => r.identity === side.inputs[0].identity));
  assert.deepEqual(await Promise.all(reads.map(read => read(() => window.__productPeers()))), result.peers);
  assert.deepEqual(await Promise.all([reads[0](id => window.__catalogOwner().rtc.files.generations(id), result.members[1]),
    reads[1](id => window.__catalogOwner().rtc.files.generations(id), result.members[0])]), result.generations);
  await screenshot(1, 'source-close-continued', ids[3], 'delivered');
  check('new-trusted-continue-keeps-original-intent-and-closed-source-history-token-and-physical-SHA-without-retransmission');
}
