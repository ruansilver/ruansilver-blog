import { readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { processIdentity, startTransferProcessSampler } from './transfer-process-sampler-client.mjs';
import { bounded, hashFile, writeFixture, fileOracle, observeProduct, launchProductDownloadChrome } from './transfer-file-product-download-browser.mjs';

// Actual product pages, native File/RTC/SW sinks and Chrome downloads. Recovery
// rejects one target-page native writer call, then immediately restores it.
export async function verifyFileProductDownloadDesktop({ base, signed, out: run }) {
  const out = path.join(run, 'file-product-download-desktop');
  const report = { startedAt: new Date().toISOString(), checks: [], scenes: [], endpoints: [], cleanup: [], pageErrors: [],
    scope: 'Local signed Pages/DO, native RTC/SW; three external Chrome default contexts in separate profiles. Native download preferences, no interception/saveAs/replacement sink. Recovery injects one writer QuotaExceededError, not a physical disk failure. Background throttling disabled; not a default-background or Android test.' };
  const endpoints = []; let scene, sampler;
  const stage = name => { report.stage = name; console.log('DESKTOP_DOWNLOAD_STAGE ' + name); };
  const check = (name, detail = {}) => { report.checks.push({ name, passed: true, ...detail }); console.log('PASS ' + name); };
  async function until(work, timeoutMs = 30000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) { const value = await work(); if (value) return value; await sleep(50); }
    throw new Error('Timeout at ' + report.stage);
  }
  const row = (page, id) => page.locator('[data-message-id="' + id + '"]');
  async function phase(page, id, phases, timeout = 45000) {
    await page.waitForFunction(({ id, phases }) => phases.includes(document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase),
      { id, phases }, { polling: 100, timeout });
  }
  async function snapshot(page) {
    return page.evaluate(() => ({ url: location.href, atMs: Date.now(), frames: window.__downloadProbe?.frames,
      transfers: window.__downloadProbe?.transfers, binaryBytes: window.__downloadProbe?.binaryBytes, downloads: window.__downloadProbe?.downloads,
      failures: window.__downloadProbe?.failures, composeNotice: document.querySelector('[data-compose-notice]')?.textContent,
      clicks: window.__downloadProbe?.clicks, pickerCalls: window.__downloadProbe?.pickerCalls,
      beforeUnload: window.__downloadProbe?.beforeUnload.size, channels: window.__downloadProbe?.channels.map(channel => ({ label: channel.label, state: channel.readyState })), iframes: document.querySelectorAll('[data-transfer-download]').length,
      rows: [...document.querySelectorAll('[data-file-phase]')].map(row => ({ id: row.dataset.messageId, phase: row.dataset.filePhase, time: row.querySelector('time')?.dateTime,
        memberId: row.dataset.memberId, transferId: row.dataset.transferId, text: row.innerText,
        receivers: [...row.querySelectorAll('[data-receiver-id]')].map(item => ({ memberId: item.dataset.receiverId,
          transferId: item.dataset.transferId, text: item.innerText, percent: item.querySelector('progress')?.value })) })),
      memory: performance.memory ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize } : null }));
  }
  async function resourceSample(label, pages) {
    const realms = await Promise.all(pages.filter(page => !page.isClosed()).map(snapshot));
    const value = await sampler.request('sample', { progress: { phase: label, boundary: label, atMs: Date.now(), realms: realms.map(realm => ({
      binaryBytes: realm.binaryBytes, beforeUnload: realm.beforeUnload, iframes: realm.iframes, memory: realm.memory,
    })) } });
    scene?.samples.push({ label, atMs: Date.now(), ...value });
  }
  async function items(endpoint) {
    return endpoint.downloadsPage.evaluate(() => Array.from(document.querySelector('downloads-manager')?.items_ || [])
      .map(item => ({ id: item.id, fileName: item.fileName, state: item.state, receivedBytes: item.receivedBytes,
        totalBytes: item.totalBytes, percent: item.percent, lastReason: item.lastReason, filePath: item.filePath, url: item.url, isPaused: item.isPaused })));
  }
  async function cleanActivity(pages) {
    for (const page of pages.filter(page => !page.isClosed())) {
      await page.waitForFunction(() => window.__downloadProbe?.beforeUnload.size === 0, null, { polling: 100, timeout: 30000 });
      const value = await snapshot(page);
      assert.doesNotMatch([value.composeNotice, ...value.rows.map(row => row.text)].join('\n'), /清理失败/);
      const cleanupStages = ['file-cleanup', 'receive-cleanup', 'dispatch-dispose', 'rtc-dispose', 'member-remove',
        'source-close', 'source-cancel', 'receive-cancel', 'receive-reject'];
      assert.deepEqual(value.failures.filter(failure => cleanupStages.includes(failure.stage)), []);
      assert.ok(value.iframes <= 6); assert.equal(value.pickerCalls, 0);
      assert.ok(value.frames.every(frame => frame.version === 4));
      assert.ok(value.clicks.every(click => click.trusted && click.active));
    }
  }
  async function openRoom(count, name) {
    stage(name + ':join');
    scene = { name, startedAt: new Date().toISOString(), endpoints: [], samples: [] }; report.scenes.push(scene);
    const pages = [];
    for (const endpoint of endpoints.slice(0, count)) {
      const page = await endpoint.context.newPage(); pages.push(page);
      page.setDefaultTimeout(30000); page.on('pageerror', error => report.pageErrors.push({ name, error: error.name }));
      page.on('dialog', async dialog => { scene.dialogs ??= []; scene.dialogs.push({ type: dialog.type(), message: dialog.message() }); await dialog.accept(); });
      await page.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': await signed({ sub: 'desktop-' + name + '-' + endpoint.role }) });
      await page.goto(base + '/transfer/', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    }
    const [source, ...receivers] = pages;
    await source.bringToFront(); await source.getByRole('button', { name: '创建房间', exact: true }).click();
    await source.waitForSelector('#transfer-app[data-screen=chat]');
    const code = await readTransferRoomCode(source); scene.roomCode = code;
    for (const page of receivers) {
      await page.bringToFront(); await page.getByLabel('房间码', { exact: true }).fill(code);
    }
    for (const page of pages) await page.waitForFunction(count => document.querySelector('#transfer-app')?.dataset.connection === 'connected'
      && window.__downloadProbe.channels.filter(channel => channel.label === 'transfer-file-v1' && channel.readyState === 'open').length === count - 1
      && window.__downloadProbe.frames.filter(frame => frame.type === 'file-hello' && frame.direction === 'received').length === count - 1,
    count, { polling: 100 });
    return pages;
  }
  async function closeRoom(pages) {
    scene.endpoints = await Promise.all(pages.map(page => page.isClosed() ? { closed: true } : snapshot(page)));
    scene.downloads = [];
    for (const endpoint of endpoints) scene.downloads.push({ role: endpoint.role, items: await items(endpoint), files: await readdir(endpoint.downloads) });
    for (const page of pages) if (!page.isClosed()) await page.close();
    scene.finishedAt = new Date().toISOString();
    await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  async function offer(source, receivers, files) {
    await source.bringToFront(); const before = await source.locator('[data-direction=send]').count();
    await source.getByLabel('选择文件', { exact: true }).setInputFiles(files);
    await source.getByRole('button', { name: '发送', exact: true }).click();
    const ids = [];
    for (let index = 0; index < files.length; index++) {
      const sourceId = await source.locator('[data-direction=send]').nth(before + index).getAttribute('data-message-id');
      const targets = [];
      for (const receiver of receivers) {
        const offered = receiver.locator('[data-direction=receive][data-file-phase=offered]').nth(index);
        await offered.waitFor(); targets.push({ id: await offered.getAttribute('data-message-id'), transferId: await offered.getAttribute('data-transfer-id') });
      }
      ids.push({ sourceId, targets });
    }
    return ids;
  }
  async function accept(page, id) {
    const endpoint = endpoints.find(endpoint => endpoint.context === page.context());
    const virtual = () => endpoint.requests.filter(request => !request.url.endsWith('/worker.js')).length;
    const before = virtual();
    await page.bringToFront(); await row(page, id).getByRole('button', { name: '接收文件', exact: true }).click();
    await until(() => virtual() === before + 1);
    assert.equal(virtual(), before + 1);
    const value = await snapshot(page); assert.ok(value.clicks.at(-1).trusted && value.clicks.at(-1).active);
  }
  // The virtual URL token differs from transferId, so identify downloads by a
  // captured pre-action item set and the browser's actual final path.
  async function completedSince(endpoint, beforeIds, expected, token) {
    const download = await until(async () => (await items(endpoint)).find(item => !beforeIds.includes(item.id) && item.state === 2
      && (!token || item.url === base + '/transfer/download/' + token)), 60000);
    assert.equal(path.dirname(download.filePath), endpoint.downloads);
    const actual = await hashFile(download.filePath); assert.deepEqual(actual, expected); return { download, actual };
  }
  async function completedRegistration(endpoint, beforeItems, messages, expected) {
    const registrations = messages.filter(message => message.type === 'register');
    assert.equal(registrations.length, 1);
    const [{ token, sizeBytes }] = registrations;
    assert.equal(sizeBytes, expected.sizeBytes);
    const saved = await completedSince(endpoint, beforeItems.map(item => item.id), expected, token);
    assert.equal(endpoint.requests.filter(request => request.url === saved.download.url).length, 1);
    return { ...saved, token };
  }
  async function redownload(pages, sourceId, target, expected, firstSaved) {
    const [source, receiver, bystander] = pages, endpoint = endpoints[1], bystanderEndpoint = endpoints[2];
    stage('mesh:first-to-redownload');
    const incoming = row(receiver, target.id);
    const [sourceBefore, before, bystanderBefore] = await Promise.all(pages.map(snapshot));
    const beforeItems = await items(endpoint), bystanderItems = await items(bystanderEndpoint);
    const bystanderRequests = [...bystanderEndpoint.requests];
    const firstOffer = before.frames.find(frame => frame.type === 'file-offer' && frame.direction === 'received'
      && frame.transferId === target.transferId);
    assert.ok(firstOffer);
    for (const field of ['requestId', 'requestGeneration', 'requestSequence']) assert.equal(firstOffer[field], null);
    const hello = before.frames.find(frame => frame.type === 'file-hello' && frame.direction === 'sent' && frame.channelId === firstOffer.channelId);
    assert.ok(hello);
    await incoming.evaluate(element => { window.__downloadProbe.redownloadRow = { element, time: element.querySelector('time')?.dateTime }; });
    await receiver.bringToFront(); await incoming.getByRole('button', { name: '再次下载文件', exact: true }).click();
    await receiver.waitForFunction(({ id, previous }) => {
      const element = document.querySelector('[data-message-id="' + id + '"]');
      return element?.dataset.filePhase === 'delivered' && element.dataset.transferId !== previous;
    }, { id: target.id, previous: firstOffer.transferId }, { polling: 100, timeout: 45000 });
    const transferId = await incoming.getAttribute('data-transfer-id');
    await source.waitForFunction(id => window.__downloadProbe.frames.some(frame => frame.type === 'file-delivered'
      && frame.direction === 'received' && frame.transferId === id), transferId, { polling: 100 });
    await phase(source, sourceId, ['delivered']); await cleanActivity(pages);
    const [sourceAfter, after, bystanderAfter] = await Promise.all(pages.map(snapshot));
    const offer = after.frames.find(frame => frame.type === 'file-offer' && frame.direction === 'received' && frame.transferId === transferId);
    const request = after.frames.find(frame => frame.type === 'file-source-request' && frame.direction === 'sent' && frame.requestId === offer?.requestId);
    assert.ok(offer && request);
    for (const field of ['sourceId', 'sourceGeneration', 'sourceSlot', 'sourceRevision', 'name', 'sizeBytes', 'mediaType']) assert.equal(offer[field], firstOffer[field]);
    for (const field of ['sourceId', 'requestId', 'requestGeneration', 'requestSequence']) assert.equal(offer[field], request[field]);
    assert.equal(offer.channelId, firstOffer.channelId); assert.equal(request.channelId, firstOffer.channelId);
    assert.equal(request.requestGeneration, hello.generation); assert.equal(typeof request.requestId, 'string');
    assert.ok(Number.isSafeInteger(request.requestSequence) && request.requestSequence > 0);
    const { action, trusted, active } = after.clicks.at(-1);
    assert.deepEqual({ action, trusted, active }, { action: 'redownload-file', trusted: true, active: true });
    assert.equal(after.binaryBytes - before.binaryBytes, expected.sizeBytes);
    assert.equal(after.transfers[transferId].receivedBytes, expected.sizeBytes);
    const sourceChannel = sourceBefore.frames.find(frame => frame.type === 'file-offer' && frame.direction === 'sent'
      && frame.transferId === firstOffer.transferId).channelId;
    assert.ok(sourceAfter.frames.some(frame => frame.type === 'file-source-request' && frame.direction === 'received'
      && frame.channelId === sourceChannel && frame.requestId === request.requestId && frame.trusted));
    assert.equal(sourceAfter.transfers[transferId].sentBytes, expected.sizeBytes);
    const stableRow = await incoming.evaluate(element => element === window.__downloadProbe.redownloadRow.element
      && element.querySelector('time')?.dateTime === window.__downloadProbe.redownloadRow.time);
    assert.equal(stableRow, true);
    const messages = after.downloads.slice(before.downloads.length);
    const saved = await completedRegistration(endpoint, beforeItems, messages, expected);
    assert.deepEqual(messages.map(({ type, token }) => ({ type, token })),
      [{ type: 'register', token: saved.token }, { type: 'remove', token: saved.token }]);
    assert.notEqual(saved.token, firstSaved.token);
    assert.notEqual(saved.download.id, firstSaved.download.id);
    assert.notEqual(saved.download.filePath, firstSaved.download.filePath);
    for (const field of ['frames', 'transfers', 'binaryBytes', 'downloads', 'rows']) assert.deepEqual(bystanderAfter[field], bystanderBefore[field]);
    assert.deepEqual(bystanderEndpoint.requests, bystanderRequests);
    assert.deepEqual(await items(bystanderEndpoint), bystanderItems);
    assert.equal(await bystander.evaluate(() => window.__downloadProbe.beforeUnload.size), 0);
    scene.redownload = { messageId: target.id, firstOffer, firstToken: firstSaved.token, firstChromeId: firstSaved.download.id,
      request, offer, saved, stableRow, bystanderUnchanged: true };
    check('mesh-first-to-redownload-new-tuple-native-sha256-bystander-unchanged', scene.redownload);
  }
  async function receiveRetry(pages, sourceId, target, expected, name) {
    const [source, bystander, receiver] = pages, endpoint = endpoints[2], incoming = row(receiver, target.id);
    stage(name + ':receive-write-failure');
    await cleanActivity(pages);
    const before = await Promise.all(pages.map(snapshot)), bystanderItems = await items(endpoints[1]);
    const bystanderRequests = [...endpoints[1].requests], beforeItems = await items(endpoint);
    const original = before[2].frames.find(frame => frame.type === 'file-offer' && frame.direction === 'received'
      && frame.transferId === before[2].rows.find(row => row.id === target.id).transferId);
    assert.ok(original); assert.equal(sourceId, 'file-source:' + original.sourceId);
    const hello = before[2].frames.find(frame => frame.type === 'file-hello' && frame.direction === 'sent' && frame.channelId === original.channelId);
    const sourceChannelId = before[0].frames.find(frame => frame.type === 'file-offer' && frame.direction === 'sent' && frame.transferId === original.transferId).channelId;
    const targetMemberId = before[0].rows.find(row => row.id === sourceId).receivers.find(member => member.transferId === original.transferId).memberId;
    for (const page of pages) await page.evaluate(() => {
      window.__downloadProbe.meshRecoveryRows = [...document.querySelectorAll('[data-file-phase]')].map(element => ({
        element, id: element.dataset.messageId, time: element.querySelector('time')?.dateTime,
      }));
    });
    await receiver.evaluate(() => {
      const prototype = WritableStreamDefaultWriter.prototype, write = prototype.write;
      const probe = window.__downloadProbe;
      probe.meshWriteFault = { refusals: 0, restored: false };
      prototype.write = function(chunk) {
        if (chunk instanceof Uint8Array && chunk.byteLength > 0) {
          prototype.write = write;
          probe.meshWriteFault = { refusals: 1, restored: prototype.write === write, sizeBytes: chunk.byteLength };
          return Promise.reject(new DOMException('Injected one-shot mesh receiver write failure', 'QuotaExceededError'));
        }
        return Reflect.apply(write, this, [chunk]);
      };
    });
    await receiver.bringToFront(); await incoming.getByRole('button', { name: '再次下载文件', exact: true }).click();
    await phase(receiver, target.id, ['failed']); await phase(source, sourceId, ['failed']);
    for (const item of [incoming, row(source, sourceId)]) {
      const retry = item.getByRole('button', { name: '重试文件', exact: true });
      await retry.waitFor(); await until(() => retry.isEnabled());
    }
    await cleanActivity(pages);
    const failed = await snapshot(receiver), failedSource = await snapshot(source);
    const fault = await receiver.evaluate(() => window.__downloadProbe.meshWriteFault);
    assert.equal(fault.refusals, 1); assert.equal(fault.restored, true);
    assert.ok(failed.failures.slice(before[2].failures.length).some(error => error.stage === 'receive-write' && error.name === 'QuotaExceededError'));
    assert.equal(await incoming.locator('[data-file-hint]').textContent(), '可用空间或存储配额不足，请检查保存位置后重试');
    function attempt(value, previous, action) {
      const transferId = value.rows.find(row => row.id === target.id).transferId;
      const offer = value.frames.find(frame => frame.type === 'file-offer' && frame.direction === 'received' && frame.transferId === transferId);
      const request = value.frames.find(frame => frame.type === 'file-source-request' && frame.direction === 'sent' && frame.requestId === offer?.requestId);
      assert.ok(offer && request); assert.notEqual(transferId, previous.transferId);
      assert.equal(offer.channelId, original.channelId); assert.equal(request.channelId, original.channelId);
      for (const field of ['sourceId', 'sourceGeneration', 'sourceSlot', 'sourceRevision', 'name', 'sizeBytes', 'mediaType']) assert.equal(offer[field], original[field]);
      for (const field of ['sourceId', 'requestId', 'requestGeneration', 'requestSequence']) assert.equal(offer[field], request[field]);
      assert.equal(request.requestGeneration, hello.generation); assert.notEqual(request.requestId, previous.requestId);
      if (previous.requestId != null) assert.ok(request.requestSequence > previous.requestSequence);
      assert.deepEqual({ action: value.clicks.at(-1).action, trusted: value.clicks.at(-1).trusted, active: value.clicks.at(-1).active },
        { action, trusted: true, active: true });
      return { offer, request, transfer: value.transfers[transferId] };
    }
    const failedAttempt = attempt(failed, original, 'redownload-file');
    for (const value of [failed, failedSource]) {
      assert.ok(!value.frames.some(frame => frame.transferId === failedAttempt.offer.transferId && frame.type === 'file-delivered'));
      assert.ok(value.frames.some(frame => frame.transferId === failedAttempt.offer.transferId && frame.type === 'file-cancel' && frame.reason === 'failed'));
    }
    const registrations = failed.downloads.slice(before[2].downloads.length).filter(message => message.type === 'register');
    assert.equal(registrations.length, 1); const failedToken = registrations[0].token;
    assert.deepEqual(failed.downloads.slice(before[2].downloads.length).map(({ type, token }) => ({ type, token })),
      [{ type: 'register', token: failedToken }, { type: 'remove', token: failedToken }]);
    const failedItems = await items(endpoint);
    assert.ok(!failedItems.some(item => item.url === base + '/transfer/download/' + failedToken && item.state === 2));
    // Exclude only this source's attempts; every other source, including a
    // same-name File, must retain all of its frames and payload accounting.
    function unrelated(value) {
      const ids = new Set(value.frames.filter(frame => frame.type === 'file-offer' && frame.sourceId === original.sourceId).map(frame => frame.transferId));
      return { frames: value.frames.filter(frame => frame.sourceId !== original.sourceId && !ids.has(frame.transferId)),
        transfers: Object.fromEntries(Object.entries(value.transfers).filter(([id]) => !ids.has(id))),
        rows: value.rows.filter(row => row.id !== sourceId && row.id !== target.id) };
    }
    async function unchanged() {
      const values = await Promise.all(pages.map(snapshot));
      for (const field of ['frames', 'transfers', 'binaryBytes', 'downloads', 'rows']) assert.deepEqual(values[1][field], before[1][field]);
      assert.deepEqual(endpoints[1].requests, bystanderRequests); assert.deepEqual(await items(endpoints[1]), bystanderItems);
      for (const index of [0, 2]) assert.deepEqual(unrelated(values[index]), unrelated(before[index]));
      const peerDetails = value => value.rows.find(row => row.id === sourceId).receivers.filter(member => member.memberId !== targetMemberId);
      assert.deepEqual(peerDetails(values[0]), peerDetails(before[0]));
      for (const page of pages) assert.equal(await page.evaluate(() => window.__downloadProbe.meshRecoveryRows.every(({ element, id, time }) =>
        element === document.querySelector('[data-message-id="' + id + '"]') && element.querySelector('time')?.dateTime === time)), true);
      return values;
    }
    const afterFailure = await unchanged();
    stage(name + ':production-receive-retry');
    await receiver.bringToFront(); await incoming.getByRole('button', { name: '重试文件', exact: true }).click();
    await phase(receiver, target.id, ['delivered']); await phase(source, sourceId, ['delivered']);
    await cleanActivity(pages);
    const recovered = await snapshot(receiver), recoveredAttempt = attempt(recovered, failedAttempt.offer, 'retry-file');
    assert.equal(recoveredAttempt.transfer.receivedBytes, expected.sizeBytes);
    assert.equal(recovered.binaryBytes - failed.binaryBytes, expected.sizeBytes);
    assert.ok(recovered.frames.some(frame => frame.transferId === recoveredAttempt.offer.transferId && frame.type === 'file-delivered' && frame.direction === 'sent'));
    const sourceAfterRetry = await snapshot(source);
    const remoteOffer = sourceAfterRetry.frames.find(frame => frame.type === 'file-offer' && frame.direction === 'sent' && frame.transferId === recoveredAttempt.offer.transferId);
    const remoteRequest = sourceAfterRetry.frames.find(frame => frame.type === 'file-source-request' && frame.direction === 'received' && frame.requestId === recoveredAttempt.request.requestId);
    assert.equal(remoteOffer.channelId, sourceChannelId); assert.equal(remoteRequest.channelId, sourceChannelId); assert.equal(remoteRequest.trusted, true);
    const newDownloads = recovered.downloads.slice(failed.downloads.length), tokens = newDownloads.filter(message => message.type === 'register');
    assert.equal(tokens.length, 1); const token = tokens[0].token; assert.notEqual(token, failedToken);
    assert.deepEqual(newDownloads.map(({ type, token }) => ({ type, token })), [{ type: 'register', token }, { type: 'remove', token }]);
    const saved = await completedSince(endpoint, beforeItems.map(item => item.id), expected, token);
    assert.ok(!failedItems.some(item => item.id === saved.download.id));
    assert.equal(endpoint.requests.filter(request => request.url === saved.download.url).length, 1);
    const afterRetry = await unchanged();
    for (const page of pages) assert.equal(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
    const detail = { name, sourceId, messageId: target.id, original, failedAttempt, recoveredAttempt,
      failedToken, token, fault, beforeItems, failedItems, saved, before, afterFailure, afterRetry,
      bystanderRequests, bystanderItems, rowsStable: true, otherSourcesUnchanged: true, deliveredEndpointUnchanged: true,
      scope: 'One target-page native writer.write QuotaExceededError, immediately restored. Original production sink/owner/RTC/SW and cleanup; fresh trusted receive retry and independent native token/ID/path/size/SHA.' };
    (scene.receiveRecovery ??= []).push(detail);
    check(name + '-receive-write-failed-production-retry-new-tuple-native-sha256-bystander-unchanged', detail);
    await textRoundTrip(pages, name + '-receive-recovery'); await cleanActivity(pages);
  }
  async function textRoundTrip(pages, name) {
    for (const [index, page] of pages.entries()) {
      const message = 's017-' + name + '-text-' + index;
      await page.bringToFront(); await page.getByLabel('输入消息', { exact: true }).fill(message);
      await page.getByRole('button', { name: '发送', exact: true }).click();
      for (const other of pages.filter(other => other !== page)) await other.getByText(message, { exact: true }).waitFor();
      await page.waitForFunction(text => [...document.querySelectorAll('[data-message-id]')].some(row => row.querySelector('[data-message-delivery]')
        && row.textContent.includes(text) && row.querySelectorAll('[data-receipt-ack]').length > 0 && [...row.querySelectorAll('[data-receipt-ack]')].every(target => target.dataset.receiptAck === 'confirmed')), message, { polling: 100 });
    }
  }
  async function sourceFixture(directory, name, sizeBytes, seed) {
    await mkdir(path.join(out, directory), { recursive: true });
    const file = path.join(out, directory, name); await writeFixture(file, sizeBytes, seed);
    const expected = await hashFile(file); assert.deepEqual(expected, { sizeBytes, sha256: fileOracle(sizeBytes, seed) });
    const info = await stat(file); assert.ok(info.blocks * 512 >= sizeBytes, 'Fixture must be non-sparse');
    (report.sources ??= []).push({ file, ...expected, allocatedBytes: info.blocks * 512, seed });
    return { file, expected };
  }
  async function meshAndNames() {
    const pages = await openRoom(3, 'mesh-retry-same-name'), [source, first, second] = pages;
    const fixture = await sourceFixture('mesh-source', 'mesh.bin', 16 * 1024 * 1024, 7);
    const [{ sourceId, targets }] = await offer(source, [first, second], [fixture.file]);
    const sourceRow = row(source, sourceId);
    await source.bringToFront(); await sourceRow.locator('summary').click();
    const draft = '保留草稿 **S017**', attachment = await sourceFixture('draft-source', 'kept.bin', 3, 17);
    await source.getByLabel('输入消息', { exact: true }).fill(draft);
    await source.getByLabel('选择文件', { exact: true }).setInputFiles(attachment.file);
    await sourceRow.locator('summary').focus();
    await source.evaluate(id => { window.__kept = { row: document.querySelector('[data-message-id="' + id + '"]'),
      details: document.querySelector('[data-message-id="' + id + '"] details'),
      summary: document.querySelector('[data-message-id="' + id + '"] summary'),
      attachment: document.querySelector('[data-remove-file]')?.dataset.removeFile }; }, sourceId);
    const firstItemsBeforeAccept = await items(endpoints[1]);
    await accept(first, targets[0].id); await phase(first, targets[0].id, ['delivered']);
    const firstSaved = await completedRegistration(endpoints[1], firstItemsBeforeAccept, (await snapshot(first)).downloads, fixture.expected);
    await second.bringToFront(); await row(second, targets[1].id).getByRole('button', { name: '拒绝文件', exact: true }).click();
    await phase(source, sourceId, ['failed']);
    await sourceRow.getByRole('button', { name: '重试文件', exact: true }).waitFor();
    await cleanActivity(pages);
    await resourceSample('mesh-partial-cleaned', pages);
    scene.partial = await snapshot(source);
    const details = scene.partial.rows.find(row => row.id === sourceId).receivers;
    assert.equal(details.length, 2); assert.notEqual(details[0].memberId, details[1].memberId);
    // The final file card renders receiver details as member, progress, and
    // path lines. Identity and completion state are the stable assertions.
    assert.ok(details.some(detail => detail.transferId === targets[0].transferId
      && detail.percent === 100 && !detail.text.includes('已拒绝')));
    assert.ok(details.some(detail => detail.transferId === targets[1].transferId && detail.text.includes('已拒绝')));
    const kept = await source.evaluate(draft => ({ draft: document.querySelector('textarea').value === draft,
      row: window.__kept.row.isConnected, details: window.__kept.details.open,
      focused: document.activeElement === window.__kept.summary,
      attachment: document.querySelector('[data-remove-file]')?.dataset.removeFile === window.__kept.attachment }), draft);
    assert.ok(Object.values(kept).every(Boolean)); scene.keptDuringPartial = kept;
    await second.evaluate(id => { window.__receiveIdentity = { row: document.querySelector('[data-message-id="' + id + '"]'),
      time: document.querySelector('[data-message-id="' + id + '"]')?.querySelector('time')?.dateTime }; }, targets[1].id);
    const firstRequests = endpoints[1].requests.length;
    const firstBefore = await snapshot(first), firstItems = await items(endpoints[1]), secondBefore = await items(endpoints[2]);
    const secondBeforeRetry = await snapshot(second);
    await source.bringToFront(); await sourceRow.getByRole('button', { name: '重试文件', exact: true }).click();
    const retried = row(second, targets[1].id); await phase(second, targets[1].id, ['offered']);
    const retryId = await retried.getAttribute('data-message-id'), retryTransferId = await retried.getAttribute('data-transfer-id');
    assert.notEqual(retryTransferId, targets[1].transferId);
    assert.equal(retryId, targets[1].id, 'Sender retry keeps the stable source row');
    assert.equal(await second.evaluate(id => window.__receiveIdentity.row === document.querySelector('[data-message-id="' + id + '"]')
      && window.__receiveIdentity.time === document.querySelector('[data-message-id="' + id + '"]')?.querySelector('time')?.dateTime, retryId), true);
    await accept(second, retryId); await phase(second, retryId, ['delivered']); await phase(source, sourceId, ['delivered']);
    const [firstAfter, secondAfter] = await Promise.all([snapshot(first), snapshot(second)]);
    const retryOffer = secondAfter.frames.find(frame => frame.type === 'file-offer' && frame.direction === 'received' && frame.transferId === retryTransferId);
    const refusedOffer = secondBeforeRetry.frames.find(frame => frame.type === 'file-offer' && frame.direction === 'received' && frame.transferId === targets[1].transferId);
    assert.ok(retryOffer && refusedOffer);
    for (const field of ['sourceId', 'sourceGeneration', 'sourceSlot', 'sourceRevision', 'name', 'sizeBytes', 'mediaType', 'channelId']) assert.equal(retryOffer[field], refusedOffer[field]);
    for (const field of ['requestId', 'requestGeneration', 'requestSequence']) assert.equal(retryOffer[field], null);
    scene.saved = [firstSaved, await completedRegistration(endpoints[2], secondBefore, secondAfter.downloads.slice(secondBeforeRetry.downloads.length), fixture.expected)];
    assert.deepEqual(firstAfter.frames.filter(frame => frame.transferId), firstBefore.frames.filter(frame => frame.transferId));
    assert.deepEqual(firstAfter.transfers, firstBefore.transfers); assert.equal(endpoints[1].requests.length, firstRequests); assert.deepEqual(await items(endpoints[1]), firstItems);
    assert.equal(firstAfter.transfers[targets[0].transferId].receivedBytes, fixture.expected.sizeBytes);
    assert.equal(secondAfter.transfers[retryTransferId].receivedBytes, fixture.expected.sizeBytes);
    scene.retry = { sourceId, targets, retryTransferId, retryId, refusedOffer, retryOffer, stableRow: true, deliveredEndpointUnchanged: true };
    await source.bringToFront(); await source.getByLabel('输入消息', { exact: true }).fill('');
    await source.getByRole('button', { name: '移除 kept.bin', exact: true }).click();
    await textRoundTrip(pages, 'mesh'); await cleanActivity(pages);
    await source.screenshot({ path: path.join(out, 'mesh-delivered.png') });
    check('independent-profiles-partial-delivery-only-failed-target-retry', { kept, targets: details.map(detail => detail.memberId) });
    await redownload(pages, sourceId, targets[0], fixture.expected, firstSaved);
    await receiveRetry(pages, sourceId, targets[1], fixture.expected, 'mesh');

    const samples = [await sourceFixture('same-name-a', 'same.bin', 4 * 1024 * 1024 + 1, 29),
      await sourceFixture('same-name-b', 'same.bin', 4 * 1024 * 1024 + 1, 47)];
    assert.notEqual(samples[0].expected.sha256, samples[1].expected.sha256);
    scene.sameName = [];
    // Per-peer dispatch queues the second source until the first one retires.
    for (const [index, sample] of samples.entries()) {
      const [item] = await offer(source, [first, second], [sample.file]);
      const saved = [];
      for (const [targetIndex, page] of [first, second].entries()) {
        const target = item.targets[targetIndex]; const endpoint = endpoints[targetIndex + 1];
        const before = (await items(endpoint)).map(item => item.id);
        await accept(page, target.id); await phase(page, target.id, ['delivered']);
        saved.push(await completedSince(endpoint, before, samples[index].expected));
      }
      await phase(source, item.sourceId, ['delivered']); scene.sameName.push({ ...item, saved });
    }
    for (let index = 0; index < 2; index++) assert.notEqual(scene.sameName[0].saved[index].download.filePath, scene.sameName[1].saved[index].download.filePath);
    await textRoundTrip(pages, 'same-name'); await cleanActivity(pages);
    check('same-name-different-bytes-two-receivers-independent-final-sha256', { hashes: samples.map(sample => sample.expected.sha256) });
    assert.notEqual(scene.sameName[0].sourceId, scene.sameName[1].sourceId);
    await receiveRetry(pages, scene.sameName[0].sourceId, scene.sameName[0].targets[1], samples[0].expected, 'same-name');
    await resourceSample('mesh-and-same-name-cleaned', pages);
    await closeRoom(pages);
  }
  async function activeFault(name, fixture) {
    const pages = await openRoom(2, name), [source, receiver] = pages;
    const [{ sourceId, targets: [target] }] = await offer(source, [receiver], [fixture.file]);
    const beforeIds = (await items(endpoints[1])).map(item => item.id);
    await accept(receiver, target.id);
    await until(async () => { const data = await snapshot(receiver); const bytes = data.transfers[target.transferId]?.receivedBytes;
      if (bytes > 0 && bytes < fixture.expected.sizeBytes && !data.frames.some(frame => frame.transferId === target.transferId && ['file-end', 'file-delivered'].includes(frame.type))) return data; });
    scene.beforeAction = await Promise.all(pages.map(snapshot));
    assert.ok(scene.beforeAction[1].transfers[target.transferId].receivedBytes < fixture.expected.sizeBytes);
    assert.ok(scene.beforeAction.every(endpoint => endpoint.beforeUnload > 0));
    const item = await until(async () => (await items(endpoints[1])).find(item => !beforeIds.includes(item.id) && item.state === 0));
    scene.activeDownload = item; await resourceSample(name + '-active', pages); stage(name + ':action');
    const owner = name.startsWith('sender-') ? source : receiver;
    if (name === 'browser-cancel') {
      await endpoints[1].downloadsPage.bringToFront();
      const index = await endpoints[1].downloadsPage.locator('downloads-item').evaluateAll((elements, id) => elements.findIndex(element => element.data?.id === id), item.id);
      assert.ok(index >= 0); const downloadRow = endpoints[1].downloadsPage.locator('downloads-item').nth(index);
      await downloadRow.locator('#more-actions').click();
      await downloadRow.locator('#cancel').click();
    } else if (name.endsWith('app-cancel')) {
      await owner.bringToFront(); await row(owner, owner === source ? sourceId : target.id).getByRole('button', { name: '取消传输', exact: true }).click();
    } else if (name.endsWith('close')) {
      await owner.close({ runBeforeUnload: true }); await until(() => owner.isClosed());
    } else if (name.endsWith('reload')) {
      await owner.reload({ waitUntil: 'domcontentloaded' }); await owner.waitForSelector('#transfer-app[data-controller-ready=true]');
    } else if (name.endsWith('soft-navigation')) {
      await owner.bringToFront(); await owner.locator('a[href="/"]').first().click();
      await owner.waitForURL(base + '/');
      assert.equal(await owner.locator('#transfer-app').count(), 0);
    } else if (name === 'worker-stop') {
      // Explicit DevTools worker termination is a fault injection boundary,
      // using the real worker/stream. It is not a disk or media failure.
      const session = await endpoints[1].context.newCDPSession(receiver); const versions = new Map();
      session.on('ServiceWorker.workerVersionUpdated', ({ versions: updates }) => { for (const value of updates) versions.set(value.versionId, value); });
      await session.send('ServiceWorker.enable');
      const version = await until(() => [...versions.values()].find(value => value.scriptURL === base + '/transfer/download/worker.js' && value.status === 'activated' && value.runningStatus === 'running'));
      scene.workerInjection = { before: version, events: [], stopRequestedAtMs: Date.now() };
      session.on('ServiceWorker.workerVersionUpdated', ({ versions }) => scene.workerInjection.events.push(...versions));
      await session.send('ServiceWorker.stopWorker', { versionId: version.versionId });
      await until(() => scene.workerInjection.events.some(value => value.versionId === version.versionId && value.runningStatus === 'stopped'));
      scene.workerInjection.stoppedObservedAtMs = Date.now(); await session.detach();
    }
    const surviving = pages.filter(page => !page.isClosed() && !(page === owner && /reload|soft-navigation/.test(name)));
    let observing = name === 'worker-stop', observationFailure;
    const observations = (async () => {
      while (observing) { await resourceSample('worker-stalled', pages); await sleep(1000); }
    })().catch(error => { observationFailure = error; });
    try {
      // A stopped (still activated) worker does not emit redundant statechange.
      // The existing 120-second no-progress watchdog must retire the transfer.
      await Promise.all(surviving.map(page => phase(page, page === source ? sourceId : target.id,
        ['failed', 'cancelled'], name === 'worker-stop' ? 150000 : 45000)));
    } finally { observing = false; await observations; }
    if (observationFailure) throw observationFailure;
    if (scene.workerInjection) scene.workerInjection.terminalObservedAtMs = Date.now();

    await cleanActivity(pages);
    if (!owner.isClosed() && /reload|soft-navigation/.test(name)) {
      scene.ownerAfterLeave = await snapshot(owner);
      assert.ok(scene.ownerAfterLeave.rows.every(row => row.transferId !== target.transferId));
      if (name.endsWith('reload')) assert.ok(scene.ownerAfterLeave.frames.every(frame => frame.transferId !== target.transferId));
      else assert.ok(scene.ownerAfterLeave.channels.every(channel => channel.state === 'closed'));
    }
    const finalItem = await until(async () => (await items(endpoints[1])).find(value => value.id === item.id && value.state !== 0), 45000);
    assert.notEqual(finalItem.state, 2); scene.finalDownload = finalItem;
    await until(async () => !(await readdir(endpoints[1].downloads)).some(name => name === 'active.bin' || name.endsWith('.crdownload')));
    await resourceSample(name + '-cleaned', surviving);
    scene.afterAction = await Promise.all(surviving.map(snapshot));
    for (const endpoint of [...scene.beforeAction, ...scene.afterAction]) {
      assert.equal(endpoint.frames.filter(frame => frame.transferId === target.transferId && frame.type === 'file-delivered').length, 0);
      assert.ok((endpoint.transfers[target.transferId]?.receivedBytes ?? 0) < fixture.expected.sizeBytes);
    }
    if (name.endsWith('app-cancel') || name === 'browser-cancel') await textRoundTrip(pages, name);
    check('active-' + name + '-no-delivered-and-cleaned', { receivedBefore: scene.beforeAction[1].transfers[target.transferId].receivedBytes,
      browserState: finalItem.state, transferId: target.transferId });
    await closeRoom(pages);
  }

  await mkdir(out, { recursive: true });
  const displayOwner = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const displayExit = once(displayOwner, 'close').then(([code, signal]) => ({ code, signal }));
  const lines = createInterface({ input: displayOwner.stdout });
  try {
    const [line] = await bounded(Promise.race([once(lines, 'line'), displayExit.then(exit => { throw new Error('Owned display exited before ready: ' + JSON.stringify(exit)); })])); report.isolation = JSON.parse(line);
    for (const role of ['sender', 'receiver-a', 'receiver-b']) {
      const profile = '/tmp/ruansilver-download-desktop-' + process.pid + '-' + role, downloads = path.join(out, role + '-downloads');
      const owned = await launchProductDownloadChrome({ profile, downloads, display: report.isolation.display });
      const endpoint = { role, ...owned, downloads, requests: [] }; endpoints.push(endpoint);
      await endpoint.context.addInitScript(observeProduct);
      endpoint.context.on('request', request => { if (new URL(request.url()).pathname.startsWith('/transfer/download/')) endpoint.requests.push({ url: request.url(), method: request.method(), atMs: Date.now() }); });
      endpoint.downloadsPage = await endpoint.context.newPage(); await endpoint.downloadsPage.goto('chrome://downloads/');
      report.endpoints.push({ role, profile, downloads, chromePid: owned.chromePid, debuggingPort: owned.debuggingPort, browserVersion: owned.browser.version() });
    }
    sampler = await startTransferProcessSampler(path.join(out, 'process-samples'), [await processIdentity(process.pid, 'Node-driver'),
      ...await Promise.all(endpoints.map(endpoint => processIdentity(endpoint.chromePid, 'browser')))]);
    await meshAndNames();
    const fixture = await sourceFixture('active-source', 'active.bin', 384 * 1024 * 1024, 83);
    for (const name of ['browser-cancel', 'receiver-app-cancel', 'sender-app-cancel', 'receiver-close', 'sender-close',
      'receiver-reload', 'sender-reload', 'receiver-soft-navigation', 'sender-soft-navigation', 'worker-stop']) await activeFault(name, fixture);
    assert.deepEqual(report.pageErrors, []); report.passed = true;
  } catch (error) {
    report.passed = false; report.failure = { stage: report.stage, name: error.name, message: error.message, stack: error.stack };
    report.failureSnapshots = await Promise.all(endpoints.map(async endpoint => ({ role: endpoint.role,
      items: await bounded(items(endpoint), 3000).catch(error => ({ error: error.message })),
      pages: await Promise.all(endpoint.context.pages().filter(page => page.url().includes('/transfer/')).map(page => bounded(snapshot(page), 3000).catch(error => ({ error: error.message })))) })));
    throw error;
  } finally {
    report.cleanupErrors = [];
    try {
      if (sampler) {
        await resourceSample('before-browser-close', []).catch(error => report.cleanupErrors.push({ sampler: error.message }));
        report.sampler = await sampler.stop().catch(error => ({ complete: false, failure: error.message }));
        const samples = report.scenes.flatMap(scene => scene.samples);
        report.resourceCoverage = { total: samples.length, complete: samples.filter(sample => sample.complete).length,
          incomplete: samples.filter(sample => !sample.complete).map(sample => ({ sample: sample.sample, label: sample.label, errors: sample.errors })),
          scope: 'Non-atomic process RSS/PSS snapshots. Exited processes can disappear during reads; missing rows are retained, not imputed. Application reservation is not directly measured.' };
        if (!report.sampler.transportComplete || report.resourceCoverage.complete === 0)
          report.cleanupErrors.push({ sampler: report.sampler.failure || 'Incomplete sampler transport or no complete snapshots' });
      }
      for (const endpoint of endpoints) {
        try {
          report.cleanup.push({ role: endpoint.role, requests: endpoint.requests, ...await endpoint.close() });
          await rm(endpoint.downloads, { recursive: true });
        } catch (error) { report.cleanupErrors.push({ role: endpoint.role, name: error.name, message: error.message }); }
      }
      for (const name of ['mesh-source', 'draft-source', 'same-name-a', 'same-name-b', 'active-source'])
        await rm(path.join(out, name), { recursive: true, force: true }).catch(error => report.cleanupErrors.push({ source: name, error: error.message }));
    } finally {
      lines.close(); displayOwner.stdin.end();
      report.displayExit = await bounded(displayExit).catch(error => ({ error: error.message }));
      if (report.displayExit.code !== 0 || report.cleanupErrors.length) report.passed = false;
      report.finishedAt = new Date().toISOString();
      await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    }
  }
  if (!report.passed) throw new Error('Desktop download cleanup failed');
  return report;
}
