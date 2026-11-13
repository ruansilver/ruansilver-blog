import { createTransferNativeMeasurement } from './transfer-native-measurement.mjs';

// One selected source broadcasts to at most five receivers. Telemetry keeps fixed
// direction slots and counters without per-frame/read/write or payload history.
export function observeFileV2Measurement(configuration) {
  const state = window.__nativeProduct = {
    calls: [], frames: [], reads: [], selected: [], inputEvents: [], pcs: [], channels: [], sockets: [],
    unhandled: [], members: [], releases: {}, diagnostics: [], unexpectedDiagnostics: 0, finally: [],
    realmId: crypto.randomUUID(), configuration, direction: null, directions: [],
  };
  const directionCapacity = configuration.recipientCount ?? 1;
  const directionsById = new Map(), channelDirections = new WeakMap(), channelPeers = new WeakMap();
  const pendingTexts = new Map();
  const confirmedPeers = new Map();
  const counts = () => ({ started: 0, settled: 0, rejected: 0 });
  const now = () => performance.timeOrigin + performance.now();
  const handles = new WeakMap(), streams = new WeakMap(), selectedFiles = new WeakMap(), liveStreams = new Map();
  state.layerStreams = new Set();
  const nativeAbort = FileSystemWritableFileStream.prototype.abort;
  Object.defineProperty(state, 'liveStreamCount', { get: () => liveStreams.size + state.layerStreams.size });
  state.rtcPaths = async () => {
    const peers = [];
    for (const [pcIndex, pc] of state.pcs.entries()) {
      if (pc.connectionState === 'closed') continue;
      const stats = await pc.getStats(), records = [...stats.values()];
      const transport = records.find(item => item.type === 'transport' && item.selectedCandidatePairId);
      const selected = transport ? stats.get(transport.selectedCandidatePairId)
        : records.find(item => item.type === 'candidate-pair' && item.nominated && item.state === 'succeeded');
      const candidate = value => value ? { candidateType: value.candidateType ?? null, protocol: value.protocol ?? null,
        relayProtocol: value.relayProtocol ?? null, tcpType: value.tcpType ?? null } : null;
      peers.push({ pcIndex, connectionState: pc.connectionState,
        selectedPairId: selected?.id ?? null, nominated: selected?.nominated ?? null, state: selected?.state ?? null,
        currentRoundTripTimeSeconds: selected?.currentRoundTripTime ?? null,
        bytesSent: selected?.bytesSent ?? null, bytesReceived: selected?.bytesReceived ?? null,
        local: candidate(selected && stats.get(selected.localCandidateId)),
        remote: candidate(selected && stats.get(selected.remoteCandidateId)),
        channels: records.filter(item => item.type === 'data-channel').map(item => ({ label: item.label,
          state: item.state, bytesSent: item.bytesSent, bytesReceived: item.bytesReceived })) });
    }
    return { memberId: state.memberId, atMs: now(), peers };
  };
  function fail(reason) {
    state.observationFailures ??= {};
    state.observationFailures[reason] = (state.observationFailures[reason] ?? 0) + 1;
  }
  state.confirmPeers = entries => {
    if (entries.length > directionCapacity) { fail('peer-capacity'); return; }
    for (const { transferId, memberId } of entries) {
      if (!directionsById.has(transferId) || !state.members.includes(memberId) || memberId === state.memberId) {
        fail('peer-identity'); continue;
      }
      confirmedPeers.set(transferId, memberId);
    }
  };
  function nativeMeasurement(record) {
    if (!record.nativeMeasurement) {
      const peerId = confirmedPeers.get(record.transferId) ?? (directionCapacity === 1
        ? state.members.find(id => id !== state.memberId) : null);
      if (!peerId) throw new Error('Native measurement requires the confirmed product receiver');
      record.nativeMeasurement = createTransferNativeMeasurement({ realmId: state.realmId, memberId: state.memberId,
        peerId, transferId: record.transferId,
        sourceId: record.outgoing ? 'selected-1' : null, sinkId: record.outgoing ? null : 'native-1' });
    }
    return record.nativeMeasurement;
  }
  function direction(frame, outgoing, channel) {
    const existing = directionsById.get(frame.transferId);
    if (existing) {
      if (channelDirections.get(channel) !== existing || existing.outgoing !== outgoing) fail('transfer-identity');
      return existing;
    }
    if (state.directions.length >= (outgoing ? directionCapacity : 1) || channelDirections.has(channel)) {
      fail('transfer-capacity'); return null;
    }
    const record = {
      transferId: frame.transferId, outgoing, sizeBytes: frame.sizeBytes, chunkBytes: frame.chunkBytes,
      wireBytes: 0, binaryFrames: 0, writtenBytes: 0, sendLimitBytes: 0,
      firstAckChunks: null, firstBinaryAtMs: null, lastBinaryAtMs: null, finalWrittenAtMs: null,
      firstReadAtMs: null, savedAtMs: null, maxOutstandingBytes: 0, maxCreditBytes: 0,
      maxBufferedAmountBytes: 0, maxReadBytes: 0, readBytes: 0, readCount: 0,
      readPending: 0, maxReadPending: 0, ackCount: 0, windowRequests: 0,
      creditDigest: 2166136261, wireDigest: 2166136261, trustedBinaryFrames: 0,
      nativeMeasurement: null,
    };
    state.directions.push(record); state.direction ??= record;
    directionsById.set(frame.transferId, record); channelDirections.set(channel, record);
    return record;
  }
  state.measureRead = (transferId, call) => {
    const previous = state.readDirection;
    state.readDirection = directionsById.get(transferId);
    if (!state.readDirection?.outgoing) fail('read-identity');
    try { return call(); }
    finally { state.readDirection = previous; }
  };
  function fold(record, key, value) {
    // Rolling diagnostic fingerprints are supplemental to exact cursor checks
    // and the independent final SHA. They never certify payload integrity.
    record[key] = Math.imul(record[key] ^ (value >>> 0), 16777619) >>> 0;
  }
  function operation(call, name, native, receiver, args, success) {
    const actual = call.actualNative[name] ??= counts();
    const exposed = call.productExposed[name] ??= counts();
    actual.started++; actual.startedAtMs = now();
    let promise;
    try {
      promise = nativeMeasurement(directionsById.get(call.transferId)).invoke(name, native, receiver, args,
        name === 'write' ? args[0].byteLength : 0);
    } catch (error) {
      actual.rejected++; actual.settled++; exposed.started++; exposed.rejected++; exposed.settled++;
      fail('native-throw'); throw error;
    }
    promise.then(value => {
      actual.settled++; actual.settledAtMs = now(); success?.(value);
    }, () => { actual.rejected++; actual.settled++; actual.settledAtMs = now(); });
    if (name === 'write' && configuration.writeDelayMs) {
      promise = promise.then(value => new Promise(resolve => setTimeout(() => resolve(value), configuration.writeDelayMs)));
    }
    exposed.started++; exposed.startedAtMs = now();
    promise.then(() => {
      exposed.settled++; exposed.settledAtMs = now();
      if (name === 'write') {
        call.productWrittenBytes = (call.productWrittenBytes ?? 0) + args[0].byteLength;
        call.lastProductWriteAtMs = exposed.settledAtMs;
      }
    }, () => { exposed.rejected++; exposed.settled++; exposed.settledAtMs = now(); });
    if (name !== 'picker') call.operations[name] = exposed;
    return promise;
  }
  state.forceCleanup = async () => {
    for (const stream of [...liveStreams.keys(), ...state.layerStreams]) {
      const result = { operation: 'original-native-abort', started: 1, settled: 0, rejected: 0 };
      state.finally.push(result);
      try { await Reflect.apply(nativeAbort, stream, []); liveStreams.delete(stream); state.layerStreams.delete(stream); }
      catch (error) { result.name = error.name; result.rejected++; }
      finally { result.settled++; }
    }
    return { operations: state.finally, liveStreamsRemaining: liveStreams.size + state.layerStreams.size, unapproved: [] };
  };
  state.snapshot = () => {
    const directions = state.directions.map(record => {
      const { nativeMeasurement: native, ...scalars } = record;
      return { ...scalars, native: native?.snapshot() ?? null };
    });
    const first = directions[0];
    return { direction: first ? Object.fromEntries(Object.entries(first).filter(([key]) => key !== 'native')) : null,
      directions, native: first?.native ?? null, calls: state.calls,
      controls: state.frames, selected: state.selected, failures: state.observationFailures ?? {},
      capacity: { transferDirections: state.direction?.outgoing ? directionCapacity : 1, nativeCalls: 1, controlRecords: 8 * directionCapacity, selectedFiles: 1,
        textPending: 5, retainedPayloadBytes: 0, retainedFrameHistory: 0, retainedReadHistory: 0, retainedWriteHistory: 0, worstActiveTextRecords: 1 },
      hash: state.hashTiming, waits: configuration.version === 2 ? state.waitTiming : null, longTasks: state.longTasks,
      diagnostics: state.diagnostics, unexpectedDiagnostics: state.unexpectedDiagnostics, unhandled: state.unhandled,
      lease: state.leaseSnapshot(), text: { ...state.text, histogram: [...state.text.histogram] } };
  };
  state.seal = () => { for (const record of state.directions) record.nativeMeasurement?.seal(); state.stopLongTasks?.(); };
  state.hashTiming = { updateCount: 0, updateBytes: 0, updateSumMs: 0, updateMaxMs: 0,
    digestCount: 0, digestSumMs: 0, failures: 0, finalHashAtMs: null };
  state.waitTiming = Object.fromEntries(['credit', 'buffer', 'read', 'fairness'].map(kind => [kind, { count: 0, sumMs: 0, maxMs: 0 }]));
  state.measureWait = (reason, yieldTask, durationMs) => {
    const stats = state.waitTiming[yieldTask ? 'fairness' : reason ?? 'read'];
    stats.count++; stats.sumMs += durationMs; stats.maxMs = Math.max(stats.maxMs, durationMs);
  };
  state.measureHash = (name, hash, bytes) => {
    const started = performance.now();
    try {
      const result = name === 'update' ? hash.update(bytes) : hash.digest(configuration.version === 1 ? undefined : 'binary');
      if (name === 'update') {
        state.hashTiming.updateCount++; state.hashTiming.updateBytes += bytes.byteLength;
        if (state.hashTiming.updateBytes === state.directions.reduce((total, record) => total + record.sizeBytes, 0)) state.hashTiming.finalHashAtMs = now();
      } else state.hashTiming.digestCount++;
      return result;
    } catch (error) { state.hashTiming.failures++; throw error; }
    finally {
      const duration = performance.now() - started;
      if (name === 'update') {
        state.hashTiming.updateSumMs += duration;
        state.hashTiming.updateMaxMs = Math.max(state.hashTiming.updateMaxMs, duration);
      } else state.hashTiming.digestSumMs += duration;
    }
  };
  state.longTasks = { count: 0, durationSumMs: 0, durationMaxMs: 0 };
  if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
    const observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        state.longTasks.count++; state.longTasks.durationSumMs += entry.duration;
        state.longTasks.durationMaxMs = Math.max(state.longTasks.durationMaxMs, entry.duration);
      }
    });
    observer.observe({ type: 'longtask' });
    state.stopLongTasks = () => observer.disconnect();
  }
  const latencyStats = () => ({ latencyCount: 0, latencySumMs: 0, latencyMinMs: null, latencyMaxMs: null,
    histogram: new Array(13).fill(0), upperBoundsMs: [0, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 5000, null] });
  state.text = { sent: 0, acknowledged: 0, received: 0, unmatched: 0, pending: null,
    worstActive: null, peers: [],
    activeSent: 0, activeAcknowledged: 0, activeAckArrival: 0, zeroWrittenSent: 0, completedSent: 0,
    activeFirstSentAtMs: null, activeLastSentAtMs: null, activeFirstWrittenBytes: null, activeLastWrittenBytes: null,
    ...latencyStats(), activeLatency: latencyStats(), completedLatency: latencyStats(), zeroWrittenLatency: latencyStats() };
  const consoleError = console.error;
  console.error = (...args) => {
    if (args[0] === 'Transfer file operation failed' && state.diagnostics.length < 8) state.diagnostics.push({ stage: args[1]?.stage, name: args[1]?.name });
    else state.unexpectedDiagnostics++;
    return Reflect.apply(consoleError, console, args);
  };
  document.addEventListener('change', event => {
    if (!(event.target instanceof HTMLInputElement) || event.target.type !== 'file') return;
    for (const file of event.target.files) {
      if (state.selected.length) { fail('selection-capacity'); continue; }
      selectedFiles.set(file, 1);
      state.layerSource = file;
      state.selected.push({ selectedId: 1, sizeBytes: file.size, nativeFile: file instanceof File, trusted: event.isTrusted });
    }
  }, true);
  document.addEventListener('click', event => {
    const button = event.target.closest?.('[data-action=accept-file]');
    if (button) state.click = { transferId: button.closest('[data-transfer-id]')?.dataset.transferId, trusted: event.isTrusted };
  }, true);
  const picker = window.showSaveFilePicker;
  state.layerPicker = picker?.bind(window);
  state.nativePickerAvailable = typeof picker === 'function';
  if (picker) window.showSaveFilePicker = function(...args) {
    if (state.calls.length) fail('picker-capacity');
    const row = state.preflight?.row, hint = row?.querySelector('[data-file-hint]'), button = row?.querySelector('[data-action=accept-file]');
    const call = { sinkId: 1, transferId: state.click?.transferId, memberId: state.memberId,
      trusted: state.click?.trusted, active: navigator.userActivation.isActive,
      sameRow: row?.dataset.transferId === state.click?.transferId,
      hint: window.__fileVisibility(hint), button: window.__fileVisibility(button),
      operations: {}, actualNative: {}, productExposed: {}, startedAtMs: now() };
    state.calls.push(call);
    return operation(call, 'picker', picker, this, args, handle => {
      call.nativeHandle = handle instanceof FileSystemFileHandle; handles.set(handle, call);
    });
  };
  for (const name of ['createWritable', 'getFile']) {
    const native = FileSystemFileHandle.prototype[name];
    FileSystemFileHandle.prototype[name] = function(...args) {
      const call = handles.get(this);
      if (!call) return Reflect.apply(native, this, args);
      if (name === 'createWritable') call.keepExistingData = args[0]?.keepExistingData;
      return operation(call, name, native, this, args, value => {
        if (name === 'createWritable') {
          call.nativeStream = value instanceof FileSystemWritableFileStream;
          streams.set(value, call); liveStreams.set(value, call);
        } else call.finalSizeBytes = value.size;
      });
    };
  }
  for (const name of ['write', 'close', 'abort']) {
    const native = FileSystemWritableFileStream.prototype[name];
    FileSystemWritableFileStream.prototype[name] = function(...args) {
      const call = streams.get(this);
      if (!call) return Reflect.apply(native, this, args);
      if (name === 'write') {
        call.writeBytes = (call.writeBytes ?? 0) + args[0].byteLength;
        call.maxWriteBytes = Math.max(call.maxWriteBytes ?? 0, args[0].byteLength);
        call.pendingWrites = (call.pendingWrites ?? 0) + 1;
        call.maxPendingWrites = Math.max(call.maxPendingWrites ?? 0, call.pendingWrites);
      }
      const promise = operation(call, name, native, this, args, () => {
        if (name === 'write') call.actualWrittenBytes = (call.actualWrittenBytes ?? 0) + args[0].byteLength;
        else liveStreams.delete(this);
      });
      if (name === 'write') promise.then(() => { call.pendingWrites--; }, () => { call.pendingWrites--; });
      return promise;
    };
  }
  const slice = File.prototype.slice;
  File.prototype.slice = function(start, end, ...args) {
    const blob = Reflect.apply(slice, this, [start, end, ...args]);
    if (!selectedFiles.has(this)) return blob;
    const native = blob.arrayBuffer;
    blob.arrayBuffer = function() {
      const record = state.readDirection ?? state.direction;
      if (!record?.outgoing) { fail('read-direction'); return Reflect.apply(native, this, []); }
      if (start !== record.readBytes) fail('read-offset');
      record.firstReadAtMs ??= now(); record.readBytes = end; record.readCount++;
      record.maxReadBytes = Math.max(record.maxReadBytes, end - start);
      record.readPending++; record.maxReadPending = Math.max(record.maxReadPending, record.readPending);
      const result = nativeMeasurement(record).invoke('read', native, this, [], end - start);
      result.then(() => { record.readPending--; }, () => { record.readPending--; });
      return result;
    };
    return blob;
  };
  function control(frame, outgoing, channel) {
    if (frame.type === 'file-hello') return;
    const record = frame.type === 'file-offer' ? direction(frame, outgoing, channel) : channelDirections.get(channel);
    if (!record || frame.transferId !== record.transferId) { fail('control-identity'); return; }
    if (frame.type === 'file-accept' || frame.type === 'file-ack') {
      if (outgoing === record.outgoing) { fail('credit-direction'); return; }
      const written = frame.type === 'file-accept' ? 0 : frame.writtenBytes;
      const limit = frame.version === 1 ? Math.min(record.sizeBytes, written + record.chunkBytes) : frame.sendLimitBytes;
      if (written < record.writtenBytes || written > record.wireBytes || limit < record.sendLimitBytes
        || limit < record.wireBytes || limit > record.sizeBytes) fail('credit-range');
      if (frame.version === 2 && limit - written > 32 * 1024 * 1024) fail('credit-window-capacity');
      if (frame.type === 'file-ack') {
        record.firstAckChunks ??= record.binaryFrames; record.ackCount++;
        if (outgoing && written > (state.calls[0]?.productWrittenBytes ?? 0)) fail('ack-before-product-write');
        if (written === record.sizeBytes) record.finalWrittenAtMs ??= now();
      }
      record.writtenBytes = written; record.sendLimitBytes = limit;
      record.maxCreditBytes = Math.max(record.maxCreditBytes, limit - written);
      fold(record, 'creditDigest', written); fold(record, 'creditDigest', limit);
      return;
    }
    if (frame.type === 'file-window') { record.windowRequests++; return; }
    if (frame.type === 'file-saved') record.savedAtMs = now();
    if (state.frames.length < 8 * directionCapacity) state.frames.push({ ...frame, direction: outgoing ? 'sent' : 'received', atMs: now() });
    else fail('control-record-capacity');
    record.maxBufferedAmountBytes = Math.max(record.maxBufferedAmountBytes, channel.bufferedAmount);
  }
  function binary(data, outgoing, channel, trusted) {
    const record = channelDirections.get(channel);
    if (!record || outgoing !== record.outgoing || !(data instanceof ArrayBuffer)) { fail('binary-direction'); return; }
    const view = new DataView(data);
    const offset = Number(view.getBigUint64(20)), payload = data.byteLength - 28;
    let hex = '';
    for (let index = 4; index < 20; index++) hex += view.getUint8(index).toString(16).padStart(2, '0');
    const transferId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    if (transferId !== record.transferId) fail('binary-identity');
    if (view.getUint32(0) !== 0x52534631 || data.byteLength > 16384 || offset !== record.wireBytes
      || payload !== Math.min(record.chunkBytes, record.sizeBytes - record.wireBytes)) fail('binary-offset-or-size');
    record.wireBytes += payload; record.binaryFrames++;
    if (record.wireBytes > record.sendLimitBytes) fail('binary-credit');
    if (trusted) record.trustedBinaryFrames++;
    record.firstBinaryAtMs ??= now(); record.lastBinaryAtMs = now();
    record.maxOutstandingBytes = Math.max(record.maxOutstandingBytes, record.wireBytes - record.writtenBytes);
    record.maxBufferedAmountBytes = Math.max(record.maxBufferedAmountBytes, channel.bufferedAmount);
    fold(record, 'wireDigest', offset); fold(record, 'wireDigest', payload);
  }
  function bind(channel, pc) {
    if (state.channels.length >= 10) { fail('channel-capacity'); return; }
    state.channels.push(channel); channelPeers.set(channel, pc);
    if (channel.label === 'transfer-text-v1' && channel.protocol === 'transfer-text-v1') {
      const peer = { channelIndex: state.channels.length - 1, sent: 0, acknowledged: 0, received: 0, unmatched: 0 };
      if (state.text.peers.length >= 5) { fail('text-peer-capacity'); return; }
      state.text.peers.push(peer);
      const progress = () => {
        const fileChannel = state.channels.find(candidate => candidate.label === 'transfer-file-v1'
          && channelPeers.get(candidate) === pc && candidate.readyState === 'open');
        const record = channelDirections.get(fileChannel) ?? state.direction;
        return { writtenBytes: record?.writtenBytes ?? 0, sizeBytes: record?.sizeBytes ?? null,
          fileBufferedAmount: fileChannel?.bufferedAmount ?? null };
      };
      const updatePending = () => { state.text.pending = pendingTexts.size ? { count: pendingTexts.size } : null; };
      const send = channel.send;
      channel.send = function(data) {
        const frame = JSON.parse(data);
        const result = Reflect.apply(send, this, [data]);
        if (frame.type === 'text') {
          if (pendingTexts.has(channel) || pendingTexts.size >= 5) { fail('text-capacity'); return result; }
          const { writtenBytes, sizeBytes, fileBufferedAmount } = progress();
          const active = writtenBytes > 0 && writtenBytes < sizeBytes;
          const phase = active ? 'activeLatency' : writtenBytes === sizeBytes ? 'completedLatency' : 'zeroWrittenLatency';
          const pending = { sequence: frame.sequence, atMs: now(), active, writtenBytes, phase,
            fileBufferedAtSend: fileBufferedAmount };
          pendingTexts.set(channel, pending); updatePending();
          state.text.sent++; peer.sent++; state.text.activeSent += Number(active);
          if (active) {
            state.text.activeFirstSentAtMs ??= pending.atMs; state.text.activeLastSentAtMs = pending.atMs;
            state.text.activeFirstWrittenBytes ??= writtenBytes; state.text.activeLastWrittenBytes = writtenBytes;
          }
          state.text.zeroWrittenSent += Number(writtenBytes === 0);
          state.text.completedSent += Number(sizeBytes !== null && writtenBytes === sizeBytes);
        }
        return result;
      };
      channel.addEventListener('message', event => {
        const frame = JSON.parse(event.data);
        if (frame.type === 'text') { state.text.received++; peer.received++; }
        if (frame.type !== 'text-ack') return;
        const pending = pendingTexts.get(channel);
        if (!pending || pending.sequence !== frame.sequence) { state.text.unmatched++; peer.unmatched++; return; }
        const ackAtMs = now(), duration = ackAtMs - pending.atMs;
        const stats = state.text;
        pendingTexts.delete(channel); updatePending(); stats.acknowledged++; peer.acknowledged++;
        stats.activeAcknowledged += Number(pending.active);
        const { writtenBytes, sizeBytes } = progress();
        if (pending.active && (!stats.worstActive || duration > stats.worstActive.durationMs)) {
          stats.worstActive = { sequence: pending.sequence, channelIndex: peer.channelIndex,
            sentAtMs: pending.atMs, ackAtMs, writtenAtSend: pending.writtenBytes, writtenAtAck: writtenBytes,
            fileBufferedAtSend: pending.fileBufferedAtSend, durationMs: duration };
        }
        stats.activeAckArrival += Number(writtenBytes > 0 && writtenBytes < sizeBytes);
        for (const latency of [stats, stats[pending.phase]]) {
          latency.latencyCount++; latency.latencySumMs += duration;
          latency.latencyMinMs = Math.min(latency.latencyMinMs ?? duration, duration);
          latency.latencyMaxMs = Math.max(latency.latencyMaxMs ?? duration, duration);
          const index = latency.upperBoundsMs.findIndex(upper => upper === null || duration <= upper);
          latency.histogram[index]++;
        }
      });
      return;
    }
    if (channel.label !== 'transfer-file-v1' || channel.protocol !== 'transfer-file-v1') return;
    const send = channel.send;
    let pendingAck = null, ackTimer = null;
    channel.send = function(data) {
      const frame = typeof data === 'string' ? JSON.parse(data) : null;
      if (frame?.type === 'file-ack' && configuration.ackDelayMs) {
        // One mergeable ACK slot. Delay begins with the first pending update.
        pendingAck = data;
        if (ackTimer === null) ackTimer = setTimeout(() => {
          const latest = pendingAck; pendingAck = null; ackTimer = null;
          if (channel.readyState !== 'open') return;
          Reflect.apply(send, channel, [latest]); control(JSON.parse(latest), true, channel);
        }, configuration.ackDelayMs);
        return;
      }
      const result = Reflect.apply(send, this, [data]);
      if (frame) control(frame, true, channel); else binary(data, true, channel, false);
      return result;
    };
    channel.addEventListener('close', () => { clearTimeout(ackTimer); ackTimer = null; pendingAck = null; });
    channel.addEventListener('message', event => {
      if (typeof event.data === 'string') control(JSON.parse(event.data), false, channel);
      else binary(event.data, false, channel, event.isTrusted);
    });
  }
  const PC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends PC {
    constructor(...args) {
      super(...args); if (state.pcs.length < 5) state.pcs.push(this); else fail('pc-capacity'); this.addEventListener('datachannel', event => bind(event.channel, this));
    }
    createDataChannel(...args) { const result = super.createDataChannel(...args); bind(result, this); return result; }
  };
  const acceptances = [];
  let acceptanceCount = 0, leaseBaseline = null;
  state.captureLeaseBaseline = () => {
    const initial = acceptances[0];
    if (!initial) throw new Error('Expected accepted room authorization');
    leaseBaseline = { memberId: state.memberId, initial: { ...initial },
      pcs: state.pcs.filter(pc => pc.connectionState === 'connected'),
      channels: state.channels.filter(channel => channel.readyState === 'open'),
      beforeExpiry: null, firstAfterExpiry: null, latestAfterExpiry: null };
    return state.leaseSnapshot();
  };
  state.leaseSnapshot = () => {
    if (!leaseBaseline) return { captured: false, acceptanceCount, acceptances };
    const progress = { atMs: now(), writtenBytes: state.directions.reduce((total, record) => total + record.writtenBytes, 0),
      actualWrittenBytes: state.calls.reduce((total, call) => total + (call.actualWrittenBytes ?? 0), 0),
      activeDirections: state.directions.filter(record => record.writtenBytes > 0 && record.writtenBytes < record.sizeBytes).length };
    if (progress.atMs <= leaseBaseline.initial.authorizationExpiresAtMs) leaseBaseline.beforeExpiry = progress;
    else if (progress.activeDirections) {
      leaseBaseline.firstAfterExpiry ??= progress; leaseBaseline.latestAfterExpiry = progress;
    }
    return { captured: true, initial: leaseBaseline.initial, acceptanceCount, acceptances,
      sockets: state.sockets.map((socket, socketIndex) => ({ socketIndex, readyState: socket.readyState })),
      baselinePcCount: leaseBaseline.pcs.length, baselineChannelCount: leaseBaseline.channels.length,
      sameMember: state.memberId === leaseBaseline.memberId,
      samePcs: leaseBaseline.pcs.every(pc => pc.connectionState === 'connected' && state.pcs.includes(pc))
        && state.pcs.filter(pc => pc.connectionState === 'connected').length === leaseBaseline.pcs.length,
      sameChannels: leaseBaseline.channels.every(channel => channel.readyState === 'open' && state.channels.includes(channel))
        && state.channels.filter(channel => channel.readyState === 'open').length === leaseBaseline.channels.length,
      beforeExpiry: leaseBaseline.beforeExpiry, firstAfterExpiry: leaseBaseline.firstAfterExpiry,
      latestAfterExpiry: leaseBaseline.latestAfterExpiry };
  };
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(...args) {
      super(...args);
      if (state.sockets.length < 32) state.sockets.push(this); else fail('socket-capacity');
      const socketIndex = state.sockets.length - 1;
      this.addEventListener('message', ({ data }) => {
        const frame = JSON.parse(data);
        if (['join-accepted', 'resume-accepted'].includes(frame.type)) {
          state.memberId = frame.memberId; acceptanceCount++;
          const accepted = { type: frame.type, memberId: frame.memberId, socketIndex,
            authorizationExpiresAtMs: frame.authorizationExpiresAtMs, atMs: now() };
          if (acceptances.length === 4) acceptances.splice(1, 1);
          acceptances.push(accepted);
        }
        if (Array.isArray(frame.members)) state.members = frame.members.map(({ memberId }) => memberId);
      });
    }
  };
  window.addEventListener('unhandledrejection', event => {
    if (state.unhandled.length < 8) state.unhandled.push(event.reason?.name ?? 'unknown');
    else fail('unhandled-capacity');
  });
}
