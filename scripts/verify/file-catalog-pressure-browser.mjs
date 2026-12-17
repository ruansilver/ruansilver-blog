import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Native pressure scenarios share the existing catalog fixture; production
// source and the fixed historical product bundles are never rewritten.
export async function verifyCatalogPressure({ pages, report, check, waitBatch }) {
  const [a, b, c] = pages;
  const snapshot = page => page.evaluate(() => window.catalogFixture.snapshot());
  const idle = page => page.waitForFunction(() => window.catalogModule.fileResources.usedBytes === 65536);
  async function publish(page, memberId, size) {
    const source = await page.evaluate(({ memberId, size }) => window.catalogFixture.payload(memberId, size), { memberId, size });
    assert.ok(source);
    await page.waitForFunction(source => window.catalogFixture.changes.some(e => e.state === 'acknowledged'
      && e.source.sourceId === source.sourceId), source);
    return source;
  }
  async function delivered(page, request) {
    await page.waitForFunction(request => window.catalogFixture.transfers.some(e => e.state === 'delivered'
      && e.catalogRequest?.requestId === request.requestId), request);
    const result = await page.evaluate(request => {
      const s = window.catalogFixture, transfer = s.transfers.find(e => e.state === 'delivered' && e.catalogRequest?.requestId === request.requestId);
      return s.deliveries.find(e => e.transferId === transfer.transferId);
    }, request);
    const expected = createHash('sha256').update(Uint8Array.from({ length: request.sizeBytes }, (_, i) => (i * 31 + Math.floor(i / 251)) & 255)).digest('hex');
    assert.equal(result.bytes, request.sizeBytes); assert.equal(result.sha256, expected); return result;
  }
  async function texts() {
    for (const [from, to] of [[a, b], [b, a], [a, c], [c, a]]) {
      const message = await from.evaluate(() => window.catalogFixture.rtc.sendText('directory pressure text').message);
      await from.waitForFunction(id => window.catalogFixture.sent.some(e => e.id === id
        && e.recipients.every(r => r.status === 'confirmed')), message.id);
      await to.evaluate(() => window.catalogFixture.rtc.textReads.capture());
      const memberId = await to.evaluate(() => window.catalogFixture.selfId);
      await from.waitForFunction(({ sequence, memberId }) => window.catalogFixture.reads?.some(e => e.sequence === sequence
        && e.memberId === memberId), { sequence: message.sequence, memberId });
    }
  }
  const payload = await publish(a, 'b', 4 * 1024 * 1024 + 17);
  const reverse = await publish(b, 'a', 0);
  const fast = await publish(a, 'c', 2 * 1024 * 1024 + 31);
  await publish(c, 'a', 0);
  await b.evaluate(() => { window.catalogFixture.holdWrites = true; });
  const request = await b.evaluate(source => window.catalogFixture.rtc.files.content('a').request(source), payload);
  assert.ok(request);
  await b.waitForFunction(() => window.catalogFixture.gates.size === 1);
  report.heldPayload = await snapshot(b);
  assert.equal(report.heldPayload.active.length, 1);
  assert.equal(report.heldPayload.active[0].state, 'transferring');
  assert.ok(report.heldPayload.stats.binary > 0);
  // The write gate may be reached while the sender still has window credit.
  // Observe all complete chunks allowed by the initial credit before loading.
  await b.waitForFunction(() => {
    const s = window.catalogFixture, accept = s.frames.find(e => e.direction === 'send' && e.frame.type === 'file-accept')?.frame;
    const offer = s.frames.find(e => e.direction === 'receive' && e.frame.type === 'file-offer')?.frame;
    return accept && offer && s.receivedBinaryBytes + offer.chunkBytes > accept.sendLimitBytes;
  });
  await a.waitForFunction(() => window.catalogFixture.channelFor('b').bufferedAmount === 0);

  report.nativeLoad = await a.evaluate(reverse => {
    const s = window.catalogFixture, channel = s.channelFor('b'), load = channel.fillNativeQueue();
    const catalog = s.rtc.files.catalog('b');
    const cancelled = catalog.publish({ sourceId: crypto.randomUUID(), name: 'cancel-before-send.bin', sizeBytes: 0, mediaType: '' });
    const wasSent = s.changes.some(e => e.source.sourceId === cancelled.sourceId && e.state === 'sent');
    const revoked = catalog.cancelPending();
    s.batch('b', 33);
    const content = s.rtc.files.content('b').request(reverse);
    return { load, cancelled, wasSent, revoked, request: content, atReturn: channel.bufferedAmount,
      requestSent: s.requestChanges.some(e => e.request.requestId === content.requestId),
      catalogSent: s.jobs.get('b').confirmed, secondPending: catalog.publish({ sourceId: crypto.randomUUID(), name: 'blocked.bin', sizeBytes: 0, mediaType: '' }) };
  }, reverse);
  const fullControlQueueBytes = 512 * 1024 + 16 * 1024;
  assert.equal(report.nativeLoad.load.before, 0); assert.equal(report.nativeLoad.load.after, fullControlQueueBytes);
  assert.equal(report.nativeLoad.atReturn, fullControlQueueBytes); assert.equal(report.nativeLoad.wasSent, false);
  assert.equal(report.nativeLoad.revoked, true); assert.equal(report.nativeLoad.requestSent, false);
  assert.equal(report.nativeLoad.catalogSent, 0); assert.equal(report.nativeLoad.secondPending, null);
  await waitBatch(0, 'b', 33);
  report.reverseDelivery = await delivered(a, report.nativeLoad.request);
  await a.waitForFunction(({ atMs, generation }) => window.catalogFixture.lowEvents.some(e => e.trusted
    && e.atMs >= atMs && e.bytes <= 32768 && e.label === 'transfer-file-v1' && e.remoteGeneration === generation),
  { atMs: report.nativeLoad.load.atMs, generation: reverse.sourceGeneration });
  assert.equal(await b.evaluate(source => window.catalogFixture.received.some(e => e.source.sourceId === source.sourceId), report.nativeLoad.cancelled), false);
  check('native-high-water-queue-defers-catalog-and-content-intent-revokes-unsent-and-recovers-on-trusted-low', report.nativeLoad.load);

  const fastRequest = await c.evaluate(source => window.catalogFixture.rtc.files.content('a').request(source), fast);
  await a.evaluate(() => window.catalogFixture.batch('c', 40));
  await b.evaluate(() => window.catalogFixture.batch('a', 40));
  await waitBatch(0, 'c', 40); await waitBatch(1, 'a', 40);
  await texts();
  report.catalogDuringPayload = await Promise.all(pages.map(snapshot));
  assert.equal(report.catalogDuringPayload[1].deliveries.length, 0);
  assert.equal(report.catalogDuringPayload[1].active.length, 1);
  assert.equal(report.catalogDuringPayload[1].sources.a.remote.length, 34);
  assert.equal(report.catalogDuringPayload[0].sources.b.remote.length, 41);
  assert.equal(report.catalogDuringPayload[2].sources.a.remote.length, 41);
  check('native-33-and-40-catalogs-and-bidirectional-text-ACK-read-complete-before-active-payload');

  await b.evaluate(() => { const s = window.catalogFixture; s.fault.ack = true; s.releaseWrites(); });
  await b.waitForFunction(() => window.catalogFixture.statsContent.writtenBytes > 0 && window.catalogFixture.gates.size === 1);
  await a.evaluate(() => { window.catalogFixture.batch('b', 40); window.catalogFixture.batch('c', 40); });
  await b.waitForFunction(() => window.catalogFixture.fault.attempts > 0);
  await waitBatch(0, 'c', 40);
  report.fastDelivery = await delivered(c, fastRequest);
  const blocked = await snapshot(a);
  assert.deepEqual(blocked.jobs.b, { next: 1, confirmed: 0 });
  assert.equal((await snapshot(b)).deliveries.length, 0);
  await texts();
  check('slow-peer-ACK-and-sink-do-not-block-other-peer-directory-payload-or-text', report.fastDelivery);
  await b.evaluate(() => { window.catalogFixture.fault.ack = false; }); // Natural retry; no synthetic wake.
  await waitBatch(0, 'b', 40);
  await b.evaluate(() => window.catalogFixture.releaseWrites(true));
  report.delivery = await delivered(b, request);
  for (const page of pages) await idle(page);
  check('native-OperationError-retry-and-gated-payload-recover-with-independent-Node-SHA256', report.delivery);

  report.samples = await Promise.all(pages.map(snapshot));
  for (const sample of report.samples) {
    assert.equal(sample.errors.length, 0); assert.equal(sample.iframes, 0);
    assert.equal(sample.requests, 0); assert.equal(sample.receiving, 0); assert.equal(sample.timers.length, 0);
    assert.equal(sample.reservedBytes, 65536); assert.ok(sample.stats.maxPending <= 1);
    assert.ok(sample.stats.maxFrameBytes <= 16384); assert.ok(sample.stats.maxBufferedBytes <= fullControlQueueBytes);
    assert.ok(sample.frames.every(e => e.frame.version === 5));
    assert.ok(sample.frames.filter(e => e.direction === 'receive').every(e => e.trusted));
    assert.ok(Object.keys(sample.fileReads).every(name => name.startsWith('payload-')));
  }
  assert.equal(report.samples[0].content.sinkCreates, 1);
  assert.equal(report.samples[1].content.sinkCreates, 1);
  assert.equal(report.samples[2].content.sinkCreates, 1);
  check('only-selected-payloads-read-and-create-sinks-current-requests-zero-after-delivery');

  // Same native queue load now rejects a queued close by explicit cancellation.
  report.closeRevocation = await a.evaluate(source => {
    const s = window.catalogFixture, channel = s.channelFor('b'), load = channel.fillNativeQueue(), catalog = s.rtc.files.catalog('b');
    const close = catalog.close(source), revoked = catalog.cancelPending();
    return { load, close, revoked, busy: catalog.busy };
  }, payload);
  assert.equal(report.closeRevocation.load.after, fullControlQueueBytes); assert.equal(report.closeRevocation.close, true);
  assert.equal(report.closeRevocation.revoked, true); assert.equal(report.closeRevocation.busy, false);
  await a.waitForFunction(() => window.catalogFixture.channelFor('b').bufferedAmount === 0);
  assert.ok(await b.evaluate(source => window.catalogFixture.rtc.files.catalog('a').remoteSources.some(e => e.sourceId === source.sourceId), payload));
  check('native-high-water-cancelled-close-retains-source-without-new-content');

  // Actual configured 30 s catalog and 15 s request deadlines run together.
  await b.evaluate(() => { window.catalogFixture.fault.ack = true; });
  await a.evaluate(() => { window.catalogFixture.holdOffers = true; window.catalogFixture.deadlineStart = performance.now(); window.catalogFixture.batch('b', 2); });
  const timedRequest = await c.evaluate(source => {
    const s = window.catalogFixture; s.requestStart = performance.now(); return s.rtc.files.content('a').request(source);
  }, fast);
  await c.waitForFunction(request => window.catalogFixture.requestChanges.some(e => e.request.requestId === request.requestId
    && e.state === 'timed-out'), timedRequest, { timeout: 20000 });
  await a.waitForFunction(request => !window.catalogFixture.requests.has(request.requestId), timedRequest);
  report.requestDeadline = await c.evaluate(() => ({ elapsedMs: performance.now() - window.catalogFixture.requestStart,
    timers: window.catalogFixture.timerEvents.filter(e => e.ms === 15000), reservedBytes: window.catalogModule.fileResources.usedBytes }));
  assert.ok(report.requestDeadline.timers.some(e => e.elapsedMs >= 15000));
  assert.equal(report.requestDeadline.reservedBytes, 65536);
  await texts();
  await a.waitForFunction(() => window.catalogFixture.stopped.includes('b'), null, { timeout: 20000 });
  report.catalogDeadline = await a.evaluate(() => ({ elapsedMs: performance.now() - window.catalogFixture.deadlineStart,
    timers: window.catalogFixture.timerEvents.filter(e => e.ms === 30000), readyOther: window.catalogFixture.rtc.files.ready('c'),
    busy: window.catalogFixture.catalogs.get('b').busy, sources: window.catalogFixture.catalogs.get('b').localSources.length }));
  assert.ok(report.catalogDeadline.timers.some(e => e.elapsedMs >= 30000));
  assert.equal(report.catalogDeadline.readyOther, true); assert.equal(report.catalogDeadline.busy, false); assert.equal(report.catalogDeadline.sources, 0);
  await texts();
  check('real-15-second-request-and-30-second-catalog-deadlines-release-responsibility-isolate-peer-and-preserve-text', {
    requestMs: report.requestDeadline.elapsedMs, catalogMs: report.catalogDeadline.elapsedMs });

  // An adversarial peer bypasses its public one-request API. Real native frames
  // create one remote wait plus 12 rejected requests whose sends are backpressured.
  await a.evaluate(() => { const s = window.catalogFixture; s.fault.type = 'file-source-reject'; s.fault.name = 'OperationError'; });
  report.queueRequests = await c.evaluate(request => {
    const s = window.catalogFixture, channel = s.channelFor('a'), frames = [];
    for (let i = 1; i <= 13; i++) {
      const frame = { ...request, requestId: crypto.randomUUID(), requestSequence: request.requestSequence + i };
      channel.send(JSON.stringify(frame)); frames.push(frame);
    }
    return frames;
  }, timedRequest);
  await a.waitForFunction(requests => requests.every(request => window.catalogFixture.frames.some(e => e.direction === 'receive'
    && e.frame.type === 'file-source-request' && e.frame.requestId === request.requestId)), report.queueRequests);
  report.fullControlQueue = await a.evaluate(() => ({ ready: window.catalogFixture.rtc.files.ready('c'),
    remoteWaits: window.catalogFixture.requests.size, attempted: window.catalogFixture.fault.attempts,
    timers: [...window.catalogFixture.timers.values()] }));
  assert.equal(report.fullControlQueue.ready, true); assert.equal(report.fullControlQueue.remoteWaits, 1);
  assert.equal(report.fullControlQueue.timers.length, 1);
  await c.evaluate(request => { const s = window.catalogFixture;
    s.channelFor('a').send(JSON.stringify({ ...request, requestId: crypto.randomUUID(), requestSequence: request.requestSequence + 14 }));
  }, timedRequest);
  await a.waitForFunction(() => window.catalogFixture.stopped.includes('c'));
  assert.equal(await a.evaluate(() => window.catalogFixture.requests.size + window.catalogFixture.timers.size), 0);
  await texts();
  check('native-adversarial-requests-fill-12-control-slots-thirteenth-reject-stops-files-and-releases-wait');

  // A non-retryable send exception on the remaining native file channel leaves text alive.
  await b.evaluate(() => { const s = window.catalogFixture; s.fault.type = 'file-source-add'; s.fault.name = 'NetworkError';
    try { s.payload('c', 0); } catch (error) { s.expectedSendError = error.name; } });
  await b.waitForFunction(() => window.catalogFixture.stopped.includes('c'));
  await texts();
  check('native-send-exception-clears-file-responsibility-with-bidirectional-text-retained');
  report.afterFaults = await Promise.all(pages.map(snapshot));
  for (const sample of report.afterFaults) {
    assert.equal(sample.reservedBytes, 0); assert.equal(sample.requests, 0); assert.equal(sample.receiving, 0);
    assert.equal(sample.timers.length, 0); assert.equal(sample.active.length, 0); assert.equal(sample.iframes, 0);
    assert.ok(Object.values(sample.sources).every(source => source.local.length === 0 && source.remote.length === 0 && !source.busy));
  }
  assert.equal(report.errors.length, 0);
}
