import assert from 'node:assert/strict';
import path from 'node:path';
import { verifyExitCancellation, verifyConfirmedExit } from './transfer-exit-browser.mjs';
import { exitTransferRoom } from './transfer-room-controls.mjs';

export const requestActivityBasicModes = ['request-cancel', 'request-close', 'request-stop', 'request-remove',
  'request-timeout', 'request-failed', 'request-prepare-failed', 'request-handoff'];
export const requestActivityModes = [...requestActivityBasicModes, 'request-replacement',
  'request-generation', 'request-new-mount', 'request-new-mount-failed', 'request-old-accept',
  'request-old-cleanup-success', 'request-old-cleanup-failed', 'request-start-failed'];

// Appended only to the controlled browser bundle, after the current owners exist.
// The accept wrapper keeps this, the original Promise, and synchronous factory
// invocation. It never changes which owner is responsible for the opening sink.
export const requestActivityFixture = `
  fixture.receiver = receiver;
  fixture.rtc = rtc;
  if (fixture.mode.startsWith('request-')) {
    const accept = rtc.files.accept;
    rtc.files.accept = function(memberId, transferId, factory) {
      const observation = { memberId, transferId, factoryCalls: 0, beforeReturn: [], returned: false };
      fixture.accepts.push(observation);
      const operation = Reflect.apply(accept, this, [memberId, transferId, function(...args) {
        observation.factoryCalls++;
        observation.beforeReturn.push(!observation.returned);
        return Reflect.apply(factory, this, args);
      }]);
      observation.returned = true;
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
    signalAborted: f.prepareSignal?.aborted,
    protected: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })) };
});
const rowFor = async (page, id) => page.locator(await page.evaluate(id => `[data-message-id="${CSS.escape(id)}"]`, id));
const phase = (page, id, expected) => page.waitForFunction(({ id, expected }) =>
  [...document.querySelectorAll('[data-message-id]')].find(row => row.dataset.messageId === id)?.dataset.filePhase === expected,
{ id, expected });
async function capture(page, row, out, name, evidence) {
  let visibleRow = null;
  if (await row.count()) {
    // Exit-cancellation checks deliberately preserve an old reading position.
    // Bring this scenario's row into the message viewport for useful evidence.
    await row.scrollIntoViewIfNeeded();
    visibleRow = await row.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const stream = document.querySelector('[data-message-stream]').getBoundingClientRect();
      return { top: bounds.top, bottom: bounds.bottom, streamTop: stream.top, streamBottom: stream.bottom };
    });
    assert.ok(visibleRow.top >= visibleRow.streamTop - 1 && visibleRow.bottom <= visibleRow.streamBottom + 1);
  }
  (evidence.screenshots ??= []).push({ name, visibleRow });
  await page.screenshot({ path: path.join(out, name), animations: 'disabled' });
}
async function released(source, receiver) {
  for (const page of [receiver, source]) await page.waitForFunction(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
}
async function leave(source, receiver, failed = false) {
  if (failed) await verifyConfirmedExit(receiver);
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

export async function verifyRequestActivity({ source, receiver, mode, report, blocked, out, baselineReservedBytes, unselected }) {
  assert.ok(requestActivityBasicModes.includes(mode), 'Unmigrated request mode must remain guarded: ' + mode);
  const original = unselected.receiver[0];
  const identity = await receiver.locator('[data-direction=receive]').evaluate(row => ({ id: row.dataset.messageId,
    time: row.querySelector('time')?.dateTime }));
  const row = await rowFor(receiver, identity.id);
  const evidence = { mode, identity, original,
    scope: 'Real v5 page/controller/receiver/sender/local room/native RTC; trusted selection. Only source requested callback, sink prepare/abort and Wake Lock are controlled. No clock replacement or production SW disk assertion.' };
  report.scenarios.push(evidence);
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
    evidence.exitCancellation = await verifyExitCancellation(receiver);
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
      await cancel.evaluate(button => button.addEventListener('click', event => {
        window.fileActivityFixture.cancelGesture = { trusted: event.isTrusted, detail: event.detail, pointerType: event.pointerType };
      }, { once: true }));
      if (mode === 'request-close') await cancel.press('Enter'); else await cancel.tap();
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
      assert.match(await row.locator('[data-file-hint]').textContent(), /传输资源清理失败/);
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
