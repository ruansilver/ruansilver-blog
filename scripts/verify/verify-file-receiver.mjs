import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { verifyFileCatalogBrowser } from './file-catalog-browser.mjs';

const out = `output/v24-s044-file-receiver/run-${process.pid}`;
await mkdir(out, { recursive: true });
const bundle = await build({ stdin: { contents: `export * from './src/lib/transfer/file-receiver';
  export * from './src/lib/transfer/file-session'; export * from './src/lib/transfer/file-protocol';
  export * from './src/lib/transfer/file-resources';`, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, write: false, format: 'esm', platform: 'node' });
const m = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const report = { scope: 'Receiver owner with real v5 sessions at deterministic channel boundaries. Captured 15 second request timer, controlled sinks; native three-context tests separately labelled. Not product/SW download.', results: [] };
const fixtures = [], timers = new Set();
const setTimer = globalThis.setTimeout, clearTimer = globalThis.clearTimeout;
globalThis.setTimeout = (callback, ms, ...args) => {
  if (ms !== 15000) return setTimer(callback, ms, ...args);
  const timer = { request: true, ms, callback: () => callback(...args) }; timers.add(timer); return timer;
};
globalThis.clearTimeout = timer => { if (timer?.request) timers.delete(timer); else clearTimer(timer); };
const tick = () => new Promise(resolve => setTimer(resolve, 0));
async function until(condition) { for (let i = 0; i < 100; i++) { if (condition()) return; await tick(); } assert.ok(condition(), 'Boundary did not settle'); }
const check = async (name, work) => { report.stage = name; await work(); report.results.push({ name, passed: true }); console.log('PASS ' + name); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function sink(options = {}) {
  const s = { aborts: 0, closes: 0, writtenBytes: 0,
    async write(offset, bytes) { assert.equal(offset, s.writtenBytes); s.writtenBytes += bytes.byteLength; },
    async close() { s.closes++; return { sizeBytes: s.writtenBytes }; },
    async abort() { s.aborts++; if (options.abort) await options.abort(); } };
  return s;
}
class Channel extends EventTarget {
  readyState = 'open'; bufferedAmount = 0; sent = [];
  send(wire) { this.sent.push(typeof wire === 'string' ? JSON.parse(wire) : wire); }
  close() { this.readyState = 'closed'; }
  receive(frame) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })); }
  wake() { this.dispatchEvent(new Event('bufferedamountlow')); }
}
function fixture(options = {}) {
  const api = options.module ?? m;
  const f = { peers: new Map(), all: [], snapshots: [], errors: [], prepares: 0, accepts: 0, cancels: [] };
  f.files = {
    incoming: id => f.peers.get(id).session,
    generations: id => f.peers.get(id)?.session.generations ?? null,
    accept(id, transferId, factory) { f.accepts++; return f.peers.get(id).session.accept(transferId, factory); },
    cancel(id, transferId) { const p = f.all.find(p => p.id === id && p.session.hasTransfer(transferId));
      f.cancels.push({ id, transferId, owner: p?.generation }); return p?.session.cancel(transferId) ?? Promise.resolve(); },
  };
  f.receiver = api.createFileReceiver(f.files, { changed: e => { f.snapshots.push(e); options.changed?.(e, f); }, cleanupError: e => { f.errors.push(e); options.cleanupError?.(e, f); } });
  f.prepare = async () => { f.prepares++; return sink(); };
  f.add = id => {
    const p = { id, channel: new Channel(), remote: crypto.randomUUID(), events: [], changes: [], sequence: 0, catalogSequence: 0 };
    f.peers.set(id, p); f.all.push(p);
    p.session = api.createFileSession(id, p.channel, () => 65536, {
      transfer: e => { p.events.push(e); f.receiver.transfer(e); options.transfer?.(e, f); }, cleanupError: e => f.errors.push(e),
      capability: (ready, reason) => { if (!ready) f.receiver.stopped(id, reason); },
    }, { version: 5, received: e => f.receiver.received(id, e), changed: () => {}, stopped: reason => f.receiver.stopped(id, reason),
      requestChanged: e => { p.changes.push(e); f.receiver.requestChanged(id, e); options.requestChanged?.(e, f); } });
    p.generation = p.channel.sent[0].generation;
    p.channel.receive({ version: 5, type: 'file-hello', generation: p.remote });
    p.source = (patch = {}) => { const source = { sourceId: crypto.randomUUID(), sourceSequence: ++p.sequence,
      sourceGeneration: p.remote, name: 'same.bin', sizeBytes: 0, mediaType: '', ...patch };
      p.channel.receive({ version: 5, type: 'file-source-add', ...source, catalogSequence: ++p.catalogSequence }); return source; };
    p.close = source => p.channel.receive({ version: 5, type: 'file-source-close', sourceId: source.sourceId,
      sourceSequence: source.sourceSequence, sourceGeneration: source.sourceGeneration, catalogSequence: ++p.catalogSequence });
    p.offer = request => { const offer = { ...request, type: 'file-offer', transferId: crypto.randomUUID(), chunkBytes: m.FILE_CHUNK_BYTES_MAX };
      p.channel.receive(offer); return offer; };
    return p;
  };
  f.dispose = async () => { await f.receiver.dispose().catch(error => { f.disposalError = error.name;
    if (error.name !== options.expectedCleanupError) throw error; });
    f.sessionDisposals = [];
    for (const p of f.all) {
      try { await p.session.dispose(); f.sessionDisposals.push({ memberId: p.id, status: 'fulfilled' }); }
      catch (error) {
        if (error.name !== options.expectedSessionCleanupError) throw error;
        f.sessionDisposals.push({ memberId: p.id, status: 'rejected', name: error.name });
      }
    } };
  fixtures.push(f); return f;
}
try {
  await check('40-arbitrary-selections-queue-without-resources-and-require-explicit-ready-start', async () => {
    const f = fixture(), b = f.add('b'), c = f.add('c');
    const sources = Array.from({ length: 40 }, () => b.source()), other = c.source();
    const first = f.receiver.select('b', sources[39], f.prepare);
    const before = { bytes: m.fileResources.usedBytes, timers: timers.size, frames: b.channel.sent.length, prepares: f.prepares };
    const order = Array.from({ length: 39 }, (_, i) => sources[i * 17 % 39]);
    const choices = order.map(source => f.receiver.select('b', source, () => { throw new Error('Queued preparation was retained'); }));
    for (const choice of choices) {
      assert.equal(choice.state, 'queued'); assert.ok(choice.intentId);
      assert.equal(choice.request, undefined); assert.equal(choice.transferId, undefined); assert.equal(choice.cleanup, 'none');
      const changes = f.snapshots.length;
      assert.deepEqual(f.receiver.select('b', choice.source, f.prepare), choice);
      assert.equal(f.snapshots.length, changes); assert.equal(f.receiver.decline('b', choice.source), false);
    }
    assert.deepEqual({ bytes: m.fileResources.usedBytes, timers: timers.size, frames: b.channel.sent.length, prepares: f.prepares }, before);
    assert.equal(f.receiver.activeCount, 1);
    const independent = f.receiver.select('c', other, f.prepare); assert.equal(independent.state, 'waiting');
    await f.receiver.cancel('c', independent.intentId);
    await f.receiver.cancel('b', choices[17].intentId);
    await f.receiver.cancel('b', first.intentId);
    assert.equal(f.receiver.get('b', order[0]).state, 'ready');
    assert.equal(f.receiver.get('b', order[1]).state, 'queued');
    assert.equal(f.prepares, 2); assert.equal(timers.size, 0); assert.equal(f.receiver.activeCount, 0);
    await f.receiver.cancel('b', choices[0].intentId);
    assert.equal(f.receiver.get('b', order[1]).state, 'ready');
    const next = f.receiver.select('b', order[1], f.prepare);
    assert.equal(next.intentId, choices[1].intentId); assert.equal(next.state, 'waiting');
    assert.notEqual(next.request.requestId, first.request.requestId);
    assert.equal(next.request.requestSequence, first.request.requestSequence + 1); assert.equal(f.prepares, 3);
    const reselected = f.receiver.select('b', order[0], f.prepare);
    assert.notEqual(reselected.intentId, choices[0].intentId); assert.equal(reselected.state, 'queued');
    await f.receiver.cancel('b', choices[0].intentId);
    assert.deepEqual(f.receiver.get('b', order[0]), reselected);
    await f.dispose(); assert.equal(f.receiver.size, 0); assert.equal(f.receiver.activeCount, 0);
  });
  await check('queued-head-waits-for-real-cleanup-after-delivery-rejection-and-cancellation', async () => {
    for (const mode of ['delivered', 'rejected', 'cancelled']) {
      const f = fixture(), b = f.add('b'), source = b.source(), nextSource = b.source();
      const aborting = deferred(), opening = deferred(), target = sink({ abort: () => aborting.promise });
      const first = f.receiver.select('b', source, () => opening.promise);
      const next = f.receiver.select('b', nextSource, f.prepare);
      let cancellation;
      if (mode === 'delivered') {
        opening.resolve(target); const offer = b.offer(first.request);
        await until(() => f.receiver.get('b', source).state === 'transferring');
        b.channel.receive({ version: 5, type: 'file-end', transferId: offer.transferId, sizeBytes: 0, sha256: createHash('sha256').digest('hex') });
      } else if (mode === 'rejected') b.channel.receive({ ...first.request, type: 'file-source-reject', reason: 'busy' });
      else cancellation = f.receiver.cancel('b', first.intentId);
      await until(() => f.receiver.get('b', source).cleanup === 'pending');
      assert.equal(f.receiver.get('b', nextSource).state, 'queued');
      assert.equal(f.receiver.select('b', nextSource, f.prepare).intentId, next.intentId);
      opening.resolve(target); await until(() => target.aborts === 1);
      assert.equal(f.receiver.activeCount, 1); assert.equal(f.prepares, 0);
      aborting.resolve(); await cancellation;
      await until(() => f.receiver.get('b', nextSource).state === 'ready');
      assert.equal(f.receiver.activeCount, 0); assert.equal(f.prepares, 0); assert.equal(timers.size, 0);
      const selected = f.receiver.select('b', nextSource, f.prepare);
      assert.equal(selected.intentId, next.intentId); assert.equal(selected.request.requestSequence, 2);
      assert.equal(f.prepares, 1); await f.dispose();
    }
  });
  await check('waiting-cancel-close-and-remote-close-do-not-cancel-content-or-retain-old-selection', async () => {
    const f = fixture(), b = f.add('b'), all = Array.from({ length: 5 }, () => b.source());
    const first = f.receiver.select('b', all[0], f.prepare), choices = all.slice(1).map(s => f.receiver.select('b', s, f.prepare));
    const frames = b.channel.sent.length, cancels = f.cancels.length;
    assert.throws(() => f.receiver.select('b', { ...all[1], name: 'changed' }, f.prepare), { name: 'InvalidStateError' });
    await f.receiver.close('b', { ...all[1], sourceSequence: 99 }); assert.equal(f.receiver.get('b', all[1]).state, 'queued');
    await f.receiver.close('b', all[2]); assert.equal(f.receiver.get('b', all[2]), undefined);
    assert.equal(b.session.catalog.remoteSources.some(s => s.sourceId === all[2].sourceId), false);
    assert.equal(f.receiver.received('b', { operation: 'add', source: all[2] }), false);
    await f.receiver.cancel('b', choices[0].intentId);
    const count = f.snapshots.length; await f.receiver.cancel('b', choices[0].intentId); assert.equal(f.snapshots.length, count);
    assert.equal(b.channel.sent.length, frames); assert.equal(f.cancels.length, cancels);
    b.close(all[3]); assert.equal(f.receiver.get('b', all[3]), undefined);
    assert.equal(b.channel.sent.slice(frames).filter(e => e.type !== 'file-source-ack').length, 0);
    await f.receiver.cancel('b', first.intentId); assert.equal(f.receiver.get('b', all[4]).state, 'ready');
    const newChoice = f.receiver.select('b', all[1], f.prepare);
    assert.equal(newChoice.state, 'queued'); assert.notEqual(newChoice.intentId, choices[0].intentId);
    await f.receiver.close('b', all[4]); assert.equal(f.receiver.get('b', all[1]).state, 'ready');
    await f.dispose(); assert.equal(f.receiver.size, 0);
  });
  await check('queued-publish-reentry-can-repeat-cancel-close-or-dispose-before-any-preparation', async () => {
    for (const action of ['repeat', 'cancel', 'close', 'dispose']) {
      const f = fixture({ changed(e, f) {
        if (!f.armed || e.state !== 'queued') return;
        f.armed = false;
        if (action === 'repeat') {
          const count = f.snapshots.length; assert.deepEqual(f.receiver.select(e.memberId, e.source, f.prepare), e);
          assert.equal(f.snapshots.length, count);
        } else f.reentry = action === 'cancel' ? f.receiver.cancel(e.memberId, e.intentId)
          : action === 'close' ? f.receiver.close(e.memberId, e.source) : f.receiver.dispose();
      } }), b = f.add('b'), source = b.source(), nextSource = b.source();
      f.receiver.select('b', source, f.prepare); f.armed = true;
      const next = f.receiver.select('b', nextSource, () => { throw new Error('Unexpected queued prepare'); });
      await f.reentry; assert.equal(f.prepares, 1);
      assert.equal(next.state, action === 'repeat' ? 'queued' : 'cancelled');
      if (action === 'close' || action === 'dispose') assert.equal(f.receiver.get('b', nextSource), undefined);
      await f.dispose(); assert.equal(f.receiver.size, 0);
    }
  });
  await check('settled-and-ready-reentry-preserve-selection-order-and-later-intents', async () => {
    const f = fixture({ changed(e, f) {
      if (f.onSettled && e.cleanup === 'complete') { const run = f.onSettled; f.onSettled = null; run(); }
      if (f.onReady && e.state === 'ready') { const run = f.onReady; f.onReady = null; run(e); }
    } }), b = f.add('b'), all = Array.from({ length: 4 }, () => b.source());
    const first = f.receiver.select('b', all[0], f.prepare), second = f.receiver.select('b', all[1], f.prepare);
    const third = f.receiver.select('b', all[2], f.prepare);
    f.onSettled = () => { assert.equal(f.receiver.select('b', all[3], f.prepare).state, 'queued'); assert.equal(f.prepares, 1); };
    f.onReady = e => { assert.equal(e.intentId, second.intentId); f.reentry = f.receiver.cancel('b', e.intentId); };
    await f.receiver.cancel('b', first.intentId); await f.reentry;
    assert.equal(f.receiver.get('b', all[2]).state, 'ready'); assert.equal(f.receiver.get('b', all[3]).state, 'queued');
    assert.equal(f.prepares, 1);
    const next = f.receiver.select('b', all[2], f.prepare); assert.equal(next.intentId, third.intentId);
    await f.receiver.cancel('b', second.intentId); assert.equal(f.receiver.get('b', all[2]).state, 'waiting');
    await f.dispose();
  });
  await check('member-revocation-revokes-all-waiters-before-publish-and-new-generation-cannot-revive-them', async () => {
    for (const action of ['remove', 'stopped', 'replacement', 'dispose']) {
      const f = fixture({ changed(e, f) {
        if (!f.armed || e.available) return;
        f.reentered = true;
        assert.ok(f.receiver.records().filter(s => s.source.sourceGeneration === e.source.sourceGeneration)
          .every(s => !s.available && !['queued', 'ready'].includes(s.state)));
        for (const source of f.oldSources) assert.throws(() => f.receiver.select('b', source, f.prepare), { name: 'InvalidStateError' });
      } }), old = f.add('b'), all = Array.from({ length: 4 }, () => old.source());
      const opening = deferred(), first = f.receiver.select('b', all[0], () => opening.promise);
      const choices = all.slice(1).map(s => f.receiver.select('b', s, f.prepare));
      f.oldSources = all; f.armed = true;
      let cleanup, replacement;
      if (action === 'remove') cleanup = f.receiver.removeMember('b');
      else if (action === 'stopped') old.session.disconnect();
      else if (action === 'dispose') { cleanup = f.receiver.dispose(); assert.equal(f.receiver.dispose(), cleanup); }
      else { const peer = f.add('b'); replacement = peer.source({ sourceId: all[1].sourceId }); }
      if (action !== 'dispose') assert.equal(f.reentered, true);
      assert.ok(all.slice(1).every(source => f.receiver.get('b', source) === undefined));
      if (replacement) {
        const queued = f.receiver.select('b', replacement, f.prepare); assert.equal(queued.state, 'queued');
        for (const choice of choices) await f.receiver.cancel('b', choice.intentId);
        assert.equal(f.receiver.get('b', replacement).intentId, queued.intentId);
      }
      opening.resolve(sink()); await cleanup; await until(() => f.receiver.activeCount === 0);
      assert.equal(f.prepares, 0);
      if (replacement) {
        assert.equal(f.receiver.get('b', replacement).state, 'ready');
        assert.equal(f.receiver.requestChanged('b', { state: 'cancelled', request: first.request }), false);
        assert.equal(f.receiver.received('b', { operation: 'close', source: all[1] }), false);
      }
      await f.dispose(); assert.equal(f.receiver.size, 0);
    }
  });
  await check('late-cleanup-failure-seals-ready-and-queued-admission-before-error-reentry-but-allows-revocation', async () => {
    const failure = new DOMException('Injected cleanup failure', 'QueueCleanupError');
    const f = fixture({ expectedCleanupError: failure.name, cleanupError(_event, f) {
      f.reentered = true;
      for (const choice of f.waiters) assert.throws(() => f.receiver.select(choice.memberId, choice.source, f.prepare), { name: 'InvalidStateError' });
      f.reentry = Promise.all(f.waiters.map(choice => f.receiver.cancel(choice.memberId, choice.intentId)));
    } }), b = f.add('b'), c = f.add('c'), all = [b.source(), b.source(), c.source(), c.source()];
    const aborting = deferred();
    const first = f.receiver.select('b', all[0], async () => sink({ abort: () => aborting.promise }));
    const other = f.receiver.select('c', all[2], f.prepare);
    f.waiters = [f.receiver.select('b', all[1], f.prepare), f.receiver.select('c', all[3], f.prepare)];
    await f.receiver.cancel('c', other.intentId); assert.equal(f.receiver.get('c', all[3]).state, 'ready');
    const cancellation = f.receiver.cancel('b', first.intentId), rejected = assert.rejects(cancellation, error => error === failure);
    aborting.reject(failure); await rejected; await f.reentry;
    assert.equal(f.reentered, true); assert.equal(f.receiver.get('b', all[0]).cleanup, 'failed');
    for (const choice of f.waiters) assert.equal(f.receiver.get(choice.memberId, choice.source).state, 'cancelled');
    assert.equal(f.prepares, 1); await assert.rejects(f.receiver.dispose(), error => error === failure);
    assert.equal(f.receiver.size, 1); await f.dispose();
  });
  await check('accept-failure-keeps-original-stage-and-name-when-unhanded-cleanup-also-fails', async () => {
    const f = fixture({ expectedCleanupError: 'SecurityError' }), peer = f.add('b'), source = peer.source();
    const initialBytes = m.fileResources.usedBytes, opening = deferred();
    const reservation = m.fileResources.reserve(m.FILE_PAGE_PAYLOAD_BYTES_MAX - initialBytes - m.FILE_INTEGRITY_STATE_BYTES);
    const cleanupError = new DOMException('Injected cleanup failure', 'SecurityError');
    const target = sink({ abort: async () => { throw cleanupError; } });
    assert.ok(reservation);
    try {
      const choice = f.receiver.select('b', source, () => opening.promise);
      peer.offer(choice.request);
      await until(() => f.receiver.get('b', source).state === 'failed');
      const before = f.receiver.get('b', source);
      assert.equal(before.errorStage, 'receive-accept'); assert.equal(before.errorName, 'FileBudgetError');
      opening.resolve(target);
      await until(() => f.receiver.get('b', source).cleanup === 'failed');
      const after = f.receiver.get('b', source);
      assert.equal(after.errorStage, before.errorStage); assert.equal(after.errorName, before.errorName);
      assert.equal(target.aborts, 1); assert.equal(f.errors.length, 1);
      assert.equal(f.errors[0].name, 'SecurityError'); assert.equal(f.errors[0].intentId, choice.intentId);
      assert.throws(() => f.receiver.select('b', peer.source(), f.prepare), { name: 'InvalidStateError' });
      await assert.rejects(f.receiver.dispose(), error => error === cleanupError);
    } finally { opening.resolve(target); reservation.release(); await f.dispose(); }
  });
  await check('multiple-waiters-keep-write-error-and-failed-cleanup-separate-through-reentrant-revocation', async () => {
    // A real failed session retains its reservation. Give this counterexample
    // its own bundled resource module; never reset or release its failed budget.
    const m = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text + '\n// isolated failed writer').toString('base64')}`);
    const writeError = new DOMException('Injected write failure', 'QuotaExceededError');
    const cleanupError = new DOMException('Injected abort failure', 'SecurityError'), aborting = deferred();
    const f = fixture({ module: m, expectedCleanupError: cleanupError.name, expectedSessionCleanupError: cleanupError.name, cleanupError(event, f) {
      f.reentryEvidence = { event, before: f.receiver.records(), prepares: f.prepares, bytes: m.fileResources.usedBytes };
      for (const choice of f.waiters) assert.throws(() => f.receiver.select(choice.memberId, choice.source, f.prepare), { name: 'InvalidStateError' });
      for (const [id, source] of f.idle) assert.throws(() => f.receiver.select(id, source, f.prepare), { name: 'InvalidStateError' });
      assert.deepEqual(f.receiver.records(), f.reentryEvidence.before);
      f.revocations = f.waiters.filter(choice => ['queued', 'ready'].includes(f.receiver.get(choice.memberId, choice.source)?.state))
        .map(choice => f.receiver.cancel(choice.memberId, choice.intentId));
      assert.equal(f.prepares, f.reentryEvidence.prepares); assert.equal(m.fileResources.usedBytes, f.reentryEvidence.bytes);
    } }), b = f.add('b'), c = f.add('c');
    const source = b.source({ sizeBytes: 1 }), otherSource = c.source();
    const queuedSources = Array.from({ length: 3 }, () => b.source()), otherSources = Array.from({ length: 3 }, () => c.source());
    f.idle = [['b', b.source()], ['c', c.source()]];
    const target = sink({ abort: () => aborting.promise }); let writes = 0;
    target.write = async () => { writes++; throw writeError; };
    const first = f.receiver.select('b', source, async () => target), other = f.receiver.select('c', otherSource, f.prepare);
    f.waiters = [...queuedSources.map(s => f.receiver.select('b', s, f.prepare)), ...otherSources.map(s => f.receiver.select('c', s, f.prepare))];
    await f.receiver.cancel('c', other.intentId);
    assert.equal(f.receiver.get('c', otherSources[0]).state, 'ready');
    const offer = b.offer(first.request);
    await until(() => f.receiver.get('b', source).state === 'transferring');
    b.channel.dispatchEvent(new MessageEvent('message', { data: m.encodeFileChunk(offer.transferId, 0, new Uint8Array([7])) }));
    await until(() => target.aborts === 1 && f.receiver.get('b', source).state === 'failed');
    const original = f.receiver.get('b', source), reservedBytes = m.fileResources.usedBytes;
    assert.equal(writes, 1); assert.equal(original.errorName, writeError.name); assert.equal(original.errorStage, 'receive-write');
    assert.equal(original.cleanup, 'pending');
    for (const [index, choice] of f.waiters.entries()) assert.deepEqual(f.receiver.get(choice.memberId, choice.source),
      { ...choice, state: index === 3 ? 'ready' : 'queued' });
    const cancellation = f.receiver.cancel('b', first.intentId);
    assert.equal(f.receiver.cancel('b', first.intentId), cancellation);
    const rejectedCancel = assert.rejects(cancellation, error => error === cleanupError);
    aborting.reject(cleanupError); await rejectedCancel;
    await until(() => f.reentryEvidence); await Promise.all(f.revocations);
    const failed = f.receiver.get('b', source);
    assert.deepEqual(failed, { ...original, available: false, channelReason: 'channel-unavailable', cleanup: 'failed' });
    assert.equal(m.fileResources.usedBytes, reservedBytes - 32768); assert.equal(target.aborts, 1);
    assert.equal(f.errors.filter(e => e.intentId === first.intentId && e.name === cleanupError.name).length, 1);
    assert.equal(f.errors.filter(e => !e.intentId && e.transferId === offer.transferId && e.name === cleanupError.name).length, 1);
    for (const choice of f.waiters) assert.deepEqual(f.receiver.get(choice.memberId, choice.source),
      choice.memberId === 'b' ? undefined : { ...choice, state: 'cancelled' });
    assert.equal(f.receiver.cancel('b', first.intentId), cancellation);
    await assert.rejects(f.receiver.removeMember('b'), error => error === cleanupError);
    assert.equal(f.receiver.close('b', source), cancellation);
    const disposal = f.receiver.dispose(); assert.equal(f.receiver.dispose(), disposal);
    await assert.rejects(disposal, error => error === cleanupError);
    report.multiWaiterDualError = { first, offer, original, failed, cleanup: f.errors, reentry: f.reentryEvidence,
      reservedBytes, retainedBytes: m.fileResources.usedBytes, writes, aborts: target.aborts };
    await f.dispose();
    report.multiWaiterDualError.sessionDisposals = f.sessionDisposals;
    report.multiWaiterDualError.retainedAfterDisposal = m.fileResources.usedBytes;
    assert.equal(m.fileResources.usedBytes, reservedBytes - 65536);
    assert.deepEqual(f.sessionDisposals, [{ memberId: 'b', status: 'rejected', name: cleanupError.name },
      { memberId: 'c', status: 'fulfilled' }]);
  });
  await check('unselected-revocation-publishes-channel-reason-before-record-collection', async () => {
    for (const kind of ['invalid-frame', 'channel-error', 'channel-closed', 'connection-interrupted']) {
      const f = fixture(), peer = f.add('b'), source = peer.source(), bytes = m.fileResources.usedBytes;
      if (kind === 'invalid-frame') peer.channel.receive({ version: 5, type: 'unknown' });
      else if (kind === 'connection-interrupted') peer.session.disconnect();
      else peer.channel.dispatchEvent(new Event(kind === 'channel-error' ? 'error' : 'close'));
      const last = f.snapshots.at(-1);
      assert.equal(last.available, false); assert.equal(last.state, 'idle');
      assert.equal(last.channelReason, kind); assert.equal(last.cleanup, 'none');
      assert.equal(last.intentId, undefined); assert.equal(last.request, undefined); assert.equal(last.transferId, undefined);
      assert.equal(f.receiver.size, 0); assert.equal(f.receiver.activeCount, 0); assert.equal(f.prepares, 0);
      assert.equal(m.fileResources.usedBytes, bytes - 32768);
      const next = f.add('b'), replacement = next.source({ sourceId: source.sourceId });
      const before = f.receiver.get('b', replacement);
      f.receiver.stopped('b', kind);
      assert.deepEqual(f.receiver.get('b', replacement), before);
      assert.equal(before.channelReason, undefined); await f.dispose();
    }
  });
  await check('accept-budget-failure-retains-stage-and-unhanded-cleanup-before-new-selection', async () => {
    const f = fixture(), peer = f.add('b'), source = peer.source(), opening = deferred(), target = sink();
    const initialBytes = m.fileResources.usedBytes;
    const reservation = m.fileResources.reserve(m.FILE_PAGE_PAYLOAD_BYTES_MAX - initialBytes - m.FILE_INTEGRITY_STATE_BYTES);
    assert.ok(reservation);
    try {
      const first = f.receiver.select('b', source, () => opening.promise), offer = peer.offer(first.request);
      await until(() => f.receiver.get('b', source).state === 'failed');
      const failed = f.receiver.get('b', source);
      assert.equal(failed.errorName, 'FileBudgetError'); assert.equal(failed.errorStage, 'receive-accept');
      assert.equal(failed.transferId, offer.transferId); assert.equal(failed.cleanup, 'pending');
      assert.equal(failed.writtenBytes, 0); assert.equal(target.aborts, 0);
      assert.equal(peer.channel.sent.filter(frame => frame.type === 'file-accept').length, 0);
      assert.throws(() => f.receiver.select('b', source, f.prepare), { name: 'InvalidStateError' });
      opening.resolve(target);
      await until(() => f.receiver.get('b', source).cleanup === 'complete');
      assert.equal(target.aborts, 1); assert.equal(f.receiver.activeCount, 0);
      reservation.release(); assert.equal(m.fileResources.usedBytes, initialBytes);
      const next = f.receiver.select('b', source, f.prepare);
      assert.notEqual(next.intentId, first.intentId); assert.notEqual(next.request.requestId, first.request.requestId);
      assert.equal(next.errorName, undefined); assert.equal(next.errorStage, undefined);
      peer.offer(next.request); await until(() => f.receiver.get('b', source).state === 'transferring');
      await f.receiver.cancel('b', next.intentId);
    } finally { opening.resolve(target); reservation.release(); await f.dispose(); }
  });
  await check('settled-attempt-late-accept-rejection-cannot-fail-a-new-selection-of-the-same-source', async () => {
    const f = fixture(), peer = f.add('b'), source = peer.source(), observed = deferred();
    const accept = f.files.accept;
    let nativeAccept;
    f.files.accept = function(...args) {
      const operation = Reflect.apply(accept, this, args);
      nativeAccept = operation;
      return observed.promise; // Only delay the consumer's observation, never its factory or native work.
    };
    const first = f.receiver.select('b', source, f.prepare);
    peer.offer(first.request);
    await nativeAccept;
    await f.receiver.cancel('b', first.intentId);
    await until(() => f.receiver.activeCount === 0);
    assert.equal(f.receiver.get('b', source).cleanup, 'complete');
    f.files.accept = accept;
    const second = f.receiver.select('b', source, f.prepare), bytes = m.fileResources.usedBytes;
    const changes = f.snapshots.length;
    observed.reject(new DOMException('Old accept observer only', 'NotAllowedError'));
    await tick();
    assert.deepEqual(f.receiver.get('b', source), second);
    assert.equal(f.snapshots.length, changes);
    assert.equal(f.receiver.activeCount, 1);
    assert.equal(m.fileResources.usedBytes, bytes);
    await f.receiver.cancel('b', second.intentId); await f.dispose();
  });
  await check('33-and-40-complete-identities-same-names-and-duplicate-directory-with-zero-preparation', async () => {
    const f = fixture(), b = f.add('b'), c = f.add('c');
    const bSources = Array.from({ length: 33 }, () => b.source()), cSources = Array.from({ length: 40 }, () => c.source());
    assert.equal(f.receiver.size, 73); assert.equal(new Set(f.receiver.records().map(e => m.fileReceiverKey(e.memberId, e.source))).size, 73);
    assert.equal(f.receiver.received('b', { operation: 'add', source: bSources[0] }), true);
    assert.equal(f.receiver.received('b', { operation: 'add', source: { ...bSources[0], sizeBytes: 1 } }), false);
    assert.equal(f.receiver.received('b', { operation: 'add', source: cSources[0] }), false);
    assert.equal(f.receiver.size, 73); assert.equal(f.prepares, 0); assert.equal(f.accepts, 0);
    assert.equal(f.receiver.activeCount, 0); assert.equal(b.events.length + c.events.length, 0);
    assert.equal(timers.size, 0); assert.equal(m.fileResources.usedBytes, 65536);
    b.close(bSources[0]); assert.equal(f.receiver.get('b', bSources[0]), undefined);
    assert.equal(f.receiver.received('b', { operation: 'add', source: bSources[0] }), false);
    await f.dispose(); assert.equal(f.receiver.size, 0);
  });
  await check('local-decline-validates-complete-source-and-is-idempotent-with-no-wire-or-content-resources', async () => {
    const f = fixture(), b = f.add('b'), c = f.add('c'), source = b.source(), other = b.source();
    const parallel = c.source({ sourceId: source.sourceId });
    const before = { frames: b.channel.sent.length + c.channel.sent.length, bytes: m.fileResources.usedBytes, changes: f.snapshots.length };
    for (const patch of [{ sourceId: crypto.randomUUID() }, { sourceSequence: source.sourceSequence + 9 },
      { sourceGeneration: crypto.randomUUID() }, { name: 'wrong' }, { sizeBytes: 1 }, { mediaType: 'text/plain' }]) {
      assert.equal(f.receiver.decline('b', { ...source, ...patch }), false);
    }
    assert.equal(f.receiver.decline('c', source), false);
    assert.equal(f.receiver.decline('b', source), true);
    assert.equal(f.receiver.decline('b', source), true);
    const declined = f.receiver.get('b', source);
    assert.equal(declined.state, 'declined'); assert.equal(declined.available, true); assert.equal(declined.cleanup, 'none');
    assert.equal(declined.intentId, undefined); assert.equal(declined.request, undefined); assert.equal(declined.transferId, undefined);
    assert.equal(declined.reason, undefined); assert.equal(declined.writtenBytes, 0);
    assert.equal(f.receiver.get('b', other).state, 'idle'); assert.equal(f.receiver.get('c', parallel).state, 'idle');
    assert.equal(b.session.catalog.remoteSources.length, 2); assert.equal(f.snapshots.length, before.changes + 1);
    assert.equal(b.channel.sent.length + c.channel.sent.length, before.frames); assert.equal(m.fileResources.usedBytes, before.bytes);
    assert.equal(f.prepares, 0); assert.equal(f.accepts, 0); assert.equal(f.receiver.activeCount, 0); assert.equal(timers.size, 0);
    assert.equal(f.receiver.received('b', { operation: 'add', source }), true);
    b.channel.receive({ version: 5, type: 'file-source-add', ...source, catalogSequence: 1 });
    assert.deepEqual(f.receiver.get('b', source), declined);
    await f.dispose(); assert.equal(f.receiver.decline('b', source), false);
  });
  await check('declined-source-can-be-explicitly-selected-with-real-rejection-delivery-and-new-intent-facts', async () => {
    const f = fixture(), b = f.add('b'), source = b.source();
    assert.equal(f.receiver.decline('b', source), true);
    const first = f.receiver.select('b', source, f.prepare);
    assert.equal(first.state, 'waiting'); assert.equal(first.request.requestSequence, 1); assert.equal(f.prepares, 1);
    assert.equal(f.receiver.decline('b', source), false);
    b.channel.receive({ ...first.request, type: 'file-source-reject', reason: 'unavailable' });
    await until(() => f.receiver.activeCount === 0);
    const rejected = f.receiver.get('b', source);
    assert.equal(rejected.state, 'rejected'); assert.equal(rejected.reason, 'unavailable');
    assert.equal(f.receiver.decline('b', source), false); assert.deepEqual(f.receiver.get('b', source), rejected);
    const next = f.receiver.select('b', source, f.prepare), offer = b.offer(next.request);
    assert.notEqual(next.intentId, first.intentId); assert.notEqual(next.request.requestId, first.request.requestId);
    assert.equal(next.request.requestSequence, 2); assert.equal(next.reason, undefined);
    await until(() => f.receiver.get('b', source).state === 'transferring');
    assert.equal(f.receiver.decline('b', source), false);
    b.channel.receive({ version: 5, type: 'file-end', transferId: offer.transferId, sizeBytes: 0, sha256: createHash('sha256').digest('hex') });
    await until(() => f.receiver.get('b', source).cleanup === 'complete');
    const delivered = f.receiver.get('b', source); assert.equal(delivered.state, 'delivered');
    assert.equal(f.receiver.decline('b', source), false); assert.deepEqual(f.receiver.get('b', source), delivered);
    assert.equal(f.receiver.requestChanged('b', { state: 'rejected', request: first.request, reason: 'busy' }), false);
    await f.dispose();
  });
  await check('decline-leaves-selected-preparation-and-pending-cancellation-owned-while-other-idle-source-can-decline', async () => {
    const f = fixture({ changed(e, f) { if (e.state === 'preparing') {
      assert.equal(f.receiver.decline(e.memberId, e.source), false); f.checkedPreparing = true;
    } } }), b = f.add('b'), source = b.source(), other = b.source(), opening = deferred(), aborting = deferred();
    const target = sink({ abort: () => aborting.promise });
    const choice = f.receiver.select('b', source, () => opening.promise);
    assert.equal(f.checkedPreparing, true); assert.equal(f.receiver.decline('b', source), false);
    const cancellation = f.receiver.cancel('b', choice.intentId), pending = f.receiver.get('b', source);
    assert.equal(f.receiver.decline('b', source), false); assert.deepEqual(f.receiver.get('b', source), pending);
    const frames = b.channel.sent.length;
    assert.equal(f.receiver.decline('b', other), true); assert.equal(b.channel.sent.length, frames);
    const queued = f.receiver.select('b', other, f.prepare); assert.equal(queued.state, 'queued');
    assert.equal(queued.request, undefined); assert.equal(f.prepares, 0);
    opening.resolve(target); await until(() => target.aborts === 1); assert.equal(f.receiver.activeCount, 1);
    aborting.resolve(); await cancellation;
    assert.equal(f.receiver.get('b', source).state, 'cancelled'); assert.equal(f.receiver.decline('b', source), false);
    const next = f.receiver.select('b', other, f.prepare); assert.equal(next.state, 'waiting');
    await f.receiver.cancel('b', choice.intentId); assert.equal(f.receiver.get('b', other).intentId, next.intentId);
    await f.receiver.cancel('b', next.intentId); await f.dispose();
  });
  await check('decline-does-not-hide-failed-cleanup-or-unseal-content-admission', async () => {
    const failure = new DOMException('Injected cleanup failure', 'DeclineCleanupError');
    const f = fixture({ expectedCleanupError: failure.name }), b = f.add('b'), source = b.source(), other = b.source();
    const choice = f.receiver.select('b', source, async () => sink({ abort: async () => { throw failure; } }));
    await assert.rejects(f.receiver.cancel('b', choice.intentId), error => error === failure);
    const failed = f.receiver.get('b', source); assert.equal(failed.cleanup, 'failed'); assert.equal(f.receiver.activeCount, 0);
    assert.equal(f.receiver.decline('b', source), false); assert.deepEqual(f.receiver.get('b', source), failed);
    assert.equal(f.receiver.decline('b', other), true);
    assert.throws(() => f.receiver.select('b', other, f.prepare), { name: 'InvalidStateError' });
    const fresh = f.add('c'), incoming = fresh.source();
    assert.equal(f.receiver.get('c', incoming)?.state, 'idle');
    assert.equal(fresh.channel.sent.at(-1).type, 'file-source-ack');
    assert.throws(() => f.receiver.select('c', incoming, f.prepare), { name: 'InvalidStateError' });
    assert.equal(f.prepares, 0);
    assert.deepEqual(f.receiver.get('b', source), failed); assert.equal(f.errors.length, 1);
    await assert.rejects(f.receiver.close('b', source), error => error === failure);
    await assert.rejects(f.receiver.dispose(), error => error === failure); assert.equal(f.receiver.size, 1); await f.dispose();
  });
  await check('decline-callback-reentry-preserves-close-dispose-or-explicit-selection-without-republishing', async () => {
    for (const action of ['close', 'dispose', 'select']) {
      const f = fixture({ changed(e, f) { if (e.state !== 'declined' || !e.available) return;
        f.declines = (f.declines ?? 0) + 1;
        assert.equal(f.receiver.decline(e.memberId, e.source), true);
        if (action === 'close') f.reentry = f.receiver.close(e.memberId, e.source);
        else if (action === 'dispose') f.reentry = f.receiver.dispose();
        else f.choice = f.receiver.select(e.memberId, e.source, f.prepare);
      } }), b = f.add('b'), source = b.source();
      assert.equal(f.receiver.decline('b', source), true); assert.equal(f.declines, 1);
      if (action === 'select') {
        assert.equal(f.receiver.get('b', source).intentId, f.choice.intentId);
        assert.equal(f.receiver.get('b', source).state, 'waiting'); assert.equal(f.prepares, 1);
        await f.receiver.cancel('b', f.choice.intentId);
      } else { await f.reentry; assert.equal(f.receiver.get('b', source), undefined); assert.equal(f.prepares, 0); }
      await f.dispose();
    }
  });
  await check('decline-stale-sequence-generation-and-unavailable-binding-cannot-change-replacement', async () => {
    const f = fixture(), old = f.add('b'), source = old.source();
    assert.equal(f.receiver.decline('b', source), true); old.close(source);
    assert.equal(f.receiver.get('b', source), undefined); assert.equal(f.receiver.decline('b', source), false);
    const later = old.source({ sourceId: source.sourceId });
    assert.equal(f.receiver.decline('b', source), false); assert.equal(f.receiver.get('b', later).state, 'idle');
    const replacement = f.add('b');
    assert.equal(f.receiver.decline('b', later), false); // Owner changed before any new add callback.
    const current = replacement.source({ sourceId: source.sourceId });
    assert.equal(f.receiver.decline('b', later), false); assert.equal(f.receiver.get('b', current).state, 'idle');
    assert.equal(f.receiver.decline('b', current), true);
    assert.equal(f.receiver.received('b', { operation: 'close', source: later }), false);
    f.receiver.stopped('b'); assert.equal(f.receiver.get('b', current).state, 'declined');
    await f.receiver.close('b', current); assert.equal(f.receiver.decline('b', current), false);
    assert.equal(f.receiver.received('b', { operation: 'add', source: current }), false);
    await f.dispose();
  });
  await check('local-close-forgets-only-exact-directory-without-preparation-and-old-add-cannot-revive', async () => {
    const f = fixture(), b = f.add('b'), c = f.add('c'), source = b.source(), other = b.source(), parallel = c.source({ sourceId: source.sourceId });
    const before = b.channel.sent.length;
    for (const changed of [{ ...source, sourceSequence: source.sourceSequence + 9 }, { ...source, name: 'changed.bin' },
      { ...source, sourceGeneration: crypto.randomUUID() }]) await f.receiver.close('b', changed);
    assert.equal(f.receiver.get('b', source).available, true);
    await f.receiver.close('b', source); await f.receiver.close('b', source);
    assert.equal(f.receiver.get('b', source), undefined); assert.equal(b.session.catalog.remoteSources.length, 1);
    assert.equal(f.receiver.get('b', other).available, true); assert.equal(f.receiver.get('c', parallel).available, true);
    assert.equal(f.receiver.received('b', { operation: 'add', source }), false);
    b.channel.receive({ version: 5, type: 'file-source-add', ...source, catalogSequence: 1 });
    assert.equal(f.receiver.get('b', source), undefined); assert.equal(b.session.ready, true);
    assert.ok(b.channel.sent.slice(before).every(e => e.type === 'file-source-ack'));
    assert.equal(f.prepares, 0); assert.equal(f.accepts, 0); assert.equal(f.receiver.activeCount, 0); assert.equal(timers.size, 0);
    assert.throws(() => f.receiver.select('b', source, f.prepare), { name: 'InvalidStateError' });
    b.close(source); assert.equal(b.session.ready, true);
    const next = b.source({ sourceId: source.sourceId });
    await f.receiver.close('b', source); assert.equal(f.receiver.get('b', next).available, true);
    await f.dispose(); assert.equal(f.receiver.size, 0);
  });
  await check('local-close-reentrant-preparing-and-offered-revoke-before-late-sink-or-session-handoff', async () => {
    for (const stage of ['preparing', 'offered']) {
      const f = fixture({ changed(e, f) {
        if (e.state === stage && e.available && !e.transferId) f.closing = f.receiver.close(e.memberId, e.source);
      } });
      const b = f.add('b'), source = b.source(), target = sink();
      const choice = f.receiver.select('b', source, async () => { f.prepares++; return target; });
      if (stage === 'offered') b.offer(choice.request);
      await f.closing; assert.equal(f.receiver.size, 0); assert.equal(f.receiver.activeCount, 0);
      assert.equal(b.session.catalog.remoteSources.length, 0); assert.equal(f.accepts, 0);
      assert.equal(f.prepares, stage === 'preparing' ? 0 : 1); assert.equal(target.aborts, f.prepares);
      assert.equal(f.receiver.received('b', { operation: 'add', source }), false); assert.equal(timers.size, 0);
      await f.dispose();
    }
  });
  await check('local-close-captures-prepare-reentry-and-late-unhanded-abort-without-new-request', async () => {
    const f = fixture(), b = f.add('b'), source = b.source(), opening = deferred(), aborting = deferred();
    const target = sink({ abort: () => aborting.promise });
    const choice = f.receiver.select('b', source, (_identity, signal) => {
      f.closing = f.receiver.close('b', source); assert.equal(signal.aborted, true); return opening.promise;
    });
    let done = false; void f.closing.then(() => { done = true; });
    assert.equal(choice.available, false); assert.equal(choice.request, undefined);
    assert.equal(f.receiver.close('b', source), f.closing); assert.equal(b.session.catalog.remoteSources.length, 0);
    opening.resolve(target); await until(() => target.aborts === 1); assert.equal(done, false);
    assert.equal(f.receiver.get('b', source).cleanup, 'pending');
    aborting.resolve(); await f.closing; assert.equal(f.receiver.size, 0); assert.equal(f.receiver.activeCount, 0);
    assert.equal(b.channel.sent.filter(e => e.type === 'file-source-request').length, 0); await f.dispose();
  });
  await check('local-close-after-handoff-waits-for-original-sink-and-leaves-other-source-selectable', async () => {
    const f = fixture(), b = f.add('b'), source = b.source(), other = b.source();
    const opening = deferred(), aborting = deferred(), target = sink({ abort: () => aborting.promise });
    const choice = f.receiver.select('b', source, () => opening.promise); b.offer(choice.request);
    const reserved = m.fileResources.usedBytes; assert.ok(reserved > 32768);
    const closing = f.receiver.close('b', source); assert.equal(f.receiver.close('b', source), closing);
    assert.equal(f.receiver.get('b', other).available, true);
    const queued = f.receiver.select('b', other, f.prepare); assert.equal(queued.state, 'queued');
    assert.equal(queued.request, undefined); assert.equal(f.prepares, 0);
    let done = false; void closing.then(() => { done = true; }); opening.resolve(target);
    await until(() => target.aborts === 1); assert.equal(done, false); assert.equal(m.fileResources.usedBytes, reserved);
    aborting.resolve(); await closing; assert.equal(f.receiver.get('b', source), undefined); assert.equal(m.fileResources.usedBytes, 32768);
    const events = b.events.length;
    b.offer(choice.request); assert.equal(b.events.length, events); assert.equal(b.channel.sent.at(-1).reason, 'declined');
    const next = f.receiver.select('b', other, f.prepare); assert.equal(next.state, 'waiting');
    b.offer(choice.request); assert.equal(b.events.length, events); assert.equal(b.channel.sent.at(-1).reason, 'declined');
    assert.equal(b.session.ready, true); assert.equal(f.receiver.get('b', other).state, 'waiting');
    await f.receiver.close('b', source); assert.equal(f.receiver.get('b', other).intentId, next.intentId);
    await f.receiver.cancel('b', next.intentId); await f.dispose();
  });
  await check('local-close-keeps-each-failed-cleanup-cause-and-seals-admission-after-active-attempts-end', async () => {
    const f = fixture({ expectedCleanupError: 'CloseCleanupError' }), b = f.add('b'), c = f.add('c');
    const sources = [b.source(), c.source()], members = ['b', 'c'];
    const errors = sources.map((_, i) => new DOMException('Local close failure ' + i, 'CloseCleanupError'));
    const aborts = sources.map(() => deferred());
    for (let i = 0; i < 2; i++) f.receiver.select(members[i], sources[i], async () => sink({ abort: () => aborts[i].promise }));
    const closing = sources.map((source, i) => f.receiver.close(members[i], source));
    const rejected = closing.map((promise, i) => assert.rejects(promise, error => error === errors[i]));
    aborts[0].reject(errors[0]); await rejected[0]; aborts[1].reject(errors[1]); await rejected[1];
    assert.equal(f.receiver.activeCount, 0); assert.equal(f.receiver.size, 2);
    for (let i = 0; i < 2; i++) {
      const view = f.receiver.get(members[i], sources[i]); assert.equal(view.available, false); assert.equal(view.cleanup, 'failed');
      assert.equal(f.receiver.close(members[i], sources[i]), closing[i]);
      await assert.rejects(f.receiver.close(members[i], sources[i]), error => error === errors[i]);
    }
    assert.throws(() => f.receiver.select('b', b.source(), f.prepare), { name: 'InvalidStateError' });
    await assert.rejects(f.receiver.dispose(), error => error === errors[0]); assert.equal(f.receiver.size, 2); await f.dispose();
  });
  await check('late-local-close-cannot-touch-same-source-id-in-replacement-native-owner', async () => {
    const f = fixture(), old = f.add('b'), source = old.source(), opening = deferred();
    const choice = f.receiver.select('b', source, () => opening.promise), closing = f.receiver.close('b', source);
    const removing = f.receiver.removeMember('b'); old.session.disconnect();
    const replacement = f.add('b'), current = replacement.source({ sourceId: source.sourceId });
    assert.notEqual(current.sourceGeneration, source.sourceGeneration);
    await f.receiver.close('b', { ...source, name: 'wrong' });
    assert.equal(f.receiver.close('b', source), closing); assert.equal(f.receiver.get('b', current).available, true);
    opening.resolve(sink()); await Promise.all([closing, removing]);
    await f.receiver.close('b', source); const next = f.receiver.select('b', current, f.prepare);
    await f.receiver.cancel('b', choice.intentId); assert.equal(f.receiver.get('b', current).intentId, next.intentId);
    assert.equal(replacement.session.catalog.remoteSources.length, 1); await f.receiver.cancel('b', next.intentId); await f.dispose();
  });
  await check('explicit-last-source-actual-request-synchronous-accept-zero-byte-delivery-and-reselection', async () => {
    const f = fixture(), b = f.add('b'), sources = Array.from({ length: 40 }, () => b.source()), source = sources.at(-1);
    const target = sink(), selection = f.receiver.select('b', source, async () => { f.prepares++; return target; });
    assert.equal(selection.state, 'waiting'); assert.equal(selection.request.sourceSequence, 40); assert.equal(selection.request.requestSequence, 1);
    assert.equal(selection.request.requestGeneration, b.generation); assert.equal(f.prepares, 1);
    const queued = f.receiver.select('b', sources[0], f.prepare);
    assert.equal(queued.state, 'queued'); assert.equal(queued.request, undefined); assert.equal(f.prepares, 1);
    assert.equal(f.receiver.requestChanged('b', { state: 'rejected', request: { ...selection.request, requestId: crypto.randomUUID() } }), false);
    const offer = b.offer(selection.request); assert.equal(f.accepts, 1); assert.equal(f.receiver.get('b', source).state, 'opening');
    await until(() => f.receiver.get('b', source).state === 'transferring');
    b.channel.receive({ version: 5, type: 'file-end', transferId: offer.transferId, sizeBytes: 0, sha256: createHash('sha256').digest('hex') });
    await until(() => f.receiver.get('b', source).cleanup === 'complete');
    assert.equal(f.receiver.get('b', source).state, 'delivered'); assert.equal(target.closes, 1); assert.equal(target.aborts, 1);
    assert.equal(f.receiver.activeCount, 0); assert.equal(timers.size, 0);
    assert.equal(f.receiver.get('b', sources[0]).state, 'ready');
    await f.receiver.cancel('b', queued.intentId);
    const next = f.receiver.select('b', source, f.prepare); assert.equal(next.request.requestSequence, 2);
    assert.notEqual(next.intentId, selection.intentId); assert.notEqual(next.request.requestId, selection.request.requestId);
    await f.receiver.cancel('b', selection.intentId); assert.equal(f.receiver.get('b', source).state, 'waiting');
    assert.equal(f.receiver.transfer(b.events[0]), false); await f.receiver.cancel('b', next.intentId); await f.dispose();
  });
  await check('session-busy-null-three-reject-reasons-and-session-owned-15-second-deadline', async () => {
    const f = fixture(), b = f.add('b'), source = b.source(), other = b.source();
    const external = b.session.content.request(other);
    const busy = f.receiver.select('b', source, f.prepare); assert.equal(busy.state, 'rejected'); assert.equal(busy.reason, 'busy');
    await until(() => f.receiver.activeCount === 0); await b.session.content.cancel(external);
    for (const reason of ['unavailable', 'busy', 'metadata']) {
      const s = sink(), choice = f.receiver.select('b', source, async () => s);
      b.channel.receive({ ...choice.request, type: 'file-source-reject', reason });
      await until(() => f.receiver.activeCount === 0);
      assert.equal(f.receiver.get('b', source).state, 'rejected'); assert.equal(f.receiver.get('b', source).reason, reason); assert.equal(s.aborts, 1);
    }
    b.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024;
    const pending = f.receiver.select('b', source, f.prepare); assert.equal(pending.state, 'requesting'); assert.ok(pending.request);
    assert.equal(timers.size, 1); const [timer] = timers; assert.equal(timer.ms, 15000); timer.callback();
    await until(() => f.receiver.activeCount === 0);
    assert.equal(f.receiver.get('b', source).state, 'failed'); assert.equal(f.receiver.get('b', source).failureStage, 'source-wait');
    assert.equal(f.receiver.get('b', source).errorName, 'TimeoutError'); assert.equal(timers.size, 0);
    b.channel.bufferedAmount = 0; b.channel.wake();
    assert.ok(!b.channel.sent.some(e => e.type === 'file-source-request' && e.requestId === pending.request.requestId));
    await f.dispose();
  });
  await check('synchronous-selection-and-sent-cancellation-never-leave-a-request-or-late-sink', async () => {
    for (const stage of ['preparing', 'waiting']) {
      const f = fixture({ changed(e, f) { if (e.state === stage) f.cancelled = f.receiver.cancel(e.memberId, e.intentId); } });
      const b = f.add('b'), source = b.source(), target = sink();
      const selected = f.receiver.select('b', source, async () => { f.prepares++; return target; });
      await f.cancelled; assert.equal(selected.state, 'cancelled'); assert.equal(f.receiver.activeCount, 0);
      assert.equal(f.prepares, stage === 'preparing' ? 0 : 1); assert.equal(target.aborts, stage === 'preparing' ? 0 : 1);
      assert.equal(timers.size, 0); assert.equal(b.channel.sent.filter(e => e.type === 'file-source-cancel').length, stage === 'preparing' ? 0 : 1);
      await f.dispose();
    }
  });
  await check('prepare-reentrant-close-installs-opening-before-external-code-and-waits-for-late-abort', async () => {
    const f = fixture(), b = f.add('b'), source = b.source(), opening = deferred(), aborting = deferred();
    const target = sink({ abort: () => aborting.promise });
    const choice = f.receiver.select('b', source, (_source, signal) => { b.close(source); assert.equal(signal.aborted, true); return opening.promise; });
    assert.equal(choice.available, false); assert.equal(choice.state, 'cancelled'); assert.equal(choice.request, undefined);
    let done = false; const cancelled = f.receiver.cancel('b', choice.intentId).then(() => { done = true; });
    await tick(); assert.equal(done, false); assert.equal(f.receiver.activeCount, 1); assert.equal(timers.size, 0);
    opening.resolve(target); await until(() => target.aborts === 1); assert.equal(done, false);
    aborting.resolve(); await cancelled; assert.equal(f.receiver.size, 0); assert.equal(f.receiver.activeCount, 0); await f.dispose();
  });
  await check('offered-callback-close-or-dispose-cleans-before-first-offered-transfer-publish', async () => {
    for (const action of ['close', 'dispose']) {
      const f = fixture({ changed(e, f) { if (e.state === 'offered' && !e.transferId) {
        if (action === 'close') f.peers.get(e.memberId).close(e.source); else f.disposing = f.receiver.dispose();
      } } });
      const b = f.add('b'), source = b.source(), target = sink(), choice = f.receiver.select('b', source, async () => target);
      b.offer(choice.request); await until(() => f.receiver.activeCount === 0); if (f.disposing) await f.disposing;
      assert.equal(f.accepts, 0); assert.equal(b.events.filter(e => e.state === 'offered').length, 0);
      assert.equal(target.aborts, 1); assert.equal(m.fileResources.usedBytes, 32768); await f.dispose();
    }
  });
  await check('session-handoff-owns-late-opening-on-member-removal-and-blocks-reselection-until-abort', async () => {
    const f = fixture(), b = f.add('b'), source = b.source(), opening = deferred(), aborting = deferred(), target = sink({ abort: () => aborting.promise });
    const choice = f.receiver.select('b', source, () => opening.promise); b.offer(choice.request);
    assert.equal(f.accepts, 1); assert.equal(f.receiver.get('b', source).state, 'opening');
    let done = false; const removed = f.receiver.removeMember('b', 'connection-interrupted').then(() => { done = true; });
    const visible = f.receiver.get('b', source); assert.equal(visible.available, false); assert.equal(visible.channelReason, 'connection-interrupted');
    const reserved = m.fileResources.usedBytes; assert.ok(reserved > 32768);
    opening.resolve(target); await until(() => target.aborts === 1); assert.equal(done, false); assert.equal(m.fileResources.usedBytes, reserved);
    aborting.resolve(); await removed; assert.equal(target.aborts, 1); assert.equal(f.receiver.size, 0);
    assert.equal(m.fileResources.usedBytes, 32768); await f.dispose();
  });
  await check('preparation-errors-keep-real-download-stage-before-and-after-session-handoff', async () => {
    globalThis.window = { isSecureContext: false };
    try {
      for (const handed of [false, true]) {
        const f = fixture(), b = f.add('b'), source = b.source(), choice = f.receiver.select('b', source);
        if (handed) b.offer(choice.request);
        await until(() => f.receiver.activeCount === 0);
        const view = f.receiver.get('b', source);
        assert.equal(view.state, 'failed'); assert.equal(view.errorName, 'NotSupportedError');
        assert.equal(view.errorStage, 'download-capability'); assert.equal(view.failureStage, 'download-prepare');
        assert.equal(view.cleanup, 'complete'); await f.dispose();
      }
    } finally { delete globalThis.window; }
  });
  await check('pre-handoff-abort-and-preparation-AggregateError-preserve-failure-and-seal-admission', async () => {
    for (const aggregate of [false, true]) {
      const name = aggregate ? 'AggregateError' : 'ReceiverCleanupError';
      const f = fixture({ expectedCleanupError: name, cleanupError(_event, f) {
        assert.throws(() => f.receiver.select('b', f.nextSource, f.prepare), { name: 'InvalidStateError' });
        assert.equal(f.prepares, 0); f.failureReentered = true;
      } }), b = f.add('b'), source = b.source();
      f.nextSource = b.source();
      const target = sink({ abort: async () => { throw new DOMException('Injected sink cleanup failure', name); } });
      const choice = f.receiver.select('b', source, async () => { if (aggregate) throw new AggregateError([new Error('prepare'), new Error('cleanup')]); return target; });
      if (!aggregate) await assert.rejects(f.receiver.cancel('b', choice.intentId), { name });
      await until(() => f.errors.length === 1); assert.equal(f.failureReentered, true);
      assert.equal(f.receiver.get('b', source).cleanup, 'failed'); b.close(source);
      assert.equal(f.receiver.get('b', source).cleanup, 'failed');
      assert.throws(() => f.receiver.select('b', b.source(), f.prepare), { name: 'InvalidStateError' });
      await assert.rejects(f.receiver.dispose(), { name }); assert.equal(f.receiver.size, 1); await f.dispose();
    }
  });
  await check('pending-dispose-keeps-late-unhanded-abort-or-AggregateError-and-seals-synchronous-error-reentry', async () => {
    for (const aggregate of [false, true]) {
      const name = aggregate ? 'AggregateError' : 'ReceiverCleanupError';
      let failure, other;
      const f = fixture({ expectedCleanupError: name, cleanupError(_event, f) {
        const before = f.prepares;
        assert.throws(() => f.receiver.select('c', other, f.prepare), { name: 'InvalidStateError' });
        assert.equal(f.prepares, before); f.reentered = true;
      } });
      const b = f.add('b'), c = f.add('c'), source = b.source(); other = c.source();
      const opening = deferred(), aborting = deferred();
      failure = aggregate ? new AggregateError([new Error('prepare'), new Error('cleanup')], 'Preparation cleanup failed')
        : new DOMException('Late sink cleanup failed', name);
      const target = sink({ abort: () => aborting.promise });
      const choice = f.receiver.select('b', source, () => opening.promise);
      const cancel = f.receiver.cancel('b', choice.intentId), disposing = f.receiver.dispose();
      assert.equal(f.receiver.dispose(), disposing);
      let done = false; void disposing.then(() => { done = true; }, () => { done = true; });
      const rejectedCancel = assert.rejects(cancel, error => error === failure);
      const rejectedDispose = assert.rejects(disposing, error => error === failure);
      await tick(); assert.equal(done, false); assert.equal(f.receiver.activeCount, 1);
      assert.equal(f.receiver.get('b', source).cleanup, 'pending');
      if (aggregate) opening.reject(failure);
      else { opening.resolve(target); await until(() => target.aborts === 1); assert.equal(done, false); aborting.reject(failure); }
      await Promise.all([rejectedCancel, rejectedDispose]); await until(() => f.reentered);
      assert.equal(target.aborts, aggregate ? 0 : 1); assert.equal(f.receiver.activeCount, 0);
      assert.equal(f.receiver.size, 1); assert.equal(f.receiver.get('b', source).cleanup, 'failed');
      assert.equal(f.errors.length, 1); assert.equal(timers.size, 0); await f.dispose();
    }
  });
  await check('same-source-id-new-native-generation-ignores-old-close-request-transfer-and-intent', async () => {
    const f = fixture(), old = f.add('b'), source = old.source(), selected = f.receiver.select('b', source, f.prepare);
    old.offer(selected.request); const oldEvent = old.events[0]; await f.receiver.removeMember('b'); await old.session.dispose();
    const next = f.add('b'), replacement = next.source({ sourceId: source.sourceId });
    const currentChoice = f.receiver.select('b', replacement, f.prepare); next.offer(currentChoice.request);
    await until(() => f.receiver.get('b', replacement).state === 'transferring');
    const before = f.receiver.get('b', replacement);
    assert.notEqual(replacement.sourceGeneration, source.sourceGeneration);
    assert.equal(f.receiver.received('b', { operation: 'close', source }), false);
    assert.equal(f.receiver.requestChanged('b', { state: 'offered', request: selected.request }), false);
    assert.equal(f.receiver.transfer(oldEvent), false); f.receiver.stopped('b');
    await f.receiver.cancel('b', selected.intentId); assert.deepEqual(f.receiver.get('b', replacement), before);
    await f.receiver.cancel('b', currentChoice.intentId); await f.dispose();
  });
  await check('replacement-reentry-does-not-overwrite-already-selected-new-directory-record', async () => {
    let replacement;
    const f = fixture({ changed(e, f) {
      if (replacement && !e.available) {
        const source = replacement; replacement = null;
        assert.equal(f.receiver.received('b', { operation: 'add', source }), true);
        f.innerSelection = f.receiver.select('b', source, f.prepare);
      }
    } });
    const old = f.add('b'), source = old.source(), next = f.add('b');
    replacement = { sourceId: source.sourceId, sourceSequence: 1, sourceGeneration: next.remote,
      name: 'same.bin', sizeBytes: 0, mediaType: '' };
    const current = next.source(replacement);
    assert.equal(f.receiver.get('b', current).intentId, f.innerSelection.intentId);
    assert.equal(f.receiver.get('b', current).state, 'waiting');
    assert.equal(f.receiver.activeCount, 1);
    await f.receiver.cancel('b', f.innerSelection.intentId); await f.dispose();
  });
  assert.equal(m.fileResources.usedBytes, 0); assert.equal(timers.size, 0);
  globalThis.setTimeout = setTimer; globalThis.clearTimeout = clearTimer;
  report.native = process.argv.includes('--unit-only') ? null : await verifyFileCatalogBrowser(out, { receiverOwner: true });
} catch (error) { report.error = { message: error.message, stack: error.stack }; process.exitCode = 1; console.error(error); }
finally {
  for (const f of fixtures) await f.dispose();
  globalThis.setTimeout = setTimer; globalThis.clearTimeout = clearTimer;
  report.remainingResourceBytes = m.fileResources.usedBytes; report.remainingRequestTimers = timers.size;
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2)); console.log(out);
}
