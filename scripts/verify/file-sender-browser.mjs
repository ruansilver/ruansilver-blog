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
    assert.ok(sample.stats.maxPending <= 1); assert.ok(sample.stats.maxBufferedBytes <= 32768);
    assert.ok(sample.frames.filter(e => e.direction === 'receive').every(e => e.trusted));
    assert.ok(sample.frames.every(e => e.frame.version === 5));
    assert.equal(sample.errors.length, 0); assert.equal(sample.timers.length, 0); assert.equal(sample.requests, 0); assert.equal(sample.receiving, 0);
  }
  assert.ok(!report.afterSelection[0].frames.some(e => e.frame.type === 'file-offer' && [first.ids[0], second.ids[0]].includes(e.frame.sourceId)));
  check('native-unselected-first-files-never-read-no-extra-sinks-single-pending-and-control-budget');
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
  for (const i of [0, 1]) assert.notEqual(report.textReceipts[i].peerConnectionId, report.textReceipts[i + 4].peerConnectionId);
  check('native-replacement-has-no-old-target-replay-old-callbacks-isolated-new-selected-SHA-and-text', report.newDelivery);
  report.samples = await Promise.all(pages.map(snapshot));
  report.sender = await a.evaluate(() => { const s = window.catalogFixture; return { size: s.sender.size, active: s.sender.activeCount,
    finalBatch: s.lastBatch.map(id => s.sender.get(id)), lastChanges: s.senderChanges.slice(-5) }; });
  assert.equal(report.errors.length, 0);
}
