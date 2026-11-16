import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import path from 'node:path';
import WebSocket from 'ws';
import { build } from 'esbuild';
import { downloadFixtureHtml } from './file-download-fixture.mjs';

const exec = promisify(execFile);
const serial = '3a8ed65';
const pauseBeforeCleanup = process.argv.includes('--pause-before-cleanup');
assert.ok(!pauseBeforeCleanup || process.stdin.isTTY, '--pause-before-cleanup requires an interactive terminal');
const input = pauseBeforeCleanup ? createInterface({ input: process.stdin }) : null;
const out = path.resolve('output/transfer-rooms', `run-${process.pid}`, 'file-android');
const prefix = `s026-${Date.now()}-${process.pid}`;
const report = {
  startedAt: new Date().toISOString(), serial, prefix, out, cases: [], checks: [],
  requests: [], sourceRequests: [], downloadRequests: [], pageErrors: [], before: {},
  scope: 'Android Chrome, production download module and original worker, HTTP readiness fixture, actual device files.',
  activationControl: { method: 'Runtime.evaluate', userGesture: false, clickMethod: 'Input.dispatchTouchEvent, checked in trusted click event' },
  sourceTimeoutMs: 15000,
  downloadControl: 'Existing device preferences and native confirmation. No download behavior override.',
};
let server, socket, forwardPort, reversePort, target;
let forwardCreated = false, reverseCreated = false;
let stage = 'setup';
let sequence = 0;
const pending = new Map();
const adb = async (...args) => {
  const result = await exec('adb', ['-s', serial, ...args], { timeout: 20000, maxBuffer: 4 * 1024 * 1024 });
  return { stdout: result.stdout.trim(), stderr: result.stderr.trim() };
};
const save = () => writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
async function until(predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await sleep(200);
  }
  throw new Error(`Condition timeout at ${stage}`);
}
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout ${method}`)); }, 20000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function read(expression) {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: false });
  assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
async function touch(selector) {
  await send('Page.bringToFront');
  const point = await read(`(() => { const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
function expected(sizeBytes) {
  const hash = createHash('sha256');
  for (let offset = 0; offset < sizeBytes;) {
    const bytes = Buffer.alloc(Math.min(256 * 1024, sizeBytes - offset));
    for (let index = 0; index < bytes.length; index++) bytes[index] = ((offset + index) * 31 + 17) % 256;
    hash.update(bytes); offset += bytes.length;
  }
  return hash.digest('hex');
}
async function diskHash(file) {
  const hash = createHash('sha256');
  let sizeBytes = 0;
  for await (const bytes of createReadStream(file)) { hash.update(bytes); sizeBytes += bytes.length; }
  return { sizeBytes, sha256: hash.digest('hex') };
}
async function directory() {
  return adb('shell', 'ls', '-la', '/sdcard/Download');
}
async function chromeFocus() {
  return until(async () => {
    const focus = await adb('shell', 'dumpsys', 'window');
    const current = focus.stdout.split('\n').find(line => line.includes('mCurrentFocus')) ?? '';
    return /com\.android\.chrome/.test(current) ? focus : null;
  }, 15000);
}
async function nativeSnapshot(name) {
  const screenshot = await exec('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 20000 });
  await writeFile(path.join(out, `${name}.png`), screenshot.stdout);
  return { screenshot: `${name}.png` };
}
async function actualFile(config) {
  const remote = `/sdcard/Download/${config.name}`;
  const stat = await until(async () => {
    const result = await adb('shell', 'stat', '-c', '%s,%i,%Y', remote).catch(() => null);
    if (!result || !/^\d+,\d+,\d+$/.test(result.stdout)) return null;
    return Number(result.stdout.split(',')[0]) === config.sizeBytes ? result : null;
  }, 90000);
  const local = path.join(out, config.name);
  const pull = await adb('pull', remote, local);
  const receipt = await diskHash(local);
  assert.equal(receipt.sizeBytes, config.sizeBytes);
  assert.equal(receipt.sha256, expected(config.sizeBytes));
  return { remote, local, stat, pull, ...receipt };
}
async function observe(config, expectedTerminal = 'done', cancel = false) {
  stage = config.name;
  const observation = { config, expectedTerminal, startedAt: new Date().toISOString() };
  report.cases.push(observation);
  console.log(`CASE ${report.cases.length} ${config.name}`);
  await save();
  await adb('shell', 'input', 'keyevent', '224');
  await adb('shell', 'wm', 'dismiss-keyguard');
  await send('Page.bringToFront');
  observation.focus = await chromeFocus();
  await until(async () => !await read('navigator.userActivation.isActive'));
  observation.before = { downloadRequests: report.downloadRequests.length, files: await directory() };
  await read(`window.configure(${JSON.stringify({ activation: true, sourceTimeoutMs: 15000, ...config })})`);
  await touch('#receive');
  await until(() => read('window.jobs.at(-1)?.config.name === window.config.name && window.jobs.at(-1).samples.some(item => item.phase === "request")'));
  if (cancel) {
    if (config.order === 'sink-first') {
      await until(() => read('window.jobs.at(-1)?.samples.some(item => item.phase === "consumed") && window.jobs.at(-1)?.samples.some(item => item.phase === "open-ready")'));
    }
    console.log(`CANCEL ${config.name}`);
    await touch('#cancel');
  }
  console.log(`WAIT terminal ${config.name}; native confirmation may need completion on device`);
  await until(() => read('window.result !== null'), 90000);
  if (expectedTerminal === 'error') {
    await until(() => read('window.jobs.at(-1)?.samples.some(item => item.phase === "late-source-ignored")'), config.sourceDelayMs + 10000);
  }
  observation.result = await read('window.jobs.at(-1)');
  const result = observation.result;
  assert.equal(result.cleanupError, undefined, JSON.stringify(result.cleanupError));
  assert.ok(result.frameCount <= 1, 'Serial downloads must reuse one iframe slot');
  const marks = phase => result.samples.filter(sample => sample.phase === phase);
  const click = marks('click')[0];
  assert.equal(click.isTrusted, true);
  assert.equal(click.isActive, true);
  assert.equal(result.phase, expectedTerminal, JSON.stringify(result));
  assert.equal(marks('request').length, 1);
  if (expectedTerminal === 'done') {
    assert.equal(result.state, 'delivered');
    const requestAtMs = marks('request')[0].atMs;
    const sourceReady = marks('source-ready')[0];
    const openCallAtMs = marks('open-call')[0].atMs;
    const openReadyAtMs = marks('open-ready')[0].atMs;
    assert.ok(marks('register')[0].atMs <= marks('consumed')[0].atMs);
    assert.ok(marks('write')[0].atMs >= Math.max(sourceReady.atMs, openReadyAtMs));
    assert.ok(marks('delivered')[0].atMs >= marks('write').at(-1).atMs);
    if (config.order === 'sink-first') assert.ok(openCallAtMs <= requestAtMs);
    else assert.ok(openCallAtMs >= sourceReady.atMs);
    if (config.sourceDelayMs === 6000) {
      assert.ok(sourceReady.atMs - requestAtMs >= 5900);
      assert.equal(sourceReady.isActive, false);
    }
    assert.equal(marks('register').length, 1);
    assert.equal(marks('consumed').length, 1);
    assert.equal(result.closeCalls, 1);
    assert.equal(result.maxWriteBytes, 256 * 1024);
    observation.actualFile = await actualFile(config);
  } else {
    assert.equal(result.writeCalls, 0);
    assert.equal(result.closeCalls, 0);
    assert.equal(marks('late-source-ignored').length, 1);
    if (cancel) {
      assert.equal(marks('cancel').length, 1);
      assert.equal(marks('cancel')[0].isTrusted, true);
      assert.equal(result.error.name, 'AbortError');
    }
    if (config.order === 'request-first') {
      assert.equal(marks('open-call').length, 0);
      assert.equal(marks('register').length, 0);
      assert.equal(result.token, undefined);
    } else {
      assert.equal(result.state, 'aborted');
      assert.equal(marks('consumed').length, 1);
    }
    if (!cancel) {
      assert.equal(result.error.name, 'TimeoutError');
      const timeout = marks('source-timeout')[0];
      const elapsedMs = timeout.atMs - marks('request')[0].atMs;
      assert.ok(elapsedMs >= 14990 && elapsedMs < 17000, `Source deadline observed at ${elapsedMs}ms`);
    }
  }
  observation.downloadRequests = report.downloadRequests.filter(request => request.url.endsWith(`/${result.token}`));
  assert.equal(observation.downloadRequests.length, result.token ? 1 : 0);
  observation.after = { files: await directory(), native: await nativeSnapshot(`case-${report.cases.length}`) };
  if (expectedTerminal === 'error') assert.ok(!observation.after.files.stdout.includes(config.name), 'Cancelled/timeout target remains on device');
  observation.finishedAt = new Date().toISOString();
  report.checks.push({ name: config.name, passed: true });
  await save();
  console.log(`PASS ${config.name}`);
  return result;
}
try {
  await mkdir(out, { recursive: true });
  report.inputs = {};
  for (const file of ['src/lib/transfer/file-download.ts', 'src/lib/transfer/file-sink.ts', 'public/transfer/download/worker.js', 'scripts/verify/file-download-fixture.mjs', 'scripts/verify/verify-file-download-android.mjs']) {
    report.inputs[file] = createHash('sha256').update(await readFile(file)).digest('hex');
  }
  report.before = { forward: await adb('forward', '--list'), reverse: await adb('reverse', '--list'), files: await directory(),
    chrome: await adb('shell', 'dumpsys', 'package', 'com.android.chrome'),
    screen: await adb('shell', 'wm', 'size'), power: await adb('shell', 'dumpsys', 'power') };
  const compiled = await build({ entryPoints: ['src/lib/transfer/file-download.ts'], bundle: true, write: false, format: 'esm', platform: 'browser' });
  const worker = await readFile('public/transfer/download/worker.js');
  const html = downloadFixtureHtml({ activation: true, waits: true, mobile: true });
  server = createServer((request, response) => {
    report.requests.push({ url: request.url, atMs: Date.now() });
    if (request.url.startsWith('/source?')) {
      const query = new URL(request.url, 'http://localhost').searchParams;
      const delayMs = Number(query.get('delayMs'));
      const source = { name: query.get('name'), delayMs, requestedAtMs: Date.now() };
      report.sourceRequests.push(source);
      const timer = setTimeout(() => { source.respondedAtMs = Date.now(); response.writeHead(200, { 'Cache-Control': 'no-store' }); response.end('source-ready'); }, delayMs);
      response.on('close', () => { source.closedAtMs = Date.now(); clearTimeout(timer); });
      return;
    }
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const body = pathname === '/transfer/' ? html : request.url === '/module.js' ? compiled.outputFiles[0].text
      : request.url === '/transfer/download/worker.js' ? worker : null;
    response.writeHead(body === null ? 404 : 200, { 'Content-Type': pathname === '/transfer/' ? 'text/html' : 'text/javascript', 'Cache-Control': 'no-store' });
    response.end(body ?? 'Not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  reversePort = server.address().port;
  const forwarded = await adb('forward', 'tcp:0', 'localabstract:chrome_devtools_remote');
  assert.match(forwarded.stdout, /^\d+$/);
  forwardPort = Number(forwarded.stdout); forwardCreated = true;
  assert.ok(!report.before.reverse.stdout.split('\n').some(line => line.split(/\s+/).includes(`tcp:${reversePort}`)), 'HTTP reverse port already belongs to another mapping');
  await adb('reverse', `tcp:${reversePort}`, `tcp:${reversePort}`); reverseCreated = true;
  report.ports = { forwardPort, reversePort };
  const debugBase = `http://127.0.0.1:${forwardPort}`;
  report.before.targets = await fetch(`${debugBase}/json/list`).then(response => response.json());
  report.browser = await fetch(`${debugBase}/json/version`).then(response => response.json());
  await adb('shell', 'input', 'keyevent', '224');
  await adb('shell', 'wm', 'dismiss-keyguard');
  report.awake = await chromeFocus();
  const pageUrl = `http://127.0.0.1:${reversePort}/transfer/?run=${prefix}`;
  report.pageUrl = pageUrl;
  report.targetIntent = await adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', pageUrl, '-p', 'com.android.chrome');
  target = await until(async () => {
    const targets = await fetch(`${debugBase}/json/list`).then(response => response.json());
    const created = targets.filter(item => item.url === pageUrl && !report.before.targets.some(old => old.id === item.id));
    assert.ok(created.length <= 1, 'Multiple owned targets appeared after one ACTION_VIEW intent');
    return created[0];
  });
  report.target = target;
  socket = new WebSocket(target.webSocketDebuggerUrl);
  socket.on('message', raw => {
    const message = JSON.parse(raw);
    if (message.id) {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id); clearTimeout(request.timer);
      if (message.error) request.reject(new Error(message.error.message)); else request.resolve(message.result);
      return;
    }
    if (message.method === 'Network.requestWillBeSent' && /\/transfer\/download\/[0-9a-f-]{36}$/.test(new URL(message.params.request.url).pathname)) {
      report.downloadRequests.push({ url: message.params.request.url, atMs: Date.now(), timestamp: message.params.timestamp });
    }
    if (message.method === 'Runtime.exceptionThrown') report.pageErrors.push(message.params.exceptionDetails);
  });
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  await send('Page.bringToFront');
  await until(() => read('window.ready === true'));
  await chromeFocus();
  // Keep subsequent touches below Chrome's native download-completed banner.
  await read("document.body.style.paddingTop = '160px'");
  report.page = await read('({ userAgent: navigator.userAgent, secureContext: isSecureContext, width: innerWidth, height: innerHeight, active: navigator.userActivation.isActive })');
  report.page.controlPaddingTopPx = 160;
  report.before.native = await nativeSnapshot('before');
  await save();
  const config = (name, order, sourceDelayMs) => ({ name: `${prefix}-${name}.bin`, order, sourceDelayMs, sizeBytes: 262145 });
  for (const order of ['request-first', 'sink-first']) {
    for (const delayMs of [0, 6000]) await observe(config(`${order}-${delayMs}`, order, delayMs));
  }
  for (const order of ['request-first', 'sink-first']) {
    await observe(config(`${order}-cancel`, order, 6000), 'error', true);
    await observe(config(`${order}-recovery`, order, 0));
  }
  await observe(config('sink-first-timeout', 'sink-first', 17000), 'error');
  await observe(config('timeout-recovery', 'sink-first', 0));
  const tokens = report.cases.map(item => item.result.token).filter(Boolean);
  assert.equal(new Set(tokens).size, tokens.length);
  assert.equal(report.downloadRequests.length, tokens.length);
  assert.equal(report.sourceRequests.length, report.cases.length);
  assert.equal(report.pageErrors.length, 0, JSON.stringify(report.pageErrors));
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = { stage, name: error.name, message: error.message, stack: error.stack };
  console.error(error);
  try { report.failure.job = await read('window.jobs?.at(-1)'); } catch { /* Connection failures can precede the page. */ }
  try { report.failure.native = await nativeSnapshot('failure'); } catch (snapshotError) { report.failure.snapshotError = String(snapshotError); }
  process.exitCode = 1;
} finally {
  if (pauseBeforeCleanup) {
    await save();
    console.log(`PAUSED before cleanup; report ${path.join(out, 'report.json')}; enter a line after native download inspection`);
    await once(input, 'line');
  }
  report.cleanup = { errors: [] };
  try {
    report.cleanup.filesBefore = await directory();
    const ownedNames = report.cleanup.filesBefore.stdout.split('\n').map(line => line.trim().split(/\s+/).at(-1)).filter(name => name.startsWith(`${prefix}-`));
    report.cleanup.removedFiles = ownedNames;
    for (const name of ownedNames) await adb('shell', 'rm', `/sdcard/Download/${name}`);
    report.cleanup.filesAfter = await directory();
  } catch (error) { report.cleanup.errors.push(String(error)); }
  if (forwardCreated) {
    try {
      if (socket?.readyState === WebSocket.OPEN) {
        report.cleanup.unregistered = await read('navigator.serviceWorker.getRegistrations().then(items => Promise.all(items.map(item => item.unregister())))');
      }
    } catch (error) { report.cleanup.errors.push(String(error)); }
    try {
      const debugBase = `http://127.0.0.1:${forwardPort}`;
      const targets = await fetch(`${debugBase}/json/list`).then(result => result.json());
      const ownedTargets = targets.filter(item => item.id === target?.id || (report.pageUrl && item.url === report.pageUrl
        && !report.before.targets.some(previous => previous.id === item.id)));
      report.cleanup.closedTargets = [];
      for (const owned of ownedTargets) {
        const response = await fetch(`${debugBase}/json/close/${owned.id}`);
        report.cleanup.closedTargets.push({ id: owned.id, status: response.status, response: await response.text() });
      }
      report.cleanup.targetsAfter = await until(async () => {
        const remaining = await fetch(`${debugBase}/json/list`).then(result => result.json());
        return remaining.some(item => ownedTargets.some(owned => owned.id === item.id)) ? null : remaining;
      });
    } catch (error) { report.cleanup.errors.push(String(error)); }
  }
  input?.close();
  socket?.close();
  for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('CDP connection closed during cleanup')); }
  pending.clear();
  if (reverseCreated) { try { await adb('reverse', '--remove', `tcp:${reversePort}`); } catch (error) { report.cleanup.errors.push(String(error)); } }
  if (forwardCreated) { try { await adb('forward', '--remove', `tcp:${forwardPort}`); } catch (error) { report.cleanup.errors.push(String(error)); } }
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  try { report.cleanup.forwardAfter = await adb('forward', '--list'); report.cleanup.reverseAfter = await adb('reverse', '--list'); } catch (error) { report.cleanup.errors.push(String(error)); }
  if (report.cleanup.forwardAfter?.stdout !== report.before.forward?.stdout || report.cleanup.reverseAfter?.stdout !== report.before.reverse?.stdout) { report.cleanup.errors.push('ADB mappings differ from baseline'); }
  if (report.cleanup.targetsAfter?.some(item => item.id === target?.id)) report.cleanup.errors.push('Owned Chrome target remains');
  if (report.cleanup.errors.length) { report.passed = false; process.exitCode = 1; }
  report.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, report: path.join(out, 'report.json') }));
}
