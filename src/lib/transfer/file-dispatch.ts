import type { FileSource } from './file-draft';
import type { FileTransfer, FileTransferState } from './file-session';
import { FILE_SOURCE_SLOTS_MAX, type FileSourceIdentity } from './file-protocol';

export const FILE_DISPATCH_SOURCES_MAX = FILE_SOURCE_SLOTS_MAX;
export const FILE_DISPATCH_PEERS_MAX = 5;
export type FileDispatchTarget = {
  memberId: string; transferId?: string; state: FileTransferState | 'queued' | 'unavailable';
  writtenBytes: number; cleanup: 'none' | 'pending' | 'complete' | 'failed'; errorName?: string; errorStage?: FileTransfer['errorStage'];
  channelReason?: FileTransfer['channelReason'];
};
export type FileDispatchSnapshot = {
  sourceId: string; submitted: boolean; hasSource: boolean; targets: FileDispatchTarget[];
};
type Files = { offer(memberId: string, file: File, identity?: FileSourceIdentity): string; cancel(memberId: string, transferId: string): Promise<void> };
type Cleanup = { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void; captured: boolean };
type Source = { sourceId: string; sourceSlot: number; sourceRevision: number; file: File | null; submitted: boolean; attempts: Attempt[] };
type RequestIdentity = Pick<FileSourceIdentity, 'requestId' | 'requestSequence' | 'requestGeneration'>;
type Attempt = { source: Source; target: FileDispatchTarget; starting: boolean; cleanup: Cleanup | null; identity?: RequestIdentity };
const terminal = (state: FileDispatchTarget['state']) => ['delivered', 'rejected', 'cancelled', 'failed', 'unavailable'].includes(state);
const errorName = (error: unknown) => error instanceof Error ? error.name : 'Error';
async function waitForCleanups(promises: (Promise<void> | null)[]): Promise<void> {
  const results = await Promise.allSettled(promises);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

// Outbound ownership only. The caller supplies authoritative target snapshots,
// forwards RTC send events synchronously, and removes peers before RTC does.
// No reads, timers, Promise tail, automatic retry, or replay to new members.
export function createFileDispatch(files: Files, callbacks: {
  changed: (source: FileDispatchSnapshot) => void;
  cleanupError: (error: { sourceId: string; memberId: string; transferId?: string; name: string }) => void;
}) {
  const sources = new Map<string, Source>();
  // A File owns its slot until close. Versions survive reuse, independently of
  // offer delivery, receiver capacity, and the order in which peers retry.
  const sourceRevisions = Array<number>(FILE_DISPATCH_SOURCES_MAX).fill(0);
  const active = new Map<string, Attempt>();
  let disposed = false;
  let pumping = false;
  let cleanupFailure: Promise<void> | null = null;
  let disposal: Promise<void> | null = null;
  const live = (source: Source) => !disposed && sources.get(source.sourceId) === source;
  const snapshot = (source: Source): FileDispatchSnapshot => ({ sourceId: source.sourceId, submitted: source.submitted,
    hasSource: source.file !== null, targets: source.attempts.map(({ target }) => ({ ...target })) });
  function publish(source: Source): void { if (live(source)) callbacks.changed(snapshot(source)); }
  function releaseUnsubmitted(source: Source): void {
    if (!source.submitted && !source.attempts.some((a) => a.target.state === 'queued' || active.get(a.target.memberId) === a)) {
      source.file = null;
      publish(source); // The caller still owns its draft; no offer succeeded.
      if (sources.get(source.sourceId) === source) sources.delete(source.sourceId);
    }
  }
  function capture(attempt: Attempt): Promise<void> {
    if (!attempt.cleanup) {
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
      attempt.cleanup = { promise, resolve, reject, captured: false };
      attempt.target.cleanup = 'pending';
      void promise.then(() => settled(attempt), (error) => {
        cleanupFailure ??= promise; // Seal admission before notifying reentrant consumers.
        attempt.target.cleanup = 'failed';
        attempt.target.errorName = errorName(error);
        callbacks.cleanupError({ sourceId: attempt.source.sourceId, memberId: attempt.target.memberId,
          transferId: attempt.target.transferId, name: errorName(error) });
        settled(attempt);
      });
    }
    const cleanup = attempt.cleanup;
    if (!cleanup.captured && (attempt.target.transferId || !attempt.starting)) {
      cleanup.captured = true;
      // Capture now, while this peer still exists. A later root cancel after
      // peer deletion can return a resolved Promise unrelated to this owner.
      try {
        const promise = attempt.target.transferId ? files.cancel(attempt.target.memberId, attempt.target.transferId) : Promise.resolve();
        void promise.then(cleanup.resolve, cleanup.reject);
      } catch (error) { cleanup.reject(error); }
    }
    return cleanup.promise;
  }
  function settled(attempt: Attempt): void {
    if (attempt.target.cleanup !== 'failed') attempt.target.cleanup = 'complete';
    if (active.get(attempt.target.memberId) === attempt) active.delete(attempt.target.memberId);
    publish(attempt.source);
    releaseUnsubmitted(attempt.source);
    pump();
  }
  function transfer(event: FileTransfer): boolean {
    if (disposed || event.direction !== 'send') return false;
    const attempt = active.get(event.memberId);
    if (!attempt) return false;
    const target = attempt.target;
    if (!target.transferId) {
      if (!attempt.starting || (event.state !== 'offered' && event.state !== 'failed')) return false;
      target.transferId = event.transferId;
    }
    if (target.transferId !== event.transferId) return false;
    // Cancellation is already terminal locally; late work cannot restart it.
    if (!attempt.cleanup) target.state = event.state;
    target.writtenBytes = event.writtenBytes;
    if (event.errorName) target.errorName = event.errorName;
    if (event.errorStage) target.errorStage = event.errorStage;
    if (event.channelReason) target.channelReason = event.channelReason;
    if (event.state === 'offered') attempt.source.submitted = true;
    if (terminal(event.state)) capture(attempt);
    else if (attempt.cleanup) capture(attempt); // close/dispose reentered before the first ID.
    publish(attempt.source);
    return true;
  }
  function start(attempt: Attempt): void {
    const source = attempt.source;
    const file = source.file!;
    attempt.starting = true;
    active.set(attempt.target.memberId, attempt); // Before offer's synchronous callbacks.
    try {
      const id = files.offer(attempt.target.memberId, file, {
        sourceId: source.sourceId, sourceSlot: source.sourceSlot, sourceRevision: source.sourceRevision,
        ...(attempt.identity ?? { requestId: null, requestSequence: null, requestGeneration: null }),
      });
      attempt.target.transferId ??= id;
      source.submitted = true;
      if (attempt.target.state === 'queued') attempt.target.state = 'offered';
    } catch (error) {
      if (!attempt.cleanup) {
        attempt.target.state = 'unavailable';
        attempt.target.errorName = errorName(error);
      }
    } finally {
      attempt.starting = false;
      if (attempt.cleanup || terminal(attempt.target.state)) capture(attempt);
      publish(source);
    }
  }
  function pump(): void {
    if (pumping || disposed || cleanupFailure) return;
    pumping = true;
    try {
      for (const source of sources.values()) {
        for (const attempt of source.attempts) {
          if (disposed || cleanupFailure) return;
          if (!live(source) || !source.file) break;
          if (active.size < FILE_DISPATCH_PEERS_MAX && !active.has(attempt.target.memberId) && attempt.target.state === 'queued') start(attempt);
        }
      }
    } finally { pumping = false; }
  }
  function submit(entries: readonly FileSource[], memberIds: readonly string[]) {
    const ids = [...new Set(memberIds)];
    if (ids.length > FILE_DISPATCH_PEERS_MAX) throw new RangeError('Too many file targets');
    const admitted: string[] = [], retained: string[] = [];
    // Reserve the entire accepted batch before callbacks can submit again.
    for (const { sourceId, file } of entries) {
      if (disposed || cleanupFailure || !ids.length || sources.has(sourceId) || sources.size >= FILE_DISPATCH_SOURCES_MAX
        || Array.from(active.values()).some((a) => a.source.sourceId === sourceId)) {
        retained.push(sourceId); continue;
      }
      const sourceSlot = sourceRevisions.findIndex((revision, slot) => revision < Number.MAX_SAFE_INTEGER
        && !Array.from(sources.values()).some((source) => source.sourceSlot === slot));
      if (sourceSlot < 0) { retained.push(sourceId); continue; }
      const source: Source = { sourceId, sourceSlot, sourceRevision: ++sourceRevisions[sourceSlot], file, submitted: false, attempts: [] };
      source.attempts = ids.map((memberId) => ({ source, starting: false, cleanup: null,
        target: { memberId, state: 'queued', writtenBytes: 0, cleanup: 'none' } }));
      sources.set(sourceId, source); admitted.push(sourceId);
    }
    pump();
    return { admitted, retained };
  }
  function cancelAttempt(attempt: Attempt): Promise<void> {
    if (active.get(attempt.target.memberId) === attempt) {
      if (!terminal(attempt.target.state)) attempt.target.state = 'cancelled';
      const promise = capture(attempt);
      publish(attempt.source);
      return promise;
    }
    if (attempt.target.state === 'queued') attempt.target.state = 'cancelled';
    publish(attempt.source);
    releaseUnsubmitted(attempt.source);
    return attempt.cleanup?.promise ?? Promise.resolve();
  }
  function cancel(sourceId: string, memberId: string): Promise<void> {
    const running = active.get(memberId);
    const attempt = running?.source.sourceId === sourceId ? running
      : sources.get(sourceId)?.attempts.find((a) => a.target.memberId === memberId);
    return attempt ? cancelAttempt(attempt) : Promise.resolve();
  }
  function retry(sourceId: string, memberId: string): boolean {
    const source = sources.get(sourceId);
    const attempt = source?.attempts.find((a) => a.target.memberId === memberId);
    if (disposed || cleanupFailure || !source?.file || !attempt || active.has(memberId)
      || !terminal(attempt.target.state) || attempt.target.state === 'delivered' || attempt.target.cleanup === 'failed') return false;
    attempt.target = { memberId, state: 'queued', writtenBytes: 0, cleanup: 'none' };
    attempt.cleanup = null;
    attempt.identity = undefined;
    pump();
    return true;
  }
  function request(sourceId: string, memberId: string, identity: RequestIdentity): 'offered' | 'unavailable' | 'busy' {
    const source = sources.get(sourceId);
    const attempt = source?.attempts.find((value) => value.target.memberId === memberId);
    if (disposed || !source?.file || !source.submitted || !attempt) return 'unavailable';
    if (pumping || cleanupFailure || active.has(memberId) || attempt.target.cleanup === 'failed'
      || !terminal(attempt.target.state)) return 'busy';
    attempt.target = { memberId, state: 'queued', writtenBytes: 0, cleanup: 'none' };
    attempt.cleanup = null;
    attempt.identity = { requestId: identity.requestId, requestSequence: identity.requestSequence, requestGeneration: identity.requestGeneration };
    pump();
    return attempt.target.transferId ? 'offered' : 'busy';
  }
  function close(sourceId: string): Promise<void> {
    const source = sources.get(sourceId);
    if (!source) {
      const promise = waitForCleanups(Array.from(active.values()).filter((a) => a.source.sourceId === sourceId).map(cancelAttempt));
      void promise.catch(() => { /* Pending closed owners still expose cleanupError. */ });
      return promise;
    }
    sources.delete(sourceId); source.file = null; // Revoke visibility before cancelling.
    const promise = waitForCleanups(source.attempts.map(cancelAttempt));
    void promise.catch(() => { /* cleanupError and the returned Promise retain failure. */ });
    return promise;
  }
  function removeMember(memberId: string, channelReason?: FileTransfer['channelReason']): Promise<void> {
    // First revoke every queued target, so cleanup callbacks cannot start one.
    for (const source of sources.values()) for (const attempt of source.attempts) {
      if (attempt.target.memberId === memberId && attempt.target.state === 'queued') {
        attempt.target.state = 'unavailable';
        if (channelReason) attempt.target.channelReason = channelReason;
      }
    }
    const attempt = active.get(memberId);
    if (attempt && !terminal(attempt.target.state) && channelReason) attempt.target.channelReason = channelReason;
    const promise = attempt ? cancelAttempt(attempt) : Promise.resolve();
    for (const source of sources.values()) { publish(source); releaseUnsubmitted(source); }
    return promise;
  }
  function dispose(): Promise<void> {
    if (disposal) return disposal;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    disposal = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    void disposal.catch(() => { /* cleanupError and await dispose() retain failure. */ });
    disposed = true;
    for (const source of sources.values()) source.file = null;
    sources.clear();
    const cleanups = Array.from(active.values(), cancelAttempt);
    void waitForCleanups([...cleanups, cleanupFailure]).then(resolve, reject);
    return disposal;
  }
  return { submit, transfer, cancel, retry, request, close, removeMember, dispose,
    get(sourceId: string): FileDispatchSnapshot | undefined { const source = sources.get(sourceId); return source && snapshot(source); },
    get size(): number { return sources.size; } };
}
