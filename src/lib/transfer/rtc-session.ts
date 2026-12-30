import type { FileCatalogCallbacks } from './file-catalog';
import type { FileContentCallbacks } from './file-content';
import { TEXT_READ_VERSION, isTextReadFrame } from './text-read-protocol.mjs';
import type { RoomMember, RoomSession, RtcSignalPayload, RtcSignalError, RtcSignal } from './room-session';
import type { ConnectionPath, ConnectionState } from './connection-view';
import { createFileSession, type FileSinkFactory, type FileTransfer, type FileChannelFailureReason } from './file-session';
import type { FileSourceIdentity, FileSourceOffer, FileSourceRequest } from './file-protocol';
import { createTurnCredentialLease, turnLeaseRequiresStop, type TurnCredentialSource, type TurnState } from './turn-credentials';

const TEXT_MAX_BYTES = 8 * 1024;
const FRAME_MAX_BYTES = 52 * 1024;
const BUFFER_MAX_BYTES = 256 * 1024;
const TEXT_READ_FLUSH_MS = 100;
const TEXT_READ_RETRY_MS = 250;
// At most five current peers. Admit new file work while fewer than five old
// owners await native cleanup: <=4 retired + <=5 current resource owners.
const FILE_RETIRED_PEERS_MAX = 5;
const PATH_SAMPLE_INTERVAL_MS = 1000;
const PATH_SAMPLE_TIMEOUT_MS = 2000;
const encoder = new TextEncoder();
export type TextRecipient = {
  memberId: string; rtcGeneration: string | undefined; peerConnectionId: number | undefined;
  textReadSupported: boolean; status: 'queued' | 'confirmed' | 'unconfirmed' | 'unavailable';
};
export type TextRead = { memberId: string; rtcGeneration: string; sequence: number };
// Local channel ownership is never sent on the wire. A member can replace a
// native peer without changing its room generation (e.g. reconnect offline).
export type TextReadReceipt = TextRead & { peerConnectionId: number };
export type TextSend = { id: string; sequence: number; recipients: TextRecipient[] };
type Peer = {
  id: string; pc: RTCPeerConnection; channel: RTCDataChannel | null; lifetime: AbortController;
  connectionId: number;
  rtcGeneration: string | undefined;
  textReadVersion: 1 | undefined;
  isOnline: boolean;
  state: ConnectionState; timer: ReturnType<typeof setTimeout> | null;
  tail: Promise<void>; queued: number; candidates: (RTCIceCandidateInit | null)[];
  lastSequence: number; windowAtMs: number; frames: number; bytes: number;
  readCapturedSequence: number; readSentSequence: number; readTimer: ReturnType<typeof setTimeout> | null;
  fileChannel: RTCDataChannel | null; files: ReturnType<typeof createFileSession> | null;
  fileCleanup: Promise<void> | null; closing: boolean;
  awaitingRestart: boolean; restartAfterAnswer: boolean;
  previousIceUsernameFragment: string | null; restartTimer: ReturnType<typeof setTimeout> | null;
  restartOffer: { type: 'offer'; sdp: string } | null;
  completedRestartAnswer: string | null; answeredRestart: { offerSdp: string; answerSdp: string } | null;
  iceTransport: RTCIceTransport | null; routeChanged: () => void;
  routeTimer: ReturnType<typeof setTimeout> | null;
  routeCheck: { again: boolean; cancel: () => void } | null;
  path: ConnectionPath; pathRevision: number; pathNegotiating: boolean; pathNextAtMs: number;
  pathTimer: ReturnType<typeof setTimeout> | null; pathCheck: { cancel: () => void } | null;
};

// One room mount owns all pairs. Signaling carries only SDP/ICE; text and ACKs
// stay on the reliable ordered channel and are never persisted or replayed.
export function createRtcSession(selfId: string, sendSignal: RoomSession['sendSignal'], callbacks: {
  states: (states: Map<string, ConnectionState>) => void;
  // Current remote members only. Nonconnected or unobserved paths are unknown.
  paths?: (paths: Map<string, ConnectionPath>) => void;
  text: (message: { id: string; senderId: string; text: string }) => void;
  sent: (message: TextSend) => void;
  textRead?: (receipt: TextReadReceipt) => void;
  file?: (event: FileTransfer) => void;
  fileCapability?: (event: { memberId: string; ready: boolean; reason?: FileChannelFailureReason }) => void;
  fileCleanupError?: (event: { memberId: string; transferId: string; name: string }) => void;
  fileStopped?: (memberId: string, reason?: FileChannelFailureReason) => Promise<void>;
  fileCatalog?: {
    canStartContent?: () => boolean;
    received: (memberId: string, event: Parameters<FileCatalogCallbacks['received']>[0]) => ReturnType<FileCatalogCallbacks['received']>;
    changed: (memberId: string, event: Parameters<FileCatalogCallbacks['changed']>[0]) => void;
    stopped: (memberId: string, reason?: FileChannelFailureReason) => void;
    requested?: (memberId: string, request: Parameters<NonNullable<FileContentCallbacks['requested']>>[0]) => void;
    requestChanged?: (memberId: string, event: Parameters<NonNullable<FileContentCallbacks['requestChanged']>>[0]) => void;
    requestReleased?: (memberId: string, request: Parameters<NonNullable<FileContentCallbacks['requestReleased']>>[0]) => void;
  };
  sourceRequests?: {
    control: (memberId: string, frame: Readonly<FileSourceRequest>) => void;
    offered: (memberId: string, offer: Readonly<FileSourceOffer>) => boolean;
  };
  turn?: (state: TurnState) => void;
  turnSource?: TurnCredentialSource;
}, selfRtcGeneration?: string) {
  if (callbacks.fileCatalog && callbacks.sourceRequests) throw new TypeError('File catalog and legacy source requests cannot share an owner');
  const turnSource = callbacks.turnSource;
  let disposed = false;
  let sequence = 0;
  let remoteMembers = new Map<string, RoomMember>();
  let peerConnectionSequence = 0;
  let selfTextReadEnabled = false;
  let membersRevision = 0;
  const peers = new Map<string, Peer>();
  let publishedPaths: Map<string, ConnectionPath> | null = null;
  const pathLifetime = new AbortController();
  const pending = new Map<number, TextSend & { timer: ReturnType<typeof setTimeout> }>();
  const fileCleanups = new Map<Peer, Promise<void>>();
  let fileCleanupFailure: Promise<void> | null = null;
  let fileCleanupFailed = false;
  // A prepared download can also fail cleanup before ownership reaches a file session.
  const canStartFileContent = () => !fileCleanupFailed && fileCleanups.size < FILE_RETIRED_PEERS_MAX
    && (callbacks.fileCatalog?.canStartContent?.() ?? true);
  let disposal: Promise<void> | null = null;
  let turnAvailable = false;
  let turnState: TurnState | null = null;
  let turnStateRevision = 0;
  function releaseFiles(peer: Peer, reason: FileChannelFailureReason = 'connection-interrupted'): void {
    if (peer.fileCleanup) return;
    let resolve!: () => void, reject!: (error: unknown) => void;
    const cleanup = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    peer.fileCleanup = cleanup;
    fileCleanups.set(peer, cleanup);
    void cleanup.then(() => { fileCleanups.delete(peer); }, () => {
      fileCleanups.delete(peer);
      fileCleanupFailure ??= cleanup;
      fileCleanupFailed = true;
    });
    // Capture the coordinator while files.cancel still resolves this old Map owner.
    // Install the root barrier before any synchronous callback can reenter.
    let ownerCleanup: Promise<void>;
    try { ownerCleanup = callbacks.fileStopped?.(peer.id, reason) ?? Promise.resolve(); }
    catch (error) { ownerCleanup = Promise.reject(error); }
    peer.files?.disconnect();
    const nativeCleanup = peer.files?.dispose() ?? Promise.resolve();
    void Promise.allSettled([ownerCleanup, nativeCleanup]).then((results) => {
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }).then(resolve, reject);
  }
  const alive = (peer: Peer) => !disposed && !peer.lifetime.signal.aborted && peers.get(peer.id) === peer;
  const needsTurnCredentials = () => Array.from(peers.values()).some((peer) => alive(peer) && (peer.isOnline || peer.state === 'connected'));
  const turnLease = turnSource ? createTurnCredentialLease(turnSource, (iceServers, state) => {
    if (disposed) return;
    turnState = state;
    turnStateRevision++;
    turnAvailable = state.available;
    for (const peer of peers.values()) {
      if (!alive(peer)) continue;
      try { peer.pc.setConfiguration({ ...peer.pc.getConfiguration(), iceServers }); } catch { fail(peer); continue; }
      if (!state.available) clearTimeout(peer.restartTimer ?? undefined);
      enforceTurnLease(peer);
      // Existing direct paths keep their current ICE session. An unfinished
      // STUN-only negotiation can gather relay candidates when service recovers.
      if (state.available && selfId < peer.id && peer.pc.localDescription) {
        if (peer.pc.signalingState === 'have-local-offer') peer.restartAfterAnswer = true;
        enqueue(peer, () => restartRelay(peer));
      }
    }
    callbacks.turn?.(state);
  }) : null;
  const iceUsernameFragment = (sdp: string | undefined) => sdp?.match(/^a=ice-ufrag:([^\r\n]+)/m)?.[1] ?? null;
  async function usesRelay(peer: Peer): Promise<boolean | null> {
    try {
      const reports = await peer.pc.getStats();
      const transport = Array.from(reports.values()).find((item) => item.type === 'transport' && item.selectedCandidatePairId);
      const nominated = Array.from(reports.values()).filter((item) => item.type === 'candidate-pair' && item.nominated && item.state === 'succeeded');
      const pair = transport ? reports.get(transport.selectedCandidatePairId) : nominated.length === 1 ? nominated[0] : null;
      const candidates = [pair?.localCandidateId, pair?.remoteCandidateId].map((id) => id && reports.get(id));
      if (candidates.some((candidate) => candidate?.candidateType === 'relay')) return true;
      return candidates.every((candidate) => ['host', 'srflx', 'prflx'].includes(candidate?.candidateType)) ? false : null;
    } catch { return null; }
  }
  function publishPaths(): void {
    if (disposed || !callbacks.paths) return;
    const paths = new Map<string, ConnectionPath>(Array.from(remoteMembers.keys(), (id) => {
      const peer = peers.get(id);
      return [id, peer && alive(peer) && peer.state === 'connected' ? peer.path : 'unknown'];
    }));
    if (publishedPaths?.size === paths.size && Array.from(paths).every(([id, path]) => publishedPaths!.get(id) === path)) return;
    publishedPaths = paths;
    callbacks.paths(new Map(paths));
  }
  function invalidatePath(peer: Peer): void {
    if (!callbacks.paths) return;
    peer.pathRevision++;
    peer.path = 'unknown';
    // A pending native read keeps its deadline and slot until it settles.
    if (!peer.pathCheck) {
      clearTimeout(peer.pathTimer ?? undefined);
      peer.pathTimer = null;
    }
  }
  const canObservePath = (peer: Peer) => callbacks.paths && alive(peer) && peer.state === 'connected'
    && peer.pc.connectionState === 'connected' && peer.channel?.readyState === 'open'
    && !peer.pathNegotiating && (typeof document === 'undefined' || !document.hidden);
  function observePath(peer: Peer): void {
    if (!canObservePath(peer) || peer.pathCheck || peer.pathTimer !== null) return;
    watchSelectedRoute(peer);
    publishPaths();
    if (!canObservePath(peer) || peer.pathCheck || peer.pathTimer !== null) return;
    const delayMs = Math.max(0, peer.pathNextAtMs - Date.now());
    if (delayMs) {
      peer.pathTimer = setTimeout(() => { peer.pathTimer = null; observePath(peer); }, delayMs);
      return;
    }
    peer.pathNextAtMs = Date.now() + PATH_SAMPLE_INTERVAL_MS;
    const revision = peer.pathRevision;
    const transport = peer.pc.sctp?.transport?.iceTransport ?? null;
    const localFragment = iceUsernameFragment(peer.pc.localDescription?.sdp);
    const remoteFragment = iceUsernameFragment(peer.pc.remoteDescription?.sdp);
    let cancel: () => void = () => {};
    const cancelled = new Promise<null>((resolve) => { cancel = () => resolve(null); });
    const check = { cancel };
    peer.pathCheck = check;
    let expired = false;
    peer.pathTimer = setTimeout(() => {
      peer.pathTimer = null;
      expired = true;
      if (!canObservePath(peer) || revision !== peer.pathRevision) return;
      peer.path = 'unknown';
      publishPaths();
    }, PATH_SAMPLE_TIMEOUT_MS);
    // getStats has no AbortSignal. Timeout invalidates its result while the
    // native slot stays occupied, so a hung implementation cannot accumulate reads.
    void Promise.race([usesRelay(peer), cancelled]).then((relay) => {
      if (expired || !canObservePath(peer) || revision !== peer.pathRevision
        || transport !== (peer.pc.sctp?.transport?.iceTransport ?? null)
        || localFragment !== iceUsernameFragment(peer.pc.localDescription?.sdp)
        || remoteFragment !== iceUsernameFragment(peer.pc.remoteDescription?.sdp)) return;
      peer.path = relay === true ? 'relay' : relay === false ? 'direct' : 'unknown';
      publishPaths();
    }).finally(() => {
      if (peer.pathCheck !== check) return;
      clearTimeout(peer.pathTimer ?? undefined);
      peer.pathTimer = null;
      peer.pathCheck = null;
      observePath(peer);
    });
  }
  function enforceTurnLease(peer: Peer): void {
    clearTimeout(peer.routeTimer ?? undefined);
    peer.routeTimer = null;
    if (!turnState || !alive(peer) || !turnLeaseRequiresStop(turnState)
      || !['connected', 'disconnected'].includes(peer.pc.connectionState)) return;
    watchSelectedRoute(peer);
    if (peer.routeCheck) { peer.routeCheck.again = true; return; }
    const revision = turnStateRevision;
    let cancel: () => void = () => {};
    const cancelled = new Promise<null>((resolve) => { cancel = () => resolve(null); });
    const check = { again: false, cancel };
    peer.routeCheck = check;
    const timeout = setTimeout(cancel, 2000);
    void Promise.race([usesRelay(peer), cancelled]).then((relay) => {
      if (check.again || !alive(peer) || revision !== turnStateRevision || !turnState || !turnLeaseRequiresStop(turnState)) return;
      // An unavailable route classification cannot establish a permitted direct path.
      if (relay !== false) fail(peer);
    }).finally(() => {
      clearTimeout(timeout);
      if (peer.routeCheck !== check) return;
      peer.routeCheck = null;
      if (!alive(peer)) return;
      if (check.again) enforceTurnLease(peer);
      else if (turnState && turnLeaseRequiresStop(turnState)
        && (!peer.iceTransport || !('onselectedcandidatepairchange' in peer.iceTransport))) {
        peer.routeTimer = setTimeout(() => { peer.routeTimer = null; enforceTurnLease(peer); }, 1000);
      }
    });
  }
  function watchSelectedRoute(peer: Peer): void {
    if (!turnSource && !callbacks.paths) return;
    const transport = peer.pc.sctp?.transport?.iceTransport ?? null;
    if (transport === peer.iceTransport) return;
    peer.iceTransport?.removeEventListener('selectedcandidatepairchange', peer.routeChanged);
    peer.iceTransport = transport;
    invalidatePath(peer);
    transport?.addEventListener('selectedcandidatepairchange', peer.routeChanged, { signal: peer.lifetime.signal });
  }
  async function rollbackRestart(peer: Peer): Promise<void> {
    clearTimeout(peer.restartTimer ?? undefined);
    peer.restartTimer = null;
    if (peer.awaitingRestart && alive(peer) && peer.pc.signalingState === 'have-local-offer') {
      await peer.pc.setLocalDescription({ type: 'rollback' });
    }
    peer.awaitingRestart = false;
    peer.restartOffer = null;
  }
  function retryRestart(peer: Peer, sent: boolean): void {
    clearTimeout(peer.restartTimer ?? undefined);
    if (alive(peer)) peer.restartTimer = setTimeout(() => {
      peer.restartTimer = null;
      enqueue(peer, () => restartRelay(peer));
    }, sent ? 10000 : 5000);
  }
  async function restartRelay(peer: Peer): Promise<void> {
    if (!alive(peer) || !turnAvailable) return;
    // Resend one exact pending offer so a delayed answer remains associated with
    // the same ICE generation across signaling reconnects.
    if (peer.awaitingRestart && peer.restartOffer && peer.pc.signalingState === 'have-local-offer') {
      retryRestart(peer, signal(peer, { description: peer.restartOffer }));
      return;
    }
    if (!alive(peer) || peer.pc.signalingState !== 'stable' || !peer.pc.remoteDescription) return;
    if (peer.state === 'connected' && !await usesRelay(peer)) return;
    if (!alive(peer) || peer.pc.signalingState !== 'stable') return;
    peer.awaitingRestart = true;
    peer.restartAfterAnswer = false;
    peer.pathNegotiating = true;
    invalidatePath(peer);
    publishPaths();
    if (!alive(peer)) return;
    await peer.pc.setLocalDescription(await peer.pc.createOffer({ iceRestart: true }));
    if (!alive(peer)) return;
    peer.pathNegotiating = false;
    observePath(peer);
    peer.restartOffer = { type: 'offer', sdp: peer.pc.localDescription!.sdp };
    const sent = signal(peer, { description: peer.restartOffer });
    if (!sent) await rollbackRestart(peer);
    retryRestart(peer, sent);
  }
  const textId = (memberId: string, rtcGeneration: string | undefined, number: number) =>
    rtcGeneration ? `${memberId}:${rtcGeneration}:${number}` : `${memberId}:${number}`;
  const snapshot = (message: TextSend): TextSend => ({ id: message.id, sequence: message.sequence, recipients: message.recipients.map((recipient) => ({ ...recipient })) });
  function publish(): void {
    if (!disposed) callbacks.states(new Map(Array.from(remoteMembers.keys(), (id) => [id, peers.get(id)?.state ?? 'failed'])));
    publishPaths();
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
    if (peer.closing) return;
    peer.closing = true;
    clearTimeout(peer.readTimer ?? undefined);
    peer.readTimer = null;
    peer.readCapturedSequence = peer.readSentSequence = 0;
    releaseFiles(peer);
    peer.lifetime.abort();
    peer.iceTransport?.removeEventListener('selectedcandidatepairchange', peer.routeChanged);
    peer.iceTransport = null;
    clearTimeout(peer.routeTimer ?? undefined);
    peer.routeTimer = null;
    peer.routeCheck?.cancel();
    invalidatePath(peer);
    clearTimeout(peer.pathTimer ?? undefined);
    peer.pathTimer = null;
    peer.pathCheck?.cancel();
    if (peer.timer !== null) clearTimeout(peer.timer);
    if (peer.restartTimer !== null) clearTimeout(peer.restartTimer);
    peer.timer = null;
    peer.candidates.length = 0;
    try { peer.channel?.close(); } catch {}
    peer.pc.close();
    for (const [number, message] of pending) {
      const recipient = message.recipients.find(({ memberId, peerConnectionId }) => memberId === peer.id && peerConnectionId === peer.connectionId);
      if (recipient?.status === 'queued') { recipient.status = 'unconfirmed'; settle(number); }
    }
  }
  function fail(peer: Peer): void {
    if (!alive(peer)) return;
    peer.state = 'failed';
    closePeer(peer);
    if (!needsTurnCredentials()) turnLease?.stop();
    publish();
  }
  function enqueue(peer: Peer, work: () => Promise<void>): void {
    if (!alive(peer)) return;
    if (++peer.queued > 64) { fail(peer); return; }
    peer.tail = peer.tail.then(async () => { if (alive(peer)) await work(); })
      .catch(() => fail(peer)).finally(() => { peer.queued--; });
  }
  function signal(peer: Peer, payload: RtcSignalPayload): boolean {
    // Initial signaling uses its connection deadline. Relay renewals explicitly
    // retry one pending SDP offer while the established data path stays usable.
    return alive(peer) && sendSignal(peer.id, payload);
  }
  function syncState(peer: Peer): void {
    if (!alive(peer)) return;
    invalidatePath(peer);
    watchSelectedRoute(peer);
    if (peer.pc.connectionState === 'failed' || peer.pc.connectionState === 'closed') { fail(peer); return; }
    if (peer.pc.connectionState === 'disconnected') peer.files?.disconnect();
    peer.state = peer.channel?.readyState === 'open' && peer.pc.connectionState === 'connected' ? 'connected'
      : peer.pc.connectionState === 'disconnected' ? 'disconnected' : 'joined';
    if (peer.state === 'connected' && peer.timer !== null) { clearTimeout(peer.timer); peer.timer = null; }
    if (peer.state !== 'connected' && peer.timer === null) peer.timer = setTimeout(() => fail(peer), 30000);
    enforceTurnLease(peer);
    observePath(peer);
    publish();
  }
  function useChannel(peer: Peer, channel: RTCDataChannel): void {
    const isFile = channel.label === 'transfer-file-v1' && channel.protocol === 'transfer-file-v1';
    const isText = channel.label === 'transfer-text-v1' && channel.protocol === 'transfer-text-v1';
    if (!alive(peer) || (!isFile && !isText) || (isFile ? peer.fileChannel : peer.channel)
      || !channel.ordered || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null) {
      channel.close(); fail(peer); return;
    }
    if (isFile) {
      peer.fileChannel = channel;
      peer.files = createFileSession(peer.id, channel, () => peer.pc.sctp?.maxMessageSize, {
        capability: (ready, reason) => {
          if (!ready) releaseFiles(peer, reason);
          if (alive(peer)) callbacks.fileCapability?.({ memberId: peer.id, ready, ...(reason ? { reason } : {}) });
        },
        transfer: (event) => { if (!disposed && alive(peer)) callbacks.file?.(event); },
        cleanupError: (event) => {
          fileCleanupFailed = true; // Close admission before external callbacks can reenter.
          callbacks.fileCleanupError?.(event);
        },
      }, callbacks.fileCatalog ? { version: 5,
        canStartContent: () => alive(peer) && !peer.fileCleanup && peer.state === 'connected' && canStartFileContent(),
        received: (event) => alive(peer) && callbacks.fileCatalog!.received(peer.id, event),
        changed: (event) => { if (alive(peer)) callbacks.fileCatalog!.changed(peer.id, event); },
        stopped: reason => callbacks.fileCatalog!.stopped(peer.id, reason),
        requested: callbacks.fileCatalog.requested ? request => { if (alive(peer)) callbacks.fileCatalog!.requested!(peer.id, request); } : undefined,
        requestChanged: event => { if (alive(peer)) callbacks.fileCatalog!.requestChanged?.(peer.id, event); },
        requestReleased: request => { if (alive(peer)) callbacks.fileCatalog!.requestReleased?.(peer.id, request); },
      } : callbacks.sourceRequests ? { version: 4,
        control: (frame) => { if (alive(peer)) callbacks.sourceRequests!.control(peer.id, frame); },
        offered: (offer) => alive(peer) && callbacks.sourceRequests!.offered(peer.id, offer),
      } : undefined);
      return;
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
      if (frame.type === 'text-read' && isTextReadFrame(frame) && supportsTextReads(peer)
        && frame.sequence <= sequence) {
        callbacks.textRead?.({ memberId: peer.id, rtcGeneration: peer.rtcGeneration!, peerConnectionId: peer.connectionId, sequence: frame.sequence });
      } else if (frame.type === 'text-ack' && fields === 'sequence,type') {
        const message = pending.get(frame.sequence);
        const recipient = message?.recipients.find(({ memberId, peerConnectionId }) => memberId === peer.id && peerConnectionId === peer.connectionId);
        if (recipient?.status === 'queued') { recipient.status = 'confirmed'; settle(frame.sequence); }
      } else if (frame.type === 'text' && fields === 'sequence,text,type' && typeof frame.text === 'string'
        && frame.text.trim() && encoder.encode(frame.text).byteLength <= TEXT_MAX_BYTES) {
        if (frame.sequence < peer.lastSequence) return;
        if (frame.sequence > peer.lastSequence) {
          peer.lastSequence = frame.sequence;
          callbacks.text({ id: textId(peer.id, peer.rtcGeneration, frame.sequence), senderId: peer.id, text: frame.text });
        }
        if (alive(peer) && channel.readyState === 'open' && channel.bufferedAmount <= BUFFER_MAX_BYTES) {
          try { channel.send(JSON.stringify({ type: 'text-ack', sequence: frame.sequence })); } catch { fail(peer); }
        }
      } else fail(peer);
    }, options);
    syncState(peer);
  }
  function addPeer(member: RoomMember): void {
    const { memberId: id, rtcGeneration } = member;
    let pc: RTCPeerConnection;
    try { pc = turnLease ? new RTCPeerConnection({ iceServers: turnLease.servers() }) : new RTCPeerConnection(); } catch {
      // Unsupported native RTC is visible for this member; no fake connected state.
      return;
    }
    const peer: Peer = { id, rtcGeneration, connectionId: ++peerConnectionSequence, textReadVersion: member.textReadVersion, isOnline: member.isOnline !== false, pc, channel: null, lifetime: new AbortController(), state: 'joined',
      timer: null, tail: turnLease?.start() ?? Promise.resolve(), queued: 0, candidates: [], lastSequence: 0,
      readCapturedSequence: 0, readSentSequence: 0, readTimer: null,
      windowAtMs: Date.now(), frames: 0, bytes: 0, fileChannel: null, files: null, fileCleanup: null, closing: false,
      awaitingRestart: false, restartAfterAnswer: false, previousIceUsernameFragment: null, restartTimer: null,
      restartOffer: null, completedRestartAnswer: null, answeredRestart: null,
      iceTransport: null, routeChanged: () => {
        enforceTurnLease(peer);
        if (!alive(peer)) return;
        invalidatePath(peer);
        publishPaths();
        observePath(peer);
      }, routeTimer: null, routeCheck: null,
      path: 'unknown', pathRevision: 0, pathNegotiating: true, pathNextAtMs: 0, pathTimer: null, pathCheck: null };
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
      useChannel(peer, pc.createDataChannel('transfer-file-v1', { ordered: true, protocol: 'transfer-file-v1' }));
      if (!alive(peer)) return;
      await pc.setLocalDescription(await pc.createOffer());
      if (alive(peer)) {
        peer.pathNegotiating = false;
        observePath(peer);
        signal(peer, { description: { type: 'offer', sdp: pc.localDescription!.sdp } });
      }
    });
  }
  function members(members: RoomMember[]): void {
    if (disposed) return;
    const revision = ++membersRevision;
    selfTextReadEnabled = Boolean(selfRtcGeneration && members.some(member => member.memberId === selfId
      && member.rtcGeneration === selfRtcGeneration && (selfTextReadEnabled || member.textReadVersion === TEXT_READ_VERSION)));
    const ids = new Set(members.filter(({ memberId }) => memberId !== selfId).map(({ memberId }) => memberId));
    remoteMembers = new Map(members.filter(member => ids.has(member.memberId)).map(member => [member.memberId, member]));
    for (const [id, peer] of Array.from(peers)) {
      const member = members.find(member => member.memberId === id);
      if (!member || (member.rtcGeneration !== undefined && member.rtcGeneration !== peer.rtcGeneration)
        || (member.isOnline !== false && !peer.isOnline && peer.state !== 'connected')) {
        closePeer(peer);
        if (disposed || revision !== membersRevision) return;
        if (peers.get(id) === peer) peers.delete(id);
      } else {
        peer.isOnline = member.isOnline !== false;
        // A missing field after server rollback does not revoke evidence for
        // this same RTC owner. Replacement generations get a new Peer.
        if (member.textReadVersion === TEXT_READ_VERSION) peer.textReadVersion = TEXT_READ_VERSION;
      }
    }
    for (const member of members) if (ids.has(member.memberId) && member.isOnline !== false && !peers.has(member.memberId)) addPeer(member);
    if (!needsTurnCredentials()) turnLease?.stop();
    publish();
  }
  function receive(data: RtcSignal): void {
    const peer = peers.get(data.fromMemberId);
    if (!peer) return;
    if ((data.fromRtcGeneration !== undefined && data.fromRtcGeneration !== peer.rtcGeneration)
      || (data.targetRtcGeneration !== undefined && data.targetRtcGeneration !== selfRtcGeneration)) return;
    enqueue(peer, async () => {
      if ('description' in data) {
        const { description } = data;
        // TURN renewals permit an ICE restart by the same fixed offerer.
        const previousFragment = iceUsernameFragment(peer.pc.remoteDescription?.sdp);
        const nextFragment = iceUsernameFragment(description.sdp);
        const restart = Boolean(turnSource && previousFragment && nextFragment && nextFragment !== previousFragment);
        if (turnSource && selfId > peer.id && description.type === 'offer' && peer.pc.signalingState === 'stable'
          && peer.answeredRestart?.offerSdp === description.sdp) {
          signal(peer, { description: { type: 'answer', sdp: peer.answeredRestart.answerSdp } });
          return;
        }
        if (description.type === 'answer' && ((peer.completedRestartAnswer === description.sdp && peer.pc.signalingState === 'stable')
          || (peer.awaitingRestart && previousFragment && nextFragment === previousFragment))) return;
        if ((peer.pc.remoteDescription && !(description.type === 'offer' ? restart : peer.awaitingRestart))
          || (description.type === 'offer' ? selfId < peer.id || peer.pc.signalingState !== 'stable'
          : selfId > peer.id || peer.pc.signalingState !== 'have-local-offer')) throw new Error('Unexpected description');
        peer.pathNegotiating = true;
        invalidatePath(peer);
        publishPaths();
        if (!alive(peer)) return;
        await peer.pc.setRemoteDescription(description);
        if (!alive(peer)) return;
        peer.previousIceUsernameFragment = previousFragment;
        if (description.type === 'answer') {
          if (peer.awaitingRestart) peer.completedRestartAnswer = description.sdp;
          peer.awaitingRestart = false;
          peer.restartOffer = null;
          clearTimeout(peer.restartTimer ?? undefined);
          peer.restartTimer = null;
        }
        for (const candidate of peer.candidates.splice(0)) {
          if (turnSource && candidate?.usernameFragment && candidate.usernameFragment !== nextFragment) continue;
          await peer.pc.addIceCandidate(candidate);
          if (!alive(peer)) return;
        }
        if (description.type === 'offer') {
          await peer.pc.setLocalDescription(await peer.pc.createAnswer());
          if (alive(peer)) {
            if (restart) peer.answeredRestart = { offerSdp: description.sdp, answerSdp: peer.pc.localDescription!.sdp };
            signal(peer, { description: { type: 'answer', sdp: peer.pc.localDescription!.sdp } });
          }
        } else if (peer.restartAfterAnswer) {
          peer.restartAfterAnswer = false;
          enqueue(peer, () => restartRelay(peer));
        }
        peer.pathNegotiating = false;
        observePath(peer);
      } else if (turnSource && data.candidate?.usernameFragment
        && data.candidate.usernameFragment === peer.previousIceUsernameFragment) {
        // A late candidate for the previous ICE generation cannot change this path.
        return;
      } else if (!peer.pc.remoteDescription || (turnSource && data.candidate?.usernameFragment
        && data.candidate.usernameFragment !== iceUsernameFragment(peer.pc.remoteDescription.sdp))) {
        if (peer.candidates.length >= 64) throw new Error('Too many early candidates');
        peer.candidates.push(data.candidate);
      } else await peer.pc.addIceCandidate(data.candidate);
    });
  }
  function signalFailed(error: RtcSignalError): void {
    const peer = error.targetMemberId && peers.get(error.targetMemberId);
    // A suspended member may still own a healthy P2P path during recovery.
    if (peer && error.error === 'invalid-signal') fail(peer);
  }
  function sendText(text: string): { message?: TextSend; error?: 'too-long' | 'unavailable' | 'busy' } {
    if (!text.trim() || disposed || !remoteMembers.size) return { error: 'unavailable' };
    if (encoder.encode(text).byteLength > TEXT_MAX_BYTES) return { error: 'too-long' };
    if (pending.size >= 32 || sequence >= Number.MAX_SAFE_INTEGER) return { error: 'busy' };
    const number = ++sequence;
    const frame = JSON.stringify({ type: 'text', sequence: number, text });
    const frameBytes = encoder.encode(frame).byteLength;
    const message: TextSend = { id: textId(selfId, selfRtcGeneration, number), sequence: number, recipients: [] };
    for (const [id, member] of remoteMembers) {
      const peer = peers.get(id);
      let status: TextRecipient['status'] = 'unavailable';
      if (peer && alive(peer) && peer.state === 'connected' && peer.channel?.readyState === 'open'
        && frameBytes <= FRAME_MAX_BYTES && frameBytes <= (peer.pc.sctp?.maxMessageSize ?? 65536)
        && peer.channel.bufferedAmount + frameBytes <= BUFFER_MAX_BYTES) {
        try { peer.channel.send(frame); status = 'queued'; } catch { fail(peer); }
      }
      message.recipients.push({ memberId: id, rtcGeneration: member.rtcGeneration, peerConnectionId: peer?.connectionId,
        textReadSupported: Boolean(peer && supportsTextReads(peer)), status });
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
  function supportsTextReads(peer: Peer): boolean {
    return selfTextReadEnabled && Boolean(peer.rtcGeneration) && peer.textReadVersion === TEXT_READ_VERSION && !peer.closing && alive(peer);
  }
  function canReadText(peer: Peer): boolean {
    // A received in-flight frame remains valid during a transient disconnect.
    // Only starting a new send requires the currently connected transport.
    return supportsTextReads(peer) && peer.state === 'connected' && peer.channel?.readyState === 'open';
  }
  function scheduleTextRead(peer: Peer, delayMs = TEXT_READ_FLUSH_MS): void {
    if (!alive(peer) || peer.readTimer !== null || peer.readCapturedSequence <= peer.readSentSequence) return;
    peer.readTimer = setTimeout(() => {
      peer.readTimer = null;
      if (!supportsTextReads(peer)) return;
      // Only explicit captures may expand this boundary, including on retry.
      const captured = peer.readCapturedSequence;
      if (textReads.send({ memberId: peer.id, rtcGeneration: peer.rtcGeneration!, sequence: captured })) peer.readSentSequence = captured;
      scheduleTextRead(peer, TEXT_READ_RETRY_MS);
    }, delayMs);
  }
  const textReads = {
    // Call synchronously at the interaction boundary, never from a debounce
    // callback. At most one queued boundary and one timer per live peer.
    capture: (): number => {
      let changed = 0;
      for (const peer of peers.values()) {
        if (!canReadText(peer) || peer.lastSequence <= peer.readCapturedSequence) continue;
        peer.readCapturedSequence = peer.lastSequence;
        changed++;
        scheduleTextRead(peer);
      }
      return changed;
    },
    ready: (memberId: string): boolean => {
      const peer = peers.get(memberId);
      return Boolean(peer && canReadText(peer));
    },
    // The caller supplies the captured owner and receive boundary. Transport
    // never expands it to messages arriving while an interaction is queued.
    send: (receipt: TextRead): boolean => {
      const peer = peers.get(receipt.memberId);
      if (!peer || !canReadText(peer) || receipt.rtcGeneration !== peer.rtcGeneration
        || !Number.isSafeInteger(receipt.sequence) || receipt.sequence <= 0 || receipt.sequence > peer.lastSequence) return false;
      const frame = JSON.stringify({ type: 'text-read', sequence: receipt.sequence });
      const size = encoder.encode(frame).byteLength;
      if (peer.channel!.bufferedAmount + size > BUFFER_MAX_BYTES || size > (peer.pc.sctp?.maxMessageSize ?? 65536)) return false;
      try { peer.channel!.send(frame); return true; } catch { fail(peer); return false; }
    },
  };
  function filePeer(memberId: string, operation: 'start' | 'register' | 'reject' = 'start') {
    if (operation === 'start' && !canStartFileContent()) {
      throw new DOMException('File cleanup capacity is in use', 'InvalidStateError');
    }
    const peer = peers.get(memberId);
    if (!peer || !alive(peer) || (operation !== 'reject' && peer.fileCleanup) || peer.state !== 'connected' || !peer.files || peer.fileChannel?.readyState !== 'open'
      || (operation !== 'reject' && !peer.files.ready)) {
      throw new DOMException('File peer is unavailable', 'InvalidStateError');
    }
    return peer.files;
  }
  const files = {
    // A new incoming directory needs a live v5 peer, but no content slot.
    // Keep publish out of this binding. Cached content still checks each start.
    incoming: (memberId: string) => {
      const { catalog, content } = filePeer(memberId, 'register');
      if (!catalog || !content) throw new DOMException('File catalog is unavailable', 'InvalidStateError');
      return { catalog: { get remoteSources() { return catalog.remoteSources; }, forgetRemote: catalog.forgetRemote }, content };
    },
    catalog: (memberId: string) => filePeer(memberId).catalog,
    content: (memberId: string) => filePeer(memberId).content,
    ready: (memberId: string): boolean => {
      const peer = peers.get(memberId);
      return Boolean(peer && alive(peer) && !peer.fileCleanup && peer.state === 'connected' && peer.files?.ready
        && peer.fileChannel?.readyState === 'open');
    },
    offer: (memberId: string, file: File, identity?: FileSourceIdentity) => filePeer(memberId).offer(file, identity),
    sendSourceControl: (memberId: string, frame: FileSourceRequest) => filePeer(memberId).sendSourceControl(frame),
    generations: (memberId: string) => {
      const peer = peers.get(memberId);
      return peer && alive(peer) && peer.state === 'connected' ? peer.files?.generations ?? null : null;
    },
    accept: (memberId: string, transferId: string, factory?: FileSinkFactory) => filePeer(memberId).accept(transferId, factory),
    reject: (memberId: string, transferId: string) => filePeer(memberId, 'reject').reject(transferId),
    cancel: (memberId: string, transferId: string): Promise<void> => {
      // Terminal callbacks can synchronously replace the Map entry midway
      // through coordinator cancellation. The transfer UUID still owns its
      // original native session until that retired owner's barrier settles.
      const owners = new Set([...fileCleanups.keys(), peers.get(memberId)]);
      const owner = Array.from(owners).find((peer) => peer?.id === memberId && peer.files?.hasTransfer(transferId));
      return owner?.files?.cancel(transferId) ?? Promise.resolve();
    },
  };
  function dispose(): Promise<void> {
    if (disposal) return disposal;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    disposal = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    void disposal.catch(() => { /* File cleanup callback and await dispose() expose failure. */ });
    disposed = true;
    pathLifetime.abort();
    turnLease?.dispose();
    for (const message of pending.values()) clearTimeout(message.timer);
    pending.clear();
    for (const peer of peers.values()) closePeer(peer);
    peers.clear();
    remoteMembers.clear();
    // Keep current and retired owners until every cleanup settles, including
    // when an earlier owner's cleanup has already failed.
    void Promise.allSettled([...fileCleanups.values(), fileCleanupFailure]).then((results) => {
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }).then(resolve, reject);
    return disposal;
  }
  if (callbacks.paths && typeof document !== 'undefined') document.addEventListener('visibilitychange', () => {
    for (const peer of peers.values()) {
      if (!alive(peer)) continue;
      invalidatePath(peer);
      observePath(peer);
    }
    publishPaths();
  }, { signal: pathLifetime.signal });
  return { members, receive, signalFailed, sendText, textReads, files, dispose,
    signalingRestored() { void turnLease?.refreshIfUnavailable(); } };
}
