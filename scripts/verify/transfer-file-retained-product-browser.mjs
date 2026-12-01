import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { snapshotFileProduct } from './transfer-file-product-observer.mjs';
import { dispatchProductFileInput, captureProductViewport, waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { assertProductTextReceipt, receiveProductFile } from './transfer-file-product-receipts.mjs';

// This scenario only drives real UI actions and samples the existing owners.
// The batch launcher owns the room, native Chrome, display and final cleanup.
export async function verifyRetainedDrafts({ pages, reads, downloadReads, context, result, report, root, check }) {
  const prefix = 'retained-' + result.entry;
  const snapshots = () => Promise.all(reads.map(evaluate => snapshotFileProduct({ evaluate })));
  const textFrames = () => Promise.all(reads.map(read => read(() => window.__queueText)));
  const disk = () => Promise.all(result.browsers.map(b => readdir(b.directory)));
  const items = () => Promise.all(downloadReads.map(read => read(() => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
    .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state, filePath: item.filePath })))));
  const draft = () => reads[0](() => window.__catalogOwner().fileDraft.entries()
    .map(({ sourceId, file }) => ({ sourceId, ...window.__batchFiles.describe(file) })));
  const sourceKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType'];
  const pendingNotice = '部分附件尚未提交，已保留，请检查文件信息或连接后重试';
  const invalidName = '坏'.repeat(342) + '.bin';
  assert.ok(invalidName.length <= 1024 && Buffer.byteLength(invalidName, 'utf8') > 1024);
  const sources = [];
  let rejected;
  result.selected = { draft: [] };
  const responsibility = () => reads[0](id => ({ draft: window.__catalogOwner().fileDraft.entries()
    .filter(e => e.sourceId === id).map(({ sourceId, file }) => ({ sourceId, ...window.__batchFiles.describe(file) })),
    senderHasSource: Boolean(window.__catalogOwner().fileSender.get(id)),
    controllerHasSource: window.__catalogOwner().fileSources.has(id),
    reads: window.__batchFiles.reads }), rejected.sourceId);
  function absentFromRemote(states) {
    for (const state of states) {
      assert.ok(!state.sources.some(s => s.sourceId === rejected.sourceId));
      assert.ok(!state.received.some(r => r.source.sourceId === rejected.sourceId));
      assert.ok(!state.rows.some(r => r.file.sourceId === rejected.sourceId));
      assert.ok(!state.frames.some(f => f.sourceId === rejected.sourceId));
    }
  }
  async function retained() {
    const state = await responsibility();
    assert.deepEqual(state.draft, [rejected]);
    assert.equal(state.senderHasSource, false); assert.equal(state.controllerHasSource, false);
    assert.ok(!state.reads.some(r => r.identity === rejected.identity));
    assert.equal(await pages[0].getByText(pendingNotice, { exact: true }).isVisible(), true);
    assert.equal(await pages[0].getByRole('button', { name: '发送', exact: true }).isEnabled(), true);
    assert.equal(await pages[0].locator('[data-remove-file=' + JSON.stringify(rejected.sourceId) + ']').isEnabled(), true);
    absentFromRemote(await snapshots());
    return state;
  }
  async function submit(text, entries, admitted, retainedIds, action) {
    const offset = await reads[0](() => ({ gestures: window.__queueInputs.length, submissions: (window.__composerSubmissions ?? []).length }));
    await pages[0].bringToFront();
    if (action === 'enter') await pages[0].getByLabel('输入消息').press('Enter');
    else await pages[0].getByRole('button', { name: '发送', exact: true }).click();
    const observed = await reads[0](offset => ({ gestures: window.__queueInputs.slice(offset.gestures), submissions: window.__composerSubmissions.slice(offset.submissions) }), offset);
    const gestures = observed.gestures.filter(e => (e.type === 'click' && e.action === 'send') || (e.type === 'keydown' && e.key === 'Enter'));
    assert.equal(gestures.length, 1); assert.ok(gestures[0].trusted && gestures[0].active);
    assert.equal(observed.submissions.length, 1);
    const submission = observed.submissions[0];
    assert.equal(submission.text, text); assert.deepEqual(submission.entries, entries);
    assert.deepEqual(submission.result.admitted, admitted);
    assert.deepEqual(submission.result.retained.map(({ sourceId, reason }) => ({ sourceId, reason })), retainedIds.map(sourceId => ({ sourceId, reason: 'metadata' })));
    assert.deepEqual(submission.memberIds, [result.members[1]]); assert.deepEqual(submission.gesture, gestures[0]);
    assert.ok(submission.at >= gestures[0].at);
    assert.equal(await pages[0].getByLabel('输入消息').inputValue(), '');
    return observed;
  }
  async function publish(cycle) {
    const label = prefix + '-' + cycle, mixed = cycle === 'mixed', count = mixed ? 3 : 2;
    const before = await snapshots(), beforeDisk = await disk(), beforeItems = await items();
    const beforeReads = await reads[0](() => window.__batchFiles.reads);
    const batch = { cycle, before, beforeDisk, beforeItems, beforeReads, inputs: [] }; result.batches.push(batch);
    for (let index = 0; index < count; index++) {
      const directory = path.join(root, label, 'inputs', String(index)); await mkdir(directory, { recursive: true });
      const file = path.join(directory, 'same-name.bin');
      const bytes = Buffer.alloc(!mixed && index === 1 ? 0 : 262149 + index, (mixed ? 61 : 71) + index);
      await writeFile(file, bytes);
      const input = { path: file, name: mixed && index === 1 ? invalidName : path.basename(file),
        sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      batch.inputs.push(input); result.inputs.push(input);
    }
    const text = '文字与' + (mixed ? '混批' : '恢复附件') + '同次提交 / ' + result.entry;
    await pages[0].bringToFront(); await pages[0].getByLabel('输入消息').fill(text);
    const eventOffset = await reads[0](() => window.__batchFiles.events.length);
    batch.inputBoundary = await dispatchProductFileInput({ context, page: pages[0], files: batch.inputs.map(i => i.path),
      ...(mixed ? { fileNames: batch.inputs.map(i => i.name) } : {}), entry: result.entry, overlayScreenshot: path.join(root, label + '-overlay.png') });
    const entries = batch.selected = await draft();
    result.selected.draft.push(...entries);
    batch.events = await reads[0](offset => window.__batchFiles.events.slice(offset), eventOffset);
    assert.deepEqual(batch.events.map(e => e.type), result.entry === 'paste' ? ['paste'] : ['dragenter', 'dragover', 'drop']);
    assert.equal(entries.length, count); assert.ok(batch.events.every(e => !e.trusted));
    for (const event of [...batch.events, ...batch.inputBoundary.events]) assert.deepEqual(event.files, entries.map(({ sourceId, ...file }) => file));
    assert.deepEqual(entries.map(e => ({ name: e.name, size: e.size })), batch.inputs.map(i => ({ name: i.name, size: i.sizeBytes })));
    assert.equal(new Set(result.selected.draft.map(e => e.sourceId)).size, result.selected.draft.length);
    assert.equal(new Set(result.selected.draft.map(e => e.identity)).size, result.selected.draft.length);
    if (mixed) rejected = entries[1];
    const valid = entries.filter(e => e.sourceId !== rejected.sourceId), ids = valid.map(e => e.sourceId);
    await captureProductViewport({ page: pages[0], path: path.join(root, label + '-draft.png'), evaluate: reads[0], captures: (result.captures ??= []) });
    batch.submit = await submit(text, entries, ids, mixed ? [rejected.sourceId] : [], mixed ? 'click' : 'enter');
    check(label + '-actual-File-events-and-trusted-submission-preserve-exact-admitted-retained-identities');
    await until(() => reads[0](ids => ids.every(id => window.__catalogOwner().fileSender.get(id)?.targets.every(t => t.notification === 'notified')), ids), 'valid mixed/recovery directory ACKs');
    batch.after = await snapshots(); batch.directoryEvidence = [];
    for (const file of valid) {
      const id = file.sourceId, source = batch.after[0].sources.find(s => s.sourceId === id);
      const received = batch.after[1].received.find(r => r.source.sourceId === id);
      assert.equal(source.hasSource, true); assert.equal(source.targets.length, 1);
      const target = source.targets[0]; assert.equal(target.memberId, result.members[1]); assert.equal(received.memberId, result.members[0]);
      assert.deepEqual(target.source, received.source); assert.equal(received.state, 'idle'); assert.equal(received.intentId, undefined);
      assert.equal(received.source.name, file.name); assert.equal(received.source.sizeBytes, file.size); assert.equal(received.source.mediaType, file.type);
      const adds = batch.after.map((s, i) => s.frames.filter(f => f.type === 'file-source-add' && f.direction === (i ? 'received' : 'sent') && f.sourceId === id));
      assert.ok(adds.every(a => a.length === 1)); assert.equal(adds[1][0].trusted, true);
      for (const key of sourceKeys) assert.equal(adds[0][0][key], target.source[key]);
      for (const key of [...sourceKeys, 'catalogSequence']) assert.equal(adds[0][0][key], adds[1][0][key]);
      const acks = batch.after.map((s, i) => s.frames.filter(f => f.type === 'file-source-ack' && f.direction === (i ? 'sent' : 'received')
        && f.sourceGeneration === adds[i][0].sourceGeneration && f.catalogSequence === adds[i][0].catalogSequence && f.channelId === adds[i][0].channelId));
      assert.ok(acks.every(a => a.length === 1)); assert.equal(acks[0][0].trusted, true);
      const rowIds = batch.after.map(s => s.rows.find(r => r.file.sourceId === id)?.id); assert.ok(rowIds.every(Boolean));
      for (let i = 0; i < 2; i++) assert.equal(await pages[i].locator('[data-message-id=' + JSON.stringify(rowIds[i]) + ']').count(), 1);
      assert.equal(await pages[1].locator('[data-message-id=' + JSON.stringify(rowIds[1]) + ']').getByRole('button', { name: '接收文件', exact: true }).isEnabled(), true);
      const evidence = { sourceId: id, file, input: batch.inputs[entries.indexOf(file)], source, received, target, adds, acks, rowIds };
      batch.directoryEvidence.push(evidence); sources.push(evidence);
    }
    for (const [i, state] of batch.after.entries()) {
      for (const key of ['counters', 'binaryBytes', 'iframes', 'downloads', 'transfers', 'reservedBytes', 'fileActivity', 'requestActivity', 'protecting']) assert.deepEqual(state[key], before[i][key]);
      assert.deepEqual(state.sources.filter(s => !ids.includes(s.sourceId)), before[i].sources);
      assert.deepEqual(state.received.filter(r => !ids.includes(r.source.sourceId)), before[i].received);
      assert.deepEqual(state.rows.filter(r => !ids.includes(r.file.sourceId)), before[i].rows);
      assert.ok(state.frames.slice(before[i].frames.length).every(f => ['file-source-add', 'file-source-ack'].includes(f.type)));
      assert.equal(state.reservedBytes, 32768);
      if (mixed) assert.deepEqual(state.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
    }
    assert.deepEqual(await reads[0](() => window.__batchFiles.reads), beforeReads);
    assert.deepEqual(await disk(), beforeDisk); assert.deepEqual(await items(), beforeItems);
    absentFromRemote(batch.after);
    if (mixed) batch.retained = await retained();
    else {
      assert.deepEqual(await draft(), []); assert.equal(await pages[0].getByRole('button', { name: '发送', exact: true }).isDisabled(), true);
      assert.equal(await pages[0].getByText(pendingNotice, { exact: true }).count(), 0);
    }
    check(label + '-exact-valid-add-ACKs-zero-early-content-and-no-rejected-source-ownership-or-frames');
    const receipt = await assertProductTextReceipt({ pages, reads, from: 0, text }); result.textReceipts.push(receipt);
    check(label + '-same-submit-original-text-ID-with-exact-both-channel-ACK-read');
    for (let i = 0; i < 2; i++) await captureProductViewport({ page: pages[i], path: path.join(root, label + '-catalog-' + i + '.png'), evaluate: reads[i], captures: (result.captures ??= []) });
    return batch;
  }
  async function receive(source) {
    const delivery = await receiveProductFile({ pages, reads, downloadReads, from: 0, sourceId: source.sourceId,
      rowId: source.rowIds[1], input: source.input, fileIdentity: source.file.identity,
      directory: result.browsers[1].directory, previousDeliveries: result.deliveries });
    result.deliveries.push(delivery); report.downloads.push({ entry: result.entry, ...delivery });
    check(prefix + '-delivery-' + result.deliveries.length + '-trusted-download-exact-request-native-system-SHA');
  }
  const mixed = await publish('mixed');
  await receive(mixed.directoryEvidence[0]);
  const stable = await snapshots(), textBefore = await textFrames(), itemsBefore = await items(), diskBefore = await disk();
  const untouched = stable[1].received.find(r => r.source.sourceId === mixed.directoryEvidence[1].sourceId);
  assert.equal(untouched.state, 'idle'); assert.equal(untouched.intentId, undefined);
  for (const action of ['click', 'enter', 'click']) {
    const submission = await submit('', [rejected], [], [rejected.sourceId], action);
    const state = await retained(), after = await snapshots();
    assert.deepEqual(after, stable); assert.deepEqual(await textFrames(), textBefore);
    assert.deepEqual(await items(), itemsBefore); assert.deepEqual(await disk(), diskBefore);
    result.repeats.push({ action, submission, state, before: stable, after, textBefore, itemsBefore, diskBefore });
  }
  check(prefix + '-three-trusted-repeats-retain-original-File-without-duplicate-add-ACK-text-download-or-old-intent-changes');
  await captureProductViewport({ page: pages[0], path: path.join(root, prefix + '-repeated-retained.png'), evaluate: reads[0], captures: (result.captures ??= []) });
  const offset = await reads[0](() => window.__queueInputs.length);
  await pages[0].locator('[data-remove-file=' + JSON.stringify(rejected.sourceId) + ']').click();
  result.removal = { gestures: await reads[0](offset => window.__queueInputs.slice(offset), offset), responsibility: await responsibility(), snapshots: await snapshots() };
  assert.ok(result.removal.gestures.some(e => e.type === 'click' && e.trusted && e.active && e.target.label === '移除 ' + rejected.name));
  assert.deepEqual(result.removal.responsibility.draft, []);
  assert.equal(result.removal.responsibility.senderHasSource, false); assert.equal(result.removal.responsibility.controllerHasSource, false);
  assert.equal(await pages[0].getByRole('button', { name: '发送', exact: true }).isDisabled(), true);
  assert.equal(await pages[0].getByText(pendingNotice, { exact: true }).count(), 0);
  assert.equal(await pages[0].locator('[data-remove-file]').count(), 0);
  const withoutDraft = structuredClone(stable); withoutDraft[0].draft = [];
  assert.deepEqual(result.removal.snapshots, withoutDraft);
  assert.deepEqual(await textFrames(), textBefore); assert.deepEqual(await items(), itemsBefore); assert.deepEqual(await disk(), diskBefore);
  check(prefix + '-real-remove-button-releases-draft-reference-without-changing-old-sender-or-receiver');
  await captureProductViewport({ page: pages[0], path: path.join(root, prefix + '-removed.png'), evaluate: reads[0], captures: (result.captures ??= []) });
  const recovery = await publish('recovery');
  for (const source of recovery.directoryEvidence) await receive(source);
  result.final = await snapshots(); absentFromRemote(result.final);
  assert.deepEqual(result.final[0].sources.filter(s => mixed.directoryEvidence.some(d => d.sourceId === s.sourceId)), stable[0].sources);
  assert.deepEqual(result.final[1].received.filter(r => mixed.directoryEvidence.some(d => d.sourceId === r.source.sourceId)), stable[1].received);
  assert.deepEqual(await responsibility(), { ...result.removal.responsibility, reads: await reads[0](() => window.__batchFiles.reads) });
  assert.ok((await reads[0](() => window.__batchFiles.reads)).every(r => r.identity !== rejected.identity && r.identity !== mixed.directoryEvidence[1].file.identity));
  assert.equal(result.final[1].frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent').length, 3);
  assert.equal((await readdir(result.browsers[1].directory)).length, 3);
  assert.deepEqual(await Promise.all(reads.map(read => read(() => window.__catalogOwner().view.selfId))), result.members);
  assert.equal(result.loadedScripts.length, 2);
  check(prefix + '-new-valid-batch-and-text-recover-with-original-delivered-and-unselected-targets-unchanged');
  await captureProductViewport({ page: pages[1], path: path.join(root, prefix + '-recovered.png'), evaluate: reads[1], captures: (result.captures ??= []) });
  for (const source of sources) {
    await pages[0].bringToFront();
    await pages[0].locator('[data-message-id=' + JSON.stringify(source.rowIds[0]) + ']').getByRole('button', { name: '关闭文件', exact: true }).click();
    await until(() => reads[0](id => !window.__catalogOwner().fileSender.get(id), source.sourceId), 'retained scenario source closed');
  }
  await until(() => reads[1](() => window.__catalogOwner().fileReceiver.records().every(r => !r.available)), 'all remote sources closed');
  result.closed = await snapshots();
  for (const state of result.closed) {
    assert.equal(state.sources.length, 0); assert.equal(state.draft.length, 0);
    assert.ok(state.received.every(r => !r.available && !['queued', 'ready'].includes(r.state)));
    assert.equal(state.fileActivity, 0); assert.equal(state.requestActivity, 0); assert.equal(state.protecting, 0);
  }
  check(prefix + '-all-selected-intents-delivered-and-all-valid-sources-explicitly-closed');
}
