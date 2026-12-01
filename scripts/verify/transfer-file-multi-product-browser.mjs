import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readdir } from 'node:fs/promises';
import { snapshotFileProduct } from './transfer-file-product-observer.mjs';
import { captureProductViewport, waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { assertProductTextRecipients, receiveProductFile, finishProductFile } from './transfer-file-product-receipts.mjs';

// Both controls operate on the real platform boundary. Observation and release
// use CDP userGesture:false; every product selection remains a trusted UI action.
export function holdProductCatalogAck(memberId) {
  const peer = window.__productPeers().find(p => p.memberId === memberId);
  const channel = window.__downloadProbe.channels[peer.fileChannelId], send = channel.send;
  const gate = window.__multiAck = { peer, hits: 0, released: false };
  channel.send = function(data) {
    const frame = typeof data === 'string' && JSON.parse(data);
    if (!gate.hits && frame.type === 'file-source-ack') {
      Object.assign(gate, { hits: 1, frame, capturedAt: performance.now(), capturedWall: Date.now(), raw: data,
        generations: window.__catalogOwner().rtc.files.generations(memberId) });
      window.__releaseMultiAck = () => {
        if (gate.released) return;
        channel.send = send;
        Reflect.apply(send, channel, [data]);
        Object.assign(gate, { released: true, releasedAt: performance.now(), releasedWall: Date.now(), channelState: channel.readyState });
      };
      return;
    }
    return Reflect.apply(send, this, [data]);
  };
}
export function holdProductWriteSettlement() {
  const original = WritableStreamDefaultWriter.prototype.write;
  const gate = window.__multiWrite = { hits: 0, released: false };
  WritableStreamDefaultWriter.prototype.write = function(chunk) {
    const writing = Reflect.apply(original, this, [chunk]);
    if (!gate.hits && chunk instanceof Uint8Array && chunk.length) {
      Object.assign(gate, { hits: 1, bytes: chunk.byteLength, startedAt: performance.now() });
      WritableStreamDefaultWriter.prototype.write = original;
      return writing.then(value => new Promise(resolve => {
        gate.nativeSettledAt = performance.now();
        window.__releaseMultiWrite = () => {
          if (gate.released) return;
          Object.assign(gate, { released: true, releasedAt: performance.now() }); resolve(value);
        };
      }));
    }
    return writing;
  };
}

export async function verifyMultiRecipientIsolation({ pages, reads, downloadReads, result, report, root, check }) {
  assert.equal(pages.length, 3);
  const snapshot = i => snapshotFileProduct({ evaluate: reads[i] });
  const snapshots = () => Promise.all(reads.map((_, i) => snapshot(i)));
  const state = (i, sourceId) => reads[i](id => window.__catalogOwner().fileReceiver.records().find(r => r.source.sourceId === id), sourceId);
  const items = i => downloadReads[i](() => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
    .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state, filePath: item.filePath })));
  const row = (i, id) => pages[i].locator('[data-message-id=' + JSON.stringify(result.rowIds[i][id]) + ']');
  const action = async (i, id, label) => { await pages[i].bringToFront(); await row(i, id).getByRole('button', { name: label, exact: true }).click(); };
  const screenshot = async (i, name) => { await pages[i].bringToFront(); await captureProductViewport({ page: pages[i], path: path.join(root, name + '.png'), evaluate: reads[i], captures: (result.captures ??= []) }); };
  const target = (s, id, to) => s.sources.find(source => source.sourceId === id).targets.find(t => t.memberId === result.members[to]);
  const sourceKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType'];
  result.initial = await snapshots();
  result.peers = await Promise.all(reads.map(read => read(() => window.__productPeers())));
  for (const [i, s] of result.initial.entries()) {
    assert.equal(result.peers[i].length, 2); assert.equal(s.reservedBytes, result.readyBudgets[i]);
    assert.ok(s.reservedBytes > 0);
  }
  for (let i = 0; i < 4; i++) {
    const directory = path.join(root, 'multi/inputs', String(i)); await mkdir(directory, { recursive: true });
    const file = path.join(directory, 'same-name.bin'), bytes = Buffer.alloc(262147 + i, 71 + i);
    await writeFile(file, bytes);
    result.inputs.push({ index: i, path: file, name: path.basename(file), sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '添加附件', exact: true }).click();
  const choosing = pages[0].waitForEvent('filechooser'); await pages[0].getByRole('button', { name: '文件', exact: true }).click();
  const chooser = await choosing; assert.equal(chooser.isMultiple(), true); await chooser.setFiles(result.inputs.map(f => f.path));
  result.selected = await reads[0](() => ({ events: window.__batchFiles.events,
    draft: window.__catalogOwner().fileDraft.entries().map(({ sourceId, file }) => ({ sourceId, ...window.__batchFiles.describe(file) })) }));
  assert.equal(result.selected.events.length, 1); assert.equal(result.selected.events[0].trusted, true);
  assert.equal(new Set(result.selected.draft.map(f => f.identity)).size, 4);
  assert.deepEqual(result.selected.draft.map(({ sourceId, ...f }) => f), result.selected.events[0].files);
  assert.deepEqual(result.selected.draft.map(f => f.size), result.inputs.map(f => f.sizeBytes));
  const ids = result.selected.draft.map(f => f.sourceId); assert.equal(new Set(ids).size, 4);
  const text = '同次文字与四份同名附件：慢端隔离';
  await pages[0].getByLabel('输入消息').fill(text); await screenshot(0, 'multi-draft');
  await reads[1](holdProductCatalogAck, result.members[0]);
  await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '发送', exact: true }).click();
  await until(() => reads[1](() => window.__multiAck.hits === 1), 'real catalog ACK held');
  await until(() => reads[0](memberId => window.__catalogOwner().fileSources.size === 4
    && Array.from(window.__catalogOwner().fileSources.keys()).every(id => window.__catalogOwner().fileSender.get(id).targets
      .find(t => t.memberId === memberId).notification === 'notified'), result.members[2]), 'healthy peer receives all directories');
  result.submissions = await reads[0](() => window.__composerSubmissions);
  assert.equal(result.submissions.length, 1); assert.equal(result.submissions[0].text, text);
  assert.deepEqual(result.submissions[0].result, { admitted: ids, retained: [] });
  assert.deepEqual(result.submissions[0].entries, result.selected.draft);
  assert.deepEqual([...result.submissions[0].memberIds].sort(), result.members.slice(1).sort());
  assert.ok(result.submissions[0].gesture.trusted && result.submissions[0].gesture.active);
  result.ackHeld = await snapshots(); result.ackCapture = await reads[1](() => window.__multiAck);
  result.rowIds = result.ackHeld.map(s => Object.fromEntries(s.rows.map(r => [r.file.sourceId, r.id])));
  assert.equal(result.ackHeld[0].draft.length, 0);
  assert.deepEqual(result.ackHeld[1].received.map(r => r.source.sourceId), [ids[0]]);
  assert.deepEqual(result.ackHeld[2].received.map(r => r.source.sourceId), ids);
  for (const [index, id] of ids.entries()) {
    const source = result.ackHeld[0].sources.find(s => s.sourceId === id);
    assert.equal(source.hasSource, true); assert.deepEqual(source.targets.map(t => t.memberId).sort(), result.members.slice(1).sort());
    assert.equal(target(result.ackHeld[0], id, 1).notification, index ? 'queued' : 'sent');
    assert.equal(target(result.ackHeld[0], id, 2).notification, 'notified');
  }
  for (const [i, s] of result.ackHeld.entries()) {
    assert.deepEqual(s.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
    assert.equal(s.reservedBytes, result.readyBudgets[i]); assert.equal(s.binaryBytes, 0); assert.equal(s.iframes, 0);
    assert.equal(s.downloads.length, 0); assert.equal(s.fileActivity, 0); assert.equal(s.requestActivity, 0); assert.equal(s.protecting, 0);
    assert.ok(!s.frames.some(f => ['file-source-request', 'file-offer'].includes(f.type)));
    assert.deepEqual(await items(i), []); assert.deepEqual(await readdir(result.browsers[i].directory), []);
    assert.deepEqual(await reads[i](() => window.__batchFiles.reads), []);
  }
  check('one-held-real-ACK-blocks-only-its-peer-all-four-same-name-Files-admitted-with-zero-early-content');
  async function receive(to, index) {
    const delivery = await receiveProductFile({ pages, reads, downloadReads, from: 0, to, sourceId: ids[index],
      rowId: result.rowIds[to][ids[index]], input: result.inputs[index], fileIdentity: result.selected.draft[index].identity,
      directory: result.browsers[to].directory, previousDeliveries: result.deliveries, baselineBytes: result.readyBudgets[to] });
    result.deliveries.push({ to, index, ...delivery }); report.downloads.push({ index: to, ...delivery }); return delivery;
  }
  await receive(2, 3);
  result.ackHealthyComplete = await snapshots();
  assert.deepEqual(result.ackHealthyComplete[1].received, result.ackHeld[1].received);
  assert.deepEqual(result.ackHealthyComplete[0].sources.map(s => s.targets.find(t => t.memberId === result.members[1])),
    result.ackHeld[0].sources.map(s => s.targets.find(t => t.memberId === result.members[1])));
  assert.equal((await reads[1](() => window.__multiAck)).released, false);
  await screenshot(1, 'multi-ack-held'); await screenshot(2, 'multi-ack-healthy-delivered');
  await reads[1](() => window.__releaseMultiAck());
  await until(() => reads[0](() => Array.from(window.__catalogOwner().fileSources.keys()).every(id =>
    window.__catalogOwner().fileSender.get(id).targets.every(t => t.notification === 'notified'))), 'released ACK drains original directory order');
  result.ackReleased = await reads[1](() => window.__multiAck);
  assert.deepEqual(result.ackReleased.frame, result.ackCapture.frame);
  assert.deepEqual(result.ackReleased.generations, result.ackCapture.generations);
  assert.equal(result.ackReleased.raw, result.ackCapture.raw);
  assert.equal(result.ackReleased.frame.sourceGeneration, result.ackCapture.generations.remote);
  assert.equal(result.ackReleased.hits, 1); assert.equal(result.ackReleased.channelState, 'open');
  assert.ok(result.ackReleased.releasedAt - result.ackReleased.capturedAt < 30000);
  result.directoryComplete = await snapshots();
  result.rowIds = result.directoryComplete.map(s => Object.fromEntries(s.rows.map(r => [r.file.sourceId, r.id])));
  assert.deepEqual(result.directoryComplete[1].received.map(r => r.source.sourceId), ids);
  const slowChannelId = result.peers[1].find(p => p.memberId === result.members[0]).fileChannelId;
  const slowAdds = result.directoryComplete[1].frames.filter(f => f.type === 'file-source-add' && f.direction === 'received' && f.channelId === slowChannelId);
  assert.deepEqual(slowAdds.map(f => f.sourceId), ids);
  assert.ok(slowAdds.slice(1).every((f, i) => f.sourceSequence > slowAdds[i].sourceSequence && f.catalogSequence > slowAdds[i].catalogSequence));
  const releasedAck = result.directoryComplete[1].frames.filter(f => f.type === 'file-source-ack' && f.direction === 'sent' && f.channelId === slowChannelId
    && f.catalogSequence === result.ackCapture.frame.catalogSequence && f.sourceGeneration === result.ackCapture.frame.sourceGeneration);
  assert.equal(releasedAck.length, 1);
  for (const [key, value] of Object.entries(result.ackCapture.frame)) assert.equal(releasedAck[0][key], value);
  assert.ok(slowAdds.slice(1).every(f => f.atMs >= releasedAck[0].atMs));
  result.directoryEvidence = [];
  for (const to of [1, 2]) for (const [index, id] of ids.entries()) {
    const t = target(result.directoryComplete[0], id, to), remote = result.directoryComplete[to].received.find(r => r.source.sourceId === id);
    const localPeer = result.peers[0].find(p => p.memberId === result.members[to]), remotePeer = result.peers[to].find(p => p.memberId === result.members[0]);
    assert.deepEqual(remote.source, t.source); assert.equal(remote.memberId, result.members[0]);
    assert.equal(remote.source.sizeBytes, result.inputs[index].sizeBytes);
    const add = result.directoryComplete[0].frames.filter(f => f.type === 'file-source-add' && f.direction === 'sent' && f.sourceId === id && f.channelId === localPeer.fileChannelId);
    const received = result.directoryComplete[to].frames.filter(f => f.type === 'file-source-add' && f.direction === 'received' && f.sourceId === id && f.channelId === remotePeer.fileChannelId);
    assert.equal(add.length, 1); assert.equal(received.length, 1);
    for (const key of sourceKeys) assert.equal(add[0][key], t.source[key]);
    for (const key of [...sourceKeys, 'catalogSequence']) assert.equal(received[0][key], add[0][key]);
    const ack = result.directoryComplete[0].frames.filter(f => f.type === 'file-source-ack' && f.direction === 'received'
      && f.channelId === localPeer.fileChannelId && f.sourceGeneration === add[0].sourceGeneration && f.catalogSequence === add[0].catalogSequence);
    const remoteAck = result.directoryComplete[to].frames.filter(f => f.type === 'file-source-ack' && f.direction === 'sent'
      && f.channelId === remotePeer.fileChannelId && f.sourceGeneration === add[0].sourceGeneration && f.catalogSequence === add[0].catalogSequence);
    assert.equal(ack.length, 1); assert.equal(remoteAck.length, 1); assert.equal(ack[0].trusted, true); assert.equal(received[0].trusted, true);
    const generations = await reads[to](id => window.__catalogOwner().rtc.files.generations(id), result.members[0]);
    assert.equal(t.source.sourceGeneration, generations.remote);
    result.directoryEvidence.push({ to, index, target: t, remote, add: add[0], received: received[0], ack: ack[0], remoteAck: remoteAck[0], generations });
  }
  assert.deepEqual(result.directoryComplete[0].sources.map(s => s.targets.find(t => t.memberId === result.members[2])),
    result.ackHealthyComplete[0].sources.map(s => s.targets.find(t => t.memberId === result.members[2])));
  check('healthy-native-SHA-finishes-before-original-ACK-release-then-all-eight-add-ACKs-match-peer-and-generation');
  const previous = await state(1, ids[1]), prior = (await items(1)).map(item => item.id);
  await reads[1](holdProductWriteSettlement); await action(1, ids[1], '接收文件');
  const writeSelectionGesture = await reads[1](() => window.__downloadProbe.clicks.at(-1));
  await until(() => reads[1](() => !!window.__releaseMultiWrite), 'actual native write settled and held');
  const active = await state(1, ids[1]); assert.equal(active.state, 'transferring');
  await action(1, ids[2], '接收文件'); const queued = await state(1, ids[2]); assert.equal(queued.state, 'queued');
  assert.ok(queued.intentId); assert.equal(queued.request, undefined); assert.equal(queued.transferId, undefined);
  result.writeHeld = await snapshots();
  assert.equal(result.writeHeld[1].requestActivity, 2); assert.ok(result.writeHeld[1].fileActivity > 0);
  assert.equal(result.writeHeld[1].protecting, 1); assert.ok(result.writeHeld[1].reservedBytes > result.readyBudgets[1]);
  await receive(2, 1);
  result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from: 0, recipients: [1, 2], text }));
  result.writeHealthyComplete = await snapshots();
  assert.deepEqual(await state(1, ids[1]), active); assert.deepEqual(await state(1, ids[2]), queued);
  assert.equal(result.writeHealthyComplete[1].counters.sinks, 1);
  assert.equal(result.writeHealthyComplete[1].requestActivity, 2); assert.ok(result.writeHealthyComplete[1].fileActivity > 0);
  assert.equal(result.writeHealthyComplete[1].protecting, 1); assert.ok(result.writeHealthyComplete[1].reservedBytes > result.readyBudgets[1]);
  assert.equal((await reads[1](() => window.__multiWrite)).released, false);
  await screenshot(1, 'multi-write-held-queued'); await screenshot(2, 'multi-write-healthy-delivered');
  check('real-write-and-local-queue-retain-slow-peer-responsibility-healthy-same-source-and-original-text-progress');
  await reads[1](() => window.__releaseMultiWrite());
  const heldDelivery = await finishProductFile({ pages, reads, downloadReads, from: 0, to: 1, sourceId: ids[1], input: result.inputs[1],
    fileIdentity: result.selected.draft[1].identity, directory: result.browsers[1].directory, previousDeliveries: result.deliveries,
    previous, prior, baselineBytes: result.readyBudgets[1], expectedIntent: active.intentId, expectDrained: false, selectionGesture: writeSelectionGesture });
  result.deliveries.push({ to: 1, index: 1, ...heldDelivery }); report.downloads.push({ index: 1, ...heldDelivery });
  await until(async () => (await state(1, ids[2])).state === 'ready', 'queued intent becomes ready');
  await until(() => reads[1](budget => !window.__catalogOwner().fileActivity.size && window.__catalogResources.usedBytes === budget, result.readyBudgets[1]), 'real write payload drained while ready');
  result.ready = await snapshot(1);
  assert.equal(result.ready.requestActivity, 1); assert.equal(result.ready.protecting, 1);
  assert.equal(result.ready.counters.sinks, 1); assert.equal((await state(1, ids[2])).request, undefined);
  await screenshot(1, 'multi-ready');
  const readyPrior = (await items(1)).map(item => item.id);
  await action(1, ids[2], '继续下载文件');
  const readySelectionGesture = await reads[1](() => window.__downloadProbe.clicks.at(-1));
  const queuedDelivery = await finishProductFile({ pages, reads, downloadReads, from: 0, to: 1, sourceId: ids[2], input: result.inputs[2],
    fileIdentity: result.selected.draft[2].identity, directory: result.browsers[1].directory, previousDeliveries: result.deliveries,
    previous: queued, prior: readyPrior, baselineBytes: result.readyBudgets[1], expectedIntent: queued.intentId, selectionGesture: readySelectionGesture });
  result.deliveries.push({ to: 1, index: 2, ...queuedDelivery }); report.downloads.push({ index: 1, ...queuedDelivery });
  result.writeReleased = await reads[1](() => window.__multiWrite);
  assert.equal(result.writeReleased.hits, 1); assert.ok(result.writeReleased.releasedAt >= result.writeReleased.nativeSettledAt);
  await receive(1, 3);
  result.final = await snapshots();
  for (const to of [1, 2]) {
    const untouched = await state(to, ids[0]); assert.equal(untouched.intentId, undefined); assert.equal(untouched.request, undefined);
    assert.equal(untouched.transferId, undefined);
  }
  assert.equal((await state(2, ids[2])).intentId, undefined);
  for (const to of [1, 2]) {
    const selectedIds = result.deliveries.filter(d => d.to === to).map(d => ids[d.index]);
    const requests = result.final[to].frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent');
    assert.deepEqual(requests.map(f => f.sourceId).sort(), [...selectedIds].sort());
    const offers = result.final[to].frames.filter(f => f.type === 'file-offer' && f.direction === 'received');
    assert.deepEqual(offers.map(f => f.sourceId).sort(), [...selectedIds].sort());
    assert.equal(result.final[to].counters.sinks, selectedIds.length);
    assert.equal(result.final[to].downloads.filter(e => e.type === 'register').length, selectedIds.length);
  }
  assert.deepEqual(result.final[0].sources.map(s => s.targets.find(t => t.memberId === result.members[2])),
    result.writeHealthyComplete[0].sources.map(s => s.targets.find(t => t.memberId === result.members[2])));
  assert.deepEqual(result.final[2], result.writeHealthyComplete[2]);
  for (const [i, s] of result.final.entries()) {
    assert.equal(s.reservedBytes, result.readyBudgets[i]); assert.equal(s.protecting, 0); assert.equal(s.requestActivity, 0); assert.equal(s.fileActivity, 0);
    assert.ok(s.received.every(r => !['queued', 'ready', 'transferring'].includes(r.state)));
    assert.equal((await readdir(result.browsers[i].directory)).length, result.deliveries.filter(d => d.to === i).length);
  }
  await screenshot(1, 'multi-drained');
  check('new-trusted-ready-click-preserves-intent-five-system-SHAs-unselected-zero-content-healthy-targets-unchanged');
  for (const id of ids) {
    await action(0, id, '关闭文件');
    await until(() => reads[0](id => !window.__catalogOwner().fileSender.get(id), id), 'File reference released after close ACKs');
  }
  result.closed = await snapshots();
  assert.equal(result.closed[0].sources.length, 0); assert.equal(result.closed[0].draft.length, 0);
  for (const s of result.closed.slice(1)) assert.ok(s.received.every(r => !r.available));
  check('all-File-sources-close-after-explicit-intent-termination-before-room-and-process-teardown');
}
