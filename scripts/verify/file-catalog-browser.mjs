import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';

function setup({ selfId, ids }) {
  const s = window.catalogFixture = { selfId, ids, received: [], changes: [], stopped: [], capabilities: [],
    transfers: [], sent: [], text: [], frames: [], channels: [], errors: [], fault: {}, jobs: new Map(),
    stats: { reads: 0, wasmInstantiations: 0, binary: 0, maxBufferedBytes: 0, maxFrameBytes: 0, maxPending: 0 },
    pending: new Map() };
  const nativePC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends nativePC {
    constructor(...args) { super(...args); this.addEventListener('datachannel', event => observe(event.channel)); }
    createDataChannel(...args) { const channel = super.createDataChannel(...args); observe(channel); return channel; }
  };
  function observe(channel) {
    s.channels.push(channel);
    const send = channel.send.bind(channel);
    channel.send = data => {
      if (channel.label === 'transfer-file-v1') {
        const frame = typeof data === 'string' ? JSON.parse(data) : null;
        if (!frame) s.stats.binary++;
        if (s.fault.ack && frame?.type === 'file-source-ack') {
          s.fault.attempts = (s.fault.attempts ?? 0) + 1;
          throw new DOMException('Injected ACK backpressure', 'OperationError');
        }
        send(data);
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data).byteLength : data.byteLength;
        s.stats.maxFrameBytes = Math.max(s.stats.maxFrameBytes, bytes);
        s.stats.maxBufferedBytes = Math.max(s.stats.maxBufferedBytes, channel.bufferedAmount);
        if (frame) {
          s.frames.push({ direction: 'send', frame });
          if (frame.type === 'file-source-add' || frame.type === 'file-source-close') {
            const pending = (s.pending.get(frame.sourceGeneration) ?? 0) + 1;
            s.pending.set(frame.sourceGeneration, pending); s.stats.maxPending = Math.max(s.stats.maxPending, pending);
          }
        }
      } else send(data);
    };
    channel.addEventListener('message', event => {
      if (channel.label !== 'transfer-file-v1') return;
      if (typeof event.data !== 'string') { s.stats.binary++; return; }
      const frame = JSON.parse(event.data);
      s.frames.push({ direction: 'receive', frame, trusted: event.isTrusted });
      if (frame.type === 'file-source-ack') s.pending.set(frame.sourceGeneration, Math.max(0, (s.pending.get(frame.sourceGeneration) ?? 0) - 1));
    });
  }
  const nativeSlice = File.prototype.slice;
  File.prototype.slice = function(...args) { s.stats.reads++; return Reflect.apply(nativeSlice, this, args); };
  for (const method of ['arrayBuffer', 'stream', 'text']) {
    const native = File.prototype[method];
    File.prototype[method] = function(...args) { s.stats.reads++; return Reflect.apply(native, this, args); };
  }
  const nativeCreate = WebAssembly.instantiate;
  WebAssembly.instantiate = (...args) => { s.stats.wasmInstantiations++; return Reflect.apply(nativeCreate, WebAssembly, args); };
  s.rtc = window.catalogModule.createRtcSession(selfId, (target, payload) => { void window.relaySignal(target, payload); return true; }, {
    states: states => { s.states = Object.fromEntries(states); }, text: event => s.text.push(event), sent: event => s.sent.push(event),
    textRead: event => (s.reads ??= []).push(event), file: event => s.transfers.push(event),
    fileCapability: event => s.capabilities.push(event), fileCleanupError: error => s.errors.push(error),
    fileCatalog: {
      received: (memberId, event) => s.received.push({ memberId, ...event }),
      changed: (memberId, event) => {
        s.changes.push({ memberId, ...event });
        if (event.state === 'acknowledged') {
          const job = s.jobs.get(memberId);
          if (job && event.operation === 'add') { job.confirmed++; pump(memberId); }
        }
      },
      stopped: memberId => s.stopped.push(memberId),
    },
  }, `room-${selfId}`);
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
  s.snapshot = () => ({ stats: s.stats, transfers: s.transfers.length, received: s.received, changes: s.changes,
    sources: Object.fromEntries(ids.filter(id => id !== selfId).map(id => [id, {
      local: s.rtc.files.catalog(id).localSources, remote: s.rtc.files.catalog(id).remoteSources, busy: s.rtc.files.catalog(id).busy }])),
    jobs: Object.fromEntries([...s.jobs].map(([id, job]) => [id, { next: job.next, confirmed: job.confirmed }])),
    reservedBytes: window.catalogModule.fileResources.usedBytes, iframes: document.querySelectorAll('iframe').length,
    frames: s.frames, errors: s.errors });
}

export async function verifyFileCatalogBrowser(out) {
  const module = await build({ stdin: { contents: `export { createRtcSession } from './src/lib/transfer/rtc-session';
    export { fileResources } from './src/lib/transfer/file-resources';`, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser' });
  const report = { scope: 'Three isolated system Chrome contexts; production RTC/session/catalog and native reliable channels. Test bridge relays SDP/ICE without Room/DO. ACK OperationError is explicit API-boundary injection. No product UI or payload claim.', checks: [], errors: [] };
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
      await page.evaluate(setup, { selfId, ids });
    }
    // Install all owners before fixed offerers can emit SDP.
    for (const page of [...pages].reverse()) await page.evaluate(() => window.catalogFixture.rtc.members(window.catalogFixture.members));
    for (const page of pages) await page.waitForFunction(() => window.catalogFixture.ids.filter(id => id !== window.catalogFixture.selfId)
      .every(id => window.catalogFixture.rtc.files.ready(id)));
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
  } catch (error) { report.error = { message: error.message, stack: error.stack }; throw error; } finally {
    report.cleanup = [];
    try {
      for (const page of pages) await page.evaluate(() => {
        const s = window.catalogFixture;
        if (s) s.oldCatalog = s.ids.filter(id => id !== s.selfId).map(id => {
          try { return s.rtc.files.catalog(id); } catch { return null; }
        }).find(Boolean);
      });
      for (const page of pages) await page.evaluate(async () => { await window.catalogFixture?.rtc.dispose(); });
      for (const page of pages) {
        if (!await page.evaluate(() => Boolean(window.catalogFixture))) continue;
        await page.waitForFunction(() => window.catalogFixture.channels.every(channel => channel.readyState === 'closed'));
        report.cleanup.push(await page.evaluate(() => {
          const s = window.catalogFixture, old = s.oldCatalog;
          let oldOwnerRejected = false;
          try { old?.publish({ sourceId: crypto.randomUUID(), name: 'old.bin', sizeBytes: 0, mediaType: '' }); }
          catch { oldOwnerRejected = true; }
          return { resources: window.catalogModule.fileResources.usedBytes,
            openChannels: s.channels.filter(channel => channel.readyState !== 'closed').length,
            remainingSources: old ? old.localSources.length + old.remoteSources.length : 0, oldOwnerRejected };
        }));
      }
    } catch (error) { report.cleanupError = { message: error.message }; } finally {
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
  assert.ok(report.cleanup.every(e => e.resources === 0 && e.openChannels === 0 && e.remainingSources === 0 && e.oldOwnerRejected));
  assert.equal(report.portClosed, true);
  check('native-disposal-clears-catalog-reservations-channels-and-test-port');
  return report;
}
