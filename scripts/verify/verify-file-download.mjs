import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { concurrencyHtml, workerObservation, verifyDownloadConcurrency } from './file-download-concurrency.mjs';

const exec = promisify(execFile);
const prompt = process.argv.includes('--prompt');
const multipleAllowed = process.argv.includes('--multiple-allowed');
const activation = process.argv.includes('--activation');
const waits = process.argv.includes('--waits');
const concurrency = process.argv.includes('--concurrency');
assert.ok(!waits || (activation && !prompt), '--waits requires --activation with default saving');
assert.ok(!concurrency || (activation && !prompt && !waits), '--concurrency requires --activation with default saving');
const run = path.resolve('output/transfer-rooms', `run-${process.pid}`);
const out = path.join(run, 'file-product-native');
const profile = `/tmp/ruansilver-download-${process.pid}`;
const downloads = path.join(out, 'downloads');
const report = { startedAt: new Date().toISOString(), prompt, multipleAllowed, activation, waits, concurrencyMode: concurrency, checks: [], requests: [], pageErrors: [], lifecycle: [],
  scope: 'Direct production download module and real Chrome SW/default download. No RTC, Android or 20GB claim.',
  downloadControl: 'External Chrome, persistent default context, CDP noDefaults; no setDownloadBehavior/saveAs.' };
let browser, chrome, owner, ownerExit, chromeExit, server;
let stage = 'setup';
let workerRevision = 0;
const limit = async (promise, timeoutMs = 20000) => {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timeout: ${stage}`)), timeoutMs); })]); }
  finally { clearTimeout(timer); }
};
async function until(predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { const result = await predicate(); if (result) return result; await sleep(50); }
  throw new Error(`Condition timeout: ${stage}`);
}
function expected(sizeBytes) {
  const hash = createHash('sha256');
  for (let offset = 0; offset < sizeBytes;) {
    const bytes = Buffer.alloc(Math.min(256 * 1024, sizeBytes - offset));
    for (let i = 0; i < bytes.length; i++) bytes[i] = ((offset + i) * 31 + 17) % 256;
    hash.update(bytes); offset += bytes.length;
  }
  return hash.digest('hex');
}
async function diskHash(target) {
  const hash = createHash('sha256'); let sizeBytes = 0;
  for await (const bytes of createReadStream(target)) { hash.update(bytes); sizeBytes += bytes.length; }
  return { sizeBytes, sha256: hash.digest('hex') };
}
function pass(name, detail = {}) { report.checks.push({ name, passed: true, ...detail }); console.log(`PASS ${name}`); }
const html = `<!doctype html><title>Download module verification</title>
<button id="receive">Receive</button><button id="cancel">Cancel</button>
<script type="module">
import * as api from '/module.js'; window.api=api; window.jobs=[];
window.configure=config=>{window.config=config;window.result=null;};
document.querySelector('#cancel').onclick=event=>{
 if (window.cancelWaiting) window.cancelWaiting(event); else window.controller?.abort();
};
const mark = (record, phase, detail = {}) => record.samples.push({
 phase, atMs: performance.now(), isActive: navigator.userActivation.isActive,
 hasBeenActive: navigator.userActivation.hasBeenActive, ...detail,
});
if (${activation}) {
 const channelPeers = new WeakMap(), NativeMessageChannel = window.MessageChannel;
 window.MessageChannel = class extends NativeMessageChannel {
  constructor() {
   super();
   channelPeers.set(this.port2, this.port1);
  }
 };
 const postMessage = ServiceWorker.prototype.postMessage;
 ServiceWorker.prototype.postMessage = function(message, transfer) {
  if (message?.type === 'register') {
   const record = window.jobs.findLast(job => job.config.activation && job.config.name === message.name && !job.token);
   if (record) {
    record.token = message.token;
    mark(record, 'register');
    // Observe replies alongside the production handler. Its await may resume
    // before this observer callback runs.
    channelPeers.get(transfer?.[1])?.addEventListener('message', event => mark(record, event.data.type), { capture: true });
   }
  }
  return Reflect.apply(postMessage, this, [message, transfer]);
 };
}
window.run=async (config,event)=>{
 const controller=new AbortController();window.controller=controller;
 const record={config,phase:'opening',samples:[]};window.jobs.push(record);
 mark(record,'click',{isTrusted:event?.isTrusted===true});
 let sink;
 try {
  const open = () => {
   mark(record, 'open-call');
   return api.openFileDownload(config.name, config.sizeBytes, controller.signal).then(opened => {
    sink = opened;
    mark(record, 'open-ready');
    return opened;
   });
  };
  if (config.activation) {
   const opened = config.order === 'sink-first' ? open() : null;
   void opened?.catch(() => {});
   mark(record, 'request');
   await fetch('/source?delayMs=' + config.sourceDelayMs, { signal: controller.signal });
   mark(record, 'source-ready');
   sink = await (opened ?? open());
  } else sink = await open();
  record.phase='open';
  window.sink=sink;
  for(let offset=0;offset<config.sizeBytes;){
   const count=Math.min(256*1024,config.sizeBytes-offset),bytes=new Uint8Array(count);
   record.maxWriteBytes=Math.max(record.maxWriteBytes ?? 0,count);
   for(let i=0;i<count;i++)bytes[i]=((offset+i)*31+17)%256;
   if(offset===0)mark(record,'first-write');
   await sink.write(offset,bytes);offset+=count;record.bytes=offset;
   if(config.hold && offset===count){record.phase='holding';await new Promise(resolve=>window.release=resolve);record.phase='writing';}
   if(config.delayMs)await new Promise(resolve=>setTimeout(resolve,config.delayMs));
  }
  const close=sink.close();if(sink.close()!==close)throw new Error('close identity');
  record.close=await close;record.phase='done';record.state=sink.state;record.writtenBytes=sink.writtenBytes;
  mark(record,'delivered');
  await sink.abort();
 } catch(error){record.error={name:error?.name,message:error?.message};record.phase='error';record.state=sink?.state;await sink?.abort();}
 window.result=record;return record;
};
if (${waits}) {
 let current;
 window.cancelWaiting = event => {
  if (current) mark(current, 'cancel', { isTrusted: event.isTrusted });
  window.controller?.abort();
 };
 window.runWaiting = async (config, event) => {
  if (current) { current.duplicates++; mark(current, 'duplicate', { isTrusted: event.isTrusted }); return; }
  const record = { config, phase: 'opening', samples: [], duplicates: 0, writeCalls: 0, closeCalls: 0 };
  current = record; window.jobs.push(record);
  const controller = new AbortController(); window.controller = controller;
  const { signal } = controller;
  let sink, opened, timer;
  mark(record, 'click', { isTrusted: event.isTrusted });
  const pagehide = event => {
   mark(record, 'pagehide', { isTrusted: event.isTrusted });
   controller.abort();
   navigator.sendBeacon('/lifecycle', JSON.stringify({ name: config.name, samples: record.samples,
    state: sink?.state, writtenBytes: sink?.writtenBytes, token: record.token }));
  };
  window.addEventListener('pagehide', pagehide, { once: true });
  let onStopped;
  const stopped = new Promise((_, reject) => {
   onStopped = () => reject(signal.reason);
   signal.addEventListener('abort', onStopped, { once: true });
  });
  void stopped.catch(() => {});
  try {
   mark(record, 'open-call');
   opened = api.openFileDownload(config.name, config.invalidOpen ? -1 : config.sizeBytes, signal).then(value => {
    sink = value; mark(record, 'open-ready'); return value;
   }).catch(error => {
    controller.abort(error); throw error;
   });
   void opened.catch(() => {});
   mark(record, 'request');
   // Deliberately uncancellable readiness tests a late remote callback. Only
   // this operation's guarded continuation can write or hand off its sink.
   const source = fetch('/source?delayMs=' + config.sourceDelayMs + '&mode=' + (config.sourceMode ?? 'ready')
    + '&name=' + encodeURIComponent(config.name)).then(response => {
     mark(record, signal.aborted ? 'late-source-ignored' : 'source-ready', { status: response.status });
     if (!response.ok) throw new DOMException('Source closed at HTTP fixture', 'NotFoundError');
     return response;
    });
   void source.catch(() => {});
   timer = setTimeout(() => {
    mark(record, 'source-timeout');
    controller.abort(new DOMException('Source readiness deadline exceeded', 'TimeoutError'));
   }, config.sourceTimeoutMs ?? 8000);
   await Promise.race([source, stopped]); clearTimeout(timer);
   sink = await Promise.race([opened, stopped]); signal.throwIfAborted();
   record.phase = 'open';
   if (config.sourceMode === 'read-error') {
    mark(record, 'source-read');
    const reader = new ReadableStream({ start(controller) {
     controller.error(new DOMException('Injected source reader rejection', 'NotReadableError'));
    } }).getReader();
    try { await reader.read(); } finally { reader.releaseLock(); }
   }
   for (let offset = 0; offset < config.sizeBytes;) {
    signal.throwIfAborted();
    const count = Math.min(256 * 1024, config.sizeBytes - offset), bytes = new Uint8Array(count);
    for (let i = 0; i < count; i++) bytes[i] = ((offset + i) * 31 + 17) % 256;
    record.maxWriteBytes = Math.max(record.maxWriteBytes ?? 0, count);
    record.writeCalls++; mark(record, 'write', { offsetBytes: offset, sizeBytes: count });
    await sink.write(config.invalidWrite ? offset + 1 : offset, bytes); offset += count;
   }
   signal.throwIfAborted(); record.closeCalls++;
   await sink.close(); record.phase = 'done'; mark(record, 'delivered');
  } catch (error) {
   record.error = { name: error?.name, message: error?.message };
   record.phase = 'error';
   controller.abort(error);
   await opened?.catch(() => {});
   try { await sink?.abort(); }
   catch (cleanupError) { record.cleanupError = { name: cleanupError.name, message: cleanupError.message }; }
  } finally {
   clearTimeout(timer); window.removeEventListener('pagehide', pagehide);
   signal.removeEventListener('abort', onStopped);
   record.state = sink?.state; record.writtenBytes = sink?.writtenBytes;
   record.frameCount = document.querySelectorAll('iframe[data-transfer-download]').length;
   mark(record, 'terminal'); current = null; window.result = record;
  }
 };
}
document.querySelector('#receive').onclick=event=>{${waits ? 'window.runWaiting' : 'window.run'}(window.config,event);};
await api.prepareFileDownload();window.ready=true;
</script>`;
try {
  await mkdir(run, { recursive: true });
  let display;
  if (prompt || activation) {
    owner = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
    ownerExit = once(owner, 'close').then(([code, signal]) => ({ code, signal }));
    const lines = createInterface({ input: owner.stdout });
    report.isolation = await limit(once(lines, 'line').then(([line]) => JSON.parse(line))); lines.close(); display = report.isolation.display;
  }
  await mkdir(out, { recursive: true }); await mkdir(downloads); await mkdir(path.join(profile, 'Default'), { recursive: true });
  const prefs = { download: { default_directory: downloads, prompt_for_download: prompt, directory_upgrade: true } };
  if (multipleAllowed) prefs.profile = { default_content_setting_values: { automatic_downloads: 1 } };
  await writeFile(path.join(profile, 'Default', 'Preferences'), JSON.stringify(prefs)); report.preferencesBefore = prefs;
  report.automaticDownloadsPolicy = multipleAllowed ? 'Explicitly allowed for this profile' : 'Fresh profile; automatic_downloads unset (Chrome default)';
  const compiled = await build({ entryPoints: ['src/lib/transfer/file-download.ts'], bundle: true, write: false, format: 'esm', platform: 'browser' });
  const worker = await readFile('public/transfer/download/worker.js');
  report.inputs = {};
  for (const file of ['src/lib/transfer/file-download.ts', 'src/lib/transfer/file-save.ts', 'public/transfer/download/worker.js', 'scripts/verify/verify-file-download.mjs', 'scripts/verify/file-download-concurrency.mjs']) {
    report.inputs[file] = createHash('sha256').update(await readFile(file)).digest('hex');
  }
  server = createServer((request, response) => {
    report.requests.push(request.url);
    if (activation && request.url.startsWith('/source?')) {
      const query = new URL(request.url, 'http://localhost').searchParams;
      const delayMs = Number(query.get('delayMs'));
      const timer = setTimeout(() => {
        if (waits && query.get('mode') === 'disconnect') { response.destroy(); return; }
        response.writeHead(waits && query.get('mode') === 'closed' ? 410 : 200, { 'Cache-Control': 'no-store' }); response.end('source-ready');
      }, [0, 500, 6000].includes(delayMs) ? delayMs : 0);
      response.on('close', () => clearTimeout(timer));
      return;
    }
    if (waits && request.url === '/lifecycle' && request.method === 'POST') {
      let body = ''; request.setEncoding('utf8'); request.on('data', chunk => body += chunk);
      request.on('end', () => { report.lifecycle.push(JSON.parse(body)); response.writeHead(204); response.end(); });
      return;
    }
    const body = request.url === '/transfer/' ? (concurrency ? concurrencyHtml : html) : request.url.startsWith('/module.js') ? compiled.outputFiles[0].text
      : request.url === '/transfer/download/worker.js' ? Buffer.concat([worker,Buffer.from(`\n// test update ${workerRevision}\n${concurrency ? workerObservation : ''}`)]) : null;
    response.writeHead(body === null ? 404 : 200, { 'Content-Type': request.url === '/transfer/' ? 'text/html' : 'text/javascript', 'Cache-Control': 'no-store' });
    response.end(body ?? 'Not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); report.port = server.address().port;
  chrome = spawn('/usr/bin/google-chrome', [`--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--password-store=basic', '--disable-background-networking',
    ...(!prompt && !activation ? ['--headless=new'] : []), 'about:blank'], { env: { ...process.env, ...(display ? { DISPLAY: display,
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/ruansilver-download-no-bus', GTK_USE_PORTAL: '0' } : {}) }, stdio: ['ignore', 'ignore', 'pipe'] });
  chromeExit = once(chrome, 'close').then(([code, signal]) => ({ code, signal }));
  let chromeLog = ''; chrome.stderr.on('data', bytes => chromeLog += bytes);
  const activePort = await until(() => readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null));
  report.debugPort = Number(activePort.split('\n')[0]);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${report.debugPort}`, { noDefaults: true, isLocal: true });
  report.browserVersion = browser.version();
  const context = browser.contexts()[0]; const page = await context.newPage(); page.setDefaultTimeout(20000);
  report.downloadRequests = [];
  context.on('request', request => {
    if (/\/transfer\/download\/[0-9a-f-]{36}$/.test(new URL(request.url()).pathname)) {
      report.downloadRequests.push({ url: request.url(), navigation: request.isNavigationRequest(), atMs: Date.now() });
    }
  });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${report.port}/transfer/`); await page.waitForFunction(() => window.ready);
  const downloadsPage = await context.newPage(); await downloadsPage.goto('chrome://downloads/');
  const items = () => downloadsPage.evaluate(() => Array.from(document.querySelector('downloads-manager')?.items_ || [])
    .map(item => ({ id: item.id, fileName: item.fileName, state: item.state, receivedBytes: item.receivedBytes,
      lastReasonText: item.lastReasonText, filePath: item.filePath })));
  async function receive(config, action = 'save') {
    await page.evaluate(config => window.configure(config), config); await page.bringToFront();
    await page.locator('#receive').click();
    if (prompt) {
      const args = ['scripts/verify/x11-file-dialog.py', '--display', display, '--run-pid', String(process.pid), '--action', action,
        '--screenshot', path.join(out, `${config.name}-${action}.png`)];
      if (action === 'save') args.push('--path', path.join(downloads, config.name));
      await exec('python3', args, { timeout: 30000 });
    }
    await page.waitForFunction(() => window.result !== null);
    const result = await page.evaluate(() => window.result);
    assert.equal(result.phase, 'done', JSON.stringify(result)); assert.equal(result.state, 'delivered');
    return result;
  }
  if (concurrency) {
    stage = 'concurrency';
    await verifyDownloadConcurrency({ context, page, downloadsPage, chromePid: chrome.pid, out, report, items, until, pass, diskHash, expected });
  } else if (activation) {
    // Playwright evaluate/waitForFunction sets userGesture:true in Chromium.
    // Every read/configuration during this experiment uses the raw CDP boundary.
    const session = await context.newCDPSession(page);
    const read = async expression => {
      const result = await session.send('Runtime.evaluate', { expression, returnByValue: true, userGesture: false });
      assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    report.activationControl = { method: 'Runtime.evaluate', userGesture: false,
      clickMethod: 'Playwright locator.click, checked in page event',
      workerReplyTiming: 'Page observer callback time; production open-ready may precede this observer after the same reply.',
      source: 'Local HTTP readiness response with real 0/500/6000ms server delay; payload generated in bounded blocks after readiness.' };
    report.activationCases = [];
    async function observe(config) {
      stage = `activation-${report.activationCases.length + 1}-${config.order}-${config.sourceDelayMs}`;
      const observation = { config, stage };
      report.activationCases.push(observation);
      await page.bringToFront();
      await until(async () => await read('!navigator.userActivation.isActive'));
      const before = await items();
      await read(`window.configure(${JSON.stringify({ ...config, activation: true })})`);
      await page.locator('#receive').click();
      if (prompt) {
        const repeatCount = report.activationCases.filter(item => item !== observation && item.config.name === config.name).length;
        const destination = repeatCount ? `${path.parse(config.name).name}-${repeatCount + 1}.bin` : config.name;
        await exec('python3', ['scripts/verify/x11-file-dialog.py', '--display', display, '--run-pid', String(process.pid),
          '--action', 'save', '--path', path.join(downloads, destination),
          '--screenshot', path.join(out, `${stage}.png`)], { timeout: 30000 });
      }
      const result = await until(() => read('window.result'));
      observation.result = result;
      assert.equal(result.phase, 'done', JSON.stringify(result));
      const sample = phase => result.samples.find(item => item.phase === phase);
      assert.equal(sample('click').isTrusted, true);
      assert.equal(sample('click').isActive, true);
      assert.equal(result.state, 'delivered');
      assert.equal(result.writtenBytes, config.sizeBytes);
      assert.ok((result.maxWriteBytes ?? 0) <= 256 * 1024);
      assert.equal(result.samples.filter(item => item.phase === 'register').length, 1);
      assert.equal(result.samples.filter(item => item.phase === 'consumed').length, 1);
      assert.ok(sample('source-ready').atMs - sample('request').atMs >= config.sourceDelayMs - 10);
      if (config.order === 'sink-first') {
        assert.ok(sample('open-call').atMs <= sample('request').atMs);
        if (config.sourceDelayMs >= 500) assert.ok(sample('consumed').atMs < sample('source-ready').atMs);
      } else assert.ok(sample('open-call').atMs >= sample('source-ready').atMs);
      if (config.sourceDelayMs === 6000) assert.equal(sample('source-ready').isActive, false);
      if (config.sizeBytes) assert.ok(sample('first-write').atMs >= sample('source-ready').atMs);
      assert.equal(report.downloadRequests.filter(request => request.url.endsWith(result.token)).length, 1);
      const browserItems = await until(async () => {
        const added = (await items()).filter(item => !before.some(old => old.filePath === item.filePath));
        return added.length === 1 && added[0].state === 2 ? added : null;
      });
      const target = await diskHash(browserItems[0].filePath);
      assert.deepEqual(target, { sizeBytes: config.sizeBytes, sha256: expected(config.sizeBytes) });
      Object.assign(observation, { browserItems, target });
      pass(stage, { token: result.token, sizeBytes: target.sizeBytes, sha256: target.sha256 });
      return observation;
    }
    try {
      if (waits) {
        report.waitControl = {
          sourceTimeoutMs: 1500, lateSourceDelayMs: 6000,
          productionOpenSegmentTimeoutMs: 15000, workerUnconsumedTimeoutMs: 30000,
          browserStateMap: { cancelled: 1, complete: 2, interrupted: 5,
            source: 'https://github.com/chromium/chromium/blob/main/chrome/browser/ui/webui/downloads/downloads.mojom' },
          scope: 'Prototype owns source deadline, single-flight gate and stale-result guard. Production module/SW owns sink cleanup. HTTP readiness and explicit reader/API failures are injected boundaries.',
        };
        report.waitCases = [];
        async function startWaiting(config) {
          stage = config.name;
          await page.bringToFront();
          await until(() => read('!navigator.userActivation.isActive'));
          const observation = { config: { sizeBytes: 262145, order: 'sink-first', sourceDelayMs: 0, ...config, activation: true },
            beforeItems: await items(), jobIndex: await read('window.jobs.length'), getStart: report.downloadRequests.length,
            sourceStart: report.requests.filter(url => url.startsWith('/source?')).length };
          report.waitCases.push(observation);
          await read(`window.configure(${JSON.stringify(observation.config)})`);
          await page.locator('#receive').click();
          return observation;
        }
        async function finishWaiting(observation, errorName) {
          const expression = `window.jobs[${observation.jobIndex}]`;
          const result = await until(async () => {
            const job = await read(expression);
            return job?.samples.some(sample => sample.phase === 'terminal') ? job : null;
          });
          observation.result = result;
          const click = result.samples.find(sample => sample.phase === 'click');
          assert.equal(click.isTrusted, true); assert.equal(click.isActive, true);
          assert.equal(result.cleanupError, undefined, JSON.stringify(result));
          assert.ok(result.frameCount <= 6);
          if (errorName) {
            assert.equal(result.phase, 'error', JSON.stringify(result)); assert.equal(result.error.name, errorName);
            assert.equal(result.state, observation.config.invalidOpen ? undefined : 'aborted');
            assert.equal(result.closeCalls, 0); assert.equal(result.writtenBytes ?? 0, 0);
          } else {
            assert.equal(result.phase, 'done', JSON.stringify(result)); assert.equal(result.state, 'delivered');
            assert.equal(result.writtenBytes, observation.config.sizeBytes); assert.equal(result.closeCalls, 1);
            assert.ok(result.maxWriteBytes <= 256 * 1024);
          }
          const expectedGets = observation.config.invalidOpen ? 0 : 1;
          assert.equal(result.samples.filter(sample => sample.phase === 'register').length, expectedGets);
          assert.equal(result.samples.filter(sample => sample.phase === 'consumed').length, expectedGets);
          if (expectedGets) {
            assert.match(result.token, /^[0-9a-f-]{36}$/);
            assert.equal(report.downloadRequests.filter(request => request.url.endsWith(result.token)).length, 1);
          } else assert.equal(result.token, undefined);
          assert.equal(report.downloadRequests.length - observation.getStart, expectedGets);
          await until(() => report.requests.filter(url => url.startsWith('/source?')).length > observation.sourceStart);
          observation.sourceHttpRequestCount = report.requests.filter(url => url.startsWith('/source?')).length - observation.sourceStart;
          assert.equal(result.samples.filter(sample => sample.phase === 'request').length, 1);
          if (observation.config.sourceMode === 'disconnect') assert.ok(observation.sourceHttpRequestCount >= 1);
          else assert.equal(observation.sourceHttpRequestCount, 1);
          const added = () => items().then(all => all.filter(item => !observation.beforeItems.some(old => old.id === item.id)));
          observation.browserItems = expectedGets ? await until(async () => {
            const found = await added();
            return found.length === 1 && (errorName ? [1, 5].includes(found[0].state) : found[0].state === 2) ? found : null;
          }) : await added();
          assert.equal(observation.browserItems.length, expectedGets);
          if (errorName) {
            await until(async () => !(await readdir(downloads)).some(name => name.endsWith('.crdownload')));
            assert.ok(!(await readdir(downloads)).includes(observation.config.name));
          } else {
            observation.target = await diskHash(observation.browserItems[0].filePath);
            assert.deepEqual(observation.target, { sizeBytes: observation.config.sizeBytes, sha256: expected(observation.config.sizeBytes) });
          }
          observation.requestCount = 1; observation.getCount = expectedGets;
          pass(observation.config.name, { token: result.token, errorName, target: observation.target });
          return result;
        }
        for (const sourceDelayMs of [500, 6000]) {
          const cancelled = await startWaiting({ name: `wait-cancel-${sourceDelayMs}.bin`, sourceDelayMs });
          await until(() => read(`window.jobs[${cancelled.jobIndex}]?.samples.some(sample => sample.phase === 'open-ready')`));
          await page.locator('#receive').click({ clickCount: 2 });
          await page.locator('#cancel').click();
          await finishWaiting(cancelled, 'AbortError');
          assert.equal(cancelled.result.duplicates, 2);
          assert.equal(cancelled.result.samples.find(sample => sample.phase === 'cancel').isTrusted, true);
          assert.equal(cancelled.result.writeCalls, 0);
          const recovery = await startWaiting({ name: `wait-recovery-${sourceDelayMs}.bin` });
          await finishWaiting(recovery);
          assert.notEqual(cancelled.result.token, recovery.result.token);
          await until(() => read(`window.jobs[${cancelled.jobIndex}].samples.some(sample => sample.phase === 'late-source-ignored')`));
          cancelled.afterLateSource = await read(`window.jobs[${cancelled.jobIndex}]`);
          assert.equal(cancelled.afterLateSource.writeCalls, 0); assert.equal(cancelled.afterLateSource.closeCalls, 0);
          assert.equal(cancelled.afterLateSource.samples.filter(sample => sample.phase === 'open-call').length, 1);
        }
        const timedOut = await startWaiting({ name: 'wait-timeout.bin', sourceDelayMs: 6000, sourceTimeoutMs: 1500 });
        await finishWaiting(timedOut, 'TimeoutError');
        const timeoutSample = timedOut.result.samples.find(sample => sample.phase === 'source-timeout');
        const requestSample = timedOut.result.samples.find(sample => sample.phase === 'request');
        assert.ok(timeoutSample.atMs - requestSample.atMs >= 1490);
        assert.ok(timedOut.result.samples.some(sample => sample.phase === 'consumed' && sample.atMs < timeoutSample.atMs));
        await finishWaiting(await startWaiting({ name: 'wait-timeout-recovery.bin' }));
        await until(() => read(`window.jobs[${timedOut.jobIndex}].samples.some(sample => sample.phase === 'late-source-ignored')`));
        timedOut.afterLateSource = await read(`window.jobs[${timedOut.jobIndex}]`);
        assert.equal(timedOut.afterLateSource.writeCalls, 0); assert.equal(timedOut.afterLateSource.closeCalls, 0);
        for (const [sourceMode, errorName] of [['read-error', 'NotReadableError'], ['closed', 'NotFoundError'], ['disconnect', 'TypeError']]) {
          const failure = await startWaiting({ name: `wait-${sourceMode}.bin`, sourceMode, sourceDelayMs: 500 });
          await finishWaiting(failure, errorName);
          assert.equal(failure.result.writeCalls, 0);
          await finishWaiting(await startWaiting({ name: `wait-${sourceMode}-recovery.bin` }));
        }
        for (const field of ['invalidOpen', 'invalidWrite']) {
          const failure = await startWaiting({ name: `wait-${field}.bin`, [field]: true,
            sourceDelayMs: field === 'invalidOpen' ? 6000 : 500, sourceTimeoutMs: 1500 });
          await finishWaiting(failure, 'RangeError');
          await finishWaiting(await startWaiting({ name: `wait-${field}-recovery.bin` }));
          if (field === 'invalidOpen') {
            await until(() => read(`window.jobs[${failure.jobIndex}].samples.some(sample => sample.phase === 'late-source-ignored')`));
            failure.afterLateSource = await read(`window.jobs[${failure.jobIndex}]`);
            assert.equal(failure.afterLateSource.writeCalls, 0); assert.equal(failure.afterLateSource.closeCalls, 0);
          }
        }
        const exited = await startWaiting({ name: 'wait-pagehide.bin', sourceDelayMs: 6000 });
        await until(() => read(`window.jobs[${exited.jobIndex}]?.samples.some(sample => sample.phase === 'open-ready')`));
        await page.goto('about:blank');
        const lifecycle = await until(() => report.lifecycle.find(item => item.name === exited.config.name));
        assert.equal(lifecycle.state, 'aborted'); assert.equal(lifecycle.writtenBytes, 0);
        assert.equal(lifecycle.samples.find(sample => sample.phase === 'click').isTrusted, true);
        assert.equal(lifecycle.samples.filter(sample => sample.phase === 'register').length, 1);
        assert.equal(lifecycle.samples.filter(sample => sample.phase === 'consumed').length, 1);
        assert.equal(report.downloadRequests.filter(request => request.url.endsWith(lifecycle.token)).length, 1);
        const pagehideAtMs = lifecycle.samples.find(sample => sample.phase === 'pagehide').atMs;
        assert.ok(lifecycle.samples.find(sample => sample.phase === 'open-ready').atMs < pagehideAtMs);
        assert.ok(lifecycle.samples.find(sample => sample.phase === 'consumed').atMs < pagehideAtMs);
        assert.equal(lifecycle.samples.find(sample => sample.phase === 'pagehide').isTrusted, true);
        exited.lifecycle = lifecycle;
        exited.browserItems = await until(async () => {
          const found = (await items()).filter(item => !exited.beforeItems.some(old => old.id === item.id));
          return found.length === 1 && [1, 5].includes(found[0].state) ? found : null;
        });
        await until(async () => !(await readdir(downloads)).some(name => name.endsWith('.crdownload')));
        assert.ok(!(await readdir(downloads)).includes(exited.config.name)); pass('wait-pagehide.bin');
        await page.goto(`http://127.0.0.1:${report.port}/transfer/`);
        await until(() => read('window.ready'));
        await finishWaiting(await startWaiting({ name: 'wait-pagehide-recovery.bin' }));
        report.waitGetCount = report.downloadRequests.length;
        assert.equal(report.waitGetCount, report.waitCases.length - 1);
        exited.sourceHttpRequestCount = report.requests.filter(url => url.startsWith('/source?')
          && new URL(url, 'http://localhost').searchParams.get('name') === exited.config.name).length;
        assert.equal(exited.sourceHttpRequestCount, 1);
        assert.equal(report.requests.filter(url => url.startsWith('/source?')).length,
          report.waitCases.reduce((sum, observation) => sum + observation.sourceHttpRequestCount, 0));
      } else {
      for (const order of ['request-first', 'sink-first']) {
        for (const sourceDelayMs of [0, 500, 6000]) {
          await observe({ name: `${order}-${sourceDelayMs}.bin`, order, sourceDelayMs, sizeBytes: 16 * 1024 * 1024 });
        }
      }
      for (const sizeBytes of [0, 1, 256 * 1024 - 1, 256 * 1024, 256 * 1024 + 1]) {
        await observe({ name: `boundary-${sizeBytes}.bin`, order: 'sink-first', sourceDelayMs: 0, sizeBytes });
      }
      const sameName = { name: 'activation-repeat.bin', order: 'sink-first', sourceDelayMs: 0, sizeBytes: 262145 };
      const first = await observe(sameName);
      const second = await observe(sameName);
      assert.notEqual(first.result.token, second.result.token);
      assert.notEqual(first.browserItems[0].filePath, second.browserItems[0].filePath);
      pass('activation-same-name-new-token-and-target');
      report.activationGetCount = report.downloadRequests.length;
      assert.equal(report.activationGetCount, report.activationCases.length);
      assert.equal(report.requests.filter(url => url.startsWith('/source?')).length, report.activationCases.length);
      }
    } catch (error) {
      report.activationFailure = { stage, job: await read('window.jobs.at(-1)').catch(() => null),
        browserItems: await items().catch(() => null) };
      throw error;
    } finally { await session.detach(); }
  } else if (prompt) {
    stage = 'prompt-confirm'; const sizeBytes = 16 * 1024 * 1024;
    const result = await receive({ name: 'confirm.bin', sizeBytes });
    await until(async () => (await items()).find(item => item.fileName === 'confirm.bin' && item.state === 2));
    assert.deepEqual(await diskHash(path.join(downloads, 'confirm.bin')), { sizeBytes, sha256: expected(sizeBytes) });
    pass(stage, { result });
    stage = 'prompt-cancel-after-delivery';
    const cancelled = await receive({ name: 'cancel.bin', sizeBytes: 1 }, 'cancel');
    assert.ok(!(await readdir(downloads)).includes('cancel.bin'));
    pass(stage, { result: cancelled, finalFileAbsent: true, scope: 'Producer delivery is deliberately distinct from browser save result.' });
  } else {
    for (const sizeBytes of [0, 1, 256 * 1024 - 1, 256 * 1024, 256 * 1024 + 1, 16 * 1024 * 1024]) {
      stage = `default-${sizeBytes}`; const name = `${sizeBytes}.bin`;
      const result = await receive({ name, sizeBytes });
      await until(async () => (await items()).find(item => item.fileName === name && item.state === 2));
      assert.deepEqual(await diskHash(path.join(downloads, name)), { sizeBytes, sha256: expected(sizeBytes) });
      pass(stage, { result });
    }
    stage = 'same-name-concurrent-and-frame-reuse';
    const before = await page.evaluate(() => window.jobs.length);
    for(let i=0;i<2;i++) {
      await page.evaluate(()=>window.configure({name:'repeat.bin',sizeBytes:16*1024*1024,delayMs:10}));
      await page.locator('#receive').click();
    }
    await page.waitForFunction(before=>window.jobs.slice(before).length===2 && window.jobs.slice(before).every(job=>['done','error'].includes(job.phase)),before);
    const results = await page.evaluate(before=>window.jobs.slice(before),before);
    report.concurrentObservation = { results, items: await items() };
    assert.ok(results.every(result => result.state === 'delivered'), JSON.stringify(results));
    await until(async () => (await items()).filter(item => item.fileName.startsWith('repeat') && item.state === 2).length === 2);
    for(const file of (await readdir(downloads)).filter(name=>name.startsWith('repeat'))) {
      assert.deepEqual(await diskHash(path.join(downloads,file)),{sizeBytes:16*1024*1024,sha256:expected(16*1024*1024)});
    }
    assert.ok(await page.locator('iframe[data-transfer-download]').count() <= 6); pass(stage);
    stage = 'immediate-frame-reuse-before-final-file-check';
    const sequential = [];
    for(const name of ['first-64mib.bin', '第二份 文件.bin']) {
      sequential.push(await receive({name,sizeBytes:64*1024*1024}));
      report.beforeNextDownload = await items();
    }
    await until(async()=>(await items()).filter(item=>['first-64mib.bin','第二份 文件.bin'].includes(item.fileName)&&item.state===2).length===2);
    for(const name of ['first-64mib.bin','第二份 文件.bin']) assert.deepEqual(await diskHash(path.join(downloads,name)),{sizeBytes:64*1024*1024,sha256:expected(64*1024*1024)});
    pass(stage,{results:sequential});
    stage = 'worker-update-during-active-response';
    await page.evaluate(()=>window.configure({name:'update.bin',sizeBytes:16*1024*1024,hold:true}));
    await page.locator('#receive').click();await page.waitForFunction(()=>window.jobs.at(-1)?.phase==='holding');
    workerRevision++;
    const update = await page.evaluate(async()=>{
      const r=await navigator.serviceWorker.getRegistration('/transfer/download/');const old=r.active;
      await r.update();return {old:old.state,installing:r.installing?.state,waiting:r.waiting?.state};
    });
    await page.evaluate(()=>window.release());await page.waitForFunction(()=>window.result!==null);
    const updated=await page.evaluate(()=>window.result);assert.equal(updated.state,'delivered');
    await until(async()=>(await items()).some(item=>item.fileName==='update.bin'&&item.state===2));
    assert.deepEqual(await diskHash(path.join(downloads,'update.bin')),{sizeBytes:16*1024*1024,sha256:expected(16*1024*1024)});
    pass(stage,{update});
    stage = 'abort-active-download';
    // A fresh user click after the browser's gesture throttle window.
    await sleep(1100);
    await page.evaluate(() => window.configure({name:'active-cancel.bin',sizeBytes:16*1024*1024,hold:true}));
    await page.locator('#receive').click(); await page.waitForFunction(()=>window.jobs.at(-1)?.phase==='holding');
    await page.locator('#cancel').click(); await page.evaluate(()=>window.release());
    await page.waitForFunction(()=>window.result!==null); const cancelled=await page.evaluate(()=>window.result);
    assert.equal(cancelled.state,'aborted');
    await until(async()=>(await readdir(downloads)).every(name=>!name.endsWith('.crdownload')));
    assert.ok(!(await readdir(downloads)).includes('active-cancel.bin'));pass(stage);
    stage = 'write-guards-and-abort';
    const guards = await page.evaluate(async () => {
      const c = new AbortController(); const sink = await window.api.openFileDownload('guards.bin', 2, c.signal);
      const errors = [];
      for (const [offset, bytes] of [[1,new Uint8Array(1)], [0,new Uint8Array(0)], [0,new Uint8Array(256*1024+1)]]) {
        try { await sink.write(offset, bytes); } catch(e) {errors.push(e.name);}
      }
      try { await sink.close(); } catch(e) {errors.push(e.name);}
      c.abort(); await sink.abort(); return {errors,state:sink.state};
    });
    assert.deepEqual(guards, { errors: ['RangeError','RangeError','RangeError','InvalidStateError'], state: 'aborted' }); pass(stage);
    stage = 'invalid-api-before-download';
    const invalid = await page.evaluate(async()=>{
      const errors=[];for(const size of [-1,NaN,Infinity,Number.MAX_SAFE_INTEGER+1]){
        try{await window.api.openFileDownload('bad.bin',size,new AbortController().signal);}catch(e){errors.push(e.name);}
      }
      const c=new AbortController();c.abort();try{await window.api.openFileDownload('bad.bin',1,c.signal);}catch(e){errors.push(e.name);}
      return errors;
    });
    assert.deepEqual(invalid,['RangeError','RangeError','RangeError','RangeError','AbortError']);pass(stage);
    stage = 'worker-validation-cap-and-unconsumed-cleanup';
    const protocol = await page.evaluate(async()=>{
      const worker=(await navigator.serviceWorker.getRegistration('/transfer/download/')).active;
      const entries=[];
      async function register(name,token=crypto.randomUUID()){
        const stream=new TransformStream(), writer=stream.writable.getWriter(), channel=new MessageChannel();
        const closed=writer.closed.then(()=>({closed:true}),error=>({errorName:error?.name}));
        const response=new Promise(resolve=>channel.port1.onmessage=event=>resolve(event.data));
        worker.postMessage({version:1,type:'register',token,name,sizeBytes:1,stream:stream.readable},[stream.readable,channel.port2]);
        return {token,writer,closed,port:channel.port1,response:await response};
      }
      const bad=await register('../bad');await bad.closed;bad.port.close();
      for(let i=0;i<6;i++)entries.push(await register('pending.bin'));
      const overflow=await register('overflow.bin');await overflow.closed;overflow.port.close();
      const duplicate=await register('duplicate.bin',entries[0].token);await duplicate.closed;duplicate.port.close();
      for(const entry of entries){worker.postMessage({version:1,type:'remove',token:entry.token});await entry.closed;entry.port.close();}
      return {bad:bad.response.type,overflow:overflow.response.type,duplicate:duplicate.response.type,registered:entries.map(entry=>entry.response.type)};
    });
    assert.deepEqual(protocol,{bad:'error',overflow:'error',duplicate:'error',registered:Array(6).fill('registered')});pass(stage);
    stage = 'cancel-with-unconsumed-native-stream';
    const blocked = await page.evaluate(async()=>{
      const api=await import('/module.js?blocked-consumer');
      const original=navigator.serviceWorker.register.bind(navigator.serviceWorker);
      const worker=new EventTarget();worker.state='activated';
      worker.postMessage=(message,transfer)=>{
        if(message.type==='register'){
          transfer[1].postMessage({version:1,type:'registered',token:message.token});
          transfer[1].postMessage({version:1,type:'consumed',token:message.token});transfer[1].close();
        }
      };
      const registration=new EventTarget();registration.active=worker;
      navigator.serviceWorker.register=async()=>registration;
      try{
        const c=new AbortController();const sink=await api.openFileDownload('blocked.bin',1,c.signal);
        let settled=false;const writing=sink.write(0,new Uint8Array(1)).then(()=>{settled=true;return 'resolved';},error=>{settled=true;return error.name;});
        let second;try{await sink.write(0,new Uint8Array(1));}catch(error){second=error.name;}
        await new Promise(resolve=>setTimeout(resolve,30));const blocked=!settled;
        c.abort();await sink.abort();const name=await writing;
        return {blocked,name,second,state:sink.state,writtenBytes:sink.writtenBytes};
      }finally{navigator.serviceWorker.register=original;}
    });
    assert.deepEqual(blocked,{blocked:true,name:'AbortError',second:'InvalidStateError',state:'aborted',writtenBytes:0});
    pass(stage,{method:'Production module/native TransformStream with injected unconsumed worker boundary'});
  }
  report.finalItems = await items(); report.frameCount = await page.locator('iframe[data-transfer-download]').count();
  assert.deepEqual(report.pageErrors, []); await page.screenshot({ path: path.join(out,'page.png') });
  report.passed = true; report.chromeLog = chromeLog;
} catch(error) { report.failure={stage,name:error.name,message:error.message,stack:error.stack};process.exitCode=1;console.error(report.failure); }
finally {
  if(browser)await browser.close().catch(()=>{});
  if (chrome) {
    if (chrome.exitCode === null && chrome.signalCode === null) {
      chrome.kill('SIGTERM');
      await limit(chromeExit, 5000).catch(() => { chrome.kill('SIGKILL'); });
    }
    report.chromeExit = await limit(chromeExit).catch(error => ({ error: error.message }));
    if (chrome.exitCode !== null || chrome.signalCode !== null) {
      await rm(profile, { recursive: true, force: true }); report.profileRemoved = true;
    }
  }
  if(server){await new Promise(resolve=>server.close(resolve));report.serverClosed=true;}
  if(owner){owner.stdin.end();report.displayExit=await limit(ownerExit).catch(error=>({error:error.message}));}
  if(activation){await rm(downloads,{recursive:true,force:true});report.downloadsRemoved=true;}
  report.finishedAt=new Date().toISOString();
  await mkdir(out,{recursive:true});await writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2));
  console.log(`Report ${path.join(out,'report.json')}`);
}
