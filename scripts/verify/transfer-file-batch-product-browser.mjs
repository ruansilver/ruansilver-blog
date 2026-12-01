import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { startTestDisplay } from './x11-test-display.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';
import { buildObservedFileProduct, observeFileProductReads, snapshotFileProduct } from './transfer-file-product-observer.mjs';
import { observeProduct, launchProductDownloadChrome, bounded, hashFile } from './transfer-file-product-download-browser.mjs';
import { createReadOnlyProductEvaluator, waitForProductObservation as until, observeProductInputsAndText, observeProductFiles, dispatchProductFileInput } from './transfer-file-product-inputs.mjs';

const sourceKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType'];
const requestKeys = [...sourceKeys, 'requestId', 'requestSequence', 'requestGeneration'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export async function verifyFileBatchProduct({ base, signed, out, inputEntries = false, appendBatches = false }) {
  assert.ok(!(inputEntries && appendBatches), 'Input and append cases run separately');
  const root = path.join(out, appendBatches ? 'file-append-product' : inputEntries ? 'file-input-product' : 'file-batch-product'); await mkdir(root, { recursive: true });
  const report = { startedAt: new Date().toISOString(), checks: [], cases: [], errors: [], downloads: [], cleanup: [],
    scope: (appendBatches ? 'Three batches in one unchanged room; trusted consecutive Enter submits and empty repeats. ' : '') + (inputEntries ? 'Three input cases: filechooser paths, synthetic paste and drop (isTrusted:false; not OS clipboard/physical drag). ' : '') + 'Complete current page, real local Pages/DO/RTC/default SW; fresh pair of system Chrome/default contexts per case. Native delegate, read-only CDP userGesture:false. Trusted attachment button and filechooser.setFiles with distinct on-disk paths (automation, not a physical OS picker). Transparent File identity/read observations; no gates, owner calls, download behavior setting or deadline change.' };
  const script = await buildObservedFileProduct(report, false, { activity: true, slots: true });
  report.bundleSha256 = sha256(script);
  const display = startTestDisplay();
  const check = (name, detail = {}) => { report.checks.push({ name, ...detail }); console.log('PASS ' + name); };
  try {
    report.isolation = await display.ready;
    const cases = appendBatches ? [{ count: 3, entry: 'file' }] : inputEntries ? ['file', 'paste', 'drop'].map(entry => ({ count: 3, entry }))
      : [2, 33, 40].map(count => ({ count, entry: 'file' }));
    for (const { count, entry } of cases) {
      const prefix = appendBatches ? 'append' : inputEntries ? 'input-' + entry : 'batch-' + count;
      const result = { count, entry, batches: [], repeats: [], inputs: [], deliveries: [], textReceipts: [], cleanup: [], browsers: [] };
      report.cases.push(result); report.stage = prefix;
      const owned = [], pages = [], reads = [], downloadReads = [];
      const snapshot = i => snapshotFileProduct({ evaluate: reads[i] });
      const record = sourceId => reads[1](id => window.__catalogOwner().fileReceiver.records().find(r => r.source.sourceId === id), sourceId);
      const row = (i, sourceId) => pages[i].locator('[data-message-id=' + JSON.stringify(result.rowIds[i][sourceId]) + ']');
      const items = () => downloadReads[1](() => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
        .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state, filePath: item.filePath })));
      try {
        for (let i = 0; i < 2; i++) {
          const directory = path.join(root, prefix, 'downloads-' + i);
          const chrome = await launchProductDownloadChrome({ profile: '/tmp/ruansilver-batch-product-' + process.pid + '-' + prefix + '-' + i,
            downloads: directory, display: report.isolation.display });
          owned.push(chrome); result.browsers.push({ index: i, pid: chrome.chromePid, port: chrome.debuggingPort, version: chrome.browser.version(), directory });
          const downloads = await chrome.context.newPage(); await downloads.goto('chrome://downloads/');
          downloadReads.push(await createReadOnlyProductEvaluator(chrome.context, downloads));
          await chrome.context.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': await signed({ sub: 'batch-product-' + process.pid + '-' + prefix + '-' + i }) });
          for (const observer of [observeProduct, observeFileProductReads, observeProductInputsAndText, observeProductFiles]) await chrome.context.addInitScript(observer);
          await chrome.context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', async route => {
            (result.loadedScripts ??= []).push({ index: i, url: new URL(route.request().url()).pathname, sha256: sha256(script) });
            await route.fulfill({ contentType: 'text/javascript', body: script });
          });
          const page = await chrome.context.newPage(); pages.push(page); page.setDefaultTimeout(30000);
          reads.push(await createReadOnlyProductEvaluator(chrome.context, page));
          page.on('pageerror', error => report.errors.push({ count, index: i, message: error.message }));
          await page.goto(base + '/transfer/'); await page.waitForSelector('#transfer-app[data-controller-ready=true]');
        }
        await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
        await pages[0].waitForSelector('#transfer-app[data-screen=chat]');
        await pages[1].bringToFront(); await pages[1].getByLabel('房间码', { exact: true }).fill(await readTransferRoomCode(pages[0]));
        for (const read of reads) await until(() => read(() => Array.from(window.__catalogOwner().fileCapabilities.values()).filter(c => c.ready).length === 1), 'both peers ready');
        result.members = await Promise.all(reads.map(read => read(() => window.__catalogOwner().view.selfId)));
        result.readyBudgets = await Promise.all(reads.map(read => read(() => window.__catalogResources.usedBytes)));
        const sourceIds = [];
        async function submitBatch(cycle) {
          const offset = result.inputs.length, total = offset + count, label = prefix + '-cycle-' + cycle;
          const before = await Promise.all([0, 1].map(snapshot));
          const beforeReads = await reads[0](() => window.__batchFiles.reads);
          const beforeItems = await items(), beforeDisk = await readdir(result.browsers[1].directory);
          const eventOffset = await reads[0](() => window.__batchFiles.events.length);
          const batch = { cycle, before, beforeReads, beforeItems, beforeDisk }; result.batches.push(batch);
          const files = [];
          for (let i = offset; i < total; i++) {
            const directory = path.join(root, prefix, 'inputs', String(i)); await mkdir(directory, { recursive: true });
            const file = path.join(directory, 'same-name.bin'), bytes = Buffer.alloc(i ? 262147 + i : 0, 31 + i);
            await writeFile(file, bytes); files.push(file);
            result.inputs.push({ index: i, path: file, name: path.basename(file), sizeBytes: bytes.length, sha256: sha256(bytes) });
          }
          await pages[0].bringToFront();
          if (entry === 'file') {
            await pages[0].getByRole('button', { name: '添加附件', exact: true }).click();
            const choosing = pages[0].waitForEvent('filechooser');
            await pages[0].getByRole('button', { name: '文件', exact: true }).click();
            const chooser = await choosing; assert.equal(chooser.isMultiple(), true); await chooser.setFiles(files);
            result.inputBoundary = { method: 'trusted attachment buttons and filechooser.setFiles with physical paths; not physical OS picker' };
            assert.equal(await pages[0].locator('[data-file-input="file"]').inputValue(), '');
          } else {
            result.inputBoundary = await dispatchProductFileInput({ context: owned[0].context, page: pages[0], files, entry,
              overlayScreenshot: path.join(root, prefix + '-overlay.png') });
          }
          batch.selected = await reads[0](() => ({ changes: window.__batchFiles.changes, events: window.__batchFiles.events,
            draft: window.__catalogOwner().fileDraft.entries().map(({ sourceId, file }) => ({ sourceId, ...window.__batchFiles.describe(file) })) }));
          const selected = batch.selected, events = selected.events.slice(eventOffset);
          result.selected ??= { draft: [] }; result.selected.draft.push(...selected.draft);
          assert.deepEqual(events.map(event => event.type), entry === 'file' ? ['change'] : entry === 'paste' ? ['paste'] : ['dragenter', 'dragover', 'drop']);
          assert.ok(events.every(event => event.trusted === (entry === 'file')));
          assert.equal(selected.changes.length, entry === 'file' ? cycle + 1 : 0);
          assert.equal(selected.draft.length, count);
          assert.equal(new Set(result.selected.draft.map(d => d.sourceId)).size, total);
          assert.equal(new Set(result.selected.draft.map(d => d.identity)).size, total);
          for (const event of events) assert.deepEqual(selected.draft.map(({ sourceId, ...file }) => file), event.files);
          assert.deepEqual(result.selected.draft.map(d => d.size), result.inputs.map(f => f.sizeBytes));
          if (inputEntries || appendBatches) await pages[0].screenshot({ path: path.join(root, label + '-draft.png'), fullPage: true });
          sourceIds.push(...selected.draft.map(d => d.sourceId));
          check(label + '-' + entry + '-event-keeps-all-distinct-same-name-File-identities-and-sizes');
          if (appendBatches) batch.submitGestures = await enterBurst(0);
          else {
            await pages[0].getByRole('button', { name: '发送', exact: true }).click();
            result.submitGesture = await reads[0](() => window.__queueInputs.filter(e => e.type === 'click' && e.action === 'send').at(-1));
            assert.ok(result.submitGesture?.trusted && result.submitGesture.active);
          }
          await until(() => reads[0](count => window.__catalogOwner().fileSources.size === count && Array.from(window.__catalogOwner().fileSources.keys())
            .every(id => window.__catalogOwner().fileSender.get(id)?.targets.every(t => t.notification === 'notified')), total), 'all exact directory ACKs');
          batch.after = await Promise.all([0, 1].map(snapshot));
          result.initial ??= batch.after;
          result.rowIds = batch.after.map(s => Object.fromEntries(s.rows.map(r => [r.file.sourceId, r.id])));
          batch.directoryEvidence = [];
          for (let i = 0; i < total; i++) {
            const source = batch.after[0].sources.find(s => s.sourceId === sourceIds[i]);
            assert.equal(source.hasSource, true); assert.equal(source.targets.length, 1);
            const target = source.targets[0], received = batch.after[1].received.find(r => r.source.sourceId === sourceIds[i]);
            assert.equal(target.memberId, result.members[1]); assert.equal(received.memberId, result.members[0]);
            assert.deepEqual(received.source, target.source); assert.equal(received.source.name, 'same-name.bin');
            assert.equal(received.source.sizeBytes, result.inputs[i].sizeBytes); assert.equal(received.source.mediaType, result.selected.draft[i].type);
            const add = batch.after[0].frames.filter(f => f.type === 'file-source-add' && f.direction === 'sent' && f.sourceId === sourceIds[i]);
            const remoteAdd = batch.after[1].frames.filter(f => f.type === 'file-source-add' && f.direction === 'received' && f.sourceId === sourceIds[i]);
            assert.equal(add.length, 1); assert.equal(remoteAdd.length, 1);
            for (const key of [...sourceKeys, 'catalogSequence']) assert.equal(remoteAdd[0][key], add[0][key]);
            for (const key of sourceKeys) assert.equal(add[0][key], target.source[key]);
            const ack = batch.after[0].frames.filter(f => f.type === 'file-source-ack' && f.direction === 'received'
              && f.sourceGeneration === add[0].sourceGeneration && f.catalogSequence === add[0].catalogSequence && f.channelId === add[0].channelId);
            assert.equal(ack.length, 1); assert.equal(remoteAdd[0].trusted, true); assert.equal(ack[0].trusted, true);
            batch.directoryEvidence.push({ sourceId: sourceIds[i], target, received, add: add[0], remoteAdd: remoteAdd[0], ack: ack[0] });
          }
          for (const [i, s] of batch.after.entries()) {
            assert.deepEqual(s.counters, before[i].counters);
            if (!cycle) assert.deepEqual(s.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
            assert.equal(s.rows.length, total); assert.equal(s.binaryBytes, before[i].binaryBytes);
            assert.equal(s.iframes, before[i].iframes); assert.deepEqual(s.downloads, before[i].downloads);
            assert.deepEqual(s.sources.slice(0, before[i].sources.length), before[i].sources);
            assert.deepEqual(s.received.slice(0, before[i].received.length), before[i].received);
            assert.deepEqual(s.rows.slice(0, before[i].rows.length), before[i].rows);
            assert.deepEqual(s.transfers, before[i].transfers);
            assert.ok(s.frames.slice(before[i].frames.length).every(f => ['file-source-add', 'file-source-ack'].includes(f.type)));
            assert.equal(new Set(s.rows.map(r => r.id)).size, total);
            assert.equal(s.requestActivity, 0); assert.equal(s.fileActivity, 0); assert.equal(s.protecting, 0);
            assert.equal(s.reservedBytes, result.readyBudgets[i]); assert.equal(s.reservedBytes, 32768);
            assert.deepEqual(await reads[i](() => window.__batchFiles.reads), i === 0 ? beforeReads : []);
            if (!cycle) assert.ok(!s.frames.some(f => ['file-source-request', 'file-offer'].includes(f.type)));
            assert.equal(await pages[i].locator('[data-message-id][data-direction]').count(), total);
          }
          assert.equal(batch.after[0].draft.length, 0); assert.equal(batch.after[1].received.length, total);
          assert.deepEqual(await items(), beforeItems); assert.deepEqual(await readdir(result.browsers[1].directory), beforeDisk);
          for (const id of selected.draft.map(d => d.sourceId)) {
            assert.equal(await row(1, id).isVisible(), true);
            assert.equal(await row(1, id).getByRole('button', { name: '接收文件', exact: true }).isEnabled(), true);
          }
          for (let i = 0; i < 2; i++) await pages[i].screenshot({ path: path.join(root, label + '-catalog-' + i + '.png'), fullPage: true });
          check(label + '-all-directories-exact-add-ACKs-no-early-content-old-source-and-target-unchanged');
          if (appendBatches) await emptyRepeat(0, label + '-after-admission');
        }

        async function enterBurst(index) {
          await pages[index].bringToFront(); await pages[index].getByLabel('输入消息').focus();
          const offset = await reads[index](() => window.__queueInputs.length);
          for (let n = 0; n < 6; n++) await pages[index].keyboard.press('Enter');
          const events = await reads[index](offset => window.__queueInputs.slice(offset), offset);
          assert.equal(events.length, 6);
          assert.ok(events.every(e => e.type === 'keydown' && e.key === 'Enter' && e.code === 'Enter'
            && e.trusted && e.active && e.target.tag === 'TEXTAREA' && e.target.label === '输入消息'));
          assert.ok(events.slice(1).every((e, i) => e.at >= events[i].at));
          assert.equal(await pages[index].getByLabel('输入消息').inputValue(), '');
          assert.equal(await pages[index].getByRole('button', { name: '发送', exact: true }).isDisabled(), true);
          return events;
        }
        async function emptyRepeat(index, label) {
          const before = await Promise.all([0, 1].map(snapshot));
          const textBefore = await Promise.all(reads.map(read => read(() => window.__queueText)));
          const itemsBefore = await items(), diskBefore = await readdir(result.browsers[1].directory);
          const gestures = await enterBurst(index);
          const after = await Promise.all([0, 1].map(snapshot));
          assert.deepEqual(after, before);
          assert.deepEqual(await Promise.all(reads.map(read => read(() => window.__queueText))), textBefore);
          assert.deepEqual(await items(), itemsBefore); assert.deepEqual(await readdir(result.browsers[1].directory), diskBefore);
          assert.ok(gestures.every(e => e.valueLength === 0));
          result.repeats.push({ label, index, gestures, before, after, textBefore, itemsBefore, diskBefore });
          check(label + '-six-trusted-empty-Enters-preserve-sources-targets-frames-and-system-files');
        }
        async function receive(fileIndex, action = '接收文件') {
          const sourceId = sourceIds[fileIndex], prior = new Set((await items()).map(item => item.id));
          const previous = await record(sourceId);
          await pages[1].bringToFront(); await row(1, sourceId).getByRole('button', { name: action, exact: true }).click();
          const received = await until(async () => { const r = await record(sourceId); return r?.state === 'delivered' && r.cleanup === 'complete'
            && r.intentId !== previous.intentId && r; }, 'application delivery');
          const senderTarget = await until(() => reads[0](({ sourceId, transferId }) => window.__catalogOwner().fileSender.get(sourceId)?.targets
            .find(t => t.transferId === transferId && t.content === 'delivered' && t.cleanup === 'complete'), { sourceId, transferId: received.transferId }), 'sender delivery');
          const s = await snapshot(1), generations = await reads[1](id => window.__catalogOwner().rtc.files.generations(id), received.memberId);
          assert.equal(received.source.sourceGeneration, generations.remote); assert.equal(received.request.requestGeneration, generations.local);
          assert.deepEqual(senderTarget.source, received.source);
          const request = s.frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent' && f.requestId === received.request.requestId);
          const offer = s.frames.filter(f => f.type === 'file-offer' && f.direction === 'received' && f.transferId === received.transferId);
          const delivered = s.frames.filter(f => f.type === 'file-delivered' && f.direction === 'sent' && f.transferId === received.transferId);
          assert.equal(request.length, 1); assert.equal(offer.length, 1); assert.equal(delivered.length, 1);
          for (const key of requestKeys) { assert.equal(request[0][key], received.request[key]); assert.equal(offer[0][key], received.request[key]); }
          for (const key of sourceKeys) assert.equal(received.source[key], received.request[key]);
          const registered = s.downloads.find(e => e.type === 'register' && !result.deliveries.some(d => d.registered.token === e.token));
          assert.ok(registered); assert.equal(registered.sizeBytes, result.inputs[fileIndex].sizeBytes);
          const item = await until(async () => (await items()).find(item => !prior.has(item.id) && item.state === 2 && item.url.endsWith(registered.token)), 'native physical completion');
          assert.equal(path.dirname(item.filePath), result.browsers[1].directory);
          const actual = await hashFile(item.filePath), expected = { sizeBytes: result.inputs[fileIndex].sizeBytes, sha256: result.inputs[fileIndex].sha256 };
          assert.deepEqual(actual, expected);
          if (actual.sizeBytes) assert.equal(s.transfers[received.transferId].receivedBytes, actual.sizeBytes);
          const inputReads = await reads[0](() => window.__batchFiles.reads);
          if (actual.sizeBytes) assert.ok(inputReads.some(r => r.method === 'slice' && r.identity === result.selected.draft[fileIndex].identity && r.size === actual.sizeBytes));
          const gesture = await reads[1](() => window.__downloadProbe.clicks.at(-1)); assert.ok(gesture.trusted && gesture.active);
          const evidence = { fileIndex, action, received, senderTarget, generations, request: request[0], offer: offer[0], delivered: delivered[0], registered, item, actual, expected, gesture };
          result.deliveries.push(evidence); report.downloads.push({ count, entry, ...evidence });
          await until(() => reads[1](() => !window.__catalogOwner().requestActivity.size && !window.__catalogOwner().fileActivity.size
            && !window.__catalogOwner().protectingLeave && window.__catalogResources.usedBytes === 32768), 'selected resources drained');
          check(prefix + '-file-' + fileIndex + '-' + action + '-exact-request-native-system-SHA');
        }
        for (let cycle = 0; cycle < (appendBatches ? 3 : 1); cycle++) {
          await submitBatch(cycle);
          await receive(sourceIds.length - 1);
          assert.equal((await record(sourceIds[0])).intentId, undefined); assert.equal((await record(sourceIds[0])).state, 'idle');
          check(prefix + '-cycle-' + cycle + '-last-file-delivered-while-first-is-unselected');
          if (appendBatches) {
            await emptyRepeat(0, prefix + '-cycle-' + cycle + '-after-delivery');
            await row(1, sourceIds.at(-1)).scrollIntoViewIfNeeded();
            await pages[1].screenshot({ path: path.join(root, prefix + '-cycle-' + cycle + '-delivered.png'), fullPage: true });
          } else {
            if (count > 2) await receive(Math.floor(count / 2));
            await receive(0); await receive(count - 1, '再次下载文件');
          }
        }
        for (let from = 0; from < 2; from++) {
          const text = prefix + '-exact-message-' + from;
          await pages[from].bringToFront(); await pages[from].getByLabel('输入消息').fill(text); const gestures = appendBatches ? await enterBurst(from) : (await pages[from].getByLabel('输入消息').press('Enter'), undefined);
          await until(() => reads[from](text => window.__catalogOwner().view.messages.some(m => m.text === text && m.textReceipt?.recipients.length === 1
            && m.textReceipt.recipients[0].status === 'confirmed'), text), 'exact text ACK');
          await pages[1 - from].bringToFront(); await pages[1 - from].mouse.move(80, 120); await pages[1 - from].mouse.move(160, 180);
          const message = await until(() => reads[from](text => window.__catalogOwner().view.messages.find(m => m.text === text
            && m.textReceipt?.recipients[0]?.readStatus === 'read'), text), 'exact text read');
          const frames = await reads[from](() => window.__queueText);
          const sent = frames.filter(f => f.type === 'text' && f.direction === 'sent' && f.text === text); assert.equal(sent.length, 1);
          const acknowledgements = frames.filter(f => f.direction === 'received' && ['text-ack', 'text-read'].includes(f.type)
            && f.channelId === sent[0].channelId && f.sequence === sent[0].sequence);
          for (const type of ['text-ack', 'text-read']) assert.equal(acknowledgements.filter(f => f.type === type).length, 1);
          const remoteFrames = await reads[1 - from](() => window.__queueText);
          const receivedText = remoteFrames.filter(f => f.type === 'text' && f.direction === 'received' && f.text === text);
          assert.equal(receivedText.length, 1); assert.equal(receivedText[0].sequence, sent[0].sequence);
          const remoteReceipts = remoteFrames.filter(f => f.direction === 'sent' && ['text-ack', 'text-read'].includes(f.type)
            && f.channelId === receivedText[0].channelId && f.sequence === receivedText[0].sequence);
          for (const type of ['text-ack', 'text-read']) assert.equal(remoteReceipts.filter(f => f.type === type).length, 1);
          if (gestures) {
            assert.equal(gestures[0].valueLength, text.length);
            assert.ok(gestures.slice(1).every(e => e.valueLength === 0));
          }
          assert.equal(await reads[from](text => window.__catalogOwner().view.messages.filter(m => m.text === text).length, text), 1);
          assert.equal(await reads[1 - from](text => window.__catalogOwner().view.messages.filter(m => m.text === text).length, text), 1);
          result.textReceipts.push({ from, message, sent: sent[0], acknowledgements, receivedText: receivedText[0], remoteReceipts, gestures });
          if (appendBatches) await emptyRepeat(from, prefix + '-text-' + from + '-after-read');
        }
        check(prefix + '-both-directions-exact-text-ACK-read');
        result.final = await Promise.all([0, 1].map(snapshot));
        if (appendBatches) {
          for (const delivery of result.deliveries) {
            const id = sourceIds[delivery.fileIndex];
            assert.deepEqual(result.final[0].sources.find(s => s.sourceId === id).targets[0], delivery.senderTarget);
            assert.deepEqual(result.final[1].received.find(r => r.source.sourceId === id), delivery.received);
            for (const [type, direction, identity] of [['file-source-request', 'sent', 'requestId'],
              ['file-offer', 'received', 'transferId'], ['file-delivered', 'sent', 'transferId']]) {
              const value = identity === 'requestId' ? delivery.received.request.requestId : delivery.received.transferId;
              assert.equal(result.final[1].frames.filter(f => f.type === type && f.direction === direction && f[identity] === value).length, 1);
            }
          }
          check(prefix + '-all-original-delivered-targets-and-intents-unchanged-after-later-batches-and-text');
        }
        const selected = new Set(result.deliveries.map(d => sourceIds[d.fileIndex]));
        for (const r of result.final[1].received) if (!selected.has(r.source.sourceId)) {
          assert.equal(r.intentId, undefined); assert.equal(r.request, undefined); assert.equal(r.state, 'idle');
        }
        assert.equal(result.final[1].frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent').length, result.deliveries.length);
        assert.equal((await readdir(result.browsers[1].directory)).length, result.deliveries.length);
        assert.equal((await readdir(result.browsers[0].directory)).length, 0);
        assert.equal(result.loadedScripts.length, 2);
        assert.deepEqual(await Promise.all(reads.map(read => read(() => window.__catalogOwner().view.selfId))), result.members);
        result.fileReads = await reads[0](() => window.__batchFiles.reads);
        assert.ok(result.fileReads.every(r => selected.has(result.selected.draft.find(d => d.identity === r.identity)?.sourceId)));
        await row(1, sourceIds[count - 1]).scrollIntoViewIfNeeded();
        await pages[1].screenshot({ path: path.join(root, prefix + '-delivered.png'), fullPage: true });
        for (const id of sourceIds) {
          await pages[0].bringToFront(); await row(0, id).getByRole('button', { name: '关闭文件', exact: true }).click();
          await until(() => reads[0](id => !window.__catalogOwner().fileSender.get(id), id), 'closed source released');
        }
        result.closed = await Promise.all([0, 1].map(snapshot));
        assert.equal(result.closed[0].sources.length, 0); assert.equal(result.closed[0].draft.length, 0);
        assert.ok(result.closed[1].received.every(r => !r.available && !['queued', 'ready'].includes(r.state)));
        check(prefix + '-unselected-files-never-start-and-all-File-sources-explicitly-close');
      } catch (error) {
        result.failure = { message: error.message, stack: error.stack };
        result.failureSnapshots = await Promise.all(reads.map((_, i) => snapshot(i).catch(() => null)));
        throw error;
      } finally {
        for (const [i, page] of pages.entries()) {
          try {
            if (await page.locator('#transfer-app[data-screen=chat]').count()) await exitTransferRoom(page);
            await until(() => reads[i](() => window.__catalogResources.usedBytes === 0 && window.__downloadProbe.beforeUnload.size === 0
              && window.__downloadProbe.channels.every(c => c.readyState === 'closed')), 'page cleanup', 15000);
            result.cleanup.push({ index: i, resourcesZero: true });
          } catch (error) { result.cleanup.push({ index: i, error: error.message }); }
        }
        for (const [i, chrome] of owned.entries()) (result.chromeCleanup ??= []).push({ index: i, ...await chrome.close() });
        report.cleanup.push(...result.cleanup.map(c => ({ count, entry, ...c })));
      }
    }
    assert.equal(report.downloads.length, appendBatches ? 3 : inputEntries ? 12 : 11); assert.deepEqual(report.errors, []); report.passed = true;
  } catch (error) {
    report.failure = { stage: report.stage, message: error.message, stack: error.stack }; throw error;
  } finally {
    display.child.stdin.end(); report.displayExit = await bounded(display.exited);
    report.displayCleanup = await readFile(path.join(out, 'file-product-native/isolation-closed.json'), 'utf8').then(JSON.parse)
      .catch(error => ({ error: error.message, output: display.output }));
    if (report.displayExit.code !== 0 || report.displayCleanup.error || !report.cleanup.every(c => c.resourcesZero)) report.passed = false;
    report.finishedAt = new Date().toISOString(); await writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  assert.equal(report.passed, true);
  return { passed: true, checks: report.checks.length, report: path.relative(out, path.join(root, 'report.json')) };
}
