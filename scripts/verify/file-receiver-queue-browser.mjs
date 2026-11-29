import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as observeDelay } from 'node:timers/promises';

// Observe construction only; the original constructors/timers and deadlines run.
export function setupFileReceiverQueue() {
  const s = window.catalogFixture, NativeAbortController = window.AbortController, setTimer = window.setTimeout;
  s.queueCounters = { abortControllers: 0, timers: 0 };
  window.AbortController = class extends NativeAbortController {
    constructor(...args) { super(...args); s.queueCounters.abortControllers++; }
  };
  window.setTimeout = (...args) => { s.queueCounters.timers++; return Reflect.apply(setTimer, window, args); };
  s.queueSnapshot = () => ({ ...s.snapshot(), receiverRecords: s.receiver.records(), receiverActive: s.receiver.activeCount,
    receiverChanges: s.receiverChanges, queueCounters: s.queueCounters,
    wallMs: Date.now(), monotonicMs: performance.now(), writeGates: s.gates.size });
}

export async function verifyFileReceiverQueue({ pages, report, check }) {
  const [a, b, c] = pages, controlBytes = 65536;
  const snapshot = page => page.evaluate(() => window.catalogFixture.queueSnapshot());
  const record = (sample, choice) => sample.receiverRecords.find(e => e.memberId === choice.memberId
    && e.source.sourceGeneration === choice.source.sourceGeneration && e.source.sourceId === choice.source.sourceId
    && e.source.sourceSequence === choice.source.sourceSequence);
  const select = (page, memberId, sourceId) => page.evaluate(({ memberId, sourceId }) => window.catalogFixture.select(memberId, sourceId), { memberId, sourceId });
  const cancel = (page, choice) => page.evaluate(choice => window.catalogFixture.receiver.cancel(choice.memberId, choice.intentId), choice);
  const resources = sample => ({ sinkCreates: sample.content.sinkCreates, sinkAborts: sample.content.sinkAborts,
    writtenBytes: sample.content.writtenBytes, reservedBytes: sample.reservedBytes, iframes: sample.iframes,
    transfers: sample.transfers, requests: sample.requests, receiving: sample.receiving, requestChanges: sample.requestChanges,
    wasmInstantiations: sample.stats.wasmInstantiations, reads: sample.stats.reads, frames: sample.frames,
    timers: sample.timers, timerEvents: sample.timerEvents, queueCounters: sample.queueCounters });
  function localWaiting(view, expectedState) {
    assert.equal(view.state, expectedState); assert.equal(view.available, true); assert.ok(view.intentId);
    assert.equal(view.cleanup, 'none'); assert.equal(view.request, undefined); assert.equal(view.transferId, undefined);
    assert.equal(view.writtenBytes, 0); assert.equal(view.errorName, undefined);
  }
  function stableChoices(sample, choices, readyId = null) {
    for (const choice of choices) {
      const view = record(sample, choice); localWaiting(view, choice.intentId === readyId ? 'ready' : 'queued');
      assert.equal(view.intentId, choice.intentId); assert.deepEqual(view.source, choice.source);
    }
  }
  async function submit(page, count, targets) {
    const ids = await page.evaluate(({ count, targets }) => {
      const s = window.catalogFixture, batch = Array.from({ length: count }, (_, i) => ({ sourceId: crypto.randomUUID(),
        file: new File([Uint8Array.from({ length: i === 20 ? 512 * 1024 + 53 : i === count - 1 ? 0 : 1024 + i },
          (_, j) => (j * 31 + Math.floor(j / 251)) & 255)], i < 2 ? 'same.bin' : `queue-${count}-${i}.bin`, { type: 'application/octet-stream' }) }));
      const result = s.sender.submit(batch, targets);
      if (result.admitted.length !== count || result.retained.length) throw new Error('Queue batch not fully admitted');
      return result.admitted;
    }, { count, targets });
    await page.waitForFunction(({ ids, targets }) => ids.every(id => targets.every(memberId =>
      window.catalogFixture.sender.get(id)?.targets.some(t => t.memberId === memberId && t.notification === 'notified'))), { ids, targets });
    return ids;
  }
  report.deliveries = []; report.textReceipts = []; report.observations = {};
  async function delivered(page, choice, label) {
    await page.waitForFunction(choice => { const s = window.catalogFixture, view = s.receiver.get(choice.memberId, choice.source);
      return view?.intentId === choice.intentId && view.state === 'delivered' && view.cleanup === 'complete'; }, choice);
    const evidence = await page.evaluate(choice => {
      const s = window.catalogFixture, result = s.deliveries.find(e => e.intentId === choice.intentId);
      return { result, view: s.receiver.get(choice.memberId, choice.source),
        requestFrame: s.frames.find(e => e.direction === 'send' && e.frame.type === 'file-source-request'
          && e.frame.requestId === choice.request.requestId),
        offerFrame: s.frames.find(e => e.direction === 'receive' && e.frame.type === 'file-offer'
          && e.frame.transferId === result.transferId),
        deliveredFrame: s.frames.find(e => e.direction === 'send' && e.frame.type === 'file-delivered'
          && e.frame.transferId === result.transferId) };
    }, choice);
    const { result, view, requestFrame, offerFrame, deliveredFrame } = evidence;
    const expectedSha256 = createHash('sha256').update(Uint8Array.from({ length: choice.source.sizeBytes },
      (_, j) => (j * 31 + Math.floor(j / 251)) & 255)).digest('hex');
    assert.equal(result.bytes, choice.source.sizeBytes); assert.equal(result.sha256, expectedSha256);
    assert.deepEqual(result.request, choice.request); assert.ok(result.transferId);
    assert.deepEqual(requestFrame?.frame, choice.request); assert.equal(offerFrame?.trusted, true); assert.ok(deliveredFrame);
    assert.equal(view.transferId, result.transferId); assert.equal(view.intentId, choice.intentId);
    for (const [key, value] of Object.entries(choice.source)) assert.equal(choice.request[key], value);
    assert.equal(offerFrame.frame.requestId, choice.request.requestId);
    report.deliveries.push({ label, memberId: choice.memberId, source: choice.source, ...result, expectedSha256,
      requestFrame, offerFrame, deliveredFrame });
    return result;
  }
  async function texts(label) {
    for (const [from, to] of [[a, b], [b, a], [c, b], [b, c]]) {
      const message = await from.evaluate(label => window.catalogFixture.rtc.sendText(`queue ${label} exact receipt`).message, label);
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
      report.textReceipts.push({ label, messageId: message.id, sequence: message.sequence, ...recipient, status: 'confirmed', read: true });
    }
  }
  async function idleResources() {
    for (const page of pages) await page.waitForFunction(bytes => {
      const s = window.catalogFixture;
      return window.catalogModule.fileResources.usedBytes === bytes && s.receiver.activeCount === 0
        && s.timers.size === 0 && s.requests.size === 0 && s.receiving.size === 0;
    }, controlBytes);
  }
  // A negative timing test: poll invariants throughout an explicit observation
  // interval. This is evidence of real waiting, not a sleep used for readiness.
  async function observe(label, choices, readyId, active) {
    const start = await snapshot(b), hostStart = { wallMs: Date.now(), monotonicMs: performance.now() }, samples = [];
    const expectedResources = resources(start);
    do {
      const sample = await snapshot(b);
      stableChoices(sample, choices, readyId); assert.equal(sample.receiverActive, active);
      assert.deepEqual(resources(sample), expectedResources);
      assert.equal(sample.errors.length, 0);
      samples.push({ wallMs: sample.wallMs, monotonicMs: sample.monotonicMs, receiverActive: sample.receiverActive,
        states: choices.map(choice => ({ intentId: choice.intentId, state: record(sample, choice).state })),
        reservedBytes: sample.reservedBytes, prepares: sample.content.sinkCreates, requests: sample.receiving,
        timers: sample.timers.length, writeGates: sample.writeGates });
      if (performance.now() - hostStart.monotonicMs >= 16000 && sample.monotonicMs - start.monotonicMs >= 16000) break;
      await observeDelay(200);
    } while (true);
    const end = await snapshot(b), hostEnd = { wallMs: Date.now(), monotonicMs: performance.now() };
    stableChoices(end, choices, readyId); assert.deepEqual(resources(end), expectedResources);
    assert.ok(end.wallMs - start.wallMs > 15000); assert.ok(end.monotonicMs - start.monotonicMs > 15000);
    assert.ok(hostEnd.wallMs - hostStart.wallMs > 15000); assert.ok(hostEnd.monotonicMs - hostStart.monotonicMs > 15000);
    report.observations[label] = { start, end, hostStart, hostEnd, samples };
  }

  const ids = await submit(a, 40, ['b', 'c']), otherIds = await submit(c, 1, ['b']);
  report.directory = await Promise.all(pages.map(snapshot));
  assert.equal(report.directory[1].receiverRecords.length, 41); assert.equal(report.directory[2].receiverRecords.length, 40);
  for (const sample of report.directory) {
    assert.equal(sample.receiverActive, 0); assert.equal(sample.content.sinkCreates, 0); assert.equal(sample.stats.reads, 0);
    assert.equal(sample.stats.wasmInstantiations, 0); assert.equal(sample.stats.binary, 0); assert.equal(sample.transfers, 0);
    assert.equal(sample.reservedBytes, controlBytes); assert.equal(sample.timers.length, 0);
  }
  const sameNames = report.directory[1].receiverRecords.filter(e => e.memberId === 'a' && e.source.name === 'same.bin');
  assert.equal(sameNames.length, 2); assert.notEqual(sameNames[0].source.sourceId, sameNames[1].source.sourceId);
  check('queue-native-40-full-sources-same-name-identities-and-zero-premature-content');

  await b.evaluate(() => { window.catalogFixture.holdWrites = true; });
  const first = await select(b, 'a', ids[20]);
  await b.waitForFunction(() => window.catalogFixture.gates.size === 1);
  // The pending write remains captured. Subsequent independent-member writes
  // are ungated, so they prove the same receiver's per-member admission.
  await b.evaluate(() => { window.catalogFixture.holdWrites = false; });
  const order = Array.from({ length: 40 }, (_, i) => (i * 17 + 7) % 40).filter(i => i !== 20);
  const enqueue = await b.evaluate(sourceIds => {
    const s = window.catalogFixture, before = structuredClone(s.queueSnapshot());
    const choices = sourceIds.map(id => s.select('a', id));
    const duplicates = [...sourceIds].reverse().map(id => s.select('a', id));
    return { before, choices, duplicates, after: s.queueSnapshot() };
  }, order.map(i => ids[i]));
  const firstActive = record(enqueue.before, first);
  assert.equal(firstActive.state, 'transferring'); assert.ok(firstActive.transferId); assert.deepEqual(firstActive.request, first.request);
  report.enqueued = { first, firstActive, order, ...enqueue };
  assert.deepEqual(resources(enqueue.after), resources(enqueue.before));
  assert.equal(enqueue.after.receiverActive, 1); stableChoices(enqueue.after, enqueue.choices);
  assert.deepEqual(enqueue.duplicates, [...enqueue.choices].reverse());
  assert.equal(new Set(enqueue.choices.map(e => e.intentId)).size, 39);
  for (const choice of enqueue.choices) assert.deepEqual(choice.source, record(report.directory[1], choice).source);
  check('queue-native-39-out-of-order-selections-and-repeats-create-no-extra-resource-or-wire-request');
  let waiting = [...enqueue.choices];

  await b.evaluate(choice => {
    const s = window.catalogFixture; s.queueCancellationSettled = false;
    s.queueCancellation = s.receiver.cancel(choice.memberId, choice.intentId);
    s.queueCancellation.then(() => { s.queueCancellationSettled = true; });
  }, first);
  await b.waitForFunction(choice => {
    const s = window.catalogFixture, view = s.receiver.get(choice.memberId, choice.source);
    return view.state === 'cancelled' && view.cleanup === 'pending' && s.timers.size === 0 && s.receiving.size === 0;
  }, first);
  await a.waitForFunction(() => window.catalogFixture.requests.size === 0 && window.catalogFixture.sender.activeCount === 0);
  assert.equal(await b.evaluate(() => window.catalogFixture.queueCancellationSettled), false);
  report.independent = await select(b, 'c', otherIds[0]); await delivered(b, report.independent, 'other-member-during-cleanup');
  const fast = await select(c, 'a', ids[20]); await delivered(c, fast, 'other-recipient-during-cleanup');
  await texts('queued');
  const pending = await snapshot(b);
  assert.equal(pending.writeGates, 1); assert.equal(pending.receiverActive, 1); assert.ok(pending.reservedBytes > controlBytes);
  stableChoices(pending, waiting);
  check('queue-other-member-and-recipient-deliver-with-exact-text-ACK-read-during-pending-cleanup');
  await observe('queued', waiting, null, 1);
  assert.equal(await b.evaluate(() => window.catalogFixture.queueCancellationSettled), false);
  check('queue-real-wall-and-monotonic-over-15-seconds-keep-all-39-waiting-and-original-cleanup-pending');

  const removed = [waiting[0], waiting[18]], closeLocal = waiting[9], closeRemote = waiting[27];
  report.revocations = await b.evaluate(async ({ removed, closeLocal }) => {
    const s = window.catalogFixture, before = structuredClone(s.queueSnapshot());
    for (const choice of removed) await s.receiver.cancel(choice.memberId, choice.intentId);
    await s.receiver.close(closeLocal.memberId, closeLocal.source);
    return { before, after: s.queueSnapshot(), localCatalog: s.rtc.files.catalog('a').remoteSources };
  }, { removed, closeLocal });
  assert.deepEqual(resources(report.revocations.after), resources(report.revocations.before));
  for (const choice of removed) assert.equal(record(report.revocations.after, choice).state, 'cancelled');
  assert.equal(record(report.revocations.after, closeLocal), undefined);
  assert.ok(!report.revocations.localCatalog.some(e => e.sourceId === closeLocal.source.sourceId));
  waiting = waiting.filter(e => ![...removed, closeLocal].some(gone => gone.intentId === e.intentId));
  for (const choice of removed) {
    const next = await select(b, 'a', choice.source.sourceId);
    localWaiting(next, 'queued'); assert.notEqual(next.intentId, choice.intentId); assert.deepEqual(next.source, choice.source); waiting.push(next);
  }
  await a.evaluate(id => window.catalogFixture.sender.close(id), closeRemote.source.sourceId);
  await a.waitForFunction(source => window.catalogFixture.changes.some(e => e.operation === 'close' && e.state === 'acknowledged'
    && e.memberId === 'b' && e.source.sourceId === source.sourceId && e.source.sourceSequence === source.sourceSequence
    && e.source.sourceGeneration === source.sourceGeneration), closeRemote.source);
  for (const page of [b, c]) await page.waitForFunction(source => !window.catalogFixture.receiver.get('a', source), closeRemote.source);
  waiting = waiting.filter(e => e.intentId !== closeRemote.intentId);
  report.afterRemoteClose = await snapshot(b);
  const closeFrame = report.afterRemoteClose.frames.find(e => e.direction === 'receive' && e.trusted
    && e.frame.type === 'file-source-close' && e.frame.sourceId === closeRemote.source.sourceId
    && e.frame.sourceSequence === closeRemote.source.sourceSequence && e.frame.sourceGeneration === closeRemote.source.sourceGeneration);
  assert.ok(closeFrame); stableChoices(report.afterRemoteClose, waiting);
  assert.equal(report.afterRemoteClose.content.sinkCreates, pending.content.sinkCreates);
  assert.deepEqual(report.afterRemoteClose.requestChanges, pending.requestChanges);
  check('queue-head-middle-cancel-local-close-and-trusted-remote-close-preserve-resource-barrier-and-reselection-order');

  await b.evaluate(() => window.catalogFixture.releaseWrites(true));
  await b.evaluate(() => window.catalogFixture.queueCancellation);
  await idleResources();
  report.ready = await snapshot(b);
  stableChoices(report.ready, waiting, waiting[0].intentId);
  assert.equal(record(report.ready, first).cleanup, 'complete');
  assert.equal(report.ready.content.sinkCreates, pending.content.sinkCreates);
  assert.deepEqual(report.ready.requestChanges, pending.requestChanges);
  await texts('ready');
  await observe('ready', waiting, waiting[0].intentId, 0);
  check('queue-real-cleanup-only-makes-head-ready-and-over-15-seconds-ready-does-not-start-or-timeout');

  const readyCancelled = waiting.shift();
  const beforeCancel = await snapshot(b); await cancel(b, readyCancelled); const afterCancel = await snapshot(b);
  assert.deepEqual(resources(afterCancel), resources(beforeCancel));
  stableChoices(afterCancel, waiting, waiting[0].intentId);
  const reselected = await select(b, 'a', readyCancelled.source.sourceId);
  assert.notEqual(reselected.intentId, readyCancelled.intentId); localWaiting(reselected, 'queued'); waiting.push(reselected);
  const toStart = waiting.shift(), started = await select(b, 'a', toStart.source.sourceId);
  assert.equal(started.intentId, toStart.intentId); assert.deepEqual(started.source, toStart.source); assert.ok(started.request);
  assert.notEqual(started.request.requestId, first.request.requestId);
  const completed = await delivered(b, started, 'first-explicit-ready-start');
  assert.notEqual(completed.transferId, firstActive.transferId);
  await idleResources(); stableChoices(await snapshot(b), waiting, waiting[0].intentId);
  check('queue-ready-cancel-advances-head-and-explicit-select-keeps-intent-creates-request-transfer-and-valid-SHA');

  // A delivered source may be explicitly selected again, behind existing work.
  const again = await select(b, 'a', started.source.sourceId);
  assert.notEqual(again.intentId, started.intentId); localWaiting(again, 'queued'); waiting.push(again);
  report.drain = [];
  for (const choice of waiting) {
    const before = await snapshot(b); stableChoices(before, [choice], choice.intentId);
    const next = await select(b, 'a', choice.source.sourceId);
    assert.equal(next.intentId, choice.intentId); assert.deepEqual(next.source, choice.source); assert.ok(next.request);
    report.drain.push({ queued: choice, started: next });
    await delivered(b, next, choice.intentId === again.intentId ? 'explicit-repeat' : 'queue-drain');
    await idleResources();
  }
  const repeatedDelivery = report.deliveries.find(e => e.intentId === again.intentId);
  assert.notEqual(repeatedDelivery.request.requestId, completed.request.requestId);
  assert.notEqual(repeatedDelivery.transferId, completed.transferId);
  assert.equal(repeatedDelivery.request.requestSequence, report.deliveries.filter(e => e.memberId === 'a' && e.label !== 'other-recipient-during-cleanup').length + 1);
  check('queue-all-remaining-intents-explicitly-drain-in-selection-order-with-independent-SHA-including-repeat-and-zero-byte');

  const declinedIds = await submit(a, 2, ['b']);
  const declined = await b.evaluate(id => {
    const s = window.catalogFixture, source = s.receiver.records().find(e => e.source.sourceId === id).source;
    const before = structuredClone(s.queueSnapshot()), accepted = s.receiver.decline('a', source);
    return { source, accepted, before, after: s.queueSnapshot() };
  }, declinedIds[1]);
  assert.equal(declined.accepted, true); assert.deepEqual(resources(declined.after), resources(declined.before));
  await b.evaluate(() => { window.catalogFixture.holdWrites = true; });
  const blocker = await select(b, 'a', declinedIds[0]);
  await b.waitForFunction(() => window.catalogFixture.gates.size === 1);
  const fromDeclined = await select(b, 'a', declinedIds[1]); localWaiting(fromDeclined, 'queued');
  await b.evaluate(() => window.catalogFixture.releaseWrites(true));
  await delivered(b, blocker, 'decline-blocker'); await idleResources();
  const declinedReady = record(await snapshot(b), fromDeclined); localWaiting(declinedReady, 'ready');
  const declinedStart = await select(b, 'a', declinedIds[1]); assert.equal(declinedStart.intentId, fromDeclined.intentId);
  await delivered(b, declinedStart, 'declined-then-explicitly-queued'); await idleResources();
  check('queue-declined-source-can-be-explicitly-queued-then-started-without-automatic-download');

  await texts('drained');
  report.finalSamples = await Promise.all(pages.map(snapshot));
  for (const sample of report.finalSamples) {
    assert.equal(sample.receiverActive, 0); assert.equal(sample.timers.length, 0); assert.equal(sample.requests, 0); assert.equal(sample.receiving, 0);
    assert.equal(sample.reservedBytes, controlBytes); assert.equal(sample.iframes, 0); assert.equal(sample.errors.length, 0);
    assert.ok(sample.receiverRecords.every(e => !['queued', 'ready'].includes(e.state)));
    assert.equal(sample.content.sinkCreates, sample.content.sinkAborts);
    assert.ok(sample.frames.filter(e => e.direction === 'receive').every(e => e.trusted));
  }
  assert.equal(report.errors.length, 0);
  const final = report.finalSamples[1];
  for (const choice of enqueue.choices) {
    const view = record(final, choice);
    if ([closeLocal, closeRemote].some(e => e.intentId === choice.intentId)) assert.equal(view, undefined);
    else assert.equal(view.state, 'delivered');
  }
  assert.equal(record(final, first).state, 'cancelled');
  assert.ok(report.deliveries.some(e => e.bytes === 0 && e.label === 'queue-drain'));
  check('queue-no-unfinished-local-intent-before-dispose-and-all-actual-I-O-resources-return-to-control-budget');
}
