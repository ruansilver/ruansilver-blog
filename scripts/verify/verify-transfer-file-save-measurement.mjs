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
import { installTransferFileSaveMeasurement } from './transfer-file-save-measurement.mjs';

const out = path.resolve('output/transfer-file-save-measurement', `run-${process.pid}-${crypto.randomUUID()}`);
await mkdir(out, { recursive: true });
const built = await build({ entryPoints: ['src/lib/transfer/file-save.ts'], bundle: true, write: false, platform: 'node', format: 'esm' });
await writeFile(path.join(out, 'file-save.mjs'), built.outputFiles[0].text);
const { openFileSave } = await import(pathToFileURL(path.join(out, 'file-save.mjs')));
const report = { step: 'S127', passed: true, checks: [], resources: {}, scope: 'Isolated FileSave whole public Promise/native boundaries, no production authority or business continuation/delay/room/TTL/full Chrome tree' };
const identity = (i = 1) => ({ realmId: 'fixture', memberId: 'self', peerId: 'peer', transferId: `transfer-${i}`, sourceId: null, sinkId: `sink-${i}` });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
async function check(name, call) {
  try { await call(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
function fixture(custom = {}, now = () => 10, PromiseClass = Promise) {
  const events = new EventTarget(), publicCalls = {}, nativeCalls = {}; let f;
  class Stream {
    write(...args) { nativeCalls.write = { receiver: this, args }; return custom.write ? Reflect.apply(custom.write, this, args) : Promise.resolve(); }
    close(...args) { return custom.close ? Reflect.apply(custom.close, this, args) : Promise.resolve(); }
    abort(...args) { return custom.abort ? Reflect.apply(custom.abort, this, args) : Promise.resolve(); }
  }
  class Handle {
    createWritable(...args) { return custom.createWritable ? Reflect.apply(custom.createWritable, this, args) : Promise.resolve(new Stream()); }
    getFile(...args) { return custom.getFile ? Reflect.apply(custom.getFile, this, args) : Promise.resolve({ size: f.size }); }
  }
  const scope = { Promise: PromiseClass, Uint8Array, FileSystemFileHandle: Handle, FileSystemWritableFileStream: Stream,
    performance: { now }, isSecureContext: true,
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    setTimeout() { throw new Error('Unexpected timer'); },
    showSaveFilePicker(...args) { return custom.picker ? Reflect.apply(custom.picker, this, args) : Promise.resolve(new Handle()); } };
  const nativeOriginals = [[scope, 'showSaveFilePicker'], [Handle.prototype, 'createWritable'], [Handle.prototype, 'getFile'],
    ...['write', 'close', 'abort'].map((key) => [Stream.prototype, key])].map(([target, key]) => [target, key, Object.getOwnPropertyDescriptor(target, key)]);
  custom.installHook?.(scope);
  const api = installTransferFileSaveMeasurement(scope);
  f = { api, scope, events, Stream, Handle, size: 1, publicCalls, nativeCalls, originals: null, nativeOriginals,
    start(i = 1, size = 1, controller = new AbortController()) {
      globalThis.window = scope; f.size = size;
      const token = api.registerSink(identity(i)); assert.ok(token);
      let original;
      const promise = api.observeOpen(token, () => {
        original = openFileSave('fixture.bin', size, controller.signal);
        original.then((sink) => {
          f.originals = ['write', 'close', 'abort'].map((name) => {
            const descriptor = Object.getOwnPropertyDescriptor(sink, name);
            const capture = function (...args) {
              const result = Reflect.apply(descriptor.value, this, args); publicCalls[name] = { receiver: this, args, promise: result }; return result;
            };
            Object.defineProperty(sink, name, { ...descriptor, value: capture });
            return { name, descriptor: { ...descriptor, value: capture } };
          });
        }, () => {}); return original;
      });
      assert.equal(promise, original); return { token, promise, controller };
    },
    async open(i = 1, size = 1) { const started = f.start(i, size); const sink = await started.promise; return { ...started, sink }; },
    release(token, sink) {
      assert.equal(api.releaseSink(token), true);
      if (sink) for (const m of f.originals) assert.deepEqual(Object.getOwnPropertyDescriptor(sink, m.name), m.descriptor);
    },
    stop() { api.stop(); for (const [target, key, descriptor] of nativeOriginals) assert.deepEqual(Object.getOwnPropertyDescriptor(target, key), descriptor); return api.snapshot(); } };
  return f;
}
await check('actual FileSave original open/sink/public Promise, receiver/args and full successful close', async () => {
  const f = fixture(), { token, sink } = await f.open(1, 3); const bytes = new Uint8Array([1, 2, 3]);
  const write = sink.write(0, bytes); assert.equal(write, f.publicCalls.write.promise);
  assert.equal(f.publicCalls.write.receiver, sink); assert.equal(f.publicCalls.write.args[1], bytes);
  assert.notEqual(f.nativeCalls.write.args[0], bytes); assert.deepEqual(f.nativeCalls.write.args[0], bytes);
  await write; const close = sink.close(); assert.equal(close, f.publicCalls.close.promise); assert.equal(sink.close(), close);
  assert.deepEqual(await close, { sizeBytes: 3 }); assert.equal(sink.close(), close);
  assert.equal(sink.state, 'saved'); assert.equal(sink.committed, true); assert.equal(sink.writtenBytes, 3);
  f.release(token, sink); const s = f.stop(); assert.equal(s.complete, true);
  assert.equal(s.operations.close.invocations, 3); assert.equal(s.operations.close.uniquePromises, 1); assert.equal(s.operations.close.repeatedPromises, 2);
  assert.equal(s.operations.open.uniquePromises, 1); assert.equal(s.native.operations.getFile.native.resolved, 1);
});
await check('public repeated abort and saved abort fresh Promises are legitimate', async () => {
  const d = deferred(), f = fixture({ abort: () => d.promise }), { token, sink } = await f.open();
  const p = sink.abort(); assert.equal(p, f.publicCalls.abort.promise); assert.equal(sink.abort(), p);
  await flush(); assert.equal(f.api.snapshot().operations.abort.uniquePromises, 1);
  d.resolve(); await p; assert.equal(sink.abort(), p); f.release(token, sink); const s = f.stop();
  assert.equal(s.complete, true); assert.equal(s.operations.abort.repeatedPromises, 2);
  const g = fixture(), b = await g.open(2, 0); await b.sink.close();
  const a = b.sink.abort(); await a; const c = b.sink.abort(); assert.notEqual(a, c); await c;
  g.release(b.token, b.sink); assert.equal(g.stop().operations.abort.uniquePromises, 2);
});
await check('native write resolves before cancellation but whole public write rejects', async () => {
  const d = deferred(), f = fixture({ write: () => d.promise }), { token, sink, controller } = await f.open();
  d.promise.then(() => controller.abort()); const p = sink.write(0, new Uint8Array(1));
  d.resolve(); await assert.rejects(p, { name: 'AbortError' }); await sink.abort();
  const s = f.api.snapshot(); assert.equal(s.native.operations.write.native.resolved, 1);
  assert.equal(s.operations.write.rejected, 1); assert.equal(sink.writtenBytes, 0); assert.equal(s.operations.abort.uniquePromises, 1);
  f.release(token, sink); assert.equal(f.stop().complete, true);
});
await check('native close commits while getFile rejects or size-check fails', async () => {
  for (const mode of ['get-file', 'size-check']) {
    const reason = new Error(mode), f = fixture({ getFile: () => mode === 'get-file' ? Promise.reject(reason) : Promise.resolve({ size: 2 }) });
    const { token, sink } = await f.open(); await sink.write(0, new Uint8Array(1));
    const p = sink.close(); assert.equal(p, sink.close()); await assert.rejects(p, mode === 'get-file' ? (error) => error === reason : { name: 'DataError' });
    assert.equal(sink.committed, true); assert.equal(sink.state, 'failed'); assert.equal(sink.failureStage, mode);
    assert.equal(sink.close(), p); await sink.abort();
    const s = f.api.snapshot(); assert.equal(s.native.operations.close.native.resolved, 1); assert.equal(s.operations.close.rejected, 1);
    f.release(token, sink); assert.equal(f.stop().complete, true);
  }
});
await check('all actual API rejection paths including failed cleanup preserve product rejection', async () => {
  for (const stage of ['picker', 'createWritable', 'write', 'close', 'getFile', 'abort']) {
    const reason = new Error(stage), f = fixture({ [stage]: () => Promise.reject(reason) });
    const a = f.start(1, stage === 'close' || stage === 'getFile' ? 0 : 1); let sink;
    if (['picker', 'createWritable'].includes(stage)) await assert.rejects(a.promise, (error) => error === reason);
    else {
      sink = await a.promise;
      const p = stage === 'write' ? sink.write(0, new Uint8Array(1)) : stage === 'abort' ? sink.abort() : sink.close();
      await assert.rejects(p, (error) => error === reason); await sink.abort().catch(() => {});
    }
    f.release(a.token, sink); const s = f.stop(); assert.equal(s.complete, true); assert.equal(s.native.operations[stage].native.rejected, 1);
  }
});
await check('late picker cancelled before createWritable, and late createWritable waits internal abort', async () => {
  const picker = deferred(), f = fixture({ picker: () => picker.promise }), a = f.start(); a.controller.abort();
  picker.resolve(new f.Handle()); await assert.rejects(a.promise, { name: 'AbortError' });
  f.release(a.token); const s = f.stop(); assert.equal(s.complete, true); assert.equal(s.native.operations.createWritable.native.started, 0);
  for (const rejects of [false, true]) {
    const writable = deferred(), cleanup = deferred(), g = fixture({ createWritable: () => writable.promise, abort: () => cleanup.promise });
    const b = g.start(); await flush(); b.controller.abort(); writable.resolve(new g.Stream()); await flush();
    const mid = g.api.snapshot(); assert.equal(mid.pending, 1); assert.equal(mid.native.pending, 1);
    assert.equal(mid.operations.abort.invocations, 0); assert.equal(mid.native.operations.abort.native.started, 1);
    if (rejects) cleanup.reject(new Error('cleanup')); else cleanup.resolve();
    await assert.rejects(b.promise, { name: rejects ? 'AggregateError' : 'AbortError' });
    g.release(b.token); assert.equal(g.stop().complete, true);
  }
});
await check('signal closure abort has native observation but no invented public abort exposure', async () => {
  const cleanup = deferred(), f = fixture({ abort: () => cleanup.promise }), a = await f.open(); a.controller.abort(); await flush();
  const s = f.api.snapshot(); assert.equal(s.operations.abort.invocations, 0); assert.equal(s.native.operations.abort.native.started, 1);
  cleanup.resolve(); await flush(); await a.sink.abort(); f.release(a.token, a.sink); assert.equal(f.stop().complete, true);
});
await check('late write/close/getFile settlement and native abort rejection remain whole product failures', async () => {
  for (const stage of ['write', 'close', 'getFile']) for (const rejects of [false, true]) {
    const d = deferred(), reason = new Error('late native'), cleanupReason = new Error('cleanup rejection');
    const f = fixture({ [stage]: () => d.promise, abort: () => Promise.reject(cleanupReason) });
    const a = await f.open(1, stage === 'write' ? 1 : 0);
    const p = stage === 'write' ? a.sink.write(0, new Uint8Array(1)) : a.sink.close();
    assert.equal(p, f.publicCalls[stage === 'write' ? 'write' : 'close'].promise); await flush(); a.controller.abort();
    const cleanup = a.sink.abort(); cleanup.catch(() => {}); assert.equal(a.sink.abort(), cleanup);
    assert.equal(f.api.snapshot().pending, 2);
    if (rejects) d.reject(reason); else d.resolve(stage === 'getFile' ? { size: 0 } : undefined);
    await assert.rejects(p); await cleanup.catch(() => {}); await flush();
    const s = f.api.snapshot(); assert.equal(s.operations[stage === 'write' ? 'write' : 'close'].rejected, 1);
    assert.equal(s.native.operations[stage].native[rejects ? 'rejected' : 'resolved'], 1);
    if (stage === 'write' || (stage === 'close' && rejects)) assert.equal(s.native.operations.abort.native.rejected, 1);
    f.release(a.token, a.sink); assert.equal(f.stop().complete, true);
  }
});
await check('pending public open keeps all nine retired slots and late cleanup native ownership', async () => {
  const writable = deferred(), cleanup = deferred(), f = fixture({ createWritable: () => writable.promise, abort: () => cleanup.promise });
  const a = f.start(); await flush(); a.controller.abort();
  const tokens = Array.from({ length: 8 }, (_, i) => f.api.registerSink(identity(i + 2))); assert.ok(tokens.every(Boolean));
  f.api.releaseSink(a.token); assert.equal(f.api.registerSink(identity(10)), null);
  writable.resolve(new f.Stream()); await flush(); assert.equal(f.api.snapshot().native.operations.abort.native.started, 1);
  assert.equal(f.api.registerSink(identity(10)), null); cleanup.resolve(); await assert.rejects(a.promise, { name: 'AbortError' }); await flush();
  const replacement = f.api.registerSink(identity(10)); assert.ok(replacement);
  for (const token of [...tokens, replacement]) f.api.releaseSink(token);
  const s = f.stop(); assert.equal(s.failures.prematureRelease, 1); assert.equal(s.native.failures.prematureRelease, 0);
  assert.equal(s.valid, false); assert.equal(s.releasedOwners, 10); assert.equal(s.owners.length, 0);
});
await check('native idle cannot release a pending whole close/getFile chain', async () => {
  const file = deferred(), f = fixture({ getFile: () => file.promise }), a = await f.open(1, 0);
  const p = a.sink.close(); await flush(); assert.equal(f.api.snapshot().operations.close.settled, 0);
  assert.equal(f.api.snapshot().native.operations.close.native.resolved, 1);
  f.api.releaseSink(a.token); assert.equal(f.api.snapshot().owners.length, 1);
  file.resolve({ size: 0 }); await p; const s = f.stop(); assert.equal(s.complete, false); assert.equal(s.failures.prematureRelease, 1);
});
function fakeSink(promise = Promise.resolve()) { return { write() { return promise; }, close() { return promise; }, abort() { return promise; } }; }
await check('sentinel synchronous original stack/args/receiver and all throw values', async () => {
  for (const reason of [undefined, null, Symbol('throw'), {}]) {
    const f = fixture(), token = f.api.registerSink(identity()); let inStack = true;
    let caught = false; try { f.api.observeOpen(token, () => { assert.equal(inStack, true); throw reason; }); } catch (error) { caught = true; assert.ok(Object.is(error, reason)); }
    assert.equal(caught, true); inStack = false; f.api.releaseSink(token); const s = f.stop(); assert.equal(s.operations.open.threw, 1); assert.equal(s.complete, true);
  }
  const f = fixture(), t = f.api.registerSink(identity()), marker = {}, p = Promise.resolve(); let sink;
  sink = { write(...args) { assert.equal(this, marker); assert.deepEqual(args, [4, marker]); throw marker; }, close() { return p; }, abort() { return p; } };
  const open = Promise.resolve(sink); assert.equal(f.api.observeOpen(t, () => open), open); assert.equal(await open, sink);
  assert.throws(() => sink.write.call(marker, 4, marker), (e) => e === marker); f.api.releaseSink(t); assert.equal(f.stop().operations.write.threw, 1);
});
await check('collision has one reaction, legal same Promise repeats dedup before collision', async () => {
  let reactions = 0; class P extends Promise { then(...args) { reactions++; return super.then(...args); } }
  const f = fixture({}, () => 1, P), t = f.api.registerSink(identity()), d = deferred(), sink = fakeSink(d.promise);
  const open = Promise.resolve(sink); f.api.observeOpen(t, () => open); await open; const initial = reactions;
  for (let i = 0; i < 1000; i++) assert.equal(sink.close(), d.promise);
  assert.equal(reactions - initial, 1); d.resolve(); await d.promise; await flush();
  f.api.releaseSink(t); assert.equal(f.stop().complete, true);
  const g = fixture({}, () => 1, P), u = g.api.registerSink(identity()), pending = deferred(); let resolve;
  const other = new Promise((yes) => { resolve = yes; }); let call = 0;
  const b = { ...fakeSink(), close() { return ++call === 1 ? pending.promise : other; } };
  const op = Promise.resolve(b); g.api.observeOpen(u, () => op); await op; const before = reactions;
  b.close(); for (let i = 0; i < 1000; i++) b.close(); assert.equal(reactions - before, 1);
  pending.resolve(); await pending.promise; await flush(); g.api.releaseSink(u);
  assert.equal(g.api.snapshot().owners[0].unknownLifetime, true);
  const tokens = Array.from({ length: 8 }, (_, i) => g.api.registerSink(identity(i + 2))); assert.ok(tokens.every(Boolean));
  assert.equal(g.api.registerSink(identity(11)), null);
  for (const token of tokens) g.api.releaseSink(token);
  const s = g.stop(); assert.equal(s.owners[0].retiredUnknown, true); assert.equal(s.owners[0].sinkBound, false);
  assert.equal(s.complete, false); assert.equal(s.operations.close.collisions, 1000); resolve(); await other;
});
await check('synchronous same-Promise reentry is one observation; distinct reentrant Promise poisons its slot', async () => {
  for (const distinct of [false, true]) {
    const f = fixture(), t = f.api.registerSink(identity()), first = deferred(), second = deferred(); let depth = 0, nested;
    const sink = { ...fakeSink(), close() { if (!depth++) { nested = sink.close(); return distinct ? second.promise : first.promise; } return first.promise; } };
    const open = Promise.resolve(sink); f.api.observeOpen(t, () => open); await open;
    assert.equal(sink.close(), distinct ? second.promise : first.promise); assert.equal(nested, first.promise);
    first.resolve(); await first.promise; await flush(); f.api.releaseSink(t);
    const state = f.api.snapshot();
    assert.equal(state.operations.close.uniquePromises, 1); assert.equal(state.operations.close.invocations, 2);
    assert.equal(state.operations.close.repeatedPromises, distinct ? 0 : 1); assert.equal(state.operations.close.collisions, distinct ? 1 : 0);
    assert.equal(f.stop().complete, !distinct); second.resolve(); await second.promise;
  }
});
await check('wrong identity/token/sink reuse and unsupported results permanently invalidate', async () => {
  const f = fixture(); assert.equal(f.api.registerSink({ ...identity(), sourceId: 'other' }), null);
  assert.equal(f.api.observeOpen({}, () => 42), 42); assert.equal(f.api.releaseSink({}), false);
  const a = f.api.registerSink(identity()), b = f.api.registerSink(identity(2)), sink = fakeSink();
  const p = Promise.resolve(sink); f.api.observeOpen(a, () => p); await p;
  const q = Promise.resolve(sink); f.api.observeOpen(b, () => q); await q;
  f.api.releaseSink(a); f.api.releaseSink(b); assert.equal(f.stop().failures.binding, 1);
  const g = fixture(), t = g.api.registerSink(identity()); const unbranded = { then() { throw new Error('No assimilation'); } };
  assert.equal(g.api.observeOpen(t, () => unbranded), unbranded); g.api.releaseSink(t); const s = g.stop(); assert.equal(s.pending, 1); assert.equal(s.complete, false);
});
await check('partial bind rollback and external descriptor replacement are preserved', async () => {
  const f = fixture(), t = f.api.registerSink(identity()), base = fakeSink(); const original = base.write;
  const sink = new Proxy(base, { defineProperty(target, key, descriptor) { if (key === 'close' && descriptor.value !== base.close) throw new Error('blocked'); return Reflect.defineProperty(target, key, descriptor); } });
  const p = Promise.resolve(sink); f.api.observeOpen(t, () => p); await p; assert.equal(base.write, original);
  f.api.releaseSink(t); assert.equal(f.stop().failures.binding, 1);
  const g = fixture(), a = await g.open(1, 0); await a.sink.close(); const replacement = () => Promise.resolve();
  a.sink.write = replacement; g.api.releaseSink(a.token); assert.equal(a.sink.write, replacement); assert.equal(g.stop().failures.restore, 1);
});
await check('pagehide before late open restores native methods, never binds late sink or certifies complete', async () => {
  const d = deferred(), f = fixture(), t = f.api.registerSink(identity()), sink = fakeSink(), original = sink.close;
  f.api.observeOpen(t, () => d.promise); f.events.dispatchEvent(new Event('pagehide')); d.resolve(sink); await d.promise; await flush();
  assert.equal(sink.close, original); const s = f.stop(); assert.equal(s.pending, 0); assert.equal(s.complete, false); assert.equal(s.failures.detachedPending, 1);
});
await check('listener removal throws invalidate but do not interrupt remaining restoration; failed lower cleanup never completes', async () => {
  const f = fixture(), a = await f.open(1, 0); await a.sink.close(); f.release(a.token, a.sink);
  const original = f.scope.removeEventListener; let calls = 0;
  f.scope.removeEventListener = (...args) => { if (++calls === 1) throw new Error('first removal failed'); return original(...args); };
  const s = f.stop(); assert.equal(s.complete, false); assert.equal(s.failures.restore, 1); assert.equal(s.failures.nativeStop, 0);
  assert.equal(s.native.complete, true); f.scope.removeEventListener = original;
  const g = fixture(), b = await g.open(1, 0); await b.sink.close(); g.release(b.token, b.sink);
  const remove = g.scope.removeEventListener; g.scope.removeEventListener = () => { throw new Error('host removal always fails'); };
  g.api.stop(); const failed = g.api.snapshot(); assert.equal(failed.complete, false); assert.equal(failed.failures.nativeStop, 1);
  // Failure cannot claim restoration. Fixture teardown restores its own host API
  // and original descriptors explicitly; this is not adapter success.
  g.scope.removeEventListener = remove;
  for (const [target, key, descriptor] of g.nativeOriginals) Object.defineProperty(target, key, descriptor);
  delete g.scope[Symbol.for('ruansilver.verify.save-measurement')];
});
await check('second listener installation failure rolls back both layers without changing original error', async () => {
  const reason = new Error('second add failed'); let scope, originalPicker;
  assert.throws(() => fixture({ installHook(value) {
    scope = value; originalPicker = value.showSaveFilePicker; const add = value.addEventListener; let calls = 0;
    value.addEventListener = (...args) => { if (++calls === 2) throw reason; return add(...args); };
  } }), error => error === reason);
  assert.equal(scope.showSaveFilePicker, originalPicker); assert.equal(scope[Symbol.for('ruansilver.verify.save-measurement')], undefined);
});
await check('every public method preserves synchronous throw sentinels and invocation arguments', async () => {
  for (const name of ['write', 'close', 'abort']) for (const reason of [undefined, null, Symbol('throw'), {}]) {
    const f = fixture(), t = f.api.registerSink(identity()), receiver = {}, bytes = new Uint8Array(1);
    const args = name === 'write' ? [0, bytes] : [receiver];
    const sink = { ...fakeSink(), [name](...actual) { assert.equal(this, receiver); assert.deepEqual(actual, args); throw reason; } };
    const open = Promise.resolve(sink); f.api.observeOpen(t, () => open); await open;
    let caught = false; try { Reflect.apply(sink[name], receiver, args); } catch (error) { caught = true; assert.ok(Object.is(error, reason)); }
    assert.equal(caught, true); f.api.releaseSink(t); const s = f.stop(); assert.equal(s.operations[name].threw, 1); assert.equal(s.complete, true);
  }
});
await check('all 13 timing buckets and numeric overflow/clock failure are invalidated', async () => {
  let now = 0; const f = fixture({}, () => now);
  for (const duration of [0, 0.5, 1.5, 3, 8, 20, 40, 80, 200, 400, 800, 2000, 6000]) {
    const t = f.api.registerSink(identity(duration * 10)), d = deferred(); const p = f.api.observeOpen(t, () => d.promise);
    now += duration; d.reject(new Error('bucket')); await assert.rejects(p); f.api.releaseSink(t);
  }
  const s = f.stop(); assert.deepEqual(s.operations.open.timing.histogram, Array(13).fill(1)); assert.equal(s.complete, true);
  let clock = 0; const g = fixture({}, () => clock);
  for (let i = 0; i < 3; i++) { clock = 0; const t = g.api.registerSink(identity(i)), d = deferred(); const p = g.api.observeOpen(t, () => d.promise); clock = Number.MAX_SAFE_INTEGER / 2; d.reject(); await assert.rejects(p); g.api.releaseSink(t); }
  assert.equal(g.stop().numericRangeValid, false);
  const h = fixture({}, () => NaN), t = h.api.registerSink(identity()); const p = Promise.reject(new Error()); h.api.observeOpen(t, () => p); await assert.rejects(p); h.api.releaseSink(t); assert.equal(h.stop().valid, false);
});
await check('10000 actual FileSave owner cycles clear full adapters/strong sinks, no retained payload/history', async () => {
  const f = fixture();
  for (let i = 0; i < 10000; i++) { const a = await f.open(i, 0); await a.sink.close(); f.release(a.token, a.sink); }
  const s = f.stop(); assert.equal(s.complete, true); assert.equal(s.releasedOwners, 10000); assert.equal(s.peakOwners, 1);
  assert.equal(s.owners.length, 0); assert.equal(s.native.owners.length, 0); assert.equal(s.operations.close.uniquePromises, 10000); assert.equal(s.capacity.retainedPayloadBytes, 0);
});

async function processIdentity(pid) {
  try { const stat = await readFile(`/proc/${pid}/stat`, 'utf8'); return { pid, startTicks: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] }; }
  catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
}
await check('real GTK production FileSave whole Promise, original activation and native/product endpoint counterexamples', async () => {
  const bundle = await build({ stdin: { contents: `import { installTransferFileSaveMeasurement } from './scripts/verify/transfer-file-save-measurement.mjs';
    import { openFileSave } from './src/lib/transfer/file-save.ts';
    const names=['picker','createWritable','write','close','getFile','abort'];
    const targets=[[window,'showSaveFilePicker'],[FileSystemFileHandle.prototype,'createWritable'],[FileSystemWritableFileStream.prototype,'write'],
      [FileSystemWritableFileStream.prototype,'close'],[FileSystemFileHandle.prototype,'getFile'],[FileSystemWritableFileStream.prototype,'abort']];
    let action,controller,sequence=0;const calls={};
    const methods=targets.map(([target,name],i)=>{
      while(!Object.hasOwn(target,name))target=Object.getPrototypeOf(target);
      const descriptor=Object.getOwnPropertyDescriptor(target,name);calls[names[i]]={count:0,activation:null};
      const wrapper=function(...args){
        const c=calls[names[i]];c.count++;if(i===0)c.activation=navigator.userActivation.isActive;
        if(i===4&&action==='getfile-fail')return Promise.reject(new DOMException('fixture getFile failure','NotReadableError'));
        const p=Reflect.apply(descriptor.value,this,args);
        if(i===2&&action==='write-cancel')Promise.prototype.then.call(p,()=>controller.abort(),()=>{});
        return p;
      };Object.defineProperty(target,name,{...descriptor,value:wrapper});return {target,name,descriptor,wrapper};
    });
    const api=installTransferFileSaveMeasurement(window);
    window.runSave=async(selected)=>{
      action=selected;controller=new AbortController();const token=api.registerSink({realmId:'gtk',memberId:'self',peerId:'peer',transferId:'transfer-'+(++sequence),sourceId:null,sinkId:'sink-'+sequence});
      let exact=true,sink=null,originals=[],last={},rejection=null,openOriginal;
      const open=api.observeOpen(token,()=>{
        openOriginal=openFileSave('fixture.bin',7,controller.signal);
        openOriginal.then(value=>{
          sink=value;originals=['write','close','abort'].map(name=>{
            const descriptor=Object.getOwnPropertyDescriptor(sink,name);
            const capture=function(...args){const p=Reflect.apply(descriptor.value,this,args);last[name]=p;return p;};
            Object.defineProperty(sink,name,{...descriptor,value:capture});return {name,descriptor:{...descriptor,value:capture}};
          });
        },()=>{});return openOriginal;
      });exact&&=open===openOriginal;
      try{
        const value=await open;exact&&=value===sink;
        const write=sink.write(0,new Uint8Array([3,1,4,1,5,9,2]));exact&&=write===last.write;await write;
        if(action==='abort'){const abort=sink.abort();exact&&=abort===last.abort&&sink.abort()===abort;await abort;}
        else{const close=sink.close();exact&&=close===last.close&&sink.close()===close;await close;}
      }catch(error){rejection=error.name;if(sink){const cleanup=sink.abort();exact&&=cleanup===last.abort;await cleanup;}}
      const product=sink?{state:sink.state,committed:sink.committed,writtenBytes:sink.writtenBytes,failureStage:sink.failureStage}:null;
      api.releaseSink(token);exact&&=originals.every(m=>Object.getOwnPropertyDescriptor(sink,m.name).value===m.descriptor.value);
      window.result={action,exact,rejection,product,state:api.snapshot()};sink=null;originals=[];last={};
    };
    document.querySelector('button').onclick=()=>{window.result=null;void window.runSave(window.action).catch(error=>{window.result={fatal:String(error.stack)};});};
    window.finishSave=()=>{api.stop();const restored=methods.every(m=>m.target[m.name]===m.wrapper);
      methods.forEach(m=>Object.defineProperty(m.target,m.name,m.descriptor));return {state:api.snapshot(),restored,calls,originalsRestored:methods.every(m=>m.target[m.name]===m.descriptor.value)};};window.ready=true;`,
    resolveDir: process.cwd(), sourcefile: 's127-gtk.mjs' }, bundle: true, write: false, platform: 'browser', format: 'iife' });
  await mkdir(path.resolve('output/transfer-rooms', `run-${process.pid}`), { recursive: true });
  const displayProcess = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
  report.resources.displayProcess = await processIdentity(displayProcess.pid);
  let displayLog = '', displayErrors = '';
  displayProcess.stderr.on('data', (chunk) => { displayErrors += chunk; });
  const displayReady = new Promise((resolve, reject) => {
    displayProcess.stdout.on('data', (chunk) => { displayLog += chunk;
      if (displayLog.includes('\n')) { try { resolve(JSON.parse(displayLog.split('\n')[0])); } catch (error) { reject(error); } }
    });
    displayProcess.once('error', reject); displayProcess.once('exit', (code) => reject(new Error(`Display exited before ready: ${code} ${displayErrors}`)));
  });
  const displayExit = new Promise((resolve, reject) => { displayProcess.once('error', reject); displayProcess.once('exit', (code, signal) => resolve({ code, signal })); });
  let server, context, browserRoot, isolation;
  try {
    isolation = await displayReady; report.resources.isolation = isolation;
    await writeFile(path.join(out, 'fixture.js'), bundle.outputFiles[0].text);
    server = createServer((request, response) => { response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Content-Type', request.url === '/fixture.js' ? 'text/javascript' : 'text/html');
      response.end(request.url === '/fixture.js' ? bundle.outputFiles[0].text : '<!doctype html><title>S127 FileSave fixture</title><button>Save FileSave fixture</button><script src="/fixture.js"></script>'); });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    report.resources.port = server.address().port;
    const profile = path.join(isolation.root, 'profile'); report.resources.profile = profile;
    context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: false,
      env: { ...process.env, DISPLAY: isolation.display, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/s127-owned-no-bus', GTK_USE_PORTAL: '0' },
      args: ['--no-sandbox', '--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--window-size=1280,900'] });
    for (const entry of await readdir('/proc')) if (/^\d+$/.test(entry)) {
      try { const cmd = (await readFile(`/proc/${entry}/cmdline`, 'utf8')).split('\0');
        if (cmd.includes(`--user-data-dir=${profile}`) && !cmd.some((arg) => arg.startsWith('--type='))) browserRoot = await processIdentity(Number(entry));
      } catch (error) { if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error; }
    }
    assert.ok(browserRoot); report.resources.browserRoot = browserRoot; report.browserVersion = context.browser()?.version();
    const page = await context.newPage(); page.setDefaultTimeout(20000);
    const unhandled = []; page.on('pageerror', error => unhandled.push(String(error)));
    await page.goto(`http://127.0.0.1:${server.address().port}/`); await page.waitForFunction(() => window.ready);
    report.browser = [];
    for (const action of ['save', 'abort', 'cancel', 'write-cancel', 'getfile-fail']) {
      const target = path.join(isolation.root, `${action}.bin`), screenshot = path.join(isolation.root, `${action}-picker.png`);
      await page.evaluate((value) => { window.action = value; }, action);
      await page.getByRole('button', { name: 'Save FileSave fixture' }).click();
      const nativeInput = await promisify(execFile)('python3', ['scripts/verify/x11-file-dialog.py', '--run-pid', String(process.pid),
        '--display', isolation.display, '--action', action === 'cancel' ? 'cancel' : 'save',
        ...(action === 'cancel' ? [] : ['--path', target]), '--screenshot', screenshot], { timeout: 30000 });
      await writeFile(path.join(out, `${action}-dialog.log`), nativeInput.stdout + nativeInput.stderr);
      await page.waitForFunction(() => window.result !== null);
      const result = await page.evaluate(() => window.result); report.browser.push(result);
      assert.equal(result.exact, true); assert.equal(result.state.valid, true); assert.equal(result.state.pending, 0);
      assert.equal(result.rejection, ['cancel', 'write-cancel'].includes(action) ? 'AbortError' : action === 'getfile-fail' ? 'NotReadableError' : null);
      if (action === 'save' || action === 'getfile-fail') {
        const hash = createHash('sha256'); let sizeBytes = 0;
        for await (const bytes of createReadStream(target, { highWaterMark: 4096 })) { hash.update(bytes); sizeBytes += bytes.length; }
        result.disk = { sizeBytes, sha256: hash.digest('hex') };
        assert.equal(sizeBytes, 7); assert.equal(result.disk.sha256, createHash('sha256').update(Buffer.from([3,1,4,1,5,9,2])).digest('hex'));
        assert.equal(result.product.committed, true); assert.equal(result.product.state, action === 'save' ? 'saved' : 'failed');
      }
      if (action === 'write-cancel') { assert.equal(result.product.writtenBytes, 0); assert.equal(result.state.operations.write.rejected, 1); }
    }
    report.browserFinal = await page.evaluate(() => window.finishSave()); report.unhandled = unhandled;
    assert.deepEqual(unhandled, []); const final = report.browserFinal;
    assert.equal(final.state.complete, true); assert.equal(final.restored, true); assert.equal(final.originalsRestored, true);
    assert.equal(final.calls.picker.activation, true);
    for (const [name, count] of Object.entries({ picker: 5, createWritable: 4, write: 4, close: 2, getFile: 2, abort: 2 })) assert.equal(final.state.native.operations[name].native.started, count);
    assert.equal(final.state.operations.open.rejected, 1); assert.equal(final.state.operations.write.rejected, 1); assert.equal(final.state.operations.close.rejected, 1);
    assert.equal(final.state.native.operations.close.native.resolved, 2); assert.equal(final.state.native.operations.write.native.resolved, 4);
  } finally {
    if (context) await context.close();
    if (server?.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    displayProcess.stdin.end(); report.resources.displayExit = await displayExit;
    report.resources.displayLog = displayLog; report.resources.displayErrors = displayErrors;
    if (isolation) report.resources.isolationClosed = JSON.parse(await readFile(path.join(isolation.root, 'isolation-closed.json'), 'utf8'));
    const remaining = browserRoot && await processIdentity(browserRoot.pid);
    report.resources.browserRootExited = !remaining || remaining.startTicks !== browserRoot.startTicks;
    report.resources.httpClosed = !server?.listening;
    if (report.resources.profile) { await rm(report.resources.profile, { recursive: true, force: true }); report.resources.profileRemoved = true; }
    assert.equal(report.resources.displayExit.code, 0); assert.equal(report.resources.browserRootExited, true); assert.equal(report.resources.httpClosed, true);
    await writeFile(path.join(out, 'resources.json'), `${JSON.stringify(report.resources, null, 2)}\n`);
  }
});
await writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(out, 'report.json') }));
if (!report.passed) process.exitCode = 1;
