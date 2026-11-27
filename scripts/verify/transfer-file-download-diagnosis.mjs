import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { bounded, hashFile, observeProduct, launchProductDownloadChrome } from './transfer-file-product-download-browser.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

// Observe native boundaries without replacing a sink, altering a reply or
// injecting failures. The existing product observer records RTC payload counts.
function observeDownloadStages() {
  const events = window.__downloadStages = [];
  const record = (stage, detail = {}) => events.push({ atMs: Date.now(), stage, ...detail });
  const MC = window.MessageChannel;
  window.MessageChannel = class extends MC {
    constructor() {
      super();
      this.port1.addEventListener('message', event => {
        if (event.data?.version === 1 && event.data?.token) record('worker-reply', event.data);
      });
      this.port1.addEventListener('messageerror', () => record('worker-messageerror'));
      // Do not start the port here: production's onmessage owns activation.
    }
  };
  const post = ServiceWorker.prototype.postMessage;
  ServiceWorker.prototype.postMessage = function(message, ...rest) {
    if (message?.type === 'register') record('stream-register', { token: message.token, name: message.name,
      sizeBytes: message.sizeBytes, scriptURL: this.scriptURL, state: this.state });
    try { return Reflect.apply(post, this, [message, ...rest]); }
    catch (error) { record('stream-register-throw', { name: error.name, message: error.message }); throw error; }
  };
  const register = ServiceWorkerContainer.prototype.register;
  ServiceWorkerContainer.prototype.register = function(url, options) {
    record('sw-register', { url, options });
    return Reflect.apply(register, this, [url, options]).then(registration => {
      const states = () => record('sw-state', { scope: registration.scope,
        active: registration.active?.state, waiting: registration.waiting?.state, installing: registration.installing?.state });
      states();
      for (const worker of [registration.active, registration.waiting, registration.installing]) worker?.addEventListener('statechange', states);
      return registration;
    }, error => { record('sw-register-error', { name: error.name, message: error.message }); throw error; });
  };
}

async function snapshot(page) {
  return page.evaluate(async () => ({ atMs: Date.now(), url: location.href,
    documentUrl: performance.getEntriesByType('navigation')[0]?.name,
    userAgent: navigator.userAgent, secure: isSecureContext,
    capabilities: { serviceWorker: !!navigator.serviceWorker, transform: typeof TransformStream,
      messageChannel: typeof MessageChannel, randomUUID: typeof crypto.randomUUID },
    stages: window.__downloadStages, frames: window.__downloadProbe.frames,
    transfers: window.__downloadProbe.transfers, failures: window.__downloadProbe.failures,
    clicks: window.__downloadProbe.clicks, channels: window.__downloadProbe.channels.map(channel => ({ label: channel.label, state: channel.readyState })),
    beforeUnload: window.__downloadProbe.beforeUnload.size, pickerCalls: window.__downloadProbe.pickerCalls,
    registrations: (await navigator.serviceWorker.getRegistrations()).map(registration => ({ scope: registration.scope,
      scriptURL: registration.active?.scriptURL, state: registration.active?.state })),
    notice: document.querySelector('[data-compose-notice]')?.textContent,
    rows: [...document.querySelectorAll('[data-file-phase]')].map(row => ({ ...row.dataset, text: row.innerText,
      receivers: [...row.querySelectorAll('[data-receiver-id]')].map(item => ({ ...item.dataset, text: item.innerText })) })),
  }));
}

export async function verifyFileDownloadDiagnosis({ base, signed, out: run }) {
  const out = path.join(run, 'file-download-diagnosis');
  await mkdir(out);
  const report = { startedAt: new Date().toISOString(), base, codeHead: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    osRelease: await readFile('/etc/os-release', 'utf8'), node: process.version,
    scope: 'Two independent system Chrome processes/profiles on one Ubuntu host; local signed Pages/DO, native RTC and SW downloads. No injected failure, network replacement, download interception or saveAs. Dedicated download directories, prompt disabled, background throttling disabled by reused launcher. Not the personal profile or production deployment.',
    endpoints: [], scenes: [], cleanup: [], observerErrors: [] };
  const endpoints = [];
  const stage = name => { report.stage = name; console.log('DIAGNOSIS_STAGE ' + name); };
  const displayOwner = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const displayExit = once(displayOwner, 'close').then(([code, signal]) => ({ code, signal }));
  let displayLog = ''; displayOwner.stderr.on('data', bytes => { displayLog += bytes; });
  const lines = createInterface({ input: displayOwner.stdout });
  async function downloadItems(endpoint) {
    return endpoint.downloadsPage.evaluate(() => Array.from(document.querySelector('downloads-manager')?.items_ || [])
      .map(({ id, fileName, state, receivedBytes, totalBytes, filePath, url, lastReason }) =>
        ({ id, fileName, state, receivedBytes, totalBytes, filePath, url, lastReason })));
  }
  async function textRoundTrip(pages, label) {
    for (let i = 0; i < pages.length; i++) {
      const message = label + '-text-' + i;
      await pages[i].bringToFront();
      await pages[i].getByLabel('输入消息', { exact: true }).fill(message);
      await pages[i].getByRole('button', { name: '发送', exact: true }).click();
      await pages[1 - i].getByText(message, { exact: true }).waitFor();
    }
  }
  async function scene(entry, sequence) {
    const name = entry + '-' + sequence;
    const result = { name, entry, startedAt: new Date().toISOString(), requests: [], console: [], workerEvents: [], observerErrors: [] };
    report.scenes.push(result); stage(name + ':join');
    const pages = [];
    try {
      for (const endpoint of endpoints) {
        const page = await endpoint.context.newPage(); pages.push(page);
        page.setDefaultTimeout(25000);
        page.on('dialog', dialog => dialog.accept());
        page.on('console', message => { if (['error', 'warning'].includes(message.type())) result.console.push({ role: endpoint.role, type: message.type(), text: message.text() }); });
        page.on('pageerror', error => result.console.push({ role: endpoint.role, type: 'pageerror', name: error.name, text: error.message }));
        page.on('request', request => { if (request.url().includes('/transfer/download/')) result.requests.push({ role: endpoint.role, atMs: Date.now(), url: request.url(), method: request.method() }); });
        await page.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': await signed({ sub: name + '-' + endpoint.role }) });
        const fromHome = entry === 'home-link' || entry === 'home-reload'
          || entry === 'home-' + endpoint.role;
        await page.goto(base + (fromHome ? '/' : '/transfer/'), { waitUntil: 'domcontentloaded' });
        if (fromHome) await page.getByRole('link', { name: 'Transfer', exact: true }).first().click();
        await page.waitForSelector('#transfer-app[data-controller-ready=true]');
        if (entry === 'home-reload') {
          result.beforeReload ??= [];
          result.beforeReload.push({ role: endpoint.role, ...await snapshot(page) });
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForSelector('#transfer-app[data-controller-ready=true]');
        }
      }
      const [sender, receiver] = pages;
      await sender.bringToFront(); await sender.getByRole('button', { name: '创建房间', exact: true }).click();
      await sender.waitForSelector('#transfer-app[data-screen=chat]');
      result.roomCode = await readTransferRoomCode(sender);
      await receiver.bringToFront(); await receiver.getByLabel('房间码', { exact: true }).fill(result.roomCode);
      for (const page of pages) await page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.connection === 'connected'
        && window.__downloadProbe.frames.some(frame => frame.type === 'file-hello' && frame.direction === 'received'));
      await textRoundTrip(pages, name + '-before'); result.textBefore = true;
      result.before = await Promise.all(pages.map(snapshot));
      stage(name + ':offer');
      await sender.bringToFront(); await sender.getByLabel('选择文件', { exact: true }).setInputFiles(report.source.path);
      await sender.getByRole('button', { name: '发送', exact: true }).click();
      const incoming = receiver.locator('[data-direction=receive][data-file-phase=offered]');
      await incoming.waitFor(); result.transferId = await incoming.getAttribute('data-transfer-id');
      stage(name + ':accept');
      await receiver.bringToFront(); await incoming.getByRole('button', { name: '接收文件', exact: true }).click();
      await receiver.waitForFunction(() => [...document.querySelectorAll('[data-file-phase]')].some(row => ['delivered', 'failed', 'cancelled', 'rejected'].includes(row.dataset.filePhase)), null, { timeout: 45000 });
      await sender.waitForFunction(() => [...document.querySelectorAll('[data-file-phase]')].some(row => ['delivered', 'failed', 'cancelled', 'rejected'].includes(row.dataset.filePhase)), null, { timeout: 45000 });
      for (const page of pages) {
        for (const details of await page.locator('[data-file-phase] details:not([open]) summary').all()) await details.click();
        await page.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0, null, { timeout: 30000 });
      }
      result.after = await Promise.all(pages.map(snapshot));
      result.delivered = result.after.every(endpoint => endpoint.rows.length === 1 && endpoint.rows[0].filePhase === 'delivered');
      if (result.delivered) {
        const token = result.after[1].stages.find(event => event.stage === 'stream-register').token;
        await endpoints[1].downloadsPage.waitForFunction(url => Array.from(document.querySelector('downloads-manager')?.items_ || []).some(item => item.state === 2 && item.url === url), base + '/transfer/download/' + token);
        const item = (await downloadItems(endpoints[1])).find(item => item.url === base + '/transfer/download/' + token);
        assert.ok(item && item.state === 2); assert.equal(path.dirname(item.filePath), endpoints[1].downloads);
        result.target = { item, ...await hashFile(item.filePath) };
        assert.equal(result.target.sha256, report.source.sha256); assert.equal(result.target.sizeBytes, report.source.sizeBytes);
      }
      await textRoundTrip(pages, name + '-after'); result.textAfter = true;
      for (let i = 0; i < pages.length; i++) await pages[i].screenshot({ path: path.join(out, name + '-' + endpoints[i].role + '.png'), fullPage: true });
    } catch (error) { result.error = { name: error.name, message: error.message, stack: error.stack }; }
    finally {
      result.final = await Promise.all(pages.map(page => bounded(snapshot(page), 5000).catch(error => ({ error: error.message }))));
      result.downloads = await Promise.all(endpoints.map(async endpoint => ({ role: endpoint.role, items: await downloadItems(endpoint) })));
      for (const endpoint of endpoints) for (const worker of endpoint.context.serviceWorkers().filter(worker => worker.url() === base + '/transfer/download/worker.js')) {
        result.workerEvents.push({ role: endpoint.role, url: worker.url(), ...await worker.evaluate(async () => ({
          events: self.__diagnosisEvents, clients: (await self.clients.matchAll({ includeUncontrolled: true })).map(client => ({ id: client.id, url: client.url, type: client.type })),
        })).catch(error => ({ error: error.message })) });
      }
      for (const page of pages) {
        if (await page.locator('#transfer-app[data-screen=chat]').count())
          await exitTransferRoom(page).catch(error => result.observerErrors.push({ cleanup: error.message }));
        await page.close();
      }
      result.finishedAt = new Date().toISOString();
      await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    }
  }
  try {
    const [line] = await bounded(Promise.race([once(lines, 'line'), displayExit.then(exit => { throw new Error('Display exited: ' + JSON.stringify(exit)); })]));
    report.isolation = JSON.parse(line);
    // A small plain-text file is sufficient to isolate the first receive;
    // the protocol and default sink do not special-case PDF contents.
    const file = path.join(out, 'receive-probe.txt');
    await writeFile(file, 'Transfer native first receive\n'.repeat(4096));
    report.source = { path: file, mediaType: 'text/plain', ...await hashFile(file) };
    report.inputs = {};
    for (const file of ['dist/transfer/index.html', 'dist/transfer/download/worker.js', 'src/lib/transfer/file-download.ts', 'src/lib/transfer/file-session.ts', 'src/lib/transfer/transfer-controller.ts', 'scripts/verify/transfer-file-download-diagnosis.mjs']) report.inputs[file] = await hashFile(file);
    for (const role of ['sender', 'receiver']) {
      const profile = '/tmp/ruansilver-download-diagnosis-' + process.pid + '-' + role;
      const downloads = path.join(out, role + '-downloads');
      const owned = await launchProductDownloadChrome({ profile, downloads, display: report.isolation.display });
      const endpoint = { role, downloads, ...owned }; endpoints.push(endpoint);
      await endpoint.context.addInitScript(observeProduct); await endpoint.context.addInitScript(observeDownloadStages);
      endpoint.context.on('serviceworker', worker => {
        if (worker.url() !== base + '/transfer/download/worker.js') return;
        void worker.evaluate(() => {
          self.__diagnosisEvents = [];
          self.addEventListener('message', event => self.__diagnosisEvents.push({ atMs: Date.now(), type: event.data?.type,
            token: event.data?.token, ownerId: event.source?.id, sourceUrl: event.source?.url, sourceType: event.source?.type,
            name: event.data?.name, sizeBytes: event.data?.sizeBytes }));
        }).catch(error => report.observerErrors.push({ worker: error.message }));
      });
      endpoint.downloadsPage = await endpoint.context.newPage(); await endpoint.downloadsPage.goto('chrome://downloads/');
      report.endpoints.push({ role, profile, downloads, chromePid: owned.chromePid, browserVersion: owned.browser.version() });
    }
    await scene('direct', 1);
    await scene('home-link', 1);
    await scene('home-link', 2);
    await scene('home-sender', 1);
    await scene('home-receiver', 1);
    await scene('home-reload', 1);
    report.passed = report.scenes.every(scene => scene.delivered && !scene.error && !scene.observerErrors.length) && !report.observerErrors.length;
  } catch (error) { report.passed = false; report.failure = { stage: report.stage, name: error.name, message: error.message, stack: error.stack }; }
  finally {
    for (const endpoint of endpoints) {
      try { report.cleanup.push({ role: endpoint.role, ...await endpoint.close() }); }
      catch (error) { report.cleanup.push({ role: endpoint.role, error: error.message }); report.passed = false; }
    }
    lines.close(); displayOwner.stdin.end();
    report.displayExit = await bounded(displayExit).catch(error => ({ error: error.message }));
    report.displayLog = displayLog;
    if (report.displayExit.code !== 0) report.passed = false;
    report.finishedAt = new Date().toISOString();
    await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  return report;
}
