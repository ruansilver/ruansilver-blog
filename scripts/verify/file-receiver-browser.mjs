import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// The sink is a bounded incrementally hashed observer, not a browser download.
export function setupFileReceiverBrowser() {
  const s = window.catalogFixture;
  s.receiverChanges = [];
  s.receiver = window.catalogModule.createFileReceiver(s.rtc.files, {
    changed: event => { s.receiverChanges.push(event); s.observeReceiverChange?.(event); }, cleanupError: error => { s.errors.push(error); s.observeReceiverCleanupError?.(error); },
  });
  s.select = (memberId, sourceId) => {
    const source = s.receiver.records().find(e => e.memberId === memberId && e.source.sourceId === sourceId && e.available)?.source;
    if (!source) throw new Error('Missing receiver directory entry');
    return s.receiver.select(memberId, source, async identity => {
      const intentId = s.receiver.get(memberId, identity).intentId;
      s.statsContent.sinkCreates++;
      const hash = window.catalogModule.createFileIntegrity(identity.sizeBytes); await hash.ready;
      let writtenBytes = 0;
      return {
        get writtenBytes() { return writtenBytes; },
        async write(offset, bytes) {
          if (offset !== writtenBytes) throw new Error('Noncontiguous receiver sink');
          if (s.holdWrites) await new Promise(resolve => s.gates.set(intentId, resolve));
          hash.update(offset, bytes); writtenBytes += bytes.byteLength; s.statsContent.writtenBytes += bytes.byteLength;
        },
        async close() {
          const view = s.receiver.get(memberId, identity), sha256 = hash.finish(); hash.dispose();
          s.deliveries.push({ intentId, transferId: view.transferId, request: view.request, bytes: writtenBytes, sha256 });
          return { sizeBytes: writtenBytes };
        },
        async abort() { hash.dispose(); s.statsContent.sinkAborts++; },
      };
    });
  };
}

export async function verifyFileReceiverBrowser({ pages, report, check }) {
  const [a, b, c] = pages;
  const snapshot = page => page.evaluate(() => { const s = window.catalogFixture; return { ...s.snapshot(),
    receiverRecords: s.receiver.records(), receiverActive: s.receiver.activeCount, receiverChanges: s.receiverChanges }; });
  const select = (page, memberId, sourceId) => page.evaluate(({ memberId, sourceId }) => window.catalogFixture.select(memberId, sourceId), { memberId, sourceId });
  async function submit(page, count, targets, size) {
    const ids = await page.evaluate(({ count, targets, size }) => {
      const s = window.catalogFixture;
      const batch = Array.from({ length: count }, (_, i) => ({ sourceId: crypto.randomUUID(), file: new File([
        Uint8Array.from({ length: i === count - 1 ? size : 19 }, (_, j) => (j * 31 + Math.floor(j / 251)) & 255)],
      i < 2 ? 'same.bin' : `receiver-${count}-${i}.bin`, { type: 'application/octet-stream' }) }));
      const result = s.sender.submit(batch, targets);
      if (result.admitted.length !== count || result.retained.length) throw new Error('Sender did not admit batch');
      return result.admitted;
    }, { count, targets, size });
    await page.waitForFunction(({ ids, targets }) => ids.every(id => targets.every(memberId =>
      window.catalogFixture.sender.get(id)?.targets.some(t => t.memberId === memberId && t.notification === 'notified'))), { ids, targets });
    return ids;
  }
  async function delivered(page, choice) {
    await page.waitForFunction(choice => { const s = window.catalogFixture, e = s.receiver.get(choice.memberId, choice.source);
      return e?.intentId === choice.intentId && e.state === 'delivered' && e.cleanup === 'complete'; }, choice);
    const value = await page.evaluate(choice => window.catalogFixture.deliveries.find(e => e.intentId === choice.intentId), choice);
    const expected = createHash('sha256').update(Uint8Array.from({ length: choice.source.sizeBytes }, (_, j) => (j * 31 + Math.floor(j / 251)) & 255)).digest('hex');
    assert.equal(value.bytes, choice.source.sizeBytes); assert.equal(value.sha256, expected);
    assert.deepEqual(value.request, choice.request); return value;
  }
  report.textReceipts = [];
  async function texts() {
    for (const [from, to] of [[a, b], [b, a], [a, c], [c, a]]) {
      const message = await from.evaluate(() => window.catalogFixture.rtc.sendText('receiver owner exact text receipt').message);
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
      report.textReceipts.push({ messageId: message.id, sequence: message.sequence, ...recipient, status: 'confirmed' });
    }
  }
  const forward = await submit(a, 33, ['b', 'c'], 3 * 1024 * 1024 + 53), reverse = await submit(b, 40, ['a'], 0);
  report.beforeSelection = await Promise.all(pages.map(snapshot));
  for (const [index, count] of [40, 33, 33].entries()) {
    const sample = report.beforeSelection[index];
    assert.equal(sample.receiverRecords.length, count); assert.equal(sample.receiverActive, 0);
    assert.equal(sample.stats.reads, 0); assert.equal(sample.stats.wasmInstantiations, 0); assert.equal(sample.stats.binary, 0);
    assert.equal(sample.content.sinkCreates, 0); assert.equal(sample.transfers, 0); assert.equal(sample.iframes, 0);
    assert.equal(sample.reservedBytes, 65536); assert.equal(sample.timers.length, 0);
    assert.equal(sample.receiverRecords.filter(e => e.source.name === 'same.bin').length, 2);
  }
  check('native-33-and-40-full-receiver-directories-same-names-zero-read-hash-sink-iframe-before-selection');
  await b.evaluate(() => { window.catalogFixture.holdWrites = true; });
  const selected = await select(b, 'a', forward.at(-1)), zero = await select(a, 'b', reverse.at(-1));
  await b.waitForFunction(() => window.catalogFixture.gates.size === 1);
  report.zero = await delivered(a, zero);
  const fast = await select(c, 'a', forward.at(-1)); report.fast = await delivered(c, fast);
  await texts();
  assert.equal((await snapshot(b)).deliveries.length, 0);
  check('native-select-last-source-both-directions-zero-byte-and-fast-peer-SHA-while-other-writer-waits');
  const blocked = await b.evaluate(id => { const s = window.catalogFixture, before = s.statsContent.sinkCreates;
    const choice = s.select('a', id); return { before, after: s.statsContent.sinkCreates, choice }; }, forward[0]);
  assert.equal(blocked.choice.state, 'queued'); assert.equal(blocked.choice.request, undefined); assert.equal(blocked.before, blocked.after);
  await b.evaluate(() => window.catalogFixture.releaseWrites(true)); report.slow = await delivered(b, selected);
  const ready = await b.evaluate(choice => window.catalogFixture.receiver.get(choice.memberId, choice.source), blocked.choice);
  assert.equal(ready.state, 'ready'); assert.equal(ready.intentId, blocked.choice.intentId); assert.equal(ready.request, undefined);
  await b.evaluate(choice => window.catalogFixture.receiver.cancel(choice.memberId, choice.intentId), ready);
  for (const page of pages) await page.waitForFunction(() => window.catalogModule.fileResources.usedBytes === 65536);
  report.afterSelection = await Promise.all(pages.map(snapshot));
  assert.deepEqual(Object.keys(report.afterSelection[0].fileReads), ['receiver-33-32.bin']);
  assert.ok(report.afterSelection[1].receiverRecords.slice(1, -1).every(e => e.state === 'idle'));
  assert.equal(report.afterSelection[1].receiverRecords[0].state, 'cancelled');
  for (const sample of report.afterSelection) {
    assert.equal(sample.receiverActive, 0); assert.equal(sample.content.sinkCreates, 1); assert.equal(sample.content.sinkAborts, 1);
    assert.equal(sample.errors.length, 0); assert.equal(sample.timers.length, 0); assert.equal(sample.requests, 0); assert.equal(sample.receiving, 0);
    assert.ok(sample.frames.filter(e => e.direction === 'receive').every(e => e.trusted));
    assert.ok(sample.stats.maxPending <= 1 && sample.stats.maxBufferedBytes <= 512 * 1024 + 16 * 1024);
  }
  check('native-unselected-sources-stay-idle-single-preparation-admission-and-session-cleanup-return-to-control-budget');
  const again = await select(b, 'a', forward.at(-1)); report.again = await delivered(b, again);
  assert.notEqual(again.intentId, selected.intentId); assert.notEqual(again.request.requestId, selected.request.requestId);
  assert.equal(again.request.requestSequence, selected.request.requestSequence + 1);
  assert.deepEqual(again.source, selected.source);
  check('native-explicit-reselection-has-new-request-same-full-source-and-independent-SHA');
  await b.evaluate(() => { window.catalogFixture.holdWrites = true; });
  const cancelling = await select(b, 'a', forward.at(-1)); await b.waitForFunction(() => window.catalogFixture.gates.size === 1);
  await b.evaluate(choice => { const s = window.catalogFixture; s.cancelled = false;
    s.cancellation = s.receiver.cancel(choice.memberId, choice.intentId).then(() => { s.cancelled = true; }); }, cancelling);
  await b.waitForFunction(choice => window.catalogFixture.receiver.get(choice.memberId, choice.source)?.cleanup === 'pending', cancelling);
  assert.equal(await b.evaluate(() => window.catalogFixture.cancelled), false);
  assert.ok((await snapshot(b)).reservedBytes > 65536);
  await texts(); await b.evaluate(() => window.catalogFixture.releaseWrites(true)); await b.evaluate(() => window.catalogFixture.cancellation);
  const cancelled = await b.evaluate(choice => window.catalogFixture.receiver.get(choice.memberId, choice.source), cancelling);
  assert.equal(cancelled.state, 'cancelled'); assert.equal(cancelled.cleanup, 'complete'); assert.equal(cancelled.available, true);
  check('native-explicit-cancel-waits-for-writer-keeps-source-selectable-and-preserves-exact-text');
  await a.evaluate(id => window.catalogFixture.sender.close(id), forward.at(-1));
  for (const page of [b, c]) await page.waitForFunction(id => !window.catalogFixture.receiver.records().some(e => e.source.sourceId === id), forward.at(-1));
  await a.waitForFunction(id => !window.catalogFixture.sender.get(id), forward.at(-1));
  for (const page of pages) await page.waitForFunction(() => window.catalogModule.fileResources.usedBytes === 65536);
  report.samples = await Promise.all(pages.map(snapshot));
  assert.equal(report.samples[1].receiverRecords.length, 32); assert.equal(report.samples[2].receiverRecords.length, 32);
  assert.equal(report.samples[1].deliveries.length, 2); assert.equal(report.samples[2].deliveries.length, 1);
  for (const sample of report.samples) { assert.equal(sample.receiverActive, 0); assert.equal(sample.errors.length, 0); assert.equal(sample.timers.length, 0); }
  check('native-source-close-removes-both-targets-without-receiving-other-files-or-automatic-retry');
  report.localClose = {};
  report.localClose.unselected = await b.evaluate(async id => {
    const s = window.catalogFixture, source = s.receiver.records().find(e => e.source.sourceId === id).source;
    const before = { prepares: s.statsContent.sinkCreates, frames: s.frames.length };
    await s.receiver.close('a', source);
    const repeated = s.receiver.received('a', { operation: 'add', source });
    return { source, before, after: { prepares: s.statsContent.sinkCreates, frames: s.frames.length }, repeated,
      receiver: s.receiver.get('a', source), catalogPresent: s.rtc.files.catalog('a').remoteSources.some(e => e.sourceId === id) };
  }, forward[0]);
  const dismissed = report.localClose.unselected;
  assert.equal(dismissed.receiver, undefined); assert.equal(dismissed.catalogPresent, false); assert.equal(dismissed.repeated, false);
  assert.deepEqual(dismissed.after, dismissed.before);
  assert.equal(await c.evaluate(id => window.catalogFixture.receiver.records().some(e => e.source.sourceId === id && e.available), forward[0]), true);
  assert.equal(await a.evaluate(id => window.catalogFixture.sender.get(id).targets.find(e => e.memberId === 'b').notification, forward[0]), 'notified');
  check('native-local-close-unselected-removes-only-local-directory-with-zero-frames-or-download-preparation');

  await b.evaluate(() => { window.catalogFixture.holdWrites = true; });
  const closing = await select(b, 'a', forward[1]); await b.waitForFunction(() => window.catalogFixture.gates.size === 1);
  await b.evaluate(choice => {
    const s = window.catalogFixture; s.localClosed = false;
    s.localClosing = s.receiver.close(choice.memberId, choice.source);
    if (s.receiver.close(choice.memberId, choice.source) !== s.localClosing) throw new Error('Changed close cleanup owner');
    void s.localClosing.then(() => { s.localClosed = true; });
  }, closing);
  report.localClose.pending = await snapshot(b);
  assert.equal(await b.evaluate(() => window.catalogFixture.localClosed), false);
  const pending = report.localClose.pending.receiverRecords.find(e => e.source.sourceId === forward[1]);
  assert.equal(pending.available, false); assert.equal(pending.cleanup, 'pending');
  assert.ok(report.localClose.pending.reservedBytes > 65536);
  const independent = await select(c, 'a', forward[1]); report.localClose.otherTarget = await delivered(c, independent);
  await texts();
  await b.evaluate(() => window.catalogFixture.releaseWrites(true)); await b.evaluate(() => window.catalogFixture.localClosing);
  assert.equal(await b.evaluate(choice => window.catalogFixture.receiver.get(choice.memberId, choice.source), closing), undefined);
  const nextSource = await select(b, 'a', forward[2]); report.localClose.nextSource = await delivered(b, nextSource);
  await b.evaluate(choice => window.catalogFixture.receiver.close(choice.memberId, choice.source), nextSource);
  assert.equal(await b.evaluate(choice => window.catalogFixture.receiver.get(choice.memberId, choice.source), nextSource), undefined);
  for (const page of pages) await page.waitForFunction(() => window.catalogModule.fileResources.usedBytes === 65536);
  report.localClose.settled = await Promise.all(pages.map(snapshot));
  for (const sample of report.localClose.settled) { assert.equal(sample.receiverActive, 0); assert.equal(sample.errors.length, 0); assert.equal(sample.timers.length, 0); }
  check('native-local-close-active-awaits-writer-other-target-and-next-source-deliver-SHA-with-exact-text-receipts');

  for (const id of forward.slice(0, 3)) await a.evaluate(id => window.catalogFixture.sender.close(id), id);
  for (const page of [b, c]) await page.waitForFunction(ids => !window.catalogFixture.receiver.records().some(e => ids.includes(e.source.sourceId)), forward.slice(0, 3));
  await a.waitForFunction(ids => ids.every(id => !window.catalogFixture.sender.get(id)), forward.slice(0, 3));
  report.localClose.afterSenderClose = await Promise.all(pages.map(snapshot));
  assert.equal(report.localClose.afterSenderClose[1].receiverRecords.length, 29);
  assert.equal(report.localClose.afterSenderClose[2].receiverRecords.length, 29);
  for (const sample of report.localClose.afterSenderClose) assert.equal(sample.errors.length, 0);
  check('native-remote-close-after-local-dismissal-acknowledges-and-preserves-other-directory-entries');

  // A sender retry is a fresh directory identity; the old receiver writer
  // remains independently owned until its original cancellation settles.
  const retryId = (await submit(a, 1, ['b', 'c'], 2 * 1024 * 1024 + 31))[0];
  const successful = await select(c, 'a', retryId); report.retrySuccessfulTarget = await delivered(c, successful);
  await b.evaluate(() => { window.catalogFixture.holdWrites = true; });
  const oldChoice = await select(b, 'a', retryId);
  await b.waitForFunction(() => window.catalogFixture.gates.size === 1);
  await a.evaluate(id => window.catalogFixture.sender.cancel(id, 'b'), retryId);
  await b.waitForFunction(choice => window.catalogFixture.receiver.get(choice.memberId, choice.source)?.cleanup === 'pending', oldChoice);
  await a.waitForFunction(id => window.catalogFixture.sender.get(id).targets.every(t => t.cleanup === 'complete'), retryId);
  const beforeRetry = await Promise.all(pages.map(snapshot));
  const retry = await a.evaluate(id => { const s = window.catalogFixture;
    const successBefore = s.sender.get(id).targets.find(t => t.memberId === 'c');
    return { accepted: s.sender.retry(id, 'b'), duplicate: s.sender.retry(id, 'b'),
      delivered: s.sender.retry(id, 'c'), newcomer: s.sender.retry(id, 'new'), successBefore }; }, retryId);
  assert.equal(retry.accepted, true); assert.equal(retry.duplicate, false);
  assert.equal(retry.delivered, false); assert.equal(retry.newcomer, false);
  await a.waitForFunction(id => { const t = window.catalogFixture.sender.get(id).targets[0];
    return !t.retrying && t.notification === 'notified'; }, retryId);
  const afterRetry = await Promise.all(pages.map(snapshot));
  const oldRecord = afterRetry[1].receiverRecords.find(e => e.intentId === oldChoice.intentId);
  const newRecord = afterRetry[1].receiverRecords.find(e => e.source.sourceId === retryId && e.available);
  assert.equal(oldRecord.available, false); assert.equal(oldRecord.cleanup, 'pending');
  assert.equal(newRecord.state, 'idle'); assert.ok(newRecord.source.sourceSequence > oldChoice.source.sourceSequence);
  assert.equal(newRecord.source.sourceGeneration, oldChoice.source.sourceGeneration);
  for (let i = 0; i < pages.length; i++) {
    assert.equal(afterRetry[i].content.sinkCreates, beforeRetry[i].content.sinkCreates);
    assert.equal(afterRetry[i].stats.reads, beforeRetry[i].stats.reads);
    assert.equal(afterRetry[i].stats.wasmInstantiations, beforeRetry[i].stats.wasmInstantiations);
  }
  assert.deepEqual(await a.evaluate(id => window.catalogFixture.sender.get(id).targets[1], retryId), retry.successBefore);
  const retryQueued = await select(b, 'a', retryId);
  assert.equal(retryQueued.state, 'queued'); assert.equal(retryQueued.request, undefined);
  report.retryPending = { retry, oldRecord, newRecord, reservedBytes: afterRetry[1].reservedBytes };
  check('native-sender-retry-closes-old-source-new-directory-does-not-erase-writer-or-duplicate-successful-target');
  await b.evaluate(() => window.catalogFixture.releaseWrites(true));
  await b.waitForFunction(choice => !window.catalogFixture.receiver.get(choice.memberId, choice.source), oldChoice);
  const retryChoice = await select(b, 'a', retryId); report.retryDelivery = await delivered(b, retryChoice);
  assert.equal(retryChoice.intentId, retryQueued.intentId);
  assert.notEqual(retryChoice.intentId, oldChoice.intentId);
  assert.notEqual(retryChoice.request.requestId, oldChoice.request.requestId);
  assert.ok(retryChoice.request.requestSequence > oldChoice.request.requestSequence);
  await texts();
  await a.evaluate(id => window.catalogFixture.sender.close(id), retryId);
  for (const page of [b, c]) await page.waitForFunction(id => !window.catalogFixture.receiver.records().some(e => e.source.sourceId === id), retryId);
  for (const page of pages) await page.waitForFunction(() => window.catalogModule.fileResources.usedBytes === 65536);
  check('native-retry-explicit-new-selection-independent-SHA-and-exact-text-after-old-cleanup');

  const declineIds = await submit(a, 3, ['b', 'c'], 256 * 1024 + 17);
  const unchangedTarget = await a.evaluate(id => window.catalogFixture.sender.get(id).targets.find(t => t.memberId === 'b'), declineIds[0]);
  report.localDecline = {};
  report.localDecline.unselected = await b.evaluate(id => {
    const s = window.catalogFixture, source = s.receiver.records().find(e => e.source.sourceId === id).source;
    const sample = () => ({ prepares: s.statsContent.sinkCreates, reads: s.stats.reads, frames: s.frames.length,
      bytes: window.catalogModule.fileResources.usedBytes, active: s.receiver.activeCount });
    const before = sample(), accepted = s.receiver.decline('a', source), duplicate = s.receiver.decline('a', source);
    return { source, accepted, duplicate, before, after: sample(), view: s.receiver.get('a', source),
      catalogPresent: s.rtc.files.catalog('a').remoteSources.some(e => e.sourceId === id) };
  }, declineIds[0]);
  const local = report.localDecline.unselected;
  assert.equal(local.accepted, true); assert.equal(local.duplicate, true); assert.deepEqual(local.before, local.after);
  assert.equal(local.catalogPresent, true); assert.equal(local.view.state, 'declined'); assert.equal(local.view.cleanup, 'none');
  assert.equal(local.view.request, undefined); assert.equal(local.view.intentId, undefined); assert.equal(local.view.available, true);
  assert.equal(await c.evaluate(id => window.catalogFixture.receiver.records().find(e => e.source.sourceId === id).state, declineIds[0]), 'idle');
  check('native-local-decline-keeps-exact-directory-with-zero-frames-preparation-or-new-reservation');

  const otherTarget = await select(c, 'a', declineIds[0]); report.localDecline.otherTarget = await delivered(c, otherTarget);
  await b.evaluate(() => { window.catalogFixture.holdWrites = true; });
  const blockedChoice = await select(b, 'a', declineIds[2]); await b.waitForFunction(() => window.catalogFixture.gates.size === 1);
  await b.evaluate(choice => {
    const s = window.catalogFixture; s.declineCancelled = false;
    s.declineCancellation = s.receiver.cancel(choice.memberId, choice.intentId);
    void s.declineCancellation.then(() => { s.declineCancelled = true; });
  }, blockedChoice);
  report.localDecline.pending = await b.evaluate(({ choice, otherId }) => {
    const s = window.catalogFixture, before = s.receiver.get(choice.memberId, choice.source), frames = s.frames.length;
    const other = s.receiver.records().find(e => e.source.sourceId === otherId).source;
    const activeAccepted = s.receiver.decline(choice.memberId, choice.source), idleAccepted = s.receiver.decline('a', other);
    const queued = s.select('a', otherId);
    return { before, after: s.receiver.get(choice.memberId, choice.source), activeAccepted, idleAccepted,
      framesBefore: frames, framesAfter: s.frames.length, other: s.receiver.get('a', other), queued,
      settled: s.declineCancelled, bytes: window.catalogModule.fileResources.usedBytes };
  }, { choice: blockedChoice, otherId: declineIds[1] });
  const pendingDecline = report.localDecline.pending;
  assert.equal(pendingDecline.before.cleanup, 'pending'); assert.deepEqual(pendingDecline.before, pendingDecline.after);
  assert.equal(pendingDecline.activeAccepted, false); assert.equal(pendingDecline.idleAccepted, true);
  assert.equal(pendingDecline.other.state, 'queued'); assert.equal(pendingDecline.queued.request, undefined);
  assert.equal(pendingDecline.framesBefore, pendingDecline.framesAfter); assert.equal(pendingDecline.settled, false);
  assert.ok(pendingDecline.bytes > 65536);
  await texts();
  assert.deepEqual(await a.evaluate(id => window.catalogFixture.sender.get(id).targets.find(t => t.memberId === 'b'), declineIds[0]), unchangedTarget);
  check('native-decline-preserves-original-writer-cleanup-other-target-delivery-and-exact-text-without-false-remote-rejection');

  await b.evaluate(() => window.catalogFixture.releaseWrites(true)); await b.evaluate(() => window.catalogFixture.declineCancellation);
  for (const id of [declineIds[1], declineIds[0]]) {
    const choice = await select(b, 'a', id);
    const value = await delivered(b, choice); (report.localDecline.deliveries ??= []).push(value);
    assert.notEqual(choice.intentId, blockedChoice.intentId);
    assert.ok(choice.request.requestSequence > blockedChoice.request.requestSequence);
  }
  await texts();
  check('native-explicit-selection-after-local-decline-delivers-independent-SHA-only-after-prior-cleanup');
  for (const id of declineIds) await a.evaluate(id => window.catalogFixture.sender.close(id), id);
  for (const page of [b, c]) await page.waitForFunction(ids => !window.catalogFixture.receiver.records().some(e => ids.includes(e.source.sourceId)), declineIds);
  await a.waitForFunction(ids => ids.every(id => !window.catalogFixture.sender.get(id)), declineIds);
  for (const page of pages) await page.waitForFunction(() => window.catalogModule.fileResources.usedBytes === 65536);
  report.localDecline.settled = await Promise.all(pages.map(snapshot));
  for (const sample of report.localDecline.settled) {
    assert.equal(sample.receiverActive, 0); assert.equal(sample.errors.length, 0); assert.equal(sample.timers.length, 0);
  }
  check('native-decline-selection-and-sender-close-settle-without-extra-directory-or-content-responsibility');
}
