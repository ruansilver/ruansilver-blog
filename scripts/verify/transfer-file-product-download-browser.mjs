import { startTestDisplay } from './x11-test-display.mjs';
import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { verifyFileActivityBrowser } from './transfer-file-activity-browser.mjs';
import { verifyFileGenerationRecovery } from './transfer-file-generation-recovery-browser.mjs';
import { verifyFileSourceReadRecovery } from './transfer-file-source-read-recovery-browser.mjs';
import { verifyFileReceiveRecovery } from './transfer-file-receive-recovery-browser.mjs';
import { verifyFileDeliveryRecovery } from './transfer-file-delivery-recovery-browser.mjs';
import { observeFileProductReads, buildObservedFileProduct, snapshotFileProduct } from './transfer-file-product-observer.mjs';
import { holdCancelledDownloadNavigation } from './transfer-file-cancelled-navigation-browser.mjs';

const navigationCleanups = [];
const exec = promisify(execFile);
const run = path.resolve('output/transfer-rooms', 'run-' + process.pid);
const out = path.join(run, 'file-product-download');
const nativeRoot = path.join(run, 'file-product-native');
const report = { checks: [], downloads: [], pageErrors: [], scope: 'Actual local Pages/DO product room, native RTC, external system Chrome with isolated profile and no download interception.' };

export async function bounded(promise, timeoutMs = 10000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Owned process operation timed out')), timeoutMs);
  })]); } finally { clearTimeout(timer); }
}
function stage(name) { report.stage = name; console.log('DOWNLOAD_STAGE ' + name); }
function check(name, detail = {}) { report.checks.push({ name, passed: true, ...detail }); console.log('PASS ' + name); }
async function until(predicate, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { const result = await predicate(); if (result) return result; await sleep(50); }
  throw new Error('Timeout waiting for ' + report.stage);
}
export async function hashFile(file) {
  const hash = createHash('sha256'); let sizeBytes = 0;
  for await (const chunk of createReadStream(file)) { hash.update(chunk); sizeBytes += chunk.length; }
  return { sizeBytes, sha256: hash.digest('hex') };
}
async function inspectPhysicalDownloads(downloads) {
  let names;
  try { names = await readdir(downloads); }
  catch (error) { return { error: error.code ?? error.name }; }
  return Promise.all(names.sort().map(async name => {
    try { return { name, ...await hashFile(path.join(downloads, name)) }; }
    catch (error) { return { name, error: error.code ?? error.name }; }
  }));
}
export async function writeFixture(file, sizeBytes, seed = 3) {
  const handle = await open(file, 'wx');
  try {
    for (let offset = 0; offset < sizeBytes;) {
      const bytes = Buffer.alloc(Math.min(256 * 1024, sizeBytes - offset));
      for (let index = 0; index < bytes.length; index++) bytes[index] = ((offset + index) * 71 + seed) % 256;
      await handle.write(bytes); offset += bytes.length;
    }
  } finally { await handle.close(); }
}
export function fileOracle(sizeBytes, seed = 3) {
  const hash = createHash('sha256');
  for (let offset = 0; offset < sizeBytes;) {
    const bytes = Buffer.alloc(Math.min(256 * 1024, sizeBytes - offset));
    for (let index = 0; index < bytes.length; index++) bytes[index] = ((offset + index) * 71 + seed) % 256;
    hash.update(bytes); offset += bytes.length;
  }
  return hash.digest('hex');
}

export function observeProduct() {
  const probe = window.__downloadProbe = { frames: [], channels: [], clicks: [], downloads: [], binaryBytes: 0, transfers: {}, failures: [], channelFailures: [], beforeUnload: new Set(), pickerCalls: 0 };
  const workerPostMessage = ServiceWorker.prototype.postMessage;
  ServiceWorker.prototype.postMessage = function(message, ...args) {
    const result = Reflect.apply(workerPostMessage, this, [message, ...args]);
    if (message?.version === 1 && ['register', 'remove'].includes(message.type)) {
      probe.downloads.push({ type: message.type, token: message.token, name: message.name,
        sizeBytes: message.sizeBytes, atMs: Date.now() });
    }
    return result;
  };
  const consoleError = console.error;
  console.error = function(...args) {
    if (args[0] === 'Transfer file channel unavailable') probe.channelFailures.push(args[1]);
    if (args[0] === 'Transfer file operation failed' && typeof args[1]?.stage === 'string' && typeof args[1]?.name === 'string') {
      probe.failures.push({ stage: args[1].stage, name: args[1].name, atMs: Date.now() });
    }
    return Reflect.apply(consoleError, this, args);
  };
  document.addEventListener('click', event => {
    const button = event.target instanceof Element && event.target.closest('#transfer-app [data-action]');
    if (button && ['accept-file', 'redownload-file', 'retry-file', 'cancel-file', 'close-file'].includes(button.dataset.action)) {
      probe.clicks.push({ action: button.dataset.action, trusted: event.isTrusted,
        active: navigator.userActivation.isActive, atMs: Date.now() });
    }
  }, true);
  const add = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function(type, listener, options) {
    if (type === 'beforeunload' && this === window) probe.beforeUnload.add(listener);
    return add.call(this, type, listener, options);
  };
  const remove = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.removeEventListener = function(type, listener, options) {
    if (type === 'beforeunload' && this === window) probe.beforeUnload.delete(listener);
    return remove.call(this, type, listener, options);
  };
  const picker = window.showSaveFilePicker;
  if (picker) window.showSaveFilePicker = function(...args) { probe.pickerCalls++; return Reflect.apply(picker, this, args); };
  const watch = channel => {
    const channelId = probe.channels.length;
    probe.channels.push(channel);
    if (channel.label !== 'transfer-file-v1') return;
    const record = (data, direction, trusted) => {
      if (typeof data === 'string') probe.frames.push({ ...JSON.parse(data), channelId, direction, trusted, atMs: Date.now() });
      else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const hex = [...bytes.subarray(4, 20)].map(byte => byte.toString(16).padStart(2, '0')).join('');
        const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
        const stats = probe.transfers[id] ??= { sentBytes: 0, receivedBytes: 0, sentFrames: 0, receivedFrames: 0 };
        stats[direction + 'Bytes'] += bytes.length - 28; stats[direction + 'Frames']++;
        if (direction === 'received') probe.binaryBytes += bytes.length - 28;
      }
    };
    const send = channel.send;
    channel.send = function(data) { const result = Reflect.apply(send, this, [data]); record(data, 'sent', true); return result; };
    channel.addEventListener('message', event => record(event.data, 'received', event.isTrusted));
  };
  const PC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends PC {
    constructor(...args) { super(...args); this.addEventListener('datachannel', event => watch(event.channel)); }
    createDataChannel(...args) { const channel = super.createDataChannel(...args); watch(channel); return channel; }
  };
}

export async function launchProductDownloadChrome({ profile, downloads, display, prompt = false, tmpDirectory }) {
  await mkdir(downloads, { recursive: true });
  if (tmpDirectory) await mkdir(tmpDirectory, { recursive: true });
  await mkdir(path.join(profile, 'Default'), { recursive: true });
  await writeFile(path.join(profile, 'Default', 'Preferences'), JSON.stringify({
    download: { default_directory: downloads, prompt_for_download: prompt, directory_upgrade: true },
    profile: { default_content_setting_values: { notifications: 2 } },
  }));
  const chrome = spawn('/usr/bin/google-chrome', ['--user-data-dir=' + profile, '--remote-debugging-port=0', '--no-first-run',
    '--no-default-browser-check', '--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--password-store=basic',
    '--disable-background-networking', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--window-size=1280,900', 'about:blank'],
  { env: { ...process.env, ...(tmpDirectory ? { TMPDIR: tmpDirectory } : {}), DISPLAY: display, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/ruansilver-download-no-bus', GTK_USE_PORTAL: '0' },
    stdio: ['ignore', 'ignore', 'pipe'] });
  const chromeExit = once(chrome, 'close').then(([code, signal]) => ({ code, signal }));
  let chromeLog = ''; chrome.stderr.on('data', bytes => { chromeLog = (chromeLog + bytes).slice(-16000); });
  let browser;
  const close = async () => {
    await bounded(browser?.close(), 5000).catch(() => {});
    if (chrome.exitCode === null && chrome.signalCode === null) {
      chrome.kill('SIGTERM');
      await bounded(chromeExit, 5000).catch(async () => { chrome.kill('SIGKILL'); await bounded(chromeExit); });
    }
    const result = { chromePid: chrome.pid, chromeExit: await chromeExit, chromeLog,
      remainingDownloads: await readdir(downloads), profile, profileRemoved: false };
    await rm(profile, { recursive: true, force: true }); result.profileRemoved = true;
    return result;
  };
  try {
    let activePort;
    const deadline = Date.now() + 30000;
    while (!(activePort = await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null))) {
      if (Date.now() > deadline || chrome.exitCode !== null) throw new Error('Owned Chrome did not start');
      await sleep(50);
    }
    const debuggingPort = Number(activePort.split('\n')[0]);
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + debuggingPort, { noDefaults: true, isLocal: true });
    return { browser, context: browser.contexts()[0], close, chromePid: chrome.pid, debuggingPort };
  } catch (error) { error.ownedChrome = await close(); throw error; }
}

async function verifyReceiveActions({ source, receiver, receiverId, sourceDirectory, sourceHash, downloads, items, requests, actionsOnly = false, timeoutsOnly = false, cancellationOnly = false, admissionOnly = false, closureOnly = false, generationOnly = false, sourceReadOnly = false, receiveOnly = false, deliveryOnly = false }) {
  const pages = [source, receiver];
  const rowFor = id => receiver.locator('[data-message-id=' + JSON.stringify(id) + ']');
  const row = rowFor(receiverId);
  const sourceKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType'];
  const requestKeys = [...sourceKeys, 'requestId', 'requestSequence', 'requestGeneration'];
  const completed = async () => (await items()).filter(item => item.state === 2).map(item => item.id).sort();
  const snapshots = () => Promise.all(pages.map(snapshotFileProduct));
  const recordFor = (states, id) => {
    const file = states[1].rows.find(row => row.id === id).file;
    return states[1].received.find(record => record.memberId === file.memberId
      && sourceKeys.every(key => record.source[key] === (key === 'sizeBytes' ? file.size : file[key])));
  };
  const stable = (element, key) => ({ row: element === window.__downloadProbe[key],
    time: element.querySelector('time')?.dateTime === window.__downloadProbe[key.replace('Row', 'Time')] });
  async function remember(element, key) {
    await element.evaluate((row, key) => { window.__downloadProbe[key] = row; window.__downloadProbe[key.replace('Row', 'Time')] = row.querySelector('time')?.dateTime; }, key);
  }
  function assertAttempt(states, id, identity, previous, phase = 'delivered', missingRegisterToken) {
    const record = recordFor(states, id);
    assert.ok(record?.intentId && record.request && record.transferId);
    assert.equal(record.state, phase); assert.equal(record.cleanup, 'complete'); assert.equal(record.available, true);
    for (const key of sourceKeys) assert.equal(record.source[key], identity[key], key);
    const offers = states[1].frames.filter(frame => frame.type === 'file-offer'
      && frame.direction === 'received' && frame.transferId === record.transferId);
    assert.equal(offers.length, 1); const offer = offers[0];
    assert.equal(offer.version, 5);
    const wireRequests = states[1].frames.filter(frame => frame.type === 'file-source-request'
      && frame.direction === 'sent' && frame.requestId === record.request.requestId);
    assert.equal(wireRequests.length, 1); const request = wireRequests[0];
    const remoteRequests = states[0].frames.filter(frame => frame.type === 'file-source-request'
      && frame.direction === 'received' && frame.requestId === request.requestId);
    assert.equal(remoteRequests.length, 1);
    for (const key of requestKeys) {
      assert.equal(request[key], record.request[key], key); assert.equal(request[key], offer[key], key);
      assert.equal(remoteRequests[0][key], request[key], key);
    }
    assert.equal(request.requestGeneration, states[1].frames.find(frame => frame.type === 'file-hello' && frame.direction === 'sent' && frame.channelId === request.channelId).generation);
    assert.ok(Number.isSafeInteger(request.requestSequence) && request.requestSequence > 0);
    if (previous) {
      assert.notEqual(record.intentId, previous.intentId); assert.notEqual(record.transferId, previous.transferId);
      assert.notEqual(request.requestId, previous.request.requestId);
      assert.equal(request.requestGeneration, previous.request.requestGeneration);
      assert.ok(request.requestSequence > previous.request.requestSequence);
    }
    const target = states[0].sources.find(item => item.sourceId === identity.sourceId).targets[0];
    assert.equal(target.content, phase); assert.equal(target.cleanup, 'complete'); assert.equal(target.transferId, record.transferId);
    for (const key of sourceKeys) assert.equal(target.source[key], identity[key], key);
    for (const state of states) {
      assert.equal(state.fileActivity, 0); assert.equal(state.requestActivity, 0); assert.equal(state.protecting, 0);
      assert.equal(state.reservedBytes, 32 * 1024); assert.equal(state.pickerCalls, 0); assert.equal(state.counters.wholeReads, 0);
    }
    const register = states[1].downloads.findLast(item => item.type === 'register' && (!missingRegisterToken || item.token === missingRegisterToken));
    if (missingRegisterToken) assert.equal(register, undefined, 'Controlled missing native register');
    else assert.ok(register && register.name === identity.name && register.sizeBytes === identity.sizeBytes);
    assert.equal(states[1].downloads.filter(item => item.type === 'remove' && item.token === (missingRegisterToken ?? register.token)).length, 1);
    if (phase === 'delivered') {
      assert.equal(record.writtenBytes, identity.sizeBytes);
      assert.equal(states[0].transfers[record.transferId].sentBytes, identity.sizeBytes);
      assert.equal(states[1].transfers[record.transferId].receivedBytes, identity.sizeBytes);
      assert.equal(states[1].frames.filter(frame => frame.type === 'file-delivered'
        && frame.direction === 'sent' && frame.transferId === record.transferId).length, 1);
      assert.equal(states[0].frames.filter(frame => frame.type === 'file-delivered'
        && frame.direction === 'received' && frame.transferId === record.transferId).length, 1);
    }
    return { record, request, offer, senderTarget: target, register };
  }
  async function waitAttempt(id, previous, phase = 'delivered') {
    await receiver.waitForFunction(({ id, previous, phase }) => {
      const row = [...document.querySelectorAll('[data-message-id]')].find(row => row.dataset.messageId === id);
      return row?.dataset.filePhase === phase && row.dataset.transferId && row.dataset.transferId !== previous;
    }, { id, previous: previous?.transferId, phase }, { polling: 100 });
    for (const page of pages) await page.waitForFunction(() => window.__catalogOwner().fileActivity.size === 0
      && window.__catalogOwner().requestActivity.size === 0 && window.__downloadProbe.beforeUnload.size === 0
      && window.__catalogResources.usedBytes === 32 * 1024, null, { polling: 100 });
    return snapshots();
  }
  async function verifyDisk(mode, attempt, before, expected, action) {
    const browserItem = await until(async () => (await items()).find(item => item.state === 2
      && !before.includes(item.id) && item.url.includes(attempt.register.token)), 60000);
    assert.equal(path.dirname(browserItem.filePath), downloads);
    const target = await hashFile(browserItem.filePath); assert.deepEqual(target, expected);
    const event = await until(() => report.downloadEvents?.find(event => event.url === browserItem.url));
    await until(() => report.downloadCompletions?.some(item => item.guid === event.guid && item.state === 'completed'));
    const receiveAction = await receiver.evaluate(() => window.__downloadProbe.clicks.at(-1));
    assert.deepEqual({ action: receiveAction.action, trusted: receiveAction.trusted, active: receiveAction.active },
      { action, trusted: true, active: true });
    report.downloads.push({ mode, source: expected, target, browserItem, browserEvent: event, ...attempt, receiveAction });
    return { browserItem, target, receiveAction };
  }
  const initial = await snapshots(), firstRecord = recordFor(initial, receiverId);
  const first = assertAttempt(initial, receiverId, firstRecord.source);
  await remember(row, 'originalRow');
  const beforeAgain = await completed();
  stage('default:receive-redownload');
  await receiver.bringToFront();
  await row.getByRole('button', { name: '再次下载文件', exact: true }).click();
  const againStates = await waitAttempt(receiverId, firstRecord);
  const again = assertAttempt(againStates, receiverId, firstRecord.source, firstRecord);
  assert.deepEqual(await row.evaluate(stable, 'originalRow'), { row: true, time: true });
  const againDisk = await verifyDisk('default-redownload', again, beforeAgain, sourceHash, 'redownload-file');
  (report.receiveActions ??= []).push({ mode: 'redownload', states: againStates, ...again, ...againDisk });
  check('product-receive-redownload-new-intent-request-transfer-and-system-sha256');

  stage('default:receive-declined-keyboard-select');
  const retryName = 'product-receive-retry.bin', retrySizeBytes = 262147;
  const retrySourcePath = path.join(sourceDirectory, retryName);
  await writeFixture(retrySourcePath, retrySizeBytes, 17);
  const retrySourceHash = await hashFile(retrySourcePath);
  assert.deepEqual(retrySourceHash, { sizeBytes: retrySizeBytes, sha256: fileOracle(retrySizeBytes, 17) });
  await source.bringToFront(); await source.getByLabel('选择文件', { exact: true }).setInputFiles(retrySourcePath);
  await source.getByRole('button', { name: '发送', exact: true }).click();
  const available = receiver.locator('[data-direction=receive][data-file-phase=available]').last();
  await available.waitFor(); const retryId = await available.getAttribute('data-message-id');
  const retryRow = rowFor(retryId); await remember(retryRow, 'retryRow');
  await source.waitForFunction(() => Array.from(window.__catalogOwner().fileSources.keys()).every(id =>
    window.__catalogOwner().fileSender.get(id).targets.every(target => target.notification === 'notified')));
  const beforeDecline = await snapshots(), unselected = recordFor(beforeDecline, retryId);
  assert.equal(unselected.state, 'idle'); assert.equal(unselected.cleanup, 'none');
  for (const key of ['intentId', 'request', 'transferId']) assert.equal(unselected[key], undefined);
  const requestsBeforeDecline = [...requests], completedBeforeDecline = await completed();
  await receiver.evaluate(() => {
    const probe = window.__downloadProbe; probe.declineActions = []; probe.receiveKeys = [];
    document.addEventListener('click', event => {
      if (event.target.closest?.('[data-action=decline-file]')) probe.declineActions.push({ trusted: event.isTrusted, active: navigator.userActivation.isActive });
    }, true);
    document.addEventListener('keydown', event => {
      if (event.target.closest?.('[data-action=accept-file]')) probe.receiveKeys.push({ key: event.key, trusted: event.isTrusted });
    }, true);
  });
  await receiver.bringToFront(); await retryRow.getByRole('button', { name: '暂不接收文件', exact: true }).click();
  await receiver.waitForFunction(id => window.__catalogOwner().view.messages.find(row => row.id === id)?.file.phase === 'declined', retryId);
  const declinedStates = await snapshots(), declined = recordFor(declinedStates, retryId);
  assert.deepEqual(declined, { ...unselected, state: 'declined' });
  for (const index of [0, 1]) {
    for (const key of ['counters', 'frames', 'binaryBytes', 'transfers', 'downloads', 'iframes', 'reservedBytes', 'fileActivity', 'requestActivity', 'protecting'])
      assert.deepEqual(declinedStates[index][key], beforeDecline[index][key], key);
  }
  assert.deepEqual(declinedStates[0].sources, beforeDecline[0].sources);
  assert.deepEqual(recordFor(declinedStates, receiverId), again.record);
  assert.deepEqual(requests, requestsBeforeDecline); assert.deepEqual(await completed(), completedBeforeDecline);
  assert.equal(await retryRow.locator('[data-file-status]').textContent(), '暂不接收，仍可选择接收');
  assert.deepEqual(await receiver.evaluate(() => window.__downloadProbe.declineActions), [{ trusted: true, active: true }]);
  await receiver.screenshot({ path: path.join(out, 'product-declined.png') });
  check('product-unselected-decline-local-only-with-zero-new-requests-or-download-resources');
  const accept = retryRow.getByRole('button', { name: '接收文件', exact: true });
  await accept.focus(); await accept.press('Enter');
  const retryStates = await waitAttempt(retryId);
  const retry = assertAttempt(retryStates, retryId, unselected.source, again.record);
  assert.deepEqual(recordFor(retryStates, receiverId), again.record);
  assert.deepEqual(await retryRow.evaluate(stable, 'retryRow'), { row: true, time: true });
  assert.deepEqual(await row.evaluate(stable, 'originalRow'), { row: true, time: true });
  assert.deepEqual(await receiver.evaluate(() => window.__downloadProbe.receiveKeys), [{ key: 'Enter', trusted: true }]);
  const retryDisk = await verifyDisk('default-declined-keyboard-select', retry, completedBeforeDecline, retrySourceHash, 'accept-file');
  report.receiveActions.push({ mode: 'declined-keyboard-select', beforeDecline, declinedStates, states: retryStates, ...retry, ...retryDisk });
  check('product-declined-keyboard-selection-new-request-transfer-and-system-sha256');

  stage('default:receive-write-failure');
  const completedBeforeFailure = await completed();
  await receiver.evaluate(() => {
    const prototype = WritableStreamDefaultWriter.prototype, write = prototype.write;
    const probe = window.__downloadProbe;
    probe.injectedWrite = { failures: 0, restored: false, releaseCalls: 0, released: false };
    prototype.write = function(chunk) {
      if (chunk instanceof Uint8Array && chunk.byteLength > 0) {
        prototype.write = write;
        Object.assign(probe.injectedWrite, { failures: 1, restored: true, sizeBytes: chunk.byteLength, atMs: Date.now() });
        // Production cleanup errors both stream ends, waits for writer.closed,
        // then releases the lock. Observe those native operations without gating them.
        void this.closed.catch(error => {
          probe.injectedWrite.closedError = error.name; probe.injectedWrite.closedAtMs = Date.now();
        });
        const release = this.releaseLock;
        this.releaseLock = function(...args) {
          this.releaseLock = release; probe.injectedWrite.releaseCalls++;
          const result = Reflect.apply(release, this, args);
          probe.injectedWrite.released = true; probe.injectedWrite.releasedAtMs = Date.now(); return result;
        };
        return Promise.reject(new DOMException('Injected one-shot receiver write failure', 'QuotaExceededError'));
      }
      return Reflect.apply(write, this, [chunk]);
    };
  });
  await receiver.bringToFront(); await row.getByRole('button', { name: '再次下载文件', exact: true }).click();
  const failedStates = await waitAttempt(receiverId, again.record, 'failed');
  const failed = assertAttempt(failedStates, receiverId, firstRecord.source, retry.record, 'failed');
  assert.notEqual(failed.record.intentId, again.record.intentId);
  assert.notEqual(failed.record.intentId, firstRecord.intentId);
  assert.equal(failed.record.errorName, 'QuotaExceededError'); assert.equal(failed.record.errorStage, 'receive-write');
  assert.equal(failed.record.writtenBytes, 0); assert.equal(failed.senderTarget.errorName, undefined); assert.equal(failed.senderTarget.errorStage, undefined);
  assert.deepEqual(recordFor(failedStates, retryId), retry.record);
  assert.deepEqual(failedStates[0].sources.find(item => item.sourceId === retry.record.source.sourceId),
    retryStates[0].sources.find(item => item.sourceId === retry.record.source.sourceId));
  const writeFailure = await receiver.evaluate(() => ({ injection: window.__downloadProbe.injectedWrite,
    errors: window.__downloadProbe.failures.filter(error => error.stage === 'receive-write' && error.name === 'QuotaExceededError'),
    receiveAction: window.__downloadProbe.clicks.at(-1) }));
  assert.deepEqual({ action: writeFailure.receiveAction.action, trusted: writeFailure.receiveAction.trusted, active: writeFailure.receiveAction.active },
    { action: 'redownload-file', trusted: true, active: true });
  assert.equal(writeFailure.injection.failures, 1); assert.equal(writeFailure.injection.restored, true);
  assert.equal(writeFailure.injection.releaseCalls, 1); assert.equal(writeFailure.injection.released, true);
  assert.equal(writeFailure.injection.closedError, 'AbortError');
  assert.ok(writeFailure.injection.releasedAtMs >= writeFailure.injection.closedAtMs);
  // Failure and cleanup completion both publish the same diagnostic category.
  assert.ok(writeFailure.errors.length > 0);
  for (const state of failedStates) {
    assert.equal(state.frames.filter(frame => frame.type === 'file-delivered' && frame.transferId === failed.record.transferId).length, 0);
    const cancel = state.frames.filter(frame => frame.type === 'file-cancel' && frame.transferId === failed.record.transferId);
    assert.equal(cancel.length, 1); assert.equal(cancel[0].reason, 'failed');
  }
  assert.equal(await row.locator('[data-file-hint]').textContent(), '文件写入失败，请检查浏览器下载记录和保存位置后重试');
  const senderView = failedStates[0].rows.find(row => row.file.sourceId === firstRecord.source.sourceId).file;
  assert.equal(senderView.receivers[0].hint, '对方接收未完成，请对方查看此文件的提示后重试');
  const recoverButton = row.getByRole('button', { name: '重试接收文件', exact: true });
  assert.equal(await recoverButton.isEnabled(), true);
  const failedEvent = await until(() => report.downloadEvents?.find(event => event.url.includes(failed.register.token)));
  await until(() => report.downloadCompletions?.some(item => item.guid === failedEvent.guid && item.state === 'canceled'));
  assert.deepEqual(await completed(), completedBeforeFailure);
  const failureDisk = await inspectPhysicalDownloads(downloads);
  assert.equal(failureDisk.length, completedBeforeFailure.length);
  for (const file of failureDisk) assert.ok(!file.error && [sourceHash.sha256, retrySourceHash.sha256].includes(file.sha256));
  assert.doesNotMatch(await row.textContent(), /已保存|已交给浏览器/);
  assert.deepEqual(await row.evaluate(stable, 'originalRow'), { row: true, time: true });
  assert.deepEqual(await retryRow.evaluate(stable, 'retryRow'), { row: true, time: true });
  await receiver.screenshot({ path: path.join(out, 'product-write-failed.png') });
  (report.failedReceiveAttempts ??= []).push({ ...failed, ...writeFailure, states: failedStates,
    browserEvent: failedEvent, browserItems: await items(), physicalTargets: failureDisk,
    scope: 'One controlled QuotaExceededError at the first nonempty native writer.write; actual errored writer.closed, releaseLock, production cleanup and system download cancellation observed.' });
  check('product-write-failure-local-stage-remote-generic-cancel-and-actual-cleanup');
  stage('default:receive-failed-retry');
  await recoverButton.click();
  const recoveredStates = await waitAttempt(receiverId, failed.record);
  const recovered = assertAttempt(recoveredStates, receiverId, firstRecord.source, failed.record);
  assert.deepEqual(recordFor(recoveredStates, retryId), retry.record);
  assert.deepEqual(recoveredStates[0].sources.find(item => item.sourceId === retry.record.source.sourceId),
    retryStates[0].sources.find(item => item.sourceId === retry.record.source.sourceId));
  for (const [element, key] of [[row, 'originalRow'], [retryRow, 'retryRow']])
    assert.deepEqual(await element.evaluate(stable, key), { row: true, time: true });
  const recoveredDisk = await verifyDisk('default-receive-failed-retry', recovered, completedBeforeFailure, sourceHash, 'retry-file');
  assert.equal(await row.locator('[data-file-status]').textContent(), '已交给浏览器');
  assert.equal(recoveredStates[1].rows.find(row => row.id === receiverId).file.saveWarning, undefined);
  assert.equal(requests.filter(url => !url.endsWith('/worker.js')).length, 5);
  assert.equal(recoveredStates[1].downloads.filter(item => item.type === 'register').length, 5);
  assert.equal(recoveredStates[1].downloads.filter(item => item.type === 'remove').length, 5);
  await receiver.screenshot({ path: path.join(out, 'product-write-recovered.png') });
  report.receiveActions.push({ mode: 'write-failure-retry', states: recoveredStates, ...recovered, ...recoveredDisk });
  check('product-receive-write-failed-retry-new-identities-and-system-sha256');
  if (actionsOnly) return;
  if (deliveryOnly) {
    await verifyFileDeliveryRecovery({ source, receiver, current: { offer: retry.offer, messageId: retryId }, sourceHash: retrySourceHash,
      sourcePath: retrySourcePath, downloads, items, requests, report, stage, check, until, hashFile, out,
      sourceKeys, requestKeys, snapshots, recordFor, assertAttempt, waitAttempt, verifyDisk, completed });
    return;
  }
  if (receiveOnly) {
    await verifyFileReceiveRecovery({ source, receiver, current: { offer: retry.offer, messageId: retryId }, sourceHash: retrySourceHash,
      sourcePath: retrySourcePath, downloads, items, requests, report, stage, check, until, hashFile, out,
      sourceKeys, requestKeys, snapshots, recordFor, assertAttempt, waitAttempt, verifyDisk, completed });
    return;
  }
  if (sourceReadOnly) {
    await verifyFileSourceReadRecovery({ source, receiver, current: { offer: retry.offer, messageId: retryId }, sourceHash: retrySourceHash,
      downloads, items, requests, report, stage, check, until, hashFile, out,
      sourceKeys, requestKeys, snapshots, recordFor, assertAttempt, waitAttempt, verifyDisk, completed });
    return;
  }
  if (generationOnly) {
    await verifyFileGenerationRecovery({ source, receiver, offer: retry.offer, messageId: retryId, sourcePath: retrySourcePath, sourceHash: retrySourceHash,
      downloads, items, requests, report, stage, check, until, hashFile, out,
      sourceKeys, requestKeys, snapshots, recordFor, assertAttempt, waitAttempt, verifyDisk, completed });
    return;
  }
  if (!cancellationOnly && !admissionOnly && !closureOnly) await verifyRequestTimeouts({ source, receiver, row, receiverId, retryId, retryRow, sourceHash, downloads, items,
    sourceKeys, requestKeys, snapshots, recordFor, stable, assertAttempt, waitAttempt, verifyDisk, completed });
  if (timeoutsOnly) return;
  if (!admissionOnly && !closureOnly) await verifyWaitingCancellation({ source, receiver, row, receiverId, retryId, retryRow, sourceHash, downloads, items,
    sourceKeys, requestKeys, snapshots, recordFor, stable, assertAttempt, waitAttempt, verifyDisk, completed });
  if (cancellationOnly) return;
  if (!closureOnly) await verifyRequestAdmission({ source, receiver, row, receiverId, retryId, retryRow, sourceHash, sourceDirectory, downloads, items,
    sourceKeys, requestKeys, snapshots, recordFor, stable, assertAttempt, waitAttempt, verifyDisk, completed });
  if (admissionOnly) return;
  await verifySourceClosure({ source, receiver, row: retryRow, receiverId: retryId, previousOffer: retry.offer,
    sourcePath: retrySourcePath, sourceHash: retrySourceHash, downloads, items, requests, sourceKeys, requestKeys, snapshots, recordFor,
    assertAttempt, waitAttempt, verifyDisk, completed, closureOnly });
}

async function verifySourceClosure({ source, receiver, row, receiverId, previousOffer, sourcePath, sourceHash, downloads, items, requests,
  sourceKeys, requestKeys, snapshots, recordFor, assertAttempt, waitAttempt, verifyDisk, completed, closureOnly, round = 1 }) {
  const pages = [source, receiver], identity = Object.fromEntries(sourceKeys.map(key => [key, previousOffer[key]]));
  const before = await snapshots(), oldRecord = recordFor(before, receiverId);
  const senderMemberId = before[0].sources.find(item => item.sourceId === identity.sourceId).targets[0].memberId;
  const catalog = (page, memberId) => page.evaluate(memberId => {
    const catalog = window.__catalogOwner().rtc.files.catalog(memberId);
    return { local: catalog.localSources, remote: catalog.remoteSources, busy: catalog.busy };
  }, memberId);
  const catalogsBefore = await Promise.all([catalog(source, senderMemberId), catalog(receiver, oldRecord.memberId)]);
  const sourceRow = source.locator('[data-message-id=' + JSON.stringify('file-source:' + identity.sourceId) + ']');
  const completedBefore = await completed();
  const detail = { round, before, catalogsBefore, completedBefore };
  (report.sourceClosures ??= []).push(detail);
  const quiescent = () => Promise.all(pages.map(page => page.waitForFunction(() => window.__catalogOwner().fileActivity.size === 0
    && window.__catalogOwner().requestActivity.size === 0 && window.__downloadProbe.beforeUnload.size === 0
    && window.__catalogResources.usedBytes === 32 * 1024, null, { polling: 100 })));
  function unchangedContent(start, end) {
    for (const [index, state] of end.entries()) {
      for (const field of ['counters', 'binaryBytes', 'transfers', 'downloads', 'iframes']) assert.deepEqual(state[field], start[index][field], field);
      assert.ok(state.frames.slice(start[index].frames.length).every(frame =>
        ['file-source-close', 'file-source-add', 'file-source-ack'].includes(frame.type)));
    }
  }
  async function observeWriter() {
    await receiver.evaluate(() => {
      const probe = window.__downloadProbe, prototype = WritableStream.prototype, getWriter = prototype.getWriter;
      const state = probe.sourceClosureWriter = { captured: 0, releaseCalls: 0 };
      prototype.getWriter = function(...args) {
        prototype.getWriter = getWriter; const writer = Reflect.apply(getWriter, this, args); state.captured++;
        void writer.closed.then(() => { state.closed = true; state.closedAtMs = Date.now(); }, error => {
          state.closedError = error.name; state.closedAtMs = Date.now();
        });
        const release = writer.releaseLock;
        writer.releaseLock = function(...args) {
          writer.releaseLock = release; state.releaseCalls++;
          const value = Reflect.apply(release, this, args); state.releasedAtMs = Date.now(); return value;
        };
        return writer;
      };
    });
  }
  async function history() {
    const rows = await receiver.evaluate(() => window.__downloadProbe.closedSourceRows.map(previous => {
      const element = [...document.querySelectorAll('[data-message-id]')].find(row => row.dataset.messageId === previous.id);
      return { id: previous.id, sameRow: element === previous.element, sameTime: element?.querySelector('time')?.dateTime === previous.time,
        sameTransfer: element?.dataset.transferId === previous.transferId, phase: element?.dataset.filePhase,
        hint: element?.querySelector('[data-file-hint]')?.textContent,
        actions: [...(element?.querySelectorAll('button[data-action]') ?? [])].filter(button => !button.hidden).map(button => button.dataset.action) };
    }));
    assert.equal(rows.length, round);
    for (const state of rows) assert.deepEqual(state, { id: state.id, sameRow: true, sameTime: true, sameTransfer: true,
      phase: 'delivered', hint: '文件源已失效，请原发送者重新发送', actions: ['close-file'] });
    return rows;
  }
  async function closeFrames(start, end, closedIdentity) {
    const sent = end[0].frames.slice(start[0].frames.length).filter(frame => frame.type === 'file-source-close' && frame.direction === 'sent');
    assert.equal(sent.length, 1); const close = sent[0];
    for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence']) assert.equal(close[key], closedIdentity[key]);
    const received = end[1].frames.slice(start[1].frames.length).filter(frame => frame.type === 'file-source-close' && frame.direction === 'received');
    assert.equal(received.length, 1);
    for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence', 'catalogSequence']) assert.equal(received[0][key], close[key]);
    const ack = end[0].frames.slice(start[0].frames.length).filter(frame => frame.type === 'file-source-ack' && frame.direction === 'received');
    const sentAck = end[1].frames.slice(start[1].frames.length).filter(frame => frame.type === 'file-source-ack' && frame.direction === 'sent');
    assert.equal(ack.length, 1); assert.equal(sentAck.length, 1);
    for (const frame of [...ack, ...sentAck]) {
      assert.equal(frame.sourceGeneration, close.sourceGeneration); assert.equal(frame.catalogSequence, close.catalogSequence); assert.equal(frame.trusted, true);
    }
    assert.equal(close.trusted, true); assert.equal(received[0].trusted, true);
    return { close, received: received[0], ack: ack[0], sentAck: sentAck[0] };
  }
  stage('default:source-close-' + round);
  assert.equal(oldRecord.state, 'delivered'); assert.equal(oldRecord.transferId, previousOffer.transferId);
  await row.evaluate(element => {
    const probe = window.__downloadProbe;
    (probe.closedSourceRows ??= []).push({ id: element.dataset.messageId, element, time: element.querySelector('time')?.dateTime, transferId: element.dataset.transferId });
    probe.sourceClosureFrame ??= document.querySelector('[data-transfer-download]');
  });
  await source.evaluate(sourceId => {
    const owner = window.__catalogOwner(), close = owner.fileSender.close;
    owner.fileSender.close = function(id) {
      const result = Reflect.apply(close, this, [id]);
      if (id === sourceId) {
        owner.fileSender.close = close;
        window.__downloadProbe.closedSource = { snapshot: owner.fileSender.get(id), controllerHasSource: owner.fileSources.has(id) };
      }
      return result;
    };
  }, identity.sourceId);
  await source.bringToFront(); await sourceRow.getByRole('button', { name: '关闭文件', exact: true }).click();
  await sourceRow.waitFor({ state: 'detached' });
  await row.getByText('文件源已失效，请原发送者重新发送', { exact: true }).waitFor();
  await source.waitForFunction(id => !window.__catalogOwner().fileSender.get(id), identity.sourceId, { polling: 100 });
  await receiver.waitForFunction(id => !window.__catalogOwner().fileReceiver.records().some(record => record.source.sourceId === id), identity.sourceId, { polling: 100 });
  await quiescent();
  const afterClose = await snapshots(); unchangedContent(before, afterClose);
  const closed = await source.evaluate(() => ({ ...window.__downloadProbe.closedSource, click: window.__downloadProbe.clicks.at(-1) }));
  assert.equal(closed.controllerHasSource, false); assert.equal(closed.snapshot.hasSource, false); assert.equal(closed.snapshot.closing, true);
  assert.deepEqual({ action: closed.click.action, trusted: closed.click.trusted, active: closed.click.active }, { action: 'close-file', trusted: true, active: true });
  const wire = await closeFrames(before, afterClose, identity);
  const catalogsClosed = await Promise.all([catalog(source, senderMemberId), catalog(receiver, oldRecord.memberId)]);
  assert.deepEqual(catalogsClosed[0].local, catalogsBefore[0].local.filter(item => item.sourceId !== identity.sourceId));
  assert.deepEqual(catalogsClosed[1].remote, catalogsBefore[1].remote.filter(item => item.sourceId !== identity.sourceId));
  assert.equal(catalogsClosed[0].busy, false);
  assert.deepEqual(afterClose[0].sources, before[0].sources.filter(item => item.sourceId !== identity.sourceId));
  assert.deepEqual(afterClose[1].received, before[1].received.filter(item => item.source.sourceId !== identity.sourceId));
  detail.historyAfterClose = await history();
  assert.equal(await row.getByRole('button', { name: '再次下载文件', exact: true }).count(), 0);
  // This is an owner admission assertion, separate from the absent UI action.
  const localAdmission = await receiver.evaluate(({ memberId, identity }) => {
    let preparations = 0;
    try { window.__catalogOwner().fileReceiver.select(memberId, identity, () => { preparations++; throw new Error('Unexpected preparation'); }); return { admitted: true, preparations }; }
    catch (error) { return { admitted: false, name: error.name, preparations }; }
  }, { memberId: oldRecord.memberId, identity });
  assert.deepEqual(localAdmission, { admitted: false, name: 'InvalidStateError', preparations: 0 });
  unchangedContent(afterClose, await snapshots()); assert.deepEqual(await completed(), completedBefore);
  Object.assign(detail, { closed, wire, afterClose, catalogsClosed, localAdmission });
  if ([1, 13].includes(round)) await receiver.screenshot({ path: path.join(out, 'product-source-closed-' + round + '.png') });
  check('product-source-close-ack-reclaims-directory-preserves-delivery-and-rejects-new-admission', { round });

  stage('default:source-reselect-' + round);
  await source.bringToFront(); await source.getByLabel('选择文件', { exact: true }).setInputFiles(sourcePath);
  await source.getByRole('button', { name: '发送', exact: true }).click();
  const availableRow = receiver.locator('[data-direction=receive][data-file-phase=available]').last();
  await availableRow.waitFor(); const messageId = await availableRow.getAttribute('data-message-id'); assert.notEqual(messageId, receiverId);
  const incoming = receiver.locator('[data-message-id=' + JSON.stringify(messageId) + ']');
  await source.waitForFunction(() => [...window.__catalogOwner().fileSources.keys()].every(id =>
    window.__catalogOwner().fileSender.get(id).targets.every(target => target.notification === 'notified')), null, { polling: 100 });
  const available = await snapshots(), newRecord = recordFor(available, messageId), newIdentity = newRecord.source;
  unchangedContent(afterClose, available);
  assert.notEqual(newIdentity.sourceId, identity.sourceId); assert.ok(newIdentity.sourceSequence > identity.sourceSequence);
  for (const key of ['sourceGeneration', 'name', 'sizeBytes', 'mediaType']) assert.equal(newIdentity[key], identity[key]);
  assert.equal(newRecord.state, 'idle'); assert.equal(newRecord.available, true); assert.equal(newRecord.cleanup, 'none');
  for (const key of ['intentId', 'request', 'transferId']) assert.equal(newRecord[key], undefined);
  const add = available[1].frames.slice(afterClose[1].frames.length).filter(frame => frame.type === 'file-source-add' && frame.direction === 'received');
  assert.equal(add.length, 1); for (const key of sourceKeys) assert.equal(add[0][key], newIdentity[key]);
  const addAck = available[0].frames.slice(afterClose[0].frames.length).filter(frame => frame.type === 'file-source-ack' && frame.direction === 'received');
  assert.equal(addAck.length, 1); assert.equal(addAck[0].catalogSequence, add[0].catalogSequence); assert.equal(addAck[0].sourceGeneration, newIdentity.sourceGeneration);
  const catalogsAvailable = await Promise.all([catalog(source, senderMemberId), catalog(receiver, oldRecord.memberId)]);
  assert.equal(catalogsAvailable[0].local.length, catalogsBefore[0].local.length);
  assert.equal(catalogsAvailable[1].remote.length, catalogsBefore[1].remote.length);
  assert.equal(available[0].sources.length, before[0].sources.length); assert.equal(available[1].received.length, before[1].received.length);
  Object.assign(detail, { available, newIdentity, add: add[0], addAck: addAck[0], catalogsAvailable });
  check('product-reselected-new-directory-ack-and-zero-content-before-explicit-choice', { round });
  await observeWriter(); await receiver.bringToFront();
  const accept = incoming.getByRole('button', { name: '接收文件', exact: true });
  if (round % 2) await accept.click(); else { await accept.focus(); await accept.press('Enter'); }
  const delivered = await waitAttempt(messageId, oldRecord), attempt = assertAttempt(delivered, messageId, newIdentity, oldRecord);
  assert.equal(before[1].downloads.some(item => item.token === attempt.register.token), false);
  const disk = await verifyDisk('default-reselected-source-' + round, attempt, completedBefore, sourceHash, 'accept-file');
  const writer = await receiver.evaluate(() => window.__downloadProbe.sourceClosureWriter);
  assert.equal(writer.captured, 1); assert.equal(writer.closed, true); assert.equal(writer.closedError, undefined);
  assert.equal(writer.releaseCalls, 1); assert.ok(writer.releasedAtMs >= writer.closedAtMs);
  const frame = await receiver.evaluate(() => ({ count: document.querySelectorAll('[data-transfer-download]').length,
    same: document.querySelector('[data-transfer-download]') === window.__downloadProbe.sourceClosureFrame,
    src: document.querySelector('[data-transfer-download]')?.getAttribute('src') }));
  assert.equal(frame.count, 1); assert.equal(frame.same, true); assert.ok(frame.src.includes(attempt.register.token));
  assert.equal(delivered[0].sources.length, before[0].sources.length); assert.equal(delivered[1].received.length, before[1].received.length);
  assert.deepEqual(delivered[0].sources.filter(item => item.sourceId !== newIdentity.sourceId), afterClose[0].sources);
  assert.deepEqual(delivered[1].received.filter(item => item.source.sourceId !== newIdentity.sourceId), afterClose[1].received);
  assert.deepEqual(await completed(), [...completedBefore, disk.browserItem.id].sort());
  Object.assign(detail, { delivered, attempt, disk, writer, frame, historyAfterDownload: await history(), messageId });
  if ([1, 13].includes(round)) await receiver.screenshot({ path: path.join(out, 'product-source-reselected-' + round + '.png') });
  for (const [index, page] of pages.entries()) {
    const text = 'source-close-' + round + '-text-' + index;
    await page.bringToFront(); await page.getByLabel('输入消息', { exact: true }).fill(text);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await pages[1 - index].getByText(text, { exact: true }).waitFor();
    await page.waitForFunction(text => window.__catalogOwner().view.messages.some(message => message.text === text
      && message.textReceipt?.recipients.length === 1 && message.textReceipt.recipients.every(target => target.status === 'confirmed')), text, { polling: 100 });
    const receipt = await page.evaluate(text => window.__catalogOwner().view.messages.find(message => message.text === text).textReceipt, text);
    (report.textReceipts ??= []).push({ mode: 'source-close-' + round, index, message: text, receipt });
  }
  check('product-reselected-source-system-sha256-writer-slot-reuse-history-and-bidirectional-ack', { round });
  const offer = attempt.offer;
  if (round < 13) return verifySourceClosure({ source, receiver, row: incoming, receiverId: messageId,
    previousOffer: offer, sourcePath, sourceHash, downloads, items, requests, sourceKeys, requestKeys, snapshots, recordFor,
    assertAttempt, waitAttempt, verifyDisk, completed, closureOnly, round: round + 1 });
  await verifySourceCloseRace({ source, receiver, sourcePath, sourceKeys, requestKeys, snapshots, recordFor, completed, downloads,
    observeWriter, quiescent, catalog, closeFrames, senderMemberId, receiverMemberId: oldRecord.memberId });
  report.sourceCloseRace.historyAfterReclaim = await history();
  if (closureOnly) return;
  const current = await verifyFileGenerationRecovery({ source, receiver, offer, messageId, sourcePath, sourceHash,
    downloads, items, requests, report, stage, check, until, hashFile, out,
    sourceKeys, requestKeys, snapshots, recordFor, assertAttempt, waitAttempt, verifyDisk, completed });
  const readable = await verifyFileSourceReadRecovery({ source, receiver, current, sourceHash,
    downloads, items, requests, report, stage, check, until, hashFile, out,
    sourceKeys, requestKeys, snapshots, recordFor, assertAttempt, waitAttempt, verifyDisk, completed });
  const received = await verifyFileReceiveRecovery({ source, receiver, current: readable, sourceHash, sourcePath,
    downloads, items, requests, report, stage, check, until, hashFile, out,
    sourceKeys, requestKeys, snapshots, recordFor, assertAttempt, waitAttempt, verifyDisk, completed });
  await verifyFileDeliveryRecovery({ source, receiver, current: received, sourceHash, sourcePath,
    downloads, items, requests, report, stage, check, until, hashFile, out,
    sourceKeys, requestKeys, snapshots, recordFor, assertAttempt, waitAttempt, verifyDisk, completed });
}

async function verifySourceCloseRace({ source, receiver, sourcePath, sourceKeys, requestKeys, snapshots, recordFor, completed, downloads,
  observeWriter, quiescent, catalog, closeFrames, senderMemberId, receiverMemberId }) {
  stage('default:source-close-race');
  const baseline = await snapshots(), completedBefore = await completed();
  await source.bringToFront(); await source.getByLabel('选择文件', { exact: true }).setInputFiles(sourcePath);
  await source.getByRole('button', { name: '发送', exact: true }).click();
  const availableRow = receiver.locator('[data-direction=receive][data-file-phase=available]').last(); await availableRow.waitFor();
  const messageId = await availableRow.getAttribute('data-message-id');
  const row = receiver.locator('[data-message-id=' + JSON.stringify(messageId) + ']');
  await source.waitForFunction(() => [...window.__catalogOwner().fileSources.keys()].every(id =>
    window.__catalogOwner().fileSender.get(id).targets.every(target => target.notification === 'notified')), null, { polling: 100 });
  const before = await snapshots(), record = recordFor(before, messageId), identity = record.source;
  const entry = report.sourceCloseRace = { messageId, before, completedBefore,
    scope: 'One original close send is deferred before native RTC delivery; all request/reject frames are real. The receiver still owns the acknowledged directory when it explicitly chooses the file. The original close is then forwarded unchanged and acknowledged.' };
  assert.equal(record.state, 'idle'); assert.equal(record.available, true);
  await source.evaluate(sourceId => {
    const probe = window.__downloadProbe, channel = probe.channels.find(channel => channel.label === 'transfer-file-v1' && channel.readyState === 'open');
    const send = channel.send; let held;
    const gate = probe.sourceCloseGate = { calls: 0 };
    channel.send = function(data) {
      const frame = typeof data === 'string' ? JSON.parse(data) : null;
      if (!held && frame?.type === 'file-source-close' && frame.sourceId === sourceId) {
        held = data; gate.calls++; gate.frame = frame; gate.heldAtMs = Date.now(); return;
      }
      return Reflect.apply(send, this, [data]);
    };
    probe.releaseSourceClose = () => {
      channel.send = send;
      if (held) { const data = held; held = undefined; Reflect.apply(send, channel, [data]); gate.releasedAtMs = Date.now(); }
    };
  }, identity.sourceId);
  try {
    const sourceRow = source.locator('[data-message-id=' + JSON.stringify('file-source:' + identity.sourceId) + ']');
    await sourceRow.getByRole('button', { name: '关闭文件', exact: true }).click(); await sourceRow.waitFor({ state: 'detached' });
    const local = await source.evaluate(({ sourceId, memberId }) => {
      const owner = window.__catalogOwner(), catalog = owner.rtc.files.catalog(memberId);
      return { snapshot: owner.fileSender.get(sourceId), catalog: catalog.localSources, busy: catalog.busy,
        gate: window.__downloadProbe.sourceCloseGate, click: window.__downloadProbe.clicks.at(-1) };
    }, { sourceId: identity.sourceId, memberId: senderMemberId });
    assert.equal(local.snapshot.hasSource, false); assert.equal(local.snapshot.closing, true);
    assert.equal(local.busy, true); assert.equal(local.gate.calls, 1); assert.equal(local.gate.releasedAtMs, undefined);
    assert.ok(local.catalog.some(item => item.sourceId === identity.sourceId));
    assert.deepEqual({ action: local.click.action, trusted: local.click.trusted, active: local.click.active }, { action: 'close-file', trusted: true, active: true });
    const pending = await snapshots(); assert.deepEqual(recordFor(pending, messageId), record);
    assert.equal(pending[1].frames.some(frame => frame.type === 'file-source-close' && frame.sourceId === identity.sourceId), false);
    assert.ok((await catalog(receiver, receiverMemberId)).remote.some(item => item.sourceId === identity.sourceId));
    await observeWriter(); await receiver.bringToFront(); await row.getByRole('button', { name: '接收文件', exact: true }).click();
    await receiver.waitForFunction(sourceId => window.__catalogOwner().fileReceiver.records().some(item => item.source.sourceId === sourceId
      && item.state === 'rejected' && item.reason === 'unavailable' && item.cleanup === 'complete'), identity.sourceId, { polling: 100 });
    await quiescent();
    const rejected = await snapshots(), denied = recordFor(rejected, messageId);
    assert.equal(denied.available, true); assert.equal(denied.transferId, undefined); assert.ok(denied.intentId && denied.request);
    const remote = rejected[0].frames.slice(before[0].frames.length), received = rejected[1].frames.slice(before[1].frames.length);
    assert.deepEqual(remote.map(frame => [frame.type, frame.direction]), [['file-source-request', 'received'], ['file-source-reject', 'sent']]);
    assert.deepEqual(received.map(frame => [frame.type, frame.direction]), [['file-source-request', 'sent'], ['file-source-reject', 'received']]);
    for (const frames of [remote, received]) for (const frame of frames) {
      assert.equal(frame.trusted, true); for (const key of requestKeys) assert.equal(frame[key], denied.request[key], key);
    }
    for (const key of sourceKeys) assert.equal(denied.request[key], identity[key]);
    assert.equal(remote[1].reason, 'unavailable'); assert.equal(received[1].reason, 'unavailable');
    assert.ok(denied.request.requestSequence > before[1].frames.findLast(frame => frame.type === 'file-source-request' && frame.direction === 'sent').requestSequence);
    for (const [index, state] of rejected.entries()) {
      assert.equal(state.binaryBytes, before[index].binaryBytes); assert.deepEqual(state.transfers, before[index].transfers);
      for (const counter of ['slices', 'wholeReads', 'integrity']) assert.equal(state.counters[counter], before[index].counters[counter]);
    }
    assert.equal(rejected[0].counters.sinks, before[0].counters.sinks);
    assert.equal(rejected[1].counters.sinks, before[1].counters.sinks + 1);
    assert.equal(rejected[1].iframes, before[1].iframes);
    assert.equal(before[1].frames.some(frame => frame.requestId === denied.request.requestId), false);
    assert.equal(denied.request.requestGeneration, before[1].frames.find(frame => frame.type === 'file-hello' && frame.direction === 'sent').generation);
    const messages = rejected[1].downloads.slice(before[1].downloads.length);
    assert.equal(messages.length, 2); const token = messages[0].token;
    assert.deepEqual(messages.map(({ type, token }) => ({ type, token })), ['register', 'remove'].map(type => ({ type, token })));
    assert.equal(before[1].downloads.some(item => item.token === token), false);
    const writer = await receiver.evaluate(() => window.__downloadProbe.sourceClosureWriter);
    assert.equal(writer.captured, 1); assert.equal(writer.closedError, 'AbortError'); assert.equal(writer.releaseCalls, 1);
    assert.ok(writer.releasedAtMs >= writer.closedAtMs);
    assert.equal(await receiver.evaluate(() => document.querySelector('[data-transfer-download]').getAttribute('src')), 'about:blank');
    const click = await receiver.evaluate(() => window.__downloadProbe.clicks.at(-1));
    assert.deepEqual({ action: click.action, trusted: click.trusted, active: click.active }, { action: 'accept-file', trusted: true, active: true });
    assert.deepEqual(await completed(), completedBefore);
    Object.assign(entry, { local, pending, rejected, denied, remote, received, token, writer, click });
    await receiver.screenshot({ path: path.join(out, 'product-source-close-race-rejected.png') });
    check('product-in-flight-source-close-real-unavailable-request-reject-and-zero-payload');
  } finally { await source.evaluate(() => window.__downloadProbe.releaseSourceClose()); }
  await source.waitForFunction(id => !window.__catalogOwner().fileSender.get(id), identity.sourceId, { polling: 100 });
  await receiver.waitForFunction(id => !window.__catalogOwner().fileReceiver.records().some(item => item.source.sourceId === id), identity.sourceId, { polling: 100 });
  await quiescent(); const after = await snapshots();
  const wire = await closeFrames(before, after, identity);
  const gate = await source.evaluate(() => window.__downloadProbe.sourceCloseGate);
  assert.deepEqual(Object.fromEntries(Object.keys(gate.frame).map(key => [key, wire.close[key]])), gate.frame);
  assert.ok(gate.releasedAtMs >= entry.remote[1].atMs); assert.ok(wire.close.atMs >= entry.remote[1].atMs);
  assert.equal((await catalog(source, senderMemberId)).local.some(item => item.sourceId === identity.sourceId), false);
  assert.equal((await catalog(receiver, receiverMemberId)).remote.some(item => item.sourceId === identity.sourceId), false);
  assert.deepEqual(after[0].sources, baseline[0].sources); assert.deepEqual(after[1].received, baseline[1].received);
  await row.getByText('文件源已失效，请原发送者重新发送', { exact: true }).waitFor();
  assert.equal(await row.getByRole('button', { name: '重试接收文件', exact: true }).count(), 0);
  const physical = await inspectPhysicalDownloads(downloads); assert.equal(physical.length, completedBefore.length);
  assert.ok(physical.every(file => !file.error && file.sha256)); assert.deepEqual(await completed(), completedBefore);
  Object.assign(entry, { after, wire, gate, physical });
  await receiver.screenshot({ path: path.join(out, 'product-source-close-race-reclaimed.png') });
  check('product-held-close-forwarded-unchanged-acknowledged-and-directory-reclaimed');
}


async function verifyRequestAdmission({ source, receiver, row, receiverId, retryId, retryRow, sourceHash, sourceDirectory, downloads, items,
  sourceKeys, requestKeys, snapshots, recordFor, stable, assertAttempt, waitAttempt, verifyDisk, completed }) {
  const pages = [source, receiver], attempts = report.admissionAttempts = [];
  const rowFor = id => receiver.locator('[data-message-id=' + JSON.stringify(id) + ']');
  const quiescent = page => page.waitForFunction(() => window.__catalogOwner().fileActivity.size === 0
    && window.__catalogOwner().requestActivity.size === 0 && window.__downloadProbe.beforeUnload.size === 0
    && window.__catalogResources.usedBytes === 32 * 1024, null, { polling: 100 });
  const sourceTarget = (states, identity) => states[0].sources.find(item => item.sourceId === identity.sourceId).targets[0];
  async function observePreparation() {
    await receiver.evaluate(() => {
      const probe = window.__downloadProbe, owner = window.__catalogOwner();
      const fault = probe.admissionFault = { writer: { captured: 0, releaseCalls: 0 }, changes: [] };
      const changed = owner.fileReceiver.requestChanged;
      owner.fileReceiver.requestChanged = function(memberId, event) {
        fault.changes.push({ ...event, monotonicMs: performance.now(), atMs: Date.now() });
        return Reflect.apply(changed, this, [memberId, event]);
      };
      const prototype = WritableStream.prototype, getWriter = prototype.getWriter;
      const content = owner.rtc.files.content(owner.fileReceiver.records()[0].memberId), request = content.request;
      content.request = function(...args) {
        fault.requestStart = { monotonicMs: performance.now(), atMs: Date.now() };
        return Reflect.apply(request, this, args);
      };
      const restore = () => { owner.fileReceiver.requestChanged = changed; prototype.getWriter = getWriter; content.request = request; };
      probe.restoreAdmissionObserver = restore;
      prototype.getWriter = function(...args) {
        prototype.getWriter = getWriter;
        const writer = Reflect.apply(getWriter, this, args); fault.writer.captured++;
        void writer.closed.then(() => { fault.writer.closed = true; }, error => {
          fault.writer.closedError = error.name; fault.writer.closedAtMs = Date.now();
        });
        const release = writer.releaseLock;
        writer.releaseLock = function(...args) {
          writer.releaseLock = release; fault.writer.releaseCalls++;
          const result = Reflect.apply(release, this, args); fault.writer.releasedAtMs = Date.now(); return result;
        };
        return writer;
      };
    });
  }
  async function assertStoppedPreparation(before, after, entry) {
    const fault = await receiver.evaluate(() => window.__downloadProbe.admissionFault);
    const messages = after[1].downloads.slice(before[1].downloads.length);
    assert.equal(messages.length, 2); const token = messages[0].token;
    assert.deepEqual(messages.map(({ type, token }) => ({ type, token })), ['register', 'remove'].map(type => ({ type, token })));
    assert.equal(before[1].downloads.some(item => item.token === token), false);
    assert.equal(fault.writer.captured, 1); assert.equal(fault.writer.closedError, 'AbortError');
    assert.equal(fault.writer.releaseCalls, 1); assert.ok(fault.writer.releasedAtMs >= fault.writer.closedAtMs);
    assert.equal(after[1].iframes, before[1].iframes);
    assert.equal(await receiver.evaluate(() => [...document.querySelectorAll('[data-transfer-download]')]
      .every(frame => frame.getAttribute('src') === 'about:blank')), true);
    assert.equal(after[1].counters.sinks, before[1].counters.sinks + 1);
    for (const [index, state] of after.entries()) {
      assert.equal(state.binaryBytes, before[index].binaryBytes);
      assert.equal(state.counters.wholeReads, 0);
      assert.equal(state.frames.filter(frame => frame.type === 'file-delivered').length,
        before[index].frames.filter(frame => frame.type === 'file-delivered').length);
    }
    assert.deepEqual(await completed(), entry.completedBefore);
    const physicalTargets = await inspectPhysicalDownloads(downloads);
    assert.equal(physicalTargets.length, entry.completedBefore.length);
    assert.ok(physicalTargets.every(file => !file.error && file.sha256));
    Object.assign(entry, { token, fault, physicalTargets, browserItems: await items() });
    await receiver.evaluate(() => window.__downloadProbe.restoreAdmissionObserver());
  }
  async function assertUnrelated(before, after) {
    assert.deepEqual(recordFor(after, retryId), recordFor(before, retryId));
    for (const [element, key] of [[row, 'originalRow'], [retryRow, 'retryRow']])
      assert.deepEqual(await element.evaluate(stable, key), { row: true, time: true });
    for (const page of pages) {
      const state = await page.evaluate(() => ({ failures: window.__downloadProbe.channelFailures,
        channels: window.__downloadProbe.channels.map(channel => ({ label: channel.label, state: channel.readyState })),
        capabilities: [...window.__catalogOwner().fileCapabilities] }));
      assert.deepEqual(state.failures, []); assert.ok(state.channels.every(channel => channel.state === 'open'));
      assert.ok(state.capabilities.every(([, capability]) => capability.ready));
    }
  }
  async function recover(entry, previous) {
    stage('default:admission-recover-' + entry.reason);
    const before = await snapshots(), completedBefore = await completed();
    await observePreparation();
    await receiver.bringToFront(); const retry = row.getByRole('button', { name: '重试接收文件', exact: true });
    await retry.focus(); await retry.press('Enter');
    const after = await waitAttempt(receiverId, previous);
    const attempt = assertAttempt(after, receiverId, previous.source, previous);
    assert.equal(before[1].downloads.some(item => item.token === attempt.register.token), false);
    const disk = await verifyDisk('default-' + entry.reason + '-retry', attempt, completedBefore, sourceHash, 'retry-file');
    await assertUnrelated(before, after);
    assert.deepEqual(after[0].sources.filter(item => item.sourceId !== previous.source.sourceId),
      before[0].sources.filter(item => item.sourceId !== previous.source.sourceId));
    const fault = await receiver.evaluate(() => window.__downloadProbe.admissionFault);
    assert.equal(fault.writer.captured, 1); assert.equal(fault.writer.closed, true); assert.equal(fault.writer.releaseCalls, 1);
    assert.equal(fault.writer.closedError, undefined);
    assert.deepEqual(fault.changes.map(event => event.state), ['sent', 'offered']);
    const frameUrls = await receiver.evaluate(() => [...document.querySelectorAll('[data-transfer-download]')].map(frame => frame.src));
    assert.equal(frameUrls.length, before[1].iframes);
    assert.equal(frameUrls.filter(url => new URL(url).pathname === '/transfer/download/' + attempt.register.token).length, 1);
    // Completed navigation is retained in the reusable slot while Chrome finalizes.
    // Only aborted preparation must revoke its iframe URL to about:blank.
    await receiver.evaluate(() => window.__downloadProbe.restoreAdmissionObserver());
    Object.assign(entry, { recovered: after, recovery: attempt, recoveryWriter: fault, frameUrls, disk });
    await receiver.screenshot({ path: path.join(out, 'product-admission-' + entry.reason + '-recovered.png') });
    check('product-' + entry.reason + '-trusted-retry-new-identities-and-system-sha256');
  }

  stage('default:request-busy-occupancy');
  const blockerPath = path.join(sourceDirectory, 'product-busy-occupant.bin');
  await writeFixture(blockerPath, 32771, 31);
  const beforePublish = await snapshots();
  await source.bringToFront(); await source.getByLabel('选择文件', { exact: true }).setInputFiles(blockerPath);
  await source.getByRole('button', { name: '发送', exact: true }).click();
  const blockerId = await until(async () => (await snapshotFileProduct(receiver)).rows
    .find(row => row.file.name === 'product-busy-occupant.bin')?.id);
  const blocker = rowFor(blockerId), published = await snapshots();
  const identity = recordFor(published, blockerId).source;
  assert.equal(recordFor(published, blockerId).state, 'idle');
  for (const [index, state] of published.entries()) {
    assert.deepEqual(state.counters, beforePublish[index].counters);
    assert.equal(state.downloads.length, beforePublish[index].downloads.length);
    assert.equal(state.frames.filter(frame => frame.type === 'file-offer' && frame.sourceId === identity.sourceId).length, 0);
  }
  const occupancy = { reason: 'local-admission', before: published, completedBefore: await completed() }; attempts.push(occupancy);
  // Hold only the result of one REAL sliced-Blob read. Cancellation must retain
  // the native outgoing task/reservation until this exact result is returned.
  await source.evaluate(() => {
    const prototype = Blob.prototype, read = prototype.arrayBuffer;
    const fault = window.__downloadProbe.busyRead = { calls: 0 };
    let release; const gate = new Promise(resolve => { release = resolve; });
    window.__downloadProbe.releaseBusyRead = () => { fault.releasedAtMs = Date.now(); release(); };
    prototype.arrayBuffer = function(...args) {
      prototype.arrayBuffer = read; Object.assign(fault, { calls: 1, restored: true, sizeBytes: this.size, startedAtMs: Date.now() });
      return Reflect.apply(read, this, args).then(async buffer => {
        fault.nativeResolvedAtMs = Date.now(); fault.nativeBytes = buffer.byteLength;
        await gate; fault.returnedAtMs = Date.now(); return buffer;
      });
    };
    window.__downloadProbe.restoreBusyRead = () => { prototype.arrayBuffer = read; window.__downloadProbe.releaseBusyRead(); };
  });
  try {
    await observePreparation(); await receiver.bringToFront();
    await blocker.getByRole('button', { name: '接收文件', exact: true }).click();
    await source.waitForFunction(() => window.__downloadProbe.busyRead.nativeBytes === 32771, null, { polling: 100 });
    const active = await snapshots(), selected = recordFor(active, blockerId);
    Object.assign(occupancy, { active, selected });
    assert.equal(selected.state, 'transferring'); assert.ok(selected.intentId && selected.request && selected.transferId);
    for (const key of sourceKeys) assert.equal(selected.source[key], identity[key], key);
    for (const [index, state] of active.entries()) {
      const request = state.frames.filter(frame => frame.type === 'file-source-request' && frame.requestId === selected.request.requestId);
      const offer = state.frames.filter(frame => frame.type === 'file-offer' && frame.transferId === selected.transferId);
      assert.equal(request.length, 1); assert.equal(offer.length, 1);
      for (const key of requestKeys) { assert.equal(request[0][key], selected.request[key], key); assert.equal(offer[0][key], selected.request[key], key); }
      assert.equal(state.binaryBytes, published[index].binaryBytes);
      assert.ok(state.fileActivity > 0 && state.protecting > 0 && state.reservedBytes > 32 * 1024);
    }
    assert.equal(sourceTarget(active, identity).content, 'transferring');
    stage('default:local-second-selection-blocked');
    const second = row.getByRole('button', { name: '再次下载文件', exact: true });
    assert.equal(await second.isDisabled(), true);
    const clickCount = await receiver.evaluate(() => {
      document.addEventListener('pointerdown', event => { window.__downloadProbe.blockedPointer = {
        trusted: event.isTrusted, disabled: event.target.closest('button')?.disabled,
        action: event.target.closest('button')?.dataset.action }; }, { capture: true, once: true });
      return window.__downloadProbe.clicks.length;
    });
    await second.scrollIntoViewIfNeeded(); const bounds = await second.boundingBox(); assert.ok(bounds);
    await receiver.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    assert.equal(await receiver.evaluate(() => window.__downloadProbe.clicks.length), clickCount);
    const blockedPointer = await receiver.evaluate(() => window.__downloadProbe.blockedPointer);
    assert.deepEqual(blockedPointer, { trusted: true, disabled: true, action: 'redownload-file' });
    occupancy.blockedPointer = blockedPointer;
    // The UI is disabled; separately exercise the real owner's guard without
    // replacing prepare or asserting this direct call is a trusted user action.
    const localError = await receiver.evaluate(sourceId => {
      const owner = window.__catalogOwner(), record = owner.fileReceiver.records().find(record => record.source.sourceId === sourceId);
      try { owner.fileReceiver.select(record.memberId, record.source); return null; }
      catch (error) { return { name: error.name, message: error.message }; }
    }, recordFor(active, receiverId).source.sourceId);
    assert.deepEqual(localError, { name: 'InvalidStateError', message: 'File receiver is busy' });
    const blocked = await snapshots(); Object.assign(occupancy, { blocked, localError });
    assert.deepEqual(blocked[1].received, active[1].received);
    for (const [index, state] of blocked.entries()) {
      assert.deepEqual(state.counters, active[index].counters); assert.deepEqual(state.downloads, active[index].downloads);
      assert.equal(state.frames.filter(frame => frame.type === 'file-source-request').length,
        active[index].frames.filter(frame => frame.type === 'file-source-request').length);
      assert.equal(state.frames.filter(frame => frame.type === 'file-source-reject').length,
        active[index].frames.filter(frame => frame.type === 'file-source-reject').length);
      assert.equal(state.binaryBytes, active[index].binaryBytes);
    }
    await assertUnrelated(active, blocked);
    await receiver.screenshot({ path: path.join(out, 'product-admission-local-blocked.png') });
    check('product-local-busy-disables-second-choice-and-owner-rejects-before-new-intent-prepare-request');

    stage('default:busy-cancel-retains-sender-read-cleanup');
    await blocker.getByRole('button', { name: '取消接收', exact: true }).click();
    await quiescent(receiver);
    await source.waitForFunction(sourceId => window.__catalogOwner().fileSender.get(sourceId).targets[0].cleanup === 'pending', identity.sourceId, { polling: 100 });
    const cancelled = await snapshots(); Object.assign(occupancy, { cancelled });
    const stopped = recordFor(cancelled, blockerId), oldTarget = sourceTarget(cancelled, identity);
    assert.equal(stopped.state, 'cancelled'); assert.equal(stopped.cleanup, 'complete'); assert.equal(stopped.writtenBytes, 0);
    assert.equal(oldTarget.content, 'cancelled'); assert.equal(oldTarget.cleanup, 'pending');
    assert.ok(cancelled[0].fileActivity > 0 && cancelled[0].protecting > 0 && cancelled[0].reservedBytes > 32 * 1024);
    for (const state of cancelled) {
      const cancel = state.frames.filter(frame => frame.type === 'file-cancel' && frame.transferId === selected.transferId);
      assert.equal(cancel.length, 1); assert.equal(cancel[0].reason, 'cancelled');
    }
    await assertStoppedPreparation(published, cancelled, occupancy);
    assert.equal(await second.isEnabled(), true);
    stage('default:remote-real-busy');
    const busy = { reason: 'busy', before: cancelled, completedBefore: await completed() }; attempts.push(busy);
    await observePreparation(); await second.click(); await quiescent(receiver);
    const rejected = await snapshots(), denied = recordFor(rejected, receiverId);
    Object.assign(busy, { rejected, denied });
    assert.equal(denied.state, 'rejected'); assert.equal(denied.reason, 'busy'); assert.equal(denied.cleanup, 'complete');
    assert.ok(denied.intentId && denied.request); assert.equal(denied.transferId, undefined); assert.equal(denied.available, true);
    assert.equal(denied.failureStage, undefined); assert.equal(denied.errorName, undefined);
    const previous = recordFor(cancelled, receiverId);
    assert.notEqual(denied.intentId, previous.intentId); assert.notEqual(denied.request.requestId, previous.request.requestId);
    assert.ok(denied.request.requestSequence > previous.request.requestSequence);
    for (const [index, state] of rejected.entries()) {
      const request = state.frames.filter(frame => frame.type === 'file-source-request' && frame.requestId === denied.request.requestId);
      const reject = state.frames.filter(frame => frame.type === 'file-source-reject' && frame.requestId === denied.request.requestId);
      assert.equal(request.length, 1); assert.equal(reject.length, 1); assert.equal(reject[0].reason, 'busy');
      assert.equal(reject[0].direction, index ? 'received' : 'sent');
      for (const key of requestKeys) { assert.equal(request[0][key], denied.request[key], key); assert.equal(reject[0][key], denied.request[key], key); }
      assert.equal(state.frames.filter(frame => frame.type === 'file-offer' && frame.requestId === denied.request.requestId).length, 0);
      assert.deepEqual(state.counters, { ...cancelled[index].counters, sinks: cancelled[index].counters.sinks + (index ? 1 : 0) });
    }
    assert.deepEqual(rejected[0].sources, cancelled[0].sources);
    assert.ok(rejected[0].protecting > 0 && rejected[0].reservedBytes > 32 * 1024);
    busy.heldRead = await source.evaluate(() => window.__downloadProbe.busyRead);
    assert.equal(busy.heldRead.returnedAtMs, undefined); assert.equal(busy.heldRead.releasedAtMs, undefined);
    assert.equal(await row.locator('[data-file-hint]').textContent(), '原发送者正在处理其他文件，请稍后重试');
    await assertStoppedPreparation(cancelled, rejected, busy); await assertUnrelated(cancelled, rejected);
    assert.deepEqual(busy.fault.changes.map(event => event.state), ['sent', 'rejected']);
    await receiver.screenshot({ path: path.join(out, 'product-admission-remote-busy.png') });
    check('product-remote-native-busy-full-request-and-reject-zero-content-while-old-cleanup-retained');
    await source.evaluate(() => window.__downloadProbe.releaseBusyRead()); await quiescent(source);
    const released = await snapshots(), read = await source.evaluate(() => window.__downloadProbe.busyRead);
    Object.assign(busy, { released, read });
    assert.equal(read.calls, 1); assert.equal(read.restored, true); assert.equal(read.nativeBytes, identity.sizeBytes);
    assert.ok(read.returnedAtMs >= read.releasedAtMs && read.releasedAtMs >= read.nativeResolvedAtMs);
    assert.equal(sourceTarget(released, identity).cleanup, 'complete');
    assert.deepEqual(recordFor(released, blockerId), stopped);
    assert.equal(released[1].transfers[selected.transferId], undefined);
    await recover(busy, denied);
  } finally {
    await source.evaluate(() => window.__downloadProbe.restoreBusyRead());
    await receiver.evaluate(() => window.__downloadProbe.restoreAdmissionObserver?.());
  }

  stage('default:request-offer-metadata-mismatch');
  const before = await snapshots(), previous = recordFor(before, receiverId);
  const metadata = { reason: 'metadata', before, completedBefore: await completed() }; attempts.push(metadata);
  await observePreparation();
  await source.evaluate(sourceId => {
    const probe = window.__downloadProbe, fault = probe.metadataFault = { calls: 0 };
    const channel = probe.channels.find(channel => channel.label === 'transfer-file-v1' && channel.readyState === 'open');
    const send = channel.send;
    channel.send = function(data) {
      const frame = typeof data === 'string' ? JSON.parse(data) : null;
      if (frame?.type === 'file-offer' && frame.sourceId === sourceId) {
        channel.send = send; Object.assign(fault, { calls: 1, restored: true, original: frame });
        fault.changed = { ...frame, name: 'metadata-mismatch.bin' };
        return Reflect.apply(send, this, [JSON.stringify(fault.changed)]);
      }
      return Reflect.apply(send, this, [data]);
    };
  }, previous.source.sourceId);
  await receiver.bringToFront(); await row.getByRole('button', { name: '再次下载文件', exact: true }).click();
  await source.waitForFunction(() => window.__downloadProbe.metadataFault.restored && window.__downloadProbe.frames.some(frame =>
    frame.type === 'file-reject' && frame.transferId === window.__downloadProbe.metadataFault.original.transferId), null, { polling: 100 });
  const declined = await snapshots(), pending = recordFor(declined, receiverId);
  const mutation = await source.evaluate(() => window.__downloadProbe.metadataFault);
  Object.assign(metadata, { declined, pending, mutation });
  assert.equal(mutation.calls, 1); assert.deepEqual(mutation.changed, { ...mutation.original, name: 'metadata-mismatch.bin' });
  assert.equal(pending.state, 'waiting'); assert.equal(pending.transferId, undefined); assert.equal(pending.available, true);
  for (const key of requestKeys) assert.equal(mutation.original[key], pending.request[key], key);
  assert.ok(declined[1].requestActivity > 0 && declined[1].protecting > 0);
  for (const [index, state] of declined.entries()) {
    const offer = state.frames.filter(frame => frame.type === 'file-offer' && frame.requestId === pending.request.requestId);
    const reject = state.frames.filter(frame => frame.type === 'file-reject' && frame.transferId === mutation.original.transferId);
    assert.equal(offer.length, 1); assert.equal(offer[0].name, mutation.changed.name);
    assert.equal(reject.length, 1); assert.equal(reject[0].reason, 'declined');
    assert.equal(reject[0].direction, index ? 'sent' : 'received');
    assert.equal(state.binaryBytes, before[index].binaryBytes);
    assert.equal(state.counters.slices, before[index].counters.slices);
    assert.equal(state.frames.filter(frame => frame.type === 'file-accept' && frame.transferId === mutation.original.transferId).length, 0);
  }
  // consumeOffer rejects the mismatched offer without consuming the valid
  // request. Observe its unchanged timeout, then recover through a new choice.
  await receiver.waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(record =>
    record.intentId === id && record.state === 'failed' && record.cleanup === 'complete'), pending.intentId, { timeout: 25000, polling: 100 });
  for (const page of pages) await quiescent(page);
  const failed = await snapshots(), record = recordFor(failed, receiverId); Object.assign(metadata, { failed, record });
  assert.equal(record.state, 'failed'); assert.equal(record.failureStage, 'source-wait'); assert.equal(record.errorName, 'TimeoutError');
  assert.equal(record.transferId, undefined); assert.equal(record.writtenBytes, 0); assert.equal(record.available, true);
  assert.equal(record.intentId, pending.intentId); assert.deepEqual(record.request, pending.request);
  assert.equal(sourceTarget(failed, record.source).content, 'rejected'); assert.equal(sourceTarget(failed, record.source).cleanup, 'complete');
  assert.equal(await row.locator('[data-file-hint]').textContent(), '等待原发送者响应超时，请重试接收');
  for (const [index, state] of failed.entries()) {
    const cancel = state.frames.filter(frame => frame.type === 'file-source-cancel' && frame.requestId === record.request.requestId);
    assert.equal(cancel.length, 1); assert.equal(cancel[0].direction, index ? 'sent' : 'received');
    for (const key of requestKeys) assert.equal(cancel[0][key], record.request[key], key);
    assert.equal(state.frames.filter(frame => frame.type === 'file-delivered' && frame.transferId === mutation.original.transferId).length, 0);
    assert.equal(state.transfers[mutation.original.transferId], undefined);
    assert.equal(state.counters.integrity, before[index].counters.integrity + (index ? 0 : 1));
    assert.equal(state.counters.slices, before[index].counters.slices);
  }
  await assertStoppedPreparation(before, failed, metadata); await assertUnrelated(before, failed);
  assert.deepEqual(metadata.fault.changes.map(event => event.state), ['sent', 'timed-out']);
  metadata.elapsedMs = metadata.fault.changes[1].monotonicMs - metadata.fault.requestStart.monotonicMs;
  assert.ok(metadata.elapsedMs >= 14900, 'Original 15000ms request deadline: ' + metadata.elapsedMs);
  assert.deepEqual(failed[0].sources.filter(item => item.sourceId !== previous.source.sourceId),
    before[0].sources.filter(item => item.sourceId !== previous.source.sourceId));
  await receiver.screenshot({ path: path.join(out, 'product-admission-metadata-rejected.png') });
  check('product-mismatched-offer-declined-zero-content-valid-request-timeout-and-cleanup');
  await recover(metadata, record);
}

async function verifyWaitingCancellation({ source, receiver, row, receiverId, retryId, retryRow, sourceHash, downloads, items,
  sourceKeys, requestKeys, snapshots, recordFor, stable, assertAttempt, waitAttempt, verifyDisk, completed }) {
  const pages = [source, receiver], cancelled = [];
  const initial = await snapshots(), previousTransferId = recordFor(initial, receiverId).transferId;
  report.waitingCancellation = { cancelled,
    scope: 'Legal native requests with one sender.requested response withheld per attempt; real cancellation, writer/SW cleanup and system download recovery. Second cancellation holds the original 200 response across the next trusted retry.' };
  let navigation;
  for (const action of ['redownload-file', 'retry-file']) {
    stage('default:waiting-cancel-' + action);
    const before = await snapshots(), previous = recordFor(before, receiverId), completedBefore = await completed();
    const attempt = { action, before, completedBefore }; cancelled.push(attempt);
    if (action === 'retry-file') navigation = await holdCancelledDownloadNavigation({ receiver, until,
      registerCleanup: cleanup => navigationCleanups.push(cleanup) });
    await source.evaluate(() => {
      const sender = window.__catalogOwner().fileSender, requested = sender.requested, released = sender.requestReleased;
      const fault = window.__downloadProbe.waitingFault = { calls: 0 };
      sender.requested = function(memberId, request) {
        sender.requested = requested;
        Object.assign(fault, { calls: 1, restored: true, request: { ...request }, atMs: Date.now() });
        // The native owner has already validated/retained the request.
        // Only the application response is withheld, never the request frame.
      };
      sender.requestReleased = function(memberId, request) {
        if (request.requestId === fault.request?.requestId) {
          sender.requestReleased = released;
          fault.released = { request: { ...request }, atMs: Date.now() };
        }
        return Reflect.apply(released, this, [memberId, request]);
      };
    });
    await receiver.evaluate(() => {
      const probe = window.__downloadProbe, owner = window.__catalogOwner();
      const fault = probe.waitingFault = { writer: { captured: 0, releaseCalls: 0 }, changes: [] };
      const changed = owner.fileReceiver.requestChanged;
      owner.fileReceiver.requestChanged = function(memberId, event) {
        fault.changes.push({ ...event, atMs: Date.now(), monotonicMs: performance.now() });
        return Reflect.apply(changed, this, [memberId, event]);
      };
      probe.restoreWaitingObserver = () => { owner.fileReceiver.requestChanged = changed; };
      const prototype = WritableStream.prototype, getWriter = prototype.getWriter;
      prototype.getWriter = function(...args) {
        prototype.getWriter = getWriter;
        const writer = Reflect.apply(getWriter, this, args); fault.writer.captured++;
        void writer.closed.catch(error => { fault.writer.closedError = error.name; fault.writer.closedAtMs = Date.now(); });
        const release = writer.releaseLock;
        writer.releaseLock = function(...args) {
          writer.releaseLock = release; fault.writer.releaseCalls++;
          const result = Reflect.apply(release, this, args);
          fault.writer.releasedAtMs = Date.now(); return result;
        };
        return writer;
      };
    });
    await receiver.bringToFront();
    const choose = row.getByRole('button', { name: action === 'redownload-file' ? '再次下载文件' : '重试接收文件', exact: true });
    if (action === 'redownload-file') await choose.click();
    else { await choose.focus(); await choose.press('Enter'); }
    await source.waitForFunction(() => window.__downloadProbe.waitingFault.calls === 1);
    await receiver.waitForFunction(id => {
      const owner = window.__catalogOwner(), file = owner.view.messages.find(row => row.id === id)?.file;
      return file?.phase === 'waiting' && owner.fileReceiver.records().some(record =>
        record.intentId === file.intentId && record.request && !record.transferId);
    }, receiverId);
    const heldResponse = await navigation?.beforeCancellation();
    const waiting = await snapshots(), pending = recordFor(waiting, receiverId);
    Object.assign(attempt, { waiting, pending, heldResponse });
    assert.equal(pending.state, 'waiting'); assert.equal(pending.transferId, undefined);
    assert.ok(pending.intentId && pending.request); assert.notEqual(pending.intentId, previous.intentId);
    assert.notEqual(pending.request.requestId, previous.request.requestId);
    assert.ok(pending.request.requestSequence > previous.request.requestSequence);
    assert.equal(pending.request.requestGeneration, previous.request.requestGeneration);
    for (const key of sourceKeys) assert.equal(pending.source[key], previous.source[key], key);
    const workerMessages = waiting[1].downloads.slice(before[1].downloads.length);
    assert.equal(workerMessages.length, 1); assert.equal(workerMessages[0].type, 'register');
    const token = workerMessages[0].token; attempt.token = token;
    assert.equal(before[1].downloads.some(item => item.token === token), false);
    if (heldResponse) assert.equal(new URL(heldResponse.url).pathname, '/transfer/download/' + token);
    const receiveAction = await receiver.evaluate(() => window.__downloadProbe.clicks.at(-1));
    assert.deepEqual({ action: receiveAction.action, trusted: receiveAction.trusted, active: receiveAction.active },
      { action, trusted: true, active: true });
    assert.ok(waiting[1].requestActivity > 0 && waiting[1].protecting > 0);
    assert.equal(waiting[1].fileActivity, 0);
    assert.equal(await receiver.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
    for (const [index, state] of waiting.entries()) {
      const request = state.frames.filter(frame => frame.type === 'file-source-request'
        && frame.direction === (index ? 'sent' : 'received') && frame.requestId === pending.request.requestId);
      assert.equal(request.length, 1);
      for (const key of requestKeys) assert.equal(request[0][key], pending.request[key], key);
      assert.equal(state.frames.filter(frame => frame.type === 'file-offer' && frame.requestId === pending.request.requestId).length, 0);
      assert.equal(state.binaryBytes, before[index].binaryBytes);
      assert.equal(state.counters.slices, before[index].counters.slices);
    }
    const cancel = row.getByRole('button', { name: '取消接收', exact: true });
    if (action === 'redownload-file') await cancel.click();
    else { await cancel.focus(); await cancel.press('Enter'); }
    await receiver.waitForFunction(id => {
      const owner = window.__catalogOwner(), file = owner.view.messages.find(row => row.id === id)?.file;
      return file?.phase === 'cancelled' && owner.fileReceiver.records().some(record =>
        record.intentId === file.intentId && record.cleanup === 'complete');
    }, receiverId);
    await source.waitForFunction(() => Boolean(window.__downloadProbe.waitingFault.released));
    for (const page of pages) await page.waitForFunction(() => window.__catalogOwner().fileActivity.size === 0
      && window.__catalogOwner().requestActivity.size === 0 && window.__downloadProbe.beforeUnload.size === 0
      && window.__catalogResources.usedBytes === 32 * 1024);
    const stopped = await snapshots(), record = recordFor(stopped, receiverId);
    const observations = await Promise.all(pages.map(page => page.evaluate(() => ({
      fault: window.__downloadProbe.waitingFault, channelFailures: window.__downloadProbe.channelFailures,
      channels: window.__downloadProbe.channels.map(channel => ({ label: channel.label, state: channel.readyState })),
      capabilities: [...window.__catalogOwner().fileCapabilities],
    }))));
    Object.assign(attempt, { stopped, record, observations, receiveAction });
    assert.equal(record.state, 'cancelled'); assert.equal(record.cleanup, 'complete'); assert.equal(record.available, true);
    assert.equal(record.intentId, pending.intentId); assert.deepEqual(record.request, pending.request);
    assert.equal(record.transferId, undefined); assert.equal(record.writtenBytes, 0);
    assert.equal(record.failureStage, undefined); assert.equal(record.errorName, undefined);
    const fault = observations[0].fault, writer = observations[1].fault.writer;
    assert.equal(fault.calls, 1); assert.equal(fault.restored, true);
    assert.deepEqual(fault.released.request, fault.request);
    for (const key of requestKeys) assert.equal(fault.released.request[key], pending.request[key], key);
    assert.deepEqual(observations[1].fault.changes.map(event => event.state), ['sent', 'cancelled']);
    assert.equal(writer.captured, 1); assert.equal(writer.closedError, 'AbortError');
    assert.equal(writer.releaseCalls, 1); assert.ok(writer.releasedAtMs >= writer.closedAtMs);
    assert.deepEqual(stopped[1].downloads.slice(before[1].downloads.length).map(({ type, token }) => ({ type, token })),
      ['register', 'remove'].map(type => ({ type, token })));
    for (const [index, state] of stopped.entries()) {
      const cancel = state.frames.filter(frame => frame.type === 'file-source-cancel' && frame.requestId === pending.request.requestId);
      assert.equal(cancel.length, 1); assert.equal(cancel[0].direction, index ? 'sent' : 'received');
      for (const key of requestKeys) assert.equal(cancel[0][key], pending.request[key], key);
      assert.equal(state.frames.filter(frame => frame.type === 'file-offer' && frame.requestId === pending.request.requestId).length, 0);
      assert.equal(state.frames.filter(frame => frame.type === 'file-delivered').length,
        before[index].frames.filter(frame => frame.type === 'file-delivered').length);
      for (const key of ['binaryBytes', 'fileActivity', 'requestActivity', 'protecting', 'reservedBytes', 'pickerCalls', 'iframes'])
        assert.equal(state[key], before[index][key], key);
      for (const key of ['slices', 'wholeReads', 'integrity']) assert.equal(state.counters[key], before[index].counters[key], key);
      assert.deepEqual(observations[index].channelFailures, []);
      assert.ok(observations[index].channels.every(channel => channel.state === 'open'));
      assert.ok(observations[index].capabilities.every(([, capability]) => capability.ready));
    }
    assert.equal(stopped[1].counters.sinks, before[1].counters.sinks + 1);
    assert.deepEqual(stopped[0].sources, before[0].sources, 'Prior sender delivery stays historical; no new offered content');
    assert.deepEqual(recordFor(stopped, retryId), recordFor(before, retryId));
    for (const [element, key] of [[row, 'originalRow'], [retryRow, 'retryRow']])
      assert.deepEqual(await element.evaluate(stable, key), { row: true, time: true });
    assert.equal(await receiver.evaluate(() => [...document.querySelectorAll('[data-transfer-download]')]
      .every(frame => frame.getAttribute('src') === 'about:blank')), true);
    await navigation?.afterCleanup();
    assert.deepEqual(await completed(), completedBefore);
    const physicalTargets = await inspectPhysicalDownloads(downloads);
    assert.equal(physicalTargets.length, completedBefore.length);
    assert.ok(physicalTargets.every(file => !file.error && file.sha256));
    assert.equal(await row.locator('[data-file-status]').textContent(), '接收已取消');
    const retry = row.getByRole('button', { name: '重试接收文件', exact: true });
    assert.equal(await retry.isEnabled(), true);
    const cancelAction = await receiver.evaluate(() => window.__downloadProbe.clicks.at(-1));
    assert.deepEqual({ action: cancelAction.action, trusted: cancelAction.trusted, active: cancelAction.active },
      { action: 'cancel-file', trusted: true, active: true });
    Object.assign(attempt, { physicalTargets, cancelAction, browserItems: await items() });
    await receiver.screenshot({ path: path.join(out, 'product-waiting-cancel-' + action + '.png') });
    await receiver.evaluate(() => window.__downloadProbe.restoreWaitingObserver());
    check('product-' + action + '-legal-waiting-cancel-zero-content-and-native-cleanup');
  }
  stage('default:waiting-cancel-retry-recovery');
  const last = cancelled.at(-1);
  const retry = row.getByRole('button', { name: '重试接收文件', exact: true });
  await receiver.bringToFront(); await retry.focus(); await retry.press('Enter');
  const navigationTiming = await navigation.afterAccept('retry-file');
  report.waitingCancellation.navigation = navigationTiming;
  const states = await waitAttempt(receiverId, last.record);
  const recovered = assertAttempt(states, receiverId, last.record.source, last.record);
  assert.notEqual(recovered.record.transferId, previousTransferId);
  for (const attempt of cancelled) {
    assert.notEqual(recovered.request.requestId, attempt.record.request.requestId);
    assert.ok(recovered.request.requestSequence > attempt.record.request.requestSequence);
    assert.notEqual(recovered.register.token, attempt.token);
    assert.equal(states[1].frames.filter(frame => frame.type === 'file-offer'
      && frame.requestId === attempt.record.request.requestId).length, 0);
  }
  assert.deepEqual(recordFor(states, retryId), recordFor(initial, retryId));
  assert.deepEqual(states[0].sources.filter(item => item.sourceId !== recovered.record.source.sourceId),
    initial[0].sources.filter(item => item.sourceId !== recovered.record.source.sourceId));
  for (const [element, key] of [[row, 'originalRow'], [retryRow, 'retryRow']])
    assert.deepEqual(await element.evaluate(stable, key), { row: true, time: true });
  assert.equal(states[1].rows.find(row => row.id === receiverId).file.saveWarning, undefined);
  const disk = await verifyDisk('default-waiting-cancel-retry', recovered, last.completedBefore, sourceHash, 'retry-file');
  assert.equal(disk.browserItem.url, navigationTiming.next.url);
  assert.equal((await items()).some(item => item.url === navigationTiming.response.url), false);
  assert.deepEqual(await completed(), [...last.completedBefore, disk.browserItem.id].sort());
  Object.assign(report.waitingCancellation, { states, recovered, disk });
  await receiver.screenshot({ path: path.join(out, 'product-waiting-cancel-recovered.png') });
  check('product-waiting-cancel-trusted-retry-new-identities-and-system-sha256');
  check('product-cancelled-navigation-cannot-spend-next-click-download-allowance', { ...navigationTiming, ...disk });
  await navigation.dispose();
}

async function verifyRequestTimeouts({ source, receiver, row, receiverId, retryId, retryRow, sourceHash, downloads, items,
  sourceKeys, requestKeys, snapshots, recordFor, stable, assertAttempt, waitAttempt, verifyDisk, completed }) {
  const pages = [source, receiver];
  for (const failureStage of ['source-wait', 'download-prepare']) {
    stage('default:timeout-' + failureStage);
    const before = await snapshots(), previous = recordFor(before, receiverId), completedBefore = await completed();
    const physicalBefore = await inspectPhysicalDownloads(downloads);
    assert.equal(physicalBefore.length, completedBefore.length);
    assert.ok(physicalBefore.every(file => !file.error && file.sha256));
    const attemptReport = { failureStage, before, physicalBefore };
    (report.timeoutAttempts ??= []).push(attemptReport);
    await source.evaluate(() => { delete window.__downloadProbe.timeoutFault; });
    if (failureStage === 'source-wait') await source.evaluate(() => {
      const sender = window.__catalogOwner().fileSender, requested = sender.requested, released = sender.requestReleased;
      const fault = window.__downloadProbe.timeoutFault = { boundary: 'sender.requested', calls: 0 };
      sender.requested = function(memberId, request) {
        sender.requested = requested;
        Object.assign(fault, { calls: 1, restored: true, request: { ...request }, atMs: Date.now() });
        // The native content owner has already validated and retained this request.
        // Withhold only the application response; the real deadline/cancel still releases it.
      };
      sender.requestReleased = function(memberId, request) {
        if (request.requestId === fault.request?.requestId) {
          sender.requestReleased = released;
          fault.released = { request: { ...request }, atMs: Date.now() };
        }
        return Reflect.apply(released, this, [memberId, request]);
      };
    });
    await receiver.evaluate(({ failureStage, memberId }) => {
      const probe = window.__downloadProbe, owner = window.__catalogOwner();
      const fault = probe.timeoutFault = { boundary: failureStage === 'source-wait' ? 'sender.requested' : 'ServiceWorker.postMessage(register)',
        calls: 0, writer: { captured: 0, releaseCalls: 0 }, changes: [], transfers: [] };
      const changed = owner.fileReceiver.requestChanged;
      owner.fileReceiver.requestChanged = function(memberId, event) {
        fault.changes.push({ ...event, atMs: Date.now(), monotonicMs: performance.now() });
        return Reflect.apply(changed, this, [memberId, event]);
      };
      const transfer = owner.fileReceiver.transfer;
      owner.fileReceiver.transfer = function(event) {
        fault.transfers.push({ ...event, atMs: Date.now(), monotonicMs: performance.now() });
        return Reflect.apply(transfer, this, [event]);
      };
      const content = owner.rtc.files.content(memberId), request = content.request;
      content.request = function(...args) {
        content.request = request;
        fault.requestStart = { atMs: Date.now(), monotonicMs: performance.now() };
        return Reflect.apply(request, this, args);
      };
      probe.restoreTimeoutObserver = () => {
        owner.fileReceiver.requestChanged = changed; owner.fileReceiver.transfer = transfer; content.request = request;
      };
      const prototype = WritableStream.prototype, getWriter = prototype.getWriter;
      prototype.getWriter = function(...args) {
        prototype.getWriter = getWriter;
        const writer = Reflect.apply(getWriter, this, args); fault.writer.captured++;
        void writer.closed.catch(error => { fault.writer.closedError = error.name; fault.writer.closedAtMs = Date.now(); });
        const release = writer.releaseLock;
        writer.releaseLock = function(...args) {
          writer.releaseLock = release; fault.writer.releaseCalls++;
          const result = Reflect.apply(release, this, args);
          fault.writer.releasedAtMs = Date.now(); return result;
        };
        return writer;
      };
      if (failureStage === 'download-prepare') {
        const prototype = ServiceWorker.prototype, postMessage = prototype.postMessage;
        prototype.postMessage = function(message, ...args) {
          if (message?.version === 1 && message.type === 'register') {
            prototype.postMessage = postMessage;
            Object.assign(fault, { calls: 1, restored: true, token: message.token, atMs: Date.now(), monotonicMs: performance.now() });
            return; // Real stream and native writer, but one missing worker ACK. No fake sink/timer.
          }
          return Reflect.apply(postMessage, this, [message, ...args]);
        };
      }
    }, { failureStage, memberId: previous.memberId });
    await receiver.bringToFront();
    await row.getByRole('button', { name: '再次下载文件', exact: true }).click();
    await receiver.waitForFunction(({ id, phase }) => {
      const row = [...document.querySelectorAll('[data-message-id]')].find(row => row.dataset.messageId === id);
      return row?.dataset.filePhase === phase;
    }, { id: receiverId, phase: failureStage === 'source-wait' ? 'waiting' : 'opening' });
    if (failureStage === 'source-wait') await source.waitForFunction(() => window.__downloadProbe.timeoutFault.calls === 1);
    else await receiver.waitForFunction(() => window.__downloadProbe.timeoutFault.calls === 1);
    const opening = await snapshots(), pending = recordFor(opening, receiverId);
    attemptReport.opening = opening;
    assert.ok(pending.intentId && pending.request); assert.notEqual(pending.intentId, previous.intentId);
    assert.notEqual(pending.request.requestId, previous.request.requestId);
    assert.ok(pending.request.requestSequence > previous.request.requestSequence);
    assert.equal(pending.request.requestGeneration, previous.request.requestGeneration);
    for (const key of sourceKeys) assert.equal(pending.source[key], previous.source[key], key);
    for (const [index, state] of opening.entries()) {
      const request = state.frames.filter(frame => frame.type === 'file-source-request'
        && frame.direction === (index ? 'sent' : 'received') && frame.requestId === pending.request.requestId);
      assert.equal(request.length, 1);
      for (const key of requestKeys) assert.equal(request[0][key], pending.request[key], key);
      assert.equal(state.binaryBytes, before[index].binaryBytes);
      assert.equal(state.counters.slices, before[index].counters.slices);
    }
    assert.ok(opening[1].protecting > 0 && opening[1].requestActivity > 0);
    assert.equal(await receiver.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
    const click = await receiver.evaluate(() => window.__downloadProbe.clicks.at(-1));
    assert.deepEqual({ action: click.action, trusted: click.trusted, active: click.active },
      { action: 'redownload-file', trusted: true, active: true });
    attemptReport.receiveAction = click;
    if (failureStage === 'source-wait') {
      assert.equal(pending.transferId, undefined);
      for (const state of opening) assert.equal(state.frames.filter(frame => frame.type === 'file-offer'
        && frame.requestId === pending.request.requestId).length, 0);
    } else {
      assert.ok(pending.transferId); assert.notEqual(pending.transferId, previous.transferId);
      assert.ok(opening[0].fileActivity > 0 && opening[1].fileActivity > 0);
    }
    await receiver.waitForFunction(id => {
      const owner = window.__catalogOwner(), file = owner.view.messages.find(row => row.id === id)?.file;
      return file?.phase === 'failed' && owner.fileReceiver.records().some(record =>
        record.intentId === file.intentId && record.cleanup === 'complete');
    }, receiverId, { timeout: 25000, polling: 100 });
    for (const page of pages) await page.waitForFunction(() => window.__catalogOwner().fileActivity.size === 0
      && window.__catalogOwner().requestActivity.size === 0 && window.__downloadProbe.beforeUnload.size === 0
      && window.__catalogResources.usedBytes === 32 * 1024);
    const failed = await snapshots(), record = recordFor(failed, receiverId);
    const observations = await Promise.all(pages.map(page => page.evaluate(() => ({
      fault: window.__downloadProbe.timeoutFault,
      errors: window.__downloadProbe.failures, channelFailures: window.__downloadProbe.channelFailures,
      capabilities: [...window.__catalogOwner().fileCapabilities],
      channels: window.__downloadProbe.channels.map(channel => ({ label: channel.label, state: channel.readyState })),
    }))));
    Object.assign(attemptReport, { failed, record, observations });
    assert.equal(record.state, 'failed'); assert.equal(record.cleanup, 'complete'); assert.equal(record.available, true);
    assert.equal(record.intentId, pending.intentId); assert.deepEqual(record.request, pending.request);
    assert.equal(record.failureStage, failureStage); assert.equal(record.errorName, 'TimeoutError');
    assert.equal(record.writtenBytes, 0);
    const fault = observations[failureStage === 'source-wait' ? 0 : 1].fault;
    assert.equal(fault.calls, 1); assert.equal(fault.restored, true);
    const writer = observations[1].fault.writer;
    assert.equal(writer.captured, 1); assert.equal(writer.closedError, 'AbortError');
    assert.equal(writer.releaseCalls, 1); assert.ok(writer.releasedAtMs >= writer.closedAtMs);
    let deadlineAtMs, deadlineMonotonicMs, token;
    if (failureStage === 'source-wait') {
      const changes = observations[1].fault.changes.filter(event => event.request.requestId === pending.request.requestId);
      assert.deepEqual(changes.map(event => event.state), ['sent', 'timed-out']);
      deadlineAtMs = changes[1].atMs; deadlineMonotonicMs = changes[1].monotonicMs;
      assert.ok(fault.released); assert.deepEqual(fault.released.request, fault.request);
      assert.equal(record.transferId, undefined);
      token = failed[1].downloads.findLast(item => item.type === 'register').token;
      for (const [index, state] of failed.entries()) {
        const cancel = state.frames.filter(frame => frame.type === 'file-source-cancel' && frame.requestId === record.request.requestId);
        assert.equal(cancel.length, 1); assert.equal(cancel[0].direction, index ? 'sent' : 'received');
        for (const key of requestKeys) assert.equal(cancel[0][key], record.request[key], key);
        assert.equal(state.frames.filter(frame => frame.type === 'file-offer' && frame.requestId === record.request.requestId).length, 0);
        assert.equal(state.counters.integrity, before[index].counters.integrity);
      }
      // The application never offered another transfer, so prior delivery stays a true historical fact.
      assert.deepEqual(failed[0].sources, before[0].sources);
    } else {
      assert.equal(record.errorStage, 'download-stream-register');
      const errors = observations[1].errors.filter(error => error.stage === record.errorStage && error.name === 'TimeoutError');
      assert.ok(errors.length > 0);
      const timeout = fault.transfers.find(event => event.state === 'failed' && event.errorName === 'TimeoutError'
        && event.errorStage === record.errorStage && event.transferId === record.transferId);
      assert.ok(timeout); deadlineAtMs = timeout.atMs; deadlineMonotonicMs = timeout.monotonicMs; token = fault.token;
      assert.deepEqual(observations[1].fault.changes.map(event => event.state), ['sent', 'offered']);
      const attempt = assertAttempt(failed, receiverId, previous.source, previous, 'failed', token);
      // The attempted register was held before the ordinary probe/native call.
      // Its remove is real even though the worker never owned this token.
      for (const [index, state] of failed.entries()) {
        const cancel = state.frames.filter(frame => frame.type === 'file-cancel' && frame.transferId === record.transferId);
        assert.equal(cancel.length, 1); assert.equal(cancel[0].reason, 'failed');
        assert.equal(cancel[0].direction, index ? 'sent' : 'received');
        assert.equal(state.frames.filter(frame => frame.type === 'file-source-cancel' && frame.requestId === record.request.requestId).length, 0);
        assert.equal(state.transfers[record.transferId], undefined);
        assert.equal(state.counters.integrity, before[index].counters.integrity + 1);
      }
      assert.equal(attempt.senderTarget.errorName, undefined);
      assert.equal(attempt.senderTarget.errorStage, undefined);
      const senderFile = failed[0].rows.find(row => row.file.sourceId === previous.source.sourceId).file;
      assert.equal(senderFile.receivers[0].hint, '对方接收未完成，请对方查看此文件的提示后重试');
      assert.equal(failed[1].downloads.filter(item => item.type === 'register' && item.token === token).length, 0);
    }
    // Both clocks are captured in the receiver context. Measure the unchanged
    // deadline from the actual request invocation / register call, before any
    // queued send callback. Wall time is retained only for audit correlation.
    const started = failureStage === 'source-wait' ? observations[1].fault.requestStart : fault;
    const elapsedMs = deadlineMonotonicMs - started.monotonicMs;
    const wallElapsedMs = deadlineAtMs - started.atMs;
    Object.assign(attemptReport, { elapsedMs, wallElapsedMs, deadlineAtMs, deadlineMonotonicMs, started });
    assert.ok(elapsedMs >= 14900, 'Unchanged production 15000ms deadline (monotonic): ' + elapsedMs);
    const workerMessages = failed[1].downloads.slice(before[1].downloads.length);
    assert.deepEqual(workerMessages.map(item => ({ type: item.type, token: item.token })),
      (failureStage === 'source-wait' ? ['register', 'remove'] : ['remove']).map(type => ({ type, token })));
    assert.equal(before[1].downloads.some(item => item.token === token), false);
    assert.equal(failed[1].iframes, before[1].iframes);
    assert.equal(await receiver.evaluate(() => [...document.querySelectorAll('[data-transfer-download]')]
      .every(frame => frame.getAttribute('src') === 'about:blank')), true);
    for (const [index, state] of failed.entries()) {
      assert.equal(state.binaryBytes, before[index].binaryBytes);
      assert.equal(state.counters.slices, before[index].counters.slices);
      assert.equal(state.counters.wholeReads, 0);
      assert.equal(state.frames.filter(frame => frame.type === 'file-delivered').length,
        before[index].frames.filter(frame => frame.type === 'file-delivered').length);
      assert.deepEqual(observations[index].channelFailures, []);
      assert.ok(observations[index].capabilities.every(([, capability]) => capability.ready));
      assert.ok(observations[index].channels.every(channel => channel.state === 'open'));
    }
    assert.equal(failed[1].counters.sinks, before[1].counters.sinks + 1);
    assert.deepEqual(recordFor(failed, retryId), recordFor(before, retryId));
    assert.deepEqual(failed[0].sources.filter(item => item.sourceId !== previous.source.sourceId),
      before[0].sources.filter(item => item.sourceId !== previous.source.sourceId));
    for (const [element, key] of [[row, 'originalRow'], [retryRow, 'retryRow']])
      assert.deepEqual(await element.evaluate(stable, key), { row: true, time: true });
    // Local writer cleanup can finish before Chrome observes the aborted
    // response. Wait for this exact download and the entire directory; do not
    // hide temporary files or cancel Chrome's download from the verifier.
    const matchesToken = item => new URL(item.url).pathname === '/transfer/download/' + token;
    const settlement = attemptReport.browserSettlement = { token, startedAtMs: Date.now(),
      deadlineAtMs, writerClosedAtMs: writer.closedAtMs, writerReleasedAtMs: writer.releasedAtMs,
      removeAtMs: workerMessages.find(item => item.type === 'remove').atMs,
      initialItems: (await items()).filter(matchesToken), initialPhysicalTargets: await inspectPhysicalDownloads(downloads) };
    if (failureStage === 'source-wait') {
      const event = settlement.event = await until(() => report.downloadEvents?.find(matchesToken));
      assert.equal(report.downloadEvents.filter(matchesToken).length, 1);
      settlement.completion = await until(() => report.downloadCompletions?.find(item => item.guid === event.guid));
      assert.equal(settlement.completion.state, 'canceled');
      assert.equal(settlement.completion.receivedBytes, 0);
      settlement.items = await until(async () => {
        const matching = (await items()).filter(matchesToken);
        return matching.length && matching.every(item => item.state !== 0) ? matching : false;
      });
      assert.equal(settlement.items.length, 1);
      assert.notEqual(settlement.items[0].state, 2);
    } else {
      // This fault withheld register itself, so no browser download may exist.
      assert.deepEqual((report.downloadEvents ?? []).filter(matchesToken), []);
      assert.deepEqual((await items()).filter(matchesToken), []);
    }
    const physicalTargets = await until(async () => {
      const targets = settlement.lastPhysicalTargets = await inspectPhysicalDownloads(downloads);
      return Array.isArray(targets) && targets.length === physicalBefore.length
        && targets.every((file, index) => !file.error && ['name', 'sizeBytes', 'sha256'].every(key =>
          file[key] === physicalBefore[index][key])) ? targets : false;
    });
    settlement.settledAtMs = Date.now();
    settlement.afterWriterReleaseMs = settlement.settledAtMs - writer.releasedAtMs;
    assert.deepEqual(await completed(), completedBefore);
    assert.deepEqual(physicalTargets, physicalBefore);
    const hint = failureStage === 'source-wait' ? '等待原发送者响应超时，请重试接收' : '本机下载流准备超时，请重试下载';
    assert.equal(await row.locator('[data-file-hint]').textContent(), hint);
    const retry = row.getByRole('button', { name: '重试接收文件', exact: true }); assert.equal(await retry.isEnabled(), true);
    Object.assign(attemptReport, { elapsedMs, deadlineAtMs, token, physicalTargets, hint,
      browserItems: await items(), scope: failureStage === 'source-wait'
        ? 'One sender.requested application response withheld after legal native request receipt; real content timeout, full-identity cancel, SW/writer cleanup.'
        : 'One SW register postMessage withheld; actual native stream/writer and offered transfer; real registration timeout and failed transfer cancellation.' });
    await receiver.screenshot({ path: path.join(out, 'product-timeout-' + failureStage + '.png') });
    check('product-' + failureStage + '-real-timeout-precise-stage-zero-content-and-cleanup', { elapsedMs, hint });
    await receiver.evaluate(() => window.__downloadProbe.restoreTimeoutObserver());
    stage('default:timeout-recover-' + failureStage);
    await receiver.bringToFront(); await retry.focus(); await retry.press('Enter');
    const recoveredStates = await waitAttempt(receiverId, previous);
    const recovered = assertAttempt(recoveredStates, receiverId, previous.source, record);
    assert.notEqual(recovered.record.transferId, previous.transferId);
    assert.deepEqual(recordFor(recoveredStates, retryId), recordFor(before, retryId));
    assert.deepEqual(recoveredStates[0].sources.filter(item => item.sourceId !== previous.source.sourceId),
      before[0].sources.filter(item => item.sourceId !== previous.source.sourceId));
    for (const [element, key] of [[row, 'originalRow'], [retryRow, 'retryRow']])
      assert.deepEqual(await element.evaluate(stable, key), { row: true, time: true });
    assert.equal(recoveredStates[1].rows.find(row => row.id === receiverId).file.saveWarning, undefined);
    assert.doesNotMatch(await row.locator('[data-file-hint]').textContent(), /超时/);
    const disk = await verifyDisk('default-timeout-recover-' + failureStage, recovered, completedBefore, sourceHash, 'retry-file');
    Object.assign(attemptReport, { recoveredStates, recovered, disk });
    await receiver.screenshot({ path: path.join(out, 'product-timeout-recovered-' + failureStage + '.png') });
    check('product-' + failureStage + '-trusted-retry-new-identities-and-system-sha256');
  }
}
async function runPolicy({ base, signed, display, script, prompt, action = 'save', name, sizeBytes, verifyActions = true, actionsOnly = false, timeoutsOnly = false, cancellationOnly = false, admissionOnly = false, closureOnly = false, generationOnly = false, sourceReadOnly = false, receiveOnly = false, deliveryOnly = false }) {
  const mode = prompt ? 'prompt-' + action : 'default';
  const profile = '/tmp/ruansilver-product-download-' + process.pid + '-' + mode;
  const downloads = path.join(nativeRoot, mode + '-downloads');
  const sourceDirectory = path.join(out, mode + '-sources');
  const sourcePath = path.join(sourceDirectory, name);
  const targetPath = path.join(downloads, name);
  await mkdir(sourceDirectory, { recursive: true });
  await mkdir(downloads, { recursive: true });
  await writeFixture(sourcePath, sizeBytes);
  const sourceHash = await hashFile(sourcePath);
  assert.deepEqual(sourceHash, { sizeBytes, sha256: fileOracle(sizeBytes) });

  const owned = await launchProductDownloadChrome({ profile, downloads, display, prompt });
  const browser = owned.browser, contexts = [], productPages = []; stage(mode + ':browser-start');
  let items;
  try {
    report.browserVersion = browser.version();
    const context = owned.context; contexts.push(context);
    await context.addInitScript(observeProduct);
    await context.addInitScript(observeFileProductReads);
    await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route =>
      route.fulfill({ contentType: 'text/javascript', body: script }));
    const cdp = await browser.newBrowserCDPSession();
    cdp.on('Browser.downloadWillBegin', event => (report.downloadEvents ??= []).push({ mode, ...event, observedAtMs: Date.now() }));
    cdp.on('Browser.downloadProgress', event => {
      if (event.state !== 'inProgress') (report.downloadCompletions ??= []).push({ mode, ...event, observedAtMs: Date.now() });
    });
    // Observe Chrome's normal download policy without intercepting files or granting permission.
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: true });
    const requests = [];
    context.on('request', request => { if (new URL(request.url()).pathname.startsWith('/transfer/download/')) requests.push(request.url()); });
    const pages = await Promise.all([context.newPage(), context.newPage()]);
    productPages.push(...pages);
    for (const page of pages) {
      page.setDefaultTimeout(30000); page.on('pageerror', error => report.pageErrors.push(error.name));
      await page.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': await signed({ sub: 'file-download-' + (prompt ? 'prompt' : 'default') }) });
      await page.goto(base + '/transfer/', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    }
    const source = pages[0], receiver = pages[1];
    stage(mode + ':create-room');
    await source.bringToFront();
    report.createVisibility = await source.evaluate(async () => ({ visibility: document.visibilityState,
      animationFrameObserved: await Promise.race([new Promise(resolve => requestAnimationFrame(() => resolve(true))),
        new Promise(resolve => setTimeout(() => resolve(false), 1000))]) }));
    await source.getByRole('button', { name: '创建房间', exact: true }).click();
    await source.waitForSelector('#transfer-app[data-screen=chat]');
    const roomCode = await readTransferRoomCode(source);
    await receiver.bringToFront();
    await receiver.getByLabel('房间码', { exact: true }).fill(roomCode);
    await Promise.all(pages.map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
    stage(mode + ':source-catalog');
    for (const page of pages) await page.waitForFunction(() => Array.from(window.__catalogOwner().fileCapabilities.values()).some(value => value.ready));
    await source.bringToFront();
    await source.getByLabel('选择文件', { exact: true }).setInputFiles(sourcePath);
    await source.waitForSelector('[data-pending-files] li');
    await source.getByRole('button', { name: '发送', exact: true }).click();
    const available = receiver.locator('[data-direction=receive][data-file-phase=available]').last();
    await available.waitFor();
    const receiverId = await available.getAttribute('data-message-id');
    const sourceId = await source.locator('[data-direction=send]').last().getAttribute('data-message-id');
    await source.waitForFunction(() => Array.from(window.__catalogOwner().fileSources.keys()).every(id =>
      window.__catalogOwner().fileSender.get(id).targets.every(target => target.notification === 'notified')));
    const initial = await Promise.all(pages.map(snapshotFileProduct));
    for (const state of initial) {
      assert.deepEqual(state.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
      assert.equal(state.binaryBytes, 0); assert.deepEqual(state.transfers, {});
      assert.equal(state.downloads.length, 0); assert.equal(state.iframes, 0);
      assert.equal(state.fileActivity, 0); assert.equal(state.requestActivity, 0); assert.equal(state.protecting, 0);
      assert.equal(state.reservedBytes, 32 * 1024); assert.equal(state.pickerCalls, 0);
      assert.ok(state.frames.every(frame => ['file-hello', 'file-source-add', 'file-source-ack'].includes(frame.type)));
      assert.equal(state.rows.length, 1); assert.equal(state.rows[0].file.phase, 'available');
    }
    assert.deepEqual(initial[0].draft, []);
    assert.equal(initial[1].received.length, 1);
    const unselected = initial[1].received[0];
    assert.equal(unselected.state, 'idle'); assert.equal(unselected.available, true); assert.equal(unselected.cleanup, 'none');
    for (const key of ['intentId', 'request', 'transferId']) assert.equal(unselected[key], undefined);
    const sourceKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType'];
    const add = initial[1].frames.find(frame => frame.type === 'file-source-add' && frame.direction === 'received');
    assert.ok(add);
    for (const key of sourceKeys) assert.equal(unselected.source[key], add[key], key);
    assert.equal(add.name, name); assert.equal(add.sizeBytes, sizeBytes); assert.equal(add.mediaType, 'application/octet-stream');
    (report.policies ??= []).push({ mode, initial, unselected });
    check(mode + '-catalog-visible-with-zero-content-resources');
    assert.equal(requests.length, 0, 'Receiving a directory notification must not start a download');
    assert.equal(await receiver.evaluate(() => window.__downloadProbe.pickerCalls), 0);
    const downloadsPage = await context.newPage(); await downloadsPage.goto('chrome://downloads/');
    items = () => downloadsPage.evaluate(() => Array.from(document.querySelector('downloads-manager')?.items_ || [])
      .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state,
        receivedBytes: item.receivedBytes, totalBytes: item.totalBytes, filePath: item.filePath,
        lastReasonText: item.lastReasonText, isPaused: item.isPaused, dangerType: item.dangerType })));
    stage(mode + ':receive');
    await receiver.bringToFront();
    await available.getByRole('button', { name: '接收文件', exact: true }).click();
    const delivered = () => Promise.all([
      source.waitForFunction(id => [...document.querySelectorAll('[data-message-id]')].find(row => row.dataset.messageId === id)?.dataset.filePhase === 'delivered', sourceId, { polling: 100 }),
      receiver.waitForFunction(id => [...document.querySelectorAll('[data-message-id]')].find(row => row.dataset.messageId === id)?.dataset.filePhase === 'delivered', receiverId, { polling: 100 }),
    ]);
    let deliveredBeforeCancelAtMs;
    if (prompt && action === 'cancel') { await delivered(); deliveredBeforeCancelAtMs = Date.now(); }
    if (prompt) {
      const dialog = await exec('python3', ['scripts/verify/x11-file-dialog.py', '--run-pid', String(process.pid), '--display', display,
        '--action', action, ...(action === 'save' ? ['--path', targetPath] : []),
        '--screenshot', path.join(nativeRoot, mode + '.png')], { timeout: 30000 });
      (report.dialogs ??= []).push({ mode, ...JSON.parse(dialog.stdout), atMs: Date.now() });
    }
    await delivered(); stage(mode + ':delivered');
    for (const page of pages) await page.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0
      && window.__catalogResources.usedBytes === 32 * 1024 && window.__catalogOwner().fileActivity.size === 0
      && window.__catalogOwner().requestActivity.size === 0, null, { polling: 100 });
    const final = await Promise.all(pages.map(snapshotFileProduct));
    const record = final[1].received.find(item => item.source.sourceId === add.sourceId);
    assert.ok(record.intentId && record.request && record.transferId);
    assert.equal(record.state, 'delivered'); assert.equal(record.cleanup, 'complete'); assert.equal(record.writtenBytes, sizeBytes);
    const request = final[1].frames.find(frame => frame.type === 'file-source-request' && frame.direction === 'sent');
    const offer = final[1].frames.find(frame => frame.type === 'file-offer' && frame.direction === 'received');
    assert.ok(request && offer);
    for (const key of sourceKeys) {
      assert.equal(request[key], add[key], key); assert.equal(record.source[key], add[key], key);
    }
    for (const key of [...sourceKeys, 'requestId', 'requestSequence', 'requestGeneration']) {
      assert.equal(request[key], offer[key], key); assert.equal(record.request[key], request[key], key);
    }
    assert.ok(request.requestId); assert.ok(Number.isSafeInteger(request.requestSequence) && request.requestSequence > 0);
    assert.equal(request.requestGeneration, final[1].frames.find(frame => frame.type === 'file-hello' && frame.direction === 'sent').generation);
    assert.equal(record.transferId, offer.transferId);
    const target = final[0].sources[0].targets[0];
    assert.equal(target.transferId, record.transferId); assert.equal(target.content, 'delivered'); assert.equal(target.cleanup, 'complete');
    assert.equal(final[0].transfers[record.transferId].sentBytes, sizeBytes);
    assert.equal(final[1].transfers[record.transferId].receivedBytes, sizeBytes);
    assert.ok(final[0].counters.slices > 0); assert.equal(final[0].counters.wholeReads, 0);
    assert.equal(final[0].counters.sinks, 0); assert.equal(final[1].counters.sinks, 1);
    for (const state of final) assert.equal(state.counters.integrity, 1);
    for (const [index, state] of final.entries()) {
      assert.equal(state.frames.filter(frame => frame.type === 'file-source-request' && frame.direction === (index ? 'sent' : 'received')).length, 1);
      assert.equal(state.frames.filter(frame => frame.type === 'file-offer' && frame.direction === (index ? 'received' : 'sent')).length, 1);
    }
    Object.assign(report.policies.at(-1), { final, record, request, offer });
    check(mode + '-explicit-v5-request-owns-exact-source-and-delivered-transfer');
    const acceptance = await receiver.evaluate(() => window.__downloadProbe.clicks);
    assert.equal(acceptance.length, 1); assert.equal(acceptance[0].trusted, true); assert.equal(acceptance[0].active, true);
    assert.equal(requests.filter(url => !url.endsWith('/worker.js')).length, 1);
    const observations = await Promise.all(pages.map(page => page.evaluate(() => ({ frames: window.__downloadProbe.frames,
      binaryBytes: window.__downloadProbe.binaryBytes, pickerCalls: window.__downloadProbe.pickerCalls }))));
    for (const observation of observations) {
      assert.equal(observation.pickerCalls, 0);
      assert.ok(observation.frames.every(frame => frame.version === 5));
      assert.equal(observation.frames.filter(frame => frame.type === 'file-delivered').length, 1);
    }
    assert.equal(observations[1].binaryBytes, sizeBytes);
    (report.observations ??= []).push({ mode, requests: [...requests], acceptance, endpoints: observations });
    const rows = await Promise.all([[source, sourceId], [receiver, receiverId]].map(([page, id]) =>
      page.locator('[data-message-id]').evaluateAll((rows, id) => { const row = rows.find(row => row.dataset.messageId === id); return { phase: row.dataset.filePhase,
        status: row.querySelector('[data-file-status]')?.textContent, statusHidden: row.querySelector('[data-file-status]')?.hidden,
        text: row.textContent }; }, id)));
    Object.assign(report.policies.at(-1), { rows });
    for (const [index, row] of rows.entries()) {
      assert.equal(row.phase, 'delivered');
      assert.equal(row.status, index ? '已交给浏览器' : '已交给对方浏览器'); assert.equal(row.statusHidden, false);
      assert.doesNotMatch(row.text, /已保存|对端已保存/);
    }
    if (prompt && action === 'cancel') {
      assert.equal((await readdir(downloads)).includes(name), false);
      const browserItems = await items();
      const event = await until(() => report.downloadEvents?.find(event => event.mode === mode));
      await until(() => report.downloadCompletions?.some(item => item.guid === event.guid && item.state === 'canceled'));
      assert.deepEqual(await inspectPhysicalDownloads(downloads), []);
      Object.assign(report.policies.at(-1), { browserEvent: event, browserCompletion: report.downloadCompletions.find(item => item.guid === event.guid) });
      assert.equal(browserItems.some(item => item.fileName === name && item.state === 2), false);
      report.downloads.push({ mode: 'prompt-cancel', sizeBytes, sha256: sourceHash.sha256,
        deliveredBeforeCancelAtMs, cancelFinishedAtMs: Date.now(), finalFileAbsent: true, browserItems });
      check('product-default-download-prompt-cancel', { acceptance, browserItems });
    } else {
      await until(async () => (await items()).some(item => item.fileName === name && item.state === 2), 60000);
      const browserItem = (await items()).find(item => item.fileName === name && item.state === 2);
      assert.equal(browserItem.filePath, targetPath);
      const targetHash = await hashFile(browserItem.filePath); assert.deepEqual(targetHash, sourceHash);
      const event = await until(() => report.downloadEvents?.find(event => event.mode === mode && event.url === browserItem.url));
      await until(() => report.downloadCompletions?.some(item => item.guid === event.guid && item.state === 'completed'));
      Object.assign(report.policies.at(-1), { browserEvent: event, browserCompletion: report.downloadCompletions.find(item => item.guid === event.guid) });
      report.downloads.push({ mode, sizeBytes, source: sourceHash, target: targetHash,
        browserItem: (await items()).find(item => item.fileName === name && item.state === 2), receiveAction: acceptance, productRows: rows });
      await receiver.screenshot({ path: path.join(out, 'product-' + mode + '-download.png') });
      check('product-' + mode + '-exact-size-and-sha256', { sizeBytes, sha256: sourceHash.sha256, acceptance });
    }
    if (!prompt && verifyActions) await verifyReceiveActions({ source, receiver, receiverId, sourceDirectory,
      sourceHash, downloads, items, requests, actionsOnly, timeoutsOnly, cancellationOnly, admissionOnly, closureOnly, generationOnly, sourceReadOnly, receiveOnly, deliveryOnly });
    assert.deepEqual(report.pageErrors, []);
    stage(mode + ':text-after-download');
    for (const [index, page] of pages.entries()) {
      await page.bringToFront(); const message = mode + '-text-' + index;
      await page.getByLabel('输入消息', { exact: true }).fill(message);
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await pages[1 - index].getByText(message, { exact: true }).waitFor();
      await page.waitForFunction(text => window.__catalogOwner().view.messages.some(message => message.text === text
        && message.textReceipt?.recipients.length === 1 && message.textReceipt.recipients.every(target => target.status === 'confirmed')), message);
      const receipt = await page.evaluate(text => window.__catalogOwner().view.messages.find(message => message.text === text).textReceipt, message);
      (report.textReceipts ??= []).push({ mode, index, message, receipt });
    }
    check(mode + '-bidirectional-text-after-download');
    await source.bringToFront();
    await exitTransferRoom(source);
    await receiver.bringToFront();
    await exitTransferRoom(receiver);
  } catch (error) {
    report.downloadFailure = { mode, atMs: Date.now(),
      browserItems: await bounded(items?.(), 3000).catch(failure => ({ error: failure.message })),
      physicalTargets: await inspectPhysicalDownloads(downloads) };
    report.failureSnapshots = await Promise.all(productPages.map(page => bounded(page.evaluate(() => ({
      visibility: document.visibilityState, text: document.body.innerText,
      phases: [...document.querySelectorAll('[data-file-phase]')].map(row => ({ id: row.dataset.messageId, phase: row.dataset.filePhase })),
      frames: window.__downloadProbe?.frames, binaryBytes: window.__downloadProbe?.binaryBytes,
      writeFailure: window.__downloadProbe?.injectedWrite, waitingFault: window.__downloadProbe?.waitingFault, timeoutFault: window.__downloadProbe?.timeoutFault,
      admissionFault: window.__downloadProbe?.admissionFault, busyRead: window.__downloadProbe?.busyRead, metadataFault: window.__downloadProbe?.metadataFault,
      sourceCloseGate: window.__downloadProbe?.sourceCloseGate, sourceClosureWriter: window.__downloadProbe?.sourceClosureWriter,
      channelFailures: window.__downloadProbe?.channelFailures,
    })), 3000).catch(failure => ({ error: failure.message }))));
    throw error;
  } finally {
    for (const cleanup of navigationCleanups) await cleanup();
    for (const context of contexts) await bounded(context.close(), 5000).catch(() => {});
    const cleanup = { mode, debuggingPort: owned.debuggingPort, sourceDirectory, downloads, ...await owned.close() };
    await rm(sourceDirectory, { recursive: true }); await rm(downloads, { recursive: true });
    (report.cleanup ??= []).push(cleanup);
  }
}

async function verifyMixedProduct({ base, signed }, historicalVersion, attempt) {
  stage('mixed-v' + historicalVersion + '-v4-product');
  const revision = historicalVersion === 2 ? '19a17d87f667a1aa4c7a27ede02ff0063c14ddd2'
    : '37deb5688d2230e8b8013e7a47b1631b154c370d';
  const directory = path.join(out, 'historical-v' + historicalVersion);
  const { stdout: paths } = await exec('git', ['ls-tree', '-r', '--name-only', revision, 'src/lib/transfer']);
  const inputs = [];
  for (const file of [...paths.trim().split('\n'), 'src/lib/immersive-pages/screen-wake-lock.ts', 'src/pages/transfer.astro']) {
    const { stdout } = await exec('git', ['show', revision + ':' + file]);
    const target = path.join(directory, file); await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, stdout); inputs.push({ path: file, sha256: createHash('sha256').update(stdout).digest('hex') });
  }
  const pageSource = await readFile(path.join(directory, 'src/pages/transfer.astro'), 'utf8');
  const entry = path.join(directory, 'src/pages/transfer-entry.ts');
  await writeFile(entry, pageSource.match(/<script>([\s\S]*?)<\/script>/)[1]);
  const bundle = await build({ entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'browser' });
  let browser;
  const contexts = [], pages = [], requests = [];
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
    for (const version of [4, historicalVersion]) {
      const context = await browser.newContext({ extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: 'mixed-product-' + historicalVersion + '-' + version + '-' + attempt }) } });
      contexts.push(context); await context.addInitScript(observeProduct);
      context.on('request', request => { if (request.url().includes('/transfer/download/')) requests.push(request.url()); });
      if (version === historicalVersion) await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route =>
        route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text }));
      const page = await context.newPage(); pages.push(page); page.setDefaultTimeout(20000);
      await page.goto(base + '/transfer/'); await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    }
    await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
    await pages[0].waitForSelector('#transfer-app[data-screen=chat]');
    const code = await readTransferRoomCode(pages[0]);
    await pages[1].getByLabel('房间码', { exact: true }).fill(code);
    // The exact historical v2 controller still requires an explicit form submit.
    if (historicalVersion === 2) await pages[1].getByLabel('房间码', { exact: true }).press('Enter');
    await Promise.all(pages.map(page => page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.connection === 'connected'
      && window.__downloadProbe.channels.find(channel => channel.label === 'transfer-file-v1')?.readyState === 'closed', null, { polling: 100 })));
    await pages[0].locator('[data-action=members]').click();
    const members = await pages[0].getByRole('dialog', { name: '成员', exact: true }).locator('[data-member-id]').evaluateAll(items =>
      items.map(item => ({ id: item.dataset.memberId, self: Boolean(item.querySelector('[data-action=edit-name]')) })));
    await pages[0].keyboard.press('Escape');
    const currentRole = members.find(member => member.self).id < members.find(member => !member.self).id ? 'initiator' : 'responder';
    const observation = await pages[0].evaluate(() => ({ reasons: window.__downloadProbe.channelFailures,
      hellos: window.__downloadProbe.frames.filter(frame => frame.type === 'file-hello') }));
    assert.equal(observation.reasons.length, 1);
    const reason = observation.reasons[0].reason;
    assert.ok(['version-mismatch', 'channel-closed'].includes(reason));
    if (reason === 'version-mismatch') assert.ok(observation.hellos.some(frame => frame.direction === 'received' && frame.version === historicalVersion));
    const currentHint = reason === 'version-mismatch' ? '双方文件传输版本不一致，请双方刷新页面后重新加入'
      : '文件连接已关闭，请双方退出房间后重新加入';
    const historicalHint = '文件协议不兼容或不可用，请双方刷新后重试';
    for (const [index, page] of pages.entries()) {
      await page.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'blocked.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([1]) });
      await page.getByRole('button', { name: '发送', exact: true }).click();
      assert.match(await page.locator('[data-compose-notice]').textContent(), new RegExp(index === 0 ? currentHint : historicalHint));
      assert.equal(await page.locator('[data-file-phase]').count(), 0);
      const text = 'mixed-product-text-' + index; await page.getByLabel('输入消息', { exact: true }).fill(text);
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await pages[1 - index].getByText(text, { exact: true }).waitFor();
      await page.waitForFunction(() => {
        const receipt = [...document.querySelectorAll('[data-message-delivery]')].at(-1);
        if (receipt?.querySelector('[data-receipt-trigger]')) {
          const targets = [...receipt.querySelectorAll('[data-receipt-ack]')];
          return targets.length === 1 && targets.every(target => target.dataset.receiptAck === 'confirmed');
        }
        // Fixed historical v2/v3 products retain their original text display.
        return receipt?.textContent.endsWith('：已确认接收');
      });
      assert.equal(await page.evaluate(() => window.__downloadProbe.pickerCalls), 0);
    }
    assert.deepEqual(requests, []);
    (report.mixedProducts ??= []).push({ revision, historicalVersion, inputs, currentRole, observation, currentHint, historicalHint, textAcknowledgedBothDirections: true,
      downloadsStarted: 0, scope: 'Exact historical product module graph versus current v4. Real local Pages/DO and native RTC.' });
    check('mixed-v' + historicalVersion + '-v4-product-' + currentRole + '-accurate-hint-and-bidirectional-text');
    for (const page of pages) await exitTransferRoom(page);
    return currentRole;
  } finally {
    for (const context of contexts) await context.close().catch(() => {});
    await browser?.close();
  }
}

export async function verifyFileProductDownloadBrowser({ base, signed, policiesOnly = false, actionsOnly = false, timeoutsOnly = false, cancellationOnly = false, admissionOnly = false, closureOnly = false, generationOnly = false, sourceReadOnly = false, receiveOnly = false, deliveryOnly = false }) {
  assert.ok([policiesOnly, actionsOnly, timeoutsOnly, cancellationOnly, admissionOnly, closureOnly, generationOnly, sourceReadOnly, receiveOnly, deliveryOnly].filter(Boolean).length <= 1, 'Select one download subset');
  const complete = !policiesOnly && !actionsOnly && !timeoutsOnly && !cancellationOnly && !admissionOnly && !closureOnly && !generationOnly && !sourceReadOnly && !receiveOnly && !deliveryOnly;
  Object.assign(report, { startedAt: new Date().toISOString(), base, suite: policiesOnly ? 'policies-only' : actionsOnly ? 'receive-actions-only' : timeoutsOnly ? 'timeouts-and-actions-only' : cancellationOnly ? 'cancellation-and-actions-only' : admissionOnly ? 'admission-and-actions-only' : closureOnly ? 'source-closure-and-actions-only' : generationOnly ? 'generation-and-actions-only' : sourceReadOnly ? 'source-read-and-actions-only' : receiveOnly ? 'receive-recovery-and-actions-only' : deliveryOnly ? 'delivery-recovery-and-actions-only' : 'complete',
    selectedCoverage: { policies: !actionsOnly && !timeoutsOnly && !cancellationOnly && !admissionOnly && !closureOnly && !generationOnly && !sourceReadOnly && !receiveOnly && !deliveryOnly, defaultPolicy: true, receiveActions: !policiesOnly, requestTimeouts: complete || timeoutsOnly, waitingCancellation: complete || cancellationOnly, requestAdmission: complete || admissionOnly, sourceClosure: complete || closureOnly, remainingActions: complete, generationRecovery: complete || generationOnly, sourceReadRecovery: complete || sourceReadOnly, receiveRecovery: complete || receiveOnly, deliveryRecovery: complete || deliveryOnly, recoveryModules: complete, mixedV2V3: complete, activity28: complete } });
  await mkdir(out, { recursive: true });
  const script = await buildObservedFileProduct(report, false);
  report.bundleSha256 = createHash('sha256').update(script).digest('hex');
  const displaySession = startTestDisplay();
  const displayOwner = displaySession.child, displayExit = displaySession.exited;
  try {
    const isolation = await displaySession.ready; report.isolation = isolation;
    await runPolicy({ base, signed, script, verifyActions: !policiesOnly, actionsOnly, timeoutsOnly, cancellationOnly, admissionOnly, closureOnly, generationOnly, sourceReadOnly, receiveOnly, deliveryOnly, display: isolation.display, prompt: false, name: 'product-default.bin', sizeBytes: 16 * 1024 * 1024 });
    if (actionsOnly || timeoutsOnly || cancellationOnly || admissionOnly || closureOnly || generationOnly || sourceReadOnly || receiveOnly || deliveryOnly) { report.passed = true; return report; }
    await runPolicy({ base, signed, script, verifyActions: !policiesOnly, display: isolation.display, prompt: true, name: 'product-confirm.bin', sizeBytes: 262145 });
    await runPolicy({ base, signed, script, verifyActions: !policiesOnly, display: isolation.display, prompt: true, action: 'cancel', name: 'product-cancel.bin', sizeBytes: 1 });
    if (policiesOnly) { report.passed = true; return report; }
    for (const version of [2, 3]) {
      const roles = new Set();
      for (let attempt = 0; roles.size < 2 && attempt < 12; attempt++) roles.add(await verifyMixedProduct({ base, signed }, version, attempt));
      assert.deepEqual([...roles].sort(), ['initiator', 'responder'], 'Both actual RTC UUID roles must be observed');
    }
    report.stage = 'file-activity';
    report.fileActivity = await verifyFileActivityBrowser({ base, signed, out });
    report.passed = true;
  } catch (error) {
    report.failure = { stage: report.stage, name: error.name, message: error.message }; throw error;
  } finally {
    displayOwner.stdin.end(); report.displayExit = await bounded(displayExit);
    report.finishedAt = new Date().toISOString();
    await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  return report;
}
