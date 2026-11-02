import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { chromium } from 'playwright';
import { build } from 'esbuild';
import { installTransferSaveMeasurement } from './transfer-save-measurement.mjs';

const out = path.resolve('output/transfer-save-measurement', `run-${process.pid}-${crypto.randomUUID()}`);
await mkdir(out, { recursive: true });
const report = { step: 'S125', passed: true, checks: [], resources: {},
  scope: 'Native-only save installation, deterministic sentinels and isolated real GTK fixture; explicit tokens, no FileSave whole-Promise, room/JWT/TTL, product acceptance or complete Chrome tree.' };
const identity = (i = 1) => ({ realmId: 'fixture', memberId: 'self', peerId: 'peer', transferId: `transfer-${i}`, sourceId: null, sinkId: `sink-${i}` });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
async function check(name, call) {
  try { await call(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
function fixture(custom = {}, now = () => 10, PromiseClass = Promise) {
  const events = new EventTarget(); let timerCalls = 0;
  class Stream {
    write(...args) { return custom.write ? Reflect.apply(custom.write, this, args) : Promise.resolve(); }
    close(...args) { return custom.close ? Reflect.apply(custom.close, this, args) : Promise.resolve(); }
    abort(...args) { return custom.abort ? Reflect.apply(custom.abort, this, args) : Promise.resolve(); }
  }
  class Handle {
    createWritable(...args) { return custom.createWritable ? Reflect.apply(custom.createWritable, this, args) : Promise.resolve(new Stream()); }
    getFile(...args) { return custom.getFile ? Reflect.apply(custom.getFile, this, args) : Promise.resolve({ size: 1 }); }
  }
  const scope = { Promise: PromiseClass, Uint8Array, FileSystemFileHandle: Handle, FileSystemWritableFileStream: Stream,
    performance: { now }, addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    setTimeout() { timerCalls++; throw new Error('Unexpected timer'); },
    showSaveFilePicker(...args) { return custom.picker ? Reflect.apply(custom.picker, this, args) : Promise.resolve(new Handle()); } };
  const originals = [[scope, 'showSaveFilePicker'], [Handle.prototype, 'createWritable'], [Handle.prototype, 'getFile'],
    ...['write', 'close', 'abort'].map((key) => [Stream.prototype, key])].map(([target, key]) => [target, key, Object.getOwnPropertyDescriptor(target, key)]);
  const api = installTransferSaveMeasurement(scope), registered = [];
  const register = api.registerSink; api.registerSink = (...args) => { const token = register(...args); if (token) registered.push(token); return token; };
  return { api, scope, events, Handle, Stream, originals, get timerCalls() { return timerCalls; },
    async open(i = 1) { const token = api.registerSink(identity(i)); assert.ok(token);
      const handle = await api.withSink(token, () => scope.showSaveFilePicker()); const stream = await handle.createWritable({ keepExistingData: false });
      await flush(); return { token, handle, stream }; },
    stop() { for (const token of registered) api.releaseSink(token); api.stop(); for (const [target, key, descriptor] of originals) assert.deepEqual(Object.getOwnPropertyDescriptor(target, key), descriptor); return api.snapshot(); } };
}
const names = ['picker', 'createWritable', 'write', 'close', 'getFile', 'abort'];
await check('six APIs preserve original stack/receiver/args/Promise/result and zero timers', async () => {
  let f, stage = 'invoke'; const seen = [], promises = {}, values = {}, marker = {};
  f = fixture(Object.fromEntries(names.map((name) => [name, function (...args) {
    assert.equal(stage, 'invoke'); assert.equal(this, name === 'picker' ? f.scope : name === 'createWritable' || name === 'getFile' ? values.picker : values.createWritable);
    assert.equal(args.at(-1), marker); seen.push(name);
    const value = name === 'picker' ? new f.Handle() : name === 'createWritable' ? new f.Stream() : { name };
    values[name] = value; promises[name] = Promise.resolve(value); return promises[name];
  }])));
  const token = f.api.registerSink(identity());
  const picker = f.api.withSink(token, () => f.scope.showSaveFilePicker(marker)); assert.equal(picker, promises.picker);
  const handle = await picker; assert.equal(handle, values.picker);
  const create = handle.createWritable(marker); assert.equal(create, promises.createWritable); const stream = await create;
  for (const name of ['write', 'close', 'getFile', 'abort']) {
    const receiver = name === 'getFile' ? handle : stream;
    const promise = receiver[name](...(name === 'write' ? [new Uint8Array(1), marker] : [marker]));
    assert.equal(promise, promises[name]); assert.equal(await promise, values[name]);
  }
  stage = 'after'; await flush(); assert.deepEqual(seen, names); assert.equal(f.timerCalls, 0);
  const state = f.stop(); assert.equal(state.complete, true);
  for (const name of names) assert.equal(state.operations[name].native.resolved, 1);
});
await check('all synchronous throws retain exact reason including undefined/null/symbol', async () => {
  for (const name of names) for (const reason of [undefined, null, Symbol('throw'), {}]) {
    let armed = false; const f = fixture({ [name]() { if (armed) throw reason;
      return Promise.resolve(name === 'picker' ? new f.Handle() : new f.Stream()); } });
    let handle, stream, token;
    if (name === 'picker') token = f.api.registerSink(identity()); else ({ handle, stream, token } = await f.open());
    armed = true; let caught = false;
    try { f.api.withSink(token, () => name === 'picker' ? f.scope.showSaveFilePicker()
      : (name === 'getFile' || name === 'createWritable' ? handle : stream)[name](...(name === 'write' ? [new Uint8Array(1)] : []))); }
    catch (error) { caught = true; assert.ok(Object.is(error, reason)); }
    assert.equal(caught, true); assert.equal(f.stop().operations[name].native.threw, 1);
  }
});
await check('all rejections and late resolves preserve original Promise and reason', async () => {
  for (const name of names) for (const reject of [false, true]) {
    const d = deferred(); let armed = false;
    const f = fixture({ [name]() { return armed ? d.promise : Promise.resolve(name === 'picker' ? new f.Handle() : new f.Stream()); } });
    let handle, stream, token;
    if (name === 'picker') token = f.api.registerSink(identity()); else ({ handle, stream, token } = await f.open());
    const previous = f.api.snapshot().operations[name].native;
    armed = true;
    const promise = f.api.withSink(token, () => name === 'picker' ? f.scope.showSaveFilePicker()
      : (name === 'getFile' || name === 'createWritable' ? handle : stream)[name](...(name === 'write' ? [new Uint8Array(1)] : [])));
    assert.equal(promise, d.promise); assert.equal(f.api.snapshot().pending, 1);
    const value = name === 'picker' ? new f.Handle() : name === 'createWritable' ? new f.Stream() : {};
    if (reject) { d.reject(value); await assert.rejects(promise, (reason) => reason === value); } else { d.resolve(value); assert.equal(await promise, value); }
    await flush(); const state = f.stop(); assert.equal(state.complete, true); assert.equal(state.operations[name].native[reject ? 'rejected' : 'resolved'], previous[reject ? 'rejected' : 'resolved'] + 1);
  }
});
await check('nested sink contexts, wrong context cannot relabel exact handle/stream', async () => {
  const f = fixture(), a = await f.open(1), b = await f.open(2);
  const p = f.api.withSink(a.token, () => {
    assert.equal(f.api.withSink(b.token, () => 2), 2); return a.stream.write(new Uint8Array(2));
  }); await p;
  await f.api.withSink(b.token, () => a.stream.write(new Uint8Array(1))); await flush();
  const state = f.stop(); assert.equal(state.valid, false); assert.equal(state.failures.context, 1);
  assert.equal(state.operations.write.native.started, 1); assert.equal(state.operations.write.timing.inputBytes, 2);
});
await check('identity/capacity/duplicate rejection and unbound methods transparent', async () => {
  const f = fixture(); const unbound = new f.Stream(); await unbound.write(new Uint8Array(1));
  assert.equal(f.api.snapshot().operations.write.native.started, 0);
  assert.equal(f.api.registerSink({ ...identity(), sourceId: 'source' }), null);
  assert.equal(f.api.registerSink({ ...identity(), transferId: 'bad space' }), null);
  const tokens = Array.from({ length: 9 }, (_, i) => f.api.registerSink(identity(i)));
  assert.ok(tokens.every(Boolean)); assert.equal(f.api.registerSink(identity(1)), null); assert.equal(f.api.registerSink(identity(10)), null);
  assert.equal(f.api.releaseSink(tokens[0]), true); assert.equal(f.api.releaseSink(tokens[0]), false);
  assert.ok(f.api.registerSink(identity(10))); const state = f.stop(); assert.equal(state.peakOwners, 9); assert.equal(state.failures.capacity, 1); assert.equal(state.failures.identity, 3);
});
await check('started retired owner occupies slot; stale token and late handle cannot pollute replacement', async () => {
  const d = deferred(), f = fixture({ picker: () => d.promise });
  const tokens = Array.from({ length: 9 }, (_, i) => f.api.registerSink(identity(i)));
  assert.equal(f.api.withSink(tokens[0], () => f.scope.showSaveFilePicker()), d.promise);
  f.api.releaseSink(tokens[0]); assert.equal(f.api.registerSink(identity(10)), null);
  const handle = new f.Handle(); d.resolve(handle); await d.promise; await flush();
  assert.ok(f.api.registerSink(identity(10))); await handle.createWritable();
  assert.equal(f.api.withSink(tokens[0], () => 42), 42);
  const state = f.stop(); assert.equal(state.valid, false); assert.equal(state.failures.prematureRelease, 1); assert.equal(state.failures.stale, 1);
});
await check('collision bypass remains invalid after retirement, no extra bindings', async () => {
  const d = deferred(), f = fixture({ createWritable: () => d.promise }), token = f.api.registerSink(identity());
  const handle = await f.api.withSink(token, () => f.scope.showSaveFilePicker());
  assert.equal(handle.createWritable(), d.promise); assert.equal(handle.createWritable(), d.promise);
  d.resolve(new f.Stream()); await d.promise; await flush(); f.api.releaseSink(token);
  const state = f.stop(); assert.equal(state.valid, false); assert.equal(state.operations.createWritable.collisions, 1);
  assert.equal(state.operations.createWritable.bypassed, 1); assert.equal(state.failures.binding, 0); assert.equal(state.operations.createWritable.concurrencyExact, false);
});
await check('wrong object result, cross-owner same handle and unsupported thenable never certify complete', async () => {
  const shared = {}; const f = fixture({ picker: () => Promise.resolve(shared) });
  const token = f.api.registerSink(identity()); await f.api.withSink(token, () => f.scope.showSaveFilePicker());
  assert.equal(f.stop().failures.binding, 1);
    // A configurable fixture native returns the identical handle to another owner.
  let handle; const h = fixture({ picker: () => Promise.resolve(handle) }); handle = new h.Handle();
  for (let i = 0; i < 2; i++) { const t = h.api.registerSink(identity(i)); await h.api.withSink(t, () => h.scope.showSaveFilePicker()); }
  assert.equal(h.stop().failures.binding, 1);
  const j = fixture({ picker: () => ({ then() { throw new Error('must not assimilate'); } }) });
  const t = j.api.registerSink(identity()); const result = j.api.withSink(t, () => j.scope.showSaveFilePicker()); assert.equal(typeof result.then, 'function');
  const state = j.stop(); assert.equal(state.complete, false); assert.equal(state.pending, 1); assert.equal(state.operations.picker.unsupportedResults, 1);
});
await check('write size/type validation preserves native invocation but invalidates measurement', async () => {
  const f = fixture(), { stream } = await f.open();
  for (const bytes of [new Uint8Array(0), new Uint8Array(256 * 1024 + 1), { type: 'write', data: 'payload' }]) await stream.write(bytes);
  const state = f.stop(); assert.equal(state.failures.writeSize, 3); assert.equal(state.operations.write.native.started, 0);
});
await check('pagehide pending detach cannot turn false-complete after settle; guard and descriptors restore', async () => {
  const d = deferred(), f = fixture({ write: () => d.promise }), { stream } = await f.open(); stream.write(new Uint8Array(1));
  assert.throws(() => installTransferSaveMeasurement(f.scope), /already installed/);
  f.events.dispatchEvent(new Event('pagehide')); assert.equal(f.api.snapshot().pending, 1);
  assert.throws(() => installTransferSaveMeasurement(f.scope), /already installed/);
  d.resolve(); await d.promise; await flush(); const state = f.stop(); assert.equal(state.complete, false); assert.equal(state.failures.detachedPending, 1);
  const second = installTransferSaveMeasurement(f.scope); second.stop(); assert.equal(second.snapshot().complete, true);
});
await check('foreign mutation preserved and partial installation rollback is explicit', () => {
  const f = fixture(), foreign = () => Promise.resolve(); f.Stream.prototype.close = foreign;
  f.api.stop(); assert.equal(f.Stream.prototype.close, foreign); assert.equal(f.api.snapshot().failures.restore, 1);
  const g = fixture(); g.stop(); let calls = 0;
  const scope = new Proxy(g.scope, { defineProperty(target, key, descriptor) {
    calls++; if (key === 'showSaveFilePicker') throw new Error('install denied'); return Reflect.defineProperty(target, key, descriptor);
  } });
  assert.throws(() => installTransferSaveMeasurement(scope), /install denied/); assert.ok(calls >= 2);
  assert.equal(g.scope.showSaveFilePicker, g.originals[0][2].value);
});
await check('10000 owners keep no adapter history and count every timing sample/bucket', async () => {
  let clock = 0; const f = fixture({}, () => clock++);
  for (let i = 0; i < 10000; i++) { const { token, stream } = await f.open(i); await stream.write(new Uint8Array(4)); await flush(); f.api.releaseSink(token); }
  const state = f.stop(); assert.equal(state.complete, true); assert.equal(state.owners.length, 0); assert.equal(state.releasedOwners, 10000);
  assert.equal(state.operations.write.timing.inputBytes, 40000); assert.equal(state.operations.write.timing.durationCount, 10000);
  assert.equal(state.operations.write.timing.histogram.reduce((a, b) => a + b), 10000); assert.equal(state.peakOwners, 1);
});
await check('numeric sums beyond supported range invalidate even with finite samples', async () => {
  let clock = 0; const f = fixture({}, () => clock);
  for (let i = 0; i < 3; i++) {
    clock = 0; const { stream, token } = await f.open(i);
    const promise = stream.write(new Uint8Array(1)); clock = Number.MAX_SAFE_INTEGER;
    await promise; await flush(); f.api.releaseSink(token);
  }
  // Each independent owner clock is monotonic and individually valid.
  const state = f.stop(); assert.equal(state.failures.adapter, 0); assert.equal(state.numericRangeValid, false);
});

await check('1000 pending collisions attach only one lineage reaction', async () => {
  let callbacks = 0;
  class ObservedPromise extends Promise { then(...args) { callbacks++; return Reflect.apply(Promise.prototype.then, this, args); } }
  const d = deferred(), f = fixture({ picker: () => d.promise }, () => 10, ObservedPromise);
  const token = f.api.registerSink(identity());
  for (let i = 0; i < 1000; i++) assert.equal(f.api.withSink(token, () => f.scope.showSaveFilePicker()), d.promise);
  assert.equal(callbacks, 1); d.resolve(new f.Handle()); await d.promise; await flush();
  const state = f.stop(); assert.equal(state.operations.picker.collisions, 999); assert.equal(state.valid, false);
});
await check('native idle with unreleased live public work cannot certify detach', async () => {
  const f = fixture(), { handle } = await f.open();
  assert.equal(f.api.snapshot().pending, 0); f.api.stop();
  const state = f.api.snapshot(); assert.equal(state.complete, false); assert.equal(state.failures.detachedLive, 1);
  await handle.getFile(); assert.equal(f.api.snapshot().operations.getFile.native.started, 0);
});

async function processIdentity(pid) {
  try { const stat = await readFile(`/proc/${pid}/stat`, 'utf8'); return { pid, startTicks: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] }; }
  catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
}
await check('real GTK native save/abort/cancel, exact original Promises and user activation', async () => {
  const bundle = await build({ stdin: { contents: `import { installTransferSaveMeasurement } from './scripts/verify/transfer-save-measurement.mjs';
    const targets = [[window,'showSaveFilePicker'],[FileSystemFileHandle.prototype,'createWritable'],
      [FileSystemWritableFileStream.prototype,'write'],[FileSystemWritableFileStream.prototype,'close'],
      [FileSystemFileHandle.prototype,'getFile'],[FileSystemWritableFileStream.prototype,'abort']];
    const names=['picker','createWritable','write','close','getFile','abort'];
    const methods=targets.map(([initial,name],i)=>{
      let target=initial; while(!Object.hasOwn(target,name))target=Object.getPrototypeOf(target);
      const descriptor=Object.getOwnPropertyDescriptor(target,name), state={calls:0,promise:null,value:null,activation:null};
      const wrapper=function(...args){
        state.calls++;if(i===0)state.activation=navigator.userActivation.isActive;
        const result=Reflect.apply(descriptor.value,this,args);state.promise=result;
        Promise.prototype.then.call(result,value=>{state.value=value;},()=>{});return result;
      };
      Object.defineProperty(target,name,{...descriptor,value:wrapper});return {target,name,descriptor,wrapper,state};
    });
    const api=installTransferSaveMeasurement(window);let sequence=0;
    window.runSave=async(action)=>{
      const token=api.registerSink({realmId:'gtk-fixture',memberId:'self',peerId:'peer',transferId:'transfer-'+(++sequence),sourceId:null,sinkId:'sink-'+sequence});
      let exact=true,bytesChecked=false,rejection=null;
      async function invoke(index,receiver,args){
        const method=methods[index];
        const promise=index===0?api.withSink(token,()=>Reflect.apply(receiver[method.name],receiver,args)):Reflect.apply(receiver[method.name],receiver,args);
        exact&&=promise===method.state.promise;
        try{const value=await promise;exact&&=value===method.state.value;return value;}
        finally{method.state.promise=null;method.state.value=null;}
      }
      try{
        const handle=await invoke(0,window,[{suggestedName:'fixture.bin'}]);
        const stream=await invoke(1,handle,[{keepExistingData:false}]);
        const bytes=new Uint8Array([3,1,4,1,5,9,2]);await invoke(2,stream,[bytes]);
        if(action==='abort'){await invoke(5,stream,[]);}else{
          await invoke(3,stream,[]);const file=await invoke(4,handle,[]);
          const actual=new Uint8Array(await file.arrayBuffer());bytesChecked=actual.length===bytes.length&&actual.every((v,i)=>v===bytes[i]);
        }
      }catch(error){rejection=error.name;}
      await Promise.resolve();api.releaseSink(token);
      window.result={action,exact,bytesChecked,rejection,state:api.snapshot()};
    };
    document.querySelector('button').onclick=()=>{window.result=null;void window.runSave(window.action);};
    window.finishSave=()=>{
      api.stop();const restored=methods.every(m=>m.target[m.name]===m.wrapper);
      methods.forEach(m=>Object.defineProperty(m.target,m.name,m.descriptor));
      return {state:api.snapshot(),restored,originalsRestored:methods.every(m=>m.target[m.name]===m.descriptor.value),
        calls:Object.fromEntries(methods.map((m,i)=>[names[i],{calls:m.state.calls,activation:m.state.activation}]))};
    };window.ready=true;`, resolveDir: process.cwd(), sourcefile: 's125-gtk.mjs' }, bundle: true, write: false, platform: 'browser', format: 'iife' });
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
      response.end(request.url === '/fixture.js' ? bundle.outputFiles[0].text : '<!doctype html><title>S125 native only</title><button>Save native fixture</button><script src="/fixture.js"></script>'); });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    report.resources.port = server.address().port;
    const profile = path.join(isolation.root, 'profile'); report.resources.profile = profile;
    context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: false,
      env: { ...process.env, DISPLAY: isolation.display, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/s125-owned-no-bus', GTK_USE_PORTAL: '0' },
      args: ['--no-sandbox', '--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--window-size=1280,900'] });
    for (const entry of await readdir('/proc')) if (/^\d+$/.test(entry)) {
      try { const cmd = (await readFile(`/proc/${entry}/cmdline`, 'utf8')).split('\0');
        if (cmd.includes(`--user-data-dir=${profile}`) && !cmd.some((arg) => arg.startsWith('--type='))) browserRoot = await processIdentity(Number(entry));
      } catch (error) { if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error; }
    }
    assert.ok(browserRoot); report.resources.browserRoot = browserRoot; report.browserVersion = context.browser()?.version();
    const page = await context.newPage(); page.setDefaultTimeout(20000);
    await page.goto(`http://127.0.0.1:${server.address().port}/`); await page.waitForFunction(() => window.ready);
    report.browser = [];
    for (const action of ['save', 'abort', 'cancel']) {
      const target = path.join(isolation.root, `${action}.bin`), screenshot = path.join(isolation.root, `${action}-picker.png`);
      await page.evaluate((value) => { window.action = value; }, action);
      await page.getByRole('button', { name: 'Save native fixture' }).click();
      const nativeInput = await promisify(execFile)('python3', ['scripts/verify/x11-file-dialog.py', '--run-pid', String(process.pid),
        '--display', isolation.display, '--action', action === 'cancel' ? 'cancel' : 'save',
        ...(action === 'cancel' ? [] : ['--path', target]), '--screenshot', screenshot], { timeout: 30000 });
      await writeFile(path.join(out, `${action}-dialog.log`), nativeInput.stdout + nativeInput.stderr);
      await page.waitForFunction(() => window.result !== null);
      const result = await page.evaluate(() => window.result); report.browser.push(result);
      assert.equal(result.exact, true); assert.equal(result.state.valid, true); assert.equal(result.state.pending, 0);
      assert.equal(result.rejection, action === 'cancel' ? 'AbortError' : null);
      if (action === 'save') {
        assert.equal(result.bytesChecked, true); const hash = createHash('sha256'); let sizeBytes = 0;
        for await (const bytes of createReadStream(target, { highWaterMark: 4096 })) { hash.update(bytes); sizeBytes += bytes.length; }
        result.disk = { sizeBytes, sha256: hash.digest('hex') };
        assert.equal(sizeBytes, 7); assert.equal(result.disk.sha256, createHash('sha256').update(Buffer.from([3,1,4,1,5,9,2])).digest('hex'));
      }
    }
    report.browserFinal = await page.evaluate(() => window.finishSave());
    assert.equal(report.browserFinal.state.complete, true); assert.equal(report.browserFinal.restored, true); assert.equal(report.browserFinal.originalsRestored, true);
    for (const [name, count] of Object.entries({ picker: 3, createWritable: 2, write: 2, close: 1, getFile: 1, abort: 1 })) {
      assert.equal(report.browserFinal.calls[name].calls, count); assert.equal(report.browserFinal.state.operations[name].native.started, count);
    }
    assert.equal(report.browserFinal.calls.picker.activation, true);
    assert.equal(report.browserFinal.state.operations.picker.native.rejected, 1);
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
