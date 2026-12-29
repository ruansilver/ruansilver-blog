import { hostname } from 'node:os';
import { connectDownloadGuest, selectGuestFile } from './transfer-download-guest.mjs';
import { startTestDisplay } from './x11-test-display.mjs';
import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, open, readdir, stat, statfs, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { captureProductViewport, createReadOnlyProductEvaluator } from './transfer-file-product-inputs.mjs';
import { buildObservedFileProduct, observeNativeProductDownloads } from './transfer-file-product-observer.mjs';
import { measurementOptions, observeDownloadStages, receiverTiming } from './transfer-file-download-timing.mjs';
import { build } from 'esbuild';
import { processIdentity, startTransferProcessSampler } from './transfer-process-sampler-client.mjs';
import { bounded, hashFile, sampleDownloadDisks, writeFixture, fileOracle, launchProductDownloadChrome } from './transfer-file-product-download-browser.mjs';

export async function verifyFileProductDownloadLarge({ base, signed, out: run, smoke = false }) {
  const { sizeBytes, mode, direction, requiredBytes, guestSocket, background, control } = measurementOptions(smoke);
  const [guestAddress, , driverAddress] = (process.env.SSH_CONNECTION ?? '').split(' ');
  if (guestSocket) assert.ok(guestAddress && driverAddress && guestAddress !== driverAddress);
  const events = () => {
    const entries = [];
    entries.push = function(event) {
      if (this.length >= 8) { report.eventOverflow = true; return this.length; }
      return Array.prototype.push.call(this, event);
    };
    return entries;
  };
  const native = { downloadEvents: events(), downloadCompletions: events() };
  const sha = value => createHash('sha256').update(value).digest('hex');
  const browserBudgetMs = 2 * 60 * 60 * 1000;
  const out = path.join(process.env.TRANSFER_MEASURE_OUTPUT
    ? path.resolve(process.env.TRANSFER_MEASURE_OUTPUT, path.basename(run)) : run, 'file-product-download-large');
  const data = path.join(out, 'data');
  const report = { startedAt: new Date().toISOString(), smoke, sizeBytes, mode, direction, out, checks: [], endpoints: [], cleanup: [],
    pageErrors: [], requestCounts: {},
    scope: 'Actual local signed Pages/DO, two external isolated Chrome default contexts, native RTC and product SW default download. No sink/download interception. Background throttling disabled; not Android, production or default background policy.',
    resources: { samplePeriodMs: 2000, samples: 0, complete: 0, incomplete: 0, maxIntervalMs: 0,
      peakPageHeapBytes: [null, null], peakProfileAllocatedBytes: [0, 0], peakTmpAllocatedBytes: [0, 0], peakDownloadAllocatedBytes: [0, 0] } };
  report.driverHost = hostname();
  report.background = background;
  if (guestSocket) report.scope = 'Two physical Chrome hosts, local signed Pages/DO via SSH, natural ICE only. Guest disk and process samples taken on guest host.';
  if (background) report.scope = 'Two isolated Chrome windows, ordinary background scheduling, both tabs hidden after concurrent text ACK.';
  let guestHost, guestAddresses;
  const addresses = endpoint => guestHost && (endpoint.role === 'guest'
    ? [guestAddresses, [driverAddress]] : [[driverAddress], guestAddresses]);
  const endpoints = []; let displayOwner, displayExit, sampler, ledger, lastSampleAtMs = null;
  const stage = name => { report.stage = name; console.log('LARGE_DOWNLOAD_STAGE ' + name); };
  const check = name => { report.checks.push({ name, passed: true }); console.log('PASS ' + name); };
  const persist = () => writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  const snapshot = (endpoint, verbose = false) => endpoint.read(verbose => {
    const value = window.__downloadMeasurement();
    value.visibility = document.visibilityState;
    if (!verbose) delete value.summary.recent;
    return value;
  }, verbose);
  const sourceHost = () => direction === 'reverse' ? guestHost : undefined;
  const targetHost = () => direction === 'forward' ? guestHost : undefined;
  async function fixture(name, bytes, seed) {
    if (sourceHost()) return path.join(guestHost.data, name);
    const file = path.join(data, name);
    await writeFixture(file, bytes, seed);
    return file;
  }
  async function digest(file, host = sourceHost()) {
    return host ? (await host.inspect(path.basename(file), true)).hash : hashFile(file);
  }
  async function fingerprint(file, host = sourceHost()) {
    if (host) return (await host.inspect(path.basename(file), false)).fingerprint;
    const value = await stat(file);
    return { file, sizeBytes: value.size, allocatedBytes: value.blocks * 512, inode: value.ino, device: value.dev, mtimeMs: value.mtimeMs };
  }
  async function sample(boundary) {
    assert.ok(!report.eventOverflow, 'Event observation capacity');
    const startedAtMs = Date.now();
    const realms = await Promise.all(endpoints.map(async endpoint => ({
      ...await snapshot(endpoint), paths: await endpoint.read(lan => window.__downloadPaths(lan), addresses(endpoint)),
    })));
    const progress = { phase: report.stage, boundary, atMs: startedAtMs,
      realms: realms.map(realm => ({ atMs: realm.atMs, beforeUnload: realm.beforeUnload, memory: realm.memory,
        connection: realm.connection, leases: realm.leases, transfers: realm.transfers.map(transfer => ({ id: transfer.id,
          sentBytes: transfer.sentBytes, receivedBytes: transfer.receivedBytes, writtenBytes: transfer.writtenBytes,
          sendLimitBytes: transfer.sendLimitBytes, maxOutstandingBytes: transfer.maxOutstandingBytes, maxPendingBytes: transfer.maxPendingBytes })) })) };
    const [processes, guestSample] = await Promise.all([sampler.request('sample', { progress }), guestHost?.sample(progress)]);
    if (guestSample) assert.equal(guestSample.sample, processes.sample);
    const disks = [];
    for (const endpoint of endpoints) {
      disks.push(guestSample && endpoint.role === 'guest' ? guestSample.disks : await sampleDownloadDisks(endpoint));
    }
    await ledger.write(JSON.stringify({ phase: report.stage, startedAtMs, finishedAtMs: Date.now(), boundary, realms, disks, guestSample,
      processSample: processes.sample, processComplete: processes.complete, errors: processes.errors, totals: processes.total }) + '\n');
    const resources = report.resources;
    resources.samples++; resources[processes.complete ? 'complete' : 'incomplete']++;
    if (lastSampleAtMs !== null) resources.maxIntervalMs = Math.max(resources.maxIntervalMs, startedAtMs - lastSampleAtMs);
    lastSampleAtMs = startedAtMs;
    realms.forEach((realm, index) => {
      if (realm.memory) resources.peakPageHeapBytes[index] = Math.max(resources.peakPageHeapBytes[index] ?? 0, realm.memory.usedJSHeapSize);
      for (const [key, field] of [['profile', 'peakProfileAllocatedBytes'], ['tmp', 'peakTmpAllocatedBytes'], ['downloads', 'peakDownloadAllocatedBytes']])
        resources[field][index] = Math.max(resources[field][index], disks[index][key]);
      assert.equal(realm.overflow, 0); assert.equal(realm.invalid, 0, JSON.stringify(realm.faults)); assert.equal(realm.unexpectedVersion, 0);
      assert.equal(realm.sourceReads.wholeReads, 0);
      if (realm.budgetBytes != null) assert.ok(realm.budgetBytes <= 128 * 1024 ** 2);
      assert.equal(realm.summary.invalidSamples, 0);
      assert.ok(realm.transfers.every(transfer => transfer.maxCreditBytes <= 32 * 1024 * 1024
        && transfer.maxPendingBytes <= 32 * 1024 * 1024 && transfer.maxOutstandingBytes <= 32 * 1024 * 1024));
    });
    return realms;
  }
  async function until(work, timeoutMs = 30000, intervalMs = 100) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) { const value = await work(); if (value) return value; await sleep(intervalMs); }
    throw new Error('Timeout at ' + report.stage);
  }
  const items = endpoint => endpoint.readDownloads(() => Array.from(document.querySelector('downloads-manager')?.items_ || [])
    .map(item => ({ id: item.id, url: item.url, filePath: item.filePath, state: item.state })));
  const row = (endpoint, id) => endpoint.page.locator('[data-message-id=' + JSON.stringify(id) + ']');
  const snapshots = () => Promise.all(endpoints.map(endpoint => snapshot(endpoint)));
  const pending = value => [value.sourceReads, value.saves.length, value.requests.length, value.transfers.length,
    value.streams, value.iframeCount, value.pickerCalls, value.clicks, value.counters, value.beforeUnload,
    value.summary.frameCounts.sent['file-reject'], value.summary.frameCounts.received['file-reject']];
  async function transfer(file, expected, name) {
    const [sender, receiver] = endpoints;
    stage(name + ':catalog');
    const before = await snapshots(), requestsBefore = receiver.requestCount;
    const sourceBefore = await fingerprint(file);
    assert.ok(sourceBefore.allocatedBytes >= expected.sizeBytes);
    const prior = await items(receiver);
    const count = before[0].catalog.length;
    await sender.page.bringToFront();
    if (sourceHost()) await selectGuestFile(sender, path.basename(file));
    else await sender.page.getByLabel('选择文件', { exact: true }).setInputFiles(file);
    await sender.page.getByRole('button', { name: '发送', exact: true }).click();
    const catalogs = await until(async () => {
      const pair = await snapshots();
      return pair.every(r => r.catalog[count]?.ackAtMs != null) && pair;
    });
    const source = catalogs[0].catalog[count];
    assert.equal(source.type, 'file-source-add');
    assert.equal(source.sizeBytes, expected.sizeBytes);
    assert.equal(source.direction, 'sent');
    assert.equal(catalogs[1].catalog[count].direction, 'received');
    for (const k of ['catalogSequence', 'sourceId', 'sourceGeneration', 'sourceSequence', 'sizeBytes']) {
      assert.equal(source[k], catalogs[1].catalog[count][k]);
    }
    const senderId = 'file-source:' + source.sourceId;
    const receiverId = 'file-receive:' + JSON.stringify([before[0].memberId, source.sourceGeneration, source.sourceId, source.sourceSequence]);
    const ids = [senderId, receiverId], receiveRow = row(receiver, receiverId);
    const noContent = async phase => {
      const pair = await until(async () => {
        const values = await snapshots();
        return values.every((r, i) => r.rows.find(row => row.id === ids[i])?.phase === (i ? phase : 'available')) && values;
      });
      for (const [i, value] of pair.entries()) {
        assert.equal(value.catalog.length, count + 1);
        assert.deepEqual(pending(value), pending(before[i]));
        const ui = value.rows.find(row => row.id === ids[i]);
        assert.equal(ui.transferId, undefined); assert.equal(ui.intentId, undefined);
        assert.equal(i ? ui.memberId : ui.targetId, before[1 - i].memberId);
        if (mode !== 'dist') { assert.equal(value.budgetBytes, 32768); assert.equal(value.activity, 0); assert.equal(value.busySlots, 0); }
      }
      assert.equal(receiver.requestCount, requestsBefore);
      assert.equal(native.downloadEvents.length, count);
      assert.deepEqual(await items(receiver), prior);
      assert.ok(await receiveRow.getByRole('button', { name: '接收文件', exact: true }).isEnabled());
      return pair;
    };
    await noContent('available');
    await receiver.page.bringToFront();
    if (name === 'small') {
      stage('small:decline');
      await receiveRow.getByRole('button', { name: '暂不接收文件', exact: true }).click();
      const declined = await noContent('declined');
      assert.equal(declined[1].declines, 1);
      report.declined = declined;
      check('local-decline-no-content-no-wire-reject-still-selectable');
    }
    const main = !['small', 'followup'].includes(name);
    if (main) await prepareText('during');
    const initial = await sample('before-accept');
    if (main && guestHost) assert.ok(initial.every(r => r.paths[0]?.matchesLan && r.paths[0].path === 'direct'));
    const firstSample = report.resources.samples;
    stage(name + ':transfer');
    const startedAtMs = Date.now();
    await receiveRow.getByRole('button', { name: '接收文件', exact: true }).click();
    if (main) {
      await until(() => receiver.read(n => window.__downloadMeasurement().transfers[n]?.receivedBytes > 0, count), 30000, 10);
      await sendText('during');
      if (background) for (const endpoint of endpoints) await endpoint.downloadsPage.bringToFront();
    }
    let realms;
    while (true) {
      realms = await sample('transferring');
      if (main) {
        if (guestHost) assert.ok(realms.every(r => r.paths[0]?.matchesLan && r.paths[0].path === 'direct'), 'LAN path changed');
        assert.ok(realms.every(r => r.visibility === (background ? 'hidden' : 'visible')));
        if (background && realms.every(r => r.transfers[count].writtenBytes > 0 && r.transfers[count].writtenBytes < sizeBytes))
          report.hiddenDuringPayload = true;
      }
      const phases = realms.map((r, i) => r.rows.find(row => row.id === ids[i])?.phase);
      assert.ok(phases.every(phase => phase && !['failed', 'cancelled', 'rejected', 'unavailable'].includes(phase)), 'Product phases ' + phases);
      if (phases.every(phase => phase === 'delivered')) break;
      assert.ok(Date.now() - startedAtMs < browserBudgetMs, 'Browser experiment budget exceeded');
      if (report.resources.samples % 15 === 0) {
        console.log('LARGE_DOWNLOAD_PROGRESS ' + JSON.stringify({ elapsedMs: Date.now() - startedAtMs,
          receivedBytes: realms[1].transfers[count]?.receivedBytes }));
        await persist();
      }
      // Resource sampling is coarse. Event times are taken inside the browser.
      await sleep(2000);
    }
    if (main && background) {
      assert.equal(report.hiddenDuringPayload, true);
      for (const endpoint of endpoints) await endpoint.page.bringToFront();
    }
    stage(name + ':browser-complete');
    const fresh = item => !prior.some(old => old.id === item.id);
    const download = await until(async () => (await items(receiver)).find(item => fresh(item) && item.state === 2), 60000);
    assert.equal(path.dirname(download.filePath), receiver.downloads);
    assert.equal(new URL(download.url).origin, new URL(base).origin);
    assert.equal(await receiver.read(url => window.__matchesDownload(url), download.url), true);
    const event = await until(() => native.downloadEvents?.find(e => e.role === receiver.role && e.url === download.url));
    const complete = await until(() => native.downloadCompletions?.find(e => e.guid === event.guid && e.state === 'completed'));
    assert.equal((await items(receiver)).filter(fresh).length, 1);
    assert.equal(receiver.requestCount, requestsBefore + 1);
    assert.equal(complete.receivedBytes, expected.sizeBytes);
    stage(name + ':target-sha256');
    const target = targetHost() ?? null;
    const hashStart = performance.now(), targetBefore = await fingerprint(download.filePath, target);
    const remoteCheck = await target?.inspect(path.basename(download.filePath), true);
    const targetHash = remoteCheck?.hash ?? await hashFile(download.filePath);
    assert.deepEqual(targetHash, expected);
    assert.deepEqual(await fingerprint(download.filePath, target), targetBefore);
    const diskCheckMs = remoteCheck?.diskCheckMs ?? performance.now() - hashStart;
    assert.deepEqual(await fingerprint(file), sourceBefore);
    const sourceAfter = await digest(file);
    assert.deepEqual(sourceAfter, expected);
    assert.deepEqual(await fingerprint(file), sourceBefore);
    const final = await until(async () => {
      const values = await snapshots();
      return values.every(r => !r.beforeUnload && !r.activity && (mode === 'dist' || r.budgetBytes === 32768)) && values;
    });
    const request = final[1].requests[count];
    assert.equal(request.direction, 'sent'); assert.equal(request.status, 'offered');
    const transferId = request.transferId;
    assert.equal(new Set(final[1].requests.map(r => r.requestId)).size, count + 1);
    assert.equal(new Set(final[0].transfers.map(t => t.id)).size, count + 1);
    assert.ok(transferId);
    const save = final[1].saves[count];
    assert.equal(save.rowId, receiverId);
    assert.equal(save.sizeBytes, expected.sizeBytes);
    assert.ok(save.maxWriteBytes <= 262144 && save.writes > 0);
    assert.ok(save.closedAtMs <= save.removeAtMs && save.removeAtMs <= save.releaseAtMs);
    const sourceKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'sizeBytes'];
    const requestKeys = [...sourceKeys, 'requestId', 'requestGeneration', 'requestSequence'];
    for (const k of sourceKeys) assert.equal(request[k], source[k]);
    for (const [index, value] of final.entries()) {
      assert.equal(value.requests.length, count + 1);
      assert.equal(value.transfers.length, count + 1);
      const stats = value.transfers[count];
      assert.equal(stats.id, transferId);
      assert.equal(stats.channelId, value.catalog[count].channelId);
      assert.equal(value.requests[count].channelId, stats.channelId);
      assert.equal(value.requests[count].direction, index ? 'sent' : 'received');
      for (const k of requestKeys) {
        assert.equal(value.requests[count][k], request[k], k);
        assert.equal(stats[k], request[k], k);
      }
      const forward = index ? 'received' : 'sent', back = index ? 'sent' : 'received';
      assert.equal(stats[forward + 'Bytes'], expected.sizeBytes);
      assert.equal(stats[forward + 'Frames'], Math.ceil(expected.sizeBytes / stats.chunkBytes));
      assert.equal(stats[back + 'Bytes'], 0);
      const sent = stats.controls[forward], received = stats.controls[back];
      for (const type of ['file-offer', 'file-end']) assert.equal(sent[type].count, 1);
      for (const type of ['file-accept', 'file-delivered']) assert.equal(received[type].count, 1);
      for (const slot of [sent['file-end'], received['file-delivered']]) {
        assert.equal(slot.last.sizeBytes, expected.sizeBytes); assert.equal(slot.last.sha256, expected.sha256);
      }
      assert.equal(stats.writtenBytes, expected.sizeBytes);
      assert.equal(received['file-ack'].last.writtenBytes, expected.sizeBytes);
      const ui = value.rows.find(row => row.id === ids[index]);
      assert.equal(ui.transferId, transferId);
      assert.equal(ui.status, index ? '已交给浏览器' : '已交给对方浏览器');
      assert.equal(ui.statusHidden, false); assert.equal(value.pickerCalls, 0);
      assert.equal(value.sourceReads.wholeReads, 0);
      assert.equal(value.sourceReads.bytes - initial[index].sourceReads.bytes, index ? 0 : expected.sizeBytes);
      if (mode !== 'dist') {
        assert.equal(ui.sourceId, source.sourceId);
        assert.equal(value.counters.integrity, count + 1); assert.equal(value.counters.sinks, index ? count + 1 : 0);
        if (index) {
          assert.ok(save.intentId && save.intentAtMs >= save.clickAtMs && save.intentAtMs <= request.atMs);
          assert.equal(ui.intentId, save.intentId);
          assert.equal(new Set(value.saves.map(s => s.intentId)).size, count + 1);
          for (const k of requestKeys.filter(k => k !== 'sizeBytes')) assert.equal(ui[k], request[k]);
        }
      }
      if (mode === 'full') {
        if (index) {
          assert.equal(stats.queue.enqueuedBytes, expected.sizeBytes);
          assert.equal(stats.queue.bytes, 0); assert.ok(stats.queue.peakBytes <= 32 * 1024 ** 2);
          stats.queue.averageWaitMs = stats.queue.byteMs / expected.sizeBytes;
        }
        for (const k of index ? ['sinkWrite', 'receiveHash'] : ['read', 'encode', 'sourceHash']) {
          assert.equal(stats.costs[k].bytes, expected.sizeBytes, k);
        }
        assert.ok(value.peakBudgetBytes > 32768 && value.peakBudgetBytes <= 128 * 1024 ** 2);
      }
    }
    assert.equal(final[1].clicks, before[1].clicks + 1);
    assert.equal(final[1].trustedClicks, final[1].clicks); assert.equal(final[1].activeClicks, final[1].clicks);
    const timing = receiverTiming(expected.sizeBytes, save, final[1].transfers[count], request, mode);
    if (main) for (const [i, realm] of final.entries()) {
      const stats = realm.transfers[count], direction = i ? 'received' : 'sent';
      const message = realm.text[0].messages.find(m => m.direction === 'sent');
      assert.ok(message.atMs >= stats[direction + 'FirstAtMs'] && message.atMs <= stats[direction + 'LastAtMs'], 'Concurrent text inside payload');
    }
    const value = { name, expected, firstSample, lastSample: report.resources.samples, sourceBefore, sourceAfter, transferId, senderId, receiverId, timing,
      browser: { id: download.id, state: download.state, nativeState: complete.state, observedAtMs: complete.observedAtMs,
        elapsedFromBeginMs: complete.observedAtMs - event.observedAtMs }, diskCheckMs,
      target: { ...targetBefore, ...targetHash }, endpoints: final };
    (report.transfers ??= []).push(value); await persist();
    check(name + '-actual-product-download-independent-sha256'); return value;
  }
  const input = endpoint => endpoint.page.getByLabel('输入消息', { exact: true });
  const prepareText = label => Promise.all(endpoints.map((endpoint, index) => input(endpoint).fill('measure-' + label + '-' + index)));
  async function sendText(label) {
    await Promise.all(endpoints.map(endpoint => input(endpoint).press('Enter')));
    const sequence = label === 'during' ? 1 : 2;
    for (const [index, endpoint] of endpoints.entries()) {
      const peer = endpoints[1 - index];
      const messageId = await until(() => endpoint.read(({ text, peerId }) => {
        const row = [...document.querySelectorAll('[data-message-id]')].find(row => row.textContent.includes(text));
        const target = row?.querySelector('[data-receipt-target]');
        return target?.dataset.memberId === peerId && target.querySelector('[data-receipt-ack]')?.dataset.receiptAck === 'confirmed'
          && row.dataset.messageId;
      }, { text: 'measure-' + label + '-' + index, peerId: peer.memberId }));
      assert.ok(messageId.startsWith(endpoint.memberId + ':') && messageId.endsWith(':' + sequence));
      await row(peer, messageId).getByText('measure-' + label + '-' + index, { exact: true }).waitFor();
      const values = await snapshots();
      const sent = values[index].text[0], received = values[1 - index].text[0];
      assert.ok(sent.ledger.valid && !sent.ledger.pending && sent.ledger.counts.acknowledged === sequence);
      assert.ok(received.messages.some(m => m.sequence === sequence && m.direction === 'received' && m.ackAtMs != null));
    }
    check('bidirectional-text-and-ack-' + label);
  }
  await mkdir(data, { recursive: true });
  try {
    const space = await statfs(out);
    report.diskPreflight = { availableBytes: space.bavail * space.bsize, requiredBytes };
    assert.ok(report.diskPreflight.availableBytes > report.diskPreflight.requiredBytes);
    stage('source-generation');
    if (guestSocket) {
      guestHost = await connectDownloadGuest(guestSocket, base, sizeBytes, direction === 'reverse');
      assert.ok(guestHost.lanAddresses.includes(guestAddress));
      guestAddresses = [...new Set([guestAddress, ...guestHost.lanAddresses])];
    }
    const source = await fixture('source.bin', sizeBytes, 83);
    const sourceBefore = await fingerprint(source); assert.ok(sourceBefore.allocatedBytes >= sizeBytes, 'Non-sparse source required');
    stage('source-sha256'); const expected = await digest(source);
    assert.deepEqual(expected, { sizeBytes, sha256: fileOracle(sizeBytes, 83) });
    report.source = { before: sourceBefore, ...expected, oracle: 'bounded deterministic 256KiB generation, seed83', seed: 83 };
    await persist();
    const compiled = await build({ stdin: { contents: "import { observeFileDownloadMeasurement } from './scripts/verify/transfer-file-download-measurement.mjs'; observeFileDownloadMeasurement({ mode: " + JSON.stringify(mode) + " });", resolveDir: process.cwd(), loader: 'js' },
      bundle: true, write: false, platform: 'browser', format: 'iife' });
    report.observerSha256 = sha(compiled.outputFiles[0].text);
    const anchors = [];
    const script = mode === 'dist' ? null : await buildObservedFileProduct(report, false, {
      slots: true, measure: (file, source) => observeDownloadStages(file, source, anchors),
    });
    if (script) assert.equal(anchors.length, 18);
    report.anchors = anchors.sort();
    report.entry = script ? 'observed product, same script in minimal/full' : 'unchanged dist';
    report.workerSha256 = (await hashFile('dist/transfer/download/worker.js')).sha256;
    const displaySession = startTestDisplay();
    displayOwner = displaySession.child; displayExit = displaySession.exited;
    report.isolation = await displaySession.ready;
    stage('browser-start');
    for (const role of ['creator', 'guest']) {
      let owned = role === 'guest' && guestHost;
      if (!owned) {
        const profile = await mkdtemp('/tmp/rs-p-' + process.pid + '-' + role + '-');
        // Chrome ProcessSingleton needs a short Unix socket path under TMPDIR.
        const tmpDirectory = await mkdtemp('/tmp/rs-dl-' + process.pid + '-' + role + '-');
        const downloads = path.join(data, role + '-downloads');
        owned = { profile, tmpDirectory, downloads, host: hostname(),
          ...await launchProductDownloadChrome({ profile, downloads, tmpDirectory, display: report.isolation.display, background, lan: !!guestSocket }) };
      }
      const { profile, tmpDirectory, downloads } = owned;
      const endpoint = { ...owned, role, requestCount: 0 }; endpoints.push(endpoint);
      // Only these disposable profiles have fake devices. Grant the loopback
      // origin access to enumerate non-default interfaces. No capture request.
      if (guestHost) await endpoint.context.grantPermissions(['microphone'], { origin: base });
      if (script) await endpoint.context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js',
        route => route.fulfill({ contentType: 'text/javascript', body: script }));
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
        host: owned.host, node: owned.node ?? process.version, availableBytes: owned.availableBytes ?? report.diskPreflight.availableBytes,
        identity: owned.identity ?? await processIdentity(owned.chromePid, 'browser'), debuggingPort: owned.debuggingPort, browserVersion: owned.browser.version(),
        authorization: { issuedAtMs, expiryAtMs: claims.exp * 1000, browserBudgetMs, lifetimeSeconds, productLeaseMs: 3600000 } });
      endpoint.page = await endpoint.context.newPage(); endpoint.page.setDefaultTimeout(30000);
      endpoint.page.on('pageerror', error => { if (report.pageErrors.length === 16) report.eventOverflow = true; else report.pageErrors.push(error.name); });
      endpoint.read = await createReadOnlyProductEvaluator(endpoint.context, endpoint.page);
      await observeNativeProductDownloads(endpoint.page, native, { role });
      await endpoint.page.addInitScript({ content: compiled.outputFiles[0].text });
      const entryResponse = endpoint.page.waitForResponse(response =>
        new URL(response.url()).pathname.startsWith('/_astro/transfer.astro_astro_type_script_index_0_lang.'));
      await endpoint.page.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': token });
      const html = await endpoint.page.goto(base + '/transfer/', { waitUntil: 'domcontentloaded' });
      const entry = await entryResponse;
      const resources = { htmlSha256: sha(await html.body()), scriptSha256: sha(await entry.body()), entry: new URL(entry.url()).pathname };
      report.endpoints.at(-1).resources = resources;
      assert.equal(resources.htmlSha256, (await hashFile('dist/transfer/index.html')).sha256);
      assert.equal(resources.scriptSha256, script ? sha(script) : (await hashFile('dist' + resources.entry)).sha256);
      await endpoint.page.waitForSelector('#transfer-app[data-controller-ready=true]');
      endpoint.downloadsPage = await endpoint.context.newPage(); await endpoint.downloadsPage.goto('chrome://downloads/');
      endpoint.readDownloads = await createReadOnlyProductEvaluator(endpoint.context, endpoint.downloadsPage);
    }
    stage('join'); const [creator, guest] = endpoints;
    await creator.page.bringToFront(); await creator.page.getByRole('button', { name: '创建房间', exact: true }).click();
    await creator.page.waitForSelector('#transfer-app[data-screen=chat]');
    const code = await readTransferRoomCode(creator.page);
    await guest.page.bringToFront(); await guest.page.getByLabel('房间码', { exact: true }).fill(code);
    for (const endpoint of endpoints) await until(() => endpoint.read(() => {
      const value = window.__downloadMeasurement();
      return value.connection === 'connected' && value.hello.received === 1 && value.channels[0]?.state === 'open';
    }));
    if (direction === 'reverse') endpoints.reverse();
    const [sender, receiver] = endpoints;
    report.roles = { sender: sender.role, receiver: receiver.role };
    sampler = await startTransferProcessSampler(path.join(out, 'process-samples'), [await processIdentity(process.pid, 'Node-driver'),
      ...await Promise.all(endpoints.filter(e => e.host === hostname()).map(endpoint => processIdentity(endpoint.chromePid, 'browser')))]);
    ledger = await open(path.join(out, 'resource-samples.jsonl'), 'wx');
    const ready = report.ready = await sample('ready');
    for (const [i, value] of ready.entries()) {
      assert.ok(value.memberId); endpoints[i].memberId = value.memberId;
      assert.deepEqual(value.hello, { sent: 1, received: 1 });
      assert.equal(value.channels.length, 1); assert.equal(value.text.length, 1);
      assert.equal(value.channels[0].sides.sent.generation, ready[1 - i].channels[0].sides.received.generation);
      assert.equal(value.leases.joined, 1);
      assert.equal(value.sourceReads.count + value.clicks + value.streams + value.iframeCount + value.transfers.length
        + value.requests.length + value.catalog.length + value.saves.length + value.counters.sinks + value.counters.integrity, 0);
      assert.equal(value.beforeUnload, 0); assert.equal(value.pickerCalls, 0);
    }
    assert.notEqual(sender.memberId, receiver.memberId);
    const small = await fixture('small.bin', 3, 7);
    await transfer(small, await digest(small), 'small');
    const worker = receiver.context.serviceWorkers().find(w => new URL(w.url()).pathname === '/transfer/download/worker.js');
    assert.ok(worker);
    report.worker = await worker.evaluate(async () => {
      const response = await fetch(location.href);
      const hash = await crypto.subtle.digest('SHA-256', await response.arrayBuffer());
      return { path: location.pathname, state: registration.active?.state, scriptResponseSha256: new Uint8Array(hash).toHex() };
    });
    assert.equal(report.worker.state, 'activated');
    assert.equal(report.worker.scriptResponseSha256, report.workerSha256);
    if (guestHost) {
      // ICE can still be switching after the three-byte transfer. Keep every
      // preflight sample, and never include the route search in payload time.
      stage('verify-lan');
      await until(async () => (await sample('verify-lan')).every(realm =>
        realm.paths[0]?.matchesLan && realm.paths[0].path === 'direct' && realm.paths[0].state === 'succeeded'), 15000, 1000);
    }
    await transfer(source, expected, smoke ? 'smoke' : 'large');
    assert.deepEqual(await fingerprint(source), sourceBefore);
    stage('source-post-sha256'); report.source.afterHash = report.transfers[1].sourceAfter;
    report.source.after = await fingerprint(source); assert.deepEqual(report.source.after, sourceBefore);
    await prepareText('after'); await sendText('after');
    const followup = await fixture('followup.bin', 262145, 29);
    await transfer(followup, await digest(followup), 'followup');
    await sample('completed-and-reused');
    assert.equal(native.downloadEvents.length, 3); assert.equal(native.downloadCompletions.length, 3);
    assert.equal(sender.requestCount, 0); assert.deepEqual(await items(sender), []);
    report.final = await Promise.all(endpoints.map(endpoint => snapshot(endpoint, true)));
    for (const value of report.final) {
      assert.equal(value.beforeUnload, 0); assert.equal(value.pickerCalls, 0); assert.ok(value.iframeCount <= 6);
      assert.deepEqual(value.failures, []); assert.doesNotMatch(value.composeNotice || '', /清理失败/);
      assert.ok(value.sourceReads.maxBytes <= 1024 * 1024);
    }
    assert.deepEqual(report.pageErrors, []);
    stage('leave');
    await sender.page.bringToFront();
    report.capture = await captureProductViewport({ page: sender.page, evaluate: sender.read, path: path.join(out, 'delivered.png') });
    report.leave = [];
    for (const endpoint of endpoints) {
      await endpoint.page.bringToFront(); report.leave.push(await exitTransferRoom(endpoint.page));
    }
    for (const endpoint of endpoints) await until(() => endpoint.read(() =>
      window.__downloadMeasurement().channels.every(channel => channel.state === 'closed')));
    stage('left-room');
    report.afterLeave = await sample('left-room');
    for (const value of report.afterLeave) {
      assert.equal(value.beforeUnload, 0); assert.deepEqual(value.failures, []);
      if (mode !== 'dist') assert.equal(value.budgetBytes, 0);
      assert.ok(value.iframeCount <= 1);
      if (mode !== 'dist') assert.equal(value.busySlots, 0);
      assert.ok(value.text.every(t => t.ledger.complete && t.ledger.counts.acknowledged === 2));
      assert.doesNotMatch(value.composeNotice || '', /清理失败/); assert.ok(value.rows.every(row => !row.cleanupFailure));
    }
    assert.deepEqual(report.pageErrors, []);
    check('bounded-resources-clean-activity-and-closed-rtc');
    if (control) {
      stage('separate-ordered-channel');
      const { measureOrderedChannel } = await import('./transfer-download-control.mjs');
      const lan = guestHost && endpoints.map(addresses);
      report.controls = [];
      for (const high of guestHost ? [512] : [512, 2048]) {
        const result = await measureOrderedChannel(endpoints, guestHost ? 128_000_000 : 1_000_000_000, high * 1024, lan);
        report.controls.push(result);
        console.log('ORDERED_CHANNEL_MBPS', result.MBps);
        await persist();
      }
    }
    report.passed = true;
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
      if (guestHost && !endpoints.some(e => e.role === 'guest')) {
        try { report.cleanup.push({ role: 'guest', ...await guestHost.close() }); }
        catch (error) { report.cleanupErrors.push('guest:' + error.message); }
      }
      if (ledger) await ledger.close().catch(error => report.cleanupErrors.push('ledger:' + error.message));
      for (const endpoint of endpoints) {
        report.requestCounts[endpoint.role] = endpoint.requestCount;
        try {
          const { chromeLog, ...cleanup } = await endpoint.close();
          report.cleanup.push({ role: endpoint.role, ...cleanup });
          if (endpoint.host !== hostname() && (!cleanup.sampler?.transportComplete || cleanup.sampler.receipt.samples !== report.resources.samples
            || cleanup.displayExit.code !== 0)) report.cleanupErrors.push('guest-sampler-or-display');
          if (cleanup.chromeExit.code !== 0 || !cleanup.profileRemoved) report.cleanupErrors.push('browser-exit-' + endpoint.role);
        }
        catch (error) { report.cleanupErrors.push(error.message); }
      }
    } finally {
      displayOwner?.stdin.end();
      if (displayExit) report.displayExit = await bounded(displayExit).catch(error => ({ error: error.message }));
      if (report.cleanupErrors.length || (report.displayExit && report.displayExit.code !== 0)) report.passed = false;
      // Keep owned source/download/tmp data for independent review and recoverable
      // trash. The caller records fingerprints and moves only this exact root.
      report.retainedData = { root: data, entries: await readdir(data), tmpRoots: endpoints.filter(e => e.host === hostname()).map(e => e.tmpDirectory), guestData: guestHost?.data,
        disposition: 'retained-for-hash-evidence-and-recoverable-trash' };
      report.finishedAt = new Date().toISOString(); await persist();
    }
  }
  if (!report.passed) throw new Error('Large product download cleanup failed');
  return report;
}
