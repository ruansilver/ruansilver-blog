import assert from 'node:assert/strict';
import { build } from 'esbuild';

// Deterministic resource/fault fixtures; native RTC evidence is a separate suite.
export async function verifyFileSessionLifecycle() {
  const compiled = await build({ entryPoints: ['src/lib/transfer/file-session.ts'], bundle: true, write: false, format: 'esm', platform: 'node' });
  const { createFileSession, FILE_BUFFER_BYTES_MAX } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
  const results = [];
  const id = '12345678-1234-4234-8234-123456789abc';
  const deferred = () => { let resolve, reject; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; };
  const check = async (name, work) => { await work(); results.push({ name, passed: true, method: 'deterministic-channel-and-sink-fixture' }); console.log(`PASS ${name}`); };
  class Channel extends EventTarget {
    readyState = 'open'; bufferedAmount = 0; sent = [];
    send(data) { this.sent.push(data); }
    close() { if (this.readyState !== 'closed') { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); } }
    receive(frame) { this.dispatchEvent(new MessageEvent('message', { data: typeof frame === 'object' && !(frame instanceof ArrayBuffer) ? JSON.stringify(frame.type === 'file-hello' ? frame : { version: 3, transferId: id, ...frame }) : frame })); }
  }
  function setup(callback = () => {}) {
    const channel = new Channel(), events = [], errors = [];
    const owner = createFileSession('peer', channel, () => 65536, { transfer: (e) => { events.push(e); callback(e, owner); }, cleanupError: (e) => errors.push(e) });
    channel.receive({ version: 3, type: 'file-hello' });
    return { channel, owner, events, errors };
  }
  const incoming = (channel, sizeBytes = 0) => channel.receive({ type: 'file-offer', name: 'fixture.bin', sizeBytes, mediaType: '', chunkBytes: 16356 });
  await check('terminal-callback-reentrant-cancel-is-idempotent', async () => {
    let cancellations = 0;
    const s = setup((e, owner) => { if (e.state === 'cancelled') { cancellations++; void owner.cancel(e.transferId); } });
    incoming(s.channel); await s.owner.cancel(id);
    assert.equal(cancellations, 1); await s.owner.dispose();
  });
  await check('factory-synchronous-cancel-awaits-late-sink-abort', async () => {
    const s = setup(), gate = deferred(), aborted = deferred(); let cancelPromise, settled = false, aborts = 0;
    incoming(s.channel);
    const accept = s.owner.accept(id, () => { cancelPromise = s.owner.cancel(id); void cancelPromise.then(() => { settled = true; }); return gate.promise; });
    await Promise.resolve(); assert.equal(settled, false);
    gate.resolve({ abort: async () => { aborts++; await aborted.promise; } });
    await Promise.resolve(); assert.equal(settled, false);
    aborted.resolve(); await Promise.all([accept, cancelPromise]); assert.equal(aborts, 1);
    assert.equal(s.channel.sent.some((f) => typeof f === 'string' && JSON.parse(f).type === 'file-accept'), false);
    await s.owner.dispose();
  });
  await check('dispose-closes-owner-before-external-callbacks', async () => {
    let attempted = false;
    const s = setup((e, owner) => { if (e.state === 'cancelled') { attempted = true; assert.throws(() => owner.offer(new File([], 'fixture.bin'))); } });
    incoming(s.channel); await s.owner.dispose();
    assert.equal(s.channel.readyState, 'closed');
    // Disposal may suppress callbacks altogether; otherwise reentry must be rejected.
    return attempted;
  });
  await check('factory-rejection-and-cleanup-rejection-are-observable', async () => {
    const s = setup(); incoming(s.channel);
    await assert.rejects(s.owner.accept(id, async () => { throw new DOMException('fixture', 'NotAllowedError'); }), { name: 'NotAllowedError' });
    assert.equal(s.events.at(-1).state, 'failed'); await s.owner.dispose();
    const other = setup(); incoming(other.channel); await other.owner.accept(id, async () => ({ abort: async () => { throw new Error('fixture'); } }));
    await assert.rejects(other.owner.cancel(id)); assert.equal(other.errors.length, 1); await assert.rejects(other.owner.dispose());
  });
  await check('late-factory-cleanup-error-rejects-cancel-and-dispose', async () => {
    const s = setup(), gate = deferred(); incoming(s.channel);
    const accept = s.owner.accept(id, () => gate.promise); const cancel = s.owner.cancel(id);
    const acceptance = assert.rejects(accept, { name: 'AggregateError' }); const cancellation = assert.rejects(cancel, { name: 'AggregateError' });
    gate.reject(new AggregateError([new Error('cleanup fixture')], 'cleanup fixture'));
    await Promise.all([acceptance, cancellation]); assert.equal(s.errors.length, 1); await assert.rejects(s.owner.dispose());
  });
  await check('immediate-factory-cleanup-error-remains-owned-after-task-settles', async () => {
    const s = setup(); incoming(s.channel);
    const cause = new DOMException('Preparation failed', 'SecurityError');
    const failure = new AggregateError([cause, new Error('Cleanup failed')], 'Download cleanup failed', { cause });
    await assert.rejects(s.owner.accept(id, async () => { throw failure; }), error => error === failure);
    assert.equal(s.events.findLast(event => event.state === 'failed').errorStage, 'receive-prepare');
    await assert.rejects(s.owner.dispose(), error => error === failure);
    assert.equal(s.errors.length, 1);
    assert.equal(s.channel.readyState, 'closed');
  });
  await check('delivery-callback-cancel-never-starts-close', async () => {
    let closing = 0;
    const s = setup((e, owner) => { if (e.state === 'delivering') void owner.cancel(id); }); incoming(s.channel);
    await s.owner.accept(id, async () => ({ close: async () => { closing++; return { sizeBytes: 0 }; }, abort: async () => {} }));
    s.channel.receive({ type: 'file-end', sizeBytes: 0, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' });
    await s.owner.cancel(id); assert.equal(closing, 0); await s.owner.dispose();
  });
  await check('negotiated-size-and-invalid-control-reject-without-source-read', async () => {
    for (const size of [undefined, 0, 1, NaN, -1]) {
      const dc = new Channel(), owner = createFileSession('peer', dc, () => size, { transfer() {}, cleanupError() {} });
      assert.throws(() => owner.offer(new File(['x'], 'fixture.bin'))); await owner.dispose();
    }
    for (const size of [Infinity, 4096]) {
      const dc = new Channel(), owner = createFileSession('peer', dc, () => size, { transfer() {}, cleanupError() {} });
      dc.receive({ version: 3, type: 'file-hello' });
      owner.offer(new File(['x'], 'fixture.bin'));
      assert.equal(dc.sent.map((wire) => JSON.parse(wire)).find((frame) => frame.type === 'file-offer').chunkBytes, Math.min(size || Infinity, 16384) - 28); await owner.dispose();
    }
    assert.equal(FILE_BUFFER_BYTES_MAX, 512 * 1024);
  });
  await check('outbound-message-limit-does-not-restrict-peer-inbound-chunk-offer', async () => {
    const dc = new Channel(), owner = createFileSession('peer', dc, () => 4096, { transfer() {}, cleanupError() {} });
    dc.receive({ version: 3, type: 'file-hello' });
    incoming(dc);
    await owner.accept(id, async () => ({ abort: async () => {} }));
    assert.equal(JSON.parse(dc.sent.at(-1)).type, 'file-accept'); await owner.dispose();
  });
  return results;
}
if (process.argv.includes('--direct')) {
  try { console.log(JSON.stringify(await verifyFileSessionLifecycle())); }
  catch (e) { console.error(e.name, e.message); process.exitCode = 1; }
}
