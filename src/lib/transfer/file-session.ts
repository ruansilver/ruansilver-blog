import { createFileIntegrity, decodeFileChunk, decodeFileControl, encodeFileChunk, encodeFileControl,
  FILE_CHUNK_HEADER_BYTES, FILE_CONTROL_BYTES_MAX, FILE_FRAME_BYTES_MAX, type FileControl, type FileOffer } from './file-protocol';
import { openFileSave, type FileSave } from './file-save';

export const FILE_BUFFER_BYTES_MAX = 64 * 1024;
export const FILE_PROGRESS_TIMEOUT_MS = 120_000;
export type FileTransferState = 'offered' | 'opening' | 'transferring' | 'waiting-saved' | 'saving'
  | 'saved' | 'rejected' | 'cancelled' | 'failed';
type FileErrorStage = 'source-read' | 'source-transfer' | 'receive-write' | 'receive-verify'
  | 'receive-close' | 'receive-get-file' | 'receive-size-check' | 'receive-transfer';
export type FileTransfer = {
  memberId: string; transferId: string; direction: 'send' | 'receive'; state: FileTransferState;
  name: string; sizeBytes: number; writtenBytes: number; committed: boolean; errorName?: string; errorStage?: FileErrorStage;
};
export type FileSaveFactory = (offer: Readonly<FileOffer>, signal: AbortSignal) => Promise<FileSave>;
type Transfer = {
  offer: Readonly<FileOffer>; direction: FileTransfer['direction']; state: FileTransferState; live: boolean;
  lifetime: AbortController; hash: ReturnType<typeof createFileIntegrity>; source: File | null; sink: FileSave | null;
  writtenBytes: number; digest: string | null; expectedAck: number | null;
  waiter: { resolve: () => void; reject: (error: unknown) => void } | null;
  started: Promise<unknown> | null; cleanup: Promise<void> | null; timer: ReturnType<typeof setTimeout> | null;
};
const invalid = () => new DOMException('Invalid file session frame', 'DataError');
const unavailable = () => new DOMException('File channel is unavailable', 'InvalidStateError');
const cancelled = () => new DOMException('File transfer cancelled', 'AbortError');
const encoder = new TextEncoder();

// One authoritative peer owns this channel. Each direction has one slot and
// one unacknowledged block; no Promise tail, read-ahead or receive/write queue.
export function createFileSession(memberId: string, channel: RTCDataChannel, maxMessageSize: () => number | undefined,
  callbacks: { transfer: (event: FileTransfer) => void; cleanupError: (event: { memberId: string; transferId: string; name: string }) => void }) {
  let disposed = false;
  let outgoing: Transfer | null = null;
  let incoming: Transfer | null = null;
  let disposePromise: Promise<void> | null = null;
  let cleanupFailure: Promise<void> | null = null;
  const listening = new AbortController();
  const active = (t: Transfer) => !disposed && t.live && !t.lifetime.signal.aborted;
  const frameLimit = () => {
    const size = maxMessageSize();
    if (size === undefined || Number.isNaN(size) || size <= 0) throw unavailable();
    const limit = Math.min(FILE_FRAME_BYTES_MAX, size);
    if (limit < FILE_CONTROL_BYTES_MAX) throw unavailable();
    return Math.floor(limit);
  };
  function publish(t: Transfer, errorName?: string, errorStage?: FileErrorStage, retiredCommit = false): void {
    if (!disposed || retiredCommit) callbacks.transfer({ memberId, transferId: t.offer.transferId, direction: t.direction,
      state: t.state, name: t.offer.name, sizeBytes: t.offer.sizeBytes, writtenBytes: t.writtenBytes,
      committed: t.sink?.committed ?? false, ...(errorName ? { errorName } : {}), ...(errorStage ? { errorStage } : {}) });
  }
  function send(data: string | ArrayBuffer): void {
    const bytes = typeof data === 'string' ? encoder.encode(data).byteLength : data.byteLength;
    if (disposed || channel.readyState !== 'open' || bytes > frameLimit()
      || channel.bufferedAmount + bytes > FILE_BUFFER_BYTES_MAX) throw unavailable();
    if (typeof data === 'string') channel.send(data); else channel.send(data);
  }
  const control = (frame: FileControl) => send(encodeFileControl(frame));
  function observe(promise: Promise<unknown>): void { void promise.catch(() => { /* Explicit API promise and cleanupError retain the failure. */ }); }
  function retire(t: Transfer, state: FileTransferState, notify = false, errorName?: string, errorStage?: FileErrorStage): Promise<void> {
    if (t.cleanup) return t.cleanup;
    t.live = false;
    t.state = state;
    const started = t.started;
    const committedAtRetirement = t.sink?.committed ?? false;
    // Install idempotency before abort listeners or consumer callbacks can reenter.
    t.cleanup = Promise.resolve().then(async () => {
      let factoryCleanupError: unknown;
      try { await started; } catch (error) {
        if (error instanceof AggregateError) factoryCleanupError = error;
      }
      try {
        await t.sink?.abort();
        // A late native commit remains a fact after this peer owner retires.
        if (!committedAtRetirement && t.sink?.committed) publish(t, errorName, errorStage, true);
        if (factoryCleanupError) throw factoryCleanupError;
      } catch (error) {
        // Keep the failure reachable before clearing the direction's slot.
        cleanupFailure ??= t.cleanup;
        throw error;
      } finally {
        t.source = null; t.sink = null;
        if (outgoing === t) outgoing = null;
        if (incoming === t) incoming = null;
      }
    });
    void t.cleanup.catch((error: unknown) => {
      callbacks.cleanupError({ memberId, transferId: t.offer.transferId, name: error instanceof Error ? error.name : 'Error' });
      stop(error);
    });
    if (t.timer !== null) clearTimeout(t.timer);
    t.timer = null;
    t.lifetime.abort();
    t.waiter?.reject(cancelled()); t.waiter = null;
    t.hash.dispose();
    if (notify) {
      try { control({ version: 1, type: 'file-cancel', transferId: t.offer.transferId,
        reason: state === 'cancelled' ? 'cancelled' : 'failed' }); } catch { /* Disconnected peer cannot be notified. */ }
    }
    publish(t, errorName, errorStage);
    return t.cleanup;
  }
  function failed(t: Transfer, error: unknown, stage?: FileErrorStage): void {
    if (active(t)) observe(retire(t, 'failed', true, error instanceof Error ? error.name : 'Error', stage));
  }
  function watch(t: Transfer): void {
    if (t.timer !== null) clearTimeout(t.timer);
    t.timer = setTimeout(() => failed(t, new DOMException('File transfer made no progress', 'TimeoutError')), FILE_PROGRESS_TIMEOUT_MS);
  }
  function make(offer: Readonly<FileOffer>, direction: Transfer['direction'], source: File | null): Transfer {
    const t: Transfer = { offer, direction, source, state: 'offered', live: true, lifetime: new AbortController(),
      hash: createFileIntegrity(offer.sizeBytes), sink: null, writtenBytes: 0, digest: null, expectedAck: null,
      waiter: null, started: null, cleanup: null, timer: null };
    watch(t);
    return t;
  }
  async function track<T>(t: Transfer, work: () => Promise<T>, acquired?: (value: T) => void): Promise<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const operation = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    t.started = operation;
    // Record started before invoking potentially reentrant native/factory work.
    try { Promise.resolve(work()).then((value) => { acquired?.(value); resolve(value); }, reject); }
    catch (error) { reject(error); }
    try { return await operation; }
    finally { if (t.started === operation) t.started = null; }
  }
  function drain(t: Transfer, bytes: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const done = (error?: unknown) => {
        channel.removeEventListener('bufferedamountlow', check);
        channel.removeEventListener('close', closed);
        channel.removeEventListener('error', closed);
        t.lifetime.signal.removeEventListener('abort', closed);
        if (error) reject(error); else resolve();
      };
      const closed = () => done(cancelled());
      const check = () => {
        if (!active(t) || channel.readyState !== 'open') done(unavailable());
        else if (channel.bufferedAmount + bytes <= FILE_BUFFER_BYTES_MAX) done();
      };
      channel.addEventListener('bufferedamountlow', check);
      channel.addEventListener('close', closed);
      channel.addEventListener('error', closed);
      t.lifetime.signal.addEventListener('abort', closed, { once: true });
      check(); // Low events only fire on a crossing; installation must precede this check.
    });
  }
  async function pump(t: Transfer): Promise<void> {
    let stage: FileErrorStage = 'source-transfer';
    try {
      while (active(t) && t.writtenBytes < t.offer.sizeBytes) {
        const offset = t.writtenBytes;
        const length = Math.min(t.offer.chunkBytes, t.offer.sizeBytes - offset);
        stage = 'source-read';
        const buffer = await track(t, () => t.source!.slice(offset, offset + length).arrayBuffer());
        if (!active(t)) return;
        stage = 'source-transfer';
        if (buffer.byteLength !== length) throw invalid();
        const bytes = new Uint8Array(buffer);
        t.hash.update(offset, bytes);
        const wire = encodeFileChunk(t.offer.transferId, offset, bytes);
        await drain(t, wire.byteLength);
        if (!active(t)) return;
        const ack = new Promise<void>((resolve, reject) => { t.waiter = { resolve, reject }; });
        observe(ack); // send can fail before this waiter is awaited.
        t.expectedAck = offset + length;
        send(wire);
        watch(t);
        await ack;
      }
      if (!active(t)) return;
      t.digest = t.hash.finish();
      t.state = 'waiting-saved';
      control({ version: 1, type: 'file-end', transferId: t.offer.transferId, sizeBytes: t.offer.sizeBytes, sha256: t.digest });
      watch(t); publish(t);
    } catch (error) { failed(t, error, stage); }
  }
  function offer(file: File): string {
    if (disposed || cleanupFailure || outgoing || channel.readyState !== 'open') throw unavailable();
    const frame: FileOffer = { version: 1, type: 'file-offer', transferId: crypto.randomUUID(), name: file.name,
      sizeBytes: file.size, mediaType: file.type, chunkBytes: frameLimit() - FILE_CHUNK_HEADER_BYTES };
    const encoded = encodeFileControl(frame); // Validate before acquiring a slot or sending.
    const t = outgoing = make(Object.freeze(frame), 'send', file);
    try { send(encoded); publish(t); }
    catch (error) { failed(t, error); throw error; }
    return frame.transferId;
  }
  function accept(transferId: string, factory: FileSaveFactory = (offered, signal) => openFileSave(offered.name, offered.sizeBytes, signal)): Promise<void> {
    const t = incoming;
    if (!t || t.offer.transferId !== transferId || !active(t) || t.state !== 'offered') return Promise.reject(unavailable());
    t.state = 'opening';
    // No await or then before factory: native picker must retain user activation.
    const opened = track(t, () => factory(t.offer, t.lifetime.signal), (sink) => { t.sink = sink; });
    const operation = (async () => {
      try {
        await opened;
        if (!active(t)) return;
        t.state = 'transferring';
        control({ version: 1, type: 'file-accept', transferId });
        watch(t); publish(t);
      } catch (error) { failed(t, error); throw error; }
    })();
    observe(operation); publish(t);
    return operation;
  }
  function reject(transferId: string, reason: 'declined' | 'unsupported' = 'declined'): Promise<void> {
    const t = incoming;
    if (!t || t.offer.transferId !== transferId || !active(t) || t.state !== 'offered') return Promise.reject(unavailable());
    try { control({ version: 1, type: 'file-reject', transferId, reason }); }
    catch (error) { failed(t, error); return t.cleanup!; }
    return retire(t, 'rejected');
  }
  function cancel(transferId: string): Promise<void> {
    const t = [incoming, outgoing].find((value) => value?.offer.transferId === transferId);
    return t ? retire(t, 'cancelled', true) : Promise.resolve();
  }
  async function write(t: Transfer, offsetBytes: number, bytes: Uint8Array): Promise<void> {
    let stage: FileErrorStage = 'receive-write';
    try {
      await track(t, () => t.sink!.write(offsetBytes, bytes));
      if (!active(t)) return;
      stage = 'receive-verify';
      t.hash.update(offsetBytes, bytes);
      t.writtenBytes += bytes.byteLength;
      stage = 'receive-transfer';
      control({ version: 1, type: 'file-ack', transferId: t.offer.transferId, writtenBytes: t.writtenBytes });
      watch(t); publish(t);
    } catch (error) { failed(t, error, stage); }
  }
  async function finish(t: Transfer, frame: Extract<FileControl, { type: 'file-end' | 'file-saved' }>): Promise<void> {
    let stage: FileErrorStage = 'receive-verify';
    try {
      t.digest = t.hash.finish(frame.sha256);
      t.state = 'saving'; publish(t);
      if (!active(t)) return;
      stage = 'receive-close';
      const saved = await track(t, () => t.sink!.close());
      if (!active(t)) return;
      stage = 'receive-size-check';
      if (saved.sizeBytes !== t.offer.sizeBytes) throw invalid();
      stage = 'receive-transfer';
      control({ version: 1, type: 'file-saved', transferId: t.offer.transferId, sizeBytes: saved.sizeBytes, sha256: t.digest });
      observe(retire(t, 'saved'));
    } catch (error) {
      const saveStage = stage === 'receive-close' ? t.sink?.failureStage : undefined;
      failed(t, error, saveStage ? `receive-${saveStage}` : stage);
    }
  }
  function receive(data: unknown): void {
    if (disposed) return;
    try {
      if (typeof data !== 'string') {
        const chunk = decodeFileChunk(data as ArrayBuffer);
        const t = incoming;
        if (!t || !active(t) || chunk.transferId !== t.offer.transferId) return; // Late cancelled transfer.
        if (t.state !== 'transferring' || t.started || chunk.offsetBytes !== t.writtenBytes
          || chunk.bytes.byteLength > t.offer.chunkBytes || chunk.bytes.byteLength > t.offer.sizeBytes - t.writtenBytes) throw invalid();
        observe(write(t, chunk.offsetBytes, chunk.bytes));
        return;
      }
      const frame = decodeFileControl(data);
      if (frame.type === 'file-offer') {
        frameLimit(); // Ability to send control replies; this is not an inbound SCTP limit.
        if (outgoing?.offer.transferId === frame.transferId || incoming?.offer.transferId === frame.transferId) throw invalid();
        if (incoming) { control({ version: 1, type: 'file-reject', transferId: frame.transferId, reason: 'busy' }); return; }
        incoming = make(frame, 'receive', null); publish(incoming); return;
      }
      const t = [incoming, outgoing].find((value) => value?.offer.transferId === frame.transferId);
      if (!t || !active(t)) return;
      if (frame.type === 'file-cancel') { observe(retire(t, frame.reason === 'cancelled' ? 'cancelled' : 'failed')); return; }
      if (t.direction === 'send') {
        if (frame.type === 'file-accept' && t.state === 'offered') {
          t.state = 'transferring'; watch(t); publish(t); observe(pump(t));
        } else if (frame.type === 'file-reject' && t.state === 'offered') observe(retire(t, 'rejected'));
        else if (frame.type === 'file-ack' && t.state === 'transferring' && t.waiter && frame.writtenBytes === t.expectedAck) {
          t.writtenBytes = frame.writtenBytes; t.expectedAck = null;
          const waiter = t.waiter; t.waiter = null; watch(t); publish(t); waiter.resolve();
        } else if (frame.type === 'file-saved' && t.state === 'waiting-saved'
          && frame.sizeBytes === t.offer.sizeBytes && frame.sha256 === t.digest) observe(retire(t, 'saved'));
        else throw invalid();
      } else if (frame.type === 'file-end' && t.state === 'transferring' && !t.started
        && t.writtenBytes === t.offer.sizeBytes && frame.sizeBytes === t.offer.sizeBytes) observe(finish(t, frame));
      else throw invalid();
    } catch (error) { stop(error); }
  }
  function stop(error?: unknown): void {
    for (const t of [incoming, outgoing]) if (t && active(t)) {
      observe(retire(t, 'failed', true, error instanceof Error ? error.name : 'NetworkError'));
    }
    // File protocol failure is isolated from the text channel and peer connection.
    try { channel.close(); } catch { /* Closing an already closed channel is harmless. */ }
  }
  function dispose(): Promise<void> {
    if (disposePromise) return disposePromise;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    // Native close listeners may synchronously reenter dispose().
    disposePromise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    observe(disposePromise);
    const transfers = [incoming, outgoing].filter((t): t is Transfer => t !== null);
    disposed = true; listening.abort();
    const cleanups = transfers.map((t) => retire(t, 'cancelled'));
    channel.close();
    // One failed direction must not release this owner while another still
    // holds started native work or a late sink awaiting abort.
    void Promise.allSettled([...cleanups, cleanupFailure]).then((results) => {
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }).then(resolve, reject);
    return disposePromise;
  }
  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = FILE_BUFFER_BYTES_MAX / 2;
  channel.addEventListener('message', (event) => receive(event.data), { signal: listening.signal });
  channel.addEventListener('close', () => stop(), { signal: listening.signal });
  channel.addEventListener('error', () => stop(), { signal: listening.signal });
  return { offer, accept, reject, cancel, disconnect: stop, dispose };
}
