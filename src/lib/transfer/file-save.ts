// This bounds a save call, not the total file size or the RTC chunk size.
export const FILE_SAVE_WRITE_BYTES_MAX = 256 * 1024;

type SaveHandle = {
  createWritable(options: { keepExistingData: boolean }): Promise<FileSystemWritableFileStream>;
  getFile(): Promise<File>;
};
type SaveState = 'open' | 'aborted' | 'failed' | 'saved';
export type FileSave = {
  readonly state: SaveState;
  readonly writtenBytes: number;
  // A successful native close cannot be undone, even if later verification fails.
  readonly committed: boolean;
  readonly failureStage?: 'write' | 'close' | 'get-file' | 'size-check';
  write(offsetBytes: number, bytes: Uint8Array): Promise<void>;
  close(): Promise<{ sizeBytes: number }>;
  abort(): Promise<void>;
};

const abortError = () => new DOMException('File save cancelled', 'AbortError');
const stateError = () => new DOMException('File save is not ready', 'InvalidStateError');
function checkActive(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

// Call directly from the user's receive/save action, before any unrelated await.
// Handles are page-local. No OPFS, download fallback or persisted permission.
// Warn before this call: confirming an existing picker target can clear it even
// if the transfer is later aborted. Stream abort cannot undo picker effects.
export async function openFileSave(suggestedName: string, sizeBytes: number, signal: AbortSignal): Promise<FileSave> {
  checkActive(signal);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) throw new RangeError('Invalid file size');
  const picker = (window as Window & {
    showSaveFilePicker?: (options: { suggestedName: string }) => Promise<SaveHandle>;
  }).showSaveFilePicker;
  if (!window.isSecureContext || typeof picker !== 'function') {
    throw new DOMException('Direct file saving is unavailable', 'NotSupportedError');
  }
  const name = suggestedName.replace(/[/\\\u0000-\u001f\u007f]/g, '_').trim();
  const handle = await picker.call(window, { suggestedName: !name || /^\.+$/.test(name) ? 'download.bin' : name });
  checkActive(signal); // An open native picker cannot be dismissed by AbortSignal.
  const writable = await handle.createWritable({ keepExistingData: false });
  if (signal.aborted) {
    try { await writable.abort(); }
    catch (error) { throw new AggregateError([abortError(), error], 'File save cleanup failed'); }
    throw abortError();
  }
  return ownFileSave(handle, writable, sizeBytes, signal);
}

function ownFileSave(initialHandle: SaveHandle, initialWritable: FileSystemWritableFileStream,
  sizeBytes: number, signal: AbortSignal): FileSave {
  let handle: SaveHandle | null = initialHandle;
  let writable: FileSystemWritableFileStream | null = initialWritable;
  let state: SaveState = 'open';
  let writtenBytes = 0;
  let committed = false;
  let failureStage: FileSave['failureStage'];
  let busy = false;
  let pendingNative: Promise<unknown> | null = null;
  let cleanupPromise: Promise<void> | null = null;
  let closePromise: Promise<{ sizeBytes: number }> | null = null;
  const detach = () => signal.removeEventListener('abort', onAbort);
  const active = () => {
    if (state === 'aborted' || signal.aborted) throw abortError();
    if (state !== 'open') throw stateError();
  };
  async function track<T>(operation: Promise<T>): Promise<T> {
    pendingNative = operation;
    try { return await operation; }
    finally { if (pendingNative === operation) pendingNative = null; }
  }
  function cleanup(): Promise<void> {
    if (!cleanupPromise) {
      detach();
      const started = pendingNative;
      cleanupPromise = (async () => {
        // Await only native work: public operations may themselves await cleanup.
        try { await started; } catch { /* The operation reports its own failure. */ }
        const stream = writable;
        writable = null;
        handle = null;
        if (stream) await stream.abort();
      })();
    }
    return cleanupPromise;
  }
  function abort(): Promise<void> {
    if (state === 'saved') return Promise.resolve();
    if (state === 'open') state = 'aborted';
    return cleanup();
  }
  function onAbort(): void { void abort().catch(() => { /* Await abort() to observe cleanup failure. */ }); }
  async function fail(error: unknown): Promise<never> {
    if (state === 'open') state = 'failed';
    try { await cleanup(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'File save cleanup failed'); }
    throw error;
  }
  async function writeChunk(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    busy = true;
    try {
      await track(writable!.write(bytes));
      active();
      writtenBytes += bytes.byteLength;
    } catch (error) { failureStage = 'write'; return fail(error); }
    finally { busy = false; }
  }
  async function finish(): Promise<{ sizeBytes: number }> {
    busy = true;
    let stage: FileSave['failureStage'] = 'close';
    try {
      // Mark the irreversible commit before cleanup waiting on close can resume.
      await track(writable!.close().then(() => { committed = true; writable = null; }));
      active();
      stage = 'get-file';
      const file = await track(handle!.getFile());
      active();
      stage = 'size-check';
      if (file.size !== sizeBytes) throw new DOMException('Saved file size differs', 'DataError');
      state = 'saved';
      detach();
      handle = null;
      return { sizeBytes: file.size };
    } catch (error) { failureStage = stage; return fail(error); }
    finally { busy = false; }
  }
  signal.addEventListener('abort', onAbort, { once: true });
  return {
    get state() { return state; },
    get writtenBytes() { return writtenBytes; },
    get committed() { return committed; },
    get failureStage() { return failureStage; },
    write(offsetBytes, bytes) {
      try {
        active();
        if (busy) throw stateError();
        if (!Number.isSafeInteger(offsetBytes) || offsetBytes !== writtenBytes
          || !(bytes instanceof Uint8Array) || bytes.byteLength === 0
          || bytes.byteLength > FILE_SAVE_WRITE_BYTES_MAX || bytes.byteLength > sizeBytes - offsetBytes) {
          throw new RangeError('Invalid file write');
        }
        // Keep at most one bounded independent block, never a large backing buffer.
        return writeChunk(new Uint8Array(bytes));
      } catch (error) { return Promise.reject(error); }
    },
    close() {
      if (closePromise) return closePromise;
      try {
        active();
        if (busy || writtenBytes !== sizeBytes) throw stateError();
        closePromise = finish();
        return closePromise;
      } catch (error) { return Promise.reject(error); }
    },
    abort,
  };
}
