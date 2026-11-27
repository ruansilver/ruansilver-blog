import assert from 'node:assert/strict';
import { verifyExitCancellation, verifyConfirmedExit } from './transfer-exit-browser.mjs';

export const requestActivityModes = ['request-cancel', 'request-close', 'request-stop', 'request-remove',
  'request-timeout', 'request-failed', 'request-prepare-failed', 'request-handoff', 'request-replacement',
  'request-generation', 'request-new-mount', 'request-new-mount-failed', 'request-old-accept',
  'request-old-cleanup-success', 'request-old-cleanup-failed', 'request-start-failed'];

// Compiled only into the existing controlled activity fixture. Keep the real
// owner, controller and native RTC; expose their boundaries, not fake activity.
export const requestActivityFixture = `
  const fixture = window.fileActivityFixture;
  fixture.owner = owner;
  fixture.rtc = rtc;
  fixture.pendingIncomingCleanups = () => incomingCleanups.size;
  if (fixture.mode === 'request-old-accept') {
    const accept = rtc.files.accept;
    rtc.files.accept = (...args) => {
      const operation = accept(...args);
      if (fixture.heldAccept) return operation;
      fixture.heldAccept = true;
      return operation.then(() => new Promise<void>((_resolve, reject) => {
        fixture.rejectOldAccept = () => reject(new DOMException('Injected late accept result', 'QuotaExceededError'));
      }));
    };
  }
  fixture.messageState = () => {
    const source = fixture.selectedSource;
    const message = view.screen === 'chat' && view.messages.find(({ file }) => file && sameFileSource(file, source));
    const row = message && root.querySelector('[data-message-id="' + message.id + '"]');
    return message ? { file: { ...message.file }, stableMessage: message === fixture.originalMessage,
      stableRow: row === fixture.originalRow, stableTime: row?.querySelector('time')?.dateTime === fixture.originalTime,
      stableAttempt: message.file === fixture.preparedAttempt } : null;
  };
  fixture.activitySummary = () => [...requestActivity.values()].map(({ snapshot, source, cleanup }) => ({
    ...snapshot, sourceGeneration: source.sourceGeneration, sourceSlot: source.sourceSlot,
    sourceRevision: source.sourceRevision, hasCleanup: Boolean(cleanup),
  }));
  fixture.startRequest = (prepareKind = 'held') => {
    const source = owner.records()[0];
    fixture.selectedSource = source;
    const message = view.screen === 'chat' && view.messages.find(({ file }) => file && sameFileSource(file, source));
    fixture.originalMessage = message;
    fixture.originalRow = message && root.querySelector('[data-message-id="' + message.id + '"]');
    fixture.originalTime = fixture.originalRow?.querySelector('time')?.dateTime;
    return fixture.request = owner.request(source.memberId, source.sourceId, (_source, signal) => {
      fixture.preparedAttempt = message?.file;
      fixture.prepareMessage = fixture.messageState();
      fixture.prepareProtected = !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
      fixture.prepareActivity = fixture.activitySummary();
      fixture.requestSignal = signal;
      if (prepareKind === 'reject') throw new DOMException('Injected prepare failure', 'NotAllowedError');
      return new Promise(resolve => {
        fixture.releaseRequestSink = () => resolve({
          writtenBytes: 0, async write() {}, async close() { return { sizeBytes: source.sizeBytes }; },
          abort() {
            fixture.requestAborts++;
            return new Promise((yes, no) => { fixture.releaseRequestAbort = yes;
              fixture.rejectRequestAbort = () => no(new DOMException('Injected abort failure', 'SecurityError')); });
          },
        });
      });
    });
  };
`;

async function verifyRequestStartFailed({ source, receiver, mode, report, blocked }) {
  const row = receiver.locator('[data-direction=receive]');
  const id = await row.getAttribute('data-message-id');
  const retry = row.getByRole('button', { name: '重试文件', exact: true });
  await retry.waitFor({ state: 'visible' });
  const before = await row.evaluate(element => {
    const f = window.fileActivityFixture;
    f.startFailedIdentity = { row: element, time: element.querySelector('time')?.dateTime };
    f.startFailedRequest = f.owner.request;
    f.startFailedCalls = 0;
    f.startFailedClicks = [];
    element.querySelector('[data-action=retry-file]').addEventListener('click', event => {
      f.startFailedClicks.push({ trusted: event.isTrusted, active: navigator.userActivation.isActive });
    });
    f.owner.request = () => {
      f.startFailedCalls++;
      throw new DOMException('Injected synchronous request admission failure', 'InvalidStateError');
    };
    return { events: f.requestEvents.length, sinks: f.sinks.length, activities: f.activitySummary().length,
      transferId: element.dataset.transferId };
  });
  let failed;
  try {
    // Only the synchronous owner entry is controlled. The trusted click and
    // failure feedback still travel through the real product action handler.
    await retry.click();
    await row.getByText(/此次文件请求未能开始/).waitFor();
    failed = await row.evaluate(element => {
      const f = window.fileActivityFixture;
      return { calls: f.startFailedCalls, events: f.requestEvents.length, sinks: f.sinks.length,
        activities: f.activitySummary().length, phase: element.dataset.filePhase,
        transferId: element.dataset.transferId, hint: element.querySelector('[data-file-hint]')?.textContent,
        stableRow: element === f.startFailedIdentity.row,
        stableTime: element.querySelector('time')?.dateTime === f.startFailedIdentity.time,
        clicks: [...f.startFailedClicks], failures: [...f.failures] };
    });
    assert.equal(failed.calls, 1);
    for (const field of ['events', 'sinks', 'activities', 'transferId']) assert.equal(failed[field], before[field]);
    assert.equal(failed.phase, 'rejected');
    assert.equal(failed.stableRow && failed.stableTime, true);
    assert.deepEqual(failed.clicks, [{ trusted: true, active: true }]);
    assert.ok(failed.failures.some(error => error.stage === 'receive-request' && error.name === 'InvalidStateError'));
    assert.equal(await blocked(receiver), false);
  } finally {
    await receiver.evaluate(() => {
      const f = window.fileActivityFixture;
      f.owner.request = f.startFailedRequest;
      delete f.startFailedRequest;
    });
  }
  await retry.focus();
  await retry.press('Enter');
  await receiver.waitForFunction(id => document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase === 'delivered', id);
  await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  await source.waitForFunction(() => document.querySelector('[data-direction=send]')?.dataset.filePhase === 'delivered');
  const recovered = await row.evaluate(element => {
    const f = window.fileActivityFixture;
    return { events: f.requestEvents, sinks: f.sinks, activities: f.activitySummary(),
      transferId: element.dataset.transferId, hint: element.querySelector('[data-file-hint]')?.textContent,
      stableRow: element === f.startFailedIdentity.row,
      stableTime: element.querySelector('time')?.dateTime === f.startFailedIdentity.time,
      clicks: f.startFailedClicks };
  });
  assert.ok(recovered.events.length > before.events);
  assert.equal(recovered.sinks.length, before.sinks + 1);
  assert.equal(recovered.sinks.at(-1).bytes, 32769);
  assert.equal(recovered.sinks.at(-1).closes, 1);
  assert.equal(recovered.activities.length, 0);
  assert.notEqual(recovered.transferId, before.transferId);
  assert.equal(recovered.stableRow && recovered.stableTime, true);
  assert.deepEqual(recovered.clicks, [{ trusted: true, active: true }, { trusted: true, active: true }]);
  assert.doesNotMatch(recovered.hint, /此次文件请求未能开始/);
  report.checks.push('request-start-failed-visible-feedback-no-resource-and-trusted-button-recovery');
  report.scenarios.push({ mode, before, failed, recovered,
    scope: 'Real product controller/owner/room/native RTC and actual retry buttons. Owner.request temporarily throws before resource creation, then is restored; the existing controlled download sink completes recovery. Not production SW file evidence.' });
}

export async function verifyRequestActivity({ source, receiver, mode, report, blocked }) {
  if (mode.startsWith('request-old-cleanup')) await receiver.evaluate(() => { window.fileActivityFixture.holdCleanup = true; });
  await receiver.getByRole('button', { name: mode === 'request-old-accept' ? '接收文件' : '拒绝文件', exact: true }).click();
  if (mode === 'request-old-accept') await receiver.waitForFunction(() => document.querySelector('[data-file-phase=delivered]'));
  await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  if (mode === 'request-start-failed') {
    await verifyRequestStartFailed({ source, receiver, mode, report, blocked });
    return;
  }
  await source.evaluate(() => { window.fileActivityFixture.holdRequests = true; });
  const request = await receiver.evaluate(mode => window.fileActivityFixture.startRequest(
    mode === 'request-prepare-failed' ? 'reject' : 'held'), mode);
  const prepared = await receiver.evaluate(() => {
    const f = window.fileActivityFixture;
    return { protected: f.prepareProtected, activities: f.prepareActivity, events: f.requestEvents,
      source: f.selectedSource, message: f.prepareMessage };
  });
  assert.equal(prepared.protected, true);
  assert.equal(prepared.activities.length, 1);
  assert.equal(prepared.activities[0].requestId, request.requestId);
  for (const field of ['sourceGeneration', 'sourceSlot', 'sourceRevision']) {
    assert.equal(prepared.activities[0][field], prepared.source[field]);
  }
  assert.equal(prepared.activities[0].transferId, undefined);
  assert.equal(prepared.message.stableMessage && prepared.message.stableRow && prepared.message.stableTime, true);
  assert.equal(prepared.message.file.phase, 'waiting');
  assert.equal(prepared.message.file.transferId, undefined);
  for (const field of ['requestId', 'requestSequence', 'requestGeneration']) assert.equal(prepared.message.file[field], request[field]);
  for (const field of ['sourceGeneration', 'sourceSlot', 'sourceRevision']) assert.equal(prepared.message.file[field], prepared.source[field]);
  if (mode !== 'request-prepare-failed') {
    // Old ordinary offers/terminals and mismatched request tuples must not
    // refill the new waiting attempt or restore its previous transfer ID.
    const unchanged = await receiver.evaluate(() => {
      const f = window.fileActivityFixture, before = JSON.stringify(f.messageState());
      const old = f.events.find(e => e.direction === 'receive' && e.requestId == null);
      f.replay({ ...old, state: 'offered' });
      f.replay({ ...old, state: 'failed', errorName: 'QuotaExceededError' });
      for (const field of ['requestId', 'requestSequence', 'requestGeneration', 'sourceGeneration', 'sourceSlot', 'sourceRevision']) {
        const bad = { ...old, ...f.request, state: 'offered' };
        bad[field] = typeof bad[field] === 'number' ? bad[field] + 1 : 'stale-' + bad[field];
        f.replay(bad);
      }
      return before === JSON.stringify(f.messageState());
    });
    assert.equal(unchanged, true);
  }
  if (mode === 'request-old-accept' || mode.startsWith('request-old-cleanup')) {
    const before = await receiver.evaluate(() => window.fileActivityFixture.messageState());
    await receiver.evaluate(mode => {
      const f = window.fileActivityFixture;
      if (mode === 'request-old-accept') f.rejectOldAccept();
      else if (mode === 'request-old-cleanup-failed') f.rejectCleanup();
      else f.releaseCleanup();
    }, mode);
    if (mode === 'request-old-accept' || mode.endsWith('failed')) {
      await receiver.waitForFunction(() => window.fileActivityFixture.failures.length > 0);
    } else await receiver.waitForFunction(() => window.fileActivityFixture.pendingIncomingCleanups() === 0);
    assert.deepEqual(await receiver.evaluate(() => window.fileActivityFixture.messageState()), before);
  }
  if (mode !== 'request-prepare-failed') {
    assert.equal(await blocked(receiver), true);
    assert.equal(prepared.events.filter(e => e.state === 'waiting').length, 2);
    await verifyExitCancellation(receiver);
  }
  if (mode === 'request-handoff') {
    // Deliver the held source control to its actual owner. The resulting offer,
    // factory handoff and delivered events use the native RTC/session path.
    await source.evaluate(request => {
      const f = window.fileActivityFixture;
      f.holdRequests = false;
      const memberId = f.events.find(e => e.direction === 'send').memberId;
      f.owner.control(memberId, { version: 4, type: 'file-source-request', sourceId: request.sourceId,
        requestId: request.requestId, requestSequence: request.requestSequence, requestGeneration: request.requestGeneration });
    }, request);
    await receiver.waitForFunction(() => window.fileActivityFixture.requestEvents.some(e => e.state === 'opening'));
    assert.equal(await receiver.evaluate(() => window.fileActivityFixture.messageState().file.phase), 'opening');
    assert.equal(await blocked(receiver), true);
    await receiver.evaluate(() => window.fileActivityFixture.releaseRequestSink());
    await receiver.waitForFunction(() => window.fileActivityFixture.owner.getRequest(
      window.fileActivityFixture.request.memberId)?.state === 'delivered');
    // Native retirement calls abort even after close. The held cleanup must
    // keep protection while the observed request remains delivered.
    await receiver.waitForFunction(() => window.fileActivityFixture.requestAborts === 1);
    const pending = await receiver.evaluate(() => window.fileActivityFixture.messageState());
    assert.equal(pending.file.phase, 'delivered');
    assert.equal(pending.file.cleanup, 'pending');
    assert.equal(pending.stableAttempt, true);
    assert.equal(await blocked(receiver), true);
    await receiver.evaluate(() => window.fileActivityFixture.releaseRequestAbort());
    await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    assert.equal(await receiver.evaluate(() => window.fileActivityFixture.owner.getRequest(window.fileActivityFixture.request.memberId).state), 'delivered');
    assert.equal(await receiver.evaluate(() => window.fileActivityFixture.requestAborts), 1);
    assert.equal(await receiver.evaluate(() => window.fileActivityFixture.cleanupSubscriptions), 1);
    assert.equal(await receiver.evaluate(() => window.fileActivityFixture.messageState().file.cleanup), undefined);
  } else {
    if (mode !== 'request-prepare-failed') {
      if (mode === 'request-timeout') {
        // Exercise the owner's real 15000ms timer without replacing the clock.
        await receiver.waitForFunction(() => window.fileActivityFixture.requestEvents.some(e => e.errorName === 'TimeoutError'));
      } else if (mode === 'request-stop') {
        await receiver.evaluate(() => window.__mesh.pairs[0].fileChannel.close());
        // RTCDataChannel.close() schedules its close event; wait for the
        // production fileStopped callback rather than assuming it ran inline.
        await receiver.waitForFunction(() => window.fileActivityFixture.requestSignal.aborted);
      } else if (mode === 'request-generation') {
        const memberId = await source.evaluate(() => window.__mesh.selfId);
        await source.reload({ waitUntil: 'domcontentloaded' });
        await source.waitForSelector('#transfer-app[data-connection=connected]');
        await receiver.waitForSelector('#transfer-app[data-connection=connected]');
        assert.equal(await source.evaluate(() => window.__mesh.selfId), memberId);
        await receiver.waitForFunction(() => window.fileActivityFixture.requestSignal.aborted);
        await source.evaluate(() => { window.fileActivityFixture.holdRequests = true; });
      } else {
        if (mode === 'request-cancel' || mode === 'request-close') {
          const cancel = receiver.getByRole('button', { name: '取消传输', exact: true });
          await cancel.evaluate(button => button.addEventListener('click', event => {
            window.fileActivityFixture.cancelInput = { trusted: event.isTrusted, detail: event.detail, pointerType: event.pointerType };
          }, { once: true }));
          if (mode === 'request-cancel') await cancel.tap();
          else { await cancel.focus(); await cancel.press('Enter'); }
          const gesture = await receiver.evaluate(() => window.fileActivityFixture.cancelInput);
          assert.equal(gesture.trusted, true);
          if (mode === 'request-cancel') assert.equal(gesture.pointerType, 'touch');
          else assert.equal(gesture.detail, 0);
          assert.equal(await receiver.evaluate(() => window.fileActivityFixture.messageState().file.phase), 'cancelled');
          if (mode === 'request-close') {
            await receiver.getByRole('button', { name: '关闭文件', exact: true }).click();
            assert.equal(await receiver.evaluate(() => window.fileActivityFixture.messageState()), null);
          }
        } else await receiver.evaluate(mode => {
          const f = window.fileActivityFixture, r = f.request;
          f.removal = mode === 'request-close' ? f.owner.closeReceivedSource(r.memberId, r.sourceId)
            : mode === 'request-remove' || mode === 'request-replacement' ? f.owner.removeMember(r.memberId)
              : f.owner.cancelRequest(r.memberId, r.requestId);
          void f.removal.catch(() => {});
        }, mode);
      }
      assert.equal(await receiver.evaluate(() => window.fileActivityFixture.requestSignal.aborted), true);
      assert.equal(await blocked(receiver), true);
      await receiver.waitForFunction(() => window.fileActivityFixture.wakeReleases > 0);
      assert.equal(await receiver.evaluate(() => window.fileActivityFixture.cleanupSubscriptions), 1);
      if (mode.startsWith('request-new-mount')) {
        await verifyConfirmedExit(receiver, { newRoom: true });
        assert.equal(await blocked(receiver), false);
      }
      if (mode === 'request-replacement' || mode === 'request-generation') {
        if (mode === 'request-generation') {
          await source.getByLabel('选择文件', { exact: true }).setInputFiles({
            name: prepared.source.name, mimeType: 'application/octet-stream', buffer: Buffer.alloc(32769, 41),
          });
          await source.getByRole('button', { name: '发送', exact: true }).click();
        } else await source.locator('[data-direction=send]').getByRole('button', { name: '重试文件', exact: true }).click();
        await receiver.waitForFunction(() => window.fileActivityFixture.owner.records().length === 1);
        await receiver.locator('[data-direction=receive][data-file-phase=offered]').getByRole('button', { name: '拒绝文件', exact: true }).click();
        await receiver.waitForFunction(() => window.fileActivityFixture.events.filter(e => e.state === 'rejected').length === 2);
        await receiver.evaluate(() => {
          const f = window.fileActivityFixture;
          f.oldReleaseSink = f.releaseRequestSink;
          f.oldRequest = f.request;
          f.startRequest();
        });
        assert.equal(await receiver.evaluate(() => window.fileActivityFixture.activitySummary().length), 2);
        if (mode === 'request-generation') {
          const replacement = await receiver.evaluate(() => window.fileActivityFixture.activitySummary().find(a => !a.hasCleanup));
          assert.equal(replacement.memberId, request.memberId);
          assert.notEqual(replacement.requestGeneration, request.requestGeneration);
          assert.notEqual(replacement.sourceGeneration, prepared.source.sourceGeneration);
        }
      }
      await receiver.evaluate(mode => {
        const f = window.fileActivityFixture;
        (mode === 'request-replacement' || mode === 'request-generation' ? f.oldReleaseSink : f.releaseRequestSink)();
      }, mode);
      await receiver.waitForFunction(() => window.fileActivityFixture.requestAborts === 1);
      if (!mode.startsWith('request-new-mount')) assert.equal(await blocked(receiver), true);
      await receiver.evaluate(mode => {
        const f = window.fileActivityFixture;
        if (mode === 'request-failed' || mode === 'request-new-mount-failed') f.rejectRequestAbort(); else f.releaseRequestAbort();
      }, mode);
    }
    if (mode === 'request-failed') {
      assert.equal(await receiver.evaluate(() => window.fileActivityFixture.messageState().file.cleanup), 'failed');
      await receiver.getByRole('status', { name: '错误，传输资源清理失败，请退出房间后重试', exact: true }).waitFor();
      await receiver.locator('[data-direction=receive] [data-file-hint]').getByText('传输资源清理失败，请退出房间后重试', { exact: true }).waitFor();
      assert.equal(await blocked(receiver), true);
      const admission = await receiver.evaluate(() => {
        try { window.fileActivityFixture.startRequest(); return 'admitted'; } catch (error) { return error.name; }
      });
      assert.equal(admission, 'InvalidStateError');
      await verifyConfirmedExit(receiver);
    } else if (mode === 'request-replacement' || mode === 'request-generation') {
      await receiver.waitForFunction(() => window.fileActivityFixture.activitySummary().length === 1);
      const currentMessage = await receiver.evaluate(() => window.fileActivityFixture.messageState());
      assert.equal(currentMessage.file.phase, 'waiting');
      assert.equal(currentMessage.file.cleanup, undefined);
      assert.equal(currentMessage.stableMessage && currentMessage.stableRow && currentMessage.stableTime, true);
      const remaining = await receiver.evaluate(() => window.fileActivityFixture.activitySummary()[0]);
      assert.notEqual(remaining.requestId, request.requestId);
      assert.equal(await blocked(receiver), true);
      await receiver.evaluate(() => {
        const f = window.fileActivityFixture;
        void f.owner.cancelRequest(f.request.memberId, f.request.requestId).catch(() => {});
        f.releaseRequestSink();
      });
      await receiver.waitForFunction(() => window.fileActivityFixture.requestAborts === 2);
      await receiver.evaluate(() => window.fileActivityFixture.releaseRequestAbort());
      await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    } else {
      await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
      if (mode === 'request-new-mount-failed') {
        // Wait for the old root's reported rejection, then prove its callback
        // cannot install an error or activity in the new room mount.
        await receiver.waitForFunction(() => window.fileActivityFixture.failures.length > 0);
        assert.equal(await receiver.getByText('传输资源清理失败，请退出房间后重试', { exact: true }).count(), 0);
        assert.equal(await receiver.evaluate(() => window.fileActivityFixture.activitySummary().length), 0);
      }
    }
  }
  if (mode === 'request-prepare-failed') {
    assert.equal(await receiver.locator('[data-direction=receive] [data-file-hint]').textContent(),
      '本机下载准备失败，请检查下载设置后重试');
    assert.ok(await receiver.evaluate(() => window.fileActivityFixture.failures.some(error =>
      error.stage === 'receive-prepare' && error.name === 'NotAllowedError')));
  }
  const state = await receiver.evaluate(() => ({ events: window.fileActivityFixture.requestEvents,
    activities: window.fileActivityFixture.activitySummary(), aborts: window.fileActivityFixture.requestAborts,
    subscriptions: window.fileActivityFixture.cleanupSubscriptions, cancelInput: window.fileActivityFixture.cancelInput }));
  report.checks.push(mode + '-canonical-cleanup-and-mount-isolation');
  report.scenarios.push({ mode, request, prepared, state,
    scope: 'Real product controller/owner/room/RTC. Test seam invokes owner.request directly; source response is held and request sink opening/abort controlled. Not production retry-button or SW file evidence.' });
}
