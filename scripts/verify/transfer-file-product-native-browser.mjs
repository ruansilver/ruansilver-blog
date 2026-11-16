import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readFile, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { arch, cpus, freemem, platform, release, totalmem } from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import path from 'node:path';
import { chromium } from 'playwright';
import { installFileVisibilityProbe } from './transfer-file-visibility.mjs';
import { installNativeFileUiObservation, verifyNativeFileUi } from './transfer-file-product-native-ui.mjs';
import { fileMeshObservationScript, verifyFileMeshNative } from './transfer-file-mesh-native.mjs';
import { processIdentity, startTransferProcessSampler } from './transfer-process-sampler-client.mjs';
import { buildFileV2Measurement, fileV2MeasurementConfiguration, verifyFileV2Measurement } from './transfer-file-v2-measurement.mjs';

// Normal operations preserve native Promise/handle/stream identity. Explicit faults
// record actual native work separately from what the product receives.
function observeNativeProduct(scenario) {
  const state = window.__nativeProduct = { calls: [], frames: [], reads: [], selected: [], inputEvents: [], pcs: [], channels: [], sockets: [], unhandled: [], members: [],
    faults: {}, readFaults: {}, readHolds: {}, releases: {}, actions: [], diagnostics: [], unexpectedDiagnostics: 0, finally: [],
    realmId: crypto.randomUUID(), nativeEvents: [], beforeUnload: [] };
  state.nativeState = () => ({ pcs: state.pcs.map((pc) => ({ connectionState: pc.connectionState })),
    channels: state.channels.map((dc) => ({ label: dc.label, readyState: dc.readyState })),
    sockets: state.sockets.map((socket) => ({ readyState: socket.readyState })) });
  if (['peer-lifecycle', 'owner-cross-room', 'owner-soft-navigation', 'owner-reload', 'owner-page-close', 'root-bidirectional', 'root-retired-incoming'].includes(scenario)) window.addEventListener('beforeunload', (event) => state.beforeUnload.push({ trusted: event.isTrusted, atMs: Date.now() }));
  const handles = new WeakMap(), streams = new WeakMap(), selectedFiles = new WeakMap(), liveStreams = new Map();
  const nativeAbort = FileSystemWritableFileStream.prototype.abort;
  Object.defineProperty(state, 'liveStreamCount', { get: () => liveStreams.size });
  if (scenario === 'root-retired-incoming') Object.defineProperty(state, 'liveStreamIdentities', { get: () => [...liveStreams.values()].map(({ memberId, transferId, sinkId }) => ({ memberId, transferId, sinkId })) });
  const consoleError = console.error;
  console.error = (...args) => {
    if (args[0] === 'Transfer file operation failed') {
      const value = args[1];
      const valid = args.length === 2 && value && Object.keys(value).sort().join(',') === 'name,stage'
        && typeof value.stage === 'string' && typeof value.name === 'string';
      state.diagnostics.push(valid ? { stage: value.stage, name: value.name, atMs: Date.now() } : { invalidShape: true });
    } else state.unexpectedDiagnostics++;
    return Reflect.apply(consoleError, console, args);
  };
  state.forceCleanup = async (allowed) => {
    const unapproved = [];
    for (const [stream, call] of liveStreams) {
      if (allowed && !allowed.some((item) => item.memberId === call.memberId && item.sinkId === call.sinkId && item.transferId === call.transferId)) {
        unapproved.push({ sinkId: call.sinkId, transferId: call.transferId });
        continue;
      }
      const record = { ...(['owner-cross-room', 'root-bidirectional', 'root-retired-incoming'].includes(scenario) ? { memberId: call.memberId } : {}), sinkId: call.sinkId, transferId: call.transferId, operation: 'original-native-abort', started: 1, settled: 0, rejected: 0, startedAtMs: Date.now() };
      state.finally.push(record);
      try { await Reflect.apply(nativeAbort, stream, []); liveStreams.delete(stream); }
      catch (error) { record.name = error.name; record.rejected++; }
      finally { record.settled++; record.settledAtMs = Date.now(); }
    }
    return { operations: state.finally, liveStreamsRemaining: liveStreams.size, unapproved };
  };
  const empty = () => ({ started: 0, settled: 0, rejected: 0 });
  function hold(record, name, key, promise) {
    return promise.then((value) => new Promise((resolve) => {
      record.gate = { operation: name, position: 'after-native-settled-before-product-settled', heldAtMs: Date.now() };
      state.releases[key] = () => { record.gate.releasedAtMs = Date.now(); delete state.releases[key]; resolve(value); };
    }));
  }
  function observe(counts, promise, success) {
    counts.started++; counts.startedAtMs = Date.now();
    promise.then((value) => { success?.(value); counts.settled++; counts.settledAtMs = Date.now(); },
      () => { counts.rejected++; counts.settled++; counts.settledAtMs = Date.now(); });
    return promise;
  }
  function invoke(call, name, native, receiver, args, success) {
    const actual = call.actualNative[name] ??= empty(), exposed = call.productExposed[name] ??= empty();
    const fault = state.faults[call.transferId] ?? {};
    let promise;
    if (scenario === 'root-retired-incoming' && name === 'abort' && state.beforeNativeAbort
      && ['memberId', 'transferId', 'sinkId'].every((key) => state.beforeNativeAbort[key] === call[key])) {
      const key = `before-native:${call.memberId}:${call.transferId}:${call.sinkId}:abort`;
      const gate = call.beforeNativeGate = { operation: name, position: 'before-original-method', key,
        memberId: call.memberId, transferId: call.transferId, sinkId: call.sinkId, heldAtMs: Date.now() };
      delete state.beforeNativeAbort;
      promise = new Promise((resolve, reject) => {
        state.releases[key] = () => {
          gate.releasedAtMs = Date.now(); delete state.releases[key];
          try { observe(actual, Reflect.apply(native, receiver, args), success).then(resolve, reject); }
          catch (error) { reject(error); }
        };
      });
    } else if (fault[name]) {
      call.injections ??= []; call.injections.push({ operation: name, position: 'before-original-method', name: fault[name], atMs: Date.now() });
      promise = Promise.reject(new DOMException('private native fault sentinel', fault[name]));
    } else {
      promise = Reflect.apply(native, receiver, args);
      observe(actual, promise, success);
      if (name === 'getFile' && fault.sizeMismatch) promise = promise.then((file) => {
        const size = file.size;
        Object.defineProperty(file, 'size', { get: () => size + 1 });
        call.exposedSizeBytes = file.size;
        call.injections ??= []; call.injections.push({ operation: 'size', position: 'product-file-size-getter', actualSizeBytes: size, exposedSizeBytes: file.size, atMs: Date.now() });
        return file;
      });
      if (fault.hold === name || (name === 'write' && (fault.holdWrite || fault.holdWriteAt === actual.started))) {
        promise = hold(call, name, call.transferId, promise);
      }
    }
    observe(exposed, promise);
    if (name !== 'picker') call.operations[name] = exposed;
    return promise;
  }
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
        const action = event.target.closest?.('[data-action]');
        if (action) state.actions.push({ action: action.dataset.action, rowId: action.closest('[data-message-id]')?.dataset.messageId,
          transferId: action.closest('[data-message-id]')?.dataset.transferId, trusted: event.isTrusted, atMs: Date.now() });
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
    const call = { sinkId: state.calls.length + 1, transferId: state.click?.transferId, memberId: state.memberId,
      trusted: state.click?.trusted, clickStack: state.clickStack, active: navigator.userActivation.isActive,
      sameRow: row === document.querySelector(`[data-transfer-id="${state.click?.transferId}"][data-direction=receive]`),
      sameHint: hint === preflight?.hint, sameButton: button === preflight?.button,
      hint: window.__fileVisibility(hint), button: window.__fileVisibility(button),
      textComplete: hint?.textContent === '请选择新文件名；选择已有文件会立即清空它，取消传输不能恢复原文件。',
      phase: row?.dataset.filePhase, operations: {}, actualNative: {}, productExposed: {}, startedAtMs: Date.now() };
    state.calls.push(call);
    // No await or replacement result between the trusted click and native picker.
    const promise = invoke(call, 'picker', picker, this, args, (handle) => {
      call.nativeHandle = handle instanceof FileSystemFileHandle; call.pickerSettledAtMs = Date.now();
      handles.set(handle, call);
    });
    promise.catch((error) => { call.pickerError = error.name; call.pickerSettledAtMs = Date.now(); });
    return promise;
  };
  for (const name of ['createWritable', 'getFile']) {
    const native = FileSystemFileHandle.prototype[name];
    FileSystemFileHandle.prototype[name] = function(...args) {
      const call = handles.get(this);
      if (!call) return Reflect.apply(native, this, args);
      if (name === 'createWritable') call.keepExistingData = args[0]?.keepExistingData;
      return invoke(call, name, native, this, args, (value) => {
        if (name === 'createWritable') { call.nativeStream = value instanceof FileSystemWritableFileStream; streams.set(value, call); liveStreams.set(value, call); }
        else call.finalSizeBytes = value.size;
      });
    };
  }
  for (const name of ['write', 'close', 'abort']) {
    const native = FileSystemWritableFileStream.prototype[name];
    FileSystemWritableFileStream.prototype[name] = function(...args) {
      const call = streams.get(this);
      if (!call) return Reflect.apply(native, this, args);
      let batch;
      if (name === 'write') {
        batch = { offsetBytes: call.writeBytes ?? 0, sizeBytes: args[0].byteLength, startedAtMs: Date.now() };
        (call.writeBatches ??= []).push(batch);
        call.writeBytes = batch.offsetBytes + batch.sizeBytes;
        call.maxWriteBytes = Math.max(call.maxWriteBytes ?? 0, batch.sizeBytes);
        call.pendingWrites = (call.pendingWrites ?? 0) + 1;
        call.maxPendingWrites = Math.max(call.maxPendingWrites ?? 0, call.pendingWrites);
      }
      const promise = invoke(call, name, native, this, args, () => {
        if (name === 'write') {
          call.actualWrittenBytes = (call.actualWrittenBytes ?? 0) + args[0].byteLength;
          batch.actualSettledAtMs = Date.now();
        }
        else liveStreams.delete(this);
      });
      if (batch) promise.then(() => {
        batch.productSettledAtMs = Date.now(); call.pendingWrites--;
      }, () => { batch.productRejected = true; batch.productSettledAtMs = Date.now(); call.pendingWrites--; });
      return promise;
    };
  }
  const slice = File.prototype.slice;
  File.prototype.slice = function(start, end, ...args) {
    const blob = Reflect.apply(slice, this, [start, end, ...args]), native = blob.arrayBuffer.bind(blob);
    blob.arrayBuffer = () => {
      const selectedId = selectedFiles.get(this);
      const record = { selectedId, start, end, startedAtMs: Date.now(), actualNative: empty(), productExposed: empty() }; state.reads.push(record);
      const fault = state.readFaults[selectedId];
      let promise = fault ? Promise.reject(new DOMException('private read sentinel', fault)) : observe(record.actualNative, native());
      if (fault) record.injection = { position: 'before-original-arrayBuffer', name: fault };
      if (!fault && state.readHolds[selectedId]) promise = hold(record, 'read', `read:${selectedId}`, promise);
      observe(record.productExposed, promise);
      promise.then(() => { record.settledAtMs = Date.now(); }, () => { record.rejected = true; record.settledAtMs = Date.now(); });
      return promise;
    };
    return blob;
  };
  const metadata = (data) => {
    if (typeof data === 'string') {
      const frame = JSON.parse(data);
      return { ...Object.fromEntries(['version', 'type', 'transferId', 'chunkBytes', 'sizeBytes', 'writtenBytes', 'sendLimitBytes', 'windowBytes', 'sha256']
        .filter((key) => key in frame).map((key) => [key, frame[key]])), frameBytes: new TextEncoder().encode(data).byteLength };
    }
    const view = new DataView(data), hex = [...new Uint8Array(data, 4, 16)].map((v) => v.toString(16).padStart(2, '0')).join('');
    return { type: 'file-binary', transferId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
      offsetBytes: Number(view.getBigUint64(20)), payloadBytes: data.byteLength - 28, frameBytes: data.byteLength };
  };
  function channel(channel) {
    state.channels.push(channel);
    if (['peer-lifecycle', 'owner-cross-room', 'owner-soft-navigation', 'owner-reload', 'owner-page-close', 'root-bidirectional', 'root-retired-incoming'].includes(scenario)) for (const type of ['open', 'close', 'error']) channel.addEventListener(type, (event) =>
      state.nativeEvents.push({ target: 'channel', index: state.channels.indexOf(channel), label: channel.label, type,
        readyState: channel.readyState, trusted: event.isTrusted, atMs: Date.now() }));
    if (channel.label !== 'transfer-file-v1' || channel.protocol !== 'transfer-file-v1') return;
    const send = channel.send.bind(channel);
    channel.send = (data) => {
      if (typeof data === 'string') {
        const frame = JSON.parse(data);
        if (frame.type === 'file-end' && state.corruptEnd === frame.transferId) {
          state.endInjection = { transferId: frame.transferId, actualDigest: frame.sha256, exposedDigest: '0'.repeat(64), atMs: Date.now() };
          data = JSON.stringify({ ...frame, sha256: '0'.repeat(64) });
        }
      }
      const result = send(data); state.frames.push({ ...metadata(data), direction: 'sent', atMs: Date.now() }); return result;
    };
    channel.addEventListener('message', (event) => state.frames.push({ ...metadata(event.data), direction: 'received', trusted: event.isTrusted, atMs: Date.now() }));
  }
  const PC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends PC {
    constructor(...args) {
      super(...args); state.pcs.push(this); this.addEventListener('datachannel', (event) => channel(event.channel));
      if (['peer-lifecycle', 'owner-cross-room', 'owner-soft-navigation', 'owner-reload', 'owner-page-close', 'root-bidirectional', 'root-retired-incoming'].includes(scenario)) this.addEventListener('connectionstatechange', (event) => state.nativeEvents.push({
        target: 'pc', index: state.pcs.indexOf(this), type: event.type, connectionState: this.connectionState, trusted: event.isTrusted, atMs: Date.now() }));
    }
    createDataChannel(...args) { const result = super.createDataChannel(...args); channel(result); return result; }
  };
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(...args) {
      super(...args); state.sockets.push(this);
      if (['peer-lifecycle', 'owner-cross-room', 'owner-soft-navigation', 'owner-reload', 'owner-page-close', 'root-bidirectional', 'root-retired-incoming'].includes(scenario)) for (const type of ['close', 'error']) this.addEventListener(type, (event) => state.nativeEvents.push({
        target: 'socket', index: state.sockets.indexOf(this), type, readyState: this.readyState, trusted: event.isTrusted, atMs: Date.now() }));
      this.addEventListener('message', ({ data }) => {
        const frame = JSON.parse(data);
        if (['join-accepted', 'resume-accepted'].includes(frame.type)) {
          state.memberId = frame.memberId;
          state.lastAcceptance = { type: frame.type, memberId: frame.memberId,
            rtcGeneration: frame.members?.find(({ memberId }) => memberId === frame.memberId)?.rtcGeneration,
            atMs: Date.now() };
        }
        if (Array.isArray(frame.members)) {
          state.members = frame.members.map(({ memberId }) => memberId);
          state.memberStatuses = frame.members.map(({ memberId, isOnline, rtcGeneration }) => ({ memberId, isOnline, rtcGeneration }));
        }
      });
    }
  };
  window.addEventListener('unhandledrejection', (event) => state.unhandled.push(event.reason?.name ?? 'unknown'));
}

// v2 writes aggregate frames and ACK cumulative completed writes. Native calls,
// ordered wire credit and the independently hashed final file remain distinct.
function verifyNativeWindow({ sourceFrames, receiverFrames, call, sizeBytes, chunkBytes, reads }) {
  const writeLimit = 256 * 1024;
  const batches = call.writeBatches ?? [];
  const prefixes = new Map([[0, null]]);
  let writtenBytes = 0;
  for (const batch of batches) {
    assert.equal(batch.offsetBytes, writtenBytes);
    assert.ok(batch.sizeBytes > 0 && batch.sizeBytes <= writeLimit);
    assert.ok(batch.actualSettledAtMs && batch.productSettledAtMs && !batch.productRejected);
    writtenBytes += batch.sizeBytes; prefixes.set(writtenBytes, batch);
  }
  assert.equal(writtenBytes, sizeBytes);
  assert.equal(call.actualWrittenBytes ?? 0, sizeBytes);
  assert.equal(call.pendingWrites ?? 0, 0);
  assert.equal(call.maxPendingWrites ?? 0, sizeBytes ? 1 : 0);
  const minimumBatches = Math.ceil(sizeBytes / writeLimit);
  assert.ok(batches.length >= minimumBatches);
  // A tail timer can flush before the next frame. Full batches can also split
  // a frame, creating at most one additional tail per full batch.
  assert.ok(batches.length <= Math.ceil(sizeBytes / chunkBytes) + minimumBatches);
  for (const ledger of ['actualNative', 'productExposed']) {
    assert.equal(call[ledger].write?.started ?? 0, batches.length);
    assert.equal(call[ledger].write?.settled ?? 0, batches.length);
    assert.equal(call[ledger].write?.rejected ?? 0, 0);
  }
  for (const frames of [sourceFrames, receiverFrames]) for (const frame of frames) {
    assert.ok(frame.frameBytes > 0 && frame.frameBytes <= 16384);
    if (frame.type !== 'file-binary') assert.equal(frame.version, 2);
  }
  function creditTrace(frames, sender) {
    let bytes = 0, written = 0, limit = 0, accepts = 0, firstAckChunks = null, chunks = 0;
    for (const frame of frames) {
      const outgoing = frame.direction === 'sent';
      if (frame.type === 'file-accept' || frame.type === 'file-ack') {
        if (outgoing === sender) continue;
        assert.ok(frame.writtenBytes >= written && frame.writtenBytes <= bytes);
        assert.ok(frame.sendLimitBytes >= limit && frame.sendLimitBytes >= bytes && frame.sendLimitBytes <= sizeBytes);
        assert.ok(frame.sendLimitBytes - frame.writtenBytes <= 32 * 1024 * 1024);
        if (frame.type === 'file-accept') {
          accepts++; assert.equal(frame.writtenBytes, 0);
          assert.equal(frame.sendLimitBytes, Math.min(sizeBytes, 4 * 1024 * 1024));
        } else {
          firstAckChunks ??= chunks;
          assert.ok(prefixes.has(frame.writtenBytes), 'ACK must name a completed aggregate write prefix');
          if (!sender && frame.writtenBytes) assert.ok(frame.atMs >= prefixes.get(frame.writtenBytes).productSettledAtMs);
        }
        written = frame.writtenBytes; limit = frame.sendLimitBytes;
      } else if (frame.type === 'file-binary' && outgoing === sender) {
        assert.equal(frame.offsetBytes, bytes);
        assert.equal(frame.payloadBytes, Math.min(chunkBytes, sizeBytes - bytes));
        bytes += frame.payloadBytes; chunks++;
        assert.ok(bytes <= limit, 'binary payload exceeds the cumulative issued credit');
      }
    }
    assert.equal(accepts, 1); assert.equal(bytes, sizeBytes); assert.equal(written, sizeBytes);
    if (sizeBytes >= 16 * 1024 * 1024) assert.ok(firstAckChunks >= 2, 'representative transfer must send multiple frames before the first ACK');
    return { bytes, writtenBytes: written, firstAckChunks, chunks };
  }
  const source = creditTrace(sourceFrames, true), receiver = creditTrace(receiverFrames, false);
  const creditFrames = (frames, direction) => frames.filter(frame => frame.direction === direction
    && ['file-accept', 'file-ack'].includes(frame.type)).map(({ type, writtenBytes, sendLimitBytes }) => ({ type, writtenBytes, sendLimitBytes }));
  assert.deepEqual(creditFrames(sourceFrames, 'received'), creditFrames(receiverFrames, 'sent'));
  if (reads) {
    const readBytes = Math.floor(1024 * 1024 / chunkBytes) * chunkBytes;
    assert.equal(reads.length, Math.ceil(sizeBytes / readBytes));
    let offset = 0;
    for (const read of reads) {
      assert.equal(read.start, offset); assert.equal(read.end, Math.min(sizeBytes, offset + readBytes));
      assert.ok(read.end - read.start <= 1024 * 1024 && read.settledAtMs && !read.rejected);
      for (const ledger of ['actualNative', 'productExposed']) assert.deepEqual(
        { started: read[ledger].started, settled: read[ledger].settled, rejected: read[ledger].rejected },
        { started: 1, settled: 1, rejected: 0 });
      offset = read.end;
    }
    assert.equal(offset, sizeBytes);
  }
  return { source, receiver, batches: batches.length, minimumBatches, readCount: reads?.length };
}

export async function verifyFileProductNativeBrowser({ base, signed, out, scenario = 'success', runtimeRoots = [], configureContext, allowAuthorizationRefresh = false }) {
  const mesh = ['mesh-normal', 'mesh-faults'].includes(scenario);
  const measurement = scenario === 'v2-measurement';
  const measured = mesh || measurement;
  const measurementConfiguration = measurement ? fileV2MeasurementConfiguration() : null;
  const sixEndpoints = mesh || measurementConfiguration?.recipientCount === 5;
  const experimentBudgetMs = measurementConfiguration?.budgetMs ?? 2400000;
  const measuredClaimsSeconds = Math.ceil(experimentBudgetMs / 1000) + 300;
  if (allowAuthorizationRefresh) assert.equal(typeof configureContext, 'function');
  const narrowUi = {
    'narrow-ui-dark-320': { theme: 'dark', width: 320, height: 844 },
    'narrow-ui-dark-390': { theme: 'dark', width: 390, height: 844 },
    'narrow-ui-light-320': { theme: 'light', width: 320, height: 844 },
    'narrow-ui-light-390': { theme: 'light', width: 390, height: 844 },
  }[scenario];
  assert.ok(measured || ['narrow-ui-dark-320', 'narrow-ui-dark-390', 'narrow-ui-light-320', 'narrow-ui-light-390', 'multi-target', 'multi-attachment', 'success', 'cancel', 'faults', 'active-cancel', 'peer-lifecycle', 'owner-cross-room', 'owner-soft-navigation', 'owner-reload', 'owner-page-close', 'root-bidirectional', 'root-retired-incoming'].includes(scenario));
  const exec = promisify(execFile), root = path.join(out, 'file-product-native');
  const displayOwner = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const ownerExit = new Promise((resolve) => displayOwner.once('exit', (code, signal) => resolve({ code, signal })));
  let ownerErrors = '';
  displayOwner.stderr.on('data', (bytes) => { ownerErrors += bytes; });
  const lines = createInterface({ input: displayOwner.stdout });
  const contexts = [], pages = [], errors = [];
  const report = { scenario, checks: [], samples: [], cancellations: [], faults: [], dialogs: [], texts: [], captures: [], boundary: 'Actual product, native RTC and caller-supplied authentication. Source files use filechooser.setFiles with owned host paths. Save and cancel use native GTK dialogs. Fault modes inject API outcomes or delayed exposure after native operations settle. Native work, injected gates, cleanup and selected scenario results are reported separately. Scale, environment and authentication coverage come from the caller and samples.' };
  report.protocolMigration = { version: measurementConfiguration?.version ?? 2,
    cause: 'v1 expected one native write/read/ACK per network frame. v2 batches native I/O and acknowledges cumulative completed writes.',
    retainedEvidence: 'Native and product API ledgers, trusted picker activation, each original lifecycle gate, exact wire offsets and issued credit, bounded reads/writes, independent source and saved-file hashes.' };
  report.harnessSha256 = createHash('sha256').update(await readFile(new URL(import.meta.url))).digest('hex');
  let browser, server, sampler, sampleWorker, compiledMeasurement, stage = 'display', failure, samplingStopped = false;
  async function meshSample(boundary) {
    const realms = await Promise.all(pages.map(page => page.evaluate(() => ({
      realmId: window.__nativeProduct.realmId, timeOrigin: performance.timeOrigin, nowMs: performance.now(),
      memberId: window.__nativeProduct.memberId, liveStreams: window.__nativeProduct.liveStreamCount,
      measurement: typeof window.__nativeProduct.snapshot === 'function' ? {
        directions: window.__nativeProduct.snapshot().directions.map(record => ({ transferId: record.transferId,
          outgoing: record.outgoing, sizeBytes: record.sizeBytes, writtenBytes: record.writtenBytes,
          wireBytes: record.wireBytes, readPending: record.readPending, savedAtMs: record.savedAtMs })),
        hash: window.__nativeProduct.hashTiming, lease: window.__nativeProduct.leaseSnapshot(),
        actualWrittenBytes: window.__nativeProduct.calls[0]?.actualWrittenBytes ?? 0,
        productWrittenBytes: window.__nativeProduct.calls[0]?.productWrittenBytes ?? 0,
      } : null,
      filePhases: [...document.querySelectorAll('[data-message-id][data-file-phase]')].reduce((counts, row) => {
        counts[row.dataset.filePhase] = (counts[row.dataset.filePhase] ?? 0) + 1;
        return counts;
      }, {}),
    }))));
    const summary = await sampler.request('sample', { progress: { phase: stage, boundary, atMs: performance.now(), realms } });
    const quality = report.sampling;
    quality.samples++;
    quality.ownedIncompleteSamples += Number(summary.total.missingMemoryCount > 0 || summary.total.missingIoCount > 0 || summary.total.missingCpuCount > 0);
    quality.rawIncompleteSamples += Number(!summary.complete);
    quality.memoryMissing += summary.total.missingMemoryCount;
    quality.ioMissing += summary.total.missingIoCount;
    quality.cpuMissing += summary.total.missingCpuCount;
    return summary;
  }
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
  const resumeSnapshot = page => page.evaluate(async () => {
    const saved = JSON.parse(sessionStorage.getItem('rs-transfer-resume'));
    const tokenHashes = await Promise.all(saved.resumeTokens.map(async token => {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
      return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    }));
    return { roomCode: saved.roomCode, memberId: saved.memberId, state: saved.state, tokenHashes };
  });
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
    await source.getByRole('dialog', { name: '添加附件', exact: true }).getByRole('button', { name: '文件', exact: true }).click();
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
    assert.equal(offer.version, 2); assert.equal(offer.sizeBytes, sizeBytes); assert.ok(offer.chunkBytes >= 2020 && offer.chunkBytes <= 16356);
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
    let preflight = existing?.preflight;
    if (!existing?.alreadyAccepted) {
      // Exercise the independent text channel while this actual file is offered.
      await text(source, target, id);
      preflight = await prepareReceive(target, offered);
      await capture(target, `${id}-before-receive.png`);
      await offered.getByRole('button', { name: '接收文件', exact: true }).click();
      await dialog('save', targetPath, `${id}-save-picker.png`);
    }
    if (sizeBytes >= 16 * 1024 * 1024 && !existing?.alreadyAccepted) {
      const phaseBefore = await row(target, receiverId).getAttribute('data-file-phase');
      assert.equal(phaseBefore, 'transferring');
      await text(source, target, `${id}-in-flight`);
      report.texts.at(-1).filePhaseBefore = phaseBefore;
    }
    await Promise.all([[source, sourceId], [target, receiverId]].map(([page, id]) => page.waitForFunction((id) =>
      document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === 'saved', id, { timeout: 120000 })));
    await source.waitForFunction(({ sourceId, transferId }) => [...document.querySelectorAll(`[data-message-id="${sourceId}"] [data-receiver-id]`)]
      .some((node) => node.dataset.transferId === transferId && node.querySelector('.transfer-meta')?.textContent === '已保存'), { sourceId, transferId });
    const local = await source.evaluate(({ id, selectedId }) => ({ frames: window.__nativeProduct.frames.filter((f) => f.transferId === id), memberId: window.__nativeProduct.memberId,
      members: window.__nativeProduct.members, reads: window.__nativeProduct.reads.filter((r) => r.selectedId === selectedId) }), { id: transferId, selectedId: selection.selectedId });
    const remote = await target.evaluate((id) => ({ frames: window.__nativeProduct.frames.filter((f) => f.transferId === id),
      calls: window.__nativeProduct.calls.filter((c) => c.transferId === id), memberId: window.__nativeProduct.memberId }), transferId);
    assert.equal(remote.calls.length, 1);
    const call = remote.calls[0];
    for (const key of ['trusted', 'clickStack', 'active', 'sameRow', 'sameHint', 'sameButton', 'textComplete', 'nativeHandle', 'nativeStream']) assert.equal(call[key], true, key);
    assert.equal(call.hint.visible, true); assert.equal(call.button.visible, true); assert.equal(call.phase, 'offered'); assert.equal(call.keepExistingData, false);
    const chunks = Math.ceil(sizeBytes / offer.chunkBytes);
    for (const [name, count] of [['createWritable', 1], ['write', call.writeBatches?.length ?? 0], ['close', 1], ['getFile', 1]]) {
      assert.equal(call.operations[name]?.started ?? 0, count, name); assert.equal(call.operations[name]?.settled ?? 0, count, name); assert.equal(call.operations[name]?.rejected ?? 0, 0, name);
    }
    assert.equal(call.operations.abort?.started ?? 0, 0); assert.equal(call.writeBytes ?? 0, sizeBytes); assert.equal(call.finalSizeBytes, sizeBytes);
    assert.ok((call.maxWriteBytes ?? 0) <= 256 * 1024); assert.ok(local.reads.every((r) => r.settledAtMs && !r.rejected));
    assert.notEqual(local.memberId, remote.memberId); assert.ok(local.members.includes(remote.memberId));
    const sent = local.frames.filter((f) => f.direction === 'sent'), received = local.frames.filter((f) => f.direction === 'received');
    const expected = Array.from({ length: chunks }, (_, i) => ({ offsetBytes: i * offer.chunkBytes, payloadBytes: Math.min(offer.chunkBytes, sizeBytes - i * offer.chunkBytes) }));
    const blocks = (frames) => frames.filter((f) => f.type === 'file-binary').map(({ offsetBytes, payloadBytes }) => ({ offsetBytes, payloadBytes }));
    assert.deepEqual(blocks(sent), expected); assert.deepEqual(blocks(remote.frames.filter((f) => f.direction === 'received')), expected);
    const window = verifyNativeWindow({ sourceFrames: local.frames, receiverFrames: remote.frames, call,
      sizeBytes, chunkBytes: offer.chunkBytes, reads: local.reads });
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
      selectionMethod: 'Product attach -> Playwright intercepted filechooser.setFiles(owned host path); local disk-backed File, no buffer sample or OS source-dialog claim.', selection, preflight, call, window, frames: { source: local.frames, receiver: remote.frames } });
    report.checks.push(id); console.log(`PASS FILE PRODUCT NATIVE: ${id}`);
    return offer.chunkBytes;
  }
  async function simultaneousSuccess(a, b) {
    stage = 'simultaneous-native-success';
    const sizeBytes = 16 * 1024 * 1024, directions = [];
    // GTK dialogs run sequentially. Each first native write succeeds, while its
    // exposure remains held so both real product directions stay active together.
    for (const [source, target, id] of [[a, b, 'simultaneous-a-to-b'], [b, a, 'simultaneous-b-to-a']]) {
      const initial = await offerFile(source, target, id, sizeBytes);
      await target.evaluate((transferId) => { window.__nativeProduct.faults[transferId] = { holdWrite: true }; }, initial.transferId);
      const offered = row(target, initial.receiverId), preflight = await prepareReceive(target, offered);
      await capture(target, `${id}-before-receive.png`);
      await offered.getByRole('button', { name: '接收文件', exact: true }).click();
      await dialog('save', path.join(root, `${id}-saved.bin`), `${id}-save-picker.png`);
      await target.waitForFunction((transferId) => Boolean(window.__nativeProduct.releases[transferId]), initial.transferId);
      directions.push({ source, target, id, initial, preflight });
    }
    const overlap = await Promise.all(directions.map(async ({ source, target, initial }) => ({
      transferId: initial.transferId,
      sourcePhase: await row(source, initial.sourceId).getAttribute('data-file-phase'),
      receiverPhase: await row(target, initial.receiverId).getAttribute('data-file-phase'),
      call: await target.evaluate((transferId) => window.__nativeProduct.calls.find((call) => call.transferId === transferId), initial.transferId),
    })));
    for (const direction of overlap) {
      assert.equal(direction.sourcePhase, 'transferring'); assert.equal(direction.receiverPhase, 'transferring');
      assert.deepEqual({ started: direction.call.actualNative.write.started, settled: direction.call.actualNative.write.settled,
        rejected: direction.call.actualNative.write.rejected }, { started: 1, settled: 1, rejected: 0 });
      assert.deepEqual({ started: direction.call.productExposed.write.started, settled: direction.call.productExposed.write.settled,
        rejected: direction.call.productExposed.write.rejected }, { started: 1, settled: 0, rejected: 0 });
      assert.equal(direction.call.gate.position, 'after-native-settled-before-product-settled');
    }
    const textStart = report.texts.length;
    await text(a, b, 'simultaneous-held-forward'); await text(b, a, 'simultaneous-held-reverse');
    for (const { source, target, initial } of directions) {
      assert.equal(await row(source, initial.sourceId).getAttribute('data-file-phase'), 'transferring');
      assert.equal(await row(target, initial.receiverId).getAttribute('data-file-phase'), 'transferring');
    }
    const releasedAtMs = Date.now();
    await Promise.all(directions.map(({ target, initial }) => target.evaluate((transferId) => {
      delete window.__nativeProduct.faults[transferId]; window.__nativeProduct.releases[transferId]();
    }, initial.transferId)));
    for (const { source, target, id, initial, preflight } of directions) {
      await sample(source, target, id, sizeBytes, initial.offer.chunkBytes, { ...initial, alreadyAccepted: true, preflight });
    }
    report.simultaneous = { passed: true, sizeBytesPerDirection: sizeBytes, overlap, releasedAtMs,
      texts: report.texts.slice(textStart), samples: directions.map(({ id, initial }) => ({ id, transferId: initial.transferId })),
      boundary: 'Two native 16MiB product transfers overlap. Each first actual native write settles before a bounded exposure gate. Both directions remain transferring during successful bidirectional UI text, then release to native close and independently hashed final files. GTK dialogs are sequential.' };
    report.checks.push('simultaneous-native-success');
    console.log('PASS FILE PRODUCT NATIVE: simultaneous-native-success');
  }
  async function multiAttachmentMatrix(source, target) {
    report.multiAttachments = { boundary: 'Two-context normal native UI. Same names/sizes with distinct disk bytes; intercepted source chooser, real GTK saves. No injected method, hold or native finally fallback.' };
    const evidence = report.multiAttachments;
    stage = 'multi-attachment-unsubmitted';
    await target.getByRole('button', { name: '退出房间', exact: true }).click();
    await target.waitForSelector('#transfer-app[data-screen=lobby]');
    await source.waitForFunction(() => window.__nativeProduct.members.length === 1);
    const { mkdir } = await import('node:fs/promises');
    const entries = [];
    for (let index = 0; index < 3; index++) {
      const directory = path.join(root, `multi-source-${index + 1}`);
      await mkdir(directory);
      const sourcePath = path.join(directory, 'same-name.bin');
      await fixture(sourcePath, 16361);
      const handle = await open(sourcePath, 'r+');
      try { assert.equal((await handle.write(Buffer.from([11 + index]), 0, 1, 0)).bytesWritten, 1); }
      finally { await handle.close(); }
      entries.push({ sourcePath, beforeSource: await diskHash(sourcePath) });
    }
    assert.equal(new Set(entries.map((e) => path.basename(e.sourcePath))).size, 1);
    assert.equal(new Set(entries.map((e) => e.beforeSource.sizeBytes)).size, 1);
    assert.equal(new Set(entries.map((e) => e.beforeSource.sha256)).size, 3);
    await source.bringToFront();
    const chooserReady = source.waitForEvent('filechooser');
    await source.getByRole('button', { name: '添加附件', exact: true }).click();
    await source.getByRole('dialog', { name: '添加附件', exact: true }).getByRole('button', { name: '文件', exact: true }).click();
    await (await chooserReady).setFiles(entries.map((e) => e.sourcePath));
    await source.waitForFunction(() => window.__nativeProduct.selected.length === 3
      && document.querySelectorAll('[data-pending-files] li').length === 3);
    const selections = await source.evaluate(() => window.__nativeProduct.selected);
    const sourceIds = await source.locator('[data-remove-file]').evaluateAll((nodes) => nodes.map((n) => n.dataset.removeFile));
    assert.equal(new Set(sourceIds).size, 3); assert.equal(new Set(selections.map((e) => e.selectedId)).size, 3);
    assert.deepEqual(await source.locator('[data-pending-files] li > span:first-child').allTextContents(), ['same-name.bin', 'same-name.bin', 'same-name.bin']);
    assert.ok(selections.every((e) => e.nativeFile && e.trusted && e.sizeBytes === 16361));
    const originalText = 'native-multi-unified 原文 <>&\n独立文字与附件';
    await source.getByLabel('输入消息').fill(originalText);
    await source.getByRole('button', { name: '发送', exact: true }).click();
    assert.equal(await source.getByLabel('输入消息').inputValue(), originalText);
    assert.deepEqual(await source.locator('[data-remove-file]').evaluateAll((nodes) => nodes.map((n) => n.dataset.removeFile)), sourceIds);
    assert.equal(await source.locator('[data-message-id]').count(), 0);
    assert.equal(await source.evaluate(() => window.__nativeProduct.frames.filter((f) => f.type !== 'file-hello').length), 0);
    await capture(source, 'multi-unsubmitted.png');
    evidence.unsubmitted = { sourceIds, selectedIds: selections.map((e) => e.selectedId), retainedText: true, pending: 3, messages: 0, fileFrames: 0 };

    stage = 'multi-attachment-unified';
    await target.getByLabel('房间码', { exact: true }).fill(await source.locator('[data-action=copy-code]').textContent());
    await target.getByRole('button', { name: '加入', exact: true }).click();
    await Promise.all([source, target].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
    await source.getByRole('button', { name: '发送', exact: true }).click();
    await target.locator('[data-direction=receive][data-file-phase=offered]').waitFor();
    await target.getByText(originalText, { exact: true }).waitFor();
    await source.waitForFunction(() => document.querySelector('[data-message-delivery]')?.textContent.endsWith('：已确认接收'));
    report.texts.push({ id: 'multi-unified', exactText: true, acknowledged: true });
    assert.equal(await source.getByLabel('输入消息').inputValue(), '');
    assert.deepEqual(await source.locator('[data-remove-file]').evaluateAll((nodes) => nodes.map((n) => n.dataset.removeFile)), sourceIds.slice(1));
    assert.match(await source.locator('[data-compose-notice]').textContent(), /2 份附件已排队/);
    const firstRowId = `file-source:${sourceIds[0]}`;
    await row(source, firstRowId).locator('summary').click();
    const firstReceiverId = await target.locator('[data-direction=receive]').getAttribute('data-message-id');
    const firstTransferId = await row(target, firstReceiverId).getAttribute('data-transfer-id');
    assert.equal(await source.locator('[data-direction=send]').count(), 1);
    assert.equal(await target.locator('[data-direction=receive]').count(), 1);
    assert.equal(await target.evaluate(() => window.__nativeProduct.calls.length), 0);
    assert.equal(await source.evaluate(() => window.__nativeProduct.reads.length), 0);
    evidence.queued = { remainingSourceIds: sourceIds.slice(1), firstRowId, firstReceiverId, firstTransferId,
      offers: 1, pickerCalls: 0, reads: 0, realTextAcknowledged: true };

    // Exact live DOM references stay in the page; only comparisons are serialized.
    for (const [page, id] of [[source, firstRowId], [target, firstReceiverId]]) await page.evaluate((id) => {
      const row = document.querySelector(`[data-message-id="${id}"]`);
      window.__nativeMulti = { row, content: row.querySelector('[data-file-content]'), progress: row.querySelector('progress'),
        details: row.querySelector('details'), summary: row.querySelector('summary'), receivers: [...row.querySelectorAll('[data-receiver-id]')],
        receiverProgress: [...row.querySelectorAll('[data-receiver-id] progress')], detailsOpen: row.querySelector('details')?.open };
    }, id);
    const checkNodes = async (page, id) => {
      const state = await page.evaluate((id) => {
        const before = window.__nativeMulti, row = document.querySelector(`[data-message-id="${id}"]`);
        return { rowId: id, phase: row?.dataset.filePhase, nodes: {
          row: row === before.row, content: row?.querySelector('[data-file-content]') === before.content,
          progress: row?.querySelector('progress') === before.progress, details: row?.querySelector('details') === before.details,
          summary: row?.querySelector('summary') === before.summary,
          receivers: [...row.querySelectorAll('[data-receiver-id]')].every((n, i) => n === before.receivers[i])
            && row.querySelectorAll('[data-receiver-id]').length === before.receivers.length,
          receiverProgress: row.querySelectorAll('[data-receiver-id] progress').length === before.receiverProgress.length
            && [...row.querySelectorAll('[data-receiver-id] progress')].every((n, i) => n === before.receiverProgress[i]) },
          detailsOpen: row?.querySelector('details')?.open, originalDetailsOpen: before.detailsOpen };
      }, id);
      assert.ok(Object.values(state.nodes).every(Boolean));
      assert.equal(state.detailsOpen, state.originalDetailsOpen);
      return state;
    };
    // Remove the third queued source before any native offer or read can start.
    await source.locator(`[data-remove-file="${sourceIds[2]}"]`).click();
    assert.deepEqual(await source.locator('[data-remove-file]').evaluateAll((nodes) => nodes.map((n) => n.dataset.removeFile)), [sourceIds[1]]);
    await text(target, source, 'multi-queue-retained');
    assert.deepEqual(await source.locator('[data-remove-file]').evaluateAll((nodes) => nodes.map((n) => n.dataset.removeFile)), [sourceIds[1]]);
    evidence.beforeSaveNodes = await Promise.all([[source, firstRowId], [target, firstReceiverId]].map(([p, id]) => checkNodes(p, id)));
    await capture(source, 'multi-queued-source.png');
    const firstOffer = await source.evaluate((id) => window.__nativeProduct.frames.find((f) => f.type === 'file-offer' && f.direction === 'sent' && f.transferId === id), firstTransferId);
    await sample(source, target, 'multi-first', 16361, firstOffer.chunkBytes,
      { ...entries[0], selection: selections[0], sourceId: firstRowId, receiverId: firstReceiverId, transferId: firstTransferId, offer: firstOffer });

    stage = 'multi-attachment-second';
    await source.waitForFunction(() => document.querySelectorAll('[data-pending-files] li').length === 0);
    const second = target.locator('[data-direction=receive][data-file-phase=offered]');
    await second.waitFor();
    const secondReceiverId = await second.getAttribute('data-message-id'), secondTransferId = await second.getAttribute('data-transfer-id');
    const secondRowId = `file-source:${sourceIds[1]}`;
    assert.notEqual(secondTransferId, firstTransferId); assert.notEqual(secondReceiverId, firstReceiverId);
    assert.equal(await source.locator('[data-direction=send]').count(), 2);
    assert.equal(await target.locator('[data-direction=receive]').count(), 2);
    assert.equal(await source.evaluate((id) => window.__nativeProduct.reads.filter((r) => r.selectedId === id).length, selections[1].selectedId), 0);
    evidence.afterFirstNodes = await Promise.all([[source, firstRowId], [target, firstReceiverId]].map(([p, id]) => checkNodes(p, id)));
    await text(target, source, 'multi-first-saved-second-offered');
    const secondOffer = await source.evaluate((id) => window.__nativeProduct.frames.find((f) => f.type === 'file-offer' && f.direction === 'sent' && f.transferId === id), secondTransferId);
    await sample(source, target, 'multi-second', 16361, firstOffer.chunkBytes,
      { ...entries[1], selection: selections[1], sourceId: secondRowId, receiverId: secondReceiverId, transferId: secondTransferId, offer: secondOffer });
    evidence.finalFirstNodes = await Promise.all([[source, firstRowId], [target, firstReceiverId]].map(([p, id]) => checkNodes(p, id)));
    for (const [page, id] of [[source, firstRowId], [source, secondRowId], [target, firstReceiverId], [target, secondReceiverId]]) {
      assert.equal(await row(page, id).locator('[data-file-content] strong').textContent(), 'same-name.bin');
    }
    const [first, savedSecond] = report.samples;
    assert.notEqual(first.call.sinkId, savedSecond.call.sinkId);
    assert.notEqual(first.saved.sha256, savedSecond.saved.sha256);
    assert.equal(first.sourceMemberId, savedSecond.sourceMemberId); assert.equal(first.receiverMemberId, savedSecond.receiverMemberId);
    const final = await source.evaluate(() => ({ selected: window.__nativeProduct.selected, reads: window.__nativeProduct.reads,
      offers: window.__nativeProduct.frames.filter((f) => f.type === 'file-offer' && f.direction === 'sent'),
      rows: [...document.querySelectorAll('[data-direction=send]')].map((n) => n.dataset.messageId),
      mixedRows: [...document.querySelectorAll('[data-message-id]')].filter((n) => n.querySelector('.transfer-message-text') && n.querySelector('[data-file-content]')).length }));
    assert.deepEqual(final.selected, selections); assert.equal(final.mixedRows, 0);
    assert.deepEqual(final.rows, [firstRowId, secondRowId]);
    assert.deepEqual(final.offers.map((f) => f.transferId), [firstTransferId, secondTransferId]);
    assert.equal(final.reads.filter((r) => r.selectedId === selections[2].selectedId).length, 0);
    assert.deepEqual(final.reads.map((r) => r.selectedId), [selections[0].selectedId, selections[1].selectedId]);
    const remote = await target.evaluate(() => ({ calls: window.__nativeProduct.calls, liveStreams: window.__nativeProduct.liveStreamCount, diagnostics: window.__nativeProduct.diagnostics }));
    assert.equal(remote.calls.length, 2); assert.equal(remote.liveStreams, 0); assert.deepEqual(remote.diagnostics, []);
    assert.ok(remote.calls.every((c) => !c.injections && !c.gate && !c.beforeNativeGate && c.actualNative.abort === undefined));
    for (const call of remote.calls) for (const [operation, count] of [['picker', 1], ['createWritable', 1], ['write', 2], ['close', 1], ['getFile', 1]]) {
      for (const ledger of ['actualNative', 'productExposed']) {
        assert.equal(call[ledger][operation].started, count);
        assert.equal(call[ledger][operation].settled, count);
        assert.equal(call[ledger][operation].rejected, 0);
      }
    }
    for (const entry of entries) assert.deepEqual(await diskHash(entry.sourcePath), entry.beforeSource);
    evidence.sameBasename = true; evidence.sameSizeBytes = 16361; evidence.distinctSourceHashes = entries.map((e) => e.beforeSource.sha256);
    evidence.identities = entries.map((entry, i) => ({ sourcePath: entry.sourcePath, sourceId: sourceIds[i], rowId: `file-source:${sourceIds[i]}`,
      selectedId: selections[i].selectedId, removedBeforeOffer: i === 2,
      ...(i < 2 ? { transferId: report.samples[i].transferId, receiveId: report.samples[i].receiverId, sinkId: report.samples[i].call.sinkId } : {}) }));
    evidence.final = { ...final, nativeCalls: remote.calls, nativeLiveStreams: remote.liveStreams };
    await capture(source, 'multi-both-saved-source.png');
    await capture(target, 'multi-both-saved-receiver.png');
    for (const [page, id] of [[source, firstRowId], [target, firstReceiverId]]) {
      await row(page, id).getByRole('button', { name: '关闭文件', exact: true }).click();
      assert.equal(await row(page, id).count(), 0);
    }
    await text(source, target, 'multi-after-close');
    assert.equal(await row(source, firstRowId).count(), 0); assert.equal(await row(target, firstReceiverId).count(), 0);
    assert.equal(await row(source, `file-source:${sourceIds[2]}`).count(), 0);
    assert.equal(await row(source, secondRowId).getAttribute('data-file-phase'), 'saved');
    assert.equal(await row(target, secondReceiverId).getAttribute('data-file-phase'), 'saved');
    evidence.closedRowsStayAbsent = true;
    evidence.postCloseDiagnostics = await Promise.all([source, target].map((page) => page.evaluate(() => ({
      memberId: window.__nativeProduct.memberId, diagnostics: window.__nativeProduct.diagnostics,
      unexpectedDiagnostics: window.__nativeProduct.unexpectedDiagnostics, unhandled: window.__nativeProduct.unhandled }))));
    for (const state of evidence.postCloseDiagnostics) {
      assert.deepEqual(state.diagnostics, []); assert.equal(state.unexpectedDiagnostics, 0); assert.deepEqual(state.unhandled, []);
    }
    report.checks.push('multi-unsubmitted-queue-remove-identities-and-stable-rows');
    console.log('PASS FILE PRODUCT NATIVE: multi-unsubmitted-queue-remove-identities-and-stable-rows');
  }
  async function multiTargetMatrix(source, savedTarget, retryTarget) {
    const evidence = report.multiTarget = { boundary: 'Three independent headed contexts, same-name members, one original disk File. Actual reject, GTK Cancel and two GTK saves; no injected sink, hold, fault or native finally fallback.', nodes: [], stages: [] };
    stage = 'multi-target-join';
    const all = [source, savedTarget, retryTarget], code = await source.locator('[data-action=copy-code]').textContent();
    const member = (page) => page.evaluate(() => window.__nativeProduct.memberId);
    const connected = async () => {
      for (const page of all) await page.waitForFunction(() => window.__nativeProduct.members.length === 3
        && document.querySelector('#transfer-app')?.dataset.connection === 'connected');
    };
    const join = async () => {
      await retryTarget.getByLabel('房间码', { exact: true }).fill(code);
      await retryTarget.getByRole('button', { name: '加入', exact: true }).click();
      await connected();
    };
    await join();
    const rename = async (page) => {
      await page.getByRole('button', { name: /^成员，/ }).click();
      await page.getByRole('button', { name: '修改我的昵称', exact: true }).click();
      await page.getByLabel('我的昵称', { exact: true }).fill('same-target');
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await page.getByRole('button', { name: '关闭成员', exact: true }).click();
    };
    await rename(savedTarget); await rename(retryTarget);
    const sourceMemberId = await member(source), bMemberId = await member(savedTarget), cMemberId = await member(retryTarget);
    assert.equal(new Set([sourceMemberId, bMemberId, cMemberId]).size, 3);
    evidence.members = { sourceMemberId, bMemberId, cMemberId };
    // Observe ACKs on the actual existing text channels. The per-target received
    // message ID/sequence below associates each ACK channel with its member.
    await source.evaluate(() => {
      window.__nativeTargetAcks = [];
      window.__nativeProduct.channels.forEach((channel, index) => {
        if (channel.label === 'transfer-text-v1') channel.addEventListener('message', (event) => {
          const frame = JSON.parse(event.data);
          if (frame.type === 'text-ack') window.__nativeTargetAcks.push({ index, sequence: frame.sequence, trusted: event.isTrusted });
        });
      });
    });
    let ackGeneration = 0;
    const ackText = async (id, receiverIds = [bMemberId, cMemberId]) => {
      const value = `native-multi-target-${id} 原文 <>&\n第二行`;
      const ackBefore = await source.evaluate(() => window.__nativeTargetAcks.length);
      await source.getByLabel('输入消息').fill(value);
      await source.getByRole('button', { name: '发送', exact: true }).click();
      const sent = source.locator('[data-message-id]').filter({ has: source.getByText(value, { exact: true }) });
      await sent.waitFor(); const messageId = await sent.getAttribute('data-message-id');
      const expected = receiverIds.map((id) => `same-target · ${id.slice(-4)}：已确认接收`).sort();
      assert.equal(new Set(expected).size, 2);
      await source.waitForFunction(({ messageId, expected }) => {
        const delivery = document.querySelector(`[data-message-id="${messageId}"] [data-message-delivery]`)?.textContent;
        return delivery?.split('；').sort().join('\n') === expected.join('\n');
      }, { messageId, expected });
      const received = [];
      for (const [index, page] of [savedTarget, retryTarget].entries()) {
        const incoming = row(page, messageId); await incoming.waitFor();
        assert.equal(await incoming.locator('.transfer-message-text').textContent(), value);
        assert.equal(await member(page), receiverIds[index]);
        received.push({ memberId: receiverIds[index], messageId, exactText: true, delivery: expected.find((s) => s.includes(receiverIds[index].slice(-4))) });
      }
      const sequence = Number(messageId.split(':').at(-1));
      const acks = await source.evaluate(({ sequence, ackBefore }) => window.__nativeTargetAcks.slice(ackBefore).filter((a) => a.sequence === sequence), { sequence, ackBefore });
      assert.equal(acks.length, 2); assert.equal(new Set(acks.map((a) => a.index)).size, 2); assert.ok(acks.every((a) => a.trusted));
      const record = { id, messageId, acknowledged: true, exactText: true, received, expectedDelivery: expected, acks, ackGeneration };
      report.texts.push(record); return record;
    };
    const initial = await offerFile(source, savedTarget, 'multi-target', 16361);
    const { sourceId, sourcePath, selection, beforeSource } = initial;
    const b = { receiverId: initial.receiverId, transferId: initial.transferId, memberId: bMemberId };
    const offeredC = retryTarget.locator('[data-direction=receive][data-file-phase=offered]'); await offeredC.waitFor();
    const c = { receiverId: await offeredC.getAttribute('data-message-id'), transferId: await offeredC.getAttribute('data-transfer-id'), memberId: cMemberId };
    assert.notEqual(b.transferId, c.transferId); assert.notEqual(b.receiverId, c.receiverId);
    for (const attempt of [b, c]) assert.equal(attempt.receiverId, `file-receive:${sourceMemberId}:${attempt.transferId}`);
    const sourceRow = row(source, sourceId); await sourceRow.locator('summary').click();
    for (const attempt of [b, c]) assert.equal(await sourceRow.locator(`[data-receiver-id="${attempt.memberId}"]`).getAttribute('data-transfer-id'), attempt.transferId);
    await source.waitForFunction(({ sourceId, ids }) => [...document.querySelectorAll(`[data-message-id="${sourceId}"] [data-receiver-id] > span:first-child`)]
      .map((n) => n.textContent).sort().join('\n') === ids.map((id) => `same-target · ${id.slice(-4)}`).sort().join('\n'), { sourceId, ids: [bMemberId, cMemberId] });
    const remember = async (page, id) => page.evaluate((id) => {
      const node = document.querySelector(`[data-message-id="${id}"]`);
      (window.__nativeTargetNodes ??= {})[id] = { row: node,
        nodes: [...node.querySelectorAll('[data-file-content], progress, details, summary, [data-receiver-id]')], detailsOpen: node.querySelector('details')?.open };
    }, id);
    const stable = async (page, id) => {
      const state = await page.evaluate((id) => {
        const before = window.__nativeTargetNodes[id], node = document.querySelector(`[data-message-id="${id}"]`);
        const nodes = [...node.querySelectorAll('[data-file-content], progress, details, summary, [data-receiver-id]')];
        return { id, phase: node.dataset.filePhase, rowSame: node === before.row, count: nodes.length, originalCount: before.nodes.length,
          nodesSame: nodes.length === before.nodes.length && nodes.every((n, i) => n === before.nodes[i]),
          detailsOpen: node.querySelector('details')?.open, originalDetailsOpen: before.detailsOpen };
      }, id);
      assert.equal(state.rowSame, true); assert.equal(state.nodesSame, true); assert.equal(state.detailsOpen, state.originalDetailsOpen);
      evidence.nodes.push(state); return state;
    };
    await remember(source, sourceId); await remember(savedTarget, b.receiverId); await remember(retryTarget, c.receiverId);
    const reads = () => source.evaluate((id) => window.__nativeProduct.reads.filter((r) => r.selectedId === id), selection.selectedId);
    const targetState = (page) => page.evaluate(() => ({ memberId: window.__nativeProduct.memberId, calls: window.__nativeProduct.calls,
      offers: window.__nativeProduct.frames.filter((f) => f.type === 'file-offer' && f.direction === 'received'),
      rows: [...document.querySelectorAll('[data-direction=receive]')].map((n) => ({ id: n.dataset.messageId, transferId: n.dataset.transferId, phase: n.dataset.filePhase })) }));
    const sourceOffers = () => source.evaluate(() => window.__nativeProduct.frames.filter((f) => f.type === 'file-offer' && f.direction === 'sent'));
    let frozenB, frozenReads;
    const unchangedB = async () => {
      const current = await targetState(savedTarget); assert.deepEqual(current, frozenB);
      assert.equal((await sourceOffers()).filter((f) => f.transferId === b.transferId).length, 1);
      assert.equal(await sourceRow.locator(`[data-receiver-id="${bMemberId}"]`).getAttribute('data-transfer-id'), b.transferId);
      await stable(source, sourceId); await stable(savedTarget, b.receiverId);
      return current;
    };
    const partial = async (phase, count) => {
      await source.waitForFunction(({ sourceId, phase }) => document.querySelector(`[data-message-id="${sourceId}"]`)?.dataset.filePhase === phase, { sourceId, phase });
      assert.equal(await sourceRow.locator('summary').textContent(), '接收详情 · 1/2 完成');
      assert.equal(await retryTarget.locator('[data-direction=receive]').count(), count);
      assert.deepEqual(await source.evaluate(() => window.__nativeProduct.selected), [selection]);
      assert.equal(await source.locator('[data-direction=send]').count(), 1);
      assert.deepEqual(await reads(), frozenReads); await unchangedB();
      const nodes = [];
      for (const attempt of [c, ...evidence.stages.filter((s) => s.attempt).map((s) => s.attempt)]) {
        const node = await stable(retryTarget, attempt.receiverId); nodes.push(node);
        const expectedPhase = attempt.transferId === c.transferId ? (stage === 'multi-target-reject' ? 'rejected' : undefined)
          : evidence.stages.find((s) => s.attempt?.transferId === attempt.transferId)?.id === 'gtk-cancelled' ? 'failed' : undefined;
        if (attempt.transferId === c.transferId && evidence.stages.length) assert.equal(node.phase, 'rejected');
        if (expectedPhase) assert.equal(node.phase, expectedPhase);
      }
      return { phase, summary: '接收详情 · 1/2 完成', receiveRows: count, sameOriginalSelection: true, reads: await reads(), nodes };
    };
    const save = async (page, attempt, id) => {
      stage = id;
      const targetPath = path.join(root, `${id}-saved.bin`), receiveRow = row(page, attempt.receiverId);
      const preflight = await prepareReceive(page, receiveRow);
      const view = await page.evaluate(() => ({ theme: document.documentElement.dataset.theme ?? document.documentElement.className,
        viewport: { width: innerWidth, height: innerHeight }, scrollTop: document.querySelector('[data-message-stream]').scrollTop }));
      await capture(page, `${id}-before-receive.png`);
      await receiveRow.getByRole('button', { name: '接收文件', exact: true }).click();
      await dialog('save', targetPath, `${id}-save-picker.png`);
      await page.waitForFunction((id) => document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === 'saved', attempt.receiverId);
      await source.waitForFunction(({ sourceId, memberId }) => document.querySelector(`[data-message-id="${sourceId}"] [data-receiver-id="${memberId}"] .transfer-meta`)?.textContent === '已保存', { sourceId, memberId: attempt.memberId });
      const remote = await targetState(page), call = remote.calls.find((call) => call.transferId === attempt.transferId);
      assert.equal(remote.calls.filter((call) => call.transferId === attempt.transferId).length, 1);
      for (const key of ['trusted', 'clickStack', 'active', 'sameRow', 'sameHint', 'sameButton', 'textComplete', 'nativeHandle', 'nativeStream']) assert.equal(call[key], true, key);
      assert.equal(call.hint.visible, true); assert.equal(call.button.visible, true); assert.equal(call.keepExistingData, false);
      assert.equal(call.phase, 'offered'); assert.equal(call.injections, undefined); assert.equal(call.gate, undefined); assert.equal(call.beforeNativeGate, undefined);
      const offer = (await sourceOffers()).find((f) => f.transferId === attempt.transferId), chunks = Math.ceil(beforeSource.sizeBytes / offer.chunkBytes);
      for (const ledger of ['actualNative', 'productExposed']) {
        for (const [operation, count] of [['picker', 1], ['createWritable', 1], ['write', call.writeBatches?.length ?? 0], ['close', 1], ['getFile', 1]]) {
          assert.equal(call[ledger][operation].started, count); assert.equal(call[ledger][operation].settled, count); assert.equal(call[ledger][operation].rejected, 0);
        }
        assert.equal(call[ledger].abort, undefined);
      }
      assert.equal(call.writeBytes, beforeSource.sizeBytes); assert.equal(call.actualWrittenBytes, beforeSource.sizeBytes); assert.equal(call.finalSizeBytes, beforeSource.sizeBytes);
      assert.ok(call.maxWriteBytes <= 256 * 1024);
      const frames = await source.evaluate((id) => window.__nativeProduct.frames.filter((f) => f.transferId === id), attempt.transferId);
      const receiverFrames = await page.evaluate((id) => window.__nativeProduct.frames.filter((f) => f.transferId === id), attempt.transferId);
      const expected = Array.from({ length: chunks }, (_, i) => ({ offsetBytes: i * offer.chunkBytes, payloadBytes: Math.min(offer.chunkBytes, beforeSource.sizeBytes - i * offer.chunkBytes) }));
      const blocks = (frames, direction) => frames.filter((f) => f.direction === direction && f.type === 'file-binary').map(({ offsetBytes, payloadBytes }) => ({ offsetBytes, payloadBytes }));
      assert.deepEqual(blocks(frames, 'sent'), expected); assert.deepEqual(blocks(receiverFrames, 'received'), expected);
      const window = verifyNativeWindow({ sourceFrames: frames, receiverFrames, call,
        sizeBytes: beforeSource.sizeBytes, chunkBytes: offer.chunkBytes });
      assert.ok(receiverFrames.filter((f) => f.direction === 'received').every((f) => f.trusted));
      const saved = await diskHash(targetPath), afterSource = await diskHash(sourcePath);
      assert.deepEqual(saved, beforeSource); assert.deepEqual(afterSource, beforeSource);
      for (const [direction, type] of [['sent', 'file-end'], ['received', 'file-saved']]) {
        const end = frames.filter((f) => f.direction === direction && f.type === type); assert.equal(end.length, 1); assert.equal(end[0].sha256, saved.sha256); assert.equal(end[0].sizeBytes, saved.sizeBytes);
      }
      await capture(page, `${id}-saved.png`);
      const result = { id, sourceId, sourceMemberId, receiverMemberId: attempt.memberId, receiverId: attempt.receiverId, transferId: attempt.transferId,
        sourcePath, targetPath, sourceBefore: beforeSource, sourceAfter: afterSource, saved, selection, preflight, view, call, chunks, chunkBytes: offer.chunkBytes, window, frames: { source: frames, receiver: receiverFrames } };
      report.samples.push(result); report.checks.push(id); return result;
    };
    await ackText('offered');
    evidence.bSaved = await save(savedTarget, b, 'multi-target-b');
    // Freeze before touching C: a refusal must never silently re-offer B.
    frozenB = await targetState(savedTarget); frozenReads = await reads();
    assert.equal(frozenB.calls.length, 1); assert.equal(frozenB.offers.length, 1); assert.equal(frozenB.rows.length, 1);
    assert.equal(frozenReads.length, evidence.bSaved.chunks); assert.ok(frozenReads.every((r) => r.settledAtMs && !r.rejected));
    evidence.beforeReject = { b: frozenB, reads: frozenReads, source: await partial('offered', 1), c };
    stage = 'multi-target-reject';
    await row(retryTarget, c.receiverId).getByRole('button', { name: '拒绝文件', exact: true }).click();
    await retryTarget.waitForFunction((id) => document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === 'rejected', c.receiverId);
    const retry = sourceRow.getByRole('button', { name: '重试文件', exact: true });
    const retryReady = () => source.waitForFunction((id) => {
      const button = document.querySelector(`[data-message-id="${id}"] [data-action=retry-file]`);
      return button && !button.hidden && !button.disabled;
    }, sourceId);
    await retryReady();
    const rejected = await targetState(retryTarget); assert.deepEqual(rejected.calls, []);
    assert.equal(await row(retryTarget, c.receiverId).getByRole('button', { name: '重试文件', exact: true }).isVisible(), false);
    evidence.stages.push({ id: 'rejected', state: await partial('failed', 1), c: rejected });
    await ackText('rejected');
    const retryC = async (old) => {
      await retryReady(); await source.bringToFront(); await retry.click();
      const offered = retryTarget.locator('[data-direction=receive][data-file-phase=offered]'); await offered.waitFor();
      const attempt = { memberId: cMemberId, transferId: await offered.getAttribute('data-transfer-id'), receiverId: await offered.getAttribute('data-message-id') };
      assert.notEqual(attempt.transferId, old.transferId); assert.notEqual(attempt.receiverId, old.receiverId);
      assert.notEqual(attempt.transferId, b.transferId);
      assert.equal(attempt.receiverId, `file-receive:${sourceMemberId}:${attempt.transferId}`);
      assert.equal(await sourceRow.locator(`[data-receiver-id="${cMemberId}"]`).getAttribute('data-transfer-id'), attempt.transferId);
      await remember(retryTarget, attempt.receiverId);
      return attempt;
    };
    const cancelled = await retryC(c); stage = 'multi-target-gtk-cancel';
    const cancelPath = path.join(root, 'multi-target-c-cancel.bin');
    await assert.rejects(stat(cancelPath), { code: 'ENOENT' });
    const preflight = await prepareReceive(retryTarget, row(retryTarget, cancelled.receiverId));
    const cancelView = await retryTarget.evaluate(() => ({ theme: document.documentElement.dataset.theme ?? document.documentElement.className,
      viewport: { width: innerWidth, height: innerHeight }, scrollTop: document.querySelector('[data-message-stream]').scrollTop }));
    await capture(retryTarget, 'multi-target-c-before-cancel.png');
    await row(retryTarget, cancelled.receiverId).getByRole('button', { name: '接收文件', exact: true }).click();
    await dialog('cancel', cancelPath, 'multi-target-c-cancel-picker.png');
    await retryTarget.waitForFunction((id) => document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === 'failed', cancelled.receiverId);
    await retryReady();
    const afterCancel = await targetState(retryTarget); assert.equal(afterCancel.calls.length, 1);
    const cancelCall = afterCancel.calls[0]; assert.equal(cancelCall.transferId, cancelled.transferId); assert.equal(cancelCall.pickerError, 'AbortError');
    for (const key of ['trusted', 'clickStack', 'active', 'sameRow', 'sameHint', 'sameButton', 'textComplete']) assert.equal(cancelCall[key], true);
    assert.equal(cancelCall.hint.visible, true); assert.equal(cancelCall.button.visible, true); assert.deepEqual(cancelCall.operations, {});
    for (const ledger of ['actualNative', 'productExposed']) assert.deepEqual(Object.keys(cancelCall[ledger]), ['picker']);
    for (const ledger of ['actualNative', 'productExposed']) { assert.equal(cancelCall[ledger].picker.started, 1); assert.equal(cancelCall[ledger].picker.settled, 1); assert.equal(cancelCall[ledger].picker.rejected, 1); }
    await assert.rejects(stat(cancelPath), { code: 'ENOENT' });
    evidence.stages.push({ id: 'gtk-cancelled', attempt: cancelled, preflight, view: cancelView, call: cancelCall, hostFileAbsent: true, state: await partial('failed', 2) });
    await ackText('gtk-cancelled');
    const final = await retryC(cancelled); assert.notEqual(final.transferId, c.transferId); assert.notEqual(final.receiverId, c.receiverId);
    evidence.stages.push({ id: 'final-offered', attempt: final, state: await partial('offered', 3) });
    evidence.cSaved = await save(retryTarget, final, 'multi-target-c');
    await source.waitForFunction((id) => document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === 'saved', sourceId);
    assert.equal(await sourceRow.locator('summary').textContent(), '接收详情 · 2/2 完成'); await unchangedB();
    assert.equal(await row(retryTarget, c.receiverId).getAttribute('data-file-phase'), 'rejected');
    assert.equal(await row(retryTarget, cancelled.receiverId).getAttribute('data-file-phase'), 'failed');
    for (const attempt of [c, cancelled, final]) await stable(retryTarget, attempt.receiverId);
    const allReads = await reads(); assert.deepEqual(allReads.slice(0, frozenReads.length), frozenReads);
    assert.equal(allReads.length - frozenReads.length, evidence.cSaved.chunks); assert.ok(allReads.every((r) => r.settledAtMs && !r.rejected));
    assert.notEqual(cancelCall.sinkId, evidence.cSaved.call.sinkId);
    evidence.final = { sourceId, selectedId: selection.selectedId, offers: await sourceOffers(), reads: allReads, c: await targetState(retryTarget), summary: await sourceRow.locator('summary').textContent() };
    assert.deepEqual(evidence.final.offers.map((f) => f.transferId).sort(), [b.transferId, c.transferId, cancelled.transferId, final.transferId].sort());
    assert.equal(evidence.final.c.rows.length, 3); assert.deepEqual(evidence.final.c.rows.map((r) => r.phase), ['rejected', 'failed', 'saved']);
    for (const old of [c, cancelled]) {
      const frames = await retryTarget.evaluate((id) => window.__nativeProduct.frames.filter((f) => f.transferId === id), old.transferId);
      assert.equal(frames.filter((f) => ['file-accept', 'file-binary', 'file-ack', 'file-saved'].includes(f.type)).length, 0);
    }
    await ackText('both-saved'); await capture(source, 'multi-target-both-saved-source.png');
    stage = 'multi-target-rejoin';
    const beforeExit = await targetState(retryTarget);
    const identityBefore = await retryTarget.evaluate(() => ({ realmId: window.__nativeProduct.realmId, memberId: window.__nativeProduct.memberId }));
    await retryTarget.getByRole('button', { name: '退出房间', exact: true }).click();
    await retryTarget.waitForSelector('#transfer-app[data-screen=lobby]');
    await source.waitForFunction(() => window.__nativeProduct.members.length === 2);
    await join(); const newcomer = await member(retryTarget); assert.notEqual(newcomer, cMemberId);
    await rename(retryTarget);
    const afterJoin = await targetState(retryTarget);
    assert.equal(await retryTarget.locator('[data-message-id]').count(), 0);
    assert.deepEqual(afterJoin.calls, beforeExit.calls); assert.deepEqual(afterJoin.offers, beforeExit.offers); assert.deepEqual(afterJoin.rows, []);
    assert.equal(await retryTarget.evaluate(() => window.__nativeProduct.realmId), identityBefore.realmId);
    assert.deepEqual(await sourceOffers(), evidence.final.offers);
    assert.deepEqual(await sourceRow.locator('[data-receiver-id]').evaluateAll((nodes) => nodes.map((n) => n.dataset.receiverId).sort()), [bMemberId, cMemberId].sort());
    // The fresh peer creates a fresh text channel. Attach only to the unobserved
    // channel; keep the surviving B channel's original observer identity.
    await source.evaluate(() => {
      const known = new Set(window.__nativeTargetAcks.map((a) => a.index));
      window.__nativeProduct.channels.forEach((channel, index) => {
        if (channel.label === 'transfer-text-v1' && channel.readyState === 'open' && !known.has(index)) channel.addEventListener('message', (event) => {
          const frame = JSON.parse(event.data);
          if (frame.type === 'text-ack') window.__nativeTargetAcks.push({ index, sequence: frame.sequence, trusted: event.isTrusted });
        });
      });
    });
    ackGeneration++;
    await ackText('fresh-member', [bMemberId, newcomer]);
    assert.deepEqual(await sourceOffers(), evidence.final.offers); await unchangedB();
    evidence.rejoin = { before: identityBefore, newMemberId: newcomer, sameRealm: true, beforeExit, afterJoin,
      observerOfferIncrement: afterJoin.offers.length - beforeExit.offers.length, observerPickerIncrement: afterJoin.calls.length - beforeExit.calls.length,
      freshMessageRows: 0, retainedTargetMembers: [bMemberId, cMemberId] };
    stage = 'multi-target-close';
    await sourceRow.getByRole('button', { name: '关闭文件', exact: true }).click();
    assert.equal(await sourceRow.count(), 0); await stable(savedTarget, b.receiverId);
    await ackText('source-closed', [bMemberId, newcomer]);
    assert.equal(await sourceRow.count(), 0); await stable(savedTarget, b.receiverId);
    await row(savedTarget, b.receiverId).getByRole('button', { name: '关闭文件', exact: true }).click();
    await ackText('receive-closed', [bMemberId, newcomer]);
    assert.equal(await row(savedTarget, b.receiverId).count(), 0); assert.equal(await sourceRow.count(), 0);
    assert.equal(await retryTarget.locator('[data-direction=receive]').count(), 0);
    assert.deepEqual(await sourceOffers(), evidence.final.offers); assert.deepEqual(await reads(), allReads);
    assert.deepEqual(await diskHash(sourcePath), beforeSource); evidence.closedRowsStayAbsent = true;
    evidence.postCloseDiagnostics = await Promise.all(all.map((page) => page.evaluate(() => ({ memberId: window.__nativeProduct.memberId,
      diagnostics: window.__nativeProduct.diagnostics, unexpectedDiagnostics: window.__nativeProduct.unexpectedDiagnostics,
      unhandled: window.__nativeProduct.unhandled, liveStreams: window.__nativeProduct.liveStreamCount }))));
    for (const [index, state] of evidence.postCloseDiagnostics.entries()) {
      assert.deepEqual(state.diagnostics.map(({ stage, name }) => ({ stage, name })), index === 2 ? [{ stage: 'receive-accept', name: 'AbortError' }] : []);
      assert.equal(state.unexpectedDiagnostics, 0); assert.deepEqual(state.unhandled, []); assert.equal(state.liveStreams, 0);
    }
    report.checks.push('multi-target-reject-cancel-original-file-retries-rejoin-close');
    console.log('PASS FILE PRODUCT NATIVE: multi-target-reject-cancel-original-file-retries-rejoin-close');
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
    assert.equal(reads.length, recovery.window.readCount); assert.ok(reads.every((r) => r.settledAtMs && !r.rejected));
    report.cancellations.at(-1).recoveryReads = reads;
    assert.equal(await row(target, receiverId).getAttribute('data-file-phase'), phase);
  }
  async function joinRoom(source, target) {
    await source.getByRole('button', { name: '创建房间', exact: true }).click();
    await source.waitForSelector('#transfer-app[data-screen=chat]');
    await target.getByLabel('房间码', { exact: true }).fill(await source.locator('[data-action=copy-code]').textContent());
    await target.getByRole('button', { name: '加入', exact: true }).click();
    await Promise.all([source, target].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
  }
  async function activeCancellationMatrix(source, target) {
    report.activeCancellations = [];
    const cases = [
      { id: 'offered-source-close', offered: true, sourceCancel: true, closeSource: true, closeReceiver: true },
      { id: 'picker', hold: 'picker' },
      { id: 'create-writable', hold: 'createWritable' },
      { id: 'source-read', hold: 'read', sourceCancel: true },
      { id: 'write', hold: 'write' },
      { id: 'close-retained', hold: 'close' },
      { id: 'close-closed', hold: 'close', closeReceiver: true },
      { id: 'closed-cleanup-error', hold: 'write', closeReceiver: true, cleanup: true },
    ];
    const hostState = async (file) => {
      try { return { exists: true, ...await diskHash(file) }; }
      catch (error) { if (error.code === 'ENOENT') return { exists: false }; throw error; }
    };
    for (const test of cases) {
      stage = 'active-cancel-' + test.id;
      const initial = await offerFile(source, target, stage, 16361);
      const { sourceId, receiverId, transferId, selection } = initial;
      const targetPath = path.join(root, stage + '-target.bin'), offered = row(target, receiverId);
      const diagnosticStarts = await Promise.all([source, target].map((page) => page.evaluate(() => window.__nativeProduct.diagnostics.length)));
      const snapshot = async () => Promise.all([source, target].map((page, i) => page.evaluate(({ transferId, selectedId, rowId, diagnosticStart }) => {
        const s = window.__nativeProduct, node = document.querySelector(`[data-message-id="${rowId}"]`);
        return { memberId: s.memberId, calls: s.calls.filter((c) => c.transferId === transferId), reads: s.reads.filter((r) => r.selectedId === selectedId),
          frames: s.frames.filter((f) => f.transferId === transferId), diagnostics: s.diagnostics.slice(diagnosticStart),
          actions: s.actions.filter((a) => a.rowId === rowId), liveStreams: s.liveStreamCount, unhandled: s.unhandled,
          unexpectedDiagnostics: s.unexpectedDiagnostics, row: node ? { id: rowId, phase: node.dataset.filePhase,
            hint: node.querySelector('[data-file-hint]')?.textContent, progress: node.querySelector('progress')?.value } : null,
          fileRows: [...document.querySelectorAll('[data-message-id][data-file-phase]')].map((n) => n.dataset.messageId),
          notice: document.querySelector('[data-compose-notice]')?.textContent };
      }, { transferId, selectedId: selection.selectedId, rowId: i ? receiverId : sourceId, diagnosticStart: diagnosticStarts[i] })));
      const before = { observed: await snapshot(), host: await hostState(targetPath), atMs: Date.now() };
      const oldRoomCode = await source.locator('[data-action=copy-code]').textContent();
      let preflight, held;
      if (!test.offered) {
        if (test.hold === 'read') await source.evaluate((selectedId) => { window.__nativeProduct.readHolds[selectedId] = true; }, selection.selectedId);
        else await target.evaluate(({ transferId, hold, cleanup }) => {
          window.__nativeProduct.faults[transferId] = { hold, ...(cleanup ? { abort: 'SecurityError' } : {}) };
        }, { transferId, hold: test.hold, cleanup: test.cleanup });
        preflight = await prepareReceive(target, offered);
        await offered.getByRole('button', { name: '接收文件', exact: true }).click();
        await dialog('save', targetPath, stage + '-picker.png');
        const gatePage = test.hold === 'read' ? source : target;
        const gateKey = test.hold === 'read' ? `read:${selection.selectedId}` : transferId;
        await gatePage.waitForFunction((key) => Boolean(window.__nativeProduct.releases[key]), gateKey);
        held = { observed: await snapshot(), host: await hostState(targetPath), atMs: Date.now() };
        if (test.cleanup) report.expectedFinallySinks = [{ memberId: held.observed[1].memberId,
          sinkId: held.observed[1].calls[0].sinkId, transferId }];
        const operation = test.hold === 'read' ? held.observed[0].reads[0] : held.observed[1].calls[0];
        const actual = test.hold === 'read' ? operation.actualNative : operation.actualNative[test.hold];
        const exposed = test.hold === 'read' ? operation.productExposed : operation.productExposed[test.hold];
        assert.equal(actual.started, 1); assert.equal(actual.settled, 1); assert.equal(actual.rejected, 0);
        assert.equal(exposed.started, 1); assert.equal(exposed.settled, 0);
        assert.equal(operation.gate.position, 'after-native-settled-before-product-settled');
        if (test.hold === 'close') {
          assert.deepEqual(held.host, { exists: true, ...initial.beforeSource });
          assert.equal(held.observed[1].row.hint.includes('写入已提交'), false);
        }
      }
      const actor = test.sourceCancel ? source : target, actorId = test.sourceCancel ? sourceId : receiverId;
      await row(actor, actorId).getByRole('button', { name: '取消传输', exact: true }).click();
      await Promise.all([[source, sourceId], [target, receiverId]].map(([page, rowId]) => page.waitForFunction((id) =>
        document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === 'cancelled', rowId)));
      const cancelled = { observed: await snapshot(), atMs: Date.now() };
      if (test.hold === 'close') assert.equal(cancelled.observed[1].row.hint.includes('写入已提交'), false);
      if (test.closeSource) await row(source, sourceId).getByRole('button', { name: '关闭文件', exact: true }).click();
      if (test.closeReceiver) await offered.getByRole('button', { name: '关闭文件', exact: true }).click();
      const beforeRelease = { observed: await snapshot(), atMs: Date.now() };
      if (!test.offered) {
        const gatePage = test.hold === 'read' ? source : target;
        const gateKey = test.hold === 'read' ? `read:${selection.selectedId}` : transferId;
        await gatePage.evaluate((key) => window.__nativeProduct.releases[key](), gateKey);
        await target.waitForFunction(({ transferId, hold, cleanup }) => {
          const s = window.__nativeProduct, call = s.calls.find((c) => c.transferId === transferId);
          if (cleanup) return ['receive-cleanup', 'receive-cancel', 'receive-close', 'file-cleanup'].every((stage) => s.diagnostics.some((d) => d.stage === stage && d.name === 'SecurityError'));
          if (hold === 'picker') return s.diagnostics.some((d) => d.stage === 'receive-accept' && d.name === 'AbortError');
          if (hold === 'close') return call.productExposed.close.settled === 1 && !document.querySelector(`[data-transfer-id="${transferId}"] [data-file-hint]`)?.textContent.includes('正在清理');
          return call.actualNative.abort?.settled === 1 && call.productExposed.abort?.settled === 1;
        }, { transferId, hold: test.hold, cleanup: test.cleanup });
        if (!test.cleanup) await source.waitForFunction((id) => {
          const retry = document.querySelector(`[data-message-id="${id}"] [data-action=retry-file]`);
          return retry && !retry.disabled;
        }, sourceId);
      }
      const afterRelease = { observed: await snapshot(), atMs: Date.now() };
      for (const [index, closed] of [[0, test.closeSource], [1, test.closeReceiver]]) if (closed) {
        assert.equal(afterRelease.observed[index].row, null);
        assert.deepEqual(afterRelease.observed[index].fileRows, beforeRelease.observed[index].fileRows);
        assert.equal(afterRelease.observed[index].notice, beforeRelease.observed[index].notice);
      }
      // A text/ACK round trip also gives all released microtasks a real turn.
      await text(source, target, stage + '-forward');
      await text(target, source, stage + '-reverse');
      const settled = { observed: await snapshot(), host: await hostState(targetPath), atMs: Date.now() };
      const [local, remote] = settled.observed, call = remote.calls[0];
      const cancelActions = (test.sourceCancel ? local : remote).actions.filter((a) => a.action === 'cancel-file');
      assert.equal(cancelActions.length, 1); assert.equal(cancelActions[0].trusted, true);
      for (const [observation, closed] of [[local, test.closeSource], [remote, test.closeReceiver]]) {
        const closes = observation.actions.filter((a) => a.action === 'close-file');
        assert.equal(closes.length, Number(Boolean(closed))); assert.ok(closes.every((a) => a.trusted));
      }
      const count = (name) => call?.actualNative[name]?.started ?? 0;
      assert.equal(remote.calls.length, test.offered ? 0 : 1);
      assert.deepEqual(await diskHash(initial.sourcePath), initial.beforeSource);
      for (const observation of settled.observed) {
        assert.deepEqual(observation.unhandled, []); assert.equal(observation.unexpectedDiagnostics, 0);
        assert.ok(observation.diagnostics.every((d) => !d.invalidShape && Object.keys(d).sort().join(',') === 'atMs,name,stage' && !JSON.stringify(d).includes('private')));
        assert.equal(observation.frames.filter((f) => f.type === 'file-saved').length, 0);
        assert.ok(observation.frames.filter((f) => f.direction === 'received').every((f) => f.trusted));
      }
      if (call) {
        for (const key of ['trusted', 'clickStack', 'active', 'sameRow', 'sameHint', 'sameButton', 'textComplete', 'nativeHandle']) assert.equal(call[key], true, key);
        for (const ledger of ['actualNative', 'productExposed']) for (const op of Object.values(call[ledger])) assert.equal(op.started, op.settled);
        assert.equal(count('picker'), 1); assert.equal(count('createWritable'), test.hold === 'picker' ? 0 : 1);
        assert.equal(count('close'), test.hold === 'close' ? 1 : 0); assert.equal(count('getFile'), 0);
        assert.equal(count('abort'), ['picker', 'close'].includes(test.hold) || test.cleanup ? 0 : 1);
        assert.equal(call.productExposed.abort?.rejected ?? 0, test.cleanup ? 1 : 0);
        for (const op of Object.values(call.actualNative)) assert.equal(op.rejected, 0);
        for (const [name, op] of Object.entries(call.productExposed)) assert.equal(op.rejected, test.cleanup && name === 'abort' ? 1 : 0);
        if (test.hold !== 'picker') { assert.equal(call.nativeStream, true); assert.equal(call.keepExistingData, false); }
        const gate = test.hold === 'read' ? local.reads[0].gate : call.gate;
        assert.ok(gate.heldAtMs <= cancelActions[0].atMs && cancelActions[0].atMs <= gate.releasedAtMs);
        if (test.closeReceiver) {
          const close = remote.actions.find((a) => a.action === 'close-file');
          assert.ok(cancelActions[0].atMs <= close.atMs && close.atMs <= gate.releasedAtMs);
        }
      }
      for (const read of local.reads) {
        assert.equal(read.selectedId, selection.selectedId); assert.equal(read.actualNative.started, read.actualNative.settled);
        assert.equal(read.productExposed.started, read.productExposed.settled); assert.equal(read.productExposed.rejected, 0);
      }
      const sent = local.frames.filter((f) => f.direction === 'sent'), receiverSent = remote.frames.filter((f) => f.direction === 'sent');
      const preAccept = test.offered || ['picker', 'createWritable'].includes(test.hold);
      assert.equal(local.reads.length, preAccept ? 0 : 1);
      assert.equal(receiverSent.filter((f) => f.type === 'file-accept').length, preAccept ? 0 : 1);
      if (preAccept) assert.deepEqual(local.reads, []);
      if (preAccept || test.hold === 'read') {
        assert.equal(sent.filter((f) => ['file-binary', 'file-end'].includes(f.type)).length, 0); assert.equal(count('write'), 0);
      }
      if (test.hold === 'write') {
        assert.equal(count('write'), 1); assert.equal(call.actualWrittenBytes, 16361);
        assert.equal(receiverSent.filter((f) => f.type === 'file-ack').length, 0); assert.equal(sent.filter((f) => f.type === 'file-end').length, 0);
        assert.ok(Number.isFinite(held.observed[1].row.progress));
        assert.equal(cancelled.observed[1].row.progress, held.observed[1].row.progress);
      }
      if (test.hold === 'close') {
        assert.equal(call.actualWrittenBytes, 16361); assert.equal(receiverSent.filter((f) => f.type === 'file-ack').at(-1).writtenBytes, 16361);
        assert.equal(sent.filter((f) => f.type === 'file-end').length, 1); assert.deepEqual(settled.host, held.host);
        const chunks = [initial.offer.chunkBytes, 16361 - initial.offer.chunkBytes];
        assert.deepEqual(sent.filter((f) => f.type === 'file-binary').map((f) => f.payloadBytes), chunks);
        assert.deepEqual(receiverSent.filter((f) => f.type === 'file-ack').map((f) => f.writtenBytes), [16361]);
        assert.equal(count('write'), 1);
      }
      if (test.hold === 'picker' || test.hold === 'createWritable') assert.ok(remote.diagnostics.some((d) => d.stage === 'receive-accept' && d.name === 'AbortError'));
      assert.equal(remote.liveStreams, test.cleanup ? 1 : 0);
      assert.equal(local.liveStreams, 0);
      for (const [observation, closed] of [[local, test.closeSource], [remote, test.closeReceiver]]) {
        if (closed) {
          assert.equal(observation.row, null); assert.deepEqual(observation.fileRows, beforeRelease.observed[observation === local ? 0 : 1].fileRows);
        } else { assert.equal(observation.row.phase, 'cancelled'); assert.equal(observation.row.hint.includes('写入已提交'), observation === remote && test.hold === 'close'); }
      }
      await capture(target, stage + '-settled.png');
      const evidence = { ...test, sourceId, receiverId, transferId, selectedId: selection.selectedId, sourcePath: initial.sourcePath, targetPath,
        sourceIdIdentity: 'Original File selected for this cancelled transfer; recovery below explicitly selects a new File.', sourceBefore: initial.beforeSource,
        sourceAfter: await diskHash(initial.sourcePath), sinkId: call?.sinkId, preflight, before, held, cancelled, beforeRelease, afterRelease, settled };
      report.activeCancellations.push(evidence); report.checks.push(stage); console.log('PASS FILE PRODUCT NATIVE: ' + stage);
      await source.evaluate(() => { window.__nativeProduct.readHolds = {}; });
      await target.evaluate(() => { window.__nativeProduct.faults = {}; });
      if (test.cleanup) {
        for (const page of [target, source]) await page.getByRole('button', { name: '退出房间', exact: true }).click();
        await target.waitForFunction(() => window.__nativeProduct.diagnostics.some((d) => d.stage === 'rtc-dispose' && d.name === 'SecurityError'));
        evidence.afterExitDiagnostics = await target.evaluate(() => window.__nativeProduct.diagnostics.filter((d) => d.stage === 'rtc-dispose'));
        await joinRoom(source, target);
      }
      await sample(source, target, stage + '-recovery', 4097);
      await text(target, source, stage + '-recovery-reverse');
      const recovery = report.samples.at(-1);
      const recoveryRoomCode = await source.locator('[data-action=copy-code]').textContent();
      if (test.cleanup) assert.notEqual(recoveryRoomCode, oldRoomCode); else assert.equal(recoveryRoomCode, oldRoomCode);
      assert.notEqual(recovery.transferId, transferId); assert.notEqual(recovery.selection.selectedId, selection.selectedId);
      assert.equal(recovery.call.injections, undefined); assert.equal(recovery.call.gate, undefined);
      for (const [member, previous] of [[recovery.sourceMemberId, local.memberId], [recovery.receiverMemberId, remote.memberId]]) {
        if (test.cleanup) assert.notEqual(member, previous); else assert.equal(member, previous);
      }
      evidence.recovery = { transferId: recovery.transferId, selectedId: recovery.selection.selectedId, sourceMemberId: recovery.sourceMemberId,
        receiverMemberId: recovery.receiverMemberId, sinkId: recovery.call.sinkId, oldRoomCode, recoveryRoomCode,
        newRoom: Boolean(test.cleanup), exactHash: true, textAckBothDirections: true };
    }
  }
  async function ownerCrossRoomMatrix(source, target, newcomer, softNavigation = false) {
    const results = softNavigation ? (report.ownerSoftNavigations = []) : (report.ownerCrossRooms = []);
    report.expectedFinallySinks = [];
    const tests = ['picker', 'createWritable', 'read', 'write', 'close'].map((hold) => ({ hold }));
    if (!softNavigation) tests.push({ hold: 'write', cleanup: true });
    const hostState = async (file) => {
      try { return { exists: true, ...await diskHash(file) }; }
      catch (error) { if (error.code === 'ENOENT') return { exists: false }; throw error; }
    };
    const snapshot = (page, ids) => page.evaluate(({ transferId, selectedId, rowId, isSource, diagnosticStart, softNavigation }) => {
      const s = window.__nativeProduct, node = document.querySelector(`[data-message-id="${rowId}"]`);
      return { realmId: s.realmId, memberId: s.memberId, members: s.members, observedAtMs: Date.now(),
        calls: s.calls.filter((c) => c.transferId === transferId), reads: isSource ? s.reads.filter((r) => r.selectedId === selectedId) : [],
        frames: s.frames.filter((f) => f.transferId === transferId), diagnostics: s.diagnostics.slice(diagnosticStart),
        unexpectedDiagnostics: s.unexpectedDiagnostics, unhandled: s.unhandled, liveStreams: s.liveStreamCount,
        native: s.nativeState(), nativeEvents: s.nativeEvents, actions: s.actions,
        row: node ? { id: rowId, phase: node.dataset.filePhase, hint: node.querySelector('[data-file-hint]')?.textContent,
          progress: node.querySelector('progress')?.value } : null,
        fileRows: [...document.querySelectorAll('[data-message-id][data-file-phase]')].map((n) => n.dataset.messageId),
        notice: document.querySelector('[data-compose-notice]')?.textContent, memberCount: document.querySelector('[data-member-count]')?.textContent,
        roomCode: document.querySelector('[data-action=copy-code]')?.textContent,
        ...(softNavigation ? { navigation: (() => {
          const n = window.__ownerNavigationProbe, events = window.__ownerNavigationEvents;
          const app = document.querySelector('#transfer-app');
          return { path: location.pathname, sentinel: window.__ownerNavigationSentinel,
            sameSentinel: n.sentinel === window.__ownerNavigationSentinel, sameObserver: n.observer === s,
            sameOldPcs: n.pcs.every((pc, i) => pc === s.pcs[i]),
            sameOldChannels: n.channels.every((dc, i) => dc === s.channels[i]),
            sameOldSockets: n.sockets.every((socket, i) => socket === s.sockets[i]),
            originalCounts: [n.pcs.length, n.channels.length, n.sockets.length], oldRootConnected: n.root.isConnected,
            currentRootIsOld: app === n.root, appPresent: Boolean(app), screen: app?.dataset.screen,
            controllerReady: app?.dataset.controllerReady, aboutPresent: Boolean(document.querySelector('main.about-page h1')),
            messageCount: document.querySelectorAll('[data-message-id]').length,
            events: events.events.slice(n.eventStart), clicks: events.clicks.slice(n.clickStart), beforeUnload: s.beforeUnload };
        })() } : {}) };
    }, ids);
    const newRoomView = (page) => page.evaluate(() => ({
      rows: [...document.querySelectorAll('[data-message-id][data-file-phase]')].map((n) => ({ id: n.dataset.messageId,
        phase: n.dataset.filePhase, hint: n.querySelector('[data-file-hint]')?.textContent, progress: n.querySelector('progress')?.value })),
      notice: document.querySelector('[data-compose-notice]')?.textContent, native: window.__nativeProduct.nativeState(),
      realmId: window.__nativeProduct.realmId, memberId: window.__nativeProduct.memberId,
    }));
    const installNavigationProbe = (page) => page.evaluate(() => {
      const s = window.__nativeProduct;
      if (!window.__ownerNavigationEvents) {
        window.__ownerNavigationEvents = { events: [], clicks: [] };
        for (const type of ['astro:before-swap', 'astro:after-swap', 'astro:page-load']) document.addEventListener(type, () => {
          window.__ownerNavigationEvents.events.push({ type, path: location.pathname, atMs: Date.now() });
        });
        document.addEventListener('click', (event) => {
          const link = event.target.closest?.('a[data-owner-native-navigation]');
          if (link) window.__ownerNavigationEvents.clicks.push({ path: new URL(link.href).pathname, trusted: event.isTrusted, atMs: Date.now() });
        }, true);
      }
      window.__ownerNavigationSentinel = crypto.randomUUID();
      window.__ownerNavigationProbe = { sentinel: window.__ownerNavigationSentinel, observer: s, pcs: [...s.pcs],
        channels: [...s.channels], sockets: [...s.sockets], root: document.querySelector('#transfer-app'),
        eventStart: window.__ownerNavigationEvents.events.length, clickStart: window.__ownerNavigationEvents.clicks.length };
    });
    async function navigateOwner(page, destination) {
      const before = await page.evaluate((destination) => {
        const log = window.__ownerNavigationEvents;
        const link = document.createElement('a'); link.href = destination; link.dataset.ownerNativeNavigation = '';
        link.textContent = 'S094 navigation'; link.style.cssText = 'position:fixed;left:8px;top:8px;z-index:2147483647;background:#fff;color:#000;padding:8px';
        document.body.append(link);
        return { path: location.pathname, events: log.events.length, clicks: log.clicks.length };
      }, destination);
      await page.bringToFront();
      await page.locator('a[data-owner-native-navigation]').click();
      await page.waitForURL(`**${destination}`);
      await page.waitForFunction(({ destination, eventStart }) => {
        const events = window.__ownerNavigationEvents?.events.slice(eventStart);
        return location.pathname === destination && events?.some((e) => e.type === 'astro:page-load' && e.path === destination)
          && (destination === '/about/' ? !document.querySelector('#transfer-app') && document.querySelector('main.about-page h1')
            : document.querySelector('#transfer-app[data-controller-ready=true][data-screen=lobby]'));
      }, { destination, eventStart: before.events });
      const after = await page.evaluate((before) => ({ events: window.__ownerNavigationEvents.events.slice(before.events),
        clicks: window.__ownerNavigationEvents.clicks.slice(before.clicks), observedAtMs: Date.now() }), before);
      assert.deepEqual(after.events.map(({ type, path }) => ({ type, path })), [
        { type: 'astro:before-swap', path: before.path }, { type: 'astro:after-swap', path: destination }, { type: 'astro:page-load', path: destination }]);
      assert.equal(after.clicks.length, 1); assert.equal(after.clicks[0].path, destination); assert.equal(after.clicks[0].trusted, true);
      assert.ok(after.clicks[0].atMs <= after.events[0].atMs && after.events.every((e, i) => !i || e.atMs >= after.events[i - 1].atMs));
      return after;
    }
    const assertNavigationIdentity = (snapshots, original) => {
      for (const [i, s] of snapshots.entries()) {
        const n = s.navigation;
        assert.equal(s.realmId, original[i].realmId); assert.equal(n.sentinel, original[i].navigation.sentinel);
        for (const key of ['sameSentinel', 'sameObserver', 'sameOldPcs', 'sameOldChannels', 'sameOldSockets']) assert.equal(n[key], true, key);
        assert.deepEqual(n.originalCounts, original[i].navigation.originalCounts); assert.ok(n.originalCounts.every((count) => count > 0));
        assert.deepEqual(n.beforeUnload, []);
      }
    };
    for (const [index, test] of tests.entries()) {
      const { hold, cleanup = false } = test, id = `${softNavigation ? 'owner-soft-navigation' : 'owner-cross-room'}-${cleanup ? 'closed-cleanup-error' : hold}`;
      stage = id;
      if (index) {
        for (const p of [source, target, newcomer]) if (await p.getByRole('button', { name: '退出房间', exact: true }).isVisible()) {
          await p.getByRole('button', { name: '退出房间', exact: true }).click();
          await p.waitForSelector('#transfer-app[data-screen=lobby]');
        }
        // Six original rooms plus six new rooms: each creator stays within
        // the existing six-per-minute quota, even on a fast local run.
        await joinRoom(index === tests.length - 1 ? target : source, index === tests.length - 1 ? source : target);
      }
      const initial = await offerFile(source, target, id, 16361);
      const { sourceId, receiverId, transferId, selection } = initial;
      assert.ok(Number.isInteger(selection.selectedId) && selection.selectedId > 0);
      const pair = [source, target], ownerIndex = hold === 'read' ? 0 : 1, owner = pair[ownerIndex], peer = pair[1 - ownerIndex];
      const diagnosticStarts = await Promise.all(pair.map((p) => p.evaluate(() => window.__nativeProduct.diagnostics.length)));
      const ids = pair.map((_, i) => ({ transferId, selectedId: selection.selectedId, rowId: i ? receiverId : sourceId,
        isSource: i === 0, diagnosticStart: diagnosticStarts[i], softNavigation }));
      if (softNavigation) await Promise.all(pair.map(installNavigationProbe));
      const snap = () => Promise.all(pair.map((p, i) => snapshot(p, ids[i])));
      const targetPath = path.join(root, id + '-target.bin'), oldRoomCode = await source.locator('[data-action=copy-code]').textContent();
      const before = { observed: await snap(), host: await hostState(targetPath) };
      const oldNative = before.observed.map((s) => ({ pcIndex: s.native.pcs.length - 1,
        channelIndexes: [s.native.channels.length - 2, s.native.channels.length - 1], socketIndex: s.native.sockets.length - 1 }));
      for (const [i, s] of before.observed.entries()) {
        assert.equal(s.memberCount, '2/6'); assert.equal(s.native.pcs[oldNative[i].pcIndex].connectionState, 'connected');
        assert.ok(oldNative[i].channelIndexes.every((n) => s.native.channels[n].readyState === 'open'));
      }
      if (hold === 'read') await source.evaluate((selectedId) => { window.__nativeProduct.readHolds[selectedId] = true; }, selection.selectedId);
      else await target.evaluate(({ transferId, hold, cleanup }) => {
        window.__nativeProduct.faults[transferId] = { hold, ...(cleanup ? { abort: 'SecurityError' } : {}) };
      }, { transferId, hold, cleanup });
      const preflight = await prepareReceive(target, row(target, receiverId));
      await row(target, receiverId).getByRole('button', { name: '接收文件', exact: true }).click();
      await dialog('save', targetPath, id + '-picker.png');
      const gateKey = hold === 'read' ? `read:${selection.selectedId}` : transferId;
      await owner.waitForFunction((key) => Boolean(window.__nativeProduct.releases[key]), gateKey);
      const held = { observed: await snap(), host: await hostState(targetPath) };
      const operation = (s) => hold === 'read' ? s.reads[0] : s.calls[0];
      const assertHeld = (s) => {
        assert.equal(hold === 'read' ? s.reads.length : s.calls.length, 1);
        const op = operation(s), a = hold === 'read' ? op.actualNative : op.actualNative[hold], e = hold === 'read' ? op.productExposed : op.productExposed[hold];
        assert.deepEqual([a.started, a.settled, a.rejected, e.started, e.settled, e.rejected], [1, 1, 0, 1, 0, 0]);
        assert.equal(op.gate.position, 'after-native-settled-before-product-settled'); assert.equal(op.gate.releasedAtMs, undefined);
      };
      assertHeld(held.observed[ownerIndex]); assert.equal(held.observed[1].calls.length, 1);
      const oldCall = held.observed[1].calls[0];
      assert.equal(oldCall.memberId, held.observed[1].memberId);
      if (hold === 'close') {
        assert.deepEqual(held.host, { exists: true, ...initial.beforeSource });
        assert.equal(held.observed[1].row.hint.includes('写入已提交'), false);
      }
      if (cleanup) report.expectedFinallySinks.push({ memberId: oldCall.memberId, transferId, sinkId: oldCall.sinkId });
      let cancelled, closed;
      if (cleanup) {
        await row(owner, receiverId).getByRole('button', { name: '取消传输', exact: true }).click();
        await Promise.all(pair.map((p, i) => p.waitForFunction((rowId) => document.querySelector(`[data-message-id="${rowId}"]`)?.dataset.filePhase === 'cancelled', ids[i].rowId)));
        cancelled = await snap();
        await row(owner, receiverId).getByRole('button', { name: '关闭文件', exact: true }).click();
        closed = await snapshot(owner, ids[ownerIndex]); assert.equal(closed.row, null);
      }
      const triggerAtMs = Date.now();
      let away, returned, navigation;
      if (softNavigation) {
        navigation = { away: await navigateOwner(owner, '/about/') };
      } else {
        await owner.getByRole('button', { name: '退出房间', exact: true }).click();
        await owner.waitForSelector('#transfer-app[data-screen=lobby]');
      }
      await peer.waitForFunction(() => document.querySelector('[data-member-count]')?.textContent === '1/6');
      await owner.waitForFunction(({ pcIndex, channelIndexes, socketIndex }) => {
        const s = window.__nativeProduct;
        return s.pcs[pcIndex].connectionState === 'closed' && channelIndexes.every((n) => s.channels[n].readyState === 'closed')
          && s.sockets[socketIndex].readyState === WebSocket.CLOSED;
      }, oldNative[ownerIndex]);
      if (softNavigation) {
        await peer.waitForFunction(({ pcIndex, channelIndexes }) => {
          const s = window.__nativeProduct;
          return s.members.length === 1 && s.members[0] === s.memberId && s.pcs[pcIndex].connectionState === 'closed'
            && channelIndexes.every((n) => s.channels[n].readyState === 'closed') && s.liveStreamCount === 0;
        }, oldNative[1 - ownerIndex]);
        away = await snap(); assertNavigationIdentity(away, before.observed);
        assert.equal(away[ownerIndex].navigation.path, '/about/'); assert.equal(away[ownerIndex].navigation.appPresent, false);
        assert.equal(away[ownerIndex].navigation.aboutPresent, true); assert.equal(away[ownerIndex].navigation.oldRootConnected, false);
        assertHeld(away[ownerIndex]);
        await capture(owner, id + '-about-away.png');
        navigation.returned = await navigateOwner(owner, '/transfer/');
        returned = await snap(); assertNavigationIdentity(returned, before.observed); assertHeld(returned[ownerIndex]);
        const n = returned[ownerIndex].navigation;
        assert.equal(n.path, '/transfer/'); assert.equal(n.screen, 'lobby'); assert.equal(n.controllerReady, 'true');
        assert.equal(n.messageCount, 0); assert.equal(n.oldRootConnected, false); assert.equal(n.currentRootIsOld, false);
        assert.deepEqual(returned[ownerIndex].fileRows, []); assert.ok(!returned[ownerIndex].notice);
      }
      const exited = await snap(); assert.equal(exited[ownerIndex].row, null);
      await joinRoom(owner, newcomer);
      let joined, newcomerJoined;
      if (softNavigation) {
        joined = await snap(); assertNavigationIdentity(joined, before.observed); assertHeld(joined[ownerIndex]);
        assert.equal(joined[ownerIndex].navigation.messageCount, 0); assert.deepEqual(joined[ownerIndex].fileRows, []); assert.ok(!joined[ownerIndex].notice);
        newcomerJoined = await newRoomView(newcomer);
        assert.deepEqual(newcomerJoined.rows, []); assert.ok(!newcomerJoined.notice);
        assert.equal(await newcomer.locator('[data-message-id]').count(), 0);
        if (hold === 'read') {
          const peerCall = away[1].calls[0];
          for (const ledger of ['actualNative', 'productExposed']) assert.deepEqual(
            [peerCall[ledger].abort.started, peerCall[ledger].abort.settled, peerCall[ledger].abort.rejected], [1, 1, 0]);
          assert.equal(away[1].liveStreams, 0);
        }
      }
      const newRoomCode = await owner.locator('[data-action=copy-code]').textContent(); assert.notEqual(newRoomCode, oldRoomCode);
      const newIdentity = await Promise.all([owner, newcomer].map((p) => p.evaluate(() => ({ realmId: window.__nativeProduct.realmId, memberId: window.__nativeProduct.memberId, native: window.__nativeProduct.nativeState() }))));
      const newNative = newIdentity.map((s) => ({ pcIndex: s.native.pcs.length - 1,
        channelIndexes: [s.native.channels.length - 2, s.native.channels.length - 1], socketIndex: s.native.sockets.length - 1 }));
      assert.equal(newIdentity[0].realmId, held.observed[ownerIndex].realmId);
      assert.equal(new Set([...held.observed.map((s) => s.memberId), ...newIdentity.map((s) => s.memberId)]).size, 4);
      const newRoomAtMs = Date.now();
      await sample(newcomer, owner, id + '-before-release-health', 4097);
      await text(owner, newcomer, id + '-before-release-reverse');
      const healthBefore = report.samples.at(-1), healthBeforeAtMs = Date.now(); stage = id;
      const beforeRelease = { observed: await snap(), views: await Promise.all([owner, newcomer].map(newRoomView)), host: await hostState(targetPath) };
      assertHeld(beforeRelease.observed[ownerIndex]); assert.equal(beforeRelease.observed[ownerIndex].row, null);
      const releaseAtMs = await owner.evaluate((key) => { const atMs = Date.now(); window.__nativeProduct.releases[key](); return atMs; }, gateKey);
      await owner.waitForFunction(({ transferId, selectedId, hold, cleanup, diagnosticStart }) => {
        const s = window.__nativeProduct, c = s.calls.find((c) => c.transferId === transferId), reads = s.reads.filter((r) => r.selectedId === selectedId);
        const diagnostics = s.diagnostics.slice(diagnosticStart);
        const settled = (op) => op.started === op.settled;
        return (hold === 'read' ? reads.length === 1 && reads.every((r) => settled(r.actualNative) && settled(r.productExposed))
          : c && Object.values(c.actualNative).every(settled) && Object.values(c.productExposed).every(settled))
          && (hold === 'picker' ? diagnostics.some((d) => d.stage === 'receive-accept' && d.name === 'AbortError')
            : hold === 'createWritable' ? c.actualNative.abort?.settled === 1
              : hold === 'write' ? c.productExposed.abort?.settled === 1 : true)
          && (!cleanup || ['receive-cleanup', 'receive-cancel', 'receive-close', 'rtc-dispose'].every((stage) => diagnostics.some((d) => d.stage === stage && d.name === 'SecurityError')));
      }, { transferId, selectedId: selection.selectedId, hold, cleanup, diagnosticStart: diagnosticStarts[ownerIndex] });
      await target.waitForFunction((cleanup) => window.__nativeProduct.liveStreamCount === (cleanup ? 1 : 0), cleanup);
      const settled = { observed: await snap(), views: await Promise.all([owner, newcomer].map(newRoomView)), host: await hostState(targetPath) };
      assert.deepEqual(settled.views, beforeRelease.views);
      for (const views of [beforeRelease.views, settled.views]) for (const [i, view] of views.entries()) {
        const n = newNative[i]; assert.equal(view.native.pcs[n.pcIndex].connectionState, 'connected');
        assert.ok(n.channelIndexes.every((j) => view.native.channels[j].readyState === 'open'));
        assert.equal(view.native.sockets[n.socketIndex].readyState, 1);
        assert.equal(view.realmId, newIdentity[i].realmId); assert.equal(view.memberId, newIdentity[i].memberId);
      }
      const local = settled.observed[0], remote = settled.observed[1], finalOwner = settled.observed[ownerIndex], call = remote.calls[0];
      assert.equal(remote.calls.length, 1); assert.equal(call.sinkId, oldCall.sinkId); assert.equal(call.memberId, oldCall.memberId);
      assert.equal(finalOwner.row, null); assert.equal(finalOwner.realmId, held.observed[ownerIndex].realmId);
      assert.equal(finalOwner.memberId, newIdentity[0].memberId);
      assert.equal(finalOwner.native.sockets[oldNative[ownerIndex].socketIndex].readyState, 3);
      const oldPeer = settled.observed[1 - ownerIndex];
      assert.equal(oldPeer.native.sockets[oldNative[1 - ownerIndex].socketIndex].readyState, 1);
      assert.equal(oldPeer.memberId, held.observed[1 - ownerIndex].memberId); assert.equal(oldPeer.realmId, held.observed[1 - ownerIndex].realmId);
      assert.equal(oldPeer.memberCount, '1/6'); assert.equal(oldPeer.roomCode, oldRoomCode);
      assert.deepEqual(oldPeer.row, beforeRelease.observed[1 - ownerIndex].row);
      const finalOp = operation(finalOwner), exposed = hold === 'read' ? finalOp.productExposed : finalOp.productExposed[hold];
      assert.ok(operation(held.observed[ownerIndex]).gate.heldAtMs <= triggerAtMs && triggerAtMs <= newRoomAtMs
        && newRoomAtMs <= healthBeforeAtMs && healthBeforeAtMs <= releaseAtMs && releaseAtMs <= finalOp.gate.releasedAtMs
        && finalOp.gate.releasedAtMs <= exposed.settledAtMs && exposed.settledAtMs <= finalOwner.observedAtMs);
      const business = (s) => s.frames.filter((f) => ['file-accept', 'file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type));
      for (const [i, s] of settled.observed.entries()) {
        assert.deepEqual(business(s), business(beforeRelease.observed[i])); assert.deepEqual(s.unhandled, []); assert.equal(s.unexpectedDiagnostics, 0);
        assert.equal(s.frames.filter((f) => f.type === 'file-saved').length, 0);
        assert.ok(s.frames.filter((f) => f.direction === 'received').every((f) => f.trusted));
        assert.ok(s.diagnostics.every((d) => Object.keys(d).sort().join(',') === 'atMs,name,stage'));
        const native = oldNative[i]; assert.equal(s.native.pcs[native.pcIndex].connectionState, 'closed');
        assert.ok(native.channelIndexes.every((n) => s.native.channels[n].readyState === 'closed'));
        const events = s.nativeEvents.filter((e) => e.atMs >= triggerAtMs && e.target === 'channel' && native.channelIndexes.includes(e.index) && e.type === 'close');
        assert.ok(events.length > 0); assert.ok(events.every((e) => e.trusted));
        for (const c of s.calls) for (const ledger of ['actualNative', 'productExposed']) for (const [name, op] of Object.entries(c[ledger])) {
          assert.equal(op.started, op.settled); assert.equal(op.rejected, cleanup && ledger === 'productExposed' && name === 'abort' ? 1 : 0);
        }
        for (const r of s.reads) for (const ledger of ['actualNative', 'productExposed']) { assert.equal(r[ledger].started, r[ledger].settled); assert.equal(r[ledger].rejected, 0); }
      }
      if (softNavigation) {
        for (const snapshots of [held.observed, exited, beforeRelease.observed, settled.observed]) assertNavigationIdentity(snapshots, before.observed);
        assert.deepEqual(oldPeer.members, [oldPeer.memberId]); assert.ok(!oldPeer.members.includes(held.observed[ownerIndex].memberId));
        assert.deepEqual(finalOwner.navigation.clicks.map(({ path, trusted }) => ({ path, trusted })), [
          { path: '/about/', trusted: true }, { path: '/transfer/', trusted: true }]);
        assert.equal(finalOwner.actions.filter((a) => a.action === 'exit' && a.atMs >= triggerAtMs && a.atMs <= newRoomAtMs).length, 0);
      }
      const exits = finalOwner.actions.filter((a) => a.action === 'exit' && a.atMs >= triggerAtMs && a.atMs <= newRoomAtMs);
      if (!softNavigation) { assert.equal(exits.length, 1); assert.equal(exits[0].trusted, true); }
      const count = (name) => call.actualNative[name]?.started ?? 0, sent = local.frames.filter((f) => f.direction === 'sent'), receiverSent = remote.frames.filter((f) => f.direction === 'sent');
      for (const key of ['trusted', 'clickStack', 'active', 'sameRow', 'sameHint', 'sameButton', 'textComplete', 'nativeHandle']) assert.equal(call[key], true);
      assert.equal(count('picker'), 1); assert.equal(count('createWritable'), hold === 'picker' ? 0 : 1);
      assert.equal(count('getFile'), 0); assert.equal(count('close'), hold === 'close' ? 1 : 0);
      assert.equal(count('abort'), ['picker', 'close'].includes(hold) || cleanup ? 0 : 1);
      assert.equal(local.reads.length, ['picker', 'createWritable'].includes(hold) ? 0 : 1);
      assert.equal(receiverSent.filter((f) => f.type === 'file-accept').length, ['picker', 'createWritable'].includes(hold) ? 0 : 1);
      if (['picker', 'createWritable', 'read'].includes(hold)) {
        assert.equal(count('write'), 0); assert.equal(sent.filter((f) => ['file-binary', 'file-end'].includes(f.type)).length, 0);
      }
      if (hold === 'write') {
        assert.equal(count('write'), 1); assert.equal(call.actualWrittenBytes, 16361);
        assert.equal(receiverSent.filter((f) => f.type === 'file-ack').length, 0); assert.equal(sent.filter((f) => f.type === 'file-end').length, 0);
        assert.equal(held.observed[ownerIndex].row.progress, 0);
      }
      if (['read', 'write'].includes(hold)) {
        assert.equal(held.observed[ownerIndex].row.progress, 0);
        for (const s of [exited[1 - ownerIndex], beforeRelease.observed[1 - ownerIndex], oldPeer]) assert.equal(s.row.progress, 0);
      }
      if (hold === 'close') {
        assert.deepEqual(settled.host, held.host); assert.equal(call.actualWrittenBytes, 16361);
        assert.deepEqual(sent.filter((f) => f.type === 'file-binary').map((f) => f.payloadBytes), [initial.offer.chunkBytes, 16361 - initial.offer.chunkBytes]);
        assert.deepEqual(receiverSent.filter((f) => f.type === 'file-ack').map((f) => f.writtenBytes), [16361]);
        assert.equal(sent.filter((f) => f.type === 'file-end').length, 1); assert.equal(oldPeer.row.hint.includes('写入已提交'), false);
      }
      assert.equal(remote.liveStreams, cleanup ? 1 : 0);
      if (cleanup) {
        assert.deepEqual([call.productExposed.abort.started, call.productExposed.abort.settled, call.productExposed.abort.rejected], [1, 1, 1]);
        assert.deepEqual(call.injections.map(({ operation, position, name }) => ({ operation, position, name })), [{ operation: 'abort', position: 'before-original-method', name: 'SecurityError' }]);
        assert.deepEqual(remote.diagnostics.map(({ stage, name }) => ({ stage, name })).sort((a, b) => a.stage.localeCompare(b.stage)),
          ['receive-cleanup', 'receive-cancel', 'receive-close', 'rtc-dispose'].sort().map((stage) => ({ stage, name: 'SecurityError' })));
        const actions = finalOwner.actions.filter((a) => a.transferId === transferId && ['cancel-file', 'close-file'].includes(a.action));
        assert.equal(actions.length, 2); assert.ok(actions.every((a) => a.trusted && a.atMs <= triggerAtMs));
      } else {
        assert.deepEqual(local.diagnostics, []);
        assert.deepEqual(remote.diagnostics.map(({ stage, name }) => ({ stage, name })),
          ['picker', 'createWritable'].includes(hold) ? [{ stage: 'receive-accept', name: 'AbortError' }] : []);
      }
      const sourceAfter = await diskHash(initial.sourcePath); assert.deepEqual(sourceAfter, initial.beforeSource);
      await capture(owner, id + '-settled-new-room.png');
      await sample(newcomer, owner, id + '-after-release-health', 4097);
      await text(owner, newcomer, id + '-after-release-reverse');
      const healthAfter = report.samples.at(-1);
      assert.notEqual(healthBefore.transferId, healthAfter.transferId); assert.notEqual(healthBefore.selection.selectedId, healthAfter.selection.selectedId);
      for (const h of [healthBefore, healthAfter]) {
        assert.notEqual(h.transferId, transferId); assert.equal(h.call.gate, undefined); assert.equal(h.call.injections, undefined);
        assert.equal(h.sourceMemberId, newIdentity[1].memberId); assert.equal(h.receiverMemberId, newIdentity[0].memberId);
        if (ownerIndex === 1) assert.notEqual(h.call.sinkId, call.sinkId);
      }
      let afterHealth;
      if (softNavigation) {
        afterHealth = await snap(); assertNavigationIdentity(afterHealth, before.observed);
        assert.deepEqual(afterHealth[1 - ownerIndex].row, oldPeer.row);
        assert.equal(afterHealth[1 - ownerIndex].notice, oldPeer.notice);
        for (const [i, s] of afterHealth.entries()) assert.deepEqual(business(s), business(settled.observed[i]));
        assert.equal(afterHealth[ownerIndex].row, null);
      }
      results.push({ hold, cleanup, transferId, sourceId, receiverId, selectedId: selection.selectedId, sinkId: call.sinkId,
        ownerIndex, oldNative, newNative, oldRoomCode, newRoomCode, newIdentity, sourcePath: initial.sourcePath, targetPath,
        sourceBefore: initial.beforeSource, sourceAfter, before, preflight, held, cancelled, closed, triggerAtMs, exited,
        ...(softNavigation ? { navigation, away, returned, joined, newcomerJoined, afterHealth } : {}),
        newRoomAtMs, healthBeforeAtMs, beforeRelease, releaseAtMs, settled,
        healthBefore: { transferId: healthBefore.transferId, selectedId: healthBefore.selection.selectedId, sinkId: healthBefore.call.sinkId },
        healthAfter: { transferId: healthAfter.transferId, selectedId: healthAfter.selection.selectedId, sinkId: healthAfter.call.sinkId } });
      report.checks.push(id); console.log('PASS FILE PRODUCT NATIVE: ' + id);
    }
    assert.equal(results.length, softNavigation ? 5 : 6); assert.equal(report.samples.length, softNavigation ? 10 : 12); assert.equal(report.texts.length, softNavigation ? 20 : 24);
  }
  async function rootBidirectionalBarrier(owner, peer, newcomer) {
    const id = 'root-bidirectional', pair = [owner, peer], all = [owner, peer, newcomer], identities = [];
    stage = id; report.expectedFinallySinks = [];
    const hostState = async (file) => {
      try { return { exists: true, ...await diskHash(file) }; }
      catch (error) { if (error.code === 'ENOENT') return { exists: false }; throw error; }
    };
    const hosts = () => Promise.all(identities.map(async (item) => ({ transferId: item.transferId,
      source: await diskHash(item.sourcePath), target: await hostState(item.targetPath) })));
    await Promise.all(all.map((page) => page.evaluate(() => {
      const s = window.__nativeProduct;
      window.__rootBarrierRefs = { observer: s, root: document.querySelector('#transfer-app'),
        pcs: [...s.pcs], channels: [...s.channels], sockets: [...s.sockets], diagnosticStart: s.diagnostics.length };
    })));
    const snapshot = (page, pageIndex) => page.evaluate(({ ids, selectedIds }) => {
      const s = window.__nativeProduct, refs = window.__rootBarrierRefs;
      return { atMs: Date.now(), realmId: s.realmId, memberId: s.memberId, members: s.members,
        sameObserver: refs.observer === s, sameRoot: refs.root === document.querySelector('#transfer-app'),
        sameOldPcs: refs.pcs.every((pc, i) => pc === s.pcs[i]), sameOldChannels: refs.channels.every((dc, i) => dc === s.channels[i]),
        sameOldSockets: refs.sockets.every((socket, i) => socket === s.sockets[i]), native: s.nativeState(), nativeEvents: s.nativeEvents,
        screen: document.querySelector('#transfer-app')?.dataset.screen, roomCode: document.querySelector('[data-action=copy-code]')?.textContent,
        memberCount: document.querySelector('[data-member-count]')?.textContent, notice: document.querySelector('[data-compose-notice]')?.textContent,
        messageIds: [...document.querySelectorAll('[data-message-id]')].map((n) => n.dataset.messageId),
        rows: [...document.querySelectorAll('[data-message-id][data-file-phase]')].map((n) => ({ id: n.dataset.messageId,
          transferId: n.dataset.transferId, direction: n.dataset.direction, phase: n.dataset.filePhase,
          hint: n.querySelector('[data-file-hint]')?.textContent, progress: n.querySelector('progress')?.value })),
        calls: s.calls.filter((c) => ids.includes(c.transferId)), reads: s.reads.filter((r) => selectedIds.includes(r.selectedId)),
        frames: s.frames.filter((f) => ids.includes(f.transferId)), diagnostics: s.diagnostics.slice(refs.diagnosticStart),
        actions: s.actions, heldKeys: Object.keys(s.releases), liveStreams: s.liveStreamCount,
        allCalls: s.calls, allReads: s.reads, unhandled: s.unhandled, unexpectedDiagnostics: s.unexpectedDiagnostics, beforeUnload: s.beforeUnload };
    }, { ids: identities.map((item) => item.transferId), selectedIds: identities.filter((item) => item.sourceIndex === pageIndex).map((item) => item.selection.selectedId) });
    const snap = () => Promise.all(all.map(snapshot));
    const before = await snap(), oldRoomCode = before[0].roomCode;
    const nativeIndexes = (s) => ({ pcIndex: s.native.pcs.length - 1,
      channelIndexes: [s.native.channels.length - 2, s.native.channels.length - 1], socketIndex: s.native.sockets.length - 1 });
    const oldNative = before.slice(0, 2).map(nativeIndexes);
    for (const [i, s] of before.slice(0, 2).entries()) {
      assert.equal(s.memberCount, '2/6'); assert.equal(s.native.pcs[oldNative[i].pcIndex].connectionState, 'connected');
      assert.ok(oldNative[i].channelIndexes.every((n) => s.native.channels[n].readyState === 'open'));
      assert.equal(s.native.sockets[oldNative[i].socketIndex].readyState, 1);
    }
    async function accept(source, target, sourceIndex, suffix, faults) {
      const item = { ...await offerFile(source, target, `${id}-${suffix}`, 16361), sourceIndex };
      item.targetPath = path.join(root, `${id}-${suffix}-target.bin`); identities.push(item);
      if (faults) await target.evaluate(({ transferId, faults }) => { window.__nativeProduct.faults[transferId] = faults; }, { transferId: item.transferId, faults });
      else await source.evaluate((selectedId) => { window.__nativeProduct.readHolds[selectedId] = true; }, item.selection.selectedId);
      item.preflight = await prepareReceive(target, row(target, item.receiverId));
      await capture(target, `${id}-${suffix}-before-receive.png`);
      await row(target, item.receiverId).getByRole('button', { name: '接收文件', exact: true }).click();
      await dialog('save', item.targetPath, `${id}-${suffix}-picker.png`);
      return item;
    }
    const heldIdentity = await accept(owner, peer, 0, 'held-read');
    const gateKey = `read:${heldIdentity.selection.selectedId}`;
    await owner.waitForFunction((key) => Boolean(window.__nativeProduct.releases[key]), gateKey);
    const held = await snap();
    const assertHeld = (s) => {
      assert.equal(s.reads.length, 1); const r = s.reads[0];
      assert.equal(r.selectedId, heldIdentity.selection.selectedId);
      assert.deepEqual([r.actualNative.started, r.actualNative.settled, r.actualNative.rejected,
        r.productExposed.started, r.productExposed.settled, r.productExposed.rejected], [1, 1, 0, 1, 0, 0]);
      assert.equal(r.gate.position, 'after-native-settled-before-product-settled'); assert.equal(r.gate.releasedAtMs, undefined);
      assert.ok(s.heldKeys.includes(gateKey)); assert.equal(s.diagnostics.filter((d) => d.stage === 'rtc-dispose').length, 0);
    };
    assertHeld(held[0]);
    const failedIdentity = await accept(peer, owner, 1, 'failed-incoming', { write: 'QuotaExceededError', abort: 'SecurityError' });
    await owner.waitForFunction((id) => {
      const s = window.__nativeProduct, c = s.calls.find((c) => c.transferId === id);
      return c?.productExposed.write?.rejected === 1 && c.productExposed.abort?.rejected === 1
        && Object.values(c.productExposed).every((op) => op.started === op.settled)
        && ['file-cleanup', 'receive-cleanup'].every((stage) => s.diagnostics.some((d) => d.stage === stage && d.name === 'SecurityError'));
    }, failedIdentity.transferId);
    const failureObservedAtMs = await owner.evaluate(() => Date.now()), failed = await snap(); assertHeld(failed[0]);
    const failedCall = failed[0].calls.find((c) => c.transferId === failedIdentity.transferId);
    const heldCall = failed[1].calls.find((c) => c.transferId === heldIdentity.transferId);
    report.expectedFinallySinks.push({ memberId: failedCall.memberId, transferId: failedCall.transferId, sinkId: failedCall.sinkId });
    assert.equal(failedCall.memberId, before[0].memberId); assert.equal(heldCall.memberId, before[1].memberId);
    for (const name of ['write', 'abort']) {
      assert.equal(failedCall.actualNative[name].started, 0);
      const op = failedCall.productExposed[name]; assert.deepEqual([op.started, op.settled, op.rejected], [1, 1, 1]);
    }
    assert.deepEqual(failedCall.injections.map(({ operation, position, name }) => ({ operation, position, name })), [
      { operation: 'write', position: 'before-original-method', name: 'QuotaExceededError' },
      { operation: 'abort', position: 'before-original-method', name: 'SecurityError' }]);
    assert.equal(failedCall.actualWrittenBytes ?? 0, 0); assert.equal(failed[0].liveStreams, 1);
    const exitAtMs = await owner.evaluate(() => Date.now());
    await owner.getByRole('button', { name: '退出房间', exact: true }).click();
    await owner.waitForSelector('#transfer-app[data-screen=lobby]');
    await peer.waitForFunction(({ pcIndex, channelIndexes, socketIndex }) => {
      const s = window.__nativeProduct;
      return document.querySelector('[data-member-count]')?.textContent === '1/6' && s.members.length === 1 && s.members[0] === s.memberId
        && s.pcs[pcIndex].connectionState === 'closed' && channelIndexes.every((i) => s.channels[i].readyState === 'closed')
        && s.sockets[socketIndex].readyState === WebSocket.OPEN && s.liveStreamCount === 0;
    }, oldNative[1]);
    await owner.waitForFunction(({ pcIndex, channelIndexes, socketIndex }) => {
      const s = window.__nativeProduct; return s.pcs[pcIndex].connectionState === 'closed'
        && channelIndexes.every((i) => s.channels[i].readyState === 'closed') && s.sockets[socketIndex].readyState === WebSocket.CLOSED;
    }, oldNative[0]);
    const exited = await snap(); assertHeld(exited[0]); assert.deepEqual(exited[0].rows, []);
    assert.deepEqual(exited[0].messageIds, []); assert.equal(exited[0].notice, undefined);
    await joinRoom(owner, newcomer);
    const joined = await snap(), newRoomCode = joined[0].roomCode, newNative = [joined[0], joined[2]].map(nativeIndexes);
    assertHeld(joined[0]); assert.notEqual(newRoomCode, oldRoomCode);
    assert.equal(new Set([before[0].memberId, before[1].memberId, joined[0].memberId, joined[2].memberId]).size, 4);
    for (const s of [joined[0], joined[2]]) { assert.deepEqual(s.rows, []); assert.deepEqual(s.messageIds, []); assert.equal(s.notice, ''); }
    await sample(owner, newcomer, `${id}-before-release-health`, 4097);
    await text(newcomer, owner, `${id}-before-release-reverse`);
    const healthBefore = report.samples.at(-1), beforeRelease = await snap(), hostBeforeRelease = await hosts(); stage = id;
    assertHeld(beforeRelease[0]);
    await capture(owner, `${id}-before-release-new-room.png`);
    const releaseAtMs = await owner.evaluate((key) => { const atMs = Date.now(); window.__nativeProduct.releases[key](); return atMs; }, gateKey);
    await owner.waitForFunction((selectedId) => {
      const s = window.__nativeProduct, r = s.reads.find((r) => r.selectedId === selectedId);
      return r?.productExposed.settled === 1 && s.calls.every((c) => ['actualNative', 'productExposed'].every((ledger) =>
        Object.values(c[ledger]).every((op) => op.started === op.settled)))
        && s.diagnostics.filter((d) => d.stage === 'rtc-dispose' && d.name === 'SecurityError').length === 1;
    }, heldIdentity.selection.selectedId);
    const settled = await snap(), rootEvent = settled[0].diagnostics.find((d) => d.stage === 'rtc-dispose');
    const read = settled[0].reads[0];
    assert.ok(exitAtMs <= releaseAtMs && releaseAtMs <= read.gate.releasedAtMs
      && read.gate.releasedAtMs <= read.productExposed.settledAtMs && read.productExposed.settledAtMs <= rootEvent.atMs);
    assert.equal(settled[0].heldKeys.includes(gateKey), false);
    for (const i of [0, 2]) { assert.deepEqual(settled[i].rows, beforeRelease[i].rows); assert.equal(settled[i].notice, beforeRelease[i].notice); }
    await sample(newcomer, owner, `${id}-after-release-health`, 4097);
    await text(owner, newcomer, `${id}-after-release-reverse`);
    const healthAfter = report.samples.at(-1), final = await snap(), hostFinal = await hosts(); stage = id;
    assert.deepEqual(hostFinal, hostBeforeRelease);
    const business = (s) => s.frames.filter((f) => ['file-accept', 'file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type));
    const diagnostics = (s) => s.diagnostics.map(({ stage, name }) => ({ stage, name })).sort((a, b) => a.stage.localeCompare(b.stage));
    const expectedDiagnostics = ['file-cleanup', 'receive-cleanup', 'rtc-dispose'].map((stage) => ({ stage, name: 'SecurityError' }));
    expectedDiagnostics.push({ stage: 'receive-write', name: 'AggregateError' }); expectedDiagnostics.sort((a, b) => a.stage.localeCompare(b.stage));
    assert.deepEqual(diagnostics(final[0]), expectedDiagnostics); assert.deepEqual(diagnostics(final[1]), []); assert.deepEqual(diagnostics(final[2]), []);
    assert.equal(final[0].diagnostics.filter((d) => d.stage === 'dispatch-dispose').length, 0);
    for (const [i, s] of final.entries()) {
      for (const key of ['sameObserver', 'sameRoot', 'sameOldPcs', 'sameOldChannels', 'sameOldSockets']) assert.equal(s[key], true, key);
      assert.equal(s.realmId, before[i].realmId); assert.deepEqual(s.beforeUnload, []); assert.deepEqual(s.unhandled, []); assert.equal(s.unexpectedDiagnostics, 0);
      assert.deepEqual(s.heldKeys, []);
      assert.ok(s.diagnostics.every((d) => Object.keys(d).sort().join(',') === 'atMs,name,stage'));
      for (const c of s.allCalls) for (const ledger of ['actualNative', 'productExposed']) for (const [name, op] of Object.entries(c[ledger])) {
        assert.equal(op.started, op.settled); assert.equal(op.rejected, i === 0 && c.transferId === failedIdentity.transferId
          && ledger === 'productExposed' && ['write', 'abort'].includes(name) ? 1 : 0);
      }
      for (const r of s.allReads) for (const ledger of ['actualNative', 'productExposed']) {
        assert.equal(r[ledger].started, r[ledger].settled); assert.equal(r[ledger].rejected, 0);
      }
      assert.equal(s.liveStreams, i === 0 ? 1 : 0);
      assert.equal(s.frames.filter((f) => f.atMs >= failureObservedAtMs && ['file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type)).length, 0);
      assert.ok(s.frames.filter((f) => f.direction === 'received').every((f) => f.trusted));
      if (i < 2) for (const state of [exited, joined, beforeRelease, settled, final]) {
        assert.deepEqual(business(state[i]), business(exited[i]));
        assert.equal(state[i].native.pcs[oldNative[i].pcIndex].connectionState, 'closed');
        assert.ok(oldNative[i].channelIndexes.every((n) => state[i].native.channels[n].readyState === 'closed'));
        assert.equal(state[i].native.sockets[oldNative[i].socketIndex].readyState, i === 0 ? 3 : 1);
      }
    }
    for (const state of [exited, joined, beforeRelease, settled, final]) {
      const b = state[1]; assert.equal(b.memberId, before[1].memberId); assert.deepEqual(b.members, [b.memberId]);
      assert.equal(b.roomCode, oldRoomCode); assert.equal(b.memberCount, '1/6');
      assert.deepEqual(b.rows, exited[1].rows); assert.equal(b.notice, exited[1].notice);
    }
    for (const [state, i] of [[beforeRelease, 0], [beforeRelease, 2], [settled, 0], [settled, 2], [final, 0], [final, 2]]) {
      const s = state[i], n = newNative[i === 0 ? 0 : 1];
      assert.equal(s.native.pcs[n.pcIndex].connectionState, 'connected'); assert.ok(n.channelIndexes.every((j) => s.native.channels[j].readyState === 'open'));
      assert.equal(s.native.sockets[n.socketIndex].readyState, 1); assert.equal(s.memberId, joined[i].memberId);
      for (const old of identities) { assert.ok(!s.messageIds.includes(old.sourceId) && !s.messageIds.includes(old.receiverId));
        assert.ok(s.rows.every((r) => r.transferId !== old.transferId)); }
    }
    const peerCall = final[1].calls.find((c) => c.transferId === heldIdentity.transferId);
    for (const ledger of ['actualNative', 'productExposed']) assert.deepEqual(
      [peerCall[ledger].abort.started, peerCall[ledger].abort.settled, peerCall[ledger].abort.rejected], [1, 1, 0]);
    for (const c of [peerCall, failedCall]) for (const name of ['close', 'getFile']) assert.equal(c.actualNative[name]?.started ?? 0, 0);
    assert.equal(peerCall.actualNative.write?.started ?? 0, 0); assert.equal(final[0].reads.length, 1);
    const exits = final[0].actions.filter((a) => a.action === 'exit'); assert.equal(exits.length, 1); assert.equal(exits[0].trusted, true);
    assert.ok(exitAtMs <= exits[0].atMs && exits[0].atMs <= releaseAtMs);
    for (const h of [healthBefore, healthAfter]) {
      assert.ok(identities.every((old) => old.transferId !== h.transferId && old.sourceId !== h.sourceId && old.receiverId !== h.receiverId));
      assert.equal(h.call.gate, undefined); assert.equal(h.call.injections, undefined);
    }
    assert.equal(healthBefore.sourceMemberId, joined[0].memberId); assert.equal(healthBefore.receiverMemberId, joined[2].memberId);
    assert.equal(healthAfter.sourceMemberId, joined[2].memberId); assert.equal(healthAfter.receiverMemberId, joined[0].memberId);
    assert.notEqual(healthBefore.transferId, healthAfter.transferId);
    for (const [i, item] of identities.entries()) assert.deepEqual(hostFinal[i].source, item.beforeSource);
    await capture(owner, `${id}-settled-new-room.png`); await capture(peer, `${id}-old-peer-terminal.png`);
    report.rootBarriers = [{ kind: 'bidirectional', identities, oldNative, newNative, oldRoomCode, newRoomCode, before, held, failed,
      failureObservedAtMs, exitAtMs, exited, joined, beforeRelease, hostBeforeRelease, releaseAtMs, rootEvent, settled, final, hostFinal,
      healthBefore: { transferId: healthBefore.transferId, selectedId: healthBefore.selection.selectedId, sinkId: healthBefore.call.sinkId },
      healthAfter: { transferId: healthAfter.transferId, selectedId: healthAfter.selection.selectedId, sinkId: healthAfter.call.sinkId },
      cleanupCausality: { privateCleanupPromiseDirectlyObserved: false,
        basis: 'Failed incoming native/product work and cleanup diagnostics settled before exit. Only exact outgoing product read remains held. file-session retire waits captured started then sink abort; its dispose allSettled includes both directions/history. RTC dispose allSettled includes current/retired/history. Final old native/product work all settled, B native abort once, then one RTC SecurityError after read settlement. Private Promise timing is not directly sampled.' },
      dispatchObservation: { failureDiagnostics: 0, successSettlementDirectlyObserved: false,
        responsibility: 'A outgoing original File read belongs to dispatch. RTC root error is independently timed after exact read release; no dispatch success timestamp inferred from absent errors.' } }];
    assert.equal(report.samples.length, 2); assert.equal(report.texts.length, 4);
    report.checks.push(id); console.log('PASS FILE PRODUCT NATIVE: ' + id);
  }
  async function rootRetiredIncomingBarrier(owner, peer, historyPeer, newcomer) {
    const id = 'root-retired-incoming', all = [owner, peer, historyPeer, newcomer], identities = [];
    stage = id; report.expectedFinallySinks = [];
    report.beforeNativeGateScope = 'Only this scenario enables an exact creation member/transfer/sink/abort gate before Reflect.apply. Factory exposure remains a separate after-native gate. Late openFileSave/accept cancellation is AbortError by production control flow, not a createWritable rejection or directly sampled private Promise.';
    const hostState = async (file) => {
      try { return { exists: true, ...await diskHash(file) }; }
      catch (error) { if (error.code === 'ENOENT') return { exists: false }; throw error; }
    };
    const hosts = () => Promise.all(identities.map(async (item) => ({ transferId: item.transferId,
      source: await diskHash(item.sourcePath), target: await hostState(item.targetPath) })));
    await Promise.all(all.map((page) => page.evaluate(() => {
      const s = window.__nativeProduct;
      window.__rootBarrierRefs = { observer: s, root: document.querySelector('#transfer-app'),
        pcs: [...s.pcs], channels: [...s.channels], sockets: [...s.sockets], diagnosticStart: s.diagnostics.length };
    })));
    const snapshot = (page, pageIndex) => page.evaluate(({ ids, selectedIds }) => {
      const s = window.__nativeProduct, refs = window.__rootBarrierRefs;
      return { atMs: Date.now(), realmId: s.realmId, memberId: s.memberId, members: s.members,
        sameObserver: refs.observer === s, sameRoot: refs.root === document.querySelector('#transfer-app'),
        sameOldPcs: refs.pcs.every((pc, i) => pc === s.pcs[i]), sameOldChannels: refs.channels.every((dc, i) => dc === s.channels[i]),
        sameOldSockets: refs.sockets.every((socket, i) => socket === s.sockets[i]), native: s.nativeState(), nativeEvents: s.nativeEvents,
        screen: document.querySelector('#transfer-app')?.dataset.screen, roomCode: document.querySelector('[data-action=copy-code]')?.textContent,
        memberCount: document.querySelector('[data-member-count]')?.textContent, notice: document.querySelector('[data-compose-notice]')?.textContent,
        messageIds: [...document.querySelectorAll('[data-message-id]')].map((n) => n.dataset.messageId),
        rows: [...document.querySelectorAll('[data-message-id][data-file-phase]')].map((n) => ({ id: n.dataset.messageId,
          transferId: n.dataset.transferId, direction: n.dataset.direction, phase: n.dataset.filePhase,
          hint: n.querySelector('[data-file-hint]')?.textContent, progress: n.querySelector('progress')?.value })),
        selected: s.selected, allFrames: s.frames, liveStreamIdentities: s.liveStreamIdentities,
        calls: s.calls.filter((c) => ids.includes(c.transferId)), reads: s.reads.filter((r) => selectedIds.includes(r.selectedId)),
        frames: s.frames.filter((f) => ids.includes(f.transferId)), diagnostics: s.diagnostics.slice(refs.diagnosticStart),
        actions: s.actions, heldKeys: Object.keys(s.releases), liveStreams: s.liveStreamCount,
        allCalls: s.calls, allReads: s.reads, unhandled: s.unhandled, unexpectedDiagnostics: s.unexpectedDiagnostics, beforeUnload: s.beforeUnload };
    }, { ids: identities.map((item) => item.transferId), selectedIds: identities.filter((item) => item.sourceIndex === pageIndex).map((item) => item.selection.selectedId) });
    const snap = () => Promise.all(all.map(snapshot));
    const before = await snap(), oldRoomCode = before[0].roomCode;
    const nativeIndexes = (s) => ({ pcIndex: s.native.pcs.length - 1,
      channelIndexes: [s.native.channels.length - 2, s.native.channels.length - 1], socketIndex: s.native.sockets.length - 1 });
    const oldNativeB = before.slice(0, 2).map(nativeIndexes);
    const identity = (c) => ({ memberId: c.memberId, transferId: c.transferId, sinkId: c.sinkId });
    const counts = (op) => op ? [op.started, op.settled, op.rejected] : [0, 0, 0];
    const getCall = (s, item) => s.calls.find((c) => c.transferId === item.transferId);
    const assertNoSource = (s) => {
      assert.deepEqual(s.selected, []); assert.deepEqual(s.allReads, []);
      assert.equal(s.rows.filter((r) => r.direction === 'send').length, 0);
      assert.equal(s.allFrames.filter((f) => f.direction === 'sent' && ['file-offer', 'file-binary', 'file-end'].includes(f.type)).length, 0);
    };
    const assertFactoryHeld = (s) => {
      const c = getCall(s, heldIdentity);
      assert.deepEqual(counts(c.actualNative.createWritable), [1, 1, 0]);
      assert.deepEqual(counts(c.productExposed.createWritable), [1, 0, 0]);
      assert.equal(c.gate.position, 'after-native-settled-before-product-settled'); assert.equal(c.gate.releasedAtMs, undefined);
      assert.ok(s.heldKeys.includes(heldIdentity.transferId));
      assert.equal(s.diagnostics.filter((d) => d.stage === 'rtc-dispose').length, 0); assertNoSource(s);
    };
    const assertClosed = (s, n, socketClosed) => {
      assert.equal(s.native.pcs[n.pcIndex].connectionState, 'closed');
      assert.ok(n.channelIndexes.every((i) => s.native.channels[i].readyState === 'closed'));
      assert.equal(s.native.sockets[n.socketIndex].readyState, socketClosed ? 3 : 1);
    };
    async function accept(source, sourceIndex, suffix, faults) {
      const item = { ...await offerFile(source, owner, `${id}-${suffix}`, 16361), sourceIndex };
      item.targetPath = path.join(root, `${id}-${suffix}-target.bin`); identities.push(item);
      const approved = await owner.evaluate(({ transferId, faults }) => {
        const s = window.__nativeProduct; s.faults[transferId] = faults;
        return { memberId: s.memberId, transferId, sinkId: s.calls.length + 1 };
      }, { transferId: item.transferId, faults });
      if (faults.abort) report.expectedFinallySinks.push(approved);
      item.preflight = await prepareReceive(owner, row(owner, item.receiverId));
      await capture(owner, `${id}-${suffix}-before-receive.png`);
      await row(owner, item.receiverId).getByRole('button', { name: '接收文件', exact: true }).click();
      await dialog('save', item.targetPath, `${id}-${suffix}-picker.png`);
      return item;
    }
    const heldIdentity = await accept(peer, 1, 'held-factory', { hold: 'createWritable' });
    await owner.waitForFunction((key) => Boolean(window.__nativeProduct.releases[key]), heldIdentity.transferId);
    const held = await snap(); assertFactoryHeld(held[0]);
    const heldCall = getCall(held[0], heldIdentity), heldSink = identity(heldCall);
    const abortKey = `before-native:${heldSink.memberId}:${heldSink.transferId}:${heldSink.sinkId}:abort`;
    await owner.evaluate((sink) => { window.__nativeProduct.beforeNativeAbort = sink; }, heldSink);
    const peerExitAtMs = await owner.evaluate(() => Date.now());
    await peer.getByRole('button', { name: '退出房间', exact: true }).click();
    await peer.waitForSelector('#transfer-app[data-screen=lobby]');
    const waitSole = () => owner.waitForFunction(() => {
      const s = window.__nativeProduct; return document.querySelector('[data-member-count]')?.textContent === '1/6'
        && s.members.length === 1 && s.members[0] === s.memberId && s.pcs.every((pc) => pc.connectionState === 'closed')
        && s.channels.every((dc) => dc.readyState === 'closed');
    });
    const waitExit = (page) => page.waitForFunction(() => {
      const s = window.__nativeProduct; return s.pcs.every((pc) => pc.connectionState === 'closed')
        && s.channels.every((dc) => dc.readyState === 'closed') && s.sockets.every((socket) => socket.readyState === WebSocket.CLOSED);
    });
    await waitSole(); await waitExit(peer);
    const retirement = await snap(); assertFactoryHeld(retirement[0]);
    assertClosed(retirement[0], oldNativeB[0], false); assertClosed(retirement[1], oldNativeB[1], true);
    assert.deepEqual(retirement[1].rows, []); assert.equal(retirement[1].notice, undefined);
    await historyPeer.getByLabel('房间码', { exact: true }).fill(oldRoomCode);
    await historyPeer.getByRole('button', { name: '加入', exact: true }).click();
    await Promise.all([owner, historyPeer].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
    const historyJoined = await snap(), oldNativeC = [historyJoined[0], historyJoined[2]].map(nativeIndexes);
    assertFactoryHeld(historyJoined[0]);
    const failedIdentity = await accept(historyPeer, 2, 'failed-history', { write: 'QuotaExceededError', abort: 'SecurityError' });
    await owner.waitForFunction((id) => {
      const s = window.__nativeProduct, c = s.calls.find((c) => c.transferId === id);
      return c?.productExposed.write?.rejected === 1 && c.productExposed.abort?.rejected === 1
        && ['actualNative', 'productExposed'].every((ledger) => Object.values(c[ledger]).every((op) => op.started === op.settled))
        && ['file-cleanup', 'receive-cleanup'].every((stage) => s.diagnostics.some((d) => d.stage === stage && d.name === 'SecurityError'))
        && s.diagnostics.some((d) => d.stage === 'receive-write' && d.name === 'AggregateError');
    }, failedIdentity.transferId);
    const failureObservedAtMs = await owner.evaluate(() => Date.now()), failed = await snap(); assertFactoryHeld(failed[0]);
    const failedCall = getCall(failed[0], failedIdentity);
    assert.deepEqual(identity(failedCall), report.expectedFinallySinks[0]);
    assert.equal(heldCall.memberId, before[0].memberId); assert.equal(failedCall.memberId, before[0].memberId);
    assert.notEqual(heldCall.sinkId, failedCall.sinkId);
    for (const c of [heldCall, failedCall]) {
      for (const key of ['trusted', 'clickStack', 'active', 'sameRow', 'sameHint', 'sameButton', 'textComplete', 'nativeHandle', 'nativeStream']) assert.equal(c[key], true, key);
      assert.equal(c.hint.visible, true); assert.equal(c.button.visible, true); assert.equal(c.phase, 'offered'); assert.equal(c.keepExistingData, false);
    }
    for (const name of ['write', 'abort']) {
      assert.deepEqual(counts(failedCall.actualNative[name]), [0, 0, 0]);
      assert.deepEqual(counts(failedCall.productExposed[name]), [1, 1, 1]);
    }
    assert.deepEqual(failedCall.injections.map(({ operation, position, name }) => ({ operation, position, name })), [
      { operation: 'write', position: 'before-original-method', name: 'QuotaExceededError' },
      { operation: 'abort', position: 'before-original-method', name: 'SecurityError' }]);
    await text(historyPeer, owner, `${id}-history-confirmation`); await text(owner, historyPeer, `${id}-history-confirmation-reverse`);
    const history = await snap(), historyExitAtMs = await owner.evaluate(() => Date.now());
    await historyPeer.getByRole('button', { name: '退出房间', exact: true }).click();
    await historyPeer.waitForSelector('#transfer-app[data-screen=lobby]'); await waitSole(); await waitExit(historyPeer);
    const taskBoundaryAtMs = await owner.evaluate(() => new Promise((resolve) => {
      const channel = new MessageChannel(); channel.port1.onmessage = () => {
        channel.port1.close(); channel.port2.close(); resolve(Date.now());
      }; channel.port2.postMessage(null);
    }));
    const afterHistoryTask = await snap(); assertFactoryHeld(afterHistoryTask[0]);
    assert.ok(historyExitAtMs <= taskBoundaryAtMs && taskBoundaryAtMs <= afterHistoryTask[0].atMs);
    assertClosed(afterHistoryTask[0], oldNativeC[0], false); assertClosed(afterHistoryTask[2], oldNativeC[1], true);
    const exitAtMs = await owner.evaluate(() => Date.now());
    await owner.getByRole('button', { name: '退出房间', exact: true }).click();
    await owner.waitForSelector('#transfer-app[data-screen=lobby]'); await waitExit(owner);
    const exited = await snap(); assertFactoryHeld(exited[0]);
    assert.deepEqual(exited[0].rows, []); assert.deepEqual(exited[0].messageIds, []); assert.equal(exited[0].notice, undefined);
    await joinRoom(owner, newcomer);
    const joined = await snap(), newRoomCode = joined[0].roomCode, newNative = [joined[0], joined[3]].map(nativeIndexes);
    assertFactoryHeld(joined[0]); assert.notEqual(newRoomCode, oldRoomCode);
    assert.equal(new Set([before[0].memberId, before[1].memberId, historyJoined[2].memberId, joined[0].memberId, joined[3].memberId]).size, 5);
    for (const s of [joined[0], joined[3]]) { assert.deepEqual(s.rows, []); assert.deepEqual(s.messageIds, []); assert.equal(s.notice, ''); }
    await sample(newcomer, owner, `${id}-before-release-health`, 4097);
    await text(owner, newcomer, `${id}-before-release-reverse`);
    const healthBefore = report.samples.at(-1), beforeRelease = await snap(), hostBeforeRelease = await hosts(); stage = id;
    assertFactoryHeld(beforeRelease[0]); await capture(owner, `${id}-before-release-new-room.png`);
    const factoryReleaseAtMs = await owner.evaluate((key) => { const atMs = Date.now(); window.__nativeProduct.releases[key](); return atMs; }, heldIdentity.transferId);
    await owner.waitForFunction((key) => Boolean(window.__nativeProduct.releases[key]), abortKey);
    const abortEntered = await snap();
    const assertAbortHeld = (s) => {
      const c = getCall(s, heldIdentity); assert.deepEqual(counts(c.productExposed.createWritable), [1, 1, 0]);
      assert.deepEqual(counts(c.productExposed.abort), [1, 0, 0]); assert.deepEqual(counts(c.actualNative.abort), [0, 0, 0]);
      assert.equal(c.beforeNativeGate.key, abortKey); assert.equal(c.beforeNativeGate.position, 'before-original-method');
      assert.deepEqual(identity(c.beforeNativeGate), heldSink); assert.equal(c.beforeNativeGate.releasedAtMs, undefined);
      assert.ok(s.heldKeys.includes(abortKey)); assert.ok(s.liveStreamIdentities.some((c) => c.sinkId === heldSink.sinkId && c.transferId === heldSink.transferId && c.memberId === heldSink.memberId));
      assert.equal(s.diagnostics.filter((d) => d.stage === 'rtc-dispose').length, 0); assertNoSource(s);
    };
    assertAbortHeld(abortEntered[0]);
    await text(newcomer, owner, `${id}-before-native-abort`); await text(owner, newcomer, `${id}-before-native-abort-reverse`);
    const abortHeld = await snap(), hostBeforeAbort = await hosts(); assertAbortHeld(abortHeld[0]);
    await capture(owner, `${id}-before-native-abort-new-room.png`);
    const abortReleaseAtMs = await owner.evaluate((key) => { const atMs = Date.now(); window.__nativeProduct.releases[key](); return atMs; }, abortKey);
    await owner.waitForFunction((id) => {
      const s = window.__nativeProduct, c = s.calls.find((c) => c.transferId === id);
      return c?.actualNative.abort?.settled === 1 && c.productExposed.abort?.settled === 1
        && s.calls.every((c) => ['actualNative', 'productExposed'].every((ledger) => Object.values(c[ledger]).every((op) => op.started === op.settled)))
        && s.diagnostics.filter((d) => d.stage === 'rtc-dispose' && d.name === 'SecurityError').length === 1;
    }, heldIdentity.transferId);
    const settled = await snap(), rootEvent = settled[0].diagnostics.find((d) => d.stage === 'rtc-dispose'), settledCall = getCall(settled[0], heldIdentity);
    assert.ok(exitAtMs <= factoryReleaseAtMs && factoryReleaseAtMs <= settledCall.gate.releasedAtMs
      && settledCall.gate.releasedAtMs <= settledCall.productExposed.createWritable.settledAtMs
      && settledCall.productExposed.createWritable.settledAtMs <= settledCall.beforeNativeGate.heldAtMs
      && settledCall.beforeNativeGate.heldAtMs <= abortReleaseAtMs && abortReleaseAtMs <= settledCall.beforeNativeGate.releasedAtMs
      && settledCall.beforeNativeGate.releasedAtMs <= settledCall.actualNative.abort.startedAtMs
      && settledCall.actualNative.abort.settledAtMs <= rootEvent.atMs && settledCall.productExposed.abort.settledAtMs <= rootEvent.atMs);
    for (const i of [0, 3]) { assert.deepEqual(settled[i].rows, abortHeld[i].rows); assert.equal(settled[i].notice, abortHeld[i].notice); }
    await sample(newcomer, owner, `${id}-after-release-health`, 4097);
    await text(owner, newcomer, `${id}-after-release-reverse`);
    const healthAfter = report.samples.at(-1), final = await snap(), hostFinal = await hosts(); stage = id;
    assert.deepEqual(hostFinal, hostBeforeRelease); assert.deepEqual(hostFinal, hostBeforeAbort);
    const business = (s) => s.frames.filter((f) => ['file-accept', 'file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type));
    const expectedDiagnostics = [['receive-write', 'AggregateError'], ['file-cleanup', 'SecurityError'], ['receive-cleanup', 'SecurityError'], ['receive-accept', 'AbortError'], ['rtc-dispose', 'SecurityError']].sort();
    assert.deepEqual(final[0].diagnostics.map(({ stage, name }) => [stage, name]).sort(), expectedDiagnostics);
    for (const s of final.slice(1)) assert.deepEqual(s.diagnostics, []);
    for (const state of [before, held, retirement, historyJoined, failed, history, afterHistoryTask, exited, joined, beforeRelease, abortEntered, abortHeld, settled, final]) assertNoSource(state[0]);
    const oldRows = (state, item) => state[0].rows.filter((r) => r.transferId === item.transferId);
    assert.equal(oldRows(retirement, heldIdentity).length, 1); assert.ok(['failed', 'cancelled'].includes(oldRows(retirement, heldIdentity)[0].phase));
    assert.equal(oldRows(failed, failedIdentity).length, 1); assert.equal(oldRows(failed, failedIdentity)[0].phase, 'failed');
    for (const state of [historyJoined, failed, history, afterHistoryTask]) assert.deepEqual(oldRows(state, heldIdentity), oldRows(retirement, heldIdentity));
    for (const state of [history, afterHistoryTask]) assert.deepEqual(oldRows(state, failedIdentity), oldRows(failed, failedIdentity));
    assert.equal(history[0].notice, afterHistoryTask[0].notice);
    for (const [i, s] of final.entries()) {
      for (const key of ['sameObserver', 'sameRoot', 'sameOldPcs', 'sameOldChannels', 'sameOldSockets']) assert.equal(s[key], true, key);
      assert.equal(s.realmId, before[i].realmId); assert.deepEqual(s.beforeUnload, []); assert.deepEqual(s.unhandled, []); assert.equal(s.unexpectedDiagnostics, 0); assert.deepEqual(s.heldKeys, []);
      assert.ok(s.diagnostics.every((d) => Object.keys(d).sort().join(',') === 'atMs,name,stage'));
      for (const c of s.allCalls) for (const ledger of ['actualNative', 'productExposed']) for (const [name, op] of Object.entries(c[ledger])) {
        assert.equal(op.started, op.settled); assert.equal(op.rejected, i === 0 && c.transferId === failedIdentity.transferId
          && ledger === 'productExposed' && ['write', 'abort'].includes(name) ? 1 : 0);
      }
      for (const c of s.calls) for (const ledger of ['actualNative', 'productExposed']) for (const op of Object.values(c[ledger])) if (op.settled) assert.ok(op.settledAtMs <= rootEvent.atMs);
      for (const r of s.allReads) for (const ledger of ['actualNative', 'productExposed']) { assert.equal(r[ledger].started, r[ledger].settled); assert.equal(r[ledger].rejected, 0); }
      assert.deepEqual(s.liveStreamIdentities, i === 0 ? [identity(failedCall)] : []);
      assert.equal(s.frames.filter((f) => f.atMs >= failureObservedAtMs && ['file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type)).length, 0);
      assert.ok(s.frames.filter((f) => f.direction === 'received').every((f) => f.trusted));
    }
    for (const state of [afterHistoryTask, exited, joined, beforeRelease, abortEntered, abortHeld, settled, final]) {
      assertClosed(state[0], oldNativeB[0], state[0].screen !== 'chat' || state[0].memberId !== before[0].memberId);
      assertClosed(state[0], oldNativeC[0], state[0].screen !== 'chat' || state[0].memberId !== before[0].memberId);
      for (const [i, n] of [[1, oldNativeB[1]], [2, oldNativeC[1]]]) {
        assertClosed(state[i], n, true); assert.equal(state[i].screen, 'lobby');
        assert.deepEqual(state[i].rows, []); assert.deepEqual(state[i].messageIds, []); assert.equal(state[i].notice, undefined);
        assert.deepEqual(business(state[i]), business(afterHistoryTask[i]));
      }
      assert.deepEqual(business(state[0]), business(afterHistoryTask[0]));
    }
    for (const state of [beforeRelease, abortEntered, abortHeld, settled, final]) for (const [i, j] of [[0, 0], [3, 1]]) {
      const s = state[i], n = newNative[j]; assert.equal(s.memberId, joined[i].memberId);
      assert.equal(s.native.pcs[n.pcIndex].connectionState, 'connected'); assert.ok(n.channelIndexes.every((k) => s.native.channels[k].readyState === 'open'));
      assert.equal(s.native.sockets[n.socketIndex].readyState, 1);
      for (const old of identities) assert.ok(!s.messageIds.includes(old.sourceId) && !s.messageIds.includes(old.receiverId) && s.rows.every((r) => r.transferId !== old.transferId));
    }
    for (const ledger of ['actualNative', 'productExposed']) for (const name of ['createWritable', 'abort']) assert.deepEqual(counts(settledCall[ledger][name]), [1, 1, 0]);
    for (const c of [settledCall, failedCall]) for (const name of ['close', 'getFile']) assert.equal(c.actualNative[name]?.started ?? 0, 0);
    assert.equal(settledCall.actualNative.write?.started ?? 0, 0);
    for (const h of [healthBefore, healthAfter]) {
      assert.equal(h.sourceMemberId, joined[3].memberId); assert.equal(h.receiverMemberId, joined[0].memberId);
      assert.equal(h.call.gate, undefined); assert.equal(h.call.beforeNativeGate, undefined); assert.equal(h.call.injections, undefined);
      assert.ok(identities.every((old) => old.transferId !== h.transferId && old.sourceId !== h.sourceId && old.receiverId !== h.receiverId));
    }
    assert.notEqual(healthBefore.transferId, healthAfter.transferId);
    for (const [i, item] of identities.entries()) assert.deepEqual(hostFinal[i].source, item.beforeSource);
    for (const [i, atMs] of [[0, exitAtMs], [1, peerExitAtMs], [2, historyExitAtMs]]) {
      const exits = final[i].actions.filter((a) => a.action === 'exit'); assert.equal(exits.length, 1); assert.equal(exits[0].trusted, true); assert.ok(atMs <= exits[0].atMs && exits[0].atMs <= factoryReleaseAtMs);
    }
    await capture(owner, `${id}-settled-new-room.png`);
    report.rootBarriers = [{ kind: 'retired-incoming', identities, oldNativeB, oldNativeC, newNative, oldRoomCode, newRoomCode,
      before, held, peerExitAtMs, retirement, historyJoined, failed, failureObservedAtMs, history, historyExitAtMs, taskBoundaryAtMs, afterHistoryTask,
      exitAtMs, exited, joined, beforeRelease, hostBeforeRelease, factoryReleaseAtMs, abortKey, abortEntered, abortHeld, hostBeforeAbort, abortReleaseAtMs,
      rootEvent, settled, final, hostFinal, healthBefore: { transferId: healthBefore.transferId, sinkId: healthBefore.call.sinkId },
      healthAfter: { transferId: healthAfter.transferId, sinkId: healthAfter.call.sinkId },
      cleanupCausality: { privateCleanupPromiseDirectlyObserved: false, directSetCountObserved: false,
        basis: 'C native/product I/O and cleanup diagnostics settled, then real bidirectional text ACK tasks, actual C exit and a subsequent MessageChannel task. members synchronously closePeer/releaseFiles registers dispose; already-settled C work/history leaves finite allSettled/rejection/Set.delete and historical first-error reactions before that task. B factory remains held independently. Private Set and cleanup Promise success times were not directly sampled.' },
      lateFactoryCancellation: { createWritableRejected: false, openFileSaveAcceptResult: 'AbortError', directlyObserved: true,
        diagnostic: final[0].diagnostics.find((d) => d.stage === 'receive-accept'),
        basis: 'file-save signal.aborted branch awaits the exact original stream abort then throws AbortError; file-session accept sees inactive transfer and preserves cancellation. Native createWritable itself succeeded in both ledgers.' },
      dispatchObservation: { failureDiagnostics: 0, successSettlementDirectlyObserved: false,
        responsibility: 'A selected/read/send-file-row/outbound file-offer,binary,end are zero throughout both new-room probes. Dispatch has no File responsibility; RTC is independently blocked by the retired incoming factory and original stream abort.' },
      textAckCounts: { health: 4, historyConfirmation: 2, beforeNativeAbort: 2 } }];
    assert.equal(report.samples.length, 2); assert.equal(report.texts.length, 8);
    report.checks.push(id); console.log('PASS FILE PRODUCT NATIVE: ' + id);
  }
  async function ownerRealmLossMatrix(source, target, newcomer, action = 'reload') {
    const ownerActions = report[action === 'reload' ? 'ownerReloads' : 'ownerCloses'] = [];
    report.realmLosses = []; report.expectedFinallySinks = [];
    report[action === 'reload' ? 'ownerReloadScope' : 'ownerCloseScope'] = 'Five real owner ' + action + ' actions; synchronous pagehide metadata only for destroyed held realms. Fresh health and surviving-peer cleanup do not prove old async settlement.';
    const hostState = async (file) => {
      try { return { exists: true, ...await diskHash(file) }; }
      catch (error) { if (error.code === 'ENOENT') return { exists: false }; throw error; }
    };
    const snapshot = (page, ids) => page.evaluate(({ transferId, selectedId, rowId, isSource, diagnosticStart }) => {
      const s = window.__nativeProduct, node = document.querySelector('[data-message-id="' + rowId + '"]');
      return { realmId: s.realmId, memberId: s.memberId, members: s.members, memberStatuses: s.memberStatuses,
        lastAcceptance: s.lastAcceptance, observedAtMs: Date.now(),
        calls: s.calls.filter((c) => c.transferId === transferId), reads: isSource ? s.reads.filter((r) => r.selectedId === selectedId) : [],
        frames: s.frames.filter((f) => f.transferId === transferId), diagnostics: s.diagnostics.slice(diagnosticStart),
        unexpectedDiagnostics: s.unexpectedDiagnostics, unhandled: s.unhandled, liveStreams: s.liveStreamCount,
        native: s.nativeState(), nativeEvents: s.nativeEvents, actions: s.actions,
        row: node ? { id: rowId, phase: node.dataset.filePhase, hint: node.querySelector('[data-file-hint]')?.textContent,
          progress: node.querySelector('progress')?.value } : null,
        notice: document.querySelector('[data-compose-notice]')?.textContent,
        roomCode: document.querySelector('[data-action=copy-code]')?.textContent,
        memberCount: document.querySelector('[data-member-count]')?.textContent };
    }, ids);
    const freshView = (page, transferId) => page.evaluate((transferId) => {
      const s = window.__nativeProduct, probe = window.__ownerRealmLossFreshProbe;
      return { realmId: s.realmId, memberId: s.memberId, lastAcceptance: s.lastAcceptance, observedAtMs: Date.now(),
        screen: document.querySelector('#transfer-app')?.dataset.screen,
        controllerReady: document.querySelector('#transfer-app')?.dataset.controllerReady,
        messageCount: document.querySelectorAll('[data-message-id]').length,
        fileRows: [...document.querySelectorAll('[data-message-id][data-file-phase]')].map((n) => ({ id: n.dataset.messageId,
          transferId: n.dataset.transferId, phase: n.dataset.filePhase, hint: n.querySelector('[data-file-hint]')?.textContent,
          progress: n.querySelector('progress')?.value })), notice: document.querySelector('[data-compose-notice]')?.textContent,
        native: s.nativeState(), counts: { calls: s.calls.length, reads: s.reads.length, selected: s.selected.length, frames: s.frames.length },
        oldFrames: s.frames.filter((f) => f.transferId === transferId), oldCalls: s.calls.filter((c) => c.transferId === transferId),
        releases: Object.keys(s.releases), oldSentinelPresent: '__ownerRealmLossOldSentinel' in window,
        oldObserverPresent: '__ownerRealmLossOldObserver' in window, liveStreams: s.liveStreamCount,
        diagnostics: s.diagnostics, unhandled: s.unhandled, unexpectedDiagnostics: s.unexpectedDiagnostics,
        ...(probe ? { sameObserver: probe.observer === s, sameRoot: probe.root === document.querySelector('#transfer-app'),
          samePcs: probe.pcs.every((pc, i) => pc === s.pcs[i]), sameChannels: probe.channels.every((dc, i) => dc === s.channels[i]),
          sameSockets: probe.sockets.every((socket, i) => socket === s.sockets[i]) } : {}) };
    }, transferId);
    const business = (s) => s.frames.filter((f) => ['file-accept', 'file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type));
    for (const [index, hold] of ['picker', 'createWritable', 'read', 'write', 'close'].entries()) {
      const id = 'owner-' + action + '-' + hold; stage = id;
      if (index) {
        for (const page of [source, target, newcomer]) if (await page.getByRole('button', { name: '退出房间', exact: true }).isVisible()) {
          await page.getByRole('button', { name: '退出房间', exact: true }).click();
          await page.waitForSelector('#transfer-app[data-screen=lobby]');
        }
        // Five original rooms and five fresh rooms: source creates six, target four.
        await joinRoom(source, target);
      }
      const initial = await offerFile(source, target, id, 16361);
      const { sourceId, receiverId, transferId, selection } = initial;
      const pair = [source, target], ownerIndex = hold === 'read' ? 0 : 1, peer = pair[1 - ownerIndex];
      let owner = pair[ownerIndex];
      const starts = await Promise.all(pair.map((p) => p.evaluate(() => window.__nativeProduct.diagnostics.length)));
      const ids = pair.map((_, i) => ({ transferId, selectedId: selection.selectedId, rowId: i ? receiverId : sourceId,
        isSource: i === 0, diagnosticStart: starts[i] }));
      const snap = () => Promise.all(pair.map((p, i) => snapshot(p, ids[i])));
      const targetPath = path.join(root, id + '-target.bin'), oldRoomCode = await source.locator('[data-action=copy-code]').textContent();
      const before = { observed: await snap(), host: await hostState(targetPath) };
      const oldNative = before.observed.map((s) => ({ pcIndex: s.native.pcs.length - 1,
        channelIndexes: [s.native.channels.length - 2, s.native.channels.length - 1], socketIndex: s.native.sockets.length - 1 }));
      for (const [i, s] of before.observed.entries()) {
        assert.equal(s.memberCount, '2/6'); assert.equal(s.native.pcs[oldNative[i].pcIndex].connectionState, 'connected');
        assert.ok(oldNative[i].channelIndexes.every((n) => s.native.channels[n].readyState === 'open'));
        assert.equal(s.native.sockets[oldNative[i].socketIndex].readyState, 1);
      }
      if (hold === 'read') await source.evaluate((selectedId) => { window.__nativeProduct.readHolds[selectedId] = true; }, selection.selectedId);
      else await target.evaluate(({ transferId, hold }) => { window.__nativeProduct.faults[transferId] = { hold }; }, { transferId, hold });
      const preflight = await prepareReceive(target, row(target, receiverId));
      await row(target, receiverId).getByRole('button', { name: '接收文件', exact: true }).click();
      await dialog('save', targetPath, id + '-picker.png');
      const gateKey = hold === 'read' ? 'read:' + selection.selectedId : transferId;
      await owner.waitForFunction((key) => Boolean(window.__nativeProduct.releases[key]), gateKey);
      const held = { observed: await snap(), host: await hostState(targetPath) };
      const assertHeld = (s) => {
        const op = hold === 'read' ? s.reads[0] : s.calls[0];
        assert.equal(hold === 'read' ? s.reads.length : s.calls.length, 1);
        const a = hold === 'read' ? op.actualNative : op.actualNative[hold], e = hold === 'read' ? op.productExposed : op.productExposed[hold];
        assert.deepEqual([a.started, a.settled, a.rejected, e.started, e.settled, e.rejected], [1, 1, 0, 1, 0, 0]);
        assert.equal(op.gate.position, 'after-native-settled-before-product-settled'); assert.equal(op.gate.releasedAtMs, undefined);
      };
      assertHeld(held.observed[ownerIndex]);
      if (hold === 'close') {
        assert.deepEqual(held.host, { exists: true, ...initial.beforeSource });
        assert.equal(held.observed[1].row.hint.includes('写入已提交'), false);
      }
      const storageKey = 'native-owner-' + action + '-' + transferId;
      await owner.evaluate(({ storageKey, ids, nativeIndexes, action }) => {
        window.__ownerRealmLossOldSentinel = crypto.randomUUID(); window.__ownerRealmLossOldObserver = window.__nativeProduct;
        // Registered after product mount; only synchronous metadata crosses realms.
        window.addEventListener('pagehide', (event) => {
          const s = window.__nativeProduct;
          (action === 'reload' ? sessionStorage : localStorage).setItem(storageKey, JSON.stringify({ trusted: event.isTrusted, persisted: event.persisted, atMs: Date.now(),
            realmId: s.realmId, memberId: s.memberId, sameObserver: window.__ownerRealmLossOldObserver === s,
            sentinel: window.__ownerRealmLossOldSentinel, beforeUnload: s.beforeUnload, native: s.nativeState(), nativeIndexes,
            calls: s.calls.filter((c) => c.transferId === ids.transferId), reads: ids.isSource ? s.reads.filter((r) => r.selectedId === ids.selectedId) : [],
            frames: s.frames.filter((f) => f.transferId === ids.transferId), diagnostics: s.diagnostics.slice(ids.diagnosticStart),
            nativeEvents: s.nativeEvents, unexpectedDiagnostics: s.unexpectedDiagnostics, unhandled: s.unhandled,
            liveStreamsAtPagehide: s.liveStreamCount, releases: Object.keys(s.releases) }));
        }, { once: true });
      }, { storageKey, ids: ids[ownerIndex], nativeIndexes: oldNative[ownerIndex], action });
      const resumeBefore = action === 'reload' ? await resumeSnapshot(owner) : null;
      const triggerAtMs = Date.now();
      let pageClosed;
      if (action === 'reload') await owner.reload({ waitUntil: 'domcontentloaded' });
      else {
        const oldOwner = owner, context = oldOwner.context(), pageIndex = pages.indexOf(oldOwner);
        const closed = oldOwner.waitForEvent('close').then(() => ({ observed: true, atMs: Date.now() }));
        await oldOwner.close({ runBeforeUnload: true }); pageClosed = await closed;
        assert.equal(oldOwner.isClosed(), true); assert.ok(pageIndex >= 0);
        owner = await context.newPage(); pages[pageIndex] = owner; pair[ownerIndex] = owner;
        if (ownerIndex === 0) source = owner; else target = owner;
        owner.on('pageerror', (error) => errors.push(error.name));
        assert.equal(owner.context(), context);
        await owner.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
      }
      let resumed = null;
      if (action === 'reload') {
        await owner.waitForSelector('#transfer-app[data-controller-ready=true][data-screen=chat][data-connection=connected]');
        const restored = await freshView(owner, transferId), resumeAfter = await resumeSnapshot(owner);
        assert.equal(restored.memberId, held.observed[ownerIndex].memberId);
        assert.equal(restored.lastAcceptance.type, 'resume-accepted');
        assert.notEqual(restored.lastAcceptance.rtcGeneration, held.observed[ownerIndex].lastAcceptance.rtcGeneration);
        assert.notEqual(restored.realmId, held.observed[ownerIndex].realmId);
        assert.deepEqual(restored.counts, { calls: 0, reads: 0, selected: 0, frames: 0 });
        assert.deepEqual(restored.fileRows, []); assert.deepEqual(restored.releases, []); assert.equal(restored.messageCount, 0);
        assert.equal(restored.native.pcs.length, 1); assert.equal(restored.native.pcs[0].connectionState, 'connected');
        assert.equal(restored.native.channels.length, 2); assert.ok(restored.native.channels.every(channel => channel.readyState === 'open'));
        assert.equal(restored.native.sockets.length, 1); assert.equal(restored.native.sockets[0].readyState, 1);
        assert.equal(resumeAfter.memberId, resumeBefore.memberId); assert.equal(resumeAfter.roomCode, resumeBefore.roomCode);
        assert.equal(resumeAfter.state, 'active'); assert.equal(resumeAfter.tokenHashes.length, 1);
        assert.ok(resumeAfter.tokenHashes.every(hash => !resumeBefore.tokenHashes.includes(hash)));
        resumed = { before: resumeBefore, after: resumeAfter, restored };
        await owner.getByRole('button', { name: '退出房间', exact: true }).click();
      }
      await owner.waitForSelector('#transfer-app[data-controller-ready=true][data-screen=lobby]');
      const handoff = await owner.evaluate(({ storageKey, action }) => {
        const storage = action === 'reload' ? sessionStorage : localStorage, value = storage.getItem(storageKey);
        storage.removeItem(storageKey);
        return { pagehide: value ? JSON.parse(value) : null, removed: storage.getItem(storageKey) === null,
          storage: action === 'reload' ? 'sessionStorage' : 'localStorage',
          navigationType: performance.getEntriesByType('navigation')[0]?.type };
      }, { storageKey, action });
      const { pagehide } = handoff;
      assert.equal(handoff.removed, true); assert.equal(handoff.navigationType, action === 'reload' ? 'reload' : 'navigate');
      assert.equal(handoff.storage, action === 'reload' ? 'sessionStorage' : 'localStorage');
      if (action === 'page-close') {
        assert.equal(pageClosed.observed, true); assert.equal(pagehide.beforeUnload.length, 1);
        assert.equal(pagehide.beforeUnload[0].trusted, true);
        assert.ok(triggerAtMs <= pagehide.beforeUnload[0].atMs && pagehide.beforeUnload[0].atMs <= pagehide.atMs && pagehide.atMs <= pageClosed.atMs);
      }
      assert.equal(pagehide.trusted, true); assert.equal(pagehide.persisted, false); assert.equal(pagehide.sameObserver, true);
      assert.equal(pagehide.realmId, held.observed[ownerIndex].realmId); assert.equal(pagehide.memberId, held.observed[ownerIndex].memberId);
      assert.ok(triggerAtMs <= pagehide.atMs); assertHeld(pagehide); assert.ok(pagehide.releases.includes(gateKey));
      assert.deepEqual(business(pagehide), business(held.observed[ownerIndex]));
      assert.deepEqual(pagehide.nativeIndexes, oldNative[ownerIndex]);
      assert.equal(pagehide.native.pcs[oldNative[ownerIndex].pcIndex].connectionState, 'closed');
      assert.ok(oldNative[ownerIndex].channelIndexes.every((i) => ['closing', 'closed'].includes(pagehide.native.channels[i].readyState)));
      assert.ok([2, 3].includes(pagehide.native.sockets[oldNative[ownerIndex].socketIndex].readyState));
      const returned = await freshView(owner, transferId);
      assert.notEqual(returned.realmId, pagehide.realmId);
      assert.equal(returned.memberId, action === 'reload' ? pagehide.memberId : undefined);
      assert.equal(returned.messageCount, 0); assert.deepEqual(returned.fileRows, []); assert.ok(!returned.notice);
      assert.deepEqual(returned.counts, { calls: 0, reads: 0, selected: 0, frames: 0 }); assert.deepEqual(returned.releases, []);
      if (action === 'reload') {
        await owner.waitForFunction(() => {
          const s = window.__nativeProduct;
          return s.pcs.every(pc => pc.connectionState === 'closed') && s.channels.every(channel => channel.readyState === 'closed')
            && s.sockets.every(socket => socket.readyState === WebSocket.CLOSED);
        });
      } else assert.deepEqual(returned.native, { pcs: [], channels: [], sockets: [] });
      assert.equal(returned.oldSentinelPresent, false); assert.equal(returned.oldObserverPresent, false);
      const peerNative = oldNative[1 - ownerIndex];
      await peer.waitForFunction(({ native, rowId, ownerId, retained, reloaded }) => {
        const s = window.__nativeProduct, node = document.querySelector('[data-message-id="' + rowId + '"]');
        const membersReady = retained ? s.members.length === 2 && s.memberStatuses.some(member => member.memberId === ownerId && member.isOnline === false)
          : s.members.length === 1;
        return membersReady && ['failed', 'cancelled'].includes(node?.dataset.filePhase)
          && s.pcs[native.pcIndex].connectionState === 'closed' && native.channelIndexes.every((i) => s.channels[i].readyState === 'closed')
          && (!reloaded || s.pcs.every(pc => pc.connectionState === 'closed') && s.channels.every(channel => channel.readyState === 'closed'))
          && s.liveStreamCount === 0 && s.calls.every((c) => [c.actualNative, c.productExposed].every((ledger) => Object.values(ledger).every((op) => op.started === op.settled)))
          && s.reads.every((r) => r.actualNative.started === r.actualNative.settled && r.productExposed.started === r.productExposed.settled);
      }, { native: peerNative, rowId: ids[1 - ownerIndex].rowId, ownerId: pagehide.memberId,
        retained: action === 'page-close', reloaded: action === 'reload' });
      const terminal = await snapshot(peer, ids[1 - ownerIndex]);
      assert.equal(terminal.realmId, held.observed[1 - ownerIndex].realmId); assert.equal(terminal.memberId, held.observed[1 - ownerIndex].memberId);
      assert.deepEqual(terminal.members.slice().sort(), (action === 'page-close'
        ? held.observed.map(state => state.memberId) : [terminal.memberId]).sort());
      assert.equal(terminal.roomCode, oldRoomCode);
      assert.equal(terminal.native.sockets[peerNative.socketIndex].readyState, 1);
      const peerEvents = terminal.nativeEvents.filter((e) => e.atMs >= triggerAtMs && e.target === 'channel' && e.type === 'close' && peerNative.channelIndexes.includes(e.index));
      assert.ok(peerEvents.length > 0); assert.ok(peerEvents.every((e) => e.trusted));
      if (hold === 'read') {
        const call = terminal.calls[0];
        for (const ledger of ['actualNative', 'productExposed']) assert.deepEqual(
          [call[ledger].abort.started, call[ledger].abort.settled, call[ledger].abort.rejected], [1, 1, 0]);
      }
      await joinRoom(owner, newcomer);
      const newRoomCode = await owner.locator('[data-action=copy-code]').textContent(); assert.notEqual(newRoomCode, oldRoomCode);
      const joined = await Promise.all([owner, newcomer].map((p) => freshView(p, transferId)));
      const newNative = joined.map((s) => ({ pcIndex: s.native.pcs.length - 1,
        channelIndexes: [s.native.channels.length - 2, s.native.channels.length - 1], socketIndex: s.native.sockets.length - 1 }));
      assert.equal(joined[0].realmId, returned.realmId);
      assert.equal(new Set([...held.observed.map((s) => s.memberId), ...joined.map((s) => s.memberId)]).size, 4);
      for (const [i, view] of joined.entries()) {
        assert.equal(view.messageCount, 0); assert.deepEqual(view.fileRows, []); assert.ok(!view.notice);
        const n = newNative[i]; assert.equal(view.native.pcs[n.pcIndex].connectionState, 'connected');
        assert.ok(n.channelIndexes.every((j) => view.native.channels[j].readyState === 'open'));
        assert.equal(view.native.sockets[n.socketIndex].readyState, 1);
      }
      await Promise.all([owner, newcomer].map((p) => p.evaluate(() => {
        const s = window.__nativeProduct;
        window.__ownerRealmLossFreshProbe = { observer: s, root: document.querySelector('#transfer-app'), pcs: [...s.pcs], channels: [...s.channels], sockets: [...s.sockets] };
      })));
      const health = [];
      for (const [from, to, direction] of [[owner, newcomer, 'owner-to-newcomer'], [newcomer, owner, 'newcomer-to-owner']]) {
        await sample(from, to, id + '-' + direction + '-health', 4097);
        await text(to, from, id + '-' + direction + '-reverse'); stage = id;
        const h = report.samples.at(-1); assert.notEqual(h.transferId, transferId);
        assert.equal(h.call.gate, undefined); assert.equal(h.call.injections, undefined);
        health.push({ direction, transferId: h.transferId, selectedId: h.selection.selectedId, sinkId: h.call.sinkId,
          sourceRealmId: (await freshView(from, transferId)).realmId, receiverRealmId: (await freshView(to, transferId)).realmId,
          sourceMemberId: h.sourceMemberId, receiverMemberId: h.receiverMemberId });
      }
      const afterHealth = { peer: await snapshot(peer, ids[1 - ownerIndex]), fresh: await Promise.all([owner, newcomer].map((p) => freshView(p, transferId))),
        host: await hostState(targetPath) };
      assert.deepEqual(afterHealth.peer.row, terminal.row); assert.equal(afterHealth.peer.notice, terminal.notice);
      for (const key of ['realmId', 'memberId', 'roomCode']) assert.equal(afterHealth.peer[key], terminal[key]);
      if (action === 'page-close') {
        assert.ok(afterHealth.peer.members.includes(terminal.memberId));
        assert.ok(afterHealth.peer.members.every(memberId => terminal.members.includes(memberId)));
        if (!afterHealth.peer.members.includes(pagehide.memberId)) assert.ok(afterHealth.peer.observedAtMs >= triggerAtMs + 120000);
      } else {
        assert.equal(afterHealth.peer.memberCount, terminal.memberCount);
        assert.deepEqual(afterHealth.peer.members, [terminal.memberId]);
      }
      assert.equal(afterHealth.peer.native.pcs[peerNative.pcIndex].connectionState, 'closed');
      assert.ok(peerNative.channelIndexes.every((i) => afterHealth.peer.native.channels[i].readyState === 'closed'));
      assert.equal(afterHealth.peer.native.sockets[peerNative.socketIndex].readyState, 1);
      assert.deepEqual(business(afterHealth.peer), business(terminal)); assert.deepEqual(business(terminal), business(held.observed[1 - ownerIndex]));
      for (const [i, view] of afterHealth.fresh.entries()) {
        assert.equal(view.realmId, joined[i].realmId); assert.equal(view.memberId, joined[i].memberId);
        for (const key of ['sameObserver', 'sameRoot', 'samePcs', 'sameChannels', 'sameSockets']) assert.equal(view[key], true);
        assert.deepEqual(view.oldFrames, []); assert.deepEqual(view.oldCalls, []); assert.deepEqual(view.releases, []);
        assert.equal(view.fileRows.some((r) => r.transferId === transferId || [sourceId, receiverId].includes(r.id)), false);
        assert.equal(view.notice, '逐端接收结果见消息下方'); assert.equal(view.liveStreams, 0);
        const n = newNative[i]; assert.equal(view.native.pcs[n.pcIndex].connectionState, 'connected');
        assert.ok(n.channelIndexes.every((j) => view.native.channels[j].readyState === 'open'));
        assert.equal(view.native.sockets[n.socketIndex].readyState, 1);
        assert.deepEqual(view.diagnostics, []); assert.deepEqual(view.unhandled, []); assert.equal(view.unexpectedDiagnostics, 0);
      }
      const sourceObservation = ownerIndex === 0 ? pagehide : afterHealth.peer, receiverObservation = ownerIndex === 1 ? pagehide : afterHealth.peer;
      const call = receiverObservation.calls[0], count = (name) => call.actualNative[name]?.started ?? 0;
      assert.equal(receiverObservation.calls.length, 1); assert.equal(call.sinkId, held.observed[1].calls[0].sinkId);
      assert.equal(call.memberId, held.observed[1].memberId); assert.equal(call.transferId, transferId);
      for (const key of ['trusted', 'clickStack', 'active', 'sameRow', 'sameHint', 'sameButton', 'textComplete', 'nativeHandle']) assert.equal(call[key], true);
      assert.equal(count('picker'), 1); assert.equal(count('createWritable'), hold === 'picker' ? 0 : 1);
      assert.equal(count('getFile'), 0); assert.equal(count('close'), hold === 'close' ? 1 : 0);
      // Only read leaves the old receiver alive. Other abort counts are pagehide
      // metadata and make no claim about the destroyed realm's later work.
      assert.equal(count('abort'), hold === 'read' ? 1 : 0);
      assert.equal(sourceObservation.reads.length, ['picker', 'createWritable'].includes(hold) ? 0 : 1);
      const sent = sourceObservation.frames.filter((f) => f.direction === 'sent'), receiverSent = receiverObservation.frames.filter((f) => f.direction === 'sent');
      assert.equal(receiverSent.filter((f) => f.type === 'file-accept').length, ['picker', 'createWritable'].includes(hold) ? 0 : 1);
      if (['picker', 'createWritable', 'read'].includes(hold)) {
        assert.equal(count('write'), 0); assert.equal(sent.filter((f) => ['file-binary', 'file-end'].includes(f.type)).length, 0);
      }
      if (hold === 'write') {
        assert.equal(count('write'), 1); assert.equal(call.actualWrittenBytes, 16361);
        assert.equal(held.observed[1].row.progress, 0); assert.equal(afterHealth.peer.row.progress, 0);
        assert.equal(receiverSent.filter((f) => f.type === 'file-ack').length, 0); assert.equal(sent.filter((f) => f.type === 'file-end').length, 0);
      }
      if (hold === 'read') assert.equal(afterHealth.peer.row.progress, 0);
      if (hold === 'close') {
        assert.deepEqual(afterHealth.host, held.host); assert.equal(call.actualWrittenBytes, 16361);
        assert.deepEqual(sent.filter((f) => f.type === 'file-binary').map((f) => f.payloadBytes), [initial.offer.chunkBytes, 16361 - initial.offer.chunkBytes]);
        assert.deepEqual(receiverSent.filter((f) => f.type === 'file-ack').map((f) => f.writtenBytes), [16361]);
        assert.equal(sent.filter((f) => f.type === 'file-end').length, 1); assert.equal(afterHealth.peer.row.hint.includes('写入已提交'), false);
      }
      for (const s of [pagehide, afterHealth.peer]) {
        assert.equal(s.frames.filter((f) => f.type === 'file-saved').length, 0); assert.deepEqual(s.unhandled, []); assert.equal(s.unexpectedDiagnostics, 0);
        assert.ok(s.frames.filter((f) => f.direction === 'received').every((f) => f.trusted)); assert.deepEqual(s.diagnostics, []);
      }
      for (const c of afterHealth.peer.calls) for (const ledger of ['actualNative', 'productExposed']) for (const op of Object.values(c[ledger])) {
        assert.equal(op.started, op.settled); assert.equal(op.rejected, 0);
      }
      for (const r of afterHealth.peer.reads) for (const ledger of ['actualNative', 'productExposed']) {
        assert.equal(r[ledger].started, r[ledger].settled); assert.equal(r[ledger].rejected, 0);
      }
      assert.equal(afterHealth.peer.liveStreams, 0);
      const sourceAfter = await diskHash(initial.sourcePath); assert.deepEqual(sourceAfter, initial.beforeSource);
      await capture(owner, id + '-fresh-new-room.png');
      const realmLoss = { hold, action, realmId: pagehide.realmId, memberId: pagehide.memberId, transferId,
        asyncSettlementUnobservable: true, releaseUnavailableAfterRealmDestroyed: true, contextCloseIsNotProductCleanup: true, pagehide };
      report.realmLosses.push(realmLoss);
      ownerActions.push({ hold, ownerIndex, transferId, sourceId, receiverId, selectedId: selection.selectedId, sinkId: call.sinkId,
        oldRoomCode, newRoomCode, oldNative, newNative, sourcePath: initial.sourcePath, targetPath, sourceBefore: initial.beforeSource, sourceAfter,
        before, preflight, held, triggerAtMs, ...(pageClosed ? { pageClosed, freshPageInSameContext: true } : {}), resumed, handoff, returned, terminal, joined, health, afterHealth, realmLoss });
      report.checks.push(id); console.log('PASS FILE PRODUCT NATIVE: ' + id);
    }
    assert.equal(ownerActions.length, 5); assert.equal(report.samples.length, 10); assert.equal(report.texts.length, 20);
  }
  async function peerLifecycleMatrix(source, target) {
    report.peerLifecycles = [];
    report.realmLosses = [];
    report.peerScope = '25 distinct peer actions at five native-settled/product-held stages; 25 new-File GTK recovery saves. Destroyed peer realms have synchronous pagehide metadata only, not async cleanup settlement.';
    report.peerBudget = { expectedBrowserBudgetMs: 1500000, explicitClaimsSeconds: 1800,
      productLeaseSeconds: 3600, reservationSeconds: 120,
      purpose: 'Five actual page-close reservations expire while the healthy peer keeps the original room alive.' };
    const stages = ['picker', 'createWritable', 'read', 'write', 'close'];
    const actions = ['exit', 'reload', 'page-close', 'file-dc-close', 'pc-close'];
    const hostState = async (file) => {
      try { return { exists: true, ...await diskHash(file) }; }
      catch (error) { if (error.code === 'ENOENT') return { exists: false }; throw error; }
    };
    const snapshot = (page, ids) => page.evaluate(({ transferId, selectedId, rowId }) => {
      const s = window.__nativeProduct, node = document.querySelector(`[data-message-id="${rowId}"]`);
      return { realmId: s.realmId, memberId: s.memberId, members: s.members, memberStatuses: s.memberStatuses,
        lastAcceptance: s.lastAcceptance, observedAtMs: Date.now(),
        calls: s.calls.filter((c) => c.transferId === transferId), reads: s.reads.filter((r) => r.selectedId === selectedId),
        frames: s.frames.filter((f) => f.transferId === transferId), diagnostics: s.diagnostics,
        unexpectedDiagnostics: s.unexpectedDiagnostics, unhandled: s.unhandled, liveStreams: s.liveStreamCount,
        native: s.nativeState(), nativeEvents: s.nativeEvents, actions: s.actions,
        row: node ? { id: rowId, phase: node.dataset.filePhase, hint: node.querySelector('[data-file-hint]')?.textContent,
          progress: node.querySelector('progress')?.value } : null,
        memberCount: document.querySelector('[data-member-count]')?.textContent };
    }, ids);
    for (const hold of stages) for (const action of actions) {
      stage = `peer-${hold}-${action}`;
      const initial = await offerFile(source, target, stage, 16361);
      const { sourceId, receiverId, transferId, selection } = initial;
      const targetPath = path.join(root, stage + '-target.bin');
      const ids = [{ transferId, selectedId: selection.selectedId, rowId: sourceId }, { transferId, selectedId: selection.selectedId, rowId: receiverId }];
      const ownerIndex = hold === 'read' ? 0 : 1, actorIndex = 1 - ownerIndex;
      const pair = [source, target], owner = pair[ownerIndex], actor = pair[actorIndex];
      const realmLost = ['reload', 'page-close'].includes(action), disconnected = ['file-dc-close', 'pc-close'].includes(action);
      const oldRoomCode = await source.locator('[data-action=copy-code]').textContent();
      const before = { observed: await Promise.all(pair.map((p, i) => snapshot(p, ids[i]))), host: await hostState(targetPath) };
      const oldNative = before.observed.map(state => ({ pcIndex: state.native.pcs.length - 1,
        channelIndexes: [state.native.channels.length - 2, state.native.channels.length - 1] }));
      for (const s of before.observed) {
        assert.equal(s.memberCount, '2/6'); assert.equal(s.native.pcs.at(-1).connectionState, 'connected');
        assert.equal(s.native.channels.slice(-2).length, 2); assert.ok(s.native.channels.slice(-2).every((dc) => dc.readyState === 'open'));
      }
      if (hold === 'read') await source.evaluate((id) => { window.__nativeProduct.readHolds[id] = true; }, selection.selectedId);
      else await target.evaluate(({ transferId, hold }) => { window.__nativeProduct.faults[transferId] = { hold }; }, { transferId, hold });
      const preflight = await prepareReceive(target, row(target, receiverId));
      await row(target, receiverId).getByRole('button', { name: '接收文件', exact: true }).click();
      await dialog('save', targetPath, stage + '-picker.png');
      const gateKey = hold === 'read' ? `read:${selection.selectedId}` : transferId;
      await owner.waitForFunction((key) => Boolean(window.__nativeProduct.releases[key]), gateKey);
      const held = { observed: await Promise.all(pair.map((p, i) => snapshot(p, ids[i]))), host: await hostState(targetPath) };
      const heldOp = hold === 'read' ? held.observed[0].reads[0] : held.observed[1].calls[0];
      const actual = hold === 'read' ? heldOp.actualNative : heldOp.actualNative[hold];
      const exposed = hold === 'read' ? heldOp.productExposed : heldOp.productExposed[hold];
      assert.deepEqual([actual.started, actual.settled, actual.rejected, exposed.started, exposed.settled], [1, 1, 0, 1, 0]);
      assert.equal(heldOp.gate.position, 'after-native-settled-before-product-settled');
      assert.equal(held.observed[1].calls.length, 1);
      if (hold === 'read') { assert.equal(held.observed[0].reads.length, 1); assert.equal(heldOp.selectedId, selection.selectedId); }
      if (hold === 'close') {
        assert.deepEqual(held.host, { exists: true, ...initial.beforeSource });
        assert.equal(held.observed[1].row.hint.includes('写入已提交'), false);
      }
      const storageKey = 'native-peer-' + transferId;
      if (realmLost) await actor.evaluate(({ storageKey, ids, action }) => {
        // Registered after the product listener: this is synchronous metadata,
        // never evidence that a destroyed realm's async cleanup has settled.
        window.addEventListener('pagehide', (event) => {
          const s = window.__nativeProduct;
          const value = { trusted: event.isTrusted, persisted: event.persisted, atMs: Date.now(), realmId: s.realmId,
            memberId: s.memberId, beforeUnload: s.beforeUnload, native: s.nativeState(), nativeEvents: s.nativeEvents,
            calls: s.calls.filter((c) => c.transferId === ids.transferId), reads: s.reads.filter((r) => r.selectedId === ids.selectedId),
            frames: s.frames.filter((f) => f.transferId === ids.transferId), diagnostics: s.diagnostics,
            unexpectedDiagnostics: s.unexpectedDiagnostics, unhandled: s.unhandled, liveStreams: s.liveStreamCount };
          (action === 'reload' ? sessionStorage : localStorage).setItem(storageKey, JSON.stringify(value));
        }, { once: true });
      }, { storageKey, ids: ids[actorIndex], action });
      const resumeBefore = action === 'reload' ? await resumeSnapshot(actor) : null;
      const triggerAtMs = await owner.evaluate(() => Date.now());
      let nativeClose, pageClosed, resumed;
      if (action === 'exit') {
        await actor.getByRole('button', { name: '退出房间', exact: true }).click();
        await actor.waitForSelector('#transfer-app[data-screen=lobby]');
      }
      if (action === 'reload') {
        await actor.reload({ waitUntil: 'domcontentloaded' });
        await actor.waitForFunction(memberId => window.__nativeProduct.memberId === memberId
          && window.__nativeProduct.lastAcceptance?.type === 'resume-accepted', held.observed[actorIndex].memberId);
        const restored = await snapshot(actor, ids[actorIndex]), resumeAfter = await resumeSnapshot(actor);
        const freshRealm = await actor.evaluate(() => {
          const s = window.__nativeProduct;
          return { calls: s.calls.length, reads: s.reads.length, selected: s.selected.length, frames: s.frames.length,
            releases: Object.keys(s.releases), messageCount: document.querySelectorAll('[data-message-id]').length,
            fileRows: document.querySelectorAll('[data-message-id][data-file-phase]').length };
        });
        assert.notEqual(restored.realmId, held.observed[actorIndex].realmId);
        assert.equal(restored.memberId, held.observed[actorIndex].memberId);
        assert.notEqual(restored.lastAcceptance.rtcGeneration, held.observed[actorIndex].lastAcceptance.rtcGeneration);
        assert.deepEqual(restored.calls, []); assert.deepEqual(restored.reads, []); assert.deepEqual(restored.frames, []);
        assert.deepEqual(freshRealm, { calls: 0, reads: 0, selected: 0, frames: 0, releases: [], messageCount: 0, fileRows: 0 });
        assert.equal(restored.row, null); assert.equal(restored.liveStreams, 0);
        assert.equal(resumeAfter.roomCode, resumeBefore.roomCode); assert.equal(resumeAfter.memberId, resumeBefore.memberId);
        assert.equal(resumeAfter.state, 'active'); assert.equal(resumeAfter.tokenHashes.length, 1);
        assert.ok(resumeAfter.tokenHashes.every(hash => !resumeBefore.tokenHashes.includes(hash)));
        resumed = { before: resumeBefore, after: resumeAfter, restored, freshRealm };
      }
      if (action === 'page-close') {
        const closed = actor.waitForEvent('close').then(() => ({ observed: true, atMs: Date.now() }));
        await actor.close({ runBeforeUnload: true }); pageClosed = await closed;
      }
      if (disconnected) nativeClose = await actor.evaluate((action) => {
        const s = window.__nativeProduct, object = action === 'pc-close' ? s.pcs.at(-1) : s.channels.findLast((dc) => dc.label === 'transfer-file-v1');
        const before = action === 'pc-close' ? object.connectionState : object.readyState, invokedAtMs = Date.now();
        object.close();
        return { object: action, before, after: action === 'pc-close' ? object.connectionState : object.readyState, invokedAtMs, returnedAtMs: Date.now() };
      }, action);
      if (nativeClose) {
        assert.equal(nativeClose.before, action === 'pc-close' ? 'connected' : 'open');
        assert.ok((action === 'pc-close' ? ['closed'] : ['closing', 'closed']).includes(nativeClose.after));
      }
      await owner.waitForFunction(({ rowId, preservedMembership, closedMemberId }) => {
        const node = document.querySelector(`[data-message-id="${rowId}"]`);
        return ['failed', 'cancelled'].includes(node?.dataset.filePhase)
          && document.querySelector('[data-member-count]')?.textContent === (preservedMembership ? '2/6' : '1/6')
          && (!closedMemberId || window.__nativeProduct.memberStatuses.some(member => member.memberId === closedMemberId && member.isOnline === false));
      }, { rowId: ids[ownerIndex].rowId, preservedMembership: disconnected || realmLost,
        closedMemberId: action === 'page-close' ? held.observed[actorIndex].memberId : null });
      await owner.waitForFunction(({ action, native }) => {
        const s = window.__nativeProduct;
        return action === 'file-dc-close'
          ? native.channelIndexes.some(index => s.channels[index].label === 'transfer-file-v1' && s.channels[index].readyState === 'closed')
          : s.pcs[native.pcIndex]?.connectionState === 'closed' && native.channelIndexes.every(index => s.channels[index].readyState === 'closed');
      }, { action, native: oldNative[ownerIndex] });
      const terminal = await snapshot(owner, ids[ownerIndex]);
      const expectedPhase = hold === 'read' || disconnected ? 'failed' : 'cancelled';
      assert.equal(terminal.row.phase, expectedPhase);
      assert.equal(terminal.memberCount, disconnected || realmLost ? '2/6' : '1/6');
      const events = terminal.nativeEvents.filter((e) => e.atMs >= triggerAtMs);
      assert.ok(events.length > 0); assert.ok(events.every((e) => e.trusted));
      assert.ok(events.some((e) => e.target === 'channel' && e.label === 'transfer-file-v1' && e.type === 'close'));
      if (action === 'file-dc-close') {
        assert.equal(terminal.native.pcs.at(-1).connectionState, 'connected');
        assert.equal(terminal.native.channels.findLast((dc) => dc.label === 'transfer-text-v1').readyState, 'open');
        await text(source, target, stage + '-isolated-forward'); await text(target, source, stage + '-isolated-reverse');
      }
      let pagehide;
      if (realmLost) {
        if (action === 'page-close') {
          const fresh = await actor.context().newPage(); pages[pages.indexOf(actor)] = fresh; pair[actorIndex] = fresh;
          fresh.on('pageerror', (error) => errors.push(error.name));
          await fresh.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
        }
        const fresh = pair[actorIndex];
        await fresh.waitForSelector('#transfer-app[data-controller-ready=true]');
        pagehide = await fresh.evaluate(({ storageKey, action }) => {
          const storage = action === 'reload' ? sessionStorage : localStorage, value = storage.getItem(storageKey);
          storage.removeItem(storageKey); return value ? JSON.parse(value) : null;
        }, { storageKey, action });
        assert.ok(pagehide?.trusted); assert.equal(pagehide.persisted, false);
        assert.equal(pagehide.realmId, held.observed[actorIndex].realmId); assert.equal(pagehide.memberId, held.observed[actorIndex].memberId);
        assert.ok(triggerAtMs <= pagehide.atMs); assert.ok(pagehide.native.pcs.length > 0);
        assert.ok(pagehide.native.pcs.every((pc) => pc.connectionState === 'closed'));
        assert.ok(pagehide.native.channels.every((dc) => ['closing', 'closed'].includes(dc.readyState)));
        if (action === 'page-close') {
          assert.equal(pagehide.beforeUnload.length, 1); assert.equal(pagehide.beforeUnload[0].trusted, true);
          assert.ok(triggerAtMs <= pagehide.beforeUnload[0].atMs && pagehide.beforeUnload[0].atMs <= pagehide.atMs && pagehide.atMs <= pageClosed.atMs);
        }
        report.realmLosses.push({ hold, action, realmId: pagehide.realmId, memberId: pagehide.memberId, transferId,
          asyncSettlementUnobservable: true, contextCloseIsNotProductCleanup: true, pagehide });
      }
      const beforeRelease = await snapshot(owner, ids[ownerIndex]);
      const stillHeld = hold === 'read' ? beforeRelease.reads[0] : beforeRelease.calls[0];
      const stillActual = hold === 'read' ? stillHeld.actualNative : stillHeld.actualNative[hold];
      const stillExposed = hold === 'read' ? stillHeld.productExposed : stillHeld.productExposed[hold];
      assert.deepEqual([stillActual.started, stillActual.settled, stillActual.rejected, stillExposed.started, stillExposed.settled, stillExposed.rejected], [1, 1, 0, 1, 0, 0]);
      assert.equal(stillHeld.gate.heldAtMs, heldOp.gate.heldAtMs); assert.equal(stillHeld.gate.releasedAtMs, undefined);
      assert.equal(beforeRelease.realmId, held.observed[ownerIndex].realmId); assert.equal(beforeRelease.memberId, held.observed[ownerIndex].memberId);
      const releaseAtMs = await owner.evaluate((key) => { const atMs = Date.now(); window.__nativeProduct.releases[key](); return atMs; }, gateKey);
      await owner.waitForFunction(({ transferId, selectedId, rowId, hold }) => {
        const s = window.__nativeProduct, call = s.calls.find((c) => c.transferId === transferId), reads = s.reads.filter((r) => r.selectedId === selectedId);
        const settled = (op) => op.started === op.settled;
        return (hold === 'read' ? reads.length === 1 && reads.every((r) => settled(r.actualNative) && settled(r.productExposed))
          : Object.values(call.actualNative).every(settled) && Object.values(call.productExposed).every(settled))
          && !document.querySelector(`[data-message-id="${rowId}"] [data-file-hint]`)?.textContent.includes('正在清理') && s.liveStreamCount === 0;
      }, { ...ids[ownerIndex], hold });
      if (!realmLost) await actor.waitForFunction(() => window.__nativeProduct.liveStreamCount === 0
        && window.__nativeProduct.calls.every((c) => Object.values(c.actualNative).every((op) => op.started === op.settled)
          && Object.values(c.productExposed).every((op) => op.started === op.settled)));
      if (!realmLost) await actor.waitForFunction((action) => {
        const s = window.__nativeProduct;
        return action === 'file-dc-close' ? s.pcs.at(-1).connectionState === 'connected'
          && s.channels.findLast((dc) => dc.label === 'transfer-text-v1').readyState === 'open'
          && s.channels.findLast((dc) => dc.label === 'transfer-file-v1').readyState === 'closed'
          : s.pcs.at(-1).connectionState === 'closed' && s.channels.slice(-2).every((dc) => dc.readyState === 'closed');
      }, action);
      const settled = { observed: await Promise.all(pair.map((p, i) => realmLost && i === actorIndex
        ? { oldRealmUnavailable: true, asyncSettlementUnobservable: true, pagehide } : snapshot(p, ids[i]))), host: await hostState(targetPath) };
      const local = settled.observed[0], remote = settled.observed[1], finalOwner = settled.observed[ownerIndex];
      if (action === 'pc-close') {
        await source.waitForSelector('#transfer-app[data-connection=failed]');
        assert.equal(await source.locator('[data-connection-label]').textContent(), '连接失败，请退出房间后重新加入');
        assert.equal(await row(source, ids[0].rowId).getByRole('button', { name: '重试文件', exact: true }).isVisible(), false);
        assert.match(await row(source, ids[0].rowId).locator('[data-file-hint]').textContent(), /请对方退出房间后重新加入/);
      }
      const sourceObservation = local.oldRealmUnavailable ? pagehide : local, receiverObservation = remote.oldRealmUnavailable ? pagehide : remote;
      const call = receiverObservation.calls[0];
      assert.equal(receiverObservation.calls.length, 1); assert.equal(call.sinkId, held.observed[1].calls[0].sinkId);
      assert.equal(call.transferId, transferId); assert.equal(call.memberId, held.observed[1].memberId);
      const finalOp = hold === 'read' ? finalOwner.reads[0] : finalOwner.calls[0];
      const finalExposed = hold === 'read' ? finalOp.productExposed : finalOp.productExposed[hold];
      assert.ok(releaseAtMs <= finalOp.gate.releasedAtMs && finalOp.gate.releasedAtMs <= finalExposed.settledAtMs && finalExposed.settledAtMs <= finalOwner.observedAtMs);
      const businessFrames = (frames) => frames.filter((f) => ['file-accept', 'file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type));
      assert.deepEqual(businessFrames(finalOwner.frames), businessFrames(beforeRelease.frames));
      assert.ok(heldOp.gate.heldAtMs <= triggerAtMs && triggerAtMs <= beforeRelease.observedAtMs && beforeRelease.observedAtMs <= releaseAtMs);
      if (action === 'exit') {
        const exits = settled.observed[actorIndex].actions.filter((a) => a.action === 'exit' && a.atMs >= triggerAtMs);
        assert.equal(exits.length, 1); assert.equal(exits[0].trusted, true); assert.ok(exits[0].atMs <= releaseAtMs);
      }
      assert.equal(finalOwner.row.phase, terminal.row.phase); assert.equal(finalOwner.row.progress, terminal.row.progress);
      for (const s of [sourceObservation, receiverObservation]) {
        assert.deepEqual(s.unhandled, []); assert.equal(s.unexpectedDiagnostics, 0);
        assert.ok(s.diagnostics.every((d) => !d.invalidShape && Object.keys(d).sort().join(',') === 'atMs,name,stage'));
        assert.equal(s.frames.filter((f) => f.type === 'file-saved').length, 0);
        assert.ok(s.frames.filter((f) => f.direction === 'received').every((f) => f.trusted));
      }
      const count = (name) => call.actualNative[name]?.started ?? 0;
      assert.equal(count('picker'), 1); assert.equal(count('getFile'), 0); assert.equal(count('close'), hold === 'close' ? 1 : 0);
      for (const key of ['trusted', 'clickStack', 'active', 'sameRow', 'sameHint', 'sameButton', 'textComplete', 'nativeHandle']) assert.equal(call[key], true, key);
      const sent = sourceObservation.frames.filter((f) => f.direction === 'sent'), receiverSent = receiverObservation.frames.filter((f) => f.direction === 'sent');
      assert.equal(sourceObservation.reads.length, ['picker', 'createWritable'].includes(hold) ? 0 : 1);
      assert.equal(receiverSent.filter((f) => f.type === 'file-accept').length, ['picker', 'createWritable'].includes(hold) ? 0 : 1);
      assert.equal(count('createWritable'), hold === 'picker' ? 0 : 1);
      if (hold !== 'picker') { assert.equal(call.nativeStream, true); assert.equal(call.keepExistingData, false); }
      if (['picker', 'createWritable', 'read'].includes(hold)) {
        assert.equal(sent.filter((f) => ['file-binary', 'file-end'].includes(f.type)).length, 0); assert.equal(count('write'), 0);
      }
      if (hold === 'write') {
        assert.equal(count('write'), 1); assert.equal(call.actualWrittenBytes, 16361);
        assert.equal(receiverSent.filter((f) => f.type === 'file-ack').length, 0); assert.equal(sent.filter((f) => f.type === 'file-end').length, 0);
      }
      if (hold === 'close') {
        assert.deepEqual(settled.host, held.host); assert.equal(call.actualWrittenBytes, 16361);
        assert.deepEqual(sent.filter((f) => f.type === 'file-binary').map((f) => f.payloadBytes), [initial.offer.chunkBytes, 16361 - initial.offer.chunkBytes]);
        assert.deepEqual(receiverSent.filter((f) => f.type === 'file-ack').map((f) => f.writtenBytes), [16361]);
        assert.equal(sent.filter((f) => f.type === 'file-end').length, 1); assert.match(finalOwner.row.hint, /已提交.*不能/);
        assert.equal(terminal.row.hint.includes('写入已提交'), false); assert.equal(count('abort'), 0);
        assert.equal(held.observed[0].row.hint.includes('写入已提交'), false);
        if (!local.oldRealmUnavailable && local.row) assert.equal(local.row.hint.includes('写入已提交'), false);
      } else if (!remote.oldRealmUnavailable) assert.equal(count('abort'), hold === 'picker' ? 0 : 1);
      for (const s of settled.observed.filter((s) => !s.oldRealmUnavailable)) {
        assert.equal(s.liveStreams, 0);
        for (const c of s.calls) for (const ledger of ['actualNative', 'productExposed']) for (const op of Object.values(c[ledger])) {
          assert.equal(op.started, op.settled); assert.equal(op.rejected, 0);
        }
        for (const r of s.reads) { assert.equal(r.actualNative.started, r.actualNative.settled); assert.equal(r.productExposed.started, r.productExposed.settled); }
      }
      const sourceAfter = await diskHash(initial.sourcePath); assert.deepEqual(sourceAfter, initial.beforeSource);
      await capture(owner, stage + '-settled.png');
      const evidence = { hold, action, transferId, sourceId, receiverId, selectedId: selection.selectedId, sinkId: call.sinkId,
        sourcePath: initial.sourcePath, targetPath, sourceBefore: initial.beforeSource, sourceAfter, ownerIndex, actorIndex,
        preflight, before, oldNative, held, triggerAtMs, nativeClose, pageClosed, resumed, terminal, beforeRelease, releaseAtMs, settled };
      report.peerLifecycles.push(evidence); report.checks.push(stage); console.log('PASS FILE PRODUCT NATIVE: ' + stage);
      [source, target] = pair;
      await source.evaluate(() => { window.__nativeProduct.readHolds = {}; });
      await target.evaluate(() => { window.__nativeProduct.faults = {}; });
      if (disconnected) {
        for (const p of pair) await p.getByRole('button', { name: '退出房间', exact: true }).click();
        await joinRoom(source, target);
      } else if (action === 'reload') {
        await Promise.all(pair.map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
        for (const [index, page] of pair.entries()) {
          const current = await snapshot(page, ids[index]);
          assert.equal(current.memberId, held.observed[index].memberId);
          assert.equal(current.native.pcs.at(-1).connectionState, 'connected');
          assert.ok(current.native.channels.slice(-2).every(channel => channel.readyState === 'open'));
          if (index === ownerIndex) {
            assert.equal(current.native.pcs[oldNative[index].pcIndex].connectionState, 'closed');
            assert.ok(oldNative[index].channelIndexes.every(channelIndex => current.native.channels[channelIndex].readyState === 'closed'));
          }
        }
      } else {
        if (action === 'page-close') {
          const startedAtMs = Date.now();
          await owner.waitForFunction(() => window.__nativeProduct.members.length === 1
            && window.__nativeProduct.members[0] === window.__nativeProduct.memberId, null, { timeout: 150000 });
          const reclaimed = await snapshot(owner, ids[ownerIndex]);
          assert.ok(reclaimed.observedAtMs >= triggerAtMs + 120000);
          assert.equal(reclaimed.memberId, held.observed[ownerIndex].memberId);
          assert.equal(reclaimed.native.sockets.at(-1).readyState, 1);
          assert.equal(await owner.locator('[data-action=copy-code]').textContent(), oldRoomCode);
          assert.ok(!reclaimed.memberStatuses.some(member => member.memberId === held.observed[actorIndex].memberId));
          evidence.reservation = { startedAtMs, reclaimedAtMs: reclaimed.observedAtMs,
            elapsedSinceCloseMs: reclaimed.observedAtMs - triggerAtMs, members: reclaimed.members,
            healthyMemberId: reclaimed.memberId, originalRoomPreserved: true };
        }
        const peer = pair[actorIndex];
        await peer.getByLabel('房间码', { exact: true }).fill(oldRoomCode);
        await peer.getByRole('button', { name: '加入', exact: true }).click();
        await Promise.all(pair.map((p) => p.waitForSelector('#transfer-app[data-connection=connected]')));
      }
      await sample(source, target, stage + '-recovery', 4097);
      await text(target, source, stage + '-recovery-reverse');
      const recovery = report.samples.at(-1), newRoomCode = await source.locator('[data-action=copy-code]').textContent();
      assert.notEqual(recovery.transferId, transferId);
      assert.equal(recovery.call.gate, undefined); assert.equal(recovery.call.injections, undefined);
      if (disconnected) assert.notEqual(newRoomCode, oldRoomCode); else assert.equal(newRoomCode, oldRoomCode);
      const newIdentity = await Promise.all(pair.map((p) => p.evaluate(() => ({ realmId: window.__nativeProduct.realmId, memberId: window.__nativeProduct.memberId }))));
      for (let i = 0; i < 2; i++) {
        if (disconnected || i === actorIndex && action !== 'reload') assert.notEqual(newIdentity[i].memberId, held.observed[i].memberId);
        else assert.equal(newIdentity[i].memberId, held.observed[i].memberId);
        assert.equal(newIdentity[i].realmId === held.observed[i].realmId, !(realmLost && i === actorIndex));
      }
      evidence.recovery = { transferId: recovery.transferId, selectedId: recovery.selection.selectedId, sinkId: recovery.call.sinkId,
        identity: newIdentity, oldRoomCode, newRoomCode, newRoom: disconnected, selection: 'New File explicitly selected; realm/member plus scalar IDs identify ownership.',
        exactHash: true, textAckBothDirections: true };
    }
    assert.equal(report.peerLifecycles.length, 25); assert.equal(report.samples.length, 25); assert.equal(report.realmLosses.length, 10);
  }
  async function faultMatrix(source, target) {
    const cases = [
      { id: 'unsupported', unsupported: true, stage: 'receive-accept', name: 'NotSupportedError', hint: '当前浏览器不支持直接保存文件' },
      { id: 'picker-denied', fault: { picker: 'NotAllowedError' }, stage: 'receive-accept', name: 'NotAllowedError', hint: '未获得文件保存权限，请检查权限后让发送方重试' },
      { id: 'source-read', read: 'NotFoundError', stage: 'source-read', name: 'NotFoundError' },
      { id: 'create-writable', fault: { createWritable: 'NotAllowedError' }, stage: 'receive-accept', name: 'NotAllowedError', hint: '未获得文件保存权限，请检查权限后让发送方重试' },
      { id: 'write', fault: { write: 'QuotaExceededError' }, stage: 'receive-write', name: 'QuotaExceededError', hint: '可用空间或存储配额不足，请检查保存位置后让发送方重试' },
      { id: 'close', fault: { close: 'InvalidStateError' }, stage: 'receive-close', name: 'InvalidStateError' },
      { id: 'get-file', fault: { getFile: 'NotFoundError' }, stage: 'receive-get-file', name: 'NotFoundError', committed: true },
      { id: 'size-mismatch', fault: { sizeMismatch: true }, stage: 'receive-size-check', name: 'DataError', committed: true },
      { id: 'hash-mismatch', corruptEnd: true, stage: 'receive-verify', name: 'DataError' },
      { id: 'write-and-abort', fault: { write: 'QuotaExceededError', abort: 'SecurityError' }, stage: 'receive-write', name: 'AggregateError', cleanup: true },
      { id: 'cancel-and-abort', fault: { holdWrite: true, abort: 'SecurityError' }, cleanup: true, cancel: true },
    ];
    const hostState = async (file) => {
      try { return { exists: true, ...await diskHash(file) }; }
      catch (error) { if (error.code === 'ENOENT') return { exists: false }; throw error; }
    };
    for (const test of cases) {
      stage = 'fault-' + test.id;
      const initial = await offerFile(source, target, stage, 16361);
      const { sourceId, receiverId, transferId, selection } = initial;
      const targetPath = path.join(root, stage + '-target.bin'), offered = row(target, receiverId);
      const before = { host: await hostState(targetPath), diagnostics: await Promise.all([source, target].map((page) =>
        page.evaluate(() => window.__nativeProduct.diagnostics.length))) };
      await source.evaluate(({ selectedId, read, corruptEnd, transferId }) => {
        const s = window.__nativeProduct;
        if (read) s.readFaults[selectedId] = read;
        if (corruptEnd) s.corruptEnd = transferId;
      }, { selectedId: selection.selectedId, read: test.read, corruptEnd: test.corruptEnd, transferId });
      await target.evaluate(({ transferId, fault, unsupported }) => {
        const s = window.__nativeProduct; s.faults[transferId] = fault ?? {};
        if (unsupported) { s.restorePicker = window.showSaveFilePicker; delete window.showSaveFilePicker; }
      }, { transferId, fault: test.fault, unsupported: test.unsupported });
      const preflight = await prepareReceive(target, offered);
      await offered.getByRole('button', { name: '接收文件', exact: true }).click();
      if (!test.unsupported && !test.fault?.picker) await dialog('save', targetPath, stage + '-picker.png');
      let held;
      if (test.cancel) {
        await target.waitForFunction((id) => Boolean(window.__nativeProduct.releases[id]), transferId);
        held = await target.evaluate((id) => window.__nativeProduct.calls.find((c) => c.transferId === id), transferId);
        assert.equal(held.actualNative.write.started, 1); assert.equal(held.actualNative.write.settled, 1);
        assert.equal(held.productExposed.write.started, 1); assert.equal(held.productExposed.write.settled, 0);
        await offered.getByRole('button', { name: '取消传输', exact: true }).click();
        await target.evaluate((id) => window.__nativeProduct.releases[id](), transferId);
      }
      const phase = test.cancel ? 'cancelled' : 'failed';
      await Promise.all([[source, sourceId], [target, receiverId]].map(([page, rowId]) => page.waitForFunction(({ rowId, phase }) =>
        document.querySelector('[data-message-id="' + rowId + '"]')?.dataset.filePhase === phase, { rowId, phase })));
      await target.waitForFunction(({ id, cleanup }) => {
        const hint = document.querySelector('[data-message-id="' + id + '"] [data-file-hint]')?.textContent ?? '';
        return cleanup ? hint.includes('清理失败') : !hint.includes('正在清理');
      }, { id: receiverId, cleanup: test.cleanup });
      await text(source, target, stage + '-forward');
      await text(target, source, stage + '-reverse');
      const observed = await Promise.all([source, target].map((page, i) => page.evaluate(({ transferId, selectedId, diagnosticStart }) => {
        const s = window.__nativeProduct;
        return { memberId: s.memberId, calls: s.calls.filter((c) => c.transferId === transferId),
          reads: s.reads.filter((r) => r.selectedId === selectedId), frames: s.frames.filter((f) => f.transferId === transferId),
          diagnostics: s.diagnostics.slice(diagnosticStart), unexpectedDiagnostics: s.unexpectedDiagnostics,
          endInjection: s.endInjection, unhandled: s.unhandled };
      }, { transferId, selectedId: selection.selectedId, diagnosticStart: before.diagnostics[i] })));
      const [local, remote] = observed, call = remote.calls[0];
      for (const observation of observed) {
        assert.deepEqual(observation.unhandled, []); assert.equal(observation.unexpectedDiagnostics, 0);
        assert.ok(observation.diagnostics.every((d) => !d.invalidShape && Object.keys(d).sort().join(',') === 'atMs,name,stage'
          && !JSON.stringify(d).includes('private')));
        assert.equal(observation.frames.filter((f) => f.type === 'file-saved').length, 0);
        assert.ok(observation.frames.filter((f) => f.direction === 'received').every((f) => f.trusted));
      }
      if (test.stage) assert.ok((test.read ? local : remote).diagnostics.some((d) => d.stage === test.stage && d.name === test.name), test.id + ' diagnostic');
      if (test.cleanup) assert.ok(remote.diagnostics.some((d) => d.stage === 'file-cleanup' && d.name === 'SecurityError'));
      const count = (ledger, operation) => call?.[ledger][operation]?.started ?? 0;
      const preAccept = Boolean(test.unsupported || test.fault?.picker || test.fault?.createWritable);
      assert.equal(remote.calls.length, test.unsupported ? 0 : 1);
      if (test.unsupported) assert.match(await offered.locator('[data-file-hint]').textContent(), /不支持直接保存/);
      else {
        for (const key of ['trusted', 'clickStack', 'active', 'sameRow', 'sameHint', 'sameButton', 'textComplete']) assert.equal(call[key], true, key);
        for (const ledger of ['actualNative', 'productExposed']) for (const op of Object.values(call[ledger])) assert.equal(op.started, op.settled);
        assert.equal(count('actualNative', 'picker'), test.fault?.picker ? 0 : 1);
        assert.equal(count('productExposed', 'picker'), 1);
        assert.equal(count('actualNative', 'createWritable'), preAccept ? 0 : 1);
        assert.equal(count('productExposed', 'createWritable'), test.fault?.picker ? 0 : 1);
        for (const operation of ['picker', 'createWritable', 'write', 'close', 'getFile', 'abort']) {
          assert.equal(call.actualNative[operation]?.rejected ?? 0, 0);
          assert.equal(call.productExposed[operation]?.rejected ?? 0, test.fault?.[operation] && typeof test.fault[operation] === 'string' ? 1 : 0);
        }
      }
      const sent = local.frames.filter((f) => f.direction === 'sent');
      const remoteSent = remote.frames.filter((f) => f.direction === 'sent');
      const finishAttempt = Boolean(test.fault?.close || test.committed);
      assert.equal(count('actualNative', 'close'), test.committed ? 1 : 0);
      assert.equal(count('productExposed', 'close'), finishAttempt ? 1 : 0);
      assert.equal(count('actualNative', 'getFile'), test.fault?.sizeMismatch ? 1 : 0);
      assert.equal(count('productExposed', 'getFile'), test.committed ? 1 : 0);
      assert.equal(count('actualNative', 'abort'), !preAccept && !test.committed && !test.cleanup ? 1 : 0);
      assert.equal(count('productExposed', 'abort'), !preAccept && !test.committed ? 1 : 0);
      if (preAccept) {
        assert.deepEqual(local.reads, []); assert.equal(count('actualNative', 'write'), 0);
        assert.equal(remoteSent.filter((f) => f.type === 'file-accept').length, 0);
      } else {
        assert.equal(call.nativeHandle, true); assert.equal(call.nativeStream, true); assert.equal(call.keepExistingData, false);
        assert.equal(remoteSent.filter((f) => f.type === 'file-accept').length, 1);
        assert.ok(local.reads.length > 0 && local.reads.every((r) => r.selectedId === selection.selectedId
          && r.actualNative.started === r.actualNative.settled && r.productExposed.started === r.productExposed.settled));
        if (test.read) {
          assert.equal(local.reads.length, 1); assert.equal(local.reads[0].actualNative.started, 0);
          assert.equal(local.reads[0].productExposed.rejected, 1);
          assert.equal(sent.filter((f) => ['file-binary', 'file-end'].includes(f.type)).length, 0);
          assert.equal(count('actualNative', 'write'), 0);
        } else if (test.fault?.write || test.cancel) {
          assert.equal(count('actualNative', 'write'), test.cancel ? 1 : 0);
          assert.equal(count('productExposed', 'write'), 1);
          assert.equal(remoteSent.filter((f) => f.type === 'file-ack').length, 0);
          assert.equal(sent.filter((f) => f.type === 'file-end').length, 0);
        } else {
          assert.equal(call.actualWrittenBytes, 16361);
          assert.equal(remoteSent.filter((f) => f.type === 'file-ack').at(-1).writtenBytes, 16361);
          assert.equal(sent.filter((f) => f.type === 'file-end').length, 1);
          if (test.corruptEnd) {
            assert.equal(local.endInjection.actualDigest, initial.beforeSource.sha256);
            assert.equal(sent.find((f) => f.type === 'file-end').sha256, '0'.repeat(64));
          }
        }
      }
      const hint = await offered.locator('[data-file-hint]').textContent();
      if (test.hint) assert.ok(hint.includes(test.hint), test.id + ' visible save failure hint');
      assert.equal(hint.includes('未获得文件保存权限'), test.name === 'NotAllowedError');
      assert.equal(hint.includes('可用空间或存储配额不足'), test.name === 'QuotaExceededError');
      assert.equal(hint.includes('写入已提交'), Boolean(test.committed));
      const hostAfter = await hostState(targetPath), sourceAfter = await diskHash(initial.sourcePath);
      assert.deepEqual(sourceAfter, initial.beforeSource);
      if (test.committed) {
        assert.match(hint, /已提交.*不能/); assert.deepEqual(hostAfter, { exists: true, ...initial.beforeSource });
      }
      if (test.fault?.sizeMismatch) { assert.equal(call.finalSizeBytes, 16361); assert.equal(call.exposedSizeBytes, 16362); }
      await capture(target, stage + '-terminal.png');
      const evidence = { id: test.id, sourceId, receiverId, transferId, selectedId: selection.selectedId, sinkId: call?.sinkId,
        sourceMemberId: local.memberId, receiverMemberId: remote.memberId, preflight, before, hostAfter, sourcePath: initial.sourcePath,
        targetPath, sourceBefore: initial.beforeSource, sourceAfter, phase, hint, committedHint: Boolean(test.committed), held, local, remote,
        injectionBoundary: 'Method rejections occur before original call; size getter/end digest are product exposure only. No real disk-full/OS denial/OS abort-failure claim.' };
      report.faults.push(evidence); report.checks.push('fault-' + test.id); console.log('PASS FILE PRODUCT NATIVE: fault-' + test.id);
      await source.evaluate(() => { const s = window.__nativeProduct; s.readFaults = {}; s.corruptEnd = null; });
      await target.evaluate(() => { const s = window.__nativeProduct; s.faults = {}; if (s.restorePicker) { window.showSaveFilePicker = s.restorePicker; delete s.restorePicker; } });
      if (test.cleanup) {
        for (const page of [target, source]) await page.getByRole('button', { name: '退出房间', exact: true }).click();
        await joinRoom(source, target);
        const newMembers = await Promise.all([source, target].map((page) => page.evaluate(() => window.__nativeProduct.memberId)));
        assert.notEqual(newMembers[0], local.memberId); assert.notEqual(newMembers[1], remote.memberId);
        evidence.recoveryNewMembers = newMembers;
      }
      const textStart = report.texts.length;
      await sample(source, target, 'fault-' + test.id + '-recovery', 4097);
      await text(target, source, 'fault-' + test.id + '-recovery-reverse');
      const recovery = report.samples.at(-1);
      assert.notEqual(recovery.transferId, transferId);
      assert.equal(recovery.call.injections, undefined);
      evidence.recovery = { transferId: recovery.transferId, sinkId: recovery.call.sinkId, textAckBothDirections: report.texts.length === textStart + 2 };
    }
  }
  try {
    const first = await Promise.race([once(lines, 'line').then(([line]) => JSON.parse(line)),
      ownerExit.then(() => { throw new Error('Owned display failed before readiness'); })]);
    report.isolation = first;
    if (measurement) {
      compiledMeasurement = await buildFileV2Measurement(root, measurementConfiguration);
      report.measurementBuild = compiledMeasurement.evidence;
      report.environment = { node: process.version, platform: platform(), release: release(), arch: arch(),
        cpuModel: cpus()[0]?.model, logicalCpus: cpus().length, totalMemoryBytes: totalmem() };
    }
    const launchOptions = { channel: 'chrome', headless: false,
      env: { ...process.env, DISPLAY: first.display, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/transfer-native-isolated-no-bus', GTK_USE_PORTAL: '0' },
      args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--window-size=1280,900'] };
    if (measured) {
      const disk = await statfs(root);
      const memory = (await readFile('/proc/meminfo', 'utf8')).match(/^MemAvailable:\s+(\d+)\s+kB$/m);
      assert.ok(memory, 'Linux MemAvailable is required for the owned process experiment');
      report.preflight = { startedAtMs: Date.now(), expectedBrowserBudgetMs: experimentBudgetMs,
        explicitClaimsSeconds: configureContext ? null : measuredClaimsSeconds, requestedClaimsSeconds: measuredClaimsSeconds,
        authorizationRefreshExpected: allowAuthorizationRefresh,
        productLeaseSeconds: 3600, availableMemoryBytes: Number(memory[1]) * 1024,
        freeMemoryBytes: freemem(), availableDiskBytes: disk.bavail * disk.bsize,
        plannedFixtureDiskBytes: measurement ? measurementConfiguration.sizeBytes * (2 * measurementConfiguration.recipientCount + 1) + 512 * 1024 ** 2 : 512 * 1024 ** 2, exclusiveDisplay: first.display,
        contention: process.env.TRANSFER_FILE_MEASUREMENT_CONTEXT
          ?? 'One owned file experiment. Other desktop and system activity is outside the owned process set.' };
      assert.ok(report.preflight.availableMemoryBytes > 1024 ** 3);
      report.preflight.requiredAdditionalDiskBytes = measurement
        ? measurementConfiguration.sizeBytes * (2 * measurementConfiguration.recipientCount + Number(!measurementConfiguration.sourceFilePath)) + 512 * 1024 ** 2
        : report.preflight.plannedFixtureDiskBytes;
      assert.ok(report.preflight.availableDiskBytes > report.preflight.requiredAdditionalDiskBytes);
      launchOptions.args.push('--remote-debugging-port=0');
      server = await chromium.launchServer(launchOptions);
      const browserRoot = await processIdentity(server.process().pid, 'browser');
      assert.ok(browserRoot);
      const args = (await readFile(`/proc/${browserRoot.pid}/cmdline`, 'utf8')).split('\0');
      const profile = args.find(argument => argument.startsWith('--user-data-dir='))?.slice(16);
      assert.ok(profile);
      report.resources = { browserRoot, profile, displayProcess: await processIdentity(displayOwner.pid, 'Node-driver') };
      sampler = await startTransferProcessSampler(path.join(root, 'process-samples'), [await processIdentity(process.pid, 'Node-driver'), ...runtimeRoots, browserRoot]);
      report.resources.sampler = sampler.identity;
      report.registration = sampler.registration;
      report.sampling = { samples: 0, ownedIncompleteSamples: 0, rawIncompleteSamples: 0, memoryMissing: 0, ioMissing: 0, cpuMissing: 0,
        targetPeriodMs: 1000, maxCycleMs: 0, boundary: 'Serialized awaited /proc samples. Gaps and disappearing identities remain in raw ledgers.' };
      const [debuggingPort] = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n');
      assert.match(debuggingPort, /^\d+$/);
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${debuggingPort}`, { isLocal: true });
      report.preflight.sourceSelection = 'Direct local filesystem paths through the owned CDP browser connection';
      await meshSample('registered');
    } else browser = await chromium.launch(launchOptions);
    for (const sub of (sixEndpoints ? ['native-a', 'native-b', 'native-c', 'native-d', 'native-e', 'native-f'] : scenario === 'root-retired-incoming' ? ['native-a', 'native-b', 'native-c', 'native-d'] : (['narrow-ui-dark-320', 'narrow-ui-dark-390', 'narrow-ui-light-320', 'narrow-ui-light-390', 'multi-target', 'owner-cross-room', 'owner-soft-navigation', 'owner-reload', 'owner-page-close', 'root-bidirectional', 'root-retired-incoming'].includes(scenario) ? ['native-a', 'native-b', 'native-c'] : ['native-a', 'native-b']))) {
      const lifetimeSeconds = measured ? measuredClaimsSeconds : scenario === 'peer-lifecycle' ? 1800 : 900;
      const token = await signed({ sub, exp: Math.floor(Date.now() / 1000) + lifetimeSeconds });
      if (measured || scenario === 'peer-lifecycle') {
        const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
        const budgetMs = measured ? report.preflight.expectedBrowserBudgetMs : 1500000;
        assert.ok(claims.exp * 1000 - Date.now() > (allowAuthorizationRefresh ? 120000 : budgetMs));
        report.authorizations ??= [];
        report.authorizations.push({ subject: sub, exp: claims.exp, issuedAtMs: Date.now(), defaultLifetimeSeconds: configureContext ? null : 300,
          explicitLifetimeSeconds: configureContext && Number.isInteger(claims.iat) ? claims.exp - claims.iat : lifetimeSeconds,
          requestedLifetimeSeconds: lifetimeSeconds, productLeaseSeconds: 3600,
          subjectKind: configureContext ? 'client-alias' : 'fixture-subject',
          credentialSubjectSha256: createHash('sha256').update(claims.sub).digest('hex'),
          credentialIssuedAtSeconds: claims.iat ?? null, actualLifetimeSeconds: Number.isInteger(claims.iat) ? claims.exp - claims.iat : null });
      }
      const context = await browser.newContext({ viewport: narrowUi ? { width: narrowUi.width, height: narrowUi.height } : { width: 1280, height: 820 },
        extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token } });
      contexts.push(context);
      if (configureContext) await configureContext(context, { token, clientAlias: sub });
      context.on('page', page => page.on('dialog', async dialog => {
        assert.ok(['confirm', 'beforeunload'].includes(dialog.type()));
        if (dialog.type() === 'confirm') assert.equal(dialog.message(), '仍有文件传输或资源清理未完成，离开会取消传输。确定离开？');
        (report.leaveDialogs ??= []).push({ type: dialog.type(), accepted: true });
        await dialog.accept();
      })); context.setDefaultTimeout(20000);
      await context.addInitScript({ content: `(${installFileVisibilityProbe})();\n${measurement ? compiledMeasurement.observerScript : `(${observeNativeProduct})(${JSON.stringify(scenario)});`}` });
      if (measurement) await context.route(`${base}${compiledMeasurement.assetPath}`, route => route.fulfill({ contentType: 'text/javascript', body: compiledMeasurement.productScript }));
      if (mesh) await context.addInitScript({ content: fileMeshObservationScript });
      if (narrowUi) await context.addInitScript({ content: `localStorage.setItem('rs-theme', ${JSON.stringify(narrowUi.theme)});(${installNativeFileUiObservation})();` });
      const page = await context.newPage(); pages.push(page); page.on('pageerror', (error) => errors.push(error.name));
      await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#transfer-app[data-controller-ready=true]');
      assert.equal(await page.evaluate(() => window.__nativeProduct.nativePickerAvailable), true);
    }
    if (measurement) report.environment.browser = browser.version();
    if (measured) {
      sampleWorker = (async () => {
        while (!samplingStopped) {
          const started = performance.now();
          await meshSample('periodic');
          report.sampling.maxCycleMs = Math.max(report.sampling.maxCycleMs, performance.now() - started);
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      })().catch(error => { report.sampling.failure = error.message; });
    }
    stage = 'join'; const [a, b] = pages;
    await a.getByRole('button', { name: '创建房间', exact: true }).click();
    await a.waitForSelector('#transfer-app[data-screen=chat]');
    const code = await a.locator('[data-action=copy-code]').textContent();
    await b.getByLabel('房间码', { exact: true }).fill(code);
    await b.getByRole('button', { name: '加入', exact: true }).click();
    await Promise.all([a, b].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
    if (measurement) {
      for (const page of pages.slice(2)) {
        await page.getByLabel('房间码', { exact: true }).fill(code);
        await page.getByRole('button', { name: '加入', exact: true }).click();
        await page.waitForSelector('#transfer-app[data-screen=chat]');
      }
      await Promise.all(pages.map(page => page.waitForFunction(count =>
        document.querySelector('[data-member-count]')?.textContent === `${count}/6`
        && document.querySelector('#transfer-app')?.dataset.connection === 'connected'
        && window.__nativeProduct.pcs.filter(pc => pc.connectionState === 'connected').length === count - 1,
      pages.length)));
      if (measurementConfiguration.requireLeaseRotation) {
        report.initialLease = await Promise.all(pages.map(page => page.evaluate(() => window.__nativeProduct.captureLeaseBaseline())));
      }
      await verifyFileV2Measurement({ pages, report, root, row, fixture, diskHash, prepareReceive, capture, dialog,
        setStage: value => { stage = value; }, configuration: measurementConfiguration });
    } else if (mesh) {
      await verifyFileMeshNative({ pages, report, root, row, offerFile, fixture, diskHash, prepareReceive, capture, dialog, verifyNativeWindow,
        setStage: value => { stage = value; }, mode: scenario.slice('mesh-'.length) });
    } else if (narrowUi) {
      await verifyNativeFileUi({ source: a, good: b, target: pages[2], report, root, row, fixture, diskHash, prepareReceive, capture, dialog, verifyNativeWindow, setStage: (value) => { stage = value; }, ui: narrowUi });
    } else if (scenario === 'multi-target') {
      await multiTargetMatrix(a, b, pages[2]);
    } else if (scenario === 'multi-attachment') {
      await multiAttachmentMatrix(a, b);
    } else if (scenario === 'root-retired-incoming') {
      await rootRetiredIncomingBarrier(a, b, pages[2], pages[3]);
    } else if (scenario === 'root-bidirectional') {
      await rootBidirectionalBarrier(a, b, pages[2]);
    } else if (scenario === 'owner-page-close') {
      await ownerRealmLossMatrix(a, b, pages[2], 'page-close');
    } else if (scenario === 'owner-reload') {
      await ownerRealmLossMatrix(a, b, pages[2]);
    } else if (scenario === 'owner-soft-navigation') {
      await ownerCrossRoomMatrix(a, b, pages[2], true);
    } else if (scenario === 'owner-cross-room') {
      await ownerCrossRoomMatrix(a, b, pages[2]);
    } else if (scenario === 'peer-lifecycle') {
      await peerLifecycleMatrix(a, b);
    } else if (scenario === 'active-cancel') {
      await activeCancellationMatrix(a, b);
    } else if (scenario === 'faults') {
      await faultMatrix(a, b);
    } else if (scenario === 'cancel') {
      await cancellation(a, b, 'a-to-b-reject', 'reject');
      await cancellation(b, a, 'b-to-a-gtk-cancel', 'cancel');
    } else {
      for (const [from, to, direction] of [[a, b, 'a-to-b'], [b, a, 'b-to-a']]) {
        const chunk = await sample(from, to, `${direction}-one`, 1);
        for (const [name, size] of [['zero', 0], ['below', chunk - 1], ['equal', chunk], ['above', chunk + 1], ['multi-16mib', 16 * 1024 * 1024]]) {
          await sample(from, to, `${direction}-${name}`, size, chunk);
        }
      }
      await simultaneousSuccess(a, b);
    }
    stage = 'cleanup';
    for (const page of pages) if (await page.getByRole('button', { name: '退出房间', exact: true }).isVisible()) await page.getByRole('button', { name: '退出房间', exact: true }).click();
    await Promise.all(pages.map((page) => page.waitForFunction(() => window.__nativeProduct.pcs.every((pc) => pc.connectionState === 'closed')
      && window.__nativeProduct.channels.every((channel) => channel.readyState === 'closed') && window.__nativeProduct.sockets.every((socket) => socket.readyState === WebSocket.CLOSED))));
    report.cleanup = await Promise.all(pages.map((page) => page.evaluate(() => ({ pcsClosed: window.__nativeProduct.pcs.every((pc) => pc.connectionState === 'closed'),
      channelsClosed: window.__nativeProduct.channels.every((channel) => channel.readyState === 'closed'), socketsClosed: window.__nativeProduct.sockets.every((socket) => socket.readyState === WebSocket.CLOSED),
      unhandled: window.__nativeProduct.unhandled }))));
    assert.deepEqual(errors, []); for (const item of report.cleanup) assert.deepEqual(item.unhandled, []);
    if (measurement) {
      report.measurement.postExitDiagnostics = await Promise.all(pages.map(page => page.evaluate(() => ({
        diagnostics: window.__nativeProduct.diagnostics, unexpectedDiagnostics: window.__nativeProduct.unexpectedDiagnostics,
        unhandled: window.__nativeProduct.unhandled, liveStreams: window.__nativeProduct.liveStreamCount }))));
      for (const state of report.measurement.postExitDiagnostics) {
        assert.deepEqual(state.diagnostics, []); assert.equal(state.unexpectedDiagnostics, 0);
        assert.deepEqual(state.unhandled, []); assert.equal(state.liveStreams, 0);
      }
    }
    if (scenario === 'multi-attachment') {
      report.multiAttachments.postExitDiagnostics = await Promise.all(pages.map((page) => page.evaluate(() => ({
        diagnostics: window.__nativeProduct.diagnostics, unexpectedDiagnostics: window.__nativeProduct.unexpectedDiagnostics,
        unhandled: window.__nativeProduct.unhandled, liveStreams: window.__nativeProduct.liveStreamCount }))));
      for (const state of report.multiAttachments.postExitDiagnostics) {
        assert.deepEqual(state.diagnostics, []); assert.equal(state.unexpectedDiagnostics, 0);
        assert.deepEqual(state.unhandled, []); assert.equal(state.liveStreams, 0);
      }
    }
    if (scenario === 'multi-target') {
      report.multiTarget.postExitDiagnostics = await Promise.all(pages.map((page) => page.evaluate(() => ({
        diagnostics: window.__nativeProduct.diagnostics, unexpectedDiagnostics: window.__nativeProduct.unexpectedDiagnostics,
        unhandled: window.__nativeProduct.unhandled, liveStreams: window.__nativeProduct.liveStreamCount }))));
      assert.deepEqual(report.multiTarget.postExitDiagnostics, report.multiTarget.postCloseDiagnostics.map(({ memberId, ...state }) => state));
    }
    report.passed = true;
  } catch (error) {
    failure = error; report.failure = { stage, name: error.name, ...(measured ? { message: error.message, stack: error.stack } : {}), assertionLine: Number(error.stack?.match(/transfer-file-product-native-browser\.mjs:(\d+)/)?.[1]) || undefined };
    report.failureState = await Promise.all(pages.map(async (page) => page.evaluate(() => ({
      screen: document.querySelector('#transfer-app')?.dataset.screen, connection: document.querySelector('#transfer-app')?.dataset.connection,
      selected: window.__nativeProduct.selected, reads: window.__nativeProduct.reads, diagnostics: window.__nativeProduct.diagnostics,
      inputEvents: window.__nativeProduct.inputEvents, calls: window.__nativeProduct.calls, memberId: window.__nativeProduct.memberId,
      rows: [...document.querySelectorAll('[data-message-id][data-file-phase]')].map((n) => ({ id: n.dataset.messageId, phase: n.dataset.filePhase })),
      frames: window.__nativeProduct.frames, unhandled: window.__nativeProduct.unhandled,
      measurement: window.__nativeProduct.snapshot?.(),
    })).catch(() => ({ unavailable: true }))));
  } finally {
    const bounded = async (work, name, ms = 10000) => {
      let timer;
      try { return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(name), { name: 'TimeoutError' })), ms); })]); }
      finally { clearTimeout(timer); }
    };
    report.cleanupErrors = [];
    const cleanup = async (name, work) => { try { return await bounded(work, name); } catch (error) { report.cleanupErrors.push({ stage: name, name: error.name }); } };
    report.finallyNativeCleanup = [];
    for (const page of pages) {
      try {
        const allowed = mesh ? [] : narrowUi ? report.expectedFinallySinks ?? [] : scenario === 'multi-target' ? [] : scenario === 'multi-attachment' ? [] : ['active-cancel', 'peer-lifecycle', 'owner-cross-room', 'owner-soft-navigation', 'owner-reload', 'owner-page-close', 'root-bidirectional', 'root-retired-incoming'].includes(scenario) ? report.expectedFinallySinks ?? [] : undefined;
        const result = await bounded(page.evaluate((allowed) => window.__nativeProduct.forceCleanup(allowed), allowed), 'original-native-abort');
        if (narrowUi) result.createdMemberId = await page.evaluate(() => window.__nativeProduct.memberId);
        report.finallyNativeCleanup.push(result);
        if (result.liveStreamsRemaining || result.operations.some((op) => op.started !== op.settled || op.rejected)) {
          report.cleanupErrors.push({ stage: 'original-native-abort', name: 'Error' });
        }
      }
      catch (error) { report.cleanupErrors.push({ stage: 'original-native-abort', name: error.name }); }
    }
    if (scenario === 'active-cancel' && report.passed) {
      const expected = report.activeCancellations.filter((c) => c.cleanup).map((c) => ({ sinkId: c.sinkId, transferId: c.transferId }));
      const actual = report.finallyNativeCleanup.flatMap((c) => c.operations).map(({ sinkId, transferId }) => ({ sinkId, transferId }));
      try { assert.deepEqual(actual, expected); report.finallyWhitelist = { expected, actual, exactMatch: true }; }
      catch { report.cleanupErrors.push({ stage: 'original-native-abort-whitelist', name: 'AssertionError' }); }
    }
    if (['peer-lifecycle', 'owner-soft-navigation', 'owner-reload', 'owner-page-close'].includes(scenario) && report.passed) {
      const actual = report.finallyNativeCleanup.flatMap((c) => c.operations);
      try { assert.deepEqual(actual, []); report.finallyWhitelist = { expected: [], actual, exactMatch: true }; }
      catch { report.cleanupErrors.push({ stage: 'original-native-abort-whitelist', name: 'AssertionError' }); }
    }
    if (['owner-cross-room', 'root-bidirectional', 'root-retired-incoming'].includes(scenario) && report.passed) {
      const actual = report.finallyNativeCleanup.flatMap((c) => c.operations).map(({ memberId, transferId, sinkId }) => ({ memberId, transferId, sinkId }));
      try { assert.deepEqual(actual, report.expectedFinallySinks); report.finallyWhitelist = { expected: report.expectedFinallySinks, actual, exactMatch: true }; }
      catch { report.cleanupErrors.push({ stage: 'original-native-abort-whitelist', name: 'AssertionError' }); }
    }
    if (scenario === 'multi-attachment' && report.passed) {
      const actual = report.finallyNativeCleanup.flatMap((c) => c.operations);
      try { assert.deepEqual(actual, []); report.finallyWhitelist = { expected: [], actual, exactMatch: true }; }
      catch { report.cleanupErrors.push({ stage: 'original-native-abort-whitelist', name: 'AssertionError' }); }
    }
    if (scenario === 'multi-target' && report.passed) {
      const actual = report.finallyNativeCleanup.flatMap((c) => c.operations);
      try { assert.deepEqual(actual, []); report.finallyWhitelist = { expected: [], actual, exactMatch: true }; }
      catch { report.cleanupErrors.push({ stage: 'original-native-abort-whitelist', name: 'AssertionError' }); }
    }
    if (narrowUi && report.passed) {
      const actual = report.finallyNativeCleanup.flatMap((c) => c.operations.map(({ transferId, sinkId }) => ({ memberId: c.createdMemberId, transferId, sinkId })));
      try { assert.deepEqual(actual, report.expectedFinallySinks); report.finallyWhitelist = { expected: report.expectedFinallySinks, actual, exactMatch: true }; }
      catch { report.cleanupErrors.push({ stage: 'original-native-abort-whitelist', name: 'AssertionError' }); }
    }
    samplingStopped = true;
    if (sampleWorker) {
      try { await bounded(sampleWorker, 'mesh-sampling-worker'); }
      catch (error) {
        report.sampling.failure = error.message;
        sampler.fail(error); sampler.child.kill('SIGTERM');
        await cleanup('mesh-sampler-forced-exit', sampler.exited);
      }
    }
    if (sampler) await cleanup('final-live-sample', meshSample('before-browser-close'));
    for (const context of contexts) await cleanup('context-close', context.close());
    if (server) await cleanup('browser-server-close', server.close());
    else if (browser) await cleanup('browser-close', browser.close());
    if (sampler) {
      try {
        const deadline = performance.now() + 5000;
        do {
          report.exitSample = await bounded(sampler.request('sample', { progress: { phase: 'cleanup', boundary: 'browser-exited', atMs: performance.now(), realms: [] } }), 'browser-tree-sample');
          if (report.exitSample.browserIdentities.length === 0) break;
          await new Promise(resolve => setTimeout(resolve, 100));
        } while (performance.now() < deadline);
        report.resources.browserTreeExited = report.exitSample.browserIdentities.length === 0;
      } catch (error) {
        report.cleanupErrors.push({ stage: 'browser-tree-exit', name: error.name });
        sampler.fail(error); sampler.child.kill('SIGTERM');
      }
      report.samplerStop = await cleanup('mesh-sampler-stop', sampler.stop());
      if (!report.samplerStop) { sampler.child.kill('SIGTERM'); await cleanup('mesh-sampler-exit', sampler.exited); }
      const remaining = await cleanup('browser-root-postcheck', processIdentity(report.resources.browserRoot.pid, 'browser'));
      report.resources.browserRootExited = remaining === undefined ? null : !remaining || remaining.startTicks !== report.resources.browserRoot.startTicks;
      if (report.resources.browserRootExited && report.resources.browserTreeExited) {
        await cleanup('profile-remove', rm(report.resources.profile, { recursive: true, force: true }));
        try { await stat(report.resources.profile); report.resources.profileRemoved = false; }
        catch (error) { report.resources.profileRemoved = error.code === 'ENOENT'; }
      }
      if (!report.samplerStop?.transportComplete || !report.resources.browserRootExited || !report.resources.browserTreeExited
        || !report.resources.profileRemoved || report.sampling.failure) report.cleanupErrors.push({ stage: 'mesh-resource-receipt', name: 'Error' });
      if (report.passed && report.finallyNativeCleanup.some(item => item.operations.length || item.liveStreamsRemaining)) {
        report.cleanupErrors.push({ stage: 'mesh-unexpected-finally-abort', name: 'Error' });
      }
    }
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
