import type { FileSource } from './file-draft';
import type { FileCatalogChange } from './file-catalog';
import type { createFileSession, FileTransfer } from './file-session';
import { encodeFileControl, sameFileCatalogIdentity, sameFileCatalogMetadata, sameFileContentRequest,
  type FileCatalogSource, type FileContentRequest } from './file-protocol';

type Session = ReturnType<typeof createFileSession>;
type Files = {
  catalog: (memberId: string) => Session['catalog'];
  content: (memberId: string) => Session['content'];
  generations: (memberId: string) => { local: string; remote: string } | null;
  cancel: (memberId: string, transferId: string) => Promise<void>;
};
export type FileSenderTarget = {
  memberId: string; source?: Readonly<FileCatalogSource>;
  retrying: boolean;
  notification: 'queued' | 'pending' | 'sent' | 'notified' | 'cancelled' | 'unavailable';
  closure: 'none' | 'queued' | 'pending' | 'sent' | 'acknowledged' | 'cancelled' | 'unavailable';
  content: 'idle' | FileTransfer['state']; transferId?: string; writtenBytes: number;
  cleanup: 'none' | 'pending' | 'complete' | 'failed'; errorName?: string;
  errorStage?: FileTransfer['errorStage']; channelReason?: FileTransfer['channelReason'];
};
export type FileSenderSnapshot = { sourceId: string; hasSource: boolean; closing: boolean; targets: FileSenderTarget[] };
type Source = { sourceId: string; file: File | null; closing: boolean; targets: Target[] };
type Target = { source: Source; view: FileSenderTarget; peer: Peer | null };
type Peer = { memberId: string; local: string; remote: string; live: boolean;
  catalog: NonNullable<Session['catalog']>; content: NonNullable<Session['content']>;
  pending: { target: Target; operation: 'add' | 'close' } | null };
type Cleanup = { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void; captured: boolean };
type Attempt = { target: Target; request: Readonly<FileContentRequest>; starting: boolean; cleanup: Cleanup | null };
const terminal = (state: FileSenderTarget['content']) => ['delivered', 'rejected', 'cancelled', 'failed'].includes(state);
const nameOf = (error: unknown) => error instanceof Error ? error.name : 'Error';
const validationGeneration = '00000000-0000-4000-8000-000000000000';
async function waitCleanups(promises: Promise<void>[]): Promise<void> {
  const results = await Promise.allSettled(promises);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

// Outbound v5 ownership. One current File reference per source, O(N * P)
// metadata, and only actual transfers have cleanup Promises. The session owns
// sequence numbers, pending control frames, deadlines, byte budgets and hashes.
// Call removeMember before removing RTC peers; forward changed/requested/file
// synchronously. Dispose this owner before disposing the RTC coordinator.
export function createFileSender(files: Files, callbacks: {
  changed: (source: FileSenderSnapshot) => void;
  cleanupError: (error: { sourceId: string; memberId: string; transferId?: string; name: string }) => void;
}) {
  const sources = new Map<string, Source>();
  const peers = new Map<string, Peer>();
  const active = new Set<Attempt>();
  let disposed = false, pumping = false, repump = false;
  let cleanupFailure: Promise<void> | null = null, disposal: Promise<void> | null = null;
  const snapshot = (source: Source): FileSenderSnapshot => ({ sourceId: source.sourceId, hasSource: source.file !== null,
    closing: source.closing, targets: source.targets.map(target => ({ ...target.view })) });
  function publish(source: Source): void {
    if (!disposed && sources.get(source.sourceId) === source) callbacks.changed(snapshot(source));
  }
  function collect(source: Source): void {
    if (sources.get(source.sourceId) === source && source.closing
      && source.targets.every(t => t.view.cleanup !== 'failed' && ['acknowledged', 'cancelled', 'unavailable'].includes(t.view.closure))
      && !Array.from(active).some(a => a.target.source === source)) sources.delete(source.sourceId);
    for (const [id, peer] of peers) if (!peer.pending && !Array.from(sources.values()).some(s => s.targets.some(t => t.peer === peer))
      && !Array.from(active).some(a => a.target.peer === peer)) peers.delete(id);
  }
  function current(peer: Peer): boolean {
    const g = files.generations(peer.memberId);
    return peer.live && Boolean(g && g.local === peer.local && g.remote === peer.remote);
  }
  function capture(attempt: Attempt): Promise<void> {
    const view = attempt.target.view;
    if (!attempt.cleanup) {
      let resolve!: () => void, reject!: (error: unknown) => void;
      const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
      attempt.cleanup = { promise, resolve, reject, captured: false }; view.cleanup = 'pending';
      void promise.then(() => settled(attempt), error => {
        cleanupFailure ??= promise; // Seal admission before any external callback.
        view.cleanup = 'failed'; view.errorName = nameOf(error);
        callbacks.cleanupError({ sourceId: attempt.target.source.sourceId, memberId: view.memberId,
          transferId: view.transferId, name: nameOf(error) });
        settled(attempt);
      });
    }
    const cleanup = attempt.cleanup;
    if (!cleanup.captured && (view.transferId || !attempt.starting)) {
      cleanup.captured = true;
      try {
        const promise = view.transferId ? files.cancel(view.memberId, view.transferId) : Promise.resolve();
        void promise.then(cleanup.resolve, cleanup.reject);
      } catch (error) { cleanup.reject(error); }
    }
    return cleanup.promise;
  }
  function settled(attempt: Attempt): void {
    if (attempt.target.view.cleanup !== 'failed') attempt.target.view.cleanup = 'complete';
    active.delete(attempt);
    publish(attempt.target.source); collect(attempt.target.source); pump();
  }
  function cancelAttempt(attempt: Attempt): Promise<void> {
    if (!terminal(attempt.target.view.content)) attempt.target.view.content = 'cancelled';
    const promise = capture(attempt); publish(attempt.target.source); return promise;
  }
  function stopPeer(peer: Peer, reason?: FileTransfer['channelReason']): Promise<void>[] {
    peer.live = false;
    if (peers.get(peer.memberId) === peer) peers.delete(peer.memberId);
    // Revoke all targets before cancellation can synchronously call back.
    for (const source of sources.values()) for (const target of source.targets) if (target.peer === peer) {
      target.view.retrying = false;
      target.view.notification = target.view.notification === 'notified' ? 'notified' : 'unavailable';
      target.view.closure = 'unavailable';
      if (reason) target.view.channelReason = reason;
    }
    if (peer.pending) peer.catalog.cancelPending();
    peer.pending = null;
    const cleanups = Array.from(active).filter(a => a.target.peer === peer).map(cancelAttempt);
    for (const source of sources.values()) { publish(source); collect(source); }
    return cleanups;
  }
  function binding(memberId: string): Peer {
    const old = peers.get(memberId);
    if (old && current(old)) return old;
    if (old) stopPeer(old);
    if (disposed || cleanupFailure) throw new DOMException('File sender is unavailable', 'InvalidStateError');
    // Revocation publishes snapshots. A consumer may already have submitted
    // another batch and installed this replacement while we were in stopPeer.
    const reentered = peers.get(memberId);
    if (reentered && current(reentered)) return reentered;
    const g = files.generations(memberId), catalog = files.catalog(memberId), content = files.content(memberId);
    if (!g || !catalog || !content) throw new DOMException('File peer is unavailable', 'InvalidStateError');
    const peer: Peer = { memberId, ...g, catalog, content, live: true, pending: null };
    peers.set(memberId, peer); return peer;
  }
  function catalogChanged(memberId: string, event: FileCatalogChange): boolean {
    const peer = peers.get(memberId), p = peer?.pending;
    if (!peer || !p || event.operation !== p.operation || event.source.sourceGeneration !== peer.local
      || event.source.sourceId !== p.target.source.sourceId) return false;
    const target = p.target, view = target.view;
    if (view.source && (!sameFileCatalogIdentity(view.source, event.source) || !sameFileCatalogMetadata(view.source, event.source))) return false;
    view.source ??= event.source; // sent may run before publish() returns.
    if (event.state !== 'sent') peer.pending = null;
    if (event.operation === 'add') {
      view.notification = event.state === 'acknowledged' ? 'notified' : event.state;
      // An ACK for the original add can arrive after retry queued its close.
      if (event.state === 'cancelled' || (event.state === 'acknowledged' && view.closure === 'none')) view.retrying = false;
      if (event.state === 'cancelled') { view.source = undefined; view.closure = 'cancelled'; }
    } else {
      view.closure = event.state;
      if (view.retrying && !target.source.closing) {
        if (event.state === 'acknowledged') queueRetry(target);
        else if (event.state === 'cancelled') view.retrying = false;
      }
    }
    publish(target.source); collect(target.source); pump(); return true;
  }
  function pump(): void {
    if (disposed || cleanupFailure) return;
    if (pumping) { repump = true; return; }
    pumping = true;
    try {
      do {
        repump = false;
        for (const peer of peers.values()) {
          if (disposed || cleanupFailure) return;
          if (!current(peer)) { stopPeer(peer); continue; }
          if (peer.pending || peer.catalog.busy) continue;
          let target: Target | undefined;
          // Close intent takes priority; queued additions are never serialized.
          for (const source of sources.values()) {
            const next = source.targets.find(t => t.peer === peer && t.view.closure === 'queued' && t.view.source);
            if (next) { target = next; break; }
          }
          if (!target) for (const source of sources.values()) {
            if (source.closing || !source.file) continue;
            const next = source.targets.find(t => t.peer === peer && t.view.notification === 'queued');
            if (next) { target = next; break; }
          }
          if (!target) continue;
          const operation = target.view.closure === 'queued' ? 'close' : 'add';
          const pending = { target, operation } as const; peer.pending = pending;
          if (operation === 'add') target.view.notification = 'pending'; else target.view.closure = 'pending';
          try {
            if (operation === 'add') {
              const file = target.source.file!;
              const identity = peer.catalog.publish({ sourceId: target.source.sourceId, name: file.name, sizeBytes: file.size, mediaType: file.type });
              if (identity && peer.live) target.view.source ??= identity;
              else if (peer.pending === pending) { peer.pending = null; target.view.notification = 'queued'; }
            } else if (!peer.catalog.close(target.view.source!) && peer.pending === pending) {
              peer.pending = null; target.view.closure = 'queued';
            }
          } catch (error) {
            target.view.errorName = nameOf(error); stopPeer(peer);
          }
          publish(target.source); collect(target.source);
        }
      } while (repump && !disposed && !cleanupFailure);
    } finally { pumping = false; }
  }
  function submit(entries: readonly FileSource[], memberIds: readonly string[]) {
    const ids = [...new Set(memberIds)];
    if (ids.length > 5) throw new RangeError('Too many file targets');
    const admitted: string[] = [], retained: { sourceId: string; reason: 'unavailable' | 'duplicate' | 'metadata'; errorName?: string }[] = [];
    const batch: Source[] = [];
    // Reserve ALL valid sources before fetching peers or invoking callbacks.
    for (const { sourceId, file } of entries) {
      if (sources.has(sourceId)) { retained.push({ sourceId, reason: 'duplicate' }); continue; }
      if (disposed || cleanupFailure || !ids.length) { retained.push({ sourceId, reason: 'unavailable' }); continue; }
      try {
        encodeFileControl({ version: 5, type: 'file-source-add', sourceId, name: file.name, sizeBytes: file.size, mediaType: file.type,
          sourceGeneration: validationGeneration, sourceSequence: Number.MAX_SAFE_INTEGER, catalogSequence: Number.MAX_SAFE_INTEGER });
      } catch (error) { retained.push({ sourceId, reason: 'metadata', errorName: nameOf(error) }); continue; }
      const source: Source = { sourceId, file, closing: false, targets: [] };
      source.targets = ids.map(memberId => ({ source, peer: null, view: { memberId, retrying: false, notification: 'queued', closure: 'none',
        content: 'idle', writtenBytes: 0, cleanup: 'none' } }));
      sources.set(sourceId, source); batch.push(source); admitted.push(sourceId);
    }
    for (const id of ids) {
      let peer: Peer | null = null, errorName: string | undefined;
      try { if (!disposed && batch.length) peer = binding(id); } catch (error) { errorName = nameOf(error); }
      for (const source of batch) for (const target of source.targets) if (target.view.memberId === id) {
        target.peer = peer;
        if (!peer) { target.view.notification = 'unavailable'; target.view.closure = 'unavailable'; target.view.errorName = errorName; }
      }
    }
    for (const source of batch) publish(source);
    pump(); return { admitted, retained };
  }
  function requested(memberId: string, request: Readonly<FileContentRequest>): 'offered' | 'unavailable' | 'busy' {
    const peer = peers.get(memberId), source = sources.get(request.sourceId);
    const target = source?.targets.find(t => t.peer === peer && t.view.memberId === memberId);
    const reject = (reason: 'unavailable' | 'busy') => { peer?.content.reject(request, reason); return reason; };
    if (disposed || !peer || !current(peer) || !source?.file || source.closing || !target?.view.source
      || request.requestGeneration !== peer.remote || !sameFileCatalogIdentity(target.view.source, request)
      || !sameFileCatalogMetadata(target.view.source, request) || target.view.closure !== 'none') return reject('unavailable');
    if (cleanupFailure || Array.from(active).some(a => a.target.view.memberId === memberId)) return reject('busy');
    const attempt: Attempt = { target, request, starting: true, cleanup: null };
    target.view.content = 'idle'; target.view.transferId = undefined; target.view.writtenBytes = 0; target.view.cleanup = 'none';
    delete target.view.errorName; delete target.view.errorStage;
    active.add(attempt);
    try {
      const id = peer.content.offer(source.file, request);
      target.view.transferId ??= id;
      if (target.view.content === 'idle') target.view.content = 'offered';
      return 'offered';
    } catch (error) {
      if (!attempt.cleanup) { target.view.content = 'failed'; target.view.errorName = nameOf(error); }
      return reject('busy');
    } finally {
      attempt.starting = false;
      if (attempt.cleanup || terminal(target.view.content)) capture(attempt);
      publish(source);
    }
  }
  function transfer(event: FileTransfer): boolean {
    if (event.direction !== 'send' || !event.catalogRequest) return false;
    const attempt = Array.from(active).find(a => a.target.view.memberId === event.memberId && sameFileContentRequest(a.request, event.catalogRequest!));
    if (!attempt) return false;
    const view = attempt.target.view;
    if (!view.transferId) {
      if (!attempt.starting || (event.state !== 'offered' && event.state !== 'failed' && event.state !== 'cancelled')) return false;
      view.transferId = event.transferId;
    }
    if (view.transferId !== event.transferId) return false;
    if (!attempt.cleanup) view.content = event.state;
    view.writtenBytes = event.writtenBytes;
    if (event.errorName) view.errorName = event.errorName;
    if (event.errorStage) view.errorStage = event.errorStage;
    if (event.channelReason) view.channelReason = event.channelReason;
    if (attempt.cleanup || terminal(event.state)) capture(attempt);
    publish(attempt.target.source); return true;
  }
  function requestReleased(memberId: string, request: Readonly<FileContentRequest>): boolean {
    // offer() releases the waiting request BEFORE publishing its transfer ID.
    // There is no waiting queue here to restart; cancellation arrives as a
    // transfer event and is matched to the complete request above.
    return Array.from(active).some(a => a.target.view.memberId === memberId && sameFileContentRequest(a.request, request));
  }
  function cancel(sourceId: string, memberId: string): Promise<void> {
    const attempt = Array.from(active).find(a => a.target.source.sourceId === sourceId && a.target.view.memberId === memberId);
    if (attempt) return cancelAttempt(attempt); // Selected content keeps its catalog for another selection.
    const source = sources.get(sourceId), target = source?.targets.find(t => t.view.memberId === memberId);
    if (!disposed && source && target && (target.view.content === 'idle' || target.view.retrying) && revokeNotification(target)) {
      publish(source); collect(source); pump();
    }
    return Promise.resolve(); // Directory close ACK is a separate observable responsibility.
  }
  function revokeNotification(target: Target): boolean {
    const view = target.view, peer = target.peer, retrying = view.retrying;
    // Seal the intent before cancelPending can synchronously publish and reenter.
    view.retrying = false;
    if (!peer?.live || view.closure === 'unavailable') {
      const changed = retrying || view.closure !== 'unavailable'; view.closure = 'unavailable'; return changed;
    }
    if (view.closure !== 'none') return retrying;
    view.closure = 'queued';
    if (peer.pending?.target === target && peer.pending.operation === 'add') peer.catalog.cancelPending();
    else if (!view.source) { view.notification = 'cancelled'; view.closure = 'cancelled'; }
    return true;
  }
  function queueRetry(target: Target): void {
    // The previous identity has either been closed and ACKed or belongs to a
    // revoked native owner. Keep the original target, not its obsolete facts.
    const view = target.view;
    view.source = undefined; view.notification = 'queued'; view.closure = 'none';
    view.content = 'idle'; view.transferId = undefined; view.writtenBytes = 0; view.cleanup = 'none';
    delete view.errorName; delete view.errorStage; delete view.channelReason;
  }
  function retry(sourceId: string, memberId: string): boolean {
    const source = sources.get(sourceId), target = source?.targets.find(t => t.view.memberId === memberId);
    if (disposed || cleanupFailure || !source?.file || source.closing || !target) return false;
    const view = target.view, oldPeer = target.peer;
    if (view.retrying || view.content === 'delivered' || view.cleanup === 'pending' || view.cleanup === 'failed'
      || Array.from(active).some(a => a.target === target)) return false;
    const unavailable = !oldPeer || !current(oldPeer) || view.closure === 'unavailable';
    if (!unavailable && view.closure === 'none' && view.notification !== 'cancelled' && view.notification !== 'unavailable'
      && !(terminal(view.content) && view.cleanup === 'complete')) return false;
    // binding() can revoke an old peer and synchronously reenter the owner.
    // Reserve this action and detach it before that revocation publishes.
    view.retrying = true; target.peer = null;
    let peer: Peer;
    try { peer = binding(memberId); }
    catch (error) {
      view.retrying = false; view.notification = 'unavailable'; view.closure = 'unavailable';
      view.errorName = nameOf(error); publish(source); collect(source); return false;
    }
    if (disposed || cleanupFailure || source.closing || sources.get(sourceId) !== source
      || !view.retrying || target.peer !== null) { collect(source); return false; }
    target.peer = peer;
    if (peer === oldPeer && view.source && view.closure !== 'acknowledged') {
      // Keep an already pending/sent close. Its ACK, not a second close, resumes the retry.
      if (view.closure === 'none') view.closure = 'queued';
    }
    else queueRetry(target);
    publish(source); pump(); return true;
  }
  function close(sourceId: string): Promise<void> {
    const source = sources.get(sourceId);
    if (!source) return cleanupFailure ?? Promise.resolve();
    source.file = null; source.closing = true;
    for (const target of source.targets) revokeNotification(target);
    const promises = Array.from(active).filter(a => a.target.source === source).map(cancelAttempt);
    publish(source); collect(source); pump();
    // Resolves content cleanup only. Closure ACK is separately observable.
    return waitCleanups([...promises, ...(cleanupFailure ? [cleanupFailure] : [])]);
  }
  function removeMember(memberId: string, reason?: FileTransfer['channelReason']): Promise<void> {
    const bindings = new Set(Array.from(sources.values()).flatMap(s => s.targets.filter(t => t.view.memberId === memberId && t.peer).map(t => t.peer!)));
    return waitCleanups(Array.from(bindings).flatMap(peer => stopPeer(peer, reason)));
  }
  function stopped(memberId: string, reason?: FileTransfer['channelReason']): void {
    // RTC stopped has no generation. A delayed old stop must not revoke a new
    // binding which is still ready with the exact captured generations.
    const bindings = new Set(Array.from(sources.values()).flatMap(s => s.targets.filter(t => t.view.memberId === memberId && t.peer).map(t => t.peer!)));
    for (const peer of bindings) if (!current(peer)) stopPeer(peer, reason);
  }
  function dispose(): Promise<void> {
    if (disposal) return disposal;
    let resolve!: () => void, reject!: (error: unknown) => void;
    disposal = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    void disposal.catch(() => { /* Caller and cleanupError retain failure. */ });
    disposed = true;
    for (const source of sources.values()) { source.file = null; source.closing = true; }
    for (const peer of peers.values()) { peer.live = false; peer.catalog.cancelPending(); peer.pending = null; }
    peers.clear(); sources.clear();
    const promises = Array.from(active, cancelAttempt);
    void waitCleanups([...promises, ...(cleanupFailure ? [cleanupFailure] : [])]).then(resolve, reject);
    return disposal;
  }
  return { submit, catalogChanged, requested, requestReleased, transfer, cancel, retry, close, removeMember, stopped, dispose,
    get: (sourceId: string) => { const source = sources.get(sourceId); return source && snapshot(source); },
    get size() { return sources.size; }, get activeCount() { return active.size; } };
}
