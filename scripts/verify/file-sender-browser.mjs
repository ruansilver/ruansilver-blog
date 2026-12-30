import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export async function verifyFileSenderBrowser({ pages, report, check }) {
  const [a, b, c] = pages;
  report.textReceipts = [];
  const snapshot = page => page.evaluate(() => window.catalogFixture.snapshot());
  async function submit(page, count, targets, size = 1048593) {
    return page.evaluate(({ count, targets, size }) => {
      const s = window.catalogFixture;
      const entries = Array.from({ length: count }, (_, i) => ({ sourceId: crypto.randomUUID(),
        file: new File([Uint8Array.from({ length: i === count - 1 ? size : 17 }, (_, j) => (j * 31 + Math.floor(j / 251)) & 255)],
          i < 2 ? 'same-name.bin' : `sender-${count}-${i}.bin`, { type: 'application/octet-stream' }) }));
      const result = s.sender.submit(entries, targets);
      const again = s.sender.submit(entries, targets);
      const ids = entries.map(e => e.sourceId); s.lastBatch = ids;
      return { ...result, duplicateAdmitted: again.admitted, ids, size };
    }, { count, targets, size });
  }
  const notified = (page, ids, memberId) => page.waitForFunction(({ ids, memberId }) => ids.every(id =>
    window.catalogFixture.sender.get(id)?.targets.find(t => t.memberId === memberId)?.notification === 'notified'), { ids, memberId });
  const select = (page, senderId, id) => page.evaluate(({ senderId, id }) => {
    const s = window.catalogFixture, source = s.rtc.files.catalog(senderId).remoteSources.find(e => e.sourceId === id);
    return s.rtc.files.content(senderId).request(source);
  }, { senderId, id });
  async function delivery(page, request) {
    await page.waitForFunction(request => window.catalogFixture.transfers.some(e => e.state === 'delivered'
      && e.catalogRequest?.requestId === request.requestId), request);
    const result = await page.evaluate(request => {
      const s = window.catalogFixture, e = s.transfers.find(e => e.state === 'delivered' && e.catalogRequest?.requestId === request.requestId);
      return s.deliveries.find(d => d.transferId === e.transferId);
    }, request);
    const expected = createHash('sha256').update(Uint8Array.from({ length: request.sizeBytes }, (_, j) => (j * 31 + Math.floor(j / 251)) & 255)).digest('hex');
    assert.equal(result.bytes, request.sizeBytes); assert.equal(result.sha256, expected); return result;
  }
  async function texts() {
    for (const [from, to] of [[a, b], [b, a], [a, c], [c, a]]) {
      const message = await from.evaluate(() => window.catalogFixture.rtc.sendText('sender owner exact text receipt').message);
      const memberId = await to.evaluate(() => window.catalogFixture.selfId);
      const recipient = message.recipients.find(r => r.memberId === memberId);
      assert.ok(Number.isSafeInteger(recipient.peerConnectionId));
      await from.waitForFunction(({ id, recipient }) => window.catalogFixture.sent.some(e => e.id === id
        && e.recipients.some(r => r.memberId === recipient.memberId && r.status === 'confirmed'
          && r.peerConnectionId === recipient.peerConnectionId && r.rtcGeneration === recipient.rtcGeneration)), { id: message.id, recipient });
      await to.waitForFunction(id => window.catalogFixture.text.some(e => e.id === id), message.id);
      await to.evaluate(() => window.catalogFixture.rtc.textReads.capture());
      await from.waitForFunction(({ sequence, recipient }) => window.catalogFixture.reads?.some(e => e.sequence === sequence
        && e.memberId === recipient.memberId && e.peerConnectionId === recipient.peerConnectionId
        && e.rtcGeneration === recipient.rtcGeneration), { sequence: message.sequence, recipient });
      report.textReceipts.push({ messageId: message.id, sequence: message.sequence, ...recipient, status: 'confirmed' });
    }
  }
  const first = await submit(a, 33, ['b', 'c']);
  assert.equal(first.admitted.length, 33); assert.equal(first.retained.length, 0); assert.equal(first.duplicateAdmitted.length, 0);
  await notified(a, first.ids, 'b'); await notified(a, first.ids, 'c');
  report.beforeSelection = await Promise.all(pages.map(snapshot));
  assert.equal(report.beforeSelection[1].sources.a.remote.length, 33); assert.equal(report.beforeSelection[2].sources.a.remote.length, 33);
  for (const s of report.beforeSelection) {
    assert.equal(s.stats.reads, 0); assert.equal(s.stats.wasmInstantiations, 0); assert.equal(s.content.sinkCreates, 0);
    assert.equal(s.transfers, 0); assert.equal(s.iframes, 0); assert.equal(s.reservedBytes, 65536); assert.equal(s.timers.length, 0);
  }
  check('native-sender-33-sources-two-original-targets-fully-notified-before-any-file-read');
  await b.evaluate(() => { window.catalogFixture.holdWrites = true; });
  const held = await select(b, 'a', first.ids.at(-1));
  await b.waitForFunction(() => window.catalogFixture.gates.size === 1);
  await b.evaluate(() => { window.catalogFixture.fault.ack = true; });
  const second = await submit(a, 40, ['b', 'c'], 2097183);
  await notified(a, second.ids, 'c');
  assert.equal(await a.evaluate(id => window.catalogFixture.sender.get(id).targets[0].notification, second.ids[0]), 'sent');
  assert.ok(await a.evaluate(ids => ids.slice(1).every(id => window.catalogFixture.sender.get(id).targets[0].notification === 'queued'), second.ids));
  const fast = await select(c, 'a', second.ids.at(-1));
  report.fastDelivery = await delivery(c, fast);
  await texts();
  assert.equal((await snapshot(b)).deliveries.length, 0);
  check('native-slow-peer-content-and-ACK-do-not-block-40-directory-entries-fast-content-or-exact-text', report.fastDelivery);
  await b.evaluate(() => { window.catalogFixture.fault.ack = false; });
  await notified(a, second.ids, 'b');
  await b.evaluate(() => window.catalogFixture.releaseWrites(true));
  report.heldDelivery = await delivery(b, held);
  for (const page of pages) await page.waitForFunction(() => window.catalogModule.fileResources.usedBytes === 65536);
  check('native-later-selection-independent-SHA-and-natural-ACK-retry-recover-without-resubmit', report.heldDelivery);
  report.afterSelection = await Promise.all(pages.map(snapshot));
  assert.deepEqual(Object.keys(report.afterSelection[0].fileReads).sort(), ['sender-33-32.bin', 'sender-40-39.bin']);
  for (const sample of report.afterSelection) {
    assert.ok(sample.stats.maxPending <= 1); assert.ok(sample.stats.maxBufferedBytes <= 512 * 1024 + 16 * 1024);
    assert.ok(sample.frames.filter(e => e.direction === 'receive').every(e => e.trusted));
    assert.ok(sample.frames.every(e => e.frame.version === 5));
    assert.equal(sample.errors.length, 0); assert.equal(sample.timers.length, 0); assert.equal(sample.requests, 0); assert.equal(sample.receiving, 0);
  }
  assert.ok(!report.afterSelection[0].frames.some(e => e.frame.type === 'file-offer' && [first.ids[0], second.ids[0]].includes(e.frame.sourceId)));
  check('native-unselected-first-files-never-read-no-extra-sinks-single-pending-and-control-budget');
  const cancelId = first.ids[0];
  const originalTargets = await a.evaluate(id => window.catalogFixture.sender.get(id).targets, cancelId);
  const statsBeforeCancel = await Promise.all(pages.map(snapshot));
  await a.evaluate(id => window.catalogFixture.sender.cancel(id, 'b'), cancelId);
  await a.waitForFunction(id => window.catalogFixture.sender.get(id).targets[0].closure === 'acknowledged', cancelId);
  assert.equal(await b.evaluate(id => window.catalogFixture.rtc.files.catalog('a').remoteSources.some(s => s.sourceId === id), cancelId), false);
  assert.deepEqual(await a.evaluate(id => window.catalogFixture.sender.get(id).targets[1], cancelId), originalTargets[1]);
  assert.equal(await a.evaluate(id => window.catalogFixture.sender.retry(id, 'b'), cancelId), true);
  await notified(a, [cancelId], 'b');
  assert.ok(await a.evaluate(({ id, sequence }) => window.catalogFixture.sender.get(id).targets[0].source.sourceSequence > sequence,
    { id: cancelId, sequence: originalTargets[0].source.sourceSequence }));
  const statsAfterCancel = await Promise.all(pages.map(snapshot));
  for (let i = 0; i < pages.length; i++) {
    assert.equal(statsAfterCancel[i].stats.reads, statsBeforeCancel[i].stats.reads);
    assert.equal(statsAfterCancel[i].content.sinkCreates, statsBeforeCancel[i].content.sinkCreates);
  }
  check('native-unselected-target-cancel-closes-remote-directory-and-explicit-retry-alone-restores-it-with-zero-content');
  report.cancelRetryDelivery = await delivery(b, await select(b, 'a', cancelId));
  await a.waitForFunction(id => window.catalogFixture.sender.get(id).targets[0].cleanup === 'complete', cancelId);
  const delivered = await a.evaluate(id => window.catalogFixture.sender.get(id).targets[0], cancelId);
  await a.evaluate(id => window.catalogFixture.sender.cancel(id, 'b'), cancelId);
  assert.deepEqual(await a.evaluate(id => window.catalogFixture.sender.get(id).targets[0], cancelId), delivered);
  check('native-explicit-selection-after-cancel-retry-delivers-independent-SHA-and-delivered-cancel-keeps-facts', report.cancelRetryDelivery);
  // Stall a real ACK through the existing explicit send-failure seam. Only the
  // sender's first add has entered SCTP; the remaining sources have no frames.
  await b.evaluate(() => { window.catalogFixture.fault.ack = true; });
  const withdrawn = await submit(a, 3, ['b', 'c'], 123);
  await notified(a, withdrawn.ids, 'c');
  assert.equal(await a.evaluate(id => window.catalogFixture.sender.get(id).targets[0].notification, withdrawn.ids[0]), 'sent');
  await a.evaluate(async ids => { for (const id of ids) await window.catalogFixture.sender.cancel(id, 'b'); }, withdrawn.ids);
  assert.ok(await a.evaluate(ids => ids.slice(1).every(id => window.catalogFixture.sender.get(id).targets[0].notification === 'cancelled'), withdrawn.ids));
  await b.evaluate(() => { window.catalogFixture.fault.ack = false; });
  await a.waitForFunction(id => window.catalogFixture.sender.get(id).targets[0].closure === 'acknowledged', withdrawn.ids[0]);
  assert.equal(await b.evaluate(ids => window.catalogFixture.rtc.files.catalog('a').remoteSources.some(s => ids.includes(s.sourceId)), withdrawn.ids), false);
  assert.equal(await c.evaluate(ids => window.catalogFixture.rtc.files.catalog('a').remoteSources.filter(s => ids.includes(s.sourceId)).length, withdrawn.ids), 3);
  assert.equal(await a.evaluate(ids => window.catalogFixture.frames.filter(e => e.direction === 'send' && e.frame.type === 'file-source-add'
    && ids.slice(1).includes(e.frame.sourceId)).length, withdrawn.ids), 2); // c only.
  check('native-sent-and-queued-cancel-waits-original-ACK-removes-only-one-target-and-never-replays-queued-adds');
  // Stop retry first while its close is sent, then while its new add is sent.
  for (const stage of ['close', 'add']) {
    const id = first.ids[1];
    await b.evaluate(() => { window.catalogFixture.fault.ack = true; });
    await a.evaluate(id => window.catalogFixture.sender.cancel(id, 'b'), id);
    if (stage === 'add') {
      await b.evaluate(() => { window.catalogFixture.fault.ack = false; });
      await a.waitForFunction(id => window.catalogFixture.sender.get(id).targets[0].closure === 'acknowledged', id);
      await b.evaluate(() => { window.catalogFixture.fault.ack = true; });
    }
    assert.equal(await a.evaluate(id => window.catalogFixture.sender.retry(id, 'b'), id), true);
    await a.evaluate(id => window.catalogFixture.sender.cancel(id, 'b'), id);
    assert.equal(await a.evaluate(id => window.catalogFixture.sender.get(id).targets[0].retrying, id), false);
    await b.evaluate(() => { window.catalogFixture.fault.ack = false; });
    await a.waitForFunction(id => window.catalogFixture.sender.get(id).targets[0].closure === 'acknowledged', id);
    assert.equal(await b.evaluate(id => window.catalogFixture.rtc.files.catalog('a').remoteSources.some(s => s.sourceId === id), id), false);
    assert.equal(await a.evaluate(id => window.catalogFixture.sender.retry(id, 'b'), id), true);
    await notified(a, [id], 'b');
  }
  await texts();
  check('native-cancel-stops-close-and-new-add-retry-without-late-ACK-resurrection-and-keeps-exact-text');
  // Selected transfer cancellation and directory closure are separate facts.
  await b.evaluate(() => { window.catalogFixture.holdWrites = true; });
  const cancelRequest = await select(b, 'a', first.ids.at(-1));
  await b.waitForFunction(() => window.catalogFixture.gates.size === 1);
  await a.evaluate(id => { const s = window.catalogFixture;
    s.closedSource = s.sender.close(id).then(() => { s.senderCleanupDone = true; }); }, first.ids.at(-1));
  await a.waitForFunction(id => window.catalogFixture.senderChanges.some(e => e.sourceId === id && e.closing
    && e.targets.every(t => t.closure === 'acknowledged')), first.ids.at(-1));
  assert.equal(await b.evaluate(id => window.catalogFixture.rtc.files.catalog('a').remoteSources.some(s => s.sourceId === id), first.ids.at(-1)), false);
  assert.ok((await snapshot(b)).reservedBytes > 65536);
  await b.evaluate(() => window.catalogFixture.releaseWrites(true));
  await a.evaluate(() => window.catalogFixture.closedSource);
  for (const page of pages) await page.waitForFunction(() => window.catalogModule.fileResources.usedBytes === 65536);
  assert.equal(await a.evaluate(id => window.catalogFixture.sender.get(id), first.ids.at(-1)), undefined);
  assert.equal(await b.evaluate(request => window.catalogFixture.transfers.filter(e => e.catalogRequest?.requestId === request.requestId)
    .at(-1).state, cancelRequest), 'cancelled');
  check('native-close-revokes-both-targets-before-receiver-writer-cleanup-without-restarting-content');
  report.beforeReplacementDelivery = await delivery(b, await select(b, 'a', second.ids.at(-1)));
  await a.waitForFunction(id => window.catalogFixture.sender.get(id).targets[0].cleanup === 'complete', second.ids.at(-1));
  // A refused registration has no v5 negative ACK. Only that file channel
  // stops. The other target gets exactly one add and must not be retried.
  await b.evaluate(() => { window.catalogFixture.fault.registration = true; });
  const [refusedId] = (await submit(a, 1, ['b', 'c'], 17)).ids;
  await notified(a, [refusedId], 'c');
  await a.waitForFunction(id => window.catalogFixture.sender.get(id).targets[0].notification === 'unavailable', refusedId);
  const refused = await a.evaluate(id => window.catalogFixture.sender.get(id), refusedId);
  assert.equal(refused.targets[0].closure, 'unavailable');
  assert.equal((await snapshot(b)).received.some(e => e.source.sourceId === refusedId), false);
  assert.equal(await a.evaluate(id => window.catalogFixture.sender.retry(id, 'c'), refusedId), false);
  await texts();
  await b.evaluate(() => { window.catalogFixture.fault.registration = false; });
  // Replace one native connection under the same room/member identities.
  const old = await a.evaluate(() => { const s = window.catalogFixture;
    return { change: s.changes.find(e => e.memberId === 'b' && e.state === 'acknowledged'),
      request: s.transfers.find(e => e.memberId === 'b' && e.catalogRequest)?.catalogRequest }; });
  await a.evaluate(async () => { const s = window.catalogFixture; await s.sender.removeMember('b');
    s.rtc.members(s.members.filter(m => m.memberId !== 'b')); });
  await b.evaluate(async () => { const s = window.catalogFixture; await s.sender.removeMember('a');
    s.rtc.members(s.members.filter(m => m.memberId !== 'a')); });
  for (const page of [a, b]) await page.waitForFunction(() => window.catalogModule.fileResources.usedBytes === 32768);
  await b.evaluate(() => window.catalogFixture.rtc.members(window.catalogFixture.members));
  await a.evaluate(() => window.catalogFixture.rtc.members(window.catalogFixture.members));
  await a.waitForFunction(() => window.catalogFixture.rtc.files.ready('b')); await b.waitForFunction(() => window.catalogFixture.rtc.files.ready('a'));
  for (const [page, id] of [[a, 'b'], [b, 'a']]) await page.evaluate(id => { const s = window.catalogFixture; s.catalogs.set(id, s.rtc.files.catalog(id)); }, id);
  assert.equal(await b.evaluate(() => window.catalogFixture.rtc.files.catalog('a').remoteSources.length), 0);
  assert.equal(await a.evaluate(id => window.catalogFixture.sender.retry(id, 'b'), refusedId), true);
  await notified(a, [refusedId], 'b');
  const retried = await a.evaluate(id => window.catalogFixture.sender.get(id), refusedId);
  assert.notEqual(retried.targets[0].source.sourceGeneration, refused.targets[0].source.sourceGeneration);
  assert.deepEqual(retried.targets[1], refused.targets[1]);
  for (const page of [b, c]) assert.equal((await snapshot(page)).received
    .filter(e => e.operation === 'add' && e.source.sourceId === refusedId).length, 1);
  await a.evaluate(id => window.catalogFixture.sender.close(id), refusedId);
  await a.waitForFunction(id => !window.catalogFixture.sender.get(id), refusedId);
  check('native-refused-registration-stops-only-files-explicit-retry-after-replacement-does-not-replay-to-healthy-target');
  const retryId = first.ids[1];
  const original = await a.evaluate(id => window.catalogFixture.sender.get(id), retryId);
  const rebound = await a.evaluate(({ id, delivered }) => { const s = window.catalogFixture;
    return { accepted: s.sender.retry(id, 'b'), duplicate: s.sender.retry(id, 'b'),
      delivered: s.sender.retry(delivered, 'b'), newcomer: s.sender.retry(id, 'new') };
  }, { id: retryId, delivered: second.ids.at(-1) });
  assert.equal(rebound.accepted, true); assert.equal(rebound.duplicate, false);
  assert.equal(rebound.delivered, false); assert.equal(rebound.newcomer, false);
  await notified(a, [retryId], 'b');
  const reboundSource = await a.evaluate(id => window.catalogFixture.sender.get(id), retryId);
  assert.notEqual(reboundSource.targets[0].source.sourceGeneration, original.targets[0].source.sourceGeneration);
  assert.deepEqual(reboundSource.targets[1], original.targets[1]);
  assert.equal(await b.evaluate(() => window.catalogFixture.rtc.files.catalog('a').remoteSources.length), 1);
  report.reboundDelivery = await delivery(b, await select(b, 'a', retryId));
  check('native-explicit-retry-alone-rebinds-original-member-after-native-replacement-and-delivers-new-SHA', report.reboundDelivery);
  const replacement = await submit(a, 2, ['b'], 71); await notified(a, replacement.ids, 'b');
  const isolated = await a.evaluate(old => { const s = window.catalogFixture, before = s.sender.get(s.lastBatch.at(-1));
    const ack = s.sender.catalogChanged('b', old.change), request = s.sender.requested('b', old.request); s.sender.stopped('b');
    return { ack, request, before, after: s.sender.get(s.lastBatch.at(-1)) }; }, old);
  assert.equal(isolated.ack, false); assert.equal(isolated.request, 'unavailable'); assert.deepEqual(isolated.before, isolated.after);
  const newRequest = await select(b, 'a', replacement.ids.at(-1)); report.newDelivery = await delivery(b, newRequest);
  await texts();
  for (const i of [0, 1]) assert.notEqual(report.textReceipts[i].peerConnectionId, report.textReceipts[report.textReceipts.length - 4 + i].peerConnectionId);
  check('native-replacement-has-no-old-target-replay-old-callbacks-isolated-new-selected-SHA-and-text', report.newDelivery);
  report.samples = await Promise.all(pages.map(snapshot));
  report.sender = await a.evaluate(() => { const s = window.catalogFixture; return { size: s.sender.size, active: s.sender.activeCount,
    finalBatch: s.lastBatch.map(id => s.sender.get(id)), lastChanges: s.senderChanges.slice(-5) }; });
  assert.equal(report.errors.length, 0);
}
