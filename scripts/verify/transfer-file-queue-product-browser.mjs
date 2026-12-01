import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { startTestDisplay } from './x11-test-display.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';
import { buildObservedFileProduct, observeFileProductReads, snapshotFileProduct } from './transfer-file-product-observer.mjs';
import { observeProduct, launchProductDownloadChrome, bounded, hashFile } from './transfer-file-product-download-browser.mjs';

const sourceKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType'];
const requestKeys = [...sourceKeys, 'requestId', 'requestSequence', 'requestGeneration'];
const exec = promisify(execFile);
async function reader(context, page) {
  const session = await context.newCDPSession(page);
  return async (fn, argument = null) => {
    const result = await session.send('Runtime.evaluate', {
      expression: `(${fn.toString()})(${JSON.stringify(argument)})`, returnByValue: true, awaitPromise: true, userGesture: false,
    });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
}
async function until(predicate, label, timeoutMs = 30000) {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) { const value = await predicate(); if (value) return value; await sleep(100); }
  throw new Error('Product queue timed out: ' + label);
}
function observeQueue() {
  window.__queueInputs = []; window.__queueText = [];
  for (const type of ['pointerdown', 'pointerup', 'keydown', 'click']) document.addEventListener(type, event => {
    window.__queueInputs.push({ type, trusted: event.isTrusted, at: performance.now(), active: navigator.userActivation.isActive,
      action: event.target?.closest?.('[data-action]')?.dataset.action });
  }, true);
  const PC = window.RTCPeerConnection;
  const watch = channel => {
    if (channel.label !== 'transfer-text-v1') return;
    const channelId = window.__downloadProbe.channels.indexOf(channel);
    const record = (data, direction) => { if (typeof data === 'string') window.__queueText.push({ ...JSON.parse(data), channelId, direction }); };
    const send = channel.send;
    channel.send = function(data) { const result = Reflect.apply(send, this, [data]); record(data, 'sent'); return result; };
    channel.addEventListener('message', event => record(event.data, 'received'));
  };
  window.RTCPeerConnection = class extends PC {
    constructor(...args) { super(...args); this.addEventListener('datachannel', event => watch(event.channel)); }
    createDataChannel(...args) { const channel = super.createDataChannel(...args); watch(channel); return channel; }
  };
}
// Hold only the completion of one actual native write. Preparation, transport,
// SW, byte integrity, cleanup and all selection actions remain the product's.
function holdWrite() {
  const original = WritableStreamDefaultWriter.prototype.write;
  window.__queueWrite = { held: false };
  WritableStreamDefaultWriter.prototype.write = function(chunk) {
    const writing = Reflect.apply(original, this, [chunk]);
    if (!window.__queueWrite.held && chunk instanceof Uint8Array && chunk.length) {
      window.__queueWrite.held = true; WritableStreamDefaultWriter.prototype.write = original;
      return writing.then(value => new Promise(resolve => {
        window.__queueWrite.nativeBytes = chunk.byteLength;
        window.__releaseQueueWrite = () => resolve(value);
      }));
    }
    return writing;
  };
}

export async function verifyFileQueueProduct({ base, signed, out, promptPolicy = null }) {
  assert.ok([null, 'save', 'cancel'].includes(promptPolicy));
  const native = path.join(out, 'file-product-native');
  const root = promptPolicy ? path.join(native, 'queue-prompt-' + promptPolicy) : path.join(out, 'file-queue-product');
  if (!promptPolicy) await mkdir(root, { recursive: true });
  const report = { startedAt: new Date().toISOString(), checks: [], errors: [], cleanup: [], downloads: [],
    policy: promptPolicy ? 'prompt-' + promptPolicy : 'default', applicationDeliveries: [], systemOutcomes: [], dialogs: [],
    browserDownloadEvents: [],
    scope: 'Complete current page, real local Pages/DO/RTC/default SW; three new system Chrome default contexts with native delegate. Only an actual write completion is held. Prompt cases set the primary receiver preference before launch and operate real GTK. Passive Page download events observe terminal state only, never prove permission or disk persistence. No receiver.select override, synthetic sink, timeout change, download behavior setting or download interception.' };
  const script = await buildObservedFileProduct(report, false, { activity: true, slots: true });
  report.bundleSha256 = createHash('sha256').update(script).digest('hex');
  const display = startTestDisplay(), owned = [], pages = [], reads = [], downloadReads = [], directories = [];
  const check = (name, detail = {}) => { report.checks.push({ name, ...detail }); console.log('PASS ' + name); };
  const stage = name => { report.stage = name; console.log('QUEUE_PRODUCT ' + name); };
  const snapshot = i => snapshotFileProduct({ evaluate: reads[i] });
  const state = (i, name) => reads[i](name => window.__catalogOwner().fileReceiver.records().find(r => r.source.name === name), name);
  const row = (i, name) => pages[i].locator('[data-direction=receive]').filter({ hasText: name });
  const action = async (i, name, label) => { await pages[i].bringToFront(); await row(i, name).getByRole('button', { name: label, exact: true }).click(); };
  const items = i => downloadReads[i](() => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
    .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state, filePath: item.filePath })));
  async function send(index, files) {
    await pages[index].bringToFront(); await pages[index].getByLabel('选择文件', { exact: true }).setInputFiles(files);
    await pages[index].getByRole('button', { name: '发送', exact: true }).click();
    await until(() => reads[index](names => names.every(name => Array.from(window.__catalogOwner().fileSources.keys()).some(id => {
      const s = window.__catalogOwner().fileSender.get(id); return s.targets.some(t => t.source?.name === name)
        && s.targets.every(t => t.notification === 'notified');
    })), files.map(f => f.name)), 'all directory ACKs');
  }
  async function applicationDelivery(index, file, expectedIntent) {
    const record = await until(async () => { const r = await state(index, file.name); return r?.state === 'delivered' && r.cleanup === 'complete' && r; }, 'delivery ' + file.name);
    if (expectedIntent) assert.equal(record.intentId, expectedIntent);
    const s = await snapshot(index);
    const request = s.frames.filter(f => f.direction === 'sent' && f.type === 'file-source-request' && f.requestId === record.request.requestId);
    const offer = s.frames.filter(f => f.direction === 'received' && f.type === 'file-offer' && f.transferId === record.transferId);
    const delivered = s.frames.filter(f => f.direction === 'sent' && f.type === 'file-delivered' && f.transferId === record.transferId);
    assert.equal(request.length, 1); assert.equal(offer.length, 1); assert.equal(delivered.length, 1);
    for (const key of sourceKeys) assert.equal(record.source[key], record.request[key]);
    for (const key of requestKeys) { assert.equal(request[0][key], record.request[key]); assert.equal(offer[0][key], record.request[key]); }
    const generations = await reads[index](id => window.__catalogOwner().rtc.files.generations(id), record.memberId);
    assert.equal(record.source.sourceGeneration, generations.remote);
    assert.equal(record.request.requestGeneration, generations.local);
    assert.equal(s.transfers[record.transferId].receivedBytes, file.buffer.length);
    const senderIndex = await until(async () => {
      for (let i = 0; i < reads.length; i++) if (await reads[i](id => window.__catalogOwner().view.selfId === id, record.memberId)) return { index: i };
    }, 'source member identity');
    const senderTarget = await until(() => reads[senderIndex.index](transferId => {
      const owner = window.__catalogOwner();
      return Array.from(owner.fileSources.keys(), id => owner.fileSender.get(id)).flatMap(source => source.targets)
        .find(target => target.transferId === transferId && target.content === 'delivered' && target.cleanup === 'complete');
    }, record.transferId), 'sender delivery and cleanup');
    assert.deepEqual(senderTarget.source, record.source);
    assert.ok(!s.received.some(r => r.source.name === file.name && r.cleanup === 'pending'));
    const evidence = { index, record, generations, senderIndex: senderIndex.index, senderTarget,
      request: request[0], offer: offer[0], delivered: delivered[0] };
    report.applicationDeliveries.push(evidence);
    return { evidence, snapshot: s };
  }
  async function nativeDialog(index, file, action) {
    assert.ok(promptPolicy && index === 1);
    const target = path.join(directories[index], file.name);
    const screenshot = path.join(root, file.name + '-' + action + '-dialog.png');
    const startedAtMs = Date.now();
    const result = await exec('python3', ['scripts/verify/x11-file-dialog.py', '--run-pid', String(process.pid),
      '--display', report.isolation.display, '--action', action, '--path', target, '--screenshot', screenshot], { timeout: 30000 });
    const dialog = { index, fileName: file.name, action, target, screenshot, startedAtMs, finishedAtMs: Date.now(), ...JSON.parse(result.stdout) };
    assert.equal(dialog.browserPid, report.chromeResources[index].pid);
    assert.equal(dialog.hostUnmapped, true);
    report.dialogs.push(dialog);
    return dialog;
  }
  async function finish(index, file, expectedIntent, systemAction = 'save') {
    const { evidence, snapshot: s } = await applicationDelivery(index, file, expectedIntent);
    const beforeSystem = promptPolicy && index === 1 ? await Promise.all([0, 1, 2].map(snapshot)) : null;
    if (beforeSystem) {
      await pages[index].screenshot({ path: path.join(root, file.name + '-application-delivered.png'), fullPage: true });
      // The first save dialog is handled while its real write is held so that
      // subsequent selections use the actual page, unobstructed by the picker.
      if (!report.dialogs.some(d => d.index === index && d.fileName === file.name)) await nativeDialog(index, file, systemAction);
    }
    if (systemAction === 'cancel') {
      assert.ok(beforeSystem);
      const begin = report.browserDownloadEvents.find(event => event.index === index && event.type === 'downloadWillBegin'
        && event.suggestedFilename === file.name);
      assert.ok(begin);
      const terminal = await until(() => report.browserDownloadEvents.find(event => event.index === index
        && event.type === 'downloadProgress' && event.guid === begin.guid && event.state === 'canceled'), 'native browser cancellation ' + file.name);
      const dialog = report.dialogs.find(dialog => dialog.index === index && dialog.fileName === file.name);
      assert.equal(dialog.action, 'cancel'); assert.ok(terminal.atMs >= dialog.startedAtMs);
      const browserItems = await items(index);
      assert.ok(!browserItems.some(item => item.url === begin.url), 'Chrome omits the picker-cancelled item without a target path');
      const target = path.join(directories[index], file.name);
      await assert.rejects(stat(target), { code: 'ENOENT' });
      assert.ok(s.downloads.some(event => event.type === 'register' && event.name === file.name && begin.url.endsWith(event.token)));
      const afterSystem = await Promise.all([0, 1, 2].map(snapshot));
      for (let i = 0; i < 3; i++) {
        assert.deepEqual(afterSystem[i].received, beforeSystem[i].received);
        assert.deepEqual(afterSystem[i].sources, beforeSystem[i].sources);
        assert.deepEqual(afterSystem[i].counters, beforeSystem[i].counters);
        assert.deepEqual(afterSystem[i].frames, beforeSystem[i].frames);
      }
      report.systemOutcomes.push({ ...evidence, action: systemAction, begin, terminal, browserItems, target, targetAbsent: true, beforeSystem, afterSystem });
      check('system-cancel-keeps-original-application-delivery-errors-and-waiting-intents');
      return;
    }
    const item = await until(async () => (await items(index)).find(item => item.state === 2 && item.fileName === file.name), 'native browser completion ' + file.name);
    assert.equal(item.filePath, path.join(directories[index], file.name));
    const actual = await hashFile(item.filePath), expected = { sizeBytes: file.buffer.length, sha256: createHash('sha256').update(file.buffer).digest('hex') };
    assert.deepEqual(actual, expected);
    assert.ok(s.downloads.some(event => event.type === 'register' && event.name === file.name && item.url.endsWith(event.token)));
    report.downloads.push({ ...evidence, item, actual, expected });
    report.systemOutcomes.push({ ...evidence, action: systemAction, item, actual, expected, beforeSystem });
  }
  async function text(from, label) {
    const value = `queue-product-${label}-${from}`;
    await pages[from].bringToFront(); await pages[from].getByLabel('输入消息').fill(value); await pages[from].getByLabel('输入消息').press('Enter');
    await until(() => reads[from](text => window.__catalogOwner().view.messages.some(m => m.text === text
      && m.textReceipt?.recipients.length === 2 && m.textReceipt.recipients.every(r => r.status === 'confirmed')), value), 'exact text ACK');
    for (const index of [0, 1, 2].filter(i => i !== from)) {
      await pages[index].bringToFront(); await pages[index].mouse.move(80, 120); await pages[index].mouse.move(160, 180);
    }
    const message = await until(() => reads[from](text => window.__catalogOwner().view.messages.find(m => m.text === text
      && m.textReceipt.recipients.every(r => r.readStatus === 'read')), value), 'exact text read');
    const frames = await reads[from](() => window.__queueText);
    const sent = frames.filter(f => f.type === 'text' && f.direction === 'sent' && f.text === value);
    assert.equal(sent.length, 2);
    for (const f of sent) for (const type of ['text-ack', 'text-read']) assert.ok(frames.some(a => a.direction === 'received'
      && a.type === type && a.channelId === f.channelId && a.sequence === f.sequence));
    (report.textReceipts ??= []).push({ from, message, sent, acknowledgements: frames.filter(f => sent.some(s =>
      f.channelId === s.channelId && f.sequence === s.sequence) && ['text-ack', 'text-read'].includes(f.type)) });
  }
  const waitingResources = async () => reads[1](() => ({ counters: { ...window.__catalogCounters },
    requests: window.__downloadProbe.frames.filter(f => f.type === 'file-source-request').length,
    offers: window.__downloadProbe.frames.filter(f => f.type === 'file-offer').length,
    downloads: window.__downloadProbe.downloads, slots: window.__catalogSlots(),
    iframes: document.querySelectorAll('iframe').length, bytes: window.__catalogResources.usedBytes }));
  async function waitWithoutInput(label, names) {
    const before = await waitingResources(), records = await Promise.all(names.map(name => state(1, name)));
    const clock = () => reads[1](() => ({ wall: Date.now(), monotonic: performance.now(), active: navigator.userActivation.isActive,
      inputCount: window.__queueInputs.length }));
    const bindings = () => reads[1](names => window.__catalogOwner().fileReceiver.records().filter(r => names.includes(r.source.name))
      .map(r => ({ memberId: r.memberId, source: r.source, generations: window.__catalogOwner().rtc.files.generations(r.memberId) })), names);
    const bound = await bindings();
    for (const b of bound) assert.equal(b.source.sourceGeneration, b.generations.remote);
    const start = await clock(), samples = [];
    do { await sleep(250); samples.push(await clock()); } while (samples.at(-1).monotonic - start.monotonic < 16000);
    const end = samples.at(-1);
    assert.ok(end.wall - start.wall >= 15000); assert.equal(end.active, false); assert.equal(end.inputCount, start.inputCount);
    assert.deepEqual(await waitingResources(), before);
    assert.deepEqual(await Promise.all(names.map(name => state(1, name))), records);
    assert.deepEqual(await bindings(), bound);
    for (const r of records) { assert.ok(['queued', 'ready'].includes(r.state)); assert.ok(r.intentId); assert.equal(r.request, undefined); assert.equal(r.transferId, undefined); }
    (report.waits ??= []).push({ label, start, end, samples, records, bindings: bound, resources: before });
    check(label + '-over-15-seconds-with-no-input-or-early-content');
  }
  try {
    report.isolation = await display.ready;
    await mkdir(root, { recursive: true });
    stage('launch');
    for (let index = 0; index < 3; index++) {
      const directory = path.join(root, `downloads-${index}`); directories.push(directory);
      const prompt = !!promptPolicy && index === 1;
      const chrome = await launchProductDownloadChrome({ profile: `/tmp/ruansilver-queue-product-${process.pid}-${promptPolicy ?? 'default'}-${index}`,
        downloads: directory, display: report.isolation.display, prompt });
      owned.push(chrome); report.browser = chrome.browser.version();
      (report.chromeResources ??= []).push({ index, pid: chrome.chromePid, debuggingPort: chrome.debuggingPort, prompt });
      const downloadsPage = await chrome.context.newPage(); await downloadsPage.goto('chrome://downloads/');
      downloadReads.push(await reader(chrome.context, downloadsPage));
      await chrome.context.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': await signed({ sub: `queue-product-${process.pid}-${index}` }) });
      for (const observer of [observeProduct, observeFileProductReads, observeQueue]) await chrome.context.addInitScript(observer);
      await chrome.context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route => route.fulfill({ contentType: 'text/javascript', body: script }));
      const page = await chrome.context.newPage(); pages.push(page); reads.push(await reader(chrome.context, page));
      if (promptPolicy) {
        // Passive Page notifications observe the native DownloadItem even when
        // Chrome omits a cancelled save picker from its visible downloads list.
        // Page.enable does not install a DevTools download delegate.
        const session = await chrome.context.newCDPSession(page);
        for (const type of ['downloadWillBegin', 'downloadProgress']) session.on('Page.' + type, event => {
          report.browserDownloadEvents.push({ index, type, atMs: Date.now(), ...event });
        });
        await session.send('Page.enable');
      }
      page.on('pageerror', error => report.errors.push({ index, message: error.message }));
      await page.goto(base + '/transfer/'); await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    }
    await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
    await pages[0].waitForSelector('#transfer-app[data-screen=chat]'); const code = await readTransferRoomCode(pages[0]);
    for (const page of pages.slice(1)) { await page.bringToFront(); await page.getByLabel('房间码', { exact: true }).fill(code); }
    for (const read of reads) await until(() => read(() => Array.from(window.__catalogOwner().fileCapabilities.values()).filter(v => v.ready).length === 2), 'three-member ready');
    const files = Array.from({ length: 5 }, (_, i) => ({ name: `product-queue-${i}.bin`, mimeType: 'application/octet-stream', buffer: Buffer.alloc(262147 + i, 37 + i) }));
    const side = { name: 'product-other-member.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(131073, 81) };
    stage('directory'); await send(0, files);
    report.initial = await Promise.all([0, 1, 2].map(snapshot));
    for (const s of report.initial) { assert.deepEqual(s.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 }); assert.equal(s.iframes, 0); }
    assert.equal(report.initial[0].draft.length, 0); assert.equal(report.initial[1].received.length, 5); assert.equal(report.initial[2].received.length, 5);
    check('all-five-directories-visible-before-any-selection');
    await reads[1](holdWrite); await action(1, files[0].name, '接收文件');
    await until(() => reads[1](() => !!window.__releaseQueueWrite), 'real first write held');
    if (promptPolicy) await nativeDialog(1, files[0], 'save');
    stage('queue-selection');
    report.occupied = await snapshot(1);
    assert.equal(await row(1, files[4].name).getByRole('button', { name: '接收文件', exact: true }).isDisabled(), false,
      'A later file must remain selectable while the first real write is held');
    for (const i of [4, 2, 3]) await action(1, files[i].name, '接收文件');
    for (const i of [4, 2, 3]) assert.equal((await state(1, files[i].name)).state, 'queued');
    const cancelled = await state(1, files[2].name);
    await action(1, files[2].name, '取消等待'); assert.equal((await state(1, files[2].name)).state, 'cancelled');
    await action(1, files[2].name, '重试接收文件'); assert.notEqual((await state(1, files[2].name)).intentId, cancelled.intentId);
    await action(1, files[3].name, '取消等待');
    report.queued = await snapshot(1);
    assert.equal(report.queued.requestActivity, 3); assert.equal(report.queued.protecting, 1);
    assert.equal(report.queued.counters.sinks, report.occupied.counters.sinks);
    assert.equal(report.queued.frames.filter(f => f.type === 'file-source-request').length, 1);
    check('trusted-out-of-order-selections-cancel-and-reselect-use-only-receiver-queue');
    await pages[1].screenshot({ path: path.join(root, 'queued.png'), fullPage: true });
    await waitWithoutInput('queued', [files[4].name, files[2].name]);
    stage('independent-peers');
    await action(2, files[1].name, '接收文件'); await finish(2, files[1]);
    await send(2, [side]); await action(1, side.name, '接收文件'); await finish(1, side);
    assert.equal((await state(1, files[4].name)).state, 'queued');
    assert.equal((await state(1, files[0].name)).state, 'transferring');
    await text(0, 'busy'); check('other-receiver-and-other-sender-download-independently-with-exact-text-ACK-read');
    stage('ready'); await reads[1](() => window.__releaseQueueWrite()); await finish(1, files[0]);
    await until(async () => (await state(1, files[4].name)).state === 'ready', 'head ready');
    await until(() => reads[1](() => !window.__catalogOwner().fileActivity.size), 'real I/O cleanup');
    report.readyActivity = await reads[1](() => ({ wakeDesired: window.__catalogOwner().wakeDesired,
      protecting: window.__catalogOwner().protectingLeave, requests: window.__catalogOwner().requestActivity.size }));
    assert.deepEqual(report.readyActivity, { wakeDesired: false, protecting: true, requests: 2 });
    await pages[1].bringToFront(); await pages[1].screenshot({ path: path.join(root, 'ready.png'), fullPage: true });
    await waitWithoutInput('ready', [files[4].name, files[2].name]);
    check('pure-waiting-retains-leave-protection-without-wake-lock-desire');
    const readyBeforeCancel = await state(1, files[4].name);
    await action(1, files[4].name, '取消等待');
    assert.equal((await state(1, files[2].name)).state, 'ready');
    await action(1, files[4].name, '重试接收文件');
    assert.equal((await state(1, files[4].name)).state, 'queued');
    assert.notEqual((await state(1, files[4].name)).intentId, readyBeforeCancel.intentId);
    for (const i of [2, 4]) {
      const ready = await state(1, files[i].name); assert.equal(ready.state, 'ready');
      const count = (await snapshot(1)).counters.sinks;
      await action(1, files[i].name, '继续下载文件');
      const gesture = await reads[1](() => window.__downloadProbe.clicks.at(-1)); assert.ok(gesture.trusted && gesture.active);
      const systemAction = promptPolicy === 'cancel' && i === 2 ? 'cancel' : 'save';
      await finish(1, files[i], ready.intentId, systemAction);
      assert.equal((await snapshot(1)).counters.sinks, count + 1);
      (report.readyClicks ??= []).push(gesture);
      if (systemAction === 'cancel') {
        assert.equal((await state(1, files[4].name)).state, 'ready');
        await pages[1].screenshot({ path: path.join(root, 'system-cancel-next-ready.png'), fullPage: true });
        await waitWithoutInput('ready-after-system-cancel', [files[4].name]);
      }
    }
    check(promptPolicy === 'cancel' ? 'new-trusted-click-after-system-cancel-saves-next-file-with-same-intent'
      : 'ready-cancel-hands-off-head-and-new-clicks-complete-three-same-sender-native-files');
    await until(() => reads[1](() => !window.__catalogOwner().requestActivity.size && !window.__catalogOwner().fileActivity.size
      && !window.__catalogOwner().protectingLeave && !window.__catalogOwner().wakeDesired), 'all local choices drained');
    report.final = await Promise.all([0, 1, 2].map(snapshot));
    assert.equal((await state(1, files[1].name)).intentId, undefined); assert.equal((await state(1, files[3].name)).request, undefined);
    for (const s of report.final) { assert.equal(s.reservedBytes, 65536); assert.equal(s.requestActivity, 0); assert.equal(s.fileActivity, 0); }
    for (let i = 0; i < 3; i++) {
      assert.equal((await readdir(directories[i])).length, report.downloads.filter(d => d.index === i).length);
      assert.ok(report.final[i].received.every(r => !['queued', 'ready'].includes(r.state)));
    }
    check('all-selected-intents-explicitly-drained-unselected-and-cancelled-files-never-started');
    await text(1, 'drained'); await text(2, 'drained');
    await pages[1].bringToFront(); await row(1, files[4].name).scrollIntoViewIfNeeded();
    await pages[1].screenshot({ path: path.join(root, 'drained.png'), fullPage: true });
    assert.equal(report.applicationDeliveries.length, 5);
    assert.equal(report.downloads.length, promptPolicy === 'cancel' ? 4 : 5);
    assert.equal(report.systemOutcomes.filter(item => item.action === 'cancel').length, promptPolicy === 'cancel' ? 1 : 0);
    assert.equal(report.textReceipts.flatMap(receipt => receipt.sent).length, 6);
    if (promptPolicy) assert.equal(report.dialogs.length, 4);
    check(promptPolicy === 'cancel' ? 'four-native-SHA-one-system-cancel-and-six-exact-text-ACK-read-pairs'
      : 'five-native-files-match-independent-SHA-and-six-exact-text-ACK-read-pairs');
    assert.deepEqual(report.errors, []); report.passed = true;
  } catch (error) {
    report.failure = { stage: report.stage, message: error.message, stack: error.stack };
    report.failureSnapshots = await Promise.all(reads.map(read => snapshotFileProduct({ evaluate: read }).catch(() => null)));
    report.failureBrowserItems = await Promise.all(downloadReads.map((_, index) => items(index).catch(() => null)));
    throw error;
  } finally {
    for (const [index, page] of pages.entries()) {
      try {
        await reads[index](() => window.__releaseQueueWrite?.());
        if (await page.locator('#transfer-app[data-screen=chat]').count()) await exitTransferRoom(page);
        await until(() => reads[index](() => window.__catalogResources.usedBytes === 0 && window.__downloadProbe.beforeUnload.size === 0
          && window.__downloadProbe.channels.every(c => c.readyState === 'closed')), 'page cleanup', 15000);
        report.cleanup.push({ index, resourcesZero: true });
      } catch (error) { report.cleanup.push({ index, error: error.message }); }
    }
    for (const [index, chrome] of owned.entries()) (report.chromeCleanup ??= []).push({ index, ...await chrome.close() });
    display.child.stdin.end(); report.displayExit = await bounded(display.exited);
    report.displayCleanup = await readFile(path.join(native, 'isolation-closed.json'), 'utf8').then(JSON.parse)
      .catch(error => ({ error: error.message, output: display.output }));
    if (report.passed && (report.displayExit.code !== 0 || report.displayCleanup.error)) report.passed = false;
    if (report.passed && !report.cleanup.every(r => r.resourcesZero)) { report.passed = false; report.cleanupFailure = true; }
    await mkdir(root, { recursive: true });
    report.finishedAt = new Date().toISOString(); await writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  assert.equal(report.passed, true);
  return { passed: true, checks: report.checks.length, report: path.relative(out, path.join(root, 'report.json')) };
}
