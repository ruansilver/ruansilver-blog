import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { setupFileRequests } from './file-requests-fixture.mjs';
import { workerObservation } from './file-download-concurrency.mjs';

const prompt = process.argv.includes('--prompt');
const run = path.resolve('output/transfer-rooms', `run-${process.pid}`);
const out = path.join(run, 'file-product-native');
const downloads = path.join(out, 'request-downloads');
const profile = `/tmp/ruansilver-request-download-${process.pid}`;
const ids = ['12345678-1234-4234-8234-123456789abc', '22345678-1234-4234-8234-123456789abc'];
const execute = promisify(execFile);
const documents = [], results = [], groups = [], samples = [];
const report = {
  startedAt: new Date().toISOString(), prompt, results, groups, samples, pageErrors: [], downloadRequests: [],
  scope: 'Trusted click, production pre-opened download sink and source-request coordinator over real native RTC. Actual Chrome default/GTK save targets receive independent SHA checks. Initial offers use a counted discard sink to establish delivered source metadata.',
  downloadControl: 'External Chrome, fresh persistent default context, CDP noDefaults, no setDownloadBehavior or saveAs.',
  activationControl: 'All page reads, setup and polling use Runtime.evaluate with userGesture:false. Request/cancel actions use locator.click and record isTrusted/isActive.',
  injectedBoundaries: 'RTC offers can be held before native send. Selected preparation and write Promise results can be held after production work. The production source timeout remains 15000ms.',
};
let browser, chrome, chromeExit, displayOwner, displayExit, server, port, context, downloadsPage, display;
let stage = 'setup', groupNumber = 0;
const limit = async (operation, timeoutMs = 25000) => {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timeout at ${stage}`)), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
};
async function until(predicate, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await sleep(40);
  }
  throw new Error(`Condition timeout at ${stage}`);
}
async function diskHash(target) {
  const hash = createHash('sha256');
  let sizeBytes = 0;
  for await (const bytes of createReadStream(target)) { hash.update(bytes); sizeBytes += bytes.length; }
  return { sizeBytes, sha256: hash.digest('hex') };
}
function expected(sizeBytes, seed) {
  const hash = createHash('sha256');
  for (let offset = 0; offset < sizeBytes; offset += 65536) {
    hash.update(Buffer.from(Uint8Array.from({ length: Math.min(65536, sizeBytes - offset) },
      (_, index) => ((offset + index) * 31 + Math.floor((offset + index) / 251) + seed) & 255)));
  }
  return hash.digest('hex');
}
function pass(name, detail = {}) {
  results.push({ name, passed: true, ...detail });
  console.log(`PASS ${name}`);
}

function setupDownloads() {
  const s = window.fixture;
  s.jobs = [];
  const mark = (job, phase, detail = {}) => job.samples.push({ phase, atMs: performance.now(),
    isActive: navigator.userActivation.isActive, ...detail });
  const channelPeers = new WeakMap(), NativeMessageChannel = window.MessageChannel;
  window.MessageChannel = class extends NativeMessageChannel {
    constructor() { super(); channelPeers.set(this.port2, this.port1); }
  };
  const postMessage = ServiceWorker.prototype.postMessage;
  ServiceWorker.prototype.postMessage = function(message, transfer) {
    if (message?.type === 'register') {
      const job = s.jobs.findLast(job => job.name === message.name && !job.token);
      if (job) {
        job.token = message.token; mark(job, 'register');
        channelPeers.get(transfer?.[1])?.addEventListener('message', event => mark(job, event.data.type), { capture: true });
      }
    }
    return Reflect.apply(postMessage, this, [message, transfer]);
  };
  const sendSourceControl = s.rtc.files.sendSourceControl;
  s.rtc.files.sendSourceControl = (memberId, frame) => {
    if (frame.type === 'file-source-request') {
      const job = s.jobs.findLast(job => job.requestId === frame.requestId || (!job.requestId && job.sourceId === frame.sourceId));
      if (job) { job.requestId ??= frame.requestId; mark(job, 'source-request-send'); }
    }
    return sendSourceControl(memberId, frame);
  };
  const accept = s.rtc.files.accept;
  s.rtc.files.accept = (memberId, transferId, factory) => accept(memberId, transferId, factory && ((offer, signal) => {
    const job = s.jobs.findLast(job => job.requestId === offer.requestId);
    if (job) { job.handoffs++; mark(job, 'handoff'); }
    return factory(offer, signal);
  }));
  s.requestChanged = snapshot => {
    const job = s.jobs.findLast(job => job.requestId === snapshot.requestId || (!job.requestId && job.sourceId === snapshot.sourceId));
    if (!job) return;
    job.requestId ??= snapshot.requestId;
    job.snapshot = snapshot; mark(job, `request-${snapshot.state}`);
    if (job.cancelState === snapshot.state && !job.cancelling) {
      job.cancelling = true; mark(job, 'cancel-boundary');
      job.cancellation = s.owner.cancelRequest(snapshot.memberId, snapshot.requestId).then(() => { job.cancelled = true; });
      void job.cancellation.catch(error => { job.cancelError = { name: error.name, message: error.message }; });
    }
  };
  s.acceptInitial = (memberId, transferId) => s.rtc.files.accept(memberId, transferId, async () => {
    let writtenBytes = 0;
    return {
      get writtenBytes() { return writtenBytes; },
      async write(offset, bytes) { if (offset !== writtenBytes) throw new Error('Initial offset mismatch'); writtenBytes += bytes.length; },
      async close() { return { sizeBytes: writtenBytes }; }, async abort() {},
    };
  });
  s.snapshot = () => ({ selfId: s.selfId, events: s.events, requests: s.requests, controls: s.controls,
    stats: s.stats, errors: s.errors, usedBytes: window.module.fileResources.usedBytes,
    frameCount: document.querySelectorAll('iframe[data-transfer-download]').length,
    jobs: s.jobs.map(({ cancellation, releaseOpening, releaseWrite, ...job }) => job),
    channels: s.channels.map(({ channel, memberId }) => ({ memberId, label: channel.label, state: channel.readyState })) });
  document.querySelector('#request').onclick = event => {
    const config = s.config;
    const job = { ...config, samples: [], prepares: 0, handoffs: 0, writes: 0, closes: 0, aborts: 0 };
    s.jobs.push(job); mark(job, 'click', { isTrusted: event.isTrusted });
    try {
      const snapshot = s.owner.request(config.memberId, config.sourceId, (source, signal) => {
        job.prepares++; mark(job, 'open-call');
        const opening = window.module.openFileDownload(source.name, source.sizeBytes, signal).then(async sink => {
          mark(job, 'open-ready'); job.sinkState = sink.state;
          const wrapped = {
            get writtenBytes() { return sink.writtenBytes; },
            async write(offset, bytes) {
              job.writes++; job.maxWriteBytes = Math.max(job.maxWriteBytes ?? 0, bytes.byteLength);
              mark(job, 'write', { offset, sizeBytes: bytes.byteLength });
              const writing = sink.write(offset, bytes);
              if (job.holdWrite && job.writes === 1) {
                await writing;
                await new Promise(resolve => { job.releaseWrite = resolve; });
              } else await writing;
              job.writtenBytes = sink.writtenBytes;
            },
            async close() {
              job.closes++; mark(job, 'close');
              const result = await sink.close(); job.sinkState = sink.state; return result;
            },
            async abort() {
              job.aborts++; mark(job, 'abort');
              await sink.abort(); job.sinkState = sink.state; job.writtenBytes = sink.writtenBytes;
            },
          };
          if (job.holdOpening) await new Promise(resolve => { job.releaseOpening = resolve; });
          mark(job, 'prepare-return');
          return wrapped;
        });
        void opening.catch(error => { job.openError = { name: error.name, message: error.message }; });
        return opening;
      });
      job.requestId ??= snapshot.requestId;
      mark(job, 'request-return');
    } catch (error) { job.actionError = { name: error.name, message: error.message }; }
  };
  document.querySelector('#cancel').onclick = event => {
    const job = s.jobs.at(-1); mark(job, 'cancel-click', { isTrusted: event.isTrusted });
    job.cancellation = s.owner.cancelRequest(job.memberId, job.requestId).then(() => { job.cancelled = true; });
    void job.cancellation.catch(error => { job.cancelError = { name: error.name, message: error.message }; });
  };
  s.releaseOffers = (copies = 1) => {
    for (const { memberId, frame } of s.heldOffers.splice(0)) {
      for (let copy = 0; copy < copies; copy++) s.rawSend(memberId, frame);
    }
  };
}

async function attach(page) {
  const session = await context.newCDPSession(page);
  page.on('pageerror', error => report.pageErrors.push({ groupNumber, name: error.name, message: error.message }));
  const read = async expression => {
    const result = await session.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: false });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  return { page, read };
}
async function closeGroup() {
  if (!documents.length) return;
  const observations = [];
  for (const document of documents) {
    observations.push(await document.read(`(async()=>{
      const s=window.fixture;
      for(const job of s.jobs){job.releaseOpening?.();job.releaseWrite?.();}
      await s.owner.dispose(); await s.rtc.dispose(); return s.snapshot();
    })()`));
  }
  for (const observation of observations) {
    assert.equal(observation.usedBytes, 0);
    assert.deepEqual(observation.errors, []);
    assert.ok(observation.frameCount <= 6);
    assert.ok(observation.channels.every(channel => ['closed', 'closing'].includes(channel.state)));
  }
  const worker = context.serviceWorkers().find(worker => worker.url().endsWith('/transfer/download/worker.js'));
  const resources = worker ? await until(async () => {
    const value = await worker.evaluate(() => globalThis.downloadResources());
    return value.pending.length === 0 && value.readers.every(reader => reader.released && reader.readsStarted === reader.readsSettled) ? value : null;
  }) : null;
  groups.push({ groupNumber, observations, workerResources: resources });
  for (const { page } of documents) await page.close();
  documents.length = 0;
}
async function group() {
  await closeGroup(); groupNumber++;
  for (let index = 0; index < ids.length; index++) {
    const page = await context.newPage(), document = await attach(page);
    documents.push(document);
    await page.exposeBinding('relaySignal', async (_, target, payload) => {
      const destination = documents[ids.indexOf(target)];
      assert.ok(destination);
      await destination.read(`window.fixture.rtc.receive(${JSON.stringify({ fromMemberId: ids[index], ...payload })})`);
    });
    await page.goto(`http://127.0.0.1:${port}/transfer/`);
    await until(() => document.read('!!window.module'));
    await document.read(`(${setupFileRequests.toString()})(${JSON.stringify({ selfId: ids[index], members: ids, legacy: false })})`);
    await document.read(`(${setupDownloads.toString()})()`);
    await document.read('window.module.prepareFileDownload()');
  }
  await Promise.all(documents.map(document => document.read(`window.fixture.rtc.members(${JSON.stringify(ids.map(memberId => ({ memberId, name: 'fixture' })))})`)));
  await Promise.all(documents.map((document, index) => until(() => document.read(`window.fixture.rtc.files.ready(${JSON.stringify(ids[1 - index])})`))));
}
async function initial({ sizeBytes = 262145, seed = 17, name = `request-${groupNumber}.bin` } = {}) {
  const sourceId = randomUUID();
  const specification = { sourceId, sizeBytes, seed, name, targets: [ids[1]] };
  const admitted = await documents[0].read(`window.fixture.submit(${JSON.stringify(specification)})`);
  assert.deepEqual(admitted.admitted, [sourceId]);
  const first = await until(() => documents[1].read(`window.fixture.events.find(event=>event.sourceId===${JSON.stringify(sourceId)}&&event.state==='offered')`));
  await documents[1].read(`window.fixture.acceptInitial(${JSON.stringify(ids[0])},${JSON.stringify(first.transferId)})`);
  await Promise.all(documents.map(document => until(() => document.read(`window.fixture.events.some(event=>event.transferId===${JSON.stringify(first.transferId)}&&event.state==='delivered')`))));
  await until(() => documents[0].read(`window.fixture.owner.dispatch.get(${JSON.stringify(sourceId)})?.targets[0]?.cleanup==='complete'`));
  return { ...specification, firstTransferId: first.transferId };
}
const items = () => downloadsPage.evaluate(() => Array.from(document.querySelector('downloads-manager')?.items_ || [])
  .map(item => ({ id: item.id, fileName: item.fileName, state: item.state, receivedBytes: item.receivedBytes, filePath: item.filePath, lastReasonText: item.lastReasonText })));
async function clickRequest(source, config = {}) {
  const target = documents[1];
  await target.page.bringToFront();
  await until(async () => !(await target.read('navigator.userActivation.isActive')));
  const beforeItems = await items();
  const beforeGetCount = report.downloadRequests.length;
  await target.read(`window.fixture.config=${JSON.stringify({ memberId: ids[0], sourceId: source.sourceId, name: source.name, ...config })}`);
  await target.page.locator('#request').click();
  const job = await until(() => target.read('window.fixture.jobs.at(-1)?.requestId&&window.fixture.snapshot().jobs.at(-1)'));
  assert.equal(job.samples[0].isTrusted, true);
  assert.equal(job.samples[0].isActive, true);
  assert.equal(job.prepares, 1);
  assert.ok(!job.actionError, JSON.stringify(job));
  if (prompt) {
    await execute('python3', ['scripts/verify/x11-file-dialog.py', '--display', display, '--run-pid', String(process.pid),
      '--action', 'save', '--path', path.join(downloads, `${results.length}-${source.name}`),
      '--screenshot', path.join(out, `request-${results.length}.png`)], { timeout: 30000 });
  }
  return { beforeItems, beforeGetCount, requestId: job.requestId };
}
async function terminal(state) {
  return until(() => documents[1].read(`window.fixture.jobs.at(-1)?.snapshot?.state===${JSON.stringify(state)}&&window.fixture.snapshot().jobs.at(-1)`));
}
async function delivered(source, action) {
  const job = await terminal('delivered');
  await until(() => documents[0].read(`window.fixture.owner.dispatch.get(${JSON.stringify(source.sourceId)})?.targets[0]?.cleanup==='complete'`));
  const added = await until(async () => {
    const value = (await items()).filter(item => !action.beforeItems.some(old => old.id === item.id));
    return value.length === 1 && value[0].state === 2 ? value : null;
  });
  const target = await diskHash(added[0].filePath);
  assert.deepEqual(target, { sizeBytes: source.sizeBytes, sha256: expected(source.sizeBytes, source.seed) });
  assert.equal(job.prepares, 1); assert.equal(job.handoffs, 1); assert.equal(job.closes, 1);
  assert.ok(job.maxWriteBytes <= 256 * 1024);
  assert.equal(job.samples.filter(sample => sample.phase === 'register').length, 1);
  assert.equal(job.samples.filter(sample => sample.phase === 'consumed').length, 1);
  assert.equal(report.downloadRequests.filter(request => request.url.endsWith(job.token)).length, 1);
  assert.equal(report.downloadRequests.length - action.beforeGetCount, 1);
  assert.notEqual(job.snapshot.transferId, source.firstTransferId);
  const open = job.samples.find(sample => sample.phase === 'open-call');
  const sent = job.samples.find(sample => sample.phase === 'source-request-send');
  assert.ok(open.atMs <= sent.atMs);
  samples.push({ groupNumber, source, job, browserItems: added, target });
  return job;
}
async function releaseHeld(copies = 1) {
  await documents[0].read(`window.fixture.fault.holdOffers=false;window.fixture.releaseOffers(${copies})`);
}
async function noRevival(job, copies = 2) {
  const previous = await documents[1].read(`window.fixture.controls.filter(item=>item.direction==='receive'&&item.frame.requestId===${JSON.stringify(job.requestId)}&&item.frame.type==='file-offer').length`);
  await releaseHeld(copies);
  await until(() => documents[1].read(`window.fixture.controls.filter(item=>item.direction==='receive'&&item.frame.requestId===${JSON.stringify(job.requestId)}&&item.frame.type==='file-offer').length>=${previous + copies}`));
  const after = await documents[1].read('window.fixture.snapshot().jobs.at(-1)');
  assert.equal(after.snapshot.state, job.snapshot.state);
  assert.equal(after.handoffs, job.handoffs);
  assert.equal(after.writes, job.writes); assert.equal(after.closes, job.closes);
  return after;
}
async function recovery(source) {
  await until(() => documents[0].read(`window.fixture.owner.dispatch.get(${JSON.stringify(source.sourceId)})?.targets[0]?.cleanup==='complete'`));
  await documents[1].read('window.fixture.jobs.at(-1).cancellation');
  const action = await clickRequest(source);
  const job = await delivered(source, action);
  return { requestId: job.requestId, transferId: job.snapshot.transferId };
}

try {
  await mkdir(run, { recursive: true });
  displayOwner = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
  displayExit = once(displayOwner, 'close').then(([code, signal]) => ({ code, signal }));
  const lines = createInterface({ input: displayOwner.stdout });
  report.isolation = await limit(once(lines, 'line').then(([line]) => JSON.parse(line))); lines.close();
  display = report.isolation.display;
  await mkdir(downloads, { recursive: true });
  await mkdir(path.join(profile, 'Default'), { recursive: true });
  const preferences = { download: { default_directory: downloads, prompt_for_download: prompt, directory_upgrade: true } };
  await writeFile(path.join(profile, 'Default', 'Preferences'), JSON.stringify(preferences));
  report.preferences = preferences;
  report.inputHead = (await execute('git', ['rev-parse', 'HEAD'])).stdout.trim();
  report.inputs = [];
  for (const file of ['src/lib/transfer/file-requests.ts', 'src/lib/transfer/file-session.ts', 'src/lib/transfer/file-dispatch.ts',
    'src/lib/transfer/file-protocol.ts', 'src/lib/transfer/rtc-session.ts', 'src/lib/transfer/file-download.ts',
    'public/transfer/download/worker.js', 'scripts/verify/file-requests-fixture.mjs', 'scripts/verify/verify-file-request-download.mjs']) {
    report.inputs.push({ path: file, sha256: createHash('sha256').update(await readFile(file)).digest('hex') });
  }
  const compiled = await build({ stdin: { contents: "export {createRtcSession} from './src/lib/transfer/rtc-session.ts'; export {createFileRequests} from './src/lib/transfer/file-requests.ts'; export {fileResources} from './src/lib/transfer/file-resources.ts'; export {openFileDownload,prepareFileDownload} from './src/lib/transfer/file-download.ts';", resolveDir: process.cwd() },
    bundle: true, write: false, format: 'esm', platform: 'browser' });
  const worker = await readFile('public/transfer/download/worker.js', 'utf8');
  server = createServer((request, response) => {
    const body = request.url === '/transfer/' ? '<button id="request">Request again</button><button id="cancel">Cancel request</button><script type="module">import * as module from "/module.js";window.module=module;</script>'
      : request.url === '/module.js' ? compiled.outputFiles[0].text
      : request.url === '/transfer/download/worker.js' ? `${worker}\n${workerObservation}` : null;
    response.writeHead(body === null ? 404 : 200, { 'Content-Type': request.url === '/transfer/' ? 'text/html' : 'text/javascript', 'Cache-Control': 'no-store' });
    response.end(body ?? 'Not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); port = server.address().port; report.port = port;
  chrome = spawn('/usr/bin/google-chrome', [`--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--password-store=basic', '--disable-background-networking', 'about:blank'],
  { env: { ...process.env, DISPLAY: display, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/ruansilver-request-download-no-bus', GTK_USE_PORTAL: '0' }, stdio: ['ignore', 'ignore', 'pipe'] });
  chromeExit = once(chrome, 'close').then(([code, signal]) => ({ code, signal }));
  let chromeLog = ''; chrome.stderr.on('data', bytes => { chromeLog += bytes; });
  const activePort = await until(() => readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null));
  report.debugPort = Number(activePort.split('\n')[0]);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${report.debugPort}`, { noDefaults: true, isLocal: true });
  report.browserVersion = browser.version(); context = browser.contexts()[0];
  context.on('request', request => {
    if (/\/transfer\/download\/[0-9a-f-]{36}$/.test(new URL(request.url()).pathname)) report.downloadRequests.push({ url: request.url(), atMs: Date.now(), navigation: request.isNavigationRequest() });
  });
  downloadsPage = await context.newPage(); await downloadsPage.goto('chrome://downloads/');
  for (const delayMs of [0, 6000]) {
    stage = `trusted-preopen-rtc-handoff-${delayMs}ms`;
    await group(); const source = await initial();
    if (delayMs) await documents[0].read('window.fixture.fault.holdOffers=true');
    const action = await clickRequest(source);
    if (delayMs) {
      await until(() => documents[0].read('window.fixture.heldOffers.length===1'));
      await until(() => documents[1].read('window.fixture.jobs.at(-1).samples.some(sample=>sample.phase===\'open-ready\')'));
      await until(() => documents[1].read(`performance.now()-window.fixture.jobs.at(-1).samples.find(sample=>sample.phase==='request-waiting').atMs>=${delayMs}`));
      await releaseHeld(2);
    }
    const job = await delivered(source, action);
    if (delayMs) assert.equal(job.samples.find(sample => sample.phase === 'request-offered').isActive, false);
    pass(stage, { requestId: job.requestId, transferId: job.snapshot.transferId, target: samples.at(-1).target });
  }
  if (!prompt) {
    for (const mode of ['before-reply', 'offered-boundary', 'opening', 'inflight-write', 'timeout']) {
      stage = `cancel-${mode}`;
      await group(); const source = await initial();
      const held = mode === 'before-reply' || mode === 'timeout';
      if (held || mode === 'offered-boundary') await documents[0].read('window.fixture.fault.holdOffers=true');
      await clickRequest(source, { cancelState: mode === 'offered-boundary' ? 'offered' : undefined,
        holdOpening: mode === 'opening', holdWrite: mode === 'inflight-write' });
      const target = documents[1];
      if (held) await until(() => documents[0].read('window.fixture.heldOffers.length===1'));
      await until(() => target.read('window.fixture.jobs.at(-1).samples.some(sample=>sample.phase===\'open-ready\')'));
      if (mode === 'offered-boundary') await releaseHeld();
      if (mode === 'timeout') {
        const job = await terminal('failed');
        assert.equal(job.snapshot.errorName, 'TimeoutError');
        const waiting = job.samples.find(sample => sample.phase === 'request-waiting');
        const failed = job.samples.find(sample => sample.phase === 'request-failed');
        assert.ok(failed.atMs - waiting.atMs >= 14990);
      } else if (mode !== 'offered-boundary') {
        if (mode === 'opening') await until(() => target.read('!!window.fixture.jobs.at(-1).releaseOpening&&window.fixture.jobs.at(-1).snapshot.state===\'opening\''));
        if (mode === 'inflight-write') await until(() => target.read('!!window.fixture.jobs.at(-1).releaseWrite'));
        await target.page.bringToFront(); await target.page.locator('#cancel').click();
        const cancelling = await terminal('cancelled');
        assert.equal(cancelling.samples.find(sample => sample.phase === 'cancel-click').isTrusted, true);
        if (mode === 'opening' || mode === 'inflight-write') {
          assert.ok(!cancelling.cancelled);
          const blocked = await target.read(`(()=>{try{window.fixture.owner.request(${JSON.stringify(ids[0])},${JSON.stringify(source.sourceId)});return 'accepted';}catch(error){return error.name;}})()`);
          assert.equal(blocked, 'InvalidStateError');
          await target.read('window.fixture.jobs.at(-1).releaseOpening?.();window.fixture.jobs.at(-1).releaseWrite?.()');
        }
      }
      let job = await terminal(mode === 'timeout' ? 'failed' : 'cancelled');
      await target.read('window.fixture.jobs.at(-1).cancellation');
      await until(() => target.read('window.fixture.jobs.at(-1).aborts===1'));
      job = await target.read('window.fixture.snapshot().jobs.at(-1)');
      assert.equal(job.closes, 0);
      if (mode !== 'inflight-write') assert.equal(job.writes, 0);
      assert.equal(job.handoffs, held || mode === 'offered-boundary' ? 0 : 1);
      if (held) job = await noRevival(job);
      await until(async () => (await readdir(downloads)).every(name => !name.endsWith('.crdownload')));
      const restored = await recovery(source);
      assert.notEqual(restored.requestId, job.requestId);
      pass(stage, { job, recovery: restored });
    }
    stage = 'closed-source-rejects-prepared-sink';
    await group(); const closed = await initial();
    await documents[0].read(`window.fixture.owner.closeSource(${JSON.stringify(closed.sourceId)})`);
    await documents[0].read('window.fixture.fault.holdRejects=true');
    await clickRequest(closed);
    await until(() => documents[0].read('window.fixture.heldOffers.length===1'));
    await until(() => documents[1].read('window.fixture.jobs.at(-1).samples.some(sample=>sample.phase===\'open-ready\')'));
    await releaseHeld();
    await terminal('rejected');
    await until(() => documents[1].read('window.fixture.jobs.at(-1).aborts===1'));
    const rejected = await documents[1].read('window.fixture.snapshot().jobs.at(-1)');
    assert.equal(rejected.snapshot.reason, 'unavailable'); assert.equal(rejected.handoffs, 0); assert.equal(rejected.writes, 0);
    pass(stage, { job: rejected });
    stage = 'source-read-failure-aborts-prepared-sink-and-recovers';
    await group(); const unreadable = await initial();
    await documents[0].read(`(()=>{const s=window.fixture;const slice=File.prototype.slice; s.readFailure=true;
      File.prototype.slice=function(...args){const blob=Reflect.apply(slice,this,args);const read=blob.arrayBuffer.bind(blob);
        blob.arrayBuffer=()=>s.readFailure?Promise.reject(new DOMException('Injected File read failure','NotReadableError')):read();return blob;};})()`);
    await clickRequest(unreadable);
    const failed = await terminal('failed');
    await until(() => documents[1].read('window.fixture.jobs.at(-1).aborts===1'));
    assert.equal(failed.closes, 0); assert.equal(failed.writes, 0);
    await until(() => documents[0].read(`window.fixture.events.some(event=>event.direction==='send'&&event.state==='failed'&&event.errorName==='NotReadableError')`));
    await documents[0].read('window.fixture.readFailure=false');
    pass(stage, { job: failed, recovery: await recovery(unreadable) });
  }
  await closeGroup();
  report.finalItems = await items();
  assert.deepEqual(report.pageErrors, []);
  report.chromeLog = chromeLog;
  report.passed = true;
} catch (error) {
  report.passed = false; report.failure = { stage, name: error.name, message: error.message, stack: error.stack };
  for (const document of documents) report.failure.documents = [...report.failure.documents ?? [], await document.read('window.fixture?.snapshot?.()').catch(() => null)];
  console.error(`Request download verification failed at ${stage}: ${error.name} ${error.message}`);
  process.exitCode = 1;
} finally {
  if (documents.length) {
    try { await limit(closeGroup()); }
    catch (error) { report.cleanupFailure = { name: error.name, message: error.message }; report.passed = false; process.exitCode = 1; }
  }
  if (browser) await browser.close().catch(() => {});
  if (chrome) {
    if (chrome.exitCode === null && chrome.signalCode === null) {
      chrome.kill('SIGTERM');
      await limit(chromeExit, 5000).catch(() => chrome.kill('SIGKILL'));
    }
    report.chromeExit = await limit(chromeExit).catch(error => ({ error: error.message }));
    if (chrome.exitCode !== null || chrome.signalCode !== null) { await rm(profile, { recursive: true, force: true }); report.profileRemoved = true; }
  }
  if (server) await new Promise(resolve => server.close(resolve));
  report.portClosed = port ? await new Promise(resolve => {
    const socket = connect(port, '127.0.0.1'); socket.on('error', () => resolve(true)); socket.on('connect', () => { socket.destroy(); resolve(false); });
  }) : true;
  if (displayOwner) { displayOwner.stdin.end(); report.displayExit = await limit(displayExit).catch(error => ({ error: error.message })); }
  report.downloadFiles = await readdir(downloads).catch(() => []);
  if (report.passed) { await rm(downloads, { recursive: true, force: true }); report.downloadsRemoved = true; }
  report.finishedAt = new Date().toISOString();
  await mkdir(out, { recursive: true }); await writeFile(path.join(out, 'request-download-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Report ${path.join(out, 'request-download-report.json')}`);
}
