import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { installTransferSourceMeasurement } from './transfer-source-measurement.mjs';
import { createTransferProductProbePlugin } from './transfer-product-probe.mjs';

const out = path.resolve('output/transfer-source-authorization', `run-${process.pid}-${randomUUID()}`);
await mkdir(out, { recursive: true });
const report = { step: 'S134', passed: true, checks: [], resources: {},
  scope: 'Explicit trusted File/sourceId authorization and source reads. FileChooser plus instrumented production draft only.' };
const fixtures = new Set();
const identity = (sourceId = 'source-1', peerId = 'peer-1', transferId = 'transfer-1') => ({
  realmId: 'fixture-realm', memberId: 'self', peerId, transferId, sourceId, sinkId: null,
});
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function flush() { for (let i = 0; i < 4; i++) await Promise.resolve(); }
async function check(name, run) {
  try { await run(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
  finally {
    for (const fixture of fixtures) fixture.api.stop();
    fixtures.clear();
  }
}
function fixture({ read, slice } = {}) {
  const document = new EventTarget(), events = new EventTarget();
  let calls = 0, timerCalls = 0;
  class Blob {
    constructor(size = 8) { this.bytes = size; }
    get size() { return this.bytes; }
    slice(...args) { calls++; return slice ? Reflect.apply(slice, this, args) : new Blob(args[1] - args[0]); }
    arrayBuffer(...args) { calls++; return read ? Reflect.apply(read, this, args) : Promise.resolve(new ArrayBuffer(this.bytes)); }
  }
  class File extends Blob {}
  class Input { type = 'file'; constructor(files) { this.files = files; } }
  const scope = { Blob, File, HTMLInputElement: Input, document, performance: { now: () => 25 },
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    setTimeout() { timerCalls++; throw new Error('Unexpected timer'); } };
  const file = new File();
  const api = installTransferSourceMeasurement(scope);
  function select(files = [file]) {
    const event = new Event('change');
    Object.defineProperty(event, 'target', { value: new Input(files) });
    document.dispatchEvent(event);
  }
  select();
  const result = { scope, api, file, select, events, get calls() { return calls; }, get timerCalls() { return timerCalls; } };
  fixtures.add(result);
  return result;
}

await check('explicit authorization survives selection replacement while default registration remains exact', async () => {
  const f = fixture(), second = new f.scope.File();
  const authorization = f.api.authorizeSource(f.file, 'source-1');
  assert.ok(authorization); assert.ok(Object.isFrozen(authorization));
  f.select([second]);
  const token = f.api.registerSource(f.file, identity(), authorization);
  assert.ok(token);
  await f.api.withSource(token, () => f.file.slice(0, 3).arrayBuffer());
  await flush();
  assert.equal(f.api.snapshot().valid, true);
  assert.equal(f.api.registerSource(f.file, identity('source-2')), null);
  assert.ok(f.api.registerSource(second, identity('source-2')));
  assert.equal(f.api.snapshot().failures.identity, 1);
});
await check('same original File has independent source authorizations and multiple peer reads', async () => {
  const first = deferred(), second = deferred();
  let readIndex = 0;
  const f = fixture({ read() { return readIndex++ === 0 ? first.promise : second.promise; } });
  const a = f.api.authorizeSource(f.file, 'source-1'), b = f.api.authorizeSource(f.file, 'source-2');
  const ta = f.api.registerSource(f.file, identity(), a);
  const tb = f.api.registerSource(f.file, identity('source-2', 'peer-2', 'transfer-2'), b);
  const pa = f.api.withSource(ta, () => f.file.slice(0, 1).arrayBuffer());
  const pb = f.api.withSource(tb, () => f.file.slice(1, 3).arrayBuffer());
  assert.equal(pa, first.promise); assert.equal(pb, second.promise);
  f.api.releaseAuthorization(a); f.api.releaseAuthorization(b);
  second.resolve(new ArrayBuffer(2)); await pb; await flush();
  assert.equal(f.api.snapshot().pending, 1);
  first.resolve(new ArrayBuffer(1)); await pa; await flush();
  f.api.releaseSource(ta); f.api.releaseSource(tb); f.api.stop();
  const state = f.api.snapshot();
  assert.equal(state.complete, true); assert.equal(state.read.settled, 2);
  assert.equal(state.read.inputBytes, 3); assert.equal(state.authorizedSources, 0);
});
await check('one source authorization registers separate peers without conflating composite owners', async () => {
  const f = fixture(), authorization = f.api.authorizeSource(f.file, 'source-1');
  const a = f.api.registerSource(f.file, identity(), authorization);
  const b = f.api.registerSource(f.file, identity('source-1', 'peer-2', 'transfer-2'), authorization);
  assert.ok(a); assert.ok(b); assert.notEqual(a, b);
  await f.api.withSource(a, () => f.file.slice(0, 2).arrayBuffer());
  await f.api.withSource(b, () => f.file.slice(0, 2).arrayBuffer()); await flush();
  assert.equal(f.api.snapshot().read.settled, 2); assert.equal(f.api.snapshot().valid, true);
});
await check('wrong File, sourceId, foreign or forged authorization never falls back to selected', () => {
  const f = fixture(), other = fixture(), authorization = f.api.authorizeSource(f.file, 'source-1');
  const equalLooking = new f.scope.File();
  assert.equal(f.api.registerSource(equalLooking, identity(), authorization), null);
  assert.equal(f.api.registerSource(f.file, identity('source-2'), authorization), null);
  assert.equal(other.api.registerSource(other.file, identity(), authorization), null);
  assert.equal(f.api.registerSource(f.file, identity(), {}), null);
  assert.equal(f.api.registerSource(f.file, identity(), null), null);
  assert.equal(f.api.snapshot().owners.length, 0);
  assert.equal(f.api.snapshot().failures.identity, 4);
});
await check('authorization validates original File type, bounded sourceId and duplicate live sourceId', () => {
  const f = fixture();
  for (const file of [null, {}, new f.scope.Blob()]) assert.equal(f.api.authorizeSource(file, 'source-1'), null);
  for (const id of [null, '', 'bad id', 'x'.repeat(129), 'source-1\n', 'x'.repeat(128) + '\n', {}, 1]) assert.equal(f.api.authorizeSource(f.file, id), null);
  assert.ok(f.api.authorizeSource(f.file, 'source-1'));
  assert.equal(f.api.authorizeSource(new f.scope.File(), 'source-1'), null);
  assert.equal(f.api.snapshot().authorizedSources, 1);
  assert.equal(f.api.snapshot().failures.authorization, 12);
});
await check('missing File and a forged or revoked authorization are rejected without throwing', () => {
  const f = fixture(), authorization = f.api.authorizeSource(f.file, 'source-1');
  f.api.releaseAuthorization(authorization);
  for (const file of [undefined, null]) for (const token of [{}, authorization, null]) {
    assert.equal(f.api.registerSource(file, identity(), token), null);
  }
  assert.equal(f.api.snapshot().owners.length, 0);
});
await check('authorization and owner registration use one immutable identity snapshot', () => {
  const f = fixture(), authorization = f.api.authorizeSource(f.file, 'source-1');
  let reads = 0;
  const changing = { ...identity(), get sourceId() { return ++reads === 1 ? 'source-1' : 'source-2'; } };
  const token = f.api.registerSource(f.file, changing, authorization);
  assert.ok(token); assert.equal(reads, 1);
  assert.equal(f.api.snapshot().owners[0].identity.sourceId, 'source-1');
});
await check('identity getter revocation or stop cannot register a new owner after invalidation', () => {
  for (const action of ['revoke', 'stop']) {
    const f = fixture(), authorization = f.api.authorizeSource(f.file, 'source-1');
    const changing = { ...identity(), get sourceId() {
      if (action === 'revoke') f.api.releaseAuthorization(authorization); else f.api.stop();
      return 'source-1';
    } };
    assert.equal(f.api.registerSource(f.file, changing, authorization), null);
    assert.equal(f.api.snapshot().owners.length, 0);
  }
});
await check('throwing identity getters leave no owner and do not consume the authorization', () => {
  const f = fixture(), authorization = f.api.authorizeSource(f.file, 'source-1');
  const throwing = { ...identity(), get memberId() { throw new Error('Identity unavailable'); } };
  assert.equal(f.api.registerSource(f.file, throwing, authorization), null);
  assert.equal(f.api.snapshot().owners.length, 0);
  assert.ok(f.api.registerSource(f.file, identity(), authorization));
});
await check('reentrant identity getters cannot reserve beyond the nine owner slots', () => {
  const f = fixture(), authorization = f.api.authorizeSource(f.file, 'source-1');
  const changing = { ...identity(), get sourceId() {
    for (let i = 0; i < 9; i++) {
      assert.ok(f.api.registerSource(f.file, identity('source-1', `peer-${i}`, `transfer-${i}`), authorization));
    }
    return 'source-1';
  } };
  assert.equal(f.api.registerSource(f.file, changing, authorization), null);
  assert.equal(f.api.snapshot().owners.length, 9); assert.equal(f.api.snapshot().failures.capacity, 1);
});
await check('32 fixed authorizations reject overflow and revoked slots can be reused safely', () => {
  const f = fixture();
  const grants = Array.from({ length: 32 }, (_, i) => f.api.authorizeSource(f.file, `source-${i}`));
  assert.ok(grants.every(Boolean));
  assert.equal(f.api.authorizeSource(f.file, 'source-overflow'), null);
  assert.equal(f.api.snapshot().authorizedSources, 32);
  assert.equal(f.api.snapshot().peakAuthorizations, 32);
  assert.equal(f.api.snapshot().failures.authorizationCapacity, 1);
  assert.equal(f.api.releaseAuthorization(grants[0]), true);
  assert.equal(f.api.releaseAuthorization(grants[0]), false);
  const replacement = f.api.authorizeSource(f.file, 'source-0');
  assert.ok(replacement); assert.notEqual(replacement, grants[0]);
  assert.equal(f.api.registerSource(f.file, identity('source-0'), grants[0]), null);
  assert.ok(f.api.registerSource(f.file, identity('source-0'), replacement));
});
await check('draft authorization revocation cannot cancel an already registered transfer read', async () => {
  const f = fixture(), authorization = f.api.authorizeSource(f.file, 'source-1');
  const token = f.api.registerSource(f.file, identity(), authorization);
  assert.equal(f.api.releaseAuthorization(authorization), true);
  f.select([]);
  await f.api.withSource(token, () => f.file.slice(0, 4).arrayBuffer()); await flush();
  assert.equal(f.api.snapshot().valid, true); assert.equal(f.api.snapshot().read.settled, 1);
  f.api.releaseSource(token); f.api.stop(); assert.equal(f.api.snapshot().complete, true);
});
await check('authorizations cannot enlarge the nine active and retired read owner budget', async () => {
  const d = deferred(), f = fixture({ read: () => d.promise });
  const authorization = f.api.authorizeSource(f.file, 'source-1');
  const tokens = Array.from({ length: 9 }, (_, i) => f.api.registerSource(f.file, identity('source-1', `peer-${i}`, `transfer-${i}`), authorization));
  assert.ok(tokens.every(Boolean));
  f.api.withSource(tokens[0], () => f.file.slice(0, 1).arrayBuffer()); f.api.releaseSource(tokens[0]);
  assert.equal(f.api.registerSource(f.file, identity('source-1', 'peer-10', 'transfer-10'), authorization), null);
  d.resolve(new ArrayBuffer(1)); await d.promise; await flush();
  assert.ok(f.api.registerSource(f.file, identity('source-1', 'peer-10', 'transfer-10'), authorization));
  assert.equal(f.api.snapshot().peakOwners, 9);
});
await check('unobservable native result retains a retired owner after all grants are revoked', () => {
  const nativeResult = {}, f = fixture({ read: () => nativeResult });
  const authorization = f.api.authorizeSource(f.file, 'source-1');
  const token = f.api.registerSource(f.file, identity(), authorization);
  assert.equal(f.api.withSource(token, () => f.file.slice(0, 1).arrayBuffer()), nativeResult);
  f.api.releaseSource(token); f.api.releaseAuthorization(authorization); f.api.stop();
  const state = f.api.snapshot();
  assert.equal(state.authorizedSources, 0); assert.equal(state.pending, 1);
  assert.equal(state.owners.length, 1); assert.equal(state.complete, false);
  assert.throws(() => installTransferSourceMeasurement(f.scope), /already installed/);
});
await check('revocation during original read invocation preserves stack, receiver, arguments and Promise', async () => {
  const d = deferred(), marker = {}, sliceArgs = [0, 4, marker], readArgs = [marker];
  let f, authorization, blob, beforeReturn = true;
  f = fixture({ slice(...args) { assert.equal(this, f.file); assert.deepEqual(args, sliceArgs); assert.equal(beforeReturn, true); return blob; },
    read(...args) { assert.equal(this, blob); assert.deepEqual(args, readArgs); assert.equal(beforeReturn, true);
      assert.equal(f.api.releaseAuthorization(authorization), true); return d.promise; } });
  blob = new f.scope.Blob(4); authorization = f.api.authorizeSource(f.file, 'source-1');
  const token = f.api.registerSource(f.file, identity(), authorization);
  const actual = f.api.withSource(token, () => f.file.slice(...sliceArgs).arrayBuffer(...readArgs));
  assert.equal(actual, d.promise); beforeReturn = false;
  d.resolve(new ArrayBuffer(4)); await actual; await flush();
  assert.equal(f.timerCalls, 0); assert.equal(f.api.snapshot().valid, true);
});
await check('authorized source preserves exact synchronous throw and native rejection reasons', async () => {
  for (const mode of ['slice', 'read', 'reject']) {
    const reason = {}, d = deferred();
    const f = fixture({ [mode === 'slice' ? 'slice' : 'read']() { if (mode === 'reject') return d.promise; throw reason; } });
    const authorization = f.api.authorizeSource(f.file, 'source-1');
    const token = f.api.registerSource(f.file, identity(), authorization);
    if (mode === 'reject') {
      const promise = f.api.withSource(token, () => f.file.slice(0, 1).arrayBuffer());
      assert.equal(promise, d.promise); d.reject(reason); await assert.rejects(promise, error => error === reason); await flush();
    } else assert.throws(() => f.api.withSource(token, () => f.file.slice(0, 1).arrayBuffer()), error => error === reason);
    assert.equal(f.api.snapshot().valid, true);
  }
});
await check('pagehide revokes grants and old installation tokens cannot authorize the next generation', () => {
  const f = fixture(), authorization = f.api.authorizeSource(f.file, 'source-1');
  f.events.dispatchEvent(new Event('pagehide'));
  assert.equal(f.api.snapshot().authorizedSources, 0); assert.equal(f.api.snapshot().complete, true);
  assert.equal(f.api.releaseAuthorization(authorization), false);
  const next = installTransferSourceMeasurement(f.scope);
  try {
    f.select();
    assert.equal(next.registerSource(f.file, identity(), authorization), null);
    const replacement = next.authorizeSource(f.file, 'source-1');
    assert.ok(next.registerSource(f.file, identity(), replacement));
  } finally { next.stop(); }
});
await check('failed native restoration still clears all authorization references and blocks reinstall', () => {
  const f = fixture();
  assert.ok(f.api.authorizeSource(f.file, 'source-1'));
  Object.defineProperty(f.scope.Blob.prototype, 'slice', { configurable: false });
  f.api.stop(); const state = f.api.snapshot();
  assert.equal(state.authorizedSources, 0); assert.equal(state.releasedAuthorizations, 1);
  assert.equal(state.failures.restore, 1); assert.equal(state.complete, false);
  assert.throws(() => installTransferSourceMeasurement(f.scope), /already installed/);
});
await check('10000 draft grants and reads retain fixed slots and every histogram sample', async () => {
  const f = fixture();
  for (let i = 0; i < 10000; i++) {
    const sourceId = `source-${i}`, authorization = f.api.authorizeSource(f.file, sourceId);
    const token = f.api.registerSource(f.file, identity(sourceId), authorization);
    await f.api.withSource(token, () => f.file.slice(0, 2).arrayBuffer()); await flush();
    f.api.releaseAuthorization(authorization); f.api.releaseSource(token);
  }
  f.api.stop(); const state = f.api.snapshot();
  assert.equal(state.complete, true); assert.equal(state.authorizedSources, 0);
  assert.equal(state.releasedAuthorizations, 10000); assert.equal(state.peakAuthorizations, 1);
  assert.equal(state.read.settled, 10000); assert.equal(state.read.inputBytes, 20000);
  assert.equal(state.read.histogram.reduce((sum, count) => sum + count, 0), 10000);
  assert.ok(JSON.stringify(state).length < 4500);
});

async function processIdentity(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    return { pid, startTicks: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] };
  } catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
}
await check('two real disk FileChooser selections bind production draft IDs and original native reads', async () => {
  const profile = path.join(out, 'profile');
  const sources = [path.join(out, 'first.bin'), path.join(out, 'second.bin')];
  await writeFile(sources[0], new Uint8Array([1, 2, 3]));
  await writeFile(sources[1], new Uint8Array([4, 5]));
  const consumer = path.join(out, 'consumer.mjs');
  await writeFile(consumer, `export function event(name, value) { window.draftEvent(name, value); }\nexport function invoke(_name, _context, call) { return call(); }\n`);
  const bundle = await build({ stdin: { contents: `export { createFileDraft } from './src/lib/transfer/file-draft.ts';
    export { installTransferSourceMeasurement } from './scripts/verify/transfer-source-measurement.mjs';`, resolveDir: process.cwd() },
    bundle: true, write: false, format: 'esm', platform: 'browser',
    plugins: [createTransferProductProbePlugin({ probeModule: consumer, onSource: source => { report.draftSource = source; } })] });
  await writeFile(path.join(out, 'browser-fixture.mjs'), bundle.outputFiles[0].text);
  report.bundleSha256 = createHash('sha256').update(bundle.outputFiles[0].text).digest('hex');
  const server = createServer((request, response) => {
    response.setHeader('content-type', request.url === '/fixture.js' ? 'text/javascript' : 'text/html');
    response.end(request.url === '/fixture.js' ? bundle.outputFiles[0].text
      : '<!doctype html><label>Source <input type="file" aria-label="Source"></label>');
  });
  let context, root;
  try {
    await new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); });
    report.resources.port = server.address().port; report.resources.profile = profile;
    context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true,
      args: ['--no-sandbox', '--proxy-bypass-list=<-loopback>'] });
    for (const name of await readdir('/proc')) if (/^\d+$/.test(name)) {
      try {
        const args = (await readFile(`/proc/${name}/cmdline`, 'utf8')).split('\0');
        if (args.includes(`--user-data-dir=${profile}`) && !args.some(arg => arg.startsWith('--type='))) root = await processIdentity(Number(name));
      } catch (error) { if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error; }
    }
    assert.ok(root); report.resources.browserRoot = root; report.browserVersion = context.browser()?.version();
    const page = await context.newPage(); let pageErrors = 0;
    page.on('pageerror', () => { pageErrors++; });
    page.setDefaultTimeout(15000);
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(async () => {
      const module = await import('/fixture.js');
      const sliceDescriptor = Object.getOwnPropertyDescriptor(Blob.prototype, 'slice');
      const readDescriptor = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer');
      const native = window.nativeSource = { sliceDescriptor, readDescriptor, blob: null, promise: null };
      Object.defineProperty(Blob.prototype, 'slice', { ...sliceDescriptor, value: function (...args) {
        const blob = Reflect.apply(sliceDescriptor.value, this, args); native.blob = blob; return blob;
      } });
      Object.defineProperty(Blob.prototype, 'arrayBuffer', { ...readDescriptor, value: function (...args) {
        const promise = Reflect.apply(readDescriptor.value, this, args); native.promise = promise; return promise;
      } });
      const api = window.sourceApi = module.installTransferSourceMeasurement(window);
      const slots = window.sourceSlots = new Array(32).fill(null);
      window.observationFailures = 0;
      window.draftEvent = (name, context) => {
        try {
          if (name === 'draft-source') {
            const index = slots.indexOf(null);
            if (index < 0) throw new Error('Fixture draft capacity exceeded');
            const authorization = api.authorizeSource(context.file, context.sourceId);
            if (!authorization) throw new Error('Draft authorization missing');
            slots[index] = { file: context.file, sourceId: context.sourceId, authorization };
          }
          if (name === 'draft-clear') {
            for (let i = 0; i < slots.length; i++) if (slots[i]) {
              api.releaseAuthorization(slots[i].authorization); slots[i] = null;
            }
          }
        } catch { window.observationFailures++; api.stop(); }
      };
      window.draft = module.createFileDraft();
    });
    for (const source of sources) {
      const choosing = page.waitForEvent('filechooser');
      await page.getByLabel('Source', { exact: true }).click();
      const chooser = await choosing;
      await page.evaluate(input => {
        input.addEventListener('change', () => {
          const original = input.files[0];
          window.draft.add([original]);
          const slot = window.sourceSlots.find(entry => entry?.file === original);
          if (!slot || input.files[0] !== slot.file) window.observationFailures++;
        }, { once: true });
      }, chooser.element());
      await chooser.setFiles(source);
    }
    report.browser = await page.evaluate(async () => {
      const api = window.sourceApi, native = window.nativeSource;
      window.draft.add([window.sourceSlots[0].file]);
      const sources = window.sourceSlots.filter(Boolean);
      const exactFiles = sources.length === 3 && sources.every(entry => entry.file instanceof File)
        && sources[0].file === sources[2].file && sources[0].sourceId !== sources[2].sourceId;
      const tokens = sources.map((entry, index) => api.registerSource(entry.file, {
        realmId: 'chrome-fixture', memberId: 'self', peerId: 'peer', transferId: `transfer-${index}`,
        sourceId: entry.sourceId, sinkId: null,
      }, entry.authorization));
      if (!tokens.every(Boolean)) throw new Error('Cumulative registration failed');
      // Draft clear revokes grants before either transfer reads its original File.
      window.draft.clear();
      const payloads = [];
      let samePromise = true, sameBlob = true;
      for (let i = 0; i < sources.length; i++) {
        const promise = api.withSource(tokens[i], () => {
          const blob = sources[i].file.slice(0, sources[i].file.size);
          sameBlob &&= blob === native.blob;
          return blob.arrayBuffer();
        });
        samePromise &&= promise === native.promise;
        native.blob = native.promise = null;
        payloads.push(Array.from(new Uint8Array(await promise)));
      }
      for (const token of tokens) api.releaseSource(token);
      api.stop();
      Object.defineProperty(Blob.prototype, 'slice', native.sliceDescriptor);
      Object.defineProperty(Blob.prototype, 'arrayBuffer', native.readDescriptor);
      const nativeMethodsRestored = Blob.prototype.slice === native.sliceDescriptor.value
        && Blob.prototype.arrayBuffer === native.readDescriptor.value;
      window.draft = window.draftEvent = window.sourceSlots = window.nativeSource = null;
      return { exactFiles, payloads, samePromise, sameBlob, nativeMethodsRestored,
        failures: window.observationFailures, state: api.snapshot() };
    });
    assert.equal(report.browser.exactFiles, true); assert.equal(report.browser.failures, 0);
    assert.equal(report.browser.samePromise, true); assert.equal(report.browser.sameBlob, true);
    assert.equal(report.browser.nativeMethodsRestored, true);
    assert.deepEqual(report.browser.payloads, [[1, 2, 3], [4, 5], [1, 2, 3]]);
    assert.equal(report.browser.state.complete, true); assert.equal(report.browser.state.authorizedSources, 0);
    assert.equal(report.browser.state.read.settled, 3); assert.equal(pageErrors, 0);
    report.resources.pageErrors = pageErrors;
  } finally {
    const failures = [];
    let browserClosed = !context;
    try { await context?.close(); browserClosed = true; } catch (error) { failures.push(error); }
    try { await new Promise((yes, no) => server.close(error => error ? no(error) : yes())); } catch (error) { failures.push(error); }
    const actual = root && await processIdentity(root.pid);
    report.resources.browserRootExited = root ? !actual || actual.startTicks !== root.startTicks : browserClosed;
    report.resources.httpClosed = !server.listening;
    if (report.resources.browserRootExited) {
      try { await rm(profile, { recursive: true, force: true }); report.resources.profileRemoved = true; } catch (error) { failures.push(error); }
    }
    assert.equal(report.resources.browserRootExited, true); assert.equal(report.resources.httpClosed, true);
    if (failures.length) throw new AggregateError(failures, 'Source fixture cleanup failed');
  }
});

await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(out, 'report.json') }));
if (!report.passed) process.exitCode = 1;
