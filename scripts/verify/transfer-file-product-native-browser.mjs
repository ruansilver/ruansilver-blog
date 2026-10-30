import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readFile, stat, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import path from 'node:path';
import { chromium } from 'playwright';
import { installFileVisibilityProbe } from './transfer-file-visibility.mjs';

// Observation only: all source reads, picker results and native I/O pass through.
function observeNativeProduct() {
  const state = window.__nativeProduct = { calls: [], frames: [], reads: [], selected: [], inputEvents: [], pcs: [], channels: [], sockets: [], unhandled: [], members: [] };
  const handles = new WeakMap(), streams = new WeakMap(), selectedFiles = new WeakMap();
  document.addEventListener('change', (event) => {
    if (event.target instanceof HTMLInputElement && event.target.type === 'file') {
      for (const file of event.target.files) {
        const selectedId = state.selected.length + 1;
        selectedFiles.set(file, selectedId);
        state.selected.push({ selectedId, sizeBytes: file.size, nativeFile: file instanceof File, trusted: event.isTrusted });
      }
    }
  }, true);
  document.addEventListener('cancel', (event) => { if (event.target instanceof HTMLInputElement && event.target.type === 'file') state.inputEvents.push({ type: 'cancel', trusted: event.isTrusted }); }, true);
  const addEventListener = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function(type, listener, options) {
    if (type === 'click' && this instanceof Element && this.id === 'transfer-app' && typeof listener === 'function') {
      return addEventListener.call(this, type, function(event) {
        const button = event.target.closest?.('[data-action=accept-file]');
        state.click = { transferId: button?.closest('[data-message-id]')?.dataset.transferId, trusted: event.isTrusted };
        state.clickStack = Boolean(button);
        try { return listener.call(this, event); }
        finally { state.clickStack = false; state.click = null; }
      }, options);
    }
    return addEventListener.call(this, type, listener, options);
  };
  const picker = window.showSaveFilePicker;
  state.nativePickerAvailable = typeof picker === 'function';
  if (picker) window.showSaveFilePicker = function(...args) {
    const preflight = state.preflight, row = preflight?.row, hint = row?.querySelector('[data-file-hint]');
    const button = row?.querySelector('[data-action=accept-file]');
    const call = { sinkId: state.calls.length + 1, transferId: state.click?.transferId,
      trusted: state.click?.trusted, clickStack: state.clickStack, active: navigator.userActivation.isActive,
      sameRow: row === document.querySelector(`[data-transfer-id="${state.click?.transferId}"][data-direction=receive]`),
      sameHint: hint === preflight?.hint, sameButton: button === preflight?.button,
      hint: window.__fileVisibility(hint), button: window.__fileVisibility(button),
      textComplete: hint?.textContent === '请选择新文件名；选择已有文件会立即清空它，取消传输不能恢复原文件。',
      phase: row?.dataset.filePhase, operations: {}, startedAtMs: Date.now() };
    state.calls.push(call);
    // No await or replacement result between the trusted click and native picker.
    const promise = Reflect.apply(picker, this, args);
    promise.then((handle) => {
      call.nativeHandle = handle instanceof FileSystemFileHandle; call.pickerSettledAtMs = Date.now();
      handles.set(handle, call);
    }, (error) => { call.pickerError = error.name; call.pickerSettledAtMs = Date.now(); });
    return promise;
  };
  function observeOperation(call, name, promise, success) {
    const op = call.operations[name] ??= { started: 0, settled: 0, rejected: 0 };
    op.started++; op.startedAtMs = Date.now();
    promise.then((value) => { success?.(value); op.settled++; op.settledAtMs = Date.now(); },
      () => { op.rejected++; op.settled++; op.settledAtMs = Date.now(); });
    return promise;
  }
  for (const name of ['createWritable', 'getFile']) {
    const native = FileSystemFileHandle.prototype[name];
    FileSystemFileHandle.prototype[name] = function(...args) {
      const promise = Reflect.apply(native, this, args), call = handles.get(this);
      if (!call) return promise;
      if (name === 'createWritable') call.keepExistingData = args[0]?.keepExistingData;
      return observeOperation(call, name, promise, (value) => {
        if (name === 'createWritable') { call.nativeStream = value instanceof FileSystemWritableFileStream; streams.set(value, call); }
        else call.finalSizeBytes = value.size;
      });
    };
  }
  for (const name of ['write', 'close', 'abort']) {
    const native = FileSystemWritableFileStream.prototype[name];
    FileSystemWritableFileStream.prototype[name] = function(...args) {
      const promise = Reflect.apply(native, this, args), call = streams.get(this);
      if (!call) return promise;
      if (name === 'write') { call.writeBytes = (call.writeBytes ?? 0) + args[0].byteLength; call.maxWriteBytes = Math.max(call.maxWriteBytes ?? 0, args[0].byteLength); }
      return observeOperation(call, name, promise);
    };
  }
  const slice = File.prototype.slice;
  File.prototype.slice = function(start, end, ...args) {
    const blob = Reflect.apply(slice, this, [start, end, ...args]), native = blob.arrayBuffer.bind(blob);
    blob.arrayBuffer = () => {
      const record = { selectedId: selectedFiles.get(this), start, end, startedAtMs: Date.now() }; state.reads.push(record);
      const promise = native();
      promise.then(() => { record.settledAtMs = Date.now(); }, () => { record.rejected = true; record.settledAtMs = Date.now(); });
      return promise;
    };
    return blob;
  };
  const metadata = (data) => {
    if (typeof data === 'string') {
      const frame = JSON.parse(data);
      return Object.fromEntries(['type', 'transferId', 'chunkBytes', 'sizeBytes', 'writtenBytes', 'sha256'].filter((key) => key in frame).map((key) => [key, frame[key]]));
    }
    const view = new DataView(data), hex = [...new Uint8Array(data, 4, 16)].map((v) => v.toString(16).padStart(2, '0')).join('');
    return { type: 'file-binary', transferId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
      offsetBytes: Number(view.getBigUint64(20)), payloadBytes: data.byteLength - 28 };
  };
  function channel(channel) {
    state.channels.push(channel);
    if (channel.label !== 'transfer-file-v1' || channel.protocol !== 'transfer-file-v1') return;
    const send = channel.send.bind(channel);
    channel.send = (data) => { const result = send(data); state.frames.push({ ...metadata(data), direction: 'sent', atMs: Date.now() }); return result; };
    channel.addEventListener('message', (event) => state.frames.push({ ...metadata(event.data), direction: 'received', trusted: event.isTrusted, atMs: Date.now() }));
  }
  const PC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends PC {
    constructor(...args) { super(...args); state.pcs.push(this); this.addEventListener('datachannel', (event) => channel(event.channel)); }
    createDataChannel(...args) { const result = super.createDataChannel(...args); channel(result); return result; }
  };
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(...args) {
      super(...args); state.sockets.push(this);
      this.addEventListener('message', ({ data }) => {
        const frame = JSON.parse(data);
        if (frame.type === 'join-accepted') state.memberId = frame.memberId;
        if (Array.isArray(frame.members)) state.members = frame.members.map(({ memberId }) => memberId);
      });
    }
  };
  window.addEventListener('unhandledrejection', (event) => state.unhandled.push(event.reason?.name ?? 'unknown'));
}

export async function verifyFileProductNativeBrowser({ base, signed, out, scenario = 'success' }) {
  assert.ok(['success', 'cancel'].includes(scenario));
  const exec = promisify(execFile), root = path.join(out, 'file-product-native');
  const displayOwner = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const ownerExit = new Promise((resolve) => displayOwner.once('exit', (code, signal) => resolve({ code, signal })));
  let ownerErrors = '';
  displayOwner.stderr.on('data', (bytes) => { ownerErrors += bytes; });
  const lines = createInterface({ input: displayOwner.stdout });
  const contexts = [], pages = [], errors = [];
  const report = { scenario, checks: [], samples: [], cancellations: [], dialogs: [], texts: [], captures: [], boundary: 'Actual signed local product + native RTC + product attach/filechooser.setFiles(owned host path) + native GTK save/cancel + unchanged native handle/stream; no permission bypass or injected errors. Source chooser is intercepted, not OS dialog interaction. Not full native faults/lifecycle, full S044, 20GB, mobile, total memory or cloud acceptance.' };
  let browser, stage = 'display', failure;
  async function diskHash(file) {
    const hash = createHash('sha256'); let sizeBytes = 0;
    for await (const bytes of createReadStream(file, { highWaterMark: 256 * 1024 })) { hash.update(bytes); sizeBytes += bytes.length; }
    return { sizeBytes, sha256: hash.digest('hex') };
  }
  async function fixture(file, sizeBytes) {
    const handle = await open(file, 'wx');
    try {
      for (let offset = 0; offset < sizeBytes;) {
        const bytes = Buffer.alloc(Math.min(256 * 1024, sizeBytes - offset));
        for (let i = 0; i < bytes.length; i++) bytes[i] = ((offset + i) * 71 + 3) % 256;
        const written = await handle.write(bytes); assert.equal(written.bytesWritten, bytes.length); offset += bytes.length;
      }
    } finally { await handle.close(); }
  }
  async function capture(page, name) {
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const session = await page.context().newCDPSession(page);
    let timer;
    try {
      const result = await Promise.race([session.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, fromSurface: true }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('Capture timeout'), { name: 'TimeoutError' })), 20000); })]);
      await writeFile(path.join(root, name), Buffer.from(result.data, 'base64'));
      report.captures.push({ name, method: 'actual rendered browser viewport after two animation frames', atMs: Date.now() });
    } finally { clearTimeout(timer); await session.detach(); }
  }
  async function dialog(action, file, screenshot) {
    const result = await exec('python3', ['scripts/verify/x11-file-dialog.py', '--run-pid', String(process.pid), '--display', report.isolation.display,
      '--action', action, '--path', file, '--screenshot', path.join(root, screenshot)], { timeout: 30000 });
    assert.ok((await stat(path.join(root, screenshot))).size > 0);
    report.dialogs.push({ ...JSON.parse(result.stdout), screenshot, atMs: Date.now() });
  }
  const row = (page, id) => page.locator(`[data-message-id="${id}"]`);
  async function text(source, target, id) {
    const value = `native-${id} 原文 <>&\n第二行`;
    await source.getByLabel('输入消息').fill(value);
    await source.getByRole('button', { name: '发送', exact: true }).click();
    const received = target.getByText(value, { exact: true });
    await received.waitFor(); assert.equal(await received.textContent(), value);
    await source.waitForFunction(() => [...document.querySelectorAll('[data-message-delivery]')].at(-1)?.textContent.endsWith('：已确认接收'));
    report.texts.push({ id, exactText: true, acknowledged: true });
  }
  async function offerFile(source, target, id, sizeBytes) {
    const sourcePath = path.join(root, `${id}-source.bin`);
    await fixture(sourcePath, sizeBytes);
    const beforeSource = await diskHash(sourcePath);
    await source.bringToFront();
    const chooserReady = source.waitForEvent('filechooser');
    await source.getByRole('button', { name: '添加附件', exact: true }).click();
    const chooser = await chooserReady; await chooser.setFiles(sourcePath);
    await source.waitForFunction((size) => window.__nativeProduct.selected.at(-1)?.sizeBytes === size, sizeBytes);
    const selection = await source.evaluate(() => window.__nativeProduct.selected.at(-1));
    assert.equal(selection.nativeFile, true); assert.equal(selection.trusted, true);
    await source.getByRole('button', { name: '发送', exact: true }).click();
    const offered = target.locator('[data-direction=receive][data-file-phase=offered]').last();
    await offered.waitFor();
    const receiverId = await offered.getAttribute('data-message-id'), transferId = await offered.getAttribute('data-transfer-id');
    const sourceId = await source.locator('[data-direction=send]').last().getAttribute('data-message-id');
    const offer = await source.evaluate((id) => window.__nativeProduct.frames.find((f) => f.direction === 'sent' && f.type === 'file-offer' && f.transferId === id), transferId);
    assert.equal(offer.sizeBytes, sizeBytes); assert.ok(offer.chunkBytes > 0 && offer.chunkBytes <= 16356);
    return { sourcePath, beforeSource, selection, sourceId, receiverId, transferId, offer };
  }
  async function prepareReceive(target, offered) {
    await target.bringToFront();
    await offered.evaluate((node) => {
      const hint = node.querySelector('[data-file-hint]'), button = node.querySelector('[data-action=accept-file]');
      const stream = node.closest('[data-message-stream]'), h = hint.getBoundingClientRect(), b = button.getBoundingClientRect(), s = stream.getBoundingClientRect();
      stream.scrollTop += (Math.min(h.top, b.top) + Math.max(h.bottom, b.bottom)) / 2 - (s.top + s.bottom) / 2;
    });
    const preflight = await offered.evaluate((node) => {
      const hint = node.querySelector('[data-file-hint]'), button = node.querySelector('[data-action=accept-file]');
      window.__nativeProduct.preflight = { row: node, hint, button };
      return { hint: window.__fileVisibility(hint), button: window.__fileVisibility(button), memberId: window.__nativeProduct.memberId };
    });
    assert.equal(preflight.hint.visible, true); assert.equal(preflight.button.visible, true);
    return preflight;
  }
  async function sample(source, target, id, sizeBytes, expectedChunk, existing) {
    stage = id;
    const { sourcePath, beforeSource, selection, sourceId, receiverId, transferId, offer } = existing ?? await offerFile(source, target, id, sizeBytes);
    const targetPath = path.join(root, `${id}-saved.bin`), offered = row(target, receiverId);
    if (expectedChunk) assert.equal(offer.chunkBytes, expectedChunk);
    // Exercise the independent text channel while this actual file is offered.
    await text(source, target, id);
    const preflight = await prepareReceive(target, offered);
    await capture(target, `${id}-before-receive.png`);
    await offered.getByRole('button', { name: '接收文件', exact: true }).click();
    await dialog('save', targetPath, `${id}-save-picker.png`);
    if (sizeBytes >= 16 * 1024 * 1024) {
      const phaseBefore = await row(target, receiverId).getAttribute('data-file-phase');
      assert.equal(phaseBefore, 'transferring');
      await text(source, target, `${id}-in-flight`);
      report.texts.at(-1).filePhaseBefore = phaseBefore;
    }
    await Promise.all([[source, sourceId], [target, receiverId]].map(([page, id]) => page.waitForFunction((id) =>
      document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === 'saved', id, { timeout: 120000 })));
    await source.waitForFunction(({ sourceId, transferId }) => [...document.querySelectorAll(`[data-message-id="${sourceId}"] [data-receiver-id]`)]
      .some((node) => node.dataset.transferId === transferId && node.querySelector('.transfer-meta')?.textContent === '已保存'), { sourceId, transferId });
    const local = await source.evaluate((id) => ({ frames: window.__nativeProduct.frames.filter((f) => f.transferId === id), memberId: window.__nativeProduct.memberId,
      members: window.__nativeProduct.members, reads: window.__nativeProduct.reads }), transferId);
    const remote = await target.evaluate((id) => ({ frames: window.__nativeProduct.frames.filter((f) => f.transferId === id),
      calls: window.__nativeProduct.calls.filter((c) => c.transferId === id), memberId: window.__nativeProduct.memberId }), transferId);
    assert.equal(remote.calls.length, 1);
    const call = remote.calls[0];
    for (const key of ['trusted', 'clickStack', 'active', 'sameRow', 'sameHint', 'sameButton', 'textComplete', 'nativeHandle', 'nativeStream']) assert.equal(call[key], true, key);
    assert.equal(call.hint.visible, true); assert.equal(call.button.visible, true); assert.equal(call.phase, 'offered'); assert.equal(call.keepExistingData, false);
    const chunks = Math.ceil(sizeBytes / offer.chunkBytes);
    for (const [name, count] of [['createWritable', 1], ['write', chunks], ['close', 1], ['getFile', 1]]) {
      assert.equal(call.operations[name]?.started ?? 0, count, name); assert.equal(call.operations[name]?.settled ?? 0, count, name); assert.equal(call.operations[name]?.rejected ?? 0, 0, name);
    }
    assert.equal(call.operations.abort?.started ?? 0, 0); assert.equal(call.writeBytes ?? 0, sizeBytes); assert.equal(call.finalSizeBytes, sizeBytes);
    assert.ok((call.maxWriteBytes ?? 0) <= offer.chunkBytes); assert.ok(local.reads.every((r) => r.settledAtMs && !r.rejected));
    assert.notEqual(local.memberId, remote.memberId); assert.ok(local.members.includes(remote.memberId));
    const sent = local.frames.filter((f) => f.direction === 'sent'), received = local.frames.filter((f) => f.direction === 'received');
    const expected = Array.from({ length: chunks }, (_, i) => ({ offsetBytes: i * offer.chunkBytes, payloadBytes: Math.min(offer.chunkBytes, sizeBytes - i * offer.chunkBytes) }));
    const blocks = (frames) => frames.filter((f) => f.type === 'file-binary').map(({ offsetBytes, payloadBytes }) => ({ offsetBytes, payloadBytes }));
    assert.deepEqual(blocks(sent), expected); assert.deepEqual(blocks(remote.frames.filter((f) => f.direction === 'received')), expected);
    assert.deepEqual(received.filter((f) => f.type === 'file-ack').map((f) => f.writtenBytes), expected.map((f) => f.offsetBytes + f.payloadBytes));
    assert.ok(remote.frames.filter((f) => f.direction === 'received').every((f) => f.trusted));
    const afterSource = await diskHash(sourcePath), saved = await diskHash(targetPath);
    assert.deepEqual(beforeSource, afterSource); assert.deepEqual(saved, beforeSource);
    for (const [frames, type] of [[sent, 'file-end'], [received, 'file-saved']]) {
      const ends = frames.filter((f) => f.type === type); assert.equal(ends.length, 1); assert.equal(ends[0].sizeBytes, sizeBytes); assert.equal(ends[0].sha256, saved.sha256);
    }
    assert.equal(sent.filter((f) => f.type === 'file-offer').length, 1); assert.equal(received.filter((f) => f.type === 'file-accept').length, 1);
    await capture(target, `${id}-saved.png`);
    report.samples.push({ id, sourceId, receiverId, transferId, sourceMemberId: local.memberId, receiverMemberId: remote.memberId,
      sourcePath, targetPath, sourceBefore: beforeSource, sourceAfter: afterSource, saved, chunkBytes: offer.chunkBytes, chunks,
      selectionMethod: 'Product attach -> Playwright intercepted filechooser.setFiles(owned host path); local disk-backed File, no buffer sample or OS source-dialog claim.', selection, preflight, call, frames: { source: local.frames, receiver: remote.frames } });
    report.checks.push(id); console.log(`PASS FILE PRODUCT NATIVE: ${id}`);
    return offer.chunkBytes;
  }
  async function cancellation(source, target, id, action) {
    stage = id;
    const initial = await offerFile(source, target, id, 4097);
    const { sourceId, receiverId, transferId, selection } = initial;
    const targetPath = path.join(root, `${id}-cancel-target.bin`);
    const hostState = async () => {
      try { return { exists: true, ...await diskHash(targetPath) }; }
      catch (error) { if (error.code === 'ENOENT') return { exists: false }; throw error; }
    };
    const before = { host: await hostState(), pickerCalls: await target.evaluate(() => window.__nativeProduct.calls.length) };
    const offered = row(target, receiverId);
    let preflight;
    if (action === 'reject') {
      await offered.getByRole('button', { name: '拒绝文件', exact: true }).click();
    } else {
      preflight = await prepareReceive(target, offered);
      await capture(target, `${id}-before-cancel.png`);
      await offered.getByRole('button', { name: '接收文件', exact: true }).click();
      await dialog('cancel', targetPath, `${id}-cancel-picker.png`);
    }
    const phase = action === 'reject' ? 'rejected' : 'failed';
    await Promise.all([[source, sourceId], [target, receiverId]].map(([page, rowId]) => page.waitForFunction(({ rowId, phase }) =>
      document.querySelector(`[data-message-id="${rowId}"]`)?.dataset.filePhase === phase, { rowId, phase })));
    const retry = row(source, sourceId).getByRole('button', { name: '重试文件', exact: true });
    await retry.waitFor();
    // An enabled product retry means cleanup completed and its original source is retained.
    await source.waitForFunction((sourceId) => !document.querySelector(`[data-message-id="${sourceId}"] [data-action=retry-file]`)?.disabled, sourceId);
    const local = await source.evaluate((selectedId) => ({ reads: window.__nativeProduct.reads.filter((r) => r.selectedId === selectedId),
      selected: window.__nativeProduct.selected, memberId: window.__nativeProduct.memberId }), selection.selectedId);
    const remote = await target.evaluate((transferId) => ({ calls: window.__nativeProduct.calls,
      frames: window.__nativeProduct.frames.filter((f) => f.transferId === transferId), memberId: window.__nativeProduct.memberId }), transferId);
    assert.deepEqual(local.reads, []);
    assert.equal(remote.calls.length, before.pickerCalls + (action === 'reject' ? 0 : 1));
    const call = remote.calls.find((c) => c.transferId === transferId);
    if (action === 'cancel') {
      assert.equal(call.pickerError, 'AbortError'); assert.ok(call.pickerSettledAtMs >= call.startedAtMs);
      assert.deepEqual(call.operations, {});
      for (const key of ['trusted', 'clickStack', 'active', 'sameRow', 'sameHint', 'sameButton', 'textComplete']) assert.equal(call[key], true, key);
      assert.equal(call.hint.visible, true); assert.equal(call.button.visible, true);
    } else assert.equal(call, undefined);
    assert.equal(remote.frames.filter((f) => ['file-accept', 'file-binary', 'file-ack', 'file-saved'].includes(f.type)).length, 0);
    const hostAfter = await hostState();
    assert.deepEqual(await diskHash(initial.sourcePath), initial.beforeSource);
    await capture(target, `${id}-${phase}.png`);
    await text(source, target, `${id}-terminal`);
    await source.bringToFront(); await retry.click();
    const next = target.locator('[data-direction=receive][data-file-phase=offered]').last(); await next.waitFor();
    const nextTransferId = await next.getAttribute('data-transfer-id'), nextReceiverId = await next.getAttribute('data-message-id');
    assert.notEqual(nextTransferId, transferId); assert.notEqual(nextReceiverId, receiverId);
    const offer = await source.evaluate((id) => window.__nativeProduct.frames.find((f) => f.direction === 'sent' && f.type === 'file-offer' && f.transferId === id), nextTransferId);
    report.cancellations.push({ id, action, sourceId, receiverId, transferId, selectedId: selection.selectedId,
      sourceMemberId: local.memberId, receiverMemberId: remote.memberId, before, hostAfter, preflight, call,
      frames: remote.frames, sourcePhase: phase, receiverPhase: phase, readsBeforeRetry: local.reads, nextTransferId, nextReceiverId });
    report.checks.push(id); console.log(`PASS FILE PRODUCT NATIVE: ${id}`);
    await sample(source, target, `${id}-recovery`, 4097, initial.offer.chunkBytes,
      { ...initial, transferId: nextTransferId, receiverId: nextReceiverId, offer });
    const recovery = report.samples.at(-1);
    assert.equal(recovery.sourceId, sourceId); assert.equal(recovery.selection.selectedId, selection.selectedId);
    if (call) assert.notEqual(recovery.call.sinkId, call.sinkId);
    assert.deepEqual(await source.evaluate(() => window.__nativeProduct.selected), local.selected);
    const reads = await source.evaluate((id) => window.__nativeProduct.reads.filter((r) => r.selectedId === id), selection.selectedId);
    assert.equal(reads.length, recovery.chunks); assert.ok(reads.every((r) => r.settledAtMs && !r.rejected));
    report.cancellations.at(-1).recoveryReads = reads;
    assert.equal(await row(target, receiverId).getAttribute('data-file-phase'), phase);
  }
  try {
    const first = await Promise.race([once(lines, 'line').then(([line]) => JSON.parse(line)),
      ownerExit.then(() => { throw new Error('Owned display failed before readiness'); })]);
    report.isolation = first;
    browser = await chromium.launch({ channel: 'chrome', headless: false,
      env: { ...process.env, DISPLAY: first.display, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/transfer-native-isolated-no-bus', GTK_USE_PORTAL: '0' },
      args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--window-size=1280,900'] });
    for (const sub of ['native-a', 'native-b']) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 820 },
        extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub, exp: Math.floor(Date.now() / 1000) + 900 }) } });
      contexts.push(context); context.setDefaultTimeout(20000);
      await context.addInitScript({ content: `(${installFileVisibilityProbe})();\n(${observeNativeProduct})();` });
      const page = await context.newPage(); pages.push(page); page.on('pageerror', (error) => errors.push(error.name));
      await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#transfer-app[data-controller-ready=true]');
      assert.equal(await page.evaluate(() => window.__nativeProduct.nativePickerAvailable), true);
    }
    stage = 'join'; const [a, b] = pages;
    await a.getByRole('button', { name: '创建房间', exact: true }).click();
    await a.waitForSelector('#transfer-app[data-screen=chat]');
    const code = await a.locator('[data-action=copy-code]').textContent();
    await b.getByLabel('房间码', { exact: true }).fill(code);
    await b.getByRole('button', { name: '加入', exact: true }).click();
    await Promise.all(pages.map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
    if (scenario === 'cancel') {
      await cancellation(a, b, 'a-to-b-reject', 'reject');
      await cancellation(b, a, 'b-to-a-gtk-cancel', 'cancel');
    } else for (const [from, to, direction] of [[a, b, 'a-to-b'], [b, a, 'b-to-a']]) {
      const chunk = await sample(from, to, `${direction}-one`, 1);
      for (const [name, size] of [['zero', 0], ['below', chunk - 1], ['equal', chunk], ['above', chunk + 1], ['multi-16mib', 16 * 1024 * 1024]]) {
        await sample(from, to, `${direction}-${name}`, size, chunk);
      }
    }
    stage = 'cleanup';
    for (const page of pages) await page.getByRole('button', { name: '退出房间', exact: true }).click();
    await Promise.all(pages.map((page) => page.waitForFunction(() => window.__nativeProduct.pcs.every((pc) => pc.connectionState === 'closed')
      && window.__nativeProduct.channels.every((channel) => channel.readyState === 'closed') && window.__nativeProduct.sockets.every((socket) => socket.readyState === WebSocket.CLOSED))));
    report.cleanup = await Promise.all(pages.map((page) => page.evaluate(() => ({ pcsClosed: window.__nativeProduct.pcs.every((pc) => pc.connectionState === 'closed'),
      channelsClosed: window.__nativeProduct.channels.every((channel) => channel.readyState === 'closed'), socketsClosed: window.__nativeProduct.sockets.every((socket) => socket.readyState === WebSocket.CLOSED),
      unhandled: window.__nativeProduct.unhandled }))));
    assert.deepEqual(errors, []); for (const item of report.cleanup) assert.deepEqual(item.unhandled, []);
    report.passed = true;
  } catch (error) {
    failure = error; report.failure = { stage, name: error.name, assertionLine: Number(error.stack?.match(/transfer-file-product-native-browser\.mjs:(\d+)/)?.[1]) || undefined };
    report.failureState = await Promise.all(pages.map(async (page) => page.evaluate(() => ({
      screen: document.querySelector('#transfer-app')?.dataset.screen, connection: document.querySelector('#transfer-app')?.dataset.connection,
      selected: window.__nativeProduct.selected, inputEvents: window.__nativeProduct.inputEvents, calls: window.__nativeProduct.calls, memberId: window.__nativeProduct.memberId,
      rows: [...document.querySelectorAll('[data-message-id][data-file-phase]')].map((n) => ({ id: n.dataset.messageId, phase: n.dataset.filePhase })),
      frames: window.__nativeProduct.frames, unhandled: window.__nativeProduct.unhandled,
    })).catch(() => ({ unavailable: true }))));
  } finally {
    const bounded = async (work, name, ms = 10000) => {
      let timer;
      try { return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(name), { name: 'TimeoutError' })), ms); })]); }
      finally { clearTimeout(timer); }
    };
    report.cleanupErrors = [];
    const cleanup = async (name, work) => { try { await bounded(work, name); } catch (error) { report.cleanupErrors.push({ stage: name, name: error.name }); } };
    for (const context of contexts) await cleanup('context-close', context.close());
    if (browser) await cleanup('browser-close', browser.close());
    displayOwner.stdin.end();
    try { report.displayExit = await bounded(ownerExit, 'display-close', 15000); }
    catch (error) { displayOwner.kill('SIGTERM'); report.displayExit = await bounded(ownerExit, 'display-terminate', 15000); report.cleanupErrors.push({ stage: 'display-close', name: error.name }); }
    lines.close();
    try { report.isolationClosed = JSON.parse(await readFile(path.join(root, 'isolation-closed.json'), 'utf8')); }
    catch (error) { report.cleanupErrors.push({ stage: 'display-receipt-read', name: error.name }); }
    if (report.displayExit.code !== 0 || report.isolationClosed?.launcherPid !== process.pid
      || report.isolationClosed?.xephyrPid !== report.isolation?.xephyrPid || report.isolationClosed?.xephyrExitCode == null) {
      report.cleanupErrors.push({ stage: 'display-receipt', name: 'Error' });
    }
    if (report.cleanupErrors.length && !failure) { failure = new Error('Native cleanup failed'); report.passed = false; }
    report.ownerErrors = ownerErrors; report.pageErrors = errors;
    await writeFile(path.join(out, 'file-product-native-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  }
  if (failure) throw failure;
  return { passed: true, checks: report.checks.length, samples: report.samples.length, report: 'file-product-native-report.json' };
}
