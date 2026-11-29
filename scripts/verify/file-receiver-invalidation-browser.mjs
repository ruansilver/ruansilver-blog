import assert from 'node:assert/strict';
import { verifyReceiverDelivery, verifyReceiverTextReceipts } from './file-receiver-browser-checks.mjs';

// Observation hooks sit at the fixture callback boundary. Native close and
// public owner APIs remain responsible for changing production state.
export function setupFileReceiverInvalidation() {
  const s = window.catalogFixture;
  s.invalidationChanges = []; s.invalidationStops = []; s.nativeCloses = [];
  s.observeReceiverChange = event => {
    if (!s.watchInvalidation) return;
    const records = s.watchedChoices.map(choice => s.receiver.get(choice.memberId, choice.source) ?? null);
    const attempts = s.watchedChoices.map(choice => {
      try { s.receiver.select(choice.memberId, choice.source, () => { throw new Error('Unexpected stale preparation'); }); return 'admitted'; }
      catch (error) { return error.name; }
    });
    s.invalidationChanges.push({ event, records, attempts });
  };
  const stopped = s.receiver.stopped;
  s.receiver.stopped = (memberId, reason) => {
    const previous = s.watchInvalidation;
    if (s.watchStopped && memberId === 'a') s.watchInvalidation = true;
    const generations = s.rtc.files.generations(memberId);
    stopped(memberId, reason);
    if (s.watchStopped && memberId === 'a') s.invalidationStops.push({ memberId, reason, generations,
      records: s.watchedChoices.map(choice => s.receiver.get(choice.memberId, choice.source) ?? null) });
    s.watchInvalidation = previous;
  };
}

export async function verifyFileReceiverInvalidation({ pages, report, check, scenario }) {
  const [a, b, c] = pages, { action, phase } = scenario, controlBytes = 65536;
  const disposed = action === 'dispose', pending = phase === 'queued';
  report.scenario = scenario; report.deliveries = []; report.textReceipts = [];
  const snapshot = page => page.evaluate(() => window.catalogFixture.receiverCleanupView());
  const select = (page, memberId, sourceId) => page.evaluate(({ memberId, sourceId }) => window.catalogFixture.select(memberId, sourceId), { memberId, sourceId });
  const get = (sample, choice) => sample.records.find(e => e.intentId === choice.intentId);
  async function gate(choice, name) {
    await b.waitForFunction(({ choice, name }) => window.catalogFixture.sinkRecords.get(choice.intentId)?.gates.has(name), { choice, name });
  }
  async function release(choice, name) {
    await b.evaluate(({ choice, name }) => {
      const record = window.catalogFixture.sinkRecords.get(choice.intentId), resolve = record.gates.get(name);
      if (!resolve) throw new Error(`Missing ${name} gate`);
      record.control[name] = false; resolve();
    }, { choice, name });
  }
  async function delivered(page, choice, label) {
    report.deliveries.push({ label, ...await verifyReceiverDelivery(page, choice) });
  }
  async function texts(label) {
    report.textReceipts.push(...await verifyReceiverTextReceipts([[a, b], [b, a], [c, b], [b, c]], label));
  }
  async function submit(page, count, targets, previousIds = []) {
    const ids = await page.evaluate(({ count, targets, previousIds }) => {
      const s = window.catalogFixture, batch = Array.from({ length: count }, (_, i) => ({
        sourceId: previousIds[i] ?? crypto.randomUUID(),
        file: new File([Uint8Array.from({ length: 262197 + i + (previousIds.length ? 38 : 0) },
          (_, j) => (j * 31 + Math.floor(j / 251)) & 255)], `invalidation-${i}.bin`, { type: 'application/octet-stream' }),
      }));
      const result = s.sender.submit(batch, targets);
      if (result.admitted.length !== count || result.retained.length) throw new Error('Incomplete batch admission');
      return result.admitted;
    }, { count, targets, previousIds });
    await page.waitForFunction(({ ids, targets }) => ids.every(id => targets.every(memberId =>
      window.catalogFixture.sender.get(id)?.targets.some(t => t.memberId === memberId && t.notification === 'notified'))), { ids, targets });
    return ids;
  }
  async function chooseWaiting(memberId, ids) {
    const result = await b.evaluate(({ memberId, ids }) => {
      const s = window.catalogFixture;
      const resources = () => ({ prepares: s.statsContent.sinkCreates, aborts: s.statsContent.sinkAborts,
        bytes: window.catalogModule.fileResources.usedBytes, counters: { ...s.queueCounters },
        requests: s.requestChanges.length, transfers: s.transfers.length, frames: s.frames.length });
      const before = resources(), choices = ids.map(id => s.select(memberId, id));
      return { before, after: resources(), choices };
    }, { memberId, ids });
    assert.deepEqual(result.after, result.before);
    for (const choice of result.choices) {
      assert.equal(choice.state, 'queued'); assert.equal(choice.cleanup, 'none'); assert.ok(choice.intentId);
      assert.equal(choice.request, undefined); assert.equal(choice.transferId, undefined); assert.equal(choice.writtenBytes, 0);
    }
    return result;
  }
  function waiting(sample, choices, readyId = null) {
    for (const choice of choices) assert.deepEqual(get(sample, choice), { ...choice, state: choice.intentId === readyId ? 'ready' : 'queued' });
  }
  const thirdGenerations = () => Promise.all(pages.map(page => page.evaluate(() => {
    const s = window.catalogFixture;
    return Object.fromEntries(s.ids.filter(id => id !== s.selfId && (id === 'c' || s.selfId === 'c'))
      .map(id => [id, s.rtc.files.generations(id)]));
  })));
  const thirdBefore = await thirdGenerations();
  await texts('before');
  const ids = await submit(a, 6, ['b', 'c']), controlIds = await submit(c, 3, ['b']);
  await b.evaluate(() => { window.catalogFixture.nextSinkControl = { write: true, abort: true }; });
  const first = await select(b, 'a', ids[0]); await gate(first, 'write');
  await b.evaluate(holdAbort => { window.catalogFixture.nextSinkControl = { write: true, abort: holdAbort }; }, disposed && pending);
  const control = await select(b, 'c', controlIds[0]); await gate(control, 'write');
  const queued = await chooseWaiting('a', ids.slice(1, 5)), otherQueued = await chooseWaiting('c', controlIds.slice(1));
  report.enqueued = { first, control, queued, otherQueued, sample: await snapshot(b) };
  report.generationsBefore = await b.evaluate(() => ({ a: window.catalogFixture.rtc.files.generations('a'), c: window.catalogFixture.rtc.files.generations('c') }));
  const selected = get(report.enqueued.sample, first);
  assert.equal(selected.state, 'transferring'); assert.ok(selected.transferId);
  assert.equal(report.enqueued.sample.activeCount, 2);
  await b.evaluate(first => {
    const s = window.catalogFixture, channel = s.channelFor('a');
    s.retired = { generations: s.rtc.files.generations('a'), catalog: s.rtc.files.catalog('a'),
      content: s.rtc.files.content('a'), channel, choice: first,
      event: s.transfers.find(e => e.catalogRequest?.requestId === first.request.requestId && e.state === 'offered') };
    channel.addEventListener('close', event => s.nativeCloses.push({ trusted: event.isTrusted, state: channel.readyState,
      generations: s.retired.generations }));
    s.trackCancel('oldCancel', s.receiver.cancel('a', first.intentId));
    s.trackCancel('oldRtcCancel', s.rtc.files.cancel('a', s.retired.event.transferId));
  }, first);
  await b.waitForFunction(first => window.catalogFixture.receiver.get('a', first.source)?.cleanup === 'pending', first);
  await a.waitForFunction(() => window.catalogFixture.sender.activeCount === 0 && window.catalogFixture.requests.size === 0);
  if (!pending) {
    await release(first, 'write'); await gate(first, 'abort'); await release(first, 'abort');
    await b.waitForFunction(() => window.catalogFixture.cancelResults.oldCancel.status === 'fulfilled');
    if (disposed) { await release(control, 'write'); await delivered(b, control, 'other-member-before-dispose'); }
  }
  // Keep a real native catalog close/ACK in addition to the direct stale close
  // injections below. This source was never selected.
  await a.evaluate(id => window.catalogFixture.sender.close(id), ids[5]);
  await a.waitForFunction(id => window.catalogFixture.changes.some(e => e.memberId === 'b' && e.operation === 'close'
    && e.state === 'acknowledged' && e.source.sourceId === id), ids[5]);
  report.closeAck = await a.evaluate(id => {
    const s = window.catalogFixture, close = s.frames.find(e => e.direction === 'send' && e.frame.type === 'file-source-close' && e.frame.sourceId === id);
    return { close, ack: s.frames.find(e => e.direction === 'receive' && e.frame.type === 'file-source-ack'
      && e.frame.sourceGeneration === close.frame.sourceGeneration && e.frame.catalogSequence === close.frame.catalogSequence) };
  }, ids[5]);
  assert.equal(report.closeAck.ack?.trusted, true);
  report.beforeInvalidation = await snapshot(b);
  waiting(report.beforeInvalidation, queued.choices, pending ? null : queued.choices[0].intentId);
  waiting(report.beforeInvalidation, otherQueued.choices, disposed && !pending ? otherQueued.choices[0].intentId : null);
  check(`${action}-${phase}-multiple-waiters-full-identities-zero-extra-resources-and-native-close-ACK`);

  report.syncInvalidation = await b.evaluate(({ action, choices, otherChoices }) => {
    const s = window.catalogFixture;
    s.watchedChoices = action === 'dispose' ? [...choices, ...otherChoices] : choices;
    s.watchStopped = true; s.watchInvalidation = action === 'remove' || action === 'dispose';
    const changes = s.receiverChanges.length, prepares = s.statsContent.sinkCreates;
    if (action === 'remove') s.trackCancel('invalidation', s.receiver.removeMember('a'));
    else if (action === 'dispose') {
      const promise = s.receiver.dispose(); s.trackCancel('invalidation', promise); s.sameDisposal = promise === s.receiver.dispose();
    } else if (action === 'stopped') s.retired.channel.close();
    else s.rtc.members(s.members.filter(m => m.memberId !== 'a'));
    s.watchInvalidation = false;
    return { records: s.receiver.records(), changes: s.receiverChanges.length - changes,
      preparesBefore: prepares, preparesAfter: s.statsContent.sinkCreates, sameDisposal: s.sameDisposal,
      cancels: structuredClone(s.cancelResults) };
  }, { action, choices: queued.choices, otherChoices: otherQueued.choices });
  if (action === 'stopped' || action === 'replacement') await b.waitForFunction(() => window.catalogFixture.invalidationStops.length > 0);
  report.afterInvalidation = await snapshot(b);
  report.reentrant = await b.evaluate(() => {
    const s = window.catalogFixture; s.watchStopped = false;
    return { changes: s.invalidationChanges, stops: s.invalidationStops };
  });
  for (const choice of [...queued.choices, ...(disposed ? otherQueued.choices : [])]) assert.equal(get(report.afterInvalidation, choice), undefined);
  assert.equal(report.syncInvalidation.preparesAfter, report.syncInvalidation.preparesBefore);
  if (disposed) {
    assert.equal(report.syncInvalidation.changes, 0); assert.equal(report.syncInvalidation.sameDisposal, true);
    assert.deepEqual(report.reentrant.changes, []);
    assert.equal(report.syncInvalidation.cancels.invalidation.status, 'pending');
    for (const choice of [...queued.choices, ...otherQueued.choices]) assert.equal(get(report.syncInvalidation, choice), undefined);
  } else {
    assert.ok(report.reentrant.changes.length > 0);
    for (const observation of report.reentrant.changes) {
      assert.deepEqual(observation.attempts, queued.choices.map(() => 'InvalidStateError'));
      for (const record of observation.records.filter(Boolean)) { assert.equal(record.available, false); assert.equal(record.state, 'cancelled'); }
    }
    assert.deepEqual(report.afterInvalidation.records.filter(e => e.memberId === 'c'), report.beforeInvalidation.records.filter(e => e.memberId === 'c'));
  }
  if (action === 'stopped' || action === 'replacement') {
    assert.ok(report.reentrant.stops.every(e => e.generations === null));
    assert.ok(report.reentrant.stops.every(e => e.records.every(r => r === null || (!r.available && r.state === 'cancelled'))));
  }
  if (pending) {
    assert.equal(get(report.afterInvalidation, first).cleanup, 'pending');
    assert.equal(report.afterInvalidation.cancels.oldCancel.status, 'pending');
    assert.equal(report.afterInvalidation.activeCount, 2);
  }
  if (action !== 'replacement') await texts('invalidated');
  else report.textReceipts.push(...await verifyReceiverTextReceipts([[c, b], [b, c]], 'during-native-removal'));
  await delivered(c, await select(c, 'a', ids[0]), 'other-recipient-after-invalidation');
  check(`${action}-${phase}-whole-batch-invalid-before-reentry-and-independent-member-or-recipient-survives`);

  if (!disposed) {
    // Remove and re-add both ends via the real members API; keep the third
    // native peer, room generations, File identities and protocol untouched.
    for (const [page, remote] of [[b, 'a'], [a, 'b']]) await page.evaluate(remote => {
      const s = window.catalogFixture; s.trackCancel('senderRemove', s.sender.removeMember(remote));
      s.rtc.members(s.members.filter(m => m.memberId !== remote));
    }, remote);
    await b.waitForFunction(() => window.catalogFixture.retired.channel.readyState === 'closed' && window.catalogFixture.nativeCloses.length > 0);
    for (const page of [b, a]) await page.evaluate(() => { const s = window.catalogFixture; s.rtc.members(s.members); });
    for (const [page, remote] of [[a, 'b'], [b, 'a']]) {
      await page.waitForFunction(remote => window.catalogFixture.rtc.files.ready(remote), remote);
      await page.evaluate(remote => { const s = window.catalogFixture; s.catalogs.set(remote, s.rtc.files.catalog(remote)); }, remote);
    }
    report.replacement = await b.evaluate(() => {
      const s = window.catalogFixture;
      let closedSend;
      try { s.retired.channel.send(JSON.stringify(s.retired.choice.request)); closedSend = 'sent'; }
      catch (error) { closedSend = error.name; }
      return { old: s.retired.generations, current: s.rtc.files.generations('a'), closes: s.nativeCloses,
        closedSend, oldSources: s.retired.catalog.localSources.length + s.retired.catalog.remoteSources.length,
        available: s.receiver.records().filter(e => e.memberId === 'a' && e.available) };
    });
    assert.notEqual(report.replacement.current.local, report.replacement.old.local);
    assert.notEqual(report.replacement.current.remote, report.replacement.old.remote);
    assert.equal(report.replacement.closedSend, 'InvalidStateError'); assert.equal(report.replacement.oldSources, 0);
    assert.ok(report.replacement.closes.some(e => e.trusted && e.state === 'closed'));
    assert.deepEqual(report.replacement.available, []);
    for (const id of ids.slice(0, 5)) await a.evaluate(id => window.catalogFixture.sender.close(id), id);
    const newIds = await submit(a, 4, ['b'], ids.slice(0, 4));
    const nextSources = await b.evaluate(ids => window.catalogFixture.receiver.records().filter(e => e.memberId === 'a'
      && e.available && ids.includes(e.source.sourceId)), newIds);
    assert.equal(nextSources.length, 4);
    for (const entry of nextSources) {
      const old = report.enqueued.sample.records.find(e => e.memberId === 'a' && e.source.sourceId === entry.source.sourceId);
      assert.ok(old); assert.notEqual(entry.source.sourceGeneration, old.source.sourceGeneration);
      assert.notEqual(entry.source.sizeBytes, old.source.sizeBytes);
    }
    report.newSources = nextSources;
    let activeNew;
    if (!pending) {
      await b.evaluate(() => { window.catalogFixture.nextSinkControl = { write: true }; });
      activeNew = await select(b, 'a', newIds[0]); await gate(activeNew, 'write');
    }
    const next = await chooseWaiting('a', pending ? newIds : newIds.slice(1));
    report.newChoices = { activeNew, ...next };
    async function oldCallbacks(label, expectedPending) {
      const evidence = await b.evaluate(({ choices, activeNew, oldChoices }) => {
        const s = window.catalogFixture, old = s.retired;
        const view = () => structuredClone({ records: [...choices, ...(activeNew ? [activeNew] : [])]
          .map(e => s.receiver.get(e.memberId, e.source)), other: s.receiver.records().filter(e => e.memberId === 'c'),
          prepares: s.statsContent.sinkCreates, resources: window.catalogModule.fileResources.usedBytes,
          cancels: s.cancelResults, active: s.receiver.activeCount, receiving: [...s.receiving.values()],
          counters: s.queueCounters, requestChanges: s.requestChanges, frames: s.frames, deliveries: s.deliveries });
        const before = view();
        const results = { close: s.receiver.received('a', { operation: 'close', source: old.choice.source }),
          request: s.receiver.requestChanged('a', { request: old.choice.request, state: 'cancelled' }),
          transfer: s.receiver.transfer(old.event), waitingCloses: oldChoices.map(e => s.receiver.received('a', { operation: 'close', source: e.source })) };
        s.receiver.stopped('a');
        for (const choice of oldChoices) void s.receiver.cancel('a', choice.intentId);
        const repeated = s.receiver.cancel('a', old.choice.intentId);
        const rtcCancel = s.rtc.files.cancel('a', old.event.transferId);
        const after = view();
        return { before, after, results, sameCancel: repeated === s.cancelPromises.oldCancel, sameRtcCancel: rtcCancel === s.cancelPromises.oldRtcCancel };
      }, { choices: next.choices, activeNew, oldChoices: queued.choices });
      assert.deepEqual(evidence.after, evidence.before);
      assert.deepEqual(evidence.results, { close: expectedPending, request: expectedPending, transfer: expectedPending,
        waitingCloses: queued.choices.map(() => false) });
      if (expectedPending) { assert.equal(evidence.sameCancel, true); assert.equal(evidence.sameRtcCancel, true); }
      (report.oldCallbacks ??= []).push({ label, ...evidence });
    }
    await oldCallbacks('queued', pending);
    if (pending) {
      const before = await snapshot(b);
      await release(first, 'write'); await gate(first, 'abort');
      const afterWrite = await snapshot(b);
      assert.deepEqual(afterWrite.records.filter(e => e.intentId !== first.intentId), before.records.filter(e => e.intentId !== first.intentId));
      assert.equal(afterWrite.resources, before.resources);
      assert.equal(afterWrite.cancels.oldCancel.status, 'pending');
      report.lateWrite = { before, afterWrite };
      await release(first, 'abort');
      await b.waitForFunction(() => window.catalogFixture.cancelResults.oldCancel.status === 'fulfilled');
      const released = await snapshot(b);
      const delta = report.enqueued.sample.resources - controlBytes;
      // Both initial files have the same size/window and therefore the same
      // reservation; only the old A attempt is released at this boundary.
      assert.equal(released.resources, afterWrite.resources - delta / 2);
      for (const name of ['oldCancel', 'oldRtcCancel', ...(action === 'remove' ? ['invalidation'] : [])])
        assert.equal(released.cancels[name].status, 'fulfilled');
      report.oldCleanupReleased = released;
    } else { await release(activeNew, 'write'); await delivered(b, activeNew, 'new-generation-first'); }
    const ready = await snapshot(b); waiting(ready, next.choices, next.choices[0].intentId);
    assert.equal(get(ready, first), undefined);
    report.ready = ready;
    await oldCallbacks('ready', false);
    check(`${action}-${phase}-same-ID-new-File-new-generations-and-old-callbacks-preserve-all-new-queued-ready-records`);
    for (const [index, choice] of next.choices.entries()) {
      const before = await snapshot(b); waiting(before, next.choices.slice(index), choice.intentId);
      await b.evaluate(() => { window.catalogFixture.nextSinkControl = { write: true }; });
      const started = await select(b, 'a', choice.source.sourceId); await gate(started, 'write');
      assert.equal(started.intentId, choice.intentId); assert.deepEqual(started.source, choice.source);
      assert.notEqual(started.request.requestGeneration, first.request.requestGeneration);
      await oldCallbacks(`active-${index}`, false);
      await release(started, 'write'); await delivered(b, started, 'explicit-new-generation');
    }
    await release(control, 'write'); await delivered(b, control, 'independent-member');
    for (const choice of otherQueued.choices) {
      const started = await select(b, 'c', choice.source.sourceId); assert.equal(started.intentId, choice.intentId);
      await delivered(b, started, 'independent-member-explicit-queue');
    }
  } else {
    if (pending) {
      await release(first, 'write'); await gate(first, 'abort'); await release(first, 'abort');
      await b.waitForFunction(() => window.catalogFixture.cancelResults.oldCancel.status === 'fulfilled');
      report.partialDisposal = await snapshot(b);
      assert.equal(report.partialDisposal.cancels.invalidation.status, 'pending');
      assert.equal(report.partialDisposal.activeCount, 1);
      assert.equal(report.partialDisposal.resources, controlBytes + (report.enqueued.sample.resources - controlBytes) / 2);
      await release(control, 'write'); await gate(control, 'abort'); await release(control, 'abort');
    }
    await b.waitForFunction(() => window.catalogFixture.cancelResults.invalidation.status === 'fulfilled');
    report.disposed = await snapshot(b);
    assert.equal(report.disposed.activeCount, 0); assert.deepEqual(report.disposed.records, []);
    assert.equal(report.disposed.resources, controlBytes);
    const rejected = await b.evaluate(choices => choices.map(choice => {
      try { window.catalogFixture.receiver.select(choice.memberId, choice.source); return 'admitted'; }
      catch (error) { return error.name; }
    }), [first, control, ...queued.choices, ...otherQueued.choices]);
    assert.ok(rejected.every(e => e === 'InvalidStateError'));
    check(`${action}-${phase}-synchronous-empty-waiting-and-original-disposal-Promise-settles-only-after-real-cleanup`);
  }
  await texts('after'); assert.deepEqual(await thirdGenerations(), thirdBefore);
  for (const [page, sourceIds] of [[a, ids], [c, controlIds]]) await page.evaluate(async sourceIds => {
    for (const id of sourceIds) await window.catalogFixture.sender.close(id);
  }, sourceIds);
  for (const page of pages) await page.waitForFunction(() => {
    const s = window.catalogFixture;
    return !s.sender.size && !s.sender.activeCount && !s.receiver.size && !s.receiver.activeCount
      && !s.requests.size && !s.receiving.size && !s.timers.size && window.catalogModule.fileResources.usedBytes === 65536;
  });
  report.final = await Promise.all(pages.map(snapshot));
  for (const sample of report.final) {
    assert.equal(sample.resources, controlBytes); assert.deepEqual(sample.errors, []);
    for (const sink of sample.sinks) assert.equal(sink.gates.length, 0);
  }
  assert.equal(report.errors.length, 0);
  check(`${action}-${phase}-all-new-choices-explicitly-deliver-independent-SHA-exact-ACK-read-and-resources-reclaimed-before-dispose`);
}
