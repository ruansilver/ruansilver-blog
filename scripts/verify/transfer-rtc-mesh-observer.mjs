// Installed only in isolated test contexts. SDP is used for identity matching
// in memory; snapshots contain no SDP, candidate, token, address or text.
export function observeMesh() {
  const state = window.__mesh = { selfId: null, members: [], pairs: [], signals: [], frames: [], errors: [], states: [],
    sockets: [], attempts: [], apiCalls: [], faults: {} };
  state.validChannels = (channels) => channels.length === 2
    && ['transfer-text-v1', 'transfer-file-v1'].every((label) => channels.filter((dc) => dc.label === label && dc.protocol === label).length === 1)
    && channels.every((dc) => dc.readyState === 'open' && dc.ordered && dc.maxRetransmits === null && dc.maxPacketLifeTime === null);
  const descriptions = new Map();
  const parse = (data) => { try { return JSON.parse(data); } catch { return null; } };
  const bytes = (data) => typeof data === 'string' ? new TextEncoder().encode(data).byteLength : data.byteLength ?? data.size;
  function metadata(data) {
    const frame = parse(data);
    return { type: ['text', 'text-ack'].includes(frame?.type) ? frame.type : frame ? 'unknown' : 'non-json',
      sequence: Number.isSafeInteger(frame?.sequence) ? frame.sequence : null, bytes: bytes(data), atMs: Date.now() };
  }
  function bind(pair, id) {
    if (pair.remoteMemberId && pair.remoteMemberId !== id) { state.errors.push({ type: 'ambiguous-peer' }); return; }
    pair.remoteMemberId = id;
  }
  async function nativeCall(pair, operation, work) {
    try {
      const result = await work();
      state.apiCalls.push({ remoteMemberId: pair.remoteMemberId, operation, outcome: 'fulfilled', atMs: Date.now() });
      return result;
    } catch (error) {
      state.apiCalls.push({ remoteMemberId: pair.remoteMemberId, operation, outcome: 'rejected', name: error.name, atMs: Date.now() });
      throw error;
    }
  }
  function channel(pair, dc, created) {
    pair.channels.push(dc);
    if (dc.label === 'transfer-text-v1' && dc.protocol === 'transfer-text-v1') pair.textChannel = dc;
    if (dc.label === 'transfer-file-v1' && dc.protocol === 'transfer-file-v1') pair.fileChannel = dc;
    pair.createdChannels += Number(created);
    const send = dc.send.bind(dc);
    dc.send = (data) => {
      const frame = { ...metadata(data), channelLabel: dc.label, channelProtocol: dc.protocol }, fault = state.faults[pair.remoteMemberId];
      const attempt = { ...frame, remoteMemberId: pair.remoteMemberId };
      state.attempts.push(attempt);
      if (fault?.dropAcks && frame.type === 'text-ack') { attempt.outcome = 'injected-drop'; return; }
      if (fault?.throwText && frame.type === 'text') {
        attempt.outcome = 'injected-throw'; throw new DOMException('Injected send failure', 'OperationError');
      }
      try { send(data); } catch (error) { attempt.outcome = 'native-error'; throw error; }
      attempt.outcome = 'native-send';
      state.frames.push({ ...frame, direction: 'sent', remoteMemberId: pair.remoteMemberId });
    };
    dc.addEventListener('message', ({ data }) => {
      state.frames.push({ ...metadata(data), channelLabel: dc.label, channelProtocol: dc.protocol, direction: 'received', remoteMemberId: pair.remoteMemberId });
    });
  }
  const NativePC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePC {
    constructor(...args) {
      super(...args);
      this.observedPair = { index: state.pairs.length, remoteMemberId: null, pc: this, channels: [], createdChannels: 0 };
      state.pairs.push(this.observedPair);
      this.addEventListener('datachannel', ({ channel: dc }) => channel(this.observedPair, dc, false));
      this.addEventListener('connectionstatechange', () => state.states.push({ pairIndex: this.observedPair.index,
        remoteMemberId: this.observedPair.remoteMemberId, state: this.connectionState, atMs: Date.now() }));
    }
    createDataChannel(...args) { const dc = super.createDataChannel(...args); channel(this.observedPair, dc, true); return dc; }
    setRemoteDescription(description) {
      const id = descriptions.get(description.sdp);
      if (id) bind(this.observedPair, id);
      else state.errors.push({ type: 'missing-authoritative-description' });
      descriptions.delete(description.sdp);
      return nativeCall(this.observedPair, 'setRemoteDescription', () => super.setRemoteDescription(description));
    }
    addIceCandidate(candidate) {
      return nativeCall(this.observedPair, 'addIceCandidate', () => super.addIceCandidate(candidate));
    }
  };
  const NativeWS = window.WebSocket;
  window.WebSocket = class extends NativeWS {
    constructor(...args) {
      super(...args);
      state.sockets.push(this);
      this.addEventListener('message', ({ data }) => {
        const frame = parse(data);
        if (!frame) return;
        if (frame.type === 'join-accepted') state.selfId = frame.memberId;
        if (frame.type === 'join-accepted' || frame.type === 'peer-list') state.members = frame.members;
        if (frame.type === 'rtc-signal' && frame.description) descriptions.set(frame.description.sdp, frame.fromMemberId);
        if (frame.type === 'rtc-signal-error') state.errors.push({ type: frame.type, targetMemberId: frame.targetMemberId,
          error: frame.error, atMs: Date.now() });
      });
    }
    send(data) {
      const frame = parse(data);
      if (!frame) return super.send(data);
      if (frame.type === 'rtc-signal' && frame.description) {
        const pairs = state.pairs.filter(({ pc }) => pc.localDescription?.sdp === frame.description.sdp);
        if (pairs.length === 1) bind(pairs[0], frame.targetMemberId);
        else state.errors.push({ type: 'ambiguous-local-description' });
        if (state.faults[frame.targetMemberId]?.badSdp) {
          // Still a data-only, shape-valid SDP envelope; the real service
          // forwards it and native setRemoteDescription owns the rejection.
          const original = frame.description.sdp;
          frame.description.sdp = original.replace(/^a=ice-ufrag:.*\r?\n/gm, '');
          data = JSON.stringify(frame);
          state.attempts.push({ remoteMemberId: frame.targetMemberId, type: 'rtc-signal',
            outcome: original !== frame.description.sdp ? 'injected-bad-sdp' : 'injection-unchanged', atMs: Date.now() });
        }
      }
      super.send(data);
      if (frame.type === 'rtc-signal') state.signals.push({ remoteMemberId: frame.targetMemberId,
        targetWasMember: state.members.some(({ memberId }) => memberId === frame.targetMemberId),
        type: frame.description?.type ?? (frame.candidate === null ? 'ice-end' : 'candidate'),
        bytes: new TextEncoder().encode(data).byteLength, atMs: Date.now() });
    }
  };
}
