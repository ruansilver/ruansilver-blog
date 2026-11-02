import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createTransferNativeMeasurement } from './transfer-native-measurement.mjs';

const out = path.resolve('output/transfer-native-measurement', `run-${process.pid}-${crypto.randomUUID()}`);
await mkdir(out, { recursive: true });
const report = { step: 'S115', passed: true, method: 'Unconnected operation adapter sentinels and real Node File control; no browser/GTK/product/RTC/process-memory acceptance.', checks: [] };
const identity = { realmId: 'realm-1', memberId: 'self-1', peerId: 'peer-2', transferId: crypto.randomUUID(), sourceId: 'source-1', sinkId: null };
const sinkIdentity = { ...identity, sourceId: null, sinkId: 'sink-1' };
const marker = 'private-filename-and-payload-sentinel';
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
function adapter(owner = identity, options) { return createTransferNativeMeasurement(owner, options); }
async function check(name, run) {
  try { await run(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
function assertNoNative(value) {
  assert.ok(!(value instanceof Promise) && !(value instanceof Blob) && !(value instanceof ArrayBuffer) && !ArrayBuffer.isView(value));
  if (value && typeof value === 'object') for (const child of Object.values(value)) assertNoNative(child);
}

await check('same stack, receiver, exact arguments and original pending Promise; no timer', async () => {
  const a = adapter(), d = deferred(), receiver = {}, bytes = new Uint8Array([1, 2]), options = { name: marker };
  let stage = 'before', calls = 0;
  function native(...args) { assert.equal(this, receiver); assert.deepEqual(args, [bytes, options]); assert.equal(args[0], bytes); assert.equal(args[1], options); assert.equal(stage, 'before'); calls++; return d.promise; }
  const timer = globalThis.setTimeout;
  try {
    globalThis.setTimeout = () => { throw new Error('Unexpected timer'); };
    assert.equal(a.invoke('read', native, receiver, [bytes, options], 2), d.promise);
    stage = 'after'; assert.equal(calls, 1); assert.equal(a.snapshot().pending, 1);
    d.resolve(bytes); assert.equal(await d.promise, bytes); await flush();
  } finally { globalThis.setTimeout = timer; }
  a.seal(); const s = a.snapshot(); assert.equal(s.complete, true); assert.equal(s.operations.read.native.resolved, 1);
  assert.equal(JSON.stringify(s).includes(marker), false); assertNoNative(s);
});

await check('picker/createWritable/read/getFile preserve resolved handle/stream/File/Blob/ArrayBuffer identities', async () => {
  const file = new File([new Uint8Array([1, 2])], marker), blob = file.slice(0, 1), buffer = new ArrayBuffer(1);
  for (const [operation, value] of [['picker', { private: marker }], ['createWritable', { write() {} }], ['getFile', file], ['read', blob], ['read', buffer]]) {
    const a = adapter(operation === 'read' ? identity : sinkIdentity), promise = Promise.resolve(value);
    assert.equal(a.invoke(operation, () => promise, null, []), promise); assert.equal(await promise, value);
    await flush(); a.seal(); assert.equal(a.snapshot().complete, true); assertNoNative(a.snapshot());
  }
});

await check('all seven operations preserve rejected Promise and same rejection object', async () => {
  for (const name of ['picker', 'createWritable', 'read', 'write', 'close', 'getFile', 'abort']) {
    const a = adapter(), reason = { name: marker }, d = deferred();
    assert.equal(a.invoke(name, () => d.promise, null, []), d.promise); d.reject(reason);
    await assert.rejects(d.promise, (error) => error === reason); await flush(); a.seal();
    const s = a.snapshot(); assert.equal(s.complete, true); assert.equal(s.operations[name].native.rejected, 1);
    assert.deepEqual(s.operations[name].native, s.operations[name].productExposed); assert.equal(JSON.stringify(s).includes(marker), false);
  }
});

await check('all seven synchronous native throws preserve exact object and release observation slot', () => {
  for (const name of ['picker', 'createWritable', 'read', 'write', 'close', 'getFile', 'abort']) {
    const a = adapter(), reason = { name: marker };
    assert.throws(() => a.invoke(name, () => { throw reason; }, null, []), (error) => error === reason);
    a.seal(); const s = a.snapshot(); assert.equal(s.complete, true); assert.equal(s.pending, 0);
    assert.equal(s.operations[name].native.threw, 1); assert.equal(s.operations[name].native.settled, 1);
  }
});

await check('cross-realm branded Promise is observed without substituting its identity or resolved object', async () => {
  const { promise, value } = vm.runInNewContext('const value = {}; ({value, promise: Promise.resolve(value)})');
  assert.equal(promise instanceof Promise, false); const a = adapter();
  assert.equal(a.invoke('read', () => promise, null, []), promise); assert.equal(await promise, value);
  await flush(); a.seal(); assert.equal(a.snapshot().complete, true);
});

await check('primitive synchronous throws are rethrown unchanged, including undefined and NaN', () => {
  for (const reason of [undefined, null, NaN, 0, Symbol('throw'), 'sentinel']) {
    const a = adapter(); let caught = false;
    try { a.invoke('read', () => { throw reason; }, null, []); }
    catch (error) { caught = true; assert.ok(Object.is(error, reason)); }
    assert.equal(caught, true); assert.equal(a.snapshot().operations.read.native.threw, 1);
  }
});

await check('1000 rejected operations and failing observation clocks produce no unhandled child rejection', async () => {
  let unhandled = 0; const listener = () => { unhandled++; }; process.on('unhandledRejection', listener);
  try {
    const a = adapter(identity, { now() { throw new Error(marker); } });
    for (let i = 0; i < 1000; i++) {
      const promise = Promise.reject(new Error(marker)); assert.equal(a.invoke('read', () => promise, null, []), promise);
      await assert.rejects(promise); await flush();
    }
    await nextTurn(); assert.equal(unhandled, 0); assert.equal(a.snapshot().operations.read.native.rejected, 1000);
    assert.equal(a.snapshot().pending, 0); assert.equal(a.snapshot().valid, false);
  } finally { process.removeListener('unhandledRejection', listener); }
});

await check('unexpected synchronous objects are returned unchanged, never counted as async success', () => {
  for (const value of [undefined, null, 42, {}, new File([], marker)]) {
    const a = adapter(); assert.equal(a.invoke('read', () => value, null, []), value); a.seal();
    const s = a.snapshot(); assert.equal(s.valid, false); assert.equal(s.complete, false);
    assert.equal(s.operations.read.native.resolved, 0); assert.equal(s.operations.read.native.threw, 0);
    assert.equal(s.operations.read.current.settlementObservable, false); assert.equal(s.summary.operations.read.threw, 0);
  }
});

await check('thenables are not assimilated and custom then is not invoked', () => {
  const a = adapter(); let called = 0; const value = { then() { called++; } };
  assert.equal(a.invoke('write', () => value, null, []), value); assert.equal(called, 0); assert.equal(a.snapshot().valid, false);
});

await check('Promise species observation failure is isolated from the original native return', async () => {
  class SpeciesFailure extends Promise { static get [Symbol.species]() { throw new Error(marker); } }
  const promise = new SpeciesFailure((resolve) => resolve(2)), a = adapter();
  assert.equal(a.invoke('read', () => promise, null, []), promise); await flush();
  const s = a.snapshot(); assert.equal(s.valid, false); assert.equal(s.operations.read.observationFailures, 1);
  assert.equal(s.operations.read.native.threw, 0); assert.equal(JSON.stringify(s).includes(marker), false);
});

await check('100k concurrent overflow calls add no Promise observers, preserve first identity and fail measurement', async () => {
  const a = adapter(), d = deferred();
  a.invoke('write', () => d.promise, null, [], 10); const originalCurrent = a.snapshot().operations.write.current;
  let thenCalls = 0;
  class SpyPromise extends Promise { static get [Symbol.species]() { thenCalls++; return Promise; } }
  const overflow = new SpyPromise((resolve) => resolve());
  for (let i = 0; i < 100000; i++) assert.equal(a.invoke('write', () => overflow, null, [], 10), overflow);
  assert.equal(thenCalls, 0); let s = a.snapshot(); assert.equal(s.pending, 1); assert.equal(s.valid, false);
  assert.deepEqual(s.operations.write.current, originalCurrent); assert.equal(s.operations.write.collisions, 100000);
  assert.equal(s.operations.write.concurrencyExact, false); assert.equal(s.operations.write.peakInFlightLowerBound, 2);
  assert.equal(s.operations.write.native.started, 1); assert.equal(s.operations.write.native.settled, 0);
  d.resolve(); await flush(); a.seal(); s = a.snapshot(); assert.equal(s.pending, 0); assert.equal(s.complete, false);
  report.overflow = { bypassed: s.operations.write.bypassed, pendingAfterSettle: s.pending, additionalObservers: thenCalls, valid: s.valid };
});

await check('slot installed before synchronous native reentry and never overwritten', async () => {
  const a = adapter(), outer = deferred(), inner = Promise.resolve();
  function native() { assert.equal(a.invoke('read', () => inner, null, []), inner); return outer.promise; }
  assert.equal(a.invoke('read', native, null, [], 2), outer.promise); await flush();
  assert.equal(a.snapshot().pending, 1); assert.equal(a.snapshot().operations.read.native.settled, 0);
  outer.resolve(); await flush(); assert.equal(a.snapshot().pending, 0); assert.equal(a.snapshot().operations.read.collisions, 1);
});

await check('collision and sealed bypass preserve synchronous throw without releasing the first native operation', async () => {
  const a = adapter(), d = deferred(), reason = {};
  a.invoke('read', () => d.promise, null, []);
  assert.throws(() => a.invoke('read', () => { throw reason; }, null, []), (error) => error === reason);
  assert.equal(a.snapshot().pending, 1); a.seal();
  assert.throws(() => a.invoke('read', () => { throw reason; }, null, []), (error) => error === reason);
  assert.equal(a.snapshot().pending, 1); d.resolve(); await flush();
  const s = a.snapshot(); assert.equal(s.pending, 0); assert.equal(s.operations.read.native.resolved, 1);
  assert.equal(s.operations.read.bypassed, 2); assert.equal(s.complete, false);
});

await check('unsafe cumulative byte totals and duration totals explicitly invalidate the measurement', async () => {
  const a = adapter(identity, { now: () => 0 });
  for (let i = 0; i < 2; i++) { const p = Promise.resolve(); a.invoke('write', () => p, null, [], Number.MAX_SAFE_INTEGER); await p; }
  a.seal(); assert.equal(a.snapshot().numericRangeValid, false); assert.equal(a.snapshot().complete, false);
  let atMs = 0; const b = adapter(identity, { now: () => atMs });
  const p = Promise.resolve(); b.invoke('write', () => p, null, []); atMs = Number.MAX_VALUE; await p;
  b.seal(); assert.equal(b.snapshot().numericRangeValid, false); assert.equal(b.snapshot().complete, false);
});

await check('seven independent operation slots settle with original identities and no dynamic keys', async () => {
  const a = adapter(), gates = Object.fromEntries(['picker', 'createWritable', 'read', 'write', 'close', 'getFile', 'abort'].map((name) => [name, deferred()]));
  for (const [name, d] of Object.entries(gates)) assert.equal(a.invoke(name, () => d.promise, null, [], 7), d.promise);
  assert.equal(a.snapshot().pending, 7); for (const d of Object.values(gates)) d.resolve(); await flush(); a.seal();
  const s = a.snapshot(); assert.equal(s.complete, true); assert.equal(s.pending, 0); assert.equal(Object.keys(s.operations).length, 7);
  for (const name of Object.keys(gates)) { assert.equal(s.operations[name].native.resolved, 1); assert.equal(s.operations[name].current, null); }
});

await check('seal is synchronous/idempotent, does not cancel pending native work, late settlement remains observed', async () => {
  const a = adapter(), d = deferred(); a.invoke('close', () => d.promise, null, []); a.seal(); a.seal();
  assert.equal(a.snapshot().complete, false); assert.equal(a.snapshot().pending, 1);
  d.resolve(); await flush(); assert.equal(a.snapshot().complete, true); assert.equal(a.snapshot().operations.close.native.resolved, 1);
});

await check('calls after seal remain transparent and explicitly unobserved; no claim of complete measurement', async () => {
  const a = adapter(), promise = Promise.resolve(); a.seal();
  assert.equal(a.invoke('abort', () => promise, null, []), promise); await flush();
  const s = a.snapshot(); assert.equal(s.operations.abort.bypassed, 1); assert.equal(s.operations.abort.native.started, 0);
  assert.equal(s.operations.abort.concurrencyExact, false); assert.equal(s.complete, false);
});

await check('invalid operation/byte metadata cannot alter native return or exception', () => {
  const a = adapter(), sentinel = {};
  for (const [name, bytes] of [['__proto__', 1], ['write', -1], ['read', NaN]]) {
    assert.equal(a.invoke(name, () => sentinel, null, [], bytes), sentinel);
  }
  assert.throws(() => a.invoke('unknown', () => { throw sentinel; }, null, []), (error) => error === sentinel);
  assert.equal(a.snapshot().invalidCalls, 4); assert.equal(a.snapshot().valid, false);
});

await check('throwing, invalid and non-monotonic clocks do not escape into product or rejection callbacks', async () => {
  for (const bad of [() => { throw new Error(marker); }, () => NaN, () => -1]) {
    const a = adapter(identity, { now: bad }), promise = Promise.resolve();
    assert.equal(a.invoke('read', () => promise, null, [], 1), promise); await flush(); a.seal();
    assert.equal(a.snapshot().pending, 0); assert.equal(a.snapshot().valid, false); assert.equal(a.snapshot().clockFailures, 2);
  }
  let atMs = 10; const a = adapter(identity, { now: () => atMs });
  a.invoke('write', () => Promise.resolve(), null, [], 1); atMs = 9; await flush();
  assert.equal(a.snapshot().clockFailures, 1); assert.equal(a.snapshot().pending, 0);
});

await check('100k sequential writes: fixed capacity, all durations in S112 buckets and no operation history', async () => {
  let atMs = 0; const a = adapter(sinkIdentity, { now: () => atMs }); const initialCapacity = a.snapshot().capacity;
  const done = Promise.resolve();
  for (let i = 0; i < 100000; i++) {
    atMs = i * 100; assert.equal(a.invoke('write', () => done, null, [], 16356), done);
    atMs += 25; await done;
  }
  await flush(); a.seal(); const s = a.snapshot(), op = s.summary.operations.write;
  assert.equal(s.complete, true); assert.equal(s.operations.write.native.started, 100000); assert.equal(op.settled, 100000);
  assert.equal(op.inputBytes, 1635600000); assert.equal(op.durationSumMs, 2500000); assert.equal(op.histogram[5], 100000);
  assert.equal(s.operations.write.current, null); assert.deepEqual(s.capacity, initialCapacity); assert.equal(s.summary.recentCount, 0);
  assert.equal(s.operations.write.peakInFlightLowerBound, 1); assertNoNative(s);
  report.stress = { operations: op.settled, inputBytes: op.inputBytes, histogram: op.histogram, capacity: s.capacity, complete: s.complete };
});

await check('real Node File.slice/Blob.arrayBuffer control returns exact original Promise and buffer', async () => {
  const file = new File([new Uint8Array([1, 2, 3, 4])], marker), blob = file.slice(1, 3), a = adapter();
  let original;
  function native() { original = Reflect.apply(Blob.prototype.arrayBuffer, this, []); return original; }
  const returned = a.invoke('read', native, blob, [], blob.size); assert.equal(returned, original);
  const result = await original; assert.deepEqual([...new Uint8Array(result)], [2, 3]); assert.equal(await returned, result);
  await flush(); a.seal(); assert.equal(a.snapshot().complete, true); assert.equal(a.snapshot().summary.operations.read.inputBytes, 2);
});

await check('identity allowlist, one direction only, bounded labels and detached snapshots', async () => {
  for (const value of [null, {}, { ...identity, realmId: 'x'.repeat(129) }, { ...identity, sourceId: null }, { ...identity, sinkId: 'sink-1' }]) assert.throws(() => adapter(value), TypeError);
  const owner = { ...identity, body: marker }, a = adapter(owner); owner.realmId = marker;
  const d = deferred(); a.invoke('read', () => d.promise, null, [], 1); const s = a.snapshot();
  s.identity.realmId = marker; s.operations.read.current.realmId = marker; s.operations.read.native.started = -1;
  s.summary.operations.read.histogram.fill(-1); s.capacity.operationKeys = -1;
  d.resolve(); await flush(); a.seal(); const final = a.snapshot(); assert.equal(final.complete, true);
  assert.equal(final.identity.realmId, identity.realmId); assert.equal(final.operations.read.native.started, 1);
  assert.equal(final.capacity.operationKeys, 7); assert.equal(JSON.stringify(final).includes(marker), false); assertNoNative(final);
});

await writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(out, 'report.json') }));
if (!report.passed) process.exitCode = 1;
