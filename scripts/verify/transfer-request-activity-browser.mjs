import assert from 'node:assert/strict';
import path from 'node:path';
import { verifyRoomPanelPreservation, verifyDirectExit } from './transfer-exit-browser.mjs';
import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import { verifyReceiveStartNotices } from './transfer-receive-notices-browser.mjs';

export const requestActivityBasicModes = ['request-cancel', 'request-close', 'request-stop', 'request-remove',
  'request-timeout', 'request-failed', 'request-prepare-failed', 'request-handoff'];
export const requestActivityReplacementModes = ['request-replacement', 'request-generation', 'request-new-mount', 'request-new-mount-failed'];
export const requestActivityAsyncModes = ['request-old-accept', 'request-old-cleanup-success', 'request-old-cleanup-failed', 'request-start-failed'];
export const requestActivityModes = [...requestActivityBasicModes, ...requestActivityReplacementModes, ...requestActivityAsyncModes];

// Appended only to the controlled browser bundle, after the current owners exist.
// The accept wrapper keeps this and synchronous factory invocation. Only the
// old-accept case replaces the observation Promise, after native accept starts;
// the native result and actual cleanup are recorded separately.
export const requestActivityFixture = `
  fixture.receiver = receiver;
  fixture.rtc = rtc;
  fixture.sender = sender;
  if (fixture.mode.startsWith('request-')) {
    const accept = rtc.files.accept;
    rtc.files.accept = function(memberId, transferId, factory) {
      const observation = { memberId, transferId, factoryCalls: 0, beforeReturn: [], returned: false, nativeOutcome: 'pending' };
      fixture.accepts.push(observation);
      const operation = Reflect.apply(accept, this, [memberId, transferId, function(...args) {
        observation.factoryCalls++;
        observation.beforeReturn.push(!observation.returned);
        return Reflect.apply(factory, this, args);
      }]);
      observation.returned = true;
      void operation.then(() => { observation.nativeOutcome = 'complete'; }, error => { observation.nativeOutcome = error.name; });
      if (fixture.holdAcceptObservation) {
        fixture.holdAcceptObservation = false;
        return new Promise((_resolve, reject) => {
          fixture.rejectAcceptObservation = () => reject(new DOMException('Old accept observation only', 'NotAllowedError'));
        });
      }
      return operation;
    };
  }
`;

const read = page => page.evaluate(() => {
  const f = window.fileActivityFixture;
  return { ...f.observe(), sinks: f.sinks, prepares: f.prepareSnapshots, events: f.events,
    requestEvents: f.requestEvents, failures: f.failures, accepts: f.accepts,
    heldRequests: f.heldRequests.map(({ release, ...record }) => record),
    sentFrames: f.sentFrames, subscriptions: f.cleanupSubscriptions,
    wakeRequests: f.wakeRequests, wakeReleases: f.wakeReleases,
    notices: [...document.querySelectorAll('[data-notice-source]')].map(node => ({ source: node.dataset.noticeSource, text: node.textContent })),
    signalAborted: f.prepareSignal?.aborted,
    protected: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })) };
});
const rowFor = async (page, id) => page.locator(await page.evaluate(id => `[data-message-id="${CSS.escape(id)}"]`, id));
const phase = (page, id, expected) => page.waitForFunction(({ id, expected }) =>
  [...document.querySelectorAll('[data-message-id]')].find(row => row.dataset.messageId === id)?.dataset.filePhase === expected,
{ id, expected });
async function capture(page, row, out, name, evidence) {
  let visibleRow = null;
  const bounds = element => {
    const rect = element.getBoundingClientRect();
    const stream = document.querySelector('[data-message-stream]').getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, streamTop: stream.top, streamBottom: stream.bottom };
  };
  if (await row.count()) {
    // Use the product action so its stored reading position follows the latest
    // row. A bare scrollIntoView can be undone by a subsequent layout restore.
    const latest = page.locator('[data-action=latest]');
    if (await latest.isVisible()) await latest.click();
    await row.scrollIntoViewIfNeeded();
    visibleRow = await row.evaluate(bounds);
    assert.ok(visibleRow.top >= visibleRow.streamTop - 1 && visibleRow.bottom <= visibleRow.streamBottom + 1);
  }
  await page.screenshot({ path: path.join(out, name), animations: 'disabled' });
  const afterScreenshot = await row.count() ? await row.evaluate(bounds) : null;
  (evidence.screenshots ??= []).push({ name, visibleRow, afterScreenshot });
  if (afterScreenshot) assert.ok(afterScreenshot.top >= afterScreenshot.streamTop - 1
    && afterScreenshot.bottom <= afterScreenshot.streamBottom + 1, 'Screenshot lost its visible target row: ' + name);
}
async function released(source, receiver) {
  for (const page of [receiver, source]) await page.waitForFunction(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
}
async function leave(source, receiver, failed = false) {
  if (failed) await verifyDirectExit(receiver);
  else await exitTransferRoom(receiver);
  await receiver.waitForSelector('#transfer-app[data-screen=lobby]');
  await exitTransferRoom(source);
  await source.waitForSelector('#transfer-app[data-screen=lobby]');
  for (const page of [source, receiver]) await page.waitForFunction(() => window.__activityResources.usedBytes === 0);
  const result = { source: await read(source), receiver: await read(receiver) };
  for (const state of Object.values(result)) {
    assert.equal(state.requests.length + state.files.length + state.incoming + state.reservedBytes, 0);
    assert.equal(state.wakeRequests, state.wakeReleases);
    assert.equal(state.protected, false);
  }
  return result;
}

const retired = page => page.evaluate(() => {
  const old = window.fileActivityFixture.retiredRequest;
  return { records: old.owner.records(), activeCount: old.owner.activeCount, signalAborted: old.signal.aborted,
    cleanupOutcome: old.cleanupOutcome, disposalOutcome: old.disposalOutcome, sameOwner: old.owner === window.fileActivityFixture.receiver };
});
function sameCurrent(before, after) {
  for (const key of ['requests', 'files', 'receiver', 'rows', 'incoming', 'cleanupFailed', 'reservedBytes', 'protected', 'accepts', 'prepares'])
    assert.deepEqual(after[key], before[key], 'Late old request changed current ' + key);
}
async function observeOldCleanup(receiver, original, intent) {
  await receiver.waitForFunction(() => window.fileActivityFixture.retiredRequest.signal.aborted);
  await receiver.evaluate(({ memberId, intentId }) => {
    const old = window.fileActivityFixture.retiredRequest;
    old.cleanupOutcome = 'pending';
    old.owner.cancel(memberId, intentId).then(() => { old.cleanupOutcome = 'complete'; }, error => { old.cleanupOutcome = error.name; });
  }, { memberId: original.memberId, intentId: intent.intentId });
}
async function abortOldPreparation(receiver) {
  await receiver.evaluate(() => window.fileActivityFixture.retiredRequest.releaseOpen());
  await receiver.waitForFunction(() => window.fileActivityFixture.sinks[0].abortPending);
  await receiver.evaluate(() => {
    const f = window.fileActivityFixture;
    f.retiredRequest.releaseAbort = f.releaseAbort; f.retiredRequest.rejectAbort = f.rejectAbort;
  });
  const state = await read(receiver);
  assert.equal(state.sinks[0].aborts, 1);
  assert.equal(state.sinks[0].writes + state.sinks[0].closes + state.sinks[0].bytes, 0);
  assert.equal((await retired(receiver)).cleanupOutcome, 'pending');
  return state;
}
async function deliverReplacement(source, receiver, row, previous, evidence) {
  await source.evaluate(() => { window.fileActivityFixture.holdRequests = false; });
  await receiver.evaluate(() => { const f = window.fileActivityFixture; f.holdOpen = true; f.holdAbort = false; });
  const select = row.getByRole('button', { name: evidence.queued ? '继续下载文件' : '接收文件', exact: true });
  await select.evaluate(button => button.addEventListener('click', event => {
    window.fileActivityFixture.replacementGesture = { trusted: event.isTrusted, active: navigator.userActivation.isActive, detail: event.detail };
  }, { once: true }));
  await select.press('Enter');
  evidence.replacementGesture = await receiver.evaluate(() => window.fileActivityFixture.replacementGesture);
  assert.deepEqual(evidence.replacementGesture, { trusted: true, active: true, detail: 0 });
  await receiver.waitForFunction(() => window.fileActivityFixture.accepts.at(-1)?.returned);
  const selected = evidence.newSelection = await read(receiver), current = selected.requests[0];
  assert.equal(selected.prepares.length, 2);
  assert.equal(selected.accepts.length, 1, 'The unhanded old request never called accept');
  assert.equal(selected.accepts[0].factoryCalls, 1);
  assert.deepEqual(selected.accepts[0].beforeReturn, [true]);
  assert.notEqual(current.intentId, previous.intentId);
  if (evidence.queued) assert.equal(current.intentId, evidence.queued.intentId);
  assert.notEqual(current.request.requestId, previous.request.requestId);
  assert.ok(current.transferId);
  assert.deepEqual(selected.files[0].catalogRequest, current.request);
  // Replay the actual old request callback through its original native-peer
  // gate. No fabricated transfer or terminal event stands in for this request.
  await receiver.evaluate(() => {
    const old = window.fileActivityFixture.retiredRequest;
    old.emitter.emit(old.event);
  });
  evidence.afterOldRequestEvent = await read(receiver);
  sameCurrent(selected, evidence.afterOldRequestEvent);
  await receiver.evaluate(() => { const f = window.fileActivityFixture; f.holdOpen = false; f.releaseOpen(); });
  await phase(receiver, await row.getAttribute('data-message-id'), 'delivered');
  await released(source, receiver);
  const complete = evidence.delivered = await read(receiver);
  assert.equal(complete.sinks[1].bytes, 32769);
  assert.equal(complete.sinks[1].wrongBytes, 0);
  assert.equal(complete.sinks[1].closes, 1);
  assert.equal(complete.sinks[1].aborts, 1);
  assert.equal(complete.requests.length + complete.files.length, 0);
  assert.equal(complete.cleanupFailed, false);
}

async function verifyRequestReplacement({ source, receiver, row, original, identity, intent, request, mode, evidence, baselineReservedBytes, out }) {
  await receiver.evaluate(requestId => {
    const f = window.fileActivityFixture;
    const emitter = f.rtcRequestEmitters.find(entry => entry.events.some(event => event.request.requestId === requestId));
    f.retiredRequest = { owner: f.receiver, rtc: f.rtc, releaseOpen: f.releaseOpen, signal: f.prepareSignal,
      emitter, event: structuredClone(emitter.events.find(event => event.request.requestId === requestId && event.state === 'sent')) };
  }, request.requestId);
  const newMount = mode.startsWith('request-new-mount');
  let heldPage;
  if (newMount) {
    await row.getByRole('button', { name: '取消接收', exact: true }).tap();
    await observeOldCleanup(receiver, original, intent);
    evidence.beforeExit = await read(receiver);
    assert.equal(evidence.beforeExit.requests[0].cleanup, 'pending');
    assert.equal(evidence.beforeExit.sinks[0].aborts, 0);
    assert.equal(evidence.beforeExit.protected, true);
    await capture(receiver, row, out, mode + '-pending.png', evidence);
    // The common exit verifier releases preparation itself. Keep this one
    // unresolved across the real room transition, then inspect the old owner.
    await exitTransferRoom(receiver);
    await receiver.waitForSelector('#transfer-app[data-screen=lobby]');
    await receiver.waitForFunction(() => window.__activityResources.usedBytes === 0);
    await receiver.evaluate(() => {
      const old = window.fileActivityFixture.retiredRequest;
      old.disposalOutcome = 'pending';
      old.owner.dispose().then(() => { old.disposalOutcome = 'complete'; }, error => { old.disposalOutcome = error.name; });
    });
    await receiver.getByRole('button', { name: '创建房间', exact: true }).click();
    await receiver.waitForSelector('#transfer-app[data-screen=chat]');
    evidence.newMount = await read(receiver); evidence.retiredAtNewMount = await retired(receiver);
    assert.equal(evidence.retiredAtNewMount.sameOwner, false);
    assert.equal(evidence.retiredAtNewMount.cleanupOutcome, 'pending');
    assert.equal(evidence.retiredAtNewMount.disposalOutcome, 'pending');
    assert.equal(evidence.retiredAtNewMount.activeCount, 1);
    assert.equal(evidence.newMount.requests.length + evidence.newMount.files.length + evidence.newMount.rows.length, 0);
    assert.equal(evidence.newMount.protected, false);
    assert.equal(evidence.newMount.reservedBytes, 0, 'Zero native budget does not settle the unhanded sink');
    assert.equal(evidence.newMount.sinks[0].aborts, 0);
    const code = await readTransferRoomCode(receiver);
    await exitTransferRoom(source);
    await source.waitForSelector('#transfer-app[data-screen=lobby]');
    await source.getByLabel('房间码', { exact: true }).fill(code);
    await Promise.all([source, receiver].map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
    await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'new-room-request.bin',
      mimeType: 'application/octet-stream', buffer: Buffer.alloc(32769, 41) });
    await source.getByRole('button', { name: '发送', exact: true }).click();
  } else if (mode === 'request-generation') {
    // A same-origin helper retains the real old callback across source reload.
    // Without it a reload destroys that JS realm and a replay would be invented.
    const popup = source.waitForEvent('popup');
    await source.evaluate(() => {
      const archive = window.open('about:blank', 'retired-request-observation');
      archive.retiredFixture = window.fileActivityFixture;
    });
    heldPage = await popup;
    const dialogs = evidence.reloadDialogs = [];
    const accept = async dialog => { dialogs.push(dialog.type()); await dialog.accept(); };
    source.on('dialog', accept);
    try { await source.reload({ waitUntil: 'domcontentloaded' }); }
    finally { source.off('dialog', accept); }
    await source.waitForSelector('#transfer-app[data-controller-ready=true][data-connection=connected]');
    await receiver.waitForFunction(previous => window.fileActivityFixture.fileHelloGenerations.some(item => item.generation !== previous), original.source.sourceGeneration);
    assert.equal(await source.evaluate(() => window.__mesh.selfId), original.memberId);
    await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name: original.source.name,
      mimeType: 'application/octet-stream', buffer: Buffer.alloc(32769, 41) });
    await source.getByRole('button', { name: '发送', exact: true }).click();
  } else {
    const sourceRow = source.locator('[data-direction=send]').last();
    const before = evidence.senderBeforeReplacement = await read(source);
    assert.equal(before.sender[0].targets[0].content, 'idle');
    assert.equal(before.sender[0].targets[0].transferId, undefined);
    await sourceRow.getByRole('button', { name: '取消未完成的发送', exact: true }).click();
    await source.waitForFunction(() => window.fileActivityFixture.observe().sender[0].targets[0].closure === 'acknowledged');
    await sourceRow.getByRole('button', { name: '重新通知未完成的接收方', exact: true }).click();
  }
  await receiver.waitForFunction(previous => window.fileActivityFixture.observe().receiver.some(record => record.available
    && (record.source.sourceGeneration !== previous.sourceGeneration || record.source.sourceSequence !== previous.sourceSequence)), original.source);
  if (!newMount) await observeOldCleanup(receiver, original, intent);
  const replacement = evidence.replacement = await read(receiver);
  const current = replacement.receiver.find(record => record.available), newRow = receiver.locator('[data-direction=receive]').last();
  const newIdentity = evidence.newIdentity = await newRow.evaluate(element => ({ id: element.dataset.messageId, time: element.querySelector('time')?.dateTime }));
  assert.notEqual(newIdentity.id, identity.id);
  assert.equal(current.state, 'idle');
  assert.equal(replacement.prepares.length, 1);
  assert.equal(replacement.accepts.length + replacement.files.length, 0);
  assert.equal(replacement.reservedBytes, baselineReservedBytes);
  const testAdmission = () => receiver.evaluate(() => {
    const f = window.fileActivityFixture, current = f.receiver.records().find(record => record.available);
    return f.receiver.select(current.memberId, current.source);
  });
  if (!newMount) {
    assert.equal(current.memberId, original.memberId);
    assert.equal(current.source.sourceId, original.source.sourceId);
    if (mode === 'request-replacement') {
      assert.equal(current.source.sourceGeneration, original.source.sourceGeneration);
      assert.ok(current.source.sourceSequence > original.source.sourceSequence);
    } else assert.notEqual(current.source.sourceGeneration, original.source.sourceGeneration);
    assert.equal(replacement.requests[0].intentId, intent.intentId);
    assert.deepEqual(replacement.requests[0].request, request);
    assert.equal(replacement.requests[0].cleanup, 'pending');
    assert.equal(replacement.protected, true);
    assert.equal(await newRow.getByRole('button', { name: '接收文件', exact: true }).isEnabled(), true);
    await chooseRequest(newRow, '接收文件', true);
    const queued = evidence.queued = await testAdmission();
    assert.equal(queued.state, 'queued');
    assert.notEqual(queued.intentId, intent.intentId);
    assert.deepEqual(queued.source, current.source);
    assert.equal(queued.request, undefined); assert.equal(queued.transferId, undefined);
    const waiting = evidence.waiting = await read(receiver);
    assert.equal(waiting.prepares.length, 1);
    assert.equal(waiting.accepts.length + waiting.files.length, 0);
    assert.equal(waiting.reservedBytes, replacement.reservedBytes);
    assert.deepEqual(waiting.sentFrames.filter(frame => frame.type === 'file-source-request'),
      replacement.sentFrames.filter(frame => frame.type === 'file-source-request'));
  } else {
    assert.equal(replacement.protected, false);
    assert.equal(await newRow.getByRole('button', { name: '接收文件', exact: true }).isEnabled(), true);
  }
  await capture(receiver, newRow, out, mode + '-replacement.png', evidence);
  evidence.aborting = await abortOldPreparation(receiver);
  evidence.retiredAborting = await retired(receiver);
  const releaseHeld = () => (heldPage ?? source).evaluate(useArchive => {
    const f = useArchive ? window.retiredFixture : window.fileActivityFixture;
    return [f.heldRequests[0].release(), f.heldRequests[0].release()];
  }, Boolean(heldPage));
  evidence.oldRequestedRelease = await releaseHeld();
  assert.deepEqual(evidence.oldRequestedRelease, [mode === 'request-replacement', false]);
  assert.equal((await read(receiver)).accepts.length, 0);
  if (heldPage) await heldPage.close();
  if (!newMount) {
    assert.equal(evidence.aborting.protected, true);
    assert.equal(await newRow.getByRole('button', { name: '继续下载文件', exact: true }).count(), 0);
    evidence.abortQueuedAdmission = await testAdmission();
    assert.deepEqual(evidence.abortQueuedAdmission, evidence.queued);
    assert.equal((await read(receiver)).prepares.length, 1);
    await receiver.evaluate(() => window.fileActivityFixture.retiredRequest.releaseAbort());
    await receiver.waitForFunction(() => window.fileActivityFixture.retiredRequest.cleanupOutcome === 'complete');
    await phase(receiver, newIdentity.id, 'ready');
    evidence.oldComplete = await retired(receiver);
    assert.equal(evidence.oldComplete.activeCount, 0);
    assert.equal(evidence.oldComplete.records.length, 1);
    const ready = evidence.ready = await read(receiver);
    assert.equal(ready.requests.length, 1); assert.equal(ready.requests[0].state, 'ready');
    assert.equal(ready.requests[0].intentId, evidence.queued.intentId);
    assert.equal(ready.prepares.length, 1); assert.equal(ready.accepts.length + ready.files.length, 0);
    assert.equal(ready.protected, true); assert.equal(ready.reservedBytes, baselineReservedBytes);
    assert.equal(ready.wakeRequests, ready.wakeReleases);
    await row.getByRole('button', { name: '关闭文件', exact: true }).click();
    assert.equal(await row.count(), 0);
    assert.equal(await newRow.getAttribute('data-message-id'), newIdentity.id);
    assert.equal(await newRow.locator('time').getAttribute('datetime'), newIdentity.time);
  }
  await deliverReplacement(source, receiver, await rowFor(receiver, newIdentity.id), { intentId: intent.intentId, request }, evidence);
  if (newMount) {
    evidence.retiredWhileNewDelivered = await retired(receiver);
    assert.equal(evidence.retiredWhileNewDelivered.cleanupOutcome, 'pending');
    assert.equal(evidence.retiredWhileNewDelivered.disposalOutcome, 'pending');
    const beforeLate = evidence.beforeLateCleanup = await read(receiver);
    await receiver.evaluate(fail => {
      const old = window.fileActivityFixture.retiredRequest;
      if (fail) old.rejectAbort(); else old.releaseAbort();
    }, mode === 'request-new-mount-failed');
    await receiver.waitForFunction(() => window.fileActivityFixture.retiredRequest.disposalOutcome !== 'pending');
    evidence.retiredAfterCleanup = await retired(receiver);
    evidence.afterLateCleanup = await read(receiver);
    sameCurrent(beforeLate, evidence.afterLateCleanup);
    const failed = mode === 'request-new-mount-failed';
    assert.equal(evidence.retiredAfterCleanup.cleanupOutcome, failed ? 'SecurityError' : 'complete');
    assert.equal(evidence.retiredAfterCleanup.disposalOutcome, failed ? 'SecurityError' : 'complete');
    assert.equal(evidence.retiredAfterCleanup.activeCount, 0);
    assert.equal(evidence.retiredAfterCleanup.records.length, failed ? 1 : 0);
    if (failed) {
      assert.equal(evidence.retiredAfterCleanup.records[0].cleanup, 'failed');
      assert.equal(evidence.retiredAfterCleanup.records[0].errorName, 'SecurityError');
      assert.equal(evidence.afterLateCleanup.sinks[0].abortFailed, true);
    }
    assert.equal(await receiver.getByText('传输资源清理失败，请退出房间后重试', { exact: true }).count(), 0);
    evidence.failureBoundary = 'Old unhanded sink cleanup is observed through the captured receiver cancel/dispose promises and records before context close. A rejected abort remains failed even with zero old native payload budget; new room delivery does not discharge it.';
  }
  await capture(receiver, await rowFor(receiver, newIdentity.id), out, mode + '-delivered.png', evidence);
  evidence.afterExit = await leave(source, receiver);
  assert.equal(evidence.afterExit.receiver.sinks[0].aborts, 1);
}

async function chooseRequest(row, name, keyboard = false) {
  const button = row.getByRole('button', { name, exact: true });
  await button.evaluate(button => button.addEventListener('click', event => {
    window.fileActivityFixture.asyncGesture = { action: button.dataset.action, trusted: event.isTrusted, active: navigator.userActivation.isActive };
  }, { once: true }));
  if (keyboard) await button.press('Enter'); else await button.click();
}
async function stableRow(receiver, row, identity) {
  assert.equal(await row.evaluate(element => element === window.fileActivityFixture.selectedRow), true);
  assert.equal(await row.locator('time').getAttribute('datetime'), identity.time);
}
async function expandNotices(receiver) {
  const toggle = receiver.locator('[data-action=toggle-notices][aria-expanded=false]');
  if (await toggle.isVisible()) await toggle.click();
}
function synchronousAccept(state, count) {
  assert.equal(state.accepts.length, count);
  for (const observation of state.accepts) {
    assert.equal(observation.factoryCalls, 1);
    assert.deepEqual(observation.beforeReturn, [true]);
    assert.equal(observation.returned, true);
  }
}
async function verifyRequestStartFailure({ source, receiver, row, identity, evidence, out, baselineReservedBytes }) {
  evidence.startFailures = [];
  for (const [name, action] of [['接收文件', 'accept-file'], ['再次下载文件', 'redownload-file'], ['重试接收文件', 'retry-file']]) {
    if (action === 'retry-file') {
      await receiver.evaluate(() => { window.fileActivityFixture.rejectPrepare = true; });
      await chooseRequest(row, '再次下载文件');
      await phase(receiver, identity.id, 'failed');
      await released(source, receiver);
    }
    const entry = { action, before: await read(receiver) }; evidence.startFailures.push(entry);
    await receiver.evaluate(() => {
      const f = window.fileActivityFixture, owner = f.receiver, select = owner.select;
      f.restoreSelection = () => { owner.select = select; };
      f.failedStarts = [];
      owner.select = function(...args) {
        f.failedStarts.push({ memberId: args[0], source: structuredClone(args[1]), sameThis: this === owner });
        throw new DOMException('Injected before receiver.select', 'InvalidStateError');
      };
    });
    await chooseRequest(row, name, action !== 'accept-file');
    entry.gesture = await receiver.evaluate(() => window.fileActivityFixture.asyncGesture);
    assert.deepEqual(entry.gesture, { action, trusted: true, active: true });
    entry.after = await read(receiver);
    sameCurrent(entry.before, entry.after);
    for (const key of ['events', 'requestEvents', 'sinks', 'wakeRequests', 'wakeReleases'])
      assert.deepEqual(entry.after[key], entry.before[key], 'Synchronous start failure changed ' + key);
    // The preceding real prepare failure can still receive an already-sent
    // offer. Its native rejection is unrelated to this synchronous selection.
    assert.deepEqual(entry.after.sentFrames.slice(0, entry.before.sentFrames.length), entry.before.sentFrames);
    entry.lateNativeFrames = entry.after.sentFrames.slice(entry.before.sentFrames.length);
    const sourceEvents = (await read(source)).events;
    for (const frame of entry.lateNativeFrames) {
      assert.equal(action, 'retry-file');
      assert.equal(frame.type, 'file-reject'); assert.equal(frame.reason, 'declined');
      const offered = sourceEvents.find(event => event.direction === 'send' && event.transferId === frame.transferId);
      assert.equal(offered?.catalogRequest?.requestId, entry.before.receiver[0].request.requestId);
    }
    assert.equal(entry.after.failures.length, entry.before.failures.length + 1);
    assert.deepEqual(entry.after.failures.at(-1), { stage: 'receive-request', name: 'InvalidStateError' });
    entry.boundary = await receiver.evaluate(() => window.fileActivityFixture.failedStarts);
    assert.deepEqual(entry.boundary, [{ memberId: entry.before.receiver[0].memberId, source: entry.before.receiver[0].source, sameThis: true }]);
    assert.ok(entry.after.notices.some(notice => notice.text.includes('此次文件请求未能开始，请等待当前传输清理完成后重试')));
    await stableRow(receiver, row, identity);
    await expandNotices(receiver);
    await capture(receiver, row, out, 'request-start-failed-' + action + '.png', evidence);
    await receiver.evaluate(() => {
      window.fileActivityFixture.restoreSelection();
      window.fileActivityFixture.holdOpen = true;
    });
    await chooseRequest(row, name, true);
    entry.recoveryGesture = await receiver.evaluate(() => window.fileActivityFixture.asyncGesture);
    assert.deepEqual(entry.recoveryGesture, { action, trusted: true, active: true });
    entry.admitted = await read(receiver);
    assert.ok(['preparing', 'requesting', 'waiting', 'offered', 'opening'].includes(entry.admitted.receiver[0].state));
    assert.equal(entry.admitted.sinks.at(-1).bytes, 0);
    assert.equal(entry.admitted.notices.some(notice => notice.source === 'file-receive'), false,
      'The old start failure must clear when selection is admitted, before async preparation');
    await receiver.evaluate(() => { const f = window.fileActivityFixture; f.holdOpen = false; f.releaseOpen(); });
    await phase(receiver, identity.id, 'delivered');
    await released(source, receiver);
    entry.recovered = await read(receiver);
    const sink = entry.recovered.sinks.at(-1);
    assert.equal(entry.recovered.prepares.length, entry.before.prepares.length + 1);
    assert.equal(entry.recovered.reservedBytes, baselineReservedBytes);
    assert.equal(sink.bytes, 32769); assert.equal(sink.wrongBytes, 0); assert.equal(sink.closes, 1);
    synchronousAccept(entry.recovered, entry.before.accepts.length + 1);
    await stableRow(receiver, row, identity);
    entry.recoveryNotice = entry.recovered.notices;
  }
  await expandNotices(receiver);
  await capture(receiver, row, out, 'request-start-failed-recovered.png', evidence);
  assert.deepEqual(evidence.startFailures.map(entry => ({ action: entry.action,
    residual: entry.recoveryNotice.some(notice => notice.text.includes('此次文件请求未能开始')) })),
  ['accept-file', 'redownload-file', 'retry-file'].map(action => ({ action, residual: false })),
  'A successful new selection must release its previous synchronous start failure');
  await verifyReceiveStartNotices({ source, receiver, row, evidence, out });
  evidence.afterExit = await leave(source, receiver);
}
async function verifyRequestAsync({ source, receiver, row, identity, original, mode, evidence, baselineReservedBytes, out }) {
  evidence.scope = 'Real native accept/factory and cleanup. Old-accept replaces only its consumer observation; old-cleanup replays only captured controller observers after native and receiver cleanup succeeded. Native abort failure is a separate retained responsibility.';
  if (mode === 'request-start-failed') {
    await verifyRequestStartFailure({ source, receiver, row, identity, evidence, out, baselineReservedBytes });
    return;
  }
  await receiver.evaluate(mode => {
    const f = window.fileActivityFixture;
    f.holdAbort = true; f.holdAcceptObservation = mode === 'request-old-accept';
  }, mode);
  await chooseRequest(row, '接收文件');
  await phase(receiver, identity.id, 'delivered');
  await receiver.waitForFunction(() => window.fileActivityFixture.sinks[0].abortPending);
  await receiver.evaluate(() => {
    const f = window.fileActivityFixture, old = f.receiver.records()[0];
    f.oldNativeCleanup = 'pending';
    f.receiver.cancel(old.memberId, old.intentId).then(() => { f.oldNativeCleanup = 'complete'; }, error => { f.oldNativeCleanup = error.name; });
  });
  const pending = evidence.oldCleanupPending = await read(receiver);
  synchronousAccept(pending, 1);
  assert.equal(pending.accepts[0].nativeOutcome, 'complete');
  assert.equal(pending.receiver[0].cleanup, 'pending');
  assert.equal(pending.sinks[0].aborts, 1); assert.equal(pending.sinks[0].closes, 1);
  assert.equal(pending.sinks[0].bytes, 32769); assert.equal(pending.sinks[0].wrongBytes, 0);
  assert.equal(pending.subscriptions.length, 1);
  assert.equal(pending.protected, true);
  assert.ok(pending.reservedBytes > baselineReservedBytes);
  assert.equal(await row.getByRole('button', { name: '再次下载文件', exact: true }).count(), 0);
  await receiver.evaluate(() => { const f = window.fileActivityFixture; f.holdAbort = false; f.releaseAbort(); });
  await released(source, receiver);
  await receiver.waitForFunction(() => {
    const f = window.fileActivityFixture;
    return f.oldNativeCleanup === 'complete' && f.cleanupObservers[0].nativeOutcome === 'complete' && f.receiver.activeCount === 0;
  });
  const complete = evidence.oldActualCleanupComplete = await read(receiver);
  assert.equal(complete.receiver[0].cleanup, 'complete');
  assert.equal(complete.reservedBytes, baselineReservedBytes);
  assert.equal(complete.requests.length + complete.files.length, 0);
  await receiver.evaluate(() => { window.fileActivityFixture.holdOpen = true; });
  await chooseRequest(row, '再次下载文件', true);
  await receiver.waitForFunction(() => window.fileActivityFixture.accepts[1]?.returned);
  const active = evidence.newActive = await read(receiver), current = active.receiver[0], old = complete.receiver[0];
  synchronousAccept(active, 2);
  assert.equal(active.prepares.length, 2);
  assert.equal(current.state, 'opening');
  assert.deepEqual(current.source, original.source);
  assert.notEqual(current.intentId, old.intentId);
  assert.notEqual(current.request.requestId, old.request.requestId);
  assert.ok(current.request.requestSequence > old.request.requestSequence);
  assert.notEqual(current.transferId, old.transferId);
  assert.equal(current.cleanup, 'none');
  assert.equal(active.requests.length, 1); assert.equal(active.files.length, 1);
  assert.equal(active.protected, true);
  assert.equal(active.subscriptions.length, 1);
  await receiver.evaluate(async mode => {
    const f = window.fileActivityFixture;
    if (mode === 'request-old-accept') f.rejectAcceptObservation();
    else if (mode === 'request-old-cleanup-success') f.cleanupObservers[0].settled();
    else f.cleanupObservers[0].rejected(new DOMException('Old controller observation only', 'SecurityError'));
    // Drain the injected Promise observation, without delaying native cleanup.
    await Promise.resolve(); await Promise.resolve();
  }, mode);
  const after = evidence.afterOldObservation = await read(receiver);
  sameCurrent(active, after);
  for (const key of ['notices', 'failures', 'requestEvents', 'events', 'subscriptions', 'wakeRequests', 'wakeReleases'])
    assert.deepEqual(after[key], active[key], 'Old observation changed ' + key);
  await stableRow(receiver, row, identity);
  await capture(receiver, row, out, mode + '-new-active.png', evidence);
  await receiver.evaluate(mode => {
    const f = window.fileActivityFixture;
    f.holdAbort = mode === 'request-old-cleanup-failed'; f.holdOpen = false; f.releaseOpen();
  }, mode);
  await phase(receiver, identity.id, 'delivered');
  if (mode === 'request-old-cleanup-failed') {
    await receiver.waitForFunction(() => window.fileActivityFixture.sinks[1].abortPending);
    evidence.actualNativePending = await read(receiver);
    await receiver.evaluate(() => {
      const f = window.fileActivityFixture, current = f.receiver.records()[0];
      f.nativeFailureCleanup = 'pending';
      f.receiver.cancel(current.memberId, current.intentId).then(() => { f.nativeFailureCleanup = 'complete'; }, error => { f.nativeFailureCleanup = error.name; });
      f.rejectAbort();
    });
    await receiver.waitForFunction(() => {
      const f = window.fileActivityFixture;
      return f.nativeFailureCleanup === 'SecurityError' && f.receiver.records()[0].cleanup === 'failed';
    });
    const failure = evidence.actualNativeFailure = await read(receiver);
    assert.equal(failure.cleanupFailed, true); assert.equal(failure.protected, true);
    assert.equal(failure.receiver[0].intentId, current.intentId);
    assert.equal(failure.receiver[0].errorName, 'SecurityError');
    assert.equal(failure.sinks[1].abortFailed, true); assert.equal(failure.sinks[1].aborts, 1);
    assert.equal(failure.subscriptions.length, 2);
    assert.ok(failure.reservedBytes > baselineReservedBytes);
    assert.equal(failure.receiver[0].channelReason, 'channel-unavailable');
    assert.equal(failure.reservedBytes, evidence.actualNativePending.reservedBytes - baselineReservedBytes,
      'Native cleanup failure already stopped the session and released its control budget');
    assert.ok(failure.failures.some(error => error.stage === 'file-cleanup' && error.name === 'SecurityError'));
    evidence.nativeFailureHint = await row.locator('[data-file-hint]').textContent();
    assert.equal(evidence.nativeFailureHint.split('传输资源清理失败，请退出房间后重试').length - 1, 1);
    await receiver.getByRole('status', { name: '错误，传输资源清理失败，请退出房间后重试', exact: true }).waitFor();
    evidence.admission = await receiver.evaluate(() => {
      const f = window.fileActivityFixture, current = f.receiver.records()[0];
      try { f.receiver.select(current.memberId, current.source); return 'admitted'; } catch (error) { return error.name; }
    });
    assert.equal(evidence.admission, 'InvalidStateError');
    const sealed = await read(receiver); sameCurrent(failure, sealed);
    await capture(receiver, row, out, mode + '-native-failed.png', evidence);
    await verifyDirectExit(receiver);
    await receiver.waitForSelector('#transfer-app[data-screen=lobby]');
    evidence.failedDisposal = await receiver.evaluate(async () => {
      const f = window.fileActivityFixture;
      try { await f.receiver.dispose(); return { outcome: 'complete' }; }
      catch (error) { return { outcome: error.name, records: f.receiver.records(), activeCount: f.receiver.activeCount }; }
    });
    assert.equal(evidence.failedDisposal.outcome, 'SecurityError');
    assert.equal(evidence.failedDisposal.records[0].cleanup, 'failed');
    assert.equal(evidence.failedDisposal.activeCount, 0);
    await exitTransferRoom(source);
    await source.waitForSelector('#transfer-app[data-screen=lobby]');
    await source.waitForFunction(() => window.__activityResources.usedBytes === 0);
    evidence.afterExit = { source: await read(source), receiver: await read(receiver) };
    assert.equal(evidence.afterExit.receiver.reservedBytes, failure.reservedBytes);
    assert.ok(evidence.afterExit.receiver.reservedBytes > 0, 'Retired native failure must retain its payload reservation');
    assert.equal(evidence.afterExit.receiver.protected, false, 'Retired room UI has ended, but its failed native owner remains above');
    evidence.failureBoundary = 'Old observer-only rejection left the new attempt intact. Its later actual native abort rejection sealed selection and retained records, rejected cancel/dispose and payload budget before context close.';
    return;
  }
  await released(source, receiver);
  const delivered = evidence.newDelivered = await read(receiver);
  assert.equal(delivered.receiver[0].cleanup, 'complete');
  assert.equal(delivered.sinks[1].bytes, 32769); assert.equal(delivered.sinks[1].wrongBytes, 0);
  assert.equal(delivered.sinks[1].closes, 1); assert.equal(delivered.sinks[1].aborts, 1);
  assert.equal(delivered.subscriptions.length, 2); assert.equal(new Set(delivered.subscriptions).size, 2);
  assert.equal(delivered.reservedBytes, baselineReservedBytes);
  await capture(receiver, row, out, mode + '-delivered.png', evidence);
  evidence.afterExit = await leave(source, receiver);
}

export async function verifyRequestActivity({ source, receiver, mode, report, blocked, out, baselineReservedBytes, unselected }) {
  assert.ok(requestActivityModes.includes(mode), 'Unknown request activity mode: ' + mode);
  const original = unselected.receiver[0];
  const identity = await receiver.locator('[data-direction=receive]').evaluate(row => ({ id: row.dataset.messageId,
    time: row.querySelector('time')?.dateTime }));
  const row = await rowFor(receiver, identity.id);
  const evidence = { mode, identity, original,
    scope: 'Real v5 page/controller/receiver/sender/local room/native RTC; trusted selection. Only source requested callback, sink prepare/abort and Wake Lock are controlled. No clock replacement or production SW disk assertion.' };
  report.scenarios.push(evidence);
  if (requestActivityAsyncModes.includes(mode)) {
    await verifyRequestAsync({ source, receiver, row, identity, original, mode, evidence, baselineReservedBytes, out });
    report.checks.push(mode + '-current-selection-isolated-from-old-observations-and-start-failure');
    return;
  }
  await source.evaluate(() => { window.fileActivityFixture.holdRequests = true; });
  await receiver.evaluate(mode => {
    const f = window.fileActivityFixture;
    f.holdOpen = mode !== 'request-prepare-failed'; f.holdAbort = true;
    f.rejectPrepare = mode === 'request-prepare-failed';
  }, mode);
  await row.getByRole('button', { name: '接收文件', exact: true }).click();
  await source.waitForFunction(() => window.fileActivityFixture.heldRequests.length === 1);
  const prepared = evidence.prepared = await read(receiver);
  const preparing = prepared.prepares[0];
  assert.deepEqual(await receiver.evaluate(() => window.fileActivityFixture.selectionGesture), { trusted: true, active: true });
  assert.equal(preparing.messageId, identity.id);
  assert.equal(preparing.time, identity.time);
  assert.equal(preparing.phase, 'opening');
  assert.equal(preparing.protected, true);
  assert.equal(preparing.activity.requests.length, 1);
  const intent = preparing.activity.requests[0];
  assert.equal(intent.state, 'preparing');
  assert.ok(intent.intentId);
  assert.deepEqual(intent.source, original.source);
  assert.equal(intent.request, undefined);
  assert.equal(intent.transferId, undefined);
  assert.equal(preparing.activity.files.length, 0);
  assert.equal(prepared.accepts.length + prepared.files.length, 0);
  assert.equal(prepared.reservedBytes, baselineReservedBytes);
  const held = evidence.held = (await read(source)).heldRequests[0];
  assert.equal(held.request.version, 5);
  assert.equal(held.request.type, 'file-source-request');
  for (const field of ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType'])
    assert.equal(held.request[field], original.source[field]);
  const request = held.request;
  assert.ok(request.requestId && request.requestGeneration && request.requestSequence > 0);
  const sent = prepared.sentFrames.find(frame => frame.type === 'file-source-request');
  assert.deepEqual(sent, request);
  assert.equal(prepared.requestEvents.filter(event => event.state === 'preparing').length, 1);
  if (mode !== 'request-prepare-failed') {
    assert.equal(prepared.requests.length, 1);
    assert.equal(prepared.requests[0].intentId, intent.intentId);
    assert.equal(prepared.requests[0].state, 'waiting');
    assert.deepEqual(prepared.requests[0].request, request);
    assert.equal(prepared.requests[0].transferId, undefined);
    assert.equal(prepared.rows[0].file.requestId, request.requestId);
    assert.equal(prepared.rows[0].file.requestSequence, request.requestSequence);
    assert.equal(prepared.rows[0].file.requestGeneration, request.requestGeneration);
    assert.equal(prepared.rows[0].file.intentId, intent.intentId);
    assert.equal(await blocked(receiver), true);
    evidence.panelPreservation = await verifyRoomPanelPreservation(receiver);
  }

  if (requestActivityReplacementModes.includes(mode)) {
    await verifyRequestReplacement({ source, receiver, row, original, identity, intent, request, mode, evidence, baselineReservedBytes, out });
    report.checks.push(mode + '-unhanded-request-old-owner-cleanup-and-new-selection-isolation');
    return;
  }
  if (mode === 'request-handoff') {
    const resumes = await source.evaluate(() => {
      const f = window.fileActivityFixture; f.holdRequests = false;
      return [f.heldRequests[0].release(), f.heldRequests[0].release()];
    });
    assert.deepEqual(resumes, [true, false]);
    await receiver.waitForFunction(() => window.fileActivityFixture.accepts[0]?.returned);
    const opening = evidence.opening = await read(receiver);
    assert.equal(opening.accepts.length, 1);
    assert.equal(opening.accepts[0].factoryCalls, 1);
    assert.deepEqual(opening.accepts[0].beforeReturn, [true]);
    assert.equal(opening.requests[0].state, 'opening');
    assert.equal(opening.requests[0].intentId, intent.intentId);
    assert.deepEqual(opening.requests[0].request, request);
    assert.deepEqual(opening.files[0].catalogRequest, request);
    assert.equal(opening.requests[0].transferId, opening.accepts[0].transferId);
    assert.equal(opening.protected, true);
    await receiver.evaluate(() => { const f = window.fileActivityFixture; f.holdOpen = false; f.releaseOpen(); });
    await phase(receiver, identity.id, 'delivered');
    await receiver.waitForFunction(() => window.fileActivityFixture.sinks[0].abortPending);
    const pending = evidence.pending = await read(receiver);
    assert.equal(pending.requests[0].state, 'delivered');
    assert.equal(pending.requests[0].cleanup, 'pending');
    assert.equal(pending.rows[0].file.phase, 'delivered');
    assert.equal(pending.rows[0].file.cleanup, 'pending');
    assert.equal(pending.protected, true);
    assert.equal(pending.sinks[0].closes, 1);
    assert.equal(pending.sinks[0].bytes, 32769);
    assert.equal(pending.sinks[0].wrongBytes, 0);
    assert.equal(pending.sinks[0].aborts, 1);
    assert.equal(pending.subscriptions.length, 1);
    assert.ok(pending.reservedBytes > baselineReservedBytes, 'Native handoff retains its reservation until abort settles');
    await capture(receiver, row, out, mode + '-pending.png', evidence);
    await receiver.evaluate(() => { const f = window.fileActivityFixture; f.holdAbort = false; f.releaseAbort(); });
  } else if (mode === 'request-prepare-failed') {
    await phase(receiver, identity.id, 'failed');
    await released(source, receiver);
    const failed = evidence.prepareFailed = await read(receiver);
    assert.equal(failed.receiver[0].failureStage, 'download-prepare');
    assert.equal(failed.receiver[0].errorStage, 'receive-prepare');
    assert.equal(failed.receiver[0].errorName, 'NotAllowedError');
    assert.equal(failed.receiver[0].cleanup, 'complete');
    assert.equal(failed.receiver[0].available, true);
    assert.ok(failed.failures.some(error => error.stage === 'receive-prepare' && error.name === 'NotAllowedError'));
    assert.equal(failed.sinks[0].aborts + failed.sinks[0].closes + failed.sinks[0].bytes + failed.accepts.length, 0);
    assert.equal(failed.reservedBytes, baselineReservedBytes);
    assert.equal(failed.requests.length + failed.files.length, 0);
    assert.match(await row.locator('[data-file-hint]').textContent(), /下载许可|下载设置/);
    await capture(receiver, row, out, mode + '.png', evidence);
    await source.evaluate(() => { window.fileActivityFixture.holdRequests = false; });
    await receiver.evaluate(() => { const f = window.fileActivityFixture; f.holdOpen = false; f.holdAbort = false; });
    await row.getByRole('button', { name: '重试接收文件', exact: true }).press('Enter');
    await phase(receiver, identity.id, 'delivered');
    await released(source, receiver);
    const recovered = evidence.recovered = await read(receiver);
    assert.equal(recovered.prepares.length, 2);
    assert.notEqual(recovered.receiver[0].intentId, intent.intentId);
    assert.notEqual(recovered.receiver[0].request.requestId, request.requestId);
    assert.equal(recovered.sinks[1].bytes, 32769);
    assert.equal(recovered.sinks[1].wrongBytes, 0);
    assert.equal(recovered.sinks[1].closes, 1);
    assert.equal(recovered.accepts[0].factoryCalls, 1);
    assert.deepEqual(recovered.accepts[0].beforeReturn, [true]);
  } else {
    if (mode === 'request-timeout') {
      await receiver.waitForFunction(() => window.fileActivityFixture.requestEvents.some(event => event.errorName === 'TimeoutError'));
      const timedOut = evidence.timedOut = await read(receiver);
      assert.equal(timedOut.requests[0].failureStage, 'source-wait');
      assert.equal(timedOut.requests[0].state, 'failed');
      assert.equal(timedOut.requests[0].errorName, 'TimeoutError');
      // Measure from the actual sent request callback, not Playwright command duration.
      evidence.timeoutElapsedMs = await receiver.evaluate(() => {
        const f = window.fileActivityFixture;
        const waiting = f.timeline.find(event => event.type === 'request' && event.state === 'waiting');
        const failed = f.timeline.find(event => event.type === 'request' && event.errorName === 'TimeoutError');
        return failed.observedAtMs - waiting.observedAtMs;
      });
      assert.ok(evidence.timeoutElapsedMs >= 14900 && evidence.timeoutElapsedMs < 20000, String(evidence.timeoutElapsedMs));
      assert.match(await row.locator('[data-file-hint]').textContent(), /等待原发送者响应超时，请重试接收/);
    } else if (mode === 'request-stop') {
      await receiver.evaluate(() => window.__mesh.pairs[0].fileChannel.close());
      await receiver.waitForFunction(() => window.fileActivityFixture.prepareSignal.aborted);
    } else if (mode === 'request-remove') {
      await receiver.evaluate(() => {
        const f = window.fileActivityFixture, current = f.receiver.records()[0];
        f.removal = f.receiver.removeMember(current.memberId);
        void f.removal.then(() => { f.removalSettled = true; }, error => { f.removalError = error.name; });
      });
    } else {
      const cancel = row.getByRole('button', { name: '取消接收', exact: true });
      await cancel.evaluate(button => {
        const f = window.fileActivityFixture;
        f.cancelTarget = button;
        f.cancelInputEvents = [];
        const kinds = ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'click'];
        for (const kind of kinds) document.addEventListener(kind, event => {
          const rect = button.getBoundingClientRect();
          f.cancelInputEvents.push({ kind, action: event.target.closest?.('[data-action]')?.dataset.action,
            target: event.target.tagName, trusted: event.isTrusted, connected: button.isConnected,
            rect: rect.toJSON(), x: event.clientX, y: event.clientY });
        }, { once: true, capture: true });
        button.addEventListener('click', event => {
          f.cancelGesture = { trusted: event.isTrusted, detail: event.detail, pointerType: event.pointerType };
        }, { once: true });
      });
      if (mode === 'request-close') await cancel.press('Enter'); else await cancel.tap();
      // touchEnd acknowledges input dispatch before Chrome necessarily emits
      // its compatibility click. Observe that actual click before its fields.
      await receiver.waitForFunction(() => !!window.fileActivityFixture.cancelGesture);
      evidence.cancelInputEvents = await receiver.evaluate(() => window.fileActivityFixture.cancelInputEvents);
      const gesture = evidence.cancelGesture = await receiver.evaluate(() => window.fileActivityFixture.cancelGesture);
      assert.equal(gesture.trusted, true);
      if (mode === 'request-close') assert.equal(gesture.detail, 0); else assert.equal(gesture.pointerType, 'touch');
    }
    await receiver.waitForFunction(() => window.fileActivityFixture.prepareSignal.aborted);
    await receiver.waitForFunction(() => window.fileActivityFixture.wakeRequests === window.fileActivityFixture.wakeReleases);
    const pending = evidence.pending = await read(receiver);
    assert.equal(pending.requests.length, 1);
    assert.equal(pending.requests[0].intentId, intent.intentId);
    assert.deepEqual(pending.requests[0].request, request);
    assert.equal(pending.requests[0].cleanup, 'pending');
    assert.equal(pending.files.length + pending.accepts.length + pending.subscriptions.length, 0);
    assert.equal(pending.reservedBytes, mode === 'request-stop' ? 0 : baselineReservedBytes);
    assert.equal(pending.protected, true);
    assert.equal(pending.sinks[0].aborts, 0, 'Unresolved preparation is still owned and cannot be aborted yet');
    if (mode === 'request-close') {
      await row.getByRole('button', { name: '关闭文件', exact: true }).click();
      assert.equal(await row.count(), 0);
      const hidden = evidence.hidden = await read(receiver);
      assert.equal(hidden.incoming, 0);
      assert.equal(hidden.requests[0].cleanup, 'pending');
      assert.equal(hidden.protected, true);
    }
    await receiver.evaluate(() => { const f = window.fileActivityFixture; f.holdOpen = false; f.releaseOpen(); });
    await receiver.waitForFunction(() => window.fileActivityFixture.sinks[0].abortPending);
    const aborting = evidence.aborting = await read(receiver);
    assert.equal(aborting.sinks[0].aborts, 1);
    assert.equal(aborting.sinks[0].writes + aborting.sinks[0].closes, 0);
    assert.equal(aborting.protected, true);
    if (mode === 'request-remove') assert.equal(await receiver.evaluate(() => Boolean(window.fileActivityFixture.removalSettled)), false);
    await capture(receiver, row, out, mode + '-pending.png', evidence);
    await receiver.evaluate(mode => {
      const f = window.fileActivityFixture; f.holdAbort = false;
      if (mode === 'request-failed') f.rejectAbort(); else f.releaseAbort();
    }, mode);
    if (mode === 'request-failed') {
      await receiver.waitForFunction(() => window.fileActivityFixture.observe().requests[0]?.cleanup === 'failed');
      const failed = evidence.failed = await read(receiver);
      assert.equal(failed.cleanupFailed, true);
      assert.equal(failed.protected, true);
      assert.equal(failed.receiver[0].cleanup, 'failed');
      assert.equal(failed.receiver[0].errorName, 'SecurityError');
      assert.equal(failed.files.length + failed.accepts.length, 0);
      assert.equal(failed.reservedBytes, baselineReservedBytes, 'Unhanded sink owns the failure; no native payload reservation was created');
      assert.ok(failed.failures.some(error => error.stage === 'file-cleanup' && error.name === 'SecurityError'));
      evidence.failureHint = await row.locator('[data-file-hint]').textContent();
      assert.equal(evidence.failureHint, '传输资源清理失败，请退出房间后重试');
      await receiver.getByRole('status', { name: '错误，传输资源清理失败，请退出房间后重试', exact: true }).waitFor();
      const admission = await receiver.evaluate(() => {
        const f = window.fileActivityFixture, current = f.receiver.records()[0];
        try { f.receiver.select(current.memberId, current.source); return 'admitted'; } catch (error) { return error.name; }
      });
      assert.equal(admission, 'InvalidStateError');
      const sealed = await read(receiver);
      assert.equal(sealed.prepares.length, 1);
      assert.deepEqual(sealed.requests, failed.requests);
      assert.equal(sealed.sinks[0].aborts, 1);
      await capture(receiver, row, out, mode + '-failed.png', evidence);
      await row.getByRole('button', { name: '关闭文件', exact: true }).click();
      assert.equal(await row.count(), 0);
      const hidden = evidence.hiddenAfterFailure = await read(receiver);
      assert.equal(hidden.incoming, 0);
      assert.equal(hidden.requests[0].cleanup, 'failed');
      assert.equal(hidden.protected, true);
      assert.equal(hidden.reservedBytes, failed.reservedBytes);
      evidence.afterExit = await leave(source, receiver, true);
      assert.equal(evidence.afterExit.receiver.sinks[0].abortFailed, true);
      evidence.failureBoundary = 'Exit clears the retired UI; the unhanded sink still records its rejected abort. Zero native bytes means no payload owner was allocated, not that this cleanup succeeded.';
      report.checks.push(mode + '-unhanded-abort-failure-seals-selection-and-retains-protection');
      return;
    }
  }
  await released(source, receiver);
  if (mode === 'request-remove') await receiver.waitForFunction(() => window.fileActivityFixture.removalSettled);
  const complete = evidence.complete = await read(receiver);
  assert.equal(complete.requests.length + complete.files.length, 0);
  assert.equal(complete.cleanupFailed, false);
  assert.equal(complete.reservedBytes, mode === 'request-stop' ? 0 : baselineReservedBytes);
  assert.equal(complete.wakeRequests, complete.wakeReleases);
  assert.equal(complete.sinks[0].aborts, mode === 'request-prepare-failed' ? 0 : 1);
  if (mode !== 'request-prepare-failed') assert.equal(complete.failures.length, 0);
  else assert.ok(complete.failures.every(error => error.stage === 'receive-prepare' && error.name === 'NotAllowedError'));
  if (mode === 'request-close' || mode === 'request-remove' || mode === 'request-stop') assert.equal(complete.receiver.length, 0);
  else assert.equal(complete.receiver[0].cleanup, 'complete');
  if (mode !== 'request-close') {
    assert.equal(await row.evaluate(element => element === window.fileActivityFixture.selectedRow), true);
    assert.equal(await row.locator('time').getAttribute('datetime'), identity.time);
  }
  evidence.afterExit = await leave(source, receiver);
  report.checks.push(mode + '-v5-request-preparation-cleanup-and-native-accounting');
}
