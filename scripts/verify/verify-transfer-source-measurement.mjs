import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';
import { build } from 'esbuild';
import { installTransferSourceMeasurement } from './transfer-source-measurement.mjs';

const out = path.resolve('output/transfer-source-measurement', `run-${process.pid}-${crypto.randomUUID()}`);
await mkdir(out, { recursive: true });
const report = { step: 'S122', passed: true, method: 'Sentinels plus isolated headless Chrome, actual disk FileChooser/input.files and native Blob reads. Explicit fixture identities; no product authority, save/GTK/room/TTL/whole-process memory acceptance.', checks: [], resources: {} };
const identity = (i = 1, peer = 'peer-1') => ({ realmId: 'fixture-realm', memberId: 'self-1', peerId: peer,
  transferId: `transfer-${i}`, sourceId: `source-${i}`, sinkId: null });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
async function check(name, run) {
  try { await run(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
function fixture({ read, slice } = {}) {
  const events = new EventTarget(), document = new EventTarget();
  let api, timerCalls = 0, stage = 'invoke', calls = 0;
  class Blob {
    constructor(size = 8) { this.bytes = size; }
    get size() { return this.bytes; }
    slice(...args) { calls++; return slice ? Reflect.apply(slice, this, args) : new Blob((args[1] ?? 8) - (args[0] ?? 0)); }
    arrayBuffer(...args) { calls++; return read ? Reflect.apply(read, this, args) : Promise.resolve(new ArrayBuffer(this.bytes)); }
  }
  class File extends Blob {}
  class Input { type = 'file'; constructor(files) { this.files = files; } }
  const scope = { Blob, File, HTMLInputElement: Input, document, performance: { now: () => 25 },
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    setTimeout() { timerCalls++; throw new Error('Unexpected timer'); } };
  const originalSlice = Object.getOwnPropertyDescriptor(Blob.prototype, 'slice');
  const originalRead = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer');
  const file = new File();
  function select(files = [file]) {
    const event = new Event('change'); Object.defineProperty(event, 'target', { value: new Input(files) }); document.dispatchEvent(event);
  }
  api = installTransferSourceMeasurement(scope); select();
  return { api, scope, file, select, events, Blob, originalSlice, originalRead,
    get timerCalls() { return timerCalls; }, get calls() { return calls; },
    stop() { api.stop(); assert.deepEqual(Object.getOwnPropertyDescriptor(Blob.prototype, 'slice'), originalSlice);
      assert.deepEqual(Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer'), originalRead); return api.snapshot(); } };
}

await check('original stack/receiver/arguments/Blob/Promise and zero timers', async () => {
  const d = deferred(), marker = {}, blobMarker = {}, args = [1, 5, marker]; let f, blob, callStage = 'before', seen = 0;
  f = fixture({ slice(...actual) { assert.equal(this, f.file); assert.deepEqual(actual, args); assert.equal(actual[2], marker); assert.equal(callStage, 'before'); seen++; return blob; },
    read(...actual) { assert.equal(this, blob); assert.deepEqual(actual, [blobMarker]); assert.equal(actual[0], blobMarker); assert.equal(callStage, 'before'); seen++; return d.promise; } });
  blob = new f.Blob(4); const token = f.api.registerSource(f.file, identity());
  const result = f.api.withSource(token, () => { assert.equal(f.file.slice(...args), blob); return blob.arrayBuffer(blobMarker); });
  assert.equal(result, d.promise); callStage = 'after'; assert.equal(seen, 2); assert.equal(f.api.snapshot().pending, 1);
  const buffer = new ArrayBuffer(4); d.resolve(buffer); assert.equal(await result, buffer); await flush();
  assert.equal(f.timerCalls, 0); assert.equal(f.stop().complete, true);
});
await check('synchronous slice and read throws preserve exact values and restore nested context', async () => {
  for (const kind of ['slice', 'read']) for (const reason of [undefined, null, NaN, Symbol('reason'), {}]) {
    let fail = true;
    const f = fixture({ [kind]() { if (fail) throw reason; return kind === 'slice' ? new f.Blob(1) : Promise.resolve(new ArrayBuffer(1)); } });
    const t = f.api.registerSource(f.file, identity()); let caught = false;
    try { f.api.withSource(t, () => f.file.slice(0, 1).arrayBuffer()); }
    catch (error) { caught = true; assert.ok(Object.is(error, reason)); }
    assert.equal(caught, true); fail = false;
    await f.api.withSource(t, () => f.file.slice(0, 1).arrayBuffer()); await flush();
    assert.equal(f.stop().complete, true);
  }
});
await check('same original File supports distinct source and peer owners with nested restoration', async () => {
  const f = fixture(), a = f.api.registerSource(f.file, identity(1)), b = f.api.registerSource(f.file, identity(2)), c = f.api.registerSource(f.file, identity(1, 'peer-2'));
  let outer, nested;
  f.api.withSource(a, () => { outer = f.file.slice(0, 1); f.api.withSource(b, () => { nested = f.file.slice(0, 2); });
    return f.file.slice(0, 3); });
  await outer.arrayBuffer(); await nested.arrayBuffer(); await f.api.withSource(c, () => f.file.slice(0, 4).arrayBuffer()); await flush();
  const s = f.api.snapshot(); assert.equal(s.owners.length, 3); assert.equal(s.read.inputBytes, 7); assert.equal(s.read.settled, 3);
  assert.equal(s.valid, true); assert.equal(f.stop().complete, true);
});
await check('wrong current owner cannot overwrite original Blob provenance', async () => {
  const f = fixture(), a = f.api.registerSource(f.file, identity(1)), b = f.api.registerSource(f.file, identity(2));
  const blob = f.api.withSource(a, () => f.file.slice(0, 2));
  await f.api.withSource(b, () => blob.arrayBuffer()); await flush();
  const s = f.api.snapshot(); assert.equal(s.valid, false); assert.equal(s.read.started, 0); assert.equal(s.failures.context, 1);
  f.stop();
});
await check('missing/invalid context and unselected or duplicate owner fail measurement, preserve calls', async () => {
  const f = fixture(), token = f.api.registerSource(f.file, identity());
  assert.equal(f.api.registerSource(new f.scope.File(), identity(2)), null);
  assert.equal(f.api.registerSource(f.file, identity()), null);
  assert.equal(f.api.registerSource(f.file, { ...identity(3), sinkId: 'sink' }), null);
  await f.api.withSource({}, () => f.file.slice(0, 1).arrayBuffer());
  await f.file.slice(0, 1).arrayBuffer();
  assert.equal(f.api.withSource(token, () => 27), 27);
  const s = f.stop(); assert.equal(s.valid, false); assert.equal(s.failures.identity, 3); assert.ok(s.failures.context >= 3);
});
await check('selection replacement, overcapacity and exact references; no filename matching', () => {
  const f = fixture(), equalLooking = new f.scope.File();
  assert.equal(f.api.registerSource(equalLooking, identity()), null);
  f.select([equalLooking]); assert.equal(f.api.registerSource(f.file, identity(2)), null);
  assert.ok(f.api.registerSource(equalLooking, identity(2)));
  f.select(new Array(33).fill(f.file)); assert.equal(f.api.snapshot().selectedFiles, 0); assert.equal(f.api.snapshot().failures.selection, 1); f.stop();
});
await check('9 total active/retired owners, collision bypass, late settle cannot free/relabel a new owner', async () => {
  const d = deferred(), f = fixture({ read: () => d.promise });
  const tokens = Array.from({ length: 9 }, (_, i) => f.api.registerSource(f.file, identity(i + 1)));
  assert.ok(tokens.every(Boolean));
  const blob = f.api.withSource(tokens[0], () => f.file.slice(0, 1));
  assert.equal(blob.arrayBuffer(), d.promise); assert.equal(blob.arrayBuffer(), d.promise);
  assert.equal(f.api.releaseSource(tokens[0]), true); assert.equal(f.api.releaseSource(tokens[0]), false);
  assert.equal(f.api.registerSource(f.file, identity(10)), null); assert.equal(f.api.snapshot().owners.length, 9);
  d.resolve(new ArrayBuffer(1)); await d.promise; await flush();
  const replacement = f.api.registerSource(f.file, identity(10)); assert.ok(replacement);
  const s = f.api.snapshot(); assert.equal(s.releasedOwners, 1); assert.equal(s.read.started, 1); assert.equal(s.read.collisions, 0);
  assert.equal(s.valid, false); assert.ok(s.failures.adapter); // S115 collision bypass is invalid, never a second callback.
  f.stop();
});
await check('retired Blob cannot start a new measured read; original Promise still returned', async () => {
  const d = deferred(), f = fixture({ read: () => d.promise }), token = f.api.registerSource(f.file, identity());
  const blob = f.api.withSource(token, () => f.file.slice(0, 1)); f.api.releaseSource(token);
  assert.equal(blob.arrayBuffer(), d.promise); assert.equal(f.api.snapshot().failures.stale, 1);
  d.resolve(new ArrayBuffer(1)); await d.promise; assert.equal(f.stop().read.started, 0);
});
await check('read >16356 bytes bypasses observation with explicit failure and original result', async () => {
  const d = deferred(), f = fixture({ read: () => d.promise }), t = f.api.registerSource(f.file, identity());
  assert.equal(f.api.withSource(t, () => f.file.slice(0, 16357).arrayBuffer()), d.promise);
  assert.equal(f.api.snapshot().failures.readSize, 1); d.resolve(new ArrayBuffer(1)); await d.promise; f.stop();
});
await check('stop/pagehide restores descriptors and listeners; held read blocks reinstallation until observed settle', async () => {
  const d = deferred(), f = fixture({ read: () => d.promise }), token = f.api.registerSource(f.file, identity());
  f.api.withSource(token, () => f.file.slice(0, 1).arrayBuffer());
  assert.throws(() => installTransferSourceMeasurement(f.scope), /already installed/);
  f.events.dispatchEvent(new Event('pagehide')); assert.equal(f.stop().pending, 1);
  assert.throws(() => installTransferSourceMeasurement(f.scope), /already installed/);
  f.select(); assert.equal(f.api.snapshot().selectedFiles, 0);
  d.resolve(new ArrayBuffer(1)); await d.promise; await flush(); assert.equal(f.api.snapshot().complete, true);
  const second = installTransferSourceMeasurement(f.scope); second.stop(); assert.equal(second.snapshot().complete, true);
});
await check('foreign prototype mutation is preserved and restoration explicitly invalid', () => {
  const f = fixture(); function foreign() {}
  Object.defineProperty(f.Blob.prototype, 'slice', { ...f.originalSlice, value: foreign });
  f.api.stop(); assert.equal(f.Blob.prototype.slice, foreign); assert.equal(f.api.snapshot().failures.restore, 1);
});
await check('locked wrapper restore fails closed, restores other method and blocks reinstallation', () => {
  const f = fixture();
  Object.defineProperty(f.Blob.prototype, 'slice', { configurable: false });
  assert.doesNotThrow(() => f.api.stop());
  const s = f.api.snapshot(); assert.equal(s.complete, false); assert.equal(s.failures.restore, 1);
  assert.equal(f.Blob.prototype.arrayBuffer, f.originalRead.value);
  assert.throws(() => installTransferSourceMeasurement(f.scope), /already installed/);
});
await check('concurrent-owner peak has explicit per-owner scope; adapter collision details survive retirement', async () => {
  const d = deferred(), f = fixture({ read: () => d.promise });
  const a = f.api.registerSource(f.file, identity(1)), b = f.api.registerSource(f.file, identity(2));
  const blob = f.api.withSource(a, () => f.file.slice(0, 1)); blob.arrayBuffer(); blob.arrayBuffer();
  f.api.withSource(b, () => f.file.slice(0, 1).arrayBuffer());
  const s = f.api.snapshot(); assert.equal(s.read.inFlight, 2); assert.equal(s.read.perOwnerPeakInFlight, 1);
  assert.equal('peakInFlight' in s.read, false); assert.equal(s.adapterRead.collisions, 1); assert.equal(s.adapterRead.bypassed, 1);
  f.api.releaseSource(a); f.api.releaseSource(b); d.resolve(new ArrayBuffer(1)); await d.promise; await flush();
  const ended = f.stop(); assert.equal(ended.adapterRead.collisions, 1); assert.equal(ended.adapterRead.bypassed, 1);
  assert.equal(ended.adapterRead.concurrencyExact, false); assert.equal(ended.owners.length, 0);
});
await check('native rejection preserves reason/Promise and counts one complete rejected read', async () => {
  const d = deferred(), f = fixture({ read: () => d.promise }), t = f.api.registerSource(f.file, identity()), reason = {};
  const promise = f.api.withSource(t, () => f.file.slice(0, 4).arrayBuffer()); assert.equal(promise, d.promise);
  d.reject(reason); await assert.rejects(promise, (error) => error === reason); await flush();
  const s = f.stop(); assert.equal(s.complete, true); assert.equal(s.read.rejected, 1); assert.equal(s.read.durationCount, 1);
});
await check('combined numeric overflow is invalid even when each retired adapter is valid', async () => {
  const f = fixture();
  for (let i = 0; i < 2; i++) {
    let now = 0; f.scope.performance.now = () => now;
    const t = f.api.registerSource(f.file, identity(i + 1));
    const promise = f.api.withSource(t, () => f.file.slice(0, 1).arrayBuffer()); now = Number.MAX_SAFE_INTEGER;
    await promise; await flush(); f.api.releaseSource(t);
  }
  const s = f.stop(); assert.equal(s.numericRangeValid, false); assert.equal(s.complete, false);
});
await check('partial listener installation failure restores both original methods and releases guard', () => {
  const f = fixture(); f.stop();
  const original = f.scope.document.addEventListener, reason = {};
  f.scope.document.addEventListener = () => { throw reason; };
  assert.throws(() => installTransferSourceMeasurement(f.scope), (error) => error === reason);
  assert.equal(f.Blob.prototype.slice, f.originalSlice.value); assert.equal(f.Blob.prototype.arrayBuffer, f.originalRead.value);
  f.scope.document.addEventListener = original;
  const next = installTransferSourceMeasurement(f.scope); next.stop(); assert.equal(next.snapshot().complete, true);
});
await check('10000 sequential reads/released owners keep fixed slots and all histogram samples', async () => {
  const f = fixture();
  for (let i = 0; i < 10000; i++) {
    const t = f.api.registerSource(f.file, identity(i + 1)); assert.ok(t);
    await f.api.withSource(t, () => f.file.slice(0, 4).arrayBuffer()); await flush(); f.api.releaseSource(t);
  }
  const s = f.stop(); assert.equal(s.complete, true); assert.equal(s.releasedOwners, 10000); assert.equal(s.peakOwners, 1);
  assert.equal(s.owners.length, 0); assert.equal(s.read.started, 10000); assert.equal(s.read.settled, 10000);
  assert.equal(s.read.inputBytes, 40000); assert.equal(s.read.histogram.reduce((a, b) => a + b), 10000);
  assert.ok(JSON.stringify(s).length < 4000);
});

async function processIdentity(pid) {
  try { const stat = await readFile(`/proc/${pid}/stat`, 'utf8'); return { pid, startTicks: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] }; }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return null; throw error; }
}
await check('actual Chrome FileChooser original File, slice Blob, native Promise and teardown', async () => {
  const profile = path.join(out, 'profile'), source = path.join(out, 'source.bin');
  const length = 32719; await writeFile(source, Uint8Array.from({ length }, (_, i) => i % 251));
  const hash = createHash('sha256'); for await (const chunk of createReadStream(source)) hash.update(chunk);
  report.source = { sizeBytes: length, sha256: hash.digest('hex') };
  const bundle = await build({ stdin: { contents: `import { installTransferSourceMeasurement } from './scripts/verify/transfer-source-measurement.mjs';
    window.__sourceOriginalSlice = Blob.prototype.slice; window.__sourceOriginalRead = Blob.prototype.arrayBuffer;
    const sd = Object.getOwnPropertyDescriptor(Blob.prototype, 'slice'), rd = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer');
    Object.defineProperty(Blob.prototype, 'slice', { ...sd, value: function(...args) {
      const result = Reflect.apply(window.__sourceOriginalSlice, this, args); window.__sourceLastNativeBlob = result; return result;
    } });
    Object.defineProperty(Blob.prototype, 'arrayBuffer', { ...rd, value: function(...args) {
      const result = Reflect.apply(window.__sourceOriginalRead, this, args); window.__sourceLastNativePromise = result; return result;
    } });
    window.__sourceBaselineSlice = Blob.prototype.slice; window.__sourceBaselineRead = Blob.prototype.arrayBuffer;
    window.__sourceMeasurement = installTransferSourceMeasurement(window);`, resolveDir: process.cwd(), sourcefile: 's122-init.mjs' },
    bundle: true, write: false, platform: 'browser', format: 'iife' });
  const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><label>Source <input type="file" aria-label="Source"></label>'); });
  let context, browserRoot;
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    report.resources.port = server.address().port; report.resources.profile = profile;
    context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true,
      args: ['--no-sandbox', '--proxy-bypass-list=<-loopback>'] });
    for (const entry of await readdir('/proc')) if (/^\d+$/.test(entry)) {
      try {
        const cmd = (await readFile(`/proc/${entry}/cmdline`, 'utf8')).split('\0');
        if (cmd.includes(`--user-data-dir=${profile}`) && !cmd.some((arg) => arg.startsWith('--type='))) browserRoot = await processIdentity(Number(entry));
      } catch (error) { if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error; }
    }
    assert.ok(browserRoot); report.resources.browserRoot = browserRoot; report.browserVersion = context.browser()?.version();
    await context.addInitScript({ content: bundle.outputFiles[0].text });
    const page = await context.newPage(); await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const chooserEvent = page.waitForEvent('filechooser'); await page.getByLabel('Source').click(); const chooser = await chooserEvent;
    assert.equal(chooser.isMultiple(), false); const input = chooser.element();
    await page.evaluate((element) => { window.__sourceExactInput = element;
      element.addEventListener('change', () => { window.__sourceChosenFile = element.files[0]; }, { once: true }); }, input);
    await chooser.setFiles(source);
    const actual = await page.evaluate(async () => {
      const api = window.__sourceMeasurement, file = window.__sourceChosenFile;
      if (window.__sourceExactInput.files[0] !== file || !(file instanceof File)) throw new Error('Original selected File identity missing');
      const owner = { realmId: 'chrome-fixture', memberId: 'self', peerId: 'peer', transferId: 'transfer', sourceId: 'source', sinkId: null };
      const token = api.registerSource(file, owner); if (!token) throw new Error('Selection not captured');
      let reads = 0, payloadBytes = 0, blobIdentity = true, promiseIdentity = true;
      // One block per invocation, no whole-file ArrayBuffer or retained blocks.
      for (let offset = 0; offset < file.size; offset += 16356) {
        const end = Math.min(file.size, offset + 16356);
        const blob = api.withSource(token, () => file.slice(offset, end));
        blobIdentity &&= blob === window.__sourceLastNativeBlob && blob instanceof Blob && blob.size === end - offset;
        const promise = blob.arrayBuffer(); promiseIdentity &&= promise === window.__sourceLastNativePromise && promise instanceof Promise;
        window.__sourceLastNativeBlob = null; window.__sourceLastNativePromise = null;
        const bytes = new Uint8Array(await promise);
        if (!bytes.every((value, i) => value === (offset + i) % 251)) throw new Error('Disk slice bytes differ');
        reads++; payloadBytes += bytes.length;
      }
      await Promise.resolve(); api.releaseSource(token); api.stop(); const state = api.snapshot();
      const baselineMethodsRestored = Blob.prototype.slice === window.__sourceBaselineSlice && Blob.prototype.arrayBuffer === window.__sourceBaselineRead;
      Blob.prototype.slice = window.__sourceOriginalSlice; Blob.prototype.arrayBuffer = window.__sourceOriginalRead;
      return { baselineMethodsRestored, chosenFileIsExact: true, chooserInputIsExact: window.__sourceExactInput === document.querySelector('input'),
        reads, payloadBytes, blobIdentity, promiseIdentity, state,
        originalMethodsRestored: Blob.prototype.slice === window.__sourceOriginalSlice && Blob.prototype.arrayBuffer === window.__sourceOriginalRead };
    });
    report.browser = actual; assert.equal(actual.chosenFileIsExact, true); assert.equal(actual.chooserInputIsExact, true);
    assert.equal(actual.reads, 3); assert.equal(actual.payloadBytes, length); assert.equal(actual.blobIdentity, true); assert.equal(actual.promiseIdentity, true);
    assert.equal(actual.baselineMethodsRestored, true); assert.equal(actual.originalMethodsRestored, true); assert.equal(actual.state.complete, true);
    assert.equal(actual.state.read.started, 3); assert.equal(actual.state.read.settled, 3); assert.equal(actual.state.read.inputBytes, length);
    assert.equal(actual.state.read.maxInputBytes, 16356); assert.equal(actual.state.read.histogram.reduce((a, b) => a + b), 3);
  } finally {
    if (context) await context.close();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    const remaining = browserRoot && await processIdentity(browserRoot.pid);
    report.resources.browserRootExited = !remaining || remaining.startTicks !== browserRoot.startTicks;
    report.resources.httpClosed = !server.listening;
    await rm(profile, { recursive: true, force: true }); report.resources.profileRemoved = true;
    assert.equal(report.resources.browserRootExited, true); assert.equal(report.resources.httpClosed, true);
  }
});
await writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(out, 'report.json') }, null, 2));
if (!report.passed) process.exitCode = 1;
