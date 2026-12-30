import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { verifyFileCatalogBrowser } from './file-catalog-browser.mjs';

const out = `output/v24-s030-file-catalog/run-${process.pid}`;
await mkdir(out, { recursive: true });
const bundle = await build({ stdin: { contents: `export * from './src/lib/transfer/file-session';
  export * from './src/lib/transfer/file-protocol'; export * from './src/lib/transfer/file-resources';
  export { FILE_CATALOG_TIMEOUT_MS } from './src/lib/transfer/file-catalog';`, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, write: false, format: 'esm', platform: 'node' });
const m = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const report = { scope: 'Production catalog/session with deterministic channel and deadline boundaries, followed by isolated Chrome contexts and native createRtcSession. Product draft/requests and v5 payload are not yet connected.', results: [] };
const fixtures = [], timers = new Set();
const nativeSetTimeout = globalThis.setTimeout, nativeClearTimeout = globalThis.clearTimeout;
globalThis.setTimeout = (callback, ms, ...args) => {
  if (ms !== m.FILE_CATALOG_TIMEOUT_MS) return nativeSetTimeout(callback, ms, ...args);
  const timer = { catalog: true, callback: () => callback(...args) }; timers.add(timer); return timer;
};
globalThis.clearTimeout = timer => { if (timer?.catalog) timers.delete(timer); else nativeClearTimeout(timer); };
const metadata = (name = 'same-name.bin') => ({ sourceId: crypto.randomUUID(), name, sizeBytes: 0, mediaType: '' });
const bad = fn => assert.throws(fn, error => error.name === 'DataError');
const check = async (name, work) => { report.stage = name; await work(); report.results.push({ name, passed: true }); console.log('PASS ' + name); };
class Channel extends EventTarget {
  readyState = 'open'; bufferedAmount = 0; sent = []; fault = null; attempts = 0;
  send(wire) { this.attempts++; if (this.fault) throw new DOMException('Injected send failure', this.fault); this.sent.push(JSON.parse(wire)); }
  close() { this.readyState = 'closed'; }
  receive(frame) { this.dispatchEvent(new MessageEvent('message', { data: typeof frame === 'string' ? frame : JSON.stringify(frame) })); }
  wake() { this.dispatchEvent(new Event('bufferedamountlow')); }
}
function fixture(options = {}) {
  const channel = new Channel(), remoteGeneration = crypto.randomUUID();
  const f = { channel, remoteGeneration, changes: [], received: [], capabilities: [], transfers: [], stopped: 0 };
  f.session = m.createFileSession('peer', channel, () => 65536, {
    transfer: e => f.transfers.push(e), cleanupError: () => assert.fail('No content cleanup expected'),
    capability: (ready, reason) => f.capabilities.push({ ready, reason }),
  }, { version: 5, changed: e => { f.changes.push(e); options.changed?.(e, f); },
    received: e => { f.received.push(e); return options.received?.(e, f); }, stopped: () => { f.stopped++; options.stopped?.(f); } });
  f.catalog = f.session.catalog;
  f.generation = channel.sent[0].generation;
  channel.receive({ version: 5, type: 'file-hello', generation: remoteGeneration });
  assert.equal(f.session.ready, true);
  f.ack = sequence => channel.receive({ version: 5, type: 'file-source-ack', sourceGeneration: f.generation, catalogSequence: sequence });
  f.add = (source, catalogSequence = 1, sourceSequence = 1) => ({ version: 5, type: 'file-source-add',
    sourceGeneration: remoteGeneration, sourceSequence, catalogSequence, ...source });
  fixtures.push(f); return f;
}
try {
  await check('strict-v5-metadata-identity-version-and-wire-budget', () => {
    const f = fixture(), add = f.add(metadata());
    for (const frame of [add, { version: 5, type: 'file-hello', generation: f.generation },
      { version: 5, type: 'file-source-ack', sourceGeneration: f.generation, catalogSequence: 1 },
      { version: 5, type: 'file-source-close', sourceGeneration: f.generation, catalogSequence: 2, sourceId: add.sourceId, sourceSequence: 1 }]) {
      assert.deepEqual(m.decodeFileControl(m.encodeFileControl(frame), 5), frame);
      assert.equal(Object.isFrozen(m.decodeFileControl(JSON.stringify(frame), 5)), true);
      bad(() => m.decodeFileControl(JSON.stringify({ ...frame, extra: true }), 5));
    }
    for (const fields of [{ name: '../bad' }, { name: '\ud800' }, { name: '界'.repeat(342) },
      { sizeBytes: -1 }, { sizeBytes: 1.1 }, { sourceSequence: 0 }, { sourceSequence: Number.MAX_SAFE_INTEGER + 1 },
      { catalogSequence: 0 }, { sourceGeneration: 'wrong' }, { sourceId: 'wrong' }, { mediaType: '中文' }]) bad(() => m.encodeFileControl({ ...add, ...fields }));
    bad(() => m.decodeFileControl(JSON.stringify(add) + ' '.repeat(2048), 5));
    for (const version of [2, 3, 4]) assert.throws(() => m.decodeFileControl(JSON.stringify({ version, type: 'file-hello',
      ...(version === 4 ? { generation: f.generation } : {}) }), 5), error => error instanceof m.FileProtocolVersionError);
    bad(() => m.decodeFileControl(JSON.stringify({ version: 4, type: 'file-hello' }), 5));
    assert.throws(() => f.session.offer(new File([], 'payload.bin')), error => error.name === 'InvalidStateError');
    assert.equal(f.transfers.length, 0);
  });
  await check('one-admitted-operation-sent-is-not-registered-reentrant-ACK-pump', () => {
    const next = metadata();
    const f = fixture({ changed(e, owner) { if (e.state === 'acknowledged' && e.operation === 'add' && e.source.sourceSequence === 1) owner.catalog.publish(next); } });
    const first = f.catalog.publish(metadata());
    assert.equal(f.catalog.busy, true); assert.equal(f.catalog.publish(metadata()), null);
    assert.deepEqual(f.changes.map(e => e.state), ['sent']); assert.equal(f.catalog.cancelPending(), false);
    f.ack(1);
    assert.deepEqual(f.changes.map(e => e.state), ['sent', 'acknowledged', 'sent']);
    assert.equal(f.catalog.busy, true); f.ack(1); assert.equal(f.catalog.busy, true);
    f.ack(2); assert.equal(f.catalog.busy, false);
    assert.equal(f.catalog.localSources.length, 2);
    assert.equal(f.catalog.close({ ...first, sourceGeneration: crypto.randomUUID() }), false);
    assert.equal(f.catalog.close(first), true); f.ack(3);
    assert.equal(f.catalog.localSources.length, 1);
  });
  await check('queued-revocation-reuses-operation-sequence-but-never-source-sequence', () => {
    const f = fixture(); f.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024;
    const old = f.catalog.publish(metadata());
    assert.equal(f.channel.sent.length, 1); assert.equal(f.catalog.busy, true);
    assert.equal(f.catalog.cancelPending(), true); assert.equal(f.catalog.localSources.length, 0);
    const current = f.catalog.publish(metadata());
    assert.ok(current.sourceSequence > old.sourceSequence);
    f.channel.bufferedAmount = 0; f.channel.wake();
    const frame = f.channel.sent.at(-1);
    assert.equal(frame.sourceId, current.sourceId); assert.equal(frame.catalogSequence, 1);
    f.ack(1); assert.equal(f.catalog.busy, false);
  });
  await check('remote-register-before-ACK-idempotence-and-coalesced-high-water', () => {
    const f = fixture({ received(_e, owner) { assert.equal(owner.channel.sent.some(frame => frame.type === 'file-source-ack'), false); } });
    const add = f.add(metadata()); f.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024;
    f.channel.receive(add); f.channel.receive(add);
    const source = f.catalog.remoteSources[0];
    assert.equal(f.received.length, 1); assert.equal(Object.isFrozen(source), true);
    f.channel.receive({ ...add, catalogSequence: 2 });
    assert.equal(f.received.length, 1);
    const { name, sizeBytes, mediaType, ...identity } = add;
    f.channel.receive({ ...identity, type: 'file-source-close', catalogSequence: 3 });
    f.channel.receive(add); // Must not replace queued ACK(3) with ACK(1) or resurrect the source.
    assert.equal(f.catalog.remoteSources.length, 0); assert.equal(f.received.length, 2);
    f.channel.bufferedAmount = 0; f.channel.wake();
    assert.deepEqual(f.channel.sent.filter(frame => frame.type === 'file-source-ack').map(frame => frame.catalogSequence), [3]);
  });
  await check('unregistered-add-never-ACKs-even-on-reentry-replay-or-later-sequence', () => {
    for (const sequence of [1, 2]) {
      const f = fixture({ received(event, owner) {
        if (event.source.sourceSequence !== sequence) return true;
        assert.ok(owner.catalog.remoteSources.includes(event.source));
        owner.channel.receive(owner.add(event.source, sequence, sequence));
        return false;
      } });
      if (sequence === 2) f.channel.receive(f.add(metadata()));
      const rejected = f.add(metadata(), sequence, sequence);
      f.channel.receive(rejected);
      f.channel.receive(rejected);
      f.channel.receive(f.add(metadata(), sequence + 1, sequence + 1));
      assert.equal(f.session.ready, false); assert.equal(f.stopped, 1);
      assert.equal(f.catalog.remoteSources.length, 0); assert.equal(f.received.length, sequence);
      assert.deepEqual(f.channel.sent.filter(e => e.type === 'file-source-ack').map(e => e.catalogSequence), sequence === 2 ? [1] : []);
    }
  });
  await check('local-forget-keeps-high-water-rejects-mismatch-and-allows-only-new-source-sequence', () => {
    for (const replay of [false, true]) {
      const f = fixture(), add = f.add(metadata()); f.channel.receive(add);
      const source = f.catalog.remoteSources[0], before = f.channel.sent.length;
      for (const patch of [{ sourceGeneration: crypto.randomUUID() }, { sourceSequence: 2 }, { name: 'wrong.bin' }, { sizeBytes: 1 }, { mediaType: 'text/plain' }])
        assert.equal(f.catalog.forgetRemote({ ...source, ...patch }), false);
      assert.equal(f.catalog.remoteSources.length, 1);
      assert.equal(f.catalog.forgetRemote(source), true); assert.equal(f.catalog.forgetRemote(source), false);
      assert.equal(f.channel.sent.length, before); assert.equal(f.catalog.remoteSources.length, 0);
      f.channel.receive(add); assert.equal(f.session.ready, true); assert.equal(f.received.length, 1);
      assert.equal(f.catalog.remoteSources.length, 0); assert.equal(f.channel.sent.at(-1).catalogSequence, 1);
      if (replay) {
        f.channel.receive({ ...add, catalogSequence: 2 });
        assert.equal(f.capabilities.at(-1).reason, 'invalid-frame'); assert.equal(f.received.length, 1);
      } else {
        f.channel.receive({ version: 5, type: 'file-source-close', sourceId: source.sourceId,
          sourceGeneration: source.sourceGeneration, sourceSequence: source.sourceSequence, catalogSequence: 2 });
        assert.equal(f.session.ready, true); assert.equal(f.received.length, 1);
        f.channel.receive({ ...add, catalogSequence: 3, sourceSequence: 2 });
        assert.equal(f.session.ready, true); assert.equal(f.catalog.remoteSources[0].sourceSequence, 2);
        assert.equal(f.catalog.forgetRemote(source), false); assert.equal(f.catalog.remoteSources.length, 1);
      }
    }
  });
  await check('malicious-future-unsent-or-wrong-generation-ACK-closes-only-files', () => {
    for (const kind of ['future', 'unsent', 'generation']) {
      const f = fixture();
      if (kind === 'unsent') f.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024;
      f.catalog.publish(metadata());
      f.channel.receive({ version: 5, type: 'file-source-ack', sourceGeneration: kind === 'generation' ? crypto.randomUUID() : f.generation,
        catalogSequence: kind === 'future' ? 2 : 1 });
      assert.equal(f.session.ready, false); assert.equal(f.capabilities.at(-1).reason, 'invalid-frame');
      assert.equal(f.catalog.busy, false); assert.equal(f.catalog.localSources.length, 0);
    }
  });
  await check('changed-metadata-old-closed-source-gap-and-generation-never-register', () => {
    for (const kind of ['metadata', 'closed', 'gap', 'generation', 'close-identity']) {
      const f = fixture(), add = f.add(metadata()); f.channel.receive(add);
      if (kind === 'closed') {
        const { name, sizeBytes, mediaType, ...identity } = add;
        f.channel.receive({ ...identity, type: 'file-source-close', catalogSequence: 2 });
      }
      const { name, sizeBytes, mediaType, ...identity } = add;
      f.channel.receive(kind === 'close-identity' ? { ...identity, type: 'file-source-close', catalogSequence: 2, sourceSequence: 2 }
        : { ...add, catalogSequence: kind === 'closed' ? 3 : kind === 'gap' ? 9 : 2,
          ...(kind === 'metadata' ? { sizeBytes: 1 } : {}), ...(kind === 'generation' ? { sourceGeneration: crypto.randomUUID() } : {}) });
      assert.equal(f.capabilities.at(-1).reason, 'invalid-frame');
      assert.equal(f.received.filter(e => e.operation === 'add').length, 1); assert.equal(f.catalog.remoteSources.length, 0);
    }
  });
  await check('callbacks-dispose-during-sent-and-received-do-not-revive-or-ACK', async () => {
    const sender = fixture({ changed(e, f) { if (e.state === 'sent') f.disposal = f.session.dispose(); } });
    assert.throws(() => sender.catalog.publish(metadata()), error => error.name === 'InvalidStateError');
    await sender.disposal; assert.equal(sender.catalog.busy, false); assert.equal(sender.catalog.localSources.length, 0);
    const receiver = fixture({ received(_e, f) { f.disposal = f.session.dispose(); } });
    receiver.channel.receive(receiver.add(metadata())); await receiver.disposal;
    assert.equal(receiver.channel.sent.some(frame => frame.type === 'file-source-ack'), false);
    assert.equal(receiver.catalog.remoteSources.length, 0);
  });
  await check('OperationError-retry-keeps-one-responsibility-and-deadline-releases-it', async () => {
    const f = fixture(); f.channel.fault = 'OperationError'; f.catalog.publish(metadata());
    const attempts = f.channel.attempts;
    const retryDeadline = performance.now() + 2000;
    while (f.channel.attempts === attempts) {
      assert.ok(performance.now() < retryDeadline, 'OperationError retry did not fire');
      await new Promise(resolve => nativeSetTimeout(resolve, 5));
    }
    assert.ok(f.channel.attempts > attempts); assert.equal(f.changes.length, 0);
    assert.equal(f.catalog.localSources.length, 1); assert.equal(f.catalog.publish(metadata()), null);
    f.channel.fault = null; f.channel.wake(); f.ack(1);
    assert.deepEqual(f.changes.map(e => e.state), ['sent', 'acknowledged']);
    await Promise.all(fixtures.map(item => item.session.dispose())); assert.equal(timers.size, 0);
    const timed = fixture(); timed.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024; timed.catalog.publish(metadata());
    assert.equal(timers.size, 1); [...timers][0].callback();
    assert.equal(timed.session.ready, false); assert.equal(timed.catalog.busy, false); assert.equal(timers.size, 0);
    assert.equal(timed.catalog.localSources.length, 0); assert.equal(timed.stopped, 1);
    assert.throws(() => timed.catalog.publish(metadata()), error => error.name === 'InvalidStateError');
  });
  await check('send-failure-disconnect-and-repeated-dispose-release-fixed-budget', async () => {
    for (const kind of ['send', 'disconnect', 'dispose']) {
      const f = fixture();
      if (kind === 'send') { f.channel.fault = 'NetworkError'; assert.throws(() => f.catalog.publish(metadata())); }
      else { f.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024; f.catalog.publish(metadata());
        if (kind === 'disconnect') f.session.disconnect(); else await f.session.dispose(); }
      await f.session.dispose(); await f.session.dispose();
      assert.equal(f.catalog.localSources.length, 0); assert.equal(f.catalog.busy, false); assert.equal(f.stopped, 1);
    }
    await Promise.all(fixtures.map(item => item.session.dispose()));
    assert.equal(timers.size, 0); assert.equal(m.fileResources.usedBytes, 0);
  });
  globalThis.setTimeout = nativeSetTimeout; globalThis.clearTimeout = nativeClearTimeout;
  report.native = await verifyFileCatalogBrowser(out);
} catch (error) { report.error = { message: error.message, stack: error.stack }; throw error; }
finally {
  await Promise.all(fixtures.map(f => f.session.dispose()));
  globalThis.setTimeout = nativeSetTimeout; globalThis.clearTimeout = nativeClearTimeout;
  report.cleanup = { catalogTimers: timers.size, reservedBytes: m.fileResources.usedBytes };
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2));
  console.log(`Report: ${out}/report.json`);
}
