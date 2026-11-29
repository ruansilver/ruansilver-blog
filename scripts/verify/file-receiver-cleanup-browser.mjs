import assert from 'node:assert/strict';
import { verifyReceiverDelivery, verifyReceiverTextReceipts } from './file-receiver-browser-checks.mjs';

// Reuse the sink gates from the lower-level cleanup suite, but prepare and
// hand the sink exclusively through the production receiver.select API.
export function setupFileReceiverCleanup() {
  const s = window.catalogFixture;
  s.select = (memberId, sourceId) => {
    const source = s.receiver.records().find(e => e.memberId === memberId && e.source.sourceId === sourceId && e.available)?.source;
    if (!source) throw new Error('Missing selectable directory entry');
    return s.receiver.select(memberId, source, identity => {
      const intentId = s.receiver.get(memberId, identity).intentId;
      const promise = s.prepareCleanupSink(identity, intentId);
      s.sinkRecords.get(intentId).intentId = intentId;
      return promise;
    });
  };
  s.receiverCleanupView = () => {
    for (const record of s.sinkRecords.values()) {
      const view = s.receiver.records().find(e => e.intentId === record.intentId);
      record.transferId ??= view?.transferId;
    }
    return { ...s.cleanupView(), records: s.receiver.records(), activeCount: s.receiver.activeCount,
      prepares: s.statsContent.sinkCreates, deliveries: s.deliveries,
      native: { openPC: s.peerConnections.filter(pc => pc.connectionState !== 'closed').length,
        openChannels: s.channels.filter(channel => channel.readyState !== 'closed').length,
        trustedReceives: s.frames.filter(e => e.direction === 'receive').every(e => e.trusted),
        iframes: document.querySelectorAll('iframe').length, timers: s.timers.size,
        requests: s.requests.size, receiving: s.receiving.size } };
  };
}

export async function verifyFileReceiverCleanup({ pages, report, check, scenario }) {
  const { stage, failAbort } = scenario, unhanded = stage === 'unhanded';
  const receiver = stage === 'write' ? 0 : 1, sender = 1 - receiver;
  const id = index => ['a', 'b', 'c'][index], receivePage = pages[receiver], sendPage = pages[sender], third = pages[2];
  const memberId = id(sender), receiverId = id(receiver), oldSize = 1048593;
  report.scenario = { ...scenario, sender: memberId, receiver: receiverId };
  const view = page => page.evaluate(() => window.catalogFixture.receiverCleanupView());
  async function submit(page, targets, sizeBytes, collisionId) {
    const sourceId = await page.evaluate(({ targets, sizeBytes, collisionId }) => {
      const s = window.catalogFixture, sourceId = collisionId ?? crypto.randomUUID();
      const file = new File([Uint8Array.from({ length: sizeBytes }, (_, i) => (i * 31 + Math.floor(i / 251)) & 255)],
        'receiver-cleanup.bin', { type: 'application/octet-stream' });
      const result = s.sender.submit([{ sourceId, file }], targets);
      if (result.admitted.length !== 1 || result.retained.length) throw new Error('Source not admitted');
      return sourceId;
    }, { targets, sizeBytes, collisionId });
    await page.waitForFunction(({ sourceId, targets }) => targets.every(memberId => window.catalogFixture.sender.get(sourceId)
      ?.targets.some(t => t.memberId === memberId && t.notification === 'notified')), { sourceId, targets });
    return sourceId;
  }
  const select = (page, from, sourceId) => page.evaluate(({ from, sourceId }) => window.catalogFixture.select(from, sourceId), { from, sourceId });
  async function gate(intentId, name, page = receivePage) {
    await page.waitForFunction(({ intentId, name }) => window.catalogFixture.sinkRecords.get(intentId)?.gates.has(name), { intentId, name });
  }
  async function release(intentId, name, page = receivePage) {
    await page.evaluate(({ intentId, name }) => {
      const record = window.catalogFixture.sinkRecords.get(intentId), resolve = record.gates.get(name);
      if (!resolve) throw new Error(`Missing sink gate ${name}`);
      record.control[name] = false; resolve();
    }, { intentId, name });
  }
  const delivered = verifyReceiverDelivery;
  const textReceipts = () => verifyReceiverTextReceipts(
    [[sendPage, receivePage], [receivePage, sendPage], [sendPage, third], [third, sendPage]], 'cleanup');
  async function enqueue(from, ids) {
    const evidence = await receivePage.evaluate(({ from, ids }) => {
      const s = window.catalogFixture;
      const resources = () => ({ prepares: s.statsContent.sinkCreates, sinks: s.sinkRecords.size,
        bytes: window.catalogModule.fileResources.usedBytes, counters: { ...s.queueCounters },
        requests: s.requestChanges.length, transfers: s.transfers.length, frames: s.frames.length,
        iframes: document.querySelectorAll('iframe').length });
      const before = resources(), choices = ids.map(id => s.select(from, id));
      const repeated = choices.map(choice => s.select(from, choice.source.sourceId));
      return { before, after: resources(), choices, repeated, generations: s.rtc.files.generations(from) };
    }, { from, ids });
    assert.deepEqual(evidence.after, evidence.before); assert.deepEqual(evidence.repeated, evidence.choices);
    assert.equal(new Set(evidence.choices.map(e => e.intentId)).size, ids.length);
    for (const choice of evidence.choices) {
      assert.equal(choice.state, 'queued'); assert.equal(choice.cleanup, 'none'); assert.ok(choice.intentId);
      assert.equal(choice.request, undefined); assert.equal(choice.transferId, undefined); assert.equal(choice.writtenBytes, 0);
      assert.equal(choice.source.sourceGeneration, evidence.generations.remote);
    }
    return evidence;
  }
  function waiting(sample, choices, readyId = null) {
    for (const choice of choices) assert.deepEqual(sample.records.find(e => e.intentId === choice.intentId),
      { ...choice, state: choice.intentId === readyId ? 'ready' : 'queued' });
  }
  async function staleAll(label) {
    const evidence = await receivePage.evaluate(choice => {
      const s = window.catalogFixture, before = s.receiver.records().filter(e => e.intentId !== choice.intentId);
      const prepares = s.statsContent.sinkCreates, bytes = window.catalogModule.fileResources.usedBytes;
      const results = Array.from({ length: 3 }, () => {
        const result = { close: s.receiver.received(choice.memberId, { operation: 'close', source: choice.source }),
          request: s.receiver.requestChanged(choice.memberId, { state: 'cancelled', request: choice.request }),
          transfer: s.oldEvent ? s.receiver.transfer(s.oldEvent) : null };
        s.receiver.stopped(choice.memberId);
        s.trackCancel('staleRepeated', s.receiver.cancel(choice.memberId, choice.intentId));
        return result;
      });
      return { before, after: s.receiver.records().filter(e => e.intentId !== choice.intentId), results,
        preparesBefore: prepares, preparesAfter: s.statsContent.sinkCreates,
        bytesBefore: bytes, bytesAfter: window.catalogModule.fileResources.usedBytes };
    }, choice);
    assert.deepEqual(evidence.after, evidence.before);
    assert.equal(evidence.preparesAfter, evidence.preparesBefore); assert.equal(evidence.bytesAfter, evidence.bytesBefore);
    (report.staleAll ??= []).push({ label, ...evidence });
  }
  const thirdGenerations = () => Promise.all(pages.map(page => page.evaluate(() => { const s = window.catalogFixture;
    return Object.fromEntries(s.ids.filter(i => i !== s.selfId && (i === 'c' || s.selfId === 'c'))
      .map(i => [i, s.rtc.files.generations(i)])); })));
  const thirdBefore = await thirdGenerations();
  report.textBefore = await textReceipts();
  const unselectedId = await submit(sendPage, [receiverId], 0);
  const sourceId = await submit(sendPage, [receiverId], oldSize);
  const oldQueuedIds = [];
  for (let i = 0; i < 3; i++) oldQueuedIds.push(await submit(sendPage, [receiverId], 131101 + i));
  await receivePage.evaluate(({ stage, failAbort }) => { const s = window.catalogFixture;
    s.nextSinkControl = { opening: stage === 'opening' || stage === 'unhanded', write: stage === 'write' || stage === 'abort', abort: true, failAbort };
    if (stage === 'unhanded') s.fault = { type: 'file-source-request', name: 'OperationError' };
  }, scenario);
  const choice = await select(receivePage, memberId, sourceId), firstGate = unhanded || stage === 'opening' ? 'opening' : 'write';
  await gate(choice.intentId, firstGate);
  if (!unhanded) await receivePage.waitForFunction(choice => Boolean(window.catalogFixture.receiver.get(choice.memberId, choice.source)?.transferId), choice);
  report.initial = await view(receivePage);
  const selected = report.initial.records.find(e => e.intentId === choice.intentId), transferId = selected.transferId;
  const reservedBytes = report.initial.resources - 65536;
  // Initial receive window covers this entire file: exact current production formula.
  const offered = await receivePage.evaluate(transferId => window.catalogFixture.frames.find(e => e.direction === 'receive'
    && e.frame.type === 'file-offer' && e.frame.transferId === transferId)?.frame, transferId);
  const expectedReservation = unhanded ? 0 : 128 * 1024 + 2 * oldSize + 3 * 256 * 1024 + (Math.ceil(oldSize / offered.chunkBytes) + 2) * 64 + 32768;
  assert.equal(reservedBytes, unhanded ? 0 : expectedReservation);
  assert.equal(selected.state, unhanded ? 'requesting' : stage === 'opening' ? 'opening' : 'transferring');
  report.oldQueued = await enqueue(memberId, oldQueuedIds);
  for (const [page, remote] of [[sendPage, receiverId], [receivePage, memberId]]) await page.evaluate(remote => { const s = window.catalogFixture;
    s.old = { catalog: s.rtc.files.catalog(remote), content: s.rtc.files.content(remote), generations: s.rtc.files.generations(remote) };
  }, remote);
  await sendPage.evaluate(sourceId => { const s = window.catalogFixture; s.trackCancel('senderClose', s.sender.close(sourceId)); }, sourceId);
  await sendPage.waitForFunction(source => window.catalogFixture.changes.some(e => e.operation === 'close'
    && e.state === 'acknowledged' && e.source.sourceId === source.sourceId && e.source.sourceGeneration === source.sourceGeneration), choice.source);
  await receivePage.evaluate(({ choice, transferId }) => { const s = window.catalogFixture;
    s.trackCancel('ownerCancel', s.receiver.cancel(choice.memberId, choice.intentId));
    s.trackCancel('contentCancel', s.old.content.cancel(choice.request));
    if (transferId) s.trackCancel('rtcCancel', s.rtc.files.cancel(choice.memberId, transferId));
    s.oldEvent = s.transfers.find(e => e.transferId === transferId && e.state === 'offered');
  }, { choice, transferId });
  report.closeAcknowledged = await view(receivePage);
  assert.equal(report.closeAcknowledged.records.find(e => e.intentId === choice.intentId).available, false);
  assert.equal(report.closeAcknowledged.resources, 65536 + reservedBytes);
  assert.equal(report.closeAcknowledged.cancels.ownerCancel.status, 'pending');
  waiting(report.closeAcknowledged, report.oldQueued.choices);
  if (!unhanded) for (const name of ['contentCancel', 'rtcCancel']) assert.equal(report.closeAcknowledged.cancels[name].status, 'pending');
  else { assert.equal(report.initial.sinks[0].transferId, undefined); assert.equal(report.initial.current.transfers, 0); }
  report.closeFrames = await sendPage.evaluate(source => window.catalogFixture.frames.filter(e =>
    (e.frame.type === 'file-source-close' && e.frame.sourceId === source.sourceId)
    || (e.direction === 'receive' && e.frame.type === 'file-source-ack' && e.frame.sourceGeneration === source.sourceGeneration)), choice.source);
  const close = report.closeFrames.find(e => e.frame.type === 'file-source-close');
  assert.ok(report.closeFrames.some(e => e.trusted && e.frame.type === 'file-source-ack' && e.frame.catalogSequence === close.frame.catalogSequence));
  await sendPage.waitForFunction(() => window.catalogFixture.cancelResults.senderClose.status === 'fulfilled');
  check(`${stage}-native-close-ACK-and-sender-close-do-not-release-receiver-barrier`);
  if (stage === 'abort') { await release(choice.intentId, 'write'); await gate(choice.intentId, 'abort'); }
  for (const [page, remote] of [[receivePage, memberId], [sendPage, receiverId]]) await page.evaluate(remote => { const s = window.catalogFixture;
    s.trackCancel('receiverRemove', s.receiver.removeMember(remote));
    s.trackCancel('senderRemove', s.sender.removeMember(remote));
    s.rtc.members(s.members.filter(m => m.memberId !== remote));
  }, remote);
  await receivePage.waitForFunction(bytes => window.catalogModule.fileResources.usedBytes === 32768 + bytes, reservedBytes);
  await sendPage.waitForFunction(() => window.catalogModule.fileResources.usedBytes === 32768);
  await receivePage.evaluate(() => { window.catalogFixture.fault = {}; });
  for (const page of [...pages.slice(0, 2)].reverse()) await page.evaluate(() => { const s = window.catalogFixture; s.rtc.members(s.members); });
  report.replacement = [];
  for (const [page, remote] of [[sendPage, receiverId], [receivePage, memberId]]) {
    await page.waitForFunction(remote => window.catalogFixture.rtc.files.ready(remote), remote);
    report.replacement.push(await page.evaluate(remote => { const s = window.catalogFixture;
      s.catalogs.set(remote, s.rtc.files.catalog(remote));
      return { old: s.old.generations, current: s.rtc.files.generations(remote), oldSources: s.old.catalog.localSources.length + s.old.catalog.remoteSources.length };
    }, remote));
  }
  for (const e of report.replacement) { assert.notEqual(e.old.local, e.current.local); assert.notEqual(e.old.remote, e.current.remote); assert.equal(e.oldSources, 0); }
  if (transferId) assert.equal(await receivePage.evaluate(({ memberId, transferId }) => { const s = window.catalogFixture;
    const promise = s.rtc.files.cancel(memberId, transferId); s.trackCancel('retiredCancel', promise); return promise === s.cancelPromises.rtcCancel;
  }, { memberId, transferId }), true);
  report.noAutomaticResend = await receivePage.evaluate(memberId => window.catalogFixture.receiver.records()
    .filter(e => e.memberId === memberId && e.available), memberId);
  assert.deepEqual(report.noAutomaticResend, []);
  report.oldQueueAfterReplacement = await receivePage.evaluate(choices => choices.map(choice =>
    window.catalogFixture.receiver.get(choice.memberId, choice.source) ?? null), report.oldQueued.choices);
  assert.deepEqual(report.oldQueueAfterReplacement, [null, null, null]);
  for (const id of oldQueuedIds) await sendPage.evaluate(id => window.catalogFixture.sender.close(id), id);
  const retainedTarget = await sendPage.evaluate(unselectedId => window.catalogFixture.sender.get(unselectedId), unselectedId);
  assert.equal(retainedTarget.hasSource, true); assert.equal(retainedTarget.targets[0].closure, 'unavailable');
  await sendPage.evaluate(unselectedId => window.catalogFixture.sender.close(unselectedId), unselectedId);
  // Deliberate UUID collision probe: a NEW File goes through sender.submit,
  // after the prior source is closed. Never mutate a production source identity.
  const nextId = await submit(sendPage, [receiverId], oldSize + 38, sourceId);
  const nextSource = await receivePage.evaluate(({ memberId, nextId }) => window.catalogFixture.receiver.records()
    .find(e => e.memberId === memberId && e.source.sourceId === nextId && e.available)?.source, { memberId, nextId });
  assert.ok(nextSource); assert.equal(nextSource.sourceId, choice.source.sourceId);
  assert.notEqual(nextSource.sourceGeneration, choice.source.sourceGeneration);
  const nextIds = [nextId];
  for (let i = 0; i < 3; i++) nextIds.push(await submit(sendPage, [receiverId], 262201 + i));
  const idleId = await submit(sendPage, [receiverId], 37);
  report.queued = await enqueue(memberId, nextIds);
  const queued = report.queued.choices;
  report.staleWhilePending = await receivePage.evaluate(({ choice, nextSource }) => { const s = window.catalogFixture;
    const before = s.receiver.get(choice.memberId, nextSource);
    const results = { close: s.receiver.received(choice.memberId, { operation: 'close', source: choice.source }),
      request: s.receiver.requestChanged(choice.memberId, { state: 'cancelled', request: choice.request }),
      transfer: s.oldEvent ? s.receiver.transfer(s.oldEvent) : null };
    s.receiver.stopped(choice.memberId);
    const promise = s.receiver.cancel(choice.memberId, choice.intentId);
    return { before, after: s.receiver.get(choice.memberId, nextSource), results, sameCancel: promise === s.cancelPromises.ownerCancel };
  }, { choice, nextSource });
  assert.deepEqual(report.staleWhilePending.before, report.staleWhilePending.after);
  assert.deepEqual(report.staleWhilePending.results, { close: true, request: true, transfer: unhanded ? null : true });
  assert.equal(report.staleWhilePending.sameCancel, true);
  await staleAll('queued-before-late-task');
  report.textDuring = await textReceipts();
  for (let i = 0; i < report.textDuring.length; i++) {
    assert.equal(report.textBefore[i].rtcGeneration, report.textDuring[i].rtcGeneration);
    if (i < 2) assert.notEqual(report.textBefore[i].peerConnectionId, report.textDuring[i].peerConnectionId);
    else assert.equal(report.textBefore[i].peerConnectionId, report.textDuring[i].peerConnectionId);
  }
  // A separate member's active receive proves late failure does not poison
  // already-owned content; no new transfer is admitted after a failed cleanup.
  const controlId = await submit(third, [receiverId], 1048657);
  await receivePage.evaluate(() => { window.catalogFixture.nextSinkControl = { write: true }; });
  const controlChoice = await select(receivePage, 'c', controlId); await gate(controlChoice.intentId, 'write');
  const controlIds = [controlId];
  for (let i = 0; i < 2; i++) controlIds.push(await submit(third, [receiverId], 263017 + i));
  const otherIdleId = await submit(third, [receiverId], 41);
  report.otherQueued = await enqueue('c', controlIds.slice(1));
  const otherQueued = report.otherQueued.choices;
  await receivePage.evaluate(({ choices, idleId, otherIdleId, memberId }) => {
    const s = window.catalogFixture;
    s.observeReceiverCleanupError = event => {
      const before = s.receiverCleanupView(), attempts = [];
      for (const choice of choices) {
        try { s.receiver.select(choice.memberId, choice.source, () => { throw new Error('Unexpected error-reentry prepare'); }); attempts.push('admitted'); }
        catch (error) { attempts.push({ name: error.name, message: error.message }); }
      }
      for (const [from, id] of [[memberId, idleId], ['c', otherIdleId]]) {
        try { s.select(from, id); attempts.push('admitted'); }
        catch (error) { attempts.push({ name: error.name, message: error.message }); }
      }
      s.cleanupReentry = { event, attempts, before, after: s.receiverCleanupView() };
    };
  }, { choices: [...queued, ...otherQueued], idleId, otherIdleId, memberId });
  report.beforeLateTask = await view(receivePage);
  if (stage !== 'abort') { await release(choice.intentId, firstGate); await gate(choice.intentId, 'abort'); }
  report.afterLateTask = await view(receivePage);
  const currentRecords = sample => sample.records.filter(e => e.intentId !== choice.intentId);
  assert.deepEqual(currentRecords(report.afterLateTask), currentRecords(report.beforeLateTask));
  assert.equal(report.afterLateTask.resources, report.beforeLateTask.resources);
  for (const name of ['ownerCancel', 'receiverRemove', ...(!unhanded ? ['contentCancel', 'rtcCancel', 'retiredCancel'] : [])])
    assert.equal(report.afterLateTask.cancels[name].status, 'pending');
  check(`${stage}-native-replacement-keeps-third-peer-and-queues-selection-without-preparing`);
  await release(choice.intentId, 'abort');
  await receivePage.waitForFunction(() => Object.values(window.catalogFixture.cancelResults).every(e => e.status !== 'pending'));
  report.afterAbort = await view(receivePage);
  waiting(report.afterAbort, queued, failAbort ? null : queued[0].intentId);
  waiting(report.afterAbort, otherQueued);
  const oldBeforeAbort = report.afterLateTask.records.find(e => e.intentId === choice.intentId);
  report.originalFailure = { initial: selected, beforeAbort: oldBeforeAbort };
  assert.equal(oldBeforeAbort.state, 'cancelled'); assert.equal(oldBeforeAbort.errorName, undefined);
  assert.equal(oldBeforeAbort.errorStage, undefined); // Cancellation scenarios are not write failures.
  assert.deepEqual(currentRecords(report.afterAbort), currentRecords(report.beforeLateTask).map(e =>
    !failAbort && e.intentId === queued[0].intentId ? { ...e, state: 'ready' } : e));
  assert.equal(report.afterAbort.resources, report.beforeLateTask.resources - (failAbort ? 0 : reservedBytes));
  for (const name of ['ownerCancel', 'receiverRemove', ...(!unhanded ? ['contentCancel', 'rtcCancel', 'retiredCancel'] : [])]) {
    assert.equal(report.afterAbort.cancels[name].status, failAbort ? 'rejected' : 'fulfilled');
    if (failAbort) assert.equal(report.afterAbort.cancels[name].name, 'NotReadableError');
  }
  const oldSink = report.afterAbort.sinks.find(e => e.intentId === choice.intentId);
  assert.equal(oldSink.events.filter(e => e.name === 'abort-started').length, 1);
  assert.equal(oldSink.events.filter(e => e.name === (failAbort ? 'abort-failed' : 'abort-finished')).length, 1);
  assert.equal(oldSink.events.some(e => e.name === 'close'), false);
  if (failAbort) {
    const failed = report.afterAbort.records.find(e => e.intentId === choice.intentId);
    assert.deepEqual(failed, { ...oldBeforeAbort, cleanup: 'failed', errorName: 'NotReadableError' });
    report.cleanupReentry = await receivePage.evaluate(() => window.catalogFixture.cleanupReentry);
    assert.deepEqual(report.cleanupReentry.after, report.cleanupReentry.before);
    for (const error of report.cleanupReentry.attempts) assert.deepEqual(error, { name: 'InvalidStateError', message: 'File source is unavailable' });
    assert.deepEqual(report.cleanupReentry.event, { memberId, source: choice.source, intentId: choice.intentId,
      transferId, name: 'NotReadableError' });
    assert.equal(report.afterAbort.errors.length, unhanded ? 1 : 2);
    for (const error of report.afterAbort.errors) assert.equal(error.name, 'NotReadableError');
    assert.equal(report.afterAbort.errors.filter(e => e.intentId === choice.intentId).length, 1);
    if (!unhanded) assert.equal(report.afterAbort.errors.filter(e => !e.intentId && e.transferId === transferId).length, 1);
    report.expectedCleanupFailure = { memberId: receiverId, name: 'NotReadableError', reservedBytes, receiverSources: 1 };
    report.admission = await receivePage.evaluate(({ memberId, nextId, controlId }) => {
      const s = window.catalogFixture, before = s.statsContent.sinkCreates, errors = [];
      for (const [from, sourceId] of [[memberId, nextId], ['c', controlId]]) {
        try { s.select(from, sourceId); errors.push('admitted'); } catch (error) { errors.push({ name: error.name, message: error.message }); }
      }
      return { errors, before, after: s.statsContent.sinkCreates };
    }, { memberId, nextId, controlId });
    for (const error of report.admission.errors) assert.deepEqual(error, { name: 'InvalidStateError', message: 'File source is unavailable' });
    assert.equal(report.admission.before, report.admission.after);
    report.revoked = [];
    for (const waitingChoice of [...queued, ...otherQueued]) {
      await receivePage.evaluate(choice => window.catalogFixture.receiver.cancel(choice.memberId, choice.intentId), waitingChoice);
      const revoked = await receivePage.evaluate(choice => window.catalogFixture.receiver.get(choice.memberId, choice.source), waitingChoice);
      assert.deepEqual(revoked, { ...waitingChoice, state: 'cancelled' }); report.revoked.push(revoked);
    }
    report.failureIdempotence = await receivePage.evaluate(({ choice, transferId }) => {
      const s = window.catalogFixture, before = s.receiverCleanupView();
      const cancel = s.receiver.cancel(choice.memberId, choice.intentId), close = s.receiver.close(choice.memberId, choice.source);
      s.trackCancel('repeatFailedCancel', cancel); s.trackCancel('repeatFailedClose', close);
      const rtc = transferId ? s.rtc.files.cancel(choice.memberId, transferId) : null;
      if (rtc) s.trackCancel('rtcAfterSettlement', rtc);
      return { sameCancel: cancel === s.cancelPromises.ownerCancel, sameClose: close === cancel,
        sameRtc: rtc ? rtc === s.cancelPromises.rtcCancel : null,
        before };
    }, { choice, transferId });
    assert.equal(report.failureIdempotence.sameCancel, true); assert.equal(report.failureIdempotence.sameClose, true);
    // RTC drops the retired transfer lookup after settlement. Its old Promise
    // still rejects; a later missing-transfer cancel is a fulfilled no-op.
    assert.equal(report.failureIdempotence.sameRtc, unhanded ? null : false);
    await receivePage.waitForFunction(() => ['repeatFailedCancel', 'repeatFailedClose']
      .every(name => window.catalogFixture.cancelResults[name].status === 'rejected'));
    report.failureIdempotence.after = await view(receivePage);
    if (!unhanded) assert.equal(report.failureIdempotence.after.cancels.rtcAfterSettlement.status, 'fulfilled');
    for (const name of ['repeatFailedCancel', 'repeatFailedClose'])
      assert.equal(report.failureIdempotence.after.cancels[name].name, 'NotReadableError');
    assert.equal(report.failureIdempotence.after.resources, report.afterAbort.resources);
    assert.deepEqual(report.failureIdempotence.after.sinks, report.failureIdempotence.before.sinks);
    if (!unhanded) {
      report.rtcAdmission = await receivePage.evaluate(({ memberId, nextSource }) => {
        const s = window.catalogFixture, errors = [];
        for (const peerId of [memberId, 'c']) for (const action of [
          () => s.rtc.files.catalog(peerId).publish({ sourceId: crypto.randomUUID(), name: 'blocked.bin', sizeBytes: 0, mediaType: '' }),
          () => s.rtc.files.content(peerId).request(nextSource),
          () => s.rtc.files.accept(peerId, crypto.randomUUID(), () => { throw new Error('Unexpected preparation'); }),
        ]) { try { action(); errors.push('admitted'); } catch (e) { errors.push({ name: e.name, message: e.message }); } }
        return { ready: s.rtc.files.ready(memberId), errors };
      }, { memberId, nextSource });
      assert.equal(report.rtcAdmission.ready, true);
      for (const error of report.rtcAdmission.errors) assert.deepEqual(error, { name: 'InvalidStateError', message: 'File cleanup capacity is in use' });
    }
  } else { assert.equal(report.afterAbort.records.some(e => e.intentId === choice.intentId), false); assert.deepEqual(report.afterAbort.errors, []); }
  check(`${stage}-${failAbort ? 'failed-abort-retains-exact-reservation-and-record' : 'successful-abort-releases-exact-reservation'}-once`);
  await release(controlChoice.intentId, 'write'); report.controlDelivery = await delivered(receivePage, controlChoice);
  report.afterControl = await view(receivePage);
  if (!failAbort) waiting(report.afterControl, otherQueued, otherQueued[0].intentId);
  else for (const revoked of report.revoked) assert.deepEqual(report.afterControl.records.find(e => e.intentId === revoked.intentId), revoked);
  if (!failAbort) {
    await staleAll('ready-after-release');
    await receivePage.evaluate(() => { window.catalogFixture.nextSinkControl = { write: true }; });
    const next = await select(receivePage, memberId, nextId); await gate(next.intentId, 'write');
    await staleAll('new-generation-active');
    await release(next.intentId, 'write'); report.newDelivery = await delivered(receivePage, next);
    assert.equal(next.intentId, queued[0].intentId);
    assert.notEqual(next.request.requestGeneration, choice.request.requestGeneration); assert.notEqual(next.intentId, choice.intentId);
    // Explicit direct callbacks test stale owner consumers, separately from the
    // native frames above. No production source identity is rewritten.
    report.stale = await receivePage.evaluate(({ choice, next }) => { const s = window.catalogFixture, before = s.receiver.get(next.memberId, next.source);
      const results = { close: s.receiver.received(choice.memberId, { operation: 'close', source: choice.source }),
        request: s.receiver.requestChanged(choice.memberId, { state: 'cancelled', request: choice.request }),
        transfer: s.oldEvent ? s.receiver.transfer(s.oldEvent) : false };
      s.receiver.stopped(choice.memberId); s.trackCancel('staleIntent', s.receiver.cancel(choice.memberId, choice.intentId));
      return { before, after: s.receiver.get(next.memberId, next.source), results };
    }, { choice, next });
    assert.deepEqual(report.stale.before, report.stale.after); assert.deepEqual(report.stale.results, { close: false, request: false, transfer: false });
    report.queueResolution = [];
    for (const [index, waitingChoice] of queued.slice(1).entries()) {
      const sample = await view(receivePage);
      waiting(sample, queued.slice(index + 1), waitingChoice.intentId);
      if (index === 0) {
        await receivePage.evaluate(choice => window.catalogFixture.receiver.cancel(choice.memberId, choice.intentId), waitingChoice);
        const revoked = await receivePage.evaluate(choice => window.catalogFixture.receiver.get(choice.memberId, choice.source), waitingChoice);
        assert.deepEqual(revoked, { ...waitingChoice, state: 'cancelled' }); report.queueResolution.push({ revoked });
      } else {
        const continued = await select(receivePage, memberId, waitingChoice.source.sourceId);
        assert.equal(continued.intentId, waitingChoice.intentId);
        assert.equal(continued.request.requestGeneration, report.queued.generations.local);
        report.queueResolution.push(await delivered(receivePage, continued));
      }
    }
    await receivePage.evaluate(choice => window.catalogFixture.receiver.cancel(choice.memberId, choice.intentId), otherQueued[0]);
    const otherNext = await select(receivePage, 'c', otherQueued[1].source.sourceId);
    assert.equal(otherNext.intentId, otherQueued[1].intentId);
    report.otherDelivery = await delivered(receivePage, otherNext);
    await receivePage.evaluate(() => { window.catalogFixture.nextSinkControl = { write: true }; });
    const again = await select(receivePage, memberId, nextId); await gate(again.intentId, 'write');
    report.staleDuringReselection = await receivePage.evaluate(async ({ previous, again, choice }) => { const s = window.catalogFixture;
      const before = s.receiver.get(again.memberId, again.source);
      const close = s.receiver.received(choice.memberId, { operation: 'close', source: choice.source });
      const request = s.receiver.requestChanged(previous.memberId, { state: 'cancelled', request: previous.request });
      const transfer = s.receiver.transfer(s.transfers.find(e => e.catalogRequest?.requestId === previous.request.requestId && e.state === 'offered'));
      s.receiver.stopped(choice.memberId);
      await s.receiver.cancel(previous.memberId, previous.intentId);
      await s.receiver.cancel(choice.memberId, choice.intentId);
      return { before, after: s.receiver.get(again.memberId, again.source), results: { close, request, transfer } };
    }, { previous: next, again, choice });
    assert.deepEqual(report.staleDuringReselection.before, report.staleDuringReselection.after);
    assert.deepEqual(report.staleDuringReselection.results, { close: false, request: false, transfer: false });
    await release(again.intentId, 'write'); report.reselectionDelivery = await delivered(receivePage, again);
    assert.equal(again.request.requestSequence, next.request.requestSequence + 3);
  }
  check(`${stage}-multiple-waiters-explicit-resolution-and-global-failure-reentry`);
  report.textAfter = await textReceipts(); assert.deepEqual(await thirdGenerations(), thirdBefore);
  for (const id of [...nextIds, idleId]) await sendPage.evaluate(id => window.catalogFixture.sender.close(id), id);
  for (const id of [...controlIds, otherIdleId]) await third.evaluate(id => window.catalogFixture.sender.close(id), id);
  for (const page of [sendPage, third]) await page.waitForFunction(() => window.catalogFixture.sender.size === 0);
  await receivePage.waitForFunction(({ failAbort, reservedBytes }) => { const s = window.catalogFixture;
    return s.receiver.activeCount === 0 && window.catalogModule.fileResources.usedBytes === 65536 + (failAbort ? reservedBytes : 0)
      && !s.requests.size && !s.receiving.size && !s.timers.size;
  }, { failAbort, reservedBytes });
  if (failAbort) {
    await receivePage.evaluate(() => { const s = window.catalogFixture, promise = s.receiver.dispose();
      s.trackCancel('receiverDispose', promise); s.sameDisposal = promise === s.receiver.dispose(); });
    await receivePage.waitForFunction(() => window.catalogFixture.cancelResults.receiverDispose.status === 'rejected');
    assert.equal(await receivePage.evaluate(() => window.catalogFixture.sameDisposal), true);
  }
  report.finalSamples = await Promise.all(pages.map(view));
  for (const [index, sample] of report.finalSamples.entries()) {
    assert.equal(sample.resources, 65536 + (index === receiver && failAbort ? reservedBytes : 0));
    assert.equal(sample.activeCount, 0); assert.equal(sample.records.length, index === receiver && failAbort ? 1 : 0);
    assert.deepEqual(sample.native, { openPC: 2, openChannels: 4, trustedReceives: true, iframes: 0, timers: 0, requests: 0, receiving: 0 });
    if (index !== receiver || !failAbort) assert.deepEqual(sample.errors, []);
  }
  report.identities = { choice, selected, transferId, offered, nextSource, controlChoice, reservedBytes };
  assert.equal(report.errors.length, 0);
  check(`${stage}-independent-SHA-exact-text-ACK-read-and-final-owner-accounting`);
}
