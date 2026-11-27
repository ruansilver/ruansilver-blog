import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, open, readdir, stat, statfs, writeFile } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { build } from 'esbuild';
import { processIdentity, startTransferProcessSampler } from './transfer-process-sampler-client.mjs';
import { bounded, hashFile, writeFixture, fileOracle, launchProductDownloadChrome } from './transfer-file-product-download-browser.mjs';

const exec = promisify(execFile);
export async function verifyFileProductDownloadLarge({ base, signed, out: run, smoke = false }) {
  const sizeBytes = smoke ? 16 * 1024 * 1024 : 20_000_000_000;
  const browserBudgetMs = 2 * 60 * 60 * 1000;
  const out = path.join(run, 'file-product-download-large');
  const data = path.join(out, 'data');
  const report = { startedAt: new Date().toISOString(), smoke, sizeBytes, checks: [], endpoints: [], cleanup: [],
    pageErrors: [], requestCounts: {},
    scope: 'Actual local signed Pages/DO, two external isolated Chrome default contexts, native RTC and product SW default download. No sink/download interception. Background throttling disabled; not Android, production or default background policy.',
    resources: { samplePeriodMs: 2000, samples: 0, complete: 0, incomplete: 0, maxIntervalMs: 0,
      peakPageHeapBytes: [0, 0], peakProfileAllocatedBytes: [0, 0], peakTmpAllocatedBytes: [0, 0], peakDownloadAllocatedBytes: [0, 0] } };
  const endpoints = []; let displayOwner, displayExit, lines, sampler, ledger, lastSampleAtMs = null;
  const stage = name => { report.stage = name; console.log('LARGE_DOWNLOAD_STAGE ' + name); };
  const check = name => { report.checks.push({ name, passed: true }); console.log('PASS ' + name); };
  const persist = () => writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  const snapshot = (endpoint, verbose = false) => endpoint.page.evaluate(verbose => {
    const value = window.__downloadMeasurement();
    if (!verbose) delete value.summary.recent;
    return value;
  }, verbose);
  async function fingerprint(file) {
    const value = await stat(file);
    return { file, sizeBytes: value.size, allocatedBytes: value.blocks * 512, inode: value.ino, device: value.dev, mtimeMs: value.mtimeMs };
  }
  async function disk(directory) {
    const { stdout } = await exec('du', ['-s', '-B1', directory]);
    return Number(stdout.split(/\s+/)[0]);
  }
  async function sample(boundary) {
    assert.ok(!report.eventOverflow, 'Event observation capacity');
    const startedAtMs = Date.now();
    const realms = await Promise.all(endpoints.map(endpoint => snapshot(endpoint)));
    const processes = await sampler.request('sample', { progress: { phase: report.stage, boundary, atMs: startedAtMs,
      realms: realms.map(realm => ({ atMs: realm.atMs, beforeUnload: realm.beforeUnload, memory: realm.memory,
        connection: realm.connection, leases: realm.leases, transfers: realm.transfers.map(transfer => ({ id: transfer.id,
          sentBytes: transfer.sentBytes, receivedBytes: transfer.receivedBytes, writtenBytes: transfer.writtenBytes,
          sendLimitBytes: transfer.sendLimitBytes, maxOutstandingBytes: transfer.maxOutstandingBytes, maxPendingBytes: transfer.maxPendingBytes })) })) } });
    const disks = [];
    for (const endpoint of endpoints) disks.push({ profile: await disk(endpoint.profile), tmp: await disk(endpoint.tmpDirectory), downloads: await disk(endpoint.downloads) });
    await ledger.write(JSON.stringify({ startedAtMs, finishedAtMs: Date.now(), boundary, realms, disks,
      processSample: processes.sample, processComplete: processes.complete, errors: processes.errors }) + '\n');
    const resources = report.resources;
    resources.samples++; resources[processes.complete ? 'complete' : 'incomplete']++;
    if (lastSampleAtMs !== null) resources.maxIntervalMs = Math.max(resources.maxIntervalMs, startedAtMs - lastSampleAtMs);
    lastSampleAtMs = startedAtMs;
    realms.forEach((realm, index) => {
      resources.peakPageHeapBytes[index] = Math.max(resources.peakPageHeapBytes[index], realm.memory?.usedJSHeapSize ?? 0);
      for (const [key, field] of [['profile', 'peakProfileAllocatedBytes'], ['tmp', 'peakTmpAllocatedBytes'], ['downloads', 'peakDownloadAllocatedBytes']])
        resources[field][index] = Math.max(resources[field][index], disks[index][key]);
      assert.equal(realm.overflow, 0); assert.equal(realm.invalid, 0); assert.equal(realm.nonV3, 0);
      assert.equal(realm.summary.invalidSamples, 0);
      assert.ok(realm.transfers.every(transfer => transfer.maxCreditBytes <= 32 * 1024 * 1024
        && transfer.maxPendingBytes <= 32 * 1024 * 1024 && transfer.maxOutstandingBytes <= 32 * 1024 * 1024));
    });
    return realms;
  }
  async function until(work, timeoutMs = 30000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) { const value = await work(); if (value) return value; await sleep(100); }
    throw new Error('Timeout at ' + report.stage);
  }
  const items = endpoint => endpoint.downloadsPage.evaluate(() => Array.from(document.querySelector('downloads-manager')?.items_ || [])
    .map(item => ({ id: item.id, fileName: item.fileName, filePath: item.filePath, state: item.state, percent: item.percent, lastReason: item.lastReason })));
  const row = (endpoint, id) => endpoint.page.locator('[data-message-id="' + id + '"]');
  async function transfer(file, expected, name) {
    const [sender, receiver] = endpoints;
    stage(name + ':offer');
    const requestsBefore = receiver.requestCount, clicksBefore = (await snapshot(receiver)).clicks;
    const beforeIds = (await items(receiver)).map(item => item.id);
    await sender.page.bringToFront();
    await sender.page.getByLabel('选择文件', { exact: true }).setInputFiles(file);
    await sender.page.getByRole('button', { name: '发送', exact: true }).click();
    const offered = receiver.page.locator('[data-direction=receive][data-file-phase=offered]').last(); await offered.waitFor();
    const receiverId = await offered.getAttribute('data-message-id'), transferId = await offered.getAttribute('data-transfer-id');
    const senderId = await sender.page.locator('[data-direction=send]').last().getAttribute('data-message-id');
    assert.equal(receiver.requestCount, requestsBefore);
    stage(name + ':transfer'); await sample('before-accept');
    const startedAtMs = Date.now();
    await receiver.page.bringToFront(); await offered.getByRole('button', { name: '接收文件', exact: true }).click();
    let realms;
    while (true) {
      realms = await sample('transferring');
      for (const [index, id] of [senderId, receiverId].entries()) {
        const phase = realms[index].rows.find(row => row.id === id)?.phase;
        assert.ok(!['failed', 'cancelled', 'rejected'].includes(phase), 'Unexpected product terminal phase: ' + phase);
      }
      if (realms.every((realm, index) => realm.rows.find(row => row.id === [senderId, receiverId][index])?.phase === 'delivered')) break;
      assert.ok(Date.now() - startedAtMs < browserBudgetMs, 'Explicit browser experiment budget exceeded');
      if (report.resources.samples % 15 === 0) {
        console.log('LARGE_DOWNLOAD_PROGRESS ' + JSON.stringify({ transferId, elapsedMs: Date.now() - startedAtMs,
          receivedBytes: realms[1].transfers.find(transfer => transfer.id === transferId)?.receivedBytes }));
        await persist();
      }
      await sleep(2000);
    }
    stage(name + ':browser-complete');
    const download = await until(async () => (await items(receiver)).find(item => !beforeIds.includes(item.id) && item.state === 2), 60000);
    const targetBefore = await fingerprint(download.filePath);
    stage(name + ':target-sha256');
    const targetHash = await hashFile(download.filePath);
    assert.deepEqual(targetHash, expected);
    assert.deepEqual(await fingerprint(download.filePath), targetBefore);
    assert.equal((await items(receiver)).filter(item => !beforeIds.includes(item.id)).length, 1);
    assert.equal(receiver.requestCount, requestsBefore + 1);
    const final = await Promise.all(endpoints.map(endpoint => snapshot(endpoint, true)));
    for (const [index, value] of final.entries()) {
      const stats = value.transfers.find(transfer => transfer.id === transferId);
      assert.equal(stats[index === 0 ? 'sentBytes' : 'receivedBytes'], expected.sizeBytes);
      const sent = stats.controls[index === 0 ? 'sent' : 'received'];
      const received = stats.controls[index === 0 ? 'received' : 'sent'];
      for (const type of ['file-offer', 'file-end']) assert.equal(sent[type].count, 1);
      for (const type of ['file-accept', 'file-delivered']) assert.equal(received[type].count, 1);
      for (const slot of [sent['file-end'], received['file-delivered']]) {
        assert.equal(slot.last.sizeBytes, expected.sizeBytes); assert.equal(slot.last.sha256, expected.sha256);
      }
      assert.equal(stats.writtenBytes, expected.sizeBytes);
      const ui = value.rows.find(row => row.id === [senderId, receiverId][index]);
      assert.equal(ui.status, ''); assert.equal(ui.statusHidden, true); assert.equal(value.pickerCalls, 0);
    }
    assert.equal(final[1].clicks, clicksBefore + 1);
    assert.equal(final[1].trustedClicks, final[1].clicks); assert.equal(final[1].activeClicks, final[1].clicks);
    await until(async () => (await Promise.all(endpoints.map(endpoint => snapshot(endpoint)))).every(value => value.beforeUnload === 0));
    const value = { name, file, expected, transferId, senderId, receiverId, startedAtMs, finishedAtMs: Date.now(),
      download, target: { ...targetBefore, ...targetHash }, endpoints: final };
    (report.transfers ??= []).push(value); await persist();
    check(name + '-actual-product-download-independent-sha256'); return value;
  }
  async function textRoundTrip() {
    for (const [index, endpoint] of endpoints.entries()) {
      const text = 's018-after-download-' + index;
      await endpoint.page.bringToFront(); await endpoint.page.getByLabel('输入消息', { exact: true }).fill(text);
      await endpoint.page.getByRole('button', { name: '发送', exact: true }).click();
      await endpoints[1 - index].page.getByText(text, { exact: true }).waitFor();
      await endpoint.page.waitForFunction(text => [...document.querySelectorAll('[data-message-id]')].some(row => row.textContent.includes(text)
        && row.querySelector('[data-message-delivery]') && row.querySelectorAll('[data-receipt-ack]').length > 0 && [...row.querySelectorAll('[data-receipt-ack]')].every(target => target.dataset.receiptAck === 'confirmed')), text, { polling: 100 });
    }
    check('bidirectional-text-and-ack-after-download');
  }
  await mkdir(data, { recursive: true });
  try {
    const space = await statfs(out);
    report.diskPreflight = { availableBytes: space.bavail * space.bsize, requiredBytes: 2 * sizeBytes + 5 * 1024 ** 3 };
    assert.ok(report.diskPreflight.availableBytes > report.diskPreflight.requiredBytes);
    stage('source-generation');
    const source = path.join(data, 'source.bin'); await writeFixture(source, sizeBytes, 83);
    const sourceBefore = await fingerprint(source); assert.ok(sourceBefore.allocatedBytes >= sizeBytes, 'Non-sparse source required');
    stage('source-sha256'); const expected = await hashFile(source);
    assert.deepEqual(expected, { sizeBytes, sha256: fileOracle(sizeBytes, 83) });
    report.source = { before: sourceBefore, ...expected, oracle: 'bounded deterministic 256KiB generation, seed83', seed: 83 };
    await persist();
    const compiled = await build({ stdin: { contents: "import { observeFileDownloadMeasurement } from './scripts/verify/transfer-file-download-measurement.mjs'; observeFileDownloadMeasurement();", resolveDir: process.cwd(), loader: 'js' },
      bundle: true, write: false, platform: 'browser', format: 'iife' });
    displayOwner = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
    displayExit = once(displayOwner, 'close').then(([code, signal]) => ({ code, signal }));
    lines = createInterface({ input: displayOwner.stdout });
    const [line] = await bounded(Promise.race([once(lines, 'line'), displayExit.then(exit => { throw new Error('Owned display startup failed: ' + JSON.stringify(exit)); })]));
    report.isolation = JSON.parse(line);
    stage('browser-start');
    for (const role of ['sender', 'receiver']) {
      const profile = '/tmp/ruansilver-download-large-' + process.pid + '-' + role;
      // Chrome's ProcessSingleton uses a Unix socket below TMPDIR (108-byte
      // pathname limit), so keep this owned path short even in a deep checkout.
      const tmpDirectory = '/tmp/rs-dl-' + process.pid + '-' + role, downloads = path.join(data, role + '-downloads');
      const owned = await launchProductDownloadChrome({ profile, downloads, tmpDirectory, display: report.isolation.display });
      const endpoint = { ...owned, role, profile, tmpDirectory, downloads, requestCount: 0 }; endpoints.push(endpoint);
      await endpoint.context.addInitScript({ content: compiled.outputFiles[0].text });
      endpoint.context.on('request', request => {
        const pathname = new URL(request.url()).pathname;
        if (pathname.startsWith('/transfer/download/') && !pathname.endsWith('/worker.js')) {
          endpoint.requestCount++;
          if (endpoint.requestCount > 8 || request.method() !== 'GET') report.eventOverflow = true;
        }
      });
      const issuedAtMs = Date.now(), lifetimeSeconds = browserBudgetMs / 1000 + 3600;
      const token = await signed({ sub: 'large-download-' + role, exp: Math.floor(issuedAtMs / 1000) + lifetimeSeconds });
      const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
      assert.ok(claims.exp * 1000 - Date.now() > browserBudgetMs);
      report.endpoints.push({ role, profile, downloads, tmpDirectory, chromePid: owned.chromePid,
        identity: await processIdentity(owned.chromePid, 'browser'), debuggingPort: owned.debuggingPort, browserVersion: owned.browser.version(),
        authorization: { issuedAtMs, expiryAtMs: claims.exp * 1000, browserBudgetMs, lifetimeSeconds, productLeaseMs: 3600000 } });
      endpoint.page = await endpoint.context.newPage(); endpoint.page.setDefaultTimeout(30000);
      endpoint.page.on('pageerror', error => { if (report.pageErrors.length === 16) report.eventOverflow = true; else report.pageErrors.push(error.name); });
      endpoint.page.on('dialog', dialog => dialog.accept());
      await endpoint.page.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': token });
      await endpoint.page.goto(base + '/transfer/', { waitUntil: 'domcontentloaded' });
      await endpoint.page.waitForSelector('#transfer-app[data-controller-ready=true]');
      endpoint.downloadsPage = await endpoint.context.newPage(); await endpoint.downloadsPage.goto('chrome://downloads/');
    }
    stage('join'); const [sender, receiver] = endpoints;
    await sender.page.bringToFront(); await sender.page.getByRole('button', { name: '创建房间', exact: true }).click();
    await sender.page.waitForSelector('#transfer-app[data-screen=chat]');
    const code = await readTransferRoomCode(sender.page);
    await receiver.page.bringToFront(); await receiver.page.getByLabel('房间码', { exact: true }).fill(code);
    for (const endpoint of endpoints) await endpoint.page.waitForFunction(() => {
      const value = window.__downloadMeasurement();
      return value.connection === 'connected' && value.hello.received === 1 && value.channels[0]?.state === 'open';
    }, null, { polling: 100 });
    sampler = await startTransferProcessSampler(path.join(out, 'process-samples'), [await processIdentity(process.pid, 'Node-driver'),
      ...await Promise.all(endpoints.map(endpoint => processIdentity(endpoint.chromePid, 'browser')))]);
    ledger = await open(path.join(out, 'resource-samples.jsonl'), 'wx');
    await sample('ready');
    // A rejected small offer must not obtain a browser download or consume bytes.
    const rejectedFile = path.join(data, 'rejected.bin'); await writeFixture(rejectedFile, 3, 7);
    await sender.page.bringToFront(); await sender.page.getByLabel('选择文件', { exact: true }).setInputFiles(rejectedFile);
    await sender.page.getByRole('button', { name: '发送', exact: true }).click();
    const rejected = receiver.page.locator('[data-direction=receive][data-file-phase=offered]').last(); await rejected.waitFor();
    const rejectedId = await rejected.getAttribute('data-transfer-id');
    await receiver.page.bringToFront(); await rejected.getByRole('button', { name: '拒绝文件', exact: true }).click();
    await until(async () => (await snapshot(sender)).transfers.find(value => value.id === rejectedId)?.controls.received['file-reject'].count === 1);
    assert.equal(receiver.requestCount, 0); assert.deepEqual(await items(receiver), []);
    assert.equal((await snapshot(receiver)).transfers.find(value => value.id === rejectedId).receivedBytes, 0);
    check('small-rejection-no-download-or-payload');
    await transfer(source, expected, smoke ? 'smoke' : '20gb');
    assert.deepEqual(await fingerprint(source), sourceBefore);
    stage('source-post-sha256'); report.source.afterHash = await hashFile(source); assert.deepEqual(report.source.afterHash, expected);
    report.source.after = await fingerprint(source); assert.deepEqual(report.source.after, sourceBefore);
    await textRoundTrip();
    const followup = path.join(data, 'followup.bin'); await writeFixture(followup, 262145, 29);
    await transfer(followup, await hashFile(followup), 'followup');
    await sample('completed-and-reused');
    report.final = await Promise.all(endpoints.map(endpoint => snapshot(endpoint, true)));
    for (const value of report.final) {
      assert.equal(value.beforeUnload, 0); assert.equal(value.pickerCalls, 0); assert.ok(value.iframeCount <= 6);
      assert.deepEqual(value.failures, []); assert.doesNotMatch(value.composeNotice || '', /清理失败/);
      assert.ok(value.sourceReads.maxBytes <= 1024 * 1024);
    }
    assert.deepEqual(report.pageErrors, []);
    await sender.page.bringToFront(); await sender.page.screenshot({ path: path.join(out, 'delivered.png'), timeout: 15000 });
    for (const endpoint of endpoints) { await endpoint.page.bringToFront(); await exitTransferRoom(endpoint.page); }
    for (const endpoint of endpoints) await endpoint.page.waitForFunction(() => window.__downloadMeasurement().channels.every(channel => channel.state === 'closed'), null, { polling: 100 });
    report.afterLeave = await sample('left-room');
    for (const value of report.afterLeave) {
      assert.equal(value.beforeUnload, 0); assert.deepEqual(value.failures, []);
      assert.doesNotMatch(value.composeNotice || '', /清理失败/); assert.ok(value.rows.every(row => !row.cleanupFailure));
    }
    assert.deepEqual(report.pageErrors, []);
    check('bounded-resources-clean-activity-and-closed-rtc'); report.passed = true;
  } catch (error) {
    report.passed = false; report.failure = { stage: report.stage, name: error.name, message: error.message, stack: error.stack };
    if (error.ownedChrome) report.failure.ownedChrome = error.ownedChrome;
    report.failureSnapshots = await Promise.all(endpoints.filter(endpoint => endpoint.page).map(endpoint => bounded(snapshot(endpoint, true), 3000).catch(error => ({ error: error.message }))));
    throw error;
  } finally {
    report.cleanupErrors = [];
    try {
      if (sampler) {
        try { report.sampler = await sampler.stop(); if (!report.sampler.transportComplete || report.resources.complete === 0) report.cleanupErrors.push('sampler-transport-or-coverage'); }
        catch (error) { report.cleanupErrors.push('sampler:' + error.message); }
      }
      if (ledger) await ledger.close().catch(error => report.cleanupErrors.push('ledger:' + error.message));
      for (const endpoint of endpoints) {
        report.requestCounts[endpoint.role] = endpoint.requestCount;
        try { report.cleanup.push({ role: endpoint.role, ...await endpoint.close() }); }
        catch (error) { report.cleanupErrors.push(error.message); }
      }
    } finally {
      lines?.close(); displayOwner?.stdin.end();
      if (displayExit) report.displayExit = await bounded(displayExit).catch(error => ({ error: error.message }));
      if (report.cleanupErrors.length || (report.displayExit && report.displayExit.code !== 0)) report.passed = false;
      // Keep owned source/download/tmp data for independent review and recoverable
      // trash. The caller records fingerprints and moves only this exact root.
      report.retainedData = { root: data, entries: await readdir(data), tmpRoots: endpoints.map(endpoint => endpoint.tmpDirectory),
        disposition: 'retained-for-hash-evidence-and-recoverable-trash' };
      report.finishedAt = new Date().toISOString(); await persist();
    }
  }
  if (!report.passed) throw new Error('Large product download cleanup failed');
  return report;
}
