import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readdir } from 'node:fs/promises';
import { snapshotFileProduct } from './transfer-file-product-observer.mjs';
import { captureProductViewport, waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { assertProductTextRecipients, receiveProductFile } from './transfer-file-product-receipts.mjs';
import { hashFile } from './transfer-file-product-download-browser.mjs';

// Fail exactly the first nonempty real writer call. Cleanup remains native;
// neither owner state nor writer.closed/releaseLock/SW results are fabricated.
export function failNextWrite() {
  const prototype = WritableStreamDefaultWriter.prototype, write = prototype.write;
  const probe = window.__retryWrite = { failures: 0, releaseCalls: 0, released: false };
  prototype.write = function(chunk) {
    if (!(chunk instanceof Uint8Array) || !chunk.byteLength) return Reflect.apply(write, this, [chunk]);
    prototype.write = write;
    Object.assign(probe, { failures: 1, restored: true, sizeBytes: chunk.byteLength, atMs: Date.now() });
    void this.closed.catch(error => { probe.closedError = error.name; probe.closedAtMs = Date.now(); });
    const release = this.releaseLock;
    this.releaseLock = function(...args) {
      this.releaseLock = release; probe.releaseCalls++;
      const value = Reflect.apply(release, this, args);
      probe.released = true; probe.releasedAtMs = Date.now(); return value;
    };
    return Promise.reject(new DOMException('Injected one-shot receiver write failure', 'QuotaExceededError'));
  };
}

export async function verifyRetryRecipientIsolation({ pages, reads, downloadReads, result, report, root, check, roomCode }) {
  assert.equal(pages.length, 4);
  const sourceKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType'];
  const snapshot = async i => {
    // Readiness and route sampling are independent. Compare full snapshots
    // only after the native sampler has classified all connected paths.
    await until(() => reads[i](() => { const view = window.__catalogOwner().view;
      return view.screen !== 'chat' || view.members.every(m => m.id === view.selfId || ['direct', 'relay'].includes(m.path));
    }), 'native path observation ' + i);
    return snapshotFileProduct({ evaluate: reads[i] });
  };
  const snapshots = () => Promise.all(reads.map((_, i) => snapshot(i)));
  const items = i => downloadReads[i](() => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
    .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state, filePath: item.filePath })));
  const physical = async i => Promise.all((await readdir(result.browsers[i].directory)).map(async name => {
    const file = path.join(result.browsers[i].directory, name); return { path: file, ...await hashFile(file) };
  }));
  const target = (s, id, to) => s.sources.find(s => s.sourceId === id).targets.find(t => t.memberId === result.members[to]);
  const row = (i, id) => pages[i].locator('[data-message-id=' + JSON.stringify(id) + ']');
  const rowFor = async (i, source) => reads[i](source => window.__catalogOwner().view.messages.find(m => m.file
    && ['sourceId', 'sourceGeneration', 'sourceSequence'].every(k => m.file[k] === source[k]))?.id, source);
  const screenshot = async (i, name) => { await pages[i].bringToFront(); await captureProductViewport({ page: pages[i], path: path.join(root, name + '.png'), evaluate: reads[i], captures: (result.captures ??= []) }); };
  const drained = async () => {
    for (const [i, read] of reads.entries()) await until(() => read(bytes => !window.__catalogOwner().fileActivity.size
      && !window.__catalogOwner().requestActivity.size && !window.__catalogOwner().protectingLeave
      && window.__catalogResources.usedBytes === bytes, result.readyBudgets[i]), 'peer payload drained ' + i);
  };
  result.initial = await snapshots();
  assert.equal(result.initial[3].reservedBytes, 0);
  assert.equal(await pages[3].locator('#transfer-app[data-screen=chat]').count(), 0);
  result.peers = await Promise.all(reads.map(read => read(() => window.__productPeers?.() ?? [])));
  result.originalMembers = result.members.slice(0, 3);
  result.directoryEvidence = [];

  async function submit(count, text, recipients) {
    const offset = result.inputs.length, files = [];
    for (let i = offset; i < offset + count; i++) {
      const directory = path.join(root, 'retry/inputs', String(i)); await mkdir(directory, { recursive: true });
      const file = path.join(directory, 'same-name.bin'), bytes = Buffer.alloc(262147 + i, 91 + i);
      await writeFile(file, bytes); files.push(file);
      result.inputs.push({ index: i, path: file, name: path.basename(file), sizeBytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    const before = await snapshots();
    await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '添加附件', exact: true }).click();
    const choosing = pages[0].waitForEvent('filechooser'); await pages[0].getByRole('button', { name: '文件', exact: true }).click();
    const chooser = await choosing; assert.equal(chooser.isMultiple(), true); await chooser.setFiles(files);
    const selected = await reads[0](() => ({ event: window.__batchFiles.events.at(-1),
      draft: window.__catalogOwner().fileDraft.entries().map(({ sourceId, file }) => ({ sourceId, ...window.__batchFiles.describe(file) })) }));
    assert.ok(selected.event.trusted); assert.equal(selected.event.type, 'change');
    assert.equal(selected.draft.length, count);
    assert.deepEqual(selected.draft.map(({ sourceId, ...f }) => f), selected.event.files);
    assert.deepEqual(selected.draft.map(f => f.size), result.inputs.slice(offset).map(f => f.sizeBytes));
    result.selected ??= { draft: [] }; result.selected.draft.push(...selected.draft);
    assert.equal(new Set(result.selected.draft.map(f => f.identity)).size, result.inputs.length);
    const ids = selected.draft.map(f => f.sourceId);
    assert.equal(new Set(result.selected.draft.map(f => f.sourceId)).size, result.inputs.length);
    await pages[0].getByLabel('输入消息').fill(text);
    await pages[0].getByRole('button', { name: '发送', exact: true }).click();
    const submission = await reads[0](() => window.__composerSubmissions.at(-1));
    assert.deepEqual(submission.result, { admitted: ids, retained: [] }); assert.equal(submission.text, text);
    assert.deepEqual(submission.entries, selected.draft);
    assert.deepEqual(submission.memberIds.sort(), recipients.map(i => result.members[i]).sort());
    assert.ok(submission.gesture.trusted && submission.gesture.active);
    await until(() => reads[0](ids => ids.every(id => window.__catalogOwner().fileSender.get(id)?.targets.every(t => t.notification === 'notified')), ids), 'new batch exact directory ACKs');
    const after = await snapshots(), batch = { ids, selected, submission, before, after }; result.batches.push(batch);
    assert.equal(after[0].draft.length, 0);
    for (const [i, s] of after.entries()) {
      assert.deepEqual(s.counters, before[i].counters); assert.equal(s.binaryBytes, before[i].binaryBytes);
      assert.equal(s.reservedBytes, result.readyBudgets[i]); assert.deepEqual(s.downloads, before[i].downloads);
      assert.equal(s.requestActivity, 0); assert.equal(s.fileActivity, 0); assert.equal(s.protecting, 0);
      assert.ok(s.frames.slice(before[i].frames.length).every(f => ['file-source-add', 'file-source-ack'].includes(f.type)));
    }
    for (const id of ids) {
      assert.deepEqual(after[0].sources.find(s => s.sourceId === id).targets.map(t => t.memberId).sort(), recipients.map(i => result.members[i]).sort());
      for (const to of recipients) await directoryEvidence(before, after, id, to);
    }
    return ids;
  }
  async function directoryEvidence(before, after, id, to) {
    const t = target(after[0], id, to), remote = after[to].received.find(r => sourceKeys.every(k => r.source[k] === t.source[k]));
    assert.ok(remote); assert.equal(remote.memberId, result.members[0]);
    const lp = result.peers[0].find(p => p.memberId === result.members[to]), rp = result.peers[to].find(p => p.memberId === result.members[0]);
    const local = after[0].frames.slice(before[0].frames.length), other = after[to].frames.slice(before[to].frames.length);
    const add = local.filter(f => f.direction === 'sent' && f.type === 'file-source-add' && f.sourceId === id && f.channelId === lp.fileChannelId);
    const received = other.filter(f => f.direction === 'received' && f.type === 'file-source-add' && f.sourceId === id && f.channelId === rp.fileChannelId);
    assert.equal(add.length, 1); assert.equal(received.length, 1);
    for (const key of sourceKeys) assert.equal(add[0][key], t.source[key]);
    for (const key of [...sourceKeys, 'catalogSequence']) assert.equal(received[0][key], add[0][key]);
    const ack = local.filter(f => f.direction === 'received' && f.type === 'file-source-ack' && f.channelId === lp.fileChannelId
      && f.sourceGeneration === add[0].sourceGeneration && f.catalogSequence === add[0].catalogSequence);
    const remoteAck = other.filter(f => f.direction === 'sent' && f.type === 'file-source-ack' && f.channelId === rp.fileChannelId
      && f.sourceGeneration === add[0].sourceGeneration && f.catalogSequence === add[0].catalogSequence);
    assert.equal(ack.length, 1); assert.equal(remoteAck.length, 1); assert.ok(ack[0].trusted && received[0].trusted);
    const generations = await reads[to](id => window.__catalogOwner().rtc.files.generations(id), result.members[0]);
    assert.equal(generations.remote, t.source.sourceGeneration);
    result.directoryEvidence.push({ to, id, target: t, remote, add: add[0], received: received[0], ack: ack[0], remoteAck: remoteAck[0], generations });
  }
  async function receive(to, index) {
    const id = result.selected.draft[index].sourceId;
    const source = target(await snapshot(0), id, to).source;
    const delivery = await receiveProductFile({ pages, reads, downloadReads, from: 0, to, sourceId: id, rowId: await rowFor(to, source),
      input: result.inputs[index], fileIdentity: result.selected.draft[index].identity, directory: result.browsers[to].directory,
      previousDeliveries: result.deliveries, baselineBytes: result.readyBudgets[to] });
    result.deliveries.push({ to, index, ...delivery }); report.downloads.push({ index: to, ...delivery }); return delivery;
  }
  const oldText = '旧批文字和两份同名附件：单端失败后冻结目标';
  const oldIds = await submit(2, oldText, [1, 2]), id = oldIds[0];
  check('three-original-members-admit-two-independent-Files-four-exact-directories-no-early-content');
  const failedSource = target(result.batches[0].after[0], id, 1).source;
  const failedRow = await rowFor(1, failedSource);
  await reads[1](failNextWrite);
  await pages[1].bringToFront(); await row(1, failedRow).getByRole('button', { name: '接收文件', exact: true }).click();
  const failed = await until(() => reads[1](id => window.__catalogOwner().fileReceiver.records().find(r => r.source.sourceId === id
    && r.state === 'failed' && r.cleanup === 'complete'), id), 'actual failed write cleanup');
  assert.equal(failed.errorStage, 'receive-write'); assert.equal(failed.errorName, 'QuotaExceededError'); assert.equal(failed.writtenBytes, 0);
  await until(() => reads[0](({ id, memberId }) => { const t = window.__catalogOwner().fileSender.get(id).targets.find(t => t.memberId === memberId);
    return t.content === 'failed' && t.cleanup === 'complete'; }, { id, memberId: result.members[1] }), 'remote failed cancel cleanup');
  await drained();
  const states = await snapshots(), injection = await reads[1](() => window.__retryWrite);
  const failures = await reads[1](id => window.__catalogSessionFailures.filter(e => e.transferId === id), failed.transferId);
  assert.equal(failures.length, 1); assert.equal(failures[0].stage, 'receive-write'); assert.equal(failures[0].name, 'QuotaExceededError');
  assert.equal(injection.failures, 1); assert.equal(injection.restored, true); assert.equal(injection.releaseCalls, 1);
  assert.ok(injection.released); assert.equal(injection.closedError, 'AbortError'); assert.ok(injection.releasedAtMs >= injection.closedAtMs);
  const gesture = await reads[1](() => window.__downloadProbe.clicks.at(-1)); assert.ok(gesture.trusted && gesture.active);
  const remoteFailure = target(states[0], id, 1); assert.equal(remoteFailure.errorStage, undefined); assert.equal(remoteFailure.errorName, undefined);
  assert.equal(await row(1, failedRow).locator('[data-file-hint]').textContent(), '文件写入失败，请检查浏览器下载记录和保存位置后重试');
  assert.doesNotMatch(await row(1, failedRow).textContent(), /已保存|已交给浏览器/);
  const senderView = states[0].rows.find(r => r.file.sourceId === id).file;
  assert.ok(senderView.receivers.some(r => r.hint === '对方接收未完成，请对方查看此文件的提示后重试'));
  const registers = states[1].downloads.filter(e => e.type === 'register'); assert.equal(registers.length, 1);
  const registered = registers[0];
  assert.equal(states[1].downloads.filter(e => e.type === 'remove' && e.token === registered.token).length, 1);
  for (const s of states.slice(0, 2)) {
    const cancel = s.frames.filter(f => f.type === 'file-cancel' && f.transferId === failed.transferId);
    assert.equal(cancel.length, 1); assert.equal(cancel[0].reason, 'failed');
    assert.equal(s.frames.filter(f => f.type === 'file-delivered' && f.transferId === failed.transferId).length, 0);
  }
  const begin = await until(() => result.browserDownloadEvents?.find(e => e.index === 1 && e.type === 'downloadWillBegin' && e.url.endsWith(registered.token)), 'failed native download start');
  const terminal = await until(() => result.browserDownloadEvents.find(e => e.index === 1 && e.type === 'downloadProgress' && e.guid === begin.guid && e.state === 'canceled'), 'failed native download terminal');
  const failedItems = await items(1), failedDisk = await physical(1);
  assert.ok(failedItems.every(item => item.state !== 2)); assert.deepEqual(failedDisk, []);
  result.failedAttempt = { failed, states, injection, failures, gesture, registered, begin, terminal, items: failedItems, physical: failedDisk };
  await screenshot(1, 'retry-failed-original');
  const healthy = await receive(2, 0);
  result.beforeJoin = await snapshots(); result.healthyItems = await items(2); result.healthyPhysical = await physical(2);
  assert.deepEqual(result.beforeJoin[1], states[1]);
  assert.equal(await pages[3].locator('#transfer-app[data-screen=chat]').count(), 0);
  check('one-write-QuotaExceededError-keeps-local-stage-native-cleanup-and-canceled-download-healthy-peer-delivers-SHA');

  await pages[3].bringToFront(); await pages[3].getByLabel('房间码', { exact: true }).fill(roomCode);
  for (const read of reads) await until(() => read(() => Array.from(window.__catalogOwner().fileCapabilities.values()).filter(c => c.ready).length === 3), 'four peers ready');
  result.members = await Promise.all(reads.map(read => read(() => window.__catalogOwner().view.selfId)));
  assert.deepEqual(result.members.slice(0, 3), result.originalMembers);
  result.originalReadyBudgets = result.readyBudgets;
  result.readyBudgets = await Promise.all(reads.map(read => read(() => window.__catalogResources.usedBytes)));
  assert.ok(result.readyBudgets.every(bytes => bytes > 0));
  result.peers = await Promise.all(reads.map(read => read(() => window.__productPeers())));
  result.afterJoin = await snapshots();
  assert.deepEqual(result.afterJoin[0].sources, result.beforeJoin[0].sources);
  for (const i of [1, 2]) {
    assert.deepEqual(result.afterJoin[i].received, result.beforeJoin[i].received);
    assert.deepEqual(result.afterJoin[i].downloads, result.beforeJoin[i].downloads);
    assert.equal(result.afterJoin[i].binaryBytes, result.beforeJoin[i].binaryBytes);
  }
  async function oldTargetsFrozen(states) {
    for (const id of oldIds) {
      const s = states[0].sources.find(s => s.sourceId === id);
      assert.deepEqual(s.targets.map(t => t.memberId).sort(), result.originalMembers.slice(1).sort());
      assert.equal(states[3].received.some(r => r.source.sourceId === id), false);
      assert.equal(states[3].rows.some(r => r.file.sourceId === id), false);
      assert.equal(states[3].frames.some(f => f.sourceId === id), false);
      const peer = result.peers[0].find(p => p.memberId === result.members[3]);
      assert.equal(states[0].frames.some(f => f.sourceId === id && f.channelId === peer.fileChannelId), false);
    }
    assert.equal((await reads[3](text => window.__catalogOwner().view.messages.filter(m => m.text === text), oldText)).length, 0);
    assert.equal((await reads[3](text => window.__queueText.filter(f => f.text === text), oldText)).length, 0);
  }
  await oldTargetsFrozen(result.afterJoin);
  assert.equal(result.afterJoin[3].received.length, 0); assert.equal(result.afterJoin[3].binaryBytes, 0);
  assert.equal(result.afterJoin[3].counters.sinks, 0); assert.deepEqual(await items(3), []); assert.deepEqual(await physical(3), []);
  await screenshot(3, 'retry-later-member-no-old-files');
  check('fourth-member-joins-after-failure-and-delivery-old-targets-directories-and-content-stay-frozen');

  const senderRowId = result.afterJoin[0].rows.find(r => r.file.sourceId === id).id;
  await pages[0].bringToFront(); const details = row(0, senderRowId).locator('details');
  if (!await reads[0](id => document.querySelector('[data-message-id=' + JSON.stringify(id) + '] details').open, senderRowId)) await details.locator('summary').click();
  await row(0, senderRowId).locator('[data-action="retry-file"][data-member-id=' + JSON.stringify(result.members[1]) + ']').click();
  result.retryGesture = await reads[0](() => window.__downloadProbe.clicks.at(-1));
  assert.ok(result.retryGesture.trusted && result.retryGesture.active); assert.equal(result.retryGesture.action, 'retry-file');
  const retried = await until(() => reads[0](({ id, memberId, sequence }) => {
    const t = window.__catalogOwner().fileSender.get(id).targets.find(t => t.memberId === memberId);
    return t.notification === 'notified' && t.content === 'idle' && !t.retrying && t.source.sourceSequence > sequence && t;
  }, { id, memberId: result.members[1], sequence: failedSource.sourceSequence }), 'retry closes old identity then acknowledges fresh add');
  assert.equal(retried.source.sourceGeneration, failedSource.sourceGeneration);
  result.afterRetry = await snapshots();
  const channelId = result.peers[0].find(p => p.memberId === result.members[1]).fileChannelId;
  const retryFrames = result.afterRetry[0].frames.slice(result.afterJoin[0].frames.length).filter(f => f.channelId === channelId);
  assert.deepEqual(retryFrames.map(f => [f.direction, f.type]), [
    ['sent', 'file-source-close'], ['received', 'file-source-ack'], ['sent', 'file-source-add'], ['received', 'file-source-ack'],
  ]);
  const [close, closeAck, add, addAck] = retryFrames;
  for (const k of ['sourceId', 'sourceGeneration', 'sourceSequence']) assert.equal(close[k], failedSource[k]);
  assert.equal(closeAck.catalogSequence, close.catalogSequence); assert.equal(closeAck.sourceGeneration, close.sourceGeneration);
  assert.equal(addAck.catalogSequence, add.catalogSequence); assert.ok(add.catalogSequence > close.catalogSequence);
  assert.equal(add.sourceSequence, retried.source.sourceSequence); assert.ok(closeAck.trusted && addAck.trusted);
  const remotePeer = result.peers[1].find(p => p.memberId === result.members[0]);
  const remoteFrames = result.afterRetry[1].frames.slice(result.afterJoin[1].frames.length).filter(f => f.channelId === remotePeer.fileChannelId);
  assert.deepEqual(remoteFrames.map(f => [f.direction, f.type]), [
    ['received', 'file-source-close'], ['sent', 'file-source-ack'], ['received', 'file-source-add'], ['sent', 'file-source-ack'],
  ]);
  for (const [i, frame] of retryFrames.entries()) for (const k of ['type', 'sourceGeneration', 'catalogSequence']) assert.equal(remoteFrames[i][k], frame[k]);
  result.retry = { target: retried, frames: retryFrames, remoteFrames };
  await directoryEvidence(result.afterJoin, result.afterRetry, id, 1);
  assert.deepEqual(result.afterRetry[2], result.afterJoin[2]);
  assert.deepEqual(target(result.afterRetry[0], id, 2), healthy.senderTarget);
  await oldTargetsFrozen(result.afterRetry);
  const recovered = await receive(1, 0);
  for (const k of ['intentId', 'transferId']) assert.notEqual(recovered.received[k], failed[k]);
  assert.notEqual(recovered.received.request.requestId, failed.request.requestId);
  assert.ok(recovered.received.request.requestSequence > failed.request.requestSequence);
  assert.equal(recovered.received.request.requestGeneration, failed.request.requestGeneration);
  assert.deepEqual(recovered.received.source, retried.source); assert.notEqual(recovered.registered.token, registered.token);
  result.recovered = await snapshots();
  // Successful close cleanup removes the old receiver owner. Its historical
  // message keeps the original failure while the new identity owns the retry.
  assert.equal(result.recovered[1].received.some(r => sourceKeys.every(k => r.source[k] === failed.source[k])), false);
  const historical = result.recovered[1].rows.find(r => r.id === failedRow)?.file;
  assert.ok(historical); assert.equal(historical.sourceUnavailable, true); assert.equal(historical.phase, 'failed');
  for (const k of ['sourceId', 'sourceGeneration', 'sourceSequence']) assert.equal(historical[k], failed.source[k]);
  for (const k of ['intentId', 'transferId', 'writtenBytes']) assert.equal(historical[k], failed[k]);
  for (const k of ['requestId', 'requestSequence', 'requestGeneration']) assert.equal(historical[k], failed.request[k]);
  assert.equal(historical.saveWarning, states[1].rows.find(r => r.id === failedRow).file.saveWarning);
  assert.deepEqual(historical.actions.map(a => a.action), ['close-file']);
  assert.deepEqual(result.recovered[2], result.afterJoin[2]);
  assert.deepEqual(await items(2), result.healthyItems); assert.deepEqual(await physical(2), result.healthyPhysical);
  assert.deepEqual(target(result.recovered[0], id, 2), healthy.senderTarget);
  await oldTargetsFrozen(result.recovered);
  assert.deepEqual(await items(3), []); assert.deepEqual(await physical(3), []);
  result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from: 0, recipients: [1, 2], text: oldText }));
  await screenshot(1, 'retry-old-failure-and-new-delivery'); await screenshot(0, 'retry-original-target-details');
  check('trusted-target-retry-orders-close-ACK-add-ACK-new-full-identity-and-token-healthy-target-never-repeats');

  const newText = '新批文字和附件：后来成员仅接收本次提交';
  const newIds = await submit(1, newText, [1, 2, 3]);
  for (const to of [1, 2, 3]) await receive(to, 2);
  result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from: 0, recipients: [1, 2, 3], text: newText }));
  await drained(); result.final = await snapshots();
  await oldTargetsFrozen(result.final);
  for (const oldId of oldIds) assert.deepEqual(result.final[0].sources.find(s => s.sourceId === oldId), result.recovered[0].sources.find(s => s.sourceId === oldId));
  for (const to of [1, 2]) {
    const untouched = result.final[to].received.find(r => r.source.sourceId === oldIds[1]);
    assert.equal(untouched.state, 'idle'); assert.equal(untouched.intentId, undefined); assert.equal(untouched.request, undefined);
  }
  for (const [i, s] of result.final.entries()) {
    const attempts = result.deliveries.filter(d => d.to === i).length + (i === 1 ? 1 : 0);
    assert.equal(s.counters.sinks, attempts);
    assert.equal(s.frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent').length, attempts);
    assert.equal(s.downloads.filter(e => e.type === 'register').length, attempts);
    assert.equal(s.frames.filter(f => f.type === 'file-delivered' && f.direction === 'sent').length, result.deliveries.filter(d => d.to === i).length);
    assert.equal((await physical(i)).length, result.deliveries.filter(d => d.to === i).length);
    assert.equal((await items(i)).filter(item => item.state === 2).length, result.deliveries.filter(d => d.to === i).length);
    assert.equal(s.reservedBytes, result.readyBudgets[i]); assert.equal(s.protecting, 0);
  }
  result.finalItems = await Promise.all(reads.map((_, i) => items(i)));
  result.finalPhysical = await Promise.all(reads.map((_, i) => physical(i)));
  result.fileReads = await reads[0](() => window.__batchFiles.reads);
  assert.ok(result.fileReads.every(r => [result.selected.draft[0].identity, result.selected.draft[2].identity].includes(r.identity)));
  assert.equal(result.loadedScripts.length, 4);
  for (const i of [0, 1, 2, 3]) await screenshot(i, 'retry-final-' + i);
  check('new-batch-includes-later-member-five-system-SHAs-five-exact-text-receipts-old-batch-and-unselected-source-stable');
  for (const id of [...oldIds, ...newIds]) {
    const rowId = (await snapshot(0)).rows.find(r => r.file.sourceId === id).id;
    await pages[0].bringToFront(); await row(0, rowId).getByRole('button', { name: '关闭文件', exact: true }).click();
    await until(() => reads[0](id => !window.__catalogOwner().fileSender.get(id), id), 'closed File reference released');
  }
  result.closed = await snapshots();
  assert.equal(result.closed[0].sources.length, 0); assert.equal(result.closed[0].draft.length, 0);
  for (const s of result.closed) {
    assert.ok(s.received.every(r => !r.available && !['queued', 'ready', 'transferring', 'waiting'].includes(r.state)));
    assert.equal(s.fileActivity, 0); assert.equal(s.requestActivity, 0); assert.equal(s.protecting, 0);
  }
  check('all-selected-intents-terminal-and-File-references-closed-before-four-room-and-process-cleanups');
}
