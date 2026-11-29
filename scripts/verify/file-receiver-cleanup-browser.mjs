import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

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
  async function delivered(page, choice) {
    await page.waitForFunction(choice => {
      const e = window.catalogFixture.receiver.get(choice.memberId, choice.source);
      return e?.intentId === choice.intentId && e.state === 'delivered' && e.cleanup === 'complete';
    }, choice);
    const value = await page.evaluate(choice => window.catalogFixture.deliveries.find(e => e.intentId === choice.intentId), choice);
    const expected = createHash('sha256').update(Uint8Array.from({ length: choice.source.sizeBytes },
      (_, i) => (i * 31 + Math.floor(i / 251)) & 255)).digest('hex');
    assert.equal(value.bytes, choice.source.sizeBytes); assert.equal(value.sha256, expected);
    assert.deepEqual(value.request, choice.request); assert.ok(value.transferId); return value;
  }
  async function textReceipts() {
    const receipts = [];
    for (const [from, to] of [[sendPage, receivePage], [receivePage, sendPage], [sendPage, third], [third, sendPage]]) {
      const message = await from.evaluate(() => window.catalogFixture.rtc.sendText('receiver cleanup exact receipt').message);
      const memberId = await to.evaluate(() => window.catalogFixture.selfId), recipient = message.recipients.find(r => r.memberId === memberId);
      assert.ok(Number.isSafeInteger(recipient.peerConnectionId));
      await from.waitForFunction(({ id, recipient }) => window.catalogFixture.sent.some(e => e.id === id
        && e.recipients.some(r => r.memberId === recipient.memberId && r.status === 'confirmed'
          && r.peerConnectionId === recipient.peerConnectionId && r.rtcGeneration === recipient.rtcGeneration)), { id: message.id, recipient });
      await to.waitForFunction(id => window.catalogFixture.text.some(e => e.id === id), message.id);
      await to.evaluate(() => window.catalogFixture.rtc.textReads.capture());
      await from.waitForFunction(({ sequence, recipient }) => window.catalogFixture.reads?.some(e => e.sequence === sequence
        && e.memberId === recipient.memberId && e.peerConnectionId === recipient.peerConnectionId
        && e.rtcGeneration === recipient.rtcGeneration), { sequence: message.sequence, recipient });
      receipts.push({ messageId: message.id, sequence: message.sequence, ...recipient, status: 'confirmed' });
    }
    return receipts;
  }
  const thirdGenerations = () => Promise.all(pages.map(page => page.evaluate(() => { const s = window.catalogFixture;
    return Object.fromEntries(s.ids.filter(i => i !== s.selfId && (i === 'c' || s.selfId === 'c'))
      .map(i => [i, s.rtc.files.generations(i)])); })));
  const thirdBefore = await thirdGenerations();
  report.textBefore = await textReceipts();
  const unselectedId = await submit(sendPage, [receiverId], 0);
  const sourceId = await submit(sendPage, [receiverId], oldSize);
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
  report.queued = await receivePage.evaluate(({ memberId, nextId }) => { const s = window.catalogFixture, before = s.statsContent.sinkCreates;
    const choice = s.select(memberId, nextId);
    return { before, after: s.statsContent.sinkCreates, choice };
  }, { memberId, nextId });
  assert.equal(report.queued.choice.state, 'queued'); assert.equal(report.queued.choice.request, undefined);
  assert.equal(report.queued.before, report.queued.after);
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
  assert.deepEqual(currentRecords(report.afterAbort), currentRecords(report.beforeLateTask).map(e =>
    !failAbort && e.intentId === report.queued.choice.intentId ? { ...e, state: 'ready' } : e));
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
    assert.equal(failed.cleanup, 'failed'); assert.equal(failed.available, false);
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
    await receivePage.evaluate(choice => window.catalogFixture.receiver.cancel(choice.memberId, choice.intentId), report.queued.choice);
    const revoked = await receivePage.evaluate(choice => window.catalogFixture.receiver.get(choice.memberId, choice.source), report.queued.choice);
    assert.equal(revoked.state, 'cancelled'); assert.equal(revoked.cleanup, 'none');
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
  if (!failAbort) {
    const next = await select(receivePage, memberId, nextId); report.newDelivery = await delivered(receivePage, next);
    assert.equal(next.intentId, report.queued.choice.intentId);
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
    assert.equal(again.request.requestSequence, next.request.requestSequence + 1);
  }
  report.textAfter = await textReceipts(); assert.deepEqual(await thirdGenerations(), thirdBefore);
  await sendPage.evaluate(nextId => window.catalogFixture.sender.close(nextId), nextId);
  await third.evaluate(controlId => window.catalogFixture.sender.close(controlId), controlId);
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
