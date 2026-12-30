import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

export async function verifyRtcContentAdmission(fixture) {
  // Observe the live RTC owner's cleanup count, never the test's release count.
  const directory = path.resolve('src/lib/transfer');
  const source = await readFile(path.join(directory, 'rtc-session.ts'), 'utf8');
  const anchor = 'const fileCleanups = new Map<Peer, Promise<void>>();';
  assert.equal(source.split(anchor).length, 2);
  const bundle = await build({ stdin: { resolveDir: directory, loader: 'ts', contents:
    source.replace(anchor, anchor + '\ncallbacks.observeCount(() => fileCleanups.size);')
      + "\nexport { createFileReceiver } from './file-receiver'; export { fileResources } from './file-resources'; export { encodeFileChunk, decodeFileChunk } from './file-protocol';" },
    bundle: true, write: false, format: 'esm', platform: 'node' });
  const url = 'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64');
  const results = [];
  for (const scenario of ['capacity', 'failure', 'unhanded']) {
    results.push(await verifyScenario(scenario, await import(url + '#' + scenario), fixture));
  }
  return results;
}

async function verifyScenario(scenario, { createRtcSession, createFileReceiver, fileResources, encodeFileChunk, decodeFileChunk }, { pcs, tick, until }) {
  const capacity = scenario === 'capacity', unhanded = scenario === 'unhanded';
  const members = new Set(['a']), changes = [], transfers = [], gates = [], counts = [];
  const blocked = {};
  const refresh = () => rtc.members(Array.from(members, memberId => ({ memberId })));
  let retiredCount, reenter, callbackError, errors = 0, reads = 0, reservations = 0, resizes = 0;
  let receiver, receiverErrors = 0;
  function afterFailure() {
    try { reenter(); } catch (error) { callbackError = error; }
  }
  const reserve = fileResources.reserve;
  fileResources.reserve = bytes => {
    reservations++;
    const owner = reserve(bytes);
    const resize = owner?.resize;
    if (owner) owner.resize = size => { resizes++; return resize(size); };
    return owner;
  };
  const rtc = createRtcSession('a', () => true, {
    states() {}, text() {}, sent() {}, observeCount(read) { retiredCount = read; },
    file(event) { transfers.push(event); receiver?.transfer(event); },
    fileCatalog: {
      // Mirror the controller's owner failure signal for an unhanded download.
      canStartContent: () => !receiverErrors,
      received: (id, event) => receiver?.received(id, event),
      changed() {}, stopped() {}, requested() {},
      requestChanged(id, event) { changes.push(event); receiver?.requestChanged(id, event); },
    },
    fileCleanupError() { errors++; afterFailure(); },
  });
  const file = new File(['x'], 'fixture.bin');
  file.slice = (...args) => { reads++; return File.prototype.slice.call(file, ...args); };
  const metadata = () => ({ sourceId: crypto.randomUUID(), name: file.name, sizeBytes: file.size, mediaType: file.type });
  async function join(id) {
    members.add(id); refresh(); await tick();
    const dc = pcs.at(-1).channels[1];
    assert.ok(rtc.files.ready(id));
    const { local, remote } = rtc.files.generations(id);
    const catalog = rtc.files.catalog(id), content = rtc.files.content(id);
    const published = catalog.publish(metadata());
    dc.receive({ version: 5, type: 'file-source-ack', sourceGeneration: local, catalogSequence: 1 });
    const source = { ...metadata(), sourceGeneration: remote, sourceSequence: 1 };
    dc.receive({ version: 5, type: 'file-source-add', ...source, catalogSequence: 1 });
    assert.equal(dc.sent.at(-1).type, 'file-source-ack');
    let sequence = 0;
    function request() {
      const frame = { ...published, version: 5, type: 'file-source-request', requestId: crypto.randomUUID(),
        requestSequence: ++sequence, requestGeneration: remote };
      dc.receive(frame);
      return frame;
    }
    function offer(send = true) {
      const request = content.request(source);
      assert.ok(request);
      const frame = { ...request, type: 'file-offer', transferId: crypto.randomUUID(), chunkBytes: 16356 };
      if (send) dc.receive(frame);
      return frame;
    }
    return { id, dc, content, source, request, offer };
  }

  // Hold the remote accept and the first incoming chunk until exchange().
  async function begin(peer) {
    const { id, content, request, offer } = peer;
    const outgoing = content.offer(file, request()), incoming = offer().transferId;
    const writes = [];
    await rtc.files.accept(id, incoming, async () => ({
      write: async (offset, bytes) => writes.push([offset, ...bytes]),
      close: async () => ({ sizeBytes: 1 }), abort: async () => {},
    }));
    return async function exchange(cancel) {
      const { dc } = peer;
      const before = reads;
      dc.receive({ version: 5, type: 'file-accept', transferId: outgoing, writtenBytes: 0, sendLimitBytes: 1 });
      dc.receive(encodeFileChunk(incoming, 0, Uint8Array.of(120)));
      await until(() => dc.sent.some(f => f instanceof ArrayBuffer) && dc.sent.some(f => f.type === 'file-ack'), 'bidirectional data and ACK');
      assert.equal(reads, before + 1);
      const chunk = decodeFileChunk(dc.sent.find(f => f instanceof ArrayBuffer));
      assert.equal(chunk.transferId, outgoing); assert.deepEqual([...chunk.bytes], [120]); assert.deepEqual(writes, [[0, 120]]);
      if (cancel) {
        await rtc.files.cancel(id, outgoing); await rtc.files.cancel(id, incoming);
        assert.deepEqual(dc.sent.filter(f => f.type === 'file-cancel').map(f => f.transferId), [outgoing, incoming]);
        return;
      }
      const digest = { version: 5, sizeBytes: 1, sha256: createHash('sha256').update('x').digest('hex') };
      dc.receive({ version: 5, type: 'file-ack', transferId: outgoing, writtenBytes: 1, sendLimitBytes: 1 });
      dc.receive({ ...digest, type: 'file-end', transferId: incoming });
      await until(() => dc.sent.some(f => f.type === 'file-end') && dc.sent.some(f => f.type === 'file-delivered'), 'retry digests');
      for (const [type, transferId] of [['file-end', outgoing], ['file-delivered', incoming]]) {
        assert.deepEqual(dc.sent.find(f => f.type === type), { ...digest, type, transferId });
      }
      dc.receive({ ...digest, type: 'file-delivered', transferId: outgoing });
      assert.deepEqual(transfers.filter(e => e.state === 'delivered').map(e => e.transferId), [incoming, outgoing]);
    };
  }

  const opening = Promise.withResolvers();
  const cleanupError = new Error('sink cleanup failed');
  try {
    const c = await join('c'), preparing = await join('d'), offered = await join('e'), active = await join('f');
    const delayed = c.request(), late = c.offer(false);
    const pending = offered.offer().transferId, preparingId = preparing.offer().transferId;
    const acceptance = rtc.files.accept(preparing.id, preparingId, () => opening.promise);
    const exchange = await begin(active);
    assert.equal(reads, 0);
    // One remote request is awaiting our offer. Our own request is awaiting theirs.
    const checkBlocked = () => {
      const before = { reads, reservations, resizes };
      const sent = c.dc.sent.length;
      assert.ok(rtc.files.ready(c.id));
      assert.throws(() => rtc.files.content(c.id), { name: 'InvalidStateError' });
      assert.throws(() => c.content.offer(file, delayed), { name: 'InvalidStateError' });
      assert.ok(c.content.reject(delayed, 'busy'));
      const next = c.request();
      c.dc.receive(late);
      const { transferId, chunkBytes, ...fields } = late;
      assert.deepEqual(changes.at(-1), { request: { ...fields, type: 'file-source-request' }, state: 'rejected', reason: 'busy' });
      assert.equal(c.content.request(c.source), null);
      assert.throws(() => rtc.files.accept(offered.id, pending, () => assert.fail('unauthorized sink')), { name: 'InvalidStateError' });
      assert.deepEqual(c.dc.sent.slice(sent), [
        { ...delayed, type: 'file-source-reject', reason: 'busy' },
        { ...next, type: 'file-source-reject', reason: 'busy' },
        { version: 5, type: 'file-reject', transferId, reason: 'busy' },
      ]);
      Object.assign(blocked, { reads: reads - before.reads, reservations: reservations - before.reservations, resizes: resizes - before.resizes });
      assert.deepEqual(blocked, { reads: 0, reservations: 0, resizes: 0 });
    };
    reenter = checkBlocked;
    let retiredCancellationDone = false, abortCalls = 0;
    if (unhanded) {
      receiver = createFileReceiver(rtc.files, { changed() {}, cleanupError() { receiverErrors++; afterFailure(); } });
    }
    for (let i = 0; i < (capacity ? 5 : 1); i++) {
      const b = await join('b' + i);
      const gate = Promise.withResolvers(); gates.push(gate);
      const open = async () => ({ abort: async () => {
        abortCalls++;
        if (!capacity) throw cleanupError;
        await gate.promise;
      } });
      if (unhanded) {
        const selection = receiver.select(b.id, b.source, open);
        assert.equal(selection.state, 'waiting');
        assert.equal(selection.transferId, undefined);
        await assert.rejects(receiver.cancel(b.id, selection.intentId), cleanupError);
        assert.equal(receiver.get(b.id, b.source).cleanup, 'failed');
        assert.deepEqual(b.dc.sent.at(-1), { ...selection.request, type: 'file-source-cancel' });
        break;
      }
      const transferId = b.offer().transferId;
      await rtc.files.accept(b.id, transferId, open);
      if (!capacity) {
        await assert.rejects(rtc.files.cancel(b.id, transferId), cleanupError);
      } else {
        members.delete(b.id); refresh();
        if (!i) void rtc.files.cancel(b.id, transferId).then(() => { retiredCancellationDone = true; });
        await tick();
        assert.equal(abortCalls, i + 1); assert.equal(retiredCancellationDone, false);
        assert.equal(retiredCount(), i + 1);
        counts.push(retiredCount());
      }
    }
    if (capacity) checkBlocked();
    else {
      if (callbackError) throw callbackError;
      assert.deepEqual([errors, receiverErrors, abortCalls], unhanded ? [0, 1, 1] : [1, 0, 1]);
    }
    assert.equal(reads, 0);
    await rtc.files.reject(offered.id, pending);
    assert.equal(offered.dc.sent.at(-1).type, 'file-reject');
    let aborted = 0;
    opening.resolve({ abort: async () => { aborted++; } });
    await assert.rejects(acceptance, { name: 'FileBudgetError' });
    await tick();
    assert.equal(aborted, 1);
    assert.equal(preparing.dc.sent.some(f => f.type === 'file-accept'), false);
    assert.deepEqual(preparing.dc.sent.at(-1), { version: 5, type: 'file-cancel', transferId: preparingId, reason: 'failed' });
    const denied = transfers.find(e => e.transferId === preparingId && e.state === 'failed');
    assert.equal(denied?.errorStage, 'receive-accept');
    await exchange(true);
    if (!capacity) {
      await until(() => retiredCount() === 0, 'failed owner leaves pending set');
      assert.equal(c.content.request(c.source), null);
      assert.throws(() => rtc.files.content(c.id), { name: 'InvalidStateError' });
      if (unhanded) {
        await assert.rejects(receiver.dispose(), cleanupError);
        await rtc.dispose();
        assert.equal(fileResources.usedBytes, 0);
      } else {
        await assert.rejects(rtc.dispose(), cleanupError);
        assert.ok(fileResources.usedBytes > 0);
      }
    } else {
      const before = { reads, reservations, sent: c.dc.sent.length };
      gates[0].resolve();
      await until(() => retiredCount() === 4, 'one of five old sinks settled'); counts.push(retiredCount());
      assert.equal(retiredCancellationDone, true);
      assert.deepEqual({ reads, reservations, sent: c.dc.sent.length }, before);
      // Fresh sender API, cached receiver API, same channel and directory entries.
      const retry = await begin({ ...c, content: rtc.files.content(c.id) });
      await retry(false);
      for (const gate of gates) gate.resolve();
      await rtc.dispose();
      assert.equal(fileResources.usedBytes, 0); assert.equal(errors, 0);
    }
    return { name: 'v5-rtc-cached-content-' + scenario, method: 'controlled-PC-with-real-session-and-gated-sink-abort',
      counts, errors, receiverErrors, abortCalls, blocked, reads, retainedBytes: fileResources.usedBytes, passed: true };
  } finally {
    opening.resolve({ abort: async () => {} });
    for (const gate of gates) gate.resolve();
    await receiver?.dispose().catch(() => {});
    await rtc.dispose().catch(() => {});
  }
}
