import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { chromium } from 'playwright';

const display = process.argv.find((arg) => arg.startsWith('--display='))?.slice('--display='.length);
assert.ok(display && ![':0', ':1'].includes(display), 'Requires an isolated graphical X11 display');
const exec = promisify(execFile);
const out = path.resolve('output/s040-file-save', `native-${process.pid}`);
await mkdir(out, { recursive: true });
const source = await readFile('src/lib/transfer/file-save.ts', 'utf8');
const compiled = await build({ entryPoints: ['src/lib/transfer/file-save.ts'], bundle: true, write: false, format: 'esm', platform: 'browser' });
const module = compiled.outputFiles[0].text;
const results = [];
let stage = 'start';
let failure;
let lastObservation;
let activeNative = 0;
const html = `<!doctype html><title>S040 Native Save</title>
<button id="save">Save sample</button><output id="status">ready</output>
<script type="module">
import {openFileSave, FILE_SAVE_WRITE_BYTES_MAX} from '/file-save.js';
const button=document.querySelector('button'), status=document.querySelector('output');
window.configure=(config)=>{window.config=config;window.result=null;window.sinkReady=false;status.textContent='ready';};
button.onclick=async()=>{
 const controller=new AbortController(), config=window.config;
 try {
  status.textContent='picking';
  const sink=await openFileSave('sample.bin',config.sizeBytes,controller.signal);
  if(config.holdBeforeWrite){window.sinkReady=true;status.textContent='opened';await new Promise(resolve=>window.releaseWriter=resolve);}
  let maxCallerChunkBytes=0, writeCount=0;
  for(let offset=0;offset<config.sizeBytes;){
   const length=Math.min(FILE_SAVE_WRITE_BYTES_MAX,config.sizeBytes-offset);
   let bytes=new Uint8Array(length);
   for(let i=0;i<length;i++)bytes[i]=((offset+i)*31+17)%256;
   maxCallerChunkBytes=Math.max(maxCallerChunkBytes,bytes.byteLength);
   await sink.write(offset,bytes);writeCount++;offset+=length;bytes=null;
   if(config.abortAfterWrite){controller.abort();await sink.abort();window.result={state:sink.state,committed:sink.committed,writtenBytes:sink.writtenBytes,writeCount,maxCallerChunkBytes};status.textContent='done';return;}
  }
  const saved=await sink.close();
  window.result={state:sink.state,committed:sink.committed,writtenBytes:sink.writtenBytes,sizeBytes:saved.sizeBytes,writeCount,maxCallerChunkBytes};
 }catch(e){window.result={name:e.name};}
 status.textContent='done';
};
window.ready=true;
</script>`;
const server = createServer((request, response) => {
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-type', request.url === '/file-save.js' ? 'text/javascript' : 'text/html');
  response.end(request.url === '/file-save.js' ? module : html);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
let browser;
const sampleHash = (size) => {
  const hash = createHash('sha256');
  for (let offset = 0; offset < size;) {
    const bytes = Buffer.alloc(Math.min(256 * 1024, size - offset));
    for (let i = 0; i < bytes.length; i++) bytes[i] = ((offset + i) * 31 + 17) % 256;
    hash.update(bytes); offset += bytes.length;
  }
  return hash.digest('hex');
};
async function diskHash(target) {
  const hash = createHash('sha256'); let sizeBytes = 0;
  for await (const bytes of createReadStream(target, { highWaterMark: 256 * 1024 })) {
    hash.update(bytes); sizeBytes += bytes.length;
  }
  return { sha256: hash.digest('hex'), sizeBytes };
}
async function saveSample(page, id, config, action = 'save', overwrite = false) {
  stage = id;
  const target = path.join(out, `${id}.bin`);
  await page.evaluate((value) => window.configure(value), config);
  await page.getByRole('button', { name: 'Save sample' }).click();
  await page.waitForFunction(() => document.querySelector('output').textContent === 'picking');
  // A real GTK native dialog must exist before sending any native input.
  await exec('python3', ['scripts/verify/x11-file-dialog.py', '--display', display, '--action', action,
    ...(action === 'save' ? ['--path', target, '--screenshot', path.join(out, `${id}-picker.png`)] : []),
    ...(overwrite ? ['--confirm-overwrite'] : [])]);
  let sinkOpenedBaseline;
  if (config.holdBeforeWrite) {
    await page.waitForFunction(() => document.querySelector('output').textContent === 'opened');
    sinkOpenedBaseline = await diskHash(target);
    await page.evaluate(() => window.releaseWriter());
  }
  await page.waitForFunction(() => document.querySelector('output').textContent === 'done', {}, { timeout: 60000 });
  const result = await page.evaluate(() => window.result);
  lastObservation = { id, ...result };
  return { target, result, sinkOpenedBaseline };
}
try {
  browser = await chromium.launch({ channel: 'chrome', headless: false,
    env: { ...process.env, DISPLAY: display, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/s040-isolated-no-bus', GTK_USE_PORTAL: '0' },
    args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--window-size=1280,900'] });
  activeNative++;
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  await page.goto(`http://127.0.0.1:${port}`);
  await page.waitForFunction(() => window.ready === true);
  const max = 256 * 1024;
  for (const [id, sizeBytes] of [['zero', 0], ['one', 1], ['below-block', max - 1], ['block', max], ['above-block', max + 1], ['multi-16mib', 16 * 1024 * 1024]]) {
    const { target, result } = await saveSample(page, id, { sizeBytes });
    assert.equal(result.state, 'saved'); assert.equal(result.committed, true);
    assert.equal(result.sizeBytes, sizeBytes); assert.equal(result.writtenBytes, sizeBytes);
    assert.equal(result.writeCount, Math.ceil(sizeBytes / max)); assert.ok(result.maxCallerChunkBytes <= max);
    const disk = await diskHash(target); assert.equal(disk.sizeBytes, sizeBytes);
    assert.equal(disk.sha256, sampleHash(sizeBytes));
    results.push({ id, method: 'real-native-picker-create-write-close-getFile-host-streaming-hash', ...result, ...disk, passed: true });
    console.log(`PASS native ${id}`);
  }
  const cancelled = await saveSample(page, 'picker-cancel', { sizeBytes: 1 }, 'cancel');
  assert.equal(cancelled.result.name, 'AbortError');
  results.push({ id: 'picker-cancel', method: 'real-native-cancel-button', ...cancelled.result, passed: true });
  console.log('PASS native picker-cancel');

  // Reuse only this test's existing target, explicitly selecting it in the picker.
  const id = 'abort-existing'; const target = path.join(out, `${id}.bin`);
  await writeFile(target, Buffer.from([37, 18, 42]));
  const before = await diskHash(target);
  const { result, sinkOpenedBaseline } = await saveSample(page, id, { sizeBytes: max * 2, abortAfterWrite: true, holdBeforeWrite: true }, 'save', true);
  assert.equal(result.state, 'aborted'); assert.equal(result.committed, false);
  assert.equal(result.writeCount, 1);
  const after = await diskHash(target);
  lastObservation = { ...lastObservation, beforePicker: before, afterSinkOpened: sinkOpenedBaseline, afterAbort: after };
  assert.equal(before.sizeBytes, 3);
  assert.equal(sinkOpenedBaseline.sizeBytes, 0); // Observed after picker + createWritable, before the first write.
  assert.deepEqual(after, sinkOpenedBaseline); // Abort discards writes; this barrier does not isolate picker from createWritable.
  results.push({ id, method: 'real-native-picker-createWritable-baseline-write-signal-abort', ...result,
    beforePicker: before, afterSinkOpened: sinkOpenedBaseline, afterAbort: after, passed: true });
  console.log('PASS native abort-existing');
  await browser.close(); browser = null; activeNative--;
} catch (e) {
  failure = { stage, name: e.name, observation: lastObservation };
  console.error(`FAIL ${stage}: ${e.name}`); process.exitCode = 1;
} finally {
  if (browser) { await browser.close(); activeNative--; }
  await new Promise((resolve) => server.close(resolve));
  await writeFile(path.join(out, 'report.json'), JSON.stringify({
    sourceSha256: createHash('sha256').update(source).digest('hex'),
    environment: { node: process.version, display, browser: 'system-chrome', nativePicker: 'GTK-on-isolated-Xephyr', permissionBypass: false },
    results, ...(failure ? { failure } : {}), cleanup: { browsers: activeNative, serverPort: port, serverClosed: true },
    scope: 'Real native save API on an isolated test page; no RTC, product UI, hash protocol, 20GB or mobile claim.',
  }, null, 2));
  console.log(`Report ${path.join(out, 'report.json')}`);
}
