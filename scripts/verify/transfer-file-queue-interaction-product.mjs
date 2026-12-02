import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { checkDiskDeliveries, checkNativeDownload } from './transfer-file-protected-receiver-product.mjs';
import { queueInteractionInput } from './transfer-file-queue-interaction-input.mjs';
import { queueInteractionEvidence } from './transfer-file-queue-interaction-evidence.mjs';
import { parkTestDisplayPointer } from './x11-test-display.mjs';

const byMessage = id => `[data-message-id=${JSON.stringify(id)}]`;
const readPosition = () => {
  const stream = document.querySelector('[data-message-stream]');
  const latest = document.querySelector('[data-action="latest"]');
  return { top: stream.scrollTop, gap: stream.scrollHeight - stream.clientHeight - stream.scrollTop,
    label: latest.textContent, latestVisible: !latest.hidden, inputFocused: document.activeElement.matches('textarea') };
};

export async function verifyQueueInteractions({ pages, reads, result, root, check, state, items, row, submit, start, finish, display }) {
  const input = await queueInteractionInput({ pages, reads, result });
  const capture = queueInteractionEvidence({ pages, reads, result, root, check, input });
  const touch = result.inputMode === 'touch';
  const latest = index => pages[index].getByRole('button', { name: /回到最新|新消息/ });
  const sendText = async text => {
    await pages[0].bringToFront();
    await pages[0].getByLabel('输入消息').fill(text);
    await input.press(0, pages[0].getByRole('button', { name: '发送', exact: true }));
  };
  async function followLatest(index) {
    const before = await reads[index](readPosition);
    if (before.latestVisible) await input.press(index, latest(index));
    const after = await until(async () => {
      const position = await reads[index](readPosition);
      return position.gap <= 1 && !position.latestVisible && position;
    }, 'following the latest message');
    if (before.latestVisible) assert.ok(after.inputFocused);
    return { before, after };
  }
  const receiveButton = (index, file) => row(index, file.sourceId).getByRole('button', { name: '接收文件', exact: true });
  const activate = (index, control) => input.press(index, control);
  const keyboardActivate = (index, control) => input.press(index, control, touch ? 'point' : 'key');
  const ready = (file, expected) => until(async () => {
    const record = await state(1, file.sourceId);
    return record?.state === expected && record;
  }, `original file ${file.name} is ${expected}`);
  const senderTarget = (file, to) => reads[0](({ sourceId, memberId }) => window.__catalogOwner().fileSender.get(sourceId)
    ?.targets.find(target => target.memberId === memberId), { sourceId: file.sourceId, memberId: result.members[to] });

  const { inputs: files, text: firstText } = await submit(0, result.count, '现场资料_中文与English混排_完整队列与历史_Upload');
  if (touch) result.parkedPointer = parkTestDisplayPointer(display);
  const [original, head, next, targetFile] = files.slice(-4);
  // Read an original row above the files whose heights change on settlement.
  const historyFile = files.at(-6);
  const directory = await Promise.all(reads.map(read => read(() => {
    const messages = window.__catalogOwner().view.messages.filter(message => message.file);
    return { messages: messages.map(({ id, file }) => ({ id, file })), rows: [...document.querySelectorAll('[data-file-presentation="catalog"]')]
      .map(row => ({ id: row.dataset.messageId, name: row.querySelector('[data-file-name]').title })) };
  })));
  for (const [index, { messages, rows }] of directory.entries()) {
    assert.equal(new Set(messages.map(message => message.id)).size, files.length);
    assert.deepEqual(messages.map(({ id, file }) => [id, file.sourceId, file.name, file.size]),
      files.map(file => [result.rowIds[index][file.sourceId], file.sourceId, file.name, file.sizeBytes]));
    assert.deepEqual(rows, messages.map(({ id, file }) => ({ id, name: file.name })));
  }
  result.directory = directory;
  check(`${result.caseName}-full-catalog-matches-physical-source-order-and-DOM`);

  const healthy = await finish(2, targetFile, await start(2, targetFile, '接收文件', activate));
  await reads[1](holdProductWriteSettlement);
  try {
    const selection = await start(1, original, '接收文件', activate);
    await until(() => reads[1](() => !!window.__releaseMultiWrite), 'first native write held after settling');
    await input.press(1, receiveButton(1, head));
    const headQueued = await ready(head, 'queued');
    await input.press(1, receiveButton(1, next));
    const nextQueued = await ready(next, 'queued');
    assert.notEqual(headQueued.intentId, nextQueued.intentId);
    assert.equal(headQueued.request, undefined);
    assert.equal(nextQueued.request, undefined);
    const fileInHistory = await capture.history(1, historyFile, firstText);
    const historyBefore = await capture.remember(1, 'history', historyFile, firstText);
    const followingBefore = await capture.remember(0, 'following', original, firstText);
    await capture.capture(1, 'history-before-promotion', pages[1].locator(byMessage(fileInHistory.file.id)), { controlSelectors: [] });
    await reads[1](() => window.__releaseMultiWrite());
    await finish(1, original, selection);
    const headReady = await ready(head, 'ready');
    assert.deepEqual(headReady, { ...headQueued, state: 'ready' });
    assert.deepEqual(await ready(next, 'queued'), nextQueued);
    const historyAfter = await capture.compare(1, historyBefore);
    const followingAfter = await capture.compare(0, followingBefore);
    result.promotion = { headQueued, headReady, nextQueued, historyBefore, historyAfter, followingBefore, followingAfter, write: await reads[1](() => window.__multiWrite) };
    await capture.capture(1, 'history-after-promotion', pages[1].locator(byMessage(fileInHistory.file.id)), { controlSelectors: [] });
    check(`${result.caseName}-native-settlement-promotes-first-choice-and-preserves-history-and-following`);
  } finally { await reads[1](() => window.__releaseMultiWrite?.()); }

  await followLatest(0);
  await followLatest(2);
  const probe = '同批现场资料 Mixed transfer · 历史与逐位成员回执';
  const probeOffsets = touch ? await Promise.all(pages.map(async (_, index) => (await input.events(index)).length)) : [];
  await sendText(probe);
  const hasUnread = await until(async () => {
    const position = await reads[1](readPosition);
    return position.label.includes('新消息') && position.latestVisible && position;
  }, 'a fresh message offers the new-message control during history');
  await capture.capture(1, 'history-new-message', latest(1), { controlSelectors: [] });
  result.returnFromHistory = { hasUnread, ...await followLatest(1) };
  const receipt = await assertProductTextRecipients({ pages, reads, from: 0, recipients: [1, 2], text: probe,
    activate: async (to, confirmed) => {
      const activities = [];
      if (touch) {
        activities.push(await input.press(to, pages[to].locator(byMessage(confirmed.id)).locator('.transfer-message-text')));
        await sleep(250); // The product batches read frames at 100ms.
        const inputs = await input.events(to, probeOffsets[to]);
        const unread = await reads[0](({ id, memberId }) => {
          const receipt = window.__catalogOwner().view.messages.find(message => message.id === id).textReceipt;
          const peer = window.__productPeers().find(peer => peer.memberId === memberId);
          return { target: receipt.recipients.find(recipient => recipient.memberId === memberId), reads: window.__queueText
            .filter(frame => frame.direction === 'received' && frame.type === 'text-read' && frame.channelId === peer.textChannelId && frame.sequence === receipt.sequence) };
        }, { id: confirmed.id, memberId: result.members[to] });
        (result.tapReceipts ??= []).push({ to, inputs, ...unread });
        assert.ok(!inputs.some(event => event.trusted && (event.type === 'touchmove' || (event.type === 'pointermove' && event.pointerType === 'mouse'))),
          `Only taps before the read swipe on member ${to}: ${JSON.stringify(inputs)}`);
        assert.equal(unread.target.readStatus, 'unread');
        assert.deepEqual(unread.reads, []);
      }
      activities.push(await input.swipe(to, 'older'));
      return activities.flatMap(activity => activity.events);
    },
  });
  result.textReceipts.push(receipt);
  check(`${result.caseName}-two-ACK-read-pairs-retain-original-message-and-channel`);

  const receiptRow = pages[0].locator(byMessage(receipt.message.id));
  const trigger = receiptRow.locator('[data-receipt-trigger]');
  const panel = receiptRow.locator('[data-receipt-details]');
  await input.press(0, trigger, touch ? 'point' : 'key');
  const details = await capture.capture(0, 'text-receipts-open', panel);
  assert.deepEqual(details.before.targets.map(target => target.memberId).sort(), result.members.slice(1).sort());
  assert.ok(details.before.targets.every(target => target.ack === 'confirmed' && target.read === 'read'));
  if (touch) await input.press(0, trigger);
  else await pages[0].keyboard.press('Escape');
  assert.equal(await panel.evaluate(element => element.matches(':popover-open')), false);
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(await trigger.evaluate(element => document.activeElement === element), true);
  await capture.capture(0, 'text-receipts-closed', trigger);

  const sourceRow = row(0, targetFile.sourceId);
  const summary = sourceRow.locator('summary');
  const fileDetails = sourceRow.locator('details');
  await input.press(0, summary);
  assert.equal(await fileDetails.evaluate(element => element.open), true);
  await input.press(0, summary);
  assert.equal(await fileDetails.evaluate(element => element.open), false);
  await keyboardActivate(0, summary);
  assert.equal(await fileDetails.evaluate(element => element.open), true);
  if (!touch) {
    await pages[0].keyboard.press('Escape');
    assert.equal(await fileDetails.evaluate(element => element.open), true);
    assert.equal(await summary.evaluate(element => document.activeElement === element), true);
  }
  const targetSelector = `[data-member-id=${JSON.stringify(result.members[1])}]`;
  const cancel = sourceRow.locator(`[data-action=cancel-file]${targetSelector}`);
  await input.reveal(0, sourceRow);
  const fileView = await capture.capture(0, 'file-targets-open', sourceRow);
  assert.deepEqual(fileView.before.targets.map(target => target.memberId).sort(), result.members.slice(1).sort());
  const previousTarget = await state(1, targetFile.sourceId);
  await keyboardActivate(0, cancel);
  const closed = await until(async () => {
    const target = await senderTarget(targetFile, 1);
    return target?.closure === 'acknowledged' && target;
  }, 'cancelled target acknowledges old notice');
  const focusInSource = () => sourceRow.evaluate(element => element.contains(document.activeElement));
  assert.ok(await focusInSource());
  await until(() => reads[1](sourceId => !window.__catalogOwner().fileReceiver.records().some(record => record.source.sourceId === sourceId && record.available), targetFile.sourceId), 'old target notice removed');
  const retry = sourceRow.locator(`[data-action=retry-file]${targetSelector}`);
  await input.press(0, retry);
  const renewed = await until(() => reads[1](sourceId => window.__catalogOwner().fileReceiver.records().find(record => record.source.sourceId === sourceId && record.available && record.state === 'idle'), targetFile.sourceId), 'new target receives notice');
  assert.ok(renewed.source.sourceSequence > previousTarget.source.sourceSequence);
  assert.equal(renewed.intentId, undefined);
  assert.ok(await focusInSource());
  assert.deepEqual(await senderTarget(targetFile, 2), healthy.senderTarget);
  assert.deepEqual(await state(2, targetFile.sourceId), healthy.received);
  assert.equal((await items(2)).length, 1);
  result.targetAction = { previousTarget, closed, renewed, healthy: healthy.senderTarget };
  check(`${result.caseName}-target-cancel-and-renotify-preserve-other-target-delivery-and-row-focus`);

  // Exchange the reading positions for the next real writer settlement.
  await followLatest(1);
  await capture.history(0, historyFile, firstText);
  await reads[1](holdProductWriteSettlement);
  try {
    const selection = await start(1, head, '继续下载文件', activate);
    await until(() => reads[1](() => !!window.__releaseMultiWrite), 'continued native write held after settling');
    // Activating a control above the viewport can scroll it into view. Establish
    // the actual follow position with the product while the writer stays held.
    const followingEntry = await followLatest(1);
    // The active file's cancel action is replaced on delivery. Read the independent
    // composer focus across settlement, alongside the separate row-focus checks.
    await input.press(1, pages[1].getByLabel('输入消息'));
    assert.equal((await reads[1](readPosition)).inputFocused, true);
    const historyBefore = await capture.remember(0, 'history', historyFile, firstText);
    const followingBefore = await capture.remember(1, 'following', original, firstText);
    await reads[1](() => window.__releaseMultiWrite());
    const headDelivery = await finish(1, head, selection);
    assert.equal(headDelivery.received.intentId, result.promotion.headReady.intentId);
    const nextReady = await ready(next, 'ready');
    assert.deepEqual(nextReady, { ...result.promotion.nextQueued, state: 'ready' });
    result.continuation = { nextReady, followingEntry, historyBefore, historyAfter: await capture.compare(0, historyBefore), followingBefore,
      followingAfter: await capture.compare(1, followingBefore), write: await reads[1](() => window.__multiWrite) };
    const nextButton = row(1, next.sourceId).getByRole('button', { name: '继续下载文件', exact: true });
    await input.reveal(1, nextButton);
    await capture.capture(1, 'queued-file-now-ready', nextButton);
    const nextDelivery = await finish(1, next, await start(1, next, '继续下载文件', activate));
    assert.equal(nextDelivery.received.intentId, nextReady.intentId);
    check(`${result.caseName}-original-ready-intents-keep-order-and-settle-at-both-reading-positions`);
  } finally { await reads[1](() => window.__releaseMultiWrite?.()); }

  for (const delivery of result.deliveries)
    delivery.native = await checkNativeDownload(result, items, delivery.registered.token, 'completed', delivery.to);
  result.finalFiles = await Promise.all(pages.map((_, index) => checkDiskDeliveries(result, index)));
  await input.collect();
  check(`${result.caseName}-four-native-downloads-match-original-physical-SHA`);
}
