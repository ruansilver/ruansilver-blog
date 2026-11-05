import { mountTransferPage as mountProductPage } from '../../src/lib/transfer/transfer-controller.ts';
import { installTransferProductMeasurement } from './transfer-product-measurement.mjs';

// This module is substituted for the controller import only in the verification
// copy of the complete Astro bootstrap. Production never imports this module.
const sources = new Array(32).fill(null);
const directions = new Array(9).fill(null);
const peers = new Array(5).fill(null);
const blobSources = new WeakMap(), streamHandles = new WeakMap(), selectedFiles = new WeakSet();
const originals = [];
const ackDelayMs = 30;
const counts = { selections: 0, trustedSelections: 0, draftSources: 0, sameFileSources: 0,
  sourceReads: 0, nativeReads: 0, nativeSlices: 0, picker: 0, createWritable: 0,
  nativeWrite: 0, nativeClose: 0, nativeGetFile: 0, nativeAbort: 0,
  writeContinuations: 0, finishContinuations: 0, originalPromises: 0,
  originalCalls: 0, mounts: 0, cleanupCalls: 0, failures: 0, unhandled: 0,
  uiTextSubmits: 0, textSequences: 0, textNativeSend: 0, textNativeAck: 0,
  ackScheduledBeforeActual: 0, ackNativeSend: 0 };
let firstAck = null;
let exact = true, activation = true, invocation = null, saveSignal = null;
let selected = [], cleanup = null, mountSignal = null, memberId = null;
let restored = false, firstFailure = null, socket = null, approvedCancellation = null, measurement = null;

function requireExact(value, reason) {
  if (value) return;
  exact = false;
  counts.failures++;
  if (firstFailure !== null) return;
  firstFailure = reason;
  try { measurement?.stop(); } catch { counts.failures++; }
}
function replace(target, name, observe) {
  while (!Object.hasOwn(target, name)) target = Object.getPrototypeOf(target);
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  const wrapper = function (...args) {
    const result = Reflect.apply(descriptor.value, this, args);
    try { observe(this, args, result); }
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
replace(FileSystemFileHandle.prototype, 'getFile', () => { counts.nativeGetFile++; });
replace(FileSystemWritableFileStream.prototype, 'write', (stream, args) => {
  const owner = directions.find(direction => direction?.transfer === invocation?.context.transfer);
  requireExact(owner?.stream === stream && streamHandles.get(stream) === owner?.handle && invocation?.name === 'save-write'
    && args.length === 1 && args[0] instanceof Uint8Array
    && args[0] !== invocation.context.bytes
    && args[0].byteLength === invocation.context.bytes.byteLength, 'native-write-lineage');
  counts.nativeWrite++;
});
replace(FileSystemWritableFileStream.prototype, 'close', stream => {
  const owner = directions.find(direction => direction?.transfer === invocation?.context.transfer);
  requireExact(owner?.stream === stream && streamHandles.get(stream) === owner?.handle && invocation?.name === 'save-close', 'native-close-lineage');
  counts.nativeClose++;
});
replace(FileSystemWritableFileStream.prototype, 'abort', () => { counts.nativeAbort++; });
replace(RTCDataChannel.prototype, 'send', (channel, args) => {
  if (typeof args[0] !== 'string' || args[0].length > 32768) return;
  let frame;
  try { frame = JSON.parse(args[0]); } catch { return; }
  if (frame.type === 'text' || frame.type === 'text-ack') {
    requireExact(peers.some(peer => peer?.channel === channel), 'native-text-channel');
    if (frame.type === 'text') requireExact(invocation?.name === 'text-send'
      && invocation.context.channel === channel && invocation.context.sequence === frame.sequence, 'native-text-sequence');
    counts[frame.type === 'text' ? 'textNativeSend' : 'textNativeAck']++;
  }
  if (frame.type === 'file-ack') {
    const owner = directions.find(direction => direction?.transfer.offer.transferId === frame.transferId);
    requireExact(peers.some(peer => peer?.fileChannel === channel) && owner?.transfer.live
      && owner.transfer.direction === 'receive' && owner.transfer.writtenBytes === frame.writtenBytes
      && invocation === null, 'delayed-original-native-ACK');
    counts.ackNativeSend++;
    if (firstAck?.transferId === frame.transferId && firstAck.writtenBytes === frame.writtenBytes) {
      firstAck.nativeAtMs = performance.now();
    }
  }
});
const socketDescriptor = Object.getOwnPropertyDescriptor(window, 'WebSocket');
const socketWrapper = new Proxy(socketDescriptor.value, { construct(target, args) {
  const result = Reflect.construct(target, args, target);
  requireExact(socket === null || socket.readyState === WebSocket.CLOSED, 'single-room-socket');
  socket = result;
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
measurement = installTransferProductMeasurement(window, {
  realmId: `bootstrap-${crypto.randomUUID()}`, ackDelayMs, onFailure() { counts.failures++; },
});
if (!exact) measurement.stop();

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
  if (name === 'draft-clear') sources.fill(null);
  if (name === 'room-joined') memberId = context.room.memberId;
  if (name === 'text-sequence') counts.textSequences++;
  if (name === 'peer-created') {
    const slot = peers.indexOf(null);
    requireExact(slot >= 0 && context.peer.pc instanceof RTCPeerConnection, 'native-peer');
    if (slot >= 0) peers[slot] = context.peer;
  }
  if (name === 'transfer-created') {
    const slot = directions.indexOf(null);
    if (slot >= 0) directions[slot] = { transfer: context.transfer, signal: context.transfer.lifetime.signal,
      sink: null, stream: null, handle: null, save: null };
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
    if (name === 'mount-draft') mountSignal = context.signal;
    if (name === 'ui-text-submit') counts.uiTextSubmits++;
    if (name === 'source-read') { requireExact(context.file instanceof File && selectedFiles.has(context.file), 'source-file'); counts.sourceReads++; }
    if (name === 'save-open') saveSignal = context.signal;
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
        requireExact(state.scheduled === state.succeeded + 1
          && state.current.filter(item => item.state.scheduler.pending).length === 1,
        'ACK-scheduled-before-original-native');
        counts.ackScheduledBeforeActual++;
        firstAck ??= { transferId: frame.transferId, writtenBytes: frame.writtenBytes,
          scheduledAtMs: performance.now(), scheduled: state.scheduled, actualSucceeded: state.succeeded,
          nativeSucceeded: counts.ackNativeSend, nativeAtMs: null };
      }
    }
    if (['source-read', 'save-open', 'save-write', 'save-close'].includes(name)) {
      requireExact(result instanceof Promise, 'original-public-promise'); counts.originalPromises++;
    }
    if (name === 'source-read') requireExact(result === current.nativePromise, 'original-native-read-promise');
    return result;
  } catch (error) {
    requireExact(threw && error === originalThrow && called === 1, 'original-throw');
    throw error;
  } finally { invocation = previous; }
}

export function mountTransferPage(root) {
  const originalCleanup = mountProductPage(root);
  counts.mounts++;
  cleanup = originalCleanup;
  // The observer seals admission synchronously. Its own teardown waits for the
  // current product stack to finish before removing DOM used by that stack.
  // Astro still receives and calls the same synchronous original cleanup.
  measurement.setTeardown(() => new Promise((resolve, reject) => queueMicrotask(() => {
    counts.cleanupCalls++;
    try { resolve(originalCleanup()); } catch (error) { reject(error); }
  })));
  return originalCleanup;
}

function restore() {
  requireExact(measurement.snapshot().restored, 'lower-restore-before-sentinel');
  for (const entry of originals.toReversed()) {
    requireExact(Object.getOwnPropertyDescriptor(entry.target, entry.name)?.value === entry.wrapper, 'sentinel-restore');
    Object.defineProperty(entry.target, entry.name, entry.descriptor);
  }
  document.removeEventListener('change', selection, true);
  window.removeEventListener('unhandledrejection', unhandled);
  sources.fill(null); directions.fill(null); peers.fill(null); selected = [];
  cleanup = null; mountSignal = null; saveSignal = null; socket = null; restored = true;
}
window.__transferProductBootstrap = {
  snapshot() {
    const state = measurement.snapshot();
    return { state, counts: { ...counts }, configuration: { ackDelayMs, writeDelayMs: 0 },
      firstAck: firstAck && { ...firstAck }, memberId, exact, activation, firstFailure, restored,
      selectedCount: selected.length, sourceIds: sources.filter(Boolean).map(source => source.sourceId),
      draftFirstAndLastSameFile: !!sources[0] && sources[0].file === sources.filter(Boolean).at(-1)?.file,
      mountAborted: mountSignal?.aborted ?? null, cleanupAttached: typeof cleanup === 'function',
      socketClosed: socket === null || socket.readyState === WebSocket.CLOSED,
      liveDirections: directions.filter(Boolean).length,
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
  stop: () => measurement.stop(), restore,
};
