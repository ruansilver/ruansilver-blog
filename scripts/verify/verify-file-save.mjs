import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';

const source = await readFile(new URL('../../src/lib/transfer/file-save.ts', import.meta.url), 'utf8');
const compiled = await build({ entryPoints: ['src/lib/transfer/file-save.ts'], bundle: true, write: false, format: 'esm', platform: 'node' });
const { openFileSave, FILE_SAVE_WRITE_BYTES_MAX: maxBytes } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
const results = [];
let stage = 'start';
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};
const error = (name) => new DOMException('Fixture operation failed', name);
const rejects = (promise, name) => assert.rejects(promise, (e) => e.name === name);
function fixture(sizeBytes = 1, overrides = {}) {
  const calls = { picker: 0, create: 0, write: 0, close: 0, getFile: 0, abort: 0 };
  const controller = new AbortController();
  const stream = {
    write(bytes) { calls.write++; return overrides.write?.(bytes) ?? Promise.resolve(); },
    close() { calls.close++; return overrides.close?.() ?? Promise.resolve(); },
    abort() { calls.abort++; return overrides.abort?.() ?? Promise.resolve(); },
  };
  const handle = {
    createWritable(options) {
      calls.create++; assert.equal(options.keepExistingData, false);
      return overrides.create?.(stream) ?? Promise.resolve(stream);
    },
    getFile() { calls.getFile++; return overrides.getFile?.() ?? Promise.resolve({ size: sizeBytes }); },
  };
  globalThis.window = { isSecureContext: true, showSaveFilePicker(options) {
    calls.picker++; overrides.options?.(options);
    return overrides.picker?.(handle) ?? Promise.resolve(handle);
  } };
  return { calls, controller, stream, handle, open: (name = 'fixture.bin') => openFileSave(name, sizeBytes, controller.signal) };
}
async function check(name, work) {
  stage = name;
  await work();
  results.push({ name, passed: true, method: 'injected-handle-direct-production-module' });
  console.log(`PASS ${name}`);
}
await mkdir('output/s040-file-save', { recursive: true });
let failure;
try {
  await check('size and capability guards precede picker', async () => {
    const f = fixture();
    for (const size of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
      await rejects(openFileSave('x', size, f.controller.signal), 'RangeError');
    }
    assert.equal(f.calls.picker, 0);
    window.isSecureContext = false;
    await rejects(f.open(), 'NotSupportedError');
    window.isSecureContext = true; delete window.showSaveFilePicker;
    await rejects(f.open(), 'NotSupportedError');
  });
  await check('already aborted does not request permission', async () => {
    const f = fixture(); f.controller.abort();
    await rejects(f.open(), 'AbortError');
    assert.equal(f.calls.picker, 0);
  });
  await check('picker starts in caller stack and normalizes only suggested basename', async () => {
    const f = fixture(0, { options: (o) => assert.equal(o.suggestedName, '_a_b_') });
    const opening = f.open('/a\\b\u0000'); assert.equal(f.calls.picker, 1);
    const sink = await opening; await sink.abort();
  });
  await check('picker denial and cancellation never create a stream', async () => {
    for (const name of ['AbortError', 'NotAllowedError']) {
      const f = fixture(1, { picker: () => Promise.reject(error(name)) });
      await rejects(f.open(), name); assert.equal(f.calls.create, 0);
    }
  });
  await check('aborted late picker does not createWritable', async () => {
    const gate = deferred(); const f = fixture(1, { picker: () => gate.promise });
    const opening = f.open(); f.controller.abort(); gate.resolve(f.handle);
    await rejects(opening, 'AbortError'); assert.equal(f.calls.create, 0);
  });
  await check('late createWritable is aborted before returning a sink', async () => {
    const gate = deferred(), started = deferred();
    const f = fixture(1, { create: () => { started.resolve(); return gate.promise; } });
    const opening = f.open(); await started.promise; f.controller.abort(); gate.resolve(f.stream);
    await rejects(opening, 'AbortError'); assert.equal(f.calls.abort, 1);
  });
  await check('createWritable failure and late cleanup failure remain observable', async () => {
    const f = fixture(1, { create: () => Promise.reject(error('NotAllowedError')) });
    await rejects(f.open(), 'NotAllowedError'); assert.equal(f.calls.abort, 0);
    const gate = deferred(), started = deferred();
    const g = fixture(1, { create: () => { started.resolve(); return gate.promise; }, abort: () => Promise.reject(error('UnknownError')) });
    const opening = g.open(); await started.promise; g.controller.abort(); gate.resolve(g.stream);
    await rejects(opening, 'AggregateError'); assert.equal(g.calls.abort, 1);
  });
  await check('zero bytes close once and later abort does not rewrite saved fact', async () => {
    const f = fixture(0); const sink = await f.open();
    const closing = sink.close(); assert.equal(sink.close(), closing);
    assert.equal((await closing).sizeBytes, 0);
    f.controller.abort(); await sink.abort();
    assert.equal(sink.state, 'saved'); assert.equal(sink.committed, true);
    assert.equal(f.calls.close, 1); assert.equal(f.calls.abort, 0);
  });
  await check('exact max block allowed and size offset guards have no native effects', async () => {
    const f = fixture(maxBytes + 1); const sink = await f.open();
    for (const [offset, bytes] of [[1, new Uint8Array(1)], [0, new Uint8Array(0)], [0, new Uint8Array(maxBytes + 1)], [0.5, new Uint8Array(1)]]) {
      await rejects(sink.write(offset, bytes), 'RangeError');
    }
    await rejects(sink.close(), 'InvalidStateError'); assert.equal(f.calls.write, 0);
    await sink.write(0, new Uint8Array(maxBytes));
    await rejects(sink.write(maxBytes, new Uint8Array(2)), 'RangeError');
    await sink.write(maxBytes, new Uint8Array(1));
    assert.equal(sink.writtenBytes, maxBytes + 1); await sink.close();
  });
  await check('safe maximum total is accepted without allocation or product cap', async () => {
    const f = fixture(Number.MAX_SAFE_INTEGER); const sink = await f.open();
    await sink.write(0, new Uint8Array(1)); await sink.abort();
    assert.equal(f.calls.write, 1); assert.equal(sink.writtenBytes, 1);
  });
  await check('one write in flight no queue and bounded independent backing buffer', async () => {
    const gate = deferred(); let nativeBytes;
    const f = fixture(1, { write: (bytes) => { nativeBytes = bytes; return gate.promise; } });
    const sink = await f.open(); const large = new Uint8Array(maxBytes * 4); large[0] = 7;
    const writing = sink.write(0, large.subarray(0, 1)); large[0] = 9;
    assert.equal(nativeBytes.buffer.byteLength, 1); assert.equal(nativeBytes[0], 7);
    await rejects(sink.write(0, new Uint8Array(1)), 'InvalidStateError');
    await rejects(sink.close(), 'InvalidStateError');
    assert.equal(f.calls.write, 1); assert.equal(sink.writtenBytes, 0);
    gate.resolve(); await writing; await sink.close();
  });
  await check('abort waits native write settle once and prevents late success', async () => {
    const gate = deferred(); const f = fixture(1, { write: () => gate.promise });
    const sink = await f.open(); const writing = sink.write(0, new Uint8Array(1));
    const observed = rejects(writing, 'AbortError'); f.controller.abort();
    const cleanup = sink.abort(); assert.equal(sink.abort(), cleanup);
    await Promise.resolve(); assert.equal(f.calls.abort, 0);
    await rejects(sink.write(0, new Uint8Array(1)), 'AbortError'); await rejects(sink.close(), 'AbortError');
    gate.resolve(); await observed; await cleanup;
    assert.equal(sink.writtenBytes, 0); assert.equal(f.calls.abort, 1); assert.equal(sink.state, 'aborted');
  });
  await check('write rejection aborts stream and preserves original failure', async () => {
    const f = fixture(1, { write: () => Promise.reject(error('QuotaExceededError')) });
    const sink = await f.open(); await rejects(sink.write(0, new Uint8Array(1)), 'QuotaExceededError');
    await sink.abort(); assert.equal(sink.state, 'failed'); assert.equal(f.calls.abort, 1);
  });
  await check('write and cleanup rejection report both without self wait', async () => {
    const f = fixture(1, { write: () => Promise.reject(error('QuotaExceededError')), abort: () => Promise.reject(error('UnknownError')) });
    const sink = await f.open();
    await assert.rejects(sink.write(0, new Uint8Array(1)), (e) => e instanceof AggregateError && e.errors[0].name === 'QuotaExceededError' && e.errors[1].name === 'UnknownError');
    await rejects(sink.abort(), 'UnknownError'); assert.equal(f.calls.abort, 1);
  });
  await check('abort failure from signal is observed by explicit cleanup', async () => {
    const f = fixture(0, { abort: () => Promise.reject(error('UnknownError')) });
    const sink = await f.open(); f.controller.abort();
    await rejects(sink.abort(), 'UnknownError'); assert.equal(f.calls.abort, 1);
  });
  await check('close pending cancellation distinguishes committed and aborted streams', async () => {
    for (const shouldReject of [false, true]) {
      const gate = deferred(); const f = fixture(0, { close: () => gate.promise });
      const sink = await f.open(); const closing = sink.close();
      const observed = rejects(closing, shouldReject ? 'UnknownError' : 'AbortError');
      f.controller.abort(); const cleaning = sink.abort();
      assert.equal(f.calls.abort, 0);
      if (shouldReject) gate.reject(error('UnknownError')); else gate.resolve();
      await observed; await cleaning;
      assert.equal(sink.committed, !shouldReject); assert.equal(sink.state, 'aborted');
      assert.equal(f.calls.getFile, 0); assert.equal(f.calls.abort, shouldReject ? 1 : 0);
    }
  });
  await check('close rejection is terminal and not saved', async () => {
    const f = fixture(0, { close: () => Promise.reject(error('UnknownError')) });
    const sink = await f.open(); await rejects(sink.close(), 'UnknownError');
    assert.equal(sink.state, 'failed'); assert.equal(sink.committed, false); assert.equal(f.calls.abort, 1);
  });
  await check('getFile pending cancellation never returns saved', async () => {
    const gate = deferred(), started = deferred();
    const f = fixture(0, { getFile: () => { started.resolve(); return gate.promise; } });
    const sink = await f.open(); const closing = sink.close(); const observed = rejects(closing, 'AbortError');
    await started.promise; f.controller.abort(); gate.resolve({ size: 0 });
    await observed; await sink.abort(); assert.equal(sink.committed, true); assert.equal(sink.state, 'aborted');
    assert.equal(f.calls.abort, 0);
  });
  await check('post commit size mismatch or read failure retains committed fact', async () => {
    for (const [getFile, name] of [[() => Promise.resolve({ size: 1 }), 'DataError'], [() => Promise.reject(error('NotReadableError')), 'NotReadableError']]) {
      const f = fixture(0, { getFile }); const sink = await f.open(); await rejects(sink.close(), name);
      assert.equal(sink.state, 'failed'); assert.equal(sink.committed, true); assert.equal(f.calls.abort, 0);
    }
  });
} catch (e) {
  failure = { stage, name: e.name };
  console.error(`FAIL ${stage}: ${e.name}`);
  process.exitCode = 1;
} finally {
  delete globalThis.window;
  await writeFile('output/s040-file-save/fixture-report.json', JSON.stringify({
    sourceSha256: createHash('sha256').update(source).digest('hex'), maxWriteBytes: maxBytes,
    results, ...(failure ? { failure } : {}),
    scope: 'Injected handles test lifecycle and bounds only. Native picker and filesystem are separate.',
  }, null, 2));
}
