import { createTransferMeasurementSummary, transferMeasurementFrame } from './transfer-measurement-summary.mjs';
import { createFileWireObserver } from './transfer-file-wire-observer.mjs';
import { createTextAckLedger } from './transfer-ack-ledger.mjs';

// Single-target benchmark. Only native success advances offsets. All times
// except the signaling lease are local to this document's monotonic clock.
export function observeFileDownloadMeasurement({ expectedVersion = 5, mode = 'dist' } = {}) {
  const summary = createTransferMeasurementSummary();
  const channels = [], text = [], failures = [], beforeUnload = new Set();
  const state = { expectedVersion, unexpectedVersion: 0, replays: 0, overflow: 0, invalid: 0,
    faults: Object.fromEntries(['channel', 'shape', 'identity', 'generation', 'target', 'metadata', 'order',
      'legacy', 'version', 'duplicate', 'oversized', 'credit', 'offset', 'digest', 'writer', 'text'].map(k => [k, 0])),
    pickerCalls: 0, clicks: 0, trustedClicks: 0, activeClicks: 0, declines: 0, streams: 0,
    firstClickAtMs: null, lastClickAtMs: null, hello: { sent: 0, received: 0 },
    transfers: [], requests: [], catalog: [], saves: [], ui: [], uiEvicted: 0, peakBudgetBytes: null,
    sourceReads: { count: 0, bytes: 0, maxBytes: 0, wholeReads: 0 },
    leases: { joined: 0, resumed: 0, firstExpiryAtMs: null, lastExpiryAtMs: null } };
  const fault = reason => { state.invalid++; state.faults[reason]++; };
  const now = () => performance.now();
  const watch = (pc, channel) => {
    const file = channel.label === 'transfer-file-v1';
    if (!file && channel.label !== 'transfer-text-v1') return;
    const channelId = file ? channels.length : text.length;
    if (channelId >= 4) { state.overflow++; return; }
    const wire = file && createFileWireObserver(state, channel, channelId, expectedVersion);
    const identity = { realmId: 'page', memberId: 'local', peerId: 'text-' + channelId };
    const ledger = !file && createTextAckLedger(identity, channel);
    const messages = [];
    if (file) channels.push({ pc, channel, wire });
    else text.push({ channel, ledger, messages });
    const record = (data, direction, nativeSendAtMs) => {
      const atMs = now();
      if (mode !== 'minimal') summary.recordFrame(direction, channel, data, {
        outcome: direction === 'sent' ? 'native-send' : 'received', atMs, bufferedAmountBytes: channel.bufferedAmount });
      if (file) { wire.record(data, direction, atMs); return; }
      const meta = transferMeasurementFrame(channel, data);
      if (!meta.sequence) return fault('text');
      if (meta.type === 'text') {
        if (messages.length >= 32) { state.overflow++; return; }
        if (direction === 'sent' && !ledger.recordSend(identity, channel, data, { outcome: 'native-send', nativeSendAtMs })) fault('text');
        messages.push({ direction, sequence: meta.sequence, atMs: nativeSendAtMs ?? atMs });
      } else if (meta.type === 'text-ack') {
        const row = messages.find(m => m.sequence === meta.sequence && m.direction !== direction);
        if (!row || row.ackAtMs != null || (direction === 'received' && !ledger.recordAck(identity, channel, data))) return fault('text');
        row.ackAtMs = atMs; row.delayMs = atMs - row.atMs;
      }
    };
    const send = channel.send;
    channel.send = function(data) {
      const start = now();
      const result = Reflect.apply(send, this, [data]);
      record(data, 'sent', start);
      return result;
    };
    channel.addEventListener('message', event => record(event.data, 'received'));
    channel.addEventListener('close', () => ledger && ledger.release());
  };
  const PC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends PC {
    constructor(...args) { super(...args); this.addEventListener('datachannel', event => watch(this, event.channel)); }
    createDataChannel(...args) { const channel = super.createDataChannel(...args); watch(this, channel); return channel; }
  };
  window.__downloadPaths = async lan => Promise.all(channels.map(async ({ pc }, channelId) => {
    const record = { channelId, atMs: now(), path: 'unknown' };
    if (pc.connectionState === 'closed') return record;
    try {
      const reports = await pc.getStats();
      const transport = [...reports.values()].find(r => r.type === 'transport' && r.selectedCandidatePairId);
      const pair = reports.get(transport?.selectedCandidatePairId);
      if (!pair) return record;
      const local = reports.get(pair.localCandidateId), remote = reports.get(pair.remoteCandidateId);
      const types = [local?.candidateType, remote?.candidateType];
      const addressClass = address => !address ? 'unknown' : address.endsWith('.local') ? 'mdns'
        : /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address) ? 'private-v4' : 'other';
      return { ...record, pairId: pair.id, matchesLan: lan && lan[0].includes(local?.address) && lan[1].includes(remote?.address),
        endpointIndices: lan && [lan[0].indexOf(local?.address), lan[1].indexOf(remote?.address)],
        state: pair.state, nominated: pair.nominated,
        addressClasses: [addressClass(local?.address), addressClass(remote?.address)], types, protocol: local?.protocol, relayProtocol: local?.relayProtocol,
        path: types.includes('relay') ? 'relay' : types.every(t => ['host', 'srflx', 'prflx'].includes(t)) ? 'direct' : 'unknown',
        sentBytes: pair.bytesSent, receivedBytes: pair.bytesReceived, rttMs: Number.isFinite(pair.currentRoundTripTime) ? pair.currentRoundTripTime * 1000 : null,
        changes: transport.selectedCandidatePairChanges ?? null };
    } catch (error) { return { ...record, error: error.name }; }
  }));
  window.__catalogCounters = { integrity: 0, sinks: 0 };
  window.__downloadConsumed = () => {
    if (!activeSave || activeSave.consumedAtMs != null) return fault('writer');
    activeSave.consumedAtMs = now();
  };
  window.__downloadIntent = intentId => {
    if (!activeSave || activeSave.intentId) return fault('target');
    activeSave.intentId = intentId; activeSave.intentAtMs = now();
  };
  window.__downloadBoundary = (id, key, bytes) => {
    const t = state.transfers.find(t => t.id === id);
    if (!t || bytes !== activeSave?.writtenBytes) return fault('writer');
    t[key] = now();
  };
  if (mode === 'full') {
    // Integral of queued bytes over time, excluding the writer's in-flight batch.
    window.__downloadQueue = (transferId, queuedBytes) => {
      const t = state.transfers.find(t => t.id === transferId);
      if (!t) return fault('target');
      const atMs = now();
      const q = t.queue ??= { bytes: 0, peakBytes: 0, enqueuedBytes: 0, byteMs: 0, atMs };
      q.byteMs += (atMs - q.atMs) * q.bytes;
      q.enqueuedBytes += Math.max(0, queuedBytes - q.bytes);
      q.peakBytes = Math.max(q.peakBytes, queuedBytes); q.bytes = queuedBytes; q.atMs = atMs;
    };
    const stages = ['read', 'readWait', 'credit', 'buffer', 'yield', 'finalAck', 'encode', 'sourceHash', 'sourceFinish',
      'sinkWrite', 'receiveHash', 'verify', 'sinkClose'];
    window.__downloadCost = (transferId, key, durationMs, bytes = 0) => {
      const t = state.transfers.find(t => t.id === transferId);
      if (!t || !stages.includes(key) || !Number.isFinite(durationMs) || durationMs < 0) return fault('target');
      const costs = t.costs ??= {};
      const metric = costs[key] ??= { count: 0, sumMs: 0, maxMs: 0, bytes: 0 };
      metric.count++; metric.sumMs += durationMs; metric.maxMs = Math.max(metric.maxMs, durationMs); metric.bytes += bytes;
    };
    window.__downloadBudget = bytes => { state.peakBudgetBytes = Math.max(state.peakBudgetBytes ?? 0, bytes); };
    window.__downloadUi = file => {
      if (file.phase !== 'transferring') return;
      if (state.ui.length === 64) { state.ui.shift(); state.uiEvicted++; }
      state.ui.push({ atMs: now(), sourceId: file.sourceId, writtenBytes: file.writtenBytes,
        speedBytesPerSecond: file.speedBytesPerSecond ?? null, path: file.path ?? 'unknown' });
    };
  }
  // Match the first writer acquired synchronously by this trusted selection
  // with its SW registration. Observe native promises without replacing them.
  let activeSave, token;
  if (window.WritableStream && window.ServiceWorker) {
    const acquire = WritableStream.prototype.getWriter;
    WritableStream.prototype.getWriter = function(...args) {
      const writer = Reflect.apply(acquire, this, args);
      state.streams++;
      const save = activeSave;
      if (!save || save.writerAtMs != null) return writer;
      save.writerAtMs = now();
      for (const method of ['write', 'close', 'releaseLock']) {
        const original = writer[method];
        writer[method] = function(...args) {
          const start = now(), bytes = method === 'write' ? args[0].byteLength : 0;
          const result = Reflect.apply(original, this, args);
          if (method === 'releaseLock') save.releaseAtMs = now();
          else {
            if (method === 'close') save.closingAtMs = start;
            else save.firstWriteAtMs ??= start;
            result.then(() => {
              const atMs = now();
              if (method === 'close') save.closedAtMs = atMs;
              else {
                save.writes++; save.writtenBytes += bytes; save.lastWriteAtMs = atMs;
                save.writeMs += atMs - start; save.maxWriteBytes = Math.max(save.maxWriteBytes, bytes);
              }
            }, () => fault('writer'));
          }
          return result;
        };
      }
      return writer;
    };
    const post = ServiceWorker.prototype.postMessage;
    ServiceWorker.prototype.postMessage = function(message, ...args) {
      const result = Reflect.apply(post, this, [message, ...args]);
      if (message?.type === 'register') {
        if (!activeSave || activeSave.registerAtMs != null) fault('writer');
        else { token = message.token; activeSave.registerAtMs = now(); activeSave.sizeBytes = message.sizeBytes; }
      } else if (message?.type === 'remove') {
        if (!activeSave || token !== message.token || activeSave.removeAtMs != null) fault('writer');
        else activeSave.removeAtMs = now();
      }
      return result;
    };
    window.__matchesDownload = url => token && new URL(url).pathname === '/transfer/download/' + token;
  }
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', event => {
        if (typeof event.data !== 'string' || event.data.length > 65536) return;
        try {
          const frame = JSON.parse(event.data);
          if (['join-accepted', 'resume-accepted'].includes(frame.type)) {
            if (typeof frame.memberId === 'string' && frame.memberId.length <= 80) state.memberId = frame.memberId;
            state.leases[frame.type === 'join-accepted' ? 'joined' : 'resumed']++;
            state.leases.firstExpiryAtMs ??= frame.authorizationExpiresAtMs;
            state.leases.lastExpiryAtMs = frame.authorizationExpiresAtMs;
          }
        } catch { /* Product owns signaling validation. */ }
      });
    }
  };
  const slice = Blob.prototype.slice;
  Blob.prototype.slice = function(...args) {
    const result = Reflect.apply(slice, this, args);
    if (this instanceof File) {
      state.sourceReads.count++; state.sourceReads.bytes += result.size;
      state.sourceReads.maxBytes = Math.max(state.sourceReads.maxBytes, result.size);
    }
    return result;
  };
  const picker = window.showSaveFilePicker;
  if (picker) window.showSaveFilePicker = function(...args) { state.pickerCalls++; return Reflect.apply(picker, this, args); };
  const error = console.error;
  console.error = function(...args) {
    if (args[0] === 'Transfer file operation failed') {
      if (failures.length === 16) state.overflow++;
      else failures.push({ stage: String(args[1]?.stage).slice(0, 64), name: String(args[1]?.name).slice(0, 64) });
    }
    return Reflect.apply(error, this, args);
  };
  const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function(type, listener, options) {
    if (type === 'beforeunload' && this === window) {
      if (beforeUnload.size === 16) state.overflow++; else beforeUnload.add(listener);
    }
    return Reflect.apply(add, this, [type, listener, options]);
  };
  EventTarget.prototype.removeEventListener = function(type, listener, options) {
    if (type === 'beforeunload' && this === window) beforeUnload.delete(listener);
    return Reflect.apply(remove, this, [type, listener, options]);
  };
  for (const method of ['arrayBuffer', 'stream', 'text', 'bytes']) {
    const original = File.prototype[method];
    if (original) File.prototype[method] = function(...args) {
      state.sourceReads.wholeReads++; return Reflect.apply(original, this, args);
    };
  }
  document.addEventListener('click', event => {
    if (event.target.closest?.('[data-action=decline-file]')) {
      if (event.isTrusted && navigator.userActivation.isActive) state.declines++;
      return;
    }
    if (!event.target.closest?.('[data-action=accept-file]')) return;
    state.clicks++; state.trustedClicks += Number(event.isTrusted); state.activeClicks += Number(navigator.userActivation.isActive);
    state.lastClickAtMs = now(); state.firstClickAtMs ??= state.lastClickAtMs;
    if (state.saves.length >= 8) { state.overflow++; activeSave = null; return; }
    activeSave = { clickAtMs: state.lastClickAtMs, rowId: event.target.closest('[data-message-id]').dataset.messageId,
      writes: 0, writtenBytes: 0, writeMs: 0, maxWriteBytes: 0 };
    state.saves.push(activeSave);
  }, true);
  window.__downloadMeasurement = () => {
    const owner = window.__catalogOwner?.();
    const rows = [...document.querySelectorAll('[data-file-phase]')];
    if (rows.length > 8) state.overflow++;
    return { ...state, atMs: now(), failures, beforeUnload: beforeUnload.size,
      channels: channels.map(({ channel, wire }) => ({ state: channel.readyState, bufferedAmount: channel.bufferedAmount, sides: wire.sides })),
      text: text.map(({ channel, messages, ledger }) => ({ state: channel.readyState, messages, ledger: ledger.snapshot() })),
      summary: summary.snapshot(), iframeCount: document.querySelectorAll('[data-transfer-download]').length,
      memory: performance.memory ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize } : null,
      budgetBytes: window.__catalogResources?.usedBytes ?? null, counters: window.__catalogCounters,
      busySlots: owner ? (window.__catalogSlots?.() ?? []).filter(slot => slot.busy).length : null,
      activity: owner ? owner.requestActivity.size + owner.fileActivity.size : null,
      connection: document.querySelector('#transfer-app')?.dataset.connection,
      composeNotice: document.querySelector('[data-compose-notice]')?.textContent,
      rows: rows.slice(0, 8).map(row => {
        const id = row.dataset.messageId;
        const file = owner?.view.messages?.find(m => m.id === id)?.file;
        return { id, phase: row.dataset.filePhase, memberId: row.dataset.memberId,
          targetId: row.querySelector('[data-receiver-id]')?.dataset.receiverId,
          transferId: row.dataset.transferId ?? row.querySelector('[data-receiver-id]')?.dataset.transferId,
          intentId: file?.intentId, requestId: file?.requestId, requestSequence: file?.requestSequence, requestGeneration: file?.requestGeneration,
          sourceId: file?.sourceId, sourceGeneration: file?.sourceGeneration, sourceSequence: file?.sourceSequence,
          cleanupFailure: row.textContent.includes('清理失败'),
          status: row.querySelector('[data-file-status]')?.textContent, statusHidden: row.querySelector('[data-file-status]')?.hidden };
      }),
      capacity: { transfers: 8, channels: 4, failures: 16, beforeUnload: 16, catalog: 32, requests: 16,
        saves: 8, textMessagesPerChannel: 32, ui: 64, retainedPayloadBytes: 0 } };
  };
}
