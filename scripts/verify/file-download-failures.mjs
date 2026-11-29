import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

// Production module, injected platform boundaries. These cases prove error
// attribution and cleanup; the caller separately verifies native Chrome/SW.
export async function verifyDownloadFailures(pass) {
  const compiled = await build({ entryPoints: ['src/lib/transfer/file-download.ts'], bundle: true,
    write: false, format: 'iife', globalName: 'downloadModule', platform: 'browser' });
  function fixture(mode = 'ready') {
    const timers = new Map(), listeners = new Set(), ports = [], registrations = new Map();
    const state = { mode, registerCalls: 0, removes: 0, frameCount: 0 };
    class ObservedTarget extends EventTarget {
      addEventListener(type, callback, options) { listeners.add(callback); super.addEventListener(type, callback, options); }
      removeEventListener(type, callback, options) { listeners.delete(callback); super.removeEventListener(type, callback, options); }
    }
    const worker = new ObservedTarget(); worker.state = 'activated';
    worker.postMessage = (message, transfer) => {
      if (message.type === 'remove') {
        state.removes++;
        registrations.get(message.token)?.close(); registrations.delete(message.token);
        return;
      }
      if (state.mode === 'stream-send') throw new DOMException('Injected transferable stream failure', 'DataCloneError');
      const port = transfer[1]; ports.push(port); registrations.set(message.token, port);
      if (state.mode === 'stream-timeout') return;
      const type = state.mode === 'stream-refused' ? 'error' : state.mode === 'stream-invalid' ? 'unknown' : 'registered';
      port.postMessage({ version: 1, token: message.token, type });
    };
    const registration = new ObservedTarget();
    registration.active = mode === 'activation-timeout' ? null : worker;
    const platformError = new DOMException('Injected registration denial', 'SecurityError');
    const serviceWorker = { register() {
      state.registerCalls++;
      if (state.mode === 'register-reject') return Promise.reject(platformError);
      if (state.mode === 'register-throw') throw platformError;
      if (state.mode === 'register-timeout') return new Promise(() => {});
      return Promise.resolve(registration);
    } };
    const scope = {
      window: Object.assign(new ObservedTarget(), { isSecureContext: mode !== 'capability' }),
      navigator: { serviceWorker }, crypto: { randomUUID },
      document: {
        createElement() {
          state.frameCount++;
          return { dataset: {}, isConnected: false, setAttribute() {},
            set src(value) {
              if (value === 'about:blank' || state.mode === 'consume-timeout') return;
              const token = value.split('/').at(-1);
              registrations.get(token)?.postMessage({ version: 1, token, type: 'consumed' });
            } };
        },
        body: { append(frame) { frame.isConnected = true; } },
      },
      TransformStream, MessageChannel, Uint8Array, DOMException, Error, AggregateError,
      setTimeout(callback, ms) { const id = randomUUID(); timers.set(id, { callback, ms }); return id; },
      clearTimeout(id) { timers.delete(id); },
    };
    runInNewContext(compiled.outputFiles[0].text, scope);
    const api = scope.downloadModule;
    async function settle(operation) {
      let result;
      operation.then(value => { result = { value }; }, error => { result = { error }; });
      for (let i = 0; i < 20 && !result; i++) {
        await new Promise(resolve => setImmediate(resolve));
        // Real MessagePort replies settle before advancing the injected clock.
        if (i >= 5 && !result) for (const [id, timer] of timers) {
          timers.delete(id); timer.callback();
        }
      }
      assert.ok(result, 'Operation settles within its preparation/cleanup boundary');
      return result;
    }
    const open = signal => api.openFileDownload('private-name.bin', 1, signal ?? new AbortController().signal);
    const clean = () => {
      for (const port of ports) port.close();
      assert.equal(timers.size, 0, 'No preparation timers remain');
      assert.equal(registrations.size, 0, 'Stream owners are removed');
      assert.equal(listeners.size, 0, 'Worker/window listeners are detached');
    };
    return { api, state, scope, worker, registration, platformError, settle, open, clean };
  }

  {
    const f = fixture();
    const aggregate = new AggregateError([new DOMException('Foreign operation', 'QuotaExceededError')], 'Foreign aggregate');
    aggregate.cause = aggregate;
    assert.equal(f.api.fileDownloadErrorName(aggregate), 'AggregateError');
    assert.equal(f.api.fileDownloadErrorName(new DOMException('Original', 'SecurityError')), 'SecurityError');
    assert.equal(f.api.fileDownloadErrorName(null), 'Error');
    f.clean(); pass('download-error-name-keeps-foreign-aggregate-opaque');
  }
  for (const operation of ['write', 'close']) {
    const f = fixture(), original = new DOMException('Injected operation failure', 'QuotaExceededError');
    const cleanupError = new DOMException('Injected release failure', 'SecurityError');
    let releases = 0, operations = 0;
    f.scope.TransformStream = class extends TransformStream {
      constructor(...args) {
        super(...args);
        const getWriter = this.writable.getWriter.bind(this.writable);
        this.writable.getWriter = () => {
          const writer = getWriter();
          writer[operation] = () => { operations++; return Promise.reject(original); };
          writer.releaseLock = () => { releases++; throw cleanupError; };
          return writer;
        };
      }
    };
    const download = (await f.settle(operation === 'write' ? f.open()
      : f.api.openFileDownload('empty.bin', 0, new AbortController().signal))).value;
    const { error } = await f.settle(operation === 'write' ? download.write(0, new Uint8Array([1])) : download.close());
    assert.ok(error instanceof AggregateError); assert.equal(error.name, 'AggregateError');
    assert.deepEqual(Array.from(error.errors), [original, cleanupError]); assert.equal(error.cause, original);
    assert.equal(f.api.fileDownloadErrorName(error), 'QuotaExceededError');
    assert.equal(f.api.fileDownloadErrorStage(error), undefined);
    assert.equal(download.state, 'failed'); assert.equal(download.writtenBytes, 0);
    await assert.rejects(download.abort(), e => e === cleanupError);
    await assert.rejects(download.abort(), e => e === cleanupError);
    assert.equal(releases, 1); assert.equal(operations, 1);
    f.clean(); pass(`download-${operation}-and-cleanup-retain-distinct-errors-and-rejected-barrier`);
  }
  const cases = [
    ['capability', 'download-capability', 'NotSupportedError'],
    ['register-reject', 'download-worker-register', 'SecurityError'],
    ['register-throw', 'download-worker-register', 'SecurityError'],
    ['register-timeout', 'download-worker-register', 'TimeoutError'],
    ['activation-timeout', 'download-worker-activate', 'TimeoutError'],
    ['stream-send', 'download-stream-register', 'DataCloneError'],
    ['stream-refused', 'download-stream-register', 'OperationError'],
    ['stream-invalid', 'download-stream-register', 'DataError'],
    ['stream-timeout', 'download-stream-register', 'TimeoutError'],
    ['consume-timeout', 'download-consume', 'TimeoutError'],
  ];
  for (const [mode, stage, name] of cases) {
    const f = fixture(mode);
    try {
      const { error } = await f.settle(f.open());
      assert.equal(error?.name, name);
      assert.equal(f.api.fileDownloadErrorStage?.(error), stage, mode);
      assert.equal(error.cause?.name, name, 'Original exception remains available');
      assert.ok(!error.message.includes('private-name.bin'));
      if (mode === 'register-reject' || mode === 'register-throw') assert.equal(error.cause, f.platformError);
      f.clean();
      // The same module must recover after a failed warmup/preparation.
      f.state.mode = 'ready'; f.scope.window.isSecureContext = true; f.registration.active = f.worker;
      const recovered = await f.settle(f.open());
      assert.equal(recovered.error, undefined); await recovered.value.abort();
      assert.ok(f.state.frameCount <= 1, 'Failed preparation releases its frame slot');
      f.clean();
      pass(`prepare-${mode}`, { stage, name, method: 'production-module-injected-platform-and-clock' });
    } finally { f.clean(); }
  }
  {
    const f = fixture('register-reject');
    const { error } = await f.settle(f.api.prepareFileDownload());
    assert.equal(f.api.fileDownloadErrorStage(error), 'download-worker-register');
    f.state.mode = 'ready';
    assert.equal((await f.settle(f.api.prepareFileDownload())).error, undefined);
    assert.equal(f.state.registerCalls, 2); f.clean();
    pass('prepare-warmup-retry', { method: 'production-module-injected-platform' });
  }
  {
    const f = fixture(), downloads = [];
    try {
      for (let i = 0; i < 6; i++) downloads.push((await f.settle(f.open())).value);
      const { error } = await f.settle(f.open());
      assert.equal(error.name, 'QuotaExceededError');
      assert.equal(f.api.fileDownloadErrorStage(error), 'download-slot');
      assert.equal(f.state.frameCount, 6);
      await downloads.shift().abort();
      downloads.push((await f.settle(f.open())).value);
      assert.equal(f.state.frameCount, 6);
    } finally { await Promise.all(downloads.map(download => download.abort())); f.clean(); }
    pass('prepare-slot-capacity-recovery', { limit: 6, method: 'production-module-injected-platform' });
  }
  for (const mode of ['register-timeout', 'activation-timeout', 'consume-timeout']) {
    const f = fixture(mode), controller = new AbortController();
    const operation = f.open(controller.signal);
    await new Promise(resolve => setImmediate(resolve)); controller.abort();
    const result = await f.settle(operation);
    assert.equal(result.error.name, 'AbortError');
    // Shared worker warmup has its own bounded lifetime after a caller cancels.
    if (mode !== 'consume-timeout') await f.settle(f.api.prepareFileDownload());
    f.clean();
    pass(`prepare-cancel-${mode}`, { method: 'production-module-injected-platform-and-clock' });
  }
  {
    const f = fixture('stream-refused');
    const NativeStream = TransformStream;
    const cleanupError = new DOMException('Injected writer release failure', 'OperationError');
    f.scope.TransformStream = class extends NativeStream {
      constructor(...args) {
        super(...args);
        const getWriter = this.writable.getWriter.bind(this.writable);
        this.writable.getWriter = () => {
          const writer = getWriter(); writer.releaseLock = () => { throw cleanupError; }; return writer;
        };
      }
    };
    const { error } = await f.settle(f.open());
    assert.ok(error instanceof AggregateError, 'Cleanup failure keeps its ownership marker');
    assert.equal(error.errors[1], cleanupError);
    assert.equal(f.api.fileDownloadErrorName(error), 'OperationError');
    assert.equal(error.cause, error.errors[0]);
    assert.equal(f.api.fileDownloadErrorStage(error), 'download-stream-register');
    f.clean();
    pass('prepare-cleanup-error-retains-aggregate-and-stage', { method: 'production-module-injected-cleanup-failure' });
  }
}
