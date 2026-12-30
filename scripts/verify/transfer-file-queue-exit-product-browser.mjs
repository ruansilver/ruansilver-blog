import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { holdProductCatalogAck, holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { observeCancellationWriter } from './transfer-file-queue-cancellation-product-browser.mjs';
import { observeOriginalConsumption } from './transfer-file-queue-generation-product-browser.mjs';
import { observeRoomOwners, readCurrentRoom, assertReleasedOwners } from './transfer-file-queue-room-product-browser.mjs';
import { verifyProtectedRoomExit } from './transfer-file-direct-exit-product.mjs';
import { exitTransferRoom } from './transfer-room-controls.mjs';
import { assertProductTextReceipt, assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { hashFile } from './transfer-file-product-download-browser.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';

function assertLocalWait(record, phase) {
  assert.equal(record.state, phase);
  assert.ok(record.intentId);
  assert.equal(record.request, undefined);
  assert.equal(record.transferId, undefined);
  assert.equal(record.writtenBytes, 0);
  assert.equal(record.cleanup, 'none');
}

export async function verifyQueueRoomExit({ pages, reads, result, check, roomCode, state, items, action, submit, start, finish }) {
  const phase = result.exitPhase, waiting = phase === 'waiting';
  assert.ok(waiting || phase === 'cleanup-pending');
  const read = reads[1], old = result.oldRoom = {}, fresh = result.rejoined = {};
  const mark = name => check(phase + '-' + name);
  const owned = label => read(label => window.__roomOwnerSamples[label](), label);
  const receipt = async text => result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from: 0, recipients: [1, 2], text }));
  async function releasedOwner(label) {
    const owner = await until(async () => {
      const owner = await owned(label);
      return ['rtc', 'sender', 'receiver'].every(k => owner.disposals[k]?.state === 'complete') && owner;
    }, 'original room disposal fulfills');
    assertReleasedOwners([owner]); return owner;
  }
  try {
    const batch = await submit(0, 3, phase + '-old');
    const [original, later, head] = batch.inputs;
    const healthy = await finish(2, original, await start(2, original, '接收文件'), true);
    await receipt(batch.text);
    await read(observeRoomOwners, 'old');
    await read(observeOriginalConsumption);
    await read(holdProductWriteSettlement); await read(observeCancellationWriter);
    const selection = await start(1, original, '接收文件');
    await until(() => read(() => !!window.__releaseMultiWrite), 'original native write settles under gate');
    old.original = await state(1, original.sourceId);
    assert.equal(old.original.state, 'transferring'); assert.ok(old.original.request && old.original.transferId && old.original.intentId);
    const active = await read(readCurrentRoom);
    assert.equal(active.downloads.filter(e => e.type === 'register').length, 1);
    old.token = active.downloads.find(e => e.type === 'register').token;
    old.slot = active.slots.findIndex(s => s.busy && s.src.endsWith(old.token)); assert.ok(old.slot >= 0);
    old.payloadBytes = active.bytes - result.readyBudgets[1]; assert.ok(old.payloadBytes > 0);
    old.choices = [];
    for (const file of [head, later]) {
      await action(1, file.sourceId, '接收文件');
      const choice = await state(1, file.sourceId); assertLocalWait(choice, 'queued'); old.choices.push(choice);
    }
    await read(() => { window.__oldExitWrite = { release: window.__releaseMultiWrite, gate: window.__multiWrite, writer: window.__cancellationWriter }; });
    if (waiting) {
      await read(() => window.__oldExitWrite.release());
      const delivered = await finish(1, original, selection);
      assert.equal(delivered.registered.token, old.token);
      await until(async () => (await state(1, head.sourceId))?.state === 'ready', 'only earlier selection becomes ready');
    } else {
      await action(1, original.sourceId, '取消接收');
      await until(async () => (await state(1, original.sourceId))?.cleanup === 'pending', 'original receiver cleanup pending');
      await until(() => read(() => window.__oldExitWrite.writer.closedError === 'AbortError'), 'actual writer.closed rejected');
      // Temporarily remove both waiters so they cannot mask a missing cleanup guard.
      for (const file of [head, later]) await action(1, file.sourceId, '取消等待');
      old.cleanupAlone = await read(readCurrentRoom);
      const isolated = old.cleanupAlone;
      assert.equal(isolated.requestActivity, 1); assert.equal(isolated.fileActivity, 1);
      assert.ok(isolated.records.every(r => !['queued', 'ready'].includes(r.state)));
      assert.equal(isolated.protecting, true); assert.equal(isolated.bytes, active.bytes);
      assert.equal(await read(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
      old.cancelledChoices = old.choices;
      old.choices = [];
      for (const [i, file] of [head, later].entries()) {
        await action(1, file.sourceId, '重试接收文件');
        const choice = await state(1, file.sourceId); assertLocalWait(choice, 'queued');
        assert.notEqual(choice.intentId, old.cancelledChoices[i].intentId); old.choices.push(choice);
      }
    }
    const retiredWaits = [await state(1, head.sourceId), await state(1, later.sourceId)];
    assert.deepEqual(retiredWaits, [{ ...old.choices[0], state: waiting ? 'ready' : 'queued' }, old.choices[1]]);
    const exit = await verifyProtectedRoomExit({ page: pages[1], reads, result, phase });
    const before = exit.before[1], lobby = exit.left[1];
    assert.equal(before.sinks, 1); assert.equal(before.requestActivity.length, waiting ? 2 : 3);
    assert.equal(before.fileActivity.length, waiting ? 0 : 1); assert.equal(before.wakeDesired, false);
    assert.equal(before.bytes, result.readyBudgets[1] + (waiting ? 0 : old.payloadBytes));
    assert.equal(before.slots.filter(s => s.busy).length, waiting ? 0 : 1);
    assert.equal(before.content.filter(f => f.type === 'file-source-request').length, 1);
    for (const choice of retiredWaits) assert.ok(!before.content.some(f => f.sourceId === choice.source.sourceId));
    assert.equal(lobby.bytes, waiting ? 0 : old.payloadBytes); assert.equal(lobby.slots.filter(s => s.busy).length, waiting ? 0 : 1);
    old.retired = await owned('old');
    const disposal = old.retired.disposals.receiver;
    for (const choice of retiredWaits) assert.ok(disposal.before.some(r => r.intentId === choice.intentId && r.state === choice.state));
    assert.ok(disposal.after.every(r => !r.available && !['ready', 'queued'].includes(r.state)));
    assert.ok(old.retired.channels.flat().every(s => s === 'closed'));
    if (waiting) old.finalOwner = await releasedOwner('old');
    else {
      assert.equal(disposal.state, 'pending'); assert.equal(old.retired.disposals.rtc.state, 'pending');
      assert.equal(old.retired.received.length, 1);
      const [retained] = old.retired.received;
      assert.equal(retained.cleanup, 'pending');
      for (const key of ['memberId', 'source', 'request', 'transferId', 'intentId']) assert.deepEqual(retained[key], old.original[key]);
      assert.equal(lobby.slots[old.slot].src, 'about:blank'); assert.equal(lobby.slots[old.slot].busy, true);
      assert.equal(await read(() => window.__oldExitWrite.writer.releaseCalls), 0);
    }
    mark('one-trusted-exit-revokes-exact-old-choices-once-and-preserves-survivors');

    // Both other users stay in their original room. Rejoining it from the
    // lobby creates a new member with a new receiver in the same document.
    await pages[1].getByLabel('房间码', { exact: true }).fill(roomCode);
    for (const evaluate of reads) await until(() => evaluate(() => window.__productPeers().length === 2
      && window.__productPeers().every(p => window.__catalogOwner().rtc.files.ready(p.memberId))), 'all peers ready after explicit rejoin');
    fresh.members = await Promise.all(reads.map(evaluate => evaluate(() => window.__catalogOwner().view.selfId)));
    assert.deepEqual([fresh.members[0], fresh.members[2]], [result.members[0], result.members[2]]);
    assert.notEqual(fresh.members[1], result.members[1]);
    fresh.attached = await read(observeRoomOwners, 'rejoined');
    assert.equal(fresh.attached.epoch, lobby.epoch); assert.equal(fresh.attached.room, roomCode);
    assert.deepEqual(fresh.attached.received, []); assert.deepEqual((await owned('old')).attached, { rtc: false, sender: false, receiver: false });
    for (const peer of fresh.attached.peers) {
      const retired = old.retired.peers.find(p => p.memberId === peer.memberId);
      assert.notEqual(peer.fileChannelId, retired.fileChannelId); assert.notEqual(peer.generations.local, retired.generations.local);
      assert.notEqual(peer.generations.remote, retired.generations.remote);
    }
    const freshBatch = await submit(0, 2, phase + '-new', fresh.members);
    const [next, queued] = freshBatch.inputs;
    await receipt(freshBatch.text);
    await read(() => { delete window.__releaseMultiWrite; }); await read(holdProductWriteSettlement);
    const newSelection = await start(1, next, '接收文件');
    await until(() => read(() => !!window.__releaseMultiWrite), 'new member holds its native write');
    await action(1, queued.sourceId, '接收文件');
    fresh.wait = await state(1, queued.sourceId); assertLocalWait(fresh.wait, 'queued');
    fresh.before = await read(readCurrentRoom);
    const slots = fresh.before.slots.filter(s => s.busy);
    assert.equal(slots.length, waiting ? 1 : 2);
    assert.ok(!old.choices.some(r => r.intentId === fresh.wait.intentId));
    fresh.replay = await read(() => window.__replayGenerationConsumption('after-rejoin'));
    assert.equal(fresh.replay.trusted, true); assert.equal(fresh.replay.token, old.token);
    assert.deepEqual(await read(readCurrentRoom), fresh.before);
    if (!waiting) {
      await read(() => window.__oldExitWrite.release()); old.finalOwner = await releasedOwner('old');
    }
    fresh.after = await read(readCurrentRoom);
    const { bytes, slots: afterSlots, ...after } = fresh.after;
    const { bytes: beforeBytes, slots: beforeSlots, ...beforeNew } = fresh.before;
    assert.deepEqual(after, beforeNew); assert.equal(bytes, beforeBytes - lobby.bytes);
    assert.deepEqual(afterSlots, beforeSlots.map((slot, i) => !waiting && i === old.slot ? { ...slot, busy: false } : slot));
    old.writer = await read(() => window.__oldExitWrite.writer);
    assert.equal(old.writer.releaseCalls, 1); assert.equal(await read(() => window.__multiWrite.released), false);
    mark('same-document-rejoin-keeps-new-wait-and-budget-through-late-original-callback');
    await read(() => window.__releaseMultiWrite());
    const newFile = await finish(1, next, newSelection);
    const ready = await state(1, queued.sourceId); assert.deepEqual(ready, { ...fresh.wait, state: 'ready' });
    const continued = await finish(1, queued, await start(1, queued, '继续下载文件'), true);
    assert.equal(continued.received.intentId, ready.intentId);
    assert.equal(new Set([old.token, newFile.registered.token, continued.registered.token]).size, 3);
    const sourceReads = await reads[0](() => window.__batchFiles.reads);
    assert.ok([head, later].every(f => !sourceReads.some(r => r.identity === f.identity)));
    assert.deepEqual(await state(2, original.sourceId), healthy.received);
    assert.deepEqual(await items(2), [healthy.item]); assert.deepEqual(await hashFile(healthy.item.filePath), healthy.expected);
    const oldTarget = await reads[0](({ id, member }) => window.__catalogOwner().fileSender.get(id).targets.find(t => t.memberId === member),
      { id: original.sourceId, member: result.members[2] });
    assert.deepEqual(oldTarget, healthy.senderTarget);
    if (!waiting) {
      old.cancelled = await until(() => {
        const begin = result.browserDownloadEvents.find(e => e.index === 1 && e.type === 'downloadWillBegin' && e.url.endsWith(old.token));
        const end = begin && result.browserDownloadEvents.find(e => e.index === 1 && e.guid === begin.guid && e.state === 'canceled');
        return end && { begin, end };
      }, 'original browser download cancelled');
      assert.ok((await items(1)).filter(item => item.url.endsWith(old.token)).every(item => item.state !== 2));
    }
    for (const [i, browser] of result.browsers.entries()) {
      const expected = result.deliveries.filter(d => d.to === i).map(d => path.basename(d.item.filePath)).sort();
      assert.deepEqual((await readdir(browser.directory)).sort(), expected);
    }
    assert.equal(result.loadedScripts.length, 3);
    mark('new-selection-and-trusted-continuation-deliver-verified-files-and-old-waits-never-read');
    if (waiting) {
      // Advertise one file from a survivor while all three members are still
      // present, then leave the sender with real outstanding close ACK debt.
      // A prior healthy native delivery is kept separate from that debt.
      const onward = await submit(2, 1, 'sender-exit-survivor', fresh.members);
      result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from: 2, recipients: [0, 1], text: onward.text }));
      const senderExit = result.senderDirectExit = {};
      senderExit.ownerBefore = await reads[0](observeRoomOwners, 'departingSender');
      assert.ok(senderExit.ownerBefore.senderSize > 0);
      senderExit.healthyBefore = await reads[2](id => {
        const owner = window.__catalogOwner();
        const message = owner.view.messages.find(m => m.file?.sourceId === id);
        return { member: owner.view.selfId, room: owner.view.roomCode, file: message.file,
          time: message.time, downloads: window.__downloadProbe.downloads.filter(d => d.type === 'register') };
      }, original.sourceId);
      await reads[2](holdProductCatalogAck, fresh.members[0]);
      await action(0, queued.sourceId, '关闭文件');
      await until(() => reads[2](() => window.__multiAck?.hits === 1), 'actual close ACK held on original native channel');
      // The two close ACKs travel over independent channels. Holding one does
      // not establish that the sender has already processed the other.
      senderExit.closing = await until(() => reads[0](({ id, member }) => {
        const source = window.__catalogOwner().fileSender.get(id);
        return source?.targets.some(t => t.memberId === member && t.closure === 'acknowledged') && source;
      }, { id: queued.sourceId, member: fresh.members[1] }), 'unheld peer acknowledges the same source close');
      assert.equal(senderExit.closing.closing, true); assert.equal(senderExit.closing.hasSource, false);
      assert.equal(senderExit.closing.targets.find(t => t.memberId === fresh.members[2]).closure, 'sent');
      assert.equal(senderExit.closing.targets.find(t => t.memberId === fresh.members[1]).closure, 'acknowledged');
      senderExit.ack = await reads[2](() => window.__multiAck);
      assert.equal(senderExit.ack.frame.type, 'file-source-ack');
      await reads[0](() => {
        const send = WebSocket.prototype.send;
        const proof = window.__senderExitSignal = { leaves: 0 };
        WebSocket.prototype.send = function(data) {
          const value = Reflect.apply(send, this, [data]);
          if (typeof data === 'string' && JSON.parse(data).type === 'leave') { proof.leaves++; WebSocket.prototype.send = send; }
          return value;
        };
      });
      await pages[0].bringToFront(); senderExit.direct = await exitTransferRoom(pages[0]);
      senderExit.signal = await reads[0](() => window.__senderExitSignal); assert.equal(senderExit.signal.leaves, 1);
      senderExit.ownerAfter = await until(() => reads[0](() => {
        const old = window.__roomOwnerSamples.departingSender();
        return ['sender', 'receiver', 'rtc'].every(k => old.disposals[k]?.state === 'complete') && old;
      }), 'sender native disposals complete with unacknowledged directory closure');
      assertReleasedOwners([senderExit.ownerAfter]);
      for (const i of [1, 2]) await until(() => reads[i](departed => {
        const owner = window.__catalogOwner();
        return owner.view.members.length === 2 && !owner.view.members.some(m => m.id === departed)
          && window.__productPeers().length === 1 && window.__catalogResources.usedBytes === 32768;
      }, fresh.members[0]), 'survivors remove sender while retaining their mutual native connection');
      senderExit.healthyAfter = await reads[2](id => {
        const owner = window.__catalogOwner();
        const message = owner.view.messages.find(m => m.file?.sourceId === id);
        return { member: owner.view.selfId, room: owner.view.roomCode, file: message.file,
          time: message.time, downloads: window.__downloadProbe.downloads.filter(d => d.type === 'register') };
      }, original.sourceId);
      const beforeHealthy = senderExit.healthyBefore, afterHealthy = senderExit.healthyAfter;
      for (const key of ['member', 'room', 'time', 'downloads']) assert.deepEqual(afterHealthy[key], beforeHealthy[key]);
      for (const key of ['sourceId', 'sourceSequence', 'sourceGeneration', 'transferId', 'intentId', 'requestId', 'phase', 'progress', 'transferredBytes'])
        assert.deepEqual(afterHealthy.file[key], beforeHealthy.file[key]);
      assert.equal(afterHealthy.file.phase, 'delivered');
      assert.deepEqual(await items(2), [healthy.item]); assert.deepEqual(await hashFile(healthy.item.filePath), healthy.expected);
      senderExit.ackReplay = await reads[2](() => {
        const gate = window.__multiAck;
        try { window.__releaseMultiAck(); return { sent: true }; }
        catch (error) { return { name: error.name, channelState: window.__downloadProbe.channels[gate.peer.fileChannelId].readyState }; }
        finally { delete window.__releaseMultiAck; }
      });
      assert.deepEqual(senderExit.ackReplay, { name: 'InvalidStateError', channelState: 'closed' });
      assert.deepEqual(await reads[0](() => window.__roomOwnerSamples.departingSender()), senderExit.ownerAfter);
      const survivorFile = onward.inputs[0];
      const afterSenderExit = await finish(1, survivorFile, await start(1, survivorFile, '接收文件'));
      senderExit.survivorDelivery = afterSenderExit;
      const survivorText = '发送者直接退出后，留房成员继续传文件与文字';
      await pages[1].bringToFront(); await pages[1].getByLabel('输入消息', { exact: true }).fill(survivorText);
      await pages[1].getByRole('button', { name: '发送', exact: true }).click();
      senderExit.survivorReceipt = await assertProductTextReceipt({ pages: [pages[1], pages[2]], reads: [reads[1], reads[2]], from: 0, text: survivorText });
      for (const i of [1, 2]) assert.equal(await reads[i](() => window.__catalogResources.usedBytes), 32768);
      mark('sender-one-trusted-exit-releases-pending-close-ACK-and-all-File-owners-preserving-healthy-SHA-and-survivor-transfer');
    }

  } finally {
    await read(() => { window.__oldExitWrite?.release(); window.__releaseMultiWrite?.(); });
  }
}
