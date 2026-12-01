import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';

// Observe the same writer used by the real download, without settling its
// promises or replacing abort/closed. The outer write gate owns the delay.
export function observeCancellationWriter() {
  const original = WritableStreamDefaultWriter.prototype.write;
  WritableStreamDefaultWriter.prototype.write = function(chunk) {
    WritableStreamDefaultWriter.prototype.write = original;
    const writer = window.__cancellationWriter = { releaseCalls: 0 };
    void this.closed.then(() => { writer.closed = true; writer.closedAt = performance.now(); }, error => {
      writer.closedError = error.name; writer.closedAt = performance.now();
    });
    const release = this.releaseLock;
    this.releaseLock = function(...args) {
      const value = Reflect.apply(release, this, args);
      writer.releaseCalls++; writer.releasedAt = performance.now(); this.releaseLock = release;
      return value;
    };
    return Reflect.apply(original, this, [chunk]);
  };
}

export async function verifyActiveCancellation({ pages, reads, result, check, snapshot, snapshots,
  state, items, action, screenshot, submit, resources, start, finish, localAction, cancellationFrom = 'receiver' }) {
  assert.ok(['sender', 'receiver'].includes(cancellationFrom));
  result.cancellationFrom = cancellationFrom;
  const initiator = cancellationFrom === 'sender' ? 0 : 1;
  const wire = ({ direction, channelId, trusted, atMs, ...frame }) => frame;
  const main = await submit(0, 5, 'cancel-main'), side = await submit(2, 1, 'cancel-side');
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
  await screenshot(1, 'active-cancel-queued', ids[3], 'queued');
  check('actual-active-transfer-and-three-local-waits-keep-exact-identities-without-early-content');

  const healthy = await finish(2, files[0], await start(2, files[0], '接收文件'), true);
  const target = async () => reads[0](({ id, memberId }) => window.__catalogOwner().fileSender.get(id).targets.find(t => t.memberId === memberId),
    { id: ids[0], memberId: result.members[2] });
  const healthyTarget = await target(), beforeCancel = await resources();
  const cancelledTarget = () => reads[0](({ id, memberId }) => window.__catalogOwner().fileSender.get(id)?.targets.find(t => t.memberId === memberId),
    { id: ids[0], memberId: result.members[1] });
  result.originalSenderTarget = await cancelledTarget();
  assert.deepEqual(result.originalSenderTarget.source, original.source);
  assert.equal(result.originalSenderTarget.transferId, original.transferId);
  assert.equal(result.originalSenderTarget.closure, 'none');
  result.healthyBefore = { target: healthyTarget, received: await state(2, ids[0]), snapshot: await snapshot(2), item: healthy.item };
  result.healthyBefore.fileReads = await reads[2](() => window.__batchFiles.reads);
  if (initiator === 0) await action(0, ids[0], '取消传输', result.members[1]);
  else await action(1, ids[0], '取消接收');
  await until(async () => (await state(1, ids[0]))?.state === 'cancelled', 'real receive cancellation published');
  await until(() => reads[1](() => window.__cancellationWriter.closedError === 'AbortError'), 'native writer closed with abort');
  result.pending = await snapshot(1);
  const cancelled = result.pending.received.find(r => r.source.sourceId === ids[0]);
  assert.equal(cancelled.cleanup, 'pending');
  for (const key of ['source', 'intentId', 'request', 'transferId', 'memberId']) assert.deepEqual(cancelled[key], original[key]);
  assert.equal(result.pending.reservedBytes, beforeCancel.bytes); assert.ok(result.pending.reservedBytes > result.readyBudgets[1]);
  assert.equal(result.pending.protecting, 1); assert.ok(result.pending.fileActivity > 0);
  assert.deepEqual(await Promise.all(waitingIds.map(id => state(1, id))), queued);
  assert.equal((await reads[1](() => window.__cancellationWriter)).releaseCalls, 0);
  const register = result.pending.downloads.filter(e => e.type === 'register'); assert.equal(register.length, 1);
  result.cancelledRegistration = register[0];
  assert.equal(result.pending.downloads.filter(e => e.type === 'remove' && e.token === register[0].token).length, 1);
  const slots = await reads[1](() => window.__catalogSlots());
  assert.equal(slots.filter(s => s.busy && s.src === 'about:blank').length, 1);
  const cancel = result.pending.frames.filter(f => f.type === 'file-cancel' && f.transferId === original.transferId);
  assert.equal(cancel.length, 1); assert.equal(cancel[0].reason, 'cancelled');
  assert.equal(cancel[0].direction, initiator === 0 ? 'received' : 'sent');
  assert.equal(cancel[0].channelId, peer.fileChannelId);
  result.cancelFrames = cancel;
  const senderCancel = await until(() => reads[0](id => window.__downloadProbe.frames.filter(f => f.type === 'file-cancel'
    && f.transferId === id), original.transferId).then(frames => frames.length && frames), 'original sender observes exact cancel');
  assert.equal(senderCancel.length, 1); assert.equal(senderCancel[0].direction, initiator === 0 ? 'sent' : 'received');
  assert.equal(senderCancel[0].reason, 'cancelled'); assert.equal(senderCancel[0].channelId, senderPeer.fileChannelId);
  assert.deepEqual(wire(senderCancel[0]), wire(cancel[0]));
  result.senderCancelFrames = senderCancel;
  // Sender completion and the held receiver writer are independent cleanup owners.
  result.senderWhileReceiverPending = await cancelledTarget();
  assert.equal(result.senderWhileReceiverPending.content, 'cancelled');
  assert.equal(result.senderWhileReceiverPending.closure, 'none');
  assert.equal(result.senderWhileReceiverPending.notification, 'notified');
  assert.deepEqual(result.senderWhileReceiverPending.source, original.source);
  assert.equal(result.senderWhileReceiverPending.transferId, original.transferId);
  assert.deepEqual(await target(), healthyTarget);
  await screenshot(1, 'active-cancel-cleanup-pending', ids[0], 'cancelled');
  check('trusted-cancel-keeps-original-request-transfer-and-payload-until-native-write-settles');

  await finish(1, side.inputs[0], await start(1, side.inputs[0], '接收文件'));
  for (const [from, recipients, text] of [[0, [1, 2], main.text], [2, [0, 1], side.text]])
    result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from, recipients, text }));
  assert.deepEqual(await Promise.all(waitingIds.map(id => state(1, id))), queued);
  assert.equal((await state(1, ids[0])).cleanup, 'pending');
  assert.equal((await reads[1](() => window.__multiWrite)).released, false);
  result.independent = await snapshots();
  await screenshot(2, 'active-cancel-healthy-receiver', ids[0], 'delivered');
  check('another-member-delivers-during-cancel-cleanup-and-healthy-target-and-exact-text-remain-independent');

  await reads[1](() => window.__releaseMultiWrite());
  await until(async () => (await state(1, ids[0]))?.cleanup === 'complete' && (await state(1, ids[1]))?.state === 'ready', 'real cleanup releases next queue head');
  await until(() => reads[1](budget => window.__catalogResources.usedBytes === budget && !window.__catalogOwner().fileActivity.size, result.readyBudgets[1]), 'actual payload drained');
  result.ready = await snapshot(1);
  result.cancelledSenderTarget = await until(() => reads[0](({ id, memberId, transferId }) => {
    const t = window.__catalogOwner().fileSender.get(id)?.targets.find(t => t.memberId === memberId);
    return t?.transferId === transferId && t.content === 'cancelled' && t.cleanup === 'complete' && t;
  }, { id: ids[0], memberId: result.members[1], transferId: original.transferId }), 'sender original cancellation cleaned');
  assert.deepEqual(result.cancelledSenderTarget.source, original.source);
  assert.equal(result.cancelledSenderTarget.closure, 'none');
  result.writer = await reads[1](() => window.__cancellationWriter);
  result.writeReleased = await reads[1](() => window.__multiWrite);
  assert.equal(result.writer.closedError, 'AbortError'); assert.equal(result.writer.releaseCalls, 1);
  assert.ok(result.writer.releasedAt >= result.writer.closedAt && result.writer.releasedAt >= result.writeReleased.releasedAt);
  for (const [i, old] of queued.entries()) assert.deepEqual(await state(1, old.source.sourceId), { ...old, state: i ? 'queued' : 'ready' });
  assert.equal(result.ready.requestActivity, 3); assert.equal(result.ready.protecting, 1);
  assert.equal(await reads[1](() => window.__catalogOwner().wakeDesired), false);
  assert.equal(result.ready.counters.sinks, 2); // Cancelled original plus the independently delivered member.
  assert.equal(result.ready.downloads.filter(e => e.type === 'register').length, 2);
  result.cancelledBrowser = await until(() => {
    const begin = result.browserDownloadEvents?.find(e => e.index === 1 && e.type === 'downloadWillBegin' && e.url.endsWith(register[0].token));
    const end = begin && result.browserDownloadEvents.find(e => e.index === 1 && e.type === 'downloadProgress' && e.guid === begin.guid && e.state === 'canceled');
    return end && { begin, end };
  }, 'cancelled native browser download terminal');
  result.cancelledItems = (await items(1)).filter(item => item.url.endsWith(register[0].token));
  assert.ok(result.cancelledItems.every(item => item.state !== 2));
  await until(async () => (await readdir(result.browsers[1].directory)).every(name => name === side.inputs[0].name), 'cancelled file leaves no partial disk artifact');
  await screenshot(1, 'active-cancel-next-ready', ids[1], 'ready');
  check('original-writer-release-SW-removal-and-browser-terminal-precede-trusted-next-download');

  await finish(1, files[1], await start(1, files[1], '继续下载文件'));
  assert.equal((await state(1, ids[2])).state, 'ready');
  await localAction(ids[2], '取消等待', 'cancelled');
  assert.equal((await state(1, ids[3])).state, 'ready');
  await localAction(ids[3], '取消等待', 'cancelled');
  const recovered = await finish(1, files[0], await start(1, files[0], '重试接收文件'), true);
  assert.notEqual(recovered.received.intentId, original.intentId);
  assert.notEqual(recovered.received.request.requestId, original.request.requestId);
  assert.notEqual(recovered.received.transferId, original.transferId);
  assert.notEqual(recovered.registered.token, register[0].token);
  assert.deepEqual(await target(), healthyTarget);
  result.final = await snapshots();
  const r = result.final[1], neverIds = ids.slice(2);
  for (const id of neverIds) {
    assert.ok(!r.frames.some(f => f.sourceId === id && ['file-source-request', 'file-offer'].includes(f.type)));
    assert.deepEqual(result.final[0].sources.find(s => s.sourceId === id), result.initial[0].sources.find(s => s.sourceId === id));
  }
  result.fileReads = await reads[0](() => window.__batchFiles.reads);
  assert.ok(result.fileReads.every(r => !files.slice(2).some(f => f.identity === r.identity)));
  const originalRequests = r.frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent');
  assert.equal(originalRequests.length, 4); assert.equal(r.counters.sinks, 4);
  assert.equal(r.downloads.filter(e => e.type === 'register').length, 4);
  assert.ok(!r.frames.some(f => f.type === 'file-delivered' && f.transferId === original.transferId));
  assert.equal(r.requestActivity, 0); assert.equal(r.fileActivity, 0); assert.equal(r.protecting, 0);
  assert.equal((await state(1, ids[4])).state, 'idle');
  assert.equal(result.final[2].frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent').length, 1);
  assert.equal(healthy.received.transferId, healthyTarget.transferId);
  assert.deepEqual(await state(2, ids[0]), result.healthyBefore.received);
  // This page is also the independent side-file sender. Only that exact File
  // may add reads/integrity work; the original receiving sink cannot restart.
  assert.equal(result.final[2].counters.sinks, result.healthyBefore.snapshot.counters.sinks);
  assert.equal(result.final[2].counters.wholeReads, result.healthyBefore.snapshot.counters.wholeReads);
  result.healthySideReads = await reads[2](() => window.__batchFiles.reads);
  assert.deepEqual(result.healthySideReads.slice(0, result.healthyBefore.fileReads.length), result.healthyBefore.fileReads);
  assert.ok(result.healthySideReads.slice(result.healthyBefore.fileReads.length).every(r => r.identity === side.inputs[0].identity));
  assert.equal(result.final[2].binaryBytes, result.healthyBefore.snapshot.binaryBytes);
  assert.deepEqual(result.final[2].downloads, result.healthyBefore.snapshot.downloads);
  assert.equal(result.final[2].frames.filter(f => f.type === 'file-offer' && f.direction === 'received').length, 1);
  assert.ok(!result.final[2].frames.some(f => f.type === 'file-cancel'));
  result.healthyAfter = (await items(2)).find(item => item.id === healthy.item.id);
  assert.deepEqual(result.healthyAfter, healthy.item);
  const healthyBytes = await readFile(healthy.item.filePath);
  result.healthyFileRechecked = { sizeBytes: healthyBytes.length, sha256: createHash('sha256').update(healthyBytes).digest('hex') };
  assert.deepEqual(result.healthyFileRechecked, { sizeBytes: files[0].sizeBytes, sha256: files[0].sha256 });
  assert.deepEqual(await Promise.all(reads.map(read => read(() => window.__productPeers()))), result.peers);
  assert.deepEqual(await Promise.all([reads[0](id => window.__catalogOwner().rtc.files.generations(id), result.members[1]),
    reads[1](id => window.__catalogOwner().rtc.files.generations(id), result.members[0])]), result.generations);
  await screenshot(1, 'active-cancel-recovered', ids[0], 'delivered');
  check('new-trusted-ready-and-retry-complete-system-SHA-all-other-waits-revoked-without-retransmitting-healthy-target');
}
