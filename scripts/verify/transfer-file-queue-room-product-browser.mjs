import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir } from 'node:fs/promises';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';
import { verifyProtectedRoomExit } from './transfer-file-exit-confirmation-product.mjs';
import { hashFile } from './transfer-file-product-download-browser.mjs';
import { holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { observeCancellationWriter } from './transfer-file-queue-cancellation-product-browser.mjs';
import { observeOriginalConsumption } from './transfer-file-queue-generation-product-browser.mjs';
import { assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';

// Retain the real room owners and observe their original disposal promises.
// fileSources is controller-scoped. Capture this room's keys before it clears.
export function observeRoomOwners(label) {
  const { rtc, fileSender: sender, fileReceiver: receiver, fileSources, view } = window.__catalogOwner();
  const ids = [...fileSources.keys()];
  const peers = window.__productPeers().map(peer => ({ ...peer, generations: rtc.files.generations(peer.memberId) }));
  const disposals = {}, epoch = performance.timeOrigin, room = view.roomCode, member = view.selfId;
  const inspect = () => {
    const current = window.__catalogOwner();
    return { room, member, epoch, disposals, peers, senderSize: sender.size, senderActive: sender.activeCount,
      ownedSources: ids.map(id => sender.get(id) ?? null), receiverSize: receiver.size, receiverActive: receiver.activeCount,
      received: receiver.records(), attached: { rtc: current.rtc === rtc, sender: current.fileSender === sender, receiver: current.fileReceiver === receiver },
      channels: peers.map(peer => [peer.textChannelId, peer.fileChannelId].map(id => window.__downloadProbe.channels[id].readyState)) };
  };
  for (const [name, owner] of Object.entries({ rtc, sender, receiver })) {
    const original = owner.dispose;
    owner.dispose = function(...args) {
      const item = disposals[name] = { state: 'pending' };
      if (name === 'receiver') item.before = receiver.records();
      const promise = Reflect.apply(original, this, args);
      if (name === 'receiver') item.after = receiver.records();
      void promise.then(() => { item.state = 'complete'; }, error => { item.state = 'failed'; item.error = error.name; });
      return promise;
    };
  }
  (window.__roomOwnerSamples ??= {})[label] = inspect;
  return inspect();
}

// Retain the actual request bytes and original channel before their first send.
function observeOldRoomExit(sourceMember) {
  const proof = window.__oldRoomExit = { leaves: 0, confirmations: [] };
  const wsSend = WebSocket.prototype.send;
  WebSocket.prototype.send = function(data) {
    const value = Reflect.apply(wsSend, this, [data]);
    if (typeof data === 'string' && JSON.parse(data).type === 'leave') {
      proof.leaves++; WebSocket.prototype.send = wsSend;
    }
    return value;
  };
  document.addEventListener('click', function confirm(event) {
    if (!event.target.closest('[data-confirm-exit]')) return;
    proof.confirmations.push({ trusted: event.isTrusted, active: navigator.userActivation.isActive });
    document.removeEventListener('click', confirm, true);
  }, true);
  const peer = window.__productPeers().find(candidate => candidate.memberId === sourceMember);
  const channel = window.__downloadProbe.channels[peer.fileChannelId], send = channel.send;
  channel.send = function(data) {
    const value = Reflect.apply(send, this, [data]);
    if (typeof data === 'string' && JSON.parse(data).type === 'file-source-request') {
      proof.request = JSON.parse(data);
      channel.send = send;
      window.__sendOnRetiredRoomChannel = () => {
        if (channel.readyState !== 'closed') return { state: channel.readyState };
        try { Reflect.apply(send, channel, [data]); return { state: channel.readyState, sent: true }; }
        catch (error) { return { state: channel.readyState, error: error.name }; }
      };
    }
    return value;
  };
}

export function readCurrentRoom() {
  const owner = window.__catalogOwner();
  return { room: owner.view.roomCode, member: owner.view.selfId, epoch: performance.timeOrigin,
    records: owner.fileReceiver.records(), rows: owner.view.messages.filter(m => m.file).map(({ id, file }) => ({ id,
      phase: file.phase, sourceId: file.sourceId, generation: file.sourceGeneration, sequence: file.sourceSequence,
      intent: file.intentId, request: file.requestId, transfer: file.transferId, actions: file.actions, error: file.errorName })),
    notices: Array.from(document.querySelectorAll('[data-compose-notice],[data-file-hint]'), e => e.textContent),
    slots: window.__catalogSlots(), bytes: window.__catalogResources.usedBytes, downloads: window.__downloadProbe.downloads,
    content: window.__downloadProbe.frames.filter(f => ['file-source-request', 'file-offer', 'file-delivered'].includes(f.type)),
    fileActivity: owner.fileActivity.size, requestActivity: owner.requestActivity.size, protecting: owner.protectingLeave,
    wakeDesired: owner.wakeDesired, sinks: window.__catalogCounters.sinks };
}

export function assertReleasedOwners(observed) {
  for (const owner of observed) {
    assert.deepEqual(owner.attached, { rtc: false, sender: false, receiver: false });
    assert.ok(owner.channels.flat().every(state => state === 'closed'));
    for (const name of ['sender', 'receiver', 'rtc']) assert.equal(owner.disposals[name]?.state, 'complete', name);
    for (const key of ['senderSize', 'senderActive', 'receiverSize', 'receiverActive']) assert.equal(owner[key], 0, key);
    assert.deepEqual(owner.received, []);
    assert.ok(owner.ownedSources.every(source => source === null));
  }
}

export async function verifyRoomReplacement({ pages, reads, result, check, roomCode, snapshot, snapshots, state, items,
  action, screenshot, submit, start, finish, closeSources }) {
  const receiver = pages[1], read = reads[1], old = result.oldRoom = { code: roomCode, members: result.members };
  const fresh = result.newRoom = {};
  const owners = label => Promise.all(reads.map(read => read(label => window.__roomOwnerSamples[label](), label)));
  const receipt = async (from, text) => result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from,
    recipients: [0, 1, 2].filter(index => index !== from), text }));
  const queue = async file => {
    await action(1, file.sourceId, '接收文件');
    const r = await state(1, file.sourceId);
    assert.ok(r.intentId); assert.equal(r.state, 'queued'); assert.equal(r.request, undefined); assert.equal(r.transferId, undefined);
    return r;
  };
  const snapshotRetired = () => read(() => window.__roomOwnerSamples.old());
  const completedOwners = async label => until(async () => {
    const list = await owners(label);
    return list.every(o => ['rtc', 'sender', 'receiver'].every(key => o.disposals[key]?.state === 'complete')
      && o.channels.flat().every(s => s === 'closed')) && list;
  }, label + ' owner disposal and channel closure');

  try {
    const main = await submit(0, 5, 'old-room'), side = await submit(2, 1, 'old-room-peer');
    const [original, ...otherOld] = main.inputs;
    old.owners = await Promise.all(reads.map(read => read(observeRoomOwners, 'old')));
    await read(observeOldRoomExit, old.members[0]);
    await read(observeOriginalConsumption); await read(holdProductWriteSettlement); await read(observeCancellationWriter);
    await start(1, original, '接收文件');
    await until(() => read(() => !!window.__releaseMultiWrite), 'old native write settled underneath the gate');
    await read(() => { window.__oldRoomWrite = { release: window.__releaseMultiWrite, gate: window.__multiWrite, writer: window.__cancellationWriter }; });
    old.active = await state(1, original.sourceId); assert.equal(old.active.state, 'transferring');
    const beforeQueue = await read(readCurrentRoom);
    old.slot = beforeQueue.slots.findIndex(s => s.busy);
    old.token = beforeQueue.downloads.find(d => d.type === 'register').token;
    assert.ok(old.slot >= 0 && beforeQueue.slots[old.slot].src.endsWith(old.token));
    old.waits = [];
    for (const file of otherOld.slice(0, 3)) old.waits.push(await queue(file));
    const queued = await read(readCurrentRoom);
    for (const key of ['downloads', 'bytes', 'slots', 'content']) assert.deepEqual(queued[key], beforeQueue[key]);
    await screenshot(1, 'room-old-waiting', otherOld[2].sourceId, 'queued');
    const healthy = await finish(2, original, await start(2, original, '接收文件'), true);
    await receipt(0, main.text); await receipt(2, side.text);
    check('old-room-active-native-write-and-three-local-intents-with-healthy-target-and-original-text-receipts');

    await verifyProtectedRoomExit({ page: receiver, reads, result, phase: 'active' });
    await receiver.locator('#transfer-app[data-screen=lobby]').waitFor();
    old.exit = await read(() => window.__oldRoomExit);
    assert.deepEqual(old.exit.confirmations, [{ trusted: true, active: true }]); assert.equal(old.exit.leaves, 1);
    assert.equal(old.exit.request.requestId, old.active.request.requestId);
    old.retired = await until(async () => { const r = await snapshotRetired(); return r.channels.flat().every(s => s === 'closed') && r; }, 'old native channels closed');
    const transition = old.retired.disposals.receiver;
    assert.equal(transition.state, 'pending'); assert.equal(old.retired.receiverActive, 1);
    assert.deepEqual(transition.before.filter(r => r.state === 'queued'), old.waits);
    assert.ok(transition.after.every(r => !r.available && !['queued', 'ready'].includes(r.state)));
    const [pending] = old.retired.received; assert.equal(old.retired.receiverSize, 1); assert.equal(pending.cleanup, 'pending');
    for (const k of ['source', 'request', 'memberId', 'intentId', 'transferId']) assert.deepEqual(pending[k], old.active[k]);
    await until(() => reads[0](id => !window.__catalogOwner().view.members.some(m => m.id === id), old.members[1]), 'old source observes actual membership departure');
    old.lobby = await read(() => ({ epoch: performance.timeOrigin, bytes: window.__catalogResources.usedBytes,
      slots: window.__catalogSlots(), events: window.__downloadProbe.downloads, writer: window.__oldRoomWrite.writer }));
    assert.equal(old.lobby.writer.closedError, 'AbortError'); assert.equal(old.lobby.writer.releaseCalls, 0);
    assert.ok(old.lobby.bytes > 0 && old.lobby.slots[old.slot].busy && old.lobby.slots[old.slot].src === 'about:blank');
    assert.equal(old.lobby.events.filter(e => e.type === 'remove' && e.token === old.token).length, 1);
    check('trusted-confirmation-leaves-the-old-room-and-synchronously-revokes-waits-while-disposal-retains-the-native-write');

    await receiver.getByRole('button', { name: '创建房间', exact: true }).click();
    await receiver.locator('#transfer-app[data-screen=chat]').waitFor(); fresh.code = await readTransferRoomCode(receiver);
    assert.notEqual(fresh.code, roomCode);
    const mounted = fresh.mounted = await read(readCurrentRoom); assert.deepEqual(mounted.records, []); assert.deepEqual(mounted.rows, []);
    assert.equal(mounted.epoch, old.lobby.epoch); assert.notEqual(mounted.member, old.members[1]);
    assert.equal(mounted.bytes, old.lobby.bytes); assert.deepEqual(mounted.slots, old.lobby.slots);
    assert.deepEqual((await snapshotRetired()).attached, { rtc: false, sender: false, receiver: false });
    const independent = side.inputs[0];
    await finish(0, independent, await start(0, independent, '接收文件'));
    old.healthyRecheck = { item: (await items(2)).find(i => i.id === healthy.item.id), file: await hashFile(healthy.item.filePath), record: await state(2, original.sourceId) };
    assert.deepEqual(old.healthyRecheck, { item: healthy.item, file: healthy.expected, record: healthy.received });
    for (const i of [0, 2]) {
      await pages[i].bringToFront(); await exitTransferRoom(pages[i]);
      await pages[i].getByLabel('房间码', { exact: true }).fill(fresh.code);
    }
    for (const evaluate of reads) await until(() => evaluate(() => window.__productPeers().length === 2
      && window.__productPeers().every(p => window.__catalogOwner().rtc.files.ready(p.memberId))), 'new room has two ready native file peers');
    fresh.members = await Promise.all(reads.map(evaluate => evaluate(() => window.__catalogOwner().view.selfId)));
    assert.equal(new Set([...old.members, ...fresh.members]).size, 6);
    const batch = await submit(0, 4, 'new-room', fresh.members);
    await receipt(0, batch.text);
    fresh.owners = await Promise.all(reads.map(evaluate => evaluate(observeRoomOwners, 'current')));
    const oldGenerations = new Set(old.owners.flatMap(owner => owner.peers.flatMap(p => Object.values(p.generations))));
    for (const [i, owner] of fresh.owners.entries()) {
      assert.equal(owner.room, fresh.code); assert.equal(owner.epoch, old.owners[i].epoch);
      assert.deepEqual(owner.attached, { rtc: true, sender: true, receiver: true });
      assert.deepEqual(owner.peers.map(p => p.memberId).sort(), fresh.members.filter((_, j) => j !== i).sort());
      for (const p of owner.peers) {
        assert.ok(p.generations && !oldGenerations.has(p.generations.local) && !oldGenerations.has(p.generations.remote));
        // connectionId counts from one per RTC owner. The native channel indexes span the document.
        assert.ok(!old.owners[i].peers.some(previous => p.fileChannelId === previous.fileChannelId || p.rtcGeneration === previous.rtcGeneration));
      }
    }
    check('same-document-new-room-owns-new-participants-native-peers-and-directory-while-old-room-peer-can-still-deliver');

    const newIds = batch.inputs.map(file => file.sourceId);
    assert.ok(newIds.every(id => ![...main.inputs, ...side.inputs].some(file => file.sourceId === id)));
    fresh.directory = await read(readCurrentRoom);
    assert.deepEqual(fresh.directory.records.map(r => r.source.sourceId), newIds);
    assert.deepEqual(fresh.directory.rows.map(r => r.sourceId), newIds);
    assert.ok(fresh.directory.records.every(r => r.memberId === fresh.members[0] && r.state === 'idle'));
    const [first, second, third, unused] = batch.inputs;
    await read(() => { delete window.__releaseMultiWrite; });
    await read(holdProductWriteSettlement);
    const selected = await start(1, first, '接收文件');
    await until(() => read(() => !!window.__releaseMultiWrite), 'distinct native write on current owner');
    fresh.active = await state(1, first.sourceId); assert.equal(fresh.active.state, 'transferring');
    for (const k of ['requestId', 'requestGeneration', 'sourceGeneration', 'sourceId']) assert.notEqual(fresh.active.request[k], old.active.request[k]);
    assert.notEqual(fresh.active.transferId, old.active.transferId); assert.notEqual(fresh.active.intentId, old.active.intentId);
    const active = await read(readCurrentRoom); const [registration] = active.downloads.filter(d => d.type === 'register' && d.token !== old.token);
    fresh.token = registration.token; fresh.slot = active.slots.findIndex(s => s.busy && s.src.endsWith(fresh.token));
    assert.ok(fresh.slot >= 0 && fresh.slot !== old.slot); assert.equal(active.slots[old.slot].busy, true);
    fresh.waits = [await queue(third), await queue(second)];
    fresh.queued = await read(readCurrentRoom);
    for (const k of ['slots', 'bytes', 'content', 'downloads']) assert.deepEqual(fresh.queued[k], active[k]);
    assert.equal((await snapshotRetired()).disposals.receiver.state, 'pending');
    await screenshot(1, 'room-new-waiting', third.sourceId, 'queued');
    check('new-owner-admits-a-distinct-native-request-token-and-slot-before-its-own-waits-queue');

    fresh.consumed = await read(() => window.__replayGenerationConsumption('new-room-active'));
    assert.equal(fresh.consumed.token, old.token); assert.equal(fresh.consumed.trusted, true);
    fresh.oldSend = await read(() => window.__sendOnRetiredRoomChannel());
    assert.deepEqual(fresh.oldSend, { state: 'closed', error: 'InvalidStateError' });
    assert.deepEqual(await read(readCurrentRoom), fresh.queued);
    await read(() => window.__oldRoomWrite.release());
    old.finalOwners = await completedOwners('old'); assertReleasedOwners(old.finalOwners);
    fresh.afterOld = await read(readCurrentRoom);
    const { slots, bytes, ...current } = fresh.afterOld;
    const { slots: occupied, bytes: heldBytes, ...before } = fresh.queued;
    assert.deepEqual(current, before); assert.equal(bytes + old.lobby.bytes, heldBytes);
    assert.deepEqual(slots, occupied.map((s, i) => i === old.slot ? { ...s, busy: false } : s));
    old.settled = await read(() => ({ gate: window.__oldRoomWrite.gate, writer: window.__oldRoomWrite.writer, currentGate: window.__multiWrite }));
    assert.equal(old.settled.writer.releaseCalls, 1); assert.equal(old.settled.gate.released, true); assert.equal(old.settled.currentGate.released, false);
    await screenshot(1, 'room-old-settled-new-waiting', third.sourceId, 'queued');
    check('retired-consumed-closed-send-and-writer-settlement-preserve-current-queue-order-activity-identities-and-notices');

    await read(() => window.__releaseMultiWrite());
    const firstFile = await finish(1, first, selected);
    assert.equal(firstFile.registered.token, fresh.token);
    const ready = await until(async () => { const r = await state(1, third.sourceId); return r?.state === 'ready' && r; }, 'new owner promotes its first selected wait');
    assert.deepEqual(ready, { ...fresh.waits[0], state: 'ready' }); assert.deepEqual(await state(1, second.sourceId), fresh.waits[1]);
    await screenshot(1, 'room-new-ready', third.sourceId, 'ready');
    const continued = await finish(1, third, await start(1, third, '继续下载文件'));
    assert.equal(continued.received.intentId, ready.intentId); assert.notEqual(continued.registered.token, fresh.token);
    assert.equal((await state(1, second.sourceId)).state, 'ready'); await action(1, second.sourceId, '取消等待');
    assert.equal((await state(1, second.sourceId)).state, 'cancelled'); assert.equal((await state(1, unused.sourceId)).state, 'idle');
    await screenshot(1, 'room-new-delivered', third.sourceId, 'delivered');
    result.final = await snapshots();
    const requests = result.final[1].frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent');
    assert.deepEqual(requests.map(f => f.sourceId), [original.sourceId, first.sourceId, third.sourceId]);
    const skipped = [...otherOld, second, unused];
    const sourceReads = await reads[0](() => window.__batchFiles.reads);
    assert.ok(skipped.every(f => !sourceReads.some(r => r.identity === f.identity)));
    old.cancelled = await until(() => {
      const begin = result.browserDownloadEvents.find(e => e.index === 1 && e.type === 'downloadWillBegin' && e.url.endsWith(old.token));
      const end = begin && result.browserDownloadEvents.find(e => e.index === 1 && e.guid === begin.guid && e.state === 'canceled');
      return end && { begin, end };
    }, 'old browser cancellation terminal event');
    old.cancelledItems = (await items(1)).filter(i => i.url.endsWith(old.token)); assert.ok(old.cancelledItems.every(i => i.state !== 2));
    assert.deepEqual((await readdir(result.browsers[1].directory)).sort(), [firstFile, continued].map(d => path.basename(d.item.filePath)).sort());
    check('only-current-cleanup-promotes-the-head-for-a-trusted-native-save-and-the-cancelled-download-leaves-no-file');
    await closeSources();
    for (const page of pages) { await page.bringToFront(); await exitTransferRoom(page); }
    fresh.finalOwners = await completedOwners('current'); assertReleasedOwners(fresh.finalOwners);
    assert.deepEqual(await owners('old'), old.finalOwners);
    fresh.pageCleanup = await Promise.all(reads.map(evaluate => evaluate(() => ({ bytes: window.__catalogResources.usedBytes,
      heldSlots: (window.__catalogSlots?.() ?? []).filter(slot => slot.busy).length, protecting: window.__downloadProbe.beforeUnload.size }))));
    for (const page of fresh.pageCleanup) assert.deepEqual(page, { bytes: 0, heldSlots: 0, protecting: 0 });
    check('both-rooms-sender-receiver-and-rtc-disposals-observed-directly-before-browser-shutdown');
  } finally {
    await read(() => { window.__oldRoomWrite?.release(); window.__releaseMultiWrite?.(); });
  }
}
