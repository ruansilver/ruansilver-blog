import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';

function setup({ selfId, otherId }) {
  const s = window.contentFixture = { selfId, otherId, files: new Map(), received: [], changes: [], requests: [], requestChanges: [],
    transfers: [], text: [], sent: [], reads: [], frames: [], channels: [], errors: [], deliveries: [],
    stats: { fileReads: 0, wasmInstantiations: 0, sinkCreates: 0, sinkAborts: 0, binary: 0, maxBufferedBytes: 0 } };
  const nativePC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends nativePC {
    constructor(...args) { super(...args); this.addEventListener('datachannel', event => observe(event.channel)); }
    createDataChannel(...args) { const channel = super.createDataChannel(...args); observe(channel); return channel; }
  };
  function observe(channel) {
    s.channels.push(channel);
    const send = channel.send.bind(channel);
    channel.send = data => {
      send(data);
      if (channel.label !== 'transfer-file-v1') return;
      s.stats.maxBufferedBytes = Math.max(s.stats.maxBufferedBytes, channel.bufferedAmount);
      if (typeof data === 'string') s.frames.push({ direction: 'send', frame: JSON.parse(data) }); else s.stats.binary++;
    };
    channel.addEventListener('message', event => {
      if (channel.label !== 'transfer-file-v1') return;
      if (typeof event.data === 'string') s.frames.push({ direction: 'receive', frame: JSON.parse(event.data), trusted: event.isTrusted });
    });
  }
  const nativeSlice = File.prototype.slice;
  File.prototype.slice = function(...args) { s.stats.fileReads++; return Reflect.apply(nativeSlice, this, args); };
  const nativeInstantiate = WebAssembly.instantiate;
  WebAssembly.instantiate = (...args) => { s.stats.wasmInstantiations++; return Reflect.apply(nativeInstantiate, WebAssembly, args); };
  s.rtc = window.contentModule.createRtcSession(selfId, (target, payload) => { void window.relaySignal(target, payload); return true; }, {
    states: () => {}, text: e => s.text.push(e), sent: e => s.sent.push(e), textRead: e => s.reads.push(e),
    fileCleanupError: e => s.errors.push(e), fileCapability: e => { if (e.reason) s.errors.push(e); },
    file: event => {
      s.transfers.push(event);
      if (event.direction === 'receive' && event.state === 'offered') {
        void s.rtc.files.accept(otherId, event.transferId, async offer => {
          s.stats.sinkCreates++;
          const chunks = []; let bytes = 0;
          return {
            async write(offset, chunk) {
              if (offset !== bytes) throw new Error('Noncontiguous sink write');
              chunks.push(chunk.slice()); bytes += chunk.byteLength;
            },
            async close() {
              const all = new Uint8Array(bytes); let offset = 0;
              for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
              const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', all)), b => b.toString(16).padStart(2, '0')).join('');
              s.deliveries.push({ transferId: offer.transferId, sourceId: offer.sourceId, bytes, sha256: digest });
              return { sizeBytes: bytes };
            },
            async abort() { s.stats.sinkAborts++; chunks.length = 0; },
          };
        }).catch(error => s.errors.push({ name: error.name }));
      }
    },
    fileCatalog: {
      received: (_id, e) => s.received.push(e), changed: (_id, e) => s.changes.push(e), stopped: () => {},
      requested: (id, request) => {
        s.requests.push(request);
        s.rtc.files.content(id).offer(s.files.get(request.sourceId), request);
      },
      requestChanged: (_id, e) => s.requestChanges.push(e),
    },
  }, `room-${selfId}`);
  s.members = [selfId, otherId].map(memberId => ({ memberId, rtcGeneration: `room-${memberId}`, isOnline: true, textReadVersion: 1 }));
  s.publish = size => {
    const sourceId = crypto.randomUUID();
    const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 31 + Math.floor(i / 251)) & 255);
    const file = new File([bytes], 'same-name.bin', { type: 'application/octet-stream' });
    s.files.set(sourceId, file);
    return s.rtc.files.catalog(otherId).publish({ sourceId, name: file.name, sizeBytes: file.size, mediaType: file.type });
  };
  s.snapshot = () => ({ stats: s.stats, frames: s.frames, transfers: s.transfers, deliveries: s.deliveries,
    reservedBytes: window.contentModule.fileResources.usedBytes, iframes: document.querySelectorAll('iframe').length, errors: s.errors });
}

export async function verifyFileContentBrowser(out) {
  const bundle = await build({ stdin: { contents: `export { createRtcSession } from './src/lib/transfer/rtc-session';
    export { fileResources } from './src/lib/transfer/file-resources';`, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser' });
  const report = { scope: 'Two isolated Chrome contexts; actual createRtcSession and reliable ordered RTC. SDP/ICE test bridge, controlled sink with independent WebCrypto/Node digest. No product or SW download.', checks: [], errors: [] };
  const server = createServer((req, res) => {
    if (req.url === '/module.js') { res.setHeader('content-type', 'text/javascript'); res.end(bundle.outputFiles[0].text); }
    else { res.setHeader('content-type', 'text/html'); res.end('<script type="module">import * as m from "/module.js"; window.contentModule=m;</script>'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port, ids = ['a', 'b'], pages = [], contexts = [];
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  report.browser = browser.version(); report.port = port;
  const check = (name, details = {}) => { report.checks.push({ name, passed: true, ...details }); console.log('PASS ' + name); };
  const waitIdle = async () => { for (const page of pages) await page.waitForFunction(() => window.contentModule.fileResources.usedBytes === 32768); };
  async function publish(index, size) {
    const source = await pages[index].evaluate(size => window.contentFixture.publish(size), size);
    await pages[index].waitForFunction(source => window.contentFixture.changes.some(e => e.state === 'acknowledged'
      && e.source.sourceId === source.sourceId), source);
    await pages[1 - index].waitForFunction(source => window.contentFixture.rtc.files.catalog(window.contentFixture.otherId)
      .remoteSources.some(e => e.sourceId === source.sourceId), source);
    return source;
  }
  async function deliver(index, source) {
    const receiver = pages[1 - index];
    const request = await receiver.evaluate(source => window.contentFixture.rtc.files.content(window.contentFixture.otherId).request(source), source);
    for (const page of pages) await page.waitForFunction(request => window.contentFixture.transfers.some(e =>
      e.state === 'delivered' && e.catalogRequest?.requestId === request.requestId), request);
    const delivery = await receiver.evaluate(request => {
      const event = window.contentFixture.transfers.find(e => e.catalogRequest?.requestId === request.requestId && e.state === 'delivered');
      return window.contentFixture.deliveries.find(e => e.transferId === event.transferId);
    }, request);
    const expected = createHash('sha256').update(Uint8Array.from({ length: source.sizeBytes }, (_, i) => (i * 31 + Math.floor(i / 251)) & 255)).digest('hex');
    assert.equal(delivery.bytes, source.sizeBytes); assert.equal(delivery.sha256, expected);
    await waitIdle(); return { request, delivery };
  }
  try {
    for (const [index, selfId] of ids.entries()) {
      const context = await browser.newContext(); contexts.push(context);
      const page = await context.newPage(); pages.push(page); page.setDefaultTimeout(20000);
      page.on('pageerror', error => report.errors.push(error.message));
      await page.exposeFunction('relaySignal', (target, payload) => pages[ids.indexOf(target)].evaluate(({ fromMemberId, payload }) =>
        window.contentFixture.rtc.receive({ fromMemberId, fromRtcGeneration: `room-${fromMemberId}`,
          targetRtcGeneration: `room-${window.contentFixture.selfId}`, ...payload }), { fromMemberId: selfId, payload }));
      await page.goto(`http://127.0.0.1:${port}/`); await page.waitForFunction(() => window.contentModule);
      await page.evaluate(setup, { selfId, otherId: ids[1 - index] });
    }
    for (const page of [...pages].reverse()) await page.evaluate(() => window.contentFixture.rtc.members(window.contentFixture.members));
    for (const page of pages) await page.waitForFunction(() => window.contentFixture.rtc.files.ready(window.contentFixture.otherId));
    const unselected = await publish(0, 71), selected = await publish(0, 1048593);
    for (const page of pages) {
      const before = await page.evaluate(() => window.contentFixture.snapshot());
      assert.equal(before.stats.fileReads, 0); assert.equal(before.stats.wasmInstantiations, 0); assert.equal(before.stats.sinkCreates, 0);
      assert.equal(before.stats.binary, 0); assert.equal(before.transfers.length, 0); assert.equal(before.iframes, 0); assert.equal(before.reservedBytes, 32768);
    }
    check('native-unselected-sources-zero-read-hash-sink-owner-iframe');
    const first = await deliver(0, selected); check('native-select-later-multichunk-source-with-independent-SHA256', first.delivery);
    for (const [index, size] of [[0, 0], [1, 0], [1, 1048627]]) {
      const source = await publish(index, size), result = await deliver(index, source);
      check(`native-role-${index}-bytes-${size}-verified-delivered`, result.delivery);
    }
    const repeated = await deliver(0, selected);
    assert.ok(repeated.request.requestSequence > first.request.requestSequence);
    assert.notEqual(repeated.request.requestId, first.request.requestId); assert.notEqual(repeated.delivery.transferId, first.delivery.transferId);
    check('native-repeat-selection-new-intent-and-transfer-same-source', repeated.delivery);
    await pages[0].evaluate(source => window.contentFixture.rtc.files.catalog('b').close(source), selected);
    await pages[0].waitForFunction(source => window.contentFixture.changes.some(e => e.operation === 'close' && e.state === 'acknowledged'
      && e.source.sourceId === source.sourceId), selected);
    assert.equal(await pages[1].evaluate(source => { try { window.contentFixture.rtc.files.content('a').request(source); return false; }
      catch (error) { return error.name === 'InvalidStateError'; } }, selected), true);
    assert.equal(await pages[0].evaluate(source => window.contentFixture.transfers.some(e => e.catalogRequest?.sourceId === source.sourceId), unselected), false);
    check('native-closed-source-rejects-new-selection-unselected-first-has-no-transfer');
    for (const [from, to] of [[0, 1], [1, 0]]) {
      const message = await pages[from].evaluate(() => window.contentFixture.rtc.sendText('content and text remain separate').message);
      await pages[from].waitForFunction(id => window.contentFixture.sent.some(e => e.id === id && e.recipients.every(r => r.status === 'confirmed')), message.id);
      await pages[to].evaluate(() => window.contentFixture.rtc.textReads.capture());
      await pages[from].waitForFunction(sequence => window.contentFixture.reads.some(e => e.sequence === sequence), message.sequence);
    }
    check('native-bidirectional-text-ACK-and-read-survive-content');
    report.samples = await Promise.all(pages.map(page => page.evaluate(() => window.contentFixture.snapshot())));
    for (const sample of report.samples) {
      assert.equal(sample.errors.length, 0); assert.equal(sample.iframes, 0);
      assert.ok(sample.frames.every(e => e.frame.version === 5));
      assert.ok(sample.frames.filter(e => e.direction === 'receive').every(e => e.trusted));
      assert.ok(sample.stats.maxBufferedBytes <= 512 * 1024 + 16 * 1024);
    }
    assert.equal(report.errors.length, 0); check('native-all-content-controls-v5-and-trusted-within-send-budget');
  } catch (error) { report.error = { message: error.message, stack: error.stack }; throw error; }
  finally {
    report.cleanup = [];
    try {
      for (const page of pages) await page.evaluate(async () => { const s = window.contentFixture;
        if (s) { try { s.oldContent = s.rtc.files.content(s.otherId); } catch {} await s.rtc.dispose(); } });
      for (const page of pages) {
        if (!await page.evaluate(() => Boolean(window.contentFixture))) continue;
        await page.waitForFunction(() => window.contentFixture.channels.every(c => c.readyState === 'closed'));
        report.cleanup.push(await page.evaluate(() => ({ reservedBytes: window.contentModule.fileResources.usedBytes,
          openChannels: window.contentFixture.channels.filter(c => c.readyState !== 'closed').length })));
      }
    } catch (error) { report.cleanupError = error.message; }
    finally {
      for (const context of contexts) await context.close(); await browser.close(); await new Promise(resolve => server.close(resolve));
      report.portClosed = await new Promise(resolve => {
        const socket = connect({ host: '127.0.0.1', port }); socket.once('connect', () => { socket.destroy(); resolve(false); }); socket.once('error', () => resolve(true));
      });
      await writeFile(`${out}/native-report.json`, JSON.stringify(report, null, 2));
    }
  }
  assert.equal(report.cleanupError, undefined); assert.ok(report.cleanup.every(e => e.reservedBytes === 0 && e.openChannels === 0));
  assert.equal(report.portClosed, true); check('native-content-cleanup-and-port-closed');
  return report;
}
