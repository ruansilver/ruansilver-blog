import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createTransferProductAckMeasurement } from './transfer-product-ack-measurement.mjs';

const output = path.resolve('output/transfer-product-ack-measurement', `run-${process.pid}-${randomUUID()}`);
await mkdir(output, { recursive: true });
const report = { step: 'S146', passed: true, checks: [],
  scope: 'Deterministic original channel-method boundary with explicit product envelope. Actual RTC/UI/room certification belongs to S147.' };
async function check(name, run) {
  try { await run(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
function fixture(options = {}) {
  const f = { atMs: 100, calls: 0, nextTimer: 0, timers: new Map(), changes: 0 };
  const prototype = { send(...args) { f.calls++; f.receiver = this; f.args = args; return options.native?.(...args) ?? f.result; } };
  const channel = Object.assign(Object.create(prototype), { readyState: 'open' });
  const peer = { id: 'b', pc: {}, fileChannel: channel };
  const identity = Object.freeze({ realmId: 'r', memberId: 'a', peerId: 'b', transferId: randomUUID(), generation: '1:1', sourceId: null, sinkId: 'sink:1' });
  const transfer = { offer: { transferId: identity.transferId }, direction: 'receive', live: true, state: 'transferring', writtenBytes: 1 };
  const binding = Object.freeze({ channel, peer, pc: peer.pc, transfer, generation: identity.generation });
  const lifetime = new AbortController(), mount = new AbortController();
  const envelope = { identity, binding, signal: lifetime.signal, mountSignal: mount.signal, current: () => options.current?.(f) ?? true };
  const adapter = createTransferProductAckMeasurement(envelope, { delayMs: options.delayMs ?? 5,
    now: () => { options.clock?.(f); return f.atMs; },
    setTimer(callback, ms) {
      const token = ++f.nextTimer;
      f.timers.set(token, { callback, ms });
      options.setTimer?.(f);
      return token;
    },
    clearTimer(token) { options.clearTimer?.(f); f.timers.delete(token); },
    onChange() { f.changes++; options.onChange?.(f); } });
  Object.assign(f, { adapter, channel, prototype, peer, identity, binding, transfer, envelope, lifetime, mount,
    wire: JSON.stringify({ version: 1, type: 'file-ack', transferId: identity.transferId, writtenBytes: 1 }),
    invoke(call = () => channel.send(f.wire)) { return adapter.invoke(f.wire, call); },
    fire(elapsedMs = 5) {
      const [token, timer] = f.timers.entries().next().value ?? [];
      assert.ok(timer); f.timers.delete(token); f.atMs += elapsedMs; timer.callback();
    },
    restored() { assert.equal(Object.hasOwn(channel, 'send'), false); assert.equal(channel.send, prototype.send); } });
  return f;
}
await check('zero preserves original stack receiver arguments result and throw', () => {
  const marker = {}, reason = Symbol('original'); let stage = 0;
  const f = fixture({ delayMs: 0, native(wire) { assert.equal(stage, 0); assert.equal(wire, f.wire); return marker; } });
  assert.equal(f.invoke(), marker); stage++; f.restored(); assert.equal(f.calls, 1); assert.equal(f.timers.size, 0);
  f.adapter.invalidate(); assert.equal(f.adapter.snapshot().complete, true);
  const g = fixture({ delayMs: 0, native() { throw reason; } });
  assert.throws(() => g.invoke(), value => value === reason); g.restored();
  assert.equal(g.adapter.snapshot().actual.threw, 1);
});
await check('nonzero calls bridge once synchronously and sends independently after restoration', () => {
  const f = fixture(); let calls = 0, sameStack = true;
  assert.equal(f.invoke(() => { assert.equal(sameStack, true); calls++; return f.channel.send(f.wire); }), undefined);
  sameStack = false; assert.equal(calls, 1); f.restored(); assert.equal(f.calls, 0);
  assert.equal(f.adapter.snapshot().scheduler.counts.scheduled, 1);
  f.fire(); assert.equal(calls, 1); assert.equal(f.calls, 1); assert.equal(f.receiver, f.channel);
  assert.deepEqual(f.args, [f.wire]); f.adapter.invalidate(); assert.equal(f.adapter.snapshot().complete, true);
});
await check('other control and binary payloads preserve all original method arguments', () => {
  const f = fixture(); const bytes = new Uint8Array([1, 2]), marker = {}; f.result = marker;
  f.invoke(() => {
    assert.equal(f.channel.send(bytes, marker), marker);
    assert.equal(f.channel.send('{"type":"file-saved"}'), marker);
    f.channel.send(f.wire);
  });
  assert.equal(f.calls, 2); assert.equal(f.timers.size, 1); f.restored(); f.fire(); assert.equal(f.calls, 3);
});
await check('own descriptor is restored exactly', () => {
  const f = fixture(); const descriptor = { value: f.prototype.send, configurable: true, enumerable: true, writable: false };
  Object.defineProperty(f.channel, 'send', descriptor); f.invoke();
  assert.deepEqual(Object.getOwnPropertyDescriptor(f.channel, 'send'), descriptor); f.fire();
});
await check('authority changes before scheduling reject without native invocation', () => {
  for (const mutate of [f => { f.envelope.identity = { ...f.identity, memberId: 'other' }; },
    f => { f.envelope.binding = { ...f.binding }; }, f => { f.peer.pc = {}; },
    f => { f.peer.fileChannel = {}; }, f => { f.peer.id = 'c'; },
    f => { f.transfer.offer.transferId = randomUUID(); }, f => { f.transfer.writtenBytes = 2; },
    f => { f.transfer.state = 'saved'; }, f => { f.transfer.live = false; },
    f => { f.lifetime.abort(); }, f => { f.mount.abort(); }, f => { f.channel.readyState = 'closed'; }]) {
    const f = fixture(); mutate(f); f.invoke(); f.restored();
    assert.equal(f.calls, 0); assert.equal(f.timers.size, 0); assert.equal(f.adapter.snapshot().valid, false);
  }
});
await check('fire rechecks all authority identities and original bindings', () => {
  for (const mutate of [f => { f.envelope.identity = { ...f.identity, realmId: 'other' }; },
    f => { f.envelope.identity = { ...f.identity, generation: '2:2' }; },
    f => { f.peer.pc = {}; }, f => { f.peer.fileChannel = {}; },
    f => { f.transfer.writtenBytes = 2; }, f => { f.transfer.live = false; },
    f => { f.lifetime.abort(); }, f => { f.channel.readyState = 'closed'; }]) {
    const f = fixture(); f.invoke(); mutate(f); f.fire(); assert.equal(f.calls, 0);
    assert.equal(f.adapter.snapshot().scheduler.failures.authority, 1); assert.equal(f.changes, 2);
  }
});
await check('final native probe catches clock reentry after fire authority probe', () => {
  let samples = 0;
  const f = fixture({ clock(f) { if (++samples === 2) f.transfer.writtenBytes = 2; } });
  f.invoke(); f.fire(); const state = f.adapter.snapshot();
  assert.equal(f.calls, 0); assert.equal(state.actual.invoked, 0); assert.equal(state.scheduler.failures.native, 1);
});
await check('early timer and late native throw notify after final scheduler counters', () => {
  const early = fixture(); early.invoke(); early.fire(4);
  assert.equal(early.adapter.snapshot().scheduler.failures.early, 1); assert.equal(early.calls, 0);
  let observed;
  const late = fixture({ native() { throw Error('private'); }, onChange(f) { observed = f.adapter.snapshot(); } });
  late.invoke(); late.fire(); assert.equal(observed.scheduler.counts.nativeThrew, 1);
  assert.equal(observed.actual.threw, 1); assert.equal(observed.actual.succeeded, 0);
  assert.equal(JSON.stringify(observed).includes('private'), false);
});
await check('known invalidation cancels once and rejects late callback', () => {
  const f = fixture(); f.invoke(); const timer = [...f.timers.values()][0];
  f.adapter.invalidate(); f.adapter.invalidate(); f.atMs += 20; timer.callback();
  assert.equal(f.calls, 0); assert.equal(f.timers.size, 0); assert.equal(f.adapter.snapshot().complete, true);
});
await check('unknown timer install and cleanup failures remain invalid after late callbacks', () => {
  for (const options of [{ setTimer() { throw Error('installed-then-threw'); } }, { clearTimer() { throw Error('cleanup'); } }]) {
    const f = fixture(options); f.invoke(); const timer = [...f.timers.values()][0];
    f.adapter.invalidate(); f.atMs += 20; timer.callback(); const state = f.adapter.snapshot();
    assert.equal(state.scheduler.timerUncertain, true); assert.equal(state.valid, false); assert.equal(state.complete, false); assert.equal(f.calls, 0);
  }
});
await check('collision retains single timer and suppresses both scheduled sends', () => {
  const f = fixture(); f.invoke(); const timer = [...f.timers.values()][0]; f.invoke();
  assert.equal(f.timers.size, 0); f.atMs += 20; timer.callback();
  assert.equal(f.calls, 0); assert.equal(f.adapter.snapshot().scheduler.failures.collision, 1);
});
await check('method replacement during original call is preserved and recorded as restore failure', () => {
  const f = fixture(); const replacement = () => {};
  f.invoke(() => { f.channel.send(f.wire); f.channel.send = replacement; });
  assert.equal(f.channel.send, replacement); assert.equal(f.adapter.snapshot().failures.restore, 1);
  assert.equal(f.adapter.snapshot().valid, false); assert.equal(f.timers.size, 0);
});
await check('nonconfigurable method invokes original once while marking installation invalid', () => {
  const f = fixture(); Object.defineProperty(f.channel, 'send', { value: f.prototype.send, configurable: false });
  f.invoke(); assert.equal(f.calls, 1); assert.equal(f.adapter.snapshot().failures.installation, 1);
});
await check('original callback throw retains identity and restoration', () => {
  const f = fixture(), reason = Symbol('bridge');
  assert.throws(() => f.invoke(() => { throw reason; }), value => value === reason);
  f.restored(); assert.equal(f.adapter.snapshot().valid, true);
});
await check('10000 sequential acknowledgements keep one timer and no history', () => {
  const f = fixture();
  for (let i = 0; i < 10000; i++) { f.invoke(); assert.equal(f.timers.size, 1); f.fire(); }
  f.adapter.invalidate(); const state = f.adapter.snapshot();
  assert.equal(state.actual.succeeded, 10000); assert.equal(state.scheduler.counts.scheduled, 10000);
  assert.equal(state.complete, true); assert.equal(JSON.stringify(state).includes(f.wire), false); report.capacity = state;
});
await check('final-authority-reentrant-invalidation-cannot-reach-the-original-native-method', () => {
  let probes = 0;
  const f = fixture({ current(f) { if (++probes === 3) f.adapter.invalidate(); return true; } });
  f.invoke(); f.fire(); assert.equal(probes, 3); assert.equal(f.calls, 0);
  assert.equal(f.adapter.snapshot().actual.invoked, 0);
});
await check('partial-host-installation-changing-the-method-before-throw-keeps-restore-invalid', () => {
  const f = fixture(), foreign = () => {}; let installing = true;
  const channel = new Proxy(f.channel, { defineProperty(target, name, descriptor) {
    if (name === 'send' && installing) {
      installing = false; Reflect.defineProperty(target, name, { ...descriptor, value: foreign }); throw Error('host partial install');
    }
    return Reflect.defineProperty(target, name, descriptor);
  } });
  const envelope = { ...f.envelope, binding: { ...f.binding, channel } };
  const adapter = createTransferProductAckMeasurement(envelope);
  adapter.invoke(f.wire, () => channel.send(f.wire));
  assert.equal(channel.send, foreign); assert.equal(adapter.snapshot().failures.installation, 1);
  assert.equal(adapter.snapshot().failures.restore, 1);
});
await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ output, passed: report.passed, checks: report.checks.length }));
if (!report.passed) process.exitCode = 1;
