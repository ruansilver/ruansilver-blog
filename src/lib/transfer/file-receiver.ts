import type { FileCatalogCallbacks } from './file-catalog';
import type { FileContentRequestChange } from './file-content';
import { fileDownloadErrorStage, openFileDownload } from './file-download';
import { sameFileCatalogIdentity, sameFileCatalogMetadata, sameFileContentRequest,
  type FileCatalogSource, type FileContentRequest } from './file-protocol';
import type { createFileSession, FileSinkFactory, FileTransfer } from './file-session';
import type { FileSink } from './file-sink';

type Session = ReturnType<typeof createFileSession>;
type Files = {
  catalog: (memberId: string) => Session['catalog'];
  content: (memberId: string) => Session['content'];
  generations: (memberId: string) => { local: string; remote: string } | null;
  accept: (memberId: string, transferId: string, factory: FileSinkFactory) => Promise<void>;
  cancel: (memberId: string, transferId: string) => Promise<void>;
};
export type FileReceiverSnapshot = {
  memberId: string; source: Readonly<FileCatalogSource>; available: boolean;
  // declined is a local unselected choice; rejected belongs to an actual request/transfer.
  state: 'idle' | 'declined' | 'queued' | 'ready' | 'preparing' | 'requesting' | 'waiting' | FileTransfer['state'];
  // Local selection identity exists before the session allocates a real request.
  intentId?: string; request?: Readonly<FileContentRequest>; transferId?: string; writtenBytes: number;
  cleanup: 'none' | 'pending' | 'complete' | 'failed';
  reason?: 'unavailable' | 'busy' | 'metadata'; errorName?: string;
  failureStage?: 'source-wait' | 'download-prepare'; errorStage?: FileTransfer['errorStage'];
  channelReason?: FileTransfer['channelReason'];
};
export type FileReceiverPrepare = (source: Readonly<FileCatalogSource>, signal: AbortSignal) => Promise<FileSink>;
type Peer = { memberId: string; local: string; remote: string; live: boolean;
  catalog: NonNullable<Session['catalog']>; content: NonNullable<Session['content']> };
type Source = { key: string; peer: Peer; view: FileReceiverSnapshot; failure?: Promise<void> };
type Cleanup = { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void; captured: boolean };
type Attempt = { source: Source; intentId: string; lifetime: AbortController;
  opening: Promise<FileSink> | null; handed: boolean; starting: boolean; cleanup: Cleanup | null };
const terminal = (state: FileReceiverSnapshot['state']) => ['delivered', 'rejected', 'cancelled', 'failed'].includes(state);
const nameOf = (error: unknown) => error instanceof Error ? error.name : 'Error';
const unavailable = () => new DOMException('File source is unavailable', 'InvalidStateError');
export const fileReceiverKey = (memberId: string, source: Readonly<FileCatalogSource>): string =>
  JSON.stringify([memberId, source.sourceGeneration, source.sourceId, source.sourceSequence]);
async function waitCleanups(promises: Promise<void>[]): Promise<void> {
  const results = await Promise.allSettled(promises);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

// Inbound v5 ownership. Directory metadata creates no downloads or timers.
// Local selections wait without resources; the ready head needs a new select
// to start. One active attempt per member owns preparation until the session
// invokes its factory. Remove members/dispose this owner before RTC removal.
export function createFileReceiver(files: Files, callbacks: {
  changed: (source: FileReceiverSnapshot) => void;
  cleanupError: (error: { memberId: string; source: Readonly<FileCatalogSource>; intentId: string; transferId?: string; name: string }) => void;
}) {
  const sources = new Map<string, Source>(), peers = new Map<string, Peer>(), active = new Set<Attempt>();
  // Insertion order is selection order, independent of catalog arrival order.
  // No preparation closure, timer or Promise is retained for a waiting source.
  const waiting = new Set<Source>();
  let disposed = false, cleanupFailure: Promise<void> | null = null, disposal: Promise<void> | null = null;
  const snapshot = (source: Source): FileReceiverSnapshot => ({ ...source.view });
  function publish(source: Source): void {
    if (!disposed && sources.get(source.key) === source) callbacks.changed(snapshot(source));
  }
  function current(peer: Peer): boolean {
    const g = files.generations(peer.memberId);
    return peer.live && Boolean(g && g.local === peer.local && g.remote === peer.remote);
  }
  function collect(source: Source): void {
    if (!source.view.available && !waiting.has(source) && source.view.cleanup !== 'failed' && !Array.from(active).some(a => a.source === source)) {
      if (sources.get(source.key) === source) sources.delete(source.key);
    }
    if (!Array.from(sources.values()).some(s => s.peer === source.peer) && peers.get(source.peer.memberId) === source.peer)
      peers.delete(source.peer.memberId);
  }
  const busy = (memberId: string) => Array.from(active).some(a => a.source.view.memberId === memberId);
  const head = (memberId: string) => Array.from(waiting).find(s => s.view.memberId === memberId);
  function cancelWaiting(source: Source): boolean {
    if (!waiting.delete(source)) return false;
    source.view.state = 'cancelled'; return true;
  }
  function ready(memberId: string): void {
    if (disposed || cleanupFailure || busy(memberId)) return;
    const source = head(memberId);
    if (!source) return;
    if (!current(source.peer)) { revoke([source.peer]); return; }
    if (source.view.state !== 'ready') { source.view.state = 'ready'; publish(source); }
  }
  function cleanup(attempt: Attempt): Promise<void> {
    const view = attempt.source.view;
    if (!attempt.cleanup) {
      let resolve!: () => void, reject!: (error: unknown) => void;
      const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
      attempt.cleanup = { promise, resolve, reject, captured: false }; view.cleanup = 'pending';
      void promise.then(() => settled(attempt), error => {
        cleanupFailure ??= promise; // Seal admission before invoking consumers.
        attempt.source.failure = promise;
        view.cleanup = 'failed';
        // Keep the original transfer/preparation error paired with its stage.
        // The cleanup callback and rejected barrier report this separate error.
        view.errorName ??= nameOf(error);
        callbacks.cleanupError({ memberId: view.memberId, source: view.source, intentId: attempt.intentId,
          transferId: view.transferId, name: nameOf(error) });
        settled(attempt);
      });
    }
    const operation = attempt.cleanup;
    if (!operation.captured && (view.request || view.transferId || !attempt.starting)) {
      operation.captured = true;
      // Capture the actual old owner immediately. In requestChanged(offered),
      // incoming exists but transferId has not yet been published.
      let cancellation: Promise<void>;
      try { cancellation = view.transferId ? files.cancel(view.memberId, view.transferId)
        : view.request ? attempt.source.peer.content.cancel(view.request) : Promise.resolve(); }
      catch (error) { cancellation = Promise.reject(error); }
      const opening = attempt.handed ? null : attempt.opening;
      void waitCleanups([cancellation, (async () => {
        if (!opening) return;
        let sink: FileSink;
        try { sink = await opening; }
        catch (error) { if (error instanceof AggregateError) throw error; return; }
        await sink.abort();
      })()]).then(operation.resolve, operation.reject);
    }
    attempt.lifetime.abort();
    return operation.promise;
  }
  function settled(attempt: Attempt): void {
    if (attempt.source.view.cleanup !== 'failed') attempt.source.view.cleanup = 'complete';
    attempt.opening = null; active.delete(attempt);
    publish(attempt.source); collect(attempt.source);
    ready(attempt.source.view.memberId);
  }
  function cancelAttempt(attempt: Attempt): Promise<void> {
    if (!terminal(attempt.source.view.state)) attempt.source.view.state = 'cancelled';
    const operation = cleanup(attempt); publish(attempt.source); return operation;
  }
  function revoke(owners: Iterable<Peer>, reason?: FileTransfer['channelReason']): Promise<void>[] {
    const revoked = new Set(owners);
    for (const peer of revoked) {
      peer.live = false;
      if (peers.get(peer.memberId) === peer) peers.delete(peer.memberId);
    }
    const records = Array.from(sources.values()).filter(s => revoked.has(s.peer));
    // Revoke ALL matching selections before any cancellation/publish reentry.
    for (const source of records) {
      source.view.available = false; cancelWaiting(source);
      if (reason) source.view.channelReason = reason;
    }
    const promises = Array.from(active).filter(a => revoked.has(a.source.peer)).map(cancelAttempt);
    for (const source of records) { publish(source); collect(source); }
    for (const peer of revoked) ready(peer.memberId);
    return promises;
  }
  function binding(memberId: string): Peer {
    const old = peers.get(memberId);
    if (old && current(old)) return old;
    if (old) revoke([old]);
    if (disposed || cleanupFailure) throw unavailable();
    const inner = peers.get(memberId);
    if (inner && current(inner)) return inner;
    const g = files.generations(memberId), catalog = files.catalog(memberId), content = files.content(memberId);
    if (!g || !catalog || !content) throw unavailable();
    const peer = { memberId, ...g, catalog, content, live: true }; peers.set(memberId, peer); return peer;
  }
  function received(memberId: string, event: Parameters<FileCatalogCallbacks['received']>[0]): boolean {
    if (disposed) return false;
    const key = fileReceiverKey(memberId, event.source);
    if (event.operation === 'close') {
      const existing = sources.get(key);
      if (!existing || !sameFileCatalogMetadata(existing.view.source, event.source)) return false;
      existing.view.available = false; cancelWaiting(existing);
      for (const attempt of active) if (attempt.source === existing) void cancelAttempt(attempt);
      publish(existing); collect(existing); ready(memberId); return true;
    }
    let peer: Peer;
    try { peer = binding(memberId); } catch { return false; }
    const registered = peer.catalog.remoteSources.find(s => sameFileCatalogIdentity(s, event.source));
    if (!registered || event.source.sourceGeneration !== peer.remote || !sameFileCatalogMetadata(registered, event.source)) return false;
    // Revoking the old binding can publish callbacks that already register and
    // select this replacement. Re-read after binding instead of replacing it.
    const existing = sources.get(key);
    if (existing) return existing.peer === peer && sameFileCatalogMetadata(existing.view.source, event.source);
    const source: Source = { key, peer, view: { memberId, source: Object.freeze({ ...event.source }), available: true,
      state: 'idle', writtenBytes: 0, cleanup: 'none' } };
    sources.set(key, source); publish(source); return true;
  }
  function fail(attempt: Attempt, error: unknown, details: Partial<Pick<FileReceiverSnapshot, 'reason' | 'failureStage' | 'errorStage'>> = {}): void {
    // An accept result can arrive after cleanup and a new selection has
    // replaced this source's view. Only a still-owned attempt may change it.
    if (!active.has(attempt) || terminal(attempt.source.view.state)) return;
    Object.assign(attempt.source.view, { state: 'failed', errorName: nameOf(error) }, details);
    void cleanup(attempt); publish(attempt.source);
  }
  function decline(memberId: string, identity: Readonly<FileCatalogSource>): boolean {
    const source = sources.get(fileReceiverKey(memberId, identity));
    if (disposed || !source?.view.available || !current(source.peer)
      || !sameFileCatalogMetadata(source.view.source, identity)) return false;
    if (source.view.state === 'declined') return true;
    if (source.view.state !== 'idle') return false;
    // Keep the directory selectable. No content admission, preparation or wire
    // receipt occurs, and other attempts retain their pending/failed cleanup.
    source.view.state = 'declined'; publish(source); return true;
  }
  function select(memberId: string, identity: Readonly<FileCatalogSource>,
    prepare: FileReceiverPrepare = (source, signal) => openFileDownload(source.name, source.sizeBytes, signal)): FileReceiverSnapshot {
    const source = sources.get(fileReceiverKey(memberId, identity));
    if (disposed || cleanupFailure || !source?.view.available || !current(source.peer) || !source.peer.content.canStart()
      || !sameFileCatalogMetadata(source.view.source, identity)) throw unavailable();
    if (waiting.has(source)) {
      if (source.view.state === 'queued') return snapshot(source);
      if (busy(memberId) || head(memberId) !== source) throw unavailable();
      waiting.delete(source); // Keep this intent when the ready user clicks.
    } else {
      if (Array.from(active).some(a => a.source === source)) throw new DOMException('File receiver is busy', 'InvalidStateError');
      source.view = { memberId, source: source.view.source, available: true, state: 'queued',
        intentId: crypto.randomUUID(), writtenBytes: 0, cleanup: 'none' };
      if (busy(memberId) || head(memberId)) {
        waiting.add(source); publish(source); return snapshot(source);
      }
    }
    source.view.state = 'preparing';
    const attempt: Attempt = { source, intentId: source.view.intentId!, lifetime: new AbortController(),
      opening: null, handed: false, starting: false, cleanup: null };
    active.add(attempt); publish(source);
    if (!current(source.peer)) revoke([source.peer]);
    if (attempt.cleanup || disposed) return snapshot(source);
    if (!source.peer.content.canStart()) {
      fail(attempt, new DOMException('File cleanup capacity is in use', 'FileBudgetError'), { errorStage: 'receive-accept' });
      return snapshot(source);
    }
    let resolve!: (sink: FileSink) => void, reject!: (error: unknown) => void;
    attempt.opening = new Promise<FileSink>((yes, no) => { resolve = yes; reject = no; });
    void attempt.opening.catch(error => {
      // After handoff the session reports the same preparation error and owns
      // cleanup. Before handoff this owner must surface its precise stage.
      if (!attempt.handed) fail(attempt, error, { failureStage: 'download-prepare', errorStage: fileDownloadErrorStage(error) ?? 'receive-prepare' });
    });
    try { Promise.resolve(prepare(source.view.source, attempt.lifetime.signal)).then(resolve, reject); }
    catch (error) { reject(error); }
    if (!current(source.peer)) revoke([source.peer]);
    if (attempt.cleanup || disposed) return snapshot(source);
    source.view.state = 'requesting'; attempt.starting = true;
    try {
      const request = source.peer.content.request(source.view.source);
      if (request) source.view.request ??= request;
      else if (!attempt.cleanup) { source.view.state = 'rejected'; source.view.reason = 'busy'; void cleanup(attempt); }
    } catch (error) { fail(attempt, error); }
    finally { attempt.starting = false; if (attempt.cleanup) cleanup(attempt); }
    publish(source); return snapshot(source);
  }
  function requestChanged(memberId: string, event: FileContentRequestChange): boolean {
    const attempt = Array.from(active).find(a => a.source.view.memberId === memberId
      && a.source.peer.local === event.request.requestGeneration && a.source.peer.remote === event.request.sourceGeneration
      && sameFileCatalogIdentity(a.source.view.source, event.request) && sameFileCatalogMetadata(a.source.view.source, event.request));
    if (!attempt) return false;
    const view = attempt.source.view;
    if (!view.request) {
      if (!attempt.starting) return false;
      view.request = event.request;
    }
    if (!sameFileContentRequest(view.request, event.request)) return false;
    if (attempt.cleanup || terminal(view.state)) return true;
    if (event.state === 'sent') view.state = 'waiting';
    else if (event.state === 'offered') view.state = 'offered';
    else {
      view.state = event.state === 'timed-out' ? 'failed' : event.state;
      if (event.reason) view.reason = event.reason;
      if (event.state === 'timed-out') { view.errorName = 'TimeoutError'; view.failureStage = 'source-wait'; }
      void cleanup(attempt);
    }
    publish(attempt.source); return true;
  }
  function accept(attempt: Attempt): void {
    const view = attempt.source.view;
    if (attempt.cleanup || !view.transferId || attempt.handed || !attempt.opening || view.state !== 'offered') return;
    view.state = 'opening';
    let operation: Promise<void>;
    try { operation = files.accept(view.memberId, view.transferId, (_offer, signal) => {
      if (attempt.handed || attempt.cleanup || attempt.lifetime.signal.aborted) return Promise.reject(unavailable());
      attempt.handed = true;
      signal.addEventListener('abort', () => attempt.lifetime.abort(), { once: true });
      if (signal.aborted) attempt.lifetime.abort();
      return attempt.opening!;
    }); } catch (error) { operation = Promise.reject(error); }
    // Admission can reject before the session takes the prepared sink (for
    // example its payload reservation cannot grow). Retain that local stage.
    void operation.catch(error => fail(attempt, error, { errorStage: 'receive-accept' }));
    // The session invoked its factory synchronously, so callbacks now see the
    // real sink owner even when accept itself publishes opening synchronously.
    if (view.state === 'opening') publish(attempt.source);
  }
  function transfer(event: FileTransfer): boolean {
    if (event.direction !== 'receive' || !event.catalogRequest) return false;
    const attempt = Array.from(active).find(a => a.source.view.memberId === event.memberId
      && a.source.view.request && sameFileContentRequest(a.source.view.request, event.catalogRequest!));
    if (!attempt) return false;
    const view = attempt.source.view;
    if (!view.transferId) {
      if (event.state !== 'offered' && event.state !== 'failed' && event.state !== 'cancelled') return false;
      view.transferId = event.transferId;
    }
    if (view.transferId !== event.transferId) return false;
    if (!attempt.cleanup) view.state = event.state;
    view.writtenBytes = event.writtenBytes;
    if (event.errorName) view.errorName = event.errorName;
    if (event.errorStage) {
      view.errorStage = event.errorStage;
      if (event.errorStage.startsWith('download-') || event.errorStage === 'receive-prepare') view.failureStage = 'download-prepare';
    }
    if (event.channelReason) view.channelReason = event.channelReason;
    if (terminal(event.state)) void cleanup(attempt);
    publish(attempt.source);
    if (!attempt.cleanup) accept(attempt);
    return true;
  }
  function cancel(memberId: string, intentId: string): Promise<void> {
    const source = Array.from(waiting).find(s => s.view.memberId === memberId && s.view.intentId === intentId);
    if (source) {
      cancelWaiting(source); publish(source); collect(source); ready(memberId);
      return Promise.resolve();
    }
    const attempt = Array.from(active).find(a => a.source.view.memberId === memberId && a.intentId === intentId);
    return attempt ? cancelAttempt(attempt) : cleanupFailure ?? Promise.resolve();
  }
  function close(memberId: string, identity: Readonly<FileCatalogSource>): Promise<void> {
    const source = sources.get(fileReceiverKey(memberId, identity));
    if (!source || !sameFileCatalogMetadata(source.view.source, identity)) return Promise.resolve();
    const attempt = Array.from(active).find(a => a.source === source);
    if (!source.view.available) return attempt ? cleanup(attempt) : source.failure ?? Promise.resolve();
    // Revoke both selection and catalog registration before cancellation can
    // synchronously reenter. Use the captured peer, never a replacement owner.
    source.view.available = false; cancelWaiting(source);
    source.peer.catalog.forgetRemote(source.view.source);
    const operation = attempt ? cancelAttempt(attempt) : source.failure ?? Promise.resolve();
    publish(source); collect(source); ready(memberId);
    return operation;
  }
  function removeMember(memberId: string, reason?: FileTransfer['channelReason']): Promise<void> {
    const owners = new Set(Array.from(sources.values()).filter(s => s.view.memberId === memberId).map(s => s.peer));
    return waitCleanups([...revoke(owners, reason), ...(cleanupFailure ? [cleanupFailure] : [])]);
  }
  function stopped(memberId: string, reason?: FileTransfer['channelReason']): void {
    const owners = new Set(Array.from(sources.values()).filter(s => s.view.memberId === memberId).map(s => s.peer));
    revoke(Array.from(owners).filter(peer => !current(peer)), reason);
  }
  function dispose(): Promise<void> {
    if (disposal) return disposal;
    let resolve!: () => void, reject!: (error: unknown) => void;
    disposal = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    void disposal.catch(() => { /* Caller and cleanupError retain failure. */ });
    disposed = true;
    for (const source of sources.values()) { source.view.available = false; source.peer.live = false; cancelWaiting(source); }
    peers.clear();
    const promises = Array.from(active, cancelAttempt);
    for (const source of sources.values()) collect(source);
    void waitCleanups([...promises, ...(cleanupFailure ? [cleanupFailure] : [])]).then(resolve, reject);
    return disposal;
  }
  return { received, decline, select, requestChanged, transfer, cancel, close, removeMember, stopped, dispose,
    get: (memberId: string, identity: Readonly<FileCatalogSource>) => { const s = sources.get(fileReceiverKey(memberId, identity));
      return s && sameFileCatalogMetadata(s.view.source, identity) ? snapshot(s) : undefined; },
    records: () => Array.from(sources.values(), snapshot),
    get size() { return sources.size; }, get activeCount() { return active.size; } };
}
