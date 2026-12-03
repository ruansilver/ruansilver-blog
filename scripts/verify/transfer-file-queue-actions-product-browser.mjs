import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readdir } from 'node:fs/promises';
import { snapshotFileProduct } from './transfer-file-product-observer.mjs';
import { captureProductViewport, waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { assertProductTextRecipients, finishProductFile } from './transfer-file-product-receipts.mjs';
import { holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';

// The gate is the same actual native write settlement used by the multi-peer
// scenario. Only trusted UI actions change the production queue or its owners.
export async function verifyQueueActions({ pages, reads, downloadReads, result, report, root, check, continuousTurnover = false, activeCancellation = false, cancellationFrom = 'receiver', sourceClosure = false, sourceGeneration = false, roomReplacement = false, cleanupFault, roomCode, fontGate }) {
  assert.equal(pages.length, 3);
  const snapshot = i => snapshotFileProduct({ evaluate: reads[i] });
  const snapshots = () => Promise.all(reads.map((_, i) => snapshot(i)));
  const state = (i, id) => reads[i](id => window.__catalogOwner().fileReceiver.records().find(r => r.source.sourceId === id), id);
  const row = (i, id) => pages[i].locator('[data-message-id=' + JSON.stringify(result.rowIds[i][id]) + ']');
  const items = i => downloadReads[i](() => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
    .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state, filePath: item.filePath })));
  const screenshot = async (i, name, sourceId, phase) => {
    await pages[i].bringToFront(); await row(i, sourceId).scrollIntoViewIfNeeded();
    await reads[i](() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const inspect = () => reads[i](id => {
      const element = [...document.querySelectorAll('[data-message-id]')].find(e => e.dataset.messageId === id);
      const bounds = e => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
      return { id, phase: element.dataset.filePhase, row: bounds(element), stream: bounds(document.querySelector('[data-message-stream]')),
        text: element.innerText, visible: element.checkVisibility(), viewport: { width: innerWidth, height: innerHeight, scale: devicePixelRatio },
        pageWidth: document.documentElement.scrollWidth, pageHeight: document.documentElement.scrollHeight };
    }, result.rowIds[i][sourceId]);
    const visible = target => {
      assert.equal(target.phase, phase); assert.equal(target.visible, true);
      assert.ok(target.row.top >= target.stream.top - 1 && target.row.bottom <= target.stream.bottom + 1);
      assert.ok(target.row.left >= 0 && target.row.right <= target.viewport.width);
      assert.ok(target.pageWidth <= target.viewport.width && target.pageHeight <= target.viewport.height);
    };
    const target = await inspect(); visible(target);
    const evidence = { index: i, name, sourceId, target };
    (result.screenshots ??= []).push(evidence);
    evidence.capture = await captureProductViewport({ page: pages[i], path: path.join(root, name + '.png'), evaluate: reads[i] });
    evidence.after = await inspect(); visible(evidence.after);

  };
  const action = async (i, id, label, memberId) => {
    await pages[i].bringToFront();
    const sourceRow = row(i, id);
    if (memberId) {
      const details = sourceRow.locator('details');
      if (!await details.getAttribute('open').then(value => value !== null)) await details.locator('summary').click();
    }
    const button = sourceRow.getByRole('button', { name: label, exact: true });
    const target = memberId ? button.and(sourceRow.locator('[data-member-id=' + JSON.stringify(memberId) + ']')) : button;
    if (memberId) {
      assert.equal(await target.getAttribute('data-member-id'), memberId);
      assert.equal(await target.getAttribute('data-action'), 'cancel-file');
    }
    await target.click();
    const gesture = await reads[i](() => window.__queueInputs.filter(e => e.type === 'click').at(-1));
    assert.ok(gesture.trusted && gesture.active);
    (result.actions ??= []).push({ index: i, sourceId: id, label, ...(memberId ? { memberId, rowId: result.rowIds[i][id] } : {}), gesture });
  };
  async function submit(from, count, label, members = result.members, reselectFiles) {
    const inputs = [];
    if (reselectFiles) assert.equal(reselectFiles.length, count);
    for (let i = 0; i < count; i++) {
      if (reselectFiles) {
        const { path, name, sizeBytes, sha256 } = reselectFiles[i];
        const input = { from, index: result.inputs.length, path, name, sizeBytes, sha256 };
        inputs.push(input); result.inputs.push(input);
        continue;
      }
      const directory = path.join(root, 'queue-actions/inputs', label, String(i)); await mkdir(directory, { recursive: true });
      const file = path.join(directory, label + '-' + i + '.bin'), bytes = Buffer.alloc(262147 + i, 61 + from + i);
      await writeFile(file, bytes);
      inputs.push({ from, index: result.inputs.length, path: file, name: path.basename(file), sizeBytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex') });
      result.inputs.push(inputs.at(-1));
    }
    await pages[from].bringToFront(); await pages[from].getByRole('button', { name: '添加附件', exact: true }).click();
    const choosing = pages[from].waitForEvent('filechooser');
    await pages[from].getByRole('button', { name: '文件', exact: true }).click();
    const chooser = await choosing; assert.equal(chooser.isMultiple(), true); await chooser.setFiles(inputs.map(f => f.path));
    const draft = await reads[from](() => window.__catalogOwner().fileDraft.entries()
      .map(({ sourceId, file }) => ({ sourceId, ...window.__batchFiles.describe(file) })));
    assert.equal(draft.length, count);
    const event = await reads[from](() => window.__batchFiles.events.at(-1));
    assert.equal(event.type, 'change'); assert.equal(event.trusted, true);
    assert.deepEqual(draft.map(({ sourceId, ...file }) => file), event.files);
    assert.equal(new Set(draft.map(f => f.identity)).size, count);
    assert.deepEqual(draft.map(f => f.size), inputs.map(f => f.sizeBytes));
    const documentEpoch = (sourceGeneration || continuousTurnover) ? { documentEpochMs: await reads[from](() => performance.timeOrigin) } : {};
    for (const [i, f] of inputs.entries()) Object.assign(f, { sourceId: draft[i].sourceId, identity: draft[i].identity, ...documentEpoch });
    result.selected ??= { draft: [] }; result.selected.draft.push(...draft);
    const text = label + '：取消等待不影响其他文件和成员';
    await pages[from].getByLabel('输入消息').fill(text);
    await pages[from].getByRole('button', { name: '发送', exact: true }).click();
    await until(() => reads[from](ids => ids.every(id => window.__catalogOwner().fileSender.get(id)?.targets
      .length === 2 && window.__catalogOwner().fileSender.get(id).targets.every(t => t.notification === 'notified')), draft.map(f => f.sourceId)), 'all queue directories acknowledged');
    const all = await snapshots();
    result.rowIds = all.map((s, i) => ({
      ...((sourceGeneration || roomReplacement || continuousTurnover) ? result.rowIds?.[i] : undefined),
      ...Object.fromEntries(s.rows.map(r => [r.file.sourceId, r.id])),
    }));
    const submission = await reads[from](() => window.__composerSubmissions.at(-1));
    assert.deepEqual(submission.result, { admitted: draft.map(f => f.sourceId), retained: [] });
    assert.ok(submission.gesture.trusted && submission.gesture.active);
    for (const input of inputs) for (const to of [0, 1, 2].filter(i => i !== from)) {
      const received = all[to].received.find(r => r.source.sourceId === input.sourceId);
      const target = all[from].sources.find(s => s.sourceId === input.sourceId).targets.find(t => t.memberId === members[to]);
      assert.equal(received.memberId, members[from]); assert.deepEqual(received.source, target.source);
      assert.equal(received.source.sizeBytes, input.sizeBytes); assert.equal(received.state, 'idle');
    }
    result.batches.push({ from, text, draft, submission, snapshots: all, ...documentEpoch });
    return { inputs, text };
  }
  // These are actual preparation/content resources. Pure local queue actions
  // must leave them unchanged even while another attempt retains its payload.
  const resources = () => reads[1](() => {
    const activeTransferIds = window.__catalogOwner().fileReceiver.records()
      .filter(r => r.state === 'transferring').map(r => r.transferId);
    return { counters: { ...window.__catalogCounters }, activeTransferIds,
      // The native adaptive timer may advertise a window/ACK on the original
      // active transfer. No other frame, identity or content admission is exempt.
      contentFrames: window.__downloadProbe.frames.filter(f => !f.type.startsWith('file-source-a')
        && !(activeTransferIds.includes(f.transferId) && ['file-window', 'file-ack'].includes(f.type))),
      downloads: window.__downloadProbe.downloads, slots: window.__catalogSlots(),
      iframes: document.querySelectorAll('iframe').length, bytes: window.__catalogResources.usedBytes };
  });
  const intentRecords = () => reads[1](() => window.__catalogOwner().fileReceiver.records());
  const identityKeys = ['sourceId', 'sourceGeneration', 'sourceSequence'];
  const waiting = r => ['queued', 'ready'].includes(r.state);
  async function localAction(id, label, nextState) {
    const before = await intentRecords(), budget = await resources();
    const old = before.find(r => r.source.sourceId === id);
    const sendersBefore = await Promise.all([0, 2].map(i => reads[i](() => Array.from(window.__catalogOwner().fileSources.keys(),
      id => window.__catalogOwner().fileSender.get(id)))));
    await action(1, id, label);
    const after = await intentRecords(), current = after.find(r => r.source.sourceId === id);
    if (nextState === 'closed') {
      assert.equal(current, undefined); assert.equal(await row(1, id).count(), 0);
    } else {
      assert.equal(current.state, nextState); assert.deepEqual(current.source, old.source);
      if (label === '重试接收文件') assert.notEqual(current.intentId, old.intentId);
      else assert.equal(current.intentId, old.intentId);
      assert.equal(current.request, undefined); assert.equal(current.transferId, undefined);
    }
    for (const r of before.filter(r => r.source.sourceId !== id)) {
      const other = after.find(n => identityKeys.every(key => n.source[key] === r.source[key]));
      assert.ok(other);
      // Closing/cancelling the head may only promote one existing waiting intent.
      assert.deepEqual({ ...other, state: r.state }, r);
      assert.ok(other.state === r.state || (r.state === 'queued' && other.state === 'ready'));
    }
    assert.deepEqual(await resources(), budget);
    assert.deepEqual(await Promise.all([0, 2].map(i => reads[i](() => Array.from(window.__catalogOwner().fileSources.keys(),
      id => window.__catalogOwner().fileSender.get(id))))), sendersBefore);
    const owner = await reads[1](() => ({ activity: window.__catalogOwner().requestActivity.size,
      wake: window.__catalogOwner().wakeDesired, protecting: window.__catalogOwner().protectingLeave }));
    const expected = after.filter(r => waiting(r) || ['preparing', 'requesting', 'waiting', 'transferring'].includes(r.state)).length;
    assert.equal(owner.activity, expected);
    (result.localActions ??= []).push({ id, label, old, current, before, after, resources: budget, owner });
    return current;
  }
  async function start(to, input, label, activate) {
    const previous = await state(to, input.sourceId), prior = (await items(to)).map(item => item.id);
    const priorTokens = await reads[to](() => window.__downloadProbe.downloads.filter(e => e.type === 'register').map(e => e.token));
    if (activate) await activate(to, row(to, input.sourceId).getByRole('button', { name: label, exact: true }));
    else await action(to, input.sourceId, label);
    return { previous, prior, priorTokens, selectionGesture: await reads[to](() => window.__downloadProbe.clicks.at(-1)) };
  }
  async function finish(to, input, selection, expectDrained = false) {
    const delivery = await finishProductFile({ pages, reads, downloadReads, from: input.from, to, sourceId: input.sourceId,
      input, fileIdentity: input.identity, directory: result.browsers[to].directory,
      previousDeliveries: result.deliveries, baselineBytes: result.readyBudgets[to], expectDrained,
      expectedIntent: selection.previous.state === 'ready' ? selection.previous.intentId : undefined, ...selection });
    result.deliveries.push({ to, index: input.index, ...delivery }); report.downloads.push({ index: to, ...delivery });
    return delivery;
  }
  async function closeSources(inputs = result.inputs) {
    // Explicitly close each sender's remaining source references before the
    // launcher's room/dispose cleanup. Historical receive rows are independent.
    for (const input of inputs) {
      if (await row(input.from, input.sourceId).count()) await action(input.from, input.sourceId, '关闭文件');
      else assert.equal(await reads[input.from](id => window.__catalogOwner().fileSender.get(id), input.sourceId), undefined);
      await until(() => reads[input.from](id => !window.__catalogOwner().fileSender.get(id), input.sourceId), 'sender source released');
    }
    for (const read of reads) await until(() => read(() => !window.__catalogOwner().fileReceiver.records().some(r => r.available)
      && !window.__catalogOwner().requestActivity.size && !window.__catalogOwner().fileActivity.size), 'all chosen intents and source owners settled');
    result.closed = await snapshots();
    result.closedSenderOwners = await Promise.all(reads.map(read => read(() => ({ size: window.__catalogOwner().fileSender.size, activeCount: window.__catalogOwner().fileSender.activeCount }))));
    for (const owner of result.closedSenderOwners) assert.deepEqual(owner, { size: 0, activeCount: 0 });
    for (const [i, s] of result.closed.entries()) {
      assert.equal(s.sources.length, 0); assert.equal(s.draft.length, 0); assert.equal(s.received.length, 0);
      assert.equal(s.protecting, 0); assert.equal(s.reservedBytes, result.readyBudgets[i]);
    }
    if (continuousTurnover) {
      assert.ok(result.loadedScripts.every(load => load.sha256 === report.bundleSha256));
    } else if (sourceGeneration || result.reloadPhase) {
      assert.deepEqual(pages.map((_, i) => result.loadedScripts.filter(load => load.index === i).length), sourceGeneration ? [3, 1, 1] : [1, 2, 1]);
      assert.ok(result.loadedScripts.every(load => load.sha256 === report.bundleSha256));
    } else assert.equal(result.loadedScripts.length, 3);
    check('all-selected-intents-delivered-or-revoked-and-sources-release-before-browser-close');
  }

  if (continuousTurnover) {
    const { verifyContinuousFileTurnover } = await import('./transfer-file-turnover-product-browser.mjs');
    await verifyContinuousFileTurnover({ pages, reads, result, report, root, check, roomCode, snapshot, snapshots, state, items, row,
      action, screenshot, submit, resources, start, finish, localAction, closeSources });
    return;
  }
  if (result.inputMode) {
    const { verifyQueueInteractions } = await import('./transfer-file-queue-interaction-product.mjs');
    await verifyQueueInteractions({ pages, reads, result, root, check, state, items, row, submit, start, finish, display: report.isolation.display });
    await closeSources();
    return;
  }
  if (result.viewport) {
    const { verifyQueueStateUi } = await import('./transfer-file-queue-state-ui-product.mjs');
    const submitLongNames = (from, count, label) => submit(from, count, `现场交接记录_跨成员传送_Transfer_下载资料_${label}`);
    await verifyQueueStateUi({ pages, reads, result, root, check, snapshot, snapshots, state, items, row, action, screenshot,
      submit: submitLongNames, start, finish });
    if (!cleanupFault) await closeSources();
    return;
  }
  if (fontGate) {
    const { verifyWaitingQueueUi } = await import('./transfer-file-queue-wait-ui-product.mjs');
    await verifyWaitingQueueUi({ pages, reads, result, root, check, roomCode, state, items, action, submit, start, finish }, fontGate);
    await closeSources();
    return;
  }
  if (result.navigationPhase) {
    const { verifyQueueReceiverNavigation } = await import('./transfer-file-queue-navigation-product-browser.mjs');
    await verifyQueueReceiverNavigation({ pages, reads, result, report, check, roomCode, state, items, action, submit, start, finish });
    return;
  }
  if (result.reloadPhase) {
    const { verifyQueueReceiverReload } = await import('./transfer-file-queue-reload-product-browser.mjs');
    await verifyQueueReceiverReload({ pages, reads, result, check, roomCode, state, items, action, submit, start, finish });
    await closeSources();
    return;
  }
  if (result.exitPhase) {
    const context = { pages, reads, result, check, roomCode, state, items, action, submit, start, finish };
    if (['preparing', 'waiting-request'].includes(result.exitPhase)) {
      const { verifyEarlyRoomExit } = await import('./transfer-file-early-exit-product.mjs');
      await verifyEarlyRoomExit(context);
    } else {
      const { verifyQueueRoomExit } = await import('./transfer-file-queue-exit-product-browser.mjs');
      await verifyQueueRoomExit(context);
    }
    return;
  }
  if (cleanupFault) {
    const { verifyQueueCleanup } = await import('./transfer-file-queue-cleanup-product-browser.mjs');
    await verifyQueueCleanup({ pages, reads, result, check, snapshot, snapshots, state, items, row, action, screenshot, submit, start, finish });
    return;
  }
  if (roomReplacement) {
    const { verifyRoomReplacement } = await import('./transfer-file-queue-room-product-browser.mjs');
    await verifyRoomReplacement({ pages, reads, result, check, roomCode, snapshot, snapshots, state, items,
      action, screenshot, submit, start, finish, closeSources });
    return;
  }
  if (sourceGeneration) {
    const { verifySourceGeneration } = await import('./transfer-file-queue-generation-product-browser.mjs');
    await verifySourceGeneration({ pages, reads, downloadReads, result, report, root, check, roomCode,
      snapshot, snapshots, state, items, row, action, screenshot, submit, resources, start, finish });
    await closeSources();
    return;
  }
  if (sourceClosure) {
    const { verifySourceClosure } = await import('./transfer-file-queue-source-close-product-browser.mjs');
    await verifySourceClosure({ pages, reads, result, check, snapshot, snapshots, state, items, row,
      action, screenshot, submit, resources, start, finish });
    await closeSources();
    return;
  }
  if (activeCancellation) {
    const { verifyActiveCancellation } = await import('./transfer-file-queue-cancellation-product-browser.mjs');
    await verifyActiveCancellation({ pages, reads, result, check, snapshot, snapshots, state, items,
      action, screenshot, submit, resources, start, finish, localAction, cancellationFrom });
    await closeSources();
    return;
  }
  const main = await submit(0, 8, 'queue-main'), side = await submit(2, 1, 'queue-side');
  const files = main.inputs, ids = files.map(f => f.sourceId);
  result.initial = await snapshots();
  for (const [i, s] of result.initial.entries()) {
    assert.deepEqual(s.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
    assert.equal(s.iframes, 0); assert.equal(s.binaryBytes, 0); assert.deepEqual(s.downloads, []);
    assert.equal(s.reservedBytes, result.readyBudgets[i]);
    assert.deepEqual(await readdir(result.browsers[i].directory), []);
  }
  check('all-eight-main-and-one-other-member-files-visible-with-zero-content');
  await reads[1](holdProductWriteSettlement);
  const first = await start(1, files[0], '接收文件');
  await until(() => reads[1](() => !!window.__releaseMultiWrite), 'native first write settlement held');
  assert.equal((await state(1, ids[0])).state, 'transferring');
  result.writeHeld = await reads[1](() => window.__multiWrite);
  const occupied = await resources();
  for (const i of [1, 2, 3, 4, 5, 6]) {
    await action(1, ids[i], '接收文件');
    const queued = await state(1, ids[i]); assert.equal(queued.state, 'queued'); assert.ok(queued.intentId);
    assert.equal(queued.request, undefined); assert.equal(queued.transferId, undefined);
  }
  assert.deepEqual(await resources(), occupied);
  result.queued = await snapshot(1);
  assert.equal(result.queued.requestActivity, 7); assert.equal(result.queued.protecting, 1);
  await screenshot(1, 'queue-actions-queued', ids[6], 'queued');
  await localAction(ids[3], '取消等待', 'cancelled');
  await localAction(ids[3], '重试接收文件', 'queued');
  await localAction(ids[4], '关闭文件', 'closed');
  await localAction(ids[1], '取消等待', 'cancelled');
  await localAction(ids[1], '重试接收文件', 'queued');
  check('queued-middle-and-head-cancel-reselect-close-change-only-local-intents');
  // The original sender can serve another receiver; another sender can also
  // finish on this receiver while its first member-specific slot remains held.
  await finish(2, files[0], await start(2, files[0], '接收文件'), true);
  const independentDelivery = await finish(1, side.inputs[0], await start(1, side.inputs[0], '接收文件'));
  // Its independently verified registration belongs to another source/member,
  // and must not be mistaken for the still-held original selection's token.
  first.priorTokens.push(independentDelivery.registered.token);
  for (const [from, recipients, text] of [[0, [1, 2], main.text], [2, [0, 1], side.text]])
    result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from, recipients, text }));
  assert.equal((await reads[1](() => window.__multiWrite)).released, false);
  assert.equal((await state(1, ids[0])).state, 'transferring');
  for (const i of [1, 2, 3, 5, 6]) assert.equal((await state(1, ids[i])).state, 'queued');
  result.independent = await snapshots();
  await screenshot(2, 'queue-actions-independent-receiver', ids[0], 'delivered');
  check('other-receiver-and-other-sender-finish-native-SHA-and-exact-text-ACK-read-while-queue-remains');
  await reads[1](() => window.__releaseMultiWrite());
  await finish(1, files[0], first);
  await until(async () => (await state(1, ids[2]))?.state === 'ready', 'first valid queue head becomes ready');
  await until(() => reads[1](budget => !window.__catalogOwner().fileActivity.size
    && window.__catalogResources.usedBytes === budget, result.readyBudgets[1]), 'actual payload drained');
  result.ready = await snapshot(1);
  assert.equal(result.ready.requestActivity, 5); assert.equal(result.ready.protecting, 1);
  assert.equal(await reads[1](() => window.__catalogOwner().wakeDesired), false);
  await screenshot(1, 'queue-actions-ready', ids[2], 'ready');
  await localAction(ids[2], '关闭文件', 'closed');
  assert.equal((await state(1, ids[5])).state, 'ready');
  await localAction(ids[5], '取消等待', 'cancelled');
  assert.equal((await state(1, ids[6])).state, 'ready');
  await localAction(ids[5], '重试接收文件', 'queued');
  await localAction(ids[1], '取消等待', 'cancelled');
  await localAction(ids[1], '重试接收文件', 'queued');
  await localAction(ids[3], '关闭文件', 'closed');
  assert.equal((await state(1, ids[6])).state, 'ready');
  check('ready-close-cancel-and-middle-reselect-promote-only-next-valid-intent-without-preparation');
  await finish(1, files[6], await start(1, files[6], '继续下载文件'));
  assert.equal((await state(1, ids[5])).state, 'ready');
  await localAction(ids[5], '取消等待', 'cancelled');
  assert.equal((await state(1, ids[1])).state, 'ready');
  await localAction(ids[1], '取消等待', 'cancelled');
  await until(() => reads[1](() => !window.__catalogOwner().requestActivity.size && !window.__catalogOwner().fileActivity.size
    && !window.__catalogOwner().protectingLeave), 'last pure waiting cancellation releases protection');
  result.cancelledAll = await snapshot(1);
  assert.equal(result.cancelledAll.reservedBytes, result.readyBudgets[1]);
  assert.equal(result.cancelledAll.protecting, 0);
  await screenshot(1, 'queue-actions-all-waits-cancelled', ids[1], 'cancelled');
  check('new-trusted-ready-click-completes-SHA-and-last-wait-cancel-releases-protection');
  await finish(1, files[1], await start(1, files[1], '重试接收文件'), true);
  result.final = await snapshots();
  const deliveredIds = new Set([ids[0], ids[1], ids[6], side.inputs[0].sourceId]);
  const neverStarted = ids.filter(id => !deliveredIds.has(id));
  const received = result.final[1];
  const requests = received.frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent');
  assert.equal(requests.length, 4); assert.deepEqual(requests.map(f => f.sourceId).sort(), [...deliveredIds].sort());
  assert.equal(received.counters.sinks, 4); assert.equal(received.downloads.filter(e => e.type === 'register').length, 4);
  assert.equal(received.transfers[result.deliveries.at(-1).received.transferId].receivedBytes, files[1].sizeBytes);
  const neverIdentities = neverStarted.map(id => files.find(f => f.sourceId === id).identity);
  result.fileReads = await reads[0](() => window.__batchFiles.reads);
  assert.ok(result.fileReads.every(r => !neverIdentities.includes(r.identity)));
  for (const id of neverStarted) {
    assert.ok(!received.frames.some(f => f.sourceId === id && ['file-source-request', 'file-offer'].includes(f.type)));
    assert.ok(!Object.values(received.transfers).some(t => t.sourceId === id));
  }
  for (const r of received.received) assert.ok(!waiting(r));
  assert.equal((await state(1, ids[7])).state, 'idle');
  assert.equal((await state(1, ids[5])).state, 'cancelled');
  for (const i of [2, 3, 4]) assert.equal(await state(1, ids[i]), undefined);
  // Local closes/cancels did not notify or mutate the remote source targets.
  for (const id of neverStarted) {
    const now = result.final[0].sources.find(s => s.sourceId === id), old = result.initial[0].sources.find(s => s.sourceId === id);
    assert.deepEqual(now, old);
  }
  result.writeReleased = await reads[1](() => window.__multiWrite);
  assert.equal(result.writeReleased.hits, 1); assert.equal(result.writeReleased.released, true);
  await screenshot(1, 'queue-actions-final', ids[1], 'delivered');
  check('cancelled-ready-reselection-starts-fresh-intent-SHA-no-unselected-or-wait-only-content');
  await closeSources();
}
