import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

const out = `output/s050-file-dispatch/run-${process.pid}`;
await mkdir(out, { recursive: true });
const compiled = await build({ entryPoints: ['src/lib/transfer/file-dispatch.ts'], bundle: true, write: false, format: 'esm', platform: 'node' });
const { createFileDispatch, FILE_DISPATCH_SOURCES_MAX, FILE_DISPATCH_PEERS_MAX } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
const results = [], disposals = [], releases = [];
let stage = 'start';
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); releases.push(resolve); return { promise, resolve, reject }; };
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const source = () => ({ sourceId: crypto.randomUUID(), file: new File(['abc'], 'fixture.bin') });
const check = async (id, work, method = 'production-dispatch-real-File-deterministic-RTC-API') => {
  stage = id; await work(); results.push({ id, method, passed: true }); console.log(`PASS ${id}`);
};
function setup({ offer, cancel, changed, cleanupError } = {}) {
  const changes = [], errors = [], offers = [], cancellations = [];
  let dispatch;
  const emit = (memberId, transferId, state, extra = {}) => dispatch.transfer({ memberId, transferId, direction: 'send', state,
    name: 'fixture.bin', sizeBytes: 3, writtenBytes: 0, ...extra });
  dispatch = createFileDispatch({
    offer(memberId, file) {
      const transferId = crypto.randomUUID(); offers.push({ memberId, file, transferId });
      if (offer) return offer({ memberId, file, transferId, emit, dispatch });
      emit(memberId, transferId, 'offered'); return transferId;
    },
    cancel(memberId, transferId) {
      cancellations.push({ memberId, transferId });
      return cancel ? cancel({ memberId, transferId, emit, dispatch }) : Promise.resolve();
    },
  }, { changed(snapshot) { changes.push(snapshot); changed?.(snapshot, dispatch); },
    cleanupError(error) { errors.push(error); cleanupError?.(error, dispatch); } });
  disposals.push(() => dispatch.dispose());
  return { dispatch, changes, errors, offers, cancellations, emit };
}

try {
  await check('original-File-and-distinct-same-name-sources-no-eager-read', async () => {
    const s = setup(), a = source(), b = source();
    for (const { file } of [a, b]) for (const method of ['arrayBuffer', 'text', 'stream', 'slice']) file[method] = () => { throw new Error('Forbidden read'); };
    Object.defineProperty(b.file, 'size', { get: () => 21_474_836_480 });
    const result = s.dispatch.submit([a, b], ['peer']);
    assert.deepEqual(result.admitted, [a.sourceId, b.sourceId]);
    assert.equal(s.offers.length, 1); assert.equal(s.offers[0].file, a.file);
    assert.equal(s.dispatch.get(b.sourceId).submitted, false);
    s.emit('peer', s.offers[0].transferId, 'delivered'); await flush();
    assert.equal(s.offers[1].file, b.file);
    await s.dispatch.dispose();
  });
  await check('reserve-owner-before-synchronous-first-offer-event', async () => {
    const a = source(); let first;
    const s = setup({ changed(e) { first ??= e; } });
    s.dispatch.submit([a], ['peer']);
    assert.equal(first.sourceId, a.sourceId); assert.equal(first.submitted, true);
    assert.equal(first.targets[0].transferId, s.offers[0].transferId);
    await s.dispatch.dispose();
  });
  await check('synchronous-failed-event-then-throw-keeps-draft-owner', async () => {
    const a = source(), draft = new Map([[a.sourceId, a.file]]);
    const s = setup({ offer({ memberId, transferId, emit }) { emit(memberId, transferId, 'failed', { errorName: 'NetworkError' }); throw new DOMException('fixture', 'NetworkError'); },
      changed(e) { if (e.submitted) draft.delete(e.sourceId); } });
    s.dispatch.submit([a], ['peer']); await flush();
    assert.equal(s.dispatch.size, 0); assert.equal(draft.get(a.sourceId), a.file);
    assert.equal(s.cancellations[0].transferId, s.offers[0].transferId);
    assert.equal(s.changes.at(-1).hasSource, false);
  });
  await check('local-source-read-stage-survives-cleanup-and-retry-clears-old-failure', async () => {
    const gate = deferred(), a = source(), s = setup({ cancel() { return gate.promise; } });
    s.dispatch.submit([a], ['peer']);
    const first = s.offers[0].transferId;
    s.emit('peer', first, 'failed', { errorName: 'NotReadableError', errorStage: 'source-read' });
    const failed = s.dispatch.get(a.sourceId);
    assert.equal(failed.hasSource, true);
    assert.equal(failed.targets[0].errorStage, 'source-read');
    assert.equal(failed.targets[0].errorName, 'NotReadableError');
    assert.equal(failed.targets[0].cleanup, 'pending');
    assert.equal(s.dispatch.retry(a.sourceId, 'peer'), false);
    gate.resolve(); await flush();
    assert.equal(s.dispatch.get(a.sourceId).targets[0].errorStage, 'source-read');
    assert.equal(s.dispatch.retry(a.sourceId, 'peer'), true);
    const retried = s.dispatch.get(a.sourceId).targets[0];
    assert.notEqual(retried.transferId, first); assert.equal(s.offers.at(-1).file, a.file);
    assert.equal(retried.errorStage, undefined); assert.equal(retried.errorName, undefined);
    s.emit('peer', first, 'failed', { errorName: 'NotReadableError', errorStage: 'source-read' });
    assert.deepEqual(s.dispatch.get(a.sourceId).targets[0], retried);
    s.emit('peer', retried.transferId, 'delivered', { writtenBytes: 3 }); await flush();
    assert.equal(s.dispatch.get(a.sourceId).targets[0].state, 'delivered');
    await s.dispatch.dispose();
  });
  await check('failure-before-ID-and-no-target-retain-input', async () => {
    const a = source(), s = setup({ offer() { throw new DOMException('fixture', 'InvalidStateError'); } });
    assert.deepEqual(s.dispatch.submit([a], []).retained, [a.sourceId]); assert.equal(s.dispatch.size, 0);
    s.dispatch.submit([a], ['peer']); await flush();
    assert.equal(s.dispatch.size, 0); assert.equal(s.cancellations.length, 0);
    assert.equal(s.changes.at(-1).submitted, false); assert.equal(a.file.size, 3);
  });
  await check('member-stop-cause-belongs-to-active-attempt-and-retry-clears-it', async () => {
    const s = setup(), old = source(), current = source();
    s.dispatch.submit([old], ['peer']);
    s.emit('peer', s.offers.at(-1).transferId, 'delivered'); await flush();
    s.dispatch.submit([current], ['peer']);
    const interruptedId = s.offers.at(-1).transferId;
    await s.dispatch.removeMember('peer', 'connection-interrupted'); await flush();
    assert.equal(s.dispatch.get(old.sourceId).targets[0].channelReason, undefined);
    assert.equal(s.dispatch.get(current.sourceId).targets[0].channelReason, 'connection-interrupted');
    assert.equal(s.dispatch.retry(current.sourceId, 'peer'), true);
    const retried = s.dispatch.get(current.sourceId).targets[0];
    assert.equal(retried.channelReason, undefined); assert.notEqual(retried.transferId, interruptedId);
    s.emit('peer', interruptedId, 'failed', { channelReason: 'channel-error' });
    assert.deepEqual(s.dispatch.get(current.sourceId).targets[0], retried);
    await s.dispatch.dispose();
  });
  await check('partial-success-independent-target-results-and-no-replay', async () => {
    const a = source(), ids = ['healthy', 'unavailable'];
    const s = setup({ offer({ memberId, transferId, emit }) {
      if (memberId === 'unavailable') throw new DOMException('fixture', 'InvalidStateError');
      emit(memberId, transferId, 'offered'); return transferId;
    } });
    s.dispatch.submit([a], ids); ids.push('new-member'); await flush();
    assert.equal(s.dispatch.get(a.sourceId).submitted, true);
    assert.deepEqual(s.dispatch.get(a.sourceId).targets.map((e) => e.state), ['offered', 'unavailable']);
    assert.equal(s.dispatch.submit([a], ['new-member']).admitted.length, 0);
    assert.equal(s.offers.length, 2); await s.dispatch.dispose();
  });
  await check('partial-delivered-only-failed-target-retries-after-cleanup', async () => {
    const gate = deferred(), a = source(), s = setup({ cancel({ memberId }) { return memberId === 'failed' ? gate.promise : Promise.resolve(); } });
    s.dispatch.submit([a], ['delivered', 'failed']);
    const first = s.offers.find(offer => offer.memberId === 'delivered'), second = s.offers.find(offer => offer.memberId === 'failed');
    s.emit('delivered', first.transferId, 'delivered', { writtenBytes: 3 }); s.emit('failed', second.transferId, 'failed');
    await flush(); assert.equal(s.dispatch.retry(a.sourceId, 'delivered'), false);
    assert.equal(s.dispatch.retry(a.sourceId, 'failed'), false); gate.resolve(); await flush();
    const completed = s.dispatch.get(a.sourceId).targets.find(target => target.memberId === 'delivered');
    assert.equal(s.dispatch.retry(a.sourceId, 'failed'), true); assert.equal(s.offers.length, 3);
    assert.equal(s.offers.at(-1).memberId, 'failed'); assert.equal(s.offers.at(-1).file, a.file);
    assert.notEqual(s.offers.at(-1).transferId, second.transferId);
    assert.deepEqual(s.dispatch.get(a.sourceId).targets.find(target => target.memberId === 'delivered'), completed);
    assert.equal(completed.state, 'delivered'); assert.equal(completed.writtenBytes, 3); await s.dispatch.dispose();
  });
  await check('terminal-captures-cleanup-before-consumer-peer-removal', async () => {
    const gate = deferred(); let exists = true, terminalCaptured = false;
    const s = setup({ cancel() { terminalCaptured ||= exists; return exists ? gate.promise : Promise.resolve(); },
      changed(e) { if (e.targets[0].state === 'delivered') exists = false; } });
    const a = source(), b = source(); s.dispatch.submit([a, b], ['peer']);
    s.emit('peer', s.offers[0].transferId, 'delivered'); await flush();
    assert.equal(terminalCaptured, true); assert.equal(s.offers.length, 1);
    assert.equal(s.dispatch.get(a.sourceId).targets[0].cleanup, 'pending');
    gate.resolve(); await flush(); assert.equal(s.offers.length, 2); await s.dispatch.dispose();
  });
  await check('one-peer-held-cleanup-does-not-block-healthy-peer', async () => {
    const gate = deferred(), s = setup({ cancel({ memberId }) { return memberId === 'slow' ? gate.promise : Promise.resolve(); } });
    const a = source(), b = source(); s.dispatch.submit([a, b], ['slow', 'healthy']);
    s.emit('slow', s.offers.find((e) => e.memberId === 'slow').transferId, 'delivered');
    s.emit('healthy', s.offers.find((e) => e.memberId === 'healthy').transferId, 'delivered'); await flush();
    assert.equal(s.offers.filter((e) => e.memberId === 'slow').length, 1);
    assert.equal(s.offers.filter((e) => e.memberId === 'healthy').length, 2);
    gate.resolve(); await flush(); await s.dispatch.dispose();
  });
  await check('explicit-retry-new-ID-only-after-cleanup-old-ID-ignored', async () => {
    const gate = deferred(), a = source(), s = setup({ cancel() { return gate.promise; } });
    s.dispatch.submit([a], ['peer']); const old = s.offers[0].transferId;
    s.emit('peer', old, 'failed'); assert.equal(s.dispatch.retry(a.sourceId, 'peer'), false);
    gate.resolve(); await flush(); assert.equal(s.dispatch.retry(a.sourceId, 'peer'), true);
    const id = s.offers[1].transferId; assert.notEqual(id, old); assert.equal(s.offers[1].file, a.file);
    assert.equal(s.emit('peer', old, 'delivered'), false); assert.equal(s.dispatch.get(a.sourceId).targets[0].transferId, id);
    s.emit('peer', id, 'delivered'); await flush(); assert.equal(s.dispatch.retry(a.sourceId, 'peer'), false);
    await s.dispatch.dispose();
  });
  await check('close-revokes-source-and-late-committed-never-recreates', async () => {
    const gate = deferred(), a = source(), s = setup({ cancel() { return gate.promise; } });
    s.dispatch.submit([a], ['peer']); const id = s.offers[0].transferId, before = s.changes.length;
    const closing = s.dispatch.close(a.sourceId); let settled = false; void closing.then(() => { settled = true; });
    s.emit('peer', id, 'cancelled', {}); await flush();
    assert.equal(s.dispatch.get(a.sourceId), undefined); assert.equal(s.dispatch.size, 0);
    assert.equal(s.changes.length, before); assert.equal(settled, false);
    gate.resolve(); await closing; await flush(); assert.equal(s.changes.length, before);
  });
  await check('close-reentry-during-offer-captures-late-ID', async () => {
    const gate = deferred(), a = source(); let closing;
    const s = setup({ offer({ memberId, transferId, emit, dispatch }) {
      closing = dispatch.close(a.sourceId); emit(memberId, transferId, 'offered'); return transferId;
    }, cancel() { return gate.promise; } });
    s.dispatch.submit([a], ['peer']); let settled = false; void closing.then(() => { settled = true; }); await flush();
    assert.equal(settled, false); assert.equal(s.cancellations[0].transferId, s.offers[0].transferId);
    assert.equal(s.dispatch.size, 0); gate.resolve(); await closing;
  });
  await check('dispose-reentry-during-offer-captures-returned-ID-without-events', async () => {
    const gate = deferred(), a = source(); let disposal;
    const s = setup({ offer({ transferId, dispatch }) { disposal = dispatch.dispose(); return transferId; }, cancel() { return gate.promise; } });
    s.dispatch.submit([a], ['peer']); let settled = false; void disposal.then(() => { settled = true; }); await flush();
    assert.equal(settled, false); assert.equal(s.cancellations[0].transferId, s.offers[0].transferId);
    assert.deepEqual(s.dispatch.submit([source()], ['peer']).admitted, []);
    gate.resolve(); await disposal; assert.equal(s.dispatch.dispose(), disposal);
  });
  await check('source-cap-includes-retained-completed-retry-owners', async () => {
    const s = setup(), entries = Array.from({ length: FILE_DISPATCH_SOURCES_MAX + 1 }, source);
    const result = s.dispatch.submit(entries, ['peer']); assert.equal(result.admitted.length, 32); assert.deepEqual(result.retained, [entries[32].sourceId]);
    for (let i = 0; i < 32; i++) { s.emit('peer', s.offers[i].transferId, 'delivered'); await flush(); }
    assert.equal(s.dispatch.size, 32); assert.equal(s.dispatch.submit([entries[32]], ['peer']).admitted.length, 0);
    await s.dispatch.close(entries[0].sourceId); assert.equal(s.dispatch.submit([entries[32]], ['peer']).admitted.length, 1);
    await s.dispatch.dispose();
  });
  await check('retired-cleanup-active-cap-survives-repeated-member-replacement', async () => {
    const gate = deferred(), s = setup({ cancel() { return gate.promise; } }), removals = [];
    for (let n = 0; n < 5; n++) { s.dispatch.submit([source()], [`old-${n}`]); removals.push(s.dispatch.removeMember(`old-${n}`)); }
    assert.equal(s.offers.length, FILE_DISPATCH_PEERS_MAX);
    s.dispatch.submit([source()], ['replacement']); await flush(); assert.equal(s.offers.length, 5);
    gate.resolve(); await Promise.all(removals); await flush(); assert.equal(s.offers.length, 6); await s.dispatch.dispose();
  });
  await check('remove-member-revokes-queued-snapshot-no-new-member-replay', async () => {
    const a = source(), b = source(), s = setup(); s.dispatch.submit([a, b], ['old']);
    await s.dispatch.removeMember('old'); await flush(); assert.equal(s.offers.length, 1);
    assert.equal(s.dispatch.get(b.sourceId), undefined);
    s.dispatch.submit([source()], ['new']); assert.equal(s.offers.length, 2); assert.equal(s.offers[1].memberId, 'new'); await s.dispatch.dispose();
  });
  await check('cleanup-failure-seals-admission-before-reentrant-callback-and-rejects-dispose', async () => {
    const gate = deferred(), a = source(), extra = source(); let reentry;
    const s = setup({ cancel() { return gate.promise; }, cleanupError(e, dispatch) { reentry = dispatch.submit([extra], ['other']); } });
    s.dispatch.submit([a], ['peer']); const cancellation = s.dispatch.cancel(a.sourceId, 'peer');
    const rejected = assert.rejects(cancellation, { name: 'OperationError' }); gate.reject(new DOMException('fixture', 'OperationError'));
    await rejected; await flush(); assert.equal(reentry.admitted.length, 0); assert.equal(s.errors[0].name, 'OperationError');
    assert.equal(s.dispatch.get(a.sourceId).targets[0].cleanup, 'failed'); await assert.rejects(s.dispatch.dispose(), { name: 'OperationError' });
    disposals.pop();
  });
  await check('direction-peer-ID-target-bounds-and-snapshot-mutation-isolation', async () => {
    const s = setup(), a = source(); assert.throws(() => s.dispatch.submit([a], ['1', '2', '3', '4', '5', '6']), RangeError);
    s.dispatch.submit([a], ['peer', 'peer']); assert.equal(s.offers.length, 1); const id = s.offers[0].transferId;
    assert.equal(s.emit('other', id, 'delivered'), false); assert.equal(s.emit('peer', id, 'offered', { direction: 'receive' }), false);
    const snapshot = s.dispatch.get(a.sourceId); snapshot.targets[0].state = 'delivered'; snapshot.targets.pop();
    assert.equal(s.dispatch.get(a.sourceId).targets[0].state, 'offered'); await s.dispatch.dispose();
  });
  for (const method of ['close', 'dispose']) await check(`${method}-reject-waits-for-every-started-cleanup`, async () => {
    const gate = deferred(), a = source(), s = setup({ cancel({ memberId }) {
      return memberId === 'failed' ? Promise.reject(new DOMException('fixture', 'OperationError')) : gate.promise;
    } });
    s.dispatch.submit([a], ['failed', 'held']);
    const cleanup = method === 'close' ? s.dispatch.close(a.sourceId) : s.dispatch.dispose();
    let settled = false; void cleanup.then(() => { settled = true; }, () => { settled = true; });
    await flush(); const settledBeforeGate = settled; gate.resolve();
    await assert.rejects(cleanup, { name: 'OperationError' });
    await assert.rejects(s.dispatch.dispose(), { name: 'OperationError' }); disposals.pop();
    assert.equal(settledBeforeGate, false);
  });
  await check('repeated-close-and-cancel-still-cover-pending-closed-owner', async () => {
    const gate = deferred(), a = source(), s = setup({ cancel() { return gate.promise; } });
    s.dispatch.submit([a], ['peer']); const first = s.dispatch.close(a.sourceId);
    const again = s.dispatch.close(a.sourceId), cancel = s.dispatch.cancel(a.sourceId, 'peer');
    let closeSettled = false, cancelSettled = false;
    void again.then(() => { closeSettled = true; }); void cancel.then(() => { cancelSettled = true; });
    await flush(); const before = { closeSettled, cancelSettled };
    gate.resolve(); await Promise.all([first, again, cancel]);
    assert.deepEqual(before, { closeSettled: false, cancelSettled: false }); assert.equal(s.cancellations.length, 1);
  });
  await check('closed-pending-source-ID-not-readmitted', async () => {
    const gate = deferred(), a = source(), s = setup({ cancel() { return gate.promise; } });
    s.dispatch.submit([a], ['peer']); const close = s.dispatch.close(a.sourceId);
    const admission = s.dispatch.submit([a], ['other']); gate.resolve(); await close;
    assert.deepEqual(admission.retained, [a.sourceId]); assert.equal(s.offers.length, 1);
  });
  await check('dispose-installed-before-native-cancel-can-reenter', async () => {
    const gate = deferred(), a = source(); let reentrant;
    const s = setup({ cancel({ dispatch }) { reentrant = dispatch.dispose(); return gate.promise; } });
    s.dispatch.submit([a], ['peer']); const disposal = s.dispatch.dispose(); gate.resolve(); await disposal;
    assert.equal(disposal, reentrant); assert.equal(s.cancellations.length, 1);
  });
  await check('one-hundred-explicit-retries-replace-attempt-without-history-growth', async () => {
    const a = source(), s = setup(); s.dispatch.submit([a], ['peer']); const ids = new Set();
    for (let n = 0; n < 100; n++) {
      const id = s.dispatch.get(a.sourceId).targets[0].transferId; assert.equal(ids.has(id), false); ids.add(id);
      s.emit('peer', id, 'rejected'); await flush(); assert.equal(s.dispatch.retry(a.sourceId, 'peer'), true);
      assert.equal(s.dispatch.size, 1); assert.equal(s.dispatch.get(a.sourceId).targets.length, 1);
    }
    assert.equal(ids.size, 100); await s.dispatch.close(a.sourceId); assert.equal(s.dispatch.size, 0);
  });
  await check('reentrant-source-request-busy-does-not-leave-queued-work', async () => {
    const original = source(), next = source();
    let attempted = false, result;
    const s = setup({ changed(snapshot, dispatch) {
      if (snapshot.sourceId !== next.sourceId || attempted) return;
      attempted = true;
      result = dispatch.request(original.sourceId, 'first-peer', { sourceId: original.sourceId,
        requestId: crypto.randomUUID(), requestSequence: 1, requestGeneration: crypto.randomUUID() });
    } });
    s.dispatch.submit([original], ['first-peer']);
    const firstId = s.dispatch.get(original.sourceId).targets[0].transferId;
    s.emit('first-peer', firstId, 'delivered'); await flush();
    s.dispatch.submit([next], ['second-peer']);
    assert.equal(result, 'busy');
    assert.equal(s.dispatch.get(original.sourceId).targets[0].state, 'delivered');
    const secondId = s.dispatch.get(next.sourceId).targets[0].transferId;
    s.emit('second-peer', secondId, 'delivered'); await flush();
    assert.equal(s.offers.length, 2);
  });

  const sessionBundle = await build({ entryPoints: ['src/lib/transfer/file-session.ts'], bundle: true, write: false, format: 'esm', platform: 'node' });
  const { createFileSession } = await import(`data:text/javascript;base64,${Buffer.from(sessionBundle.outputFiles[0].text).toString('base64')}`);
  class Channel extends EventTarget {
    readyState = 'open'; bufferedAmount = 0; sent = []; remote;
    send(data) { this.sent.push(data); queueMicrotask(() => { if (this.remote.readyState === 'open') this.remote.dispatchEvent(new MessageEvent('message', { data })); }); }
    close() { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); }
  }
  function pair() {
    const a = new Channel(), b = new Channel(), received = [], written = []; a.remote = b; b.remote = a;
    let dispatch;
    const sender = createFileSession('peer', a, () => 65536, { transfer(e) { dispatch.transfer(e); }, cleanupError() {} });
    const receiver = createFileSession('sender', b, () => 65536, { transfer(e) { received.push(e); }, cleanupError() {} });
    dispatch = createFileDispatch({ offer: (_, file) => sender.offer(file), cancel: (_, id) => sender.cancel(id) }, { changed() {}, cleanupError() {} });
    disposals.push(async () => { await dispatch.dispose(); await Promise.all([sender.dispose(), receiver.dispose()]); });
    const accept = async (id) => receiver.accept(id, async (offer) => ({
      async write(offset, bytes) { written.push({ offset, bytes: Uint8Array.from(bytes) }); },
      async close() { return { sizeBytes: offer.sizeBytes }; }, async abort() {} }));
    return { dispatch, sender, receiver, a, b, received, written, accept };
  }
  await check('actual-file-session-simultaneous-two-way-dispatch', async () => {
    const a = new Channel(), b = new Channel(); a.remote = b; b.remote = a;
    let left, right;
    const sa = createFileSession('right', a, () => 65536, { transfer(e) { left.transfer(e); }, cleanupError() {} });
    const sb = createFileSession('left', b, () => 65536, { transfer(e) { right.transfer(e); }, cleanupError() {} });
    left = createFileDispatch({ offer: (_, file) => sa.offer(file), cancel: (_, id) => sa.cancel(id) }, { changed() {}, cleanupError() {} });
    right = createFileDispatch({ offer: (_, file) => sb.offer(file), cancel: (_, id) => sb.cancel(id) }, { changed() {}, cleanupError() {} });
    const cleanup = async () => { await Promise.all([left.dispose(), right.dispose()]); await Promise.all([sa.dispose(), sb.dispose()]); };
    disposals.push(cleanup);
    const first = source(), second = source(), writtenLeft = [], writtenRight = [];
    await flush(); assert.ok(sa.ready && sb.ready, 'Dispatch starts after mutual v2 hello');
    left.submit([first], ['right']); right.submit([second], ['left']); await flush();
    const sink = (written) => async (offer) => ({
      async write(_, bytes) { written.push(...bytes); }, async close() { return { sizeBytes: offer.sizeBytes }; }, async abort() {} });
    await Promise.all([sa.accept(right.get(second.sourceId).targets[0].transferId, sink(writtenLeft)),
      sb.accept(left.get(first.sourceId).targets[0].transferId, sink(writtenRight))]);
    for (let n = 0; n < 100 && [left.get(first.sourceId), right.get(second.sourceId)].some((s) => s.targets[0].state !== 'delivered'); n++) await new Promise((r) => setImmediate(r));
    assert.equal(left.get(first.sourceId).targets[0].state, 'delivered'); assert.equal(right.get(second.sourceId).targets[0].state, 'delivered');
    assert.deepEqual(writtenLeft, [97, 98, 99]); assert.deepEqual(writtenRight, [97, 98, 99]); await cleanup();
  }, 'two-production-dispatch-and-file-session-owners-injected-channel-sink');
  await check('actual-file-session-zero-and-multichunk-queue-integration', async () => {
    const p = pair(), entries = [0, 1, 16357].map((size) => ({ sourceId: crypto.randomUUID(), file: new File([new Uint8Array(size).fill(7)], 'fixture.bin') }));
    await flush(); assert.ok(p.sender.ready && p.receiver.ready, 'Dispatch starts after mutual v2 hello');
    p.dispatch.submit(entries, ['peer']);
    for (const entry of entries) {
      await flush(); const target = p.dispatch.get(entry.sourceId).targets[0]; await p.accept(target.transferId);
      for (let n = 0; n < 100 && p.dispatch.get(entry.sourceId).targets[0].state !== 'delivered'; n++) await new Promise((r) => setImmediate(r));
      assert.equal(p.dispatch.get(entry.sourceId).targets[0].state, 'delivered'); await flush();
    }
    assert.equal(p.received.filter((e) => e.state === 'delivered').length, 3);
    assert.deepEqual(p.written.map((e) => e.bytes.length), [1, 16357]);
    assert.deepEqual(p.written.map((e) => e.offset), [0, 0]);
    assert.ok(p.written.every((e) => e.bytes.every((b) => b === 7)));
    await p.dispatch.dispose(); await Promise.all([p.sender.dispose(), p.receiver.dispose()]);
  }, 'production-dispatch-and-file-session-real-File-injected-channel-sink');
  await check('actual-started-read-gate-cancel-blocks-next-until-settle', async () => {
    const p = pair(), gate = deferred(), a = source(), b = source(); let reads = 0;
    a.file.slice = () => ({ async arrayBuffer() { reads++; await gate.promise; return new Uint8Array(3).buffer; } });
    await flush(); assert.ok(p.sender.ready && p.receiver.ready, 'Dispatch starts after mutual v2 hello');
    p.dispatch.submit([a, b], ['peer']); await flush(); await p.accept(p.dispatch.get(a.sourceId).targets[0].transferId);
    assert.equal(reads, 1); const cancelled = p.dispatch.cancel(a.sourceId, 'peer'); await flush();
    assert.equal(p.a.sent.filter((e) => typeof e === 'string' && JSON.parse(e).type === 'file-offer').length, 1);
    gate.resolve(); await cancelled; await flush();
    assert.equal(p.a.sent.filter((e) => typeof e === 'string' && JSON.parse(e).type === 'file-offer').length, 2);
    assert.equal(p.a.sent.filter((e) => e instanceof ArrayBuffer).length, 0);
    await p.dispatch.dispose(); await Promise.all([p.sender.dispose(), p.receiver.dispose()]);
  }, 'production-dispatch-and-file-session-injected-started-read-gate');
} catch (error) {
  process.exitCode = 1;
  results.push({ id: stage, passed: false, stage, name: error.name });
  console.error(`FAIL ${stage} ${error.name}`);
  if (error.code === 'ERR_ASSERTION') console.error(JSON.stringify({ actual: error.actual, expected: error.expected,
    location: error.stack.split('\n').find((line) => line.includes('verify-file-dispatch.mjs:'))?.trim() }));
} finally {
  for (const release of releases) release();
  for (const dispose of disposals) await dispose().catch(() => {});
  await writeFile(`${out}/report.json`, JSON.stringify({ pid: process.pid, results, limits: { sources: FILE_DISPATCH_SOURCES_MAX, active: FILE_DISPATCH_PEERS_MAX },
    scope: 'Node real File; deterministic RTC API/channel/sink fixtures. No browser, native RTC, product UI, picker, disk, GC or total-memory claim.' }, null, 2));
  console.log(`Report: ${out}/report.json`);
}
