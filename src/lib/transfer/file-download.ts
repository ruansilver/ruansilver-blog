import { FILE_SINK_WRITE_BYTES_MAX } from './file-sink';

export { FILE_SINK_WRITE_BYTES_MAX as FILE_DOWNLOAD_WRITE_BYTES_MAX } from './file-sink';
export type FileDownload = {
  readonly state: 'open' | 'delivered' | 'aborted' | 'failed';
  readonly writtenBytes: number;
  write(offsetBytes: number, bytes: Uint8Array): Promise<void>;
  // Byte delivery to the browser, never a final file-system receipt.
  close(): Promise<{ sizeBytes: number }>;
  abort(): Promise<void>;
};

export type FileDownloadErrorStage = 'download-capability' | 'download-slot' | 'download-worker-register'
  | 'download-worker-activate' | 'download-stream-register' | 'download-consume';
class FileDownloadPreparationError extends Error {
  constructor(readonly stage: FileDownloadErrorStage, cause: unknown) {
    super('File download preparation failed', { cause });
    this.name = cause instanceof Error ? cause.name : 'Error';
  }
}
class FileDownloadCleanupError extends AggregateError {
  constructor(error: unknown, cleanupError: unknown) {
    super([error, cleanupError], 'Download cleanup failed', { cause: error });
  }
}
// Read only this module's operation error; keep the aggregate itself intact
// for callers that own failed cleanup. Unrelated aggregates stay opaque.
export function fileDownloadErrorName(error: unknown): string {
  if (error instanceof FileDownloadCleanupError) return fileDownloadErrorName(error.cause);
  return error instanceof Error ? error.name : 'Error';
}
function preparationError(stage: FileDownloadErrorStage, error: unknown): unknown {
  if (error instanceof FileDownloadPreparationError || error instanceof AggregateError
    || (error instanceof Error && error.name === 'AbortError')) return error;
  return new FileDownloadPreparationError(stage, error);
}
// Only errors created here carry local preparation evidence. AggregateError
// remains intact because session/request cleanup treats it as an owned failure.
export function fileDownloadErrorStage(error: unknown): FileDownloadErrorStage | undefined {
  if (error instanceof FileDownloadPreparationError) return error.stage;
  if (error instanceof AggregateError) return fileDownloadErrorStage(error.errors[0]);
  return undefined;
}

const DOWNLOAD_SCOPE = '/transfer/download/';
const OPEN_TIMEOUT_MS = 15_000;
const FRAME_COUNT_MAX = 6;
type FrameSlot = { frame: HTMLIFrameElement; busy: boolean };
// A download navigation must survive producer close. Reuse a bounded document
// pool instead of removing a frame while Chrome is still finalizing its file.
const frames: FrameSlot[] = [];
let preparing: Promise<ServiceWorker> | null = null;
const abortError = () => new DOMException('File download cancelled', 'AbortError');
const stateError = () => new DOMException('File download is not open', 'InvalidStateError');

function waitFor<T>(promise: Promise<T>, signal?: AbortSignal, timeout = true): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = timeout ? setTimeout(() => finish(new DOMException('Download worker did not respond', 'TimeoutError')), OPEN_TIMEOUT_MS) : undefined;
    const onAbort = () => finish(abortError());
    const finish = (error?: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve(value!);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    promise.then(value => finish(undefined, value), finish);
  });
}

// May be warmed while entering a room. It never starts a download or changes
// the page's controller: the registration only controls virtual download URLs.
export function prepareFileDownload(): Promise<void> {
  return downloadWorker().then(() => undefined);
}

function checkCapability(): void {
  if (!window.isSecureContext || !navigator.serviceWorker || typeof TransformStream !== 'function'
    || typeof MessageChannel !== 'function' || typeof crypto.randomUUID !== 'function') {
    throw preparationError('download-capability', new DOMException('Streaming downloads are unavailable', 'NotSupportedError'));
  }
}

function downloadWorker(): Promise<ServiceWorker> {
  try { checkCapability(); } catch (error) { return Promise.reject(error); }
  if (!preparing) {
    preparing = waitFor(Promise.resolve().then(() => navigator.serviceWorker.register(`${DOWNLOAD_SCOPE}worker.js`,
      { scope: DOWNLOAD_SCOPE, updateViaCache: 'none' })))
      .catch(error => { throw preparationError('download-worker-register', error); })
      .then(registration => new Promise<ServiceWorker>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => finish(new DOMException('Download worker activation timed out', 'TimeoutError')), OPEN_TIMEOUT_MS);
        const observed = new Set<ServiceWorker>();
        const finish = (error?: unknown, worker?: ServiceWorker) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer); registration.removeEventListener('updatefound', check);
          for (const item of observed) item.removeEventListener('statechange', check);
          if (error) reject(preparationError('download-worker-activate', error)); else resolve(worker!);
        };
        const check = () => {
          const worker = registration.active;
          if (worker?.state === 'activated') { finish(undefined, worker); return; }
          for (const item of [registration.installing, registration.waiting, worker]) {
            if (item && !observed.has(item)) { observed.add(item); item.addEventListener('statechange', check); }
          }
        };
        registration.addEventListener('updatefound', check); check();
      }));
    void preparing.catch(() => { preparing = null; });
  }
  return preparing.then(worker => {
    if (worker.state === 'redundant') { preparing = null; return downloadWorker(); }
    return worker;
  });
}

function acquireFrame(): FrameSlot {
  let slot = frames.find(item => !item.busy);
  if (!slot) {
    if (frames.length >= FRAME_COUNT_MAX) throw preparationError('download-slot', new DOMException('Too many active file downloads', 'QuotaExceededError'));
    const frame = document.createElement('iframe');
    frame.hidden = true; frame.setAttribute('aria-hidden', 'true'); frame.tabIndex = -1;
    frame.dataset.transferDownload = '';
    slot = { frame, busy: false }; frames.push(slot);
  }
  slot.busy = true;
  return slot;
}

export async function openFileDownload(suggestedName: string, sizeBytes: number, signal: AbortSignal): Promise<FileDownload> {
  if (signal.aborted) throw abortError();
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) throw new RangeError('Invalid file size');
  if (typeof suggestedName !== 'string') throw new TypeError('Invalid file name');
  checkCapability();
  const normalized = suggestedName.toWellFormed().replace(/[/\\\u0000-\u001f\u007f]/g, '_').trim().slice(0, 255).toWellFormed();
  const name = !normalized || /^\.+$/.test(normalized) ? 'download.bin' : normalized;
  const slot = acquireFrame();
  let transform!: TransformStreamDefaultController<Uint8Array<ArrayBuffer>>;
  const stream = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    start(controller) { transform = controller; },
  });
  const writer = stream.writable.getWriter();
  let worker: ServiceWorker | null = null;
  let port: MessagePort | null = null;
  let state: FileDownload['state'] = 'open';
  let writtenBytes = 0;
  let busy = false;
  let pending: Promise<unknown> | null = null;
  let cleaning: Promise<void> | null = null;
  let closing: Promise<{ sizeBytes: number }> | null = null;
  let detached = false;
  const token = crypto.randomUUID();
  const active = () => {
    if (state === 'aborted' || signal.aborted) throw abortError();
    if (state !== 'open') throw stateError();
  };
  const detach = () => {
    if (detached) return;
    detached = true;
    signal.removeEventListener('abort', onAbort); window.removeEventListener('pagehide', onAbort);
    worker?.removeEventListener('statechange', onWorkerState);
    try { worker?.postMessage({ version: 1, type: 'remove', token }); } catch { /* The writer still owns cancellation. */ }
    port?.close(); port = null;
  };
  const release = () => { writer.releaseLock(); slot.busy = false; };
  function cleanup(): Promise<void> {
    if (!cleaning) {
      detach();
      // Revoke the cancelled navigation before reusing its slot. Otherwise a
      // late response can spend the next trusted click's download allowance.
      slot.frame.src = 'about:blank';
      const started = pending;
      cleaning = (async () => {
        try {
          // Writable abort alone waits for an in-flight write. Error both sides
          // first so cancellation also settles when the browser stops reading.
          transform.error(abortError());
          await writer.closed.catch(() => { /* Expected stream error also clears queued payload. */ });
          await started?.catch(() => {});
        } finally { release(); }
      })();
    }
    return cleaning;
  }
  function abort(): Promise<void> {
    if (state === 'delivered') return Promise.resolve();
    if (state === 'open') state = 'aborted';
    return cleanup();
  }
  function onAbort(): void { void abort().catch(() => { /* Explicit abort observes cleanup failure. */ }); }
  function onWorkerState(): void {
    if (worker?.state === 'redundant' && state === 'open') {
      state = 'failed'; void cleanup().catch(() => {});
    }
  }
  async function failed(error: unknown): Promise<never> {
    error ??= new DOMException('Browser cancelled the file download', 'AbortError');
    if (state === 'open') state = 'failed';
    try { await cleanup(); }
    catch (cleanupError) { throw new FileDownloadCleanupError(error, cleanupError); }
    throw error;
  }
  async function track<T>(operation: Promise<T>): Promise<T> {
    pending = operation;
    try { return await operation; }
    finally { if (pending === operation) pending = null; }
  }
  // Browser cancellation can precede the next application write.
  void writer.closed.catch(() => {
    if (state === 'open') { state = 'failed'; void cleanup().catch(() => {}); }
  });
  signal.addEventListener('abort', onAbort, { once: true });
  window.addEventListener('pagehide', onAbort, { once: true });
  let preparationStage: FileDownloadErrorStage = 'download-worker-register';
  try {
    // Shared warmup owns registration/activation deadlines. This caller only
    // races cancellation, so activation cannot be mislabelled as registration.
    worker = await waitFor(downloadWorker(), signal, false); active();
    preparationStage = 'download-stream-register';
    worker.addEventListener('statechange', onWorkerState);
    const channel = new MessageChannel(); port = channel.port1;
    let registered!: () => void, consumed!: () => void;
    let rejectRegistered!: (error: unknown) => void, rejectConsumed!: (error: unknown) => void;
    const registration = new Promise<void>((resolve, reject) => { registered = resolve; rejectRegistered = reject; });
    const consumption = new Promise<void>((resolve, reject) => { consumed = resolve; rejectConsumed = reject; });
    void registration.catch(() => {}); void consumption.catch(() => {});
    const reject = (error: unknown) => { rejectRegistered(error); rejectConsumed(error); };
    port.onmessageerror = () => reject(new DOMException('Invalid download worker message', 'DataError'));
    port.onmessage = event => {
      const message = event.data;
      if (message?.version !== 1 || message.token !== token) { reject(stateError()); return; }
      if (message.type === 'registered') registered();
      else if (message.type === 'consumed') consumed();
      else if (message.type === 'error') reject(new DOMException('Download worker refused the stream', 'OperationError'));
      else reject(new DOMException('Invalid download worker reply', 'DataError'));
    };
    worker.postMessage({ version: 1, type: 'register', token, stream: stream.readable, sizeBytes, name }, [stream.readable, channel.port2]);
    await waitFor(registration, signal); active();
    preparationStage = 'download-consume';
    slot.frame.src = `${DOWNLOAD_SCOPE}${token}`;
    if (!slot.frame.isConnected) document.body.append(slot.frame);
    await waitFor(consumption, signal); active();
  } catch (error) { return failed(preparationError(preparationStage, error)); }
  return {
    get state() { return state; },
    get writtenBytes() { return writtenBytes; },
    write(offsetBytes, bytes) {
      try {
        active();
        if (busy) throw stateError();
        if (!Number.isSafeInteger(offsetBytes) || offsetBytes !== writtenBytes || !(bytes instanceof Uint8Array)
          || bytes.byteLength === 0 || bytes.byteLength > FILE_SINK_WRITE_BYTES_MAX || bytes.byteLength > sizeBytes - writtenBytes) {
          throw new RangeError('Invalid download write');
        }
        busy = true;
        const length = bytes.byteLength;
        return (async () => {
          try {
            await track(writer.write(new Uint8Array(bytes)));
            active(); writtenBytes += length;
          } catch (error) { return failed(error); }
          finally { busy = false; }
        })();
      } catch (error) { return Promise.reject(error); }
    },
    close() {
      if (closing) return closing;
      try {
        active();
        if (busy || writtenBytes !== sizeBytes) throw stateError();
        busy = true;
        closing = (async () => {
          try {
            await track(writer.close()); active(); state = 'delivered';
            detach(); release();
            return { sizeBytes: writtenBytes };
          } catch (error) { return failed(error); }
          finally { busy = false; }
        })();
        return closing;
      } catch (error) { return Promise.reject(error); }
    },
    abort,
  };
}
