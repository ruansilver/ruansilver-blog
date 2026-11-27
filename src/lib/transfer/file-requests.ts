import { createFileDispatch, FILE_DISPATCH_PEERS_MAX, FILE_DISPATCH_SOURCES_MAX } from './file-dispatch';
import type { FileSource } from './file-draft';
import type { FileSourceOffer, FileSourceRequest } from './file-protocol';
import type { FileSinkFactory, FileTransfer, FileTransferState } from './file-session';
import type { FileSink } from './file-sink';
import type { createRtcSession } from './rtc-session';
import { fileDownloadErrorStage } from './file-download';

export const FILE_SOURCE_REQUEST_TIMEOUT_MS = 15_000;
export type ReceivedFileSource = {
  memberId: string; sourceId: string; name: string; sizeBytes: number; mediaType: string; firstTransferId: string;
  sourceSlot: number; sourceRevision: number; sourceGeneration: string;
};
export type FileRequestSnapshot = {
  memberId: string; sourceId: string; requestId: string; requestSequence: number; requestGeneration: string;
  state: 'waiting' | FileTransferState; transferId?: string; reason?: 'unavailable' | 'busy' | 'metadata'; errorName?: string;
  failureStage?: 'source-wait' | 'download-prepare'; errorStage?: FileTransfer['errorStage'];
  channelReason?: FileTransfer['channelReason'];
};
export type FileRequestSinkFactory = (source: Readonly<ReceivedFileSource>, signal: AbortSignal) => Promise<FileSink>;
type Request = {
  snapshot: FileRequestSnapshot; timer: ReturnType<typeof setTimeout> | null;
  lifetime: AbortController; opening: Promise<FileSink> | null; handed: boolean;
  cleanup: Promise<void> | null; cleaning: boolean; revokeControl: (() => void) | null;
};
type ReceivedSource = { snapshot: ReceivedFileSource; transferId: string; closing: boolean; cleanup: Promise<void> | null };
type SourceSlot = { sourceId: string; revision: number; closed: boolean };
type Peer = { localGeneration: string; remoteGeneration: string; sequence: number; receivedSequence: number; request: Request | null;
  sourceSlots: (SourceSlot | undefined)[] };
const terminal = (state: FileRequestSnapshot['state']) => ['delivered', 'rejected', 'cancelled', 'failed'].includes(state);
const unavailable = () => new DOMException('File source is unavailable', 'InvalidStateError');

// Opt-in v4 coordinator. Dispatch owns source Files, session owns transfers,
// and this owner retains bounded metadata plus one request per current peer.
// A prepared sink belongs to the request until the session invokes its factory.
export function createFileRequests(files: ReturnType<typeof createRtcSession>['files'], callbacks: {
  changed: (request: FileRequestSnapshot) => void;
  requestActivity?: (request: Readonly<FileRequestSnapshot>, cleanup: Promise<void> | null) => void;
  cleanupError: (error: { memberId: string; sourceId?: string; transferId?: string; name: string }) => void;
  sourceChanged?: Parameters<typeof createFileDispatch>[1]['changed'];
}) {
  const peers = new Map<string, Peer>();
  const received = new Map<string, Map<string, ReceivedSource>>();
  const cleanups = new Map<Promise<void>, string>();
  let disposed = false;
  let cleanupFailure: Promise<void> | null = null;
  let disposal: Promise<void> | null = null;
  const dispatch = createFileDispatch({
    offer(memberId, file, identity) {
      if (disposed || cleanupFailure) throw unavailable();
      return files.offer(memberId, file, identity);
    },
    cancel: (memberId, transferId) => files.cancel(memberId, transferId),
  }, {
    changed: (source) => callbacks.sourceChanged?.(source),
    cleanupError: (error) => callbacks.cleanupError(error),
  });
  function observeActivity(request: Request): void {
    // Capture the original request's barrier even after its peer is removed.
    // A terminal snapshot alone does not mean a late sink has been cleaned.
    callbacks.requestActivity?.({ ...request.snapshot }, request.cleanup);
  }
  function publish(request: Request): void {
    observeActivity(request);
    if (!disposed) callbacks.changed({ ...request.snapshot });
  }
  function clearTimer(request: Request): void {
    if (request.timer !== null) clearTimeout(request.timer);
    request.timer = null;
  }
  function cleanupRequest(request: Request): Promise<void> {
    if (request.cleanup) return request.cleanup;
    request.cleaning = true;
    const revokeControl = request.revokeControl; request.revokeControl = null;
    revokeControl?.();
    let resolve!: () => void, reject!: (error: unknown) => void;
    const operation = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    request.cleanup = operation;
    cleanups.set(operation, request.snapshot.memberId);
    const { memberId, transferId } = request.snapshot;
    // Capture the current session's cancellation before removal or replacement.
    let cancellation: Promise<void>;
    try { cancellation = transferId ? files.cancel(memberId, transferId) : Promise.resolve(); }
    catch (error) { cancellation = Promise.reject(error); }
    const opening = request.handed ? null : request.opening;
    void Promise.allSettled([cancellation, (async () => {
      if (!opening) return;
      let sink: FileSink;
      try { sink = await opening; }
      catch (error) {
        // An AggregateError means preparation also failed to clean its resource.
        if (error instanceof AggregateError) throw error;
        return;
      }
      await sink.abort();
    })()]).then((results) => {
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }).then(resolve, reject);
    request.lifetime.abort();
    void operation.then(() => { request.cleaning = false; request.opening = null; cleanups.delete(operation); }, (error) => {
      request.opening = null;
      cleanups.delete(operation);
      cleanupFailure ??= operation;
      callbacks.cleanupError({ memberId, transferId, name: error instanceof Error ? error.name : 'Error' });
    });
    return operation;
  }
  function peer(memberId: string, starting = false): Peer {
    if (disposed || cleanupFailure || (starting && cleanups.size >= FILE_DISPATCH_PEERS_MAX) || !files.ready(memberId)) throw unavailable();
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
      sequence: 0, receivedSequence: 0, request: null, sourceSlots: Array(FILE_DISPATCH_SOURCES_MAX) };
    peers.set(memberId, created);
    return created;
  }
  function fail(request: Request, errorName: string, details: Pick<FileRequestSnapshot, 'reason' | 'failureStage' | 'errorStage'> = {}): void {
    clearTimer(request);
    request.snapshot.state = 'failed'; request.snapshot.errorName = errorName;
    if (details.reason) request.snapshot.reason = details.reason;
    if (details.failureStage) request.snapshot.failureStage = details.failureStage;
    if (details.errorStage) request.snapshot.errorStage = details.errorStage;
    void cleanupRequest(request);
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
    try { owner = peer(memberId, frame.type === 'file-source-request'); } catch { return; }
    if (frame.type === 'file-source-reject') {
      const request = owner.request;
      if (!matches(request, frame) || request.snapshot.state !== 'waiting') return;
      clearTimer(request); request.snapshot.state = 'rejected'; request.snapshot.reason = frame.reason;
      void cleanupRequest(request);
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
    let owner: Peer;
    try { owner = peer(memberId); } catch { return false; }
    if (offer.sourceGeneration !== owner.remoteGeneration) return false;
    const records = received.get(memberId);
    const record = records?.get(offer.sourceId);
    const known = record?.snapshot;
    const request = owner.request;
    if (record?.closing) return false;
    if (offer.requestId !== null && (!matches(request, offer) || request.snapshot.state !== 'waiting')) return false;
    if (known && (known.name !== offer.name || known.sizeBytes !== offer.sizeBytes || known.mediaType !== offer.mediaType
      || known.sourceSlot !== offer.sourceSlot || known.sourceRevision !== offer.sourceRevision
      || known.sourceGeneration !== offer.sourceGeneration)) {
      if (matches(request, offer) && request.snapshot.state === 'waiting') fail(request, 'DataError', { reason: 'metadata' });
      return false;
    }
    const slot = owner.sourceSlots[offer.sourceSlot];
    if (slot && (offer.sourceRevision < slot.revision || (offer.sourceRevision === slot.revision
      && (slot.sourceId !== offer.sourceId || slot.closed)))) return false;
    if (offer.requestId === null) {
      // One peer owns one request/transfer slot. A competing ordinary retry
      // must not install an incoming owner while this request is still live
      // or its prepared sink is still being cleaned.
      if (request && (request.cleaning || !terminal(request.snapshot.state))) return false;
      if (known?.firstTransferId === offer.transferId) return false;
      if (!slot || offer.sourceRevision > slot.revision) {
        // Remember the current incarnation even at capacity. A retry of an
        // unadmitted source stays valid until its sender releases that slot.
        owner.sourceSlots[offer.sourceSlot] = { sourceId: offer.sourceId, revision: offer.sourceRevision, closed: false };
      }
      if (!known && (records?.size ?? 0) >= FILE_DISPATCH_SOURCES_MAX) return false;
      if (!known) {
        const sources = records ?? new Map<string, ReceivedSource>();
        sources.set(offer.sourceId, { snapshot: { memberId, sourceId: offer.sourceId, name: offer.name, sizeBytes: offer.sizeBytes,
          mediaType: offer.mediaType, firstTransferId: offer.transferId, sourceSlot: offer.sourceSlot,
          sourceRevision: offer.sourceRevision, sourceGeneration: offer.sourceGeneration },
          transferId: offer.transferId, closing: false, cleanup: null });
        received.set(memberId, sources);
      } else record!.transferId = offer.transferId;
      return true;
    }
    if (!record || !request) return false;
    record.transferId = offer.transferId;
    clearTimer(request);
    const revokeControl = request.revokeControl; request.revokeControl = null;
    revokeControl?.();
    request.snapshot.state = 'offered'; request.snapshot.transferId = offer.transferId;
    // Session publishes after installing its incoming owner, so consumers can
    // synchronously accept from changed() without racing owner creation.
    return true;
  }
  function request(memberId: string, sourceId: string, prepare?: FileRequestSinkFactory): FileRequestSnapshot {
    const owner = peer(memberId, true);
    const record = received.get(memberId)?.get(sourceId);
    if (!record || record.closing) throw unavailable();
    const source = record.snapshot;
    if (owner.request && (owner.request.cleaning || !terminal(owner.request.snapshot.state))) {
      throw new DOMException('File request is in use', 'InvalidStateError');
    }
    if (owner.sequence >= Number.MAX_SAFE_INTEGER) throw unavailable();
    const snapshot: FileRequestSnapshot = { memberId, sourceId, requestId: crypto.randomUUID(),
      requestSequence: ++owner.sequence, requestGeneration: owner.localGeneration, state: 'waiting' };
    const pending: Request = { snapshot, timer: null, lifetime: new AbortController(), opening: null,
      handed: false, cleanup: null, cleaning: false, revokeControl: null };
    owner.request = pending;
    pending.timer = setTimeout(() => {
      if (owner.request === pending && pending.snapshot.state === 'waiting') fail(pending, 'TimeoutError', { failureStage: 'source-wait' });
    }, FILE_SOURCE_REQUEST_TIMEOUT_MS);
    // Activity starts before any resource or control frame, still in the same
    // trusted call. An observer may synchronously revoke this request.
    observeActivity(pending);
    if (disposed || terminal(snapshot.state)) return { ...snapshot };
    if (prepare) {
      // Invoke before sending the source request, still inside the trusted action.
      // Install the Promise before user code can synchronously cancel/dispose.
      let resolve!: (sink: FileSink) => void, reject!: (error: unknown) => void;
      pending.opening = new Promise<FileSink>((yes, no) => { resolve = yes; reject = no; });
      void pending.opening.catch((error) => {
        if (!terminal(snapshot.state)) fail(pending, error instanceof Error ? error.name : 'Error', {
          failureStage: 'download-prepare', errorStage: fileDownloadErrorStage(error) ?? 'receive-prepare',
        });
      });
      try { Promise.resolve(prepare({ ...source }, pending.lifetime.signal)).then(resolve, reject); }
      catch (error) { reject(error); }
    }
    if (disposed || terminal(snapshot.state)) return { ...snapshot };
    try {
      pending.revokeControl = files.sendSourceControl(memberId, { version: 4, type: 'file-source-request', sourceId,
        requestId: snapshot.requestId, requestSequence: snapshot.requestSequence, requestGeneration: snapshot.requestGeneration }) ?? null;
      if (terminal(snapshot.state)) {
        const revokeControl = pending.revokeControl; pending.revokeControl = null;
        revokeControl?.();
      }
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
    if (event.errorStage) request.snapshot.errorStage = event.errorStage;
    if (terminal(event.state)) void cleanupRequest(request);
    publish(request);
    if (event.state === 'offered' && request.opening && request.snapshot.state === 'offered') {
      void accept(event.memberId, request.snapshot.requestId).catch(() => { /* Snapshot and cleanupError retain the failure. */ });
    }
  }
  function accept(memberId: string, requestId: string, factory?: FileSinkFactory): Promise<void> {
    const request = peers.get(memberId)?.request;
    if (disposed || !request || request.snapshot.requestId !== requestId
      || request.snapshot.state !== 'offered' || !request.snapshot.transferId) return Promise.reject(unavailable());
    if (request.opening && factory) return Promise.reject(unavailable());
    const sinkFactory: FileSinkFactory | undefined = request.opening ? (_offer, signal) => {
      if (request.handed || request.lifetime.signal.aborted) return Promise.reject(unavailable());
      request.handed = true;
      signal.addEventListener('abort', () => request.lifetime.abort(), { once: true });
      if (signal.aborted) request.lifetime.abort();
      return request.opening!;
    } : factory;
    request.snapshot.state = 'opening';
    let operation: Promise<void>;
    try { operation = files.accept(memberId, request.snapshot.transferId, sinkFactory); }
    catch (error) { operation = Promise.reject(error); }
    // The session invokes its factory synchronously. Publish only after that
    // handoff so a changed() cancellation always sees its actual owner.
    if (request.snapshot.state === 'opening') publish(request);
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
  function closeReceivedSource(memberId: string, sourceId: string): Promise<void> {
    const records = received.get(memberId);
    const record = records?.get(sourceId);
    if (!record) return Promise.resolve();
    if (record.cleanup) return record.cleanup;
    record.closing = true;
    const source = record.snapshot;
    const slot = peers.get(memberId)?.sourceSlots[source.sourceSlot];
    if (slot?.sourceId === sourceId && slot.revision === source.sourceRevision) slot.closed = true;
    let resolve!: () => void, reject!: (error: unknown) => void;
    const operation = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    record.cleanup = operation;
    cleanups.set(operation, memberId);
    const currentRequest = peers.get(memberId)?.request;
    const request = currentRequest?.snapshot.sourceId === sourceId ? currentRequest : null;
    if (request) {
      clearTimer(request);
      request.snapshot.state = 'cancelled';
    }
    // Install ownership and revoke visibility before cancellation callbacks can
    // reenter close/dispose. Capture the current ordinary retry as well.
    const requestCleanup = request ? cleanupRequest(request) : Promise.resolve();
    let transferCleanup: Promise<void>;
    try { transferCleanup = request?.snapshot.transferId === record.transferId
      ? requestCleanup : files.cancel(memberId, record.transferId); }
    catch (error) { transferCleanup = Promise.reject(error); }
    void Promise.allSettled([requestCleanup, transferCleanup]).then((results) => {
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }).then(resolve, reject);
    void operation.then(() => {
      cleanups.delete(operation);
      if (records?.get(sourceId) === record) records.delete(sourceId);
    }, (error) => {
      cleanups.delete(operation);
      cleanupFailure ??= operation;
      callbacks.cleanupError({ memberId, sourceId, transferId: record.transferId,
        name: error instanceof Error ? error.name : 'Error' });
    });
    if (request && peers.get(memberId)?.request === request) publish(request);
    return operation;
  }
  function removeMember(memberId: string, channelReason?: FileTransfer['channelReason']): Promise<void> {
    const request = peers.get(memberId)?.request;
    const previous = Array.from(cleanups).filter(([, id]) => id === memberId).map(([cleanup]) => cleanup);
    let resolve!: () => void, reject!: (error: unknown) => void;
    const operation = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    // Revoke matching before cancellation callbacks can replace this owner.
    peers.delete(memberId); received.delete(memberId);
    if (request) {
      clearTimer(request);
      if (!terminal(request.snapshot.state) && channelReason) request.snapshot.channelReason = channelReason;
      request.snapshot.state = 'cancelled';
    }
    const cleanup = request ? cleanupRequest(request) : Promise.resolve();
    void Promise.allSettled([...previous, cleanup, dispatch.removeMember(memberId, channelReason)]).then((results) => {
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }).then(resolve, reject);
    void operation.catch(() => { cleanupFailure ??= operation; });
    if (request) publish(request);
    return operation;
  }
  function dispose(): Promise<void> {
    if (disposal) return disposal;
    let resolve!: () => void, reject!: (error: unknown) => void;
    disposal = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    void disposal.catch(() => { /* Await dispose() and cleanupError retain failure. */ });
    disposed = true;
    const currentCleanups = Array.from(peers, ([memberId, owner]) => owner.request
      ? cancelRequest(memberId, owner.request.snapshot.requestId) : Promise.resolve());
    peers.clear(); received.clear();
    void Promise.allSettled([...currentCleanups, ...cleanups.keys(), dispatch.dispose(), cleanupFailure]).then((results) => {
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }).then(resolve, reject);
    return disposal;
  }
  return { dispatch, control, offered, request, transfer, accept, cancelRequest, closeReceivedSource, removeMember, dispose,
    submit(entries: readonly FileSource[], memberIds: readonly string[]) {
      if (disposed || cleanupFailure) throw unavailable();
      for (const memberId of memberIds) peer(memberId, true);
      return dispatch.submit(entries, memberIds);
    },
    closeSource: dispatch.close,
    getRequest(memberId: string): FileRequestSnapshot | undefined {
      const snapshot = peers.get(memberId)?.request?.snapshot;
      return snapshot && { ...snapshot };
    },
    records(): ReceivedFileSource[] { return Array.from(received.values()).flatMap((sources) => Array.from(sources.values())
      .filter((record) => !record.closing).map((record) => ({ ...record.snapshot }))); },
  };
}
