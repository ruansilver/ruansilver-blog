import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readdir } from 'node:fs/promises';
import { snapshotFileProduct } from './transfer-file-product-observer.mjs';
import { captureProductViewport, waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { assertProductTextReceipt, receiveProductFile } from './transfer-file-product-receipts.mjs';

// Uses the batch launcher's real room, native Chrome delegate and teardown.
export async function verifyComposerSubmissions({ pages, reads, downloadReads, result, report, root, check }) {
  const snapshot = index => snapshotFileProduct({ evaluate: reads[index] });
  const snapshots = () => Promise.all([0, 1].map(snapshot));
  const items = index => downloadReads[index](() => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
    .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state, filePath: item.filePath })));
  const sourceKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType'];
  result.selected = { draft: [] };
  for (let from = 0; from < 2; from++) {
    const to = 1 - from, label = 'composer-' + from, text = '同次文字与三份附件 / ' + label;
    const before = await snapshots(), beforeItems = await Promise.all([0, 1].map(items));
    const beforeDisk = await Promise.all(result.browsers.map(b => readdir(b.directory)));
    const beforeReads = await Promise.all(reads.map(read => read(() => window.__batchFiles.reads)));
    const batch = { from, text, before, beforeItems, beforeDisk, beforeReads, inputs: [] }; result.batches.push(batch);
    for (let i = 0; i < 3; i++) {
      const directory = path.join(root, label, 'inputs', String(i)); await mkdir(directory, { recursive: true });
      const file = path.join(directory, 'same-name.bin'), bytes = Buffer.alloc(i ? 262147 + i : 0, 41 + from * 3 + i);
      await writeFile(file, bytes);
      const input = { from, index: i, path: file, name: path.basename(file), sizeBytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex') };
      batch.inputs.push(input); result.inputs.push(input);
    }
    await pages[from].bringToFront(); await pages[from].getByLabel('输入消息').fill(text);
    await pages[from].getByRole('button', { name: '添加附件', exact: true }).click();
    const choosing = pages[from].waitForEvent('filechooser');
    await pages[from].getByRole('button', { name: '文件', exact: true }).click();
    const chooser = await choosing; assert.equal(chooser.isMultiple(), true); await chooser.setFiles(batch.inputs.map(f => f.path));
    batch.selected = await reads[from](() => ({ text: document.querySelector('#transfer-app textarea').value,
      changes: window.__batchFiles.changes,
      draft: window.__catalogOwner().fileDraft.entries().map(({ sourceId, file }) => ({ sourceId, ...window.__batchFiles.describe(file) })) }));
    const draft = batch.selected.draft, ids = draft.map(d => d.sourceId);
    assert.equal(batch.selected.text, text); assert.equal(draft.length, 3);
    assert.equal(new Set(ids).size, 3); assert.equal(new Set(draft.map(d => d.identity)).size, 3);
    assert.equal(batch.selected.changes.length, 1); assert.equal(batch.selected.changes[0].trusted, true);
    assert.deepEqual(batch.selected.changes[0].files, draft.map(({ sourceId, ...file }) => file));
    assert.deepEqual(draft.map(d => d.size), batch.inputs.map(f => f.sizeBytes));
    assert.ok(draft.every(d => d.name === 'same-name.bin'));
    result.selected.draft.push(...draft.map(d => ({ from, ...d })));
    assert.equal(await pages[from].locator('[data-file-input="file"]').inputValue(), '');
    await captureProductViewport({ page: pages[from], path: path.join(root, label + '-draft.png'), evaluate: reads[from], captures: (result.captures ??= []) });
    const inputOffset = await reads[from](() => window.__queueInputs.length);
    if (from === 0) await pages[from].getByRole('button', { name: '发送', exact: true }).click();
    else await pages[from].getByLabel('输入消息').press('Enter');
    batch.gestures = await reads[from](offset => window.__queueInputs.slice(offset), inputOffset);
    const submitGestures = batch.gestures.filter(e => (e.type === 'click' && e.action === 'send') || (e.type === 'keydown' && e.key === 'Enter'));
    assert.equal(submitGestures.length, 1); assert.ok(submitGestures[0].trusted && submitGestures[0].active);
    batch.submissions = await reads[from](() => window.__composerSubmissions);
    assert.equal(batch.submissions.length, 1);
    const submission = batch.submissions[0];
    assert.equal(submission.text, text); assert.deepEqual(submission.entries, draft);
    assert.deepEqual(submission.result, { admitted: ids, retained: [] });
    assert.deepEqual(submission.memberIds, [result.members[to]]); assert.deepEqual(submission.gesture, submitGestures[0]);
    assert.ok(submission.at >= submitGestures[0].at);
    assert.equal(await pages[from].getByLabel('输入消息').inputValue(), '');
    assert.equal(await pages[from].getByRole('button', { name: '发送', exact: true }).isDisabled(), true);
    check(label + '-one-trusted-submit-has-original-text-and-all-File-identities-real-admitted-result');
    await until(() => reads[from](ids => ids.every(id => window.__catalogOwner().fileSender.get(id)?.targets.every(t => t.notification === 'notified')), ids), 'all composer file ACKs');
    batch.after = await snapshots(); batch.directoryEvidence = [];
    for (const [index, id] of ids.entries()) {
      const source = batch.after[from].sources.find(s => s.sourceId === id), received = batch.after[to].received.find(r => r.source.sourceId === id);
      assert.equal(source.hasSource, true); assert.equal(source.targets.length, 1);
      const target = source.targets[0]; assert.equal(target.memberId, result.members[to]); assert.equal(received.memberId, result.members[from]);
      assert.deepEqual(received.source, target.source);
      assert.equal(target.source.name, batch.inputs[index].name); assert.equal(target.source.sizeBytes, batch.inputs[index].sizeBytes);
      assert.equal(target.source.mediaType, draft[index].type); assert.equal(received.state, 'idle'); assert.equal(received.intentId, undefined);
      const add = batch.after[from].frames.filter(f => f.type === 'file-source-add' && f.direction === 'sent' && f.sourceId === id);
      const remoteAdd = batch.after[to].frames.filter(f => f.type === 'file-source-add' && f.direction === 'received' && f.sourceId === id);
      assert.equal(add.length, 1); assert.equal(remoteAdd.length, 1); assert.equal(remoteAdd[0].trusted, true);
      for (const key of sourceKeys) assert.equal(add[0][key], target.source[key]);
      for (const key of [...sourceKeys, 'catalogSequence']) assert.equal(remoteAdd[0][key], add[0][key]);
      const ack = batch.after[from].frames.filter(f => f.type === 'file-source-ack' && f.direction === 'received'
        && f.sourceGeneration === add[0].sourceGeneration && f.catalogSequence === add[0].catalogSequence && f.channelId === add[0].channelId);
      const remoteAck = batch.after[to].frames.filter(f => f.type === 'file-source-ack' && f.direction === 'sent'
        && f.sourceGeneration === remoteAdd[0].sourceGeneration && f.catalogSequence === remoteAdd[0].catalogSequence && f.channelId === remoteAdd[0].channelId);
      assert.equal(ack.length, 1); assert.equal(remoteAck.length, 1); assert.equal(ack[0].trusted, true);
      const rowIds = batch.after.map(s => s.rows.find(r => r.file.sourceId === id)?.id); assert.ok(rowIds.every(Boolean));
      for (const [i, rowId] of rowIds.entries()) assert.equal(await pages[i].locator('[data-message-id=' + JSON.stringify(rowId) + ']').count(), 1);
      assert.equal(await pages[to].locator('[data-message-id=' + JSON.stringify(rowIds[to]) + ']').getByRole('button', { name: '接收文件', exact: true }).isEnabled(), true);
      batch.directoryEvidence.push({ sourceId: id, target, received, add: add[0], remoteAdd: remoteAdd[0], ack: ack[0], remoteAck: remoteAck[0], rowIds });
    }
    for (const [i, s] of batch.after.entries()) {
      assert.deepEqual(s.counters, before[i].counters); assert.equal(s.binaryBytes, before[i].binaryBytes);
      assert.equal(s.iframes, before[i].iframes); assert.deepEqual(s.downloads, before[i].downloads); assert.deepEqual(s.transfers, before[i].transfers);
      if (!from) assert.deepEqual(s.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
      assert.deepEqual(s.sources.filter(s => !ids.includes(s.sourceId)), before[i].sources);
      assert.deepEqual(s.received.filter(r => !ids.includes(r.source.sourceId)), before[i].received);
      assert.deepEqual(s.rows.filter(r => !ids.includes(r.file.sourceId)), before[i].rows);
      assert.ok(s.frames.slice(before[i].frames.length).every(f => ['file-source-add', 'file-source-ack'].includes(f.type)));
      assert.equal(s.requestActivity, 0); assert.equal(s.fileActivity, 0); assert.equal(s.protecting, 0);
      assert.equal(s.reservedBytes, result.readyBudgets[i]); assert.equal(s.reservedBytes, 32768); assert.equal(s.draft.length, 0);
      assert.deepEqual(await reads[i](() => window.__batchFiles.reads), beforeReads[i]);
      assert.equal(s.rows.length, (from + 1) * 3);
      assert.equal(await pages[i].locator('[data-message-id][data-direction]').count(), (from + 1) * 3);
    }
    assert.deepEqual(await Promise.all([0, 1].map(items)), beforeItems);
    assert.deepEqual(await Promise.all(result.browsers.map(b => readdir(b.directory))), beforeDisk);
    check(label + '-all-file-add-ACKs-and-both-rows-with-zero-early-content-and-old-targets-unchanged');
    const receipt = await assertProductTextReceipt({ pages, reads, from, text }); result.textReceipts.push(receipt);
    for (const page of pages) assert.equal(await page.locator('[data-message-id]').count(), (from + 1) * 4);
    for (let i = 0; i < 2; i++) await captureProductViewport({ page: pages[i], path: path.join(root, label + '-catalog-' + i + '.png'), evaluate: reads[i], captures: (result.captures ??= []) });
    check(label + '-same-submission-text-original-message-ID-and-exact-both-channel-ACK-read');
    for (const index of [2, 0]) {
      const delivery = await receiveProductFile({ pages, reads, downloadReads, from, sourceId: ids[index],
        rowId: batch.directoryEvidence[index].rowIds[to], input: batch.inputs[index], fileIdentity: draft[index].identity,
        directory: result.browsers[to].directory, previousDeliveries: result.deliveries });
      const evidence = { from, index, ...delivery }; result.deliveries.push(evidence); report.downloads.push(evidence);
      check(label + '-file-' + index + '-exact-request-and-native-system-SHA');
      if (index === 2) {
        const first = await reads[to](id => window.__catalogOwner().fileReceiver.records().find(r => r.source.sourceId === id), ids[0]);
        assert.equal(first.state, 'idle'); assert.equal(first.intentId, undefined);
        check(label + '-last-delivered-while-first-still-unselected');
      }
    }
    await captureProductViewport({ page: pages[to], path: path.join(root, label + '-delivered.png'), evaluate: reads[to], captures: (result.captures ??= []) });
  }
  result.final = await snapshots();
  for (const delivery of result.deliveries) {
    const from = delivery.from, to = 1 - from, id = delivery.received.source.sourceId;
    assert.deepEqual(result.final[from].sources.find(s => s.sourceId === id).targets[0], delivery.senderTarget);
    assert.deepEqual(result.final[to].received.find(r => r.source.sourceId === id), delivery.received);
  }
  for (let i = 0; i < 2; i++) {
    const unselected = result.final[i].received.filter(r => !result.deliveries.some(d => d.received.source.sourceId === r.source.sourceId));
    assert.equal(unselected.length, 1); assert.equal(unselected[0].state, 'idle'); assert.equal(unselected[0].intentId, undefined);
    assert.equal(result.final[i].frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent').length, 2);
    assert.equal((await readdir(result.browsers[i].directory)).length, 2);
    const selected = result.deliveries.filter(d => d.from === i).map(d => result.batches[i].selected.draft[d.index].identity);
    assert.ok((await reads[i](() => window.__batchFiles.reads)).every(r => selected.includes(r.identity)));
  }
  assert.deepEqual(await Promise.all(reads.map(read => read(() => window.__catalogOwner().view.selfId))), result.members);
  assert.equal(result.loadedScripts.length, 2);
  check('composer-bidirectional-original-deliveries-and-unselected-source-identities-preserved');
  for (const batch of result.batches) for (const entry of batch.directoryEvidence) {
    const from = batch.from;
    await pages[from].bringToFront();
    await pages[from].locator('[data-message-id=' + JSON.stringify(entry.rowIds[from]) + ']').getByRole('button', { name: '关闭文件', exact: true }).click();
    await until(() => reads[from](id => !window.__catalogOwner().fileSender.get(id), entry.sourceId), 'composer source closed');
  }
  result.closed = await snapshots();
  for (const s of result.closed) {
    assert.equal(s.sources.length, 0); assert.equal(s.draft.length, 0);
    assert.ok(s.received.every(r => !r.available && !['queued', 'ready'].includes(r.state)));
  }
  check('composer-all-selected-intents-delivered-and-all-six-File-sources-explicitly-closed');
}
