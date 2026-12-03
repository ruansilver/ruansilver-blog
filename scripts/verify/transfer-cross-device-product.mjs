import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
import { buildObservedFileProduct, observeFileProductReads, observeNativeProductDownloads, snapshotFileProduct } from './transfer-file-product-observer.mjs';
import { observeProduct, launchProductDownloadChrome, hashFile } from './transfer-file-product-download-browser.mjs';
import { createReadOnlyProductEvaluator, observeProductInputsAndText, observeProductFiles, waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { finishProductFile, assertProductTextReceipt, assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';
import { startTestDisplay } from './x11-test-display.mjs';
import { enterTransferFromHome } from './transfer-file-protected-navigation-product.mjs';
import { assertReleasedOwners } from './transfer-file-queue-room-product-browser.mjs';
import { generateTurnCredentials, revokeTurnCredential } from '../../server/transfer/turn-cloudflare.mjs';
const exec = promisify(execFile), hash = value => createHash('sha256').update(value).digest('hex');

// SSH already authenticated by the caller. No password, OAuth token or Access
// cookie is supplied to a shell command or collected by this helper.
async function remotePython(config, source) {
  const child = spawn('ssh', ['-S', config.sshControl, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-p', String(config.port), config.username + '@' + config.host, 'python3 -'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGTERM'); reject(Error('Remote Python timed out')); }, 20000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); code === 0 ? resolve(stdout) : reject(Error('Remote Python failed: ' + code + ' ' + stderr.slice(-400))); });
  });
  child.stdin.end(source);
  return JSON.parse(await result);
}
function observeIce(policy) {
  const Original = window.RTCPeerConnection;
  window.__crossDevicePcs = [];
  window.RTCPeerConnection = class extends Original {
    constructor(config, constraints) {
      super(policy === 'relay' ? { ...config, iceTransportPolicy: 'relay' } : config, constraints);
      window.__crossDevicePcs.push(this);
    }
  };
  window.__crossDeviceIce = async () => Promise.all(window.__crossDevicePcs.map(async pc => {
    const stats = await pc.getStats();
    const transport = [...stats.values()].find(s => s.type === 'transport' && s.selectedCandidatePairId);
    const pair = transport && stats.get(transport.selectedCandidatePairId);
    const candidate = id => {
      const c = stats.get(id); if (!c) return null;
      return Object.fromEntries(['id', 'type', 'candidateType', 'protocol', 'relayProtocol', 'address', 'port', 'url'].filter(k => c[k] !== undefined).map(k => [k, c[k]]));
    };
    return { state: pc.connectionState, policy: pc.getConfiguration().iceTransportPolicy,
      pair: pair && { id: pair.id, state: pair.state, nominated: pair.nominated, bytesSent: pair.bytesSent, bytesReceived: pair.bytesReceived,
        local: candidate(pair.localCandidateId), remote: candidate(pair.remoteCandidateId) } };
  }));
}

export async function verifyCrossDeviceProduct({ base, signed, out }) {
  assert.ok(process.env.TRANSFER_CROSS_DEVICE_CONFIG, 'Explicit attached-browser configuration required');
  const config = JSON.parse(await readFile(process.env.TRANSFER_CROSS_DEVICE_CONFIG, 'utf8'));
  assert.ok(config.scenario === undefined || config.scenario === 'isolation');
  const isolation = config.scenario === 'isolation';
  const root = path.join(out, isolation ? 'cross-device-isolation-product' : 'cross-device-product'); await mkdir(root);
  const report = { startedAt: new Date().toISOString(), localHost: hostname(), checks: [], modes: [], cleanup: [],
    scope: 'Current candidate on two physical Ubuntu hosts. Real local Pages/DO over owned SSH reverse forwarding; existing remote Chrome default profile, native downloads and physical hashes. This does not deploy the candidate or exercise candidate Cloudflare Access. Natural ICE and explicitly forced relay are recorded separately. TURN credentials are real, issued through the existing provider/key for this bounded test; the local test endpoint bypasses production control-plane admission.' };
  const save = () => writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  if (isolation) report.scope += ' Three members: local sender, remote healthy receiver and a second independent local Chrome for slow/failed reception. Real catalog ACK/write settlement gates and one explicit write failure reuse existing product controls.';
  let remote, display, local, extraLocal, forward;
  const remoteTabs = [], credentials = [], downloadedFiles = [], taskPages = [], taskReads = [];
  const remoteRoot = '/tmp/ruansilver-s011-cross-' + process.pid;
  const sshArgs = ['-S', config.sshControl, '-o', 'BatchMode=yes', '-p', String(config.port), config.username + '@' + config.host];
  const forwarding = '127.0.0.1:' + new URL(base).port + ':127.0.0.1:' + new URL(base).port;
  try {
    report.remote = await remotePython(config, `import json,platform,subprocess\nfrom pathlib import Path\np=Path('/home/ruan/.config/google-chrome/Default/Preferences')\nd=json.loads(p.read_text()).get('download',{})\nprint(json.dumps({'host':platform.node(),'chrome':subprocess.check_output(['google-chrome','--version'],text=True).strip(),'downloads':d.get('default_directory',str(Path.home()/'Downloads')),'prompt':d.get('prompt_for_download',False)}))\n`);
    assert.notEqual(report.remote.host, report.localHost, 'Two distinct hosts');
    assert.equal(report.remote.prompt, false, 'Existing Chrome asks for a save path; use an explicit native-dialog flow without changing its setting');
    await exec('ssh', [...sshArgs.slice(0, -1), '-O', 'forward', '-R', forwarding, sshArgs.at(-1)]); forward = true;
    report.forward = { address: forwarding, owned: true };
    remote = await chromium.connectOverCDP(config.webSocketUrl, { noDefaults: true, timeout: config.attachTimeoutMs ?? 30000 });
    const remoteContext = remote.contexts()[0];
    display = startTestDisplay(); report.display = await display.ready;
    const script = await buildObservedFileProduct(report, false, { slots: true, errors: isolation, activity: true, submissions: true, peers: true });
    report.bundleSha256 = hash(script);
    const turnConfig = JSON.parse(await readFile('.local/cloudflare-turn.json', 'utf8'));
    const modeNames = config.modes ?? (isolation ? ['natural'] : ['natural', 'relay']);
    assert.ok(modeNames.length && modeNames.every(m => ['natural', 'relay'].includes(m)));
    if (isolation) assert.deepEqual(modeNames, ['natural'], 'Isolation supplements the already verified two-host relay path');
    for (const mode of modeNames) {
      report.stage = mode + ': setup'; await save();
      const result = { mode, files: [], submissions: [], deliveries: [], textReceipts: [], exits: [], loadedScripts: [] }; report.modes.push(result);
      local = await launchProductDownloadChrome({ profile: '/tmp/ruansilver-s011-cross-local-' + process.pid + '-' + mode,
        downloads: path.join(root, mode, 'downloads'), display: report.display.display });
      result.local = { pid: local.chromePid, port: local.debuggingPort, version: local.browser.version(), downloads: path.join(root, mode, 'downloads') };
      const pages = [await local.context.newPage(), await remoteContext.newPage()]; remoteTabs.push(pages[1]); taskPages.push(...pages);
      const downloadPages = [await local.context.newPage(), await remoteContext.newPage()]; remoteTabs.push(downloadPages[1]);
      const contexts = [local.context, remoteContext];
      const directories = [result.local.downloads, report.remote.downloads];
      if (isolation) {
        const downloads = path.join(root, mode, 'slow-downloads');
        extraLocal = await launchProductDownloadChrome({ profile: '/tmp/ruansilver-s011-cross-slow-' + process.pid, downloads, display: report.display.display });
        result.slow = { pid: extraLocal.chromePid, port: extraLocal.debuggingPort, version: extraLocal.browser.version(), downloads };
        pages.push(await extraLocal.context.newPage()); taskPages.push(pages.at(-1));
        downloadPages.push(await extraLocal.context.newPage()); contexts.push(extraLocal.context); directories.push(downloads);
      }
      const reads = [], downloadReads = [];
      let turn;
      if (mode === 'relay') {
        turn = await generateTurnCredentials(turnConfig, 600); credentials.push({ env: turnConfig, username: turn.username });
        result.turn = { provider: 'Cloudflare TURN', ttlSeconds: 600, issuedAtMs: Date.now(), urls: turn.iceServers.flatMap(s => s.urls), credentialCount: 1 };
      }
      for (let i = 0; i < pages.length; i++) {
        const page = pages[i], context = contexts[i];
        await downloadPages[i].goto('chrome://downloads/');
        const rawDownloads = await createReadOnlyProductEvaluator(context, downloadPages[i]);
        // Only this task origin's download entries leave the browser.
        downloadReads.push(async () => rawDownloads(origin => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
          .filter(item => item.url?.startsWith(origin + '/transfer/download/'))
          .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state, filePath: item.filePath })), base));
        const session = await context.newCDPSession(page);
        await session.send('Network.enable');
        await session.send('Network.setExtraHTTPHeaders', { headers: { 'Cf-Access-Jwt-Assertion': await signed({ sub: 's011-cross-' + process.pid + '-' + mode + '-' + i, exp: Math.floor(Date.now() / 1000) + 3600 }) } });
        for (const observer of [observeProduct, observeFileProductReads, observeProductInputsAndText, observeProductFiles]) await page.addInitScript(observer);
        await page.addInitScript(observeIce, mode);
        await page.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', async route => {
          result.loadedScripts.push({ index: i, path: new URL(route.request().url()).pathname, sha256: hash(script) });
          await route.fulfill({ contentType: 'text/javascript', body: script });
        });
        await page.route(base + '/api/transfer/turn/credentials', async route => {
          const identity = route.request().postDataJSON(); assert.equal(typeof identity.memberId, 'string'); assert.equal(typeof identity.rtcGeneration, 'string');
          result.turnRequests ??= []; result.turnRequests.push({ index: i, identity, atMs: Date.now() });
          await route.fulfill({ status: 201, json: { available: true,
            iceServers: turn?.iceServers ?? [{ urls: 'stun:stun.cloudflare.com:3478' }],
            expiresAtMs: Date.now() + 600000, refreshAfterMs: 360000 }, headers: { 'Cache-Control': 'no-store' } });
        });
        await observeNativeProductDownloads(page, result, { index: i });
        reads.push(await createReadOnlyProductEvaluator(context, page)); taskReads.push(reads.at(-1));
        if (i === 0) {
          await page.bringToFront();
          result.homeEntry = await enterTransferFromHome(page, reads[i], base);
          result.homeEntry.after = await reads[i](() => ({ url: location.href, epoch: performance.timeOrigin }));
          assert.equal(result.homeEntry.after.url, base + '/transfer/');
        } else await page.goto(base + '/transfer/');
        await page.locator('#transfer-app[data-controller-ready=true]').waitFor();
      }
      await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
      await pages[0].locator('#transfer-app[data-screen=chat]').waitFor();
      result.roomCode = await readTransferRoomCode(pages[0]);
      for (const page of pages.slice(1)) { await page.bringToFront(); await page.getByLabel('房间码', { exact: true }).fill(result.roomCode); }
      for (const read of reads) await until(() => read(count => Array.from(window.__catalogOwner().fileCapabilities.values()).filter(c => c.ready).length === count - 1, pages.length), 'cross-host file hello', 45000);
      result.beforeReload = await Promise.all(reads.map(read => read(() => ({ member: window.__catalogOwner().view.selfId, epoch: performance.timeOrigin, room: window.__catalogOwner().view.roomCode }))));
      await pages[0].reload({ waitUntil: 'domcontentloaded' });
      for (const read of reads) await until(() => read(count => Array.from(window.__catalogOwner().fileCapabilities.values()).filter(c => c.ready).length === count - 1, pages.length), 'fresh file hello after actual reload', 45000);
      result.afterReload = await Promise.all(reads.map(read => read(() => ({ member: window.__catalogOwner().view.selfId, epoch: performance.timeOrigin, room: window.__catalogOwner().view.roomCode }))));
      assert.notEqual(result.beforeReload[0].epoch, result.afterReload[0].epoch);
      for (let i = 0; i < pages.length; i++) { assert.equal(result.beforeReload[i].member, result.afterReload[i].member); assert.equal(result.beforeReload[i].room, result.afterReload[i].room); }
      result.ready = await Promise.all(reads.map(read => read(() => ({ member: window.__catalogOwner().view.selfId, bytes: window.__catalogResources.usedBytes }))));
      result.initialIce = await Promise.all(reads.map(read => read(() => window.__crossDeviceIce())));
      result.iceBefore = await until(async () => { const value = await Promise.all(reads.map(read => read(() => window.__crossDeviceIce())));
        return value.every(pcs => pcs.filter(pc => pc.state === 'connected' && pc.pair?.state === 'succeeded').length === pages.length - 1) && value; }, 'selected native candidate pairs succeed', 30000);
      assert.ok(result.iceBefore.every(pcs => pcs.some(pc => pc.state === 'connected' && pc.pair?.state === 'succeeded')));
      if (mode === 'relay') assert.ok(result.iceBefore.every(pcs => pcs.some(pc => pc.pair?.local.candidateType === 'relay')), 'Real selected relay at both endpoints');
      const remoteHash = file => remotePython(config, `import json,hashlib\nfrom pathlib import Path\np=Path(${JSON.stringify(file)});b=p.read_bytes();print(json.dumps({'sizeBytes':len(b),'sha256':hashlib.sha256(b).hexdigest()}))\n`);
      if (isolation) {
        const { verifyCrossDeviceIsolation } = await import('./transfer-cross-device-isolation-product.mjs');
        await verifyCrossDeviceIsolation({ pages, reads, downloadReads, result, root, directories, remoteHash, save,
          recordDownload: delivery => downloadedFiles.push({ remote: delivery.to === 1, file: delivery.item.filePath, ...delivery.actual }) });
      }
      for (let from = 0; !isolation && from < 2; from++) {
        const to = 1 - from, count = mode === 'natural' && from === 0 ? 34 : 4;
        const files = [];
        for (let index = 0; index < count; index++) {
          const name = index === 0 ? 'empty.bin' : index === 1 ? 'document.pdf' : index === 2 ? 'small.txt' : index === 3 ? 'multiblock.bin' : 'same-name.bin';
          const bytes = index === 1 ? Buffer.from('%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0/Kids[]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n')
            : Buffer.alloc(index === 0 ? 0 : index === 2 ? 29 : index === 3 ? 1048617 : 65537 + index, index + from + 35);
          const file = path.join(root, mode, 'inputs-' + from, String(index), name); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, bytes);
          const remotePath = remoteRoot + '/' + mode + '/' + index + '/' + name;
          if (from === 1) await remotePython(config, `import base64,json\nfrom pathlib import Path\np=Path(${JSON.stringify(remotePath)});p.parent.mkdir(parents=True,exist_ok=True);p.write_bytes(base64.b64decode(${JSON.stringify(bytes.toString('base64'))}));print(json.dumps({'written':True}))\n`);
          files.push({ path: file, browserPath: from ? remotePath : file, name, sizeBytes: bytes.length, sha256: hash(bytes) });
        }
        result.files.push(...files.map(f => ({ ...f, from })));
        report.stage = mode + ': submit ' + from; await save();
        await pages[from].bringToFront(); await pages[from].getByRole('button', { name: '添加附件', exact: true }).click();
        const choosing = pages[from].waitForEvent('filechooser'); await pages[from].getByRole('button', { name: '文件', exact: true }).click(); await choosing;
        const session = await pages[from].context().newCDPSession(pages[from]);
        const { root: document } = await session.send('DOM.getDocument');
        const { nodeId } = await session.send('DOM.querySelector', { nodeId: document.nodeId, selector: '[data-file-input=file]' });
        await session.send('DOM.setFileInputFiles', { nodeId, files: files.map(f => f.browserPath) }); await session.detach();
        const selected = await reads[from](() => window.__catalogOwner().fileDraft.entries().map(({ sourceId, file }) => ({ sourceId, ...window.__batchFiles.describe(file) })));
        assert.equal(selected.length, count); assert.equal(new Set(selected.map(f => f.identity)).size, count);
        const text = 'S011 ' + mode + ' from ' + from + ' with ' + count + ' attachments ' + process.pid;
        await pages[from].getByLabel('输入消息', { exact: true }).fill(text); await pages[from].getByRole('button', { name: '发送', exact: true }).click();
        for (const entry of selected) await until(() => reads[to](id => window.__catalogOwner().view.messages.some(m => m.file?.sourceId === id && m.file.direction === 'receive'), entry.sourceId), 'all cross-host directory rows');
        const submission = { from, selected, counters: await Promise.all(reads.map(read => read(() => ({ ...window.__catalogCounters })))) }; result.submissions.push(submission);
        const beforeReads = await reads[from](() => window.__batchFiles.reads);
        assert.ok(selected.every(f => !beforeReads.some(r => r.identity === f.identity && r.method === 'slice')), 'No content read before selection');
        result.textReceipts.push(await assertProductTextReceipt({ pages, reads, from, text }));
        // Deliberately leave the first file unselected until the later files.
        const selectionOrder = [1, 3, 2, 0, ...(count > 4 ? [33] : []), 1];
        for (const index of selectionOrder) {
          const entry = selected[index], input = files[index];
          const source = await reads[to](id => window.__catalogOwner().fileReceiver.records().find(r => r.source.sourceId === id), entry.sourceId);
          const rowId = await reads[to](id => window.__catalogOwner().view.messages.find(m => m.file?.sourceId === id)?.id, entry.sourceId);
          const prior = (await downloadReads[to]()).map(i => i.id), priorTokens = await reads[to](() => window.__downloadProbe.downloads.filter(e => e.type === 'register').map(e => e.token));
          await pages[to].bringToFront(); await pages[to].locator('[data-message-id=' + JSON.stringify(rowId) + ']').getByRole('button', { name: source.state === 'delivered' ? '再次下载文件' : '接收文件', exact: true }).click();
          const selectionGesture = await reads[to](() => window.__downloadProbe.clicks.at(-1));
          report.stage = mode + ': receive ' + from + '/' + index; await save();
          const delivered = await finishProductFile({ pages, reads, downloadReads, from, to, sourceId: entry.sourceId, input,
            fileIdentity: entry.identity, directory: to ? report.remote.downloads : result.local.downloads, previousDeliveries: result.deliveries,
            previous: source, prior, priorTokens, baselineBytes: result.ready[to].bytes, selectionGesture, readDownloadedFile: to ? remoteHash : hashFile, deliveryTimeoutMs: 180000 });
          result.deliveries.push({ ...delivered, from, index }); downloadedFiles.push({ remote: Boolean(to), file: delivered.item.filePath, ...delivered.actual });
        }
        const after = await snapshotFileProduct({ evaluate: reads[to] });
        for (const [index, entry] of selected.entries()) if (!selectionOrder.includes(index)) {
          assert.ok(!after.frames.some(f => f.type === 'file-source-request' && f.sourceId === entry.sourceId), 'Unselected source has no request');
        }
        result.textReceipts.push(await (async () => {
          const next = 'S011 after downloads ' + mode + '/' + from + '/' + process.pid;
          await pages[from].getByLabel('输入消息', { exact: true }).fill(next); await pages[from].getByRole('button', { name: '发送', exact: true }).click();
          return assertProductTextReceipt({ pages, reads, from, text: next });
        })());
      }
      result.iceAfter = await until(async () => { const value = await Promise.all(reads.map(read => read(() => window.__crossDeviceIce())));
        return value.every(pcs => pcs.filter(pc => pc.state === 'connected' && pc.pair?.state === 'succeeded').length === pages.length - 1) && value; }, 'final selected native candidate pairs succeed', 30000);
      result.workerAssets = await Promise.all(reads.map(read => read(async () => { const response = await fetch('/transfer/download/worker.js'); const bytes = await response.arrayBuffer(); return { status: response.status, sizeBytes: bytes.byteLength, sha256: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join(''), registrations: (await navigator.serviceWorker.getRegistrations()).map(r => ({ scope: r.scope, scriptURL: r.active?.scriptURL, state: r.active?.state })) }; })));
      for (let i = 0; i < pages.length; i++) {
        for (const before of result.iceBefore[i].filter(pc => pc.state === 'connected' && pc.pair).map(pc => pc.pair)) {
          const after = result.iceAfter[i].find(pc => pc.state === 'connected' && pc.pair?.id === before.id)?.pair;
          assert.ok(after); assert.ok(after.bytesSent > before.bytesSent && after.bytesReceived > before.bytesReceived);
        }
        await pages[i].screenshot({ path: path.join(root, mode + '-peer-' + i + '.png') });
      }
      for (const page of pages) result.exits.push(await exitTransferRoom(page));
      if (isolation) {
        result.isolation.ownersAfterExit = await until(async () => {
          const values = await Promise.all(reads.map(read => read(() => window.__roomOwnerSamples.crossIsolation())));
          return values.every(value => ['rtc', 'sender', 'receiver'].every(key => value.disposals[key]?.state === 'complete')) && values;
        }, 'three original owner disposal promises settle');
        assertReleasedOwners(result.isolation.ownersAfterExit);
      }
      result.final = await Promise.all(reads.map(read => read(() => ({ screen: window.__catalogOwner().view.screen,
        bytes: window.__catalogResources.usedBytes, slots: window.__catalogSlots?.() ?? [], slotObserver: typeof window.__catalogSlots === 'function', sinks: window.__catalogCounters.sinks, iframes: document.querySelectorAll('iframe').length, channels: window.__downloadProbe.channels.map(c => c.readyState) }))));
      for (const state of result.final) if (!state.slotObserver) { assert.equal(state.sinks, 0); assert.equal(state.iframes, 0); }
      assert.ok(result.final.every(s => s.screen === 'lobby' && s.bytes === 0 && s.slots.every(s => !s.busy) && s.channels.every(c => c === 'closed')));
      const epochs = await Promise.all(reads.map(read => read(() => performance.timeOrigin)));
      await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
      await pages[0].locator('#transfer-app[data-screen=chat]').waitFor();
      result.reenteredRoom = await readTransferRoomCode(pages[0]);
      for (const page of pages.slice(1)) { await page.bringToFront(); await page.getByLabel('房间码', { exact: true }).fill(result.reenteredRoom); }
      for (const read of reads) await until(() => read(count => Array.from(window.__catalogOwner().fileCapabilities.values()).filter(c => c.ready).length === count - 1, pages.length), 'same-document reentry file hello', 45000);
      result.reentered = await Promise.all(reads.map(read => read(() => ({ epoch: performance.timeOrigin, member: window.__catalogOwner().view.selfId }))));
      for (let i = 0; i < pages.length; i++) { assert.equal(result.reentered[i].epoch, epochs[i]); assert.notEqual(result.reentered[i].member, result.ready[i].member); }
      const resumedText = 'S011 same-document reentry ' + mode + '/' + process.pid;
      await pages[0].bringToFront(); await pages[0].getByLabel('输入消息', { exact: true }).fill(resumedText); await pages[0].getByRole('button', { name: '发送', exact: true }).click();
      result.textReceipts.push(await (isolation ? assertProductTextRecipients({ pages, reads, from: 0, recipients: [1, 2], text: resumedText }) : assertProductTextReceipt({ pages, reads, from: 0, text: resumedText })));
      for (const page of pages) result.exits.push(await exitTransferRoom(page));
      for (const page of pages) await page.evaluate(async () => { for (const registration of await navigator.serviceWorker.getRegistrations()) if (new URL(registration.scope).pathname === '/transfer/download/') await registration.unregister(); });
      await pages[1].close(); await downloadPages[1].close(); report.cleanup.push(await local.close()); local = null;
      if (extraLocal) { report.cleanup.push(await extraLocal.close()); extraLocal = null; }
      result.passed = true; report.checks.push({ name: isolation ? 'three-members-two-hosts-slow-failed-target-isolation-and-retry' : mode + '-cross-host-bidirectional-physical-downloads-and-text', passed: true }); await save();
    }
    report.passed = true;
  } catch (error) {
    report.passed = false; report.failure = { stage: report.stage, name: error.name, message: error.message, stack: error.stack };
    report.failure.samples = await Promise.all(taskReads.map(async read => ({ snapshot: await snapshotFileProduct({ evaluate: read }).catch(e => ({ unavailable: e.name })), ice: await read(() => window.__crossDeviceIce()).catch(e => ({ unavailable: e.name })) })));
    for (const [index, page] of taskPages.entries()) if (!page.isClosed() && !page.url().startsWith('chrome:')) {
      await page.screenshot({ path: path.join(root, 'failure-peer-' + index + '.png') }).catch(() => {});
      report.failure.remoteState = await page.evaluate(() => ({ screen: document.querySelector('#transfer-app')?.dataset.screen,
        connection: document.querySelector('#transfer-app')?.dataset.connection, text: document.querySelector('#transfer-app')?.innerText.slice(-2500) })).catch(() => null);
    }
    throw error;
  } finally {
    if (isolation) for (const [index, page] of taskPages.entries()) if (!page.isClosed()) {
      try {
        await taskReads[index](() => { window.__releaseMultiAck?.(); window.__releaseMultiWrite?.(); });
        if (await page.locator('#transfer-app[data-screen=chat]').count()) await exitTransferRoom(page);
        const state = await taskReads[index](() => ({ screen: window.__catalogOwner().view.screen, bytes: window.__catalogResources.usedBytes, slots: window.__catalogSlots?.() ?? [], slotObserver: typeof window.__catalogSlots === 'function', sinks: window.__catalogCounters.sinks, iframes: document.querySelectorAll('iframe').length }));
        if (!state.slotObserver) { assert.equal(state.sinks, 0); assert.equal(state.iframes, 0); }
        report.cleanup.push({ index, product: state });
        if (state.screen !== 'lobby' || state.bytes || state.slots.some(slot => slot.busy)) report.passed = false;
      } catch (error) { report.cleanup.push({ index, productCleanupError: error.message }); report.passed = false; }
    }
    for (const page of taskPages) if (!page.isClosed() && new URL(page.url()).origin === base) {
      try { const registrations = await page.evaluate(async () => { const results = []; for (const registration of await navigator.serviceWorker.getRegistrations()) if (new URL(registration.scope).pathname === '/transfer/download/') results.push({ scope: registration.scope, removed: await registration.unregister() }); return results; }); report.cleanup.push({ taskServiceWorkers: registrations }); }
      catch (error) { report.cleanup.push({ taskServiceWorkerCleanupError: error.message }); report.passed = false; }
    }
    for (const page of remoteTabs) if (!page.isClosed()) {
      try { await page.close({ runBeforeUnload: false }); }
      catch (error) { report.cleanup.push({ remoteTaskTabCloseError: error.message }); report.passed = false; }
    }
    if (local) { try { report.cleanup.push(await local.close()); } catch (error) { report.cleanup.push({ localCloseError: error.message }); report.passed = false; } }
    if (extraLocal) { try { report.cleanup.push(await extraLocal.close()); } catch (error) { report.cleanup.push({ slowCloseError: error.message }); report.passed = false; } }
    // connectOverCDP's server-side browserProcess.close only disconnects its
    // websocket transport. No CDP Browser.close is sent to the user's Chrome.
    if (remote) { try { await remote.close(); report.remoteDisconnected = true; } catch (error) { report.cleanup.push({ remoteDisconnectError: error.message }); report.passed = false; } }
    for (const credential of credentials) report.cleanup.push({ providerCredentialRevocationAccepted: await revokeTurnCredential(credential.env, credential.username) });
    if (forward) {
      await exec('ssh', [...sshArgs.slice(0, -1), '-O', 'cancel', '-R', forwarding, sshArgs.at(-1)]).then(() => { report.forwardRemoved = true; }, error => { report.forwardCleanupError = error.message; report.passed = false; });
    }
    if (display) { try { display.child.stdin.end(); report.displayExit = await display.exited; if (report.displayExit.code !== 0) report.passed = false; } catch (error) { report.displayCleanupError = error.message; report.passed = false; } }
    report.physicalFiles = downloadedFiles;
    report.finishedAt = new Date().toISOString(); await save();
  }
  return { reportPath: path.join(root, 'report.json'), passed: report.passed, checks: report.checks };
}
