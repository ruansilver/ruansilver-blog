import assert from 'node:assert/strict';
import path from 'node:path';
import { verifyConfirmedExit } from './transfer-exit-browser.mjs';
import { exitTransferRoom } from './transfer-room-controls.mjs';

export const fileActivitySourceModes = ['retry', 'closed', 'button-generation', 'button-new-mount', 'button-new-mount-failed'];

const read = page => page.evaluate(() => {
  const f = window.fileActivityFixture;
  return { ...f.observe(), sinks: f.sinks, prepare: f.prepareSnapshots.at(-1), click: f.productionClick,
    events: f.events.length, failures: f.failures, subscriptions: f.cleanupSubscriptions,
    wakeRequests: f.wakeRequests, wakeReleases: f.wakeReleases,
    protected: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })) };
});
const rowFor = async (page, id) => page.locator(await page.evaluate(id => `[data-message-id="${CSS.escape(id)}"]`, id));
const rowIdentity = row => row.evaluate(element => ({ id: element.dataset.messageId, phase: element.dataset.filePhase,
  transferId: element.dataset.transferId, time: element.querySelector('time')?.dateTime }));
async function phase(page, id, expected) {
  await page.waitForFunction(({ id, expected }) => [...document.querySelectorAll('[data-message-id]')]
    .find(row => row.dataset.messageId === id)?.dataset.filePhase === expected, { id, expected });
}
async function choose(row, name, keyboard = false) {
  const button = row.getByRole('button', { name, exact: true });
  await button.evaluate(button => button.addEventListener('click', event => {
    window.fileActivityFixture.productionClick = { action: button.dataset.action,
      trusted: event.isTrusted, active: navigator.userActivation.isActive };
  }, { once: true }));
  if (keyboard) await button.press('Enter'); else await button.click();
}
function prepared(state, identity, source, action) {
  assert.deepEqual(state.click, { action, trusted: true, active: true });
  assert.equal(state.prepare.messageId, identity.id);
  assert.equal(state.prepare.time, identity.time);
  assert.equal(state.prepare.phase, 'opening');
  assert.equal(state.prepare.transferId, undefined);
  assert.equal(state.prepare.protected, true);
  const request = state.prepare.activity.requests[0];
  assert.equal(request.state, 'preparing');
  assert.ok(request.intentId);
  assert.equal(request.request, undefined);
  assert.equal(request.transferId, undefined);
  assert.equal(state.prepare.activity.files.length, 0);
  assert.deepEqual(request.source, source);
  return request;
}
async function settled(source, receiver) {
  for (const page of [receiver, source]) await page.waitForFunction(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
}
async function capturePeer(receiver, transferId) {
  await receiver.evaluate(transferId => {
    const f = window.fileActivityFixture;
    f.oldPeerEvent = f.events.findLast(event => event.direction === 'receive' && event.transferId === transferId);
    f.oldPeerEmit = f.rtcFileEmitters.findLast(entry => entry.memberId === f.oldPeerEvent.memberId)?.emit;
  }, transferId);
  assert.equal(await receiver.evaluate(() => typeof window.fileActivityFixture.oldPeerEmit), 'function');
}
async function cancelHeld(source, receiver, row) {
  await receiver.waitForFunction(() => typeof window.fileActivityFixture.releaseWrite === 'function');
  const active = await read(receiver);
  const attempt = active.requests[0];
  assert.ok(attempt.intentId && attempt.request && attempt.transferId);
  assert.deepEqual(active.files[0].catalogRequest, attempt.request);
  await row.getByRole('button', { name: '取消接收', exact: true }).click();
  const pending = await read(receiver);
  assert.equal(pending.requests[0].cleanup, 'pending');
  assert.equal(pending.protected, true);
  assert.equal(pending.rows[0].file.actions.some(action => action.action === 'retry-file'), false);
  await receiver.evaluate(() => {
    const f = window.fileActivityFixture; f.holdWrite = false; f.releaseWrite(); delete f.releaseWrite;
  });
  await settled(source, receiver);
  const complete = await read(receiver);
  assert.equal(complete.requests.length + complete.files.length, 0);
  assert.equal(complete.receiver.at(-1).cleanup, 'complete');
  return { active, pending, complete, attempt };
}
async function delivered(source, receiver, row) {
  const identity = await rowIdentity(row);
  await phase(receiver, identity.id, 'delivered');
  await settled(source, receiver);
  const state = await read(receiver), sink = state.sinks.at(-1);
  assert.equal(sink.bytes, 32769);
  assert.equal(sink.wrongBytes, 0);
  assert.equal(sink.closes, 1);
  assert.equal(state.wakeRequests, state.wakeReleases);
  assert.equal(new Set(state.subscriptions).size, state.subscriptions.length);
  return state;
}
async function leaveAndRelease(source, receiver) {
  for (const page of [receiver, source]) {
    await exitTransferRoom(page);
    await page.waitForSelector('#transfer-app[data-screen=lobby]');
    await page.waitForFunction(() => window.__activityResources.usedBytes === 0);
  }
  return { source: await read(source), receiver: await read(receiver) };
}

// Separate from lifecycle/navigation cases because these scenarios distinguish
// a new local intent, a new directory sequence, and a replaced native peer.
export async function verifyFileSourceActivity({ source, receiver, mode, report, blocked, out, baselineReservedBytes, unselected }) {
  const identity = await rowIdentity(receiver.locator('[data-direction=receive]').last()), original = unselected.receiver[0];
  const row = await rowFor(receiver, identity.id);
  const evidence = { mode, identity, source: original.source };
  report.scenarios.push(evidence);

  if (mode === 'retry') {
    await choose(row, '接收文件');
    const first = await cancelHeld(source, receiver, row);
    prepared(first.active, identity, original.source, 'accept-file');
    assert.equal(first.complete.reservedBytes, baselineReservedBytes);
    await capturePeer(receiver, first.attempt.transferId);
    await receiver.evaluate(() => { window.fileActivityFixture.holdOpen = true; });
    await choose(row, '重试接收文件', true);
    await receiver.waitForFunction(() => typeof window.fileActivityFixture.releaseOpen === 'function'
      && window.fileActivityFixture.observe().requests[0]?.transferId);
    const second = await read(receiver), intent = prepared(second, identity, original.source, 'retry-file');
    assert.notEqual(intent.intentId, first.attempt.intentId);
    assert.notEqual(second.requests[0].request.requestId, first.attempt.request.requestId);
    assert.notEqual(second.requests[0].transferId, first.attempt.transferId);
    assert.deepEqual(second.requests[0].source, first.attempt.source);
    assert.equal(await row.evaluate(element => element === window.fileActivityFixture.selectedRow), true);
    assert.equal((await rowIdentity(row)).time, identity.time);
    // The original cleanup really succeeded before admitting this attempt.
    // Replay its already subscribed observer callbacks, not a native rejection.
    await receiver.evaluate(() => {
      const f = window.fileActivityFixture;
      f.cleanupObservers[0].rejected(new DOMException('Late observer only', 'SecurityError'));
      f.cleanupObservers[0].settled();
      f.oldPeerEmit({ ...f.oldPeerEvent, state: 'failed', errorName: 'QuotaExceededError' });
    });
    const afterLate = await read(receiver);
    assert.deepEqual(afterLate.requests, second.requests);
    assert.deepEqual(afterLate.files, second.files);
    assert.deepEqual(afterLate.rows, second.rows);
    assert.deepEqual(afterLate.failures, second.failures);
    assert.equal(afterLate.cleanupFailed, false);
    assert.equal(afterLate.reservedBytes, second.reservedBytes);
    assert.doesNotMatch(await row.textContent(), /清理失败|空间或存储/);
    await receiver.screenshot({ path: path.join(out, 'source-retry.png'), animations: 'disabled' });
    await receiver.evaluate(() => { window.fileActivityFixture.holdOpen = false; window.fileActivityFixture.releaseOpen(); });
    Object.assign(evidence, { first, second, afterLate, delivered: await delivered(source, receiver, row),
      scope: 'Same catalog identity; real cancellation and successful cleanup precede a trusted Enter retry. Replays captured UI cleanup callbacks and an old terminal event; no actual cleanup failure is bypassed.' });
    report.checks.push('same-source-retry-new-intent-request-transfer-stable-row-and-time-old-observers-isolated');
  } else if (mode === 'closed') {
    await choose(row, '接收文件');
    const first = await cancelHeld(source, receiver, row);
    await capturePeer(receiver, first.attempt.transferId);
    await row.getByRole('button', { name: '关闭文件', exact: true }).click();
    assert.equal(await (await rowFor(receiver, identity.id)).count(), 0);
    const frames = await source.evaluate(() => window.fileActivityFixture.sentFrames.filter(frame =>
      frame.type === 'file-source-add' || frame.type === 'file-offer'));
    assert.equal(frames.length, 2);
    const receivedBefore = await receiver.evaluate(() => window.fileActivityFixture.receivedFrames.length);
    await source.evaluate(frames => {
      for (const frame of frames) window.__mesh.pairs[0].fileChannel.send(JSON.stringify(frame));
    }, frames);
    await receiver.waitForFunction(count => window.fileActivityFixture.receivedFrames.length >= count + 2, receivedBefore);
    await receiver.evaluate(() => {
      const f = window.fileActivityFixture;
      f.oldPeerEmit({ ...f.oldPeerEvent, state: 'failed', errorName: 'QuotaExceededError' });
    });
    const replayed = await read(receiver);
    assert.equal(replayed.rows.length + replayed.incoming + replayed.receiver.length + replayed.requests.length + replayed.files.length, 0);
    assert.equal(replayed.protected, false);
    const sourceRow = source.locator('[data-direction=send]').last();
    await choose(sourceRow, '重新通知未完成的接收方');
    await receiver.waitForFunction(previous => window.fileActivityFixture.observe().receiver.some(record =>
      record.available && record.source.sourceSequence > previous), original.source.sourceSequence);
    const secondIdentity = await rowIdentity(receiver.locator('[data-direction=receive]').last());
    const secondRow = await rowFor(receiver, secondIdentity.id);
    const secondDirectory = await read(receiver);
    assert.notEqual(secondIdentity.id, identity.id);
    assert.equal(secondIdentity.phase, 'available');
    assert.equal(secondDirectory.protected, false);
    assert.equal(secondDirectory.sinks.length, first.complete.sinks.length);
    assert.equal(secondDirectory.receiver[0].source.sourceId, original.source.sourceId);
    assert.equal(secondDirectory.receiver[0].source.sourceGeneration, original.source.sourceGeneration);
    // Keep a real old history row while another explicit sender retry creates
    // the next directory. Closing it must not close the current source.
    await receiver.evaluate(() => { window.fileActivityFixture.holdWrite = true; });
    await choose(secondRow, '接收文件');
    const second = await cancelHeld(source, receiver, secondRow);
    await choose(sourceRow, '重新通知未完成的接收方');
    await receiver.waitForFunction(previous => window.fileActivityFixture.observe().receiver.some(record =>
      record.available && record.source.sourceSequence > previous), second.attempt.source.sourceSequence);
    const thirdRow = receiver.locator('[data-direction=receive]').last(), thirdIdentity = await rowIdentity(thirdRow);
    assert.notEqual(thirdIdentity.id, secondIdentity.id);
    await secondRow.getByRole('button', { name: '关闭文件', exact: true }).click();
    const currentRow = await rowFor(receiver, thirdIdentity.id);
    assert.deepEqual(await rowIdentity(currentRow), thirdIdentity);
    assert.equal(await (await rowFor(receiver, secondIdentity.id)).count(), 0);
    assert.equal(await currentRow.getByRole('button', { name: '接收文件', exact: true }).isEnabled(), true);
    await receiver.screenshot({ path: path.join(out, 'source-closed-new-sequence.png'), animations: 'disabled' });
    await choose(currentRow, '接收文件');
    Object.assign(evidence, { first, replayedFrames: frames, replayed, secondDirectory, second, thirdIdentity,
      delivered: await delivered(source, receiver, currentRow),
      scope: 'Old add/offer frames replayed over the real native channel after local closure. Explicit sender retries create new sourceSequence identities; closing an actual historical row leaves the new directory selectable.' });
    report.checks.push('closed-source-ignores-native-old-frames-new-sequence-appears-historical-close-isolated');
  } else if (mode === 'button-generation') {
    assert.equal(original.source.sourceId, 'a0000000-0000-4000-8000-000000000066');
    await receiver.evaluate(() => { window.fileActivityFixture.holdOpen = true; });
    await choose(row, '接收文件', true);
    await receiver.waitForFunction(() => window.fileActivityFixture.observe().requests[0]?.transferId);
    const opening = await read(receiver);
    prepared(opening, identity, original.source, 'accept-file');
    await capturePeer(receiver, opening.requests[0].transferId);
    assert.ok(await receiver.evaluate(generation => window.fileActivityFixture.fileHelloGenerations.some(item =>
      item.generation === generation), original.source.sourceGeneration));
    const dialogs = [];
    const acceptReload = async dialog => { dialogs.push(dialog.type()); await dialog.accept(); };
    source.on('dialog', acceptReload);
    try { await source.reload({ waitUntil: 'domcontentloaded' }); }
    finally { source.off('dialog', acceptReload); }
    await source.waitForSelector('#transfer-app[data-controller-ready=true][data-connection=connected]');
    await receiver.waitForFunction(previous => window.fileActivityFixture.fileHelloGenerations.some(item =>
      item.generation !== previous), original.source.sourceGeneration);
    assert.equal(await source.evaluate(() => window.__mesh.selfId), original.memberId);
    await phase(receiver, identity.id, 'cancelled');
    assert.equal(await blocked(receiver), true);
    await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'same-source-new-generation.bin',
      mimeType: 'application/octet-stream', buffer: Buffer.alloc(32769, 41) });
    await source.getByRole('button', { name: '发送', exact: true }).click();
    await receiver.waitForFunction(previous => window.fileActivityFixture.observe().receiver.some(record =>
      record.available && record.source.sourceGeneration !== previous), original.source.sourceGeneration);
    const replacement = await read(receiver), current = replacement.receiver.find(record => record.available);
    assert.equal(current.source.sourceId, original.source.sourceId);
    assert.notEqual(current.source.sourceGeneration, original.source.sourceGeneration);
    assert.equal(current.memberId, original.memberId);
    assert.equal(current.state, 'idle');
    assert.equal(replacement.sinks.length, 1);
    assert.equal(replacement.requests[0].cleanup, 'pending');
    const newRow = receiver.locator('[data-direction=receive]').last(), newIdentity = await rowIdentity(newRow);
    assert.notEqual(newIdentity.id, identity.id);
    assert.equal(await newRow.getByRole('button', { name: '接收文件', exact: true }).isEnabled(), true);
    await choose(newRow, '接收文件', true);
    const queued = evidence.queued = await read(receiver);
    const waiting = queued.receiver.find(record => record.available);
    assert.equal(waiting.state, 'queued'); assert.ok(waiting.intentId);
    assert.deepEqual(waiting.source, current.source);
    assert.equal(waiting.request, undefined); assert.equal(waiting.transferId, undefined);
    assert.equal(queued.sinks.length, 1);
    assert.equal(queued.events, replacement.events);
    assert.equal(queued.reservedBytes, replacement.reservedBytes);
    assert.equal(queued.requests[0].cleanup, 'pending');
    await receiver.screenshot({ path: path.join(out, 'source-generation-pending.png'), animations: 'disabled' });
    await receiver.evaluate(() => { window.fileActivityFixture.holdOpen = false; window.fileActivityFixture.releaseOpen(); });
    await phase(receiver, newIdentity.id, 'ready');
    await receiver.waitForFunction(() => window.fileActivityFixture.observe().files.length === 0);
    const beforeLate = await read(receiver);
    assert.equal(beforeLate.sinks[0].aborts, 1);
    assert.equal(beforeLate.requests.length, 1); assert.equal(beforeLate.files.length, 0);
    assert.equal(beforeLate.requests[0].state, 'ready');
    assert.equal(beforeLate.requests[0].intentId, waiting.intentId);
    assert.equal(beforeLate.requests[0].request, undefined); assert.equal(beforeLate.sinks.length, 1);
    assert.equal(beforeLate.protected, true);
    assert.equal(beforeLate.wakeRequests, beforeLate.wakeReleases);
    assert.equal(beforeLate.reservedBytes, baselineReservedBytes);
    await receiver.evaluate(() => {
      const f = window.fileActivityFixture;
      f.oldPeerEmit({ ...f.oldPeerEvent, state: 'failed', errorName: 'QuotaExceededError' });
    });
    assert.deepEqual(await read(receiver), beforeLate, 'Retired peer gate suppresses the old callback');
    await row.getByRole('button', { name: '关闭文件', exact: true }).click();
    assert.deepEqual(await rowIdentity(await rowFor(receiver, newIdentity.id)), { ...newIdentity, phase: 'ready' });
    await choose(await rowFor(receiver, newIdentity.id), '继续下载文件');
    Object.assign(evidence, { opening, dialogs, replacement, newIdentity, beforeLate,
      delivered: await delivered(source, receiver, await rowFor(receiver, newIdentity.id)),
      scope: 'Trusted selection with held prepare. Actual source reload keeps memberId and rotates hello/native owner. Fixed sourceId exists only in the observed build. The replacement queues without I/O, becomes ready only after real old cleanup and needs a new trusted click to start.' });
    assert.equal(evidence.delivered.receiver.find(record => record.available).intentId, waiting.intentId);
    report.checks.push('trusted-selection-native-generation-replacement-old-prepare-and-peer-callback-isolation');
  } else {
    await choose(row, '接收文件');
    const first = await delivered(source, receiver, row);
    prepared(first, identity, original.source, 'accept-file');
    const previous = first.receiver[0];
    await receiver.evaluate(() => { window.fileActivityFixture.holdWrite = true; });
    const sinkStartIndex = first.sinks.length;
    await choose(row, '再次下载文件', true);
    await receiver.waitForFunction(() => typeof window.fileActivityFixture.releaseWrite === 'function');
    const active = await read(receiver), preparation = prepared(active, identity, original.source, 'redownload-file');
    const attempt = active.requests[0];
    assert.notEqual(preparation.intentId, previous.intentId);
    assert.notEqual(attempt.request.requestId, previous.request.requestId);
    assert.notEqual(attempt.transferId, previous.transferId);
    assert.deepEqual(attempt.source, previous.source);
    assert.equal(await row.evaluate(element => element === window.fileActivityFixture.selectedRow), true);
    assert.equal((await rowIdentity(row)).time, identity.time);
    const timeline = await receiver.evaluate(intentId => {
      const f = window.fileActivityFixture, start = f.timeline.findIndex(event => event.intentId === intentId);
      return f.timeline.slice(start);
    }, attempt.intentId);
    // Keep the production synchronous transfer forwarding order. Its offered
    // callback publishes the owner before accept invokes the session factory.
    const offered = timeline.findIndex(event => event.type === 'receive' && event.transferId === attempt.transferId && event.state === 'offered');
    const ownerOffer = timeline.findIndex((event, i) => i > offered && event.type === 'request' && event.state === 'offered');
    const opening = timeline.findIndex((event, i) => i > ownerOffer && event.type === 'receive' && event.state === 'opening');
    assert.ok(offered >= 0 && ownerOffer > offered && opening > ownerOffer);
    await capturePeer(receiver, attempt.transferId);
    const failedCleanup = mode === 'button-new-mount-failed';
    await receiver.screenshot({ path: path.join(out, mode + '.png'), animations: 'disabled' });
    const navigation = await verifyConfirmedExit(receiver, { newRoom: true, sinkStartIndex,
      ...(failedCleanup ? { beforeConfirm: page => page.evaluate(() => { window.fileActivityFixture.failNextAbort = true; }) } : {}) });
    if (failedCleanup) await receiver.waitForFunction(() => window.fileActivityFixture.failures.some(error => error.name === 'SecurityError'));
    else await receiver.waitForFunction(() => window.__activityResources.usedBytes === 0);
    const beforeLate = await read(receiver);
    assert.equal(beforeLate.requests.length + beforeLate.files.length + beforeLate.receiver.length + beforeLate.incoming + beforeLate.rows.length, 0);
    assert.equal(beforeLate.protected, false);
    assert.equal(beforeLate.cleanupFailed, false);
    assert.equal(beforeLate.wakeRequests, beforeLate.wakeReleases);
    if (failedCleanup) assert.ok(beforeLate.reservedBytes > 0, 'Retired failed reservation is not released by a new room');
    else assert.equal(beforeLate.reservedBytes, 0);
    await receiver.evaluate(() => {
      const f = window.fileActivityFixture;
      f.oldPeerEmit({ ...f.oldPeerEvent, state: 'failed', errorName: 'QuotaExceededError' });
    });
    const afterLate = await read(receiver);
    assert.deepEqual(afterLate, beforeLate);
    assert.equal(await receiver.getByText('传输资源清理失败，请退出房间后重试', { exact: true }).count(), 0);
    assert.equal(await receiver.locator('#transfer-app').getAttribute('data-screen'), 'chat');
    await exitTransferRoom(receiver);
    await receiver.waitForSelector('#transfer-app[data-screen=lobby]');
    await exitTransferRoom(source);
    await source.waitForSelector('#transfer-app[data-screen=lobby]');
    await source.waitForFunction(() => window.__activityResources.usedBytes === 0);
    assert.equal((await read(receiver)).reservedBytes, beforeLate.reservedBytes);
    Object.assign(evidence, { first, active, timeline, navigation, failedCleanup, beforeLate, afterLate,
      afterExit: { source: await read(source), receiver: await read(receiver) },
      scope: 'Actual first transfer and trusted Enter redownload to a held writer, confirmed exit into a fresh room, then late I/O and captured retired-peer callback. Failed abort retains native budget and is not reported as successful cleanup.' });
    report.checks.push(failedCleanup ? 'trusted-redownload-failed-old-cleanup-retains-budget-without-new-room-pollution'
      : 'trusted-redownload-late-write-and-old-peer-do-not-pollute-new-room');
    return;
  }
  evidence.afterExit = await leaveAndRelease(source, receiver);
}
