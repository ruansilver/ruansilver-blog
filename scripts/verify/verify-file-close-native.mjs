import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, realpath, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { stripTypeScriptTypes } from 'node:module';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import { processIdentity, startTransferProcessSampler } from './transfer-process-sampler-client.mjs';

// This diagnostic isolates the native final save of the existing 20 GB fixture.
// --small reads only its first 16 MiB and verifies the direct-path transport first.
assert.ok(process.argv.slice(2).every(value => value === '--small' || value.startsWith('--source=')));
const sourceArgument = process.argv.find(value => value.startsWith('--source='))?.slice('--source='.length);
assert.ok(sourceArgument, 'Provide --source=<real 20GB measurement fixture path>');
const small = process.argv.includes('--small');
const sourcePath = path.resolve(sourceArgument);
const sourceSha256 = 'c112b4773009482bc6a3ac9f3ae3db11869458850d7bb3e3fe7bf5eb3b4e20ac';
const sizeBytes = small ? 16 * 1024 ** 2 : 20_000_000_000;
const closeBudgetMs = 600_000;
const writeBudgetMs = 1_200_000;
const out = path.resolve('output/transfer-rooms', `run-${process.pid}`);
const root = path.join(out, 'file-product-native');
const targetPath = path.join(root, `native-close-${sizeBytes}-saved.bin`);
const reportPath = path.join(out, 'file-close-native-report.json');
const exec = promisify(execFile);
const report = { startedAt: new Date().toISOString(), mode: small ? 'small-direct-path' : 'native-close-20gb',
  sourcePath, targetPath, sizeBytes, closeBudgetMs, writeBudgetMs, samples: 0, incompleteSamples: 0,
  boundaries: [], cleanupErrors: [],
  boundary: 'Actual GTK authorization and unchanged production openFileSave, bounded real File reads/writes, native close/getFile and independent host SHA-256. No RTC, injected write delay or security-policy changes.' };
let displayOwner, displayExit, browserServer, browser, context, sampler, httpServer;
let sampleWorker, samplingStopped = false, latest;
let stage = 'preflight';
const ports = [];

async function bounded(work, label, milliseconds = 15_000) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} exceeded ${milliseconds} ms`)), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

async function hashFile(file, end) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file, { highWaterMark: 256 * 1024, ...(end === undefined ? {} : { end }) })) {
    hash.update(chunk); bytes += chunk.length;
  }
  return { sizeBytes: bytes, sha256: hash.digest('hex') };
}

function installNativeObservation() {
  const operations = {};
  const ids = new WeakMap();
  let nextId = 0;
  const now = () => performance.timeOrigin + performance.now();
  const observation = { operations, unhandled: [], trustedSaveClick: null };
  window.__closeNative = observation;
  window.addEventListener('unhandledrejection', event => observation.unhandled.push(event.reason?.name ?? 'Error'));
  document.addEventListener('click', event => {
    if (event.target?.id === 'save') observation.trustedSaveClick = { trusted: event.isTrusted, active: navigator.userActivation.isActive, atMs: now() };
  }, true);
  function observe(owner, name) {
    const original = owner[name];
    owner[name] = function (...args) {
      const entry = operations[name] ??= { started: 0, settled: 0, resolved: 0, rejected: 0,
        pending: 0, maxPending: 0, bytes: 0, maxBytes: 0, firstStartedAtMs: null, lastSettledAtMs: null };
      entry.started++; entry.pending++; entry.maxPending = Math.max(entry.maxPending, entry.pending);
      entry.firstStartedAtMs ??= now();
      if (name === 'write') {
        entry.bytes += args[0].byteLength;
        entry.maxBytes = Math.max(entry.maxBytes, args[0].byteLength);
      }
      if (name === 'createWritable') entry.keepExistingData = args[0]?.keepExistingData;
      let nativePromise;
      try { nativePromise = Reflect.apply(original, this, args); }
      catch (error) { entry.pending--; entry.rejected++; entry.threw = true; throw error; }
      if (!ids.has(nativePromise)) ids.set(nativePromise, ++nextId);
      entry.lastNativePromiseId = ids.get(nativePromise);
      nativePromise.then(value => {
        entry.pending--; entry.settled++; entry.resolved++; entry.lastSettledAtMs = now();
        if (name === 'getFile') entry.sizeBytes = value.size;
      }, error => {
        entry.pending--; entry.settled++; entry.rejected++; entry.lastSettledAtMs = now(); entry.errorName = error.name;
      });
      // Observe settlement with side reactions and return the original object.
      // The production caller retains the native Promise and its scheduling.
      return nativePromise;
    };
  }
  observe(window, 'showSaveFilePicker');
  for (const name of ['createWritable', 'getFile']) observe(FileSystemFileHandle.prototype, name);
  for (const name of ['write', 'close', 'abort']) observe(FileSystemWritableFileStream.prototype, name);
}

const html = `<!doctype html><meta charset="utf-8"><title>Native close diagnostic</title>
<input id="source" type="file"><p>请选择新文件名；选择已有文件会立即清空它，取消不能恢复原文件。</p>
<button id="save">保存选中文件</button><output id="status">ready</output>
<script type="module">
import { openFileSave, FILE_SAVE_WRITE_BYTES_MAX } from '/file-save.js';
const state = window.__closeState = { phase: 'ready', writtenBytes: 0, readCount: 0, maxReadBytes: 0 };
const now = () => performance.timeOrigin + performance.now();
document.querySelector('#save').onclick = async () => {
  const file = document.querySelector('#source').files[0];
  const controller = new AbortController();
  let sink;
  try {
    if (!file || file.size !== 20000000000) throw new Error('Unexpected source File');
    state.selected = { name: file.name, sizeBytes: file.size, lastModified: file.lastModified, nativeFile: file instanceof File };
    state.phase = 'picking';
    sink = await openFileSave('native-close.bin', ${sizeBytes}, controller.signal);
    state.phase = 'writing'; state.writeStartedAtMs = now();
    for (let offset = 0; offset < ${sizeBytes};) {
      const end = Math.min(${sizeBytes}, offset + FILE_SAVE_WRITE_BYTES_MAX);
      let bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
      state.readCount++; state.maxReadBytes = Math.max(state.maxReadBytes, bytes.byteLength);
      await sink.write(offset, bytes);
      offset = end; state.writtenBytes = offset; bytes = null;
    }
    state.writeFinishedAtMs = now(); state.phase = 'closing';
    const first = sink.close(), second = sink.close();
    state.samePublicClosePromise = first === second;
    const saved = await first;
    state.result = { sizeBytes: saved.sizeBytes, state: sink.state, committed: sink.committed, writtenBytes: sink.writtenBytes };
    state.savedAtMs = now(); state.phase = 'saved';
  } catch (error) {
    state.error = { name: error.name, message: error.message }; state.phase = 'failed';
    if (sink) { try { await sink.abort(); } catch (cleanupError) { state.cleanupError = cleanupError.name; } }
  }
  document.querySelector('#status').textContent = state.phase;
};
window.__closeReady = true;
</script>`;

async function sample(page, boundary) {
  latest = await page.evaluate(() => ({ atMs: performance.timeOrigin + performance.now(),
    state: window.__closeState ?? { phase: 'loading' }, native: window.__closeNative }));
  const result = await sampler.request('sample', { progress: { phase: latest.state.phase, boundary,
    atMs: latest.atMs, realms: [latest] } });
  report.samples++;
  if (!result.complete) report.incompleteSamples++;
  if (report.boundaries.at(-1)?.phase !== latest.state.phase) {
    report.boundaries.push({ phase: latest.state.phase, atMs: latest.atMs, sample: result.sample,
      monotonicSeconds: result.monotonicSeconds, groups: result.groups });
    console.log(`NATIVE_CLOSE ${JSON.stringify({ pid: process.pid, phase: latest.state.phase, writtenBytes: latest.state.writtenBytes, atMs: latest.atMs })}`);
  }
  return result;
}

try {
  const sourceStat = await stat(sourcePath);
  assert.equal(sourceStat.size, 20_000_000_000);
  assert.ok(sourceStat.blocks * 512 >= sourceStat.size, 'Source must be a real non-sparse file');
  report.sourceBefore = { sizeBytes: sourceStat.size, mtimeMs: sourceStat.mtimeMs, ino: sourceStat.ino,
    knownSha256: sourceSha256, hashScope: 'Previously independently hashed full source; this run rechecks identity and target hash.' };
  report.expected = small ? await hashFile(sourcePath, sizeBytes - 1) : { sizeBytes, sha256: sourceSha256 };
  await mkdir(out);
  displayOwner = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
  displayExit = once(displayOwner, 'close').then(([code, signal]) => ({ code, signal }));
  let displayError = '';
  displayOwner.stderr.on('data', bytes => { displayError = (displayError + bytes).slice(-4096); });
  const lines = createInterface({ input: displayOwner.stdout });
  report.isolation = await bounded(Promise.race([once(lines, 'line').then(([line]) => JSON.parse(line)),
    displayExit.then(() => { throw new Error(`Display exited before readiness ${displayError}`); })]), 'display-ready');
  lines.close();
  report.displayRoot = await processIdentity(displayOwner.pid, 'Node-driver');
  const disk = await statfs(root);
  report.availableDiskBytes = disk.bavail * disk.bsize;
  assert.ok(report.availableDiskBytes > sizeBytes * 2 + 1024 ** 3, 'Insufficient target and staging capacity');
  const saveSource = await readFile('src/lib/transfer/file-save.ts', 'utf8');
  report.fileSaveSha256 = createHash('sha256').update(saveSource).digest('hex');
  report.harnessSha256 = createHash('sha256').update(await readFile(new URL(import.meta.url))).digest('hex');
  const saveModule = stripTypeScriptTypes(saveSource);
  httpServer = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': request.url === '/file-save.js' ? 'text/javascript' : 'text/html', 'Cache-Control': 'no-store' });
    response.end(request.url === '/file-save.js' ? saveModule : html);
  });
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  ports.push(port);
  browserServer = await chromium.launchServer({ channel: 'chrome', headless: false,
    env: { ...process.env, DISPLAY: report.isolation.display, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/file-close-native-no-bus', GTK_USE_PORTAL: '0' },
    args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--window-size=1280,900', '--remote-debugging-port=0'] });
  const browserRoot = await processIdentity(browserServer.process().pid, 'browser');
  assert.ok(browserRoot);
  const browserArguments = (await readFile(`/proc/${browserRoot.pid}/cmdline`, 'utf8')).split('\0');
  const profile = browserArguments.find(value => value.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
  assert.ok(profile);
  report.resources = { browserRoot, profile };
  const [debuggingPort] = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n');
  assert.match(debuggingPort, /^\d+$/);
  ports.push(Number(debuggingPort), Number(new URL(browserServer.wsEndpoint()).port));
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${debuggingPort}`, { noDefaults: true, isLocal: true });
  // The local SDK sends localPaths. A remote SDK uploads large files to a copy.
  assert.equal(browser._connection.isRemote(), false);
  report.localSdkConnection = !browser._connection.isRemote();
  report.browserVersion = browser.version();
  context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  await context.addInitScript(installNativeObservation);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction(() => window.__closeReady === true);
  sampler = await startTransferProcessSampler(path.join(root, 'process-samples'), [await processIdentity(process.pid, 'Node-driver'), browserRoot]);
  report.sampler = { identity: sampler.identity, registration: sampler.registration };
  sampleWorker = (async () => {
    while (!samplingStopped) {
      await sample(page, 'periodic');
      if (latest.state.phase === 'closing') {
        const started = latest.native.operations.close?.firstStartedAtMs;
        assert.ok(started && latest.atMs - started <= closeBudgetMs, 'Native close exceeded its 600-second diagnostic budget');
      }
      if (latest.state.phase === 'writing') assert.ok(latest.atMs - latest.state.writeStartedAtMs <= writeBudgetMs, 'Native writes exceeded diagnostic budget');
      await sleep(1000);
    }
  })();
  // Attach immediately while native dialog work proceeds, preserving rejection.
  sampleWorker.catch(() => {});
  stage = 'source-selection';
  const chooserReady = page.waitForEvent('filechooser');
  await page.locator('#source').click();
  const chooser = await chooserReady;
  const selectionStartedAtMs = Date.now();
  await chooser.setFiles(sourcePath);
  const session = await context.newCDPSession(page);
  const remoteFile = await session.send('Runtime.evaluate', { expression: 'document.querySelector("#source").files[0]' });
  assert.ok(remoteFile.result.objectId);
  const fileInfo = await session.send('DOM.getFileInfo', { objectId: remoteFile.result.objectId });
  assert.equal(await realpath(fileInfo.path), await realpath(sourcePath));
  await session.send('Runtime.releaseObject', { objectId: remoteFile.result.objectId });
  await session.detach();
  report.sourceSelection = { nativePath: fileInfo.path, originalPath: sourcePath, elapsedMs: Date.now() - selectionStartedAtMs, directPath: true };
  stage = 'native-write-close';
  await page.getByRole('button', { name: '保存选中文件', exact: true }).click();
  await exec('python3', ['scripts/verify/x11-file-dialog.py', '--display', report.isolation.display,
    '--run-pid', String(process.pid), '--action', 'save', '--path', targetPath,
    '--screenshot', path.join(root, 'native-picker.png')], { timeout: 30_000 });
  await Promise.race([page.waitForFunction(() => ['saved', 'failed'].includes(window.__closeState.phase), {}, { timeout: writeBudgetMs + closeBudgetMs + 30_000 }), sampleWorker]);
  samplingStopped = true;
  await sampleWorker;
  await sample(page, 'native-finished');
  report.final = latest;
  assert.equal(latest.state.phase, 'saved', JSON.stringify(latest.state.error));
  assert.deepEqual(latest.state.result, { sizeBytes, state: 'saved', committed: true, writtenBytes: sizeBytes });
  assert.equal(latest.state.samePublicClosePromise, true);
  assert.equal(latest.state.maxReadBytes, 256 * 1024);
  assert.equal(latest.state.readCount, Math.ceil(sizeBytes / (256 * 1024)));
  assert.deepEqual(latest.native.unhandled, []);
  assert.equal(latest.native.trustedSaveClick.trusted, true);
  assert.equal(latest.native.trustedSaveClick.active, true);
  for (const name of ['showSaveFilePicker', 'createWritable', 'close', 'getFile']) {
    const op = latest.native.operations[name];
    assert.equal(op.started, 1, name); assert.equal(op.resolved, 1, name); assert.equal(op.pending, 0, name);
  }
  assert.equal(latest.native.operations.write.bytes, sizeBytes);
  assert.equal(latest.native.operations.write.maxBytes, 256 * 1024);
  assert.equal(latest.native.operations.write.maxPending, 1);
  assert.equal(latest.native.operations.abort?.started ?? 0, 0);
  const close = latest.native.operations.close;
  report.nativeCloseMs = close.lastSettledAtMs - close.firstStartedAtMs;
  assert.ok(report.nativeCloseMs <= closeBudgetMs);
  assert.ok(latest.native.operations.getFile.firstStartedAtMs >= close.lastSettledAtMs);
  stage = 'host-hash';
  report.target = await hashFile(targetPath);
  assert.deepEqual(report.target, report.expected);
  const after = await stat(sourcePath);
  assert.equal(after.size, sourceStat.size); assert.equal(after.mtimeMs, sourceStat.mtimeMs); assert.equal(after.ino, sourceStat.ino);
  report.passed = true;
  console.log(`PASS native close ${sizeBytes} bytes in ${report.nativeCloseMs.toFixed(1)} ms; target SHA-256 ${report.target.sha256}`);
} catch (error) {
  report.passed = false;
  report.failure = { stage, name: error.name, message: error.message, stack: error.stack };
  report.final = latest;
  process.exitCode = 1;
} finally {
  samplingStopped = true;
  const cleanup = async (label, work) => {
    try { return await bounded(work, label); }
    catch (error) { report.cleanupErrors.push({ stage: label, name: error.name, message: error.message }); }
  };
  if (sampleWorker) await cleanup('sample-worker', sampleWorker);
  if (context) await cleanup('context-close', context.close());
  if (browser) await cleanup('cdp-disconnect', browser.close());
  if (browserServer) {
    await cleanup('browser-server-close', browserServer.close());
    if (await processIdentity(browserServer.process().pid, 'browser')) await cleanup('browser-server-kill', browserServer.kill());
  }
  if (sampler) {
    for (let attempt = 0; attempt < 10; attempt++) {
      report.exitSample = await cleanup('browser-exit-sample', sampler.request('sample', { progress: { phase: 'cleanup', boundary: 'browser-exited', atMs: Date.now(), realms: [] } }));
      if (report.exitSample?.browserIdentities.length === 0) break;
      await sleep(100);
    }
    report.samplerStop = await cleanup('sampler-stop', sampler.stop());
    if (!report.samplerStop) { sampler.child.kill('SIGTERM'); await cleanup('sampler-forced-exit', sampler.exited); }
    if (!report.samplerStop?.transportComplete) report.cleanupErrors.push({ stage: 'sampler-transport', name: 'Error' });
  }
  if (report.resources) {
    const remaining = await processIdentity(report.resources.browserRoot.pid, 'browser');
    report.resources.browserRootExited = !remaining || remaining.startTicks !== report.resources.browserRoot.startTicks;
    report.resources.browserTreeExited = report.exitSample?.browserIdentities.length === 0;
    if (report.resources.browserRootExited && report.resources.browserTreeExited) {
      await cleanup('profile-remove', rm(report.resources.profile, { recursive: true, force: true }));
      report.resources.profileRemoved = !(await stat(report.resources.profile).catch(() => null));
    }
    if (!report.resources.browserRootExited || !report.resources.browserTreeExited || !report.resources.profileRemoved) report.cleanupErrors.push({ stage: 'browser-resource-receipt', name: 'Error' });
  }
  if (displayOwner) {
    displayOwner.stdin.end();
    report.displayExit = await cleanup('display-close', displayExit);
    if (!report.displayExit) { displayOwner.kill('SIGTERM'); report.displayExit = await cleanup('display-terminate', displayExit); }
    await cleanup('display-receipt', (async () => {
      report.isolationClosed = JSON.parse(await readFile(path.join(root, 'isolation-closed.json'), 'utf8'));
      assert.equal(report.displayExit.code, 0);
      for (const key of ['launcherPid', 'ownerPid', 'xephyrPid', 'xephyrStart', 'display', 'hostWindow']) assert.equal(report.isolationClosed[key], report.isolation[key]);
      assert.ok(report.isolationClosed.xephyrExitCode !== null);
    })());
  }
  if (httpServer) await cleanup('http-close', new Promise(resolve => httpServer.close(resolve)));
  report.ports = [];
  for (const port of ports) {
    const closed = await new Promise(resolve => {
      const socket = createConnection({ port, host: '127.0.0.1' });
      socket.setTimeout(1000);
      socket.once('connect', () => { socket.destroy(); resolve(false); });
      socket.once('error', error => resolve(error.code === 'ECONNREFUSED'));
      socket.once('timeout', () => { socket.destroy(); resolve(false); });
    });
    report.ports.push({ port, closed });
    if (!closed) report.cleanupErrors.push({ stage: 'port-close', port, name: 'Error' });
  }
  if (report.cleanupErrors.length) { report.passed = false; process.exitCode = 1; }
  report.finishedAt = new Date().toISOString();
  await mkdir(out, { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Report ${reportPath}`);
}
