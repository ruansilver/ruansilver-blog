import { mountTransferPage as mountProductPage } from '../../src/lib/transfer/transfer-controller.ts';
import { installTransferProductMeasurement } from './transfer-product-measurement.mjs';
import { transferMeasurementFrame } from './transfer-measurement-summary.mjs';

// This module is substituted for the controller import only in the verification
// copy of the complete Astro bootstrap. Production never imports this module.
const sources = new Array(32).fill(null);
const directions = new Array(9).fill(null);
// Match the authority bound, including peers retained by retiring directions.
const peers = new Array(14).fill(null);
const retiringPeers = new WeakSet();
const blobSources = new WeakMap(), streamHandles = new WeakMap(), selectedFiles = new WeakSet();
const originals = [];
const installedDescriptors = [];
const calibration = window.__transferProcessCalibration === true;
const delayCase = window.__transferProcessDelayCase;
const ackDelayMs = delayCase?.ackDelayMs ?? (calibration ? 0 : 30);
const writeDelayMs = delayCase?.writeDelayMs ?? 0;
if (![ackDelayMs, writeDelayMs].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 100)) {
  throw new TypeError('Expected explicit bounded measurement delays');
}
const nativeCloseTiming = { invokedAtMs: null, settledAtMs: null, status: null };
const nativeGetFileTiming = {};
const feedbackUpperMs = [0, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 5000, Infinity];
let fileTiming = null, textTiming = null;
let statsReadAtMs = -Infinity, statsBusy = false;
function fileProgress() {
  return directions.filter(Boolean).map(({ transfer: t }) => ({ transferId: t.offer.transferId,
    direction: t.direction, state: t.state, live: t.live, sizeBytes: t.offer.sizeBytes, writtenBytes: t.writtenBytes }));
}
const counts = { selections: 0, trustedSelections: 0, draftSources: 0, sameFileSources: 0,
  sourceReads: 0, nativeReads: 0, nativeSlices: 0, picker: 0, createWritable: 0,
  nativeWrite: 0, nativeClose: 0, nativeGetFile: 0, nativeAbort: 0,
  writeContinuations: 0, finishContinuations: 0, originalPromises: 0,
  originalCalls: 0, mounts: 0, cleanupCalls: 0, failures: 0, unhandled: 0,
  uiTextSubmits: 0, textSequences: 0, textNativeSend: 0, textNativeAck: 0,
  ackScheduledBeforeActual: 0, ackNativeSend: 0, installations: 0, sentinelRestores: 0,
  retiredPeers: 0, socketsCreated: 0, socketsClosed: 0, mountAborts: 0 };
const lifecycle = { sequence: 0, lastMount: 0, lastAbort: 0, lastTeardown: 0,
  lastLowerRestore: 0, lastSentinelRestore: 0, lastInstallation: 0, teardownMount: null };
const guardKey = Symbol.for('ruansilver.verify.product-measurement');
let firstAck = null;
let exact = true, activation = true, invocation = null, saveSignal = null;
let selected = [], mountOwner = null, mountSignal = null, memberId = null;
let restored = false, firstFailure = null, socket = null, approvedCancellation = null, measurement = null;
let reinstallationFailed = false;
let resumeBaseline = null;
const resumeAcceptances = new Array(32).fill(null);
let resumeAcceptanceCount = 0;
const timerScheduling = { scheduled: 0, rearmed: 0, fired: 0, cancelled: 0, pending: 0, peakPending: 0 };
function scheduleAtMinimum(callback, delayMs) {
  const deadlineAtMs = performance.now() + delayMs;
  const slot = { callback, handle: null, live: true };
  timerScheduling.scheduled++; timerScheduling.pending++;
  timerScheduling.peakPending = Math.max(timerScheduling.peakPending, timerScheduling.pending);
  function fire() {
    if (!slot.live) return;
    slot.handle = null;
    const remainingMs = deadlineAtMs - performance.now();
    if (remainingMs > 0) {
      timerScheduling.rearmed++;
      try { slot.handle = window.setTimeout(fire, Math.max(1, Math.ceil(remainingMs))); }
      catch {
        slot.live = false; slot.callback = null;
        timerScheduling.pending--; timerScheduling.cancelled++;
        requireExact(false, 'minimum-timer-rearm');
      }
      return;
    }
    const invoke = slot.callback;
    slot.live = false; slot.callback = null;
    timerScheduling.pending--; timerScheduling.fired++;
    invoke();
  }
  try { slot.handle = window.setTimeout(fire, delayMs); }
  catch (error) {
    slot.live = false; slot.callback = null; timerScheduling.pending--;
    throw error;
  }
  return slot;
}
function cancelMinimumTimer(slot) {
  if (!slot.live) return;
  slot.live = false; slot.callback = null;
  timerScheduling.pending--; timerScheduling.cancelled++;
  window.clearTimeout(slot.handle); slot.handle = null;
}

function requireExact(value, reason) {
  if (value) return;
  exact = false;
  counts.failures++;
  if (firstFailure !== null) return;
  firstFailure = reason;
  try { measurement?.stop(); } catch { counts.failures++; }
}
function sameDescriptor(actual, expected) {
  return !!actual && ['value', 'get', 'set', 'writable', 'enumerable', 'configurable'].every(key => actual[key] === expected[key]);
}
function replace(target, name, observe) {
  while (!Object.hasOwn(target, name)) target = Object.getPrototypeOf(target);
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  const wrapper = function (...args) {
    const invokedAtMs = performance.now();
    const result = Reflect.apply(descriptor.value, this, args);
    try { observe(this, args, result, invokedAtMs); }
    catch { requireExact(false, 'native-observer'); }
    return result;
  };
  Object.defineProperty(target, name, { ...descriptor, value: wrapper });
  originals.push({ target, name, descriptor, wrapper });
}
replace(Blob.prototype, 'slice', (file, args, blob) => {
  if (invocation?.name !== 'source-read') return;
  requireExact(file === invocation.context.file && args[0] === invocation.context.offset
    && args[1] === invocation.context.offset + invocation.context.length, 'native-slice-lineage');
  blobSources.set(blob, invocation.readToken);
  counts.nativeSlices++;
});
replace(Blob.prototype, 'arrayBuffer', (blob, _args, promise) => {
  const lineage = blobSources.get(blob);
  if (!lineage) return;
  requireExact(invocation?.name === 'source-read' && lineage === invocation.readToken, 'native-read-lineage');
  if (invocation) invocation.nativePromise = promise;
  counts.nativeReads++;
});
replace(window, 'showSaveFilePicker', () => {
  requireExact(invocation?.name === 'save-open' && saveSignal === invocation.context.signal, 'picker-signal');
  activation &&= navigator.userActivation.isActive;
  counts.picker++;
});
replace(FileSystemFileHandle.prototype, 'createWritable', () => { counts.createWritable++; });
replace(FileSystemFileHandle.prototype, 'getFile', (handle, _args, promise, invokedAtMs) => {
  counts.nativeGetFile++;
  if (!calibration) return;
  const owner = directions.find(direction => direction?.handle === handle);
  requireExact(owner?.transfer.live && owner.transfer.state === 'saving', 'native-getFile-owner');
  const measured = measurement.snapshot().directions.owners.find(item => item.identity.transferId === owner.transfer.offer.transferId);
  Object.assign(nativeGetFileTiming, { identity: { ...measured.identity }, ordinal: counts.nativeGetFile,
    processRealmId: window.__transferProcessRealmId, timeOrigin: performance.timeOrigin,
    invokedAtMs, settledAtMs: null, status: 'pending' });
  promise.then(() => { nativeGetFileTiming.settledAtMs = performance.now(); nativeGetFileTiming.status = 'resolved'; },
    () => { nativeGetFileTiming.settledAtMs = performance.now(); nativeGetFileTiming.status = 'rejected'; });
});
replace(FileSystemWritableFileStream.prototype, 'write', (stream, args) => {
  const owner = directions.find(direction => direction?.stream === stream);
  const pending = owner?.pendingWrite;
  let lineage;
  if (writeDelayMs === 0) {
    lineage = owner?.transfer === invocation?.context.transfer && invocation?.name === 'save-write'
      && args[0] !== invocation.context.bytes && args[0]?.byteLength === invocation.context.bytes.byteLength;
  } else {
    const lower = pending && measurement.snapshot().save.owners.find(item =>
      Object.keys(pending.identity).every(key => key === 'generation' || item.identity[key] === pending.identity[key])
      && item.generation === pending.identity.generation);
    lineage = invocation === null && owner?.transfer.live && owner.transfer.direction === 'receive'
      && owner.transfer.state === 'transferring' && !owner.signal.aborted && pending && !pending.nativeInvoked
      && !pending.inputs.has(args[0]) && args[0]?.byteLength === pending.sizeBytes
      && lower?.live && lower.bound && lower.phase === 'calling' && lower.pendingDelay === 1
      && lower.pendingPublic === 1 && lower.knownNativePending === 1;
    if (pending) pending.nativeInvoked = true;
  }
  requireExact(lineage && streamHandles.get(stream) === owner?.handle
    && args.length === 1 && args[0] instanceof Uint8Array, 'native-write-lineage');
  counts.nativeWrite++;
});
replace(FileSystemWritableFileStream.prototype, 'close', (stream, _args, promise, invokedAtMs) => {
  const owner = directions.find(direction => direction?.transfer === invocation?.context.transfer);
  requireExact(owner?.stream === stream && streamHandles.get(stream) === owner?.handle && invocation?.name === 'save-close', 'native-close-lineage');
  counts.nativeClose++;
  if (window.__transferProcessMeasurement === true) {
    if (window.__transferProcessCalibration === true) {
      const measured = measurement.snapshot().directions.owners.find(item => item.identity.transferId === owner.transfer.offer.transferId);
      nativeCloseTiming.ordinal = counts.nativeClose;
      nativeCloseTiming.identity = { ...measured.identity };
      nativeCloseTiming.processRealmId = window.__transferProcessRealmId;
      nativeCloseTiming.timeOrigin = performance.timeOrigin;
    }
    nativeCloseTiming.invokedAtMs = invokedAtMs;
    nativeCloseTiming.settledAtMs = null;
    nativeCloseTiming.status = 'pending';
    promise.then(() => { nativeCloseTiming.settledAtMs = performance.now(); nativeCloseTiming.status = 'resolved'; },
      () => { nativeCloseTiming.settledAtMs = performance.now(); nativeCloseTiming.status = 'rejected'; });
  }
});
replace(FileSystemWritableFileStream.prototype, 'abort', () => { counts.nativeAbort++; });
replace(RTCDataChannel.prototype, 'send', (channel, args, _result, invokedAtMs) => {
  if (calibration) {
    const metadata = transferMeasurementFrame(channel, args[0]);
    if (fileTiming?.transferId === metadata.transferId) {
      const key = { 'file-offer': 'nativeOfferAtMs', 'file-accept': 'nativeAcceptAtMs', 'file-saved': 'nativeSavedAtMs' }[metadata.type];
      if (key) fileTiming[key] = invokedAtMs;
    }
    if (metadata.type === 'file-chunk' && fileTiming?.transferId === metadata.transferId) {
      fileTiming.firstChunkInvokedAtMs ??= invokedAtMs;
      fileTiming.firstChunkAtMs ??= performance.now();
      fileTiming.chunks++;
      fileTiming.pendingChunk = { expectedBytes: metadata.offsetBytes + metadata.bytes - 28, nativeAtMs: invokedAtMs };
    }
  }
  if (typeof args[0] !== 'string' || args[0].length > 32768) return;
  let frame;
  try { frame = JSON.parse(args[0]); } catch { return; }
  if (frame.type === 'text' || frame.type === 'text-ack') {
    requireExact(peers.some(peer => peer?.channel === channel), 'native-text-channel');
    if (frame.type === 'text') requireExact(invocation?.name === 'text-send'
      && invocation.context.channel === channel && invocation.context.sequence === frame.sequence, 'native-text-sequence');
    counts[frame.type === 'text' ? 'textNativeSend' : 'textNativeAck']++;
    if (calibration && frame.type === 'text') {
      requireExact(textTiming?.sequence === frame.sequence, 'calibration-text-sequence');
      textTiming.nativeAtMs = invokedAtMs;
      textTiming.peerId = peers.find(peer => peer?.channel === channel)?.id;
    }
  }
  if (frame.type === 'file-ack') {
    const owner = directions.find(direction => direction?.transfer.offer.transferId === frame.transferId);
    requireExact(peers.some(peer => peer?.fileChannel === channel) && owner?.transfer.live
      && owner.transfer.direction === 'receive' && owner.transfer.writtenBytes === frame.writtenBytes
      && (ackDelayMs === 0 ? invocation?.name === 'file-send'
        && invocation.context.channel === channel && invocation.context.data === args[0] : invocation === null), 'original-native-ACK-stack');
    counts.ackNativeSend++;
    if (ackDelayMs === 0) firstAck ??= { transferId: frame.transferId, writtenBytes: frame.writtenBytes,
      scheduledAtMs: null, scheduled: 0, actualSucceeded: 0, nativeSucceeded: counts.ackNativeSend, nativeAtMs: performance.now() };
    if (firstAck?.transferId === frame.transferId && firstAck.writtenBytes === frame.writtenBytes) {
      firstAck.nativeAtMs = performance.now();
    }
  }
});
const socketDescriptor = Object.getOwnPropertyDescriptor(window, 'WebSocket');
const socketWrapper = new Proxy(socketDescriptor.value, { construct(target, args) {
  const result = Reflect.construct(target, args, target);
  requireExact(socket === null || socket.readyState === WebSocket.CLOSED
    || socket.readyState === WebSocket.CLOSING, 'single-room-socket');
  socket = result;
  const socketGeneration = ++counts.socketsCreated;
  result.addEventListener('close', () => { counts.socketsClosed++; }, { once: true });
  result.addEventListener('message', ({ data }) => {
    let frame;
    try { frame = JSON.parse(data); } catch { return; }
    if (!frame || !['join-accepted', 'resume-accepted'].includes(frame.type)) return;
    const slot = resumeAcceptanceCount++;
    requireExact(slot < resumeAcceptances.length, 'resume-metadata-capacity');
    if (slot >= resumeAcceptances.length) return;
    resumeAcceptances[slot] = { type: frame.type, socketGeneration, memberId: frame.memberId,
      rtcGeneration: frame.members?.find(member => member.memberId === frame.memberId)?.rtcGeneration ?? null,
      leaseExpiresAtMs: frame.leaseExpiresAtMs ?? null,
      authorizationExpiresAtMs: frame.authorizationExpiresAtMs ?? null,
      observedAtMs: performance.now(), observedEpochMs: Date.now() };
  });
  return result;
} });
Object.defineProperty(window, 'WebSocket', { ...socketDescriptor, value: socketWrapper });
originals.push({ target: window, name: 'WebSocket', descriptor: socketDescriptor, wrapper: socketWrapper });

function selection(event) {
  if (!(event.target instanceof HTMLInputElement) || event.target.type !== 'file') return;
  selected = [];
  const files = event.target.files;
  requireExact(files.length <= 32, 'selection-capacity');
  for (let index = 0; index < Math.min(files.length, 32); index++) selected.push(files[index]);
  for (const file of selected) selectedFiles.add(file);
  counts.selections++;
  if (event.isTrusted) counts.trustedSelections++;
}
function unhandled() { counts.unhandled++; }
document.addEventListener('change', selection, true);
window.addEventListener('unhandledrejection', unhandled);
function installMeasurement() {
  measurement = installTransferProductMeasurement(window, {
    realmId: `bootstrap-${crypto.randomUUID()}`, ackDelayMs, delayMs: writeDelayMs,
    ...(delayCase ? { setTimer: scheduleAtMinimum, clearTimer: cancelMinimumTimer } : {}),
    onFailure() { counts.failures++; },
  });
  counts.installations++;
  lifecycle.lastInstallation = ++lifecycle.sequence;
  installedDescriptors.splice(0, installedDescriptors.length, ...originals.map(entry => Object.getOwnPropertyDescriptor(entry.target, entry.name)));
  // One binding per installation. Capture the current mount before queuing so
  // the owned reaction cannot call a later mount's mutable cleanup reference.
  measurement.setTeardown((reason) => {
    const owner = mountOwner;
    lifecycle.teardownMount = owner?.ordinal ?? null;
    return new Promise((resolve, reject) => queueMicrotask(() => {
      counts.cleanupCalls++;
      lifecycle.lastTeardown = ++lifecycle.sequence;
      try { resolve(reason === 'pagehide' ? owner?.cleanup?.('pagehide') : owner?.cleanup?.()); }
      catch (error) { reject(error); }
    }));
  });
  if (!exact) measurement.stop();
}
installMeasurement();

function reapPeers() {
  for (let index = 0; index < peers.length; index++) {
    const peer = peers[index];
    if (peer && retiringPeers.has(peer) && peer.pc.connectionState === 'closed'
      && (!peer.channel || peer.channel.readyState === 'closed')
      && (!peer.fileChannel || peer.fileChannel.readyState === 'closed')) {
      peers[index] = null;
      counts.retiredPeers++;
    }
  }
}

function observeEvent(name, context) {
  // All auxiliary evidence uses fixed live slots. It never retains payloads,
  // completed transfers, promises, or an append-only event history.
  if (name === 'draft-source') {
    requireExact(selectedFiles.has(context.file), 'original-selected-file');
    const slot = sources.indexOf(null);
    if (slot >= 0) {
      if (sources.some(source => source?.file === context.file)) counts.sameFileSources++;
      sources[slot] = { sourceId: context.sourceId, file: context.file };
    }
    counts.draftSources++;
  }
  if (name === 'draft-remove') {
    const slot = sources.findIndex(source => source?.sourceId === context.sourceId);
    if (slot >= 0) sources[slot] = null;
  }
  if (name === 'draft-clear') { sources.fill(null); selected = []; }
  if (name === 'room-joined') memberId = context.room.memberId;
  if (name === 'text-sequence') counts.textSequences++;
  if (calibration && name === 'text-sequence') textTiming.sequence = context.sequence;
  if (calibration && name === 'text-ack-feedback' && textTiming?.sequence === context.sequence) {
    textTiming.feedbackAtMs = performance.now();
  }
  if (calibration && name === 'text-ack-accepted') {
    requireExact(textTiming?.sequence === context.sequence && textTiming.peerId === context.peer.id, 'calibration-text-ACK');
    textTiming.ackedAtMs = performance.now();
    textTiming.fileAtAck = fileProgress();
  }
  if (name === 'peer-close') {
    retiringPeers.add(context.peer);
    queueMicrotask(reapPeers);
  }
  if (name === 'peer-created') {
    reapPeers();
    const slot = peers.indexOf(null);
    requireExact(slot >= 0 && context.peer.pc instanceof RTCPeerConnection, 'native-peer');
    if (slot >= 0) peers[slot] = context.peer;
  }
  if (name === 'transfer-created') {
    if (calibration) fileTiming = { transferId: context.transfer.offer.transferId, direction: context.transfer.direction,
      sizeBytes: context.transfer.offer.sizeBytes, processRealmId: window.__transferProcessRealmId,
      timeOrigin: performance.timeOrigin, offerAtMs: performance.now(), firstChunkAtMs: null, firstChunkInvokedAtMs: null,
      lastFeedbackAtMs: null, feedbackBytes: null, acceptAtMs: null, pendingChunk: null,
      nativeFeedback: { count: 0, sumMs: 0, minMs: null, maxMs: null, histogram: new Array(13).fill(0),
        upperBoundsMs: feedbackUpperMs.map(value => Number.isFinite(value) ? value : null) },
      lastAckAtMs: null, acknowledgedBytes: 0, chunks: 0, terminalAtMs: null, terminal: null };
    const slot = directions.indexOf(null);
    if (slot >= 0) directions[slot] = { transfer: context.transfer, signal: context.transfer.lifetime.signal,
      sink: null, stream: null, handle: null, save: null };
  }
  if (calibration && name === 'file-receive' && fileTiming) {
    const frame = transferMeasurementFrame(context.channel, context.data);
    const owner = directions.find(direction => direction?.transfer.offer.transferId === frame.transferId);
    if (fileTiming.transferId === frame.transferId && owner?.transfer.direction === 'send') {
      if (frame.type === 'file-accept') fileTiming.acceptAtMs = performance.now();
      if (frame.type === 'file-saved' && owner.transfer.state === 'waiting-saved') fileTiming.savedFeedbackAtMs = performance.now();
      if (frame.type === 'file-ack' && owner.transfer.live && owner.transfer.state === 'transferring'
        && frame.writtenBytes === owner.transfer.expectedAck) {
        fileTiming.lastFeedbackAtMs = performance.now(); fileTiming.feedbackBytes = frame.writtenBytes;
        requireExact(fileTiming.pendingChunk?.expectedBytes === frame.writtenBytes, 'native-feedback-offset');
        if (fileTiming.pendingChunk?.expectedBytes === frame.writtenBytes) {
          const durationMs = fileTiming.lastFeedbackAtMs - fileTiming.pendingChunk.nativeAtMs;
          const stats = fileTiming.nativeFeedback;
          stats.count++; stats.sumMs += durationMs;
          stats.minMs = Math.min(stats.minMs ?? durationMs, durationMs);
          stats.maxMs = Math.max(stats.maxMs ?? durationMs, durationMs);
          stats.histogram[feedbackUpperMs.findIndex(upper => durationMs <= upper)]++;
          fileTiming.pendingChunk = null;
        }
      }
    }
  }
  if (calibration && name === 'file-ack-accepted' && fileTiming?.transferId === context.transfer.offer.transferId) {
    fileTiming.lastAckAtMs = performance.now();
    fileTiming.acknowledgedBytes = context.writtenBytes;
  }
  if (calibration && name === 'transfer-retire' && fileTiming?.transferId === context.transfer.offer.transferId) {
    fileTiming.terminalAtMs = performance.now(); fileTiming.terminal = context.state;
    fileTiming.sha256 = context.transfer.digest;
  }
  if (name === 'save-created' || name === 'save-owned') {
    const owner = directions.find(direction => direction?.signal === context.signal);
    requireExact(owner && context.handle instanceof FileSystemFileHandle
      && context.stream instanceof FileSystemWritableFileStream, 'native-save-lineage');
    if (owner) {
      if (name === 'save-created') {
        owner.save = context.save; owner.handle = context.handle; owner.stream = context.stream;
        streamHandles.set(context.stream, context.handle);
      } else {
        requireExact(owner.save === context.save && owner.handle === context.handle
          && owner.stream === context.stream, 'save-owned-lineage');
        owner.sink = context.sink;
      }
    }
  }
  if (name === 'write-continuation' || name === 'finish-continuation') {
    const owner = directions.find(direction => direction?.transfer === context.transfer);
    requireExact(owner?.sink === context.sink, 'business-continuation-lineage');
    counts[name === 'write-continuation' ? 'writeContinuations' : 'finishContinuations']++;
  }
  if (name === 'transfer-cleanup') {
    // The original cleanup clears its source and sink before this reaction.
    context.promise.then(() => {
      const slot = directions.findIndex(direction => direction?.transfer === context.transfer);
      if (slot >= 0) directions[slot] = null;
    }, () => {});
  }
}
export function event(name, context) {
  try { observeEvent(name, context); } catch { requireExact(false, 'event-observer'); }
  measurement.event(name, context);
  if (name === 'save-owned' && approvedCancellation) {
    const owner = directions.find(direction => direction?.signal === context.signal);
    const identity = approvedCancellation;
    approvedCancellation = null;
    const measured = measurement.snapshot().directions.owners.find(item => item.identity.transferId === identity.transferId);
    requireExact(owner?.sink === context.sink && measured?.identity.memberId === identity.memberId
      && measured?.identity.sinkId === identity.sinkId && owner.transfer.offer.transferId === identity.transferId, 'approved-native-abort');
    queueMicrotask(() => {
      const button = document.querySelector(`[data-transfer-id="${identity.transferId}"] [data-action="cancel-file"]`);
      requireExact(button && !button.disabled, 'owned-cancel-button');
      button?.click();
    });
  }
}

export function invoke(name, context, call) {
  const previous = invocation;
  const current = { name, context, nativePromise: null, readToken: {} };
  invocation = current;
  try {
    if (name === 'mount-draft') {
      mountSignal = context.signal;
      const mount = counts.mounts + 1;
      context.signal.addEventListener('abort', () => {
        counts.mountAborts++; lifecycle.lastAbort = ++lifecycle.sequence;
        requireExact(mount <= counts.mounts, 'mount-abort-owner');
      }, { once: true });
    }
    if (name === 'ui-text-submit') {
      counts.uiTextSubmits++;
      if (calibration) {
        requireExact(!textTiming || textTiming.ackedAtMs !== null, 'calibration-single-text-slot');
        textTiming = { submittedAtMs: performance.now(), sequence: null, peerId: null, nativeAtMs: null,
          ackedAtMs: null, timeOrigin: performance.timeOrigin, processRealmId: window.__transferProcessRealmId,
          fileAtSubmit: fileProgress(), fileAtAck: null };
      }
    }
    if (calibration && name === 'save-close' && fileTiming?.transferId === context.transfer.offer.transferId) {
      fileTiming.digestVerifiedAtMs = performance.now();
    }
    if (name === 'source-read') { requireExact(context.file instanceof File && selectedFiles.has(context.file), 'source-file'); counts.sourceReads++; }
    if (name === 'save-open') {
      saveSignal = context.signal;
      if (calibration && fileTiming?.transferId === context.transfer.offer.transferId) fileTiming.acceptAtMs = performance.now();
    }
    if (name === 'save-write' && writeDelayMs > 0) {
      const owner = directions.find(direction => direction?.transfer === context.transfer);
      const measured = measurement.snapshot().directions.owners.find(item => item.identity.transferId === context.transfer.offer.transferId);
      requireExact(owner?.sink === context.sink && !owner.pendingWrite && measured, 'pending-native-write-owner');
      owner.pendingWrite = { identity: { ...measured.identity }, sizeBytes: context.bytes.byteLength,
        offsetBytes: context.offsetBytes, nativeInvoked: false, inputs: new WeakSet([context.bytes]) };
    }
  } catch { requireExact(false, 'invoke-observer'); }
  let original, originalThrow, threw = false, called = 0;
  try {
    const result = measurement.invoke(name, context, () => {
      called++; counts.originalCalls++;
      try { original = call(); return original; }
      catch (error) { threw = true; originalThrow = error; throw error; }
    });
    requireExact(called === 1 && result === original, 'original-result');
    if (name === 'file-send' && typeof context.data === 'string' && context.data.length <= 2048) {
      const frame = JSON.parse(context.data);
      if (frame.type === 'file-ack') {
        const state = measurement.snapshot().ackScheduling;
        if (ackDelayMs === 0) {
          requireExact(state.scheduled === 0 && state.succeeded === counts.ackNativeSend
            && state.current.every(item => !item.state.scheduler.pending && item.state.scheduler.pendingTimers === 0), 'ACK-synchronous-zero-delay');
        } else {
          requireExact(state.scheduled === state.succeeded + 1
            && state.current.filter(item => item.state.scheduler.pending).length === 1, 'ACK-scheduled-before-original-native');
          counts.ackScheduledBeforeActual++;
        }
        firstAck ??= { transferId: frame.transferId, writtenBytes: frame.writtenBytes,
          scheduledAtMs: performance.now(), scheduled: state.scheduled, actualSucceeded: state.succeeded,
          nativeSucceeded: counts.ackNativeSend, nativeAtMs: null };
      }
    }
    if (['source-read', 'save-open', 'save-write', 'save-close'].includes(name)) {
      requireExact(result instanceof Promise, 'original-public-promise'); counts.originalPromises++;
    }
    if (name === 'save-write' && writeDelayMs > 0) {
      const owner = directions.find(direction => direction?.transfer === context.transfer);
      const pending = owner.pendingWrite;
      const clear = () => { if (owner.pendingWrite === pending) owner.pendingWrite = null; };
      result.then(clear, clear);
    }
    if (name === 'source-read') requireExact(result === current.nativePromise, 'original-native-read-promise');
    return result;
  } catch (error) {
    requireExact(threw && error === originalThrow && called === 1, 'original-throw');
    throw error;
  } finally { invocation = previous; }
}

export function mountTransferPage(root) {
  if (reinstallationFailed) throw new Error('Bootstrap reinstallation has unresolved ownership');
  if (restored) {
    if (!measurement.snapshot().complete || window[guardKey]) throw new Error('Previous bootstrap installation is incomplete');
    if (originals.some(entry => !sameDescriptor(Object.getOwnPropertyDescriptor(entry.target, entry.name), entry.descriptor))) {
      throw new Error('Native descriptor changed between bootstrap installations');
    }
    restored = false;
    try {
      for (const entry of originals) Object.defineProperty(entry.target, entry.name, { ...entry.descriptor, value: entry.wrapper });
      document.addEventListener('change', selection, true);
      window.addEventListener('unhandledrejection', unhandled);
      installMeasurement();
    } catch (error) {
      // Preserve uncertain lower/descriptor ownership. A failed installation
      // cannot claim restoration or admit a later mount in this realm.
      reinstallationFailed = true;
      requireExact(false, 'reinstallation');
      throw error;
    }
  }
  if (measurement.snapshot().stopping) throw new Error('Bootstrap measurement no longer admits mounts');
  const owner = { ordinal: counts.mounts + 1, cleanup: null };
  mountOwner = owner;
  const originalCleanup = mountProductPage(root);
  owner.cleanup = originalCleanup;
  counts.mounts++;
  lifecycle.lastMount = ++lifecycle.sequence;
  // Astro owns this exact synchronous function. Mount/room authority can retire
  // within one live realm installation, including while old I/O is draining.
  return originalCleanup;
}

function restore() {
  if (restored) return;
  if (reinstallationFailed) throw new Error('Bootstrap reinstallation has unresolved ownership');
  if (!measurement.snapshot().restored) throw new Error('Lower descriptors must restore before bootstrap sentinels');
  lifecycle.lastLowerRestore = ++lifecycle.sequence;
  if (originals.some(entry => !sameDescriptor(Object.getOwnPropertyDescriptor(entry.target, entry.name), { ...entry.descriptor, value: entry.wrapper }))) {
    requireExact(false, 'sentinel-restore');
    throw new Error('Bootstrap sentinel descriptor changed before restoration');
  }
  for (const entry of originals.toReversed()) {
    Object.defineProperty(entry.target, entry.name, entry.descriptor);
  }
  document.removeEventListener('change', selection, true);
  window.removeEventListener('unhandledrejection', unhandled);
  sources.fill(null); directions.fill(null); peers.fill(null); selected = [];
  resumeBaseline = null;
  mountOwner = null; mountSignal = null; saveSignal = null; socket = null; restored = true;
  counts.sentinelRestores++; lifecycle.lastSentinelRestore = ++lifecycle.sequence;
}
function resumeMetadata() {
  return { socketGeneration: counts.socketsCreated, acceptedCount: resumeAcceptanceCount,
    acceptances: resumeAcceptances.filter(Boolean).map(value => ({ ...value })) };
}
function resumeContinuity() {
  if (!resumeBaseline) return { captured: false, ...resumeMetadata() };
  const currentPeers = peers.filter(peer => peer && !retiringPeers.has(peer));
  const currentTransfers = directions.filter(Boolean).map(direction => direction.transfer);
  return { captured: true, sameMember: memberId === resumeBaseline.memberId,
    samePeers: currentPeers.length === resumeBaseline.peers.length
      && resumeBaseline.peers.every(value => currentPeers.includes(value.peer) && value.peer.pc === value.pc),
    sameChannels: resumeBaseline.peers.every(value => value.peer.channel === value.channel
      && value.peer.fileChannel === value.fileChannel),
    channelsOpen: resumeBaseline.peers.every(value => value.channel?.readyState === 'open'
      && value.fileChannel?.readyState === 'open'),
    transferIdsPreserved: resumeBaseline.transfers.every(value => value.transfer.offer.transferId === value.transferId
      && currentTransfers.every(transfer => transfer.offer.transferId !== value.transferId || transfer === value.transfer)),
    baselineMemberId: resumeBaseline.memberId, memberId,
    baselineSocketGeneration: resumeBaseline.socketGeneration,
    socketsCreated: counts.socketsCreated,
    transferIds: resumeBaseline.transfers.map(value => value.transferId),
    remainingTransferIds: currentTransfers.map(transfer => transfer.offer.transferId),
    ...resumeMetadata() };
}
function captureResumeContinuity() {
  if (resumeBaseline) throw new Error('Resume continuity already captured');
  const currentPeers = peers.filter(peer => peer && !retiringPeers.has(peer));
  const currentTransfers = directions.filter(Boolean).map(direction => direction.transfer);
  if (!memberId || !currentPeers.length || !currentTransfers.length
    || currentPeers.some(peer => peer.channel?.readyState !== 'open' || peer.fileChannel?.readyState !== 'open')) {
    throw new Error('Expected joined native peers, open channels and an active transfer');
  }
  resumeBaseline = { memberId, socketGeneration: counts.socketsCreated,
    peers: currentPeers.map(peer => ({ peer, pc: peer.pc, channel: peer.channel, fileChannel: peer.fileChannel })),
    transfers: currentTransfers.map(transfer => ({ transfer, transferId: transfer.offer.transferId })) };
  return resumeContinuity();
}
function closeRoomSocket() {
  if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('Expected one open room socket');
  socket.close(4000, 'verify-resume-continuity');
  return { socketGeneration: counts.socketsCreated, invokedAtMs: performance.now(), invokedEpochMs: Date.now() };
}
window.__transferProductBootstrap = {
  snapshot() {
    reapPeers();
    const state = measurement.snapshot();
    return { state, counts: { ...counts }, timerScheduling: { ...timerScheduling }, nativeCloseTiming: { ...nativeCloseTiming }, nativeGetFileTiming: structuredClone(nativeGetFileTiming), configuration: { ackDelayMs, writeDelayMs },
      ...(calibration ? { fileTiming: fileTiming && structuredClone(fileTiming), fileProgress: fileProgress(),
        textTiming: textTiming && structuredClone(textTiming) } : {}),
      firstAck: firstAck && { ...firstAck }, memberId, exact, activation, firstFailure, restored,
      resumeMetadata: resumeMetadata(),
      reinstallationFailed,
      lifecycle: { ...lifecycle }, guardInstalled: window[guardKey] === measurement,
      sentinelOwned: !restored,
      sentinelTopLevel: originals.every(entry => Object.getOwnPropertyDescriptor(entry.target, entry.name)?.value === entry.wrapper),
      installationIntact: originals.every((entry, index) => sameDescriptor(Object.getOwnPropertyDescriptor(entry.target, entry.name), installedDescriptors[index])),
      sentinelRestored: originals.every(entry => Object.getOwnPropertyDescriptor(entry.target, entry.name)?.value === entry.descriptor.value),
      retainedPeers: peers.filter(Boolean).length, pendingSockets: counts.socketsCreated - counts.socketsClosed,
      selectedCount: selected.length, sourceIds: sources.filter(Boolean).map(source => source.sourceId),
      draftFirstAndLastSameFile: !!sources[0] && sources[0].file === sources.filter(Boolean).at(-1)?.file,
      mountAborted: mountSignal?.aborted ?? null, cleanupAttached: typeof mountOwner?.cleanup === 'function',
      socketClosed: socket === null || socket.readyState === WebSocket.CLOSED,
      liveDirections: directions.filter(Boolean).length,
      peersRevoked: peers.every(peer => !peer || (peer.pc.connectionState === 'closed'
        && (!peer.channel || ['closing', 'closed'].includes(peer.channel.readyState))
        && (!peer.fileChannel || ['closing', 'closed'].includes(peer.fileChannel.readyState)))),
      peersClosed: peers.every(peer => !peer || (peer.pc.connectionState === 'closed'
        && (!peer.channel || peer.channel.readyState === 'closed') && (!peer.fileChannel || peer.fileChannel.readyState === 'closed'))),
    };
  },
  repeatFirstFile(count) {
    const file = sources.find(Boolean)?.file;
    if (!(file instanceof File) || !Number.isSafeInteger(count) || count < 1 || count > 32) throw new TypeError('Expected bounded original file drop');
    const dataTransfer = new DataTransfer();
    for (let i = 0; i < count; i++) dataTransfer.items.add(file);
    document.getElementById('transfer-app').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  },
  cancelOwnedSave(identity) {
    const owner = measurement.snapshot().directions.owners.find(item => item.identity.transferId === identity.transferId);
    if (approvedCancellation || !owner || owner.identity.memberId !== identity.memberId
      || owner.identity.sinkId !== identity.sinkId) throw new TypeError('Expected exact member/transfer/sink approval');
    approvedCancellation = Object.freeze({ memberId: identity.memberId, transferId: identity.transferId, sinkId: identity.sinkId });
  },
  captureResumeContinuity, resumeContinuity, closeRoomSocket,
  async readStats() {
    const atMs = performance.now();
    if (statsBusy || atMs - statsReadAtMs < 1000) return { skipped: true, reason: statsBusy ? 'busy' : 'period' };
    statsReadAtMs = atMs; statsBusy = true;
    try {
      const result = [];
      for (const peer of peers) if (peer && !retiringPeers.has(peer)) {
        const reports = await peer.pc.getStats();
        const transport = [...reports.values()].find(item => item.type === 'transport' && item.selectedCandidatePairId);
        const pair = reports.get(transport?.selectedCandidatePairId);
        const local = reports.get(pair?.localCandidateId), remote = reports.get(pair?.remoteCandidateId);
        const fields = { pairId: pair?.id ?? null, state: pair?.state ?? null, nominated: pair?.nominated ?? null,
          timestamp: pair?.timestamp ?? null, localCandidateType: local?.candidateType ?? null,
          remoteCandidateType: remote?.candidateType ?? null, localProtocol: local?.protocol ?? null,
          remoteProtocol: remote?.protocol ?? null, currentRoundTripTimeSeconds: pair?.currentRoundTripTime ?? null };
        result.push({ peerId: peer.id, processRealmId: window.__transferProcessRealmId,
          timeOrigin: performance.timeOrigin, invokedAtMs: atMs, observedAtMs: performance.now(), ...fields,
          missing: Object.keys(fields).filter(key => fields[key] === null) });
      }
      return { skipped: false, peers: result };
    } finally { statsBusy = false; }
  },
  stop: () => measurement.stop(), restore,
};
