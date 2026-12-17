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
  await check('repeated-unselected-cancel-from-changed-is-idempotent-without-recursive-publication', async () => {
    const batch = entries(2), id = batch[1].sourceId; let publications = 0;
    const f = fixture({ changed(e, f) { if (e.sourceId === id && e.targets[0].closure === 'cancelled') {
      assert.equal(++publications, 1, 'duplicate cancel must not republish identical state');
      f.nestedCancel = f.sender.cancel(id, 'b');
    } } });
    const b = f.add('b'); f.sender.submit(batch, ['b']);
    await f.sender.cancel(id, 'b'); await f.nestedCancel;
    await f.sender.cancel(id, 'b'); b.drain(); assert.equal(publications, 1); await f.dispose();
  });
  await check('cancel-unselected-queued-pending-sent-and-notified-preserves-other-targets', async () => {
    const f = fixture(), b = f.add('b'), c = f.add('c'), batch = entries(4);
    b.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024;
    f.sender.submit(batch, ['b', 'c']); c.drain();
    const cBefore = batch.map(e => f.sender.get(e.sourceId).targets[1]);
    const view = i => f.sender.get(batch[i].sourceId).targets[0];
    assert.equal(view(0).notification, 'pending'); assert.equal(view(3).notification, 'queued');
    await f.sender.cancel(batch[3].sourceId, 'b');
    assert.equal(view(3).notification, 'cancelled'); assert.equal(view(3).closure, 'cancelled');
    await f.sender.cancel(batch[0].sourceId, 'b');
    assert.equal(view(0).notification, 'cancelled'); assert.equal(view(0).source, undefined);
    b.channel.bufferedAmount = 0; b.channel.wake();
    assert.equal(view(1).notification, 'sent');
    await f.sender.cancel(batch[1].sourceId, 'b');
    assert.equal(view(1).notification, 'sent'); assert.equal(view(1).closure, 'queued');
    b.request(batch[1].sourceId); assert.equal(b.channel.sent.at(-1).reason, 'unavailable');
    b.ack(); assert.equal(b.channel.sent.at(-1).type, 'file-source-close'); b.drain();
    assert.equal(view(1).notification, 'notified'); assert.equal(view(1).closure, 'acknowledged');
    assert.equal(view(2).notification, 'notified');
    await f.sender.cancel(batch[2].sourceId, 'b'); b.drain();
    const frames = b.channel.sent.length;
    for (const entry of batch) {
      await f.sender.cancel(entry.sourceId, 'b');
      const source = f.sender.get(entry.sourceId);
      assert.equal(source.hasSource, true); assert.equal(source.closing, false);
      assert.equal(source.targets[0].content, 'idle'); assert.equal(source.targets[0].cleanup, 'none');
    }
    assert.equal(b.channel.sent.length, frames); assert.equal(b.session.catalog.localSources.length, 0);
    assert.deepEqual(batch.map(e => f.sender.get(e.sourceId).targets[1]), cBefore);
    assert.equal(f.sender.activeCount, 0); assert.equal(f.cancels.length, 0); assert.equal(b.events.length, 0);
    assert.equal(m.fileResources.usedBytes, 65536); await f.dispose();
  });
  await check('cancelled-notifications-retry-before-and-after-close-ACK-without-closing-missing-source', async () => {
    for (const stage of ['queued', 'pending', 'sent', 'notified', 'closed']) {
      const f = fixture(), b = f.add('b'), batch = entries(stage === 'queued' ? 2 : 1), id = batch.at(-1).sourceId;
      if (stage === 'pending') b.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024;
      f.sender.submit(batch, ['b']);
      if (['notified', 'closed'].includes(stage)) b.drain();
      const previous = f.sender.get(id).targets[0].source;
      await f.sender.cancel(id, 'b');
      if (stage === 'closed') b.drain();
      const closes = b.channel.sent.filter(e => e.type === 'file-source-close').length;
      assert.equal(f.sender.retry(id, 'b'), true); assert.equal(f.sender.retry(id, 'b'), false);
      b.channel.bufferedAmount = 0; b.channel.wake(); b.drain();
      const view = f.sender.get(id).targets[0];
      assert.equal(view.notification, 'notified'); assert.equal(view.closure, 'none'); assert.equal(view.retrying, false);
      assert.equal(view.content, 'idle'); assert.equal(view.cleanup, 'none'); assert.equal(b.events.length, 0);
      if (previous) assert.ok(view.source.sourceSequence > previous.sourceSequence);
      if (stage === 'closed') assert.equal(b.channel.sent.filter(e => e.type === 'file-source-close').length, closes);
      assert.equal(b.session.catalog.localSources.filter(s => s.sourceId === id).length, 1);
      if (previous) for (const operation of ['add', 'close']) {
        const before = f.sender.get(id);
        assert.equal(f.sender.catalogChanged('b', { operation, state: 'acknowledged', source: previous }), false);
        assert.deepEqual(f.sender.get(id), before);
      }
      await f.dispose();
    }
  });
  await check('cancel-retry-at-every-close-and-new-add-boundary-never-revives-without-new-action', async () => {
    for (const stage of ['close-queued', 'close-pending', 'close-sent', 'add-pending', 'add-sent']) {
      const f = fixture(), b = f.add('b'), batch = entries(1), id = batch[0].sourceId;
      f.sender.submit(batch, ['b']); b.drain(); b.request(id); await f.sender.cancel(id, 'b');
      if (stage === 'close-queued') f.sender.submit(entries(1), ['b']);
      if (stage === 'close-pending') b.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024;
      assert.equal(f.sender.retry(id, 'b'), true);
      if (stage.startsWith('add-')) {
        if (stage === 'add-pending') b.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024;
        b.ack();
        assert.equal(f.sender.get(id).targets[0].notification, stage === 'add-pending' ? 'pending' : 'sent');
      } else assert.equal(f.sender.get(id).targets[0].closure, stage.slice(6));
      const old = f.sender.get(id).targets[0].source;
      await f.sender.cancel(id, 'b'); await f.sender.cancel(id, 'b');
      assert.equal(f.sender.get(id).targets[0].retrying, false);
      const adds = b.channel.sent.filter(e => e.type === 'file-source-add' && e.sourceId === id).length;
      b.channel.bufferedAmount = 0; b.channel.wake(); b.drain();
      assert.equal(b.channel.sent.filter(e => e.type === 'file-source-add' && e.sourceId === id).length, adds);
      assert.equal(b.session.catalog.localSources.some(s => s.sourceId === id), false);
      assert.equal(f.sender.get(id).hasSource, true);
      assert.equal(f.sender.retry(id, 'b'), true); b.drain();
      const view = f.sender.get(id).targets[0];
      assert.ok(view.source.sourceSequence > old.sourceSequence); assert.equal(view.notification, 'notified');
      assert.equal(f.sender.activeCount, 0); assert.equal(view.content, 'idle'); await f.dispose();
    }
  });
  await check('cancel-reentry-during-retry-binding-wins-and-newer-retry-is-not-overwritten', async () => {
    for (const again of [false, true]) {
      let reenter = false; const batch = entries(1), id = batch[0].sourceId;
      const f = fixture({ changed(e, f) { if (reenter && e.sourceId === id && e.targets[0].retrying) {
        reenter = false; f.cancelled = f.sender.cancel(id, 'b');
        if (again) f.nextRetry = f.sender.retry(id, 'b');
      } } });
      const old = f.add('b'); f.sender.submit(batch, ['b']); old.drain();
      const next = f.add('b'); reenter = true;
      assert.equal(f.sender.retry(id, 'b'), false); await f.cancelled;
      assert.equal(next.channel.sent.filter(e => e.type === 'file-source-add').length, again ? 1 : 0);
      if (again) { assert.equal(f.nextRetry, true); next.drain(); }
      else {
        assert.equal(f.sender.get(id).targets[0].retrying, false);
        assert.equal(f.sender.retry(id, 'b'), true); next.drain();
      }
      assert.equal(f.sender.get(id).targets[0].source.sourceGeneration, next.generation);
      assert.equal(f.sender.get(id).targets[0].notification, 'notified'); await f.dispose();
    }
  });
  await check('cancel-notification-callbacks-can-close-dispose-or-explicitly-retry', async () => {
    for (const action of ['close', 'dispose', 'retry']) {
      let reenter = false; const batch = entries(1), id = batch[0].sourceId;
      const f = fixture({ changed(e, f) { if (reenter && e.targets[0].notification === 'cancelled') {
        reenter = false;
        f.action = action === 'close' ? f.sender.close(id) : action === 'dispose' ? f.sender.dispose() : f.sender.retry(id, 'b');
      } } });
      const b = f.add('b'); b.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024; f.sender.submit(batch, ['b']); reenter = true;
      await f.sender.cancel(id, 'b'); await f.action;
      b.channel.bufferedAmount = 0; b.channel.wake();
      if (action === 'retry') {
        assert.equal(f.action, true); b.drain(); assert.equal(f.sender.get(id).targets[0].notification, 'notified');
        assert.equal(b.channel.sent.filter(e => e.type === 'file-source-add').length, 1);
      } else {
        assert.equal(f.sender.get(id), undefined);
        assert.equal(b.channel.sent.filter(e => e.type === 'file-source-add').length, 0);
      }
      await f.dispose();
    }
  });
  await check('cancel-reentry-closing-and-reusing-id-retains-new-source-and-other-target', async () => {
    let reenter = false; const batch = entries(1), id = batch[0].sourceId;
    const f = fixture({ changed(e, f) { if (reenter && e.targets[0].closure === 'cancelled') {
      reenter = false; f.closed = f.sender.close(id);
      assert.deepEqual(f.sender.submit(batch, ['b']).admitted, [id]);
    } } });
    const b = f.add('b'); b.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024; f.sender.submit(batch, ['b']); reenter = true;
    await f.sender.cancel(id, 'b'); await f.closed;
    b.channel.bufferedAmount = 0; b.channel.wake(); b.drain();
    assert.equal(f.sender.get(id).hasSource, true); assert.equal(f.sender.get(id).targets[0].notification, 'notified');
    assert.equal(b.session.catalog.localSources.length, 1); await f.dispose();
  });
  await check('notification-cancel-does-not-erase-pending-or-failed-selected-cleanup', async () => {
    let release; const gate = new Promise(resolve => { release = resolve; });
    const f = fixture({ expectedCleanupError: 'CancelCleanupError', cancel: async actual => {
      await actual; await gate; throw new DOMException('Injected cleanup failure', 'CancelCleanupError'); } });
    const b = f.add('b'), batch = entries(2), selected = batch[0].sourceId, idle = batch[1].sourceId;
    f.sender.submit(batch, ['b']); b.drain(); b.request(selected);
    const cancelled = f.sender.cancel(selected, 'b');
    assert.equal(f.sender.cancel(selected, 'b'), cancelled);
    const before = f.sender.get(selected);
    await f.sender.cancel(idle, 'b'); b.drain();
    assert.deepEqual(f.sender.get(selected), before);
    release(); await assert.rejects(cancelled, { name: 'CancelCleanupError' });
    const failure = f.sender.get(selected);
    await f.sender.cancel(idle, 'b'); await f.sender.cancel(selected, 'b');
    assert.deepEqual(f.sender.get(selected), failure); assert.equal(f.cancels.length, 1);
    assert.equal(f.errors.length, 1); assert.equal(f.sender.retry(idle, 'b'), false);
    await assert.rejects(f.sender.close(selected), { name: 'CancelCleanupError' }); await f.dispose();
  });
  await check('explicit-retry-replaces-only-failed-original-target-after-close-ACK', async () => {
    const f = fixture(), b = f.add('b'), c = f.add('c'), batch = entries(1), id = batch[0].sourceId;
    f.sender.submit(batch, ['b', 'c']); b.drain(); c.drain();
    const before = f.sender.get(id).targets[1], oldSource = b.session.catalog.localSources[0];
    assert.equal(f.sender.retry(id, 'b'), false); // An unselected available row is not a failure.
    assert.equal(f.sender.retry(id, 'new'), false);
    b.request(id); const oldEvent = b.events.at(-1);
    await f.sender.cancel(id, 'b');
    const events = b.events.length;
    assert.equal(f.sender.retry(id, 'b'), true);
    assert.equal(f.sender.retry(id, 'b'), false);
    assert.equal(b.channel.sent.at(-1).type, 'file-source-close');
    assert.equal(f.sender.get(id).targets[0].retrying, true);
    assert.equal(f.sender.requested('b', oldEvent.catalogRequest), 'unavailable');
    b.ack(); // Only this close ACK can permit the new add.
    const next = b.session.catalog.localSources[0];
    assert.equal(next.sourceId, id); assert.ok(next.sourceSequence > oldSource.sourceSequence);
    assert.equal(f.sender.get(id).targets[0].notification, 'sent');
    assert.equal(f.sender.catalogChanged('b', { operation: 'add', state: 'acknowledged', source: oldSource }), false);
    assert.equal(f.sender.catalogChanged('b', { operation: 'close', state: 'acknowledged', source: oldSource }), false);
    assert.equal(f.sender.transfer(oldEvent), false);
    assert.equal(b.events.length, events); assert.equal(f.sender.activeCount, 0);
    assert.equal(m.fileResources.usedBytes, 65536);
    b.drain(); assert.equal(f.sender.get(id).targets[0].retrying, false);
    assert.deepEqual(f.sender.get(id).targets[1], before);
    const selected = b.request(id, 2);
    assert.notEqual(selected.requestId, oldEvent.catalogRequest.requestId);
    assert.equal(selected.sourceSequence, next.sourceSequence);
    assert.equal(f.sender.get(id).targets[0].content, 'offered');
    await f.dispose();
  });
  await check('retry-retains-sent-add-ACK-and-serializes-behind-other-catalog-operation', async () => {
    const f = fixture(), b = f.add('b'), batch = entries(2), id = batch[0].sourceId;
    f.sender.submit(batch, ['b']); // Content may finish before the first add ACK arrives.
    b.request(id); await f.sender.cancel(id, 'b');
    assert.equal(f.sender.retry(id, 'b'), true);
    assert.equal(b.channel.sent.filter(e => e.type === 'file-source-close').length, 0);
    b.ack(); assert.equal(b.channel.sent.at(-1).type, 'file-source-close');
    assert.equal(f.sender.get(id).targets[0].retrying, true, 'old add ACK must not finish the retry');
    b.drain(); assert.equal(b.session.catalog.localSources.length, 2);
    assert.equal(b.channel.sent.filter(e => e.type === 'file-source-add' && e.sourceId === id).length, 2);
    b.request(id, 2); await f.sender.cancel(id, 'b');
    const more = entries(1); f.sender.submit(more, ['b']);
    assert.equal(f.sender.retry(id, 'b'), true);
    assert.equal(b.channel.sent.at(-1).sourceId, more[0].sourceId);
    b.drain(); assert.equal(b.session.catalog.localSources.length, 3);
    assert.ok(f.sender.get(id).targets[0].source.sourceSequence > f.sender.get(more[0].sourceId).targets[0].source.sourceSequence);
    await f.dispose();
  });
  await check('retry-rebinds-only-explicit-original-target-and-reentry-cannot-duplicate', async () => {
    let reenter = false;
    const f = fixture({ changed(e, f) { if (reenter) { reenter = false; f.nestedRetry = f.sender.retry(e.sourceId, 'b'); } } });
    const old = f.add('b'), batch = entries(1), id = batch[0].sourceId;
    f.sender.submit(batch, ['b', 'missing']); old.drain();
    const oldSource = old.session.catalog.localSources[0];
    const next = f.add('b'); reenter = true; // Adapter changed before old stopped callback.
    assert.equal(f.sender.retry(id, 'b'), true);
    assert.equal(f.nestedRetry, false); next.drain();
    assert.notEqual(f.sender.get(id).targets[0].source.sourceGeneration, oldSource.sourceGeneration);
    assert.equal(next.channel.sent.filter(e => e.type === 'file-source-add').length, 1);
    assert.equal(f.sender.catalogChanged('b', old.changes[0]), false);
    await old.session.dispose(); f.sender.stopped('b');
    assert.equal(f.sender.get(id).targets[0].closure, 'none');
    const missing = f.add('missing'); assert.equal(missing.session.catalog.localSources.length, 0);
    assert.equal(f.sender.retry(id, 'missing'), true); missing.drain();
    assert.equal(f.sender.get(id).targets[1].notification, 'notified');
    assert.equal(f.sender.retry(id, 'new'), false);
    await f.dispose();
  });
  await check('retry-pending-cleanup-and-failure-never-release-or-erase-old-responsibility', async () => {
    for (const fails of [false, true]) {
      let release; const gate = new Promise(resolve => { release = resolve; });
      const f = fixture({ expectedCleanupError: fails ? 'RetryCleanupError' : undefined,
        cancel: async actual => { await actual; await gate; if (fails) throw new DOMException('Injected retry barrier', 'RetryCleanupError'); } });
      const b = f.add('b'), batch = entries(1), id = batch[0].sourceId;
      f.sender.submit(batch, ['b']); b.drain(); b.request(id);
      const cancelled = f.sender.cancel(id, 'b');
      const before = f.sender.get(id);
      assert.equal(f.sender.retry(id, 'b'), false); assert.deepEqual(f.sender.get(id), before);
      release();
      if (fails) {
        await assert.rejects(cancelled, { name: 'RetryCleanupError' });
        assert.equal(f.sender.retry(id, 'b'), false); assert.equal(f.sender.get(id).targets[0].cleanup, 'failed');
      } else {
        await cancelled; assert.equal(f.sender.retry(id, 'b'), true); b.drain();
      }
      await f.dispose();
    }
  });
  await check('retry-close-and-dispose-during-reentry-never-republish-or-read', async () => {
    for (const action of ['close', 'dispose']) for (const replace of [false, true]) {
      let reenter = false;
      const f = fixture({ changed(e, f) { if (reenter && e.targets[0].retrying) {
        reenter = false; f.stopped = action === 'close' ? f.sender.close(e.sourceId) : f.sender.dispose(); } } });
      const b = f.add('b'), batch = entries(1), id = batch[0].sourceId;
      f.sender.submit(batch, ['b']); b.drain(); b.request(id); await f.sender.cancel(id, 'b');
      const current = replace ? f.add('b') : b;
      reenter = true; f.sender.retry(id, 'b'); await f.stopped;
      if (action === 'close') current.drain();
      assert.equal(f.sender.get(id), undefined);
      assert.equal(b.channel.sent.filter(e => e.type === 'file-source-add').length, 1);
      if (replace) assert.equal(current.channel.sent.filter(e => e.type === 'file-source-add').length, 0);
      assert.equal(f.sender.retry(id, 'b'), false); await f.dispose();
    }
  });
  await check('rejected-and-failed-attempts-retry-with-fresh-identities-and-clear-only-old-diagnostics', async () => {
    const f = fixture(), b = f.add('b'), batch = entries(1), id = batch[0].sourceId;
    f.sender.submit(batch, ['b']); b.drain();
    for (const [index, state] of ['rejected', 'failed', 'rejected', 'failed'].entries()) {
      const previous = b.session.catalog.localSources[0], offer = b.session.content.offer;
      if (state === 'failed') b.session.content.offer = () => { throw new DOMException('Injected unreadable source', 'NotReadableError'); };
      b.request(id, index + 1);
      b.session.content.offer = offer;
      if (state === 'rejected') b.channel.receive({ version: 5, type: 'file-reject', transferId: b.events.at(-1).transferId, reason: 'declined' });
      await f.sender.cancel(id, 'b'); // The captured terminal cleanup promise.
      assert.equal(f.sender.get(id).targets[0].content, state);
      assert.equal(f.sender.retry(id, 'b'), true); b.drain();
      const view = f.sender.get(id).targets[0];
      assert.ok(view.source.sourceSequence > previous.sourceSequence);
      assert.equal(view.errorName, undefined); assert.equal(view.cleanup, 'none'); assert.equal(view.content, 'idle');
      assert.equal(f.sender.size, 1); assert.equal(f.sender.activeCount, 0); assert.equal(b.session.catalog.localSources.length, 1);
    }
    await f.dispose();
  });
  await check('interrupted-retry-stops-until-another-explicit-action-on-ready-owner', async () => {
    const f = fixture(), b = f.add('b'), batch = entries(1), id = batch[0].sourceId;
    f.sender.submit(batch, ['b']); b.drain(); b.request(id); await f.sender.cancel(id, 'b');
    assert.equal(f.sender.retry(id, 'b'), true); // Close sent, ACK not received.
    await f.sender.removeMember('b', 'connection-interrupted'); await b.session.dispose();
    assert.equal(f.sender.get(id).targets[0].retrying, false);
    assert.equal(f.sender.retry(id, 'b'), false); // No usable replacement yet.
    const next = f.add('b'); assert.equal(next.session.catalog.localSources.length, 0);
    assert.equal(f.sender.retry(id, 'b'), true); next.drain();
    assert.equal(f.sender.get(id).targets[0].channelReason, undefined);
    assert.equal(next.session.catalog.localSources.length, 1); await f.dispose();
  });
  await check('retry-rebind-reentry-closing-and-reusing-source-id-cannot-delete-new-source', async () => {
    let reenter = false; const batch = entries(1), id = batch[0].sourceId;
    const f = fixture({ changed(e, f) { if (reenter && e.targets[0].retrying) {
      reenter = false; f.closed = f.sender.close(id);
      assert.deepEqual(f.sender.submit(batch, ['b']).admitted, [id]);
    } } });
    const old = f.add('b'); f.sender.submit(batch, ['b']); old.drain();
    const next = f.add('b'); reenter = true;
    assert.equal(f.sender.retry(id, 'b'), false); await f.closed; next.drain();
    assert.equal(f.sender.get(id)?.hasSource, true);
    assert.equal(f.sender.get(id).targets[0].notification, 'notified');
    assert.equal(f.sender.get(id).targets[0].source.sourceGeneration, next.generation);
    assert.equal(next.session.catalog.localSources.length, 1); await f.dispose();
  });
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
    b.channel.bufferedAmount = m.FILE_BUFFER_BYTES_MAX + 16 * 1024;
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
