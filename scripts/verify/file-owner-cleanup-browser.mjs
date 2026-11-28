import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Executed inside each isolated document. Gates control only the supplied sink;
// production session/RTC identity, tasks, budget and timer behavior stay intact.
export function setupFileOwnerCleanup() {
  const s = window.catalogFixture;
  s.sinkRecords = new Map(); s.cancelResults = {}; s.cancelPromises = {};
  s.releaseSinkGates = () => {
    for (const record of s.sinkRecords.values()) {
      record.releasing = true;
      for (const resolve of record.gates.values()) resolve();
      record.gates.clear();
    }
  };
  // Both the lower-level owner probe and receiver-owner selection use this
  // same controlled sink. Its key may be a local intent before transfer exists.
  s.prepareCleanupSink = async (identity, key) => {
    const control = s.nextSinkControl ?? {}; s.nextSinkControl = null;
    const record = { identity, key, transferId: identity.transferId, control, events: [], gates: new Map(), bytes: 0, accept: 'pending' };
    s.sinkRecords.set(key, record);
    const mark = name => record.events.push({ name, atMs: performance.now() });
    const gate = async name => {
      if (!control[name] || record.releasing) return;
      mark(`${name}-pending`);
      await new Promise(resolve => record.gates.set(name, resolve));
      record.gates.delete(name); mark(`${name}-released`);
    };
    s.statsContent.sinkCreates++; mark('factory-started');
    const hash = window.catalogModule.createFileIntegrity(identity.sizeBytes); await hash.ready;
    await gate('opening'); mark('factory-returned');
    return {
      get writtenBytes() { return record.bytes; },
      async write(offset, bytes) {
        if (offset !== record.bytes) throw new Error('Noncontiguous cleanup sink');
        mark('write-started'); await gate('write');
        hash.update(offset, bytes); record.bytes += bytes.byteLength;
        s.statsContent.writtenBytes += bytes.byteLength; mark('write-finished');
      },
      async close() {
        const sha256 = hash.finish(); hash.dispose(); mark('close');
        const selected = record.intentId && s.receiver?.records().find(e => e.intentId === record.intentId);
        record.transferId ??= selected?.transferId;
        s.deliveries.push({ intentId: record.intentId, transferId: record.transferId, request: selected?.request, bytes: record.bytes, sha256 });
        return { sizeBytes: record.bytes };
      },
      async abort() {
        mark('abort-started'); await gate('abort'); hash.dispose(); s.statsContent.sinkAborts++;
        if (control.failAbort) { mark('abort-failed'); throw new DOMException('Injected sink abort failure', 'NotReadableError'); }
        mark('abort-finished');
      },
    };
  };
  s.acceptIncoming = event => {
    void s.rtc.files.accept(event.memberId, event.transferId, offer => s.prepareCleanupSink(offer, event.transferId))
      .then(() => { s.sinkRecords.get(event.transferId).accept = 'fulfilled'; }, error => {
        const record = s.sinkRecords.get(event.transferId);
        record.accept = 'rejected'; record.acceptError = { name: error.name, message: error.message };
        s.errors.push({ phase: 'accept', transferId: event.transferId, ...record.acceptError });
      });
  };
  s.trackCancel = (name, promise) => {
    s.cancelPromises[name] = promise; s.cancelResults[name] = { status: 'pending' };
    void promise.then(() => { s.cancelResults[name] = { status: 'fulfilled' }; }, error => {
      s.cancelResults[name] = { status: 'rejected', name: error.name, message: error.message };
    });
  };
  s.cleanupView = () => ({
    resources: window.catalogModule.fileResources.usedBytes, cancels: s.cancelResults, errors: s.errors,
    sinks: [...s.sinkRecords.values()].map(r => ({ key: r.key, intentId: r.intentId, transferId: r.transferId, control: r.control, events: r.events,
      gates: [...r.gates.keys()], bytes: r.bytes, accept: r.accept, acceptError: r.acceptError })),
    current: { sources: [...s.catalogs].map(([memberId, catalog]) => ({ memberId,
      local: catalog.localSources, remote: catalog.remoteSources, busy: catalog.busy })),
    requests: [...s.requests.values()], receiving: [...s.receiving.values()], active: [...s.active.values()],
    received: s.received.length, changed: s.changes.length, stopped: s.stopped.length,
    transfers: s.transfers.length, requestChanges: s.requestChanges.length },
  });
}

export async function verifyFileOwnerCleanup({ pages, report, check, scenario }) {
  const { stage, failAbort } = scenario, receiver = stage === 'write' ? 0 : 1, sender = 1 - receiver;
  const pair = pages.slice(0, 2), id = index => index === 0 ? 'a' : 'b', other = index => id(1 - index);
  const receivePage = pair[receiver], sendPage = pair[sender];
  report.scenario = { ...scenario, sender: id(sender), receiver: id(receiver) };
  async function publish(index, size) {
    const source = await pair[index].evaluate(({ memberId, size }) => window.catalogFixture.payload(memberId, size),
      { memberId: other(index), size });
    assert.ok(source);
    await pair[index].waitForFunction(source => window.catalogFixture.changes.some(e => e.operation === 'add'
      && e.state === 'acknowledged' && e.source.sourceId === source.sourceId), source);
    return source;
  }
  async function request(index, source) {
    const intent = await pair[index].evaluate(({ memberId, source }) => window.catalogFixture.rtc.files.content(memberId).request(source),
      { memberId: other(index), source });
    assert.ok(intent); return intent;
  }
  async function gate(transferId, name) {
    await receivePage.waitForFunction(({ transferId, name }) => window.catalogFixture.sinkRecords.get(transferId)?.gates.has(name),
      { transferId, name });
  }
  async function release(transferId, name) {
    await receivePage.evaluate(({ transferId, name }) => {
      const record = window.catalogFixture.sinkRecords.get(transferId), resolve = record.gates.get(name);
      if (!resolve) throw new Error(`Missing ${name} gate`);
      record.control[name] = false; resolve();
    }, { transferId, name });
  }
  const view = () => receivePage.evaluate(() => window.catalogFixture.cleanupView());
  async function textBothWays() {
    const receipts = [];
    for (const index of [0, 1]) {
      const message = await pair[index].evaluate(() => window.catalogFixture.rtc.sendText('cleanup barrier remains independent').message);
      assert.ok(message);
      await pair[index].waitForFunction(messageId => window.catalogFixture.sent.some(e => e.id === messageId
        && e.recipients.every(r => r.status === 'confirmed')), message.id);
      await pair[1 - index].waitForFunction(messageId => window.catalogFixture.text.some(e => e.id === messageId), message.id);
      const target = message.recipients.find(r => r.memberId === other(index));
      await pair[1 - index].evaluate(() => window.catalogFixture.rtc.textReads.capture());
      await pair[index].waitForFunction(({ sequence, target }) => window.catalogFixture.reads?.some(e =>
        e.sequence === sequence && e.memberId === target.memberId && e.peerConnectionId === target.peerConnectionId),
      { sequence: message.sequence, target });
      receipts.push({ messageId: message.id, sequence: message.sequence, ...target });
    }
    return receipts;
  }
  const thirdGenerations = () => Promise.all(pages.map(page => page.evaluate(() => { const s = window.catalogFixture;
    return Object.fromEntries(s.ids.filter(memberId => memberId !== s.selfId && (memberId === 'c' || s.selfId === 'c'))
      .map(memberId => [memberId, s.rtc.files.generations(memberId)])); })));
  const thirdBefore = await thirdGenerations();
  const source = await publish(sender, 1048593);
  await receivePage.evaluate(({ stage, failAbort }) => { window.catalogFixture.nextSinkControl = {
    opening: stage === 'opening', write: stage !== 'opening', abort: true, failAbort,
  }; }, scenario);
  const intent = await request(receiver, source);
  await receivePage.waitForFunction(() => window.catalogFixture.sinkRecords.size === 1);
  const transferId = await receivePage.evaluate(() => [...window.catalogFixture.sinkRecords.keys()][0]);
  await gate(transferId, stage === 'opening' ? 'opening' : 'write');
  report.initial = await view();
  const reservedBytes = report.initial.resources - 65536;
  assert.ok(reservedBytes > 0);
  for (const index of [0, 1]) await pair[index].evaluate(memberId => { const s = window.catalogFixture;
    s.old = { catalog: s.rtc.files.catalog(memberId), content: s.rtc.files.content(memberId), generations: s.rtc.files.generations(memberId) };
  }, other(index));
  assert.equal(await sendPage.evaluate(({ memberId, source }) => window.catalogFixture.rtc.files.catalog(memberId).close(source),
    { memberId: other(sender), source }), true);
  await sendPage.waitForFunction(source => window.catalogFixture.changes.some(e => e.operation === 'close'
    && e.state === 'acknowledged' && e.source.sourceId === source.sourceId), source);
  await receivePage.evaluate(({ memberId, transferId, intent }) => { const s = window.catalogFixture;
    s.trackCancel('beforeReplacement', s.rtc.files.cancel(memberId, transferId));
    s.trackCancel('contentHandle', s.old.content.cancel(intent));
  }, { memberId: other(receiver), transferId, intent });
  report.closeAcknowledged = await view();
  assert.equal(report.closeAcknowledged.resources, 65536 + reservedBytes);
  assert.equal(report.closeAcknowledged.cancels.beforeReplacement.status, 'pending');
  assert.equal(report.closeAcknowledged.cancels.contentHandle.status, 'pending');
  assert.equal(report.closeAcknowledged.current.sources.find(e => e.memberId === other(receiver)).remote.length, 0);
  assert.equal(report.closeAcknowledged.current.active.length, 0);
  assert.equal(report.closeAcknowledged.sinks[0].events.some(e => e.name === 'abort-started'), false);
  report.closeFrames = await sendPage.evaluate(source => window.catalogFixture.frames.filter(e =>
    (e.frame.type === 'file-source-close' && e.frame.sourceId === source.sourceId)
    || (e.direction === 'receive' && e.frame.type === 'file-source-ack' && e.frame.sourceGeneration === source.sourceGeneration)), source);
  assert.ok(report.closeFrames.some(e => e.direction === 'receive' && e.trusted && e.frame.catalogSequence === 2));
  check(`${stage}-close-ACK-precedes-async-cleanup-and-cancel-resolution`);
  if (stage === 'abort') { await release(transferId, 'write'); await gate(transferId, 'abort'); }

  for (const index of [0, 1]) await pair[index].evaluate(memberId => { const s = window.catalogFixture;
    s.rtc.members(s.members.filter(member => member.memberId !== memberId));
  }, other(index));
  await receivePage.waitForFunction(bytes => window.catalogModule.fileResources.usedBytes === bytes + 32768, reservedBytes);
  await sendPage.waitForFunction(() => window.catalogModule.fileResources.usedBytes === 32768);
  for (const page of [...pair].reverse()) await page.evaluate(() => { const s = window.catalogFixture; s.rtc.members(s.members); });
  for (const index of [0, 1]) {
    await pair[index].waitForFunction(memberId => window.catalogFixture.rtc.files.ready(memberId), other(index));
    await pair[index].evaluate(memberId => { const s = window.catalogFixture; s.catalogs.set(memberId, s.rtc.files.catalog(memberId)); }, other(index));
  }
  report.replacement = await Promise.all(pair.map((page, index) => page.evaluate(memberId => { const s = window.catalogFixture;
    return { old: s.old.generations, current: s.rtc.files.generations(memberId),
      oldSources: s.old.catalog.localSources.length + s.old.catalog.remoteSources.length };
  }, other(index))));
  for (const e of report.replacement) {
    assert.notEqual(e.old.local, e.current.local); assert.notEqual(e.old.remote, e.current.remote); assert.equal(e.oldSources, 0);
  }
  await receivePage.evaluate(({ memberId, transferId }) => { const s = window.catalogFixture;
    s.trackCancel('retiredOwner', s.rtc.files.cancel(memberId, transferId));
  }, { memberId: other(receiver), transferId });
  assert.equal(await receivePage.evaluate(() => { const s = window.catalogFixture;
    return s.cancelPromises.beforeReplacement === s.cancelPromises.retiredOwner;
  }), true);
  const nextSource = await publish(sender, 1048631), reverseSource = await publish(receiver, 0);
  for (const page of pair) await page.evaluate(() => { window.catalogFixture.holdOffers = true; });
  const nextIntent = await request(receiver, nextSource), reverseIntent = await request(sender, reverseSource);
  for (const page of pair) await page.waitForFunction(() => window.catalogFixture.requests.size === 1 && window.catalogFixture.receiving.size === 1);
  report.waitingBeforeLateTask = await view();
  if (stage !== 'abort') { await release(transferId, stage); await gate(transferId, 'abort'); }
  await receivePage.waitForFunction(transferId => window.catalogFixture.sinkRecords.get(transferId).accept === 'fulfilled', transferId);
  report.waitingAfterLateTask = await view();
  assert.deepEqual(report.waitingAfterLateTask.current, report.waitingBeforeLateTask.current);
  assert.equal(report.waitingAfterLateTask.resources, 65536 + reservedBytes);
  for (const value of Object.values(report.waitingAfterLateTask.cancels)) assert.equal(value.status, 'pending');
  check(`${stage}-retired-cancel-keeps-original-barrier-late-task-preserves-new-waiting-requests`);

  await receivePage.evaluate(() => { window.catalogFixture.nextSinkControl = { write: true }; });
  const nextTransferId = await sendPage.evaluate(({ memberId, intent }) => { const s = window.catalogFixture;
    return s.rtc.files.content(memberId).offer(s.files.get(intent.sourceId), intent);
  }, { memberId: other(sender), intent: nextIntent });
  await gate(nextTransferId, 'write');
  await receivePage.waitForFunction(transferId => { const s = window.catalogFixture;
    return s.active.get(`${s.selfId === 'a' ? 'b' : 'a'}:receive`)?.transferId === transferId;
  }, nextTransferId);
  report.activeBeforeAbort = await view();
  await release(transferId, 'abort');
  await receivePage.waitForFunction(() => Object.values(window.catalogFixture.cancelResults).every(e => e.status !== 'pending'));
  report.activeAfterAbort = await view();
  assert.deepEqual(report.activeAfterAbort.current, report.activeBeforeAbort.current);
  assert.equal(report.activeAfterAbort.resources, report.activeBeforeAbort.resources - (failAbort ? 0 : reservedBytes));
  for (const value of Object.values(report.activeAfterAbort.cancels)) {
    assert.equal(value.status, failAbort ? 'rejected' : 'fulfilled');
    if (failAbort) assert.equal(value.name, 'NotReadableError');
  }
  if (failAbort) {
    assert.deepEqual(report.activeAfterAbort.errors, [{ memberId: other(receiver), transferId, name: 'NotReadableError' }]);
    report.expectedCleanupFailure = { memberId: id(receiver), transferId, name: 'NotReadableError', reservedBytes };
    report.admission = await receivePage.evaluate(memberId => { const s = window.catalogFixture, outcomes = {};
      const attempt = (name, fn) => { try { fn(); outcomes[name] = 'unexpectedly-admitted'; }
        catch (error) { outcomes[name] = { name: error.name, message: error.message }; } };
      for (const peerId of [memberId, 'c']) {
        attempt(`${peerId}-catalog-publish`, () => s.rtc.files.catalog(peerId).publish({ sourceId: crypto.randomUUID(), name: 'blocked.bin', sizeBytes: 0, mediaType: '' }));
        attempt(`${peerId}-content-request`, () => s.rtc.files.content(peerId).request(s.catalogs.get(memberId).remoteSources[0]));
        attempt(`${peerId}-accept`, () => s.rtc.files.accept(peerId, crypto.randomUUID(), () => { throw new Error('Unexpected sink allocation'); }));
      }
      return { ready: s.rtc.files.ready(memberId), outcomes };
    }, other(receiver));
    assert.equal(report.admission.ready, true);
    for (const result of Object.values(report.admission.outcomes)) assert.deepEqual(result,
      { name: 'InvalidStateError', message: 'File cleanup capacity is in use' });
  } else assert.deepEqual(report.activeAfterAbort.errors, []);
  check(`${stage}-${failAbort ? 'failed-abort-retains-budget-blocks-document-admission' : 'successful-abort-releases-exact-reservation'}-current-transfer-isolated`);
  report.textReceipts = await textBothWays();
  await release(nextTransferId, 'write');
  for (const page of pair) await page.waitForFunction(transferId => window.catalogFixture.transfers.some(e =>
    e.transferId === transferId && e.state === 'delivered'), nextTransferId);
  report.delivery = await receivePage.evaluate(transferId => window.catalogFixture.deliveries.find(e => e.transferId === transferId), nextTransferId);
  const digest = createHash('sha256').update(Uint8Array.from({ length: nextSource.sizeBytes },
    (_, i) => (i * 31 + Math.floor(i / 251)) & 255)).digest('hex');
  assert.equal(report.delivery.bytes, nextSource.sizeBytes); assert.equal(report.delivery.sha256, digest);
  assert.equal(await receivePage.evaluate(transferId => window.catalogFixture.deliveries.some(e => e.transferId === transferId), transferId), false);
  for (const [index, source] of [[sender, nextSource], [receiver, reverseSource]]) {
    assert.equal(await pair[index].evaluate(({ memberId, source }) => window.catalogFixture.catalogs.get(memberId).close(source),
      { memberId: other(index), source }), true);
    await pair[index].waitForFunction(source => window.catalogFixture.changes.some(e => e.state === 'acknowledged'
      && e.operation === 'close' && e.source.sourceId === source.sourceId), source);
  }
  const retained = failAbort ? reservedBytes : 0;
  await receivePage.waitForFunction(bytes => { const s = window.catalogFixture;
    return window.catalogModule.fileResources.usedBytes === 65536 + bytes && !s.active.size && !s.requests.size && !s.receiving.size && !s.timers.size;
  }, retained);
  report.textAfterDelivery = await textBothWays();
  assert.deepEqual(await thirdGenerations(), thirdBefore);
  report.finalSamples = await Promise.all(pages.map(page => page.evaluate(() => ({ ...window.catalogFixture.snapshot(),
    cleanup: window.catalogFixture.cleanupView(), openPC: window.catalogFixture.peerConnections.filter(pc => pc.connectionState !== 'closed').length,
    openChannels: window.catalogFixture.channels.filter(channel => channel.readyState !== 'closed').length }))));
  for (const [index, sample] of report.finalSamples.entries()) {
    assert.equal(sample.reservedBytes, 65536 + (index === receiver ? retained : 0));
    assert.equal(sample.openPC, 2); assert.equal(sample.openChannels, 4);
    assert.equal(sample.iframes, 0); assert.equal(sample.requests + sample.receiving + sample.timers.length, 0);
    assert.equal(sample.active.length, 0);
    assert.ok(sample.frames.filter(e => e.direction === 'receive').every(e => e.trusted));
    if (index !== receiver || !failAbort) assert.deepEqual(sample.errors, []);
  }
  assert.equal(report.errors.length, 0);
  report.identities = { source, intent, transferId, nextSource, nextIntent, nextTransferId, reverseSource, reverseIntent, reservedBytes };
  check(`${stage}-new-transfer-independent-SHA-precise-text-receipts-third-peer-and-resource-accounting`);
}
