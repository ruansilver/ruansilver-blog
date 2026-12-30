import { encodeFileControl, sameFileCatalogIdentity, sameFileCatalogMetadata, type FileCatalogMetadata, type FileCatalogSource,
  type FileCatalogOperation, type FileCatalogControl } from './file-protocol';

// A deadline belongs to the one admitted operation, including local backpressure.
// Sources waiting in the dispatch owner have neither a timer nor a queued frame.
export const FILE_CATALOG_TIMEOUT_MS = 30_000;
export type FileCatalogChange = { operation: 'add' | 'close'; state: 'sent' | 'acknowledged' | 'cancelled';
  source: Readonly<FileCatalogSource> };
export type FileCatalogCallbacks = {
  // Legacy observers return void. A receiver can explicitly refuse an add.
  received: (event: { operation: 'add' | 'close'; source: Readonly<FileCatalogSource> }) => boolean | void;
  changed: (event: FileCatalogChange) => void;
  stopped: () => void;
};
type Pending = { frame: FileCatalogOperation; source: Readonly<FileCatalogSource>; sent: boolean;
  revoke: (() => void) | null; timer: ReturnType<typeof setTimeout> | null };
const invalid = () => new DOMException('Invalid file catalog operation', 'DataError');
const unavailable = () => new DOMException('File catalog is unavailable', 'InvalidStateError');
const sameIdentity = sameFileCatalogIdentity;
const sameMetadata = sameFileCatalogMetadata;

// Only current records and scalar high-water marks survive an ACK/close. This
// owner is native-session scoped; it never remembers all past IDs or operations.
export function createFileCatalog(transport: {
  generations: () => { local: string; remote: string } | null;
  send: (frame: FileCatalogControl, sent?: () => void) => () => void;
  closing?: (source: Readonly<FileCatalogSource>) => void;
  failed: (error: unknown) => void;
}, callbacks: FileCatalogCallbacks) {
  let disposed = false;
  let pending: Pending | null = null;
  let sourceSequence = 0;
  let acknowledgedSequence = 0;
  let receivedSequence = 0;
  let registering = false;
  let receivedSourceSequence = 0;
  const local = new Map<string, Readonly<FileCatalogSource>>();
  const remote = new Map<string, Readonly<FileCatalogSource>>();
  function generations() {
    const value = transport.generations();
    if (disposed || !value) throw unavailable();
    return value;
  }
  function next(value: number): number {
    if (value === Number.MAX_SAFE_INTEGER) {
      const error = new DOMException('File catalog sequence exhausted; reconnect', 'InvalidStateError');
      transport.failed(error); throw error;
    }
    return value + 1;
  }
  function release(p: Pending): void {
    if (p.timer !== null) clearTimeout(p.timer);
    p.timer = null;
    p.revoke?.(); p.revoke = null;
    if (pending === p) pending = null;
  }
  function change(p: Pending, state: FileCatalogChange['state']): void {
    callbacks.changed({ operation: p.frame.type === 'file-source-add' ? 'add' : 'close', state, source: p.source });
  }
  function begin(frame: FileCatalogOperation, source: Readonly<FileCatalogSource>): void {
    const p: Pending = { frame, source, sent: false, revoke: null, timer: null };
    pending = p;
    p.timer = setTimeout(() => {
      if (pending === p && !disposed) transport.failed(new DOMException('File catalog acknowledgement timed out', 'TimeoutError'));
    }, FILE_CATALOG_TIMEOUT_MS);
    try {
      if (frame.type === 'file-source-close') transport.closing?.(source);
      if (disposed || pending !== p) return;
      const revoke = transport.send(frame, () => {
        if (disposed || pending !== p) return;
        p.sent = true;
        change(p, 'sent');
      });
      // send() invokes sent synchronously; a callback may dispose this owner.
      if (pending === p && !disposed) p.revoke = revoke; else revoke();
    } catch (error) { transport.failed(error); throw error; }
  }
  function publish(metadata: FileCatalogMetadata): Readonly<FileCatalogSource> | null {
    const { local: sourceGeneration } = generations();
    if (pending) return null;
    if (local.has(metadata.sourceId)) throw invalid();
    const source = Object.freeze({ sourceId: metadata.sourceId, name: metadata.name, sizeBytes: metadata.sizeBytes,
      mediaType: metadata.mediaType, sourceGeneration, sourceSequence: next(sourceSequence) });
    const frame: FileCatalogOperation = { version: 5, type: 'file-source-add', ...source, catalogSequence: next(acknowledgedSequence) };
    encodeFileControl(frame); // Validate before taking responsibility or consuming a sequence.
    sourceSequence = source.sourceSequence;
    local.set(source.sourceId, source);
    begin(frame, source);
    if (disposed) throw unavailable();
    return source;
  }
  function close(identity: FileCatalogSource): boolean {
    generations();
    if (pending) return false;
    const source = local.get(identity.sourceId);
    if (!source || !sameIdentity(source, identity)) return false;
    begin({ version: 5, type: 'file-source-close', sourceGeneration: source.sourceGeneration,
      sourceId: source.sourceId, sourceSequence: source.sourceSequence, catalogSequence: next(acknowledgedSequence) }, source);
    if (disposed) throw unavailable();
    return true;
  }
  function cancelPending(): boolean {
    const p = pending;
    if (!p || p.sent || disposed) return false;
    release(p);
    if (p.frame.type === 'file-source-add') local.delete(p.source.sourceId);
    change(p, 'cancelled');
    return true;
  }
  function receive(frame: Readonly<FileCatalogControl>): void {
    const current = generations();
    if (frame.type === 'file-source-ack') {
      if (frame.sourceGeneration !== current.local) throw invalid();
      if (frame.catalogSequence <= acknowledgedSequence) return;
      const p = pending;
      if (!p || !p.sent || frame.catalogSequence !== p.frame.catalogSequence) throw invalid();
      acknowledgedSequence = frame.catalogSequence;
      release(p);
      if (p.frame.type === 'file-source-close') local.delete(p.source.sourceId);
      change(p, 'acknowledged');
      return;
    }
    if (frame.sourceGeneration !== current.remote) throw invalid();
    // A synchronous replay during registration must not ACK the provisional record.
    if (registering) return;
    if (frame.catalogSequence > receivedSequence) {
      if (frame.catalogSequence !== receivedSequence + 1) throw invalid();
      const existing = remote.get(frame.sourceId);
      if (frame.type === 'file-source-add') {
        if (existing) {
          if (!sameIdentity(existing, frame) || !sameMetadata(existing, frame)) throw invalid();
        } else {
          if (frame.sourceSequence <= receivedSourceSequence) throw invalid();
          const source = Object.freeze({ sourceId: frame.sourceId, sourceSequence: frame.sourceSequence,
            sourceGeneration: frame.sourceGeneration, name: frame.name, sizeBytes: frame.sizeBytes, mediaType: frame.mediaType });
          // The receiver verifies this identity against the current catalog.
          // Commit both high-water marks only after it has registered the row.
          remote.set(frame.sourceId, source);
          registering = true;
          try {
            if (callbacks.received({ operation: 'add', source }) === false) {
              remote.delete(frame.sourceId);
              // v5 has no negative catalog ACK. Stop this file channel so a
              // later cumulative ACK can never cover the missing operation.
              transport.failed(unavailable());
              return;
            }
          } finally { registering = false; }
          if (disposed) return;
          receivedSourceSequence = frame.sourceSequence;
        }
      } else {
        if (existing && !sameIdentity(existing, frame)) throw invalid();
        if (frame.sourceSequence > receivedSourceSequence) throw invalid();
        remote.delete(frame.sourceId);
      }
      receivedSequence = frame.catalogSequence;
      if (frame.type === 'file-source-close' && existing) callbacks.received({ operation: 'close', source: existing });
    }
    if (disposed || !transport.generations()) return;
    // One coalesced ACK slot always confirms the highest applied operation;
    // a delayed duplicate cannot replace a newer unsent acknowledgement.
    transport.send({ version: 5, type: 'file-source-ack', sourceGeneration: current.remote, catalogSequence: receivedSequence });
  }
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (pending) release(pending);
    local.clear(); remote.clear();
    callbacks.stopped();
  }
  // Local dismissal leaves the receive high-water marks intact. Old wire adds
  // can still be acknowledged but cannot recreate the forgotten source. The
  // receiver owner separately cancels and awaits its matching content attempt.
  function forgetRemote(identity: Readonly<FileCatalogSource>): boolean {
    const source = remote.get(identity.sourceId);
    if (disposed || !source || !sameIdentity(source, identity) || !sameMetadata(source, identity)) return false;
    return remote.delete(identity.sourceId);
  }
  return { publish, close, cancelPending, receive, dispose, forgetRemote,
    localSource(sourceId: string) {
      if (disposed || (pending?.source.sourceId === sourceId && (pending.frame.type === 'file-source-close' || !pending.sent))) return undefined;
      return local.get(sourceId);
    },
    remoteSource: (sourceId: string) => remote.get(sourceId),
    get busy() { return pending !== null; },
    get localSources() { return Array.from(local.values()); },
    get remoteSources() { return Array.from(remote.values()); } };
}
