import { encodeFileControl, sameFileCatalogIdentity, sameFileCatalogMetadata, sameFileContentRequest,
  type FileCatalogSource, type FileCatalogOffer, type FileContentRequest, type FileContentControl } from './file-protocol';

export const FILE_CONTENT_REQUEST_TIMEOUT_MS = 15_000;
export type FileContentRequestChange = { request: Readonly<FileContentRequest>;
  state: 'sent' | 'offered' | 'rejected' | 'cancelled' | 'timed-out'; reason?: 'unavailable' | 'busy' | 'metadata' };
export type FileContentCallbacks = {
  requested?: (request: Readonly<FileContentRequest>) => void;
  requestChanged?: (event: FileContentRequestChange) => void;
  // The peer's waiting request ended (including handoff to a transfer).
  // Consumers remove waiting work; transfer cleanup remains session-owned.
  requestReleased?: (request: Readonly<FileContentRequest>) => void;
};
type Pending = { request: Readonly<FileContentRequest>; timer: ReturnType<typeof setTimeout> | null;
  sent: boolean; revoke: (() => void) | null };
const invalid = () => new DOMException('Invalid file content request', 'DataError');
const unavailable = () => new DOMException('File content is unavailable', 'InvalidStateError');

// This is one actual request in each direction, not the product's user queue.
// Only current requests and scalar high-water marks survive; no history tombstones.
export function createFileContentRequests(transport: {
  generations: () => { local: string; remote: string } | null;
  source: (direction: 'send' | 'receive', sourceId: string) => Readonly<FileCatalogSource> | undefined;
  available: (direction: 'send' | 'receive') => boolean;
  send: (frame: FileContentControl, sent?: () => void) => () => void;
  cancel: (request: Readonly<FileContentRequest>, direction: 'send' | 'receive') => Promise<void>;
  failed: (error: unknown) => void;
}, callbacks: FileContentCallbacks) {
  let disposed = false, sequence = 0, receivedSequence = 0;
  let local: Pending | null = null, remote: Pending | null = null;
  function generations() {
    const value = transport.generations();
    if (disposed || !value) throw unavailable();
    return value;
  }
  function change(p: Pending, state: FileContentRequestChange['state'], reason?: FileContentRequestChange['reason']) {
    if (!disposed) callbacks.requestChanged?.({ request: p.request, state, ...(reason ? { reason } : {}) });
  }
  function release(p: Pending) {
    if (p.timer !== null) clearTimeout(p.timer);
    p.timer = null; p.revoke?.(); p.revoke = null;
    if (local === p) local = null;
    if (remote === p) {
      remote = null;
      if (!disposed) callbacks.requestReleased?.(p.request);
    }
  }
  function send(frame: FileContentControl, sent?: () => void): () => void {
    try { return transport.send(frame, sent); }
    catch (error) { transport.failed(error); throw error; }
  }
  function sourceMatches(direction: 'send' | 'receive', source: FileCatalogSource): boolean {
    const current = transport.source(direction, source.sourceId);
    return Boolean(current && sameFileCatalogIdentity(current, source) && sameFileCatalogMetadata(current, source));
  }
  function request(source: Readonly<FileCatalogSource>): Readonly<FileContentRequest> | null {
    const current = generations();
    if (!sourceMatches('receive', source) || source.sourceGeneration !== current.remote) throw unavailable();
    if (local || !transport.available('receive')) return null;
    if (sequence === Number.MAX_SAFE_INTEGER) { transport.failed(invalid()); throw unavailable(); }
    const frame: Readonly<FileContentRequest> = Object.freeze({ version: 5, type: 'file-source-request',
      sourceId: source.sourceId, sourceGeneration: source.sourceGeneration, sourceSequence: source.sourceSequence,
      name: source.name, sizeBytes: source.sizeBytes, mediaType: source.mediaType,
      requestId: crypto.randomUUID(), requestSequence: sequence + 1, requestGeneration: current.local });
    encodeFileControl(frame);
    sequence++;
    const p: Pending = { request: frame, sent: false, revoke: null, timer: null };
    local = p;
    p.timer = setTimeout(() => {
      if (disposed || local !== p) return;
      release(p);
      try {
        if (p.sent) send({ ...p.request, type: 'file-source-cancel' });
        change(p, 'timed-out');
      } catch (error) { transport.failed(error); }
    }, FILE_CONTENT_REQUEST_TIMEOUT_MS);
    const revoke = send(frame, () => { if (!disposed && local === p) { p.sent = true; change(p, 'sent'); } });
    if (!disposed && local === p) p.revoke = revoke; else revoke();
    if (disposed) throw unavailable();
    return frame;
  }
  function reject(request: Readonly<FileContentRequest>, reason: 'unavailable' | 'busy' | 'metadata' = 'unavailable'): boolean {
    if (disposed || !remote || !sameFileContentRequest(remote.request, request)) return false;
    const p = remote; release(p);
    if (disposed || !transport.generations()) return true;
    send({ ...p.request, type: 'file-source-reject', reason });
    return true;
  }
  function receive(frame: Readonly<FileContentControl>): void {
    const current = generations();
    if (frame.type === 'file-source-reject') {
      if (frame.requestGeneration !== current.local || frame.sourceGeneration !== current.remote
        || frame.requestSequence > sequence) throw invalid();
      if (!local || frame.requestSequence < local.request.requestSequence) return;
      if (!local.sent || !sameFileContentRequest(local.request, frame)) throw invalid();
      const p = local; release(p); change(p, 'rejected', frame.reason); return;
    }
    if (frame.requestGeneration !== current.remote || frame.sourceGeneration !== current.local) throw invalid();
    if (frame.type === 'file-source-cancel') {
      if (frame.requestSequence > receivedSequence) throw invalid();
      if (remote && frame.requestSequence === remote.request.requestSequence) {
        if (!sameFileContentRequest(remote.request, frame)) throw invalid();
        release(remote);
      }
      // The active transfer also checks the complete request before retirement.
      void transport.cancel({ ...frame, type: 'file-source-request' }, 'send').catch(() => {});
      return;
    }
    if (frame.requestSequence <= receivedSequence) {
      if (remote && frame.requestSequence === remote.request.requestSequence && !sameFileContentRequest(remote.request, frame)) throw invalid();
      return;
    }
    receivedSequence = frame.requestSequence;
    const source = transport.source('send', frame.sourceId);
    const reason = !source || !sameFileCatalogIdentity(source, frame) ? 'unavailable'
      : !sameFileCatalogMetadata(source, frame) ? 'metadata'
      : remote || !transport.available('send') ? 'busy' : !callbacks.requested ? 'unavailable' : null;
    if (reason) { send({ ...frame, type: 'file-source-reject', reason }); return; }
    const p: Pending = { request: frame, sent: true, revoke: null, timer: null };
    remote = p;
    p.timer = setTimeout(() => {
      if (disposed || remote !== p) return;
      try { reject(p.request); } catch (error) { transport.failed(error); }
    }, FILE_CONTENT_REQUEST_TIMEOUT_MS);
    callbacks.requested!(frame);
  }
  function canOffer(request: Readonly<FileContentRequest>): boolean {
    generations();
    return Boolean(remote && sameFileContentRequest(remote.request, request) && sourceMatches('send', request));
  }
  function consumeOffer(offer: Readonly<FileCatalogOffer>): boolean {
    const current = generations();
    if (offer.sourceGeneration !== current.remote || offer.requestGeneration !== current.local) throw invalid();
    if (!local || !local.sent || !sameFileContentRequest(local.request, offer) || !sourceMatches('receive', offer)) return false;
    release(local); return true;
  }
  function responded(request: Readonly<FileContentRequest>): void {
    if (remote && sameFileContentRequest(remote.request, request)) release(remote);
  }
  function offered(offer: Readonly<FileCatalogOffer>, reason?: 'busy'): void {
    const { transferId, chunkBytes, ...fields } = offer;
    if (!disposed) callbacks.requestChanged?.({ request: Object.freeze({ ...fields, type: 'file-source-request' }),
      state: reason ? 'rejected' : 'offered', ...(reason ? { reason } : {}) });
  }
  function cancel(request: Readonly<FileContentRequest>): Promise<void> {
    if (disposed) return transport.cancel(request, 'receive');
    const p = local;
    if (p && sameFileContentRequest(p.request, request)) {
      release(p);
      if (p.sent) send({ ...p.request, type: 'file-source-cancel' });
      change(p, 'cancelled');
    }
    return transport.cancel(request, 'receive');
  }
  function close(source: Readonly<FileCatalogSource>, direction: 'send' | 'receive'): void {
    const p = direction === 'send' ? remote : local;
    if (!p || !sameFileCatalogIdentity(p.request, source)) return;
    release(p);
    if (direction === 'receive') change(p, 'cancelled');
  }
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (local) release(local);
    if (remote) release(remote);
  }
  return { request, reject, cancel, receive, canOffer, consumeOffer, responded, offered, close, dispose };
}
