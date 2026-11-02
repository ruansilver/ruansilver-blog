import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createTransferAckScheduler } from './transfer-ack-scheduler.mjs';

const output = path.resolve('output/transfer-ack-scheduler', 'run-' + process.pid + '-' + crypto.randomUUID());
await mkdir(output, { recursive: true });
const identity = { realmId: 'realm-1', memberId: 'self-1', peerId: 'peer-2', transferId: '00000000-0000-4000-8000-000000000001' };
const frame = (writtenBytes = 16356, extra = {}) => JSON.stringify({ version: 1, type: 'file-ack', transferId: identity.transferId, writtenBytes, ...extra });
const report = { step: 'S119', passed: true, method: 'Unconnected deterministic scheduler sentinels; no browser, product lifecycle, throughput or process memory acceptance.', checks: [] };
async function check(name, run) {
  try { await run(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
function harness(options = {}) {
  let atMs = 100, callback = null, live = 0, peak = 0, sets = 0, clears = 0, sends = 0;
  const channel = { readyState: 'open' };
  const timer = {};
  const scheduler = createTransferAckScheduler(identity, channel, { delayMs: 25, now: () => atMs,
    isCurrent: (owner, actual, written) => owner.transferId === identity.transferId && actual === channel && written === 16356,
    setTimer(fn, delay) { assert.equal(delay, 25); assert.equal(live, 0); callback = fn; sets++; live++; peak = Math.max(peak, live); return timer; },
    clearTimer(id) { assert.equal(id, timer); clears++; live = 0; },
    ...options });
  const native = function (wire) { assert.equal(this, channel); assert.equal(wire, frame()); sends++; };
  return { scheduler, channel, native, advance(value) { atMs = value; },
    fire() { const fn = callback; live = 0; callback = null; fn(); },
    late() { return callback; }, stats: () => ({ live, peak, sets, clears, sends }) };
}
await check('zero delay preserves stack/receiver/args/return and creates no timer', () => {
  const c = {}, marker = {}, value = Promise.resolve(marker), arg = new Uint8Array([1]);
  let stage = 0, called = 0;
  const s = createTransferAckScheduler(identity, c, { delayMs: 0, isCurrent() { throw new Error('No authority work at baseline'); },
    now() { throw new Error('No clock at baseline'); }, setTimer() { throw new Error('No timer'); } });
  const args = [arg, marker];
  function native(a, b) { assert.equal(stage, 0); assert.equal(this, c); assert.equal(a, arg); assert.equal(b, marker); called++; return value; }
  assert.equal(s.send(native, c, args), value); stage++; assert.equal(called, 1);
  s.invalidate(); assert.equal(s.snapshot().complete, true); assert.equal(s.snapshot().counts.nativeSucceeded, 1);
});
await check('zero native throws preserve every exact value and record no success', () => {
  for (const reason of [{ private: 'sentinel' }, undefined, null, NaN, Symbol('reason')]) {
    const h = harness({ delayMs: 0 }); let caught = false;
    try { h.scheduler.send(() => { throw reason; }, h.channel, [frame()]); }
    catch (error) { caught = true; assert.ok(Object.is(error, reason)); }
    assert.equal(caught, true); const s = h.scheduler.snapshot();
    assert.equal(s.counts.nativeThrew, 1); assert.equal(s.counts.nativeSucceeded, 0); assert.equal(s.valid, false);
    assert.equal(JSON.stringify(s).includes('sentinel'), false);
  }
});
await check('zero calls after invalidation remain transparent but explicitly invalid', () => {
  const h = harness({ delayMs: 0 }); h.scheduler.invalidate();
  assert.equal(h.scheduler.send(() => 42, {}, []), 42);
  assert.equal(h.scheduler.snapshot().failures.closed, 1); assert.equal(h.stats().sets, 0);
});
await check('nonzero send schedules only; actual invocation, elapsed and overshoot separate', () => {
  const h = harness(); assert.equal(h.scheduler.send(h.native, h.channel, [frame()]), undefined);
  let s = h.scheduler.snapshot(); assert.equal(s.pending, 1); assert.equal(s.counts.nativeSucceeded, 0);
  assert.equal(h.stats().sends, 0); h.advance(133); h.fire(); h.scheduler.invalidate(); s = h.scheduler.snapshot();
  assert.equal(s.complete, true); assert.equal(s.counts.scheduled, 1); assert.equal(s.counts.nativeInvoked, 1);
  assert.equal(s.counts.elapsedSumMs, 33); assert.equal(s.counts.overshootSumMs, 8); assert.equal(s.pendingTimers, 0);
});
await check('collision cancels existing slot and never adds a second timer or send', () => {
  const h = harness(); h.scheduler.send(h.native, h.channel, [frame()]); const late = h.late();
  h.scheduler.send(h.native, h.channel, [frame()]); h.advance(200); late();
  const s = h.scheduler.snapshot(); assert.equal(s.failures.collision, 1); assert.equal(s.valid, false);
  assert.equal(s.counts.invalidated, 1); assert.equal(s.counts.nativeInvoked, 0); assert.equal(h.stats().sets, 1);
  assert.equal(h.stats().live, 0);
});
await check('all lifecycle invalidate entrances are idempotent and suppress late callbacks', () => {
  for (const reason of ['cancel', 'reject', 'terminal', 'close', 'error', 'realm', 'dispose']) {
    const h = harness(); h.scheduler.send(h.native, h.channel, [frame()]); const late = h.late();
    h.scheduler.invalidate(reason); h.scheduler.invalidate(reason); h.advance(200); late();
    const s = h.scheduler.snapshot(); assert.equal(s.complete, true); assert.equal(s.counts.invalidated, 1);
    assert.equal(s.counts.nativeInvoked, 0); assert.equal(h.stats().clears, 1);
  }
});
await check('closed channel or changed authoritative identity at firing cannot send', () => {
  for (const mode of ['channel', 'authority', 'throw']) {
    let authorized = true;
    const h = harness({ isCurrent() { if (!authorized && mode === 'throw') throw new Error('private'); return authorized; } });
    h.scheduler.send(h.native, h.channel, [frame()]);
    if (mode === 'channel') h.channel.readyState = 'closed'; else authorized = false;
    h.advance(125); h.fire(); const s = h.scheduler.snapshot();
    assert.equal(s.failures.authority, 1); assert.equal(s.counts.nativeInvoked, 0); assert.equal(s.pending, 0);
  }
});
await check('authority receives frozen full owner, exact channel and writtenBytes twice', () => {
  let calls = 0, actualChannel;
  const h = harness({ isCurrent(owner, channel, written) {
    assert.deepEqual(owner, identity); assert.equal(Object.isFrozen(owner), true);
    if (actualChannel) assert.equal(channel, actualChannel); actualChannel = channel;
    assert.equal(written, 16356); calls++; return true;
  } });
  h.scheduler.send(h.native, h.channel, [frame()]); h.advance(125); h.fire(); h.scheduler.invalidate();
  assert.equal(calls, 2); assert.equal(h.scheduler.snapshot().complete, true);
});
await check('wrong frames, receiver, size and exact fields are rejected without timers', () => {
  const invalid = [null, {}, [], '{}', frame(1.5), frame(-1), frame(Number.MAX_SAFE_INTEGER + 1),
    frame(16356, { transferId: crypto.randomUUID() }), frame(16356, { version: 2 }),
    frame(16356, { extra: 'private' }), frame(16356, { type: 'file-cancel' }), ' '.repeat(2049), 'é' + frame()];
  for (const wire of invalid) {
    const h = harness(); h.scheduler.send(h.native, h.channel, [wire]);
    assert.equal(h.scheduler.snapshot().failures.frame, 1); assert.equal(h.stats().sets, 0);
  }
  for (const args of [[], [frame(), {}]]) {
    const h = harness(); h.scheduler.send(h.native, h.channel, args); assert.equal(h.stats().sets, 0);
  }
  const h = harness(); h.scheduler.send(h.native, {}, [frame()]); assert.equal(h.scheduler.snapshot().failures.frame, 1);
});
await check('early timer, clock reversal/throw/nonfinite and unsafe clock fail explicitly', () => {
  const early = harness(); early.scheduler.send(early.native, early.channel, [frame()]); early.advance(124); early.fire();
  assert.equal(early.scheduler.snapshot().failures.early, 1); assert.equal(early.stats().sends, 0);
  for (const value of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const h = harness(); h.scheduler.send(h.native, h.channel, [frame()]); h.advance(value); h.fire();
    assert.equal(h.scheduler.snapshot().failures.clock, 1); assert.equal(h.stats().sends, 0);
  }
  const h = harness({ now() { throw new Error('private'); } }); h.scheduler.send(h.native, h.channel, [frame()]);
  assert.equal(h.scheduler.snapshot().failures.clock, 1); assert.equal(h.stats().sets, 0);
});
await check('delayed original throw is a measurement failure and never native success', () => {
  const h = harness(); h.scheduler.send(() => { throw new Error('private-error'); }, h.channel, [frame()]);
  h.advance(125); assert.doesNotThrow(() => h.fire()); const s = h.scheduler.snapshot();
  assert.equal(s.failures.native, 1); assert.equal(s.counts.nativeInvoked, 1); assert.equal(s.counts.nativeThrew, 1);
  assert.equal(s.counts.nativeSucceeded, 0); assert.equal(s.complete, false); assert.equal(JSON.stringify(s).includes('private-error'), false);
});
await check('authority reentry cannot overwrite reservation; invalidation at either probe suppresses send', () => {
  for (const phase of [1, 2]) {
    let probes = 0;
    const h = harness({ isCurrent() { probes++; if (probes === phase) h.scheduler.invalidate(); return true; } });
    h.scheduler.send(h.native, h.channel, [frame()]);
    if (phase === 2) { h.advance(125); h.fire(); }
    assert.equal(h.stats().sends, 0); assert.equal(h.scheduler.snapshot().pending, 0);
  }
  let entered = false;
  const h = harness({ isCurrent() { if (!entered) { entered = true; h.scheduler.send(h.native, h.channel, [frame()]); } return true; } });
  h.scheduler.send(h.native, h.channel, [frame()]);
  assert.equal(h.scheduler.snapshot().failures.collision, 1); assert.equal(h.stats().sets, 0);
});
await check('native synchronous reentry gets one fresh slot and old callback cannot resend', () => {
  const h = harness(); let sent = 0;
  function native() { sent++; if (sent === 1) h.scheduler.send(native, h.channel, [frame()]); }
  h.scheduler.send(native, h.channel, [frame()]); const old = h.late(); h.advance(125); h.fire();
  old(); assert.equal(sent, 1); assert.equal(h.scheduler.snapshot().pending, 1);
  h.advance(150); h.fire(); h.scheduler.invalidate(); assert.equal(sent, 2); assert.equal(h.scheduler.snapshot().complete, true);
});
await check('timer install/cleanup failures invalidate with unknown cleanup explicitly reported', () => {
  const h = harness({ setTimer() { throw new Error('timer'); } });
  h.scheduler.send(h.native, h.channel, [frame()]); let s = h.scheduler.snapshot();
  assert.equal(s.failures.timer, 1); assert.equal(s.timerUncertain, true); assert.equal(s.complete, false);
  const b = harness({ clearTimer() { throw new Error('cleanup'); } });
  b.scheduler.send(b.native, b.channel, [frame()]); const late = b.late(); b.scheduler.invalidate(); b.advance(200); late();
  s = b.scheduler.snapshot(); assert.equal(s.failures.cleanup, 1); assert.equal(s.timerUncertain, true);
  assert.equal(s.counts.nativeInvoked, 0); assert.equal(s.complete, false);
});
await check('100000 sequential sends have fixed single-slot capacity and full aggregate counts', () => {
  const h = harness();
  for (let i = 0; i < 100000; i++) {
    h.advance(100 + i * 25); h.scheduler.send(h.native, h.channel, [frame()]);
    h.advance(125 + i * 25); h.fire();
  }
  h.scheduler.invalidate(); const s = h.scheduler.snapshot();
  assert.equal(s.complete, true); assert.equal(s.counts.nativeSucceeded, 100000);
  assert.equal(s.counts.scheduled, 100000); assert.equal(s.counts.elapsedCount, 100000);
  assert.equal(s.counts.elapsedSumMs, 2500000); assert.equal(s.counts.overshootSumMs, 0);
  assert.equal(h.stats().peak, 1); assert.equal(h.stats().live, 0); assert.equal(s.pending, 0);
  assert.equal(JSON.stringify(s).includes(frame()), false);
  const copy = h.scheduler.snapshot(); copy.counts.scheduled = -1; copy.identity.realmId = 'changed';
  assert.equal(h.scheduler.snapshot().counts.scheduled, 100000); assert.equal(h.scheduler.snapshot().identity.realmId, identity.realmId);
  report.capacity = s;
});
await check('invalid factory identity/delay/callback cannot create a scheduler', () => {
  for (const delayMs of [-1, NaN, Infinity, 0.1, 2147483648]) {
    assert.throws(() => createTransferAckScheduler(identity, {}, { delayMs, isCurrent: () => true }), TypeError);
  }
  assert.throws(() => createTransferAckScheduler({ ...identity, peerId: 'x'.repeat(129) }, {}, { isCurrent: () => true }), TypeError);
  assert.throws(() => createTransferAckScheduler(identity, {}, {}), TypeError);
});
await check('final invocation timestamp includes authority work', () => {
  let probes = 0, sentAt;
  const h = harness({ isCurrent() { if (++probes === 2) h.advance(225); return true; } });
  h.scheduler.send(() => { sentAt = 225; }, h.channel, [frame()]);
  h.advance(125); h.fire(); h.scheduler.invalidate();
  assert.equal(sentAt, 225); assert.equal(h.scheduler.snapshot().counts.elapsedSumMs, 125);
  assert.equal(h.scheduler.snapshot().counts.overshootSumMs, 100);
});
await check('authority closing channel before invocation prevents native send', () => {
  let probes = 0;
  const h = harness({ isCurrent() { if (++probes === 2) h.channel.readyState = 'closed'; return true; } });
  h.scheduler.send(h.native, h.channel, [frame()]); h.advance(125); h.fire();
  assert.equal(h.stats().sends, 0); assert.equal(h.scheduler.snapshot().valid, false);
});
await check('invalidation or collision during timer installation cleans returned timer exactly once', () => {
  for (const mode of ['invalidate', 'collision']) {
    let live = 0, clears = 0, callback;
    const h = harness({ setTimer(fn) {
      callback = fn; live++;
      if (mode === 'invalidate') h.scheduler.invalidate();
      else h.scheduler.send(h.native, h.channel, [frame()]);
      return 73;
    }, clearTimer(id) { assert.equal(id, 73); clears++; live--; } });
    h.scheduler.send(h.native, h.channel, [frame()]);
    assert.equal(live, 0); assert.equal(clears, 1);
    h.advance(200); callback(); assert.equal(h.stats().sends, 0);
    const s = h.scheduler.snapshot(); assert.equal(s.pending, 0); assert.equal(s.counts.invalidated, 1);
    assert.equal(s.complete, mode === 'invalidate');
  }
});
await check('validated scalar ACK is captured once before external authority can mutate arguments', () => {
  const original = frame(), args = [original]; let sent;
  const h = harness({ isCurrent() { args[0] = 'x'.repeat(1000000); return true; } });
  h.scheduler.send((wire) => { sent = wire; }, h.channel, args); h.advance(125); h.fire(); h.scheduler.invalidate();
  assert.equal(sent, original); assert.equal(h.scheduler.snapshot().complete, true);
});
await check('canonical ACK guard rejects duplicate fields or hidden overwritten control strings', () => {
  const h = harness(); const duplicate = frame().replace('{', '{"type":"private-payload",');
  h.scheduler.send(h.native, h.channel, [duplicate]);
  assert.equal(h.scheduler.snapshot().failures.frame, 1); assert.equal(h.stats().sets, 0);
});
await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ ...report, output }, null, 2));
if (!report.passed) process.exitCode = 1;
