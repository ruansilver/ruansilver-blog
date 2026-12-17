import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { verifyFileContentBrowser } from './file-content-browser.mjs';

const out = `output/v24-s032-file-content/run-${process.pid}`;
await mkdir(out, { recursive: true });
const bundle = await build({ stdin: { contents: `export * from './src/lib/transfer/file-session';
  export * from './src/lib/transfer/file-protocol'; export * from './src/lib/transfer/file-resources';
  export { FILE_CONTENT_REQUEST_TIMEOUT_MS } from './src/lib/transfer/file-content';`, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, write: false, format: 'esm', platform: 'node' });
const m = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const report = { scope: 'v5 content session admission and cancellation; deterministic protocol boundaries plus native Chrome RTC with controlled sink. No product UI or SW download claim.', results: [] };
const fixtures = [], timers = new Set();
const nativeSetTimeout = globalThis.setTimeout, nativeClearTimeout = globalThis.clearTimeout;
globalThis.setTimeout = (callback, ms, ...args) => {
  if (ms !== m.FILE_CONTENT_REQUEST_TIMEOUT_MS) return nativeSetTimeout(callback, ms, ...args);
  const timer = { request: true, callback: () => callback(...args) }; timers.add(timer); return timer;
};
globalThis.clearTimeout = timer => { if (timer?.request) timers.delete(timer); else nativeClearTimeout(timer); };
const metadata = (name = 'same.bin', sizeBytes = 0) => ({ sourceId: crypto.randomUUID(), name, sizeBytes, mediaType: '' });
const bad = fn => assert.throws(fn, error => error.name === 'DataError');
const check = async (name, work) => { report.stage = name; await work(); report.results.push({ name, passed: true }); console.log('PASS ' + name); };
const tick = () => new Promise(resolve => nativeSetTimeout(resolve, 0));
class Channel extends EventTarget {
  readyState = 'open'; bufferedAmount = 0; sent = []; fault = null;
  send(wire) { if (this.fault) throw new DOMException('Injected send failure', this.fault);
    this.sent.push(typeof wire === 'string' ? JSON.parse(wire) : wire); }
  close() { this.readyState = 'closed'; }
  receive(frame) { this.dispatchEvent(new MessageEvent('message', { data: frame instanceof ArrayBuffer ? frame : JSON.stringify(frame) })); }
  wake() { this.dispatchEvent(new Event('bufferedamountlow')); }
}
function fixture(options = {}) {
  const f = { channel: new Channel(), remoteGeneration: crypto.randomUUID(), changes: [], received: [], capabilities: [], transfers: [], requested: [], requestChanges: [], released: [], cleanupErrors: [] };
  f.session = m.createFileSession('peer', f.channel, () => 65536, {
    transfer: e => { f.transfers.push(e); options.transfer?.(e, f); }, cleanupError: e => f.cleanupErrors.push(e),
    capability: (ready, reason) => f.capabilities.push({ ready, reason }),
  }, { version: 5, changed: e => f.changes.push(e), received: e => f.received.push(e), stopped: () => {},
    requested: request => { f.requested.push(request); options.requested?.(request, f); },
    requestChanged: e => { f.requestChanges.push(e); options.requestChanged?.(e, f); },
    requestReleased: request => { f.released.push(request); options.requestReleased?.(request, f); } });
  f.catalog = f.session.catalog; f.content = f.session.content;
  f.generation = f.channel.sent[0].generation;
  f.channel.receive({ version: 5, type: 'file-hello', generation: f.remoteGeneration });
  f.remoteSource = (data = metadata()) => {
    const source = { ...data, sourceGeneration: f.remoteGeneration, sourceSequence: 1 };
    f.channel.receive({ version: 5, type: 'file-source-add', ...source, catalogSequence: 1 }); return source;
  };
  f.localSource = (data = metadata()) => {
    const source = f.catalog.publish(data);
    f.channel.receive({ version: 5, type: 'file-source-ack', sourceGeneration: f.generation, catalogSequence: 1 }); return source;
  };
  f.remoteRequest = (source, extra = {}) => ({ version: 5, type: 'file-source-request', ...source,
    requestId: crypto.randomUUID(), requestSequence: 1, requestGeneration: f.remoteGeneration, ...extra });
  f.offer = (request, extra = {}) => ({ ...request, version: 5, type: 'file-offer', transferId: crypto.randomUUID(), chunkBytes: m.FILE_CHUNK_BYTES_MAX, ...extra });
  fixtures.push(f); return f;
}
try {
  await check('strict-v5-content-wire-all-controls-and-no-legacy-identity', async () => {
    const f = fixture(), source = f.remoteSource(), request = f.content.request(source), offer = f.offer(request);
    const frames = [request, offer, { ...request, type: 'file-source-reject', reason: 'busy' }, { ...request, type: 'file-source-cancel' },
      ...[{ type: 'file-accept', writtenBytes: 0, sendLimitBytes: 0 }, { type: 'file-ack', writtenBytes: 0, sendLimitBytes: 0 },
        { type: 'file-window', windowBytes: m.FILE_WINDOW_BYTES_MIN }, { type: 'file-end', sizeBytes: 0, sha256: '0'.repeat(64) },
        { type: 'file-delivered', sizeBytes: 0, sha256: '0'.repeat(64) }, { type: 'file-reject', reason: 'busy' },
        { type: 'file-cancel', reason: 'cancelled' }].map(frame => ({ version: 5, transferId: offer.transferId, ...frame }))];
    for (const frame of frames) {
      assert.deepEqual(m.decodeFileControl(m.encodeFileControl(frame), 5), frame);
      bad(() => m.encodeFileControl({ ...frame, sourceSlot: 0 }));
      bad(() => m.decodeFileControl(JSON.stringify(frame), 4));
    }
    for (const frame of frames.slice(0, 4)) for (const patch of [{ requestId: null }, { requestSequence: 0 },
      { requestSequence: Number.MAX_SAFE_INTEGER + 1 }, { requestGeneration: null }, { sourceGeneration: 'x' },
      { sourceSequence: 0 }, { sourceSequence: 1.1 }, { name: '../bad' }, { sizeBytes: -1 }, { mediaType: '界' }])
      bad(() => m.encodeFileControl({ ...frame, ...patch }));
    await f.session.dispose();
  });
  await check('catalog-admission-reserves-wire-space-for-later-content-identity', async () => {
    const f = fixture(); let accepted = 0, rejected = 0;
    for (const count of [500, 700, 780, 820, 850, 880, 900]) {
      const data = metadata('"'.repeat(count), Number.MAX_SAFE_INTEGER);
      let source;
      try { source = f.catalog.publish(data); } catch (error) { assert.equal(error.name, 'DataError'); rejected++; continue; }
      f.channel.receive({ version: 5, type: 'file-source-ack', sourceGeneration: f.generation,
        catalogSequence: f.changes.filter(e => e.state === 'acknowledged').length + 1 });
      const request = f.remoteRequest(source, { sourceSequence: Number.MAX_SAFE_INTEGER, requestSequence: Number.MAX_SAFE_INTEGER });
      assert.doesNotThrow(() => m.encodeFileControl(f.offer(request))); accepted++;
    }
    assert.ok(accepted > 0); assert.ok(rejected > 0);
    await f.session.dispose();
  });
  await check('directory-only-and-unsolicited-offer-never-create-content', async () => {
    const f = fixture(), source = f.remoteSource(), reserved = m.fileResources.usedBytes;
    const madeUp = { ...source, requestId: crypto.randomUUID(), requestSequence: 1, requestGeneration: f.generation };
    f.channel.receive(f.offer(madeUp));
    assert.equal(f.transfers.length, 0); assert.equal(m.fileResources.usedBytes, reserved);
    assert.equal(f.channel.sent.at(-1).reason, 'declined'); assert.equal(f.session.ready, true);
    assert.throws(() => f.session.offer(new File([], 'x')), { name: 'InvalidStateError' });
    await f.session.dispose();
  });
  await check('exact-offer-metadata-identity-and-current-request-before-hash', async () => {
    for (const patch of [{ sourceId: crypto.randomUUID() }, { sourceSequence: 2 }, { name: 'other.bin' },
      { sizeBytes: 1 }, { mediaType: 'text/plain' }, { requestId: crypto.randomUUID() }, { requestSequence: 2 }]) {
      const f = fixture(), request = f.content.request(f.remoteSource()), reserved = m.fileResources.usedBytes;
      f.channel.receive(f.offer(request, patch));
      assert.equal(f.transfers.length, 0); assert.equal(m.fileResources.usedBytes, reserved); assert.equal(f.session.ready, true);
      const offer = f.offer(request); f.channel.receive(offer);
      assert.equal(f.transfers.length, 1); assert.deepEqual(f.transfers[0].catalogRequest, request);
      f.channel.receive(offer); assert.equal(f.transfers.length, 1);
      f.channel.receive({ ...offer, name: 'tampered.bin' });
      assert.equal(f.capabilities.at(-1).reason, 'invalid-frame');
      await f.session.dispose();
    }
  });
  await check('wrong-native-generations-never-enter-current-owner', async () => {
    for (const field of ['sourceGeneration', 'requestGeneration']) {
      const f = fixture(), request = f.content.request(f.remoteSource());
      f.channel.receive(f.offer(request, { [field]: crypto.randomUUID() }));
      assert.equal(f.capabilities.at(-1).reason, 'invalid-frame'); assert.equal(f.transfers.length, 0); await f.session.dispose();
    }
  });
  await check('one-request-cancel-old-offer-and-reject-cannot-consume-next-intent', async () => {
    const f = fixture(), source = f.remoteSource(), first = f.content.request(source);
    assert.equal(f.content.request(source), null); await f.content.cancel(first);
    const second = f.content.request(source); assert.equal(second.requestSequence, first.requestSequence + 1);
    f.channel.receive({ ...first, type: 'file-source-reject', reason: 'busy' }); f.channel.receive(f.offer(first));
    assert.equal(f.transfers.length, 0); assert.equal(f.session.ready, true);
    f.channel.receive(f.offer(second)); assert.equal(f.transfers.length, 1);
    assert.equal(f.transfers[0].catalogRequest.requestId, second.requestId); await f.session.dispose();
  });
  await check('request-rejection-replay-metadata-and-source-close-before-ACK', async () => {
    const f = fixture(), source = f.localSource(), request = f.remoteRequest(source);
    f.channel.receive({ ...request, sizeBytes: 1 }); assert.equal(f.channel.sent.at(-1).reason, 'metadata');
    f.channel.receive(request); assert.equal(f.requested.length, 0); // Already consumed sequence.
    const second = { ...request, requestSequence: 2 }; f.channel.receive(second); f.channel.receive(second);
    assert.equal(f.requested.length, 1);
    f.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024;
    assert.equal(f.catalog.close(source), true);
    assert.throws(() => f.content.offer(new File([], source.name), second), { name: 'DataError' });
    f.channel.receive({ ...request, requestSequence: 3 }); assert.equal(f.requested.length, 1);
    assert.equal(f.catalog.cancelPending(), true); // Restore selection, never the old request.
    assert.throws(() => f.content.offer(new File([], source.name), second), { name: 'DataError' });
    f.channel.bufferedAmount = 0; f.channel.wake();
    f.channel.receive({ ...request, requestSequence: 4 }); assert.equal(f.requested.length, 2);
    await f.session.dispose();
  });
  await check('cancel-active-request-keeps-cleanup-barrier-and-ignores-stale-cancel', async () => {
    const f = fixture(), source = f.localSource(), request = f.remoteRequest(source);
    f.channel.receive(request); const id = f.content.offer(new File([], source.name), request);
    assert.ok(f.session.hasTransfer(id));
    f.channel.receive({ ...request, type: 'file-source-cancel', requestId: crypto.randomUUID() });
    assert.equal(f.transfers.at(-1).state, 'offered');
    f.channel.receive({ ...request, type: 'file-source-cancel' });
    assert.equal(f.transfers.at(-1).state, 'cancelled');
    assert.throws(() => f.content.offer(new File([], source.name), request), { name: 'InvalidStateError' });
    await tick(); assert.equal(f.session.hasTransfer(id), false);
    f.channel.receive(request); assert.equal(f.requested.length, 1); await f.session.dispose();
  });
  await check('future-reject-cancel-and-mutated-duplicate-request-isolate-files', async () => {
    for (const kind of ['reject', 'cancel', 'duplicate']) {
      const f = fixture();
      if (kind === 'reject') { const request = f.content.request(f.remoteSource());
        f.channel.receive({ ...request, type: 'file-source-reject', reason: 'busy', requestSequence: 2 }); }
      else { const request = f.remoteRequest(f.localSource()); f.channel.receive(request);
        f.channel.receive(kind === 'cancel' ? { ...request, type: 'file-source-cancel', requestSequence: 2 } : { ...request, name: 'changed' }); }
      assert.equal(f.capabilities.at(-1).reason, 'invalid-frame'); await f.session.dispose();
    }
  });
  await check('unsent-cancel-and-deadline-own-only-one-timer-with-no-transfer', async () => {
    const f = fixture(), source = f.remoteSource(); f.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024;
    const request = f.content.request(source); assert.equal(timers.size, 1);
    await f.content.cancel(request); assert.equal(timers.size, 0);
    f.channel.bufferedAmount = 0; f.channel.wake();
    assert.equal(f.channel.sent.some(e => e.type === 'file-source-request' || e.type === 'file-source-cancel'), false);
    f.content.request(source); assert.equal(timers.size, 1); [...timers][0].callback();
    assert.equal(timers.size, 0); assert.equal(f.requestChanges.at(-1).state, 'timed-out');
    assert.equal(f.channel.sent.at(-1).type, 'file-source-cancel'); assert.equal(f.transfers.length, 0);
    await f.session.dispose();
  });
  await check('reentrant-cancel-during-sent-and-dispose-during-offered', async () => {
    const f = fixture({ requestChanged(e, owner) { if (e.state === 'sent') owner.cancellation = owner.content.cancel(e.request); } });
    const request = f.content.request(f.remoteSource()); await f.cancellation; f.channel.receive(f.offer(request));
    assert.equal(f.transfers.length, 0); await f.session.dispose();
    const g = fixture({ requestChanged(e, owner) { if (e.state === 'offered') owner.disposal = owner.session.dispose(); } });
    const next = g.content.request(g.remoteSource()); g.channel.receive(g.offer(next)); await g.disposal;
    assert.equal(g.transfers.length, 0); assert.equal(g.session.ready, false);
  });
  await check('close-ACK-revokes-now-but-late-sink-cleanup-must-still-settle', async () => {
    const f = fixture(), source = f.remoteSource(), request = f.content.request(source), offer = f.offer(request);
    f.channel.receive(offer);
    let resolveSink, resolveAbort, abortCalled = false;
    const opened = f.session.accept(offer.transferId, () => new Promise(resolve => { resolveSink = resolve; }));
    f.channel.receive({ version: 5, type: 'file-source-close', sourceId: source.sourceId, sourceGeneration: source.sourceGeneration,
      sourceSequence: source.sourceSequence, catalogSequence: 2 });
    assert.equal(f.transfers.at(-1).state, 'cancelled'); assert.equal(f.catalog.remoteSources.length, 0);
    assert.equal(f.channel.sent.at(-1).type, 'file-source-ack'); assert.equal(f.channel.sent.at(-1).catalogSequence, 2);
    assert.ok(f.session.hasTransfer(offer.transferId));
    let settled = false; const disposal = f.session.dispose().then(() => { settled = true; });
    resolveSink({ write: async () => {}, close: async () => ({ sizeBytes: 0 }), abort: () => {
      abortCalled = true; return new Promise(resolve => { resolveAbort = resolve; }); } });
    await opened; await tick(); assert.equal(abortCalled, true); assert.equal(settled, false); assert.ok(m.fileResources.usedBytes > 0);
    resolveAbort(); await disposal; assert.equal(settled, true);
  });
  await check('v5-cleanup-failure-keeps-reservation-and-blocks-new-admission', async () => {
    const isolated = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}#cleanup-failure`);
    const channel = new Channel(), remoteGeneration = crypto.randomUUID(), errors = [];
    const session = isolated.createFileSession('peer', channel, () => 65536, { transfer: () => {}, cleanupError: e => errors.push(e) },
      { version: 5, received: () => {}, changed: () => {}, stopped: () => {} });
    channel.receive({ version: 5, type: 'file-hello', generation: remoteGeneration });
    const source = { ...metadata(), sourceGeneration: remoteGeneration, sourceSequence: 1 };
    channel.receive({ version: 5, type: 'file-source-add', ...source, catalogSequence: 1 });
    const request = session.content.request(source), offer = { ...request, type: 'file-offer', transferId: crypto.randomUUID(), chunkBytes: isolated.FILE_CHUNK_BYTES_MAX };
    channel.receive(offer);
    await session.accept(offer.transferId, async () => ({ write: async () => {}, close: async () => ({ sizeBytes: 0 }),
      abort: async () => { throw new DOMException('Injected cleanup failure', 'UnknownError'); } }));
    await assert.rejects(session.content.cancel(request), { name: 'UnknownError' });
    await assert.rejects(session.dispose(), { name: 'UnknownError' });
    assert.equal(session.ready, false); assert.equal(errors.length, 1); assert.ok(isolated.fileResources.usedBytes > 0);
    assert.throws(() => session.content.request(source), { name: 'InvalidStateError' });
    report.cleanupFailure = { method: 'isolated-module-intentional-failed-abort', retainedReservationBytes: isolated.fileResources.usedBytes };
  });
  await check('remote-wait-released-before-reentrant-offer-or-dispose', async () => {
    const f = fixture(), source = f.localSource(), request = f.remoteRequest(source);
    f.channel.receive(request); f.channel.receive({ ...request, type: 'file-source-cancel' });
    assert.deepEqual(f.released, [request]); assert.equal(timers.size, 0);
    const next = { ...request, requestId: crypto.randomUUID(), requestSequence: 2 }; f.channel.receive(next);
    assert.equal(f.content.reject(next, 'busy'), true); assert.deepEqual(f.released, [request, next]);
    await f.session.dispose();
    const g = fixture({ requestReleased(_request, owner) { owner.disposal = owner.session.dispose(); } });
    const pending = g.remoteRequest(g.localSource()); g.channel.receive(pending);
    assert.throws(() => g.content.offer(new File([], pending.name), pending), { name: 'InvalidStateError' });
    await g.disposal;
    assert.equal(g.channel.sent.some(e => e.type === 'file-offer'), false);
    assert.equal(m.fileResources.usedBytes, 0);
    const h = fixture({ requestReleased(_request, owner) { owner.disposal = owner.session.dispose(); } });
    const rejected = h.remoteRequest(h.localSource()); h.channel.receive(rejected);
    assert.equal(h.content.reject(rejected), true); await h.disposal;
    assert.equal(h.channel.sent.some(e => e.type === 'file-source-reject'), false);
  });
  await check('request-timeout-control-overflow-stops-without-uncaught-callback', async () => {
    const f = fixture(), source = f.localSource(), request = f.remoteRequest(source);
    f.channel.receive(request); f.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024;
    for (let sequence = 2; sequence <= 13; sequence++) f.channel.receive({ ...request,
      requestId: crypto.randomUUID(), requestSequence: sequence });
    assert.equal(f.session.ready, true); assert.equal(timers.size, 1);
    assert.doesNotThrow(() => [...timers][0].callback());
    assert.equal(f.session.ready, false); assert.equal(timers.size, 0); await f.session.dispose();
  });
  await check('offer-memory-refusal-settles-selected-request-without-hash', async () => {
    const f = fixture(), request = f.content.request(f.remoteSource());
    const blocker = m.fileResources.reserve(m.FILE_PAGE_PAYLOAD_BYTES_MAX - m.fileResources.usedBytes);
    try {
      f.channel.receive(f.offer(request));
      assert.equal(f.transfers.length, 0); assert.equal(f.channel.sent.at(-1).reason, 'busy');
      assert.equal(f.requestChanges.at(-1).state, 'rejected');
      assert.equal(f.requestChanges.at(-1).reason, 'busy'); assert.equal(timers.size, 0);
    } finally { blocker.release(); await f.session.dispose(); }
  });
  await check('send-error-stops-current-requests-and-disposal-releases-budget', async () => {
    const f = fixture(), source = f.remoteSource(); f.channel.fault = 'NetworkError';
    assert.throws(() => f.content.request(source)); assert.equal(f.session.ready, false);
    await Promise.all(fixtures.map(item => item.session.dispose()));
    assert.equal(timers.size, 0); assert.equal(m.fileResources.usedBytes, 0);
  });
  globalThis.setTimeout = nativeSetTimeout; globalThis.clearTimeout = nativeClearTimeout;
  report.native = await verifyFileContentBrowser(out);
} catch (error) { report.error = { message: error.message, stack: error.stack }; throw error; }
finally {
  await Promise.all(fixtures.map(f => f.session.dispose()));
  globalThis.setTimeout = nativeSetTimeout; globalThis.clearTimeout = nativeClearTimeout;
  report.cleanup = { requestTimers: timers.size, reservedBytes: m.fileResources.usedBytes };
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2)); console.log(`Report: ${out}/report.json`);
}
