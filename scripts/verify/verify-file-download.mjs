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

const exec = promisify(execFile);
const prompt = process.argv.includes('--prompt');
const multipleAllowed = process.argv.includes('--multiple-allowed');
const run = path.resolve('output/transfer-rooms', `run-${process.pid}`);
const out = path.join(run, 'file-product-native');
const profile = `/tmp/ruansilver-download-${process.pid}`;
const downloads = path.join(out, 'downloads');
const report = { startedAt: new Date().toISOString(), prompt, multipleAllowed, checks: [], requests: [], pageErrors: [],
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
document.querySelector('#cancel').onclick=()=>window.controller?.abort();
window.run=async config=>{
 const controller=new AbortController();window.controller=controller;
 const record={config,phase:'opening'};window.jobs.push(record);
 let sink;
 try {
  sink=await api.openFileDownload(config.name,config.sizeBytes,controller.signal);record.phase='open';
  window.sink=sink;
  for(let offset=0;offset<config.sizeBytes;){
   const count=Math.min(256*1024,config.sizeBytes-offset),bytes=new Uint8Array(count);
   for(let i=0;i<count;i++)bytes[i]=((offset+i)*31+17)%256;
   await sink.write(offset,bytes);offset+=count;record.bytes=offset;
   if(config.hold && offset===count){record.phase='holding';await new Promise(resolve=>window.release=resolve);record.phase='writing';}
   if(config.delayMs)await new Promise(resolve=>setTimeout(resolve,config.delayMs));
  }
  const close=sink.close();if(sink.close()!==close)throw new Error('close identity');
  record.close=await close;record.phase='done';record.state=sink.state;record.writtenBytes=sink.writtenBytes;
  await sink.abort();
 } catch(error){record.error={name:error?.name,message:error?.message};record.phase='error';record.state=sink?.state;await sink?.abort();}
 window.result=record;return record;
};
document.querySelector('#receive').onclick=()=>{window.run(window.config);};
await api.prepareFileDownload();window.ready=true;
</script>`;
try {
  await mkdir(run, { recursive: true });
  let display;
  if (prompt) {
    owner = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
    ownerExit = once(owner, 'close').then(([code, signal]) => ({ code, signal }));
    const lines = createInterface({ input: owner.stdout });
    report.isolation = await limit(once(lines, 'line').then(([line]) => JSON.parse(line))); lines.close(); display = report.isolation.display;
  }
  await mkdir(out, { recursive: true }); await mkdir(downloads); await mkdir(path.join(profile, 'Default'), { recursive: true });
  const prefs = { download: { default_directory: downloads, prompt_for_download: prompt, directory_upgrade: true } };
  if (multipleAllowed) prefs.profile = { default_content_setting_values: { automatic_downloads: 1 } };
  await writeFile(path.join(profile, 'Default', 'Preferences'), JSON.stringify(prefs)); report.preferencesBefore = prefs;
  const compiled = await build({ entryPoints: ['src/lib/transfer/file-download.ts'], bundle: true, write: false, format: 'esm', platform: 'browser' });
  const worker = await readFile('public/transfer/download/worker.js');
  report.inputs = {};
  for (const file of ['src/lib/transfer/file-download.ts', 'src/lib/transfer/file-save.ts', 'public/transfer/download/worker.js']) {
    report.inputs[file] = createHash('sha256').update(await readFile(file)).digest('hex');
  }
  server = createServer((request, response) => {
    report.requests.push(request.url);
    const body = request.url === '/transfer/' ? html : request.url.startsWith('/module.js') ? compiled.outputFiles[0].text
      : request.url === '/transfer/download/worker.js' ? Buffer.concat([worker,Buffer.from(`\n// test update ${workerRevision}\n`)]) : null;
    response.writeHead(body === null ? 404 : 200, { 'Content-Type': request.url === '/transfer/' ? 'text/html' : 'text/javascript', 'Cache-Control': 'no-store' });
    response.end(body ?? 'Not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); report.port = server.address().port;
  chrome = spawn('/usr/bin/google-chrome', [`--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--password-store=basic', '--disable-background-networking',
    ...(!prompt ? ['--headless=new'] : []), 'about:blank'], { env: { ...process.env, ...(display ? { DISPLAY: display,
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/ruansilver-download-no-bus', GTK_USE_PORTAL: '0' } : {}) }, stdio: ['ignore', 'ignore', 'pipe'] });
  chromeExit = once(chrome, 'close').then(([code, signal]) => ({ code, signal }));
  let chromeLog = ''; chrome.stderr.on('data', bytes => chromeLog += bytes);
  const activePort = await until(() => readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null));
  report.debugPort = Number(activePort.split('\n')[0]);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${report.debugPort}`, { noDefaults: true, isLocal: true });
  report.browserVersion = browser.version();
  const context = browser.contexts()[0]; const page = await context.newPage(); page.setDefaultTimeout(20000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${report.port}/transfer/`); await page.waitForFunction(() => window.ready);
  const downloadsPage = await context.newPage(); await downloadsPage.goto('chrome://downloads/');
  const items = () => downloadsPage.evaluate(() => Array.from(document.querySelector('downloads-manager')?.items_ || [])
    .map(item => ({ fileName: item.fileName, state: item.state, receivedBytes: item.receivedBytes, filePath: item.filePath })));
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
  if (prompt) {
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
  if(chrome?.exitCode===null){chrome.kill('SIGTERM');report.chromeExit=await limit(chromeExit).catch(error=>({error:error.message}));}
  if(server)await new Promise(resolve=>server.close(resolve));
  if(owner){owner.stdin.end();report.displayExit=await limit(ownerExit).catch(error=>({error:error.message}));}
  if(chrome?.exitCode!==null){await rm(profile,{recursive:true,force:true});report.profileRemoved=true;}
  report.finishedAt=new Date().toISOString();
  await mkdir(out,{recursive:true});await writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2));
  console.log(`Report ${path.join(out,'report.json')}`);
}
