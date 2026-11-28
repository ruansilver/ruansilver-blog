import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { verifyFileCatalogBrowser } from './file-catalog-browser.mjs';

const out = `output/v24-s041-file-sender/run-${process.pid}`;
await mkdir(out, { recursive: true });
const bundle = await build({ stdin: { contents: `export * from './src/lib/transfer/file-sender';
  export * from './src/lib/transfer/file-session'; export * from './src/lib/transfer/file-resources';`,
  resolveDir: process.cwd(), loader: 'ts' }, bundle: true, write: false, format: 'esm', platform: 'node' });
const m = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const report = { scope: 'Sender owner with real v5 sessions and deterministic channel boundaries; native three-context verification separately labelled.', results: [] };
const fixtures = [], tick = () => new Promise(resolve => setTimeout(resolve, 0));
const check = async (name, run) => { report.stage = name; await run(); report.results.push({ name, passed: true }); console.log('PASS ' + name); };
const entries = (n, name) => Array.from({ length: n }, (_, i) => ({ sourceId: crypto.randomUUID(), file: new File([String(i)], name ?? `file-${i}.bin`) }));
class Channel extends EventTarget {
  readyState = 'open'; bufferedAmount = 0; sent = [];
  send(wire) { this.sent.push(typeof wire === 'string' ? JSON.parse(wire) : wire); }
  close() { this.readyState = 'closed'; }
  receive(frame) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })); }
  wake() { this.dispatchEvent(new Event('bufferedamountlow')); }
}
function fixture(options = {}) {
  const f = { peers: new Map(), all: [], snapshots: [], errors: [], cancels: [], releases: [] };
  f.files = {
    catalog: id => { const p = f.peers.get(id); if (!p?.session.ready) throw new DOMException('Unavailable', 'InvalidStateError'); return p.session.catalog; },
    content: id => { const p = f.peers.get(id); if (!p?.session.ready) throw new DOMException('Unavailable', 'InvalidStateError'); return p.session.content; },
    generations: id => f.peers.get(id)?.session.generations ?? null,
    cancel(id, transferId) {
      const p = f.all.find(p => p.id === id && p.session.hasTransfer(transferId));
      f.cancels.push({ id, transferId, owner: p?.generation });
      const actual = p?.session.cancel(transferId) ?? Promise.resolve();
      return options.cancel ? options.cancel(actual, f) : actual;
    },
  };
  f.sender = m.createFileSender(f.files, { changed: e => { f.snapshots.push(e); options.changed?.(e, f); }, cleanupError: e => f.errors.push(e) });
  f.add = id => {
    const p = { id, channel: new Channel(), remote: crypto.randomUUID(), events: [], changes: [], requests: [] };
    f.peers.set(id, p); f.all.push(p);
    p.session = m.createFileSession(id, p.channel, () => 65536, {
      transfer: e => { p.events.push(e); f.sender.transfer(e); options.transfer?.(e, f); }, cleanupError: e => f.errors.push(e),
    }, { version: 5, received: () => {}, stopped: () => f.sender.stopped(id),
      changed: e => { p.changes.push(e); f.sender.catalogChanged(id, e); options.catalogChanged?.(e, f); },
      requested: request => { p.requests.push(request); f.sender.requested(id, request); },
      requestReleased: request => { f.releases.push(f.sender.requestReleased(id, request)); options.released?.(request, f); } });
    p.generation = p.channel.sent[0].generation;
    p.channel.receive({ version: 5, type: 'file-hello', generation: p.remote });
    p.ack = () => {
      const frame = p.channel.sent.findLast(e => e.type === 'file-source-add' || e.type === 'file-source-close');
      p.channel.receive({ version: 5, type: 'file-source-ack', sourceGeneration: p.generation, catalogSequence: frame.catalogSequence });
    };
    p.drain = () => { let count = 0; while (p.session.catalog.busy) { assert.ok(++count < 500); p.ack(); } return count; };
    p.request = (sourceId, sequence = 1) => {
      const source = p.session.catalog.localSources.find(s => s.sourceId === sourceId);
      const request = { ...source, version: 5, type: 'file-source-request', requestId: crypto.randomUUID(), requestSequence: sequence, requestGeneration: p.remote };
      p.channel.receive(request); return request;
    };
    return p;
  };
  f.dispose = async () => { await f.sender.dispose().catch(error => { f.disposeError = error.name;
    if (error.name !== options.expectedCleanupError) throw error; });
    for (const p of f.all) await p.session.dispose(); };
  fixtures.push(f); return f;
}
try {
  await check('33-and-40-owned-before-callbacks-no-source-cap-or-content-work', async () => {
    for (const count of [33, 40]) {
      const batch = entries(count, 'same.bin'); let reentered = false;
      const f = fixture({ changed(_e, f) { if (!reentered) { reentered = true;
        assert.equal(f.sender.size, count); assert.equal(f.sender.submit(batch, ['b']).admitted.length, 0); } } });
      const b = f.add('b'), c = f.add('c'), targets = ['b', 'c'];
      const result = f.sender.submit(batch, targets); targets.push('new');
      assert.equal(result.admitted.length, count); assert.equal(result.retained.length, 0);
      assert.equal(new Set(batch.map(e => e.sourceId)).size, count);
      assert.equal(b.channel.sent.filter(e => e.type === 'file-source-add').length, 1);
      assert.equal(f.sender.get(batch[0].sourceId).targets[0].notification, 'sent');
      c.drain(); assert.equal(c.session.catalog.localSources.length, count);
      assert.equal(b.session.catalog.localSources.length, 1); // First peer never ACKed yet.
      b.drain();
      assert.ok(batch.every(e => f.sender.get(e.sourceId).targets.every(t => t.notification === 'notified')));
      assert.equal(f.sender.activeCount, 0); assert.equal(b.events.length + c.events.length, 0);
      assert.equal(m.fileResources.usedBytes, 65536);
      const newcomer = f.add('new'); assert.equal(newcomer.session.catalog.localSources.length, 0);
      await f.dispose();
    }
  });
  await check('metadata-errors-and-unavailable-targets-remain-explicit-with-valid-batch', async () => {
    const f = fixture(), b = f.add('b'); const batch = [...entries(1), ...entries(1, '"'.repeat(820)), ...entries(1, '../bad'), ...entries(1)];
    const addWire = JSON.stringify({ version: 5, type: 'file-source-add', sourceId: batch[1].sourceId,
      sourceGeneration: b.generation, sourceSequence: Number.MAX_SAFE_INTEGER, catalogSequence: Number.MAX_SAFE_INTEGER,
      name: batch[1].file.name, sizeBytes: batch[1].file.size, mediaType: batch[1].file.type });
    assert.ok(Buffer.byteLength(addWire) < 2048); // The later full offer, not this add, exceeds the limit.
    const result = f.sender.submit(batch, ['b', 'missing']);
    assert.deepEqual(result.admitted, [batch[0].sourceId, batch[3].sourceId]);
    assert.deepEqual(result.retained.map(e => e.reason), ['metadata', 'metadata']);
    assert.ok(result.retained.every(e => e.errorName === 'DataError'));
    b.drain(); assert.equal(b.session.catalog.localSources.length, 2);
    assert.equal(f.sender.get(batch[0].sourceId).targets[1].notification, 'unavailable');
    assert.throws(() => f.sender.submit(entries(1), ['1', '2', '3', '4', '5', '6']), RangeError);
    await f.dispose();
  });
  await check('queued-unsent-sent-awaiting-ACK-and-notified-close-are-distinct', async () => {
    const f = fixture(), b = f.add('b'), batch = entries(4);
    b.channel.bufferedAmount = 32768;
    f.sender.submit(batch, ['b']);
    assert.equal(f.sender.get(batch[0].sourceId).targets[0].notification, 'pending');
    await f.sender.close(batch[3].sourceId); assert.equal(f.sender.get(batch[3].sourceId), undefined);
    await f.sender.close(batch[0].sourceId); assert.equal(f.sender.get(batch[0].sourceId), undefined);
    b.channel.bufferedAmount = 0; b.channel.wake();
    assert.equal(f.sender.get(batch[1].sourceId).targets[0].notification, 'sent');
    await f.sender.close(batch[1].sourceId);
    assert.equal(f.sender.get(batch[1].sourceId).hasSource, false);
    assert.equal(b.channel.sent.filter(e => e.type === 'file-source-close').length, 0);
    const request = b.request(batch[1].sourceId); assert.equal(b.events.length, 0);
    assert.equal(b.channel.sent.at(-1).type, 'file-source-reject');
    b.ack(); assert.equal(b.channel.sent.at(-1).type, 'file-source-close'); b.drain();
    assert.equal(f.sender.get(batch[1].sourceId), undefined);
    assert.equal(f.sender.get(batch[2].sourceId).targets[0].notification, 'notified');
    await f.sender.close(batch[2].sourceId); b.drain(); assert.equal(f.sender.size, 0);
    assert.equal(b.session.catalog.localSources.length, 0);
    assert.equal(f.sender.requested('b', request), 'unavailable');
    await f.dispose();
  });
  await check('full-request-selection-single-outgoing-and-release-is-not-cancel', async () => {
    const f = fixture(), b = f.add('b'), c = f.add('c'), batch = entries(3);
    f.sender.submit(batch, ['b', 'c']); b.drain(); c.drain();
    const request = b.request(batch[2].sourceId);
    assert.equal(f.releases.at(-1), true); assert.equal(f.sender.activeCount, 1);
    assert.equal(f.sender.get(batch[2].sourceId).targets[0].content, 'offered');
    assert.equal(f.sender.get(batch[0].sourceId).targets[0].content, 'idle');
    const firstId = b.events.at(-1).transferId;
    assert.equal(f.sender.transfer({ ...b.events.at(-1), transferId: crypto.randomUUID() }), false);
    assert.equal(f.sender.transfer({ ...b.events.at(-1), catalogRequest: { ...request, requestId: crypto.randomUUID() } }), false);
    b.request(batch[1].sourceId, 2); assert.equal(b.channel.sent.at(-1).reason, 'busy');
    c.request(batch[1].sourceId); assert.equal(f.sender.activeCount, 2);
    b.channel.receive({ ...request, type: 'file-source-cancel' });
    await f.sender.cancel(batch[2].sourceId, 'b'); assert.equal(f.sender.get(batch[2].sourceId).targets[0].cleanup, 'complete');
    assert.ok(f.cancels.some(e => e.transferId === firstId));
    b.channel.receive(request); assert.equal(b.events.filter(e => e.state === 'offered').length, 1);
    await f.sender.cancel(batch[1].sourceId, 'c'); await f.dispose();
  });
  await check('reentrant-close-during-sent-and-dispose-during-request-handoff', async () => {
    let closing = false;
    const f = fixture({ catalogChanged(e, f) { if (e.state === 'sent' && e.operation === 'add' && !closing) {
      closing = true; f.closed = f.sender.close(e.source.sourceId); } } });
    const b = f.add('b'), batch = entries(2); f.sender.submit(batch, ['b']); await f.closed;
    b.drain(); assert.equal(f.sender.get(batch[0].sourceId), undefined);
    await f.dispose();
    const g = fixture({ released(_r, f) { f.disposal = f.sender.dispose(); } }); const c = g.add('c'), next = entries(1);
    g.sender.submit(next, ['c']); c.drain(); c.request(next[0].sourceId);
    await g.disposal; assert.equal(g.sender.activeCount, 0); assert.equal(g.sender.size, 0);
    assert.equal(g.cancels.length, 1); assert.ok(g.cancels[0].transferId); await g.dispose();
  });
  await check('close-ACK-and-old-owner-replacement-do-not-settle-captured-cleanup', async () => {
    let release; const gate = new Promise(resolve => { release = resolve; });
    const f = fixture({ cancel: async actual => { await actual; await gate; } });
    const b = f.add('b'), batch = entries(1); f.sender.submit(batch, ['b']); b.drain();
    const oldRequest = b.request(batch[0].sourceId), oldEvent = b.events.at(-1);
    let cleaned = false; const closed = f.sender.close(batch[0].sourceId).then(() => { cleaned = true; });
    b.drain(); await tick(); assert.equal(cleaned, false);
    assert.equal(f.sender.get(batch[0].sourceId).targets[0].closure, 'acknowledged');
    assert.equal(f.sender.get(batch[0].sourceId).targets[0].cleanup, 'pending');
    const removed = f.sender.removeMember('b'); await b.session.dispose(); const replacement = f.add('b');
    const next = entries(1); f.sender.submit(next, ['b']); replacement.drain();
    const before = f.sender.get(next[0].sourceId);
    assert.equal(f.sender.catalogChanged('b', b.changes[0]), false);
    assert.equal(f.sender.requested('b', oldRequest), 'unavailable'); f.sender.stopped('b');
    f.sender.transfer(oldEvent); assert.deepEqual(f.sender.get(next[0].sourceId), before);
    assert.equal(replacement.session.catalog.localSources.length, 1);
    release(); await closed; await removed; assert.equal(f.sender.get(batch[0].sourceId), undefined);
    assert.deepEqual(f.sender.get(next[0].sourceId), before); await f.dispose();
  });
  await check('cleanup-rejection-seals-admission-and-dispose-retains-error', async () => {
    const f = fixture({ expectedCleanupError: 'SenderCleanupError',
      cancel: async actual => { await actual; throw new DOMException('Injected cancellation barrier failure', 'SenderCleanupError'); } });
    const b = f.add('b'), batch = entries(1); f.sender.submit(batch, ['b']); b.drain(); b.request(batch[0].sourceId);
    await assert.rejects(f.sender.close(batch[0].sourceId), { name: 'SenderCleanupError' }); await tick();
    assert.equal(f.errors.length, 1); assert.equal(f.sender.get(batch[0].sourceId).targets[0].cleanup, 'failed');
    b.drain(); // A later close ACK must not erase the cleanup failure record.
    assert.equal(f.sender.get(batch[0].sourceId)?.targets[0].cleanup, 'failed');
    assert.equal(f.sender.submit(entries(1), ['b']).retained[0].reason, 'unavailable');
    await assert.rejects(f.sender.dispose(), { name: 'SenderCleanupError' }); await f.dispose();
    assert.equal(f.disposeError, 'SenderCleanupError');
  });
  await check('member-revocation-precedes-callback-reentry-and-failed-peer-keeps-fast-peer', async () => {
    let reenter = false;
    const f = fixture({ changed(e, f) { if (reenter && e.targets.some(t => t.closure === 'unavailable')) {
      reenter = false; f.sender.submit(entries(1), ['c']); } } });
    const b = f.add('b'), c = f.add('c'), batch = entries(40); f.sender.submit(batch, ['b', 'c']);
    reenter = true; await f.sender.removeMember('b', 'connection-interrupted'); c.drain();
    assert.equal(c.session.catalog.localSources.length, 41);
    assert.ok(batch.every(e => f.sender.get(e.sourceId).targets[0].closure === 'unavailable'));
    assert.equal(f.sender.get(batch[0].sourceId).targets[0].channelReason, 'connection-interrupted');
    await b.session.dispose(); await f.dispose();
  });
  await check('stop-followed-by-channel-reason-preserves-original-target-diagnosis', async () => {
    const f = fixture(), b = f.add('b'), batch = entries(2); f.sender.submit(batch, ['b']);
    b.channel.receive({ version: 5, type: 'file-source-ack', sourceGeneration: b.generation, catalogSequence: 2 });
    assert.equal(f.sender.get(batch[0].sourceId).targets[0].notification, 'unavailable');
    f.sender.stopped('b', 'invalid-frame'); // capability follows catalog.stopped in the session.
    assert.equal(f.sender.get(batch[0].sourceId).targets[0].channelReason, 'invalid-frame');
    await f.dispose();
  });
  await check('replacement-reentry-reuses-inner-binding-instead-of-losing-its-ACK', async () => {
    let replacing = false; const inner = entries(1);
    const f = fixture({ changed(e, f) { if (replacing && e.targets.some(t => t.closure === 'unavailable')) {
      replacing = false; f.sender.submit(inner, ['b']); } } });
    const old = f.add('b'); f.sender.submit(entries(1), ['b']); old.drain();
    // Public files adapter now points at a new native session before the old
    // stopped callback reaches this owner (explicit deterministic boundary).
    const next = f.add('b'), outer = entries(1); replacing = true;
    f.sender.submit(outer, ['b']); next.drain();
    assert.equal(f.sender.get(inner[0].sourceId).targets[0].notification, 'notified');
    assert.equal(f.sender.get(outer[0].sourceId).targets[0].notification, 'notified');
    await old.session.dispose(); assert.equal(f.sender.get(inner[0].sourceId).targets[0].closure, 'none');
    await f.dispose();
  });
  assert.equal(m.fileResources.usedBytes, 0);
  report.native = process.argv.includes('--unit-only') ? null : await verifyFileCatalogBrowser(out, { senderOwner: true });
} catch (error) { report.error = { message: error.message, stack: error.stack }; process.exitCode = 1; console.error(error); }
finally {
  for (const f of fixtures) await f.dispose();
  report.remainingResourceBytes = m.fileResources.usedBytes;
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2)); console.log(out);
}
