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
const replaceSource = source.slice(source.indexOf('function replace('), source.indexOf('\nreplace(Blob.prototype'));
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
    for (const rejected of [false, true]) {
      const reason = new Error('native-close-fixture');
      let resolve, reject, reactions = 0;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      const then = promise.then;
      promise.then = function (...args) { reactions++; return Reflect.apply(then, this, args); };
      class Stream { close() { return promise; } }
      const stream = new Stream(), transfer = {}, handle = {};
      const counts = { nativeClose: 0 }, timing = { invokedAtMs: null, settledAtMs: null, status: null };
      const install = new Function('originals', 'requireExact', 'FileSystemWritableFileStream', 'directions', 'invocation', 'streamHandles', 'counts', 'window', 'nativeCloseTiming', replaceSource + source.slice(start, end));
      install([], value => assert.ok(value), Stream, [{ transfer, stream, handle }], { name: 'save-close', context: { transfer } }, new Map([[stream, handle]]), counts, { __transferProcessMeasurement: enabled }, timing);
      assert.equal(stream.close(), promise); assert.equal(reactions, Number(enabled));
      if (rejected) reject(reason); else resolve();
      if (rejected) await assert.rejects(promise, error => error === reason); else await promise;
      assert.equal(timing.status, enabled ? rejected ? 'rejected' : 'resolved' : null);
      if (enabled) assert.ok(timing.settledAtMs >= timing.invokedAtMs);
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
    'document', 'originals', 'let measurement, mountOwner, restored = false, reinstallationFailed = false; const ackDelayMs = 30, exact = true, installedDescriptors = []; '
    + 'const sources = [], directions = [], peers = []; let selected, mountSignal, saveSignal, socket; '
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
