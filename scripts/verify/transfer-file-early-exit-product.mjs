import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { observeChannelWriter } from './transfer-file-channel-observer.mjs';
import { observeRoomOwners, readCurrentRoom, assertReleasedOwners } from './transfer-file-queue-room-product-browser.mjs';
import { verifyProtectedRoomExit } from './transfer-file-direct-exit-product.mjs';
import { holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { assertProductTextReceipt, assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { hashFile } from './transfer-file-product-download-browser.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';

// Capture one original native SW event/callback. Preparation either waits on
// that event or receives it normally; late replay always uses the same port.
function observeEarlyConsumption(hold) {
  const descriptor = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
  const evidence = window.__earlyConsumption = { hold, captured: false, forwarded: 0, replays: [] };
  Object.defineProperty(MessagePort.prototype, 'onmessage', { ...descriptor, set(callback) {
    return Reflect.apply(descriptor.set, this, [typeof callback !== 'function' ? callback : function(event) {
      if (!evidence.captured && event.data?.type === 'consumed') {
        const port = this;
        Object.assign(evidence, { captured: true, trusted: event.isTrusted, token: event.data.token });
        Object.defineProperty(MessagePort.prototype, 'onmessage', descriptor);
        window.__replayEarlyConsumption = phase => {
          Reflect.apply(callback, port, [event]); evidence.forwarded++; evidence.replays.push(phase);
          return evidence;
        };
        if (hold) return;
        evidence.forwarded++;
      }
      return Reflect.apply(callback, this, [event]);
    }]);
  } });
  window.__restoreEarlyConsumption = () => Object.defineProperty(MessagePort.prototype, 'onmessage', descriptor);
}

// Only the departing member's exact offer is withheld at the native send
// boundary. Other peers and source reads keep their normal production path.
function holdEarlyOffer({ memberId, sourceId }) {
  const peer = window.__productPeers().find(p => p.memberId === memberId);
  const channel = window.__downloadProbe.channels[peer.fileChannelId], send = channel.send;
  const evidence = window.__earlyOffer = { channelId: peer.fileChannelId, memberId, sourceId, captured: false };
  channel.send = function(data) {
    const frame = typeof data === 'string' ? JSON.parse(data) : null;
    if (frame?.type === 'file-offer' && frame.sourceId === sourceId) {
      channel.send = send;
      Object.assign(evidence, { captured: true, frame });
      window.__sendRetiredEarlyOffer = () => {
        if (channel.readyState !== 'closed') return { state: channel.readyState };
        try { Reflect.apply(send, channel, [data]); return { state: channel.readyState, sent: true }; }
        catch (error) { return { state: channel.readyState, error: error.name }; }
      };
      return;
    }
    return Reflect.apply(send, this, [data]);
  };
  window.__restoreEarlyOffer = () => { channel.send = send; };
}

function earlyBoundary() {
  const owner = window.__catalogOwner();
  return { preparations: window.__catalogPreparations ?? [], handoffs: window.__catalogHandoffs ?? [],
    consumption: window.__earlyConsumption,
    writer: window.__channelWriter && { writers: window.__channelWriter.writers,
      held: window.__channelWriter.held, released: window.__channelWriter.released },
    sinks: window.__catalogCounters.sinks, records: owner.fileReceiver?.records() ?? [],
    slots: window.__catalogSlots?.() ?? [], bytes: window.__catalogResources.usedBytes,
    binaryBytes: window.__downloadProbe.binaryBytes, downloads: window.__downloadProbe.downloads,
    content: window.__downloadProbe.frames.filter(f => ['file-source-request', 'file-offer', 'file-accept', 'file-delivered'].includes(f.type)) };
}

function localWait(record) {
  assert.equal(record.state, 'queued'); assert.ok(record.intentId);
  assert.equal(record.request, undefined); assert.equal(record.transferId, undefined);
  assert.equal(record.cleanup, 'none'); assert.equal(record.writtenBytes, 0);
}

export async function verifyEarlyRoomExit({ pages, reads, result, check, roomCode, state, items, action, submit, start, finish }) {
  const phase = result.exitPhase, preparing = phase === 'preparing';
  assert.ok(preparing || phase === 'waiting-request');
  const read = reads[1], old = result.earlyExit = { phase }, fresh = result.rejoined = {};
  const mark = name => check(phase + '-' + name);
  const owned = () => read(() => window.__roomOwnerSamples['early-original']());
  const receipt = async (from, text) => result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from,
    recipients: [0, 1, 2].filter(i => i !== from), text }));
  async function retiredSettled() {
    const owner = await until(async () => {
      const value = await owned();
      return ['rtc', 'sender', 'receiver'].every(k => value.disposals[k]?.state === 'complete') && value;
    }, 'unhanded preparation original owner disposal');
    assertReleasedOwners([owner]); return owner;
  }

  try {
    const main = await submit(0, 3, phase + '-old'), side = await submit(2, 1, phase + '-survivor');
    const [original, waiting, unselected] = main.inputs;
    const healthy = await finish(2, original, await start(2, original, '接收文件'), true);
    await receipt(0, main.text); await receipt(2, side.text);
    old.healthy = healthy;
    old.sourceReads = await reads[0](() => window.__batchFiles.reads);
    await read(observeRoomOwners, 'early-original');
    await read(observeChannelWriter);
    await read(observeEarlyConsumption, preparing);
    await read(() => { window.__channelWriter.armed = 'accept'; });
    await reads[0](holdEarlyOffer, { memberId: result.members[1], sourceId: original.sourceId });
    await start(1, original, '接收文件');
    await until(() => reads[0](() => window.__earlyOffer.captured), 'source produced the exact held offer');
    await until(() => read(() => window.__earlyConsumption.captured), 'native SW consumed event reached original callback');
    if (!preparing) await until(() => read(() => window.__catalogPreparations?.[0]?.state === 'fulfilled'), 'default SW preparation fulfills before offer');
    old.boundary = await read(earlyBoundary);
    old.offer = await reads[0](() => window.__earlyOffer);
    old.original = await state(1, original.sourceId);
    assert.equal(old.original.state, 'waiting'); assert.ok(old.original.intentId && old.original.request);
    assert.equal(old.original.transferId, undefined);
    assert.deepEqual(old.boundary.handoffs, []);
    assert.equal(old.boundary.preparations.length, 1);
    assert.equal(old.boundary.preparations[0].intentId, old.original.intentId);
    assert.equal(old.boundary.preparations[0].state, preparing ? 'pending' : 'fulfilled');
    assert.equal(old.boundary.consumption.trusted, true);
    assert.equal(old.boundary.consumption.forwarded, preparing ? 0 : 1);
    assert.equal(old.boundary.binaryBytes, 0); assert.equal(old.boundary.sinks, 1);
    assert.equal(old.boundary.writer.writers.length, 1); assert.equal(old.boundary.writer.writers[0].writes, 0);
    assert.deepEqual(old.boundary.content.map(f => [f.type, f.direction]), [['file-source-request', 'sent']]);
    assert.deepEqual(await reads[0](() => window.__batchFiles.reads), old.sourceReads);
    for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType', 'requestId', 'requestSequence', 'requestGeneration']) {
      assert.deepEqual(old.offer.frame[key], old.original.request[key], key);
    }
    old.token = old.boundary.consumption.token;
    old.slot = old.boundary.slots.findIndex(s => s.busy && s.src.endsWith(old.token)); assert.ok(old.slot >= 0);
    assert.equal(old.boundary.bytes, result.readyBudgets[1]);
    await action(1, waiting.sourceId, '接收文件'); old.waiting = await state(1, waiting.sourceId); localWait(old.waiting);
    old.exit = await verifyProtectedRoomExit({ page: pages[1], reads, result, phase });
    await until(() => read(() => window.__channelWriter.held), 'original writer.closed rejects before gated cleanup settles');
    old.lobby = await owned(); old.lobbyBoundary = await read(earlyBoundary);
    assert.equal(old.lobby.disposals.receiver.state, 'pending');
    assert.ok(old.lobby.disposals.receiver.after.every(r => !r.available && !['queued', 'ready'].includes(r.state)));
    assert.ok(old.lobby.channels.flat().every(s => s === 'closed'));
    assert.equal(old.lobby.received.length, 1);
    const retained = old.lobby.received[0];
    for (const key of ['memberId', 'source', 'intentId', 'request']) assert.deepEqual(retained[key], old.original[key], key);
    assert.equal(retained.transferId, undefined); assert.equal(retained.cleanup, 'pending');
    assert.equal(old.lobbyBoundary.bytes, 0);
    assert.equal(old.lobbyBoundary.slots.filter(s => s.busy).length, 1);
    assert.equal(old.lobbyBoundary.slots[old.slot].src, 'about:blank');
    assert.equal(old.lobbyBoundary.writer.writers[0].released, false);
    assert.ok(old.lobbyBoundary.writer.writers[0].settlements.some(s => s.label === 'closed' && s.status === 'rejected' && s.name === 'AbortError'));
    assert.equal(old.lobbyBoundary.preparations[0].state, preparing ? 'pending' : 'fulfilled');
    assert.equal(old.lobbyBoundary.downloads.filter(e => e.type === 'remove' && e.token === old.token).length, 1);
    mark('native-unhanded-preparation-single-direct-exit-retains-original-cleanup-slot');

    // The survivors transfer while the first receiver is still in the lobby.
    // Their baseline has one peer now, so only the native outcome is requested.
    old.survivor = await finish(0, side.inputs[0], await start(0, side.inputs[0], '接收文件'));
    const survivorText = phase + '：退出成员的清理等待不影响留房成员';
    await pages[0].bringToFront(); await pages[0].getByLabel('输入消息').fill(survivorText);
    await pages[0].getByRole('button', { name: '发送', exact: true }).click();
    old.survivorText = await assertProductTextReceipt({ pages: [pages[0], pages[2]], reads: [reads[0], reads[2]],
      from: 0, text: survivorText });
    assert.equal((await owned()).disposals.receiver.state, 'pending');

    await pages[1].bringToFront(); await pages[1].getByLabel('房间码', { exact: true }).fill(roomCode);
    for (const evaluate of reads) await until(() => evaluate(() => window.__productPeers().length === 2
      && window.__productPeers().every(p => window.__catalogOwner().rtc.files.ready(p.memberId))), 'same document explicit rejoin peers');
    fresh.members = await Promise.all(reads.map(evaluate => evaluate(() => window.__catalogOwner().view.selfId)));
    assert.deepEqual([fresh.members[0], fresh.members[2]], [result.members[0], result.members[2]]);
    assert.notEqual(fresh.members[1], result.members[1]);
    fresh.owners = await read(observeRoomOwners, 'early-rejoined');
    assert.equal(fresh.owners.epoch, old.lobby.epoch); assert.equal(fresh.owners.room, roomCode);
    assert.deepEqual(fresh.owners.received, []);
    assert.deepEqual((await owned()).attached, { rtc: false, sender: false, receiver: false });
    const nextBatch = await submit(0, 2, phase + '-new', fresh.members);
    const [next, later] = nextBatch.inputs;
    await receipt(0, nextBatch.text);
    await read(holdProductWriteSettlement);
    const selection = await start(1, next, '接收文件');
    await until(() => read(() => !!window.__releaseMultiWrite), 'new room native write settled under its own gate');
    await action(1, later.sourceId, '接收文件'); fresh.waiting = await state(1, later.sourceId); localWait(fresh.waiting);
    fresh.before = await read(readCurrentRoom);
    assert.equal(fresh.before.slots.filter(s => s.busy).length, 2);
    assert.notEqual(fresh.waiting.intentId, old.waiting.intentId);
    old.closedSend = await reads[0](() => window.__sendRetiredEarlyOffer());
    assert.equal(old.closedSend.state, 'closed'); assert.equal(old.closedSend.error, 'InvalidStateError');
    fresh.replay = await read(() => window.__replayEarlyConsumption('new-room-active'));
    assert.equal(fresh.replay.token, old.token); assert.equal(fresh.replay.trusted, true);
    assert.deepEqual(await read(readCurrentRoom), fresh.before);
    assert.equal((await owned()).disposals.receiver.state, 'pending');
    await read(() => window.__channelWriter.release());
    old.finalOwner = await retiredSettled(); old.finalBoundary = await read(earlyBoundary);
    assert.equal(old.finalBoundary.preparations[0].state, preparing ? 'rejected' : 'fulfilled');
    if (preparing) assert.equal(old.finalBoundary.preparations[0].errorName, 'AbortError');
    assert.ok(!old.finalBoundary.handoffs.some(h => h.intentId === old.original.intentId));
    assert.equal(old.finalBoundary.writer.writers[0].released, true);
    assert.equal(old.finalBoundary.writer.writers[0].releaseCalls, 1);
    fresh.after = await read(readCurrentRoom);
    assert.deepEqual(fresh.after, { ...fresh.before, slots: fresh.before.slots.map((s, i) => i === old.slot ? { ...s, busy: false } : s) });
    await read(() => window.__replayEarlyConsumption('old-cleanup-complete'));
    assert.deepEqual(await read(readCurrentRoom), fresh.after);
    assert.equal(await read(() => window.__multiWrite.released), false);
    mark('old-consumption-and-closed-channel-cannot-alter-rejoined-queue-or-settle-new-write');

    await read(() => window.__releaseMultiWrite());
    fresh.first = await finish(1, next, selection);
    const ready = await until(async () => { const record = await state(1, later.sourceId); return record?.state === 'ready' && record; }, 'new queued head ready');
    assert.deepEqual(ready, { ...fresh.waiting, state: 'ready' });
    fresh.second = await finish(1, later, await start(1, later, '继续下载文件'), true);
    assert.equal(fresh.second.received.intentId, ready.intentId);
    assert.equal(new Set([old.token, healthy.registered.token, fresh.first.registered.token, fresh.second.registered.token]).size, 4);
    assert.deepEqual(await state(2, original.sourceId), healthy.received);
    assert.deepEqual(await items(2), [healthy.item]);
    assert.deepEqual(await hashFile(healthy.item.filePath), healthy.expected);
    assert.deepEqual(await reads[0](({ id, memberId }) => window.__catalogOwner().fileSender.get(id).targets.find(t => t.memberId === memberId),
      { id: original.sourceId, memberId: result.members[2] }), healthy.senderTarget);
    const sourceReads = await reads[0](() => window.__batchFiles.reads);
    assert.ok([waiting, unselected].every(f => !sourceReads.some(r => r.identity === f.identity)));
    old.cancelled = await until(() => {
      const begin = result.browserDownloadEvents.find(e => e.index === 1 && e.type === 'downloadWillBegin' && e.url.endsWith(old.token));
      const end = begin && result.browserDownloadEvents.find(e => e.index === 1 && e.guid === begin.guid && e.state === 'canceled');
      return end && { begin, end };
    }, 'original zero-content native download cancels');
    assert.ok((await items(1)).filter(item => item.url.endsWith(old.token)).every(item => item.state !== 2));
    result.finalFiles = [];
    for (const [index, browser] of result.browsers.entries()) {
      const expected = result.deliveries.filter(d => d.to === index).map(d => path.basename(d.item.filePath)).sort();
      await until(async () => JSON.stringify((await readdir(browser.directory)).sort()) === JSON.stringify(expected), 'native canceled temporary files disappear');
      result.finalFiles.push(expected);
    }
    assert.equal(result.deliveries.length, 4);
    assert.equal(result.loadedScripts.length, 3);
    mark('survivors-and-new-queue-deliver-four-native-SHA-files-with-exact-text-ACK-read');
  } finally {
    await reads[0](() => window.__restoreEarlyOffer?.());
    await read(() => { window.__replayEarlyConsumption?.('finally'); window.__restoreEarlyConsumption?.();
      window.__channelWriter?.release(); window.__releaseMultiWrite?.(); });
  }
}
