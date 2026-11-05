import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { createTransferProductProbePlugin } from './transfer-product-probe.mjs';

const out = path.resolve('output/transfer-product-measurement-native', `run-${process.pid}-${crypto.randomUUID()}`);
await mkdir(out, { recursive: true });
const report = { step: 'S140', passed: true, checks: [], sources: [], resources: {},
  scope: 'Single installed authority/source/save consumer with real FileChooser, Blob and GTK/FileSave APIs. Original RTC/dispatch/session modules use deterministic PC/channel and explicit room callback. No real room runtime/JWT/TTL/DB, full bootstrap, ACK scheduling or total-memory certification.' };
const sourceBytes = Buffer.from([3, 1, 4, 1, 5, 9, 2]);
const sourcePath = path.join(out, 'source.bin'); await writeFile(sourcePath, sourceBytes);
const expectedHash = createHash('sha256').update(sourceBytes).digest('hex');
const consumer = path.join(out, 'consumer.mjs');
await writeFile(consumer, `export const event = (name, context) => window.probe.event(name, context);
export const invoke = (name, context, call) => window.probe.invoke(name, context, call);\n`);
const bundle = await build({ stdin: { contents: `
import { installTransferProductMeasurement } from './scripts/verify/transfer-product-measurement.mjs';
import { createFileDraft } from './src/lib/transfer/file-draft.ts';
import { createFileDispatch } from './src/lib/transfer/file-dispatch.ts';
import { createRtcSession } from './src/lib/transfer/rtc-session.ts';
import { encodeFileChunk } from './src/lib/transfer/file-protocol.ts';
const originals = [[window,'showSaveFilePicker'],[Blob.prototype,'slice'],[Blob.prototype,'arrayBuffer'],
  [FileSystemFileHandle.prototype,'createWritable'],[FileSystemFileHandle.prototype,'getFile'],
  ...['write','close','abort'].map(name => [FileSystemWritableFileStream.prototype,name])].map(([target,name]) => {
    while (!Object.hasOwn(target,name)) target=Object.getPrototypeOf(target);
    return { target,name,descriptor:Object.getOwnPropertyDescriptor(target,name) };
  });
class Channel extends EventTarget {
  readyState = 'open';
  bufferedAmount = 0;
  send(data) {
    if (data instanceof ArrayBuffer) this.wire = data;
    else this.control = JSON.parse(data);
  }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }
  receive(data) {
    const frame = data instanceof ArrayBuffer ? data : JSON.stringify({ version: 1, ...data });
    this.dispatchEvent(new MessageEvent('message', { data: frame }));
  }
}
class PC extends EventTarget {
  connectionState = 'connected';
  sctp = { maxMessageSize: 65536 };
  createDataChannel(label) {
    const channel = new Channel();
    channel.label = channel.protocol = label;
    channel.ordered = true;
    channel.maxRetransmits = channel.maxPacketLifeTime = null;
    return channel;
  }
  async createOffer() { return { type: 'offer', sdp: 'deterministic' }; }
  async setLocalDescription(value) { this.localDescription = value; }
  close() { this.connectionState = 'closed'; }
}
window.RTCPeerConnection = PC;
const api = installTransferProductMeasurement(window, { realmId: 'native-fixture', delayMs: 2 });
let channel, sourceContext, receiveId, receiveSignal, selected, originalFile;
let exact = true, activation = false;
window.probe = {
  event(name, context) {
    api.event(name, context);
    if (name === 'channel-bound' && context.kind === 'file') channel = context.channel;
    if (name === 'transfer-created' && context.transfer.direction === 'send') sourceContext = context;
    if (name === 'save-owned') {
      exact &&= context.signal === receiveSignal && context.stream instanceof FileSystemWritableFileStream;
    }
  },
  invoke(name, context, call) {
    let original;
    if (name === 'source-read') exact &&= context.file === originalFile;
    if (name === 'save-open') {
      activation = navigator.userActivation.isActive;
      receiveSignal = context.signal;
    }
    const result = api.invoke(name, context, () => { original = call(); return original; });
    exact &&= result === original;
    return result;
  }
};
const mount = {}, lifetime = new AbortController(), room = { memberId: 'a' };
const context = { mount, room, generation: 1, signal: lifetime.signal, current: () => !lifetime.signal.aborted };
const draft = api.invoke('mount-draft', { mount, signal: lifetime.signal }, () => createFileDraft());
api.event('room-joined', context);
let dispatch;
const rtc = api.invoke('room-rtc', context, () => createRtcSession('a', () => true, {
  states() {}, text() {}, sent() {}, fileCleanupError() {},
  file(event) { dispatch?.transfer(event); }
}));
dispatch = api.invoke('room-dispatch', context, () => createFileDispatch(rtc.files, {
  changed(snapshot) { if (snapshot.submitted) draft.remove(snapshot.sourceId); }, cleanupError() {}
}));
api.setTeardown(async () => {
  api.event('room-stop', { mount, generation: 1 });
  await Promise.all([dispatch.dispose(), rtc.dispose()]);
  lifetime.abort();
});
rtc.members([{ memberId: 'a' }, { memberId: 'b' }]);
document.querySelector('input').onchange = event => {
  originalFile = event.target.files[0];
  draft.add([originalFile]);
  selected = draft.entries()[0];
};
document.querySelector('#source').onclick = () => {
  dispatch.submit([selected], ['b']);
  channel.receive({ type: 'file-accept', transferId: sourceContext.transfer.offer.transferId });
};
window.prepareSave = () => {
  receiveId = crypto.randomUUID();
  channel.receive({ type: 'file-offer', transferId: receiveId, name: 's140-native.bin', sizeBytes: 7, mediaType: '', chunkBytes: 16356 });
};
document.querySelector('#save').onclick = () => {
  window.accepted = false;
  rtc.files.accept('b', receiveId).then(() => { window.accepted = true; }, error => { window.failure = String(error); });
};
window.writeSample = () => channel.receive(encodeFileChunk(receiveId, 0, new Uint8Array([3, 1, 4, 1, 5, 9, 2])));
window.finishSample = sha256 => channel.receive({ type: 'file-end', transferId: receiveId, sizeBytes: 7, sha256 });
window.finishSource = () => channel.receive({ type: 'file-ack', transferId: sourceContext.transfer.offer.transferId, writtenBytes: 7 });
window.confirmSource = () => channel.receive({ type: 'file-saved', transferId: sourceContext.transfer.offer.transferId, sizeBytes: 7, sha256: channel.control.sha256 });
window.stopFixture = () => api.stop();
window.inspect = () => ({ state: api.snapshot(), exact, activation, sourceWire: !!channel?.wire,
  control: channel?.control?.type,
  restored: originals.every(method => Object.getOwnPropertyDescriptor(method.target, method.name)?.value === method.descriptor.value) });
window.ready = true;
`, resolveDir: process.cwd(), sourcefile: 's140-native.mjs' }, bundle: true, write: false, platform: 'browser', format: 'iife',
plugins: [createTransferProductProbePlugin({ probeModule: consumer, onSource: source => report.sources.push(source) })] });
await writeFile(path.join(out, 'fixture.js'), bundle.outputFiles[0].text);
report.bundleSha256 = createHash('sha256').update(bundle.outputFiles[0].text).digest('hex');
async function identity(pid) {
  try { return { pid, startTicks: (await readFile(`/proc/${pid}/stat`, 'utf8')).split(')').at(-1).trim().split(/\s+/)[19] }; }
  catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
}
await mkdir(path.resolve('output/transfer-rooms', `run-${process.pid}`), { recursive: true });
const display = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
report.resources.displayProcess = await identity(display.pid);
let displayLog = '', displayErrors = '', isolation, context, server, browserRoot;
display.stderr.on('data', chunk => { displayErrors += chunk; });
const displayReady = new Promise((resolve, reject) => {
  display.stdout.on('data', chunk => { displayLog += chunk; if (displayLog.includes('\n')) {
    try { resolve(JSON.parse(displayLog.split('\n')[0])); } catch (error) { reject(error); }
  } });
  display.once('error', reject); display.once('exit', code => reject(Error(`Display exited before ready ${code}`)));
});
const displayExit = new Promise((resolve, reject) => { display.once('error', reject); display.once('exit', (code, signal) => resolve({ code, signal })); });
try {
  isolation = await displayReady; report.resources.isolation = isolation;
  server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', request.url === '/fixture.js' ? 'text/javascript' : 'text/html');
    response.end(request.url === '/fixture.js' ? bundle.outputFiles[0].text
      : '<!doctype html><title>S140 native composition</title><input type="file"><button id="source">Read selected source</button><button id="save">Save sample</button><script src="/fixture.js"></script>');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  report.resources.port = server.address().port;
  const profile = path.join(isolation.root, 'profile'); report.resources.profile = profile;
  context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: false,
    env: { ...process.env, DISPLAY: isolation.display, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/s140-owned-no-bus', GTK_USE_PORTAL: '0' },
    args: ['--no-sandbox', '--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--window-size=1280,900'] });
  for (const entry of await readdir('/proc')) if (/^\d+$/.test(entry)) {
    try {
      const command = (await readFile(`/proc/${entry}/cmdline`, 'utf8')).split('\0');
      if (command.includes(`--user-data-dir=${profile}`) && !command.some(arg => arg.startsWith('--type='))) browserRoot = await identity(Number(entry));
    } catch (error) { if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error; }
  }
  assert.ok(browserRoot); report.resources.browserRoot = browserRoot;
  const page = await context.newPage(); page.setDefaultTimeout(20000);
  let pageErrors = 0, firstPageError = null;
  page.on('pageerror', error => { pageErrors++; firstPageError ??= String(error.stack).slice(0, 4096); });
  await page.goto(`http://127.0.0.1:${report.resources.port}/`); await page.waitForFunction(() => window.ready);
  const chooserPromise = page.waitForEvent('filechooser'); await page.locator('input').click();
  const chooser = await chooserPromise; await chooser.setFiles(sourcePath);
  await page.getByRole('button', { name: 'Read selected source' }).click();
  await page.waitForFunction(() => window.inspect().sourceWire);
  report.sourceRead = await page.evaluate(() => window.inspect());
  assert.equal(report.sourceRead.state.source.read.settled, 1); assert.equal(report.sourceRead.state.source.read.inputBytes, 7);
  await page.evaluate(() => window.prepareSave());
  const target = path.join(isolation.root, 'saved.bin');
  await page.getByRole('button', { name: 'Save sample', exact: true }).click();
  const dialog = await promisify(execFile)('python3', ['scripts/verify/x11-file-dialog.py', '--run-pid', String(process.pid),
    '--display', isolation.display, '--action', 'save', '--path', target, '--screenshot', path.join(isolation.root, 'picker.png')], { timeout: 30000 });
  await writeFile(path.join(out, 'dialog.log'), dialog.stdout + dialog.stderr);
  await page.waitForFunction(() => window.accepted || window.failure);
  assert.equal(await page.evaluate(() => window.failure ?? null), null);
  report.opened = await page.evaluate(() => window.inspect());
  assert.equal(report.opened.state.directions.owners.length, 2); assert.equal(report.opened.state.counts.bound, 1);
  await page.evaluate(() => window.writeSample());
  await page.waitForFunction(() => window.inspect().state.counts.writeContinuations === 1);
  await page.evaluate(sha256 => window.finishSample(sha256), expectedHash);
  await page.waitForFunction(() => window.inspect().state.counts.finishContinuations === 1 && window.inspect().state.retainedDirections === 1);
  await page.evaluate(() => window.finishSource());
  await page.waitForFunction(() => window.inspect().control === 'file-end'); await page.evaluate(() => window.confirmSource());
  await page.waitForFunction(() => window.inspect().state.retainedDirections === 0);
  await page.evaluate(() => window.stopFixture()); await page.waitForFunction(() => window.inspect().state.complete);
  report.final = await page.evaluate(() => window.inspect()); report.pageErrors = pageErrors; report.firstPageError = firstPageError;
  assert.equal(report.final.exact, true); assert.equal(report.final.activation, true); assert.equal(report.final.restored, true);
  assert.equal(report.final.state.directions.counters.peakOwners, 2); assert.equal(report.final.state.counts.released, 2);
  assert.equal(report.final.state.save.public.native.operations.abort.native.started, 0); assert.equal(pageErrors, 0);
  const hash = createHash('sha256'); let sizeBytes = 0;
  for await (const bytes of createReadStream(target, { highWaterMark: 4096 })) { hash.update(bytes); sizeBytes += bytes.length; }
  report.disk = { sizeBytes, sha256: hash.digest('hex') }; assert.equal(sizeBytes, 7); assert.equal(report.disk.sha256, expectedHash);
  await copyFile(path.join(isolation.root, 'picker.png'), path.join(out, 'picker.png'));
  report.checks.push({ name: 'real-FileChooser-Blob-and-GTK-FileSave-share-single-authority-installation-and-two-direction-budget', passed: true });
} catch (error) {
  report.passed = false; report.checks.push({ name: 'real-FileChooser-Blob-and-GTK-FileSave-share-single-authority-installation-and-two-direction-budget', passed: false, error: error.stack });
} finally {
  const closed = await Promise.allSettled([Promise.resolve().then(() => context?.close()), new Promise((resolve, reject) => {
    if (!server?.listening) resolve(); else server.close(error => error ? reject(error) : resolve());
  })]);
  const displayClosed = await Promise.allSettled([Promise.resolve().then(() => display.stdin.end()), displayExit]);
  report.resources.cleanupFailures = [...closed, ...displayClosed].flatMap((result, index) => result.status === 'rejected' ? [{ index, error: String(result.reason) }] : []);
  report.resources.displayExit = displayClosed[1].status === 'fulfilled' ? displayClosed[1].value : null;
  report.resources.displayLog = displayLog; report.resources.displayErrors = displayErrors;
  if (isolation) report.resources.isolationClosed = JSON.parse(await readFile(path.join(isolation.root, 'isolation-closed.json'), 'utf8'));
  const remaining = browserRoot && await identity(browserRoot.pid);
  report.resources.browserRootExited = !!browserRoot && (!remaining || remaining.startTicks !== browserRoot.startTicks);
  report.resources.httpClosed = !server?.listening;
  if (report.resources.profile && report.resources.browserRootExited) { await rm(report.resources.profile, { recursive: true, force: true }); report.resources.profileRemoved = true; }
  if (report.resources.cleanupFailures.length || report.resources.displayExit?.code !== 0 || !report.resources.browserRootExited || !report.resources.httpClosed) report.passed = false;
}
const reportPath = path.join(out, 'report.json'); await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ reportPath, passed: report.passed, checks: report.checks.length }));
if (!report.passed) process.exitCode = 1;
