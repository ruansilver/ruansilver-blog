import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { installTransferProductMeasurement } from './transfer-product-measurement.mjs';
import { installTransferSourceMeasurement } from './transfer-source-measurement.mjs';
import { createTransferProductProbePlugin } from './transfer-product-probe.mjs';

const out = path.resolve('output/transfer-product-measurement', `run-${process.pid}-${randomUUID()}`);
await mkdir(out, { recursive: true });
const report = { step: 'S151', passed: true, checks: [], sources: [],
  scope: 'Single bounded installation with original instrumented RTC/draft/dispatch/file-session/FileSave, file/text ACK ledgers and nonzero ACK method boundary. Deterministic PC/channel/picker/stream boundaries. Includes held read/open/write/close/getFile, original native/proxy/public/started success windows, normal terminals and independent FileSave late-commit callbacks. Actual browser generations and original parent totals belong to S150/S151.' };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = async () => { for (let i = 0; i < 70; i++) await Promise.resolve(); };
async function check(name, run) {
  try { await run(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
const key = Symbol.for('ruansilver.verify.product-measurement.fixture');
const installKey = Symbol.for('ruansilver.verify.product-measurement');
const consumer = path.join(out, 'consumer.mjs');
await writeFile(consumer, `const key = Symbol.for('ruansilver.verify.product-measurement.fixture');
export const event = (name, context) => globalThis[key]?.event(name, context);
export const invoke = (name, context, call) => globalThis[key] ? globalThis[key].invoke(name, context, call) : call();\n`);
const entry = `export { createFileDraft } from './src/lib/transfer/file-draft.ts';
export { createFileDispatch } from './src/lib/transfer/file-dispatch.ts';
export { createRtcSession } from './src/lib/transfer/rtc-session.ts';
export { createFileSession, FILE_PROGRESS_TIMEOUT_MS } from './src/lib/transfer/file-session.ts';
export { encodeFileChunk } from './src/lib/transfer/file-protocol.ts';`;
const built = await build({ stdin: { contents: entry, resolveDir: process.cwd() }, bundle: true, write: false,
  platform: 'node', format: 'esm', plugins: [createTransferProductProbePlugin({ probeModule: consumer,
    onSource: source => report.sources.push(source) })] });
await writeFile(path.join(out, 'instrumented.mjs'), built.outputFiles[0].text);
report.instrumentedSha256 = createHash('sha256').update(built.outputFiles[0].text).digest('hex');
const product = await import(pathToFileURL(path.join(out, 'instrumented.mjs')));
class Channel extends EventTarget {
  readyState = 'open'; bufferedAmount = 0; calls = 0; controlTypes = []; controlFrames = [];
  send(data) { assert.equal(this.readyState, 'open'); this.calls++; this.last = data;
    if (typeof data === 'string') {
      const frame = JSON.parse(data); this.controlTypes.push(frame.type); this.controlFrames.push(frame);
    }
  }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed'; this.dispatchEvent(new Event('close'));
  }
  receive(data) { this.dispatchEvent(new MessageEvent('message', { data: data instanceof ArrayBuffer ? data : JSON.stringify({ version: 1, ...data }) })); }
}
function fixture(options = {}) {
  const previousWindow = globalThis.window, previousPC = globalThis.RTCPeerConnection;
  const events = new EventTarget(), document = new EventTarget(), timers = new Map();
  const f = { timeMs: 0, nextTimer: 0, nativeWrites: 0, aborts: 0, sizeBytes: 1, rootCalls: 0,
    channels: new Map(), textChannels: new Map(), peers: new Map(), transfers: new Map(), cleanupErrors: [], last: {}, streams: new WeakMap(), api: null };
  class Stream {
    write(...args) { const [bytes] = args; f.nativeWrites++; f.last.nativeArgs = args; f.last.nativeBytes = bytes; f.last.nativeReceiver = this;
      return f.last.nativePromise = options.write?.(bytes) ?? Promise.resolve(); }
    close(...args) { f.last.closeReceiver = this; f.last.closeArgs = args;
      return f.last.closePromise = options.close?.() ?? Promise.resolve(); }
    abort(...args) { f.aborts++; f.last.abortReceiver = this; f.last.abortArgs = args;
      return f.last.abortPromise = options.abort?.() ?? Promise.resolve(); }
  }
  class Handle {
    createWritable(...args) { const stream = new Stream(); f.last.stream = stream;
      f.last.createReceiver = this; f.last.createArgs = args;
      return f.last.createPromise = options.createWritable?.(stream) ?? Promise.resolve(stream); }
    getFile(...args) { f.last.getFileReceiver = this; f.last.getFileArgs = args;
      return f.last.getFilePromise = options.getFile?.() ?? Promise.resolve({ size: f.sizeBytes }); }
  }
  class PC extends EventTarget {
    connectionState = 'connected'; sctp = { maxMessageSize: 65536 }; localDescription = null;
    createDataChannel(label) { const channel = new Channel(); channel.label = channel.protocol = label;
      channel.ordered = true; channel.maxRetransmits = channel.maxPacketLifeTime = null; return channel; }
    async createOffer() { return { type: 'offer', sdp: 'deterministic' }; }
    async setLocalDescription(value) { this.localDescription = value; }
    close() { this.connectionState = 'closed'; }
  }
  let scope = { Blob, File, HTMLInputElement: class {}, Promise, Uint8Array, document, isSecureContext: true,
    FileSystemFileHandle: Handle, FileSystemWritableFileStream: Stream, performance: { now: () => ++f.timeMs },
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    showSaveFilePicker(...args) { assert.equal(this, scope); f.last.pickerReceiver = this; f.last.pickerArgs = args;
      return f.last.pickerPromise = options.picker?.() ?? Promise.resolve(new Handle()); } };
  scope = options.scopeHook?.(scope) ?? scope;
  const originals = [[scope, 'showSaveFilePicker'], [Blob.prototype, 'slice'], [Blob.prototype, 'arrayBuffer'],
    [Handle.prototype, 'createWritable'], [Handle.prototype, 'getFile'],
    ...['write', 'close', 'abort'].map(name => [Stream.prototype, name])]
    .map(([target, name]) => ({ target, name, descriptor: Object.getOwnPropertyDescriptor(target, name) }));
  function restored() {
    for (const method of originals) assert.deepEqual(Object.getOwnPropertyDescriptor(method.target, method.name), method.descriptor);
    for (const symbol of ['product-measurement', 'source-measurement', 'file-save-delay', 'save-measurement']) assert.equal(scope[Symbol.for(`ruansilver.verify.${symbol}`)], undefined);
  }
  try {
    f.api = installTransferProductMeasurement(scope, { realmId: 'fixture', delayMs: options.delayMs ?? 0, ackDelayMs: options.ackDelayMs ?? 0,
      now: options.now ? () => options.now(f) : undefined,
      setTimer(callback, ms) { const token = ++f.nextTimer; timers.set(token, { callback, ms }); options.setTimer?.(f); return token; },
      clearTimer(token) { if (options.clearThrows) throw Error('clear fixture'); timers.delete(token); } });
  } catch (error) { if (!options.restoreFailure) restored(); throw error; }
  globalThis.window = scope; globalThis.RTCPeerConnection = PC;
  globalThis[key] = {
    event(name, context) {
      f.api.event(name, context);
      if (name === 'rtc-created') f.rtcKey = context.rtc;
      if (!f.last.failureEvent && !f.api.snapshot().authority.valid) f.last.failureEvent = name;
      if (name === 'channel-bound' && context.kind === 'file') f.channels.set(context.peer.id, context.channel);
      if (name === 'channel-bound' && context.kind === 'text') { f.textChannels.set(context.peer.id, context.channel); f.peers.set(context.peer.id, context.peer); }
      if (name === 'transfer-created') f.transfers.set(`${context.memberId}:${context.transfer.direction}`, context);
      if (name === 'save-owned') f.last.sink = context.sink;
      if (name === 'save-cleanup') f.last.saveCleanup = context.promise;
      if (name === 'transfer-cleanup') f.last.transferCleanup = context.promise;
      options.onEvent?.(name, context, f);
    },
    invoke(name, context, call) {
      const result = f.api.invoke(name, context, () => {
        const original = call(); if (['source-read', 'save-open', 'save-write', 'save-close'].includes(name)) f.last[name] = original;
        return original;
      });
      if (['source-read', 'save-open', 'save-write', 'save-close'].includes(name)) assert.equal(result, f.last[name]);
      options.onInvoke?.(name, context, result, f);
      return result;
    },
  };
  const mount = {}, lifetime = new AbortController(), room = { memberId: 'a' };
  const context = { mount, room, generation: 1, signal: lifetime.signal, current: () => !lifetime.signal.aborted };
  const draft = f.api.invoke('mount-draft', { mount, signal: lifetime.signal }, () => product.createFileDraft());
  f.api.event('room-joined', context);
  let dispatch;
  const rtc = f.api.invoke('room-rtc', context, () => product.createRtcSession('a', () => true,
    { states() {}, text() {}, sent(message) { f.last.textStatus = message; }, file(event) { options.onTransfer?.(event); dispatch?.transfer(event); },
      fileCleanupError(event) { f.cleanupErrors.push(event); } }));
  dispatch = f.api.invoke('room-dispatch', context, () => product.createFileDispatch(rtc.files,
    { changed(snapshot) { if (snapshot.submitted) draft.remove(snapshot.sourceId); }, cleanupError() {} }));
  const teardown = async () => { f.rootCalls++; f.api.event('room-stop', { mount, generation: 1 });
    const cleanups = [dispatch.dispose(), rtc.dispose()]; f.last.rootDispose = cleanups[1];
    f.last.rootSettled = false; f.last.rootResults = await Promise.allSettled(cleanups);
    f.last.rootSettled = true; lifetime.abort(); };
  // Nonzero fault scenarios use the same owned microtask as the real Astro
  // consumer, so cleanup starts after the current product stack finishes.
  if (!options.lateRoot) f.api.setTeardown(options.deferRoot ? () => Promise.resolve().then(teardown) : teardown);
  Object.assign(f, { scope, events, timers, rtc, dispatch, draft, lifetime, teardown, originals, context,
    submit(text = 'hello') { return f.api.invoke('ui-text-submit', { mount, generation: 1 }, () => rtc.sendText(text)); },
    textAck(sequence, peerId = 'b', channel = f.textChannels.get(peerId)) {
      channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'text-ack', sequence }) }));
    },
    async members(ids = ['b']) { rtc.members([{ memberId: 'a' }, ...ids.map(memberId => ({ memberId }))]); await flush(); },
    send(file = new File(['x'], 'same.bin'), ids = ['b']) {
      draft.add([file]); const selected = draft.entries().at(-1); dispatch.submit([selected], ids); return selected;
    },
    offer(peerId = 'b', sizeBytes = 1) {
      f.sizeBytes = sizeBytes; const transferId = randomUUID();
      f.channels.get(peerId).receive({ type: 'file-offer', transferId, name: 'fixture.bin', sizeBytes, mediaType: '', chunkBytes: 16356 });
      return transferId;
    },
    async accept(transferId, peerId = 'b') { await rtc.files.accept(peerId, transferId); await flush(); },
    write(transferId, bytes = new Uint8Array([1]), peerId = 'b') { f.channels.get(peerId).receive(product.encodeFileChunk(transferId, 0, bytes)); },
    finish(transferId, bytes = new Uint8Array([1]), peerId = 'b') {
      f.channels.get(peerId).receive({ type: 'file-end', transferId, sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    },
    fire() { const [token, timer] = timers.entries().next().value ?? []; assert.ok(timer); timers.delete(token);
      f.timeMs += timer.ms + 1; timer.callback(); },
    async stop() { f.api.stop(); await flush(); return f.api.snapshot(); },
    async dispose() {
      try { f.api.stop(); await teardown(); await flush(); }
      finally { delete globalThis[key]; globalThis.window = previousWindow; globalThis.RTCPeerConnection = previousPC; }
    }, restored,
  });
  return f;
}

// Fixed deterministic matrix. The gate is the fixture's original Blob method.
// Browser-native settlement is certified separately.
report.readLifecycle = [];
const readInvalidations = ['cancel', 'remote-cancel', 'remote-failed', 'signal',
  'file-close', 'file-error', 'text-close', 'text-error', 'peer-replacement',
  'room-stop', 'mount-abort', 'scope-stop', 'pagehide'];
for (const action of readInvalidations) for (const outcome of ['resolve', 'reject']) {
  for (const settlementOrder of ['after-invalidation', 'queued-before-invalidation']) {
    await check(`held-read-${action}-${outcome}-${settlementOrder}`, async () => {
      const descriptor = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer');
      const gate = deferred(), reason = new Error('deterministic late read rejection');
      const value = new ArrayBuffer(1);
      let f, t, receiver, argumentCount, retireState, signalState, calls = 0;
      Object.defineProperty(Blob.prototype, 'arrayBuffer', { ...descriptor, value(...args) {
        calls++; receiver = this; argumentCount = args.length; return gate.promise;
      } });
      const settle = () => outcome === 'resolve' ? gate.resolve(value) : gate.reject(reason);
      try {
        f = fixture({ deferRoot: true, onEvent(name, context, state) {
          if (name !== 'transfer-retire' || context.transfer !== t) return;
          const owner = state.api.snapshot().directions.owners.find(owner => owner.identity.transferId === t.offer.transferId);
          retireState = { ownerLive: owner?.live, productLive: t.live, signalAborted: t.lifetime.signal.aborted };
        } });
        await f.members(['b', 'c']);
        const file = new File(['x'], 'read-lifecycle.bin'), selected = f.send(file);
        const context = f.transfers.get('b:send'); t = context.transfer;
        const channel = f.channels.get('b'), healthyChannel = f.channels.get('c'), healthyPeer = f.peers.get('c');
        const originalText = f.textChannels.get('b'), originalPeer = f.peers.get('b');
        channel.receive({ type: 'file-accept', transferId: t.offer.transferId }); await flush();
        assert.equal(calls, 1); assert.equal(argumentCount, 0);
        assert.ok(receiver instanceof Blob); assert.notEqual(receiver, file); assert.equal(receiver.size, 1);
        assert.equal(t.source, file); assert.equal(t.sink, null);
        assert.equal(f.last['source-read'], gate.promise);
        const exposed = gate.promise.then(result => { assert.equal(result, value); return 'resolved'; },
          error => { assert.equal(error, reason); return 'rejected'; });
        const before = f.api.snapshot();
        assert.deepEqual(before.directions.owners[0].pending, ['read']);
        assert.equal(before.source.pending, 1); assert.ok(t.started);
        let startedSettled = false, cleanupSettled = false;
        t.started.then(() => { startedSettled = true; }, () => { startedSettled = true; });
        t.lifetime.signal.addEventListener('abort', () => {
          const owner = f.api.snapshot().directions.owners.find(owner => owner.identity.transferId === t.offer.transferId);
          signalState = { ownerLive: owner?.live };
        }, { once: true });
        if (settlementOrder === 'queued-before-invalidation') settle();
        if (action === 'cancel') void f.dispatch.cancel(selected.sourceId, 'b');
        else if (action === 'remote-cancel' || action === 'remote-failed') channel.receive({ type: 'file-cancel',
          transferId: t.offer.transferId, reason: action === 'remote-cancel' ? 'cancelled' : 'failed' });
        else if (action === 'signal') t.lifetime.abort();
        else if (action === 'file-close') channel.close();
        else if (action === 'file-error') channel.dispatchEvent(new Event('error'));
        else if (action === 'text-close') originalText.close();
        else if (action === 'text-error') originalText.dispatchEvent(new Event('error'));
        else if (action === 'peer-replacement') {
          f.rtc.members([{ memberId: 'a' }, { memberId: 'c' }]);
          f.rtc.members([{ memberId: 'a' }, { memberId: 'b' }, { memberId: 'c' }]);
        } else if (action === 'room-stop') void f.teardown();
        else if (action === 'mount-abort') {
          // Explicit mount-signal fixture, followed by original synchronous
          // product disposal. Real controller ordering belongs to S150/S151.
          f.lifetime.abort(); void f.dispatch.dispose(); void f.rtc.dispose();
        } else if (action === 'scope-stop') f.api.stop();
        else f.events.dispatchEvent(new Event('pagehide'));
        const synchronous = f.api.snapshot();
        assert.equal(synchronous.directions.owners[0].live, false);
        assert.equal(synchronous.retainedDirections, 1); assert.equal(startedSettled, false);
        assert.equal(synchronous.source.pending, 1); assert.equal(synchronous.counts.released, 0);
        if (action === 'scope-stop' || action === 'pagehide') {
          assert.equal(f.rootCalls, 0); assert.equal(t.live, true);
          assert.equal(synchronous.teardown.pending, true);
        }
        if (action === 'signal') { assert.equal(t.live, true); assert.equal(t.cleanup, null); }
        channel.receive({ type: 'file-ack', transferId: t.offer.transferId, writtenBytes: 1 });
        const oldAck = f.api.snapshot();
        assert.equal(oldAck.counts.ackAccepted, 0); assert.equal(oldAck.valid, true);
        assert.equal(oldAck.counts.unmatchedAcks, 0);
        const originalCallbackAttached = !['text-close', 'text-error', 'peer-replacement', 'room-stop', 'mount-abort'].includes(action);
        assert.equal(oldAck.counts.ackObserved, originalCallbackAttached ? 1 : 0);
        assert.equal(oldAck.counts.staleAcks, oldAck.counts.ackObserved);
        if (settlementOrder === 'after-invalidation') {
          await flush();
          assert.equal(f.api.snapshot().retainedDirections, 1);
          assert.equal(startedSettled, false);
          if (t.cleanup) {
            t.cleanup.then(() => { cleanupSettled = true; }, () => { cleanupSettled = true; });
            await flush(); assert.equal(cleanupSettled, false);
          }
          settle();
        }
        assert.equal(await exposed, outcome === 'resolve' ? 'resolved' : 'rejected'); await flush();
        // A standalone transfer signal has no original cleanup listener. The
        // late read cannot advance, then the public cancel creates its cleanup.
        if (action === 'signal' && outcome === 'resolve') {
          assert.equal(t.cleanup, null); assert.equal(t.live, true);
          await f.rtc.files.cancel('b', t.offer.transferId); await flush();
        }
        assert.equal(startedSettled, true); assert.ok(t.cleanup); await t.cleanup; await flush();
        assert.deepEqual(retireState, { ownerLive: false, productLive: true, signalAborted: action === 'signal' });
        assert.deepEqual(signalState, { ownerLive: false });
        assert.equal(t.started, null); assert.equal(t.source, null); assert.equal(t.sink, null);
        let state = f.api.snapshot();
        assert.equal(state.directions.operations.read[outcome === 'resolve' ? 'resolved' : 'rejected'], 1);
        assert.equal(state.directions.operations.transferCleanup.resolved, 1);
        assert.equal(state.directions.operations.saveCleanup.calls, 0);
        assert.equal(state.counts.writeContinuations, 0); assert.equal(state.counts.finishContinuations, 0);
        assert.equal(state.fileAcks.counts.nativeSucceeded, 0); assert.equal(state.counts.ackCalls, 0);
        assert.equal(state.counts.savedCalls, 0); assert.equal(state.retainedDirections, 0);
        assert.equal(state.pendingDrainReactions, 0); assert.equal(calls, 1);
        const rootInvalidation = ['room-stop', 'mount-abort', 'scope-stop', 'pagehide'].includes(action);
        if (outcome === 'resolve' && !rootInvalidation) {
          assert.equal(state.valid, true); assert.equal(state.teardown.called, false);
          assert.equal(f.peers.get('c'), healthyPeer); assert.equal(f.channels.get('c'), healthyChannel);
          if (action.startsWith('file-')) assert.equal(f.textChannels.get('b'), originalText);
          if (action === 'peer-replacement') assert.notEqual(f.peers.get('b'), originalPeer);
          f.submit('healthy peer after late read'); f.textAck(1, 'c');
          if (!['text-close', 'text-error'].includes(action)) f.textAck(1, 'b');
          assert.ok(f.api.snapshot().textAcks.counts.accepted >= 1);
          // An offered new direction avoids acquiring another read. An old ACK
          // delivered on this healthy channel is unmatched and leaves it live.
          const nextPeerId = ['cancel', 'remote-cancel', 'remote-failed', 'signal', 'peer-replacement'].includes(action) ? 'b' : 'c';
          const nextSource = f.send(file, [nextPeerId]), next = f.transfers.get(`${nextPeerId}:send`).transfer;
          assert.notEqual(nextSource.sourceId, selected.sourceId); assert.equal(next.source, file);
          f.channels.get(nextPeerId).receive({ type: 'file-ack', transferId: t.offer.transferId, writtenBytes: 1 });
          assert.equal(next.live, true); assert.equal(f.api.snapshot().valid, true);
          assert.equal(f.api.snapshot().counts.unmatchedAcks, 1);
          await f.rtc.files.cancel(nextPeerId, next.offer.transferId); await flush();
        }
        state = await f.stop();
        assert.equal(state.valid, outcome === 'resolve'); assert.equal(state.complete, outcome === 'resolve');
        assert.equal(state.restored, true); assert.equal(state.retainedDirections, 0);
        assert.equal(state.directions.counters.tombstones, outcome === 'reject' ? 1 : 0);
        assert.equal(state.directions.failures.rejection, outcome === 'reject' ? 1 : 0);
        assert.equal(state.deferredPagehideListeners, 0);
        if (outcome === 'resolve') f.restored();
        else {
          assert.equal(f.scope[installKey], f.api);
          assert.throws(() => installTransferProductMeasurement(f.scope, { realmId: 'retry' }), /already installed/);
        }
        report.readLifecycle.push({ action, outcome, settlementOrder, nativeGateOutcome: outcome === 'resolve' ? 'resolved' : 'rejected',
          originalPromise: true, startedSettled, cleanup: 'resolved', saveCleanup: 'not applicable, sending source',
          retireState, signalState, synchronousRetainedDirections: synchronous.retainedDirections,
          originalCallbackStaleAcks: oldAck.counts.staleAcks, originalCallbackObserved: oldAck.counts.ackObserved,
          healthyPeerChecked: outcome === 'resolve' && !rootInvalidation,
          final: { valid: state.valid, complete: state.complete, restored: state.restored,
            tombstones: state.directions.counters.tombstones, pending: state.directions.pending,
            retainedDirections: state.retainedDirections, chunkSends: state.fileAcks.counts.nativeSucceeded,
            ackCalls: state.counts.ackCalls, savedCalls: state.counts.savedCalls } });
      } finally {
        gate.resolve(value);
        try { await f?.dispose(); }
        finally { Object.defineProperty(Blob.prototype, 'arrayBuffer', descriptor); }
      }
    });
  }
}
await check('held-read-local-reject-is-unavailable-without-retiring-the-sending-direction', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer'), gate = deferred(); let f;
  Object.defineProperty(Blob.prototype, 'arrayBuffer', { ...descriptor, value() { return gate.promise; } });
  try {
    f = fixture(); await f.members(); f.send(); const t = f.transfers.get('b:send').transfer;
    f.channels.get('b').receive({ type: 'file-accept', transferId: t.offer.transferId }); await flush();
    await assert.rejects(f.rtc.files.reject('b', t.offer.transferId), { name: 'InvalidStateError' });
    assert.equal(t.state, 'transferring'); assert.equal(t.live, true); assert.equal(t.cleanup, null);
    assert.equal(f.api.snapshot().directions.owners[0].live, true);
    const cancel = f.rtc.files.cancel('b', t.offer.transferId); gate.resolve(new ArrayBuffer(1)); await cancel;
    assert.equal((await f.stop()).complete, true);
  } finally {
    gate.resolve(new ArrayBuffer(1));
    try { await f?.dispose(); }
    finally { Object.defineProperty(Blob.prototype, 'arrayBuffer', descriptor); }
  }
});
await check('held-read-remote-success-terminals-are-protocol-failures-before-late-result', async () => {
  for (const type of ['file-reject', 'file-saved']) {
    const descriptor = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer'), gate = deferred(); let f;
    Object.defineProperty(Blob.prototype, 'arrayBuffer', { ...descriptor, value() { return gate.promise; } });
    try {
      f = fixture(); await f.members(); f.send(); const t = f.transfers.get('b:send').transfer, channel = f.channels.get('b');
      channel.receive({ type: 'file-accept', transferId: t.offer.transferId }); await flush();
      channel.receive(type === 'file-reject' ? { type, transferId: t.offer.transferId, reason: 'declined' }
        : { type, transferId: t.offer.transferId, sizeBytes: 1, sha256: '0'.repeat(64) });
      assert.equal(t.state, 'failed'); assert.equal(t.live, false); assert.equal(channel.readyState, 'closed');
      assert.equal(f.api.snapshot().directions.owners[0].live, false);
      gate.resolve(new ArrayBuffer(1)); await t.cleanup; await flush();
      const state = await f.stop(); assert.equal(state.complete, true);
      assert.equal(state.fileAcks.counts.nativeSucceeded, 0); assert.equal(state.counts.savedCalls, 0);
    } finally {
      gate.resolve(new ArrayBuffer(1));
      try { await f?.dispose(); }
      finally { Object.defineProperty(Blob.prototype, 'arrayBuffer', descriptor); }
    }
  }
});

report.pickerLifecycle = [];
const pickerInvalidations = ['cancel', 'remote-cancel', 'remote-failed', 'signal',
  'file-close', 'file-error', 'text-close', 'text-error', 'peer-replacement',
  'room-stop', 'mount-abort', 'scope-stop', 'pagehide'];
for (const action of pickerInvalidations) for (const outcome of ['resolve', 'reject']) {
  for (const settlementOrder of ['after-invalidation', 'queued-before-invalidation']) {
    await check(`held-picker-${action}-${outcome}-${settlementOrder}`, async () => {
      const gate = deferred(), reason = new Error('deterministic late picker rejection');
      let f, t, handle, retireState, signalState, pickerCalls = 0, saveCreated = 0, saveOwned = 0;
      let activation = true, startedSettled = false, cleanupSettled = false;
      const settle = () => outcome === 'resolve' ? gate.resolve(handle) : gate.reject(reason);
      try {
        f = fixture({ deferRoot: true, picker() { assert.equal(activation, true); pickerCalls++; return gate.promise; },
          onEvent(name, context, state) {
            if (name === 'save-created') saveCreated++;
            if (name === 'save-owned') saveOwned++;
            if (name !== 'transfer-retire' || context.transfer !== t) return;
            const owner = state.api.snapshot().directions.owners.find(owner => owner.identity.transferId === t.offer.transferId);
            retireState = { ownerLive: owner?.live, productLive: t.live, signalAborted: t.lifetime.signal.aborted };
          } });
        await f.members(['b', 'c']); handle = new f.scope.FileSystemFileHandle();
        const id = f.offer(), channel = f.channels.get('b');
        t = f.transfers.get('b:receive').transfer;
        const healthyPeer = f.peers.get('c'), healthyChannel = f.channels.get('c'), originalText = f.textChannels.get('b');
        const accepted = f.rtc.files.accept('b', id), open = f.last['save-open'];
        const publicResult = accepted.then(() => ({ resolved: true }), error => ({ error }));
        const factoryResult = open.then(() => ({ resolved: true }), error => ({ error }));
        activation = false;
        assert.equal(pickerCalls, 1); assert.equal(f.last.pickerReceiver, f.scope);
        assert.deepEqual(f.last.pickerArgs, [{ suggestedName: 'fixture.bin' }]);
        assert.equal(f.last.pickerPromise, gate.promise); assert.notEqual(open, gate.promise); assert.notEqual(accepted, open);
        const nativeResult = gate.promise.then(value => { assert.equal(value, handle); return 'resolved'; },
          error => { assert.equal(error, reason); return 'rejected'; });
        assert.equal(t.state, 'opening'); assert.equal(t.sink, null); assert.ok(t.started);
        t.started.then(() => { startedSettled = true; }, () => { startedSettled = true; });
        t.lifetime.signal.addEventListener('abort', () => {
          const owner = f.api.snapshot().directions.owners.find(owner => owner.identity.transferId === id);
          signalState = { ownerLive: owner?.live };
        }, { once: true });
        const before = f.api.snapshot();
        assert.deepEqual(before.directions.owners[0].pending, ['open']);
        assert.equal(before.save.owners[0].pendingPublic, 1); assert.equal(before.save.owners[0].pendingNative, 1);
        assert.equal(before.save.public.operations.open.settled, 0);
        assert.equal(before.save.public.native.operations.picker.native.settled, 0);
        if (settlementOrder === 'queued-before-invalidation') settle();
        if (action === 'cancel') void f.rtc.files.cancel('b', id);
        else if (action === 'remote-cancel' || action === 'remote-failed') channel.receive({ type: 'file-cancel',
          transferId: id, reason: action === 'remote-cancel' ? 'cancelled' : 'failed' });
        else if (action === 'signal') t.lifetime.abort();
        else if (action === 'file-close') channel.close();
        else if (action === 'file-error') channel.dispatchEvent(new Event('error'));
        else if (action === 'text-close') originalText.close();
        else if (action === 'text-error') originalText.dispatchEvent(new Event('error'));
        else if (action === 'peer-replacement') {
          f.rtc.members([{ memberId: 'a' }, { memberId: 'c' }]);
          f.rtc.members([{ memberId: 'a' }, { memberId: 'b' }, { memberId: 'c' }]);
        } else if (action === 'room-stop') void f.teardown();
        else if (action === 'mount-abort') { f.lifetime.abort(); void f.dispatch.dispose(); void f.rtc.dispose(); }
        else if (action === 'scope-stop') f.api.stop();
        else f.events.dispatchEvent(new Event('pagehide'));
        const synchronous = f.api.snapshot();
        assert.equal(synchronous.directions.owners[0].live, false);
        assert.equal(synchronous.retainedDirections, 1); assert.equal(synchronous.counts.released, 0);
        assert.equal(synchronous.save.owners[0].pendingPublic, 1); assert.equal(synchronous.save.owners[0].pendingNative, 1);
        assert.equal(startedSettled, false); assert.equal(t.sink, null);
        const deferredRoot = action === 'scope-stop' || action === 'pagehide';
        const rootInvalidation = ['room-stop', 'mount-abort', 'scope-stop', 'pagehide'].includes(action);
        if (deferredRoot) {
          assert.equal(f.rootCalls, 0); assert.equal(t.live, true); assert.equal(t.lifetime.signal.aborted, false);
          assert.equal(synchronous.teardown.pending, true);
        }
        if (action === 'signal') { assert.equal(t.live, true); assert.equal(t.cleanup, null); }
        if (!rootInvalidation) {
          assert.equal(synchronous.valid, true); assert.equal(synchronous.teardown.called, false);
          assert.equal(f.peers.get('c'), healthyPeer); assert.equal(f.channels.get('c'), healthyChannel);
          if (action.startsWith('file-')) assert.equal(f.textChannels.get('b'), originalText);
          f.submit('healthy peer while picker still owned'); f.textAck(1, 'c');
          if (!['text-close', 'text-error', 'peer-replacement'].includes(action)) f.textAck(1, 'b');
          assert.ok(f.api.snapshot().textAcks.counts.accepted >= 1);
          const file = new File(['x'], 'picker-health.bin'), selected = f.send(file, ['c']);
          const next = f.transfers.get('c:send').transfer;
          assert.equal(next.source, file); assert.equal(next.live, true); assert.ok(selected.sourceId);
        }
        // A frame delivered before owned teardown would itself retire the live
        // incoming transfer. Preserve the original picker/teardown reaction order.
        if (!deferredRoot) channel.receive({ type: 'file-ack', transferId: id, writtenBytes: 1 });
        let oldAck = f.api.snapshot();
        const callbackAttached = !['text-close', 'text-error', 'peer-replacement', 'room-stop', 'mount-abort'].includes(action) && !deferredRoot;
        assert.equal(oldAck.counts.ackObserved, callbackAttached ? 1 : 0);
        assert.equal(oldAck.counts.staleAcks, oldAck.counts.ackObserved); assert.equal(oldAck.counts.ackAccepted, 0);
        assert.equal(oldAck.counts.unmatchedAcks, 0); assert.equal(oldAck.valid, true);
        if (!rootInvalidation) assert.equal(f.transfers.get('c:send').transfer.live, true);
        if (settlementOrder === 'after-invalidation') {
          await flush();
          const pending = f.api.snapshot();
          assert.equal(startedSettled, false); assert.equal(pending.save.owners[0].pendingPublic, 1);
          assert.equal(pending.save.owners[0].pendingNative, 1); assert.equal(pending.counts.released, 0);
          if (action === 'signal') assert.equal(t.cleanup, null);
          else {
            assert.ok(t.cleanup);
            t.cleanup.then(() => { cleanupSettled = true; }, () => { cleanupSettled = true; });
            await flush(); assert.equal(cleanupSettled, false);
          }
          settle();
        }
        assert.equal(await nativeResult, outcome === 'resolve' ? 'resolved' : 'rejected');
        const factoryOutcome = await factoryResult, publicOutcome = await publicResult;
        assert.equal(publicOutcome.error, factoryOutcome.error);
        if (outcome === 'resolve') assert.equal(factoryOutcome.error?.name, 'AbortError');
        else assert.equal(factoryOutcome.error, reason);
        await flush();
        assert.equal(startedSettled, true); assert.ok(t.cleanup); await t.cleanup; await flush();
        if (deferredRoot) {
          channel.receive({ type: 'file-ack', transferId: id, writtenBytes: 1 }); oldAck = f.api.snapshot();
          assert.equal(oldAck.counts.ackObserved, 0); assert.equal(oldAck.counts.staleAcks, 0);
        }
        assert.deepEqual(retireState, { ownerLive: false, productLive: true, signalAborted: action === 'signal' });
        assert.deepEqual(signalState, { ownerLive: false });
        assert.equal(t.started, null); assert.equal(t.sink, null); assert.equal(t.source, null);
        assert.equal(saveCreated, 0); assert.equal(saveOwned, 0); assert.equal(f.last.saveCleanup, undefined);
        const state = await f.stop(), native = state.save.public.native.operations;
        const streamReached = outcome === 'resolve' && settlementOrder === 'queued-before-invalidation' && deferredRoot;
        assert.equal(native.picker.native[outcome === 'resolve' ? 'resolved' : 'rejected'], 1);
        assert.equal(native.createWritable.native.started, streamReached ? 1 : 0);
        assert.equal(native.createWritable.native.resolved, streamReached ? 1 : 0);
        assert.equal(native.abort.native.started, streamReached ? 1 : 0); assert.equal(f.aborts, streamReached ? 1 : 0);
        assert.equal(native.abort.native.resolved, streamReached ? 1 : 0);
        assert.equal(state.save.public.operations.open.rejected, 1); assert.equal(state.save.public.operations.abort.invocations, 0);
        assert.equal(state.directions.operations.open.rejected, 1); assert.equal(state.directions.operations.abort.calls, 0);
        assert.equal(state.directions.operations.saveCleanup.calls, 0);
        assert.equal(state.directions.operations.transferCleanup.resolved, rootInvalidation ? 1 : 2);
        assert.equal(state.counts.bound, 0); assert.equal(state.counts.writeContinuations, 0); assert.equal(state.counts.finishContinuations, 0);
        assert.equal(channel.controlTypes.includes('file-accept'), false);
        assert.equal(state.counts.ackCalls, 0); assert.equal(state.counts.savedCalls, 0);
        assert.equal(state.valid, false); assert.equal(state.complete, false); assert.equal(state.restored, true);
        assert.equal(state.retainedDirections, 0); assert.equal(state.pendingDrainReactions, 0); assert.equal(state.directions.pending, 0);
        assert.equal(state.directions.counters.tombstones, 1); assert.equal(state.directions.failures.rejection, 1);
        assert.equal(state.failures.lower, 1);
        const failures = { product: state.failures, directions: state.directions.failures,
          save: state.save.failures, delay: state.save.delay.failures,
          public: state.save.public.failures, native: state.save.public.native.failures };
        for (const [layer, counts] of Object.entries(failures)) {
          const expected = Object.fromEntries(Object.keys(counts).map(name => [name, 0]));
          if (layer === 'product') expected.lower = 1;
          if (layer === 'directions') expected.rejection = 1;
          assert.deepEqual(counts, expected, layer);
        }
        assert.equal(state.deferredPagehideListeners, 0); assert.equal(pickerCalls, 1);
        assert.equal(f.scope[installKey], f.api);
        assert.throws(() => installTransferProductMeasurement(f.scope, { realmId: 'retry-picker' }), /already installed/);
        report.pickerLifecycle.push({ action, outcome, settlementOrder, originalPickerPromise: true,
          activation: 'same accept stack', nativeOutcome: outcome === 'resolve' ? 'resolved' : 'rejected',
          factoryOutcome: outcome === 'resolve' ? 'AbortError' : 'original rejection', publicMatchesFactory: true,
          synchronousRetainedDirections: synchronous.retainedDirections, startedSettled, retireState, signalState,
          healthyPeerCheckedBeforeSettlement: !rootInvalidation, oldAckObserved: oldAck.counts.ackObserved,
          oldAckStale: oldAck.counts.staleAcks, streamReached, nativeAbort: f.aborts,
          saveCreated, saveOwned, saveCleanup: 'not applicable, no ownFileSave', failures,
          final: { valid: state.valid, complete: state.complete, restored: state.restored,
            tombstones: state.directions.counters.tombstones, pending: state.directions.pending,
            retainedDirections: state.retainedDirections, fileAccept: 0, ackCalls: state.counts.ackCalls, savedCalls: state.counts.savedCalls } });
      } finally { gate.resolve(handle); await f?.dispose(); }
    });
  }
}
await check('held-picker-local-reject-is-unavailable-before-factory-settles', async () => {
  const gate = deferred(); let f;
  try {
    f = fixture({ picker: () => gate.promise }); await f.members();
    const id = f.offer(), accepted = f.rtc.files.accept('b', id); accepted.catch(() => {});
    const t = f.transfers.get('b:receive').transfer;
    await assert.rejects(f.rtc.files.reject('b', id), { name: 'InvalidStateError' });
    assert.equal(t.state, 'opening'); assert.equal(t.live, true); assert.equal(t.cleanup, null);
    assert.equal(f.api.snapshot().directions.owners[0].live, true);
    const cancelled = f.rtc.files.cancel('b', id); gate.resolve(new f.scope.FileSystemFileHandle());
    await assert.rejects(accepted, { name: 'AbortError' }); await cancelled;
  } finally { gate.resolve(f && new f.scope.FileSystemFileHandle()); await f?.dispose(); }
});
await check('held-picker-remote-success-terminals-fail-protocol-without-sending-accept', async () => {
  for (const type of ['file-reject', 'file-saved']) {
    const gate = deferred(); let f;
    try {
      f = fixture({ picker: () => gate.promise }); await f.members();
      const id = f.offer(), accepted = f.rtc.files.accept('b', id); accepted.catch(() => {});
      const t = f.transfers.get('b:receive').transfer, channel = f.channels.get('b');
      channel.receive(type === 'file-reject' ? { type, transferId: id, reason: 'declined' }
        : { type, transferId: id, sizeBytes: 1, sha256: '0'.repeat(64) });
      assert.equal(t.state, 'failed'); assert.equal(t.live, false); assert.equal(channel.readyState, 'closed');
      assert.equal(f.api.snapshot().directions.owners[0].live, false);
      gate.resolve(new f.scope.FileSystemFileHandle()); await assert.rejects(accepted, { name: 'AbortError' });
      await t.cleanup; assert.equal(channel.controlTypes.includes('file-accept'), false);
    } finally { gate.resolve(f && new f.scope.FileSystemFileHandle()); await f?.dispose(); }
  }
});

report.createWritableLifecycle = [];
for (const action of pickerInvalidations) for (const settlementOrder of ['after-invalidation', 'queued-before-invalidation']) {
  for (const result of [{ outcome: 'reject', abortOutcome: 'not-reached' },
    { outcome: 'resolve', abortOutcome: 'resolve' }, { outcome: 'resolve', abortOutcome: 'reject' }]) {
    const { outcome, abortOutcome } = result;
    await check(`held-createWritable-${action}-${outcome}-${settlementOrder}-abort-${abortOutcome}`, async () => {
      const create = deferred(), abort = deferred();
      const createReason = new Error('deterministic createWritable rejection'), abortReason = new Error('deterministic stream abort rejection');
      let f, t, rootDisposal, retireState, signalState, saveCreated = 0, saveOwned = 0;
      let factorySettled = false, publicSettled = false, startedSettled = false, cleanupSettled = false, privateSettled = false;
      const deferredRoot = action === 'scope-stop' || action === 'pagehide';
      const rootInvalidation = ['room-stop', 'mount-abort', 'scope-stop', 'pagehide'].includes(action);
      const acquiredBeforeTeardown = outcome === 'resolve' && settlementOrder === 'queued-before-invalidation' && deferredRoot;
      const settleCreate = () => outcome === 'resolve' ? create.resolve(f.last.stream) : create.reject(createReason);
      try {
        f = fixture({ deferRoot: true, createWritable: () => create.promise, abort: () => abort.promise,
          onEvent(name, context, state) {
            if (name === 'save-created') saveCreated++;
            if (name === 'save-owned') saveOwned++;
            if (name !== 'transfer-retire' || context.transfer !== t) return;
            const owner = state.api.snapshot().directions.owners.find(owner => owner.identity.transferId === t.offer.transferId);
            retireState = { ownerLive: owner?.live, productLive: t.live, signalAborted: t.lifetime.signal.aborted };
          } });
        await f.members(['b', 'c']);
        const id = f.offer(), channel = f.channels.get('b'); t = f.transfers.get('b:receive').transfer;
        const healthyPeer = f.peers.get('c'), healthyChannel = f.channels.get('c'), originalText = f.textChannels.get('b');
        const accepted = f.rtc.files.accept('b', id), open = f.last['save-open'];
        const factoryResult = open.then(value => { factorySettled = true; return { value }; }, error => { factorySettled = true; return { error }; });
        const publicResult = accepted.then(() => { publicSettled = true; return { resolved: true }; }, error => { publicSettled = true; return { error }; });
        const started = t.started;
        started.then(() => { startedSettled = true; }, () => { startedSettled = true; });
        t.lifetime.signal.addEventListener('abort', () => {
          const owner = f.api.snapshot().directions.owners.find(owner => owner.identity.transferId === id);
          signalState = { ownerLive: owner?.live };
        }, { once: true });
        await flush();
        const handle = await f.last.pickerPromise, stream = f.last.stream;
        assert.equal(f.last.createReceiver, handle); assert.deepEqual(f.last.createArgs, [{ keepExistingData: false }]);
        assert.equal(f.last.createPromise, create.promise); assert.notEqual(open, create.promise); assert.notEqual(accepted, open);
        const nativeResult = create.promise.then(value => ({ value }), error => ({ error }));
        assert.equal(t.state, 'opening'); assert.equal(t.sink, null); assert.ok(t.started);
        const before = f.api.snapshot(), beforeNative = before.save.public.native.operations;
        assert.deepEqual(before.directions.owners[0].pending, ['open']);
        assert.equal(before.save.owners[0].pendingPublic, 1); assert.equal(before.save.owners[0].pendingNative, 1);
        assert.equal(beforeNative.picker.native.resolved, 1); assert.equal(beforeNative.createWritable.native.started, 1);
        assert.equal(beforeNative.createWritable.native.settled, 0); assert.equal(before.save.public.operations.open.settled, 0);
        if (settlementOrder === 'queued-before-invalidation') settleCreate();
        if (action === 'cancel') void f.rtc.files.cancel('b', id);
        else if (action === 'remote-cancel' || action === 'remote-failed') channel.receive({ type: 'file-cancel',
          transferId: id, reason: action === 'remote-cancel' ? 'cancelled' : 'failed' });
        else if (action === 'signal') t.lifetime.abort();
        else if (action === 'file-close') channel.close();
        else if (action === 'file-error') channel.dispatchEvent(new Event('error'));
        else if (action === 'text-close') originalText.close();
        else if (action === 'text-error') originalText.dispatchEvent(new Event('error'));
        else if (action === 'peer-replacement') {
          f.rtc.members([{ memberId: 'a' }, { memberId: 'c' }]);
          f.rtc.members([{ memberId: 'a' }, { memberId: 'b' }, { memberId: 'c' }]);
        } else if (action === 'room-stop') void f.teardown();
        else if (action === 'mount-abort') { f.lifetime.abort(); void f.dispatch.dispose(); void f.rtc.dispose(); }
        else if (action === 'scope-stop') f.api.stop();
        else f.events.dispatchEvent(new Event('pagehide'));
        const synchronous = f.api.snapshot();
        assert.equal(synchronous.directions.owners[0].live, false); assert.equal(synchronous.retainedDirections, 1);
        assert.equal(synchronous.counts.released, 0); assert.equal(synchronous.save.owners[0].pendingPublic, 1);
        assert.equal(synchronous.save.owners[0].pendingNative, 1); assert.equal(startedSettled, false); assert.equal(t.sink, null);
        assert.equal(t.started, started);
        if (deferredRoot) {
          assert.equal(f.rootCalls, 0); assert.equal(t.live, true); assert.equal(t.lifetime.signal.aborted, false);
          assert.equal(synchronous.teardown.pending, true);
        }
        if (action === 'signal') { assert.equal(t.live, true); assert.equal(t.cleanup, null); }
        if (!rootInvalidation) {
          assert.equal(synchronous.valid, true); assert.equal(synchronous.teardown.called, false);
          assert.equal(f.peers.get('c'), healthyPeer); assert.equal(f.channels.get('c'), healthyChannel);
          if (action.startsWith('file-')) assert.equal(f.textChannels.get('b'), originalText);
          f.submit('healthy peer while createWritable still owned'); f.textAck(1, 'c');
          if (!['text-close', 'text-error', 'peer-replacement'].includes(action)) f.textAck(1, 'b');
          assert.ok(f.api.snapshot().textAcks.counts.accepted >= 1);
          const file = new File(['x'], 'create-health.bin'), selected = f.send(file, ['c']);
          const next = f.transfers.get('c:send').transfer;
          assert.equal(next.source, file); assert.equal(next.live, true); assert.ok(selected.sourceId);
        }
        if (!deferredRoot) channel.receive({ type: 'file-ack', transferId: id, writtenBytes: 1 });
        let oldAck = f.api.snapshot();
        const callbackAttached = !['text-close', 'text-error', 'peer-replacement', 'room-stop', 'mount-abort'].includes(action) && !deferredRoot;
        assert.equal(oldAck.counts.ackObserved, callbackAttached ? 1 : 0);
        assert.equal(oldAck.counts.staleAcks, oldAck.counts.ackObserved); assert.equal(oldAck.counts.ackAccepted, 0);
        assert.equal(oldAck.counts.unmatchedAcks, 0); assert.equal(oldAck.valid, true);
        if (!rootInvalidation) assert.equal(f.transfers.get('c:send').transfer.live, true);
        if (settlementOrder === 'after-invalidation') {
          await flush(); const pending = f.api.snapshot();
          assert.equal(factorySettled, false); assert.equal(publicSettled, false); assert.equal(startedSettled, false);
          assert.equal(pending.save.owners[0].pendingPublic, 1); assert.equal(pending.save.owners[0].pendingNative, 1);
          assert.equal(pending.counts.released, 0);
          if (action === 'signal') assert.equal(t.cleanup, null);
          else {
            assert.ok(t.cleanup); t.cleanup.then(() => { cleanupSettled = true; }, () => { cleanupSettled = true; });
            await flush(); assert.equal(cleanupSettled, false);
          }
          settleCreate();
        }
        const nativeOutcome = await nativeResult;
        if (outcome === 'resolve') assert.equal(nativeOutcome.value, stream);
        else assert.equal(nativeOutcome.error, createReason);
        await flush();
        let abortPending = null;
        if (outcome === 'resolve') {
          assert.equal(f.aborts, 1); assert.equal(f.last.abortReceiver, stream); assert.deepEqual(f.last.abortArgs, []);
          assert.equal(f.last.abortPromise, abort.promise);
          assert.equal(factorySettled, acquiredBeforeTeardown); assert.equal(publicSettled, acquiredBeforeTeardown);
          assert.equal(startedSettled, acquiredBeforeTeardown);
          assert.equal(t.started, acquiredBeforeTeardown ? null : started);
          if (action === 'signal') assert.equal(t.cleanup, null);
          else {
            assert.ok(t.cleanup); t.cleanup.then(() => { cleanupSettled = true; }, () => { cleanupSettled = true; });
          }
          if (acquiredBeforeTeardown) {
            assert.ok(t.sink); assert.ok(f.last.saveCleanup);
            f.last.saveCleanup.then(() => { privateSettled = true; }, () => { privateSettled = true; });
          } else { assert.equal(t.sink, null); assert.equal(f.last.saveCleanup, undefined); }
          await flush(); assert.equal(cleanupSettled, false); assert.equal(privateSettled, false);
          let rootPending = null;
          if (rootInvalidation) {
            let rootSettled = false;
            rootDisposal = f.rtc.dispose();
            rootDisposal.then(() => { rootSettled = true; }, () => { rootSettled = true; });
            await flush(); assert.equal(rootSettled, false); rootPending = true;
          }
          const pending = f.api.snapshot(), native = pending.save.public.native.operations;
          assert.equal(pending.retainedDirections >= 1, true); assert.equal(pending.counts.released, 0);
          assert.equal(native.createWritable.native.resolved, 1); assert.equal(native.abort.native.started, 1);
          assert.equal(native.abort.native.settled, 0); assert.equal(pending.save.owners[0].pendingNative, 1);
          assert.equal(pending.save.public.operations.open.settled, acquiredBeforeTeardown ? 1 : 0);
          assert.equal(pending.restored, false);
          assert.equal(channel.controlTypes.includes('file-accept'), false);
          if (f.last.rootDispose) assert.equal(f.last.rootSettled, false);
          abortPending = { factorySettled, publicSettled, startedSettled, cleanupInstalled: !!t.cleanup,
            cleanupSettled, privateCleanupInstalled: !!f.last.saveCleanup, privateSettled,
            retainedDirections: pending.retainedDirections, released: pending.counts.released,
            pendingNative: pending.save.owners[0].pendingNative, rootPending };
          if (abortOutcome === 'reject') abort.reject(abortReason); else abort.resolve();
        }
        const factoryOutcome = await factoryResult, publicOutcome = await publicResult;
        let cleanupReason;
        if (acquiredBeforeTeardown) {
          assert.ok(factoryOutcome.value); assert.deepEqual(publicOutcome, { resolved: true });
          if (abortOutcome === 'reject') cleanupReason = abortReason;
        } else {
          assert.equal(publicOutcome.error, factoryOutcome.error);
          if (outcome === 'reject') assert.equal(factoryOutcome.error, createReason);
          else if (abortOutcome === 'reject') {
            assert.ok(factoryOutcome.error instanceof AggregateError); assert.equal(factoryOutcome.error.errors.length, 2);
            assert.equal(factoryOutcome.error.errors[0].name, 'AbortError'); assert.equal(factoryOutcome.error.errors[1], abortReason);
            cleanupReason = factoryOutcome.error;
          } else assert.equal(factoryOutcome.error?.name, 'AbortError');
        }
        await flush(); assert.equal(startedSettled, true); assert.ok(t.cleanup);
        const cleaned = await t.cleanup.then(() => ({ resolved: true }), error => ({ error }));
        if (cleanupReason) assert.equal(cleaned.error, cleanupReason); else assert.deepEqual(cleaned, { resolved: true });
        if (acquiredBeforeTeardown) {
          const privateResult = await f.last.saveCleanup.then(() => ({ resolved: true }), error => ({ error }));
          if (cleanupReason) assert.equal(privateResult.error, cleanupReason); else assert.deepEqual(privateResult, { resolved: true });
        }
        await flush();
        const disposal = f.rtc.dispose();
        if (rootDisposal) assert.equal(disposal, rootDisposal);
        const rootResult = await disposal.then(() => ({ resolved: true }), error => ({ error }));
        if (cleanupReason) assert.equal(rootResult.error, cleanupReason); else assert.deepEqual(rootResult, { resolved: true });
        if (deferredRoot) {
          channel.receive({ type: 'file-ack', transferId: id, writtenBytes: 1 }); oldAck = f.api.snapshot();
          assert.equal(oldAck.counts.ackObserved, 0); assert.equal(oldAck.counts.staleAcks, 0);
        }
        assert.deepEqual(retireState, { ownerLive: false, productLive: true, signalAborted: action === 'signal' });
        assert.deepEqual(signalState, { ownerLive: false }); assert.equal(t.started, null); assert.equal(t.sink, null); assert.equal(t.source, null);
        assert.equal(saveCreated, acquiredBeforeTeardown ? 1 : 0); assert.equal(saveOwned, saveCreated);
        const state = await f.stop(), native = state.save.public.native.operations;
        assert.equal(native.picker.native.resolved, 1); assert.equal(native.createWritable.native.started, 1);
        assert.equal(native.createWritable.native[outcome === 'resolve' ? 'resolved' : 'rejected'], 1);
        assert.equal(native.abort.native.started, outcome === 'resolve' ? 1 : 0);
        assert.equal(f.aborts, outcome === 'resolve' ? 1 : 0);
        assert.equal(native.abort.native[abortOutcome === 'reject' ? 'rejected' : 'resolved'], outcome === 'resolve' ? 1 : 0);
        assert.equal(state.save.public.operations.open[acquiredBeforeTeardown ? 'resolved' : 'rejected'], 1);
        assert.equal(state.save.public.operations.open[acquiredBeforeTeardown ? 'rejected' : 'resolved'], 0);
        assert.equal(state.directions.operations.open[acquiredBeforeTeardown ? 'resolved' : 'rejected'], 1);
        assert.equal(state.directions.operations.open[acquiredBeforeTeardown ? 'rejected' : 'resolved'], 0);
        assert.equal(state.save.public.operations.abort.invocations, acquiredBeforeTeardown ? 1 : 0);
        assert.equal(state.directions.operations.abort.calls, acquiredBeforeTeardown ? 1 : 0);
        assert.equal(state.directions.operations.saveCleanup.calls, acquiredBeforeTeardown ? 1 : 0);
        for (const operation of [state.save.public.operations.abort, state.directions.operations.abort,
          state.directions.operations.saveCleanup]) {
          assert.equal(operation.resolved, acquiredBeforeTeardown && abortOutcome === 'resolve' ? 1 : 0);
          assert.equal(operation.rejected, acquiredBeforeTeardown && abortOutcome === 'reject' ? 1 : 0);
        }
        assert.equal(state.directions.operations.transferCleanup[cleanupReason ? 'rejected' : 'resolved'], cleanupReason ? 1 : rootInvalidation ? 1 : 2);
        assert.equal(state.directions.operations.transferCleanup[cleanupReason ? 'resolved' : 'rejected'], cleanupReason && !rootInvalidation ? 1 : 0);
        assert.equal(state.counts.bound, 0); assert.equal(state.counts.writeContinuations, 0); assert.equal(state.counts.finishContinuations, 0);
        assert.equal(channel.controlTypes.includes('file-accept'), false); assert.equal(state.counts.ackCalls, 0); assert.equal(state.counts.savedCalls, 0);
        const valid = acquiredBeforeTeardown && abortOutcome === 'resolve';
        assert.equal(state.valid, valid); assert.equal(state.complete, valid); assert.equal(state.restored, true);
        assert.equal(state.retainedDirections, 0); assert.equal(state.pendingDrainReactions, 0); assert.equal(state.directions.pending, 0);
        assert.equal(state.directions.counters.tombstones, valid ? 0 : 1);
        assert.equal(f.cleanupErrors.length, cleanupReason ? 1 : 0);
        if (cleanupReason) assert.deepEqual(f.cleanupErrors[0], { memberId: 'b', transferId: id, name: cleanupReason.name });
        const failures = { product: state.failures, authority: state.authority.failures, directions: state.directions.failures,
          save: state.save.failures, delay: state.save.delay.failures,
          public: state.save.public.failures, native: state.save.public.native.failures };
        for (const [layer, counts] of Object.entries(failures)) {
          const expected = Object.fromEntries(Object.keys(counts).map(name => [name, 0]));
          if (!valid && layer === 'product') expected.lower = 1;
          // Original authority maps a rejected transfer cleanup to its cleanup
          // failure, and the product installer maps that notification to binding.
          if (cleanupReason && layer === 'authority') expected.cleanup = 1;
          if (cleanupReason && layer === 'product') expected.binding = 1;
          if (!valid && layer === 'directions') { expected.rejection = 1; expected.cleanup = cleanupReason ? acquiredBeforeTeardown ? 2 : 1 : 0; }
          assert.deepEqual(counts, expected, layer);
        }
        assert.equal(state.deferredPagehideListeners, 0);
        if (!valid) {
          assert.equal(f.scope[installKey], f.api);
          assert.throws(() => installTransferProductMeasurement(f.scope, { realmId: 'retry-create' }), /already installed/);
        } else f.restored();
        report.createWritableLifecycle.push({ action, outcome, settlementOrder, abortOutcome, originalCreatePromise: true,
          originalAbortPromise: outcome === 'resolve', receiverAndArgs: true, acquiredBeforeTeardown,
          factoryOutcome: acquiredBeforeTeardown ? 'resolved' : outcome === 'reject' ? 'original rejection' : abortOutcome === 'reject' ? 'AggregateError' : 'AbortError',
          publicMatchesFactory: true, originalReasonIdentity: true, cleanupReasonIdentity: true, rootReasonIdentity: true,
          synchronousRetainedDirections: synchronous.retainedDirections, startedSettled, retireState, signalState, abortPending,
          healthyPeerCheckedBeforeSettlement: !rootInvalidation, oldAckObserved: oldAck.counts.ackObserved, oldAckStale: oldAck.counts.staleAcks,
          saveCreated, saveOwned, privateCleanup: acquiredBeforeTeardown, nativeAbort: f.aborts, publicAbort: state.directions.operations.abort.calls,
          cleanupErrors: f.cleanupErrors.length, failures,
          final: { valid: state.valid, complete: state.complete, restored: state.restored, tombstones: state.directions.counters.tombstones,
            pending: state.directions.pending, retainedDirections: state.retainedDirections, fileAccept: 0, ackCalls: state.counts.ackCalls, savedCalls: state.counts.savedCalls } });
      } finally { create.resolve(f?.last.stream); abort.resolve(); await f?.dispose(); }
    });
  }
}


// Direct awaits distinguish native creation from product binding. The early
// invoke hook registers the bound/started windows before track installs reactions.
report.factoryBeforeBinding = [];
report.boundBeforeAcquisition = [];
report.acquiredBeforeAccept = [];
report.acceptedAfterSuccess = [];
for (const boundaryName of ['factory-before-binding', 'bound-before-acquisition', 'acquired-before-accept', 'accepted-after-success'])
for (const action of pickerInvalidations) for (const abortOutcome of ['resolve', 'reject']) {
  await check(`${boundaryName}-${action}-abort-${abortOutcome}`, async () => {
    const create = deferred(), abort = deferred(), abortReason = new Error('deterministic owned stream abort rejection');
    let f, t, rootDisposal, retireState, signalState, createdState, ownedState, windowWork;
    const acceptedAfterSuccess = boundaryName === 'accepted-after-success';
    const boundBeforeAcquisition = boundaryName === 'bound-before-acquisition';
    const acquiredBeforeAccept = boundaryName === 'acquired-before-accept';
    const sinkAcquired = acquiredBeforeAccept || acceptedAfterSuccess;
    const boundCount = boundaryName === 'factory-before-binding' ? 0 : 1;
    let createdLineage, ownedLineage;
    let saveCreated = 0, saveOwned = 0, factorySettled = false, publicSettled = false, startedSettled = false;
    let cleanupSettled = false, privateSettled = false;
    const deferredRoot = ['scope-stop', 'pagehide'].includes(action);
    const rootInvalidation = ['room-stop', 'mount-abort', 'scope-stop', 'pagehide'].includes(action);
    try {
      f = fixture({ deferRoot: true, createWritable: () => create.promise, abort: () => abort.promise,
        onInvoke(name, context, original) {
          // Await the original factory or started Promise before track adds its
          // own reactions. A stage Promise would shift the observed boundary.
          if (boundCount && !acceptedAfterSuccess && name === 'save-open') {
            assert.equal(context.transfer, t);
            windowWork = runWindow(acquiredBeforeAccept ? context.transfer.started : original);
            // Setup can fail before the outer workflow reaches its await.
            void windowWork.catch(() => {});
          }
        },
        onEvent(name, context, state) {
          if (name === 'save-created') {
            saveCreated++; createdLineage = context;
            createdState = { signalAborted: context.signal.aborted, acquired: t.sink !== null };
          }
          if (name === 'save-owned') {
            saveOwned++; ownedLineage = context;
            ownedState = { signalAborted: context.signal.aborted, acquired: t.sink !== null };
          }
          if (name === 'transfer-retire' && context.transfer === t) {
            const owner = state.api.snapshot().directions.owners.find(owner => owner.identity.transferId === t.offer.transferId);
            retireState = { ownerLive: owner?.live, productLive: t.live, signalAborted: t.lifetime.signal.aborted };
          }
        } });
      await f.members(['b', 'c']);
      const id = f.offer(), channel = f.channels.get('b'); t = f.transfers.get('b:receive').transfer;
      const healthyPeer = f.peers.get('c'), healthyChannel = f.channels.get('c'), originalText = f.textChannels.get('b');
      const accepted = f.rtc.files.accept('b', id), open = f.last['save-open'], started = t.started;
      const factoryResult = open.then(value => { factorySettled = true; return { value }; }, error => { factorySettled = true; return { error }; });
      const publicResult = accepted.then(() => { publicSettled = true; return { resolved: true }; }, error => { publicSettled = true; return { error }; });
      const startedResult = started.then(value => { startedSettled = true; return { value }; }, error => { startedSettled = true; return { error }; });
      if (acceptedAfterSuccess) {
        // The accepted observer was registered first. Await this same Promise
        // directly, so the checks and invalidation run in its original reaction.
        windowWork = runWindow(accepted); void windowWork.catch(() => {});
      }
      t.lifetime.signal.addEventListener('abort', () => {
        const owner = f.api.snapshot().directions.owners.find(owner => owner.identity.transferId === id);
        signalState = { ownerLive: owner?.live };
      }, { once: true });
      await flush();
      const handle = await f.last.pickerPromise, stream = f.last.stream;
      assert.equal(f.last.createReceiver, handle); assert.deepEqual(f.last.createArgs, [{ keepExistingData: false }]);
      assert.equal(f.last.createPromise, create.promise); assert.notEqual(open, create.promise); assert.notEqual(accepted, open);
      assert.equal(t.state, 'opening'); assert.equal(t.sink, null); assert.equal(t.started, started);
      assert.equal(f.api.snapshot().save.public.native.operations.createWritable.native.settled, 0);
      create.resolve(stream);
      if (!boundCount) windowWork = runWindow(create.promise);
      await windowWork;

      async function runWindow(original) {
        assert.equal(await original, acceptedAfterSuccess ? undefined : boundCount ? f.last.sink : stream);
        assert.equal(original, acceptedAfterSuccess ? accepted : acquiredBeforeAccept ? started : boundBeforeAcquisition ? open : create.promise);
        assert.notEqual(started, open); assert.notEqual(accepted, started);
        // Invalidate in this original Promise reaction at the selected boundary.
        const boundary = f.api.snapshot(), sink = f.last.sink;
        const boundaryObservers = { factorySettled, publicSettled, startedSettled };
        assert.ok(sink); assert.equal(saveCreated, 1); assert.equal(saveOwned, 1);
        assert.deepEqual(createdState, { signalAborted: false, acquired: false });
        assert.deepEqual(ownedState, createdState);
        assert.equal(createdLineage.save, ownedLineage.save);
        for (const lineage of [createdLineage, ownedLineage]) {
          assert.equal(lineage.handle, handle); assert.equal(lineage.stream, stream);
          assert.equal(lineage.signal, t.lifetime.signal);
        }
        assert.equal(ownedLineage.sink, sink);
        assert.equal(factorySettled, sinkAcquired); assert.equal(publicSettled, acceptedAfterSuccess); assert.equal(startedSettled, acceptedAfterSuccess);
        assert.equal(t.sink, sinkAcquired ? sink : null); assert.equal(t.started, acceptedAfterSuccess ? null : started); assert.equal(t.state, acceptedAfterSuccess ? 'transferring' : 'opening');
        assert.equal(boundary.counts.bound, boundCount);
        assert.equal(boundary.save.public.operations.open.settled, boundCount);
        assert.equal(boundary.save.public.operations.open.resolved, boundCount);
        assert.equal(boundary.directions.operations.open.resolved, boundCount);
        assert.equal(boundary.save.owners[0].pendingNative, 0); assert.equal(boundary.save.owners[0].pendingPublic, 1 - boundCount);
        assert.equal(boundary.save.public.native.operations.createWritable.native.resolved, 1);
        assert.equal(channel.controlTypes.filter(type => type === 'file-accept').length, acceptedAfterSuccess ? 1 : 0);
        if (action === 'cancel') void f.rtc.files.cancel('b', id);
        else if (action === 'remote-cancel' || action === 'remote-failed') channel.receive({ type: 'file-cancel',
          transferId: id, reason: action === 'remote-cancel' ? 'cancelled' : 'failed' });
        else if (action === 'signal') t.lifetime.abort();
        else if (action === 'file-close') channel.close();
        else if (action === 'file-error') channel.dispatchEvent(new Event('error'));
        else if (action === 'text-close') originalText.close();
        else if (action === 'text-error') originalText.dispatchEvent(new Event('error'));
        else if (action === 'peer-replacement') {
          f.rtc.members([{ memberId: 'a' }, { memberId: 'c' }]);
          f.rtc.members([{ memberId: 'a' }, { memberId: 'b' }, { memberId: 'c' }]);
        } else if (action === 'room-stop') void f.teardown();
        else if (action === 'mount-abort') {
          f.lifetime.abort(); void f.dispatch.dispose();
          f.last.rootDispose = f.rtc.dispose(); f.last.rootSettled = false;
          f.last.rootDispose.then(() => { f.last.rootSettled = true; }, () => { f.last.rootSettled = true; });
        }
        else if (action === 'scope-stop') f.api.stop();
        else f.events.dispatchEvent(new Event('pagehide'));
        const synchronous = f.api.snapshot();
        assert.equal(synchronous.directions.owners[0].live, false); assert.equal(synchronous.retainedDirections, 1);
        assert.equal(synchronous.counts.released, 0); assert.equal(synchronous.save.owners[0].pendingPublic, 1 - boundCount);
        assert.equal(t.sink, sinkAcquired ? sink : null); assert.equal(t.started, acceptedAfterSuccess ? null : started); assert.equal(f.aborts, 0);
        if (deferredRoot) {
          assert.equal(f.rootCalls, 0); assert.equal(t.live, true); assert.equal(t.lifetime.signal.aborted, false);
          assert.equal(synchronous.teardown.pending, true); assert.equal(f.last.saveCleanup, undefined);
        } else assert.ok(f.last.saveCleanup);
        if (action === 'signal') { assert.equal(t.live, true); assert.equal(t.cleanup, null); }
        if (!rootInvalidation) {
          assert.equal(synchronous.valid, true); assert.equal(synchronous.teardown.called, false);
          assert.equal(f.peers.get('c'), healthyPeer); assert.equal(f.channels.get('c'), healthyChannel);
          if (action.startsWith('file-')) assert.equal(f.textChannels.get('b'), originalText);
          f.submit('healthy peer before successful factory reactions'); f.textAck(1, 'c');
          if (!['text-close', 'text-error', 'peer-replacement'].includes(action)) f.textAck(1, 'b');
          assert.ok(f.api.snapshot().textAcks.counts.accepted >= 1);
          const file = new File(['x'], 'factory-health.bin'), selected = f.send(file, ['c']);
          const next = f.transfers.get('c:send').transfer;
          assert.equal(next.source, file); assert.equal(next.live, true); assert.ok(selected.sourceId);
        }
        if (!deferredRoot) channel.receive({ type: 'file-ack', transferId: id, writtenBytes: 1 });
        let oldAck = f.api.snapshot();
        const callbackAttached = !['text-close', 'text-error', 'peer-replacement', 'room-stop', 'mount-abort'].includes(action) && !deferredRoot;
        assert.equal(oldAck.counts.ackObserved, callbackAttached ? 1 : 0);
        assert.equal(oldAck.counts.staleAcks, oldAck.counts.ackObserved); assert.equal(oldAck.counts.ackAccepted, 0);
        assert.equal(oldAck.counts.unmatchedAcks, 0); assert.equal(oldAck.valid, true);
        await flush();
        assert.equal(factorySettled, true); assert.equal(publicSettled, true); assert.equal(startedSettled, true);
        assert.equal(t.started, null); assert.equal(t.sink, sink); assert.equal(f.api.snapshot().counts.bound, boundCount);
        assert.equal(f.aborts, 1); assert.equal(f.last.abortReceiver, stream); assert.deepEqual(f.last.abortArgs, []);
        assert.equal(f.last.abortPromise, abort.promise); assert.ok(f.last.saveCleanup);
        const privateCleanup = f.last.saveCleanup;
        privateCleanup.then(() => { privateSettled = true; }, () => { privateSettled = true; });
        const factoryOutcome = await factoryResult, publicOutcome = await publicResult, startedOutcome = await startedResult;
        assert.deepEqual(publicOutcome, { resolved: true }); assert.equal(factoryOutcome.value, sink); assert.equal(startedOutcome.value, sink);
        const standaloneBeforeCancel = action === 'signal' ? { live: t.live, cleanupInstalled: !!t.cleanup, privateCleanupInstalled: !!privateCleanup } : null;
        if (action === 'signal') {
          assert.deepEqual(standaloneBeforeCancel, { live: true, cleanupInstalled: false, privateCleanupInstalled: true });
          void f.rtc.files.cancel('b', id);
        }
        assert.ok(t.cleanup);
        const cleanup = t.cleanup;
        cleanup.then(() => { cleanupSettled = true; }, () => { cleanupSettled = true; });
        await flush();
        let rootPending = null;
        if (rootInvalidation) {
          let rootSettled = false;
          rootDisposal = f.rtc.dispose();
          rootDisposal.then(() => { rootSettled = true; }, () => { rootSettled = true; });
          await flush(); assert.equal(rootSettled, false);
          assert.equal(f.last.rootDispose, rootDisposal); rootPending = true;
        }
        const pending = f.api.snapshot(), native = pending.save.public.native.operations;
        assert.equal(cleanupSettled, false); assert.equal(privateSettled, false); assert.equal(t.cleanup, cleanup);
        assert.equal(pending.retainedDirections >= 1, true); assert.equal(pending.counts.released, 0); assert.equal(pending.restored, false);
        assert.equal(pending.save.owners[0].pendingNative, 1); assert.equal(native.abort.native.started, 1); assert.equal(native.abort.native.settled, 0);
        assert.equal(pending.save.public.operations.open.resolved, 1); assert.equal(pending.directions.operations.open.resolved, 1);
        assert.equal(pending.save.public.operations.abort.invocations, 1); assert.equal(pending.save.public.operations.abort.settled, 0);
        assert.equal(pending.directions.operations.saveCleanup.calls, 1);
        assert.equal(pending.directions.operations.saveCleanup.resolved, 0); assert.equal(pending.directions.operations.saveCleanup.rejected, 0);
        assert.equal(channel.controlTypes.filter(type => type === 'file-accept').length, acceptedAfterSuccess ? 1 : 0);
        if (f.last.rootDispose) assert.equal(f.last.rootSettled, false);
        const abortPending = { factorySettled, publicSettled, startedSettled, cleanupSettled, privateSettled,
          retainedDirections: pending.retainedDirections, released: pending.counts.released, pendingNative: pending.save.owners[0].pendingNative,
          publicAbort: pending.save.public.operations.abort.invocations, privateCleanup: pending.directions.operations.saveCleanup.calls, rootPending };
        if (abortOutcome === 'reject') abort.reject(abortReason); else abort.resolve();
        const privateResult = await privateCleanup.then(() => ({ resolved: true }), error => ({ error }));
        const cleanupResult = await cleanup.then(() => ({ resolved: true }), error => ({ error }));
        if (abortOutcome === 'reject') { assert.equal(privateResult.error, abortReason); assert.equal(cleanupResult.error, abortReason); }
        else { assert.deepEqual(privateResult, { resolved: true }); assert.deepEqual(cleanupResult, { resolved: true }); }
        const disposal = f.rtc.dispose();
        if (rootDisposal) assert.equal(disposal, rootDisposal);
        const rootResult = await disposal.then(() => ({ resolved: true }), error => ({ error }));
        if (abortOutcome === 'reject') assert.equal(rootResult.error, abortReason); else assert.deepEqual(rootResult, { resolved: true });
        if (deferredRoot) {
          channel.receive({ type: 'file-ack', transferId: id, writtenBytes: 1 }); oldAck = f.api.snapshot();
          assert.equal(oldAck.counts.ackObserved, 0); assert.equal(oldAck.counts.staleAcks, 0);
        }
        assert.deepEqual(retireState, { ownerLive: false, productLive: true, signalAborted: action === 'signal' });
        assert.deepEqual(signalState, { ownerLive: false });
        assert.equal(t.started, null); assert.equal(t.sink, null); assert.equal(t.source, null);
        const state = await f.stop(), valid = abortOutcome === 'resolve';
        assert.equal(state.valid, valid); assert.equal(state.complete, valid); assert.equal(state.restored, true);
        assert.equal(state.retainedDirections, 0); assert.equal(state.pendingDrainReactions, 0); assert.equal(state.directions.pending, 0);
        assert.equal(state.directions.counters.tombstones, valid ? 0 : 1); assert.equal(state.counts.bound, boundCount);
        assert.equal(state.counts.writeContinuations, 0); assert.equal(state.counts.finishContinuations, 0);
        assert.equal(channel.controlTypes.filter(type => type === 'file-accept').length, acceptedAfterSuccess ? 1 : 0); assert.equal(state.counts.ackCalls, 0); assert.equal(state.counts.savedCalls, 0);
        assert.equal(f.aborts, 1);
        assert.equal(state.save.public.native.operations.abort.native.started, 1);
        assert.equal(state.save.public.native.operations.abort.native.settled, 1);
        assert.equal(state.save.public.native.operations.abort.native[valid ? 'resolved' : 'rejected'], 1);
        assert.equal(state.save.public.native.operations.abort.native[valid ? 'rejected' : 'resolved'], 0);
        assert.equal(state.save.public.operations.open.resolved, 1); assert.equal(state.save.public.operations.open.rejected, 0);
        assert.equal(state.directions.operations.open.resolved, 1); assert.equal(state.directions.operations.open.rejected, 0);
        assert.equal(state.directions.operations.abort.calls, 1); assert.equal(state.directions.operations.saveCleanup.calls, 1);
        for (const operation of [state.save.public.operations.abort, state.directions.operations.abort, state.directions.operations.saveCleanup]) {
          assert.equal(operation.resolved, valid ? 1 : 0); assert.equal(operation.rejected, valid ? 0 : 1);
        }
        assert.equal(state.directions.operations.transferCleanup.rejected, valid ? 0 : 1);
        assert.equal(state.directions.operations.transferCleanup.resolved, rootInvalidation ? valid ? 1 : 0 : valid ? 2 : 1);
        assert.equal(f.cleanupErrors.length, valid ? 0 : 1);
        if (!valid) assert.deepEqual(f.cleanupErrors[0], { memberId: 'b', transferId: id, name: abortReason.name });
        const failures = { product: state.failures, authority: state.authority.failures, directions: state.directions.failures,
          save: state.save.failures, delay: state.save.delay.failures, public: state.save.public.failures, native: state.save.public.native.failures };
        for (const [layer, counts] of Object.entries(failures)) {
          const expected = Object.fromEntries(Object.keys(counts).map(name => [name, 0]));
          if (!valid && layer === 'product') { expected.lower = 1; expected.binding = 1; }
          if (!valid && layer === 'authority') expected.cleanup = 1;
          if (!valid && layer === 'directions') { expected.rejection = 1; expected.cleanup = 2; }
          assert.deepEqual(counts, expected, layer);
        }
        assert.equal(state.deferredPagehideListeners, 0);
        if (valid) f.restored();
        else {
          assert.equal(f.scope[installKey], f.api);
          assert.throws(() => installTransferProductMeasurement(f.scope, { realmId: 'retry-factory' }), /already installed/);
        }
        const windowRows = acceptedAfterSuccess ? report.acceptedAfterSuccess : acquiredBeforeAccept ? report.acquiredBeforeAccept : boundBeforeAcquisition ? report.boundBeforeAcquisition : report.factoryBeforeBinding;
        windowRows.push({ action, abortOutcome, boundary: { saveCreated, saveOwned, createdState, ownedState,
          ...boundaryObservers, acquired: sinkAcquired, state: acceptedAfterSuccess ? 'transferring' : 'opening', startedCleared: acceptedAfterSuccess, fileAccept: acceptedAfterSuccess ? 1 : 0, bound: boundary.counts.bound,
          pendingPublic: boundary.save.owners[0].pendingPublic, pendingNative: boundary.save.owners[0].pendingNative,
          originalFactoryFulfilled: !!boundCount, factoryObserverRan: boundaryObservers.factorySettled,
          originalStartedFulfilled: sinkAcquired, originalAcceptedFulfilled: acceptedAfterSuccess, startedObserverRan: boundaryObservers.startedSettled,
          publicOpenSettled: boundary.save.public.operations.open.settled, publicOpenResolved: boundary.save.public.operations.open.resolved,
          directionOpenResolved: boundary.directions.operations.open.resolved },
          originalCreatePromise: true, originalFactoryPromise: true, originalStartedPromise: true, originalAcceptedPromise: true, originalAbortPromise: true,
          factorySinkIdentity: true, startedSinkIdentity: true, nativeLineageIdentity: true, receiverAndArgs: true, privateCleanupReasonIdentity: true,
          transferCleanupReasonIdentity: true, rootReasonIdentity: true, fixtureRootPromiseIdentity: rootInvalidation ? f.last.rootDispose === rootDisposal : null, standaloneBeforeCancel, retireState, signalState, abortPending,
          healthyPeerCheckedBeforeReactions: !boundCount && !rootInvalidation,
          healthyPeerCheckedBeforeAcquisition: !sinkAcquired && !rootInvalidation,
          healthyPeerCheckedBeforeAccept: !acceptedAfterSuccess && !rootInvalidation,
          healthyPeerCheckedAfterAccept: acceptedAfterSuccess && !rootInvalidation, oldAckObserved: oldAck.counts.ackObserved, oldAckStale: oldAck.counts.staleAcks,
          privateCleanup: state.directions.operations.saveCleanup.calls, publicAbort: state.directions.operations.abort.calls,
          nativeAbort: f.aborts, cleanupErrors: f.cleanupErrors.length, failures,
          final: { valid: state.valid, complete: state.complete, restored: state.restored, tombstones: state.directions.counters.tombstones,
            pending: state.directions.pending, retainedDirections: state.retainedDirections,
            fileAccept: channel.controlTypes.filter(type => type === 'file-accept').length, ackCalls: state.counts.ackCalls, savedCalls: state.counts.savedCalls } });
      }
    } finally {
      create.resolve(f?.last.stream); abort.resolve();
      await windowWork?.catch(() => {});
      await f?.dispose();
    }
  });
}

// Each success window awaits the original Promise in its registration order.
// In particular, started is observed inside invoke before track adds its await.
// No continuation hook introduces a new reentrant point in production work.
report.saveIoLifecycle = [];
const saveIoWindows = [
  ...['write', 'close', 'get-file'].flatMap(phase => ['resolve', 'reject'].flatMap(outcome =>
    ['after-invalidation', 'queued-before-invalidation'].map(boundary => ({ phase, outcome, boundary, abortOutcome: 'resolve' })))),
  ...['write', 'close'].flatMap(phase => ['resolve', 'reject'].filter(outcome => phase === 'write' || outcome === 'reject')
    .map(outcome => ({ phase, outcome, boundary: 'after-invalidation', abortOutcome: 'reject' }))),
  ...['native-reaction', 'proxy-reaction', 'public-before-started', 'started-before-business']
    .map(boundary => ({ phase: 'write', outcome: 'resolve', boundary, abortOutcome: 'resolve' })),
  ...['native-reaction', 'committed-before-get-file', 'public-before-started', 'started-before-business']
    .map(boundary => ({ phase: 'close', outcome: 'resolve', boundary, abortOutcome: 'resolve' })),
  { phase: 'get-file', outcome: 'resolve', boundary: 'native-reaction', abortOutcome: 'resolve' },
].flatMap(window => window.phase === 'write' ? [0, 2].map(delayMs => ({ ...window, delayMs })) : [window]);
for (const { phase, outcome, boundary, abortOutcome, delayMs = 0 } of saveIoWindows) for (const action of pickerInvalidations) {
  await check(`save-io-${phase}-${boundary}-${outcome}-${action}-abort-${abortOutcome}-delay-${delayMs}`, async () => {
    const gate = deferred(), abort = deferred(), nativeReason = new Error('late original save I/O rejection');
    const abortReason = new Error('late original save cleanup rejection'), bytes = new Uint8Array([3, 5, 8]);
    const savedFile = { size: bytes.length };
    const held = ['after-invalidation', 'queued-before-invalidation'].includes(boundary);
    const publicSuccess = ['public-before-started', 'started-before-business'].includes(boundary);
    const rootInvalidation = ['room-stop', 'mount-abort', 'scope-stop', 'pagehide'].includes(action);
    const deferredRoot = ['scope-stop', 'pagehide'].includes(action);
    let f, t, sink, stream, handle, id, channel, originalText, healthyPeer, healthyChannel;
    let publicPromise, started, proxy, windowWork, rootDisposal, retireState, signalState, originalTransferCleanup;
    let publicSettled = false, startedSettled = false, privateSettled = false, cleanupSettled = false;
    let retireCommitted = null, callbackRowsAtRetirement = null, lateCommitRows = [];
    const settle = () => outcome === 'resolve' ? gate.resolve(phase === 'get-file' ? savedFile : undefined) : gate.reject(nativeReason);
    try {
      const nativeMethod = name => () => {
        if (phase === name && boundary === 'native-reaction') {
          windowWork = runWindow(gate.promise); void windowWork.catch(() => {});
        }
        return gate.promise;
      };
      f = fixture({ deferRoot: true, delayMs,
        write: phase === 'write' ? nativeMethod('write') : undefined,
        close: phase === 'close' ? nativeMethod('close') : undefined,
        getFile: phase === 'get-file' ? nativeMethod('get-file') : undefined,
        abort: () => abort.promise,
        onInvoke(name, context, original) {
          if (context.transfer !== t || name !== (phase === 'write' ? 'save-write' : 'save-close')) return;
          if (boundary === 'public-before-started' || boundary === 'started-before-business') {
            windowWork = runWindow(boundary === 'public-before-started' ? original : context.transfer.started);
            void windowWork.catch(() => {});
          }
        },
        onEvent(name, context, state) {
          if (name === 'transfer-cleanup' && context.transfer === t) originalTransferCleanup = context.promise;
          if (name === 'rtc-dispose') callbackRowsAtRetirement = lateCommitRows.length;
          if (name === 'transfer-retire' && context.transfer === t) {
            const owner = state.api.snapshot().directions.owners.find(owner => owner.identity.transferId === id);
            retireState = { ownerLive: owner?.live, productLive: t.live, signalAborted: t.lifetime.signal.aborted };
            retireCommitted = sink.committed;
          }
        },
        onTransfer(event) { if (event.transferId === id) lateCommitRows.push(event); },
      });
      await f.members(['b', 'c']); id = f.offer('b', bytes.length);
      t = f.transfers.get('b:receive').transfer; await f.accept(id);
      sink = t.sink; stream = f.last.stream; handle = await f.last.pickerPromise;
      channel = f.channels.get('b'); originalText = f.textChannels.get('b');
      healthyPeer = f.peers.get('c'); healthyChannel = f.channels.get('c');
      t.lifetime.signal.addEventListener('abort', () => {
        const owner = f.api.snapshot().directions.owners.find(owner => owner.identity.transferId === id);
        signalState = { ownerLive: owner?.live };
      }, { once: true });
      if (phase === 'write') {
        const installedWrite = Object.getPrototypeOf(stream).write;
        Object.defineProperty(stream, 'write', { configurable: true, value(...args) {
          proxy = Reflect.apply(installedWrite, this, args);
          if (boundary === 'proxy-reaction') { windowWork = runWindow(proxy); void windowWork.catch(() => {}); }
          return proxy;
        } });
        try { f.write(id, bytes); } finally { delete stream.write; }
        assert.equal(f.nativeWrites, delayMs ? 0 : 1); assert.equal(f.api.snapshot().save.pendingTimers, delayMs ? 1 : 0);
        if (delayMs) f.fire();
        assert.equal(f.nativeWrites, 1);
        assert.equal(f.last.nativeReceiver, stream); assert.equal(f.last.nativeArgs.length, 1);
        assert.equal(f.last.nativeArgs[0], f.last.nativeBytes); assert.deepEqual(f.last.nativeBytes, bytes);
        assert.notEqual(f.last.nativeBytes, bytes); assert.equal(f.last.nativePromise, gate.promise);
        if (delayMs) assert.notEqual(proxy, gate.promise); else assert.equal(proxy, gate.promise);
      } else {
        f.write(id, bytes); await flush();
        assert.equal(sink.writtenBytes, bytes.length); assert.equal(t.writtenBytes, bytes.length);
        assert.equal(channel.controlTypes.filter(type => type === 'file-ack').length, 1);
        f.finish(id, bytes);
        if (phase === 'get-file') await flush();
        assert.equal(f.last.closeReceiver, stream); assert.deepEqual(f.last.closeArgs, []);
        if (phase === 'close') assert.equal(f.last.closePromise, gate.promise);
        else {
          assert.equal(sink.committed, true); assert.equal(f.last.getFilePromise, gate.promise);
          assert.equal(f.last.getFileReceiver, handle); assert.deepEqual(f.last.getFileArgs, []);
        }
      }
      publicPromise = f.last[phase === 'write' ? 'save-write' : 'save-close']; started = t.started;
      assert.ok(started); assert.notEqual(publicPromise, gate.promise); assert.notEqual(started, publicPromise);
      if (phase === 'write') assert.notEqual(proxy, publicPromise);
      const publicResult = publicPromise.then(value => { publicSettled = true; return { value }; }, error => { publicSettled = true; return { error }; });
      const startedResult = started.then(value => { startedSettled = true; return { value }; }, error => { startedSettled = true; return { error }; });
      const nativeResult = gate.promise.then(value => ({ value }), error => ({ error }));
      const proxyResult = proxy?.then(value => ({ value }), error => ({ error }));
      if (held) {
        if (boundary === 'queued-before-invalidation') settle();
        windowWork = runWindow();
      } else {
        if (boundary === 'committed-before-get-file') windowWork = runWindow(gate.promise);
        settle();
      }
      await windowWork;

      async function runWindow(original) {
        if (!held) {
          const value = await original;
          assert.deepEqual(value, publicSuccess && phase !== 'write' ? { sizeBytes: bytes.length } : phase === 'get-file' ? savedFile : undefined);
          if (boundary === 'public-before-started') assert.equal(original, publicPromise);
          if (boundary === 'started-before-business') assert.equal(original, started);
          if (boundary === 'proxy-reaction') assert.equal(original, proxy);
        }
        const before = f.api.snapshot(), savedBytesBefore = sink.writtenBytes;
        const operation = phase === 'write' ? 'write' : 'close';
        const committedBefore = phase === 'get-file' || phase === 'close' && ['committed-before-get-file', 'public-before-started', 'started-before-business'].includes(boundary);
        assert.equal(t.state, phase === 'write' ? 'transferring' : 'saving');
        assert.equal(t.live, true); assert.equal(t.lifetime.signal.aborted, false);
        assert.equal(sink.committed, committedBefore); assert.equal(sink.state, publicSuccess && phase === 'close' ? 'saved' : 'open');
        assert.equal(savedBytesBefore, phase === 'write' && !publicSuccess ? 0 : bytes.length);
        assert.equal(t.writtenBytes, phase === 'write' ? 0 : bytes.length);
        assert.equal(before.counts.writeContinuations, phase === 'write' ? 0 : 1); assert.equal(before.counts.finishContinuations, 0);
        assert.equal(before.counts.ackCalls, phase === 'write' ? 0 : 1); assert.equal(before.counts.savedCalls, 0);
        assert.equal(before.save.public.operations[operation].resolved, publicSuccess ? 1 : 0);
        assert.equal(publicSettled, boundary === 'started-before-business'); assert.equal(startedSettled, false);
        assert.equal(t.started, started); assert.equal(t.cleanup, null);
        if (held) {
          assert.equal(before.save.owners[0].pendingNative, 1); assert.equal(before.save.owners[0].pendingPublic, 1);
        }
        if (action === 'cancel') void f.rtc.files.cancel('b', id);
        else if (action === 'remote-cancel' || action === 'remote-failed') channel.receive({ type: 'file-cancel', transferId: id,
          reason: action === 'remote-cancel' ? 'cancelled' : 'failed' });
        else if (action === 'signal') t.lifetime.abort();
        else if (action === 'file-close') channel.close();
        else if (action === 'file-error') channel.dispatchEvent(new Event('error'));
        else if (action === 'text-close') originalText.close();
        else if (action === 'text-error') originalText.dispatchEvent(new Event('error'));
        else if (action === 'peer-replacement') {
          f.rtc.members([{ memberId: 'a' }, { memberId: 'c' }]);
          f.rtc.members([{ memberId: 'a' }, { memberId: 'b' }, { memberId: 'c' }]);
        } else if (action === 'room-stop') void f.teardown();
        else if (action === 'mount-abort') {
          f.lifetime.abort(); void f.dispatch.dispose(); f.last.rootDispose = f.rtc.dispose();
        } else if (action === 'scope-stop') f.api.stop();
        else f.events.dispatchEvent(new Event('pagehide'));
        const synchronous = f.api.snapshot();
        assert.equal(synchronous.directions.owners[0].live, false); assert.equal(synchronous.retainedDirections, 1);
        assert.equal(synchronous.counts.released, 0); assert.equal(startedSettled, false);
        if (deferredRoot) { assert.equal(f.rootCalls, 0); assert.equal(t.live, true); assert.equal(synchronous.teardown.pending, true); }
        if (action === 'signal') { assert.equal(t.live, true); assert.equal(t.cleanup, null); }
        if (!rootInvalidation) {
          assert.equal(f.peers.get('c'), healthyPeer); assert.equal(f.channels.get('c'), healthyChannel);
          if (action.startsWith('file-')) assert.equal(f.textChannels.get('b'), originalText);
          f.submit('healthy during save I/O retirement'); f.textAck(1, 'c');
          if (!['text-close', 'text-error', 'peer-replacement'].includes(action)) f.textAck(1, 'b');
          assert.ok(f.api.snapshot().textAcks.counts.accepted >= 1);
          const file = new File(['x'], 'save-io-health.bin'), selected = f.send(file, ['c']);
          assert.equal(f.transfers.get('c:send').transfer.source, file); assert.ok(selected.sourceId);
        }
        if (!deferredRoot) channel.receive({ type: 'file-ack', transferId: id, writtenBytes: bytes.length });
        const oldAck = f.api.snapshot();
        const attached = !deferredRoot && !['text-close', 'text-error', 'peer-replacement', 'room-stop', 'mount-abort'].includes(action);
        assert.equal(oldAck.counts.ackObserved, attached ? 1 : 0); assert.equal(oldAck.counts.staleAcks, oldAck.counts.ackObserved);
        assert.equal(oldAck.counts.ackAccepted, 0); assert.equal(oldAck.counts.unmatchedAcks, 0);
        if (held && boundary === 'after-invalidation') {
          await flush(); assert.equal(publicSettled, false); assert.equal(startedSettled, false);
          assert.equal(f.api.snapshot().counts.released, 0); assert.equal(f.aborts, 0);
          if (t.cleanup) {
            t.cleanup.then(() => { cleanupSettled = true; }, () => { cleanupSettled = true; });
            await flush(); assert.equal(cleanupSettled, false);
          }
          if (rootInvalidation) {
            rootDisposal = f.rtc.dispose(); assert.equal(rootDisposal, f.last.rootDispose); assert.equal(f.rtc.dispose(), rootDisposal);
            let rootSettled = false; rootDisposal.then(() => { rootSettled = true; }, () => { rootSettled = true; });
            await flush(); assert.equal(rootSettled, false);
          }
          settle();
        }
        await flush();
        const nativeAbort = phase === 'write' || phase === 'close' && outcome === 'reject';
        assert.equal(f.aborts, nativeAbort ? 1 : 0);
        if (nativeAbort) {
          assert.equal(f.last.abortPromise, abort.promise); assert.equal(f.last.abortReceiver, stream); assert.deepEqual(f.last.abortArgs, []);
        }
        if (action === 'signal') void f.rtc.files.cancel('b', id);
        await flush(); assert.ok(t.cleanup);
        const cleanup = t.cleanup, privateCleanup = f.last.saveCleanup;
        assert.equal(cleanup, originalTransferCleanup);
        cleanup.then(() => { cleanupSettled = true; }, () => { cleanupSettled = true; });
        privateCleanup?.then(() => { privateSettled = true; }, () => { privateSettled = true; });
        const hasPrivateCleanup = !(phase === 'close' && publicSuccess);
        assert.equal(!!privateCleanup, hasPrivateCleanup);
        let pending = f.api.snapshot();
        if (nativeAbort) {
          await flush(); assert.equal(privateSettled, false); assert.equal(cleanupSettled, false);
          assert.equal(pending.counts.released, 0); assert.equal(pending.restored, false); assert.equal(t.sink, sink);
          assert.equal(pending.save.owners[0].pendingNative, 1);
          if (rootInvalidation) {
            rootDisposal = f.rtc.dispose(); assert.equal(f.last.rootDispose, rootDisposal);
            assert.equal(f.rtc.dispose(), rootDisposal);
            let rootSettled = false; rootDisposal.then(() => { rootSettled = true; }, () => { rootSettled = true; });
            await flush(); assert.equal(rootSettled, false);
          }
        } else if (rootInvalidation) { rootDisposal = f.rtc.dispose(); assert.equal(rootDisposal, f.last.rootDispose); }
        if (abortOutcome === 'reject') abort.reject(abortReason); else abort.resolve();
        const [publicOutcome, startedOutcome, privateOutcome, cleanupOutcome] = await Promise.all([
          publicResult, startedResult, privateCleanup?.then(() => ({ resolved: true }), error => ({ error })),
          cleanup.then(() => ({ resolved: true }), error => ({ error })),
        ]);
        assert.equal(publicOutcome.error, startedOutcome.error); assert.deepEqual(publicOutcome.value, startedOutcome.value);
        const nativeOutcome = await nativeResult, proxyOutcome = await proxyResult;
        if (outcome === 'reject') assert.equal(nativeOutcome.error, nativeReason);
        else assert.equal(nativeOutcome.error, undefined);
        if (phase === 'get-file' && outcome === 'resolve') assert.equal(nativeOutcome.value, savedFile);
        if (phase === 'write' && delayMs) {
          const proxySucceeded = ['proxy-reaction', 'public-before-started', 'started-before-business'].includes(boundary);
          if (proxySucceeded) assert.equal(proxyOutcome.error, undefined);
          else assert.equal(proxyOutcome.error.name, 'AbortError');
        }
        if (publicSuccess) assert.equal(publicOutcome.error, undefined);
        else if (abortOutcome === 'reject') {
          assert.ok(publicOutcome.error instanceof AggregateError); assert.equal(publicOutcome.error.errors[1], abortReason);
          if (phase === 'write' && delayMs) assert.equal(publicOutcome.error.errors[0], proxyOutcome.error);
          else if (outcome === 'reject') assert.equal(publicOutcome.error.errors[0], nativeReason);
          else assert.equal(publicOutcome.error.errors[0].name, 'AbortError');
        } else if (phase === 'write' && proxyOutcome.error) assert.equal(publicOutcome.error, proxyOutcome.error);
        else if (outcome === 'reject') assert.equal(publicOutcome.error, nativeReason);
        else assert.equal(publicOutcome.error.name, 'AbortError');
        if (abortOutcome === 'reject') { assert.equal(privateOutcome.error, abortReason); assert.equal(cleanupOutcome.error, abortReason); }
        else { assert.deepEqual(cleanupOutcome, { resolved: true }); if (privateCleanup) assert.deepEqual(privateOutcome, { resolved: true }); }
        const disposal = f.rtc.dispose(); if (rootDisposal) assert.equal(disposal, rootDisposal);
        const rootOutcome = await disposal.then(() => ({ resolved: true }), error => ({ error }));
        if (abortOutcome === 'reject') assert.equal(rootOutcome.error, abortReason); else assert.deepEqual(rootOutcome, { resolved: true });
        assert.deepEqual(retireState, { ownerLive: false, productLive: true, signalAborted: action === 'signal' });
        assert.deepEqual(signalState, { ownerLive: false });
        assert.equal(t.started, null); assert.equal(t.sink, null); assert.equal(t.source, null);
        const committed = phase === 'get-file' || phase === 'close' && outcome === 'resolve';
        assert.equal(sink.committed, committed); assert.equal(sink.writtenBytes, phase === 'write' && !publicSuccess ? 0 : bytes.length);
        if (phase === 'close' && !publicSuccess) assert.equal(f.last.getFilePromise, undefined);
        assert.equal(t.writtenBytes, phase === 'write' ? 0 : bytes.length);
        const state = await f.stop(), valid = publicSuccess;
        assert.equal(state.valid, valid); assert.equal(state.complete, valid); assert.equal(state.restored, true);
        assert.equal(state.retainedDirections, 0); assert.equal(state.directions.pending, 0); assert.equal(state.pendingDrainReactions, 0);
        assert.equal(state.directions.counters.tombstones, valid ? 0 : 1);
        assert.equal(state.counts.writeContinuations, phase === 'write' ? 0 : 1); assert.equal(state.counts.finishContinuations, 0);
        assert.equal(state.counts.ackCalls, phase === 'write' ? 0 : 1); assert.equal(state.counts.savedCalls, 0);
        assert.equal(channel.controlTypes.filter(type => type === 'file-ack').length, phase === 'write' ? 0 : 1);
        assert.equal(channel.controlTypes.includes('file-saved'), false);
        assert.equal(state.directions.operations.saveCleanup.calls, hasPrivateCleanup ? 1 : 0);
        assert.equal(state.directions.operations.abort.calls, 1);
        assert.equal(state.directions.operations.transferCleanup.rejected, abortOutcome === 'reject' ? 1 : 0);
        assert.equal(f.cleanupErrors.length, abortOutcome === 'reject' ? 1 : 0);
        assert.equal(state.deferredPagehideListeners, 0);
        assert.notEqual(callbackRowsAtRetirement, null); assert.equal(lateCommitRows.length, callbackRowsAtRetirement);
        const failures = { product: state.failures, authority: state.authority.failures, directions: state.directions.failures,
          save: state.save.failures, delay: state.save.delay.failures, public: state.save.public.failures, native: state.save.public.native.failures };
        for (const [layer, counts] of Object.entries(failures)) {
          const expected = Object.fromEntries(Object.keys(counts).map(name => [name, 0]));
          if (!valid && layer === 'product') { expected.lower = 1; if (abortOutcome === 'reject') expected.binding = 1; }
          if (abortOutcome === 'reject' && layer === 'authority') expected.cleanup = 1;
          if (!valid && layer === 'directions') { expected.rejection = abortOutcome === 'reject' ? 2 : 1; if (abortOutcome === 'reject') expected.cleanup = 2; }
          assert.deepEqual(counts, expected, layer);
        }
        if (valid) f.restored();
        else { assert.equal(f.scope[installKey], f.api); assert.throws(() => installTransferProductMeasurement(f.scope, { realmId: 'retry-save-io' }), /already installed/); }
        report.saveIoLifecycle.push({ phase, boundary, action, outcome, abortOutcome, delayMs, originalNativePromise: true,
          originalPublicPromise: true, originalStartedPromise: true, nativeReceiverAndArgs: true,
          distinctProxyPromise: phase === 'write' && delayMs > 0, originalCleanupReasons: true,
          before: { committed: committedBefore, savedBytes: savedBytesBefore, publicResolved: before.save.public.operations[operation].resolved,
            publicObserverRan: boundary === 'started-before-business', startedObserverRan: false },
          synchronous: { retainedDirections: synchronous.retainedDirections, released: synchronous.counts.released,
            rootCalls: deferredRoot ? 0 : null, ownerLive: false },
          nativeAbortPending: nativeAbort, fixtureRootPromiseIdentity: rootInvalidation ? f.last.rootDispose === disposal : null,
          privateCleanup: hasPrivateCleanup, publicAbort: state.directions.operations.abort.calls, nativeAbort: f.aborts,
          committed, committedAtRetirement: retireCommitted, lateCommitRows, callbacksAfterRootRevoked: lateCommitRows.length - callbackRowsAtRetirement,
          healthyPeerChecked: !rootInvalidation, oldAckObserved: oldAck.counts.ackObserved, oldAckStale: oldAck.counts.staleAcks,
          publicOutcome: publicOutcome.error?.name ?? 'resolved', cleanupOutcome: cleanupOutcome.error?.name ?? 'resolved',
          failures,
          final: { valid: state.valid, complete: state.complete, restored: state.restored, tombstones: state.directions.counters.tombstones,
            pending: state.directions.pending, retainedDirections: state.retainedDirections,
            writeContinuations: state.counts.writeContinuations, finishContinuations: state.counts.finishContinuations,
            ackCalls: state.counts.ackCalls, savedCalls: state.counts.savedCalls } });
      }
    } finally {
      gate.resolve(phase === 'get-file' ? savedFile : undefined); abort.resolve();
      await windowWork?.catch(() => {}); await f?.dispose();
    }
  });
}

// The measurement matrix revokes its RTC root after a rejected public close.
// Independently observe the original FileSave -> file-session callback without
// that installer, then reuse direct RTC disposal checks for root suppression.
report.lateCommitCallbacks = [];
for (const action of ['cancel', 'disconnect', 'dispose']) await check(`original-FileSave-late-commit-callback-${action}`, async () => {
  const previousWindow = globalThis.window, previousProbe = globalThis[key], gate = deferred();
  const events = [], cleanupErrors = [], channel = new Channel(), bytes = new Uint8Array([3, 5, 8]);
  let owner, t, sink, closePromise, privateCleanup, transferCleanup, rootDisposal, nativeAborts = 0, getFiles = 0;
  const stream = {
    write(value) { assert.deepEqual(value, bytes); return Promise.resolve(); },
    close(...args) { assert.equal(this, stream); assert.deepEqual(args, []); return gate.promise; },
    abort() { nativeAborts++; return Promise.resolve(); },
  };
  const handle = { createWritable: async () => stream, getFile: async () => { getFiles++; return { size: bytes.length }; } };
  try {
    globalThis.window = { isSecureContext: true, showSaveFilePicker() { return Promise.resolve(handle); } };
    globalThis[key] = {
      event(name, context) {
        if (name === 'transfer-created') t = context.transfer;
        if (name === 'save-owned') sink = context.sink;
        if (name === 'save-cleanup') privateCleanup = context.promise;
        if (name === 'transfer-cleanup') transferCleanup = context.promise;
      },
      invoke(name, context, call) { const original = call(); if (name === 'save-close') closePromise = original; return original; },
    };
    owner = product.createFileSession('original-peer', channel, () => 65536,
      { transfer: event => events.push(event), cleanupError: event => cleanupErrors.push(event) });
    const id = randomUUID();
    channel.receive({ type: 'file-offer', transferId: id, name: 'late.bin', sizeBytes: bytes.length, mediaType: '', chunkBytes: 16356 });
    await owner.accept(id); channel.receive(product.encodeFileChunk(id, 0, bytes)); await flush();
    channel.receive({ type: 'file-end', transferId: id, sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') });
    assert.ok(closePromise); assert.equal(sink.committed, false); assert.equal(t.state, 'saving');
    const started = t.started; assert.notEqual(closePromise, gate.promise); assert.notEqual(started, closePromise);
    if (action === 'cancel') assert.equal(owner.cancel(id), t.cleanup);
    else if (action === 'disconnect') owner.disconnect();
    else rootDisposal = owner.dispose();
    const cleanup = t.cleanup; assert.equal(cleanup, transferCleanup);
    assert.equal(events.at(-1).committed, false);
    assert.equal(events.at(-1).state, action === 'dispose' ? 'saving' : action === 'disconnect' ? 'failed' : 'cancelled');
    let settled = false; cleanup.then(() => { settled = true; }); await flush();
    assert.equal(settled, false); assert.equal(t.started, started); assert.equal(t.sink, sink); assert.ok(privateCleanup);
    assert.equal(sink.abort(), privateCleanup); if (action === 'cancel') assert.equal(owner.cancel(id), cleanup);
    gate.resolve();
    await assert.rejects(closePromise, { name: 'AbortError' }); await cleanup; await privateCleanup; await flush();
    assert.equal(sink.committed, true); assert.equal(events.at(-1).committed, true);
    assert.equal(events.at(-1).state, action === 'disconnect' ? 'failed' : 'cancelled');
    assert.equal(events.at(-2).committed, false); assert.equal(events.at(-1).transferId, id);
    assert.equal(channel.controlTypes.filter(type => type === 'file-ack').length, 1);
    assert.equal(channel.controlTypes.includes('file-saved'), false); assert.equal(nativeAborts, 0); assert.equal(getFiles, 0);
    assert.equal(t.started, null); assert.equal(t.sink, null); assert.deepEqual(cleanupErrors, []);
    const disposal = owner.dispose(); assert.equal(owner.dispose(), disposal); if (rootDisposal) assert.equal(disposal, rootDisposal); await disposal;
    report.lateCommitCallbacks.push({ action, originalNativeClose: true, originalPublicClose: true, originalStarted: true,
      originalPrivateCleanup: true, originalTransferCleanup: true, nativeAborts, getFiles,
      retiredBefore: events.at(-2), retiredAfter: events.at(-1), ackFrames: 1, savedFrames: 0,
      scope: 'Original FileSave and file-session callback with deterministic native handle/stream, no measurement installer or RTC root.' });
  } finally {
    gate.resolve();
    try { await owner?.dispose(); }
    finally { globalThis.window = previousWindow; if (previousProbe === undefined) delete globalThis[key]; else globalThis[key] = previousProbe; }
  }
});

for (const phase of ['write', 'close', 'get-file']) await check(`held-${phase}-local-reject-keeps-original-active-state`, async () => {
  const gate = deferred(); let f;
  try {
    f = fixture({ write: phase === 'write' ? () => gate.promise : undefined,
      close: phase === 'close' ? () => gate.promise : undefined,
      getFile: phase === 'get-file' ? () => gate.promise : undefined });
    await f.members(); const id = f.offer(); await f.accept(id);
    const t = f.transfers.get('b:receive').transfer, sink = t.sink;
    f.write(id); if (phase !== 'write') { await flush(); f.finish(id); await flush(); }
    const started = t.started; assert.ok(started);
    await assert.rejects(f.rtc.files.reject('b', id), { name: 'InvalidStateError' });
    assert.equal(t.state, phase === 'write' ? 'transferring' : 'saving'); assert.equal(t.live, true);
    assert.equal(t.cleanup, null); assert.equal(t.started, started); assert.equal(t.sink, sink);
    const cancelled = f.rtc.files.cancel('b', id); gate.resolve(phase === 'get-file' ? { size: 1 } : undefined);
    await cancelled; await flush();
  } finally { gate.resolve(phase === 'get-file' ? { size: 1 } : undefined); await f?.dispose(); }
});

await check('held-createWritable-local-reject-remains-unavailable-without-retiring-opening', async () => {
  const create = deferred(); let f;
  try {
    f = fixture({ createWritable: () => create.promise }); await f.members();
    const id = f.offer(), accepted = f.rtc.files.accept('b', id); accepted.catch(() => {}); await flush();
    const t = f.transfers.get('b:receive').transfer;
    await assert.rejects(f.rtc.files.reject('b', id), { name: 'InvalidStateError' });
    assert.equal(t.state, 'opening'); assert.equal(t.live, true); assert.equal(t.cleanup, null);
    assert.equal(f.api.snapshot().directions.owners[0].live, true);
    const cancelled = f.rtc.files.cancel('b', id); create.resolve(f.last.stream);
    await assert.rejects(accepted, { name: 'AbortError' }); await cancelled;
  } finally { create.resolve(f?.last.stream); await f?.dispose(); }
});
await check('held-createWritable-remote-success-terminals-fail-protocol-without-file-accept', async () => {
  for (const type of ['file-reject', 'file-saved']) {
    const create = deferred(); let f;
    try {
      f = fixture({ createWritable: () => create.promise }); await f.members();
      const id = f.offer(), accepted = f.rtc.files.accept('b', id); accepted.catch(() => {}); await flush();
      const t = f.transfers.get('b:receive').transfer, channel = f.channels.get('b');
      channel.receive(type === 'file-reject' ? { type, transferId: id, reason: 'declined' }
        : { type, transferId: id, sizeBytes: 1, sha256: '0'.repeat(64) });
      assert.equal(t.state, 'failed'); assert.equal(t.live, false); assert.equal(channel.readyState, 'closed');
      assert.equal(f.api.snapshot().directions.owners[0].live, false);
      create.resolve(f.last.stream); await assert.rejects(accepted, { name: 'AbortError' });
      await t.cleanup; assert.equal(channel.controlTypes.includes('file-accept'), false);
    } finally { create.resolve(f?.last.stream); await f?.dispose(); }
  }
});

await check('original-progress-timer-releases-pending-file-ACK-as-timeout-and-isolates-retired-callbacks', async () => {
  const setTimer = globalThis.setTimeout, clearTimer = globalThis.clearTimeout, timers = new Map();
  let timeoutEvents = 0, f;
  globalThis.setTimeout = (callback, ms) => { const token = {}; timers.set(token, { callback, ms }); return token; };
  globalThis.clearTimeout = token => { timers.delete(token); };
  try {
    f = fixture({ onEvent(name, context, state) {
      if (name !== 'file-progress-timeout') return;
      timeoutEvents++; assert.equal(context.transfer.live, true); assert.equal(context.transfer.lifetime.signal.aborted, false);
      const ledger = state.api.snapshot().fileAcks.current[0].ledger;
      assert.equal(ledger.nonAck.timeout, 1); assert.equal(ledger.nonAck.error, 0);
    } });
    await f.members(); f.send(); const t = f.transfers.get('b:send').transfer, channel = f.channels.get('b');
    channel.receive({ type: 'file-accept', transferId: t.offer.transferId }); await flush();
    assert.equal(f.api.snapshot().fileAcks.current[0].ledger.pending, 1);
    assert.equal(timers.size, 1); const timer = [...timers.values()][0]; assert.equal(timer.ms, 120000);
    timer.callback();
    channel.receive({ type: 'file-ack', transferId: t.offer.transferId, writtenBytes: 1 });
    assert.equal(f.api.snapshot().counts.staleAcks, 1); await flush();
    assert.equal(timeoutEvents, 1); assert.equal(t.state, 'failed');
    assert.equal(f.api.snapshot().fileAcks.nonAck.timeout, 1); assert.equal(f.api.snapshot().fileAcks.nonAck.error, 0);
    f.send(); const next = f.transfers.get('b:send').transfer; assert.notEqual(next, t);
    timer.callback(); channel.receive({ type: 'file-ack', transferId: t.offer.transferId, writtenBytes: 1 });
    assert.equal(timeoutEvents, 1); assert.equal(next.live, true);
    assert.equal(f.api.snapshot().counts.unmatchedAcks, 1); assert.equal(f.api.snapshot().valid, true);
    f.submit('healthy after timeout'); f.textAck(1);
    const state = await f.stop(); report.progressTimeout = state;
    assert.equal(state.complete, true); assert.equal(state.fileAcks.nonAck.timeout, 1);
    assert.equal(state.textAcks.counts.accepted, 1); assert.equal(state.counts.ackAccepted, 0);
    assert.equal(timers.size, 0); f.restored();
  } finally { await f?.dispose(); globalThis.setTimeout = setTimer; globalThis.clearTimeout = clearTimer; }
});

if (process.argv.includes('--real-progress-timeout')) await check('real-120000ms-original-watch-releases-pending-ACK-and-preserves-next-owner', async () => {
  const nativeSetTimeout = globalThis.setTimeout, nativeClearTimeout = globalThis.clearTimeout;
  const expired = deferred();
  let f, deadline, startedAtMs, startedAtNs;
  const evidence = { deadlineMs: product.FILE_PROGRESS_TIMEOUT_MS, timerReplacement: false,
    boundary: 'Original production watch and real Node timer. Deterministic PC/channel and one unacknowledged real File block.' };
  try {
    assert.equal(product.FILE_PROGRESS_TIMEOUT_MS, 120000);
    f = fixture({ onEvent(name, context, state) {
      if (name !== 'file-progress-timeout') return;
      evidence.callbackAtMs = Date.now();
      evidence.elapsedMs = Number(process.hrtime.bigint() - startedAtNs) / 1e6;
      evidence.transferId = context.transfer.offer.transferId;
      evidence.liveBeforeOriginalFailure = context.transfer.live && !context.transfer.lifetime.signal.aborted;
      evidence.ledgerAtCallback = state.api.snapshot().fileAcks.current[0].ledger;
      expired.resolve();
    } });
    await f.members(); f.send();
    const t = f.transfers.get('b:send').transfer, channel = f.channels.get('b');
    startedAtMs = Date.now(); startedAtNs = process.hrtime.bigint();
    channel.receive({ type: 'file-accept', transferId: t.offer.transferId }); await flush();
    evidence.startedAtMs = startedAtMs; evidence.before = f.api.snapshot();
    assert.equal(evidence.before.fileAcks.current[0].ledger.pending, 1);
    assert.equal(globalThis.setTimeout, nativeSetTimeout); assert.equal(globalThis.clearTimeout, nativeClearTimeout);
    await Promise.race([expired.promise, new Promise((_, reject) => {
      deadline = nativeSetTimeout(() => reject(new Error('Original progress watch exceeded 145000ms')), 145000);
    })]);
    nativeClearTimeout(deadline); await flush();
    evidence.overshootMs = evidence.elapsedMs - evidence.deadlineMs;
    assert.ok(evidence.elapsedMs >= 119999 && evidence.elapsedMs < 145000);
    assert.equal(evidence.liveBeforeOriginalFailure, true);
    assert.equal(evidence.ledgerAtCallback.nonAck.timeout, 1);
    assert.equal(evidence.ledgerAtCallback.nonAck.error, 0);
    assert.equal(t.state, 'failed'); assert.equal(t.live, false); assert.equal(t.timer, null);
    assert.equal(f.api.snapshot().fileAcks.nonAck.timeout, 1);
    channel.receive({ type: 'file-ack', transferId: t.offer.transferId, writtenBytes: 1 });
    assert.equal(f.api.snapshot().counts.unmatchedAcks, 1);
    f.send(); const next = f.transfers.get('b:send').transfer;
    assert.notEqual(next, t); assert.equal(next.live, true);
    f.submit('healthy after real 120 seconds'); f.textAck(1);
    evidence.final = await f.stop();
    assert.equal(evidence.final.complete, true); assert.equal(evidence.final.fileAcks.nonAck.timeout, 1);
    assert.equal(evidence.final.fileAcks.nonAck.error, 0); assert.equal(evidence.final.counts.ackAccepted, 0);
    assert.equal(evidence.final.textAcks.counts.accepted, 1); f.restored();
    report.realProgressTimeout = evidence;
  } finally { nativeClearTimeout(deadline); await f?.dispose(); }
});

await check('ordinary-failed-retirement-with-TimeoutError-releases-pending-ACK-as-error', async () => {
  const f = fixture();
  try {
    await f.members(); f.send(); const context = f.transfers.get('b:send');
    context.channel.receive({ type: 'file-accept', transferId: context.transfer.offer.transferId }); await flush();
    assert.equal(f.api.snapshot().fileAcks.current[0].ledger.pending, 1);
    f.api.event('transfer-retire', { ...context, state: 'failed', errorName: 'TimeoutError' });
    const ledger = f.api.snapshot().fileAcks.current[0].ledger;
    assert.equal(ledger.nonAck.error, 1); assert.equal(ledger.nonAck.timeout, 0);
    const state = await f.stop(); assert.equal(state.complete, true); assert.equal(state.fileAcks.nonAck.error, 1);
  } finally { await f.dispose(); }
});

report.normalTerminals = [];
await check('normal-local-reject-returns-original-cleanup-without-saving', async () => {
  const reason = 'declined', f = fixture();
  try {
    await f.members(); const id = f.offer(), t = f.transfers.get('b:receive').transfer;
    const channel = f.channels.get('b');
    assert.equal(t.state, 'offered'); assert.equal(t.live, true); assert.equal(t.lifetime.signal.aborted, false);
    assert.equal(t.started, null); assert.equal(t.sink, null);
    const rejected = f.rtc.files.reject('b', id);
    assert.equal(rejected, t.cleanup); assert.equal(rejected, f.last.transferCleanup);
    assert.equal(t.state, 'rejected'); assert.equal(t.live, false); assert.equal(t.lifetime.signal.aborted, true);
    assert.deepEqual(channel.controlFrames, [{ version: 1, type: 'file-reject', transferId: id, reason }]);
    await rejected; await flush();
    assert.equal(t.started, null); assert.equal(t.sink, null); assert.equal(t.source, null);
    assert.equal(f.last.pickerPromise, undefined); assert.equal(f.last.createPromise, undefined);
    assert.equal(f.last['save-open'], undefined); assert.equal(f.last.saveCleanup, undefined);
    const state = await f.stop();
    assert.equal(state.complete, true); assert.equal(state.counts.released, 1); assert.equal(state.retainedDirections, 0);
    assert.equal(state.directions.operations.transferCleanup.resolved, 1);
    assert.equal(state.directions.operations.saveCleanup.calls, 0); assert.equal(state.directions.operations.abort.calls, 0);
    for (const operation of Object.values(state.save.public.native.operations)) assert.equal(operation.native.started, 0);
    assert.equal(f.aborts, 0); f.restored();
    report.normalTerminals.push({ scenario: 'local-reject', reason, originalCleanupPromise: true,
      frames: channel.controlFrames, saveCalls: 0, released: state.counts.released, complete: state.complete });
  } finally { await f.dispose(); }
});
await check('normal-remote-reject-releases-original-File-without-reading-or-saving', async () => {
  let received;
  const f = fixture({ onEvent(name, context) { if (name === 'file-receive') received = context; } });
  try {
    await f.members(); const file = new File(['rejected'], 'rejected.bin'), selected = f.send(file);
    const t = f.transfers.get('b:send').transfer, channel = f.channels.get('b');
    assert.equal(t.source, file); assert.equal(t.state, 'offered'); assert.equal(t.live, true);
    assert.ok(selected.sourceId); assert.equal(t.started, null);
    const frame = { version: 1, type: 'file-reject', transferId: t.offer.transferId, reason: 'declined' };
    channel.receive(frame);
    assert.equal(received.channel, channel); assert.deepEqual(JSON.parse(received.data), frame);
    assert.equal(t.state, 'rejected'); assert.equal(t.live, false);
    const cleanup = t.cleanup; assert.ok(cleanup); assert.equal(cleanup, f.last.transferCleanup);
    await cleanup; await flush();
    assert.equal(t.source, null); assert.equal(t.sink, null); assert.equal(t.started, null);
    assert.equal(f.last['source-read'], undefined); assert.equal(f.last.pickerPromise, undefined);
    const mid = f.api.snapshot();
    assert.equal(mid.source.read.started, 0); assert.equal(mid.source.authorizedSources, 0);
    assert.equal(mid.directions.operations.transferCleanup.resolved, 1); assert.equal(mid.counts.released, 1);
    assert.equal(mid.directions.operations.saveCleanup.calls, 0); assert.equal(mid.directions.operations.abort.calls, 0);
    await f.dispatch.close(selected.sourceId);
    const state = await f.stop(); assert.equal(state.complete, true); assert.equal(state.retainedDirections, 0); f.restored();
    report.normalTerminals.push({ scenario: 'remote-reject', originalFile: true, originalCleanupPromise: true,
      originalReceiveCallback: true, readCalls: mid.source.read.started, released: mid.counts.released, complete: state.complete });
  } finally { await f.dispose(); }
});
await check('normal-remote-saved-requires-original-read-exact-ACK-size-and-digest', async () => {
  let received;
  const f = fixture({ onEvent(name, context) { if (name === 'file-receive') received = context; } });
  try {
    await f.members(); const bytes = new Uint8Array([7, 8, 9]), file = new File([bytes], 'saved.bin');
    const selected = f.send(file), t = f.transfers.get('b:send').transfer, channel = f.channels.get('b');
    const id = t.offer.transferId, digest = createHash('sha256').update(bytes).digest('hex');
    assert.equal(t.source, file); assert.equal(t.state, 'offered');
    channel.receive({ type: 'file-accept', transferId: id }); await flush();
    const read = f.last['source-read']; assert.ok(read instanceof Promise);
    assert.deepEqual(new Uint8Array(await read), bytes);
    assert.equal(t.state, 'transferring'); assert.equal(t.expectedAck, bytes.length); assert.equal(t.writtenBytes, 0);
    const beforeAck = f.api.snapshot(); assert.equal(beforeAck.fileAcks.current[0].ledger.pending, 1);
    channel.receive({ type: 'file-ack', transferId: id, writtenBytes: bytes.length }); await flush();
    assert.equal(t.state, 'waiting-saved'); assert.equal(t.live, true); assert.equal(t.source, file);
    assert.equal(t.started, null); assert.equal(t.writtenBytes, file.size); assert.equal(t.digest, digest);
    const end = channel.controlFrames.find(frame => frame.type === 'file-end');
    assert.deepEqual(end, { version: 1, type: 'file-end', transferId: id, sizeBytes: file.size, sha256: digest });
    const frame = { version: 1, type: 'file-saved', transferId: id, sizeBytes: file.size, sha256: digest };
    channel.receive(frame); assert.deepEqual(JSON.parse(received.data), frame); assert.equal(received.channel, channel);
    assert.equal(t.state, 'saved'); assert.equal(t.live, false);
    const cleanup = t.cleanup; assert.equal(cleanup, f.last.transferCleanup); await cleanup; await flush();
    assert.equal(t.source, null); assert.equal(t.sink, null); assert.equal(t.started, null);
    const mid = f.api.snapshot();
    assert.equal(mid.source.read.started, 1); assert.equal(mid.source.read.settled, 1);
    assert.equal(mid.source.authorizedSources, 0); assert.equal(mid.counts.ackAccepted, 1);
    assert.equal(mid.fileAcks.current.length, 0); assert.equal(mid.fileAcks.counts.acknowledged, 1);
    assert.equal(mid.fileAcks.counts.acknowledgedPayloadBytes, bytes.length); assert.equal(mid.counts.released, 1);
    assert.equal(mid.directions.operations.transferCleanup.resolved, 1); assert.equal(mid.directions.operations.abort.calls, 0);
    await f.dispatch.close(selected.sourceId);
    const state = await f.stop(); assert.equal(state.complete, true); f.restored();
    report.normalTerminals.push({ scenario: 'remote-saved', originalFile: true, originalReadPromise: true,
      originalCleanupPromise: true, originalReceiveCallback: true, end, saved: frame, acceptedACKs: mid.counts.ackAccepted,
      released: mid.counts.released, complete: state.complete });
  } finally { await f.dispose(); }
});
for (const scenario of ['offered-saved', 'transferring-saved', 'transferring-reject', 'wrong-size', 'wrong-digest']) {
  await check('remote-terminal-' + scenario + '-preserves-protocol-failure', async () => {
    const f = fixture();
    try {
      await f.members(); const selected = f.send(), t = f.transfers.get('b:send').transfer, channel = f.channels.get('b');
      const id = t.offer.transferId;
      if (scenario !== 'offered-saved') { channel.receive({ type: 'file-accept', transferId: id }); await flush(); }
      if (scenario.startsWith('wrong-')) {
        channel.receive({ type: 'file-ack', transferId: id, writtenBytes: 1 }); await flush();
        assert.equal(t.state, 'waiting-saved'); assert.ok(t.digest);
      } else assert.equal(t.state, scenario === 'offered-saved' ? 'offered' : 'transferring');
      channel.receive(scenario === 'transferring-reject' ? { type: 'file-reject', transferId: id, reason: 'declined' }
        : { type: 'file-saved', transferId: id, sizeBytes: scenario === 'wrong-size' ? 2 : 1,
          sha256: scenario === 'wrong-digest' || !t.digest ? '0'.repeat(64) : t.digest });
      assert.equal(t.state, 'failed'); assert.equal(t.live, false); assert.equal(channel.readyState, 'closed');
      await t.cleanup; await flush(); await f.dispatch.close(selected.sourceId);
      const state = await f.stop(); assert.equal(state.complete, true); assert.equal(state.retainedDirections, 0); f.restored();
      report.normalTerminals.push({ scenario, terminal: t.state, complete: state.complete });
    } finally { await f.dispose(); }
  });
}
await check('normal-saved-preserves-original-Promises-and-binds-before-business-acquisition', async () => {
  const bytes = new Uint8Array([1]), nativeClose = Promise.resolve(), savedFile = new File([bytes], 'fixture.bin');
  const nativeGetFile = Promise.resolve(savedFile), lineage = {};
  let finishContext;
  const f = fixture({ close: () => nativeClose, getFile: () => nativeGetFile,
    onEvent(name, context) {
      if (name === 'save-created' || name === 'save-owned') lineage[name] = context;
      if (name === 'finish-continuation') finishContext = context;
    } });
  try {
    await f.members(); const id = f.offer(), t = f.transfers.get('b:receive').transfer, channel = f.channels.get('b');
    const accepted = f.rtc.files.accept('b', id), factory = f.last['save-open'], started = t.started;
    await accepted;
    const sink = t.sink, handle = f.last.createReceiver, stream = f.last.stream;
    assert.equal(await factory, sink); assert.equal(await started, sink); assert.notEqual(accepted, factory);
    assert.notEqual(accepted, started); assert.equal(t.started, null); assert.equal(t.state, 'transferring');
    assert.equal(lineage['save-created'].save, lineage['save-owned'].save);
    assert.equal(lineage['save-owned'].sink, sink);
    for (const context of Object.values(lineage)) {
      assert.equal(context.handle, handle); assert.equal(context.stream, stream); assert.equal(context.signal, t.lifetime.signal);
    }
    await assert.rejects(f.rtc.files.reject('b', id), { name: 'InvalidStateError' });
    assert.equal(t.state, 'transferring'); assert.equal(t.live, true); assert.equal(t.cleanup, null);
    assert.equal(f.api.snapshot().counts.bound, 1); f.write(id, bytes); await flush();
    assert.deepEqual(f.last.nativeBytes, bytes); assert.notEqual(f.last.nativeBytes, bytes); assert.equal(f.last.nativeReceiver, stream);
    assert.equal(sink.writtenBytes, bytes.length); assert.equal(t.writtenBytes, bytes.length);
    f.finish(id, bytes);
    const closed = f.last['save-close']; assert.ok(closed instanceof Promise); assert.notEqual(closed, nativeClose);
    assert.equal(f.last.closePromise, nativeClose); assert.equal(f.last.closeReceiver, stream); assert.deepEqual(f.last.closeArgs, []);
    assert.deepEqual(await closed, { sizeBytes: savedFile.size });
    assert.equal(f.last.getFilePromise, nativeGetFile); assert.equal(await nativeGetFile, savedFile);
    assert.equal(f.last.getFileReceiver, handle); assert.deepEqual(f.last.getFileArgs, []);
    assert.equal(sink.state, 'saved'); assert.equal(sink.committed, true);
    await flush(); const cleanup = t.cleanup; assert.equal(cleanup, f.last.transferCleanup); await cleanup; await flush();
    assert.equal(t.state, 'saved'); assert.equal(t.live, false); assert.equal(t.started, null); assert.equal(t.sink, null);
    assert.equal(finishContext.sink, sink); assert.deepEqual(finishContext.saved, { sizeBytes: savedFile.size });
    const digest = createHash('sha256').update(bytes).digest('hex'); assert.equal(t.digest, digest);
    assert.deepEqual(channel.controlFrames, [
      { version: 1, type: 'file-accept', transferId: id },
      { version: 1, type: 'file-ack', transferId: id, writtenBytes: bytes.length },
      { version: 1, type: 'file-saved', transferId: id, sizeBytes: bytes.length, sha256: digest },
    ]);
    const mid = f.api.snapshot(); report.saved = mid;
    assert.equal(mid.counts.writeContinuations, 1); assert.equal(mid.counts.finishContinuations, 1);
    assert.equal(mid.counts.ackCalls, 1); assert.equal(mid.counts.ackNativeSucceeded, 1);
    assert.equal(mid.counts.savedCalls, 1); assert.equal(mid.counts.savedNativeSucceeded, 1);
    assert.equal(mid.directions.operations.close.resolved, 1); assert.equal(mid.directions.operations.transferCleanup.resolved, 1);
    assert.equal(mid.directions.operations.abort.resolved, 1); assert.equal(mid.directions.operations.saveCleanup.calls, 0);
    assert.equal(mid.save.public.operations.abort.invocations, 1);
    for (const name of ['close', 'getFile']) assert.equal(mid.save.public.native.operations[name].native.resolved, 1);
    assert.equal(mid.retainedDirections, 0); assert.equal(f.aborts, 0); assert.equal(f.last.saveCleanup, undefined);
    const final = await f.stop(); report.savedFinal = final; report.savedFailureEvent = f.last.failureEvent;
    assert.equal(final.complete, true); assert.equal(final.deferredPagehideListeners, 0); f.restored();
    report.normalTerminals.push({ scenario: 'receive-saved', originalFactoryPromise: true, originalStartedPromise: true,
      originalAcceptedPromise: true, originalPublicClosePromise: true, originalNativeClosePromise: true,
      originalGetFilePromise: true, rejectUnavailableWhileTransferring: true, receiverAndArgs: true, lineage: true, originalCleanupPromise: true,
      frames: channel.controlFrames, publicAbort: mid.save.public.operations.abort.invocations,
      privateCleanup: mid.directions.operations.saveCleanup.calls, nativeAbort: f.aborts, complete: final.complete });
  } finally { await f.dispose(); }
});
await check('same-original-File-multiple-source-ids-peers-and-reversed-queue-retirement', async () => {
  const f = fixture();
  try {
    await f.members(['b', 'c']); const file = new File(['data'], 'same.bin');
    const first = f.send(file, ['b', 'c']), second = f.send(file, ['b', 'c']);
    for (const id of ['b', 'c']) {
      const t = f.transfers.get(`${id}:send`).transfer;
      f.channels.get(id).receive({ type: 'file-accept', transferId: t.offer.transferId });
    }
    await flush(); assert.equal(f.api.snapshot().source.read.settled, 2);
    for (const id of ['c', 'b']) { await f.dispatch.cancel(first.sourceId, id); await flush(); }
    assert.equal(f.api.snapshot().counts.sourceRegistered, 4);
    for (const id of ['c', 'b']) { await f.dispatch.cancel(second.sourceId, id); await flush(); }
    assert.equal(f.api.snapshot().source.authorizedSources, 0);
    assert.equal(f.api.snapshot().counts.released, 4);
    await f.dispatch.close(first.sourceId); await f.dispatch.close(second.sourceId);
    assert.equal((await f.stop()).complete, true); f.restored();
  } finally { await f.dispose(); }
});
await check('source-invalidation-seals-but-keeps-exact-live-token-and-native-evidence', async () => {
  const f = fixture();
  try {
    await f.members(); f.send(); const context = f.transfers.get('b:send');
    f.api.event('transfer-retire', context);
    const state = f.api.snapshot();
    assert.equal(state.source.owners[0].live, true); assert.equal(state.source.owners[0].invalidated, true);
    assert.equal(state.source.releasedOwners, 0); assert.equal(state.directions.owners[0].live, false);
  } finally { await f.dispose(); }
});
await check('two-nonzero-delays-separate-native-proxy-public-and-both-business-continuations', async () => {
  for (const delayMs of [2, 5]) {
    const native = deferred(), f = fixture({ delayMs, write: () => native.promise });
    try {
      await f.members(); const id = f.offer(); await f.accept(id); f.write(id);
      assert.equal(f.nativeWrites, 0); assert.equal(f.api.snapshot().save.pendingTimers, 1);
      f.fire(); assert.equal(f.nativeWrites, 1); assert.equal(f.last.nativePromise, native.promise);
      assert.notEqual(f.last['save-write'], native.promise); assert.equal(f.api.snapshot().counts.writeContinuations, 0);
      native.resolve(); await flush(); f.finish(id); await flush();
      const state = await f.stop();
      assert.equal(state.complete, true); assert.equal(state.save.public.operations.write.resolved, 1);
      assert.equal(state.save.public.native.operations.write.native.resolved, 1);
      assert.equal(state.counts.writeContinuations, 1); assert.equal(state.counts.finishContinuations, 1);
      for (const timing of Object.values(state.save.delay.timing)) assert.equal(timing.histogram.reduce((sum, n) => sum + n, 0), timing.count);
      f.restored(); report[`delay${delayMs}`] = state;
    } finally { native.resolve(); await f.dispose(); }
  }
});
await check('started-native-cancel-holds-both-cleanups-and-unified-budget-until-real-settle', async () => {
  const native = deferred(), aborted = deferred(), f = fixture({ delayMs: 2, write: () => native.promise, abort: () => aborted.promise });
  try {
    await f.members(); const id = f.offer(); await f.accept(id); f.write(id); f.fire();
    const cancel = f.rtc.files.cancel('b', id); cancel.catch(() => {}); await flush();
    assert.equal(f.api.snapshot().retainedDirections, 1); assert.equal(f.api.snapshot().save.owners[0].pendingNative, 1);
    native.resolve(); await flush(); assert.equal(f.api.snapshot().retainedDirections, 1);
    aborted.resolve(); await cancel; await flush();
    const state = await f.stop(); report.cancelledNative = state;
    assert.equal(state.valid, false); assert.equal(state.retainedDirections, 0);
    assert.equal(state.directions.counters.tombstones, 1); assert.equal(state.directions.operations.saveCleanup.resolved, 1);
    assert.equal(state.directions.operations.transferCleanup.resolved, 1); assert.equal(state.counts.writeContinuations, 0);
    assert.equal(state.save.failures.detachedLive, 0);
  } finally { native.resolve(); aborted.resolve(); await f.dispose(); }
});
await check('late-open-after-invalidation-never-binds-delay-and-still-observes-public-abort', async () => {
  const create = deferred(), f = fixture({ createWritable: () => create.promise });
  try {
    await f.members(); const id = f.offer(); const accepted = f.rtc.files.accept('b', id); accepted.catch(() => {});
    await flush(); const cancel = f.rtc.files.cancel('b', id); cancel.catch(() => {});
    create.resolve(f.last.stream); await Promise.allSettled([accepted, cancel]); await flush();
    const state = await f.stop(); assert.equal(state.counts.bound, 0);
    assert.equal(state.retainedDirections, 0); assert.equal(state.save.failures.detachedLive, 0);
    assert.equal(state.valid, false); assert.equal(state.directions.counters.tombstones, 1);
  } finally { create.resolve(f.last.stream); await f.dispose(); }
});
await check('pagehide-defers-all-four-lower-stops-until-public-and-private-work-finishes', async () => {
  const write = deferred(), f = fixture({ write: () => write.promise });
  try {
    await f.members(); const id = f.offer(); await f.accept(id); f.write(id);
    f.events.dispatchEvent(new Event('pagehide')); await flush();
    let state = f.api.snapshot(); assert.equal(state.stopping, true); assert.equal(state.restored, false);
    assert.equal(state.source.stopped, false); assert.equal(state.save.stopped, false); assert.equal(f.rootCalls, 1);
    write.resolve(); await flush(); state = f.api.snapshot();
    assert.equal(state.restored, true); assert.equal(state.save.failures.detachedLive, 0);
    assert.equal(state.save.failures.detachedPending, 0); assert.equal(state.deferredPagehideListeners, 0);
  } finally { write.resolve(); await f.dispose(); }
});
await check('mixed-nine-directions-include-retired-owner-and-tenth-acquires-no-lower-token', async () => {
  const held = deferred(), f = fixture({ abort: () => held.promise });
  try {
    await f.members(['b', 'c', 'd', 'e', 'f']);
    const first = f.offer('b'); await f.accept(first); const cancelled = f.rtc.files.cancel('b', first); cancelled.catch(() => {}); await flush();
    f.send(new File([], 'same'), ['c', 'd', 'e', 'f']);
    for (const peer of ['c', 'd', 'e', 'f']) f.offer(peer);
    let state = f.api.snapshot(); assert.equal(state.directions.owners.length, 9); assert.equal(state.retainedDirections, 9);
    const lowerCount = state.counts.sourceRegistered + state.counts.sinkRegistered;
    f.send(new File([], 'tenth'), ['b']); state = f.api.snapshot();
    assert.equal(state.valid, false); assert.equal(state.counts.sourceRegistered + state.counts.sinkRegistered, lowerCount);
    assert.equal(state.directions.counters.peakOwners, 9); assert.equal(f.rootCalls, 1);
    held.resolve(); await flush();
  } finally { held.resolve(); await f.dispose(); }
});
await check('draft32-and-dispatch32-are-independent-and-lower-authorization-is-immediate', async () => {
  const f = fixture();
  try {
    await f.members(); const files = Array.from({ length: 32 }, () => new File([], 'same'));
    f.draft.add(files); const entries = f.draft.entries(); f.dispatch.submit(entries, ['b']);
    f.draft.clear(); f.draft.add(files);
    const state = f.api.snapshot(); assert.equal(state.valid, true);
    assert.equal(state.authority.retained.draftSources, 32); assert.equal(state.authority.retained.dispatchSources, 32);
    assert.equal(state.source.authorizedSources, 0); assert.equal(state.source.peakAuthorizations, 1);
  } finally { await f.dispose(); }
});
await check('draft-capacity-failure-before-root-api-requests-exactly-one-early-teardown', async () => {
  const f = fixture({ lateRoot: true });
  try {
    f.draft.add(Array.from({ length: 33 }, () => new File([], 'same')));
    let state = f.api.snapshot(); assert.equal(state.valid, false); assert.equal(state.teardown.requested, true);
    assert.equal(state.teardown.called, false); assert.equal(state.counts.teardownRequests, 1);
    f.api.setTeardown(f.teardown); await flush(); state = f.api.snapshot();
    assert.equal(state.counts.teardownCalls, 1); assert.equal(f.rootCalls, 1);
    f.api.event('draft-source', {}); assert.equal(f.rootCalls, 1);
  } finally { await f.dispose(); }
});
await check('dual-cleanup-rejection-is-permanently-invalid-with-a-scalar-unified-tombstone', async () => {
  const reason = new Error('native abort fixture'), f = fixture({ abort: () => Promise.reject(reason) });
  try {
    await f.members(); const id = f.offer(); await f.accept(id);
    await assert.rejects(f.rtc.files.cancel('b', id), error => error === reason); await flush();
    const state = await f.stop(); assert.equal(state.complete, false);
    assert.equal(state.directions.failures.cleanup, 2); assert.equal(state.retainedDirections, 0);
    assert.equal(state.directions.owners[0].tombstone, true);
  } finally { await f.dispose(); }
});
await check('no-owner-stop-restores-all-descriptors-and-single-installation-guards', async () => {
  const f = fixture();
  try { assert.throws(() => installTransferProductMeasurement(f.scope, { realmId: 'duplicate' }), /already installed/);
    assert.equal((await f.stop()).complete, true); f.restored(); }
  finally { await f.dispose(); }
});
await check('original-sync-stack-return-and-every-throw-value-survive-invoke', async () => {
  const f = fixture();
  try {
    for (const reason of [undefined, null, Symbol('throw'), {}]) {
      let calls = 0, onStack = true; const promise = Promise.resolve();
      assert.equal(f.api.invoke('sentinel', {}, () => { assert.equal(onStack, true); calls++; return promise; }), promise);
      let caught = false; try { f.api.invoke('sentinel', {}, () => { throw reason; }); }
      catch (error) { caught = true; assert.ok(Object.is(error, reason)); }
      onStack = false; assert.equal(calls, 1); assert.equal(caught, true);
    }
    assert.equal((await f.stop()).complete, true);
  } finally { await f.dispose(); }
});
await check('thousand-complete-instrumented-directions-reuse-slots-and-full-timing-buckets', async () => {
  const f = fixture();
  try {
    await f.members();
    for (let i = 0; i < 1000; i++) {
      const id = f.offer(); await f.accept(id); f.write(id); await flush(); f.finish(id); await flush();
      assert.equal(f.api.snapshot().retainedDirections, 0);
    }
    const state = await f.stop(); report.cycles = state;
    assert.equal(state.complete, true); assert.equal(state.counts.released, 1000); assert.equal(state.counts.bound, 1000);
    assert.equal(state.counts.writeContinuations, 1000); assert.equal(state.counts.finishContinuations, 1000);
    assert.equal(state.directions.counters.peakOwners, 1); assert.equal(state.numericRangeValid, true);
    assert.equal(state.save.public.operations.write.timing.histogram.reduce((sum, n) => sum + n, 0), 1000);
  } finally { await f.dispose(); }
});
await check('final-save-installation-reentrant-stop-rolls-back-instead-of-returning-stopped-installation', () => {
  const delayKey = Symbol.for('ruansilver.verify.file-save-delay'); let triggered = false;
  assert.throws(() => fixture({ scopeHook: target => new Proxy(target, { defineProperty(object, key, descriptor) {
    Reflect.defineProperty(object, key, descriptor);
    if (key === delayKey && !triggered) { triggered = true; object[installKey].stop(); }
    return true;
  } }) }), /stopped during installation/);
  assert.equal(triggered, true);
});

await check('owned-failure-automatically-restores-after-actual-root-teardown', async () => {
  const f = fixture();
  try {
    f.draft.add(Array.from({ length: 33 }, () => new File([], 'same'))); await flush();
    const state = f.api.snapshot(); assert.equal(state.valid, false); assert.equal(state.restored, true);
    assert.equal(f.rootCalls, 1); assert.equal(state.deferredPagehideListeners, 0);
  } finally { await f.dispose(); }
});
await check('early-stop-cannot-certify-owned-root-or-release-installation-guard-before-attachment', async () => {
  const f = fixture({ lateRoot: true });
  try {
    await f.stop(); const state = f.api.snapshot(); assert.equal(state.complete, false);
    assert.equal(state.teardown.called, false); assert.equal(f.lifetime.signal.aborted, false);
    assert.equal(f.scope[installKey], f.api);
    f.api.setTeardown(f.teardown); await flush(); assert.equal(f.api.snapshot().complete, true); f.restored();
  } finally { await f.dispose(); }
});
await check('unknown-native-write-preserves-budget-but-drops-product-graph-after-known-cleanups', async () => {
  const f = fixture({ delayMs: 2, write: () => ({ unsupported: true }) });
  try {
    await f.members(); const id = f.offer(); await f.accept(id); f.write(id); f.fire(); await flush();
    const state = await f.stop(); report.unknownWrite = state;
    assert.equal(state.valid, false); assert.equal(state.complete, false); assert.equal(state.restored, true);
    assert.equal(state.retainedDirections, 0); assert.equal(state.authority.retained.transfers, 0);
    assert.equal(state.directions.counters.tombstones, 1); assert.equal(state.save.public.native.pending, 1);
    assert.ok(f.scope[installKey]);
  } finally { await f.dispose(); }
});
await check('unknown-source-read-keeps-lower-unobservable-budget-without-retaining-product-envelope', async () => {
  const original = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer'); let f;
  Object.defineProperty(Blob.prototype, 'arrayBuffer', { ...original, value() { return {}; } });
  try {
    f = fixture(); await f.members(); f.send(); const t = f.transfers.get('b:send').transfer;
    f.channels.get('b').receive({ type: 'file-accept', transferId: t.offer.transferId }); await flush();
    const state = await f.stop(); report.unknownRead = state;
    assert.equal(state.valid, false); assert.equal(state.restored, true); assert.equal(state.retainedDirections, 0);
    assert.equal(state.directions.counters.tombstones, 1); assert.equal(state.source.pending, 1);
    assert.equal(state.authority.retained.transfers, 0);
  } finally { await f?.dispose(); Object.defineProperty(Blob.prototype, 'arrayBuffer', original); }
});
await check('timer-uncertain-remains-invalid-and-a-late-callback-cannot-enter-restored-generation', async () => {
  const f = fixture({ delayMs: 2, clearThrows: true });
  try {
    await f.members(); const id = f.offer(); await f.accept(id); f.write(id);
    await f.rtc.files.cancel('b', id); await flush(); const state = await f.stop();
    assert.equal(state.valid, false); assert.equal(state.directions.counters.tombstones, 1);
    assert.equal(state.retainedDirections, 0); assert.equal(state.restored, true);
    assert.equal(f.timers.size, 1); f.fire(); assert.equal(f.nativeWrites, 0);
  } finally { await f.dispose(); }
});

await check('save-owned-same-stack-cancellation-still-observes-the-original-public-abort-alias', async () => {
  let cancelled;
  const f = fixture({ onEvent(name, context, current) {
    if (name === 'save-owned') {
      const t = current.transfers.get('b:receive').transfer;
      cancelled = current.rtc.files.cancel('b', t.offer.transferId);
    }
  } });
  try {
    await f.members(); const id = f.offer(); await f.accept(id); await cancelled; await flush();
    const state = await f.stop(); assert.equal(state.complete, true);
    assert.equal(state.counts.bound, 0); assert.equal(state.directions.operations.abort.resolved, 1);
    assert.equal(state.directions.operations.saveCleanup.resolved, 1); assert.equal(state.directions.operations.transferCleanup.resolved, 1);
    assert.equal(f.aborts, 1);
  } finally { await f.dispose(); }
});
await check('source-native-collision-is-propagated-before-lower-reaping-and-keeps-unified-tombstone', async () => {
  const original = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer'), first = deferred(), second = deferred();
  let calls = 0, f;
  Object.defineProperty(Blob.prototype, 'arrayBuffer', { ...original, value() { return ++calls === 1 ? first.promise : second.promise; } });
  try {
    f = fixture(); await f.members(); const selected = f.send(); const context = f.transfers.get('b:send');
    f.channels.get('b').receive({ type: 'file-accept', transferId: context.transfer.offer.transferId });
    const extra = f.api.invoke('source-read', { ...context, file: selected.file, offset: 0, length: 1 }, () => selected.file.slice(0, 1).arrayBuffer());
    assert.equal(extra, second.promise);
    let state = f.api.snapshot(); assert.equal(state.valid, false); assert.equal(state.directions.owners[0].unknown, true);
    assert.equal(state.source.owners[0].live, true); assert.equal(state.source.owners[0].invalidated, true);
    first.resolve(new ArrayBuffer(1)); second.resolve(new ArrayBuffer(1)); await flush(); state = await f.stop();
    assert.equal(state.retainedDirections, 0); assert.equal(state.directions.counters.tombstones, 1);
    assert.equal(state.source.adapterRead.collisions, 1); assert.equal(state.complete, false);
  } finally { first.resolve(new ArrayBuffer(1)); second.resolve(new ArrayBuffer(1)); await f?.dispose(); Object.defineProperty(Blob.prototype, 'arrayBuffer', original); }
});
await check('wrong-original-File-cannot-borrow-owner-and-original-call-still-runs-exactly-once', async () => {
  const f = fixture();
  try {
    await f.members(); f.send(); const context = f.transfers.get('b:send'); let calls = 0;
    const original = Promise.resolve(new ArrayBuffer(0));
    assert.equal(f.api.invoke('source-read', { ...context, file: new File([], 'same.bin') }, () => { calls++; return original; }), original);
    assert.equal(calls, 1); assert.equal(f.api.snapshot().valid, false); assert.equal(f.rootCalls, 1);
  } finally { await f.dispose(); }
});
await check('foreign-sink-lineage-fails-without-throwing-and-performs-one-owned-teardown', async () => {
  const f = fixture();
  try {
    await f.members(); const id = f.offer(); await f.accept(id);
    const signal = f.transfers.get('b:receive').transfer.lifetime.signal;
    assert.doesNotThrow(() => f.api.event('save-owned', { signal, save: {}, handle: {}, stream: {}, sink: f.last.sink }));
    await flush(); assert.equal(f.api.snapshot().valid, false); assert.equal(f.rootCalls, 1);
  } finally { await f.dispose(); }
});
await check('source-layer-installation-reentrant-stop-restores-partial-installation', () => {
  assert.throws(() => fixture({ scopeHook(scope) {
    const add = scope.document.addEventListener;
    scope.document.addEventListener = function (...args) {
      Reflect.apply(add, this, args); scope[installKey].stop();
    };
    return scope;
  } }), /stopped during installation/);
});
await check('pagehide-first-stop-forwards-one-scalar-reason-to-the-owned-root', async () => {
  const f = fixture({ lateRoot: true }), calls = [];
  try {
    f.api.setTeardown(function (...args) { calls.push(args); return f.teardown(); });
    f.events.dispatchEvent(new Event('pagehide'));
    f.api.stop();
    await flush();
    assert.deepEqual(calls, [['pagehide']]);
    assert.equal(f.rootCalls, 1);
    assert.equal(f.api.snapshot().complete, true);
    f.restored();
  } finally { await f.dispose(); }
});
await check('pagehide-before-root-registration-keeps-the-first-reason-through-late-binding', async () => {
  const f = fixture({ lateRoot: true }), calls = [];
  try {
    f.events.dispatchEvent(new Event('pagehide'));
    f.api.stop();
    assert.equal(f.api.snapshot().teardown.called, false);
    f.api.setTeardown(function (...args) { calls.push(args); return f.teardown(); });
    await flush();
    assert.deepEqual(calls, [['pagehide']]);
    assert.equal(f.rootCalls, 1);
    assert.equal(f.api.snapshot().complete, true);
    f.restored();
  } finally { await f.dispose(); }
});
await check('normal-and-failure-first-stop-keep-zero-root-arguments-despite-later-pagehide', async () => {
  for (const failure of [false, true]) {
    const f = fixture({ lateRoot: true }), calls = [];
    try {
      if (failure) f.api.event('draft-source', { draft: {}, sourceId: 'foreign', file: new File(['x'], 'foreign') });
      else f.api.stop();
      f.events.dispatchEvent(new Event('pagehide'));
      f.api.setTeardown(function (...args) { calls.push(args); return f.teardown(); });
      await flush();
      assert.deepEqual(calls, [[]]);
      assert.equal(f.rootCalls, 1);
      assert.equal(f.api.snapshot().restored, true);
      f.restored();
    } finally { await f.dispose(); }
  }
});
await check('teardown-pending-is-installed-before-calling-reentrant-owned-root', async () => {
  const f = fixture({ lateRoot: true });
  try {
    let inside = false;
    f.api.setTeardown(() => {
      inside = true; const state = f.api.snapshot();
      assert.equal(state.restored, false); assert.equal(state.teardown.pending, true);
      return f.teardown();
    });
    const state = await f.stop(); assert.equal(inside, true); assert.equal(state.complete, true);
  } finally { await f.dispose(); }
});
await check('unknown-write-cannot-release-another-known-native-abort-on-the-same-owner', async () => {
  const aborted = deferred(), f = fixture({ delayMs: 2, write: () => ({}), abort: () => aborted.promise });
  try {
    await f.members(); const id = f.offer(); await f.accept(id); f.write(id); f.fire(); await flush();
    let state = f.api.snapshot();
    assert.equal(state.save.owners[0].knownNativePending, 1); assert.equal(state.save.owners[0].unknownNativePending, 1);
    assert.equal(state.retainedDirections, 1); assert.equal(state.restored, false);
    aborted.resolve(); await flush(); state = f.api.snapshot();
    assert.equal(state.retainedDirections, 0); assert.equal(state.restored, true);
    assert.equal(state.directions.counters.tombstones, 1); assert.equal(state.save.public.native.pending, 1);
  } finally { aborted.resolve(); await f.dispose(); }
});
await check('failed-host-restoration-keeps-outer-diagnostic-guard-and-reports-restored-false', async () => {
  let denyRestore = false, targetScope, picker;
  const f = fixture({ scopeHook(target) {
    targetScope = target; picker = Object.getOwnPropertyDescriptor(target, 'showSaveFilePicker');
    return new Proxy(target, { defineProperty(object, key, descriptor) {
      if (denyRestore && key === 'showSaveFilePicker' && descriptor.value === picker.value) throw Error('restore fixture');
      return Reflect.defineProperty(object, key, descriptor);
    } });
  } });
  try {
    denyRestore = true; const state = await f.stop();
    assert.equal(state.valid, false); assert.equal(state.complete, false); assert.equal(state.restored, false);
    assert.equal(f.scope[installKey], f.api); assert.equal(state.save.public.native.failures.restore, 1);
  } finally {
    // Synthetic host denial affected only this private scope. Explicit fixture
    // recovery restores its captured descriptor, without certifying the run.
    denyRestore = false; Reflect.defineProperty(targetScope, 'showSaveFilePicker', picker); await f.dispose();
  }
});
await check('repeated-collision-Promises-cannot-add-unbounded-drain-reactions', async () => {
  const original = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer'), held = deferred();
  let watches = 0, f;
  Object.defineProperty(Blob.prototype, 'arrayBuffer', { ...original, value() { return held.promise; } });
  try {
    f = fixture({ scopeHook(scope) {
      scope.Promise = { prototype: { then(...args) { watches++; return Reflect.apply(Promise.prototype.then, this, args); } } };
      return scope;
    } });
    await f.members(); f.send(); const context = f.transfers.get('b:send');
    f.channels.get('b').receive({ type: 'file-accept', transferId: context.transfer.offer.transferId });
    for (let i = 0; i < 1000; i++) f.api.invoke('source-read', { ...context, file: context.transfer.source }, () => Promise.resolve(new ArrayBuffer(0)));
    assert.ok(watches <= 3); assert.ok(f.api.snapshot().pendingDrainReactions <= 7);
    held.resolve(new ArrayBuffer(1)); await flush(); assert.equal(f.api.snapshot().retainedDirections, 0);
  } finally { held.resolve(new ArrayBuffer(1)); await f?.dispose(); Object.defineProperty(Blob.prototype, 'arrayBuffer', original); }
});
await check('partial-installation-restore-failure-preserves-outer-and-lower-diagnostic-guards', () => {
  const originalRead = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer');
  const originalSlice = Object.getOwnPropertyDescriptor(Blob.prototype, 'slice');
  let taskScope;
  try {
    assert.throws(() => fixture({ restoreFailure: true, scopeHook(scope) {
      taskScope = scope;
      scope.Blob = { prototype: new Proxy(Blob.prototype, { defineProperty(target, key, descriptor) {
        if (key === 'arrayBuffer' && descriptor.value === originalRead.value) throw Error('partial restore fixture');
        return Reflect.defineProperty(target, key, descriptor);
      } }) };
      Object.defineProperty(scope, 'showSaveFilePicker', { ...Object.getOwnPropertyDescriptor(scope, 'showSaveFilePicker'), configurable: false });
      return scope;
    } }), /Expected configurable native showSaveFilePicker/);
    assert.ok(taskScope[installKey]); assert.ok(taskScope[Symbol.for('ruansilver.verify.source-measurement')]);
    const state = taskScope[installKey].snapshot(); assert.equal(state.valid, false); assert.equal(state.restored, false);
  } finally {
    Object.defineProperty(Blob.prototype, 'arrayBuffer', originalRead); Object.defineProperty(Blob.prototype, 'slice', originalSlice);
    // No product or native work started in this intentionally failed private
    // scope. Keep its failure report and remove only the fixture-owned guards.
    if (taskScope) for (const name of ['product-measurement', 'source-measurement']) delete taskScope[Symbol.for(`ruansilver.verify.${name}`)];
  }
});
await check('fully-stopped-installation-can-be-reinstalled-on-the-same-original-scope', async () => {
  const f = fixture();
  try {
    assert.equal((await f.stop()).complete, true); f.restored();
    const fresh = installTransferProductMeasurement(f.scope, { realmId: 'fresh' });
    fresh.setTeardown(() => {}); fresh.stop(); assert.equal(fresh.snapshot().complete, true); f.restored();
  } finally { await f.dispose(); }
});

await check('file-ledger-three-chunks-pairs-before-original-ACK-acceptance-and-folds-all-samples', async () => {
  const f = fixture();
  try {
    await f.members(); f.send(new File([new Uint8Array(32719)], 'three.bin'));
    const t = f.transfers.get('b:send').transfer, channel = f.channels.get('b');
    channel.receive({ type: 'file-accept', transferId: t.offer.transferId }); await flush();
    for (const writtenBytes of [16356, 32712, 32719]) {
      let state = f.api.snapshot(); const ledger = state.fileAcks.current[0].ledger;
      assert.equal(ledger.pending, 1); assert.equal(ledger.nextOffsetBytes, writtenBytes);
      assert.equal(ledger.counts.acknowledged, state.counts.ackAccepted);
      channel.receive({ type: 'file-ack', transferId: t.offer.transferId, writtenBytes });
      state = f.api.snapshot(); assert.equal(state.counts.ackObserved, state.counts.ackAccepted);
      assert.equal(state.fileAcks.current[0].ledger.pending, 0);
      await flush();
    }
    assert.equal(t.state, 'waiting-saved');
    channel.receive({ type: 'file-saved', transferId: t.offer.transferId, sizeBytes: 32719, sha256: t.digest }); await flush();
    const state = await f.stop(); report.fileAckNormal = structuredClone(state.fileAcks);
    assert.equal(state.complete, true); assert.equal(state.fileAcks.closedDirections, 1);
    assert.equal(state.fileAcks.counts.nativeSucceeded, 3); assert.equal(state.fileAcks.counts.acknowledged, 3);
    assert.equal(state.fileAcks.counts.acknowledgedPayloadBytes, 32719);
    assert.equal(state.fileAcks.feedback.count, 3); assert.equal(state.fileAcks.feedback.unavailable, 0);
    assert.equal(state.fileAcks.current.length, 0); assert.equal(state.capacity.retainedHistoricalAckRecords, 0);
    state.fileAcks.feedback.histogram[0] = -1;
    assert.ok(f.api.snapshot().fileAcks.feedback.histogram[0] >= 0); f.restored();
  } finally { await f.dispose(); }
});
await check('file-native-throw-records-only-failure-and-preserves-original-reason', async () => {
  const reason = new Error('native sentinel'), f = fixture();
  try {
    await f.members(); f.send(); const context = f.transfers.get('b:send'); let calls = 0;
    const wire = product.encodeFileChunk(context.transfer.offer.transferId, 0, new Uint8Array([1]));
    assert.throws(() => f.api.invoke('file-send', { ...context, data: wire }, () => { calls++; throw reason; }), error => error === reason);
    assert.equal(calls, 1); const ledger = f.api.snapshot().fileAcks.current[0].ledger;
    assert.equal(ledger.counts.nativeFailed, 1); assert.equal(ledger.counts.nativeSucceeded, 0);
    assert.equal(ledger.pending, 0); assert.equal(ledger.nextOffsetBytes, 0);
  } finally { await f.dispose(); }
});
await check('file-send-return-and-stack-survive-synchronous-cancel-and-fold-after-native-return', async () => {
  const f = fixture();
  try {
    await f.members(); f.send(); const context = f.transfers.get('b:send'); let calls = 0, inside = false;
    const wire = product.encodeFileChunk(context.transfer.offer.transferId, 0, new Uint8Array([1])), value = {};
    const result = f.api.invoke('file-send', { ...context, data: wire }, () => {
      calls++; inside = true; void f.rtc.files.cancel('b', context.transfer.offer.transferId);
      const state = f.api.snapshot(); assert.equal(state.retainedDirections, 1);
      assert.equal(state.fileAcks.current[0].ledger.closed, false);
      return value;
    });
    assert.equal(result, value); assert.equal(calls, 1); assert.equal(inside, true); await flush();
    const state = await f.stop(); assert.equal(state.complete, true);
    assert.equal(state.fileAcks.counts.nativeSucceeded, 1); assert.equal(state.fileAcks.counts.released, 1);
    assert.equal(state.fileAcks.nonAck.cancelled, 1); assert.equal(state.fileAcks.closedDirections, 1);
  } finally { await f.dispose(); }
});
await check('file-ledgers-same-File-two-peers-have-independent-ACKs-and-old-ACK-cannot-enter-new-source', async () => {
  const f = fixture();
  try {
    await f.members(['b', 'c']); const file = new File(['x'], 'same.bin');
    const first = f.send(file, ['b', 'c']), second = f.send(file, ['b', 'c']);
    const old = new Map(['b', 'c'].map(id => [id, f.transfers.get(`${id}:send`).transfer.offer.transferId]));
    for (const id of ['b', 'c']) f.channels.get(id).receive({ type: 'file-accept', transferId: old.get(id) });
    await flush();
    f.channels.get('c').receive({ type: 'file-ack', transferId: old.get('c'), writtenBytes: 1 }); await flush();
    assert.equal(f.api.snapshot().fileAcks.current.find(entry => entry.ledger.identity.peerId === 'b').ledger.pending, 1);
    await f.dispatch.cancel(first.sourceId, 'c'); await f.dispatch.cancel(first.sourceId, 'b'); await flush();
    const next = f.transfers.get('b:send').transfer;
    assert.notEqual(next.offer.transferId, old.get('b'));
    f.channels.get('b').receive({ type: 'file-ack', transferId: old.get('b'), writtenBytes: 1 });
    const state = f.api.snapshot(); assert.equal(state.valid, true); assert.equal(state.counts.unmatchedAcks, 1);
    assert.equal(state.fileAcks.current.find(entry => entry.ledger.identity.transferId === next.offer.transferId).ledger.pending, 0);
    await f.dispatch.cancel(second.sourceId, 'b'); await f.dispatch.cancel(second.sourceId, 'c'); await flush();
    assert.equal((await f.stop()).complete, true);
  } finally { await f.dispose(); }
});
await check('file-zero-source-has-no-native-chunk-or-feedback-sample', async () => {
  const f = fixture();
  try {
    await f.members(); f.send(new File([], 'zero.bin')); const t = f.transfers.get('b:send').transfer;
    f.channels.get('b').receive({ type: 'file-accept', transferId: t.offer.transferId }); await flush();
    f.channels.get('b').receive({ type: 'file-saved', transferId: t.offer.transferId, sizeBytes: 0, sha256: t.digest }); await flush();
    const state = await f.stop(); assert.equal(state.complete, true); assert.equal(state.fileAcks.closedDirections, 1);
    assert.equal(state.fileAcks.counts.nativeSucceeded, 0); assert.equal(state.fileAcks.feedback.count, 0);
  } finally { await f.dispose(); }
});
await check('file-wrong-or-extra-ACK-fields-never-become-business-accepted-samples', async () => {
  for (const extra of [{ writtenBytes: 2 }, { version: 2 }, { extra: true }]) {
    const f = fixture();
    try {
      await f.members(); f.send(); const t = f.transfers.get('b:send').transfer;
      f.channels.get('b').receive({ type: 'file-accept', transferId: t.offer.transferId }); await flush();
      f.channels.get('b').receive({ type: 'file-ack', transferId: t.offer.transferId, writtenBytes: 1, ...extra }); await flush();
      const state = await f.stop(); assert.equal(state.valid, false); assert.equal(state.counts.ackAccepted, 0);
      assert.equal(state.fileAcks.counts.acknowledged, 0); assert.equal(state.fileAcks.feedback.count, 0);
    } finally { await f.dispose(); }
  }
});
await check('file-foreign-files-member-channel-cannot-authorize-ledger-but-original-call-still-runs', async () => {
  for (const wrong of ['files', 'memberId', 'channel']) {
    const f = fixture();
    try {
      await f.members(); f.send(); const context = f.transfers.get('b:send'); let calls = 0;
      const wire = product.encodeFileChunk(context.transfer.offer.transferId, 0, new Uint8Array([1]));
      const value = {}, forged = { ...context, data: wire, [wrong]: wrong === 'memberId' ? 'foreign' : {} };
      assert.equal(f.api.invoke('file-send', forged, () => { calls++; return value; }), value);
      assert.equal(calls, 1); await flush(); assert.equal(f.api.snapshot().valid, false);
      assert.equal(f.api.snapshot().fileAcks.counts.nativeSucceeded, 0);
    } finally { await f.dispose(); }
  }
});
await check('file-receiver-ACK-and-saved-call-native-outcomes-are-separate-from-write-and-finish', async () => {
  const f = fixture();
  try {
    await f.members(); const id = f.offer(); await f.accept(id); f.write(id); await flush(); f.finish(id); await flush();
    const state = await f.stop(); assert.equal(state.complete, true);
    for (const key of ['writeContinuations', 'finishContinuations', 'ackCalls', 'ackNativeSucceeded', 'savedCalls', 'savedNativeSucceeded']) assert.equal(state.counts[key], 1);
    assert.equal(state.counts.ackNativeFailed, 0); assert.equal(state.fileAcks.closedDirections, 0);
  } finally { await f.dispose(); }
});
await check('file-clock-throw-keeps-original-native-return-and-explicit-unavailable-feedback', async () => {
  let broken = false;
  const f = fixture({ scopeHook(scope) { const original = scope.performance.now;
    scope.performance.now = () => { if (broken) throw Error('clock sentinel'); return original(); }; return scope; } });
  try {
    await f.members(); f.send(); const context = f.transfers.get('b:send'); let calls = 0; const value = {};
    const wire = product.encodeFileChunk(context.transfer.offer.transferId, 0, new Uint8Array([1])); broken = true;
    assert.equal(f.api.invoke('file-send', { ...context, data: wire }, () => { calls++; broken = false; return value; }), value);
    assert.equal(calls, 1); await flush(); assert.equal(f.api.snapshot().valid, false);
    assert.equal(f.api.snapshot().fileAcks.counts.nativeSucceeded, 1);
  } finally { broken = false; await f.dispose(); }
});
await check('file-duplicate-ACK-and-synchronous-ACK-before-send-return-invalidate-without-false-success', async () => {
  for (const early of [false, true]) {
    const f = fixture({ lateRoot: true });
    try {
      // Match the real bootstrap's single owned teardown microtask. A synthetic
      // synchronous root can let the original pump rearm its progress timer.
      f.api.setTeardown(() => Promise.resolve().then(f.teardown));
      await f.members(); const channel = f.channels.get('b'), original = channel.send;
      if (early) channel.send = function (data) {
        Reflect.apply(original, this, [data]);
        if (data instanceof ArrayBuffer) {
          const t = f.transfers.get('b:send').transfer;
          this.receive({ type: 'file-ack', transferId: t.offer.transferId, writtenBytes: 1 });
        }
      };
      f.send(); const t = f.transfers.get('b:send').transfer;
      channel.receive({ type: 'file-accept', transferId: t.offer.transferId }); await flush();
      if (!early) {
        channel.receive({ type: 'file-ack', transferId: t.offer.transferId, writtenBytes: 1 });
        channel.receive({ type: 'file-ack', transferId: t.offer.transferId, writtenBytes: 1 }); await flush();
      }
      const state = await f.stop(); assert.equal(state.valid, false);
      assert.equal(state.counts.ackAccepted, early ? 0 : 1);
      assert.equal(state.fileAcks.counts.acknowledged, early ? 0 : 1);
    } finally { await f.dispose(); }
  }
});
await check('file-late-ACK-for-retired-owner-with-held-native-read-is-ignored-without-closing-healthy-root', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer'), held = deferred(); let f;
  Object.defineProperty(Blob.prototype, 'arrayBuffer', { ...descriptor, value() { return held.promise; } });
  try {
    f = fixture(); await f.members(); const selected = f.send();
    const t = f.transfers.get('b:send').transfer, channel = f.channels.get('b');
    channel.receive({ type: 'file-accept', transferId: t.offer.transferId }); await flush();
    const cancelled = f.dispatch.cancel(selected.sourceId, 'b');
    assert.equal(f.api.snapshot().retainedDirections, 1);
    channel.receive({ type: 'file-ack', transferId: t.offer.transferId, writtenBytes: 1 });
    let state = f.api.snapshot();
    assert.equal(state.valid, true); assert.equal(state.teardown.called, false);
    assert.equal(state.counts.staleAcks, 1); assert.equal(state.counts.ackAccepted, 0);
    held.resolve(new ArrayBuffer(1)); await cancelled; await flush(); state = await f.stop();
    assert.equal(state.complete, true); assert.equal(state.fileAcks.closedDirections, 1);
  } finally { held.resolve(new ArrayBuffer(1)); await f?.dispose(); Object.defineProperty(Blob.prototype, 'arrayBuffer', descriptor); }
});
await check('file-native-send-channel-close-and-root-stop-release-first-reason-after-success', async () => {
  for (const kind of ['channel', 'stop', 'signal']) {
    const f = fixture();
    try {
      await f.members(); f.send(); const context = f.transfers.get('b:send'), value = {};
      const wire = product.encodeFileChunk(context.transfer.offer.transferId, 0, new Uint8Array([1]));
      const result = f.api.invoke('file-send', { ...context, data: wire }, () => {
        if (kind === 'channel') context.channel.close();
        else if (kind === 'signal') context.transfer.lifetime.abort();
        else f.api.stop();
        assert.equal(f.api.snapshot().fileAcks.current[0].ledger.closed, false);
        return value;
      });
      assert.equal(result, value); const state = await f.stop();
      assert.equal(state.complete, true); assert.equal(state.fileAcks.counts.nativeSucceeded, 1);
      assert.equal(state.fileAcks.nonAck[kind === 'channel' ? 'peer-invalid' : 'invalidated'], 1);
    } finally { await f.dispose(); }
  }
});
await check('file-clock-reentrant-stop-cannot-release-ledger-before-native-result', async () => {
  let stopDuringClock = false, f;
  f = fixture({ scopeHook(scope) { const original = scope.performance.now;
    scope.performance.now = () => { if (stopDuringClock) { stopDuringClock = false; f.api.stop(); } return original(); }; return scope; } });
  try {
    await f.members(); f.send(); const context = f.transfers.get('b:send'), value = {};
    const wire = product.encodeFileChunk(context.transfer.offer.transferId, 0, new Uint8Array([1]));
    stopDuringClock = true;
    assert.equal(f.api.invoke('file-send', { ...context, data: wire }, () => value), value);
    await flush(); const state = f.api.snapshot(); assert.equal(state.complete, true);
    assert.equal(state.fileAcks.counts.nativeSucceeded, 1); assert.equal(state.fileAcks.nonAck.invalidated, 1);
  } finally { await f.dispose(); }
});
await check('file-retired-ledgers-fold-into-fixed-counters-without-historical-records', async () => {
  const f = fixture();
  try {
    await f.members();
    for (let i = 0; i < 100; i++) {
      const selected = f.send(); const context = f.transfers.get('b:send');
      const wire = product.encodeFileChunk(context.transfer.offer.transferId, 0, new Uint8Array([1]));
      f.api.invoke('file-send', { ...context, data: wire }, () => undefined);
      await f.dispatch.cancel(selected.sourceId, 'b'); await flush(); await f.dispatch.close(selected.sourceId);
    }
    const state = await f.stop(); assert.equal(state.complete, true); assert.equal(state.fileAcks.closedDirections, 100);
    assert.equal(state.fileAcks.counts.nativeSucceeded, 100); assert.equal(state.fileAcks.nonAck.cancelled, 100);
    assert.equal(state.fileAcks.current.length, 0); assert.equal(state.fileAcks.feedback.histogram.length, 13);
    assert.equal(state.retainedDirections, 0); assert.equal(state.authority.retained.transfers, 0);
  } finally { await f.dispose(); }
});

await check('text-submit-scope-pairs-two-peers-and-never-leaks-to-direct-next-call', async () => {
  const f = fixture();
  try {
    await f.members(['b', 'c']); assert.ok(f.submit().message);
    for (const peer of ['b', 'c']) f.textAck(1, peer);
    assert.ok(f.rtc.sendText('direct').message);
    for (const peer of ['c', 'b']) f.textAck(2, peer);
    const mid = f.api.snapshot().textAcks;
    assert.equal(mid.counts.feedback, 4); assert.equal(mid.counts.accepted, 4);
    for (const owner of mid.current) {
      assert.equal(owner.ledger.counts.nativeSucceeded, 2); assert.equal(owner.ledger.pending, 0);
      assert.equal(owner.ledger.feedback.count, 2); assert.equal(owner.ledger.submitToAck.count, 1);
      assert.equal(owner.ledger.submitToAck.unavailable, 1);
    }
    const final = await f.stop(); report.textNormal = structuredClone(final.textAcks);
    assert.equal(final.complete, true); assert.equal(final.textAcks.feedback.count, 4);
    assert.equal(final.textAcks.submitToAck.count, 2); assert.equal(final.textAcks.submitToAck.unavailable, 2);
    final.textAcks.feedback.histogram[0] = -1;
    assert.ok(f.api.snapshot().textAcks.feedback.histogram[0] >= 0); f.restored();
  } finally { await f.dispose(); }
});
await check('text-product32-pending-and33-busy-preserve-per-peer-ledger32', async () => {
  const f = fixture();
  try {
    await f.members();
    for (let i = 0; i < 32; i++) assert.ok(f.submit(`message ${i}`).message);
    const channel = f.textChannels.get('b'), calls = channel.calls;
    assert.equal(f.submit('overflow').error, 'busy'); assert.equal(channel.calls, calls);
    assert.equal(f.api.snapshot().textAcks.current[0].ledger.pending, 32);
    f.textAck(1); assert.ok(f.submit('room restored').message);
    for (let i = 2; i <= 33; i++) f.textAck(i);
    const state = await f.stop(); assert.equal(state.complete, true);
    assert.equal(state.textAcks.counts.nativeSucceeded, 33); assert.equal(state.textAcks.counts.accepted, 33);
  } finally { await f.dispose(); }
});
await check('text-native-partial-failure-records-only-failed-target-without-contaminating-healthy-peer', async () => {
  const f = fixture();
  try {
    await f.members(['b', 'c']); const error = new Error('native text sentinel');
    f.textChannels.get('b').send = () => { throw error; };
    const result = f.submit(); assert.equal(result.message.recipients[0].status, 'unavailable');
    assert.equal(result.message.recipients[1].status, 'queued'); f.textAck(1, 'c');
    const state = await f.stop(); assert.equal(state.complete, true);
    assert.equal(state.textAcks.counts.nativeFailed, 1); assert.equal(state.textAcks.counts.nativeSucceeded, 1);
    assert.equal(state.textAcks.counts.accepted, 1);
  } finally { await f.dispose(); }
});
await check('text-early-ACK-before-product-pending-and-duplicate-ACK-do-not-consume-new-slots', async () => {
  const f = fixture();
  try {
    await f.members(); const channel = f.textChannels.get('b'), original = channel.send;
    channel.send = function (data) { const result = Reflect.apply(original, this, [data]); f.textAck(JSON.parse(data).sequence); return result; };
    assert.ok(f.submit().message); assert.equal(f.api.snapshot().textAcks.current[0].ledger.pending, 1);
    assert.equal(f.api.snapshot().textAcks.counts.feedback, 0);
    channel.send = original; f.textAck(1); f.textAck(1); f.textAck(999);
    const state = await f.stop(); assert.equal(state.complete, true);
    assert.equal(state.textAcks.counts.observed, 4); assert.equal(state.textAcks.counts.feedback, 1);
    assert.equal(state.textAcks.counts.accepted, 1);
  } finally { await f.dispose(); }
});
await check('text-timeout-releases-exact-sequence-with-original10000ms-deadline-and-ignores-late-ACK', async () => {
  const f = fixture(), originalTimer = globalThis.setTimeout; let fire, deadline;
  try {
    await f.members();
    globalThis.setTimeout = (callback, ms, ...args) => {
      if (ms === 10000) { fire = callback; deadline = ms; return 0; }
      return originalTimer(callback, ms, ...args);
    };
    assert.ok(f.submit().message); globalThis.setTimeout = originalTimer;
    assert.equal(deadline, 10000); fire();
    assert.equal(f.last.textStatus.recipients[0].status, 'unconfirmed');
    assert.equal(f.api.snapshot().textAcks.current[0].ledger.nonAck.timeout, 1);
    f.textAck(1); assert.ok(f.submit('next').message); f.textAck(2);
    const state = await f.stop(); assert.equal(state.complete, true);
    assert.equal(state.textAcks.nonAck.timeout, 1); assert.equal(state.textAcks.counts.accepted, 1);
  } finally { globalThis.setTimeout = originalTimer; await f.dispose(); }
});
await check('text-all-owner-release-reasons-clear-references-and-preserve-queued-product-status', async () => {
  for (const [mode, reason] of [['peer', 'peer-invalid'], ['close', 'peer-invalid'], ['error', 'error'],
    ['failed', 'error'], ['room', 'cancelled'], ['mount', 'cancelled'], ['rtc', 'terminal'], ['stop', 'invalidated']]) {
    const f = fixture();
    try {
      await f.members(); f.submit(); const channel = f.textChannels.get('b');
      if (mode === 'peer') await f.members([]);
      if (mode === 'close') channel.close();
      if (mode === 'error') channel.dispatchEvent(new Event('error'));
      if (mode === 'failed') f.rtc.signalFailed({ targetMemberId: 'b', error: 'invalid-signal' });
      if (mode === 'room') f.api.event('room-stop', { mount: f.context.mount, generation: 1 });
      if (mode === 'mount') f.lifetime.abort();
      if (mode === 'rtc') await f.rtc.dispose();
      if (mode === 'stop') f.api.stop();
      await flush(); const state = await f.stop();
      assert.equal(state.complete, true, mode); assert.equal(state.textAcks.nonAck[reason], 1, mode);
      assert.equal(state.textAcks.current.length, 0); assert.equal(state.authority.retained.peers, 0);
      f.restored();
    } finally { await f.dispose(); }
  }
});
await check('text-native-send-synchronous-peer-close-records-success-before-retirement', async () => {
  const f = fixture();
  try {
    await f.members(); const channel = f.textChannels.get('b'); let called = 0;
    channel.send = function () { called++; this.close(); return 'native-result'; };
    f.submit(); assert.equal(called, 1);
    const state = await f.stop(); assert.equal(state.complete, true);
    assert.equal(state.textAcks.counts.nativeSucceeded, 1);
    assert.equal(state.textAcks.nonAck['peer-invalid'], 1);
  } finally { await f.dispose(); }
});
await check('text-native-send-synchronous-stop-holds-owner-until-return-and-clears-root', async () => {
  const f = fixture({ lateRoot: true });
  try {
    await f.members(); const channel = f.textChannels.get('b'); let during;
    channel.send = function () { f.api.stop(); during = f.api.snapshot(); return undefined; };
    f.submit(); assert.equal(during.restored, false); assert.equal(during.textAcks.current[0].sending, true);
    f.api.setTeardown(async () => { await Promise.resolve(); await f.teardown(); }); await flush();
    const state = f.api.snapshot(); assert.equal(state.complete, true);
    assert.equal(state.textAcks.counts.nativeSucceeded, 1); assert.equal(state.textAcks.nonAck.invalidated, 1);
  } finally { await f.dispose(); }
});
await check('text-no-native-timestamp-and-no-submit-have-independent-unavailable-samples', async () => {
  let sample = 0;
  const f = fixture({ now: () => ++sample === 1 ? null : sample });
  try {
    await f.members(); f.rtc.sendText('missing native'); f.textAck(1);
    f.submit('with both'); f.textAck(2);
    const state = await f.stop(); assert.equal(state.complete, true);
    assert.equal(state.textAcks.feedback.count, 1); assert.equal(state.textAcks.feedback.unavailable, 1);
    assert.equal(state.textAcks.submitToAck.count, 1); assert.equal(state.textAcks.submitToAck.unavailable, 1);
  } finally { await f.dispose(); }
});
await check('text-replacement-peer-generation-and-old-channel-cannot-poison-new-owner', async () => {
  const f = fixture();
  try {
    await f.members(); f.submit(); const oldPeer = f.peers.get('b'), oldChannel = f.textChannels.get('b');
    const generation = f.api.snapshot().textAcks.current[0].identity.generation;
    await f.members([]); await f.members(); f.submit('new generation');
    const next = f.api.snapshot().textAcks.current[0]; assert.notEqual(next.identity.generation, generation);
    const wire = JSON.stringify({ type: 'text-ack', sequence: 1 });
    f.api.event('text-receive', { rtc: f.api.snapshot, peer: oldPeer, channel: oldChannel, data: wire });
    f.textAck(2);
    const state = await f.stop(); assert.equal(state.complete, true);
    assert.equal(state.textAcks.counts.accepted, 1); assert.equal(state.textAcks.nonAck['peer-invalid'], 1);
    assert.equal(state.textAcks.counts.unmatched, 1);
  } finally { await f.dispose(); }
});
await check('text-thousand-peer-replacements-fold-counters-with-fixed-owner-and-histogram-budgets', async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 1000; i++) {
      await f.members(); f.submit(); f.textAck(i + 1); await f.members([]);
      assert.equal(f.api.snapshot().textAcks.current.length, 0);
    }
    const state = await f.stop(); report.textCycles = state.textAcks;
    assert.equal(state.complete, true); assert.equal(state.textAcks.counts.closedDirections, 1000);
    assert.equal(state.textAcks.counts.accepted, 1000); assert.equal(state.textAcks.feedback.histogram.length, 13);
    assert.equal(state.textAcks.capacity.retainedHistoricalRecords, 0); assert.equal(state.authority.peaks.peers, 1);
  } finally { await f.dispose(); }
});
await check('text-original-native-result-and-throw-survive-exact-invoke-scope', async () => {
  for (const throws of [false, true]) {
    const f = fixture(), value = {}, reason = new Error('text original'); let calls = 0;
    try {
      await f.members(); const peer = f.peers.get('b'), channel = f.textChannels.get('b');
      const send = () => f.api.invoke('text-call', { rtc: f.rtcKey }, () => {
        f.api.event('text-sequence', { rtc: f.rtcKey, selfId: 'a', sequence: 1 });
        return f.api.invoke('text-send', { rtc: f.rtcKey, peer, channel, sequence: 1,
          data: JSON.stringify({ type: 'text', sequence: 1, text: 'original' }) }, () => {
          calls++; if (throws) throw reason; return value;
        });
      });
      if (throws) assert.throws(send, error => error === reason); else assert.equal(send(), value);
      assert.equal(calls, 1); const state = await f.stop(); assert.equal(state.complete, true);
      assert.equal(state.textAcks.counts.nativeSucceeded, throws ? 0 : 1);
      assert.equal(state.textAcks.counts.nativeFailed, throws ? 1 : 0);
    } finally { await f.dispose(); }
  }
});
await check('text-wrong-rtc-peer-channel-PC-and-submit-generation-invalidate-without-skipping-original', async () => {
  for (const mode of ['rtc', 'peer', 'channel', 'pc', 'generation', 'sequence']) {
    const f = fixture(); let calls = 0;
    try {
      await f.members(); const peer = f.peers.get('b'), channel = f.textChannels.get('b');
      if (mode === 'pc') peer.pc = { close() {} };
      f.api.invoke('ui-text-submit', { mount: f.context.mount, generation: mode === 'generation' ? 2 : 1 }, () =>
        f.api.invoke('text-call', { rtc: f.rtcKey }, () => {
          f.api.event('text-sequence', { rtc: f.rtcKey, selfId: 'a', sequence: 1 });
          return f.api.invoke('text-send', { rtc: mode === 'rtc' ? {} : f.rtcKey,
            peer: mode === 'peer' ? {} : peer, channel: mode === 'channel' ? new Channel() : channel,
            sequence: mode === 'sequence' ? 2 : 1, data: JSON.stringify({ type: 'text', sequence: 1, text: 'wrong' }) }, () => { calls++; });
        }));
      assert.equal(calls, 1, mode); await flush(); assert.equal(f.api.snapshot().valid, false, mode);
    } finally { await f.dispose(); }
  }
});
await check('text-submit-scope-unwinds-on-throw-and-consumes-only-one-nested-call', async () => {
  const f = fixture(), reason = new Error('submit scope');
  try {
    await f.members();
    assert.throws(() => f.api.invoke('ui-text-submit', { mount: f.context.mount, generation: 1 }, () => { throw reason; }), error => error === reason);
    f.rtc.sendText('after throw'); f.textAck(1);
    f.api.invoke('ui-text-submit', { mount: f.context.mount, generation: 1 }, () => {
      f.rtc.sendText('matched'); f.rtc.sendText('same-stack unrelated');
    });
    f.textAck(2); f.textAck(3);
    const state = await f.stop(); assert.equal(state.complete, true);
    assert.equal(state.textAcks.submitToAck.count, 1); assert.equal(state.textAcks.submitToAck.unavailable, 2);
  } finally { await f.dispose(); }
});
await check('text-feedback-and-business-acceptance-have-distinct-original-sites', async () => {
  let before = null, after = null;
  const f = fixture({ onEvent(name, context, fixture) {
    if (name === 'text-ack-feedback') before = fixture.api.snapshot().textAcks.counts;
    if (name === 'text-ack-accepted') after = fixture.api.snapshot().textAcks.counts;
  } });
  try {
    await f.members(); f.submit(); f.textAck(1);
    assert.equal(before.feedback, 1); assert.equal(before.accepted, 0);
    assert.equal(after.feedback, 1); assert.equal(after.accepted, 1);
    assert.equal((await f.stop()).complete, true);
  } finally { await f.dispose(); }
});
await check('text-clock-reentrant-direct-call-cannot-consume-the-upcoming-UI-submit-sample', async () => {
  let reenter = true;
  const f = fixture({ now(fixture) {
    if (reenter && fixture.rtc) { reenter = false; fixture.rtc.sendText('clock reentry'); }
    return ++fixture.timeMs;
  } });
  try {
    await f.members(); f.submit('UI original'); f.textAck(1);
    const early = f.api.snapshot().textAcks.current[0].ledger;
    assert.equal(early.submitToAck.count, 0); assert.equal(early.submitToAck.unavailable, 1);
    f.textAck(2);
    const ledger = f.api.snapshot().textAcks.current[0].ledger;
    assert.equal(ledger.submitToAck.count, 1); assert.equal(ledger.submitToAck.unavailable, 1);
    // Sequence 1 is the direct clock-reentrant send. Sequence 2 is the UI call.
    // Its submit timestamp precedes its native invocation and both ACK samples.
    assert.equal(ledger.feedback.count, 2); assert.equal((await f.stop()).complete, true);
  } finally { await f.dispose(); }
});
await check('text-disposed-original-sendText-keeps-unavailable-without-creating-a-new-owner', async () => {
  const f = fixture();
  try {
    await f.members(); await f.rtc.dispose();
    assert.equal(f.rtc.sendText('late call').error, 'unavailable');
    const state = await f.stop(); assert.equal(state.complete, true);
    assert.equal(state.textAcks.current.length, 0); assert.equal(state.textAcks.counts.nativeSucceeded, 0);
  } finally { await f.dispose(); }
});
await check('text-remains-authoritative-when-only-the-file-channel-closes-or-errors', async () => {
  for (const mode of ['close', 'error']) {
    const f = fixture();
    try {
      await f.members(); f.submit('before file failure');
      const fileChannel = f.channels.get('b');
      if (mode === 'close') fileChannel.close(); else fileChannel.dispatchEvent(new Event('error'));
      f.textAck(1); assert.ok(f.submit('after file failure').message); f.textAck(2);
      const state = await f.stop(); assert.equal(state.complete, true, mode);
      assert.equal(state.textAcks.counts.accepted, 2, mode);
      assert.equal(state.textAcks.nonAck['peer-invalid'], 0, mode);
    } finally { await f.dispose(); }
  }
});

await check('nonzero-ACK-counts-scheduling-separately-and-folds-after-actual-native-return', async () => {
  const f = fixture({ ackDelayMs: 5 });
  try {
    await f.members(); const id = f.offer(); await f.accept(id); const channel = f.channels.get('b');
    f.write(id); await flush(); let state = f.api.snapshot();
    assert.equal(state.counts.ackCalls, 1); assert.equal(state.ackScheduling.scheduled, 1);
    assert.equal(state.counts.ackNativeSucceeded, 0); assert.equal(Object.hasOwn(channel, 'send'), false);
    f.fire(); state = f.api.snapshot(); assert.equal(state.counts.ackNativeSucceeded, 1);
    assert.equal(state.ackScheduling.invoked, 1); assert.equal(state.ackScheduling.current[0].state.scheduler.counts.nativeSucceeded, 1);
    f.finish(id); await flush(); state = await f.stop();
    assert.equal(state.complete, true); assert.equal(state.ackScheduling.closedDirections, 1);
    assert.equal(state.ackScheduling.succeeded, 1); assert.equal(f.aborts, 0); f.restored(); report.nonzeroAck = state;
  } finally { await f.dispose(); }
});
await check('write-and-ACK-delay-use-independent-slots-while-text-remains-confirmable', async () => {
  const f = fixture({ delayMs: 2, ackDelayMs: 5 });
  try {
    await f.members(); const id = f.offer(); await f.accept(id); f.write(id); await flush();
    assert.equal(f.api.snapshot().counts.ackCalls, 0); f.fire(); await flush();
    assert.equal(f.api.snapshot().ackScheduling.scheduled, 1); assert.equal(f.api.snapshot().counts.ackNativeSucceeded, 0);
    f.submit('text during delayed ACK'); f.textAck(1);
    assert.equal(f.api.snapshot().textAcks.counts.accepted, 1); f.fire(); f.finish(id); await flush();
    const state = await f.stop(); assert.equal(state.complete, true); assert.equal(state.counts.ackNativeSucceeded, 1);
  } finally { await f.dispose(); }
});
await check('file-channel-invalidation-cancels-ACK-timer-and-keeps-text-owner', async () => {
  const f = fixture({ ackDelayMs: 5 });
  try {
    await f.members(); const id = f.offer(); await f.accept(id); f.write(id); await flush();
    const timer = [...f.timers.values()][0]; f.channels.get('b').close(); await flush();
    f.timeMs += 20; timer.callback(); f.submit('healthy text'); f.textAck(1);
    const state = await f.stop(); assert.equal(state.complete, true); assert.equal(state.counts.ackNativeSucceeded, 0);
    assert.equal(state.ackScheduling.invalidated, 1); assert.equal(state.textAcks.counts.accepted, 1);
  } finally { await f.dispose(); }
});
await check('ACK-unknown-timer-install-or-clear-keeps-unified-budget-and-reinstallation-guard', async () => {
  for (const mode of ['install', 'clear']) {
    const f = fixture({ ackDelayMs: 5, deferRoot: true, clearThrows: mode === 'clear',
      setTimer() { if (mode === 'install') throw Error('timer installed then threw'); } });
    try {
      await f.members(); const id = f.offer(); await f.accept(id); f.write(id); await flush();
      const timer = [...f.timers.values()][0]; const state = await f.stop();
      assert.equal(state.valid, false, mode); assert.equal(state.directions.counters.tombstones, 1, mode);
      assert.equal(state.ackScheduling.uncertainTimers, 1, mode); assert.equal(state.source.complete, true, mode);
      assert.equal(state.save.complete, true, mode); assert.equal(f.scope[installKey], f.api, mode);
      assert.throws(() => installTransferProductMeasurement(f.scope, { realmId: 'new' }), /already installed/);
      f.timeMs += 20; timer.callback(); assert.equal(f.api.snapshot().counts.ackNativeSucceeded, 0);
      report[`unknownAck${mode}`] = state;
    } finally { await f.dispose(); }
  }
});
await check('ACK-late-native-throw-triggers-owned-root-immediately-and-retains-failure', async () => {
  const f = fixture({ ackDelayMs: 5, deferRoot: true });
  try {
    await f.members(); const id = f.offer(); await f.accept(id); const channel = f.channels.get('b'), original = channel.send;
    channel.send = function (wire) { if (JSON.parse(wire).type === 'file-ack') throw Error('private native failure'); return Reflect.apply(original, this, [wire]); };
    f.write(id); await flush(); f.fire(); assert.equal(f.api.snapshot().counts.teardownCalls, 1); await flush(); assert.equal(f.rootCalls, 1);
    const state = f.api.snapshot(); assert.equal(state.counts.ackNativeFailed, 1); assert.equal(state.counts.ackNativeSucceeded, 0);
    assert.equal(state.ackScheduling.failures.scheduler.native, 1); assert.equal(state.directions.counters.tombstones, 1);
    assert.equal(f.scope[installKey], f.api); assert.equal(state.valid, false);
  } finally { await f.dispose(); }
});
await check('ACK-restore-failure-cannot-report-restored-or-drop-unified-guard', async () => {
  const f = fixture({ ackDelayMs: 5, deferRoot: true, setTimer(f) {
    const channel = f.channels.get('b'); Object.defineProperty(channel, 'send', { value: channel.send, configurable: false });
  } });
  try {
    await f.members(); const id = f.offer(); await f.accept(id); f.write(id); await flush();
    const state = await f.stop(); assert.equal(state.restored, false); assert.equal(state.complete, false);
    assert.ok(state.failures.restore); assert.equal(state.ackScheduling.restorationFailures, 1);
    assert.equal(state.ackScheduling.failures.method.restore, 1); assert.equal(state.directions.counters.tombstones, 1);
    assert.equal(f.scope[installKey], f.api); assert.equal(state.counts.ackNativeSucceeded, 0); report.ackRestoreFailure = state;
  } finally { await f.dispose(); }
});
await check('ACK-early-fire-and-clock-reentry-suppress-native-send-with-owned-teardown', async () => {
  for (const mode of ['early', 'clock']) {
    let armed = false;
    const f = fixture({ ackDelayMs: 25, deferRoot: true, now(f) {
      if (armed && mode === 'clock') { f.transfers.get('b:receive').transfer.writtenBytes = 2; armed = false; }
      return ++f.timeMs;
    } });
    try {
      await f.members(); const id = f.offer(); await f.accept(id); f.write(id); await flush();
      const [token, timer] = [...f.timers][0]; f.timers.delete(token);
      if (mode === 'clock') { armed = true; f.timeMs += 30; }
      timer.callback(); assert.equal(f.api.snapshot().counts.teardownCalls, 1); await flush(); assert.equal(f.rootCalls, 1); const state = f.api.snapshot();
      assert.equal(state.counts.ackNativeSucceeded, 0); assert.equal(state.ackScheduling.invoked, 0);
      assert.equal(state.ackScheduling.failures.scheduler[mode === 'early' ? 'early' : 'native'], 1);
    } finally { await f.dispose(); }
  }
});
await check('ACK-delay-rejects-invalid-options-before-acquiring-native-layers', () => {
  for (const ackDelayMs of [-1, NaN, Infinity, 0.5, 2147483648]) assert.throws(() => fixture({ ackDelayMs }), TypeError);
});
await check('ACK-native-reentrant-close-holds-direction-until-the-original-method-returns', async () => {
  const f = fixture({ ackDelayMs: 5 });
  try {
    await f.members(); const id = f.offer(); await f.accept(id); const channel = f.channels.get('b'), original = channel.send;
    channel.send = function (wire) {
      if (JSON.parse(wire).type === 'file-ack') {
        channel.close(); const state = f.api.snapshot();
        assert.equal(state.retainedDirections, 1); assert.equal(state.counts.ackNativeSucceeded, 0);
        return;
      }
      return Reflect.apply(original, this, [wire]);
    };
    f.write(id); await flush(); f.fire(); await flush(); const state = await f.stop();
    assert.equal(state.complete, true); assert.equal(state.ackScheduling.succeeded, 1);
    assert.equal(state.ackScheduling.closedDirections, 1); assert.equal(state.retainedDirections, 0);
  } finally { await f.dispose(); }
});

for (const source of report.sources) {
  const data = await readFile(source.path); assert.equal(data.length, source.sizeBytes);
  assert.equal(createHash('sha256').update(data).digest('hex'), source.sha256);
}
const reportPath = path.join(out, 'report.json');
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ reportPath, passed: report.passed, checks: report.checks.length }));
if (!report.passed) process.exitCode = 1;
