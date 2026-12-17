import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, open, writeFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { connect } from 'node:net';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { verifyFileSessionLifecycle } from './file-session-lifecycle.mjs';
import { verifyRtcFileAdmission } from './rtc-file-admission.mjs';
import { verifyFileDisposalLifecycle } from './file-disposal-lifecycle.mjs';
import { verifyFileChannelFailures } from './file-channel-failures.mjs';

const out = `output/s165-file-session/run-${process.pid}`;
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
    capabilities: [], receivedHellos: [],
    fault: {}, releases: {}, disposeSettled: false, factoryCalls: 0, credit: {},
    stats: { reads: 0, maxReadBytes: 0, reading: 0, writes: 0, writing: 0, maxWriting: 0, aborts: 0,
      sentChunks: 0, receivedChunks: 0, trustedChunks: 0, maxFrameBytes: 0, maxBufferedAfterSend: 0, closes: 0,
      firstAckChunks: null, invalidCredit: 0, ackControls: 0, maxWriteBytes: 0 } };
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
          if (s.fault.dropHello && f.type === 'file-hello') return;
          if (f.type === 'file-offer') s.credit[f.transferId] = { sent: 0, written: 0, limit: 0, size: f.sizeBytes };
          if (f.type === 'file-ack') s.stats.ackControls++;
          if (s.fault.badAck && f.type === 'file-ack') data = JSON.stringify({ ...f, writtenBytes: f.writtenBytes + 1 });
          if (s.fault.corruptEnd && f.type === 'file-end') data = JSON.stringify({ ...f, sha256: '0'.repeat(64) });
        } else {
          s.stats.sentChunks++;
          const offset = Number(new DataView(data).getBigUint64(20)), bytes = data.byteLength - 28;
          const credit = s.credit[s.outgoingId];
          if (!credit || offset !== credit.sent || offset + bytes > credit.limit) s.stats.invalidCredit++;
          if (credit) credit.sent = offset + bytes;
        }
        s.stats.maxFrameBytes = Math.max(s.stats.maxFrameBytes, typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength);
      }
      send(data);
      if (dc.label === 'transfer-file-v1') s.stats.maxBufferedAfterSend = Math.max(s.stats.maxBufferedAfterSend, dc.bufferedAmount);
    };
    dc.addEventListener('message', (e) => {
      if (dc.label !== 'transfer-file-v1') return;
      if (e.data instanceof ArrayBuffer) {
        s.stats.receivedChunks++; s.stats.trustedChunks += Number(e.isTrusted);
      } else {
        const frame = JSON.parse(e.data), credit = s.credit[frame.transferId];
        if (frame.type === 'file-hello') s.receivedHellos.push(frame.version);
        if (!credit || !['file-accept', 'file-ack'].includes(frame.type)) return;
        if (frame.type === 'file-ack' && s.stats.firstAckChunks === null) s.stats.firstAckChunks = s.stats.sentChunks;
        if (frame.writtenBytes < credit.written || frame.writtenBytes > credit.sent || frame.sendLimitBytes < credit.sent
          || frame.sendLimitBytes < credit.limit || frame.sendLimitBytes > credit.size) s.stats.invalidCredit++;
        credit.written = frame.writtenBytes; credit.limit = frame.sendLimitBytes;
      }
    });
  }
  s.rtc = window.module.createRtcSession(selfId, (target, payload) => { void window.relaySignal(target, payload); return true; }, {
    states: (states) => { s.states = Object.fromEntries(states); }, text: (e) => s.text.push({ id: e.id, senderId: e.senderId }),
    sent: (e) => s.sent.push(e), file: ({ name, ...e }) => s.events.push(e), fileCleanupError: (e) => s.errors.push(e),
    fileCapability: (event) => s.capabilities.push(event),
  });
  window.showSaveFilePicker = () => {
    s.factoryCalls++;
    const id = s.sinkId;
    return Promise.resolve({
      async createWritable() {
        await window.hostOpen(id);
        return {
          async write(bytes) {
            s.stats.writes++; s.stats.maxWriteBytes = Math.max(s.stats.maxWriteBytes, bytes.byteLength); s.stats.writing++; s.stats.maxWriting = Math.max(s.stats.maxWriting, s.stats.writing);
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
    s.stats.reads = 0; s.stats.sentChunks = 0; s.stats.firstAckChunks = null;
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
    const transferId = s.rtc.files.offer(remoteId, file); s.outgoingId = transferId; return transferId;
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
async function pair(legacyIndex = null, dropHelloIndex = null) {
  if (pages.length) {
    await Promise.all(pages.map((p) => p.evaluate(() => window.fixture.rtc.dispose()).catch(() => {})));
    for (const c of contexts.splice(0)) await c.close();
  }
  pages = [];
  for (let i = 0; i < 2; i++) {
    const context = await browser.newContext(); contexts.push(context);
    const page = await context.newPage(); pages.push(page);
    await page.exposeBinding('hostOpen', async (_, id) => { assert.ok(!sinks.has(id)); const file = `${out}/${id}.bin`; sinks.set(id, { file, handle: await open(file, 'wx'), writtenBytes: 0 }); });
    await page.exposeBinding('hostWrite', async (_, id, bytes) => { const sink = sinks.get(id), chunk = Buffer.from(bytes, 'base64'); assert.ok(chunk.length <= 256 * 1024); await sink.handle.write(chunk); sink.writtenBytes += chunk.length; });
    await page.exposeBinding('hostClose', async (_, id) => { const sink = sinks.get(id); if (sink?.handle) { await sink.handle.close(); sink.handle = null; } });
    await page.exposeBinding('hostSize', async (_, id) => (await stat(sinks.get(id).file)).size);
    await page.exposeBinding('relaySignal', async (_, target, payload) => {
      const targetIndex = ids.indexOf(target); assert.notEqual(targetIndex, -1);
      await pages[targetIndex].evaluate(({ fromMemberId, payload }) => window.fixture.rtc.receive({ fromMemberId, ...payload }), { fromMemberId: ids[i], payload }).catch(() => {});
    });
    await page.goto(`http://127.0.0.1:${port}/${i === legacyIndex ? '?legacy=1' : ''}`);
    await page.waitForFunction(() => window.module);
    await page.evaluate(setup, { selfId: ids[i], remoteId: ids[1 - i] });
    if (i === dropHelloIndex) await page.evaluate(() => { window.fixture.fault.dropHello = true; });
  }
  await Promise.all(pages.map((page) => page.evaluate((ids) => window.fixture.rtc.members(ids.map((memberId) => ({ memberId, name: 'fixture' }))), ids)));
  await Promise.all(pages.map((page) => page.waitForFunction((mixedVersion) => {
    const s = window.fixture;
    const labels = mixedVersion ? ['transfer-text-v1'] : ['transfer-text-v1', 'transfer-file-v1'];
    return s.states[s.remoteId] === 'connected' && (mixedVersion || s.rtc.files.ready(s.remoteId)) && s.channels.length === 2
      && labels.every((label) => s.channels.filter((dc) => dc.label === label && dc.protocol === label && dc.readyState === 'open').length === 1)
      && s.channels.every((dc) => dc.ordered && dc.maxRetransmits === null && dc.maxPacketLifeTime === null);
  }, legacyIndex !== null || dropHelloIndex !== null)));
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
async function delivered(source, id, sizeBytes) {
  await Promise.all(pages.map((page) => event(page, id, ['delivered'])));
  const h = createHash('sha256'); for await (const chunk of createReadStream(sinks.get(id).file)) h.update(chunk);
  const digest = h.digest('hex'); assert.equal(digest, oracle(sizeBytes));
  assert.equal((await stat(sinks.get(id).file)).size, sizeBytes);
  const budget = await Promise.all(pages.map((p) => p.evaluate(() => window.fixture.stats)));
  for (const m of budget) {
    assert.ok(m.maxReadBytes <= 1024 * 1024 && m.maxFrameBytes <= 16384 && m.maxBufferedAfterSend <= 512 * 1024 + 16 * 1024);
    assert.ok(m.maxWriting <= 1 && m.maxWriteBytes <= 256 * 1024); assert.equal(m.invalidCredit, 0); assert.equal(m.receivedChunks, m.trustedChunks);
  }
  samples.push({ transferId: id, source, sizeBytes, sha256: digest, budget, method: 'host-independent-streaming-node-crypto-over-injected-sink-test-file' });
}
async function legacyBundle() {
  // Read exact historical Git blobs into ignored output. The production tree
  // keeps one protocol implementation and this reference remains test-only.
  const revision = '19a17d87f667a1aa4c7a27ede02ff0063c14ddd2';
  const directory = `${out}/legacy/src/lib/transfer`;
  await mkdir(directory, { recursive: true });
  const inputs = [];
  for (const name of ['rtc-session.ts', 'file-session.ts', 'file-protocol.ts', 'file-save.ts', 'file-resources.ts', 'turn-credentials.ts']) {
    const { stdout } = await promisify(execFile)('git', ['show', `${revision}:src/lib/transfer/${name}`], { encoding: 'utf8' });
    await writeFile(`${directory}/${name}`, stdout);
    inputs.push({ name, sha256: createHash('sha256').update(stdout).digest('hex') });
  }
  report.legacyReference = { revision, inputs, scope: 'read-only-historical-v2-Git-blobs-in-ignored-test-output' };
  const compiled = await build({ stdin: { contents: `export {createRtcSession} from './${directory}/rtc-session.ts';
    export {openFileSave} from './${directory}/file-save.ts';`, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'esm', platform: 'browser' });
  return compiled.outputFiles[0].text;
}
async function textBothDirections() {
  for (const source of [0, 1]) {
    const text = await pages[source].evaluate(() => window.fixture.rtc.sendText('file isolation fixture'));
    assert.ok(text.message);
    await pages[source].waitForFunction((id) => window.fixture.sent.some((event) => event.id === id
      && event.recipients[0].status === 'confirmed'), text.message.id);
    assert.ok(await pages[1 - source].evaluate(() => window.fixture.text.length > 0));
  }
}
try {
  stage = 'file-channel-failures';
  results.push(...await verifyFileChannelFailures());
  const lifecycle = await verifyFileSessionLifecycle(); results.push(...lifecycle);
  stage = 'rtc-file-admission';
  results.push(...await verifyRtcFileAdmission());
  stage = 'file-disposal-lifecycle';
  const disposal = await verifyFileDisposalLifecycle(); results.push(...disposal);
  assert.ok(disposal.every(({ passed }) => passed));
  const compiled = await build({ stdin: { contents: "export {createRtcSession} from './src/lib/transfer/rtc-session.ts'; export {openFileSave} from './src/lib/transfer/file-save.ts';", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' });
  const legacy = await legacyBundle();
  server = createServer((req, res) => {
    const script = req.url === '/module.js' || req.url === '/module-v1.js';
    res.setHeader('content-type', script ? 'text/javascript' : 'text/html');
    if (script) res.end(req.url === '/module-v1.js' ? legacy : compiled.outputFiles[0].text);
    else res.end(`<script type="module">import * as m from "${req.url === '/?legacy=1' ? '/module-v1.js' : '/module.js'}"; window.module=m;</script>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); port = server.address().port;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] }); report.browserVersion = browser.version();
  await check('native-two-channel-pair-and-negotiated-limits', async () => {
    await pair(); report.negotiated = await Promise.all(pages.map((p) => p.evaluate(() => ({ maxMessageSize: window.fixture.pcs[0].sctp.maxMessageSize, channels: window.fixture.channels.map((dc) => ({ label: dc.label, protocol: dc.protocol, ordered: dc.ordered })) }))));
  });
  for (const source of [0, 1]) for (const sizeBytes of [0, 1, 16355, 16356, 16357, 16 * 1024 * 1024]) {
    await check(`native-direction-${source}-size-${sizeBytes}`, async () => { const id = await begin(source, sizeBytes); await accepted(source, id); await delivered(source, id, sizeBytes); });
  }
  await check('simultaneous-bidirectional-slots', async () => {
    const a = await begin(0, 32713), b = await begin(1, 32715);
    await accepted(0, a); await accepted(1, b);
    await Promise.all([delivered(0, a, 32713), delivered(1, b, 32715)]);
  });
  await check('write-credit-allows-multiple-frames-and-text-remains-confirmable', async () => {
    await pages[1].evaluate(() => { window.fixture.fault.writeGate = true; });
    const id = await begin(0, 65536); await accepted(0, id);
    await pages[1].waitForFunction(() => window.fixture.stats.writing === 1 && window.fixture.releases.write);
    const heldStats = await pages[0].evaluate(() => ({ reads: window.fixture.stats.reads, chunks: window.fixture.stats.sentChunks,
      firstAckChunks: window.fixture.stats.firstAckChunks, invalidCredit: window.fixture.stats.invalidCredit }));
    assert.equal(heldStats.reads, 1); assert.ok(heldStats.chunks > 1);
    assert.equal(heldStats.firstAckChunks, null); assert.equal(heldStats.invalidCredit, 0);
    const text = await pages[0].evaluate(() => window.fixture.rtc.sendText('coexistence fixture'));
    assert.ok(text.message);
    await pages[0].waitForFunction((id) => window.fixture.sent.some((e) => e.id === id && e.recipients[0].status === 'confirmed'), text.message.id);
    assert.equal(await pages[1].evaluate(() => window.fixture.text.length > 0), true);
    await pages[1].evaluate(() => window.fixture.releases.write()); await delivered(0, id, 65536);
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
      assert.equal(await pages[1].evaluate((id) => window.fixture.events.some((e) => e.transferId === id && e.state === 'delivered'), id), false);
      const [localIndex, errorName, errorStage] = {
        factoryFailure: [1, 'NotAllowedError', 'receive-prepare'], readFailure: [0, 'NotReadableError', 'source-read'],
        writeFailure: [1, 'QuotaExceededError', 'receive-write'], closeFailure: [1, 'OperationError', 'receive-close'],
        corruptEnd: [1, 'DataError', 'receive-verify'],
      }[fault];
      const failures = await Promise.all(pages.map(page => page.evaluate(id => window.fixture.events.filter(event =>
        event.transferId === id && event.state === 'failed'), id)));
      assert.ok(failures[localIndex].some(event => event.errorName === errorName && event.errorStage === errorStage));
      assert.ok(failures[1 - localIndex].every(event => event.errorStage === undefined));
      (report.faultStages ??= []).push({ fault, localIndex, errorName, errorStage, failures });
      await pages[sourceFault ? 0 : 1].evaluate((fault) => { delete window.fixture.fault[fault]; }, fault);
      // A native text ACK barrier also permits transfer cleanup microtasks to settle.
      const text = await pages[0].evaluate(() => window.fixture.rtc.sendText('failure barrier'));
      await pages[0].waitForFunction((id) => window.fixture.sent.some((e) => e.id === id && e.recipients[0].status === 'confirmed'), text.message.id);
    });
  }
  for (const errorName of ['OperationError', 'InvalidStateError']) {
    await check('delivered-control-send-' + errorName, async () => {
      await pair();
      await pages[1].evaluate(errorName => {
        const s = window.fixture, channel = s.channels.find(channel => channel.label === 'transfer-file-v1');
        const send = channel.send;
        s.deliveryFault = { errorName, refusals: 0, restored: false };
        channel.send = function(data) {
          const frame = typeof data === 'string' ? JSON.parse(data) : null;
          if (frame?.type === 'file-delivered') {
            channel.send = send; Object.assign(s.deliveryFault, { refusals: 1, restored: true, frame });
            throw new DOMException('One rejected delivery confirmation', errorName);
          }
          return Reflect.apply(send, this, [data]);
        };
      }, errorName);
      const id = await begin(0, 32713); await accepted(0, id);
      if (errorName === 'OperationError') await delivered(0, id, 32713);
      else {
        await Promise.all(pages.map(page => event(page, id, ['failed'])));
        const failures = await Promise.all(pages.map(page => page.evaluate(id => window.fixture.events.filter(event =>
          event.transferId === id && event.state === 'failed'), id)));
        assert.ok(failures[1].some(event => event.errorName === errorName && event.errorStage === 'receive-transfer'));
        assert.ok(failures[0].every(event => event.errorStage === undefined));
        assert.equal(await pages[1].evaluate(() => window.fixture.rtc.files.ready(window.fixture.remoteId)), false);
        report.deliveryFailures = failures;
      }
      const fault = await pages[1].evaluate(() => window.fixture.deliveryFault);
      assert.equal(fault.refusals, 1); assert.equal(fault.restored, true);
      assert.equal(fault.frame.transferId, id);
      (report.deliveryControl ??= []).push(fault);
      const text = await pages[0].evaluate(() => window.fixture.rtc.sendText('delivery control text barrier'));
      await pages[0].waitForFunction(id => window.fixture.sent.some(event => event.id === id
        && event.recipients[0].status === 'confirmed'), text.message.id);
    });
  }
  await pair();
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
  await check('buffered-low-waiter-resumes-and-cancels-without-source-read', async () => {
    for (const cancel of [false, true]) {
      const id = await begin(0, 32713);
      await pages[0].evaluate(() => { const dc = window.fixture.channels.find((dc) => dc.label === 'transfer-file-v1'); Object.defineProperty(dc, 'bufferedAmount', { configurable: true, get: () => 1024 * 1024 }); });
      await accepted(0, id);
      await pages[0].waitForFunction(() => window.fixture.events.some((event) => event.direction === 'send' && event.state === 'transferring'));
      assert.equal(await pages[0].evaluate(() => window.fixture.stats.reads), 0);
      assert.equal(await pages[0].evaluate(() => window.fixture.stats.sentChunks), 0);
      if (cancel) await pages[0].evaluate((id) => window.fixture.rtc.files.cancel(window.fixture.remoteId, id), id);
      await pages[0].evaluate(() => { const dc = window.fixture.channels.find((dc) => dc.label === 'transfer-file-v1'); delete dc.bufferedAmount; dc.dispatchEvent(new Event('bufferedamountlow')); });
      if (cancel) await pages[1].evaluate((id) => window.fixture.rtc.files.cancel(window.fixture.remoteId, id), id);
      else await delivered(0, id, 32713);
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
    assert.equal(final.state, 'cancelled');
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
  await check('invalid-cumulative-ACK-fails-file-channel-and-keeps-native-text', async () => {
    await pair(); await pages[1].evaluate(() => { window.fixture.fault.badAck = true; });
    const id = await begin(0, 32713); await accepted(0, id);
    await event(pages[0], id, ['failed']);
    const text = await pages[0].evaluate(() => window.fixture.rtc.sendText('ACK fault isolation'));
    assert.ok(text.message); await pages[0].waitForFunction((id) => window.fixture.sent.some((e) => e.id === id && e.recipients[0].status === 'confirmed'), text.message.id);
    assert.equal(await pages[0].evaluate(() => window.fixture.pcs[0].connectionState), 'connected');
    await pages[0].waitForFunction(() => window.fixture.capabilities.some((event) => !event.ready));
    const failure = await pages[0].evaluate(() => window.fixture.capabilities.filter((event) => !event.ready));
    assert.deepEqual(failure, [{ memberId: ids[1], ready: false, reason: 'invalid-frame' }]);
  }, 'native-RTC-with-injected-invalid-ACK');
  for (const kind of ['close', 'error', 'timeout']) await check(`file-channel-${kind}-keeps-bidirectional-text-and-local-cause`, async () => {
    await pair(null, kind === 'timeout' ? 1 : null);
    if (kind !== 'timeout') await pages[0].evaluate((kind) => {
      const channel = window.fixture.channels.find((channel) => channel.label === 'transfer-file-v1');
      if (kind === 'close') channel.close();
      else channel.dispatchEvent(new Event('error'));
    }, kind);
    await Promise.all(pages.map((page) => page.waitForFunction(() => window.fixture.capabilities.some((event) => !event.ready), null, { timeout: 15000 })));
    const observations = await Promise.all(pages.map((page) => page.evaluate(() => ({
      capabilities: window.fixture.capabilities.filter((event) => !event.ready),
      receivedHellos: window.fixture.receivedHellos,
    }))));
    assert.deepEqual(observations[0].capabilities, [{ memberId: ids[1], ready: false,
      reason: kind === 'timeout' ? 'handshake-timeout' : kind === 'error' ? 'channel-error' : 'channel-closed' }]);
    assert.deepEqual(observations[1].capabilities, [{ memberId: ids[0], ready: false, reason: 'channel-closed' }]);
    await textBothDirections();
    (report.channelFailures ??= []).push({ kind, observations });
  }, kind === 'error' ? 'native-RTC-with-local-error-event-injection' : kind === 'timeout'
    ? 'native-RTC-with-one-dropped-hello-and-real-handshake-deadline' : 'native-RTC-file-channel-close');
  for (const legacyIndex of [0, 1]) await check(`mixed-v2-v3-legacy-UUID-role-${legacyIndex}-keeps-text`, async () => {
    await pair(legacyIndex);
    await Promise.all(pages.map((page) => page.waitForFunction(() => window.fixture.channels
      .find((channel) => channel.label === 'transfer-file-v1')?.readyState === 'closed')));
    for (const page of pages) {
      const state = await page.evaluate(() => {
        const s = window.fixture;
        let rejected = false;
        try { s.rtc.files.offer(s.remoteId, new File(['x'], 'fixture.bin')); } catch { rejected = true; }
        return { rejected, reads: s.stats.reads, events: s.events.length, factoryCalls: s.factoryCalls,
          pcState: s.pcs[0].connectionState, textState: s.channels.find((channel) => channel.label === 'transfer-text-v1').readyState };
      });
      assert.deepEqual(state, { rejected: true, reads: 0, events: 0, factoryCalls: 0, pcState: 'connected', textState: 'open' });
    }
    const current = await pages[1 - legacyIndex].evaluate(() => ({
      failures: window.fixture.capabilities.filter((event) => !event.ready), hellos: window.fixture.receivedHellos,
    }));
    assert.deepEqual(current.failures, [{ memberId: ids[legacyIndex], ready: false,
      reason: current.hellos.includes(2) ? 'version-mismatch' : 'channel-closed' }]);
    (report.mixedVersion ??= []).push({ legacyIndex, current });
    await textBothDirections();
  }, 'native-RTC-v3-versus-read-only-exact-v2-historical-reference-both-UUID-offerer-roles');
  await check('old-v2-hello-closes-file-channel-and-keeps-bidirectional-text', async () => {
    await pair();
    await pages[0].evaluate(() => window.fixture.channels.find((channel) => channel.label === 'transfer-file-v1')
      .send(JSON.stringify({ version: 2, type: 'file-hello' })));
    await Promise.all(pages.map((page) => page.waitForFunction(() => window.fixture.channels
      .find((channel) => channel.label === 'transfer-file-v1')?.readyState === 'closed')));
    await textBothDirections();
    assert.deepEqual(await pages[1].evaluate(() => window.fixture.capabilities.filter((event) => !event.ready)),
      [{ memberId: ids[0], ready: false, reason: 'version-mismatch' }]);
    assert.deepEqual(await pages[0].evaluate(() => window.fixture.capabilities.filter((event) => !event.ready)),
      [{ memberId: ids[1], ready: false, reason: 'channel-closed' }]);
    for (const page of pages) assert.equal(await page.evaluate(() => window.fixture.pcs[0].connectionState), 'connected');
  }, 'native-RTC-with-v2-hello-against-v3-peer');
  report.passed = true;
} catch (error) { report.passed = false; report.failure = { stage, name: error.name, message: error.message }; console.error(`File session verification failed: ${stage} (${error.name}) ${error.message}`); process.exitCode = 1; }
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
