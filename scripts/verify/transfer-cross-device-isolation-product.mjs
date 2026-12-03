import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { snapshotFileProduct } from './transfer-file-product-observer.mjs';
import { hashFile } from './transfer-file-product-download-browser.mjs';
import { waitForProductObservation as until, captureProductViewport } from './transfer-file-product-inputs.mjs';
import { finishProductFile, assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { holdProductCatalogAck, holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { failNextWrite } from './transfer-file-retry-product-browser.mjs';
import { observeRoomOwners } from './transfer-file-queue-room-product-browser.mjs';

// The cross-device launcher owns hosts, browsers, network and final room exit.
// This scenario only operates the three task pages and their original owners.
export async function verifyCrossDeviceIsolation({ pages, reads, downloadReads, result, root, directories, remoteHash, recordDownload, save }) {
  assert.equal(pages.length, 3);
  const healthy = 1, slow = 2, members = result.ready.map(item => item.member);
  assert.equal(new Set(members).size, 3);
  const evidence = result.isolation = { checks: [], captures: [], sourceFiles: [], selected: [], phases: [] };
  const stage = async name => { evidence.stage = name; evidence.phases.push({ name, atMs: Date.now() }); await save(); console.log('CROSS_ISOLATION ' + name); };
  const check = name => evidence.checks.push(name);
  const snapshot = i => snapshotFileProduct({ evaluate: reads[i] });
  const snapshots = () => Promise.all(reads.map((_, i) => snapshot(i)));
  const target = (state, id, to) => state.sources.find(source => source.sourceId === id).targets.find(item => item.memberId === members[to]);
  const sourceKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType'];
  const currentSource = async (to, index) => reads[0](({ id, member }) => window.__catalogOwner().fileSender.get(id).targets.find(t => t.memberId === member).source,
    { id: evidence.selected[index].sourceId, member: members[to] });
  const state = async (to, index) => reads[to](source => window.__catalogOwner().fileReceiver.records().find(r =>
    ['sourceId', 'sourceGeneration', 'sourceSequence'].every(key => r.source[key] === source[key])), await currentSource(to, index));
  const rowId = async (to, index) => reads[to](source => window.__catalogOwner().view.messages.find(m => m.file
    && ['sourceId', 'sourceGeneration', 'sourceSequence'].every(key => m.file[key] === source[key]))?.id, await currentSource(to, index));
  const action = async (to, index, label) => {
    const id = await rowId(to, index); assert.ok(id); await pages[to].bringToFront();
    await pages[to].locator('[data-message-id=' + JSON.stringify(id) + ']').getByRole('button', { name: label, exact: true }).click();
  };
  const screenshot = async (to, name) => {
    await pages[to].bringToFront();
    const metricsSession = await pages[to].context().newCDPSession(pages[to]);
    (evidence.captureMetrics ??= []).push({ name, to, dom: await reads[to](() => ({ width: innerWidth, height: innerHeight, scale: devicePixelRatio })), layout: await metricsSession.send('Page.getLayoutMetrics') });
    await metricsSession.detach(); await save();
    await captureProductViewport({ page: pages[to], path: path.join(root, name + '.png'), evaluate: reads[to], captures: evidence.captures });
  };
  const start = async (to, index, label = '接收文件') => {
    const previous = await state(to, index), prior = (await downloadReads[to]()).map(item => item.id);
    const priorTokens = await reads[to](() => window.__downloadProbe.downloads.filter(event => event.type === 'register').map(event => event.token));
    await action(to, index, label);
    const selectionGesture = await reads[to](() => window.__downloadProbe.clicks.at(-1));
    return { previous, prior, priorTokens, selectionGesture };
  };
  const finish = async (to, index, started, options = {}) => {
    const delivery = await finishProductFile({ pages, reads, downloadReads, from: 0, to, sourceId: evidence.selected[index].sourceId,
      input: evidence.sourceFiles[index], fileIdentity: evidence.selected[index].identity, directory: directories[to],
      previousDeliveries: result.deliveries, baselineBytes: result.ready[to].bytes,
      readDownloadedFile: to === healthy ? remoteHash : hashFile, deliveryTimeoutMs: 180000, ...started, ...options });
    const recorded = { to, index, ...delivery }; result.deliveries.push(recorded); recordDownload(recorded); await save(); return delivery;
  };
  const receive = async (to, index) => finish(to, index, await start(to, index));
  const text = async (message, from = 0) => {
    await pages[from].bringToFront(); await pages[from].getByLabel('输入消息', { exact: true }).fill(message);
    await pages[from].getByRole('button', { name: '发送', exact: true }).click();
    result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from, recipients: [0, 1, 2].filter(index => index !== from), text: message }));
  };
  await stage('three-real-members-and-physical-inputs');
  evidence.initial = await snapshots();
  evidence.peers = await Promise.all(reads.map(read => read(() => window.__productPeers())));
  for (const [i, peers] of evidence.peers.entries()) { assert.equal(peers.length, 2); assert.ok(result.ready[i].bytes > 0); }
  for (let index = 0; index < 4; index++) {
    const file = path.join(root, 'isolation-inputs', String(index), 's011-isolation-' + process.pid + '.bin');
    const bytes = Buffer.alloc(131075 + index, 101 + index); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, bytes);
    evidence.sourceFiles.push({ path: file, name: path.basename(file), sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '添加附件', exact: true }).click();
  const choosing = pages[0].waitForEvent('filechooser'); await pages[0].getByRole('button', { name: '文件', exact: true }).click();
  const chooser = await choosing; assert.equal(chooser.isMultiple(), true); await chooser.setFiles(evidence.sourceFiles.map(file => file.path));
  evidence.selected = await reads[0](() => window.__catalogOwner().fileDraft.entries().map(({ sourceId, file }) => ({ sourceId, ...window.__batchFiles.describe(file) })));
  assert.equal(evidence.selected.length, 4); assert.equal(new Set(evidence.selected.map(file => file.identity)).size, 4);
  const ids = evidence.selected.map(file => file.sourceId);
  const combinedText = 'S011 cross-host isolation attachments ' + process.pid;
  await pages[0].getByLabel('输入消息', { exact: true }).fill(combinedText);
  await reads[slow](holdProductCatalogAck, members[0]);
  await stage('hold-one-catalog-ACK-healthy-remote-progress');
  await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '发送', exact: true }).click();
  await until(() => reads[slow](() => window.__multiAck.hits === 1), 'slow actual catalog ACK captured');
  await until(() => reads[0](member => Array.from(window.__catalogOwner().fileSources.keys()).length === 4
    && Array.from(window.__catalogOwner().fileSources.keys()).every(id => window.__catalogOwner().fileSender.get(id).targets.find(t => t.memberId === member).notification === 'notified'), members[healthy]), 'all healthy remote directories');
  evidence.submission = await reads[0](() => window.__composerSubmissions.at(-1));
  assert.deepEqual(evidence.submission.result, { admitted: ids, retained: [] });
  assert.deepEqual(evidence.submission.entries, evidence.selected);
  assert.deepEqual([...evidence.submission.memberIds].sort(), members.slice(1).sort());
  assert.ok(evidence.submission.gesture.trusted && evidence.submission.gesture.active);
  evidence.ackHeld = await snapshots(); evidence.ackCapture = await reads[slow](() => window.__multiAck);
  assert.deepEqual(evidence.ackHeld[slow].received.map(record => record.source.sourceId), [ids[0]]);
  assert.deepEqual(evidence.ackHeld[healthy].received.map(record => record.source.sourceId), ids);
  for (const [i, s] of evidence.ackHeld.entries()) {
    assert.deepEqual(s.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
    assert.equal(s.binaryBytes, 0); assert.equal(s.reservedBytes, result.ready[i].bytes); assert.equal(s.downloads.length, 0);
    assert.equal(s.requestActivity, 0); assert.equal(s.fileActivity, 0); assert.equal(s.iframes, 0);
  }
  const healthyFirst = await receive(healthy, 3);
  evidence.healthyBeforeAckRelease = await snapshots();
  assert.deepEqual(evidence.healthyBeforeAckRelease[slow], evidence.ackHeld[slow]);
  await reads[slow](() => window.__releaseMultiAck());
  evidence.ackReleased = await reads[slow](() => window.__multiAck);
  assert.equal(evidence.ackReleased.raw, evidence.ackCapture.raw); assert.equal(evidence.ackReleased.channelState, 'open');
  assert.ok(evidence.ackReleased.releasedAt - evidence.ackReleased.capturedAt < 30000);
  await until(() => reads[0](() => Array.from(window.__catalogOwner().fileSources.keys()).every(id => window.__catalogOwner().fileSender.get(id).targets.every(t => t.notification === 'notified'))), 'original ACK drains all exact directories');
  evidence.directoryComplete = await snapshots(); evidence.directories = [];
  for (const to of [healthy, slow]) for (const id of ids) {
    const t = target(evidence.directoryComplete[0], id, to), record = evidence.directoryComplete[to].received.find(r => r.source.sourceId === id);
    assert.deepEqual(record.source, t.source);
    const localPeer = evidence.peers[0].find(peer => peer.memberId === members[to]), remotePeer = evidence.peers[to].find(peer => peer.memberId === members[0]);
    const adds = evidence.directoryComplete[0].frames.filter(f => f.type === 'file-source-add' && f.direction === 'sent' && f.sourceId === id && f.channelId === localPeer.fileChannelId);
    assert.equal(adds.length, 1); const add = adds[0];
    const received = evidence.directoryComplete[to].frames.filter(f => f.type === 'file-source-add' && f.direction === 'received' && f.sourceId === id && f.channelId === remotePeer.fileChannelId);
    assert.equal(received.length, 1);
    for (const key of sourceKeys) assert.equal(add[key], t.source[key]);
    for (const key of [...sourceKeys, 'catalogSequence']) assert.equal(received[0][key], add[key]);
    const acks = evidence.directoryComplete[0].frames.filter(f => f.type === 'file-source-ack' && f.direction === 'received' && f.channelId === localPeer.fileChannelId && f.sourceGeneration === add.sourceGeneration && f.catalogSequence === add.catalogSequence);
    assert.equal(acks.length, 1); assert.ok(acks[0].trusted && received[0].trusted);
    evidence.directories.push({ to, target: t, record, add, received: received[0], ack: acks[0] });
  }
  check('four-independent-same-name-Files-eight-exact-add-ACKs-zero-early-content-remote-SHA-before-slow-ACK-release');
  await stage('slow-native-write-and-queue-with-healthy-remote-SHA');
  await reads[slow](holdProductWriteSettlement); const held = await start(slow, 1);
  await until(() => reads[slow](() => !!window.__releaseMultiWrite), 'original write completion held');
  const active = await state(slow, 1); assert.equal(active.state, 'transferring');
  await action(slow, 2, '接收文件'); const queued = await state(slow, 2);
  assert.equal(queued.state, 'queued'); assert.ok(queued.intentId); assert.equal(queued.request, undefined);
  evidence.writeHeld = await snapshots();
  await receive(healthy, 1);
  result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from: 0, recipients: [healthy, slow], text: combinedText }));
  assert.deepEqual(await state(slow, 1), active); assert.deepEqual(await state(slow, 2), queued);
  await screenshot(slow, 'isolation-write-held'); await screenshot(healthy, 'isolation-healthy-delivered');
  await reads[slow](() => window.__releaseMultiWrite());
  await finish(slow, 1, held, { expectedIntent: active.intentId, expectDrained: false });
  await until(async () => (await state(slow, 2)).state === 'ready', 'original queued intent becomes ready');
  const ready = await state(slow, 2); assert.equal(ready.intentId, queued.intentId); assert.equal(ready.request, undefined);
  evidence.ready = await snapshot(slow);
  await finish(slow, 2, await start(slow, 2, '继续下载文件'), { expectedIntent: queued.intentId });
  check('actual-write-and-queued-owner-retained-during-remote-delivery-new-trusted-ready-click-preserves-intent');
  await stage('one-write-failure-and-only-failed-target-retry');
  const healthyBeforeFailure = await snapshot(healthy), healthyItems = await downloadReads[healthy]();
  await reads[slow](failNextWrite); await start(slow, 3);
  const failed = await until(async () => { const record = await state(slow, 3); return record.state === 'failed' && record.cleanup === 'complete' && record; }, 'one real writer failure cleanup');
  assert.equal(failed.errorName, 'QuotaExceededError'); assert.equal(failed.errorStage, 'receive-write'); assert.equal(failed.writtenBytes, 0);
  await until(() => reads[0](({ id, member }) => { const t = window.__catalogOwner().fileSender.get(id).targets.find(t => t.memberId === member); return t.content === 'failed' && t.cleanup === 'complete'; }, { id: ids[3], member: members[slow] }), 'sender original failed target cleanup');
  const failureSnapshot = await snapshot(slow), injection = await reads[slow](() => window.__retryWrite);
  assert.equal(injection.failures, 1); assert.equal(injection.restored, true); assert.equal(injection.releaseCalls, 1); assert.equal(injection.closedError, 'AbortError');
  const failures = await reads[slow](id => window.__catalogSessionFailures.filter(error => error.transferId === id), failed.transferId);
  assert.equal(failures.length, 1); assert.equal(failures[0].stage, 'receive-write'); assert.equal(failures[0].name, 'QuotaExceededError');
  const token = failureSnapshot.downloads.filter(event => event.type === 'register').at(-1).token;
  const begin = await until(() => result.downloadEvents.find(event => event.index === slow && event.url.endsWith(token)), 'failed original download start');
  const terminal = await until(() => result.downloadCompletions.find(event => event.guid === begin.guid && event.state === 'canceled'), 'failed original native download canceled');
  assert.equal(failureSnapshot.downloads.filter(event => event.type === 'remove' && event.token === token).length, 1);
  assert.equal(failureSnapshot.frames.filter(frame => frame.type === 'file-delivered' && frame.transferId === failed.transferId).length, 0);
  assert.equal((await readdir(directories[slow])).length, 2, 'Only the two completed slow downloads remain');
  const failureRowId = await rowId(slow, 3);
  const hint = await pages[slow].locator('[data-message-id=' + JSON.stringify(failureRowId) + '] [data-file-hint]').textContent();
  assert.equal(hint, '文件写入失败，请检查浏览器下载记录和保存位置后重试');
  const senderFailure = await snapshot(0);
  const senderHint = senderFailure.rows.find(row => row.file.sourceId === ids[3]).file.receivers.find(receiver => receiver.id === members[slow]).hint;
  assert.equal(senderHint, '对方接收未完成，请对方查看此文件的提示后重试');
  evidence.failure = { failed, injection, failures, token, begin, terminal, hint, senderHint, snapshot: failureSnapshot };
  await text('S011 both peers continue text after write failure ' + process.pid);
  await screenshot(slow, 'isolation-write-failed');
  const beforeRetry = await snapshot(0), senderRow = pages[0].locator('[data-message-id=' + JSON.stringify('file-source:' + ids[3]) + ']');
  await pages[0].bringToFront(); await senderRow.locator('summary').click();
  await senderRow.locator('[data-action=retry-file][data-member-id=' + JSON.stringify(members[slow]) + ']').click();
  const retried = await until(() => reads[0](({ id, member, sequence }) => { const t = window.__catalogOwner().fileSender.get(id).targets.find(t => t.memberId === member); return t.notification === 'notified' && t.content === 'idle' && !t.retrying && t.source.sourceSequence > sequence && t; }, { id: ids[3], member: members[slow], sequence: failed.source.sourceSequence }), 'failed target close ACK then fresh add ACK');
  const afterRetry = await snapshot(0), channel = evidence.peers[0].find(peer => peer.memberId === members[slow]).fileChannelId;
  const frames = afterRetry.frames.slice(beforeRetry.frames.length).filter(frame => frame.channelId === channel);
  assert.deepEqual(frames.map(frame => [frame.direction, frame.type]), [['sent', 'file-source-close'], ['received', 'file-source-ack'], ['sent', 'file-source-add'], ['received', 'file-source-ack']]);
  assert.equal(frames[0].sourceSequence, failed.source.sourceSequence); assert.equal(frames[1].catalogSequence, frames[0].catalogSequence);
  assert.equal(frames[2].sourceSequence, retried.source.sourceSequence); assert.equal(frames[3].catalogSequence, frames[2].catalogSequence);
  const recovered = await receive(slow, 3);
  assert.notEqual(recovered.received.intentId, failed.intentId); assert.notEqual(recovered.received.transferId, failed.transferId);
  assert.notEqual(recovered.received.request.requestId, failed.request.requestId); assert.notEqual(recovered.registered.token, token);
  assert.deepEqual(target(await snapshot(0), ids[3], healthy), healthyFirst.senderTarget);
  assert.deepEqual(await snapshot(healthy), healthyBeforeFailure); assert.deepEqual(await downloadReads[healthy](), healthyItems);
  assert.deepEqual(await remoteHash(healthyFirst.item.filePath), healthyFirst.actual);
  const history = await reads[slow](id => window.__catalogOwner().view.messages.find(message => message.id === id).file, failureRowId);
  assert.equal(history.phase, 'failed'); assert.equal(history.sourceSequence, failed.source.sourceSequence);
  evidence.retry = { frames, retried, history, healthyUnchanged: true };
  check('single-native-write-failure-canceled-with-cleanup-close-ACK-add-ACK-only-failed-target-new-identity-and-SHA');
  await text('S011 healthy remote broadcasts to both other peers ' + process.pid, healthy);
  evidence.final = await snapshots();
  assert.equal(result.deliveries.length, 5);
  for (const to of [healthy, slow]) { const untouched = await state(to, 0); assert.equal(untouched.state, 'idle'); assert.equal(untouched.intentId, undefined); assert.equal(untouched.request, undefined); }
  for (const s of evidence.final) assert.ok(!s.frames.some(frame => frame.sourceId === ids[0] && ['file-source-request', 'file-offer'].includes(frame.type)));
  evidence.fileReads = await reads[0](() => window.__batchFiles.reads);
  assert.ok(!evidence.fileReads.some(read => read.identity === evidence.selected[0].identity));
  for (const [i, s] of evidence.final.entries()) {
    assert.equal(s.reservedBytes, result.ready[i].bytes); assert.equal(s.protecting, 0); assert.equal(s.fileActivity, 0); assert.equal(s.requestActivity, 0);
  }
  await stage('close-sources-before-original-owner-exit');
  evidence.ownersBeforeExit = await Promise.all(reads.map(read => read(observeRoomOwners, 'crossIsolation')));
  for (const id of ids) {
    await pages[0].bringToFront(); await pages[0].locator('[data-message-id=' + JSON.stringify('file-source:' + id) + ']').getByRole('button', { name: '关闭文件', exact: true }).click();
    await until(() => reads[0](id => !window.__catalogOwner().fileSender.get(id), id), 'source and original ACK responsibility released');
  }
  evidence.closed = await snapshots(); assert.equal(evidence.closed[0].sources.length, 0);
  for (const s of evidence.closed.slice(1)) assert.ok(s.received.every(record => !record.available));
  check('five-system-SHAs-unselected-source-no-content-all-selected-responsibilities-drained-and-Files-closed');
  await save();
}
