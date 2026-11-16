import { createFileDispatch, FILE_DISPATCH_PEERS_MAX, FILE_DISPATCH_SOURCES_MAX } from './file-dispatch';
import type { FileSource } from './file-draft';
import type { FileSourceOffer, FileSourceRequest } from './file-protocol';
import type { FileSinkFactory, FileTransfer, FileTransferState } from './file-session';
import type { createRtcSession } from './rtc-session';

export const FILE_SOURCE_REQUEST_TIMEOUT_MS = 15_000;
export type ReceivedFileSource = {
  memberId: string; sourceId: string; name: string; sizeBytes: number; mediaType: string; firstTransferId: string;
};
export type FileRequestSnapshot = {
  memberId: string; sourceId: string; requestId: string; requestSequence: number; requestGeneration: string;
  state: 'waiting' | FileTransferState; transferId?: string; reason?: 'unavailable' | 'busy' | 'metadata'; errorName?: string;
};
type Request = { snapshot: FileRequestSnapshot; timer: ReturnType<typeof setTimeout> | null; cleanup: Promise<void> | null; cleaning: boolean };
type Peer = { localGeneration: string; remoteGeneration: string; sequence: number; receivedSequence: number; request: Request | null };
const terminal = (state: FileRequestSnapshot['state']) => ['delivered', 'rejected', 'cancelled', 'failed'].includes(state);
const unavailable = () => new DOMException('File source is unavailable', 'InvalidStateError');

// Opt-in v4 coordinator. Dispatch owns source Files, session owns transfers,
// and this owner retains bounded metadata plus one request per current peer.
// S028 verifies pre-opened download-sink ownership before product integration.
export function createFileRequests(files: ReturnType<typeof createRtcSession>['files'], callbacks: {
  changed: (request: FileRequestSnapshot) => void;
  cleanupError: (error: { memberId: string; sourceId?: string; transferId?: string; name: string }) => void;
  sourceChanged?: Parameters<typeof createFileDispatch>[1]['changed'];
}) {
  const peers = new Map<string, Peer>();
  const received = new Map<string, Map<string, ReceivedFileSource>>();
  let disposed = false;
  let cleanupFailure: Promise<void> | null = null;
  let disposal: Promise<void> | null = null;
  const dispatch = createFileDispatch(files, {
    changed: (source) => callbacks.sourceChanged?.(source),
    cleanupError: (error) => callbacks.cleanupError(error),
  });
  function publish(request: Request): void { if (!disposed) callbacks.changed({ ...request.snapshot }); }
  function clearTimer(request: Request): void {
    if (request.timer !== null) clearTimeout(request.timer);
    request.timer = null;
  }
  function cleanupRequest(request: Request): Promise<void> {
    if (request.cleanup) return request.cleanup;
    request.cleaning = true;
    const { memberId, transferId } = request.snapshot;
    let operation: Promise<void>;
    try { operation = transferId ? files.cancel(memberId, transferId) : Promise.resolve(); }
    catch (error) { operation = Promise.reject(error); }
    request.cleanup = operation;
    void operation.then(() => { request.cleaning = false; }, (error) => {
      cleanupFailure ??= operation;
      callbacks.cleanupError({ memberId, transferId, name: error instanceof Error ? error.name : 'Error' });
    });
    return operation;
  }
  function peer(memberId: string): Peer {
    if (disposed || cleanupFailure || !files.ready(memberId)) throw unavailable();
    const generations = files.generations(memberId);
    if (!generations?.local || !generations.remote) throw unavailable();
    const current = peers.get(memberId);
    if (current) {
      // The room owner must revoke a departed peer before installing its replacement.
      if (current.localGeneration !== generations.local || current.remoteGeneration !== generations.remote) throw unavailable();
      return current;
    }
    if (peers.size >= FILE_DISPATCH_PEERS_MAX) throw unavailable();
    const created: Peer = { localGeneration: generations.local, remoteGeneration: generations.remote,
      sequence: 0, receivedSequence: 0, request: null };
    peers.set(memberId, created);
    return created;
  }
  function fail(request: Request, errorName: string, reason?: FileRequestSnapshot['reason']): void {
    clearTimer(request);
    request.snapshot.state = 'failed'; request.snapshot.errorName = errorName;
    if (reason) request.snapshot.reason = reason;
    if (request.snapshot.transferId) void cleanupRequest(request);
    publish(request);
  }
  function matches(request: Request | null | undefined, frame: FileSourceRequest | FileSourceOffer): request is Request {
    const snapshot = request?.snapshot;
    return Boolean(snapshot && snapshot.sourceId === frame.sourceId && snapshot.requestId === frame.requestId
      && snapshot.requestSequence === frame.requestSequence && snapshot.requestGeneration === frame.requestGeneration);
  }
  function control(memberId: string, frame: FileSourceRequest): void {
    if (disposed) return;
    let owner: Peer;
    try { owner = peer(memberId); } catch { return; }
    if (frame.type === 'file-source-reject') {
      const request = owner.request;
      if (!matches(request, frame) || request.snapshot.state !== 'waiting') return;
      clearTimer(request); request.snapshot.state = 'rejected'; request.snapshot.reason = frame.reason;
      publish(request); return;
    }
    if (frame.requestGeneration !== owner.remoteGeneration || frame.requestSequence <= owner.receivedSequence) return;
    // Keep the high-water mark for the peer lifetime, independently of retired transfer IDs.
    // A duplicate or an older request can never produce another offer.
    owner.receivedSequence = frame.requestSequence;
    const result = dispatch.request(frame.sourceId, memberId, frame);
    if (result !== 'offered') files.sendSourceControl(memberId, { ...frame, type: 'file-source-reject', reason: result });
  }
  function offered(memberId: string, offer: FileSourceOffer): boolean {
    if (disposed) return false;
    try { peer(memberId); } catch { return false; }
    const records = received.get(memberId);
    const known = records?.get(offer.sourceId);
    const request = peers.get(memberId)?.request;
    if (offer.requestId !== null && (!matches(request, offer) || request.snapshot.state !== 'waiting')) return false;
    if (known && (known.name !== offer.name || known.sizeBytes !== offer.sizeBytes || known.mediaType !== offer.mediaType)) {
      if (matches(request, offer) && request.snapshot.state === 'waiting') fail(request, 'DataError', 'metadata');
      return false;
    }
    if (offer.requestId === null) {
      if (known?.firstTransferId === offer.transferId) return false;
      if (!known && (records?.size ?? 0) >= FILE_DISPATCH_SOURCES_MAX) return false;
      if (!known) {
        const sources = records ?? new Map<string, ReceivedFileSource>();
        sources.set(offer.sourceId, { memberId, sourceId: offer.sourceId, name: offer.name, sizeBytes: offer.sizeBytes,
          mediaType: offer.mediaType, firstTransferId: offer.transferId });
        received.set(memberId, sources);
      }
      return true;
    }
    if (!known || !request) return false;
    clearTimer(request); request.snapshot.state = 'offered'; request.snapshot.transferId = offer.transferId;
    // Session publishes after installing its incoming owner, so consumers can
    // synchronously accept from changed() without racing owner creation.
    return true;
  }
  function request(memberId: string, sourceId: string): FileRequestSnapshot {
    const owner = peer(memberId);
    if (!received.get(memberId)?.has(sourceId)) throw unavailable();
    if (owner.request && (owner.request.cleaning || !terminal(owner.request.snapshot.state))) {
      throw new DOMException('File request is in use', 'InvalidStateError');
    }
    if (owner.sequence >= Number.MAX_SAFE_INTEGER) throw unavailable();
    const snapshot: FileRequestSnapshot = { memberId, sourceId, requestId: crypto.randomUUID(),
      requestSequence: ++owner.sequence, requestGeneration: owner.localGeneration, state: 'waiting' };
    const pending: Request = { snapshot, timer: null, cleanup: null, cleaning: false };
    owner.request = pending;
    pending.timer = setTimeout(() => {
      if (owner.request === pending && pending.snapshot.state === 'waiting') fail(pending, 'TimeoutError');
    }, FILE_SOURCE_REQUEST_TIMEOUT_MS);
    try {
      files.sendSourceControl(memberId, { version: 4, type: 'file-source-request', sourceId,
        requestId: snapshot.requestId, requestSequence: snapshot.requestSequence, requestGeneration: snapshot.requestGeneration });
    } catch (error) {
      fail(pending, error instanceof Error ? error.name : 'Error');
      return { ...snapshot };
    }
    publish(pending);
    return { ...snapshot };
  }
  function transfer(event: FileTransfer): void {
    dispatch.transfer(event);
    if (event.direction !== 'receive') return;
    const request = peers.get(event.memberId)?.request;
    if (!request || terminal(request.snapshot.state) || request.snapshot.transferId !== event.transferId) return;
    request.snapshot.state = event.state;
    if (event.errorName) request.snapshot.errorName = event.errorName;
    if (terminal(event.state)) void cleanupRequest(request);
    publish(request);
  }
  function accept(memberId: string, requestId: string, factory: FileSinkFactory): Promise<void> {
    const request = peers.get(memberId)?.request;
    if (disposed || !request || request.snapshot.requestId !== requestId
      || request.snapshot.state !== 'offered' || !request.snapshot.transferId) return Promise.reject(unavailable());
    request.snapshot.state = 'opening'; publish(request);
    let operation: Promise<void>;
    try { operation = files.accept(memberId, request.snapshot.transferId, factory); }
    catch (error) { operation = Promise.reject(error); }
    return operation.catch(async (error) => {
      if (!terminal(request.snapshot.state)) fail(request, error instanceof Error ? error.name : 'Error');
      try { await cleanupRequest(request); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'File request and cleanup failed', { cause: error }); }
      throw error;
    });
  }
  function cancelRequest(memberId: string, requestId: string): Promise<void> {
    const request = peers.get(memberId)?.request;
    if (!request || request.snapshot.requestId !== requestId) return Promise.resolve();
    clearTimer(request);
    // Revoke matching synchronously before awaiting native cleanup or any late offer.
    request.snapshot.state = 'cancelled';
    const operation = cleanupRequest(request);
    publish(request);
    return operation;
  }
  function removeMember(memberId: string): Promise<void> {
    const request = peers.get(memberId)?.request;
    const cleanup = request ? cancelRequest(memberId, request.snapshot.requestId) : Promise.resolve();
    peers.delete(memberId); received.delete(memberId);
    return Promise.all([cleanup, dispatch.removeMember(memberId)]).then(() => {});
  }
  function dispose(): Promise<void> {
    if (disposal) return disposal;
    disposed = true;
    const cleanups = Array.from(peers, ([memberId, owner]) => owner.request
      ? cancelRequest(memberId, owner.request.snapshot.requestId) : Promise.resolve());
    peers.clear(); received.clear();
    disposal = Promise.allSettled([...cleanups, dispatch.dispose(), cleanupFailure]).then((results) => {
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    });
    void disposal.catch(() => { /* Await dispose() and cleanupError retain failure. */ });
    return disposal;
  }
  return { dispatch, control, offered, request, transfer, accept, cancelRequest, removeMember, dispose,
    submit(entries: readonly FileSource[], memberIds: readonly string[]) {
      if (disposed || cleanupFailure) throw unavailable();
      for (const memberId of memberIds) peer(memberId);
      return dispatch.submit(entries, memberIds);
    },
    closeSource: dispatch.close,
    getRequest(memberId: string): FileRequestSnapshot | undefined {
      const snapshot = peers.get(memberId)?.request?.snapshot;
      return snapshot && { ...snapshot };
    },
    records(): ReceivedFileSource[] { return Array.from(received.values()).flatMap((sources) => Array.from(sources.values(), (source) => ({ ...source }))); },
  };
}
