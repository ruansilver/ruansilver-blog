import type { RoomMember, RoomSession, RtcSignalPayload, RtcSignalError } from './room-session';
import type { ConnectionState } from './connection-view';

const TEXT_MAX_BYTES = 8 * 1024;
const FRAME_MAX_BYTES = 52 * 1024;
const BUFFER_MAX_BYTES = 256 * 1024;
const encoder = new TextEncoder();
export type TextRecipient = { memberId: string; status: 'queued' | 'confirmed' | 'unconfirmed' | 'unavailable' };
export type TextSend = { id: string; recipients: TextRecipient[] };
type Peer = {
  id: string; pc: RTCPeerConnection; channel: RTCDataChannel | null; lifetime: AbortController;
  state: ConnectionState; timer: ReturnType<typeof setTimeout> | null;
  tail: Promise<void>; queued: number; candidates: (RTCIceCandidateInit | null)[];
  lastSequence: number; windowAtMs: number; frames: number; bytes: number;
};

// One room mount owns all pairs. Signaling carries only SDP/ICE; text and ACKs
// stay on the reliable ordered channel and are never persisted or replayed.
export function createRtcSession(selfId: string, sendSignal: RoomSession['sendSignal'], callbacks: {
  states: (states: Map<string, ConnectionState>) => void;
  text: (message: { id: string; senderId: string; text: string }) => void;
  sent: (message: TextSend) => void;
}) {
  let disposed = false;
  let sequence = 0;
  let memberIds = new Set<string>();
  const peers = new Map<string, Peer>();
  const pending = new Map<number, TextSend & { timer: ReturnType<typeof setTimeout> }>();
  const alive = (peer: Peer) => !disposed && !peer.lifetime.signal.aborted && peers.get(peer.id) === peer;
  const snapshot = (message: TextSend): TextSend => ({ id: message.id, recipients: message.recipients.map((recipient) => ({ ...recipient })) });
  function publish(): void {
    if (!disposed) callbacks.states(new Map(Array.from(memberIds, (id) => [id, peers.get(id)?.state ?? 'failed'])));
  }
  function settle(number: number): void {
    const message = pending.get(number);
    if (!message || disposed) return;
    callbacks.sent(snapshot(message));
    if (message.recipients.every(({ status }) => status !== 'queued')) {
      clearTimeout(message.timer);
      pending.delete(number);
    }
  }
  function closePeer(peer: Peer): void {
    peer.lifetime.abort();
    if (peer.timer !== null) clearTimeout(peer.timer);
    peer.timer = null;
    peer.candidates.length = 0;
    try { peer.channel?.close(); } catch {}
    peer.pc.close();
    for (const [number, message] of pending) {
      const recipient = message.recipients.find(({ memberId }) => memberId === peer.id);
      if (recipient?.status === 'queued') { recipient.status = 'unconfirmed'; settle(number); }
    }
  }
  function fail(peer: Peer): void {
    if (!alive(peer)) return;
    peer.state = 'failed';
    closePeer(peer);
    publish();
  }
  function enqueue(peer: Peer, work: () => Promise<void>): void {
    if (!alive(peer)) return;
    if (++peer.queued > 64) { fail(peer); return; }
    peer.tail = peer.tail.then(async () => { if (alive(peer)) await work(); })
      .catch(() => fail(peer)).finally(() => { peer.queued--; });
  }
  function signal(peer: Peer, payload: RtcSignalPayload): void {
    if (alive(peer) && !sendSignal(peer.id, payload)) fail(peer);
  }
  function syncState(peer: Peer): void {
    if (!alive(peer)) return;
    if (peer.pc.connectionState === 'failed' || peer.pc.connectionState === 'closed') { fail(peer); return; }
    peer.state = peer.channel?.readyState === 'open' && peer.pc.connectionState === 'connected' ? 'connected'
      : peer.pc.connectionState === 'disconnected' ? 'disconnected' : 'joined';
    if (peer.state === 'connected' && peer.timer !== null) { clearTimeout(peer.timer); peer.timer = null; }
    if (peer.state !== 'connected' && peer.timer === null) peer.timer = setTimeout(() => fail(peer), 30000);
    publish();
  }
  function useChannel(peer: Peer, channel: RTCDataChannel): void {
    if (!alive(peer) || peer.channel || channel.label !== 'transfer-text-v1' || channel.protocol !== 'transfer-text-v1'
      || !channel.ordered || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null) {
      channel.close(); fail(peer); return;
    }
    peer.channel = channel;
    const options = { signal: peer.lifetime.signal };
    channel.addEventListener('open', () => syncState(peer), options);
    channel.addEventListener('close', () => fail(peer), options);
    channel.addEventListener('error', () => fail(peer), options);
    channel.addEventListener('message', (event) => {
      if (!alive(peer)) return;
      if (typeof event.data !== 'string' || event.data.length > FRAME_MAX_BYTES) { fail(peer); return; }
      const size = encoder.encode(event.data).byteLength;
      if (Date.now() - peer.windowAtMs >= 1000) { peer.windowAtMs = Date.now(); peer.frames = peer.bytes = 0; }
      if (size > FRAME_MAX_BYTES || ++peer.frames > 128 || (peer.bytes += size) > BUFFER_MAX_BYTES) { fail(peer); return; }
      let frame;
      try { frame = JSON.parse(event.data); } catch { fail(peer); return; }
      if (!frame || !Number.isSafeInteger(frame.sequence) || frame.sequence <= 0) { fail(peer); return; }
      const fields = Object.keys(frame).sort().join(',');
      if (frame.type === 'text-ack' && fields === 'sequence,type') {
        const message = pending.get(frame.sequence);
        const recipient = message?.recipients.find(({ memberId }) => memberId === peer.id);
        if (recipient?.status === 'queued') { recipient.status = 'confirmed'; settle(frame.sequence); }
      } else if (frame.type === 'text' && fields === 'sequence,text,type' && typeof frame.text === 'string'
        && frame.text.trim() && encoder.encode(frame.text).byteLength <= TEXT_MAX_BYTES) {
        if (frame.sequence < peer.lastSequence) return;
        if (frame.sequence > peer.lastSequence) {
          peer.lastSequence = frame.sequence;
          callbacks.text({ id: `${peer.id}:${frame.sequence}`, senderId: peer.id, text: frame.text });
        }
        if (alive(peer) && channel.readyState === 'open' && channel.bufferedAmount <= BUFFER_MAX_BYTES) {
          try { channel.send(JSON.stringify({ type: 'text-ack', sequence: frame.sequence })); } catch { fail(peer); }
        }
      } else fail(peer);
    }, options);
    syncState(peer);
  }
  function addPeer(id: string): void {
    let pc: RTCPeerConnection;
    try { pc = new RTCPeerConnection(); } catch {
      // Unsupported native RTC is visible for this member; no fake connected state.
      return;
    }
    const peer: Peer = { id, pc, channel: null, lifetime: new AbortController(), state: 'joined',
      timer: null, tail: Promise.resolve(), queued: 0, candidates: [], lastSequence: 0,
      windowAtMs: Date.now(), frames: 0, bytes: 0 };
    peers.set(id, peer);
    peer.timer = setTimeout(() => fail(peer), 30000);
    const options = { signal: peer.lifetime.signal };
    pc.addEventListener('icecandidate', (event) => signal(peer, { candidate: event.candidate?.toJSON() ?? null }), options);
    pc.addEventListener('connectionstatechange', () => syncState(peer), options);
    pc.addEventListener('datachannel', (event) => {
      if (selfId < id) { event.channel.close(); fail(peer); }
      else useChannel(peer, event.channel);
    }, options);
    if (selfId < id) enqueue(peer, async () => {
      useChannel(peer, pc.createDataChannel('transfer-text-v1', { ordered: true, protocol: 'transfer-text-v1' }));
      if (!alive(peer)) return;
      await pc.setLocalDescription(await pc.createOffer());
      if (alive(peer)) signal(peer, { description: { type: 'offer', sdp: pc.localDescription!.sdp } });
    });
  }
  function members(members: RoomMember[]): void {
    if (disposed) return;
    const ids = new Set(members.filter(({ memberId }) => memberId !== selfId).map(({ memberId }) => memberId));
    memberIds = ids;
    for (const [id, peer] of peers) if (!ids.has(id)) { closePeer(peer); peers.delete(id); }
    for (const id of ids) if (!peers.has(id)) addPeer(id);
    publish();
  }
  function receive(data: RtcSignalPayload & { fromMemberId: string }): void {
    const peer = peers.get(data.fromMemberId);
    if (!peer) return;
    enqueue(peer, async () => {
      if ('description' in data) {
        const { description } = data;
        // With one fixed channel, exactly one offer/answer is legal per pair.
        if (peer.pc.remoteDescription || (description.type === 'offer' ? selfId < peer.id || peer.pc.signalingState !== 'stable'
          : selfId > peer.id || peer.pc.signalingState !== 'have-local-offer')) throw new Error('Unexpected description');
        await peer.pc.setRemoteDescription(description);
        if (!alive(peer)) return;
        for (const candidate of peer.candidates.splice(0)) {
          await peer.pc.addIceCandidate(candidate);
          if (!alive(peer)) return;
        }
        if (description.type === 'offer') {
          await peer.pc.setLocalDescription(await peer.pc.createAnswer());
          if (alive(peer)) signal(peer, { description: { type: 'answer', sdp: peer.pc.localDescription!.sdp } });
        }
      } else if (!peer.pc.remoteDescription) {
        if (peer.candidates.length >= 64) throw new Error('Too many early candidates');
        peer.candidates.push(data.candidate);
      } else await peer.pc.addIceCandidate(data.candidate);
    });
  }
  function signalFailed(error: RtcSignalError): void {
    const peer = error.targetMemberId && peers.get(error.targetMemberId);
    if (peer) fail(peer);
  }
  function sendText(text: string): { message?: TextSend; error?: 'too-long' | 'unavailable' | 'busy' } {
    if (!text.trim() || disposed || !memberIds.size) return { error: 'unavailable' };
    if (encoder.encode(text).byteLength > TEXT_MAX_BYTES) return { error: 'too-long' };
    if (pending.size >= 32 || sequence >= Number.MAX_SAFE_INTEGER) return { error: 'busy' };
    const number = ++sequence;
    const frame = JSON.stringify({ type: 'text', sequence: number, text });
    const frameBytes = encoder.encode(frame).byteLength;
    const message: TextSend = { id: `${selfId}:${number}`, recipients: [] };
    for (const id of memberIds) {
      const peer = peers.get(id);
      let status: TextRecipient['status'] = 'unavailable';
      if (peer && alive(peer) && peer.state === 'connected' && peer.channel?.readyState === 'open'
        && frameBytes <= FRAME_MAX_BYTES && frameBytes <= (peer.pc.sctp?.maxMessageSize ?? 65536)
        && peer.channel.bufferedAmount + frameBytes <= BUFFER_MAX_BYTES) {
        try { peer.channel.send(frame); status = 'queued'; } catch { fail(peer); }
      }
      message.recipients.push({ memberId: id, status });
    }
    if (!message.recipients.some(({ status }) => status === 'queued')) return { error: 'unavailable' };
    const timer = setTimeout(() => {
      const message = pending.get(number);
      if (!message) return;
      for (const recipient of message.recipients) if (recipient.status === 'queued') recipient.status = 'unconfirmed';
      settle(number);
    }, 10000);
    pending.set(number, { ...message, timer });
    return { message: snapshot(message) };
  }
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const message of pending.values()) clearTimeout(message.timer);
    pending.clear();
    for (const peer of peers.values()) closePeer(peer);
    peers.clear();
    memberIds.clear();
  }
  return { members, receive, signalFailed, sendText, dispose };
}
