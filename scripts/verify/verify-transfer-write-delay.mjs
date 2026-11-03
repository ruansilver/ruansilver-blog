import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createTransferWriteDelay } from './transfer-write-delay.mjs';

const out = path.resolve('output/transfer-write-delay', `run-${process.pid}-${crypto.randomUUID()}`);
await mkdir(out, { recursive: true });
const report = { step: 'S129', passed: true, checks: [], scope: 'deterministic uninstalled single-owner core; no browser/native API/public FileSave/global owner budget' };
const identity = (generation = 'generation-1') => ({ realmId: 'realm', memberId: 'self', peerId: 'peer',
  transferId: 'transfer', sinkId: 'sink', sourceId: null, generation });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
async function check(name, call) {
  try { await call(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
function fixture(options = {}) {
  const binding = { token: {}, sink: {}, stream: {} }, timers = new Map();
  const f = { binding, timeMs: 0, nextHandle: 0, lastCallback: null, isCurrent: true, authorityCalls: 0,
    nativeCalls: 0, setCalls: 0, clearCalls: 0, peakTimers: 0, lastNative: null, api: null };
  const config = {
    delayMs: 2,
    now: () => { options.clockHook?.(f); return f.timeMs; },
    isCurrent: (owner, token, sink, stream) => {
      assert.ok(Object.isFrozen(owner)); assert.deepEqual(owner, Object.fromEntries(Object.entries(identity()).filter(([key]) => key !== 'sourceId')));
      assert.equal(token, binding.token); assert.equal(sink, binding.sink); assert.equal(stream, binding.stream);
      f.authorityCalls++; options.authorityHook?.(f); return f.isCurrent;
    },
    setTimer: (callback, ms) => {
      f.setCalls++; assert.equal(ms, config.delayMs); const handle = ++f.nextHandle;
      timers.set(handle, callback); f.lastCallback = callback; f.peakTimers = Math.max(f.peakTimers, timers.size);
      options.timerHook?.(f); return handle;
    },
    clearTimer: (handle) => { f.clearCalls++; options.clearHook?.(f); timers.delete(handle); },
  };
  if (Object.hasOwn(options, 'delayMs')) config.delayMs = options.delayMs;
  f.api = createTransferWriteDelay(identity(), binding, config);
  f.write = function (bytes = new Uint8Array([1, 2, 3]), native = function (...args) {
    f.nativeCalls++; f.lastNative = { receiver: this, args }; return Promise.resolve('native-value');
  }, receiver = binding.stream) { return f.api.write(native, receiver, [bytes]); };
  f.fire = (atMs = f.timeMs + config.delayMs) => {
    f.timeMs = atMs; const first = timers.entries().next().value; assert.ok(first, 'expected owned timer');
    timers.delete(first[0]); first[1]();
  };
  f.finish = () => { f.api.invalidate(); const state = f.api.snapshot(); assert.equal(timers.size, 0);
    assert.equal(state.bindingRetained, false); assert.equal(state.authorityRetained, false); return state; };
  f.timers = timers; return f;
}
await check('zero delay preserves same stack/receiver/args/return/Promise and never observes callbacks', async () => {
  const f = fixture({ delayMs: 0, clockHook() { assert.fail('clock'); }, authorityHook() { assert.fail('authority'); }, timerHook() { assert.fail('timer'); } });
  const original = Promise.resolve({ original: true }), receiver = {}, arg = {}; let stack = true;
  const native = function (...args) { assert.equal(stack, true); assert.equal(this, receiver); assert.deepEqual(args, [arg, 4]); return original; };
  assert.equal(f.api.write(native, receiver, [arg, 4]), original); stack = false;
  const state = f.finish(); assert.equal(state.complete, true); assert.equal(state.counts.proxies, 0);
  assert.equal(state.counts.baselineCalls, 1); assert.equal(state.timing.native.count, 0);
  assert.equal(f.api.write(() => original, receiver, []), original); assert.equal(f.api.snapshot().valid, true);
  await original;
});
await check('zero delay all synchronous throw sentinels and arbitrary returns strictly pass through', async () => {
  for (const value of [undefined, null, Symbol('sentinel'), {}, 7]) {
    const f = fixture({ delayMs: 0 });
    let threw = false; try { f.api.write(() => { throw value; }, null, []); } catch (error) { threw = true; assert.ok(Object.is(error, value)); }
    assert.equal(threw, true); assert.equal(f.api.write(() => value, null, []), value); assert.equal(f.finish().complete, true);
  }
});
await check('two small nonzero delays keep one timer, exact receiver/bytes, distinct proxy/native endpoint', async () => {
  for (const delayMs of [2, 5]) {
    const f = fixture({ delayMs }), d = deferred(), bytes = new Uint8Array([9, 8]); let calls = 0;
    const proxy = f.write(bytes, function (actual) { calls++; assert.equal(this, f.binding.stream); assert.equal(actual, bytes); return d.promise; });
    assert.notEqual(proxy, d.promise); assert.equal(calls, 0);
    let settled = false; proxy.then(() => { settled = true; }); await flush(); assert.equal(settled, false);
    let state = f.api.snapshot(); assert.equal(state.pending, 1); assert.equal(state.pendingTimers, 1); assert.equal(state.injectedPayloadBytes, 2);
    f.fire(delayMs + 0.5); assert.equal(calls, 1); state = f.api.snapshot(); assert.equal(state.pending, 1); assert.equal(state.pendingTimers, 0);
    assert.equal(state.injectedPayloadBytes, 0); await flush(); assert.equal(settled, false);
    f.timeMs += 3; d.resolve(42); assert.equal(await proxy, 42);
    state = f.finish(); assert.equal(state.complete, true); assert.equal(f.peakTimers, 1);
    assert.equal(state.timing.planned.sumMs, delayMs); assert.equal(state.timing.elapsed.sumMs, delayMs + 0.5);
    assert.equal(state.timing.overshoot.sumMs, 0.5); assert.equal(state.timing.native.sumMs, 3);
    assert.equal(state.counts.nativeResolved, 1); assert.equal(state.counts.proxyResolved, 1);
  }
});
await check('native original rejections and synchronous late throws preserve all sentinels in proxy', async () => {
  for (const value of [undefined, null, Symbol('reason'), {}]) for (const throws of [false, true]) {
    const f = fixture(), d = deferred();
    const p = f.write(new Uint8Array(1), () => { if (throws) throw value; return d.promise; });
    const outcome = p.then(() => assert.fail('resolved'), (error) => assert.ok(Object.is(error, value)));
    f.fire(); if (!throws) d.reject(value); await outcome;
    const state = f.finish(); assert.equal(state.complete, true);
    assert.equal(state.counts[throws ? 'nativeThrew' : 'nativeRejected'], 1); assert.equal(state.counts.proxyRejected, 1);
  }
});
await check('waiting invalidation cancels own timer, bytes and proxy; stale callback never calls native', async () => {
  for (const reason of ['cancel', 'reject', 'terminal', 'abort', 'stop']) {
    const f = fixture(), p = f.write(); const rejection = assert.rejects(p, { name: 'AbortError' });
    const late = f.lastCallback; f.api.invalidate(reason); await rejection;
    late(); const state = f.finish(); assert.equal(state.complete, true); assert.equal(state.pending, 0);
    assert.equal(state.injectedPayloadBytes, 0); assert.equal(f.nativeCalls, 0); assert.equal(f.clearCalls, 1);
  }
});
await check('native-started invalidation retains proxy cleanup barrier until original resolves or rejects', async () => {
  for (const reject of [false, true]) {
    const f = fixture(), d = deferred(), p = f.write(new Uint8Array(1), () => d.promise);
    let settled = false; const outcome = assert.rejects(p, { name: 'AbortError' }).then(() => { settled = true; });
    f.fire(); f.api.invalidate(); await flush(); assert.equal(settled, false);
    const mid = f.api.snapshot(); assert.equal(mid.pending, 1); assert.equal(mid.complete, false); assert.equal(mid.injectedPayloadBytes, 0);
    assert.equal(mid.bindingRetained, false); assert.equal(mid.authorityRetained, false);
    f.timeMs += 7; if (reject) d.reject('native reason'); else d.resolve(); await outcome;
    const state = f.finish(); assert.equal(state.complete, true); assert.equal(state.counts[reject ? 'nativeRejected' : 'nativeResolved'], 1);
    assert.equal(state.counts.proxyRejected, 1); assert.equal(state.timing.native.sumMs, 7);
  }
});
await check('invalidation reentered inside original native call still waits for returned native Promise', async () => {
  const f = fixture(), d = deferred(), p = f.write(new Uint8Array(1), () => { f.api.invalidate(); return d.promise; });
  let settled = false; const outcome = assert.rejects(p, { name: 'AbortError' }).then(() => { settled = true; });
  f.fire(); await flush(); assert.equal(settled, false); assert.equal(f.api.snapshot().phase, 'native');
  d.resolve(); await outcome; assert.equal(f.finish().complete, true);
});
await check('waiting collision rejects both and cancels, native collision keeps original barrier', async () => {
  for (const started of [false, true]) {
    const f = fixture(), d = deferred(), p = f.write(new Uint8Array(1), () => d.promise);
    const rejection = assert.rejects(p, { name: 'AbortError' }); if (started) f.fire();
    await assert.rejects(f.write(), { name: 'AbortError' }); assert.equal(f.api.snapshot().pending, started ? 1 : 0);
    if (started) d.resolve(); await rejection; const state = f.finish(); assert.equal(state.valid, false);
    assert.equal(state.failures.collision, 1); assert.equal(state.counts.nativeInvoked, started ? 1 : 0);
    assert.equal(f.setCalls, 1);
  }
});
await check('exact binding rejects other stream and malformed bytes/backing without native/timer work', async () => {
  const bad = [new Uint8Array(), new Uint8Array(262145), new Uint8Array(new ArrayBuffer(8), 1, 1),
    new Uint8Array(new ArrayBuffer(8), 0, 1), new Uint8Array(new SharedArrayBuffer(1)), new Uint16Array(1), {}, null];
  if (Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'resizable')) bad.push(new Uint8Array(new ArrayBuffer(1, { maxByteLength: 8 })));
  for (const bytes of bad) {
    const f = fixture(); await assert.rejects(f.write(bytes), { name: 'AbortError' });
    const state = f.finish(); assert.equal(state.failures.bytes, 1); assert.equal(f.setCalls, 0); assert.equal(f.nativeCalls, 0);
  }
  const f = fixture(); await assert.rejects(f.write(new Uint8Array(1), () => assert.fail(), {}), { name: 'AbortError' });
  assert.equal(f.finish().failures.binding, 1);
});
await check('bounded independent write exactly 256KiB is accepted with same bytes', async () => {
  const f = fixture(), bytes = new Uint8Array(262144), p = f.write(bytes); assert.equal(f.api.snapshot().injectedPayloadBytes, bytes.length);
  f.fire(); await p; assert.equal(f.lastNative.args[0], bytes); assert.equal(f.finish().complete, true);
});
await check('authority false or throw rejects before scheduling and rechecks generation at fire', async () => {
  for (const mode of ['false', 'throw', 'changed-generation']) {
    const f = fixture({ authorityHook: mode === 'throw' ? () => { throw new Error(); } : undefined });
    if (mode === 'false') f.isCurrent = false;
    const p = f.write(), rejected = assert.rejects(p, { name: 'AbortError' });
    if (mode === 'changed-generation') { f.isCurrent = false; f.fire(); }
    await rejected; assert.equal(f.finish().failures.authority, 1); assert.equal(f.nativeCalls, 0);
  }
});
await check('clock invalid values/backwards/throw close responsibility and reject proxy', async () => {
  for (const value of [NaN, Infinity, -1, Number.MAX_SAFE_INTEGER + 1, 'throw']) {
    const f = fixture({ clockHook: value === 'throw' ? () => { throw new Error(); } : undefined });
    if (value !== 'throw') f.timeMs = value;
    await assert.rejects(f.write(), { name: 'AbortError' }); assert.equal(f.finish().failures.clock, 1);
  }
  const f = fixture(); f.timeMs = 10; const p = f.write(), rejected = assert.rejects(p, { name: 'AbortError' });
  f.fire(9); await rejected; assert.equal(f.finish().failures.clock, 1);
});
await check('authority and clock synchronous write reentry encounter pre-reserved single slot', async () => {
  for (const hook of ['authorityHook', 'clockHook']) {
    let nested; const f = fixture({ [hook]: (x) => { if (!nested) nested = assert.rejects(x.write(), { name: 'AbortError' }); } });
    await assert.rejects(f.write(), { name: 'AbortError' }); await nested;
    const state = f.finish(); assert.equal(state.failures.collision, 1); assert.equal(f.setCalls, 0); assert.equal(state.pending, 0);
  }
});
await check('authority/clock callback invalidation and callback throws complete known proxy', async () => {
  for (const hook of ['authorityHook', 'clockHook']) {
    const f = fixture({ [hook]: (x) => x.api.invalidate() });
    await assert.rejects(f.write(), { name: 'AbortError' }); assert.equal(f.finish().complete, true); assert.equal(f.setCalls, 0);
  }
});
await check('timer install reentry invalidates then returned handle is cancelled exactly once', async () => {
  for (const reenter of [false, true]) {
    let nested; const f = fixture({ timerHook: (x) => { if (reenter) nested = assert.rejects(x.write(), { name: 'AbortError' }); else x.api.invalidate(); } });
    await assert.rejects(f.write(), { name: 'AbortError' }); if (nested) await nested;
    const state = f.finish(); assert.equal(state.complete, !reenter); assert.equal(f.clearCalls, 1); assert.equal(state.injectedPayloadBytes, 0);
  }
});
await check('early and inline timer callbacks fail closed; no native call and no hidden successful completion', async () => {
  const f = fixture(), p = f.write(), rejected = assert.rejects(p, { name: 'AbortError' });
  f.fire(1); await rejected; assert.equal(f.finish().failures.early, 1); assert.equal(f.nativeCalls, 0);
  const g = fixture({ timerHook: (x) => { x.timeMs = 3; x.lastCallback(); } });
  await assert.rejects(g.write(), { name: 'AbortError' }); const state = g.finish();
  assert.equal(state.timerUncertain, true); assert.equal(state.complete, false); assert.equal(g.nativeCalls, 0); assert.equal(g.clearCalls, 1);
});
await check('setTimer late throw after installing callback stays permanently uncertain', async () => {
  const f = fixture({ timerHook() { throw new Error('installed then threw'); } });
  await assert.rejects(f.write(), { name: 'AbortError' }); const state = f.api.snapshot();
  assert.equal(state.timerUncertain, true); assert.equal(state.pendingTimers, 0); assert.equal(state.injectedPayloadBytes, 0);
  f.fire(100); assert.equal(f.nativeCalls, 0); assert.equal(f.finish().complete, false);
});
await check('clearTimer failure drops bytes but never claims engine timer removed or complete', async () => {
  const f = fixture({ clearHook() { throw new Error('cannot clear'); } });
  const p = f.write(), rejected = assert.rejects(p, { name: 'AbortError' }); f.api.invalidate(); await rejected;
  const state = f.api.snapshot(); assert.equal(state.timerUncertain, true); assert.equal(state.failures.cleanup, 1);
  assert.equal(state.pendingTimers, 0); assert.equal(state.injectedPayloadBytes, 0); f.fire(10);
  assert.equal(f.nativeCalls, 0); assert.equal(f.finish().complete, false);
});
await check('duplicate or reentrant timer fire has one native invocation and fixed proxy responsibility', async () => {
  let recurse = false; const f = fixture({ clockHook: (x) => { if (recurse) { recurse = false; x.lastCallback(); } } });
  const p = f.write(); recurse = true; f.fire(); await p; f.lastCallback(); assert.equal(f.nativeCalls, 1);
  assert.equal(f.finish().complete, true);
});
await check('final authority time is included in elapsed, excluded from native reaction duration', async () => {
  const f = fixture({ authorityHook: (x) => { if (x.authorityCalls === 3) x.timeMs += 100; } });
  const p = f.write(); f.fire(2); await p; const state = f.finish();
  assert.equal(state.timing.elapsed.sumMs, 102); assert.equal(state.timing.overshoot.sumMs, 100); assert.equal(state.timing.native.sumMs, 0);
});
await check('unknown non-Promise native return rejects known proxy and keeps unavailable scalar slot', async () => {
  for (const value of [undefined, {}, { then() { assert.fail('must not assimilate'); } }]) {
    const f = fixture(), p = f.write(new Uint8Array(1), () => value);
    const rejected = assert.rejects(p, TypeError); f.fire(); await rejected;
    const state = f.finish(); assert.equal(state.valid, false); assert.equal(state.complete, false); assert.equal(state.unknownNative, true);
    assert.equal(state.pending, 1); assert.equal(state.phase, 'unknown'); assert.equal(state.injectedPayloadBytes, 0);
  }
});
await check('closed generation cannot revive, old callback cannot affect replacement owner of same stream', async () => {
  const f = fixture(), first = f.write(), rejected = assert.rejects(first, { name: 'AbortError' }); const old = f.lastCallback;
  f.api.invalidate(); await rejected;
  const secondBinding = { token: {}, sink: {}, stream: f.binding.stream }; let callback, invoked = 0;
  const g = createTransferWriteDelay(identity('generation-2'), secondBinding, { delayMs: 5, now: () => 5,
    isCurrent: (owner, token, sink, stream) => owner.generation === 'generation-2' && token === secondBinding.token && sink === secondBinding.sink && stream === secondBinding.stream,
    setTimer: (fn) => { callback = fn; return 1; }, clearTimer: () => {} });
  const second = g.write(() => { invoked++; return Promise.resolve(); }, secondBinding.stream, [new Uint8Array(1)]);
  old(); assert.equal(invoked, 0); await assert.rejects(f.write(), { name: 'AbortError' });
  g.invalidate(); await assert.rejects(second, { name: 'AbortError' }); callback(); assert.equal(invoked, 0);
  assert.equal(g.snapshot().complete, true);
});
await check('all 13 native/overshoot bins, 12 possible nonzero planned/elapsed bins remain exact', async () => {
  const samples = [0, 0.5, 1.5, 3, 8, 20, 40, 80, 200, 400, 800, 2000, 6000];
  const f = fixture({ delayMs: 1 });
  for (const duration of samples) {
    const d = deferred(), p = f.write(new Uint8Array(1), () => d.promise);
    f.fire(f.timeMs + 1 + duration); f.timeMs += duration; d.resolve(); await p;
  }
  const state = f.finish(); assert.deepEqual(state.timing.native.histogram, Array(13).fill(1));
  assert.deepEqual(state.timing.overshoot.histogram, Array(13).fill(1)); assert.equal(state.timing.planned.histogram[1], 13);
  for (const delayMs of [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 5000, 6000]) {
    const g = fixture({ delayMs }), p = g.write(); g.fire(); await p;
    const s = g.finish(), index = s.latencyUpperBoundsMs.findIndex((upper) => upper === null || delayMs <= upper);
    assert.equal(s.timing.planned.histogram[index], 1); assert.equal(s.timing.elapsed.histogram[index], 1);
  }
  assert.equal(state.complete, true); report.distributions = state.timing;
});
await check('safe integer clock ceiling fails closed, all emitted aggregate numbers remain bounded', async () => {
  const f = fixture({ delayMs: 1 });
  const first = deferred(), p = f.write(new Uint8Array(1), () => first.promise); f.fire(1);
  f.timeMs = Number.MAX_SAFE_INTEGER - 10; first.resolve(); await p;
  const second = deferred(), q = f.write(new Uint8Array(1), () => second.promise);
  const rejected = assert.rejects(q, { name: 'AbortError' }); f.fire(f.timeMs + 1);
  f.timeMs = Number.MAX_SAFE_INTEGER + 1; second.resolve(); await rejected;
  const state = f.finish(); assert.equal(state.valid, false); assert.equal(state.failures.clock, 1); assert.equal(state.numericRangeValid, true);
  assert.equal(state.timing.native.count, 1); assert.equal(state.counts.nativeResolved, 2);
});
await check('constructor enforces bounded owner/generation and explicit binding without mutations', async () => {
  const binding = { token: {}, sink: {}, stream: {} }, options = { isCurrent: () => true };
  for (const bad of [{}, { ...identity(), sourceId: 'source' }, { ...identity(), generation: 'x'.repeat(129) }]) {
    assert.throws(() => createTransferWriteDelay(bad, binding, options), TypeError);
  }
  for (const delayMs of [-1, 0.5, NaN, 2147483648]) assert.throws(() => createTransferWriteDelay(identity(), binding, { ...options, delayMs }), TypeError);
  assert.throws(() => createTransferWriteDelay(identity(), { ...binding, stream: null }, options), TypeError);
});
await check('10000 sequential delayed writes clear bytes/timers/native slots without Promise histories', async () => {
  const f = fixture();
  for (let i = 0; i < 10000; i++) {
    const p = f.write(); f.fire(); await p; const state = f.api.snapshot();
    assert.equal(state.pending, 0); assert.equal(state.pendingTimers, 0); assert.equal(state.injectedPayloadBytes, 0);
  }
  const state = f.finish(); assert.equal(state.complete, true); assert.equal(state.counts.proxies, 10000);
  assert.equal(state.counts.nativeResolved, 10000); assert.equal(f.peakTimers, 1); assert.equal(state.capacity.strongPromiseHistory, 0);
});
await writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(out, 'report.json') }));
if (!report.passed) process.exitCode = 1;
