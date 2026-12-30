import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { verifyCatalogPressure } from './file-catalog-pressure-browser.mjs';
import { verifyFileOwnerReplacement } from './file-owner-browser.mjs';
import { setupFileOwnerCleanup, verifyFileOwnerCleanup } from './file-owner-cleanup-browser.mjs';
import { verifyFileNativeFrames } from './file-native-frames-browser.mjs';
import { verifyFileSenderBrowser } from './file-sender-browser.mjs';
import { setupFileReceiverBrowser, verifyFileReceiverBrowser } from './file-receiver-browser.mjs';
import { setupFileReceiverCleanup, verifyFileReceiverCleanup } from './file-receiver-cleanup-browser.mjs';
import { setupFileReceiverQueue, verifyFileReceiverQueue } from './file-receiver-queue-browser.mjs';
import { setupFileReceiverInvalidation, verifyFileReceiverInvalidation } from './file-receiver-invalidation-browser.mjs';

function setup({ selfId, ids, pressure, ownerReplacement, ownerCleanup, nativeFrames, senderOwner, receiverOwner }) {
  const s = window.catalogFixture = { selfId, ids, received: [], changes: [], stopped: [], capabilities: [],
    transfers: [], sent: [], text: [], frames: [], channels: [], errors: [], fault: {}, jobs: new Map(),
    stats: { reads: 0, wasmInstantiations: 0, binary: 0, maxBufferedBytes: 0, maxFrameBytes: 0, maxPending: 0 },
    pending: new Map(), catalogs: new Map(), files: new Map(), deliveries: [], requestChanges: [], requests: new Map(),
    receiving: new Map(), active: new Map(), fileReads: {}, lowEvents: [], loads: [], gates: new Map(), receivedBinaryBytes: 0,
    peerConnections: [], statsContent: { sinkCreates: 0, sinkAborts: 0, writtenBytes: 0, maxReservedBytes: 0 } };
  // Observe real timer lifetimes without changing their deadlines or firing them early.
  const setTimer = window.setTimeout.bind(window), clearTimer = window.clearTimeout.bind(window);
  s.timers = new Map(); s.timerEvents = [];
  if (pressure || ownerReplacement || ownerCleanup || nativeFrames || senderOwner || receiverOwner) {
    window.setTimeout = (callback, ms, ...args) => {
      let id;
      id = setTimer(() => { if (s.timers.has(id)) { s.timerEvents.push({ ...s.timers.get(id), elapsedMs: performance.now() - s.timers.get(id).atMs }); s.timers.delete(id); }
        callback(...args); }, ms);
      if (ms === 15000 || ms === 30000) s.timers.set(id, { ms, atMs: performance.now() });
      return id;
    };
    window.clearTimeout = id => { s.timers.delete(id); clearTimer(id); };
  }
  const nativePC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends nativePC {
    constructor(...args) { super(...args); s.peerConnections.push(this); this.addEventListener('datachannel', event => observe(event.channel)); }
    createDataChannel(...args) { const channel = super.createDataChannel(...args); observe(channel); return channel; }
  };
  function observe(channel) {
    s.channels.push(channel);
    channel.addEventListener('bufferedamountlow', event => s.lowEvents.push({ trusted: event.isTrusted, atMs: performance.now(),
      bytes: channel.bufferedAmount, label: channel.label, remoteGeneration: channel.remoteGeneration }));
    const send = channel.send.bind(channel);
    channel.send = data => {
      if (channel.label === 'transfer-file-v1') {
        const frame = typeof data === 'string' ? JSON.parse(data) : null;
        if (!frame) s.stats.binary++;
        if ((s.fault.ack && frame?.type === 'file-source-ack') || (s.fault.type && s.fault.type === frame?.type)) {
          s.fault.attempts = (s.fault.attempts ?? 0) + 1;
          throw new DOMException('Injected control send failure', s.fault.name ?? 'OperationError');
        }
        send(data);
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data).byteLength : data.byteLength;
        s.stats.maxFrameBytes = Math.max(s.stats.maxFrameBytes, bytes);
        s.stats.maxBufferedBytes = Math.max(s.stats.maxBufferedBytes, channel.bufferedAmount);
        if (frame) {
          s.frames.push({ direction: 'send', frame, atMs: performance.now() });
          if (frame.type === 'file-source-add' || frame.type === 'file-source-close') {
            const pending = (s.pending.get(frame.sourceGeneration) ?? 0) + 1;
            s.pending.set(frame.sourceGeneration, pending); s.stats.maxPending = Math.max(s.stats.maxPending, pending);
          }
        }
      } else send(data);
    };
    channel.addEventListener('message', event => {
      if (channel.label !== 'transfer-file-v1') return;
      if (typeof event.data !== 'string') { s.stats.binary++; s.receivedBinaryBytes += event.data.byteLength - window.catalogModule.FILE_CHUNK_HEADER_BYTES; return; }
      const frame = JSON.parse(event.data);
      s.frames.push({ direction: 'receive', frame, trusted: event.isTrusted });
      if (frame.type === 'file-source-ack') s.pending.set(frame.sourceGeneration, Math.max(0, (s.pending.get(frame.sourceGeneration) ?? 0) - 1));
    });
    // A load probe uses the native send implementation and only a previously
    // accepted, now duplicate ACK. Whitespace pads each valid frame to 2 KiB.
    // Neither bufferedAmount nor bufferedamountlow is replaced or synthesized.
    channel.fillNativeQueue = () => {
      const ack = s.frames.findLast(e => e.direction === 'send' && e.frame.type === 'file-source-ack'
        && e.frame.sourceGeneration === channel.remoteGeneration)?.frame;
      if (!ack || channel.bufferedAmount !== 0) throw new Error('Native load requires an idle acknowledged channel');
      const wire = JSON.stringify(ack), padded = wire + ' '.repeat(2048 - new TextEncoder().encode(wire).byteLength);
      const frames = (window.catalogModule.FILE_BUFFER_BYTES_MAX + 16 * 1024) / 2048;
      const sample = { before: channel.bufferedAmount, atMs: performance.now(), frameType: ack.type, frames };
      for (let i = 0; i < frames; i++) send(padded);
      sample.after = channel.bufferedAmount; s.loads.push(sample); return sample;
    };
    channel.addEventListener('message', event => {
      if (channel.label === 'transfer-file-v1' && typeof event.data === 'string') {
        const frame = JSON.parse(event.data);
        if (frame.type === 'file-hello') channel.remoteGeneration = frame.generation;
      }
    });
  }
  const nativeSlice = File.prototype.slice;
  File.prototype.slice = function(...args) { s.stats.reads++; s.fileReads[this.name] = (s.fileReads[this.name] ?? 0) + 1;
    return Reflect.apply(nativeSlice, this, args); };
  for (const method of ['arrayBuffer', 'stream', 'text']) {
    const native = File.prototype[method];
    File.prototype[method] = function(...args) { s.stats.reads++; return Reflect.apply(native, this, args); };
  }
  const nativeCreate = WebAssembly.instantiate;
  WebAssembly.instantiate = (...args) => { s.stats.wasmInstantiations++; return Reflect.apply(nativeCreate, WebAssembly, args); };
  s.rtc = window.catalogModule.createRtcSession(selfId, (target, payload) => { void window.relaySignal(target, payload); return true; }, {
    states: states => { s.states = Object.fromEntries(states); }, text: event => s.text.push(event), sent: event => s.sent.push(event),
    textRead: event => (s.reads ??= []).push(event), file: event => {
      s.transfers.push(event);
      s.sender?.transfer(event);
      s.receiver?.transfer(event);
      const key = `${event.memberId}:${event.direction}`;
      if (['delivered', 'rejected', 'cancelled', 'failed'].includes(event.state)) s.active.delete(key); else s.active.set(key, event);
      s.statsContent.maxReservedBytes = Math.max(s.statsContent.maxReservedBytes, window.catalogModule.fileResources.usedBytes);
      if (ownerCleanup && event.direction === 'receive' && event.state === 'offered') s.acceptIncoming(event);
      else if (!receiverOwner && (pressure || ownerReplacement || nativeFrames || senderOwner) && event.direction === 'receive' && event.state === 'offered') {
        void s.rtc.files.accept(event.memberId, event.transferId, async offer => {
          s.statsContent.sinkCreates++;
          const hash = window.catalogModule.createFileIntegrity(offer.sizeBytes); await hash.ready;
          let bytes = 0;
          return {
            async write(offset, chunk) {
              if (offset !== bytes) throw new Error('Noncontiguous pressure sink');
              if (s.holdWrites) await new Promise(resolve => s.gates.set(event.transferId, resolve));
              hash.update(offset, chunk); bytes += chunk.byteLength; s.statsContent.writtenBytes += chunk.byteLength;
            },
            async close() { const sha256 = hash.finish(); hash.dispose(); s.deliveries.push({ transferId: offer.transferId, bytes, sha256 }); return { sizeBytes: bytes }; },
            async abort() { hash.dispose(); s.statsContent.sinkAborts++; },
          };
        }).catch(error => s.errors.push({ name: error.name }));
      }
    },
    fileCapability: event => { s.capabilities.push(event); if (!event.ready) { s.sender?.stopped(event.memberId, event.reason); s.receiver?.stopped(event.memberId, event.reason); } },
    fileCleanupError: error => s.errors.push(error),
    fileCatalog: {
      received: (memberId, event) => {
        if (s.fault.registration && event.operation === 'add') return false;
        s.received.push({ memberId, ...event });
        return s.receiver?.received(memberId, event);
      },
      changed: (memberId, event) => {
        s.changes.push({ memberId, ...event });
        s.sender?.catalogChanged(memberId, event);
        if (event.state === 'acknowledged') {
          const job = s.jobs.get(memberId);
          if (job && event.operation === 'add') { job.confirmed++; pump(memberId); }
        }
      },
      stopped: memberId => { s.stopped.push(memberId);
        s.sender?.stopped(memberId);
        s.receiver?.stopped(memberId);
        for (const [key, value] of s.requests) if (value.memberId === memberId) s.requests.delete(key);
        for (const [key, value] of s.receiving) if (s.requestChanges.some(e => e.memberId === memberId && e.request.requestId === value.requestId)) s.receiving.delete(key);
      },
      requested: (memberId, request) => {
        s.requests.set(request.requestId, { memberId, request });
        if (s.sender) s.sender.requested(memberId, request);
        else if (!s.holdOffers) s.rtc.files.content(memberId).offer(s.files.get(request.sourceId), request);
      },
      requestReleased: (id, request) => { s.requests.delete(request.requestId); s.sender?.requestReleased(id, request); },
      requestChanged: (memberId, event) => {
        s.requestChanges.push({ memberId, ...event });
        s.receiver?.requestChanged(memberId, event);
        if (event.state === 'sent') s.receiving.set(event.request.requestId, event.request);
        else s.receiving.delete(event.request.requestId);
      },
    },
  }, `room-${selfId}`);
  if (senderOwner || receiverOwner) {
    s.senderChanges = [];
    s.sender = window.catalogModule.createFileSender(s.rtc.files, {
      changed: event => s.senderChanges.push(event), cleanupError: error => s.errors.push(error),
    });
  }
  s.members = ids.map(memberId => ({ memberId, rtcGeneration: `room-${memberId}`, isOnline: true, textReadVersion: 1 }));
  function pump(memberId) {
    const job = s.jobs.get(memberId);
    if (job.next === job.sources.length) return;
    const source = job.sources[job.next];
    const result = s.rtc.files.catalog(memberId).publish({ sourceId: source.sourceId, name: source.file.name,
      sizeBytes: source.file.size, mediaType: source.file.type });
    if (result) { job.next++; job.identities.push(result); }
  }
  s.batch = (memberId, count) => {
    const sources = Array.from({ length: count }, (_, index) => ({ sourceId: crypto.randomUUID(),
      file: new File([String(index)], index < 2 ? 'same-name.bin' : `catalog-${index}.bin`, { type: 'application/octet-stream' }) }));
    s.jobs.set(memberId, { sources, next: 0, confirmed: 0, identities: [] }); pump(memberId);
  };
  s.payload = (memberId, size) => {
    const sourceId = crypto.randomUUID(), bytes = Uint8Array.from({ length: size }, (_, i) => (i * 31 + Math.floor(i / 251)) & 255);
    const file = new File([bytes], `payload-${sourceId}.bin`, { type: 'application/octet-stream' }); s.files.set(sourceId, file);
    return s.rtc.files.catalog(memberId).publish({ sourceId, name: file.name, sizeBytes: file.size, mediaType: file.type });
  };
  s.channelFor = memberId => {
    const remote = s.rtc.files.catalog(memberId).remoteSources[0]?.sourceGeneration;
    return s.channels.find(c => c.label === 'transfer-file-v1' && c.remoteGeneration === remote && c.readyState === 'open');
  };
  s.releaseWrites = (all = false) => { if (all) s.holdWrites = false;
    for (const [id, resolve] of s.gates) { s.gates.delete(id); resolve(); } };
  s.snapshot = () => ({ stats: s.stats, transfers: s.transfers.length, received: s.received, changes: s.changes,
    sources: Object.fromEntries(ids.filter(id => id !== selfId).map(id => [id, {
      local: s.catalogs.get(id).localSources, remote: s.catalogs.get(id).remoteSources, busy: s.catalogs.get(id).busy }])),
    jobs: Object.fromEntries([...s.jobs].map(([id, job]) => [id, { next: job.next, confirmed: job.confirmed }])),
    reservedBytes: window.catalogModule.fileResources.usedBytes, iframes: document.querySelectorAll('iframe').length,
    frames: s.frames, errors: s.errors, content: s.statsContent, active: [...s.active.values()], receivedBinaryBytes: s.receivedBinaryBytes,
    requests: s.requests.size, receiving: s.receiving.size, requestChanges: s.requestChanges,
    deliveries: s.deliveries, fileReads: s.fileReads, timers: [...s.timers.values()], timerEvents: s.timerEvents,
    lowEvents: s.lowEvents, loads: s.loads });
}

export async function verifyFileCatalogBrowser(out, { pressure = false, ownerReplacement = false, ownerCleanup = null, nativeFrames = false, senderOwner = false, receiverOwner = false, receiverCleanup = null, receiverQueue = false, receiverInvalidation = null } = {}) {
  if (receiverCleanup || receiverQueue || receiverInvalidation) receiverOwner = true;
  const module = await build({ stdin: { contents: `export { createRtcSession } from './src/lib/transfer/rtc-session';
    export { createFileSender } from './src/lib/transfer/file-sender';
    export { createFileReceiver } from './src/lib/transfer/file-receiver';
    export { fileResources } from './src/lib/transfer/file-resources';
    export { FILE_BUFFER_BYTES_MAX } from './src/lib/transfer/file-session';
    export { createFileIntegrity, FILE_CHUNK_HEADER_BYTES } from './src/lib/transfer/file-protocol';`, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser' });
  const report = { scope: 'Three isolated system Chrome contexts; production RTC/session/catalog and native reliable channels. Test bridge relays SDP/ICE without Room/DO. ACK OperationError is explicit API-boundary injection. No product UI or payload claim.', checks: [], errors: [] };
  if (pressure) report.scope = 'Production v5 RTC modules in three isolated Chrome contexts, SDP/ICE bridge, bounded hash sink with explicit write gates. Native 32 KiB load uses 16 duplicate valid ACK frames padded to 2 KiB via native send; no bufferedAmount override or synthetic low event. Separate OperationError/NetworkError injections. Real 15/30 second deadlines. Not SW/product download.';
  if (ownerReplacement) report.scope = 'Production v5 RTC modules, three isolated Chrome contexts, same member/room generation replacement through members API only. Six normal replacement rounds, captured old handles, closed native send and explicit old-channel event injection recorded separately. Bounded hash sink and independent Node digest. No private Map or identity rewrite, no SW/product/GC claim. Late asynchronous cleanup and invalid new-channel frames remain separate acceptance work.';
  if (ownerCleanup) report.scope = 'Production v5 RTC modules, three isolated Chrome contexts, same member/room native replacement. Explicit sink factory/write/abort gates and abort failure injection. Real close ACK, captured cancel promises, exact reservation deltas and current transfer SHA/text receipts. Failed cleanup retains document budget; closing its isolated context is not application cleanup. No private Map, production identity, timer or budget mutation; no SW/product/GC claim.';
  if (nativeFrames) report.scope = 'Production v5 RTC modules in three isolated Chrome contexts; SDP/ICE test bridge. Captured or explicitly transformed frames sent through open native channels after same-room/member replacement. Post-handler observations distinguish idempotence, normal rejection and file-only shutdown, including sender state gaps caused by forged requests. Exact text ACK/read and third peer control; no synthetic MessageEvent, private state mutation, SW/product or GC claim.';
  if (senderOwner) report.scope = 'Production v5 sender owner and RTC/session modules in three isolated Chrome contexts; SDP/ICE test bridge. Explicit ACK send failure and sink write gates; native directory/request/content, independent Node digest, exact text ACK/read. No SW/product download or GC claim.';
  if (receiverOwner) report.scope = 'Production v5 sender and receiver owners in three isolated system Chrome contexts with native RTC. SDP/ICE test bridge; preparation only on explicit owner selection, bounded incremental hash sinks and independent Node SHA. Exact text ACK/read; no Room/DO, SW download, native replacement or cleanup failure budget claim.';
  if (receiverCleanup) report.scope = 'Production sender and receiver owners with native RTC in three isolated system Chrome contexts. Same room/member replacement through public member APIs. Shared controlled incremental hash sink with opening/write/abort gates and explicit abort failures; unhanded preparation separately uses request send OperationError. Exact close ACK, owner promises, identities, reservation accounting and text ACK/read. Stale callback injection is direct API evidence, not network evidence. No SW/product download or GC claim.';
  if (receiverQueue) report.scope = 'Production v5 receiver queue with 40 sources in three isolated system Chrome contexts and native RTC. SDP/ICE test bridge, controlled incremental hash sink and real pending write/cleanup. Queued and ready each observed for over 15 seconds without changing product deadlines. Explicit owner API actions, exact text ACK/read and independent Node digests; no product UI, trusted download click, SW or OS-save claim. Batch owner invalidation and multi-item cleanup failures remain separate matrices.';
  if (receiverInvalidation) report.scope = 'Production v5 receiver batch invalidation in three isolated Chrome contexts/native RTC. Multiple queued/ready intentions; public removeMember/dispose and native channel close/member replacement. Controlled incremental hash sink/write/abort gates. Exact catalog ACKs, captured native close/send evidence separate from direct old owner callbacks. Independent SHA/text ACK/read; no private owner mutation, product UI, SW or OS-save claim.';
  const server = createServer((req, res) => {
    if (req.url === '/module.js') { res.setHeader('content-type', 'text/javascript'); res.end(module.outputFiles[0].text); }
    else { res.setHeader('content-type', 'text/html'); res.end('<script type="module">import * as m from "/module.js"; window.catalogModule=m;</script>'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port, ids = ['a', 'b', 'c'], contexts = [], pages = [];
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  report.browser = browser.version(); report.port = port;
  const check = (name, details = {}) => { report.checks.push({ name, passed: true, ...details }); console.log('PASS ' + name); };
  const waitBatch = (index, memberId, count) => pages[index].waitForFunction(({ memberId, count }) =>
    window.catalogFixture.jobs.get(memberId)?.confirmed === count, { memberId, count });
  async function textBothWays() {
    for (const [source, target] of [[0, 1], [1, 0]]) {
      const id = await pages[source].evaluate(() => window.catalogFixture.rtc.sendText('catalog remains independent').message.id);
      await pages[source].waitForFunction(id => window.catalogFixture.sent.some(event => event.id === id
        && event.recipients.every(recipient => recipient.status === 'confirmed')), id);
      await pages[target].waitForFunction(() => window.catalogFixture.text.length > 0);
      await pages[target].evaluate(() => window.catalogFixture.rtc.textReads.capture());
      await pages[source].waitForFunction(() => window.catalogFixture.reads?.length > 0);
    }
  }
  try {
    for (const [index, selfId] of ids.entries()) {
      const context = await browser.newContext(); contexts.push(context);
      const page = await context.newPage(); pages.push(page); page.setDefaultTimeout(20000);
      page.on('pageerror', error => report.errors.push(error.message));
      await page.exposeFunction('relaySignal', async (target, payload) => pages[ids.indexOf(target)].evaluate(({ fromMemberId, payload }) =>
        window.catalogFixture.rtc.receive({ fromMemberId, fromRtcGeneration: `room-${fromMemberId}`,
          targetRtcGeneration: `room-${window.catalogFixture.selfId}`, ...payload }), { fromMemberId: selfId, payload }));
      await page.goto(`http://127.0.0.1:${port}/`); await page.waitForFunction(() => window.catalogModule);
      await page.evaluate(setup, { selfId, ids, pressure, ownerReplacement, ownerCleanup, nativeFrames, senderOwner, receiverOwner });
      if (ownerCleanup || receiverCleanup || receiverInvalidation) await page.evaluate(setupFileOwnerCleanup);
      if (receiverOwner) await page.evaluate(setupFileReceiverBrowser);
      if (receiverCleanup || receiverInvalidation) await page.evaluate(setupFileReceiverCleanup);
      if (receiverQueue || receiverInvalidation || receiverCleanup) await page.evaluate(setupFileReceiverQueue);
      if (receiverInvalidation) await page.evaluate(setupFileReceiverInvalidation);
    }
    // Install all owners before fixed offerers can emit SDP.
    for (const page of [...pages].reverse()) await page.evaluate(() => window.catalogFixture.rtc.members(window.catalogFixture.members));
    for (const page of pages) await page.waitForFunction(() => window.catalogFixture.ids.filter(id => id !== window.catalogFixture.selfId)
      .every(id => window.catalogFixture.rtc.files.ready(id)));
    for (const page of pages) await page.evaluate(() => { const s = window.catalogFixture;
      for (const id of s.ids) if (id !== s.selfId) s.catalogs.set(id, s.rtc.files.catalog(id)); });
    if (receiverInvalidation) {
      await verifyFileReceiverInvalidation({ pages, report, check, scenario: receiverInvalidation });
    } else if (receiverQueue) {
      await verifyFileReceiverQueue({ pages, report, check });
    } else if (receiverCleanup) {
      await verifyFileReceiverCleanup({ pages, report, check, scenario: receiverCleanup });
    } else if (receiverOwner) {
      await verifyFileReceiverBrowser({ pages, report, check });
    } else if (senderOwner) {
      await verifyFileSenderBrowser({ pages, report, check });
    } else if (nativeFrames) {
      await verifyFileNativeFrames({ pages, report, check });
    } else if (ownerCleanup) {
      await verifyFileOwnerCleanup({ pages, report, check, scenario: ownerCleanup });
    } else if (ownerReplacement) {
      await verifyFileOwnerReplacement({ pages, report, check });
    } else if (pressure) {
      await verifyCatalogPressure({ pages, report, check, waitBatch });
    } else {
    await pages[0].evaluate(() => window.catalogFixture.batch('b', 33)); await waitBatch(0, 'b', 33);
    await pages[1].waitForFunction(() => window.catalogFixture.rtc.files.catalog('a').remoteSources.length === 33);
    check('native-33-sources-before-any-content-selection');
    await pages[1].evaluate(() => window.catalogFixture.batch('a', 40)); await waitBatch(1, 'a', 40);
    await pages[0].waitForFunction(() => window.catalogFixture.rtc.files.catalog('b').remoteSources.length === 40);
    check('native-reverse-role-40-sources-independent-identities');
    await pages[1].evaluate(() => { window.catalogFixture.fault.ack = true; });
    await pages[0].evaluate(() => { window.catalogFixture.batch('b', 40); window.catalogFixture.batch('c', 40); });
    await pages[1].waitForFunction(() => window.catalogFixture.fault.attempts > 0);
    await waitBatch(0, 'c', 40);
    assert.deepEqual(await pages[0].evaluate(() => ({ next: window.catalogFixture.jobs.get('b').next,
      confirmed: window.catalogFixture.jobs.get('b').confirmed })), { next: 1, confirmed: 0 });
    await textBothWays(); check('slow-ACK-peer-keeps-one-operation-and-does-not-block-other-peer-text-ACK-read');
    await pages[1].evaluate(() => { const s = window.catalogFixture; s.fault.ack = false;
      for (const channel of s.channels) channel.dispatchEvent(new Event('bufferedamountlow')); });
    await waitBatch(0, 'b', 40);
    check('OperationError-backpressure-recovers-all-40-without-new-submission');
    const closing = await pages[0].evaluate(() => {
      const s = window.catalogFixture, source = s.rtc.files.catalog('b').localSources.at(-1);
      if (!s.rtc.files.catalog('b').close(source)) throw new Error('Close not admitted'); return source;
    });
    await pages[0].waitForFunction(source => window.catalogFixture.changes.some(event => event.operation === 'close'
      && event.state === 'acknowledged' && event.source.sourceId === source.sourceId), closing);
    assert.equal(await pages[1].evaluate(source => window.catalogFixture.rtc.files.catalog('a').remoteSources
      .some(item => item.sourceId === source.sourceId), closing), false);
    check('native-close-removes-remote-selection-before-confirmation');
    report.samples = await Promise.all(pages.map(page => page.evaluate(() => window.catalogFixture.snapshot())));
    for (const sample of report.samples) {
      assert.equal(sample.stats.reads, 0); assert.equal(sample.stats.wasmInstantiations, 0); assert.equal(sample.stats.binary, 0);
      assert.equal(sample.transfers, 0); assert.equal(sample.iframes, 0); assert.equal(sample.reservedBytes, 2 * 32768);
      assert.ok(sample.stats.maxFrameBytes <= 2048); assert.ok(sample.stats.maxBufferedBytes <= 32768);
      assert.ok(sample.stats.maxPending <= 1); assert.equal(sample.errors.length, 0);
      assert.ok(sample.frames.filter(e => e.direction === 'receive').every(e => e.trusted));
      assert.ok(sample.frames.every(e => e.frame.version === 5));
    }
    assert.equal(report.errors.length, 0);
    check('zero-unselected-payload-resources-native-trusted-frames-and-fixed-control-budget');
    }
  } catch (error) {
    report.error = { message: error.message, stack: error.stack };
    if (receiverInvalidation) report.invalidationFailureSamples = await Promise.all(pages.map(page => page.evaluate(() => window.catalogFixture?.receiverCleanupView?.()).catch(() => null)));
    report.failureSamples = await Promise.all(pages.map(page => page.evaluate(() => window.catalogFixture?.snapshot()).catch(() => null)));
    throw error;
  } finally {
    report.cleanup = [];
    try {
      for (const page of pages) await page.evaluate(() => {
        const s = window.catalogFixture;
        s?.releaseWrites(true);
        s?.releaseSinkGates?.();
        if (s) s.oldCatalog = [...s.catalogs.values()][0];
      });
      for (const page of pages) await page.evaluate(async () => {
        const s = window.catalogFixture;
        if (!s) return;
        try {
          const results = await Promise.allSettled([s.receiver?.dispose(), s.sender?.dispose(), s.rtc.dispose()]);
          s.disposalResults = results.map(result => result.status === 'fulfilled' ? { status: 'fulfilled' }
            : { status: 'rejected', name: result.reason.name, message: result.reason.message });
          const failed = results.find(result => result.status === 'rejected');
          if (failed) throw failed.reason;
          s.disposalResult = { status: 'fulfilled' };
        }
        catch (error) { s.disposalResult = { status: 'rejected', name: error.name, message: error.message }; }
      });
      for (const page of pages) {
        if (!await page.evaluate(() => Boolean(window.catalogFixture))) continue;
        await page.waitForFunction(() => window.catalogFixture.channels.every(channel => channel.readyState === 'closed'));
        report.cleanup.push(await page.evaluate(() => {
          const s = window.catalogFixture, old = s.oldCatalog;
          let oldOwnerRejected = false;
          try { old?.publish({ sourceId: crypto.randomUUID(), name: 'old.bin', sizeBytes: 0, mediaType: '' }); }
          catch { oldOwnerRejected = true; }
          return { memberId: s.selfId, disposal: s.disposalResult, disposalResults: s.disposalResults, resources: window.catalogModule.fileResources.usedBytes,
            ...(s.sender ? { senderSources: s.sender.size, senderTransfers: s.sender.activeCount } : {}),
            ...(s.receiver ? { receiverSources: s.receiver.size, receiverTransfers: s.receiver.activeCount, receiverRecords: s.receiver.records() } : {}),
            openChannels: s.channels.filter(channel => channel.readyState !== 'closed').length,
            openPeerConnections: s.peerConnections.filter(pc => pc.connectionState !== 'closed').length,
            remainingSources: [...s.catalogs.values()].reduce((sum, catalog) => sum + catalog.localSources.length + catalog.remoteSources.length, 0), oldOwnerRejected,
            timers: s.timers.size, waitingRequests: s.requests.size + s.receiving.size };
        }));
      }

      for (const entry of report.cleanup) {
        const failure = report.expectedCleanupFailure?.memberId === entry.memberId ? report.expectedCleanupFailure : null;
        assert.equal(entry.resources, failure?.reservedBytes ?? 0);
        assert.equal(entry.disposal.status, failure ? 'rejected' : 'fulfilled');
        if (senderOwner || receiverOwner) { assert.equal(entry.senderSources, 0); assert.equal(entry.senderTransfers, 0); }
        if (receiverOwner) {
          assert.equal(entry.receiverSources, failure?.receiverSources ?? 0); assert.equal(entry.receiverTransfers, 0);
          if (failure) assert.ok(entry.receiverRecords.every(e => !e.available && e.cleanup === 'failed'));
        }
        if (failure) assert.equal(entry.disposal.name, failure.name);
        if (receiverCleanup) {
          assert.deepEqual(entry.disposalResults.map(e => e.status), [failure ? 'rejected' : 'fulfilled', 'fulfilled',
            failure && receiverCleanup.stage !== 'unhanded' ? 'rejected' : 'fulfilled']);
          for (const result of entry.disposalResults) if (result.status === 'rejected') assert.equal(result.name, failure.name);
        }
        assert.ok(entry.openChannels === 0 && entry.openPeerConnections === 0 && entry.remainingSources === 0 && entry.oldOwnerRejected
          && entry.timers === 0 && entry.waitingRequests === 0);
      }
    } catch (error) { report.cleanupError = { message: error.message, stack: error.stack }; } finally {
      for (const context of contexts) await context.close();
      await browser.close(); await new Promise(resolve => server.close(resolve));
      report.portClosed = await new Promise(resolve => {
        const socket = connect({ host: '127.0.0.1', port }); socket.once('connect', () => { socket.destroy(); resolve(false); });
        socket.once('error', () => resolve(true));
      });
      await writeFile(`${out}/native-report.json`, JSON.stringify(report, null, 2));
    }
  }
  assert.equal(report.cleanupError, undefined);
  assert.equal(report.portClosed, true);
  check(report.expectedCleanupFailure ? 'native-disposal-rejects-and-retains-failed-reservation-context-close-is-not-release'
    : 'native-disposal-clears-catalog-reservations-channels-and-test-port');
  return report;
}
