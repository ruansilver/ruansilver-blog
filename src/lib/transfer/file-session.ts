import { createFileCatalog, type FileCatalogCallbacks } from './file-catalog';
import { createFileContentRequests, type FileContentCallbacks } from './file-content';
import { createFileIntegrity, decodeFileChunk, decodeFileControl, encodeFileChunk, encodeFileControl, FileProtocolVersionError,
  sameFileCatalogIdentity, sameFileCatalogMetadata, sameFileContentRequest, type FileCatalogSource, type FileContentRequest,
  FILE_CHUNK_HEADER_BYTES, FILE_CONTROL_BYTES_MAX, FILE_FRAME_BYTES_MAX,
  FILE_WINDOW_BYTES_MIN, FILE_WINDOW_BYTES_MAX, FILE_INTEGRITY_STATE_BYTES, type FileControl, type FileOffer, type FileSourceIdentity, type FileSourceOffer, type FileSourceRequest } from './file-protocol';
import { openFileDownload, fileDownloadErrorName, fileDownloadErrorStage, type FileDownloadErrorStage } from './file-download';
import { FILE_SINK_WRITE_BYTES_MAX, type FileSink } from './file-sink';
import { fileResources } from './file-resources';

export const FILE_BUFFER_BYTES_MAX = 512 * 1024;
export const FILE_PROGRESS_TIMEOUT_MS = 120_000;
const FILE_FINALIZATION_BYTES_PER_SECOND = 16 * 1024 * 1024;
const FILE_BUFFER_BYTES_INITIAL = 64 * 1024;
const FILE_BUFFER_BYTES_LOW = FILE_BUFFER_BYTES_INITIAL / 2;
const CONTROL_RESERVE_BYTES = 16 * 1024;
const READ_BYTES_MAX = 1024 * 1024;
const HELLO_TIMEOUT_MS = 10_000;
export type FileTransferState = 'offered' | 'opening' | 'transferring' | 'waiting-delivered' | 'delivering'
  | 'delivered' | 'rejected' | 'cancelled' | 'failed';
export type FileChannelFailureReason = 'handshake-timeout' | 'version-mismatch' | 'invalid-frame'
  | 'channel-closed' | 'channel-error' | 'connection-interrupted' | 'resource-busy' | 'channel-unavailable';
type FileErrorStage = FileDownloadErrorStage | 'receive-accept' | 'receive-prepare' | 'source-read' | 'source-transfer' | 'receive-write' | 'receive-verify'
  | 'receive-close' | 'receive-transfer';
export type FileTransfer = {
  memberId: string; transferId: string; direction: 'send' | 'receive'; state: FileTransferState;
  name: string; sizeBytes: number; mediaType: string; writtenBytes: number; errorName?: string; errorStage?: FileErrorStage;
  channelReason?: FileChannelFailureReason;
  sourceId?: string; sourceSlot?: number; sourceRevision?: number; sourceGeneration?: string;
  requestId?: string | null; requestSequence?: number | null; requestGeneration?: string | null;
  catalogRequest?: Readonly<FileContentRequest>;
};
export type FileSourceSessionOptions = {
  version: 4; control: (frame: Readonly<FileSourceRequest>) => void; offered: (offer: Readonly<FileSourceOffer>) => boolean;
};
export type FileCatalogSessionOptions = { version: 5; canStartContent?: () => boolean; stopped: (reason?: FileChannelFailureReason) => void }
  & Omit<FileCatalogCallbacks, 'stopped'> & FileContentCallbacks;
export type FileSinkFactory = (offer: Readonly<FileOffer>, signal: AbortSignal) => Promise<FileSink>;
type TaskKind = 'integrity' | 'pump' | 'read' | 'writer' | 'opening' | 'closing';
type Transfer = {
  offer: Readonly<FileOffer>; direction: FileTransfer['direction']; state: FileTransferState; live: boolean;
  lifetime: AbortController; hash: ReturnType<typeof createFileIntegrity>; source: File | null; sink: FileSink | null;
  writtenBytes: number; sentBytes: number; receivedBytes: number; limitBytes: number; windowBytes: number; bufferLimitBytes: number; digest: string | null;
  reservation: ReturnType<typeof fileResources.reserve>;
  tasks: Record<TaskKind, Promise<unknown> | null>; cleanup: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null; tailTimer: ReturnType<typeof setTimeout> | null;
  progressTimer: ReturnType<typeof setTimeout> | null; adaptTimer: ReturnType<typeof setTimeout> | null;
  wake: (() => void) | null; yieldTimer: ReturnType<typeof setTimeout> | null; yieldChannel: MessageChannel | null;
  currentRead: Uint8Array<ArrayBuffer> | null; nextRead: Uint8Array<ArrayBuffer> | null; readOffset: number;
  queue: { bytes: Uint8Array<ArrayBuffer>; position: number }[]; queueBytes: number; flush: boolean;
  waitReason: 'credit' | 'buffer' | null; waitAtMs: number; creditWaitMs: number; bufferWaitMs: number;
  sampleAtMs: number; creditSamples: number; lastWindowAtMs: number; lastPublishedAtMs: number; progressAtMs: number;
  finalizationDeadlineAtMs: number | null;
  pressureSamples: number; sampleWrittenBytes: number; creditPaused: boolean;
};
type PendingControl = { wire: string; owner?: Transfer; sent?: () => void; terminal: boolean };
const invalid = () => new DOMException('Invalid file session frame', 'DataError');
const unavailable = () => new DOMException('File channel is unavailable', 'InvalidStateError');
const cancelled = () => new DOMException('File transfer cancelled', 'AbortError');
const encoder = new TextEncoder();

export function fileFinalizationTimeoutMs(sizeBytes: number, direction: FileTransfer['direction']): number {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) throw new RangeError('Invalid file size');
  const scanMs = Math.ceil(sizeBytes / FILE_FINALIZATION_BYTES_PER_SECOND) * 1000;
  const saveMs = Math.max(FILE_PROGRESS_TIMEOUT_MS, scanMs);
  return saveMs + (direction === 'send' ? FILE_PROGRESS_TIMEOUT_MS : 0);
}

// Every task owns fixed read/pump/writer slots. Credit bounds payload awaiting
// remote writes, while the document reservation also covers retired owners.
export function createFileSession(memberId: string, channel: RTCDataChannel, maxMessageSize: () => number | undefined,
  callbacks: { transfer: (event: FileTransfer) => void; cleanupError: (event: { memberId: string; transferId: string; name: string }) => void;
    capability?: (ready: boolean, reason?: FileChannelFailureReason) => void }, sourceRequests?: FileSourceSessionOptions | FileCatalogSessionOptions) {
  const protocolVersion = sourceRequests?.version ?? 3;
  const version = protocolVersion;
  const generation = sourceRequests ? crypto.randomUUID() : null;
  let remoteGeneration: string | null = null;
  let disposed = false;
  let stopped = false;
  let stopReason: FileChannelFailureReason | undefined;
  let helloSent = false;
  let helloReceived = false;
  let transferring = false;
  let outgoing: Transfer | null = null;
  let incoming: Transfer | null = null;
  let disposePromise: Promise<void> | null = null;
  let cleanupFailure: Promise<void> | null = null;
  let helloTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelayMs = 10;
  let flushing = false;
  const retiredIds: string[] = [];
  const controls = new Map<string, PendingControl>();
  const controlReservation = fileResources.reserve(32 * 1024);
  const listening = new AbortController();
  const ready = () => !disposed && !stopped && helloSent && helloReceived;
  const catalog = sourceRequests?.version === 5 ? createFileCatalog({
    generations: () => ready() && generation && remoteGeneration ? { local: generation, remote: remoteGeneration } : null,
    send: (frame, sent) => control(frame, undefined, sent),
    failed: (error) => stop(error),
    closing: (source) => closeSource(source, 'send'),
  }, {
    ...sourceRequests,
    // Catalog disposal can collect unselected sources before capability(false).
    stopped: () => sourceRequests.stopped(stopReason),
    received(event) {
      if (event.operation === 'close') closeSource(event.source, 'receive');
      return ready() && sourceRequests.received(event);
    },
  }) : null;
  // The sender and receiver cache this peer across many catalog operations.
  // Only new content needs permission. Existing transfers keep their reservations.
  const canStartContent = () => ready() && !cleanupFailure
    && (sourceRequests?.version !== 5 || (sourceRequests.canStartContent?.() ?? true));
  const content = sourceRequests?.version === 5 ? createFileContentRequests({
    generations: () => ready() && generation && remoteGeneration ? { local: generation, remote: remoteGeneration } : null,
    source: (direction, sourceId) => direction === 'send' ? catalog!.localSource(sourceId) : catalog!.remoteSource(sourceId),
    available: (direction) => canStartContent() && !(direction === 'send' ? outgoing : incoming),
    send: (frame, sent) => control(frame, undefined, sent),
    cancel: cancelContent,
    failed: (error) => stop(error),
  }, sourceRequests) : null;
  const active = (t: Transfer) => !disposed && !stopped && t.live && !t.lifetime.signal.aborted;
  const frameLimit = () => {
    const size = maxMessageSize();
    if (size === undefined || Number.isNaN(size) || size <= 0) throw unavailable();
    const limit = Math.min(FILE_FRAME_BYTES_MAX, size);
    if (limit < FILE_CONTROL_BYTES_MAX) throw unavailable();
    return Math.floor(limit);
  };
  function publish(t: Transfer, errorName?: string, errorStage?: FileErrorStage, channelReason?: FileChannelFailureReason): void {
    // This snapshot includes all confirmed bytes. A queued progress callback
    // would publish them again, possibly after the transfer changed phase.
    clearTimer(t, 'progressTimer');
    if (!disposed) callbacks.transfer({ memberId, transferId: t.offer.transferId, direction: t.direction,
      state: t.state, name: t.offer.name, sizeBytes: t.offer.sizeBytes, mediaType: t.offer.mediaType, writtenBytes: t.writtenBytes,
      ...(t.offer.version === 4 ? { sourceId: t.offer.sourceId, sourceSlot: t.offer.sourceSlot,
        sourceRevision: t.offer.sourceRevision, sourceGeneration: t.offer.sourceGeneration, requestId: t.offer.requestId,
        requestSequence: t.offer.requestSequence, requestGeneration: t.offer.requestGeneration } : {}),
      ...(t.offer.version === 5 ? { catalogRequest: contentRequest(t.offer) } : {}),
      ...(errorName ? { errorName } : {}), ...(errorStage ? { errorStage } : {}), ...(channelReason ? { channelReason } : {}) });
    t.lastPublishedAtMs = performance.now();
  }
  function progress(t: Transfer): void {
    watch(t);
    if (performance.now() - t.lastPublishedAtMs >= 100) publish(t);
    else if (t.progressTimer === null) t.progressTimer = setTimeout(() => {
      t.progressTimer = null;
      if (active(t)) publish(t);
    }, 100);
  }
  function observe(promise: Promise<unknown>): void { void promise.catch(() => { /* API and cleanupError retain failure. */ }); }
  function send(data: string | ArrayBuffer, control = false): boolean {
    const bytes = typeof data === 'string' ? encoder.encode(data).byteLength : data.byteLength;
    if (disposed || stopped || channel.readyState !== 'open' || bytes > frameLimit()) throw unavailable();
    const limit = control ? FILE_BUFFER_BYTES_MAX + CONTROL_RESERVE_BYTES : (outgoing?.bufferLimitBytes ?? FILE_BUFFER_BYTES_MAX);
    if (channel.bufferedAmount + bytes > limit) return false;
    try {
      if (typeof data === 'string') channel.send(data); else channel.send(data);
      retryDelayMs = 10;
      return true;
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'OperationError') throw error;
      // A rejected send did not enqueue data. One bounded backoff also covers
      // platforms that reject below the low threshold and emit no crossing.
      if (retryTimer === null) retryTimer = setTimeout(() => {
        retryTimer = null; flushControls(); outgoing?.wake?.();
      }, retryDelayMs);
      retryDelayMs = Math.min(1000, retryDelayMs * 2);
      return false;
    }
  }
  function flushControls(): void {
    if (flushing || disposed || stopped) return;
    flushing = true;
    let sendingOwner: Transfer | undefined;
    try {
      for (const [key, pending] of controls) {
        sendingOwner = pending.owner;
        if (!send(pending.wire, true)) break;
        sendingOwner = undefined;
        controls.delete(key);
        pending.sent?.();
      }
    } catch (error) { stop(error, sendingOwner); }
    finally { flushing = false; }
  }
  function control(frame: FileControl, owner?: Transfer, sent?: () => void): () => void {
    const id = frame.type === 'file-hello' ? 'hello'
      : frame.type === 'file-source-add' || frame.type === 'file-source-close' || frame.type === 'file-source-ack' ? 'catalog'
      : frame.type === 'file-source-request' || frame.type === 'file-source-reject' || frame.type === 'file-source-cancel' ? frame.requestId : frame.transferId;
    const key = `${id}:${frame.type}`;
    const terminal = frame.type === 'file-cancel' || frame.type === 'file-reject'
      || frame.type === 'file-source-reject' || frame.type === 'file-source-cancel' || frame.type === 'file-delivered';
    if (controls.size >= 12 && !controls.has(key)) throw invalid();
    const pending = { wire: encodeFileControl(frame), owner, sent, terminal };
    if (frame.type === 'file-cancel') {
      for (const [queuedKey, value] of controls) if (value.owner === owner) controls.delete(queuedKey);
      const rest = [...controls]; controls.clear(); controls.set(key, pending);
      for (const [queuedKey, value] of rest) controls.set(queuedKey, value);
    } else controls.set(key, pending);
    flushControls();
    return () => { if (controls.get(key) === pending) controls.delete(key); };
  }
  function clearTimer(t: Transfer, key: 'timer' | 'tailTimer' | 'progressTimer' | 'adaptTimer' | 'yieldTimer'): void {
    if (t[key] !== null) clearTimeout(t[key]);
    t[key] = null;
  }
  function clearYield(t: Transfer): void {
    clearTimer(t, 'yieldTimer');
    if (t.yieldChannel) {
      t.yieldChannel.port1.onmessage = null;
      t.yieldChannel.port1.close(); t.yieldChannel.port2.close();
      t.yieldChannel = null;
    }
  }
  function setBufferLimit(t: Transfer, limitBytes: number): void {
    t.bufferLimitBytes = Math.min(FILE_BUFFER_BYTES_MAX, Math.max(FILE_BUFFER_BYTES_INITIAL, limitBytes));
    if (outgoing === t) channel.bufferedAmountLowThreshold = t.bufferLimitBytes / 2;
  }
  function retire(t: Transfer, state: FileTransferState, notify = false, errorName?: string, errorStage?: FileErrorStage, channelReason?: FileChannelFailureReason): Promise<void> {
    if (t.cleanup) return t.cleanup;
    t.live = false;
    t.reservation?.cancelGrowth();
    t.state = state;
    retiredIds.push(t.offer.transferId);
    if (retiredIds.length > 2) retiredIds.shift();
    const started = Object.values(t.tasks);
    const integrityIndex = started.indexOf(t.tasks.integrity);
    t.cleanup = Promise.resolve().then(async () => {
      const results = await Promise.allSettled(started);
      const cleanupTaskFailure = results.find((result, index) => index !== integrityIndex
        && result.status === 'rejected' && result.reason instanceof AggregateError);
      try {
        await t.sink?.abort();
        if (cleanupTaskFailure?.status === 'rejected') throw cleanupTaskFailure.reason;
        t.reservation?.release(); t.reservation = null;
      } catch (error) { cleanupFailure ??= t.cleanup; throw error; }
      finally {
        t.source = null; t.sink = null; t.currentRead = null; t.nextRead = null; t.queue.length = 0;
        if (outgoing === t) outgoing = null;
        if (incoming === t) incoming = null;
      }
    });
    void t.cleanup.catch((error: unknown) => {
      callbacks.cleanupError({ memberId, transferId: t.offer.transferId, name: error instanceof Error ? error.name : 'Error' });
      stop(error);
    });
    for (const key of ['timer', 'tailTimer', 'progressTimer', 'adaptTimer'] as const) clearTimer(t, key);
    clearYield(t);
    if (outgoing === t) channel.bufferedAmountLowThreshold = FILE_BUFFER_BYTES_LOW;
    for (const [key, pending] of controls) if (pending.owner === t && !pending.terminal) controls.delete(key);
    t.lifetime.abort();
    t.wake?.(); t.wake = null;
    t.queue.length = 0; t.queueBytes = 0; t.nextRead = null;
    t.hash.dispose();
    if (notify && !stopped) {
      try { control({ version, type: 'file-cancel', transferId: t.offer.transferId,
        reason: state === 'cancelled' ? 'cancelled' : 'failed' }, t); }
      catch (error) { stop(error); }
    }
    publish(t, errorName, errorStage, channelReason);
    return t.cleanup;
  }
  function failed(t: Transfer, error: unknown, stage?: FileErrorStage): void {
    if (active(t)) observe(retire(t, 'failed', true, fileDownloadErrorName(error), fileDownloadErrorStage(error) ?? stage));
  }
  function watch(t: Transfer): void {
    if (!active(t)) return;
    t.progressAtMs = performance.now();
    if (t.timer !== null) return;
    const check = () => {
      t.timer = null;
      if (!active(t)) return;
      const deadlineAtMs = t.finalizationDeadlineAtMs ?? (t.progressAtMs + FILE_PROGRESS_TIMEOUT_MS);
      const remainingMs = deadlineAtMs - performance.now();
      if (remainingMs > 0) t.timer = setTimeout(check, Math.min(remainingMs, FILE_PROGRESS_TIMEOUT_MS));
      else failed(t, new DOMException('File transfer deadline exceeded', 'TimeoutError'));
    };
    t.timer = setTimeout(check, FILE_PROGRESS_TIMEOUT_MS);
  }
  function make(offer: Readonly<FileOffer>, direction: Transfer['direction'], source: File | null,
    reservation: NonNullable<Transfer['reservation']>): Transfer {
    const now = performance.now();
    const t: Transfer = { offer, direction, source, state: 'offered', live: true, lifetime: new AbortController(),
      hash: createFileIntegrity(offer.sizeBytes), sink: null, writtenBytes: 0, sentBytes: 0, receivedBytes: 0,
      limitBytes: 0, windowBytes: FILE_WINDOW_BYTES_MIN, bufferLimitBytes: FILE_BUFFER_BYTES_INITIAL, digest: null, reservation,
      tasks: { integrity: null, pump: null, read: null, writer: null, opening: null, closing: null }, cleanup: null,
      timer: null, tailTimer: null, progressTimer: null, adaptTimer: null, yieldTimer: null, yieldChannel: null, wake: null,
      currentRead: null, nextRead: null, readOffset: 0, queue: [], queueBytes: 0, flush: false,
      waitReason: null, waitAtMs: now, creditWaitMs: 0, bufferWaitMs: 0, sampleAtMs: now,
      creditSamples: 0, lastWindowAtMs: -Infinity, lastPublishedAtMs: now, progressAtMs: now,
      pressureSamples: 0, sampleWrittenBytes: 0, creditPaused: false, finalizationDeadlineAtMs: null };
    const initializing = track(t, 'integrity', () => t.hash.ready);
    void initializing.catch((error) => failed(t, error));
    watch(t);
    return t;
  }
  function track<T>(t: Transfer, kind: TaskKind, work: () => Promise<T>, acquired?: (value: T) => void): Promise<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const operation = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    t.tasks[kind] = operation;
    try { Promise.resolve(work()).then((value) => {
      try { acquired?.(value); resolve(value); } catch (error) { reject(error); }
    }, reject); }
    catch (error) { reject(error); }
    void operation.then(() => { if (t.tasks[kind] === operation) t.tasks[kind] = null; },
      (error) => {
        // A failed preparation may still own resources. Keep that rejected
        // task until retire captures it, even when it settles before accept's
        // failure handler (rather than after an external cancellation).
        if (kind === 'opening' && error instanceof AggregateError) return;
        if (t.tasks[kind] === operation) t.tasks[kind] = null;
      });
    return operation;
  }
  function wait(t: Transfer, reason: Transfer['waitReason'], yieldTask = false): Promise<void> {
    t.waitReason = reason; t.waitAtMs = performance.now();
    return new Promise((resolve) => {
      t.wake = () => {
        const elapsed = performance.now() - t.waitAtMs;
        if (t.waitReason === 'credit') t.creditWaitMs += elapsed;
        if (t.waitReason === 'buffer') t.bufferWaitMs += elapsed;
        t.waitReason = null; t.wake = null; clearYield(t); resolve();
      };
      if (yieldTask) {
        if (typeof MessageChannel === 'function') {
          const mc = t.yieldChannel = new MessageChannel();
          mc.port1.onmessage = () => t.wake?.();
          mc.port2.postMessage(null);
        } else t.yieldTimer = setTimeout(() => t.wake?.(), 0);
      }
      if (!active(t)) t.wake();
    });
  }
  function startRead(t: Transfer): void {
    if (!active(t) || t.tasks.read || t.nextRead || t.readOffset >= t.offer.sizeBytes) return;
    const offset = t.readOffset;
    const readBytes = Math.floor(READ_BYTES_MAX / t.offer.chunkBytes) * t.offer.chunkBytes;
    const length = Math.min(readBytes, t.offer.sizeBytes - offset);
    t.readOffset += length;
    const operation = track(t, 'read', () => t.source!.slice(offset, offset + length).arrayBuffer(), (buffer) => {
      if (!active(t)) return;
      if (buffer.byteLength !== length) throw invalid();
      t.nextRead = new Uint8Array(buffer);
    });
    void operation.then(() => t.wake?.(), (error) => failed(t, error, 'source-read'));
  }
  function adapt(t: Transfer): void {
    if (!active(t) || t.state !== 'transferring') return;
    t.adaptTimer = setTimeout(() => {
      t.adaptTimer = null;
      if (!active(t) || t.state !== 'transferring') return;
      const now = performance.now(), elapsed = now - t.sampleAtMs;
      if (t.direction === 'receive') {
        const pendingBytes = t.receivedBytes - t.writtenBytes;
        const stalledWrite = t.tasks.writer !== null && t.writtenBytes === t.sampleWrittenBytes;
        const pressure = pendingBytes >= t.windowBytes / 2 || (pendingBytes > 0 && stalledWrite);
        t.pressureSamples = pressure ? Math.min(2, t.pressureSamples + 1) : 0;
        t.sampleWrittenBytes = t.writtenBytes;
        if (pressure) t.reservation?.cancelGrowth();
        if (t.pressureSamples >= 2) {
          t.creditPaused = true;
          t.windowBytes = Math.max(FILE_WINDOW_BYTES_MIN, t.windowBytes / 2);
          try { ack(t); } catch (error) { stop(error); return; }
        }
        adapt(t);
        return;
      }
      const credit = t.creditWaitMs + (t.waitReason === 'credit' ? now - t.waitAtMs : 0);
      const buffer = t.bufferWaitMs + (t.waitReason === 'buffer' ? now - t.waitAtMs : 0);
      t.creditSamples = credit >= elapsed / 4 && buffer < elapsed / 4 ? t.creditSamples + 1 : 0;
      t.creditWaitMs = t.bufferWaitMs = 0; t.sampleAtMs = now; t.waitAtMs = now;
      if (t.creditSamples >= 2 && t.windowBytes < FILE_WINDOW_BYTES_MAX) {
        try { control({ version, type: 'file-window', transferId: t.offer.transferId, windowBytes: t.windowBytes * 2 }, t); }
        catch (error) { stop(error); return; }
        t.creditSamples = 0;
      }
      adapt(t);
    }, 500);
  }
  async function pump(t: Transfer): Promise<void> {
    try {
      await t.hash.ready;
      let turnBytes = 0, turnAtMs = performance.now();
      let wire: ArrayBuffer | null = null;
      while (active(t)) {
        flushControls();
        if (t.sentBytes === t.offer.sizeBytes) {
          if (t.writtenBytes !== t.offer.sizeBytes) { await wait(t, 'credit'); turnBytes = 0; turnAtMs = performance.now(); continue; }
          t.digest = t.hash.finish(); t.state = 'waiting-delivered'; clearTimer(t, 'adaptTimer');
          t.finalizationDeadlineAtMs = performance.now() + fileFinalizationTimeoutMs(t.offer.sizeBytes, 'send');
          control({ version, type: 'file-end', transferId: t.offer.transferId, sizeBytes: t.offer.sizeBytes, sha256: t.digest }, t);
          watch(t); publish(t); return;
        }
        const length = Math.min(t.offer.chunkBytes, t.offer.sizeBytes - t.sentBytes);
        if (t.sentBytes + length > t.limitBytes) { await wait(t, 'credit'); turnBytes = 0; turnAtMs = performance.now(); continue; }
        if (channel.bufferedAmount + length + FILE_CHUNK_HEADER_BYTES > t.bufferLimitBytes || controls.size) {
          await wait(t, 'buffer'); turnBytes = 0; turnAtMs = performance.now(); continue;
        }
        if (!t.currentRead) {
          if (!t.nextRead) { startRead(t); await wait(t, null); turnBytes = 0; turnAtMs = performance.now(); continue; }
          t.currentRead = t.nextRead; t.nextRead = null; startRead(t);
        }
        if (turnBytes > 0 && (turnBytes + length > 256 * 1024 || performance.now() - turnAtMs >= 4)) {
          await wait(t, null, true); turnBytes = 0; turnAtMs = performance.now(); continue;
        }
        const offsetInRead = t.sentBytes % (Math.floor(READ_BYTES_MAX / t.offer.chunkBytes) * t.offer.chunkBytes);
        const bytes = t.currentRead.subarray(offsetInRead, offsetInRead + length);
        wire ??= encodeFileChunk(t.offer.transferId, t.sentBytes, bytes);
        if (!send(wire)) { await wait(t, 'buffer'); turnBytes = 0; turnAtMs = performance.now(); continue; }
        t.hash.update(t.sentBytes, bytes);
        wire = null;
        t.sentBytes += length; watch(t); turnBytes += length;
        if (offsetInRead + length === t.currentRead.byteLength) t.currentRead = null;
      }
    } catch (error) { failed(t, error, 'source-transfer'); }
  }
  function offer(file: File, identity?: FileSourceIdentity): string {
    if (catalog) throw unavailable();
    if (!ready() || cleanupFailure || outgoing) throw unavailable();
    const fields = { type: 'file-offer' as const, transferId: crypto.randomUUID(), name: file.name,
      sizeBytes: file.size, mediaType: file.type, chunkBytes: frameLimit() - FILE_CHUNK_HEADER_BYTES };
    if (version === 4 && !identity) throw invalid();
    const frame: FileOffer = version === 4 ? { ...fields, version: 4, sourceId: identity!.sourceId,
      sourceSlot: identity!.sourceSlot, sourceRevision: identity!.sourceRevision, sourceGeneration: generation!,
      requestId: identity!.requestId, requestSequence: identity!.requestSequence, requestGeneration: identity!.requestGeneration }
      : { ...fields, version: 3 };
    return startOffer(file, frame);
  }
  function contentRequest(frame: Extract<FileOffer, { version: 5 }>): Readonly<FileContentRequest> {
    const { transferId, chunkBytes, ...fields } = frame;
    return Object.freeze({ ...fields, type: 'file-source-request' });
  }
  function offerContent(file: File, request: Readonly<FileContentRequest>): string {
    if (!content || !canStartContent() || outgoing) throw unavailable();
    if (!content.canOffer(request) || !sameFileCatalogMetadata(request, { sourceId: request.sourceId,
      name: file.name, sizeBytes: file.size, mediaType: file.type })) throw invalid();
    return startOffer(file, { version: 5, type: 'file-offer', transferId: crypto.randomUUID(),
      sourceId: request.sourceId, sourceGeneration: request.sourceGeneration, sourceSequence: request.sourceSequence,
      name: request.name, sizeBytes: request.sizeBytes, mediaType: request.mediaType,
      requestId: request.requestId, requestSequence: request.requestSequence, requestGeneration: request.requestGeneration,
      chunkBytes: frameLimit() - FILE_CHUNK_HEADER_BYTES });
  }
  function startOffer(file: File, frame: FileOffer): string {
    encodeFileControl(frame);
    if (frame.version === 5 && (!canStartContent() || outgoing)) throw unavailable();
    const reservation = fileResources.reserve(FILE_INTEGRITY_STATE_BYTES + 2 * READ_BYTES_MAX + FILE_BUFFER_BYTES_MAX + FILE_FRAME_BYTES_MAX + 32 * 1024);
    if (!reservation) throw new DOMException('File memory budget is in use', 'FileBudgetError');
    const t = outgoing = make(Object.freeze(frame), 'send', file, reservation);
    transferring = true;
    try {
      if (frame.version === 5) content!.responded(contentRequest(frame));
      if (!active(t)) throw unavailable();
      control(frame, t); publish(t);
    }
    catch (error) { failed(t, error); throw error; }
    return frame.transferId;
  }
  function cancelContent(request: Readonly<FileContentRequest>, direction: 'send' | 'receive'): Promise<void> {
    const t = direction === 'send' ? outgoing : incoming;
    return t?.offer.version === 5 && sameFileContentRequest(t.offer, request) ? retire(t, 'cancelled', true) : Promise.resolve();
  }
  function closeSource(source: Readonly<FileCatalogSource>, direction: 'send' | 'receive'): void {
    content?.close(source, direction);
    const t = direction === 'send' ? outgoing : incoming;
    if (t?.offer.version === 5 && sameFileCatalogIdentity(t.offer, source)) observe(retire(t, 'cancelled', true));
  }
  function receiveCapacity(t: Transfer, windowBytes = t.windowBytes, issuedLimit = t.limitBytes): number {
    return Math.max(Math.min(t.offer.sizeBytes, windowBytes), issuedLimit - t.writtenBytes);
  }
  function receiveReservation(t: Transfer, windowBytes: number, issuedLimit = t.limitBytes): number {
    const capacity = receiveCapacity(t, windowBytes, issuedLimit);
    // 2x capacity covers queued frame payload/backings. Three write bounds cover
    // the session batch, sink copy and one transferable-stream block under backpressure.
    return FILE_INTEGRITY_STATE_BYTES + 2 * capacity + 3 * FILE_SINK_WRITE_BYTES_MAX + (Math.ceil(capacity / t.offer.chunkBytes) + 2) * 64 + 32 * 1024;
  }
  function accept(transferId: string, factory: FileSinkFactory = (offered, signal) => openFileDownload(offered.name, offered.sizeBytes, signal)): Promise<void> {
    const t = incoming;
    if (!ready() || !t || t.offer.transferId !== transferId || !active(t) || t.state !== 'offered') return Promise.reject(unavailable());
    if (t.offer.version === 5 && !canStartContent()) return Promise.reject(unavailable());
    if (!t.reservation?.resize(receiveReservation(t, t.windowBytes))) return Promise.reject(new DOMException('File memory budget is in use', 'FileBudgetError'));
    t.state = 'opening';
    // Reserve synchronously, then start the download sink in the same user action.
    const opened = track(t, 'opening', () => factory(t.offer, t.lifetime.signal), (sink) => { t.sink = sink; });
    const operation = (async () => {
      let stage: FileErrorStage = 'receive-prepare';
      try {
        await opened;
        stage = 'receive-verify';
        await t.hash.ready;
        if (!active(t)) return;
        // Preparation may span another peer's cleanup. The sink is ours now:
        // retire it through the normal cancellation and cleanup path on denial.
        if (t.offer.version === 5 && !canStartContent()) {
          stage = 'receive-accept';
          throw new DOMException('File cleanup capacity is in use', 'FileBudgetError');
        }
        t.state = 'transferring'; t.limitBytes = Math.min(t.offer.sizeBytes, t.windowBytes);
        stage = 'receive-transfer';
        control({ version, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: t.limitBytes }, t);
        watch(t); publish(t); adapt(t);
      } catch (error) { failed(t, error, stage); throw error; }
    })();
    observe(operation); publish(t); return operation;
  }
  function reject(transferId: string, reason: 'declined' | 'unsupported' = 'declined'): Promise<void> {
    const t = incoming;
    if (!t || t.offer.transferId !== transferId || !active(t) || t.state !== 'offered') return Promise.reject(unavailable());
    try { control({ version, type: 'file-reject', transferId, reason }, t); }
    catch (error) { failed(t, error); return t.cleanup!; }
    return retire(t, 'rejected');
  }
  function cancel(transferId: string): Promise<void> {
    const t = [incoming, outgoing].find((value) => value?.offer.transferId === transferId);
    return t ? retire(t, 'cancelled', true) : Promise.resolve();
  }
  function ack(t: Transfer): void {
    if (t.creditPaused && t.receivedBytes - t.writtenBytes <= t.windowBytes / 4) {
      t.creditPaused = false; t.pressureSamples = 0;
    }
    const limitBytes = t.creditPaused ? t.limitBytes
      : Math.max(t.limitBytes, Math.min(t.offer.sizeBytes, t.writtenBytes + t.windowBytes));
    if (!t.reservation?.resize(receiveReservation(t, t.windowBytes, limitBytes))) throw invalid();
    t.limitBytes = limitBytes;
    control({ version, type: 'file-ack', transferId: t.offer.transferId,
      writtenBytes: t.writtenBytes, sendLimitBytes: t.limitBytes }, t);
  }
  async function write(t: Transfer): Promise<void> {
    let stage: FileErrorStage = 'receive-write';
    try {
      while (active(t) && t.queueBytes && (t.flush || t.queueBytes >= FILE_SINK_WRITE_BYTES_MAX)) {
        clearTimer(t, 'tailTimer');
        const length = Math.min(FILE_SINK_WRITE_BYTES_MAX, t.queueBytes);
        const bytes = new Uint8Array(length);
        let position = 0;
        while (position < length) {
          const first = t.queue[0];
          const count = Math.min(length - position, first.bytes.byteLength - first.position);
          bytes.set(first.bytes.subarray(first.position, first.position + count), position);
          first.position += count; position += count;
          if (first.position === first.bytes.byteLength) t.queue.shift();
        }
        t.queueBytes -= length;
        await t.sink!.write(t.writtenBytes, bytes);
        if (!active(t)) return;
        stage = 'receive-verify';
        t.hash.update(t.writtenBytes, bytes);
        t.writtenBytes += length;
        stage = 'receive-transfer'; ack(t); progress(t); stage = 'receive-write';
      }
    } catch (error) { failed(t, error, stage); }
  }
  function scheduleWrite(t: Transfer): void {
    if (!active(t) || !t.queueBytes) return;
    if (t.receivedBytes === t.offer.sizeBytes) t.flush = true;
    if (t.tasks.writer) return;
    if (t.flush || t.queueBytes >= FILE_SINK_WRITE_BYTES_MAX) {
      const operation = track(t, 'writer', () => write(t));
      void operation.then(() => {
        if (!active(t)) return;
        t.flush = false; scheduleWrite(t);
      });
    } else if (t.tailTimer === null) t.tailTimer = setTimeout(() => {
      t.tailTimer = null; t.flush = true; scheduleWrite(t);
    }, 10);
  }
  async function finish(t: Transfer, frame: Extract<FileControl, { type: 'file-end' | 'file-delivered' }>): Promise<void> {
    let stage: FileErrorStage = 'receive-verify';
    try {
      t.digest = t.hash.finish(frame.sha256); t.state = 'delivering';
      t.finalizationDeadlineAtMs = performance.now() + fileFinalizationTimeoutMs(t.offer.sizeBytes, 'receive');
      t.reservation?.cancelGrowth(); publish(t);
      if (!active(t)) return;
      stage = 'receive-close';
      const delivered = await t.sink!.close();
      if (!active(t)) return;
      if (delivered.sizeBytes !== t.offer.sizeBytes) throw invalid();
      stage = 'receive-transfer';
      control({ version, type: 'file-delivered', transferId: t.offer.transferId, sizeBytes: delivered.sizeBytes, sha256: t.digest }, t,
        () => observe(retire(t, 'delivered')));
    } catch (error) {
      failed(t, error, stage);
    }
  }
  function handshake(): void {
    if (!ready()) return;
    if (helloTimer !== null) clearTimeout(helloTimer);
    helloTimer = null; callbacks.capability?.(true);
  }
  function receive(data: unknown): void {
    if (disposed || stopped) return;
    try {
      if (typeof data !== 'string') {
        if (!ready()) throw invalid();
        const chunk = decodeFileChunk(data as ArrayBuffer);
        const t = incoming;
        if (!t || !active(t) || chunk.transferId !== t.offer.transferId) {
          if (t && active(t) && !retiredIds.includes(chunk.transferId)) throw invalid();
          return;
        }
        const remaining = t.offer.sizeBytes - t.receivedBytes;
        const capacity = receiveCapacity(t);
        if (t.state !== 'transferring' || chunk.offsetBytes !== t.receivedBytes
          || chunk.bytes.byteLength !== Math.min(t.offer.chunkBytes, remaining)
          || chunk.bytes.byteLength > t.limitBytes - t.receivedBytes
          || t.queue.length >= Math.ceil(capacity / t.offer.chunkBytes) + 2
          || chunk.bytes.byteLength > capacity - (t.receivedBytes - t.writtenBytes)) throw invalid();
        t.queue.push({ bytes: chunk.bytes, position: 0 }); t.queueBytes += chunk.bytes.byteLength;
        t.receivedBytes += chunk.bytes.byteLength; watch(t); scheduleWrite(t); return;
      }
      const frame = decodeFileControl(data, protocolVersion);
      if (frame.type === 'file-hello') {
        if (frame.version === 4 || frame.version === 5) {
          if (helloReceived) {
            if (remoteGeneration !== frame.generation) throw invalid();
            return;
          }
          remoteGeneration = frame.generation;
        } else {
          if (transferring) throw invalid();
          if (helloReceived) return;
        }
        helloReceived = true; handshake(); return;
      }
      if (!ready()) throw invalid();
      if (frame.type === 'file-source-add' || frame.type === 'file-source-close' || frame.type === 'file-source-ack') {
        if (!catalog) throw invalid();
        catalog.receive(frame); return;
      }
      if (frame.type === 'file-source-request' || frame.type === 'file-source-reject' || frame.type === 'file-source-cancel') {
        if (frame.version === 5) { if (!content) throw invalid(); content.receive(frame); return; }
        if (sourceRequests?.version !== 4) throw invalid();
        sourceRequests.control(frame); return;
      }
      if (frame.type === 'file-offer') {
        frameLimit();
        if (frame.version === 5 && incoming?.offer.transferId === frame.transferId) {
          if (incoming.offer.version !== 5 || !sameFileContentRequest(incoming.offer, frame)
            || incoming.offer.chunkBytes !== frame.chunkBytes) throw invalid();
          return;
        }
        if (frame.version === 4 && incoming?.offer.transferId === frame.transferId) return;
        if (outgoing?.offer.transferId === frame.transferId || incoming?.offer.transferId === frame.transferId) throw invalid();
        if (incoming) { control({ version, type: 'file-reject', transferId: frame.transferId, reason: 'busy' }); return; }
        if (frame.version === 5 && (!content || !content.consumeOffer(frame))) {
          control({ version, type: 'file-reject', transferId: frame.transferId, reason: 'declined' }); return;
        }
        const reservation = frame.version === 5 && !canStartContent() ? null : fileResources.reserve(FILE_INTEGRITY_STATE_BYTES);
        if (!reservation) {
          control({ version, type: 'file-reject', transferId: frame.transferId, reason: 'busy' });
          if (frame.version === 5) content!.offered(frame, 'busy');
          return;
        }
        if (frame.version === 4) {
          let admitted: boolean;
          try { admitted = sourceRequests?.version === 4 && sourceRequests.offered(frame); }
          catch (error) { reservation.release(); throw error; }
          if (!ready()) { reservation.release(); return; }
          if (!admitted) {
            reservation.release();
            control({ version, type: 'file-reject', transferId: frame.transferId, reason: 'declined' }); return;
          }
        }
        transferring = true; incoming = make(frame, 'receive', null, reservation);
        const admitted = incoming;
        if (frame.version === 5) content!.offered(frame);
        if (active(admitted)) publish(admitted);
        return;
      }
      const t = [incoming, outgoing].find((value) => value?.offer.transferId === frame.transferId);
      if (!t || !active(t)) {
        if (frame.type === 'file-ack' && outgoing && active(outgoing) && !retiredIds.includes(frame.transferId)) throw invalid();
        return;
      }
      if (frame.type === 'file-cancel') { observe(retire(t, frame.reason === 'cancelled' ? 'cancelled' : 'failed')); return; }
      if (t.direction === 'send') {
        if (frame.type === 'file-accept' && t.state === 'offered') {
          if (frame.sendLimitBytes > t.offer.sizeBytes) throw invalid();
          setBufferLimit(t, FILE_BUFFER_BYTES_INITIAL);
          t.limitBytes = frame.sendLimitBytes; t.state = 'transferring'; watch(t); publish(t); adapt(t);
          observe(track(t, 'pump', () => pump(t)));
        } else if (frame.type === 'file-reject' && t.state === 'offered') observe(retire(t, 'rejected'));
        else if (frame.type === 'file-ack' && (t.state === 'transferring' || t.state === 'waiting-delivered')) {
          if (frame.writtenBytes < t.writtenBytes || frame.writtenBytes > t.sentBytes || frame.sendLimitBytes < t.limitBytes
            || frame.sendLimitBytes < t.sentBytes || frame.sendLimitBytes > t.offer.sizeBytes) throw invalid();
          if (frame.writtenBytes === t.writtenBytes && frame.sendLimitBytes === t.limitBytes) return;
          if (t.state !== 'transferring') throw invalid();
          if (frame.writtenBytes > t.writtenBytes && t.bufferLimitBytes < FILE_BUFFER_BYTES_MAX) {
            setBufferLimit(t, t.bufferLimitBytes * 2);
          }
          t.writtenBytes = frame.writtenBytes; t.limitBytes = frame.sendLimitBytes;
          const windowBytes = frame.sendLimitBytes - frame.writtenBytes;
          while (t.windowBytes > FILE_WINDOW_BYTES_MIN && windowBytes < t.windowBytes) t.windowBytes /= 2;
          if (windowBytes >= t.windowBytes * 2) t.windowBytes = Math.min(FILE_WINDOW_BYTES_MAX, t.windowBytes * 2);
          progress(t); t.wake?.();
        } else if (frame.type === 'file-delivered' && t.state === 'waiting-delivered'
          && frame.sizeBytes === t.offer.sizeBytes && frame.sha256 === t.digest) observe(retire(t, 'delivered'));
        else throw invalid();
      } else if (frame.type === 'file-window' && t.state === 'transferring') {
        const now = performance.now();
        if (now - t.lastWindowAtMs < 500) return;
        t.lastWindowAtMs = now;
        const canGrow = () => active(t) && t.state === 'transferring' && frame.windowBytes === t.windowBytes * 2
          && !t.creditPaused && t.pressureSamples === 0
          && t.receivedBytes - t.writtenBytes <= t.windowBytes / 4;
        if (canGrow()) t.reservation?.requestGrowth(receiveReservation(t, frame.windowBytes), canGrow, () => {
          t.windowBytes = frame.windowBytes;
          try { ack(t); } catch (error) { stop(error); }
        });
        ack(t);
      } else if (frame.type === 'file-end' && t.state === 'transferring' && !t.tasks.writer
        && t.queueBytes === 0 && t.writtenBytes === t.offer.sizeBytes && frame.sizeBytes === t.offer.sizeBytes) {
        observe(track(t, 'closing', () => finish(t, frame)));
      } else throw invalid();
    } catch (error) {
      stop(error, undefined, error instanceof FileProtocolVersionError ? 'version-mismatch'
        : error instanceof DOMException && error.name === 'DataError' ? 'invalid-frame' : 'channel-unavailable');
    }
  }
  function stop(error?: unknown, sendingOwner?: Transfer, reason: FileChannelFailureReason = 'channel-unavailable'): void {
    if (stopped) return;
    stopped = true; stopReason = reason;
    for (const t of [incoming, outgoing]) if (t && t.live) {
      observe(retire(t, 'failed', false, error instanceof Error ? error.name : 'NetworkError',
        t === sendingOwner ? (t.direction === 'receive' ? 'receive-transfer' : 'source-transfer') : undefined, reason));
    }
    controls.clear();
    if (helloTimer !== null) clearTimeout(helloTimer);
    if (retryTimer !== null) clearTimeout(retryTimer);
    helloTimer = retryTimer = null;
    controlReservation?.release();
    content?.dispose();
    catalog?.dispose();
    if (!disposed) callbacks.capability?.(false, reason);
    try { channel.close(); } catch { /* Closing an already closed channel is harmless. */ }
  }
  function dispose(): Promise<void> {
    if (disposePromise) return disposePromise;
    let resolve!: () => void, reject!: (error: unknown) => void;
    disposePromise = new Promise<void>((yes, no) => { resolve = yes; reject = no; }); observe(disposePromise);
    const transfers = [incoming, outgoing].filter((t): t is Transfer => t !== null);
    disposed = true; listening.abort();
    const cleanups = transfers.map((t) => retire(t, 'cancelled'));
    stop();
    void Promise.allSettled([...cleanups, cleanupFailure]).then((results) => {
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }).then(resolve, reject);
    return disposePromise;
  }
  function open(): void {
    if (disposed || stopped || helloSent || helloTimer !== null) return;
    if (!controlReservation) { stop(unavailable(), undefined, 'resource-busy'); return; }
    helloTimer = setTimeout(() => stop(new DOMException('File handshake timed out', 'TimeoutError'), undefined, 'handshake-timeout'), HELLO_TIMEOUT_MS);
    try { control(protocolVersion >= 4 ? { version: protocolVersion as 4 | 5, type: 'file-hello', generation: generation! }
      : { version: 3, type: 'file-hello' }, undefined, () => { helloSent = true; handshake(); }); }
    catch (error) { stop(error); }
  }
  channel.binaryType = 'arraybuffer'; channel.bufferedAmountLowThreshold = FILE_BUFFER_BYTES_LOW;
  channel.addEventListener('message', (event) => receive(event.data), { signal: listening.signal });
  channel.addEventListener('open', open, { signal: listening.signal });
  channel.addEventListener('bufferedamountlow', () => { flushControls(); outgoing?.wake?.(); }, { signal: listening.signal });
  channel.addEventListener('close', () => stop(undefined, undefined, 'channel-closed'), { signal: listening.signal });
  channel.addEventListener('error', () => stop(undefined, undefined, 'channel-error'), { signal: listening.signal });
  if (channel.readyState === 'open') open();
  function sendSourceControl(frame: FileSourceRequest): () => void {
    if (sourceRequests?.version !== 4 || !ready()) throw unavailable();
    try { control(frame); } catch (error) { stop(error); throw error; }
    const key = `${frame.requestId}:${frame.type}`;
    const pending = controls.get(key);
    return () => { if (pending && controls.get(key) === pending) controls.delete(key); };
  }
  return { offer, accept, reject, cancel, sendSourceControl,
    content: content ? { canStart: canStartContent, request: content.request, cancel: content.cancel, offer: offerContent, reject: content.reject } : null,
    catalog: catalog ? { publish: catalog.publish, close: catalog.close, cancelPending: catalog.cancelPending, forgetRemote: catalog.forgetRemote,
      get busy() { return catalog.busy; }, get localSources() { return catalog.localSources; },
      get remoteSources() { return catalog.remoteSources; } } : null,
    disconnect: () => stop(undefined, undefined, 'connection-interrupted'), dispose,
    hasTransfer: (transferId: string): boolean => [incoming, outgoing].some((t) => t?.offer.transferId === transferId),
    get ready() { return ready(); },
    get generations() { return ready() && generation && remoteGeneration ? { local: generation, remote: remoteGeneration } : null; } };
}
