import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, open, writeFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { connect } from 'node:net';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { verifyFileSessionLifecycle } from './file-session-lifecycle.mjs';
import { verifyRtcFileAdmission } from './rtc-file-admission.mjs';
import { verifyFileDisposalLifecycle } from './file-disposal-lifecycle.mjs';

const out = `output/s043-file-session/run-${process.pid}`;
await mkdir(out, { recursive: true });
const results = [], samples = [], contexts = [], sinks = new Map();
const report = { results, samples, scope: 'Native RTC and real File sources; injected picker/writable handles use host test files, not native user-authorized saving.' };
let browser, server, port, pages = [], stage = 'start';
const pattern = (size, offset = 0) => Buffer.from(Uint8Array.from({ length: size }, (_, i) => ((offset + i) * 31 + Math.floor((offset + i) / 251)) & 255));
function oracle(size) { const h = createHash('sha256'); for (let n = 0; n < size; n += 65536) h.update(pattern(Math.min(65536, size - n), n)); return h.digest('hex'); }
const check = async (name, work, method = 'two-isolated-Chrome-contexts-native-RTC-production-session') => {
  stage = name; await work(); results.push({ name, passed: true, method }); console.log(`PASS ${name}`);
};
function setup({ selfId, remoteId }) {
  const s = window.fixture = { selfId, remoteId, events: [], errors: [], text: [], sent: [], pcs: [], channels: [],
    fault: {}, releases: {}, disposeSettled: false, factoryCalls: 0,
    stats: { reads: 0, maxReadBytes: 0, reading: 0, writes: 0, writing: 0, maxWriting: 0, aborts: 0,
      sentChunks: 0, receivedChunks: 0, trustedChunks: 0, maxFrameBytes: 0, maxBufferedAfterSend: 0, closes: 0 } };
  const gate = (name) => new Promise((resolve) => { s.releases[name] = resolve; });
  const NativePC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePC {
    constructor(...args) { super(...args); s.pcs.push(this); this.addEventListener('datachannel', (e) => observe(e.channel)); }
    createDataChannel(...args) { const dc = super.createDataChannel(...args); observe(dc); return dc; }
  };
  function observe(dc) {
    s.channels.push(dc);
    const send = dc.send.bind(dc);
    dc.send = (data) => {
      if (dc.label === 'transfer-file-v1') {
        if (typeof data === 'string') {
          const f = JSON.parse(data);
          if (s.fault.badAck && f.type === 'file-ack') data = JSON.stringify({ ...f, writtenBytes: f.writtenBytes + 1 });
          if (s.fault.corruptEnd && f.type === 'file-end') data = JSON.stringify({ ...f, sha256: '0'.repeat(64) });
        } else s.stats.sentChunks++;
        s.stats.maxFrameBytes = Math.max(s.stats.maxFrameBytes, typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength);
      }
      send(data);
      if (dc.label === 'transfer-file-v1') s.stats.maxBufferedAfterSend = Math.max(s.stats.maxBufferedAfterSend, dc.bufferedAmount);
    };
    dc.addEventListener('message', (e) => { if (dc.label === 'transfer-file-v1' && e.data instanceof ArrayBuffer) {
      s.stats.receivedChunks++; s.stats.trustedChunks += Number(e.isTrusted);
    } });
  }
  s.rtc = window.module.createRtcSession(selfId, (target, payload) => { void window.relaySignal(target, payload); return true; }, {
    states: (states) => { s.states = Object.fromEntries(states); }, text: (e) => s.text.push({ id: e.id, senderId: e.senderId }),
    sent: (e) => s.sent.push(e), file: ({ name, ...e }) => s.events.push(e), fileCleanupError: (e) => s.errors.push(e),
  });
  window.showSaveFilePicker = () => {
    s.factoryCalls++;
    const id = s.sinkId;
    return Promise.resolve({
      async createWritable() {
        await window.hostOpen(id);
        return {
          async write(bytes) {
            s.stats.writes++; s.stats.writing++; s.stats.maxWriting = Math.max(s.stats.maxWriting, s.stats.writing);
            try {
              if (s.fault.writeGate) { s.fault.writeGate = false; await gate('write'); }
              if (s.fault.writeFailure) throw new DOMException('fixture', 'QuotaExceededError');
              let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte);
              await window.hostWrite(id, btoa(binary));
            } finally { s.stats.writing--; }
          },
          async close() {
            s.stats.closes++;
            if (s.fault.closeGate) { s.fault.closeGate = false; await gate('close'); }
            if (s.fault.closeFailure) throw new DOMException('fixture', 'OperationError');
            await window.hostClose(id);
          },
          async abort() { s.stats.aborts++; await window.hostClose(id); },
        };
      },
      async getFile() { return { size: await window.hostSize(id) }; },
    });
  };
  s.offer = (sizeBytes) => {
    s.stats.reads = 0; s.stats.sentChunks = 0;
    const parts = []; for (let n = 0; n < sizeBytes; n += 65536) parts.push(Uint8Array.from({ length: Math.min(65536, sizeBytes - n) }, (_, i) => ((n + i) * 31 + Math.floor((n + i) / 251)) & 255));
    const file = new File(parts, 'fixture.bin', { type: 'application/octet-stream' });
    file.arrayBuffer = () => { throw new Error('Whole File read forbidden'); };
    file.slice = (start, end) => {
      const blob = File.prototype.slice.call(file, start, end);
      return { async arrayBuffer() {
        s.stats.reads++; s.stats.reading++; s.stats.maxReadBytes = Math.max(s.stats.maxReadBytes, end - start);
        try {
          if (s.fault.readGate) { s.fault.readGate = false; await gate('read'); }
          if (s.fault.readFailure) throw new DOMException('fixture', 'NotReadableError');
          return await blob.arrayBuffer();
        } finally { s.stats.reading--; }
      } };
    };
    return s.rtc.files.offer(remoteId, file);
  };
  s.accept = (id) => {
    s.sinkId = id;
    return s.rtc.files.accept(remoteId, id, (offered, signal) => {
      if (s.fault.factoryFailure) return Promise.reject(new DOMException('fixture', 'NotAllowedError'));
      return window.module.openFileSave(offered.name, offered.sizeBytes, signal);
    });
  };
  s.dispose = () => { s.disposePromise = s.rtc.dispose().then(() => { s.disposeSettled = true; }); };
}
async function pair() {
  if (pages.length) {
    await Promise.all(pages.map((p) => p.evaluate(() => window.fixture.rtc.dispose()).catch(() => {})));
    for (const c of contexts.splice(0)) await c.close();
  }
  pages = [];
  for (let i = 0; i < 2; i++) {
    const context = await browser.newContext(); contexts.push(context);
    const page = await context.newPage(); pages.push(page);
    await page.exposeBinding('hostOpen', async (_, id) => { assert.ok(!sinks.has(id)); const file = `${out}/${id}.bin`; sinks.set(id, { file, handle: await open(file, 'wx'), writtenBytes: 0 }); });
    await page.exposeBinding('hostWrite', async (_, id, bytes) => { const sink = sinks.get(id), chunk = Buffer.from(bytes, 'base64'); assert.ok(chunk.length <= 16356); await sink.handle.write(chunk); sink.writtenBytes += chunk.length; });
    await page.exposeBinding('hostClose', async (_, id) => { const sink = sinks.get(id); if (sink?.handle) { await sink.handle.close(); sink.handle = null; } });
    await page.exposeBinding('hostSize', async (_, id) => (await stat(sinks.get(id).file)).size);
    await page.exposeBinding('relaySignal', async (_, target, payload) => {
      const targetIndex = ids.indexOf(target); assert.notEqual(targetIndex, -1);
      await pages[targetIndex].evaluate(({ fromMemberId, payload }) => window.fixture.rtc.receive({ fromMemberId, ...payload }), { fromMemberId: ids[i], payload }).catch(() => {});
    });
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForFunction(() => window.module);
    await page.evaluate(setup, { selfId: ids[i], remoteId: ids[1 - i] });
  }
  await Promise.all(pages.map((page) => page.evaluate((ids) => window.fixture.rtc.members(ids.map((memberId) => ({ memberId, name: 'fixture' }))), ids)));
  await Promise.all(pages.map((page) => page.waitForFunction(() => {
    const s = window.fixture;
    return s.states[s.remoteId] === 'connected' && s.channels.length === 2
      && ['transfer-text-v1', 'transfer-file-v1'].every((label) => s.channels.filter((dc) => dc.label === label && dc.protocol === label && dc.readyState === 'open').length === 1)
      && s.channels.every((dc) => dc.ordered && dc.maxRetransmits === null && dc.maxPacketLifeTime === null);
  })));
}
const ids = ['12345678-1234-4234-8234-123456789abc', '22345678-1234-4234-8234-123456789abc'];
const event = (p, id, states) => p.waitForFunction(({ id, states }) => window.fixture.events.some((e) => e.transferId === id && states.includes(e.state)), { id, states });
async function begin(source, sizeBytes) {
  const id = await pages[source].evaluate((size) => window.fixture.offer(size), sizeBytes);
  await event(pages[1 - source], id, ['offered']); return id;
}
async function accepted(source, id) {
  const calls = await pages[1 - source].evaluate((id) => {
    const s = window.fixture, previous = s.factoryCalls; s.accepting = s.accept(id); void s.accepting.catch(() => {});
    return s.factoryCalls - previous;
  }, id);
  assert.equal(calls, 1, 'Picker factory must run in accept call stack');
}
async function saved(source, id, sizeBytes) {
  await Promise.all(pages.map((page) => event(page, id, ['saved'])));
  const h = createHash('sha256'); for await (const chunk of createReadStream(sinks.get(id).file)) h.update(chunk);
  const digest = h.digest('hex'); assert.equal(digest, oracle(sizeBytes));
  assert.equal((await stat(sinks.get(id).file)).size, sizeBytes);
  const budget = await Promise.all(pages.map((p) => p.evaluate(() => window.fixture.stats)));
  for (const m of budget) {
    assert.ok(m.maxReadBytes <= 16356 && m.maxFrameBytes <= 16384 && m.maxBufferedAfterSend <= 65536);
    assert.ok(m.maxWriting <= 1); assert.equal(m.receivedChunks, m.trustedChunks);
  }
  samples.push({ transferId: id, source, sizeBytes, sha256: digest, budget, method: 'host-independent-streaming-node-crypto-over-injected-sink-test-file' });
}
try {
  const lifecycle = await verifyFileSessionLifecycle(); results.push(...lifecycle);
  results.push(...await verifyRtcFileAdmission());
  const disposal = await verifyFileDisposalLifecycle(); results.push(...disposal);
  assert.ok(disposal.every(({ passed }) => passed));
  const compiled = await build({ stdin: { contents: "export {createRtcSession} from './src/lib/transfer/rtc-session.ts'; export {openFileSave} from './src/lib/transfer/file-save.ts';", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' });
  server = createServer((req, res) => { res.setHeader('content-type', req.url === '/module.js' ? 'text/javascript' : 'text/html'); res.end(req.url === '/module.js' ? compiled.outputFiles[0].text : '<script type="module">import * as m from "/module.js"; window.module=m;</script>'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); port = server.address().port;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] }); report.browserVersion = browser.version();
  await check('native-two-channel-pair-and-negotiated-limits', async () => {
    await pair(); report.negotiated = await Promise.all(pages.map((p) => p.evaluate(() => ({ maxMessageSize: window.fixture.pcs[0].sctp.maxMessageSize, channels: window.fixture.channels.map((dc) => ({ label: dc.label, protocol: dc.protocol, ordered: dc.ordered })) }))));
  });
  for (const source of [0, 1]) for (const sizeBytes of [0, 1, 16355, 16356, 16357, 16 * 1024 * 1024]) {
    await check(`native-direction-${source}-size-${sizeBytes}`, async () => { const id = await begin(source, sizeBytes); await accepted(source, id); await saved(source, id, sizeBytes); });
  }
  await check('simultaneous-bidirectional-slots', async () => {
    const a = await begin(0, 32713), b = await begin(1, 32715);
    await accepted(0, a); await accepted(1, b);
    await Promise.all([saved(0, a, 32713), saved(1, b, 32715)]);
  });
  await check('write-ACK-backpressure-holds-one-read-and-text-remains-confirmable', async () => {
    await pages[1].evaluate(() => { window.fixture.fault.writeGate = true; });
    const id = await begin(0, 65536); await accepted(0, id);
    await pages[1].waitForFunction(() => window.fixture.stats.writing === 1 && window.fixture.releases.write);
    assert.deepEqual(await pages[0].evaluate(() => ({ reads: window.fixture.stats.reads, chunks: window.fixture.stats.sentChunks })), { reads: 1, chunks: 1 });
    const text = await pages[0].evaluate(() => window.fixture.rtc.sendText('coexistence fixture'));
    assert.ok(text.message);
    await pages[0].waitForFunction((id) => window.fixture.sent.some((e) => e.id === id && e.recipients[0].status === 'confirmed'), text.message.id);
    assert.equal(await pages[1].evaluate(() => window.fixture.text.length > 0), true);
    await pages[1].evaluate(() => window.fixture.releases.write()); await saved(0, id, 65536);
  });
  await check('decline-does-not-read-source-or-open-sink', async () => {
    const previous = await pages[1].evaluate(() => window.fixture.factoryCalls);
    const id = await begin(0, 50); await pages[1].evaluate((id) => window.fixture.rtc.files.reject(window.fixture.remoteId, id), id);
    await event(pages[0], id, ['rejected']);
    assert.equal(await pages[0].evaluate(() => window.fixture.stats.reads), 0);
    assert.equal(await pages[1].evaluate(() => window.fixture.factoryCalls), previous);
  });
  for (const fault of ['factoryFailure', 'readFailure', 'writeFailure', 'closeFailure', 'corruptEnd']) {
    await check(`representative-${fault}`, async () => {
      const sourceFault = ['readFailure', 'corruptEnd'].includes(fault);
      await pages[sourceFault ? 0 : 1].evaluate((fault) => { window.fixture.fault[fault] = true; }, fault);
      const id = await begin(0, 32713);
      if (fault === 'factoryFailure') await pages[1].evaluate((id) => window.fixture.accept(id).catch(() => {}), id);
      else await accepted(0, id);
      await Promise.all(pages.map((p) => event(p, id, ['failed'])));
      assert.equal(await pages[1].evaluate((id) => window.fixture.events.some((e) => e.transferId === id && e.state === 'saved'), id), false);
      await pages[sourceFault ? 0 : 1].evaluate((fault) => { delete window.fixture.fault[fault]; }, fault);
      // A native text ACK barrier also permits transfer cleanup microtasks to settle.
      const text = await pages[0].evaluate(() => window.fixture.rtc.sendText('failure barrier'));
      await pages[0].waitForFunction((id) => window.fixture.sent.some((e) => e.id === id && e.recipients[0].status === 'confirmed'), text.message.id);
    });
  }
  await check('cancel-pending-write-awaits-settle-without-late-ACK-or-revival', async () => {
    await pages[1].evaluate(() => { window.fixture.fault.writeGate = true; });
    const id = await begin(0, 65536); await accepted(0, id);
    await pages[1].waitForFunction(() => window.fixture.stats.writing === 1 && window.fixture.releases.write);
    await pages[1].evaluate((id) => { const s = window.fixture; s.cancelSettled = false; s.cancelling = s.rtc.files.cancel(s.remoteId, id).then(() => { s.cancelSettled = true; }); }, id);
    await event(pages[0], id, ['cancelled']);
    assert.equal(await pages[1].evaluate(() => window.fixture.cancelSettled), false);
    await pages[1].evaluate(() => window.fixture.releases.write());
    await pages[1].evaluate(() => window.fixture.cancelling);
    assert.equal(await pages[0].evaluate(() => window.fixture.stats.reads), 1);
    assert.equal(await pages[1].evaluate((id) => window.fixture.events.filter((e) => e.transferId === id).at(-1).state, id), 'cancelled');
  });
  await check('buffered-low-waiter-resumes-and-cancels-without-read-ahead', async () => {
    for (const cancel of [false, true]) {
      const id = await begin(0, 32713);
      await pages[0].evaluate(() => { const dc = window.fixture.channels.find((dc) => dc.label === 'transfer-file-v1'); Object.defineProperty(dc, 'bufferedAmount', { configurable: true, get: () => 65536 }); });
      await accepted(0, id);
      await pages[0].waitForFunction(() => window.fixture.stats.reads === 1 && window.fixture.stats.reading === 0);
      assert.equal(await pages[0].evaluate(() => window.fixture.stats.sentChunks), 0);
      if (cancel) await pages[0].evaluate((id) => window.fixture.rtc.files.cancel(window.fixture.remoteId, id), id);
      await pages[0].evaluate(() => { const dc = window.fixture.channels.find((dc) => dc.label === 'transfer-file-v1'); delete dc.bufferedAmount; dc.dispatchEvent(new Event('bufferedamountlow')); });
      if (cancel) await pages[1].evaluate((id) => window.fixture.rtc.files.cancel(window.fixture.remoteId, id), id);
      else await saved(0, id, 32713);
      if (cancel) assert.equal(await pages[0].evaluate(() => window.fixture.stats.sentChunks), 0);
    }
  }, 'native-RTC-with-injected-buffer-getter-and-low-event');
  await check('late-close-cancel-keeps-terminal-state-and-reports-irreversible-commit', async () => {
    await pages[1].evaluate(() => { window.fixture.fault.closeGate = true; });
    const id = await begin(0, 0); await accepted(0, id);
    await pages[1].waitForFunction(() => window.fixture.releases.close);
    await pages[1].evaluate((id) => { const s = window.fixture; s.cancelSettled = false; s.cancelling = s.rtc.files.cancel(s.remoteId, id).then(() => { s.cancelSettled = true; }); }, id);
    assert.equal(await pages[1].evaluate(() => window.fixture.cancelSettled), false);
    await pages[1].evaluate(() => window.fixture.releases.close()); await pages[1].evaluate(() => window.fixture.cancelling);
    const final = await pages[1].evaluate((id) => window.fixture.events.filter((e) => e.transferId === id).at(-1), id);
    assert.equal(final.state, 'cancelled'); assert.equal(final.committed, true);
    await event(pages[0], id, ['cancelled']);
  }, 'native-RTC-with-injected-writable-close-gate');
  await check('dispose-pending-source-read-awaits-settle-and-suppresses-late-send', async () => {
    await pages[0].evaluate(() => { window.fixture.fault.readGate = true; });
    const id = await begin(0, 65536); await accepted(0, id);
    await pages[0].waitForFunction(() => window.fixture.stats.reading === 1 && window.fixture.releases.read);
    await pages[0].evaluate(() => window.fixture.dispose());
    assert.equal(await pages[0].evaluate(() => window.fixture.disposeSettled), false);
    await pages[0].evaluate(() => window.fixture.releases.read());
    await pages[0].evaluate(() => window.fixture.disposePromise);
    assert.equal(await pages[0].evaluate(() => window.fixture.stats.sentChunks), 0);
    await event(pages[1], id, ['failed']);
  });
  await check('actual-context-close-fails-active-transfer-and-releases-sink', async () => {
    await pair(); await pages[1].evaluate(() => { window.fixture.fault.writeGate = true; });
    const id = await begin(0, 65536); await accepted(0, id);
    await pages[1].waitForFunction(() => window.fixture.stats.writing === 1 && window.fixture.releases.write);
    await contexts[0].close();
    await event(pages[1], id, ['failed']);
    await pages[1].evaluate(() => window.fixture.releases.write());
    await pages[1].evaluate(() => window.fixture.rtc.dispose());
    assert.equal(sinks.get(id).handle, null);
  });
  await check('invalid-exact-ACK-fails-file-channel-and-keeps-native-text', async () => {
    await pair(); await pages[1].evaluate(() => { window.fixture.fault.badAck = true; });
    const id = await begin(0, 32713); await accepted(0, id);
    await event(pages[0], id, ['failed']);
    const text = await pages[0].evaluate(() => window.fixture.rtc.sendText('ACK fault isolation'));
    assert.ok(text.message); await pages[0].waitForFunction((id) => window.fixture.sent.some((e) => e.id === id && e.recipients[0].status === 'confirmed'), text.message.id);
    assert.equal(await pages[0].evaluate(() => window.fixture.pcs[0].connectionState), 'connected');
  }, 'native-RTC-with-injected-invalid-ACK');
  report.passed = true;
} catch (error) { report.passed = false; report.failure = { stage, name: error.name }; console.error(`File session verification failed: ${stage} (${error.name})`); process.exitCode = 1; }
finally {
  report.finalSnapshots = await Promise.all(pages.map((p) => p.evaluate(() => ({ stats: window.fixture.stats, errors: window.fixture.errors,
    states: window.fixture.states, channels: window.fixture.channels.map((dc) => ({ label: dc.label, state: dc.readyState })) })).catch(() => ({ closedContext: true }))));
  for (const context of contexts) await context.close().catch(() => {});
  if (browser) await browser.close();
  for (const sink of sinks.values()) if (sink.handle) { await sink.handle.close(); sink.handle = null; }
  if (server) await new Promise((resolve) => server.close(resolve));
  report.cleanup = { browserConnected: browser?.isConnected() ?? false, openHostHandles: [...sinks.values()].filter((s) => s.handle).length,
    port, portClosed: port ? await new Promise((resolve) => { const s = connect(port, '127.0.0.1'); s.on('error', () => resolve(true)); s.on('connect', () => { s.destroy(); resolve(false); }); }) : true };
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2) + '\n');
}
