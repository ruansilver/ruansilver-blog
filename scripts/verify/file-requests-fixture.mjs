export function setupFileRequests({ selfId, members, legacy }) {
  const s = window.fixture = { selfId, members, legacy, events: [], requests: [], controls: [], text: [], sent: [], errors: [],
    pcs: [], channels: [], heldOffers: [], states: {}, capabilities: [], fault: {}, factoryCalls: 0,
    stopped: [], gates: {},
    stats: { reads: 0, maxReadBytes: 0, writes: 0, maxWriteBytes: 0, closes: 0, aborts: 0,
      receivedChunks: 0, trustedChunks: 0, maxFrameBytes: 0, maxBufferedBytes: 0 } };
  const peerIds = members.filter((id) => id !== selfId);
  s.nextPeerIds = [...peerIds];
  const NativePC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePC {
    constructor(...args) {
      super(...args);
      this.fixtureMemberId = s.nextPeerIds.shift();
      s.pcs.push(this);
      this.addEventListener('datachannel', (event) => observe(event.channel, this.fixtureMemberId));
    }
    createDataChannel(...args) {
      const channel = super.createDataChannel(...args);
      observe(channel, this.fixtureMemberId);
      return channel;
    }
  };
  function observe(channel, memberId) {
    s.channels.push({ channel, memberId });
    const nativeSend = channel.send.bind(channel);
    channel.fixtureSend = nativeSend;
    channel.send = (data) => {
      if (channel.label === 'transfer-file-v1') {
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data).byteLength : data.byteLength;
        s.stats.maxFrameBytes = Math.max(s.stats.maxFrameBytes, bytes);
        if (typeof data === 'string') {
          const frame = JSON.parse(data);
          s.controls.push({ direction: 'send', memberId, frame });
          if (s.fault.blockSourceRequests && frame.type === 'file-source-request') {
            s.blockedSourceRequests = (s.blockedSourceRequests ?? 0) + 1;
            throw new DOMException('Injected source control backpressure', 'OperationError');
          }
          if ((s.fault.holdOffers && frame.type === 'file-offer' && frame.requestId)
            || (s.fault.holdRejects && frame.type === 'file-source-reject')) {
            s.heldOffers.push({ memberId, frame });
            return;
          }
        }
      }
      nativeSend(data);
      s.stats.maxBufferedBytes = Math.max(s.stats.maxBufferedBytes, channel.bufferedAmount);
    };
    channel.addEventListener('message', (event) => {
      if (channel.label !== 'transfer-file-v1') return;
      if (typeof event.data === 'string') s.controls.push({ direction: 'receive', memberId, frame: JSON.parse(event.data) });
      else { s.stats.receivedChunks++; s.stats.trustedChunks += Number(event.isTrusted); }
    });
  }
  s.rawSend = (memberId, frame) => {
    const entry = s.channels.findLast((entry) => entry.memberId === memberId && entry.channel.label === 'transfer-file-v1'
      && entry.channel.readyState === 'open');
    if (!entry) throw new Error('File channel missing');
    entry.channel.fixtureSend(JSON.stringify(frame));
  };
  const callbacks = {
    states: (states) => { s.states = Object.fromEntries(states); },
    text: (event) => s.text.push(event), sent: (event) => s.sent.push(event),
    file: (event) => { s.events.push(event); s.owner?.transfer(event); s.transferChanged?.(event); },
    fileCapability: (event) => s.capabilities.push(event), fileCleanupError: (error) => s.errors.push(error),
    fileStopped: (memberId) => {
      const entry = { memberId, state: 'pending' };
      s.stopped.push(entry);
      const cleanup = s.owner?.removeMember(memberId) ?? Promise.resolve();
      s.stopChanged?.(memberId);
      void cleanup.then(() => { entry.state = 'fulfilled'; }, (error) => { entry.state = 'rejected'; entry.errorName = error.name; });
      return cleanup;
    },
  };
  if (!legacy) callbacks.sourceRequests = {
    control: (memberId, frame) => s.owner.control(memberId, frame),
    offered: (memberId, offer) => {
      if (s.fault.offered === 'throw') throw new DOMException('Injected offer callback failure', 'OperationError');
      if (s.fault.offered === 'dispose') { s.callbackDisposal = s.rtc.dispose(); return true; }
      if (s.fault.offered === 'decline') return false;
      return s.owner.offered(memberId, offer);
    },
  };
  s.rtc = window.module.createRtcSession(selfId, (target, payload) => { void window.relaySignal(target, payload); return true; }, callbacks);
  if (!legacy) s.owner = window.module.createFileRequests(s.rtc.files, {
    changed: (snapshot) => {
      s.requests.push(snapshot);
      s.requestChanged?.(snapshot);
      if (s.fault.acceptOnOffered && snapshot.state === 'offered') {
        s.fault.acceptOnOffered = false;
        s.reentrantAccept = s.owner.accept(snapshot.memberId, snapshot.requestId, s.sinkFactory(snapshot.transferId));
        void s.reentrantAccept.catch((error) => { s.reentrantError = { name: error.name, message: error.message }; });
      }
    },
    cleanupError: (error) => s.errors.push(error),
  });
  s.holdGate = (kind) => {
    const gate = { entered: false, released: false };
    gate.promise = new Promise(resolve => { gate.release = () => { gate.released = true; resolve(); }; });
    s.gates[kind] = gate;
  };
  s.waitGate = async (kind) => {
    const gate = s.gates[kind];
    if (gate && !gate.entered) { gate.entered = true; await gate.promise; }
  };
  s.makeFile = ({ sizeBytes, seed = 0, name = 'same-name.bin', mediaType = 'application/octet-stream' }) => {
    const parts = [];
    for (let offset = 0; offset < sizeBytes; offset += 65536) {
      parts.push(Uint8Array.from({ length: Math.min(65536, sizeBytes - offset) }, (_, i) => ((offset + i) * 31 + Math.floor((offset + i) / 251) + seed) & 255));
    }
    const file = new File(parts, name, { type: mediaType });
    file.arrayBuffer = () => { throw new Error('Whole File read forbidden'); };
    file.slice = (start, end) => {
      const blob = File.prototype.slice.call(file, start, end);
      return { async arrayBuffer() {
        s.stats.reads++;
        s.stats.maxReadBytes = Math.max(s.stats.maxReadBytes, end - start);
        await s.waitGate('read');
        return blob.arrayBuffer();
      } };
    };
    return file;
  };
  s.submit = ({ sourceId, targets, ...specification }) => s.owner.submit([{ sourceId, file: s.makeFile(specification) }], targets);
  s.sinkFactory = (id) => async () => {
    s.factoryCalls++;
    const abortFailure = s.fault.abortFailure;
    await s.waitGate('opening');
    await window.hostOpen(id);
    let writtenBytes = 0;
    return {
      get writtenBytes() { return writtenBytes; },
      async write(offsetBytes, bytes) {
        if (offsetBytes !== writtenBytes) throw new Error('Non-contiguous write');
        s.stats.writes++;
        s.stats.maxWriteBytes = Math.max(s.stats.maxWriteBytes, bytes.byteLength);
        await s.waitGate('write');
        let binary = '';
        for (const byte of bytes) binary += String.fromCharCode(byte);
        await window.hostWrite(id, btoa(binary));
        writtenBytes += bytes.byteLength;
      },
      async close() { s.stats.closes++; await s.waitGate('close'); await window.hostClose(id); return { sizeBytes: writtenBytes }; },
      async abort() { s.stats.aborts++; await window.hostClose(id);
        if (abortFailure) throw new DOMException('Injected abort failure', 'AbortCleanupError'); },
    };
  };
  s.acceptFirst = (memberId, transferId) => s.rtc.files.accept(memberId, transferId, s.sinkFactory(transferId));
  s.acceptRequest = (memberId, requestId, transferId) => s.owner.accept(memberId, requestId, s.sinkFactory(transferId));
}

