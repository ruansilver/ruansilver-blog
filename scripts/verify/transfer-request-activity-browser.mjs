import assert from 'node:assert/strict';
import { verifyExitCancellation, verifyConfirmedExit } from './transfer-exit-browser.mjs';

export const requestActivityModes = ['request-cancel', 'request-close', 'request-stop', 'request-remove',
  'request-timeout', 'request-failed', 'request-prepare-failed', 'request-handoff', 'request-replacement',
  'request-generation', 'request-new-mount', 'request-new-mount-failed'];

// Compiled only into the existing controlled activity fixture. Keep the real
// owner, controller and native RTC; expose their boundaries, not fake activity.
export const requestActivityFixture = `
  const fixture = window.fileActivityFixture;
  fixture.owner = owner;
  fixture.rtc = rtc;
  fixture.activitySummary = () => [...requestActivity.values()].map(({ snapshot, source, cleanup }) => ({
    ...snapshot, sourceGeneration: source.sourceGeneration, sourceSlot: source.sourceSlot,
    sourceRevision: source.sourceRevision, hasCleanup: Boolean(cleanup),
  }));
  fixture.startRequest = (prepareKind = 'held') => {
    const source = owner.records()[0];
    fixture.selectedSource = source;
    return fixture.request = owner.request(source.memberId, source.sourceId, (_source, signal) => {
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

export async function verifyRequestActivity({ source, receiver, mode, report, blocked }) {
  await receiver.getByRole('button', { name: '拒绝文件', exact: true }).click();
  await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  await source.evaluate(() => { window.fileActivityFixture.holdRequests = true; });
  const request = await receiver.evaluate(mode => window.fileActivityFixture.startRequest(
    mode === 'request-prepare-failed' ? 'reject' : 'held'), mode);
  const prepared = await receiver.evaluate(() => {
    const f = window.fileActivityFixture;
    return { protected: f.prepareProtected, activities: f.prepareActivity, events: f.requestEvents, source: f.selectedSource };
  });
  assert.equal(prepared.protected, true);
  assert.equal(prepared.activities.length, 1);
  assert.equal(prepared.activities[0].requestId, request.requestId);
  for (const field of ['sourceGeneration', 'sourceSlot', 'sourceRevision']) {
    assert.equal(prepared.activities[0][field], prepared.source[field]);
  }
  assert.equal(prepared.activities[0].transferId, undefined);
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
    assert.equal(await blocked(receiver), true);
    await receiver.evaluate(() => window.fileActivityFixture.releaseRequestSink());
    await receiver.waitForFunction(() => window.fileActivityFixture.owner.getRequest(
      window.fileActivityFixture.request.memberId)?.state === 'delivered');
    // Native retirement calls abort even after close. The held cleanup must
    // keep protection while the observed request remains delivered.
    await receiver.waitForFunction(() => window.fileActivityFixture.requestAborts === 1);
    assert.equal(await blocked(receiver), true);
    await receiver.evaluate(() => window.fileActivityFixture.releaseRequestAbort());
    await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    assert.equal(await receiver.evaluate(() => window.fileActivityFixture.owner.getRequest(window.fileActivityFixture.request.memberId).state), 'delivered');
    assert.equal(await receiver.evaluate(() => window.fileActivityFixture.requestAborts), 1);
    assert.equal(await receiver.evaluate(() => window.fileActivityFixture.cleanupSubscriptions), 1);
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
        await receiver.evaluate(mode => {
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
      await receiver.getByText('传输资源清理失败，请退出房间后重试', { exact: true }).waitFor();
      assert.equal(await blocked(receiver), true);
      const admission = await receiver.evaluate(() => {
        try { window.fileActivityFixture.startRequest(); return 'admitted'; } catch (error) { return error.name; }
      });
      assert.equal(admission, 'InvalidStateError');
      await verifyConfirmedExit(receiver);
    } else if (mode === 'request-replacement' || mode === 'request-generation') {
      await receiver.waitForFunction(() => window.fileActivityFixture.activitySummary().length === 1);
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
  const state = await receiver.evaluate(() => ({ events: window.fileActivityFixture.requestEvents,
    activities: window.fileActivityFixture.activitySummary(), aborts: window.fileActivityFixture.requestAborts,
    subscriptions: window.fileActivityFixture.cleanupSubscriptions }));
  report.checks.push(mode + '-canonical-cleanup-and-mount-isolation');
  report.scenarios.push({ mode, request, prepared, state,
    scope: 'Real product controller/owner/room/RTC. Test seam invokes owner.request directly; source response is held and request sink opening/abort controlled. Not production retry-button or SW file evidence.' });
}
