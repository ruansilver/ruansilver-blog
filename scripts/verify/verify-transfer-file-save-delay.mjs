import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { chromium } from 'playwright';
import { build } from 'esbuild';
import { installTransferFileSaveDelay } from './transfer-file-save-delay.mjs';

const out = path.resolve('output/transfer-file-save-delay', `run-${process.pid}-${crypto.randomUUID()}`);
await mkdir(out, { recursive: true });
const built = await build({ entryPoints: ['src/lib/transfer/file-save.ts'], bundle: true, write: false, platform: 'node', format: 'esm' });
await writeFile(path.join(out, 'file-save.mjs'), built.outputFiles[0].text);
const { openFileSave } = await import(pathToFileURL(path.join(out, 'file-save.mjs')));
const report = { step: 'S130', passed: true, checks: [], resources: {},
  scope: 'Trusted explicit fixture lineage, unified nine owners and public/proxy/native reactions. No production authority or business continuation/room/TTL/full Chrome tree.' };
const identity = i => ({ realmId: 'fixture', memberId: 'self', peerId: 'peer', transferId: `transfer-${i}`,
  sourceId: null, sinkId: `sink-${i}`, generation: `generation-${i}` });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
async function check(name, call) {
  try { await call(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
function fixture(options = {}) {
  const events = new EventTarget(), records = new Map(), timers = new Map(), handles = new WeakMap();
  const f = { timeMs: 0, nextTimer: 0, selection: null, api: null, records, timers, scope: null };
  class Stream {
    constructor(record) { this.record = record; }
    write(...args) {
      const record = this.record;
      record.nativeCalls++; record.nativeBytes = args[0]; record.nativeReceiver = this;
      const promise = options.write ? options.write(record, ...args) : Promise.resolve();
      record.nativePromise = promise; return promise;
    }
    close() { return options.close ? options.close(this.record) : Promise.resolve(); }
    abort() { this.record.aborts++; return options.abort ? options.abort(this.record) : Promise.resolve(); }
  }
  class Handle {
    constructor(record) { handles.set(this, record); }
    createWritable() {
      const record = handles.get(this);
      const promise = options.createWritable ? options.createWritable(record) : Promise.resolve(new Stream(record));
      record.createPromise = promise;
      promise.then(stream => { record.stream = stream; }, () => {});
      return promise;
    }
    getFile() {
      const record = handles.get(this);
      return options.getFile ? options.getFile(record) : Promise.resolve({ size: record.size });
    }
  }
  const scope = { Promise, Uint8Array, FileSystemFileHandle: Handle, FileSystemWritableFileStream: Stream,
    performance: { now: () => f.timeMs }, isSecureContext: true,
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    showSaveFilePicker() { return Promise.resolve(new Handle(f.selection)); } };
  const originals = [[scope, 'showSaveFilePicker'], [Handle.prototype, 'createWritable'], [Handle.prototype, 'getFile'],
    ...['write', 'close', 'abort'].map(name => [Stream.prototype, name])]
    .map(([target, name]) => ({ target, name, descriptor: Object.getOwnPropertyDescriptor(target, name) }));
  options.installHook?.(scope);
  const api = installTransferFileSaveDelay(scope, {
    delayMs: options.delayMs ?? 2,
    now: () => { options.clockHook?.(f); return f.timeMs; },
    setTimer(callback, ms) {
      const handle = ++f.nextTimer; timers.set(handle, { callback, ms }); options.timerHook?.(f, callback); return handle;
    },
    clearTimer(handle) { options.clearHook?.(f); timers.delete(handle); },
  });
  Object.assign(f, { api, scope, Stream, originals,
    start(i = 1, size = 3) {
      globalThis.window = scope;
      const record = { i, size, nativeCalls: 0, aborts: 0, stream: null, sink: null, publicPromise: null,
        controller: new AbortController(), token: api.registerSink(identity(i)) };
      assert.ok(record.token); records.set(i, record); f.selection = record;
      let original;
      record.open = api.observeOpen(record.token, () => {
        original = openFileSave('fixture.bin', size, record.controller.signal);
        original.then(sink => {
          record.sink = sink;
          const descriptor = Object.getOwnPropertyDescriptor(sink, 'write');
          Object.defineProperty(sink, 'write', { ...descriptor, value: function (...args) {
            const result = Reflect.apply(descriptor.value, this, args); record.publicPromise = result; return result;
          } });
        }, () => {});
        return original;
      });
      assert.equal(record.open, original); return record;
    },
    async open(i = 1, size = 3) {
      const record = f.start(i, size); await record.open;
      assert.equal(api.bindWrite(record.token, record.sink, record.stream, identity(i).generation), true);
      const descriptor = Object.getOwnPropertyDescriptor(record.stream, 'write');
      const write = record.stream.write;
      Object.defineProperty(record.stream, 'write', { configurable: true, value: function (...args) {
        record.proxy = Reflect.apply(write, this, args); return record.proxy;
      } });
      record.restoreWrite = () => {
        if (descriptor) Object.defineProperty(record.stream, 'write', descriptor);
        else delete record.stream.write;
      };
      return record;
    },
    fire(atMs = f.timeMs + (options.delayMs ?? 2)) {
      f.timeMs = atMs;
      const [handle, timer] = timers.entries().next().value ?? [];
      assert.ok(timer, 'expected owned timer'); timers.delete(handle); timer.callback();
    },
    invalidate(record) { api.invalidateSink(record.token); record.controller.abort(); },
    release(record) { record.restoreWrite?.(); api.releaseSink(record.token); records.delete(record.i); },
    stop() {
      api.stop();
      for (const method of originals) assert.deepEqual(Object.getOwnPropertyDescriptor(method.target, method.name), method.descriptor);
      return api.snapshot();
    },
  });
  return f;
}

await check('zero delay same stack/receiver/bytes/original Promise and all synchronous throw values', async () => {
  for (const reason of [undefined, null, Symbol('throw'), {}]) {
    let shouldThrow = false, inStack = true;
    const marker = Promise.resolve('native');
    const f = fixture({ delayMs: 0, clockHook() { assert.fail('delay clock'); }, timerHook() { assert.fail('timer'); },
      write() { assert.equal(inStack, true); if (shouldThrow) throw reason; return marker; } });
    const a = await f.open();
    const bytes = new Uint8Array([1, 2, 3]);
    assert.equal(a.stream.write(bytes), marker); assert.equal(a.nativeBytes, bytes); assert.equal(a.nativeReceiver, a.stream);
    await marker; await flush(); shouldThrow = true;
    let caught = false;
    try { a.stream.write(bytes); } catch (error) { caught = true; assert.ok(Object.is(error, reason)); }
    assert.equal(caught, true); inStack = false; await a.sink.abort(); f.release(a);
    const state = f.stop(); assert.equal(state.complete, true); assert.equal(state.delay.counts.baselineCalls, 2);
    assert.equal(state.delay.timing.native.count, 0); assert.equal(state.public.native.operations.write.native.threw, 1);
  }
});
await check('two nonzero values separate whole public, proxy and original native Promise/timing', async () => {
  for (const delayMs of [2, 5]) {
    const native = deferred(), f = fixture({ delayMs, write: () => native.promise }), a = await f.open();
    const bytes = new Uint8Array([3, 1, 4]), product = a.sink.write(0, bytes);
    assert.equal(product, a.publicPromise); assert.notEqual(product, a.proxy);
    assert.equal(a.nativeCalls, 0); assert.equal(f.api.snapshot().public.native.operations.write.native.started, 0);
    assert.equal(f.api.snapshot().injectedPayloadBytes, 3); assert.equal(f.timers.size, 1);
    f.fire(delayMs + 1); assert.equal(a.nativePromise, native.promise); assert.notEqual(a.proxy, native.promise);
    assert.notEqual(a.nativeBytes, bytes); assert.deepEqual(a.nativeBytes, bytes); assert.equal(a.nativeReceiver, a.stream);
    f.timeMs += 7; native.resolve('native-value'); assert.equal(await a.proxy, 'native-value'); await product;
    assert.deepEqual(await a.sink.close(), { sizeBytes: 3 }); f.release(a); const state = f.stop();
    assert.equal(state.complete, true); assert.equal(state.restoration.delayLayerRemoved, true);
    assert.equal(state.delay.timing.planned.sumMs, delayMs); assert.equal(state.delay.timing.elapsed.sumMs, delayMs + 1);
    assert.equal(state.delay.timing.overshoot.sumMs, 1); assert.equal(state.delay.timing.native.sumMs, 7);
    assert.equal(state.public.operations.write.resolved, 1); assert.equal(state.public.native.operations.write.native.resolved, 1);
    for (const value of Object.values(state.delay.timing)) assert.equal(value.histogram.reduce((sum, n) => sum + n), value.count);
  }
});
await check('waiting invalidation cancels only its own timer and never invokes native write', async () => {
  const f = fixture(), a = await f.open(), b = await f.open(2);
  const first = a.sink.write(0, new Uint8Array(3)), second = b.sink.write(0, new Uint8Array(3));
  first.catch(() => {}); f.invalidate(a); assert.equal(f.timers.size, 1);
  await assert.rejects(first, { name: 'AbortError' }); await a.sink.abort();
  assert.equal(a.nativeCalls, 0); assert.equal(a.aborts, 1); f.release(a);
  f.fire(); await second; await b.sink.close(); f.release(b);
  const state = f.stop(); assert.equal(state.complete, true); assert.equal(state.delay.counts.cancelled, 1);
});
await check('started invalidation keeps proxy and cleanup pending until native settles', async () => {
  for (const rejects of [false, true]) {
    const d = deferred(), f = fixture({ write: () => d.promise }), a = await f.open();
    const product = a.sink.write(0, new Uint8Array(3)); product.catch(() => {}); f.fire();
    f.invalidate(a); const cleanup = a.sink.abort(); let settled = false; cleanup.then(() => { settled = true; });
    await flush(); assert.equal(settled, false); assert.equal(a.aborts, 0);
    const mid = f.api.snapshot(); assert.equal(mid.pendingDelay, 1); assert.equal(mid.owners[0].pendingPublic, 2);
    assert.equal(mid.owners[0].pendingNative, 1); assert.equal(mid.injectedPayloadBytes, 0);
    if (rejects) d.reject(new Error('native')); else d.resolve();
    await assert.rejects(product, { name: 'AbortError' }); await cleanup; f.release(a);
    const state = f.stop(); assert.equal(state.complete, true);
    assert.equal(state.public.native.operations.write.native[rejects ? 'rejected' : 'resolved'], 1);
    assert.equal(state.public.operations.write.rejected, 1); assert.equal(state.delay.counts.proxyRejected, 1);
  }
});
await check('native reject and synchronous throw preserve exact error and finish public cleanup', async () => {
  for (const throws of [false, true]) {
    const reason = new Error('write failure'), f = fixture({ write() { if (throws) throw reason; return Promise.reject(reason); } });
    const a = await f.open(), product = a.sink.write(0, new Uint8Array(3)); product.catch(() => {});
    f.fire(); await assert.rejects(product, error => error === reason); await a.sink.abort(); f.release(a);
    const state = f.stop(); assert.equal(state.complete, true); assert.equal(a.aborts, 1);
    assert.equal(state.delay.counts[throws ? 'nativeThrew' : 'nativeRejected'], 1);
  }
});
await check('all nine include retired native/proxy/public work before replacement generation', async () => {
  const d = deferred(), f = fixture({ write: () => d.promise }), a = await f.open();
  const product = a.sink.write(0, new Uint8Array(3)); product.catch(() => {}); f.fire(); f.invalidate(a);
  const cleanup = a.sink.abort();
  const extra = Array.from({ length: 8 }, (_, i) => f.api.registerSink(identity(i + 2))); assert.ok(extra.every(Boolean));
  f.release(a); assert.equal(f.api.snapshot().owners.length, 9); assert.equal(f.api.registerSink(identity(10)), null);
  d.resolve(); await assert.rejects(product, { name: 'AbortError' }); await cleanup;
  const replacement = f.api.registerSink(identity(10)); assert.ok(replacement);
  for (const token of [...extra, replacement]) f.api.releaseSink(token);
  const state = f.stop(); assert.equal(state.valid, false); assert.equal(state.failures.prematureRelease, 1);
  assert.equal(state.public.failures.prematureRelease, 0); assert.equal(state.public.native.failures.prematureRelease, 0);
  assert.equal(state.peakOwners, 9); assert.equal(state.owners.length, 0);
});
await check('pending open plus native-idle/public-pending owners share the same nine-slot budget', async () => {
  const create = deferred(), f = fixture({ createWritable: () => create.promise }), a = f.start();
  await flush(); const tokens = Array.from({ length: 8 }, (_, i) => f.api.registerSink(identity(i + 2)));
  assert.ok(tokens.every(Boolean)); f.invalidate(a); a.open.catch(() => {}); f.release(a);
  assert.equal(f.api.registerSink(identity(10)), null); create.resolve(new f.Stream(a));
  await assert.rejects(a.open, { name: 'AbortError' });
  const replacement = f.api.registerSink(identity(10)); assert.ok(replacement);
  for (const token of [...tokens, replacement]) f.api.releaseSink(token);
  assert.equal(f.stop().public.native.operations.abort.native.resolved, 1);
  const file = deferred(), g = fixture({ getFile: () => file.promise }), b = await g.open(1, 0);
  const close = b.sink.close(); await flush(); g.release(b);
  assert.equal(g.api.snapshot().owners.length, 1); file.resolve({ size: 0 }); await close;
  assert.equal(g.api.snapshot().owners.length, 0); assert.equal(g.stop().valid, false);
});
await check('explicit handle/stream lineage survives reverse createWritable completion', async () => {
  const first = deferred(), second = deferred();
  const f = fixture({ createWritable: record => record.i === 1 ? first.promise : second.promise });
  const a = f.start(1), b = f.start(2); await flush();
  second.resolve(new f.Stream(b)); await b.open; first.resolve(new f.Stream(a)); await a.open;
  for (const record of [a, b]) {
    assert.equal(record.stream.record, record);
    assert.equal(f.api.bindWrite(record.token, record.sink, record.stream, identity(record.i).generation), true);
    const product = record.sink.write(0, new Uint8Array(3)); f.fire(); await product; await record.sink.close(); f.release(record);
  }
  const state = f.stop(); assert.equal(state.complete, true); assert.equal(state.delay.counts.nativeInvoked, 2);
  assert.equal(state.public.native.operations.write.native.resolved, 2);
});
await check('binding rejects wrong token/sink/generation, duplicate stream and rebinding', async () => {
  const f = fixture(), a = f.start(1), b = f.start(2); await Promise.all([a.open, b.open]);
  assert.equal(f.api.bindWrite({}, a.sink, a.stream, 'generation-1'), false);
  assert.equal(f.api.bindWrite(a.token, b.sink, a.stream, 'generation-1'), false);
  assert.equal(f.api.bindWrite(a.token, a.sink, a.stream, 'generation-2'), false);
  assert.equal(f.api.bindWrite(a.token, a.sink, {}, 'generation-1'), false);
  assert.equal(f.api.bindWrite(a.token, a.sink, a.stream, 'generation-1'), true);
  assert.equal(f.api.bindWrite(b.token, b.sink, a.stream, 'generation-2'), false);
  assert.equal(f.api.bindWrite(a.token, a.sink, a.stream, 'generation-1'), false);
  await a.sink.abort(); await b.sink.abort(); f.release(a); f.release(b);
  const state = f.stop(); assert.equal(state.valid, false); assert.equal(state.failures.binding, 6);
});
await check('registration getters cannot overwrite a reentrant owner slot', async () => {
  const f = fixture(); let nested, once = true;
  const value = { ...identity(1), get realmId() {
    if (once) { once = false; nested = f.api.registerSink(identity(2)); }
    return 'fixture';
  } };
  const token = f.api.registerSink(value); assert.ok(token); assert.ok(nested);
  assert.equal(f.api.snapshot().owners.length, 2);
  f.api.releaseSink(token); f.api.releaseSink(nested); assert.equal(f.stop().complete, true);
});
await check('stream type checks revalidate binding after synchronous host reentry', async () => {
  const f = fixture(), a = f.start(); await a.open; let once = true;
  Object.defineProperty(f.Stream, Symbol.hasInstance, { configurable: true, value(value) {
    if (once) { once = false; f.api.releaseSink(a.token); }
    return Function.prototype[Symbol.hasInstance].call(this, value);
  } });
  assert.equal(f.api.bindWrite(a.token, a.sink, a.stream, 'generation-1'), false);
  delete f.Stream[Symbol.hasInstance]; await a.sink.abort();
  assert.equal(f.stop().valid, false);
});
await check('invalidation before bind or before late open permanently closes that generation', async () => {
  for (const beforeOpen of [false, true]) {
    const create = deferred(), f = fixture({ createWritable: () => create.promise }), a = f.start();
    if (beforeOpen) f.api.invalidateSink(a.token);
    await flush(); create.resolve(new f.Stream(a)); await a.open;
    if (!beforeOpen) f.api.invalidateSink(a.token);
    assert.equal(f.api.bindWrite(a.token, a.sink, a.stream, 'generation-1'), false);
    await a.sink.abort(); f.release(a); assert.equal(f.stop().valid, false);
  }
});
await check('failed outer listener installation restores descriptors and permits a clean reinstall', async () => {
  const reason = new Error('outer listener add'); let captured, originalAdd;
  assert.throws(() => fixture({ installHook(scope) {
    captured = scope; originalAdd = scope.addEventListener; let calls = 0;
    scope.addEventListener = (...args) => { if (++calls === 3) throw reason; return originalAdd(...args); };
  } }), error => error === reason);
  captured.addEventListener = originalAdd;
  const api = installTransferFileSaveDelay(captured); api.stop(); assert.equal(api.snapshot().complete, true);
});
await check('idle stop permits immediate reinstall and old wrappers pass through without new delay', async () => {
  for (const delayMs of [0, 2]) {
    const marker = Promise.resolve('old native'), f = fixture({ delayMs, write: () => marker }), a = await f.open();
    const oldWrite = f.Stream.prototype.write;
    await a.sink.abort(); f.release(a); f.api.stop();
    const fresh = installTransferFileSaveDelay(f.scope, { delayMs });
    const bytes = new Uint8Array(3); assert.equal(Reflect.apply(oldWrite, a.stream, [bytes]), marker);
    assert.equal(a.nativeBytes, bytes); assert.equal(f.timers.size, 0);
    assert.equal(fresh.snapshot().delay.counts.calls, 0); fresh.stop(); assert.equal(fresh.snapshot().complete, true);
    assert.equal(f.api.snapshot().complete, true);
  }
});
await check('unknown native keeps a scalar outer budget and discards the closed delay adapter', async () => {
  const f = fixture({ write: () => ({ unsupported: true }) }), a = await f.open();
  const p = a.sink.write(0, new Uint8Array(3)); p.catch(() => {}); f.fire();
  await assert.rejects(p, TypeError); await a.sink.abort(); f.release(a);
  const state = f.stop(); assert.equal(state.complete, false); assert.equal(state.owners[0].tombstone, true);
  assert.equal(state.pendingDelay, 0); assert.equal(state.public.native.pending, 1);
  assert.equal(state.delay.failures.unsupported, 1);
});
await check('old timer cannot invoke the next generation after explicit retirement', async () => {
  const f = fixture(), a = await f.open(), p = a.sink.write(0, new Uint8Array(3)); p.catch(() => {});
  const oldCallback = f.timers.values().next().value.callback; f.invalidate(a);
  await assert.rejects(p, { name: 'AbortError' }); await a.sink.abort(); f.release(a);
  const b = await f.open(2), q = b.sink.write(0, new Uint8Array(3));
  oldCallback(); assert.equal(a.nativeCalls, 0); assert.equal(b.nativeCalls, 0);
  f.fire(); await q; await b.sink.close(); f.release(b); assert.equal(f.stop().complete, true);
});
await check('timer installation reentry and early fire fail closed through public cleanup', async () => {
  for (const mode of ['inline', 'invalidate', 'throw']) {
    const f = fixture({ timerHook(state, callback) {
      if (mode === 'inline') callback();
      else if (mode === 'invalidate') state.api.invalidateSink(state.records.get(1).token);
      else throw new Error('late timer failure');
    } });
    const a = await f.open(), p = a.sink.write(0, new Uint8Array(3));
    await assert.rejects(p, { name: 'AbortError' }); await a.sink.abort(); f.release(a);
    const state = f.stop(); assert.equal(a.nativeCalls, 0);
    assert.equal(state.complete, mode === 'invalidate');
    if (mode === 'throw') { for (const timer of f.timers.values()) timer.callback(); f.timers.clear(); }
  }
});
await check('clock reentry collision and failed timer clear remain permanently invalid', async () => {
  let nested = null, once = true;
  const f = fixture({ clockHook(state) {
    if (once) { once = false; nested = state.records.get(1).stream.write(new Uint8Array(3)); nested.catch(() => {}); }
  } });
  const a = await f.open(), p = a.sink.write(0, new Uint8Array(3));
  await assert.rejects(p, { name: 'AbortError' }); await assert.rejects(nested, { name: 'AbortError' });
  await a.sink.abort(); f.release(a); assert.equal(f.stop().delay.failures.collision, 1);
  const g = fixture({ clearHook() { throw new Error('clear failed'); } }), b = await g.open();
  const q = b.sink.write(0, new Uint8Array(3)); q.catch(() => {}); g.invalidate(b);
  await assert.rejects(q, { name: 'AbortError' }); await b.sink.abort(); g.release(b);
  const state = g.stop(); assert.equal(state.complete, false); assert.equal(state.owners[0].tombstone, true);
  assert.equal(state.delay.failures.cleanup, 1); assert.equal(state.injectedPayloadBytes, 0);
  for (const timer of g.timers.values()) timer.callback(); g.timers.clear();
});
await check('unknown public collision keeps a scalar owner budget after stop', async () => {
  const f = fixture(), token = f.api.registerSink(identity(1)), first = deferred(), second = deferred(); let count = 0;
  const sink = { write() { return Promise.resolve(); }, close() { return ++count === 1 ? first.promise : second.promise; }, abort() { return Promise.resolve(); } };
  const open = Promise.resolve(sink); assert.equal(f.api.observeOpen(token, () => open), open); await open;
  sink.close(); sink.close(); first.resolve(); await first.promise; await flush(); f.api.releaseSink(token);
  const state = f.stop(); assert.equal(state.complete, false); assert.equal(state.owners[0].tombstone, true);
  assert.equal(state.public.owners[0].retiredUnknown, true); second.resolve(); await second.promise;
});
await check('stop during native pending restores layers but waits actual native/proxy settlement', async () => {
  const d = deferred(), f = fixture({ write: () => d.promise }), a = await f.open();
  const p = a.sink.write(0, new Uint8Array(3)); p.catch(() => {}); f.fire();
  const state = f.stop(); assert.equal(state.complete, false); assert.equal(state.pendingDelay, 1);
  assert.equal(state.restoration.delayLayerRemoved, true); assert.equal(state.injectedPayloadBytes, 0);
  d.resolve(); await assert.rejects(p, { name: 'AbortError' }); await a.sink.abort();
  assert.equal(f.api.snapshot().pendingDelay, 0); assert.equal(f.api.snapshot().complete, false);
});
await check('host remove failure uses outer validity and still attempts every restoration layer', async () => {
  const f = fixture(); f.scope.removeEventListener = () => { throw new Error('host removal'); };
  f.api.stop(); const state = f.api.snapshot();
  assert.equal(state.valid, false); assert.equal(state.complete, false); assert.equal(state.failures.restore, 1);
  assert.equal(state.public.failures.nativeStop, 1);
  // Local synthetic scope only. Restore its descriptors explicitly because the
  // deliberately broken lower host cannot certify its own restoration.
  for (const method of f.originals) Object.defineProperty(method.target, method.name, method.descriptor);
});
await check('1000 complete owners release adapters/bytes/timers and aggregate fixed histograms', async () => {
  const f = fixture();
  for (let i = 1; i <= 1000; i++) {
    const a = await f.open(i), p = a.sink.write(0, new Uint8Array(3)); f.fire(); await p;
    await a.sink.close(); f.release(a);
    const state = f.api.snapshot(); assert.equal(state.owners.length, 0); assert.equal(state.pendingTimers, 0);
    assert.equal(state.injectedPayloadBytes, 0); assert.equal(f.records.size, 0);
  }
  const state = f.stop(); assert.equal(state.complete, true); assert.equal(state.releasedOwners, 1000);
  assert.equal(state.peakOwners, 1); assert.equal(state.delay.timing.elapsed.count, 1000);
  assert.equal(state.delay.timing.elapsed.histogram.length, 13); assert.equal(state.public.native.releasedOwners, 1000);
});
await check('aggregation preserves every native/overshoot bucket across retired owners', async () => {
  let native;
  const f = fixture({ write: () => native.promise });
  const values = [0, 0.5, 1.5, 3, 7, 20, 40, 80, 200, 400, 800, 4000, 6000];
  for (const [index, value] of values.entries()) {
    native = deferred(); const a = await f.open(index + 1), p = a.sink.write(0, new Uint8Array(3));
    f.fire(f.timeMs + 2 + value); f.timeMs += value; native.resolve(); await p;
    await a.sink.close(); f.release(a);
  }
  const state = f.stop(); assert.equal(state.complete, true);
  assert.deepEqual(state.delay.timing.native.histogram, new Array(13).fill(1));
  assert.deepEqual(state.delay.timing.overshoot.histogram, new Array(13).fill(1));
});
await check('aggregate numeric overflow never certifies complete', async () => {
  const native = deferred(), f = fixture({ write: () => native.promise });
  const owners = [await f.open(1), await f.open(2), await f.open(3)];
  const pending = owners.map(owner => owner.sink.write(0, new Uint8Array(3)));
  for (let i = 0; i < 3; i++) f.fire(2);
  f.timeMs = Number.MAX_SAFE_INTEGER / 2 + 2; native.resolve(); await Promise.all(pending);
  for (const owner of owners) { await owner.sink.close(); f.release(owner); }
  const state = f.stop(); assert.equal(state.numericRangeValid, false); assert.equal(state.complete, false);
});

async function processIdentity(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    return { pid, startTicks: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] };
  } catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
}
async function closeFixtureRuntime(context, server, display, displayExit) {
  const closed = await Promise.allSettled([
    Promise.resolve().then(() => context?.close()),
    new Promise((resolve, reject) => {
      if (!server?.listening) resolve();
      else server.close(error => error ? reject(error) : resolve());
    }),
  ]);
  const displayClosed = await Promise.allSettled([
    Promise.resolve().then(() => display.stdin.end()), displayExit,
  ]);
  const names = ['browser', 'http', 'display-eof', 'display-exit'];
  const failures = [...closed, ...displayClosed].flatMap((result, index) => result.status === 'rejected'
    ? [{ operation: names[index], error: String(result.reason) }] : []);
  return { displayExit: displayClosed[1].status === 'fulfilled' ? displayClosed[1].value : null, failures };
}
await check('browser or HTTP close failure still sends display EOF and waits for exact helper', async () => {
  for (const stage of ['browser', 'http']) {
    const actions = [], exit = deferred(); let result;
    const context = { async close() { actions.push('browser'); if (stage === 'browser') throw new Error(stage); } };
    const server = { listening: true, close(callback) { actions.push('http'); callback(stage === 'http' ? new Error(stage) : null); } };
    const display = { stdin: { end() { actions.push('eof'); exit.resolve({ code: 0, signal: null }); } } };
    try { result = await closeFixtureRuntime(context, server, display, exit.promise); } catch { /* Assert every attempted cleanup below. */ }
    assert.deepEqual(actions.slice(0, 2).sort(), ['browser', 'http']); assert.equal(actions[2], 'eof');
    assert.equal(result.displayExit.code, 0); assert.equal(result.failures.length, 1);
  }
});
await check('real GTK two nonzero delays preserve three Promise endpoints and host streaming hash', async () => {
  const bundle = await build({ stdin: { contents: `
    import { installTransferFileSaveDelay } from './scripts/verify/transfer-file-save-delay.mjs';
    import { openFileSave } from './src/lib/transfer/file-save.ts';
    const handles = new WeakMap(), streams = new WeakMap();
    let current = null, api = null;
    const targets = [[window, 'showSaveFilePicker', 'picker'],
      [FileSystemFileHandle.prototype, 'createWritable', 'createWritable'],
      [FileSystemWritableFileStream.prototype, 'write', 'write'],
      [FileSystemWritableFileStream.prototype, 'close', 'close'],
      [FileSystemFileHandle.prototype, 'getFile', 'getFile'],
      [FileSystemWritableFileStream.prototype, 'abort', 'abort']];
    const methods = targets.map(([target, name, operation]) => {
      while (!Object.hasOwn(target, name)) target = Object.getPrototypeOf(target);
      const descriptor = Object.getOwnPropertyDescriptor(target, name);
      const wrapper = function (...args) {
        const record = operation === 'picker' ? current
          : ['createWritable', 'getFile'].includes(operation) ? handles.get(this) : streams.get(this);
        record.calls[operation]++;
        if (operation === 'picker') record.activation = navigator.userActivation.isActive;
        if (operation === 'write') {
          record.nativeInvokedAtMs = performance.now(); record.nativeReceiver = this;
          record.nativeBytes = args[0];
        }
        const promise = Reflect.apply(descriptor.value, this, args);
        if (operation === 'picker') promise.then(handle => { handles.set(handle, record); record.handle = handle; }, () => {});
        if (operation === 'createWritable') {
          record.createPromise = promise;
          promise.then(stream => { streams.set(stream, record); record.stream = stream; }, () => {});
        }
        if (operation === 'write') {
          record.nativePromise = promise;
          promise.then(() => {
            record.nativeSettledAtMs = performance.now(); record.nativeOutcome = 'resolved';
            if (record.cancelAtNativeSettle) { api.invalidateSink(record.token); record.controller.abort(); }
          }, () => { record.nativeSettledAtMs = performance.now(); record.nativeOutcome = 'rejected'; });
        }
        return promise;
      };
      Object.defineProperty(target, name, { ...descriptor, value: wrapper });
      return { target, name, descriptor, wrapper };
    });
    window.runSave = async ({ delayMs, sequence, cancelAtNativeSettle }) => {
      const record = { calls: Object.fromEntries(['picker', 'createWritable', 'write', 'close', 'getFile', 'abort'].map(key => [key, 0])),
        cancelAtNativeSettle, controller: new AbortController(), sink: null, stream: null,
        nativeInvokedAtMs: null, nativeSettledAtMs: null, proxySettledAtMs: null, publicSettledAtMs: null };
      current = record;
      api = installTransferFileSaveDelay(window, { delayMs });
      const identity = { realmId: 'gtk', memberId: 'self', peerId: 'peer', transferId: 'transfer-' + sequence,
        sourceId: null, sinkId: 'sink-' + sequence, generation: 'generation-' + sequence };
      record.token = api.registerSink(identity);
      let originalOpen, originalPublic, sinkWriteDescriptor, streamWrite;
      const open = api.observeOpen(record.token, () => {
        originalOpen = openFileSave('s130-fixture.bin', 7, record.controller.signal);
        originalOpen.then(sink => {
          record.sink = sink; sinkWriteDescriptor = Object.getOwnPropertyDescriptor(sink, 'write');
          Object.defineProperty(sink, 'write', { ...sinkWriteDescriptor, value: function (...args) {
            originalPublic = Reflect.apply(sinkWriteDescriptor.value, this, args); return originalPublic;
          } });
        }, () => {});
        return originalOpen;
      });
      let exact = open === originalOpen, rejection = null, waiting = null;
      try {
        const sink = await open;
        exact &&= sink === record.sink && streams.get(record.stream) === record && handles.get(record.handle) === record;
        exact &&= api.bindWrite(record.token, sink, record.stream, identity.generation);
        streamWrite = record.stream.write;
        Object.defineProperty(record.stream, 'write', { configurable: true, value: function (...args) {
          const proxy = Reflect.apply(streamWrite, this, args); record.proxy = proxy;
          proxy.then(() => { record.proxySettledAtMs = performance.now(); record.proxyOutcome = 'resolved'; },
            () => { record.proxySettledAtMs = performance.now(); record.proxyOutcome = 'rejected'; });
          return proxy;
        } });
        record.publicInvokedAtMs = performance.now();
        const product = sink.write(0, new Uint8Array([3, 1, 4, 1, 5, 9, 2]));
        exact &&= product === originalPublic && product !== record.proxy;
        waiting = api.snapshot();
        product.then(() => { record.publicSettledAtMs = performance.now(); record.publicOutcome = 'resolved'; },
          () => { record.publicSettledAtMs = performance.now(); record.publicOutcome = 'rejected'; });
        await product; await sink.close();
      } catch (error) {
        rejection = error.name;
        if (record.sink) { api.invalidateSink(record.token); await record.sink.abort(); }
      }
      exact &&= record.proxy !== record.nativePromise && originalPublic !== record.nativePromise;
      exact &&= record.nativeReceiver === record.stream && record.nativeBytes?.byteLength === 7;
      const product = record.sink ? { state: record.sink.state, committed: record.sink.committed, writtenBytes: record.sink.writtenBytes } : null;
      if (streamWrite) delete record.stream.write;
      api.releaseSink(record.token); api.stop();
      const state = api.snapshot();
      const restored = methods.every(method => method.target[method.name] === method.wrapper);
      window.result = { delayMs, cancelAtNativeSettle, exact, activation: record.activation, rejection, product,
        waiting, state, restored, calls: record.calls, nativeOutcome: record.nativeOutcome,
        proxyOutcome: record.proxyOutcome, publicOutcome: record.publicOutcome,
        endpoints: Object.fromEntries(['publicInvokedAtMs', 'nativeInvokedAtMs', 'nativeSettledAtMs', 'proxySettledAtMs', 'publicSettledAtMs'].map(key => [key, record[key]])) };
      current = null; api = null;
    };
    document.querySelector('button').onclick = () => {
      window.result = null;
      void window.runSave(window.config).catch(error => { window.result = { fatal: String(error.stack) }; });
    };
    window.finishSave = () => {
      methods.forEach(method => Object.defineProperty(method.target, method.name, method.descriptor));
      return methods.every(method => method.target[method.name] === method.descriptor.value);
    };
    window.verifyPagehide = () => {
      const installed = installTransferFileSaveDelay(window);
      window.dispatchEvent(new PageTransitionEvent('pagehide'));
      return { state: installed.snapshot(), restored: methods.every(method => method.target[method.name] === method.wrapper) };
    };
    window.ready = true;
  `, resolveDir: process.cwd(), sourcefile: 's130-gtk.mjs' }, bundle: true, write: false, platform: 'browser', format: 'iife' });
  await writeFile(path.join(out, 'fixture.js'), bundle.outputFiles[0].text);
  await mkdir(path.resolve('output/transfer-rooms', `run-${process.pid}`), { recursive: true });
  const display = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
  report.resources.displayProcess = await processIdentity(display.pid);
  let displayLog = '', displayErrors = '', isolation, context, browserRoot, server;
  display.stderr.on('data', chunk => { displayErrors += chunk; });
  const displayReady = new Promise((resolve, reject) => {
    display.stdout.on('data', chunk => {
      displayLog += chunk;
      if (displayLog.includes('\n')) { try { resolve(JSON.parse(displayLog.split('\n')[0])); } catch (error) { reject(error); } }
    });
    display.once('error', reject);
    display.once('exit', code => reject(new Error(`Display exited before ready ${code} ${displayErrors}`)));
  });
  const displayExit = new Promise((resolve, reject) => {
    display.once('error', reject); display.once('exit', (code, signal) => resolve({ code, signal }));
  });
  try {
    isolation = await displayReady; report.resources.isolation = isolation;
    server = createServer((request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Content-Type', request.url === '/fixture.js' ? 'text/javascript' : 'text/html');
      response.end(request.url === '/fixture.js' ? bundle.outputFiles[0].text
        : '<!doctype html><title>S130 save delay</title><button>Save delayed fixture</button><script src="/fixture.js"></script>');
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    report.resources.port = server.address().port;
    const profile = path.join(isolation.root, 'profile'); report.resources.profile = profile;
    context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: false,
      env: { ...process.env, DISPLAY: isolation.display, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/s130-owned-no-bus', GTK_USE_PORTAL: '0' },
      args: ['--no-sandbox', '--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--window-size=1280,900'] });
    for (const entry of await readdir('/proc')) if (/^\d+$/.test(entry)) {
      try {
        const command = (await readFile(`/proc/${entry}/cmdline`, 'utf8')).split('\0');
        if (command.includes(`--user-data-dir=${profile}`) && !command.some(arg => arg.startsWith('--type='))) browserRoot = await processIdentity(Number(entry));
      } catch (error) { if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error; }
    }
    assert.ok(browserRoot); report.resources.browserRoot = browserRoot; report.browserVersion = context.browser()?.version();
    const page = await context.newPage(); page.setDefaultTimeout(20000);
    const unhandled = []; page.on('pageerror', error => unhandled.push(String(error)));
    await page.goto(`http://127.0.0.1:${server.address().port}/`); await page.waitForFunction(() => window.ready);
    report.browser = [];
    for (const [index, config] of [{ delayMs: 2, cancelAtNativeSettle: false },
      { delayMs: 5, cancelAtNativeSettle: false }, { delayMs: 5, cancelAtNativeSettle: true }].entries()) {
      const target = path.join(isolation.root, `save-${index}.bin`);
      await page.evaluate(value => { window.config = value; }, { ...config, sequence: index + 1 });
      await page.getByRole('button', { name: 'Save delayed fixture' }).click();
      const dialog = await promisify(execFile)('python3', ['scripts/verify/x11-file-dialog.py', '--run-pid', String(process.pid),
        '--display', isolation.display, '--action', 'save', '--path', target,
        '--screenshot', path.join(isolation.root, `save-${index}-picker.png`)], { timeout: 30000 });
      await writeFile(path.join(out, `dialog-${index}.log`), dialog.stdout + dialog.stderr);
      await page.waitForFunction(() => window.result !== null);
      const result = await page.evaluate(() => window.result); report.browser.push(result);
      assert.equal(result.exact, true, JSON.stringify(result)); assert.equal(result.activation, true);
      assert.equal(result.state.complete, true); assert.equal(result.restored, true);
      assert.equal(result.waiting.public.native.operations.write.native.started, 0);
      assert.equal(result.waiting.pendingDelay, 1); assert.equal(result.waiting.pendingTimers, 1);
      assert.equal(result.waiting.injectedPayloadBytes, 7);
      assert.equal(result.state.delay.timing.planned.sumMs, config.delayMs);
      assert.ok(result.state.delay.timing.elapsed.minMs >= config.delayMs);
      assert.equal(result.state.public.native.operations.write.native.resolved, 1);
      const times = result.endpoints;
      assert.ok(times.nativeInvokedAtMs >= times.publicInvokedAtMs + config.delayMs);
      assert.ok(times.nativeSettledAtMs >= times.nativeInvokedAtMs);
      assert.ok(times.proxySettledAtMs >= times.nativeSettledAtMs); assert.ok(times.publicSettledAtMs >= times.proxySettledAtMs);
      assert.equal(result.nativeOutcome, 'resolved');
      assert.equal(result.proxyOutcome, config.cancelAtNativeSettle ? 'rejected' : 'resolved');
      assert.equal(result.publicOutcome, config.cancelAtNativeSettle ? 'rejected' : 'resolved');
      assert.equal(result.rejection, config.cancelAtNativeSettle ? 'AbortError' : null);
      assert.equal(result.calls.abort, config.cancelAtNativeSettle ? 1 : 0);
      if (!config.cancelAtNativeSettle) {
        const hash = createHash('sha256'); let sizeBytes = 0;
        for await (const bytes of createReadStream(target, { highWaterMark: 4096 })) { hash.update(bytes); sizeBytes += bytes.length; }
        result.disk = { sizeBytes, sha256: hash.digest('hex') };
        assert.equal(sizeBytes, 7); assert.equal(result.disk.sha256, createHash('sha256').update(Buffer.from([3, 1, 4, 1, 5, 9, 2])).digest('hex'));
        assert.equal(result.product.state, 'saved'); assert.equal(result.product.committed, true);
      } else { assert.equal(result.product.writtenBytes, 0); assert.equal(result.state.public.operations.write.rejected, 1); }
    }
    report.pagehide = await page.evaluate(() => window.verifyPagehide());
    assert.equal(report.pagehide.state.complete, true); assert.equal(report.pagehide.restored, true);
    report.rawMethodsRestored = await page.evaluate(() => window.finishSave()); report.unhandled = unhandled;
    assert.equal(report.rawMethodsRestored, true); assert.deepEqual(unhandled, []);
  } finally {
    const cleanup = await closeFixtureRuntime(context, server, display, displayExit);
    report.resources.displayExit = cleanup.displayExit; report.resources.cleanupFailures = cleanup.failures;
    report.resources.displayLog = displayLog; report.resources.displayErrors = displayErrors;
    if (isolation) report.resources.isolationClosed = JSON.parse(await readFile(path.join(isolation.root, 'isolation-closed.json'), 'utf8'));
    const remaining = browserRoot && await processIdentity(browserRoot.pid);
    report.resources.browserRootExited = !remaining || remaining.startTicks !== browserRoot.startTicks;
    report.resources.httpClosed = !server?.listening;
    if (report.resources.profile && report.resources.browserRootExited) {
      await rm(report.resources.profile, { recursive: true, force: true }); report.resources.profileRemoved = true;
    }
    await writeFile(path.join(out, 'resources.json'), `${JSON.stringify(report.resources, null, 2)}\n`);
    assert.deepEqual(report.resources.cleanupFailures, []);
    assert.equal(report.resources.displayExit.code, 0); assert.equal(report.resources.browserRootExited, true); assert.equal(report.resources.httpClosed, true);
  }
});

await writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(out, 'report.json') }));
if (!report.passed) process.exitCode = 1;
