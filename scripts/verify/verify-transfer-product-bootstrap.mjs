import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const out = path.resolve('output/transfer-product-bootstrap', 'run-' + process.pid);
await mkdir(out, { recursive: true });
const source = await readFile('scripts/verify/transfer-product-bootstrap-probe.mjs', 'utf8');
const report = { passed: true, checks: [] };
async function check(name, call) {
  try { await call(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
await check('calibration-explicit-boolean-enables-zero-delay-with-default-thirty-preserved', () => {
  const configuration = source.slice(source.indexOf('const calibration ='), source.indexOf('\nconst nativeCloseTiming'));
  const read = new Function('window', configuration + '; return { calibration, ackDelayMs };');
  assert.deepEqual(read({}), { calibration: false, ackDelayMs: 30 });
  assert.deepEqual(read({ __transferProcessCalibration: 'true' }), { calibration: false, ackDelayMs: 30 });
  assert.deepEqual(read({ __transferProcessCalibration: true }), { calibration: true, ackDelayMs: 0 });
  assert.deepEqual(read({ __transferProcessCalibration: true, __transferProcessDelayCase: { ackDelayMs: 100, writeDelayMs: 25 } }),
    { calibration: true, ackDelayMs: 100 });
  assert.throws(() => read({ __transferProcessDelayCase: { ackDelayMs: -1 } }), TypeError);
});
await check('selected-path-stats-projects-native-fields-missing-values-and-throttles-original-PC', async () => {
  const start = source.indexOf('  async readStats() {');
  const end = source.indexOf('  stop: () => measurement.stop()', start);
  let nowMs = 2000, calls = 0;
  const reports = new Map([
    ['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
    ['pair', { id: 'pair', localCandidateId: 'local', remoteCandidateId: 'remote', state: 'succeeded',
      nominated: true, timestamp: 1234, currentRoundTripTime: 0.002 }],
    ['local', { candidateType: 'host', protocol: 'udp', address: 'excluded-private-address' }],
    ['remote', { candidateType: 'host', protocol: 'udp' }],
  ]);
  const peer = { id: 'peer', pc: { async getStats() { calls++; return reports; } } };
  const api = new Function('peers', 'retiringPeers', 'performance', 'window',
    'let statsReadAtMs = -Infinity, statsBusy = false; return {' + source.slice(start, end) + '};')(
    [peer], new WeakSet(), { now: () => nowMs, timeOrigin: 1000 }, { __transferProcessRealmId: 'realm' });
  const first = await api.readStats();
  assert.equal(first.peers[0].pairId, 'pair');
  assert.equal(first.peers[0].currentRoundTripTimeSeconds, 0.002);
  assert.deepEqual(first.peers[0].missing, []);
  assert.equal(JSON.stringify(first).includes('excluded-private-address'), false);
  assert.equal((await api.readStats()).reason, 'period');
  assert.equal(calls, 1);
  nowMs += 1000;
  reports.delete('transport');
  const missing = await api.readStats();
  assert.equal(missing.peers[0].pairId, null);
  assert.ok(missing.peers[0].missing.includes('currentRoundTripTimeSeconds'));
  assert.equal(calls, 2);
});
await check('delay-sizes-retain-diagnostic-cap-and-declare-baseline-steady-gap', async () => {
  const { TRANSFER_DELAY_CASES, delayCaseSize } = await import('./transfer-product-measurement-browser.mjs');
  assert.equal(TRANSFER_DELAY_CASES.length, 6);
  for (const configuration of TRANSFER_DELAY_CASES) {
    const result = delayCaseSize(configuration);
    assert.equal(result.sizeBytes % 16356, 0);
    assert.ok(result.sizeBytes > 0 && result.sizeBytes <= 100000000);
    assert.equal(result.estimatedPayloadMs >= 30000, configuration.id !== 'baseline');
  }
});
await check('progressive-sizes-and-complete-budgets-preserve-original-lease', async () => {
  const { TRANSFER_PROGRESSIVE_CASES, progressiveCaseBudget } = await import('./transfer-product-measurement-browser.mjs');
  assert.deepEqual(TRANSFER_PROGRESSIVE_CASES.map(item => item.sizeBytes), [16777216, 100000000, 100000000, 1000000000, 1000000000]);
  for (const item of TRANSFER_PROGRESSIVE_CASES) {
    const budget = progressiveCaseBudget(item);
    assert.equal(item.ackDelayMs, 0);
    assert.ok(budget.caseBudgetMs > budget.estimatedPayloadMs + 120000);
    assert.ok(budget.caseBudgetMs + 60000 < 3600000);
  }
  assert.ok(TRANSFER_PROGRESSIVE_CASES[1].sizeBytes % 16356 > 0, 'retain the exact partial final chunk');
  assert.throws(() => progressiveCaseBudget({ sizeBytes: 20000000000, writeDelayMs: 25 }));
});
await check('resume-long-requires-real-hour-original-claims-expiry-and-registered-refresh', async () => {
  const { resumeContinuityPlan } = await import('./transfer-product-measurement-browser.mjs');
  const long = resumeContinuityPlan('resume-long');
  assert.equal(long.sizeBytes, 1073741824);
  assert.equal(long.chunks, 65649);
  assert.equal(long.minimumPayloadMs, 3938940);
  assert.ok(long.minimumPayloadMs > long.initialClaimsSeconds * 1000);
  assert.ok(long.refreshAfterMs < 3600000 && long.refreshAfterMs > long.disconnectAfterMs);
  assert.ok(long.caseBudgetMs > long.minimumPayloadMs + 120000);
  assert.equal(long.realHourRequired, true);
  assert.equal(long.ackDelayMs, 0);
  const smoke = resumeContinuityPlan('resume-smoke');
  assert.equal(smoke.realHourRequired, false);
  assert.ok(smoke.minimumPayloadMs > smoke.initialClaimsSeconds * 1000);
  assert.ok(smoke.refreshAfterMs > smoke.disconnectAfterMs);
  assert.ok(smoke.refreshAfterMs < smoke.initialClaimsSeconds * 500);
  assert.equal(resumeContinuityPlan('calibration'), null);
});
await check('matched-control-requires-successful-exact-file-evidence-and-actual-text-counts', async () => {
  const { textControlPlan } = await import('./transfer-product-measurement-browser.mjs');
  const reference = { step: 'S110', passed: true, cases: [{ passed: true, sampleId: '16m-baseline', sizeBytes: 16777216,
    sourceBefore: {}, received: {}, configuration: { ackDelayMs: 0, writeDelayMs: 0 }, textWorkerStartedAfterTransferMs: 2000,
    text: [0, 1].map(direction => ({ direction, submitted: 3 - direction, acknowledged: 3 - direction })) }],
    phases: [{ name: 'transfer', sampleId: '16m-baseline', completed: true, startedAtMs: 1000, finishedAtMs: 8000 },
      { name: 'close-hash', sampleId: '16m-baseline', completed: true, startedAtMs: 8000, finishedAtMs: 9000 }] };
  assert.deepEqual(textControlPlan(reference).submitted, [3, 2]);
  assert.equal(textControlPlan(reference).durationMs, 7000);
  assert.equal(textControlPlan(reference).closeHashDurationMs, 1000);
  const slow = structuredClone(reference); slow.cases[0].configuration.writeDelayMs = 25;
  assert.equal(textControlPlan(slow).referenceConfiguration.writeDelayMs, 25);
  for (const mutate of [value => value.passed = false, value => value.cases[0].sizeBytes = 0,
    value => value.cases[0].text[0].acknowledged = 0, value => value.cases[0].configuration.writeDelayMs = 100,
    value => value.phases[0].completed = false, value => value.cases[0].textWorkerStartedAfterTransferMs = NaN]) {
    const invalid = structuredClone(reference); mutate(invalid);
    assert.throws(() => textControlPlan(invalid));
  }
});
await check('browser-delay-minimum-rearms-early-clock-ticks-and-cancels-one-owned-timer', () => {
  const start = source.indexOf('const timerScheduling =');
  const end = source.indexOf('\nfunction requireExact(', start);
  let nowMs = 100, calls = 0, handle = 0;
  const timers = new Map();
  const window = { setTimeout(callback, ms) { const id = ++handle; timers.set(id, { callback, ms }); return id; },
    clearTimeout(id) { timers.delete(id); } };
  const api = new Function('window', 'performance', 'requireExact', source.slice(start, end)
    + '; return { scheduleAtMinimum, cancelMinimumTimer, timerScheduling };')(window, { now: () => nowMs },
    value => assert.ok(value));
  const fire = () => { const [id, timer] = timers.entries().next().value; timers.delete(id); timer.callback(); return timer.callback; };
  const first = api.scheduleAtMinimum(() => calls++, 5);
  nowMs = 104.9;
  fire();
  assert.equal(calls, 0); assert.equal(timers.size, 1); assert.equal(api.timerScheduling.rearmed, 1);
  nowMs = 105;
  const stale = fire(); stale();
  assert.equal(calls, 1); assert.equal(timers.size, 0); assert.equal(api.timerScheduling.pending, 0);
  api.cancelMinimumTimer(first);
  const second = api.scheduleAtMinimum(() => calls++, 25);
  nowMs = 129.9; fire();
  assert.equal(timers.size, 1);
  api.cancelMinimumTimer(second);
  assert.equal(timers.size, 0); assert.equal(calls, 1);
  assert.equal(api.timerScheduling.pending, 0); assert.equal(api.timerScheduling.peakPending, 1);
});
await check('browser-delay-rearm-failure-releases-own-slot-before-failing-outer-observer', () => {
  const start = source.indexOf('const timerScheduling =');
  const end = source.indexOf('\nfunction requireExact(', start);
  let nowMs = 100, callback, sets = 0;
  const window = { setTimeout(fn) { if (++sets === 2) throw new Error('timer-failure'); callback = fn; return 1; } };
  const reason = new Error('outer-stop-failure');
  const api = new Function('window', 'performance', 'requireExact', source.slice(start, end)
    + '; return { scheduleAtMinimum, timerScheduling };')(window, { now: () => nowMs },
    () => { throw reason; });
  const slot = api.scheduleAtMinimum(() => assert.fail('native call'), 5);
  nowMs = 104.9;
  assert.throws(callback, error => error === reason);
  assert.equal(slot.live, false); assert.equal(slot.callback, null); assert.equal(slot.handle, null);
  assert.equal(api.timerScheduling.pending, 0); assert.equal(api.timerScheduling.cancelled, 1);
});
const replaceSource = source.slice(source.indexOf('function replace('), source.indexOf('\nreplace(Blob.prototype'));
await check('delayed-native-write-requires-exact-pending-owner-generation-size-and-one-invocation', () => {
  const start = source.indexOf("replace(FileSystemWritableFileStream.prototype, 'write'");
  const end = source.indexOf("\nreplace(FileSystemWritableFileStream.prototype, 'close'", start);
  for (const fault of [null, 'generation', 'size', 'duplicate', 'inactive', 'missing']) {
    class Stream { write() { return Promise.resolve(); } }
    const stream = new Stream(), handle = {}, bytes = new Uint8Array(7);
    const identity = { realmId: 'realm', memberId: 'member', peerId: 'peer', transferId: 'transfer',
      sourceId: null, sinkId: 'sink', generation: 'generation' };
    const owner = { stream, handle, signal: { aborted: false }, sink: {},
      transfer: { live: fault !== 'inactive', state: 'transferring', direction: 'receive' },
      pendingWrite: fault === 'missing' ? null : { identity, sizeBytes: fault === 'size' ? 8 : 7,
        nativeInvoked: fault === 'duplicate', inputs: new WeakSet() } };
    const lower = { identity: { ...identity }, generation: fault === 'generation' ? 'wrong' : 'generation',
      live: true, bound: true, phase: 'calling', pendingDelay: 1, pendingPublic: 1, knownNativePending: 1 };
    const failures = [], counts = { nativeWrite: 0 };
    new Function('originals', 'requireExact', 'FileSystemWritableFileStream', 'directions', 'invocation',
      'streamHandles', 'counts', 'writeDelayMs', 'measurement', replaceSource + source.slice(start, end))(
      [], (value, reason) => { if (!value) failures.push(reason); }, Stream, [owner], null,
      new Map([[stream, handle]]), counts, 25, { snapshot: () => ({ save: { owners: [lower] } }) });
    const promise = stream.write(bytes);
    assert.ok(promise instanceof Promise);
    assert.equal(failures.length === 0, fault === null, String(fault));
    assert.equal(counts.nativeWrite, 1);
  }
});
await check('native-sentinel-observer-throw-keeps-exact-native-result-and-original-throw', () => {
  let failures = 0, calls = 0;
  const replace = new Function('originals', 'requireExact', replaceSource + '; return replace;')([], value => { if (!value) failures++; });
  const result = {}, nativeError = new Error('native'), observerError = new Error('observer');
  const target = { success() { calls++; return result; }, failure() { throw nativeError; } };
  replace(target, 'success', () => { throw observerError; });
  replace(target, 'failure', () => { throw observerError; });
  assert.equal(target.success(), result);
  assert.equal(calls, 1); assert.equal(failures, 1);
  assert.throws(() => target.failure(), error => error === nativeError);
});
await check('opt-in-native-close-clock-keeps-original-result-throw-and-disabled-reactions', async () => {
  const start = source.indexOf("replace(FileSystemWritableFileStream.prototype, 'close'");
  const end = source.indexOf("\nreplace(FileSystemWritableFileStream.prototype, 'abort'", start);
  for (const enabled of [false, true]) {
    for (const calibration of [false, true]) {
      for (const rejected of [false, true]) {
        const reason = new Error('native-close-fixture');
        let resolve, reject, reactions = 0;
        const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
        const then = promise.then;
        promise.then = function (...args) { reactions++; return Reflect.apply(then, this, args); };
        class Stream { close() { return promise; } }
        const identity = { realmId: 'measurement-realm', transferId: 'fixture-transfer', sinkId: 'fixture-sink' };
        const stream = new Stream(), transfer = { offer: { transferId: identity.transferId } }, handle = {};
        const counts = { nativeClose: 0 }, timing = { invokedAtMs: null, settledAtMs: null, status: null };
        const install = new Function('originals', 'requireExact', 'FileSystemWritableFileStream', 'directions', 'invocation', 'streamHandles', 'counts', 'window', 'nativeCloseTiming', 'measurement', replaceSource + source.slice(start, end));
        install([], value => assert.ok(value), Stream, [{ transfer, stream, handle }], { name: 'save-close', context: { transfer } }, new Map([[stream, handle]]), counts,
          { __transferProcessMeasurement: enabled, __transferProcessCalibration: calibration, __transferProcessRealmId: 'process-realm' }, timing,
          { snapshot: () => ({ directions: { owners: [{ identity }] } }) });
        assert.equal(stream.close(), promise); assert.equal(reactions, Number(enabled));
        if (rejected) reject(reason); else resolve();
        if (rejected) await assert.rejects(promise, error => error === reason); else await promise;
        assert.equal(timing.status, enabled ? rejected ? 'rejected' : 'resolved' : null);
        if (enabled) assert.ok(timing.settledAtMs >= timing.invokedAtMs);
        if (enabled && calibration) {
          assert.deepEqual(timing.identity, identity); assert.notEqual(timing.identity, identity);
          assert.equal(timing.ordinal, 1); assert.equal(timing.processRealmId, 'process-realm');
          assert.equal(timing.timeOrigin, performance.timeOrigin);
        } else assert.equal(timing.identity, undefined);
      }
    }
  }
  const reason = new Error('native-close-sync');
  class ThrowingStream { close() { throw reason; } }
  let observed = false;
  const replace = new Function('originals', 'requireExact', replaceSource + '; return replace;')([], () => {});
  replace(ThrowingStream.prototype, 'close', () => { observed = true; });
  assert.throws(() => new ThrowingStream().close(), error => error === reason);
  assert.equal(observed, false);
});
await check('calibration-failure-waits-both-original-text-workers-before-teardown', async () => {
  const browser = await readFile('scripts/verify/transfer-product-measurement-browser.mjs', 'utf8');
  const start = browser.indexOf('        const workers = [textWorker(0), textWorker(1)];');
  const end = browser.indexOf('        if (failure) throw failure;', start) + '        if (failure) throw failure;'.length;
  assert.ok(start >= 0 && end > start);
  const run = new Function('textWorker', 'receiver', 'sender', 'sample',
    'return (async () => { let finished = false; const senderIndex = 0, delayCase = null; ' + browser.slice(start, end) + ' })();');
  const reason = new Error('text-worker-failed');
  let finishSecond, settled = false;
  const second = new Promise(resolve => { finishSecond = resolve; });
  const page = { locator: () => ({ waitFor: () => Promise.resolve() }) };
  const pending = run(index => index ? second : Promise.reject(reason), page, page,
    { transferId: 'fixture', identities: [{ sourceId: 'source' }] });
  pending.then(() => { settled = true; }, () => { settled = true; });
  for (let index = 0; index < 20; index++) await Promise.resolve();
  assert.equal(settled, false);
  finishSecond();
  await assert.rejects(pending, error => error === reason);
});
const selectionSource = source.slice(source.indexOf('function selection(event)'), source.indexOf('\nfunction unhandled()'));
await check('selection-bounds-work-before-reading-an-oversized-FileList', () => {
  class Input { type = 'file'; }
  let accesses = 0, failures = 0;
  const files = new Proxy({ length: 100000 }, { get(target, key) {
    if (key === Symbol.iterator) throw new Error('Unbounded iterator');
    if (key === 'length') return target.length;
    accesses++; return {};
  } });
  const counts = { selections: 0, trustedSelections: 0 };
  const run = new Function('HTMLInputElement', 'selectedFiles', 'counts', 'requireExact',
    'let selected = []; ' + selectionSource + '; return { selection, size: () => selected.length };')(
    Input, new WeakSet(), counts, value => { if (!value) failures++; });
  const input = new Input(); input.files = files;
  run.selection({ target: input, isTrusted: true });
  assert.equal(run.size(), 32); assert.equal(accesses, 32); assert.equal(failures, 1);
});
const installSource = source.slice(source.indexOf('function installMeasurement()'), source.indexOf('\ninstallMeasurement();'));
const mountSource = source.slice(source.indexOf('export function mountTransferPage(root)') + 7, source.indexOf('\nfunction restore()'));
const descriptorSource = source.slice(source.indexOf('function sameDescriptor('), source.indexOf('\nfunction replace('));
const restoreSource = source.slice(source.indexOf('function restore()'), source.indexOf('\nwindow.__transferProductBootstrap'));
function mountFixture({ entries = [], failReinstall = false } = {}) {
  const layers = [], counts = { installations: 0, mounts: 0, cleanupCalls: 0, sentinelRestores: 0 };
  const lifecycle = { sequence: 0 }, window = { addEventListener() {}, removeEventListener() {} };
  const install = () => {
    if (failReinstall && layers.length) throw new Error('Injected lower installation failure');
    const layer = { state: { stopping: false, complete: true, restored: true }, snapshot() { return this.state; },
      stop() { this.state.stopping = true; },
      setTeardown(call) { assert.equal(this.teardown, undefined); this.teardown = call; } };
    layers.push(layer); return layer;
  };
  const fixture = new Function('installTransferProductMeasurement', 'window', 'counts', 'lifecycle', 'mountProductPage',
    'document', 'originals', 'let measurement, mountOwner, restored = false, reinstallationFailed = false; const ackDelayMs = 30, writeDelayMs = 0, delayCase = null, exact = true, installedDescriptors = []; '
    + 'const sources = [], directions = [], peers = []; let selected, mountSignal, saveSignal, socket, resumeBaseline; '
    + 'const guardKey = Symbol.for("test.bootstrap.guard"); function selection() {} function unhandled() {} '
    + 'function requireExact(value) { if (!value) measurement.stop(); } '
    + descriptorSource + '\n' + installSource + '\n' + mountSource + '\n' + restoreSource + '\ninstallMeasurement(); return { mountTransferPage, restore, '
    + 'setCleanup(value) { mountOwner = { ordinal: counts.mounts + 1, cleanup: value }; }, markRestored() { restored = true; }, '
    + 'failed: () => reinstallationFailed, restored: () => restored };')(
    install, window, counts, lifecycle, root => { root.duringMount?.(); return root.cleanup; }, { addEventListener() {}, removeEventListener() {} }, entries);
  return { ...fixture, layers, counts, lifecycle, window };
}
await check('remount-keeps-original-synchronous-cleanup-and-one-teardown-binding-per-installation', async () => {
  const fixture = mountFixture();
  let first = 0, second = 0, later = 0;
  const a = { cleanup() { first++; } }, b = { cleanup() { second++; } };
  assert.equal(fixture.mountTransferPage(a), a.cleanup);
  assert.equal(fixture.mountTransferPage(b), b.cleanup);
  assert.equal(fixture.counts.installations, 1); assert.equal(fixture.counts.mounts, 2);
  const pending = fixture.layers[0].teardown();
  assert.equal(second, 0); assert.equal(fixture.lifecycle.teardownMount, 2);
  fixture.setCleanup(() => { later++; });
  await pending;
  assert.equal(first, 0); assert.equal(second, 1); assert.equal(later, 0);
  assert.equal(fixture.counts.cleanupCalls, 1);
});
await check('reinstallation-requires-complete-old-layer-and-absent-guard', () => {
  const fixture = mountFixture(); fixture.markRestored();
  fixture.layers[0].state.complete = false;
  assert.throws(() => fixture.mountTransferPage({}), /incomplete/);
  fixture.layers[0].state.complete = true;
  fixture.window[Symbol.for('test.bootstrap.guard')] = {};
  assert.throws(() => fixture.mountTransferPage({}), /incomplete/);
  delete fixture.window[Symbol.for('test.bootstrap.guard')];
  const root = { cleanup() {} };
  assert.equal(fixture.mountTransferPage(root), root.cleanup);
  assert.equal(fixture.layers.length, 2); assert.equal(fixture.counts.installations, 2);
});
await check('synchronous-stop-inside-mount-owns-the-cleanup-returned-by-that-mount', async () => {
  const fixture = mountFixture();
  let called = 0, pending;
  const root = { duringMount() { pending = fixture.layers[0].teardown(); }, cleanup() { called++; } };
  assert.equal(fixture.mountTransferPage(root), root.cleanup);
  assert.equal(called, 0);
  await pending;
  assert.equal(called, 1); assert.equal(fixture.lifecycle.teardownMount, 1);
});
await check('owned-teardown-forwards-only-pagehide-and-keeps-original-cleanup-result-through-the-owned-microtask', async () => {
  for (const args of [[], ['pagehide']]) {
    const fixture = mountFixture(), calls = [];
    let resolve, settled = false;
    const value = {}, original = new Promise(yes => { resolve = yes; });
    const root = { cleanup(...received) { calls.push(received); return original; } };
    assert.equal(fixture.mountTransferPage(root), root.cleanup);
    const pending = fixture.layers[0].teardown(...args);
    pending.then(() => { settled = true; });
    assert.deepEqual(calls, []);
    await Promise.resolve();
    assert.deepEqual(calls, [args]);
    assert.equal(settled, false);
    resolve(value);
    assert.equal(await pending, value);
    assert.equal(fixture.counts.cleanupCalls, 1);
  }
});
await check('late-descriptor-conflict-prevents-all-reinstallation-mutations', () => {
  const target = { first() {}, second() {} };
  const entries = ['first', 'second'].map(name => ({ target, name, descriptor: Object.getOwnPropertyDescriptor(target, name), wrapper() {} }));
  const fixture = mountFixture({ entries }); fixture.markRestored();
  Object.defineProperty(target, 'second', { writable: false });
  assert.throws(() => fixture.mountTransferPage({}), /descriptor changed/);
  assert.deepEqual(Object.getOwnPropertyDescriptor(target, 'first'), entries[0].descriptor);
  assert.equal(Object.getOwnPropertyDescriptor(target, 'second').writable, false);
  assert.equal(fixture.counts.installations, 1);
});
await check('lower-reinstallation-throw-retains-unresolved-ownership-and-refuses-next-mount', () => {
  const fixture = mountFixture({ failReinstall: true }); fixture.markRestored();
  assert.throws(() => fixture.mountTransferPage({}), /Injected lower/);
  assert.equal(fixture.failed(), true);
  assert.throws(() => fixture.mountTransferPage({}), /unresolved ownership/);
  assert.equal(fixture.counts.mounts, 0);
});
await check('restore-requires-lower-restoration-and-preserves-all-descriptors-on-late-conflict', () => {
  const target = { first() {}, second() {} };
  const entries = ['first', 'second'].map(name => ({ target, name, descriptor: Object.getOwnPropertyDescriptor(target, name), wrapper() {} }));
  const fixture = mountFixture({ entries });
  for (const entry of entries) Object.defineProperty(target, entry.name, { ...entry.descriptor, value: entry.wrapper });
  fixture.layers[0].state.restored = false;
  assert.throws(() => fixture.restore(), /Lower descriptors/);
  fixture.layers[0].state.restored = true;
  const foreign = () => {};
  Object.defineProperty(target, 'second', { ...entries[1].descriptor, value: foreign });
  assert.throws(() => fixture.restore(), /sentinel descriptor changed/);
  assert.equal(target.first, entries[0].wrapper); assert.equal(target.second, foreign);
  assert.equal(fixture.restored(), false); assert.equal(fixture.counts.sentinelRestores, 0);
});
await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ reportPath: path.join(out, 'report.json'), passed: report.passed, checks: report.checks.length }));
if (!report.passed) process.exitCode = 1;
