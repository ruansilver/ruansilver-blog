import { createTransferMeasurementSummary, transferMeasurementFrame } from './transfer-measurement-summary.mjs';

// Passive product telemetry. Every collection has a hard capacity; payloads,
// selected Files and pending read promises never enter a snapshot or history.
export function observeFileDownloadMeasurement() {
  const summary = createTransferMeasurementSummary();
  const controls = ['file-offer', 'file-accept', 'file-ack', 'file-window', 'file-end', 'file-delivered', 'file-reject', 'file-cancel'];
  const channels = [], transfers = [], failures = [], beforeUnload = new Set();
  const state = { overflow: 0, invalid: 0, pickerCalls: 0, clicks: 0, trustedClicks: 0, activeClicks: 0,
    firstClickAtMs: null, lastClickAtMs: null, nonV3: 0, hello: { sent: 0, received: 0 },
    sourceReads: { count: 0, bytes: 0, maxBytes: 0 }, leases: { joined: 0, resumed: 0, firstExpiryAtMs: null, lastExpiryAtMs: null } };
  const safe = value => Number.isSafeInteger(value) && value >= 0;
  const track = (id, channelId) => {
    let transfer = transfers.find(item => item.id === id && item.channelId === channelId);
    if (!transfer) {
      if (transfers.length === 8) { state.overflow++; return null; }
      transfer = { id, channelId, sizeBytes: null, sentBytes: 0, receivedBytes: 0, sentFrames: 0, receivedFrames: 0,
        writtenBytes: 0, sendLimitBytes: 0, maxOutstandingBytes: 0, maxCreditBytes: 0, maxPendingBytes: 0,
        sentFirstAtMs: null, sentLastAtMs: null, receivedFirstAtMs: null, receivedLastAtMs: null,
        controls: Object.fromEntries(['sent', 'received'].map(direction => [direction,
          Object.fromEntries(controls.map(type => [type, { count: 0, first: null, last: null }]))])) };
      transfers.push(transfer);
    }
    return transfer;
  };
  const record = (channel, channelId, data, direction) => {
    const atMs = Date.now();
    summary.recordFrame(direction, channel, data, { outcome: direction === 'sent' ? 'native-send' : 'received', atMs,
      bufferedAmountBytes: channel.bufferedAmount });
    const metadata = transferMeasurementFrame(channel, data);
    if (typeof data === 'string') {
      if (data.length > 2048) { state.invalid++; return; }
      let frame;
      try { frame = JSON.parse(data); } catch { state.invalid++; return; }
      // The final product speaks the v4 file protocol while historical
      // fixtures still exercise v3. Count only frames outside both supported
      // protocol versions as invalid-version observations.
      if (frame.version !== 3 && frame.version !== 4) state.nonV3++;
      if (frame.type === 'file-hello') { state.hello[direction]++; return; }
      if (!metadata.transferId || !controls.includes(frame.type)) { state.invalid++; return; }
      const transfer = track(metadata.transferId, channelId); if (!transfer) return;
      const value = { atMs, version: frame.version };
      for (const key of ['sizeBytes', 'chunkBytes', 'writtenBytes', 'sendLimitBytes', 'windowBytes']) {
        if (safe(frame[key])) value[key] = frame[key];
      }
      if (typeof frame.sha256 === 'string' && /^[0-9a-f]{64}$/.test(frame.sha256)) value.sha256 = frame.sha256;
      const slot = transfer.controls[direction][frame.type];
      slot.count++; slot.first ??= value; slot.last = value;
      if (frame.type === 'file-offer') transfer.sizeBytes = frame.sizeBytes;
      if (frame.type === 'file-accept' || frame.type === 'file-ack') {
        if (!safe(frame.writtenBytes) || !safe(frame.sendLimitBytes)) { state.invalid++; return; }
        transfer.writtenBytes = frame.writtenBytes; transfer.sendLimitBytes = frame.sendLimitBytes;
        transfer.maxCreditBytes = Math.max(transfer.maxCreditBytes, frame.sendLimitBytes - frame.writtenBytes);
      }
    } else {
      if (metadata.type !== 'file-chunk' || metadata.header !== 'read') { state.invalid++; return; }
      const transfer = track(metadata.transferId, channelId); if (!transfer) return;
      if (metadata.offsetBytes !== transfer[direction + 'Bytes']) state.invalid++;
      transfer[direction + 'Bytes'] += metadata.bytes - 28; transfer[direction + 'Frames']++;
      transfer[direction + 'FirstAtMs'] ??= atMs; transfer[direction + 'LastAtMs'] = atMs;
    }
    const transfer = transfers.find(item => item.id === metadata.transferId && item.channelId === channelId);
    if (transfer) {
      transfer.maxOutstandingBytes = Math.max(transfer.maxOutstandingBytes, transfer.sentBytes - transfer.writtenBytes);
      transfer.maxPendingBytes = Math.max(transfer.maxPendingBytes, transfer.receivedBytes - transfer.writtenBytes);
    }
  };
  const watch = channel => {
    if (channel.label !== 'transfer-file-v1') return;
    if (channels.length === 4) { state.overflow++; return; }
    const channelId = channels.length; channels.push(channel);
    const send = channel.send;
    channel.send = function(data) { const result = Reflect.apply(send, this, [data]); record(this, channelId, data, 'sent'); return result; };
    channel.addEventListener('message', event => record(channel, channelId, event.data, 'received'));
  };
  const PC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends PC {
    constructor(...args) { super(...args); this.addEventListener('datachannel', event => watch(event.channel)); }
    createDataChannel(...args) { const channel = super.createDataChannel(...args); watch(channel); return channel; }
  };
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', event => {
        if (typeof event.data !== 'string' || event.data.length > 65536) return;
        try {
          const frame = JSON.parse(event.data);
          if (['join-accepted', 'resume-accepted'].includes(frame.type)) {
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
  document.addEventListener('click', event => {
    if (!event.target.closest?.('[data-action=accept-file]')) return;
    state.clicks++; state.trustedClicks += Number(event.isTrusted); state.activeClicks += Number(navigator.userActivation.isActive);
    state.firstClickAtMs ??= Date.now(); state.lastClickAtMs = Date.now();
  }, true);
  window.__downloadMeasurement = () => ({ ...state, sourceReads: { ...state.sourceReads }, leases: { ...state.leases },
    atMs: Date.now(), transfers, failures, beforeUnload: beforeUnload.size,
    channels: channels.map(channel => ({ state: channel.readyState, bufferedAmount: channel.bufferedAmount })),
    summary: summary.snapshot(), iframeCount: document.querySelectorAll('[data-transfer-download]').length,
    memory: performance.memory ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize } : null,
    connection: document.querySelector('#transfer-app')?.dataset.connection,
    composeNotice: document.querySelector('[data-compose-notice]')?.textContent,
    rows: [...document.querySelectorAll('[data-file-phase]')].slice(0, 8).map(row => ({ id: row.dataset.messageId,
      phase: row.dataset.filePhase, transferId: row.dataset.transferId,
      cleanupFailure: row.textContent.includes('清理失败'),
      status: row.querySelector('[data-file-status]')?.textContent, statusHidden: row.querySelector('[data-file-status]')?.hidden })),
    capacity: { transfers: 8, channels: 4, failures: 16, beforeUnload: 16, retainedPayloadBytes: 0 } });
}
